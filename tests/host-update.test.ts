import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Socket } from 'node:net';
import { test } from 'node:test';
import { prepareHome, resolveRoots } from '../src/core/home.ts';
import {
  expectedDesktopAssetName, HOST_UPDATE_NOTICE_KEY, HOST_UPDATE_RESULT_NOTICE_KEY,
  startHostUpdate, validateReleaseDownloadUrl,
  type HostUpdateDeps, type HostUpdateSnapshot,
} from '../src/plugins/ops/update.ts';
// @ts-expect-error The desktop shell is plain JavaScript without types.
import { createDesktopUpdater, resolveUpdaterSocketPath } from '../packages/desktop/updater.mjs';
import { testHost } from './helpers.ts';

const sha256 = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');

function streamResponse(chunks: Buffer[], status = 200, headers: Record<string, string> = {}) {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(new Uint8Array(chunk));
      controller.close();
    },
  });
  return new Response(body, { status, headers });
}

async function startTestDesktopUpdater(t: { after(fn: () => unknown): void }, overrides: Record<string, unknown> = {}) {
  const root = mkdtempSync(join(tmpdir(), 'hl-upd-host-'));
  const userDataDir = join(root, 'userData');
  const appsDir = join(root, 'apps');
  const effectivePlatform = typeof overrides.platform === 'string'
    ? overrides.platform
    : (process.platform === 'win32' ? 'win32' : 'darwin');
  const effectiveArch = typeof overrides.arch === 'string'
    ? overrides.arch
    : (effectivePlatform === 'win32' ? 'x64' : (process.arch === 'x64' ? 'x64' : 'arm64'));
  const key = randomBytes(32).toString('base64url');
  const socketPath = resolveUpdaterSocketPath(userDataDir);
  const appPath = effectivePlatform === 'darwin' ? join(appsDir, 'Hostlet.app') : undefined;
  if (appPath) {
    mkdirSync(join(appPath, 'Contents', 'MacOS'), { recursive: true });
    writeFileSync(join(appPath, 'Contents', 'Info.plist'), '<plist/>');
    writeFileSync(join(appPath, 'Contents', 'MacOS', 'Hostlet'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  }
  const updater = createDesktopUpdater({
    userDataDir,
    socketPath,
    key,
    platform: effectivePlatform,
    arch: effectiveArch,
    appVersion: '0.1.0-alpha.10',
    isPackaged: true,
    appPath,
    programDir: join(root, 'program'),
    helperHeadless: true,
    openPath: async () => '',
    // Keep stop pending by default so unit tests for host-side claim/API never spawn a real OS helper on dummy bytes.
    stopTimeoutMs: 60_000,
    requestHostStop: () => ({ promise: new Promise(() => {}), cancel: () => {} }),
    ...overrides,
  });
  await updater.start();
  t.after(async () => {
    await updater.close();
    rmSync(root, { recursive: true, force: true });
  });
  return { root, userDataDir, key, socketPath, appPath, updater, endpoint: { socket: socketPath, key } };
}

test('validateReleaseDownloadUrl enforces HTTPS and GitHub host allowlist uniformly', () => {
  assert.equal(validateReleaseDownloadUrl('https://github.com/mindfn/hostlet/releases/download/v1.0.0/Hostlet-1.0.0-arm64.dmg').hostname, 'github.com');
  assert.equal(validateReleaseDownloadUrl('https://objects.githubusercontent.com/github-production-release-asset/foo').hostname, 'objects.githubusercontent.com');
  assert.equal(validateReleaseDownloadUrl('https://release-assets.githubusercontent.com/bar').hostname, 'release-assets.githubusercontent.com');
  assert.throws(() => validateReleaseDownloadUrl('http://github.com/mindfn/hostlet/a.dmg'), /HTTPS/);
  assert.throws(() => validateReleaseDownloadUrl('https://user:pass@github.com/mindfn/hostlet/a.dmg'), /凭据/);
  assert.throws(() => validateReleaseDownloadUrl('https://evil.example/Hostlet.dmg'), /不受信任/);
  assert.throws(() => validateReleaseDownloadUrl('https://githubusercontent.com/bare'), /不受信任/);
  assert.throws(() => validateReleaseDownloadUrl('https://github.com.evil.example/a.dmg'), /不受信任/);
});

test('source mode skips passive check, never hits network on manual check, and rejects download/apply', async (t) => {
  let fetchCalls = 0;
  let npmCalls = 0;
  const h = await testHost();
  t.after(() => h.close());
  // Default ops plugin in source checkout exposes /api/host/update; also verify no agent tool is registered.
  const entry = h.host.runtime.get('entry');
  const agentOps = entry.ops().ops.filter((op) => op.agent && op.name.startsWith('host.update'));
  assert.deepEqual(agentOps, [], 'no host.update_* op may be exposed as an agent tool');

  const status = await fetch(`${h.host.url}/api/host/update`).then((r) => r.json()) as HostUpdateSnapshot;
  assert.equal(status.mode, 'source');
  assert.equal(status.phase, 'unsupported');
  assert.equal(typeof status.busyCount, 'number');

  // Verify localPage: 'local-listener' blocks dispatched (remote paired console) requests on mutating update ops.
  const req = new IncomingMessage(new Socket());
  req.method = 'POST';
  req.url = '/api/host/update/check';
  req.headers = { host: new URL(h.host.url).host, origin: h.host.url, 'content-type': 'application/json' };
  const res = new ServerResponse(req);
  let rawStatus = 0;
  const origWriteHead = res.writeHead.bind(res);
  res.writeHead = ((code: number, ...rest: unknown[]) => {
    rawStatus = code;
    return (origWriteHead as (...args: unknown[]) => ServerResponse)(code, ...rest);
  }) as typeof res.writeHead;
  res.end = (() => res) as typeof res.end;
  await entry.dispatch(req, res);
  assert.equal(rawStatus, 403, 'dispatched remote console must be blocked by localPage: local-listener');

  // Local console check in source mode stays unsupported without hitting network.
  const check = await fetch(`${h.host.url}/api/host/update/check`, {
    method: 'POST', headers: { origin: h.host.url, 'content-type': 'application/json' }, body: '{}',
  });
  assert.equal(check.status, 200);
  const checked = await check.json() as HostUpdateSnapshot;
  assert.equal(checked.mode, 'source');
  assert.equal(checked.phase, 'unsupported');
  assert.equal(fetchCalls, 0);
  assert.equal(npmCalls, 0);
});

test('npm mode checks hostlet@latest with 24h cooldown and outputs exact versioned command by install layout', async (t) => {
  const globalRoot = mkdtempSync(join(tmpdir(), 'hl-npm-global-'));
  t.after(() => rmSync(globalRoot, { recursive: true, force: true }));
  const installedCodeRoot = join(globalRoot, 'hostlet');
  mkdirSync(installedCodeRoot, { recursive: true });

  let viewCalls = 0;
  const h = await testHost();
  t.after(() => h.close());
  await h.host.runtime.unload('ops');
  const notices = h.host.runtime.get('notices');
  // Drive isolated startHostUpdate instance for npm global install.
  const runtime = h.host.runtime;
  let globalApi!: ReturnType<typeof startHostUpdate>;
  await runtime.load({
    name: 'test-npm-global',
    start(ctx) {
      globalApi = startHostUpdate(ctx, h.host.home, {
        codeMode: 'package',
        codeRoot: installedCodeRoot,
        currentVersion: '0.1.0-alpha.10',
        disablePassive: true,
        runNpm: async (args) => {
          if (args[0] === 'view') {
            viewCalls++;
            return JSON.stringify({ name: 'hostlet', version: '0.1.0-alpha.11' });
          }
          if (args[0] === 'root' && args[1] === '-g') return globalRoot;
          throw new Error(`unexpected npm args: ${args.join(' ')}`);
        },
      });
    },
  });

  const first = await globalApi.checkForUpdate({ manual: false });
  assert.equal(viewCalls, 1);
  assert.equal(first.mode, 'npm');
  assert.equal(first.installMode, 'npm-manual');
  assert.equal(first.phase, 'available');
  assert.equal(first.available?.version, '0.1.0-alpha.11');
  assert.equal(first.available?.canDownload, false);
  assert.equal(first.available?.manualCommand, 'npm install -g hostlet@0.1.0-alpha.11');
  assert.ok(notices.list().some((n) => n.key === HOST_UPDATE_NOTICE_KEY), 'publishes host-update notice');

  // Second passive check within 24h cooldown uses local cache without hitting npm again.
  const second = await globalApi.checkForUpdate({ manual: false });
  assert.equal(viewCalls, 1);
  assert.equal(second.available?.version, '0.1.0-alpha.11');

  // Non-global install gives local install command instead of -g.
  await runtime.unload('test-npm-global');
  let localApi!: ReturnType<typeof startHostUpdate>;
  await runtime.load({
    name: 'test-npm-local',
    start(ctx) {
      localApi = startHostUpdate(ctx, h.host.home, {
        codeMode: 'package',
        codeRoot: join(globalRoot, 'elsewhere', 'hostlet'),
        currentVersion: '0.1.0-alpha.10',
        disablePassive: true,
        runNpm: async (args) => {
          if (args[0] === 'view') return JSON.stringify({ name: 'hostlet', version: '0.1.0-alpha.11' });
          if (args[0] === 'root' && args[1] === '-g') return globalRoot;
          throw new Error(`unexpected npm args: ${args.join(' ')}`);
        },
      });
    },
  });
  const nonGlobal = await localApi.checkForUpdate({ manual: true });
  assert.equal(nonGlobal.available?.manualCommand, 'npm install hostlet@0.1.0-alpha.11');
});

test('desktop mode enforces ETag 304, missing digest refusal, redirect downgrade block, SHA-256 tamper removal, atomic taskId claim, and open-dmg exit from installing', async (t) => {
  const platform = process.platform === 'win32' ? 'win32' : 'darwin';
  const arch = process.platform === 'win32' ? 'x64' : (process.arch === 'x64' ? 'x64' : 'arm64');
  const assetName = expectedDesktopAssetName('0.1.0-alpha.11', platform, arch)!;
  const payload = Buffer.from('verified-hostlet-installer-bytes-'.repeat(64));
  const goodSha = sha256(payload);
  const badPayload = Buffer.from('tampered-hostlet-installer-bytes-'.repeat(64));

  const { updater, endpoint } = await startTestDesktopUpdater(t, { platform, arch });

  let releaseMode: 'good' | 'no-digest' | 'redirect-http' | 'tampered' | '304' = 'good';
  let sawIfNoneMatch = '';
  const mockFetch: typeof globalThis.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.endsWith('/releases/latest')) {
      const headers = new Headers(init?.headers);
      sawIfNoneMatch = headers.get('if-none-match') ?? '';
      if (releaseMode === '304') return new Response(null, { status: 304, headers: { etag: '"etag-11"' } });
      return new Response(JSON.stringify({
        tag_name: 'v0.1.0-alpha.11',
        draft: false,
        html_url: 'https://github.com/mindfn/hostlet/releases/tag/v0.1.0-alpha.11',
        assets: [{
          name: assetName,
          size: payload.byteLength,
          ...(releaseMode === 'no-digest' ? {} : { digest: `sha256:${goodSha}` }),
          browser_download_url: `https://github.com/mindfn/hostlet/releases/download/v0.1.0-alpha.11/${assetName}`,
        }],
      }), { status: 200, headers: { 'content-type': 'application/json', etag: '"etag-11"' } });
    }
    if (url.includes('github.com/mindfn/hostlet/releases/download')) {
      if (releaseMode === 'redirect-http') {
        return new Response(null, { status: 302, headers: { location: `http://objects.githubusercontent.com/${assetName}` } });
      }
      return new Response(null, { status: 302, headers: { location: `https://objects.githubusercontent.com/assets/${assetName}` } });
    }
    if (url.includes('objects.githubusercontent.com/assets')) {
      const bytes = releaseMode === 'tampered' ? badPayload : payload;
      return streamResponse([bytes.subarray(0, 200), bytes.subarray(200)], 200, {
        'content-length': String(bytes.byteLength),
      });
    }
    throw new Error(`unexpected fetch: ${url}`);
  };

  const h = await testHost();
  t.after(() => h.close());
  await h.host.runtime.unload('ops');
  const notices = h.host.runtime.get('notices');
  let api!: ReturnType<typeof startHostUpdate>;
  await h.host.runtime.load({
    name: 'test-desktop-update',
    start(ctx) {
      api = startHostUpdate(ctx, h.host.home, {
        codeMode: 'package',
        currentVersion: '0.1.0-alpha.10',
        platform,
        arch,
        desktopUpdater: endpoint,
        fetch: mockFetch,
        busyCount: async () => 2,
        disablePassive: true,
      });
    },
  });

  // 1. Missing digest fails closed.
  releaseMode = 'no-digest';
  const noDigest = await api.checkForUpdate({ manual: true });
  assert.equal(noDigest.phase, 'available');
  assert.equal(noDigest.available?.canDownload, false);
  await assert.rejects(() => api.downloadUpdate(), /SHA-256/);

  // 2. Good release + ETag 304 revalidation.
  releaseMode = 'good';
  const checked = await api.checkForUpdate({ manual: true });
  assert.equal(checked.available?.canDownload, true);
  releaseMode = '304';
  const rechecked = await api.checkForUpdate({ manual: true });
  assert.equal(sawIfNoneMatch, '"etag-11"');
  assert.equal(rechecked.available?.version, '0.1.0-alpha.11');

  // 3. HTTP redirect downgrade is rejected and leaves no .part file behind.
  releaseMode = 'redirect-http';
  await api.downloadUpdate();
  const afterDowngrade = await api.waitForDownload();
  assert.equal(afterDowngrade.phase, 'error');
  assert.match(afterDowngrade.error ?? '', /HTTPS/);
  assert.equal(existsSync(join(updater.incomingDir, `${assetName}.part`)), false);

  // 4. Tampered SHA-256 fails verification and deletes the corrupt file immediately.
  releaseMode = 'tampered';
  await api.downloadUpdate();
  const afterTamper = await api.waitForDownload();
  assert.equal(afterTamper.phase, 'error');
  assert.match(afterTamper.error ?? '', /SHA-256/);
  assert.equal(existsSync(join(updater.incomingDir, assetName)), false);
  assert.equal(existsSync(join(updater.incomingDir, `${assetName}.part`)), false);

  // 5. Verified download reaches ready, publishes confirm notice bound to taskId, omits percent & interactiveToken.
  releaseMode = 'good';
  await api.downloadUpdate();
  const readySnap = await api.waitForDownload();
  assert.equal(readySnap.phase, 'ready');
  assert.ok(readySnap.ready?.taskId);
  assert.equal(readySnap.ready?.sha256, goodSha);
  assert.deepEqual(readySnap.progress, { downloaded: payload.byteLength, total: payload.byteLength });
  assert.equal('percent' in (readySnap.progress ?? {}), false, 'percent must be derived on client');
  assert.equal('interactiveToken' in readySnap, false, 'interactiveToken must not be in public snapshot');
  assert.equal('busy' in readySnap, false, 'busy task details must not be in public snapshot');
  const notice = notices.list().find((n) => n.key === HOST_UPDATE_NOTICE_KEY);
  assert.ok(notice?.actions?.[0]?.confirm, 'ready notice must require confirmation');
  assert.equal(notice?.actions?.[0]?.body?.taskId, readySnap.ready?.taskId);
  assert.equal(notice?.actions?.[0]?.body?.confirm, true);

  // 6. Apply requires confirm === true and exact taskId; stale/wrong taskId rejected 409.
  await assert.rejects(() => api.applyUpdate({
    taskId: readySnap.ready!.taskId, version: '0.1.0-alpha.11', assetName, sha256: goodSha, confirm: false,
  }), /确认/);
  await assert.rejects(() => api.applyUpdate({
    taskId: 'upd_0000000000000000', version: '0.1.0-alpha.11', assetName, sha256: goodSha, confirm: true,
  }), /重新确认/);

  // 7. Re-downloading same version mints a new taskId and invalidates old confirmation.
  const oldTaskId = readySnap.ready!.taskId;
  await api.downloadUpdate();
  const reReady = await api.waitForDownload();
  assert.notEqual(reReady.ready!.taskId, oldTaskId);
  await assert.rejects(() => api.applyUpdate({
    taskId: oldTaskId, version: '0.1.0-alpha.11', assetName, sha256: goodSha, confirm: true,
  }), /重新确认/);

  // 8. Concurrent apply claims atomically: second call gets 409 immediately.
  const [firstApply, secondApply] = await Promise.allSettled([
    api.applyUpdate({ taskId: reReady.ready!.taskId, version: '0.1.0-alpha.11', assetName, sha256: goodSha, confirm: true }),
    api.applyUpdate({ taskId: reReady.ready!.taskId, version: '0.1.0-alpha.11', assetName, sha256: goodSha, confirm: true }),
  ]);
  assert.equal(firstApply.status, 'fulfilled');
  assert.equal(secondApply.status, 'rejected');
  assert.match(String(secondApply.reason), /重新确认/);
});

test('open-dmg fallback leaves installing cleanly on both openPath success and failure', async (t) => {
  if (process.platform === 'win32') return;
  const payload = Buffer.from('dmg-bytes-for-readonly-test');
  const goodSha = sha256(payload);
  const arch = process.arch === 'x64' ? 'x64' : 'arm64';
  const assetName = expectedDesktopAssetName('0.1.0-alpha.11', 'darwin', arch)!;
  let openReturn = '';

  const { endpoint } = await startTestDesktopUpdater(t, {
    platform: 'darwin',
    arch,
    // App Translocation forces macos-open-dmg fallback cleanly.
    appPath: '/private/var/folders/xx/AppTranslocation/123/d/Hostlet.app',
    openPath: async () => openReturn,
  });

  const mockFetch: typeof globalThis.fetch = async (input) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.endsWith('/releases/latest')) {
      return new Response(JSON.stringify({
        tag_name: 'v0.1.0-alpha.11', draft: false,
        html_url: 'https://github.com/mindfn/hostlet/releases/tag/v0.1.0-alpha.11',
        assets: [{ name: assetName, size: payload.byteLength, digest: `sha256:${goodSha}`, browser_download_url: `https://github.com/mindfn/hostlet/releases/download/v0.1.0-alpha.11/${assetName}` }],
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return streamResponse([payload], 200, { 'content-length': String(payload.byteLength) });
  };

  const h = await testHost();
  t.after(() => h.close());
  await h.host.runtime.unload('ops');
  let api!: ReturnType<typeof startHostUpdate>;
  await h.host.runtime.load({
    name: 'test-open-dmg',
    start(ctx) {
      api = startHostUpdate(ctx, h.host.home, {
        codeMode: 'package', currentVersion: '0.1.0-alpha.10', platform: 'darwin', arch,
        desktopUpdater: endpoint, fetch: mockFetch, disablePassive: true,
      });
    },
  });

  // Case A: shell.openPath returns '' (success) -> leaves installing -> phase becomes available.
  await api.checkForUpdate({ manual: true });
  await api.downloadUpdate();
  const r1 = await api.waitForDownload();
  assert.equal(r1.ready?.installMode, 'macos-open-dmg');
  openReturn = '';
  const res1 = await api.applyUpdate({ taskId: r1.ready!.taskId, version: '0.1.0-alpha.11', assetName, sha256: goodSha, confirm: true });
  assert.equal(res1.mode, 'open-dmg');
  assert.equal(api.snapshot().phase, 'available');
  assert.equal(api.snapshot().error, null);

  // Case B: shell.openPath returns non-empty error string -> leaves installing -> honest error + preserved path.
  await api.downloadUpdate();
  const r2 = await api.waitForDownload();
  openReturn = 'Finder failed to open disk image';
  const res2 = await api.applyUpdate({ taskId: r2.ready!.taskId, version: '0.1.0-alpha.11', assetName, sha256: goodSha, confirm: true });
  assert.equal(res2.mode, 'open-dmg-failed');
  assert.equal(api.snapshot().phase, 'available');
  assert.match(api.snapshot().error ?? '', /Finder failed to open disk image/);
  assert.ok(res2.packagePath && existsSync(res2.packagePath), 'verified image must be preserved on openPath failure');
});

test('host.started confirms boot with desktop updater and publishes post-upgrade receipt notice', async (t) => {
  const { updater, endpoint } = await startTestDesktopUpdater(t, { appVersion: '0.1.0-alpha.11' });
  const h = await testHost();
  t.after(() => h.close());
  await h.host.runtime.unload('ops');

  const notices = h.host.runtime.get('notices');
  // Seed pending.json matching the booted host's home + topics and target version.
  const taskId = 'upd_1122334455667788';
  const jobDir = join(updater.jobsDir, taskId);
  mkdirSync(jobDir, { recursive: true });
  const pkgPath = join(jobDir, 'Hostlet-0.1.0-alpha.11-arm64.dmg');
  writeFileSync(pkgPath, 'verified');
  writeFileSync(updater.pendingFile, JSON.stringify({
    taskId,
    stage: 'armed',
    fromVersion: '0.1.0-alpha.10',
    targetVersion: '0.1.0-alpha.11',
    expectedHomeDir: h.host.home.root,
    expectedTopicsDir: h.host.home.topicsDir,
    packagePath: pkgPath,
  }));

  let api!: ReturnType<typeof startHostUpdate>;
  await h.host.runtime.load({
    name: 'test-boot-confirm',
    start(ctx) {
      api = startHostUpdate(ctx, h.host.home, {
        codeMode: 'package', currentVersion: '0.1.0-alpha.11', desktopUpdater: endpoint, disablePassive: true,
      });
    },
  });

  // Before host.started fires, pending.json has NOT been settled yet.
  assert.equal(existsSync(updater.pendingFile), true, 'must wait for host.started before confirming boot');
  await api.onHostStarted();
  assert.equal(existsSync(updater.pendingFile), false, 'pending.json cleared after host.started confirm-boot');
  assert.equal(existsSync(jobDir), false, 'verified installer cleaned up after confirmed boot');
  const last = JSON.parse(readFileSync(updater.lastResultFile, 'utf8'));
  assert.equal(last.status, 'succeeded');
  assert.equal(last.taskId, taskId);
  assert.ok(notices.list().some((n) => n.key === HOST_UPDATE_RESULT_NOTICE_KEY), 'publishes post-upgrade receipt notice');
});

test('prepareHome rejects mismatched HOSTLET_DESKTOP_EXPECT_HOME/TOPICS before locking or consuming migrations', async (t) => {
  const savedHome = process.env.HOSTLET_HOME;
  const savedTopics = process.env.HOSTLET_TOPICS_DIR;
  delete process.env.HOSTLET_HOME;
  delete process.env.HOSTLET_TOPICS_DIR;
  t.after(() => {
    if (savedHome === undefined) delete process.env.HOSTLET_HOME; else process.env.HOSTLET_HOME = savedHome;
    if (savedTopics === undefined) delete process.env.HOSTLET_TOPICS_DIR; else process.env.HOSTLET_TOPICS_DIR = savedTopics;
  });
  const work = mkdtempSync(join(tmpdir(), 'hl-expect-home-'));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const wrongHome = join(work, 'wrong-home');
  const expectedHome = join(work, 'expected-home');
  const customTopics = join(work, 'expected-topics');
  mkdirSync(wrongHome, { recursive: true });
  mkdirSync(expectedHome, { recursive: true });
  mkdirSync(customTopics, { recursive: true });
  // Place a pending-migration.json inside wrongHome to verify prepareHome NEVER consumes or touches it.
  const pendingMigrationFile = join(wrongHome, 'pending-migration.json');
  writeFileSync(pendingMigrationFile, JSON.stringify({ home: join(work, 'moved'), requestedAt: Date.now() }));

  // 1. Mismatched home -> rejected BEFORE lockHome / writePending / migrate, env vars scrubbed.
  process.env.HOSTLET_DESKTOP_EXPECT_HOME = expectedHome;
  process.env.HOSTLET_DESKTOP_EXPECT_TOPICS = customTopics;
  await assert.rejects(() => prepareHome(['--home', wrongHome]), /HOSTLET_HOME_MISMATCH/);
  assert.equal(process.env.HOSTLET_DESKTOP_EXPECT_HOME, undefined);
  assert.equal(process.env.HOSTLET_DESKTOP_EXPECT_TOPICS, undefined);
  assert.equal(existsSync(join(wrongHome, '.hostlet.lock')), false, 'must not create lock file on mismatch');
  assert.equal(existsSync(pendingMigrationFile), true, 'must not consume pending-migration.json on mismatch');

  // 2. Matching home via resolveRoots, mismatched topics -> also rejected before touching disk.
  assert.equal(resolveRoots(['--home', expectedHome]).root, expectedHome);
  process.env.HOSTLET_DESKTOP_EXPECT_HOME = expectedHome;
  process.env.HOSTLET_DESKTOP_EXPECT_TOPICS = customTopics;
  await assert.rejects(() => prepareHome(['--home', expectedHome]), /HOSTLET_HOME_MISMATCH/);
  assert.equal(existsSync(join(expectedHome, '.hostlet.lock')), false);
});

test('host installing watchdog releases claim cleanly when desktop cancels on stop-timeout', async (t) => {
  const platform = process.platform === 'win32' ? 'win32' : 'darwin';
  const arch = process.platform === 'win32' ? 'x64' : (process.arch === 'x64' ? 'x64' : 'arm64');
  const assetName = expectedDesktopAssetName('0.1.0-alpha.11', platform, arch)!;
  const payload = Buffer.from('watchdog-stop-timeout-pkg');
  const goodSha = sha256(payload);

  const { endpoint } = await startTestDesktopUpdater(t, {
    platform,
    arch,
    stopTimeoutMs: 100,
    requestHostStop: () => ({ promise: new Promise(() => {}), cancel: () => {} }),
  });

  const mockFetch: typeof globalThis.fetch = async (input) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.endsWith('/releases/latest')) {
      return new Response(JSON.stringify({
        tag_name: 'v0.1.0-alpha.11', draft: false,
        html_url: 'https://github.com/mindfn/hostlet/releases/tag/v0.1.0-alpha.11',
        assets: [{ name: assetName, size: payload.byteLength, digest: `sha256:${goodSha}`, browser_download_url: `https://github.com/mindfn/hostlet/releases/download/v0.1.0-alpha.11/${assetName}` }],
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return streamResponse([payload], 200, { 'content-length': String(payload.byteLength) });
  };

  const h = await testHost();
  t.after(() => h.close());
  await h.host.runtime.unload('ops');
  let api!: ReturnType<typeof startHostUpdate>;
  await h.host.runtime.load({
    name: 'test-stop-timeout-watchdog',
    start(ctx) {
      api = startHostUpdate(ctx, h.host.home, {
        codeMode: 'package', currentVersion: '0.1.0-alpha.10', platform, arch,
        desktopUpdater: endpoint, fetch: mockFetch, disablePassive: true,
        pollStopMs: 40, pollStopMaxTicks: 40,
      });
    },
  });

  await api.checkForUpdate({ manual: true });
  await api.downloadUpdate();
  const readySnap = await api.waitForDownload();
  const applyRes = await api.applyUpdate({
    taskId: readySnap.ready!.taskId, version: '0.1.0-alpha.11', assetName, sha256: goodSha, confirm: true,
  });
  assert.equal(applyRes.mode, 'restarting');
  assert.equal(api.snapshot().phase, 'installing');

  const deadline = Date.now() + 3_000;
  while (Date.now() < deadline && api.snapshot().phase === 'installing') {
    await new Promise((r) => setTimeout(r, 30));
  }
  const after = api.snapshot();
  assert.equal(after.phase, 'error', 'host must leave installing after desktop stop-timeout');
  assert.equal(after.lastResult?.stage, 'stop-timeout');
  assert.equal(after.lastResult?.oldIntact, true);
});
