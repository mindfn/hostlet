import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { mention, testHost, until } from './helpers.ts';

test('archive batches keep their original place and can be restored and undone independently', async ({ mock }) => {
  const t = await testHost();
  const parent = t.topics.create({ title: '项目' });
  const root = t.topics.create({ title: '完成的工作', parentId: parent.id });
  const child = t.topics.create({ title: '方案', parentId: root.id });
  const separate = t.topics.create({ title: '先归档的草案', parentId: root.id });
  const peer = t.topics.create({ title: '另一项工作' });
  const legacy = t.topics.create({ title: '早期主题' });

  const now = Date.now();
  const time = mock.method(Date, 'now', () => now);
  t.topics.archive(separate.id);
  const batch = t.topics.archive(root.id)!;
  const elsewhere = t.topics.archive(peer.id)!;
  time.mock.restore();
  assert.deepEqual(batch.affected, [root.id, child.id]);
  assert.deepEqual(elsewhere.affected, [peer.id]);
  assert.deepEqual([root.archivedAt, child.archivedAt, separate.archivedAt, peer.archivedAt], [now, now, now, now]);
  assert.deepEqual(t.topics.path(child.id).map((one) => one.id), [parent.id, root.id, child.id]);
  assert.throws(() => t.topics.create({ parentId: root.id }), { status: 409 });
  assert.throws(() => t.topics.update(legacy.id, { parentId: root.id }), { status: 409 });
  assert.throws(() => t.topics.update(child.id, { title: '改标题' }), { status: 409 });
  assert.throws(() => t.topics.setSummary(child.id, '改摘要'), { status: 409 });
  assert.throws(() => t.topics.unarchive(child.id), /请先取消它的归档/);

  const restored = t.topics.unarchive(root.id)!;
  assert.deepEqual(restored.affected, [root.id, child.id]);
  assert.deepEqual([root.archivedAt, child.archivedAt, separate.archivedAt, peer.archivedAt], [null, null, now, now]);
  t.topics.undo(restored.id);
  assert.deepEqual([root.archivedAt, child.archivedAt], [now, now]);
  t.topics.undo(elsewhere.id);
  assert.equal(peer.archivedAt, null);
  assert.deepEqual([root.archivedAt, child.archivedAt, separate.archivedAt], [now, now, now]);

  const entry = t.host.runtime.get('entry');
  const tree = String(await entry.say('topics.list', {}, {}));
  const [visible, archived] = tree.split('\n已归档\n');
  assert.ok(visible?.includes(peer.id) && !visible.includes(root.id));
  assert.ok(archived?.includes('项目 › 完成的工作 › 方案') && !archived.includes(peer.id));

  t.topics.remove(separate.id);
  t.topics.undo(t.topics.log(1)[0]!.id);
  assert.equal(t.topics.isArchived(separate.id), true, 'restoring a deleted topic keeps its archive status');
  const file = join(legacy.dir, 'topic.json');
  const { archivedAt: _archive, ...stored } = JSON.parse(readFileSync(file, 'utf8'));
  writeFileSync(file, JSON.stringify(stored));
  await t.close(true);

  const reopened = await testHost(t.home);
  assert.equal(reopened.topics.get(legacy.id)!.archivedAt, null, 'an old topic with no archive field is active');
  assert.equal(reopened.topics.get(root.id)!.archivedAt, now);
  assert.deepEqual(reopened.topics.unarchive(root.id)!.affected, [root.id, child.id]);
  assert.equal(reopened.topics.isArchived(separate.id), true);
  await reopened.close();
});

test('archiving cancels live turns, stops idle instances and jobs, and refuses new work', async () => {
  const t = await testHost();
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const root = t.topics.create({ title: '进行中' });
  const child = t.topics.create({ title: '做完了', parentId: root.id });
  t.say(child.id, `${mention('ann')} 先读这个`);
  await until(() => t.instances.list().some((instance) => instance.topicId === child.id && !instance.busy), 'an idle child instance');

  t.say(root.id, `${mention('ann')} 工作中\n!slow 1000`);
  await until(() => t.instances.list().some((instance) => instance.topicId === root.id && instance.busy), 'a running parent instance');
  const turn = t.a2a.live(root.id)[0]!;
  const background = t.host.runtime.get('background');
  const command = 'node -e "setTimeout(() => {}, 30000)"';
  const job = background.start({ topicId: child.id, memberId: ann.id, command });
  const placeholder = t.messages.page(child.id).find((message) => message.from.id === 'background')!;
  assert.match(placeholder.content, /^后台命令/);
  t.a2a.hold(true);
  const unread = t.a2a.send({ topicId: child.id, from: { kind: 'system', id: 'tester' }, targets: ['owner', ann.id], content: '尚未读的提醒' }).message;
  assert.ok(t.inbox('owner').some((one) => one.messageId === unread.id));

  const post = (id: string, suffix: string, body: object = {}) => fetch(`${t.host.url}/api/topics/${id}/${suffix}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  assert.equal((await post(root.id, 'archive')).status, 200);
  await until(() => t.instances.list().length === 0 && !background.get(job), 'the whole subtree to stop');
  const closed = t.messages.get(turn.messageId)!;
  assert.equal(closed.status, 'canceled');
  assert.match(closed.terminal?.reason ?? '', /主题已归档/);
  assert.deepEqual(t.inbox('owner'), []);
  assert.equal((await post(child.id, 'messages', { content: '@ann 再做一次' })).status, 409);
  assert.throws(() => t.messages.publish({ topicId: child.id, from: { kind: 'system', id: 'tester' }, content: '新消息' }), { status: 409 });
  assert.equal((await post(root.id, `turns/${closed.id}/retry`, { turnId: turn.turnId })).status, 409);
  assert.equal((await post(child.id, 'read-now', { memberId: ann.id })).status, 409);
  assert.throws(() => background.start({ topicId: child.id, memberId: ann.id, command }), { status: 409 });
  await assert.rejects(t.instances.send(child.id, ann.id, { turnId: 'closed', text: 'should not run' }, () => true), { status: 409 });
  assert.equal((await fetch(`${t.host.url}/api/topics/${child.id}/messages`)).status, 200);
  /* What is left to do in it is said by each operation itself, those of plugins too. */
  const { ops } = await (await fetch(`${t.host.url}/api/topics/${child.id}/ops`)).json() as { ops: string[] };
  const left = ['channel.messages', 'topics.unarchive', 'topics.remove', 'channel.read', 'files.reveal', 'works.observe'];
  assert.deepEqual(left.filter((name) => !ops.includes(name)), []);
  assert.deepEqual(['channel.send', 'topics.archive', 'topics.update', 'works.act', 'files.mkdir'].filter((name) => ops.includes(name)), []);
  t.a2a.hold(false);
  assert.deepEqual(t.a2a.live(child.id), []);
  const reports = t.messages.page(child.id).filter((message) => message.from.id === 'background');
  assert.deepEqual(reports.map(({ id, to }) => ({ id, to })), [{ id: placeholder.id, to: [] }]);
  assert.match(reports[0]!.content, /^后台任务被停止/);
  await t.close();
});
