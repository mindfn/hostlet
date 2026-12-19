import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { CollectionChange } from '../src/core/push.ts';
import type { InstanceInfo } from '../src/core/instances.ts';
import { mention, testHost, until } from './helpers.ts';

test('instances push only the rows that changed, in the shape GET /api/instances returns, and remove them by key', async () => {
  const t = await testHost();
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const topic = t.topics.create({ title: 'instances push' });
  const changes: CollectionChange<InstanceInfo>[] = [];
  const shown: InstanceInfo[][] = [];
  const off = t.watchPush('instances', (data) => {
    changes.push(data as CollectionChange<InstanceInfo>);
    shown.push(t.instances.list());
  });
  t.say(topic.id, `${mention('ann')} hello`);
  await until(() => t.a2a.live(topic.id).length === 0 && t.instances.list().some((i) => i.topicId === topic.id && !i.busy), 'the turn to end');
  await t.instances.stop({ topicId: topic.id, memberId: ann.id }, { force: false });
  off();

  assert.ok(changes.length > 0);
  for (const [n, change] of changes.entries()) {
    assert.ok(change.op === 'upsert' || change.op === 'remove', `change ${n} is ${change.op}`);
    if (change.op === 'upsert') {
      assert.ok(change.items.length > 0, 'an upsert is never empty');
      for (const item of change.items) assert.deepEqual(item, shown[n]!.find((i) => i.topicId === item.topicId && i.memberId === item.memberId));
    } else assert.ok(change.ids.length > 0, 'a remove is never empty');
  }
  const upserts = changes.flatMap((c) => c.op === 'upsert' ? c.items.map((i) => JSON.stringify(i)) : []);
  assert.equal(new Set(upserts).size, upserts.length, 'an unchanged row is not pushed again');
  assert.deepEqual(changes.at(-1), { op: 'remove', ids: [`${topic.id}:${ann.id}`] });
  const listed = await (await fetch(`${t.host.url}/api/instances`)).json();
  assert.deepEqual(listed, t.instances.list());
  await t.close();
});
