import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { startChild } from '../src/core/spawn.ts';
import { liveProcess } from './fixtures/live-process.ts';
import { testDirectory, until } from './helpers.ts';

const windows = process.platform === 'win32';
const macos = process.platform === 'darwin';
const worker = fileURLToPath(new URL('./fixtures/watchdog-child.ts', import.meta.url));
const host = fileURLToPath(new URL('./fixtures/watchdog-host.ts', import.meta.url));
const pidFrom = (file: string) => Number(existsSync(file) ? readFileSync(file, 'utf8') : 0);

function groups(): Set<number> {
  // Ignore unreaped zombies when Linux tests run under a container's PID 1.
  const ps = spawnSync('ps', ['-ax', '-o', 'pgid=,stat='], { encoding: 'utf8' });
  assert.equal(ps.status, 0, ps.stderr);
  const pids = ps.stdout.trim().split('\n').map((line) => line.trim().split(/\s+/));
  return new Set(pids.filter(([, state]) => state && !state.startsWith('Z')).map(([id]) => Number(id)));
}

async function detachedLeaf(record: string, parent: number): Promise<number> {
  let pid = 0;
  await until(() => {
    pid = pidFrom(record + '.detached');
    const status = pid && liveProcess(pid);
    return !!status && status.parent === parent && status.group === pid;
  }, 'a live descendant in its own process group');
  return pid;
}

function reapFixture(record: string) {
  for (const part of ['leader', 'leaf', 'detached-parent', 'detached']) {
    const pid = pidFrom(record + '.' + part);
    if (!pid) continue;
    const args = spawnSync('ps', ['-ww', '-p', String(pid), '-o', 'command='], { encoding: 'utf8' }).stdout;
    if (args?.includes(worker) && args.includes(record)) {
      try { process.kill(pid, 'SIGKILL'); } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
      }
    }
  }
}

function isolated(t: TestContext, home: string, mode: string, port = '0') {
  const proc = spawn(process.execPath, ['--conditions=source', host, home, mode, port], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  const exited = once(proc, 'exit');
  t.after(async () => {
    if (proc.exitCode === null && proc.signalCode === null) {
      proc.kill('SIGTERM');
      const limit = setTimeout(() => proc.kill('SIGKILL'), 4000);
      await exited;
      clearTimeout(limit);
    }
    for (const role of ['acp', 'job', 'early']) reapFixture(join(home, role));
  });
  return { proc, exited };
}

test('a killed host loses ACP and job_start groups and their detached orphans while another host keeps its own', { skip: windows }, async (t) => {
  const home = testDirectory('watchdog-host-');
  const siblingHome = testDirectory('watchdog-sibling-');
  const target = isolated(t, home, 'host', process.env.HOSTLET_WATCHDOG_TEST_PORT);
  const sibling = isolated(t, siblingHome, 'host');
  const ready = ({ proc, exited }: typeof target) => Promise.race([
    once(proc, 'message').then(([msg]) => msg as { url: string }),
    exited.then(([code, signal]) => { throw new Error(`fixture host exited: ${code ?? signal}`); }),
  ]);
  const [targetReady, siblingReady] = await Promise.all([ready(target), ready(sibling)]);
  const homeGroups = (dir: string) => ['acp', 'job'].map((role) => pidFrom(join(dir, role + '.leader')));
  const leaves = (dir: string) => ['acp', 'job'].map((role) => pidFrom(join(dir, role + '.leaf')));
  await until(() => [home, siblingHome].every((dir) => [...homeGroups(dir), ...leaves(dir)].every(Boolean)), 'CLI and background descendants to be ready', 10_000);
  const orphans = (dir: string) => Promise.all(['acp', 'job'].map((role) => detachedLeaf(join(dir, role), 1)));
  const [ownedOrphans, siblingOrphans] = await Promise.all([orphans(home), orphans(siblingHome)]);
  const owned = homeGroups(home);
  const running = groups();
  assert.ok([...owned, ...homeGroups(siblingHome)].every((pid) => running.has(pid)));
  const instances = await (await fetch(targetReady.url + '/api/instances')).json() as { pid: number }[];
  const jobs = await (await fetch(targetReady.url + '/api/jobs')).json() as { pid: number }[];
  assert.ok(instances.some(({ pid }) => pid === owned[0]));
  assert.ok(jobs.some(({ pid }) => pid === owned[1]));

  assert.ok(target.proc.kill('SIGKILL'));
  assert.deepEqual(await target.exited, [null, 'SIGKILL']);
  await until(() => {
    const live = groups();
    return [...owned, ...ownedOrphans].every((pid) => !live.has(pid));
  }, 'the killed host groups and detached orphans to disappear');
  for (const role of ['acp', 'job']) assert.ok(existsSync(join(home, role + '.term')), role + ' descendant received TERM before KILL');
  assert.equal(sibling.proc.exitCode, null);
  assert.equal((await fetch(siblingReady.url + '/api/jobs')).status, 200);
  const after = groups();
  assert.ok([...homeGroups(siblingHome), ...siblingOrphans].every((pid) => after.has(pid)));
});

test('a host can die as soon as the launcher is spawned or just before the first RPC request', { skip: windows }, async (t) => {
  for (const mode of ['spawning', 'early']) {
    const home = testDirectory('watchdog-early-');
    const { exited } = isolated(t, home, mode);
    assert.deepEqual(await exited, [null, 'SIGKILL']);
    const group = pidFrom(join(home, 'early.group'));
    assert.ok(group);
    await until(() => !groups().has(group), `the group launched during ${mode} to disappear`);
  }
});

test('leader exit retires same-group descendants and detached orphans with closed stdio', { skip: windows }, async () => {
  const dir = testDirectory('watchdog-leader-');
  const record = join(dir, 'job');
  const child = startChild(process.execPath, [worker, 'job', record], { cwd: dir, onLine() {} });
  try {
    await until(() => pidFrom(record + '.leaf') > 0, 'the descendant to be ready');
    const orphan = await detachedLeaf(record, 1);
    assert.equal(child.pid, pidFrom(record + '.leader'));
    assert.equal(child.proc.pid, child.pid);
    process.kill(child.pid!, 'SIGTERM'); // The group remains until the watchdog retires it.
    assert.equal((await child.exited).signal, 'SIGTERM');
    await until(() => !groups().has(child.pid!) && !liveProcess(orphan), 'the exited leader group and orphan to disappear');
    assert.ok(existsSync(record + '.term'));
  } finally {
    child.kill(true);
    await child.stop();
    reapFixture(record);
  }
});

test('kill and stop reclaim detached, SIGTERM-resistant orphans while the leader is alive', { skip: windows }, async (t) => {
  const cwd = testDirectory('watchdog-orphan-');
  for (const mode of ['kill', 'stop']) {
    const record = join(cwd, mode);
    const child = startChild(process.execPath, [worker, 'job', record], { cwd, onLine() {} });
    t.after(async () => {
      child.kill(true);
      reapFixture(record);
      await child.stop(true);
    });
    const orphan = await detachedLeaf(record, 1);
    if (mode === 'kill') child.kill(true);
    else await child.stop();
    await until(() => !liveProcess(orphan), `the detached orphan to be reaped by ${mode}`);
    await child.stop();
  }
});

test('a descendant found by ancestry at TERM stays in scope after it is reparented', { skip: windows }, async (t) => {
  const cwd = testDirectory('watchdog-unmarked-');
  const record = join(cwd, 'unmarked');
  const child = startChild(process.execPath, [worker, 'unmarked', record], { cwd, onLine() {} });
  t.after(async () => {
    child.kill(true);
    reapFixture(record);
    await child.stop(true);
  });
  await until(() => pidFrom(record + '.detached-parent') > 0, 'the unmarked intermediate parent to be ready');
  const unmarked = await detachedLeaf(record, pidFrom(record + '.detached-parent'));
  child.kill();
  assert.equal((await child.exited).signal, 'SIGTERM');
  await until(() => liveProcess(unmarked)?.parent === 1, 'the surviving descendant to be reparented');
  await until(() => !liveProcess(unmarked), 'KILL to reach the previously discovered descendant');
});

test('a nested managed host loses its own detached orphans when its outer host stops', { skip: windows }, async (t) => {
  const cwd = testDirectory('watchdog-nested-');
  const record = join(cwd, 'nested');
  const child = startChild(process.execPath, ['--conditions=source', worker, 'nested-host', record], { cwd, onLine() {} });
  t.after(async () => {
    child.kill(true);
    reapFixture(record);
    await child.stop(true);
  });
  const orphan = await detachedLeaf(record, 1);
  await until(() => pidFrom(record + '.leaf') > 0, 'the nested same-group leaf to be ready');
  const inner = pidFrom(record + '.leader');
  assert.ok(inner > 0 && groups().has(inner));
  await child.stop(true);
  await until(() => !groups().has(inner) && !liveProcess(orphan), 'the nested watchdog to clean up on EOF');
  assert.ok(existsSync(record + '.term'), 'the inner watchdog sent TERM before KILL');
});

test('startChild reports command launch failures through the launcher exit and stderr', { skip: windows }, async () => {
  const cwd = testDirectory('watchdog-exec-');
  const opts = { cwd, onLine() {} };
  const inaccessible = join(cwd, 'not-executable');
  const directory = join(cwd, 'directory');
  const script = join(cwd, 'missing-interpreter');
  writeFileSync(inaccessible, '#!/bin/sh\nexit 0\n', { mode: 0o600 });
  writeFileSync(script, '#!/no/such/hostlet-fixture-interpreter\n', { mode: 0o700 });
  mkdirSync(directory);
  for (const command of [join(cwd, 'missing'), inaccessible, directory, script]) {
    const child = startChild(command, [], opts);
    const ended = await child.exited;
    assert.ok(ended.code !== null && ended.code !== 0, JSON.stringify(ended));
    assert.equal(ended.signal, null);
    assert.ok(ended.stderr.includes(command), ended.stderr);
  }
  const missingCwd = startChild(process.execPath, ['-v'], { ...opts, cwd: join(cwd, 'missing') });
  const [error] = await once(missingCwd.proc, 'error');
  assert.equal(error.code, 'ENOENT');
  assert.equal(missingCwd.pid, undefined);

  const child = startChild(process.execPath, ['-e', 'console.error("command stderr"); process.exit(127)'], opts);
  assert.deepEqual(await child.exited, { code: 127, signal: null, stderr: 'command stderr\n' });
  await until(() => !groups().has(child.pid!), 'the short command and its watchdog to be gone');
});

test('explicit TERM lets a CLI finish and stop escalates a child that ignores it', { skip: windows }, async () => {
  const cwd = testDirectory('watchdog-stop-');
  await Promise.all(['kill', 'stop', 'escalate', 'force'].map(async (method) => {
    let ready!: () => void;
    const listening = new Promise<void>((resolve) => { ready = resolve; });
    const output: string[] = [];
    const onTerm = method === 'escalate' ? '() => {}' : '() => setTimeout(() => { console.log("saved"); process.exit(0); }, 650)';
    const child = startChild(process.execPath, ['-e', `process.on("SIGTERM", ${onTerm}); console.log("ready"); setInterval(() => {}, 1000)`], {
      cwd,
      onLine(line) { output.push(line); if (line === 'ready') ready(); },
    });
    try {
      if (method === 'force') {
        child.kill(true);
      } else {
        await Promise.race([listening, child.exited.then((ended) => { throw new Error(`child exited before TERM: ${JSON.stringify(ended)}`); })]);
        if (method === 'kill') child.kill();
        else await child.stop();
      }
      const ended = await child.exited;
      if (method === 'escalate' || method === 'force') {
        assert.equal(ended.signal, 'SIGKILL');
      } else {
        assert.equal(ended.code, 0);
        assert.ok(output.includes('saved'));
      }
    } finally {
      child.kill(true);
      await child.stop();
    }
  }));
});

test('startChild drains stdout and stderr before resolving exited even when exit fires first', async () => {
  const cwd = testDirectory('spawn-drain-');
  const lines: string[] = [];
  const child = startChild(
    process.execPath,
    ['-e', 'process.stdout.write("first\\nsecond"); process.stderr.write("err line\\n");'],
    { cwd, onLine: (line) => lines.push(line) },
  );
  child.proc.stdout!.pause();
  child.proc.stderr!.pause();
  let settled = false;
  void child.exited.then(() => { settled = true; });
  await once(child.proc, 'exit');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(settled, false, 'exited waits until stdout and stderr have drained');
  child.proc.stdout!.resume();
  child.proc.stderr!.resume();
  assert.deepEqual(await child.exited, { code: 0, signal: null, stderr: 'err line\n' });
  assert.deepEqual(lines, ['first', 'second']);

  const filteredOut: string[] = [];
  const filteredStderr: string[] = [];
  const filtered = startChild(
    process.execPath,
    ['-e', 'process.stdout.write("json\\n"); process.stderr.write("drop\\nkeep");'],
    {
      cwd,
      onLine: (line) => filteredOut.push(line),
      onStderrLine(line) {
        filteredStderr.push(line);
        return line === 'drop';
      },
    },
  );
  filtered.proc.stdout!.pause();
  filtered.proc.stderr!.pause();
  let filteredSettled = false;
  void filtered.exited.then(() => { filteredSettled = true; });
  await once(filtered.proc, 'exit');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(filteredSettled, false, 'exited waits until readline onStderrLine finishes draining');
  filtered.proc.stdout!.resume();
  filtered.proc.stderr!.resume();
  assert.deepEqual(await filtered.exited, { code: 0, signal: null, stderr: 'keep\n' });
  assert.deepEqual(filteredOut, ['json']);
  assert.deepEqual(filteredStderr, ['drop', 'keep']);

  const missingCwd = startChild(process.execPath, ['-v'], { cwd: join(cwd, 'missing'), onLine() {} });
  const failed = await missingCwd.exited;
  assert.equal(failed.code, null);
  assert.equal(failed.signal, null);
  assert.match(failed.stderr, /ENOENT/);
});

test('startChild settles exited promptly and on kill when a detached descendant keeps stdio open', async () => {
  const cwd = testDirectory('spawn-detached-pipe-');
  const script = join(cwd, 'spawn-detached.mjs');
  writeFileSync(script, [
    "import { spawn } from 'node:child_process';",
    "import { writeFileSync } from 'node:fs';",
    'const [pidFile, mode] = process.argv.slice(2);',
    "const body = mode === 'noisy' ? 'setInterval(() => console.log(\"tick\"), 80);' : 'setInterval(() => {}, 1000);';",
    "const child = spawn(process.execPath, ['-e', body, pidFile], { detached: true, stdio: ['ignore', 'inherit', 'inherit'] });",
    'writeFileSync(pidFile, String(child.pid));',
    'child.unref();',
    "console.log('leader-done');",
  ].join('\n'));
  const reap = (pidFile: string) => {
    const pid = pidFrom(pidFile);
    if (!pid) return;
    if (!windows) {
      const { stdout } = spawnSync('ps', ['-ww', '-p', String(pid), '-o', 'command='], { encoding: 'utf8' });
      if (!stdout.includes(pidFile)) return;
    }
    try { process.kill(pid, 'SIGKILL'); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
    }
  };

  for (const mode of ['silent', 'kill', 'noisy'] as const) {
    const pidFile = join(cwd, `${mode}.pid`);
    const lines: string[] = [];
    const child = startChild(process.execPath, [script, pidFile, mode], { cwd, onLine: (line) => lines.push(line) });
    try {
      await once(child.proc, 'exit');
      const detachedPid = pidFrom(pidFile);
      assert.ok(detachedPid > 0);
      const startedAt = Date.now();
      if (mode === 'kill') child.kill(true);
      const ended = await child.exited;
      const elapsed = Date.now() - startedAt;
      assert.deepEqual(ended, { code: 0, signal: null, stderr: '' });
      assert.ok(lines.includes('leader-done'), mode);
      if (mode === 'kill') assert.ok(elapsed < 200, `kill after exit should settle immediately, took ${elapsed}ms`);
      else assert.ok(elapsed < 2500, `${mode} should settle before long hang, took ${elapsed}ms`);
      if (windows) {
        assert.doesNotThrow(() => process.kill(detachedPid, 0), 'taskkill still requires a live root PID');
      } else {
        if (mode !== 'kill') await child.stop();
        await until(() => !liveProcess(detachedPid), `${mode}: the detached descendant to exit`);
      }
    } finally {
      reap(pidFile);
      await child.stop();
    }
  }
});

test('startChild runs a Windows .cmd shim with spaces in its path and arguments and supports explicit shell lines', { skip: !windows }, async () => {
  const cwd = testDirectory('watchdog-win-shim-');
  const script = join(cwd, 'echo argv.mjs');
  const shim = join(cwd, 'fake shim.cmd');
  writeFileSync(script, 'console.log(JSON.stringify(process.argv.slice(2)));\n');
  writeFileSync(shim, `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`);
  const shimLines: string[] = [];
  const child = startChild(shim, ['account one', 'a&b=c(1)', ''], { cwd, onLine: (line) => shimLines.push(line) });
  try {
    const ended = await child.exited;
    await child.stop();
    assert.equal(ended.code, 0, ended.stderr);
    assert.deepEqual(JSON.parse(shimLines.at(-1) ?? 'null'), ['account one', 'a&b=c(1)', '']);
  } finally {
    child.kill(true);
    await child.stop();
  }
  const shellLines: string[] = [];
  const shellChild = startChild(`"${shim}" "fix bug" 2>&1`, [], { cwd, shell: true, onLine: (line) => shellLines.push(line) });
  try {
    const ended = await shellChild.exited;
    await shellChild.stop();
    assert.equal(ended.code, 0, ended.stderr);
    assert.deepEqual(JSON.parse(shellLines.at(-1) ?? 'null'), ['fix bug']);
  } finally {
    shellChild.kill(true);
    await shellChild.stop();
  }
});

function makeMacProbeApp(dir: string, name: string, bundleId: string, scriptPath: string): { app: string; executable: string } {
  const app = join(dir, `${name}.app`);
  const macosDir = join(app, 'Contents', 'MacOS');
  mkdirSync(macosDir, { recursive: true });
  writeFileSync(join(app, 'Contents', 'Info.plist'), `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleExecutable</key><string>run</string>
  <key>CFBundleName</key><string>${name}</string>
  <key>CFBundleIdentifier</key><string>${bundleId}</string>
  <key>LSBackgroundOnly</key><true/>
</dict></plist>
`);
  const executable = join(macosDir, 'run');
  writeFileSync(executable, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} --conditions=source ${JSON.stringify(scriptPath)}\n`);
  chmodSync(executable, 0o755);
  return { app, executable };
}

function reapByMarker(pids: Iterable<number>, marker: string) {
  for (const pid of pids) {
    if (!pid) continue;
    const args = spawnSync('ps', ['-ww', '-p', String(pid), '-o', 'command='], { encoding: 'utf8' }).stdout;
    if (args?.includes(marker)) {
      try { process.kill(pid, 'SIGKILL'); } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
      }
    }
  }
}

test('macOS watchdog spares LaunchServices apps opened by a managed child and their descendants while reaping detached orphans and direct app binaries', { skip: !macos }, async (t) => {
  const cwd = testDirectory('watchdog-open-app-');
  const record = join(cwd, 'probe');
  const appScript = join(cwd, 'probe-app.mjs');
  writeFileSync(appScript, `
    import { spawn } from 'node:child_process';
    import { writeFileSync } from 'node:fs';
    const record = ${JSON.stringify(record)};
    const tag = ${JSON.stringify(cwd)};
    const hold = 'setInterval(() => {}, 1000)';
    if (process.env.HOSTLET_PROBE_DIRECT === '1') {
      process.on('SIGTERM', () => {});
      writeFileSync(record + '.direct', String(process.pid));
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
    }
    process.on('SIGTERM', () => {
      writeFileSync(record + '.app-term', 'received');
      process.exit(0);
    });
    const child = spawn(process.execPath, ['-e', hold, tag, 'app-child'], { stdio: 'ignore' });
    const detached = spawn(process.execPath, ['-e', hold, tag, 'app-detached'], { stdio: 'ignore', detached: true });
    detached.unref();
    spawn(process.execPath, ['-e', \`
      const { spawn } = require('node:child_process');
      const { writeFileSync } = require('node:fs');
      const g = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', \${JSON.stringify(tag)}, 'app-orphan'], { stdio: 'ignore', detached: true });
      g.unref();
      writeFileSync(\${JSON.stringify(record + '.app-orphan')}, String(g.pid));
    \`], { stdio: 'ignore' });
    writeFileSync(record + '.app', JSON.stringify({
      pid: process.pid,
      spawnId: process.env.HOSTLET_SPAWN_ID ?? null,
      xpc: process.env.XPC_SERVICE_NAME ?? null,
      child: child.pid,
      detached: detached.pid,
    }));
    setInterval(() => {}, 1000);
  `);
  const { app, executable } = makeMacProbeApp(cwd, 'WatchdogProbe', `dev.hostlet.watchdog.probe.${process.pid}`, appScript);
  const runnerScript = join(cwd, 'runner.mjs');
  writeFileSync(runnerScript, `
    import { spawn, spawnSync } from 'node:child_process';
    const opened = spawnSync('/usr/bin/open', ['-g', '-n', ${JSON.stringify(app)}], { encoding: 'utf8' });
    if (opened.status !== 0) {
      console.error(opened.stderr || 'open failed');
      process.exit(1);
    }
    spawn(${JSON.stringify(executable)}, [], {
      env: { ...process.env, HOSTLET_PROBE_DIRECT: '1' },
      detached: true,
      stdio: 'ignore',
    }).unref();
    spawn(process.execPath, [${JSON.stringify(worker)}, 'orphaning-parent', ${JSON.stringify(record)}], { stdio: 'ignore' }).unref();
    console.log('ready');
    setInterval(() => {}, 1000);
  `);

  const readApp = () => existsSync(record + '.app')
    ? JSON.parse(readFileSync(record + '.app', 'utf8')) as { pid: number; spawnId: string | null; xpc: string | null; child: number; detached: number }
    : undefined;
  let ready!: () => void;
  const started = new Promise<void>((resolve) => { ready = resolve; });
  const child = startChild(process.execPath, [runnerScript], {
    cwd,
    onLine(line) { if (line === 'ready') ready(); },
  });
  t.after(async () => {
    child.kill(true);
    await child.stop(true);
    const info = readApp();
    reapByMarker([info?.pid ?? 0, info?.child ?? 0, info?.detached ?? 0, pidFrom(record + '.app-orphan'), pidFrom(record + '.direct')], cwd);
    reapFixture(record);
  });

  await Promise.race([started, child.exited.then((ended) => { throw new Error(`runner exited early: ${JSON.stringify(ended)}`); })]);
  await until(() => {
    const info = readApp();
    return !!info && info.pid > 0 && !!liveProcess(info.pid) && !!liveProcess(info.child) && !!liveProcess(info.detached);
  }, 'the opened LaunchServices app and its children to start', 10_000);
  let appOrphan = 0;
  await until(() => {
    appOrphan = pidFrom(record + '.app-orphan');
    return appOrphan > 0 && liveProcess(appOrphan)?.parent === 1;
  }, 'the opened app double-forked orphan to reparent to launchd', 10_000);
  let directPid = 0;
  await until(() => {
    directPid = pidFrom(record + '.direct');
    return directPid > 0 && !!liveProcess(directPid);
  }, 'the directly executed app binary to start', 10_000);
  const treeOrphan = await detachedLeaf(record, 1);

  const appInfo = readApp()!;
  assert.match(appInfo.spawnId ?? '', /^[0-9a-f-]{36}$/, 'open propagated HOSTLET_SPAWN_ID to the launched app');
  assert.match(appInfo.xpc ?? '', /^application\./, 'LaunchServices assigned an application.* XPC service label');

  await child.stop();
  await until(
    () => !groups().has(child.pid!) && !liveProcess(treeOrphan) && !liveProcess(directPid),
    'the managed group, detached orphan, and direct app binary to be reaped',
    10_000,
  );

  assert.equal(existsSync(record + '.app-term'), false, 'the opened app never received SIGTERM');
  assert.ok(liveProcess(appInfo.pid), 'the opened app survived client reclamation');
  assert.ok(liveProcess(appInfo.child), 'the opened app child survived');
  assert.ok(liveProcess(appInfo.detached), 'the opened app detached child survived');
  assert.ok(liveProcess(appOrphan), 'the opened app double-forked orphan survived');
});

test('macOS watchdog inside a LaunchServices host app still reaps its managed child orphan after leader exit while sparing another opened app', { skip: !macos }, async (t) => {
  const cwd = testDirectory('watchdog-desktop-host-');
  const record = join(cwd, 'desktop');
  const targetScript = join(cwd, 'target-app.mjs');
  writeFileSync(targetScript, `
    import { writeFileSync } from 'node:fs';
    const record = ${JSON.stringify(record)};
    process.on('SIGTERM', () => {
      writeFileSync(record + '.target-term', 'received');
      process.exit(0);
    });
    writeFileSync(record + '.target', JSON.stringify({
      pid: process.pid,
      spawnId: process.env.HOSTLET_SPAWN_ID ?? null,
      xpc: process.env.XPC_SERVICE_NAME ?? null,
    }));
    setInterval(() => {}, 1000);
  `);
  const targetApp = makeMacProbeApp(cwd, 'TargetApp', `dev.hostlet.watchdog.target.${process.pid}`, targetScript);

  const childScript = join(cwd, 'managed-child.mjs');
  writeFileSync(childScript, `
    import { spawn, spawnSync } from 'node:child_process';
    import { writeFileSync } from 'node:fs';
    const opened = spawnSync('/usr/bin/open', ['-g', '-n', ${JSON.stringify(targetApp.app)}], { encoding: 'utf8' });
    if (opened.status !== 0) process.exit(1);
    spawn(process.execPath, [${JSON.stringify(worker)}, 'orphaning-parent', ${JSON.stringify(record)}], { stdio: 'ignore' }).unref();
    writeFileSync(${JSON.stringify(record + '.child')}, JSON.stringify({
      pid: process.pid,
      xpc: process.env.XPC_SERVICE_NAME ?? null,
    }));
    console.log('ready');
    setInterval(() => {}, 1000);
  `);

  const spawnModule = fileURLToPath(new URL('../src/core/spawn.ts', import.meta.url));
  const hostScript = join(cwd, 'host-app.mjs');
  writeFileSync(hostScript, `
    import { readFileSync, writeFileSync } from 'node:fs';
    import { startChild } from ${JSON.stringify(spawnModule)};
    const record = ${JSON.stringify(record)};
    writeFileSync(record + '.host', JSON.stringify({ pid: process.pid, xpc: process.env.XPC_SERVICE_NAME ?? null }));
    const child = startChild(process.execPath, [${JSON.stringify(childScript)}], {
      cwd: ${JSON.stringify(cwd)},
      onLine(line) {
        if (line === 'ready') writeFileSync(record + '.child-ready', String(child.pid));
      },
    });
    const timer = setInterval(() => {
      try {
        if (readFileSync(record + '.kill-leader', 'utf8').trim() === 'go') {
          clearInterval(timer);
          process.kill(child.pid, 'SIGTERM');
        }
      } catch {}
    }, 50);
    setInterval(() => {}, 1000);
  `);
  const hostApp = makeMacProbeApp(cwd, 'HostShellApp', `dev.hostlet.watchdog.host.${process.pid}`, hostScript);

  const readJson = <T>(file: string): T | undefined => existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) as T : undefined;
  t.after(() => {
    const hostInfo = readJson<{ pid: number }>(record + '.host');
    const targetInfo = readJson<{ pid: number }>(record + '.target');
    const childInfo = readJson<{ pid: number }>(record + '.child');
    reapByMarker([hostInfo?.pid ?? 0, targetInfo?.pid ?? 0, childInfo?.pid ?? 0], cwd);
    reapFixture(record);
  });

  const env = { ...process.env };
  delete env.HOSTLET_SPAWN_ID;
  const launched = spawnSync('/usr/bin/open', ['-g', '-n', hostApp.app], { env, encoding: 'utf8' });
  assert.equal(launched.status, 0, launched.stderr);

  await until(() => {
    const hostInfo = readJson<{ pid: number; xpc: string | null }>(record + '.host');
    const targetInfo = readJson<{ pid: number; spawnId: string | null; xpc: string | null }>(record + '.target');
    return !!hostInfo && !!targetInfo && existsSync(record + '.child-ready');
  }, 'the LaunchServices host app, managed child, and opened target app to start', 10_000);

  const hostInfo = readJson<{ pid: number; xpc: string | null }>(record + '.host')!;
  const childInfo = readJson<{ pid: number; xpc: string | null }>(record + '.child')!;
  const targetInfo = readJson<{ pid: number; spawnId: string | null; xpc: string | null }>(record + '.target')!;
  const orphan = await detachedLeaf(record, 1);

  assert.match(hostInfo.xpc ?? '', /^application\./, 'the host app runs as a LaunchServices application job');
  assert.equal(childInfo.xpc, hostInfo.xpc, 'the managed child inherited the host app XPC_SERVICE_NAME');
  assert.match(targetInfo.spawnId ?? '', /^[0-9a-f-]{36}$/, 'the target app inherited HOSTLET_SPAWN_ID');
  assert.notEqual(targetInfo.xpc, hostInfo.xpc, 'the target app received its own LaunchServices label');

  // Terminate the leader directly so the watchdog sweeps after root has exited (simulating leader exit / retirement).
  writeFileSync(record + '.kill-leader', 'go');
  await until(() => !groups().has(childInfo.pid) && !liveProcess(orphan), 'the exited leader group and detached orphan to be reaped', 10_000);

  assert.ok(liveProcess(hostInfo.pid), 'the LaunchServices host app survived');
  assert.equal(existsSync(record + '.target-term'), false, 'the opened target app never received SIGTERM');
  assert.ok(liveProcess(targetInfo.pid), 'the opened target app survived');
});

test('macOS watchdog spares a process left behind after an opened launcher app exits', { skip: !macos }, async (t) => {
  const cwd = testDirectory('watchdog-launcher-exit-');
  const record = join(cwd, 'launcher');
  const workerScript = join(cwd, 'launched-worker.mjs');
  writeFileSync(workerScript, `
    import { writeFileSync } from 'node:fs';
    const record = ${JSON.stringify(record)};
    process.on('SIGTERM', () => {
      writeFileSync(record + '.worker-term', 'received');
      process.exit(0);
    });
    writeFileSync(record + '.worker', JSON.stringify({
      pid: process.pid,
      spawnId: process.env.HOSTLET_SPAWN_ID ?? null,
      xpc: process.env.XPC_SERVICE_NAME ?? null,
      bundle: process.env.__CFBundleIdentifier ?? null,
    }));
    setInterval(() => {}, 1000);
  `);
  const launcherScript = join(cwd, 'launcher-app.mjs');
  writeFileSync(launcherScript, `
    import { spawn } from 'node:child_process';
    import { writeFileSync } from 'node:fs';
    const record = ${JSON.stringify(record)};
    writeFileSync(record + '.launcher', String(process.pid));
    spawn(process.execPath, [${JSON.stringify(workerScript)}, ${JSON.stringify(cwd)}], {
      detached: true,
      stdio: 'ignore',
    }).unref();
    process.exit(0);
  `);
  const bundleId = `dev.hostlet.watchdog.launcher.${process.pid}`;
  const { app } = makeMacProbeApp(cwd, 'LauncherProbe', bundleId, launcherScript);
  const runnerScript = join(cwd, 'runner.mjs');
  writeFileSync(runnerScript, `
    import { spawn, spawnSync } from 'node:child_process';
    const opened = spawnSync('/usr/bin/open', ['-g', '-n', ${JSON.stringify(app)}], { encoding: 'utf8' });
    if (opened.status !== 0) process.exit(1);
    spawn(process.execPath, [${JSON.stringify(worker)}, 'orphaning-parent', ${JSON.stringify(record)}], { stdio: 'ignore' }).unref();
    console.log('ready');
    setInterval(() => {}, 1000);
  `);

  const readWorker = () => existsSync(record + '.worker')
    ? JSON.parse(readFileSync(record + '.worker', 'utf8')) as { pid: number; spawnId: string | null; xpc: string | null; bundle: string | null }
    : undefined;
  let ready!: () => void;
  const started = new Promise<void>((resolve) => { ready = resolve; });
  const child = startChild(process.execPath, [runnerScript], {
    cwd,
    onLine(line) { if (line === 'ready') ready(); },
  });
  t.after(async () => {
    child.kill(true);
    await child.stop(true);
    reapByMarker([pidFrom(record + '.launcher'), readWorker()?.pid ?? 0], cwd);
    reapFixture(record);
  });

  await Promise.race([started, child.exited.then((ended) => { throw new Error(`runner exited early: ${JSON.stringify(ended)}`); })]);
  await until(() => {
    const launcherPid = pidFrom(record + '.launcher');
    const info = readWorker();
    return launcherPid > 0 && !liveProcess(launcherPid) && !!info && liveProcess(info.pid)?.parent === 1;
  }, 'the launcher app to exit and leave its worker reparented to launchd', 10_000);
  const treeOrphan = await detachedLeaf(record, 1);

  const workerInfo = readWorker()!;
  assert.match(workerInfo.spawnId ?? '', /^[0-9a-f-]{36}$/, 'the leftover worker inherited HOSTLET_SPAWN_ID');
  assert.match(workerInfo.xpc ?? '', /^application\./, 'the leftover worker kept the launcher app XPC_SERVICE_NAME');

  await child.stop();
  await until(() => !groups().has(child.pid!) && !liveProcess(treeOrphan), 'the managed tree and its own detached orphan to be reaped', 10_000);

  assert.equal(existsSync(record + '.worker-term'), false, 'the leftover worker never received SIGTERM');
  assert.ok(liveProcess(workerInfo.pid), 'the process left behind after the launcher app exited survived');
});

test('macOS watchdog spares a detached descendant spawned through /bin/sh by an opened app while reaping argv decoys', { skip: !macos }, async (t) => {
  const cwd = testDirectory('watchdog-shell-app-');
  const record = join(cwd, 'shellapp');
  const bundleId = `dev.hostlet.watchdog.shellapp.${process.pid}`;
  const orphanScript = join(cwd, 'shell-orphan.mjs');
  writeFileSync(orphanScript, `
    import { writeFileSync } from 'node:fs';
    const record = ${JSON.stringify(record)};
    process.on('SIGTERM', () => {
      writeFileSync(record + '.shell-orphan-term', 'received');
      process.exit(0);
    });
    writeFileSync(record + '.shell-orphan', JSON.stringify({
      pid: process.pid,
      spawnId: process.env.HOSTLET_SPAWN_ID ?? null,
      xpc: process.env.XPC_SERVICE_NAME ?? null,
      bundle: process.env.__CFBundleIdentifier ?? null,
    }));
    setInterval(() => {}, 1000);
  `);
  const shellDetacher = join(cwd, 'shell-detacher.mjs');
  writeFileSync(shellDetacher, `
    import { spawn } from 'node:child_process';
    spawn(process.execPath, [${JSON.stringify(orphanScript)}, ${JSON.stringify(cwd)}], {
      detached: true,
      stdio: 'ignore',
    }).unref();
  `);
  const appScript = join(cwd, 'shell-app.mjs');
  writeFileSync(appScript, `
    import { spawn } from 'node:child_process';
    import { writeFileSync } from 'node:fs';
    const record = ${JSON.stringify(record)};
    writeFileSync(record + '.app', String(process.pid));
    spawn('/bin/sh', ['-c', ${JSON.stringify(`${JSON.stringify(process.execPath)} ${JSON.stringify(shellDetacher)} &`)}], {
      stdio: 'ignore',
    }).unref();
    setInterval(() => {}, 1000);
  `);
  const { app } = makeMacProbeApp(cwd, 'ShellAppProbe', bundleId, appScript);
  const decoyScript = join(cwd, 'decoy.mjs');
  writeFileSync(decoyScript, `
    import { writeFileSync } from 'node:fs';
    process.on('SIGTERM', () => {});
    writeFileSync(${JSON.stringify(record + '.decoy')}, String(process.pid));
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
  `);
  const runnerScript = join(cwd, 'runner.mjs');
  writeFileSync(runnerScript, `
    import { spawn, spawnSync } from 'node:child_process';
    const opened = spawnSync('/usr/bin/open', ['-g', '-n', ${JSON.stringify(app)}], { encoding: 'utf8' });
    if (opened.status !== 0) process.exit(1);
    // A managed detached process whose argv mentions fake launchd env assignments must still be reaped.
    spawn(process.execPath, [${JSON.stringify(decoyScript)}, ' XPC_SERVICE_NAME=application.fake.1 ', ' __CFBundleIdentifier=com.fake.decoy ', ${JSON.stringify(cwd)}], {
      detached: true,
      stdio: 'ignore',
    }).unref();
    spawn(process.execPath, [${JSON.stringify(worker)}, 'orphaning-parent', ${JSON.stringify(record)}], { stdio: 'ignore' }).unref();
    console.log('ready');
    setInterval(() => {}, 1000);
  `);

  const readShellOrphan = () => existsSync(record + '.shell-orphan')
    ? JSON.parse(readFileSync(record + '.shell-orphan', 'utf8')) as { pid: number; spawnId: string | null; xpc: string | null; bundle: string | null }
    : undefined;
  let ready!: () => void;
  const started = new Promise<void>((resolve) => { ready = resolve; });
  const child = startChild(process.execPath, [runnerScript], {
    cwd,
    env: {
      XPC_SERVICE_NAME: process.env.XPC_SERVICE_NAME ?? '0',
      __CFBundleIdentifier: process.env.__CFBundleIdentifier ?? 'dev.hostlet.watchdog.self',
    },
    onLine(line) { if (line === 'ready') ready(); },
  });
  t.after(async () => {
    child.kill(true);
    await child.stop(true);
    reapByMarker([pidFrom(record + '.app'), readShellOrphan()?.pid ?? 0, pidFrom(record + '.decoy')], cwd);
    reapFixture(record);
  });

  await Promise.race([started, child.exited.then((ended) => { throw new Error(`runner exited early: ${JSON.stringify(ended)}`); })]);
  await until(() => {
    const info = readShellOrphan();
    return pidFrom(record + '.app') > 0 && !!info && liveProcess(info.pid)?.parent === 1;
  }, 'the opened app /bin/sh detached descendant to reparent to launchd', 10_000);
  let decoyPid = 0;
  await until(() => {
    decoyPid = pidFrom(record + '.decoy');
    return decoyPid > 0 && !!liveProcess(decoyPid);
  }, 'the managed argv-decoy process to start', 10_000);
  const treeOrphan = await detachedLeaf(record, 1);

  const shellOrphan = readShellOrphan()!;
  assert.match(shellOrphan.spawnId ?? '', /^[0-9a-f-]{36}$/, 'the /bin/sh descendant inherited HOSTLET_SPAWN_ID');
  assert.equal(shellOrphan.xpc, '0', '/bin/sh reset XPC_SERVICE_NAME to 0');
  assert.equal(shellOrphan.bundle, bundleId, 'the /bin/sh descendant preserved __CFBundleIdentifier');

  await child.stop();
  await until(
    () => !groups().has(child.pid!) && !liveProcess(treeOrphan) && !liveProcess(decoyPid),
    'the managed group, detached orphan, and argv decoy to be reaped',
    10_000,
  );

  assert.equal(existsSync(record + '.shell-orphan-term'), false, 'the /bin/sh detached descendant never received SIGTERM');
  assert.ok(liveProcess(shellOrphan.pid), 'the /bin/sh detached descendant survived client reclamation');
  assert.ok(liveProcess(pidFrom(record + '.app')), 'the opened app survived');
});
