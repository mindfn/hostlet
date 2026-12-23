import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { object } from 'hostlet/sdk';
import { readPluginPackage } from '../src/core/plugins/plugin-manifest.ts';
import { runSessionInput, runSessionMcp, runSessionPrepare, testDirectory, testHost } from './helpers.ts';

declare module '../src/runtime/runtime.ts' {
  interface Services {
    'fixture-plugin-service': true;
  }
}

test('plugin manifests validate foundation and topicSwitch as booleans', () => {
  const dir = testDirectory('fixture-plugin-policy-');
  const manifest = join(dir, 'plugin.yaml');
  writeFileSync(join(dir, 'index.mjs'), 'export default { name: "fixture", start() {} };\n');
  writeFileSync(manifest, 'pluginId: fixture\nfoundation: true\ntopicSwitch: false\n');
  const parsed = readPluginPackage(dir).manifest;
  assert.equal(parsed?.foundation, true);
  assert.equal(parsed?.topicSwitch, false);
  for (const field of ['foundation', 'topicSwitch']) {
    writeFileSync(manifest, `pluginId: fixture\n${field}: "true"\n`);
    assert.throws(() => readPluginPackage(dir), new RegExp(field));
  }
  writeFileSync(manifest, 'pluginId: fixture\ntopicSwitch:\n  default: false\n  labels: [行程, 地图]\n');
  assert.deepEqual(readPluginPackage(dir).manifest?.topicSwitch, { default: false, labels: ['行程', '地图'] });
  writeFileSync(manifest, 'pluginId: fixture\ntopicSwitch:\n  labels: [只有一项]\n');
  assert.throws(() => readPluginPackage(dir), /topicSwitch\.labels/);
});

test('package declarations determine topic switches while foundation plugins still reload', async (test) => {
  const t = await testHost();
  test.after(() => t.close());
  const parent = t.topics.create({ title: 'Parent' });
  const child = t.topics.create({ title: 'Child', parentId: parent.id });
  t.topics.update(parent.id, { caps: { 'plugin:topic-tools': false } });
  const capPath = `${t.host.url}/api/topics/${child.id}/caps`;
  const pluginCaps = async () => (await (await fetch(capPath)).json() as { id: string }[])
    .map(({ id }) => id).filter((id) => id.startsWith('plugin:')).sort();
  const set = (id: string, on: boolean | null) => fetch(capPath, {
    method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id, on }),
  });
  const post = (path: string, body: object) => fetch(t.host.url + path, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const builtinCaps = ['plugin:signals', 'plugin:turn-budget'];
  assert.deepEqual(await pluginCaps(), builtinCaps);
  assert.equal(t.topics.pluginEnabled(child.id, 'turn-budget'), false);
  assert.equal(t.topics.pluginEnabled(child.id, 'topic-tools'), true);
  assert.equal((await set('plugin:topic-tools', false)).status, 400);
  assert.equal((await set('plugin:topic-tools', null)).status, 400);
  const reload = await post('/api/plugins/topic-tools/reload', {});
  assert.equal(reload.status, 200);
  const [reloaded] = await reload.json() as { name: string; state: string }[];
  assert.deepEqual([reloaded?.name, reloaded?.state], ['topic-tools', 'started']);
  const info = await (await fetch(t.host.url + '/api/plugins/topic-tools')).json() as { core: boolean; foundation?: true };
  assert.deepEqual([info.core, info.foundation], [false, true]);

  const id = 'fixture-external';
  const path = join(testDirectory('fixture-external-source-'), id);
  mkdirSync(path);
  writeFileSync(join(path, 'index.mjs'), `export default { name: "${id}", start() {} };\n`);
  const manifest = join(path, 'plugin.yaml');
  const source = { kind: 'local-directory', path };
  writeFileSync(manifest, `pluginId: ${id}\n`);
  assert.equal((await post('/api/plugins/install', { source })).status, 200);
  assert.deepEqual(await pluginCaps(), [`plugin:${id}`, ...builtinCaps]);
  assert.equal((await set(`plugin:${id}`, false)).status, 200);
  assert.equal(t.topics.pluginEnabled(child.id, id), false);

  writeFileSync(manifest, `pluginId: ${id}\ntopicSwitch: false\n`);
  assert.equal((await post('/api/plugins/install', { source, replace: true })).status, 200);
  assert.deepEqual(await pluginCaps(), builtinCaps);
  assert.equal(t.topics.pluginEnabled(child.id, id), true);
  assert.equal((await set(`plugin:${id}`, false)).status, 400);
});

test('topic plugin switches are inherited and apply to all registered contributions', async (test) => {
  const t = await testHost();
  test.after(() => t.close());
  const runtime = t.host.runtime;
  const entry = runtime.get('entry');
  const parent = t.topics.create({ title: 'Parent' });
  const child = t.topics.create({ title: 'Child', parentId: parent.id });
  const other = t.topics.create({ title: 'Other' });
  const member = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'plain' });
  const skillDir = testDirectory('fixture-plugin-skills-');
  mkdirSync(join(skillDir, 'fixture-guide'));
  writeFileSync(join(skillDir, 'fixture-guide', 'SKILL.md'), '---\nname: fixture-guide\ndescription: A plugin guide\n---\n\nGuide body\n');

  const ping = (name: string) => ({ name, description: 'A fixture tool', input: object(), run: () => name });
  let handled = 0;
  await runtime.load({
    name: 'fixture-tools', topicSwitch: true,
    start(ctx) {
      ctx.when('tools', (tools) => {
        ctx.effect(tools.register('shared-fixtures', ping('optional_ping')));
        ctx.effect(tools.register('optional-fixtures', ping('sole_ping')));
        ctx.effect(tools.mount('fixture-mount', {
          async handle(body) {
            handled += 1;
            return { jsonrpc: '2.0', id: (body as { id: number }).id, result: { tools: [] } };
          },
        }));
      });
      ctx.effect(ctx.get('entry').op({
        name: 'fixture_tools.check', about: 'A declared tool', http: ['GET', '/api/fixture-tools/check'],
        agent: true, tool: { server: 'shared-fixtures', name: 'declared_ping' }, run: () => 'declared_ping',
      }));
    },
  });
  await runtime.load({
    name: 'fixture-provider', topicSwitch: true,
    start(ctx) {
      ctx.provide('fixture-plugin-service', true);
      ctx.when('tools', (tools) => tools.register('shared-fixtures', ping('provider_ping')));
    },
  });
  await runtime.load({
    name: 'fixture-core', core: true, topicSwitch: true,
    start(ctx) { ctx.when('tools', (tools) => tools.register('shared-fixtures', ping('core_ping'))); },
  });
  await runtime.load({ name: 'fixture-empty', topicSwitch: true, start() {} });
  await runtime.load({
    name: 'fixture-api', topicSwitch: true,
    start(ctx) {
      const api = ctx.get('entry');
      ctx.effect(api.group('fixture_api', 'A fixture API'));
      ctx.effect(api.op({
        name: 'fixture_api.read', about: 'Unique API description', http: ['GET', '/api/fixture/read'],
        agent: true, run: () => 'API reply',
      }));
    },
  });
  await runtime.load({
    name: 'fixture-skill', title: 'Fixture skill title', topicSwitch: true,
    start(ctx) { ctx.when('skills', (skills) => skills.registerDir(skillDir)); },
  });
  await runtime.load({
    name: 'fixture-view', topicSwitch: true,
    start(ctx) {
      ctx.when('console', (console) => console.register(ctx.name, {
        topicViews: [{ id: 'fixture-view.panel', title: 'Fixture', places: ['main', 'panel'], cap: 'fixture:view' }],
        views: { 'fixture-view.panel': {} },
      }));
    },
  });

  const caller = (topicId: string) => ({ topicId, member });
  const servers = async (topicId: string) => runSessionMcp(runtime, caller(topicId));
  const fingerprint = async (topicId: string) =>
    (await runSessionInput(runtime, caller(topicId))).tools.find(({ source }) => source === 'tools')?.value;
  const caps = async (topicId: string) => await (await fetch(`${t.host.url}/api/topics/${topicId}/caps`)).json() as
    { id: string; on: boolean; own: boolean | null; blockedByPlugin?: boolean }[];
  const capSet = (topicId: string, id: string, on: boolean | null) => fetch(`${t.host.url}/api/topics/${topicId}/caps`, {
    method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id, on }),
  });
  const initial = await servers(child.id);
  const rpc = (server: string, method: string, params: object = {}, catalogue = initial) => {
    const { url, headers } = catalogue.find(({ name }) => name === server)!;
    return fetch(url!, {
      method: 'POST', headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
  };
  const tool = async (name: string, args = {}, catalogue = initial) => {
    const result = (await (await rpc('hostlet', 'tools/call', { name, arguments: args }, catalogue)).json()).result;
    return { text: result.content[0].text as string, error: result.isError === true };
  };
  const invoke = (name: string, args = {}, catalogue = initial) => tool('host_invoke', { name, args }, catalogue);
  const listShared = async () => (await (await rpc('shared-fixtures', 'tools/list')).json()).result.tools.map(({ name }: { name: string }) => name);
  const listedSkills = async (topicId: string) =>
    (await entry.invoke('skills.list', {}, caller(topicId)) as { skills: { name: string; plugin?: string; source?: string }[] }).skills;
  const prepare = (topicId: string) => runSessionPrepare(runtime, caller(topicId));
  const skillLink = join(child.dir, '.plain', 'skills', 'fixture-guide');
  const switches = ['fixture-api', 'fixture-skill', 'fixture-tools', 'fixture-view'].map((name) => `plugin:${name}`);

  assert.deepEqual((await caps(parent.id)).filter(({ id }) => id.startsWith('plugin:fixture-')).map(({ id }) => id).sort(),
    [...switches, 'plugin:fixture-empty', 'plugin:fixture-provider'].sort());
  assert.equal((await capSet(parent.id, 'plugin:fixture-empty', false)).status, 200);
  assert.equal((await capSet(parent.id, 'plugin:fixture-empty', null)).status, 200);
  assert.equal((await capSet(parent.id, 'plugin:fixture-core', false)).status, 400);
  const pdl = await (await fetch(`${t.host.url}/api/console/pdl`)).json() as { plugin: string; topicViews: unknown[] }[];
  assert.deepEqual(pdl.find((row) => row.plugin === 'fixture-view')!.topicViews[0], {
    id: 'fixture-view.panel', title: 'Fixture', places: ['main', 'panel'], cap: 'fixture:view', pluginCap: 'plugin:fixture-view',
  });
  const initialFingerprint = await fingerprint(child.id);
  assert.ok(initialFingerprint);
  assert.match((await tool('host_apis')).text, /fixture_api/);
  assert.equal((await invoke('fixture_api.read')).text, 'API reply');
  assert.deepEqual(await listShared(), ['declared_ping', 'optional_ping', 'provider_ping', 'core_ping']);
  assert.equal((await capSet(parent.id, 'plugin:fixture-provider', false)).status, 200);
  assert.deepEqual(await listShared(), ['declared_ping', 'optional_ping', 'core_ping']);
  assert.equal(runtime.get('fixture-plugin-service'), true);
  assert.equal((await capSet(parent.id, 'plugin:fixture-provider', null)).status, 200);
  assert.equal((await rpc('fixture-mount', 'tools/list')).status, 200);
  assert.equal(handled, 1);
  assert.deepEqual((await listedSkills(child.id)).filter(({ name }) => name === 'fixture-guide').map(({ plugin, source }) => [plugin, source]),
    [['fixture-skill', '插件「Fixture skill title」']]);
  assert.match((await tool('skill_read', { name: 'fixture-guide' })).text, /Guide body/);
  await prepare(child.id);
  assert.ok(existsSync(skillLink));

  assert.equal((await capSet(parent.id, switches[0]!, false)).status, 200);
  assert.notEqual(await fingerprint(child.id), initialFingerprint, 'operation-only changes invalidate tool inputs too');
  for (const id of switches.slice(1)) assert.equal((await capSet(parent.id, id, false)).status, 200);
  const inherited = await caps(child.id);
  for (const id of switches) {
    assert.equal(inherited.find((cap) => cap.id === id)?.on, false);
    assert.equal(inherited.find((cap) => cap.id === id)?.own, null);
  }
  for (const id of ['tools:optional-fixtures', 'tools:fixture-mount', 'skill:fixture-guide']) {
    assert.equal(inherited.find((cap) => cap.id === id)?.blockedByPlugin, true);
    assert.equal(inherited.find((cap) => cap.id === id)?.on, false);
  }
  assert.equal(inherited.find((cap) => cap.id === 'tools:shared-fixtures')?.blockedByPlugin, undefined);
  const now = (await servers(child.id)).map(({ name }) => name);
  assert.ok(!now.includes('optional-fixtures') && !now.includes('fixture-mount') && now.includes('shared-fixtures'));
  assert.deepEqual(await listShared(), ['provider_ping', 'core_ping']);
  for (const name of ['optional_ping', 'declared_ping']) {
    assert.equal((await rpc('shared-fixtures', 'tools/call', { name })).status, 403);
  }
  assert.equal((await rpc('fixture-mount', 'tools/list')).status, 403);
  assert.equal((await rpc('optional-fixtures', 'tools/call', { name: 'sole_ping' })).status, 403);
  assert.equal(handled, 1);
  assert.doesNotMatch((await tool('host_apis')).text, /fixture_api/);
  assert.match((await tool('host_api_info', { name: 'fixture_api.read' })).text, /没有 fixture_api\.read/);
  assert.match((await invoke('fixture_api.read')).text, /已安装但本主题未启用.*plugin:fixture-api/);
  assert.equal((await (await fetch(`${t.host.url}/api/fixture/read`)).json()), 'API reply');
  assert.doesNotMatch((await invoke('host.tools')).text, /optional_ping|fixture-mount/);
  assert.doesNotMatch((await invoke('mcp.list')).text, /optional_ping|fixture-mount/);
  assert.ok(!(await listedSkills(child.id)).some(({ name }) => name === 'fixture-guide'));
  assert.doesNotMatch((await invoke('skills.list', { topicId: other.id })).text, /fixture-guide/);
  assert.equal((await invoke('skills.get', { name: 'fixture-guide' })).error, true);
  assert.equal((await tool('skill_read', { name: 'fixture-guide' })).error, true);
  await prepare(child.id);
  assert.ok(!existsSync(skillLink));

  const elsewhere = await servers(other.id);
  assert.ok(elsewhere.some(({ name }) => name === 'optional-fixtures'));
  assert.equal((await invoke('fixture_api.read', {}, elsewhere)).text, 'API reply');
  assert.ok((await listedSkills(other.id)).some(({ name }) => name === 'fixture-guide'));
  for (const id of switches) assert.equal((await capSet(child.id, id, true)).status, 200);
  assert.equal(await fingerprint(child.id), initialFingerprint);
  assert.equal((await caps(child.id)).find((cap) => cap.id === switches[0])?.own, true);
  assert.deepEqual(await listShared(), ['declared_ping', 'optional_ping', 'provider_ping', 'core_ping']);
  assert.equal((await invoke('fixture_api.read')).text, 'API reply');
  await prepare(child.id);
  assert.ok(existsSync(skillLink));

  for (const id of switches) assert.equal((await capSet(child.id, id, null)).status, 200);
  assert.notEqual(await fingerprint(child.id), initialFingerprint);
  assert.equal((await caps(child.id)).find((cap) => cap.id === switches[0])?.own, null);
  assert.equal((await invoke('fixture_api.read')).error, true);
  assert.ok(runtime.list().filter(({ name }) => switches.includes(`plugin:${name}`)).every(({ state }) => state === 'started'));
});

test('topics.cap_set supports batch ids updates and full reset in a single atomic update', async (test) => {
  const events: { topicId: string; capsChanged?: { id: string; on: boolean | null }[] }[] = [];
  const t = await testHost(undefined, [{
    name: 'cap-reset-observer',
    start(ctx) {
      ctx.on('topic.updated', (event) => {
        if (event.capsChanged) events.push({ topicId: event.topic.id, capsChanged: event.capsChanged });
      });
    },
  }]);
  test.after(() => t.close());
  const parent = t.topics.create({ title: 'Parent' });
  const child = t.topics.create({ title: 'Child', parentId: parent.id });
  const capPath = `${t.host.url}/api/topics/${child.id}/caps`;
  const put = (body: object) => fetch(capPath, {
    method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });

  // Batch set multiple capabilities in one call (deduplicating repeated ids).
  const batchSet = await put({ ids: ['plugin:signals', 'plugin:turn-budget', 'skill:review', 'plugin:signals'], on: false });
  assert.equal(batchSet.status, 200);
  assert.deepEqual(t.topics.get(child.id)!.caps, {
    'plugin:signals': false,
    'plugin:turn-budget': false,
    'skill:review': false,
  });
  assert.equal(events.length, 1);
  assert.equal(events[0]!.topicId, child.id);
  assert.deepEqual(events[0]!.capsChanged?.map((c) => c.id).sort(), ['plugin:signals', 'plugin:turn-budget', 'skill:review']);

  // Batch clear a subset (simulating resetting a single tab) leaves other overrides untouched.
  const logBefore = t.topics.log(50).length;
  const batchClear = await put({ ids: ['plugin:signals', 'plugin:turn-budget'], on: null });
  assert.equal(batchClear.status, 200);
  assert.deepEqual(t.topics.get(child.id)!.caps, { 'skill:review': false });
  assert.equal(events.length, 2);
  assert.deepEqual(events[1]!.capsChanged, [
    { id: 'plugin:signals', on: null },
    { id: 'plugin:turn-budget', on: null },
  ]);
  assert.equal(t.topics.log(50).length, logBefore + 1);

  // Omitting both id and ids with on: null clears all remaining overrides atomically.
  assert.equal((await put({ id: 'tools:schedule', on: true })).status, 200);
  const fullReset = await put({ on: null });
  assert.equal(fullReset.status, 200);
  assert.deepEqual(t.topics.get(child.id)!.caps, {});
  assert.equal(events.length, 4);
  assert.deepEqual(events[3]!.capsChanged?.map((c) => c.id).sort(), ['skill:review', 'tools:schedule']);

  // Calling full reset again when already empty is a no-op with no redundant event.
  assert.equal((await put({ on: null })).status, 200);
  assert.equal(events.length, 4);

  // Validation boundaries.
  assert.equal((await put({ id: 'skill:review', ids: ['tools:schedule'], on: null })).status, 400);
  assert.equal((await put({ ids: [], on: null })).status, 400);
  assert.equal((await put({ ids: ['   '], on: null })).status, 400);
  assert.equal((await put({ on: true })).status, 400);
  assert.equal((await put({ on: false })).status, 400);
  assert.equal((await put({ ids: ['plugin:signals', 'plugin:topic-tools'], on: false })).status, 400);
  assert.deepEqual(t.topics.get(child.id)!.caps, {});
});
