import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { sessionStore, type KeptSession } from './fixtures/acp-sessions.ts';
import * as sdk from '../src/sdk/index.ts';
import type { AcpClient } from '@hostlet/adapter-kit';
import type { Adapter, InstanceContext } from '../src/core/types.ts';
import type { Plugin } from '../src/runtime/runtime.ts';
import { mention, testDirectory, testHost, until } from './helpers.ts';

const fakeScript = fileURLToPath(new URL('./fake-acp.ts', import.meta.url));
type Host = Awaited<ReturnType<typeof testHost>>;

function scene() {
  const dir = mkdtempSync(join(tmpdir(), 'hostlet-continuity-'));
  const file = join(dir, 'sessions.db');
  const store = sessionStore(file);
  process.env.FAKE_ACP_STORE = file;
  return {
    dir,
    read: store.read,
    heard(sessionId: string) { return store.read()[sessionId]?.heard ?? []; },
    set(sessionId: string, props: Partial<KeptSession>) {
      const session = store.read()[sessionId];
      if (!session) throw new Error(`missing fake ACP session ${sessionId}`);
      store.set(sessionId, { ...session, ...props });
    },
    remove: store.remove,
  };
}

async function fake() {
  const { acpClientPlugin } = await import('@hostlet/adapter-kit');
  return acpClientPlugin(sdk, {
    id: 'fake', title: 'Fake ACP', command: process.execPath, args: [fakeScript], sessions: true,
    loadError(data) {
      if (data?.['cognition.ai/errorKind'] === 'session_not_found') return new sdk.SessionGoneError('session not found');
      if (data?.['cognition.ai/errorKind'] === 'session_locked') return 'session is locked';
      return undefined;
    },
  } as AcpClient, 'model');
}

async function hostWithAcp(test: TestContext) {
  const outside = scene();
  const t = await testHost(undefined, [await fake()]);
  const member = t.members.save({ name: 'Agy', handle: 'agy', adapter: 'fake' });
  const topic = t.topics.create({ title: 'continuity' });
  test.after(() => t.close());
  test.after(() => rmSync(outside.dir, { recursive: true, force: true }));
  return { t, outside, member, topic };
}

async function waitNewTurn(t: Host, topicId: string, before: Set<string>, status = 'completed') {
  await until(() => t.a2a.turns(topicId).some((turn) => !before.has(turn.id) && turn.status === status), `a ${status} turn`);
  return t.a2a.turns(topicId).find((turn) => !before.has(turn.id) && turn.status === status)!;
}

async function sendTurn(t: Host, topicId: string, handle: string, text: string, status = 'completed') {
  const before = new Set(t.a2a.turns(topicId).map((turn) => turn.id));
  t.say(topicId, `${mention(handle)} ${text}`);
  return waitNewTurn(t, topicId, before, status);
}

function pid(t: Host, topicId: string, memberId: string) {
  return t.instances.list().find((item) => item.topicId === topicId && item.memberId === memberId)?.pid;
}


function controlledSessions() {
  const clients = new Map<string, { emit: InstanceContext['emit']; turn?: string }>();
  let next = 0;
  const make = (title: string): Adapter => ({
    title,
    applies: { tools: 'restart', prompt: 'restart', model: 'restart', options: 'restart' },
    async sessions() { return [{ id: 'replacement' }]; },
    open({ topicId, emit }) {
      const client: { emit: InstanceContext['emit']; turn?: string } = { emit };
      return {
        pid: 4321,
        async start({ sessionId }) {
          clients.set(topicId, client);
          return sessionId ?? `controlled-${++next}`;
        },
        send({ turnId }) { client.turn = turnId; },
        async interrupt() {
          if (client.turn) client.emit({ type: 'turn_end', turn: client.turn, outcome: 'canceled' });
          delete client.turn;
        },
        answer() {},
        async stop() { if (clients.get(topicId) === client) clients.delete(topicId); },
      };
    },
  });
  const controlled = make('controlled session client');
  const other = make('other controlled session client');
  const plugin: Plugin = {
    name: 'adapter-continuity-controlled',
    start(ctx) {
      ctx.implement('adapter', { name: 'continuity-controlled', adapter: controlled });
      ctx.implement('adapter', { name: 'continuity-other', adapter: other });
    },
  };
  return {
    plugin, controlled,
    waiting(topicId: string) { return clients.get(topicId)?.turn; },
    finish(topicId: string, outcome: 'completed' | 'failed' | 'canceled' = 'completed', text = 'done') {
      const client = clients.get(topicId)!;
      const turn = client.turn!;
      delete client.turn;
      if (text) client.emit({ type: 'text', turn, delta: text });
      client.emit({ type: 'turn_end', turn, outcome, ...(outcome === 'completed' ? {} : { error: outcome === 'canceled' ? 'controlled cancel' : 'controlled failure' }) });
    },
  };
}

async function controlledTurn(client: ReturnType<typeof controlledSessions>, t: Host, topicId: string, handle: string, text: string,
  outcome: 'completed' | 'failed' = 'completed', reply = 'done') {
  const before = new Set(t.a2a.turns(topicId).map((turn) => turn.id));
  t.say(topicId, `${mention(handle)} ${text}`);
  await until(() => client.waiting(topicId) !== undefined, 'the controlled turn to reach the client');
  client.finish(topicId, outcome, reply);
  return waitNewTurn(t, topicId, before, outcome);
}

function fpCount(t: Host, topicId: string, memberId: string, sessionId: string) {
  const db = new DatabaseSync(join(t.home, 'hostlet.db'));
  try {
    return (db.prepare('SELECT COUNT(*) AS n FROM session_fingerprints WHERE topic_id = ? AND member_id = ? AND session_id = ?')
      .get(topicId, memberId, sessionId) as { n: number }).n;
  } finally { db.close(); }
}

async function hostTool(t: Host, topicId: string, memberId: string, name: string, args: Record<string, unknown>) {
  const member = t.members.get(memberId)!;
  const servers = (await t.host.runtime.serial('session.mcp', { topicId, member })).flat();
  const server = servers.find((item) => item.name === 'hostlet')!;
  const response = await fetch(server.url!, {
    method: 'POST', headers: { 'content-type': 'application/json', ...server.headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  });
  const result = (await response.json()) as { result?: { content?: { text?: string }[] }; error?: { message?: string } };
  assert.ifError(result.error);
  return result.result?.content?.[0]?.text ?? '';
}

async function switchPlugin(t: Host, name: string, action: 'disable' | 'enable') {
  const response = await fetch(`${t.host.url}/api/plugins/${name}/switch`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action }),
  });
  assert.equal(response.status, 200, await response.text());
}

test('09:13 regression: static session.init stays stable while non-native skill context stays fresh', async (test) => {
  const { t, outside, member, topic } = await hostWithAcp(test);
  const one = t.members.save({ name: 'Alpha', handle: 'alpha', adapter: 'echo' });
  const two = t.members.save({ name: 'Beta', handle: 'beta', adapter: 'echo' });
  mkdirSync(join(t.home, 'skills/global-guide'), { recursive: true });
  writeFileSync(join(t.home, 'skills/global-guide/SKILL.md'), '---\nname: global-guide\ndescription: global help\n---\nglobal\n');
  mkdirSync(join(topic.dir, 'skills/project-guide'), { recursive: true });
  writeFileSync(join(topic.dir, 'skills/project-guide/SKILL.md'), '---\nname: project-guide\ndescription: project help\n---\nproject\n');
  const initialReference = join(t.home, 'initial-reference');
  mkdirSync(initialReference, { recursive: true });
  t.topics.update(topic.id, { refs: [{ path: initialReference }] });

  const first = await sendTurn(t, topic.id, 'agy', 'START\n!acp-no-usage');
  const s1 = first.sessionId!;
  const heard0 = outside.heard(s1)[0]!;
  const [initText, turnText] = heard0.split('\n\n---\n\n');
  assert.ok(initText.includes('# 协作规则'));
  assert.ok(!initText.includes('平台通过 MCP 提供了这些工具'));
  assert.ok(!initText.includes('- hostlet：'));
  assert.ok(!initText.includes('Alpha'));
  assert.ok(!initText.includes('Beta'));
  assert.ok(!initText.includes('#plans'));
  assert.ok(!initText.includes('#schedule'));
  assert.ok(!initText.includes(initialReference));
  assert.ok(turnText.includes('project-guide：project help'));
  assert.ok(turnText.includes('global-guide：global help'));

  const pid1 = pid(t, topic.id, member.id)!;
  t.members.save({ ...one, name: 'Alpha Renamed' });
  t.members.save({ ...two, name: 'Beta Renamed' });
  mkdirSync(join(t.home, 'skills/new-global'), { recursive: true });
  writeFileSync(join(t.home, 'skills/new-global/SKILL.md'), '---\nname: new-global\ndescription: added global\n---\nnew\n');
  mkdirSync(join(topic.dir, 'skills/new-topic'), { recursive: true });
  writeFileSync(join(topic.dir, 'skills/new-topic/SKILL.md'), '---\nname: new-topic\ndescription: added topic\n---\nnew\n');
  await switchPlugin(t, 'schedule', 'disable');
  await switchPlugin(t, 'schedule', 'enable');

  const second = await sendTurn(t, topic.id, 'agy', 'SECOND\n!acp-no-usage');
  assert.equal(second.sessionId, s1);
  assert.equal(pid(t, topic.id, member.id), pid1, 'member renames, skills and plugin switches do not restart a live non-native instance');
  const heard1 = outside.heard(s1)[1]!;
  assert.ok(!heard1.startsWith('以下为更新后的完整规则，替换此前的规则。'));
  assert.ok(!heard1.includes('new-topic：added topic'));
  const listed = await hostTool(t, topic.id, member.id, 'host_invoke', { name: 'skills.list', args: { topicId: topic.id } });
  assert.ok(listed.includes('new-topic'));
  assert.ok((await hostTool(t, topic.id, member.id, 'skill_read', { name: 'new-topic' })).includes('new'));

  const reference = join(t.home, 'reference');
  mkdirSync(reference, { recursive: true });
  t.topics.update(topic.id, { refs: [{ path: reference }] });
  const third = await sendTurn(t, topic.id, 'agy', 'THIRD\n!acp-no-usage');
  assert.equal(third.sessionId, s1, 'an options change restarts in the same ACP session');
  assert.notEqual(pid(t, topic.id, member.id), pid1);
  assert.ok(!outside.heard(s1)[2]!.startsWith('以下为更新后的完整规则，替换此前的规则。'));
});

test('ACP prompt edits and deletions replace the rules once in the same session', async (test) => {
  const { t, outside, member, topic } = await hostWithAcp(test);
  writeFileSync(join(t.home, 'prompts', 'agy.md'), 'PERSONA MARKER\n');
  const first = await sendTurn(t, topic.id, 'agy', 'START\n!acp-no-usage');
  const s1 = first.sessionId!;
  const pid1 = pid(t, topic.id, member.id)!;
  assert.ok(outside.heard(s1)[0]!.includes('PERSONA MARKER'));

  writeFileSync(join(t.home, 'prompts/rules.md'), `${readFileSync(join(t.home, 'prompts/rules.md'), 'utf8')}\nCUSTOM RULE MARKER\n`);
  const second = await sendTurn(t, topic.id, 'agy', 'EDITED\n!acp-no-usage');
  assert.equal(second.sessionId, s1);
  assert.notEqual(pid(t, topic.id, member.id), pid1);
  assert.ok(outside.heard(s1)[1]!.startsWith('以下为更新后的完整规则，替换此前的规则。'));
  assert.ok(outside.heard(s1)[1]!.includes('CUSTOM RULE MARKER'));

  const pid2 = pid(t, topic.id, member.id)!;
  await sendTurn(t, topic.id, 'agy', 'UNCHANGED\n!acp-no-usage');
  assert.equal(pid(t, topic.id, member.id), pid2);
  assert.ok(!outside.heard(s1)[2]!.includes('以下为更新后的完整规则'));

  await t.instances.stop({ topicId: topic.id, memberId: member.id }, { force: false });
  await sendTurn(t, topic.id, 'agy', 'RESUMED\n!acp-no-usage');
  assert.equal(t.instances.session(topic.id, member.id), s1);
  assert.ok(!outside.heard(s1)[3]!.includes('以下为更新后的完整规则'));

  const rules = readFileSync(join(t.home, 'prompts/rules.md'), 'utf8');
  writeFileSync(join(t.home, 'prompts/rules.md'), rules.replace('\nCUSTOM RULE MARKER\n', '\n'));
  unlinkSync(join(t.home, 'prompts', 'agy.md'));
  await sendTurn(t, topic.id, 'agy', 'DELETED\n!acp-no-usage');
  assert.equal(t.instances.session(topic.id, member.id), s1);
  assert.ok(outside.heard(s1)[4]!.startsWith('以下为更新后的完整规则，替换此前的规则。'));
  assert.ok(!outside.heard(s1)[4]!.includes('CUSTOM RULE MARKER'));
  assert.ok(!outside.heard(s1)[4]!.includes('PERSONA MARKER'));
  await sendTurn(t, topic.id, 'agy', 'AFTER DELETE\n!acp-no-usage');
  assert.ok(!outside.heard(s1)[5]!.includes('以下为更新后的完整规则'));
});

test('ACP uses the current host language for a rule replacement, once per change', async (test) => {
  const { t, outside, topic } = await hostWithAcp(test);
  const first = await sendTurn(t, topic.id, 'agy', 'START\n!acp-no-usage');
  const id = first.sessionId!;
  t.host.runtime.get('i18n').setLang('en');
  const next = await sendTurn(t, topic.id, 'agy', 'UPDATE\n!acp-no-usage');
  assert.equal(next.sessionId, id);
  const update = outside.heard(id)[1]!;
  assert.match(update, /^The following complete set of updated rules replaces the previous rules\.\n\nYou are Hostlet member/);
  assert.match(update, /lang=en .*Default to English/);
  assert.doesNotMatch(update, /以下为更新后的完整规则|延后要做的事/);
  await sendTurn(t, topic.id, 'agy', 'AGAIN\n!acp-no-usage');
  assert.doesNotMatch(outside.heard(id)[2]!, /updated rules|lang=en/);
});

test('OpenCode receives prompt updates through system.md without a replacement preface', async (test) => {
  const outside = scene();
  const t = await testHost();
  const member = t.members.save({
    name: 'Open', handle: 'open', adapter: 'opencode',
    options: { command: `"${process.execPath}" "${fakeScript}" --fixture-custom`, cwd: t.home },
  });
  const topic = t.topics.create({ title: 'native system' });
  test.after(() => t.close());
  test.after(() => rmSync(outside.dir, { recursive: true, force: true }));

  const first = await sendTurn(t, topic.id, 'open', 'START\n!acp-no-usage');
  const s1 = first.sessionId!;
  writeFileSync(join(t.home, 'prompts/rules.md'), `${readFileSync(join(t.home, 'prompts/rules.md'), 'utf8')}\nOPENCODE RULE MARKER\n`);
  const second = await sendTurn(t, topic.id, 'open', 'UPDATED\n!acp-no-usage');
  assert.equal(second.sessionId, s1);
  assert.ok(!outside.heard(s1)[1]!.includes('以下为更新后的完整规则'));

  const tmpRoot = t.host.home.storage.paths.tmp;
  await until(() => readdirSync(tmpRoot).some((dir) => {
    const file = join(tmpRoot, dir, 'system.md');
    return existsSync(file) && readFileSync(file, 'utf8').includes('OPENCODE RULE MARKER');
  }), 'the restarted OpenCode configuration');
});

test('a process exit before the first completed turn leaves no fingerprint', async (test) => {
  async function begin(loadEmpty: boolean) {
    const fixture = await hostWithAcp(test);
    process.env.FAKE_ACP_EXIT_AFTER_NEW = '1';
    if (loadEmpty) process.env.FAKE_ACP_LOAD_EMPTY = '1';
    else delete process.env.FAKE_ACP_LOAD_EMPTY;
    const first = await sendTurn(fixture.t, fixture.topic.id, 'agy', 'FIRST\n!acp-no-usage', 'failed');
    const s1 = first.sessionId!;
    assert.equal(fpCount(fixture.t, fixture.topic.id, fixture.member.id, s1), 0);
    delete process.env.FAKE_ACP_EXIT_AFTER_NEW;
    return { ...fixture, first, s1 };
  }

  {
    const { t, outside, member, topic, first, s1 } = await begin(true);
    const before = new Set(t.a2a.turns(topic.id).map((turn) => turn.id));
    await t.a2a.retry(topic.id, first.replyId!, first.id);
    const retried = await waitNewTurn(t, topic.id, before);
    assert.equal(retried.sessionId, s1, 'a loadable empty session is reused');
    assert.ok(outside.heard(s1)[0]!.includes('# 协作规则'));
    assert.equal(fpCount(t, topic.id, member.id, s1), 1);
    delete process.env.FAKE_ACP_LOAD_EMPTY;
    await t.instances.stop({ topicId: topic.id, memberId: member.id }, { force: false });
    await sendTurn(t, topic.id, 'agy', 'NEXT\n!acp-no-usage');
    assert.equal(t.instances.session(topic.id, member.id), s1);
    assert.ok(!outside.heard(s1)[1]!.includes('# 协作规则'));
    assert.ok(!outside.heard(s1)[1]!.includes('以下为更新后的完整规则'));
  }

  {
    const { t, outside, member, topic, first, s1 } = await begin(false);
    const before = new Set(t.a2a.turns(topic.id).map((turn) => turn.id));
    await t.a2a.retry(topic.id, first.replyId!, first.id);
    const retried = await waitNewTurn(t, topic.id, before);
    assert.notEqual(retried.sessionId, s1, 'an unloadable empty session falls back to a new session');
    assert.ok(outside.heard(retried.sessionId!)[0]!.includes('# 协作规则'));
    assert.equal(fpCount(t, topic.id, member.id, retried.sessionId!), 1);
    await sendTurn(t, topic.id, 'agy', 'NEXT\n!acp-no-usage');
    assert.ok(!outside.heard(retried.sessionId!)[1]!.includes('# 协作规则'));
  }
});

test('session/load transient errors keep the session and SessionGoneError ends it as gone', async (test) => {
  const { t, outside, member, topic } = await hostWithAcp(test);
  const first = await sendTurn(t, topic.id, 'agy', 'START\n!acp-no-usage');
  const s1 = first.sessionId!;
  await t.instances.stop({ topicId: topic.id, memberId: member.id }, { force: false });

  outside.set(s1, { loadError: 'temporary backend timeout' });
  await sendTurn(t, topic.id, 'agy', 'TRANSIENT\n!acp-no-usage', 'failed');
  assert.equal(t.instances.session(topic.id, member.id), s1);
  assert.equal(t.instances.sessionEnds(topic.id).filter((end) => end.memberId === member.id).length, 0);

  outside.set(s1, { loadError: undefined });
  await sendTurn(t, topic.id, 'agy', 'RECOVERED\n!acp-no-usage');
  assert.equal(t.instances.session(topic.id, member.id), s1);

  await t.instances.stop({ topicId: topic.id, memberId: member.id }, { force: false });
  outside.remove(s1);
  const replacement = await sendTurn(t, topic.id, 'agy', 'NEW SESSION\n!acp-no-usage');
  assert.notEqual(replacement.sessionId, s1);
  assert.deepEqual(t.instances.sessionEnds(topic.id).filter((end) => end.memberId === member.id).map(({ sessionId, reason }) => ({ sessionId, reason })), [{ sessionId: s1, reason: 'gone' }]);
});


test('a client that greets with only session resume is reopened by session/resume and keeps load clients on session/load', async (test) => {
  const { acpClientPlugin } = await import('@hostlet/adapter-kit');
  const envelopes: unknown[] = [];
  const resumable = acpClientPlugin(sdk, {
    id: 'fake-resume', title: 'Resume ACP', command: process.execPath, args: [fakeScript, '--fixture-resume-only'],
    // Only the client knows its message for a missing session; the cwd refusal shares the same code and has no data.
    loadError(data, error) {
      envelopes.push({ data, error });
      if (error?.code === -32602 && /session is not resumable/.test(error.message ?? '')) return new sdk.SessionGoneError('session is gone');
      return undefined;
    },
  } as AcpClient, 'model');
  // A resume client without its own hooks still ends a session the client names as unknown in the ACP v1 shape.
  const standard = acpClientPlugin(sdk, {
    id: 'fake-resume-standard', title: 'Standard resume ACP', command: process.execPath,
    args: [fakeScript, '--fixture-resume-only', '--fixture-v1-unknown'],
  } as AcpClient, 'model');
  const outside = scene();
  // dsh quotes the requested cwd; a home whose path reads like "session not found" must not end the session.
  const t = await testHost(testDirectory('hostlet session not found '), [resumable, standard, await fake()]);
  test.after(() => t.close());
  test.after(() => rmSync(outside.dir, { recursive: true, force: true }));
  const topic = t.topics.create({ title: 'resume' });
  const member = t.members.save({ name: 'Deep', handle: 'deep', adapter: 'fake-resume' });
  const loader = t.members.save({ name: 'Loader', handle: 'loader', adapter: 'fake' });

  const first = await sendTurn(t, topic.id, 'deep', 'START\n!acp-no-usage');
  const s1 = first.sessionId!;
  await t.instances.stop({ topicId: topic.id, memberId: member.id }, { force: false });
  await sendTurn(t, topic.id, 'deep', 'AGAIN\n!acp-no-usage');
  assert.equal(t.instances.session(topic.id, member.id), s1);
  assert.equal(outside.read()[s1]!.reopened, 'session/resume');
  assert.equal(outside.heard(s1).length, 2);

  // A cwd mismatch is a -32602 the client does not call gone, even though the quoted path reads like "not found":
  // the turn fails and the session is kept.
  await t.instances.stop({ topicId: topic.id, memberId: member.id }, { force: false });
  const cwd = outside.read()[s1]!.cwd;
  outside.set(s1, { cwd: `${cwd}-elsewhere` });
  await sendTurn(t, topic.id, 'deep', 'MOVED\n!acp-no-usage', 'failed');
  assert.equal(t.instances.session(topic.id, member.id), s1);
  assert.deepEqual(envelopes.at(-1), {
    data: {}, error: { code: -32602, message: `Invalid params: session cwd does not match: ${cwd}`, data: undefined },
  });
  assert.equal(t.instances.sessionEnds(topic.id).filter((end) => end.memberId === member.id).length, 0);

  // Back in its own directory the same session resumes.
  outside.set(s1, { cwd });
  await sendTurn(t, topic.id, 'deep', 'BACK\n!acp-no-usage');
  assert.equal(t.instances.session(topic.id, member.id), s1);
  await t.instances.stop({ topicId: topic.id, memberId: member.id }, { force: false });

  // A missing session is recognized from the envelope alone and replaced by a new one.
  outside.remove(s1);
  const replacement = await sendTurn(t, topic.id, 'deep', 'NEW SESSION\n!acp-no-usage');
  assert.notEqual(replacement.sessionId, s1);
  assert.deepEqual(t.instances.sessionEnds(topic.id).filter((end) => end.memberId === member.id).map(({ sessionId, reason }) => ({ sessionId, reason })), [{ sessionId: s1, reason: 'gone' }]);

  const plain = t.members.save({ name: 'Plain', handle: 'plain', adapter: 'fake-resume-standard' });
  const kept = await sendTurn(t, topic.id, 'plain', 'START\n!acp-no-usage');
  await t.instances.stop({ topicId: topic.id, memberId: plain.id }, { force: false });
  outside.remove(kept.sessionId!);
  const fresh = await sendTurn(t, topic.id, 'plain', 'NEW SESSION\n!acp-no-usage');
  assert.notEqual(fresh.sessionId, kept.sessionId);
  assert.deepEqual(t.instances.sessionEnds(topic.id).filter((end) => end.memberId === plain.id).map(({ sessionId, reason }) => ({ sessionId, reason })), [{ sessionId: kept.sessionId, reason: 'gone' }]);

  // A client that declares loadSession keeps session/load.
  const loaded = await sendTurn(t, topic.id, 'loader', 'START\n!acp-no-usage');
  await t.instances.stop({ topicId: topic.id, memberId: loader.id }, { force: false });
  await sendTurn(t, topic.id, 'loader', 'AGAIN\n!acp-no-usage');
  assert.equal(t.instances.session(topic.id, loader.id), loaded.sessionId);
  assert.equal(outside.read()[loaded.sessionId!]!.reopened, 'session/load');
});

test('session ends distinguish sealed, prompt, gone, adopted, adapter and legacy history', async (test) => {
  const client = controlledSessions();
  const t = await testHost(undefined, [client.plugin, await fake()]);
  test.after(() => t.close());

  // A manual seal ends the session directly without running an extra client turn.
  const handoffMember = t.members.save({ name: 'Handy', handle: 'handy', adapter: 'continuity-controlled' });
  const handoffTopic = t.topics.create({ title: 'handoff outcome' });
  const initial = await controlledTurn(client, t, handoffTopic.id, 'handy', 'START');
  const handoffSession = initial.sessionId!;
  const sealRequest = () => fetch(`${t.host.url}/api/topics/${handoffTopic.id}/seal`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ memberId: handoffMember.id }),
  });
  assert.equal((await sealRequest()).status, 200);
  assert.equal(client.waiting(handoffTopic.id), undefined);
  assert.equal(t.a2a.turns(handoffTopic.id).length, 1);
  assert.equal(t.instances.session(handoffTopic.id, handoffMember.id), undefined);
  assert.deepEqual(t.instances.sessionEnds(handoffTopic.id).map(({ sessionId, reason }) => ({ sessionId, reason })), [{ sessionId: handoffSession, reason: 'sealed' }]);
  const sealedParticipant = t.participants(handoffTopic.id).find((item) => item.memberId === handoffMember.id)!;
  assert.equal(sealedParticipant.state, 'sealed');
  assert.equal(sealedParticipant.sessions.find((session) => session.sessionId === handoffSession)?.kind, 'previous');
  assert.equal(sealedParticipant.sessions.find((session) => session.sessionId === handoffSession)?.reason, 'sealed');

  // A prompt change whose adapter requires a new session ends the old one as prompt.
  const promptMember = t.members.save({ name: 'Prompted', handle: 'prompted', adapter: 'continuity-controlled' });
  const promptTopic = t.topics.create({ title: 'prompt requires new session' });
  const promptFirst = await controlledTurn(client, t, promptTopic.id, 'prompted', 'START');
  client.controlled.applies.prompt = 'new-session';
  writeFileSync(join(t.home, 'prompts/rules.md'), `${readFileSync(join(t.home, 'prompts/rules.md'), 'utf8')}\nNEW SESSION MARKER\n`);
  const promptSecond = await controlledTurn(client, t, promptTopic.id, 'prompted', 'NEXT');
  client.controlled.applies.prompt = 'restart';
  assert.notEqual(promptSecond.sessionId, promptFirst.sessionId);
  assert.deepEqual(t.instances.sessionEnds(promptTopic.id).map(({ sessionId, reason }) => ({ sessionId, reason })), [{ sessionId: promptFirst.sessionId, reason: 'prompt' }]);

  // Taking over a replacement ends the replaced session as adopted, and removing that row models legacy history.
  const adoptMember = t.members.save({ name: 'Adopter', handle: 'adopter', adapter: 'continuity-controlled' });
  const adoptTopic = t.topics.create({ title: 'adopt replacement' });
  const adoptFirst = await controlledTurn(client, t, adoptTopic.id, 'adopter', 'START');
  assert.equal((await t.instances.adopt(adoptTopic.id, adoptMember.id, 'replacement')).replaced, adoptFirst.sessionId);
  assert.deepEqual(t.instances.sessionEnds(adoptTopic.id).map(({ sessionId, reason }) => ({ sessionId, reason })), [{ sessionId: adoptFirst.sessionId, reason: 'adopted' }]);
  let participant = t.participants(adoptTopic.id).find((item) => item.memberId === adoptMember.id)!;
  assert.equal(participant.sessions.find((session) => session.sessionId === adoptFirst.sessionId)?.reason, 'adopted');
  const db = new DatabaseSync(join(t.home, 'hostlet.db'));
  db.prepare('DELETE FROM session_ends WHERE topic_id = ? AND member_id = ? AND session_id = ?').run(adoptTopic.id, adoptMember.id, adoptFirst.sessionId);
  db.close();
  participant = t.participants(adoptTopic.id).find((item) => item.memberId === adoptMember.id)!;
  const legacy = participant.sessions.find((session) => session.sessionId === adoptFirst.sessionId)!;
  assert.equal(legacy.kind, 'previous');
  assert.equal(legacy.reason, undefined);
  assert.notEqual(participant.state, 'sealed');

  // Switching the member to another adapter ends the stored session as adapter.
  const switchMember = t.members.save({ name: 'Switcher', handle: 'switcher', adapter: 'continuity-controlled' });
  const switchTopic = t.topics.create({ title: 'adapter switch' });
  const switchFirst = await controlledTurn(client, t, switchTopic.id, 'switcher', 'START');
  t.members.save({ ...switchMember, adapter: 'continuity-other' });
  const initialEndAt = t.instances.sessionEnds(switchTopic.id)[0]!.at;
  await delay(2);
  t.members.save({ ...switchMember, adapter: 'continuity-other', name: 'Switcher Renamed' });
  assert.equal(t.instances.sessionEnds(switchTopic.id)[0]!.at, initialEndAt);
  const switchSecond = await controlledTurn(client, t, switchTopic.id, 'switcher', 'NEXT');
  assert.notEqual(switchSecond.sessionId, switchFirst.sessionId);
  assert.deepEqual(t.instances.sessionEnds(switchTopic.id).map(({ sessionId, reason }) => ({ sessionId, reason })), [{ sessionId: switchFirst.sessionId, reason: 'adapter' }]);

  // A genuinely missing ACP session ends as gone.
  const outside = scene();
  test.after(() => rmSync(outside.dir, { recursive: true, force: true }));
  const goneMember = t.members.save({ name: 'Goner', handle: 'goner', adapter: 'fake' });
  const goneTopic = t.topics.create({ title: 'gone session' });
  const goneFirst = await sendTurn(t, goneTopic.id, 'goner', 'START\n!acp-no-usage');
  await t.instances.stop({ topicId: goneTopic.id, memberId: goneMember.id }, { force: false });
  outside.remove(goneFirst.sessionId!);
  const goneSecond = await sendTurn(t, goneTopic.id, 'goner', 'NEXT\n!acp-no-usage');
  assert.notEqual(goneSecond.sessionId, goneFirst.sessionId);
  assert.deepEqual(t.instances.sessionEnds(goneTopic.id).map(({ sessionId, reason }) => ({ sessionId, reason })), [{ sessionId: goneFirst.sessionId, reason: 'gone' }]);

  for (const [topicId, memberId] of [
    [promptTopic.id, promptMember.id], [adoptTopic.id, adoptMember.id], [switchTopic.id, switchMember.id], [goneTopic.id, goneMember.id],
  ] as const) {
    assert.notEqual(t.participants(topicId).find((item) => item.memberId === memberId)?.state, 'sealed');
  }
});
