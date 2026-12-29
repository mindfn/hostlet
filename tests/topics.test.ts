import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, rmdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { basename, join, sep } from 'node:path';
import { test } from 'node:test';
import { topicText } from '../src/sdk/topic-text.ts';
import type { Topic } from '../src/core/types.ts';
import type { TopicAbout } from '../src/core/topics.ts';
import { mention, runTurnInit, testHost, until } from './helpers.ts';

test('a requested topic id cannot overwrite an existing path and can be retried after an initialization failure', async (suite) => {
  const t = await testHost();
  suite.after(() => t.close());
  const root = join(t.home, 'topics');
  const occupied = join(root, 'top_occupied');
  writeFileSync(occupied, 'keep me');
  assert.throws(() => t.topics.create({ id: 'top_occupied' }), { status: 409 });
  assert.equal(readFileSync(occupied, 'utf8'), 'keep me');

  const log = join(root, 'tree-log.jsonl');
  t.topics.create({ title: 'Ensure the tree log exists' });
  renameSync(log, `${log}.bak`);
  mkdirSync(log);
  const id = 'top_retry';
  try {
    assert.throws(() => t.topics.create({ id, summary: 'incomplete' }));
    assert.equal(t.topics.get(id), undefined);
    assert.equal(t.topics.children(null).some((topic) => !topic || topic.id === id), false);
    assert.equal(existsSync(join(root, id)), false);
  } finally {
    rmdirSync(log);
    renameSync(`${log}.bak`, log);
  }
  const retried = t.topics.create({ id, members: [''], routing: { mode: 'recent' } });
  const stored = JSON.parse(readFileSync(join(retried.dir, 'topic.json'), 'utf8')) as Topic;
  assert.equal(stored.members, undefined);
  assert.equal(stored.routing, undefined);
});

test('recreating a purged id closes the old tree changes but allows undo on the current topic', async (suite) => {
  const t = await testHost();
  suite.after(() => t.close());
  const id = 'top_reused';
  const original = t.topics.create({ id, title: 'Original' });
  t.topics.update(id, { title: 'Edited original' });
  const oldChanges = t.topics.log(2);
  t.topics.remove(id);
  assert.deepEqual(t.topics.purge(id), [id]);

  const replacement = t.topics.create({ id, title: 'Replacement' });
  assert.notEqual(replacement, original);
  for (const change of oldChanges) assert.throws(() => t.topics.undo(change.id), { status: 409 });
  assert.equal(t.topics.get(id)?.title, 'Replacement');
  assert.equal(t.topics.get(id)?.deletedAt, null);
  t.topics.undo(t.topics.log(1)[0]!.id);
  assert.ok(t.topics.trash().some((row) => row.id === id));
});

test('a topic is a node of a tree with its own folder; moving it changes only its parent, and every change can be undone', async () => {
  const t = await testHost();
  const initial = t.topics.children(null);
  const initialAll = t.topics.list();
  const repo = join(t.home, 'hostlet');
  const design = join(t.home, 'design');
  mkdirSync(repo);
  mkdirSync(design);
  const top = t.topics.create({});
  const dir = top.dir;
  assert.deepEqual(t.topics.children(null).map((x) => x.id).sort(), [...initial.map((x) => x.id), top.id].sort());
  const dev = t.topics.create({ title: 'hostlet 开发', refs: [{ path: repo }], tags: ['dev'] });
  const ui = t.topics.create({ title: 'console 设计', parentId: dev.id, refs: [{ path: design }] });
  assert.equal(ui.dir, join(t.home, 'topics', ui.id));
  assert.ok(existsSync(join(ui.dir, 'artifacts')));
  assert.equal(JSON.parse(readFileSync(join(ui.dir, 'topic.json'), 'utf8')).parentId, dev.id);
  assert.deepEqual(t.topics.refsOf(ui.id).map((r) => r.path), [design, repo], 'its own references, then its ancestors\'');
  assert.deepEqual(t.topics.path(ui.id).map((x) => x.title), ['hostlet 开发', 'console 设计']);

  const moved = t.topics.update(top.id, { title: '从哪看产物', parentId: ui.id }, 'mem_ann');
  assert.equal(moved.dir, dir, 'the folder does not move with the topic');
  assert.throws(() => t.topics.update(dev.id, { parentId: moved.id }), /自己的下面/);
  assert.deepEqual(t.topics.children(ui.id).map((x) => x.id), [top.id]);

  t.topics.setSummary(ui.id, '定了左栏是主题树。', 'mem_ann');
  assert.equal(readFileSync(join(ui.dir, 'summary.md'), 'utf8').trim(), '定了左栏是主题树。');

  const [last] = t.topics.log(1);
  assert.equal(last?.by, 'mem_ann');
  const move = t.topics.log(10).find((c) => c.topicId === top.id && 'parentId' in c.after)!;
  t.topics.undo(move.id);
  assert.equal(t.topics.get(top.id)?.parentId, null);
  await t.close(true);

  const again = await testHost(t.home);
  assert.deepEqual(again.topics.list().map((x) => x.title).sort(), ['console 设计', 'hostlet 开发', '新主题', ...initialAll.map((x) => x.title)].sort(), 'topics are read back from their folders');
  assert.equal(again.topics.summary(ui.id), '定了左栏是主题树。');
  await again.close();
});

test('a topic opened without a title appears at the top level of the topic list', async () => {
  const t = await testHost();
  const initialTree = await t.host.runtime.get('entry').say('topics.list', {}, {});
  const parent = t.topics.create({ title: '项目' });
  const child = t.topics.create({ title: '一项工作', parentId: parent.id });
  const top = t.topics.create({});
  const tree = await t.host.runtime.get('entry').say('topics.list', {}, {});
  assert.equal(tree, `${initialTree}\n- 项目（${parent.id}）\n  - 一项工作（${child.id}）\n- 新主题（${top.id}）`);
  await t.close();
});

test('a message says who it is for and what it replies to, and is appended to the topic\'s channel file', async () => {
  const t = await testHost();
  const topic = t.topics.create({ title: 't' });
  const first = t.messages.publish({ topicId: topic.id, from: { kind: 'member', id: 'owner' }, content: '谁来看一下', to: ['mem_a', 'mem_b'] });
  const reply = t.messages.publish({ topicId: topic.id, from: { kind: 'member', id: 'mem_a' }, content: '我来', to: ['owner'], replyTo: first.id });
  assert.deepEqual(first.to, ['mem_a', 'mem_b']);
  assert.equal(first.replyTo, null);
  assert.equal(t.messages.get(reply.id)?.replyTo, first.id);

  const lines = readFileSync(join(topic.dir, 'channel.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  assert.deepEqual(lines.map((l) => l.content), ['谁来看一下', '我来']);
  assert.deepEqual(lines[1].to, ['owner']);
  assert.equal(lines[1].replyTo, first.id);
  await t.close();
});

test('a file given with a message is kept in the topic\'s folder and named to whoever reads the message; drafts are listed', async () => {
  const t = await testHost();
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const topic = t.topics.create({ title: 't' });
  const base = t.host.runtime.get('entry').url;
  const upload = async (name: string, body: string) =>
    (await (await fetch(`${base}/api/topics/${topic.id}/attachments?name=${encodeURIComponent(name)}`, { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body })).json()) as { path: string; name: string; size: number };
  const first = await upload('发票 2023.txt', 'one');
  const again = await upload('发票 2023.txt', 'two');
  assert.equal(first.path, 'attachments/发票 2023.txt');
  assert.equal(again.name, '发票 2023 (2).txt', 'the upload returns the name used on disk');
  assert.equal(again.path, 'attachments/' + again.name);
  assert.equal(readFileSync(join(topic.dir, first.path), 'utf8'), 'one');
  assert.equal((await upload('../../escape.txt', 'x')).path, 'attachments/escape.txt', 'only the file name is used');

  const send = (body: unknown) => fetch(`${base}/api/topics/${topic.id}/messages`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  assert.equal((await send({ content: '', attachments: [] })).status, 400, 'nothing said and nothing given');
  assert.equal((await send({ content: `${mention('ann')} 看这个`, attachments: ['../../etc/passwd'] })).status, 400, 'only files that were given to this topic');
  const sent = (await (await send({ content: `${mention('ann')} 看这个`, attachments: [first.path] })).json()) as { message: { id: string; attachments: string[] } };
  assert.deepEqual(sent.message.attachments, [first.path]);
  const told = (await runTurnInit(t.host.runtime, { topicId: topic.id, turnId: 'turn_topics_prompt', member: ann, trigger: t.messages.get(sent.message.id)!, messages: [t.messages.get(sent.message.id)!], addressed: [sent.message.id], append: false })).input.join('\n');
  assert.ok(told.includes(join(topic.dir, first.path)), 'the reader is told where the file is');
  assert.equal(await (await fetch(`${base}/api/topics/${topic.id}/attachments/${encodeURIComponent('发票 2023.txt')}`)).text(), 'one', 'the page can show the file');
  assert.equal((await fetch(`${base}/api/topics/${topic.id}/attachments/nothing.txt`)).status, 404);

  // The text points at a file where it speaks of it: the reader gets the path there, and only the others after.
  const pointed = (await (await send({ content: `${mention('ann')} 对比 [${again.name}] 和 [图片9]`, attachments: [first.path, again.path] })).json()) as { message: { id: string } };
  const message = t.messages.get(pointed.message.id)!;
  const said = (await runTurnInit(t.host.runtime, { topicId: topic.id, turnId: 'turn_topics_message', member: ann, trigger: message, messages: [message], addressed: [message.id], append: false })).input.join('\n');
  assert.ok(said.includes(`对比 [${again.name}：${join(topic.dir, again.path)}] 和 [图片9]`), 'the mark is said with the path; a mark for no file stays as written');
  assert.ok(said.endsWith(`（附件：${join(topic.dir, first.path)}）\n\n未展开 0 条。`), 'the unreferenced file follows the body before the unread count');

  t.topics.saveDraft(topic.id, 0, '没发出去的话');
  const listedDrafts = (await (await fetch(`${base}/api/drafts`)).json()) as { topicId: string; replyTo: string | null; quote: string | null; refs: unknown[]; text: string }[];
  assert.equal(listedDrafts.length, 1);
  assert.deepEqual(
    { topicId: listedDrafts[0]!.topicId, replyTo: listedDrafts[0]!.replyTo, quote: listedDrafts[0]!.quote, refs: listedDrafts[0]!.refs, text: listedDrafts[0]!.text },
    { topicId: topic.id, replyTo: null, quote: null, refs: [], text: '没发出去的话' },
  );
  t.topics.saveDraft(topic.id, 1, '');
  assert.deepEqual(await (await fetch(`${base}/api/drafts`)).json(), []);
  await t.close();
});

test('a topic keeps one channel draft whose delivery target and quoted refs travel with its revision', async () => {
  const t = await testHost();
  const topic = t.topics.create({ title: 'drafts' });
  const base = t.host.url;
  const put = (body: object) => fetch(`${base}/api/topics/${topic.id}/draft`, {
    method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const refA = { id: 'ref_a', kind: 'selection' as const, label: '引用 A', excerpt: '蓝色段落' };
  const refB = { id: 'ref_b', kind: 'selection' as const, label: '引用 B', excerpt: '绿色段落' };

  const d1 = (await (await put({ revision: 0, text: '同一份草稿', refs: [refA, refB] })).json()) as { revision: number; text: string; replyTo: string | null; quote: string | null; refs: unknown[] };
  assert.deepEqual(d1, { revision: 1, text: '同一份草稿', replyTo: null, quote: null, refs: [refA, refB] });

  const d2 = (await (await put({ revision: 1, text: '同一份草稿', replyTo: 'msg_a', refs: [refA, refB] })).json()) as typeof d1;
  assert.deepEqual(d2, { revision: 2, text: '同一份草稿', replyTo: 'msg_a', quote: null, refs: [refA, refB] });

  const d3 = (await (await put({ revision: 2, text: '同一份草稿', replyTo: 'msg_b', refs: [refA, refB] })).json()) as typeof d1;
  assert.deepEqual(d3, { revision: 3, text: '同一份草稿', replyTo: 'msg_b', quote: null, refs: [refA, refB] });

  const perTopic = (await (await fetch(`${base}/api/topics/${topic.id}/drafts`)).json()) as (typeof d1 & { topicId: string })[];
  assert.equal(perTopic.length, 1);
  assert.deepEqual([perTopic[0]!.replyTo, perTopic[0]!.quote, perTopic[0]!.text, perTopic[0]!.refs], ['msg_b', null, '同一份草稿', [refA, refB]]);

  const d4 = (await (await put({ revision: 3, text: '同一份草稿', quote: 'msg_b', refs: [refB] })).json()) as typeof d1;
  assert.deepEqual(d4, { revision: 4, text: '同一份草稿', replyTo: null, quote: 'msg_b', refs: [refB] });
  assert.deepEqual(await (await fetch(`${base}/api/topics/${topic.id}/draft`)).json(), d4);

  const invalid = await put({ revision: 4, text: '冲突', replyTo: 'msg_a', quote: 'msg_b' });
  assert.equal(invalid.status, 400);

  // A refs-only draft is still listed as unsent.
  const refsOnly = (await (await put({ revision: 4, text: '', refs: [refB] })).json()) as typeof d1;
  assert.equal(refsOnly.revision, 5);
  assert.equal(((await (await fetch(`${base}/api/topics/${topic.id}/drafts`)).json()) as unknown[]).length, 1);

  await fetch(`${base}/api/topics/${topic.id}/draft`, { method: 'DELETE' });
  const afterClear = (await (await fetch(`${base}/api/topics/${topic.id}/draft`)).json()) as typeof d1;
  assert.deepEqual(afterClear, { revision: 6, text: '', replyTo: null, quote: null, refs: [] });
  assert.deepEqual(await (await fetch(`${base}/api/topics/${topic.id}/drafts`)).json(), []);
  const stale = t.topics.saveDraft(topic.id, 5, '旧内容', { replyTo: 'msg_a' });
  assert.equal(stale.text, '', 'stale revision does not resurrect a cleared draft');
  assert.equal(stale.conflict, true);
  await t.close();
});

test('drafts push upsert and remove in GET /api/drafts shape across save, clear, trash, restore, and purge without drafts.changed', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  const topic = t.topics.create({ title: 'draft push' });
  const base = t.host.url;
  const pushed: unknown[] = [];
  let legacySignals = 0;
  t.watchPush('drafts', (change) => pushed.push(change));
  t.watchPush('drafts.changed', () => void legacySignals++);

  t.topics.saveDraft(topic.id, 0, '第一版草稿', { replyTo: 'msg_1' });
  const listed1 = (await (await fetch(`${base}/api/drafts`)).json()) as unknown[];
  assert.equal(listed1.length, 1);
  assert.deepEqual(pushed.at(-1), { op: 'upsert', items: listed1 }, 'upsert payload matches GET /api/drafts row exactly');

  t.topics.saveDraft(topic.id, 1, '第二版草稿');
  const listed2 = (await (await fetch(`${base}/api/drafts`)).json()) as unknown[];
  assert.deepEqual(pushed.at(-1), { op: 'upsert', items: listed2 });

  // Soft-deleting a topic with a draft removes it from the live drafts list; restoring brings it back.
  t.topics.remove(topic.id);
  assert.deepEqual(await (await fetch(`${base}/api/drafts`)).json(), []);
  assert.deepEqual(pushed.at(-1), { op: 'remove', ids: [topic.id] });

  t.topics.restore(topic.id);
  const listedRestored = (await (await fetch(`${base}/api/drafts`)).json()) as unknown[];
  assert.deepEqual(pushed.at(-1), { op: 'upsert', items: listedRestored });

  // Clearing pushes remove; clearing an already-empty draft pushes nothing extra.
  const beforeClear = pushed.length;
  t.topics.clearDraft(topic.id);
  assert.deepEqual(pushed.at(-1), { op: 'remove', ids: [topic.id] });
  assert.equal(pushed.length, beforeClear + 1);
  t.topics.clearDraft(topic.id);
  assert.equal(pushed.length, beforeClear + 1, 'clearing an already-empty draft emits no redundant push');

  // Emptying via saveDraft also pushes remove.
  t.topics.saveDraft(topic.id, 4, '待清空');
  assert.equal((pushed.at(-1) as { op: string }).op, 'upsert');
  t.topics.saveDraft(topic.id, 5, '');
  assert.deepEqual(pushed.at(-1), { op: 'remove', ids: [topic.id] });

  assert.equal(legacySignals, 0, 'legacy drafts.changed signal is no longer emitted');
});

test('sending clears the channel draft only when draftRevision matches and leaves other topics untouched', async () => {
  const t = await testHost();
  const topic = t.topics.create({ title: 'Draft scopes' });
  const unrelated = t.topics.create({ title: 'Other topic' });
  const first = t.say(topic.id, 'Floor one').message, other = t.say(topic.id, 'Floor two').message;
  const nested = t.a2a.send({ topicId: topic.id, from: first.from, content: 'Nested', replyTo: first.id }).message;
  const ref = { id: 'ref_1', kind: 'selection' as const, label: '选区', excerpt: '原文' };
  const otherDraft = t.topics.saveDraft(unrelated.id, 0, 'Other channel');
  const floor = t.topics.saveDraft(topic.id, 0, 'First floor', { replyTo: nested.id, refs: [ref] });
  const send = (body: object) => fetch(`${t.host.url}/api/topics/${topic.id}/messages`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const reply = await send({ content: floor.text, replyTo: nested.id, draftRevision: floor.revision });
  assert.ok(reply.ok);
  const receipt = await reply.json() as { message: { replyTo: string; thread: string }; draft: object };
  assert.equal(receipt.message.replyTo, nested.id);
  assert.equal(receipt.message.thread, first.id);
  assert.deepEqual(receipt.draft, { revision: 2, text: '', replyTo: null, quote: null, refs: [] });
  assert.deepEqual(t.topics.draft(topic.id), receipt.draft);
  assert.deepEqual(t.topics.draft(unrelated.id), otherDraft);

  const oldDraft = t.topics.saveDraft(topic.id, 2, 'Old text', { replyTo: first.id });
  const newer = t.topics.saveDraft(topic.id, oldDraft.revision, 'New text', { quote: other.id, refs: [ref] });
  const stale = await send({ content: oldDraft.text, replyTo: first.id, draftRevision: oldDraft.revision });
  assert.ok(stale.ok);
  assert.equal('draft' in (await stale.json() as object), false);
  assert.deepEqual(t.topics.draft(topic.id), newer);

  const quoted = await send({ content: newer.text, quote: other.id, draftRevision: newer.revision });
  assert.ok(quoted.ok);
  const quotedBody = await quoted.json() as { message: { replyTo: string; thread: string | null }; draft: object };
  assert.equal(quotedBody.message.replyTo, null);
  assert.equal(quotedBody.message.thread, null);
  assert.deepEqual(quotedBody.draft, { revision: 5, text: '', replyTo: null, quote: null, refs: [] });
  assert.deepEqual(t.topics.draft(topic.id), quotedBody.draft);
  assert.deepEqual(t.topics.draft(unrelated.id), otherDraft);
  await t.close();
});

test('a failed append rolls back the draft and message index', async () => {
  const t = await testHost();
  const topic = t.topics.create({ title: 'Cannot append' });
  const draft = t.topics.saveDraft(topic.id, 0, 'Retry', { quote: 'msg_x', refs: [{ id: 'r1', kind: 'selection', label: '引' }] });
  mkdirSync(join(topic.dir, 'channel.jsonl'));
  const response = await fetch(`${t.host.url}/api/topics/${topic.id}/messages`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ content: draft.text, draftRevision: draft.revision }),
  });
  assert.equal(response.ok, false);
  assert.deepEqual(t.topics.draft(topic.id), draft);
  assert.deepEqual(t.messages.page(topic.id), []);
  await t.close();
});

test('a topic persists its presentation view, validates it, and undoes view changes cleanly', async () => {
  const t = await testHost();
  const topic = t.topics.create({ title: 'PDL 视图测试' });
  const base = t.host.url;
  assert.equal(topic.view, null);

  const bad = await fetch(`${base}/api/topics/${topic.id}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ view: { main: '' } }) });
  assert.equal(bad.status, 400);

  const updated = (await (await fetch(`${base}/api/topics/${topic.id}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ view: { main: 'files', panel: 'chat', tabs: ['chat', 'overview'] } }) })).json()) as { view: { main: string; panel?: string; tabs?: string[] } | null };
  assert.deepEqual(updated.view, { main: 'files', panel: 'chat', tabs: ['chat', 'overview'] });
  assert.deepEqual(JSON.parse(readFileSync(join(topic.dir, 'topic.json'), 'utf8')).view, { main: 'files', panel: 'chat', tabs: ['chat', 'overview'] });

  const [chg] = t.topics.log(1);
  t.topics.undo(chg!.id);
  assert.equal(t.topics.get(topic.id)?.view, null, 'undoing a view update restores null');

  t.topics.update(topic.id, { view: { main: 'preview', panel: 'chat' } });
  await t.close(true);

  const again = await testHost(t.home);
  assert.deepEqual(again.topics.get(topic.id)?.view, { main: 'preview', panel: 'chat' });
  await again.close();
});

test('the message index is rebuilt from the topics\' channel files when it is missing or of another shape', async () => {
  const t = await testHost();
  const { DatabaseSync } = await import('node:sqlite');
  const topic = t.topics.create({ title: 't' });
  const first = t.messages.publish({ topicId: topic.id, from: { kind: 'member', id: 'owner' }, content: '第一条', to: ['mem_a'] });
  const second = t.messages.publish({ topicId: topic.id, from: { kind: 'member', id: 'mem_a' }, content: '第二条', replyTo: first.id });
  const open = t.messages.openReply({ topicId: topic.id, memberId: 'mem_b', turnId: 'turn_x', replyTo: second.id });
  t.messages.closeReply(open.id, { content: '第三条', parts: [], status: 'completed', read: [first.id] });
  await t.close(true);

  const db = new DatabaseSync(join(t.home, 'hostlet.db'));
  db.exec('DROP TABLE messages; CREATE TABLE messages (id TEXT PRIMARY KEY, old_shape TEXT)');
  db.close();

  const again = await testHost(t.home);
  assert.deepEqual(again.messages.page(topic.id).map((m) => m.content), ['第一条', '第二条', '第三条']);
  assert.deepEqual(again.messages.get(first.id)?.to, ['mem_a']);
  assert.equal(again.messages.get(second.id)?.replyTo, first.id);
  assert.deepEqual([again.messages.get(first.id)?.thread, again.messages.get(second.id)?.thread], [null, first.id], 'which floor a message is in');
  assert.deepEqual([again.messages.get(open.id)?.thread, again.messages.get(open.id)?.read], [first.id, [first.id]], 'and what a reply\'s turn read');
  assert.equal(again.messages.publish({ topicId: topic.id, from: { kind: 'member', id: 'owner' }, content: '接着说' }).seq, 4, 'positions go on from where the record ends');
  await again.close();
});

test('the tree has a depth limit; notices to the owner stand on their own and are cleared by hand or by key', async () => {
  const t = await testHost();
  const count = t.topics.list().length;
  t.config.set('settings', 'topics.maxDepth', 2);
  const top = t.topics.create({ title: 'top' });
  const mid = t.topics.create({ title: 'mid', parentId: top.id });
  assert.throws(() => t.topics.create({ title: 'deep', parentId: mid.id }), /最多 2 层/);
  const other = t.topics.create({ title: 'other' });
  assert.throws(() => t.topics.update(top.id, { parentId: other.id }), /最多 2 层/, 'moving a topic counts what hangs under it');
  assert.equal(t.topics.list().length, count + 3, 'a refused topic leaves nothing behind');

  const notices = t.host.runtime.get('notices');
  const base = t.host.runtime.get('entry').url;
  const listed = async () => (await (await fetch(`${base}/api/notices`)).json()) as { id: string; text: string }[];
  const original = notices.add({ from: { kind: 'system', id: '记忆' }, text: '小模型装好了', open: 'memory', key: 'memory.install' });
  notices.add({ from: { kind: 'system', id: 'hostlet' }, text: '只是说一声' });
  const renewed = notices.add({ from: { kind: 'system', id: '记忆' }, text: '小模型没装成', key: 'memory.install' });
  assert.equal(renewed.id, original.id);
  assert.ok(renewed.at > original.at);
  assert.ok((await fetch(`${base}/api/notices/${original.id}?at=${original.at}`, { method: 'DELETE' })).ok);
  assert.deepEqual((await listed()).map((n) => n.text), ['只是说一声', '小模型没装成'], 'a notice with a key replaces the one before it');
  assert.ok((await fetch(`${base}/api/notices/${renewed.id}?at=${renewed.at}`, { method: 'DELETE' })).ok);
  assert.deepEqual((await listed()).map((n) => n.text), ['只是说一声'], 'only the located version and item are consumed');
  notices.removeKey('memory.install');
  const [left] = await listed();
  await fetch(`${base}/api/notices/${left!.id}`, { method: 'DELETE' });
  assert.deepEqual(await listed(), []);
  await t.close();
});

test('the overview describes only the direct parent, which stays readable in the archive', async () => {
  const t = await testHost();
  const root = t.topics.create({ title: '项目', summary: '项目缘起' });
  const parent = t.topics.create({ title: '方案', parentId: root.id, summary: '方案摘要\n更多细节' });
  const child = t.topics.create({ title: '实施', parentId: parent.id });
  const aboutOf = async (id: string) => (await (await fetch(`${t.host.url}/api/topics/${id}/about`)).json()) as TopicAbout;
  assert.deepEqual((await aboutOf(root.id)).above, []);
  assert.equal((await fetch(`${t.host.url}/api/topics/${child.id}/sections`)).status, 404);

  const childAbout = await aboutOf(child.id);
  assert.deepEqual(childAbout.above.map(({ id, title, summary, archivedAt }) => ({ id, title, summary, archivedAt })), [
    { id: root.id, title: '项目', summary: '项目缘起', archivedAt: null },
    { id: parent.id, title: '方案', summary: '方案摘要\n更多细节', archivedAt: null },
  ]);

  const about = String(await t.host.runtime.get('entry').say('topics.about', { id: child.id }, {}));
  assert.ok(about.includes(`上级主题「方案」（${parent.id}）：方案摘要\n  主题目录：${parent.dir}\n上级主题「项目」（${root.id}）：项目缘起\n  主题目录：${root.dir}`));
  assert.deepEqual(childAbout.above.map(({ dir }) => dir), [root.dir, parent.dir]);
  t.topics.update(child.id, { parentId: root.id });
  assert.deepEqual((await aboutOf(child.id)).above.map(({ dir }) => dir), [root.dir]);
  t.topics.update(child.id, { parentId: parent.id });
  assert.equal(about.split('方案摘要').length, 2);
  assert.doesNotMatch(about, /^父主题：/m);

  t.topics.archive(child.id);
  assert.equal((await aboutOf(child.id)).above.at(-1)?.archivedAt, null, 'archiving the child leaves its parent link active');
  t.topics.archive(parent.id);
  assert.notEqual((await aboutOf(child.id)).above.at(-1)?.archivedAt, null);
  await t.close();
});

test('topicText includes summary and plugin context blocks', async () => {
  const t = await testHost();
  const topic = t.topics.create({ title: '项目', summary: '正在实施' });
  const text = topicText(t.topics.describe(topic.id), [
    '项目背景：使用共享目录',
    '',
    '额外说明：已核对',
  ]);
  assert.match(text, /^摘要：正在实施\n项目背景：使用共享目录\n额外说明：已核对$/m);
  await t.close();
});

test('directories are added to a topic one at a time and listed on its page, with the ones it has from the topics above', async () => {
  const t = await testHost();
  const a = join(t.home, 'parent-project');
  const b = join(t.home, 'child-project');
  mkdirSync(a);
  mkdirSync(b);
  const file = join(b, 'notes.md');
  writeFileSync(file, '素材');
  const top = t.topics.create({ title: 'top', refs: [{ path: a }] });
  const child = t.topics.create({ title: 'child', parentId: top.id });
  const other = t.topics.create({ title: 'other', refs: [{ path: b }] });
  const at = `/api/topics/${child.id}`;
  const post = (path: string, body: unknown) => fetch(t.host.url + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  assert.equal((await post(`${at}/refs`, { path: join(b, 'nope') })).status, 400, 'a directory that is not there is refused');
  assert.equal((await post(`${at}/refs`, { path: 'relative/dir' })).status, 400);
  assert.equal((await post(`${at}/refs`, { path: b, note: '素材' })).status, 200);
  assert.equal((await post(`${at}/refs`, { path: b })).status, 400, 'the same directory twice is refused');
  const about = (await (await fetch(`${t.host.url}${at}/about`)).json()) as TopicAbout;
  assert.deepEqual(about.refs.map((r) => [r.path, r.note ?? null]), [[b, '素材'], [a, null]]);
  assert.deepEqual(about.topic.refs.map((r) => 'path' in r ? r.path : ''), [b]);
  const browsed = (await (await fetch(`${t.host.url}/api/fs/dirs?path=${encodeURIComponent(join(b, '..'))}`)).json()) as { path: string; parent: string | null; dirs: string[] };
  assert.ok(browsed.dirs.includes(basename(b)) && browsed.parent, 'directories are chosen by looking, one level at a time');
  const added = t.topics.get(child.id)!.refs.find((r) => 'path' in r)!;
  assert.equal((await post(`${at}/refs/remove`, { path: b })).status, 200);
  assert.deepEqual(t.topics.get(child.id)!.refs, []);
  assert.equal((await post(`${at}/refs`, { path: b })).status, 200);
  assert.deepEqual(t.topics.get(child.id)!.refs.map((r) => 'refId' in r && r.refId), [(added as { refId: string }).refId],
    'adding the same directory again keeps its number, so earlier res:ref links still open');
  assert.equal((await post(`${at}/refs/remove`, { path: b })).status, 200);
  assert.deepEqual(t.topics.refsOf(child.id), top.refs);
  assert.deepEqual(t.topics.refsOf(other.id).map((ref) => ref.path), [b]);
  assert.equal(readFileSync(file, 'utf8'), '素材');
  await t.close();
});

test('topic links have notes and back links, while only directories are inherited', async () => {
  const t = await testHost();
  const project = join(t.home, 'project');
  mkdirSync(project);
  const parent = t.topics.create({ title: '方案' });
  const target = t.topics.create({ title: '设计记录', parentId: parent.id, summary: '决策一\n决策二' });
  const targetFile = join(target.dir, 'artifacts', 'decision.md');
  writeFileSync(targetFile, '设计决策');
  t.topics.archive(target.id);
  const base = t.host.url + '/api/topics';
  const submit = (method: string, suffix: string, body: object) => fetch(base + suffix, {
    method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const created = await submit('POST', '', { title: '实施', refs: [project + sep, project], topicRefs: [target.id, target.id] });
  assert.equal(created.status, 200);
  const source = t.topics.get(((await created.json()) as { id: string }).id)!;
  const [directory] = t.topics.refsOf(source.id);
  assert.match(directory!.refId, /^ref_/);
  assert.deepEqual(source.refs, [{ refId: directory!.refId, path: project }, { topicId: target.id }]);
  const child = t.topics.create({ title: '实施子任务', parentId: source.id });
  const other = t.topics.create({ title: '复核', refs: [{ topicId: target.id }] });
  assert.deepEqual(t.topics.refsOf(child.id), [directory]);
  assert.deepEqual(t.topics.topicRefsOf(child.id), []);

  const at = `/${source.id}`;
  assert.equal((await submit('POST', `${at}/refs/remove`, { topicId: target.id })).status, 200);
  assert.deepEqual(t.topics.topicRefsOf(source.id), []);
  assert.deepEqual(t.topics.topicRefsOf(other.id).map((r) => r.topicId), [target.id]);
  assert.equal((await fetch(`${base}/${target.id}`)).status, 200);
  assert.equal(readFileSync(targetFile, 'utf8'), '设计决策');
  assert.equal((await submit('POST', `${at}/refs`, { topicId: target.id, note: '  实施依据  ' })).status, 200);
  assert.equal((await submit('PATCH', at, { refs: [project + sep], topicRefs: [target.id] })).status, 200);
  assert.deepEqual(source.refs, [directory, { topicId: target.id, note: '实施依据' }]);
  const about = await (await fetch(`${base}${at}/about`)).json() as TopicAbout;
  assert.deepEqual(about.topicRefs, [{
    topicId: target.id, title: '设计记录', path: '方案 › 设计记录', note: '实施依据', summary: '决策一\n决策二', archivedAt: target.archivedAt,
  }]);
  assert.deepEqual(t.topics.referencedBy(target.id).map((r) => r.topicId).sort(), [other.id, source.id].sort());
  const targetAbout = await (await fetch(`${base}/${target.id}/about`)).json() as TopicAbout;
  assert.deepEqual(targetAbout.referencedBy.map((row) => row.topicId).sort(), [other.id, source.id].sort());
  const entry = t.host.runtime.get('entry');
  const text = String(await entry.say('topics.about', { id: source.id }, {}));
  assert.match(text, /引用的主题：[\s\S]*设计记录[\s\S]*已归档[\s\S]*实施依据[\s\S]*决策一[\s\S]*决策二/);
  assert.equal(text.match(/引用的主题：/g)?.length, 1);
  assert.equal(text.split('决策一').length, 2);
  assert.equal(text.split(project).length, 2);
  const targetText = String(await entry.say('topics.about', { id: target.id }, {}));
  assert.match(targetText, /状态：已归档（只读）[\s\S]*被以下主题引用：.*实施/);
  assert.equal(targetText.match(/被以下主题引用：/g)?.length, 1);

  t.topics.remove(target.id);
  const removal = t.topics.log(1)[0]!.id;
  assert.deepEqual(t.topics.topicRefsOf(source.id), []);
  assert.equal((await submit('PATCH', at, { refs: [project] })).status, 200, 'an unrelated edit preserves a link to a removed topic');
  t.topics.undo(removal);
  assert.equal(t.topics.topicRefsOf(source.id)[0]!.topicId, target.id);

  t.topics.archive(source.id);
  assert.notEqual((await (await fetch(`${base}${at}/about`)).json() as TopicAbout).topic.archivedAt, null);
  assert.equal((await submit('PUT', `${at}/summary`, { text: '改摘要' })).status, 409);
  assert.equal((await submit('PUT', `${at}/caps`, { id: 'tools:topics', on: false })).status, 409);
  assert.equal((await submit('POST', `${at}/refs`, { topicId: parent.id })).status, 409);
  assert.equal((await submit('POST', `${at}/refs/remove`, { topicId: target.id })).status, 409);
  await t.close();
});

test('directories and topic targets use the same validation for create, replace, and add', async () => {
  const t = await testHost();
  const source = t.topics.create({ title: '使用者' });
  const gone = t.topics.create({ title: '已删除' });
  t.topics.remove(gone.id);
  const file = join(source.dir, 'summary.md');
  writeFileSync(file, 'a file');
  const request = async (method: string, path: string, body: object) => {
    const response = await fetch(`${t.host.url}/api/topics${path}`, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return [response.status, ((await response.json()) as { error: string }).error];
  };
  const at = `/${source.id}`;
  for (const path of ['relative/path', join(t.home, 'missing'), file]) {
    const failed = await request('POST', '', { refs: [path] });
    assert.equal(failed[0], 400);
    assert.deepEqual(await request('PATCH', at, { refs: [path] }), failed);
    assert.deepEqual(await request('POST', `${at}/refs`, { path }), failed);
  }
  for (const topicId of ['top_missing', gone.id]) {
    const failed = await request('POST', '', { topicRefs: [topicId] });
    assert.equal(failed[0], 400);
    assert.deepEqual(await request('PATCH', at, { topicRefs: [topicId] }), failed);
    assert.deepEqual(await request('POST', `${at}/refs`, { topicId }), failed);
  }
  assert.match((await request('PATCH', at, { topicRefs: [source.id] }))[1] as string, /不能引用主题自身/);
  assert.match((await request('POST', `${at}/refs`, { topicId: source.id }))[1] as string, /不能引用主题自身/);
  const ownSub = join(source.dir, 'tmp', 'wt-self');
  mkdirSync(ownSub, { recursive: true });
  const linkToOwn = join(t.home, 'link-to-own-tmp');
  symlinkSync(ownSub, linkToOwn, process.platform === 'win32' ? 'junction' : 'dir');
  const external = join(t.home, 'external-repo');
  mkdirSync(external, { recursive: true });
  const added = await request('POST', `${at}/refs`, { path: external });
  assert.equal(added[0], 200);
  const refId = (t.topics.get(source.id)!.refs[0] as { refId: string }).refId;
  for (const ownPath of [source.dir, join(source.dir, 'tmp'), ownSub, linkToOwn]) {
    for (const [method, url, body] of [
      ['PATCH', at, { refs: [ownPath] }],
      ['POST', `${at}/refs`, { path: ownPath }],
      ['PATCH', `${at}/refs/${refId}`, { path: ownPath }],
    ] as const) {
      const rejected = await request(method, url, body);
      assert.equal(rejected[0], 400);
      assert.match(rejected[1] as string, /不能引用本主题自己的目录/);
    }
  }
  const siblingPrefix = join(t.home, 'topics', `${source.id}_sibling`);
  mkdirSync(siblingPrefix, { recursive: true });
  assert.equal((await request('POST', `${at}/refs`, { path: siblingPrefix }))[0], 200);
  assert.equal((await request('POST', `${at}/refs/remove`, { path: siblingPrefix }))[0], 200);
  assert.equal((await request('POST', `${at}/refs/remove`, { path: external }))[0], 200);
  for (const suffix of ['/refs', '/refs/remove']) {
    assert.equal((await request('POST', at + suffix, {}))[0], 400);
    assert.equal((await request('POST', at + suffix, { path: t.home, topicId: gone.id }))[0], 400);
  }
  assert.deepEqual(source.refs, []);
  await t.close();
});

test('legacy self-directory refs already on disk can still be removed without blocking', async () => {
  const t = await testHost();
  const topic = t.topics.create({ title: '存量清理' });
  const ownWorktree = join(topic.dir, 'tmp', 'wt-legacy');
  const external = join(t.home, 'ext-project');
  mkdirSync(ownWorktree, { recursive: true });
  mkdirSync(external, { recursive: true });
  const topicFile = join(topic.dir, 'topic.json');
  const raw = JSON.parse(readFileSync(topicFile, 'utf8')) as { refs: unknown[] };
  raw.refs = [
    { refId: 'ref_legacy_self', path: ownWorktree },
    { refId: 'ref_legacy_ext', path: external },
  ];
  writeFileSync(topicFile, `${JSON.stringify(raw, null, 2)}\n`);
  await t.close(true);

  const restarted = await testHost(t.home);
  const res = await fetch(`${restarted.host.url}/api/topics/${topic.id}/refs/remove`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ path: ownWorktree }),
  });
  assert.equal(res.status, 200);
  assert.deepEqual(restarted.topics.get(topic.id)!.refs, [{ refId: 'ref_legacy_ext', path: external }]);
  await restarted.close();
});

test('an existing member instance receives linked summary changes on its next turn', async () => {
  const t = await testHost();
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const project = join(t.home, 'project');
  mkdirSync(project);
  const path = (id: string) => `res:topic/${id}/summary.md`;
  const parent = t.topics.create({ title: '项目', summary: '上级的摘要', refs: [{ path: project }] });
  const reference = t.topics.create({ title: '背景', summary: '会话起点的参考摘要' });
  const source = t.topics.create({ title: '实施', parentId: parent.id, refs: [{ topicId: reference.id }, { topicId: parent.id }] });
  const target = t.topics.create({ title: '决定', summary: '第一项决定' });
  const instance = () => t.instances.list().find((one) => one.topicId === source.id && one.memberId === ann.id);
  const say = async (content: string) => {
    const { message } = t.say(source.id, `${mention('ann')} ${content}`);
    await until(() => {
      const latest = t.a2a.turns(source.id)[0];
      return latest?.status === 'completed' && t.messages.get(latest.replyId)?.replyTo === message.id;
    }, 'the member to finish this turn');
    return t.turnInput(t.a2a.turns(source.id)[0]);
  };
  const opening = await say('开始');
  assert.ok(opening.includes(`上级主题「项目」（${parent.id}）：${path(parent.id)}\n  主题目录：${parent.dir}`), opening);
  assert.match(opening, /^引用的目录：/m);
  assert.ok(opening.includes(project), opening);
  assert.ok(opening.includes(`- 「背景」（${reference.id}） · ${path(reference.id)}`), opening);
  assert.ok(opening.includes(`- 「项目」（${parent.id}） · ${path(parent.id)}`), opening);
  for (const summary of ['上级的摘要', '会话起点的参考摘要', '第一项决定']) {
    assert.equal(opening.includes(summary), false, `${summary}\n${opening}`);
  }
  assert.doesNotMatch(opening, /^父主题：/m);
  const startedAt = instance()!.startedAt;

  t.topics.update(source.id, { refs: [{ topicId: target.id, note: '依据' }] });
  const changed = await say('继续');
  assert.match(changed, new RegExp(`主题上下文有变化：新增：「决定」（${target.id}） · 依据 · ${path(target.id)}；已不再引用：「背景」（${reference.id}）；已不再引用：「项目」（${parent.id}）`), changed);
  assert.doesNotMatch(changed, /引用的主题：|会话起点的参考摘要|第一项决定/);
  assert.equal(changed.includes(project), false, 'an ordinary refresh does not repeat the retained inherited directory');

  t.topics.setSummary(target.id, '最新的决定');
  t.topics.archive(target.id);
  const changedAgain = await say('再继续');
  assert.match(changedAgain, new RegExp(`主题上下文有变化：更新：「决定」（${target.id}）（已归档） · 依据 · ${path(target.id)}`), changedAgain);
  assert.doesNotMatch(changedAgain, /引用的主题：|第一项决定|最新的决定/);
  assert.equal(instance()!.startedAt, startedAt);
  await t.close();
});

test('removing a topic removes what is under it, and undoing brings all of it back; what was removed before stays removed', async () => {
  const t = await testHost();
  const existing = t.topics.list().map(({ title }) => title);
  const a = t.topics.create({ title: 'a' });
  const b = t.topics.create({ title: 'b', parentId: a.id });
  const c = t.topics.create({ title: 'c', parentId: b.id });
  const old = t.topics.create({ title: 'old', parentId: b.id });
  const side = t.topics.create({ title: 'side', parentId: a.id });
  t.topics.remove(old.id);
  await new Promise((resolve) => setTimeout(resolve, 5));
  t.topics.remove(b.id, 'mem_ann');
  assert.deepEqual(t.topics.list().map((x) => x.title).sort(), [...existing, 'a', 'side'].sort());
  const [removal] = t.topics.log(1);
  assert.deepEqual([removal!.topicId, removal!.by], [b.id, 'mem_ann'], 'one change, for the topic that was named');
  t.topics.undo(removal!.id);
  assert.deepEqual(t.topics.list().map((x) => x.title).sort(), [...existing, 'a', 'b', 'c', 'side'].sort());
  assert.deepEqual(t.topics.path(c.id).map((x) => x.title), ['a', 'b', 'c'], 'where it was');
  void side;
  await t.close();
});

test('untitled topics keep autoTitle through first-message naming, prompt topic-tidy only on opening turns, and clear on explicit rename', async () => {
  const t = await testHost();
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const parent = t.topics.create({ title: '父主题' });
  const explicitUntitled = t.topics.create({ title: '新主题' });
  assert.equal(parent.autoTitle, undefined);
  assert.equal(explicitUntitled.autoTitle, undefined);
  assert.equal('autoTitle' in JSON.parse(readFileSync(join(parent.dir, 'topic.json'), 'utf8')), false);

  // Explicit title "新主题" is not overwritten by a person's message.
  t.say(explicitUntitled.id, `${mention('ann')} 不应覆盖显式标题`);
  await until(() => t.a2a.turns(explicitUntitled.id).some((turn) => turn.status === 'completed'), 'explicit title turn');
  assert.equal(t.topics.get(explicitUntitled.id)?.title, '新主题');
  assert.doesNotMatch(t.turnInput(t.a2a.turns(explicitUntitled.id)[0]), /标题提示：/);

  // Untitled topic starts with autoTitle: true, keeps it after first-sentence auto naming and non-title updates.
  const fresh = t.topics.create({});
  assert.equal(fresh.title, '新主题');
  assert.equal(fresh.autoTitle, true);
  assert.equal(JSON.parse(readFileSync(join(fresh.dir, 'topic.json'), 'utf8')).autoTitle, true);

  const sentence = '帮我看下新建主题标题没有自动改名的问题以及是否应该先查相似主题和归属父主题再处理后续';
  t.say(fresh.id, `${mention('ann')} ${sentence}`);
  await until(() => t.a2a.turns(fresh.id).some((turn) => turn.status === 'completed'), 'first auto-titled turn');
  const expectedAutoTitle = sentence.slice(0, 40);
  assert.equal(t.topics.get(fresh.id)?.title, expectedAutoTitle);
  assert.equal(t.topics.get(fresh.id)?.autoTitle, true);

  const firstInput = t.turnInput(t.a2a.turns(fresh.id)[0]);
  assert.match(firstInput, /标题提示：当前标题为自动生成的临时标题，请先读 `topic-tidy` 完成新主题首轮整理/);

  // topic_about (opening !== true) does not include the opening-only autoTitle hint.
  const aboutText = await t.host.runtime.get('entry').say('topics.about', { id: fresh.id }, { member: ann });
  assert.doesNotMatch(String(aboutText), /标题提示：/);

  // Second turn in the same session does not repeat the opening hint.
  t.say(fresh.id, `${mention('ann')} 继续`);
  await until(() => t.a2a.turns(fresh.id).filter((turn) => turn.status === 'completed').length === 2, 'second turn');
  assert.doesNotMatch(t.turnInput(t.a2a.turns(fresh.id)[0]), /标题提示：/);

  // Updating other fields or passing blank title preserves autoTitle.
  t.topics.update(fresh.id, { parentId: parent.id, tags: ['rfc'] });
  t.topics.update(fresh.id, { title: '   ' });
  assert.equal(t.topics.get(fresh.id)?.title, expectedAutoTitle);
  assert.equal(t.topics.get(fresh.id)?.autoTitle, true);

  // Confirming the exact same title explicitly still clears autoTitle without logging an empty tree entry.
  const logBeforeConfirm = t.topics.log(1)[0]?.id;
  t.topics.update(fresh.id, { title: expectedAutoTitle });
  assert.equal(t.topics.get(fresh.id)?.autoTitle, undefined);
  assert.equal('autoTitle' in JSON.parse(readFileSync(join(fresh.dir, 'topic.json'), 'utf8')), false);
  assert.equal(t.topics.log(1)[0]?.id, logBeforeConfirm);

  // After clearing autoTitle, a fresh session opening no longer gets the hint.
  const seed = t.messages.publish({ topicId: fresh.id, from: { kind: 'member', id: 'owner' }, content: '新会话' });
  const afterClear = (await runTurnInit(t.host.runtime, {
    topicId: fresh.id, turnId: 'turn_after_clear', member: ann, opening: true, trigger: seed, messages: [seed], addressed: [seed.id], append: false,
  })).input.join('\n\n');
  assert.doesNotMatch(afterClear, /标题提示：/);

  // English mode emits the English opening hint, and autoTitle survives host restart until renamed.
  const enTopic = t.topics.create({});
  await t.close(true);
  const again = await testHost(t.home);
  assert.equal(again.topics.get(enTopic.id)?.autoTitle, true);
  assert.equal(again.topics.get(fresh.id)?.autoTitle, undefined);
  again.config.set('settings', 'host.lang', 'en');
  const annAgain = again.members.get(ann.id)!;
  const enSeed = again.messages.publish({ topicId: enTopic.id, from: { kind: 'member', id: 'owner' }, content: 'hello' });
  const enOpening = (await runTurnInit(again.host.runtime, {
    topicId: enTopic.id, turnId: 'turn_en_auto_title', member: annAgain, opening: true, trigger: enSeed, messages: [enSeed], addressed: [enSeed.id], append: false,
  })).input.join('\n\n');
  assert.match(enOpening, /Title note: this title was auto-generated as a placeholder; read `topic-tidy` first/);

  // Explicit rename to a new title clears autoTitle and persists across disk.
  again.topics.update(enTopic.id, { title: 'Proper English Title' });
  assert.equal(again.topics.get(enTopic.id)?.autoTitle, undefined);
  assert.equal('autoTitle' in JSON.parse(readFileSync(join(enTopic.dir, 'topic.json'), 'utf8')), false);
  await again.close();
});

test('summaryVersion optimistic lock tracks last author, rejects stale or cross-author writes with 409, and survives disk edits and restarts', async () => {
  const t = await testHost();
  const alice = t.members.save({ name: 'Alice', handle: 'alice', adapter: 'echo' });
  const bob = t.members.save({ name: 'Bob', handle: 'bob', adapter: 'echo' });
  const entry = t.host.runtime.get('entry');
  const topic = t.topics.create({ title: '并发摘要测试' });

  // GET /api/topics/:id and /about expose the same dynamically computed summaryVersion.
  const getTopic = async (id: string) => (await (await fetch(`${t.host.url}/api/topics/${id}`)).json()) as { summaryVersion: string };
  const getAbout = async (id: string) => (await (await fetch(`${t.host.url}/api/topics/${id}/about`)).json()) as TopicAbout;
  const putSummary = async (id: string, body: Record<string, unknown>) => {
    const res = await fetch(`${t.host.url}/api/topics/${id}/summary`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };

  const vEmpty = (await getTopic(topic.id)).summaryVersion;
  assert.match(vEmpty, /^[0-9a-f]{16}$/);
  assert.equal((await getAbout(topic.id)).summaryVersion, vEmpty);
  assert.match(topicText(t.topics.describe(topic.id)), new RegExp(`^摘要版本：${vEmpty}$`, 'm'));

  // First write into an unwritten empty summary succeeds without expectedVersion; same author can keep writing without friction.
  const v1 = t.topics.setSummary(topic.id, 'Alice 第一版', alice.id);
  assert.notEqual(v1, vEmpty);
  assert.equal((await getTopic(topic.id)).summaryVersion, v1);
  const v2 = t.topics.setSummary(topic.id, 'Alice 第二版', alice.id);
  assert.notEqual(v2, v1);

  // Even the same author is rejected when passing a stale expectedVersion explicitly.
  await assert.rejects(
    () => entry.invoke('topics.summary_set', { text: 'Alice 旧基线', expectedVersion: v1 }, { member: alice, topicId: topic.id }),
    (err: any) => err.status === 409 && err.data?.summary === 'Alice 第二版' && err.data?.summaryVersion === v2 && err.message.includes(v2) && err.message.includes('Alice 第二版'),
  );

  // Another member (Bob) without expectedVersion or with a stale version gets 409 with latest text and summaryVersion.
  await assert.rejects(
    () => entry.invoke('topics.summary_set', { text: 'Bob 未带版本' }, { member: bob, topicId: topic.id }),
    (err: any) => err.status === 409 && err.data?.summary === 'Alice 第二版' && err.data?.summaryVersion === v2 && err.message.includes(v2) && err.message.includes('Alice 第二版'),
  );
  await assert.rejects(
    () => entry.invoke('topics.summary_set', { text: 'Bob 带旧版本', expectedVersion: v1 }, { member: bob, topicId: topic.id }),
    (err: any) => err.status === 409 && err.data?.summary === 'Alice 第二版' && err.data?.summaryVersion === v2,
  );

  // Bob succeeds with the matching expectedVersion, becomes last author, and can follow up without expectedVersion.
  const bobSaved = await entry.invoke('topics.summary_set', { text: 'Alice 第二版 + Bob 补充', expectedVersion: v2 }, { member: bob, topicId: topic.id }) as { ok: true; summaryVersion: string };
  assert.equal(bobSaved.ok, true);
  assert.equal(bobSaved.summaryVersion, t.topics.summaryVersion(topic.id));
  const bobFollowUp = await entry.invoke('topics.summary_set', { text: 'Bob 续写' }, { member: bob, topicId: topic.id }) as { ok: true; summaryVersion: string };
  assert.equal(t.topics.summary(topic.id), 'Bob 续写');

  // External disk edit changes summaryVersion dynamically and invalidates Bob's implicit self-write ownership.
  writeFileSync(join(topic.dir, 'summary.md'), '磁盘外部手改\r\n第二行\r\n');
  const vDisk = (await getTopic(topic.id)).summaryVersion;
  assert.notEqual(vDisk, bobFollowUp.summaryVersion);
  assert.equal((await getAbout(topic.id)).summaryVersion, vDisk);
  await assert.rejects(
    () => entry.invoke('topics.summary_set', { text: 'Bob 覆盖外部编辑' }, { member: bob, topicId: topic.id }),
    (err: any) => err.status === 409 && err.data?.summary === '磁盘外部手改\n第二行' && err.data?.summaryVersion === vDisk,
  );
  const afterDisk = await entry.invoke('topics.summary_set', { text: 'Bob 合并外部编辑', expectedVersion: vDisk }, { member: bob, topicId: topic.id }) as { ok: true; summaryVersion: string };

  // Owner creating a topic with an initial non-empty summary records owner as last author.
  const seeded = t.topics.create({ title: '带初始摘要', summary: '机主写的初始摘要' });
  const seededV = t.topics.summaryVersion(seeded.id);
  await assert.rejects(
    () => entry.invoke('topics.summary_set', { text: 'Alice 盲写' }, { member: alice, topicId: seeded.id }),
    (err: any) => err.status === 409 && err.data?.summary === '机主写的初始摘要' && err.data?.summaryVersion === seededV,
  );
  // Owner can self-update seeded summary without expectedVersion, but HTTP conflict returns structured 409 payload.
  const badOwnerPut = await putSummary(seeded.id, { text: '机主旧版本', expectedVersion: '0000000000000000' });
  assert.equal(badOwnerPut.status, 409);
  assert.equal(badOwnerPut.body.summary, '机主写的初始摘要');
  assert.equal(badOwnerPut.body.summaryVersion, seededV);
  assert.equal((badOwnerPut.body.i18n as { key?: string } | undefined)?.key, 'host.err.summaryConflict');

  // Legacy topic with non-empty summary.md and no summaryAuthor in topic.json requires expectedVersion on first write.
  const legacy = t.topics.create({ title: '存量老主题' });
  writeFileSync(join(legacy.dir, 'summary.md'), '存量摘要\n');
  const legacyDisk = JSON.parse(readFileSync(join(legacy.dir, 'topic.json'), 'utf8'));
  delete legacyDisk.summaryAuthor;
  writeFileSync(join(legacy.dir, 'topic.json'), `${JSON.stringify(legacyDisk, null, 2)}\n`);

  // Restart host: summaryAuthor survives restart so Bob still self-writes freely while Alice and legacy writes require expectedVersion.
  await t.close(true);
  const again = await testHost(t.home);
  const againEntry = again.host.runtime.get('entry');
  const aliceAgain = again.members.get(alice.id)!;
  const bobAgain = again.members.get(bob.id)!;

  await assert.rejects(
    () => againEntry.invoke('topics.summary_set', { text: 'Alice 重启后盲写' }, { member: aliceAgain, topicId: topic.id }),
    (err: any) => err.status === 409 && err.data?.summaryVersion === afterDisk.summaryVersion,
  );
  const bobAfterRestart = await againEntry.invoke('topics.summary_set', { text: 'Bob 重启后自写' }, { member: bobAgain, topicId: topic.id }) as { ok: true; summaryVersion: string };
  assert.equal(again.topics.summary(topic.id), 'Bob 重启后自写');
  assert.equal(again.topics.summaryVersion(topic.id), bobAfterRestart.summaryVersion);

  const legacyV = again.topics.summaryVersion(legacy.id);
  const legacyRes = await fetch(`${again.host.url}/api/topics/${legacy.id}/summary`, {
    method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: '直接覆写存量' }),
  });
  assert.equal(legacyRes.status, 409);
  const legacyBody = await legacyRes.json() as { summary: string; summaryVersion: string };
  assert.deepEqual([legacyBody.summary, legacyBody.summaryVersion], ['存量摘要', legacyV]);
  const legacyOk = await fetch(`${again.host.url}/api/topics/${legacy.id}/summary`, {
    method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: '带版本更新存量', expectedVersion: legacyV }),
  });
  assert.equal(legacyOk.status, 200);
  await again.close();
});

test('sibling ordering, cross-level append, rebalance rollback, 13th midpoint halving, and anchor-based undo', async () => {
  const t = await testHost();
  try {
    const parent = t.topics.create({ title: 'Parent' });
    const other = t.topics.create({ title: 'Other' });
    const a = t.topics.create({ title: 'A', parentId: parent.id });
    const b = t.topics.create({ title: 'B', parentId: parent.id });
    const c = t.topics.create({ title: 'C', parentId: parent.id });
    const childOrder = (pid: string | null) => t.topics.page('tree', pid ?? '', '', null, 100).map((x) => x.id);

    // Reject conflicting or invalid placement arguments and raw order/pinned on HTTP PATCH.
    const patchHttp = async (id: string, body: object) => {
      const res = await fetch(`${t.host.url}/api/topics/${id}`, {
        method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
      });
      return { status: res.status, body: await res.json() as any };
    };
    assert.equal((await patchHttp(c.id, { beforeId: a.id, afterId: b.id })).status, 400);
    assert.equal((await patchHttp(c.id, { parentId: other.id, beforeId: a.id })).status, 400);
    assert.equal((await patchHttp(c.id, { order: 123 })).status, 400, 'raw order is not exposed on topics.update');
    assert.equal((await patchHttp(c.id, { pinned: true })).status, 400, 'retired pinned is rejected on topics.update');
    assert.equal((await patchHttp(c.id, { beforeId: other.id })).status, 400, 'anchor must share parent');
    assert.equal((await patchHttp(c.id, { beforeId: c.id })).status, 400, 'cannot anchor to self');

    // No-op placement writes nothing to disk or log.
    const logBeforeNoop = t.topics.log(50).length;
    const noopRes = t.topics.updateWithChange(b.id, { afterId: a.id });
    assert.equal(noopRes.change, undefined);
    assert.equal(t.topics.log(50).length, logBeforeNoop);

    // Force equal timestamps on A & B (100, 100) and C (200), reload host, then insert C before B -> triggers rebalance.
    for (const [one, ts] of [[a, 100], [b, 100], [c, 200]] as const) {
      const file = join(one.dir, 'topic.json');
      const disk = JSON.parse(readFileSync(file, 'utf8'));
      disk.createdAt = ts;
      delete disk.order;
      writeFileSync(file, `${JSON.stringify(disk, null, 2)}\n`);
    }
    await t.close(true);
    const t2 = await testHost(t.home);
    try {
      const treeEvents: any[] = [];
      t2.watchPush('topics.tree', (payload) => treeEvents.push(payload));
      const orderOf = (pid: string | null) => t2.topics.page('tree', pid ?? '', '', null, 100).map((x) => x.id);
      assert.deepEqual(orderOf(parent.id), [a.id, b.id, c.id].sort((x, y) => (x === c.id ? 1 : y === c.id ? -1 : x < y ? -1 : 1)));
      const [firstEq, secondEq] = orderOf(parent.id);
      const logCountBefore = t2.topics.log(100).length;
      const moved = t2.topics.updateWithChange(c.id, { beforeId: secondEq! });
      assert.ok(moved.change, 'rebalance records one user tree-log entry');
      assert.equal(t2.topics.log(100).length, logCountBefore + 1, 'rebalancing siblings emits exactly one log entry');
      assert.deepEqual(orderOf(parent.id), [firstEq, c.id, secondEq]);
      assert.deepEqual([t2.topics.get(firstEq!)!.order, t2.topics.get(c.id)!.order, t2.topics.get(secondEq!)!.order], [1024, 2048, 3072]);
      assert.equal(treeEvents.length, 1, 'rebalance emits one topics.tree event');
      assert.equal(treeEvents[0].reorderedParent, parent.id);

      // Undo restores C after secondEq (not before firstEq despite old createdAt=200 < 1024!).
      t2.topics.undo(moved.change!.id);
      assert.deepEqual(orderOf(parent.id), [firstEq, secondEq, c.id]);

      // 13 consecutive midpoint halvings inside a 1ms gap near Date.now() (~1.798e12):
      // the 12th/13th exhausts IEEE-754 mantissa and triggers rebalance, and undoing an earlier change still restores cleanly.
      const gapParent = t2.topics.create({ title: 'GapParent' });
      const baseMs = Date.now();
      const left = t2.topics.create({ title: 'Left', parentId: gapParent.id });
      const right = t2.topics.create({ title: 'Right', parentId: gapParent.id });
      const firstMoved = t2.topics.create({ title: 'FirstMoved', parentId: gapParent.id });
      const tailAnchor = t2.topics.create({ title: 'TailAnchor', parentId: gapParent.id });
      const extras = Array.from({ length: 14 }, (_, i) => t2.topics.create({ title: `Item${i}`, parentId: gapParent.id }));
      for (const [one, ts] of [[left, baseMs], [right, baseMs + 1], [firstMoved, baseMs + 2], [tailAnchor, baseMs + 3], ...extras.map((e, i) => [e, baseMs + 10 + i] as const)] as const) {
        const file = join(one.dir, 'topic.json');
        const disk = JSON.parse(readFileSync(file, 'utf8'));
        disk.createdAt = ts;
        delete disk.order;
        writeFileSync(file, `${JSON.stringify(disk, null, 2)}\n`);
      }
      await t2.close(true);
      const t3 = await testHost(t.home);
      try {
        const gapEvents: any[] = [];
        t3.watchPush('topics.tree', (payload) => gapEvents.push(payload));
        const gapOrder = () => t3.topics.page('tree', gapParent.id, '', null, 100).map((x) => x.id);
        // Move firstMoved between left & right BEFORE rebalance (its beforeAnchor is after right, before tailAnchor — neither moves later!).
        const earlyChange = t3.topics.updateWithChange(firstMoved.id, { beforeId: right.id }).change!;
        for (const item of extras) {
          const res = t3.topics.updateWithChange(item.id, { beforeId: right.id });
          assert.ok(res.change);
        }
        assert.deepEqual(gapOrder(), [left.id, firstMoved.id, ...extras.map((e) => e.id), right.id, tailAnchor.id]);
        assert.ok(gapEvents.some((e) => e.reorderedParent === gapParent.id), 'precision exhaustion triggers sibling rebalance');
        // Undo the earlier pre-rebalance change (earlyChange): recomputes order relative to post-rebalance right & tailAnchor!
        t3.topics.undo(earlyChange.id);
        const afterUndoEarly = gapOrder();
        assert.equal(afterUndoEarly.indexOf(firstMoved.id), afterUndoEarly.indexOf(right.id) + 1, 'earlier pre-rebalance change undoes cleanly using post-rebalance neighbor orders');
        assert.equal(afterUndoEarly.indexOf(tailAnchor.id), afterUndoEarly.indexOf(firstMoved.id) + 1);

        // Cross-level reparent appends to the end of target parent and newly created topic appends after it.
        const movedCross = t3.topics.updateWithChange(extras[0]!.id, { parentId: other.id });
        assert.equal(t3.topics.page('tree', other.id, '', null, 100).at(-1)!.id, extras[0]!.id);
        const newer = t3.topics.create({ title: 'Newer', parentId: other.id });
        assert.deepEqual(t3.topics.page('tree', other.id, '', null, 100).map((x) => x.id), [extras[0]!.id, newer.id]);
        // Undo cross-level move puts extras[0] back into gapParent in its original position (after left, before extras[1]).
        t3.topics.undo(movedCross.change!.id);
        const restoredGap = gapOrder();
        assert.equal(restoredGap.indexOf(extras[0]!.id), restoredGap.indexOf(left.id) + 1);

        // Unreliable reorder undo returns 409: moved away to another parent, or recorded neighbors inverted/removed.
        const uParent = t3.topics.create({ title: 'Undo409' });
        const u1 = t3.topics.create({ title: 'U1', parentId: uParent.id });
        const u2 = t3.topics.create({ title: 'U2', parentId: uParent.id });
        const u3 = t3.topics.create({ title: 'U3', parentId: uParent.id });
        const u4 = t3.topics.create({ title: 'U4', parentId: uParent.id });
        const moveU2ToEnd = t3.topics.updateWithChange(u2.id, { afterId: u4.id }); // beforeAnchor: after u1, before u3
        t3.topics.update(u1.id, { afterId: u3.id }); // invert u1 and u3 -> [u3, u1, u4, u2]
        assert.throws(() => t3.topics.undo(moveU2ToEnd.change!.id), { status: 409 });
        const moveU4First = t3.topics.updateWithChange(u4.id, { beforeId: u3.id });
        t3.topics.update(u4.id, { parentId: other.id }); // moved to another parent
        assert.throws(() => t3.topics.undo(moveU4First.change!.id), { status: 409 });

        // Rollback on rebalance log failure: sibling orders on disk, in memory, and in index stay untouched and zero push emitted.
        const rbParent = t3.topics.create({ title: 'Rollback' });
        const r1 = t3.topics.create({ title: 'R1', parentId: rbParent.id });
        const r2 = t3.topics.create({ title: 'R2', parentId: rbParent.id });
        const r3 = t3.topics.create({ title: 'R3', parentId: rbParent.id });
        for (const [one, ts] of [[r1, 500], [r2, 500], [r3, 600]] as const) {
          const file = join(one.dir, 'topic.json');
          const disk = JSON.parse(readFileSync(file, 'utf8'));
          disk.createdAt = ts;
          delete disk.order;
          writeFileSync(file, `${JSON.stringify(disk, null, 2)}\n`);
        }
        await t3.close(true);
        const t4 = await testHost(t.home);
        try {
          const rbEvents: any[] = [];
          t4.watchPush('topics.tree', (payload) => rbEvents.push(payload));
          const logPath = join(t.home, 'topics', 'tree-log.jsonl');
          const savedLog = readFileSync(logPath, 'utf8');
          const [rbFirst, rbSecond] = t4.topics.page('tree', rbParent.id, '', null, 100).map((x) => x.id);
          // Replace tree-log.jsonl with a directory so appendFileSync fails right after siblings are written.
          rmSync(logPath);
          mkdirSync(logPath);
          try {
            assert.throws(() => t4.topics.update(r3.id, { beforeId: rbSecond! }));
          } finally {
            rmSync(logPath, { recursive: true });
            writeFileSync(logPath, savedLog);
          }
          assert.equal(rbEvents.length, 0, 'failed rebalance emits zero topics.tree pushes');
          assert.deepEqual(t4.topics.page('tree', rbParent.id, '', null, 100).map((x) => x.id), [rbFirst, rbSecond, r3.id]);
          for (const id of [rbFirst!, rbSecond!, r3.id]) {
            assert.equal(t4.topics.get(id)!.order, undefined, `in-memory order rolled back for ${id}`);
            const disk = JSON.parse(readFileSync(join(t.home, 'topics', id, 'topic.json'), 'utf8'));
            assert.equal(disk.order, undefined, `disk order rolled back for ${id}`);
          }

          // Rename with no-op adjacent anchor must NOT record beforeAnchor or revert a later drag when undone.
          const noOpP = t4.topics.create({ title: 'NoOpRename' });
          const na = t4.topics.create({ title: 'NA', parentId: noOpP.id });
          const nb = t4.topics.create({ title: 'NB', parentId: noOpP.id });
          const nc = t4.topics.create({ title: 'NC', parentId: noOpP.id });
          const renameRes = t4.topics.updateWithChange(nb.id, { title: 'NB2', afterId: na.id });
          assert.equal(renameRes.change?.beforeAnchor, undefined, 'no-op anchor is not recorded on rename');
          t4.topics.update(nb.id, { afterId: nc.id });
          t4.topics.undo(renameRes.change!.id);
          assert.deepEqual(t4.topics.page('tree', noOpP.id, '', null, 50).map((x) => x.title), ['NA', 'NC', 'NB']);

          // Cross-level undo when all recorded original neighbors disappeared and new occupants exist rejects with 409.
          const cxFrom = t4.topics.create({ title: 'CxFrom' });
          const cxTo = t4.topics.create({ title: 'CxTo' });
          const ca = t4.topics.create({ title: 'CA', parentId: cxFrom.id });
          const cb = t4.topics.create({ title: 'CB', parentId: cxFrom.id });
          const cc = t4.topics.create({ title: 'CC', parentId: cxFrom.id });
          const cxMove = t4.topics.updateWithChange(cb.id, { parentId: cxTo.id }).change!;
          t4.topics.archive(ca.id);
          t4.topics.archive(cc.id);
          t4.topics.create({ title: 'CD', parentId: cxFrom.id });
          assert.throws(() => t4.topics.undo(cxMove.id), { status: 409 });

          // Rebalance where the moved topic's numeric order stays identical (2048 -> 2048) while its rank changes still logs one undoable change.
          const colP = t4.topics.create({ title: 'Collision' });
          const cx = t4.topics.create({ title: 'X', parentId: colP.id });
          const ca2 = t4.topics.create({ title: 'A', parentId: colP.id });
          const cb2 = t4.topics.create({ title: 'B', parentId: colP.id });
          await t4.close(true);
          for (const one of [cx, ca2, cb2]) {
            const file = join(one.dir, 'topic.json');
            const disk = JSON.parse(readFileSync(file, 'utf8'));
            disk.createdAt = 1800000000000;
            delete disk.order;
            if (one.id === cx.id) disk.order = 2048;
            writeFileSync(file, `${JSON.stringify(disk, null, 2)}\n`);
          }
          const t5 = await testHost(t.home);
          try {
            const colOrder = () => t5.topics.page('tree', colP.id, '', null, 50).map((x) => x.title);
            const prevTitles = colOrder();
            const logBefore = t5.topics.log(500).length;
            const secondSibling = t5.topics.page('tree', colP.id, '', null, 50)[2]!;
            const colRes = t5.topics.updateWithChange(cx.id, { beforeId: secondSibling.id });
            assert.equal(t5.topics.log(500).length - logBefore, 1, 'same-number rebalance still records one undoable tree-log entry');
            assert.equal(t5.topics.log(1)[0]?.id, colRes.change?.id);
            assert.ok(colRes.change?.beforeAnchor);
            assert.notDeepEqual(colOrder(), prevTitles);
            t5.topics.undo(colRes.change!.id);
            assert.deepEqual(colOrder(), prevTitles);
          } finally {
            await t5.close();
          }
        } finally {
          await t4.close(true).catch(() => {});
        }
      } finally {
        await t3.close(true).catch(() => {});
      }
    } finally {
      await t2.close(true).catch(() => {});
    }
  } finally {
    await t.close(true).catch(() => {});
  }
});
