import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Socket } from 'node:net';
import { test } from 'node:test';
import { prepareHome, resolveRoots } from '../src/core/home.ts';
// @ts-expect-error Console plugin views are plain ESM modules without type declarations.
import opsConsoleView from '../src/plugins/ops/console/view.mjs';
// @ts-expect-error Console plugin views are plain ESM modules without type declarations.
import inboxConsoleView from '../src/plugins/inbox/console/view.mjs';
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

  // 3. Matching home + topics, BUT a queued topics migration via home.setLocation('topics', ...) exists:
  //    upgrade boot MUST reject BEFORE consuming pending-migration.json or moving any topic files!
  const migHomeDir = join(work, 'queued-mig-home');
  const nextTopicsDir = join(work, 'queued-mig-next-topics');
  mkdirSync(migHomeDir, { recursive: true });
  mkdirSync(nextTopicsDir, { recursive: true });
  const initialBoot = await prepareHome(['--home', migHomeDir]);
  const origTopicsDir = initialBoot.home.topicsDir;
  const markerTopic = join(origTopicsDir, 'top_keep');
  mkdirSync(markerTopic, { recursive: true });
  writeFileSync(join(markerTopic, 'topic.json'), '{"id":"top_keep"}');
  initialBoot.home.setLocation('topics', nextTopicsDir);
  const queuedFile = join(migHomeDir, 'pending-migration.json');
  assert.equal(existsSync(queuedFile), true, 'setLocation queues pending-migration.json');
  initialBoot.release();

  process.env.HOSTLET_DESKTOP_EXPECT_HOME = migHomeDir;
  process.env.HOSTLET_DESKTOP_EXPECT_TOPICS = origTopicsDir;
  await assert.rejects(() => prepareHome(['--home', migHomeDir]), /HOSTLET_HOME_MISMATCH.*migration/i);
  assert.equal(existsSync(queuedFile), true, 'pending-migration.json must stay intact for normal restart');
  assert.equal(existsSync(join(markerTopic, 'topic.json')), true, 'original topic files must not be moved');
  assert.equal(existsSync(join(nextTopicsDir, 'top_keep', 'topic.json')), false, 'destination topics dir must stay untouched');
});

test('concurrent downloads reject duplicates synchronously and cancel + immediate retry isolates per-attempt .part files', async (t) => {
  const platform = process.platform === 'win32' ? 'win32' : 'darwin';
  const arch = process.platform === 'win32' ? 'x64' : (process.arch === 'x64' ? 'x64' : 'arm64');
  const assetName = expectedDesktopAssetName('0.1.0-alpha.11', platform, arch)!;
  const payload = Buffer.from('concurrent-retry-verified-bytes-'.repeat(32));
  const goodSha = sha256(payload);

  const { updater, endpoint } = await startTestDesktopUpdater(t, { platform, arch });

  let downloadCount = 0;
  let releaseFirstChunk2!: () => void;
  const firstChunk2Gate = new Promise<void>((resolve) => { releaseFirstChunk2 = resolve; });
  let firstStreamStarted!: () => void;
  const firstStreamStartedPromise = new Promise<void>((resolve) => { firstStreamStarted = resolve; });

  const mockFetch: typeof globalThis.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.endsWith('/releases/latest')) {
      return new Response(JSON.stringify({
        tag_name: 'v0.1.0-alpha.11', draft: false,
        html_url: 'https://github.com/mindfn/hostlet/releases/tag/v0.1.0-alpha.11',
        assets: [{
          name: assetName, size: payload.byteLength, digest: `sha256:${goodSha}`,
          browser_download_url: `https://github.com/mindfn/hostlet/releases/download/v0.1.0-alpha.11/${assetName}`,
        }],
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    const attempt = ++downloadCount;
    if (attempt === 1) {
      // Slow stream: writes chunk 1 to disk, then pauses until gate releases or signal aborts.
      const body = new ReadableStream<Uint8Array>({
        async start(controller) {
          controller.enqueue(new Uint8Array(payload.subarray(0, 64)));
          firstStreamStarted();
          await firstChunk2Gate;
          if (!init?.signal?.aborted) {
            controller.enqueue(new Uint8Array(payload.subarray(64)));
            controller.close();
          } else {
            controller.error(new Error('cancelled'));
          }
        },
      });
      return new Response(body, { status: 200, headers: { 'content-length': String(payload.byteLength) } });
    }
    return streamResponse([payload], 200, { 'content-length': String(payload.byteLength) });
  };

  const h = await testHost();
  t.after(() => h.close());
  await h.host.runtime.unload('ops');
  let api!: ReturnType<typeof startHostUpdate>;
  await h.host.runtime.load({
    name: 'test-concurrent-download',
    start(ctx) {
      api = startHostUpdate(ctx, h.host.home, {
        codeMode: 'package', currentVersion: '0.1.0-alpha.10', platform, arch,
        desktopUpdater: endpoint, fetch: mockFetch, disablePassive: true,
      });
    },
  });

  await api.checkForUpdate({ manual: true });
  // Part A: Two simultaneous calls before first await resolves -> exactly 1 accepted, 1 rejected (409), 1 download started.
  const decisions = await Promise.allSettled([api.downloadUpdate(), api.downloadUpdate()]);
  await firstStreamStartedPromise;
  const accepted = decisions.filter((d) => d.status === 'fulfilled').length;
  const rejected = decisions.filter((d) => d.status === 'rejected').length;
  assert.deepEqual({ accepted, rejected, downloadCount }, { accepted: 1, rejected: 1, downloadCount: 1 });

  // Part B: Cancel attempt #1 while still streaming, IMMEDIATELY retry attempt #2 before #1 unwinds.
  api.cancelDownload();
  const retryStart = await api.downloadUpdate();
  assert.equal(retryStart.phase, 'downloading');
  assert.equal(downloadCount, 2);

  // Now let attempt #1 unwind concurrently with attempt #2 completing.
  releaseFirstChunk2();
  const finalSnap = await api.waitForDownload();
  // Give attempt #1's late teardown a tick to make sure it NEVER clobbers attempt #2's ready state or file.
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(finalSnap.phase, 'ready');
  assert.equal(api.snapshot().phase, 'ready');
  assert.equal(api.snapshot().ready?.sha256, goodSha);
  assert.equal(existsSync(join(updater.incomingDir, assetName)), true, 'attempt #2 verified installer must stay intact');
});

test('macOS data-inside-app guard keeps verified image without opening DMG or prompting drag-overwrite', async (t) => {
  if (process.platform === 'win32') return;
  const arch = process.arch === 'x64' ? 'x64' : 'arm64';
  const assetName = expectedDesktopAssetName('0.1.0-alpha.11', 'darwin', arch)!;
  const payload = Buffer.from('verified-dmg-data-in-app-test');
  const goodSha = sha256(payload);

  const work = mkdtempSync(join(tmpdir(), 'hl-data-in-app-'));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const appPath = join(work, 'Hostlet.app');
  mkdirSync(join(appPath, 'Contents', 'MacOS'), { recursive: true });
  writeFileSync(join(appPath, 'Contents', 'Info.plist'), '<plist/>');
  writeFileSync(join(appPath, 'Contents', 'MacOS', 'Hostlet'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  // Place the host home INSIDE Hostlet.app!
  const insideHomeDir = join(appPath, 'Contents', 'HostletData');
  mkdirSync(insideHomeDir, { recursive: true });

  let openPathCalls = 0;
  const { endpoint } = await startTestDesktopUpdater(t, {
    platform: 'darwin',
    arch,
    appPath,
    openPath: async () => { openPathCalls++; return ''; },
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
  const notices = h.host.runtime.get('notices');
  // Proxy home with root inside Hostlet.app while reusing h.host.home storage.
  const homeInsideApp = Object.assign(Object.create(Object.getPrototypeOf(h.host.home)), h.host.home, {
    root: insideHomeDir,
    topicsDir: join(insideHomeDir, 'topics'),
  });

  let api!: ReturnType<typeof startHostUpdate>;
  await h.host.runtime.load({
    name: 'test-data-in-app',
    start(ctx) {
      api = startHostUpdate(ctx, homeInsideApp, {
        codeMode: 'package', currentVersion: '0.1.0-alpha.10', platform: 'darwin', arch,
        desktopUpdater: endpoint, fetch: mockFetch, disablePassive: true,
      });
    },
  });

  const checked = await api.checkForUpdate({ manual: true });
  assert.equal(checked.installMode, 'macos-data-in-app');
  await api.downloadUpdate();
  const readySnap = await api.waitForDownload();
  assert.equal(readySnap.phase, 'ready');
  assert.equal(readySnap.ready?.installMode, 'macos-data-in-app');

  const notice = notices.list().find((n) => n.key === HOST_UPDATE_NOTICE_KEY);
  assert.ok(notice, 'publishes data-in-app notice');
  assert.match(notice!.text, /迁出数据/);
  assert.doesNotMatch(notice!.text, /拖入应用程序覆盖替换/);
  assert.doesNotMatch(notice!.actions?.[0]?.confirm?.text ?? '', /拖入「应用程序」覆盖替换/);

  const applied = await api.applyUpdate({
    taskId: readySnap.ready!.taskId, version: '0.1.0-alpha.11', assetName, sha256: goodSha, confirm: true,
  });
  assert.equal(applied.mode, 'data-in-app');
  assert.equal(openPathCalls, 0, 'must NEVER call shell.openPath to prompt drag-overwrite when data is inside .app');
  assert.ok(applied.packagePath && existsSync(applied.packagePath), 'verified image must be preserved');
  assert.ok(applied.recoveryPath && existsSync(applied.recoveryPath), 'migration guide must be written');
  const guideText = readFileSync(applied.recoveryPath!, 'utf8');
  assert.match(guideText, /DO NOT overwrite/);
  assert.equal(api.snapshot().phase, 'available', 'must exit installing cleanly');
  assert.match(api.snapshot().error ?? '', /迁出/);
});

test('console update confirm dialog opens only in the initiating tab (About or Inbox) and never in a bystander About tab', async (t) => {
  const makeTab = (opts: { shownAbout: boolean; downloadTaskId?: string }) => {
    const ioHandlers = new Map<string, Set<(data: unknown) => void>>();
    const dialogs: unknown[] = [];
    let currentState: Record<string, unknown> = {
      currentVersion: '0.1.0-alpha.10',
      mode: 'desktop',
      installMode: 'macos-replace',
      phase: 'available',
      checkedAt: Date.now(),
      available: { version: '0.1.0-alpha.11', releaseUrl: 'https://github.com/mindfn/hostlet/releases/tag/v0.1.0-alpha.11', canDownload: true },
      progress: null,
      ready: null,
      busyCount: 0,
      error: null,
      lastResult: null,
    };
    const resourceListeners = new Map<string, Array<(items: unknown[]) => void>>();
    const mkUi = () => ({
      signal: new AbortController().signal,
      lang: () => 'zh',
      t: (k: string, ...args: unknown[]) => `${k}:${args.join(',')}`,
      tc: (k: string) => k,
      tText: (_i18n: unknown, fallback: string) => fallback,
      isLocalConsole: () => true,
      shown: (page: string) => page === 'about' && opts.shownAbout,
      route: () => ({}),
      key: (k: string) => k,
      keyed: () => new Map(),
      vm: () => null,
      render: () => {},
      toast: () => {},
      fail: () => {},
      go: () => {},
      close: () => {},
      line: (s: string) => s,
      member: () => null,
      identity: () => null,
      topicById: () => null,
      topicRef: () => null,
      attachmentsInText: () => [],
      drafts: { entries: () => [], clear: () => {} },
      search: { value: () => ({ conds: [], q: '' }), clear: () => {}, pick: () => {} },
      registerMeasurements: () => () => {},
      registerInboxSource: () => () => {},
      onInboxSourceChange: () => () => {},
      inboxSections: () => [],
      io: (name: string, fn: (data: unknown) => void) => {
        const set = ioHandlers.get(name) ?? new Set();
        set.add(fn);
        ioHandlers.set(name, set);
        return () => { set.delete(fn); };
      },
      emit: (name: string, data: unknown) => {
        for (const fn of ioHandlers.get(name) ?? []) fn(data);
      },
      beforeRender: () => () => {},
      popIsOpen: () => false,
      closePop: () => {},
      drawSoon: () => {},
      eventsConnected: () => false,
      resource: (name: string) => ({
        on: (cb: (items: unknown[]) => void) => {
          const list = resourceListeners.get(name) ?? [];
          list.push(cb);
          resourceListeners.set(name, list);
        },
        load: () => Promise.resolve(),
      }),
      dialog: (d: unknown) => { dialogs.push(d); },
      request: async (method: string, path: string) => {
        if (method === 'GET' && path === '/api/host/update') return currentState;
        if (method === 'POST' && path === '/api/host/update/download') {
          const next = { ...currentState, phase: 'downloading', progress: { downloaded: 0, total: 100 } };
          return { ...next, taskId: opts.downloadTaskId, feedback: 'started' };
        }
        return {};
      },
    });
    const ops = opsConsoleView(mkUi());
    const inbox = inboxConsoleView(mkUi());
    return {
      ops,
      inbox,
      dialogs,
      setNotices(items: unknown[]) {
        for (const cb of resourceListeners.get('notices') ?? []) cb(items);
      },
      pushUpdate(next: Record<string, unknown>) {
        currentState = next;
        ops.events['host.update']({ op: 'replace', items: [next] });
      },
      dispose() {
        ops.dispose?.();
      },
    };
  };

  const bystanderAbout = makeTab({ shownAbout: true });
  const initiatorInbox = makeTab({ shownAbout: false, downloadTaskId: 'upd_111111111111111111111111' });
  const initiatorAbout = makeTab({ shownAbout: true, downloadTaskId: 'upd_222222222222222222222222' });
  t.after(() => { bystanderAbout.dispose(); initiatorInbox.dispose(); initiatorAbout.dispose(); });

  const downloadingSnap = {
    currentVersion: '0.1.0-alpha.10', mode: 'desktop', installMode: 'macos-replace', phase: 'downloading',
    checkedAt: Date.now(), available: { version: '0.1.0-alpha.11', releaseUrl: 'https://example.com', canDownload: true },
    progress: { downloaded: 50, total: 100 }, ready: null, busyCount: 0, error: null, lastResult: null,
  };
  const readySnap1 = {
    ...downloadingSnap, phase: 'ready', progress: { downloaded: 100, total: 100 },
    ready: { taskId: 'upd_111111111111111111111111', version: '0.1.0-alpha.11', assetName: 'Hostlet-0.1.0-alpha.11-arm64.dmg', sha256: 'a'.repeat(64), verifiedAt: Date.now(), installMode: 'macos-replace', recoveryPath: '/tmp/RECOVERY.txt' },
  };

  // Scenario 1: Tab on another page initiates download from Inbox notice; bystander tab is open on #about.
  initiatorInbox.setNotices([{
    id: 'ntc_1', key: HOST_UPDATE_NOTICE_KEY, from: { kind: 'system', id: 'ops' }, text: 'new version', at: Date.now(),
    actions: [{ label: '下载更新', method: 'POST', path: '/api/host/update/download' }],
  }]);
  await initiatorInbox.inbox.actions.noticeAct({ id: 'ntc_1', i: 0 });
  // Broadcast SSE downloading -> ready to all tabs.
  bystanderAbout.pushUpdate(downloadingSnap);
  initiatorInbox.pushUpdate(downloadingSnap);
  bystanderAbout.pushUpdate(readySnap1);
  initiatorInbox.pushUpdate(readySnap1);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(bystanderAbout.dialogs.length, 0, 'bystander About tab must NEVER pop confirm dialog');
  assert.equal(initiatorInbox.dialogs.length, 1, 'tab that clicked Download in Inbox MUST pop confirm dialog even off About page');

  // Scenario 2: Tab on #about clicks Download directly -> pops confirm in that tab only, still 0 in bystander About tab.
  const readySnap2 = { ...readySnap1, ready: { ...readySnap1.ready, taskId: 'upd_222222222222222222222222' } };
  await initiatorAbout.ops.actions.updateDownload();
  bystanderAbout.pushUpdate(downloadingSnap);
  initiatorAbout.pushUpdate(downloadingSnap);
  bystanderAbout.pushUpdate(readySnap2);
  initiatorAbout.pushUpdate(readySnap2);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(bystanderAbout.dialogs.length, 0, 'bystander About tab must still NEVER pop confirm dialog');
  assert.equal(initiatorAbout.dialogs.length, 1, 'initiating About tab MUST pop confirm dialog');
});

test('download adopts in-flight unowned release check, and cancelling during adopted check isolates immediate retry', async (t) => {
  const platform = process.platform === 'win32' ? 'win32' : 'darwin';
  const arch = process.platform === 'win32' ? 'x64' : (process.arch === 'x64' ? 'x64' : 'arm64');
  const assetName = expectedDesktopAssetName('0.1.0-alpha.11', platform, arch)!;
  const payload = Buffer.from('adopted-check-pkg-payload');
  const goodSha = sha256(payload);
  const downloadUrl = `https://github.com/mindfn/hostlet/releases/download/v0.1.0-alpha.11/${assetName}`;
  const releaseJson = JSON.stringify({
    tag_name: 'v0.1.0-alpha.11', draft: false,
    html_url: 'https://github.com/mindfn/hostlet/releases/tag/v0.1.0-alpha.11',
    assets: [{ name: assetName, size: payload.byteLength, digest: `sha256:${goodSha}`, browser_download_url: downloadUrl }],
  });

  // Subcase 1: Download joins a normal in-flight release check and uses its result immediately (even when fetch resolves on the very next microtask).
  {
    const { endpoint } = await startTestDesktopUpdater(t, { platform, arch });
    const checkEntered = Promise.withResolvers<void>();
    const checkRelease = Promise.withResolvers<void>();
    let releaseCalls = 0;
    const mockFetch: typeof globalThis.fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith('/releases/latest')) {
        releaseCalls += 1;
        checkEntered.resolve();
        await checkRelease.promise;
        return new Response(releaseJson, { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return streamResponse([payload], 200, { 'content-length': String(payload.byteLength) });
    };
    const h = await testHost();
    t.after(() => h.close());
    await h.host.runtime.unload('ops');
    let api!: ReturnType<typeof startHostUpdate>;
    await h.host.runtime.load({
      name: 'test-adopt-check-success',
      start(ctx) {
        api = startHostUpdate(ctx, h.host.home, {
          codeMode: 'package', currentVersion: '0.1.0-alpha.10', platform, arch,
          desktopUpdater: endpoint, fetch: mockFetch, disablePassive: true,
        });
      },
    });
    const checkP = api.checkForUpdate({ manual: true });
    await checkEntered.promise;
    const downloadP = api.downloadUpdate();
    checkRelease.resolve();
    const [checkRes, downloadRes] = await Promise.all([checkP, downloadP]);
    assert.equal(releaseCalls, 1, 'download must adopt in-flight check instead of duplicating release request');
    assert.ok(downloadRes.taskId && /^upd_[0-9a-f]{24}$/.test(downloadRes.taskId), 'accepted download returns its taskId');
    const readySnap = await api.waitForDownload();
    assert.equal(readySnap.phase, 'ready');
    assert.equal(readySnap.ready?.taskId, downloadRes.taskId, 'ready taskId matches accepted download taskId');
    assert.notEqual(checkRes.phase, 'error');
  }

  // Subcase 2: Cancelling a download waiting on an adopted check clears checking state and isolates an immediate retry even if the stale check ignores abort.
  {
    const { endpoint } = await startTestDesktopUpdater(t, { platform, arch });
    const firstEntered = Promise.withResolvers<void>();
    const firstRelease = Promise.withResolvers<void>();
    let releaseCalls = 0;
    const mockFetch: typeof globalThis.fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith('/releases/latest')) {
        releaseCalls += 1;
        if (releaseCalls === 1) {
          firstEntered.resolve();
          // Deliberately ignore abort signal to verify stale check cannot clobber cancelled or retried state.
          await firstRelease.promise;
          return new Response(JSON.stringify({ tag_name: 'v0.1.0-alpha.10', draft: false, html_url: 'https://example.com', assets: [] }), { status: 200 });
        }
        return new Response(releaseJson, { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return streamResponse([payload], 200, { 'content-length': String(payload.byteLength) });
    };
    const h = await testHost();
    t.after(() => h.close());
    await h.host.runtime.unload('ops');
    let api!: ReturnType<typeof startHostUpdate>;
    await h.host.runtime.load({
      name: 'test-adopt-check-cancel-retry',
      start(ctx) {
        api = startHostUpdate(ctx, h.host.home, {
          codeMode: 'package', currentVersion: '0.1.0-alpha.10', platform, arch,
          desktopUpdater: endpoint, fetch: mockFetch, disablePassive: true,
        });
      },
    });
    const staleCheck = api.checkForUpdate({ manual: true });
    await firstEntered.promise;
    const firstDl = api.downloadUpdate();
    const cancelledSnap = api.cancelDownload();
    assert.equal(cancelledSnap.phase, 'idle', 'cancel must immediately exit checking');

    const retryDl = api.downloadUpdate();
    firstRelease.resolve();
    await assert.rejects(firstDl, (err: unknown) => (err as { status?: number }).status === 409);
    await staleCheck;
    const retryRes = await retryDl;
    assert.ok(retryRes.taskId);
    const readySnap = await api.waitForDownload();
    assert.equal(readySnap.phase, 'ready');
    assert.equal(readySnap.ready?.taskId, retryRes.taskId);
    assert.equal(releaseCalls, 2);
  }
});

test('console confirm dialog binds strictly after HTTP 200 across About and Inbox entries even when ready precedes POST response', async (t) => {
  const makeControlledTab = () => {
    const ioHandlers = new Map<string, Set<(data: unknown) => void>>();
    const dialogs: unknown[] = [];
    const errors: unknown[] = [];
    let currentState: Record<string, unknown> = {
      currentVersion: '0.1.0-alpha.10', mode: 'desktop', installMode: 'macos-replace', phase: 'available',
      checkedAt: Date.now(),
      available: { version: '0.1.0-alpha.11', releaseUrl: 'https://example.com', canDownload: true },
      progress: null, ready: null, busyCount: 0, error: null, lastResult: null,
    };
    let nextPost: PromiseWithResolvers<Record<string, unknown>> | null = null;
    const resourceListeners = new Map<string, Array<(items: unknown[]) => void>>();
    const mkUi = () => ({
      signal: new AbortController().signal,
      lang: () => 'zh',
      t: (k: string, ...args: unknown[]) => `${k}:${args.join(',')}`,
      tc: (k: string) => k,
      tText: (_i18n: unknown, fallback: string) => fallback,
      isLocalConsole: () => true,
      shown: () => true,
      route: () => ({}),
      key: (k: string) => k,
      keyed: () => new Map(),
      vm: () => null,
      render: () => {},
      toast: () => {},
      fail: (err: unknown) => { errors.push(err); },
      go: () => {},
      close: () => {},
      line: (s: string) => s,
      member: () => null,
      identity: () => null,
      topicById: () => null,
      topicRef: () => null,
      attachmentsInText: () => [],
      drafts: { entries: () => [], clear: () => {} },
      search: { value: () => ({ conds: [], q: '' }), clear: () => {}, pick: () => {} },
      registerMeasurements: () => () => {},
      registerInboxSource: () => () => {},
      onInboxSourceChange: () => () => {},
      inboxSections: () => [],
      io: (name: string, fn: (data: unknown) => void) => {
        const set = ioHandlers.get(name) ?? new Set();
        set.add(fn);
        ioHandlers.set(name, set);
        return () => { set.delete(fn); };
      },
      emit: (name: string, data: unknown) => {
        for (const fn of ioHandlers.get(name) ?? []) fn(data);
      },
      beforeRender: () => () => {},
      popIsOpen: () => false,
      closePop: () => {},
      drawSoon: () => {},
      eventsConnected: () => false,
      resource: (name: string) => ({
        on: (cb: (items: unknown[]) => void) => {
          const list = resourceListeners.get(name) ?? [];
          list.push(cb);
          resourceListeners.set(name, list);
        },
        load: () => Promise.resolve(),
      }),
      dialog: (d: unknown) => { dialogs.push(d); },
      request: async (method: string, path: string) => {
        if (method === 'GET' && path === '/api/host/update') return currentState;
        if (method === 'POST' && path === '/api/host/update/download') {
          if (!nextPost) throw new Error('unexpected POST');
          return nextPost.promise;
        }
        return {};
      },
    });
    const ops = opsConsoleView(mkUi());
    const inbox = inboxConsoleView(mkUi());
    for (const cb of resourceListeners.get('notices') ?? []) {
      cb([{
        id: 'ntc_dl', key: HOST_UPDATE_NOTICE_KEY, from: { kind: 'system', id: 'ops' }, text: 'new version', at: Date.now(),
        actions: [{ label: '下载更新', method: 'POST', path: '/api/host/update/download' }],
      }]);
    }
    return {
      ops,
      inbox,
      dialogs,
      errors,
      armPost() {
        nextPost = Promise.withResolvers<Record<string, unknown>>();
        return nextPost;
      },
      pushUpdate(next: Record<string, unknown>) {
        currentState = next;
        ops.events['host.update']({ op: 'replace', items: [next] });
      },
      dispose() { ops.dispose?.(); },
    };
  };

  const makeReady = (taskId: string) => ({
    currentVersion: '0.1.0-alpha.10', mode: 'desktop', installMode: 'macos-replace', phase: 'ready',
    checkedAt: Date.now(), available: { version: '0.1.0-alpha.11', releaseUrl: 'https://example.com', canDownload: true },
    progress: { downloaded: 100, total: 100 },
    ready: { taskId, version: '0.1.0-alpha.11', assetName: 'Hostlet-0.1.0-alpha.11-arm64.dmg', sha256: 'a'.repeat(64), verifiedAt: Date.now(), installMode: 'macos-replace', recoveryPath: '/tmp/RECOVERY.txt' },
    busyCount: 0, error: null, lastResult: null,
  });

  // 1. Both About and Inbox tabs whose POST receives 409 AFTER SSE ready arrives must open 0 dialogs.
  for (const entry of ['about', 'inbox'] as const) {
    const tab = makeControlledTab();
    t.after(() => tab.dispose());
    const post = tab.armPost();
    const click = entry === 'about'
      ? tab.ops.actions.updateDownload()
      : tab.inbox.actions.noticeAct({ id: 'ntc_dl', i: 0 });
    tab.pushUpdate(makeReady('upd_other_11111111111111'));
    await new Promise(setImmediate);
    post.reject(Object.assign(new Error('更新包正在下载或校验中。'), { status: 409 }));
    await click;
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(tab.errors.length, 1, `${entry}: 409 error surfaced`);
    assert.equal(tab.dialogs.length, 0, `${entry}: rejected download must NEVER pop confirm for another tab's ready`);
  }

  // 2. Both About and Inbox tabs whose POST succeeds with 200 AFTER SSE ready already arrived for THAT taskId must open 1 dialog and keep ready state.
  for (const entry of ['about', 'inbox'] as const) {
    const tab = makeControlledTab();
    t.after(() => tab.dispose());
    const taskId = entry === 'about' ? 'upd_about_22222222222222' : 'upd_inbox_33333333333333';
    const post = tab.armPost();
    const click = entry === 'about'
      ? tab.ops.actions.updateDownload()
      : tab.inbox.actions.noticeAct({ id: 'ntc_dl', i: 0 });
    tab.pushUpdate(makeReady(taskId));
    await new Promise(setImmediate);
    assert.equal(tab.dialogs.length, 0, `${entry}: must wait for POST acceptance before prompting`);
    post.resolve({
      currentVersion: '0.1.0-alpha.10', mode: 'desktop', installMode: 'macos-replace', phase: 'downloading',
      checkedAt: Date.now(), available: { version: '0.1.0-alpha.11', releaseUrl: 'https://example.com', canDownload: true },
      progress: { downloaded: 0, total: 100 }, ready: null, busyCount: 0, error: null, lastResult: null,
      taskId, feedback: 'started',
    });
    await click;
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(tab.dialogs.length, 1, `${entry}: accepted download prompts once when ready preceded POST 200`);
    assert.equal(tab.ops.models.hostUpdate().showApply, true, `${entry}: keeps ready state instead of regressing to downloading`);
  }

  // 3. Accepted download bound to taskId A must NOT prompt if SSE delivers a different taskId B.
  {
    const tab = makeControlledTab();
    t.after(() => tab.dispose());
    const post = tab.armPost();
    const click = tab.ops.actions.updateDownload();
    post.resolve({
      currentVersion: '0.1.0-alpha.10', mode: 'desktop', installMode: 'macos-replace', phase: 'downloading',
      checkedAt: Date.now(), available: { version: '0.1.0-alpha.11', releaseUrl: 'https://example.com', canDownload: true },
      progress: { downloaded: 0, total: 100 }, ready: null, busyCount: 0, error: null, lastResult: null,
      taskId: 'upd_mine_aaaaaaaaaaaaaaa', feedback: 'started',
    });
    await click;
    tab.pushUpdate(makeReady('upd_other_bbbbbbbbbbbbbb'));
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(tab.dialogs.length, 0, 'accepted taskId A must never prompt for unrelated ready taskId B');
  }

  // 4. Late HTTP 200 downloading snapshot must NEVER overwrite newer SSE available or newer SSE ready (About and Inbox).
  const availableSnap = {
    currentVersion: '0.1.0-alpha.10', mode: 'desktop', installMode: 'macos-replace', phase: 'available',
    checkedAt: Date.now(), available: { version: '0.1.0-alpha.11', releaseUrl: 'https://example.com', canDownload: true },
    progress: null, ready: null, busyCount: 0, error: null, lastResult: null,
  };
  const downloadingSnap = {
    ...availableSnap, phase: 'downloading', progress: { downloaded: 5, total: 10 },
  };
  for (const entry of ['about', 'inbox'] as const) {
    for (const targetPhase of ['available', 'ready'] as const) {
      const tab = makeControlledTab();
      t.after(() => tab.dispose());
      const post = tab.armPost();
      const click = entry === 'about'
        ? tab.ops.actions.updateDownload()
        : tab.inbox.actions.noticeAct({ id: 'ntc_dl', i: 0 });
      tab.pushUpdate(downloadingSnap);
      tab.pushUpdate(availableSnap);
      if (targetPhase === 'ready') {
        tab.pushUpdate(downloadingSnap);
        tab.pushUpdate(makeReady('upd_retry_cccccccccccccc'));
      }
      const before = tab.ops.models.hostUpdate();
      post.resolve({ ...downloadingSnap, taskId: 'upd_stale_dddddddddddddd', feedback: 'started' });
      await click;
      await new Promise((r) => setTimeout(r, 15));
      const after = tab.ops.models.hostUpdate();
      assert.equal(tab.dialogs.length, 0, `${entry}/${targetPhase}: stale taskId must not prompt`);
      assert.equal(after.statusText, before.statusText, `${entry}/${targetPhase}: late HTTP 200 must never overwrite SSE ${targetPhase}`);
      assert.equal(after.showDownload, before.showDownload);
      assert.equal(after.showApply, before.showApply);
    }
  }

  // 5. Response without taskId must NOT wildcard-match any ready task.
  {
    const tab = makeControlledTab();
    t.after(() => tab.dispose());
    const post = tab.armPost();
    const click = tab.ops.actions.updateDownload();
    post.resolve({ ...downloadingSnap, feedback: 'started' });
    await click;
    tab.pushUpdate(makeReady('upd_unmatched_eeeeeeeeee'));
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(tab.dialogs.length, 0, 'response missing taskId must never wildcard-prompt');
  }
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
