import assert from 'node:assert/strict';
import { readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { ConfigField } from '../src/core/config-schema.ts';
import type { Member } from '../src/core/types.ts';
import { codexAdapter, codexAdapterPlugin } from '../src/plugins/adapter-codex/index.ts';
import { runSessionInit, testDirectory, testHost, until } from './helpers.ts';

type Host = Awaited<ReturnType<typeof testHost>>;
const script = fileURLToPath(new URL('./fake-codex-options.ts', import.meta.url));

function fixture(t: TestContext) {
  const directory = testDirectory('codex-options-');
  const state = join(directory, 'state.json');
  const trace = join(directory, 'trace.jsonl');
  const configure = (value: object) => writeFileSync(state, JSON.stringify(value));
  configure({});
  const args = [process.execPath, script, state, trace];
  return {
    configure,
    command: args.map((arg) => `"${arg}"`).join(' '),
    trace: () => readFileSync(trace, 'utf8').trim().split('\n').map((line) => JSON.parse(line)),
    installDefault() {
      const quoted = args.map((arg) => "'" + arg.replaceAll("'", "'\\''") + "'").join(' ');
      writeFileSync(join(directory, 'codex'), `#!/bin/sh\nexec ${quoted} "$@"\n`, { mode: 0o755 });
      const previous = process.env.PATH;
      process.env.PATH = directory;
      t.after(() => {
        if (previous === undefined) delete process.env.PATH;
        else process.env.PATH = previous;
      });
    },
  };
}

async function keyOf(host: Host, endpoint: string): Promise<string> {
  const response = await fetch(`${host.host.url}/api/keys`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Fixture Responses', protocol: 'openai-responses', endpoint, apiKey: 'fixture-key' }),
  });
  assert.equal(response.status, 200);
  return (await response.json()).id;
}

async function sendTurn(host: Host, topicId: string, member: Member) {
  const turns = () => host.a2a.turns(topicId, { memberId: member.id });
  const previous = turns().length;
  const response = await fetch(`${host.host.url}/api/topics/${topicId}/messages`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ content: 'Fixture prompt', targets: [member.id] }),
  });
  assert.equal(response.status, 200);
  await until(() => turns().length === previous + 1 && turns()[0]!.status !== 'running', 'Codex fixture turn to end');
  assert.equal(turns()[0]!.status, 'completed');
  return turns()[0]!.sessionId;
}

test('Codex disables analytics telemetry for managed app-server processes', async (t) => {
  const client = fixture(t);
  client.configure({ recordAnalytics: true });
  const host = await testHost();
  t.after(() => host.close());
  const topic = host.topics.create({ title: 'Codex analytics disabled' });
  const member = host.members.save({ name: 'Codex', handle: 'codex', adapter: 'codex', options: { command: client.command } });
  await sendTurn(host, topic.id, member);
  await host.instances.sessions(member.id, topic.dir);
  const inits = client.trace().filter((row) => row.method === 'initialize');
  assert.equal(inits.length, 2);
  assert.ok(inits.every((row) => row.analyticsDisabled === true));
});

const DESKTOP_SERVERS = ['computer-use', 'cua_repl', 'node_repl', 'codex_app'];

test('Codex keeps the owner\'s desktop-control servers and turn hook out of managed app-server processes', async (t) => {
  const client = fixture(t);
  client.configure({ recordAnalytics: true, recordDesktop: true });
  const host = await testHost();
  t.after(() => host.close());
  const topicId = host.topics.create({ title: 'Codex desktop control off' }).id;
  const member = host.members.save({ name: 'Codex', handle: 'codex', adapter: 'codex', options: { command: client.command } });
  const session = await sendTurn(host, topicId, member);
  await host.instances.stop({ topicId, memberId: member.id }, { force: false });
  assert.equal(await sendTurn(host, topicId, member), session);
  await host.instances.sessions(member.id, host.topics.get(topicId)!.dir);
  const trace = client.trace();
  const inits = trace.filter((row) => row.method === 'initialize');
  assert.equal(inits.length, 3);
  for (const { overrides } of inits) {
    for (const name of ['computer_use', 'browser_use', 'browser_use_external', 'in_app_browser']) assert.ok(overrides.includes(`features.${name}=false`), name);
    assert.ok(overrides.includes('notify=[]'));
    assert.ok(!overrides.some((value: string) => DESKTOP_SERVERS.some((name) => value.startsWith(`mcp_servers.${name}.`))), 'servers are turned off per thread, not at launch');
  }
  const threads = trace.filter((row) => row.method === 'thread/start' || row.method === 'thread/resume');
  assert.deepEqual(threads.map((row) => row.method), ['thread/start', 'thread/resume']);
  // Nothing in the loaded configuration: each server needs a placeholder transport to parse.
  const placeholders = Object.fromEntries(DESKTOP_SERVERS.flatMap((name) => [[`mcp_servers.${name}.command`, 'false'], [`mcp_servers.${name}.enabled`, false]]));
  for (const { desktop } of threads) assert.deepEqual(desktop, placeholders);
});

test('Codex turns off a desktop-control server the loaded configuration has without touching its transport', async (t) => {
  const client = fixture(t);
  client.configure({ recordDesktop: true, mcpServers: {
    node_repl: { url: 'http://127.0.0.1:1/mcp' },
    'computer-use': { command: 'SkyComputerUseClient', enabled: false },
  } });
  const host = await testHost();
  t.after(() => host.close());
  const topicId = host.topics.create({ title: 'Codex desktop control by loaded configuration' }).id;
  const member = host.members.save({ name: 'Codex', handle: 'codex', adapter: 'codex', options: { command: client.command } });
  await sendTurn(host, topicId, member);
  const { desktop } = client.trace().find((row) => row.method === 'thread/start')!;
  assert.deepEqual(desktop, {
    'mcp_servers.computer-use.enabled': false,
    'mcp_servers.cua_repl.command': 'false', 'mcp_servers.cua_repl.enabled': false,
    'mcp_servers.node_repl.enabled': false,
    'mcp_servers.codex_app.command': 'false', 'mcp_servers.codex_app.enabled': false,
  });
});

test('Codex replaces the Hostlet instructions in the original thread only on a prompt change', async (t) => {
  const client = fixture(t);
  const host = await testHost();
  t.after(() => host.close());
  const topic = host.topics.create({ title: 'Codex prompt changes' });
  const member = host.members.save({ name: 'Codex', handle: 'codex', adapter: 'codex', options: { command: client.command } });
  const persona = join(host.home, 'prompts', 'codex.md');
  writeFileSync(persona, 'First fixture persona');
  const session = await sendTurn(host, topic.id, member);
  writeFileSync(persona, 'Second fixture persona');
  assert.equal(await sendTurn(host, topic.id, member), session);
  assert.equal(await sendTurn(host, topic.id, member), session);
  await host.instances.stop({ topicId: topic.id, memberId: member.id }, { force: false });
  assert.equal(await sendTurn(host, topic.id, member), session);

  const trace = client.trace();
  assert.deepEqual(trace.map((row) => row.method), [
    'thread/start', 'turn/start', 'thread/resume', 'thread/inject_items', 'turn/start',
    'turn/start', 'thread/resume', 'turn/start',
  ]);
  const prompt = (await runSessionInit(host.host.runtime, { topicId: topic.id, member })).systemPrompt.join('\n\n');
  const { threadId, items } = trace[3].params;
  assert.equal(threadId, session);
  assert.equal(items.length, 1);
  assert.equal(items[0].role, 'developer');
  assert.ok(items[0].content[0].text.endsWith('\n\n' + prompt));
  assert.ok(prompt.includes('Second fixture persona'));
  assert.ok(!prompt.includes('First fixture persona'));
});

test('upgrading Codex refreshes an existing thread whose fingerprint already contains the current text', async (t) => {
  const client = fixture(t);
  const host = await testHost();
  t.after(() => host.close());
  const topic = host.topics.create({ title: 'Existing Codex fingerprint' });
  const member = host.members.save({ name: 'Codex', adapter: 'codex', options: { command: client.command } });
  const runtime = host.host.runtime;
  await runtime.unload(codexAdapterPlugin.name);
  await runtime.load({
    ...codexAdapterPlugin,
    start(ctx) { ctx.implement('adapter', { name: 'codex', adapter: codexAdapter }); },
  });
  const prompt = (await runSessionInit(runtime, { topicId: topic.id, member })).systemPrompt.join('\n\n');
  const session = await sendTurn(host, topic.id, member);
  await runtime.unload(codexAdapterPlugin.name);
  await runtime.load(codexAdapterPlugin);
  assert.equal(await sendTurn(host, topic.id, member), session);
  assert.equal(await sendTurn(host, topic.id, member), session);
  const trace = client.trace();
  assert.deepEqual(trace.map((row) => row.method), [
    'thread/start', 'turn/start', 'thread/resume', 'thread/inject_items', 'turn/start', 'turn/start',
  ]);
  assert.equal((await runSessionInit(runtime, { topicId: topic.id, member })).systemPrompt.join('\n\n'), prompt);
  assert.ok(trace[3].params.items[0].content[0].text.endsWith('\n\n' + prompt));
});

test('Codex installs Hostlet instructions on adoption and propagates an unsuccessful installation', async (t) => {
  const client = fixture(t);
  const host = await testHost();
  t.after(() => host.close());
  const topic = host.topics.create({ title: 'External Codex conversation' });
  const member = host.members.save({ name: 'Codex', adapter: 'codex', options: { command: client.command } });
  const session = 'fixture-codex-thread';
  client.configure({ rejectInstructions: true });
  await assert.rejects(host.instances.adopt(topic.id, member.id, session), /fixture rejected the instructions/);
  assert.ok(!host.instances.session(topic.id, member.id));
  assert.ok(!client.trace().some((row) => row.method === 'turn/start'));
  client.configure({});
  await host.instances.adopt(topic.id, member.id, session);
  assert.equal(await sendTurn(host, topic.id, member), session);
  const installs = client.trace().filter((row) => row.method === 'thread/inject_items');
  assert.equal(installs.length, 2);
  assert.ok(installs.every((row) => row.params.threadId === session));
});

test('Codex lists saved threads across pages without exposing the first prompt as a title', { skip: process.platform === 'win32' }, async (t) => {
  const fixtureCodex = fixture(t);
  const cwd = realpathSync(testDirectory('codex-project-'));
  const alias = join(testDirectory('codex-search-'), 'linked-project');
  symlinkSync(cwd, alias);
  fixtureCodex.configure({
    threadPages: {
      first: {
        data: [{ id: 'named', name: 'Saved thread', cwd, updatedAt: 1795966759 }],
        nextCursor: 'second',
      },
      second: {
        data: [{ id: 'unnamed', name: null, preview: 'original private prompt', cwd: alias, updatedAt: 1795966700 }],
        nextCursor: null,
      },
    },
  });
  const host = await testHost();
  t.after(() => host.close());
  const member = host.members.save({ name: 'Codex', adapter: 'codex', options: { command: fixtureCodex.command } });

  assert.deepEqual(await host.instances.sessions(member.id, alias), [
    { id: 'named', title: 'Saved thread', cwd, updatedAt: 1795966759000 },
    { id: 'unnamed', cwd: alias, updatedAt: 1795966700000 },
  ]);
  const params = { cwd: [alias, cwd], sourceKinds: ['cli', 'vscode', 'exec', 'appServer'], sortKey: 'updated_at', limit: 50 };
  assert.deepEqual(fixtureCodex.trace(), [
    { method: 'thread/list', params },
    { method: 'thread/list', params: { ...params, cursor: 'second' } },
  ]);
});

test('Codex declares the effective default model and provider-specific controls', { skip: process.platform === 'win32' }, async (t) => {
  const fixtureCodex = fixture(t);
  fixtureCodex.installDefault();
  const host = await testHost();
  t.after(() => host.close());
  let endpointModels = [{ id: 'gateway-known', context_window: 128000 }, { id: 'gateway-listed-only', context_window: 256000 }];
  const gateway = createServer((_request, response) => {
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ data: endpointModels }));
  });
  await new Promise<void>((resolve) => gateway.listen(0, '127.0.0.1', resolve));
  t.after(() => gateway.close());
  const address = gateway.address();
  assert.ok(address && typeof address === 'object');

  const fields = async (key?: string) => {
    const response = await fetch(`${host.host.url}/api/adapters/codex/options?fresh=1${key ? `&key=${key}` : ''}`);
    assert.equal(response.status, 200);
    const options: ConfigField[] = await response.json();
    return Object.fromEntries(options.map((option) => [option.key, option]));
  };
  const native = await fields();
  assert.equal(native.model!.kind, 'string');
  assert.deepEqual(native.model!.suggestions, [
    { value: '', label: '跟随 Codex 的默认（native）', fill: { contextWindow: '500000' }, allowedValues: { effort: ['', 'low', 'high', 'ultra'], serviceTier: ['', 'default', 'priority', 'ultrafast'] } },
    { value: 'native', label: 'native', fill: { contextWindow: '500000' }, allowedValues: { effort: ['', 'low', 'high', 'ultra'], serviceTier: ['', 'default', 'priority', 'ultrafast'] } },
    { value: 'standard-only', label: 'standard-only', fill: { contextWindow: '' }, allowedValues: { effort: [''], serviceTier: ['', 'default'] } },
  ]);
  assert.equal(native.effort!.default, '');
  assert.equal(native.serviceTier!.default, '');
  assert.deepEqual(native.serviceTier!.options, [
    { value: '', label: '跟随默认' }, { value: 'default', label: '标准' },
    { value: 'priority', label: 'Fast' }, { value: 'ultrafast', label: 'Ultrafast' },
  ]);

  fixtureCodex.configure({ model: 'configured-alias', configuredWindow: 88779 });
  const configured = await fields();
  assert.deepEqual(configured.model!.suggestions![0], {
    value: '', label: '跟随 Codex 的默认（configured）',
    fill: { contextWindow: '88779' },
    allowedValues: { effort: ['', 'max'], serviceTier: ['', 'default', 'catalog-default'] },
  });
  assert.equal(configured.contextWindow!.inherited, 88779);
  fixtureCodex.configure({ model: 'by-hand-unlisted' });
  assert.deepEqual((await fields()).model!.suggestions![0], { value: '', label: '跟随 Codex 的默认（by-hand-unlisted）', fill: { contextWindow: '' } });

  fixtureCodex.configure({ failConfig: true });
  const unknownDefault = await fields();
  assert.deepEqual(unknownDefault.model, {
    ...native.model,
    suggestions: [{ value: '', label: '跟随 Codex 的默认', fill: { contextWindow: '' } }, ...native.model!.suggestions!.slice(1)],
  });
  assert.deepEqual(unknownDefault.effort, native.effort);
  assert.deepEqual(unknownDefault.serviceTier, native.serviceTier);
  const topicId = host.topics.create({ title: 'Codex with unreadable config' }).id;
  const manual = host.members.save({
    name: 'Manual Codex model', adapter: 'codex',
    options: {
      command: fixtureCodex.command, model: 'manual-model',
      effort: unknownDefault.effort!.default, serviceTier: unknownDefault.serviceTier!.default,
    },
  });
  const session = await sendTurn(host, topicId, manual);
  assert.deepEqual(fixtureCodex.trace(), [
    { method: 'thread/start', keyed: false, model: 'manual-model' },
    { method: 'turn/start', keyed: false, threadId: session },
  ]);

  const key = await keyOf(host, `http://127.0.0.1:${address.port}/v1`);
  const keyed = await fields(key);
  assert.equal(keyed.model!.kind, 'string');
  assert.deepEqual(keyed.model!.suggestions!.slice(1), [
    { value: 'gateway-known', label: 'gateway-known · 125K 上下文', fill: { contextWindow: '128000' },
      allowedValues: { effort: ['', 'medium'], serviceTier: ['', 'default', 'gateway-turbo'] } },
    { value: 'gateway-listed-only', label: 'gateway-listed-only · 250K 上下文', fill: { contextWindow: '256000' } },
  ]);
  assert.equal(keyed.contextWindow!.kind, 'string');
  assert.deepEqual(keyed.serviceTier!.options!.map((choice) => choice.value), ['', 'default', 'gateway-turbo']);
  endpointModels = [];
  const empty = await fields(key);
  assert.equal(empty.model!.kind, 'string');
  assert.equal(empty.model!.suggestions!.length, 1);
  assert.equal(empty.contextWindow!.kind, 'string');

  fixtureCodex.configure({ failCatalog: true });
  const unavailable = await fields();
  assert.deepEqual(unavailable.model, {
    key: 'model', label: '模型', kind: 'string', default: '',
    suggestions: [{ value: '', label: '跟随 Codex 的默认', fill: { contextWindow: '' } }], error: 'Codex 暂时无法读取模型列表',
  });
  assert.ok(unavailable.effort!.options!.some((choice) => choice.value === 'xhigh'));
});

test('Codex sends configured effort and tier on new and resumed threads and inherits when unset', async (t) => {
  const fixtureCodex = fixture(t);
  fixtureCodex.configure({ usageWindow: 258400 });
  const host = await testHost();
  t.after(() => host.close());
  const topicId = host.topics.create({ title: 'Fixture Codex protocol' }).id;
  let member = host.members.save({
    name: 'Codex fixture', adapter: 'codex',
    options: { command: fixtureCodex.command, model: ' handwritten-model ', effort: 'ultra', serviceTier: 'priority', contextWindow: '272000' },
  });
  const session = await sendTurn(host, topicId, member);
  assert.equal(session, 'fixture-codex-thread');
  const window = () => host.a2a.turns(topicId, { memberId: member.id })[0]!.usage?.contextSize;
  assert.equal(window(), 258400, 'the client report takes precedence over the launch override');
  const stop = () => host.instances.stop({ topicId, memberId: member.id }, { force: false });
  await stop();
  fixtureCodex.configure({});
  member = host.members.save({ ...member, options: { ...member.options, effort: 'xhigh', serviceTier: 'default' } });
  assert.equal(await sendTurn(host, topicId, member), session);
  assert.equal(window(), 272000, 'the applied override supplies a denominator when the client omits it');
  await stop();
  member = host.members.save({ ...member, options: { command: fixtureCodex.command, model: '', effort: '', serviceTier: '', contextWindow: null } });
  assert.equal(await sendTurn(host, topicId, member), session);
  assert.equal(window(), undefined, 'clearing the override uses the client default');

  const key = await keyOf(host, 'http://127.0.0.1:1/v1');
  const keyed = host.members.save({
    name: 'Keyed Codex fixture', adapter: 'codex', key,
    options: { command: fixtureCodex.command, model: ' gateway-private ', contextWindow: '160000', effort: 'high', serviceTier: 'gateway-turbo' },
  });
  await sendTurn(host, topicId, keyed);
  assert.deepEqual(fixtureCodex.trace(), [
    { method: 'thread/start', keyed: false, model: 'handwritten-model', config: { model_reasoning_effort: 'ultra' }, serviceTier: 'priority', contextWindow: 'model_context_window=272000' },
    { method: 'turn/start', keyed: false, threadId: session, effort: 'ultra', serviceTier: 'priority', contextWindow: 'model_context_window=272000' },
    { method: 'thread/resume', keyed: false, threadId: session, model: 'handwritten-model', config: { model_reasoning_effort: 'xhigh' }, serviceTier: 'default', contextWindow: 'model_context_window=272000' },
    { method: 'turn/start', keyed: false, threadId: session, effort: 'xhigh', serviceTier: 'default', contextWindow: 'model_context_window=272000' },
    { method: 'thread/resume', keyed: false, threadId: session },
    { method: 'turn/start', keyed: false, threadId: session },
    { method: 'thread/start', keyed: true, model: 'gateway-private', config: { model_reasoning_effort: 'high' }, serviceTier: 'gateway-turbo', contextWindow: 'model_context_window=160000' },
    { method: 'turn/start', keyed: true, threadId: session, effort: 'high', serviceTier: 'gateway-turbo', contextWindow: 'model_context_window=160000' },
  ]);
});
