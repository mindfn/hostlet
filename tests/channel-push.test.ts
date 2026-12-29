import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mention, testHost, until } from './helpers.ts';

test('a topic\'s unread messages, queued retries and running turns\' cursors are pushed in channel.state\'s shape', async () => {
  const t = await testHost();
  t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const topic = t.topics.create({ title: 'channel push' });
  const pushes: Array<{ event: string; data: { op: string; scope: string; items: unknown[] } }> = [];
  const offs = ['channel.unread', 'channel.retries', 'channel.live', 'channel.updated'].map((event) =>
    t.watchPush(event, (data) => pushes.push({ event, data: data as { op: string; scope: string; items: unknown[] } })));
  const state = async () => await (await fetch(`${t.host.url}/api/topics/${topic.id}/state`)).json() as {
    unread: unknown[]; queuedRetries: unknown[]; live: Array<{ messageId: string; turnId: string; delivered: string[]; read: string[]; unclaimed: string[] }>;
  };
  const last = (event: string) => pushes.filter((p) => p.event === event && p.data.scope === topic.id).at(-1)?.data;

  t.a2a.hold(true);
  t.say(topic.id, `${mention('ann')} hello`);
  await until(() => (last('channel.unread')?.items.length ?? 0) > 0, 'the unread message to be pushed');
  assert.deepEqual(last('channel.unread'), { op: 'replace', scope: topic.id, items: (await state()).unread });

  t.a2a.hold(false);
  await until(() => t.a2a.live(topic.id).length === 0 && t.a2a.turns(topic.id).length === 1, 'the turn to end');
  const reply = t.messages.page(topic.id).at(-1)!;
  await until(() => {
    const items = last('channel.unread')?.items as Array<{ memberId: string; messageId: string }> | undefined;
    return items?.length === 1 && items[0]?.memberId === 'owner' && items[0]?.messageId === reply.id;
  }, 'the owner reply unread to be pushed');
  t.a2a.markRead(topic.id, 'owner', reply.id);
  await until(() => last('channel.unread')?.items.length === 0, 'the read to be pushed');
  const now = await state();
  assert.deepEqual(last('channel.unread')!.items, now.unread);
  assert.deepEqual(last('channel.live')!.items, now.live.map(({ messageId, turnId, delivered, read, unclaimed }) => ({ messageId, turnId, delivered, read, unclaimed })));
  assert.ok(pushes.some((p) => p.event === 'channel.live' && p.data.items.length === 1), 'a running turn\'s cursors were pushed');
  assert.ok(pushes.every((p) => p.event !== 'channel.updated'), 'the bare channel.updated signal is no longer sent to consoles');
  for (const event of ['channel.unread', 'channel.retries', 'channel.live']) {
    const sent = pushes.filter((p) => p.event === event).map((p) => JSON.stringify(p.data));
    sent.forEach((data, i) => assert.notEqual(data, sent[i - 1], `${event} does not send the same list twice in a row`));
  }
  for (const off of offs) off();
  await t.close();
});

test('channel.state and channel.recent track host recentContacts across >50-message pages, deletions, dismissals, and roster updates', async () => {
  let pluginCtx!: import('../src/runtime/runtime.ts').Ctx;
  const t = await testHost(undefined, [{ name: 'recent-probe', start(ctx) { pluginCtx = ctx; } }]);
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const ben = t.members.save({ name: 'Ben', handle: 'ben', adapter: 'echo' });
  t.config.set('settings', 'a2a.defaultMember', ann.id);
  const topic = t.topics.create({ title: 'paged recent', visibility: 'local' });
  const friend = { kind: 'external' as const, id: 'recent-probe:friend', name: 'Friend', handle: 'friend', canReceive: true };
  pluginCtx.get('members').registerChannel(pluginCtx, {
    members: (id) => id === topic.id ? [friend] : [],
    async invoke() {},
  });

  const pushes: Array<{ op: string; scope: string; items: string[] }> = [];
  const off = t.watchPush('channel.recent', (data) => pushes.push(data as { op: string; scope: string; items: string[] }));
  const ownerState = async () => await (await fetch(`${t.host.url}/api/topics/${topic.id}/state`)).json() as {
    recentContacts?: string[];
  };
  const lastRecent = () => pushes.filter((p) => p.scope === topic.id).at(-1);

  try {
    // 1. Initial empty topic -> recentContacts is [] for owner, omitted for agent callers.
    assert.deepEqual((await ownerState()).recentContacts, []);
    const agentState = await t.host.runtime.get('entry').invoke('channel.state', { id: topic.id }, { member: ann, topicId: topic.id }) as Record<string, unknown>;
    assert.equal('recentContacts' in agentState, false, 'agents never receive owner recentContacts');

    // 2. Owner addresses external friend, then 55 non-owner messages bury it past the first 50-message page.
    t.a2a.hold(true);
    t.a2a.send({ topicId: topic.id, from: { kind: 'member', id: 'owner' }, content: `${mention('friend')} hi friend` });
    for (let i = 0; i < 55; i++) {
      t.messages.publish({ topicId: topic.id, from: { kind: 'member', id: ann.id }, content: `filler ${i}`, to: ['owner'] });
    }
    const page = await (await fetch(`${t.host.url}/api/topics/${topic.id}/messages?limit=50`)).json() as Array<{ from: { id: string } }>;
    assert.equal(page.length, 50);
    assert.equal(page.some((m) => m.from.id === 'owner'), false, 'first page of 50 no longer contains owner message');
    assert.deepEqual((await ownerState()).recentContacts, [friend.id], 'owner state still returns historical external contact');

    // Sending without @ delivers to friend (public) — matching recentContacts.
    const follow = t.a2a.send({ topicId: topic.id, from: { kind: 'member', id: 'owner' }, content: 'follow up' });
    assert.deepEqual(follow.targets, [friend.id]);
    assert.equal(follow.message.visibility, undefined);

    // 3. Owner switches to Ben -> channel.recent pushes [ben.id]; deleting that message restores [friend.id].
    const toBen = t.a2a.send({ topicId: topic.id, from: { kind: 'member', id: 'owner' }, content: `${mention('ben')} check this` }).message;
    await until(() => JSON.stringify(lastRecent()?.items) === JSON.stringify([ben.id]), 'channel.recent to push Ben');
    t.messages.remove(toBen.id, 'owner');
    await until(() => JSON.stringify(lastRecent()?.items) === JSON.stringify([friend.id]), 'channel.recent to restore Friend after delete');

    // 4. Silent NO_REPLY from Ann dismisses input and reverts channel.recent back to [friend.id].
    t.a2a.hold(false);
    t.a2a.send({ topicId: topic.id, from: { kind: 'member', id: 'owner' }, content: `${mention('ann')}\n!say NO_REPLY` });
    await until(() => t.a2a.live(topic.id).length === 0 && t.a2a.turns(topic.id).length === 1, 'Ann silent turn to settle');
    await until(() => JSON.stringify((lastRecent() ?? { items: [] }).items) === JSON.stringify([friend.id]),
      'dismissed silent input reverts channel.recent');
    assert.deepEqual((await ownerState()).recentContacts, [friend.id], 'dismissed silent input does not steal recentContacts');

    // 5. Disabling the recent contact triggers members.changed -> recentPush.sync() pushes [].
    t.members.save({ id: ben.id, enabled: true });
    t.a2a.hold(true);
    t.a2a.send({ topicId: topic.id, from: { kind: 'member', id: 'owner' }, content: `${mention('ben')} ping` });
    await until(() => JSON.stringify(lastRecent()?.items) === JSON.stringify([ben.id]), 'channel.recent to switch to Ben');
    t.members.save({ id: ben.id, enabled: false });
    await until(() => JSON.stringify(lastRecent()?.items) === JSON.stringify([friend.id]), 'disabling Ben falls back to Friend via sync');
  } finally {
    off();
    await t.close();
  }
});
