import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import {
  buildMacHelperScript, buildWindowsHelperScript, createDesktopUpdater,
  expectedDesktopAssetName, inspectMacReplaceTarget, resolveUpdaterSocketPath, UPDATER_KEY_HEADER,
  // @ts-expect-error The desktop shell is plain JavaScript without types.
} from '../packages/desktop/updater.mjs';

const sha256 = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');

function callUpdater(socketPath: string, key: string | null, method: string, path: string, body?: unknown) {
  return new Promise<{ status: number; body: Record<string, unknown> }>((resolveCall, rejectCall) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const headers: Record<string, string> = { host: 'updater' };
    if (key !== null) headers[UPDATER_KEY_HEADER] = key;
    if (payload) {
      headers['content-type'] = 'application/json';
      headers['content-length'] = String(Buffer.byteLength(payload));
    }
    const req = request({ socketPath, agent: false, method, path, headers }, async (res) => {
      let text = '';
      for await (const chunk of res.setEncoding('utf8')) text += chunk;
      resolveCall({ status: res.statusCode ?? 500, body: text ? JSON.parse(text) : {} });
    });
    req.once('error', rejectCall);
    if (payload) req.end(payload);
    else req.end();
  });
}

function makeFakeMacApp(dir: string, version: string, name = 'Hostlet.app') {
  const appPath = join(dir, name);
  mkdirSync(join(appPath, 'Contents', 'MacOS'), { recursive: true });
  writeFileSync(join(appPath, 'Contents', 'Info.plist'), `<plist><string>${version}</string></plist>`);
  writeFileSync(join(appPath, 'Contents', 'MacOS', 'Hostlet'), `#!/bin/sh\necho "${version}"\n`, { mode: 0o755 });
  return appPath;
}

function createRealMacDmg(workDir: string, dmgPath: string, version: string) {
  const srcRoot = join(workDir, `dmg-src-${version}`);
  mkdirSync(srcRoot, { recursive: true });
  makeFakeMacApp(srcRoot, version);
  execFileSync('/usr/bin/hdiutil', [
    'create', '-quiet', '-volname', `Hostlet ${version}`, '-srcfolder', srcRoot, '-ov', '-format', 'UDZO', dmgPath,
  ], { stdio: 'inherit' });
  return sha256(readFileSync(dmgPath));
}

async function waitUntil(check: () => boolean, timeoutMs = 10_000, label = 'condition') {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

test('updater private socket enforces key auth, rejects symlinks, and moves package to exclusive job dir before hashing', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'hl-du-auth-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const userDataDir = join(root, 'userData');
  const appsDir = join(root, 'apps');
  const platform = process.platform === 'win32' ? 'win32' : 'darwin';
  const arch = process.platform === 'win32' ? 'x64' : (process.arch === 'x64' ? 'x64' : 'arm64');
  const key = randomBytes(32).toString('base64url');
  const socketPath = resolveUpdaterSocketPath(userDataDir);
  const appPath = platform === 'darwin' ? makeFakeMacApp(appsDir, '0.1.0-alpha.10') : undefined;
  const updater = createDesktopUpdater({
    userDataDir, socketPath, key, platform, arch, appVersion: '0.1.0-alpha.10',
    isPackaged: true, appPath, programDir: join(root, 'prog'), helperHeadless: true,
    requestHostStop: () => ({ promise: Promise.resolve({ clean: true, code: 0, signal: null }), cancel: () => {} }),
  });
  await updater.start();
  try {
    const noKey = await callUpdater(socketPath, null, 'GET', '/info');
    assert.equal(noKey.status, 403);
    const wrongKey = await callUpdater(socketPath, 'wrong-key-'.padEnd(32, 'x'), 'GET', '/info');
    assert.equal(wrongKey.status, 403);
    const okInfo = await callUpdater(socketPath, key, 'GET', '/info');
    assert.equal(okInfo.status, 200);

    // Reject symlink in incomingDir.
    const assetName = expectedDesktopAssetName('0.1.0-alpha.11', platform, arch)!;
    const outsideFile = join(root, 'outside.bin');
    writeFileSync(outsideFile, 'outside');
    if (platform !== 'win32') {
      symlinkSync(outsideFile, join(updater.incomingDir, assetName));
      const symRes = await callUpdater(socketPath, key, 'POST', '/apply', {
        taskId: 'upd_aaaaaaaaaaaaaaaa', version: '0.1.0-alpha.11', assetName,
        expectedSha256: sha256('outside'), expectedHomeDir: join(root, 'home'),
      });
      assert.equal(symRes.status, 400);
      rmSync(join(updater.incomingDir, assetName), { force: true });
    }

    // Tampered hash rejected after exclusive move; incoming file removed and job dir cleaned.
    writeFileSync(join(updater.incomingDir, assetName), 'wrong-bytes');
    const hashFail = await callUpdater(socketPath, key, 'POST', '/apply', {
      taskId: 'upd_bbbbbbbbbbbbbbbb', version: '0.1.0-alpha.11', assetName,
      expectedSha256: sha256('expected-bytes'), expectedHomeDir: join(root, 'home'),
    });
    assert.equal(hashFail.status, 400);
    assert.equal(existsSync(join(updater.incomingDir, assetName)), false, 'file was moved out of incomingDir before hashing');
    assert.equal(existsSync(join(updater.jobsDir, 'upd_bbbbbbbbbbbbbbbb')), false, 'failed jobDir cleaned up');
  } finally {
    await updater.close();
  }
});

test('Acceptance Gate 1: upgrade stop timeout cancels cleanly without force-kill, ignores late exit, and preserves package', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'hl-du-timeout-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const userDataDir = join(root, 'userData');
  const appsDir = join(root, 'apps');
  const platform = process.platform === 'win32' ? 'win32' : 'darwin';
  const arch = process.platform === 'win32' ? 'x64' : (process.arch === 'x64' ? 'x64' : 'arm64');
  const key = randomBytes(32).toString('base64url');
  const socketPath = resolveUpdaterSocketPath(userDataDir);
  const appPath = platform === 'darwin' ? makeFakeMacApp(appsDir, '0.1.0-alpha.10') : undefined;

  let stopCancelled = false;
  let forceKilled = false;
  let helperSpawned = false;
  let exitAppCalled = false;
  let triggerLateExit!: (res: { clean: boolean; code: number | null; signal: string | null }) => void;

  const updater = createDesktopUpdater({
    userDataDir, socketPath, key, platform, arch, appVersion: '0.1.0-alpha.10',
    isPackaged: true, appPath, programDir: join(root, 'prog'), helperHeadless: true,
    stopTimeoutMs: 120,
    requestHostStop: () => ({
      promise: new Promise((resolve) => { triggerLateExit = resolve; }),
      cancel: () => { stopCancelled = true; },
    }),
    spawnHelper: () => { helperSpawned = true; throw new Error('must never spawn helper after stop timeout'); },
    exitForUpgrade: () => { exitAppCalled = true; },
    onUpgradeFailed: () => { forceKilled = true; },
  });
  await updater.start();
  try {
    const assetName = expectedDesktopAssetName('0.1.0-alpha.11', platform, arch)!;
    const content = Buffer.from('valid-package-content');
    writeFileSync(join(updater.incomingDir, assetName), content);

    const taskId = 'upd_1111222233334444';
    const res = await callUpdater(socketPath, key, 'POST', '/apply', {
      taskId, version: '0.1.0-alpha.11', assetName,
      expectedSha256: sha256(content), expectedHomeDir: join(root, 'home'), expectedTopicsDir: join(root, 'home', 'topics'),
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.mode, 'restarting');

    await waitUntil(() => existsSync(updater.lastResultFile), 3_000, 'stop-timeout settlement');
    assert.equal(stopCancelled, true, 'stop request cancel() must be invoked on timeout');
    assert.equal(forceKilled, false, 'must NOT force-kill or trigger fatal failure exit on stop timeout');
    assert.equal(helperSpawned, false, 'must NOT spawn helper after stop timeout');
    assert.equal(exitAppCalled, false, 'desktop shell must stay alive after stop timeout');
    assert.equal(existsSync(updater.pendingFile), false);
    const result = JSON.parse(readFileSync(updater.lastResultFile, 'utf8'));
    assert.equal(result.taskId, taskId);
    assert.equal(result.status, 'failed');
    assert.equal(result.stage, 'stop-timeout');
    assert.equal(result.oldIntact, true);
    assert.ok(existsSync(result.packagePath), 'verified package preserved after stop-timeout');
    assert.ok(existsSync(updater.recoveryPath), 'RECOVERY.txt written');

    // Fire a late clean exit after timeout cancellation — must NEVER spawn helper!
    triggerLateExit({ clean: true, code: 0, signal: null });
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(helperSpawned, false, 'late exit after timeout must never trigger helper');
    assert.equal(exitAppCalled, false);
  } finally {
    await updater.close();
  }
});

test('Acceptance Gate 1b: helper spawn error, immediate exit after PID, and delayed helper past confirmation window never install', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'hl-du-helperfail-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const platform = process.platform === 'win32' ? 'win32' : 'darwin';
  const arch = process.platform === 'win32' ? 'x64' : (process.arch === 'x64' ? 'x64' : 'arm64');
  const assetName = expectedDesktopAssetName('0.1.0-alpha.11', platform, arch)!;
  const content = Buffer.from('helper-fail-pkg');

  // Sub-case A: helper emits 'spawn' then immediately exits with code 1 without writing helper-started.json.
  {
    const dir = join(root, 'imm-exit');
    const userDataDir = join(dir, 'userData');
    const appsDir = join(dir, 'apps');
    const key = randomBytes(32).toString('base64url');
    const sock = resolveUpdaterSocketPath(userDataDir);
    const appPath = platform === 'darwin' ? makeFakeMacApp(appsDir, '0.1.0-alpha.10') : undefined;
    let failedRecord: Record<string, unknown> | null = null;
    const updater = createDesktopUpdater({
      userDataDir, socketPath: sock, key, platform, arch, appVersion: '0.1.0-alpha.10',
      isPackaged: true, appPath, programDir: join(dir, 'prog'), helperHeadless: true,
      requestHostStop: () => ({ promise: Promise.resolve({ clean: true, code: 0, signal: null }), cancel: () => {} }),
      spawnHelper: () => {
        const fake = new EventEmitter() as EventEmitter & { pid: number; unref: () => void };
        fake.pid = 99999;
        fake.unref = () => {};
        setImmediate(() => { fake.emit('spawn'); fake.emit('exit', 1, null); });
        return fake;
      },
      onUpgradeFailed: (rec: Record<string, unknown>) => { failedRecord = rec; },
    });
    await updater.start();
    try {
      writeFileSync(join(updater.incomingDir, assetName), content);
      await callUpdater(sock, key, 'POST', '/apply', {
        taskId: 'upd_aaaa1111bbbb2222', version: '0.1.0-alpha.11', assetName,
        expectedSha256: sha256(content), expectedHomeDir: join(dir, 'home'),
      });
      await waitUntil(() => failedRecord !== null, 3_000, 'immediate-exit settlement');
      assert.equal(failedRecord!.stage, 'helper-launch');
      assert.equal(failedRecord!.oldIntact, true);
      assert.ok(existsSync(String(failedRecord!.packagePath)));
    } finally {
      await updater.close();
    }
  }

  // Sub-case B (macOS real script): delayed helper wakes up AFTER launch window expired and pending.json was cleared -> aborts as not-armed without modifying app!
  if (process.platform === 'darwin') {
    const dir = join(root, 'delayed-helper');
    const userDataDir = join(dir, 'userData');
    const appsDir = join(dir, 'apps');
    const key = randomBytes(32).toString('base64url');
    const sock = resolveUpdaterSocketPath(userDataDir);
    const appPath = makeFakeMacApp(appsDir, '0.1.0-alpha.10');
    const dmgPath = join(dir, 'incoming.dmg');
    const dmgSha = createRealMacDmg(dir, dmgPath, '0.1.0-alpha.11');
    let failedRecord: Record<string, unknown> | null = null;
    const updater = createDesktopUpdater({
      userDataDir, socketPath: sock, key, platform: 'darwin', arch, appVersion: '0.1.0-alpha.10',
      isPackaged: true, appPath, helperHeadless: true,
      desktopPid: 999999, // already gone so helper proceeds straight to pending.json armed check
      helperStartTimeoutMs: 150,
      helperOverrides: { startupDelayMs: 500 },
      requestHostStop: () => ({ promise: Promise.resolve({ clean: true, code: 0, signal: null }), cancel: () => {} }),
      onUpgradeFailed: (rec: Record<string, unknown>) => { failedRecord = rec; },
    });
    await updater.start();
    try {
      writeFileSync(join(updater.incomingDir, assetName), readFileSync(dmgPath));
      const taskId = 'upd_cccc3333dddd4444';
      await callUpdater(sock, key, 'POST', '/apply', {
        taskId, version: '0.1.0-alpha.11', assetName,
        expectedSha256: dmgSha, expectedHomeDir: join(dir, 'home'),
      });
      await waitUntil(() => failedRecord !== null, 3_000, 'delayed helper timeout settlement');
      assert.equal(failedRecord!.stage, 'helper-launch');
      assert.equal(existsSync(updater.pendingFile), false);
      const reportPath = join(updater.jobsDir, taskId, 'helper-report.json');
      await waitUntil(() => existsSync(reportPath), 5_000, 'delayed helper wakes up and writes not-armed report');
      const report = JSON.parse(readFileSync(reportPath, 'utf8'));
      assert.equal(report.outcome, 'not-armed');
      assert.match(readFileSync(join(appPath, 'Contents', 'Info.plist'), 'utf8'), /0\.1\.0-alpha\.10/, 'app must remain untouched');
    } finally {
      await updater.close();
    }
  }
});

test('Acceptance Gate 2: single terminal settlement when boot failure/helper timeout races with late confirm-boot', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'hl-du-single-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const key = randomBytes(32).toString('base64url');
  const sock = resolveUpdaterSocketPath(root);
  const homeDir = join(root, 'home');
  const topicsDir = join(homeDir, 'topics');
  mkdirSync(topicsDir, { recursive: true });
  const updater = createDesktopUpdater({
    userDataDir: root, socketPath: sock, key, appVersion: '0.1.0-alpha.11', isPackaged: true,
  });

  // Case A: helper wrote boot-wait-timeout observation, THEN new shell confirms boot -> single succeeded outcome.
  const taskA = 'upd_1111aaaa2222bbbb';
  mkdirSync(join(updater.jobsDir, taskA), { recursive: true });
  const pkgA = join(updater.jobsDir, taskA, 'Hostlet-0.1.0-alpha.11-arm64.dmg');
  writeFileSync(pkgA, 'pkg');
  writeFileSync(join(updater.jobsDir, taskA, 'helper-report.json'), JSON.stringify({
    taskId: taskA, outcome: 'boot-wait-timeout', oldIntact: false, at: Date.now(),
  }));
  writeFileSync(updater.pendingFile, JSON.stringify({
    taskId: taskA, stage: 'armed', fromVersion: '0.1.0-alpha.10', targetVersion: '0.1.0-alpha.11',
    expectedHomeDir: homeDir, expectedTopicsDir: topicsDir, packagePath: pkgA,
  }));
  const bootA = updater.reconcileOnBoot();
  assert.equal(bootA.pendingBoot?.taskId, taskA, 'boot-wait-timeout observation does not abort running target version');
  const confirmed = updater.confirmBoot({ version: '0.1.0-alpha.11', homeDir, topicsDir });
  assert.equal(confirmed.settled, true);
  assert.equal(confirmed.lastResult?.status, 'succeeded');
  // Late failure settlement for same taskId MUST be a no-op!
  const lateFail = updater.settlePending(taskA, { status: 'failed', stage: 'boot-not-ready', error: 'late' });
  assert.equal(lateFail.settled, false);
  assert.equal(lateFail.alreadySettled, true);
  assert.equal(lateFail.result?.status, 'succeeded');

  // Case B: boot fails first via settleBootFailure, THEN a late confirm-boot arrives -> stays failed, single terminal record!
  const taskB = 'upd_3333cccc4444dddd';
  mkdirSync(join(updater.jobsDir, taskB), { recursive: true });
  const pkgB = join(updater.jobsDir, taskB, 'Hostlet-0.1.0-alpha.11-arm64.dmg');
  writeFileSync(pkgB, 'pkg');
  writeFileSync(updater.pendingFile, JSON.stringify({
    taskId: taskB, stage: 'armed', fromVersion: '0.1.0-alpha.10', targetVersion: '0.1.0-alpha.11',
    expectedHomeDir: homeDir, expectedTopicsDir: topicsDir, packagePath: pkgB,
  }));
  const failed = updater.settleBootFailure('boot-not-ready', 'host did not start in time');
  assert.equal(failed?.status, 'failed');
  assert.equal(failed?.stage, 'boot-not-ready');
  assert.ok(existsSync(pkgB), 'verified package preserved on boot failure');
  const lateConfirm = updater.confirmBoot({ version: '0.1.0-alpha.11', homeDir, topicsDir });
  assert.equal(lateConfirm.settled, false);
  assert.equal(lateConfirm.lastResult?.status, 'failed');
  assert.equal(lateConfirm.lastResult?.taskId, taskB);

  // Case C: topicsDir mismatch on confirmBoot -> rejected as home-dir-mismatch, package preserved.
  const taskC = 'upd_5555eeee6666ffff';
  mkdirSync(join(updater.jobsDir, taskC), { recursive: true });
  const pkgC = join(updater.jobsDir, taskC, 'Hostlet-0.1.0-alpha.11-arm64.dmg');
  writeFileSync(pkgC, 'pkg');
  writeFileSync(updater.pendingFile, JSON.stringify({
    taskId: taskC, stage: 'armed', fromVersion: '0.1.0-alpha.10', targetVersion: '0.1.0-alpha.11',
    expectedHomeDir: homeDir, expectedTopicsDir: topicsDir, packagePath: pkgC,
  }));
  const wrongTopics = join(root, 'other-topics');
  mkdirSync(wrongTopics, { recursive: true });
  const mismatch = updater.confirmBoot({ version: '0.1.0-alpha.11', homeDir, topicsDir: wrongTopics });
  assert.equal(mismatch.lastResult?.status, 'failed');
  assert.equal(mismatch.lastResult?.stage, 'home-dir-mismatch');
  assert.ok(existsSync(pkgC));
});

function spawnDummyDesktop(t: { after: (fn: () => void) => void }) {
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' });
  t.after(() => { try { child.kill('SIGKILL'); } catch {} });
  return {
    pid: child.pid!,
    exit: () => { try { child.kill('SIGKILL'); } catch {} },
  };
}

let sharedMacDmgFixture: { root: string; arch: 'x64' | 'arm64'; assetName: string; dmgSha: string; dmgBytes: Buffer } | null = null;

function getSharedMacDmgFixture() {
  if (sharedMacDmgFixture) return sharedMacDmgFixture;
  const root = mkdtempSync(join(tmpdir(), 'hl-du-mac-dmg-'));
  const arch = process.arch === 'x64' ? 'x64' : 'arm64';
  const assetName = expectedDesktopAssetName('0.1.0-alpha.11', 'darwin', arch)!;
  const dmgPath = join(root, 'build.dmg');
  const dmgSha = createRealMacDmg(root, dmgPath, '0.1.0-alpha.11');
  const dmgBytes = readFileSync(dmgPath);
  sharedMacDmgFixture = { root, arch, assetName, dmgSha, dmgBytes };
  return sharedMacDmgFixture;
}

after(() => {
  if (sharedMacDmgFixture) {
    rmSync(sharedMacDmgFixture.root, { recursive: true, force: true });
    sharedMacDmgFixture = null;
  }
});

test('Acceptance Gate 3a (macOS real DMG): data-inside-app guard and read-only parent fallback refuse auto-replace', (t) => {
  if (process.platform !== 'darwin') return;
  const root = mkdtempSync(join(tmpdir(), 'hl-du-mac-guard-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  // 1. Pre-rename data-inside-app guard refuses auto-replace.
  {
    const dir = join(root, 'data-in-app');
    const appPath = makeFakeMacApp(dir, '0.1.0-alpha.10');
    const insideHome = join(appPath, 'Contents', 'UserData');
    mkdirSync(insideHome, { recursive: true });
    const check = inspectMacReplaceTarget(appPath, [insideHome], { liveProbe: true });
    assert.equal(check.ok, false);
    assert.equal(check.reason, 'data-inside-app');
  }

  // 2. Read-only directory triggers open-dmg fallback without touching appPath.
  {
    const dir = join(root, 'ro-parent');
    const appsDir = join(dir, 'Applications');
    const appPath = makeFakeMacApp(appsDir, '0.1.0-alpha.10');
    chmodSync(appsDir, 0o555);
    try {
      const check = inspectMacReplaceTarget(appPath, [], { liveProbe: true });
      assert.equal(check.ok, false);
    } finally {
      chmodSync(appsDir, 0o755);
    }
  }
});

test('Acceptance Gate 3b (macOS real DMG): atomic replace upgrades app, keeps backup until confirmBoot, and cleans up after', async (t) => {
  if (process.platform !== 'darwin') return;
  const { arch, assetName, dmgSha, dmgBytes } = getSharedMacDmgFixture();
  const dir = mkdtempSync(join(tmpdir(), 'hl-du-mac-replace-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const userDataDir = join(dir, 'userData');
  const appsDir = join(dir, 'apps');
  const key = randomBytes(32).toString('base64url');
  const sock = resolveUpdaterSocketPath(userDataDir);
  const appPath = makeFakeMacApp(appsDir, '0.1.0-alpha.10');
  const homeDir = join(dir, 'home');
  const topicsDir = join(homeDir, 'topics');
  mkdirSync(topicsDir, { recursive: true });
  const launchedFlag = join(dir, 'launched.txt');

  const dummy = spawnDummyDesktop(t);
  let exited = false;
  const updater = createDesktopUpdater({
    userDataDir, socketPath: sock, key, platform: 'darwin', arch, appVersion: '0.1.0-alpha.10',
    isPackaged: true, appPath, helperHeadless: true,
    desktopPid: dummy.pid,
    helperBootObserveSec: 5,
    helperOverrides: { launchCommand: `echo launched > '${launchedFlag}'; sleep 0.2` },
    requestHostStop: () => ({ promise: Promise.resolve({ clean: true, code: 0, signal: null }), cancel: () => {} }),
    exitForUpgrade: () => { exited = true; dummy.exit(); },
  });
  await updater.start();
  try {
    writeFileSync(join(updater.incomingDir, assetName), dmgBytes);
    const taskId = 'upd_aa11bb22cc33dd44';
    const res = await callUpdater(sock, key, 'POST', '/apply', {
      taskId, version: '0.1.0-alpha.11', assetName,
      expectedSha256: dmgSha, expectedHomeDir: homeDir, expectedTopicsDir: topicsDir,
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.mode, 'restarting');
    await waitUntil(() => exited && existsSync(launchedFlag), 20_000, 'real DMG replace and launch');
    assert.match(readFileSync(join(appPath, 'Contents', 'Info.plist'), 'utf8'), /0\.1\.0-alpha\.11/);
    const backupPath = join(dirname(appPath), `.Hostlet.backup-${taskId}.app`);
    assert.equal(existsSync(backupPath), true, 'task-isolated backup kept until boot confirmation');

    // Simulate new app v0.1.0-alpha.11 starting and confirming host.started on original home + topics.
    const newUpdater = createDesktopUpdater({
      userDataDir, socketPath: resolveUpdaterSocketPath(join(dir, 'next')), key, platform: 'darwin', arch,
      appVersion: '0.1.0-alpha.11', isPackaged: true, appPath,
    });
    const boot = newUpdater.reconcileOnBoot();
    assert.equal(boot.pendingBoot?.taskId, taskId);
    const done = newUpdater.confirmBoot({ version: '0.1.0-alpha.11', homeDir, topicsDir });
    assert.equal(done.lastResult?.status, 'succeeded');
    assert.equal(existsSync(backupPath), false, 'backup removed after confirmed boot');
    assert.equal(existsSync(join(updater.jobsDir, taskId)), false, 'verified DMG cleaned after confirmed boot');
  } finally {
    await updater.close();
  }
});

test('Acceptance Gate 3c (macOS real DMG): rollback on second-mv failure restores original app and records oldIntact: true', async (t) => {
  if (process.platform !== 'darwin') return;
  const { arch, assetName, dmgSha, dmgBytes } = getSharedMacDmgFixture();
  const dir = mkdtempSync(join(tmpdir(), 'hl-du-mac-rollback-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const userDataDir = join(dir, 'userData');
  const appsDir = join(dir, 'apps');
  const key = randomBytes(32).toString('base64url');
  const sock = resolveUpdaterSocketPath(userDataDir);
  const appPath = makeFakeMacApp(appsDir, '0.1.0-alpha.10');
  const homeDir = join(dir, 'home');
  mkdirSync(homeDir, { recursive: true });
  const relaunchedOld = join(dir, 'old-relaunched.txt');

  const dummy = spawnDummyDesktop(t);
  const updater = createDesktopUpdater({
    userDataDir, socketPath: sock, key, platform: 'darwin', arch, appVersion: '0.1.0-alpha.10',
    isPackaged: true, appPath, helperHeadless: true, desktopPid: dummy.pid,
    helperOverrides: { simulateFailStage: 'second-mv', relaunchOldCommand: `echo old > '${relaunchedOld}'` },
    requestHostStop: () => ({ promise: Promise.resolve({ clean: true, code: 0, signal: null }), cancel: () => {} }),
    exitForUpgrade: () => { dummy.exit(); },
  });
  await updater.start();
  try {
    writeFileSync(join(updater.incomingDir, assetName), dmgBytes);
    const taskId = 'upd_ee55ff66aa77bb88';
    await callUpdater(sock, key, 'POST', '/apply', {
      taskId, version: '0.1.0-alpha.11', assetName,
      expectedSha256: dmgSha, expectedHomeDir: homeDir,
    });
    const reportPath = join(updater.jobsDir, taskId, 'helper-report.json');
    await waitUntil(() => existsSync(reportPath), 20_000, 'rollback report');
    await waitUntil(() => !existsSync(join(updater.jobsDir, taskId, 'mnt')), 8_000, 'rollback helper detaches mount dir');
    const report = JSON.parse(readFileSync(reportPath, 'utf8'));
    assert.equal(report.outcome, 'swap-rollback');
    assert.equal(report.oldIntact, true);
    assert.match(readFileSync(join(appPath, 'Contents', 'Info.plist'), 'utf8'), /0\.1\.0-alpha\.10/);
    const reconciled = updater.reconcileOnBoot();
    assert.equal(reconciled.settled?.status, 'failed');
    assert.equal(reconciled.settled?.stage, 'swap-rollback');
    assert.equal(reconciled.settled?.oldIntact, true);
  } finally {
    await updater.close();
  }
});

test('Acceptance Gate 3d (macOS real DMG): mid-swap interruption recovers intact from pre-announced RECOVERY.txt', async (t) => {
  if (process.platform !== 'darwin') return;
  const { arch, assetName, dmgSha, dmgBytes } = getSharedMacDmgFixture();
  const dir = mkdtempSync(join(tmpdir(), 'hl-du-mac-recover-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const userDataDir = join(dir, 'userData');
  const appsDir = join(dir, 'apps');
  const key = randomBytes(32).toString('base64url');
  const sock = resolveUpdaterSocketPath(userDataDir);
  const appPath = makeFakeMacApp(appsDir, '0.1.0-alpha.10');
  const homeDir = join(dir, 'home');
  mkdirSync(homeDir, { recursive: true });
  writeFileSync(join(homeDir, 'user-data.txt'), 'precious-data');

  const dummy = spawnDummyDesktop(t);
  const updater = createDesktopUpdater({
    userDataDir, socketPath: sock, key, platform: 'darwin', arch, appVersion: '0.1.0-alpha.10',
    isPackaged: true, appPath, helperHeadless: true, desktopPid: dummy.pid,
    helperOverrides: { simulateFailStage: 'mid-swap-crash' },
    requestHostStop: () => ({ promise: Promise.resolve({ clean: true, code: 0, signal: null }), cancel: () => {} }),
    exitForUpgrade: () => { dummy.exit(); },
  });
  await updater.start();
  try {
    writeFileSync(join(updater.incomingDir, assetName), dmgBytes);
    const taskId = 'upd_9988776655443322';
    const applyRes = await callUpdater(sock, key, 'POST', '/apply', {
      taskId, version: '0.1.0-alpha.11', assetName,
      expectedSha256: dmgSha, expectedHomeDir: homeDir,
    });
    const recoveryPath = String(applyRes.body.recoveryPath);
    assert.ok(recoveryPath && existsSync(recoveryPath), 'fixed RECOVERY.txt created outside app bundle');
    await waitUntil(() => !existsSync(appPath), 20_000, 'simulated mid-swap interruption removes appPath');

    // Wait briefly for apply.sh trap EXIT to finish detaching the mounted DMG before cleanup.
    const mntDir = join(updater.jobsDir, taskId, 'mnt');
    await waitUntil(() => !existsSync(mntDir), 8_000, 'helper detaches mount dir on exit');

    // Now simulate the user opening RECOVERY.txt when Hostlet cannot launch!
    const guide = readFileSync(recoveryPath, 'utf8');
    const backupMatch = /Previous app backup \(same folder\): (.+)/.exec(guide);
    const dmgMatch = /Verified installer: (.+)/.exec(guide);
    assert.ok(backupMatch?.[1] && existsSync(backupMatch[1]), 'RECOVERY.txt points to existing task-isolated backup');
    assert.ok(dmgMatch?.[1] && existsSync(dmgMatch[1]), 'RECOVERY.txt points to existing verified DMG');
    // Follow RECOVERY.txt step 2: rename backup back to Hostlet.app -> restored intact, user data untouched!
    execFileSync('/bin/mv', [backupMatch[1]!, appPath]);
    assert.match(readFileSync(join(appPath, 'Contents', 'Info.plist'), 'utf8'), /0\.1\.0-alpha\.10/);
    assert.equal(readFileSync(join(homeDir, 'user-data.txt'), 'utf8'), 'precious-data');
  } finally {
    await updater.close();
  }
});

test('Windows helper script enforces strict pre-uninstall oldIntact classification and armed pending.json check', async (t) => {
  const script = buildWindowsHelperScript();
  assert.match(script, /\$pending\.taskId -ne \$job\.taskId -or \$pending\.stage -ne 'armed'/);
  assert.match(script, /Cryptography\.SHA256/);
  assert.match(script, /\$exitCode -eq 2 -and \$refusalText\.Length -gt 0/);
  assert.match(script, /Write-Report 'installer-refused' \$true/);
  assert.match(script, /Write-Report 'install-partial' \$false/);
  assert.doesNotMatch(script, /last-result\.json/, 'helper must never write last-result.json');

  if (process.platform !== 'win32') return;

  // On Windows CI, execute the actual PowerShell helper against real node.exe mock installers covering refusal vs partial failure vs not-armed,
  // intentionally inheriting the current process env (including pwsh PSModulePath) to prove zero PowerShell module dependency.
  const work = mkdtempSync(join(tmpdir(), 'hl-win-helper-'));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const scriptPath = join(work, 'apply.ps1');
  writeFileSync(scriptPath, script, 'utf8');
  const nodeSha = sha256(readFileSync(process.execPath));

  const runHelperCase = async (name: string, opts: { armed: boolean; mockJs: string }) => {
    const dir = join(work, name);
    mkdirSync(dir, { recursive: true });
    const mockScript = join(dir, 'mock-installer.cjs');
    writeFileSync(mockScript, opts.mockJs, 'utf8');
    const pendingFile = join(dir, 'pending.json');
    const taskId = 'upd_1234567890abcdef';
    if (opts.armed) writeFileSync(pendingFile, JSON.stringify({ taskId, stage: 'armed' }), 'utf8');
    const reportFile = join(dir, 'helper-report.json');
    const logFile = join(dir, 'apply.log');
    const jobFile = join(dir, 'job.json');
    writeFileSync(jobFile, JSON.stringify({
      taskId, targetVersion: '0.1.0-alpha.11', desktopPid: 0, hostPid: 0,
      pendingFile, startedFile: join(dir, 'helper-started.json'), reportFile, logFile,
      packagePath: process.execPath, expectedSha256: nodeSha,
      programDir: dir, recoveryPath: join(dir, 'RECOVERY.txt'),
      waitExitSec: 5, bootObserveSec: 1, headless: true, installerArgs: [mockScript],
    }), 'utf8');
    let stderr = '';
    const exitCode = await new Promise<number | null>((resolveRun) => {
      const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptPath, '-JobFile', jobFile], {
        stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true,
      });
      child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
      child.once('close', (code) => resolveRun(code));
    });
    assert.ok(
      existsSync(reportFile),
      `helper-report.json missing for ${name} (psExit=${exitCode}, stderr=${stderr.trim()}, log=${existsSync(logFile) ? readFileSync(logFile, 'utf8') : ''})`,
    );
    return { report: JSON.parse(readFileSync(reportFile, 'utf8')), packagePath: process.execPath };
  };

  // Case 1: Not armed -> aborts without running installer.
  const notArmed = await runHelperCase('not-armed', { armed: false, mockJs: 'process.exit(99);' });
  assert.equal(notArmed.report.outcome, 'not-armed');
  assert.equal(notArmed.report.oldIntact, true);

  // Case 2: Pre-uninstall refusal (exit 2 + fresh Hostlet-install-error.txt) -> oldIntact: true.
  const refused = await runHelperCase('refused', {
    armed: true,
    mockJs: "const fs=require('fs'),p=require('path'); fs.writeFileSync(p.join(process.env.TEMP,'Hostlet-install-error.txt'),'Refused before uninstall\\r\\n'); process.exit(2);",
  });
  assert.equal(refused.report.outcome, 'installer-refused');
  assert.equal(refused.report.oldIntact, true);

  // Case 3: Non-zero exit without refusal file (or exit 1) -> oldIntact: false, verified package preserved!
  const partial = await runHelperCase('partial', { armed: true, mockJs: 'process.exit(1);' });
  assert.equal(partial.report.outcome, 'install-partial');
  assert.equal(partial.report.oldIntact, false);
  assert.equal(existsSync(partial.packagePath), true, 'verified installer must be kept on partial failure');

  // Case 4: Exit 2 WITHOUT Hostlet-install-error.txt -> still oldIntact: false (strict pre-uninstall refusal only!).
  const exit2NoFile = await runHelperCase('exit2-no-file', { armed: true, mockJs: 'process.exit(2);' });
  assert.equal(exit2NoFile.report.outcome, 'install-partial');
  assert.equal(exit2NoFile.report.oldIntact, false);
});
