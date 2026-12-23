import assert from 'node:assert/strict';
import { statSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { commandLine } from '@hostlet/adapter-kit';
import type { Plugin, QuotaContext } from 'hostlet/sdk';
import { echoAdapter } from './fixtures/echo-adapter.ts';
import { testHost } from './helpers.ts';

interface QuotaState {
  calls: (QuotaContext | undefined)[];
}

function quotaFixture(state: QuotaState): Plugin {
  return {
    name: 'adapter-quota-fixture',
    start(ctx) {
      ctx.implement('adapter', { name: 'quota-fixture', adapter: {
        ...echoAdapter,
        title: 'Quota Fixture',
        command: 'quota-fixture',
        quotaAccountEnv: ['PROFILE'],
        quotaOptionsKey: (options) => ({
          command: commandLine(options.command, 'quota-fixture'),
        }),
        account: {
          env: (dir) => ({ PROFILE: dir }),
          methods: [
            { id: 'login', name: 'Login', login: [process.execPath, '-e', ''] },
            { id: 'token', name: 'Token', token: { label: 'Token', env: (dir, token) => ({ PROFILE: dir, PROFILE_TOKEN: token }) } },
          ],
        },
        async quota(context) {
          state.calls.push(context);
          if (context?.key) return [{ label: 'API 窗口', usedPercent: 25, resetsAt: Date.now() + 3_600_000 }];
          if (context?.env?.PROFILE_TOKEN) return [{ label: '账号窗口', usedPercent: 40, resetsAt: Date.now() + 3_600_000 }];
          if (context?.memberEnv?.PROFILE) {
            return [{ label: '本机窗口', usedPercent: context.memberEnv.PROFILE.endsWith('work') ? 30 : 60 }];
          }
          return [{ label: '本机窗口', usedPercent: 10, resetsAt: Date.now() + 3_600_000 }];
        },
      } });
    },
  };
}

async function addKey(url: string) {
  const response = await fetch(`${url}/api/keys`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Quota provider', protocol: 'openai', apiKey: 'fixture-secret' }),
  });
  assert.equal(response.status, 200);
  return (await response.json() as { id: string }).id;
}

test('local account rows keep resolved login identities without exposing the environment', async (t) => {
  const state: QuotaState = { calls: [] };
  let h = await testHost(undefined, [quotaFixture(state)]);
  t.after(() => h.close());
  process.env.HOSTLET_TEST_QUOTA_WORK = '/private/profiles/work';
  t.after(() => { delete process.env.HOSTLET_TEST_QUOTA_WORK; });
  const save = (name: string, env: Record<string, string>, enabled = true) =>
    h.members.save({ name, adapter: 'quota-fixture', options: { command: ' quota-fixture ' }, env, enabled });
  const local = save('Local', { LOG_LEVEL: 'verbose' });
  const alias = save('Alias', { PROFILE: '/private/profiles/work', LOG_LEVEL: 'quiet' }, false);
  const work = save('Work', { PROFILE: '${HOSTLET_TEST_QUOTA_WORK}' });
  const personal = save('Personal', { PROFILE: '/private/profiles/personal' });
  const bad = save('Invalid', { PROFILE: '${HOSTLET_TEST_QUOTA_MISSING}' });
  const list = async (url: string) => {
    const response = await fetch(url + '/api/keys/accounts/local');
    assert.equal(response.status, 200);
    const body = await response.text();
    assert.doesNotMatch(body, /\/private\/profiles|HOSTLET_TEST_QUOTA|LOG_LEVEL/);
    return (JSON.parse(body) as { adapter: string; key: string; rep: string; members: string[] }[]).filter((row) => row.adapter === 'quota-fixture');
  };
  const rows = await list(h.host.url);
  assert.deepEqual(rows.map(({ members, rep }) => [members, rep]), [
    [[local.id], local.id], [[alias.id, work.id], work.id], [[personal.id], personal.id], [[bad.id], bad.id],
  ]);
  assert.equal(rows[0]!.key, 'quota-fixture');
  assert.equal(new Set(rows.map(({ key }) => key)).size, 4);
  const keyFile = join(h.home, 'secrets', 'quota-account-ids.key');
  if (process.platform !== 'win32') assert.equal(statSync(keyFile).mode & 0o777, 0o600);
  await h.close(true);
  h = await testHost(h.home, [quotaFixture(state)]);
  assert.deepEqual(await list(h.host.url), rows);
});

test('local default rows follow loaded clients, not members', async (t) => {
  const h = await testHost(undefined, [quotaFixture({ calls: [] })]);
  t.after(() => h.close());
  const list = async () => {
    const response = await fetch(h.host.url + '/api/keys/accounts/local');
    assert.equal(response.status, 200);
    return await response.json() as { adapter: string; key: string; rep: string | null; members: string[] }[];
  };
  const fixtureRows = async () => (await list()).filter((row) => row.adapter === 'quota-fixture');
  assert.deepEqual((await fixtureRows()).map(({ key, rep, members }) => [key, rep, members]), [['quota-fixture', null, []]],
    'a loaded client has its local default row before any member uses it');
  const stopped = h.members.save({ name: 'Stopped', adapter: 'quota-fixture', options: {}, env: { PROFILE: '/stopped' }, enabled: false });
  h.members.save({ name: 'Orphan', adapter: 'not-loaded', options: { command: 'not-loaded' }, env: {} });
  assert.deepEqual((await fixtureRows()).map(({ key }) => key), ['quota-fixture'], 'a stopped member\'s own login does not add a row');
  assert.equal((await list()).some((row) => row.adapter === 'not-loaded'), false, 'a client whose plugin is off shows no row');
  const running = h.members.save({ name: 'Running', adapter: 'quota-fixture', options: {}, env: { PROFILE: '/stopped' } });
  assert.deepEqual((await fixtureRows()).map(({ rep, members }) => [rep, members]), [[null, []], [running.id, [stopped.id, running.id]]],
    'an enabled member\'s own login adds its row, and members sharing it are listed');
});

test('subscription tiers remain owner-managed account notes', async (t) => {
  const h = await testHost(undefined, [quotaFixture({ calls: [] })]);
  t.after(() => h.close());
  const entry = h.host.runtime.get('entry');
  const topic = h.topics.create({ title: 'Account tier' });
  const member = h.members.save({ name: 'Local', adapter: 'quota-fixture' });
  const caller = { member, topicId: topic.id };
  const account = await entry.invoke('keys.account_add', {
    adapter: 'quota-fixture', name: 'Managed', method: 'token', token: 'fixture-token',
  }) as { id: string };
  const args = { key: account.id, tier: 'Pro 5x' };
  await assert.rejects(entry.invoke('keys.tier_set', args, caller), /不给成员|控制台/);
  assert.deepEqual(await entry.invoke('keys.tier_set', args), args);
  assert.deepEqual(await entry.invoke('keys.tiers', {}, caller), [{ key: account.id, tier: args.tier }]);
  await entry.invoke('keys.remove', { id: account.id });
  assert.deepEqual(await entry.invoke('keys.tiers', {}, caller), []);
});

test('adapter quota cache shares stable account identities and invalidates on member and credential changes', async (t) => {
  const state: QuotaState = { calls: [] };
  const h = await testHost(undefined, [quotaFixture(state)]);
  t.after(() => h.close());
  process.env.HOSTLET_TEST_QUOTA_BASE_PROFILE = '/base';
  t.after(() => { delete process.env.HOSTLET_TEST_QUOTA_BASE_PROFILE; });
  const entry = h.host.runtime.get('entry');
  const quota = (args: Record<string, unknown>) => entry.invoke('keys.quota', args);
  const httpQuota = async (member: string) => {
    const response = await fetch(`${h.host.url}/api/adapters/quota-fixture/quota?member=${encodeURIComponent(member)}`);
    assert.equal(response.status, 200);
    return response.json();
  };
  const calls = () => state.calls.length;

  const keyA = await addKey(h.host.url);
  const keyB = await addKey(h.host.url);
  const keyRemove = await addKey(h.host.url);
  const keyedA = h.members.save({ name: 'Keyed A', adapter: 'quota-fixture', key: keyA, options: { command: 'quota-fixture', display: 'a' } });
  const keyedB = h.members.save({ name: 'Keyed B', adapter: 'quota-fixture', key: keyA, options: { command: ' "quota-fixture" ', display: 'b' } });
  const keyedEnv = h.members.save({ name: 'Keyed env', adapter: 'quota-fixture', key: keyA, env: { EXTRA_SELECTOR: 'different' } });
  const localBase = h.members.save({ name: 'Local base', adapter: 'quota-fixture' });
  const localRepeat = h.members.save({ name: 'Local repeat', adapter: 'quota-fixture', env: { HOSTLET_TEST_QUOTA_BASE_PROFILE: '/base' } });
  const localSame = h.members.save({ name: 'Local same', adapter: 'quota-fixture', env: { PROFILE: '/same' } });
  const localSameAlias = h.members.save({ name: 'Local same alias', adapter: 'quota-fixture', options: { command: ' "quota-fixture" ', display: 'ignored' }, env: { PROFILE: '/same' } });
  const localOther = h.members.save({ name: 'Local other', adapter: 'quota-fixture', env: { PROFILE: '/other' } });
  const localCommand = h.members.save({ name: 'Local command', adapter: 'quota-fixture', options: { command: 'quota-fixture other' }, env: { PROFILE: '/same' } });

  let at = calls();
  await httpQuota(keyedA.id);
  assert.equal(calls(), at + 1);
  await quota({ name: 'quota-fixture', member: keyedB.id });
  await quota({ name: 'quota-fixture', key: keyA });
  assert.equal(calls(), at + 1, 'distinct members and a direct key read share the same managed credential identity');

  await quota({ name: 'quota-fixture', member: keyedEnv.id });
  assert.equal(calls(), at + 2, 'a member environment override selects another cache identity');
  await quota({ name: 'quota-fixture', key: keyB });
  assert.equal(calls(), at + 3, 'another credential is another cache identity');

  at = calls();
  await httpQuota(localBase.id);
  await quota({ name: 'quota-fixture', member: localRepeat.id });
  assert.equal(calls(), at + 1, 'explicitly repeating the process environment does not fragment a local login');

  at = calls();
  await httpQuota(localSame.id);
  await quota({ name: 'quota-fixture', member: localSameAlias.id });
  assert.equal(calls(), at + 1, 'equivalent local command and environment contexts share one identity');
  await quota({ name: 'quota-fixture', member: localOther.id });
  assert.equal(calls(), at + 2, 'a different overriding login environment does not share it');
  await quota({ name: 'quota-fixture', member: localCommand.id });
  assert.equal(calls(), at + 3, 'a different effective command does not share it');

  at = calls();
  h.members.save({ name: 'Unrelated echo', adapter: 'echo' });
  await quota({ name: 'quota-fixture', key: keyA });
  assert.equal(calls(), at, 'saving an unrelated member preserves an unchanged account snapshot');

  at = calls();
  h.members.save({ id: keyedB.id, key: keyB });
  await quota({ name: 'quota-fixture', key: keyA });
  assert.equal(calls(), at, 'rebinding a member preserves the old account for its other users');

  at = calls();
  await quota({ name: 'quota-fixture', member: keyedB.id });
  assert.equal(calls(), at, 'the rebound member now uses the second account’s existing snapshot');
  await entry.invoke('keys.save', { id: keyB, apiKey: 'changed-secret' });
  await quota({ name: 'quota-fixture', key: keyB });
  assert.equal(calls(), at + 1, 'mutating a credential invalidates its cached quota');
  assert.equal(state.calls.at(-1)?.key?.apiKey, 'changed-secret');

  at = calls();
  await quota({ name: 'quota-fixture', key: keyRemove });
  assert.equal(calls(), at + 1);
  await entry.invoke('keys.remove', { id: keyRemove });
  await assert.rejects(quota({ name: 'quota-fixture', key: keyRemove }), /所选密钥或账号不在了/);
  assert.equal(calls(), at + 1, 'removing a credential invalidates instead of serving its deleted identity');

  at = calls();
  const runtime = h.host.runtime;
  const previousSchedule = runtime.get('schedule');
  const reloaded: string[] = [];
  const off = runtime._listen('plugin.changed', (data) => {
    const event = data as { name: string; kind: string };
    if (event.kind === 'reloaded') reloaded.push(event.name);
  });
  t.after(off);

  await entry.invoke('host.plugin_reload', { name: 'tools' });
  assert.equal(runtime.get('schedule'), previousSchedule, 'a tools reload keeps schedule running');
  assert.deepEqual(reloaded, ['tools']);
  assert.equal(reloaded.includes('keys'), false, 'the credential resolver stays loaded');
  const tasks = await entry.invoke('schedule.tasks', {}) as { key?: string }[];
  assert.equal(tasks.some((task) => task.key === 'keys.quota_sample'), false);
  await quota({ name: 'quota-fixture', key: keyA });
  assert.equal(calls(), at, 'reloading unrelated plugins preserves the credential snapshot');

  // The snapshots live with the keys plugin: reloading it starts every account cold, and disabling it takes the queries along.
  await entry.invoke('host.plugin_reload', { name: 'keys' });
  await quota({ name: 'quota-fixture', member: localBase.id });
  assert.equal(calls(), at + 1, 'reloading the keys plugin retires native login snapshots too');
  await quota({ name: 'quota-fixture', key: keyA });
  assert.equal(calls(), at + 2, 'reloading the keys plugin retires credential snapshots');

  await entry.invoke('host.plugin_switch', { name: 'keys', action: 'disable' });
  await assert.rejects(entry.invoke('keys.quota_state', { name: 'quota-fixture', key: keyA }), 'quota queries go with the keys plugin');
});
