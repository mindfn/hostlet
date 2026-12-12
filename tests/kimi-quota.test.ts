import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { inspect } from 'node:util';
import type { ApiKey } from '../src/core/types.ts';
import { kimiQuota, kimiQuotaOptionsKey, kimiSpentUntil } from '../src/plugins/adapter-kimi/quota.ts';
import { testHost, until } from './helpers.ts';

const fixtureToken = 'fixture-kimi-web-token';
const usagePath = '/api/v1/oauth/usage?provider=managed%3Akimi-code';
const oauthWindows = [
  { label: '月度总额度', usedPercent: 100 },
  { label: '月度代码额度', usedPercent: 0 },
  { label: '7 天窗口', usedPercent: 95, resetsAt: Date.parse('2026-11-27T14:40:20Z') },
  { label: '5 小时窗口', usedPercent: 25, resetsAt: Date.parse('2026-11-24T07:40:21Z') },
  { label: 'futureWindow', resetsAt: Date.parse('2026-12-01T00:00:00Z') },
];

function fakeKimi(t: TestContext, mode = 'normal') {
  const root = mkdtempSync(join(tmpdir(), 'hostlet-kimi-quota-'));
  const trace = join(root, 'trace');
  const executable = fileURLToPath(new URL('./fake-kimi-quota.ts', import.meta.url));
  writeFileSync(trace, '');
  const env = { HOSTLET_TEST_KIMI_MODE: mode, HOSTLET_TEST_KIMI_TRACE: trace };
  const before = Object.fromEntries(Object.keys(env).map((name) => [name, process.env[name]]));
  Object.assign(process.env, env);
  t.after(() => {
    for (const [name, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });

  function command(name: string) {
    const windows = process.platform === 'win32';
    const alias = join(root, windows ? `${name}.cmd` : name);
    if (windows) writeFileSync(alias, `@echo off\r\n"${process.execPath}" "${executable}" %*\r\n`);
    else symlinkSync(executable, alias);
    return `"${alias}"`;
  }
  const events = () => readFileSync(trace, 'utf8').trim().split('\n').filter(Boolean).map((line) => {
    const at = line.indexOf(' ');
    return { pid: Number(line.slice(0, at)), event: line.slice(at + 1) };
  });
  const stopped = (count: number) => {
    const started = events().filter(({ event }) => event === 'start');
    assert.equal(started.length, count);
    for (const { pid } of started) assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  };
  const executableCommand = command('fake kimi');
  return {
    command: `${executableCommand} acp`,
    executableCommand,
    commandFor: (account: string) => `${executableCommand} "${account}" acp`,
    otherCommand: () => `${command('other fake kimi')} acp`,
    wrapperCommand() {
      const wrapper = join(root, 'wrapper');
      writeFileSync(wrapper, [
        '#!/bin/sh',
        'trap \'printf "%s wrapper-exit\\n" "$$" >> "$HOSTLET_TEST_KIMI_TRACE"; exit 0\' TERM',
        '"$@" &',
        'wait',
      ].join('\n'), { mode: 0o755 });
      return `"${wrapper}" ${executableCommand} acp`;
    },
    events,
    stopped,
  };
}

function redacted(message: RegExp, secret: string) {
  return (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.match(error.message, message);
    assert.ok(!inspect(error).includes(secret));
    return true;
  };
}

test('Kimi quota option identity canonicalizes only the optional trailing acp and the selected model', () => {
  assert.deepEqual(kimiQuotaOptionsKey({ command: 'kimi' }), kimiQuotaOptionsKey({ command: 'kimi acp' }));
  assert.notDeepEqual(kimiQuotaOptionsKey({ command: 'kimi other' }), kimiQuotaOptionsKey({ command: 'kimi other acp' }));
  assert.notDeepEqual(kimiQuotaOptionsKey({ command: 'kimi', model: ' one ' }), kimiQuotaOptionsKey({ command: 'kimi', model: 'two' }));
  assert.deepEqual(kimiQuotaOptionsKey({ command: 'kimi', model: ' one ' }), kimiQuotaOptionsKey({ command: 'kimi acp', model: 'one' }));
});

test('Kimi quota reads the advertised port and separates command and model contexts', async (t) => {
  const fake = fakeKimi(t);
  const options = { command: fake.command };
  assert.deepEqual(await kimiQuota({ options }), oauthWindows);
  assert.deepEqual(await kimiQuota({ options: { ...options, model: ' local-model ' } }), []);
  assert.deepEqual(await kimiQuota({ options: { command: fake.otherCommand(), model: ' oauth-model ' } }), oauthWindows);
  assert.equal(fake.events().filter(({ event }) => event === usagePath).length, 2);
  fake.stopped(3);

  assert.deepEqual(await kimiQuota({ options }), oauthWindows);
  fake.stopped(4);
});

test('Kimi quota orders monthly, weekly and five-hour windows longest first', async (t) => {
  const fake = fakeKimi(t, 'longest-first');
  assert.deepEqual(await kimiQuota({ options: { command: fake.command } }), [
    { label: '月度总额度', usedPercent: 40 },
    { label: '7 天窗口', usedPercent: 30 },
    { label: '5 小时窗口', usedPercent: 20 },
  ]);
  fake.stopped(1);
});

for (const mode of ['custom-default', 'logged-out', 'other-managed']) {
  test(`Kimi quota skips OAuth usage when the client is ${mode}`, async (t) => {
    const fake = fakeKimi(t, mode);
    assert.deepEqual(await kimiQuota({ options: { command: fake.command } }), []);
    const requests = fake.events().map(({ event }) => event).filter((event) => event.startsWith('/'));
    assert.deepEqual(requests.sort(), ['/api/v1/auth', '/api/v1/config']);
    fake.stopped(1);
  });
}

test('Kimi quota preserves account selectors before acp and keeps the wrapper accounts apart', async (t) => {
  const fake = fakeKimi(t);
  const one = fake.commandFor('account one');
  const two = fake.commandFor('account two');
  const [first, second] = await Promise.all([
    kimiQuota({ options: { command: one } }),
    kimiQuota({ options: { command: two } }),
  ]);
  assert.equal(first.find((window) => window.label === '5 小时窗口')?.usedPercent, 11);
  assert.equal(second.find((window) => window.label === '5 小时窗口')?.usedPercent, 22);
  assert.deepEqual(await kimiQuota({ options: { command: `${one} --unrecognized` } }), []);
  fake.stopped(2);
});

test('Kimi quota redacts the Web bearer on upstream errors and retries a failed query', async (t) => {
  const fake = fakeKimi(t, 'upstream-error');
  const context = { options: { command: fake.command } };
  const first = kimiQuota(context);
  await assert.rejects(first, redacted(/Kimi 账号额度查询失败/, fixtureToken));
  fake.stopped(1);
  await assert.rejects(kimiQuota(context), redacted(/Kimi 账号额度查询失败/, fixtureToken));
  fake.stopped(2);
});

test('Kimi quota reports an early process exit without using stderr', async (t) => {
  const fake = fakeKimi(t, 'exit');
  await assert.rejects(kimiQuota({ options: { command: fake.command } }), redacted(/Kimi Web 服务意外退出/, fixtureToken));
  fake.stopped(1);
});

for (const [mode, event, error] of [
  ['no-banner', 'listening', /服务启动超时/],
  ['stall-usage', usagePath, /额度查询超时/],
] as const) {
  test(`Kimi quota waits for the process to exit when it times out in ${mode}`, async (t) => {
    const fake = fakeKimi(t, mode);
    const deadline = new AbortController();
    t.after(() => deadline.abort());
    t.mock.method(AbortSignal, 'timeout', () => deadline.signal);
    const rejected = assert.rejects(kimiQuota({ options: { command: fake.command } }), error);
    await until(() => fake.events().some((entry) => entry.event === event), event);
    deadline.abort();
    await rejected;
    fake.stopped(1);
  });
}

for (const mode of ['wrapped', 'wrapped-stall-usage']) {
  test(`Kimi quota waits for the Web process when its wrapper exits first in ${mode}`, { skip: process.platform === 'win32' }, async (t) => {
    const fake = fakeKimi(t, mode);
    const stop = new AbortController();
    let closed = false;
    try {
      if (mode === 'wrapped-stall-usage') t.mock.method(AbortSignal, 'timeout', () => stop.signal);
      const result = kimiQuota({ options: { command: fake.wrapperCommand() } });
      if (mode === 'wrapped-stall-usage') {
        const rejected = assert.rejects(result, /额度查询超时/);
        await until(() => fake.events().some(({ event }) => event === usagePath), 'the wrapped server to see the usage request');
        stop.abort();
        await rejected;
      } else {
        assert.deepEqual(await result, oauthWindows);
      }
      const events = fake.events();
      assert.ok(events.some(({ event }) => event === 'wrapper-exit'));
      const port = events.find(({ event }) => event.startsWith('port '))?.event.slice(5);
      assert.ok(port);
      const probe = connect(Number(port), '127.0.0.1');
      try {
        await assert.rejects(once(probe, 'connect'), { code: 'ECONNREFUSED' });
        closed = true;
      } finally {
        probe.destroy();
      }
    } finally {
      stop.abort();
      // Reap the fixture even if the adapter regresses and leaves it running.
      const server = fake.events().find(({ event }) => event === 'start');
      if (!closed && server) {
        try {
          process.kill(server.pid, 'SIGKILL');
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
        }
      }
    }
  });
}

test('Kimi quota skips unverified API Key endpoints without reaching the network or OAuth', async (t) => {
  const fake = fakeKimi(t);
  const fetch = t.mock.method(globalThis, 'fetch', async () => {
    assert.fail('must not send the member key');
  });
  for (const key of [
    { protocol: 'openai', endpoint: 'https://api.moonshot.cn/v1' },
    { protocol: 'openai', endpoint: 'https://api.moonshot.ai/v1' },
    { protocol: 'openai', endpoint: 'https://api.openai.com/v1' },
    { protocol: 'anthropic', endpoint: 'https://api.anthropic.com' },
    { protocol: 'openai' },
    { protocol: 'openai', endpoint: 'http://api.kimi.com/coding' },
    { protocol: 'openai', endpoint: 'https://api.kimi.com:8080/coding' },
    { protocol: 'openai', endpoint: 'https://api.kimi.com.example.invalid/coding/v1' },
    { protocol: 'openai', endpoint: 'https://api.kimi.com@other.example.invalid/coding/v1' },
    { protocol: 'openai', endpoint: 'https://api.kimi.ai/v1' },
  ] as const) {
    assert.deepEqual(await kimiQuota({ key: { ...key, apiKey: 'fixture-key' }, options: { command: fake.command } }), []);
  }
  assert.equal(fetch.mock.callCount(), 0);
  fake.stopped(0);
});

test('Kimi quota uses only the member Key and normalizes Kimi Code quota windows longest first', async (t) => {
  const fake = fakeKimi(t);
  const options = { command: fake.command };
  const calls: { url: string; bearer: string | null }[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    assert.equal(init?.method ?? 'GET', 'GET');
    assert.equal(init?.redirect, 'error');
    const bearer = new Headers(init?.headers).get('authorization');
    calls.push({ url, bearer });
    return Response.json({ usages: {
      limit_5h: { used_ratio: bearer === 'Bearer fixture-primary' ? '0.239' : 0.75, reset_time: '2026-11-24T07:40:21Z' },
      limit_7d: { used_ratio: 0 },
      limit_month_total: { reset_time: '2026-12-01T00:00:00Z' },
      limit_month_code: { used_ratio: '', reset_time: 'invalid' },
    } });
  });
  const key: ApiKey = { protocol: 'anthropic', endpoint: 'https://api.kimi.com/coding/', apiKey: 'fixture-primary' };
  const first = kimiQuota({ key, options });
  const second = kimiQuota({ key: { ...key, apiKey: 'fixture-secondary' }, options });
  const global = kimiQuota({ key: { ...key, endpoint: 'https://api.kimi.ai/coding/v1/' }, options });
  const [a, b, c] = await Promise.all([first, second, global]);
  assert.deepEqual(a, [
    { label: '月度总额度', resetsAt: Date.parse('2026-12-01T00:00:00Z') },
    { label: '月度代码额度' },
    { label: '7 天窗口', usedPercent: 0 },
    { label: '5 小时窗口', usedPercent: 24, resetsAt: Date.parse('2026-11-24T07:40:21Z') },
  ]);
  assert.equal(b.find((window) => window.label === '5 小时窗口')?.usedPercent, 75);
  assert.deepEqual(c, a);
  assert.deepEqual(calls, [
    { url: 'https://api.kimi.com/coding/v1/usages', bearer: 'Bearer fixture-primary' },
    { url: 'https://api.kimi.com/coding/v1/usages', bearer: 'Bearer fixture-secondary' },
    { url: 'https://api.kimi.ai/coding/v1/usages', bearer: 'Bearer fixture-primary' },
  ]);
  fake.stopped(0);
});

test('Kimi spent-until reads the unrounded ratio: a window shown as 100% is not spent until it is', async (t) => {
  const fake = fakeKimi(t);
  const now = Date.parse('2026-12-12T08:00:00Z');
  const fiveHours = '2026-12-12T10:00:00Z';
  const week = '2026-12-14T08:00:00Z';
  let usages: Record<string, unknown> = {};
  t.mock.method(globalThis, 'fetch', async () => Response.json({ usages }));
  const ctx = { key: { protocol: 'openai', endpoint: 'https://api.kimi.com/coding/v1', apiKey: 'fixture-primary' } as ApiKey, options: { command: fake.command } };
  const cases: [Record<string, unknown>, number | undefined][] = [
    [{ limit_5h: { used_ratio: 1, reset_time: fiveHours }, limit_7d: { used_ratio: 0.63, reset_time: week } }, Date.parse(fiveHours)],
    [{ limit_5h: { used_ratio: 1, reset_time: fiveHours }, limit_7d: { used_ratio: '0.996', reset_time: week } }, Date.parse(fiveHours)],
    [{ limit_5h: { used_ratio: 1, reset_time: fiveHours }, limit_7d: { used_ratio: 1, reset_time: week } }, Date.parse(week)],
    [{ limit_5h: { used_ratio: 0.996, reset_time: fiveHours }, limit_7d: { used_ratio: 0.63, reset_time: week } }, undefined],
    [{ limit_5h: { used_ratio: 1, reset_time: '2026-12-12T07:00:00Z' }, limit_month_total: { used_ratio: 1 } }, undefined],
  ];
  for (const [given, expected] of cases) {
    usages = given;
    assert.equal(await kimiSpentUntil(ctx, now), expected, JSON.stringify(given));
  }
  // Shown rounded as agreed.
  usages = cases[1]![0];
  assert.equal((await kimiQuota(ctx)).find((window) => window.label === '7 天窗口')?.usedPercent, 100);
  fake.stopped(0);
});

test('Kimi quota hides the member Key on an upstream HTTP or transport error', async (t) => {
  const fake = fakeKimi(t);
  const apiKey = 'fixture-private-key';
  const context = {
    key: { protocol: 'openai', endpoint: 'https://api.kimi.com/coding/v1', apiKey } as const,
    options: { command: fake.command },
  };
  const statuses = [401, 404];
  t.mock.method(globalThis, 'fetch', async () => {
    const status = statuses.shift();
    if (!status) throw new Error(`Transport failed with Bearer ${apiKey}`);
    return new Response(`Upstream returned Bearer ${apiKey}`, { status });
  });
  for (const match of [/HTTP 401/, /HTTP 404/, /额度查询请求失败/]) {
    await assert.rejects(kimiQuota(context), redacted(match, apiKey));
  }
  fake.stopped(0);
});

test('the host lists the Kimi quota capability and uses the queried member options and credentials', async (t) => {
  const fake = fakeKimi(t);
  const runtime = await testHost();
  t.after(() => runtime.close());
  for (const { adapter } of runtime.instances.adapters()) {
    if (adapter.detect) {
      t.mock.method(adapter as { detect: typeof adapter.detect }, 'detect', async () => ({ installed: true }));
    }
  }
  const { url } = runtime.host;
  const list = await fetch(`${url}/api/adapters`);
  assert.equal(list.status, 200);
  const adapters = await list.json() as { name: string; capabilities: { quota: boolean } }[];
  assert.equal(adapters.find(({ name }) => name === 'kimi')?.capabilities.quota, true);

  const keyResponse = await fetch(`${url}/api/keys`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Other provider', protocol: 'openai', endpoint: 'https://api.moonshot.cn/v1', apiKey: 'fixture-member-key' }),
  });
  assert.equal(keyResponse.status, 200);
  const { id: key } = await keyResponse.json() as { id: string };
  const options = { command: fake.command };
  const oauth = runtime.members.save({ name: 'OAuth', handle: 'oauth', adapter: 'kimi', options });
  const oauthAlias = runtime.members.save({ name: 'OAuth alias', handle: 'oauth-alias', adapter: 'kimi', options: { command: fake.executableCommand } });
  const local = runtime.members.save({ name: 'Local', handle: 'local', adapter: 'kimi', options: { ...options, model: 'local-model' } });
  runtime.members.save({ name: 'Keyed', handle: 'keyed', adapter: 'kimi', options, key });
  const windows = async (handle: string) => {
    const response = await fetch(`${url}/api/adapters/kimi/quota?member=@${handle}`);
    assert.equal(response.status, 200);
    return response.json();
  };
  assert.deepEqual(await windows('oauth'), oauthWindows);
  assert.deepEqual(await windows('local'), []);
  assert.deepEqual(await windows('keyed'), []);
  fake.stopped(2);

  const entry = runtime.host.runtime.get('entry');
  const starts = () => fake.events().filter(({ event }) => event === 'start').length;
  let before = starts();
  assert.deepEqual(await Promise.all([
    entry.invoke('members.adapter_quota', { name: 'kimi', member: oauth.id, fresh: true }),
    entry.invoke('members.adapter_quota', { name: 'kimi', member: oauthAlias.id, fresh: true }),
  ]), [oauthWindows, oauthWindows]);
  assert.equal(starts(), before + 1, 'canonical kimi and kimi acp commands join one entry-level refresh');

  before = starts();
  assert.deepEqual(await Promise.all([
    entry.invoke('members.adapter_quota', { name: 'kimi', member: oauth.id, fresh: true }),
    entry.invoke('members.adapter_quota', { name: 'kimi', member: local.id, fresh: true }),
  ]), [oauthWindows, []]);
  assert.equal(starts(), before + 2, 'different Kimi models still probe separately');
  fake.stopped(5);

  // Members selecting distinct KIMI_CODE_HOME values via member.env are grouped into separate local quota accounts.
  const homeA = runtime.members.save({ name: 'HomeA', handle: 'home-a', adapter: 'kimi', options, env: { KIMI_CODE_HOME: '/tmp/kimi-home-a' } });
  const homeB = runtime.members.save({ name: 'HomeB', handle: 'home-b', adapter: 'kimi', options, env: { KIMI_CODE_HOME: '/tmp/kimi-home-b' } });
  const oauthMember = runtime.members.list().find((member) => member.handle === 'oauth')!;
  const locals = await (await fetch(`${url}/api/keys/accounts/local`)).json() as { adapter: string; key: string; members: string[] }[];
  const kimiLocals = locals.filter((item) => item.adapter === 'kimi');
  const keyOf = (memberId: string) => kimiLocals.find((item) => item.members.includes(memberId))?.key;
  assert.ok(keyOf(homeA.id));
  assert.ok(keyOf(homeB.id));
  assert.notEqual(keyOf(homeA.id), keyOf(homeB.id));
  assert.notEqual(keyOf(homeA.id), keyOf(oauthMember.id));
});
