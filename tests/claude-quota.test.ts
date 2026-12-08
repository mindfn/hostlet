import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { CLAUDE_QUOTA_ARGS, claudeQuota, claudeQuotaWindows } from '../src/plugins/adapter-claude/quota.ts';
import { testHost } from './helpers.ts';

const weekly = { label: '本周', usedPercent: 64, resetsAt: 1796043600_000 };
const fiveHours = { label: '5 小时', usedPercent: 17, resetsAt: 1795955400_000 };
const windows = [weekly, fiveHours];

function fakeClaude(t: TestContext, mode = 'normal') {
  const root = mkdtempSync(join(tmpdir(), 'hostlet-claude-quota-'));
  const trace = join(root, 'trace');
  const executable = fileURLToPath(new URL('./fake-claude-quota.ts', import.meta.url));
  writeFileSync(trace, '');
  const alias = join(root, 'fake claude');
  symlinkSync(executable, alias);
  const env = { HOSTLET_TEST_CLAUDE_MODE: mode, HOSTLET_TEST_CLAUDE_TRACE: trace };
  const before = Object.fromEntries(Object.keys(env).map((name) => [name, process.env[name]]));
  Object.assign(process.env, env);
  t.after(() => {
    for (const [name, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    rmSync(root, { recursive: true, force: true });
  });
  return {
    command: `"${alias}"`,
    runs: () => readFileSync(trace, 'utf8').trim().split('\n').filter(Boolean)
      .map((line) => JSON.parse(line) as { args: string[]; configDir: string | null }),
  };
}

test('a Claude rate limit event becomes the account windows longest first', () => {
  assert.deepEqual(claudeQuotaWindows({
    unifiedWindows: {
      five_hour: { utilization: 0.17, resetsAt: 1795955400 },
      seven_day: { utilization: 0.64, resetsAt: 1796043600 },
    },
  }), windows);
  assert.deepEqual(claudeQuotaWindows({
    status: 'allowed', rateLimitType: 'five_hour',
    unifiedWindows: {
      five_hour: { utilization: 0.17, resetsAt: 1795955400 },
      seven_day: { utilization: 0.64, resetsAt: 1796043600 },
      seven_day_opus: { utilization: 1.2 },
      later_window: { resetsAt: 1796043600 },
    },
  }), [weekly, { label: '本周 · Opus', usedPercent: 100 }, fiveHours, { label: 'later_window', resetsAt: 1796043600_000 }]);
  assert.deepEqual(claudeQuotaWindows({ status: 'allowed', rateLimitType: 'five_hour' }), []);
});

test('Claude quota is one minimal turn under the member login', { skip: process.platform === 'win32' }, async (t) => {
  const fake = fakeClaude(t);
  const ctx = { options: { command: `${fake.command} --wrapper` }, env: { CLAUDE_CONFIG_DIR: '/accounts/one' } };
  assert.deepEqual(await claudeQuota(ctx), windows);
  assert.deepEqual(fake.runs(), [
    { args: ['--wrapper', ...CLAUDE_QUOTA_ARGS], configDir: '/accounts/one' },
  ]);

  assert.deepEqual(await claudeQuota({ options: { command: fake.command }, key: { id: 'k', name: 'API', protocol: 'anthropic', apiKey: 'sk-ant-api' } } as never), []);
  assert.equal(fake.runs().length, 1, 'an API key has no subscription windows and costs no turn');
});

test('Claude quota is empty without a subscription and fails when the login cannot answer', { skip: process.platform === 'win32' }, async (t) => {
  const fake = fakeClaude(t, 'api-key');
  assert.deepEqual(await claudeQuota({ options: { command: fake.command } }), []);
  process.env.HOSTLET_TEST_CLAUDE_MODE = 'logged-out';
  await assert.rejects(claudeQuota({ options: { command: fake.command } }), { message: 'Claude Code 暂时无法读取账号额度' });
});

test('the host reads a Claude member quota through the adapter', { skip: process.platform === 'win32' }, async (t) => {
  const fake = fakeClaude(t);
  const runtime = await testHost();
  t.after(() => runtime.close());
  for (const { adapter } of runtime.instances.adapters()) {
    if (adapter.detect) t.mock.method(adapter as { detect: typeof adapter.detect }, 'detect', async () => ({ installed: true }));
  }
  const { url } = runtime.host;
  const adapters = await (await fetch(`${url}/api/adapters`)).json() as { name: string; capabilities: { quota: boolean } }[];
  assert.equal(adapters.find(({ name }) => name === 'claude')?.capabilities.quota, true);
  const member = runtime.members.save({ name: 'Clay', handle: 'clay', adapter: 'claude', options: { command: fake.command } });
  const equivalent = runtime.members.save({
    name: 'Clay equivalent', handle: 'clay-equivalent', adapter: 'claude',
    options: { command: `${fake.command}   `, model: 'display-only-model' },
  });
  const response = await fetch(`${url}/api/adapters/claude/quota?member=@clay`);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), windows);

  const entry = runtime.host.runtime.get('entry');
  const before = fake.runs().length;
  assert.deepEqual(await Promise.all([
    entry.invoke('members.adapter_quota', { name: 'claude', member: member.id, fresh: true }),
    entry.invoke('members.adapter_quota', { name: 'claude', member: equivalent.id, fresh: true }),
  ]), [windows, windows]);
  assert.equal(fake.runs().length, before + 1, 'equivalent effective commands join one entry-level refresh and ignore display-only options');
});
