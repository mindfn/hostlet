import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { setImmediate as turnOfLoop } from 'node:timers/promises';
import type { Adapter, InstanceContext, Member, Message, TurnInput } from '../src/core/types.ts';
import type { Events, Plugin } from '../src/runtime/runtime.ts';
import { Phase } from '../src/sdk/hooks.ts';
import { onPhase, runSessionMcp, testDirectory, testHost, until, writePluginSettings } from './helpers.ts';

const owner = { kind: 'member', id: 'owner' } as const;
const from = (member: Member) => ({ kind: 'member' as const, id: member.id });

interface Attempt {
  member: string;
  input: TurnInput;
  finish(text?: string, outcome?: 'completed' | 'failed' | 'canceled'): void;
}

// A closed local port: recovery's probe fails fast, so a failed reply waits in an outage until retried.
function offline(home = testDirectory('gather-offline-')) {
  writePluginSettings(home, 'recovery', { endpoints: ['http://127.0.0.1:9/gather'] });
  return home;
}
const retryAll = async (lab: Awaited<ReturnType<typeof testHost>>, replyId: string, waiting: (replyId: string) => boolean) => {
  await until(() => waiting(replyId) && lab.host.runtime.get('notices').list().some(({ key }) => key === 'recovery.outage'), 'the failure to wait in an outage');
  const response = await fetch(lab.host.url + '/api/recovery/retry-all', { method: 'POST' });
  assert.equal(response.status, 200, await response.text());
};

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
          attempts.push({ member: ctx.member.id, input, finish(text, outcome = 'completed') {
            if (text) ctx.emit({ type: 'text', turn: input.turnId, delta: text });
            ctx.emit({ type: 'turn_end', turn: input.turnId, outcome, ...(outcome === 'failed' ? { error: 'fixture failed' } : {}) });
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
    name: 'gather-fixture',
    start(ctx) {
      ctx.implement('adapter', { name: 'gather-fixture', adapter: adapter });
      connector = ctx.get('members').register(ctx, { name: 'Connector', handle: 'connector', receive: ({ message }) => { deliveries.push(message.id); } }).id;
    },
  };
  const lab = await testHost(home, [plugin]);
  const { runtime } = lab.host;
  assert.equal(lab.members.resolve('gather') == null, true);
  const topic = lab.topics.list().find(({ title }) => title === 'Gather floor') ?? lab.topics.create({ title: 'Gather floor' });
  const member = (handle: string) => lab.members.list().find((m) => m.handle === handle)
    ?? lab.members.save({ name: handle.toUpperCase(), handle, adapter: 'gather-fixture' });
  const a = member('ann'), b = member('ben'), c = member('cy'), d = member('dee');
  const send = (content: string, input: Partial<Parameters<typeof lab.a2a.send>[0]> = {}) => lab.a2a.send({
    topicId: topic.id, from: owner, targets: [], content, ...input,
  }).message;
  const call = async (member: Member, name: string, args: unknown) => {
    const server = (await runSessionMcp(runtime, { topicId: topic.id, member })).find(({ name }) => name === 'hostlet');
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
  const receipts = (floor: Message, viewer = a.id) => lab.messages.forMember(viewer)
    .page(topic.id).filter((message) => message.from.kind === 'system' && message.from.id === 'a2a' && message.content === '本次交单的收件人均已处理完。' && message.thread === (floor.thread ?? floor.id));
  const ownerFloor = async (head: Message) => {
    const response = await fetch(`${lab.host.url}/api/topics/${topic.id}/messages?after=0&thread=${head.id}`);
    assert.equal(response.status, 200);
    return await response.json() as Message[];
  };
  const addressed = (member: Member) => lab.a2a.pending({ topicId: topic.id, memberId: member.id }).map(({ messageId }) => messageId);
  const turns = (member: Member) => lab.a2a.turns(topic.id, { memberId: member.id });
  return { lab, runtime, topic, a, b, c, d, connector: connector!, deliveries, send, post, call, next, wakeups, appends, receipts, ownerFloor, addressed, turns };
}

test('the owner console sees a public gather and receives its final @lang reply in the original floor', async (t) => {
  const f = await fixture();
  t.after(() => f.lab.close());
  f.lab.members.setOwner({ name: 'lang', handle: 'lang' });
  const head = f.send('owner asks on a public floor');
  await f.post('get the participants’ replies first', [f.b.id, f.c.id], head.id);
  const [b, c] = await Promise.all([f.next(f.b), f.next(f.c)]);
  b.finish('@ann first completed answer');
  c.finish('another completed answer');
  const a = await f.next(f.a);
  const [notice] = f.receipts(head);
  assert.ok(notice);
  const ownerSummary = (await f.ownerFloor(head)).find(({ id }) => id === notice.id);
  assert.deepEqual(ownerSummary?.to, [f.a.id]);
  assert.equal(f.receipts(head, f.b.id)[0]?.content, ownerSummary!.content);
  assert.ok(a.input.text.includes('收件人均已处理完'));
  const running = f.lab.a2a.live(f.topic.id).find(({ memberId }) => memberId === f.a.id)!;
  assert.equal(running.thread, head.id);

  const content = 'Here is the final synthesis.\n\n@lang';
  a.finish(content);
  const floor = await f.ownerFloor(head);
  const reply = floor.at(-1)!;
  assert.deepEqual([reply.id, reply.thread, reply.replyTo, reply.content, reply.to], [running.messageId, head.id, notice.id, content, [owner.id]]);
  const response = await fetch(`${f.lab.host.url}/api/inbox`);
  assert.equal(response.status, 200);
  const inbox = await response.json() as { messageId: string; mentioned: boolean }[];
  assert.ok(inbox.some((item) => item.messageId === reply.id && item.mentioned));
  assert.equal(f.wakeups().length, 1);
  assert.equal(f.wakeups(f.b).length, 1);
  assert.equal(f.wakeups(f.c).length, 1);
});

test('a limited gather inside a public floor keeps its summary and final reply limited', async (t) => {
  const f = await fixture();
  t.after(() => f.lab.close());
  f.lab.members.setOwner({ name: 'lang', handle: 'lang' });
  const head = f.send('public floor with a limited exchange');
  const audience = [f.a.id, f.b.id];
  f.lab.a2a.send({ topicId: f.topic.id, from: from(f.a), replyTo: head.id, content: 'limited gather',
    targets: [f.b.id], visibility: audience, gather: true });
  (await f.next(f.b)).finish('limited answer');
  const a = await f.next(f.a);
  const [notice] = f.receipts(head, f.b.id);
  assert.deepEqual(notice?.visibility, audience);
  assert.deepEqual(notice?.to, [f.a.id]);
  a.finish('@lang\nlimited synthesis');
  const reply = f.lab.messages.forMember(f.b.id).page(f.topic.id).at(-1)!;
  assert.deepEqual([reply.thread, reply.replyTo, reply.visibility, reply.to], [head.id, notice!.id, audience, []]);
  assert.deepEqual((await f.ownerFloor(head)).map(({ id }) => id), [head.id]);
  const history = await f.call(f.b, 'topic_read', { thread: reply.id });
  assert.match(history.text, new RegExp(`${notice!.id}[^）]*仅 ANN、BEN 可见`));
  const detail = await f.call(f.b, 'message_get', { ids: [reply.id] });
  assert.match(detail.text, new RegExp(`${reply.id}[^）]*仅 ANN、BEN 可见`));
});

test('a failure is final for the gather; its later retry is ordinary work and the receipt is sent once', async (t) => {
  const f = await fixture();
  t.after(() => f.lab.close());
  const s = await f.post('three recipients', ['ben', f.c.id, '@dee']);
  const [b, c, d] = await Promise.all([f.next(f.b), f.next(f.c), f.next(f.d)]);
  const dReply = f.lab.a2a.live(f.topic.id).find(({ memberId }) => memberId === f.d.id)!.messageId;
  b.finish('@ann answered');
  c.finish('NO_REPLY');
  d.finish(undefined, 'failed');
  const a = await f.next(f.a);
  assert.match(a.input.text, /BEN：已回复/);
  assert.match(a.input.text, /CY：静默/);
  assert.match(a.input.text, /DEE：异常中止/);
  assert.equal(f.receipts(s).length, 1);
  a.finish('NO_REPLY');
  // Retried later, by a person or by a plugin, it answers like any other reply.
  f.lab.a2a.retry(f.topic.id, dReply, d.input.turnId);
  const retry = await f.next(f.d, 2);
  retry.finish('@ann done after retry');
  const again = await f.next(f.a, 2);
  assert.match(again.input.text, /done after retry/);
  assert.equal(f.receipts(s).length, 1);
  again.finish('NO_REPLY');
  await turnOfLoop();
  assert.equal(f.wakeups().length, 2);
});

test('a retry of a settled target answers at once even while the gather still waits for others', async (t) => {
  const f = await fixture();
  t.after(() => f.lab.close());
  const s = await f.post('two recipients', ['ben', '@dee']);
  const [b, d] = await Promise.all([f.next(f.b), f.next(f.d)]);
  const dReply = f.lab.a2a.live(f.topic.id).find(({ memberId }) => memberId === f.d.id)!.messageId;
  d.finish(undefined, 'failed');
  await turnOfLoop();
  assert.equal(f.receipts(s).length, 0);
  f.lab.a2a.retry(f.topic.id, dReply, d.input.turnId);
  const retry = await f.next(f.d, 2);
  retry.finish('@ann done after retry');
  const early = await f.next(f.a);
  assert.match(early.input.text, /done after retry/);
  assert.equal(f.receipts(s).length, 0);
  early.finish('NO_REPLY');
  b.finish('@ann answered');
  const summary = await f.next(f.a, 2);
  assert.match(summary.input.text, /BEN：已回复/);
  assert.match(summary.input.text, /DEE：异常中止/);
  assert.equal(f.receipts(s).length, 1);
  summary.finish('NO_REPLY');
});

test('a failed attempt is final for the gather and a canceled one waits for its reserved cleanup', async (t) => {
  const f = await fixture();
  t.after(() => f.lab.close());
  const s = await f.post('no more retries', [f.b.id, f.c.id]);
  const [b, c] = await Promise.all([f.next(f.b), f.next(f.c)]);
  onPhase(f.lab.pluginContext, Phase.TURN_ENDED, (event) => {
    if (event.turn.id === c.input.turnId) assert.equal(event.followUp('cleanup only'), true);
  });
  b.finish(undefined, 'failed');
  c.finish(undefined, 'canceled');
  const cleanup = await f.next(f.c, 2);
  assert.equal(f.receipts(s).length, 0);
  cleanup.finish('cleanup finished');
  await f.next(f.a);
  assert.match(f.wakeups().at(-1)!.input.text, /BEN：异常中止\n- CY：异常中止/);
  assert.doesNotMatch(f.receipts(s)[0]!.content, /cleanup finished|查看回复/);
});

test('two same-floor gathers hold only related callbacks and deliver unrelated posts on both floors', async (t) => {
  const f = await fixture();
  t.after(() => f.lab.close());
  const head = f.send('floor');
  const elsewhere = f.send('other floor');
  const first = await f.post('first gather', [f.b.id, f.c.id], head.id);
  const second = await f.post('second gather', [f.b.id, f.d.id], head.id);
  const [b, c, d] = await Promise.all([f.next(f.b), f.next(f.c), f.next(f.d)]);
  await until(() => f.appends.some(({ member, input }) => member === f.b.id && input.text.includes('second gather')), 'second input appended to B');
  f.lab.a2a.hold(true);
  const unrelated = f.send('ordinary words from B in this floor', { from: from(f.b), targets: [f.a.id], replyTo: head.id });
  const otherFloor = f.send('ordinary work elsewhere', { from: from(f.b), targets: [f.a.id], replyTo: elsewhere.id });
  f.lab.a2a.hold(false);
  const ordinary = await f.next(f.a);
  assert.ok(ordinary.input.text.includes(otherFloor.content));
  assert.ok(ordinary.input.text.includes(unrelated.content));
  assert.deepEqual(f.turns(f.a)[0]!.trace?.delivered, [unrelated.id, otherFloor.id]);
  f.send('handled separately', { from: from(f.a), replyTo: otherFloor.id, targets: [] });
  ordinary.finish('NO_REPLY');
  assert.deepEqual(f.turns(f.a)[0]!.trace?.read, [unrelated.id, otherFloor.id]);
  b.finish(undefined, 'failed');
  const old = f.turns(f.b)[0]!;
  assert.deepEqual(old.trace?.delivered, [first.id, second.id]);
  assert.deepEqual(old.trace?.read, []);
  c.finish('NO_REPLY');
  const one = await f.next(f.a, 2);
  assert.ok(one.input.text.includes(first.id));
  assert.equal(f.receipts(head).length, 1);
  assert.ok(!f.turns(f.a)[0]!.trace?.delivered.includes(old.replyId));
  one.finish('NO_REPLY');
  f.lab.a2a.retry(f.topic.id, old.replyId, old.id);
  const rerun = await f.next(f.b, 2);
  rerun.finish('@ann a new result at the same address');
  // B's failure settled B in both gathers. Its retry is ordinary work, even though the second gather still waits for D.
  const rerunSeen = await f.next(f.a, 3);
  assert.equal(f.turns(f.b)[0]!.replyId, old.replyId);
  assert.ok(rerunSeen.input.text.includes('a new result at the same address'));
  assert.equal(f.receipts(head).length, 1);
  rerunSeen.finish('NO_REPLY');
  d.finish('second answer');
  const two = await f.next(f.a, 4);
  assert.ok(two.input.text.includes(second.id));
  assert.match(two.input.text, /BEN：异常中止/);
  assert.equal(f.receipts(head).length, 2);
  assert.deepEqual(f.addressed(f.a), [f.receipts(head)[1]!.id]);
  two.finish('NO_REPLY');
  assert.deepEqual(f.addressed(f.a), []);
});

test('native wait routing protects an active sender and settlement leaves its current read untouched', async (t) => {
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
  assert.ok(!f.addressed(f.a).includes(held.id));
  b.finish('NO_REPLY');
  c.finish('NO_REPLY');
  await until(() => f.receipts(head).length > 0, 'summary publication');
  const [summary] = f.receipts(head);
  const reading = () => f.lab.a2a.live(f.topic.id).find(({ memberId }) => memberId === f.a.id)?.read;
  await until(() => reading()?.includes(summary!.id) === true, 'same-floor summary append');
  assert.equal(f.wakeups().length, 1);
  assert.deepEqual(reading(), [trigger.id, ordinary.id, summary!.id]);
  assert.ok(!f.addressed(f.a).includes(held.id));
  a.finish('NO_REPLY');
  await turnOfLoop();
  assert.equal(f.wakeups().length, 1);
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
  const trace = f.turns(f.b).find(({ id }) => id === b.input.turnId)?.trace;
  assert.deepEqual(trace?.delivered, [unrelated.id, s.id]);
  assert.deepEqual(trace?.read, [unrelated.id]);
  assert.equal(f.receipts(head).length, 0);
  later.finish('now handled');
  await f.next(f.a);
  assert.match(f.wakeups().at(-1)!.input.text, /BEN：已回复/);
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
  assert.ok(f.wakeups().at(-1)!.input.text.includes(original.replyId));
});

test('a restart completes a saved group and never emits the committed summary twice', async (t) => {
  const home = testDirectory('gather-restart-');
  const first = await fixture(home);
  t.after(() => first.lab.close());
  const s = await first.post('settle before restart', [first.b.id]);
  const b = await first.next(first.b);
  const db = first.runtime.get('store').db;
  db.exec("CREATE TRIGGER fixture_stop_summary BEFORE UPDATE OF receipt ON a2a_waits BEGIN SELECT RAISE(ABORT, 'fixture interrupted the summary'); END");
  b.finish('@ann finished before the restart');
  await until(() => (db.prepare('SELECT state FROM a2a_waits WHERE source = ?').get(s.id) as { state: string }).state === 'replied', 'durable completed target');
  assert.equal(first.receipts(s).length, 0);
  assert.deepEqual(first.addressed(first.a), []);
  assert.doesNotMatch(readFileSync(join(first.topic.dir, 'channel.jsonl'), 'utf8'), /的收件人均已处理完/);
  db.exec('DROP TRIGGER fixture_stop_summary');
  await first.lab.close(true);
  const second = await fixture(home);
  t.after(() => second.lab.close());
  const a = await second.next(second.a);
  const [summary] = second.receipts(s);
  assert.ok(summary);
  assert.deepEqual(second.addressed(second.a), [summary.id]);
  a.finish('NO_REPLY');
  assert.deepEqual(second.addressed(second.a), []);
  await second.lab.close(true);
  const third = await fixture(home);
  t.after(() => third.lab.close());
  await turnOfLoop();
  assert.deepEqual(third.receipts(s).map(({ id }) => id), [summary.id]);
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
  assert.deepEqual(second.receipts(source), []);
  resumed.finish('resumed successfully');
  await second.next(second.a);
  assert.match(second.wakeups()[0]!.input.text, /BEN：已回复/);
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
  assert.equal(f.runtime.get('store').db.prepare('SELECT COUNT(*) AS count FROM a2a_waits').get()?.count, 0);
  const s = await f.post('restricted source', [f.b.id, f.connector], head.id);
  assert.deepEqual(s.visibility, [f.a.id, f.b.id, f.connector]);
  const b = await f.next(f.b);
  b.finish('restricted answer');
  await f.next(f.a);
  const [summary] = f.receipts(head);
  assert.ok(summary);
  assert.equal(summary.replyTo, s.id);
  assert.match(f.wakeups()[0]!.input.text, /BEN：已回复/);
  assert.doesNotMatch(summary.content, /BEN|Connector/);
  assert.ok(!summary.content.includes('Connector'));
  assert.deepEqual(f.lab.messages.forMember(f.b.id).get(summary.id)?.visibility, s.visibility);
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
  const visible = a.input.text.split('\n').find((line) => line.includes('BEN：已回复'))!;
  assert.ok(visible);
  assert.ok(!f.receipts(source)[0]!.content.includes(direct.id));
  assert.ok(visible.includes(direct.id));
  assert.ok(!visible.includes(unrelated.id));
  a.finish('NO_REPLY');

  const before = f.lab.messages.lastSeq(f.topic.id);
  assert.throws(() => f.lab.a2a.send({ topicId: f.topic.id, from: from(f.a), content: 'restricted to B',
    visibility: [f.b.id], targets: [f.b.id], gather: true }), /发起人须能查看交单/);
  assert.equal(f.lab.messages.lastSeq(f.topic.id), before);
  const publicSource = await f.post('public source with a restricted result', [f.b.id]);
  assert.ok(f.lab.messages.forMember(owner.id).get(publicSource.id));
  const next = await f.next(f.b, 2);
  const restricted = f.lab.messages.publish({ topicId: f.topic.id, from: from(f.b), content: 'only A can read this result',
    visibility: [f.a.id, f.b.id], replyTo: publicSource.id, read: [publicSource.id] });
  next.finish('NO_REPLY');
  await f.next(f.a, 2);
  const [summary] = f.receipts(publicSource, owner.id);
  assert.match(f.wakeups()[1]!.input.text, /BEN：已回复/);
  assert.ok(!f.wakeups()[1]!.input.text.includes(restricted.id));
  assert.ok(!summary!.content.includes(restricted.id));
  assert.equal(f.lab.messages.forMember(owner.id).get(restricted.id), undefined);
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
  assert.equal(f.receipts(s).length, 0);
  f.lab.members.save({ id: f.b.id, enabled: false });
  await f.next(f.a);
  assert.match(f.wakeups().at(-1)!.input.text, /BEN：不可用\n- CY：静默/);
});

test('source deletion releases held work while ordinary failed posts keep the existing callback', async (t) => {
  const f = await fixture();
  t.after(() => f.lab.close());
  const head = f.send('floor');
  const s = await f.post('will be deleted', [f.b.id], head.id);
  const b = await f.next(f.b);
  const work = f.send('held work', { from: from(f.b), replyTo: s.id, targets: [f.a.id] });
  assert.ok(!f.addressed(f.a).includes(work.id));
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
  assert.deepEqual(f.receipts(head), []);
});

test('moving a gather changes the summary location while exact claims survive a different failure', async (t) => {
  const f = await fixture();
  t.after(() => f.lab.close());
  const old = f.send('previous head');
  const destination = f.send('new head');
  const first = f.send('default work', { replyTo: old.id, targets: [f.b.id] });
  const b = await f.next(f.b);
  const source = await f.post('move this request', [f.b.id, f.c.id], old.id);
  const c = await f.next(f.c);
  await until(() => !!f.turns(f.b)[0]?.trace?.delivered.includes(source.id), 'source delivered');
  f.lab.messages.move(source.id, destination.id, owner.id);
  const claim = f.send('exact answer after moving', { from: from(f.b), replyTo: source.id, targets: [f.a.id] });
  assert.equal(claim.thread, destination.id);
  b.finish(undefined, 'failed');
  await turnOfLoop();
  assert.equal(f.wakeups().length, 0);
  assert.deepEqual(f.addressed(f.b), [first.id]);
  assert.deepEqual(f.addressed(f.a), []);
  c.finish('NO_REPLY');
  const a = await f.next(f.a);
  assert.equal(f.receipts(old).length, 0);
  const [summary] = f.receipts(destination);
  assert.match(a.input.text, /BEN：已回复/);
  assert.ok(a.input.text.includes(claim.id));
  assert.equal(summary!.replyTo, source.id);
  assert.deepEqual(f.turns(f.a)[0]!.trace?.delivered, [summary!.id]);
  assert.deepEqual(f.addressed(f.a), [summary!.id]);
  a.finish('NO_REPLY');
});

test('an unsolicited mention wakes the author immediately while an unanswered cross-floor gather waits', async (t) => {
  const f = await fixture();
  t.after(() => f.lab.close());
  const first = f.send('default work', { targets: [f.b.id] });
  const b = await f.next(f.b);
  const head = f.send('other floor');
  const source = await f.post('other task', [f.b.id], head.id);
  await until(() => !!f.turns(f.b)[0]?.trace?.delivered.includes(source.id), 'other task appended');
  const proactive = await f.call(f.b, 'post_message', { content: 'a separate question', targets: [f.a.id] });
  assert.equal(proactive.error, undefined);
  const early = await f.next(f.a);
  assert.match(early.input.text, /a separate question/);
  early.finish('NO_REPLY');
  b.finish('first task only');
  const later = await f.next(f.b, 2);
  assert.deepEqual(f.turns(f.b).find(({ id }) => id === b.input.turnId)?.trace?.read, [first.id]);
  assert.equal(f.receipts(head).length, 0);
  assert.equal(f.lab.a2a.live(f.topic.id).find(({ memberId }) => memberId === f.b.id)?.replyTo, source.id);
  later.finish('@ann task complete');
  const a = await f.next(f.a, 2);
  assert.deepEqual(f.turns(f.a)[0]!.trace?.delivered, [f.receipts(head)[0]!.id]);
  a.finish('NO_REPLY');
  assert.deepEqual(f.addressed(f.a), []);
});

test('a failure carrying an appended gathered source settles the gather, and its retry answers as ordinary work', async (t) => {
  const f = await fixture();
  t.after(() => f.lab.close());
  const first = f.send('trigger', { targets: [f.b.id] });
  const b = await f.next(f.b);
  const s = await f.post('gather on another floor', [f.b.id], f.send('second head').id);
  await until(() => !!f.turns(f.b)[0]?.trace?.delivered.includes(s.id), 'source appended');
  b.finish(undefined, 'failed');
  const failed = f.turns(f.b)[0]!;
  const callback = f.lab.messages.get(failed.replyId)!;
  assert.equal(callback.replyTo, first.id);
  const a = await f.next(f.a);
  assert.match(a.input.text, /BEN：异常中止/);
  assert.equal(f.receipts(s).length, 1);
  a.finish('NO_REPLY');
  f.lab.a2a.retry(f.topic.id, failed.replyId, failed.id);
  const retry = await f.next(f.b, 2);
  f.send('exact result', { from: from(f.b), replyTo: s.id, targets: [f.a.id] });
  retry.finish('first task done');
  const again = await f.next(f.a, 2);
  assert.match(again.input.text, /exact result/);
  assert.equal(f.receipts(s).length, 1);
  again.finish('NO_REPLY');
});

test('reopening an ordinary reply withdraws an in-flight failure callback even without a gather', async (t) => {
  const f = await fixture();
  t.after(() => f.lab.close());
  f.send('ordinary request', { from: from(f.a), targets: [f.b.id] });
  (await f.next(f.b)).finish(undefined, 'failed');
  const stale = f.turns(f.b)[0]!;
  const author = await f.next(f.a);
  assert.deepEqual(f.addressed(f.a), [stale.replyId]);
  assert.deepEqual(f.turns(f.a)[0]!.trace?.delivered, [stale.replyId]);
  f.lab.a2a.retry(f.topic.id, stale.replyId, stale.id);
  const retry = await f.next(f.b, 2);
  assert.deepEqual(f.addressed(f.a), []);
  retry.finish('fixed without calling the author');
  author.finish('NO_REPLY');
  await turnOfLoop();
  assert.deepEqual(f.addressed(f.a), []);
  assert.equal(f.wakeups().length, 1);
});

test('an explicit deferral keeps the group pending even if the other task fails', async (t) => {
  const f = await fixture();
  t.after(() => f.lab.close());
  const first = f.send('default task', { targets: [f.b.id] });
  const b = await f.next(f.b);
  const head = f.send('other floor');
  const source = await f.post('do this later', [f.b.id], head.id);
  await until(() => !!f.turns(f.b)[0]?.trace?.delivered.includes(source.id), 'source appended');
  f.lab.a2a.defer(f.topic.id, f.b.id, [source.id]);
  b.finish(undefined, 'failed');
  const later = await f.next(f.b, 2);
  assert.deepEqual(f.turns(f.b)[0]!.trace?.delivered, [source.id]);
  assert.equal(f.receipts(head).length, 0);
  assert.equal(f.wakeups().length, 0);
  later.finish('@ann finished separately');
  const a = await f.next(f.a);
  assert.match(f.wakeups().at(-1)!.input.text, /BEN：已回复/);
  assert.deepEqual(f.addressed(f.b), [first.id]);
  a.finish('NO_REPLY');
});

test('delegate -> gather -> final summary without @lang addresses the owner while keeping peer replies out of owner inbox', async (t) => {
  const f = await fixture();
  t.after(() => f.lab.close());
  // Owner asks Ann (opening the floor with Ann in head.to).
  const head = f.send('owner asks Ann to investigate', { targets: [f.a.id] });
  const aFirst = await f.next(f.a, 1);
  // Ann delegates to Ben via gather:true in the owner's floor and finishes quietly.
  const dispatch = await f.post('please check sub-task', [f.b.id], head.id, f.a);
  assert.deepEqual(dispatch.to, [f.b.id], 'delegation to Ben does not auto-address owner');
  aFirst.finish('NO_REPLY');
  // Ben replies in the same floor without calling anyone: Ben is not in head.to, so owner inbox stays clear.
  const bTurn = await f.next(f.b, 1);
  bTurn.finish('sub-task result from Ben');
  // Gather summary wakes Ann in the owner's floor; Ann posts the final summary without writing @lang.
  const aSecond = await f.next(f.a, 2);
  assert.deepEqual(f.lab.inbox('owner'), [], 'neither Ann delegation nor Ben sub-reply enters owner inbox');
  aSecond.finish('最终汇总结论：已核查完毕');
  await until(() => f.lab.a2a.live(f.topic.id).length === 0, 'Ann final summary to settle');
  const summaryReply = f.lab.messages.get(f.turns(f.a)[0]!.replyId)!;
  assert.deepEqual(summaryReply.to, ['owner'], 'final summary by the floor assignee auto-addresses the owner');
  const inbox = f.lab.inbox('owner');
  assert.equal(inbox.length, 1);
  assert.equal(inbox[0]!.messageId, summaryReply.id);
  assert.equal(inbox[0]!.mentioned, false);
});
