import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, readdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { renamePath } from '#platform';
import { address } from '../src/core/address.ts';
import type { LiveTurn, TurnRecord } from '../src/core/a2a.ts';
import { messageGist, withFiles, withoutLeadingAttachments } from '../src/core/messages.ts';
import type { MessageLocation, Messages } from '../src/core/messages.ts';
import type { Member, Message, Part } from '../src/core/types.ts';
import { Phase, type MemoryHit, type TurnEndContext } from 'hostlet/sdk';
import type { Events } from '../src/runtime/runtime.ts';
import { topicPathResource } from '../src/core/resource.ts';
import { writeTurnTrace } from '../src/core/turn-traces.ts';
import { captureRegistrations, consumeCards, mention, onPhase, pauseTurnInput, runSessionMcp, runTurnInit, testDirectory, testHost, until } from './helpers.ts';
import type { AddressLabelResolver } from '../src/sdk/contracts.ts';

type Host = Awaited<ReturnType<typeof testHost>>;
type WithRefs<T> = T & { replyToDeleted?: true; threadDeleted?: true };
const owner = { kind: 'member', id: 'owner' } as const;

async function json<T>(t: Host, path: string, options?: RequestInit): Promise<T> {
  const response = await fetch(`${t.host.url}${path}`, options);
  assert.equal(response.status, 200);
  return await response.json() as T;
}

function remove(t: Host, id: string) {
  return json<ReturnType<Messages['remove']>>(t, `/api/messages/${id}`, { method: 'DELETE' });
}

test('a bounded floor page starts at any visible message and scrolls in either direction', async () => {
  const t = await testHost();
  const topic = t.topics.create({ title: 'thread pages' });
  const head = t.messages.publish({ topicId: topic.id, from: owner, content: 'head' });
  const one = t.messages.publish({ topicId: topic.id, from: owner, content: 'one', replyTo: head.id });
  const two = t.messages.publish({ topicId: topic.id, from: owner, content: 'two', replyTo: one.id });
  const three = t.messages.publish({ topicId: topic.id, from: owner, content: 'three', replyTo: two.id });
  const ids = (page: Message[]) => page.map((m) => m.id);
  assert.deepEqual(ids(t.messages.page(topic.id, { thread: head.id })), [head.id]);
  assert.deepEqual(ids(t.messages.page(topic.id, { thread: two.id })), [head.id, one.id, two.id]);
  assert.deepEqual(ids(t.messages.page(topic.id, { thread: three.id, limit: 2 })), [two.id, three.id]);
  assert.deepEqual(ids(t.messages.page(topic.id, { thread: head.id, limit: 2 })), [head.id]);
  assert.deepEqual(ids(t.messages.page(topic.id, { thread: head.id, after: one.seq!, limit: 2 })), [two.id, three.id]);
  assert.deepEqual(ids(t.messages.page(topic.id, { thread: head.id, before: three.seq!, limit: 1 })), [two.id]);
  assert.deepEqual(ids(t.messages.page(topic.id, { thread: head.id, from: one.seq!, limit: 2 })), [one.id, two.id]);
  assert.deepEqual(t.messages.page(topic.id, { thread: head.id, limit: 0 }), []);
  assert.deepEqual(t.messages.page(topic.id, { thread: head.id, limit: -2 }), []);

  let tail = three;
  for (let i = 4; i <= 55; i++) {
    tail = t.messages.publish({ topicId: topic.id, from: owner, content: `reply ${i}`, replyTo: tail.id });
  }
  const page = t.messages.page(topic.id, { thread: tail.id });
  assert.equal(page.length, 20);
  assert.equal(page[0]!.floorEarlier, 36);
  assert.equal(page.at(-1)!.id, tail.id);
  const prev = t.messages.page(topic.id, { thread: tail.id, before: page[0]!.seq! });
  assert.equal(prev.length, 20);
  assert.equal(prev[0]!.floorEarlier, 16);
  assert.deepEqual(t.messages.page(topic.id, { thread: one.id, after: prev.at(-1)!.seq! }), page);
  const floors = t.messages.page(topic.id, { view: 'floors' });
  assert.deepEqual(ids(floors), [head.id, ...ids(page)]);
  const first = t.messages.page(topic.id, { thread: three.id, before: prev[0]!.seq! });
  assert.equal(first.length, 16);
  assert.equal(first[0]!.floorEarlier, undefined);
  assert.equal(new Set(ids([...first, ...prev, ...page])).size, 56);
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  t.messages.publish({ topicId: topic.id, from: owner, content: 'hidden', replyTo: head.id, visibility: [ann.id] });
  const last = t.messages.publish({ topicId: topic.id, from: owner, content: 'public', replyTo: tail.id });
  assert.equal(t.messages.page(topic.id, { thread: last.id, limit: 1 })[0]!.floorEarlier, 56);
  assert.equal(t.messages.forMember(ann.id).page(topic.id, { thread: last.id, limit: 1 })[0]!.floorEarlier, 57);

  await t.close();
});

test('a batch move validates every selected message before revising the channel', async () => {
  const t = await testHost();
  const topic = t.topics.create({ title: '批量移动' });
  const publish = (content: string, thread?: string) => t.messages.publish({ topicId: topic.id, from: owner, content, replyTo: thread });
  const source = publish('Source'), destination = publish('Destination');
  const first = publish('First reply', source.id), second = publish('Second reply', source.id);
  const path = `/api/messages/${first.id}/move`;
  const move = (ids: string[]) => fetch(t.host.url + path, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ replyTo: destination.id, ids }),
  });
  const channel = join(topic.dir, 'channel.jsonl');
  const before = readFileSync(channel, 'utf8');
  assert.equal((await move([second.id, destination.id])).status, 400);
  assert.equal(readFileSync(channel, 'utf8'), before);
  assert.equal(t.messages.get(first.id)?.thread, source.id);
  const response = await move([second.id]);
  assert.equal(response.status, 200);
  const moved = await response.json() as Message[];
  assert.deepEqual(moved.map((m) => [m.id, m.seq, m.thread]), [first, second].map((m) => [m.id, m.seq, destination.id]));
  assert.deepEqual(t.messages.page(topic.id, { thread: destination.id, after: 0 }).map((m) => m.id), [destination.id, first.id, second.id]);
  await t.close();
});

test('a forward uses the destination default or names in the new note and keeps one receipt for the originals', async () => {
  const t = await testHost();
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const bob = t.members.save({ name: 'Bob', handle: 'bob', adapter: 'echo' });
  t.config.set('settings', 'a2a.defaultMember', ann.id);
  const source = t.topics.create({ title: '来源' });
  const target = t.topics.create({ title: '去向', routing: { mode: 'fix', target: bob.id } });
  const first = t.messages.publish({ topicId: source.id, from: owner, content: '@ann original first' });
  const second = t.messages.publish({ topicId: source.id, from: owner, content: 'original second', replyTo: first.id });
  const hidden = t.messages.publish({ topicId: source.id, from: owner, content: 'hidden', visibility: [ann.id] });
  t.a2a.hold(true);
  const path = `/api/topics/${target.id}/relay`;
  const forward = (content: string, messageIds = [second.id, first.id]) => ({ method: 'POST',
    headers: { 'content-type': 'application/json' }, body: JSON.stringify({ fromTopic: source.id, messageIds, content }),
  });
  assert.equal((await fetch(t.host.url + path, forward('', [first.id, hidden.id]))).status, 404);
  assert.equal((await fetch(t.host.url + path, forward('', []))).status, 400);
  assert.equal(t.messages.page(target.id).length, 0);
  const automatic = await json<{ targets: string[]; message: Message }>(t, path, forward(''));
  const firstLink = `#${address.message(source.id, first.id)}`, secondLink = `#${address.message(source.id, second.id)}`;
  assert.ok(automatic.message.content.indexOf(firstLink) < automatic.message.content.indexOf(secondLink));
  assert.ok(automatic.message.content.includes('@ann original first'));
  assert.deepEqual(automatic.targets, [bob.id]);
  const receipt = t.messages.page(source.id).find((m) => m.parts.some((part) => part.type === 'reference' && part.dir === 'out'))!;
  assert.equal(receipt.thread, first.id);
  assert.deepEqual(automatic.message.parts.find((part) => part.type === 'reference'),
    { type: 'reference', dir: 'in', address: address.message(source.id, receipt.id), title: source.title });

  const called = await json<typeof automatic>(t, path, forward('@ann 请看转发'));
  assert.deepEqual(called.targets, [ann.id]);
  assert.deepEqual(t.a2a.unread(target.id).map(({ messageId, memberId }) => [messageId, memberId]).sort(),
    [[automatic.message.id, bob.id], [called.message.id, ann.id]].sort());
  assert.equal(t.messages.page(target.id).length, 2);
  const onMain = t.messages.publish({ topicId: source.id, from: owner, content: 'another floor' });
  await json(t, path, forward('', [onMain.id, second.id]));
  assert.equal(t.messages.page(source.id).at(-1)?.thread, null);
  await t.close();
});

test('a targeted relay intersects the delivery audience with the destination root before picking recipients', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  t.a2a.hold(true);
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const bob = t.members.save({ name: 'Bob', handle: 'bob', adapter: 'echo' });
  const cat = t.members.save({ name: 'Cat', handle: 'cat', adapter: 'echo' });
  const source = t.topics.create({ title: 'From' });
  const target = t.topics.create({ title: 'To', routing: { mode: 'fix', target: cat.id } });
  const head = t.messages.publish({ topicId: target.id, from: owner, content: 'limited', visibility: [ann.id, bob.id, owner.id] });
  const child = t.messages.publish({ topicId: target.id, from: owner, content: 'child', replyTo: head.id });
  const input = { from: { kind: 'member' as const, id: ann.id }, fromTopic: source.id, topicId: target.id,
    replyTo: child.id, content: 'reply', visibility: [ann.id, bob.id, cat.id] };
  assert.throws(() => t.a2a.send({ ...input, targets: [cat.id] }), /没有可见/);
  assert.throws(() => t.a2a.send(input), /不会回退到主题默认投递对象/);
  assert.deepEqual([t.messages.lastSeq(source.id), t.messages.lastSeq(target.id)], [0, 2]);
  const { message, targets } = t.a2a.send({ ...input, targets: [ann.id] });
  assert.deepEqual(targets, [ann.id], 'explicit eligible target succeeds within intersected floor audience');
  assert.deepEqual(message.visibility, [ann.id, bob.id]);
  const receipt = t.messages.forMember(bob.id).page(source.id)[0]!;
  assert.deepEqual(receipt.visibility, message.visibility);
  assert.equal(t.messages.forMember(cat.id).get(message.id), undefined);
  assert.equal(t.messages.forMember(owner.id).get(receipt.id), undefined);
});

test('cross-topic hand-offs and forwards select an eligible default or sender and reject an empty delivery', async () => {
  const t = await testHost();
  t.a2a.hold(true);
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const bob = t.members.save({ name: 'Bob', handle: 'bob', adapter: 'echo' });
  const cat = t.members.save({ name: 'Cat', handle: 'cat', adapter: 'echo' });
  t.config.set('settings', 'a2a.defaultMember', bob.id);
  const source = t.topics.create({ title: 'Source' });
  const target = t.topics.create({});
  const original = t.messages.publish({ topicId: source.id, from: owner, content: '@cat in the original' });
  const tool = await memberTool(t, source.id, ann);
  const relay = (content: string, messageIds?: string[], targets?: string[]) =>
    tool('post_to_topic', { topicId: target.id, content, ...(messageIds ? { messageIds } : {}), ...(targets ? { targets } : {}) });
  const last = () => t.messages.page(target.id).at(-1)!;

  for (const ids of [undefined, [original.id]]) {
    const unnamed = await relay('请评估', ids);
    assert.equal(unnamed.isError, true, 'a member opening a floor elsewhere names who takes it');
    assert.match(unnamed.text, /显式指定收件人/);
    assert.equal((await relay('@bob 请评估', ids)).isError, true, 'leading @ without targets is rejected on a new floor');
    assert.equal((await relay('请评估', ids, ['@bob'])).isError, false);
    assert.deepEqual(last().to, [bob.id]);
  }
  t.topics.update(target.id, { members: [ann.id, cat.id] });
  const direct = t.a2a.send({ topicId: target.id, fromTopic: source.id, from: { kind: 'member', id: ann.id }, content: 'unnamed, in process' });
  assert.deepEqual(direct.targets, [ann.id], 'the global default does not work there: the sender itself takes it');
  for (const ids of [undefined, [original.id]]) {
    assert.equal((await relay('请评估', ids, ['@bob'])).isError, true, 'a named but excluded member is not an invitation to reroute');
  }

  t.topics.update(target.id, { routing: { mode: 'fix', target: cat.id } });
  const restricted = { topicId: target.id, fromTopic: source.id, from: { kind: 'member', id: ann.id } as const, content: 'private' };
  const privateTurn = t.a2a.send({ ...restricted, visibility: [ann.id] });
  assert.deepEqual(privateTurn.targets, [ann.id], 'check visibility before choosing a default');

  t.topics.update(target.id, { members: [cat.id], routing: { mode: 'recent' } });
  const counts = () => [t.messages.lastSeq(source.id), t.messages.lastSeq(target.id), t.a2a.unread(target.id).length];
  const before = counts();
  const refused = await relay('请评估', undefined, ['@ann']);
  assert.equal(refused.isError, true);
  assert.match(refused.text, /不在这个主题的成员里/);
  const human = await fetch(`${t.host.url}/api/topics/${target.id}/relay`, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ fromTopic: source.id, content: '请处理', messageIds: [original.id] }) });
  assert.equal(human.status, 409);
  assert.equal(t.topics.get(target.id)!.title, '新主题');
  assert.deepEqual(counts(), before, 'a rejected delivery writes neither message, receipt nor pending work');
  await t.close();
});

async function memberTool(t: Host, topicId: string, member: Member) {
  const servers = await runSessionMcp(t.host.runtime, { topicId, member });
  const { url, headers } = servers.find((server) => server.name === 'hostlet')!;
  return async (name: string, args: unknown) => {
    const response = await fetch(url!, {
      method: 'POST', headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    });
    const { result } = await response.json() as { result: { isError?: boolean; content: { text: string }[] } };
    return { text: result.content[0]!.text, isError: result.isError === true };
  };
}

const search = (t: Host, q: string) => json<{ hits: MemoryHit[] }>(t, `/api/memory/search?q=${encodeURIComponent(q)}`);
const topicList = (t: Host) => json<{ id: string; unreadCount: number; lastActiveAt: number }[]>(t, '/api/topics');

test('member input expands exact attachment names and lists only unreferenced paths afterwards', () => {
  const dir = '/local/topic';
  const names = ['image (95).png', '架构 [v2] (2) + $&.png', 'image (97).png'];
  const attachments = names.map((name) => 'attachments/' + name);
  const [first, middle, last] = names;
  const paths = attachments.map((path) => join(dir, path));
  const text = `[${last}] 对照 [${first}] 和 [${last}]，保留 [${middle!.replace('+', ' ')}]`;
  assert.equal(withFiles({ content: text, attachments }, dir),
    `[${last}：${paths[2]}] 对照 [${first}：${paths[0]}] 和 [${last}：${paths[2]}]，保留 [${middle!.replace('+', ' ')}]\n（附件：${paths[1]}）`);
  assert.equal(withFiles({ content: `[${middle}]`, attachments: [attachments[1]!] }, dir), `[${middle}：${paths[1]}]`);
  const lead = `[${middle}] [${first}]\n对照两张图`;
  assert.equal(withoutLeadingAttachments({ content: lead, attachments }), '对照两张图');
  assert.equal(withoutLeadingAttachments({ content: `[${middle}]`, attachments }), `[${middle}]`);
});

test('chat keeps local attachment references scoped to their topic and reads the current original', async (tc) => {
  const t = await testHost();
  tc.after(() => t.close());
  const topic = t.topics.create({ title: 'Original files' });
  const other = t.topics.create({ title: 'Other topic' });
  const base = '/api/topics/' + topic.id;
  const origin = t.host.url;
  const dir = realpathSync.native(t.host.home.root);
  const left = join(dir, 'left'), right = join(dir, 'right');
  mkdirSync(left); mkdirSync(right);
  const name = 'notes [1] #.txt', first = join(left, name), second = join(right, name);
  writeFileSync(first, 'first original');
  writeFileSync(second, 'second original');
  writeFileSync(join(left, 'sibling.txt'), 'unselected sibling');
  const post = (path: string, body: object, from = origin) => fetch(origin + path, {
    method: 'POST', headers: { origin: from, 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const reference = (path: string) => json<ReturnType<Messages['saveAttachment']>>(t, base + '/attachments/reference', {
    method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify({ source: pathToFileURL(path).href }),
  });
  assert.equal((await post(base + '/attachments/reference', { source: first }, 'https://not-the-host.invalid')).status, 403);
  assert.equal((await post(base + '/attachments/reference', { source: left })).status, 404);
  assert.equal((await post(base + '/attachments/reference', { source: 'https://not-a-file.invalid/file' })).status, 400);
  const uploaded = t.messages.saveAttachment(topic.id, name, Buffer.from('earlier upload'));
  const one = await reference(first), two = await reference(second);
  const later = t.messages.saveAttachment(topic.id, name, Buffer.from('later upload'));
  assert.deepEqual([uploaded.name, one.name, two.name, later.name], [name, 'notes [1] # (2).txt', 'notes [1] # (3).txt', 'notes [1] # (4).txt']);
  assert.deepEqual(readdirSync(join(topic.dir, 'attachments')).sort(), [later.name, uploaded.name].sort());
  const load = (file: typeof one) => fetch(origin + base + '/attachments/' + encodeURIComponent(file.name));
  assert.equal(await (await load(uploaded)).text(), 'earlier upload');
  assert.equal(await (await load(one)).text(), 'first original');
  assert.equal(await (await load(two)).text(), 'second original');
  assert.equal((await fetch(origin + base + '/attachments/sibling.txt')).status, 404);
  assert.equal((await fetch(origin + base + '/attachments/' + encodeURIComponent('left/' + one.name))).status, 404);
  const attachments = [one.path, two.path, uploaded.path];
  assert.equal((await post('/api/topics/' + other.id + '/messages', { content: 'foreign attachment', attachments: [one.path] })).status, 400);
  const response = await post(base + '/messages', { content: '[' + one.name + '] [' + two.name + ']', attachments });
  assert.equal(response.status, 200);
  const { message } = await response.json() as { message: Message };
  assert.deepEqual(message.attachments, attachments);
  assert.equal(withFiles(message, topic.dir), '[' + one.name + '：' + first + '] [' + two.name + '：' + second + ']\n（附件：' + join(topic.dir, uploaded.path) + '）');

  writeFileSync(first, 'changed original');
  assert.equal(await (await load(one)).text(), 'changed original');
  const fileQuery = new URLSearchParams({ root: '0', path: one.path });
  const file = await json<{ text: string; resource: string }>(t, base + '/file?' + fileQuery);
  assert.equal(file.text, 'changed original');
  assert.equal(file.resource, topicPathResource(topic.id, one.path));
  const resource = new URLSearchParams({ resource: file.resource });
  assert.equal((await fetch(origin + base + '/files/edit?' + resource)).status, 403);
  await renamePath(first, join(left, 'moved.txt'));
  assert.equal((await load(one)).status, 404);
  symlinkSync(second, first);
  assert.equal((await load(one)).status, 404);
  assert.equal((await fetch(origin + base + '/file?' + fileQuery)).status, 404);
  assert.match(withFiles(message, topic.dir), /原件不可用/);
  assert.equal(await (await load(two)).text(), 'second original');
});

/** A message as the host sends it out: with the words that stand for it. */
const out = <T extends Message>(message: T) => ({ ...message, gist: messageGist(message) });

test('a message is named by its last piece of text when it said several, skipping a trailing NO_REPLY', () => {
  const text = (value: string): Part => ({ type: 'text', text: value });
  const tool = { type: 'tool', id: 't', name: 'Read', input: '', status: 'done' } as Part;
  const worked = { content: '先读 RFC\n\n结论：改好了\n\nNO_REPLY', attachments: [],
    parts: [text('先读 RFC'), tool, text('结论：改好了'), text('NO_REPLY')] };
  assert.equal(messageGist(worked), '结论：改好了');
  assert.equal(messageGist({ content: '一段话', attachments: [], parts: [text('一段话'), tool] }), '一段话');
  const lead = '[a.png] 看这张图';
  assert.equal(messageGist({ content: lead, attachments: ['attachments/a.png'], parts: [] }), '看这张图');
  assert.equal([...messageGist({ content: '长'.repeat(500), attachments: [], parts: [] })].length, 200, 'the gist stays a few lines long');
});

test('numbered prose stays literal in member input and excerpts', () => {
  const dir = '/local/topic';
  const attachments = ['attachments/image (95).png'];
  const path = join(dir, attachments[0]!);
  const content = '[图片1] [附件02] [Image 1] [File 2] [图片9] 是正文';
  const plain = { content, attachments: [] };
  assert.equal(withoutLeadingAttachments(plain), content);
  assert.equal(withoutLeadingAttachments({ content: '[图片9] 继续讨论', attachments }), '[图片9] 继续讨论');
  assert.equal(withoutLeadingAttachments({ content, attachments }), content);
  assert.equal(withFiles(plain, dir), content);
  assert.equal(withFiles({ content, attachments }, dir), `${content}\n（附件：${path}）`);
  assert.equal(withFiles({ content: `${content} [image (95).png]`, attachments }, dir), `${content} [image (95).png：${path}]`);
});

test('a fixed message address reports its position, floor and visibility even after the topic is archived', async () => {
  const t = await testHost();
  const topic = t.topics.create({ title: 'Message addresses' });
  const other = t.topics.create({ title: 'Another topic' });
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const head = t.messages.publish({ topicId: topic.id, from: owner, content: 'Open a floor' });
  const child = t.messages.publish({ topicId: topic.id, from: owner, content: 'Inside the floor', replyTo: head.id });
  const live = t.messages.openReply({ topicId: topic.id, memberId: ann.id, turnId: 'turn_locate', replyTo: head.id });
  const locate = (mid: string, id = topic.id) => json<MessageLocation>(t, `/api/topics/${id}/messages/${mid}/locate`);

  assert.deepEqual(await locate(head.id), { status: 'ok', id: head.id, seq: head.seq, thread: null, threadSeq: null, floorSeq: child.seq });
  assert.deepEqual(await locate(child.id), { status: 'ok', id: child.id, seq: child.seq, thread: head.id, threadSeq: head.seq, floorSeq: child.seq });
  assert.deepEqual(await locate(live.id), { status: 'live', id: live.id, thread: head.id, threadSeq: head.seq, floorSeq: child.seq });
  assert.deepEqual(await locate('msg_absent'), { status: 'missing' });
  assert.deepEqual(await locate(child.id, other.id), { status: 'missing' });

  await remove(t, head.id);
  assert.deepEqual(await locate(head.id), { status: 'deleted' });
  assert.deepEqual(await locate(head.id, other.id), { status: 'missing' });
  const finished = t.messages.closeReply(live.id, { content: 'Done', parts: [], status: 'completed' });
  t.topics.archive(topic.id);
  assert.deepEqual(await locate(finished.id), { status: 'ok', id: finished.id, seq: finished.seq, thread: head.id, threadSeq: null, floorSeq: finished.seq });
  assert.deepEqual(await locate(head.id), { status: 'deleted' });
  await t.close();
});

test('messages project per-member readBy receipts from the SQLite index across folded floors, visibility scopes, live pushes and rebuilds', async (ctx) => {
  const t = await testHost();
  let reopened: Awaited<ReturnType<typeof testHost>> | undefined;
  let rebuilt: Awaited<ReturnType<typeof testHost>> | undefined;
  ctx.after(async () => {
    await rebuilt?.close();
    await reopened?.close();
    await t.close();
  });
  type MessageWithReceipts = Message & { readBy?: Record<string, { replyId: string; state: 'answered' | 'read' | 'failed' | 'canceled' }> };
  type ReadsEvent = { topicId: string; receipts: Record<string, Record<string, { replyId: string; state: string }>> };
  const readsEvents: ReadsEvent[] = [];
  t.watchPush('message.reads', (payload) => readsEvents.push(payload as ReadsEvent));

  const topic = t.topics.create({ title: 'Message reads projection' });
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const bob = t.members.save({ name: 'Bob', handle: 'bob', adapter: 'echo' });
  const cyd = t.members.save({ name: 'Cyd', handle: 'cyd', adapter: 'echo' });
  const fromMember = (id: string) => ({ kind: 'member' as const, id });
  const detail = (mid: string, host = t) => json<MessageWithReceipts>(host, `/api/topics/${topic.id}/messages/${mid}`);

  const head = t.messages.publish({ topicId: topic.id, from: owner, content: 'Floor head', to: [ann.id, bob.id, cyd.id] });
  const otherFloor = t.messages.publish({ topicId: topic.id, from: owner, content: 'Other floor' });
  // Unrelated reply with replyTo=head.id (no read) and a system notice with read must not populate readBy.
  t.messages.publish({ topicId: topic.id, from: fromMember(ann.id), content: 'No read claim', replyTo: head.id });
  t.messages.publish({ topicId: topic.id, from: { kind: 'system', id: ann.id }, content: 'System notice', replyTo: head.id, read: [head.id] });
  assert.equal((await detail(head.id)).readBy, undefined);
  assert.equal(readsEvents.length, 0);

  // 1. publish with read pushes message.reads and attaches readBy.
  const annFirst = t.messages.publish({
    topicId: topic.id, from: fromMember(ann.id), content: 'Ann first reply', replyTo: head.id, read: [head.id],
  });
  assert.deepEqual(readsEvents.at(-1), { topicId: topic.id, receipts: { [head.id]: { [ann.id]: { replyId: annFirst.id, state: 'answered' } } } });

  // 2. Cross-floor newer reply overrides earlier reply; silent completed reply projects state='read'.
  const annCross = t.messages.publish({
    topicId: topic.id, from: fromMember(ann.id), content: 'Ann cross-floor reply', replyTo: otherFloor.id, read: [head.id],
  });
  const bobOpen = t.messages.openReply({ topicId: topic.id, memberId: bob.id, turnId: 'turn_bob_silent', replyTo: head.id });
  const bobSilent = t.messages.closeReply(bobOpen.id, { content: '', parts: [], status: 'completed', read: [head.id] });
  assert.deepEqual(readsEvents.at(-1), {
    topicId: topic.id,
    receipts: { [head.id]: { [ann.id]: { replyId: annCross.id, state: 'answered' }, [bob.id]: { replyId: bobSilent.id, state: 'read' } } },
  });

  // 3. Revising a silent reply to add text flips state from 'read' to 'answered' and pushes message.reads.
  t.messages.revise(bobSilent.id, { content: 'Now has text', parts: [{ type: 'text', text: 'Now has text' }] });
  assert.deepEqual(readsEvents.at(-1), {
    topicId: topic.id,
    receipts: { [head.id]: { [ann.id]: { replyId: annCross.id, state: 'answered' }, [bob.id]: { replyId: bobSilent.id, state: 'answered' } } },
  });
  // Revising again without changing hasContent does not emit a redundant message.reads.
  const countBeforeNoopRevise = readsEvents.length;
  t.messages.revise(bobSilent.id, { content: 'Still has text', parts: [{ type: 'text', text: 'Still has text' }] });
  assert.equal(readsEvents.length, countBeforeNoopRevise);

  // 4. Failed / canceled replies project their terminal state; reopenReply (processing) clears/falls back via message.reads.
  const cydOpen = t.messages.openReply({ topicId: topic.id, memberId: cyd.id, turnId: 'turn_cyd_1', replyTo: head.id });
  const cydFailed = t.messages.closeReply(cydOpen.id, { content: 'partial', parts: [], status: 'failed', reason: 'err', read: [head.id] });
  assert.equal((await detail(head.id)).readBy?.[cyd.id]?.state, 'failed');
  t.messages.reopenReply(cydFailed.id, 'turn_cyd_2');
  assert.equal(readsEvents.at(-1)?.receipts[head.id]?.[cyd.id], undefined, 'processing reply is excluded from readBy');
  assert.equal((await detail(head.id)).readBy?.[cyd.id], undefined);
  t.messages.closeReply(cydFailed.id, { content: 'stopped', parts: [], status: 'canceled', read: [head.id] });
  assert.deepEqual((await detail(head.id)).readBy?.[cyd.id], { replyId: cydFailed.id, state: 'canceled' });

  // 5. Private reply invisible to owner neither leaks into owner readBy nor emits owner message.reads.
  const eventsBeforePrivate = readsEvents.length;
  const annPrivate = t.messages.publish({
    topicId: topic.id, from: fromMember(ann.id), content: 'Only Ann sees this', replyTo: head.id, visibility: [ann.id], read: [head.id],
  });
  assert.equal(readsEvents.length, eventsBeforePrivate);
  assert.deepEqual((await detail(head.id)).readBy?.[ann.id], { replyId: annCross.id, state: 'answered' });
  assert.deepEqual(t.messages.forMember(ann.id).receipts(topic.id, [head.id]).get(head.id)?.[ann.id], { replyId: annPrivate.id, state: 'answered' });
  assert.deepEqual(t.messages.forMember(bob.id).receipts(topic.id, [head.id]).get(head.id)?.[ann.id], { replyId: annCross.id, state: 'answered' });

  // 6. Private source invisible to owner never leaks receipts to owner or Bob.
  const privateSource = t.messages.publish({ topicId: topic.id, from: fromMember(ann.id), content: 'Private source', visibility: [ann.id] });
  const eventsBeforePrivateSourceReply = readsEvents.length;
  const replyToPrivate = t.messages.publish({
    topicId: topic.id, from: fromMember(ann.id), content: 'Public reply to private source', read: [privateSource.id],
  });
  assert.equal(readsEvents.length, eventsBeforePrivateSourceReply);
  assert.equal(t.messages.forMember(owner.id).receipts(topic.id, [privateSource.id]).size, 0);
  assert.equal(t.messages.forMember(bob.id).receipts(topic.id, [privateSource.id]).size, 0);
  assert.deepEqual(t.messages.forMember(ann.id).receipts(topic.id, [privateSource.id]).get(privateSource.id), {
    [ann.id]: { replyId: replyToPrivate.id, state: 'answered' },
  });

  // 7. Folded long floor: head in view=floors carries readBy even when the reply sits outside the loaded 20-message tail.
  for (let i = 0; i < 22; i++) t.messages.publish({ topicId: topic.id, from: owner, content: `Filler ${i}`, replyTo: head.id });
  const floorsPage = await json<MessageWithReceipts[]>(t, `/api/topics/${topic.id}/messages?view=floors&limit=50&summary=true`);
  assert.equal(floorsPage.some((m) => m.id === annFirst.id), false, 'earlier floor reply is outside loaded tail');
  const headInFloors = floorsPage.find((m) => m.id === head.id)!;
  assert.deepEqual(headInFloors.readBy, {
    [ann.id]: { replyId: annCross.id, state: 'answered' },
    [bob.id]: { replyId: bobSilent.id, state: 'answered' },
    [cyd.id]: { replyId: cydFailed.id, state: 'canceled' },
  });
  // channel.state snapshot also carries projected readBy.
  const stateSnap = await json<{ messages: MessageWithReceipts[] }>(t, `/api/topics/${topic.id}/state?from=${headInFloors.seq}&view=floors&summary=true`);
  assert.deepEqual(stateSnap.messages.find((m) => m.id === head.id)?.readBy, headInFloors.readBy);

  // 8. Deleting latest visible reply falls back to earlier visible reply via message.reads; deleting all clears to {}.
  await remove(t, annCross.id);
  assert.deepEqual(readsEvents.at(-1)?.receipts[head.id]?.[ann.id], { replyId: annFirst.id, state: 'answered' });
  await remove(t, annFirst.id);
  assert.equal(readsEvents.at(-1)?.receipts[head.id]?.[ann.id], undefined);
  await remove(t, bobSilent.id);
  await remove(t, cydFailed.id);
  assert.deepEqual(readsEvents.at(-1), { topicId: topic.id, receipts: { [head.id]: {} } });
  assert.equal((await detail(head.id)).readBy, undefined);

  // 9. attachTurn attaches a later message's id onto an earlier published post (reply.seq < source.seq) and pushes message.reads.
  const earlyPost = t.messages.publish({ topicId: topic.id, from: fromMember(ann.id), content: 'Early independent post' });
  const appendedSource = t.a2a.send({
    topicId: topic.id, from: owner, source: 'feishu', targets: [], content: 'Arrived mid-turn',
  }).message;
  const revisedSource = t.messages.revise(appendedSource.id, { content: appendedSource.content, parts: [] });
  assert.equal(revisedSource.source, 'feishu');
  t.messages.attachTurn(earlyPost.id, { turnId: 'turn_attached', parts: [], read: [appendedSource.id] });
  assert.ok(earlyPost.seq! < appendedSource.seq!);
  assert.deepEqual(readsEvents.at(-1), {
    topicId: topic.id,
    receipts: { [appendedSource.id]: { [ann.id]: { replyId: earlyPost.id, state: 'answered' } } },
  });
  assert.deepEqual((await detail(appendedSource.id)).readBy, { [ann.id]: { replyId: earlyPost.id, state: 'answered' } });

  // 10. OpenAPI exposes readBy on messageOutput and keeps messages.locate without readBy query parameter.
  const spec = await json<{ paths: Record<string, { get?: { parameters?: { name: string }[]; responses?: { 200?: { content?: { 'application/json'?: { schema?: { properties?: Record<string, unknown> } } } } } } }> }>(t, '/api/openapi.json');
  assert.ok(spec.paths['/api/topics/{id}/messages/{messageId}']?.get?.responses?.[200]?.content?.['application/json']?.schema?.properties?.readBy);
  assert.equal(spec.paths['/api/topics/{id}/messages/{messageId}/locate']?.get?.parameters?.some((p) => p.name === 'readBy'), false);

  // 11. Dropping message_reads or messages rebuilds the derived index cleanly from channel.jsonl on restart.
  await t.close(true);
  const db1 = new DatabaseSync(join(t.home, 'hostlet.db'));
  db1.exec('DROP TABLE message_reads');
  db1.close();
  reopened = await testHost(t.home);
  assert.deepEqual((await detail(appendedSource.id, reopened)).readBy, { [ann.id]: { replyId: earlyPost.id, state: 'answered' } });
  await reopened.close(true);

  const db2 = new DatabaseSync(join(t.home, 'hostlet.db'));
  db2.exec('DROP TABLE messages');
  db2.close();
  rebuilt = await testHost(t.home);
  const afterRebuild = await detail(appendedSource.id, rebuilt);
  assert.equal(afterRebuild.source, 'feishu');
  assert.deepEqual(afterRebuild.readBy, { [ann.id]: { replyId: earlyPost.id, state: 'answered' } });

  // 12. Rebuilding when a revised message in channel.jsonl carries duplicate read IDs succeeds cleanly.
  const dupReply = rebuilt.messages.publish({
    topicId: topic.id, from: { kind: 'member', id: ann.id }, to: [owner.id],
    content: 'First revision', parts: [{ type: 'text', text: 'First revision' }],
    read: [appendedSource.id, appendedSource.id],
  });
  rebuilt.messages.attachTurn(dupReply.id, {
    turnId: 'turn_dup_read',
    parts: [{ type: 'text', text: 'Second revision' }],
    read: [appendedSource.id, appendedSource.id],
  });
  await rebuilt.close(true);
  const db3 = new DatabaseSync(join(t.home, 'hostlet.db'));
  db3.exec('DROP TABLE message_reads');
  db3.close();
  rebuilt = await testHost(t.home);
  assert.deepEqual((await detail(appendedSource.id, rebuilt)).readBy, { [ann.id]: { replyId: dupReply.id, state: 'answered' } });
});

test('a person moves a message that went to the wrong place: out to the main line or under another main-line message, keeping its address', async () => {
  const t = await testHost();
  const topic = t.topics.create({ title: 'Moving' });
  const other = t.topics.create({ title: 'Elsewhere' });
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const a = t.messages.publish({ topicId: topic.id, from: owner, content: 'Floor A' });
  const b = t.messages.publish({ topicId: topic.id, from: owner, content: 'Floor B' });
  const stray = t.messages.publish({ topicId: topic.id, from: { kind: 'member', id: ann.id }, to: [owner.id],
    content: 'About B, posted in A', parts: [{ type: 'text', text: 'About B, posted in A' }], replyTo: a.id, read: [a.id] });
  const kept = t.messages.publish({ topicId: topic.id, from: owner, content: 'Really about A', replyTo: a.id });
  const elsewhere = t.messages.publish({ topicId: other.id, from: owner, content: 'Another topic' });
  const live = t.messages.openReply({ topicId: topic.id, memberId: ann.id, turnId: 'turn_move', replyTo: a.id });
  const unpositioned = t.messages.openReply({ topicId: topic.id, memberId: ann.id, turnId: 'turn_main' });
  const hidden = t.messages.publish({ topicId: topic.id, from: { kind: 'member', id: ann.id }, visibility: [ann.id], content: 'Private' });
  const move = (id: string, thread: string | null) => fetch(`${t.host.url}/api/messages/${id}/move`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ replyTo: thread }),
  });
  const locate = (id: string) => json<MessageLocation>(t, `/api/topics/${topic.id}/messages/${id}/locate`);
  const changed: Events['message.changed'][] = [];
  t.watchPush('message.changed', (event) => changed.push(event as Events['message.changed']));
  const waiting = t.a2a.unread(topic.id);

  const legacy = await fetch(t.host.url + '/api/messages/' + stray.id + '/move', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ thread: b.id }),
  });
  assert.equal(legacy.status, 400, 'a request cannot change only the projected floor');
  const into = await move(stray.id, b.id);
  assert.equal(into.status, 200);
  assert.equal((await into.json() as Message).thread, b.id);
  assert.deepEqual(t.messages.get(stray.id), { ...stray, replyTo: b.id, thread: b.id });
  assert.deepEqual(await locate(stray.id), { status: 'ok', id: stray.id, seq: stray.seq, thread: b.id, threadSeq: b.seq, floorSeq: stray.seq });
  assert.deepEqual(t.messages.page(topic.id, { thread: a.id, after: 0 }).map(({ id }) => id), [a.id, kept.id]);
  assert.deepEqual(t.messages.page(topic.id, { thread: b.id, after: 0 }).map(({ id }) => id), [b.id, stray.id]);
  assert.equal((await move(stray.id, b.id)).status, 200);
  assert.equal((await move(stray.id, null)).status, 200);
  assert.deepEqual(await locate(stray.id), { status: 'ok', id: stray.id, seq: stray.seq, thread: null, threadSeq: null, floorSeq: stray.seq });
  assert.deepEqual(changed.map(({ message, tell }) => [message.id, message.thread, tell]), [[stray.id, b.id, []], [stray.id, null, []]]);
  assert.deepEqual(t.a2a.unread(topic.id), waiting, 'a move does not redeliver the message');
  const lines = readFileSync(join(topic.dir, 'channel.jsonl'), 'utf8').trimEnd().split('\n').map((line) => JSON.parse(line));
  assert.ok(lines.every((line) => !('thread' in line) && !('root' in line)), 'only the reply edge is persisted');
  assert.deepEqual(lines.filter((line) => line.id === stray.id).map((line) => line.replyTo), [a.id, b.id, null], 'each move is one more line under the same id');

  const refused = async (id: string, thread: string | null, pattern: RegExp) => {
    const response = await move(id, thread);
    assert.equal(response.status, 400);
    assert.match(((await response.json()) as { error: string }).error, pattern);
  };
  await refused(a.id, kept.id, /成环/);
  assert.equal((await move(stray.id, kept.id)).status, 200);
  assert.equal(t.messages.get(stray.id)?.thread, a.id);
  assert.equal(t.messages.get(stray.id)?.replyTo, kept.id);
  assert.equal((await move(kept.id, b.id)).status, 200);
  assert.equal(t.messages.get(stray.id)?.thread, b.id);
  assert.equal(t.messages.get(stray.id)?.replyTo, kept.id);
  await refused(b.id, stray.id, /成环/);
  assert.equal((await move(kept.id, null)).status, 200);
  assert.equal(t.messages.get(stray.id)?.thread, kept.id);
  assert.equal((await move(stray.id, null)).status, 200);
  await refused(stray.id, elsewhere.id, /没有可回复的目标消息/);
  await refused(stray.id, unpositioned.id, /没有可回复的目标消息/);
  await refused(stray.id, hidden.id, /没有可回复的目标消息/);
  await refused(stray.id, stray.id, /成环/);
  await refused(live.id, null, /还在进行中/);
  const tool = await memberTool(t, topic.id, ann);
  assert.deepEqual(await tool('host_invoke', { name: 'messages.move', args: { id: stray.id, replyTo: b.id } }), {
    text: 'messages.move 不给成员：请人在控制台里做', isError: true,
  });
  t.topics.archive(topic.id);
  assert.equal((await move(stray.id, b.id)).status, 409);
  assert.equal(changed.length, 8);
  await t.close(true);

  const db = new DatabaseSync(join(t.home, 'hostlet.db'));
  db.exec('DROP TABLE messages');
  db.close();
  const restored = await testHost(t.home);
  assert.deepEqual(restored.messages.get(stray.id), { ...stray, thread: null, replyTo: null });
  await restored.close();
});

test('floor view paginates by latest floor activity without missing heads, duplicates, or visibility leaks', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  const topic = t.topics.create({ title: 'Floor activity view' });
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const bob = t.members.save({ name: 'Bob', handle: 'bob', adapter: 'echo' });
  const pub = (content: string, extra: Partial<Parameters<Messages['publish']>[0]> = {}) =>
    t.messages.publish({ topicId: topic.id, from: owner, content, ...extra });

  const headA = pub('Floor A head'); // seq 1
  const s2 = pub('Main 2');
  const s3 = pub('Main 3');
  const s4 = pub('Main 4');
  const s5 = pub('Main 5');
  const s6 = pub('Main 6');
  const s7 = pub('Main 7');
  const replyA2 = pub('Floor A reply 1', { replyTo: headA.id }); // seq 8
  const s9 = pub('Main 9');
  const s10 = pub('Main 10');
  const s11 = pub('Main 11');
  const s12 = pub('Main 12');
  const s13 = pub('Main 13');
  const replyA3 = pub('Floor A reply 2', { replyTo: replyA2.id }); // seq 14

  const get = (query: string) => json<Message[]>(t, `/api/topics/${topic.id}/messages?${query}`);
  const locate = (mid: string) => json<MessageLocation>(t, `/api/topics/${topic.id}/messages/${mid}/locate`);

  // Default timeline view stays strictly chronological.
  assert.deepEqual((await get('limit=5')).map((m) => m.seq), [10, 11, 12, 13, 14]);
  assert.deepEqual((await get('view=timeline&limit=5')).map((m) => m.seq), [10, 11, 12, 13, 14]);

  // Floor view returns complete floors ordered by latest activity seq.
  const page1 = await get('view=floors&limit=5');
  assert.deepEqual(page1.map((m) => m.seq), [1, 8, 12, 13, 14]);
  // Next page cursor is min(maxSeq per floor in page1) = min(14, 13, 12) = 12.
  const page2 = await get('view=floors&before=12&limit=5');
  assert.deepEqual(page2.map((m) => m.seq), [6, 7, 9, 10, 11]);
  const page3 = await get('view=floors&before=6&limit=5');
  assert.deepEqual(page3.map((m) => m.seq), [2, 3, 4, 5]);
  // Every message appears exactly once across all pages, with no head missing and no duplicate.
  const allSeqs = [...page1, ...page2, ...page3].map((m) => m.seq).sort((a, b) => a! - b!);
  assert.deepEqual(allSeqs, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14]);

  // An anchor includes itself. after and before explicitly continue the same floor.
  assert.deepEqual((await get(`thread=${replyA3.id}`)).map((m) => m.seq), [1, 8, 14]);

  // Reconnect state snapshot with view=floors includes active floor heads even before `from`.
  const state = await json<{ messages: Message[]; through: number }>(t, `/api/topics/${topic.id}/state?from=12&view=floors&summary=true`);
  assert.deepEqual(state.messages.map((m) => m.seq), [1, 8, 12, 13, 14]);
  assert.equal(state.through, 14);

  // Deleting the latest reply automatically falls back floorSeq to the previous reply.
  assert.deepEqual(await locate(headA.id), { status: 'ok', id: headA.id, seq: 1, thread: null, threadSeq: null, floorSeq: 14 });
  await remove(t, replyA3.id);
  assert.deepEqual(await locate(headA.id), { status: 'ok', id: headA.id, seq: 1, thread: null, threadSeq: null, floorSeq: 8 });
  assert.deepEqual((await get('view=floors&limit=5')).map((m) => m.seq), [9, 10, 11, 12, 13]);
  assert.deepEqual((await get('view=floors&before=9&limit=5')).map((m) => m.seq), [1, 5, 6, 7, 8]);

  // Visibility-scoped reply only bumps the floor for readers who can see it.
  const privateReply = pub('Only Ann sees this', { replyTo: replyA2.id, visibility: [ann.id] }); // seq 15
  assert.equal(t.messages.forMember(ann.id).locate(topic.id, headA.id).status, 'ok');
  assert.equal((t.messages.forMember(ann.id).locate(topic.id, headA.id) as { floorSeq: number }).floorSeq, privateReply.seq);
  assert.equal((t.messages.forMember(bob.id).locate(topic.id, headA.id) as { floorSeq: number }).floorSeq, 8);
  assert.deepEqual(t.messages.forMember(ann.id).page(topic.id, { view: 'floors', limit: 4 }).map((m) => m.seq), [1, 8, 13, 15]);
  assert.deepEqual(t.messages.forMember(bob.id).page(topic.id, { view: 'floors', limit: 4 }).map((m) => m.seq), [10, 11, 12, 13]);
  void [s2, s3, s4, s5, s6, s7, s9, s10, s11, s12, s13];
});

test('a batch of reference labels follows message visibility and includes closed plans', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  const first = t.topics.create({ title: 'Original review' });
  const second = t.topics.create({ title: 'Follow-up topic' });
  const member = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const from = { kind: 'member', id: member.id } as const;
  const publish = (content: string, visibility?: Message['visibility']) =>
    t.messages.publish({ topicId: first.id, from, content, visibility });
  const original = publish('### Review [the design](#details) and `dispatch`\nMore detail');
  const sourceOnly = publish('');
  const onlyForAnn = publish('Only Ann sees this', [member.id]);
  const onlyForOwner = publish('Only the owner sees this', [owner.id]);
  const deleted = publish('Removed content');
  await remove(t, deleted.id);
  const entry = t.host.runtime.get('entry');
  const plan = await entry.invoke('plans.note', {
    topic: second.id, title: 'Approve <new> design', doc: { resource: `res:topic/${second.id}/summary.md` },
  }) as { id: string };
  await entry.invoke('plans.set', { id: plan.id, state: 'done' });
  const work = await entry.invoke('works.add', { id: first.id, title: 'Design note', text: 'Key findings' }) as { resource: string };
  const ref = (message: Message) => address.message(message.topicId, message.id);
  const topicRef = address.topic(first.id);
  const planRef = address.item('plans', plan.id);
  const other = address.message(second.id, original.id);
  const addresses = [topicRef, ref(original), ref(sourceOnly), ref(onlyForAnn), ref(onlyForOwner), ref(deleted), planRef, work.resource, 'member/owner', `member-${member.id}`, other, 'plans/plan_missing', 'chat-top_missing', ref(original)];
  const labels = () => json<Record<string, string>>(t, '/api/console/reference-labels', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ addresses }),
  });

  const ownerName = t.host.runtime.get('members').get('owner')!.name;
  // Only consoles ask, as the owner: what a member may see is asked of the resolvers themselves.
  const resolvers = await captureRegistrations(t.host.runtime, 'console', 'registerLabels');
  const input = { addresses: new Set(addresses), memberId: member.id };
  const memberLabels = await Promise.all([...resolvers.registered.values()].flat().map((resolve) => (resolve as AddressLabelResolver)(input)));
  await resolvers.restore();
  assert.deepEqual(Object.assign({}, ...memberLabels), {
    [topicRef]: 'Original review',
    [ref(original)]: 'Review the design and dispatch',
    [ref(sourceOnly)]: 'Ann · Original review',
    [ref(onlyForAnn)]: 'Only Ann sees this',
    [planRef]: 'Approve <new> design',
    [work.resource]: 'Design note',
    'member/owner': ownerName,
    [`member-${member.id}`]: 'Ann',
  });
  assert.deepEqual(await labels(), {
    [topicRef]: 'Original review',
    [ref(original)]: 'Review the design and dispatch',
    [ref(sourceOnly)]: 'Ann · Original review',
    [ref(onlyForOwner)]: 'Only the owner sees this',
    [planRef]: 'Approve <new> design',
    [work.resource]: 'Design note',
    'member/owner': ownerName,
    [`member-${member.id}`]: 'Ann',
  });
  const changedAddresses: string[][] = [];
  t.host.runtime._listen('address.changed', (event) => {
    changedAddresses.push((event as { addresses: string[] }).addresses);
  });
  // What the console was answered is pushed again, as label rows, when what it names changes.
  const pushed = new Map<string, string | null>();
  t.watchPush('address.labels', (change) => {
    for (const row of (change as { items: { address: string; label: string | null }[] }).items) pushed.set(row.address, row.label);
  });
  t.topics.update(first.id, { title: 'Renamed review' });
  assert.deepEqual(changedAddresses, [[topicRef]]);
  await until(() => pushed.get(topicRef) === 'Renamed review', 'the renamed topic label to be pushed');
  await until(() => pushed.size === 2, 'the labels that name the topic');
  assert.deepEqual(Object.fromEntries(pushed), { [topicRef]: 'Renamed review', [ref(sourceOnly)]: 'Ann · Renamed review' }, 'only the labels that changed');
  assert.equal((await labels())[topicRef], 'Renamed review');
  t.topics.archive(first.id);
  assert.equal((await labels())[topicRef], 'Renamed review');
  assert.equal((await labels())[ref(original)], 'Review the design and dispatch');
  assert.equal((await labels())[work.resource], 'Design note');
  t.topics.remove(first.id);
  await until(() => pushed.get(work.resource) === null, 'the labels in the trashed topic to be pushed empty');
  assert.deepEqual([topicRef, ref(original), ref(sourceOnly), ref(onlyForOwner)].map((a) => pushed.get(a)), [null, null, null, null]);
  assert.deepEqual(await labels(), {
    [planRef]: 'Approve <new> design',
    'member/owner': ownerName,
    [`member-${member.id}`]: 'Ann',
  });
  await entry.invoke('plans.set', { id: plan.id, state: 'dropped', title: 'Review archived', why: 'superseded' });
  await until(() => pushed.get(planRef) === 'Review archived', 'the renamed plan label to be pushed');
  assert.deepEqual(await labels(), {
    [planRef]: 'Review archived',
    'member/owner': ownerName,
    [`member-${member.id}`]: 'Ann',
  });
});

test('forward range pagination fills consecutive visible history within the requested bounds', async () => {
  const t = await testHost();
  const topic = t.topics.create({ title: 'Long history' });
  const items = Array.from({ length: 210 }, (_, i) => t.messages.publish({
    topicId: topic.id, from: owner, content: 'History ' + i,
  }));
  await remove(t, items[3]!.id);
  const page = (query: string) => json<Message[]>(t, `/api/topics/${topic.id}/messages?${query}`);
  const first = await page('from=2&before=209&limit=1000');
  assert.equal(first.length, 200);
  const rest = await page(`from=${first.at(-1)!.seq! + 1}&before=209&limit=200`);
  assert.deepEqual(first.concat(rest).map((m) => m.seq),
    items.slice(1, 208).map((m) => m.seq).filter((seq) => seq !== 4));
  assert.deepEqual((await page('from=209&before=209')).map((m) => m.seq), []);
  assert.deepEqual((await page('before=209&limit=2')).map((m) => m.seq), [207, 208]);
  await t.close();
});

test('conversation search pages full visible history and uses authors and persisted delivery', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  const first = t.topics.create({ title: 'Long conversation' });
  const second = t.topics.create({ title: 'Another conversation' });
  const trash = t.topics.create({ title: 'Deleted conversation' });
  const member = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const ann = { kind: 'member', id: member.id } as const;
  const publish = (content: string, extra: Partial<Parameters<Messages['publish']>[0]> = {}) =>
    t.messages.publish({ topicId: first.id, from: ann, content, ...extra });
  const root = publish('Floor root', { from: owner });
  const ping = publish('Before Needle+[x] after', { replyTo: root.id, to: ['owner'] });
  t.a2a.markRead(first.id, owner.id, ping.id);
  assert.equal(t.a2a.unread(first.id).some((row) => row.messageId === ping.id), false);
  const mentionText = publish('@me needle+[x] without delivery');
  const own = publish('needle+[x] written by owner', { from: owner });
  const lookalike = publish('needle+[x] from a plugin', { from: { kind: 'system', id: 'owner' } });
  const privateToOwner = publish('needle+[x] visible to owner', { to: ['owner'], visibility: ['owner'] });
  publish('needle+[x] hidden from owner', { to: ['owner'], visibility: [ann.id] });
  publish('needle+[x] for nobody', { visibility: [] });
  const deleted = publish('needle+[x] deleted message');
  await remove(t, deleted.id);
  const deletedTopic = publish('needle+[x] deleted topic', { topicId: trash.id });
  t.topics.remove(trash.id);
  const archived = publish('', { topicId: second.id, parts: [{ type: 'text', text: 'Needle+[x] in an archived topic' }] });
  t.topics.archive(second.id);
  for (let i = 0; i < 55; i++) publish('Later message ' + i);
  t.messages.openReply({ topicId: first.id, memberId: ann.id, turnId: 'turn_not_positioned' });

  type Search = Awaited<ReturnType<Messages['search']>>;
  const find = (params: Record<string, string>) => json<Search>(t, '/api/messages/search?' + new URLSearchParams({ q: 'needle+[x]', ...params }));
  const scoped = await find({ topicId: first.id });
  assert.deepEqual(new Set(scoped.hits.map((m) => m.id)), new Set([ping.id, mentionText.id, own.id, lookalike.id, privateToOwner.id]));
  assert.deepEqual(scoped.hits.find((m) => m.id === ping.id)?.excerpt, { before: 'Before ', match: 'Needle+[x]', after: ' after' });
  assert(scoped.hits.some((m) => m.id === ping.id && m.from.id === ann.id && m.createdAt === ping.createdAt));
  assert.deepEqual((await find({ author: owner.id })).hits.map((m) => m.id), [own.id]);
  assert.deepEqual(new Set((await find({ toMe: 'true' })).hits.map((m) => m.id)), new Set([privateToOwner.id, ping.id]));
  assert.deepEqual((await find({ topicId: second.id })).hits.map((m) => m.id), [archived.id]);
  assert.equal((await t.messages.forMember(ann.id).search({ toMe: true })).hits.length, 0);

  const all = await find({});
  const page = await find({ limit: '3' }), last = page.hits.at(-1)!;
  const rest = await find({ limit: '3', beforeAt: String(last.createdAt), beforeId: last.id });
  assert.equal(page.more, true);
  assert.equal(rest.more, false);
  assert.deepEqual(page.hits.concat(rest.hits), all.hits);
  assert.deepEqual(new Set(all.hits.map((m) => m.id)), new Set([...scoped.hits.map((m) => m.id), archived.id]));
  assert(!all.hits.some((m) => m.id === deletedTopic.id));
  assert.equal((await fetch(t.host.url + '/api/messages/search?q=needle&beforeAt=1')).status, 400);
});

test('conversation search finds author names and handles before paging visible messages', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  t.members.setOwner({ name: 'Harbor Owner', handle: 'harbor-owner' });
  const bluejay = t.members.save({ name: 'Harbor Verifier', handle: 'bluejay', adapter: 'echo' });
  const topic = t.topics.create({ title: 'Author names' });
  const from = { kind: 'member', id: bluejay.id } as const;
  const publish = (extra: Partial<Parameters<Messages['publish']>[0]> = {}) =>
    t.messages.publish({ topicId: topic.id, from, content: 'Ready for review', ...extra });
  const original = publish({ to: [owner.id] });
  t.a2a.markRead(topic.id, owner.id, original.id);
  for (let i = 0; i < 55; i++) publish({ from: { kind: 'system', id: bluejay.id } });
  const bodyAndAuthor = publish({ content: 'Check @bluejay now' });
  const mine = publish({ from: owner });
  publish({ visibility: [bluejay.id] });
  await remove(t, publish().id);

  type Search = Awaited<ReturnType<Messages['search']>>;
  const find = (q: string, extra: Record<string, string> = {}) =>
    json<Search>(t, '/api/messages/search?' + new URLSearchParams({ topicId: topic.id, q, ...extra }));
  const first = await find('harbor  verifier', { author: bluejay.id, limit: '1' });
  assert.equal(first.more, true);
  const last = first.hits[0]!;
  const older = await find('@BLueJay', { limit: '1', beforeAt: String(last.createdAt), beforeId: last.id });
  assert.equal(older.more, false);
  const paged = first.hits.concat(older.hits);
  assert.deepEqual(new Set(paged.map((hit) => hit.id)), new Set([original.id, bodyAndAuthor.id]));
  assert.deepEqual(paged.find((hit) => hit.id === original.id)?.excerpt, { before: '', match: '', after: 'Ready for review' });
  assert.deepEqual((await find('@bluejay')).hits.find((hit) => hit.id === bodyAndAuthor.id)?.excerpt,
    { before: 'Check ', match: '@bluejay', after: ' now' });
  assert.deepEqual((await find('@bluejay', { author: bluejay.id, toMe: 'true' })).hits.map((hit) => hit.id), [original.id]);
  assert.deepEqual((await find('@bluejay', { author: owner.id })).hits, []);
  for (const q of ['Harbor Owner', '@harbor-owner']) {
    assert.deepEqual((await find(q)).hits.map((hit) => hit.id), [mine.id]);
  }
});

test('conversation search keeps literal matching and yields before scanning an older batch', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  const topic = t.topics.create({ title: 'Short queries' });
  const original = t.messages.publish({ topicId: topic.id, from: owner, content: '海边的消息检索 Kelvin\t teſt "quoted"' });
  const store = t.host.runtime.get('store');
  const insert = store.db.prepare(`
    INSERT INTO messages (id, topic_id, seq, from_kind, from_id, content, created_at, root)
    VALUES (?, ?, ?, 'member', 'owner', 'repeat filler', ?, ?1)
  `);
  store.tx(() => {
    for (let i = 0; i < 300; i++) {
      insert.run(`msg_filler_${String(i).padStart(3, '0')}`, topic.id, i + 2, original.createdAt + 1 + Math.floor(i / 3));
    }
  });

  const find = (q: string) => t.messages.search({ topicId: topic.id, q });
  let settled = false;
  const short = find('消').then((result) => { settled = true; return result; });
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(settled, false, 'the event loop can service another operation before the last search batch');
  assert.deepEqual((await short).hits.map(({ id }) => id), [original.id]);
  for (const q of ['消息', '消息检', 'kelvin TEST', '"quoted"']) {
    assert.deepEqual((await find(q)).hits.map(({ id }) => id), [original.id], q);
  }

  const first = await t.messages.search({ q: 'repeat filler', limit: 2 });
  assert.equal(first.more, true);
  assert.deepEqual(first.hits.map(({ id }) => id), ['msg_filler_299', 'msg_filler_298']);
  const second = await t.messages.search({ q: 'repeat filler', limit: 2, before: first.hits[1] });
  assert.deepEqual(second.hits.map(({ id }) => id), ['msg_filler_297', 'msg_filler_296']);
});

test('the message search index follows revisions and deletions and backfills without replacing the message table', async (ctx) => {
  const t = await testHost();
  let reopened: typeof t | undefined;
  ctx.after(async () => {
    await reopened?.close();
    await t.close();
  });
  const topic = t.topics.create({ title: 'Search index lifecycle' });
  const first = t.messages.publish({ topicId: topic.id, from: owner, content: 'initial phrase' });
  t.messages.revise(first.id, { content: 'revised phrase', parts: [{ type: 'excerpt', text: '独立摘录' }] });
  const deleted = t.messages.publish({ topicId: topic.id, from: owner, content: 'obsolete phrase' });
  await remove(t, deleted.id);
  const open = t.messages.openReply({ topicId: topic.id, memberId: owner.id, turnId: 'turn_search_checkpoint' });
  const { db } = t.host.runtime.get('store');
  // A processing reply's checkpointed parts live only in its unpositioned SQLite row here; the search index does not include them yet.
  db.prepare('UPDATE messages SET parts = ? WHERE id = ?').run(JSON.stringify([{ type: 'text', text: 'durable checkpoint' }]), open.id);

  const ids = async (host: typeof t, q: string) => (await host.messages.search({ q })).hits.map(({ id }) => id);
  assert.deepEqual(await ids(t, 'initial phrase'), []);
  assert.deepEqual(await ids(t, 'revised phrase'), [first.id]);
  assert.deepEqual(await ids(t, '独立摘录'), [first.id]);
  assert.deepEqual(await ids(t, 'obsolete phrase'), []);
  assert.deepEqual(await ids(t, 'durable checkpoint'), []);
  t.host.runtime.get('store').db.exec('VACUUM');
  assert.deepEqual(await ids(t, 'revised phrase'), [first.id]);

  await t.close(true);
  const offline = new DatabaseSync(join(t.home, 'hostlet.db'));
  offline.exec('DROP TABLE message_search_fts');
  offline.close();
  reopened = await testHost(t.home);
  assert.deepEqual(await ids(reopened, 'revised phrase'), [first.id]);
  assert.deepEqual(await ids(reopened, 'obsolete phrase'), []);
  assert.deepEqual(await ids(reopened, 'durable checkpoint'), [open.id]);
});

test('history applies the caller’s visibility before paging and finding messages by id', async () => {
  const t = await testHost();
  const topic = t.topics.create({ title: 'Channel audience' });
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const bob = t.members.save({ name: 'Bob', handle: 'bob', adapter: 'echo' });
  const publish = (content: string, visibility?: Message['visibility']) =>
    t.messages.publish({ topicId: topic.id, from: owner, content, visibility, to: [owner.id] });
  const old = publish('old-public');
  const listed = publish('ann-only', [ann.id]);
  const nobody = publish('empty-list', []);
  const publicMessage = publish('explicit-public', 'all');
  const ownerMessage = publish('owner-only', [owner.id]);
  const url = `/api/topics/${topic.id}/messages`;
  assert.deepEqual(await json<Message[]>(t, `${url}?from=1&limit=2`), [old, publicMessage].map(out));
  assert.deepEqual(await json<Message[]>(t, `${url}?limit=2`), [publicMessage, ownerMessage].map(out));
  assert.deepEqual(await json(t, `${url}/${listed.id}/locate`), { status: 'missing' });
  const a = await memberTool(t, topic.id, ann), b = await memberTool(t, topic.id, bob);
  const ids = [listed.id, nobody.id, ownerMessage.id];
  assert.match((await a('topic_read', { after: old.seq, limit: 2 })).text, /ann-only[\s\S]+explicit-public/);
  assert.doesNotMatch((await b('topic_read', {})).text, /ann-only|empty-list|owner-only/);
  assert.match((await a('message_get', { ids })).text, /ann-only/);
  assert.doesNotMatch((await b('message_get', { ids })).text, /ann-only|empty-list|owner-only/);
  const inbox = await json<{ messageId: string }[]>(t, '/api/inbox');
  assert.deepEqual(inbox.map((item) => item.messageId), [old.id, publicMessage.id, ownerMessage.id]);
  const shared = await a('host_invoke', { name: 'channel.inbox', args: {} });
  assert.match(shared.text, /explicit-public/);
  assert.doesNotMatch(shared.text, /ann-only|owner-only|empty-list/);
  await t.close(true);
  const restored = await testHost(t.home);
  assert.deepEqual(await json<Message[]>(restored, `${url}?from=1`), [old, publicMessage, ownerMessage].map(out));
  assert.deepEqual(restored.messages.forMember(ann.id).get(listed.id), listed);
  await restored.close();
});

test('a turn scoped away from the owner stays out of the ordinary console and is read through explicit console review', async () => {
  const t = await testHost();
  const topic = t.topics.create({ title: 'Execution review' });
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const bob = t.members.save({ name: 'Bob', handle: 'bob', adapter: 'echo' });
  const pushed: unknown[] = [];
  for (const name of ['message.appended', 'turn.started', 'turn.stream', 'turn.ended']) {
    t.watchPush(name, (event) => pushed.push(event));
  }
  const send = (content: string, targets: string[], visibility?: Message['visibility']) =>
    t.a2a.send({ topicId: topic.id, from: { kind: 'system', id: 'fixture' }, content, targets, visibility });
  t.a2a.hold(true);
  const hidden = send('scoped-private\n!tool\n!say scoped-output', [ann.id, owner.id], [ann.id]);
  const publicMessage = send('public-request\n!say public-output', [ann.id, bob.id]);
  assert.deepEqual(hidden.targets, [ann.id]);
  t.a2a.hold(false);
  await until(() => t.a2a.turns(topic.id).filter((turn) => turn.status === 'completed').length === 3, 'the scoped and public turns to settle');
  const url = `/api/topics/${topic.id}`;
  const ordinary = await json<TurnRecord[]>(t, `${url}/turns`);
  const ordinaryPreviews = await json<Record<string, unknown>[]>(t, `${url}/turns?summary=true`);
  assert.deepEqual(new Set(ordinary.map(({ memberId }) => memberId)), new Set([ann.id, bob.id]));
  assert.doesNotMatch(JSON.stringify(ordinary), /scoped-private|scoped-output/);
  assert.doesNotMatch(JSON.stringify(ordinaryPreviews), /scoped-private|scoped-output/);
  assert.deepEqual((await json<Message[]>(t, `${url}/messages`)).map((message) => message.content).sort(),
    [publicMessage.message.content, 'public-output', 'public-output'].sort());
  const review = await json<(TurnRecord & { reply?: Message })[]>(t, `${url}/turns?detail=true`);
  const turn = review.find((item) => item.trace?.delivered.includes(hidden.message.id))!;
  assert.equal(turn.reply?.replyTo, null);
  assert.deepEqual(turn.reply?.read, [hidden.message.id]);
  assert.deepEqual([turn.memberId, turn.status, turn.reply?.content], [ann.id, 'completed', 'scoped-output']);
  assert.deepEqual(turn.reply?.visibility, [ann.id]);
  assert.match(t.turnInput(turn), /scoped-private/);
  assert.equal('inputText' in turn, false);
  assert.equal(turn.trace?.parts.some(({ type }) => type === 'tool'), true);
  assert.equal(turn.reply?.parts.some(({ type }) => type === 'tool'), false);
  assert.deepEqual(turn.reply?.steps, { count: 1, tools: 1, failed: 0 });
  const narrowed = await json<TurnRecord[]>(t, `${url}/turns?summary=true&detail=true&turnId=${turn.id}`);
  assert.equal(narrowed.length, 1);
  assert.equal('inputText' in narrowed[0]!, false);
  assert.equal('inputPreview' in narrowed[0]!, false);
  /* The list's read keeps every step but not a tool's output (the whole turn is read without summary). */
  assert.deepEqual(narrowed[0]!.trace, { ...turn.trace!, parts: turn.trace!.parts.map((part) => {
    if (part.type !== 'tool') return part;
    const { output: _output, ...rest } = part;
    return { ...rest, trimmed: true };
  }) });
  assert.equal((await fetch(`${t.host.url}${url}/turns/${turn.id}/input`)).status, 404);
  const updates = JSON.stringify(pushed);
  assert.ok(updates.includes(publicMessage.message.id), 'the ordinary console received public updates');
  for (const id of [hidden.message.id, turn.id, turn.replyId]) {
    assert.ok(!updates.includes(id), 'no scoped message or turn was sent to the ordinary console');
  }
  const outsider = await memberTool(t, topic.id, bob);
  assert.doesNotMatch((await outsider('host_invoke', { name: 'channel.turns', args: { detail: true } })).text, new RegExp(`scoped-private|scoped-output|${turn.id}`));
  assert.doesNotMatch((await outsider('host_invoke', { name: 'channel.turns', args: { summary: true } })).text, new RegExp(`scoped-private|scoped-output|${turn.id}`));
  const insider = await memberTool(t, topic.id, ann);
  assert.match((await insider('host_invoke', { name: 'channel.turns', args: {} })).text, new RegExp(turn.id), 'the member on the list reads its own turn');
  assert.match((await insider('host_invoke', { name: 'channel.turns', args: { summary: true } })).text, /scoped-output/, 'summary preview exposes the member’s own scoped output');
  await t.close();
});

test('the console history omits tool payloads and never stores or serves raw turn prompt text', async () => {
  const t = await testHost();
  try {
    const topic = t.topics.create({ title: 'History projections' });
    const member = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
    const original = t.a2a.send({ topicId: topic.id, from: owner, targets: [member.id], content: 'Context '.repeat(1000) + '\n!tool\n!say The visible reply' });
    await until(() => t.a2a.turns(topic.id)[0]?.status === 'completed', 'the history turn to end');
    const cols = (t.host.runtime.get('store').db.prepare('PRAGMA table_info(a2a_turns)').all() as { name: string }[]).map((c) => c.name);
    assert.equal(cols.includes('input_text'), false, 'new a2a_turns table omits input_text');
    const turn = t.a2a.turns(topic.id)[0]!;
    const projected = t.a2a.turns(topic.id, { summary: true })[0]!;
    assert.equal('inputText' in turn, false);
    assert.equal('inputText' in projected, false);
    assert.deepEqual(projected.trace?.parts, []);
    assert.deepEqual(projected.preview, { content: 'The visible reply', steps: { count: 1, tools: 1, failed: 0 } });
    const reply = t.messages.get(turn.replyId)!;
    const url = `/api/topics/${topic.id}`;
    type PreviewMessage = Message & { steps?: { count: number; tools: number; failed: number } };
    const [compact, turns, reconnect] = await Promise.all([
      json<PreviewMessage[]>(t, `${url}/messages?summary=true`),
      json<Record<string, unknown>[]>(t, `${url}/turns?summary=true`),
      json<{ messages: PreviewMessage[]; turns: Record<string, unknown>[] }>(t, `${url}/state?from=1&summary=true`),
    ]);
    assert.equal(compact[0]?.id, original.message.id);
    assert.equal(compact[1]?.content, reply.content);
    assert.deepEqual(compact[1]?.parts, [{ type: 'text', text: 'The visible reply' }]);
    assert.deepEqual(compact[1]?.steps, { count: 1, tools: 1, failed: 0 });
    assert.deepEqual(turns[0]?.preview, { content: 'The visible reply', steps: compact[1]?.steps });
    assert.equal('inputText' in turns[0]!, false);
    assert.equal('inputPreview' in turns[0]!, false);
    assert.deepEqual(reconnect.messages, compact);
    assert.deepEqual(reconnect.turns, turns);

    const { steps: _replySteps, ...replyBase } = reply;
    const detailed = await json<Message>(t, `${url}/messages/${reply.id}`);
    assert.equal(detailed.steps, undefined);
    assert.deepEqual(detailed, out({ ...replyBase, parts: turn.trace!.parts }));
    assert.equal((await fetch(`${t.host.url}${url}/turns/${turn.id}/input`)).status, 404);
    assert.equal((await json<Message[]>(t, `${url}/messages`))[1]?.parts.some((part) => part.type === 'tool'), false);
    assert.deepEqual((await json<Message[]>(t, `${url}/messages`))[1]?.steps, { count: 1, tools: 1, failed: 0 });
    const listedTurns = await json<Record<string, unknown>[]>(t, `${url}/turns`);
    assert.equal('inputText' in listedTurns[0]!, false);
    assert.equal('inputPreview' in listedTurns[0]!, false);

    const other = t.topics.create({ title: 'Other history' });
    const missing = await fetch(`${t.host.url}/api/topics/${other.id}/messages/${reply.id}`);
    const wrongTurn = await fetch(`${t.host.url}/api/topics/${other.id}/turns/${turn.id}/input`);
    assert.deepEqual([missing.status, wrongTurn.status], [404, 404]);
  } finally {
    await t.close();
  }
});

test('the owner sees all unread channel messages and advances the position only for a whole-topic read or a send', async () => {
  const t = await testHost();
  t.a2a.hold(true);
  const topic = t.topics.create({ title: 'Unread' });
  const member = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const events: number[] = [];
  t.host.runtime._listen('channel.updated', (payload) => {
    const { topicId, ownerUnread } = payload as { topicId: string; ownerUnread: number };
    if (topicId === topic.id) events.push(ownerUnread);
  });
  const count = async () => (await topicList(t)).find((row) => row.id === topic.id)!.unreadCount;
  const from = { kind: 'member', id: member.id } as const;
  const sent = (content: string, targets: string[] = []) => t.a2a.send({ topicId: topic.id, from, content, targets }).message;

  assert.equal(await count(), 0);
  const earlier = topic.lastActiveAt - 60_000;
  topic.lastActiveAt = earlier;
  const ordinary = sent('A reply for everyone');
  assert.ok((await topicList(t)).find((row) => row.id === topic.id)!.lastActiveAt > earlier);
  const asked = sent('@me Look here', [owner.id]);
  const live = t.messages.openReply({ topicId: topic.id, memberId: member.id, turnId: 'turn_unread' });
  assert.equal(await count(), 2, 'a reply still being written is not counted');
  t.a2a.markRead(topic.id, owner.id, asked.id);
  assert.equal(t.inbox(owner.id).length, 0);
  assert.equal(await count(), 2, 'reading one addressed message leaves the channel position alone');

  t.messages.closeReply(live.id, { content: 'Finished reply', parts: [], status: 'completed' });
  assert.equal(await count(), 3);
  await remove(t, ordinary.id);
  assert.equal(await count(), 2);
  assert.equal(events.at(-1), 2);
  await json(t, `/api/topics/${topic.id}/read`, { method: 'POST' });
  assert.equal(await count(), 0);
  assert.equal(events.at(-1), 0);

  sent('Said after the owner looked');
  assert.equal(await count(), 1);
  t.a2a.send({ topicId: topic.id, from: owner, content: 'I have seen it', targets: [] });
  assert.equal(await count(), 0, 'sending advances through previous messages without counting the owner post');
  assert.equal(events.at(-1), 0);
  assert.equal(Object.hasOwn(JSON.parse(readFileSync(join(topic.dir, 'topic.json'), 'utf8')), 'unreadCount'), false);
  await t.close();
});

test('appending a message commits one transaction, leaves topic.json alone, and its activity survives restart', async () => {
  const home = testDirectory('hostlet-append-tx-');
  const t = await testHost(home);
  t.a2a.hold(true);
  const first = t.topics.create({ title: 'First' });
  await new Promise((resolve) => setTimeout(resolve, 5));
  const second = t.topics.create({ title: 'Second' });
  const order = () => t.topics.list().map((topic) => topic.id);
  assert.ok(order().indexOf(second.id) < order().indexOf(first.id), 'newest activity first before the message');
  const topicFile = join(first.dir, 'topic.json');
  const diskBefore = readFileSync(topicFile, 'utf8');
  const updated: string[] = [];
  t.host.runtime._listen('topic.updated', (event) => { updated.push((event as Events['topic.updated']).topic.id); });
  let transactions = 0;
  const span = t.host.runtime.span.bind(t.host.runtime);
  t.host.runtime.span = ((name, attrs, run, traceparent) => {
    if (name === 'sqlite.transaction') transactions++;
    return span(name, attrs, run, traceparent);
  }) as typeof span;
  const message = t.messages.publish({ topicId: first.id, from: owner, content: 'single transaction' });
  assert.equal(transactions, 1, 'publish commits exactly one SQLite transaction');
  assert.equal(readFileSync(topicFile, 'utf8'), diskBefore, 'message append does not rewrite topic.json');
  assert.deepEqual(updated, [], 'message append emits no topic.updated');
  assert.equal(t.topics.get(first.id)!.lastActiveAt, message.createdAt);
  assert.ok(order().indexOf(first.id) < order().indexOf(second.id), 'activity reorders topics in memory');
  await t.close(true);
  assert.equal(JSON.parse(readFileSync(topicFile, 'utf8')).lastActiveAt < message.createdAt, true, 'old topic.json keeps the older activity');
  const restarted = await testHost(home);
  try {
    restarted.a2a.hold(true);
    assert.equal(restarted.topics.get(first.id)!.lastActiveAt, message.createdAt, 'activity is derived from messages on restart');
    const restartedOrder = restarted.topics.list().map((topic) => topic.id);
    assert.ok(restartedOrder.indexOf(first.id) < restartedOrder.indexOf(second.id), 'topic ordering survives restart');
    assert.equal((await topicList(restarted)).find((row) => row.id === first.id)!.lastActiveAt, message.createdAt);
  } finally {
    await restarted.close();
  }
});

test('a failing append hook rolls the whole message append back, channel record included', async () => {
  const t = await testHost();
  t.a2a.hold(true);
  const topic = t.topics.create({ title: 'Rollback' });
  const first = t.messages.publish({ topicId: topic.id, from: owner, content: 'kept' });
  const channel = join(topic.dir, 'channel.jsonl');
  const before = readFileSync(channel, 'utf8');
  const off = t.messages.onAppend(() => { throw new Error('hook failed'); });
  try {
    assert.throws(() => t.messages.publish({ topicId: topic.id, from: owner, content: 'rolled back' }), /hook failed/);
  } finally {
    off();
  }
  assert.equal(readFileSync(channel, 'utf8'), before, 'the channel file gets no rolled-back line');
  assert.deepEqual(t.messages.page(topic.id).map((message) => message.id), [first.id]);
  assert.equal(t.topics.get(topic.id)!.lastActiveAt, first.createdAt);
  await t.close();
});

test('upgrading old topics keeps existing mentions unread and a restart keeps new unread history', async () => {
  const t = await testHost();
  const quiet = t.topics.create({ title: 'Old conversation' });
  const mentioned = t.topics.create({ title: 'Old conversation with a mention' });
  const fresh = t.topics.create({ title: 'New unvisited conversation' });
  const publish = (topicId: string, content: string, to: string[] = []) =>
    t.messages.publish({ topicId, from: { kind: 'system', id: 'updates' }, content, to });
  publish(quiet.id, 'Old message');
  publish(quiet.id, 'Another old message');
  publish(mentioned.id, 'Before the mention');
  const waiting = publish(mentioned.id, '@me Something to read', [owner.id]);
  publish(mentioned.id, 'After the mention');
  publish(fresh.id, 'First message in a new topic');
  await t.close(true);

  // These two topics were created before the owner position was introduced.
  const db = new DatabaseSync(join(t.home, 'hostlet.db'));
  db.prepare('DELETE FROM a2a_cursors WHERE member_id = ? AND topic_id IN (?, ?)').run(owner.id, quiet.id, mentioned.id);
  db.close();

  const restored = await testHost(t.home);
  const counts = new Map((await topicList(restored)).map((row) => [row.id, row.unreadCount]));
  assert.equal(counts.get(quiet.id), 0);
  assert.equal(counts.get(mentioned.id), 2);
  assert.equal(counts.get(fresh.id), 1);
  assert.deepEqual(restored.inbox(owner.id).map((notice) => notice.messageId), [waiting.id]);
  restored.messages.publish({ topicId: quiet.id, from: { kind: 'system', id: 'hostlet' }, content: 'After the upgrade' });
  assert.equal(restored.a2a.unreadCount(quiet.id, owner.id), 1);
  await restored.close();
});

test('deleting twice appends one tombstone and preserves the last sequence through an index rebuild', async () => {
  const t = await testHost();
  const topic = t.topics.create({ title: 'History' });
  const first = t.messages.publish({ topicId: topic.id, from: owner, content: 'keep' });
  const saved = t.messages.publish({ topicId: topic.id, from: owner, content: 'outdated draft' });
  t.messages.revise(saved.id, { content: 'outdated revision', parts: [] });
  assert.deepEqual((await search(t, 'outdated')).hits.map((hit) => hit.id), [saved.id]);
  await t.host.runtime.disable('fts-tree');

  const file = join(topic.dir, 'channel.jsonl');
  const before = readFileSync(file, 'utf8');
  const events: unknown[] = [];
  const unlisten = t.host.runtime._listen('message.deleted', (event) => events.push(event));
  const [deleted, again] = await Promise.all([remove(t, saved.id), remove(t, saved.id)]);
  unlisten();
  assert.deepEqual(deleted, { id: saved.id, topicId: topic.id, deletedAt: deleted.deletedAt, deletedBy: 'owner' });
  assert.ok(deleted.deletedAt >= saved.createdAt);
  assert.deepEqual(again, deleted);
  assert.deepEqual(events, [{ topicId: topic.id, id: saved.id, by: 'owner', at: deleted.deletedAt }]);
  assert.equal(readFileSync(file, 'utf8'), before + JSON.stringify({ op: 'delete', id: saved.id, by: 'owner', at: deleted.deletedAt }) + '\n');
  assert.ok(readFileSync(join(t.home, 'logs', 'host.log'), 'utf8').includes(`[messages] deleted ${saved.id} in ${topic.id} by owner`));
  assert.equal(t.messages.get(saved.id), undefined);
  assert.deepEqual(t.messages.deletedIds([saved.id, first.id, 'msg_missing']), new Set([saved.id]));
  assert.deepEqual(t.messages.page(topic.id), [first]);
  assert.deepEqual(t.messages.page(topic.id, { after: first.seq! }), []);
  assert.deepEqual(t.messages.after(topic.id, first.seq!, 'someone'), []);
  assert.equal(t.messages.lastSeq(topic.id), saved.seq);
  await t.close(true);

  const db = new DatabaseSync(join(t.home, 'hostlet.db'));
  db.exec(`
    DROP TRIGGER IF EXISTS messages_parts_ai;
    DROP TRIGGER IF EXISTS messages_parts_au;
    DROP TRIGGER IF EXISTS messages_parts_ad;
    DROP TRIGGER IF EXISTS messages_reads_ai;
    DROP TRIGGER IF EXISTS messages_reads_au;
    DROP TRIGGER IF EXISTS messages_reads_ad;
    DROP TRIGGER message_search_ai;
    DROP TRIGGER message_search_au;
    DROP TRIGGER message_search_ad;
    DROP INDEX IF EXISTS messages_topic_seq;
    DROP INDEX IF EXISTS messages_topic_root_seq;
    DROP INDEX IF EXISTS messages_topic_repliers;
    DROP INDEX message_search_order;
    DROP INDEX message_search_topic_order;
    DROP TABLE message_search_fts;
    DROP TABLE message_search_keys;
    ALTER TABLE messages DROP COLUMN deleted_at;
    ALTER TABLE messages DROP COLUMN deleted_by;
  `);
  db.close();
  const restored = await testHost(t.home);
  assert.deepEqual(restored.messages.page(topic.id), [first]);
  const stored = restored.messages.get(saved.id, { includeDeleted: true })!;
  assert.deepEqual([stored.deletedAt, stored.deletedBy, stored.content], [deleted.deletedAt, 'owner', 'outdated revision']);
  assert.deepEqual(await remove(restored, saved.id), deleted);
  assert.deepEqual((await restored.messages.search({ topicId: topic.id, q: 'outdated' })).hits, []);
  assert.deepEqual((await search(restored, 'outdated')).hits, [], 'the index also forgets messages deleted while memory was off');
  assert.equal(restored.messages.publish({ topicId: topic.id, from: owner, content: 'more' }).seq, saved.seq! + 1);
  await restored.close();
});

test('a standalone NO_REPLY quietly records the completed turn and read receipts', async () => {
  const t = await testHost();
  const sender = t.members.save({ name: 'Sam', handle: 'sam', adapter: 'echo' });
  const reader = t.members.save({ name: 'Pat', handle: 'pat', adapter: 'plain' });
  const topic = t.topics.create({ title: 'FYI' });
  const streamed: string[] = [];
  const ended: TurnEndContext[] = [];
  const unlisten = t.watchPush('turn.stream', (event) => {
    const { part, delta, index } = event as { part?: Part; delta?: string; index: number };
    if (part?.type === 'text') {
      streamed.push(part.text);
      const pending = t.a2a.live(topic.id)[0]?.parts[index];
      if (pending?.type === 'text') streamed.push(pending.text);
    }
    if (delta !== undefined) streamed.push(delta);
  });
  const unlistenEnd = onPhase(t.pluginContext, Phase.TURN_ENDED, (event) => { ended.push(event); });
  const input = t.a2a.send({
    topicId: topic.id, from: { kind: 'member', id: sender.id }, targets: [reader.id],
    content: 'FYI，已完成。\n!tool\n!say NO_REPLY',
  }).message;
  const channel = join(topic.dir, 'channel.jsonl');
  const before = readFileSync(channel, 'utf8');
  await until(() => ended.length > 0, 'the quiet turn to complete');
  unlisten();
  unlistenEnd();

  const { turn, message, discardedReplyId } = ended[0]!;
  assert.deepEqual(streamed, ['', ''], 'neither the streamed event nor the live snapshot exposes the control text');
  assert.equal(message?.id, turn.replyId);
  assert.equal(discardedReplyId, undefined);
  assert.equal(message?.replyTo, input.id);
  assert.deepEqual(message?.to, []);
  assert.equal(message?.content, '');
  assert.deepEqual(message?.parts, []);
  assert.deepEqual(message?.steps, { count: 1, tools: 1, failed: 0 });
  assert.deepEqual([turn.memberId, turn.status, turn.usage?.outputTokens], [reader.id, 'completed', 8]);
  assert.match(t.turnInput(turn), /仅有知会或已全部答复时，只输出一行 NO_REPLY/);
  assert.deepEqual(turn.trace?.read, [input.id]);
  assert.deepEqual(turn.trace?.parts.map((part) => part.type), ['tool']);
  assert.deepEqual(t.a2a.live(topic.id), []);
  assert.deepEqual(t.a2a.unread(topic.id), []);
  const saved = t.messages.get(turn.replyId);
  assert.equal(saved?.turnId, turn.id);
  assert.deepEqual(saved?.read, [input.id]);
  assert.deepEqual(t.messages.page(topic.id).map((m) => m.id), [input.id, turn.replyId]);
  const added = JSON.parse(readFileSync(channel, 'utf8').slice(before.length));
  assert.equal(added.content, '');
  assert.equal(added.id, turn.replyId);
  const { trace, ...record } = turn;
  assert.deepEqual(await json<TurnRecord[]>(t, `/api/topics/${topic.id}/turns`), [record]);
  assert.deepEqual((await json<TurnRecord[]>(t, `/api/topics/${topic.id}/turns?detail=true`))[0]?.trace, trace);
  const projected = t.a2a.turns(topic.id, { summary: true })[0]!;
  assert.deepEqual(projected.trace?.read, [input.id]);
  assert.deepEqual(projected.trace?.parts, []);
  assert.deepEqual(projected.preview, { content: '', steps: { count: 1, tools: 1, failed: 0 } });
  const previews = await json<Record<string, unknown>[]>(t, `/api/topics/${topic.id}/turns?summary=true`);
  assert.deepEqual(previews[0]?.preview, { content: '', steps: { count: 1, tools: 1, failed: 0 } });
  await t.close(true);

  const restored = await testHost(t.home);
  assert.deepEqual(restored.a2a.turns(topic.id), [turn]);
  assert.deepEqual(restored.a2a.unread(topic.id), []);
  assert.deepEqual(restored.messages.get(turn.replyId), saved);
  await restored.close();
});

test('NO_REPLY in ordinary text or a failed turn is preserved', async () => {
  const t = await testHost();
  const reader = t.members.save({ name: 'Pat', handle: 'pat', adapter: 'plain' });
  for (const { text, status } of [
    { text: 'NO_REPLY 还有内容', status: 'completed' },
    { text: '`NO_REPLY`', status: 'completed' },
    { text: 'NO_REPLY', status: 'failed' },
  ]) {
    const topic = t.topics.create({ title: 'Visible reply' });
    t.a2a.send({
      topicId: topic.id, from: owner, targets: [reader.id],
      content: `!say ${text}${status === 'failed' ? '\n!fail' : ''}`,
    });
    await until(() => t.a2a.turns(topic.id)[0]?.status === status, 'the visible reply to settle');
    const turn = t.a2a.turns(topic.id)[0]!;
    assert.ok(turn.trace);
    assert.equal(t.messages.get(turn.replyId)?.content, text);
  }
  await t.close();
});

test('a durable permission card keeps its source with an empty or NO_REPLY tail and survives rebuilding the index', { timeout: 30_000 }, async (ctx) => {
  const t = await testHost();
  const member = t.members.save({ name: 'Pat', handle: 'pat', adapter: 'plain' });
  const cards = t.host.runtime.get('cards');
  t.config.set('settings', 'a2a.autoAllow', false);
  const afterMessage = (matches: (event: Events['message.changed']) => boolean) => {
    const event = Promise.withResolvers<Events['message.changed']>();
    const off = t.host.runtime._listen('message.changed', (value) => {
      const payload = value as Events['message.changed'];
      if (!matches(payload)) return;
      off();
      event.resolve(payload);
    });
    ctx.after(off);
    return event.promise;
  };
  const afterTurnEnded = (matches: (event: TurnEndContext) => boolean) => {
    const event = Promise.withResolvers<TurnEndContext>();
    const off = onPhase(t.pluginContext, Phase.TURN_ENDED, (payload) => {
      if (!matches(payload)) return;
      off();
      event.resolve(payload);
    });
    ctx.after(off);
    return event.promise;
  };
  const completed: { topicId: string; posted: Message; reply: Message; inputId: string; turnId: string }[] = [];
  for (const tail of ['', 'NO_REPLY']) {
    const topic = t.topics.create({ title: tail || '空正文' });
    const topicId = topic.id;
    const tool = await memberTool(t, topicId, member);
    const permissionReady = afterMessage(({ message }) => message.topicId === topicId
      && message.from.id === member.id && message.parts.some((part) => part.type === 'card' && part.ask !== undefined));
    const original = t.say(topicId, `${mention('pat')} 有个问题\n!ask\n!tool\n!say ${tail}`).message;
    const { message: asking } = await permissionReady;
    const live = t.a2a.live(topicId).find(({ messageId }) => messageId === asking.id)!;
    const pending = cards.pending({ topicId });
    assert.deepEqual(pending.map(({ id }) => id), [asking.id]);
    const [permission] = pending[0]!.parts;
    assert.ok(permission?.type === 'card');
    const sent = tail ? await tool('ask_choice', { title: '要哪一个？', options: [{ label: '甲' }, { label: '乙' }], replyTo: original.id })
      : await tool('post_message', { content: '已单独回复', replyTo: original.id });
    assert.equal(sent.isError, false, sent.text);
    const posted = t.messages.page(topicId).find(({ from, replyTo }) => from.id === member.id && replyTo === original.id)!;
    assert.equal(posted.status, null);
    assert.deepEqual(posted.to, ['owner']);
    assert.deepEqual(posted.read, [original.id]);
    const later = t.a2a.send({ topicId, from: { kind: 'member', id: 'owner' }, content: '@pat 再读一条', targets: [member.id], replyTo: original.id }).message;
    assert.equal((await tool('message_get', { ids: [later.id] })).isError, false);
    assert.ok(t.a2a.pending({ topicId, memberId: member.id }).some(({ messageId }) => messageId === later.id), 'reading it does not claim it');
    assert.equal(t.a2a.markRead(topicId, member.id, later.id), 1);
    assert.deepEqual(live.delivered, [original.id], 'a direct receipt is not an accepted append');
    const channel = join(topic.dir, 'channel.jsonl');
    const before = readFileSync(channel, 'utf8');
    const ended: unknown[] = [];
    const settled = afterTurnEnded(({ turn, message, discardedReplyId }) => {
      if (turn.topicId !== topicId) return false;
      ended.push([turn.replyId, message?.id, discardedReplyId]);
      return turn.id === live.turnId;
    });
    cards.answer(live.messageId, 'owner', { ask: permission.ask, rev: permission.rev, picked: ['yes'] });
    const { turn } = await settled;

    const reply = t.messages.get(live.messageId)!;
    assert.deepEqual(t.messages.get(posted.id), posted, 'the independent post keeps its own content and read receipt');
    assert.deepEqual([reply.content, reply.status, reply.turnId, reply.read], ['', 'completed', turn.id, []]);
    assert.deepEqual(turn.trace?.read, [original.id]);
    assert.deepEqual(turn.trace?.delivered, [original.id]);
    assert.deepEqual(reply.parts.map((part) => part.type), ['card']);
    assert.deepEqual(reply.steps, { count: 1, tools: 1, failed: 0 });
    assert.deepEqual(turn.trace?.parts.map((part) => part.type), ['card', 'tool']);
    const [saved] = reply.parts;
    assert.ok(saved?.type === 'card');
    assert.deepEqual([saved.ask, saved.rev, saved.answer?.picked], [permission.ask, 1, ['yes']]);
    assert.deepEqual(ended, [[reply.id, reply.id, undefined]]);
    assert.deepEqual([turn.replyId, turn.status, turn.usage?.outputTokens], [reply.id, 'completed', tail.length]);
    assert.ok(turn.endedAt && turn.sessionId);
    assert.equal(t.messages.readBy(later.id), undefined);
    assert.equal(t.messages.readBy(original.id)?.id, posted.id);
    const revised = readFileSync(channel, 'utf8').slice(before.length).trim().split('\n').map((line) => JSON.parse(line) as Message);
    assert.deepEqual(revised.map((m) => [m.id, m.seq]), [[reply.id, null], [reply.id, reply.seq]]);
    assert.ok(before.includes(reply.id));

    if (tail) {
      const [choice] = posted.parts;
      assert.ok(choice?.type === 'card' && choice.ask === undefined);
      const followup = afterTurnEnded(({ turn }) => turn.topicId === topicId && turn.id !== live.turnId);
      const answered = cards.answer(posted.id, 'owner', { rev: choice.rev, picked: ['1'] });
      const [first, ...steps] = answered.parts;
      assert.ok(first?.type === 'card' && first.state === 'answered');
      assert.deepEqual(steps, posted.parts.slice(1));
      const { turn: followupTurn } = await followup;
      assert.equal(followupTurn.status, 'completed');
      assert.ok(followupTurn.trace?.read.includes(posted.id));
      assert.equal(t.a2a.turns(topicId).length, 2);
    }
    completed.push({ topicId, posted: t.messages.get(posted.id)!, reply, inputId: later.id, turnId: turn.id });
  }
  await t.close(true);

  const db = new DatabaseSync(join(t.home, 'hostlet.db'));
  db.exec('DROP TABLE messages');
  db.close();
  const restored = await testHost(t.home);
  for (const { topicId, posted, reply, inputId, turnId } of completed) {
    assert.deepEqual(restored.messages.get(posted.id), posted);
    assert.deepEqual(restored.messages.get(reply.id), reply);
    assert.equal(restored.messages.readBy(inputId), undefined);
    assert.equal(restored.messages.readBy(posted.read[0]!)?.id, posted.id);
    assert.equal(restored.a2a.turns(topicId).find((turn) => turn.id === turnId)?.replyId, reply.id);
  }
  await restored.close();
});

test('a permission snapshot is recovered and closed after a host stops mid-turn and its index is rebuilt', async () => {
  const t = await testHost();
  const topic = t.topics.create({ title: 'Interrupted permission' });
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const open = t.messages.openReply({ topicId: topic.id, memberId: ann.id, turnId: 'turn_interrupted' });
  const card: Part = {
    type: 'card', kind: 'choice.ask', ask: 'before-stop', title: '仍在等待', to: [owner.id], other: false,
    state: 'pending', rev: 0, options: [{ id: '1', label: '同意' }],
  };
  t.messages.revise(open.id, { content: '', parts: [card] });
  await t.close(true);

  const db = new DatabaseSync(join(t.home, 'hostlet.db'));
  db.exec('DROP TABLE messages');
  db.close();
  const restored = await testHost(t.home);
  const reply = restored.messages.get(open.id)!;
  assert.equal(reply.status, 'failed');
  assert.deepEqual(reply.parts, [{ ...card, state: 'closed', rev: 1, note: '这一轮结束了' }]);
  assert.deepEqual(restored.host.runtime.get('cards').pending({ topicId: topic.id }), []);
  await restored.close();
});

test('a deleted last independent reply leaves the turn to settle at its original address', async (test) => {
  const t = await testHost();
  const member = t.members.save({ name: 'Pat', handle: 'pat', adapter: 'plain' });
  const topic = t.topics.create({ title: '已删除的独立回复' });
  const topicId = topic.id;
  const resume = pauseTurnInput(t);
  test.after(resume);
  t.say(topicId, `${mention('pat')} 问题\n!say`);
  const live = t.a2a.live(topicId)[0]!;
  const tool = await memberTool(t, topicId, member);
  await tool('post_message', { content: '先保留这条' });
  await tool('post_message', { content: '最后一条要删掉' });
  const [first, last] = t.messages.page(topicId).slice(-2);
  await remove(t, last!.id);
  resume();
  await until(() => t.a2a.live(topicId).length === 0, 'the original reply to settle');
  assert.deepEqual([t.a2a.turns(topicId)[0]!.replyId, t.messages.get(live.messageId)?.status], [live.messageId, 'completed']);
  assert.equal(t.messages.get(first!.id)?.turnId, null);
  await t.close();
});

test('only the owner can delete history; deletion clears delivery and is pushed to the console', async () => {
  const t = await testHost();
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const pat = t.members.save({ name: 'Pat', handle: 'pat', adapter: 'plain' });
  const topic = t.topics.create({ title: 'Delivery' });
  const from = { kind: 'member', id: pat.id } as const;
  t.a2a.hold(true);
  const queued = t.a2a.send({ topicId: topic.id, from, content: 'discard this input', targets: [ann.id, owner.id] }).message;
  const open = t.messages.openReply({ topicId: topic.id, memberId: pat.id, turnId: 'turn_open' });
  const tool = await memberTool(t, topic.id, pat);
  assert.deepEqual(await tool('host_invoke', { name: 'messages.delete', args: { id: queued.id } }), { text: 'messages.delete 不给成员：请人在控制台里做', isError: true });
  const del = (id: string) => fetch(`${t.host.url}/api/messages/${id}`, { method: 'DELETE' });
  const missing = await del('msg_missing');
  assert.deepEqual([missing.status, await missing.json()], [404, { error: '没有这条消息' }]);
  const processing = await del(open.id);
  assert.deepEqual([processing.status, await processing.json()], [400, { error: '这条回复还在进行中，请先停止再删除' }]);

  const db = t.host.runtime.get('store').db;
  const depth = db.prepare('SELECT depth FROM a2a_sent WHERE message_id = ?');
  const addressed = db.prepare('SELECT member_id FROM a2a_addressed WHERE message_id = ?');
  assert.equal(depth.get(queued.id)?.depth, 1);
  assert.equal(addressed.all(queued.id).length, 2);
  assert.equal(t.a2a.unread(topic.id).length, 2);
  assert.deepEqual(t.inbox(owner.id).map((m) => m.messageId), [queued.id]);

  const stream = await fetch(`${t.host.url}/api/events`, { signal: AbortSignal.timeout(4000) });
  const reader = stream.body!.pipeThrough(new TextDecoderStream()).getReader();
  try {
    const deleted = await remove(t, queued.id);
    const frame = `event: message.deleted\ndata: ${JSON.stringify({ topicId: topic.id, id: queued.id, by: owner.id, at: deleted.deletedAt })}\n\n`;
    // The console's unread list for the topic is pushed in channel.state's shape: the deleted message is gone from it.
    const unread = `event: channel.unread\ndata: ${JSON.stringify({ op: 'replace', scope: topic.id, items: t.a2a.unread(topic.id) })}\n\n`;
    let events = '';
    while (!events.includes(frame) || !events.includes(unread)) {
      const next = await reader.read();
      assert.equal(next.done, false);
      events += next.value;
    }
    assert.doesNotMatch(events, /event: channel\.updated/);
  } finally {
    await reader.cancel();
  }
  assert.equal(depth.get(queued.id), undefined);
  assert.deepEqual(addressed.all(queued.id), []);
  assert.deepEqual(t.a2a.unread(topic.id), []);
  assert.deepEqual(await json(t, '/api/inbox'), []);
  assert.throws(() => t.a2a.send({ topicId: topic.id, from: owner, replyTo: queued.id, content: 'reply to deleted' }), /没有这条消息/);

  const answer = t.messages.closeReply(open.id, { content: 'answer', parts: [], status: 'completed' });
  const visible = t.messages.publish({ topicId: topic.id, from: owner, content: 'still visible' });
  const later = t.messages.openReply({ topicId: topic.id, memberId: ann.id, turnId: 'turn_finished', replyTo: visible.id });
  t.messages.closeReply(later.id, { content: 'newest answer', parts: [], status: 'completed', read: [visible.id] });
  assert.equal(t.messages.readBy(visible.id)?.id, later.id);
  assert.equal(t.messages.lastReplier(topic.id), ann.id);
  await remove(t, later.id);
  assert.equal(t.messages.readBy(visible.id), undefined);
  assert.equal(t.messages.lastReplier(topic.id), answer.from.id);
  t.a2a.hold(false);
  assert.equal(t.a2a.live(topic.id).length, 0, 'a deleted unread message cannot start a turn');
  await t.close();
});

test('history pages and live replies identify deleted references without returning the deleted message', async () => {
  const t = await testHost();
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const topic = t.topics.create({ title: 'Floors' });
  const publish = (content: string, refs?: { replyTo?: string }) => t.messages.publish({ topicId: topic.id, from: owner, content, ...refs });
  const head = publish('removed floor title');
  const inside = publish('floor reply', { replyTo: head.id });
  const quote = t.a2a.send({ topicId: topic.id, from: owner, targets: [], content: 'main line quote', replyTo: head.id, quote: true }).message;
  assert.equal(quote.replyTo, null);
  assert.ok(quote.parts.some((p) => p.type === 'reference' && p.address.endsWith(head.id)));
  const plain = publish('another subject');
  await remove(t, head.id);

  const path = `/api/topics/${topic.id}/messages`;
  assert.deepEqual(await json<WithRefs<Message>[]>(t, `${path}?limit=2`), [out(quote), out(plain)]);
  assert.deepEqual(await json<WithRefs<Message>[]>(t, `${path}?before=${quote.seq}`), [{ ...out(inside), replyToDeleted: true, threadDeleted: true }]);

  const wake = t.a2a.send({ topicId: topic.id, from: owner, targets: [ann.id], content: 'read the floor\n!slow 500\n!say done', replyTo: inside.id }).message;
  const { live } = await json<{ live: WithRefs<LiveTurn>[] }>(t, `/api/topics/${topic.id}/state`);
  assert.equal(live[0]?.thread, head.id);
  assert.equal(live[0]?.threadDeleted, true);
  assert.equal(live[0]?.replyToDeleted, undefined);
  await until(() => t.a2a.live(topic.id).length === 0, 'the floor reply to end');
  const recent = await json<WithRefs<Message>[]>(t, `${path}?limit=2`);
  assert.deepEqual(recent[0], { ...out(wake), threadDeleted: true, readBy: { [ann.id]: { replyId: recent[1]!.id, state: 'answered' } } });
  assert.equal(recent[1]?.threadDeleted, true);
  assert.doesNotMatch(t.turnInput(t.a2a.turns(topic.id)[0]), /removed floor title/);
  await t.close();
});

test('deleting input while an instance starts keeps it out of the turn it is about to receive', async (test) => {
  const starting = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  test.after(() => release.resolve());
  const t = await testHost(undefined, [{
    name: 'test-delayed-session',
    start(ctx) {
      ctx.use({
        phase: Phase.SESSION_INIT,
        async handle() {
          starting.resolve();
          await release.promise;
        },
        get: () => ({ title: 'test delayed session' }),
      });
    },
  }]);
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const topic = t.topics.create({ title: 'Preparing a session' });
  t.a2a.hold(true);
  const removed = t.messages.publish({ topicId: topic.id, from: owner, content: 'withdrawn before delivery', to: [ann.id] });
  t.messages.publish({ topicId: topic.id, from: owner, content: 'continue with this', to: [ann.id], replyTo: removed.id });
  t.a2a.hold(false);
  await starting.promise;
  await remove(t, removed.id);
  release.resolve();
  await until(() => t.a2a.live(topic.id).length === 0, 'the turn to finish');
  const input = t.turnInput(t.a2a.turns(topic.id)[0]);
  assert.match(input, /continue with this/);
  assert.ok(input.includes(`${removed.id}（已删除）`));
  assert.doesNotMatch(input, /withdrawn before delivery/);
  await t.close();
});

test('a deleted card stops waiting, refuses updates and stays deleted when the answer handler finishes', async () => {
  const t = await testHost();
  const topic = t.topics.create({ title: 'Cards' });
  const cards = t.host.runtime.get('cards');
  const from = { kind: 'system', id: 'tester' } as const;
  writeFileSync(join(topic.dir, 'artifacts', 'option.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>');
  const make = () => cards.send({ topicId: topic.id, from, card: { kind: 'choice', title: 'Choose', options: [{ label: 'A', image: 'artifacts/option.svg' }] } });
  const pending = make();
  const url = `${t.host.url}/api/cards/${pending.id}`;
  assert.deepEqual(cards.pending().map((m) => m.id), [pending.id]);
  assert.equal((await fetch(`${url}/image/1`)).status, 200);
  await remove(t, pending.id);
  assert.deepEqual(t.messages.withPart({ type: 'card', state: 'pending' }), []);
  assert.deepEqual(await json(t, '/api/cards'), []);
  const answer = await fetch(`${url}/answer`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ rev: 0, picked: ['1'] }) });
  assert.equal(answer.status, 404);
  assert.equal((await fetch(`${url}/image/1`)).status, 404);
  const notFound = { status: 404, message: '没有这张卡' };
  assert.throws(() => cards.update(pending.id, { title: 'Update' }), notFound);
  assert.throws(() => cards.close(pending.id), notFound);
  assert.throws(() => cards.report(pending.id, {}), notFound);

  const result = Promise.withResolvers<{ ok: boolean }>();
  consumeCards(t, from.id, () => result.promise);
  const answered = make();
  cards.answer(answered.id, owner.id, { rev: 0, picked: ['1'] });
  await remove(t, answered.id);
  assert.throws(() => t.messages.revise(answered.id, { content: 'do not restore', parts: [] }), /no such message/);
  result.resolve({ ok: true });
  const log = join(t.home, 'logs', 'host.log');
  await until(() => readFileSync(log, 'utf8').includes(`the outcome of ${answered.id} could not be written`), 'the deleted card to refuse the late report');
  assert.deepEqual(t.messages.withPart({ type: 'card' }), []);
  assert.deepEqual(t.messages.page(topic.id), []);
  await t.close();
});

test('message tools, prompt references, plans and memory hide the body and attachment paths of a deleted message', async () => {
  const t = await testHost();
  const ann = t.members.save({ name: 'Distinct Author', handle: 'ann', adapter: 'echo' });
  const topic = t.topics.create({ title: 'Sources' });
  const planHome = t.topics.create({ title: 'Plans' });
  const attachment = 'attachments/hidden-file.txt';
  mkdirSync(join(topic.dir, 'attachments'));
  writeFileSync(join(topic.dir, attachment), 'kept file');
  const hidden = t.messages.publish({ topicId: topic.id, from: { kind: 'member', id: ann.id }, content: 'obsolete clue [附件1]', attachments: [attachment], to: [ann.id] });
  const survivor = t.messages.publish({ topicId: topic.id, from: owner, content: 'visible reply', replyTo: hidden.id });
  const tool = await memberTool(t, topic.id, ann);
  const entry = t.host.runtime.get('entry');
  await entry.invoke('plans.note', { topic: planHome.id, title: 'A future task', message: hidden.id });
  await t.host.runtime.implementations('memory')[0]!.value.rebuild();
  const before = await search(t, 'obsolete clue');
  assert.ok(before.hits.some((hit) => hit.id === hidden.id));
  assert.ok(before.hits.some((hit) => hit.id === `page:${planHome.id}:plans`), 'memory indexed the source preview too');
  await remove(t, hidden.id);
  assert.deepEqual((await search(t, 'obsolete clue')).hits, [], 'the plan page index no longer carries the deleted excerpt');

  assert.deepEqual(await tool('message_get', { ids: [hidden.id] }), { text: `${hidden.id}：这条消息已删除`, isError: false });
  const history = await tool('topic_read', { after: 0 });
  assert.match(history.text, /visible reply/);
  assert.doesNotMatch(history.text, /obsolete clue|hidden-file\.txt|Distinct Author/);
  const prompt = (await runTurnInit(t.host.runtime, { topicId: topic.id, turnId: 'turn_messages_prompt', member: ann, messages: [survivor], addressed: [survivor.id], append: false })).input.join('\n');
  assert.ok(prompt.includes(`${hidden.id}（已删除）`));
  assert.doesNotMatch(prompt, /obsolete clue|hidden-file\.txt|Distinct Author/);
  const plans = await json<{ sourceDeleted?: boolean; messageSource?: unknown }[]>(t, '/api/plans');
  assert.deepEqual([plans[0]?.sourceDeleted, plans[0]?.messageSource], [true, undefined]);
  assert.match(String(await entry.say('topics.about', { id: planHome.id }, {})), /原消息已删除/);
  assert.equal(readFileSync(join(topic.dir, attachment), 'utf8'), 'kept file');
  await t.close();
});

test('conversation search can include the topic and its subtopics', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  const existing = t.topics.list().map(({ id }) => id);
  const parent = t.topics.create({ title: 'Parent' });
  const child = t.topics.create({ title: 'Child', parentId: parent.id });
  const grandchild = t.topics.create({ title: 'Grandchild', parentId: child.id });
  const other = t.topics.create({ title: 'Other' });
  t.messages.publish({ topicId: parent.id, from: owner, content: 'ancestor needle' });
  t.messages.publish({ topicId: child.id, from: owner, content: 'child needle' });
  t.messages.publish({ topicId: grandchild.id, from: owner, content: 'grandchild needle' });
  t.messages.publish({ topicId: other.id, from: owner, content: 'other needle' });
  const find = (params: Record<string, string>) =>
    json<Awaited<ReturnType<Messages['search']>>>(t, '/api/messages/search?' + new URLSearchParams({ q: 'needle', ...params }));
  const own = await find({ topicId: child.id });
  assert.deepEqual(new Set(own.hits.map((hit) => hit.topicId)), new Set([child.id]));
  const below = await find({ topicId: child.id, scope: 'subtree' });
  assert.deepEqual(new Set(below.hits.map((hit) => hit.topicId)), new Set([child.id, grandchild.id]));
  const all = await find({});
  assert.deepEqual(new Set(all.hits.map((hit) => hit.topicId)), new Set([parent.id, child.id, grandchild.id, other.id]));
  assert.deepEqual(t.topics.scopeIds(child.id, 'topic'), [child.id]);
  assert.deepEqual(new Set(t.topics.scopeIds(child.id, 'lineage')), new Set([parent.id, child.id]));
  assert.deepEqual(new Set(t.topics.scopeIds(child.id, 'all')), new Set([...existing, parent.id, child.id, grandchild.id, other.id]));
});

test('closeReply advances createdAt to publish time and search indexes relay parts', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  const topic = t.topics.create({ title: 'Order' });
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const open = t.messages.openReply({ topicId: topic.id, memberId: ann.id, turnId: 'turn_order' });
  await new Promise((resolve) => setTimeout(resolve, 15));
  const mid = t.messages.publish({ topicId: topic.id, from: owner, content: 'middle message' });
  await new Promise((resolve) => setTimeout(resolve, 15));
  const closed = t.messages.closeReply(open.id, {
    content: 'wrapped up',
    parts: [{ type: 'reference', dir: 'out', address: 'chat-top_dest/msg_dest', title: 'DestinationAlpha', recipients: ['Dex'], summary: 'handover beta' }],
    status: 'completed',
  });
  assert.ok(closed.seq! > mid.seq!, 'reply gets seq after middle message');
  assert.ok(closed.createdAt > open.createdAt && closed.createdAt >= mid.createdAt, 'reply createdAt advances to publish time');
  const found = await t.messages.search({ topicId: topic.id, q: 'handover beta' });
  assert.deepEqual(found.hits.map((hit) => hit.id), [closed.id]);
});

test('withPart maintains message_parts via SQLite triggers, uses the covering index and rebuilds from channel files when shape is missing', async (ctx) => {
  const t = await testHost();
  let reopened: Awaited<ReturnType<typeof testHost>> | undefined;
  ctx.after(async () => {
    await reopened?.close();
    await t.close();
  });
  const topicA = t.topics.create({ title: 'Parts A' });
  const topicB = t.topics.create({ title: 'Parts B' });
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const { db } = t.host.runtime.get('store');

  const pendingCard = t.messages.publish({
    topicId: topicA.id,
    from: { kind: 'system', id: 'tester' },
    content: 'Choose A',
    parts: [{ type: 'card', kind: 'choice', title: 'Choose A', options: [{ id: '1', label: 'A' }], rev: 0, state: 'pending' }],
  });
  const otherCard = t.messages.publish({
    topicId: topicB.id,
    from: { kind: 'system', id: 'tester' },
    content: 'Choose B',
    parts: [{ type: 'card', kind: 'choice', title: 'Choose B', options: [{ id: '1', label: 'B' }], rev: 0, state: 'pending' }],
  });

  // Processing reply with two card parts in different states must not duplicate rows when state is omitted.
  const open = t.messages.openReply({ topicId: topicA.id, memberId: ann.id, turnId: 'turn_parts' });
  db.prepare('UPDATE messages SET parts = ? WHERE id = ?').run(JSON.stringify([
    { type: 'card', kind: 'choice.ask', ask: 'a1', title: 'Done ask', options: [{ id: '1', label: 'Allow' }], rev: 1, state: 'answered' },
    { type: 'card', kind: 'choice.ask', ask: 'a2', title: 'Pending ask', options: [{ id: '1', label: 'Allow' }], rev: 0, state: 'pending' },
  ]), open.id);
  assert.deepEqual(t.messages.withPart({ type: 'card', state: 'pending' }).map((m) => m.id), [pendingCard.id, otherCard.id, open.id]);
  assert.deepEqual(t.messages.withPart({ type: 'card', state: 'pending', topicId: topicA.id }).map((m) => m.id), [pendingCard.id, open.id]);
  assert.deepEqual(t.messages.withPart({ type: 'card', topicId: topicA.id }).map((m) => m.id), [pendingCard.id, open.id]);

  // Closing the reply clears pending state in the index; discarding drops the entry completely.
  t.messages.closeReply(open.id, {
    content: 'done',
    parts: [{ type: 'card', kind: 'choice.ask', ask: 'a2', title: 'Closed ask', options: [{ id: '1', label: 'Allow' }], rev: 1, state: 'closed' }],
    status: 'completed',
  });
  assert.deepEqual(t.messages.withPart({ type: 'card', state: 'pending' }).map((m) => m.id), [pendingCard.id, otherCard.id]);

  const discarded = t.messages.openReply({ topicId: topicA.id, memberId: ann.id, turnId: 'turn_discard' });
  db.prepare('UPDATE messages SET parts = ? WHERE id = ?').run(JSON.stringify([
    { type: 'card', kind: 'choice.ask', ask: 'a3', title: 'Temp ask', options: [{ id: '1', label: 'Allow' }], rev: 0, state: 'pending' },
  ]), discarded.id);
  assert.deepEqual(t.messages.withPart({ type: 'card', state: 'pending', topicId: topicA.id }).map((m) => m.id), [pendingCard.id, discarded.id]);
  t.messages.discardReply(discarded.id);
  assert.deepEqual(t.messages.withPart({ type: 'card', state: 'pending', topicId: topicA.id }).map((m) => m.id), [pendingCard.id]);

  // Revising a card from pending to answered updates the index; deleting removes it.
  t.messages.revise(pendingCard.id, {
    content: 'Answered A',
    parts: [{ type: 'card', kind: 'choice', title: 'Choose A', options: [{ id: '1', label: 'A' }], rev: 1, state: 'answered' }],
  });
  assert.deepEqual(t.messages.withPart({ type: 'card', state: 'pending' }).map((m) => m.id), [otherCard.id]);
  assert.deepEqual(t.messages.withPart({ type: 'card', state: 'answered', topicId: topicA.id }).map((m) => m.id), [pendingCard.id]);
  t.messages.remove(pendingCard.id, owner.id);
  assert.deepEqual(t.messages.withPart({ type: 'card', state: 'answered', topicId: topicA.id }), []);

  const plan = db.prepare(`
    EXPLAIN QUERY PLAN
    SELECT * FROM messages
    WHERE id IN (SELECT message_id FROM message_parts WHERE type = ? AND state = ? AND (? IS NULL OR topic_id = ?))
      AND deleted_at IS NULL
    ORDER BY created_at, rowid
  `).all('card', 'pending', null, null) as { detail: string }[];
  assert.ok(plan.some((row) => row.detail.includes('USING COVERING INDEX message_parts_lookup')), JSON.stringify(plan));

  const planAny = db.prepare(`
    EXPLAIN QUERY PLAN
    SELECT * FROM messages
    WHERE id IN (SELECT message_id FROM message_parts WHERE type = ? AND (? IS NULL OR topic_id = ?))
      AND deleted_at IS NULL
    ORDER BY created_at, rowid
  `).all('card', null, null) as { detail: string }[];
  assert.ok(planAny.some((row) => row.detail.includes('USING COVERING INDEX message_parts_lookup')), JSON.stringify(planAny));
  const planDelete = db.prepare('EXPLAIN QUERY PLAN DELETE FROM message_parts WHERE message_id = ?').all(otherCard.id) as { detail: string }[];
  assert.ok(planDelete.some((row) => row.detail.includes('USING INDEX message_parts_message')), JSON.stringify(planDelete));

  // Missing state stays distinct from empty string, and null/omitted match any state.
  const stateless = t.messages.publish({
    topicId: topicA.id,
    from: owner,
    content: 'stateless text',
    parts: [{ type: 'text', text: 'first' }, { type: 'text', text: 'second' }],
  });
  const emptyState = t.messages.publish({
    topicId: topicA.id,
    from: owner,
    content: 'empty state card',
    parts: [{ type: 'card', kind: 'choice', title: 'Empty', options: [{ id: '1', label: 'A' }], rev: 0, state: '' as never }],
  });
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM message_parts WHERE message_id = ?').get(stateless.id) as { n: number }).n, 1);
  assert.deepEqual(t.messages.withPart({ type: 'text', topicId: topicA.id }).map((m) => m.id), [stateless.id]);
  assert.deepEqual(t.messages.withPart({ type: 'text', state: null as unknown as string, topicId: topicA.id }).map((m) => m.id), [stateless.id]);
  assert.deepEqual(t.messages.withPart({ type: 'text', state: '', topicId: topicA.id }), []);
  assert.deepEqual(t.messages.withPart({ type: 'card', state: '', topicId: topicA.id }).map((m) => m.id), [emptyState.id]);

  // Direct SQL updates on messages.parts keep message_parts in sync via triggers without caller cooperation.
  const direct = t.messages.publish({ topicId: topicA.id, from: owner, content: 'plain' });
  db.prepare('UPDATE messages SET parts = ? WHERE id = ?').run(
    JSON.stringify([{ type: 'card', kind: 'choice', title: 'Direct', options: [{ id: '1', label: 'A' }], rev: 0, state: 'pending' }]),
    direct.id,
  );
  assert.deepEqual(t.messages.withPart({ type: 'card', state: 'pending', topicId: topicA.id }).map((m) => m.id), [direct.id]);
  db.prepare('UPDATE messages SET parts = ? WHERE id = ?').run('[]', direct.id);
  assert.deepEqual(t.messages.withPart({ type: 'card', state: 'pending', topicId: topicA.id }), []);

  // Missing message_parts triggers the unified rebuild from channel files on startup.
  await t.close(true);
  const offlineDb = new DatabaseSync(join(t.home, 'hostlet.db'));
  offlineDb.exec('DROP TABLE message_parts');
  offlineDb.close();
  reopened = await testHost(t.home);
  assert.deepEqual(reopened.messages.withPart({ type: 'card', state: 'pending' }).map((m) => m.id), [otherCard.id]);
  assert.deepEqual(reopened.messages.withPart({ type: 'card', state: 'closed', topicId: topicA.id }).map((m) => m.id), [open.id]);
  assert.deepEqual(reopened.messages.withPart({ type: 'card', state: 'answered' }), []);
  assert.deepEqual(reopened.messages.withPart({ type: 'text', state: '', topicId: topicA.id }), []);
  assert.deepEqual(reopened.messages.withPart({ type: 'text', state: null as unknown as string, topicId: topicA.id }).map((m) => m.id), [stateless.id]);
  assert.deepEqual(reopened.messages.withPart({ type: 'card', state: '', topicId: topicA.id }).map((m) => m.id), [emptyState.id]);
});

test('first rebuild on an older database preserves in-progress replies and checkpoints for turn recovery', async (ctx) => {
  const first = await testHost();
  let reopened: Awaited<ReturnType<typeof testHost>> | undefined;
  ctx.after(async () => {
    await reopened?.close();
    await first.close();
  });
  const topic = first.topics.create({ title: 'Upgrade recovery' });
  const reopenTopic = first.topics.create({ title: 'Reopened checkpoint' });
  const ann = first.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const fixture = first.members.save({ name: 'Fixture', handle: 'fixture', adapter: 'echo', enabled: false });

  // Running turn that checkpoints a tool part before stopping, while the reply is not yet in channel.jsonl.
  first.say(topic.id, `${mention('ann')} slow\n!tool\n!slow 500`);
  await until(() => {
    const live = first.a2a.live(topic.id)[0];
    return !!live?.dispatchedAt && (first.messages.stored(live.messageId)?.steps?.tools ?? 0) > 0;
  }, 'running turn to checkpoint before stop');
  const live = first.a2a.live(topic.id)[0]!;
  const priorReplyId = live.messageId;
  const priorTurnId = live.turnId;

  // Positioned failed reply reopened for a new attempt whose checkpointed output lives in the turn trace.
  const positioned = first.messages.openReply({ topicId: reopenTopic.id, memberId: fixture.id, turnId: 'turn_old' });
  first.messages.closeReply(positioned.id, { content: 'first try', parts: [{ type: 'text', text: 'first try' }], status: 'failed', reason: 'boom' });
  first.messages.reopenReply(positioned.id, 'turn_reopened');
  const priorPart: Part = { type: 'text', text: 'first try' };
  const reopenedParts: Part[] = [priorPart, { type: 'text', text: 'second attempt checkpoint' }];
  writeTurnTrace(reopenTopic.dir, 'turn_reopened', reopenedParts.slice(1));
  first.messages.checkpointReply(positioned.id, { count: 0, tools: 0, failed: 0 });
  first.host.runtime.get('store').db.prepare(`
    INSERT INTO a2a_turns (id, topic_id, member_id, status, origin, reply_id, depth, started_at, trace)
    VALUES (?, ?, ?, 'running', 'host', ?, 0, ?, ?)
  `).run('turn_reopened', reopenTopic.id, fixture.id, positioned.id, Date.now(),
    JSON.stringify({ read: [], delivered: [], deferred: [], prior: { parts: 1 } }));
  await first.close(true);

  const channelRaw = readFileSync(join(topic.dir, 'channel.jsonl'), 'utf8');
  assert.ok(!channelRaw.includes(priorReplyId), 'in-progress reply is not yet in channel.jsonl');

  // Simulate an older hostlet.db without message_parts or triggers.
  const offlineDb = new DatabaseSync(join(first.home, 'hostlet.db'));
  offlineDb.exec('DROP TRIGGER IF EXISTS messages_parts_ai; DROP TRIGGER IF EXISTS messages_parts_au; DROP TRIGGER IF EXISTS messages_parts_ad; DROP TABLE IF EXISTS message_parts');
  offlineDb.close();

  reopened = await testHost(first.home);
  const recovered = reopened.messages.get(priorReplyId);
  assert.ok(recovered, 'first rebuild keeps the in-progress reply');
  assert.equal(recovered.id, priorReplyId);
  assert.equal(recovered.seq, 2);
  assert.equal(recovered.steps?.tools, 1, 'checkpointed tool step count survives rebuild');
  assert.ok(reopened.a2a.turns(topic.id).find((turn) => turn.id === priorTurnId)?.trace?.parts.some((p) => p.type === 'tool'),
    'checkpointed tool part survives rebuild in turn trace');

  const priorTurnRow = reopened.host.runtime.get('store').db
    .prepare('SELECT status, reply_id FROM a2a_turns WHERE id = ?')
    .get(priorTurnId) as { status: string; reply_id: string } | undefined;
  assert.deepEqual({ ...priorTurnRow }, { status: 'interrupted', reply_id: priorReplyId });

  await until(() => reopened!.messages.get(priorReplyId)?.status === 'completed', 'the interrupted reply to resume with the same id', 6000);
  const finished = reopened.messages.get(priorReplyId)!;
  assert.equal(finished.seq, 2);
  assert.equal(finished.steps?.tools, 1);
  assert.ok(reopened.a2a.withReplyDetail(finished).parts.some((p) => p.type === 'tool'));

  // Positioned reopened reply kept its new turn id and closed from the trace instead of reverting to channel.jsonl.
  const reopenedAfter = reopened.messages.get(positioned.id)!;
  assert.equal(reopenedAfter.seq, 1);
  assert.equal(reopenedAfter.turnId, 'turn_reopened');
  assert.equal(reopenedAfter.status, 'failed');
  assert.deepEqual(reopenedAfter.parts, reopenedParts);
});

test('withPart and cards.pending keep insertion order for same-millisecond writes with reverse-sorted ids', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  const topic = t.topics.create({ title: 'Same-ms card order' });
  const { db } = t.host.runtime.get('store');
  const sameMs = 1_700_000_000_000;
  const parts = JSON.stringify([{ type: 'card', kind: 'choice', title: 'Tie', options: [{ id: '1', label: 'A' }], rev: 0, state: 'pending' }]);
  const insert = db.prepare(`
    INSERT INTO messages (id, topic_id, seq, from_kind, from_id, to_members, attachments, content, parts, read_ids, created_at, root)
    VALUES (?, ?, ?, 'system', 'tester', '[]', '[]', 'Tie', ?, '[]', ?, ?1)
  `);
  insert.run('msg_z_first', topic.id, 1, parts, sameMs);
  insert.run('msg_a_second', topic.id, 2, parts, sameMs);

  assert.deepEqual(t.messages.withPart({ type: 'card', state: 'pending', topicId: topic.id }).map((m) => m.id), ['msg_z_first', 'msg_a_second']);
  assert.deepEqual(t.messages.withPart({ type: 'card', topicId: topic.id }).map((m) => m.id), ['msg_z_first', 'msg_a_second']);
  assert.deepEqual(t.host.runtime.get('cards').pending({ topicId: topic.id }).map((m) => m.id), ['msg_z_first', 'msg_a_second']);
});

const NARRATION = "I've checked the progress on each item and am confirming the version now.";

/**
 * The shape Claude Code has in a multi-step turn: a line between tool calls, a tool, then the client's own closing
 * words. The adapter holds the turn open so the test can claim and post while it runs.
 */
function narratingAdapter(t: Host, closing = '', order: 'text-first' | 'tool-first' = 'text-first') {
  const ready = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<'completed' | 'failed'>();
  t.registerAdapter('narrating', {
    title: 'Narrating',
    applies: { tools: 'live', prompt: 'live', model: 'live', options: 'live' },
    detect: async () => ({ installed: true }),
    open: (ctx) => ({
      start: async () => 'sess_narrating',
      async send(input) {
        const say = (text: string, message: string) => {
          for (const chunk of text.match(/[\s\S]{1,8}/g) ?? []) ctx.emit({ type: 'text', turn: input.turnId, message, delta: chunk });
        };
        const tool = () => {
          ctx.emit({ type: 'tool', turn: input.turnId, id: 'tu1', phase: 'start', name: 'Bash', input: 'ls', message: 'm1' });
          ctx.emit({ type: 'tool', turn: input.turnId, id: 'tu1', phase: 'end', output: 'a.txt', message: 'm1' });
        };
        if (order === 'tool-first') {
          tool();
          say(NARRATION, 'm1');
        } else {
          say(NARRATION, 'm1');
          tool();
        }
        if (closing) say(closing, 'm2');
        ready.resolve();
        const outcome = await gate.promise;
        ctx.emit({ type: 'turn_end', turn: input.turnId, outcome, ...(outcome === 'failed' ? { error: '按要求失败' } : {}) });
      },
      answer() {},
      interrupt: async () => {},
      stop: async () => {},
    }),
  });
  return { ready: ready.promise, finish: (outcome: 'completed' | 'failed' = 'completed') => gate.resolve(outcome) };
}

test('a fully claimed turn keeps the client narration in the trace and gives the address to the independent post', async (t) => {
  const host = await testHost();
  t.after(() => host.close());
  const narrate = narratingAdapter(host);
  t.after(() => narrate.finish());
  const member = host.members.save({ name: 'Pat', handle: 'pat', adapter: 'narrating' });
  const topic = host.topics.create({ title: '过程旁白' });
  const input = host.say(topic.id, `${mention('pat')} 现在进展如何`).message;
  await narrate.ready;
  await until(() => host.a2a.live(topic.id)[0]?.parts.some((part) => part.type === 'text' && part.text.length > 0), 'narration to stream');
  const live = host.a2a.live(topic.id)[0]!;
  const tool = await memberTool(host, topic.id, member);

  const sent = await tool('post_message', { content: '已经在 4170 上确认为 a955b0d。', replyTo: input.id });
  assert.equal(sent.isError, false, sent.text);
  narrate.finish();
  await until(() => host.a2a.live(topic.id).length === 0, 'the claimed turn to settle');

  const [turn] = host.a2a.turns(topic.id);
  const page = host.messages.page(topic.id);
  const posted = page.find(({ replyTo }) => replyTo === input.id)!;
  assert.deepEqual(page.map(({ content }) => content), [input.content, '已经在 4170 上确认为 a955b0d。'],
    'the narration never becomes a channel message of its own');
  assert.equal(turn!.replyId, posted.id, 'the independent post takes the turn address');
  assert.deepEqual([posted.turnId, posted.read], [turn!.id, [input.id]]);
  assert.deepEqual(turn!.trace?.replies, [{ kind: 'post', messageId: posted.id, replyTo: input.id }], 'silent tail adds no second reply');
  assert.equal(host.messages.get(live.messageId), undefined);
  assert.ok(turn!.trace?.parts.some((part) => part.type === 'text' && part.text === NARRATION),
    'what the client said stays in the turn trace');
  assert.ok(turn!.trace?.parts.some((part) => part.type === 'tool' && part.name === 'Bash'));
});

for (const order of ['text-first', 'tool-first'] as const) {
  test(`a fully claimed turn publishes the answer message, not the narration of a ${order} tool message`, async (t) => {
    const host = await testHost();
    t.after(() => host.close());
    const closing = '版本已在 4170 上确认为 a955b0d。';
    const narrate = narratingAdapter(host, closing, order);
    t.after(() => narrate.finish());
    const member = host.members.save({ name: 'Pat', handle: 'pat', adapter: 'narrating' });
    const topic = host.topics.create({ title: `混合终答-${order}` });
    const input = host.say(topic.id, `${mention('pat')} 现在进展如何`).message;
    await narrate.ready;
    const tool = await memberTool(host, topic.id, member);
    const sent = await tool('post_message', { content: '中间回执。', replyTo: input.id });
    assert.equal(sent.isError, false, sent.text);
    narrate.finish();
    await until(() => host.a2a.live(topic.id).length === 0, 'the claimed turn to settle');

    const [turn] = host.a2a.turns(topic.id);
    const reply = host.messages.get(turn!.replyId)!;
    assert.equal(reply.content, closing, 'only the closing words reach the channel');
    assert.ok(reply.parts.some((part) => part.type === 'text' && part.text === closing));
    assert.ok(!reply.parts.some((part) => part.type === 'text' && part.text === NARRATION));
    const say = turn!.trace?.parts.flatMap((part) => part.type === 'text' ? [part.text] : []) ?? [];
    assert.deepEqual(say, [NARRATION, closing], 'both runs of client text stay in the trace');
  });
}

test('a tool-first turn that ends in NO_REPLY leaves the narration out of the channel', async (t) => {
  const host = await testHost();
  t.after(() => host.close());
  const narrate = narratingAdapter(host, 'NO_REPLY', 'tool-first');
  t.after(() => narrate.finish());
  const member = host.members.save({ name: 'Pat', handle: 'pat', adapter: 'narrating' });
  const topic = host.topics.create({ title: '工具在前静默' });
  const input = host.say(topic.id, `${mention('pat')} 现在进展如何`).message;
  await narrate.ready;
  const tool = await memberTool(host, topic.id, member);
  const sent = await tool('post_message', { content: '已经在 4170 上确认为 a955b0d。', replyTo: input.id });
  assert.equal(sent.isError, false, sent.text);
  narrate.finish();
  await until(() => host.a2a.live(topic.id).length === 0, 'the claimed turn to settle');

  const [turn] = host.a2a.turns(topic.id);
  const page = host.messages.page(topic.id);
  assert.deepEqual(page.map(({ content }) => content), [input.content, '已经在 4170 上确认为 a955b0d。'],
    'the narration and the NO_REPLY closing never become channel messages');
  assert.equal(turn!.replyId, page.at(-1)!.id, 'the independent post takes the turn address');
  const say = turn!.trace?.parts.flatMap((part) => part.type === 'text' ? [part.text] : []) ?? [];
  assert.deepEqual(say, ['已经在 4170 上确认为 a955b0d。', NARRATION],
    'the trace holds the accepted post and what the client said, without the control tail');
});

test('a cross-topic receipt after the closing words keeps them on the reply', async (t) => {
  const host = await testHost();
  t.after(() => host.close());
  const closing = '版本已在 4170 上确认为 a955b0d。';
  const narrate = narratingAdapter(host, closing);
  t.after(() => narrate.finish());
  const member = host.members.save({ name: 'Pat', handle: 'pat', adapter: 'narrating' });
  const topic = host.topics.create({ title: '回执在后' });
  const elsewhere = host.topics.create({ title: '外部主题' });
  const discussion = host.messages.publish({ topicId: elsewhere.id, from: owner, content: '外部讨论楼' });
  const input = host.say(topic.id, `${mention('pat')} 现在进展如何`).message;
  await narrate.ready;
  const tool = await memberTool(host, topic.id, member);
  assert.equal((await tool('post_message', { content: '中间回执。', replyTo: input.id })).isError, false);
  const relayed = await tool('post_to_topic', { topicId: elsewhere.id, replyTo: discussion.id, content: '把结论记到外部主题。' });
  assert.equal(relayed.isError, false, relayed.text);
  assert.deepEqual(host.a2a.live(topic.id)[0]?.parts.at(-1)?.type, 'reference', 'the receipt lands after the closing words');
  narrate.finish();
  await until(() => host.a2a.live(topic.id).length === 0, 'the claimed turn to settle');

  const [turn] = host.a2a.turns(topic.id);
  const reply = host.messages.get(turn!.replyId)!;
  assert.equal(reply.content, closing, 'the trailing receipt does not hide the closing words');
  assert.ok(reply.parts.some((part) => part.type === 'reference'), 'the reply still carries the receipt');
  assert.deepEqual(host.messages.page(topic.id).map(({ content }) => content), [input.content, '中间回执。', closing],
    'neither the narration nor the receipt becomes a message of its own');
  const say = turn!.trace?.parts.flatMap((part) => part.type === 'text' ? [part.text] : []) ?? [];
  assert.deepEqual(say, [NARRATION, closing]);
});

test('a claim that leaves another addressed message keeps the client answer', async (t) => {
  const host = await testHost();
  t.after(() => host.close());
  const narrate = narratingAdapter(host);
  t.after(() => narrate.finish());
  const member = host.members.save({ name: 'Pat', handle: 'pat', adapter: 'narrating' });
  const topic = host.topics.create({ title: '还有待回答' });
  host.a2a.hold(true);
  const first = host.a2a.send({ topicId: topic.id, from: owner, content: '问题一', targets: [member.id] }).message;
  const second = host.a2a.send({ topicId: topic.id, from: owner, content: '问题二也请回答', targets: [member.id] }).message;
  host.a2a.hold(false);
  await narrate.ready;
  const tool = await memberTool(host, topic.id, member);
  const sent = await tool('post_message', { content: '问题一的答复。', replyTo: first.id });
  assert.equal(sent.isError, false, sent.text);
  narrate.finish();
  await until(() => host.a2a.live(topic.id).length === 0, 'the partly claimed turn to settle');

  const [turn] = host.a2a.turns(topic.id);
  const reply = host.messages.get(turn!.replyId)!;
  assert.equal(reply.content, NARRATION, 'the unanswered message still gets the client answer');
  assert.deepEqual(reply.read, [second.id]);
  const posted = host.messages.page(topic.id).find(({ content }) => content === '问题一的答复。')!;
  assert.deepEqual(posted.read, [first.id]);
});

test('a claimed turn that fails keeps the client narration', async (t) => {
  const host = await testHost();
  t.after(() => host.close());
  const narrate = narratingAdapter(host);
  t.after(() => narrate.finish());
  const member = host.members.save({ name: 'Pat', handle: 'pat', adapter: 'narrating' });
  const topic = host.topics.create({ title: '失败保留' });
  const input = host.say(topic.id, `${mention('pat')} 现在进展如何`).message;
  await narrate.ready;
  const tool = await memberTool(host, topic.id, member);
  assert.equal((await tool('post_message', { content: '中间回执。', replyTo: input.id })).isError, false);
  narrate.finish('failed');
  await until(() => host.a2a.live(topic.id).length === 0, 'the failed turn to settle');
  const [turn] = host.a2a.turns(topic.id);
  assert.equal(turn!.status, 'failed');
  assert.equal(host.messages.get(turn!.replyId)?.content, NARRATION);
});

test('countsAfter uses the covering topic-seq index and preserves visibility, deletion and empty-reply filtering', async (t) => {
  const host = await testHost();
  t.after(() => host.close());
  const ann = host.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const bob = host.members.save({ name: 'Bob', handle: 'bob', adapter: 'echo' });
  const first = host.topics.create({ title: 'One' });
  const second = host.topics.create({ title: 'Two' });
  const empty = host.topics.create({ title: 'Empty' });

  const m1 = host.messages.publish({ topicId: first.id, from: owner, content: 'owner self' });
  const m2 = host.messages.publish({ topicId: first.id, from: { kind: 'member', id: ann.id }, content: 'public before cursor' });
  host.messages.publish({ topicId: first.id, from: { kind: 'member', id: ann.id }, content: 'public after cursor' });
  host.messages.publish({ topicId: first.id, from: { kind: 'member', id: ann.id }, content: 'explicit all', visibility: 'all' });
  host.messages.publish({ topicId: first.id, from: { kind: 'member', id: ann.id }, content: 'ann only', visibility: [ann.id] });
  host.messages.publish({ topicId: first.id, from: { kind: 'member', id: ann.id }, content: 'owner scoped', visibility: ['owner', ann.id] });
  const gone = host.messages.publish({ topicId: first.id, from: { kind: 'member', id: ann.id }, content: 'deleted later' });
  host.messages.remove(gone.id, 'owner');
  host.messages.publish({ topicId: first.id, from: { kind: 'member', id: ann.id }, content: '' }); // silent empty message
  host.messages.openReply({ topicId: first.id, memberId: ann.id, turnId: 'turn_open_1' }); // unpositioned processing reply
  host.messages.publish({ topicId: first.id, from: owner, content: 'owner after cursor' });
  host.messages.publish({ topicId: second.id, from: { kind: 'member', id: bob.id }, content: 'bob in second' });
  host.messages.publish({ topicId: second.id, from: { kind: 'member', id: bob.id }, content: 'bob hidden', visibility: [bob.id] });

  const positions = new Map([[first.id, m2.seq!]]);
  assert.deepEqual(
    host.messages.countsAfter(positions, 'owner'),
    new Map([[first.id, 3], [second.id, 1]]),
  );
  assert.deepEqual(
    host.messages.countsAfter(positions, 'owner', new Set([first.id, empty.id])),
    new Map([[first.id, 3]]),
  );
  assert.deepEqual(
    host.messages.countsAfter(new Map([[first.id, m1.seq!]]), bob.id),
    new Map([[first.id, 4]]),
  );
  assert.equal(host.messages.countAfter(first.id, m2.seq!, 'owner'), 3);
  assert.equal(host.messages.countAfter(second.id, 0, bob.id), 0);

  const db = host.host.runtime.get('store').db;
  const visKey = `CASE WHEN substr(to_members, 1, 1) = '{' THEN to_members ELSE '' END`;
  const plan = db.prepare(`EXPLAIN QUERY PLAN
    SELECT COUNT(*) AS count FROM messages INDEXED BY messages_topic_seq
    WHERE topic_id = $topic AND seq > $seq AND deleted_at IS NULL
      AND NOT (from_kind = 'member' AND from_id = $reader)
      AND (content != '' OR parts != '[]' OR attachments != '[]') = 1
      AND ((${visKey}) = '' OR message_visible((${visKey}), $reader))`).all({ $topic: first.id, $seq: m2.seq!, $reader: 'owner' });
  assert.match(JSON.stringify(plan), /COVERING INDEX messages_topic_seq/);
});

test('floor queries stay on messages_topic_root_seq and receipts join by primary key without ANALYZE', async (t) => {
  const host = await testHost();
  t.after(() => host.close());
  const ann = host.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const topic = host.topics.create({ title: 'Plans' });
  const head = host.messages.publish({ topicId: topic.id, from: owner, content: 'floor head' });
  const reply = host.messages.publish({
    topicId: topic.id, from: { kind: 'member', id: ann.id }, replyTo: head.id, content: 'floor reply', read: [head.id],
  });
  const hiddenReply = host.messages.publish({
    topicId: topic.id, from: { kind: 'member', id: ann.id }, replyTo: head.id, content: 'shadow reply',
    visibility: [ann.id], read: [head.id],
  });

  const db = host.host.runtime.get('store').db;
  assert.deepEqual(db.prepare("SELECT name FROM sqlite_master WHERE name LIKE 'sqlite_stat%'").all(), []);
  const visKey = `CASE WHEN substr(to_members, 1, 1) = '{' THEN to_members ELSE '' END`;
  const visPred = `((${visKey}) = '' OR message_visible((${visKey}), ?))`;

  const olderPlan = JSON.stringify(db.prepare(`EXPLAIN QUERY PLAN
    SELECT * FROM messages INDEXED BY messages_topic_root_seq
    WHERE topic_id = ? AND deleted_at IS NULL AND ${visPred} AND root = ? AND seq IS NOT NULL AND seq < ?
    ORDER BY seq DESC LIMIT ?`).all(topic.id, 'owner', head.id, Number.MAX_SAFE_INTEGER, 20));
  assert.match(olderPlan, /INDEX messages_topic_root_seq \(topic_id=\? AND root=\?/);

  const floorsPlan = JSON.stringify(db.prepare(`EXPLAIN QUERY PLAN
    SELECT root AS floor_id, MAX(seq) AS last_seq, COUNT(*) AS count
    FROM messages INDEXED BY messages_topic_root_seq
    WHERE topic_id = ? AND deleted_at IS NULL AND ${visPred} AND seq IS NOT NULL
    GROUP BY root HAVING MAX(seq) < ? ORDER BY last_seq DESC LIMIT ?`).all(topic.id, 'owner', Number.MAX_SAFE_INTEGER, 50));
  assert.match(floorsPlan, /COVERING INDEX messages_topic_root_seq \(topic_id=\?\)/);

  const receiptsPlan = JSON.stringify(db.prepare(`EXPLAIN QUERY PLAN
    SELECT s.id AS source_id, r.member_id, r.reply_id, m.id AS visible_reply_id, m.status, m.turn_id,
      (m.content != '' OR m.parts != '[]' OR m.attachments != '[]') AS has_content
    FROM json_each(?) AS wanted
    JOIN messages s ON s.id = wanted.value AND s.topic_id = ? AND s.deleted_at IS NULL
      AND (substr(s.to_members, 1, 1) != '{' OR message_visible(s.to_members, ?))
    LEFT JOIN message_reads r ON r.topic_id = s.topic_id AND r.source_id = s.id
    LEFT JOIN messages m ON m.id = r.reply_id AND m.deleted_at IS NULL
      AND (substr(m.to_members, 1, 1) != '{' OR message_visible(m.to_members, ?))
    ORDER BY s.id, r.member_id, r.reply_seq DESC`).all(JSON.stringify([head.id]), topic.id, 'owner', 'owner'));
  assert.match(receiptsPlan, /sqlite_autoindex_messages_1 \(id=\?\)/);
  assert.doesNotMatch(receiptsPlan, /messages_topic_root_seq/);

  assert.deepEqual(host.messages.forMember('owner').receipts(topic.id, [head.id]),
    new Map([[head.id, { [ann.id]: { replyId: reply.id, state: 'answered' } }]]));
  assert.deepEqual(host.messages.forMember(ann.id).receipts(topic.id, [head.id]),
    new Map([[head.id, { [ann.id]: { replyId: hiddenReply.id, state: 'answered' } }]]));
  assert.deepEqual(host.messages.forMember('owner').page(topic.id, { view: 'floors' }).map((m) => m.id), [head.id, reply.id]);
});

test('legacy topic_seq and topic_root_seq indexes upgrade in place on startup without rebuilding from channel files', async (t) => {
  const host = await testHost();
  const ann = host.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const topic = host.topics.create({ title: 'Upgrade' });
  const head = host.messages.publish({ topicId: topic.id, from: owner, content: 'root' });
  const reply = host.messages.publish({
    topicId: topic.id, from: { kind: 'member', id: ann.id }, replyTo: head.id, content: 'reply', read: [head.id],
  });
  await host.close(true);

  const db = new DatabaseSync(join(host.home, 'hostlet.db'));
  db.exec(`
    DROP INDEX messages_topic_seq;
    DROP INDEX messages_topic_root_seq;
    CREATE INDEX messages_topic_seq ON messages (topic_id, seq);
    CREATE INDEX messages_topic_root_seq ON messages (topic_id, root, seq);
  `);
  db.close();

  const logFile = join(host.home, 'logs', 'host.log');
  const logBefore = readFileSync(logFile, 'utf8');
  const upgraded = await testHost(host.home);
  t.after(() => upgraded.close());
  const addedLog = readFileSync(logFile, 'utf8').slice(logBefore.length);
  assert.doesNotMatch(addedLog, /index rebuilt from the channel files/);

  const indexes = Object.fromEntries((upgraded.host.runtime.get('store').db
    .prepare("SELECT name, sql FROM sqlite_master WHERE type = 'index' AND name IN ('messages_topic_seq', 'messages_topic_root_seq')")
    .all() as { name: string; sql: string }[]).map((row) => [row.name, row.sql]));
  assert.match(indexes.messages_topic_seq!, /deleted_at, from_kind, from_id/);
  assert.match(indexes.messages_topic_root_seq!, /topic_id, root, seq, deleted_at/);
  assert.deepEqual(upgraded.messages.countsAfter(new Map([[topic.id, head.seq!]]), 'owner'), new Map([[topic.id, 1]]));
  assert.deepEqual(upgraded.messages.forMember('owner').page(topic.id, { view: 'floors' }).map((m) => m.id), [head.id, reply.id]);
  assert.deepEqual(upgraded.messages.forMember('owner').receipts(topic.id, [head.id]),
    new Map([[head.id, { [ann.id]: { replyId: reply.id, state: 'answered' } }]]));
});
