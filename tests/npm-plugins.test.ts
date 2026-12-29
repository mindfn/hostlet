import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { tarArchive, testDirectory, testHost, useIsolatedNpmConfig } from './helpers.ts';

const name = '@fixture/npm-fixture';
const pluginId = 'npm-fixture';
const first = '1.0.0-alpha.2';
const next = '1.0.0-alpha.10';
const incompatible = '1.0.0-alpha.11';
const json = (method: string, body: unknown) => ({
  method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
});
const sum = (file: Uint8Array) => 'sha512-' + createHash('sha512').update(file).digest('base64');

/** An npm install or upgrade is accepted at once; this follows the job and answers with how it ended. */
async function settled(base: string, accepted: Response): Promise<{ status: number; ok: boolean; text: () => Promise<string> }> {
  if (!accepted.ok) return { status: accepted.status, ok: false, text: () => accepted.text() };
  const job = await accepted.json() as { id: string; status: string };
  assert.equal(job.status, 'running');
  for (;;) {
    const jobs = await (await fetch(base + '/api/plugin-jobs')).json() as { id: string; status: string; error?: { status: number; message: string } }[];
    const now = jobs.find((one) => one.id === job.id)!;
    if (now.status !== 'running') {
      const status = now.error?.status ?? 200;
      return { status, ok: status === 200, text: async () => JSON.stringify(now) };
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

function npmFixture(version: string, { throws = false, manifestId = pluginId, includeVersion = true, hostlet }: { throws?: boolean; manifestId?: string; includeVersion?: boolean; hostlet?: string } = {}) {
  return tarArchive([
    ['package/package.json', JSON.stringify({ name, version, ...(hostlet ? { engines: { hostlet } } : {}), scripts: { preinstall: 'exit 2', prepare: 'exit 2' } })],
    ['package/plugin.yaml', `pluginId: ${manifestId}
${includeVersion ? `version: ${version}\n` : ''}configuration:
  - { key: note, kind: string }
  - { key: token, kind: secret }
`],
    ['package/index.mjs', `export default (home, ext) => ({
      name: '${manifestId}', start(ctx) {
        ${throws ? "throw new Error('fixture start failed');" : ''}
        ctx.effect(ctx.get('entry').route('GET', '/api/plugins/${manifestId}/state', () =>
          ({ version: '${version}', note: ext.config.get('note'), hasToken: !!ext.secrets.get('token') })));
      }
    });`],
  ]);
}

async function npmUpgradeFixture(t: TestContext, installedVersion = first) {
  const hostletRange = '>=99.0.0';
  const files = new Map([
    [first, npmFixture(first, { includeVersion: false })], [next, npmFixture(next)],
    [incompatible, npmFixture(incompatible, { hostlet: hostletRange })],
    ['1.0.0', npmFixture('1.0.0', { throws: true })], ['1.0.1', npmFixture('1.0.1', { manifestId: 'different' })],
  ]);
  const release: { latest: string; integrity?: string; archive?: Buffer } = { latest: installedVersion };
  const requests: string[] = [];
  let registry: string;
  const server = createServer((request, response) => {
    const path = decodeURIComponent(new URL(request.url!, 'http://127.0.0.1').pathname);
    requests.push(path);
    if (path === '/scoped/' + name) {
      response.setHeader('content-type', 'application/json');
      const versions = Object.fromEntries(Array.from(files, ([version, archive]) => [version, { name, version,
        ...(version === incompatible ? { engines: { hostlet: hostletRange } } : {}), dist: {
        tarball: `${registry}/scoped/fixture-${version}.tgz`,
          integrity: release.integrity ?? sum(archive),
      } }]));
      response.end(JSON.stringify({ name, 'dist-tags': { latest: release.latest }, versions }));
      return;
    }
    const version = /^\/scoped\/fixture-(.+)\.tgz$/.exec(path)?.[1];
    const archive = version && files.get(version);
    response.statusCode = archive ? 200 : 404;
    response.end(archive ? release.archive ?? archive : 'missing');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  registry = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  useIsolatedNpmConfig(t, 'plugin-npm-rc-', `registry=${registry}/default/\n@fixture:registry=${registry}/scoped/`);

  let lab = await testHost();
  t.after(() => lab.close());
  const api = (path: string, init?: RequestInit) => fetch(lab.host.url + '/api/plugins' + path, init);
  const detail = async () => (await api('/' + pluginId)).json();
  const state = async () => (await api('/' + pluginId + '/state')).json();
  const install = async () => {
    const accepted = await api('/install', json('POST', { source: { kind: 'npm', package: name } }));
    const result = await settled(lab.host.url, accepted);
    assert.equal(result.status, 200, await result.text());
  };
  const url = '/' + pluginId + '/update';
  const check = async () => {
    const res = await api(url);
    assert.equal(res.status, 200, await res.clone().text());
    return res.json();
  };
  const upgrade = async (data: { version?: string; integrity?: string }) => settled(lab.host.url, await api(url, json('POST', data)));
  return {
    release, requests, api, detail, state, install, check, upgrade, url, home: lab.home,
    integrity: (version: string) => sum(files.get(version)!),
    async restart() {
      const home = lab.home;
      await lab.close(true);
      lab = await testHost(home);
    },
  };
}

test('npm plugins use the configured scope registry and keep data on confirmed hot upgrade and restart', async (t) => {
  const { release, requests, api, detail, state, install, check, upgrade, home, integrity, restart } = await npmUpgradeFixture(t);

  const invalid = await api('/install', json('POST', { source: { kind: 'npm', package: 'https://example.invalid/plugin.tgz' } }));
  assert.equal(invalid.status, 400);
  assert.equal(requests.length, 0);
  await install();
  assert.deepEqual((await detail()).source, { kind: 'npm', package: name });
  assert.equal((await detail()).version, first);
  const again = await api('/install', json('POST', { source: { kind: 'npm', package: name } }));
  assert.equal(again.status, 409, 'installing the same package again is refused before it is accepted');
  assert.deepEqual(await check(), { installed: first, available: null });
  assert.ok(requests.length > 0 && requests.every((path) => path.startsWith('/scoped/')));

  const setting = join(home, 'data', pluginId, 'settings.json');
  const secret = join(home, 'secrets', pluginId + '.json');
  mkdirSync(join(home, 'secrets'), { recursive: true });
  mkdirSync(join(home, 'data', pluginId), { recursive: true });
  writeFileSync(setting, '{"note":"from the current package"}\n');
  writeFileSync(secret, '{"token":"test-only-token"}\n', { mode: 0o600 });
  release.latest = next;
  const offer = (await check()).available;
  assert.deepEqual(offer, { package: name, version: next, integrity: integrity(next) });
  assert.equal((await state()).version, first);
  const result = await upgrade({ version: offer.version, integrity: offer.integrity });
  assert.equal(result.status, 200, await result.text());
  const upgraded = { version: next, note: 'from the current package', hasToken: true };
  assert.deepEqual(await state(), upgraded);
  assert.equal(readFileSync(setting, 'utf8'), '{"note":"from the current package"}\n');
  assert.equal(readFileSync(secret, 'utf8'), '{"token":"test-only-token"}\n');

  await restart();
  assert.equal((await detail()).version, next);
  assert.deepEqual((await detail()).source, { kind: 'npm', package: name });
  assert.deepEqual(await state(), upgraded);
});

test('npm upgrades require confirmed integrity and reject inconsistent metadata or archives', async (t) => {
  const { release, api, state, install, check, upgrade, url } = await npmUpgradeFixture(t);
  await install();
  release.latest = next;
  const offer = (await check()).available;
  assert.equal((await upgrade({})).status, 400);
  const args = { version: offer.version, integrity: offer.integrity };
  release.integrity = sum(Buffer.from('different registry digest'));
  assert.equal((await upgrade(args)).status, 409);
  delete release.integrity;
  release.archive = Buffer.from('wrong bytes');
  assert.equal((await upgrade(args)).ok, false);
  assert.equal((await state()).version, first);

  release.integrity = 'sha1-x';
  assert.equal((await api(url)).status, 502);
});

test('npm upgrade keeps the running plugin when the replacement fails to start or changes its ID', async (t) => {
  const { release, state, install, check, upgrade } = await npmUpgradeFixture(t, next);
  await install();
  release.latest = '1.0.0';
  assert.equal((await upgrade({ version: release.latest, integrity: (await check()).available.integrity })).status, 400);
  assert.equal((await state()).version, next, 'a start failure keeps the running version');
  release.latest = '1.0.1';
  assert.equal((await upgrade({ version: release.latest, integrity: (await check()).available.integrity })).status, 400);
  assert.equal((await state()).version, next, 'an upgrade cannot change the plugin ID');
});

test('npm upgrade rejects a release incompatible with the running host', async (t) => {
  const { release, state, install, check, upgrade, integrity } = await npmUpgradeFixture(t, next);
  await install();
  release.latest = incompatible;
  const noCompatible = await check();
  assert.equal(noCompatible.available, null);
  assert.match(noCompatible.message, /latest 不兼容、无兼容更新/);
  assert.equal((await upgrade({ version: incompatible, integrity: integrity(incompatible) })).status, 409);
  assert.equal((await state()).version, next, 'an incompatible upgrade is rejected before replacing the package');
});

test('configured plugin catalogs are independent and can be disabled', async (t) => {
  const longIcon = 'https://hostlet.dev/plugin-icons/' + 'a'.repeat(500) + '.svg';
  const server = createServer((request, response) => {
    if (request.url === '/bad') { response.statusCode = 503; response.end(); return; }
    response.end(JSON.stringify({ plugins: [
      {
        id: 'tools',
        package: '@private/tools',
        name: 'Internal tools',
        description: 'Local catalog',
        icon: 'https://hostlet.dev/plugin-icons/icon-tools.svg',
        tarball: 'https://ignored.invalid',
      },
      { package: '@private/tools', name: 'Duplicate' },
      {
        id: 'INVALID ID!',
        package: '@private/http-icon',
        name: 'HTTP icon stripped',
        icon: 'http://insecure.invalid/icon.svg',
      },
      {
        id: 'bad-creds',
        package: '@private/cred-icon',
        name: 'Credentialed icon stripped',
        icon: 'https://user:pass@hostlet.dev/icon.svg',
      },
      {
        id: 'too-long',
        package: '@private/long-icon',
        name: 'Overlong icon stripped',
        icon: longIcon,
      },
      {
        id: 'js-proto',
        package: '@private/js-icon',
        name: 'Script icon stripped',
        icon: 'javascript:alert(1)',
      },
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
  const expectedPlugins = [
    {
      package: '@private/tools',
      id: 'tools',
      name: 'Internal tools',
      description: 'Local catalog',
      icon: 'https://hostlet.dev/plugin-icons/icon-tools.svg',
    },
    { package: '@private/http-icon', name: 'HTTP icon stripped' },
    { package: '@private/cred-icon', id: 'bad-creds', name: 'Credentialed icon stripped' },
    { package: '@private/long-icon', id: 'too-long', name: 'Overlong icon stripped' },
    { package: '@private/js-icon', id: 'js-proto', name: 'Script icon stripped' },
  ];
  assert.equal(report[0].address, origin + '/bad');
  assert.match(report[0].error, /503/);
  assert.deepEqual(report[1], {
    address: origin + '/good', plugins: expectedPlugins,
  });
  const member = lab.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const topic = lab.topics.create({ title: 'catalog' });
  const memberReport = await lab.host.runtime.get('entry').invoke('host.plugin_catalog', {}, { member, topicId: topic.id });
  assert.deepEqual(memberReport, {
    plugins: expectedPlugins,
    unavailable: 1,
  });
  const memberJson = JSON.stringify(memberReport);
  assert.doesNotMatch(memberJson, new RegExp(origin.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.doesNotMatch(memberJson, /\/bad|\/good|503/);
  const discovered = await lab.host.runtime.get('entry').invoke('topics.caps', { id: topic.id, query: 'Local catalog' }, { member, topicId: topic.id }) as {
    id: string; installed: boolean; on: boolean; enable: { op: string; args: unknown };
  }[];
  assert.equal(discovered.length, 1);
  assert.deepEqual(discovered[0], {
    id: 'catalog:@private/tools', title: 'Internal tools', about: 'Local catalog', group: '可安装插件', default: false,
    on: false, own: null, installed: false,
    enable: { op: 'host.plugin_install', args: { source: { kind: 'npm', package: '@private/tools' } } },
  });
  assert.deepEqual(await lab.host.runtime.get('entry').invoke('topics.caps', { id: topic.id, query: 'no such capability' }, { member, topicId: topic.id }), []);
  await set([]);
  assert.deepEqual(await get(), []);
  assert.deepEqual(
    await lab.host.runtime.get('entry').invoke('host.plugin_catalog', {}, { member, topicId: topic.id }),
    { plugins: [], unavailable: 0 },
  );
});

test('local-directory install -> npm overwrite -> local-directory overwrite preserves config and secrets', async (t) => {
  const npmTarball = npmFixture(first);
  let registry: string;
  const server = createServer((request, response) => {
    const path = decodeURIComponent(new URL(request.url!, 'http://127.0.0.1').pathname);
    if (path === '/scoped/' + name) {
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({
        name,
        'dist-tags': { latest: first },
        versions: { [first]: { name, version: first, dist: { tarball: `${registry}/scoped/fixture-${first}.tgz`, integrity: sum(npmTarball) } } },
      }));
      return;
    }
    if (path === `/scoped/fixture-${first}.tgz`) {
      response.end(npmTarball);
      return;
    }
    response.statusCode = 404;
    response.end('missing');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  registry = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));

  useIsolatedNpmConfig(t, 'plugin-switch-rc-', `registry=${registry}/default/\n@fixture:registry=${registry}/scoped/`);

  const writeLocalFixture = (dir: string, version: string) => {
    writeFileSync(join(dir, 'plugin.yaml'), `pluginId: ${pluginId}
version: ${version}
configuration:
  - { key: note, kind: string }
  - { key: token, kind: secret }
`);
    writeFileSync(join(dir, 'index.mjs'), `export default (home, ext) => ({
      name: '${pluginId}', start(ctx) {
        ctx.effect(ctx.get('entry').route('GET', '/api/plugins/${pluginId}/state', () =>
          ({ version: '${version}', note: ext.config.get('note'), hasToken: !!ext.secrets.get('token') })));
      }
    });`);
  };
  const localDir1 = testDirectory('plugin-switch-local-1-');
  writeLocalFixture(localDir1, '0.1.0-local');
  const localDir2 = testDirectory('plugin-switch-local-2-');
  writeLocalFixture(localDir2, '0.2.0-local-again');

  const lab = await testHost();
  t.after(() => lab.close());
  const api = (path: string, init?: RequestInit) => fetch(lab.host.url + '/api/plugins' + path, init);
  const detail = async () => (await api('/' + pluginId)).json();
  const state = async () => (await api('/' + pluginId + '/state')).json();

  // 1. Install from local directory and save config + secret.
  const firstInstall = await api('/install', json('POST', { source: { kind: 'local-directory', path: localDir1 } }));
  assert.equal(firstInstall.status, 200, await firstInstall.clone().text());
  assert.deepEqual((await detail()).source, { kind: 'local-directory', path: localDir1 });

  const saveCfg = await fetch(lab.host.url + '/api/config', json('PUT', { scope: 'plugin:' + pluginId, updates: { note: 'kept across switches', token: 'secret-roundtrip-token' } }));
  assert.equal(saveCfg.status, 200, await saveCfg.clone().text());
  assert.deepEqual(await state(), { version: '0.1.0-local', note: 'kept across switches', hasToken: true });

  // 2. Switch to npm: without replace returns 409, with replace:true switches source and keeps config & secret.
  const npmConflict = await settled(lab.host.url, await api('/install', json('POST', { source: { kind: 'npm', package: name } })));
  assert.equal(npmConflict.status, 409, 'a plugin ID taken by another source is found once the package is downloaded');
  const npmOverwrite = await settled(lab.host.url, await api('/install', json('POST', { source: { kind: 'npm', package: name }, replace: true })));
  assert.equal(npmOverwrite.status, 200, await npmOverwrite.text());
  assert.deepEqual((await detail()).source, { kind: 'npm', package: name });
  assert.equal((await detail()).version, first);
  assert.deepEqual(await state(), { version: first, note: 'kept across switches', hasToken: true });
  assert.equal(JSON.parse(readFileSync(join(lab.home, 'secrets', pluginId + '.json'), 'utf8')).token, 'secret-roundtrip-token');

  // 3. Overwrite back from local directory: without replace returns 409, with replace:true switches back and keeps config & secret.
  const dirConflict = await api('/install', json('POST', { source: { kind: 'local-directory', path: localDir2 } }));
  assert.equal(dirConflict.status, 409);
  const dirOverwrite = await api('/install', json('POST', { source: { kind: 'local-directory', path: localDir2 }, replace: true }));
  assert.equal(dirOverwrite.status, 200, await dirOverwrite.clone().text());
  assert.deepEqual((await detail()).source, { kind: 'local-directory', path: localDir2 });
  assert.equal((await detail()).version, '0.2.0-local-again');
  assert.deepEqual(await state(), { version: '0.2.0-local-again', note: 'kept across switches', hasToken: true });
  assert.equal(JSON.parse(readFileSync(join(lab.home, 'secrets', pluginId + '.json'), 'utf8')).token, 'secret-roundtrip-token');

  // 4. A member's call waits for the install and answers with the plugin, as before; the console still hears every step.
  const heard: string[] = [];
  lab.host.runtime._listen('plugin.job.changed', (payload) => { const job = payload as { status: string; phase: string }; heard.push(`${job.status}:${job.phase}`); });
  const entry = lab.host.runtime.get('entry');
  const member = lab.host.runtime.get('members').save({ handle: 'tester', name: 'Tester', adapter: 'echo' });
  const viaMember = await entry.invoke('host.plugin_install', { source: { kind: 'npm', package: name }, replace: true },
    { member, approved: 'owner' }) as { name: string; version: string };
  assert.equal(viaMember.name, pluginId);
  assert.equal(viaMember.version, first);
  assert.deepEqual(heard, ['running:resolve', 'running:download', 'running:install', 'done:install']);
});

for (const change of ['uninstall', 'replace'] as const) {
  test(`an upgrade accepted before the plugin was ${change === 'uninstall' ? 'uninstalled' : 'replaced'} stops instead of putting its package back`, async (t) => {
    const files = new Map([[first, npmFixture(first)], [next, npmFixture(next)]]);
    let latest = first;
    const paused = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
    let registry: string;
    const server = createServer((request, response) => {
      const path = decodeURIComponent(new URL(request.url!, 'http://127.0.0.1').pathname);
      if (path === '/scoped/' + name) {
        response.setHeader('content-type', 'application/json');
        const versions = Object.fromEntries(Array.from(files, ([version, archive]) => [version, { name, version, dist: {
          tarball: `${registry}/scoped/fixture-${version}.tgz`, integrity: sum(archive),
        } }]));
        response.end(JSON.stringify({ name, 'dist-tags': { latest }, versions }));
        return;
      }
      const version = /^\/scoped\/fixture-(.+)\.tgz$/.exec(path)?.[1];
      const archive = version && files.get(version);
      if (!archive) { response.statusCode = 404; response.end('missing'); return; }
      if (version !== next) { response.end(archive); return; }
      paused.resolve();
      void resume.promise.then(() => response.end(archive));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    registry = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    t.after(() => { resume.resolve(); return new Promise<void>((resolve) => server.close(() => resolve())); });
    useIsolatedNpmConfig(t, 'plugin-npm-race-rc-', `registry=${registry}/default/\n@fixture:registry=${registry}/scoped/`);

    const lab = await testHost();
    t.after(() => lab.close());
    const api = (path: string, init?: RequestInit) => fetch(lab.host.url + '/api/plugins' + path, init);
    const url = '/' + pluginId + '/update';
    assert.equal((await settled(lab.host.url, await api('/install', json('POST', { source: { kind: 'npm', package: name } })))).status, 200);
    latest = next;
    const offer = (await (await api(url)).json()).available;
    const accepted = await api(url, json('POST', { version: next, integrity: offer.integrity }));
    assert.equal(accepted.status, 200);
    await paused.promise;
    const twin = await api(url, json('POST', { version: next, integrity: offer.integrity }));
    assert.equal(twin.status, 409, 'the same package is busy');
    assert.ok((await twin.json()).running, 'busy is told apart from a conflict to overwrite');
    const viaInstall = await api('/install', json('POST', { source: { kind: 'npm', package: name } }));
    assert.equal(viaInstall.status, 409);
    assert.ok((await viaInstall.json()).running, 'installing a package being upgraded is busy, not a question of overwriting');
    const local = testDirectory('plugin-npm-race-local-');
    writeFileSync(join(local, 'plugin.yaml'), `pluginId: ${pluginId}\nversion: 2.0.0\n`);
    writeFileSync(join(local, 'index.mjs'), `export default () => ({ name: '${pluginId}', start() {} });`);
    const changed = change === 'uninstall' ? await api('/' + pluginId, { method: 'DELETE' })
      : await api('/install', json('POST', { source: { kind: 'local-directory', path: local }, replace: true }));
    assert.equal(changed.status, 200, await changed.clone().text());
    resume.resolve();
    const result = await settled(lab.host.url, accepted);
    assert.equal(result.status, 409, await result.text());
    const after = await api('/' + pluginId);
    if (change === 'uninstall') assert.equal(after.status, 404, 'the uninstalled plugin stays removed');
    else assert.deepEqual([(await after.json()).source.kind, (await (await api('/' + pluginId)).json()).version], ['local-directory', '2.0.0']);
  });
}

test('useIsolatedNpmConfig clears inherited npm_config_* env overrides (both cases) and restores them', () => {
  const saved = new Map<string, string>();
  for (const key of Object.keys(process.env)) {
    if (/^npm_config_/i.test(key) && process.env[key] !== undefined) saved.set(key, process.env[key]!);
  }
  const cleanups: (() => void)[] = [];
  process.env.npm_config_cache = '/tmp/shared-lower';
  process.env.NPM_CONFIG_CACHE = '/tmp/shared-upper';
  process.env.npm_config_registry = 'https://shared.invalid/';
  const expectedLower = process.env.npm_config_cache;
  const expectedUpper = process.env.NPM_CONFIG_CACHE;
  try {
    const { rc, cacheDir } = useIsolatedNpmConfig({ after: (fn) => cleanups.push(fn) }, 'plugin-npm-iso-', 'registry=http://127.0.0.1:1/');
    assert.equal(process.env.npm_config_userconfig, rc);
    assert.equal(process.env.npm_config_cache, cacheDir);
    assert.equal(process.env.npm_config_registry, undefined);
    const cacheKeys = Object.keys(process.env).filter((key) => /^npm_config_cache$/i.test(key));
    assert.deepEqual(cacheKeys, ['npm_config_cache']);
    for (const fn of cleanups.reverse()) fn();
    assert.equal(process.env.npm_config_cache, expectedLower);
    assert.equal(process.env.NPM_CONFIG_CACHE, expectedUpper);
    assert.equal(process.env.npm_config_registry, 'https://shared.invalid/');
  } finally {
    for (const key of Object.keys(process.env)) {
      if (/^npm_config_/i.test(key)) delete process.env[key];
    }
    for (const [key, value] of saved) process.env[key] = value;
  }
});
