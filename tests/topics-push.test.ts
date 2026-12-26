import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { CollectionChange } from '../src/core/push.ts';
import { testHost, until } from './helpers.ts';

const get = async (t: Awaited<ReturnType<typeof testHost>>, path: string) => (await fetch(`${t.host.url}${path}`)).json();

test('topics push their changed rows, the open overview and the trash in the queries\' shape', async () => {
  const t = await testHost();
  const parent = t.topics.create({ title: 'parent' });
  const child = t.topics.create({ title: 'child', parentId: parent.id });
  const seen: Record<string, unknown[]> = { topics: [], 'topic.about': [], trash: [], 'topics.tree': [] };
  const offs = Object.keys(seen).map((name) => t.watchPush(name, (data) => seen[name]!.push(data)));
  /* A console holds the child's overview and the trash. */
  const about = await get(t, `/api/topics/${child.id}/about`);
  assert.deepEqual(await get(t, '/api/trash'), []);

  t.topics.update(parent.id, { title: 'parent renamed' });
  await until(() => seen['topic.about']!.length > 0, 'the overview push');
  const { summaryVersion: parentSummaryVersion, ...parentRow } = await get(t, `/api/topics/${parent.id}`) as Record<string, unknown>;
  assert.equal(parentSummaryVersion, t.topics.summaryVersion(parent.id));
  assert.deepEqual(JSON.parse(JSON.stringify(seen.topics!.at(-1))), { op: 'upsert', items: [parentRow] }, 'the row is the query data');
  const aboutChange = seen['topic.about']!.at(-1) as CollectionChange<typeof about> & { scope: string };
  assert.equal(aboutChange.scope, child.id);
  assert.deepEqual(JSON.parse(JSON.stringify(aboutChange)), { op: 'replace', scope: child.id, items: [await get(t, `/api/topics/${child.id}/about`)] });
  assert.equal((aboutChange as { items: { path: { title: string }[] }[] }).items[0]!.path[0]!.title, 'parent renamed', 'an ancestor rename moves the child overview');

  const before = seen['topic.about']!.length;
  t.topics.update(parent.id, { title: 'parent renamed' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(seen['topic.about']!.length, before, 'an unchanged overview is not sent again');

  const other = t.topics.create({ title: 'to trash' });
  t.topics.remove(other.id);
  await until(() => seen.trash!.length > 0, 'the trash push');
  const trash = await get(t, '/api/trash');
  assert.deepEqual(trash.map((row: { id: string }) => row.id), [other.id]);
  assert.ok(seen['topics.tree']!.length > 0, 'the tree change follows the row');
  t.topics.purge(other.id);
  await until(() => seen.topics!.some((change) => (change as CollectionChange<unknown>).op === 'remove'), 'the purge');
  assert.deepEqual(seen.topics!.find((change) => (change as CollectionChange<unknown>).op === 'remove'), { op: 'remove', ids: [other.id] });
  for (const off of offs) off();
  await t.close();
});

test('a summary.md written on disk moves the overview; a touch moves neither the capabilities nor the trash', async () => {
  const t = await testHost();
  const topic = t.topics.create({ title: 'on disk' });
  const seen: Record<string, unknown[]> = { 'topic.about': [], 'topic.caps': [], trash: [] };
  const offs = Object.keys(seen).map((name) => t.watchPush(name, (data) => seen[name]!.push(data)));
  await get(t, `/api/topics/${topic.id}/about`);
  await get(t, `/api/topics/${topic.id}/caps`);
  await get(t, '/api/trash');
  t.topics.touch(topic.id);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(seen['topic.caps']!.length + seen.trash!.length, 0, 'a touch leaves capabilities and the trash alone');
  const { writeFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  writeFileSync(join(t.topics.get(topic.id)!.dir, 'summary.md'), 'written by hand\n');
  t.host.runtime.emit('resource.changed', { topicId: topic.id, resource: `res:topic/${topic.id}/summary.md`, kind: 'updated' });
  await until(() => (seen['topic.about']!.at(-1) as { items?: { summary: string }[] } | undefined)?.items?.[0]?.summary === 'written by hand', 'the overview push');
  for (const off of offs) off();
  await t.close();
});
