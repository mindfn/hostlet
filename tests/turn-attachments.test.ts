import assert from 'node:assert/strict';
import { existsSync, readFileSync, truncateSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { referenceAttachment, saveAttachment, turnAttachments } from '../src/core/attachments.ts';
import { testDirectory, testHost, until } from './helpers.ts';

const fixture = fileURLToPath(new URL('./fixtures/turn-attachments-client.ts', import.meta.url));
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==', 'base64');
const owner = { kind: 'member', id: 'owner' } as const;

function command(client: string, log: string, ...args: string[]) {
  return [process.execPath, fixture, client, log, ...args].map((arg) => '"' + arg + '"').join(' ');
}

function frames<T>(file: string): T[] {
  return existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line)) : [];
}

type Host = Awaited<ReturnType<typeof testHost>>;
type Prompt = { method: string; input: { type: string; text?: string; path?: string }[]; expectedTurnId?: string };
const saved = (host: Host, topicId: string, name: string) => host.messages.saveAttachment(topicId, name, png);
const completed = (host: Host, topicId: string, messageId: string) => until(
  () => host.a2a.turns(topicId).some((turn) => turn.status === 'completed' && turn.trace?.read.includes(messageId)),
  'the fixture turn to complete',
);

test('turn attachments use the current original, classify file headers, and skip unavailable originals', () => {
  const topic = testDirectory('turn-attachments-'), originals = testDirectory('turn-originals-');
  const original = join(originals, 'photo');
  const lost = join(originals, 'lost.png');
  writeFileSync(original, png);
  writeFileSync(lost, png);
  const linked = referenceAttachment(topic, original);
  const missing = referenceAttachment(topic, lost);
  unlinkSync(lost);
  const cap = 20 * 1024 * 1024;
  const limit = saveAttachment(topic, 'limit.png', png);
  const large = saveAttachment(topic, 'large.png', png);
  const plain = saveAttachment(topic, 'plain.txt', Buffer.from('hello'));
  truncateSync(join(topic, limit.path), cap);
  truncateSync(join(topic, large.path), cap + 1);

  assert.deepEqual(turnAttachments(topic, [linked.path, missing.path, limit.path, large.path, plain.path]), [
    { kind: 'image', path: original, name: 'photo', mimeType: 'image/png', size: png.length },
    { kind: 'image', path: join(topic, limit.path), name: 'limit.png', mimeType: 'image/png', size: cap },
    { kind: 'file', path: join(topic, large.path), name: 'large.png', mimeType: 'image/png', size: cap + 1 },
    { kind: 'file', path: join(topic, plain.path), name: 'plain.txt', mimeType: 'text/plain; charset=utf-8', size: 5 },
  ]);
});

test('Codex starts and steers with only the images from each delivered message batch', async (t) => {
  const host = await testHost();
  t.after(() => host.close());
  const topic = host.topics.create({ title: 'Codex images' });
  const file = join(topic.dir, 'codex-inputs.jsonl');
  const startGate = file + '.append';
  const append = host.instances.append.bind(host.instances);
  t.mock.method(host.instances, 'append', (...args: Parameters<typeof append>) => {
    const delivery = append(...args);
    // The fixture withholds the native turn ID until the adapter has received the append.
    writeFileSync(startGate, '');
    return delivery;
  });
  const member = host.members.save({ name: 'Image Codex', adapter: 'codex', options: { command: command('codex', file) } });
  const send = (content: string, paths: string[] = [], replyTo?: string, targets = [member.id]) =>
    host.a2a.send({ topicId: topic.id, from: owner, targets, content, attachments: paths, ...(replyTo ? { replyTo } : {}) }).message;
  const prompts = () => frames<Prompt>(file);
  const fileOnly = host.messages.saveAttachment(topic.id, 'note.txt', Buffer.from('text'));
  const baseline = send('Text-only wire input', [fileOnly.path]);
  await completed(host, topic.id, baseline.id);
  assert.equal(prompts()[0]!.input.length, 1);
  assert.equal(prompts()[0]!.input[0]!.type, 'text');

  const history = saved(host, topic.id, 'history.png');
  const current = saved(host, topic.id, 'current.png');
  const next = saved(host, topic.id, 'steered.png');
  const head = send('History with an image', [history.path], undefined, []);
  const hidden = saved(host, topic.id, 'private.png');
  host.a2a.send({
    topicId: topic.id, from: owner, targets: [], content: 'Owner-only attachment', replyTo: head.id,
    visibility: [owner.id], attachments: [hidden.path],
  });
  const first = send('Hold this turn for an append', [current.path], head.id);
  await until(() => host.a2a.live(topic.id)[0]?.dispatchedAt !== undefined && prompts().length === 2, 'Codex to start');
  const second = send('Current extra image', [next.path], first.id);
  await until(() => prompts().length === 3 && host.a2a.live(topic.id)[0]?.read.includes(second.id), 'Codex to accept the append');

  const [, start, steer] = prompts();
  assert.equal(start!.method, 'turn/start');
  assert.match(start!.input[0]!.text ?? '', /History with an image/, 'history remains available by its message anchor');
  assert.doesNotMatch(start!.input[0]!.text ?? '', /Owner-only attachment|private\.png/);
  assert.ok(start!.input[0]!.text?.includes(join(topic.dir, current.path)), 'prompt text retains the delivered attachment path');
  assert.deepEqual(start!.input.slice(1), [{ type: 'localImage', path: join(topic.dir, current.path) }]);
  assert.equal(steer!.method, 'turn/steer');
  assert.equal(steer!.expectedTurnId, 'attachment-fixture-codex-turn');
  assert.deepEqual(steer!.input.slice(1), [{ type: 'localImage', path: join(topic.dir, next.path) }]);

  const live = host.a2a.live(topic.id)[0]!;
  const savedInput = await fetch(`${host.host.url}/api/topics/${topic.id}/turns/${live.turnId}/input`);
  assert.equal(savedInput.status, 200);
  assert.deepEqual(await savedInput.json(), { inputText: start!.input[0]!.text + '\n\n— 追加 —\n' + steer!.input[0]!.text });
});

test('Claude keeps text input and sends base64 images in a resumed session', async (t) => {
  const host = await testHost();
  t.after(() => host.close());
  const topic = host.topics.create({ title: 'Claude images' });
  const file = join(topic.dir, 'claude-inputs.jsonl');
  const member = host.members.save({ name: 'Image Claude', adapter: 'claude', options: { command: command('claude', file) } });
  const send = (content: string, paths: string[] = []) =>
    host.a2a.send({ topicId: topic.id, from: owner, targets: [member.id], content, attachments: paths }).message;
  await completed(host, topic.id, send('Plain Claude input').id);
  const picture = saved(host, topic.id, 'claude.png');
  await completed(host, topic.id, send('Look at the image', [picture.path]).id);
  const [plain, native] = frames<{ args: string[]; input: string; resume?: string }>(file);
  assert.equal(plain?.args.includes('--input-format'), false);
  assert.match(plain!.input, /Plain Claude input/);
  assert.equal(native?.resume, 'attachment-fixture-session');
  assert.deepEqual(native!.args.slice(-2), ['--input-format', 'stream-json']);
  const userMessage = JSON.parse(native!.input);
  assert.equal(userMessage.type, 'user');
  assert.equal(userMessage.message.role, 'user');
  assert.equal(userMessage.message.content[0].type, 'text');
  assert.ok(userMessage.message.content[0].text.includes(join(topic.dir, picture.path)));
  assert.deepEqual(userMessage.message.content.slice(1), [
    { type: 'image', source: { type: 'base64', media_type: 'image/png', data: png.toString('base64') } },
  ]);
});

test('ACP prompts add base64 images only when the peer advertises image input', async (t) => {
  const host = await testHost();
  t.after(() => host.close());
  for (const supportsImages of [true, false]) {
    const topic = host.topics.create({ title: 'ACP images ' + supportsImages });
    const file = join(topic.dir, 'acp-inputs.jsonl');
    const member = host.members.save({
      name: 'Image ACP ' + supportsImages, adapter: 'acp-generic',
      options: { command: command('acp', file, ...(supportsImages ? ['--image'] : [])) },
    });
    const send = (content: string, paths: string[] = []) =>
      host.a2a.send({ topicId: topic.id, from: owner, targets: [member.id], content, attachments: paths }).message;
    await completed(host, topic.id, send('Plain ACP input').id);
    const picture = saved(host, topic.id, 'acp.png');
    await completed(host, topic.id, send('Look at the ACP image', [picture.path]).id);
    const [plain, image] = frames<Prompt>(file);
    assert.equal(plain?.input.length, 1);
    assert.equal(plain?.input[0]?.type, 'text');
    assert.ok(image!.input[0]!.text?.includes(join(topic.dir, picture.path)));
    assert.deepEqual(image!.input.slice(1), supportsImages ? [{ type: 'image', mimeType: 'image/png', data: png.toString('base64') }] : []);
  }
});
