import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { delimiter, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { ConfigField } from '../src/core/config-schema.ts';
import { CLAUDE_INIT_ARGS, probeClaudeModels } from '../src/plugins/adapter-claude/models.ts';
import { commandShim } from './fixtures/command-shim.ts';
import { mention, testDirectory, testHost, until } from './helpers.ts';

function fakeClaudeFixture(t: TestContext) {
  const dir = testDirectory('claude-models-');
  const statePath = join(dir, 'state.json');
  const tracePath = join(dir, 'trace.jsonl');
  const scriptPath = join(dir, 'fake-claude.mjs');

  const configure = (value: object) => writeFileSync(statePath, JSON.stringify(value));
  configure({});
  writeFileSync(tracePath, '');

  writeFileSync(scriptPath, `
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const statePath = process.argv[2];
const tracePath = process.argv[3];
const args = process.argv.slice(4);
const state = JSON.parse(readFileSync(statePath, 'utf8'));

if (args.includes('--help')) {
  process.stdout.write('Usage: claude\\n');
  process.exit(0);
}

if (args[0] === 'auth' && args[1] === 'status') {
  process.stdout.write(JSON.stringify({ loggedIn: !state.signedOut }) + '\\n');
  process.exit(state.signedOut ? 1 : 0);
}

if (args[0] === 'auth' && args[1] === 'logout') {
  writeFileSync(statePath, JSON.stringify({ ...state, signedOut: process.env.CLAUDE_CONFIG_DIR }));
  process.exit(0);
}

appendFileSync(tracePath, JSON.stringify({
  args,
  configDir: process.env.CLAUDE_CONFIG_DIR ?? null,
  oauthToken: process.env.CLAUDE_CODE_OAUTH_TOKEN ?? null,
  apiKey: process.env.ANTHROPIC_API_KEY ?? null,
}) + '\\n');

const isInitProbe = args.includes('--input-format') && args.includes('stream-json');
if (isInitProbe) {
  const mode = (state.byConfigDir && process.env.CLAUDE_CONFIG_DIR && state.byConfigDir[process.env.CLAUDE_CONFIG_DIR]) || state.mode || 'oauth';
  if (mode === 'exit-error') {
    process.stderr.write('simulated crash\\n');
    process.exit(1);
  }
  if (mode === 'hang') {
    setInterval(() => {}, 60_000);
  } else {
    const rl = createInterface({ input: process.stdin });
    rl.on('line', (line) => {
      let msg;
      try { msg = JSON.parse(line); } catch { return; }
      if (msg?.type !== 'control_request' || msg?.request?.subtype !== 'initialize') return;
      const reqId = msg.request_id;
      if (mode === 'noise-then-ok') {
        process.stdout.write('not json noise\\n');
        process.stdout.write(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: 'wrong_id', response: { models: [] } } }) + '\\n');
      }
      if (mode === 'control-error') {
        process.stdout.write(JSON.stringify({ type: 'control_response', response: { subtype: 'error', request_id: reqId, error: 'unsupported' } }) + '\\n');
        return;
      }
      if (mode === 'result-error') {
        process.stdout.write(JSON.stringify({ type: 'result', is_error: true, subtype: 'error_during_execution', result: 'bad control' }) + '\\n');
        return;
      }
      if (mode === 'empty-models') {
        process.stdout.write(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: reqId, response: { models: [] } } }) + '\\n');
        return;
      }
      const models = mode === 'account-b'
        ? [
            { value: 'default', resolvedModel: 'claude-opus-5-6', displayName: 'Default (recommended)', description: 'Opus 5.6 · Default', supportsEffort: true, supportedEffortLevels: ['low', 'medium', 'high'] },
            { value: 'opus', resolvedModel: 'claude-opus-5-6', displayName: 'Opus', description: 'Opus 5.6 · Complex work', supportsEffort: true, supportedEffortLevels: ['low', 'medium', 'high'] },
            { value: 'haiku', resolvedModel: 'claude-haiku-5-5', displayName: 'Haiku', description: 'Haiku 5.5 · Fast', supportsEffort: false },
          ]
        : [
            { value: 'default', resolvedModel: 'claude-sonnet-5-6', displayName: 'Default (recommended)', description: 'Sonnet 5.6 · Most efficient for simpler tasks', supportsEffort: true, supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'] },
            { value: 'sonnet', resolvedModel: 'claude-sonnet-5-6', displayName: 'Sonnet', description: 'Sonnet 5.6 · Most efficient for simpler tasks', supportsEffort: true, supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'] },
            { value: 'claude-fable-5-2[1m]', resolvedModel: 'claude-fable-5-2', displayName: 'Fable', description: 'Fable 5.2 · Most capable · $8/$40 per Mtok', supportsEffort: true, supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'] },
            { value: 'opus', resolvedModel: 'claude-opus-5-6', displayName: 'Opus', description: 'Opus 5.6 · For complex work and everyday tasks', supportsEffort: true, supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'] },
            { value: 'haiku', resolvedModel: 'claude-haiku-5-5', displayName: 'Haiku', description: 'Haiku 5.5 · Fastest for quick answers', supportsEffort: false },
          ];
      process.stdout.write(JSON.stringify({
        type: 'control_response',
        response: { subtype: 'success', request_id: reqId, response: { models } },
      }) + '\\n');
    });
  }
} else {
  // Normal turn simulation for alias / mismatch testing.
  process.stdin.resume();
  process.stdin.on('end', () => {
    const initModel = state.turnInitModel ?? 'claude-fable-5-2';
    const replyModel = state.turnReplyModel ?? initModel;
    process.stdout.write(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'sess-1', model: initModel }) + '\\n');
    process.stdout.write(JSON.stringify({ type: 'assistant', message: { id: 'msg-1', model: replyModel, content: [{ type: 'text', text: 'ok' }] } }) + '\\n');
    process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'ok', usage: { input_tokens: 1, output_tokens: 1 } }) + '\\n');
    process.exit(0);
  });
}
`);

  const commandParts = [process.execPath, scriptPath, statePath, tracePath];
  const command = commandParts.map((part) => `"${part}"`).join(' ');

  const installOnPath = () => {
    commandShim(dir, 'claude', [scriptPath, statePath, tracePath]);
    const prevPath = process.env.PATH;
    process.env.PATH = `${dir}${prevPath ? `${delimiter}${prevPath}` : ''}`;
    t.after(() => {
      if (prevPath === undefined) delete process.env.PATH;
      else process.env.PATH = prevPath;
    });
  };

  const trace = () => readFileSync(tracePath, 'utf8').trim().split('\n').filter(Boolean)
    .map((line) => JSON.parse(line) as { args: string[]; configDir: string | null; oauthToken: string | null; apiKey: string | null });

  const state = () => JSON.parse(readFileSync(statePath, 'utf8')) as { signedOut?: string };

  return { dir, configure, command, installOnPath, trace, state };
}

test('probeClaudeModels reads models via stream-json initialize with account env and fails fast on errors or timeout', async (t) => {
  const fake = fakeClaudeFixture(t);
  fake.configure({ mode: 'noise-then-ok' });

  const models = await probeClaudeModels(
    { CLAUDE_CONFIG_DIR: '/tmp/account-a', CLAUDE_CODE_OAUTH_TOKEN: 'oat-test', ANTHROPIC_API_KEY: undefined },
    { command: fake.command, timeoutMs: 5_000 },
  );
  assert.deepEqual(models.map((one) => one.value), ['default', 'sonnet', 'claude-fable-5-2[1m]', 'opus', 'haiku']);
  assert.equal(models[2]?.resolvedModel, 'claude-fable-5-2');
  const [run] = fake.trace();
  assert.deepEqual(run?.args, [...CLAUDE_INIT_ARGS]);
  assert.equal(run?.configDir, '/tmp/account-a');
  assert.equal(run?.oauthToken, 'oat-test');
  assert.equal(run?.apiKey, null);

  for (const mode of ['exit-error', 'control-error', 'result-error', 'empty-models'] as const) {
    fake.configure({ mode });
    await assert.rejects(probeClaudeModels(undefined, { command: fake.command, timeoutMs: 5_000 }), mode);
  }

  fake.configure({ mode: 'hang' });
  const t0 = Date.now();
  await assert.rejects(probeClaudeModels(undefined, { command: fake.command, timeoutMs: 150 }));
  assert.ok(Date.now() - t0 < 4_000, 'timeout rejects promptly and stops child');

  await assert.rejects(probeClaudeModels(undefined, { command: join(fake.dir, 'missing-claude-binary'), timeoutMs: 2_000 }));
});

test('adapter-claude options dynamically lists live models per account, falls back without caching on failure, and skips CLI for API keys', async (t) => {
  const fake = fakeClaudeFixture(t);
  fake.installOnPath();

  const host = await testHost();
  t.after(() => host.close());

  const readOptions = async (query = '') => {
    const res = await fetch(`${host.host.url}/api/adapters/claude/options${query}`);
    assert.equal(res.status, 200);
    const fields = await res.json() as ConfigField[];
    return Object.fromEntries(fields.map((field) => [field.key, field]));
  };

  // 1. Cold-cache failure falls back to static suggestions with localized error and is NOT cached by the host.
  fake.configure({ mode: 'exit-error' });
  const failed = await readOptions('');
  assert.equal(failed.model!.error, 'Claude Code 暂时无法读取模型列表');
  assert.deepEqual(failed.model!.suggestions!.map((one) => one.value), ['', 'sonnet', 'opus', 'haiku']);
  assert.equal(fake.trace().length, 1);

  // 2. Subsequent non-fresh call re-probes immediately (failed result was not cached) and returns live models.
  fake.configure({ mode: 'oauth' });
  const first = await readOptions('');
  assert.equal(first.model!.label, '模型');
  assert.equal(first.model!.error, undefined);
  assert.deepEqual(first.model!.suggestions!.map((one) => [one.value, one.label]), [
    ['', '跟随 Claude Code 的默认（Sonnet 5.6）'],
    ['sonnet', 'Sonnet 5.6 · claude-sonnet-5-6'],
    ['claude-fable-5-2[1m]', 'Fable 5.2'],
    ['opus', 'Opus 5.6 · claude-opus-5-6'],
    ['haiku', 'Haiku 5.5 · claude-haiku-5-5'],
  ]);
  assert.deepEqual(first.model!.suggestions!.find((one) => one.value === 'haiku')?.allowedValues, { effort: [''] });
  assert.equal(fake.trace().length, 2, 'failed probe was not cached');

  // Subsequent non-fresh call uses host cache without re-spawning CLI.
  const cached = await readOptions('');
  assert.deepEqual(cached.model!.suggestions, first.model!.suggestions);
  assert.equal(fake.trace().length, 2);

  // 3. Managed Claude account receives its own CLAUDE_CONFIG_DIR and isolated catalog.
  const acctRes = await fetch(`${host.host.url}/api/keys/accounts`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Account B', adapter: 'claude', method: 'login' }),
  });
  assert.equal(acctRes.status, 200);
  const account = await acctRes.json() as { id: string; dir: string };
  fake.configure({ byConfigDir: { [account.dir]: 'account-b' } });

  const acctFields = await readOptions(`?key=${account.id}&fresh=1`);
  assert.deepEqual(acctFields.model!.suggestions!.map((one) => [one.value, one.label]), [
    ['', '跟随 Claude Code 的默认（Opus 5.6）'],
    ['opus', 'Opus 5.6 · claude-opus-5-6'],
    ['haiku', 'Haiku 5.5 · claude-haiku-5-5'],
  ]);
  assert.deepEqual(acctFields.model!.suggestions!.find((one) => one.value === 'opus')?.allowedValues, { effort: ['', 'low', 'medium', 'high'] });
  assert.equal(fake.trace().at(-1)?.configDir, account.dir);

  // Signing out runs the same CLI for the account's directory, and the status it then reports is believed.
  const signOut = await fetch(`${host.host.url}/api/keys/${account.id}/logout`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
  });
  assert.deepEqual([signOut.status, (await signOut.json() as { loggedIn?: boolean }).loggedIn], [200, false]);
  assert.equal(fake.state().signedOut, account.dir);
  const signedOut = await fetch(`${host.host.url}/api/adapters/claude/options?key=${account.id}&fresh=1`);
  assert.equal(signedOut.status, 400);
  assert.match(await signedOut.text(), /未登录或登录已失效/);
  fake.configure({});

  // English localization renders English default label and error text cleanly.
  host.config.set('settings', 'host.lang', 'en');
  const enFields = await readOptions('');
  assert.equal(enFields.model!.label, 'Model');
  assert.equal(enFields.model!.suggestions![0]?.label, "Follow Claude Code's default (Sonnet 5.6)");
  fake.configure({ mode: 'exit-error' });
  const enFailed = await readOptions('?fresh=1');
  assert.equal(enFailed.model!.error, 'Claude Code could not load the model list');
  host.config.set('settings', 'host.lang', 'zh');

  // 4. API key mode queries endpoint directly and does NOT spawn claude CLI.
  const gateway = createServer((_req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ data: [{ id: 'claude-opus-5-6', display_name: 'Claude Opus 5.6' }] }));
  });
  await new Promise<void>((resolve) => gateway.listen(0, '127.0.0.1', resolve));
  t.after(() => gateway.close());
  const addr = gateway.address();
  assert.ok(addr && typeof addr === 'object');

  const keyRes = await fetch(`${host.host.url}/api/keys`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'API Key', protocol: 'anthropic', endpoint: `http://127.0.0.1:${addr.port}`, apiKey: 'sk-ant-fixture' }),
  });
  assert.equal(keyRes.status, 200);
  const apiKey = await keyRes.json() as { id: string };

  const runsBeforeKey = fake.trace().length;
  const keyed = await readOptions(`?key=${apiKey.id}&fresh=1`);
  assert.equal(fake.trace().length, runsBeforeKey, 'API key mode does not invoke claude CLI');
  assert.ok(keyed.model!.suggestions!.some((one) => one.value === 'claude-opus-5-6'));
});

test('Claude turns resolve fable and [1m] suffixes without false modelMismatch while keeping real downgrades visible', async (t) => {
  const fake = fakeClaudeFixture(t);
  const host = await testHost();
  t.after(() => host.close());
  const topic = host.topics.create({ title: 'Claude fable alias' }).id;

  const runTurn = async (name: string, configured: string, turnInitModel: string, turnReplyModel = turnInitModel) => {
    fake.configure({ turnInitModel, turnReplyModel });
    const member = host.members.save({ name, adapter: 'claude', options: { command: fake.command, model: configured } });
    host.say(topic, `${mention(member.handle)}\nhello`);
    await until(() => host.a2a.turns(topic, { memberId: member.id })[0]?.status === 'completed', `${name} turn`);
    return host.a2a.turns(topic, { memberId: member.id })[0]!;
  };

  const fable1m = await runTurn('Fable1M', 'claude-fable-5-2[1m]', 'claude-fable-5-2');
  assert.deepEqual([fable1m.model, fable1m.modelMismatch], ['claude-fable-5-2', undefined]);

  const fableAlias = await runTurn('FableAlias', 'fable', 'claude-fable-5-2');
  assert.deepEqual([fableAlias.model, fableAlias.modelMismatch], ['claude-fable-5-2', undefined]);

  const initMismatch = await runTurn('DowngradeInit', 'claude-fable-5-2[1m]', 'claude-sonnet-5-6');
  assert.deepEqual([initMismatch.model, initMismatch.modelMismatch], ['claude-sonnet-5-6', 'claude-fable-5-2[1m]']);

  const replyMismatch = await runTurn('DowngradeReply', 'fable', 'claude-fable-5-2', 'claude-sonnet-5-6');
  assert.deepEqual([replyMismatch.model, replyMismatch.modelMismatch], ['claude-sonnet-5-6', 'claude-fable-5-2']);
});
