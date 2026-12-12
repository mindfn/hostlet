import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, unlinkSync } from 'node:fs';
import { request, type IncomingMessage } from 'node:http';
import { createServer } from 'node:net';
import { delimiter, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { testDirectory, testHost, writePluginSettings } from './helpers.ts';

const remote = 'https://pair.test';
const uuid = '22222222-3333-4444-8555-666666666666';
const adopt = { mode: 'adopt', id: uuid, hostname: 'pair.test' };
const channel = '/api/remote/start';
const stop = '/api/remote/stop';

// The CLI double uses an executable script. Never contact a Cloudflare account.
const integration = { skip: process.platform === 'win32', timeout: 30000 };
async function fixture(t: TestContext) {
  const home = testDirectory('gw-');
  const dir = join(home, 'data', 'remote-access');
  const previous = process.env.PATH;
  const bin = testDirectory('cf-');
  writeFileSync(join(bin, 'cloudflared'), `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync('calls', args.join(' ') + '\\n');
if (args.includes('create')) console.log(JSON.stringify({id: '${uuid}'}));
else if (args.includes('route')) process.exitCode = fs.existsSync('fail-dns') ? 1 : 0;
else {
  if (args.includes('--url')) console.error(' | https://temporary.trycloudflare.com |');
  setInterval(() => {}, 10000);
}
`, { mode: 0o755 });
  process.env.PATH = bin + delimiter + previous;
  t.after(() => { process.env.PATH = previous; });
  const server = createServer();
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const port = address.port;
  await new Promise<void>(resolve => server.close(() => resolve()));
  writePluginSettings(home, 'remote-access', { port });
  return { home, dir, url: 'http://127.0.0.1:' + port };
}

async function started(t: TestContext) {
  const lab = await fixture(t);
  const f = await testHost(lab.home);
  const local = client(f.host.url, f.host.url);
  const result = await local.read(channel, 'POST', adopt);
  assert.equal(result.status, 200, result.text);
  return { ...lab, f, local, phone: client(lab.url) };
}

// Exercise the actual entry over HTTP. The TCP destination of a proxy is different from its Host.
function client(url: string, origin = remote, cookie = '') {
  function open(path: string, method = 'GET', body?: unknown, headers: Record<string, string> = {}) {
    return new Promise<IncomingMessage>((resolve, reject) => {
      const req = request(url + path, { method, agent: false, headers: {
        host: new URL(origin).host, ...(method !== 'GET' && { origin }), ...(cookie && { cookie }), ...headers,
      } }, resolve);
      req.on('error', reject);
      req.end(JSON.stringify(body));
    });
  }
  async function read(path: string, ...args: [method?: string, body?: unknown, headers?: Record<string, string>]) {
    const res = await open(path, ...args);
    let text = '';
    for await (const chunk of res) text += chunk;
    return { status: res.statusCode, cookie: res.headers['set-cookie']?.[0], text, json: () => JSON.parse(text) };
  }
  async function start() {
    const res = await read('/api/devices/pair-start', 'POST', {});
    assert.equal(res.status, 200, res.text);
    return res.json();
  }
  const pair = (code: string, key?: string) => read('/api/pair', 'POST', { code, key, name: 'Phone' });
  return { open, read, start, pair };
}

test('core only accepts its local transport, gateway dispatches a paired device as owner', integration, async t => {
  const { f, url, local, phone, dir } = await started(t);
  t.after(() => f.close());
  assert.equal((await client(f.host.url).read('/api/devices')).status, 403);
  assert.equal((await local.pair('UNUSED')).status, 404);
  const entry = f.host.runtime.get('entry');
  writeFileSync(join(f.home, 'sample.txt'), 'private');
  entry.files('/content/', f.home, { userContent: true });
  entry.files('/plugin/', f.home);
  assert.equal((await local.read('/api/devices')).status, 200);
  for (const header of ['forwarded', 'x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'cf-connecting-ip', 'tailscale-user-login']) {
    assert.equal((await local.read('/api/devices', 'GET', undefined, { [header]: '' })).status, 403, header);
  }
  for (const path of ['/api/events', '/api/topics', '/mcp/hostlet', '/content/sample.txt', '/plugin/sample.txt', '/p/topic/0/']) {
    const res = await phone.read(path);
    assert.equal(res.status, 401, path);
    assert.equal(res.json().redirect, '/');
  }
  assert.match((await phone.read('/pair')).text, /id="code"/);
  for (const path of ['/index.html', '/manifest.webmanifest', '/icon-192.png', '/pair.js', '/favicon.svg']) assert.equal((await phone.read(path)).status, 200, path);
  assert.equal((await phone.read('/api/devices', 'GET', undefined, { host: 'wrong.test' })).status, 403);
  assert.equal((await phone.read('/api/devices', 'GET', undefined, { host: 'pair.test:443' })).status, 401);
  for (const origin of ['http://pair.test', 'https://second.test', 'null', 'https://wrong.test']) {
    assert.equal((await phone.read('/api/pair', 'POST', {}, { origin })).status, 403);
  }
  assert.equal((await phone.read('/')).status, 302);
  assert.equal((await phone.read('/app/api.js')).status, 401);
  assert.equal((await phone.read('/api/devices/pair-start', 'POST', {})).status, 401);
  assert.equal((await local.read('/api/devices/pair-start', 'POST', {}, { origin: remote })).status, 403);
  assert.equal((await phone.read('/mcp/hostlet', 'POST', {}, { authorization: 'Bearer fixture' })).status, 403);
  const member = f.members.save({ name: 'Member', handle: 'member', adapter: 'echo' });
  await assert.rejects(entry.invoke('devices.pair_start', {}, { member, topicId: f.topics.create({ title: 'Test' }).id }), { status: 403 });

  const { code, expiresAt, url: link, qr } = await local.start();
  assert.match(qr, /^data:image\/svg\+xml,/);
  assert.match(code, /^[A-HJ-NP-Z2-9]{8}$/);
  assert.equal(link, remote + '/pair#' + code);
  assert.ok(expiresAt > Date.now());
  const res = await phone.pair(code);
  assert.equal(res.status, 200, res.text);
  assert.match(res.cookie!, /^hostlet_session=device_\w+\.[\w-]{43}; HttpOnly; SameSite=Strict; Secure; Path=\/; Max-Age=7776000$/);
  assert.equal((await phone.pair(code)).status, 400);
  const cookie = res.cookie!.split(';')[0];
  const paired = client(url, remote, cookie);
  assert.equal((await paired.read('/content/sample.txt')).text, 'private');
  assert.equal((await paired.read('/api/topics', 'POST', { title: 'Paired' })).status, 200);
  assert.equal((await paired.read('/api/devices/pair-start', 'POST', {}, { origin: 'null' })).status, 403);
  assert.equal((await paired.read('/api/remote/login', 'POST', {})).status, 200);
  assert.equal((await phone.pair((await paired.start()).code)).status, 200);
  assert.equal((await local.read('/api/devices')).json().devices.length, 2);
  assert.equal((await paired.read('/mcp/hostlet', 'POST', {}, { authorization: 'Bearer fixture' })).status, 403);
  const list = (await paired.read('/api/devices')).json();
  assert.equal(list.current, list.devices[0].id);
  assert.equal(list.devices[0].name, 'Phone');
  assert.equal(list.devices[0].origin, remote);
  assert.ok(!('hash' in list.devices[0]) && !('origins' in list));
  const saved = readFileSync(join(dir, 'devices.json'), 'utf8');
  assert.match(JSON.parse(saved)[0].hash, /^[a-f0-9]{64}$/);
  assert.ok(!saved.includes(cookie!.split('.')[1]!) && !saved.includes(code));
});

test('replacement, five errors, timeout, sliding expiry, and a restart', integration, async t => {
  const lab = await started(t);
  const { home, phone, local, url } = lab;
  let f = lab.f;
  t.after(() => f.close());
  const first = await local.start(), next = await local.start();
  assert.equal((await phone.pair(first.code)).status, 400);
  for (let i = 0; i < 4; i++) assert.equal((await phone.pair('INVALID!')).status, 400);
  assert.equal((await phone.pair(next.code)).status, 400);
  const expired = await local.start();
  let now = expired.expiresAt;
  const clock = t.mock.method(Date, 'now', () => now);
  assert.equal((await phone.pair(expired.code)).status, 400);
  const pending = await local.start();
  for (let i = 0; i < 4; i++) await phone.pair('INVALID!');
  const cookie = (await phone.pair(pending.code)).cookie!.split(';')[0];
  const day = 86_400_000;
  now += 80 * day;
  const renewed = await client(url, remote, cookie).read('/api/devices');
  assert.match(renewed.cookie!, /Max-Age=7776000/);
  assert.equal(renewed.json().devices[0].lastSeenAt, now);
  await f.close(true);
  f = await testHost(home);
  const reopened = client(url, remote, cookie);
  now += 20 * day;
  assert.equal((await reopened.read('/api/devices')).status, 200);
  now += 90 * day;
  assert.equal((await reopened.read('/api/devices')).status, 401);
  clock.mock.restore();
});

test('revocation ends only the selected device streams and persists', integration, async t => {
  const lab = await started(t);
  const { home, phone, local, url } = lab;
  let f = lab.f;
  t.after(() => f.close());
  async function connect() {
    const cookie = (await phone.pair((await local.start()).code)).cookie!.split(';')[0];
    const paired = client(url, remote, cookie);
    const id = (await paired.read('/api/devices')).json().current;
    const events = await paired.open('/api/events');
    assert.equal(events.statusCode, 200);
    events.resume();
    return { paired, events, id, cookie };
  }
  const one = await connect(), two = await connect();
  const end = new Promise<void>(resolve => one.events.once('end', resolve));
  assert.equal((await two.paired.read('/api/devices/' + one.id, 'DELETE')).status, 200);
  await end;
  assert.ok(!two.events.readableEnded);
  assert.equal((await one.paired.read('/api/hooks')).status, 401);
  assert.equal((await two.paired.read('/api/hooks')).status, 200);
  two.events.destroy();
  await f.close(true);
  f = await testHost(home);
  assert.equal((await client(url, remote, one.cookie).read('/api/hooks')).status, 401);
});

test('the optional key supplements pairing and native device credentials', integration, async t => {
  const { f, local, phone, url } = await started(t);
  t.after(() => f.close());
  const accessKey = 'test-only';
  const updated = await local.read('/api/config', 'PUT', { scope: 'plugin:remote-access', updates: { accessKey } });
  assert.equal(updated.status, 200, updated.text);
  assert.match((await phone.read('/pair')).text, /data-key="true"/);
  assert.ok(!(await local.read('/api/remote')).text.includes(accessKey));
  const { code } = await local.start();
  assert.equal((await phone.pair(code)).status, 400);
  assert.equal((await phone.pair(code, 'wrong')).status, 400);
  const paired = await phone.pair(code, accessKey);
  assert.equal(paired.status, 200);
  const cookie = paired.cookie!.split(';')[0]!;
  const auth = { 'x-hostlet-device': cookie.slice(cookie.indexOf('=') + 1) };
  const key = { 'x-hostlet-access-key': accessKey };
  const devices = (headers: Record<string, string>) => phone.read('/api/devices', 'GET', undefined, headers);
  assert.equal((await devices({ cookie })).status, 200);
  assert.equal((await devices(key)).status, 401);
  assert.equal((await devices(auth)).status, 401);
  assert.equal((await devices({ ...auth, ...key })).json().current, paired.json().deviceId);
  const second = await phone.read('/api/pair', 'POST', { code: (await local.start()).code }, key);
  assert.equal(second.status, 200);
  const mismatched = second.json().deviceId + '.' + auth['x-hostlet-device'].split('.')[1];
  assert.equal((await devices({ ...key, 'x-hostlet-device': mismatched })).status, 401);
  assert.equal((await local.read(stop, 'POST', {})).status, 200);
  assert.equal((await local.read(channel, 'POST', { ...adopt, hostname: 'second.test' })).status, 200);
  assert.equal((await client(url, 'https://second.test', cookie).read('/api/devices')).status, 401);
});

test('DNS retry reuses the created tunnel, quick uses its own domain and stops cleanly', integration, async t => {
  const { home, dir, url } = await fixture(t);
  const f = await testHost(home);
  t.after(() => f.close());
  const local = client(f.host.url, f.host.url);
  const status = async () => (await local.read('/api/remote')).json();
  assert.equal((await status()).active, false);
  assert.equal((await local.read('/api/devices/pair-start', 'POST', {})).status, 409);
  assert.equal((await local.read(channel, 'POST', { ...adopt, hostname: 'https://pair.test' })).status, 400);
  writeFileSync(join(dir, 'fail-dns'), '');
  const create = { mode: 'create', hostname: 'pair.test', name: 'lab' };
  assert.equal((await local.read(channel, 'POST', create)).status, 502);
  assert.equal((await status()).channel.needsDns, true);
  unlinkSync(join(dir, 'fail-dns'));
  assert.equal((await local.read(channel, 'POST', { mode: 'resume' })).status, 200);
  const ingress = JSON.parse(readFileSync(join(dir, 'ingress.yml'), 'utf8'));
  assert.equal(ingress.tunnel, uuid);
  assert.deepEqual(ingress.ingress, [{ hostname: 'pair.test', service: url }, { service: 'http_status:404' }]);
  assert.equal((await local.read(channel, 'POST', create)).status, 409);
  const calls = readFileSync(join(dir, 'calls'), 'utf8');
  assert.equal(calls.match(/create --output json lab/g)?.length, 1);
  assert.equal(calls.split('route dns ' + uuid + ' pair.test').length, 3);
  assert.equal((await local.read(stop, 'POST', {})).status, 200);
  assert.equal((await local.read(channel, 'POST', { mode: 'quick' })).status, 200);
  for (let n = 0; n < 100 && !(await status()).origin; n++) await wait(50);
  assert.equal((await status()).origin, 'https://temporary.trycloudflare.com');
  assert.equal((await client(url).read('/api/devices')).status, 403);
  assert.equal((await local.read(stop, 'POST', {})).status, 200);
  assert.equal((await status()).origin, undefined);
  assert.equal(JSON.parse(readFileSync(join(dir, 'channel.json'), 'utf8')).enabled, false);
});

test('a socket-only core serves the gateway in process', integration, async t => {
  const { home, url } = await fixture(t);
  const previous = process.env.HOSTLET_LISTEN;
  process.env.HOSTLET_LISTEN = join(home, 'h.sock');
  t.after(() => {
    if (previous === undefined) delete process.env.HOSTLET_LISTEN;
    else process.env.HOSTLET_LISTEN = previous;
  });
  const f = await testHost(home);
  t.after(() => f.close());
  const entry = f.host.runtime.get('entry');
  assert.equal(entry.url, 'hostlet://app');
  await entry.invoke('remote.start', adopt, {});
  const { code } = await entry.invoke('devices.pair_start', {}, {}) as { code: string };
  const res = await client(url).pair(code);
  const paired = client(url, remote, res.cookie!.split(';')[0]);
  assert.equal((await paired.read('/api/devices')).json().current, res.json().deviceId);
  assert.equal((await paired.read('/api/topics', 'POST', { title: 'Same host' })).status, 200);
});
