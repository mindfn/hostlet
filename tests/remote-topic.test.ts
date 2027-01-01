import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import type { Ctx, Events, Plugin } from '../src/runtime/runtime.ts';
import type { TopicMetric } from '../src/core/topic-status.ts';
import { object } from '../src/core/ops.ts';
import { HttpError, invokeChannelSend, type Caller, type Entry, type RemoteFile, type Resolver } from '../src/core/entry.ts';
import type { PostInput, TurnEndContext } from '../src/core/a2a-types.ts';
import { channelSendOutput } from '../src/sdk/index.ts';
import { Phase } from '../src/sdk/hooks.ts';
import { elsewhere } from '../src/core/address.ts';
import { pendingMigrations, SCHEMA_VERSION } from '../src/core/migrations.ts';
import { writeTurnTrace } from '../src/core/turn-traces.ts';
import { echoAdapter } from './fixtures/echo-adapter.ts';
import { runSessionMcp, testHost, until } from './helpers.ts';

const FAR = 'far:0123456789abcdef', ID = `${FAR}/topic/top_far0000001`, AT = encodeURIComponent(ID);

/** Stands for the plugin that answers for topics living on another host. */
function far(name = 'far') {
  let ctx: Ctx | undefined;
  const plugin: Plugin = { name, start(started) { ctx = started; } };
  return { plugin, get topics() { return ctx!.get('topics'); }, get ctx() { return ctx!; } };
}

async function joined() {
  const answering = far();
  const t = await testHost(undefined, [answering.plugin]);
  return { t, answering, topic: answering.topics.attach({ id: ID, title: 'Far away' }) };
}

test('a topic from another host is taken in under an address that says whose it is', async (ctx) => {
  const answering = far();
  const t = await testHost(undefined, [answering.plugin]);
  ctx.after(() => t.close());
  assert.throws(() => answering.topics.attach({ id: '../elsewhere', title: 'Far away' }), { status: 400 });
  assert.throws(() => answering.topics.attach({ id: ID, title: ' ' }), { status: 400 });

  const local = t.topics.create({ title: 'Mine' });
  assert.throws(() => answering.topics.attach({ id: local.id, title: 'Far away' }), { status: 400 }, 'an id that does not say whose it is could be one of this host');
  const topic = answering.topics.attach({ id: ID, title: 'Far away' });
  assert.equal(topic.id, ID);
  assert.equal(basename(topic.dir), 'far-0123456789abcdef-topic-top_far0000001', 'Windows takes no colon in a file name');
  assert.deepEqual(elsewhere(ID), { topicId: ID, protocol: 'far' });
  assert.deepEqual(elsewhere(`${ID}/plans/plan_1`), { topicId: ID, protocol: 'far' });
  for (const id of [local.id, 'plan_1', 'my_theme-dark-blue', `${FAR}/ref/ref_1`, `${FAR}/plans/plan_1`, `${ID}:x`, `far:${'a'.repeat(33)}/topic/top_x`, 'far:top_x', 'far/topic/top_x', '1:a/topic/top_x', `${ID}\n`]) assert.equal(elsewhere(id), undefined, id);
  assert.throws(() => answering.topics.attach({ id: `${ID}/plans/plan_1`, title: 'Not a topic' }), { status: 400 });
  for (const protocol of ['local', 'Far', 'a-b', '']) assert.throws(() => answering.ctx.get('entry').resolver(protocol, {} as Resolver), protocol);
});

test('whose a remote topic is survives a restart', async (ctx) => {
  const { t } = await joined();
  await t.close(true);
  const again = await testHost(t.home);
  ctx.after(() => again.close());
  assert.equal(again.topics.get(ID)!.title, 'Far away');
});

test('a remote topic is shown where it hangs and takes nothing from above', async (ctx) => {
  const { t } = await joined();
  ctx.after(() => t.close());
  const parent = t.topics.create({ title: 'Parent', summary: 'Private', refs: [{ path: t.home }] });
  t.topics.update(parent.id, { caps: { 'plugin:plans': false } });
  t.topics.update(ID, { parentId: parent.id });

  assert.deepEqual(t.topics.place(ID).map(({ id }) => id), [parent.id, ID]);
  assert.deepEqual(t.topics.path(ID).map(({ id }) => id), [ID]);
  assert.deepEqual(t.topics.scopeIds(ID, 'lineage'), [ID]);
  assert.deepEqual(t.topics.refsOf(ID), []);
  assert.deepEqual(t.topics.describe(ID).above, []);
  assert.equal(t.topics.uses(ID, 'plugin:plans', true), true);
  const navigation = await (await fetch(`${t.host.url}/api/topics/navigation`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ view: 'lookup', ids: [ID] }),
  })).json() as { items: { topic: { id: string } }[] };
  assert.deepEqual(navigation.items.map(({ topic }) => topic.id), [parent.id, ID]);
});

test('topics of this host can be kept below a remote one, and neither takes anything from the other', async (ctx) => {
  const { t } = await joined();
  ctx.after(() => t.close());
  const above = t.topics.create({ title: 'Above', refs: [{ path: t.home }] });
  t.topics.update(ID, { parentId: above.id, caps: { 'plugin:plans': false } });
  const response = await fetch(`${t.host.url}/api/topics`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title: 'Mine', parentId: ID }),
  });
  assert.equal(response.status, 200, await response.clone().text());
  const mine = await response.json() as { id: string };
  const deeper = t.topics.create({ title: 'Deeper', parentId: mine.id });

  assert.deepEqual(t.topics.place(deeper.id).map(({ id }) => id), [above.id, ID, mine.id, deeper.id]);
  assert.deepEqual(t.topics.path(ID).map(({ id }) => id), [ID]);
  assert.deepEqual(t.topics.path(mine.id).map(({ id }) => id), [mine.id]);
  assert.deepEqual(t.topics.path(deeper.id).map(({ id }) => id), [mine.id, deeper.id]);
  assert.deepEqual(t.topics.refsOf(deeper.id), []);
  assert.equal(t.topics.uses(mine.id, 'plugin:plans', true), true);
  assert.deepEqual(t.topics.describe(ID).children, [{ id: mine.id, title: 'Mine' }]);
  assert.deepEqual(t.topics.scopeIds(above.id, 'subtree').sort(), [above.id, ID, mine.id, deeper.id].sort());
});

test('an agent at work in a remote topic reaches the topics of this host as from any other', async (ctx) => {
  const { t, answering } = await joined();
  ctx.after(() => t.close());
  const agent = t.members.save({ name: 'Lent', handle: 'lent', adapter: 'echo' });
  answering.topics.attach({ id: ID, title: 'Far away', members: [agent.id] });
  const mine = t.topics.create({ title: 'Mine', parentId: ID }), aside = t.topics.create({ title: 'Aside' });
  const entry = t.host.runtime.get('entry'), lent = { member: agent, topicId: ID };
  const rename = async (id: string) => entry.invoke('topics.update', { id, title: 'Other' }, lent);
  await rename(mine.id);
  await assert.rejects(rename(aside.id), { status: 403 }, 'one that is not below it takes the word of the owner, who is not to be asked there');
  const made = await entry.invoke('topics.create', { title: 'New' }, lent) as { id: string; parentId: string };
  assert.deepEqual([made.parentId, elsewhere(made.id)], [ID, undefined], 'what it opens is kept here');
  assert.deepEqual([mine.id, aside.id].map((id) => t.topics.get(id)!.title), ['Other', 'Aside']);
});

test('leaving a remote topic waits until nothing hangs below it, and purging one takes nothing along', async (ctx) => {
  const { t, answering } = await joined();
  ctx.after(() => t.close());
  const mine = t.topics.create({ title: 'Mine', parentId: ID }), old = t.topics.create({ title: 'Old', parentId: ID });
  answering.topics.attach({ id: `${FAR}/topic/top_far0000002`, title: 'Another' });
  t.topics.update(`${FAR}/topic/top_far0000002`, { parentId: ID });
  t.topics.archive(old.id);
  assert.throws(() => t.topics.remove(ID), (error: Error & { status?: number }) =>
    error.status === 409 && ['Mine', 'Old', 'Another'].every((title) => error.message.includes(title)));
  assert.equal(t.topics.get(ID)!.deletedAt, null);

  t.topics.remove(mine.id);
  t.topics.remove(old.id);
  t.topics.update(`${FAR}/topic/top_far0000002`, { parentId: null });
  t.topics.remove(ID);
  assert.deepEqual(t.topics.purge(ID), [ID]);
  assert.equal(t.topics.restore(mine.id).movedToRoot, true);
  assert.equal(t.topics.get(mine.id)!.parentId, null);
});

test('where a remote topic hangs is this host\'s, what it is called and who works in it goes to the other', async (ctx) => {
  const { t, answering, there, calls, http } = await answered(['topics.update']);
  ctx.after(() => t.close());
  const parent = t.topics.create({ title: 'Parent' }), patch = async (body: object) => (await http('PATCH', `/api/topics/${AT}`, body)).status;
  const place = { parentId: parent.id, tags: ['shared'], view: { main: 'files' } };
  // The other host has no say in that, so it need not be there.
  there.allowed = undefined;
  assert.equal(await patch(place), 200);
  assert.partialDeepStrictEqual(t.topics.get(ID), place);
  const sibling = t.topics.create({ title: 'A local sibling', parentId: parent.id });
  const order = () => t.topics.page('tree', parent.id, '', null, 100).map((row) => row.id);
  assert.equal(await patch({ afterId: sibling.id }), 200);
  assert.deepEqual(order(), [sibling.id, ID]);
  assert.equal(await patch({ beforeId: sibling.id }), 200);
  assert.deepEqual(order(), [ID, sibling.id]);
  assert.equal(t.topics.get(ID)!.parentId, parent.id);
  assert.deepEqual(calls, [], 'ordering is local even with no connection');
  assert.equal(await patch({ title: 'Mine now' }), 503);
  there.allowed = [];
  assert.equal(await patch({ title: 'Mine now' }), 403);
  assert.equal(await patch({ title: 'Mine now', tags: ['updated'] }), 403);
  assert.deepEqual([t.topics.get(ID)!.tags, calls], [['shared'], []], 'refused as a whole');
  there.allowed = ['topics.update'];
  assert.equal(await patch({ title: 'Ours now', members: ['owner'], tags: ['updated'] }), 200);
  assert.deepEqual(calls.map(({ op, args }) => [op, args]), [['topics.update', { id: ID, title: 'Ours now', members: ['owner'] }]]);
  assert.partialDeepStrictEqual(t.topics.get(ID), { title: 'Far away', tags: ['updated'] }, 'its title here follows theirs');

  assert.throws(() => t.topics.setSummary(ID, 'Mine now'), { status: 403 });
  assert.throws(() => t.topics.archive(ID), { status: 409 });
  assert.throws(() => t.topics.unarchive(ID), { status: 409 });

  const before = t.topics.log(200).length;
  assert.equal(answering.topics.attach({ id: ID, title: 'Renamed there' }).title, 'Renamed there');
  assert.equal(t.topics.log(200).length, before, 'following the title is no edit of this tree');
});

test('leaving goes to the trash, joining again takes it back out and cannot be undone', async (ctx) => {
  const { t, answering } = await joined();
  ctx.after(() => t.close());
  assert.equal(t.topics.log(200).some(({ topicId }) => topicId === ID), false, 'joining is not in the log');
  const parent = t.topics.create({ title: 'Parent' });
  t.topics.update(ID, { parentId: parent.id });

  const left = t.topics.remove(ID);
  assert.deepEqual(t.topics.path(ID), []);
  assert.deepEqual(t.topics.path(ID, true).map(({ id }) => id), [ID]);
  assert.equal(t.topics.trash().find(({ id }) => id === ID)!.originalPath, 'Parent › Far away');
  const preview = await (await fetch(`${t.host.url}/api/trash/${AT}/preview`)).json() as { originalPath: string };
  assert.equal(preview.originalPath, 'Parent › Far away');

  const before = t.topics.log(200).length;
  const topic = answering.topics.attach({ id: ID, title: 'New name' });
  assert.equal(topic.deletedAt, null);
  assert.equal(topic.parentId, parent.id);
  assert.equal(topic.title, 'New name');
  assert.equal(t.topics.log(200).length, before);
  assert.equal(JSON.parse(readFileSync(join(topic.dir, 'topic.json'), 'utf8')).trashChangeId, undefined);
  assert.throws(() => t.topics.undo(left.id), { status: 409 });

  // Undoing a leave is the same as taking it out of the trash by hand.
  const again = t.topics.remove(ID);
  t.topics.undo(again.id);
  assert.equal(t.topics.get(ID)!.deletedAt, null);
});

test('a purged remote topic can be joined afresh', async (ctx) => {
  const { t, answering } = await joined();
  ctx.after(() => t.close());
  t.topics.remove(ID);
  t.topics.purge(ID);
  assert.equal(t.topics.get(ID), undefined);
  assert.equal(answering.topics.attach({ id: ID, title: 'Again' }).id, ID);
});

test('archiving or removing a parent does not take a remote topic along', async (ctx) => {
  const { t } = await joined();
  ctx.after(() => t.close());
  const parent = t.topics.create({ title: 'Parent' });
  const created = t.topics.log(1)[0]!;
  const middle = t.topics.create({ title: 'Middle', parentId: parent.id });
  t.topics.update(ID, { parentId: middle.id });
  for (const attempt of [() => t.topics.remove(parent.id), () => t.topics.archive(parent.id), () => t.topics.archiveTargets(parent.id), () => t.topics.undo(created.id)]) {
    assert.throws(attempt, (error: Error & { status?: number }) => error.status === 409 && error.message.includes('Far away'));
  }
  assert.equal(t.topics.get(middle.id)!.deletedAt, null);
  t.topics.remove(ID);
  t.topics.remove(parent.id);
  assert.notEqual(t.topics.get(middle.id)!.deletedAt, null);
});

test('several sources tell one kind of topic state together', async (ctx) => {
  const { t, answering } = await joined();
  ctx.after(() => t.close());
  const local = t.topics.create({ title: 'Mine' });
  const other = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  t.messages.publish({ topicId: local.id, from: { kind: 'member', id: other.id }, content: 'Look', to: ['owner'] });
  const mine = t.topics.status.values('unread').get(local.id) as number;
  assert.ok(mine > 0);

  const told: { path: string[]; values: Record<string, TopicMetric> }[] = [];
  t.watchPush('topic.status_changed', (payload) => told.push(...(payload as { operations: typeof told }).operations));
  const counts = new Map<string, TopicMetric>([[ID, 3]]);
  const off = answering.topics.status.source('unread', (ids) => new Map([...counts].filter(([id]) => !ids || ids.has(id))));
  assert.deepEqual(told.map(({ path, values }) => [path.at(-1), values]), [[ID, { unread: 3 }]], 'the other source is not told again');
  assert.equal(t.topics.status.values('unread').get(ID), 3);
  assert.equal(t.topics.status.values('unread').get(local.id), mine);
  const rows = await (await fetch(`${t.host.url}/api/topics`)).json() as { id: string; unreadCount: number }[];
  assert.equal(rows.find(({ id }) => id === ID)!.unreadCount, 3);
  assert.equal(rows.find(({ id }) => id === local.id)!.unreadCount, mine);

  counts.set(local.id, 2);
  answering.topics.status.refresh('unread', local.id);
  assert.equal(t.topics.status.values('unread').get(local.id), mine + 2);
  told.length = 0;
  off();
  assert.deepEqual(told.map(({ path, values }) => [path.at(-1), values]).sort(), [[ID, { unread: 0 }], [local.id, { unread: mine }]].sort());
});

test('leaving is for the owner: a member of another topic, or one talked into it, cannot', async (ctx) => {
  const { t } = await joined();
  ctx.after(() => t.close());
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const entry = t.host.runtime.get('entry');
  await assert.rejects(async () => entry.invoke('topics.remove', { id: ID }, { member: ann, topicId: ID }), { status: 403 });
  assert.equal(t.topics.get(ID)!.deletedAt, null);
  const leave = () => fetch(`${t.host.url}/api/topics/${AT}`, { method: 'DELETE' });
  assert.equal((await leave()).status, 200);
  assert.notEqual(t.topics.get(ID)!.deletedAt, null);
  // Undoing what took it out of the trash would be leaving as well.
  t.topics.restore(ID);
  const restored = t.topics.log(1)[0]!;
  await assert.rejects(async () => entry.invoke('topics.undo', { id: restored.id }, { member: ann, topicId: ID }), { status: 403 });
  assert.equal(t.topics.get(ID)!.deletedAt, null);
  await entry.invoke('topics.undo', { id: restored.id });
  assert.notEqual(t.topics.get(ID)!.deletedAt, null);
});

test('a removal tells the answering plugin, so it can close what it holds', async (ctx) => {
  const { t, answering } = await joined();
  ctx.after(() => t.close());
  const seen: string[] = [];
  answering.ctx.on('topic.updated', ({ trashChanged }: Events['topic.updated']) => { if (trashChanged) seen.push(...trashChanged); });
  answering.ctx.on('topic.purged', ({ topicIds }: Events['topic.purged']) => { seen.push(...topicIds.map((id) => `purged ${id}`)); });
  t.topics.remove(ID);
  t.topics.purge(ID);
  assert.deepEqual(seen, [ID, `purged ${ID}`]);
});

/** A host that answers for the topic: what it allows, what reached it, and the file it hands out. */
async function answered(allowed: string[] = []) {
  const { t, answering, topic } = await joined();
  const calls: { op: string; args: Record<string, unknown>; caller: Caller }[] = [];
  const asked: { path: string; range?: string; signal: AbortSignal }[] = [];
  const there = {
    allowed: allowed as string[] | undefined,
    invoke: ((_topicId, op, args, caller) => { calls.push({ op, args, caller }); return Promise.resolve([{ id: 'msg_there' }]); }) as Resolver['invoke'],
    file: { status: 200, headers: { 'content-type': 'text/plain' }, body: Readable.from(['there']) } as RemoteFile,
  };
  const source: Resolver = {
    allowed: () => there.allowed,
    invoke: (...input) => there.invoke(...input),
    content(_topicId, path, { range, signal }) { asked.push({ path, ...(range ? { range } : {}), signal }); return Promise.resolve(there.file); },
  };
  const entry = (): Entry => answering.ctx.get('entry');
  const registered = entry().resolver('far', source);
  const http = (method: string, path: string, body?: unknown) => fetch(t.host.url + path, {
    method, ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  });
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  return { t, answering, topic, there, calls, asked, source, registered, entry, http, ann };
}

test('the schedule of a remote topic is read and changed there, by the address of the topic or of what is in it', async (ctx) => {
  const { t, answering, there, calls, http, ann } = await answered(['schedule.tasks', 'schedule.day', 'schedule.days', 'schedule.create', 'schedule.update', 'schedule.remove', 'schedule.event_update', 'schedule.wake_later']);
  ctx.after(() => t.close());
  const when = { kind: 'once', at: Date.now() + 3_600_000 }, mine = await (await http('POST', '/api/schedule/tasks', { when, op: 'schedule.remind', args: { id: 'x', content: 'y' } })).json() as { id: string };
  assert.deepEqual((await (await http('GET', '/api/schedule/tasks')).json() as { id: string }[]).filter(({ id }) => id === mine.id).length, 1);
  assert.equal(calls.length, 0, 'what names no topic is of this host');

  const task = `${ID}/schedule/task_1`, at = encodeURIComponent(task), event = `${ID}/schedule/evt_1`;
  for (const [method, path, body] of [
    ['GET', `/api/schedule/tasks?topic=${AT}`], ['GET', `/api/schedule/day?date=2026-12-24&topic=${AT}`], ['GET', `/api/schedule/days?from=2026-12-24&to=2026-12-25&topic=${AT}`],
    ['POST', '/api/schedule/tasks', { when, op: 'schedule.remind', topicId: ID }], ['PATCH', `/api/schedule/tasks/${at}`, { enabled: false }], ['DELETE', `/api/schedule/tasks/${at}`],
    ['PATCH', `/api/schedule/events/${encodeURIComponent(event)}`, { title: 'Later' }],
  ] as const) assert.equal((await http(method, path, body)).status, 200, `${method} ${path}`);
  assert.deepEqual(calls.map(({ op, args }) => [op, args.topic ?? args.topicId ?? args.id]), [
    ['schedule.tasks', ID], ['schedule.day', ID], ['schedule.days', ID], ['schedule.create', ID], ['schedule.update', task], ['schedule.remove', task], ['schedule.event_update', event],
  ]);
  assert.equal((await http('POST', `/api/schedule/tasks/${at}/run`)).status, 403, 'not open there');
  assert.equal((await http('PATCH', `/api/schedule/tasks/${mine.id}`, { topicId: ID })).status, 400, 'what is kept here does not move there');

  // One that works there is woken from there, with nobody asked. Anything else it would have scheduled takes the owner's word, which is not asked for there.
  answering.topics.attach({ id: ID, title: 'Far away', members: [ann.id] });
  const [server] = (await runSessionMcp(t.host.runtime, { topicId: ID, member: ann })).filter(({ name }) => name === 'hostlet');
  const tool = async (args: object) => (await (await fetch(server!.url!, {
    method: 'POST', headers: { ...server!.headers, 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'wake_later', arguments: args } }),
  })).json() as { result: { content: { text: string }[] } }).result.content[0]!.text;
  calls.length = 0;
  there.invoke = (_topicId, op, args, caller) => { calls.push({ op, args, caller }); return Promise.resolve({ id: task, next: Date.now() + 60_000 }); };
  assert.match(await tool({ minutes: 1, note: 'look again', replyTo: 'msg_there' }), new RegExp(`编号 ${task}`));
  assert.partialDeepStrictEqual(calls, [{
    op: 'schedule.wake_later', caller: { member: { id: ann.id } }, args: { topicId: ID, minutes: 1, note: 'look again', replyTo: 'msg_there' },
  }]);
  await assert.rejects(async () => t.host.runtime.get('entry').invoke('schedule.create', { when, op: 'schedule.remind', args: {} }, { member: ann, topicId: ID }), { status: 403 });
  assert.equal(calls.length, 1);
});

test('one plugin answers for its own topics, and says when what is allowed changes', async (ctx) => {
  const { t, registered, source, entry, http } = await answered(['channel.messages']);
  ctx.after(() => t.close());
  assert.throws(() => t.host.runtime.get('entry').resolver('far', source));
  assert.throws(() => entry().resolver('far', source));
  const changed: string[] = [];
  t.pluginContext.on('topic.remote_changed', ({ topicId }: Events['topic.remote_changed']) => { changed.push(topicId); });
  registered.changed(ID);
  assert.equal((await http('GET', `/api/topics/${AT}/messages`)).status, 200);
  registered.dispose();
  assert.deepEqual(changed, [ID, ID]);
  const cut = await http('GET', `/api/topics/${AT}/messages`);
  assert.equal(cut.status, 503, 'the plugin is gone, the topic is still known to live elsewhere');
  assert.equal((await http('GET', `/api/topics/${AT}`)).status, 200);
});

test('an operation is done where the topic lives, after this host has checked who may ask and for what', async (ctx) => {
  const { t, calls, http, entry, ann } = await answered(['channel.messages', 'channel.send']);
  ctx.after(() => t.close());
  assert.deepEqual(await (await http('GET', `/api/topics/${AT}/messages?limit=5`)).json(), [{ id: 'msg_there' }]);
  assert.deepEqual(calls.map(({ op, args, caller }) => [op, args, caller.member]), [['channel.messages', { id: ID, limit: 5 }, undefined]]);

  await entry().invoke('channel.messages', { id: ID }, { member: ann, topicId: ID });
  assert.equal(calls.at(-1)!.caller.member!.id, ann.id);
  const reached = calls.length;
  await assert.rejects(async () => entry().invoke('channel.messages', { id: ID, limit: 'five' }, { member: ann, topicId: ID }));
  await assert.rejects(async () => entry().invoke('channel.send', { topicId: ID, id: ID, content: 'Hi' }, { member: ann, topicId: ID }), 'not for members here, whatever that host allows');
  assert.equal(calls.length, reached);
});

test('a local-only operation stays off remote topics at each entry point', async (ctx) => {
  const name = 'probe.local_topic';
  const { t, ann, calls, http, registered } = await answered([name, 'instances.job_start', 'plans.note']);
  ctx.after(() => t.close());
  const entry = t.host.runtime.get('entry');
  const mine = t.topics.create({ title: 'Mine' });
  const member = { member: ann, topicId: ID };
  const seen: string[] = [];
  const decl = {
    name, about: 'Read here', scope: 'topic', localTopic: true, agent: 'approve', reach: 'any',
    topic: 'id', http: ['POST', '/api/probe/local-topic'],
    input: object({ id: { type: 'string' }, moved: { type: 'string', enum: ['resolve', 'normalize'] } }, ['id']),
  } as const;
  const dispose = entry.op({
    ...decl,
    async resolve(args) { seen.push('resolve'); return args.moved === 'resolve' ? { ...args, id: ID } : args; },
    normalize(args) { seen.push('normalize'); return args.moved === 'normalize' ? { ...args, id: ID } : args; },
    validate() { seen.push('validate'); },
    run({ id }) { seen.push('run'); return id; },
  });
  ctx.after(dispose);
  assert.throws(() => entry.op({ ...decl, name: 'probe.untargeted', topic: undefined, run() {} }), /must name its topic/);

  for (const offline of [false, true]) {
    if (offline) registered.dispose();
    const ops = entry.remoteOps(ID)!.ops;
    assert.equal(ops.includes(name), false);
    assert.equal(ops.includes('instances.job_start'), false);
    assert.equal((await http('POST', '/api/probe/local-topic', { id: ID })).status, 409);
    assert.equal((await http('POST', '/api/jobs', { topicId: ID, command: 'unused' })).status, 409);
    assert.throws(() => entry.prepare(name, {}, member), { status: 409 });
    await assert.rejects(entry.resolve(name, {}, member), { status: 409 });
    await assert.rejects(entry.invoke(name, {}, member), { status: 409 });
    await assert.rejects(entry.invoke(name, { id: ID }, { ...member, approved: 'owner' }), { status: 409 });
    assert.deepEqual(seen, []);
    assert.deepEqual(calls, []);

    if (!offline) {
      assert.equal((await http('POST', `/api/topics/${AT}/plans`, { title: 'Plan there' })).status, 200);
      assert.deepEqual(calls.splice(0).map(({ op }) => op), ['plans.note']);
    }
  }
  await assert.rejects(entry.invoke(name, { id: mine.id, moved: 'resolve' }), { status: 409 });
  assert.deepEqual(seen.splice(0), ['resolve']);
  await assert.rejects(entry.invoke(name, { id: mine.id, moved: 'normalize' }), { status: 409 });
  assert.deepEqual(seen.splice(0), ['resolve', 'normalize']);
  assert.equal(await entry.invoke(name, { id: mine.id }), mine.id);
  assert.deepEqual(seen, ['resolve', 'normalize', 'validate', 'run']);
});

test('an entry is changed on the host it is kept on, which its id says', async (ctx) => {
  const { t, calls, entry, http, ann } = await answered(['jotted.get', 'jotted.set']);
  ctx.after(() => t.close());
  const here: unknown[] = [], id = { type: 'string' } as const;
  for (const [name, method] of [['jotted.get', 'GET'], ['jotted.set', 'PATCH'], ['jotted.start', 'POST']] as const) {
    t.host.runtime.get('entry').op({ name, about: 'Test', input: object({ id }, ['id']), agent: true, scope: 'topic', targets: () => [], http: [method, `/api/jotted/:id/${name}`], run: (args) => { here.push([name, args]); return 'here'; } });
  }
  const local = t.topics.create({ title: 'Mine' }), there = `${ID}/notes/note_1`;
  assert.equal(await entry().invoke('jotted.set', { id: 'note_1' }), 'here');
  assert.equal(calls.length, 0);
  await entry().invoke('jotted.set', { id: there });
  assert.deepEqual(calls.map(({ op, args }) => [op, args]), [['jotted.set', { id: there }]]);
  assert.equal(here.length, 1);
  await assert.rejects(entry().invoke('jotted.start', { id: there }), { status: 403 }, 'that host did not open it');
  await assert.rejects(entry().invoke('jotted.get', { id: `${FAR}/topic/top_gone/notes/note_1` }), { status: 404 }, 'a topic this host is not in is not looked for anywhere');
  const reached = calls.length;
  assert.notEqual((await http('GET', `/api/topics/${encodeURIComponent(there)}/messages`)).status, 200, 'an entry is no topic');
  assert.equal(calls.length, reached);
  const { ops } = await (await http('GET', `/api/topics/${AT}/ops`)).json() as { ops: string[] };
  assert.deepEqual(ops.filter((name) => name.startsWith('jotted.')), ['jotted.get', 'jotted.set']);

  // The address decides, not where whoever asks is at work.
  const lent = { member: ann, topicId: ID };
  for (const op of ['jotted.get', 'jotted.set', 'jotted.start']) assert.equal(await entry().invoke(op, { id: 'note_1' }, lent), 'here', op);
  assert.equal((await entry().invoke('topics.get', { id: local.id }, lent) as { id: string }).id, local.id);
  assert.equal(calls.length, 1);
  for (const at of [lent, { member: ann, topicId: local.id }]) await entry().invoke('jotted.set', { id: there }, at);
  assert.equal(calls.length, 3);
});

test('what that host does not allow is refused here and never sent to it', async (ctx) => {
  const { t, there, calls, asked, http } = await answered(['channel.messages']);
  ctx.after(() => t.close());
  for (const [method, path, body] of [
    ['GET', `/api/topics/${AT}/about`], ['POST', `/api/topics/${AT}/archive`, {}], ['PUT', `/api/topics/${AT}/summary`, { text: 'Mine' }],
  ] as const) assert.equal((await http(method, path, body)).status, 403, path);

  there.allowed = undefined;
  assert.equal((await http('GET', `/api/topics/${AT}/messages`)).status, 503);
  assert.equal((await http('GET', `/api/topics/${AT}/attachments/a.txt`)).status, 503);
  there.allowed = ['channel.messages'];
  t.topics.remove(ID);
  assert.equal((await http('GET', `/api/topics/${AT}/messages`)).status, 404);
  assert.equal((await http('GET', `/p/${AT}/0/artifacts/page.html`)).status, 404);
  assert.deepEqual([calls.length, asked.length], [0, 0]);
});

test('what this host keeps of a remote topic is done here', async (ctx) => {
  const { t, calls, http, topic } = await answered(['topics.update', 'channel.draft_save']);
  ctx.after(() => t.close());
  assert.equal((await http('PATCH', `/api/topics/${AT}`, { tags: ['mine'] })).status, 200);
  assert.deepEqual(t.topics.get(ID)!.tags, ['mine']);
  assert.equal((await http('PUT', `/api/topics/${AT}/draft`, { revision: 0, text: 'Not said yet' })).status, 200);
  assert.equal(t.topics.draft(ID).text, 'Not said yet');
  assert.deepEqual(calls, []);

  const said = { topicId: ID, from: { kind: 'member' as const, id: 'owner' }, content: 'Hi' };
  assert.throws(() => t.messages.publish(said), { status: 409 });
  const upload = await fetch(`${t.host.url}/api/topics/${AT}/attachments?name=a.txt`, { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: 'a' });
  assert.equal(upload.status, 403);
  assert.equal(existsSync(join(topic.dir, 'attachments')), false);
});

test('nothing is put to the owner for approval in a conversation kept on another host', async (ctx) => {
  const { t, entry, ann } = await answered(['topics.restore']);
  ctx.after(() => t.close());
  const mine = t.topics.create({ title: 'Mine' });
  t.topics.remove(mine.id);
  const ask = (topicId: string) => entry().invoke('topics.restore', { id: mine.id }, { member: ann, topicId, why: 'Needed again' });
  await assert.rejects(async () => ask(ID), { status: 403 });
  const asking = t.topics.create({ title: 'Asking' });
  await ask(asking.id).catch((error: Error & { status?: number }) => assert.notEqual(error.status, 403));
  assert.equal(t.messages.page(ID, { limit: 5 }).length, 0);
});

test('what can be done on a topic: everything, what is left of an archived one, or what the other host allows', async (ctx) => {
  const { t, there, http } = await answered(['channel.messages']);
  ctx.after(() => t.close());
  const of = async (id: string) => await (await http('GET', `/api/topics/${encodeURIComponent(id)}/ops`)).json() as { ops: string[] | null; reachable: boolean };
  const local = t.topics.create({ title: 'Mine' });
  assert.deepEqual(await of(local.id), { ops: null, reachable: true });
  t.topics.archive(local.id);
  const archived = await of(local.id);
  for (const name of ['channel.messages', 'topics.about', 'channel.read', 'topics.unarchive', 'topics.remove']) assert.ok(archived.ops!.includes(name), name);
  for (const name of ['channel.send', 'topics.update', 'topics.archive']) assert.equal(archived.ops!.includes(name), false, name);

  const far = await of(ID);
  assert.equal(far.reachable, true);
  for (const name of ['channel.messages', 'topics.remove', 'topics.ops']) assert.ok(far.ops!.includes(name), name);
  for (const name of ['channel.send', 'topics.about', 'topics.update', 'topics.archive']) assert.equal(far.ops!.includes(name), false, name);
  there.allowed = undefined;
  const cut = await of(ID);
  assert.equal(cut.reachable, false);
  assert.equal(cut.ops!.includes('channel.messages'), false);
  assert.ok(cut.ops!.includes('topics.remove'));
});

test('a file of a remote topic is fetched there and shown without this console\'s origin', async (ctx) => {
  const { t, there, asked, http } = await answered([]);
  ctx.after(() => t.close());
  there.file = { status: 206, headers: {
    'content-type': 'text/html', 'content-length': '5', 'content-range': 'bytes 0-4/9', 'content-security-policy': 'sandbox allow-same-origin', 'set-cookie': 'a=b', location: 'http://elsewhere',
  }, body: Readable.from(['there']) };
  const page = await fetch(`${t.host.url}/p/${AT}/0/artifacts/page.html`, { headers: { range: 'bytes=0-4' } });
  assert.equal(page.status, 206);
  assert.equal(await page.text(), 'there');
  assert.equal(asked[0]!.path, `/p/${AT}/0/artifacts/page.html`);
  assert.equal(asked[0]!.range, 'bytes=0-4');
  assert.match(page.headers.get('content-security-policy')!, /sandbox/);
  assert.doesNotMatch(page.headers.get('content-security-policy')!, /allow-same-origin/);
  assert.equal(page.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(page.headers.get('cache-control'), 'no-cache');
  assert.equal(page.headers.get('content-range'), 'bytes 0-4/9');
  assert.deepEqual([page.headers.get('set-cookie'), page.headers.get('location')], [null, null]);

  for (const path of [`/api/topics/${AT}/attachments/a%20b.txt`, `/api/topics/${AT}/works/content?resource=${AT}%2Fartifacts%2Fa.md`]) {
    there.file = { status: 200, headers: {}, body: Readable.from(['there']) };
    assert.equal(await (await http('GET', path)).text(), 'there');
    assert.equal(asked.at(-1)!.path, path);
  }
  there.file = { status: 302, headers: { location: 'http://elsewhere' }, body: Readable.from([]) };
  assert.equal((await fetch(`${t.host.url}/api/topics/${AT}/attachments/a.txt`, { redirect: 'manual' })).status, 502);
});

test('a page that goes away stops the fetch from the other host', async (ctx) => {
  const { t, there, asked } = await answered([]);
  ctx.after(() => t.close());
  let ended = false;
  there.file = { status: 200, headers: { 'content-type': 'video/mp4' }, body: (async function* () {
    try { for (;;) { yield Buffer.alloc(1024); await new Promise((next) => setTimeout(next, 5)); } } finally { ended = true; }
  })() };
  const leaving = new AbortController();
  const page = await fetch(`${t.host.url}/api/topics/${AT}/attachments/a.mp4`, { signal: leaving.signal });
  await page.body!.getReader().read();
  leaving.abort();
  await until(() => ended && asked[0]!.signal.aborted, 'the fetch to stop');
});

test('messages are looked for where each topic is kept, and come back as one list', async (ctx) => {
  const { t, there, calls, http } = await answered(['messages.search']);
  ctx.after(() => t.close());
  const parent = t.topics.create({ title: 'Parent' });
  t.topics.update(ID, { parentId: parent.id });
  const say = (content: string) => t.messages.publish({ topicId: parent.id, from: { kind: 'member', id: 'owner' }, content });
  const [first, last] = [say('needle one'), say('needle two')];
  const hit = (id: string, createdAt: number) => ({ id, topicId: ID, from: { kind: 'member', id: 'owner' }, createdAt, excerpt: { before: '', match: 'needle', after: '' } });
  there.invoke = (_topicId, op, args, caller) => { calls.push({ op, args, caller }); return Promise.resolve({ hits: [hit('msg_new', last.createdAt + 5), hit('msg_old', first.createdAt - 5)], more: false }); };
  const find = async (params: Record<string, string>) => {
    const { hits, more } = await (await http('GET', `/api/messages/search?${new URLSearchParams({ q: 'needle', ...params })}`)).json() as { hits: { id: string }[]; more: boolean };
    return [hits.map(({ id }) => id), more];
  };
  const everywhere = ['msg_new', last.id, first.id, 'msg_old'];
  assert.deepEqual(await find({}), [everywhere, false]);
  assert.deepEqual(await find({ topicId: parent.id, scope: 'subtree' }), [everywhere, false]);
  assert.deepEqual(await find({ limit: '2' }), [everywhere.slice(0, 2), true]);
  assert.deepEqual(await find({ topicId: ID }), [['msg_new', 'msg_old'], false]);
  assert.deepEqual(calls.map(({ op, args }) => [op, args]), [{}, {}, { limit: 2 }, {}].map((more) => ['messages.search', { topicId: ID, q: 'needle', ...more }]));
  assert.deepEqual(await find({ topicId: parent.id }), [[last.id, first.id], false]);

  there.invoke = () => Promise.reject(new HttpError(503, 'gone'));
  assert.deepEqual(await find({}), [[last.id, first.id], false], 'one that does not answer is left out');
  assert.equal((await http('GET', `/api/messages/search?q=needle&topicId=${AT}`)).status, 503);
  there.allowed = [];
  assert.deepEqual(await find({}), [[last.id, first.id], false]);
});

test('a list of a remote topic comes from the plugin that answers for it, not from this host', async (ctx) => {
  const { t, there, registered, answering } = await answered(['works.list']);
  ctx.after(() => t.close());
  const push = t.host.runtime.get('push');
  const sent: [string, unknown][] = [];
  for (const name of ['things', 'kept', 'topic.ops']) t.watchPush(name, (payload) => sent.push([name, payload]));
  const read: string[] = [];
  const things = push.scoped('things', { scope: 'topic', list: (scope) => { read.push(scope); return ['here']; } });
  await things.replace(ID);
  await things.replace(ID, 'sse_page');
  await things.replace(`id=${ID}&dir=artifacts`);
  things.upsert(ID, ['here']);
  things.remove(ID, ['here']);
  assert.deepEqual([read, sent], [[], []]);
  answering.ctx.get('push').send('things', { op: 'replace', scope: ID, items: ['there'] }, undefined, { topic: ID });
  assert.deepEqual(sent, [['things', { op: 'replace', scope: ID, items: ['there'] }]]);

  const kept = push.scoped('kept', { list: () => ['here'] });
  await kept.replace(ID);
  assert.deepEqual(sent.at(-1), ['kept', { op: 'replace', scope: ID, items: ['here'] }]);

  // What can be done there is told again when that host changes it, and when it can no longer be reached.
  await fetch(`${t.host.url}/api/topics/${AT}/ops`);
  there.allowed = undefined;
  registered.changed(ID);
  await until(() => sent.at(-1)![0] === 'topic.ops', 'what can be done to be told');
  assert.equal((sent.at(-1)![1] as { items: { reachable: boolean }[] }).items[0]!.reachable, false);
});

test('nothing said in a remote topic is written or delivered here, and its unread count is left to the plugin', async (ctx) => {
  const { t, answering, ann, topic } = await answered([]);
  ctx.after(() => t.close());
  assert.equal(t.a2a.worksIn(ID, 'owner'), true);
  assert.equal(t.a2a.worksIn(ID, ann.id), false, 'a remote topic that names nobody has nobody of this host');
  const attachments = [{ name: 'a.txt', data: new Uint8Array([1]) }];
  assert.throws(() => t.a2a.send({ topicId: ID, from: { kind: 'member', id: 'owner' }, content: 'Hi', attachments }), { status: 409 });
  await assert.rejects(() => t.a2a.readNow(ID, ann.id), { status: 409 });
  assert.equal(existsSync(join(topic.dir, 'attachments')), false);
  assert.equal(existsSync(join(topic.dir, 'channel.jsonl')), false);

  answering.topics.status.source('unread', () => new Map([[ID, 4]]));
  const updated: string[] = [];
  answering.ctx.on('channel.updated', ({ topicId }: { topicId: string }) => { updated.push(topicId); });
  t.a2a.markRead(ID, 'owner', []);
  t.topics.update(ID, { tags: ['mine'] });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(updated, []);
  assert.equal(t.topics.status.values('unread').get(ID), 4);
});

/** An agent of this host at work in the remote topic, and what the plugin hears of its end. */
async function working() {
  const all = await answered(['channel.messages', 'channel.send']);
  const { t, answering, ann } = all;
  const ended: TurnEndContext[] = [];
  answering.ctx.use({ phase: Phase.TURN_ENDED, handle: (event) => { ended.push(event); }, get: () => ({ title: 'test', when: 'test' }) });
  answering.topics.attach({ id: ID, title: 'Far away', members: [ann.id] });
  const run = (text: string | undefined, memberId = ann.id) => t.a2a.runTurn({ topicId: ID, memberId, text: () => Promise.resolve(text) });
  return { ...all, ended, run };
}

test('an agent works in a remote topic, and its answer is handed over instead of written here', async (ctx) => {
  const { t, answering, topic, ann, ended } = await working();
  ctx.after(() => t.close());
  const pushed: any[] = [];
  t.watchPush('turn.ended', (event) => { pushed.push(event); });
  let asked = 0;
  const { turnId } = t.a2a.runTurn({ topicId: ID, memberId: ann.id, text: async () => { asked++; return '!say @owner done there'; } });
  assert.equal(t.a2a.live(ID)[0]!.turnId, turnId);
  assert.equal(t.a2a.live(ID)[0]!.messageId, '');
  assert.deepEqual(t.topics.status.values('running').get(ID), [ann.id]);
  await until(() => ended.length === 1, 'the end of the turn');
  assert.equal(asked, 1, 'what it is given is fetched once');
  const [{ turn, message }] = ended as [TurnEndContext];
  assert.deepEqual([turn.id, turn.replyId, turn.status, message!.id, message!.content, message!.status, message!.seq, message!.terminal], [turnId, '', 'completed', '', '@owner done there', 'completed', null, undefined]);

  assert.equal(existsSync(join(topic.dir, 'channel.jsonl')), false);
  assert.deepEqual(t.messages.page(ID, { limit: 10 }), []);
  assert.equal(t.messages.stored(message!.id), undefined);
  assert.equal(t.a2a.unreadCount(ID, 'owner'), 0);
  assert.deepEqual(pushed.map(({ turn: { id }, message: reply }) => [id, reply]), [[turnId, undefined]]);

  // The work itself is this host's: for its owner and for the agent that did it.
  const other = t.members.save({ name: 'Bob', handle: 'bob', adapter: 'echo' });
  const seenBy = async (member?: typeof ann) => (await t.host.runtime.get('entry').invoke('channel.turns', { id: ID }, member ? { member, topicId: ID } : {}) as { id: string }[]).map(({ id }) => id);
  assert.deepEqual([await seenBy(), await seenBy(ann), await seenBy(other)], [[turnId], [turnId], []]);
  assert.match(t.turnInput(t.a2a.turns(ID, { limit: 1 })[0]), /done there/);
  answering.topics.attach({ id: ID, title: 'Renamed' });
  assert.deepEqual(t.topics.get(ID)!.members, [ann.id], 'following its title leaves those who work in it');
});

test('what is asked in a remote topic does not bring in the title of a topic here that it names', async (ctx) => {
  const { t, ended, run } = await working();
  ctx.after(() => t.close());
  const mine = t.topics.create({ title: 'Kept to myself' });
  const { message } = t.a2a.send({ topicId: mine.id, from: { kind: 'member', id: 'owner' }, content: 'Kept words' });
  run(`!say ok\nSee #chat-${mine.id}/${message.id} and ${message.id}`);
  await until(() => ended.length === 1, 'the end of the turn');
  const input = t.turnInput(t.a2a.turns(ID, { limit: 1 })[0]);
  assert.match(input, new RegExp(message.id));
  assert.doesNotMatch(input, /Kept/);
});

test('only an agent named for a topic is put to work there, one thing at a time', async (ctx) => {
  const { t, answering, ann, ended, run } = await working();
  ctx.after(() => t.close());
  const other = t.members.save({ name: 'Bob', handle: 'bob', adapter: 'echo' });
  const mine = t.topics.create({ title: 'Mine' });
  t.topics.archive(mine.id);
  assert.throws(() => run('hi', other.id), { status: 409 });
  assert.throws(() => run('hi', 'owner'), { status: 409 });
  assert.throws(() => run('hi', 'mem_nobody'), { status: 409 });
  assert.throws(() => t.a2a.runTurn({ topicId: mine.id, memberId: ann.id, text: async () => 'hi' }), { status: 409 });
  assert.throws(() => t.a2a.runTurn({ topicId: 'top_missing', memberId: ann.id, text: async () => 'hi' }), { status: 404 });

  run('!slow 300\n!say first');
  assert.throws(() => run('second'), { status: 409 });
  await until(() => ended.length === 1, 'the first to end');
  await until(() => !t.a2a.live(ID).length, 'the agent to be free');
  t.a2a.hold(true);
  assert.throws(() => run('while held'), { status: 409 });
  t.a2a.hold(false);
  run('!say second');
  await until(() => ended.length === 2, 'the second to end');

  // Nothing to say any more: called off before the client is asked.
  run(' \n');
  await until(() => ended.length === 3, 'the call to be taken back');
  assert.equal(ended[2]!.turn.status, 'canceled');

  answering.topics.attach({ id: ID, title: 'Far away', members: [] });
  assert.throws(() => run('hi'), { status: 409 });
  t.topics.remove(ID);
  assert.throws(() => run('hi'), { status: 404 });
});

test('work in a remote topic that fails or is stopped says so to the plugin and to nobody else', async (ctx) => {
  const { t, topic, ended, run } = await working();
  ctx.after(() => t.close());
  const notices = t.host.runtime.get('notices');
  run('!fail broken');
  await until(() => ended.length === 1, 'the failure');
  assert.equal(ended[0]!.turn.status, 'failed');
  assert.equal(ended[0]!.message!.terminal!.status, 'failed');
  assert.ok(ended[0]!.message!.terminal!.reason);
  assert.equal(ended[0]!.message!.seq, null);
  await until(() => !t.a2a.live(ID).length, 'the agent to be free');
  run('!slow 5000\n!say never');
  await until(() => t.a2a.live(ID)[0]?.dispatchedAt !== undefined, 'the client to work');
  await t.a2a.stop(ID, undefined, { force: true });
  await until(() => ended.length === 2, 'the stop');
  assert.equal(ended[1]!.message!.terminal!.status, 'canceled');
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(notices.list().filter(({ open }) => open?.includes(ID)), [], 'a retry here would have nothing to answer');
  assert.equal(existsSync(join(topic.dir, 'channel.jsonl')), false);
});

test('a restart in the middle of work for a remote topic leaves a failed turn and no conversation', async (ctx) => {
  const { t, topic, run } = await working();
  const { turnId } = run('!slow 5000\n!say never');
  await until(() => t.a2a.live(ID)[0]?.dispatchedAt !== undefined, 'the client to work');
  await t.close(true);
  const again = await testHost(t.home);
  ctx.after(() => again.close());
  const [turn] = again.a2a.turns(ID, { limit: 1 });
  assert.deepEqual([turn!.id, turn!.replyId, turn!.status], [turnId, '', 'failed']);
  assert.equal(existsSync(join(topic.dir, 'channel.jsonl')), false);
  assert.deepEqual(again.messages.openReplies(), []);
  assert.deepEqual(again.a2a.live(ID), []);
});

type CapturedSend = { from: string; content: string; replyTo?: string; targets: string[] };
const remoteMessage = (id: string, topicId = ID, content = '') => ({
  id, topicId, seq: 1, from: { kind: 'member' as const, id: 'owner' }, to: [], replyTo: null, thread: null,
  attachments: [], content, parts: [], status: null, turnId: null, retryOf: null, note: null, read: [], createdAt: Date.now(),
});

/** The same, with somebody over there who can be named, and what reached that host over channel.send. */
async function speaking() {
  const all = await working();
  const { t, answering, there } = all;
  const said: CapturedSend[] = [];
  const far = answering.ctx.get('members').register(answering.ctx, { namespace: 'zoe', name: 'Zoe', handle: 'zoe(far)', persona: true, topics: [ID], receive: () => {} });
  let onSend: (topicId: string, args: Record<string, unknown>, caller: Caller) => Promise<unknown> = async (topicId, args, caller) => {
    const entry: CapturedSend = {
      from: caller.member?.id ?? 'owner',
      content: String(args.content ?? ''),
      ...(args.replyTo === undefined ? {} : { replyTo: String(args.replyTo) }),
      targets: Array.isArray(args.targets) ? [...args.targets as string[]] : [],
    };
    said.push(entry);
    return { message: remoteMessage(`msg_there${said.length}`, topicId, entry.content), targets: entry.targets };
  };
  there.invoke = async (topicId, op, args, caller) => {
    all.calls.push({ op, args, caller });
    if (op === 'channel.send') return onSend(topicId, args, caller);
    return [{ id: 'msg_there' }];
  };
  const mine = t.topics.create({ title: 'Private plans' });
  return { ...all, said, far, mine, setOnSend: (fn: typeof onSend) => { onSend = fn; } };
}

test('the owner and an agent named for it can speak via a2a.post -> channel.send, and unauthorized callers cannot', async (ctx) => {
  const { t, ann, said, far, there, mine, entry } = await speaking();
  ctx.after(() => t.close());
  assert.ok(channelSendOutput.properties?.waiting, 'SDK exports channelSendOutput with waiting support');
  const send = (more: Partial<PostInput>) => t.a2a.post({ topicId: ID, from: ann.id, content: 'hello', ...more });
  const first = await send({ content: ' @zoe(far) look ', replyTo: 'msg_x' });
  assert.deepEqual([first.message?.id, first.targets, first.waiting], ['msg_there1', [far.id], undefined]);
  assert.deepEqual(said.at(-1), { from: ann.id, content: '@zoe(far) look', replyTo: 'msg_x', targets: [far.id] });
  await send({ content: '@zoe(far) look', targets: [] });
  assert.deepEqual(said.at(-1)!.targets, [], 'an empty list calls nobody, whatever the words say');
  await send({ targets: ['@zoe(far)'] });
  assert.deepEqual(said.at(-1)!.targets, [far.id]);
  await send({ from: 'owner' });
  assert.equal(said.at(-1)!.from, 'owner');

  // Local topics also speak through the same a2a.post -> channel.send entry and honor the destination roster.
  const localPost = await t.a2a.post({ topicId: mine.id, from: ann.id, content: 'local via post', targets: [] });
  assert.equal(localPost.message?.topicId, mine.id);
  assert.equal(localPost.waiting, undefined);
  assert.equal(localPost.remote, undefined);
  assert.equal(first.remote, true);

  const count = said.length, bob = t.members.save({ name: 'Bob', handle: 'bob', adapter: 'echo' });
  t.topics.update(mine.id, { members: [ann.id] });
  for (const topicId of [ID, mine.id]) {
    assert.equal(t.a2a.worksIn(topicId, bob.id), false);
    await assert.rejects(t.a2a.post({ topicId, from: bob.id, content: 'hello', targets: [] }), { status: 403 }, topicId);
  }
  t.topics.update(mine.id, { members: [] });
  await assert.rejects(send({ from: far.id }), { status: 403 });
  await assert.rejects(send({ content: ' ' }), { status: 400 });
  await assert.rejects(send({ topicId: 'top_missing' }), { status: 404 });
  await assert.rejects(send({ targets: [bob.id] }));
  await assert.rejects(send({ gather: true }), /gather/);
  await assert.rejects(send({ sourceIds: [localPost.message!.id], fromTopic: mine.id }), /转发/);
  await assert.rejects(send({ fromTopic: mine.id, fromThread: 'msg_none' }), { status: 400 });
  // Direct entry calls by a non-core view (even forging allowChannelSend in opts) and non-core invokeChannelSend are refused.
  const forged = { allowChannelSend: true } as unknown as Record<string, unknown>;
  await assert.rejects(entry().invoke('channel.send', { id: ID, content: 'bypass' }, { member: ann, topicId: ID }), { status: 403 });
  await assert.rejects(entry().invoke('channel.send', { id: ID, content: 'bypass' }, { member: ann, topicId: ID }, forged), { status: 403 });
  await assert.rejects(entry().say('channel.send', { id: ID, content: 'bypass' }, { member: ann, topicId: ID }, forged), { status: 403 });
  assert.throws(() => entry().prepare('channel.send', { id: ID, content: 'bypass' }, { member: ann, topicId: ID }, forged), { status: 403 });
  await assert.rejects(entry().resolve('channel.send', { id: ID, content: 'bypass' }, { member: ann, topicId: ID }, forged), { status: 403 });
  assert.throws(() => invokeChannelSend(entry(), { id: ID, content: 'bypass' }, { member: ann, topicId: ID }), /not ready/);
  assert.equal(said.length, count, 'nothing of it left this host');

  // Disconnected or disallowed remote never falls back to local ledger.
  there.allowed = ['channel.messages'];
  await assert.rejects(send({}), { status: 403 });
  there.allowed = undefined;
  await assert.rejects(send({}), { status: 503 });
  assert.deepEqual(t.messages.page(ID, { limit: 10 }), []);
});

test('what an agent sends on to a remote topic leaves a receipt here and says nothing of where it came from', async (ctx) => {
  const { t, ann, said, far, setOnSend, mine } = await speaking();
  ctx.after(() => t.close());
  const entry = t.host.runtime.get('entry');
  const secret = t.a2a.send({ topicId: mine.id, from: { kind: 'member', id: 'owner' }, content: 'Private question', targets: [] }).message;
  // Opening a new floor via post_to_topic requires explicit targets uniformly (same as local topics).
  await assert.rejects(entry.say('channel.relay', { topicId: ID, content: '@zoe(far) please' }, { member: ann, topicId: mine.id }), /targets/);
  const relay = (args: object) => entry.say('channel.relay', { topicId: ID, content: '@zoe(far) please', targets: ['@zoe(far)'], ...args }, { member: ann, topicId: mine.id });
  assert.match(String(await relay({})), /另一台机器/);
  assert.deepEqual(said.map((one) => ({ ...one })), [{ from: ann.id, content: '@zoe(far) please', targets: [far.id] }]);
  const receipts = () => t.messages.page(mine.id, { limit: 20 }).flatMap((message) => message.parts.filter((part) => part.type === 'reference'));
  assert.deepEqual(receipts().map(({ dir, address, title, recipients }) => ({ dir, address, title, recipients })),
    [{ dir: 'out', address: `${ID}/chat/msg_there1`, title: 'Far away', recipients: ['Zoe'] }]);

  // Its owner has to agree first: explicit waiting: true and no message.
  setOnSend(async (_topicId, args, caller) => {
    said.push({ from: caller.member?.id ?? 'owner', content: String(args.content ?? ''), targets: [...args.targets as string[]] });
    return { waiting: true, targets: [] };
  });
  assert.match(String(await relay({})), /确认/);
  assert.equal(receipts().at(-1)!.address, ID);
  await assert.rejects(relay({ messageIds: [secret.id] }), /转发/);
  assert.equal(said.length, 2, 'rejected messageIds never reaches remote channel.send');
  assert.doesNotMatch(JSON.stringify(said), /Private|top_(?!far)/);

  setOnSend(async () => { throw new HttpError(503, 'gone'); });
  await assert.rejects(relay({}), { status: 503 });
  assert.equal(receipts().length, 2, 'no receipt for what did not arrive');

  // Ambiguous resolver payloads without a valid message or explicit waiting: true are rejected (502), never faked as waiting or receipted.
  for (const ambiguous of [{ targets: [] }, { message: {} }, { waiting: false, targets: [] }, { waiting: true, message: {} }]) {
    let calls = 0;
    setOnSend(async () => { calls++; return ambiguous; });
    await assert.rejects(t.a2a.post({ topicId: ID, from: ann.id, fromTopic: mine.id, content: 'ambiguous', targets: [] }), { status: 502 });
    assert.equal(calls, 1, 'ambiguous result is never retried');
    assert.equal(receipts().length, 2, 'ambiguous result writes no confirmation receipt');
  }
});

test('a receipt is not lost when the turn it belongs to ends before the other host has answered', async (ctx) => {
  const { t, ann, setOnSend, mine } = await speaking();
  ctx.after(() => t.close());
  const arrived = Promise.withResolvers<void>(), sent = Promise.withResolvers<void>();
  setOnSend(async () => { sent.resolve(); await arrived.promise; return { message: remoteMessage('msg_late'), targets: [] }; });
  t.a2a.send({ topicId: mine.id, from: { kind: 'member', id: 'owner' }, content: '!slow 400\n!say done', targets: [ann.id] });
  await until(() => t.a2a.live(mine.id).length === 1, 'the turn');
  const going = t.a2a.post({ topicId: ID, from: ann.id, content: 'late', replyTo: 'msg_x', fromTopic: mine.id });
  await sent.promise;
  await until(() => !t.a2a.live(mine.id).length, 'the turn to end');
  arrived.resolve();
  await going;
  const receipt = t.messages.page(mine.id, { limit: 20 }).find((message) => message.parts.some((part) => part.type === 'reference' && part.address.endsWith('msg_late')));
  assert.ok(receipt);
  assert.equal(new Set(t.messages.page(mine.id, { limit: 20 }).map(({ id }) => id)).size, t.messages.page(mine.id, { limit: 20 }).length);
});

test('an agent that answered a remote topic by itself does not answer it a second time', async (ctx) => {
  const { t, answering, ended, setOnSend } = await speaking();
  ctx.after(() => t.close());
  /** What the client writes, and between two lines of it, what it does. */
  let script: (string | (() => Promise<unknown>))[] = [];
  await t.host.runtime.load({
    name: 'adapter-script',
    start(plugin) {
      plugin.implement('adapter', { name: 'script', adapter: { ...echoAdapter, open: (client) => ({
        ...echoAdapter.open(client),
        async send({ turnId: turn }) {
          for (const step of script) {
            if (typeof step === 'string') client.emit({ type: 'text', turn, delta: step });
            else await step();
          }
          client.emit({ type: 'turn_end', turn, outcome: 'completed' });
        },
      }) } });
    },
  });
  const sam = t.members.save({ name: 'Sam', handle: 'sam', adapter: 'script' });
  answering.topics.attach({ id: ID, title: 'Far away', members: [sam.id] });
  const answer = () => t.a2a.post({ topicId: ID, from: sam.id, content: 'the answer' });
  const work = async (...steps: typeof script) => {
    const before = ended.length;
    script = steps;
    t.a2a.runTurn({ topicId: ID, memberId: sam.id, text: async () => 'go' });
    await until(() => ended.length > before && !t.a2a.live(ID).length, 'the end');
    return ended.at(-1)!.message!.content;
  };
  assert.equal(await work('looking into it\n', answer, 'NO_REPLY'), '', 'what it wrote on the way is in its trace');
  assert.match(JSON.stringify(t.a2a.turns(ID, { limit: 1 })[0]!.trace!.parts), /looking into it/);
  assert.equal(await work('looking into it\n', answer, 'and one more thing'), 'looking into it\nand one more thing');
  setOnSend(async () => ({ waiting: true, targets: [] }));
  assert.equal(await work('looking into it\n', answer, 'NO_REPLY'), '', 'one that somebody has to agree to first is an answer as well');
  assert.equal(await work('nothing was sent\n', 'NO_REPLY'), 'nothing was sent', 'without an answer of its own its words are the answer');
});

test('work handed from a remote topic to one of this host points back to the topic, not to a message that is not here', async (ctx) => {
  const { t, ann, topic, mine } = await speaking();
  ctx.after(() => t.close());
  const { message } = t.a2a.send({ topicId: mine.id, from: { kind: 'member', id: ann.id }, content: 'take this', fromTopic: ID, targets: [] });
  assert.deepEqual(message.parts.flatMap((part) => part.type === 'reference' ? [part.address] : []), [ID]);
  const viaPost = await t.a2a.post({ topicId: mine.id, from: ann.id, content: 'take this too', fromTopic: ID, targets: [] });
  assert.equal(viaPost.remote, undefined);
  assert.deepEqual(viaPost.message!.parts.flatMap((part) => part.type === 'reference' ? [part.address] : []), [ID]);
  assert.equal(existsSync(join(topic.dir, 'channel.jsonl')), false);
});

test('the id another host gives for what was said there touches nothing of this one', async (ctx) => {
  const { t, ann, ended, setOnSend, mine } = await speaking();
  ctx.after(() => t.close());
  const secret = t.a2a.send({ topicId: mine.id, from: { kind: 'member', id: 'owner' }, content: 'Private words', targets: [] }).message;
  setOnSend(async () => ({ message: remoteMessage(secret.id, ID, 'the answer'), targets: [] }));
  const before = JSON.stringify(t.messages.stored(secret.id));
  t.a2a.runTurn({ topicId: ID, memberId: ann.id, text: async () => '!slow 200\n!say NO_REPLY' });
  await until(() => t.a2a.live(ID)[0]?.dispatchedAt !== undefined, 'the client to work');
  await t.a2a.post({ topicId: ID, from: ann.id, content: 'the answer' });
  await until(() => ended.length === 1, 'the end');
  assert.equal(ended[0]!.message!.content, '');
  assert.notEqual(ended[0]!.message!.id, secret.id);
  assert.doesNotMatch(JSON.stringify(ended[0]), /Private words/);
  assert.equal(JSON.stringify(t.messages.stored(secret.id)), before);
});

test('a remote post checks its local receipt floor before dispatch and respects its audience', async (ctx) => {
  const { t, ann, said, mine } = await speaking();
  ctx.after(() => t.close());
  const floor = (visibility: 'local' | string[]) => t.messages.publish({
    topicId: mine.id, from: { kind: 'member', id: 'owner' }, content: 'source', visibility,
  });
  const post = (fromThread: string) => t.a2a.post({ topicId: ID, from: ann.id, fromTopic: mine.id, fromThread, content: 'result' });
  await assert.rejects(post(floor(['owner']).id), /来源主题里没有这栋楼/);
  assert.equal(said.length, 0);
  const local = floor('local');
  await post(local.id);
  assert.equal(said.length, 1);
  const receipt = t.messages.forMember('owner').page(mine.id).at(-1)!;
  assert.deepEqual([receipt.thread, receipt.visibility], [local.id, 'local']);
});

test('a source topic that is gone by the time the other host answers does not make it look unsent', async (ctx) => {
  const { t, ann, setOnSend, said, mine } = await speaking();
  ctx.after(() => t.close());
  const floor = t.a2a.send({ topicId: mine.id, from: { kind: 'member', id: 'owner' }, content: 'here', targets: [] }).message;
  const later = t.topics.create({ title: 'Later removed' }), closed = t.topics.create({ title: 'Later archived' });
  for (const [source, meanwhile, more] of [
    [later, () => t.topics.remove(later.id), {}], [closed, () => t.topics.archive(closed.id), {}],
    [mine, () => t.messages.remove(floor.id, 'owner'), { fromThread: floor.id }],
  ] as const) {
    setOnSend(async (_topicId, args, caller) => {
      said.push({ from: caller.member?.id ?? 'owner', content: String(args.content ?? ''), targets: [...args.targets as string[]] });
      meanwhile();
      return { message: remoteMessage('msg_done'), targets: [] };
    });
    const res = await t.a2a.post({ topicId: ID, from: ann.id, content: 'on its way', fromTopic: source.id, ...more });
    assert.deepEqual([res.message?.id, res.targets, res.waiting], ['msg_done', [], undefined]);
  }
  assert.equal(said.length, 3);
  assert.deepEqual([later, closed].map(({ id }) => t.messages.page(id, { limit: 5 }).length), [0, 0]);
});

test('a turn that only some may see says nothing to another host', async (ctx) => {
  const { t, ann, said, mine } = await speaking();
  ctx.after(() => t.close());
  t.a2a.send({ topicId: mine.id, from: { kind: 'member', id: 'owner' }, content: '!slow 400\n!say done', targets: [ann.id], visibility: ['owner', ann.id] });
  await until(() => t.a2a.live(mine.id).length === 1, 'the turn');
  await assert.rejects(t.a2a.post({ topicId: ID, from: ann.id, content: 'secret', fromTopic: mine.id }), { status: 409 });
  assert.equal(said.length, 0);
});

test('slotless runTurn on a local topic isolates local unread messages, blocks followUp/appendDuringHold/defer, and wakes queued mail on cancel', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  const appends: string[] = [];
  let finishRun: ((outcome: 'completed' | 'canceled') => void) | undefined;
  await t.host.runtime.load({
    name: 'adapter-appendable',
    start(plugin) {
      plugin.implement('adapter', {
        name: 'appendable',
        adapter: {
          ...echoAdapter,
          open: (client) => {
            let activeTurn = '';
            return {
              ...echoAdapter.open(client),
              canAppend: true,
              async send({ turnId, text }) {
                activeTurn = turnId;
                if (text.includes('HOLD_TURN')) {
                  await new Promise<void>((resolve) => {
                    finishRun = (outcome) => {
                      client.emit({ type: 'turn_end', turn: turnId, outcome });
                      resolve();
                    };
                  });
                  return;
                }
                client.emit({ type: 'text', turn: turnId, delta: `replied:${text.includes('LOCAL_MAIL') ? 'LOCAL_MAIL' : 'other'}` });
                client.emit({ type: 'turn_end', turn: turnId, outcome: 'completed' });
              },
              async append({ text }) {
                appends.push(text);
                client.emit({ type: 'text', turn: activeTurn, delta: 'appended' });
              },
            };
          },
        },
      });
    },
  });
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'appendable' });
  const topic = t.topics.create({ title: 'Local slotless' });
  let followUpAccepted: boolean | undefined;
  const ended: TurnEndContext[] = [];
  t.pluginContext.use({
    phase: Phase.TURN_ENDED,
    handle(event) {
      ended.push(event);
      if (event.turn.status === 'canceled') followUpAccepted = event.followUp('should not run');
    },
    get: () => ({ title: 'followUp-probe', when: 'test' }),
  });

  const { turnId } = t.a2a.runTurn({ topicId: topic.id, memberId: ann.id, text: async () => 'HOLD_TURN' });
  await until(() => t.a2a.live(topic.id)[0]?.dispatchedAt !== undefined, 'slotless turn dispatched');
  assert.equal(t.a2a.live(topic.id)[0]!.messageId, '');
  assert.throws(() => t.a2a.defer(topic.id, ann.id, ['msg_x']), { status: 409 });

  // While the slotless turn runs, local mail addressed to ann must NOT be appended or settled.
  const mail = t.a2a.send({ topicId: topic.id, from: { kind: 'member', id: 'owner' }, targets: [ann.id], content: 'LOCAL_MAIL' }).message;
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.deepEqual(appends, [], 'slotless turn never accepts local unread append');
  assert.equal(t.a2a.pending({ topicId: topic.id, memberId: ann.id }).some((p) => p.messageId === mail.id), true);

  // appendDuringHold also ignores slotless turns.
  t.a2a.hold(true);
  assert.equal(t.a2a.appendDuringHold({ topicId: topic.id, memberId: ann.id, turnId }, { from: { kind: 'member', id: 'owner' }, content: 'hold msg' }), undefined);
  t.a2a.hold(false);

  // Canceling the slotless turn must reject followUp AND wake the queued local mail normally.
  finishRun!('canceled');
  await until(() => ended.length >= 2, 'slotless cancel followed by normal local mail reply');
  assert.equal(followUpAccepted, false, 'slotless canceled turn never reserves a followUp slot');
  assert.equal(ended[0]!.turn.id, turnId);
  assert.equal(ended[0]!.turn.replyId, '');
  assert.equal(ended[1]!.message?.content, 'replied:LOCAL_MAIL');
  assert.equal(t.a2a.pending({ topicId: topic.id, memberId: ann.id }).length, 0);
});

test('two concurrent slotless turns in the same topic stay isolated in live, status, and turn history', async (ctx) => {
  const { t, answering, ann, ended } = await working();
  ctx.after(() => t.close());
  const bob = t.members.save({ name: 'Bob', handle: 'bob', adapter: 'echo' });
  const charlie = t.members.save({ name: 'Charlie', handle: 'charlie', adapter: 'echo' });
  answering.topics.attach({ id: ID, title: 'Far away', members: [ann.id, bob.id, charlie.id] });

  const first = t.a2a.runTurn({ topicId: ID, memberId: ann.id, text: async () => '!slow 250\n!say from ann' });
  const second = t.a2a.runTurn({ topicId: ID, memberId: bob.id, text: async () => '!slow 250\n!say from bob' });
  await until(() => t.a2a.live(ID).length === 2, 'both slotless turns live');

  assert.deepEqual(t.a2a.live(ID, { viewer: 'owner' }).map((x) => x.turnId).sort(), [first.turnId, second.turnId].sort());
  assert.deepEqual(t.a2a.live(ID, { viewer: ann.id }).map((x) => x.turnId), [first.turnId]);
  assert.deepEqual(t.a2a.live(ID, { viewer: bob.id }).map((x) => x.turnId), [second.turnId]);
  assert.deepEqual(t.a2a.live(ID, { viewer: charlie.id }), []);
  assert.deepEqual(t.topics.status.values('running').get(ID), [ann.id, bob.id].sort());

  await until(() => ended.length === 2 && !t.a2a.live(ID).length, 'both slotless turns settled');
  const entry = t.host.runtime.get('entry');
  const historyIds = async (member?: typeof ann) =>
    (await entry.invoke('channel.turns', { id: ID }, member ? { member, topicId: ID } : {}) as { id: string }[]).map(({ id }) => id).sort();
  assert.deepEqual(await historyIds(), [first.turnId, second.turnId].sort());
  assert.deepEqual(await historyIds(ann), [first.turnId]);
  assert.deepEqual(await historyIds(bob), [second.turnId]);
  assert.deepEqual(await historyIds(charlie), []);
  assert.deepEqual(t.a2a.participantTurnHistory(ID, { viewer: ann.id }).map((p) => p.memberId), [ann.id]);
  assert.deepEqual(t.a2a.participantTurnHistory(ID, { viewer: bob.id }).map((p) => p.memberId), [bob.id]);
  assert.deepEqual(t.a2a.participantTurnHistory(ID, { viewer: charlie.id }), []);
  assert.deepEqual(t.a2a.participantTurnHistory(ID, { viewer: 'owner' }).map((p) => p.memberId).sort(), [ann.id, bob.id].sort());
});

test('legacy discarded-draft remote turns remain visible to owner/executor and v9 migrates mid-crash legacy drafts cleanly', async (ctx) => {
  const { t, topic, ann } = await working();
  const other = t.members.save({ name: 'Bob', handle: 'bob', adapter: 'echo' });
  const db = t.host.runtime.get('store').db;
  const now = Date.now();
  // 1) Completed legacy turn from f74d3b50 (v8) with non-empty discarded reply_id and no local inputs.
  db.prepare(`INSERT INTO a2a_turns (id, topic_id, member_id, status, origin, reply_id, depth, started_at, ended_at, trace)
    VALUES ('turn_legacy_done', ?, ?, 'completed', 'host', 'msg_discarded_legacy', 0, ?, ?, ?)`).run(
    ID, ann.id, now - 1000, now - 500, JSON.stringify({ read: [], delivered: [], deferred: [], replies: [] }),
  );
  // 2) Mid-crash legacy f74d3b50 (v8) processing draft row + running turn row.
  db.prepare(`INSERT INTO messages (id, topic_id, from_kind, from_id, to_members, reply_to, root, content, status, turn_id, read_ids, created_at)
    VALUES ('msg_legacy_crash', ?, 'member', ?, '[]', NULL, 'msg_legacy_crash', '', 'processing', 'turn_legacy_crash', '[]', ?)`).run(
    ID, ann.id, now - 200,
  );
  db.prepare(`INSERT INTO a2a_turns (id, topic_id, member_id, status, origin, reply_id, depth, started_at, trace)
    VALUES ('turn_legacy_crash', ?, ?, 'running', 'host', 'msg_legacy_crash', 0, ?, ?)`).run(
    ID, ann.id, now - 200, JSON.stringify({ read: [], delivered: [], deferred: [], replies: [] }),
  );
  writeTurnTrace(topic.dir, 'turn_legacy_crash', [{ type: 'tool', id: 'tool_1', name: 'read', status: 'running' }]);
  db.exec('PRAGMA user_version = 8');
  await t.close(true);

  // --check reports the pending v9 step without mutating disk.
  const pending = pendingMigrations({ root: t.home, topicsDir: join(t.home, 'topics') });
  assert.equal(pending.length, 1);
  assert.match(pending[0]!, /外置主题未落位回复草稿/);

  const again = await testHost(t.home);
  ctx.after(() => again.close());
  assert.equal((again.host.runtime.get('store').db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, SCHEMA_VERSION);
  assert.equal(existsSync(join(topic.dir, 'channel.jsonl')), false, 'migrating and reconciling legacy draft never writes local channel.jsonl');
  assert.deepEqual(again.messages.openReplies(), []);
  assert.equal(again.messages.stored('msg_legacy_crash'), undefined);
  const crashed = again.a2a.turns(ID, { turnId: 'turn_legacy_crash' })[0]!;
  assert.equal(crashed.status, 'failed');
  assert.equal(crashed.trace?.parts[0]?.type === 'tool' && crashed.trace.parts[0].status, 'failed');

  const entry = again.host.runtime.get('entry');
  const seen = async (member?: typeof ann) =>
    (await entry.invoke('channel.turns', { id: ID }, member ? { member, topicId: ID } : {}) as { id: string }[]).map(({ id }) => id).sort();
  assert.deepEqual(await seen(), ['turn_legacy_crash', 'turn_legacy_done']);
  assert.deepEqual(await seen(ann), ['turn_legacy_crash', 'turn_legacy_done']);
  assert.deepEqual(await seen(other), []);
});

test('MCP post_message and defer_message follow unified a2a.post and slotless turn boundaries in a remote topic', async (ctx) => {
  const { t, ann, said, setOnSend, mine, ended } = await speaking();
  ctx.after(() => t.close());
  const secret = t.a2a.send({ topicId: mine.id, from: { kind: 'member', id: 'owner' }, content: 'Top secret local floor', targets: [] }).message;
  const [server] = (await runSessionMcp(t.host.runtime, { topicId: ID, member: ann })).filter(({ name }) => name === 'hostlet');
  const callTool = async (name: string, args: object) => {
    const res = await (await fetch(server!.url!, {
      method: 'POST', headers: { ...server!.headers, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    })).json() as { result: { content: { text: string }[]; isError?: boolean } };
    return { text: res.result.content[0]!.text, isError: res.result.isError === true };
  };

  // Start a live slotless turn in ID so defer_message exercises the active slotless path.
  t.a2a.runTurn({ topicId: ID, memberId: ann.id, text: async () => '!slow 400\n!say NO_REPLY' });
  await until(() => t.a2a.live(ID)[0]?.dispatchedAt !== undefined, 'slotless turn running');

  const deferred = await callTool('defer_message', { ids: ['msg_one'] });
  assert.equal(deferred.isError, true);
  assert.match(deferred.text, /不能延后/);

  // gather: true is rejected before reaching remote channel.send.
  const gathered = await callTool('post_message', { content: 'try gather', gather: true });
  assert.equal(gathered.isError, true);
  assert.match(gathered.text, /gather/);
  assert.equal(said.length, 0);

  // Remote colliding message id never leaks local private message text or floor info.
  setOnSend(async (_topicId, args, caller) => {
    said.push({ from: caller.member?.id ?? 'owner', content: String(args.content ?? ''), targets: [...args.targets as string[]] });
    return { message: remoteMessage(secret.id, ID, 'reply over there'), targets: [] };
  });
  const posted = await callTool('post_message', { content: 'reply over there' });
  assert.equal(posted.isError, false);
  assert.match(posted.text, /另一台机器/);
  assert.doesNotMatch(posted.text, /Top secret local floor/);

  // Explicit waiting: true is reported as pending owner confirmation, not delivered.
  setOnSend(async () => ({ waiting: true, targets: [] }));
  const waited = await callTool('post_message', { content: 'needs approval' });
  assert.equal(waited.isError, false);
  assert.match(waited.text, /确认/);

  await until(() => ended.length === 1 && !t.a2a.live(ID).length, 'slotless turn ended');
  assert.equal(ended[0]!.message!.content, '', 'NO_REPLY after independent remote post suppresses narration');
});
