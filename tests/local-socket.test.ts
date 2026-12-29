import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer, request } from 'node:http';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import type { McpServer } from '../src/core/types.ts';
import { runSessionMcp, testDirectory, testHost } from './helpers.ts';

const BRIDGE = fileURLToPath(new URL('../bin/hostlet-mcp.js', import.meta.url));

// One short path: a Unix socket path has to stay under ~100 bytes.
const socketIn = (dir: string) => join(dir, 'h.sock');

function overSocket(socketPath: string, method: string, path: string, headers: Record<string, string> = {}, body?: string) {
  return new Promise<{ status: number; text: string }>((resolve, reject) => {
    const req = request({ socketPath, method, path, headers: { host: 'app', ...headers, ...(body ? { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body)) } : {}) } }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

test('a host on a local socket opens no TCP port, answers only as `app`, and gives members a stdio bridge', { skip: process.platform === 'win32' }, async (suite) => {
  const dir = testDirectory('sock-');
  const socket = socketIn(dir);
  const previous = process.env.HOSTLET_LISTEN;
  process.env.HOSTLET_LISTEN = socket;
  suite.after(() => { if (previous === undefined) delete process.env.HOSTLET_LISTEN; else process.env.HOSTLET_LISTEN = previous; });

  const t = await testHost();
  suite.after(() => t.close().catch(() => {}));
  const entry = t.host.runtime.get('entry');
  assert.equal(entry.url, 'hostlet://app');
  assert.equal(entry.socket, socket);
  assert.equal(statSync(socket).isSocket(), true);
  assert.equal(statSync(socket).mode & 0o777, 0o600);

  // Pages and reads: only under the host's own name.
  assert.equal((await overSocket(socket, 'GET', '/')).status, 200);
  assert.equal((await overSocket(socket, 'GET', '/', { host: 'localhost' })).status, 403);
  // Changes: only from the shell's own origin.
  const change = JSON.stringify({ title: 'From the shell' });
  assert.equal((await overSocket(socket, 'POST', '/api/topics', { origin: 'http://127.0.0.1:4170' }, change)).status, 403);
  const made = await overSocket(socket, 'POST', '/api/topics', { origin: 'hostlet://app' }, change);
  assert.equal(made.status, 200, made.text);

  // A member gets the bridge command instead of a URL, and the bridge reaches the host's tools through the socket.
  const topic = t.topics.create({ title: 'Socket tools' });
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const servers = await runSessionMcp(t.host.runtime, { topicId: topic.id, member: ann });
  const hostlet = servers.find((one) => one.name === 'hostlet');
  assert.ok(hostlet, JSON.stringify(servers));
  assert.equal(hostlet.url, undefined);
  assert.equal(hostlet.command, process.execPath);
  assert.match(hostlet.args?.[0] ?? '', /bin[/\\]hostlet-mcp\.js$/);
  assert.equal(hostlet.env?.HOSTLET_LISTEN, socket);
  assert.ok(hostlet.env?.HOSTLET_MCP_TOKEN);

  const bridge = spawn(hostlet.command!, hostlet.args!, { env: { ...process.env, ...hostlet.env }, stdio: ['pipe', 'pipe', 'inherit'] });
  suite.after(() => { bridge.kill(); });
  const answers = createInterface({ input: bridge.stdout! })[Symbol.asyncIterator]();
  const next = async () => JSON.parse(String((await answers.next()).value)) as { id: number; result?: any; error?: any };
  bridge.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '0' } } })}\n`);
  assert.equal((await next()).result?.serverInfo?.name, 'hostlet-hostlet');
  bridge.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
  bridge.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' })}\n`);
  const list = await next();
  assert.equal(list.id, 2);
  assert.ok(Array.isArray(list.result?.tools) && list.result.tools.length > 0);

  // The owner's probe of the same server goes through the socket too.
  assert.ok((await t.host.runtime.get('tools').probe('hostlet')).length > 0);
  bridge.stdin!.end();
});

test('a request refused before its whole body arrived still gets its answer over the socket', { skip: process.platform === 'win32' }, async (suite) => {
  const socket = socketIn(testDirectory('sock-'));
  const previous = process.env.HOSTLET_LISTEN;
  process.env.HOSTLET_LISTEN = socket;
  suite.after(() => { if (previous === undefined) delete process.env.HOSTLET_LISTEN; else process.env.HOSTLET_LISTEN = previous; });
  const t = await testHost();
  suite.after(() => t.close().catch(() => {}));

  // As the desktop shell forwards a page's post: a connection of its own, and the body in pieces.
  const send = () => new Promise<number | string>((resolve) => {
    const req = request({ socketPath: socket, agent: false, method: 'POST', path: '/api/topics', headers: { host: 'app', origin: 'http://127.0.0.1:1' } }, (res) => {
      res.resume().on('end', () => resolve(res.statusCode ?? 0));
    });
    req.on('error', (error: NodeJS.ErrnoException) => resolve(error.code ?? error.message));
    (async () => { for (let i = 0; i < 20; i++) { req.write('x'.repeat(200)); await new Promise((next) => setTimeout(next, 1)); } req.end(); })();
  });
  assert.deepEqual([...new Set(await Promise.all(Array.from({ length: 30 }, send)))], [403]);
});

test('the host never removes what is at its socket path and needs a private absolute place for it', { skip: process.platform === 'win32' }, async (suite) => {
  const dir = testDirectory('sock-');
  const socket = socketIn(dir);
  const previous = process.env.HOSTLET_LISTEN;
  suite.after(() => { if (previous === undefined) delete process.env.HOSTLET_LISTEN; else process.env.HOSTLET_LISTEN = previous; });
  process.env.HOSTLET_LISTEN = socket;

  const first = await testHost();
  await assert.rejects(testHost(), /already exists/);
  await first.close();

  // A socket file left behind by a process that was killed: refused and kept, the shell that chose the path clears it.
  const killed = spawn(process.execPath, ['-e', `require('node:net').createServer().listen(${JSON.stringify(socket)}, () => process.kill(process.pid, 'SIGKILL'))`]);
  await new Promise((resolve) => killed.once('exit', resolve));
  await assert.rejects(testHost(), /already exists/);
  assert.equal(statSync(socket).isSocket(), true);

  const plain = join(dir, 'plain');
  writeFileSync(plain, 'keep me');
  process.env.HOSTLET_LISTEN = plain;
  await assert.rejects(testHost(), /already exists/);
  assert.equal(statSync(plain).isFile(), true);

  process.env.HOSTLET_LISTEN = 'relative.sock';
  await assert.rejects(testHost(), /absolute path/);
  const open = join(dir, 'open');
  mkdirSync(open, { mode: 0o755 });
  chmodSync(open, 0o755);
  process.env.HOSTLET_LISTEN = join(open, 'h.sock');
  await assert.rejects(testHost(), /0700/);
  assert.equal(existsSync(join(open, 'h.sock')), false);
});

test('an `/api/` change is held to the host Origin however its path is spelled', async (suite) => {
  const t = await testHost();
  suite.after(() => t.close().catch(() => {}));
  const url = t.host.runtime.get('entry').url;
  for (const path of ['/api/topics', '//api/topics', '/api//topics']) {
    const res = await fetch(url + path, { method: 'POST', headers: { 'content-type': 'application/json', origin: 'https://elsewhere.example' }, body: '{"title":"x"}' });
    assert.ok(res.status === 403 || res.status === 404, `${path}: ${res.status}`);
  }
  assert.equal(t.topics.list().filter((one) => one.title === 'x').length, 0);
});

test('the stdio bridge answers every request and flushes large answers before it leaves', { skip: process.platform === 'win32' }, async (suite) => {
  const dir = testDirectory('sock-');
  const socket = socketIn(dir);
  const big = 'x'.repeat(1024 * 1024);
  const fake = createHttpServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      const message = JSON.parse(body);
      if (message.method === 'empty') return void res.writeHead(503).end();
      if (message.method === 'ok-empty') return void res.writeHead(200).end();
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { big } }));
    });
  });
  await new Promise<void>((resolve) => fake.listen({ path: socket }, resolve));
  suite.after(() => { fake.close(); });

  const bridge = spawn(process.execPath, [BRIDGE, 'hostlet'], { env: { ...process.env, HOSTLET_LISTEN: socket, HOSTLET_MCP_TOKEN: 't' }, stdio: ['pipe', 'pipe', 'inherit'] });
  const chunks: Buffer[] = [];
  bridge.stdout!.on('data', (chunk: Buffer) => chunks.push(chunk));
  const exited = new Promise((resolve) => bridge.once('exit', resolve));
  for (const [id, method] of [[1, 'empty'], [2, 'ok-empty'], [3, 'big']] as const) bridge.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', id, method })}\n`);
  bridge.stdin!.end();
  assert.equal(await exited, 0);
  const answers = Buffer.concat(chunks).toString('utf8').trim().split('\n').map((line) => JSON.parse(line));
  const byId = new Map(answers.map((one) => [one.id, one]));
  assert.match(byId.get(1)?.error?.message ?? '', /HTTP 503/);
  assert.match(byId.get(2)?.error?.message ?? '', /empty answer/);
  assert.equal(byId.get(3)?.result?.big.length, big.length);
});

test('with a listen key, every request over the socket carries it; Windows takes only a keyed named pipe', async (suite) => {
  const saved = { listen: process.env.HOSTLET_LISTEN, key: process.env.HOSTLET_LISTEN_KEY };
  suite.after(() => {
    for (const [name, value] of [['HOSTLET_LISTEN', saved.listen], ['HOSTLET_LISTEN_KEY', saved.key]] as const) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
  });
  const windows = process.platform === 'win32';
  const socket = windows ? `\\\\.\\pipe\\hostlet-test-${process.pid}-${Date.now()}` : socketIn(testDirectory('sock-'));
  if (windows) {
    // A named pipe without a key, or anything but a named pipe, is refused.
    process.env.HOSTLET_LISTEN = socket;
    delete process.env.HOSTLET_LISTEN_KEY;
    await assert.rejects(testHost(), /HOSTLET_LISTEN_KEY/);
    process.env.HOSTLET_LISTEN = join(testDirectory('sock-'), 'h.sock');
    process.env.HOSTLET_LISTEN_KEY = 'k';
    await assert.rejects(testHost(), /named pipe/);
  }
  const key = 'k'.repeat(43);
  process.env.HOSTLET_LISTEN = socket;
  process.env.HOSTLET_LISTEN_KEY = key;
  const t = await testHost();
  suite.after(() => t.close().catch(() => {}));
  // Read once and not passed on to what the host starts.
  assert.equal(process.env.HOSTLET_LISTEN_KEY, undefined);

  assert.equal((await overSocket(socket, 'GET', '/')).status, 403);
  assert.equal((await overSocket(socket, 'GET', '/', { 'x-hostlet-key': 'k'.repeat(42) + 'x' })).status, 403);
  assert.equal((await overSocket(socket, 'GET', '/', { 'x-hostlet-key': key })).status, 200);
  const made = await overSocket(socket, 'POST', '/api/topics', { 'x-hostlet-key': key, origin: 'hostlet://app' }, JSON.stringify({ title: 'keyed' }));
  assert.equal(made.status, 200, made.text);

  // Members' bridge and the owner's probe carry the key too.
  const topic = t.topics.create({ title: 'Keyed tools' });
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const servers = await runSessionMcp(t.host.runtime, { topicId: topic.id, member: ann });
  const hostlet = servers.find((one) => one.name === 'hostlet')!;
  assert.equal(hostlet.env?.HOSTLET_LISTEN_KEY, key);
  const bridge = spawn(hostlet.command!, hostlet.args!, { env: { ...process.env, ...hostlet.env }, stdio: ['pipe', 'pipe', 'inherit'] });
  suite.after(() => { bridge.kill(); });
  const answers = createInterface({ input: bridge.stdout! })[Symbol.asyncIterator]();
  bridge.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })}\n`);
  const list = JSON.parse(String((await answers.next()).value)) as { result?: { tools?: unknown[] } };
  assert.ok((list.result?.tools?.length ?? 0) > 0);
  bridge.stdin!.end();
  assert.ok((await t.host.runtime.get('tools').probe('hostlet')).length > 0);
  const refusedStop = await overSocket(socket, 'POST', '/api/host/stop', { 'x-hostlet-key': 'wrong' }, '{}');
  assert.equal(refusedStop.status, 403);
  const stopped = await overSocket(socket, 'POST', '/api/host/stop', { 'x-hostlet-key': key, origin: 'hostlet://app' }, '{}');
  assert.equal(stopped.status, 200, stopped.text);
  await t.host.stop();
});

test('desktopBrowser env vars are validated only on a local socket, scrubbed from process.env, and never exposed publicly', async (suite) => {
  const names = ['HOSTLET_LISTEN', 'HOSTLET_LISTEN_KEY', 'HOSTLET_DESKTOP_BROWSER', 'HOSTLET_DESKTOP_BROWSER_KEY'] as const;
  const saved = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  suite.after(() => {
    for (const name of names) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
  });
  const windows = process.platform === 'win32';
  const dir = testDirectory('sock-');
  const listenSocket = windows ? `\\\\.\\pipe\\hostlet-test-db-${process.pid}-${Date.now()}` : socketIn(dir);
  const browserSocket = windows ? `\\\\.\\pipe\\hostlet-browser-test-${process.pid}-${Date.now()}` : join(dir, 'b.sock');
  const listenKey = 'l'.repeat(43);
  const browserKey = 'b'.repeat(43);

  // 1. Without HOSTLET_LISTEN (TCP mode), desktop browser env vars are ignored and scrubbed.
  delete process.env.HOSTLET_LISTEN;
  delete process.env.HOSTLET_LISTEN_KEY;
  process.env.HOSTLET_DESKTOP_BROWSER = browserSocket;
  process.env.HOSTLET_DESKTOP_BROWSER_KEY = browserKey;
  const tcpHost = await testHost();
  suite.after(() => tcpHost.close().catch(() => {}));
  assert.equal(tcpHost.host.runtime.get('entry').desktopBrowser, undefined);
  assert.equal(process.env.HOSTLET_DESKTOP_BROWSER, undefined);
  assert.equal(process.env.HOSTLET_DESKTOP_BROWSER_KEY, undefined);
  await tcpHost.close();

  // 2. On a local socket, half-configured or invalid desktop browser env vars are rejected and still scrubbed.
  process.env.HOSTLET_LISTEN = listenSocket;
  process.env.HOSTLET_LISTEN_KEY = listenKey;
  process.env.HOSTLET_DESKTOP_BROWSER = browserSocket;
  delete process.env.HOSTLET_DESKTOP_BROWSER_KEY;
  await assert.rejects(testHost(), /HOSTLET_DESKTOP_BROWSER/);
  assert.equal(process.env.HOSTLET_DESKTOP_BROWSER, undefined);

  process.env.HOSTLET_LISTEN_KEY = listenKey;
  delete process.env.HOSTLET_DESKTOP_BROWSER;
  process.env.HOSTLET_DESKTOP_BROWSER_KEY = browserKey;
  await assert.rejects(testHost(), /HOSTLET_DESKTOP_BROWSER/);
  assert.equal(process.env.HOSTLET_DESKTOP_BROWSER_KEY, undefined);

  if (windows) {
    process.env.HOSTLET_LISTEN_KEY = listenKey;
    process.env.HOSTLET_DESKTOP_BROWSER = join(dir, 'b.sock');
    process.env.HOSTLET_DESKTOP_BROWSER_KEY = browserKey;
    await assert.rejects(testHost(), /HOSTLET_DESKTOP_BROWSER.*named pipe/);
  } else {
    const openDir = join(dir, 'open-browser');
    mkdirSync(openDir, { mode: 0o755 });
    chmodSync(openDir, 0o755);
    process.env.HOSTLET_LISTEN_KEY = listenKey;
    process.env.HOSTLET_DESKTOP_BROWSER = join(openDir, 'b.sock');
    process.env.HOSTLET_DESKTOP_BROWSER_KEY = browserKey;
    await assert.rejects(testHost(), /HOSTLET_DESKTOP_BROWSER.*0700/);
  }
  assert.equal(process.env.HOSTLET_DESKTOP_BROWSER, undefined);
  assert.equal(process.env.HOSTLET_DESKTOP_BROWSER_KEY, undefined);

  // 3. Valid socket + key exposes frozen entry.desktopBrowser in-memory only, scrubs env, and never leaks to members or API.
  process.env.HOSTLET_LISTEN = listenSocket;
  process.env.HOSTLET_LISTEN_KEY = listenKey;
  process.env.HOSTLET_DESKTOP_BROWSER = browserSocket;
  process.env.HOSTLET_DESKTOP_BROWSER_KEY = browserKey;
  const sockHost = await testHost();
  suite.after(() => sockHost.close().catch(() => {}));
  assert.equal(process.env.HOSTLET_DESKTOP_BROWSER, undefined);
  assert.equal(process.env.HOSTLET_DESKTOP_BROWSER_KEY, undefined);
  const entry = sockHost.host.runtime.get('entry');
  assert.deepEqual(entry.desktopBrowser, { socket: browserSocket, key: browserKey });
  assert.equal(Object.isFrozen(entry.desktopBrowser), true);

  const topic = sockHost.topics.create({ title: 'Desktop browser env isolation' });
  const ann = sockHost.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const servers = await runSessionMcp(sockHost.host.runtime, { topicId: topic.id, member: ann });
  for (const srv of servers) {
    assert.equal(srv.env?.HOSTLET_DESKTOP_BROWSER, undefined);
    assert.equal(srv.env?.HOSTLET_DESKTOP_BROWSER_KEY, undefined);
  }
  const containsSecret = (value: unknown, needle: string): boolean => {
    if (typeof value === 'string') return value.includes(needle);
    if (Array.isArray(value)) return value.some((item) => containsSecret(item, needle));
    if (value && typeof value === 'object') {
      return Object.entries(value).some(([k, v]) => k.includes(needle) || containsSecret(v, needle));
    }
    return false;
  };
  const statusRes = await overSocket(listenSocket, 'GET', '/api/host/status', { 'x-hostlet-key': listenKey });
  assert.equal(statusRes.status, 200);
  assert.equal(containsSecret(JSON.parse(statusRes.text), browserKey), false);
  assert.equal(containsSecret(JSON.parse(statusRes.text), browserSocket), false);
  const pathsRes = await overSocket(listenSocket, 'GET', '/api/host/paths', { 'x-hostlet-key': listenKey });
  assert.equal(pathsRes.status, 200);
  assert.equal(containsSecret(JSON.parse(pathsRes.text), browserKey), false);
  assert.equal(containsSecret(JSON.parse(pathsRes.text), browserSocket), false);
});
