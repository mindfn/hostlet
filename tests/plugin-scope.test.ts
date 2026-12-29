import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { object } from '../src/core/ops.ts';
import type { MemberAsks } from '../src/core/members.ts';
import type { Entry } from '../src/core/entry.ts';
import type { Ctx, Plugin, PluginScope } from '../src/runtime/runtime.ts';
import { testHost, until } from './helpers.ts';

const id = { type: 'string' } as const;

/** Stands for a plugin that keeps something, and for one that brings somebody from outside. */
function standing(scope?: PluginScope) {
  let ctx: Ctx | undefined;
  const plugin: Plugin = { name: 'trips', ...(scope && { scope }), start(started) { ctx = started; } };
  return { plugin, get entry() { return ctx!.get('entry'); }, get ctx() { return ctx!; } };
}

/** A topic with somebody from outside in it, about whom `refuse` is asked. */
async function visited() {
  const gate = standing('topic'), t = await testHost(undefined, [gate.plugin]);
  const topic = t.topics.create({ title: 'Shared' }), inside = t.topics.create({ title: 'Private' }), asked: MemberAsks[] = [];
  const say: { refuse?(asks: MemberAsks): string | undefined } = {};
  const guest = 'trips:mia';
  t.members.registerChannel(gate.ctx, {
    members: (id) => id === topic.id ? [{ id: guest, name: 'Mia', handle: 'mia', kind: 'external', canReceive: true }] : [],
    resolve: (id) => id === guest ? { id: guest, name: 'Mia', kind: 'external', canReceive: false } : undefined,
    async invoke() {},
    may(_id, asks) { asked.push(asks); return say.refuse?.(asks); },
  });
  const as = { member: t.members.actor(guest, topic.id)!, topicId: topic.id };
  const ask = <T = any>(name: string, args: object) => t.host.runtime.get('entry').invoke(name, args, as) as Promise<T>;
  return { t, gate, topic, inside, asked, say, as, ask };
}

test('whose an operation is comes from its plugin, and what is a topic’s has to say which topic', async (ctx) => {
  const kept = standing('topic'), t = await testHost(undefined, [kept.plugin]);
  ctx.after(() => t.close());
  const op = (name: string, more: object) => kept.entry.op({ name: `trips.${name}`, about: 'Test', http: ['GET', `/api/trips/${name}`], run: () => name, ...more } as Parameters<Entry['op']>[0]);
  op('list', { input: object({ topicId: id }), topic: 'topicId' });
  op('get', { input: object({ id }, ['id']), targets: () => [] });
  op('places', { scope: 'host' });
  assert.throws(() => op('all', {}), /names the topic/);
  const { ops } = t.host.runtime.get('entry').ops();
  const scopes = Object.fromEntries(ops.map(({ name, scope }) => [name, scope]));
  assert.deepEqual(['trips.list', 'trips.get', 'trips.places', 'plans.set', 'works.write', 'files.dirs', 'channel.send', 'channel.turns', 'notes.list'].map((name) => scopes[name]),
    ['topic', 'topic', 'host', 'topic', 'topic', 'host', 'topic', 'host', 'host']);
});

test('a list of what a plugin keeps tells that it changed, whether or not a page here shows it', async (ctx) => {
  const kept = standing('topic'), t = await testHost(undefined, [kept.plugin]);
  ctx.after(() => t.close());
  const topic = t.topics.create({ title: 'Trip' }), told: object[] = [];
  kept.ctx.on('push.changed', (event) => { if (event.plugin === 'trips') told.push(event); });
  const push = kept.ctx.get('push'), all = push.collection('trips', { list: () => [1], key: String }), days = push.scoped('trips.days', { list: () => [1] });
  all.sync();
  days.upsert(`topic=${topic.id}`, [1]);
  all.replace('sse_page');
  assert.deepEqual(told, [{ plugin: 'trips' }, { plugin: 'trips', topicId: topic.id }]);

  // Of a topic on another host, whoever answers for it knows the plugin and not what it calls its lists. Every page hears it.
  const heard: unknown[] = [], far = 'far:s1/topic/top_madeup';
  for (const name of ['trips', 'trips.days', 'plans']) t.watchPush(name, (change) => { if ((change as { op: string }).op === 'stale') heard.push([name, change]); });
  push.stale('trips', far);
  assert.deepEqual(heard, ['trips', 'trips.days'].map((name) => [name, { op: 'stale', topic: far }]));
});

test('what a member from outside may do is its plugin’s to say, every time and alone', async (ctx) => {
  const { t, gate, topic, inside, asked, say, as, ask } = await visited();
  ctx.after(() => t.close());
  const done: unknown[] = [];
  for (const [name, agent] of [['quiet', undefined], ['weighty', 'approve']] as const) {
    gate.entry.op({
      name: `trips.${name}`, about: 'Test', input: object({ topicId: id, from: id }), topic: 'topicId', ...(agent && { agent }), http: ['POST', `/api/trips/${name}`],
      targets: ({ from }) => from ? [from] : [], run: (args, { member }) => { done.push([name, args, member?.id]); return name; },
    });
  }
  assert.equal(await ask('trips.quiet', {}), 'quiet', 'the topic it is in is taken for granted');
  assert.equal(await ask('trips.weighty', { topicId: topic.id, from: inside.id }), 'weighty', 'nobody is asked to approve');
  assert.deepEqual(done, [['quiet', { topicId: topic.id }, as.member.id], ['weighty', { topicId: topic.id, from: inside.id }, as.member.id]]);
  assert.deepEqual(asked.map(({ op, topics }) => [op.name, topics]), [['trips.quiet', [topic.id]], ['trips.weighty', [topic.id, inside.id]]]);
  assert.equal(asked[0]!.op.plugin, 'trips');

  say.refuse = ({ topics }) => topics.every((one) => one === topic.id) ? undefined : 'Not outside this topic';
  await assert.rejects(ask('trips.weighty', { topicId: inside.id }), { status: 403, message: 'Not outside this topic' });
  assert.equal(done.length, 2);
  // Its plugin does not answer for it: it is held to what any member may.
  const plain = t.members.register(gate.ctx, { namespace: 'plain', name: 'Plain', handle: 'plain', topics: [topic.id] });
  await assert.rejects(t.host.runtime.get('entry').invoke('trips.quiet', {}, { member: t.members.get(plain.id)!, topicId: topic.id }), { status: 403 });
});

test('what somebody from outside leaves for later is asked about again when it is due', async (ctx) => {
  const { t, topic, say, as, ask } = await visited();
  ctx.after(() => t.close());
  t.a2a.hold(true);
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const every = { kind: 'every', minutes: 60 }, run = (task: { id: string }) => ask<{ open?: string }>('schedule.run', { id: task.id });
  const last = () => t.messages.page(topic.id).at(-1)!;

  const task = await ask('schedule.create', { when: every, op: 'schedule.remind', args: { id: topic.id, content: 'Tickets', targets: [ann.id] } });
  assert.equal(task.by, as.member.id);
  await run(task);
  assert.deepEqual([last().content.endsWith('约的提醒：\nTickets'), last().content.includes('Mia'), last().to], [true, true, [ann.id]]);
  await ask('schedule.remind', { content: 'For nobody in particular' });
  assert.deepEqual(last().to, [as.member.id]);

  const noted = await ask('schedule.create', { when: every, op: 'plans.note', args: { topic: topic.id, title: 'Pack', message: last().id }, notify: { targets: [ann.id] } });
  await run(noted);
  const plans = await ask<{ title: string; createdBy: string }[]>('plans.list', { topic: topic.id });
  assert.deepEqual(plans.map(({ title, createdBy }) => [title, createdBy]), [['Pack', as.member.id]]);

  const count = t.messages.page(topic.id).length;
  say.refuse = ({ op }) => op.name === 'schedule.remind' ? 'No more reminders' : undefined;
  for (const one of [task, noted]) await assert.rejects(run(one), /No more reminders/);
  await assert.rejects(ask('schedule.create', { when: every, op: 'plans.note', args: { topic: topic.id, title: 'Pack', message: last().id }, notify: {} }), /No more reminders/);
  assert.equal(t.messages.page(topic.id).length, count);

  // An event asks as well: when it is set, and when it comes up.
  const event = { topicId: topic.id, title: 'Departure', startDate: '2099-01-01' };
  await assert.rejects(ask('schedule.event_create', { ...event, remind: { beforeMinutes: 0 } }), /No more reminders/);
  say.refuse = undefined;
  const soon = await ask('schedule.event_create', { ...event, remind: { at: Date.now() + 300 } });
  say.refuse = () => 'No more reminders';
  const refused = () => (JSON.parse(readFileSync(t.host.home.path('data', 'schedule', 'events.json'), 'utf8')) as { id: string; remind: { error?: string } }[]).find((one) => one.id === soon.id)!.remind.error;
  await until(() => refused() !== undefined, 'the reminder to be refused');
  assert.match(refused()!, /No more reminders/);
  assert.equal(t.messages.page(topic.id).length, count);
});

test('somebody from outside sees and changes all of the schedule of the topic, and answers for what it has done', async (ctx) => {
  const { t, topic, inside, asked, as, ask } = await visited();
  ctx.after(() => t.close());
  const every = { kind: 'every', minutes: 60 }, owner = t.host.runtime.get('entry');
  const made = async (topicId: string) => owner.invoke('schedule.create', { when: every, op: 'topics.list', args: {}, topicId }) as Promise<{ id: string; by: string }>;
  const mine = await made(topic.id), hidden = await made(inside.id);
  assert.deepEqual((await ask<{ id: string }[]>('schedule.tasks', { topic: topic.id, scope: 'all' })).map((one) => one.id), [mine.id], 'nothing of another topic, however it is asked for');
  assert.equal((await ask<{ tasks: number }[]>('schedule.days', { topic: topic.id, from: '2026-01-01', to: '2026-01-02', scope: 'all' })).length, 2);

  assert.equal((await ask('schedule.update', { id: mine.id, enabled: false })).by, 'owner', 'when it is done is not what is done');
  assert.equal((await ask('schedule.tasks', { topic: topic.id })).length, 1, 'one that is off is seen too');
  assert.equal((await ask('schedule.update', { id: mine.id, enabled: true, op: 'plans.list', args: { topic: topic.id } })).by, as.member.id);

  asked.length = 0;
  await ask('schedule.remove', { id: mine.id });
  assert.deepEqual(asked.map(({ topics }) => topics), [[topic.id]]);
  await ask('schedule.remove', { id: hidden.id });
  assert.deepEqual(asked.at(-1)!.topics, [inside.id], 'its plugin is told that this is another topic');

  // A member of this host still has its own tasks alone.
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' }), left = await made(topic.id);
  const lent = { member: ann, topicId: topic.id };
  assert.deepEqual(await owner.invoke('schedule.tasks', {}, lent), []);
  await assert.rejects(owner.invoke('schedule.remove', { id: left.id }, lent), { status: 403 });
});

test('a change to a plan is about every topic it puts something in', async (ctx) => {
  const { t, topic, inside, asked, say, ask } = await visited();
  ctx.after(() => t.close());
  const { id: plan } = await ask<{ id: string }>('plans.note', { title: 'Book the hotel', message: t.messages.publish({ topicId: topic.id, from: { kind: 'member', id: 'owner' }, content: 'Hotel', to: [] }).id });
  const reach = async (name: string, args: object) => { asked.length = 0; await ask(name, { id: plan, ...args }).catch(() => {}); return asked.map(({ op, topics }) => [op.name, topics]); };
  say.refuse = () => 'Only looking';
  assert.deepEqual(await reach('plans.get', {}), [['plans.get', [topic.id]]]);
  assert.deepEqual(await reach('plans.set', { title: 'Book' }), [['plans.set', [topic.id]]]);
  assert.deepEqual(await reach('plans.set', { topic: inside.id }), [['plans.set', [topic.id, inside.id]]]);
  assert.deepEqual(await reach('plans.set', { state: 'doing', at: inside.id }), [['plans.set', [topic.id, inside.id]]]);
  assert.deepEqual(await reach('plans.set', { dispatch: { mode: 'new', parent: inside.id } }), [['plans.set', [topic.id, inside.id]]]);
  assert.deepEqual(await reach('plans.start', { topic: inside.id }), [['plans.start', [topic.id, inside.id]]]);
  say.refuse = ({ op }) => op.name === 'topics.create' ? 'No topic of its own' : undefined;
  assert.deepEqual(await reach('plans.start', {}), [['plans.start', [topic.id]], ['topics.create', [topic.id]]]);
  await t.host.runtime.get('entry').invoke('plans.set', { id: plan, dispatch: { mode: 'existing', topic: inside.id } });
  assert.deepEqual(await reach('plans.set', { state: 'doing' }), [['plans.set', [topic.id, inside.id]]]);

  // An agent of this host reads and starts plans of other topics as before.
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' }), entry = t.host.runtime.get('entry');
  assert.equal((await entry.invoke('plans.get', { id: plan }, { member: ann, topicId: inside.id }) as { id: string }).id, plan);
  assert.equal((await entry.invoke('plans.set', { id: plan, title: 'Book it' }, { member: ann, topicId: inside.id }) as { title: string }).title, 'Book it');
});
