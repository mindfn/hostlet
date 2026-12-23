import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setInterval as poll } from 'node:timers/promises';
import { createAgyQuota } from '../src/plugins/adapter-agy/quota.ts';
import { quotaWindowsFor } from '../src/core/types.ts';
import { openStorage } from '../src/core/storage.ts';
import { testDirectory, testHost, until } from './helpers.ts';

const makeQuota = (timeoutMs?: number) =>
  createAgyQuota(openStorage(testDirectory('hostlet-agy-storage-')).temporary, timeoutMs);

const usageArgs = ['-p', '/usage', '--output-format', 'json'];
const unavailable = { message: 'Gemini 暂时无法读取账号额度' };
const unsupported = { message: 'Gemini CLI 需要 1.1.11 或更高版本才能读取账号额度' };
const context = (command: string) => ({ options: { command } });

function usage(groups: unknown, override = {}) {
  return JSON.stringify({ num_turns: 0, status: 'SUCCESS', command: { name: 'usage', data: { groups } }, ...override }, null, 2);
}

interface Reply {
  version?: string;
  versionExit?: number;
  supportsSettings?: boolean;
  output?: string;
  usageExit?: number;
  stderr?: string;
  hang?: 'version' | 'on-term' | 'already-exited';
  /** `agy models` output; absent makes that call fail. */
  models?: string;
}

interface Call {
  pid: number;
  cwd: string;
  color: string;
  args: string[];
  argv: string[];
  settings?: { file: string; mode: number; values: Record<string, unknown> };
}

function fakeAgy(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'hostlet-agy-quota-'));
  const path = process.env.PATH;
  process.env.PATH = process.platform === 'win32' ? join(process.env.SystemRoot!, 'System32') : dir;
  t.after(() => {
    if (path === undefined) delete process.env.PATH;
    else process.env.PATH = path;
    rmSync(dir, { recursive: true, force: true });
  });

  const script = join(dir, 'fake agy.mjs');
  writeFileSync(script, String.raw`
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { appendFileSync, readFileSync, statSync, writeFileSync } from 'node:fs';

const [fixture, ...argv] = process.argv.slice(2);
if (fixture === 'descendant') {
  process.on('SIGTERM', () => {});
  writeFileSync(argv[0], String(process.pid));
  setInterval(() => {}, 60_000);
} else {
  const { trace, saved, version, versionExit, supportsSettings, output, usageExit, stderr, hang, models } = JSON.parse(readFileSync(fixture, 'utf8'));
  const args = [...argv];
  const index = args.indexOf('--settings');
  let settings;
  if (index >= 0) {
    const [, file] = args.splice(index, 2);
    settings = { file, mode: statSync(file).mode & 0o777, values: JSON.parse(readFileSync(file, 'utf8')) };
  }
  appendFileSync(trace, JSON.stringify({ pid: process.pid, cwd: process.cwd(), color: process.env.FORCE_COLOR, args, argv, settings }) + '\n');
  for await (const _ of process.stdin) assert.fail('quota subprocess stdin must be empty');
  const checkingVersion = args[0] === '--version';
  if (args[0] === 'models') {
    assert.deepEqual(args, ['models']);
    process.stdout.write(models ?? '');
    process.exit(models === undefined ? 1 : 0);
  }
  if (args[0] === '--help') {
    assert.deepEqual(args, ['--help']);
    process.stdout.write(supportsSettings ? 'Usage of agy:\n  --settings   Settings for this session only, inline or as a file path' : 'Usage of agy:');
    process.exit(0);
  }
  assert.deepEqual(args, checkingVersion ? ['--version'] : ['-p', '/usage', '--output-format', 'json']);
  if (!checkingVersion) {
    assert.ok(settings, 'print mode must receive a session override');
    const effective = { ...JSON.parse(readFileSync(saved, 'utf8')), ...settings.values };
    assert.equal(effective.disableSlashCommands, false, 'otherwise /usage can be sent to the model');
  }
  if (checkingVersion ? hang === 'version' : hang && hang !== 'version') {
    spawn(process.execPath, [process.argv[1], 'descendant', trace + '.pid'], { stdio: ['ignore', 'inherit', 'inherit'] });
    if (hang === 'already-exited') process.exit(0);
    process.on('SIGTERM', () => { if (hang === 'on-term') process.exit(0); });
    setInterval(() => {}, 60_000);
  } else {
    if (stderr) process.stderr.write(stderr);
    process.stdout.write(checkingVersion ? version : output);
    process.exitCode = checkingVersion ? versionExit : usageExit;
  }
}
`);

  return (name: string, reply: Reply = {}) => {
    const fixture = join(dir, `${name}.json`);
    const trace = join(dir, `${name}.jsonl`);
    const saved = join(dir, `${name}.settings.json`);
    const configure = (reply: Reply) => writeFileSync(fixture, JSON.stringify({
      trace, saved, version: 'agy 1.5.16', versionExit: 0, supportsSettings: true, output: usage([]), usageExit: 0, ...reply,
    }));
    configure(reply);
    writeFileSync(saved, '{}');
    const launcher = [process.execPath, script, fixture];
    const prefix = launcher.map((arg) => `"${arg}"`).join(' ');
    return {
      prefix,
      command: `${prefix} acp`,
      configure,
      saved,
      calls: (): Call[] => existsSync(trace) ? readFileSync(trace, 'utf8').trim().split('\n').map((line) => JSON.parse(line)) : [],
      childPid: `${trace}.pid`,
      installDefault() {
        const quoted = launcher.map((arg) => `'${arg.replaceAll("'", "'\\''")}'`).join(' ');
        writeFileSync(join(dir, 'agy'), `#!/bin/sh\nexec ${quoted} "$@"\n`, { mode: 0o755 });
      },
    };
  };
}

test('agy queries the configured CLI and maps all model-group windows and optional fields', async (t) => {
  const reset = '2026-11-24T08:30:00.000Z';
  const fake = fakeAgy(t)('account preferences', { version: '1.1.11', output: usage([
    { name: 'Gemini Models', buckets: [
      { window: '5h', remaining_fraction: 1, reset_time: reset },
      { window: 'weekly', remaining_fraction: 0, reset_time: null },
      { window: 'monthly', remaining_fraction: 0.634, reset_time: 'invalid date' },
      { window: '', name: 'Credits', remaining_amount: 12 },
      { id: 'limit-a', remaining_fraction: 1.2 },
      { id: 'limit-b', remaining_fraction: -0.5, reset_time: '1970-01-01T00:00:00.000Z' },
      { id: 'limit-c', remaining_fraction: '0.5' },
    ] },
    { name: 'Gemini Flash', buckets: [{ window: '5h', remaining_fraction: 0.75 }] },
  ]) });

  assert.deepEqual(await makeQuota()(context(fake.command)), [
    { label: 'Gemini Models · 5 小时', usedPercent: 0, resetsAt: Date.parse(reset) },
    { label: 'Gemini Models · 每周', usedPercent: 100 },
    { label: 'Gemini Models · monthly', usedPercent: 37 },
    { label: 'Gemini Models · Credits' },
    { label: 'Gemini Models · limit-a' },
    { label: 'Gemini Models · limit-b', resetsAt: 0 },
    { label: 'Gemini Models · limit-c' },
    { label: 'Gemini Flash · 5 小时', usedPercent: 25 },
  ]);
  assert.deepEqual(fake.calls().map(({ args, cwd, color }) => ({ args, cwd, color })), [['--version'], ['--help'], usageArgs].map((args) => ({
    args, cwd: realpathSync(tmpdir()), color: '0',
  })));
});

test('agy tags each model group with the ids it covers, and leaves the account whole without a catalog', async (t) => {
  const groups = [
    { name: 'Gemini Models', description: 'Models within this group: Gemini Neon, Orchestrator (Neon)', buckets: [{ window: 'weekly', remaining_fraction: 0.5 }] },
    { name: 'Claude and GPT models', description: 'Models within this group: Claude Opus 5.5', buckets: [{ window: 'weekly', remaining_fraction: 0 }] },
  ];
  const catalog = 'Fetching available models...\ngemini-4-neon-high\tGemini Neon (High)\ngemini-4-neon-low\tGemini Neon (Low)\n'
    + 'gemini-pro-orchestrator-neon\tOrchestrator (Neon)\ngemini-4-carbon-high\tGemini Carbon (High)\nclaude-opus-5-5-low\tClaude Opus 5.5 (Low)\n';
  const make = fakeAgy(t);
  const tagged = make('tagged', { output: usage(groups), models: catalog });
  const windows = await makeQuota()(context(tagged.command));
  assert.deepEqual(windows, [
    { label: 'Gemini Models · 每周', usedPercent: 50, models: ['gemini-4-neon', 'gemini-4-neon-high', 'gemini-4-neon-low', 'gemini-pro-orchestrator-neon'] },
    { label: 'Claude and GPT models · 每周', usedPercent: 100, models: ['claude-opus-5-5', 'claude-opus-5-5-low'] },
  ]);
  assert.deepEqual(tagged.calls().map(({ args }) => args).slice(-2), [usageArgs, ['models']]);
  // A Gemini member is limited by its own pool only; an unplaced or unknown model by every window.
  assert.deepEqual(quotaWindowsFor(windows, 'gemini-4-neon').map((one) => one.usedPercent), [50]);
  assert.deepEqual(quotaWindowsFor(windows, 'gemini-4-carbon').map((one) => one.usedPercent), [50, 100]);
  assert.deepEqual(quotaWindowsFor(windows, null).map((one) => one.usedPercent), [50, 100]);

  const bare = make('no-catalog', { output: usage(groups) });
  assert.deepEqual(await makeQuota()(context(bare.command)), [
    { label: 'Gemini Models · 每周', usedPercent: 50 },
    { label: 'Claude and GPT models · 每周', usedPercent: 100 },
  ]);
});

test('agy accepts the default command and an executable without ACP arguments', { skip: process.platform === 'win32' }, async (t) => {
  const fake = fakeAgy(t)('default', { version: 'v1.5.16' });
  fake.installDefault();
  const quota = makeQuota();
  assert.deepEqual(await quota(), []);
  assert.deepEqual(await quota(context('agy')), []);
  assert.deepEqual(fake.calls().map(({ args }) => args), [['--version'], usageArgs, ['--version'], usageArgs]);
});

test('agy reads only the first version line and never queries with an unsupported version', async (t) => {
  const make = fakeAgy(t);
  const quota = makeQuota();
  for (const [name, version] of [
    ['old', '1.1.10'], ['unknown', 'account@example.test secret-token\n1.5.16'], ['prerelease', 'v1.1.11-rc.1'],
  ]) {
    const fake = make(name, { version });
    await assert.rejects(quota(context(fake.command)), unsupported);
    assert.deepEqual(fake.calls().map(({ args }) => args), [['--version']]);
  }
  const failed = make('failed-version', { version: '1.5.16', versionExit: 1, stderr: 'secret-token' });
  await assert.rejects(quota(context(failed.command)), unavailable);
  assert.deepEqual(failed.calls().map(({ args }) => args), [['--version']]);
});

test('an independent agy account sets file credentials without running the CLI', { skip: process.platform === 'win32' }, async (t) => {
  const host = await testHost();
  t.after(() => host.close());
  const fake = fakeAgy(t)('failing version', { versionExit: 23 });
  fake.installDefault();
  const account = host.instances.adapters().find(({ name }) => name === 'agy')!.adapter.account!;
  for (const name of ['north', 'south']) {
    const dir = join(host.home, name);
    const env = await account.env(dir);
    assert.equal(Object.hasOwn(env, 'HOME'), false);
    assert.equal(Object.hasOwn(env, 'USERPROFILE'), false);
    assert.equal(env.GEMINI_HOME, join(dir, '.gemini'));
    assert.equal(env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, '1');
    assert.ok(Object.hasOwn(env, 'GEMINI_API_KEY'));
    assert.equal(env.GEMINI_API_KEY, undefined);
  }
  assert.deepEqual(fake.calls(), []);
});

test('agy skips API-key members and incompatible commands, and treats exit 2 as no account quota', async (t) => {
  const fake = fakeAgy(t)('no subscription', { usageExit: 2, output: 'no subscription' });
  const quota = makeQuota();
  assert.deepEqual(await quota({ ...context(fake.command), key: { protocol: 'gemini', apiKey: 'fixture-key' } }), []);
  for (const args of ['other', '--disable-slash-commands=true acp', '-disable-slash-commands acp', '-- acp', '--prompt hello acp', '-r=session-id acp']) {
    assert.deepEqual(await quota(context(`${fake.prefix} ${args}`)), []);
  }
  assert.deepEqual(fake.calls(), [], 'skipped queries do not launch a child, including for the version check');
  assert.deepEqual(await quota(context(fake.command)), []);
  assert.deepEqual(fake.calls().map(({ args }) => args), [['--version'], usageArgs]);
});

test('agy overrides a saved disableSlashCommands preference for the quota process only', async (t) => {
  const fake = fakeAgy(t)('saved', { output: usage([{ name: 'Saved login', buckets: [{ window: '5h' }] }]) });
  const saved = JSON.stringify({ disableSlashCommands: true, model: 'saved model' });
  writeFileSync(fake.saved, saved);

  assert.deepEqual(await makeQuota()(context(fake.command)), [{ label: 'Saved login · 5 小时' }]);
  const [version, query] = fake.calls();
  assert.deepEqual(version.argv, ['--version']);
  assert.deepEqual(query.settings?.values, { disableSlashCommands: false });
  assert.equal(existsSync(query.settings!.file), false);
  assert.equal(readFileSync(fake.saved, 'utf8'), saved);
});

test('agy preserves inline and file member settings without passing their values in argv', async (t) => {
  const fake = fakeAgy(t)('member configuration', { output: usage([{ name: 'Member login', buckets: [{ window: 'weekly' }] }]) });
  const preferences = { disableSlashCommands: true, modelProvider: 'gemini', gcp: { project: 'fixture-private-project' } };
  const json = JSON.stringify(preferences);
  const memberFile = join(dirname(fake.saved), 'member settings.json');
  writeFileSync(memberFile, json);
  const quota = makeQuota();

  for (const option of [`--settings '${json}'`, `--settings=${json}`, `--settings "${memberFile}"`]) {
    assert.deepEqual(await quota(context(`${fake.prefix} ${option} acp`)), [{ label: 'Member login · 每周' }]);
    const [version, query] = fake.calls().slice(-2);
    assert.deepEqual(query.settings?.values, { ...preferences, disableSlashCommands: false });
    const file = query.settings!.file;
    assert.notEqual(file, memberFile);
    assert.deepEqual(version.argv, ['--settings', file, '--version']);
    assert.deepEqual(query.argv, ['--settings', file, ...usageArgs]);
    if (process.platform !== 'win32') assert.equal(query.settings!.mode, 0o600);
    assert.equal(existsSync(file), false);
  }
  assert.equal(readFileSync(memberFile, 'utf8'), json);
});

test('agy skips ambiguous settings and older clients without an advertised settings override', async (t) => {
  const fake = fakeAgy(t)('unsupported settings', { version: '1.1.11', supportsSettings: false });
  const quota = makeQuota();
  for (const option of [
    '--settings', '--settings ./member.json', '--settings "{broken"', `--settings "${fake.saved}-missing"`,
    `--settings "${fake.saved}" --settings '{}'`,
  ]) {
    assert.deepEqual(await quota(context(`${fake.prefix} ${option} acp`)), []);
  }
  assert.deepEqual(fake.calls(), []);
  assert.deepEqual(await quota(context(fake.command)), []);
  assert.deepEqual(fake.calls().map(({ args }) => args), [['--version'], ['--help']]);
});

test('agy rejects non-usage responses and keeps subprocess details out of errors', async (t) => {
  const make = fakeAgy(t);
  const quota = makeQuota();
  const sensitive = 'login user@example.test, token fixture-secret';
  const responses: Reply[] = [
    { usageExit: 1, output: sensitive },
    { output: sensitive },
    { output: usage([], { num_turns: 1, response: sensitive }) },
    { output: usage([], { command: { name: 'model', response: sensitive } }) },
    { output: usage([], { status: 'ERROR', response: sensitive }) },
    { output: usage(sensitive) },
    { output: 'null' },
  ];
  for (const [index, reply] of responses.entries()) {
    const fake = make(`invalid-${index}`, { ...reply, stderr: sensitive });
    await assert.rejects(quota(context(fake.command)), unavailable);
    assert.deepEqual(fake.calls().map(({ args }) => args), [['--version'], usageArgs]);
    assert.equal(existsSync(fake.calls().at(-1)!.settings!.file), false);
  }
});

test('agy probes each account again after completion or failure', async (t) => {
  const make = fakeAgy(t);
  const first = make('first', { output: usage([{ name: 'First', buckets: [{ window: '5h' }] }]) });
  const other = make('other', { output: usage([{ name: 'Other', buckets: [{ window: '5h' }] }], { status: undefined }) });
  const quota = makeQuota();
  const windows = [{ label: 'First · 5 小时' }];
  assert.deepEqual(await Promise.all([
    quota(context(first.command)), quota(context(other.command)),
  ]), [windows, [{ label: 'Other · 5 小时' }]]);
  assert.deepEqual(first.calls().map(({ args }) => args), [['--version'], usageArgs]);
  assert.deepEqual(other.calls().map(({ args }) => args), [['--version'], usageArgs]);

  first.configure({ usageExit: 1 });
  await assert.rejects(quota(context(first.command)), unavailable);
  first.configure({});
  assert.deepEqual(await quota(context(first.command)), []);
  assert.deepEqual(first.calls().map(({ args }) => args), [
    ['--version'], usageArgs,
    ['--version'], usageArgs,
    ['--version'], usageArgs,
  ]);
});

function running(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
    throw error;
  }
}

test('agy timeouts clean up inherited pipes even if the wrapper exits before its subprocess', { skip: process.platform === 'win32', timeout: 90_000 }, async (t) => {
  const make = fakeAgy(t);
  const timeoutMs = 1000;
  const quota = makeQuota(timeoutMs);
  for (const hang of ['version', 'on-term', 'already-exited'] as const) {
    await t.test(hang, { timeout: 30_000 }, async (scenario) => {
      const fake = make(hang, { hang });
      const pids = () => [fake.calls().at(-1)?.pid, existsSync(fake.childPid) ? Number(readFileSync(fake.childPid, 'utf8')) : undefined]
        .filter((pid): pid is number => pid !== undefined && pid > 0);
      scenario.after(() => {
        for (const pid of pids()) if (running(pid)) process.kill(pid, 'SIGKILL');
      });

      scenario.mock.timers.enable({ apis: ['setTimeout'] });
      const rejected = assert.rejects(quota(context(fake.command)), unavailable);
      // The descendant publishes its PID after inheriting the pipes and installing its TERM handler.
      for await (const _ of poll(20, undefined, { signal: scenario.signal })) {
        if (!existsSync(fake.childPid)) continue;
        const [wrapper, descendant] = pids();
        if (descendant && (hang !== 'already-exited' || !running(wrapper))) break;
      }
      const started = pids();
      assert.equal(started.length, 2);
      assert.ok(running(started[1]), 'the descendant still holds the pipes when the deadline fires');
      scenario.mock.timers.tick(timeoutMs);
      scenario.mock.timers.reset();
      await rejected;
      assert.deepEqual(fake.calls().map(({ args }) => args), hang === 'version' ? [['--version']] : [['--version'], usageArgs]);
      await until(() => started.every((pid) => !running(pid)), `${hang}: the whole probe tree to exit`);
    });
  }
});

test('the host advertises Gemini quota and returns windows or an empty array for the selected member', async (t) => {
  const fake = fakeAgy(t)('member', { output: usage([{ name: 'Gemini Models', buckets: [{ window: '5h', remaining_fraction: 1 }] }]) });
  const host = await testHost();
  try {
    const { url } = host.host;
    const listed = await fetch(`${url}/api/adapters`);
    assert.equal(listed.status, 200);
    const adapters = await listed.json() as { name: string; capabilities: { quota: boolean } }[];
    assert.equal(adapters.find(({ name }) => name === 'agy')?.capabilities.quota, true);

    const key = await host.host.runtime.get('entry').invoke('keys.save', { name: 'Fixture', protocol: 'gemini', apiKey: 'fixture-key' }) as { id: string };
    const member = host.members.save({ name: 'Gemini login', adapter: 'agy', options: { command: fake.command } });
    const equivalent = host.members.save({
      name: 'Gemini equivalent', adapter: 'agy',
      options: { command: `  ${fake.prefix}   'acp' `, model: 'display-only-model' },
    });
    const keyed = host.members.save({ name: 'Gemini key', adapter: 'agy', key: key.id, options: { command: fake.command } });
    const quota = (member: string) => fetch(`${url}/api/adapters/agy/quota?member=${encodeURIComponent(member)}`);

    const response = await quota(`@${member.handle}`);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), [{ label: 'Gemini Models · 5 小时', usedPercent: 0 }]);
    const empty = await quota(keyed.id);
    assert.equal(empty.status, 200);
    assert.deepEqual(await empty.json(), []);
    assert.deepEqual(fake.calls().map(({ args }) => args), [['--version'], usageArgs]);

    const entry = host.host.runtime.get('entry');
    const before = fake.calls().length;
    const expected = [{ label: 'Gemini Models · 5 小时', usedPercent: 0 }];
    assert.deepEqual(await Promise.all([
      entry.invoke('keys.quota', { name: 'agy', member: member.id, fresh: true }),
      entry.invoke('keys.quota', { name: 'agy', member: equivalent.id, fresh: true }),
    ]), [expected, expected]);
    assert.equal(fake.calls().length, before + 2, 'equivalent effective commands join one entry-level refresh and ignore display-only options');
  } finally {
    await host.close();
  }
});
