import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import type { QuotaContext } from '../src/core/types.ts';
import * as sdk from '../src/sdk/index.ts';
import { testHost } from './helpers.ts';

const { acpClientPlugin } = await import('@hostlet/adapter-kit');
const secret = 'fixture-api-key';
const endpoint = 'https://quota-provider.example/v1';

async function saveKey(url: string, protocol: 'openai' | 'openai-responses') {
  const response = await fetch(`${url}/api/keys`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Fixture provider', protocol, endpoint, apiKey: secret }),
  });
  assert.equal(response.status, 200);
  return (await response.json() as { id: string }).id;
}

test('quota queries can select a member and an ACP client receives its resolved key and options', async () => {
  const contexts: (QuotaContext | undefined)[] = [];
  const windows = [{ label: '5 小时窗口', usedPercent: 0, resetsAt: 1795506021000 }];
  const client = acpClientPlugin(sdk, {
    id: 'fake-quota', title: 'Quota fixture', command: process.execPath, args: [], icon: '/clients/quota-fixture.svg',
    keys: { protocols: ['openai'] },
    async quota(ctx) {
      contexts.push(ctx);
      if (ctx?.options?.model === 'fail') throw new Error(`provider rejected ${ctx.key!.apiKey}`);
      return windows;
    },
  }, 'a pretend ACP client with quota');
  const t = await testHost(undefined, [client]);
  try {
    const { url } = t.host;
    const route = `${url}/api/adapters/fake-quota/quota`;
    const quota = (member: string) => fetch(`${route}?member=${encodeURIComponent(member)}`);
    assert.deepEqual(await (await fetch(route)).json(), windows);
    assert.deepEqual(contexts, [undefined], 'an adapter-level query passes no member context');

    const key = await saveKey(url, 'openai');
    const options = { model: 'fixture-model', contextWindow: '128000', command: 'fixture-client acp' };
    const ann = t.members.save({ name: 'Ann', adapter: 'fake-quota', key, options });
    for (const member of [ann.id, '@ann']) {
      const response = await quota(member);
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), windows);
      assert.deepEqual(contexts.at(-1), { key: { protocol: 'openai', endpoint, apiKey: secret }, options });
    }
    const entry = t.host.runtime.get('entry');
    const topic = t.topics.create({ title: 'Quota check' });
    assert.deepEqual(await entry.invoke('members.adapter_quota', { name: 'fake-quota', member: '@ann' }, { member: ann, topicId: topic.id }), windows);

    const adapters = await (await fetch(`${url}/api/adapters`)).json() as { name: string; icon?: string; capabilities: { quota: boolean } }[];
    assert.equal(adapters.find((adapter) => adapter.name === 'fake-quota')?.capabilities.quota, true);
    assert.equal(adapters.find((adapter) => adapter.name === 'fake-quota')?.icon, '/clients/quota-fixture.svg', 'an ACP client icon reaches the adapter listing');

    const echo = t.members.save({ name: 'Echo', adapter: 'echo' });
    const missing = t.members.save({ name: 'Missing key', adapter: 'fake-quota', key: 'key_missing' });
    const callsBefore = contexts.length;
    assert.equal((await quota('mem_missing')).status, 404);
    assert.equal((await quota('owner')).status, 404);
    assert.equal((await quota(echo.id)).status, 400);
    assert.equal((await quota(missing.id)).status, 404);
    assert.equal((await fetch(`${url}/api/adapters/echo/quota?member=${echo.id}`)).status, 404);
    assert.equal(contexts.length, callsBefore, 'invalid selections never query an account');

    const failing = t.members.save({ name: 'Failing quota', adapter: 'fake-quota', key, options: { model: 'fail' } });
    const response = await quota(failing.id);
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { error: 'provider rejected [已隐藏]' });
  } finally {
    await t.close();
  }
});

test('Codex probes the selected command once while it is in flight, returns the longest window first, and skips API-key accounts', async () => {
  const t = await testHost();
  const path = process.env.PATH;
  try {
    const { url } = t.host;
    const script = join(t.home, 'fake codex quota.mjs');
    const trace = join(t.home, 'quota launches');
    writeFileSync(script, String.raw`
import assert from 'node:assert/strict';
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const [trace, argument, ...options] = process.argv.slice(2);
const account = argument === 'profile' ? process.env.CODEX_HOME : argument;
if (argument === 'profile') assert.ok(!options.some((option) => option.startsWith('cli_auth_credentials_store=')));
appendFileSync(trace, account + '\n');
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (method === 'initialized') continue;
  if (method === 'initialize') {
    const reply = account === 'fail'
      ? { error: { code: -32000, message: 'client login token: fixture-oauth-secret' } }
      : { result: {} };
    console.log(JSON.stringify({ id, ...reply }));
    continue;
  }
  assert.equal(method, 'account/rateLimits/read');
  assert.deepEqual(params, {});
  const primary = { windowDurationMins: 300, usedPercent: account === 'other' || account === '/other-codex-home' ? 25 : 0, resetsAt: 1795506021 };
  const secondary = { windowDurationMins: 10080, usedPercent: 95, resetsAt: null };
  console.log(JSON.stringify({ id, result: { rateLimits: { primary, secondary } } }));
}
`);
    // Keep the real CLI out of the test even if a regression ignores the member command.
    process.env.PATH = process.platform === 'win32' ? join(process.env.SystemRoot!, 'System32') : t.home;
    const command = (account: string) => `"${process.execPath}" "${script}" "${trace}" ${account}`;
    const member = (name: string, command: string, key?: string, options: Record<string, unknown> = {}) =>
      t.members.save({ name, adapter: 'codex', options: { command, ...options }, key });
    const entry = t.host.runtime.get('entry');
    const quota = (id: string) => entry.invoke('members.adapter_quota', { name: 'codex', member: id });
    const key = await saveKey(url, 'openai-responses');
    const keyed = member('API key', command('keyed'), key);
    assert.deepEqual(await quota(keyed.id), []);
    assert.equal(existsSync(trace), false, 'no account process is started for an API key');

    const one = member('First', command('one'));
    const two = member('Second', command(' "one"'));
    const other = member('Other account', command('other'));
    const displayOnly = member('Display-only options', command(' "one"'), undefined, { model: 'display-only', approvalPolicy: 'on-request' });
    const [first, second, different] = await Promise.all([quota(one.id), quota(two.id), quota(other.id)]);
    const weekly = { label: '7 天窗口', usedPercent: 95 };
    const fiveHours = { label: '5 小时窗口', usedPercent: 0, resetsAt: 1795506021000 };
    const windows = [weekly, fiveHours];
    assert.deepEqual(first, windows);
    assert.deepEqual(second, first);
    assert.deepEqual(different, [weekly, { ...fiveHours, usedPercent: 25 }]);
    const launches = () => readFileSync(trace, 'utf8').trim().split('\n');
    assert.deepEqual(launches().sort(), ['one', 'other']);

    const route = `${url}/api/adapters/codex/quota?member=`;
    assert.deepEqual(await (await fetch(route + one.id)).json(), windows);
    assert.equal(launches().filter((account) => account === 'one').length, 1, 'a later request hits the read cache');
    assert.deepEqual(await quota(displayOnly.id), windows);
    assert.equal(launches().filter((account) => account === 'one').length, 1, 'display-only Codex options do not fragment the probe identity');
    assert.deepEqual(await (await fetch(`${route + one.id}&fresh=true`)).json(), windows);
    assert.equal(launches().filter((account) => account === 'one').length, 2, 'a forced request probes again');

    const failing = member('Failed login', command('fail'));
    const response = await fetch(route + failing.id);
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { error: 'Codex 暂时无法读取账号额度' });

    const withProfile = (label: string, CODEX_HOME: string) => t.members.save({
      name: label, adapter: 'codex', options: { command: command('profile') }, env: { CODEX_HOME },
    });
    const work = withProfile('Work', '/work-codex-home');
    const personal = withProfile('Personal', '/other-codex-home');
    assert.deepEqual(await Promise.all([quota(work.id), quota(personal.id)]), [windows, different]);
    assert.deepEqual(launches().slice(-2).sort(), ['/other-codex-home', '/work-codex-home']);
  } finally {
    if (path === undefined) delete process.env.PATH;
    else process.env.PATH = path;
    await t.close();
  }
});
