import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { topicResource } from '../src/core/resource.ts';
// @ts-expect-error plain ESM browser module without declaration file
import { watchList } from '../src/plugins/annotations/console/watch.mjs';
import { testHost } from './helpers.ts';

test('annotations push upsert, remove, and replace in GET /api/annotations shape without annotations.changed', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  const topic = t.topics.create({ title: 'Annotated topic' });
  const entry = t.host.runtime.get('entry');
  const dir = join(topic.dir, 'artifacts');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'doc.md'), 'hello world\n');
  const resource = topicResource(topic.id, 'doc.md');

  const pushes: Array<{ op: string; items?: Array<Record<string, unknown>>; ids?: string[] }> = [];
  let legacy = 0;
  t.watchPush('annotations', (change) => pushes.push(change as typeof pushes[number]));
  t.watchPush('annotations.changed', () => void legacy++);

  const listAll = async () => {
    const res = await fetch(`${t.host.url}/api/annotations?topicId=${topic.id}&scope=all`);
    assert.equal(res.status, 200);
    return (await res.json() as { cards: Array<Record<string, unknown>> }).cards;
  };

  const created = await entry.invoke('annotations.create', {
    id: topic.id, resource, kind: 'review', locator: { text: 'hello' }, body: 'first note',
  }) as Record<string, unknown>;
  assert.deepEqual(pushes.at(-1), { op: 'upsert', items: await listAll() });

  await entry.invoke('annotations.append', { id: topic.id, annotationId: created.id, body: 'follow up' });
  assert.deepEqual(pushes.at(-1), { op: 'upsert', items: await listAll() });

  await entry.invoke('annotations.decide', { id: topic.id, annotationId: created.id, outcome: 'accepted' });
  assert.deepEqual(pushes.at(-1), { op: 'upsert', items: await listAll() });

  await entry.invoke('annotations.remove', { id: topic.id, annotationId: created.id });
  assert.deepEqual(pushes.at(-1), { op: 'remove', ids: [created.id] });
  assert.deepEqual(await listAll(), []);
  assert.equal(legacy, 0, 'legacy annotations.changed signal is no longer emitted');
});

test('watchList applies annotations pushes in place with zero refetches, queues during in-flight reads, and rereads on open', async () => {
  const listeners = new Map<string, Set<(data: unknown) => void>>();
  const listen = (event: string, fn: (data: unknown) => void, signal?: AbortSignal) => {
    let set = listeners.get(event);
    if (!set) listeners.set(event, set = new Set());
    set.add(fn);
    signal?.addEventListener('abort', () => set?.delete(fn), { once: true });
  };
  const emit = (event: string, data: unknown) => {
    for (const fn of listeners.get(event) ?? []) fn(data);
  };

  const card = (id: string, topicId: string, resource: string, at: number, body = id) => ({
    id, topicId, resource, kind: 'comment', excerpt: '', available: true, title: resource,
    readOnly: false, entries: [{ id: 'e_' + id, by: 'owner', role: 'person', body, at }],
    followup: { options: [] },
  });

  let scope = 'topic';
  let reads = 0;
  let pendingList: PromiseWithResolvers<unknown[]> | null = null;
  let serverCards: unknown[] = [card('c1', 'top_a', 'res:1', 100)];
  const applied: Array<Array<{ id: string; body: string }>> = [];
  const controller = new AbortController();

  const reload = watchList({
    list: () => {
      reads++;
      if (pendingList) return pendingList.promise;
      return Promise.resolve(serverCards);
    },
  }, {
    topicId: 'top_a',
    filters: () => ({ scope }),
    lineageIds: () => ['top_parent', 'top_a'],
    signal: controller.signal,
    listen,
    apply(rows: Array<{ id: string; entries: Array<{ body: string }> }>) {
      applied.push(rows.map((r) => ({ id: r.id, body: r.entries[0]!.body })));
    },
    error(err: Error) { throw err; },
  });

  await reload();
  assert.equal(reads, 1);
  assert.deepEqual(applied.at(-1), [{ id: 'c1', body: 'c1' }]);

  // Upsert for same topic updates in place without refetch; unrelated topic ignored in 'topic' scope
  emit('annotations', { op: 'upsert', items: [card('c2', 'top_a', 'res:1', 200), card('c_other', 'top_b', 'res:2', 300)] });
  assert.equal(reads, 1, 'upsert push must not refetch /api/annotations');
  assert.deepEqual(applied.at(-1), [{ id: 'c2', body: 'c2' }, { id: 'c1', body: 'c1' }]);

  // Remove deletes in place without refetch
  emit('annotations', { op: 'remove', ids: ['c1'] });
  assert.equal(reads, 1, 'remove push must not refetch /api/annotations');
  assert.deepEqual(applied.at(-1), [{ id: 'c2', body: 'c2' }]);

  // Scope switch to 'lineage': push during in-flight read is queued and replayed on top of snapshot, never flashing old rows
  scope = 'lineage';
  pendingList = Promise.withResolvers<unknown[]>();
  const switching = reload();
  const countBeforePush = applied.length;
  emit('annotations', { op: 'upsert', items: [card('c_parent', 'top_parent', 'res:p', 500, 'parent live')] });
  assert.equal(applied.length, countBeforePush, 'scope switch does not flash old-scope rows before snapshot arrives');
  pendingList.resolve([card('c2', 'top_a', 'res:1', 200)]);
  pendingList = null;
  await switching;
  assert.equal(reads, 2);
  assert.deepEqual(applied.at(-1), [{ id: 'c_parent', body: 'parent live' }, { id: 'c2', body: 'c2' }]);

  // Reconnect ('open') rereads once
  serverCards = [card('c_re', 'top_a', 'res:1', 600, 'reconnected')];
  emit('open', {});
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(reads, 3, 'open reconnect rereads once');
  assert.deepEqual(applied.at(-1), [{ id: 'c_re', body: 'reconnected' }]);

  controller.abort();
});
