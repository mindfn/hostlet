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

test('a scoped collection sends the newest whole list per scope, drops an older read that returns later, and skips a repeat', async () => {
  const t = await testHost();
  const push = t.host.runtime.get('push');
  const pending: Array<{ scope: string; resolve: (items: string[]) => void }> = [];
  const lists = push.scoped<string>('scoped.test', {
    list: (scope) => new Promise<string[]>((resolve) => pending.push({ scope, resolve })),
  });
  const sent: unknown[] = [];
  const off = t.watchPush('scoped.test', (data) => sent.push(data));
  const older = lists.replace('a');
  const newer = lists.replace('a');
  const other = lists.replace('b');
  pending[1]!.resolve(['new']);
  pending[2]!.resolve(['b']);
  pending[0]!.resolve(['old']);
  await Promise.all([older, newer, other]);
  const again = lists.replace('a');
  pending[3]!.resolve(['new']);
  await again;
  lists.upsert('a', ['x']);
  const after = lists.replace('a');
  pending[4]!.resolve(['new']);
  await after;
  off();
  assert.deepEqual(sent, [
    { op: 'replace', scope: 'a', items: ['new'] },
    { op: 'replace', scope: 'b', items: ['b'] },
    { op: 'upsert', scope: 'a', items: ['x'] },
    { op: 'replace', scope: 'a', items: ['new'] },
  ]);
  await t.close();
});
