import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { commandShim } from './fixtures/command-shim.ts';
import { plainFetch, testHost } from './helpers.ts';

const post = { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' };

test('local client status is same-origin only, distinguishes failure from sign-out and reads no usage', async t => {
  const h = await testHost();
  t.after(() => h.close());
  const bin = join(h.home, 'bin');
  mkdirSync(bin);
  const previous = process.env;
  const trace = join(h.home, 'requests.log');
  process.env = { ...previous, PATH: bin + delimiter + previous.PATH, HOSTLET_TEST_KIMI_TRACE: trace };
  t.after(() => { process.env = previous; });
  const command = (name: string, args: string, body: string) => {
    const file = join(bin, name + '.mjs');
    writeFileSync(file, `if (process.argv.slice(2).join(' ') !== ${JSON.stringify(args)}) process.exit(2);\n${body}`);
    commandShim(bin, name, [file]);
  };
  command('codex', 'login status', 'console.error("Logged in using ChatGPT");');
  command('claude', 'auth status --json', 'console.log(JSON.stringify({ loggedIn: false })); process.exitCode = 1;');
  command('agy', 'login --status', 'console.error("Error: not signed in"); process.exitCode = 1;');
  const list = '--standalone auth list --format json';
  command('opencode', list, 'console.log(JSON.stringify([{ id: "test", connections: [{ type: "credential", id: "one" }] }]));');
  commandShim(bin, 'kimi', [fileURLToPath(new URL('./fake-kimi-quota.ts', import.meta.url))]);
  const url = h.host.url + '/api/adapters/';
  const check = async (name: string, expected: boolean | null) => {
    const response = await fetch(url + name + '/login/status', post);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { loggedIn: expected }, name);
  };
  for (const path of ['codex/login/status', 'codex/login']) {
    assert.equal((await plainFetch(url + path, post)).status, 403);
    assert.equal((await fetch(url + path, { ...post, headers: { origin: 'https://example.com' } })).status, 403);
  }
  await check('codex', true);
  await check('claude', false);
  await check('opencode', true);
  // Native auth switch can keep multiple valid credentials for the same integration.
  command('opencode', list, 'console.log(JSON.stringify([{ id: "test", connections: [{ type: "credential", id: "one" }, { type: "credential", id: "two" }] }]));');
  await check('opencode', true);
  await check('agy', false);
  await check('echo', null);
  await check('kimi', true);
  assert.deepEqual(readFileSync(trace, 'utf8').match(/\/api\/[^\s]+/g), ['/api/v1/auth']);
  command('codex', 'login status', 'console.error("Not logged in"); process.exitCode = 1;');
  await check('codex', false);
  command('agy', 'login --status', 'console.error("private diagnostic"); process.exitCode = 1;');
  command('claude', 'auth status --json', 'console.log("bad json");');
  command('opencode', list, 'console.log(JSON.stringify([{ id: "test", connections: [{ type: "credential" }] }]));');
  await check('agy', null);
  await check('claude', null);
  await check('opencode', null);
  assert.deepEqual(await (await fetch(h.host.url + '/api/keys')).json(), []);
});

test('the adapter registration owns installation and native login never allocates or reuses a managed profile', async t => {
  const h = await testHost();
  t.after(() => h.close());
  const { url, runtime } = h.host;
  const calls: { argv: string[]; cwd: string; env: NodeJS.ProcessEnv; browser: boolean }[] = [];
  const terminal = runtime.get('terminal');
  const original = terminal.command;
  t.after(() => { terminal.command = original; });
  terminal.command = (argv, cwd, env, observe) => {
    calls.push({ argv, cwd, env, browser: !!observe });
    return { path: '/term/' + calls.length, exited: new Promise(() => {}), async close() {} };
  };
  const base = url + '/api/adapters';
  const logIn = async (path: string) => {
    const response = await fetch(url + path, post);
    assert.equal(response.status, 200);
    return (await response.json()).path;
  };
  const rows = await (await fetch(base)).json();
  const codex = rows.find((a: {name: string}) => a.name === 'codex');
  assert.equal(codex.plugin, 'adapter-codex');
  assert.equal(codex.capabilities.localLogin, true);
  assert.equal('loggedIn' in codex.detected, false);
  assert.equal((await fetch(base + '/echo/login', post)).status, 409);
  assert.equal(await logIn('/api/adapters/codex/login'), '/term/1');
  assert.equal(await logIn('/api/adapters/codex/login'), '/term/1');
  assert.deepEqual(calls[0].argv, ['codex', 'login']);
  assert.equal(calls[0].cwd, homedir());
  assert.equal('CODEX_HOME' in calls[0].env, false);
  assert.equal(calls[0].browser, true);
  assert.deepEqual(await (await fetch(url + '/api/keys')).json(), []);
  const account = await runtime.get('entry').invoke('keys.account_add', { adapter: 'codex', name: 'Other' }) as {id: string};
  assert.equal(await logIn('/api/keys/' + account.id + '/login'), '/term/2');
  assert.ok(calls[1].env.CODEX_HOME);
  assert.notDeepEqual(calls[1].argv, calls[0].argv);
});
