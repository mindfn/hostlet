import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { Notice } from '../src/core/notices.ts';
import { npmRelease, type NpmRelease } from '../src/core/plugins/npm.ts';
import {
  PASSIVE_UPDATE_COOLDOWN_MS,
  PLUGIN_UPDATE_NOTICE_GROUP,
  pluginUpdateChecker,
  pluginUpdateNoticeKey,
  type NpmUpdateCache,
  type NpmUpdateTarget,
} from '../src/core/plugins/npm-updates.ts';
import { tarArchive, testDirectory, testHost } from './helpers.ts';

const execFileAsync = promisify(execFile);
const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const sum = (file: Uint8Array) => 'sha512-' + createHash('sha512').update(file).digest('base64');
const json = (method: string, body: unknown) => ({
  method,
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
});

async function settled(base: string, accepted: Response): Promise<{ status: number; ok: boolean; text: () => Promise<string> }> {
  if (!accepted.ok) return { status: accepted.status, ok: false, text: () => accepted.text() };
  const job = await accepted.json() as { id: string; status: string };
  for (;;) {
    const jobs = await (await fetch(base + '/api/plugin-jobs')).json() as {
      id: string; status: string; error?: { status: number; message: string };
    }[];
    const now = jobs.find((one) => one.id === job.id)!;
    if (now.status !== 'running') {
      const status = now.error?.status ?? 200;
      return { status, ok: status === 200, text: async () => JSON.stringify(now) };
    }
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
}

async function waitFor<T>(fn: () => Promise<T | undefined> | T | undefined, timeoutMs = 15_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await fn();
    if (value !== undefined) return value;
    if (Date.now() >= deadline) throw new Error(`timed out after ${timeoutMs}ms`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

function npmFixture(pkg: string, pluginId: string, version: string, title = pluginId) {
  return tarArchive([
    ['package/package.json', JSON.stringify({ name: pkg, version })],
    ['package/plugin.yaml', `pluginId: ${pluginId}\nname: ${title}\nversion: ${version}\n`],
    ['package/index.mjs', `export default () => ({ name: '${pluginId}', start() {} });`],
  ]);
}

function updateCacheFiles(homeDir: string): string[] {
  const cacheDir = join(homeDir, 'cache');
  try {
    return readdirSync(cacheDir)
      .filter((name) => name.startsWith('hostlet-plugin-update-') && name.endsWith('.json'))
      .map((name) => join(cacheDir, name));
  } catch {
    return [];
  }
}

test('npmRelease enforces short timeoutMs and AbortSignal cancellation', async (t) => {
  let requests = 0;
  const openResponses: { end: () => void }[] = [];
  const server = createServer((_request, response) => {
    requests += 1;
    openResponses.push(response);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const registry = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  t.after(() => {
    for (const res of openResponses) res.end();
    return new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const settings = testDirectory('plugin-npm-timeout-rc-');
  const rc = join(settings, 'npmrc');
  const cacheDir = join(settings, 'cache');
  writeFileSync(rc, `registry=${registry}/\n@timeout:registry=${registry}/\ncache=${cacheDir}\n`);
  const oldUserConfig = process.env.npm_config_userconfig;
  const oldCache = process.env.npm_config_cache;
  process.env.npm_config_userconfig = rc;
  process.env.npm_config_cache = cacheDir;
  t.after(() => {
    if (oldUserConfig === undefined) delete process.env.npm_config_userconfig;
    else process.env.npm_config_userconfig = oldUserConfig;
    if (oldCache === undefined) delete process.env.npm_config_cache;
    else process.env.npm_config_cache = oldCache;
  });

  // Pre-aborted signal never spawns npm or touches the registry.
  const preAborted = new AbortController();
  preAborted.abort();
  await assert.rejects(
    npmRelease('@timeout/never', undefined, { timeoutMs: 5_000, signal: preAborted.signal }),
    (err: { status?: number }) => err.status === 504,
  );
  assert.equal(requests, 0);

  // Short timeout terminates a hanging registry probe quickly.
  const startedTimeout = Date.now();
  await assert.rejects(
    npmRelease('@timeout/slow', undefined, { timeoutMs: 800 }),
    (err: { status?: number }) => err.status === 504,
  );
  assert.ok(Date.now() - startedTimeout < 6_000, 'short timeout should abort promptly');

  // Aborting in-flight signal kills the child process immediately.
  const controller = new AbortController();
  const startedAbort = Date.now();
  const pending = npmRelease('@timeout/abort', undefined, { timeoutMs: 15_000, signal: controller.signal });
  setTimeout(() => controller.abort(), 250);
  await assert.rejects(pending, (err: { status?: number }) => err.status === 504);
  assert.ok(Date.now() - startedAbort < 6_000, 'abort signal should cancel promptly');
});

test('pluginUpdateChecker handles cooldown, concurrency, muting, races, and stale notice reconciliation', async (t) => {
  const lab = await testHost();
  t.after(() => lab.close());
  const notices = lab.host.runtime.get('notices');

  const plugins = new Map<string, NpmUpdateTarget>([
    ['alpha', { id: 'alpha', package: '@scope/alpha', version: '1.0.0', title: 'Alpha Plugin' }],
    ['beta', { id: 'beta', package: '@scope/beta', version: '1.0.0', title: 'Beta Plugin' }],
    ['gamma', { id: 'gamma', package: '@scope/gamma', version: '1.0.0', title: 'Gamma Plugin' }],
    ['delta', { id: 'delta', package: '@scope/delta', version: '1.0.0', title: 'Delta Plugin' }],
  ]);

  // Seed a stale notice for a plugin that no longer exists.
  notices.add({
    key: pluginUpdateNoticeKey('ghost'),
    group: PLUGIN_UPDATE_NOTICE_GROUP,
    from: { kind: 'system', id: 'plugins' },
    text: '插件「Ghost」有新版本：0.1.0 → 0.2.0',
    open: 'plugins/ghost',
  });

  let active = 0;
  let maxActive = 0;
  const calls: string[] = [];
  let failDelta = true;
  const checker = pluginUpdateChecker({
    home: lab.host.home,
    notices: () => notices,
    listNpm: () => [...plugins.values()],
    getNpm: (id) => plugins.get(id),
    cooldownMs: PASSIVE_UPDATE_COOLDOWN_MS,
    concurrency: 2,
    async fetchRelease(pkg): Promise<NpmRelease> {
      calls.push(pkg);
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 35));
      try {
        if (pkg === '@scope/delta' && failDelta) throw new Error('network down');
        if (pkg === '@scope/gamma') {
          // Simulate gamma getting upgraded while its probe was in flight.
          plugins.set('gamma', { id: 'gamma', package: '@scope/gamma', version: '2.0.0', title: 'Gamma Plugin' });
        }
        return {
          package: pkg,
          version: pkg === '@scope/beta' ? '1.0.0' : '1.2.0',
          integrity: sum(Buffer.from(pkg)),
        };
      } finally {
        active -= 1;
      }
    },
  });

  await checker.reconcileAndCheck(new AbortController().signal);
  assert.equal(maxActive, 2, 'probes should be capped at configured concurrency');
  assert.equal(notices.list().find((n) => n.key === pluginUpdateNoticeKey('ghost')), undefined, 'stale notice removed');
  assert.equal(notices.list().find((n) => n.key === pluginUpdateNoticeKey('beta')), undefined, 'up-to-date plugin has no notice');
  assert.equal(notices.list().find((n) => n.key === pluginUpdateNoticeKey('gamma')), undefined, 'changed-in-flight plugin does not get stale notice');
  assert.equal(notices.list().find((n) => n.key === pluginUpdateNoticeKey('delta')), undefined, 'failed probe stays silent');
  const alphaNotice = notices.list().find((n) => n.key === pluginUpdateNoticeKey('alpha'));
  assert.ok(alphaNotice);
  assert.equal(alphaNotice.group, PLUGIN_UPDATE_NOTICE_GROUP);
  assert.equal(alphaNotice.open, 'plugins/alpha');
  assert.equal(alphaNotice.text, '插件「Alpha Plugin」有新版本：1.0.0 → 1.2.0');

  // Re-recording the exact same update keeps the existing notice timestamp unchanged.
  const firstAt = alphaNotice.at;
  await checker.record(plugins.get('alpha')!, { package: '@scope/alpha', version: '1.2.0', integrity: sum(Buffer.from('@scope/alpha')) });
  assert.equal(notices.list().find((n) => n.key === pluginUpdateNoticeKey('alpha'))?.at, firstAt);

  // Dismissing alpha's notice and re-running within cooldown skips alpha and does not resurrect it;
  // delta failed earlier (no cache written) and gamma changed version, so only those two are probed.
  notices.remove(alphaNotice.id, alphaNotice.at);
  calls.length = 0;
  failDelta = false;
  await checker.reconcileAndCheck(new AbortController().signal);
  assert.deepEqual(calls.sort(), ['@scope/delta', '@scope/gamma']);
  assert.equal(notices.list().find((n) => n.key === pluginUpdateNoticeKey('alpha')), undefined, 'dismissed notice stays hidden during cooldown');
  assert.ok(notices.list().find((n) => n.key === pluginUpdateNoticeKey('delta')), 'delta succeeds on retry and posts notice');

  // Muting delta skips passive probe even after clearing its cache.
  const deltaNotice = notices.list().find((n) => n.key === pluginUpdateNoticeKey('delta'))!;
  notices.mute(deltaNotice.id, 'item');
  checker.clear('delta', '@scope/delta');
  calls.length = 0;
  await checker.reconcileAndCheck(new AbortController().signal);
  assert.deepEqual(calls, [], 'muted plugin is skipped on passive check');
});

test('startup async npm update check posts grouped notices, respects 24h cooldown, skips --check, and withdraws on upgrade/switch/uninstall', async (t) => {
  const pkgA = '@updates/plugin-a';
  const pkgB = '@updates/plugin-b';
  const idA = 'plugin-a';
  const idB = 'plugin-b';
  const tarballs = new Map<string, Uint8Array>([
    [`${pkgA}@1.0.0`, npmFixture(pkgA, idA, '1.0.0', 'Plugin A')],
    [`${pkgA}@1.1.0`, npmFixture(pkgA, idA, '1.1.0', 'Plugin A')],
    [`${pkgA}@1.2.0`, npmFixture(pkgA, idA, '1.2.0', 'Plugin A')],
    [`${pkgB}@2.0.0`, npmFixture(pkgB, idB, '2.0.0', 'Plugin B')],
    [`${pkgB}@2.1.0`, npmFixture(pkgB, idB, '2.1.0', 'Plugin B')],
  ]);
  const latestByPkg = new Map<string, string>([
    [pkgA, '1.0.0'],
    [pkgB, '2.0.0'],
  ]);
  const metadataHits: string[] = [];
  let registryFail = false;
  let stallMetadata = false;
  const stalledResponses: { end: () => void }[] = [];
  let registry = '';
  const server = createServer((request, response) => {
    const path = decodeURIComponent(new URL(request.url!, 'http://127.0.0.1').pathname);
    for (const pkg of [pkgA, pkgB]) {
      if (path === `/scoped/${pkg}`) {
        metadataHits.push(pkg);
        if (stallMetadata) {
          stalledResponses.push(response);
          return;
        }
        if (registryFail) {
          response.statusCode = 503;
          response.end('unavailable');
          return;
        }
        const versions: Record<string, unknown> = {};
        for (const [key, buf] of tarballs) {
          if (!key.startsWith(`${pkg}@`)) continue;
          const version = key.slice(pkg.length + 1);
          versions[version] = {
            name: pkg,
            version,
            dist: {
              tarball: `${registry}/tarball/${encodeURIComponent(pkg)}/${version}.tgz`,
              integrity: sum(buf),
            },
          };
        }
        response.setHeader('content-type', 'application/json');
        response.end(JSON.stringify({ name: pkg, 'dist-tags': { latest: latestByPkg.get(pkg) }, versions }));
        return;
      }
      if (path.startsWith(`/tarball/${pkg}/`) && path.endsWith('.tgz')) {
        const version = path.slice(`/tarball/${pkg}/`.length, -4);
        const buf = tarballs.get(`${pkg}@${version}`);
        response.statusCode = buf ? 200 : 404;
        response.end(buf ?? 'missing');
        return;
      }
    }
    response.statusCode = 404;
    response.end('missing');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  registry = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  t.after(() => {
    for (const res of stalledResponses) res.end();
    return new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const settings = testDirectory('plugin-updates-rc-');
  const rc = join(settings, 'npmrc');
  const cacheDir = join(settings, 'cache');
  writeFileSync(rc, `registry=${registry}/default/\n@updates:registry=${registry}/scoped/\ncache=${cacheDir}\n`);
  const oldUserConfig = process.env.npm_config_userconfig;
  const oldCache = process.env.npm_config_cache;
  process.env.npm_config_userconfig = rc;
  process.env.npm_config_cache = cacheDir;
  t.after(() => {
    if (oldUserConfig === undefined) delete process.env.npm_config_userconfig;
    else process.env.npm_config_userconfig = oldUserConfig;
    if (oldCache === undefined) delete process.env.npm_config_cache;
    else process.env.npm_config_cache = oldCache;
  });

  let lab = await testHost();
  t.after(() => lab.close());
  const api = (path: string, init?: RequestInit) => fetch(lab.host.url + path, init);
  const readNotices = async () => (await (await api('/api/notices')).json()) as Notice[];

  // Install two npm plugins (A@1.0.0, B@2.0.0) plus one local-directory plugin (must never be probed).
  const localDir = testDirectory('plugin-updates-local-');
  writeFileSync(join(localDir, 'plugin.yaml'), 'pluginId: local-only\nversion: 0.1.0\n');
  writeFileSync(join(localDir, 'index.mjs'), "export default () => ({ name: 'local-only', start() {} });");
  assert.equal((await api('/api/plugins/install', json('POST', { source: { kind: 'local-directory', path: localDir } }))).status, 200);
  assert.equal((await settled(lab.host.url, await api('/api/plugins/install', json('POST', { source: { kind: 'npm', package: pkgA } })))).status, 200);
  assert.equal((await settled(lab.host.url, await api('/api/plugins/install', json('POST', { source: { kind: 'npm', package: pkgB } })))).status, 200);
  assert.equal((await readNotices()).filter((n) => n.group === PLUGIN_UPDATE_NOTICE_GROUP).length, 0);

  // Stop host, publish newer versions for both A and B, and verify --check mode skips update checks completely.
  await lab.close(true);
  latestByPkg.set(pkgA, '1.1.0');
  latestByPkg.set(pkgB, '2.1.0');
  metadataHits.length = 0;

  const checkRun = await execFileAsync(process.execPath, ['--conditions=source', 'src/main.ts', '--home', lab.home, '--check'], {
    cwd: repoRoot,
    env: { ...process.env, npm_config_userconfig: rc, npm_config_cache: cacheDir },
  });
  assert.equal(checkRun.stdout.trim(), '');
  assert.equal(metadataHits.length, 0, '--check must skip passive npm update checks');
  assert.equal(updateCacheFiles(lab.home).length, 0);

  // Normal restart triggers passive async update check and publishes grouped notices.
  lab = await testHost(lab.home);
  const updateNotices = await waitFor(async () => {
    const found = (await readNotices()).filter((n) => n.group === PLUGIN_UPDATE_NOTICE_GROUP);
    return found.length === 2 ? found : undefined;
  });
  const noticeA = updateNotices.find((n) => n.key === pluginUpdateNoticeKey(idA))!;
  const noticeB = updateNotices.find((n) => n.key === pluginUpdateNoticeKey(idB))!;
  assert.equal(noticeA.open, `plugins/${idA}`);
  assert.equal(noticeA.text, '插件「Plugin A」有新版本：1.0.0 → 1.1.0');
  assert.deepEqual(noticeA.i18n, {
    key: 'host.notice.plugins.updateAvailable',
    args: { name: 'Plugin A', installed: '1.0.0', latest: '1.1.0' },
  });
  assert.equal(noticeB.open, `plugins/${idB}`);
  assert.equal(noticeB.text, '插件「Plugin B」有新版本：2.0.0 → 2.1.0');
  assert.equal(updateCacheFiles(lab.home).length, 2);

  // Restarting within 24h cooldown does not hit registry again even if registry now offers 1.2.0.
  await lab.close(true);
  latestByPkg.set(pkgA, '1.2.0');
  metadataHits.length = 0;
  lab = await testHost(lab.home);
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.equal(metadataHits.length, 0, 'cooldown prevents repeated registry calls on restart');

  // Manual host.plugin_check_update bypasses cooldown and refreshes cache & notice to 1.2.0.
  const manual = await (await api(`/api/plugins/${idA}/update`)).json() as { installed: string; available: NpmRelease | null };
  assert.equal(manual.installed, '1.0.0');
  assert.equal(manual.available?.version, '1.2.0');
  assert.equal(metadataHits.filter((pkg) => pkg === pkgA).length, 1);
  const refreshedA = (await readNotices()).find((n) => n.key === pluginUpdateNoticeKey(idA))!;
  assert.equal(refreshedA.text, '插件「Plugin A」有新版本：1.0.0 → 1.2.0');

  // Upgrading A to 1.2.0 withdraws A's notice immediately while B's notice remains.
  const upgraded = await settled(
    lab.host.url,
    await api(`/api/plugins/${idA}/update`, json('POST', { version: manual.available!.version, integrity: manual.available!.integrity })),
  );
  assert.equal(upgraded.status, 200, await upgraded.text());
  assert.equal((await readNotices()).find((n) => n.key === pluginUpdateNoticeKey(idA)), undefined, 'upgrade withdraws update notice');
  assert.ok((await readNotices()).find((n) => n.key === pluginUpdateNoticeKey(idB)), 'unrelated plugin notice remains');

  // Uninstalling B withdraws B's notice immediately.
  assert.equal((await api(`/api/plugins/${idB}`, { method: 'DELETE' })).status, 200);
  assert.equal((await readNotices()).find((n) => n.key === pluginUpdateNoticeKey(idB)), undefined, 'uninstall withdraws update notice');

  // Reinstall B@2.0.0, trigger notice via manual check, then overwrite B with local-directory -> notice withdrawn.
  latestByPkg.set(pkgB, '2.0.0');
  assert.equal((await settled(lab.host.url, await api('/api/plugins/install', json('POST', { source: { kind: 'npm', package: pkgB } })))).status, 200);
  latestByPkg.set(pkgB, '2.1.0');
  const manualB = await (await api(`/api/plugins/${idB}/update`)).json() as { available: NpmRelease | null };
  assert.equal(manualB.available?.version, '2.1.0');
  assert.ok((await readNotices()).find((n) => n.key === pluginUpdateNoticeKey(idB)));

  const localReplaceB = testDirectory('plugin-updates-replace-b-');
  mkdirSync(localReplaceB, { recursive: true });
  writeFileSync(join(localReplaceB, 'plugin.yaml'), `pluginId: ${idB}\nversion: 3.0.0\n`);
  writeFileSync(join(localReplaceB, 'index.mjs'), `export default () => ({ name: '${idB}', start() {} });`);
  assert.equal(
    (await api('/api/plugins/install', json('POST', { source: { kind: 'local-directory', path: localReplaceB }, replace: true }))).status,
    200,
  );
  assert.equal((await readNotices()).find((n) => n.key === pluginUpdateNoticeKey(idB)), undefined, 'switching away from npm withdraws update notice');

  // Backdating cache >24h re-enables startup probe; if latest rolled back to installed, existing notice is withdrawn.
  await lab.close(true);
  // Seed a stale notice for A@1.2.0 and an expired cache entry so startup probe checks A again.
  latestByPkg.set(pkgA, '1.2.0');
  for (const file of updateCacheFiles(lab.home)) rmSync(file, { force: true });
  const noticesFile = join(lab.home, 'plugins', 'notices', 'notices.json');
  const existingNotices = JSON.parse(readFileSync(noticesFile, 'utf8')) as Notice[];
  existingNotices.push({
    id: 'ntc_stale_test',
    key: pluginUpdateNoticeKey(idA),
    group: PLUGIN_UPDATE_NOTICE_GROUP,
    from: { kind: 'system', id: 'plugins' },
    text: '插件「Plugin A」有新版本：1.2.0 → 1.9.0',
    open: `plugins/${idA}`,
    at: Date.now() - 10_000,
  });
  writeFileSync(noticesFile, JSON.stringify(existingNotices, null, 2));
  metadataHits.length = 0;

  lab = await testHost(lab.home);
  await waitFor(async () => {
    const found = (await readNotices()).find((n) => n.key === pluginUpdateNoticeKey(idA));
    return found === undefined && metadataHits.includes(pkgA) ? true : undefined;
  });

  // Backdating the written cache file beyond 24h triggers another passive check on restart.
  await lab.close(true);
  const caches = updateCacheFiles(lab.home);
  assert.equal(caches.length, 1);
  const staleCache = JSON.parse(readFileSync(caches[0]!, 'utf8')) as NpmUpdateCache;
  staleCache.checkedAt = Date.now() - PASSIVE_UPDATE_COOLDOWN_MS - 60_000;
  writeFileSync(caches[0]!, JSON.stringify(staleCache));
  // With registry failing (503), host still starts cleanly and silently without crashing or posting notices.
  registryFail = true;
  metadataHits.length = 0;
  lab = await testHost(lab.home);
  await waitFor(() => (metadataHits.includes(pkgA) ? true : undefined));
  assert.equal((await readNotices()).find((n) => n.key === pluginUpdateNoticeKey(idA)), undefined);

  // With registry stalling indefinitely, shutting down the host aborts the in-flight probe promptly.
  await lab.close(true);
  registryFail = false;
  stallMetadata = true;
  metadataHits.length = 0;
  lab = await testHost(lab.home);
  await waitFor(() => (metadataHits.includes(pkgA) ? true : undefined));
  const stopStarted = Date.now();
  await lab.close();
  assert.ok(Date.now() - stopStarted < 5_000, 'shutdown should cancel in-flight startup update check promptly');
});

test('overlapping slower startup probe cannot overwrite newer manual check or survive reinstall', async (t) => {
  const pkg = '@overlap/plugin-race';
  const id = 'plugin-race';
  const tarballs = new Map<string, Uint8Array>([
    [`${pkg}@1.0.0`, npmFixture(pkg, id, '1.0.0', 'Race Plugin')],
    [`${pkg}@1.1.0`, npmFixture(pkg, id, '1.1.0', 'Race Plugin')],
    [`${pkg}@1.2.0`, npmFixture(pkg, id, '1.2.0', 'Race Plugin')],
  ]);
  let holdNext = false;
  let heldStartupResponse: { end: (body: string) => void; setHeader: (k: string, v: string) => void } | undefined;
  let registry = '';
  const replyMetadata = (res: { end: (body: string) => void; setHeader: (k: string, v: string) => void }, latest: string) => {
    const versions: Record<string, unknown> = {};
    for (const [key, buf] of tarballs) {
      const version = key.slice(pkg.length + 1);
      versions[version] = {
        name: pkg,
        version,
        dist: { tarball: `${registry}/tarball/${version}.tgz`, integrity: sum(buf) },
      };
    }
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ name: pkg, 'dist-tags': { latest }, versions }));
  };
  let latest = '1.0.0';
  const server = createServer((request, response) => {
    const path = decodeURIComponent(new URL(request.url!, 'http://127.0.0.1').pathname);
    if (path === `/scoped/${pkg}`) {
      if (holdNext) {
        holdNext = false;
        heldStartupResponse = response;
        return;
      }
      replyMetadata(response, latest);
      return;
    }
    if (path.startsWith('/tarball/') && path.endsWith('.tgz')) {
      const version = path.slice('/tarball/'.length, -4);
      const buf = tarballs.get(`${pkg}@${version}`);
      response.statusCode = buf ? 200 : 404;
      response.end(buf ?? 'missing');
      return;
    }
    response.statusCode = 404;
    response.end('missing');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  registry = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  t.after(() => {
    heldStartupResponse?.end('');
    return new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const settings = testDirectory('plugin-overlap-rc-');
  const rc = join(settings, 'npmrc');
  const cacheDir = join(settings, 'cache');
  writeFileSync(rc, `registry=${registry}/default/\n@overlap:registry=${registry}/scoped/\ncache=${cacheDir}\n`);
  const oldUserConfig = process.env.npm_config_userconfig;
  const oldCache = process.env.npm_config_cache;
  process.env.npm_config_userconfig = rc;
  process.env.npm_config_cache = cacheDir;
  t.after(() => {
    if (oldUserConfig === undefined) delete process.env.npm_config_userconfig;
    else process.env.npm_config_userconfig = oldUserConfig;
    if (oldCache === undefined) delete process.env.npm_config_cache;
    else process.env.npm_config_cache = oldCache;
  });

  let lab = await testHost();
  t.after(() => lab.close());
  const api = (path: string, init?: RequestInit) => fetch(lab.host.url + path, init);
  assert.equal((await settled(lab.host.url, await api('/api/plugins/install', json('POST', { source: { kind: 'npm', package: pkg } })))).status, 200);
  await lab.close(true);

  // Restart: startup probe is held while manual check completes with 1.2.0.
  latest = '1.2.0';
  holdNext = true;
  lab = await testHost(lab.home);
  await waitFor(() => (heldStartupResponse ? true : undefined));
  const manual = await (await api(`/api/plugins/${id}/update`)).json() as { available: NpmRelease | null };
  assert.equal(manual.available?.version, '1.2.0');

  // Now release the slower startup probe with older 1.1.0; it must not downgrade notice or cache.
  const pending = heldStartupResponse!;
  heldStartupResponse = undefined;
  replyMetadata(pending, '1.1.0');
  await new Promise((resolve) => setTimeout(resolve, 450));

  const notices = (await (await api('/api/notices')).json()) as Notice[];
  const item = notices.find((n) => n.key === pluginUpdateNoticeKey(id));
  assert.equal(item?.text, '插件「Race Plugin」有新版本：1.0.0 → 1.2.0');
  const caches = updateCacheFiles(lab.home).map((file) => JSON.parse(readFileSync(file, 'utf8')) as NpmUpdateCache);
  assert.equal(caches.length, 1);
  assert.equal(caches[0]!.available?.version, '1.2.0');
});

test('read-only notices.json errors are isolated on passive check, manual check, and uninstall', async (t) => {
  const pkg = '@readonly/plugin-ro';
  const id = 'plugin-ro';
  const tarballs = new Map<string, Uint8Array>([
    [`${pkg}@1.0.0`, npmFixture(pkg, id, '1.0.0', 'RO Plugin')],
    [`${pkg}@1.1.0`, npmFixture(pkg, id, '1.1.0', 'RO Plugin')],
  ]);
  let latest = '1.0.0';
  let hits = 0;
  let registry = '';
  const server = createServer((request, response) => {
    const path = decodeURIComponent(new URL(request.url!, 'http://127.0.0.1').pathname);
    if (path === `/scoped/${pkg}`) {
      hits += 1;
      const versions: Record<string, unknown> = {};
      for (const [key, buf] of tarballs) {
        const version = key.slice(pkg.length + 1);
        versions[version] = {
          name: pkg,
          version,
          dist: { tarball: `${registry}/tarball/${version}.tgz`, integrity: sum(buf) },
        };
      }
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ name: pkg, 'dist-tags': { latest }, versions }));
      return;
    }
    if (path.startsWith('/tarball/') && path.endsWith('.tgz')) {
      const version = path.slice('/tarball/'.length, -4);
      const buf = tarballs.get(`${pkg}@${version}`);
      response.statusCode = buf ? 200 : 404;
      response.end(buf ?? 'missing');
      return;
    }
    response.statusCode = 404;
    response.end('missing');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  registry = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));

  const settings = testDirectory('plugin-ro-rc-');
  const rc = join(settings, 'npmrc');
  const cacheDir = join(settings, 'cache');
  writeFileSync(rc, `registry=${registry}/default/\n@readonly:registry=${registry}/scoped/\ncache=${cacheDir}\n`);
  const oldUserConfig = process.env.npm_config_userconfig;
  const oldCache = process.env.npm_config_cache;
  process.env.npm_config_userconfig = rc;
  process.env.npm_config_cache = cacheDir;
  t.after(() => {
    if (oldUserConfig === undefined) delete process.env.npm_config_userconfig;
    else process.env.npm_config_userconfig = oldUserConfig;
    if (oldCache === undefined) delete process.env.npm_config_cache;
    else process.env.npm_config_cache = oldCache;
  });

  let lab = await testHost();
  const noticesFile = join(lab.home, 'plugins', 'notices', 'notices.json');
  t.after(() => {
    try { chmodSync(noticesFile, 0o600); } catch { /* ignore */ }
    return lab.close();
  });
  const api = (path: string, init?: RequestInit) => fetch(lab.host.url + path, init);
  assert.equal((await settled(lab.host.url, await api('/api/plugins/install', json('POST', { source: { kind: 'npm', package: pkg } })))).status, 200);
  await lab.close(true);

  // Make notices.json read-only before startup passive check discovers 1.1.0.
  mkdirSync(join(lab.home, 'plugins', 'notices'), { recursive: true });
  writeFileSync(noticesFile, '[]');
  chmodSync(noticesFile, 0o400);
  latest = '1.1.0';
  hits = 0;

  const readPersistedNotices = () => JSON.parse(readFileSync(noticesFile, 'utf8')) as Notice[];
  const readApiNotices = async () => (await (await api('/api/notices')).json()) as Notice[];

  lab = await testHost(lab.home);
  const sseResponse = await api('/api/events');
  const sseReader = sseResponse.body!.getReader();
  let sseText = '';
  const ssePump = (async () => {
    for (;;) {
      const chunk = await sseReader.read();
      if (chunk.done) return;
      sseText += Buffer.from(chunk.value).toString('utf8');
    }
  })();
  t.after(async () => {
    await sseReader.cancel().catch(() => {});
    await ssePump.catch(() => {});
  });

  await waitFor(() => (hits >= 1 ? true : undefined));
  await new Promise((resolve) => setTimeout(resolve, 300));
  // Passive notice write failure neither crashes the host nor writes a 24h cooldown cache or partial notice.
  assert.equal(updateCacheFiles(lab.home).length, 0);
  assert.equal((await readApiNotices()).find((n) => n.key === pluginUpdateNoticeKey(id)), undefined);
  assert.equal(readPersistedNotices().find((n) => n.key === pluginUpdateNoticeKey(id)), undefined);
  assert.equal(sseText.includes(pluginUpdateNoticeKey(id)), false);

  // Manual retry for the same version while notices.json is still read-only returns 200 and still writes no cooldown.
  const manualRes = await api(`/api/plugins/${id}/update`);
  assert.equal(manualRes.status, 200);
  assert.equal(((await manualRes.json()) as { available: NpmRelease | null }).available?.version, '1.1.0');
  assert.equal(updateCacheFiles(lab.home).length, 0);
  assert.equal((await readApiNotices()).find((n) => n.key === pluginUpdateNoticeKey(id)), undefined);
  assert.equal(readPersistedNotices().find((n) => n.key === pluginUpdateNoticeKey(id)), undefined);
  assert.equal(sseText.includes(pluginUpdateNoticeKey(id)), false);

  // Restore writability and retry the same version: must persist to disk, push over SSE, write cooldown, and survive restart.
  chmodSync(noticesFile, 0o600);
  assert.equal((await api(`/api/plugins/${id}/update`)).status, 200);
  await waitFor(() => (sseText.includes(pluginUpdateNoticeKey(id)) ? true : undefined));
  assert.ok((await readApiNotices()).find((n) => n.key === pluginUpdateNoticeKey(id)));
  assert.ok(readPersistedNotices().find((n) => n.key === pluginUpdateNoticeKey(id)));
  assert.equal(updateCacheFiles(lab.home).length, 1);

  await sseReader.cancel();
  await ssePump;
  const hitsBeforeRestart = hits;
  await lab.close(true);
  lab = await testHost(lab.home);
  await new Promise((resolve) => setTimeout(resolve, 350));
  assert.equal(hits, hitsBeforeRestart, 'persisted cooldown should skip immediate re-probe on restart');
  assert.ok((await readApiNotices()).find((n) => n.key === pluginUpdateNoticeKey(id)), 'reminder remains visible in API after restart');
  assert.ok(readPersistedNotices().find((n) => n.key === pluginUpdateNoticeKey(id)), 'reminder remains persisted on disk after restart');

  // Lock notices.json again and uninstall: DELETE must still return 200 after removing the plugin.
  chmodSync(noticesFile, 0o400);
  const delRes = await api(`/api/plugins/${id}`, { method: 'DELETE' });
  assert.equal(delRes.status, 200, await delRes.clone().text());
  const persisted = JSON.parse(readFileSync(join(lab.home, 'plugins.json'), 'utf8')) as { installed: { id: string }[] };
  assert.deepEqual(persisted.installed, []);
});
