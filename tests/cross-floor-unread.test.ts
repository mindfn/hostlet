import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate as nextTick } from 'node:timers/promises';
import type { Adapter, InstanceEvent, Message, TurnInput } from '../src/core/types.ts';
import type { Plugin } from '../src/runtime/runtime.ts';
import { pauseTurnInput, testDirectory, testHost, until, writePluginSettings } from './helpers.ts';

const owner = { kind: 'member', id: 'owner' } as const;
const system = { kind: 'system', id: 'fixture' } as const;
const block = (text: string) => text.split('\n\n').find((part) => part.startsWith('[同主题其他楼')) ?? '';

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
  const cutoff = (turnId: string) => (runtime.get('store').db.prepare("SELECT json_extract(trace, '$.cutoff') AS cutoff FROM a2a_turns WHERE id = ?")
    .get(turnId) as { cutoff: number | null }).cutoff;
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
  assert.equal(f.cutoff(first.turnId), null);
  first.finish();
  assert.equal(f.cutoff(first.turnId), 103);
  const trigger = f.say('regular turn after the append', current);
  const second = await f.next(2);
  assert.match(block(second.text), /新增动态/);
  assert.ok(block(second.text).includes(`1 条可见 · #105 · topic_read(thread="${other.id}", after=104)`));
  assert.ok(!second.text.includes(activity.content));
  const live = f.lab.a2a.live(f.topic.id)[0]!;
  assert.equal(live.thread, current.id);
  assert.deepEqual(live.read, [trigger.id]);
  assert.deepEqual(f.lab.a2a.pending({ topicId: f.topic.id, memberId: f.member.id }), []);
  second.finish();
  assert.equal(f.cutoff(second.turnId), trigger.seq);
});

test('the next different-floor batch freezes the upper bound before later public activity', async (t) => {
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
  assert.deepEqual(f.lab.a2a.pending({ topicId: f.topic.id, memberId: f.member.id }).map(({ messageId }) => messageId), [next.id]);
  turn.finish();
  assert.equal(f.cutoff(turn.turnId), next.seq! - 1);
  const following = await f.next(2);
  assert.ok(block(following.text).includes(`#${later.seq} · topic_read(thread="${background.id}", after=${later.seq! - 1})`));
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
  assert.match(block(first.text), /近期动态/);
  first.finish();
  assert.equal(f.cutoff(first.turnId), base.seq);

  const activity = f.send('since the waterline', { replyTo: other.id });
  f.say('ordinary turn will fail', current);
  const failed = await f.next(2);
  assert.ok(block(failed.text).includes(`after=${activity.seq! - 1}`));
  failed.finish('failed');
  const previous = f.turns()[0]!;
  assert.equal(f.cutoff(failed.turnId), null);
  assert.equal(f.lab.a2a.retry(f.topic.id, previous.replyId, previous.id).mode, 'continue');
  const retry = await f.next(3);
  assert.equal(block(retry.text), '');
  retry.finish();
  assert.equal(f.cutoff(retry.turnId), null);

  f.say('ordinary turn will be canceled', current);
  const canceled = await f.next(4);
  assert.ok(block(canceled.text).includes(`after=${activity.seq! - 1}`));
  canceled.finish('canceled');
  assert.equal(f.cutoff(canceled.turnId), null);
  assert.equal(f.cutoff(first.turnId), base.seq);
  await f.lab.close(true);
  const restarted = await fixture(f.lab.home);
  t.after(() => restarted.lab.close());
  const wake = restarted.say('wake after restart', current);
  const resumed = await restarted.next(1);
  const directory = block(resumed.text);
  assert.match(directory, /新增动态/);
  assert.ok(directory.includes(`1 条可见 · #${activity.seq} · topic_read(thread="${other.id}", after=${activity.seq! - 1})`));
  assert.ok(!directory.includes(`after=${alreadySeen.seq! - 1}`));
  resumed.finish();
  assert.equal(restarted.cutoff(resumed.turnId), wake.seq);
  restarted.say('nothing changed outside this floor', current);
  const unchanged = await restarted.next(2);
  assert.equal(block(unchanged.text), '');
  unchanged.finish();
});

test('only public floors enter the three-row directory, including conversation reminders', async (t) => {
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
  f.send('private reply in a public floor', { thread: middle.id, visibility: [owner.id] });
  const main = f.send('ordinary activity on the main line');
  const recentActivity = f.send('recent visible reply', { replyTo: recent.id });
  const noise = f.lab.messages.publish({ topicId: f.topic.id, from: system, content: 'addressed operational noise', to: [owner.id], thread: middle.id });
  const response = await fetch(`${f.lab.host.url}/api/schedule/remind`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: f.topic.id, content: 'public reminder', fromThread: recent.id, targets: [owner.id] }),
  });
  assert.equal(response.status, 200);
  const reminder = f.lab.messages.forMember(f.member.id).page(f.topic.id).find((m) => m.content === 'public reminder')!;
  assert.equal(reminder.thread, null);
  const hidden = f.send('public message under an invisible head', { thread: secret.id });
  await nextTick();
  assert.equal(f.attempts.length, 1, 'cross-floor activity is not a wake-up');
  const wake = f.say('same floor wake-up', current);
  const second = await f.next(2);
  const directory = block(second.text);
  assert.equal(directory.split('\n').filter((line) => line.startsWith('- ')).length, 3);
  assert.ok(directory.includes(`主线 · ${f.lab.members.owner().name}、定时提醒 · 2 条可见 · #${main.seq}–#${reminder.seq} · topic_read(after=${main.seq! - 1})`));
  assert.ok(directory.includes(`#${recent.seq} (${recent.id}) · ${f.lab.members.owner().name} · 1 条可见 · #${recentActivity.seq}`));
  assert.ok(directory.includes(`1 条可见 · #${middleActivity.seq} · topic_read(thread="${middle.id}", after=${middleActivity.seq! - 1})`));
  assert.ok(directory.includes(`另有 1 处活动省略，最早 #${earliest.seq}。全题可用 topic_read(after=${earliest.seq! - 1}) 回查。`));
  assert.ok(!directory.includes(secret.id));
  assert.ok(!directory.includes(`#${hidden.seq}`));
  assert.ok(!directory.includes(`#${noise.seq}`));
  assert.ok(!directory.includes(oldest.id));
  assert.deepEqual(f.lab.a2a.live(f.topic.id)[0]?.read, [wake.id]);
  second.finish();
});

test('disabling the directory leaves the single-message prompt and its stored cutoff alone', async (t) => {
  const home = testDirectory('cross-floor-off-');
  writePluginSettings(home, 'prompt', { crossFloorLimit: 0 });
  const f = await fixture(home);
  t.after(() => f.lab.close());
  const other = f.send('other floor');
  f.say('start session');
  const first = await f.next(1);
  first.finish();
  f.send('elsewhere while disabled', { replyTo: other.id });
  f.say('just this sentence');
  const second = await f.next(2);
  assert.equal(second.text, 'just this sentence');
  second.finish();
  assert.equal(f.cutoff(first.turnId), null);
  assert.equal(f.cutoff(second.turnId), null);
});
