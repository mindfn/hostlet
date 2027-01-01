import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

interface RunResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}

interface RunTestModule {
  shouldBypassSlot(env?: Record<string, string | undefined>): boolean;
  resolveSlotScript(env?: Record<string, string | undefined>): string | null;
  buildTestCommands(mode: string, extraArgs?: string[], execPath?: string): { command: string; args: string[] }[];
}

const runTestScript = fileURLToPath(new URL('../scripts/run-test.mjs', import.meta.url));
function makeDir(prefix = 'run-test-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

function cleanEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.CI;
  delete env.NODE_TEST_CONTEXT;
  delete env.HOSTLET_DEV_SLOT_SKIP;
  delete env.HOSTLET_DEV_PLUGIN;
  delete env.HOSTLET_HOME;
  delete env.HOSTLET_MERGE_LOOP_SLOTTED;
  delete env.HOSTLET_DEV_SLOT_HELD;
  return { ...env, ...extra };
}

function runProcess(command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv): Promise<RunResult> {
  return new Promise((resolvePromise) => {
    const child = spawn(command, args, {
      cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString(); });
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
    child.once('exit', (code, signal) => resolvePromise({ code, signal, stdout, stderr }));
  });
}

test('shouldBypassSlot and resolveSlotScript honor CI, skip env, HOSTLET_DEV_PLUGIN, and HOSTLET_HOME', async () => {
  const mod = (await import(pathToFileURL(runTestScript).href)) as RunTestModule;
  const dir = makeDir();
  try {
    assert.equal(mod.shouldBypassSlot({}), false);
    assert.equal(mod.shouldBypassSlot({ CI: 'false' }), false);
    assert.equal(mod.shouldBypassSlot({ CI: '0' }), false);
    assert.equal(mod.shouldBypassSlot({ CI: 'true' }), true);
    assert.equal(mod.shouldBypassSlot({ CI: '1' }), true);
    assert.equal(mod.shouldBypassSlot({ HOSTLET_DEV_SLOT_SKIP: '1' }), true);
    assert.equal(mod.shouldBypassSlot({ HOSTLET_DEV_SLOT_SKIP: 'true' }), true);

    const emptyHome = join(dir, 'empty-home');
    mkdirSync(emptyHome);
    assert.equal(mod.resolveSlotScript({ HOSTLET_HOME: emptyHome }), null);

    const pluginDir = join(dir, 'plugin');
    mkdirSync(join(pluginDir, 'scripts'), { recursive: true });
    const slotFile = join(pluginDir, 'scripts', 'dev-slot.mjs');
    writeFileSync(slotFile, 'export async function runWithSlot() { return { code: 0, signal: null }; }\n');
    assert.equal(mod.resolveSlotScript({ HOSTLET_DEV_PLUGIN: pluginDir }), slotFile);

    const homePluginDir = join(dir, 'home', 'plugins', 'software-dev', 'scripts');
    mkdirSync(homePluginDir, { recursive: true });
    const homeSlotFile = join(homePluginDir, 'dev-slot.mjs');
    writeFileSync(homeSlotFile, 'export async function runWithSlot() { return { code: 0, signal: null }; }\n');
    assert.equal(mod.resolveSlotScript({ HOSTLET_HOME: join(dir, 'home') }), homeSlotFile);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('buildTestCommands matches host and all test entrypoints and rejects unknown modes', async () => {
  const mod = (await import(pathToFileURL(runTestScript).href)) as RunTestModule;
  const host = mod.buildTestCommands('host', ['--test-name-pattern=foo'], '/node');
  assert.equal(host.length, 1);
  assert.equal(host[0]!.command, '/node');
  assert.deepEqual(host[0]!.args, [
    '--conditions=source', '--test', '--test-concurrency=2', '--test-timeout=30000',
    'tests/**/!(sdk).test.ts', '--test-name-pattern=foo',
  ]);

  const all = mod.buildTestCommands('all', ['--test-name-pattern=sdk'], '/node');
  assert.equal(all.length, 2);
  assert.deepEqual(all[0]!.args, [
    '--conditions=source', '--test', '--test-concurrency=2', '--test-timeout=30000',
    'tests/**/!(sdk).test.ts',
  ]);
  assert.deepEqual(all[1]!.args, [
    '--test', '--test-timeout=30000', 'tests/sdk.test.ts', '--test-name-pattern=sdk',
  ]);

  assert.throws(() => mod.buildTestCommands('invalid'), /Unknown test mode/);
});

test('run-test.mjs imports installed dev-slot.mjs in-process and propagates arguments and exit code', async () => {
  const dir = makeDir();
  try {
    const pluginDir = join(dir, 'fake-plugin');
    mkdirSync(join(pluginDir, 'scripts'), { recursive: true });
    const recordFile = join(dir, 'slot-call.json');
    writeFileSync(
      join(pluginDir, 'scripts', 'dev-slot.mjs'),
      `
        import { writeFileSync } from 'node:fs';
        export async function runWithSlot(opts, commands) {
          writeFileSync(${JSON.stringify(recordFile)}, JSON.stringify({ opts, commands, pid: process.pid }));
          return { code: 9, signal: null };
        }
      `,
    );

    const res = await runProcess(process.execPath, [runTestScript, 'all', '--test-name-pattern=bar'], dir, cleanEnv({ HOSTLET_DEV_PLUGIN: pluginDir }));
    assert.equal(res.code, 9, res.stderr);
    const recorded = JSON.parse(readFileSync(recordFile, 'utf8')) as {
      opts: { label: string };
      commands: { command: string; args: string[] }[];
    };
    assert.equal(recorded.opts.label, 'hostlet:test:all');
    assert.equal(recorded.commands.length, 2);
    assert.ok(recorded.commands[1]!.args.includes('--test-name-pattern=bar'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('run-test.mjs bypasses dev-slot.mjs under CI=1, HOSTLET_DEV_SLOT_SKIP=1, or missing plugin and verifies execution, order, and failure propagation', async () => {
  const dir = makeDir();
  try {
    const fixtureRepo = join(dir, 'repo');
    mkdirSync(join(fixtureRepo, 'tests'), { recursive: true });
    const runLog = join(dir, 'exec.log');
    writeFileSync(
      join(fixtureRepo, 'tests', 'sample.test.ts'),
      `
        import assert from 'node:assert/strict';
        import { appendFileSync } from 'node:fs';
        import { test } from 'node:test';
        test('sample', () => {
          appendFileSync(${JSON.stringify(runLog)}, 'host:' + (process.env.CASE_TAG || '') + '\\n');
          if (process.env.FAIL_HOST === '1') assert.fail('forced host failure');
        });
      `,
    );
    writeFileSync(
      join(fixtureRepo, 'tests', 'sdk.test.ts'),
      `
        import assert from 'node:assert/strict';
        import { appendFileSync } from 'node:fs';
        import { test } from 'node:test';
        test('sdk', () => {
          appendFileSync(${JSON.stringify(runLog)}, 'sdk:' + (process.env.CASE_TAG || '') + '\\n');
          if (process.env.FAIL_SDK === '1') assert.fail('forced sdk failure');
        });
      `,
    );

    const poisonPlugin = join(dir, 'poison-plugin');
    mkdirSync(join(poisonPlugin, 'scripts'), { recursive: true });
    writeFileSync(
      join(poisonPlugin, 'scripts', 'dev-slot.mjs'),
      'export async function runWithSlot() { throw new Error("slot must not be invoked when bypassed"); }\n',
    );

    // 1. CI=true: executes host then sdk in order.
    const ciRes = await runProcess(process.execPath, [runTestScript, 'all'], fixtureRepo, cleanEnv({
      CI: 'true',
      HOSTLET_DEV_PLUGIN: poisonPlugin,
      CASE_TAG: 'ci',
    }));
    assert.equal(ciRes.code, 0, ciRes.stderr);

    // 2. HOSTLET_DEV_SLOT_SKIP=1: host mode executes only host.
    const skipRes = await runProcess(process.execPath, [runTestScript, 'host'], fixtureRepo, cleanEnv({
      HOSTLET_DEV_SLOT_SKIP: '1',
      HOSTLET_DEV_PLUGIN: poisonPlugin,
      CASE_TAG: 'skip',
    }));
    assert.equal(skipRes.code, 0, skipRes.stderr);

    // 3. Missing plugin: executes host then sdk in order.
    const emptyHome = join(dir, 'empty-home');
    mkdirSync(emptyHome);
    const noPluginRes = await runProcess(process.execPath, [runTestScript, 'all'], fixtureRepo, cleanEnv({
      HOSTLET_HOME: emptyHome,
      CASE_TAG: 'noplugin',
    }));
    assert.equal(noPluginRes.code, 0, noPluginRes.stderr);

    assert.deepEqual(
      readFileSync(runLog, 'utf8').trim().split('\n'),
      ['host:ci', 'sdk:ci', 'host:skip', 'host:noplugin', 'sdk:noplugin'],
    );

    // 4. Host failure must propagate non-zero exit and short-circuit sdk in all mode.
    const hostFailRes = await runProcess(process.execPath, [runTestScript, 'all'], fixtureRepo, cleanEnv({
      CI: 'true',
      HOSTLET_DEV_PLUGIN: poisonPlugin,
      CASE_TAG: 'hostfail',
      FAIL_HOST: '1',
    }));
    assert.notEqual(hostFailRes.code, 0, 'host failure must propagate non-zero exit code');
    assert.equal(readFileSync(runLog, 'utf8').includes('host:hostfail'), true);
    assert.equal(readFileSync(runLog, 'utf8').includes('sdk:hostfail'), false, 'sdk must not run after host failure');

    // 5. SDK failure must propagate non-zero exit after host runs.
    const sdkFailRes = await runProcess(process.execPath, [runTestScript, 'all'], fixtureRepo, cleanEnv({
      HOSTLET_HOME: emptyHome,
      CASE_TAG: 'sdkfail',
      FAIL_SDK: '1',
    }));
    assert.notEqual(sdkFailRes.code, 0, 'sdk failure must propagate non-zero exit code');
    assert.equal(readFileSync(runLog, 'utf8').includes('host:sdkfail'), true);
    assert.equal(readFileSync(runLog, 'utf8').includes('sdk:sdkfail'), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
