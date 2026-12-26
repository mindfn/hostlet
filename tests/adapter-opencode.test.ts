import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { Socket } from 'node:net';
import { delimiter, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { openHome } from '../src/core/home.ts';
import { integrationLogout, integrationSignedIn, opencodeAdapterPlugin } from '../src/plugins/adapter-opencode/index.ts';
import { goKeyUsageUrl, opencodeQuota, opencodeUsageLimitsWindows } from '../src/plugins/adapter-opencode/quota.ts';
import { testDirectory, testHost } from './helpers.ts';

// Keep even a regressed factory away from the owner's CLI. The log survives a swallowed probe error.
function fakeOpencode() {
  const path = process.env.PATH;
  const bin = testDirectory('opencode-bin-');
  const log = join(bin, 'calls');
  const authFile = join(bin, 'auth.json');
  const usageFile = join(bin, 'usage.json');
  writeFileSync(authFile, '[]');
  writeFileSync(usageFile, JSON.stringify({ location: { directory: '/tmp' }, data: null }));
  const install = (version: string) => {
    if (process.platform === 'win32') {
      writeFileSync(join(bin, 'opencode.cmd'), `@echo off\r\n>>"%~dp0calls" echo %*\r\nif /I "%~1"=="--version" (echo ${version} & exit /b 0)\r\nif /I "%~1"=="--standalone" if /I "%~2"=="auth" if /I "%~3"=="list" if /I "%~4"=="--format" if /I "%~5"=="json" if "%OPENCODE_DISABLE_MODELS_FETCH%"=="1" (if not "%OPENCODE_DB%"=="" copy /y nul "%OPENCODE_DB%" >nul & type "%~dp0auth.json" & exit /b 0)\r\nif /I "%~1"=="--standalone" if /I "%~2"=="api" if /I "%~3"=="get" if /I "%~4"=="/api/experimental/usage/limits" if "%OPENCODE_DISABLE_MODELS_FETCH%"=="1" (if defined FAKE_OPENCODE_USAGE_FAIL (echo boom 1>&2 & exit /b 1) else (type "%~dp0usage.json" & exit /b 0))\r\nexit /b 1\r\n`);
    } else {
      writeFileSync(join(bin, 'opencode'), `#!/bin/sh
echo "$*" >> "${log}"
if [ "$*" = "--version" ]; then echo "${version}"; exit 0; fi
if [ "$*" = "--standalone auth list --format json" ] && [ "$OPENCODE_DISABLE_MODELS_FETCH" = 1 ]; then
  [ -n "$OPENCODE_DB" ] && : > "$OPENCODE_DB"
  /bin/cat "${authFile}"
  exit 0
fi
if [ "$*" = "--standalone api get /api/experimental/usage/limits" ] && [ "$OPENCODE_DISABLE_MODELS_FETCH" = 1 ]; then
  if [ -n "$FAKE_OPENCODE_USAGE_FAIL" ]; then echo "boom" >&2; exit 1; fi
  /bin/cat "${usageFile}"
  exit 0
fi
exit 1
`, { mode: 0o755 });
    }
  };
  install('opencode v2.5.1');
  process.env.PATH = [bin, path].join(delimiter);
  return {
    bin,
    install,
    setAuthList: (payload: unknown) => writeFileSync(authFile, typeof payload === 'string' ? payload : JSON.stringify(payload)),
    setUsage: (payload: unknown) => writeFileSync(usageFile, typeof payload === 'string' ? payload : JSON.stringify(payload)),
    calls: () => existsSync(log) ? readFileSync(log, 'utf8').trim().split(/\r?\n/).filter(Boolean) : [],
  };
}

function isolatePath(t: TestContext) {
  const path = process.env.PATH;
  t.after(() => {
    if (path === undefined) delete process.env.PATH;
    else process.env.PATH = path;
  });
}

test('OpenCode factory and testHost start without launching OpenCode or connecting to the network', async (t) => {
  isolatePath(t);
  const cli = fakeOpencode();
  const blocked = () => { throw new Error('unexpected outbound call during startup'); };
  const requests = t.mock.method(globalThis, 'fetch', blocked);
  const sockets = t.mock.method(Socket.prototype, 'connect', blocked);
  const assertIdle = () => {
    assert.deepEqual(cli.calls(), []);
    assert.equal(requests.mock.callCount(), 0);
    assert.equal(sockets.mock.callCount(), 0);
  };
  opencodeAdapterPlugin(openHome(['--home', testDirectory('opencode-factory-')]));
  assertIdle();
  const h = await testHost();
  t.after(() => h.close());
  assert.ok(h.instances.adapters().some(({ name }) => name === 'opencode'));
  assertIdle();
});

test('OpenCode exposes official and Google AI Ultra login methods statically with quota capability', async (t) => {
  isolatePath(t);
  const cli = fakeOpencode();
  const h = await testHost();
  t.after(() => h.close());
  // Keep discovery from launching unrelated installed clients.
  writeFileSync(join(cli.bin, 'which'), '#!/bin/sh\n[ -x "${0%/*}/$1" ] && echo "${0%/*}/$1"\n', { mode: 0o755 });
  process.env.PATH = process.platform === 'win32' ? [cli.bin, join(process.env.SystemRoot!, 'System32')].join(delimiter) : cli.bin;
  const find = async (path: string) => {
    const response = await fetch(h.host.url + path);
    assert.equal(response.status, 200);
    return (await response.json()).find((row: { name: string }) => row.name === 'opencode');
  };
  const add = (name: string, method: string) => fetch(h.host.url + '/api/keys/accounts', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ adapter: 'opencode', name, method }),
  });

  // Listing keys stays completely offline; the removed account-clients route returns 404.
  assert.equal((await fetch(h.host.url + '/api/keys')).status, 200);
  assert.equal((await fetch(h.host.url + '/api/keys/accounts/clients')).status, 404);
  assert.deepEqual(cli.calls(), []);

  // Adapter discovery exposes account + quota statically and caches standard detect (--version).
  const adapter = await find('/api/adapters');
  assert.equal(adapter.capabilities.account, true);
  assert.equal(adapter.capabilities.quota, true);
  assert.deepEqual(adapter.capabilities.accountMethods.map((m: { id: string; name: string }) => [m.id, m.name]), [
    ['opencode', 'OpenCode 官方登录'],
    ['google-ai-plan', 'Google AI Ultra'],
  ]);
  assert.equal(adapter.detected.version, 'opencode v2.5.1');
  assert.deepEqual(cli.calls(), ['--version']);
  assert.equal((await find('/api/adapters')).detected.version, 'opencode v2.5.1');
  assert.deepEqual(cli.calls(), ['--version']);

  // Explicit creation works for both official `opencode` and `google-ai-plan`, priming isolated DBs without model fetches.
  const official = await add('Official', 'opencode');
  assert.equal(official.status, 200);
  const officialBody = await official.json();
  assert.equal(officialBody.method, 'opencode');
  assert.equal(officialBody.loggedIn, false);

  const plan = await add('Plan', 'google-ai-plan');
  assert.equal(plan.status, 200);
  const planBody = await plan.json();
  assert.equal(planBody.method, 'google-ai-plan');
  assert.equal(planBody.loggedIn, false);

  const list = '--standalone auth list --format json';
  assert.deepEqual(cli.calls(), ['--version', list, list, list, list]);
});

test('integration sign-in reads only a well-formed auth list and isolates opencode from google-ai-plan', () => {
  for (const target of ['opencode', 'google-ai-plan'] as const) {
    const other = target === 'opencode' ? 'google-ai-plan' : 'opencode';
    const list = (connections: object[]) => JSON.stringify([{ id: target, connections }]);
    assert.equal(integrationSignedIn(list([{ type: 'credential', id: 'cred_1' }]), target), true);
    assert.equal(integrationSignedIn(list([{ type: 'credential', id: 'cred_1' }]), other), false);
    assert.equal(integrationSignedIn(list([{ type: 'env', name: 'SOME_KEY' }]), target), false);
    assert.equal(integrationSignedIn(list([]), target), false);
    assert.equal(integrationSignedIn('[]', target), false);
    assert.equal(integrationSignedIn(JSON.stringify([{ id: other, connections: [{ type: 'credential', id: 'x' }] }]), target), false);
    // A body that is not a list is an unknown state: callers must not read it as signed out.
    assert.throws(() => integrationSignedIn('{}', target), /不是列表/);
    assert.throws(() => integrationSignedIn('not json', target));
    // A list with a non-object row, or a target row without connections, is also unknown rather than signed out.
    assert.throws(() => integrationSignedIn(JSON.stringify([target]), target), /无效条目/);
    assert.throws(() => integrationSignedIn(JSON.stringify([{ connections: [] }]), target), /无效条目/);
    assert.throws(() => integrationSignedIn(JSON.stringify([{ id: target }]), target), /缺少 connections/);
    // Malformed connections are unknown too: no type, a credential without an id, or an env entry without a name.
    assert.throws(() => integrationSignedIn(list([{}]), target), /无效连接/);
    assert.throws(() => integrationSignedIn(list([{ type: 'credential' }]), target), /缺少 ID/);
    assert.throws(() => integrationSignedIn(list([{ type: 'env' }]), target), /缺少变量名/);
    // An unknown connection type, or more than one credential, leaves no unique target: unknown, not signed out.
    assert.throws(() => integrationSignedIn(list([{ type: 'wellknown', name: 'x' }]), target), /无法识别的连接类型/);
    assert.throws(() => integrationSignedIn(list([{ type: 'credential', id: 'a' }, { type: 'credential', id: 'b' }]), target), /无法唯一确定/);
    assert.equal(integrationSignedIn(list([{ type: 'env', name: 'SOME_KEY' }, { type: 'credential', id: 'only' }]), target), true);
  }
});

test('logout decides from the list at execution time per integration', () => {
  for (const target of ['opencode', 'google-ai-plan'] as const) {
    const other = target === 'opencode' ? 'google-ai-plan' : 'opencode';
    const list = (connections: object[]) => JSON.stringify([{ id: target, connections }]);
    assert.equal(integrationLogout('[]', target), undefined);
    assert.equal(integrationLogout(list([]), target), undefined);
    assert.equal(integrationLogout(list([{ type: 'env', name: 'SOME_KEY' }]), target), undefined);
    assert.equal(integrationLogout(list([{ type: 'credential', id: 'cred_1' }]), other), undefined);
    assert.deepEqual(integrationLogout(list([{ type: 'credential', id: 'cred_1' }]), target),
      ['opencode', '--standalone', 'auth', 'logout', target, 'cred_1']);
    assert.throws(() => integrationLogout('{}', target), /不是列表/);
    assert.throws(() => integrationLogout(list([{ type: 'wellknown', name: 'x' }]), target), /无法识别的连接类型/);
    assert.throws(() => integrationLogout(list([{ type: 'credential', id: 'a' }, { type: 'credential', id: 'b' }]), target), /无法唯一确定/);
  }
});

test('opencodeUsageLimitsWindows parses Go meters, Console budgets, signed-out null, and rejects malformed output', () => {
  assert.deepEqual(opencodeUsageLimitsWindows(JSON.stringify({ location: { directory: '/tmp' }, data: null })), []);
  assert.deepEqual(opencodeUsageLimitsWindows(JSON.stringify({
    location: { directory: '/tmp' },
    data: { workspace: { id: 'org_1', usageURL: 'https://opencode.ai/console/org_1/activity/overview' }, budgets: [] },
  })), []);

  const windows = opencodeUsageLimitsWindows(JSON.stringify({
    location: { directory: '/tmp' },
    data: {
      workspace: { id: 'org_1', name: 'Personal', usageURL: 'https://opencode.ai/console/org_1/activity/overview' },
      go: {
        rolling: { percent: 24.6, limited: false, resetsAt: 1797520000000 },
        weekly: { percent: 50, limited: false, resetsAt: 1797600000000 },
        monthly: { percent: 80.2, limited: false, resetsAt: 1798761600000 },
      },
      budgets: [
        {
          id: 'b1', limit: 40, spent: 10, scope: 'each', per: 'set', coverage: 'all',
          models: [], vendors: [], picked: false, shared: false, resetsAt: 1798761600000,
        },
        {
          id: 'b2', limit: 200, spent: 150, scope: 'combined', per: 'set', coverage: 'models',
          models: [], vendors: ['Anthropic'], inputPriceAtLeast: 5, picked: false, shared: true, resetsAt: 1798761600000,
        },
        {
          id: 'b3', limit: 20, spent: 5, scope: 'each', per: 'model', coverage: 'models',
          models: [{ providerID: 'opencode', modelID: 'gpt-6.1-sol', name: 'GPT 6.1 Sol', spent: 5 }],
          vendors: [], picked: true, shared: false, resetsAt: 1798761600000,
        },
        {
          id: 'b4', limit: 100, spent: 45, scope: 'each', per: 'set', coverage: 'models',
          models: [
            { providerID: 'opencode', modelID: 'alpha', name: 'Alpha' },
            { providerID: 'opencode', modelID: 'bravo', name: 'Bravo' },
          ],
          vendors: [], picked: true, shared: false, resetsAt: 1798761600000,
        },
      ],
    },
  }));
  assert.deepEqual(windows, [
    { label: 'OpenCode Go · 月度', usedPercent: 80, resetsAt: 1798761600000 },
    { label: 'OpenCode Go · 每周', usedPercent: 50, resetsAt: 1797600000000 },
    { label: 'OpenCode Go · 5 小时', usedPercent: 25, resetsAt: 1797520000000 },
    { label: 'Console · 个人预算', usedPercent: 25, resetsAt: 1798761600000 },
    { label: 'Console · 工作区预算（Anthropic ≥$5/1M）', usedPercent: 75, resetsAt: 1798761600000 },
    { label: 'Console · 个人预算 · GPT 6.1 Sol', usedPercent: 25, resetsAt: 1798761600000 },
    { label: 'Console · 个人预算（Alpha、Bravo）', usedPercent: 45, resetsAt: 1798761600000 },
  ]);

  // Per-model budgets report each model's own spend so swapping Alpha/Bravo exhaustion produces distinct windows.
  const perModelPayload = (alphaSpent: number | undefined, bravoSpent: number | undefined) => JSON.stringify({
    location: { directory: '/tmp' },
    data: {
      workspace: { id: 'org_1', usageURL: 'https://opencode.ai/console/org_1/activity/overview' },
      budgets: [{
        id: 'per-model-pair', limit: 100, spent: 100, scope: 'each', per: 'model', coverage: 'models',
        models: [
          { providerID: 'opencode', modelID: 'alpha', name: 'Alpha', ...(alphaSpent === undefined ? {} : { spent: alphaSpent }) },
          { providerID: 'opencode', modelID: 'bravo', name: 'Bravo', ...(bravoSpent === undefined ? {} : { spent: bravoSpent }) },
        ],
        vendors: [], picked: true, shared: false, resetsAt: 1798761600000,
      }],
    },
  });
  const alphaExhausted = opencodeUsageLimitsWindows(perModelPayload(100, 0));
  const bravoExhausted = opencodeUsageLimitsWindows(perModelPayload(undefined, 100));
  assert.deepEqual(alphaExhausted, [
    { label: 'Console · 个人预算 · Alpha', usedPercent: 100, resetsAt: 1798761600000 },
    { label: 'Console · 个人预算 · Bravo', usedPercent: 0, resetsAt: 1798761600000 },
  ]);
  assert.deepEqual(bravoExhausted, [
    { label: 'Console · 个人预算 · Alpha', usedPercent: 0, resetsAt: 1798761600000 },
    { label: 'Console · 个人预算 · Bravo', usedPercent: 100, resetsAt: 1798761600000 },
  ]);
  assert.notDeepEqual(alphaExhausted, bravoExhausted);

  // Duplicate model display names across providers are disambiguated by providerID/modelID.
  assert.deepEqual(opencodeUsageLimitsWindows(JSON.stringify({
    location: { directory: '/tmp' },
    data: {
      workspace: { id: 'org_1', usageURL: 'https://opencode.ai/console/org_1/activity/overview' },
      budgets: [{
        id: 'dup-names', limit: 50, spent: 40, scope: 'each', per: 'model', coverage: 'models',
        models: [
          { providerID: 'opencode', modelID: 'gpt-5', name: 'GPT 5', spent: 40 },
          { providerID: 'console-openai', modelID: 'gpt-5', name: 'GPT 5', spent: 5 },
        ],
        vendors: ['OpenAI'], picked: false, shared: false, resetsAt: 1798761600000,
      }],
    },
  })), [
    { label: 'Console · 个人预算 · GPT 5 (opencode/gpt-5)', usedPercent: 80, resetsAt: 1798761600000 },
    { label: 'Console · 个人预算 · GPT 5 (console-openai/gpt-5)', usedPercent: 10, resetsAt: 1798761600000 },
  ]);

  assert.throws(() => opencodeUsageLimitsWindows('not json'), /暂时无法读取账号额度/);
  assert.throws(() => opencodeUsageLimitsWindows('{}'), /暂时无法读取账号额度/);
  assert.throws(() => opencodeUsageLimitsWindows(JSON.stringify({ data: {} })), /暂时无法读取账号额度/);
  assert.throws(() => opencodeUsageLimitsWindows(JSON.stringify({ data: { go: {}, budgets: [] } })), /暂时无法读取账号额度/);
  // Contradictory per-model payload (top-level spent > 0 while all models report 0) is rejected rather than hidden as 0%.
  assert.throws(() => opencodeUsageLimitsWindows(perModelPayload(0, 0)), /暂时无法读取账号额度/);
});

test('goKeyUsageUrl matches only official OpenCode Go inference endpoints', () => {
  assert.equal(goKeyUsageUrl('https://opencode.ai/inference/go'), 'https://opencode.ai/inference/go/v1/usage');
  assert.equal(goKeyUsageUrl('https://opencode.ai/inference/go/openai/v1'), 'https://opencode.ai/inference/go/v1/usage');
  assert.equal(goKeyUsageUrl('https://opencode.ai/inference/go/anthropic/v1/'), 'https://opencode.ai/inference/go/v1/usage');
  assert.equal(goKeyUsageUrl('https://opencode.ai/zen/go/openai/v1'), 'https://opencode.ai/inference/go/v1/usage');
  assert.equal(goKeyUsageUrl('https://opencode.ai/inference/openai/v1'), undefined);
  assert.equal(goKeyUsageUrl('https://api.qnaigc.com/v1'), undefined);
  assert.equal(goKeyUsageUrl('https://user:pass@opencode.ai/inference/go'), undefined);
  assert.equal(goKeyUsageUrl('https://opencode.ai/inference/go?x=1'), undefined);
  assert.equal(goKeyUsageUrl(undefined), undefined);
});

test('OpenCode quota probes accounts without touching unprimed DBs, coalesces account and member reads, and supports Go keys', async (t) => {
  isolatePath(t);
  const cli = fakeOpencode();
  // Unprimed OPENCODE_DB path returns [] without launching OpenCode or creating the file.
  const missingDb = join(testDirectory('opencode-missing-db-'), 'opencode.db');
  assert.deepEqual(await opencodeQuota({ env: { OPENCODE_DB: missingDb } }), []);
  assert.equal(existsSync(missingDb), false);
  assert.deepEqual(cli.calls(), []);

  // Go API key fetches /inference/go/v1/usage directly; non-Go API key makes zero network or CLI calls.
  let seenAuth = '';
  const realFetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url === 'https://opencode.ai/inference/go/v1/usage') {
      seenAuth = new Headers(init?.headers).get('authorization') ?? '';
      return Response.json({
        usage: {
          rolling: { status: 'ok', percent: 15, resetsAt: '2026-12-18T05:00:00.000Z' },
          weekly: { status: 'ok', percent: 40, resetsAt: '2026-12-21T00:00:00.000Z' },
          monthly: { status: 'ok', percent: 60, resetsAt: '2027-01-01T00:00:00.000Z' },
        },
      });
    }
    return realFetch(input, init);
  });
  assert.deepEqual(await opencodeQuota({
    key: { protocol: 'openai', endpoint: 'https://api.example.com/v1', apiKey: 'sk-other' },
  }), []);
  assert.equal(seenAuth, '');

  const keyWindows = await opencodeQuota({
    key: { protocol: 'openai', endpoint: 'https://opencode.ai/inference/go/openai/v1', apiKey: 'oc_sk_test' },
  });
  assert.equal(seenAuth, 'Bearer oc_sk_test');
  assert.deepEqual(keyWindows, [
    { label: 'OpenCode Go · 月度', usedPercent: 60, resetsAt: Date.parse('2027-01-01T00:00:00.000Z') },
    { label: 'OpenCode Go · 每周', usedPercent: 40, resetsAt: Date.parse('2026-12-21T00:00:00.000Z') },
    { label: 'OpenCode Go · 5 小时', usedPercent: 15, resetsAt: Date.parse('2026-12-18T05:00:00.000Z') },
  ]);

  // End-to-end host integration: account & member quota coalescing and local quota account grouping.
  const h = await testHost();
  t.after(() => h.close());
  cli.setAuthList([{ id: 'opencode', connections: [{ type: 'credential', id: 'cred_official' }] }]);
  cli.setUsage({
    location: { directory: '/tmp' },
    data: {
      workspace: { id: 'org_1', usageURL: 'https://opencode.ai/console/org_1/activity/overview' },
      go: {
        rolling: { percent: 10, limited: false, resetsAt: 1797520000000 },
        weekly: { percent: 20, limited: false, resetsAt: 1797600000000 },
        monthly: { percent: 30, limited: false, resetsAt: 1798761600000 },
      },
      budgets: [],
    },
  });
  const created = await fetch(h.host.url + '/api/keys/accounts', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ adapter: 'opencode', name: 'Official', method: 'opencode' }),
  });
  assert.equal(created.status, 200);
  const account = await created.json() as { id: string };
  const member = h.members.save({
    name: 'Tilde', handle: 'tilde-go', adapter: 'opencode', key: account.id,
    options: { command: 'opencode acp', model: 'opencode-go/kimi-k3', handoffAt: 0.85 },
  });

  const entry = h.host.runtime.get('entry');
  const limitCalls = () => cli.calls().filter((line) => line === '--standalone api get /api/experimental/usage/limits').length;
  const before = limitCalls();
  const [byKey, byMember] = await Promise.all([
    entry.invoke('keys.quota', { name: 'opencode', key: account.id, fresh: true }),
    entry.invoke('keys.quota', { name: 'opencode', member: member.id, fresh: true }),
  ]);
  assert.equal(limitCalls(), before + 1, 'account and bound member with default command coalesce into one probe');
  assert.deepEqual(byKey, byMember);

  // Local members overriding OPENCODE_DB in member.env are grouped into distinct local quota accounts.
  const dbA = h.members.save({ name: 'LocalA', handle: 'oc-a', adapter: 'opencode', env: { OPENCODE_DB: '/tmp/oc-a.db' } });
  const dbB = h.members.save({ name: 'LocalB', handle: 'oc-b', adapter: 'opencode', env: { OPENCODE_DB: '/tmp/oc-b.db' } });
  const locals = await (await fetch(h.host.url + '/api/keys/accounts/local')).json() as { adapter: string; key: string; members: string[] }[];
  const ocLocals = locals.filter((item) => item.adapter === 'opencode');
  const keyOf = (id: string) => ocLocals.find((item) => item.members.includes(id))?.key;
  assert.ok(keyOf(dbA.id));
  assert.ok(keyOf(dbB.id));
  assert.notEqual(keyOf(dbA.id), keyOf(dbB.id));
});
