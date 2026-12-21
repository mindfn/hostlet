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
