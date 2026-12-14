import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate as nextTick } from 'node:timers/promises';
import type { Adapter, InstanceEvent, Message, TurnInput } from '../src/core/types.ts';
import type { Plugin } from '../src/runtime/runtime.ts';
import { pauseTurnInput, testDirectory, testHost, until } from './helpers.ts';

const owner = { kind: 'member', id: 'owner' } as const;
const system = { kind: 'system', id: 'fixture' } as const;
const block = (text: string) => text.split('\n\n').find((part) => part.startsWith('[旁观背景')) ?? '';

type Attempt = TurnInput & { finish(outcome?: Extract<InstanceEvent, { type: 'turn_end' }>['outcome']): void };

async function fixture(home = testDirectory('cross-floor-')) {
  const attempts: Attempt[] = [];
  const appended: TurnInput[] = [];
  const adapter: Adapter = {
    title: 'Cross-floor test client', append: true,
    applies: { prompt: 'restart', tools: 'restart', model: 'restart', options: 'restart' },
    open(ctx) {
      return {
        async start(input) { return input.sessionId ?? 'cross-floor-session'; },
        send(input) {
          attempts.push({ ...input, finish(outcome = 'completed') {
            if (outcome === 'completed') ctx.emit({ type: 'text', turn: input.turnId, delta: 'NO_REPLY' });
            ctx.emit({ type: 'turn_end', turn: input.turnId, outcome, ...(outcome === 'failed' ? { error: 'fixture failure' } : {}) });
          } });
        },
        async append(input) { appended.push(input); },
        async interrupt() {},
        answer() {},
        async stop() {},
      };
    },
  };
  const plugin: Plugin = {
    name: 'cross-floor-fixture', needs: ['instances'],
    start(ctx) { ctx.effect(ctx.get('instances').registerAdapter('cross-floor-fixture', adapter)); },
  };
  const lab = await testHost(home, [plugin]);
  const { runtime } = lab.host;
  const topic = lab.topics.list().find(({ title }) => title === 'Cross-floor test') ?? lab.topics.create({ title: 'Cross-floor test' });
  const member = lab.members.resolve('ann') ?? lab.members.save({ name: 'Ann', handle: 'ann', adapter: 'cross-floor-fixture' });
  const send = (content: string, opts: Partial<Parameters<typeof lab.a2a.send>[0]> = {}) =>
    lab.a2a.send({ from: owner, content, topicId: topic.id, targets: [], ...opts }).message;
  const say = (content: string, thread?: Message) => send(content, { targets: [member.id], ...(thread ? { replyTo: thread.id } : {}) });
  const pad = (seq: number) => {
    while (lab.messages.lastSeq(topic.id) < seq) lab.messages.publish({ topicId: topic.id, from: system, content: '', visibility: 'shadow' });
  };
  const next = async (number: number) => {
    await until(() => attempts.length >= number, `turn ${number} to reach the client`);
    return attempts[number - 1]!;
  };
  const cutoff = () => (runtime.get('store').db.prepare('SELECT seq FROM a2a_cursors WHERE topic_id = ? AND member_id = ?')
    .get(topic.id, member.id) as { seq: number } | undefined)?.seq;
  const turns = () => lab.a2a.turns(topic.id, { memberId: member.id });
  return { lab, topic, member, send, say, pad, next, cutoff, turns, appended, attempts };
}

test('an append through #110 cannot advance the ordinary scan past other-floor #105', async (t) => {
  const f = await fixture();
  t.after(() => f.lab.close());
  const current = f.send('current floor');
  const other = f.send('other floor');
  f.pad(102);
  const start = f.say('start on the current floor', current);
  assert.equal(start.seq, 103);
  const first = await f.next(1);
  f.pad(104);
  const activity = f.send('other-floor evidence', { replyTo: other.id });
  assert.equal(activity.seq, 105);
  f.pad(109);
  const tail = f.say('appended to the current floor', current);
  assert.equal(tail.seq, 110);
  await until(() => f.lab.a2a.live(f.topic.id)[0]?.read.includes(tail.id) === true, 'append to be accounted for');
  assert.equal(f.appended.length, 1);
  assert.equal(block(f.appended[0]!.text), '');
  assert.equal(f.cutoff(), undefined);
  first.finish();
  assert.equal(f.cutoff(), 103);
  const trigger = f.say('regular turn after the append', current);
  const second = await f.next(2);
  assert.ok(block(second.text).includes(`#105 · ${other.id}`));
  assert.ok(block(second.text).includes(activity.content));
  const live = f.lab.a2a.live(f.topic.id)[0]!;
  assert.equal(live.thread, current.id);
  assert.deepEqual(live.read, [trigger.id]);
  assert.deepEqual(f.lab.a2a.pending({ topicId: f.topic.id, memberId: f.member.id }).map(({ messageId }) => messageId), [trigger.id]);
  second.finish();
  assert.equal(f.cutoff(), trigger.seq);
});

test('one mixed batch freezes the upper bound before later public activity', async (t) => {
  const f = await fixture();
  t.after(() => f.lab.close());
  const current = f.send('current floor');
  const other = f.send('other floor');
  const background = f.send('third floor');
  const release = pauseTurnInput(f.lab);
  t.after(release);
  f.lab.a2a.hold(true);
  const first = f.say('first addressed message', current);
  const next = f.say('next addressed floor', other);
  f.lab.a2a.hold(false);
  await until(() => f.lab.a2a.live(f.topic.id).length > 0, 'first turn opened');
  const later = f.send('published during preparation', { replyTo: background.id });
  release();
  const turn = await f.next(1);
  assert.ok(!block(turn.text).includes(`#${later.seq}`));
  assert.deepEqual(f.lab.a2a.live(f.topic.id)[0]?.read, [first.id]);
  assert.deepEqual(f.lab.a2a.pending({ topicId: f.topic.id, memberId: f.member.id }).map(({ messageId }) => messageId), [first.id, next.id]);
  assert.deepEqual(f.lab.a2a.live(f.topic.id)[0]!.delivered, [first.id, next.id]);
  turn.finish();
  assert.equal(f.cutoff(), next.seq);
  const following = await f.next(2);
  assert.ok(block(following.text).includes(`#${later.seq} · ${background.id}`));
  assert.equal(f.lab.a2a.live(f.topic.id)[0]?.thread, other.id);
  following.finish();
});

test('only an ordinary success confirms the scan, and launch reuses it across restart', async (t) => {
  const f = await fixture();
  t.after(() => f.lab.close());
  const current = f.send('current floor');
  const other = f.send('other floor');
  const alreadySeen = f.send('before confirmed waterline', { replyTo: other.id });
  const base = f.say('establish waterline', current);
  const first = await f.next(1);
  assert.ok(block(first.text).includes(alreadySeen.id));
  first.finish();
  assert.equal(f.cutoff(), base.seq);

  const activity = f.send('since the waterline', { replyTo: other.id });
  f.say('ordinary turn will fail', current);
  const failed = await f.next(2);
  assert.ok(block(failed.text).includes(activity.id));
  failed.finish('failed');
  const previous = f.turns()[0]!;
  assert.equal(f.cutoff(), base.seq);
  assert.equal(f.lab.a2a.retry(f.topic.id, previous.replyId, previous.id).mode, 'continue');
  const retry = await f.next(3);
  assert.equal(block(retry.text), '');
  retry.finish();
  assert.equal(f.cutoff(), base.seq);

  f.say('ordinary turn will be canceled', current);
  const canceled = await f.next(4);
  assert.ok(block(canceled.text).includes(activity.id));
  canceled.finish('canceled');
  assert.equal(f.cutoff(), base.seq);
  assert.equal(f.cutoff(), base.seq);
  await f.lab.close(true);
  const restarted = await fixture(f.lab.home);
  t.after(() => restarted.lab.close());
  const wake = restarted.say('wake after restart', current);
  const resumed = await restarted.next(1);
  const directory = block(resumed.text);
  assert.ok(directory.includes(`#${activity.seq} · ${other.id}`));
  assert.ok(!directory.includes(alreadySeen.id));
  assert.deepEqual(restarted.turns()[0]!.trace?.delivered, [wake.id], 'canceled inputs await manual retry across restarts');
  resumed.finish();
  assert.equal(restarted.cutoff(), wake.seq);
  restarted.say('nothing changed outside this floor', current);
  const unchanged = await restarted.next(2);
  assert.equal(block(unchanged.text), '');
  unchanged.finish();
});

test('the visible tail includes the trigger, public replies and conversation reminders', async (t) => {
  const f = await fixture();
  t.after(() => f.lab.close());
  const current = f.send('current floor');
  const oldest = f.send('oldest floor');
  const middle = f.send('middle floor');
  const recent = f.send('recent floor');
  const secret = f.send('private floor head', { visibility: [owner.id] });
  f.say('establish waterline', current);
  const first = await f.next(1);
  first.finish();
  const earliest = f.send('omitted entry', { replyTo: oldest.id });
  const middleActivity = f.send('one visible message', { replyTo: middle.id });
  f.send('private reply in a public floor', { replyTo: middle.id, visibility: [owner.id] });
  const main = f.send('ordinary activity on the main line');
  const recentActivity = f.send('recent visible reply', { replyTo: recent.id });
  const noise = f.lab.messages.publish({ topicId: f.topic.id, from: system, content: 'addressed operational noise', to: [owner.id], replyTo: middle.id });
  const response = await fetch(`${f.lab.host.url}/api/schedule/remind`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: f.topic.id, content: 'public reminder', fromThread: recent.id, targets: [owner.id] }),
  });
  assert.equal(response.status, 200);
  const reminder = f.lab.messages.forMember(f.member.id).page(f.topic.id).find((m) => m.content === 'public reminder')!;
  assert.equal(reminder.thread, null);
  const hidden = f.send('public message under an invisible head', { replyTo: secret.id });
  await nextTick();
  assert.equal(f.attempts.length, 1, 'cross-floor activity is not a wake-up');
  const wake = f.say('same floor wake-up', current);
  const second = await f.next(2);
  const directory = block(second.text);
  assert.equal(directory.split('\n').filter((line) => line.trimStart().startsWith('↳')).length, 5);
  for (const m of [earliest, middleActivity, main, recentActivity, reminder]) assert.ok(directory.includes(`${m.id} · #${m.seq}`), directory);
  assert.ok(directory.includes('定时提醒') && directory.includes('public reminder'));
  assert.match(second.text, /未展开 0 条。$/);
  assert.ok(!directory.includes(secret.id));
  assert.ok(!directory.includes(`#${hidden.seq}`));
  assert.ok(!directory.includes(`#${noise.seq}`));
  assert.ok(directory.includes(oldest.id));
  assert.deepEqual(f.lab.a2a.live(f.topic.id)[0]?.read, [wake.id]);
  second.finish();
});

test('a minimal budget still reports an omission and confirms only the completed scan', async (t) => {
  const home = testDirectory('cross-floor-off-');
  const f = await fixture(home);
  f.lab.config.set('settings', 'a2a.inputBudget', 1);
  t.after(() => f.lab.close());
  const other = f.send('other floor');
  const start = f.say('start session');
  const first = await f.next(1);
  first.finish();
  f.send('elsewhere while disabled', { replyTo: other.id });
  const wake = f.say('just this sentence');
  const second = await f.next(2);
  assert.match(second.text, /just this sentence/);
  assert.doesNotMatch(second.text, /elsewhere while disabled|↳/);
  assert.match(second.text, /共 1 条未读没有展开/);
  assert.equal(f.cutoff(), start.seq);
  second.finish();
  assert.equal(f.cutoff(), wake.seq);
});

test('public excerpts respect the shared budget and count Unicode code points', async (t) => {
  const f = await fixture();
  t.after(() => f.lab.close());
  f.lab.config.set('settings', 'a2a.inputBudget', 800);
  f.lab.a2a.hold(true);
  const body = '🧭'.repeat(121) + ' full instruction';
  f.say(body);
  const anchors = Array.from({ length: 18 }, (_, i) => f.send(i.toString().padStart(2,'0') + '🙂'.repeat(80)));
  f.lab.a2a.hold(false);
  const attempt = await f.next(1);
  assert.ok(attempt.text.includes(body));
  const lines = block(attempt.text).split('\n').filter((line) => line.startsWith('↳'));
  assert.ok(lines.length >= 2 && lines.length < anchors.length);
  for (const [index, line] of lines.entries()) {
    assert.ok(line.includes(anchors.at(-1 - index)!.id));
    const excerpt = line.slice(line.lastIndexOf(') ') + 2);
    assert.equal([...excerpt].length, 60);
    assert.ok(excerpt.endsWith('🙂'.repeat(57) + '…'));
  }
  assert.ok(attempt.text.includes('共 ' + (anchors.length - lines.length) + ' 条未读没有展开'));
  assert.ok(attempt.text.endsWith('topic_read(after=1)'));
  attempt.finish();
});

test('running peers are current, on-topic and visible to the whole receiving audience', async (t) => {
  const f = await fixture();
  t.after(() => f.lab.close());
  const peer = (name: string) => f.lab.members.save({ name, handle: name.toLowerCase(), adapter: 'cross-floor-fixture' });
  const ben = peer('Ben'), cy = peer('Cy');
  const visible = f.send('public work', { targets: [ben.id] });
  const working = await f.next(1);
  const hidden = f.send('limited work', { targets: [cy.id], visibility: [cy.id, f.member.id] });
  const privateTurn = await f.next(2);
  f.say('public turn');
  const publicTurn = await f.next(3);
  const state = publicTurn.text.split('\n').filter((line) => line.startsWith('处理中：'));
  assert.deepEqual(state, [`处理中：Ben 回复 ${visible.id}`]);
  assert.ok(!publicTurn.text.includes(hidden.id) && !publicTurn.text.includes(hidden.content));
  working.finish();
  publicTurn.finish();
  f.say('check again');
  const next = await f.next(4);
  assert.doesNotMatch(next.text, /处理中：/);
  next.finish();
  privateTurn.finish();
});

test('a fifty-message tail traces deep replies back to two different requests including a forwarded floor', async (t) => {
  const f = await fixture();
  t.after(() => f.lab.close());
  const other = f.lab.topics.create({ title: 'Source' });
  f.lab.a2a.hold(true);
  const head = f.send('A_TOO_FAR');
  const why = f.send('A_REASON', { replyTo: head.id });
  const near = f.send('A_PARENT', { replyTo: why.id });
  const first = f.say('A_REQUEST', near);
  let latestA = first;
  for (let i = 1; i <= 21; i++) latestA = f.send('A_NODE_' + i + (i === 21 || i === 12 ? ' ' + '界'.repeat(100) + 'A_END_' + i : ''), { replyTo: latestA.id });
  const forwarded = f.lab.messages.publish({ topicId: f.topic.id, from: owner, content: 'B_FORWARD',
    parts: [{ type: 'reference', dir: 'in', title: other.title, address: 'chat-' + other.id }] });
  const second = f.say('B_REQUEST', forwarded);
  let latestB = second;
  for (let i = 1; i <= 21; i++) latestB = f.send('B_NODE_' + i, { replyTo: latestB.id });
  latestA = f.send('LATEST_A', { replyTo: latestA.id });
  latestB = f.send('LATEST_B', { replyTo: latestB.id });
  assert.equal(latestB.seq, 50);
  f.lab.a2a.hold(false);
  const input = await f.next(1);
  const [live] = f.lab.a2a.live(f.topic.id);
  assert.deepEqual(live!.delivered, [first.id, second.id]);
  assert.deepEqual(live!.read, [first.id]);
  assert.equal(live!.replyTo, first.id);
  assert.match(input.text, /B_FORWARD[\s\S]*B_REQUEST[\s\S]*LATEST_B[\s\S]*A_REASON[\s\S]*A_PARENT[\s\S]*A_REQUEST[\s\S]*LATEST_A/);
  assert.match(input.text, /A_END_21/, 'the two most recent descendants are supplied in full');
  assert.match(input.text, /A_NODE_12/, 'middle nodes retain short anchors');
  assert.doesNotMatch(input.text, /A_TOO_FAR|A_END_12/);
  for (const item of [first, second]) {
    assert.ok(input.text.includes('topic_read(thread=' + item.id + ')'));
    assert.ok(input.text.includes('replyTo=' + item.id));
  }
  assert.ok(!input.text.includes('replyTo=' + latestB.id), 'the reply entry names the addressed anchor, not the last descendant');
  input.finish();
  const next = await f.next(2);
  assert.deepEqual(f.lab.a2a.live(f.topic.id)[0]!.delivered, [second.id]);
  next.finish();
});

test('an oversized oldest request retains its full body, and hidden tasks wait through new activity', async (t) => {
  const f = await fixture();
  t.after(() => f.lab.close());
  f.lab.a2a.hold(true);
  const long = 'FIRST_REQUEST' + '🌊'.repeat(6100) + 'COMPLETE_END';
  const first = f.say(long);
  const missing = [f.say('QUEUED_TWO'), f.say('QUEUED_THREE')];
  f.send('old activity');
  f.send('recent activity');
  f.lab.a2a.hold(false);
  const one = await f.next(1);
  const live = () => f.lab.a2a.live(f.topic.id)[0]!;
  const pending = () => f.lab.a2a.pending({ topicId: f.topic.id, memberId: f.member.id }).map((m) => m.messageId);
  assert.deepEqual(live().delivered, [first.id]);
  assert.deepEqual(live().read, [first.id]);
  assert.match(one.text, /还有 2 条 @ 你、共 4 条未读没有展开。topic_read/);
  assert.ok(one.text.includes(long));
  assert.doesNotMatch(one.text, /QUEUED_TWO|QUEUED_THREE/);
  f.lab.a2a.hold(true);
  one.finish();
  await until(() => !f.lab.a2a.live(f.topic.id).length, 'first receipt committed');
  assert.deepEqual(pending(), missing.map((m) => m.id));
  f.lab.config.set('settings', 'a2a.inputBudget', 1);
  for (const [i, request] of missing.entries()) {
    f.send('new post ' + i);
    f.send('newer post ' + i);
    f.lab.a2a.hold(false);
    const input = await f.next(i + 2);
    assert.equal(live().replyTo, request.id);
    assert.deepEqual(live().delivered, [request.id]);
    assert.ok(input.text.includes(request.content));
    f.lab.a2a.hold(true);
    input.finish();
    await until(() => !f.lab.a2a.live(f.topic.id).length, 'next receipt committed');
    assert.deepEqual(pending(), missing.slice(i + 1).map((m) => m.id));
  }
});

test('requests consume the shared Unicode budget before paths or observers and newest requests fill the remaining room', async (t) => {
  const f = await fixture();
  t.after(() => f.lab.close());
  f.lab.config.set('settings', 'a2a.inputBudget', 780);
  f.lab.a2a.hold(true);
  const oldest = f.say('FIRST ' + '🌕'.repeat(250));
  const middle = f.say('MIDDLE ' + 'm'.repeat(250));
  const newest = f.say('LAST ' + '🌑'.repeat(250));
  f.send('Observer ' + 'x'.repeat(120));
  f.lab.a2a.hold(false);
  const one = await f.next(1);
  const live = () => f.lab.a2a.live(f.topic.id)[0]!;
  assert.deepEqual(live().delivered, [oldest.id, newest.id]);
  assert.deepEqual(live().read, [oldest.id, newest.id]);
  assert.ok(one.text.includes(oldest.content) && one.text.includes(newest.content));
  assert.doesNotMatch(one.text, /MIDDLE/);
  assert.match(one.text, /还有 1 条 @ 你、共 \d+ 条未读没有展开。topic_read/);
  one.finish();
  const two = await f.next(2);
  assert.deepEqual(live().delivered, [middle.id]);
  assert.ok(two.text.includes(middle.content));
  two.finish();
});

test('adding the first child of a main-line request must fit the floor lookup too', async (t) => {
  const f = await fixture();
  t.after(() => f.lab.close());
  f.lab.a2a.hold(true);
  const request = f.say('ROOT_REQUEST');
  const child = f.send('NEAR_CHILD', { replyTo: request.id });
  const price = f.lab.host.runtime.get('turnBlocks')(f.topic.id, f.member, request.visibility, 1);
  // Both message bodies fit, but the floor link that appears when grouping them does not.
  const budget = price(request, 'request') + price(child, 'related');
  f.lab.config.set('settings', 'a2a.inputBudget', budget);
  f.lab.a2a.hold(false);
  const input = await f.next(1);
  assert.ok(input.text.includes('replyTo=' + request.id));
  assert.doesNotMatch(input.text, /NEAR_CHILD/);
  assert.match(input.text, /还有 0 条 @ 你、共 1 条未读没有展开/);
  input.finish();
});
