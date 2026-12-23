import assert from 'node:assert/strict';
import { chmodSync, copyFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { basename, dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { ConfigField } from '../src/core/config-schema.ts';
import type { Member } from '../src/core/types.ts';
import { commandLine, commandText } from '../packages/adapter-kit/src/command.ts';
import { acpClientPlugin } from '@hostlet/adapter-kit';
import * as sdk from '../src/sdk/index.ts';
import { mention, testDirectory, testHost, until } from './helpers.ts';

if (process.env.HOSTLET_MEMBER_OPTIONS_TEST_PORT) process.env.HOSTLET_PORT = process.env.HOSTLET_MEMBER_OPTIONS_TEST_PORT;

type Host = Awaited<ReturnType<typeof testHost>>;
const fixture = fileURLToPath(new URL('./fixtures/member-options.ts', import.meta.url));
const command = (mode: string) => `"${process.execPath}" "${fixture}" ${mode}`;

function request(host: Host, path: string, init?: RequestInit) {
  const headers = new Headers(init?.headers);
  headers.set('connection', 'close'); // The fixed-port run replaces the host after each test.
  return fetch(host.host.url + path, { ...init, headers });
}

async function json<T>(host: Host, path: string, body?: object, method = 'POST'): Promise<T> {
  const response = await request(host, path, body ? { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {});
  assert.equal(response.status, 200, path);
  return await response.json() as T;
}

const form = (host: Host, adapter: string, query = '') => json<ConfigField[]>(host, `/api/adapters/${adapter}/options${query}`);
const save = (host: Host, member: Pick<Member, 'name' | 'adapter'> & Partial<Member>) => {
  const { kind: _kind, ...input } = member;
  return json<Member>(host, '/api/members', input);
};

async function reply(host: Host, member: Member, text = 'Hello') {
  const { id } = await json<{ id: string }>(host, '/api/topics', { title: member.name });
  await json(host, `/api/topics/${id}/messages`, { content: `${mention(member.handle)}\n${text}` });
  await until(() => host.a2a.turns(id)[0]?.status === 'completed', `${member.handle} to reply`);
  const turn = host.a2a.turns(id)[0]!;
  return { id, model: turn.model, content: host.messages.stored(turn.replyId)!.content };
}

test('key model fields survive catalog failures and empty results and accept a hand-entered model', async (t) => {
  const host = await testHost();
  t.after(() => host.close());
  let state: 'fail' | 'empty' | 'ready' = 'fail';
  const apiKey = 'member-options-test-key';
  const vendor = createServer((req, res) => {
    assert.equal(req.url, '/v1/models');
    assert.equal(req.headers.authorization, `Bearer ${apiKey}`);
    const data = state === 'ready' ? [{ id: 'catalog/one', context_length: 131072 }] : [];
    res.writeHead(state === 'fail' ? 503 : 200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(state === 'fail' ? { error: `catalog maintenance (${apiKey})` } : { data }));
  });
  t.after(() => { vendor.closeAllConnections(); vendor.close(); });
  await new Promise<void>((resolve) => vendor.listen(0, '127.0.0.1', resolve));
  const endpoint = `http://127.0.0.1:${(vendor.address() as { port: number }).port}/v1`;
  const key = (await json<{ id: string }>(host, '/api/keys', { name: 'Fixture key', protocol: 'openai', endpoint, apiKey })).id;
  const getFields = () => form(host, 'echo', `?key=${key}&fresh=1`);
  const failed = await getFields();
  const model = failed.find((option) => option.key === 'model')!;
  assert.equal(model.kind, 'string');
  assert.match(String(model.error), /503.*catalog maintenance/);
  assert.ok(!String(model.error).includes(apiKey));
  assert.equal(failed.find((option) => option.key === 'contextWindow')?.kind, 'string');
  const probe = await request(host, `/api/keys/${key}/models`);
  assert.equal(probe.status, 400);
  const problem = await probe.text();
  assert.match(problem, /503.*catalog maintenance/);
  assert.ok(!problem.includes(apiKey));

  state = 'empty';
  const empty = (await getFields()).find(({ key }) => key === 'model')!;
  assert.equal(empty.kind, 'string');
  assert.equal(empty.error, undefined);
  assert.deepEqual(empty.suggestions?.map(({ value }) => value), ['']);
  const member = await save(host, { name: 'Manual', adapter: 'echo', key, options: { model: 'custom/model', contextWindow: '98304' } });
  assert.match((await reply(host, member, '!key')).content, /custom\/model 98304/);
  const inherited = await save(host, { name: 'Default window', adapter: 'echo', key, options: { model: 'custom/model' } });
  assert.match((await reply(host, inherited, '!key')).content, /custom\/model 默认/);

  state = 'ready';
  const refreshed = (await getFields()).find(({ key }) => key === 'model')!;
  assert.deepEqual(refreshed.suggestions?.slice(1).map(({ value, fill }) => [value, fill]), [['catalog/one', { contextWindow: '131072' }]]);
  const stored = (await json<Member[]>(host, '/api/members')).find(({ id }) => id === member.id)!;
  assert.deepEqual(stored.options, member.options);
});

test('the editable ACP command keeps each argument when a member adds an option', () => {
  const parts = [String.raw`C:\Program Files\client.exe`, '', 'two words', `say "it's ready"`, 'ends in a backslash \\'];
  assert.deepEqual(commandLine(commandText(parts) + ' --more', ''), [...parts, '--more']);
  assert.deepEqual(commandLine(`"first""second" 'third'`, ''), ['first', 'second', 'third']);
});

test('ACP trims a hand-entered model ID and passes other choices unchanged', async (t) => {
  const dir = testDirectory('ACP client with spaces ');
  const bin = join(dir, 'Node With Spaces');
  symlinkSync(dirname(process.execPath), bin, process.platform === 'win32' ? 'junction' : 'dir');
  const executable = join(bin, basename(process.execPath));
  const script = join(dir, 'member options.ts');
  copyFileSync(fixture, script);
  const client = (id: string, mode: string) => acpClientPlugin(sdk, {
    id, title: 'Fixture ACP', command: executable, args: [script, mode],
    keys: { protocols: ['openai'] },
    prepare: ({ model }) => ({ model }),
    modelWindows: async () => new Map([['catalog/one', 65536]]),
  }, 'Fixture for member forms');
  const host = await testHost(undefined, [client('fixture-options', 'local'), client('fixture-options-failed', 'failed')]);
  t.after(() => host.close());
  const options = await form(host, 'fixture-options');
  const shown = options.find(({ key }) => key === 'command')!.default;
  assert.equal(shown, `"${executable}" "${script}" local`);
  const model = options.find(({ key }) => key === 'engine')!;
  assert.equal(model.kind, 'string');
  assert.deepEqual(model.suggestions?.map(({ value }) => value), ['', 'catalog/one']);
  assert.equal(model.suggestions?.[1]?.fill?.contextWindow, '65536');
  assert.equal(options.find(({ key }) => key === 'contextWindow')?.readonly, true);
  const effort = options.find(({ key }) => key === 'effort')!;
  assert.equal(effort.kind, 'select');
  assert.deepEqual(effort.options?.map(({ value }) => value), ['', 'low', ' high ']);
  const member = await save(host, { name: 'ACP', adapter: 'fixture-options', options: { engine: ' \tcustom/engine \n', effort: ' high ' } });
  const turn = await reply(host, member);
  assert.equal(turn.model, 'custom/engine');
  assert.deepEqual(JSON.parse(turn.content), { changes: [['engine', 'custom/engine'], ['effort', ' high ']] });

  const savedDefault = await save(host, { name: 'Saved default', adapter: 'fixture-options', options: { command: shown } });
  assert.deepEqual(JSON.parse((await reply(host, savedDefault)).content), { changes: [] });
  const overridden = await save(host, {
    name: 'Override', adapter: 'fixture-options-failed', options: { command: `'${executable}' "${script}" local` },
  });
  assert.deepEqual(JSON.parse((await reply(host, overridden)).content), { changes: [] });

  const failed = await request(host, '/api/adapters/fixture-options-failed/options?fresh=1');
  assert.equal(failed.status, 400);
  assert.match(await failed.text(), /fixture could not open a session/);

  const vendor = createServer((_req, res) => {
    res.writeHead(503);
    res.end('fixture key catalog unavailable');
  });
  t.after(() => { vendor.closeAllConnections(); vendor.close(); });
  await new Promise<void>((resolve) => vendor.listen(0, '127.0.0.1', resolve));
  const endpoint = `http://127.0.0.1:${(vendor.address() as { port: number }).port}/v1`;
  const key = (await json<{ id: string }>(host, '/api/keys', { name: 'ACP key', protocol: 'openai', endpoint, apiKey: 'acp-form-secret' })).id;
  const keyed = await form(host, 'fixture-options', `?key=${key}`);
  assert.deepEqual(keyed.map(({ key }) => key), ['command', 'model', 'contextWindow', 'effort', 'handoffAt', 'env']);
  assert.match(String(keyed.find(({ key }) => key === 'model')!.error), /503.*fixture key catalog unavailable/);
  const failedKeyed = await form(host, 'fixture-options-failed', `?key=${key}`);
  assert.deepEqual(failedKeyed.map(({ key }) => key), ['command', 'model', 'contextWindow', 'handoffAt', 'env']);
  const modelError = String(failedKeyed.find(({ key }) => key === 'model')!.error);
  assert.match(modelError, /503.*fixture key catalog unavailable/);
  assert.match(modelError, /fixture could not open a session/);
});

test('OpenCode uses its mapped model for both typed IDs and saved prefixed IDs', async (t) => {
  const host = await testHost();
  t.after(() => host.close());
  const key = (await json<{ id: string }>(host, '/api/keys', { name: 'Fixture key', protocol: 'openai', apiKey: 'fixture' })).id;
  for (const model of ['vendor/manual', 'hostlet/vendor/old']) {
    const old = model.endsWith('old');
    const member = await save(host, { name: old ? 'Old' : 'Typed', adapter: 'opencode', key,
      options: { command: command('opencode'), model, ...(old ? { contextWindow: '256000' } : {}) } });
    const turn = await reply(host, member);
    const id = model.replace(/^hostlet\//, '');
    const configured = 'hostlet/' + id;
    assert.equal(turn.model, configured);
    assert.deepEqual(JSON.parse(turn.content), { changes: [['model', configured]], configured, ids: [id] });
    assert.equal(host.members.get(member.id)?.options.model, model);
  }
});

test('Kimi applies a context override only in key mode and otherwise uses its own window', async (t) => {
  const previous = process.env.KIMI_MODEL_MAX_CONTEXT_SIZE;
  delete process.env.KIMI_MODEL_MAX_CONTEXT_SIZE;
  t.after(() => {
    if (previous !== undefined) process.env.KIMI_MODEL_MAX_CONTEXT_SIZE = previous;
  });
  const host = await testHost();
  t.after(() => host.close());
  const key = (await json<{ id: string }>(host, '/api/keys', { name: 'Kimi key', protocol: 'openai', apiKey: 'fixture' })).id;
  const cases = [
    { name: 'Kimi sign-in', options: { contextWindow: '43879' }, sent: null, contextSize: undefined },
    { name: 'Kimi key default', key, options: { model: 'kimimodel' }, sent: null, contextSize: 262144 },
    { name: 'Kimi key override', key, options: { model: 'kimimodel', contextWindow: '43879' }, sent: '43879', contextSize: 43879 },
  ];
  for (const { name, key: keyId, options, sent, contextSize } of cases) {
    const member = await save(host, { name, adapter: 'kimi', key: keyId, options: { command: command('kimi'), ...options } });
    const turn = await reply(host, member);
    assert.equal(JSON.parse(turn.content).window, sent, name);
    assert.equal(host.a2a.turns(turn.id)[0]?.usage?.contextSize, contextSize, name);
  }
});

test('Claude trims a hand-entered model ID for the first and continued turns', async (t) => {
  const binDir = testDirectory('claude-path-');
  if (process.platform === 'win32') {
    writeFileSync(join(binDir, 'claude.cmd'), `@echo off\r\n"${process.execPath}" "${fixture}" claude %*\r\n`);
  } else {
    const quoted = [process.execPath, fixture, 'claude'].map((arg) => "'" + arg.replaceAll("'", "'\\''") + "'").join(' ');
    const bin = join(binDir, 'claude');
    writeFileSync(bin, `#!/bin/sh\nexec ${quoted} "$@"\n`);
    chmodSync(bin, 0o755);
  }
  const previousPath = process.env.PATH;
  const sep = process.platform === 'win32' ? ';' : ':';
  process.env.PATH = `${binDir}${previousPath ? `${sep}${previousPath}` : ''}`;
  t.after(() => {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
  });

  const host = await testHost();
  t.after(() => host.close());
  const options = await form(host, 'claude');
  const model = options.find(({ key }) => key === 'model')!;
  assert.equal(model.kind, 'string');
  assert.equal(model.error, undefined);
  assert.deepEqual(model.suggestions?.map(({ value }) => value), ['', 'sonnet', 'claude-fable-5-2[1m]', 'opus', 'haiku']);
  assert.equal(options.find(({ key }) => key === 'contextWindow')?.readonly, true);
  const member = await save(host, { name: 'Claude', adapter: 'claude', options: { command: command('claude'), model: ' \tcustom-claude-id \n' } });
  const { id } = await reply(host, member);
  await json(host, `/api/topics/${id}/messages`, { content: `${mention(member.handle)}\nContinue` });
  const completed = () => host.a2a.turns(id).filter((turn) => turn.status === 'completed');
  await until(() => completed().length === 2, 'Claude to complete the continued turn');
  for (const turn of completed()) {
    assert.equal(turn.model, 'custom-claude-id');
    assert.equal(host.messages.get(turn.replyId)!.content, 'custom-claude-id');
  }
});

test('handoff inherits the selected client template, with a fixed fallback and an explicit zero override', async (t) => {
  const host = await testHost();
  t.after(() => host.close());
  const threshold = async () => (await form(host, 'echo')).find(({ key }) => key === 'handoffAt')!;
  const { kind, unit, default: fallback, inherited, label, description } = await threshold();
  assert.deepEqual([kind, unit, fallback, inherited], ['number', 'percent', undefined, 0.85]);
  assert.equal(label, '自动封存会话比例');
  assert.match(String(description), /封存当前会话.*0% 关闭/);
  host.config.set('settings', 'host.lang', 'en');
  assert.equal((await threshold()).label, 'Auto-seal session threshold');
  host.config.set('settings', 'host.lang', 'zh');
  const echo = host.instances.adapters().find((client) => client.name === 'echo')!.adapter;
  const setTemplate = (value: number) => host.registerAdapter('template-client', {
    ...echo, memberTemplate: { name: 'Template client', options: { handoffAt: value } },
  });
  const release = setTemplate(0.5);
  const clientThreshold = async () => (await form(host, 'template-client')).find(({ key }) => key === 'handoffAt')!;
  assert.equal((await clientThreshold()).inherited, 0.5);
  let member = await save(host, { name: 'Threshold', adapter: 'template-client', options: { handoffAt: 0 } });

  const participantMark = async (topicId: string, memberId: string) => {
    const rows = (await (await fetch(`${host.host.url}/api/topics/${topicId}/participants`)).json()) as { memberId: string; contextMark?: { at: number; note: string } }[];
    return rows.find((r) => r.memberId === memberId)?.contextMark;
  };
  const thresholdReached = async (expected: boolean, expectedMark?: { at: number; note: string }) => {
    const topic = (await reply(host, member, '!context 60 100')).id;
    const sealed = () => host.instances.sessionEnds(topic).some((end) => end.memberId === member.id && end.reason === 'threshold');
    if (expected) await until(sealed, 'an inherited threshold to seal the session');
    else assert.equal(sealed(), false);
    assert.equal(host.a2a.turns(topic).length, 1, 'sealing runs no extra turn');
    assert.deepEqual(await participantMark(topic, member.id), expectedMark);
    return topic;
  };
  await thresholdReached(false, undefined);
  member = await save(host, { ...member, options: { handoffAt: '0' } });
  await thresholdReached(false, undefined);
  member = await save(host, { ...member, options: { handoffAt: '' } });
  await thresholdReached(true, { at: 50, note: '（到 50% 自动封存）' });
  member = await json<Member>(host, '/api/members', { id: member.id, options: { handoffAt: null } });
  assert.equal(Object.hasOwn(member.options, 'handoffAt'), false);
  const activeTopic = await thresholdReached(true, { at: 50, note: '（到 50% 自动封存）' });
  host.config.set('settings', 'host.lang', 'en');
  assert.deepEqual(await participantMark(activeTopic, member.id), { at: 50, note: ' (auto-seal at 50%)' });
  host.config.set('settings', 'host.lang', 'zh');
  const releaseDisabled = setTemplate(0);
  assert.equal((await clientThreshold()).inherited, 0);
  await thresholdReached(false, undefined);
  releaseDisabled();
  assert.deepEqual(await participantMark(activeTopic, member.id), { at: 50, note: '（到 50% 自动封存）' });
  assert.equal((await fetch(`${host.host.url}/api/plugins/handoff/switch`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'disable' }) })).status, 200);
  assert.equal(await participantMark(activeTopic, member.id), undefined);
  release();
});

test('adapter options cache per credential, deduplicate in-flight probes, skip error fields, and refresh on fresh=1', async (t) => {
  let calls = 0;
  let version = 1;
  let failField = false;
  let releaseProbe: (() => void) | undefined;
  const probePlugin: sdk.Plugin = {
    name: 'fixture-options-cache',
    start(ctx) {
      ctx.implement('key-provider', { prefix: 'acct_', resolve(id) {
        if (id === 'acct_a') return { adapter: 'cache-probe', env: { ACCOUNT: 'alpha' } };
        if (id === 'acct_b') return { adapter: 'cache-probe', env: { ACCOUNT: 'beta' } };
      } });
      ctx.implement('adapter', { name: 'cache-probe', adapter: {
        title: 'Cache Probe',
        protocols: ['openai'],
        account: {
          env: (dir) => ({ ACCOUNT: dir }),
          methods: [{ id: 'login', name: 'Login', login: ['true'] }],
        },
        applies: { tools: 'restart', prompt: 'restart', model: 'restart', options: 'restart' },
        async options(_fresh, key, env) {
          calls++;
          if (releaseProbe) {
            await new Promise<void>((resolve) => {
              const done = releaseProbe!;
              releaseProbe = undefined;
              setTimeout(() => { done(); resolve(); }, 40);
            });
          }
          const tag = env?.ACCOUNT ?? `${key?.protocol ?? 'default'}:${key?.endpoint ?? ''}`;
          return [{
            key: 'model', label: 'Model', kind: 'string', default: '',
            suggestions: [{ value: `${tag}-v${version}`, label: `${tag}-v${version}` }],
            ...(failField ? { error: 'temporary catalog failure' } : {}),
          }];
        },
        open() { throw new Error('unused'); },
      } });
    },
  };
  const host = await testHost(undefined, [probePlugin]);
  t.after(() => host.close());

  // Concurrent calls for the same managed account share one in-flight probe and populate cache.
  releaseProbe = () => {};
  const [firstA, secondA] = await Promise.all([
    form(host, 'cache-probe', '?key=acct_a'),
    form(host, 'cache-probe', '?key=acct_a'),
  ]);
  assert.equal(calls, 1);
  assert.equal(firstA.find((f) => f.key === 'model')?.suggestions?.[0]?.value, 'alpha-v1');
  assert.equal(secondA.find((f) => f.key === 'model')?.suggestions?.[0]?.value, 'alpha-v1');

  // Subsequent non-fresh call hits cache; another account gets its own cache slot.
  version = 2;
  const cachedA = await form(host, 'cache-probe', '?key=acct_a');
  assert.equal(calls, 1);
  assert.equal(cachedA.find((f) => f.key === 'model')?.suggestions?.[0]?.value, 'alpha-v1');

  const firstB = await form(host, 'cache-probe', '?key=acct_b');
  assert.equal(calls, 2);
  assert.equal(firstB.find((f) => f.key === 'model')?.suggestions?.[0]?.value, 'beta-v2');

  // fresh=1 bypasses and updates cache for that account.
  const freshA = await form(host, 'cache-probe', '?key=acct_a&fresh=1');
  assert.equal(calls, 3);
  assert.equal(freshA.find((f) => f.key === 'model')?.suggestions?.[0]?.value, 'alpha-v2');
  const recachedA = await form(host, 'cache-probe', '?key=acct_a');
  assert.equal(calls, 3);
  assert.equal(recachedA.find((f) => f.key === 'model')?.suggestions?.[0]?.value, 'alpha-v2');

  // Responses with field-level errors are not cached.
  failField = true;
  version = 3;
  const errored = await form(host, 'cache-probe', '?key=acct_a&fresh=1');
  assert.equal(calls, 4);
  assert.equal(errored.find((f) => f.key === 'model')?.error, 'temporary catalog failure');
  failField = false;
  const recovered = await form(host, 'cache-probe', '?key=acct_a');
  assert.equal(calls, 4); // Still has the clean v2 cache from before the error
  assert.equal(recovered.find((f) => f.key === 'model')?.suggestions?.[0]?.value, 'alpha-v2');

  // Uncached account receiving an error does not poison the cache.
  failField = true;
  const defaultErr = await form(host, 'cache-probe');
  assert.equal(calls, 5);
  assert.equal(defaultErr.find((f) => f.key === 'model')?.error, 'temporary catalog failure');
  failField = false;
  const defaultOk = await form(host, 'cache-probe');
  assert.equal(calls, 6);
  assert.equal(defaultOk.find((f) => f.key === 'model')?.error, undefined);

  // API key options cache per key configuration and invalidate when the key endpoint changes.
  const key = (await json<{ id: string }>(host, '/api/keys', { name: 'Key', protocol: 'openai', endpoint: 'http://127.0.0.1:1/v1', apiKey: 'secret-1' })).id;
  await form(host, 'cache-probe', `?key=${key}`);
  await form(host, 'cache-probe', `?key=${key}`);
  assert.equal(calls, 7);
  await json(host, '/api/keys', { id: key, name: 'Key', protocol: 'openai', endpoint: 'http://127.0.0.1:2/v1', apiKey: 'secret-1' });
  const afterEdit = await form(host, 'cache-probe', `?key=${key}`);
  assert.equal(calls, 8);
  assert.match(String(afterEdit.find((f) => f.key === 'model')?.suggestions?.[0]?.value), /127\.0\.0\.1:2/);
});

test('concurrent cold reads for two different accounts share the same adapter cache map', async (t) => {
  const probed: string[] = [];
  const waiting: (() => void)[] = [];
  const probePlugin: sdk.Plugin = {
    name: 'fixture-options-concurrent-cold',
    start(ctx) {
      ctx.implement('key-provider', { prefix: 'cold_', resolve(id) {
        if (id === 'cold_a' || id === 'cold_b') return { adapter: 'cold-probe', env: { ACCOUNT: id } };
      } });
      ctx.implement('adapter', { name: 'cold-probe', adapter: {
        title: 'Cold Probe',
        account: { env: (dir) => ({ ACCOUNT: dir }), methods: [{ id: 'login', name: 'Login', login: ['true'] }] },
        applies: { tools: 'restart', prompt: 'restart', model: 'restart', options: 'restart' },
        async options(_fresh, _key, env) {
          const account = env?.ACCOUNT ?? 'default';
          probed.push(account);
          if (probed.length <= 2) {
            await new Promise<void>((resolve) => {
              waiting.push(resolve);
              if (waiting.length === 2) waiting.forEach((release) => release());
            });
          }
          return [{
            key: 'model', label: 'Model', kind: 'string', default: '',
            suggestions: [{ value: account, label: account }],
          }];
        },
        open() { throw new Error('unused'); },
      } });
    },
  };
  const host = await testHost(undefined, [probePlugin]);
  t.after(() => host.close());

  const [a1, b1] = await Promise.all([
    form(host, 'cold-probe', '?key=cold_a'),
    form(host, 'cold-probe', '?key=cold_b'),
  ]);
  assert.equal(a1.find((f) => f.key === 'model')?.suggestions?.[0]?.value, 'cold_a');
  assert.equal(b1.find((f) => f.key === 'model')?.suggestions?.[0]?.value, 'cold_b');
  const a2 = await form(host, 'cold-probe', '?key=cold_a');
  const b2 = await form(host, 'cold-probe', '?key=cold_b');
  assert.equal(a2.find((f) => f.key === 'model')?.suggestions?.[0]?.value, 'cold_a');
  assert.equal(b2.find((f) => f.key === 'model')?.suggestions?.[0]?.value, 'cold_b');
  assert.equal(probed.length, 2);
});
