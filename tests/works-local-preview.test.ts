import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { IncomingMessage, request as httpRequest, ServerResponse } from 'node:http';
import type { OutgoingHttpHeaders } from 'node:http';
import { Socket } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { PassThrough } from 'node:stream';
import { topicResource } from 'hostlet/sdk';
import type { Work } from 'hostlet/sdk';
import {
  createLocalPreviewStore, normalizeLocalPath, sendEphemeralFile, trimIncompleteUtf8, verifyRegularLocalFile,
} from '../src/plugins/works/local-preview.ts';
import { testDirectory, testHost } from './helpers.ts';

function dispatchRequest(entry: { dispatch(raw: IncomingMessage, res: ServerResponse): Promise<void> }, method: string, url: string, body?: unknown) {
  return new Promise<{ status: number; headers: OutgoingHttpHeaders; body: Buffer }>(async (resolve, reject) => {
    const socket = new Socket();
    const raw = new IncomingMessage(socket);
    raw.method = method;
    raw.url = url;
    raw.headers = { host: 'remote.example' };
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
    if (payload) {
      raw.headers['content-type'] = 'application/json';
      raw.headers['content-length'] = String(payload.length);
    }
    const res = new ServerResponse(raw);
    const chunks: Buffer[] = [];
    const origWrite = res.write.bind(res);
    const origEnd = res.end.bind(res);
    res.write = ((chunk: any, ...rest: any[]) => {
      if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      return origWrite(chunk, ...rest);
    }) as typeof res.write;
    res.end = ((chunk?: any, ...rest: any[]) => {
      if (chunk && typeof chunk !== 'function') chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      const ret = origEnd(chunk, ...rest);
      resolve({ status: res.statusCode, headers: res.getHeaders(), body: Buffer.concat(chunks) });
      return ret;
    }) as typeof res.end;
    if (payload) raw.push(payload);
    raw.push(null);
    try {
      await entry.dispatch(raw, res);
    } catch (error) {
      reject(error);
    }
  });
}

test('local-preview helpers normalize paths, trim incomplete UTF-8, and enforce bounded LRU + TTL', () => {
  assert.equal(normalizeLocalPath('~/.ssh/config'), join(homedir(), '.ssh/config'));
  assert.throws(() => normalizeLocalPath('relative/file.txt'), /完整路径/);
  assert.throws(() => normalizeLocalPath('/tmp/bad\0file'), /有效的文件路径/);
  assert.throws(() => normalizeLocalPath(''), /有效的文件路径/);

  const chinese = Buffer.from('你好世界', 'utf8'); // 12 bytes (3 bytes each)
  assert.equal(trimIncompleteUtf8(chinese).toString('utf8'), '你好世界');
  assert.equal(trimIncompleteUtf8(chinese.subarray(0, 4)).toString('utf8'), '你');
  assert.equal(trimIncompleteUtf8(chinese.subarray(0, 5)).toString('utf8'), '你');
  assert.equal(trimIncompleteUtf8(chinese.subarray(0, 6)).toString('utf8'), '你好');
  const emoji = Buffer.from('A😀B', 'utf8'); // 1 + 4 + 1 bytes
  assert.equal(trimIncompleteUtf8(emoji.subarray(0, 3)).toString('utf8'), 'A');
  assert.equal(trimIncompleteUtf8(emoji.subarray(0, 5)).toString('utf8'), 'A😀');

  const dir = testDirectory('hostlet-local-store-');
  writeFileSync(join(dir, 'a.txt'), 'a');
  writeFileSync(join(dir, 'b.txt'), 'b');
  writeFileSync(join(dir, 'c.txt'), 'c');
  const r1 = realpathSync.native(join(dir, 'a.txt'));
  const r2 = realpathSync.native(join(dir, 'b.txt'));
  const r3 = realpathSync.native(join(dir, 'c.txt'));

  let clock = 1000;
  const store = createLocalPreviewStore({ maxEntries: 2, ttlMs: 5000, now: () => clock });
  const e1 = store.mint('top_a', r1);
  const e1Again = store.mint('top_a', r1);
  assert.equal(e1Again.token, e1.token, 'deduplicates same (topic, realPath)');

  const e2 = store.mint('top_a', r2);
  // Touch e1 so e2 becomes LRU.
  clock += 1000;
  assert.equal(store.resolve('top_a', e1.token).entry.path, r1);
  const e3 = store.mint('top_a', r3);
  assert.equal(store.size, 2);
  assert.throws(() => store.resolve('top_a', e2.token), /已失效或不存在/);
  assert.equal(store.resolve('top_a', e1.token).entry.path, r1);
  assert.equal(store.resolve('top_a', e3.token).entry.path, r3);
  assert.throws(() => store.resolve('top_b', e1.token), /已失效或不存在/);

  // Sliding TTL expiration.
  clock += 5001;
  assert.throws(() => store.resolve('top_a', e1.token), /已过期/);
});

test('sendEphemeralFile truncates large text cleanly with UTF-8 boundary and headers', async () => {
  const dir = testDirectory('hostlet-local-trunc-');
  const file = join(dir, 'big.txt');
  writeFileSync(file, '第一行内容\n第二行内容\n第三行内容\n', 'utf8');
  const { real, stat } = verifyRegularLocalFile(file);

  const chunks: Buffer[] = [];
  let status = 0;
  let headers: Record<string, string | number> = {};
  const fakeRes = Object.assign(new PassThrough(), {
    setHeader(name: string, value: string) { headers[name.toLowerCase()] = value; },
    writeHead(code: number, h: Record<string, string | number>) {
      status = code;
      for (const [k, v] of Object.entries(h)) headers[k.toLowerCase()] = v;
      return this;
    },
  });
  fakeRes.on('data', (chunk: Buffer) => chunks.push(chunk));
  sendEphemeralFile(fakeRes as unknown as ServerResponse, real, stat, { method: 'GET', headers: {} } as IncomingMessage, {
    previewText: true, textLimit: 10,
  });
  await new Promise<void>((resolve) => fakeRes.once('end', resolve));

  const text = Buffer.concat(chunks).toString('utf8');
  assert.equal(status, 200);
  assert.equal(text, '第一行');
  assert.ok(!text.includes('\uFFFD'));
  assert.equal(headers['x-hostlet-truncated'], 'true');
  assert.equal(headers['x-hostlet-total-bytes'], String(stat.size));
  assert.equal(headers['x-hostlet-preview-bytes'], '9');
  assert.equal(headers['cache-control'], 'private, no-store');
  assert.equal(headers['x-content-type-options'], 'nosniff');
  assert.match(String(headers['content-security-policy']), /sandbox/);
});

test('local-preview serves out-of-scope local files read-only for local console and paired PWA without leaking', async (t) => {
  const host = await testHost();
  t.after(() => host.close());

  const topic = host.topics.create({ title: 'Main' });
  const child = host.topics.create({ title: 'Child', parentId: topic.id });
  const other = host.topics.create({ title: 'Other' });
  const agent = host.members.save({ name: 'Agent', handle: 'agent1', adapter: 'echo' });

  const outsideDir = testDirectory('hostlet-outside-');
  const dotDir = join(outsideDir, '.private');
  mkdirSync(dotDir, { recursive: true });
  const secretFile = join(dotDir, 'b300_root_passwords.txt');
  writeFileSync(secretFile, 'host1: S3cr3t-Pass-01\nhost2: S3cr3t-Pass-02\n', 'utf8');
  const htmlFile = join(outsideDir, 'page.html');
  writeFileSync(htmlFile, '<!doctype html><script>alert(1)</script><p>hello</p>', 'utf8');

  const postPreview = (topicId: string, body: object, withOrigin = true) =>
    fetch(`${host.host.url}/api/topics/${topicId}/files/local-preview`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(withOrigin ? { origin: host.host.url } : {}),
      },
      body: JSON.stringify(body),
    });

  // 1. Cross-origin / missing Origin rejected (localPage: true). Use raw node:http because helpers.ts auto-injects Origin on fetch.
  const noOriginStatus = await new Promise<number>((resolve, reject) => {
    const payload = Buffer.from(JSON.stringify({ path: secretFile }));
    const req = httpRequest(`${host.host.url}/api/topics/${topic.id}/files/local-preview`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': String(payload.length) },
    }, (res) => { res.resume(); resolve(res.statusCode ?? 0); });
    req.on('error', reject);
    req.end(payload);
  });
  assert.equal(noOriginStatus, 403);
  const crossOrigin = await fetch(`${host.host.url}/api/topics/${topic.id}/files/local-preview`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'https://evil.example' },
    body: JSON.stringify({ path: secretFile }),
  });
  assert.equal(crossOrigin.status, 403);

  // 2. Agent member cannot call files.local_preview or files.local_preview_get.
  const entry = host.host.runtime.get('entry');
  await assert.rejects(entry.invoke('files.local_preview', { id: topic.id, path: secretFile }, { member: agent, topicId: topic.id }), /不给成员/);

  // 3. Original GET endpoints remain strictly scoped (404 for outside file).
  assert.equal((await fetch(`${host.host.url}/api/topics/${topic.id}/works/resource?` + new URLSearchParams({ path: secretFile }))).status, 404);

  // 4. Local same-origin owner console can mint ephemeral read-only preview for dotfiles too.
  const mintedRes = await postPreview(topic.id, { path: secretFile });
  assert.equal(mintedRes.status, 200);
  const view = await mintedRes.json() as {
    preview: string; ephemeral: boolean; readOnly: boolean; path: string; title: string;
    content: string; url: string; reveal: boolean; launch: boolean;
    capabilities: { editable: boolean; annotatable: boolean };
    open: { url: string; frame: boolean; renderer: string };
  };
  assert.equal(view.ephemeral, true);
  assert.equal(view.readOnly, true);
  assert.equal(view.path, realpathSync.native(secretFile));
  assert.equal(view.title, 'b300_root_passwords.txt');
  assert.equal(view.reveal, false);
  assert.equal(view.launch, false);
  assert.equal(view.capabilities.editable, false);
  assert.equal(view.capabilities.annotatable, false);
  assert.equal(view.open.renderer, 'text');
  assert.match(view.open.url, /^\/works\/view\.html\?/);

  // 5. Token metadata and content read cleanly with strict security headers & Range support.
  const metaRes = await fetch(`${host.host.url}/api/topics/${topic.id}/files/local-preview/${view.preview}`);
  assert.equal(metaRes.status, 200);
  assert.equal((await metaRes.json()).path, view.path);

  const contentRes = await fetch(`${host.host.url}${view.content}`);
  assert.equal(contentRes.status, 200);
  assert.equal(contentRes.headers.get('cache-control'), 'private, no-store');
  assert.equal(contentRes.headers.get('x-content-type-options'), 'nosniff');
  assert.match(contentRes.headers.get('content-security-policy') ?? '', /sandbox/);
  assert.equal(await contentRes.text(), 'host1: S3cr3t-Pass-01\nhost2: S3cr3t-Pass-02\n');

  const rangeRes = await fetch(`${host.host.url}${view.content}`, { headers: { range: 'bytes=0-4' } });
  assert.equal(rangeRes.status, 206);
  assert.equal(await rangeRes.text(), 'host1');

  const dlRes = await fetch(`${host.host.url}${view.content}?download=1`);
  assert.equal(dlRes.status, 200);
  assert.match(dlRes.headers.get('content-disposition') ?? '', /attachment/);

  // 6. Cross-topic token isolation.
  assert.equal((await fetch(`${host.host.url}/api/topics/${other.id}/files/local-preview/${view.preview}`)).status, 404);
  assert.equal((await fetch(`${host.host.url}/api/topics/${other.id}/files/local-preview/${view.preview}/content`)).status, 404);
  await assert.rejects(entry.invoke('files.local_preview_get', { id: topic.id, token: view.preview }, { member: agent, topicId: topic.id }), /不给成员/);

  // 7. Paired mobile PWA via entry.dispatch works identically.
  const pwaMint = await dispatchRequest(entry, 'POST', `/api/topics/${topic.id}/files/local-preview`, { path: secretFile });
  assert.equal(pwaMint.status, 200);
  const pwaView = JSON.parse(pwaMint.body.toString('utf8'));
  assert.equal(pwaView.preview, view.preview, 'reuses token for same topic and file');
  const pwaContent = await dispatchRequest(entry, 'GET', pwaView.content);
  assert.equal(pwaContent.status, 200);
  assert.equal(pwaContent.body.toString('utf8'), 'host1: S3cr3t-Pass-01\nhost2: S3cr3t-Pass-02\n');

  // 8. HTML external file serves text/plain by default and sandboxed text/html only with render=true.
  const htmlView = await (await postPreview(topic.id, { path: htmlFile })).json() as { content: string; url: string };
  const htmlSourceRes = await fetch(`${host.host.url}${htmlView.content}`);
  assert.equal(htmlSourceRes.status, 200);
  assert.match(htmlSourceRes.headers.get('content-type') ?? '', /^text\/plain/);
  const htmlRenderRes = await fetch(`${host.host.url}${htmlView.url}`);
  assert.equal(htmlRenderRes.status, 200);
  assert.match(htmlRenderRes.headers.get('content-type') ?? '', /^text\/html/);
  assert.match(htmlRenderRes.headers.get('content-security-policy') ?? '', /sandbox/);

  // 9. Zero persistence and zero leakage into topic works, shared pool, logs, or annotations.
  const ownWorks = await entry.invoke('works.list', { id: topic.id, scope: 'own' }) as Work[];
  const childShared = await entry.invoke('works.list', { id: child.id, scope: 'shared' }) as Work[];
  assert.equal(ownWorks.length, 0);
  assert.equal(childShared.length, 0);
  assert.equal(existsSync(join(topic.dir, 'works.json')), false);
  assert.equal(existsSync(join(topic.dir, 'works.jsonl')), false);

  // 10. Canonical files return their canonical ResourceView instead of minting an ephemeral token.
  const artifactFile = join(topic.dir, 'artifacts', 'spec.md');
  writeFileSync(artifactFile, '# Canonical');
  const canonicalRes = await postPreview(topic.id, { path: artifactFile });
  assert.equal(canonicalRes.status, 200);
  const canonicalView = await canonicalRes.json();
  assert.equal(canonicalView.resource, topicResource(topic.id, 'spec.md'));
  assert.equal(canonicalView.ephemeral, undefined);

  const registeredOutside = join(outsideDir, 'registered.txt');
  writeFileSync(registeredOutside, 'registered');
  const regWork = await entry.invoke('works.add', { id: topic.id, title: 'Registered', path: registeredOutside }) as Work;
  const regPreview = await (await postPreview(topic.id, { path: registeredOutside })).json();
  assert.equal(regPreview.resource, regWork.resource);
  assert.equal(regPreview.ephemeral, undefined);

  // 11. Rejects directories, missing files, non-regular files (FIFO / /dev/null), unreadable files, and symlink swaps.
  assert.equal((await postPreview(topic.id, { path: outsideDir })).status, 400);
  assert.equal((await postPreview(topic.id, { path: join(outsideDir, 'missing.txt') })).status, 404);
  if (process.platform !== 'win32') {
    assert.equal((await postPreview(topic.id, { path: '/dev/null' })).status, 400);
    const fifo = join(outsideDir, 'pipe.fifo');
    execFileSync('mkfifo', [fifo]);
    assert.equal((await postPreview(topic.id, { path: fifo })).status, 400);

    if (process.getuid?.() !== 0) {
      const noRead = join(outsideDir, 'locked.txt');
      writeFileSync(noRead, 'locked');
      chmodSync(noRead, 0o000);
      t.after(() => { try { chmodSync(noRead, 0o600); } catch {} });
      assert.equal((await postPreview(topic.id, { path: noRead })).status, 403);
    }
  }

  // Symlink swap TOCTOU defense after minting.
  const swapTarget = join(outsideDir, 'swap.txt');
  const decoy = join(outsideDir, 'decoy.txt');
  writeFileSync(swapTarget, 'original');
  writeFileSync(decoy, 'decoy');
  const swapView = await (await postPreview(topic.id, { path: swapTarget })).json() as { preview: string; content: string };
  unlinkSync(swapTarget);
  symlinkSync(decoy, swapTarget);
  assert.equal((await fetch(`${host.host.url}${swapView.content}`)).status, 404);

  // 12. Archived local topics still allow read-only preview of links in history.
  await entry.invoke('topics.archive', { id: other.id });
  const archivedRes = await postPreview(other.id, { path: secretFile });
  assert.equal(archivedRes.status, 200);

  // 13. Trashing a topic invalidates its ephemeral tokens immediately.
  await entry.invoke('topics.remove', { id: topic.id });
  assert.equal((await fetch(`${host.host.url}${view.content}`)).status, 400);
});

test('remote (elsewhere) topics reject local-preview and never expose it in remoteOps', async (t) => {
  const host = await testHost();
  t.after(() => host.close());
  const entry = host.host.runtime.get('entry');
  const remoteId = 'share:peer1/topic/top_remote1';
  host.topics.attach({ id: remoteId, title: 'Remote' });
  const resolver = entry.resolver('share', {
    allowed: () => ['works.list', 'works.resource', 'files.read'],
    invoke: async () => ({}),
    content: async () => ({ status: 404, headers: {}, body: (async function* () {})() }),
  });
  try {
    const remoteOps = entry.remoteOps(remoteId);
    assert.ok(remoteOps);
    assert.equal(remoteOps.ops.includes('files.local_preview'), false);
    assert.equal(remoteOps.ops.includes('files.local_preview_get'), false);

    const outsideDir = testDirectory('hostlet-remote-block-');
    const f = join(outsideDir, 'local.txt');
    writeFileSync(f, 'secret');
    const res = await fetch(`${host.host.url}/api/topics/${encodeURIComponent(remoteId)}/files/local-preview`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: host.host.url },
      body: JSON.stringify({ path: f }),
    });
    assert.equal(res.status, 403);
  } finally {
    resolver.dispose();
  }
});
