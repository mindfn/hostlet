import assert from 'node:assert/strict';
import { test } from 'node:test';
import { testHost } from './helpers.ts';

type Status = { type: 'set'; path: string[]; group: string; values: Record<string, number>; replace?: true };
type Move = { type: 'move'; from: string[]; to: string[] };

test('topic navigation returns one level, searches unloaded topics, and pages by sibling key', async () => {
  const t = await testHost();
  const root = t.topics.create({ title: 'Workspace' });
  const children = Array.from({ length: 84 }, (_, i) => t.topics.create({ title: 'Workspace child ' + i, parentId: root.id, tags: ['Scope'] }));
  const tail = children.at(-1)!;
  t.topics.update(tail.id, { title: '未加载结果', pinned: true });
  const request = async (query: object) => {
    const response = await fetch(t.host.url + '/api/topics/navigation', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(query),
    });
    assert.equal(response.status, 200);
    return await response.json();
  };
  const top = await request({});
  assert.ok(top.total >= 85);
  assert.ok(top.pages[0].items.some((row: any) => row.topic.id === root.id && row.hasChildren));
  assert.ok(!top.pages[0].items.some((row: any) => row.topic.id === tail.id));
  const first = (await request({ parents: [{ id: root.id }] })).pages[0];
  assert.equal(first.items.length, 80);
  assert.equal(first.items[0].topic.id, tail.id);
  assert.ok(first.next);
  /* Inserting a sibling ahead of the boundary cannot shift a keyset page. */
  const inserted = t.topics.create({ title: 'New pin', parentId: root.id });
  t.topics.update(inserted.id, { pinned: true });
  const second = (await request({ parents: [{ id: root.id, cursor: first.next }] })).pages[0];
  assert.equal(second.items.length, 4);
  assert.equal(new Set([...first.items, ...second.items].map((row: any) => row.topic.id)).size, 84);
  const hit = await request({ view: 'search', q: '未加载' });
  assert.deepEqual(hit.pages[0].items.map((row: any) => row.topic.id), [tail.id]);
  assert.deepEqual(hit.ancestors.map((row: any) => row.topic.id), [root.id]);
  assert.deepEqual(hit.pages[0].items[0].topic.tags, ['Scope']);
  assert.deepEqual((await request({ view: 'search', q: 'scope' })).pages[0].items, []);
  const byTitle = await request({ view: 'search', q: '  wOrKsPaCe cHiLd  ' });
  assert.equal(byTitle.pages[0].items.length, 80);
  const more = await request({ view: 'search', q: 'workspace child', cursor: byTitle.pages[0].next });
  assert.equal(more.pages[0].items.length, 3);
  const lookup = await request({ view: 'lookup', ids: [tail.id] });
  assert.deepEqual(lookup.items.map((row: any) => row.topic.id), [root.id, tail.id]);
  await t.close();
});

test('the sparse status snapshot and move notifications share a version and preserve archive membership', async () => {
  const t = await testHost();
  const a = t.topics.create({ title: 'A' }), d = t.topics.create({ title: 'D' });
  const b = t.topics.create({ title: 'B', parentId: a.id });
  const c = t.topics.create({ title: 'C', parentId: b.id });
  const older = t.topics.create({ title: 'Archived on its own', parentId: c.id });
  t.a2a.send({ topicId: c.id, from: { kind: 'system', id: 'fixture' }, content: 'a visible unread message', targets: [] });
  t.topics.saveDraft(older.id, 0, 'own draft');
  t.topics.archive(older.id);
  const read = async () => {
    const response = await fetch(t.host.url + '/api/topics/status');
    assert.equal(response.status, 200);
    return await response.json() as { epoch: string; seq: number; operations: Status[] };
  };
  const before = await read();
  const row = (snapshot: Awaited<ReturnType<typeof read>>, topicId: string) => snapshot.operations.find((op) => op.path.at(-1) === topicId);
  assert.deepEqual(row(before, c.id)?.path, [a.id, b.id, c.id]);
  assert.equal(row(before, c.id)?.values.unread, 1);
  assert.equal(row(before, older.id)?.group, 'archive');
  assert.equal(row(before, older.id)?.values.drafts, 1);
  assert.equal(row(before, a.id), undefined);

  const events: { epoch: string; seq: number; operations: (Status | Move)[] }[] = [];
  t.watchPush('topic.status_changed', (payload) => events.push(payload as (typeof events)[number]));
  const { change } = t.topics.updateWithChange(b.id, { parentId: d.id });
  const after = await read();
  assert.equal(after.epoch, before.epoch);
  assert.equal(after.seq, before.seq + 1);
  assert.deepEqual(events[0]!.operations, [{ type: 'move', from: [a.id, b.id], to: [d.id, b.id] }]);
  assert.deepEqual(row(after, older.id)?.path, [d.id, b.id, c.id, older.id]);
  assert.equal(row(after, older.id)?.group, 'archive');
  t.topics.undo(change!.id);
  const undone = await read();
  assert.deepEqual(row(undone, older.id), row(before, older.id));

  const archived = t.topics.archive(a.id)!;
  assert.equal(row(await read(), c.id)?.group, 'archive');
  t.topics.undo(archived.id);
  assert.equal(row(await read(), c.id)?.group, 'tree');
  t.a2a.markRead(c.id, 'owner');
  assert.equal(row(await read(), c.id), undefined);
  const clear = events.flatMap((event) => event.operations).find((op) => op.type === 'set' && op.path.at(-1) === c.id && op.values.unread === 0);
  assert.ok(clear, 'subscribers receive absolute zero even though it disappears from the next snapshot');
  await t.close();
});
