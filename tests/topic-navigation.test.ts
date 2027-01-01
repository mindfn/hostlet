import assert from 'node:assert/strict';
import { test } from 'node:test';
import { testHost } from './helpers.ts';

type Status = { type: 'set'; path: string[]; group: string; values: Record<string, number>; replace?: true };
type Move = { type: 'move'; from: string[]; to: string[] };

test('each status-ready frame carries the current navigation tree version', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  const connect = async () => {
    const controller = new AbortController();
    try {
      const res = await fetch(t.host.url + '/api/events?events=topic.status_ready', {
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(5_000)]),
      });
      assert.equal(res.status, 200);
      let buffer = '';
      for await (const chunk of res.body!.pipeThrough(new TextDecoderStream())) {
        buffer += chunk;
        const match = /^event: topic\.status_ready\ndata: ([^\n]+)\n\n/m.exec(buffer);
        if (match) return JSON.parse(match[1]!);
      }
      assert.fail('the stream closed before topic.status_ready');
    } finally { controller.abort(); }
  };
  const before = t.topics.treeVersion();
  const ready = await connect();
  assert.deepEqual(ready, { ...t.topics.status.version(), treeVersion: before });
  const topic = t.topics.create({ title: 'Created during disconnection' });
  assert.deepEqual(await connect(), { ...t.topics.status.version(), treeVersion: before + 1 });
  t.topics.update(topic.id, { visibility: 'local' });
  assert.deepEqual(await connect(), { ...t.topics.status.version(), treeVersion: before + 2 });
});

test('topic navigation returns one level, searches unloaded topics, and pages by sibling key', async () => {
  const t = await testHost();
  const root = t.topics.create({ title: 'Workspace' });
  const children = Array.from({ length: 84 }, (_, i) => t.topics.create({ title: 'Workspace child ' + i, parentId: root.id, tags: ['Scope'] }));
  const tail = children.at(-1)!;
  t.topics.update(tail.id, { title: '未加载结果', beforeId: children[0]!.id });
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
  assert.equal('rank' in first.next, false, 'navigation cursor drops legacy rank');
  /* Inserting a sibling ahead of the boundary cannot shift a keyset page. */
  const inserted = t.topics.create({ title: 'New head', parentId: root.id });
  t.topics.update(inserted.id, { beforeId: tail.id });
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

test('clearing sidebar counts advances only active owner cursors and sends one sparse update per scope', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  t.config.set('settings', 'owner.handle', 'lang');
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const from = { kind: 'member', id: ann.id } as const;
  const add = (title: string, parentId?: string) => t.topics.create({ title, parentId }).id;
  const root = add('A'), child = add('B', root), leaf = add('C', child), other = add('D');
  const outside = add('Outside', other), archived = add('Archived', root), deleted = add('Trash', root);
  const say = (topicId: string) => t.a2a.send({ topicId, from, content: 'ordinary', targets: [] });
  for (const id of [root, child, leaf, other, outside, archived, deleted]) say(id);
  t.topics.archive(archived);
  t.topics.remove(deleted);

  const mention = t.a2a.send({ topicId: child, from, content: '@lang 请看', targets: ['owner'] }).message;
  t.a2a.send({ topicId: other, from, content: 'also for you', targets: ['owner'] });
  const cards = t.host.runtime.get('cards'), notices = t.host.runtime.get('notices');
  cards.send({ topicId: child, from, card: { kind: 'approval', title: 'approve', by: ann.id, items: [{ title: 'item' }] } });
  cards.send({ topicId: other, from, card: { kind: 'choice', title: 'choose', options: [{ label: 'one' }] } });
  notices.add({ from, key: 'test:keep', text: 'notice' });
  t.topics.saveDraft(child, 0, 'unsent');
  // Let pending delivery wake-ups from the fixtures publish before counting the request's pushes.
  await new Promise<void>(resolve => setImmediate(resolve));
  const unrelated = () => ({
    inbox: t.inbox('owner'), cards: cards.pending(), notices: notices.list(), draft: t.topics.draft(child),
    pending: [child, other].map(id => t.a2a.unread(id)), member: t.a2a.unreadCounts(ann.id),
  });
  const before = structuredClone(unrelated());
  assert.ok(before.inbox.some(item => item.mentioned && item.messageId === mention.id));
  assert.equal(before.cards.length, 2);
  const counts = () => [root, child, leaf, other, archived, deleted].map(id => t.a2a.unreadCount(id, 'owner'));
  const initial = counts();
  assert.ok(initial.every(n => n > 0));

  const events: Status[][] = [];
  t.watchPush('topic.status_changed', payload => events.push((payload as { operations: Status[] }).operations));
  let channelChanges = 0;
  t.host.runtime._listen('channel.updated', () => { channelChanges++; });
  const post = (body: object) => fetch(t.host.url + '/api/topics/read', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  for (const body of [{}, { scope: 'all', id: root }, { scope: 'topic' }, { scope: 'subtree' },
    { scope: 'all', messageId: mention.id }, { scope: 'invalid' }]) assert.equal((await post(body)).status, 400);
  assert.equal((await post({ scope: 'topic', id: archived })).status, 409);
  assert.equal((await post({ scope: 'subtree', id: deleted })).status, 404);
  assert.equal((await post({ scope: 'topic', id: 'missing' })).status, 404);
  assert.deepEqual(counts(), initial);
  assert.equal(events.length, 0);

  const check = async (body: object, changed: string[]) => {
    const version = t.topics.status.version();
    assert.deepEqual(await (await post(body)).json(), { cleared: changed.length });
    assert.equal(events.length, changed.length ? 1 : 0);
    assert.equal(t.topics.status.version().seq, version.seq + events.length);
    const operations = events.pop() ?? [];
    assert.deepEqual(operations.map(op => op.path.at(-1)).sort(), changed.sort());
    for (const op of operations) assert.deepEqual(op, {
      type: 'set', group: 'tree', path: t.topics.path(op.path.at(-1)!).map(topic => topic.id), values: { unread: 0 },
    });
    assert.equal(channelChanges, 0);
    assert.deepEqual(unrelated(), before);
  };
  await check({ scope: 'topic', id: root }, [root]);
  assert.deepEqual(counts(), [0, ...initial.slice(1)]);
  await check({ scope: 'subtree', id: root }, [child, leaf]);
  assert.deepEqual(counts(), [0, 0, 0, ...initial.slice(3)]);
  await check({ scope: 'all' }, [other, outside]);
  await check({ scope: 'all' }, []);
  assert.deepEqual(counts(), [0, 0, 0, 0, ...initial.slice(4)]);
  say(child);
  assert.equal(t.a2a.unreadCount(child, 'owner'), 1);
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

test('rebalancing 81 siblings publishes reorderedParent and repages cleanly across the 80-item boundary', async () => {
  const t = await testHost();
  try {
    const parent = t.topics.create({ title: 'Large' });
    const kids = Array.from({ length: 81 }, (_, i) => t.topics.create({ title: `K${String(i).padStart(2, '0')}`, parentId: parent.id }));
    // Force equal createdAt on kids[0] and kids[1] so moving kids[80] between them triggers a rebalance.
    const { readFileSync, writeFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    for (const k of [kids[0]!, kids[1]!]) {
      const f = join(k.dir, 'topic.json');
      const d = JSON.parse(readFileSync(f, 'utf8'));
      d.createdAt = 1000;
      delete d.order;
      writeFileSync(f, `${JSON.stringify(d, null, 2)}\n`);
    }
    await t.close(true);
    const t2 = await testHost(t.home);
    try {
      const nav = async (body: object) => {
        const res = await fetch(`${t2.host.url}/api/topics/navigation`, {
          method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
        });
        assert.equal(res.status, 200);
        return await res.json() as any;
      };
      const events: any[] = [];
      t2.watchPush('topics.tree', (payload) => events.push(payload));
      const beforeP1 = (await nav({ parents: [{ id: parent.id }] })).pages[0];
      assert.equal(beforeP1.items.length, 80);
      assert.ok(beforeP1.next);
      const secondId = beforeP1.items[1].topic.id;
      const tailId = kids[80]!.id;
      t2.topics.update(tailId, { beforeId: secondId });
      assert.equal(events.at(-1)?.reorderedParent, parent.id);
      const afterP1 = (await nav({ parents: [{ id: parent.id }] })).pages[0];
      const afterP2 = (await nav({ parents: [{ id: parent.id, cursor: afterP1.next }] })).pages[0];
      const allIds = [...afterP1.items, ...afterP2.items].map((r: any) => r.topic.id);
      assert.equal(afterP1.items.length, 80);
      assert.equal(afterP2.items.length, 1);
      assert.equal(new Set(allIds).size, 81);
      assert.equal(allIds[1], tailId);
      assert.equal(allIds[2], secondId);
    } finally {
      await t2.close();
    }
  } finally {
    await t.close(true).catch(() => {});
  }
});
