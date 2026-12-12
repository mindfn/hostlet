import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { request, type IncomingMessage } from 'node:http';
import { networkInterfaces } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { testDirectory, testHost } from './helpers.ts';

const remote = 'https://pair.test';
const other = 'https://second.test:8443';
function fixture() {
  const dir = testDirectory('devices-');
  writeFileSync(join(dir, '.env'), `HOSTLET_ORIGINS=${remote}, ${other}/\n`);
  return dir;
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
  async function start(target = remote) {
    const res = await client(url, url).read('/api/devices/pair-start', 'POST', { origin: target });
    assert.equal(res.status, 200, res.text);
    return res.json();
  }
  const pair = (code: string) => read('/api/pair', 'POST', { code, name: 'Phone' });
  return { open, read, start, pair };
}

test('only a local page or a paired device reaches private routes and mounts', async t => {
  const f = await testHost(fixture());
  t.after(() => f.close());
  const url = f.host.url, local = client(url, url), phone = client(url);
  const entry = f.host.runtime.get('entry');
  writeFileSync(join(f.home, 'sample.txt'), 'private');
  entry.files('/content/', f.home, { userContent: true });
  entry.files('/plugin/', f.home);
  assert.equal((await local.read('/api/devices')).status, 200);
  for (const header of ['forwarded', 'x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'cf-connecting-ip', 'tailscale-user-login']) {
    assert.equal((await local.read('/api/devices', 'GET', undefined, { [header]: '' })).status, 401, header);
  }
  for (const path of ['/api/events', '/api/topics', '/mcp/hostlet', '/content/sample.txt', '/plugin/sample.txt', '/p/topic/0/']) {
    const res = await phone.read(path);
    assert.equal(res.status, 401, path);
    assert.equal(res.json().pair, true);
  }
  assert.match((await phone.read('/pair')).text, /id="code"/);
  for (const path of ['/', '/manifest.webmanifest', '/icon-192.png', '/app/pair.js', '/app/api.js', '/favicon.svg']) assert.equal((await phone.read(path)).status, 200, path);
  assert.equal((await phone.read('/api/devices', 'GET', undefined, { host: 'wrong.test' })).status, 403);
  assert.equal((await phone.read('/api/devices', 'GET', undefined, { host: 'pair.test:443' })).status, 401);
  for (const origin of ['http://pair.test', other, 'null', 'https://wrong.test']) {
    assert.equal((await phone.read('/api/pair', 'POST', {}, { origin })).status, 403);
  }
  assert.equal((await local.read('/api/devices/pair-start', 'POST', { origin: url })).status, 400);
  assert.equal((await local.read('/api/devices/pair-start', 'POST', { origin: remote }, { origin: remote })).status, 403);
  assert.equal((await phone.read('/mcp/hostlet', 'POST', {}, { authorization: 'Bearer fixture' })).status, 403);
  const member = f.members.save({ name: 'Member', handle: 'member', adapter: 'echo' });
  await assert.rejects(entry.invoke('devices.pair_start', { origin: remote }, { member, topicId: f.topics.create({ title: 'Test' }).id }), { status: 403 });

  const { code, expiresAt, url: link } = await phone.start();
  assert.match(code, /^[A-HJ-NP-Z2-9]{8}$/);
  assert.equal(link, remote + '/pair#' + code);
  assert.ok(expiresAt > Date.now());
  assert.equal((await client(url, other).pair(code)).status, 400);
  const res = await phone.pair(code);
  assert.equal(res.status, 200, res.text);
  assert.match(res.cookie!, /^hostlet_session=[\w-]{43}; HttpOnly; SameSite=Strict; Path=\/; Max-Age=7776000; Secure$/);
  assert.equal((await phone.pair(code)).status, 400);
  const cookie = res.cookie!.split(';')[0];
  const paired = client(url, remote, cookie);
  assert.equal((await paired.read('/content/sample.txt')).text, 'private');
  assert.equal((await paired.read('/api/topics', 'POST', { title: 'Paired' })).status, 200);
  assert.equal((await paired.read('/api/devices/pair-start', 'POST', { origin: remote })).status, 403);
  assert.equal((await paired.read('/api/topics/example/terminal/stream', 'POST', {})).status, 403);
  assert.equal((await paired.read('/mcp/hostlet', 'POST', {}, { authorization: 'Bearer fixture' })).status, 403);
  assert.equal((await client(url, other, cookie).read('/api/devices')).status, 401);
  const list = (await paired.read('/api/devices')).json();
  assert.equal(list.current, list.devices[0].id);
  assert.equal(list.devices[0].name, 'Phone');
  assert.equal(list.devices[0].lastOrigin, remote);
  assert.ok(!('hash' in list.devices[0]) && !('origins' in list));
  const saved = readFileSync(join(f.home, 'devices.json'), 'utf8');
  assert.match(JSON.parse(saved)[0].hash, /^[a-f0-9]{64}$/);
  assert.ok(!saved.includes(cookie.split('=')[1]) && !saved.includes(code));
});

test('replacement, five errors, timeout, sliding expiry, and a restart', async t => {
  const home = fixture();
  let f = await testHost(home);
  t.after(() => f.close());
  const phone = client(f.host.url);
  const first = await phone.start(), next = await phone.start();
  assert.equal((await phone.pair(first.code)).status, 400);
  for (let i = 0; i < 4; i++) assert.equal((await phone.pair('INVALID!')).status, 400);
  assert.equal((await phone.pair(next.code)).status, 400);
  const expired = await phone.start();
  let now = expired.expiresAt;
  const clock = t.mock.method(Date, 'now', () => now);
  assert.equal((await phone.pair(expired.code)).status, 400);
  const pending = await phone.start();
  for (let i = 0; i < 4; i++) await phone.pair('INVALID!');
  const cookie = (await phone.pair(pending.code)).cookie!.split(';')[0];
  const day = 86_400_000;
  now += 80 * day;
  const renewed = await client(f.host.url, remote, cookie).read('/api/devices');
  assert.match(renewed.cookie!, /Max-Age=7776000; Secure/);
  assert.equal(renewed.json().devices[0].lastSeenAt, now);
  await f.close(true);
  f = await testHost(home);
  const reopened = client(f.host.url, remote, cookie);
  now += 20 * day;
  assert.equal((await reopened.read('/api/devices')).status, 200);
  now += 90 * day;
  assert.equal((await reopened.read('/api/devices')).status, 401);
  clock.mock.restore();
});

test('revocation ends only the selected device streams and persists', { timeout: 15000 }, async t => {
  const home = fixture();
  let f = await testHost(home);
  t.after(() => f.close());
  async function connect() {
    const phone = client(f.host.url);
    const cookie = (await phone.pair((await phone.start()).code)).cookie!.split(';')[0];
    const paired = client(f.host.url, remote, cookie);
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
  assert.equal((await client(f.host.url, remote, one.cookie).read('/api/hooks')).status, 401);
});

test('wildcard bind exposes the LAN console shell and keeps the host tools on loopback', async t => {
  const home = fixture();
  writeFileSync(join(home, '.env'), 'HOSTLET_HOST=0.0.0.0\n');
  const f = await testHost(home);
  t.after(() => f.close());
  const url = f.host.url;
  assert.equal(new URL(url).hostname, '127.0.0.1');
  const origins: string[] = (await client(url, url).read('/api/devices')).json().origins;
  const lan = Object.values(networkInterfaces()).flat().find(a => a?.family === 'IPv4' && !a.internal);
  const origin = lan ? `http://${lan.address}:${new URL(url).port}` : origins[0];
  assert.ok(origins.includes(origin));
  if (lan) assert.equal((await client(origin, url).read('/api/devices')).status, 401, 'a non-loopback peer with a loopback Host is remote');
  const phone = client(lan ? origin : url, origin);
  assert.equal((await phone.read('/api/devices')).status, 401);
  const res = await phone.pair((await client(url).start(origin)).code);
  assert.equal(res.status, 200);
  assert.ok(!res.cookie!.includes('Secure'));
  assert.equal((await client(url, origin, res.cookie!.split(';')[0]).read('/api/devices')).status, 200);
});

test('binding one interface also gives the local console and member tools a loopback endpoint', async t => {
  const lan = Object.values(networkInterfaces()).flat().find(a => a?.family === 'IPv4' && !a.internal);
  if (!lan) return t.skip('no non-loopback IPv4 interface');
  const home = fixture();
  writeFileSync(join(home, '.env'), `HOSTLET_HOST=${lan.address}\n`);
  const f = await testHost(home);
  t.after(() => f.close());
  const url = f.host.url;
  const origin = `http://${lan.address}:${new URL(url).port}`;
  assert.equal(new URL(url).hostname, '127.0.0.1');
  assert.deepEqual((await client(url, url).read('/api/devices')).json().origins, [origin]);
  assert.equal((await client(origin, origin).read('/api/hooks')).status, 401);
  assert.equal((await client(url).start(origin)).url.startsWith(origin + '/pair#'), true);
});

test('only complete external HTTPS origins are accepted at startup', async () => {
  for (const value of ['http://pair.test', 'https://x.test/pair', 'https://*.test', 'https://a@b.test', 'https://localhost', 'no-scheme']) {
    const home = fixture();
    writeFileSync(join(home, '.env'), 'HOSTLET_ORIGINS=' + value + '\n');
    await assert.rejects(testHost(home), /HOSTLET_ORIGINS/);
  }
});
