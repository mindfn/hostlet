import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import type { PluginMember, PluginMemberSend } from '../src/core/members.ts';
import { writeExclusiveFile } from '../src/core/attachments.ts';
import type { Ctx } from '../src/runtime/runtime.ts';
import type { Message } from '../src/core/types.ts';
import { mention, testHost, until } from './helpers.ts';

const packagePath = fileURLToPath(new URL('./fixtures/plugin-members', import.meta.url));
const east = 'account-fixture:east';
const west = 'account-fixture:west';
const inputMember = 'account-fixture:input';
const notifier = 'account-fixture';
type Host = Awaited<ReturnType<typeof testHost>>;
const deliveries = '/api/fixture/accounts/deliveries';

async function api(host: Host, path: string, body?: object) {
  const response = await fetch(host.host.url + path, body && {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
}

async function install(host: Host) {
  const result = await api(host, '/api/plugins/install', { source: { kind: 'local-directory', path: packagePath } });
  assert.equal(result.status, 200, JSON.stringify(result.body));
}

async function delivered(host: Host, expected: number) {
  const file = host.host.home.path('data', notifier, 'deliveries.json');
  await until(() => existsSync(file) && JSON.parse(readFileSync(file, 'utf8')).length === expected, `${expected} plugin deliveries`);
  return (await api(host, deliveries)).body as { account: string; messageId: string }[];
}

async function sendFromAccount(host: Host, input: PluginMemberSend & { parse?: true }, account = 'input'): Promise<Message> {
  const result = await api(host, '/api/fixture/accounts/send', { account, ...input });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  return result.body.message;
}

test('a plugin sends parsed targets explicitly and its declaration controls unaddressed input', async (suite) => {
  const host = await testHost();
  suite.after(() => host.close());
  await install(host);
  const received = await api(host, '/api/members');
  assert.equal(received.status, 200);
  const members = received.body as { id: string; needsHandling?: unknown }[];
  const profiles = JSON.parse(readFileSync(host.host.home.path('plugin-members.json'), 'utf8')) as { id: string; identity: { needsHandling?: unknown } }[];
  assert.equal(members.find((profile) => profile.id === inputMember)?.needsHandling, true);
  assert.equal(profiles.find((profile) => profile.id === inputMember)?.identity.needsHandling, true);
  for (const id of [west, notifier]) {
    assert.ok(!Object.hasOwn(members.find((profile) => profile.id === id)!, 'needsHandling'));
    assert.ok(!Object.hasOwn(profiles.find((profile) => profile.id === id)!.identity, 'needsHandling'));
  }
  const ann = host.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const bob = host.members.save({ name: 'Bob', handle: 'bob', adapter: 'echo' });
  const room = host.topics.create({ title: 'IM conversation' });
  host.topics.update(room.id, { members: [inputMember, ann.id, bob.id] });
  host.config.set('settings', 'a2a.defaultMember', bob.id);
  const incoming = (content: string) => sendFromAccount(host, { topicId: room.id, content, parse: true });
  const sameText = { topicId: room.id, content: '@ann ordinary incoming words' };
  const silent = await sendFromAccount(host, sameText, 'west');
  assert.deepEqual(silent.to, []);
  assert.deepEqual((await sendFromAccount(host, sameText)).to, [bob.id], 'the host does not look for names in plugin content');

  const original = '@unknown Who is on duty?';
  const first = await incoming(original);
  assert.deepEqual([first.content, first.from, first.to], [original, { kind: 'member', id: inputMember }, [bob.id]]);
  await until(() => host.a2a.turns(room.id).some((turn) => turn.memberId === bob.id && turn.status === 'completed'), 'global default to answer');
  const next = await incoming('> @ANN, @ann please take this');
  assert.deepEqual(next.to, [ann.id]);
  await until(() => host.a2a.turns(room.id).some((turn) => turn.memberId === ann.id && turn.status === 'completed'), 'named member to answer');
  host.a2a.hold(true);
  assert.deepEqual((await incoming('@all take a look')).to, [ann.id, bob.id]);
  assert.deepEqual((await incoming('Continue; @bob is part of the sentence.')).to, [ann.id]);
  assert.deepEqual((await incoming('@incoming')).to, [ann.id], 'the receiving connector is never its own target');
  assert.deepEqual((await sendFromAccount(host, {
    topicId: room.id, content: 'Following my first message', replyTo: first.id,
  })).to, [bob.id]);

  const fresh = host.topics.create({ title: 'Fresh topic', defaultMember: ann.id });
  const sendFresh = () => sendFromAccount(host, { topicId: fresh.id, content: 'Hello' });
  assert.deepEqual((await sendFresh()).to, [ann.id]);
  host.topics.update(fresh.id, { defaultMember: inputMember });
  assert.deepEqual((await sendFresh()).to, [bob.id], 'the sending identity cannot override the global default');
  host.config.set('settings', 'a2a.defaultMember', '');
  host.topics.update(fresh.id, { members: [inputMember, bob.id], defaultMember: '' });
  assert.deepEqual((await sendFresh()).to, [bob.id], 'one eligible recipient in addition to the sender');
  host.topics.update(fresh.id, { members: [inputMember] });
  const empty = await sendFresh();
  assert.deepEqual(empty.to, []);
  assert.match(empty.note ?? '', /没有可投递的成员/);
  host.topics.update(fresh.id, { defaultMember: inputMember });
  assert.deepEqual((await sendFresh()).to, []);
});

test('a conversation reply uses the quoted author and stays in the scope of its delivery credential', async (suite) => {
  const host = await testHost();
  suite.after(() => host.close());
  await install(host);
  const agent = host.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const bob = host.members.save({ name: 'Bob', handle: 'bob', adapter: 'echo' });
  const topic = host.topics.create({ title: 'Returning a conversation' });
  const visibility = [inputMember, agent.id, east];
  const source = host.a2a.send({
    topicId: topic.id, from: { kind: 'member', id: agent.id }, content: 'Question', visibility, targets: [inputMember],
  }).message;
  await delivered(host, 1);
  const reply = (content: string) => api(host, '/api/fixture/accounts/reply', {
    account: 'input', messageId: source.id, content, targets: [],
  });
  const receipt = await reply('Here is my answer');
  assert.equal(receipt.status, 200, JSON.stringify(receipt.body));
  const saved = receipt.body as Message;
  assert.deepEqual([saved.from.id, saved.to, saved.thread, saved.replyTo, saved.visibility], [inputMember, [agent.id], source.id, source.id, visibility]);
  assert.equal((await reply('Retried callback')).body.id, saved.id);
  assert.equal(host.messages.forMember('owner').get(saved.id), undefined);

  const question = (content: string) => host.a2a.send({
    topicId: topic.id, from: { kind: 'member', id: agent.id }, content,
    visibility: [...visibility, bob.id], targets: [inputMember],
  }).message;
  const namedSource = question('Direct a follow-up');
  await delivered(host, 2);
  const named = await api(host, '/api/fixture/accounts/reply', {
    account: 'input', messageId: namedSource.id, content: 'Please finish', targets: [bob.id, west],
  });
  assert.equal(named.status, 200, JSON.stringify(named.body));
  assert.deepEqual([named.body.to, named.body.replyTo, named.body.visibility], [[bob.id], namedSource.id, [...visibility, bob.id]]);

  const noticeSource = question('Request a delivery status');
  await delivered(host, 3);
  const notice = await api(host, '/api/fixture/accounts/reply', {
    account: 'input', messageId: noticeSource.id, content: 'Delivery status',
  });
  assert.equal(notice.status, 200, JSON.stringify(notice.body));
  assert.deepEqual([notice.body.to, notice.body.replyTo], [[], noticeSource.id]);

  const noticeInThread = (scope: 'all' | string[]) => sendFromAccount(host, {
    topicId: topic.id, replyTo: source.id, content: 'Delivery update', targets: [agent.id, west], visibility: scope,
  }, 'east');
  const inThread = await noticeInThread('all');
  assert.deepEqual([inThread.thread, inThread.visibility, inThread.to], [source.id, visibility, [agent.id]]);
  assert.equal(host.messages.forMember(west).get(inThread.id), undefined);
  const narrowed = await noticeInThread([agent.id]);
  assert.deepEqual([narrowed.thread, narrowed.visibility, narrowed.to], [source.id, [agent.id], [agent.id]]);
});

test('an installed package receives scoped channel messages and can return one reply per delivery', async () => {
  const host = await testHost();
  await install(host);
  const identities = (await api(host, '/api/members')).body as { id: string; persona?: true; icon?: string; suggest?: false }[];
  for (const id of [east, west]) assert.equal(identities.find((member) => member.id === id)?.persona, true);
  assert.ok(!Object.hasOwn(identities.find((member) => member.id === notifier)!, 'persona'));
  assert.equal(identities.find((member) => member.id === west)?.suggest, false);
  assert.ok(!Object.hasOwn(identities.find((member) => member.id === east)!, 'suggest'));
  assert.deepEqual([notifier, east, west].map((id) => identities.find((member) => member.id === id)?.icon), ['bell', undefined, undefined]);
  const echo = host.members.save({ name: 'Echo', handle: 'echo', adapter: 'echo' });
  const topic = host.topics.create({ title: 'Working floor' });
  host.topics.update(topic.id, { members: [east, west, echo.id] });
  const head = host.a2a.send({ topicId: topic.id, from: { kind: 'member', id: 'owner' }, content: 'Floor', targets: [] }).message;
  const first = await api(host, `/api/topics/${topic.id}/messages`, {
    replyTo: head.id, content: `${mention('east')} ${mention('west')} ${mention('echo')} please respond [hold-east]`,
  });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.deepEqual(first.body.targets, [east, west, echo.id]);
  const source = first.body.message as Message;
  const rows = await delivered(host, 2);
  assert.deepEqual(rows.map(({ account, messageId }) => [account, messageId]), [['east', source.id], ['west', source.id]]);
  assert.ok(rows.every((row) => !Object.hasOwn(row, 'credential')));
  await until(() => host.a2a.turns(topic.id).some((turn) => turn.memberId === echo.id && turn.status === 'completed'), 'Echo reply during the external callback');
  assert.ok(host.a2a.turns(topic.id).every((turn) => turn.memberId === echo.id));
  assert.ok(host.instances.list().every((instance) => instance.memberId === echo.id));
  const pending = host.a2a.pending({ topicId: topic.id }).filter(({ memberId }) => [east, west].includes(memberId));
  assert.deepEqual(pending.map(({ memberId, messageId }) => [memberId, messageId]),
    [[east, source.id]], 'the other recipients do not wait for East to acknowledge');
  assert.equal((await api(host, '/api/fixture/accounts/ack', { messageId: source.id })).status, 200);
  await until(() => !host.a2a.pending({ memberId: east }).length, 'East delivery acknowledgment');

  const sendBack = (body: object) => api(host, '/api/fixture/accounts/reply', { account: 'east', messageId: source.id, content: 'East replied', ...body });
  assert.equal((await sendBack({ using: 'west' })).status, 403);
  const records = JSON.parse(readFileSync(host.host.home.path('data', notifier, 'deliveries.json'), 'utf8'));
  const credential = records.find((row: { account: string }) => row.account === 'east').credential as string;
  let other!: PluginMember;
  await host.host.runtime.load({ name: 'other-fixture', start(ctx) {
    const registration = { id: east, kind: 'person', adapter: 'echo', name: 'Other account', handle: 'other-account', receive() {} };
    other = ctx.get('members').register(ctx, registration);
  } });
  assert.deepEqual([other.id, host.members.get(other.id)?.kind, host.members.get(other.id)?.adapter], ['other-fixture', 'plugin', '']);
  assert.equal(host.members.canReceive(other.id), true);
  assert.equal(host.members.get(other.id)?.persona, undefined);
  assert.throws(() => other.reply({ credential, content: 'Wrong plugin' }), { status: 403 });
  assert.throws(() => host.a2a.replyToDelivery({ kind: 'member', id: east }, credential, 'Forged sender'), { status: 403 });
  assert.throws(() => host.members.register({ name: notifier } as Ctx, { name: 'Fake', handle: 'counterfeit' }), /由已启动的插件登记/);
  const forged = await api(host, `/api/topics/${topic.id}/messages`, { content: 'Bad sender', from: east });
  assert.equal(forged.status, 400);

  const result = await sendBack({ from: 'owner', topicId: 'another-topic', thread: 'another-floor',
    content: ' \x1b[31m@echo\x1b[0m\u2063 East replied\u202E ' });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.deepEqual([result.body.from, result.body.topicId, result.body.thread, result.body.replyTo, result.body.read],
    [{ kind: 'member', id: east }, topic.id, head.id, source.id, [source.id]]);
  assert.deepEqual([result.body.content, result.body.to], ['@echo East replied', []]);
  const repeated = await sendBack({ content: 'Duplicate callback' });
  assert.equal(repeated.body.id, result.body.id);
  assert.equal(repeated.body.content, '@echo East replied');
  assert.equal(host.messages.page(topic.id).filter((message) => message.from.id === east).length, 1);

  const scoped = host.a2a.send({
    topicId: topic.id, from: { kind: 'member', id: echo.id }, content: 'Private to east',
    targets: [east, west], visibility: [east, echo.id], replyTo: source.id,
  });
  assert.deepEqual(scoped.targets, [east]);
  await delivered(host, 3);
  const hidden = await sendBack({ messageId: scoped.message.id, content: 'Private answer' });
  assert.deepEqual([hidden.status, hidden.body.visibility, hidden.body.thread], [200, [east, echo.id], head.id]);
  assert.equal(host.messages.forMember('owner').get(hidden.body.id), undefined);
  host.topics.update(topic.id, { members: [east, echo.id] });
  assert.equal((await sendBack({ account: 'west', content: 'Removed from roster' })).status, 409);
  assert.equal((await api(host, `/api/topics/${topic.id}/messages`, { content: 'Unreceivable', targets: [notifier] })).status, 400);
  await host.close();
});

test('identity overrides and in-flight return credentials survive disable, re-enable and restart', async () => {
  const host = await testHost();
  await install(host);
  const topic = host.topics.create({ title: 'Resume delivery', defaultMember: west });
  const source = host.say(topic.id, 'A default delivery').message;
  assert.deepEqual(source.to, [west]);
  await delivered(host, 1);
  const defaults = host.members.get(west)!;
  assert.equal(defaults.avatarPath, undefined, 'the picture of the plugin is not one of the person speaking through it');
  const saved = await api(host, '/api/members', {
    id: west, name: 'West desk', handle: 'west-desk', avatarPng: null, color: { primary: '#ec936a' },
  });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.equal(saved.body.persona, true);
  assert.equal((await api(host, '/api/members', { id: notifier, name: 'Connector notices', persona: true })).status, 400);
  assert.equal((await api(host, '/api/members', { id: west, name: 'Conflict', handle: 'east' })).status, 400);
  const note = await api(host, '/api/fixture/accounts/notice', { topicId: topic.id, content: 'Status only', from: east });
  assert.deepEqual([note.body.from, note.body.threadable], [{ kind: 'member', id: notifier }, false]);
  const switchPlugin = (action: string) => api(host, '/api/plugins/' + notifier + '/switch', { action });
  assert.equal((await switchPlugin('disable')).status, 200);
  const status = (await api(host, '/api/members')).body.find((member: { id: string }) => member.id === west);
  assert.deepEqual([status.id, status.name, status.handle, status.kind, status.canReceive], [west, 'West desk', 'west-desk', 'plugin', false]);
  assert.equal(status.persona, true);
  assert.equal(status.avatarPath, undefined);
  assert.deepEqual(host.say(topic.id, `${mention('west-desk')} Offline`).targets, []);
  assert.equal((await switchPlugin('enable')).status, 200);
  assert.equal(host.members.canReceive(west), true);
  await host.close(true);

  const restarted = await testHost(host.home);
  assert.deepEqual(restarted.host.problems, []);
  const path = '/api/fixture/accounts/reply';
  const result = await api(restarted, path, { account: 'west', messageId: source.id, content: 'Answered after restarting' });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.deepEqual([result.body.from, result.body.thread, result.body.replyTo], [{ kind: 'member', id: west }, source.id, source.id]);
  assert.equal(restarted.members.get(west)?.handle, 'west-desk');
  assert.equal(restarted.members.get(west)?.persona, true);
  assert.equal(restarted.members.get(notifier)?.icon, 'bell');
  assert.ok(restarted.messages.forMember('owner').get(note.body.id));
  const removed = await fetch(restarted.host.url + '/api/messages/' + source.id, { method: 'DELETE' });
  assert.equal(removed.status, 200);
  assert.equal((await api(restarted, path, { account: 'west', messageId: source.id, content: 'Source deleted' })).status, 403);
  await restarted.close();
});

test('plugin member send and reply persist binary attachments atomically and serve them', async (suite) => {
  const host = await testHost();
  suite.after(() => host.close());
  await install(host);
  const ann = host.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const topic = host.topics.create({ title: 'Binary attachments', defaultMember: ann.id });
  const listFiles = () => {
    const dir = join(topic.dir, 'attachments');
    return existsSync(dir) ? readdirSync(dir).sort() : [];
  };
  const png = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
  const pdf = Buffer.from('%PDF-1.7 sample');

  const sent = await api(host, '/api/fixture/accounts/send', {
    account: 'input', topicId: topic.id, content: '', targets: [],
    attachments: [
      { name: '../../photo.png', base64: png.toString('base64') },
      { name: 'report.pdf', base64: pdf.toString('base64') },
    ],
  });
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  const msg = sent.body.message as Message;
  assert.deepEqual(msg.attachments, ['attachments/photo.png', 'attachments/report.pdf']);
  assert.deepEqual(msg.to, [ann.id]);
  assert.deepEqual(listFiles(), ['photo.png', 'report.pdf']);
  const downloaded = await fetch(`${host.host.url}/api/topics/${topic.id}/attachments/photo.png`);
  assert.equal(downloaded.status, 200);
  assert.deepEqual(Buffer.from(await downloaded.arrayBuffer()), png);
  await until(() => host.a2a.turns(topic.id).some((turn) => turn.memberId === ann.id && turn.status === 'completed'), 'Ann receives attachment paths');
  const annTurn = host.a2a.turns(topic.id).find((turn) => turn.memberId === ann.id)!;
  assert.ok(host.turnInput(annTurn).includes(join(topic.dir, 'attachments/photo.png')));
  assert.ok(host.turnInput(annTurn).includes(join(topic.dir, 'attachments/report.pdf')));

  // String attachment paths and invalid items are rejected without touching disk.
  const badString = await api(host, '/api/fixture/accounts/send', {
    account: 'input', topicId: topic.id, content: 'forged', attachments: ['attachments/photo.png'],
  });
  assert.equal(badString.status, 400);
  const badShape = await api(host, '/api/fixture/accounts/send', {
    account: 'input', topicId: topic.id, content: 'bad', attachments: [{ name: 'x.txt', data: 'not-bytes' }],
  });
  assert.equal(badShape.status, 400);
  assert.deepEqual(listFiles(), ['photo.png', 'report.pdf']);

  // Reply with binary attachment only (empty content), numbering filename collisions, and idempotent retry.
  const source = host.a2a.send({
    topicId: topic.id, from: { kind: 'member', id: ann.id }, content: 'Send me the screenshot',
    targets: [inputMember], visibility: [inputMember, ann.id],
  }).message;
  await delivered(host, 1);

  const emptyReply = await api(host, '/api/fixture/accounts/reply', {
    account: 'input', messageId: source.id, content: '   ', targets: [], attachments: [],
  });
  assert.equal(emptyReply.status, 400);
  assert.deepEqual(listFiles(), ['photo.png', 'report.pdf']);

  const wrongAccount = await api(host, '/api/fixture/accounts/reply', {
    account: 'input', using: 'west', messageId: source.id, content: '',
    attachments: [{ name: 'orphan.png', base64: png.toString('base64') }],
  });
  assert.equal(wrongAccount.status, 403);
  assert.deepEqual(listFiles(), ['photo.png', 'report.pdf'], 'rejected reply writes no orphan files');

  const replied = await api(host, '/api/fixture/accounts/reply', {
    account: 'input', messageId: source.id, content: '', targets: [],
    attachments: [{ name: 'photo.png', base64: png.toString('base64') }],
  });
  assert.equal(replied.status, 200, JSON.stringify(replied.body));
  const replyMsg = replied.body as Message;
  assert.deepEqual([replyMsg.content, replyMsg.attachments, replyMsg.thread, replyMsg.replyTo, replyMsg.to, replyMsg.visibility],
    ['', ['attachments/photo (2).png'], source.id, source.id, [ann.id], [inputMember, ann.id]]);
  assert.deepEqual(listFiles(), ['photo (2).png', 'photo.png', 'report.pdf']);

  // Duplicate reply is idempotent and must not save another copy of the file.
  const duplicate = await api(host, '/api/fixture/accounts/reply', {
    account: 'input', messageId: source.id, content: '', targets: [],
    attachments: [{ name: 'photo.png', base64: png.toString('base64') }],
  });
  assert.equal(duplicate.status, 200);
  assert.equal(duplicate.body.id, replyMsg.id);
  assert.deepEqual(duplicate.body.attachments, ['attachments/photo (2).png']);
  assert.deepEqual(listFiles(), ['photo (2).png', 'photo.png', 'report.pdf']);

  // Archived topic rejects both send and upload without writing files.
  host.topics.archive(topic.id);
  const archivedSend = await api(host, '/api/fixture/accounts/send', {
    account: 'input', topicId: topic.id, content: '',
    attachments: [{ name: 'late.png', base64: png.toString('base64') }],
  });
  assert.equal(archivedSend.status, 409);
  assert.deepEqual(listFiles(), ['photo (2).png', 'photo.png', 'report.pdf']);
});

test('attachment writes enforce topic directory boundaries and clean up on write or publish failure', async (suite) => {
  const scratch = mkdtempSync(join(tmpdir(), 'hostlet-att-write-'));
  suite.after(() => rmSync(scratch, { recursive: true, force: true }));

  // 1. Mid-write failure removes the partial file cleanly.
  const partialDir = join(scratch, 'partial');
  mkdirSync(partialDir, { recursive: true });
  let calls = 0;
  assert.throws(() => writeExclusiveFile(partialDir, 'broken.bin', Buffer.from('0123456789'), (fd, buf, offset) => {
    calls++;
    if (calls === 1) return writeSync(fd, buf, offset, 4);
    throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
  }), /disk full/);
  assert.deepEqual(readdirSync(partialDir), [], 'partial file is removed when write fails');

  // 2. Dangling symlink at target name is never followed (O_EXCL skips to next numbered name).
  const outsideTarget = join(scratch, 'outside-target.bin');
  symlinkSync(outsideTarget, join(partialDir, 'trap.bin'));
  const savedName = writeExclusiveFile(partialDir, 'trap.bin', Buffer.from('safe'));
  assert.equal(savedName, 'trap (2).bin');
  assert.equal(existsSync(outsideTarget), false, 'dangling symlink target is untouched');

  const host = await testHost();
  suite.after(() => host.close());
  await install(host);
  const png = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
  const pdf = Buffer.from('%PDF-1.7 rollback-check');

  // 3. Symlinked topic attachments/ directory is rejected before writing anything outside the topic.
  const symlinkTopic = host.topics.create({ title: 'Symlink attachments' });
  const outsideDir = join(scratch, 'outside-dir');
  mkdirSync(outsideDir, { recursive: true });
  symlinkSync(outsideDir, join(symlinkTopic.dir, 'attachments'));
  const rejectedSymlink = await api(host, '/api/fixture/accounts/send', {
    account: 'input', topicId: symlinkTopic.id, content: '',
    attachments: [{ name: 'escape.png', base64: png.toString('base64') }],
  });
  assert.equal(rejectedSymlink.status, 400);
  assert.deepEqual(readdirSync(outsideDir), []);

  // 4. Mid-batch write failure rolls back earlier attachments written in the same send.
  const writeFailTopic = host.topics.create({ title: 'Write failure rollback' });
  const originalSave = host.messages.saveAttachment;
  let savedCount = 0;
  host.messages.saveAttachment = (topicId, name, data) => {
    savedCount++;
    if (savedCount === 2) throw new Error('simulated second attachment write failure');
    return originalSave(topicId, name, data);
  };
  try {
    const failedWrite = await api(host, '/api/fixture/accounts/send', {
      account: 'input', topicId: writeFailTopic.id, content: '',
      attachments: [
        { name: 'first.png', base64: png.toString('base64') },
        { name: 'second.pdf', base64: pdf.toString('base64') },
      ],
    });
    assert.equal(failedWrite.status, 500);
    assert.deepEqual(readdirSync(join(writeFailTopic.dir, 'attachments')), [], 'first attachment is rolled back');
  } finally {
    host.messages.saveAttachment = originalSave;
  }

  // 5. Publish failure (channel.jsonl cannot be appended) rolls back every attachment written in the send.
  const publishFailTopic = host.topics.create({ title: 'Publish failure rollback' });
  mkdirSync(join(publishFailTopic.dir, 'channel.jsonl'));
  const failedPublish = await api(host, '/api/fixture/accounts/send', {
    account: 'input', topicId: publishFailTopic.id, content: '',
    attachments: [
      { name: 'a.png', base64: png.toString('base64') },
      { name: 'b.pdf', base64: pdf.toString('base64') },
    ],
  });
  assert.equal(failedPublish.status, 500);
  assert.deepEqual(readdirSync(join(publishFailTopic.dir, 'attachments')), [], 'attachments are rolled back on publish failure');
});

/** A plugin that registers one member, Bo, when told to. */
function guestbook() {
  const got: string[] = [];
  let ctx!: Ctx;
  const register = (topics?: string[], receive = (text: string): void | Promise<void> => { got.push(text); }) => ctx.get('members').register(ctx, {
    namespace: 'bo', name: 'Bo', handle: 'bo', receive: ({ message }) => receive(message.content), ...(topics && { topics }),
  });
  return { got, register, context: () => ctx, plugin: { name: 'guests', start(started: Ctx) { ctx = started; } } };
}
const byOwner = { kind: 'member', id: 'owner' } as const;

test('a plugin member registered for some topics is written to in those alone', async (suite) => {
  const { got, register, context, plugin } = guestbook();
  const host = await testHost(undefined, [plugin]);
  suite.after(() => host.close());
  const shown = host.topics.create({ title: 'Shown' });
  const below = host.topics.create({ title: 'Below', parentId: shown.id });
  const ann = host.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const kept = host.topics.create({ title: 'Only Ann' });
  host.topics.update(kept.id, { members: [ann.id] });

  const named = [shown.id, shown.id];
  const guest = register(named);
  named.push(below.id);
  assert.deepEqual(host.members.get(guest.id)!.topics, [shown.id], 'kept as it was given, each topic once');
  const listed = await api(host, '/api/members');
  assert.deepEqual((listed.body as { id: string; topics?: string[] }[]).filter((one) => one.topics).map(({ id, topics }) => [id, topics]), [[guest.id, [shown.id]]]);
  const works = () => [shown.id, below.id, kept.id].map((topicId) => host.a2a.worksIn(topicId, guest.id));
  assert.deepEqual(works(), [true, false, false], 'a topic below one of them is another topic');
  assert.throws(() => host.a2a.checkTargets(below.id, [guest.id]), /不在这个主题的成员里/);
  assert.throws(() => host.a2a.checkNewTopicSend({ from: byOwner, content: 'hello', targets: [guest.id], requireRecipient: true }), /没有可见且能接收此消息的成员/);

  // Named in a line elsewhere, it is told apart from plain text: nobody else is handed the message instead.
  const outside = host.a2a.send({ topicId: below.id, from: byOwner, content: `${mention('bo')} hello` });
  assert.deepEqual(outside.targets, []);
  assert.match(outside.message.note!, /Bo/);
  host.a2a.send({ topicId: shown.id, from: byOwner, content: `${mention('bo')} inside` });
  await until(() => got.length === 1, 'the guest to be told');
  assert.deepEqual(got, ['@bo inside']);

  // What a topic says of who works in it is about this host's own members, not about who was let in from elsewhere.
  guest.update({ topics: [kept.id] });
  assert.deepEqual(works(), [false, false, true]);
  const stored = () => (JSON.parse(readFileSync(host.host.home.path('plugin-members.json'), 'utf8')) as { id: string; identity: { topics?: string[] } }[])
    .find(({ id }) => id === guest.id)!.identity.topics;
  assert.deepEqual(stored(), [kept.id]);
  const changed: string[] = [];
  context().on('members.changed', ({ id }) => { changed.push(id); });
  guest.update({ topics: [kept.id] });
  assert.deepEqual(changed, [], 'the same topics are no change');

  guest.update({ topics: [] });
  assert.deepEqual(works(), [false, false, false]);
  assert.throws(() => host.members.requireId('@nobody'), (error: Error) => !error.message.includes('@bo'));
  guest.update({ topics: null });
  assert.equal(stored(), undefined);
  assert.deepEqual(works(), [true, true, false], 'without topics of its own it goes by the list of each');
  assert.throws(() => host.members.requireId('@nobody'), (error: Error) => error.message.includes('@bo'));

  await host.host.runtime.reload('guests');
  assert.throws(() => guest.update({ topics: [] }), /已经失效/);
});

test('a plugin member given other topics gets each message once, also one it is still taking in', async (suite) => {
  const { got, register, plugin } = guestbook();
  const host = await testHost(undefined, [plugin]);
  suite.after(() => host.close());
  const first = host.topics.create({ title: 'First' }), second = host.topics.create({ title: 'Second' });
  const taking: (() => void)[] = [];
  const guest = register([first.id], (text) => { got.push(text); return new Promise((resolve) => taking.push(resolve)); });
  const say = (topicId: string, text: string) => host.a2a.send({ topicId, from: byOwner, content: `${mention('bo')} ${text}` });
  const unread = () => [first, second].map(({ id }) => host.a2a.unreadCount(id, guest.id));

  say(first.id, 'one');
  await until(() => got.length === 1, 'the first message to be handed over');
  guest.update({ topics: [first.id, second.id] });
  say(second.id, 'two');
  await until(() => got.length === 2, 'the message in the topic it was given');
  guest.update({ topics: [second.id] });
  taking.forEach((done) => done());
  await until(() => unread().every((count) => count === 0), 'both to be marked as delivered');
  assert.deepEqual(got, ['@bo one', '@bo two']);

  // One sent to it just before it lost the topic waits there, and arrives when it has the topic again.
  say(second.id, 'three');
  guest.update({ topics: [first.id] });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual([got.length, unread()], [2, [0, 1]]);
  guest.update({ topics: [second.id] });
  await until(() => got.length === 3, 'the message kept for it');
  assert.equal(got[2], '@bo three');
});

test('a plugin member registered for some topics is never the default of all', async (suite) => {
  const { register, plugin } = guestbook();
  const host = await testHost(undefined, [plugin]);
  suite.after(() => host.close());
  const ann = host.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const only = host.topics.create({ title: 'With Bo' });
  const guest = register([only.id]);
  host.topics.update(only.id, { defaultMember: guest.id });
  const byDefault = () => host.config.get('settings', 'a2a.defaultMember');
  host.config.set('settings', 'a2a.defaultMember', ann.id);
  host.members.save({ id: ann.id, enabled: false });
  assert.equal(byDefault(), '', 'not even when nobody else is left');
  const sent = host.a2a.send({ topicId: only.id, from: byOwner, content: 'to whoever is here' });
  assert.deepEqual(sent.targets, [guest.id], 'in a topic it was registered for it can be the default');

  // One that was the default of all while it was in every topic makes way once it is not.
  host.members.save({ id: ann.id, enabled: true });
  guest.update({ topics: null });
  host.config.set('settings', 'a2a.defaultMember', guest.id);
  guest.update({ topics: null });
  assert.equal(byDefault(), guest.id);
  guest.update({ topics: [only.id] });
  assert.equal(byDefault(), ann.id);
  const notice = host.host.runtime.get('notices').list().find((one) => one.key === 'a2a:default-member');
  assert.match(notice?.text ?? '', /「Bo」现在只在部分主题里。已切换为「Ann」/);
});

test('a plugin member answers in a floor, or cites a message on the main line', async (suite) => {
  let bo!: PluginMember;
  const host = await testHost(undefined, [{ name: 'guests', start(ctx) { bo = ctx.get('members').register(ctx, { namespace: 'bo', name: 'Bo', handle: 'bo' }); } }]);
  suite.after(() => host.close());
  const topic = host.topics.create({ title: 'Shown' });
  const asked = host.a2a.send({ topicId: topic.id, from: { kind: 'member', id: 'owner' }, content: 'asked', targets: [] }).message;
  const answer = bo.send({ topicId: topic.id, content: 'answer', targets: [], replyTo: asked.id }).message;
  assert.deepEqual([answer.thread, answer.replyTo], [asked.id, asked.id]);
  const cited = bo.send({ topicId: topic.id, content: 'cited', targets: [], replyTo: asked.id, quote: true }).message;
  assert.deepEqual([cited.thread, cited.replyTo], [null, null]);
  assert.ok(cited.parts.some((part) => part.type === 'reference' && part.address.endsWith(`/${asked.id}`)));
});

test('a plugin follows somebody\'s new name, @ name and look, and what the owner set for them stays', async (suite) => {
  let ctx!: Ctx;
  const host = await testHost(undefined, [{ name: 'guests', start(started: Ctx) { ctx = started; } }]);
  suite.after(() => host.close());
  const guest = ctx.get('members').register(ctx, { namespace: 'bo', name: 'Bo', handle: 'bo', persona: true, color: { primary: '#112233' }, avatarPath: '/avatars/echo.svg', topics: ['top_a'], receive: () => {} });
  const changed: string[] = [];
  ctx.on('members.changed', ({ id }) => { changed.push(id); });
  const seen = () => { const { name, handle, color, avatarPath, topics, persona } = host.members.get(guest.id)!; return { name, handle, color, avatarPath, topics, persona }; };
  const before = seen();

  guest.update({ name: ' Bob ', handle: '@Bob' });
  assert.deepEqual(seen(), { ...before, name: 'Bob', handle: 'bob' });
  guest.update({ color: null, avatarPath: null, topics: null });
  assert.deepEqual(seen(), { name: 'Bob', handle: 'bob', color: undefined, avatarPath: undefined, topics: undefined, persona: true });
  guest.update({ avatarPath: '/avatars/kimi.svg' });
  assert.equal(changed.length, 3);
  guest.update({ name: 'Bob', avatarPath: '/avatars/kimi.svg' });
  guest.update({});
  assert.equal(changed.length, 3, 'nothing new is no change');

  const ann = host.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  for (const wrong of [{ handle: 'ann' }, { handle: ' @ ' }, { name: ' ' }, { avatarPath: 'https://elsewhere/x.png' }, { color: { primary: 'red' } }]) {
    assert.throws(() => guest.update({ topics: [], ...wrong }), JSON.stringify(wrong));
  }
  assert.equal(seen().topics, undefined, 'what is refused changes nothing at all');

  // Under an @ name the owner gave it, the one the plugin asks for neither counts nor clashes.
  host.members.save({ id: guest.id, handle: 'neighbour', name: 'Neighbour' });
  guest.update({ handle: 'ann', name: 'Robert' });
  assert.deepEqual([seen().handle, seen().name, host.members.get(ann.id)!.handle], ['neighbour', 'Neighbour', 'ann']);
});

test('the picture uploaded for somebody can be read by whoever they are, and its address serves no other', async (suite) => {
  const host = await testHost();
  suite.after(() => host.close());
  const png = readFileSync(new URL('../console/icon-192.png', import.meta.url)).toString('base64');
  const ann = host.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo', avatarPng: png });
  const plain = host.members.save({ name: 'Plain', handle: 'plain', adapter: 'echo', avatarPath: '/avatars/echo.svg' });
  assert.equal(host.members.picture('owner'), undefined);
  host.members.setOwner({ avatarPng: png });
  for (const id of ['owner', ann.id]) {
    const { file, bytes } = host.members.picture(id)!, path = (host.members.get(id) as { avatarPath?: string }).avatarPath!;
    assert.equal(bytes.toString('base64'), png);
    assert.ok(path.endsWith(`/${file}`));
    const served = await fetch(host.host.url + path);
    assert.equal(Buffer.from(await served.arrayBuffer()).toString('base64'), png);
    assert.equal((await fetch(host.host.url + path.replace(file, `${'0'.repeat(64)}.png`))).status, 404);
  }
  assert.equal(host.members.picture(plain.id), undefined);
  assert.equal(host.members.picture('mem_nobody'), undefined);
});

test('agents are told who speaks from outside, also while the plugin is off, and never of the owner\'s own accounts', async (suite) => {
  const people = { name: 'chat', icon: 'globe', start(ctx: Ctx) {
    const members = ctx.get('members');
    members.register(ctx, { namespace: 'mine', name: 'My phone', handle: 'my-phone', ownerAlias: true, receive: () => {} });
    members.register(ctx, { namespace: 'contact', name: 'Bo', handle: 'bo', receive: () => {} });
    members.register(ctx, { namespace: 'person', name: 'Cy', handle: 'cy', persona: true });
    members.register(ctx, { namespace: 'marked', name: 'Di（外部）', handle: 'di', persona: true });
    members.register(ctx, { namespace: 'notifier', name: 'Bell', handle: 'bell' });
  } };
  const host = await testHost(undefined, [people]);
  const ann = host.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const told = (from: typeof host) => ['mine', 'contact', 'person', 'marked', 'notifier'].map((one) => from.members.toldName(`chat:${one}`));
  const expected = ['My phone', 'Bo（外部）', 'Cy（外部）', 'Di（外部）', 'Bell'];
  assert.deepEqual(told(host), expected);
  assert.deepEqual([host.members.toldName('chat:person', 'en'), host.members.toldName(ann.id), host.members.toldName('owner'), host.members.toldName('mem_none')],
    ['Cy (external)', 'Ann', host.members.owner().name, undefined]);
  // A picture of the plugin's is not one of theirs.
  assert.deepEqual(['person', 'contact'].map((one) => host.members.get(`chat:${one}`)!.icon), [undefined, 'globe']);
  const icon = fileURLToPath(new URL('../console/avatars/echo.svg', import.meta.url));
  await host.host.runtime.load({ name: 'drawn', icon, start(ctx: Ctx) {
    const members = ctx.get('members');
    members.register(ctx, { name: 'Drawn', handle: 'drawn' });
    const person = members.register(ctx, { namespace: 'person', name: 'Ed', handle: 'ed', persona: true, avatarPath: '/avatars/kimi.svg' });
    const notifier = members.register(ctx, { namespace: 'bell', name: 'Bell 2', handle: 'bell-2', avatarPath: '/avatars/kimi.svg' });
    for (const one of [person, notifier]) one.update({ avatarPath: null });
  } });
  const drawn = host.members.get('drawn')!.avatarPath!;
  assert.match(drawn, /^\/member-icons\//);
  assert.equal((await fetch(host.host.url + drawn)).headers.get('content-type'), 'image/svg+xml');
  assert.deepEqual(['drawn:person', 'drawn:bell'].map((one) => host.members.get(one)!.avatarPath), [undefined, drawn], 'without one of its own, as if it had never had any');

  await host.close(true);
  const again = await testHost(host.home);
  suite.after(() => again.close());
  assert.deepEqual(told(again), expected, 'the plugin is not there any more');
});

test('a change of the owner\'s name or picture alone is told', async (suite) => {
  let ctx!: Ctx;
  const host = await testHost(undefined, [{ name: 'watch', start(started: Ctx) { ctx = started; } }]);
  suite.after(() => host.close());
  const changed: string[] = [];
  ctx.on('members.changed', ({ id }) => { changed.push(id); });
  host.members.setOwner({ name: 'Zed' });
  host.members.setOwner({ avatarPng: readFileSync(new URL('../console/icon-192.png', import.meta.url)).toString('base64') });
  host.members.setOwner({ name: 'Zed' });
  assert.deepEqual(changed, ['owner', 'owner']);
});

test('an account that is no longer the owner\'s is told as an outsider once it is registered without that', async (suite) => {
  let mine = true;
  const chat = { name: 'chat', start(ctx: Ctx) {
    ctx.get('members').register(ctx, { namespace: 'phone', name: 'Phone', handle: 'phone', receive: () => {}, ...(mine ? { ownerAlias: true } : {}) });
  } };
  const host = await testHost(undefined, [chat]);
  suite.after(() => host.close());
  assert.equal(host.members.toldName('chat:phone'), 'Phone');
  mine = false;
  await host.host.runtime.reload('chat');
  assert.equal(host.members.toldName('chat:phone'), 'Phone（外部）', 'what was kept from before does not make it the owner\'s');
  assert.deepEqual(host.members.ownerAliases(), []);
});
