import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { Socket } from 'node:net';
import { delimiter, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { openHome } from '../src/core/home.ts';
import { opencodeAdapterPlugin, planLogout, planSignedIn } from '../src/plugins/adapter-opencode/index.ts';
import { testDirectory, testHost } from './helpers.ts';

// Keep even a regressed factory away from the owner's CLI. The log survives a swallowed probe error.
function fakeOpencode() {
  const path = process.env.PATH;
  const bin = testDirectory('opencode-bin-');
  const log = join(bin, 'calls');
  const install = (version: string) => {
    if (process.platform === 'win32') {
      writeFileSync(join(bin, 'opencode.cmd'), `@echo off\r\n>>"%~dp0calls" echo %*\r\necho ${version}\r\n`);
    } else {
      writeFileSync(join(bin, 'opencode'), `#!/bin/sh
echo "$*" >> "${log}"
if [ "$*" = "--version" ]; then echo "${version}"; exit 0; fi
if [ "$*" = "--standalone auth list --format json" ] && [ "$OPENCODE_DISABLE_MODELS_FETCH" = 1 ]; then
  : > "$OPENCODE_DB" && echo '[]'
  exit $?
fi
exit 1
`, { mode: 0o755 });
    }
  };
  install('opencode v2.5.1');
  process.env.PATH = [bin, path].join(delimiter);
  return { bin, install, calls: () => existsSync(log) ? readFileSync(log, 'utf8').trim().split(/\r?\n/) : [] };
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

test('OpenCode exposes its account method statically and skips model downloads on account operations', { skip: process.platform === 'win32' }, async (t) => {
  isolatePath(t);
  const cli = fakeOpencode();
  const h = await testHost();
  t.after(() => h.close());
  // Keep discovery from launching unrelated installed clients.
  writeFileSync(join(cli.bin, 'which'), '#!/bin/sh\n[ -x "${0%/*}/$1" ] && echo "${0%/*}/$1"\n', { mode: 0o755 });
  process.env.PATH = cli.bin;
  const find = async (path: string) => {
    const response = await fetch(h.host.url + path);
    assert.equal(response.status, 200);
    return (await response.json()).find((row: { name: string }) => row.name === 'opencode');
  };
  const add = () => fetch(h.host.url + '/api/keys/accounts', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ adapter: 'opencode', name: 'Plan', method: 'google-ai-plan' }),
  });

  // Listing keys stays completely offline; account client discovery only runs standard detect (--version).
  assert.equal((await fetch(h.host.url + '/api/keys')).status, 200);
  assert.deepEqual(cli.calls(), []);
  const catalog = await find('/api/keys/accounts/clients');
  assert.equal(catalog.methods[0].id, 'google-ai-plan');
  assert.deepEqual(cli.calls(), ['--version']);

  // Adapter discovery exposes account statically and only runs detect (--version), never standalone auth probes.
  const adapter = await find('/api/adapters');
  assert.equal(adapter.capabilities.account, true);
  assert.deepEqual(adapter.capabilities.accountMethods, catalog.methods);
  assert.equal(adapter.detected.version, 'opencode v2.5.1');
  assert.deepEqual(cli.calls(), ['--version', '--version']);

  // Only explicit creation primes the account database and checks its sign-in state, both with model downloads disabled.
  const created = await add();
  assert.equal(created.status, 200);
  assert.equal((await created.json()).loggedIn, false);
  const list = '--standalone auth list --format json';
  assert.deepEqual(cli.calls(), ['--version', '--version', list, list]);
});

test('the plan sign-in reads only a well-formed auth list', () => {
  const list = (connections: object[]) => JSON.stringify([{ id: 'google-ai-plan', connections }]);
  assert.equal(planSignedIn(list([{ type: 'credential', id: 'cred_1' }])), true);
  assert.equal(planSignedIn(list([{ type: 'env', name: 'GOOGLE_KEY' }])), false);
  assert.equal(planSignedIn(list([])), false);
  assert.equal(planSignedIn('[]'), false);
  assert.equal(planSignedIn(JSON.stringify([{ id: 'other', connections: [{ type: 'credential', id: 'x' }] }])), false);
  // A body that is not a list is an unknown state: callers must not read it as signed out.
  assert.throws(() => planSignedIn('{}'), /不是列表/);
  assert.throws(() => planSignedIn('not json'));
  // A list with a non-object row, or a plan row without connections, is also unknown rather than signed out.
  assert.throws(() => planSignedIn('["google-ai-plan"]'), /无效条目/);
  assert.throws(() => planSignedIn(JSON.stringify([{ connections: [] }])), /无效条目/);
  assert.throws(() => planSignedIn(JSON.stringify([{ id: 'google-ai-plan' }])), /缺少 connections/);
  // Malformed connections are unknown too: no type, a credential without an id, or an env entry without a name.
  assert.throws(() => planSignedIn(list([{}])), /无效连接/);
  assert.throws(() => planSignedIn(list([{ type: 'credential' }])), /缺少 ID/);
  assert.throws(() => planSignedIn(list([{ type: 'env' }])), /缺少变量名/);
  // An unknown connection type, or more than one credential, leaves no unique target: unknown, not signed out.
  assert.throws(() => planSignedIn(list([{ type: 'wellknown', name: 'x' }])), /无法识别的连接类型/);
  assert.throws(() => planSignedIn(list([{ type: 'credential', id: 'a' }, { type: 'credential', id: 'b' }])), /无法唯一确定/);
  assert.equal(planSignedIn(list([{ type: 'env', name: 'GOOGLE_KEY' }, { type: 'credential', id: 'only' }])), true);
});

test('logout decides from the list at execution time', () => {
  const list = (connections: object[]) => JSON.stringify([{ id: 'google-ai-plan', connections }]);
  // A signed-out list yields no command, so the caller ends the logout as success without running a CLI logout.
  assert.equal(planLogout('[]'), undefined);
  assert.equal(planLogout(list([])), undefined);
  assert.equal(planLogout(list([{ type: 'env', name: 'GOOGLE_KEY' }])), undefined);
  // A single credential yields the command with its id.
  assert.deepEqual(planLogout(list([{ type: 'credential', id: 'cred_1' }])),
    ['opencode', '--standalone', 'auth', 'logout', 'google-ai-plan', 'cred_1']);
  // Unknown shapes and several credentials refuse before any CLI logout.
  assert.throws(() => planLogout('{}'), /不是列表/);
  assert.throws(() => planLogout(list([{ type: 'wellknown', name: 'x' }])), /无法识别的连接类型/);
  assert.throws(() => planLogout(list([{ type: 'credential', id: 'a' }, { type: 'credential', id: 'b' }])), /无法唯一确定/);
});
