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
    assert.ok(change.op === 'upsert' || change.op === 'remove' || (n === 0 && change.op === 'replace'), `change ${n} is ${change.op}`);
    if (change.op === 'replace') assert.deepEqual(change.items, shown[n]);
    else if (change.op === 'upsert') {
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

test('sync sends only what differs from the last push, once per tick, starting from a whole list', async () => {
  const t = await testHost();
  const push = t.host.runtime.get('push');
  let rows = [{ id: 'a', n: 1 }, { id: 'b', n: 1 }];
  let reads = 0;
  const diffs: unknown[] = [];
  const pushed = push.collection<{ id: string; n: number }>('sync.test', {
    list: () => { reads++; return rows.map((row) => ({ ...row })); },
    key: (row) => row.id,
    synced: (diff) => diffs.push(diff),
  });
  const sent: unknown[] = [];
  const off = t.watchPush('sync.test', (data) => sent.push(data));
  const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
  pushed.sync();
  await tick();
  assert.deepEqual(sent, [{ op: 'replace', items: rows }], 'nothing is known to be sent yet, so the whole list goes');
  sent.length = 0; reads = 0;
  rows = [{ id: 'a', n: 2 }, { id: 'c', n: 1 }];
  pushed.sync(); pushed.sync(); pushed.sync();
  await tick();
  assert.equal(reads, 1, 'calls within one tick read once');
  assert.deepEqual(sent, [{ op: 'remove', ids: ['b'] }, { op: 'upsert', items: [{ id: 'a', n: 2 }, { id: 'c', n: 1 }] }]);
  assert.deepEqual(diffs.at(-1), { upserted: [{ id: 'a', n: 2 }, { id: 'c', n: 1 }], removed: [{ id: 'b', n: 1 }] });
  sent.length = 0;
  pushed.sync();
  await tick();
  assert.deepEqual(sent, [], 'an equal list sends nothing');
  pushed.upsert([{ id: 'd', n: 1 }]);
  rows = [...rows, { id: 'd', n: 1 }];
  pushed.sync();
  await tick();
  assert.deepEqual(sent, [{ op: 'upsert', items: [{ id: 'd', n: 1 }] }], 'a direct upsert counts as sent');
  assert.throws(() => push.collection('sync.nokey', { list: () => [] }).sync());
  off();
  await t.close();
});

test('a sync still queued from a plugin run that has stopped or reloaded reads and sends nothing', async () => {
  const t = await testHost();
  const runtime = t.host.runtime;
  const runs: Array<{ pushed: import('../src/core/push.ts').Collection<{ id: string }>; reads: number }> = [];
  await runtime.load({
    name: 'sync-owner',
    start(ctx) {
      const run = { reads: 0 } as (typeof runs)[number];
      run.pushed = ctx.get('push').collection('sync.owner', { list: () => { run.reads++; return [{ id: String(runs.length) }]; }, key: (row) => row.id });
      runs.push(run);
    },
  });
  const sent: unknown[] = [];
  const off = t.watchPush('sync.owner', (data) => sent.push(data));
  const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
  await runtime.reload('sync-owner');
  runs[0]!.pushed.sync();
  runs[1]!.pushed.sync();
  await tick();
  assert.equal(runs[0]!.reads, 0, 'the stopped run is not read');
  assert.deepEqual(sent, [{ op: 'replace', items: [{ id: '2' }] }]);
  await runtime.disable('sync-owner');
  runs[1]!.pushed.sync();
  await tick();
  assert.equal(sent.length, 1, 'a disabled plugin sends nothing');
  off();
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

test('a scoped sync can be narrowed to some scopes, and narrowed syncs within one tick add up', async () => {
  const t = await testHost();
  const push = t.host.runtime.get('push');
  const reads: string[] = [];
  let version = 0;
  const lists = push.scoped<string>('scoped.narrow', { list: (scope) => { reads.push(scope); return [scope + version]; } });
  for (const scope of ['t1/a', 't1/b', 't2/a', 't3/a']) await lists.read(scope);
  reads.length = 0;
  version = 1;
  lists.sync((scope) => scope.startsWith('t1/'));
  lists.sync((scope) => scope === 't2/a');
  await until(() => reads.length === 3, 'the narrowed scopes to be read');
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(reads.sort(), ['t1/a', 't1/b', 't2/a'], 't3 is not read again');
  reads.length = 0;
  version = 2;
  lists.sync((scope) => scope === 't3/a');
  lists.sync();
  await until(() => reads.length === 4, 'every scope after an unnarrowed sync');
  await t.close();
});
