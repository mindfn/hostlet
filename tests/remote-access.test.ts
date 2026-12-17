import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { statSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, unlinkSync } from 'node:fs';
import { request, type IncomingMessage } from 'node:http';
import { createServer } from 'node:net';
import { delimiter, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';
import { accessKey } from '../src/plugins/remote-access/access-key.ts';
import { createGateway } from '../src/plugins/remote-access/gateway.ts';
import { setLogWriter } from '../src/core/util.ts';
import { testDirectory, testHost } from './helpers.ts';

const remote = 'https://pair.test';
const uuid = '22222222-3333-4444-8555-666666666666';
const reuse = { hostname: 'pair.test' };
const channel = '/api/remote/start';
const stop = '/api/remote/stop';

// The CLI double uses an executable script. Never contact a Cloudflare account.
const integration = { skip: process.platform === 'win32', timeout: 30000 };
async function fixture(t: TestContext) {
  const home = testDirectory('gw-');
  const dir = join(home, 'data', 'remote-access');
  const previous = process.env.PATH;
  const originalHome = process.env.HOME;
  process.env.HOME = home;
  t.after(() => {
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
  });
  const cf = join(home, '.cloudflared');
  mkdirSync(cf);
  const token = Buffer.from(JSON.stringify({ zoneID: 'a'.repeat(32), apiToken: 'fixture-only' })).toString('base64');
  const pem = '-----BEGIN ARGO TUNNEL TOKEN-----\n' + token + '\n-----END ARGO TUNNEL TOKEN-----';
  writeFileSync(join(cf, 'cert.pem'), pem);
  writeFileSync(join(cf, uuid + '.json'), '{}');
  const api = { dns: uuid + '.cfargotunnel.com', zone: 'test', http: 200, reads: 0, deleted: [] as string[],
    // Another authorized zone (zone id b…b) and extra CNAMEs listed in every zone.
    other: 'other', extra: [] as { id: string; name: string; type: string; content: string }[] };
  const original = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (input: string, init?: RequestInit) => {
    if (!String(input).startsWith('https://api.cloudflare.com/')) return original(input, init);
    api.reads++;
    if (init?.method === 'DELETE') {
      // The only write: a tunnel's own DNS record, by record id.
      assert.match(String(input), /\/dns_records\/rec-[a-z.]+$/);
      const id = String(input).split('/').pop()!;
      api.deleted.push(id);
      if (id === 'rec-pair.test') api.dns = '';
      api.extra = api.extra.filter(r => r.id !== id);
      return Response.json({ result: {} });
    }
    assert.equal(init?.method ?? 'GET', 'GET');
    assert.equal(init?.redirect, 'error');
    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer fixture-only');
    const url = new URL(input);
    const zone = url.pathname.includes('/' + 'b'.repeat(32)) ? api.other : api.zone;
    const name = url.searchParams.get('name');
    const own = zone === api.zone && api.dns ? [{ id: 'rec-pair.test', name: 'pair.test', type: 'CNAME', content: api.dns }] : [];
    const listed = [...own, ...api.extra.filter(r => r.name === zone || r.name.endsWith('.' + zone))];
    const result = !url.pathname.endsWith('/dns_records') ? { name: zone }
      : name ? (name === 'pair.test' && api.dns ? [{ id: 'rec-pair.test', name, type: 'CNAME', content: api.dns }] : listed.filter(r => r.name === name))
      : listed;
    return Response.json({ result }, { status: api.http });
  });
  const bin = testDirectory('cf-');
  writeFileSync(join(bin, 'cloudflared'), `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync('calls', args.join(' ') + '\\n');
if (args.includes('create')) console.log(JSON.stringify({id: '${uuid}'}));
else if (args.includes('route')) process.exitCode = fs.existsSync('fail-dns') ? 1 : 0;
else if (args.includes('delete')) process.exitCode = 0;
else {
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
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'channel.json'), JSON.stringify({ port, enabled: false }));
  return { home, dir, cf, api, bin, url: 'http://127.0.0.1:' + port };
}

async function started(t: TestContext) {
  const lab = await fixture(t);
  const f = await testHost(lab.home);
  const local = client(f.host.url, f.host.url);
  const result = await local.read(channel, 'POST', reuse);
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
  assert.equal(link, remote + '/pair');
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
  assert.equal(first.qr, next.qr, 'the QR encodes only the fixed pairing address');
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
  const { f, local, phone, url, dir } = await started(t);
  t.after(() => f.close());
  const pending = await local.start();
  const accessKey = 'test-only';
  const updated = await local.read('/api/remote/key', 'PUT', { key: accessKey });
  assert.equal(updated.status, 200, updated.text);
  assert.equal((await phone.pair(pending.code, accessKey)).status, 400);
  const file = join(dir, 'access-key.json');
  const secret = () => JSON.parse(readFileSync(file, 'utf8'));
  const saved = secret();
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(Object.keys(saved).sort(), ['digest', 'salt']);
  assert.match(saved.salt, /^[a-f0-9]{32}$/);
  assert.match(saved.digest, /^[a-f0-9]{64}$/);
  assert.ok(!readFileSync(file, 'utf8').includes(accessKey));
  assert.equal((await local.read('/api/remote/key', 'PUT', { key: accessKey })).status, 200);
  assert.notEqual(secret().salt, saved.salt);
  assert.notEqual(secret().digest, saved.digest);
  assert.equal((await local.read('/api/remote/key', 'PUT', { key: '   ' })).status, 400);
  assert.equal((await local.read('/api/remote/key', 'PUT', { key: 'a'.repeat(513) })).status, 400);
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
  const old = await local.start();
  assert.equal((await local.read('/api/remote/key', 'DELETE')).status, 200);
  assert.equal(existsSync(file), false);
  assert.equal((await phone.pair(old.code)).status, 400);
  assert.equal((await devices(auth)).status, 200);
  assert.equal((await phone.pair((await local.start()).code)).status, 200);
  assert.equal((await local.read(stop, 'POST', {})).status, 200);
  assert.equal((await local.read(channel, 'POST', { ...reuse, hostname: 'second.test' })).status, 200);
  assert.equal((await client(url, 'https://second.test', cookie).read('/api/devices')).status, 401);
});

test('native requests verify the device before the key and renew only after both checks', integration, async t => {
  const { home, dir, url } = await fixture(t);
  const f = await testHost(home);
  const key = accessKey(f.host.home, join(dir, 'test-key.json'));
  const gateway = createGateway(f.host.home, dir, f.host.runtime.get('entry'), {
    deviceFile: join(dir, 'test-devices.json'), key, changed() {},
  });
  t.after(async () => { await gateway.close(); await f.close(); });
  await key.update('test-only');
  await gateway.listen(Number(new URL(url).port));
  gateway.publish(remote);
  const phone = client(url);
  async function pair() {
    const paired = await phone.pair(gateway.devices.start(remote).code, 'test-only');
    assert.equal(paired.status, 200);
    const cookie = paired.cookie!.split(';')[0]!;
    return { cookie, id: paired.json().deviceId, credential: cookie.slice(cookie.indexOf('=') + 1) };
  }
  const { cookie, id, credential } = await pair();
  const other = await pair();
  // An explicit device header takes priority even when the request also carries a valid cookie.
  const read = (device: string, supplied = 'test-only') => phone.read('/api/remote', 'GET', undefined, {
    cookie, 'x-hostlet-device': device, 'x-hostlet-access-key': supplied,
  });
  const verify = t.mock.method(key, 'matchesKey');
  const seen = () => gateway.devices.list()[0]!.lastSeenAt;
  const initial = seen();
  let now = Date.now() + 1000;
  t.mock.method(Date, 'now', () => now);
  assert.equal((await read('invalid')).status, 401);
  assert.equal((await read(id + '.' + other.credential.split('.')[1])).status, 401);
  assert.equal(verify.mock.callCount(), 0);
  assert.equal((await read(credential, 'wrong')).status, 401);
  assert.equal(seen(), initial);
  assert.equal((await read(credential)).status, 200);
  assert.equal(verify.mock.callCount(), 2);
  const renewed = seen();
  assert.equal(renewed, now);

  now += 1000;
  verify.mock.mockImplementationOnce(async () => { gateway.publish('https://other.test'); return true; });
  assert.equal((await read(credential)).status, 401);
  assert.equal(seen(), renewed);
  gateway.publish(remote);
  verify.mock.mockImplementationOnce(async () => { gateway.devices.revoke(id); return true; });
  assert.equal((await read(credential)).status, 401);
  verify.mock.mockImplementationOnce(async () => { now += 90 * 86_400_000; return true; });
  assert.equal((await read(other.credential)).status, 401);
  assert.deepEqual(gateway.devices.list(), []);
});

test('a gateway override serves the same bundled PWA manifest outside the host package', integration, async t => {
  const { f, local, phone } = await started(t);
  t.after(() => f.close());
  const entry = f.host.runtime.get('entry');
  const manifest = () => phone.read('/manifest.webmanifest');
  const original = await manifest();
  assert.equal(original.status, 200);
  const source = { kind: 'local-directory', path: join(import.meta.dirname, '../src/plugins/remote-access') };
  await entry.invoke('host.plugin_install', { source, replace: true }, {});
  const plugin = async () => (await local.read('/api/plugins/remote-access')).json();
  const installed = await plugin();
  assert.equal(installed.overrides, 'builtin');
  assert.equal(installed.state, 'started', installed.error);
  assert.equal((await manifest()).text, original.text);
  await entry.invoke('host.plugin_uninstall', { name: 'remote-access' }, {});
  assert.equal((await plugin()).overrides, undefined);
  assert.equal((await manifest()).text, original.text);
});

test('the gateway owns its port, rebinds only after a successful listen and restores its own settings', integration, async t => {
  const { api, home, dir, url } = await fixture(t);
  mkdirSync(join(home, 'secrets'), { recursive: true });
  writeFileSync(join(home, 'secrets', 'remote-access.json'), '{"accessKey":"retired"}');
  let f = await testHost(home);
  t.after(() => f.close());
  const local = client(f.host.url, f.host.url);
  assert.equal((await local.read('/api/remote')).json().protected, false);
  const setPort = (port: number) => local.read('/api/remote/port', 'PUT', { port });
  for (const port of [0, -1, 1.5, 65536]) assert.equal((await setPort(port)).status, 400);
  const from = Number(new URL(url).port);
  for (const port of [1, 65535, from]) assert.equal((await setPort(port)).status, 200);
  await assert.rejects(client(url).read('/pair'));
  assert.equal((await local.read(channel, 'POST', reuse)).status, 200);
  const occupied = createServer();
  await new Promise<void>(resolve => occupied.listen(0, '127.0.0.1', resolve));
  const address = occupied.address();
  assert.ok(address && typeof address !== 'string');
  const port = address.port;
  const old = await local.start();
  const entry = f.host.runtime.get('entry');
  const member = f.members.save({ name: 'Watcher', handle: 'watcher', adapter: 'echo' });
  const topicId = f.topics.create({ title: 'PortSwitch' }).id;
  try {
    assert.equal((await setPort(port)).status, 409);
    const ownerBusy = (await local.read('/api/remote')).json() as { port: number; error: string };
    const memberBusy = await entry.invoke('remote.status', {}, { member, topicId }) as { port: number; error: string };
    assert.equal(ownerBusy.port, from);
    assert.match(ownerBusy.error, /已被占用/);
    assert.equal(memberBusy.port, from);
    assert.equal(memberBusy.error, ownerBusy.error);
    assert.equal((await client(url).read('/pair')).status, 200);
  } finally { await new Promise<void>(resolve => occupied.close(() => resolve())); }
  const next = 'http://127.0.0.1:' + port;
  assert.equal((await setPort(port)).status, 200);
  const ownerRecovered = (await local.read('/api/remote')).json() as { port: number; error: string };
  const memberRecovered = await entry.invoke('remote.status', {}, { member, topicId }) as { port: number; error: string };
  assert.equal(ownerRecovered.port, port);
  assert.equal(ownerRecovered.error, '');
  assert.equal(memberRecovered.port, port);
  assert.equal(memberRecovered.error, '');
  await assert.rejects(client(url).read('/pair'));
  assert.equal((await client(next).pair(old.code)).status, 400);
  assert.equal(JSON.parse(readFileSync(join(dir, 'ingress.yml'), 'utf8')).ingress[0].service, next);
  const key = 'test-only';
  assert.equal((await local.read('/api/remote/key', 'PUT', { key })).status, 200);
  await f.close(true);
  api.http = 503;
  f = await testHost(home);
  const restarted = client(f.host.url, f.host.url);
  const status = (await restarted.read('/api/remote')).json();
  assert.equal(status.port, port);
  assert.equal(status.protected, true);
  const { code } = await restarted.start();
  const pair = () => client(next).pair(code, key);
  assert.deepEqual((await Promise.all([pair(), pair()])).map(r => r.status).sort(), [200, 400]);
});

test('the offline legacy key cleanup is explicit, idempotent and scoped to one field', () => {
  const home = testDirectory('old-gateway-');
  const dir = join(home, 'secrets');
  mkdirSync(dir, { recursive: true });
  const path = join(dir, 'remote-access.json');
  const cleanup = (...args: string[]) => execFileSync(process.execPath, ['scripts/drop-remote-access-key.ts', home, ...args], { encoding: 'utf8' });
  writeFileSync(path, '{"accessKey":"old-test-value","keep":true}');
  assert.ok(!cleanup().includes('old-test-value'));
  assert.equal(JSON.parse(readFileSync(path, 'utf8')).accessKey, 'old-test-value');
  assert.ok(!cleanup('--apply').includes('old-test-value'));
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), { keep: true });
  writeFileSync(path, '{"accessKey":"old-test-value"}');
  cleanup('--apply');
  assert.equal(existsSync(path), false);
  cleanup('--apply');
});

test('Cloudflare overview lists authorized zones and local tunnels, and starting never replaces DNS', integration, async t => {
  const { api, home, cf, dir } = await fixture(t);
  const f = await testHost(home);
  t.after(() => f.close());
  const local = client(f.host.url, f.host.url);
  const overview = async () => (await local.read('/api/remote/cloudflare')).json();
  const start = (hostname: string) => local.read(channel, 'POST', { hostname });
  for (const invalid of ['https://pair.test', 'pair.test:443', 'pair.test/', '127.0.0.1', 'only', 'bad..host']) {
    assert.equal((await start(invalid)).status, 400);
  }
  const path = process.env.PATH;
  process.env.PATH = dir;
  try { const r = await local.read('/api/remote/cloudflare'); assert.equal(r.json().status, 'install', r.text); }
  finally { process.env.PATH = path; }
  assert.equal(api.reads, 0);
  api.http = 403;
  assert.equal((await overview()).status, 'login');
  api.http = 503;
  assert.equal((await overview()).status, 'unavailable');
  api.http = 200;
  assert.deepEqual(await overview(), { status: 'ready', zones: ['test'], tunnels: [{ hostname: 'pair.test', id: uuid, zone: 'test', usable: true }] });
  api.zone = 'pair.test';
  assert.equal((await start('pair.test')).status, 400, 'the zone apex is never taken over');
  api.zone = 'test';
  assert.equal((await start('pair.elsewhere')).status, 409);
  api.dns = 'other.example';
  assert.equal((await start('pair.test')).status, 409);
  api.dns = uuid + '.cfargotunnel.com';
  unlinkSync(join(cf, uuid + '.json'));
  assert.deepEqual((await overview()).tunnels.map((x: { usable: boolean }) => x.usable), [false]);
  assert.equal((await start('pair.test')).status, 409);
  unlinkSync(join(cf, 'cert.pem'));
  assert.equal((await overview()).status, 'login');
  assert.equal(existsSync(join(dir, 'calls')), false);
});

test('a failed DNS route is retried on the created tunnel, and stopping keeps the channel', integration, async t => {
  const { home, dir, url, api } = await fixture(t);
  api.dns = '';
  const f = await testHost(home);
  t.after(() => f.close());
  const local = client(f.host.url, f.host.url);
  const status = async () => (await local.read('/api/remote')).json();
  assert.equal((await status()).active, false);
  assert.equal((await local.read('/api/devices/pair-start', 'POST', {})).status, 409);
  writeFileSync(join(dir, 'fail-dns'), '');
  assert.equal((await local.read(channel, 'POST', reuse)).status, 502);
  assert.equal((await status()).channel.needsDns, true);
  unlinkSync(join(dir, 'fail-dns'));
  assert.equal((await local.read(channel, 'POST', reuse)).status, 200);
  const ingress = JSON.parse(readFileSync(join(dir, 'ingress.yml'), 'utf8'));
  assert.equal(ingress.tunnel, uuid);
  assert.deepEqual(ingress.ingress, [{ hostname: 'pair.test', service: url }, { service: 'http_status:404' }]);
  assert.equal((await local.read(stop, 'POST', {})).status, 200);
  api.dns = uuid + '.cfargotunnel.com';
  assert.equal((await local.read(channel, 'POST', reuse)).status, 200);
  const calls = readFileSync(join(dir, 'calls'), 'utf8');
  assert.equal(calls.match(/create --output json pair\.test/g)?.length, 1);
  assert.equal(calls.split('route dns ' + uuid + ' pair.test').length, 3);
  assert.equal((await local.read(stop, 'POST', {})).status, 200);
  assert.equal((await status()).origin, undefined);
  const saved = JSON.parse(readFileSync(join(dir, 'channel.json'), 'utf8'));
  assert.equal(saved.enabled, false);
  assert.equal(saved.channel.hostname, 'pair.test');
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
  await entry.invoke('remote.start', reuse, {});
  const { code } = await entry.invoke('devices.pair_start', {}, {}) as { code: string };
  const res = await client(url).pair(code);
  const paired = client(url, remote, res.cookie!.split(';')[0]);
  assert.equal((await paired.read('/api/devices')).json().current, res.json().deviceId);
  assert.equal((await paired.read('/api/topics', 'POST', { title: 'Same host' })).status, 200);
});

test('a pairing reports the device it created, and an exhausted code reports none', async () => {
  const { openDevices } = await import('../src/plugins/remote-access/devices.ts');
  const { openHome } = await import('../src/core/home.ts');
  const home = openHome(['--home', testDirectory('pair-event-')]);
  const events: [string | undefined, string | undefined][] = [];
  const devices = openDevices(home, home.path('devices.json'), (ended, paired) => events.push([ended, paired]), () => {});
  const first = devices.start(remote);
  const paired = await devices.pair(remote, first.code, 'Phone', async () => true);
  assert.ok(paired);
  assert.deepEqual(events.at(-1), [first.id, paired.id]);
  const second = devices.start(remote);
  for (let n = 0; n < 5; n++) await devices.pair(remote, 'WRONGCOD', 'Phone', async () => true);
  assert.deepEqual(events.at(-1), [second.id, undefined]);
});

test('removing a subdomain deletes only its record, then the unused tunnel, and never the one in use', integration, async t => {
  const { api, home, dir, cf } = await fixture(t);
  const f = await testHost(home);
  t.after(() => f.close());
  const local = client(f.host.url, f.host.url);
  const remove = () => local.read('/api/remote/remove', 'POST', { hostname: 'pair.test' });
  assert.equal((await local.read(channel, 'POST', reuse)).status, 200);
  assert.equal((await remove()).status, 409, 'the connected subdomain stays');
  assert.deepEqual(api.deleted, []);
  assert.equal((await local.read(stop, 'POST', {})).status, 200);
  const removed = await remove();
  assert.equal(removed.status, 200, removed.text);
  assert.deepEqual(removed.json(), { tunnelDeleted: true });
  assert.deepEqual(api.deleted, ['rec-pair.test']);
  assert.match(readFileSync(join(dir, 'calls'), 'utf8'), new RegExp('delete -f ' + uuid));
  assert.equal(existsSync(join(cf, uuid + '.json')), false);
  assert.equal(JSON.parse(readFileSync(join(dir, 'channel.json'), 'utf8')).channel, undefined);
  assert.equal((await remove()).status, 404);
});

test('the offline quick-channel cleanup is explicit, idempotent and keeps the port', () => {
  const home = testDirectory('old-quick-');
  const dir = join(home, 'data', 'remote-access');
  mkdirSync(dir, { recursive: true });
  const path = join(dir, 'channel.json');
  const cleanup = (...args: string[]) => execFileSync(process.execPath, ['scripts/drop-remote-quick-channel.ts', home, ...args], { encoding: 'utf8' });
  writeFileSync(path, '{"port":4288,"enabled":true,"channel":{"kind":"quick"}}');
  cleanup();
  assert.equal(JSON.parse(readFileSync(path, 'utf8')).channel.kind, 'quick');
  cleanup('--apply');
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), { port: 4288, enabled: false });
  cleanup('--apply');
  const named = { port: 4180, enabled: true, channel: { kind: 'named', id: uuid, hostname: 'pair.test', needsDns: false } };
  writeFileSync(path, JSON.stringify(named));
  cleanup('--apply');
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), named);
});

test('a second domain keeps its own certificate, and a tunnel shared across domains outlives one removal', integration, async t => {
  const { api, home, dir, cf } = await fixture(t);
  const second = '33333333-4444-4555-8666-777777777777';
  const token = Buffer.from(JSON.stringify({ zoneID: 'b'.repeat(32), apiToken: 'fixture-only' })).toString('base64');
  mkdirSync(join(dir, 'certs'), { recursive: true });
  writeFileSync(join(dir, 'certs', 'b'.repeat(32) + '.pem'), '-----BEGIN ARGO TUNNEL TOKEN-----\n' + token + '\n-----END ARGO TUNNEL TOKEN-----');
  // A tunnel created with the second certificate keeps its credentials next to it.
  writeFileSync(join(dir, 'certs', second + '.json'), '{}');
  api.extra = [
    { id: 'rec-a.other', name: 'a.other', type: 'CNAME', content: second + '.cfargotunnel.com' },
    { id: 'rec-b.test', name: 'b.test', type: 'CNAME', content: second + '.cfargotunnel.com' },
  ];
  const f = await testHost(home);
  t.after(() => f.close());
  const local = client(f.host.url, f.host.url);
  const view = (await local.read('/api/remote/cloudflare')).json();
  assert.deepEqual(view.zones, ['other', 'test']);
  assert.deepEqual(view.tunnels.map((x: { hostname: string; usable: boolean }) => [x.hostname, x.usable]),
    [['a.other', true], ['b.test', true], ['pair.test', true]]);
  const remove = (hostname: string) => local.read('/api/remote/remove', 'POST', { hostname });
  assert.deepEqual((await remove('a.other')).json(), { tunnelDeleted: false }, 'b.test in another domain still uses it');
  assert.equal(existsSync(join(dir, 'certs', second + '.json')), true);
  assert.deepEqual((await remove('b.test')).json(), { tunnelDeleted: true });
  assert.equal(existsSync(join(dir, 'certs', second + '.json')), false);
  assert.equal(readFileSync(join(dir, 'calls'), 'utf8').match(new RegExp('delete -f ' + second, 'g'))?.length, 1);
  assert.deepEqual(api.deleted, ['rec-a.other', 'rec-b.test']);
  assert.equal(existsSync(join(cf, uuid + '.json')), true, 'unrelated credentials stay');
});

test('an SSH command line is split into plain arguments and refuses shell syntax and its own forwards', async () => {
  const { sshCommand } = await import('../src/plugins/remote-access/server.ts');
  assert.deepEqual(sshCommand(' ssh  -p 2222 root@203.0.113.9 '), ['-p', '2222', 'root@203.0.113.9']);
  assert.deepEqual(sshCommand('ssh -oProxyJump=jump box'), ['-oProxyJump=jump', 'box']);
  assert.deepEqual(sshCommand('ssh -i ~/.ssh/key -o CertificateFile=~/.ssh/key-cert.pub box'),
    ['-i', '~/.ssh/key', '-o', 'CertificateFile=~/.ssh/key-cert.pub', 'box']);
  assert.deepEqual(sshCommand('ssh -lfrank -JGateway box'), ['-lfrank', '-JGateway', 'box'], 'attached option values are fine');
  for (const bad of ['scp box', 'ssh', 'ssh box; rm -rf /', 'ssh box | cat', 'ssh "box"', 'ssh -R 1:2:3 box', 'ssh -L8080:x:80 box', 'ssh -fN box', 'ssh -G box', 'ssh $(x)', 7]) {
    assert.throws(() => sshCommand(bad), { status: 400 }, String(bad));
  }
});

test('SSH diagnostics distinguish a closed connection, host verification, user authentication and remote checks', integration, async t => {
  const { bin, dir } = await fixture(t);
  const { probe, inspect, portFree } = await import('../src/plugins/remote-access/server.ts');
  writeFileSync(join(bin, 'ssh'), `#!/usr/bin/env node
const args = process.argv.slice(2);
if (!args.includes('BatchMode=yes')) throw new Error('interactive SSH');
const reason = {
  closed: 'Connection closed by 192.0.2.1 port 22',
  host: 'Host key verification failed.',
  denied: 'user@box: Permission denied (publickey,password).',
}[args.at(-2)];
if (reason) { console.error(reason); process.exitCode = 255; }
`, { mode: 0o755 });
  await assert.rejects(probe(['closed'], dir), (error: Error) => {
    assert.match(error.message, /Connection closed by 192\.0\.2\.1 port 22/);
    assert.doesNotMatch(error.message, /密码|口令|密钥|证书/);
    return true;
  });
  await assert.rejects(probe(['host'], dir), /主机密钥/);
  await assert.rejects(probe(['denied'], dir), /密钥或证书/);
  await assert.rejects(inspect(['box'], dir), { status: 409, message: /^(?!.*密码).*反代配置/ });
  await assert.rejects(portFree(['box'], dir, 24180), { status: 409, message: /^(?!.*密码).*检查端口/ });
});

test('a blank server is deployed through the SSH command, then forwarded to the gateway and undeployed', integration, async t => {
  const { home, bin, dir } = await fixture(t);
  // Control files and the call log live outside the plugin directory, which this test removes.
  const ctl = testDirectory('ssh-ctl-');
  const log = join(ctl, 'calls');
  writeFileSync(join(bin, 'ssh'), `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + '\\n');
if (!fs.existsSync(process.cwd())) process.exit(97);
if (args[0] === '-G') console.log('user root\\nhostname 203.0.113.9\\nport 22');
else if (args.includes('-R')) setInterval(() => {}, 10000);
else if (args.at(-1).includes('base64')) {
  if (fs.existsSync(${JSON.stringify(join(ctl, 'slow'))})) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1500);
  if (fs.existsSync(${JSON.stringify(join(ctl, 'busy'))})) { console.log('HOSTLET_ERROR ports'); process.exitCode = 12; }
  else console.log('HOSTLET_STEP install\\nHOSTLET_STEP certificate\\nHOSTLET_OK');
}
`, { mode: 0o755 });
  const f = await testHost(home);
  t.after(() => f.close());
  const local = client(f.host.url, f.host.url);
  const status = async () => (await local.read('/api/remote')).json();
  const settled = async () => {
    for (let n = 0; n < 100; n++) {
      const s = await status();
      if (s.server || s.deploying?.error) return s;
      await wait(50);
    }
    return status();
  };
  assert.equal((await local.read('/api/remote/server', 'POST', { command: 'ssh box; id' })).status, 400);
  // A fresh install has no plugin data directory yet, and ssh runs there.
  rmSync(dir, { recursive: true, force: true });
  writeFileSync(join(ctl, 'busy'), '');
  assert.equal((await local.read('/api/remote/server', 'POST', { command: 'ssh box' })).status, 200);
  assert.match((await settled()).deploying.error, /80 或 443/);
  unlinkSync(join(ctl, 'busy'));
  writeFileSync(join(ctl, 'slow'), '');
  assert.equal((await local.read('/api/remote/server', 'POST', { command: 'ssh box' })).status, 200);
  assert.equal((await local.read(channel, 'POST', { kind: 'server' })).status, 409, 'no start while deploying');
  assert.equal((await local.read('/api/remote/server', 'POST', { command: 'ssh box' })).status, 409, 'one deployment at a time');
  const ready = await settled();
  unlinkSync(join(ctl, 'slow'));
  assert.match(ready.server.hostname, /^h-[0-9a-f]{6}\.203-0-113-9\.sslip\.io$/);
  const remote = (await local.read(channel, 'POST', { kind: 'server' }));
  assert.equal(remote.status, 200, remote.text);
  const running = await status();
  assert.equal(running.origin, 'https://' + ready.server.hostname);
  const forwarded = () => readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line) as string[])
    .find(args => args.includes('-R'));
  for (let n = 0; n < 100 && !forwarded(); n++) await wait(50);
  const forward = forwarded()!;
  assert.match(forward[forward.indexOf('-R') + 1]!, new RegExp('^127\\.0\\.0\\.1:\\d+:127\\.0\\.0\\.1:' + running.port + '$'));
  assert.equal(forward.at(-1), 'box');
  assert.ok(forward.includes('BatchMode=yes') && forward.includes('ExitOnForwardFailure=yes'));
  assert.equal((await local.read('/api/remote/server', 'DELETE')).status, 409, 'the server in use stays');
  assert.equal((await local.read(stop, 'POST', {})).status, 200);
  assert.equal((await local.read('/api/remote/server', 'DELETE')).status, 200);
  assert.equal((await status()).server, undefined);
});

test('the server scripts are valid POSIX shell and check the certificate locally with a non-interactive apt', async () => {
  const source = readFileSync('src/plugins/remote-access/server.ts', 'utf8');
  for (const name of ['DEPLOY', 'UNDEPLOY']) {
    const script = new RegExp('const ' + name + ' = String\\.raw`([\\s\\S]*?)`;').exec(source)?.[1];
    assert.ok(script, name);
    execFileSync('sh', ['-n'], { input: script });
  }
  assert.match(source, /--resolve "\$host:443:127\.0\.0\.1"/);
  assert.match(source, /\$SUDO env DEBIAN_FRONTEND=noninteractive apt-get/);
  assert.match(source, /command -v ss >\/dev\/null 2>&1 \|\| \{ say "ERROR ss"/, 'a missing ss is not read as free ports');
  assert.match(source, /\$SUDO grep -qF 'import/);
  assert.ok(source.indexOf('ERROR ports') < source.indexOf('STEP install'), 'ports are checked before installing');
});

test('a LAN channel serves plain HTTP on a local address and pairs without a Secure cookie', integration, async t => {
  const { lanAddresses } = await import('../src/plugins/remote-access/channels.ts');
  const address = lanAddresses()[0]?.address;
  if (!address) return t.skip('no LAN address on this machine');
  const { home } = await fixture(t);
  const f = await testHost(home);
  t.after(() => f.close());
  const local = client(f.host.url, f.host.url);
  assert.equal((await local.read(channel, 'POST', { kind: 'lan', address: '198.51.100.7' })).status, 409);
  assert.equal((await local.read(channel, 'POST', { kind: 'lan', address })).status, 200);
  const origin = (await local.read('/api/remote')).json().origin as string;
  assert.equal(origin, 'http://' + address + ':' + new URL(origin).port);
  const phone = client(origin, origin);
  const { code } = await local.start();
  const paired = await phone.pair(code);
  assert.equal(paired.status, 200, paired.text);
  assert.doesNotMatch(paired.cookie!, /Secure/);
  assert.equal((await client(origin, origin, paired.cookie!.split(';')[0]).read('/api/devices')).status, 200);
  assert.equal((await local.read(stop, 'POST', {})).status, 200);
});

test('stopping the plugin cancels a deployment in progress', integration, async t => {
  const { home, bin } = await fixture(t);
  const ctl = testDirectory('ssh-stop-');
  writeFileSync(join(bin, 'ssh'), `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === '-G') console.log('hostname 203.0.113.9');
else if (args.at(-1).includes('base64')) {
  fs.writeFileSync(${JSON.stringify(join(ctl, 'started'))}, '');
  setTimeout(() => fs.writeFileSync(${JSON.stringify(join(ctl, 'finished'))}, ''), 3000);
}
`, { mode: 0o755 });
  const f = await testHost(home);
  const local = client(f.host.url, f.host.url);
  assert.equal((await local.read('/api/remote/server', 'POST', { command: 'ssh box' })).status, 200);
  for (let n = 0; n < 100 && !existsSync(join(ctl, 'started')); n++) await wait(50);
  assert.ok(existsSync(join(ctl, 'started')));
  await f.close();
  await wait(3500);
  assert.equal(existsSync(join(ctl, 'finished')), false, 'the deploy ssh was ended with the plugin');
});

test('re-pairing with the same clientId on the same origin replaces the previous device and disconnects its stream', integration, async t => {
  const { f, url, local, phone } = await started(t);
  t.after(() => f.close());

  const first = await phone.read('/api/pair', 'POST', { code: (await local.start()).code, name: 'iPhone', clientId: 'phone-alpha-1234' });
  assert.equal(first.status, 200, first.text);
  const firstId = first.json().deviceId as string;
  const firstCookie = first.cookie!.split(';')[0]!;

  // Open an SSE stream with the first credential; re-pairing with the same clientId must close it.
  const stream = await client(url, remote, firstCookie).open('/api/events');
  assert.equal(stream.statusCode, 200);
  stream.resume();
  const closed = new Promise<void>(resolve => stream.once('end', resolve));

  // A second distinct phone stays separate.
  const other = await phone.read('/api/pair', 'POST', { code: (await local.start()).code, name: 'iPhone', clientId: 'phone-beta-5678' });
  assert.equal(other.status, 200, other.text);
  const otherId = other.json().deviceId as string;

  // Re-pair the first phone on the same origin: old record is replaced, old credential rejected, stream ends.
  const second = await phone.read('/api/pair', 'POST', { code: (await local.start()).code, name: 'iPhone', clientId: 'phone-alpha-1234' });
  assert.equal(second.status, 200, second.text);
  const secondId = second.json().deviceId as string;
  assert.notEqual(secondId, firstId);
  await closed;

  assert.equal((await client(url, remote, firstCookie).read('/api/devices')).status, 401);
  assert.equal((await client(url, remote, second.cookie!.split(';')[0]!).read('/api/devices')).status, 200);
  assert.equal((await client(url, remote, other.cookie!.split(';')[0]!).read('/api/devices')).status, 200);

  const listed = (await local.read('/api/devices')).json().devices as Array<Record<string, unknown>>;
  assert.deepEqual(listed.map(d => d.id).sort(), [otherId, secondId].sort());
  for (const item of listed) assert.equal('clientId' in item, false, 'internal clientId is not exposed in device list');
});

test('gateway serves cacheable opaque PWA icons and manifest before and after pairing, while keeping dynamic responses no-store', integration, async t => {
  const { f, url, local, phone } = await started(t);
  t.after(() => f.close());

  const iconBytes = readFileSync(join(import.meta.dirname, '../console/apple-touch-icon.png'));
  // PNG IHDR: bytes 16..20 width, 20..24 height, byte 25 color type (2 = truecolor RGB without alpha).
  assert.equal(iconBytes.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  assert.equal(iconBytes.readUInt32BE(16), 180);
  assert.equal(iconBytes.readUInt32BE(20), 180);
  assert.equal(iconBytes[25], 2, 'apple-touch-icon.png must be opaque RGB without alpha transparency');

  assert.match(readFileSync(join(import.meta.dirname, '../console/index.html'), 'utf8'),
    /<link rel="apple-touch-icon" sizes="180x180" href="\/apple-touch-icon\.png\?v=3">/);
  assert.match((await phone.read('/pair')).text,
    /<link rel="apple-touch-icon" sizes="180x180" href="\/apple-touch-icon\.png\?v=3">/);

  const checkCacheable = async (c: ReturnType<typeof client>, path: string, expectedType: string) => {
    const get = await c.open(path);
    const chunks: Buffer[] = [];
    for await (const chunk of get) chunks.push(Buffer.from(chunk));
    assert.equal(get.statusCode, 200, path);
    assert.equal(get.headers['cache-control'], 'public, max-age=3600', path);
    assert.equal(get.headers['content-type'], expectedType, path);
    assert.equal(get.headers['set-cookie'], undefined, path);
    assert.equal(Number(get.headers['content-length']), Buffer.concat(chunks).length, path);

    const head = await c.open(path, 'HEAD');
    const headChunks: Buffer[] = [];
    for await (const chunk of head) headChunks.push(Buffer.from(chunk));
    assert.equal(head.statusCode, 200, 'HEAD ' + path);
    assert.equal(head.headers['cache-control'], 'public, max-age=3600', 'HEAD ' + path);
    assert.equal(Number(head.headers['content-length']), Buffer.concat(chunks).length, 'HEAD ' + path);
    assert.equal(Buffer.concat(headChunks).length, 0, 'HEAD ' + path);
  };

  for (const [path, mime] of [
    ['/apple-touch-icon.png?v=3', 'image/png'],
    ['/icon-192.png', 'image/png'],
    ['/icon-512.png', 'image/png'],
    ['/favicon.svg', 'image/svg+xml'],
    ['/manifest.webmanifest', 'application/manifest+json'],
  ] as const) {
    await checkCacheable(phone, path, mime);
  }

  const pairRes = await phone.open('/pair');
  pairRes.resume();
  assert.equal(pairRes.headers['cache-control'], 'no-store');

  const pairedRes = await phone.pair((await local.start()).code);
  assert.equal(pairedRes.status, 200);
  const paired = client(url, remote, pairedRes.cookie!.split(';')[0]!);
  await checkCacheable(paired, '/apple-touch-icon.png?v=3', 'image/png');
  await checkCacheable(paired, '/manifest.webmanifest', 'application/manifest+json');

  const apiRes = await paired.open('/api/devices');
  apiRes.resume();
  assert.equal(apiRes.statusCode, 200);
  assert.equal(apiRes.headers['cache-control'], 'no-store');
});

test('port holders are named from ss output', async () => {
  const { holders } = await import('../src/plugins/remote-access/server.ts');
  const out = 'HOSTLET_ERROR ports\nLISTEN 0 511 0.0.0.0:80 0.0.0.0:* users:(("nginx",pid=1,fd=5),("nginx",pid=2,fd=5))\nLISTEN 0 511 [::]:443 [::]:* users:(("nginx",pid=1,fd=8))';
  assert.equal(holders(out), 'nginx');
  assert.equal(holders('HOSTLET_ERROR ports'), '');
});

test('a server with its own proxy is attached without changing it, forwarded, and forgotten without SSH', integration, async t => {
  const { home, bin } = await fixture(t);
  const ctl = testDirectory('ssh-attach-');
  const log = join(ctl, 'calls');
  writeFileSync(join(bin, 'ssh'), `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + '\\n');
const cmd = args.at(-1);
if (args.includes('-R')) setInterval(() => {}, 10000);
else if (cmd === 'true') process.exitCode = 0;
else if (cmd.includes('base64')) {
  if (cmd.includes(' 24999')) { console.log('HOSTLET_ERROR busy'); process.exitCode = 3; }
  else console.log('HOSTLET_OK');
}
`, { mode: 0o755 });
  const f = await testHost(home);
  t.after(() => f.close());
  const local = client(f.host.url, f.host.url);
  const attach = (body: Record<string, unknown>) => local.read('/api/remote/server/attach', 'POST', body);
  assert.equal((await attach({ command: 'ssh box', hostname: 'hostlet.example.com', remotePort: 80 })).status, 400);
  assert.equal((await attach({ command: 'ssh box', hostname: 'https://x', remotePort: 24180 })).status, 400);
  assert.equal((await attach({ command: 'ssh box', hostname: 'hostlet.example.com', remotePort: 24999 })).status, 409);
  const ok = await attach({ command: 'ssh box', hostname: 'Hostlet.Example.com', remotePort: 24180 });
  assert.equal(ok.status, 200, ok.text);
  const status = async () => (await local.read('/api/remote')).json();
  assert.deepEqual((await status()).server, { command: 'ssh box', hostname: 'hostlet.example.com', remotePort: 24180, managed: false });
  assert.equal((await local.read(channel, 'POST', { kind: 'server' })).status, 200);
  assert.equal((await status()).origin, 'https://hostlet.example.com');
  const calls = () => readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line) as string[]);
  for (let n = 0; n < 100 && !calls().some(a => a.includes('-R')); n++) await wait(50);
  const forward = calls().find(a => a.includes('-R'))!;
  assert.match(forward[forward.indexOf('-R') + 1]!, /^127\.0\.0\.1:24180:127\.0\.0\.1:\d+$/);
  assert.equal((await local.read(stop, 'POST', {})).status, 200);
  const before = calls().length;
  assert.equal((await local.read('/api/remote/server', 'DELETE')).status, 200);
  assert.equal(calls().length, before, 'forgetting an attached server runs nothing on it');
  assert.equal((await status()).server, undefined);
});

test('existing-proxy attach accepts public IPv4 and custom HTTPS ports, rejects private IPs and pairs over non-443 origins', integration, async t => {
  const { publicHost } = await import('../src/plugins/remote-access/server.ts');
  const { hostname } = await import('../src/plugins/remote-access/cloudflare-zone.ts');
  assert.equal(publicHost('Hostlet.Example.com', hostname), 'hostlet.example.com');
  assert.equal(publicHost('hostlet.example.com:443', hostname), 'hostlet.example.com');
  assert.equal(publicHost('hostlet.example.com:8443', hostname), 'hostlet.example.com:8443');
  assert.equal(publicHost('59.110.94.180', hostname), '59.110.94.180');
  assert.equal(publicHost('59.110.94.180:443', hostname), '59.110.94.180');
  assert.equal(publicHost('59.110.94.180:8443', hostname), '59.110.94.180:8443');
  for (const bad of ['', '127.0.0.1:8443', '10.0.0.1', '192.168.1.2:8443', '172.16.0.1', '0.0.0.0:8443',
    'https://59.110.94.180:8443', '59.110.94.180:0', '59.110.94.180:65536', '59.110.94.180:abc', '59.110.94.180:',
    'hostlet.example.com/path', '[::1]:8443']) {
    assert.throws(() => publicHost(bad, hostname), { status: 400 }, bad);
  }

  const { home, bin, url } = await fixture(t);
  writeFileSync(join(bin, 'ssh'), `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes('-R')) setInterval(() => {}, 10000);
else if (args.at(-1) === 'true') process.exitCode = 0;
else if (args.at(-1)?.includes('base64')) console.log('HOSTLET_OK');
`, { mode: 0o755 });
  const f = await testHost(home);
  t.after(() => f.close());
  const local = client(f.host.url, f.host.url);
  const attach = (body: Record<string, unknown>) => local.read('/api/remote/server/attach', 'POST', body);
  assert.equal((await attach({ command: 'ssh box', hostname: '127.0.0.1:8443', remotePort: 24180 })).status, 400);
  const ok = await attach({ command: 'ssh box', hostname: '59.110.94.180:8443', remotePort: 24180 });
  assert.equal(ok.status, 200, ok.text);
  assert.equal((await local.read(channel, 'POST', { kind: 'server' })).status, 200);
  const ipOrigin = 'https://59.110.94.180:8443';
  assert.equal((await local.read('/api/remote')).json().origin, ipOrigin);

  const phone = client(url, ipOrigin);
  assert.equal((await phone.read('/pair')).status, 200);
  const startedPair = await local.start();
  assert.equal(startedPair.url, ipOrigin + '/pair');
  const pairedRes = await phone.pair(startedPair.code);
  assert.equal(pairedRes.status, 200, pairedRes.text);
  assert.match(pairedRes.cookie!, /; Secure;/);
  const paired = client(url, ipOrigin, pairedRes.cookie!.split(';')[0]!);
  assert.equal((await paired.read('/api/console/about')).status, 200);
});

test('existing-proxy sites are read from nginx -T and Caddy JSON: HTTPS sites forwarding to a loopback port', async () => {
  const { nginxSites, caddySites, readInspect } = await import('../src/plugins/remote-access/server.ts');
  const nginx = `# configuration file /etc/nginx/nginx.conf:
http {
  upstream hl { server 127.0.0.1:24190; }
  server { listen 80; server_name a.example.com; return 301 https://$host$request_uri; }
  server {
    listen 443 ssl; listen [::]:443 ssl;
    server_name a.example.com www.a.example.com;
    location / { proxy_pass http://127.0.0.1:24180; proxy_buffering off; }
  }
  server { listen 8443 ssl; server_name _; location / { proxy_pass http://hl; } }
  server { listen 443 ssl; server_name blog.example.com; location / { proxy_pass http://10.0.0.5:8080; } }
}`;
  assert.deepEqual(nginxSites(nginx), [
    { host: 'a.example.com', port: 443, upstream: 24180 },
    { host: '', port: 8443, upstream: 24190 },
  ]);
  const caddy = { apps: { http: { servers: {
    srv0: { listen: [':8443'], routes: [{ match: [{ host: ['59.110.94.180'] }],
      handle: [{ handler: 'subroute', routes: [{ handle: [{ handler: 'reverse_proxy', flush_interval: -1, upstreams: [{ dial: '127.0.0.1:24180' }] }] }] }] }] },
    srv1: { listen: [':80'], routes: [{ handle: [{ handler: 'static_response' }] }] },
  } } } };
  assert.deepEqual(caddySites(caddy), [{ host: '59.110.94.180', port: 8443, upstream: 24180 }]);
  caddy.apps.http.servers.srv0.listen = [':8443', '[::]:8443'];
  assert.deepEqual(caddySites(caddy), [{ host: '59.110.94.180', port: 8443, upstream: 24180 }], 'one site per port, whatever the bind address');
  const read = readInspect(['HOSTLET_SECTION listen', '0.0.0.0:22', '[::]:443', '127.0.0.1:24190',
    'HOSTLET_SECTION nginx', nginx, 'HOSTLET_SECTION caddy', JSON.stringify(caddy), 'HOSTLET_SECTION caddy', '', 'HOSTLET_SECTION end'].join('\n'));
  assert.deepEqual([...read.listening].sort(), [22, 24190, 443]);
  assert.equal(read.sites.length, 3);
});

test('existing-proxy attach fills a blank address and port from the proxy, or offers the public IP and a free port', integration, async t => {
  const { home, bin } = await fixture(t);
  const ctl = testDirectory('ssh-inspect-');
  const mode = join(ctl, 'mode');
  writeFileSync(mode, 'found');
  writeFileSync(join(bin, 'ssh'), `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const cmd = args.at(-1);
if (args[0] === '-G') console.log('user root\\nhostname 59.110.94.180\\nport 22');
else if (args.includes('-R')) setInterval(() => {}, 10000);
else if (cmd === 'true') process.exitCode = 0;
else if (cmd.includes('base64')) {
  const script = Buffer.from(cmd.split(' ')[2], 'base64').toString();
  if (!script.includes('HOSTLET_SECTION')) console.log('HOSTLET_OK');
  else {
    console.log('HOSTLET_SECTION listen\\n0.0.0.0:22\\n0.0.0.0:8443');
    if (fs.readFileSync(${JSON.stringify(mode)}, 'utf8') === 'found') {
      console.log('HOSTLET_SECTION caddy');
      console.log(JSON.stringify({ apps: { http: { servers: { s: { listen: [':8443'], routes: [{ match: [{ host: ['59.110.94.180'] }],
        handle: [{ handler: 'reverse_proxy', upstreams: [{ dial: '127.0.0.1:24180' }] }] }] } } } } }));
    }
    console.log('HOSTLET_SECTION end');
  }
}
`, { mode: 0o755 });
  const f = await testHost(home);
  t.after(() => f.close());
  const local = client(f.host.url, f.host.url);
  const inspected = await local.read('/api/remote/server/inspect', 'POST', { command: 'ssh box' });
  assert.equal(inspected.status, 200, inspected.text);
  assert.deepEqual({ ...inspected.json(), sites: undefined },
    { hostname: '59.110.94.180:8443', remotePort: 24180, detected: true, sites: undefined });

  const found = await local.read('/api/remote/server/attach', 'POST', { command: 'ssh box' });
  assert.equal(found.status, 200, found.text);
  assert.deepEqual(found.json(), { hostname: '59.110.94.180:8443', remotePort: 24180, detected: true });
  assert.equal((await local.read('/api/remote/server', 'DELETE')).status, 200);

  writeFileSync(mode, 'none');
  const missing = await local.read('/api/remote/server/attach', 'POST', { command: 'ssh box' });
  assert.equal(missing.status, 200, missing.text);
  const body = missing.json();
  assert.equal(body.hostname, '59.110.94.180');
  assert.equal(body.detected, false);
  assert.ok(body.remotePort >= 20000 && body.remotePort < 30000, String(body.remotePort));
  assert.deepEqual((await local.read('/api/remote')).json().server,
    { command: 'ssh box', hostname: '59.110.94.180', remotePort: body.remotePort, managed: false });
});

test('the SSH inspection keeps one command in flight and ignores stale results after leaving settings', async t => {
  Object.defineProperty(globalThis, 'document', { configurable: true, value: { getElementById: () => null } });
  t.after(() => { Reflect.deleteProperty(globalThis, 'document'); });
  const view = (await import(new URL('../src/plugins/remote-access/console/view.mjs', import.meta.url).href)).default;
  let shown = true;
  const calls: string[] = [], errors: unknown[] = [];
  const reads = [Promise.withResolvers(), Promise.withResolvers(), Promise.withResolvers()];
  const page = view({
    t: (key: string) => key, shown: () => shown, signal: new AbortController().signal,
    render() {}, drawSoon() {}, toast() {}, fail(error: unknown) { errors.push(error); },
    request(method: string, path: string, body: { command: string }) {
      if (path === '/api/remote') return { channel: { kind: 'server' } };
      if (path === '/api/devices') return { devices: [] };
      assert.equal(path, '/api/remote/server/inspect');
      assert.equal(method, 'POST');
      calls.push(body.command);
      return reads[calls.length - 1]!.promise;
    },
  });
  async function enter() {
    shown = true;
    await page.update();
    page.actions.serverMode({ v: 'attach' });
  }
  await enter();
  const first = page.actions.inspectSsh({ v: 'ssh example' });
  await page.actions.inspectSsh({ v: 'ssh second' });
  await page.actions.attach();
  assert.deepEqual(calls, ['ssh example']);
  const model = page.models.main;
  assert.deepEqual([model().ssh, model().proxyReading, model().attachBusy], ['ssh example', true, true]);
  reads[0]!.reject(new Error('connection closed'));
  await first;
  assert.equal(errors.length, 1);
  assert.deepEqual([model().ssh, model().proxyReading, model().attachBusy], ['ssh example', false, false]);

  const old = page.actions.inspectSsh({ v: 'ssh example' });
  shown = false;
  page.update();
  await enter();
  const current = page.actions.inspectSsh({ v: 'ssh example' });
  reads[1]!.resolve({ hostname: 'old.test', remotePort: 1234 });
  await old;
  assert.deepEqual([model().proxyHost, model().proxyReading], ['', true]);
  reads[2]!.resolve({ hostname: 'new.test', remotePort: 2345 });
  await current;
  assert.deepEqual([model().proxyHost, model().proxyPort, model().attachBusy], ['new.test', '2345', false]);
});

test('console serves content-hashed, compressed, privately cacheable CSS/JS bundles over gateway and localhost', integration, async t => {
  const { f, local, phone, url } = await started(t);
  t.after(() => f.close());

  async function rawGet(target: ReturnType<typeof client>, path: string, method = 'GET', headers: Record<string, string> = {}) {
    const res = await target.open(path, method, undefined, headers);
    const chunks: Buffer[] = [];
    for await (const chunk of res) chunks.push(Buffer.from(chunk));
    return { status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) };
  }

  // Pair a phone over the gateway.
  const startedPair = (await local.read('/api/devices/pair-start', 'POST', {})).json();
  const pairedRes = await phone.read('/api/pair', 'POST', { code: startedPair.code, name: 'iPhone', clientId: 'bundle-client-01' });
  assert.equal(pairedRes.status, 200, pairedRes.text);
  const authed = client(url, remote, pairedRes.cookie!.split(';')[0]!);

  // Authenticated gateway HTML preserves no-store and collapses template assets to 2 content-hashed bundles.
  const htmlRes = await rawGet(authed, '/');
  assert.equal(htmlRes.status, 200);
  assert.equal(htmlRes.headers['cache-control'], 'no-store');
  const html = htmlRes.body.toString('utf8');
  const tpl = html.match(/<template id="console-assets">([\s\S]*?)<\/template>/)?.[1] ?? '';
  const cssPath = tpl.match(/<link rel="stylesheet" href="(\/assets\/console\.[0-9a-f]{12}\.css)">/)?.[1];
  const jsPath = tpl.match(/<script src="(\/assets\/console\.[0-9a-f]{12}\.js)"><\/script>/)?.[1];
  assert.ok(cssPath && jsPath, 'bundled HTML must reference content-hashed CSS and JS bundles');
  assert.equal(tpl.trim().split('\n').filter(Boolean).length, 2);

  // Unauthenticated gateway requests to bundles are rejected with 401; /index.html still serves public shell.
  assert.equal((await rawGet(phone, jsPath)).status, 401);
  assert.equal((await rawGet(phone, cssPath)).status, 401);
  const unauthedIndex = await rawGet(phone, '/index.html');
  assert.equal(unauthedIndex.status, 200);
  assert.equal(unauthedIndex.headers['cache-control'], 'no-store');

  // Authenticated bundles are compressed, privately cacheable (immutable), and support 304 + HEAD.
  const identityJs = await rawGet(authed, jsPath, 'GET', { 'accept-encoding': 'identity' });
  assert.equal(identityJs.status, 200);
  assert.equal(identityJs.headers['cache-control'], 'private, max-age=31536000, immutable');
  assert.equal(identityJs.headers['vary'], 'accept-encoding');
  assert.equal(identityJs.headers['x-content-type-options'], 'nosniff');
  assert.equal(identityJs.headers['content-encoding'], undefined);

  const gzJs = await rawGet(authed, jsPath, 'GET', { 'accept-encoding': 'gzip' });
  assert.equal(gzJs.status, 200);
  assert.equal(gzJs.headers['content-encoding'], 'gzip');
  assert.equal(gzJs.headers['cache-control'], 'private, max-age=31536000, immutable');
  assert.ok(gzJs.body.length < identityJs.body.length / 2, 'gzip shrinks JS bundle substantially');
  assert.deepEqual(gunzipSync(gzJs.body), identityJs.body);

  const brJs = await rawGet(authed, jsPath, 'GET', { 'accept-encoding': 'br, gzip' });
  assert.equal(brJs.status, 200);
  assert.equal(brJs.headers['content-encoding'], 'br');
  assert.deepEqual(brotliDecompressSync(brJs.body), identityJs.body);
  assert.ok(brJs.headers['etag']);

  // Weighted and wildcard Accept-Encoding per RFC 9110 §12.5.3, plus 406 when all encodings are excluded.
  const weightedGz = await rawGet(authed, jsPath, 'GET', { 'accept-encoding': 'gzip;q=1, br;q=0.1' });
  assert.equal(weightedGz.status, 200);
  assert.equal(weightedGz.headers['content-encoding'], 'gzip');
  const wildcardBr = await rawGet(authed, jsPath, 'GET', { 'accept-encoding': 'identity;q=0, *;q=1' });
  assert.equal(wildcardBr.status, 200);
  assert.equal(wildcardBr.headers['content-encoding'], 'br');
  const rejected = await rawGet(authed, jsPath, 'GET', { 'accept-encoding': 'br;q=0, gzip;q=0, identity;q=0' });
  assert.equal(rejected.status, 406);
  assert.equal(rejected.headers['vary'], 'accept-encoding');

  // ETag conditional request returns 304 Not Modified with empty body.
  const notModified = await rawGet(authed, jsPath, 'GET', { 'accept-encoding': 'br', 'if-none-match': String(brJs.headers['etag']) });
  assert.equal(notModified.status, 304);
  assert.equal(notModified.body.length, 0);

  // HEAD on CSS bundle returns 200 with content-length and empty body.
  const headCss = await rawGet(authed, cssPath, 'HEAD', { 'accept-encoding': 'gzip' });
  assert.equal(headCss.status, 200);
  assert.equal(headCss.body.length, 0);
  assert.ok(Number(headCss.headers['content-length']) > 0);

  // Unknown bundle hash returns 404.
  assert.equal((await rawGet(authed, '/assets/console.000000000000.js')).status, 404);

  // Localhost serves bundled HTML with no-cache, and ?raw=1 serves raw unbundled index.html for debugging.
  const localHtml = await rawGet(local, '/');
  assert.equal(localHtml.status, 200);
  assert.equal(localHtml.headers['cache-control'], 'no-cache');
  assert.match(localHtml.body.toString('utf8'), /\/assets\/console\.[0-9a-f]{12}\.js/);

  const rawHtml = await rawGet(local, '/?raw=1');
  assert.equal(rawHtml.status, 200);
  assert.match(rawHtml.body.toString('utf8'), /\/pdl\/engine\/core\.js/);
});

test('connect and remove dialogs wait for the channel request and keep its refusal', async t => {
  Object.defineProperty(globalThis, 'document', { configurable: true, value: { getElementById: () => null } });
  t.after(() => { Reflect.deleteProperty(globalThis, 'document'); });
  const view = (await import(new URL('../src/plugins/remote-access/console/view.mjs', import.meta.url).href)).default;
  const dialogs: Array<{ on: () => unknown }> = [], errors: unknown[] = [];
  const pending = new Map<string, PromiseWithResolvers<unknown>>();
  const page = view({
    t: (key: string) => key, shown: () => true, signal: new AbortController().signal,
    render() {}, drawSoon() {}, toast() {}, fail(error: unknown) { errors.push(error); },
    dialog(spec: { on: () => unknown }) { dialogs.push(spec); },
    request(method: string, path: string) {
      if (path === '/api/remote') return { channel: { kind: 'named' } };
      if (path === '/api/devices') return { devices: [] };
      const call = Promise.withResolvers<unknown>();
      pending.set(method + ' ' + path, call);
      return call.promise;
    },
  });
  await page.update();
  for (const [open, key] of [
    [() => page.actions.use({ hostname: 'a.example.com' }), 'POST /api/remote/start'],
    [() => page.actions.remove({ hostname: 'b.example.com' }), 'POST /api/remote/remove'],
  ] as const) {
    open();
    const settled = Promise.resolve(dialogs.at(-1)!.on()).then(() => 'resolved', (error: Error) => 'rejected: ' + error.message);
    let early = '';
    void settled.then(v => { early = v; });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(early, '', key + ': the dialog is still waiting for the host to answer');
    pending.get(key)!.reject(new Error('refused'));
    assert.equal(await settled, 'rejected: refused', key + ': the refusal goes back to the dialog');
  }
  assert.deepEqual(errors, [], 'a refusal is shown in the dialog, not as a passing toast');
});

test('remote-access declares phone icon, full description and caution, and bounds member diagnostics and logs', integration, async t => {
  const { home, dir, bin } = await fixture(t);
  const ctl = testDirectory('meta-ctl-');
  const mode = join(ctl, 'mode');
  writeFileSync(mode, 'ports');
  const savedServer = { kind: 'server', command: 'ssh -i ~/.ssh/custom_key root@59.110.94.180', remotePort: 42000, hostname: 'demo.invalid', managed: false };
  writeFileSync(join(dir, 'channel.json'), JSON.stringify({ enabled: false, server: savedServer, channel: savedServer }));
  writeFileSync(join(bin, 'ssh'), `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const cur = fs.readFileSync(${JSON.stringify(mode)}, 'utf8');
if (args[0] === '-G') console.log('user root\\nhostname 59.110.94.180\\nport 22');
else if (args.at(-1) === 'true') {
  if (cur === 'stderr') { console.error('DISPLAY_ONLY_DIAGNOSTIC_MARKER'); process.exitCode = 1; }
  else if (cur === 'auth') { console.error('root@59.110.94.180: Permission denied (publickey).'); process.exitCode = 255; }
  else process.exitCode = 0;
} else {
  console.log('HOSTLET_ERROR ports');
  console.log('LISTEN 0 511 0.0.0.0:443 0.0.0.0:* users:(("nginx",pid=123,fd=6))');
  process.exitCode = 12;
}
`, { mode: 0o755 });
  const f = await testHost(home);
  const logs: string[] = [];
  const unset = setLogWriter(line => { if (line.includes('[remote-access]')) logs.push(line); });
  t.after(async () => { unset(); await f.close(); });
  const local = client(f.host.url, f.host.url);

  const plugins = (await local.read('/api/plugins')).json() as { name: string; icon?: string; about?: string; caution?: string }[];
  const self = plugins.find(p => p.name === 'remote-access');
  const detail = (await local.read('/api/plugins/remote-access')).json() as { icon?: string; about?: string; caution?: string };
  assert.ok(self);
  for (const view of [self, detail]) {
    assert.equal(view.icon, 'phone');
    assert.ok(view.about && view.about.includes('Cloudflare') && view.about.includes('局域网') && view.about.includes('公网服务器') && view.about.includes('PWA'));
    assert.ok(view.about.includes('完整机主权限'), 'plugin description must preserve the full-owner-permission notice');
    assert.ok(view.caution && view.caution.includes('断开'));
  }

  const entry = f.host.runtime.get('entry');
  const member = f.members.save({ name: 'Helper', handle: 'helper', adapter: 'echo' });
  const topicId = f.topics.create({ title: 'Help' }).id;

  // Owner console still gets saved SSH command for form prefill; member summary omits both channel.command and server.command.
  const ownerInitial = (await local.read('/api/remote')).json() as { channel?: Record<string, unknown>; server?: Record<string, unknown> };
  assert.equal(ownerInitial.server?.command, savedServer.command);
  assert.equal(ownerInitial.channel?.command, savedServer.command);
  const memberInitial = await entry.invoke('remote.status', {}, { member, topicId }) as { channel?: Record<string, unknown>; server?: Record<string, unknown> };
  assert.equal('command' in (memberInitial.channel ?? {}), false);
  assert.equal('command' in (memberInitial.server ?? {}), false);
  assert.equal(memberInitial.server?.hostname, 'demo.invalid');
  assert.equal(memberInitial.server?.remotePort, 42000);

  // 1. Actionable structured failure (port held by nginx) reaches both member diagnostic and log.
  assert.equal((await local.read('/api/remote/server', 'POST', { command: 'ssh box' })).status, 200);
  let status: { deploying?: { step: string; error: string } } = {};
  for (let i = 0; i < 40; i++) {
    status = await entry.invoke('remote.status', {}, { member, topicId }) as typeof status;
    if (status.deploying?.error) break;
    await wait(50);
  }
  assert.match(status.deploying?.error ?? '', /nginx/);
  assert.ok(logs.some(line => line.includes('nginx')));

  // 2. Unrecognized SSH stderr never leaks raw process output into member diagnostic or host log.
  writeFileSync(mode, 'stderr');
  logs.length = 0;
  assert.equal((await local.read('/api/remote/server', 'POST', { command: 'ssh box' })).status, 200);
  status = {};
  for (let i = 0; i < 40; i++) {
    status = await entry.invoke('remote.status', {}, { member, topicId }) as typeof status;
    if (status.deploying?.error) break;
    await wait(50);
  }
  assert.match(status.deploying?.error ?? '', /退出码 1/);
  assert.equal(JSON.stringify(status).includes('DISPLAY_ONLY_DIAGNOSTIC_MARKER'), false);
  assert.ok(logs.some(line => line.includes('退出码 1')));
  assert.equal(logs.some(line => line.includes('DISPLAY_ONLY_DIAGNOSTIC_MARKER')), false);
  // Owner console still gets the raw SSH reason for interactive debugging.
  const ownerStderr = (await local.read('/api/remote')).json() as { deploying?: { error: string } };
  assert.match(ownerStderr.deploying?.error ?? '', /DISPLAY_ONLY_DIAGNOSTIC_MARKER/);

  // 3. Recognized SSH auth failure produces an actionable sanitized diagnostic without leaking raw user@host.
  writeFileSync(mode, 'auth');
  assert.equal((await local.read('/api/remote/server', 'POST', { command: 'ssh box' })).status, 200);
  status = {};
  for (let i = 0; i < 40; i++) {
    status = await entry.invoke('remote.status', {}, { member, topicId }) as typeof status;
    if (status.deploying?.error) break;
    await wait(50);
  }
  assert.match(status.deploying?.error ?? '', /认证被拒/);
  assert.equal(status.deploying?.error.includes('59.110.94.180'), false);

  // Mutating remote operations remain closed to members.
  await assert.rejects(entry.invoke('remote.server_deploy', { command: 'ssh box' }, { member, topicId }), { status: 403 });
  await assert.rejects(entry.invoke('remote.stop', {}, { member, topicId }), { status: 403 });
});
