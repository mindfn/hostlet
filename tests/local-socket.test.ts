import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer, request } from 'node:http';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import type { McpServer } from '../src/core/types.ts';
import { testDirectory, testHost } from './helpers.ts';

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
  const servers = (await t.host.runtime.serial('session.mcp', { topicId: topic.id, member: ann })).flat() as McpServer[];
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

test('one host per home, whether it listens on a port or a socket, until the first one stops or is killed', { skip: process.platform === 'win32' }, async (suite) => {
  const home = testDirectory('lock-');
  const previous = process.env.HOSTLET_LISTEN;
  suite.after(() => { if (previous === undefined) delete process.env.HOSTLET_LISTEN; else process.env.HOSTLET_LISTEN = previous; });

  delete process.env.HOSTLET_LISTEN;
  const onPort = await testHost(home);
  process.env.HOSTLET_LISTEN = socketIn(testDirectory('sock-'));
  await assert.rejects(testHost(home), /already running/);
  await onPort.close(true);
  const onSocket = await testHost(home);
  await onSocket.close(true);

  // The second start is refused before it touches the home: a pending migration stays pending, the database stays.
  const running = await testHost(home);
  const marker = join(home, 'pending-migration.json');
  const target = join(testDirectory('moved-'), 'home');
  writeFileSync(marker, JSON.stringify({ requestedAt: Date.now(), home: target }));
  await assert.rejects(testHost(home), /already running/);
  assert.equal(existsSync(marker), true);
  assert.equal(existsSync(join(home, 'hostlet.db')), true);
  assert.equal(existsSync(target), false);
  await running.close(true);
  rmSync(marker);

  // A pending move to a home another host already runs on is refused before either home is touched.
  const elsewhere = await testHost(target);
  writeFileSync(marker, JSON.stringify({ requestedAt: Date.now(), home: target }));
  await assert.rejects(testHost(home), new RegExp(`already running on ${target.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  assert.equal(existsSync(marker), true);
  assert.equal(existsSync(join(home, 'hostlet.db')), true);
  await elsewhere.close(true);
  rmSync(marker);
  // Nothing of the lock lives inside the home: moving the home never moves a held file.
  assert.equal(existsSync(join(home, 'host.lock')), false);

  // A start that fails gives the home back: the same process can start on it again.
  process.env.HOSTLET_LISTEN = 'relative.sock';
  await assert.rejects(testHost(home), /absolute path/);
  delete process.env.HOSTLET_LISTEN;
  const retried = await testHost(home);
  await retried.close(true);

  // A host that is killed leaves no lock behind.
  delete process.env.HOSTLET_LISTEN;
  const killed = spawn(process.execPath, ['--conditions=source', '-e',
    `const { DatabaseSync } = require('node:sqlite'); const db = new DatabaseSync(${JSON.stringify(`${home}.lock`)});`
    + ` db.exec('PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE;'); console.log('held'); setInterval(() => {}, 1000);`], { stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise((resolve) => killed.stdout!.once('data', resolve));
  await assert.rejects(testHost(home), /already running/);
  killed.kill('SIGKILL');
  await new Promise((resolve) => killed.once('exit', resolve));
  const after = await testHost(home);
  await after.close();
});
