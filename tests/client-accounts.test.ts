import assert from 'node:assert/strict';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import type { ConfigField } from '../src/core/config-schema.ts';
import type { Member, QuotaWindow } from '../src/core/types.ts';
import { openLoginLink } from '../src/plugins/keys/login-link.ts';
import { assertPrivateDirectory, assertPrivateFile, directoryPermissions, setCustomDirectoryAccess } from './file-permissions.ts';
import { mention, plainFetch, testHost, until } from './helpers.ts';
import { acpHooksAdapterPlugin } from './fixtures/acp-hooks-adapter.ts';

function installFixtureCommand(bin: string, name: string, fixture: string): void {
  if (process.platform === 'win32') {
    // Keep this in the same shape as an npm launcher so the platform can bypass cmd.exe and
    // pass JSON-bearing arguments to the native Node executable without cmd quoting loss.
    copyFileSync(fixture, join(bin, name));
    writeFileSync(join(bin, `${name}.cmd`), `@echo off\r\nnode "%~dp0\\${name}" %*\r\n`);
    return;
  }
  const command = join(bin, name);
  copyFileSync(fixture, command);
  chmodSync(command, 0o755);
}

test('an account login opens one complete authorization URL from plain text or OSC 8 terminal output', async () => {
  const endpoint = 'https://auth.example.test/authorize';
  const login = endpoint + '?challenge=abc%2Bdef&state=north%2Fsouth';
  for (const output of [login + '\r\n', '\x1b]8;;' + login + '\x1b\\Sign in\x1b]8;;\x1b\\']) {
    const opened: string[] = [];
    const observe = openLoginLink(endpoint, async (url) => opened.push(url));
    let transcript = 'Help https://elsewhere.test/authorize?q=1 and https://auth.example.test/help?q=1\r\n';
    transcript += 'https://auth.example.test@elsewhere.test/authorize?q=1 https://name@auth.example.test/authorize?q=1\n';
    const end = output.indexOf(login) + login.length;
    for (const char of output.slice(0, end)) {
      transcript += char;
      await observe(transcript);
    }
    assert.deepEqual(opened, []);
    await observe(transcript + output.slice(end));
    await observe(transcript + output.slice(end) + login + '\n');
    assert.deepEqual(opened, [login]);
  }
});

test('new accounts own their default or selected empty directory until removal', async (t) => {
  const h = await testHost();
  t.after(() => h.close());
  const external = realpathSync(mkdtempSync(join(tmpdir(), 'hostlet-account-folder-')));
  t.after(() => rmSync(external, { recursive: true, force: true }));
  const post = (path: string, body: object) => fetch(h.host.url + path, { method: 'POST',
    headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const create = (profile: object) => post('/api/keys/accounts', { adapter: 'kimi', name: 'Work', ...profile });
  const remove = (id: string) => fetch(h.host.url + '/api/keys/' + id, { method: 'DELETE' });
  const draft = await (await post('/api/keys/accounts/draft', {})).json();
  assert.equal(draft.dir, join(h.home, 'secrets', 'accounts', draft.id));
  assert.equal(existsSync(draft.dir), false);
  const account = await (await create(draft)).json();
  assert.equal(account.dir, draft.dir);
  assert.equal(account.managedDir, true);
  assertPrivateDirectory(account.dir);
  assert.equal((await create(draft)).status, 409);
  assert.equal((await create({ dir: join(account.dir, 'nested') })).status, 409);
  assert.equal(existsSync(join(account.dir, 'nested')), false);
  const renamed = await (await create({ dir: join(h.home, 'secrets', 'accounts', 'Second profile') })).json();
  assert.equal(renamed.managedDir, true);
  const metadata = JSON.parse(readFileSync(join(h.home, 'plugins', 'keys', 'keys.json'), 'utf8'));
  assert.equal(metadata.find((item: { id: string }) => item.id === account.id).dir, join('secrets', 'accounts', account.id));
  assert.equal(metadata.find((item: { id: string }) => item.id === renamed.id).dir, join('secrets', 'accounts', 'Second profile'));
  writeFileSync(join(external, 'existing.txt'), 'pre-existing');
  assert.equal((await create({ dir: external })).status, 409);
  assert.equal(readFileSync(join(external, 'existing.txt'), 'utf8'), 'pre-existing');
  rmSync(join(external, 'existing.txt'));
  const custom = await (await create({ dir: external })).json();
  assert.equal(custom.dir, external);
  assert.equal(custom.managedDir, false);
  assertPrivateDirectory(custom.dir);
  assert.equal((await create({ dir: external })).status, 409);
  assert.equal((await create({ dir: join(h.home, 'secrets', 'accounts') })).status, 409);
  assert.equal((await create({ dir: 'relative' })).status, 400);
  writeFileSync(join(custom.dir, 'history'), 'account data');
  mkdirSync(join(custom.dir, '.kimi-code', 'credentials'), { recursive: true });
  writeFileSync(join(custom.dir, '.kimi-code', 'credentials', 'kimi-code.json'), 'fixture');
  const listed = await (await fetch(h.host.url + '/api/keys')).json();
  assert.equal(listed.find((item: { id: string }) => item.id === custom.id).loggedIn, undefined);
  const customStatus = await (await fetch(h.host.url + '/api/keys/' + custom.id + '/status')).json();
  assert.equal(customStatus.loggedIn, true);
  assert.equal((await remove(custom.id)).status, 200);
  assert.equal(existsSync(external), false);
  assert.equal(existsSync(renamed.dir), true);
  assert.equal((await remove(account.id)).status, 200);
  assert.equal(existsSync(account.dir), false);
});

test('removal refuses overlapping or redirected account directories before touching either profile', async (t) => {
  const h = await testHost();
  t.after(() => h.close());
  const entry = h.host.runtime.get('entry');
  const account = await entry.invoke('keys.account_add', { adapter: 'kimi', name: 'Owner' }) as { id: string; dir: string };
  const remove = () => entry.invoke('keys.remove', { id: account.id });
  const metadata = join(h.home, 'plugins', 'keys', 'keys.json');
  const records = JSON.parse(readFileSync(metadata, 'utf8'));
  const history = join(account.dir, 'history');
  writeFileSync(history, 'own data');
  const alias = join(h.home, 'alias');
  symlinkSync(account.dir, alias, 'junction');
  const otherPaths = [account.dir, join(account.dir, 'child'), join(h.home, 'secrets', 'accounts'), alias];
  const alternateCase = join(h.home, 'secrets', 'accounts', account.id.toUpperCase());
  if (existsSync(alternateCase)) otherPaths.push(alternateCase);
  for (const dir of otherPaths) {
    writeFileSync(metadata, JSON.stringify([...records, {
      id: 'account_other', adapter: 'kimi', adapterTitle: 'Kimi', name: 'Other', method: 'login', methodName: '浏览器登录', dir,
    }]));
    await assert.rejects(remove, /重合、嵌套/);
    assert.equal(readFileSync(history, 'utf8'), 'own data');
  }
  writeFileSync(metadata, JSON.stringify(records));
  const moved = join(h.home, 'moved');
  renameSync(account.dir, moved);
  symlinkSync(moved, account.dir, 'junction');
  await assert.rejects(remove, /路径已改变/);
  assert.equal(readFileSync(join(moved, 'history'), 'utf8'), 'own data');
});

test('account removal decouples from members and still cleans local data when logout fails or the adapter is unloaded', async (t) => {
  const h = await testHost();
  t.after(() => h.close());
  const entry = h.host.runtime.get('entry');
  const control = join(h.home, 'logout-control');
  const trace = join(h.home, 'logout-trace');
  const metadata = join(h.home, 'plugins', 'keys', 'keys.json');
  const program = `
    const fs = require('node:fs');
    const [control, trace, metadata] = process.argv.slice(1);
    if (process.cwd() !== process.env.PROFILE || !JSON.parse(fs.readFileSync(metadata)).some(k => k.name.startsWith('Removal'))) process.exit(2);
    fs.appendFileSync(trace, JSON.stringify([fs.existsSync('history'), process.env.PROFILE_TOKEN === 'fixture']) + '\\n');
    if (fs.existsSync(control) && fs.readFileSync(control, 'utf8') === 'fail') process.exit(3);
  `;
  const echo = h.instances.adapters().find((a) => a.name === 'echo')!.adapter;
  const unregister = h.registerAdapter('removal-test', {
    ...echo, account: {
      env: (dir) => ({ PROFILE: dir }),
      methods: [
        { id: 'login', name: 'Login', login: [process.execPath], logout: [process.execPath, '-e', program, control, trace, metadata] },
        { id: 'token', name: 'Token', token: { label: 'Token', env: (dir, token) => ({ PROFILE: dir, PROFILE_TOKEN: token }) }, logout: [process.execPath, '-e', program, control, trace, metadata] },
      ],
    },
  });
  t.after(() => unregister());
  const secrets = () => JSON.parse(readFileSync(join(h.home, 'secrets', 'keys.json'), 'utf8')) as Record<string, string>;

  // 1. Failing native logout and an existing member reference never block deleting local data or registration.
  const failing = await entry.invoke('keys.account_add', {
    adapter: 'removal-test', name: 'Removal Fail', method: 'token', token: 'fixture',
  }) as { id: string; dir: string };
  writeFileSync(join(failing.dir, 'history'), 'session');
  const bound = h.members.save({ name: 'Bound', adapter: 'removal-test', key: failing.id, enabled: false });
  writeFileSync(control, 'fail');
  const failRes = await entry.invoke('keys.remove', { id: failing.id }) as { warning?: string };
  assert.match(failRes.warning || '', /注销未成功/);
  assert.equal(existsSync(failing.dir), false);
  assert.equal(secrets()[failing.id], undefined);
  assert.equal(h.members.get(bound.id)?.key, failing.id, 'member configuration stays untouched as a dangling reference');
  assert.equal(readFileSync(trace, 'utf8'), '[true,true]\n');

  // 2. Normal signed-in removal runs scoped logout and succeeds with no warning.
  rmSync(control);
  const ok = await entry.invoke('keys.account_add', {
    adapter: 'removal-test', name: 'Removal Ok', method: 'token', token: 'fixture',
  }) as { id: string; dir: string };
  writeFileSync(join(ok.dir, 'history'), 'session');
  const okRes = await entry.invoke('keys.remove', { id: ok.id }) as { warning?: string };
  assert.equal(okRes.warning, undefined);
  assert.equal(existsSync(ok.dir), false);
  assert.equal(secrets()[ok.id], undefined);
  assert.equal(readFileSync(trace, 'utf8').trim().split('\n').length, 2);

  // 3. Confirmed signed-out profile is removed without running logout.
  const empty = await entry.invoke('keys.account_add', { adapter: 'removal-test', name: 'Removal Empty', method: 'login' }) as { id: string; dir: string };
  rmSync(empty.dir, { recursive: true });
  await entry.invoke('keys.remove', { id: empty.id });
  assert.equal(existsSync(empty.dir), false);
  assert.equal(readFileSync(trace, 'utf8').trim().split('\n').length, 2, 'a confirmed signed-out profile is removed without a logout');

  // 4. Unloaded adapter still allows cleaning local directory and registration with a warning.
  const unloaded = await entry.invoke('keys.account_add', {
    adapter: 'removal-test', name: 'Removal Unloaded', method: 'token', token: 'fixture',
  }) as { id: string; dir: string };
  writeFileSync(join(unloaded.dir, 'history'), 'session');
  unregister();
  const unloadedRes = await entry.invoke('keys.remove', { id: unloaded.id }) as { warning?: string };
  assert.match(unloadedRes.warning || '', /未加载/);
  assert.equal(existsSync(unloaded.dir), false);
  assert.equal(secrets()[unloaded.id], undefined);
  assert.equal(JSON.parse(readFileSync(metadata, 'utf8')).length, 0);
});

test('logout falls back to deleting local credential files on failure, and unknown state still allows account removal', async (t) => {
  const h = await testHost();
  t.after(() => h.close());
  const entry = h.host.runtime.get('entry');
  const control = join(h.home, 'login-state');
  const trace = join(h.home, 'logout-unknown-trace');
  const echo = h.instances.adapters().find((a) => a.name === 'echo')!.adapter;
  t.after(h.registerAdapter('flaky-login', {
    ...echo, account: {
      env: (dir) => ({ PROFILE: dir }),
      methods: [{
        id: 'login', name: 'Login', login: [process.execPath],
        logout: [process.execPath, '-e', `require('fs').appendFileSync(${JSON.stringify(trace)}, 'x')`],
        checkLogin() {
          const state = statSync(control, { throwIfNoEntry: false }) ? readFileSync(control, 'utf8').trim() : 'false';
          if (state === 'throw') throw new Error('cannot read the login state');
          return state === 'true';
        },
      }],
    },
  }));
  t.after(h.registerAdapter('file-logout-fail', {
    ...echo, account: {
      env: (dir) => ({ PROFILE: dir }),
      methods: [{
        id: 'login', name: 'Login', login: [process.execPath],
        credentialFile: (dir) => join(dir, 'auth.json'),
        logout: [process.execPath, '-e', 'process.exit(2)'],
      }],
    },
  }));

  // 1. Client with local credentialFile: failing native logout still clears the file on disk and returns a warning.
  const fileAcc = await entry.invoke('keys.account_add', { adapter: 'file-logout-fail', name: 'FileFallback' }) as { id: string; dir: string };
  const credFile = join(fileAcc.dir, 'auth.json');
  writeFileSync(credFile, '{"token":"local"}');
  const logoutFallback = await entry.invoke('keys.account_logout', { id: fileAcc.id }) as { loggedIn: boolean; warning?: string };
  assert.equal(logoutFallback.loggedIn, false);
  assert.match(logoutFallback.warning || '', /注销未成功/);
  assert.equal(existsSync(credFile), false, 'local credential file is removed even when native logout fails');

  // 2. Client without credentialFile and unknown checkLogin: logout reports the error, while remove cleans up with a warning.
  const unknown = await entry.invoke('keys.account_add', { adapter: 'flaky-login', name: 'Unknown' }) as { id: string; dir: string };
  writeFileSync(control, 'throw');
  await assert.rejects(entry.invoke('keys.account_logout', { id: unknown.id }), /无法确认.*删除账号/);
  assert.equal(existsSync(trace), false);
  const removedUnknown = await entry.invoke('keys.remove', { id: unknown.id }) as { warning?: string };
  assert.match(removedUnknown.warning || '', /无法确认/);
  assert.equal(existsSync(unknown.dir), false);
  assert.equal(existsSync(trace), false);

  const signedOut = await entry.invoke('keys.account_add', { adapter: 'flaky-login', name: 'SignedOut' }) as { id: string };
  writeFileSync(control, 'false');
  await entry.invoke('keys.remove', { id: signedOut.id });
  assert.equal(existsSync(trace), false, 'a confirmed signed-out profile needs no logout');

  const signedIn = await entry.invoke('keys.account_add', { adapter: 'flaky-login', name: 'SignedIn' }) as { id: string };
  writeFileSync(control, 'true');
  await entry.invoke('keys.remove', { id: signedIn.id });
  assert.equal(readFileSync(trace, 'utf8'), 'x', 'a signed-in profile logs out before removal');
});

test('an account whose method the client dropped is unavailable, refuses operations, and can still be removed', async (t) => {
  const h = await testHost();
  t.after(() => h.close());
  const entry = h.host.runtime.get('entry');
  const echo = h.instances.adapters().find((a) => a.name === 'echo')!.adapter;
  const two = h.registerAdapter('shrink-method', {
    ...echo, account: {
      env: (dir) => ({ PROFILE: dir }),
      methods: [
        { id: 'login', name: 'Login', login: [process.execPath] },
        { id: 'token', name: 'Token', token: { label: 'Token', env: (dir, token) => ({ PROFILE: dir, PROFILE_TOKEN: token }) } },
      ],
    },
  });
  const account = await entry.invoke('keys.account_add', { adapter: 'shrink-method', name: 'Shrink', method: 'token', token: 'secret' }) as { id: string };
  two();
  h.registerAdapter('shrink-method', { ...echo, account: { env: (dir) => ({ PROFILE: dir }), methods: [{ id: 'login', name: 'Login', login: [process.execPath] }] } });
  const url = h.host.url;
  const list = await (await fetch(url + '/api/keys')).json() as { id: string; loggedIn?: unknown; adapterTitle?: string; methodName?: string }[];
  const listed = list.find((item) => item.id === account.id);
  assert.equal(listed?.loggedIn, undefined, 'the static list never probes or carries login status');
  assert.equal(listed?.adapterTitle, '回声（不调用模型，用来试用和测试）');
  assert.equal(listed?.methodName, 'Token');
  const unavailable = await fetch(`${url}/api/keys/${account.id}/status`);
  assert.equal(unavailable.status, 200);
  assert.match((await unavailable.json()).error, /登录方式已不可用/, 'an unavailable method is only its row\'s error');
  for (const action of ['login', 'logout', 'token']) {
    const body = action === 'token' ? { token: 'x' } : {};
    const res = await fetch(`${url}/api/keys/${account.id}/${action}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    assert.equal(res.status, 409, action + ' is refused for a missing method');
  }
  assert.equal((await fetch(`${url}/api/keys/${account.id}`, { method: 'DELETE' })).status, 200);
});

test('an account without a stored method uses the client\'s only method, and stays blocked when the client offers several', async (t) => {
  const h = await testHost();
  t.after(() => h.close());
  const echo = h.instances.adapters().find((a) => a.name === 'echo')!.adapter;
  h.registerAdapter('single-method', { ...echo, account: {
    env: (dir) => ({ PROFILE: dir }),
    methods: [{ id: 'login', name: 'Login', credentialFile: (dir) => join(dir, 'credential') }],
  } });
  h.registerAdapter('two-methods', { ...echo, account: {
    env: (dir) => ({ PROFILE: dir }),
    methods: [
      { id: 'login', name: 'Login', credentialFile: (dir) => join(dir, 'credential') },
      { id: 'token', name: 'Token', token: { label: 'Token', env: (dir, token) => ({ PROFILE: dir, PROFILE_TOKEN: token }) } },
    ],
  } });
  const single = join(h.home, 'secrets', 'accounts', 'account_single1');
  const two = join(h.home, 'secrets', 'accounts', 'account_two1');
  for (const dir of [single, two]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(single, 'credential'), 'signed in', { mode: 0o600 });
  mkdirSync(join(h.home, 'plugins', 'keys'), { recursive: true });
  writeFileSync(join(h.home, 'plugins', 'keys', 'keys.json'), `${JSON.stringify([
    { id: 'account_single1', name: 'Single', adapter: 'single-method' },
    { id: 'account_two1', name: 'Two', adapter: 'two-methods', adapterTitle: 'Two client', dir: two },
  ], null, 2)}\n`, { mode: 0o600 });

  const records = await fetch(`${h.host.url}/api/keys`);
  assert.equal(records.status, 200);
  const rows = await records.json() as { id: string; dir?: string; adapterTitle?: string }[];
  const singleRecord = rows.find((row) => row.id === 'account_single1');
  assert.equal(singleRecord?.dir, single);
  assert.equal(singleRecord?.adapterTitle, 'single-method');

  const singleStatus = await fetch(`${h.host.url}/api/keys/account_single1/status`);
  assert.equal(singleStatus.status, 200);
  assert.equal((await singleStatus.json()).loggedIn, true, 'the client\'s only method is the default');
  const twoStatus = await fetch(`${h.host.url}/api/keys/account_two1/status`);
  assert.deepEqual(await twoStatus.json(), { id: 'account_two1', error: '该账号未选择登录方式，请选择登录方式' }, 'several methods without a choice stay unavailable');

  const login = await fetch(`${h.host.url}/api/keys/account_two1/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  assert.equal(login.status, 409);
  assert.match(await login.text(), /请选择登录方式/);
  await assert.rejects(() => h.host.runtime.get('instances').resolveKey('account_two1'), /请选择登录方式/);
});

test('an account whose client cannot initialize its directory is not reported created', async (t) => {
  const h = await testHost();
  t.after(() => h.close());
  const entry = h.host.runtime.get('entry');
  const echo = h.instances.adapters().find((a) => a.name === 'echo')!.adapter;
  const initialized: string[] = [];
  t.after(h.registerAdapter('bad-init', {
    ...echo, account: {
      env: (dir) => {
        assertPrivateDirectory(dir);
        initialized.push(dir);
        writeFileSync(join(dir, 'partial'), 'incomplete');
        throw new Error('cannot create the private database');
      },
      methods: [{ id: 'login', name: 'Login', login: [process.execPath] }],
    },
  }));
  await assert.rejects(entry.invoke('keys.account_add', { adapter: 'bad-init', name: 'Bad' }), /初始化失败/);
  assert.equal(initialized.length, 1);
  assert.equal(existsSync(initialized[0]!), false);
  const listed = await (await fetch(h.host.url + '/api/keys')).json() as { adapter?: string }[];
  assert.equal(listed.some((item) => item.adapter === 'bad-init'), false);

  // A directory the owner picked is kept, empty, with its original permissions; only a directory this call created is removed.
  const chosen = realpathSync(mkdtempSync(join(tmpdir(), 'hostlet-init-fail-')));
  t.after(() => rmSync(chosen, { recursive: true, force: true }));
  if (process.platform === 'win32') setCustomDirectoryAccess(chosen);
  else chmodSync(chosen, 0o750);
  const before = directoryPermissions(chosen);
  const inode = statSync(chosen, { bigint: true }).ino;
  await assert.rejects(entry.invoke('keys.account_add', { adapter: 'bad-init', name: 'Bad again', dir: chosen }), /初始化失败/);
  assert.equal(initialized[1], chosen);
  assert.ok(existsSync(chosen), 'the pre-existing directory stays');
  assert.equal(statSync(chosen, { bigint: true }).ino, inode);
  if (process.platform === 'win32') assert.equal(directoryPermissions(chosen), before);
  else assert.equal(statSync(chosen).mode & 0o777, 0o750);
  assert.deepEqual(readdirSync(chosen), []);
});

test('concurrent account creation keeps both registrations', async (t) => {
  const h = await testHost();
  t.after(() => h.close());
  const entry = h.host.runtime.get('entry');
  const echo = h.instances.adapters().find((a) => a.name === 'echo')!.adapter;
  t.after(h.registerAdapter('slow-init', {
    ...echo, account: {
      env: async () => { await new Promise((resolve) => setTimeout(resolve, 50)); return {}; },
      methods: [{ id: 'login', name: 'Login', login: [process.execPath] }],
    },
  }));
  const [a, b] = await Promise.all([
    entry.invoke('keys.account_add', { adapter: 'slow-init', name: 'A' }) as Promise<{ id: string }>,
    entry.invoke('keys.account_add', { adapter: 'slow-init', name: 'B' }) as Promise<{ id: string }>,
  ]);
  const listed = await (await fetch(h.host.url + '/api/keys')).json() as { id: string; adapter?: string }[];
  assert.ok(listed.some((item) => item.id === a.id), 'the first account is registered');
  assert.ok(listed.some((item) => item.id === b.id), 'the second account is registered');
  assert.equal(listed.filter((item) => item.adapter === 'slow-init').length, 2);
});

test('a conflicting concurrent create is rejected without touching the successful account', async (t) => {
  const h = await testHost();
  t.after(() => h.close());
  const entry = h.host.runtime.get('entry');
  const echo = h.instances.adapters().find((a) => a.name === 'echo')!.adapter;
  t.after(h.registerAdapter('slow-init', {
    ...echo, account: {
      env: async () => { await new Promise((resolve) => setTimeout(resolve, 50)); return {}; },
      methods: [
        { id: 'login', name: 'Login', login: [process.execPath] },
        { id: 'token', name: 'Token', token: { label: 'Token', env: (dir, token) => ({ PROFILE: dir, TOKEN: token }) } },
      ],
    },
  }));
  const post = (name: string, token: string) => fetch(h.host.url + '/api/keys/accounts', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ adapter: 'slow-init', name, id: 'account_same1', method: 'token', token }),
  });
  const [first, second] = await Promise.all([post('A', 'token-a'), post('B', 'token-b')]);
  assert.deepEqual([first.status, second.status].sort((a, b) => a - b), [200, 409], 'one create succeeds and the conflicting one is 409');
  const winnerToken = first.status === 200 ? 'token-a' : 'token-b';
  const secrets = JSON.parse(readFileSync(join(h.home, 'secrets', 'keys.json'), 'utf8')) as Record<string, string>;
  assert.equal(secrets['account_same1'], winnerToken, 'the stored token is the one from the winning request');
  const listed = await (await fetch(h.host.url + '/api/keys')).json() as { id: string; dir: string; loggedIn?: boolean }[];
  const kept = listed.find((item) => item.id === 'account_same1');
  assert.ok(kept, 'the winner registration stays');
  assert.equal(kept!.loggedIn, undefined, 'the list does not probe status');
  const keptStatus = await (await fetch(h.host.url + '/api/keys/account_same1/status')).json() as { loggedIn: boolean };
  assert.equal(keptStatus.loggedIn, true, 'the winner token is not cleared by the rejected request');
  assert.ok(existsSync(kept!.dir), 'the rejected request does not remove the winner directory');
});

test('reloading the keys plugin waits for an accepted account creation', async (t) => {
  const h = await testHost();
  t.after(() => h.close());
  const entry = h.host.runtime.get('entry');
  const echo = h.instances.adapters().find((a) => a.name === 'echo')!.adapter;
  t.after(h.registerAdapter('slow-init', {
    ...echo, account: {
      env: async () => { await new Promise((resolve) => setTimeout(resolve, 400)); return {}; },
      methods: [{ id: 'login', name: 'Login', login: [process.execPath] }],
    },
  }));
  const creation = entry.invoke('keys.account_add', { adapter: 'slow-init', name: 'Slow', id: 'account_reload1' }) as Promise<{ id: string; dir: string }>;
  await new Promise((resolve) => setTimeout(resolve, 60));
  const reload = entry.invoke('host.plugin_reload', { name: 'keys' });
  // The reload must not return while an accepted creation is still initializing.
  const first = await Promise.race([creation.then(() => 'creation'), reload.then(() => 'reload')]);
  assert.equal(first, 'creation', 'the reload waits until the in-flight creation finishes');
  const account = await creation;
  await reload;
  const listed = await (await fetch(h.host.url + '/api/keys')).json() as { id: string }[];
  assert.ok(listed.some((item) => item.id === 'account_reload1'), 'the old creation registered before the reload finished');
  assert.ok(existsSync(account.dir));
  // The reloaded plugin sees the finished account, so the same id is now a duplicate rather than a second create.
  await assert.rejects(entry.invoke('keys.account_add', { adapter: 'slow-init', name: 'Again', id: 'account_reload1' }), /已被使用/);
});

test('logout reports the status it decided, not a later re-read', async (t) => {
  const h = await testHost();
  t.after(() => h.close());
  const entry = h.host.runtime.get('entry');
  const echo = h.instances.adapters().find((a) => a.name === 'echo')!.adapter;
  // signed in before, signed out after the logout, and a later re-read would claim signed in again.
  const outcomes = ['true', 'false', 'true'];
  let queries = 0;
  t.after(h.registerAdapter('racy-login', {
    ...echo, account: {
      env: (dir) => ({ PROFILE: dir }),
      methods: [{
        id: 'login', name: 'Login', login: [process.execPath], logout: [process.execPath, '-e', ''],
        checkLogin() { return outcomes[Math.min(queries++, outcomes.length - 1)] === 'true'; },
      }],
    },
  }));
  const account = await entry.invoke('keys.account_add', { adapter: 'racy-login', name: 'Racy' }) as { id: string };
  queries = 0;
  const result = await entry.invoke('keys.account_logout', { id: account.id }) as { loggedIn: boolean };
  assert.equal(result.loggedIn, false, 'the response uses the decided signed-out status');
});

test('the keys domain is pushed in the shapes its queries return: list, tiers, local logins and asked statuses', async (t) => {
  const h = await testHost();
  t.after(() => h.close());
  const entry = h.host.runtime.get('entry');
  const echo = h.instances.adapters().find((a) => a.name === 'echo')!.adapter;
  t.after(h.registerAdapter('pushed-login', {
    ...echo, account: {
      env: (dir) => ({ PROFILE: dir }),
      methods: [{ id: 'login', name: 'Login', login: [process.execPath], credentialFile: (dir) => join(dir, 'credential') }],
    },
  }));
  const held = new Map<string, Map<string, unknown>>();
  const keyOf: Record<string, string> = { keys: 'id', 'keys.status': 'id', 'keys.tiers': 'key', 'keys.local_accounts': 'key' };
  for (const name of Object.keys(keyOf)) {
    held.set(name, new Map());
    h.watchPush(name, (data) => {
      const change = data as { op: string; items?: Record<string, unknown>[]; ids?: string[] };
      const rows = held.get(name)!;
      if (change.op === 'replace') rows.clear();
      for (const item of change.items ?? []) rows.set(String(item[keyOf[name]]), item);
      for (const id of change.ids ?? []) rows.delete(id);
    });
  }
  const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
  const get = async (path: string) => (await fetch(h.host.url + path)).json();
  const same = async (name: string, path: string) => {
    await settle();
    const rows = await get(path) as Record<string, unknown>[];
    assert.deepEqual(JSON.parse(JSON.stringify([...held.get(name)!.values()])).sort((a: any, b: any) => String(a[keyOf[name]]).localeCompare(String(b[keyOf[name]]))),
      rows.slice().sort((a: any, b: any) => String(a[keyOf[name]]).localeCompare(String(b[keyOf[name]]))), name + ' as pushed is ' + path);
  };

  const account = await entry.invoke('keys.account_add', { adapter: 'pushed-login', name: 'Pushed' }) as { id: string };
  const key = await entry.invoke('keys.save', { name: 'Key', protocol: 'openai', apiKey: 'sk-pushed' }) as { id: string };
  await same('keys', '/api/keys');
  await entry.invoke('keys.tier_set', { key: account.id, tier: 'Pro' });
  await same('keys.tiers', '/api/keys/tiers');
  await same('keys', '/api/keys');
  assert.equal((held.get('keys')!.get(account.id) as { tier?: string }).tier, 'Pro');

  assert.equal(held.get('keys.status')!.size, 0, 'no status is worked out before a console asks');
  const dir = (held.get('keys')!.get(account.id) as { dir: string }).dir;
  writeFileSync(join(dir, 'credential'), 'signed in');
  const before = await get('/api/keys/' + account.id + '/status');
  assert.equal(before.loggedIn, true);
  await settle();
  assert.deepEqual(held.get('keys.status')!.get(account.id), before);
  await entry.invoke('keys.account_logout', { id: account.id });
  await settle();
  assert.deepEqual(held.get('keys.status')!.get(account.id), { ...before, loggedIn: false }, 'signing out is pushed as the row\'s new status');
  const keyStatus = await get('/api/keys/' + key.id + '/status');
  assert.deepEqual(keyStatus, { id: key.id });
  await settle();
  assert.deepEqual(held.get('keys.status')!.get(key.id), keyStatus);
  await entry.invoke('keys.remove', { id: key.id });
  await same('keys', '/api/keys');
  await settle();
  assert.equal(held.get('keys')!.has(key.id), false);
  assert.equal(held.get('keys.status')!.has(key.id), false);

  /* What a console holds starts from the query; pushes keep it in step. */
  for (const row of await get('/api/keys/accounts/local')) held.get('keys.local_accounts')!.set(row.key, row);
  const unregister = h.registerAdapter('pushed-local', { ...echo, command: 'pushed-local-cli' });
  await settle();
  assert.ok(held.get('keys.local_accounts')!.has('pushed-local'), 'a client loaded is pushed as its local login');
  await same('keys.local_accounts', '/api/keys/accounts/local');
  unregister();
  await same('keys.local_accounts', '/api/keys/accounts/local');
  await entry.invoke('keys.remove', { id: account.id });
  await settle();
  assert.equal(held.get('keys.status')!.has(account.id), false, 'a removed credential leaves no status');
});

test('credential status is row-local while the static account list keeps its registered display snapshot', async (t) => {
  const h = await testHost();
  t.after(() => h.close());
  const entry = h.host.runtime.get('entry');
  const echo = h.instances.adapters().find((a) => a.name === 'echo')!.adapter;
  let releaseBroken: (value: boolean) => void = () => {};
  let brokenChecks = 0;
  let brokenMode: 'hang' | 'throw' = 'hang';
  const unregisterSnapshot = h.registerAdapter('snapshot-check', {
    ...echo,
    title: 'Snapshot Client',
    icon: '/clients/snapshot.svg',
    memberTemplate: { ...echo.memberTemplate, name: 'Snapshot', color: { primary: '#112233' } },
    account: {
      env: (dir) => ({ PROFILE: dir }),
      methods: [{
        id: 'login', name: 'Plan login', login: [process.execPath],
        checkLogin() {
          brokenChecks++;
          if (brokenChecks === 1) return false;
          if (brokenMode === 'throw') throw new Error('raw secret probe detail');
          return new Promise<boolean>((resolve) => { releaseBroken = resolve; });
        },
      }],
    },
  });
  t.after(h.registerAdapter('healthy-check', {
    ...echo,
    title: 'Healthy Client',
    quota: async () => [],
    account: {
      env: (dir) => ({ PROFILE: dir }),
      methods: [{ id: 'login', name: 'Login', login: [process.execPath], checkLogin: () => true }],
    },
  }));
  const broken = await entry.invoke('keys.account_add', { adapter: 'snapshot-check', name: 'Broken', method: 'login' }) as { id: string };
  const healthy = await entry.invoke('keys.account_add', { adapter: 'healthy-check', name: 'Healthy', method: 'login' }) as { id: string };
  const key = await entry.invoke('keys.save', { name: 'Gateway', protocol: 'openai', apiKey: 'sk-static-list-secret' }) as { id: string };
  h.members.save({ name: 'Gateway user', adapter: 'healthy-check', key: key.id });

  const list = await (await fetch(h.host.url + '/api/keys')).json() as Record<string, unknown>[];
  const brokenRow = list.find((item) => item.id === broken.id)!;
  assert.equal(brokenRow.adapterTitle, 'Snapshot Client');
  assert.equal(brokenRow.methodName, 'Plan login');
  assert.equal(brokenRow.icon, '/clients/snapshot.svg');
  assert.equal(brokenRow.color, '#112233');
  assert.equal(brokenRow.loggedIn, undefined);
  assert.equal(brokenRow.managedDir, undefined);
  assert.equal(JSON.stringify(list).includes('sk-static-list-secret'), false);
  assert.equal(brokenChecks, 1, 'the static list does not probe after registration');

  const pendingBroken = fetch(h.host.url + `/api/keys/${broken.id}/status`);
  await until(() => brokenChecks >= 2, 'broken row probe started');
  const [healthyStatus, keyStatus] = await Promise.all([
    fetch(h.host.url + `/api/keys/${healthy.id}/status`).then((res) => res.json()),
    fetch(h.host.url + `/api/keys/${key.id}/status`).then((res) => res.json()),
  ]);
  assert.equal(healthyStatus.loggedIn, true);
  assert.equal(healthyStatus.quota, true);
  assert.equal(keyStatus.quotaMember, h.members.list().find((member) => member.key === key.id)?.id);
  releaseBroken(false);
  assert.equal((await pendingBroken).status, 200);

  brokenMode = 'throw';
  const failed = await fetch(h.host.url + `/api/keys/${broken.id}/status`);
  assert.equal(failed.status, 200);
  const failure = await failed.json() as { error?: string; message?: string };
  assert.match(failure.error!, /无法确认客户端的登录状态/);
  assert.doesNotMatch(JSON.stringify(failure), /raw secret probe detail/);

  unregisterSnapshot();
  const afterMissing = await fetch(h.host.url + `/api/keys/${broken.id}/status`);
  assert.match((await afterMissing.json()).error, /当前不可用/);
  const stillStatic = await (await fetch(h.host.url + '/api/keys')).json() as Record<string, unknown>[];
  const stillBroken = stillStatic.find((item) => item.id === broken.id)!;
  assert.equal(stillBroken.adapterTitle, 'Snapshot Client');
  assert.equal(stillBroken.methodName, 'Plan login');
  assert.equal(stillBroken.icon, '/clients/snapshot.svg');
});

test('adapters catalog isolates unhealthy adapters, filters usable login methods, and projects only public fields', async (t) => {
  const h = await testHost();
  t.after(() => h.close());
  const echo = h.instances.adapters().find((a) => a.name === 'echo')!.adapter;
  const account = {
    env: (dir: string) => ({ PROFILE: dir }),
    methods: [
      { id: 'login', name: 'Login', login: [process.execPath] as [string] },
      { id: 'token', name: 'Token', token: { label: 'Token label', placeholder: 'tok…', help: 'safe help', env: (dir: string, token: string) => ({ PROFILE: dir, TOKEN: token }) } },
      { id: 'broken', name: 'Broken' },
    ],
  };
  const emptyAccount = {
    env: (dir: string) => ({ PROFILE: dir }),
    methods: [{ id: 'unusable', name: 'Unusable' }],
  };
  t.after(h.registerAdapter('catalog-healthy', { ...echo, title: 'Catalog Healthy', account, detect: async () => ({ installed: true }) }));
  t.after(h.registerAdapter('catalog-not-installed', { ...echo, title: 'Catalog Missing', account, detect: async () => ({ installed: false }) }));
  t.after(h.registerAdapter('catalog-throws', { ...echo, title: 'Catalog Throws', account, detect: async () => { throw new Error('raw detect detail'); } }));
  t.after(h.registerAdapter('catalog-unusable', { ...echo, title: 'Catalog Unusable', account: emptyAccount, detect: async () => ({ installed: true }) }));
  const rows = await (await fetch(h.host.url + '/api/adapters')).json() as any[];
  const row = rows.find((item) => item.name === 'catalog-healthy');
  assert.ok(row, 'the healthy adapter is listed');
  assert.equal(row.detected.installed, true);
  assert.equal(row.capabilities.account, true);
  assert.deepEqual(row.capabilities.accountMethods, [
    { id: 'login', name: 'Login' },
    { id: 'token', name: 'Token', token: { label: 'Token label', placeholder: 'tok…', help: 'safe help' } },
  ]);
  assert.equal(JSON.stringify(row.capabilities.accountMethods).includes('env'), false);
  for (const name of ['catalog-not-installed', 'catalog-throws']) {
    const found = rows.find((item) => item.name === name);
    assert.equal(found?.detected?.installed, false, name + ' is marked uninstalled without breaking other adapters');
  }
  const unusable = rows.find((item) => item.name === 'catalog-unusable');
  assert.equal(unusable?.capabilities?.account, false);
  assert.equal(unusable?.capabilities?.accountMethods, undefined);
});

test('native logins stay separate through terminal login, model discovery, turns, quotas and logout', async (t) => {
  const h = await testHost(undefined, [acpHooksAdapterPlugin()]);
  t.after(() => h.close());
  const entry = h.host.runtime.get('entry');
  const invoke = entry.invoke.bind(entry);
  const opened: string[] = [];
  t.mock.method(entry, 'invoke', ((name, args, caller) => {
    if (name !== 'console.open_browser') return invoke(name, args, caller);
    opened.push((args as { url: string }).url);
    return Promise.resolve();
  }) satisfies typeof entry.invoke);
  const bin = join(h.home, 'bin');
  mkdirSync(bin);
  const fixture = fileURLToPath(new URL('./fixtures/client-account.mjs', import.meta.url));
  for (const name of ['agy', 'devin']) {
    installFixtureCommand(bin, name, fixture);
  }
  const developerHome = join(h.home, 'Developer Home');
  mkdirSync(developerHome);
  const developerEnv = {
    HOME: developerHome,
    USERPROFILE: developerHome,
    XDG_CONFIG_HOME: join(developerHome, 'Settings'),
    XDG_STATE_HOME: join(developerHome, 'State'),
    CHISEL_SESSION_DB: join(developerHome, 'sessions.db'),
    PATH: bin + delimiter + process.env.PATH,
    HOSTLET_ACCOUNT_TEST_ROOT: h.home,
  };
  const priorEnv = Object.entries(developerEnv).map(([name]) => [name, process.env[name]] as const);
  Object.assign(process.env, developerEnv);
  t.after(() => {
    for (const [name, value] of priorEnv) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  const request = (url: string, method = 'GET', body?: object) => fetch(h.host.url + url, { method,
    headers: { 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
  async function json<T>(url: string, body?: object): Promise<T> {
    const response = await request(url, body ? 'POST' : 'GET', body);
    const result = await response.json();
    assert.equal(response.status, 200, JSON.stringify(result));
    return result as T;
  }
  type Account = { id: string; dir: string; name: string; adapter: string; loggedIn: boolean };
  async function login(account: Account) {
    const endpoint = account.adapter === 'agy' ? 'https://accounts.google.com/o/oauth2/auth' : 'https://app.devin.ai/auth/cli/continue';
    const url = endpoint + '?state=' + account.id + '&code_challenge=a%2Bb%2Fc';
    const prior = opened.filter((link) => link === url).length;
    const { path } = await json<{ path: string }>(`/api/keys/${account.id}/login`, {});
    assert.equal((await plainFetch(h.host.url + path + '/stream', { method: 'POST' })).status, 403);
    assert.equal((await json<{ path: string }>(`/api/keys/${account.id}/login`, {})).path, path);
    const stream = await request(path + '/stream', 'POST', {});
    assert.equal(stream.status, 200);
    let buffer = '', attachment = '', written = false, exit;
    for await (const chunk of stream.body!.pipeThrough(new TextDecoderStream())) {
      buffer += chunk;
      let end;
      while ((end = buffer.indexOf('\n')) !== -1) {
        const frame = JSON.parse(buffer.slice(0, end));
        buffer = buffer.slice(end + 1);
        if (frame.type === 'ready') attachment = frame.attachment;
        if (!written && (frame.data || frame.output || '').includes('Fixture account name')) {
          written = true;
          await json(path + '/input', { attachment, data: account.name + '\r' });
        }
        if (frame.type === 'exit') exit = frame.code;
      }
    }
    assert.equal(exit, 0);
    assert.equal(opened.filter((link) => link === url).length, prior + 1);
  }
  const topic = h.topics.create({ title: 'Account isolation' });
  async function ask(member: Member, state: 'completed' | 'failed') {
    const before = new Set(h.a2a.turns(topic.id).map((turn) => turn.id));
    h.say(topic.id, mention(member.handle) + '\nhello');
    const record = () => h.a2a.turns(topic.id).find((turn) => turn.memberId === member.id && !before.has(turn.id));
    await until(() => record()?.status === state, member.name + ' ' + state, 9000);
    return record()!;
  }
  assert.equal((await request('/api/keys/accounts', 'POST', { name: 'Wrong', adapter: 'echo' })).status, 409);
  for (const adapter of ['agy', 'devin']) {
    const accounts = await Promise.all(['North', 'South'].map((name) =>
      json<Account>('/api/keys/accounts', { name: adapter + '-' + name, adapter })));
    for (const account of accounts) {
      for (const field of ['adapter', 'adapterTitle', 'dir', 'id', 'loggedIn', 'managedDir', 'method', 'methodName', 'name']) {
        assert.ok(Object.hasOwn(account, field), field + ' is projected');
      }
      assert.equal(account.loggedIn, false);
      assertPrivateDirectory(join(h.home, 'secrets', 'accounts', account.id));
      if (adapter === 'devin') {
        const nativeStore = join(account.dir, 'data', 'devin', 'cli');
        mkdirSync(nativeStore, { recursive: true });
        writeFileSync(join(nativeStore, 'sessions.db'), 'old-' + account.id);
      }
    }
    await Promise.all(accounts.map(login));
    const [one, two] = accounts;
    const list = await json<(Account & { loggedIn?: boolean })[]>('/api/keys');
    assert.ok(accounts.every((a) => list.find((b) => a.id === b.id)?.loggedIn === undefined), 'the list stays static');
    const statuses = await Promise.all(accounts.map((a) => json<{ loggedIn: boolean }>(`/api/keys/${a.id}/status`)));
    assert.ok(statuses.every((status) => status.loggedIn));
    const members = accounts.map((a) => h.members.save({
      name: a.name, adapter, key: a.id,
      options: a === one ? { command: `${adapter} acp --` } : {},
    }));
    for (const account of accounts) {
      const options = await json<ConfigField[]>(`/api/adapters/${adapter}/options?key=${account.id}`);
      assert.deepEqual(options.find((o) => o.key === 'model')!.suggestions!.map((c) => c.value), ['', account.name]);
      const other = adapter === 'agy' ? 'devin' : 'agy';
      assert.notEqual((await request(`/api/adapters/${other}/options?key=${account.id}`)).status, 200);
    }
    if (adapter === 'devin') {
      await assert.rejects(h.instances.adopt(topic.id, members[0].id, 'old-' + two.id), /客户端里没有这个会话/);
    }
    for (const [index, member] of members.entries()) {
      if (adapter === 'devin') {
        const [session] = await h.instances.sessions(member.id, topic.dir);
        assert.equal(session.title, member.name);
        assert.equal(session.id, 'old-' + accounts[index].id);
        await h.instances.adopt(topic.id, member.id, session.id);
      }
      const turn = await ask(member, 'completed');
      assert.equal(h.messages.get(turn.replyId)!.content, member.name);
    }
    const quota = (query: string) => json<QuotaWindow[]>('/api/adapters/agy/quota?' + query);
    if (adapter === 'agy') {
      const [a, b] = await Promise.all([quota('key=' + one.id), quota('member=' + members[1].id)]);
      assert.deepEqual(a, [{ label: one.name + ' · 5 小时', usedPercent: 1 }]);
      assert.deepEqual(b, [{ label: two.name + ' · 5 小时', usedPercent: 1 }]);
    }
    assert.equal((await json<Account>(`/api/keys/${one.id}/logout`, {})).loggedIn, false);
    assert.equal(h.members.get(members[0].id)?.key, one.id);
    const failed = await ask(members[0], 'failed');
    assert.equal(failed.failure, undefined);
    assert.match(failed.error!, /未登录或登录已失效/);
    const survivor = await ask(members[1], 'completed');
    assert.equal(h.messages.get(survivor.replyId)!.content, two.name);
    if (adapter === 'agy') assert.equal((await quota('key=' + two.id))[0].usedPercent, 1, 'logging out the first account preserves the second account’s snapshot');
    await login(one);
    assert.equal((await ask(members[0], 'completed')).memberId, members[0].id);
    if (adapter === 'devin') assert.equal(h.instances.session(topic.id, members[0].id), 'old-' + one.id);
    assert.equal((await request('/api/keys/' + one.id, 'DELETE')).status, 200);
    assert.equal(existsSync(one.dir), false);
    assert.equal(h.members.get(members[0].id)?.key, one.id);
    const removedFailure = await ask(members[0], 'failed');
    assert.equal(removedFailure.failure, undefined);
    assert.match(removedFailure.error!, /所选密钥或账号不在了/);
    assert.equal((await ask(members[1], 'completed')).memberId, members[1].id);
  }
});

test('claude, codex and kimi isolate managed accounts, support claude long-lived tokens, clean conflicting child env only, and leave local defaults untouched', async (t) => {
  const h = await testHost();
  t.after(() => h.close());
  const entry = h.host.runtime.get('entry');
  const invoke = entry.invoke.bind(entry);
  const opened: string[] = [];
  t.mock.method(entry, 'invoke', ((name, args, caller) => {
    if (name !== 'console.open_browser') return invoke(name, args, caller);
    opened.push((args as { url: string }).url);
    return Promise.resolve();
  }) satisfies typeof entry.invoke);

  const bin = join(h.home, 'bin');
  mkdirSync(bin);
  const fixture = fileURLToPath(new URL('./fixtures/multi-client-account.mjs', import.meta.url));
  for (const name of ['claude', 'codex', 'kimi']) {
    installFixtureCommand(bin, name, fixture);
  }
  const developerHome = join(h.home, 'Developer Home');
  mkdirSync(developerHome);
  const hostKimiHome = join(h.home, 'host-kimi-home');
  const polluted: Record<string, string> = {
    HOME: developerHome,
    USERPROFILE: developerHome,
    HOSTLET_MULTI_ACCOUNT_HOME: developerHome,
    KIMI_CODE_HOME: hostKimiHome,
    CLAUDE_CODE_OAUTH_TOKEN: 'host-polluted-oauth',
    ANTHROPIC_API_KEY: 'host-polluted-anthropic',
    ANTHROPIC_AUTH_TOKEN: 'host-polluted-auth',
    CLAUDE_ACCOUNT: 'host-polluted-account',
    OPENAI_API_KEY: 'host-polluted-openai',
    CODEX_API_KEY: 'host-polluted-codex',
    KIMI_API_KEY: 'host-polluted-kimi',
    MOONSHOT_API_KEY: 'host-polluted-moonshot',
  };
  const savedEnv = new Map<string, string | undefined>();
  for (const [k, v] of Object.entries(polluted)) {
    savedEnv.set(k, process.env[k]);
    process.env[k] = v;
  }
  const savedPath = process.env.PATH;
  process.env.PATH = bin + delimiter + savedPath;
  t.after(() => {
    process.env.PATH = savedPath;
    for (const [k, v] of savedEnv) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  const request = (url: string, method = 'GET', body?: object) => fetch(h.host.url + url, { method,
    headers: { 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
  async function json<T>(url: string, body?: object): Promise<T> {
    const response = await request(url, body ? 'POST' : 'GET', body);
    const result = await response.json();
    assert.equal(response.status, 200, JSON.stringify(result));
    return result as T;
  }
  const topic = h.topics.create({ title: 'Multi-client accounts' });
  async function ask(member: Member, state: 'completed' | 'failed') {
    const before = new Set(h.a2a.turns(topic.id).map((turn) => turn.id));
    h.say(topic.id, mention(member.handle) + '\nhello');
    const record = () => h.a2a.turns(topic.id).find((turn) => turn.memberId === member.id && !before.has(turn.id));
    await until(() => record()?.status === state, member.name + ' ' + state, 9000);
    return record()!;
  }
  async function terminalLogin(id: string, label: string) {
    const { path } = await json<{ path: string }>(`/api/keys/${id}/login`, {});
    const stream = await request(path + '/stream', 'POST', {});
    assert.equal(stream.status, 200);
    let buffer = '', attachment = '', written = false, exit;
    for await (const chunk of stream.body!.pipeThrough(new TextDecoderStream())) {
      buffer += chunk;
      let end;
      while ((end = buffer.indexOf('\n')) !== -1) {
        const frame = JSON.parse(buffer.slice(0, end));
        buffer = buffer.slice(end + 1);
        if (frame.type === 'ready') attachment = frame.attachment;
        if (!written && (frame.data || frame.output || '').includes('Fixture account name')) {
          written = true;
          await json(path + '/input', { attachment, data: label + '\r' });
        }
        if (frame.type === 'exit') exit = frame.code;
      }
    }
    assert.equal(exit, 0);
  }

  // Adapter capabilities: claude, codex, kimi all declare account; only claude declares accountToken.
  const adapters = await json<{ name: string; capabilities: { account: boolean; accountMethods?: { id: string; name: string; token?: { label: string } }[] } }[]>('/api/adapters');
  for (const name of ['claude', 'codex', 'kimi']) {
    assert.equal(adapters.find((a) => a.name === name)?.capabilities.account, true);
  }
  const claudeMethods = adapters.find((a) => a.name === 'claude')?.capabilities.accountMethods ?? [];
  assert.ok(claudeMethods.some((m) => m.token?.label));
  assert.ok(claudeMethods.some((m) => !m.token));
  assert.equal((adapters.find((a) => a.name === 'codex')?.capabilities.accountMethods ?? []).some((m) => m.token), false);
  assert.equal((adapters.find((a) => a.name === 'kimi')?.capabilities.accountMethods ?? []).some((m) => m.token), false);

  // Token mode validation: rejected on non-token adapters and rejected when empty.
  assert.equal((await request('/api/keys/accounts', 'POST', { name: 'Bad', adapter: 'codex', method: 'token', token: 'tok' })).status, 409);
  assert.equal((await request('/api/keys/accounts', 'POST', { name: 'Empty', adapter: 'claude', method: 'token', token: '   ' })).status, 400);

  // 1. Claude: two long-lived token accounts + one interactive login account + one API key + one local default.
  const claudeTokA = await json<{ id: string; method: string; loggedIn: boolean; dir: string }>('/api/keys/accounts', {
    name: 'Claude-A', adapter: 'claude', method: 'token', token: 'sk-ant-oat01-token-A',
  });
  const claudeTokB = await json<{ id: string; method: string; loggedIn: boolean; dir: string }>('/api/keys/accounts', {
    name: 'Claude-B', adapter: 'claude', method: 'token', token: 'sk-ant-oat01-token-B',
  });
  assert.equal(claudeTokA.method, 'token');
  assert.equal(claudeTokA.loggedIn, true);
  assert.equal((await request(`/api/keys/${claudeTokA.id}/login`, 'POST', {})).status, 409);

  // Secret stays only in 0600 secrets/keys.json and never leaks into keys.json or GET /api/keys.
  assertPrivateFile(join(h.home, 'secrets', 'keys.json'));
  assert.ok(!readFileSync(join(h.home, 'plugins', 'keys', 'keys.json'), 'utf8').includes('sk-ant-oat01-token-A'));
  assert.ok(!(await (await request('/api/keys')).text()).includes('sk-ant-oat01-token-A'));

  const claudeLogin = await json<{ id: string; loggedIn: boolean; dir: string }>('/api/keys/accounts', { name: 'Claude-OAuth', adapter: 'claude', method: 'login' });
  assert.equal(claudeLogin.loggedIn, false);
  await terminalLogin(claudeLogin.id, 'Claude-OAuth');
  assert.ok(opened.some((u) => u.startsWith(`https://claude.com/cai/oauth/authorize?state=${claudeLogin.id}`)));
  const claudeKey = await json<{ id: string }>('/api/keys', { name: 'Anthropic API', protocol: 'anthropic', apiKey: 'sk-ant-api-clean' });

  const mTokA = h.members.save({ name: 'ClayA', adapter: 'claude', key: claudeTokA.id });
  const mTokB = h.members.save({ name: 'ClayB', adapter: 'claude', key: claudeTokB.id });
  const mLogin = h.members.save({ name: 'ClayLogin', adapter: 'claude', key: claudeLogin.id });
  const mApiKey = h.members.save({ name: 'ClayKey', adapter: 'claude', key: claudeKey.id, options: { model: 'claude-sonnet' } });
  const mLocal = h.members.save({ name: 'ClayLocal', adapter: 'claude' });

  const resA = JSON.parse(h.messages.get((await ask(mTokA, 'completed')).replyId)!.content);
  assert.deepEqual(resA, { configDir: claudeTokA.dir, session: null, oauthToken: 'sk-ant-oat01-token-A', apiKey: null, authToken: null, accountVar: null });
  const resB = JSON.parse(h.messages.get((await ask(mTokB, 'completed')).replyId)!.content);
  assert.deepEqual(resB, { configDir: claudeTokB.dir, session: null, oauthToken: 'sk-ant-oat01-token-B', apiKey: null, authToken: null, accountVar: null });
  const resLogin = JSON.parse(h.messages.get((await ask(mLogin, 'completed')).replyId)!.content);
  assert.deepEqual(resLogin, { configDir: claudeLogin.dir, session: 'Claude-OAuth', oauthToken: null, apiKey: null, authToken: null, accountVar: null });
  const resApiKey = JSON.parse(h.messages.get((await ask(mApiKey, 'completed')).replyId)!.content);
  assert.deepEqual(resApiKey, { configDir: null, session: null, oauthToken: null, apiKey: 'sk-ant-api-clean', authToken: null, accountVar: null });
  const resLocal = JSON.parse(h.messages.get((await ask(mLocal, 'completed')).replyId)!.content);
  assert.equal(resLocal.oauthToken, 'host-polluted-oauth', 'local default member inherits host env untouched');
  assert.equal(resLocal.apiKey, 'host-polluted-anthropic');

  // Update, clear (logout), fail turn, restore, and delete token account (secret cleaned on delete).
  await json(`/api/keys/${claudeTokA.id}/token`, { token: 'sk-ant-oat01-token-A2' });
  const resA2 = JSON.parse(h.messages.get((await ask(mTokA, 'completed')).replyId)!.content);
  assert.equal(resA2.oauthToken, 'sk-ant-oat01-token-A2');

  const cleared = await json<{ loggedIn: boolean }>(`/api/keys/${claudeTokA.id}/logout`, {});
  assert.equal(cleared.loggedIn, false);
  const failedTok = await ask(mTokA, 'failed');
  assert.equal(failedTok.failure, undefined);
  assert.match(failedTok.error!, /订阅 Token/);

  await json(`/api/keys/${claudeTokA.id}/token`, { token: 'sk-ant-oat01-token-A3' });
  assert.equal(JSON.parse(h.messages.get((await ask(mTokA, 'completed')).replyId)!.content).oauthToken, 'sk-ant-oat01-token-A3');

  // Claude interactive logout clears login status via claude auth logout + checkLogin.
  assert.equal((await json<{ loggedIn: boolean }>(`/api/keys/${claudeLogin.id}/logout`, {})).loggedIn, false);
  assert.equal((await ask(mLogin, 'failed')).failure, undefined);

  // Remove unused token account cleans secret entry from secrets/keys.json.
  const tempTok = await json<{ id: string }>('/api/keys/accounts', { name: 'TempTok', adapter: 'claude', method: 'token', token: 'sk-ant-temp-delete' });
  assert.equal(JSON.parse(readFileSync(join(h.home, 'secrets', 'keys.json'), 'utf8'))[tempTok.id], 'sk-ant-temp-delete');
  assert.equal((await request(`/api/keys/${tempTok.id}`, 'DELETE')).status, 200);
  assert.equal(JSON.parse(readFileSync(join(h.home, 'secrets', 'keys.json'), 'utf8'))[tempTok.id], undefined);

  // 2. Codex: two isolated accounts + options + quota + local default untouched.
  const [codexN, codexS] = await Promise.all(['North', 'South'].map((n) =>
    json<{ id: string; name: string; dir: string }>('/api/keys/accounts', { name: 'codex-' + n, adapter: 'codex' })));
  await terminalLogin(codexN.id, 'codex-North');
  await terminalLogin(codexS.id, 'codex-South');
  assert.ok(opened.some((u) => u.startsWith(`https://auth.openai.com/oauth/authorize?state=${codexN.id}`)));

  const mCodexN = h.members.save({ name: 'DexN', adapter: 'codex', key: codexN.id });
  const mCodexS = h.members.save({ name: 'DexS', adapter: 'codex', key: codexS.id });
  const mCodexLocal = h.members.save({ name: 'DexLocal', adapter: 'codex' });

  const codexOptsN = await json<ConfigField[]>(`/api/adapters/codex/options?key=${codexN.id}`);
  assert.ok(codexOptsN.find((o) => o.key === 'model')!.suggestions!.some((c) => c.value === 'codex-North'));
  const [qCodexN, qCodexS] = await Promise.all([
    json<QuotaWindow[]>(`/api/adapters/codex/quota?key=${codexN.id}`),
    json<QuotaWindow[]>(`/api/adapters/codex/quota?member=${mCodexS.id}`),
  ]);
  assert.equal(qCodexN[0]?.usedPercent, 11);
  assert.equal(qCodexS[0]?.usedPercent, 22);

  const codexOutN = JSON.parse(h.messages.get((await ask(mCodexN, 'completed')).replyId)!.content);
  assert.deepEqual(codexOutN, { label: 'codex-North', codexHome: codexN.dir, hasFileStore: true, openaiKey: null, codexKey: null });
  const codexOutLocal = JSON.parse(h.messages.get((await ask(mCodexLocal, 'completed')).replyId)!.content);
  assert.equal(codexOutLocal.openaiKey, 'host-polluted-openai');
  assert.equal(codexOutLocal.hasFileStore, false);
  assert.equal((await json<{ loggedIn: boolean }>(`/api/keys/${codexN.id}/logout`, {})).loggedIn, false);

  // 3. Kimi: two isolated accounts + options + quota + API key env cleanup + preserved HOME/USERPROFILE.
  const kimiAdapter = h.instances.adapters().find((a) => a.name === 'kimi')!.adapter;
  const kimiSampleEnv = await kimiAdapter.account!.env(join(h.home, 'sample-kimi'));
  assert.equal(Object.hasOwn(kimiSampleEnv, 'HOME'), false);
  assert.equal(Object.hasOwn(kimiSampleEnv, 'USERPROFILE'), false);
  assert.equal(kimiSampleEnv.KIMI_CODE_HOME, join(h.home, 'sample-kimi', '.kimi-code'));

  const [kimiN, kimiS] = await Promise.all(['North', 'South'].map((n) =>
    json<{ id: string; name: string; dir: string }>('/api/keys/accounts', { name: 'kimi-' + n, adapter: 'kimi' })));
  await terminalLogin(kimiN.id, 'kimi-North');
  await terminalLogin(kimiS.id, 'kimi-South');

  // Pre-existing bound layout (<dir>/.kimi-code/credentials/kimi-code.json) stays recognized without re-login.
  const kimiLegacy = await json<{ id: string; name: string; dir: string; loggedIn: boolean }>('/api/keys/accounts', { name: 'kimi-Legacy', adapter: 'kimi' });
  mkdirSync(join(kimiLegacy.dir, '.kimi-code', 'credentials'), { recursive: true });
  writeFileSync(join(kimiLegacy.dir, '.kimi-code', 'credentials', 'kimi-code.json'), JSON.stringify({ label: 'kimi-Legacy' }), { mode: 0o600 });
  const keysAfterLegacy = await json<{ id: string; loggedIn?: boolean }[]>('/api/keys');
  assert.equal(keysAfterLegacy.find((k) => k.id === kimiLegacy.id)?.loggedIn, undefined);
  assert.equal((await json<{ loggedIn: boolean }>(`/api/keys/${kimiLegacy.id}/status`)).loggedIn, true);

  const mKimiN = h.members.save({ name: 'UmbraN', adapter: 'kimi', key: kimiN.id });
  const mKimiS = h.members.save({ name: 'UmbraS', adapter: 'kimi', key: kimiS.id });
  const mKimiLegacy = h.members.save({ name: 'UmbraLegacy', adapter: 'kimi', key: kimiLegacy.id });
  const kimiKey = await json<{ id: string }>('/api/keys', { name: 'Kimi API', protocol: 'openai', apiKey: 'sk-kimi-clean' });
  const mKimiKey = h.members.save({ name: 'UmbraKey', adapter: 'kimi', key: kimiKey.id, options: { model: 'kimi-k2' } });
  const mKimiLocal = h.members.save({ name: 'UmbraLocal', adapter: 'kimi' });

  const kimiOptsN = await json<ConfigField[]>(`/api/adapters/kimi/options?key=${kimiN.id}`);
  assert.ok(kimiOptsN.find((o) => o.key === 'model')!.suggestions!.some((c) => c.value === 'kimi-North'));
  const kimiOptsS = await json<ConfigField[]>(`/api/adapters/kimi/options?key=${kimiS.id}`);
  assert.ok(kimiOptsS.find((o) => o.key === 'model')!.suggestions!.some((c) => c.value === 'kimi-South'));
  const [qKimiN, qKimiS] = await Promise.all([
    json<QuotaWindow[]>(`/api/adapters/kimi/quota?key=${kimiN.id}`),
    json<QuotaWindow[]>(`/api/adapters/kimi/quota?member=${mKimiS.id}`),
  ]);
  assert.equal(qKimiN[0]?.usedPercent, 15);
  assert.equal(qKimiS[0]?.usedPercent, 35);

  const kimiOutN = JSON.parse(h.messages.get((await ask(mKimiN, 'completed')).replyId)!.content);
  assert.deepEqual(kimiOutN, {
    label: 'kimi-North', kimiHome: join(kimiN.dir, '.kimi-code'), home: developerHome, userProfile: developerHome,
    kimiApiKey: null, kimiModelKey: null, moonshotKey: null,
  });
  const kimiOutS = JSON.parse(h.messages.get((await ask(mKimiS, 'completed')).replyId)!.content);
  assert.deepEqual(kimiOutS, {
    label: 'kimi-South', kimiHome: join(kimiS.dir, '.kimi-code'), home: developerHome, userProfile: developerHome,
    kimiApiKey: null, kimiModelKey: null, moonshotKey: null,
  });
  const kimiOutLegacy = JSON.parse(h.messages.get((await ask(mKimiLegacy, 'completed')).replyId)!.content);
  assert.equal(kimiOutLegacy.label, 'kimi-Legacy');
  assert.equal(kimiOutLegacy.kimiHome, join(kimiLegacy.dir, '.kimi-code'));
  assert.equal(kimiOutLegacy.home, developerHome);
  const kimiOutKey = JSON.parse(h.messages.get((await ask(mKimiKey, 'completed')).replyId)!.content);
  assert.equal(kimiOutKey.kimiModelKey, 'sk-kimi-clean');
  assert.equal(kimiOutKey.kimiApiKey, null);
  assert.equal(kimiOutKey.moonshotKey, null);
  assert.equal(kimiOutKey.home, developerHome);
  const kimiOutLocal = JSON.parse(h.messages.get((await ask(mKimiLocal, 'completed')).replyId)!.content);
  assert.equal(kimiOutLocal.kimiHome, hostKimiHome);
  assert.equal(kimiOutLocal.home, developerHome);
  assert.equal(kimiOutLocal.kimiApiKey, 'host-polluted-kimi');
  assert.equal((await json<{ loggedIn: boolean }>(`/api/keys/${kimiN.id}/logout`, {})).loggedIn, false);

  // Host process.env itself was never modified.
  for (const [k, v] of Object.entries(polluted)) assert.equal(process.env[k], v);
});

test('an adapter whose account declaration breaks the contract is rejected at registration', async (t) => {
  const h = await testHost();
  t.after(() => h.close());
  const { echoAdapter } = await import('./fixtures/echo-adapter.ts');
  assert.throws(
    () => h.registerAdapter('legacy-account', {
      ...echoAdapter, account: { env: () => ({}), credentialFile: () => '', login: ['true'] },
    } as never),
    /旧的单登录写法/,
  );
  assert.throws(
    () => h.registerAdapter('empty-methods', {
      ...echoAdapter, account: { env: () => ({}), methods: [] },
    }),
    /非空数组/,
  );
  assert.throws(
    () => h.registerAdapter('duplicate-methods', {
      ...echoAdapter,
      account: { env: () => ({}), methods: [{ id: 'login', name: 'A', login: ['true'] }, { id: 'login', name: 'B', login: ['true'] }] },
    }),
    /id 重复：login/,
  );
  assert.ok(!h.instances.adapters().some(({ name }) => ['legacy-account', 'empty-methods', 'duplicate-methods'].includes(name)));
  const dispose = h.registerAdapter('valid-account', {
    ...echoAdapter, account: { env: () => ({}), methods: [{ id: 'login', name: 'Login', login: ['true'] }] },
  });
  assert.ok(h.instances.adapters().some(({ name }) => name === 'valid-account'));
  dispose();
});

test('a plugin that declares an account outside the contract fails to start with the reason', async (t) => {
  const h = await testHost();
  t.after(() => h.close());
  const { echoAdapter } = await import('./fixtures/echo-adapter.ts');
  await h.host.runtime.load({
    name: 'legacy-account-plugin',
    start(ctx) {
      ctx.implement('adapter', { name: 'legacy-account', adapter: {
        ...echoAdapter, account: { env: () => ({}), credentialFile: () => '' },
      } as never });
    },
  });
  const info = h.host.runtime.list().find(({ name }) => name === 'legacy-account-plugin');
  assert.equal(info?.state, 'failed');
  assert.match(info?.error ?? '', /账号声明不合契约.*旧的单登录写法/);
  assert.ok(!h.instances.adapters().some(({ name }) => name === 'legacy-account'));
});
