import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { statSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { connect } from 'node:net';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import type { McpServer } from '../src/core/types.ts';
import { testDirectory, testHost } from './helpers.ts';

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

test('a stale socket file is replaced, a live one is refused, and a plain file is never removed', { skip: process.platform === 'win32' }, async (suite) => {
  const dir = testDirectory('sock-');
  const socket = socketIn(dir);
  const previous = process.env.HOSTLET_LISTEN;
  suite.after(() => { if (previous === undefined) delete process.env.HOSTLET_LISTEN; else process.env.HOSTLET_LISTEN = previous; });
  process.env.HOSTLET_LISTEN = socket;

  const first = await testHost();
  assert.equal(statSync(socket).isSocket(), true);
  await assert.rejects(testHost(), /already in use/);
  await first.close();

  // A socket file left behind by a host that did not stop (no listener now).
  const killed = spawn(process.execPath, ['-e', `require('node:net').createServer().listen(${JSON.stringify(socket)}, () => process.kill(process.pid, 'SIGKILL'))`]);
  await new Promise((resolve) => killed.once('exit', resolve));
  assert.equal(statSync(socket).isSocket(), true);
  const second = await testHost();
  suite.after(() => second.close().catch(() => {}));
  const reached = await new Promise<boolean>((resolve) => { const c = connect(socket); c.once('connect', () => { c.destroy(); resolve(true); }); c.once('error', () => resolve(false)); });
  assert.equal(reached, true);
  await second.close();

  const plain = join(dir, 'plain');
  writeFileSync(plain, 'keep me');
  process.env.HOSTLET_LISTEN = plain;
  await assert.rejects(testHost());
  assert.equal(statSync(plain).isFile(), true);
});
