import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { setImmediate as turnOfLoop } from 'node:timers/promises';
import type { Adapter, InstanceContext, Member, Message, TurnFailure, TurnInput } from '../src/core/types.ts';
import type { Events, Plugin } from '../src/runtime/runtime.ts';
import { testDirectory, testHost, until, writePluginSettings } from './helpers.ts';

const owner = { kind: 'member', id: 'owner' } as const;
const from = (member: Member) => ({ kind: 'member' as const, id: member.id });

interface Attempt {
  member: string;
  input: TurnInput;
  finish(text?: string, outcome?: 'completed' | 'failed' | 'canceled', failure?: TurnFailure, retryAt?: number): void;
}

async function fixture(home = testDirectory('gather-')) {
  const attempts: Attempt[] = [];
  const appends: { member: string; input: TurnInput }[] = [];
  let connector: string;
  const deliveries: string[] = [];
  const adapter: Adapter = {
    title: 'Gather fixture',
    append: true,
    applies: { prompt: 'restart', tools: 'restart', model: 'restart', options: 'restart' },
    open(ctx: InstanceContext) {
      return {
        async start({ sessionId }) { return sessionId ?? `gather-${ctx.member.id}`; },
        send(input) {
          attempts.push({ member: ctx.member.id, input, finish(text, outcome = 'completed', failure, retryAt) {
            if (text) ctx.emit({ type: 'text', turn: input.turnId, delta: text });
            ctx.emit({ type: 'turn_end', turn: input.turnId, outcome, failure, retryAt, ...(outcome === 'failed' ? { error: 'fixture failed' } : {}) });
          } });
        },
        async append(input) { appends.push({ member: ctx.member.id, input }); },
        async interrupt() {},
        answer() {},
        async stop() {},
      };
    },
  };
  const plugin: Plugin = {
    name: 'gather-fixture', needs: ['instances', 'members'],
    start(ctx) {
      ctx.effect(ctx.get('instances').registerAdapter('gather-fixture', adapter));
      connector = ctx.get('members').register(ctx, { name: 'Connector', handle: 'connector', receive: ({ message }) => { deliveries.push(message.id); } }).id;
    },
  };
  const lab = await testHost(home, [plugin]);
  const { runtime } = lab.host;
  const gather = lab.members.resolve('gather')!;
  const topic = lab.topics.list().find(({ title }) => title === 'Gather floor') ?? lab.topics.create({ title: 'Gather floor' });
  const member = (handle: string) => lab.members.list().find((m) => m.handle === handle)
    ?? lab.members.save({ name: handle.toUpperCase(), handle, adapter: 'gather-fixture' });
  const a = member('ann'), b = member('ben'), c = member('cy'), d = member('dee');
  const send = (content: string, input: Partial<Parameters<typeof lab.a2a.send>[0]> = {}) => lab.a2a.send({
    topicId: topic.id, from: owner, targets: [], content, ...input,
  }).message;
  const call = async (member: Member, name: string, args: unknown) => {
    const server = (await runtime.serial('session.mcp', { topicId: topic.id, member })).flat().find(({ name }) => name === 'hostlet');
    assert.ok(server?.url);
    const response = await fetch(server.url, {
      method: 'POST', headers: { 'content-type': 'application/json', ...server.headers },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    });
    assert.equal(response.status, 200);
    const { result } = await response.json() as { result: { isError?: boolean; content: { text: string }[] } };
    return { error: result.isError, text: result.content.map(({ text }) => text).join('\n') };
  };
  const post = async (content: string, targets: string[], replyTo?: string, member = a) => {
    const result = await call(member, 'post_message', { content, targets, replyTo, gather: true });
    assert.equal(result.error, undefined, result.text);
    const receipt = result.text.match(/发出（(msg_[a-z0-9]+)）|，消息 (msg_[a-z0-9]+)/);
    const source = lab.messages.stored(receipt?.[1] ?? receipt?.[2] ?? '');
    assert.ok(source, result.text);
    return source;
  };
  const wakeups = (target = a) => attempts.filter(({ member }) => member === target.id);
  const next = async (target: Member, nth = 1) => {
    await until(() => wakeups(target).length >= nth, `${target.handle} attempt ${nth}`);
    return wakeups(target)[nth - 1]!;
  };
  const summaries = (floor: Message, viewer = a.id) => lab.messages.forMember(viewer)
    .page(topic.id).filter((message) => message.from.id === gather.id
      && message.parts.some((part) => part.type === 'reference' && part.dir === 'in' && part.address === `chat-${topic.id}/${floor.thread ?? floor.id}`));
  const addressed = (member: Member) => lab.a2a.pending({ topicId: topic.id, memberId: member.id }).map(({ messageId }) => messageId);
  const turns = (member: Member) => lab.a2a.turns(topic.id, { memberId: member.id });
  return { lab, runtime, topic, a, b, c, d, connector: connector!, deliveries, send, post, call, next, wakeups, appends, summaries, addressed, turns };
}

test('three recipients wake the sender once after a directed answer, silence, and cooldown retry', async (t) => {
  const f = await fixture();
  t.after(() => f.lab.close());
  const s = await f.post('three recipients', ['ben', f.c.id, '@dee']);
  const [b, c, d] = await Promise.all([f.next(f.b), f.next(f.c), f.next(f.d)]);
  const dReply = f.lab.a2a.live(f.topic.id).find(({ memberId }) => memberId === f.d.id)!.messageId;
  b.finish('@ann answered');
  c.finish('NO_REPLY');
  d.finish(undefined, 'failed', 'account', Date.now() + 150);
  assert.ok(f.runtime.get('recovery').waiting(dReply, d.input.turnId));
  await turnOfLoop();
  assert.equal(f.wakeups().length, 0);
  assert.equal(f.summaries(s).length, 0);
  assert.ok(f.addressed(f.a).includes(f.turns(f.b)[0]!.replyId));
  const retry = await f.next(f.d, 2);
  assert.equal(f.lab.a2a.live(f.topic.id).find(({ memberId }) => memberId === f.d.id)?.messageId, dReply);
  assert.equal(f.wakeups().length, 0);
  retry.finish('done after retry');
  const a = await f.next(f.a);
  assert.match(a.input.text, /BEN：已回复/);
  assert.match(a.input.text, /CY：静默/);
  assert.match(a.input.text, /DEE：已回复/);
  assert.deepEqual(f.summaries(s).map(({ thread, to, visibility, read, replyTo }) => ({ thread, to, visibility, read, replyTo })),
    [{ thread: null, to: [f.a.id], visibility: [f.a.id], read: [], replyTo: null }]);
  assert.deepEqual(f.addressed(f.a), []);
  assert.deepEqual(f.summaries(s, owner.id), []);
  a.finish('NO_REPLY');
  await turnOfLoop();
  assert.equal(f.wakeups().length, 1);
});

test('recovery abandonment is durable and the canceled attempt waits for its reserved cleanup', async (t) => {
  const home = testDirectory('gather-abandon-');
  writePluginSettings(home, 'recovery', { maxWaitMinutes: 0 });
  const f = await fixture(home);
  t.after(() => f.lab.close());
  const s = await f.post('no more retries', [f.b.id, f.c.id]);
  const [b, c] = await Promise.all([f.next(f.b), f.next(f.c)]);
  const abandoned: Events['recovery.gaveUp'][] = [];
  f.runtime._listen('recovery.gaveUp', (event) => { abandoned.push(event as Events['recovery.gaveUp']); });
  f.runtime._listen('turn.ended', (event) => {
    const { turn } = event as Events['turn.ended'];
    if (turn.id === c.input.turnId) assert.equal(f.lab.a2a.reserveFollowUp(turn, 'cleanup only'), true);
  });
  b.finish(undefined, 'failed', 'account', Date.now() + 10_000);
  c.finish(undefined, 'canceled');
  const cleanup = await f.next(f.c, 2);
  const [failed] = f.turns(f.b);
  assert.deepEqual(abandoned.map(({ turnId }) => turnId), [b.input.turnId]);
  assert.equal(f.runtime.get('recovery').gaveUp(failed!.replyId, failed!.id), true);
  assert.equal(f.summaries(s).length, 0);
  cleanup.finish('cleanup finished');
  await f.next(f.a);
  assert.match(f.summaries(s)[0]!.content, /BEN：异常中止\n- CY：异常中止/);
  assert.doesNotMatch(f.summaries(s)[0]!.content, /cleanup finished|查看回复/);
});

test('two same-floor gathers hold target posts but let another floor deliver normally', async (t) => {
  const f = await fixture();
  t.after(() => f.lab.close());
  const head = f.send('floor');
  const elsewhere = f.send('other floor');
  const first = await f.post('first gather', [f.b.id, f.c.id], head.id);
  const second = await f.post('second gather', [f.b.id, f.d.id], head.id);
  const [b, c, d] = await Promise.all([f.next(f.b), f.next(f.c), f.next(f.d)]);
  await until(() => f.appends.some(({ member, input }) => member === f.b.id && input.text.includes('second gather')), 'second input appended to B');
  const held = f.send('ordinary words from B in this floor', { from: from(f.b), targets: [f.a.id], replyTo: head.id });
  const otherFloor = f.send('ordinary work elsewhere', { from: from(f.b), targets: [f.a.id], replyTo: elsewhere.id });
  const ordinary = await f.next(f.a);
  assert.ok(ordinary.input.text.includes(otherFloor.content));
  assert.ok(!ordinary.input.text.includes(held.content));
  ordinary.finish('NO_REPLY');
  b.finish(undefined, 'failed');
  const old = f.turns(f.b)[0]!;
  assert.deepEqual(old.trace?.read, [first.id, second.id]);
  c.finish('NO_REPLY');
  const one = await f.next(f.a, 2);
  assert.ok(one.input.text.includes(first.id));
  assert.equal(f.summaries(head).length, 1);
  assert.ok(!f.turns(f.a)[0]!.trace?.read.includes(held.id));
  one.finish('NO_REPLY');
  f.lab.a2a.retry(f.topic.id, old.replyId, old.id);
  const rerun = await f.next(f.b, 2);
  rerun.finish('@ann a new result at the same address');
  await turnOfLoop();
  assert.equal(f.turns(f.b)[0]!.replyId, old.replyId);
  assert.ok(f.addressed(f.a).includes(old.replyId));
  assert.equal(f.wakeups().length, 2);
  d.finish('second answer');
  const two = await f.next(f.a, 3);
  assert.ok(two.input.text.includes(second.id));
  assert.equal(f.summaries(head).length, 2);
  assert.deepEqual(f.addressed(f.a), []);
  two.finish('NO_REPLY');
});

test('the append gate protects an active sender and settlement leaves its current read untouched', async (t) => {
  const f = await fixture();
  t.after(() => f.lab.close());
  const head = f.send('floor');
  const trigger = f.send('human input', { replyTo: head.id, targets: [f.a.id] });
  const a = await f.next(f.a);
  const s = await f.post('waiting group', [f.b.id, f.c.id], head.id);
  const [b, c] = await Promise.all([f.next(f.b), f.next(f.c)]);
  const held = f.send('hold this answer', { from: from(f.b), replyTo: s.id, targets: [f.a.id] });
  const ordinary = f.send('normal same-floor input', { replyTo: head.id, targets: [f.a.id] });
  await until(() => f.appends.some(({ member, input }) => member === f.a.id && input.text.includes(ordinary.content)), 'ordinary same-floor append');
  assert.ok(!f.appends.some(({ member, input }) => member === f.a.id && input.text.includes(held.content)));
  assert.ok(f.addressed(f.a).includes(held.id));
  b.finish('NO_REPLY');
  c.finish('NO_REPLY');
  await until(() => f.summaries(head).length > 0, 'summary publication');
  assert.equal(f.wakeups().length, 1);
  assert.deepEqual(f.lab.a2a.live(f.topic.id).find(({ memberId }) => memberId === f.a.id)?.read, [trigger.id, ordinary.id]);
  assert.ok(!f.addressed(f.a).includes(held.id));
  a.finish('NO_REPLY');
  const summaryTurn = await f.next(f.a, 2);
  assert.ok(summaryTurn.input.text.includes(f.summaries(head)[0]!.id));
  assert.deepEqual(f.lab.a2a.live(f.topic.id).find(({ memberId }) => memberId === f.a.id)?.read, [f.summaries(head)[0]!.id]);
});

test('reading or postponing a source does not stand in for its matching completed attempt', async (t) => {
  const f = await fixture();
  t.after(() => f.lab.close());
  const head = f.send('floor');
  const unrelated = f.send('unrelated start', { replyTo: head.id, targets: [f.b.id] });
  const b = await f.next(f.b);
  const s = await f.post('postpone this', [f.b.id], head.id);
  await until(() => f.lab.a2a.live(f.topic.id).find(({ memberId }) => memberId === f.b.id)?.read.includes(s.id) === true, 'gather input in B turn');
  const deferred = await f.call(f.b, 'defer_message', { ids: [s.id] });
  assert.equal(deferred.error, undefined, deferred.text);
  b.finish('only the original answer');
  const later = await f.next(f.b, 2);
  assert.deepEqual(f.turns(f.b).find(({ id }) => id === b.input.turnId)?.trace?.read, [unrelated.id, s.id]);
  assert.equal(f.summaries(head).length, 0);
  later.finish('now handled');
  await f.next(f.a);
  assert.match(f.summaries(head)[0]!.content, /BEN：已回复/);
});

test('a source appended to an in-place retry belongs to that attempt', async (t) => {
  const f = await fixture();
  t.after(() => f.lab.close());
  const head = f.send('floor');
  f.send('prepare the retry', { replyTo: head.id, targets: [f.b.id] });
  const first = await f.next(f.b);
  first.finish('prior failure', 'failed');
  const original = f.turns(f.b)[0]!;
  f.lab.a2a.retry(f.topic.id, original.replyId, original.id);
  const retry = await f.next(f.b, 2);
  const s = await f.post('join the running retry', [f.b.id, f.c.id], head.id);
  await until(() => f.appends.some(({ member, input }) => member === f.b.id && input.text.includes(s.content)), 'retry append');
  retry.finish('@ann answer from retry');
  const c = await f.next(f.c);
  await turnOfLoop();
  assert.equal(f.wakeups().length, 0);
  assert.equal(f.turns(f.b)[0]!.replyId, original.replyId);
  c.finish('NO_REPLY');
  await f.next(f.a);
  assert.ok(f.summaries(head)[0]!.content.includes(original.replyId));
});

test('a restart completes a saved group and never emits the committed summary twice', async (t) => {
  const home = testDirectory('gather-restart-');
  const first = await fixture(home);
  t.after(() => first.lab.close());
  const s = await first.post('settle before restart', [first.b.id]);
  const b = await first.next(first.b);
  const db = first.runtime.get('store').db;
  db.exec("CREATE TRIGGER fixture_stop_summary BEFORE UPDATE OF summary ON gather_groups BEGIN SELECT RAISE(ABORT, 'fixture interrupted the summary'); END");
  b.finish('@ann finished before the restart');
  await until(() => (db.prepare('SELECT state FROM gather_targets WHERE source = ?').get(s.id) as { state: string }).state === 'replied', 'durable completed target');
  assert.equal(first.summaries(s).length, 0);
  assert.deepEqual(first.addressed(first.a), [first.turns(first.b)[0]!.replyId]);
  assert.doesNotMatch(readFileSync(join(first.topic.dir, 'channel.jsonl'), 'utf8'), /的收件人均已处理完/);
  db.exec('DROP TRIGGER fixture_stop_summary');
  await first.lab.close(true);
  const second = await fixture(home);
  t.after(() => second.lab.close());
  const a = await second.next(second.a);
  const [summary] = second.summaries(s);
  assert.ok(summary);
  assert.deepEqual(second.addressed(second.a), []);
  a.finish('NO_REPLY');
  await second.lab.close(true);
  const third = await fixture(home);
  t.after(() => third.lab.close());
  await turnOfLoop();
  assert.deepEqual(third.summaries(s).map(({ id }) => id), [summary.id]);
  assert.deepEqual(third.wakeups(), []);
});

test('a committed interrupted attempt resumes before a group can declare it aborted', async (t) => {
  const home = testDirectory('gather-resume-');
  const first = await fixture(home);
  t.after(() => first.lab.close());
  const source = await first.post('resume the unfinished attempt', [first.b.id]);
  const original = await first.next(first.b);
  const originalReply = first.lab.a2a.live(first.topic.id)[0]!.messageId;
  await first.lab.close(true);
  const second = await fixture(home);
  t.after(() => second.lab.close());
  const resumed = await second.next(second.b);
  assert.notEqual(resumed.input.turnId, original.input.turnId);
  assert.equal(second.lab.a2a.live(second.topic.id)[0]!.messageId, originalReply);
  assert.equal(second.turns(second.b).find(({ id }) => id === original.input.turnId)?.interrupted, true);
  assert.deepEqual(second.summaries(source), []);
  resumed.finish('resumed successfully');
  await second.next(second.a);
  assert.match(second.summaries(source)[0]!.content, /BEN：已回复/);
});

test('recipient preflight rolls back the channel and tracks only clients on a restricted floor', async (t) => {
  const f = await fixture();
  t.after(() => f.lab.close());
  const head = f.send('restricted floor', { visibility: [f.a.id, f.b.id, f.connector] });
  const before = readFileSync(join(f.topic.dir, 'channel.jsonl'), 'utf8');
  for (const targets of [[f.a.id, f.b.id], [owner.id, f.connector], []]) {
    const bad = await f.call(f.a, 'post_message', { content: 'must roll back', targets, gather: true });
    assert.equal(bad.error, true);
    assert.match(bad.text, /汇聚/);
  }
  assert.equal(readFileSync(join(f.topic.dir, 'channel.jsonl'), 'utf8'), before);
  assert.equal(f.runtime.get('store').db.prepare('SELECT COUNT(*) AS count FROM gather_groups').get()?.count, 0);
  const s = await f.post('restricted source', [f.b.id, f.connector], head.id);
  assert.deepEqual(s.visibility, [f.a.id, f.b.id, f.connector]);
  const b = await f.next(f.b);
  b.finish('restricted answer');
  await f.next(f.a);
  const [summary] = f.summaries(head);
  assert.ok(summary?.content.includes('BEN：已回复'));
  assert.ok(!summary.content.includes('Connector'));
  assert.equal(f.lab.messages.forMember(f.b.id).get(summary.id), undefined);
  assert.equal(f.lab.messages.forMember(owner.id).get(summary.id), undefined);
});

test('the summary uses an independent claim and omits an inaccessible result address', async (t) => {
  const f = await fixture();
  t.after(() => f.lab.close());
  const source = await f.post('explicit reply', [f.b.id]);
  const b = await f.next(f.b);
  const direct = f.send('answer about the source', { from: from(f.b), replyTo: source.id, targets: [] });
  const unrelated = f.send('different independent note', { from: from(f.b), targets: [] });
  b.finish('NO_REPLY');
  const a = await f.next(f.a);
  assert.equal(f.turns(f.b)[0]!.replyId, unrelated.id);
  const visible = f.summaries(source)[0]!.content;
  assert.ok(visible.includes(direct.id));
  assert.ok(!visible.includes(unrelated.id));
  a.finish('NO_REPLY');

  const hiddenSource = f.lab.a2a.send({ topicId: f.topic.id, from: from(f.a), content: 'restricted to B',
    visibility: [f.b.id], targets: [f.b.id] }, { recordChange: f.runtime.get('gather').register }).message;
  const next = await f.next(f.b, 2);
  const hiddenReply = f.lab.a2a.live(f.topic.id).find(({ memberId }) => memberId === f.b.id)!.messageId;
  next.finish('answer A cannot read');
  await f.next(f.a, 2);
  const [summary] = f.summaries(hiddenSource);
  assert.match(summary!.content, /BEN：已回复/);
  assert.ok(!summary!.content.includes(hiddenReply));
  assert.equal(f.lab.messages.forMember(f.a.id).get(hiddenReply), undefined);

  f.wakeups()[1]!.finish('NO_REPLY');
  const publicSource = await f.post('public source with a restricted result', [f.b.id]);
  assert.ok(f.lab.messages.forMember(owner.id).get(publicSource.id));
  const third = await f.next(f.b, 3);
  const restricted = f.lab.messages.publish({ topicId: f.topic.id, from: from(f.b), content: 'only A can read this result',
    visibility: [f.a.id, f.b.id], thread: publicSource.id, replyTo: publicSource.id, read: [publicSource.id] });
  third.finish('NO_REPLY');
  await f.next(f.a, 3);
  assert.ok(f.summaries(publicSource)[0]?.content.includes(restricted.id));
  assert.equal(f.lab.messages.forMember(owner.id).get(restricted.id), undefined);
  assert.deepEqual(f.summaries(publicSource, owner.id), []);
});

test('an unread recipient does not become silent through unrelated history and an eligible member can disappear', async (t) => {
  const f = await fixture();
  t.after(() => f.lab.close());
  const other = f.send('different floor', { targets: [f.b.id] });
  const current = await f.next(f.b);
  const s = await f.post('keep pending', [f.b.id, f.c.id]);
  const c = await f.next(f.c);
  const read = f.lab.a2a.markRead(f.topic.id, f.b.id, s.id);
  assert.equal(read, 1);
  assert.deepEqual(f.lab.a2a.live(f.topic.id).find(({ memberId }) => memberId === f.b.id)?.read, [other.id]);
  current.finish('unrelated success');
  c.finish('NO_REPLY');
  await turnOfLoop();
  assert.equal(f.summaries(s).length, 0);
  f.lab.members.save({ id: f.b.id, enabled: false });
  await f.next(f.a);
  assert.match(f.summaries(s)[0]!.content, /BEN：不可用\n- CY：静默/);
});

test('source deletion releases held work while ordinary failed posts keep the existing callback', async (t) => {
  const f = await fixture();
  t.after(() => f.lab.close());
  const head = f.send('floor');
  const s = await f.post('will be deleted', [f.b.id], head.id);
  const b = await f.next(f.b);
  const work = f.send('held work', { from: from(f.b), replyTo: s.id, targets: [f.a.id] });
  assert.ok(f.addressed(f.a).includes(work.id));
  f.lab.messages.remove(s.id, owner.id);
  const a = await f.next(f.a);
  assert.ok(a.input.text.includes(work.content));
  a.finish('NO_REPLY');
  b.finish('NO_REPLY');
  const original = await f.call(f.a, 'post_message', { content: 'ordinary work', targets: ['ben'], replyTo: head.id });
  assert.equal(original.error, undefined);
  const retry = await f.next(f.b, 2);
  retry.finish('ordinary error', 'failed');
  const callback = await f.next(f.a, 2);
  assert.ok(callback.input.text.includes('ordinary error'));
  assert.deepEqual(f.summaries(head), []);
});
