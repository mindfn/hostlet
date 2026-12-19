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

test('topic.updated and members.changed push scoped incremental upsert/remove instead of whole-host replace', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  const topicA = t.topics.create({ title: 'Topic A' });
  const topicB = t.topics.create({ title: 'Topic B' });
  const topicEmpty = t.topics.create({ title: 'Empty Topic' });
  const entry = t.host.runtime.get('entry');
  for (const topic of [topicA, topicB]) {
    const dir = join(topic.dir, 'artifacts');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'doc.md'), 'hello\n');
  }
  const cardA = await entry.invoke('annotations.create', {
    id: topicA.id, resource: topicResource(topicA.id, 'doc.md'), body: 'A note',
  }) as { id: string };
  const cardB = await entry.invoke('annotations.create', {
    id: topicB.id, resource: topicResource(topicB.id, 'doc.md'), body: 'B note',
  }) as { id: string };

  type AnnotationPush = { op: string; items?: Array<{ id: string; topicId: string; readOnly?: boolean }>; ids?: string[] };
  const pushes: AnnotationPush[] = [];
  const snapshot = () => pushes.slice();
  t.watchPush('annotations', (change) => pushes.push(change as AnnotationPush));

  // Archive / unarchive Topic A: only Topic A's card is upserted, never Topic B, never replace
  t.topics.archive(topicA.id);
  assert.equal(pushes.length, 1);
  assert.equal(pushes[0]!.op, 'upsert');
  assert.deepEqual(pushes[0]!.items?.map((c) => [c.id, c.readOnly]), [[cardA.id, true]]);

  pushes.length = 0;
  t.topics.unarchive(topicA.id);
  assert.equal(pushes.length, 1);
  assert.equal(pushes[0]!.op, 'upsert');
  assert.deepEqual(pushes[0]!.items?.map((c) => [c.id, c.readOnly]), [[cardA.id, false]]);

  // Soft-delete Topic A -> remove only Topic A's card; restore -> upsert only Topic A's card
  pushes.length = 0;
  t.topics.remove(topicA.id);
  assert.deepEqual(snapshot(), [{ op: 'remove', ids: [cardA.id] }]);

  pushes.length = 0;
  t.topics.restore(topicA.id);
  assert.equal(pushes.length, 1);
  assert.equal(pushes[0]!.op, 'upsert');
  assert.deepEqual(pushes[0]!.items?.map((c) => c.id), [cardA.id]);

  // Structural update on an empty topic emits zero pushes
  pushes.length = 0;
  t.topics.archive(topicEmpty.id);
  t.topics.remove(topicEmpty.id);
  assert.deepEqual(snapshot(), [], 'structural updates on topics without annotations push nothing');

  // members.changed pushes per-topic upsert (no whole-host replace)
  pushes.length = 0;
  t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  assert.ok(pushes.length >= 2);
  assert.ok(pushes.every((p) => p.op === 'upsert'), 'members.changed uses per-topic upsert, never replace');
  assert.deepEqual(pushes.flatMap((p) => p.items?.map((c) => c.id) ?? []).sort(), [cardA.id, cardB.id].sort());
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
