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

test('only public anchors count toward the configured tail, including conversation reminders', async (t) => {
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
  f.lab.config.set('settings', 'a2a.recent', 4);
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
  assert.equal(directory.split('\n').filter((line) => line.startsWith('↳')).length, 4);
  for (const m of [middleActivity, main, recentActivity, reminder]) assert.ok(directory.includes(`${m.id} · #${m.seq}`), directory);
  assert.ok(directory.includes('定时提醒') && directory.includes('public reminder'));
  assert.ok(directory.includes(`另有 1 条旁观消息省略，序号 ${earliest.seq}–${earliest.seq}，用 topic_read(after=${earliest.seq! - 1})`));
  assert.ok(!directory.includes(secret.id));
  assert.ok(!directory.includes(`#${hidden.seq}`));
  assert.ok(!directory.includes(`#${noise.seq}`));
  assert.ok(!directory.includes(oldest.id));
  assert.deepEqual(f.lab.a2a.live(f.topic.id)[0]?.read, [wake.id]);
  second.finish();
});

test('zero anchors still reports an omission and confirms only the completed scan', async (t) => {
  const home = testDirectory('cross-floor-off-');
  const f = await fixture(home);
  f.lab.config.set('settings', 'a2a.recent', 0);
  t.after(() => f.lab.close());
  const other = f.send('other floor');
  f.say('start session');
  const first = await f.next(1);
  first.finish();
  f.send('elsewhere while disabled', { replyTo: other.id });
  f.say('just this sentence');
  const second = await f.next(2);
  assert.match(second.text, /just this sentence/);
  assert.doesNotMatch(second.text, /elsewhere while disabled|↳/);
  assert.match(second.text, /另有 1 条旁观消息省略/);
  assert.equal(f.cutoff(), 2);
  second.finish();
  assert.equal(f.cutoff(), 4);
});

test('the default public tail has six 60-code-point anchors and exactly counts omissions across directed gaps', async (t) => {
  const f = await fixture();
  t.after(() => f.lab.close());
  f.lab.a2a.hold(true);
  const oldest = f.send('omit one');
  const body = '🧭'.repeat(121) + ' full instruction';
  const first = f.say(body);
  const lastOmitted = f.send('omit two');
  const anchors = Array.from({ length: 6 }, (_, i) => f.send(String(i) + '🙂'.repeat(80)));
  f.lab.a2a.hold(false);
  const attempt = await f.next(1);
  assert.ok(attempt.text.includes(body));
  const bg = block(attempt.text);
  assert.ok(bg.includes(`另有 2 条旁观消息省略，序号 ${oldest.seq}–${lastOmitted.seq}，用 topic_read(after=0)`), bg);
  assert.ok(!bg.includes(first.id) && !bg.includes('omit'));
  const lines = bg.split('\n').filter((line) => line.startsWith('↳'));
  assert.equal(lines.length, 6);
  for (const [index, m] of anchors.entries()) {
    const line = lines[index]!;
    assert.ok(line.includes(`${m.id} · #${m.seq}`));
    const excerpt = line.slice(line.lastIndexOf(') ') + 2);
    assert.equal([...excerpt].length, 60);
    assert.equal(excerpt, String(index) + '🙂'.repeat(58) + '…');
  }
  assert.doesNotMatch(attempt.text, /defer_message|同主题其他楼|处理中：/);
  attempt.finish();
  f.lab.config.set('settings', 'a2a.recent', 10);
  for (let i = 0; i < 11; i++) f.send(`new background ${i}`);
  f.say('second ordinary batch');
  const second = await f.next(2);
  assert.equal(block(second.text).match(/^↳/gm)?.length, 10);
  assert.match(block(second.text), /另有 1 条旁观消息省略/);
  second.finish();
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
