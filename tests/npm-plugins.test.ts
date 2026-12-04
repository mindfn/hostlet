import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { test } from 'node:test';
import { tarArchive, testDirectory, testHost } from './helpers.ts';

const name = '@fixture/npm-fixture';
const pluginId = 'npm-fixture';
const first = '1.0.0-alpha.2';
const next = '1.0.0-alpha.10';
const json = (method: string, body: unknown) => ({
  method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
});
const sum = (file: Uint8Array) => 'sha512-' + createHash('sha512').update(file).digest('base64');

function npmFixture(version: string, { throws = false, manifestId = pluginId, includeVersion = true } = {}) {
  return tarArchive([
    ['package/package.json', JSON.stringify({ name, version, scripts: { preinstall: 'exit 2', prepare: 'exit 2' } })],
    ['package/plugin.yaml', `pluginId: ${manifestId}
${includeVersion ? `version: ${version}\n` : ''}configuration:
  - { key: note, kind: string }
  - { key: token, kind: secret }
`],
    ['package/index.mjs', `export default (home, ext) => ({
      name: '${manifestId}', needs: ['entry'], start(ctx) {
        ${throws ? "throw new Error('fixture start failed');" : ''}
        ctx.effect(ctx.get('entry').route('GET', '/api/plugins/${manifestId}/state', () =>
          ({ version: '${version}', note: ext.config.get('note'), hasToken: !!ext.secrets.get('token') })));
      }
    });`],
  ]);
}

test('npm plugins use the configured scope registry, verify archives and keep data on confirmed hot upgrades', async (t) => {
  const files = new Map([
    [first, npmFixture(first, { includeVersion: false })], [next, npmFixture(next)],
    ['1.0.0', npmFixture('1.0.0', { throws: true })], ['1.0.1', npmFixture('1.0.1', { manifestId: 'different' })],
  ]);
  let latest = first;
  let rejectedIntegrity: string | undefined;
  let wrongArchive: Buffer | undefined;
  let useWeakHash = false;
  const requests: string[] = [];
  let registry: string;
  const server = createServer((request, response) => {
    const path = decodeURIComponent(new URL(request.url!, 'http://127.0.0.1').pathname);
    requests.push(path);
    if (path === '/scoped/' + name) {
      response.setHeader('content-type', 'application/json');
      const versions = Object.fromEntries(Array.from(files, ([version, archive]) => [version, { name, version, dist: {
        tarball: `${registry}/scoped/fixture-${version}.tgz`,
        integrity: useWeakHash ? 'sha1-x' : rejectedIntegrity ?? sum(archive),
      } }]));
      response.end(JSON.stringify({ name, 'dist-tags': { latest }, versions }));
      return;
    }
    const version = /^\/scoped\/fixture-(.+)\.tgz$/.exec(path)?.[1];
    const archive = version && files.get(version);
    response.statusCode = archive ? 200 : 404;
    response.end(archive ? wrongArchive ?? archive : 'missing');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  registry = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const settings = testDirectory('plugin-npm-rc-');
  const rc = join(settings, 'npmrc');
  writeFileSync(rc, `registry=${registry}/default/\n@fixture:registry=${registry}/scoped/\ncache=${join(settings, 'cache')}\n`);
  const oldConfig = process.env.npm_config_userconfig;
  process.env.npm_config_userconfig = rc;
  t.after(() => { if (oldConfig === undefined) delete process.env.npm_config_userconfig; else process.env.npm_config_userconfig = oldConfig; });

  let lab = await testHost();
  t.after(() => lab.close());
  const packageDir = join(lab.home, 'plugins', pluginId);
  const api = (path: string, init?: RequestInit) => fetch(lab.host.url + '/api/plugins' + path, init);
  const detail = async () => (await api('/' + pluginId)).json();
  const state = async () => (await api('/' + pluginId + '/state')).json();
  const install = (pkg = name) => api('/install', json('POST', { source: { kind: 'npm', package: pkg } }));
  const url = '/' + pluginId + '/update';
  const check = async () => {
    const res = await api(url);
    assert.equal(res.status, 200, await res.clone().text());
    return res.json();
  };
  const upgrade = (data: { version?: string; integrity?: string }) => api(url, json('POST', data));

  assert.equal((await install('https://example.invalid/plugin.tgz')).status, 400);
  assert.equal(requests.length, 0);
  const installed = await install();
  assert.equal(installed.status, 200, await installed.clone().text());
  assert.deepEqual((await detail()).source, { kind: 'npm', package: name });
  assert.equal((await detail()).version, first);
  assert.deepEqual(await check(), { installed: first, available: null });
  assert.ok(requests.length > 0 && requests.every((path) => path.startsWith('/scoped/')));

  const setting = join(packageDir, 'settings.json');
  const secret = join(lab.home, 'secrets', pluginId + '.json');
  mkdirSync(join(lab.home, 'secrets'), { recursive: true });
  writeFileSync(setting, '{"note":"from the current package"}\n');
  writeFileSync(secret, '{"token":"test-only-token"}\n', { mode: 0o600 });
  latest = next;
  const offer = (await check()).available;
  assert.deepEqual(offer, { package: name, version: next, integrity: sum(files.get(next)!) });
  assert.equal((await state()).version, first);
  assert.equal((await upgrade({})).status, 400);
  const args = { version: offer.version, integrity: offer.integrity };
  rejectedIntegrity = sum(Buffer.from('different registry digest'));
  assert.equal((await upgrade(args)).status, 409);
  rejectedIntegrity = undefined;
  wrongArchive = Buffer.from('wrong bytes');
  assert.equal((await upgrade(args)).ok, false);
  assert.equal((await state()).version, first);
  wrongArchive = undefined;
  assert.equal((await upgrade(args)).status, 200);
  assert.deepEqual(await state(), { version: next, note: 'from the current package', hasToken: true });
  assert.equal(readFileSync(setting, 'utf8'), '{"note":"from the current package"}\n');
  assert.equal(readFileSync(secret, 'utf8'), '{"token":"test-only-token"}\n');

  latest = '1.0.0';
  assert.equal((await upgrade({ version: latest, integrity: (await check()).available.integrity })).status, 400);
  assert.equal((await state()).version, next, 'a start failure keeps the running version');
  latest = '1.0.1';
  assert.equal((await upgrade({ version: latest, integrity: (await check()).available.integrity })).status, 400);
  assert.equal((await state()).version, next, 'an upgrade cannot change the plugin ID');
  useWeakHash = true;
  assert.equal((await api(url)).status, 502);

  await lab.close(true);
  lab = await testHost(lab.home);
  assert.equal((await detail()).version, next);
  assert.deepEqual((await detail()).source, { kind: 'npm', package: name });
  assert.equal((await state()).version, next);
});

test('configured plugin catalogs are independent and can be disabled', async (t) => {
  const server = createServer((request, response) => {
    if (request.url === '/bad') { response.statusCode = 503; response.end(); return; }
    response.end(JSON.stringify({ plugins: [
      { package: '@private/tools', name: 'Internal tools', description: 'Local catalog', tarball: 'https://ignored.invalid' },
      { package: '@private/tools', name: 'Duplicate' },
      { package: '../fake' },
    ] }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const lab = await testHost();
  t.after(() => lab.close());
  const get = async () => (await fetch(lab.host.url + '/api/plugin-catalog')).json();
  const set = async (addresses: string[]) => {
    const response = await fetch(lab.host.url + '/api/config', json('PUT', { scope: 'settings', updates: { 'plugins.registries': addresses } }));
    assert.equal(response.status, 200, await response.text());
  };
  assert.deepEqual(lab.config.get('settings', 'plugins.registries'), ['https://hostlet.dev/plugins.json']);
  await set([origin + '/bad', origin + '/good']);
  const report = await get();
  assert.equal(report[0].address, origin + '/bad');
  assert.match(report[0].error, /503/);
  assert.deepEqual(report[1], {
    address: origin + '/good', plugins: [{ package: '@private/tools', name: 'Internal tools', description: 'Local catalog' }],
  });
  await set([]);
  assert.deepEqual(await get(), []);
});
