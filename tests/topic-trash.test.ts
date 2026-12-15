import assert from 'node:assert/strict';
import { existsSync, readFileSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Events } from '../src/runtime/runtime.ts';
import { mention, testHost } from './helpers.ts';

const DAY = 86_400_000;

test('only the root update describes a committed trash change for the whole batch', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  const root = t.topics.create({ title: 'Project' });
  const child = t.topics.create({ title: 'Review', parentId: root.id });
  const ids = [root.id, child.id];
  const changes: { id: string; topics: string[]; deleted: boolean[] }[] = [];
  t.host.runtime._listen('topic.updated', (event) => {
    const { topic, trashChanged } = event as Events['topic.updated'];
    if (trashChanged) changes.push({ id: topic.id, topics: trashChanged, deleted: trashChanged.map((id) => t.topics.get(id)!.deletedAt !== null) });
  });

  t.topics.touch(child.id);
  const removal = t.topics.remove(root.id);
  t.topics.touch(child.id);
  t.topics.undo(removal.id);
  t.topics.touch(root.id);
  assert.deepEqual(changes, [
    { id: root.id, topics: ids, deleted: [true, true] },
    { id: root.id, topics: ids, deleted: [false, false] },
  ]);
});

test('deletion batches at the same instant can be undone separately and a repeated deletion gets a new batch', async ({ mock }) => {
  const t = await testHost();
  const existing = t.topics.list().map(({ id }) => id);
  const root = t.topics.create({ title: '项目', summary: '实施记录' });
  const child = t.topics.create({ title: '方案', parentId: root.id });
  const older = t.topics.create({ title: '旧草案', parentId: root.id });
  const other = t.topics.create({ title: '无关主题' });
  const now = Date.now();
  const time = mock.method(Date, 'now', () => now);
  t.topics.remove(older.id);
  const batch = t.topics.remove(root.id);
  const unrelated = t.topics.remove(other.id);
  assert.deepEqual(batch.affected, [root.id, child.id]);
  assert.deepEqual(unrelated.affected, [other.id]);

  const trash = new Map(t.topics.trash().map((row) => [row.id, row]));
  assert.deepEqual(trash.get(root.id), {
    id: root.id, title: '项目', parentId: null, deletedAt: now, archivedAt: null, tags: [],
    originalPath: '项目', batchRoot: root.id, underCount: 1, summary: '实施记录', expiresAt: now + 30 * DAY,
  });
  assert.equal(trash.get(child.id)!.originalPath, '项目 › 方案');
  assert.equal(trash.get(child.id)!.batchRoot, root.id);
  assert.equal(trash.get(older.id)!.batchRoot, older.id);
  t.topics.undo(batch.id);
  assert.deepEqual(t.topics.list().map((one) => one.id).sort(), [...existing, root.id, child.id].sort());
  const again = t.topics.remove(root.id);
  assert.notEqual(again.id, batch.id);
  assert.throws(() => t.topics.undo(batch.id), { status: 409 });
  t.topics.undo(again.id);
  assert.equal(t.topics.get(child.id)!.parentId, root.id);
  assert.deepEqual(new Set(t.topics.trash().map((one) => one.id)), new Set([other.id, older.id]));
  time.mock.restore();
  await t.close();
});

test('restore keeps the same-batch descendants and uses the top level when the former position is unavailable', async () => {
  const t = await testHost();
  const parent = t.topics.create({ title: '归档后的父主题' });
  const item = t.topics.create({ parentId: parent.id });
  const child = t.topics.create({ parentId: item.id });
  t.topics.remove(item.id);
  t.topics.archive(parent.id);
  const moved = t.topics.restore(item.id);
  assert.deepEqual(moved.restored, [item.id, child.id]);
  assert.equal(moved.topic.parentId, null);
  assert.equal(moved.movedToRoot, true);
  assert.match(moved.reason!, /原父主题已归档/);
  assert.equal(child.parentId, item.id);

  const deletedParent = t.topics.create({});
  const contained = t.topics.create({ parentId: deletedParent.id });
  t.topics.remove(deletedParent.id);
  assert.match(t.topics.restore(contained.id).reason!, /原父主题仍在垃圾桶/);
  assert.equal(contained.parentId, null);
  assert.equal(t.topics.trash().find((row) => row.id === deletedParent.id)!.underCount, 0);

  const high = t.topics.create({});
  const level = t.topics.create({ parentId: high.id });
  const tooDeep = t.topics.create({ parentId: level.id });
  t.topics.remove(tooDeep.id);
  t.config.set('settings', 'topics.maxDepth', 2);
  assert.match(t.topics.restore(tooDeep.id).reason!, /2 层上限/);
  assert.equal(tooDeep.parentId, null);
  await t.close();
});

test('purge is restricted to the trash and clears topic files, messages, drafts, notes and schedule records', async () => {
  const t = await testHost();
  const entry = t.host.runtime.get('entry');
  const root = t.topics.create({ title: '将清理', summary: '一份摘要' });
  const child = t.topics.create({ parentId: root.id });
  const keep = t.topics.create({ title: '保留数据' });
  const member = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  t.a2a.hold(true);
  const schedule = (topicId: string) => entry.invoke('schedule.create', {
    topicId, op: 'channel.send', args: { id: topicId, targets: [member.id], content: '测试日程' }, when: { kind: 'once', at: Date.now() + DAY },
  }) as Promise<{ id: string }>;
  for (const topic of [child, keep]) {
    const task = await schedule(topic.id);
    await entry.invoke('schedule.run', { id: task.id });
  }
  const msg = t.messages.publish({ topicId: root.id, from: { kind: 'member', id: 'owner' }, content: `${mention(member.handle)} 一条旧消息` });
  const memory = t.host.runtime.implementations('memory')[0]!.value;
  const note = t.host.runtime.get('notes').add({ topicId: child.id, who: '我', text: '需要清理的笔记' });
  assert.ok((await memory.search('需要清理的笔记')).hits.some((hit) => hit.id === note.id));
  t.topics.saveDraft(root.id, 0, '楼内草稿', { replyTo: msg.id });
  writeFileSync(join(keep.dir, 'artifacts', 'keep.txt'), 'keep');
  symlinkSync(join(keep.dir, 'artifacts'), join(child.dir, 'tmp', 'linked'), 'dir');

  // The independently deleted descendant must also be purged if the parent is purged.
  t.topics.remove(child.id);
  t.topics.remove(root.id);
  const preview = await entry.invoke('topics.trash_preview', { id: root.id }) as { summary: string; messages: { content: string }[] };
  assert.deepEqual([preview.summary, preview.messages[0]!.content], ['一份摘要', '@ann 一条旧消息']);
  assert.deepEqual(t.a2a.live(root.id), []);
  assert.throws(() => t.topics.purge(keep.id), { status: 409 });

  const events: string[][] = [];
  t.host.runtime._listen('topic.purged', (event) => events.push((event as { topicIds: string[] }).topicIds));
  const purged = await entry.invoke('topics.purge', { id: root.id }) as { topicIds: string[] };
  assert.deepEqual(new Set(purged.topicIds), new Set([root.id, child.id]));
  assert.deepEqual(events, [purged.topicIds]);
  assert.equal(t.topics.get(root.id), undefined);
  assert.equal(existsSync(root.dir) || existsSync(child.dir), false);
  assert.equal(readFileSync(join(keep.dir, 'artifacts', 'keep.txt'), 'utf8'), 'keep');
  assert.equal(t.messages.get(msg.id), undefined);
  const { db } = t.host.runtime.get('store');
  assert.deepEqual(db.prepare('SELECT reply_to FROM drafts WHERE topic_id = ?').all(root.id), []);
  assert.equal(await memory.get(note.id), undefined);
  assert.ok(!(await memory.search('需要清理的笔记')).hits.some((hit) => hit.id === note.id));
  for (const file of ['tasks.json', 'runs.jsonl']) {
    const data = readFileSync(join(t.home, 'plugins', 'schedule', file), 'utf8');
    assert.ok(data.includes(keep.id));
    assert.ok(!data.includes(child.id));
  }

  const link = t.topics.create({});
  t.topics.remove(link.id);
  renameSync(link.dir, join(t.home, 'removed-topic-fixture'));
  symlinkSync(keep.dir, link.dir, 'dir');
  assert.throws(() => t.topics.purge(link.id), { status: 409 });
  assert.equal(existsSync(keep.dir), true);
  await t.close();
});

test('startup and running sweeps purge only expired deleted topics and can be disabled', async ({ mock }) => {
  const t = await testHost();
  const parent = t.topics.create({ title: '较早删除的父主题' });
  const recent = t.topics.create({ parentId: parent.id });
  const archived = t.topics.create({});
  const now = Date.now();
  t.topics.remove(recent.id);
  const time = mock.method(Date, 'now', () => now - 31 * DAY);
  t.topics.archive(archived.id);
  t.topics.remove(parent.id);
  time.mock.restore();

  t.config.set('settings', 'topics.trashKeepDays', 0);
  t.topics.purgeExpired();
  assert.equal(existsSync(parent.dir), true);
  assert.equal(t.topics.trash()[0]!.expiresAt, null);
  t.config.set('settings', 'topics.trashKeepDays', 30);
  await t.close(true);

  const reopened = await testHost(t.home);
  assert.equal(existsSync(parent.dir), false);
  assert.equal(reopened.topics.isArchived(archived.id), true);
  assert.deepEqual(reopened.topics.trash().map((row) => row.id), [recent.id]);
  const moved = reopened.topics.restore(recent.id);
  assert.equal(moved.topic.parentId, null);
  assert.match(moved.reason!, /原父主题已彻底删除/);
  const elapsed = reopened.topics.remove(recent.id);
  const clock = mock.method(Date, 'now', () => elapsed.at + 31 * DAY);
  reopened.topics.purgeExpired();
  clock.mock.restore();
  assert.equal(existsSync(recent.dir), false);
  assert.equal(existsSync(archived.dir), true);
  await reopened.close();
});
