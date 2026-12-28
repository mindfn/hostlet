import assert from 'node:assert/strict';
import { unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TopicParticipant } from '../src/plugins/sessions/participants.ts';
import type { TurnRecord } from '../src/core/a2a.ts';
import { OWNER_ID } from '../src/core/members.ts';
import type { Adapter, InstanceContext } from '../src/core/types.ts';
import type { Plugin } from '../src/runtime/runtime.ts';
import { Phase } from '../src/sdk/hooks.ts';
import { mention, runSessionMcp, testHost, until } from './helpers.ts';

type TestHost = Awaited<ReturnType<typeof testHost>>;
const owner = { kind: 'member', id: OWNER_ID } as const;

async function read<T>(t: TestHost, path: string): Promise<T> {
  const response = await fetch(`${t.host.url}${path}`);
  assert.equal(response.status, 200, path);
  return await response.json() as T;
}

const participants = (t: TestHost, id: string) => read<TopicParticipant[]>(t, `/api/topics/${id}/participants`);

const post = (t: TestHost, path: string, body: object) => fetch(`${t.host.url}${path}`, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
});

async function dispatched(t: TestHost, topicId: string) {
  await until(() => t.a2a.live(topicId)[0]?.dispatchedAt !== undefined, 'the instance to receive the turn');
}

/** An adapter that can load outside sessions and lets the test finish a turn or report usage on demand. */
function sessionClient() {
  const clients = new Map<string, { emit: InstanceContext['emit']; turn?: string }>();
  let next = 0;
  const adapter: Adapter = {
    title: 'test session client',
    protocols: ['openai'],
    applies: { tools: 'restart', prompt: 'restart', model: 'restart', options: 'restart' },
    async sessions() { return [{ id: 'imported' }, { id: 'replacement' }]; },
    open({ topicId, emit }) {
      const client: { emit: InstanceContext['emit']; turn?: string } = { emit };
      return {
        pid: 1234,
        async start({ sessionId }) {
          if (sessionId === 'missing') throw new Error('session not found');
          clients.set(topicId, client);
          if (sessionId === 'imported') emit({ type: 'usage', usage: { contextUsed: 42, contextSize: 1000 } });
          return sessionId ?? `made-${++next}`;
        },
        send({ turnId }) { client.turn = turnId; },
        async interrupt() {
          if (client.turn) emit({ type: 'turn_end', turn: client.turn, outcome: 'canceled' });
          delete client.turn;
        },
        async stop() {
          if (clients.get(topicId) === client) clients.delete(topicId);
        },
        answer() {},
      };
    },
  };
  const plugin: Plugin = {
    name: 'adapter-participant-test',
    start(ctx) { ctx.implement('adapter', { name: 'participant-test', adapter: adapter }); },
  };
  return {
    plugin, clients,
    finish(topicId: string) {
      const client = clients.get(topicId)!;
      const turn = client.turn!;
      delete client.turn;
      client.emit({ type: 'text', turn, delta: 'done' });
      client.emit({ type: 'turn_end', turn, outcome: 'completed' });
    },
  };
}

test('only work in the topic establishes participation, including for cross-topic posts', async () => {
  const t = await testHost();
  const ann = t.members.save({ name: 'Ann', adapter: 'echo' });
  const here = t.topics.create({ title: 'source' });
  const there = t.topics.create({ title: 'destination' });
  t.topics.update(there.id, { members: [ann.id] });
  assert.deepEqual(await participants(t, here.id), []);
  assert.deepEqual(await participants(t, there.id), []);

  t.messages.publish({ topicId: there.id, from: owner, content: 'a human message' });
  t.messages.publish({ topicId: there.id, from: { kind: 'system', id: 'host' }, content: 'a system message' });
  assert.deepEqual(await participants(t, there.id), []);

  const servers = await runSessionMcp(t.host.runtime, { topicId: here.id, member: ann });
  const { url, headers } = servers.find((server) => server.name === 'hostlet')!;
  const response = await fetch(url!, {
    method: 'POST', headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: {
      name: 'post_to_topic', arguments: { topicId: there.id, targets: ['@me'], content: '@me for the owner' },
    } }),
  });
  const { result } = await response.json() as { result: { isError?: boolean } };
  assert.equal(result.isError ?? false, false);
  const delivery = t.messages.page(there.id).at(-1)!;
  assert.deepEqual([delivery.from.id, delivery.status, delivery.to], [ann.id, null, [OWNER_ID]]);
  assert.deepEqual(await participants(t, there.id), []);
  assert.deepEqual(await participants(t, here.id), []);

  t.a2a.hold(true);
  const waiting = t.say(there.id, `${mention('ann')} still waiting`).message;
  assert.deepEqual(Object.fromEntries(t.a2a.unread(there.id).map((item) => [item.memberId, item.messageId])),
    { [ann.id]: waiting.id, [OWNER_ID]: delivery.id }, 'speaking does not consume the independent owner receipt');
  assert.deepEqual(await participants(t, there.id), [], 'an addressed message alone does not establish participation');
  t.topics.remove(here.id);
  for (const id of [here.id, 'top_missing']) assert.equal((await fetch(`${t.host.url}/api/topics/${id}/participants`)).status, 404);
  await t.close();
});

test('an imported session participates before a turn and survives reclamation, restart and a failed replacement', async () => {
  const client = sessionClient();
  const t = await testHost(undefined, [client.plugin]);
  const dev = t.members.save({ name: 'Dev', adapter: 'participant-test' });
  const ann = t.members.save({ name: 'Ann', adapter: 'echo' });
  const topic = t.topics.create({ title: 'imported but silent' });
  const other = t.topics.create({ title: 'another topic' });
  const adopted = await post(t, `/api/topics/${topic.id}/sessions/adopt`, { memberId: dev.id, sessionId: 'imported' });
  assert.equal(adopted.status, 200);
  const [idle] = await participants(t, topic.id);
  assert.equal(idle!.memberId, dev.id);
  assert.equal(idle!.state, 'idle');
  assert.equal(idle!.sessionId, 'imported');
  assert.equal(idle!.adopted, true);
  assert.equal(idle!.turnCount, 0);
  assert.equal(idle!.lastTurn, null);
  assert.deepEqual(idle!.usage, { contextUsed: 42, contextSize: 1000 });
  const [session] = t.instances.topicSessions(topic.id);
  assert.deepEqual(idle!.sessions, [{
    sessionId: 'imported', kind: 'current', turnCount: 0, firstAt: session!.updatedAt, lastAt: session!.updatedAt,
  }]);
  assert.equal('instance' in idle!, false, 'the instance is its own data (GET /api/instances), not copied in');
  assert.deepEqual(session!.instance?.context, { used: 42, size: 1000 });

  t.config.set('settings', 'instances.max', 1);
  t.say(other.id, `${mention('ann')} work here\n!slow 0\n!say ok`);
  await until(() => t.a2a.turns(other.id)[0]?.status === 'completed', 'Ann to finish');
  assert.deepEqual(t.instances.list().map((i) => i.memberId), [ann.id]);
  const [ended] = await participants(t, topic.id);
  assert.deepEqual(ended, { ...idle, state: 'ended', usage: null });

  const db = t.host.runtime.get('store').db;
  const select = db.prepare('SELECT session_id, adapter, adopted, updated_at FROM sessions WHERE topic_id = ? AND member_id = ?');
  const previous = select.get(topic.id, dev.id);
  await assert.rejects(t.instances.adopt(topic.id, dev.id, 'missing'), /session not found/);
  assert.deepEqual(select.get(topic.id, dev.id), previous, 'the entire saved session is restored');
  await t.instances.stop({ topicId: other.id, memberId: ann.id }, { force: false });
  const previousAdapter = select.get(other.id, ann.id);
  t.members.save({ ...ann, adapter: 'participant-test' });
  await assert.rejects(t.instances.adopt(other.id, ann.id, 'missing'), /session not found/);
  assert.deepEqual(select.get(other.id, ann.id), previousAdapter, 'a saved session from a different adapter is restored too');

  const empty = t.topics.create({ title: 'never participated' });
  const snapshots: TopicParticipant[][] = [];
  const off = t.watchPush('participants', (change) => {
    const { scope, items } = change as { scope: string; items: TopicParticipant[] };
    if (scope === empty.id) snapshots.push(items);
  });
  await assert.rejects(t.instances.adopt(empty.id, dev.id, 'missing'), /session not found/);
  await t.instances.seal(empty.id, dev.id);
  await new Promise((resolve) => setTimeout(resolve, 20));
  off();
  assert.ok(snapshots.every((items) => items.length === 0), 'failed adoption and sealing an empty pair announce no new participant');
  assert.deepEqual(t.instances.topicSessions(empty.id), []);
  await t.close(true);

  const restarted = await testHost(t.home, [client.plugin]);
  assert.deepEqual(await participants(restarted, topic.id), [ended]);
  assert.deepEqual(await participants(restarted, empty.id), []);
  await restarted.instances.seal(topic.id, dev.id);
  const [sealed] = await participants(restarted, topic.id);
  assert.deepEqual([sealed!.state, sealed!.sessionId, sealed!.sessions], ['sealed', null, []]);
  await restarted.close();
});

test('past the latest 50 turns and messages, a member still has its full history and latest session usage', async () => {
  const client = sessionClient();
  const t = await testHost(undefined, [client.plugin]);
  const ann = t.members.save({ name: 'Ann', adapter: 'echo' });
  const bob = t.members.save({ name: 'Bob', adapter: 'participant-test' });
  const topic = t.topics.create({ title: 'long history' });
  t.say(topic.id, `${mention('ann')} first\n!slow 0\n!say first`);
  await until(() => t.a2a.turns(topic.id)[0]?.status === 'completed', 'Ann to reply');
  t.say(topic.id, `${mention('ann')} second\n!slow 0\n!say failed\n!context 123 1000\n!fail`);
  await until(() => t.a2a.turns(topic.id)[0]?.status === 'failed', 'Ann to fail');
  t.say(topic.id, `${mention('ann')} third\n!slow 10000\n!say canceled`);
  await dispatched(t, topic.id);
  await t.a2a.stop(topic.id, ann.id);
  const annTurns = t.a2a.turns(topic.id);
  const [last, failed] = annTurns;
  assert.equal(last!.status, 'canceled');
  assert.equal(last!.usage, null);
  t.messages.remove(last!.replyId, OWNER_ID);

  t.config.set('settings', 'instances.max', 1);
  for (let i = 1; i <= 51; i++) {
    t.say(topic.id, `${mention('bob')} turn ${i}`);
    await dispatched(t, topic.id);
    client.finish(topic.id);
  }
  assert.equal(t.messages.page(topic.id).some((m) => m.from.id === ann.id), false);
  assert.equal(t.a2a.turns(topic.id).some((turn) => turn.memberId === ann.id), false);
  const [first, early] = await participants(t, topic.id);
  assert.deepEqual([first!.memberId, first!.state, first!.turnCount], [bob.id, 'idle', 51]);
  assert.deepEqual([early!.memberId, early!.state, early!.turnCount], [ann.id, 'ended', 3]);
  assert.equal(early!.sessionId, last!.sessionId);
  assert.deepEqual(early!.usage, failed!.usage);
  assert.deepEqual(early!.lastTurn, {
    id: last!.id, replyId: last!.replyId, status: 'canceled', sessionId: last!.sessionId,
    startedAt: last!.startedAt, endedAt: last!.endedAt, error: last!.error,
  });

  const turns = `/api/topics/${topic.id}/turns`;
  const summaries = (records: TurnRecord[]) => records.map(({ trace, ...turn }) => turn);
  assert.deepEqual(await read<TurnRecord[]>(t, turns), summaries(t.a2a.turns(topic.id)));
  assert.deepEqual(await read<TurnRecord[]>(t, `${turns}?limit=51`), summaries(t.a2a.turns(topic.id, 51)));
  assert.deepEqual(await read<TurnRecord[]>(t, `${turns}?memberId=${ann.id}`), summaries(annTurns));
  assert.deepEqual(await read<TurnRecord[]>(t, `${turns}?memberId=${ann.id}&limit=2`), summaries(annTurns.slice(0, 2)));
  await t.close();
});

test('state changes and session notifications expose only the current session\'s usage', async () => {
  const client = sessionClient();
  const t = await testHost(undefined, [client.plugin]);
  const keyResponse = await post(t, '/api/keys', { name: 'test', protocol: 'openai', apiKey: 'test-value' });
  assert.equal(keyResponse.status, 200);
  const { id: key } = await keyResponse.json() as { id: string };
  const dev = t.members.save({ name: 'Dev', adapter: 'participant-test', key, options: { contextWindow: '1000' } });
  const topic = t.topics.create({ title: 'session changes' });
  t.say(topic.id, `${mention('dev')} first`);
  assert.equal(t.participants(topic.id)[0]!.state, 'running', 'a turn counts before an instance starts');
  await dispatched(t, topic.id);
  const initial = client.clients.get(topic.id)!;
  const initialSession = t.instances.session(topic.id, dev.id);
  const usage = { inputTokens: 40, contextUsed: 300, contextSize: 2000 };
  initial.emit({ type: 'usage', turn: initial.turn!, usage });
  const [running] = await participants(t, topic.id);
  assert.deepEqual([running!.state, running!.usage], ['running', usage]);
  client.finish(topic.id);
  const [idle] = await participants(t, topic.id);
  assert.deepEqual([idle!.state, idle!.usage], ['idle', usage]);
  await t.instances.stop({ topicId: topic.id, memberId: dev.id }, { force: false });
  const [ended] = await participants(t, topic.id);
  assert.deepEqual([ended!.state, ended!.sessionId, ended!.usage], ['ended', initialSession, usage]);

  const updates: TopicParticipant[] = [];
  const off = t.watchPush('participants', (change) => {
    const { op, scope, items } = change as { op: string; scope: string; items: TopicParticipant[] };
    if (op === 'replace' && scope === topic.id) updates.push(items[0]!);
  });
  await t.instances.seal(topic.id, dev.id);
  await until(() => updates.length > 0, 'the sealed participant to be pushed');
  assert.deepEqual(updates.map((p) => [p.state, p.sessionId, p.usage]), [['sealed', null, null]]);
  assert.deepEqual(updates[0], (await participants(t, topic.id))[0], 'the pushed participant is the query row');
  const [sealed] = await participants(t, topic.id);
  assert.deepEqual([sealed!.state, sealed!.sessionId, sealed!.usage], ['sealed', null, null]);

  t.say(topic.id, `${mention('dev')} new session`);
  await dispatched(t, topic.id);
  const [newSession] = await participants(t, topic.id);
  assert.ok(newSession!.sessionId);
  assert.notEqual(newSession!.sessionId, initialSession);
  assert.equal(newSession!.usage, null);
  const fresh = client.clients.get(topic.id)!;
  fresh.emit({ type: 'usage', turn: fresh.turn!, usage: { contextUsed: 100, contextSize: 4000 } });
  updates.length = 0;
  fresh.emit({ type: 'session', id: 'reported-late' });
  await until(() => updates.length > 0, 'the late session to be pushed');
  assert.deepEqual(updates.map((p) => [p.sessionId, p.lastTurn?.sessionId, p.usage]), [['reported-late', 'reported-late', null]]);
  off();
  fresh.emit({ type: 'usage', turn: fresh.turn!, usage: { contextUsed: 950 } });
  assert.deepEqual(t.participants(topic.id)[0]!.usage, { contextUsed: 950 }, 'a saved number the adapter did not apply is not a session window');
  client.finish(topic.id);
  assert.deepEqual((await participants(t, topic.id))[0]!.usage, { contextUsed: 950 });
  assert.ok(!t.history(topic.id).some((line) => line.includes('当前客户端会话即将封存')));

  assert.equal((await t.instances.adopt(topic.id, dev.id, 'replacement')).replaced, 'reported-late');
  const [replacement] = await participants(t, topic.id);
  assert.deepEqual([replacement!.state, replacement!.sessionId, replacement!.adopted, replacement!.turnCount, replacement!.usage],
    ['idle', 'replacement', true, 2, null]);
  t.members.save({ ...dev, adapter: 'echo' });
  const [switched] = await participants(t, topic.id);
  assert.deepEqual([switched!.state, switched!.sessionId, switched!.adopted, switched!.usage], ['ended', null, false, null]);
  await t.close();
});

test('one member has independent states and sessions in different topics', async () => {
  const client = sessionClient();
  const t = await testHost(undefined, [client.plugin]);
  const dev = t.members.save({ name: 'Dev', adapter: 'participant-test' });
  const [a, b, c, d] = ['running', 'idle', 'sealed', 'unused'].map((title) => t.topics.create({ title }).id) as [string, string, string, string];
  for (const topicId of [b, c]) {
    t.say(topicId, `${mention('dev')} hello`);
    await dispatched(t, topicId);
    client.finish(topicId);
  }
  await t.instances.seal(c, dev.id);
  t.say(a, `${mention('dev')} working`);
  await dispatched(t, a);
  const [[running], [idle], [sealed], unused] = await Promise.all([
    participants(t, a), participants(t, b), participants(t, c), participants(t, d),
  ]);
  assert.deepEqual([running!.state, idle!.state, sealed!.state], ['running', 'idle', 'sealed']);
  assert.ok([running, idle, sealed].every((p) => p?.memberId === dev.id && p.turnCount === 1));
  assert.notEqual(running!.sessionId, idle!.sessionId);
  assert.equal(sealed!.sessionId, null);
  assert.deepEqual(unused, []);
  client.finish(a);
  await t.close();
});

test('adopting a replacement and returning to an earlier session preserves its turns', async () => {
  const client = sessionClient();
  const t = await testHost(undefined, [client.plugin]);
  const dev = t.members.save({ name: 'Dev', adapter: 'participant-test' });
  const topic = t.topics.create({ title: 'switch between sessions' });
  await t.instances.adopt(topic.id, dev.id, 'imported');
  t.say(topic.id, `${mention('dev')} first turn in the imported session`);
  await dispatched(t, topic.id);
  client.finish(topic.id);
  const [turn] = t.a2a.turns(topic.id);
  const original = {
    sessionId: 'imported', turnCount: 1, firstAt: turn!.startedAt, lastAt: Math.max(turn!.startedAt, turn!.endedAt!),
  };

  assert.equal((await t.instances.adopt(topic.id, dev.id, 'replacement')).replaced, 'imported');
  const [replaced] = await participants(t, topic.id);
  const [saved] = t.instances.topicSessions(topic.id);
  assert.deepEqual(replaced!.sessions, [
    { sessionId: 'replacement', kind: 'current', turnCount: 0, firstAt: saved!.updatedAt, lastAt: saved!.updatedAt },
    { ...original, kind: 'previous', reason: 'adopted' },
  ]);

  assert.equal((await t.instances.adopt(topic.id, dev.id, 'imported')).replaced, 'replacement');
  const [resumed] = await participants(t, topic.id);
  assert.deepEqual(resumed!.sessions, [{ ...original, kind: 'current' }]);
  await t.instances.seal(topic.id, dev.id);
  const [sealed] = await participants(t, topic.id);
  assert.equal(sealed!.sessionId, null);
  assert.deepEqual(sealed!.sessions, [{ ...original, kind: 'previous', reason: 'sealed' }]);
  await t.close();
});

test('session rollups and turn filters cover the full history of each topic and member', async () => {
  const client = sessionClient();
  const t = await testHost(undefined, [client.plugin]);
  const dev = t.members.save({ name: 'Dev', adapter: 'participant-test' });
  const pat = t.members.save({ name: 'Pat', adapter: 'participant-test' });
  const topic = t.topics.create({ title: 'long session history' });
  const other = t.topics.create({ title: 'another topic' });
  async function complete(topicId = topic.id, member = dev) {
    t.say(topicId, `${mention(member.handle)} reply`);
    await dispatched(t, topicId);
    client.finish(topicId);
    return t.a2a.turns(topicId, { memberId: member.id, limit: 1 })[0]!;
  }
  const older = await complete();
  const legacy = await complete();
  const emptyId = await complete();
  const setSession = t.host.runtime.get('store').db.prepare('UPDATE a2a_turns SET session_id = ? WHERE id = ?');
  setSession.run(null, legacy.id);
  setSession.run('', emptyId.id);
  await t.instances.seal(topic.id, dev.id);
  const newer = await complete();
  await t.instances.seal(topic.id, dev.id);
  t.host.runtime.get('store').db.prepare('DELETE FROM session_ends WHERE topic_id = ? AND member_id = ? AND session_id = ?')
    .run(topic.id, dev.id, newer.sessionId);

  const first = await complete();
  let last = first;
  for (let i = 0; i < 50; i++) last = await complete();
  const [devHistory] = await participants(t, topic.id);
  const [current, ...old] = devHistory!.sessions;
  assert.equal(devHistory!.turnCount, 55);
  assert.deepEqual(current, {
    sessionId: first.sessionId, kind: 'current', turnCount: 51, firstAt: first.startedAt, lastAt: last.endedAt,
  });
  assert.deepEqual(old, [
    { sessionId: newer.sessionId, kind: 'previous', turnCount: 1, firstAt: newer.startedAt, lastAt: newer.endedAt },
    { sessionId: older.sessionId, kind: 'previous', reason: 'sealed', turnCount: 1, firstAt: older.startedAt, lastAt: older.endedAt },
    { sessionId: null, kind: 'unknown', turnCount: 2, firstAt: legacy.startedAt, lastAt: emptyId.endedAt },
  ]);

  t.say(topic.id, `${mention('dev')} preparing another turn`);
  const [preparing] = t.participants(topic.id);
  assert.equal(preparing!.lastTurn?.sessionId, null);
  assert.deepEqual(preparing!.sessions, [
    { ...current!, turnCount: 52, lastAt: preparing!.lastTurn!.startedAt }, ...old,
  ]);
  assert.equal(preparing!.sessions.reduce((total, s) => total + s.turnCount, 0), preparing!.turnCount);
  await dispatched(t, topic.id);
  client.finish(topic.id);

  // After sealing, another topic or member can import that same client session.
  const olderId = older.sessionId!;
  await t.instances.adopt(other.id, dev.id, olderId);
  const moved = await complete(other.id);
  await t.instances.seal(other.id, dev.id);
  await t.instances.adopt(topic.id, pat.id, olderId);
  const patTurn = await complete(topic.id, pat);
  const here = new Map((await participants(t, topic.id)).map((p) => [p.memberId, p.sessions]));
  assert.deepEqual(here.get(dev.id)?.slice(1), old);
  assert.deepEqual(here.get(pat.id), [{
    sessionId: olderId, kind: 'current', turnCount: 1, firstAt: patTurn.startedAt, lastAt: patTurn.endedAt,
  }]);
  assert.deepEqual((await participants(t, other.id))[0]!.sessions, [{
    sessionId: olderId, kind: 'previous', reason: 'sealed', turnCount: 1, firstAt: moved.startedAt, lastAt: moved.endedAt,
  }]);

  const turns = `/api/topics/${topic.id}/turns`;
  const member = `${turns}?memberId=${dev.id}`;
  const recent = await read<TurnRecord[]>(t, member);
  assert.equal(recent.length, 50);
  assert.ok(recent.every((turn) => turn.sessionId === first.sessionId));
  assert.deepEqual(await read<TurnRecord[]>(t, `${member}&withoutSession=false`), recent);
  const summaries = (records: TurnRecord[]) => records.map(({ trace, ...turn }) => turn);
  assert.deepEqual(await read<TurnRecord[]>(t, `${member}&sessionId=${olderId}&limit=1`), summaries([older]));
  assert.deepEqual(await read<TurnRecord[]>(t, `${member}&withoutSession=true`), summaries([
    { ...emptyId, sessionId: '' }, { ...legacy, sessionId: null },
  ]));
  assert.deepEqual(await read<TurnRecord[]>(t, `${turns}?memberId=${pat.id}&sessionId=${olderId}`), summaries([patTurn]));
  assert.deepEqual(await read<TurnRecord[]>(t, `/api/topics/${other.id}/turns?memberId=${dev.id}&sessionId=${olderId}`), summaries([moved]));
  for (const query of [`sessionId=${olderId}&withoutSession=true`, 'sessionId=', 'sessionId=%20']) {
    assert.equal((await fetch(`${t.host.url}${member}&${query}`)).status, 400, query);
  }
  await t.close();
});

test('preparing turns align with session counts across sessionId and withoutSession filters', async () => {
  let holdNext = false;
  let release: (() => void) | undefined;
  let paused: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => { paused = resolve; });
  const blocker: Plugin = {
    name: 'pause-turn-init-test',
    start(ctx) {
      ctx.use({
        phase: Phase.TURN_INIT,
        async handle() {
          if (!holdNext) return;
          holdNext = false;
          paused?.();
          await new Promise<void>((resolve) => { release = resolve; });
        },
        get: () => ({ title: 'test pause turn init' }),
      });
    },
  };
  const t = await testHost(undefined, [blocker]);
  const ann = t.members.save({ name: 'Ann', adapter: 'echo' });
  const topic = t.topics.create({ title: 'preparing turn filter alignment' });

  t.say(topic.id, `${mention('ann')} first\n!slow 0\n!say one`);
  await until(() => t.a2a.turns(topic.id)[0]?.status === 'completed', 'first completed turn');
  t.say(topic.id, `${mention('ann')} legacy\n!slow 0\n!say two`);
  await until(() => t.a2a.turns(topic.id).length === 2 && t.a2a.turns(topic.id)[0]?.status === 'completed', 'second completed turn');
  const [legacyTurn, currentTurn] = t.a2a.turns(topic.id);
  const currentSessionId = currentTurn!.sessionId!;
  assert.ok(currentSessionId);
  t.host.runtime.get('store').db.prepare('UPDATE a2a_turns SET session_id = NULL WHERE id = ?').run(legacyTurn!.id);

  holdNext = true;
  t.say(topic.id, `${mention('ann')} preparing\n!slow 0\n!say three`);
  await gate;

  const [participant] = await participants(t, topic.id);
  assert.equal(participant!.state, 'running');
  assert.equal(participant!.sessionId, currentSessionId);
  assert.equal(participant!.lastTurn?.sessionId, null);
  assert.deepEqual(
    participant!.sessions.map((s) => [s.kind, s.sessionId, s.turnCount]),
    [['current', currentSessionId, 2], ['unknown', null, 1]],
  );

  const base = `/api/topics/${topic.id}/turns?memberId=${ann.id}`;
  const inCurrent = await read<TurnRecord[]>(t, `${base}&sessionId=${encodeURIComponent(currentSessionId)}`);
  assert.deepEqual(inCurrent.map((turn) => [turn.id, turn.status, turn.sessionId]), [
    [participant!.lastTurn!.id, 'running', null],
    [currentTurn!.id, 'completed', currentSessionId],
  ]);
  const inUnknown = await read<TurnRecord[]>(t, `${base}&withoutSession=true`);
  assert.deepEqual(inUnknown.map((turn) => [turn.id, turn.status, turn.sessionId]), [
    [legacyTurn!.id, 'completed', null],
  ]);
  const inUnknownLimit1 = await read<TurnRecord[]>(t, `${base}&withoutSession=true&limit=1`);
  assert.deepEqual(inUnknownLimit1.map((turn) => turn.id), [legacyTurn!.id]);
  assert.equal((await read<TurnRecord[]>(t, base)).length, 3, 'default read remains unchanged');

  release?.();
  await until(() => t.a2a.turns(topic.id)[0]?.status === 'completed', 'preparing turn to finish');
  const afterCurrent = await read<TurnRecord[]>(t, `${base}&sessionId=${encodeURIComponent(currentSessionId)}`);
  assert.equal(afterCurrent.length, 2);
  assert.ok(afterCurrent.every((turn) => turn.sessionId === currentSessionId));
  const afterUnknown = await read<TurnRecord[]>(t, `${base}&withoutSession=true`);
  assert.deepEqual(afterUnknown.map((turn) => turn.id), [legacyTurn!.id]);
  await t.close();
});

test('history retains disabled, ineligible and removed members through a channel index rebuild', async () => {
  const t = await testHost();
  const removed = t.members.save({ name: 'Removed', adapter: 'echo' });
  const disabled = t.members.save({ name: 'Disabled', adapter: 'echo' });
  const excluded = t.members.save({ name: 'Excluded', adapter: 'echo' });
  const eligible = t.members.save({ name: 'Eligible', adapter: 'echo' });
  t.members.save({ name: 'Never enabled', adapter: 'echo', enabled: false });
  const topic = t.topics.create({ title: 'recorded history' });
  for (const member of [removed, disabled, excluded]) {
    t.say(topic.id, `${mention(member.handle)} hello\n!slow 0\n!say ok`);
    await until(() => t.a2a.turns(topic.id)[0]?.memberId === member.id && t.a2a.turns(topic.id)[0]?.status === 'completed', `${member.name} to finish`);
  }
  t.a2a.hold(true);
  const addressed = t.say(topic.id, `${mention('excluded')} for you`).message;
  t.messages.publish({ topicId: topic.id, from: owner, content: 'not addressed to anyone' });
  t.members.save({ ...disabled, enabled: false });
  t.topics.update(topic.id, { members: [eligible.id] });
  t.members.remove(removed.id);
  const flags = (rows: TopicParticipant[]) => new Map(rows.map((p) => [p.memberId, [p.eligible]]));
  const expected = new Map([
    [removed.id, [false]],
    [disabled.id, [false]],
    [excluded.id, [false]],
  ]);
  const before = await participants(t, topic.id);
  assert.deepEqual(flags(before), expected);
  assert.equal(before.find((p) => p.memberId === removed.id)!.sessionId, null);
  assert.equal(before.find((p) => p.memberId === excluded.id)!.unreadCount, 1);
  t.a2a.markRead(topic.id, excluded.id, addressed.id);
  assert.equal((await participants(t, topic.id)).find((p) => p.memberId === excluded.id)!.unreadCount, 0);
  await t.close(true);

  unlinkSync(join(t.home, 'hostlet.db'));
  const rebuilt = await testHost(t.home);
  assert.deepEqual(rebuilt.a2a.turns(topic.id), []);
  assert.deepEqual(rebuilt.instances.topicSessions(topic.id), []);
  const repliers = await participants(rebuilt, topic.id);
  assert.deepEqual(flags(repliers), expected);
  assert.deepEqual(repliers.map((p) => p.memberId), [...expected.keys()].sort());
  assert.ok(repliers.every((p) => p.state === 'ended' && p.turnCount === 0 && p.lastTurn === null));
  for (const p of repliers) assert.deepEqual(p.sessions, []);

  rebuilt.say(topic.id, `${mention('eligible')} new activity\n!slow 0\n!say ok`);
  await until(() => rebuilt.a2a.turns(topic.id)[0]?.status === 'completed', 'a new reply after the rebuild');
  rebuilt.topics.archive(topic.id);
  const archived = await participants(rebuilt, topic.id);
  assert.deepEqual(new Set(archived.map((p) => p.memberId)), new Set([...expected.keys(), eligible.id]));
  await rebuilt.close();
});

test('participants queries use SQLite covering indexes and match empty/deleted replier semantics', async () => {
  const client = sessionClient();
  const t = await testHost(undefined, [client.plugin]);
  const dev = t.members.save({ name: 'Dev', adapter: 'participant-test' });
  const topic = t.topics.create({ title: 'indexed participants' });
  t.say(topic.id, `${mention('dev')} first`);
  await dispatched(t, topic.id);
  const handle = client.clients.get(topic.id)!;
  handle.emit({ type: 'usage', turn: handle.turn!, usage: { inputTokens: 12, outputTokens: 8, contextUsed: 100, contextSize: 1000 } });
  client.finish(topic.id);

  // Add an empty completed reply for another member (must not count as a replier) and a deleted reply.
  const ghost = t.members.save({ name: 'Ghost', adapter: 'echo' });
  const emptyReply = t.messages.openReply({ topicId: topic.id, memberId: ghost.id, turnId: 'turn_empty' });
  t.messages.closeReply(emptyReply.id, { status: 'completed', content: '', parts: [] });
  const deletedReply = t.messages.openReply({ topicId: topic.id, memberId: ghost.id, turnId: 'turn_deleted' });
  t.messages.closeReply(deletedReply.id, { status: 'completed', content: 'bye', parts: [{ type: 'text', text: 'bye' }] });
  t.messages.remove(deletedReply.id, OWNER_ID);
  assert.deepEqual(t.messages.repliers(topic.id), [dev.id]);

  const db = t.host.runtime.get('store').db;
  const planOf = (sql: string, ...args: (string | number)[]) =>
    (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args) as { detail: string }[]).map((row) => row.detail).join(' | ');
  const sessionPlan = planOf(
    'SELECT member_id, session_id, COUNT(*) AS turn_count, MIN(started_at) AS first_at, MAX(MAX(started_at, COALESCE(ended_at, 0))) AS last_at FROM a2a_turns WHERE topic_id = ? GROUP BY member_id, session_id',
    topic.id,
  );
  assert.match(sessionPlan, /COVERING INDEX a2a_turns_topic_member_session/);
  const latestPlan = planOf(
    'SELECT id, member_id, status, reply_id, error, started_at, ended_at, session_id FROM a2a_turns WHERE topic_id = ? AND member_id = ? ORDER BY started_at DESC, rowid DESC LIMIT 1',
    topic.id, dev.id,
  );
  assert.match(latestPlan, /INDEX a2a_turns_topic_member_latest/);
  const usagePlan = planOf(
    'SELECT usage FROM a2a_turns WHERE topic_id = ? AND member_id = ? AND session_id = ? AND usage IS NOT NULL ORDER BY started_at DESC, rowid DESC LIMIT 1',
    topic.id, dev.id, 'made-1',
  );
  assert.match(usagePlan, /INDEX a2a_turns_topic_member_usage/);
  // Which turns a reader may see starts from the topic's replies, read from an index alone.
  const repliesPlan = planOf('SELECT id, reply_id FROM a2a_turns WHERE topic_id = ?', topic.id);
  assert.match(repliesPlan, /COVERING INDEX a2a_turns_topic_replies/);
  const repliersPlan = planOf(
    `SELECT from_id FROM messages WHERE topic_id = ? AND from_kind = 'member' AND status = 'completed' AND deleted_at IS NULL AND ((content != '' OR parts != '[]' OR attachments != '[]')) = 1 GROUP BY from_id ORDER BY MAX(seq) DESC`,
    topic.id,
  );
  assert.match(repliersPlan, /INDEX messages_topic_repliers/);
  assert.doesNotMatch(repliersPlan, /TEMP B-TREE FOR GROUP BY/);
  await t.close();
});

test('a member change pushes again the participants a console holds, without it reading them again', async () => {
  const t = await testHost();
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const topic = t.topics.create({ title: 'participants follow members' });
  t.say(topic.id, `${mention('ann')} hello`);
  await until(() => t.a2a.live(topic.id).length === 0 && t.a2a.turns(topic.id).length > 0, 'the turn to end');
  const held = await participants(t, topic.id);
  assert.equal(held.find((p) => p.memberId === ann.id)?.eligible, true);
  const pushed: unknown[] = [];
  const off = t.watchPush('participants', (data) => pushed.push(data));
  t.members.save({ ...t.members.get(ann.id)!, enabled: false });
  await until(() => pushed.length > 0, 'the participants push');
  off();
  const change = pushed.at(-1) as { op: string; scope: string; items: TopicParticipant[] };
  assert.equal(change.op, 'replace');
  assert.equal(change.scope, topic.id);
  assert.equal(change.items.find((p) => p.memberId === ann.id)?.eligible, false);
  assert.deepEqual(change.items, await participants(t, topic.id), 'the push is the query data');
  await t.close();
});

test('a topic\'s member list moves its participants; a new message touching it does not read them again', async () => {
  const t = await testHost();
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const bob = t.members.save({ name: 'Bob', handle: 'bob', adapter: 'echo' });
  const topic = t.topics.create({ title: 'participants follow the member list' });
  t.say(topic.id, `${mention('ann')} hello`);
  await until(() => t.a2a.live(topic.id).length === 0 && t.a2a.turns(topic.id).length > 0, 'the turn to end');
  await participants(t, topic.id);
  const pushed: { scope: string; items: TopicParticipant[] }[] = [];
  const off = t.watchPush('participants', (data) => pushed.push(data as { scope: string; items: TopicParticipant[] }));
  t.topics.touch(topic.id);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(pushed.length, 0, 'a touch leaves the participants alone');
  t.topics.update(topic.id, { members: [bob.id] });
  await until(() => pushed.length > 0, 'the participants push');
  off();
  assert.equal(pushed.at(-1)!.items.find((p) => p.memberId === ann.id)?.eligible, false);
  await t.close();
});

test('members are a pushed collection in the shape GET /api/members returns, and members.changed is not forwarded', async () => {
  const t = await testHost();
  const seen: unknown[] = [], raw: unknown[] = [];
  const offs = [t.watchPush('members', (data) => seen.push(data)), t.watchPush('members.changed', (data) => raw.push(data))];
  await (await fetch(`${t.host.url}/api/members`)).json();
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  await until(() => seen.length > 0, 'the members push');
  const listed = (await (await fetch(`${t.host.url}/api/members`)).json()) as { id: string }[];
  assert.deepEqual(JSON.parse(JSON.stringify(seen.at(-1))), { op: 'upsert', items: [listed.find((m) => m.id === ann.id)] }, 'the row is the query data');
  t.members.remove(ann.id);
  await until(() => (seen.at(-1) as { op: string }).op === 'remove', 'the removal push');
  assert.deepEqual(seen.at(-1), { op: 'remove', ids: [ann.id] });
  for (const off of offs) off();
  assert.deepEqual(raw, []);
  await t.close();
});
