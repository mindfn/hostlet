import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { AcpClient, WatchedFailure } from '@hostlet/adapter-kit';
import { echoAdapter } from './fixtures/echo-adapter.ts';
import { acpHooksAdapterPlugin } from './fixtures/acp-hooks-adapter.ts';
import type { Events } from '../src/runtime/runtime.ts';
import * as sdk from '../src/sdk/index.ts';
import { sessionStore, type KeptSession } from './fixtures/acp-sessions.ts';
import type { TurnEndContext } from '../src/sdk/hooks.ts';
import { checkUsageSummary, mention, onPhase, testDirectory, testHost, until } from './helpers.ts';

/** What recovery keeps about a failure, read from its own records: nothing else in the host asks it. */
type RecoveryHost = { home: string; host: { runtime: { get(name: 'store'): { db: { prepare(sql: string): { get(...args: string[]): unknown } } } } } };
const recoveryWaiting = (t: RecoveryHost, replyId: string, turnId: string) => {
  const file = join(t.home, 'data', 'recovery', 'pending.json');
  if (!existsSync(file)) return false;
  const saved = JSON.parse(readFileSync(file, 'utf8')) as { items?: { replyId: string; turnId: string }[]; candidates?: { replyId: string; turnId: string }[] };
  return [...saved.items ?? [], ...saved.candidates ?? []].some((item) => item.replyId === replyId && item.turnId === turnId);
};
const recoveryGaveUp = (t: RecoveryHost, replyId: string, turnId: string) =>
  !!t.host.runtime.get('store').db.prepare('SELECT 1 FROM recovery_gave_up WHERE turn_id = ? AND reply_id = ?').get(turnId, replyId);


const { acpClientPlugin } = await import('@hostlet/adapter-kit');
const fakeScript = fileURLToPath(new URL('./fake-acp.ts', import.meta.url));
const devinMember = { name: 'Dev', handle: 'dev', adapter: 'devin', options: { command: `"${process.execPath}" "${fakeScript}"` } };

/** A client that keeps its sessions in a file (tests/fake-acp.ts), so a test can make one "outside the host" by writing it there. */
const fake = (prepare?: AcpClient['prepare']) => acpClientPlugin(sdk, { id: 'fake', title: 'Fake', command: process.execPath, args: [fakeScript], sessions: true, prepare }, 'a pretend ACP client');

function scene(sessions: (dir: (name: string) => string) => Record<string, KeptSession>) {
  const root = testDirectory('hostlet-outside-');
  const file = join(root, 'sessions.db');
  const store = sessionStore(file);
  // The client keeps the real path of a session's directory; the test names directories the way a person would.
  const dir = (name: string) => {
    mkdirSync(join(root, name), { recursive: true });
    return join(root, name);
  };
  const real = (name: string) => realpathSync(dir(name));
  for (const [id, session] of Object.entries(sessions(real))) store.set(id, session);
  process.env.FAKE_ACP_STORE = file;
  return {
    dir,
    kept: store.read,
    set: (id: string, change: Partial<KeptSession>) => store.set(id, { ...store.read()[id]!, ...change }),
    remove: store.remove,
    release: () => writeFileSync(`${file}.release`, ''),
  };
}

test('Kimi keeps tool preambles in the trace and ordinary ACP clients keep streaming their text', async (test) => {
  scene(() => ({}));
  const t = await testHost(undefined, [fake()]);
  test.after(() => t.close());
  for (const [adapter, instruction, expected] of [
    ['kimi', '!work-before-answer', 'English answer.\n\n第二段。'],
    ['kimi', '!work-before-silence', ''],
    ['fake', '!work-before-answer', 'Checking the source.\n\nEnglish answer.\n\n第二段。'],
  ] as const) {
    const member = t.members.save({ name: adapter + instruction, adapter, options: { command: devinMember.options.command } });
    const topic = t.topics.create({ title: instruction }).id;
    const emitted: string[] = [];
    const off = t.host.runtime._listen('instance.event', payload => {
      const { topicId, event } = payload as Events['instance.event'];
      if (topicId === topic && event.type === 'text') emitted.push(event.delta);
    });
    t.say(topic, mention(member.handle) + '\n' + instruction);
    await until(() => !!t.a2a.turns(topic)[0]?.endedAt, 'ACP reply to settle');
    off();
    const turn = t.a2a.turns(topic)[0]!;
    assert.equal(turn.status, 'completed');
    assert.equal(t.messages.get(turn.replyId)?.content, expected);
    if (adapter === 'kimi') {
      assert.ok(!emitted.join('').includes('Checking the source.'));
      const first = turn.trace!.parts[0];
      assert.deepEqual(first, { type: 'thinking', text: 'Checking the source.' });
    }
  }
});

function fakeAgyCommand() {
  const windows = process.platform === 'win32';
  const path = join(testDirectory('hostlet-agy-executable-'), windows ? 'agy.cmd' : 'agy');
  const args = [process.execPath, fakeScript];
  const line = windows
    ? `@echo off\r\n${args.map((arg) => `"${arg}"`).join(' ')} --fixture-agy %*\r\n`
    : `#!/bin/sh\nexec ${args.map((arg) => `'${arg.replaceAll("'", "'\\''")}'`).join(' ')} --fixture-agy "$@"\n`;
  writeFileSync(path, line, { mode: 0o755 });
  return `"${path}" acp`;
}

async function supersedeScene(test: TestContext, mode: string) {
  const outside = scene(() => ({}));
  const t = await testHost();
  const member = t.members.save({ name: 'Gemini', handle: 'gemini', adapter: 'agy', options: { command: fakeAgyCommand() } });
  const topic = t.topics.create({ title: 'ACP prompt supersession' }).id;
  const events: Events['instance.event']['event'][] = [];
  const off = t.host.runtime._listen('instance.event', (event) => {
    const item = event as Events['instance.event'];
    if (item.topicId === topic && item.memberId === member.id) events.push(item.event);
  });
  test.after(async () => {
    outside.release();
    off();
    await t.close();
  });
  const say = (text: string, replyTo?: string) => t.a2a.send({
    topicId: topic, from: { kind: 'member', id: 'owner' }, content: `${mention(member.handle)} ${text}`, ...(replyTo ? { replyTo } : {}),
  }).message;
  const saw = (text: string) => events.some((event) => event.type === 'text' && event.delta.includes(text));
  const turns = () => t.a2a.turns(topic);
  const first = say(`Initial request\n!supersede-${mode}`);
  return { t, topic, member, outside, say, saw, events, turns, first };
}

for (const count of [1, 2]) {
  test(`agy appends ${count} time(s) within one turn and sums the prompt reply deltas`, async (test) => {
    const { t, topic, turns, say, saw, events, outside, first } = await supersedeScene(test, count === 1 ? 'once' : 'twice');
    await until(() => saw('Started the first request.'), 'the first agy prompt to stream');
    const id = turns()[0]!.id;
    const appended: string[] = [];
    for (let i = 1; i <= count; i++) {
      appended.push(say(`Added input ${i}`, first.id).id);
      await until(() => saw(`Continued after append ${i}.`), `output after early prompt reply ${i}`);
      assert.equal(turns().length, 1);
      assert.equal(turns()[0]?.id, id);
      assert.equal(turns()[0]?.status, 'running');
      assert.equal(turns()[0]?.usage?.inputTokens, 125);
    }
    await checkUsageSummary(t.host.url, topic, turns());
    outside.release();
    await until(() => !!turns()[0]?.endedAt, 'the latest prompt to finish the turn');
    assert.equal(turns().length, 1);
    const [turn] = turns();
    assert.equal(turn!.status, 'completed');
    assert.deepEqual(turn!.usage, {
      inputTokens: 432, outputTokens: 40, cachedReadTokens: 70, cachedWriteTokens: 12,
      totalTokens: 472, contextUsed: 430, contextSize: 4096,
    });
    const reply = t.messages.get(turn!.replyId)!;
    assert.deepEqual(reply.read, [first.id, ...appended]);
    assert.match(reply.content, /Started the first request\.[\s\S]*Finished on the latest request\./);
    assert.ok(turn!.trace?.parts.some((part) => part.type === 'tool' && part.status === 'done'));
    assert.ok((reply.steps?.tools ?? 0) >= 1);
    assert.equal(events.filter((event) => event.type === 'turn_end').length, 1);
    await checkUsageSummary(t.host.url, topic, [turn!]);
  });
}

test('agy cancels the superseding request and keeps the first segment usage', async (test) => {
  const { t, topic, member, turns, say, saw, events, first } = await supersedeScene(test, 'cancel');
  await until(() => saw('Started the first request.'), 'the first prompt to stream');
  say('Added before cancellation', first.id);
  await until(() => saw('Continued after append 1.'), 'the superseding prompt to stream');
  await t.instances.interrupt(topic, member.id);
  await until(() => !!turns()[0]?.endedAt, 'the cancellation to settle');
  assert.equal(turns().length, 1);
  const [turn] = turns();
  assert.equal(turn!.status, 'canceled');
  assert.equal(turn!.usage?.inputTokens, 125);
  assert.equal(turn!.usage?.outputTokens, 10);
  assert.ok(turn!.trace?.parts.some((part) => part.type === 'tool' && part.status === 'failed'));
  assert.ok((t.messages.get(turn!.replyId)!.steps?.failed ?? 0) >= 1);
  assert.deepEqual(events.filter((event) => event.type === 'turn_end'), [{ type: 'turn_end', turn: turn!.id, outcome: 'canceled' }]);
});

test('agy waits for an unconfirmed append when the current owner fails', async (test) => {
  const { t, turns, say, saw, outside, events, first } = await supersedeScene(test, 'unconfirmed');
  await until(() => saw('Started the first request.'), 'first prompt');
  const second = say('Take over', first.id);
  await until(() => saw('Append awaiting confirmation.'), 'initial error with append still pending');
  assert.equal(turns()[0]?.status, 'running');
  outside.release();
  await until(() => !!turns()[0]?.endedAt, 'the append to confirm and finish');
  const [turn] = turns();
  assert.equal(turns().length, 1);
  assert.equal(turn!.status, 'completed');
  assert.equal(turn!.usage?.inputTokens, 432);
  assert.deepEqual(t.messages.get(turn!.replyId)!.read, [first.id, second.id]);
  assert.equal(events.filter(event => event.type === 'turn_end').length, 1);
});

test('agy ends on the accepted append even when the original prompt never replies', async (test) => {
  const { t, turns, say, saw, events, first } = await supersedeScene(test, 'missing');
  await until(() => saw('Started the first request.'), 'first prompt');
  const second = say('Take over', first.id);
  await until(() => saw('Newest request answered.'), 'append result');
  await until(() => !!turns()[0]?.endedAt, 'owner to end without the old prompt');
  const [turn] = turns();
  assert.equal(turns().length, 1);
  assert.equal(turn!.status, 'completed');
  assert.equal(turn!.usage?.inputTokens, 307);
  assert.deepEqual(t.messages.get(turn!.replyId)!.read, [first.id, second.id]);
  assert.equal(events.filter(event => event.type === 'turn_end').length, 1);
});

test('agy reports an append error before a late superseded reply and does not redeliver the append', async (test) => {
  const { t, turns, say, saw, outside, events, first } = await supersedeScene(test, 'protocol-error');
  await until(() => saw('Started the first request.'), 'first prompt');
  const second = say('Take over', first.id);
  await until(() => !!turns()[0]?.endedAt, 'owner failure before releasing the old reply');
  const [turn] = turns();
  assert.equal(turn!.status, 'failed');
  assert.equal(turn!.error, 'Latest prompt reported an error');
  assert.deepEqual(t.messages.get(turn!.replyId)!.terminal, { status: 'failed', reason: turn!.error });
  assert.deepEqual(turn!.trace?.delivered, [first.id, second.id]);
  outside.release();
  say('Next turn', first.id);
  await until(() => turns().length >= 2 && turns().every(item => item.endedAt), 'following turn');
  assert.equal(turns().length, 2);
  assert.equal(turns().find(item => item.id !== turn!.id)?.status, 'completed');
  assert.equal(events.filter(event => event.type === 'turn_end').length, 2);
});

for (const [mode, marker, reason] of [
  ['step-error', 'Continued after append 1.', /Error 404/],
  ['rpc-error', 'Continued after append 1.', /Latest prompt failed/],
] as const) {
  test(`agy reports ${mode} from the latest prompt after the first has yielded`, async (test) => {
    const { t, turns, say, saw, outside, events, first } = await supersedeScene(test, mode);
    await until(() => saw('Started the first request.'), 'the first prompt to stream');
    say('Added before failure', first.id);
    await until(() => saw(marker), 'output while one RPC is still pending');
    assert.equal(turns()[0]?.status, 'running');
    assert.equal(events.filter((event) => event.type === 'turn_end').length, 0);
    outside.release();
    await until(() => !!turns()[0]?.endedAt, 'the failure to settle');
    assert.equal(turns().length, 1);
    const [turn] = turns();
    assert.equal(turn!.status, 'failed');
    assert.match(turn!.error ?? '', reason);
    assert.equal(turn!.usage?.inputTokens, mode === 'step-error' ? 432 : 125);
    const reply = t.messages.get(turn!.replyId)!;
    assert.deepEqual(reply.terminal, { status: 'failed', reason: turn!.error });
    assert.match(reply.content, /Started the first request/);
    assert.equal(events.filter((event) => event.type === 'turn_end').length, 1);
  });
}

test('agy refuses append during the first prompt backoff and accepts it after retry', async (test) => {
  const { t, topic, member, turns, say, saw, events, outside, first } = await supersedeScene(test, 'busy');
  await until(() => events.some((event) => event.type === 'usage' && event.usage.contextUsed === 1), 'the busy response');
  const turnId = turns()[0]!.id;
  await assert.rejects(t.instances.append(topic, member.id, { turnId, text: 'Must not reach the client' }), /等待重试/);
  assert.equal(Object.values(outside.kept())[0]!.heard.length, 1);
  await until(() => saw('Started the first request.'), 'the retried prompt to stream');
  say('Added after backoff', first.id);
  await until(() => saw('Continued after append 1.'), 'the append to reach the active retry');
  outside.release();
  await until(() => !!turns()[0]?.endedAt, 'the retried turn to end');
  assert.equal(turns().length, 1);
  assert.equal(turns()[0]?.status, 'completed');
  assert.equal(Object.values(outside.kept())[0]!.heard.length, 3);
});

test('ACP refuses append locally while a permission request is pending and delivers it on the next turn', async (test) => {
  const outside = scene(() => ({}));
  let attemptedAppend = false;
  const t = await testHost(undefined, [{
    name: 'test-append-probe',
    start(ctx) {
      ctx.use({
        phase: sdk.Phase.TURN_INIT,
        handle({ append }) {
          if (append) attemptedAppend = true;
        },
        get: () => ({ title: 'test append probe' }),
      });
    },
  }]);
  test.after(() => t.close());
  const member = t.members.save({ name: 'Gemini', handle: 'gemini', adapter: 'agy', options: { command: fakeAgyCommand() } });
  const topic = t.topics.create({ title: 'ACP permission append guard' }).id;
  const cards = t.host.runtime.get('cards');
  t.config.set('settings', 'a2a.autoAllow', false);
  const first = t.say(topic, `${mention(member.handle)} confirm\n!acp-ask`).message;
  await until(() => cards.pending({ topicId: topic }).length === 1, 'an ACP permission request');
  const firstTurnId = t.a2a.turns(topic)[0]!.id;
  await assert.rejects(t.instances.append(topic, member.id, { turnId: firstTurnId, text: 'Direct append during permission' }), /等待权限确认/);

  const followUp = t.a2a.send({
    topicId: topic, from: { kind: 'member', id: 'owner' }, content: `${mention(member.handle)} Follow up during permission`, replyTo: first.id,
  }).message;
  await until(() => attemptedAppend, 'a2a to attempt appending the follow-up while permission is pending');
  // Let the refused append settle before answering the permission card.
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(Object.values(outside.kept())[0]!.heard.length, 1, 'no second prompt should be sent while a permission card is open');
  assert.ok(t.a2a.unread(topic).some((u) => u.messageId === followUp.id));
  assert.deepEqual(t.a2a.live(topic)[0]?.read, [first.id]);

  const [source] = cards.pending({ topicId: topic });
  const [ask] = source!.parts;
  assert.ok(ask?.type === 'card');
  cards.answer(source!.id, 'owner', { ask: ask.ask, rev: ask.rev, picked: ['once'] });

  await until(() => t.a2a.turns(topic).filter((turn) => turn.endedAt).length === 2, 'both turns to complete');
  const [turn2, turn1] = t.a2a.turns(topic);
  assert.equal(turn1!.status, 'completed');
  assert.deepEqual(t.messages.get(turn1!.replyId)!.read, [first.id]);
  assert.equal(t.messages.get(turn1!.replyId)!.content, 'permission: once');
  assert.equal(turn2!.status, 'completed');
  assert.deepEqual(t.messages.get(turn2!.replyId)!.read, [followUp.id]);
  assert.equal(t.a2a.unread(topic).filter((u) => u.memberId !== 'owner').length, 0);
});

test('agy append refused by client RPC error keeps message unread, preserves primary turn completion and @ dispatch', async (test) => {
  const { t, topic, member, turns, say, saw, events, outside, first } = await supersedeScene(test, 'refuse');
  const bob = t.members.save({ name: 'Bob', handle: 'bob', adapter: 'echo' });
  await until(() => saw('Started the first request.'), 'the first agy prompt to stream');
  const followUp = say('Background completion arriving during permission race', first.id);
  await until(() => Object.values(outside.kept())[0]!.heard.length === 2, 'the client to receive and reject the appended prompt');
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.ok(t.a2a.unread(topic).some((u) => u.messageId === followUp.id), 'the rejected append stays unread');
  assert.equal(turns().length, 1);
  assert.equal(turns()[0]?.status, 'running');
  assert.deepEqual(t.a2a.live(topic)[0]?.read, [first.id]);
  assert.equal(events.filter((event) => event.type === 'turn_end').length, 0);

  outside.release();
  await until(
    () => turns().filter((turn) => turn.memberId === member.id && turn.endedAt).length === 2
      && turns().some((turn) => turn.memberId === bob.id && turn.status === 'completed'),
    'primary turn to complete, @bob to be dispatched, and rejected follow-up to run on next turn',
  );

  const [turn2, turn1] = turns().filter((turn) => turn.memberId === member.id);
  assert.equal(turn1!.status, 'completed');
  assert.equal(turn1!.error, null);
  assert.equal(turn1!.usage?.inputTokens, 125);
  const reply1 = t.messages.get(turn1!.replyId)!;
  assert.equal(reply1.terminal, undefined);
  assert.deepEqual(reply1.read, [first.id]);
  assert.match(reply1.content, /@bob please take over\.\nFinished primary request\./);

  const bobTurn = turns().find((turn) => turn.memberId === bob.id);
  assert.equal(bobTurn?.status, 'completed');
  assert.deepEqual(t.messages.get(bobTurn!.replyId)!.read, [reply1.id]);

  assert.equal(turn2!.status, 'completed');
  assert.deepEqual(t.messages.get(turn2!.replyId)!.read, [followUp.id]);
  assert.equal(t.a2a.unread(topic).filter((u) => u.memberId !== 'owner').length, 0);
});

test('agy recovers from a refused append and accepts a later append within the same turn', async (test) => {
  const { t, topic, member, turns, say, saw, outside, first } = await supersedeScene(test, 'refuse-then-accept');
  await until(() => saw('Started the first request.'), 'the first agy prompt to stream');
  const turnId = turns()[0]!.id;
  await assert.rejects(
    t.instances.append(topic, member.id, { turnId, text: 'First append hits permission race' }),
    /waiting for a permission or question answer/,
  );
  assert.equal(turns()[0]?.status, 'running');

  const second = say('Second append after permission clears', first.id);
  await until(() => saw('Continued after append 1.'), 'the subsequent append to supersede normally');
  outside.release();
  await until(() => !!turns()[0]?.endedAt, 'the superseded turn to complete');
  assert.equal(turns().length, 1);
  const [turn] = turns();
  assert.equal(turn!.status, 'completed');
  assert.deepEqual(t.messages.get(turn!.replyId)!.read, [first.id, second.id]);
  assert.equal(turn!.usage?.inputTokens, 432);
});

test('stopping an agy instance rejects an in-flight supersede append without hanging', async (test) => {
  const { t, topic, member, turns, saw } = await supersedeScene(test, 'hang-append');
  await until(() => saw('Started the first request.'), 'the first agy prompt to stream');
  const turnId = turns()[0]!.id;
  const pending = t.instances.append(topic, member.id, { turnId, text: 'Append interrupted by stop' });
  await t.instances.stop({ topicId: topic, memberId: member.id }, { force: true });
  await assert.rejects(pending, /这一轮已结束/);
  await until(() => turns()[0]?.status === 'canceled', 'the stopped turn to settle as canceled');
});

const at = (minutes: number) => new Date(Date.UTC(2026, 10, 23, 10, minutes)).toISOString();

test('a tool step is named after the tool, and its input starts with the command or the file', async () => {
  scene(() => ({}));
  const t = await testHost(undefined, [fake()]);
  const file = '/work/src/index.ts', long = `grep -rn "answered" ${'/work/src/plugins/ '.repeat(12)}| head -n 60`;
  const steps = async (member: { handle: string }, calls: { update: object; later?: object }[]) => {
    const topic = t.topics.create({ title: `Tools of ${member.handle}` });
    const updates = calls.flatMap(({ update, later }, i) => [
      { sessionUpdate: 'tool_call', toolCallId: `t${i}`, status: 'pending', ...update },
      { sessionUpdate: 'tool_call_update', toolCallId: `t${i}`, status: 'completed', ...later },
    ]);
    t.say(topic.id, `${mention(member.handle)}\n!acp-updates ${JSON.stringify(updates)}`);
    await until(() => !!t.a2a.turns(topic.id)[0]?.endedAt, 'the tools to be reported');
    return t.a2a.turns(topic.id)[0]!.trace!.parts.flatMap((part) => part.type === 'tool' ? [[part.name, part.input, part.agent]] : []);
  };
  try {
    const plain = t.members.save({ name: 'Plain', handle: 'plain', adapter: 'fake' });
    assert.deepEqual(await steps(plain, [
      // ACP's `name` is the tool; a later title describes the call and does not rename it.
      { update: { name: 'bash', title: 'bash', kind: 'execute', rawInput: {} }, later: { title: long, kind: 'execute', rawInput: { command: long } } },
      { update: { name: 'run_command', title: 'task build', kind: 'execute', rawInput: { command: 'task build' } } },
      { update: { name: 'subagent', title: 'Map the callers', kind: 'think', rawInput: { prompt: 'Find them' } } },
      // Without one, the kind says it.
      { update: { title: `Running: ${long}`, kind: 'execute', rawInput: { command: long } } },
      { update: { title: 'task build', kind: 'execute', rawInput: { command: 'task build' } } },
      { update: { title: `Reading ${file}`, kind: 'read', locations: [{ path: file }], rawInput: { path: file } } },
      { update: { title: `Editing ${file}`, kind: 'edit', locations: [{ path: file }], rawInput: { path: file, old_string: 'a', new_string: 'b' } } },
      { update: { title: 'Wrote note.txt', kind: 'edit', rawInput: { content: 'a', file_path: file } } },
      { update: { title: 'Edit', kind: 'edit', locations: [{ path: '' }], rawInput: { filePath: file } } },
      { update: { title: 'Patched index.ts', kind: 'edit', locations: [{ path: file }], rawInput: '*** Begin Patch' } },
      // An update leaves out what did not change.
      { update: { title: 'edit', kind: 'edit', locations: [{ path: file }] }, later: { rawInput: { path: file, new_string: 'b' } } },
      { update: { title: "Search for 'alpha'", kind: 'search', locations: [{ path: '.' }], rawInput: { query: 'alpha', path: '.' } } },
      // When the kind does not say which tool it is either, the title leads the input: MCP tools and sub-agents.
      { update: { title: 'mcp__hostlet__topic_read', kind: 'other', rawInput: { limit: 2 } } },
      { update: { title: 'Calling echo_text from demo', rawInput: { text: 'yo' } }, later: { title: 'Called echo_text from demo' } },
      { update: { title: 'Agent: map the callers', kind: 'think', rawInput: { prompt: 'Find them' } } },
      { update: { title: 'Updating todo list' }, later: { rawInput: { todos: [] } } },
      { update: { title: 'uptime', rawInput: { command: 'uptime' } } },
      { update: { title: 'Look', rawInput: { pattern: 'a' } }, later: { title: "Search for 'a'", kind: 'search' } },
      { update: {} },
      // A name, kind or argument that comes later takes the place of the title that stood in for it.
      { update: { title: 'Read checkpoint' }, later: { kind: 'read' } },
      { update: { title: 'Read checkpoint', kind: 'read' } },
      { update: { title: 'Look it up' }, later: { name: 'run_subagent' } },
      { update: { title: 'Look it up' }, later: { title: 'Task completed' } },
      { update: { name: 'bash', title: 'ls', kind: 'execute', rawInput: { command: 'ls' } }, later: { name: '', rawInput: '' } },
      { update: { name: '', title: 'ls', kind: 'execute', rawInput: { command: 'ls' } } },
    ]), [
      ['bash', long, undefined],
      ['run_command', 'task build', undefined],
      ['subagent', '{"prompt":"Find them"}', true],
      ['shell', long, undefined],
      ['shell', 'task build', undefined],
      ['read', file, undefined],
      ['edit', `${file}\n{"old_string":"a","new_string":"b"}`, undefined],
      ['edit', `${file}\n{"content":"a"}`, undefined],
      ['edit', file, undefined],
      ['edit', `${file}\n*** Begin Patch`, undefined],
      ['edit', `${file}\n{"new_string":"b"}`, undefined],
      ['search', '{"query":"alpha","path":"."}', undefined],
      ['tool', 'mcp__hostlet__topic_read\n{"limit":2}', undefined],
      ['tool', 'Called echo_text from demo\n{"text":"yo"}', undefined],
      ['tool', 'Agent: map the callers\n{"prompt":"Find them"}', true],
      ['tool', 'Updating todo list\n{"todos":[]}', undefined],
      ['tool', 'uptime', undefined],
      ['search', '{"pattern":"a"}', undefined],
      ['tool', undefined, undefined],
      ['read', 'Read checkpoint', undefined],
      ['read', 'Read checkpoint', undefined],
      ['run_subagent', '', true],
      ['tool', 'Task completed', undefined],
      ['bash', 'ls', undefined],
      ['shell', 'ls', undefined],
    ]);

    const agy = t.members.save({ name: 'Gemini', handle: 'gemini', adapter: 'agy', options: { command: fakeAgyCommand() } });
    const mcp = { name: 'call_mcp_tool', title: 'MCP Tool echo_text', kind: 'execute', rawInput: { Arguments: { text: 'yo' }, ServerName: 'demo', ToolName: 'echo_text' } };
    assert.deepEqual(await steps(agy, [
      { update: { name: 'run_command', title: long, kind: 'execute', rawInput: { CommandLine: long, WaitMsBeforeAsync: 5000, toolSummary: 'Look' } } },
      { update: { name: 'read_file', title: 'File src/index.ts', kind: 'read', locations: [{ path: file }], rawInput: { EndLine: 9, Path: file } } },
      { update: { name: 'write_file', title: 'File a.ts', kind: 'edit', rawInput: { Content: 'a', Path: file } } },
      { update: mcp, later: mcp },
      { update: mcp, later: { name: 'call_mcp_tool', title: 'MCP Tool echo_text' } },
      { update: { ...mcp, rawInput: { ...mcp.rawInput, Arguments: { text: 'y'.repeat(9000) } } } },
      { update: { name: 'mcp_hostlet_topic_read', title: 'Run mcp_hostlet_topic_read', kind: 'other', rawInput: { limit: 2 } } },
    ]), [
      ['run_command', long, undefined],
      ['read_file', `${file}\n{"EndLine":9}`, undefined],
      ['write_file', `${file}\n{"Content":"a"}`, undefined],
      ['mcp_demo_echo_text', '{"text":"yo"}', undefined],
      ['mcp_demo_echo_text', '{"text":"yo"}', undefined],
      ['mcp_demo_echo_text', `{"text":"${'y'.repeat(9000)}`.slice(0, 2000), undefined],
      ['mcp_hostlet_topic_read', '{"limit":2}', undefined],
    ]);

    // Kimi's first report of a call is titled with the tool's name, and later ones with a sentence.
    const kimi = t.members.save({ name: 'Umbra', handle: 'umbra', adapter: 'kimi', options: { command: fakeAgyCommand() } });
    assert.deepEqual(await steps(kimi, [
      { update: { title: 'TodoList', kind: 'other' }, later: { title: 'Updating todo list', kind: 'other', rawInput: { todos: [] } } },
      { update: { title: 'Grep', kind: 'read' }, later: { title: "Searching for 'a' in /work", kind: 'read', locations: [{ path: '/work' }], rawInput: { pattern: 'a' } } },
      { update: { title: 'Agent', kind: 'other' }, later: { title: 'Launching coder agent: Look', kind: 'other', rawInput: { prompt: 'Look' } } },
      { update: { title: 'Invoke skill demo', kind: 'other', status: 'in_progress', rawInput: { skill: 'demo' } } },
      { update: { title: 'tool', kind: 'other' }, later: { title: 'Running: ls', kind: 'execute', rawInput: { command: 'ls' } } },
      { update: { title: 'tool', kind: 'other' }, later: { title: 'Invoke skill demo', kind: 'other', rawInput: { skill: 'demo' } } },
    ]), [
      ['TodoList', '{"todos":[]}', undefined],
      ['Grep', '/work\n{"pattern":"a"}', undefined],
      ['Agent', '{"prompt":"Look"}', true],
      ['tool', 'Invoke skill demo\n{"skill":"demo"}', undefined],
      ['shell', 'ls', undefined],
      ['tool', 'Invoke skill demo\n{"skill":"demo"}', undefined],
    ]);
  } finally {
    await t.close();
  }
});

test('ACP permission requests expose tool facts to a person and auto-allow replies over the protocol', async () => {
  scene(() => ({}));
  const t = await testHost(undefined, [acpHooksAdapterPlugin(), fake()]);
  t.members.save({ name: 'ACP', handle: 'acp', adapter: 'fake' });
  const topic = t.topics.create({ title: 'Manually confirmed command' });
  const cards = t.host.runtime.get('cards');
  t.config.set('settings', 'a2a.autoAllow', false);
  t.say(topic.id, `${mention('acp')} confirm\n!acp-ask-exec`);
  await until(() => cards.pending({ topicId: topic.id }).length === 1, 'an ACP permission request');
  const [source] = cards.pending({ topicId: topic.id });
  const [ask] = source!.parts;
  assert.ok(ask?.type === 'card');
  assert.equal(ask.title, '执行命令');
  assert.deepEqual(ask.items?.[0]?.fields, [{ label: '工作目录', value: '/fixture/references' }]);
  const payload = JSON.parse(ask.items![0]!.code!.text);
  assert.match(payload.command, /end'$/);
  assert.ok(payload.command.length > 600);
  cards.answer(source!.id, 'owner', { ask: ask.ask, rev: ask.rev, picked: ['deny'] });
  await until(() => t.messages.get(source!.id)?.status === 'completed', 'the peer to receive the selected option');
  assert.equal(t.messages.get(source!.id)?.content, 'permission: deny');

  t.config.set('settings', 'a2a.autoAllow', true);
  await t.host.runtime.disable('cards');
  const auto = t.topics.create({ title: 'Quiet permission' });
  t.say(auto.id, `${mention('acp')} run\n!acp-ask`);
  await until(() => t.a2a.turns(auto.id)[0]?.status === 'completed', 'the peer to receive the allow option');
  const reply = t.messages.page(auto.id).at(-1)!;
  assert.equal(reply.content, 'permission: once', 'the first option the peer supplied was a rejection');
  assert.deepEqual(reply.parts.map((part) => part.type), ['text']);
  assert.deepEqual(reply.steps, { count: 1, tools: 1, failed: 0 });
  assert.deepEqual(t.a2a.turns(auto.id)[0]?.trace?.parts.map((part) => part.type), ['tool', 'text']);
  await t.close();
});

test('opencode startup files are usable until the peer exits and are then released', async () => {
  scene(() => ({}));
  const t = await testHost();
  const command = `"${process.execPath}" "${fileURLToPath(new URL('./fake-acp.ts', import.meta.url))}"`;
  const code = t.members.save({ name: 'Code', handle: 'code', adapter: 'opencode', options: { command } });
  const topic = t.topics.create({ title: 'opencode workspace' });
  const tmp = t.host.home.storage.paths.tmp;
  const settings = () => readdirSync(tmp).filter((name) => name.startsWith('hostlet-opencode-config-'));
  t.say(topic.id, `${mention('code')} hello`);
  await until(() => t.a2a.turns(topic.id)[0]?.status === 'completed', 'opencode to finish its turn');
  const [dir] = settings();
  assert.ok(dir);
  const config = JSON.parse(readFileSync(join(tmp, dir, 'opencode.json'), 'utf8'));
  assert.deepEqual(config.instructions, [join(tmp, dir, 'system.md')]);
  assert.match(readFileSync(config.instructions[0], 'utf8'), /summary\.md.*topic_summary/);
  const pid = t.instances.list().find((i) => i.memberId === code.id)?.pid;
  assert.ok(pid);
  process.kill(pid);
  await until(() => settings().length === 0 && !t.instances.list().length, 'the peer to exit and release its configuration');
  await t.close();
});

test('agy retries a startup diagnostic in the live session, while Kimi can reply without usage', async () => {
  const outside = scene(() => ({}));
  const t = await testHost();
  const command = `"${process.execPath}" "${fileURLToPath(new URL('./fake-acp.ts', import.meta.url))}"`;
  const agy = t.members.save({ name: 'Gemini', handle: 'gemini', adapter: 'agy', options: { command: fakeAgyCommand() } });
  t.members.save({ name: 'Kimi', handle: 'kimi', adapter: 'kimi', options: { command } });
  const one = t.topics.create({ title: 'agy warning' });
  const two = t.topics.create({ title: 'Kimi without token counts' });
  const pid = () => t.instances.list().find((instance) => instance.topicId === one.id)?.pid;
  t.say(one.id, `${mention('gemini')} first request\n!acp-warning`);
  await until(() => t.a2a.turns(one.id)[0]?.status === 'failed', 'the fake agy error to fail its turn');
  const [failed] = t.a2a.turns(one.id);
  assert.ok(failed!.dispatchedAt);
  assert.equal(failed!.error, 'failed to construct executor');
  assert.match(t.messages.get(failed!.replyId)!.content, /⚠ failed to construct executor/);
  const originalPid = pid();
  assert.ok(originalPid);
  assert.equal(t.a2a.retry(one.id, failed!.replyId, failed!.id).mode, 'continue');
  await until(() => t.a2a.turns(one.id)[0]?.status === 'completed', 'the retry to complete');
  const [retried] = t.a2a.turns(one.id);
  assert.equal(retried!.sessionId, failed!.sessionId);
  assert.equal(pid(), originalPid);
  assert.match(outside.kept()[retried!.sessionId!]!.heard[1]!, /^\[系统\] 上一轮未能完成/);

  for (const marker of ['!acp-warning-usage', '!acp-warning-steps']) {
    const number = t.a2a.turns(one.id).length + 1;
    t.say(one.id, `${mention('gemini')} a real warning in a reply\n${marker}`);
    await until(() => t.a2a.turns(one.id).length === number && t.a2a.turns(one.id)[0]?.status === 'completed', 'a reply with usage or steps to complete');
  }
  t.say(two.id, `${mention('kimi')} hello\n!acp-no-usage`);
  await until(() => t.a2a.turns(two.id)[0]?.status === 'completed', 'Kimi to reply without token counts');
  const [kimi] = t.a2a.turns(two.id);
  assert.equal(kimi!.usage, null);
  assert.equal(t.messages.get(kimi!.replyId)!.content, 'a normal reply without usage');

  // A session ID may still be recorded on admission but fail to load when the retry opens its client.
  const original = t.say(one.id, `${mention('gemini')} LOST SESSION REQUEST\n!acp-warning`).message;
  await until(() => t.a2a.turns(one.id)[0]?.status === 'failed', 'another agy failure');
  const [lost] = t.a2a.turns(one.id);
  assert.equal(t.instances.session(one.id, agy.id), lost!.sessionId);
  await t.instances.stop({ topicId: one.id, memberId: agy.id }, { force: false });
  outside.set(lost!.sessionId!, { held: 1234 });
  assert.equal(t.a2a.retry(one.id, lost!.replyId, lost!.id).mode, 'continue');
  await until(() => t.a2a.turns(one.id)[0]?.status === 'failed' && t.a2a.turns(one.id)[0]?.id !== lost!.id, 'the transient session lock to fail the retry');
  const [locked] = t.a2a.turns(one.id);
  assert.equal(locked!.sessionId, lost!.sessionId, 'a transient load error does not open or choose another session');
  assert.equal(t.instances.session(one.id, agy.id), lost!.sessionId);
  assert.equal(t.instances.sessionEnds(one.id).some((end) => end.sessionId === lost!.sessionId), false);

  outside.remove(lost!.sessionId!);
  t.a2a.retry(one.id, locked!.replyId, locked!.id);
  await until(() => t.a2a.turns(one.id)[0]?.status === 'failed' && t.a2a.turns(one.id)[0]?.id !== locked!.id, 'the replay to finish in a new session');
  const [replayed] = t.a2a.turns(one.id);
  assert.notEqual(replayed!.sessionId, lost!.sessionId);
  assert.equal(replayed!.replyId, lost!.replyId);
  assert.match(t.turnInput(replayed), /\[你所在的主题\][\s\S]*\n---\n\n\[系统\] 上一轮未能完成[\s\S]*LOST SESSION REQUEST/);
  assert.deepEqual(replayed!.trace?.delivered, [original.id]);
  assert.deepEqual(t.messages.get(replayed!.replyId)!.read, []);
  assert.ok(t.a2a.pending({ topicId: one.id, memberId: agy.id }).some(({ messageId }) => messageId === original.id));
  assert.deepEqual(t.instances.sessionEnds(one.id).filter((end) => end.sessionId === lost!.sessionId).map((end) => end.reason), ['gone']);
  await t.close();
});

test('ACP reports the failure reason on the finished turn and reply', async () => {
  const reason = 'Client could not run';
  type Evidence = WatchedFailure | undefined | (() => Promise<WatchedFailure | undefined>);
  let evidence: Evidence;
  scene(() => ({}));
  // The check is armed with the variables the client process was started with.
  const armedWith: (string | undefined)[] = [];
  const t = await testHost(undefined, [fake(() => ({
    env: { HOSTLET_TEST_STARTED: 'prepared' },
    watchFailure: (_sessionId, env) => {
      armedWith.push(env.HOSTLET_TEST_STARTED);
      return () => typeof evidence === 'function' ? evidence() : evidence;
    },
  }))]);
  const agent = t.members.save({ name: 'Fake', adapter: 'fake' });
  const topic = t.topics.create({ title: 'Turn outcome' }).id;
  const finished: TurnEndContext[] = [];
  const off = onPhase(t.pluginContext, sdk.Phase.TURN_ENDED, (event) => { finished.push(event); });
  const cases: readonly (readonly [string, Evidence, 'completed' | 'failed' | 'canceled', string | null, sdk.TurnFailure | undefined])[] = [
    ['!acp-no-usage', reason, 'failed', reason, undefined],
    ['!acp-no-usage', { error: reason, failure: 'session' }, 'failed', reason + '\n宿主已自动封存原会话，重试或继续发送消息将开启新会话。', 'session'],
    // A check that answers later holds the turn open until it does.
    ['!acp-no-usage', async () => ({ error: reason }), 'failed', reason, undefined],
    ['!acp-no-usage', async () => undefined, 'completed', null, undefined],
    ['!acp-no-usage', async () => { throw new Error('record unreadable'); }, 'completed', null, undefined],
    ['!acp-429', undefined, 'failed', 'Too many requests', undefined],
    ['!acp-no-usage', undefined, 'completed', null, undefined],
    ['!acp-canceled', reason, 'canceled', null, undefined],
    ['!slow', reason, 'canceled', reason, undefined],
  ];
  try {
    for (const [input, observed, status, error, failure] of cases) {
      const count = finished.length;
      evidence = observed;
      t.say(topic, `${mention(agent.handle)}\n${input}`);
      if (input.startsWith('!slow')) {
        await until(() => t.a2a.live(topic)[0]?.dispatchedAt !== undefined, 'the prompt to be in flight');
        await t.a2a.stop(topic, agent.id);
      }
      await until(() => finished.length > count, `${input} to end`);
      const { turn, message, systemPromptParts, inputParts, followUp, claimFailure, ...reported } = finished[count]!;
      assert.equal(turn.status, status, input);
      assert.equal(turn.error, error, input);
      assert.equal(turn.failure, failure, input);
      assert.equal('retryAt' in turn, false, input);
      assert.equal(Object.isFrozen(systemPromptParts), true, input);
      assert.equal(Object.isFrozen(inputParts), true, input);
      assert.equal(typeof followUp, 'function', input);
      assert.equal(typeof claimFailure, 'function', input);
      assert.deepEqual(message?.terminal, status === 'completed' ? undefined : { status, reason: error }, input);
      assert.deepEqual(reported, {}, input);
    }
    assert.ok(armedWith.length >= cases.length - 1);
    assert.deepEqual(new Set(armedWith), new Set(['prepared']));
  } finally {
    off();
    await t.close();
  }
});

for (const partial of [false, true]) {
  test(`agy retries in place ${partial ? 'after partial output and a slow exit with keepAlive disabled' : 'on the live peer after a failed execution'}`, async () => {
    const outside = scene(() => ({}));
    const t = await testHost();
    const command = fakeAgyCommand();
    const gemini = t.members.save({ name: 'Gemini', handle: 'gemini', adapter: 'agy', options: { command } });
    const topic = t.topics.create({ title: 'agy terminal network failure' });
    const owner = { kind: 'member', id: 'owner' } as const;
    const turns = () => t.a2a.turns(topic.id);
    const outcomes: [string, string][] = [];
    const off = t.host.runtime._listen('instance.event', (payload) => {
      const { topicId, event } = payload as Events['instance.event'];
      if (topicId === topic.id && event.type === 'turn_end') outcomes.push([event.turn, event.outcome]);
    });
    try {
      if (partial) t.config.set('settings', 'instances.keepAlive', false);
      const head = t.a2a.send({ topicId: topic.id, from: owner, content: 'floor head', targets: [] }).message;
      const marker = partial ? '!agy-network-failure-partial' : '!agy-network-failure';
      const sent = t.a2a.send({
        topicId: topic.id, from: owner, replyTo: head.id, targets: [gemini.id], content: `ORIGINAL REQUEST\n${marker}`,
      }).message;
      await until(() => !!turns()[0]?.endedAt, 'the agy turn to finish');
      const [failed] = turns();
      const warning = 'There was a network issue connecting to the server, please try again.';
      const cause = partial ? 'net/http: TLS handshake timeout' : 'refreshing OAuth access token: EOF';
      const reason = `agent executor error: generating and executing: ${cause}`;
      assert.equal(failed!.status, 'failed');
      assert.equal(failed!.error, reason);
      assert.match(t.turnInput(failed), /ORIGINAL REQUEST/);
      assert.deepEqual(failed!.usage, {
        inputTokens: 3_172_439, outputTokens: 9_187, cachedReadTokens: 3_113_191, totalTokens: 3_181_626,
      });
      const reply = t.messages.get(failed!.replyId)!;
      assert.equal(reply.status, 'failed');
      const prefix = partial ? '## Review\nThe change at pages.js#L\n' : '';
      assert.equal(reply.content, `${prefix}⚠ ${warning}`);
      assert.deepEqual(reply.terminal, { status: 'failed', reason });
      assert.deepEqual(failed!.trace?.parts.find((part) => part.type === 'tool'), {
        type: 'tool', id: 'read-checkpoint', name: 'read', input: 'Read checkpoint', status: 'done', kind: 'read', output: 'checkpoint read',
      }, 'the kind an update brings is kept; ones outside ACP ToolKind are not');
      assert.deepEqual(reply.steps, { count: 1, tools: 1, failed: 0 });

      const oldPid = partial ? outside.kept()[failed!.sessionId!]!.held : t.instances.list()[0]?.pid;
      assert.ok(oldPid);
      if (partial) {
        assert.doesNotThrow(() => process.kill(oldPid, 0), 'failure is visible before the client exits');
        t.config.set('settings', 'instances.keepAlive', true);
      }
      const response = await fetch(`${t.host.url}/api/topics/${topic.id}/turns/${reply.id}/retry`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ turnId: failed!.id }),
      });
      assert.equal(response.status, 200);
      assert.equal((await response.json()).mode, 'continue');
      if (partial) {
        assert.equal(turns()[0]!.dispatchedAt, null, 'the retry waits for the old peer to release the session');
        assert.deepEqual(t.instances.list(), []);
        outside.release();
      }
      await until(() => turns().length === 2 && turns()[0]?.status === 'completed', 'the retry to finish');
      const [retried, previous] = turns();
      assert.equal(retried!.sessionId, failed!.sessionId);
      assert.deepEqual(outcomes, [[failed!.id, 'failed'], [retried!.id, 'completed']]);
      const [instance] = t.instances.list();
      assert.ok(instance?.pid);
      if (partial) assert.notEqual(instance.pid, oldPid);
      else assert.equal(instance.pid, oldPid);
      const retry = t.messages.get(retried!.replyId)!;
      assert.equal(retry.id, reply.id);
      assert.equal(retry.replyTo, sent.id);
      assert.equal(retry.thread, head.id);
      assert.deepEqual(retry.read, [sent.id]);
      const [firstInput, retryInput] = outside.kept()[retried!.sessionId!]!.heard;
      assert.match(firstInput!, /ORIGINAL REQUEST/);
      assert.match(retryInput!, /上一轮未能完成.*接着刚才中断的地方继续/);
      assert.doesNotMatch(retryInput!, /ORIGINAL REQUEST/);
      assert.deepEqual(previous, failed);
      assert.ok(retry.content.startsWith(reply.content));
      assert.equal(retry.terminal, undefined);
    } finally {
      outside.release();
      off();
      await t.close();
    }
  });
}

test('agy graceful stop closes stdin so a peer ignoring SIGTERM still releases its session before retry', async () => {
  const outside = scene(() => ({}));
  const t = await testHost();
  const command = `${fakeAgyCommand()} --fixture-ignore-term`;
  const gemini = t.members.save({ name: 'Gemini', handle: 'gemini', adapter: 'agy', options: { command } });
  const topic = t.topics.create({ title: 'agy stdin eof shutdown' });
  const owner = { kind: 'member', id: 'owner' } as const;
  const turns = () => t.a2a.turns(topic.id);
  try {
    t.config.set('settings', 'instances.keepAlive', false);
    const head = t.a2a.send({ topicId: topic.id, from: owner, content: 'floor head', targets: [] }).message;
    t.a2a.send({
      topicId: topic.id, from: owner, replyTo: head.id, targets: [gemini.id], content: 'ORIGINAL REQUEST\n!agy-network-failure-partial',
    });
    await until(() => !!turns()[0]?.endedAt, 'the agy turn to finish');
    const [failed] = turns();
    assert.equal(failed!.status, 'failed');
    const oldPid = outside.kept()[failed!.sessionId!]!.held;
    assert.ok(oldPid);
    assert.doesNotThrow(() => process.kill(oldPid, 0), 'failure is visible before the peer exits on stdin EOF');
    t.config.set('settings', 'instances.keepAlive', true);
    const response = await fetch(`${t.host.url}/api/topics/${topic.id}/turns/${failed!.replyId}/retry`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ turnId: failed!.id }),
    });
    assert.equal(response.status, 200);
    assert.equal(turns()[0]!.dispatchedAt, null, 'the retry waits for the old peer to release the session');
    outside.release();
    await until(() => turns().length === 2 && turns()[0]?.status === 'completed', 'the retry to finish after stdin EOF release');
    assert.equal(turns()[0]!.sessionId, failed!.sessionId);
    assert.equal(outside.kept()[failed!.sessionId!]!.held, undefined);
  } finally {
    outside.release();
    await t.close();
  }
});

test('agy leaves model quotes of a client diagnostic completed, including after tool use and an earlier log error', async () => {
  scene(() => ({}));
  const t = await testHost();
  const command = fakeAgyCommand();
  t.members.save({ name: 'Gemini', handle: 'gemini', adapter: 'agy', options: { command } });
  const topic = t.topics.create({ title: 'agy model warnings' });
  const turns = () => t.a2a.turns(topic.id);
  const networkWarning = '⚠ There was a network issue connecting to the server, please try again.';
  const executorWarning = '⚠ agent executor error: generating and executing: Error 404, Message: fixture path was not found, Status: NOT_FOUND, Details: []';
  const controls = [
    ['⚠'],
    ['\n⚠ Review the deployment settings.\n'],
    [networkWarning],
    [`\n${networkWarning}\n`],
    [`\n${executorWarning}\n`],
    ['The client can report this:\n', `\n> ${networkWarning}\n`],
    ['A sample log follows:\n```text', `\n${networkWarning}\n`, '```\n\nThis is what the message means.'],
  ];
  try {
    t.say(topic.id, `${mention('gemini')}\n!agy-earlier-executor-error`);
    await until(() => turns()[0]?.status === 'completed', 'a turn that logged an error to complete');
    const session = turns()[0]!.sessionId;
    for (const [index, control] of controls.entries()) {
      t.say(topic.id, `${mention('gemini')}\n!acp-model-text ${JSON.stringify(control)}`);
      await until(() => turns().length === index + 2 && !!turns()[0]?.endedAt, 'the model text to settle');
      assert.equal(turns()[0]!.status, 'completed', control.join(''));
      assert.equal(turns()[0]!.error, null);
      assert.equal(t.messages.get(turns()[0]!.replyId)?.content, control.join('').trim());
    }
    t.say(topic.id, `${mention('gemini')}\n!agy-literal-after-tool`);
    await until(() => turns().length === controls.length + 2 && !!turns()[0]?.endedAt, 'the tool and literal quote to settle');
    const [quoted] = turns();
    assert.equal(quoted!.sessionId, session);
    assert.equal(quoted!.status, 'completed');
    assert.equal(quoted!.error, null);
    const reply = t.messages.get(quoted!.replyId)!;
    assert.ok(reply.content.endsWith(executorWarning));
    assert.ok(quoted!.trace?.parts.some((part) => part.type === 'tool' && part.status === 'done'));
    assert.ok(quoted!.usage?.inputTokens);

    t.say(topic.id, `${mention('gemini')}\n!agy-recover-tool-failure`);
    await until(() => turns().length === controls.length + 3 && !!turns()[0]?.endedAt, 'recovery from a tool failure');
    const [recovered] = turns();
    assert.equal(recovered!.status, 'completed');
    assert.equal(recovered!.error, null);
    assert.ok(recovered!.trace?.parts.some((part) => part.type === 'tool' && part.status === 'failed'));

    t.say(topic.id, `${mention('gemini')}\n!agy-executor-without-log`);
    await until(() => turns().length === controls.length + 4 && !!turns()[0]?.endedAt, 'a new error step without a matching log entry');
    const [failed] = turns();
    assert.equal(failed!.status, 'failed');
    assert.equal(failed!.error, 'Gemini 本轮执行失败', 'a previous executor log entry cannot supply the reason');

    t.say(topic.id, `${mention('gemini')}\n!agy-unrecorded-completion`);
    await until(() => turns().length === controls.length + 5 && !!turns()[0]?.endedAt, 'completion without advancing the session steps');
    const [completed] = turns();
    assert.equal(completed!.sessionId, failed!.sessionId);
    assert.equal(completed!.status, 'completed', 'the unchanged error index belongs to the previous prompt');
    assert.equal(completed!.error, null);
  } finally {
    await t.close();
  }
});

test('agy preserves the selected log for both option names and fails from a fresh execution step without requiring warning text', async () => {
  scene(() => ({}));
  const t = await testHost();
  const command = fakeAgyCommand();
  try {
    for (const [index, option] of ['--log-file', '--log-file=', '--cli_log_file', '--cli_log_file='].entries()) {
      const log = 'selected.log';
      const launch = index === 3 ? `"${process.execPath}" "${fakeScript}" --fixture-agy acp` : command;
      const configured = `${launch} ${option}${option.endsWith('=') ? '' : ' '}${log}`;
      const member = t.members.save({ name: `Gemini ${index}`, handle: `gemini-${index}`, adapter: 'agy', options: { command: configured } });
      const topic = t.topics.create({ title: option });
      const localizedText = index === 1 || index === 3;
      const marker = localizedText ? '!agy-localized-executor' : '!agy-executor-without-warning';
      t.say(topic.id, `${mention(member.handle)}\n${marker}`);
      const turns = () => t.a2a.turns(topic.id);
      await until(() => !!turns()[0]?.endedAt, `the turn using ${option} to settle`);
      const [turn] = turns();
      assert.equal(turn!.status, 'failed', option);
      const reason = 'Gemini 本轮执行失败';
      assert.equal(turn!.error, reason);
      const reply = t.messages.get(turn!.replyId)!;
      assert.deepEqual(reply.terminal, { status: 'failed', reason });
      if (localizedText) assert.equal(reply.content, '作業を続けられませんでした。');
      assert.match(readFileSync(join(topic.dir, log), 'utf8'), /errorreport\.go/);
    }
    assert.ok(readdirSync(t.host.home.storage.paths.tmp).every((name) => !name.startsWith('hostlet-agy-acp-')));
  } finally {
    await t.close();
  }
});

test('two agy instances writing a shared log attribute the terminal result to the matching session', async () => {
  const outside = scene(() => ({}));
  const t = await testHost();
  const command = fakeAgyCommand();
  const quoted = t.members.save({ name: 'Quoted', handle: 'quoted', adapter: 'agy', options: { command: `${command} --cli_log_file=shared.log` } });
  const failed = t.members.save({ name: 'Failed', handle: 'failed', adapter: 'agy', options: { command: `${command} --log-file shared.log` } });
  const topic = t.topics.create({ title: 'Two clients share one ACP log' });
  const turnOf = (memberId: string) => t.a2a.turns(topic.id, { memberId })[0];
  let quoting = false;
  const off = t.host.runtime._listen('instance.event', (payload) => {
    const { memberId, event } = payload as Events['instance.event'];
    if (memberId === quoted.id && event.type === 'tool' && event.phase === 'end') quoting = true;
  });
  try {
    t.say(topic.id, `${mention(quoted.handle)}\n!agy-shared-log-literal`);
    await until(() => quoting, 'the quoting instance to start its turn');
    t.say(topic.id, `${mention(failed.handle)}\n!agy-executor-without-warning`);
    await until(() => !!turnOf(failed.id)?.endedAt, 'the other instance to report its failure');
    assert.equal(turnOf(failed.id)!.status, 'failed');
    assert.equal(turnOf(failed.id)!.error, 'Gemini 本轮执行失败');
    assert.equal(turnOf(quoted.id)!.status, 'running');
    assert.match(readFileSync(join(topic.dir, 'shared.log'), 'utf8'), /errorreport\.go.*agent executor error/);

    outside.release();
    await until(() => !!turnOf(quoted.id)?.endedAt, 'the quoting instance to settle');
    assert.equal(turnOf(quoted.id)!.status, 'completed');
    assert.equal(turnOf(quoted.id)!.error, null);
    assert.notEqual(turnOf(quoted.id)!.sessionId, turnOf(failed.id)!.sessionId);
  } finally {
    outside.release();
    off();
    await t.close();
  }
});

test('agy follows the ACP result when its conversation steps are unavailable', async () => {
  scene(() => ({}));
  const t = await testHost();
  const command = `${fakeAgyCommand()} --fixture-log-only`;
  const member = t.members.save({ name: 'Gemini', handle: 'gemini', adapter: 'agy', options: { command } });
  const topic = t.topics.create({ title: 'Missing agy steps' });
  const turns = () => t.a2a.turns(topic.id);
  try {
    t.say(topic.id, `${mention(member.handle)}\n!agy-network-failure`);
    await until(() => !!turns()[0]?.endedAt, 'the ACP end_turn to settle');
    const [completed] = turns();
    assert.equal(completed!.status, 'completed');
    assert.equal(completed!.error, null);
    const tmp = t.host.home.storage.paths.tmp;
    const log = readdirSync(tmp).find((name) => name.startsWith('hostlet-agy-acp-'));
    assert.ok(log);
    assert.match(readFileSync(join(tmp, log, 'acp.log'), 'utf8'), /errorreport\.go.*agent executor error/);

    t.say(topic.id, `${mention(member.handle)}\n!acp-429`);
    await until(() => turns().length === 2 && !!turns()[0]?.endedAt, 'the ACP error to settle');
    assert.equal(turns()[0]!.status, 'failed');
    assert.equal(turns()[0]!.error, 'Too many requests');
  } finally {
    await t.close();
  }
});

test('agy leaves a different ACP client configured by a member on its own launch arguments and protocol', async () => {
  scene(() => ({}));
  const t = await testHost();
  const executable = `"${process.execPath}" "${fakeScript}"`;
  try {
    for (const [index, args] of ['--fixture-custom acp', 'acp --log-file chosen.log'].entries()) {
      const command = `${executable} ${args}`;
      const member = t.members.save({ name: `Custom ${index}`, handle: `custom-${index}`, adapter: 'agy', options: { command } });
      const topic = t.topics.create({ title: 'A different ACP client' });
      t.say(topic.id, `${mention(member.handle)}\n!acp-warning`);
      await until(() => !!t.a2a.turns(topic.id)[0]?.endedAt, 'the custom client to finish');
      const [turn] = t.a2a.turns(topic.id);
      assert.equal(turn!.status, 'completed');
      assert.equal(t.messages.get(turn!.replyId)!.content, '⚠ failed to construct executor');
      if (index === 1) assert.match(readFileSync(join(topic.dir, 'chosen.log'), 'utf8'), /failed to construct executor/);
    }
    assert.ok(readdirSync(t.host.home.storage.paths.tmp).every((name) => !name.startsWith('hostlet-agy-acp-')));
  } finally {
    await t.close();
  }
});

test('agy waits for the ACP prompt result and force-stopping a stuck instance cancels its turn', async () => {
  scene(() => ({}));
  const t = await testHost();
  const command = `"${process.execPath}" "${fileURLToPath(new URL('./fake-acp.ts', import.meta.url))}"`;
  const agy = t.members.save({ name: 'Gemini', handle: 'gemini', adapter: 'agy', options: { command } });
  const topic = t.topics.create({ title: 'agy prompt terminal' });
  const turns = () => t.a2a.turns(topic.id);
  const finalText: string[] = [];
  const off = t.host.runtime._listen('instance.event', (payload) => {
    const { topicId, event } = payload as Events['instance.event'];
    if (topicId === topic.id && event.type === 'text') finalText.push(event.delta);
  });
  try {
    t.say(topic.id, `${mention('gemini')} finish quietly\n!acp-no-reply`);
    await until(() => turns()[0]?.status === 'completed', 'NO_REPLY followed by an ACP stop reason');
    const [completed] = turns();
    assert.equal(t.messages.stored(completed!.replyId)?.content, '');

    t.say(topic.id, `${mention('gemini')} leave the prompt outstanding\n!acp-no-terminal`);
    await until(() => turns().length === 2 && turns()[0]?.usage?.contextUsed === 1, 'stuck prompt streamed NO_REPLY without an ACP result');
    // Standalone NO_REPLY stays held until turn_end so a superseding append can drop it cleanly.
    assert.deepEqual(finalText, ['NO_REPLY']);
    assert.equal(turns()[0]?.status, 'running');
    const scope = { topicId: topic.id, memberId: agy.id };
    assert.equal((await t.instances.stop(scope, { force: false })).length, 1);
    await t.instances.stop(scope, { force: true });
    const [stopped] = turns();
    assert.equal(stopped!.status, 'canceled');
    assert.equal(stopped!.sessionId, completed!.sessionId);
    assert.equal(t.messages.get(stopped!.replyId)?.content, '');
    assert.deepEqual(t.instances.list(), []);

    t.say(topic.id, `${mention('gemini')} continue after the stopped peer\n!acp-no-usage`);
    await until(() => turns().length === 3 && turns()[0]?.status === 'completed', 'the next turn finishes');
    assert.equal(turns()[0]?.sessionId, completed!.sessionId);
  } finally {
    off();
    await t.close();
  }
});

test('both ACP clients list every page, and only Devin interprets the empty-session and lock metadata', async () => {
  const outside = scene((dir) => ({
    terminal: { cwd: dir('project'), title: 'worked out in a terminal', updatedAt: at(30), heard: ['remember: blue whale'] },
    older: { cwd: dir('project'), updatedAt: at(10), heard: ['x'] },
    oldest: { cwd: dir('project'), updatedAt: at(5), heard: ['x'] },
    open: { cwd: dir('project'), updatedAt: at(20), heard: ['x'], held: 4242 },
    anonymous: { cwd: dir('project'), updatedAt: at(15), heard: ['x'], held: null },
    empty: { cwd: dir('project'), updatedAt: at(40), heard: [] },
    elsewhere: { cwd: dir('other'), updatedAt: at(50), heard: ['y'], loadError: 'Session store unavailable' },
  }));
  const t = await testHost(undefined, [acpHooksAdapterPlugin(), fake()]);
  const dev = t.members.save(devinMember);
  const plain = t.members.save({ name: 'ACP', adapter: 'fake' });
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });

  const listed = await t.instances.sessions(dev.id, outside.dir('project'));
  assert.deepEqual(listed.map((s) => s.id), ['terminal', 'open', 'anonymous', 'older', 'oldest'], 'every page of the client\'s list, in its order');
  assert.deepEqual(listed[0], { id: 'terminal', title: 'worked out in a terminal', cwd: realpathSync(outside.dir('project')), updatedAt: Date.parse(at(30)) });
  assert.deepEqual(listed[1]!.held, { pid: 4242 });
  assert.deepEqual(listed[2]!.held, {});
  const standard = await t.instances.sessions(plain.id, outside.dir('project'));
  assert.deepEqual(standard.map((s) => s.id), ['empty', 'terminal', 'open', 'anonymous', 'older', 'oldest']);
  assert.ok(standard.every((s) => !('held' in s)));
  const topic = t.topics.create({ title: 'Load a listed session' });
  await assert.rejects(t.instances.adopt(topic.id, dev.id, 'anonymous'), { message: '这个会话在别的进程里开着，先把那边关掉再接' });
  await assert.rejects(t.instances.adopt(topic.id, plain.id, 'open'), { message: "Session 'open' is already open in another process (PID 4242)." });
  await assert.rejects(t.instances.adopt(topic.id, plain.id, 'no-such'), { message: 'Session not found' });
  await assert.rejects(t.instances.adopt(topic.id, dev.id, 'elsewhere'), { message: 'Session store unavailable' });
  await assert.rejects(t.instances.sessions(ann.id, outside.dir('project')), /不能列出它已有的会话/, 'a client that cannot say has none to offer');

  const adapters = await (await fetch(`${t.host.url}/api/adapters`)).json() as { name: string; capabilities: { sessions: boolean } }[];
  assert.equal(adapters.find((a) => a.name === 'fake')!.capabilities.sessions, true);
  assert.equal(adapters.find((a) => a.name === 'echo')!.capabilities.sessions, false);
  await t.close();
});

test('a session made outside the host is taken into a topic: it remembers, and its first turn here is told what a new session is told', async () => {
  const outside = scene((dir) => ({
    terminal: { cwd: dir('project'), title: 'worked out in a terminal', updatedAt: at(30), heard: ['remember: blue whale'] },
    open: { cwd: dir('project'), updatedAt: at(20), heard: ['x'], held: 4242 },
  }));
  const t = await testHost(undefined, [acpHooksAdapterPlugin()]);
  const dev = t.members.save(devinMember);
  const topic = t.topics.create({ title: 'carry on here', refs: [{ path: outside.dir('project') }] });
  const post = (path: string, body: unknown) => fetch(`${t.host.url}/api/topics/${topic.id}/sessions/${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const state = async () => (await (await fetch(`${t.host.url}/api/topics/${topic.id}/sessions`)).json()) as {
    members: { id: string; name: string; sessionId: string | null }[];
    found?: { memberId: string; cwd: string; sessions: { id: string; held?: { pid?: number } }[] };
  };

  // The topic's sessions endpoint: the member that can take a session in, and after looking, what was found.
  assert.deepEqual((await state()).members.map((m) => [m.id, m.sessionId]), [[dev.id, null]]);
  // The topic's view, once read, is pushed again as it changes (scoped to the topic): the page needs no reread.
  type View = Awaited<ReturnType<typeof state>>;
  const pushed: View[] = [];
  const stopWatching = t.watchPush('topic.sessions', (payload) => {
    const change = payload as { op: string; scope: string; items: View[] };
    if (change.op === 'replace' && change.scope === topic.id) pushed.push(JSON.parse(JSON.stringify(change.items[0])));
  });
  assert.equal((await post('find', { memberId: dev.id, cwd: outside.dir('project') })).status, 200);
  await until(() => !!pushed.at(-1)?.found, 'what was found to be pushed');
  assert.deepEqual(pushed.at(-1), JSON.parse(JSON.stringify(await state())));
  const found = (await state()).found!;
  assert.deepEqual(found.sessions.map((s) => s.id), ['terminal', 'open']);
  assert.equal(found.sessions[1]!.held?.pid, 4242);

  // One that is open in another process is refused in words, and nothing is left behind.
  const refused = await post('adopt', { memberId: dev.id, sessionId: 'open' });
  assert.equal(refused.status, 400);
  assert.match(((await refused.json()) as { error: string }).error, /在别的进程里开着（pid 4242）/);
  assert.equal(t.instances.session(topic.id, dev.id), undefined);
  assert.deepEqual(t.instances.list(), []);
  assert.match(((await (await post('adopt', { memberId: dev.id, sessionId: 'no-such' })).json()) as { error: string }).error, /客户端里没有这个会话/);

  const taken = await post('adopt', { memberId: dev.id, sessionId: 'terminal' });
  assert.equal(taken.status, 200);
  const { ms: _took, ...result } = (await taken.json()) as { ms: number };
  assert.deepEqual(result, { sessionId: 'terminal', context: { used: 4200, size: 10000 } }, 'how full its context is was said while it loaded');
  assert.equal(t.instances.session(topic.id, dev.id), 'terminal');
  assert.equal(t.instances.opening(topic.id, dev.id), true, 'continued, and still new to the host');
  assert.equal(t.instances.list().length, 1, 'it was loaded at once: that it can be continued is known now');
  assert.match(t.history(topic.id).at(-1)!, /^system: Dev 接上了它在别处开的会话 terminal「worked out in a terminal」.*上下文已经用了 42%/);
  assert.deepEqual([(await state()).members.map((m) => [m.id, m.sessionId]), (await state()).found], [[[dev.id, 'terminal']], undefined], 'what was found is put away');
  await until(() => pushed.at(-1)?.members[0]?.sessionId === 'terminal', 'the taken session to be pushed');
  assert.equal(pushed.at(-1)!.found, undefined);
  stopWatching();

  t.say(topic.id, `${mention('dev')} what did I ask you to remember?`);
  await until(() => t.history(topic.id).at(-1)!.startsWith('dev: '), 'the reply');
  assert.match(t.history(topic.id).at(-1)!, /heard 2; first: remember: blue whale/, 'the session is the one from outside');
  const first = outside.kept().terminal!.heard[1]!;
  assert.match(first, /summary\.md.*topic_summary/, 'what a session is told when it opens (the member-level text)');
  assert.match(first, /\[你所在的主题\]\n主题：「carry on here」/, 'and what the topic is');
  assert.match(first, /接上了它在别处开的会话 terminal/, 'and what was said here lately');
  assert.match(first, /① [^\n]*找你[^\n]*\n@dev\u2063? what did I ask you to remember\?(\n\n\[旁观背景|$)/);
  assert.equal(outside.kept().terminal!.cwd, t.topics.get(topic.id)!.dir, 'it now works in the topic\'s folder');
  assert.equal(t.instances.opening(topic.id, dev.id), false);

  const followup = t.say(topic.id, `${mention('dev')} and again`).message;
  await until(() => outside.kept().terminal!.heard.length === 3, 'the second turn');
  assert.equal(outside.kept().terminal!.heard[2], `用户 在主线找你。（replyTo=${followup.id}）\n\n@dev and again\n\n未展开 0 条。`, 'told once: later turns carry only what is new');

  // A pair's session is its own: not taken twice, not by another topic.
  assert.match(((await (await post('adopt', { memberId: dev.id, sessionId: 'terminal' })).json()) as { error: string }).error, /已经是这个会话/);
  const other = t.topics.create({ title: 'another' });
  await assert.rejects(t.instances.adopt(other.id, dev.id, 'terminal'), /已经是主题「carry on here」里的会话/);
  await t.close();
});

test('taking a session in replaces the one the pair had and says which; it waits for a running turn; the mark survives a restart', async () => {
  const outside = scene((dir) => ({ terminal: { cwd: dir('project'), updatedAt: at(30), heard: ['remember: blue whale'] } }));
  const t = await testHost(undefined, [acpHooksAdapterPlugin()]);
  const dev = t.members.save(devinMember);
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const topic = t.topics.create({ title: 'already under way' });
  t.say(topic.id, `${mention('dev')} start`);
  await until(() => t.history(topic.id).at(-1)!.startsWith('dev: '), 'the first reply');
  const own = t.instances.session(topic.id, dev.id)!;
  assert.match(own, /^made-/);

  t.say(topic.id, `${mention('dev')} !slow`);
  await until(() => t.a2a.live(topic.id).length === 1 && outside.kept()[own]!.heard.length === 2, 'the turn to be running');
  await assert.rejects(t.instances.adopt(topic.id, dev.id, 'terminal'), /正在工作/);
  await until(() => t.a2a.live(topic.id).length === 0, 'the turn to end');
  await assert.rejects(t.instances.adopt(topic.id, ann.id, 'terminal'), /不能列出它已有的会话/, 'only a client that says it can');

  const res = await fetch(`${t.host.url}/api/topics/${topic.id}/sessions/adopt`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ memberId: dev.id, sessionId: 'terminal' }) });
  assert.deepEqual(((await res.json()) as { replaced: string }).replaced, own);
  assert.match(t.history(topic.id).at(-1)!, new RegExp(`原来在这里的会话 ${own} 还在客户端里`));
  assert.deepEqual(t.instances.list().map((i) => i.sessionId), ['terminal'], 'the instance of the old session was stopped');
  await t.close(true);

  // Not yet given a turn when the host went down: it is still new to the host when it comes back.
  const again = await testHost(t.home, [acpHooksAdapterPlugin()]);
  assert.equal(again.instances.session(topic.id, dev.id), 'terminal');
  assert.equal(again.instances.opening(topic.id, dev.id), true);
  // Opened in a terminal again meanwhile: the turn fails saying so, and the pair keeps the session.
  outside.set('terminal', { held: 777 });
  again.say(topic.id, `${mention('dev')} are you there`);
  await until(() => again.history(topic.id).at(-1)!.startsWith('dev(failed)'), 'the turn to fail');
  assert.match(again.messages.page(topic.id).at(-1)!.terminal!.reason!, /在别的进程里开着（pid 777）/);
  assert.equal(again.instances.session(topic.id, dev.id), 'terminal', 'not quietly replaced by a new session');
  outside.set('terminal', { held: undefined });
  again.say(topic.id, `${mention('dev')} now?`);
  await until(() => again.history(topic.id).at(-1)!.startsWith('dev: '), 'the reply');
  assert.match(outside.kept().terminal!.heard.at(-1)!, /summary\.md.*topic_summary[\s\S]*\[你所在的主题\]/);
  await again.close();
});

test('sessions found cache scopes in-flight lookups and adoption cleanup to the originating member', async () => {
  const deferred = new Map<string, { started: PromiseWithResolvers<void>; response: PromiseWithResolvers<void> }>();
  const root = testDirectory('hostlet-sessions-overlap-');
  const t = await testHost(undefined, [{
    name: 'overlap-sessions-adapter',
    start(ctx) {
      ctx.implement('adapter', { name: 'overlap-sessions', adapter: {
        ...echoAdapter,
        async sessions(cwd) {
          const gate = deferred.get(cwd);
          if (gate) { gate.started.resolve(); await gate.response.promise; }
          return [{ id: basename(cwd), cwd, title: basename(cwd) }];
        },
      } });
    },
  }]);
  const a = t.members.save({ name: 'A', handle: 'overlap-a', adapter: 'overlap-sessions' }).id;
  const b = t.members.save({ name: 'B', handle: 'overlap-b', adapter: 'overlap-sessions' }).id;
  const dir = (name: string, wait = false) => {
    const cwd = join(root, name);
    mkdirSync(cwd, { recursive: true });
    const gate = wait ? { started: Promise.withResolvers<void>(), response: Promise.withResolvers<void>() } : undefined;
    if (gate) deferred.set(cwd, gate);
    return { cwd, gate };
  };
  const req = async (topicId: string, method: string, suffix: string, body?: object) => {
    const res = await fetch(`${t.host.url}/api/topics/${topicId}/sessions${suffix}`, {
      method,
      headers: { origin: t.host.url, 'content-type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    assert.equal(res.status, 200, `${method} ${suffix}: ${text}`);
    return text ? JSON.parse(text) : undefined;
  };
  const foundIds = async (topicId: string) => ((await req(topicId, 'GET', '')) as { found?: { sessions: Array<{ id: string }> } }).found?.sessions.map((s) => s.id) ?? [];

  try {
    // 1. Older lookup from A arriving after newer lookup from B keeps B's results.
    const reverseTopic = t.topics.create({ title: 'reverse' }).id;
    const olderA = dir('older-a', true), newerB = dir('newer-b');
    const olderReq = req(reverseTopic, 'POST', '/find', { memberId: a, cwd: olderA.cwd });
    await olderA.gate!.started.promise;
    await req(reverseTopic, 'POST', '/find', { memberId: b, cwd: newerB.cwd });
    olderA.gate!.response.resolve();
    await olderReq;
    assert.deepEqual(await foundIds(reverseTopic), ['newer-b']);

    // 2. Clearing found suppresses an in-flight lookup from writing back.
    const clearTopic = t.topics.create({ title: 'clear' }).id;
    const hiddenA = dir('hidden-a', true);
    const hiddenReq = req(clearTopic, 'POST', '/find', { memberId: a, cwd: hiddenA.cwd });
    await hiddenA.gate!.started.promise;
    await req(clearTopic, 'DELETE', '/found');
    hiddenA.gate!.response.resolve();
    await hiddenReq;
    assert.deepEqual(await foundIds(clearTopic), []);

    // 3. Adopting A preserves already-cached results for B.
    const keepBTopic = t.topics.create({ title: 'keep-b' }).id;
    const readyB = dir('ready-b');
    await req(keepBTopic, 'POST', '/find', { memberId: b, cwd: readyB.cwd });
    await req(keepBTopic, 'POST', '/adopt', { memberId: a, sessionId: 'adopt-a-only' });
    assert.deepEqual(await foundIds(keepBTopic), ['ready-b']);

    // 4. Adopting A clears A's stale cached results without cancelling B's in-flight lookup.
    const overlapTopic = t.topics.create({ title: 'overlap' }).id;
    const readyA = dir('ready-a'), pendingB = dir('pending-b', true);
    await req(overlapTopic, 'POST', '/find', { memberId: a, cwd: readyA.cwd });
    const bReq = req(overlapTopic, 'POST', '/find', { memberId: b, cwd: pendingB.cwd });
    await pendingB.gate!.started.promise;
    await req(overlapTopic, 'POST', '/adopt', { memberId: a, sessionId: 'ready-a' });
    assert.deepEqual(await foundIds(overlapTopic), []);
    pendingB.gate!.response.resolve();
    const bPayload = (await bReq) as { sessions: Array<{ id: string }> };
    assert.deepEqual(bPayload.sessions.map((s) => s.id), ['pending-b']);
    assert.deepEqual(await foundIds(overlapTopic), ['pending-b']);

    // 5. Adopting A cancels A's own in-flight lookup so stale A results do not reappear.
    const selfTopic = t.topics.create({ title: 'self-cancel' }).id;
    const pendingA = dir('pending-a', true);
    const aReq = req(selfTopic, 'POST', '/find', { memberId: a, cwd: pendingA.cwd });
    await pendingA.gate!.started.promise;
    await req(selfTopic, 'POST', '/adopt', { memberId: a, sessionId: 'direct-a' });
    pendingA.gate!.response.resolve();
    await aReq;
    assert.deepEqual(await foundIds(selfTopic), []);
  } finally {
    for (const gate of deferred.values()) gate.response.resolve();
    await t.close();
  }
});

test('agy preserves executor reports on the failed turn and raises one member-health notice with a retry', async () => {
  scene(() => ({}));
  const t = await testHost();
  t.members.save({ name: 'Backup', handle: 'backup', adapter: 'echo' });
  const notices = t.host.runtime.get('notices');
  const healthCard = (memberId: string) => notices.list().find((notice) => notice.group?.key === `member-health:${memberId}`);
  const cases = [
    ['executor', 'failed to construct executor: local fixture invalid'],
    ['plan-missing', 'failed to construct executor: plan model not specified; you must specify a valid model'],
    ['unknown-model', 'failed to construct executor: unknown model key MODEL_PLACEHOLDER_M532: model not found'],
    ['quota-429', 'agent executor error: generating and executing: transport error (ResourceExhausted, HTTP 429): Individual quota reached. Resets in 3h'],
    ['auth-401', 'agent executor error: generating and executing: transport error (Unauthenticated, HTTP 401): Request had invalid authentication credentials.'],
    ['unavailable-503', 'agent executor error: generating and executing: transport error (Unavailable, HTTP 503): Service unavailable.'],
    ['not-found-404', 'agent executor error: generating and executing: transport error (NotFound, HTTP 404): Requested entity was not found.'],
    ['quoted-429-in-404', 'agent executor error: generating and executing: Error 404, Message: Requested entity was not found., Status: NOT_FOUND, Details: ["Example: transport error (ResourceExhausted, HTTP 429)"]'],
    ['proxy-407', 'agent executor error: generating and executing: transport error (Unknown, HTTP 407): Proxy Authentication Required'],
  ] as const;
  try {
    for (const [label, report] of cases) {
      const member = t.members.save({ name: `Gemini ${label}`, handle: `gemini-${label}`, adapter: 'agy', options: { command: fakeAgyCommand() } });
      const topic = t.topics.create({ title: `agy failure ${label}` });
      t.say(topic.id, `${mention(member.handle)}\n!agy-report ${JSON.stringify(report)}`);
      await until(() => t.a2a.turns(topic.id)[0]?.status === 'failed', `${label} to fail`);
      const [turn] = t.a2a.turns(topic.id);
      assert.equal(turn!.error, report, label);
      assert.equal(turn!.failure, undefined, label);
      assert.equal(t.messages.get(turn!.replyId)!.terminal?.reason, report, label);
      assert.equal(t.a2a.turns(topic.id).length, 1, label);
      assert.equal(recoveryWaiting(t, turn!.replyId, turn!.id), false, label);
      const card = healthCard(member.id);
      assert.equal(card?.open, `chat-${topic.id}/${turn!.replyId}`, label);
      assert.ok(card?.text.replace(/\\/g, '').includes(report), label);
      assert.deepEqual(card?.actions?.at(-1)?.body, { attempts: [{ replyId: turn!.replyId, turnId: turn!.id }] }, label);
    }
    assert.equal(notices.list().some((notice) => notice.key === 'recovery.outage'), false);

    // Shared / explicit log files cannot safely attribute log lines to one instance, so only the generic reason is kept.
    const shared = t.members.save({
      name: 'Gemini shared', handle: 'gemini-shared', adapter: 'agy',
      options: { command: `${fakeAgyCommand()} --log-file shared.log` },
    });
    const sharedTopic = t.topics.create({ title: 'agy shared log failure' });
    const planError = 'failed to construct executor: plan model not specified; you must specify a valid model';
    t.say(sharedTopic.id, `${mention(shared.handle)}\n!agy-report ${JSON.stringify(planError)}`);
    await until(() => t.a2a.turns(sharedTopic.id)[0]?.status === 'failed', 'shared log turn to fail');
    const [sharedTurn] = t.a2a.turns(sharedTopic.id);
    assert.equal(sharedTurn!.error, 'Gemini 本轮执行失败');
    assert.equal(sharedTurn!.failure, undefined);
    assert.equal(healthCard(shared.id)?.key, `member-health:${sharedTurn!.replyId}`);
  } finally {
    await t.close();
  }
});
