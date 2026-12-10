import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { startChild } from '../src/core/spawn.ts';
import { testDirectory, until } from './helpers.ts';

const windows = process.platform === 'win32';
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

function liveProcess(pid: number): { parent: number; group: number } | undefined {
  const { stdout } = spawnSync('ps', ['-p', String(pid), '-o', 'ppid=,pgid=,stat='], { encoding: 'utf8' });
  const [parent, group, state] = stdout.trim().split(/\s+/);
  if (state && !state.startsWith('Z')) return { parent: Number(parent), group: Number(group) };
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
