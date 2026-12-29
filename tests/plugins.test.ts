import assert from 'node:assert/strict';
import { appendFileSync, chmodSync, cpSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { linkDirectory, removePath, renamePath } from '#platform';
import { configOwnership, configPlugin } from '../src/core/config.ts';
import { entryPlugin } from '../src/core/entry.ts';
import { openHome } from '../src/core/home.ts';
import { pushPlugin } from '../src/core/push.ts';
import { PLUGIN_ARCHIVE_LIMIT } from '../src/core/archive.ts';
import { pluginPackages } from '../src/core/plugins/external.ts';
import type { Adapter } from '../src/core/types.ts';
import { echoAdapter } from './fixtures/echo-adapter.ts';
import { readPluginPackage } from '../src/core/plugins/plugin-manifest.ts';
import { CAPABILITY_GROUPS, capabilityGroup, type CapabilityGroup } from '../src/sdk/capability-groups.ts';
import { topicOwnership } from '../src/core/topics.ts';
import { Runtime, type Events, type Plugin } from '../src/runtime/runtime.ts';
import { Phase, promptFingerprintRuns } from '../src/sdk/hooks.ts';
import { assertPrivateFile } from './file-permissions.ts';
import { mention, plainFetch, runSessionInit, runSessionMcp, tarArchive, testDirectory, testHost, until } from './helpers.ts';

function nextReload(runtime: { _listen(key: string, fn: (payload: unknown) => unknown): () => void }, id: string): Promise<void> {
  return new Promise((resolve) => {
    const off = runtime._listen('plugin.changed', (event) => {
      const change = event as { name: string; kind: string };
      if (change.name === id && change.kind === 'reloaded') { off(); resolve(); }
    });
  });
}

declare module '../src/runtime/runtime.ts' {
  interface Services {
    greeter: { hello(): string };
  }
  interface Events {
    ping: { n: number };
  }
}

test('runtime: when binds while the service is live without stopping consumers', async () => {
  const runtime = new Runtime();
  const seen: string[] = [];
  const greeter = (word: string): Plugin => ({ name: 'greeter', start: (ctx) => ctx.provide('greeter', { hello: () => word }) });
  const user: Plugin = {
    name: 'user',
    start(ctx) {
      ctx.when('greeter', (greeter) => {
        seen.push(`start:${greeter.hello()}`);
        ctx.on('ping', ({ n }) => seen.push(`ping:${n}`));
        return () => void seen.push('undone');
      });
    },
  };
  await runtime.load(user);
  assert.equal(runtime.list()[0]!.state, 'started');
  await runtime.load(greeter('hi'));
  runtime.emit('ping', { n: 1 });
  await runtime.unload('greeter');
  assert.equal(runtime.list()[0]!.state, 'started');
  runtime.emit('ping', { n: 2 });
  assert.equal(runtime.has('greeter'), false);
  await runtime.load(greeter('hey'));
  runtime.emit('ping', { n: 3 });
  assert.deepEqual(seen, ['start:hi', 'ping:1', 'undone', 'start:hey', 'ping:3']);
});

test('runtime reports async listener rejections without waiting or skipping synchronous listeners', async () => {
  const runtime = new Runtime();
  const release = Promise.withResolvers<void>();
  const syncError = new Error('sync listener error'), asyncError = new Error('async listener error');
  const errors: [string, unknown][] = [], seen: string[] = [];
  runtime.onError = (where, error) => { errors.push([where, error]); };
  const payloads = {
    'plugin.changed': { name: 'fixture', kind: 'enabled' },
    'skills.changed': { name: 'fixture', kind: 'switched', on: true },
    'mcp.changed': { name: 'fixture', kind: 'switched', on: true },
  } satisfies Pick<Events, 'plugin.changed' | 'skills.changed' | 'mcp.changed'>;
  const events = Object.keys(payloads) as (keyof typeof payloads)[];
  await runtime.load({
    name: 'observer',
    start(ctx) {
      for (const event of events) {
        ctx.on(event, async () => { await release.promise; throw asyncError; });
        ctx.on(event, () => { throw syncError; });
        ctx.on(event, () => seen.push(event));
      }
    },
  });
  for (const event of events) runtime.emit(event, payloads[event]);
  assert.deepEqual(seen, events);
  assert.deepEqual(errors, events.map((event) => [`listener of ${event}`, syncError]));
  await runtime.unload('observer');
  release.resolve();
  await until(() => errors.length === events.length * 2, 'the running listeners to reject');
  for (const event of events) runtime.emit(event, payloads[event]);
  assert.deepEqual(seen, events);
  assert.deepEqual(errors.slice(events.length), events.map((event) => [`listener of ${event}`, asyncError]));
});

test('a plugin switched off at run time takes its tools with it, stays off after a restart, and comes back when switched on', async () => {
  const t = await testHost();
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const topic = t.topics.create({ title: 't' });
  const servers = async () => (await runSessionMcp(t.host.runtime, { topicId: topic.id, member: ann })).map((s) => s.name).sort();
  const hostletTools = () => t.host.runtime.get('tools').servers().find((s) => s.server === 'hostlet')?.tools.map((x) => x.name) ?? [];
  const post = (path: string, body: object) => fetch(`${t.host.url}${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  assert.deepEqual(await servers(), ['hostlet', 'plans']);
  assert.ok(hostletTools().includes('job_start'));
  assert.equal((await post('/api/plugins/background/switch', { action: 'disable' })).status, 200);
  assert.deepEqual(await servers(), ['hostlet', 'plans']);
  assert.ok(!hostletTools().includes('job_start'), 'disabling a plugin withdraws its tools from hostlet');
  assert.equal((await post('/api/plugins/plans/switch', { action: 'disable' })).status, 200);
  assert.deepEqual(await servers(), ['hostlet'], 'disabling a standalone plugin removes its MCP server');
  assert.equal((await post('/api/plugins/plans/switch', { action: 'enable' })).status, 200);
  assert.equal((await post('/api/plugins/a2a/switch', { action: 'disable' })).status, 400, 'the core cannot be switched off');
  await t.close(true);

  const again = await testHost(t.home);
  assert.equal(again.host.runtime.list().find((p) => p.name === 'background')!.state, 'stopped');
  await fetch(`${again.host.url}/api/plugins/background/switch`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'enable' }),
  });
  assert.equal(again.host.runtime.list().find((p) => p.name === 'background')!.state, 'started');
  await again.close();
});

test('switching off an adapter stops its instances; its members cannot be reached until it is back', async () => {
  const t = await testHost();
  t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const topic = t.topics.create({ title: 't' });
  t.say(topic.id, `${mention('ann')} hi`);
  await until(() => t.history(topic.id).length === 2, 'reply');
  assert.equal(t.instances.list().length, 1);
  await t.host.runtime.disable('adapter-echo');
  assert.equal(t.instances.list().length, 0);
  t.say(topic.id, `${mention('ann')} again`);
  await until(() => t.messages.page(topic.id).at(-1)!.status === 'failed', 'the turn to fail');
  assert.match(t.messages.page(topic.id).at(-1)!.terminal!.reason!, /适配器 echo 没有加载/);
  await t.host.runtime.enable('adapter-echo');
  t.say(topic.id, `${mention('ann')} once more`);
  await until(() => t.history(topic.id).at(-1)!.startsWith('ann: Ann 收到'), 'reply after the adapter is back');
  await t.close();
});

test('the console static root serves the mention parser before any plugin reload', async (t) => {
  const home = openHome(['--home', testDirectory('console-static-')]);
  const runtime = new Runtime();
  t.after(() => runtime.shutdown(true));
  await runtime.load(pushPlugin);
  await runtime.load(entryPlugin(home));
  const entry = runtime.get('entry');
  entry.files('/', fileURLToPath(new URL('../console/', import.meta.url)));

  const response = await fetch(entry.url + '/sdk-browser/mentions.mjs');
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type') ?? '', /javascript/);
  const { leadingMentionEnd } = await import('data:text/javascript,' + encodeURIComponent(await response.text()));
  assert.equal(leadingMentionEnd('@helper hello', [{ memberId: 'member-1', handle: 'helper' }]), 7);
});

test('the console publishes PDL indexes and lazy subtrees for the lifetime of a plugin', async () => {
  const t = await testHost();
  const { url, runtime } = t.host;
  const path = '/api/console/pdl', pk = 'pdl-demo';
  const module = 'export default function () { return {}; }';
  const get = async (suffix = '') => (await fetch(url + path + suffix)).json();
  const index = async () => Object.fromEntries((await get() as { plugin: string }[]).map(({ plugin, ...row }) => [plugin, row])) as Record<string, any>;
  const post = (route: string, body?: object) => fetch(url + route, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  /* What a console holds of the indexes, kept only from the console.pdl pushes. */
  const held = new Map<string, any>();
  const unwatch = t.watchPush('console.pdl', (change: any) => {
    if (change.op === 'replace') held.clear();
    if (change.op === 'remove') for (const id of change.ids) held.delete(id);
    else for (const row of change.items) held.set(row.plugin, row);
  });
  let starts = 0;
  try {
    await runtime.load({
      name: pk,
      start(ctx) {
        starts++;
        ctx.when('console', (console) => console.register(ctx.name, {
          topicViews: [
            { id: 'demo.list', title: 'Demo', places: ['main'] },
            { id: 'demo.side', title: 'Side' },
          ],
          views: {
            'demo.list': { title: 'Demo', blocks: [{ type: 'text', text: `start ${starts}` }] },
            'demo.side': { title: 'Side', blocks: [{ type: 'text', text: 'side' }] },
          },
          rows: { 'demo.row': { title: '@title' } },
          requests: { list: { path: 'list' } },
          components: { js: [], css: [], module },
        }));
        ctx.effect(ctx.get('entry').route('POST', '/api/plugins/pdl-demo/change', () => ({ starts })));
      },
    });
    await until(() => held.has(pk), 'the index push');
    const first = (await index())[pk];
    assert.deepEqual(JSON.parse(JSON.stringify(held.get(pk))), { plugin: pk, ...first }, 'the push is the query data');
    assert.deepEqual(first.views, { 'demo.list': { title: 'Demo' }, 'demo.side': { title: 'Side' } });
    assert.deepEqual(first.rows, { 'demo.row': { title: '@title' } });
    assert.equal(first.topicViews[0].id, 'demo.list');
    assert.deepEqual(first.topicViews[0].places, ['main']);
    assert.deepEqual(first.topicViews[1].places, ['panel']);
    assert.equal(first.requests, undefined);
    assert.equal(first.components, undefined);
    assert.deepEqual((await get('/' + pk)).components, { js: [], css: [], module });
    assert.equal((await get('/' + pk)).views['demo.list'].blocks[0].text, 'start 1');
    assert.deepEqual(await (await post('/api/plugins/pdl-demo/change')).json(), { starts: 1 });

    assert.equal((await post('/api/plugins/pdl-demo/reload')).status, 200);
    await until(() => held.get(pk)?.revision !== first.revision, 'the reloaded index push');
    assert.notEqual((await index())[pk].revision, first.revision);
    assert.equal((await get('/' + pk)).views['demo.list'].blocks[0].text, 'start 2');

    assert.equal((await post('/api/plugins/pdl-demo/switch', { action: 'disable' })).status, 200);
    await until(() => !held.has(pk), 'the removal push');
    assert.equal((await index())[pk], undefined);
    assert.equal((await fetch(url + path + '/' + pk)).status, 404);
    assert.equal((await post('/api/plugins/pdl-demo/change')).status, 404);

    const topic = t.topics.create({ title: 'headless' });
    assert.equal((await post('/api/plugins/console/switch', { action: 'disable' })).status, 200);
    assert.equal((await fetch(`${url}/api/topics/${topic.id}/signals`)).status, 200, 'data and member operations survive turning off the website');
    assert.equal((await post('/api/plugins/console/switch', { action: 'enable' })).status, 200);
    assert.equal((await index()).signals.topicViews[0].id, 'signals.inbox');
  } finally {
    unwatch();
    await t.close();
  }
});

test('the restart console fragment is published only while ops runs', async () => {
  const t = await testHost();
  const { url, runtime } = t.host;
  const index = async () => Object.fromEntries(((await (await fetch(url + '/api/console/pdl')).json()) as { plugin: string; inserts?: { id: string }[] }[]).map((row) => [row.plugin, row]));
  assert.deepEqual((await index()).ops?.inserts?.slice(-3).map((insert) => insert.id), ['composer-waiting', 'delivery-notice', 'host-update']);
  assert.equal((await fetch(url + '/api/host/restart')).status, 200);
  assert.equal((await fetch(url + '/api/host/update')).status, 200);

  await runtime.disable('ops');
  assert.equal((await index()).ops, undefined);
  assert.equal((await fetch(url + '/api/console/pdl/ops')).status, 404);
  assert.equal((await fetch(url + '/api/host/restart')).status, 404);
  assert.equal((await fetch(url + '/api/host/update')).status, 404);

  await runtime.enable('ops');
  assert.deepEqual((await index()).ops?.inserts?.slice(-3).map((insert) => insert.id), ['composer-waiting', 'delivery-notice', 'host-update']);
  assert.equal((await fetch(url + '/api/host/restart')).status, 200);
  assert.equal((await fetch(url + '/api/host/update')).status, 200);
  await t.close();
});

test('a package declares its console views independently of the console plugin', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  const { url, runtime } = t.host;
  const id = 'declared-console';
  const source = testDirectory('hostlet-declared-console-');
  const dir = join(source, 'console');
  const install = () => fetch(url + '/api/plugins/install', directoryInstall(source));
  const fragment = async () => (await fetch(`${url}/api/console/pdl/${id}`)).json();
  const revision = async () => ((await (await fetch(url + '/api/console/pdl')).json()) as { plugin: string; revision: string }[]).find((row) => row.plugin === id)!.revision;
  const pdl = (text: string) => JSON.stringify({ views: { settings: { blocks: [{ type: 'text', text }] } } });
  const view = 'export default function () { return {}; }';

  mkdirSync(dir);
  writeFileSync(join(dir, 'pdl.json'), pdl('first'));
  writeFileSync(join(dir, 'view.mjs'), view);
  writeFileSync(join(source, 'index.mjs'), `export default { name: '${id}', start(ctx) {
    ctx.effect(ctx.get('entry').route('GET', '/api/plugins/${id}/live', () => ({ live: true })));
  } };`);
  await runtime.disable('console');
  writeFileSync(join(source, 'plugin.yaml'), `pluginId: ${id}\nconsole: ../console\n`);
  assert.equal((await install()).status, 400);
  writeFileSync(join(source, 'plugin.yaml'), `pluginId: ${id}\nconsole: console/\n`);
  assert.equal((await install()).status, 200);
  assert.equal((await fetch(`${url}/api/plugins/${id}/live`)).status, 200);
  assert.equal((await fetch(url + '/api/console/pdl')).status, 404);

  await runtime.enable('console');
  const firstRevision = await revision();
  const first = await fragment();
  assert.equal(first.components.module, view);
  assert.equal(first.views.settings.blocks[0].text, 'first');

  const installed = join(t.home, 'plugins', id, 'console');
  writeFileSync(join(installed, 'pdl.json'), pdl('second'));
  assert.equal((await fetch(`${url}/api/plugins/${id}/reload`, { method: 'POST' })).status, 200);
  const second = await fragment();
  assert.notEqual(await revision(), firstRevision);
  assert.equal(second.views.settings.blocks[0].text, 'second');

  await runtime.disable(id);
  assert.equal((await fetch(`${url}/api/console/pdl/${id}`)).status, 404);
  await runtime.disable('console');
  await runtime.enable('console');
  assert.equal((await fetch(`${url}/api/console/pdl/${id}`)).status, 404);
});

test('ACP clients stay registered when the custom ACP plugin is switched off', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  const runtime = t.host.runtime;
  const clients = ['adapter-agy', 'adapter-kimi', 'adapter-opencode'];
  const states = () => new Map(runtime.list().map(({ name, state }) => [name, state]));
  assert.ok(clients.every((name) => states().get(name) === 'started'));
  await runtime.disable('adapter-acp');
  assert.equal(states().get('adapter-acp'), 'stopped');
  assert.ok(clients.every((name) => states().get(name) === 'started'));
  const adapters = new Set(t.instances.adapters().map(({ name }) => name));
  assert.ok(clients.every((name) => adapters.has(name.slice('adapter-'.length))));
});

test('the last registration of an adapter takes over, and unloading it restores the previous implementation', async () => {
  const t = await testHost();
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const topic = t.topics.create({ title: 'Adapter replacement' });
  const active = () => t.instances.adapters().filter(({ name }) => name === 'echo').map(({ adapter }) => adapter);
  const [builtin] = active();
  assert.ok(builtin);
  const stopped: string[] = [];
  const replacement = (name: string, words: string): Plugin => ({
    name,
    start(ctx) {
      ctx.implement('adapter', { name: 'echo', adapter: {
        ...builtin, title: words,
        open(context) {
          const instance = builtin.open(context);
          return {
            ...instance,
            send: (input) => instance.send({ ...input, text: `${input.text}\n!say ${words}` }),
            stop(options) {
              stopped.push(words);
              return instance.stop(options);
            },
          };
        },
      } });
    },
  });
  const ask = async (words: string, reply: RegExp) => {
    t.say(topic.id, `@ann ${words}`);
    await until(() => t.messages.page(topic.id).at(-1)?.status === 'completed', 'the current adapter to reply');
    assert.match(t.messages.page(topic.id).at(-1)!.content, reply);
  };

  t.say(topic.id, '@ann busy\n!slow 200');
  await until(() => t.instances.list().some((one) => one.busy), 'the built-in adapter to start');
  await t.host.runtime.load(replacement('echo-overlay', 'first replacement'));
  assert.equal(t.instances.list().length, 1, 'a running turn is left to finish when its adapter is replaced');
  await until(() => t.messages.page(topic.id).at(-1)?.status === 'completed', 'the running turn to finish under the old adapter');
  assert.match(t.messages.page(topic.id).at(-1)!.content, /^Ann 收到/, 'the reply came from the instance the turn started with');
  await until(() => t.instances.list().length === 0, 'the retired instance to stop once the turn ends');
  assert.deepEqual(active().map((adapter) => adapter.title), ['first replacement']);
  await ask('one', /^first replacement$/);

  const extra = replacement('echo-top', 'latest replacement');
  await t.host.runtime.load(extra);
  assert.equal(t.instances.list().length, 0, 'an idle instance stops at once when its adapter is replaced');
  await ask('two', /^latest replacement$/);
  // The instance that answered 'one' was opened by the first replacement and sat idle, so it ended at once.
  assert.deepEqual(stopped, ['first replacement']);
  await t.host.runtime.unload('echo-top');
  assert.deepEqual(stopped, ['first replacement', 'latest replacement']);
  assert.equal(t.instances.list().length, 0);
  await ask('fallback', /^first replacement$/);

  await t.host.runtime.load(extra);
  await ask('three', /^latest replacement$/);
  const old = t.instances.list()[0];
  await t.host.runtime.unload('echo-overlay');
  assert.deepEqual(t.instances.list()[0], old, 'removing a shadowed registration leaves the active instance alone');
  assert.deepEqual(active().map((adapter) => adapter.title), ['latest replacement']);
  await t.host.runtime.unload('echo-top');
  assert.deepEqual(active(), [builtin]);
  assert.equal(t.instances.list().length, 0);
  await ask('back to the built-in', /^Ann 收到：/);
  assert.equal(t.instances.list()[0]?.memberId, ann.id);
  await t.close();
});

test('reloading an adapter lets a running turn finish, then retires the instance once it settles', async () => {
  const t = await testHost();
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const topic = t.topics.create({ title: 'Adapter reload' });
  t.say(topic.id, '@ann slow work\n!slow 100');
  await until(() => t.instances.list().some((one) => one.busy), 'the turn to start');
  const before = t.instances.list()[0]!;
  await t.host.runtime.reload('adapter-echo');
  assert.equal(t.instances.list().length, 1, 'the running instance is left alone while the adapter reloads');
  await until(() => t.messages.page(topic.id).at(-1)?.status === 'completed', 'the running turn to finish');
  assert.match(t.messages.page(topic.id).at(-1)!.content, /Ann 收到：@ann slow work  未展开 0 条。$/, 'the reply is complete, nothing of it lost');
  await until(() => t.instances.list().length === 0, 'the retired instance to stop once the turn ends');
  t.say(topic.id, '@ann again');
  await until(() => t.messages.page(topic.id).at(-1)!.content.startsWith('Ann 收到'), 'the reloaded adapter to answer');
  assert.equal(t.instances.list()[0]?.memberId, ann.id);
  assert.notEqual(t.instances.list()[0]?.startedAt, before.startedAt, 'a new instance answers, not the retired one');
  await t.close();
});

test('reloading an adapter stops idle instances at once', async () => {
  const t = await testHost();
  t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const topic = t.topics.create({ title: 'Idle reload' });
  t.say(topic.id, '@ann hi');
  await until(() => t.history(topic.id).length === 2, 'reply');
  assert.equal(t.instances.list().length, 1);
  await t.host.runtime.reload('adapter-echo');
  assert.equal(t.instances.list().length, 0, 'an idle instance is stopped as part of the reload');
  t.say(topic.id, '@ann again');
  await until(() => t.messages.page(topic.id).at(-1)!.content.startsWith('Ann 收到'), 'the reloaded adapter answers');
  await t.close();
});

/** A reload whose new code waits behind a gate in its start, plus a spy that proves a dispatch is waiting for the reload. */
function gatedReload(runtime: Runtime, plugin: Plugin) {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const waiting = Promise.withResolvers<void>();
  const original = runtime.reloaded.bind(runtime);
  runtime.reloaded = async () => {
    waiting.resolve();
    await original();
  };
  return {
    entered, release, waiting,
    source: async (): Promise<Plugin> => ({
      ...plugin,
      async start(ctx) {
        entered.resolve();
        await release.promise;
        await plugin.start(ctx);
      },
    }),
    restore() { runtime.reloaded = original; },
  };
}

test('a dispatch in the window of an adapter reload waits for it and is answered by the new registration', async () => {
  const t = await testHost();
  const { runtime } = t.host;
  const provider: Plugin = {
    name: 'gated-provider',
    start(ctx) { ctx.implement('adapter', { name: 'gated', adapter: echoAdapter }); },
  };
  const gate = gatedReload(runtime, provider);
  try {
    await runtime.load(provider, { source: gate.source });
    const member = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'gated' });
    const topic = t.topics.create({ title: 'Dispatch during reload' });
    const reloading = runtime.reload(provider.name);
    await gate.entered.promise;
    t.say(topic.id, '@ann dispatch while replacement registers');
    await gate.waiting.promise;
    gate.release.resolve();
    await reloading;
    await until(() => t.messages.page(topic.id).some((m) => m.from.id === member.id && !!m.status), 'the reply to settle');
    const result = t.messages.page(topic.id).find((m) => m.from.id === member.id);
    assert.equal(result?.status, 'completed', result?.terminal?.reason ?? undefined);
    assert.match(result?.content ?? '', /Ann 收到/, 'the new registration answered');
  } finally {
    gate.release.resolve();
    gate.restore();
    await t.close();
  }
});

test('a dispatch that looked up the adapter before the reload still waits for it when the instance opens', async () => {
  const t = await testHost();
  const { runtime } = t.host;
  const provider: Plugin = {
    name: 'prepared-provider',
    start(ctx) { ctx.implement('adapter', { name: 'prepared', adapter: echoAdapter }); },
  };
  const gate = gatedReload(runtime, provider);
  const preparing = Promise.withResolvers<void>();
  const allowPreparation = Promise.withResolvers<void>();
  try {
    await runtime.load(provider, { source: gate.source });
    const member = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'prepared' });
    const topic = t.topics.create({ title: 'Reload after initial lookup' });
    t.say(topic.id, '@ann establish the session');
    await until(() => t.messages.page(topic.id).some((m) => m.from.id === member.id && m.status === 'completed'), 'the first turn to complete');
    await t.instances.stop({ topicId: topic.id }, { force: false });
    await runtime.load({
      name: 'prepared-input-barrier',
      start(ctx) {
        ctx.use({
          phase: Phase.SESSION_INIT,
          async handle({ member: inputMember }) {
            if (inputMember.id !== member.id) return;
            preparing.resolve();
            await allowPreparation.promise;
          },
          get: () => ({ title: 'test prepared input barrier' }),
        });
      },
    });
    t.say(topic.id, '@ann dispatch after the initial adapter lookup');
    await preparing.promise;
    const reloading = runtime.reload(provider.name);
    await gate.entered.promise;
    allowPreparation.resolve();
    await gate.waiting.promise;
    gate.release.resolve();
    await reloading;
    await until(() => t.messages.page(topic.id).filter((m) => m.from.id === member.id && !!m.status).length === 2, 'the second reply to settle');
    const result = t.messages.page(topic.id).filter((m) => m.from.id === member.id).at(-1);
    assert.equal(result?.status, 'completed', result?.terminal?.reason ?? undefined);
  } finally {
    allowPreparation.resolve();
    gate.release.resolve();
    gate.restore();
    await t.close();
  }
});

test('a turn waiting out a reload applies the new registration\'s session policy to changed options', async () => {
  const t = await testHost();
  const { runtime } = t.host;
  const provider: Plugin = {
    name: 'policy-provider',
    start(ctx) { ctx.implement('adapter', { name: 'policy', adapter: echoAdapter }); },
  };
  const gate = gatedReload(runtime, provider);
  try {
    await runtime.load(provider, {
      source: async () => ({
        ...provider,
        async start(ctx) {
          gate.entered.resolve();
          await gate.release.promise;
          ctx.implement('adapter', { name: 'policy', adapter: {
            ...echoAdapter,
            applies: { ...echoAdapter.applies, model: 'new-session' },
          } });
        },
      }),
    });
    const member = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'policy', options: { model: 'old-model' } });
    const topic = t.topics.create({ title: 'Apply options after reload' });
    t.say(topic.id, '@ann establish the prior session');
    await until(() => t.messages.page(topic.id).some((m) => m.from.id === member.id && m.status === 'completed'), 'the first reply establishes the session');
    const beforeReload = t.instances.session(topic.id, member.id);
    assert.ok(beforeReload);
    const reloading = runtime.reload(provider.name);
    await gate.entered.promise;
    t.members.save({ ...member, options: { model: 'new-model' } });
    t.say(topic.id, '@ann dispatch with the new model');
    await gate.waiting.promise;
    gate.release.resolve();
    await reloading;
    await until(() => t.messages.page(topic.id).filter((m) => m.from.id === member.id && m.status === 'completed').length === 2, 'the updated model to reply');
    assert.notEqual(t.instances.session(topic.id, member.id), beforeReload, 'the new registration declares a fresh session for a model change');
  } finally {
    gate.release.resolve();
    gate.restore();
    await t.close();
  }
});

test('a registration withdrawn while it judged a change does not end the session the new one would continue', async () => {
  const t = await testHost();
  const { runtime } = t.host;
  const provider: Plugin = {
    name: 'polarity-provider',
    start(ctx) {
      ctx.implement('adapter', { name: 'polarity', adapter: { ...echoAdapter, applies: { ...echoAdapter.applies, model: 'new-session' } } });
    },
  };
  const gate = gatedReload(runtime, provider);
  const preparing = Promise.withResolvers<void>();
  const allowPreparation = Promise.withResolvers<void>();
  try {
    await runtime.load(provider, {
      source: async () => ({
        ...provider,
        async start(ctx) {
          gate.entered.resolve();
          await gate.release.promise;
          ctx.implement('adapter', { name: 'polarity', adapter: echoAdapter });
        },
      }),
    });
    const member = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'polarity', options: { model: 'old-model' } });
    const topic = t.topics.create({ title: 'Old registration judged the change' });
    t.say(topic.id, '@ann establish the session');
    await until(() => t.messages.page(topic.id).some((m) => m.from.id === member.id && m.status === 'completed'), 'the first turn to complete');
    const beforeReload = t.instances.session(topic.id, member.id);
    assert.ok(beforeReload);
    await t.instances.stop({ topicId: topic.id }, { force: false });
    await runtime.load({
      name: 'polarity-input-barrier',
      start(ctx) {
        ctx.use({
          phase: Phase.SESSION_INIT,
          async handle({ member: inputMember }) {
            if (inputMember.id !== member.id) return;
            preparing.resolve();
            await allowPreparation.promise;
          },
          get: () => ({ title: 'test polarity input barrier' }),
        });
      },
    });
    t.members.save({ ...member, options: { model: 'new-model' } });
    t.say(topic.id, '@ann dispatch with the new model');
    await preparing.promise;
    const reloading = runtime.reload(provider.name);
    await gate.entered.promise;
    allowPreparation.resolve();
    await gate.waiting.promise;
    gate.release.resolve();
    await reloading;
    await until(() => t.messages.page(topic.id).filter((m) => m.from.id === member.id && !!m.status).length === 2, 'the second reply to settle');
    assert.equal(t.messages.page(topic.id).filter((m) => m.from.id === member.id).at(-1)?.status, 'completed');
    assert.equal(t.instances.session(topic.id, member.id), beforeReload, 'the registration in place continues the session');
  } finally {
    allowPreparation.resolve();
    gate.release.resolve();
    gate.restore();
    await t.close();
  }
});

test('a delivery withdrawn while waiting out a reload does not open an instance when the adapter returns', async () => {
  const t = await testHost();
  const { runtime } = t.host;
  const provider: Plugin = {
    name: 'withdrawn-provider',
    start(ctx) { ctx.implement('adapter', { name: 'withdrawn', adapter: echoAdapter }); },
  };
  const gate = gatedReload(runtime, provider);
  let openedCount = 0;
  const counting: Plugin = {
    ...provider,
    start(ctx) {
      ctx.implement('adapter', { name: 'withdrawn', adapter: {
        ...echoAdapter,
        open(adapterCtx) {
          openedCount++;
          return echoAdapter.open(adapterCtx);
        },
      } });
    },
  };
  try {
    await runtime.load(counting, {
      source: async () => ({
        ...counting,
        async start(ctx) {
          gate.entered.resolve();
          await gate.release.promise;
          await counting.start(ctx);
        },
      }),
    });
    const member = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'withdrawn' });
    const topic = t.topics.create({ title: 'Withdrawing a turn during reload' });
    const reloading = runtime.reload(counting.name);
    await gate.entered.promise;
    let current = true;
    const sending = Promise.allSettled([t.instances.send(topic.id, member.id, { turnId: 'withdrawn-turn', text: 'hello' }, () => current)]);
    await gate.waiting.promise;
    current = false;
    t.topics.remove(topic.id);
    gate.release.resolve();
    await Promise.all([reloading, sending]);
    assert.equal(openedCount, 0, 'a canceled delivery must not allocate a process and a session after the reload');
    assert.equal(t.instances.list().length, 0);
  } finally {
    gate.release.resolve();
    gate.restore();
    await t.close();
  }
});

for (const completes of [true, false]) {
  test(`a retired instance stops after a pending delivery ${completes ? 'ends synchronously' : 'is withdrawn'}`, async () => {
    const t = await testHost();
    let stopped = 0;
    const provider = (name: string, adapter: Adapter): Plugin => ({
      name,
      start(ctx) { ctx.implement('adapter', { name: 'sync-end', adapter }); },
    });
    await t.host.runtime.load(provider('sync-end-old', {
      ...echoAdapter,
      open(ctx) {
        const instance = echoAdapter.open(ctx);
        return {
          ...instance,
          send(input) {
            ctx.emit({ type: 'turn_end', turn: input.turnId, outcome: 'completed' });
          },
          async stop(opts) {
            stopped++;
            await instance.stop(opts);
          },
        };
      },
    }));
    const member = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'sync-end' });
    const topic = t.topics.create({ title: 'Retire after delivery' });
    const prepared = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const input = { turnId: 'sync-end-turn', text: 'hello' };
    const sending = t.instances.send(topic.id, member.id, input, () => true, async () => {
      prepared.resolve();
      await release.promise;
      return completes ? input : undefined;
    });
    try {
      await prepared.promise;
      await t.host.runtime.load(provider('sync-end-new', echoAdapter));
      assert.equal(t.instances.list().length, 1, 'the reserved instance remains available during delivery');
    } finally {
      release.resolve();
      await sending;
    }
    assert.equal(stopped, 1, 'the old instance stops as soon as no work is left');
    assert.equal(t.instances.list().length, 0);
    if (completes) {
      const next = { turnId: 'sync-end-next', text: 'next' };
      await t.instances.send(topic.id, member.id, next, () => true);
      assert.equal(t.instances.list().length, 1, 'the next turn opens a new instance instead of reusing the retired one');
    }
    await t.close();
  });
}

test('a draining instance keeps the append capability of the registration it started with', async () => {
  const t = await testHost();
  const provider = (name: string, adapter: Adapter): Plugin => ({
    name,
    start(ctx) { ctx.implement('adapter', { name: 'capped', adapter }); },
  });
  await t.host.runtime.load(provider('capped-append', echoAdapter));
  const member = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'capped' });
  const topic = t.topics.create({ title: 'Running append capability' });
  t.say(topic.id, '@ann work slowly\n!slow 300');
  await until(() => t.instances.list().some((row) => row.busy), 'the old adapter to start');
  assert.equal(t.instances.canAppend(topic.id, member.id), true);
  await t.host.runtime.load(provider('capped-no-append', { ...echoAdapter, append: false }));
  assert.equal(t.instances.list()[0]?.busy, true, 'the running turn is left to finish');
  assert.equal(t.instances.canAppend(topic.id, member.id), true, 'the draining instance still takes appends');
  assert.equal(t.instances.list()[0]?.canAppend, true);
  await t.close();
});

test('a forced stop keeps the host\'s reason over the adapter\'s own cancel', async () => {
  const t = await testHost();
  t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const topic = t.topics.create({ title: 'Stop reason' });
  t.say(topic.id, '@ann slow\n!slow 100');
  await until(() => t.instances.list().some((one) => one.busy), 'the turn to start');
  await t.instances.stop({ topicId: topic.id }, { force: true, reason: '测试原因' });
  await until(() => t.messages.page(topic.id).at(-1)?.status === 'canceled', 'the turn to be canceled');
  assert.equal(t.messages.page(topic.id).at(-1)!.terminal!.reason, '测试原因');
  await t.close();
});

test('the host loads an installed plugin at start', async () => {
  const home = testDirectory('installed-plugin-');
  mkdirSync(join(home, 'plugins', 'hello'), { recursive: true });
  writeFileSync(join(home, 'plugins', 'hello', 'index.js'),
    "export default { name: 'hello', start(ctx) { ctx.effect(ctx.get('entry').route('GET', '/api/hello', () => ({ hello: 'world' }))); } };\n");
  writeFileSync(join(home, 'plugins.json'), JSON.stringify({
    installed: [{ id: 'hello', version: null, source: { kind: 'local-archive', filename: 'hello.tgz' }, installedAt: 1, updatedAt: 1 }],
  }));
  const t = await testHost(home);
  assert.deepEqual(await (await fetch(`${t.host.url}/api/hello`)).json(), { hello: 'world' });
  await t.host.runtime.disable('hello');
  assert.equal((await fetch(`${t.host.url}/api/hello`)).status, 404, 'its route is gone with it');
  await t.close();
});

test('sealing on request: the session is closed quietly and the next one opens with where the last one ended', async () => {
  const t = await testHost();
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const topic = t.topics.create({ title: 't' });
  const first = t.say(topic.id, `${mention('ann')} hi`).message;
  await until(() => t.history(topic.id).length === 2, 'reply');
  const before = t.instances.session(topic.id, ann.id)!;
  const res = await fetch(`${t.host.url}/api/topics/${topic.id}/seal`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ memberId: ann.id }) });
  assert.deepEqual(await res.json(), { sessionId: before });
  assert.equal(t.instances.session(topic.id, ann.id), undefined);
  assert.equal(t.history(topic.id).length, 2, 'sealing adds nothing to public history');
  assert.equal(t.instances.list().length, 0);
  const told = (await runSessionInit(t.host.runtime, { topicId: topic.id, member: ann })).systemPrompt.join('\n');
  assert.match(told, /你是 Hostlet 成员 Ann \(@ann\)。文档与摘要短署名是「Ann \(@ann\)」。/, 'the member receives its identity and short signature');
  assert.doesNotMatch(told, /各主题中使用同一个成员身份/, 'redundant cross-topic identity wording is removed');
  assert.doesNotMatch(told, /post_to_topic 写成交办/, 'self-handoff details belong in the tool description');
  assert.doesNotMatch(told, /\[续接/, 'the last session is not part of static session.init');
  const background = t.a2a.send({ topicId: topic.id, from: { kind: 'member', id: 'owner' }, targets: [], content: 'recent public note' }).message;
  const question = t.say(topic.id, `${mention('ann')} continue`).message;
  await until(() => t.a2a.live(topic.id).length === 0 && t.history(topic.id).length === 5, 'reply in the new session');
  const nextInput = t.turnInput(t.a2a.turns(topic.id).sort((x, y) => y.startedAt - x.startedAt)[0]);
  assert.match(nextInput, new RegExp(`^\\[本批 1 条给你\\] 默认回复会在用户 的 ${question.id} 下开楼。\\n\\n\\[你所在的主题\\][\\s\\S]*\\[续接[\\s\\S]*会话 ${before}[\\s\\S]*\\n---\\n\\n\\[给你的消息\\][\\s\\S]*@ann continue[\\s\\S]*\\[旁观背景：只需知道，不用回\\][\\s\\S]*${background.id}.*recent public note`));
  assert.ok(!nextInput.includes(first.id), 'a new session keeps the last scan and does not repeat the previous addressed input');
  assert.doesNotMatch(nextInput, /最近聊了什么/);
  assert.notEqual(t.instances.session(topic.id, ann.id), before);
  await t.close();
});

test('the points of a session\'s life are listed with what each plugin adds there; a plugin switched off is no longer listed', async () => {
  const t = await testHost();
  const points = async () => (await (await fetch(`${t.host.url}/api/hooks`)).json()) as { name: string; title: string; group: string; by: { plugin: string; title?: string; when?: string }[] }[];
  const at = async (name: string) => (await points()).find((p) => p.name === name)!;
  const opening = await at('session.init');
  assert.equal(opening.title, '会话开始');
  assert.ok(opening.by.some((x) => x.plugin === 'prompt' && /共同规则/.test(x.title ?? '') && x.when), 'who adds what, and on what condition');
  assert.ok(opening.by.some((x) => x.plugin === 'topic-tools'));
  assert.ok(opening.by.some((x) => x.plugin === 'background'), 'one background line stays in session.init: deferred tool descriptions are not seen when choosing how to run a command');
  assert.ok((await at('session.prepare')).by.some((x) => x.plugin === 'skills'));
  assert.ok((await at('session.input')).by.some((x) => x.plugin === 'skills'));
  assert.equal(await at('session.changed'), undefined, 'session.changed is removed');
  assert.ok((await at('turn.ended')).by.some((x) => x.plugin === 'handoff'), 'events that plugins act on are points too');
  await t.host.runtime.disable('topic-tools');
  assert.ok(!(await at('session.init')).by.some((x) => x.plugin === 'topic-tools'));
  await t.close();
});

test('the shared rules editor reads the file verbatim and session prompts keep their text formatting', async () => {
  const t = await testHost();
  const file = join(t.home, 'prompts', 'rules.md');
  const text = '# Rules editor fixture\n\nKeep the original text.';
  const padded = '\n \t\n' + text + ' \t\n\n';
  const topic = t.topics.create({ title: 'Rules editor' });
  const member = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const opening = async () => promptFingerprintRuns((await runSessionInit(t.host.runtime, { topicId: topic.id, member })).systemPrompt.snapshot())
    .map(([, value]) => value).find((part) => part.includes(text));
  writeFileSync(file, text);
  const expectedPrompt = await opening();
  assert.ok(expectedPrompt?.endsWith(text));
  writeFileSync(file, padded);
  const response = await fetch(`${t.host.url}/api/hooks`);
  assert.equal(response.status, 200);
  const points = await response.json() as ReturnType<Runtime['injections']>;
  const prompt = points.find((p) => p.name === 'session.init')?.by.find((note) => note.plugin === 'prompt');
  assert.equal(prompt?.actions?.[0]?.ask?.[0]?.value, padded);
  assert.equal(await opening(), expectedPrompt);
  await t.close();
});

const jsonInit = (method: string, body: unknown) => ({ method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
const directoryInstall = (path: string, replace = false) => jsonInit('POST', { source: { kind: 'local-directory', path }, replace });

test('plugin configuration steps use declared operations and can save only their target fields', async () => {
  const source = testDirectory('plugin-operation-');
  const yaml = join(source, 'plugin.yaml');
  const manifest = `pluginId: step-fixture
configuration:
  - { key: token, kind: secret, hidden: true }
  - { key: other, kind: string }
  - key: login
    kind: operation
    target: [token]
    status: { method: step_fixture.state }
    actions:
      - id: start
        label: Start
        render: button
        action: { method: step_fixture.start }
        next: wait
      - id: wait
        label: Wait
        render: polling
        action: { method: step_fixture.wait }
        timeout: 60
        rollback: start
        next: off
      - id: off
        label: Remove
        render: button
        action: { method: step_fixture.off }
        next: start
  - key: unavailable
    kind: operation
    target: []
    actions: [{ id: start, label: Other, render: button, action: { method: host.plugin_config_set } }]
`;
  writeFileSync(join(source, 'index.mjs'), `export default (_home, ext) => ({ name: ext.id, start(ctx) {
    const entry = ctx.get('entry'), ready = ext.secrets.get('token') === 'fixture-secret';
    ctx.effect(entry.group('step_fixture', 'Fixture'));
    const op = (name, run) => ctx.effect(entry.op({ name: 'step_fixture.' + name, about: name, http: ['POST', '/api/plugins/' + ext.id + '/' + name], run }));
    op('start', () => ({ state: 'done', render: 'text', data: 'Scan the fixture' }));
    op('state', () => ({ state: 'done', step: ready ? 'off' : 'start' }));
    const save = async (token) => {
      await ext.config.applyOperation('login', { token });
      return { state: 'done', saved: true };
    };
    op('wait', () => save('fixture-secret'));
    op('off', () => save(null));
    ctx.on('config.changed', ({ scope, key }) => { if (scope === 'plugin:' + ext.id && key === 'token') ext.reload(); });
  } });`);
  const t = await testHost();
  const plugins = t.host.url + '/api/plugins';
  for (const invalid of [
    manifest.replace('target: [token]', 'target: [missing]'),
    manifest.replace('id: wait', 'id: start'),
    manifest.replace('rollback: start', 'rollback: missing'),
    manifest.replace('next: wait', 'next: missing'),
    manifest.replace('timeout: 60', 'timeout: 0'),
  ]) {
    writeFileSync(yaml, invalid);
    const response = await fetch(plugins + '/install', directoryInstall(source));
    assert.equal(response.status, 400);
    assert.match((await response.json()).error, /plugin\.yaml/);
  }
  writeFileSync(yaml, manifest);
  const installed = await fetch(plugins + '/install', directoryInstall(source));
  assert.equal(installed.status, 200);
  await installed.json();
  const projected = async () => (await (await fetch(t.host.url + '/api/config?scope=plugin:step-fixture')).json()).groups[0];
  const login = (await projected()).fields.find((field: { key: string }) => field.key === 'login');
  assert.equal(login.available, true);
  assert.equal(login.actions[1].call.path, '/api/plugins/step-fixture/wait');
  assert.equal((await projected()).fields.find((field: { key: string }) => field.key === 'unavailable').available, false);
  const path = plugins + '/step-fixture';
  const call = async (name: string, args = {}) => {
    const res = await fetch(path + '/' + name, jsonInit('POST', args));
    assert.equal(res.status, 200);
    return res.json();
  };
  assert.equal((await fetch(t.host.url + '/api/config', jsonInit('PUT', { scope: 'plugin:step-fixture', updates: { token: 'ordinary write' } }))).status, 403);
  assert.equal((await fetch(t.host.url + '/api/config', jsonInit('PUT', { scope: 'plugin:step-fixture', updates: { missing: 'x' } }))).status, 400);
  const secretFile = join(t.home, 'secrets/step-fixture.json');
  assert.equal(existsSync(secretFile), false);
  assert.equal((await call('start')).render, 'text');
  const waiting = nextReload(t.host.runtime, 'step-fixture');
  assert.equal((await call('wait')).saved, true);
  await waiting;
  assertPrivateFile(secretFile);
  const after = await projected();
  const tokenField = after.fields.find((field: { key: string }) => field.key === 'token');
  assert.equal(tokenField.value, null);
  assert.equal(tokenField.hasValue, true);
  assert.ok(!JSON.stringify(after).includes('fixture-secret'));
  assert.equal((await call('state')).step, 'off');
  const removing = nextReload(t.host.runtime, 'step-fixture');
  assert.equal((await call('off')).saved, true);
  await removing;
  assert.equal((await call('state')).step, 'start');
  await t.close();
});

test('configuration actions project optional topics and named choices from the operation schema', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  const source = testDirectory('config-arguments-');
  writeFileSync(join(source, 'plugin.yaml'), `pluginId: config-args
configuration:
  - kind: operation
    key: route
    target: []
    status: { method: config_args.state }
    actions:
      - { id: start, label: Start, render: button, action: { method: config_args.start }, next: wait }
      - { id: wait, label: Wait, render: polling, timeout: 60, action: { method: config_args.wait }, next: move }
      - { id: move, label: Move, render: button, action: { method: config_args.move } }
`);
  writeFileSync(join(source, 'index.mjs'), `export default (_home, ext) => ({
    name: ext.id, start(ctx) {
      const entry = ctx.get('entry');
      const topicId = { type: 'string', description: 'Topic' };
      const register = (name, properties, required = []) => ctx.effect(entry.op({
        name: 'config_args.' + name, about: name, topic: 'topicId',
        input: { type: 'object', properties, required, additionalProperties: false },
        http: ['POST', '/api/plugins/' + ext.id + '/' + name], run: (args) => args,
      }));
      register('start', { topicId, extra: { type: 'number' } });
      register('wait', { topicId });
      register('state', { topicId });
      register('move', {
        topicId,
        room: { description: 'Conversation', oneOf: [{ const: 'dm:1', title: 'Personal chat' }, { const: 'group:2' }] },
        mode: { description: 'Mode', type: 'string', enum: ['now', 'later'] },
      }, ['room', 'mode', 'topicId']);
    },
  });`);
  const plugins = t.host.url + '/api/plugins';
  const installed = await fetch(plugins + '/install', directoryInstall(source));
  assert.equal(installed.status, 200);
  const [field] = (await (await fetch(t.host.url + '/api/config?scope=plugin:config-args')).json()).groups[0].fields;
  assert.equal(field.available, true);
  assert.deepEqual(field.actions.map((step: { call: { ask: unknown[] } }) => step.call.ask), [
    [{ key: 'topicId', label: 'Topic', topic: true, required: false }],
    [],
    [
      { key: 'room', label: 'Conversation', topic: false, required: true, options: [
        { value: 'dm:1', label: 'Personal chat' }, { value: 'group:2', label: 'group:2' },
      ] },
      { key: 'mode', label: 'Mode', topic: false, required: true, options: [
        { value: 'now', label: 'now' }, { value: 'later', label: 'later' },
      ] },
      { key: 'topicId', label: 'Topic', topic: true, required: true },
    ],
  ]);
  assert.deepEqual(field.statusCall.ask, []);
  const call = (action: string, args: object) => fetch(plugins + '/config-args/' + action, jsonInit('POST', args));
  assert.deepEqual(await (await call('start', {})).json(), {});
  assert.equal((await call('move', { room: 'dm:1', mode: 'now' })).status, 400);
  assert.equal((await call('move', { room: 'dm:1', mode: 'missing', topicId: 'top_other' })).status, 400);
  const args = { room: 'dm:1', mode: 'now', topicId: 'top_other' };
  assert.deepEqual(await (await call('move', args)).json(), args);
});

test('an installed manifest-free plugin rereads its entry when switched back on; a bare directory stays invisible', async () => {
  const source = testDirectory('hello-source-');
  const write = (dir: string, word: string) => writeFileSync(join(dir, 'index.js'),
    `export default (home, { id }) => ({ name: 'hello', start(ctx) { ctx.effect(ctx.get('entry').route('GET', '/api/hello', () => ({ hello: '${word}', id }))); } });\n`);
  write(source, 'world');
  const t = await testHost();
  const installed = join(t.home, 'plugins', 'hello');
  const hello = async () => (await (await fetch(`${t.host.url}/api/hello`)).json()) as { hello: string };
  const turn = (name: string, action: 'enable' | 'disable') =>
    fetch(`${t.host.url}/api/plugins/${name}/switch`, jsonInit('POST', { action }));
  assert.equal((await fetch(`${t.host.url}/api/plugins/install`, directoryInstall(source))).status, 200);
  assert.deepEqual(await hello(), { hello: 'world', id: 'hello' });
  write(installed, 'again');
  await turn('hello', 'disable');
  assert.equal((await fetch(`${t.host.url}/api/hello`)).status, 404);
  assert.equal((await turn('hello', 'enable')).status, 200);
  assert.deepEqual(await hello(), { hello: 'again', id: 'hello' }, 'the file as it is now, with the host still running');

  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const topic = t.topics.create({ title: 't' });
  const servers = async () => (await runSessionMcp(t.host.runtime, { topicId: topic.id, member: ann })).map((s) => s.name);
  await turn('tools', 'disable');
  assert.deepEqual(await servers(), [], 'the plugins that need it stopped with it');
  await turn('tools', 'enable');
  assert.deepEqual((await servers()).sort(), ['hostlet', 'plans'], 'and came back with it');
  assert.ok(t.host.runtime.get('tools').servers().find((s) => s.server === 'hostlet')!.tools.some((x) => x.name === 'job_start'));

  mkdirSync(join(t.home, 'plugins', 'later'));
  writeFileSync(join(t.home, 'plugins', 'later', 'index.js'), "export default { name: 'later', start(ctx) { ctx.effect(ctx.get('entry').route('GET', '/api/later', () => ({ added: 'while running' }))); } };\n");
  assert.equal((await fetch(`${t.host.url}/api/later`)).status, 404);
  assert.equal((await fetch(`${t.host.url}/api/plugins/scan`, { method: 'POST' })).status, 404);
  await t.close(true);
  const again = await testHost(t.home);
  assert.equal((await fetch(`${again.host.url}/api/plugins/hello`)).status, 200);
  assert.equal((await fetch(`${again.host.url}/api/plugins/later`)).status, 404, 'restart only loads registered plugins');
  assert.deepEqual(await (await fetch(`${again.host.url}/api/hello`)).json(), { hello: 'again', id: 'hello' });
  await again.close();
});

test('plugin indexes require a strict child of the index root before and after resolving directory links', async (t) => {
  const home = openHome(['--home', testDirectory('plugin-index-')]);
  const root = home.path('bundle'), physical = home.path('packages');
  mkdirSync(join(physical, 'inside'), { recursive: true });
  writeFileSync(join(physical, 'inside', 'index.mjs'), "export default { name: 'listed', start() {} };\n");
  linkDirectory(physical, root);
  linkDirectory(join(physical, 'inside'), join(root, 'alias'));
  linkDirectory(physical, join(root, 'self'));
  const outside = home.path('bundle-other');
  mkdirSync(outside);
  linkDirectory(outside, join(root, 'other'));
  linkDirectory(outside, home.path('plugins', 'external-link'));
  mkdirSync(home.path('plugins', 'listed'));
  linkDirectory(outside, home.path('plugins', 'listed', '.override'));

  // Re-enter the same directory with different casing where native path comparisons allow it.
  const spelling = relative('bundle', 'BUNDLE') === '' ? 'BUNDLE' : 'bundle';
  const bundled = (id: string, path: string) => ({ id, source: { kind: 'builtin', path } });
  writeFileSync(join(root, 'builtin.json'), JSON.stringify({ installed: [
    bundled('listed', `../${spelling}/alias`),
    bundled('absolute', join(root, 'inside')), bundled('root', '.'), bundled('sibling', '../bundle-other'),
    bundled('outside-alias', '../packages/inside'), bundled('linked-root', 'self'), bundled('linked-parent', 'other/missing'),
  ] }));
  const source = { kind: 'local-directory', path: outside };
  writeFileSync(home.path('plugins.json'), JSON.stringify({ installed: [
    { id: 'external-link', source }, { id: 'listed', source, codeDir: '.override' },
  ] }));

  const runtime = new Runtime(), packages = pluginPackages(home, runtime);
  t.after(() => runtime.shutdown(true));
  for (const plugin of [pushPlugin, entryPlugin(home), configPlugin(home), packages.plugin]) await runtime.load(plugin);
  const rejected = ['absolute', 'root', 'sibling', 'outside-alias', 'linked-root', 'linked-parent', 'external-link', 'listed'];
  assert.deepEqual(await packages.load([], root), rejected.map((id) => `插件 ${id} 的目录必须在清单所在的插件目录内`));
  assert.equal(runtime.list().find(({ name }) => name === 'listed')?.state, 'started', 'the valid bundled package still starts');
});

test('bundled packages share configuration, persistence and reloading with installed plugins', async (t) => {
  const id = 'config-fixture', root = testDirectory('built-in-source-'), dir = join(root, 'fixture-package');
  cpSync(new URL('./fixtures/plugin-config/', import.meta.url), dir, { recursive: true });
  writeFileSync(join(root, 'builtin.json'), JSON.stringify({ installed: [
    { id, version: null, source: { kind: 'builtin', path: './fixture-package' }, installedAt: 0, updatedAt: 0 },
  ] }));
  const unlisted = join(root, 'unlisted');
  mkdirSync(unlisted);
  writeFileSync(join(unlisted, 'index.mjs'), "export default { name: 'unlisted', start() {} };\n");
  const home = openHome(['--home', testDirectory('built-in-home-')]);
  const runtime = new Runtime(), packages = pluginPackages(home, runtime);
  t.after(() => runtime.shutdown(true));
  for (const plugin of [pushPlugin, entryPlugin(home), configPlugin(home), packages.plugin]) await runtime.load(plugin);
  assert.deepEqual(await packages.load([], root), []);
  await runtime.finishStart(packages.recoverReadyFailures);
  assert.ok(!runtime.list().some(({ name }) => name === 'unlisted'), 'only the shipped index registers packages');

  const path = runtime.get('entry').url + '/api/plugins';
  const get = async (subpath: string) => (await fetch(path + subpath)).json();
  const save = (updates: Record<string, unknown>) => fetch(runtime.get('entry').url + '/api/config', jsonInit('PUT', { scope: 'plugin:' + id, updates }));
  const projection = async () => (await (await fetch(runtime.get('entry').url + '/api/config?scope=plugin:' + id)).json()).groups[0];
  const state = () => get('/' + id + '/state');
  const detail = await get('/' + id);
  const [info] = (await get('')).filter((plugin: { name: string }) => plugin.name === id);
  assert.deepEqual(info, Object.fromEntries(Object.keys(info).map((key) => [key, detail[key]])));
  assert.equal(info.state, 'started');
  assert.equal(info.external, undefined);
  assert.equal(info.hasConfig, true);
  assert.equal(info.version, '1.0.0');
  assert.equal(info.title, 'Configuration Fixture');
  assert.deepEqual((await projection()).steps, [{ text: 'Configure the fixture' }]);
  assert.equal((await projection()).fields.find((field: { key: string }) => field.key === 'endpoint').readonly, undefined);
  const initially = await state();
  assert.deepEqual([initially.dir, initially.endpoint, initially.settings.fixedTags, initially.configured, initially.revision],
    [dir, 'https://example.test/default', ['first', 'second'], false, 1]);

  const endpoint = 'https://example.test/edited', token = 'test-plugin-token';
  const settings = home.path('data', id, 'settings.json'), secret = home.path('secrets', id + '.json');
  const locked = {
    fixedText: 'edited', fixedSize: '5', fixedUrl: endpoint, fixedActive: 'false', fixedMode: 'local',
    fixedTags: '[]', fixedRows: '[]', fixedEmptyRows: '[]',
  };
  for (const [key, value] of Object.entries(locked)) {
    assert.equal((await projection()).fields.find((field: { key: string }) => field.key === key).readonly, true);
    for (const attempted of [value, null, '']) {
      const response = await save({ endpoint, token, [key]: attempted });
      assert.equal(response.status, 400, key);
      assert.match((await response.json()).error, /只读/, key);
    }
  }
  assert.equal(existsSync(home.path('data', id)), false);
  assert.equal(existsSync(secret), false);
  assert.deepEqual(await state(), initially);

  const targets = [{ name: 'Edited', policy: 'custom' }, { name: 'Preset', policy: 'supplied' }];
  writeFileSync(join(dir, 'revision.mjs'), 'export const revision = 2;');
  const reloaded = nextReload(runtime, id);
  const saved = await save({ endpoint, token, targets: JSON.stringify(targets) });
  assert.equal(saved.status, 200);
  const response = await saved.json();
  assert.equal(response.saved, true);
  const projectedAfterSave = await projection();
  const projectedToken = projectedAfterSave.fields.find((field: { key: string }) => field.key === 'token');
  assert.equal(projectedToken.value, null);
  assert.equal(projectedToken.hasValue, true);
  assert.ok(!JSON.stringify(projectedAfterSave).includes(token));
  assert.deepEqual(JSON.parse(readFileSync(settings, 'utf8')), { endpoint, targets });
  assert.deepEqual(JSON.parse(readFileSync(secret, 'utf8')), { token });
  assertPrivateFile(secret);
  await reloaded;
  assert.equal((await get('/' + id)).code?.split('+changes@')[0], home.codeId, 'reload reads the current code from disk');
  const running = await state();
  assert.deepEqual([running.dir, running.endpoint, running.settings.targets, running.configured, running.revision],
    [dir, endpoint, targets, true, 2]);

  assert.equal((await save({ endpoint: 'https://example.test/ignored', fixedText: null })).status, 400);
  assert.equal(JSON.parse(readFileSync(settings, 'utf8')).endpoint, endpoint);

  writeFileSync(join(dir, 'revision.mjs'), 'export const revision = 3;');
  assert.equal((await state()).revision, 2);
  assert.equal((await fetch(path + '/' + id + '/reload', { method: 'POST' })).status, 200);
  assert.equal((await state()).revision, 3);

  const manifest = join(dir, 'plugin.yaml');
  writeFileSync(manifest, readFileSync(manifest, 'utf8').replace('1.0.0', '1.1.0').replace('default: Fixed,', 'default: Revised,'));
  const switchPlugin = (action: string) => fetch(path + '/' + id + '/switch', jsonInit('POST', { action }));
  assert.equal((await switchPlugin('disable')).status, 200);
  assert.equal((await switchPlugin('enable')).status, 200);
  assert.equal((await get('/' + id)).version, '1.1.0');
  assert.equal((await state()).settings.fixedText, 'Revised');
  assert.equal((await state()).configured, true);

  assert.equal((await fetch(path + '/' + id, { method: 'DELETE' })).status, 400);
  assert.equal((await fetch(path + '/' + id + '/update', { method: 'POST' })).status, 400);
  assert.equal((await fetch(path + '/install', directoryInstall(dir))).status, 409);
  assert.equal((await fetch(runtime.get('entry').url + '/api/config', jsonInit('PUT', { scope: 'plugin:not-found', updates: { x: 'y' } }))).status, 404);
  assert.equal((await fetch(runtime.get('entry').url + '/api/config', jsonInit('PUT', { scope: 'plugin:entry', updates: { x: 'y' } }))).status, 404);

  // Manifest validation rejects invalid readonly declarations at the single boundary.
  const bad = testDirectory('bad-manifest-');
  writeFileSync(join(bad, 'index.mjs'), 'export default { name: "bad", start() {} };\n');
  // Manifest validation accepts open custom resultRender strings (aligned with ConsoleFragment.results) and rejects empty strings.
  writeFileSync(join(bad, 'plugin.yaml'), `pluginId: custom-render
configuration:
  - key: val
    kind: string
  - key: run
    kind: operation
    target: [val]
    actions:
      - id: launch
        label: Launch
        render: button
        resultRender: custom-preview
        action: { method: custom_render.launch }
`);
  assert.equal(readPluginPackage(bad).manifest?.configuration?.[1]?.actions?.[0]?.resultRender, 'custom-preview');
  writeFileSync(join(bad, 'plugin.yaml'), `pluginId: bad-render
configuration:
  - key: val
    kind: string
  - key: run
    kind: operation
    target: [val]
    actions:
      - id: launch
        label: Launch
        render: button
        resultRender: ""
        action: { method: bad_render.launch }
`);
  assert.throws(() => readPluginPackage(bad), /resultRender/);
  for (const [yaml, pattern] of [
    ['pluginId: bad\nconfiguration:\n  - { key: a, kind: string, readonly: true }\n', /需要声明默认值/],
    ['pluginId: bad\nconfiguration:\n  - { key: s, kind: secret, readonly: true }\n', /不能设为只读/],
    ['pluginId: bad\nconfiguration:\n  - { key: r, kind: records, recordFields: [{ key: x, kind: string, readonly: true }] }\n', /只读/],
  ] as const) {
    writeFileSync(join(bad, 'plugin.yaml'), yaml);
    assert.throws(() => readPluginPackage(bad), pattern);
  }
});

test('a foundation plugin can be overridden, hot-reloaded and switched back without losing its data', async () => {
  const id = 'topic-tools';
  const source = testDirectory('builtin-override-source-');
  const manifest = `pluginId: ${id}
version: 2.0.0
topic: { title: Fixture, summary: Override topic }
configuration:
  - { key: greeting, kind: string }
  - { key: token, kind: secret }
`;
  const code = (revision: number) => `import assert from 'node:assert/strict';
  import { isNativeFileName } from 'hostlet/sdk';
  export default (home, ext) => ({ name: '${id}', start(ctx) {
    assert.equal(isNativeFileName('override-fixture'), true);
    const topic = ext.topic();
    ctx.effect(ctx.get('entry').route('GET', '/api/plugins/${id}/override-fixture', () => ({
      revision: ${revision}, topic: topic.id, greeting: ext.config.get('greeting'), hasToken: !!ext.secrets.get('token'),
    })));
  } });`;
  writeFileSync(join(source, 'plugin.yaml'), manifest);
  writeFileSync(join(source, 'index.mjs'), code(1));

  let t = await testHost();
  const topic = topicOwnership(t.topics).create({ title: 'Already bound', summary: 'Keep this topic' }, id);
  const data = join(t.home, 'data', id);
  const saved = [
    [join(data, 'settings.json'), '{ "greeting": "from the bundled plugin" }\n'],
    [join(t.home, 'secrets', id + '.json'), '{ "token": "test-only-token" }\n'],
    [join(data, 'runtime-state.json'), '{ "saved": 7 }\n'],
  ] as const;
  for (const [file, bytes] of saved) {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, bytes, { mode: 0o600 });
  }
  const assertData = () => {
    for (const [file, bytes] of saved) assert.equal(readFileSync(file, 'utf8'), bytes);
    assert.equal(t.topics.get(topic.id)?.plugin, id);
    assert.equal(t.topics.get(topic.id)?.archivedAt, null);
  };
  const request = (path: string, init?: RequestInit) => fetch(`${t.host.url}/api/plugins${path}`, init);
  const detail = async () => (await request('/' + id)).json();
  const state = async () => (await request('/' + id + '/override-fixture')).json();
  const index = join(t.home, 'plugins.json');
  const override = join(t.home, 'plugins', id, '.override');
  const restore = () => request('/' + id + '?purgeData=true', { method: 'DELETE' });
  assert.equal((await request('/install', directoryInstall(source))).status, 409);
  assert.equal(existsSync(override), false);
  const installed = await request('/install', directoryInstall(source, true));
  assert.equal(installed.status, 200, await installed.clone().text());
  assert.deepEqual((await installed.json()).source, { kind: 'local-directory', path: source });
  assert.deepEqual(await state(), { revision: 1, topic: topic.id, greeting: 'from the bundled plugin', hasToken: true });
  assert.equal((await detail()).overrides, 'builtin');
  assert.equal((await detail()).foundation, true, 'a local manifest without the foundation flag inherits bundled UI protection');
  assert.equal((await detail()).topicSwitch, undefined, 'the installed path does not change the built-in default');
  assert.equal((await (await request('')).json()).find((row: { name: string }) => row.name === id).overrides, 'builtin');
  assertData();

  writeFileSync(join(source, 'index.mjs'), code(2));
  assert.equal((await request('/' + id + '/update', { method: 'POST' })).status, 200);
  assert.equal((await state()).revision, 2);
  writeFileSync(join(override, 'index.mjs'), code(3));
  assert.equal((await request('/' + id + '/reload', { method: 'POST' })).status, 200);
  assert.equal((await state()).revision, 3);

  await t.close(true);
  t = await testHost(t.home);
  assert.deepEqual(t.host.problems, []);
  assert.equal((await detail()).overrides, 'builtin');
  assert.equal((await detail()).foundation, true);
  assert.equal((await state()).revision, 3);
  assert.match(readFileSync(join(t.home, 'logs', 'host.log'), 'utf8'), /插件 topic-tools 使用本地覆盖版本/);
  assertData();

  await renamePath(index, index + '.saved');
  mkdirSync(index);
  const failed = await restore();
  assert.equal(failed.status, 400, await failed.clone().text());
  assert.equal((await state()).revision, 3, 'an index write failure restores the active override');
  assert.equal((await detail()).overrides, 'builtin');
  assertData();
  await removePath(index, { recursive: true });
  await renamePath(index + '.saved', index);

  assert.equal((await restore()).status, 200);
  assert.equal((await detail()).overrides, undefined);
  assert.equal((await detail()).external, undefined);
  assert.equal((await detail()).state, 'started');
  assert.equal((await request('/' + id + '/override-fixture')).status, 404);
  assert.deepEqual(JSON.parse(readFileSync(index, 'utf8')), { installed: [] });
  assert.equal(existsSync(override), false);
  assertData();
  assert.equal((await restore()).status, 400, 'the shipped plugin cannot be removed');

  const archive = tarArchive([['package/plugin.yaml', manifest], ['package/index.mjs', code(4)]]);
  const uploaded = await request('/install/archive?filename=override.tgz&replace=1', {
    method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: new Uint8Array(archive),
  });
  assert.equal(uploaded.status, 200, await uploaded.clone().text());
  assert.deepEqual((await uploaded.json()).source, { kind: 'local-archive', filename: 'override.tgz' });
  assert.equal((await state()).revision, 4);
  assert.equal((await restore()).status, 200);
  assertData();
  await t.close();
});

test('a previously installed root package takes precedence if its ID is now bundled', async () => {
  const home = testDirectory('builtin-existing-install-');
  const id = 'topic-tools';
  const dir = join(home, 'plugins', id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'index.mjs'), `export default { name: '${id}', title: 'Previously installed', start() {} };`);
  mkdirSync(join(home, 'data', id), { recursive: true });
  writeFileSync(join(home, 'data', id, 'settings.json'), '{"saved":"from the external package"}\n');
  writeFileSync(join(home, 'plugins.json'), JSON.stringify({ installed: [
    { id, version: null, source: { kind: 'local-archive', filename: 'old.tgz' }, installedAt: 1, updatedAt: 1 },
  ] }));
  const t = await testHost(home);
  assert.deepEqual(t.host.problems, []);
  const url = `${t.host.url}/api/plugins/${id}`;
  const get = async () => (await fetch(url)).json();
  const active = await get();
  assert.equal(active.title, 'Previously installed');
  assert.equal(active.overrides, 'builtin');
  assert.equal(active.foundation, true);
  assert.equal((await fetch(url, { method: 'DELETE' })).status, 200);
  assert.equal((await get()).title, '主题工具');
  assert.equal(existsSync(join(dir, 'index.mjs')), false);
  assert.equal(readFileSync(join(home, 'data', id, 'settings.json'), 'utf8'), '{"saved":"from the external package"}\n');
  await t.close();
});

const PLUGIN_FIXTURE = `pluginId: fixture
version: 1.2.0
name: Fixture plugin
description:
  default: The manifest description
  translations: { zh: 测试插件 }
steps:
  - Set up the plugin
  - { text: Configure remote mode, mode: remote }
configuration:
  - { key: token, kind: secret, label: API token, required: true }
  - { key: fixed, kind: string, default: Locked, readonly: true }
  - { key: mode, kind: select, default: local, options: [{ value: local, label: Local }, { value: remote, label: Remote }] }
  - key: endpoint
    kind: url
    requiredWhen: { key: mode, value: remote }
  - { key: size, kind: number, default: 2 }
  - { key: active, kind: boolean, default: false }
  - { key: tags, kind: list, default: [first] }
  - key: rows
    kind: records
    recordFields: [{ key: name, kind: string, required: true }, { key: flags, kind: list }]
    recordPresets: [{ id: sample, label: Sample, value: { name: example } }]
configurationVariants:
  discriminator: mode
  branches:
    - { id: local, when: { properties: { mode: { const: local } } }, fields: [] }
    - { id: remote, when: { properties: { mode: { const: remote } } }, fields: [endpoint] }
runtime: { entrypoint: src/index.mjs }
`;
const PLUGIN_CODE = `import { version } from './version.mjs';
export default function (home, ext) {
  return { name: 'fixture', start(ctx) {
    const settings = ext.config.all(), configured = !!ext.secrets.get('token');
    ctx.effect(ctx.get('entry').route('GET', '/api/plugins/fixture/state', () => ({ id: ext.id, dir: ext.dir, version, settings, configured })));
    ctx.when('tools', (tools) => tools.register('fixture', { name: 'fixture_read', description: 'A fixture tool', input: { type: 'object' }, run: () => ({ version }) }));
    ctx.on('config.changed', ({ scope }) => { if (scope === 'plugin:fixture') ext.reload(); });
  } };
}`;

test('directory installs are serialized, configure and reload, update imported code, and uninstall the registered tool and route', async () => {
  const source = testDirectory('plugin-source-');
  const entry = join(source, 'src', 'index.mjs');
  mkdirSync(join(source, 'src'));
  writeFileSync(join(source, 'plugin.yaml'), PLUGIN_FIXTURE);
  writeFileSync(entry, PLUGIN_CODE);
  writeFileSync(join(source, 'src', 'version.mjs'), 'export const version = 1;');
  writeFileSync(join(source, 'settings.json'), JSON.stringify({ size: 900 }));
  const lifecycle: { kind: Events['plugin.changed']['kind']; version?: string; state?: string; off: boolean }[] = [];
  const t = await testHost(undefined, [{
    name: 'inventory-observer',
    start(ctx) {
      const config = ctx.get('config');
      ctx.on('plugin.changed', ({ name, kind }) => {
        const installed = existsSync(join(t.home, 'plugins.json'))
          ? (JSON.parse(readFileSync(join(t.home, 'plugins.json'), 'utf8')) as { installed: { id: string; version: string }[] }).installed
          : [];
        lifecycle.push({
          kind, version: installed.find((row) => row.id === name)?.version,
          state: ctx.runtime.list().find((plugin) => plugin.name === name)?.state,
          off: config.get<string[]>('settings', 'plugins.disabled').includes(name),
        });
      });
    },
  }]);
  const request = (path: string, init?: RequestInit) => fetch(t.host.url + '/api/plugins' + path, init);
  const projection = async () => (await (await fetch(t.host.url + '/api/config?scope=plugin:fixture')).json()).groups[0];
  const state = async () => (await request('/fixture/state')).json();
  const get = async () => (await request('/fixture')).json();
  const inventory = () => JSON.parse(readFileSync(join(t.home, 'plugins.json'), 'utf8')).installed;
  const installed = join(t.home, 'plugins', 'fixture');
  const secrets = join(t.home, 'secrets', 'fixture.json');
  const settings = join(t.home, 'data', 'fixture', 'settings.json');
  const mcp = () => t.host.runtime.get('tools').probe('fixture');
  const results = await Promise.all([request('/install', directoryInstall(source)), request('/install', directoryInstall(source))]);
  assert.deepEqual(results.map((result) => result.status).sort(), [200, 409]);
  const first = (await get());
  assert.deepEqual([first.external, first.version, first.title, first.about, first.hasConfig], [true, '1.2.0', 'Fixture plugin', 'The manifest description', true]);
  assert.deepEqual((await projection()).steps, [{ text: 'Set up the plugin' }, { text: 'Configure remote mode', mode: 'remote' }]);
  assert.equal((await projection()).fields.find((field: { key: string }) => field.key === 'token').value, null);
  assert.equal((await projection()).variants.discriminator, 'mode');
  assert.deepEqual(inventory(), [{
    id: 'fixture', version: '1.2.0', source: { kind: 'local-directory', path: source },
    installedAt: first.installedAt, updatedAt: first.updatedAt,
  }]);
  assert.deepEqual(await state(), { id: 'fixture', dir: installed, version: 1, settings: { fixed: 'Locked', mode: 'local', size: 2, active: false, tags: ['first'] }, configured: false });
  assert.deepEqual((await mcp()).map(({ name }) => name), ['fixture_read']);

  const secret = 'test-fixture-secret';
  const rows = [{ name: 'Example', flags: ['on'] }];
  const save = (updates: Record<string, unknown>) => fetch(t.host.url + '/api/config', jsonInit('PUT', { scope: 'plugin:fixture', updates }));
  assert.equal((await projection()).fields.find((field: { key: string }) => field.key === 'fixed').readonly, true);
  const readonly = await save({ token: secret, fixed: 'edited' });
  assert.equal(readonly.status, 400);
  assert.match((await readonly.json()).error, /只读/);
  assert.equal((await save({ token: secret, mode: 'unexpected' })).status, 400);
  assert.equal((await save({ token: false })).status, 400);
  assert.equal((await save({ rows: '[{}]' })).status, 400);
  assert.equal(existsSync(secrets), false, 'a failed patch writes neither document');
  const firstReload = nextReload(t.host.runtime, 'fixture');
  assert.equal((await save({ token: secret, mode: 'remote', endpoint: 'https://example.test', size: '0', active: 'true', tags: '["next"]', rows: JSON.stringify(rows) })).status, 200);
  await firstReload;
  assertPrivateFile(secrets);
  assert.deepEqual(JSON.parse(readFileSync(secrets, 'utf8')), { token: secret });
  const configured = { mode: 'remote', endpoint: 'https://example.test', size: 0, active: true, tags: ['next'], rows };
  assert.deepEqual(JSON.parse(readFileSync(settings, 'utf8')), configured);
  assert.deepEqual(await state(), { id: 'fixture', dir: installed, version: 1, settings: { fixed: 'Locked', ...configured }, configured: true }, 'the running plugin read the new configuration during start');
  const detail = await projection();
  const detailToken = detail.fields.find((field: { key: string }) => field.key === 'token');
  assert.equal(detailToken.value, null);
  assert.equal(detailToken.hasValue, true);
  assert.equal(detail.fields.find((field: { key: string }) => field.key === 'endpoint').requiredNow, true);
  assert.ok(!JSON.stringify(detail).includes(secret));
  const secondReload = nextReload(t.host.runtime, 'fixture');
  assert.equal((await save({ size: null, tags: null })).status, 200);
  await secondReload;
  assert.deepEqual((await state()).settings, { fixed: 'Locked', ...configured, size: 2, tags: ['first'] });

  writeFileSync(join(source, 'src', 'version.mjs'), 'export const version = 2;');
  writeFileSync(join(source, 'plugin.yaml'), PLUGIN_FIXTURE.replace('1.2.0', '1.3.0'));
  const savedSettings = readFileSync(settings, 'utf8');
  const savedSecrets = readFileSync(secrets, 'utf8');
  assert.equal((await request('/fixture/update', { method: 'POST' })).status, 200);
  assert.equal((await state()).version, 2, 'the imported package module was also reloaded');
  assert.equal(inventory()[0].version, '1.3.0');
  assert.equal(inventory()[0].installedAt, first.installedAt);
  assert.equal(readFileSync(settings, 'utf8'), savedSettings);
  assert.equal(readFileSync(secrets, 'utf8'), savedSecrets);
  writeFileSync(entry, 'export default { name: "fixture" };');
  assert.equal((await request('/install', directoryInstall(source, true))).status, 400);
  assert.equal((await state()).version, 2, 'an unreadable replacement leaves the previous package running');
  assert.equal(readFileSync(settings, 'utf8'), savedSettings);
  writeFileSync(entry, PLUGIN_CODE);
  assert.equal((await request('/install', directoryInstall(source, true))).status, 200);
  assert.equal(readFileSync(secrets, 'utf8'), savedSecrets);

  assert.equal((await request('/tools', { method: 'DELETE' })).status, 400);
  assert.equal((await request('/fixture', { method: 'DELETE' })).status, 200);
  assert.equal((await request('/fixture/state')).status, 404);
  await assert.rejects(mcp(), /没有这个服务/);
  assert.deepEqual(inventory(), []);
  assert.equal(existsSync(installed), false);
  assert.equal(readFileSync(settings, 'utf8'), savedSettings, 'the default uninstall keeps the settings');
  assert.equal(readFileSync(secrets, 'utf8'), savedSecrets, 'and the secrets');
  assert.equal((await request('/install', directoryInstall(source))).status, 200);
  assert.equal((await state()).configured, true);
  assert.equal((await request('/fixture/switch', jsonInit('POST', { action: 'disable' }))).status, 200);
  assert.deepEqual(t.config.get('settings', 'plugins.disabled'), ['fixture']);
  assert.equal((await request('/fixture/switch', jsonInit('POST', { action: 'disable' }))).status, 200);
  assert.equal((await request('/fixture/switch', jsonInit('POST', { action: 'enable' }))).status, 200);
  assert.equal((await request('/fixture/reload', { method: 'POST' })).status, 200);
  assert.equal((await request('/fixture/switch', jsonInit('POST', { action: 'disable' }))).status, 200);
  assert.equal((await request('/fixture?purgeData=true', { method: 'DELETE' })).status, 200);
  assert.deepEqual(t.config.get('settings', 'plugins.disabled'), []);
  assert.deepEqual([existsSync(installed), existsSync(join(t.home, 'data', 'fixture')), existsSync(secrets)], [false, false, false]);
  assert.deepEqual(lifecycle.map(({ kind }) => kind), [
    'installed', 'configured', 'reloaded', 'configured', 'reloaded', 'updated', 'updated', 'uninstalled', 'installed',
    'disabled', 'enabled', 'reloaded', 'disabled', 'uninstalled',
  ]);
  assert.deepEqual(lifecycle[5], { kind: 'updated', version: '1.3.0', state: 'started', off: false });
  assert.deepEqual(lifecycle[9], { kind: 'disabled', version: '1.3.0', state: 'stopped', off: true });
  assert.deepEqual(lifecycle[10], { kind: 'enabled', version: '1.3.0', state: 'started', off: false });
  assert.deepEqual(lifecycle.at(-1), { kind: 'uninstalled', version: undefined, state: undefined, off: false });
  await t.close();
});


test('plugin.yaml validates a declared plugin topic', () => {
  const dir = testDirectory('topic-manifest-');
  writeFileSync(join(dir, 'index.mjs'), 'export default { name: "topicfix", start() {} };\n');
  writeFileSync(join(dir, 'plugin.yaml'), `pluginId: topicfix
topic:
  title: Fixture Hub
  summary: Owned by the fixture.
  pinned: true
  view: { main: fixture.board, panel: chat, args: { defaultScope: all } }
`);
  assert.deepEqual(readPluginPackage(dir).manifest?.topic, {
    title: 'Fixture Hub', summary: 'Owned by the fixture.', pinned: true,
    view: { main: 'fixture.board', panel: 'chat', args: { defaultScope: 'all' } },
  });
  for (const [yaml, pattern] of [
    ['pluginId: topicfix\ntopic: { title: x }\n', /topic\.summary/],
    ['pluginId: topicfix\ntopic: { title: "", summary: x }\n', /topic/],
    ['pluginId: topicfix\ntopic: { title: x, summary: y, view: { panel: chat } }\n', /topic\.view\.main/],
  ] as const) {
    writeFileSync(join(dir, 'plugin.yaml'), yaml);
    assert.throws(() => readPluginPackage(dir), pattern);
  }
});

test('a plugin topic is created once, survives edits, follows trash rules, and is not editable as a topic field', async () => {
  const source = testDirectory('topic-plugin-source-');
  mkdirSync(join(source, 'src'));
  writeFileSync(join(source, 'plugin.yaml'), `pluginId: topicfix
topic:
  title: Fixture Hub
  summary: Owned by the fixture.
  pinned: true
  view:
    main: fixture.board
    panel: chat
    args: { defaultScope: all }
runtime: { entrypoint: index.mjs }
`);
  writeFileSync(join(source, 'index.mjs'), `export default (_home, ext) => ({
  name: 'topicfix', start(ctx) {
    ctx.effect(ctx.get('entry').route('GET', '/api/plugins/topicfix/topic', () => ext.topic()));
  }
});
`);
  const t = await testHost();
  const install = () => fetch(`${t.host.url}/api/plugins/install`, directoryInstall(source));
  assert.equal((await install()).status, 200);
  assert.equal(t.topics.all().some((topic) => topic.plugin === 'topicfix'), false, 'installing alone does not create the topic');
  assert.equal('bindPlugin' in t.topics, false, 'the public topics service has no ownership write entry');
  assert.equal('bind' in t.topics, false);

  const read = async () => {
    const response = await fetch(`${t.host.url}/api/plugins/topicfix/topic`);
    const text = await response.text();
    assert.equal(response.status, 200, text);
    return JSON.parse(text);
  };
  const first = await read();
  const system = t.topics.all().find((topic) => topic.system === true && topic.deletedAt === null);
  assert.ok(system, 'the host creates the system parent topic on demand');
  assert.equal(system.title, '系统');
  assert.equal(system.parentId, null);
  assert.equal(system.plugin, undefined);
  assert.equal(first.title, 'Fixture Hub');
  assert.equal(first.plugin, 'topicfix');
  assert.equal(first.parentId, system.id);
  assert.equal('pinned' in first, false, 'legacy manifest topic.pinned is tolerated on load and ignored at runtime');
  assert.deepEqual(first.view, { main: 'fixture.board', panel: 'chat', args: { defaultScope: 'all' } });
  assert.equal(t.topics.summary(first.id), 'Owned by the fixture.');
  assert.equal(JSON.parse(readFileSync(join(t.home, 'topics', first.id, 'topic.json'), 'utf8')).plugin, 'topicfix');
  const about = await fetch(`${t.host.url}/api/topics/${first.id}/about`).then((response) => response.json());
  assert.equal(about.topic.plugin, 'topicfix', 'topic_about exposes the read-only maintainer field');
  const create = await fetch(`${t.host.url}/api/topics`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title: 'not owned', plugin: 'topicfix' }),
  });
  assert.equal(create.status, 400, 'topic_create does not expose the host-only plugin field');

  const parent = t.topics.create({ title: 'parent' });
  t.topics.update(first.id, { title: 'Renamed fixture', parentId: parent.id });
  assert.equal((await read()).id, first.id, 'an already bound topic is returned as-is');
  assert.equal((await read()).title, 'Renamed fixture', 'rename and move do not change the binding');

  t.topics.archive(first.id);
  const archived = await read();
  assert.equal(archived.id, first.id);
  assert.notEqual(archived.archivedAt, null, 'an archived bound topic is returned as-is');
  t.topics.unarchive(first.id);

  const patch = await fetch(`${t.host.url}/api/topics/${first.id}`, {
    method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ plugin: 'other' }),
  });
  assert.equal(patch.status, 400, 'topic_update does not expose the host-only plugin field');
  assert.equal(t.topics.get(first.id)!.plugin, 'topicfix');

  t.topics.remove(first.id);
  const recreated = await read();
  assert.notEqual(recreated.id, first.id);
  assert.equal(t.topics.get(first.id)!.plugin, undefined, 'the trashed binding is cleared');
  assert.equal(t.topics.get(recreated.id)!.plugin, 'topicfix');

  const plainDir = testDirectory('plain-topic-');
  writeFileSync(join(plainDir, 'plugin.yaml'), 'pluginId: plaintopic\nruntime: { entrypoint: index.mjs }\n');
  writeFileSync(join(plainDir, 'index.mjs'), 'export default (_h, ext) => ({ name: "plaintopic", start() { ext.topic(); } });\n');
  const plainInstall = await fetch(`${t.host.url}/api/plugins/install`, directoryInstall(plainDir)).then((r) => r.json());
  assert.equal(plainInstall.state, 'failed');
  assert.match(plainInstall.error, /没有.*声明 topic/);

  const ownership = topicOwnership(t.topics);
  assert.equal(typeof ownership.bind, 'function');
  assert.throws(() => topicOwnership({} as never), /归属入口/);

  const current = t.topics.get(recreated.id)!;
  assert.equal((await fetch(`${t.host.url}/api/plugins/topicfix?purgeData=true`, { method: 'DELETE' })).status, 200);
  assert.notEqual(t.topics.get(current.id)!.archivedAt, null, 'uninstall archives the bound topic even with purgeData');
  assert.equal(t.topics.get(current.id)!.plugin, 'topicfix', 'the binding is retained through uninstall');
  assert.equal((await install()).status, 200);
  assert.equal(t.topics.get(current.id)!.archivedAt, null, 'reinstall unarchives the same bound topic');
  assert.equal(t.topics.get(current.id)!.plugin, 'topicfix');
  await t.close();
});

test('the public topics service ignores ownership fields passed by an external plugin', async () => {
  const source = testDirectory('ownership-probe-');
  writeFileSync(join(source, 'plugin.yaml'), `pluginId: ownershipprobe
runtime: { entrypoint: index.mjs }
`);
  writeFileSync(join(source, 'index.mjs'), `export default () => ({
  name: 'ownershipprobe', start(ctx) {
    const topics = ctx.get('topics');
    const topic = topics.create({ title: 'public service probe', plugin: 'ownershipprobe', system: true });
    topics.update(topic.id, { plugin: 'ownershipprobe', system: true });
  }
});
`);
  const t = await testHost();
  assert.equal((await fetch(`${t.host.url}/api/plugins/install`, directoryInstall(source))).status, 200);
  const topic = t.topics.all().find((one) => one.title === 'public service probe');
  assert.ok(topic);
  assert.equal(topic.plugin, undefined, 'an extra create field does not become ownership');
  assert.equal(topic.system, undefined, 'an extra create field does not become system container ownership');
  const stored = JSON.parse(readFileSync(join(t.home, 'topics', topic.id, 'topic.json'), 'utf8'));
  assert.equal('plugin' in stored, false, 'topic.json does not gain a plugin field from create or update');
  assert.equal('system' in stored, false, 'topic.json does not gain a system field from create or update');
  await t.close();
});

test('topic objects expose plugin ownership as read-only through the public service', async () => {
  const source = testDirectory('ownership-readonly-');
  writeFileSync(join(source, 'plugin.yaml'), `pluginId: ownerreturn
topic: { title: Readonly Hub, summary: Owned by the fixture. }
runtime: { entrypoint: index.mjs }
`);
  writeFileSync(join(source, 'index.mjs'), `export default (_home, ext) => ({
  name: 'ownerreturn', start(ctx) {
    const topics = ctx.get('topics');
    const boundId = ext.topic().id;
    const plainId = topics.create({ title: 'unowned readonly probe' }).id;
    const outcome = { boundId, plainId };
    for (const [key, id] of [['bound', boundId], ['plain', plainId]]) {
      try {
        topics.get(id).plugin = 'fixture-return';
        outcome[key] = 'assigned';
      } catch (error) {
        outcome[key] = error instanceof TypeError ? 'TypeError' : String(error);
      }
    }
    topics.update(boundId, { title: 'Readonly renamed' });
    topics.update(plainId, { title: 'Unowned renamed' });
    ctx.effect(ctx.get('entry').route('GET', '/api/plugins/ownerreturn/probe', () => outcome));
  }
});
`);
  const t = await testHost();
  assert.equal((await fetch(`${t.host.url}/api/plugins/install`, directoryInstall(source))).status, 200);
  const probe = await fetch(`${t.host.url}/api/plugins/ownerreturn/probe`).then((response) => response.json());
  assert.equal(probe.bound, 'TypeError');
  assert.equal(probe.plain, 'TypeError');
  assert.equal(t.topics.get(probe.boundId)!.plugin, 'ownerreturn');
  assert.equal(t.topics.get(probe.plainId)!.plugin, undefined);
  const ownedDisk = JSON.parse(readFileSync(join(t.home, 'topics', probe.boundId, 'topic.json'), 'utf8'));
  const plainDisk = JSON.parse(readFileSync(join(t.home, 'topics', probe.plainId, 'topic.json'), 'utf8'));
  assert.equal(ownedDisk.title, 'Readonly renamed');
  assert.equal(ownedDisk.plugin, 'ownerreturn');
  assert.equal(plainDisk.title, 'Unowned renamed');
  assert.equal('plugin' in plainDisk, false);

  await t.close(true);
  const reopened = await testHost(t.home);
  assert.equal(reopened.topics.get(probe.boundId)!.plugin, 'ownerreturn', 'the binding survives a restart without becoming a writable field');
  assert.equal(reopened.topics.get(probe.plainId)!.plugin, undefined);
  assert.throws(() => Object.defineProperty(reopened.topics.get(probe.boundId)!, 'plugin', { value: 'fixture-return' }), TypeError);
  reopened.topics.update(probe.boundId, { title: 'Readonly after restart' });
  assert.equal(JSON.parse(readFileSync(join(t.home, 'topics', probe.boundId, 'topic.json'), 'utf8')).plugin, 'ownerreturn');
  await reopened.close();
});

async function withBlockedTopicCreation(home: string, run: () => Promise<void>) {
  const root = join(home, 'topics');
  const saved = join(home, 'saved-topics');
  await renamePath(root, saved);
  try {
    writeFileSync(root, '', { flag: 'wx' });
    await run();
  } finally {
    await removePath(root, { force: true });
    await renamePath(saved, root);
  }
}

test('a failed replacement keeps the trashed binding, and the next success clears it', async () => {
  const source = testDirectory('trash-retry-source-');
  writeFileSync(join(source, 'plugin.yaml'), `pluginId: trashretry
topic: { title: Retry Hub, summary: Owned by the fixture. }
runtime: { entrypoint: index.mjs }
`);
  writeFileSync(join(source, 'index.mjs'), `export default (_home, ext) => ({
  name: 'trashretry', start(ctx) {
    ctx.effect(ctx.get('entry').route('GET', '/api/plugins/trashretry/topic', () => ext.topic()));
  }
});
`);
  const t = await testHost();
  assert.equal((await fetch(`${t.host.url}/api/plugins/install`, directoryInstall(source))).status, 200);
  const read = async () => {
    const response = await fetch(`${t.host.url}/api/plugins/trashretry/topic`);
    return { status: response.status, body: await response.text() };
  };
  const first = JSON.parse((await read()).body);
  t.topics.remove(first.id);
  await withBlockedTopicCreation(t.home, async () => {
    const failed = await read();
    assert.notEqual(failed.status, 200, 'the replacement topic cannot be created while the topics directory is unavailable');
    assert.equal(t.topics.get(first.id)!.plugin, 'trashretry', 'a failed creation leaves the old trashed binding in place');
  });
  const retry = await read();
  assert.equal(retry.status, 200, retry.body);
  const replacement = JSON.parse(retry.body);
  assert.notEqual(replacement.id, first.id);
  assert.equal(t.topics.get(first.id)!.plugin, undefined, 'the successful replacement clears the old trashed binding');
  assert.equal(t.topics.get(replacement.id)!.plugin, 'trashretry');
  await t.close();
});

test('plugin topics group under the host-maintained system topic, respect user edits, recreate from trash, and fall back to root when archived or at maxDepth', async () => {
  const makePlugin = (id: string, title: string, pinned = false) => {
    const source = testDirectory(`${id}-source-`);
    writeFileSync(join(source, 'plugin.yaml'), `pluginId: ${id}
topic:
  title: ${title}
  summary: Owned by ${id}.
  pinned: ${pinned}
runtime: { entrypoint: index.mjs }
`);
    writeFileSync(join(source, 'index.mjs'), `export default (_home, ext) => ({
  name: '${id}', start(ctx) {
    ctx.effect(ctx.get('entry').route('GET', '/api/plugins/${id}/topic', () => ext.topic()));
  }
});
`);
    return source;
  };

  const t = await testHost();
  const readTopic = async (id: string) => {
    const response = await fetch(`${t.host.url}/api/plugins/${id}/topic`);
    const text = await response.text();
    assert.equal(response.status, 200, text);
    return JSON.parse(text) as { id: string; parentId: string | null; title: string; plugin?: string; pinned: boolean; archivedAt: number | null };
  };

  // Built-in plugins that call ext.topic() at startup share one host-maintained system parent topic.
  const system = t.topics.all().find((topic) => topic.system === true && topic.deletedAt === null)!;
  assert.ok(system);
  assert.equal(system.title, '系统');
  assert.equal(system.parentId, null);
  assert.equal(system.plugin, undefined);
  assert.equal(JSON.parse(readFileSync(join(t.home, 'topics', system.id, 'topic.json'), 'utf8')).system, true);
  assert.equal(t.topics.all().filter((topic) => topic.system === true).length, 1);
  assert.equal(t.topics.all().find((topic) => topic.plugin === 'signals')?.parentId, system.id);
  assert.equal(t.topics.all().find((topic) => topic.plugin === 'model-profiles')?.parentId, system.id);

  // The system marker is host-only: rejected by HTTP create/update and read-only on topic objects.
  const createSystem = await fetch(`${t.host.url}/api/topics`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title: 'spoof', system: true }),
  });
  assert.equal(createSystem.status, 400, 'topic_create does not expose the host-only system field');
  const patchSystem = await fetch(`${t.host.url}/api/topics/${system.id}`, {
    method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ system: false }),
  });
  assert.equal(patchSystem.status, 400, 'topic_update does not expose the host-only system field');
  assert.throws(() => { (t.topics.get(system.id) as unknown as { system: boolean }).system = false; }, TypeError);
  assert.equal(t.topics.get(system.id)!.system, true);

  // Renaming and moving the system topic keeps its system marker; newly created plugin topics land under it.
  const container = t.topics.create({ title: 'Workspace' });
  t.topics.update(system.id, { title: 'System', parentId: container.id });
  await installFixture(t, makePlugin('alpha', 'Alpha Hub', true));
  const alpha = await readTopic('alpha');
  assert.equal(alpha.parentId, system.id);
  assert.equal('pinned' in alpha, false);

  // Moving a plugin topic out to root is preserved across subsequent ext.topic() calls.
  t.topics.update(alpha.id, { parentId: null });
  assert.equal((await readTopic('alpha')).parentId, null);

  // Archiving the system topic causes newly created plugin topics to fall back to root and write a host log line.
  t.topics.archive(system.id, 'owner');
  await installFixture(t, makePlugin('beta', 'Beta Hub'));
  const beta = await readTopic('beta');
  assert.equal(beta.parentId, null, 'an archived system topic falls back to top-level creation');
  const archivedLog = readFileSync(join(t.home, 'logs', 'host.log'), 'utf8');
  assert.match(archivedLog, new RegExp(`系统主题 ${system.id} 已归档，插件 beta 的主题改建在顶层`));
  t.topics.unarchive(system.id, 'owner');

  // When the system topic sits at topics.maxDepth, newly created plugin topics fall back to root and log it.
  // System is currently at depth 2 (Workspace -> System). Lowering maxDepth to 2 leaves no room for children.
  t.config.set('settings', 'topics.maxDepth', 2);
  await installFixture(t, makePlugin('gamma', 'Gamma Hub'));
  const gamma = await readTopic('gamma');
  assert.equal(gamma.parentId, null, 'a system topic at maxDepth falls back to top-level creation');
  const depthLog = readFileSync(join(t.home, 'logs', 'host.log'), 'utf8');
  assert.match(depthLog, new RegExp(`系统主题 ${system.id} 位于第 2 层，已达最大层级 2，插件 gamma 的主题改建在顶层`));
  t.config.set('settings', 'topics.maxDepth', 5);

  // Trashing the system topic: calling ext.topic() on an already-bound live topic elsewhere does NOT recreate it.
  t.topics.remove(system.id, 'owner');
  assert.equal((await readTopic('alpha')).id, alpha.id);
  assert.equal(t.topics.all().some((topic) => topic.system === true && topic.deletedAt === null), false);

  // If recreating the system topic fails, the trashed marker is kept until recreation succeeds.
  await installFixture(t, makePlugin('delta', 'Delta Hub'));
  await withBlockedTopicCreation(t.home, async () => {
    const failed = await fetch(`${t.host.url}/api/plugins/delta/topic`);
    assert.notEqual(failed.status, 200);
    assert.equal(t.topics.get(system.id)!.system, true, 'a failed system recreation preserves the trashed marker');
  });
  const delta = await readTopic('delta');
  const recreatedSystem = t.topics.all().find((topic) => topic.system === true && topic.deletedAt === null)!;
  assert.ok(recreatedSystem);
  assert.notEqual(recreatedSystem.id, system.id);
  assert.equal(recreatedSystem.title, '系统');
  assert.equal(recreatedSystem.parentId, null);
  assert.equal(t.topics.get(system.id)!.system, undefined, 'the trashed system topic loses its marker once replaced');
  assert.equal(delta.parentId, recreatedSystem.id);

  // The system marker survives a restart and stays read-only on reload.
  await t.close(true);
  const reopened = await testHost(t.home);
  assert.equal(reopened.topics.get(recreatedSystem.id)!.system, true);
  assert.throws(() => Object.defineProperty(reopened.topics.get(recreatedSystem.id)!, 'system', { value: false }), TypeError);
  await reopened.close();
});

test('signals creates a fresh declared topic instead of adopting a legacy file, which stays in place', async () => {
  const t = await testHost();
  const original = t.topics.all().find((topic) => topic.plugin === 'signals');
  assert.ok(original, 'signals declares and binds its topic at startup');
  topicOwnership(t.topics).bind(original.id, null);
  const legacy = t.topics.create({ title: 'Legacy signals' });
  mkdirSync(join(t.home, 'data', 'signals'), { recursive: true });
  const legacyFile = join(t.home, 'data', 'signals', 'topic.json');
  writeFileSync(legacyFile, JSON.stringify({ id: legacy.id }));
  const response = await fetch(`${t.host.url}/api/plugins/signals/reload`, { method: 'POST' });
  assert.equal(response.status, 200, await response.text());
  assert.equal(t.topics.get(legacy.id)!.plugin, undefined, 'the legacy topic is not adopted');
  assert.equal(existsSync(legacyFile), true, 'the legacy pointer file is left for the offline cutover');
  const rebound = t.topics.all().find((topic) => topic.plugin === 'signals' && topic.deletedAt === null);
  assert.ok(rebound);
  assert.notEqual(rebound.id, legacy.id);
  assert.notEqual(rebound.id, original.id);
  await t.close();
});

const topicFixtureSource = (version: string) => {
  const source = testDirectory(`topicfix-v${version}-`);
  writeFileSync(join(source, 'plugin.yaml'), `pluginId: topicfix
version: ${version}
topic:
  title: Fixture Hub
  summary: Owned by the fixture.
runtime: { entrypoint: index.mjs }
`);
  writeFileSync(join(source, 'index.mjs'), `export default (_home, ext) => ({
  name: 'topicfix', version: '${version}', start(ctx) { ext.topic(); }
});
`);
  return source;
};

const installFixture = async (t: Awaited<ReturnType<typeof testHost>>, source: string, replace = false) => {
  const response = await fetch(`${t.host.url}/api/plugins/install`, directoryInstall(source, replace));
  assert.equal(response.status, 200, await response.text());
};

test('an overwrite update never touches topics: an owner-archived bound topic stays archived', async () => {
  const t = await testHost();
  await installFixture(t, topicFixtureSource('0.1.0'));
  const bound = t.topics.all().find((topic) => topic.plugin === 'topicfix' && topic.deletedAt === null)!;
  assert.ok(bound);
  t.topics.archive(bound.id, 'owner');
  await installFixture(t, topicFixtureSource('0.2.0'), true);
  const after = t.topics.get(bound.id)!;
  assert.notEqual(after.archivedAt, null, 'the owner archive is not lifted by an overwrite update');
  assert.equal(t.topics.all().filter((topic) => topic.plugin === 'topicfix' && topic.deletedAt === null).length, 1);
  const detail = await fetch(`${t.host.url}/api/plugins/topicfix`).then((response) => response.json());
  assert.equal(detail.version, '0.2.0');
  await t.close();
});

test('an overwrite update below an archived parent keeps versions, files and the bound topic consistent', async () => {
  const t = await testHost();
  const v1 = topicFixtureSource('0.1.0');
  await installFixture(t, v1);
  const bound = t.topics.all().find((topic) => topic.plugin === 'topicfix' && topic.deletedAt === null)!;
  const parent = t.topics.create({ title: 'Archived parent' });
  t.topics.update(bound.id, { parentId: parent.id });
  t.topics.archive(parent.id, 'owner');
  assert.notEqual(t.topics.get(bound.id)!.archivedAt, null);

  const v2 = topicFixtureSource('0.2.0');
  await installFixture(t, v2, true);
  assert.equal(t.topics.all().filter((topic) => topic.plugin === 'topicfix' && topic.deletedAt === null).length, 1, 'no second bound topic is created');
  const topic = t.topics.get(bound.id)!;
  assert.notEqual(topic.archivedAt, null);
  const detail = await fetch(`${t.host.url}/api/plugins/topicfix`).then((response) => response.json());
  assert.equal(detail.version, '0.2.0', 'the in-memory registration reports the new version');
  assert.equal(detail.state, 'started');
  const index = JSON.parse(readFileSync(join(t.home, 'plugins.json'), 'utf8'));
  assert.equal(index.installed.find((row: { id: string }) => row.id === 'topicfix').version, '0.2.0', 'plugins.json persists the new version');
  assert.match(readFileSync(join(t.home, 'plugins', 'topicfix', 'index.mjs'), 'utf8'), /version: '0\.2\.0'/, 'the installed files are the new package');
  await t.close();
});

test('reinstall unarchives the topic that its own uninstall archived, keeping the id', async () => {
  const t = await testHost();
  const source = topicFixtureSource('0.1.0');
  await installFixture(t, source);
  const bound = t.topics.all().find((topic) => topic.plugin === 'topicfix' && topic.deletedAt === null)!;
  assert.equal((await fetch(`${t.host.url}/api/plugins/topicfix`, { method: 'DELETE' })).status, 200);
  assert.notEqual(t.topics.get(bound.id)!.archivedAt, null);
  assert.equal(topicOwnership(t.topics).archivedBy(bound.id), 'plugin:topicfix');
  await installFixture(t, source);
  assert.equal(t.topics.get(bound.id)!.archivedAt, null, 'the uninstall archive is lifted symmetrically');
  assert.equal(t.topics.get(bound.id)!.plugin, 'topicfix');
  await t.close();
});

test('reinstall keeps the topic archived when the new plugin start fails', async () => {
  const t = await testHost();
  await installFixture(t, topicFixtureSource('0.1.0'));
  const bound = t.topics.all().find((topic) => topic.plugin === 'topicfix' && topic.deletedAt === null)!;
  assert.equal((await fetch(`${t.host.url}/api/plugins/topicfix`, { method: 'DELETE' })).status, 200);
  assert.equal(topicOwnership(t.topics).archivedBy(bound.id), 'plugin:topicfix');

  const failing = testDirectory('topicfix-start-fails-');
  writeFileSync(join(failing, 'plugin.yaml'), `pluginId: topicfix
version: 0.2.0
topic:
  title: Fixture Hub
  summary: Owned by the fixture.
runtime: { entrypoint: index.mjs }
`);
  writeFileSync(join(failing, 'index.mjs'), `export default () => ({
  name: 'topicfix', version: '0.2.0', start() { throw new Error('fixture start failed'); }
});
`);
  const response = await fetch(`${t.host.url}/api/plugins/install`, directoryInstall(failing));
  assert.equal(response.status, 200, await response.text());
  assert.equal(t.host.runtime.list().find((plugin) => plugin.name === 'topicfix')?.state, 'failed');
  assert.notEqual(t.topics.get(bound.id)!.archivedAt, null, 'a failed start does not restore the archived topic');
  assert.equal(topicOwnership(t.topics).archivedBy(bound.id), 'plugin:topicfix');
  assert.equal(t.topics.get(bound.id)!.plugin, 'topicfix');
  await t.close();
});

test('reinstall commits the package even when topic recovery cannot inspect archive history', async () => {
  const t = await testHost();
  await installFixture(t, topicFixtureSource('0.1.0'));
  const bound = t.topics.all().find((topic) => topic.plugin === 'topicfix' && topic.deletedAt === null)!;
  assert.equal((await fetch(`${t.host.url}/api/plugins/topicfix`, { method: 'DELETE' })).status, 200);
  assert.notEqual(t.topics.get(bound.id)!.archivedAt, null);
  appendFileSync(join(t.home, 'topics', 'tree-log.jsonl'), '{truncated\n');

  const response = await fetch(`${t.host.url}/api/plugins/install`, directoryInstall(topicFixtureSource('0.2.0')));
  assert.equal(response.status, 200, await response.text());
  const detail = await fetch(`${t.host.url}/api/plugins/topicfix`).then((one) => one.json());
  assert.equal(detail.version, '0.2.0');
  assert.equal(detail.state, 'started');
  const index = JSON.parse(readFileSync(join(t.home, 'plugins.json'), 'utf8'));
  assert.equal(index.installed.find((row: { id: string }) => row.id === 'topicfix').version, '0.2.0');
  assert.match(readFileSync(join(t.home, 'plugins', 'topicfix', 'index.mjs'), 'utf8'), /version: '0\.2\.0'/);
  assert.notEqual(t.topics.get(bound.id)!.archivedAt, null, 'the unreadable archive history only stops topic recovery');
  assert.equal(t.topics.get(bound.id)!.plugin, 'topicfix');
  await t.close();
});

test('reinstall does not unarchive a topic the owner archived before uninstalling', async () => {
  const t = await testHost();
  const source = topicFixtureSource('0.1.0');
  await installFixture(t, source);
  const bound = t.topics.all().find((topic) => topic.plugin === 'topicfix' && topic.deletedAt === null)!;
  t.topics.archive(bound.id, 'owner');
  assert.equal((await fetch(`${t.host.url}/api/plugins/topicfix`, { method: 'DELETE' })).status, 200);
  assert.equal(topicOwnership(t.topics).archivedBy(bound.id), 'owner', 'the uninstall does not archive an already archived topic');
  await installFixture(t, source);
  assert.notEqual(t.topics.get(bound.id)!.archivedAt, null, 'an owner archive survives reinstall');
  assert.equal(t.topics.get(bound.id)!.plugin, 'topicfix');
  await t.close();
});

test('a failed reinstall re-archives the topic it had unarchived, symmetric with the rollback', async () => {
  const t = await testHost();
  const source = topicFixtureSource('0.1.0');
  await installFixture(t, source);
  const bound = t.topics.all().find((topic) => topic.plugin === 'topicfix' && topic.deletedAt === null)!;
  assert.equal((await fetch(`${t.host.url}/api/plugins/topicfix`, { method: 'DELETE' })).status, 200);
  assert.equal(topicOwnership(t.topics).archivedBy(bound.id), 'plugin:topicfix');

  const broken = testDirectory('topicfix-broken-');
  writeFileSync(join(broken, 'plugin.yaml'), `pluginId: topicfix
version: 0.2.0
topic:
  title: Fixture Hub
  summary: Owned by the fixture.
runtime: { entrypoint: index.mjs }
`);
  writeFileSync(join(broken, 'index.mjs'), `export default () => { throw new Error('broken on purpose'); };
`);
  const response = await fetch(`${t.host.url}/api/plugins/install`, directoryInstall(broken));
  assert.notEqual(response.status, 200, 'the reinstall of a broken package fails');
  const topic = t.topics.get(bound.id)!;
  assert.notEqual(topic.archivedAt, null, 'the topic is archived again after the rollback');
  assert.equal(topicOwnership(t.topics).archivedBy(bound.id), 'plugin:topicfix', 'the re-archive is signed by the plugin');
  assert.equal(topic.plugin, 'topicfix');
  const index = JSON.parse(readFileSync(join(t.home, 'plugins.json'), 'utf8'));
  assert.equal(index.installed.some((row: { id: string }) => row.id === 'topicfix'), false, 'plugins.json has no record of the failed install');
  await t.close();
});

test('reinstall below an archived parent logs the unarchive failure and still finishes the install', async () => {
  const t = await testHost();
  const v1 = topicFixtureSource('0.1.0');
  await installFixture(t, v1);
  const bound = t.topics.all().find((topic) => topic.plugin === 'topicfix' && topic.deletedAt === null)!;
  const parent = t.topics.create({ title: 'Archived parent' });
  t.topics.update(bound.id, { parentId: parent.id });
  assert.equal((await fetch(`${t.host.url}/api/plugins/topicfix`, { method: 'DELETE' })).status, 200);
  assert.equal(topicOwnership(t.topics).archivedBy(bound.id), 'plugin:topicfix');
  t.topics.archive(parent.id, 'owner');

  const v2 = topicFixtureSource('0.2.0');
  await installFixture(t, v2);
  const topic = t.topics.get(bound.id)!;
  assert.notEqual(topic.archivedAt, null, 'the topic stays archived when unarchiving is impossible');
  assert.equal(topic.plugin, 'topicfix');
  assert.equal(t.topics.all().filter((one) => one.plugin === 'topicfix' && one.deletedAt === null).length, 1, 'no second bound topic is created');
  const detail = await fetch(`${t.host.url}/api/plugins/topicfix`).then((response) => response.json());
  assert.equal(detail.version, '0.2.0');
  assert.equal(detail.state, 'started');
  const index = JSON.parse(readFileSync(join(t.home, 'plugins.json'), 'utf8'));
  assert.equal(index.installed.find((row: { id: string }) => row.id === 'topicfix').version, '0.2.0');
  assert.match(readFileSync(join(t.home, 'plugins', 'topicfix', 'index.mjs'), 'utf8'), /version: '0\.2\.0'/);
  await t.close();
});

test('an offline archive on this machine installs by path and keeps working after the file is gone', async () => {
  const t = await testHost();
  const dir = testDirectory('hostlet-archive-');
  const file = join(dir, 'bypath.tar.gz');
  writeFileSync(file, tarArchive([['package/index.mjs', 'export default { name: "bypath", start() {} };']]));
  const install = (source: { kind: string; path: string }, replace?: boolean) =>
    fetch(`${t.host.url}/api/plugins/install`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ source, ...(replace ? { replace } : {}) }) });
  assert.equal((await install({ kind: 'local-archive', path: 'bypath.tgz' })).status, 400);
  assert.equal((await install({ kind: 'local-archive', path: join(dir, 'missing.tgz') })).status, 400);
  const done = await install({ kind: 'local-archive', path: file });
  assert.equal(done.status, 200, JSON.stringify(await done.clone().json()));
  assert.deepEqual((await done.json()).source, { kind: 'local-archive', filename: 'bypath.tar.gz' });
  assert.equal((await install({ kind: 'local-archive', path: file })).status, 409);
  // A valid package that grew past the limit after it was picked is refused, and its plugin is not registered.
  const big = join(dir, 'grown.tgz');
  writeFileSync(big, tarArchive([['package/index.mjs', 'export default { name: "grown", start() {} };']]));
  appendFileSync(big, Buffer.alloc(PLUGIN_ARCHIVE_LIMIT));
  assert.equal((await install({ kind: 'local-archive', path: big })).status, 413);
  // A picked path that became a directory is a bad source, not a server error.
  const swapped = join(dir, 'swapped.tgz');
  mkdirSync(swapped);
  assert.equal((await install({ kind: 'local-archive', path: swapped })).status, 400);
  const listed = await fetch(`${t.host.url}/api/plugins`).then((response) => response.json()) as { name: string }[];
  assert.equal(listed.some((plugin) => plugin.name === 'grown'), false);
  assert.equal(existsSync(join(t.home, 'plugins', 'grown')), false);
  await removePath(dir, { recursive: true, force: true });
  const reload = await fetch(`${t.host.url}/api/plugins/bypath/reload`, { method: 'POST' });
  assert.equal(reload.status, 200, JSON.stringify(await reload.clone().json()));
  assert.equal((await fetch(`${t.host.url}/api/plugins/bypath/update`, { method: 'POST' })).status, 400);
  await t.close();
});

test('offline archives strip the package prefix and reject out-of-directory paths and links before installing', async () => {
  const t = await testHost();
  const { url } = t.host;
  const path = '/api/plugins/install/archive?filename=offline.tgz';
  const headers = { 'content-type': 'application/octet-stream' };
  const send = (entries: Parameters<typeof tarArchive>[0], suffix = '') =>
    fetch(url + path + suffix, { method: 'POST', headers, body: tarArchive(entries) });
  const prefix: Parameters<typeof tarArchive>[0] = [['package/index.mjs', 'export default { name: "offline", start() {} };']];
  assert.equal((await plainFetch(url + path, { method: 'POST', headers, body: tarArchive(prefix) })).status, 403);
  for (const entry of [['package/../out', 'no'], ['/outside', 'no'], ['package/link', '', '2']] as const) {
    assert.equal((await send([...prefix, [...entry]])).status, 400);
  }
  assert.equal(existsSync(join(t.home, 'plugins', 'offline')), false);
  const install = await send(prefix);
  assert.equal(install.status, 200, JSON.stringify(await install.clone().json()));
  assert.deepEqual((await install.json()).source, { kind: 'local-archive', filename: 'offline.tgz' });
  assert.equal(existsSync(join(t.home, 'plugins', 'offline', 'index.mjs')), true);
  assert.equal((await send(prefix)).status, 409);
  assert.equal((await send(prefix, '&replace=1')).status, 200);
  assert.equal((await fetch(url + '/api/plugins/offline/update', { method: 'POST' })).status, 400);
  assert.equal((await send([['package/plugin.yaml', 'pluginId: offline\nruntime: { entrypoint: ../index.mjs }'], ...prefix], '&replace=1')).status, 400);
  // PAX extended headers (e.g. macOS bsdtar metadata / long paths) and AppleDouble files are accepted safely; PAX path traversal is rejected.
  const paxLine = (record: string) => {
    const body = `${record}\n`;
    const len = Buffer.byteLength(body) + String(Buffer.byteLength(body) + 4).length + 1;
    return `${len} ${body}`;
  };
  assert.equal((await send([
    ['PaxHeader/ignored', paxLine('mtime=1700000000.123456') + paxLine('path=package/index.mjs'), 'x'],
    ['package/truncated', 'export default { name: "offline", start() {} };'],
    ['._package', 'appledouble'],
  ], '&replace=1')).status, 200);
  assert.equal((await send([
    ['PaxHeader/evil', paxLine('path=package/../evil.mjs'), 'x'],
    ['package/ok.mjs', 'no'],
    ...prefix,
  ], '&replace=1')).status, 400);
  assert.equal((await fetch(url + '/api/plugins/offline')).status, 200);
  await t.close();
});

test('an API key is a protocol, an endpoint and the key, kept once; a member names it, its adapter is handed it and lists the models it can use', async () => {
  const t = await testHost();
  const { readFileSync } = await import('node:fs');
  const { createServer } = await import('node:http');
  // Stands for a vendor: answers the models question of the OpenAI protocol, for the right key only.
  const vendor = createServer((req, res) => {
    const ok = req.url === '/v1/models' && req.headers.authorization === 'Bearer sk-secret';
    res.writeHead(ok ? 200 : 401, { 'content-type': 'application/json' });
    res.end(JSON.stringify(ok ? { data: [{ id: 'model-b', context_length: 262144 }, { id: 'model-a' }] } : { error: 'bad key' }));
  });
  vendor.unref();
  await new Promise<void>((resolve) => vendor.listen(0, '127.0.0.1', resolve));
  const endpoint = `http://127.0.0.1:${(vendor.address() as { port: number }).port}/v1`;
  const json = (method: string, path: string, body?: unknown) => fetch(`${t.host.url}${path}`, { method, headers: { 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });

  assert.equal((await json('POST', '/api/keys', { name: 'x', protocol: 'smoke', apiKey: 'k' })).status, 400, 'a protocol is one of the few the host knows');
  const made = (await (await json('POST', '/api/keys', { name: '自建网关', protocol: 'openai', endpoint, apiKey: 'sk-secret' })).json()) as { id: string };
  const listed = await (await fetch(`${t.host.url}/api/keys`)).text();
  assert.match(listed, /自建网关[\s\S]*openai/);
  assert.doesNotMatch(listed, /sk-secret/, 'the key itself is not sent back');
  assert.match(readFileSync(join(t.home, 'secrets', 'keys.json'), 'utf8'), /sk-secret/);
  assertPrivateFile(join(t.home, 'secrets', 'keys.json'));

  const adapters = (await (await fetch(`${t.host.url}/api/adapters`)).json()) as { name: string; icon?: string; capabilities: { append: boolean; keys: string[] } }[];
  assert.equal(adapters.find((a) => a.name === 'claude')?.icon, '/clients/claude.svg', 'an adapter product mark is part of the adapter listing');
  assert.equal(adapters.find((a) => a.name === 'echo')?.icon, undefined);
  const can = (name: string) => adapters.find((a) => a.name === name)!.capabilities;
  assert.ok(can('echo').keys.includes('openai'), 'an adapter says which protocols its client can run with');
  assert.deepEqual([can('echo').append, can('plain').append, can('plain').keys], [true, false, []], 'and whether a running turn takes more input: capabilities are the adapter\'s to declare');
  assert.deepEqual(can('codex').keys, ['openai-responses'], 'OpenAI\'s chat and responses APIs are two protocols: a client may take only one');
  assert.deepEqual(((await (await fetch(`${t.host.url}/api/keys/${made.id}/models`)).json()) as { models: unknown[] }).models, [{ id: 'model-a' }, { id: 'model-b', contextWindow: 262144 }], 'one question for the models of a key: what its endpoint lists, with what it tells about each');
  const options = (await (await fetch(`${t.host.url}/api/adapters/echo/options?key=${made.id}`)).json()) as { key: string; kind: string; suggestions?: { value: string; label: string; fill?: Record<string, string> }[] }[];
  assert.match(options.find((o) => o.key === 'model')!.suggestions![2]!.label, /model-b · 256K 上下文/);
  assert.deepEqual(options.find((o) => o.key === 'model')!.suggestions!.slice(1).map((c) => c.fill), [{ contextWindow: '' }, { contextWindow: '262144' }], 'choosing a model fills its window in when the endpoint tells it, and empties it when it does not');
  assert.equal(options.find((o) => o.key === 'contextWindow')!.kind, 'string', 'the window is the member\'s to state: by hand when nothing filled it');
  assert.deepEqual(options.find((o) => o.key === 'model')!.suggestions!.map((c) => c.value), ['', 'model-a', 'model-b'], 'with a key, the models are the ones its endpoint lists');

  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo', key: made.id, options: { model: 'model-a', contextWindow: '128000' } });
  t.members.save({ name: 'Cat', handle: 'cat', adapter: 'echo', key: made.id, options: { model: 'model-a' } });
  t.members.save({ name: 'Bob', handle: 'bob', adapter: 'echo' });
  const topic = t.topics.create({ title: 't' });
  const answer = async (handle: string) => {
    t.say(topic.id, `${mention(handle)} 看看\n!key`);
    await until(() => t.a2a.live(topic.id).length === 0 && t.history(topic.id).at(-1)!.startsWith(`${handle}:`), `${handle} to answer`);
    return t.history(topic.id).at(-1)!;
  };
  assert.ok((await answer('ann')).includes(`openai ${endpoint} model-a 128000`), 'the client of the member that names the key is started with it, the model and the window');
  assert.equal(await answer('cat'), `cat: openai ${endpoint} model-a 默认`, 'a keyed member can leave the window on the client default');
  t.members.remove(t.members.list().find((m) => m.handle === 'cat')!.id);
  assert.match(await answer('bob'), /没有密钥/, 'a member that names none uses its client\'s own login');
  // What a client can take is what its adapter declares, and the host holds to it whoever asks.
  assert.equal((await fetch(`${t.host.url}/api/adapters/codex/options?key=${made.id}`)).status, 400, 'a key of a protocol the adapter does not declare is refused');
  assert.match(await (await fetch(`${t.host.url}/api/adapters/plain/options?key=${made.id}`)).text(), /不支持用密钥/);
  t.members.save({ name: 'Pat', handle: 'pat', adapter: 'plain', key: made.id });
  t.say(topic.id, `${mention('pat')} 看看`);
  await until(() => t.messages.page(topic.id).at(-1)!.status === 'failed', 'a member whose adapter takes no key not to be started with one');
  assert.match(t.messages.page(topic.id).at(-1)!.terminal!.reason!, /不支持用密钥/);
  t.members.save({ ...t.members.list().find((m) => m.handle === 'pat')!, key: '' });
  // Deleting a key while a member still references it succeeds, clears the secret and stops instances without mutating the member.
  assert.equal((await json('DELETE', `/api/keys/${made.id}`)).status, 200);
  assert.doesNotMatch(readFileSync(join(t.home, 'secrets', 'keys.json'), 'utf8'), /sk-secret/);
  assert.equal(t.members.get(ann.id)?.key, made.id);
  t.say(topic.id, `${mention('ann')} 再看看`);
  await until(() => t.messages.page(topic.id).at(-1)!.status === 'failed', 'member with deleted key fails on next turn');
  assert.match(t.messages.page(topic.id).at(-1)!.terminal!.reason!, /所选密钥或账号不在了/);
  vendor.closeAllConnections();
  vendor.close();
  await t.close();
});

test('a member\'s form: how its client is started when it is a command, what plugins add; its own handoff threshold; another client means another session', async () => {
  const t = await testHost();
  const { commandLine } = await import('@hostlet/adapter-kit');
  assert.deepEqual(commandLine('', 'kimi acp'), ['kimi', 'acp'], 'the usual command when the member states none');
  assert.deepEqual(commandLine('"/opt/my tools/kimi" acp --x', 'kimi acp'), ['/opt/my tools/kimi', 'acp', '--x']);
  const form = async (adapter: string) => (await (await fetch(`${t.host.url}/api/adapters/${adapter}/options`)).json()) as { key: string; default?: string }[];
  assert.deepEqual((await form('plain')).map((o) => [o.key, o.default]), [['command', 'plain-client --serve'], ['handoffAt', undefined], ['env', undefined]], 'a client that is a command can be started another way; a plugin adds an option of its own');
  assert.ok(!(await form('echo')).some((o) => o.key === 'command'), 'a client that is not a command has none to state');

  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo', options: { handoffAt: '0.5' } });
  const bob = t.members.save({ name: 'Bob', handle: 'bob', adapter: 'echo' });
  const topic = t.topics.create({ title: 't' });
  t.say(topic.id, `${mention('bob')} 干活\n!context 60 100`);
  await until(() => t.a2a.live(topic.id).length === 0 && t.history(topic.id).some((l) => l.startsWith('bob:')), 'bob to answer');
  assert.ok(t.instances.session(topic.id, bob.id), '60% is under the threshold for everyone');
  t.say(topic.id, `${mention('ann')} 干活\n!context 60 100`);
  await until(() => t.a2a.live(topic.id).length === 0 && t.instances.session(topic.id, ann.id) === undefined, 'ann, whose own threshold is lower, to be sealed directly');
  assert.equal(t.a2a.turns(topic.id, { memberId: ann.id }).length, 1, 'threshold seals directly without running an extra handoff turn');
  assert.deepEqual(t.instances.sessionEnds(topic.id).map((end) => end.reason), ['threshold']);

  t.say(topic.id, `${mention('ann')} 再来`);
  await until(() => t.a2a.live(topic.id).length === 0 && t.instances.session(topic.id, ann.id) !== undefined, 'a session under echo');
  const before = t.instances.session(topic.id, ann.id);
  t.members.save({ ...ann, adapter: 'plain', options: {} });
  await until(() => !t.instances.list().some((i) => i.memberId === ann.id), 'what ran under the old client to be stopped');
  assert.equal(t.instances.session(topic.id, ann.id), undefined, 'a session opened by another client is not this member\'s to continue');
  t.say(topic.id, `${mention('ann')} 换了客户端之后`);
  await until(() => t.a2a.live(topic.id).length === 0 && t.instances.session(topic.id, ann.id) !== undefined, 'a turn under the new client');
  assert.notEqual(t.instances.session(topic.id, ann.id), before);
  await t.close();
});

test('an MCP server is kept once with what it is; probing it lists its tools; which topics set it for themselves is shown with it', async (testing) => {
  const t = await testHost();
  testing.after(() => t.close());
  const bin = join(t.home, 'Node With Spaces');
  symlinkSync(dirname(process.execPath), bin, process.platform === 'win32' ? 'junction' : 'dir');
  const executable = join(bin, basename(process.execPath));
  const server = join(t.home, 'fixture server.mjs');
  writeFileSync(server, `import { createInterface } from 'node:readline';
import assert from 'node:assert/strict';
assert.deepEqual(process.argv.slice(2), ['two words', '']);
createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line); if (m.id === undefined) return;
  const result = m.method === 'initialize' ? { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'fake', version: '1' } }
    : m.method === 'tools/list' ? { tools: [{ name: 'lookup', description: 'looks ' + (process.env.WHAT || 'nothing') + ' up', inputSchema: { type: 'object', properties: { q: { type: 'string', description: 'query' } }, required: ['q'] } }] } : {};
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result }) + '\\n');
});
`);
  const json = (method: string, path: string, body?: unknown) => fetch(`${t.host.url}${path}`, { method, headers: { 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const target = `"${executable}" "${server}" "two words" ""`;
  assert.equal((await json('POST', '/api/mcp', { name: 'docs', target, env: 'WHAT=things', description: '查文档' })).status, 200);
  const topic = t.topics.create({ title: '只有这里不用' });
  await json('PUT', `/api/topics/${topic.id}/caps`, { id: 'mcp:docs', on: false });
  await json('PUT', `/api/topics/${topic.id}/caps`, { id: 'tools:plans', on: false });
  const mcpData = async () => (await (await fetch(`${t.host.url}/api/mcp`)).json()) as {
    host: { server: string; url: string; sources: { core?: true; plugin?: string; title: string }[]; topics: { id: string; title: string; on: boolean }[]; tools: { name: string; description: string; inputSchema: Record<string, unknown>; source: { core?: true; plugin?: string; title: string } }[] }[];
    external: { name: string; target: string; command: string; args: string[]; description?: string; tools?: { name: string; description: string; inputSchema?: Record<string, unknown> }[]; topics: { id: string; title: string; on: boolean }[] }[];
  };
  const listed = async () => (await mcpData()).external[0]!;
  const edit = await listed();
  assert.equal(edit.command, executable);
  assert.deepEqual(edit.args, [server, 'two words', '']);
  assert.equal(edit.target, target);
  assert.equal((await json('POST', '/api/mcp', { name: 'docs', target: '"" --stdio' })).status, 400);
  assert.equal((await json('POST', '/api/mcp', { name: 'docs', target: edit.target })).status, 200);
  assert.deepEqual([(await listed()).description, (await listed()).tools, (await listed()).topics], ['查文档', undefined, [{ id: topic.id, title: '只有这里不用', on: false }]]);
  const expectedSchema = { type: 'object', properties: { q: { type: 'string', description: 'query' } }, required: ['q'] };
  assert.deepEqual(await (await json('POST', '/api/mcp/docs/probe')).json(), { tools: [{ name: 'lookup', description: 'looks things up', inputSchema: expectedSchema }] }, 'started as a member\'s client would start it, with its stored environment and inputSchema');
  assert.equal((await listed()).tools?.length, 1, 'what the last probe found is kept with it');
  assert.deepEqual((await listed()).tools?.[0]?.inputSchema, expectedSchema);

  // Built-in MCP servers expose their HTTP URL, source attribution, topic overrides, inputSchema, and support HTTP probing.
  const data = await mcpData();
  const hostlet = data.host.find((s) => s.server === 'hostlet')!;
  const plans = data.host.find((s) => s.server === 'plans')!;
  assert.equal(hostlet.url, `${t.host.url}/mcp/hostlet`);
  assert.ok(hostlet.sources.some((s) => s.core === true));
  assert.ok(hostlet.sources.some((s) => s.plugin === 'background'));
  assert.equal(hostlet.tools.find((x) => x.name === 'topic_tree')?.source.core, true);
  assert.equal(hostlet.tools.find((x) => x.name === 'job_start')?.source.plugin, 'background');
  assert.ok(hostlet.tools.find((x) => x.name === 'job_start')?.inputSchema?.properties);
  assert.deepEqual(plans.topics, [{ id: topic.id, title: '只有这里不用', on: false }]);
  assert.deepEqual(plans.sources, [{ plugin: 'plans', title: '规划' }]);
  const probedHostlet = await (await json('POST', '/api/mcp/hostlet/probe')).json() as { tools: { name: string; inputSchema?: Record<string, unknown> }[] };
  assert.ok(probedHostlet.tools.some((x) => x.name === 'topic_tree' && x.inputSchema));
  const probedPlans = await (await json('POST', '/api/mcp/plans/probe')).json() as { tools: { name: string; inputSchema?: Record<string, unknown> }[] };
  assert.deepEqual(probedPlans.tools.map((x) => x.name), ['plan_note', 'plan_list', 'plan_set', 'plan_start']);
  assert.equal((await json('POST', '/api/mcp/nope/probe')).status, 404);

  await json('POST', '/api/mcp', { name: 'broken', target: `"${executable}" "${join(t.home, 'nope.mjs')}"` });
  assert.equal((await json('POST', '/api/mcp/broken/probe')).status, 400, 'a server that does not answer is said to have failed');
});

test('config owns only declared settings; plugin and module documents persist in their own storage across restarts', async () => {
  let t = await testHost();
  const configObj = t.config as unknown as Record<string, unknown>;
  assert.equal('readDoc' in configObj, false);
  assert.equal('writeDoc' in configObj, false);

  const info = (name: string) => t.host.runtime.list().find((p) => p.name === name)!;

  const changedScopes: string[] = [];
  t.host.runtime._listen('config.changed', (event) => {
    changedScopes.push((event as Events['config.changed']).scope);
  });

  const json = (method: string, path: string, body?: unknown) =>
    fetch(`${t.host.url}${path}`, { method, headers: { 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });

  const key = (await (await json('POST', '/api/keys', { name: '网关', protocol: 'openai', apiKey: 'sk-b6' })).json()) as { id: string };
  assert.equal((await json('POST', '/api/mcp', { name: 'demo', target: 'https://example.test/mcp', description: '演示' })).status, 200);
  const notice = t.host.runtime.get('notices').add({ from: { kind: 'system', id: 'test' }, text: '保留通知' });
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });

  // Wait briefly to confirm writing undeclared root JSON (members.json) does not emit config.changed.
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.deepEqual(changedScopes, []);

  assert.equal(existsSync(join(t.home, 'data', 'keys', 'keys.json')), true);
  assert.equal(existsSync(join(t.home, 'data', 'mcp', 'mcp.json')), true);
  assert.equal(existsSync(join(t.home, 'data', 'notices', 'notices.json')), true);
  assert.equal(existsSync(join(t.home, 'keys.json')), false);
  assert.equal(existsSync(join(t.home, 'mcp.json')), false);
  assert.equal(existsSync(join(t.home, 'notices.json')), false);

  await t.close(true);
  t = await testHost(t.home);
  const keys = (await (await fetch(`${t.host.url}/api/keys`)).json()) as { id: string; name: string }[];
  const mcp = (await (await fetch(`${t.host.url}/api/mcp`)).json()) as { external: { name: string; description?: string }[] };
  assert.deepEqual(keys.map(({ id, name }) => ({ id, name })), [{ id: key.id, name: '网关' }]);
  assert.deepEqual(mcp.external.map(({ name, description }) => ({ name, description })), [{ name: 'demo', description: '演示' }]);
  assert.deepEqual(t.host.runtime.get('notices').list().map((n) => n.id), [notice.id]);
  assert.equal(t.members.get(ann.id)?.name, 'Ann');
  await t.close();
});

test('core settings and installed plugin settings keep separate scopes and validate their declared ranges', async () => {
  const t = await testHost();
  try {
    const configRes = (await (await fetch(`${t.host.url}/api/config`)).json()) as { groups: { scope: string; fields: { key: string }[] }[] };
    const coreKeys = new Set([
      'plugins.disabled', 'plugins.registries', 'plugins.startTimeoutMs',
      'a2a.inputBudget', 'a2a.maxDepth', 'a2a.defaultMember', 'chat.floorFoldAt', 'chat.floorTail',
      'a2a.autoAllow', 'instances.keepAlive', 'instances.idleMinutes', 'instances.max',
      'topics.maxDepth', 'topics.trashKeepDays', 'topics.summaryMaxChars', 'topics.locateFollow',
      'owner.name', 'owner.handle',
      'storage.cacheIdleDays', 'storage.logKeepDays',
      'host.lang', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY',
      'approval.rules', 'approval.signMembers', 'approval.quiet', 'approval.cooldown', 'approval.expire',
    ]);
    const settingsFields = configRes.groups.find((group) => group.scope === 'settings')!.fields as {
      key: string; default?: unknown; minimum?: number; maximum?: number; integer?: boolean;
    }[];
    const settingsKeys = settingsFields.map((field) => field.key);
    assert.ok(settingsKeys.every((key) => coreKeys.has(key)),
      `unexpected non-core config entries: ${settingsKeys.filter((key) => !coreKeys.has(key)).join(', ')}`);
    const floorFoldAt = settingsFields.find((field) => field.key === 'chat.floorFoldAt');
    const floorTail = settingsFields.find((field) => field.key === 'chat.floorTail');
    const maxDepth = settingsFields.find((field) => field.key === 'a2a.maxDepth');
    const locateFollow = settingsFields.find((field) => field.key === 'topics.locateFollow');
    assert.equal(floorFoldAt?.default, 3);
    assert.equal(floorFoldAt?.minimum, 1);
    assert.equal(floorTail?.default, 2);
    assert.equal(floorTail?.minimum, 0);
    assert.equal(maxDepth?.default, 0);
    assert.equal(maxDepth?.minimum, 0);
    assert.equal(maxDepth?.maximum, undefined);
    assert.equal(maxDepth?.integer, true);
    assert.equal(locateFollow?.default, true);
    assert.equal((await fetch(`${t.host.url}/api/config`, {
      method: 'PUT', headers: { 'content-type': 'application/json', origin: t.host.url },
      body: JSON.stringify({ scope: 'settings', updates: { 'a2a.maxDepth': 100 } }),
    })).status, 200);
    assert.equal((await fetch(`${t.host.url}/api/config`, {
      method: 'PUT', headers: { 'content-type': 'application/json', origin: t.host.url },
      body: JSON.stringify({ scope: 'settings', updates: { 'a2a.maxDepth': 0 } }),
    })).status, 200);

    const migrated = ['ops', 'schedule', 'signals', 'skills', 'adapter-acp'] as const;
    const allPlugins = (await (await fetch(`${t.host.url}/api/plugins`)).json()) as { name: string; hasConfig?: boolean }[];
    for (const id of migrated) {
      const info = allPlugins.find((p) => p.name === id)!;
      assert.equal(info.hasConfig, true, `${id} has configuration visible to the user`);
      const detail = (await (await fetch(`${t.host.url}/api/config?scope=plugin:${id}`)).json()) as { groups: { fields: { key: string }[] }[] };
      assert.ok((detail.groups[0]?.fields.length ?? 0) > 0, `${id} config projection includes fields`);
    }

    const postConfig = (id: string, updates: Record<string, string | null>) =>
      fetch(`${t.host.url}/api/config`, {
        method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ scope: 'plugin:' + id, updates }),
      });
    assert.equal((await postConfig('handoff', { autoAt: '0.5' })).status, 400, 'handoff thresholds belong to members');
    assert.equal((await postConfig('works', { keep: '5' })).status, 400);
    assert.equal((await postConfig('ops', { waitMinutes: '-2' })).status, 400);
    assert.equal((await postConfig('ops', { waitMinutes: '5' })).status, 200);
    assert.deepEqual(JSON.parse(readFileSync(join(t.home, 'data', 'ops', 'settings.json'), 'utf8')), { waitMinutes: 5 });
  } finally {
    await t.close();
  }
});

test('push.forward automatically withdraws when its plugin is disabled and resumes when re-enabled', async (ctx) => {
  const t = await testHost();
  const controller = new AbortController();
  ctx.after(() => controller.abort());
  ctx.after(() => t.close());
  const { url, runtime } = t.host;
  const push = runtime.get('push');
  await runtime.load({
    name: 'forward-fixture',
    start(pluginCtx) {
      pluginCtx.effect(pluginCtx.get('push').forward('ping'));
    },
  });

  const response = await fetch(url + '/api/events', { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]) });
  assert.ok(response.ok);
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
  let received = '';
  const next = async (): Promise<{ event: string; data: unknown }> => {
    for (;;) {
      const match = /event: (ping|test\.barrier)\ndata: (.+)\n\n/.exec(received);
      if (match) {
        received = received.slice(match.index + match[0].length);
        return { event: match[1]!, data: JSON.parse(match[2]!) };
      }
      const chunk = await reader.read();
      assert.equal(chunk.done, false);
      received += chunk.value;
    }
  };

  runtime.emit('ping', { n: 1 });
  assert.deepEqual(await next(), { event: 'ping', data: { n: 1 } });

  await runtime.disable('forward-fixture');
  runtime.emit('ping', { n: 2 });
  push.send('test.barrier', null);
  assert.deepEqual(await next(), { event: 'test.barrier', data: null }, 'disabled plugin no longer forwards runtime events');

  await runtime.enable('forward-fixture');
  runtime.emit('ping', { n: 3 });
  assert.deepEqual(await next(), { event: 'ping', data: { n: 3 } });
});

test('inbox pushes per-connection snapshots on push.connected, broadcasts changes, clears on disable, and restores on enable', async (ctx) => {
  const t = await testHost();
  const controller = new AbortController();
  ctx.after(() => controller.abort());
  ctx.after(() => t.close());
  const { url, runtime } = t.host;
  const push = runtime.get('push');
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const topic = t.topics.create({ title: 'Inbox SSE' });
  const sendToOwner = (content: string) => t.a2a.send({
    topicId: topic.id, from: { kind: 'member', id: ann.id }, content, targets: ['owner'],
  }).message;

  const consolePdl = async (): Promise<Record<string, unknown>> => Object.fromEntries(((await (await fetch(url + '/api/console/pdl')).json()) as { plugin: string }[]).map((row) => [row.plugin, row]));
  assert.ok((await consolePdl()).inbox, 'inbox PDL is published while enabled');

  const firstMsg = sendToOwner('@me first ping');

  const connect = async () => {
    const response = await fetch(url + '/api/events', { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]) });
    assert.ok(response.ok);
    const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
    let received = '';
    return async (): Promise<{ messageId: string }[] | null> => {
      for (;;) {
        const match = /event: (inbox|test\.barrier)\ndata: (.+)\n\n/.exec(received);
        if (match) {
          received = received.slice(match.index + match[0].length);
          const data = JSON.parse(match[2]!);
          if (match[1] === 'test.barrier') return data;
          assert.equal(data.op, 'replace', 'the inbox come pushed whole, as a collection');
          return data.items;
        }
        const chunk = await reader.read();
        assert.equal(chunk.done, false);
        received += chunk.value;
      }
    };
  };

  const first = await connect();
  assert.deepEqual((await first())?.map((item) => item.messageId), [firstMsg.id]);

  const second = await connect();
  assert.deepEqual((await second())?.map((item) => item.messageId), [firstMsg.id]);
  push.send('test.barrier', null);
  assert.equal(await first(), null, 'a new connection does not broadcast its inbox snapshot to existing consoles');
  assert.equal(await second(), null);

  assert.equal((await fetch(url + '/api/inbox/read', { method: 'POST' })).status, 200);
  assert.deepEqual(await first(), []);
  assert.deepEqual(await second(), []);

  const secondMsg = sendToOwner('@me second ping');
  assert.deepEqual((await first())?.map((item) => item.messageId), [secondMsg.id]);
  assert.deepEqual((await second())?.map((item) => item.messageId), [secondMsg.id]);

  t.topics.archive(topic.id);
  assert.deepEqual(await first(), []);
  assert.deepEqual(await second(), []);
  t.topics.unarchive(topic.id);
  assert.deepEqual((await first())?.map((item) => item.messageId), [secondMsg.id]);
  assert.deepEqual((await second())?.map((item) => item.messageId), [secondMsg.id]);

  await runtime.disable('inbox');
  assert.equal((await consolePdl()).inbox, undefined, 'inbox PDL is withdrawn while disabled');
  assert.deepEqual(await first(), []);
  assert.deepEqual(await second(), []);

  const whileDisabled = await connect();
  push.send('test.barrier', null);
  assert.equal(await whileDisabled(), null, 'a console connecting while inbox is disabled receives no inbox push');
  assert.equal(await first(), null);
  assert.equal(await second(), null);

  await runtime.enable('inbox');
  assert.ok((await consolePdl()).inbox, 'inbox PDL is restored on enable');
  assert.deepEqual((await first())?.map((item) => item.messageId), [secondMsg.id]);
  assert.deepEqual((await second())?.map((item) => item.messageId), [secondMsg.id]);
  assert.deepEqual((await whileDisabled())?.map((item) => item.messageId), [secondMsg.id]);
});

async function saveAcpClients(t: Awaited<ReturnType<typeof testHost>>, clients: Record<string, unknown>[]): Promise<void> {
  const reloaded = nextReload(t.host.runtime, 'adapter-acp');
  const saved = await fetch(t.host.url + '/api/config', jsonInit('PUT', {
    scope: 'plugin:adapter-acp', updates: { clients: JSON.stringify(clients) },
  }));
  assert.equal(saved.status, 200);
  await reloaded;
}

test('adapter-acp always exposes generic acp alongside configured custom clients and supports per-member options', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  const url = t.host.url;

  const initial = await (await fetch(`${url}/api/adapters`)).json() as {
    name: string; title: string;
    memberTemplate?: { name: string; options?: Record<string, unknown> };
    capabilities: { detect: boolean; options: boolean; command: string; requiresCommand: boolean };
    detected: { installed: boolean };
  }[];
  const generic = initial.find((one) => one.name === 'acp-generic');
  assert.ok(generic, 'generic acp client should always be registered when adapter-acp is enabled');
  assert.equal(generic.title, '通用 ACP');
  assert.deepEqual(generic.memberTemplate, { name: 'ACP' });
  assert.equal(generic.capabilities.detect, false);
  assert.equal(generic.capabilities.options, true);
  assert.equal(generic.capabilities.command, '');
  assert.equal(generic.capabilities.requiresCommand, true);
  assert.equal(generic.detected.installed, true);

  // /api/adapters/acp-generic/options returns static member fields immediately without launching any client or accepting draft command.
  const emptyOptsRes = await fetch(`${url}/api/adapters/acp-generic/options`);
  assert.equal(emptyOptsRes.status, 200);
  const emptyOpts = await emptyOptsRes.json() as { key: string; required?: boolean }[];
  assert.equal(emptyOpts.find((f) => f.key === 'command')?.required, true);
  assert.ok(emptyOpts.some((f) => f.key === 'model'));
  assert.ok(emptyOpts.some((f) => f.key === 'append'));
  assert.ok(emptyOpts.some((f) => f.key === 'inputExcludesCache'));
  assert.ok(emptyOpts.some((f) => f.key === 'outputExcludesThought'));
  assert.ok(emptyOpts.some((f) => f.key === 'handoffAt'));
  assert.ok(emptyOpts.some((f) => f.key === 'env'));

  const rejectedCmdRes = await fetch(`${url}/api/adapters/acp-generic/options?command=echo`);
  assert.equal(rejectedCmdRes.status, 400, 'draft command query parameter must not be accepted on adapter options');

  // Existing custom ACP clients — even one already using id "acp" — keep their id and coexist with stable "acp-generic".
  const usageScript = fileURLToPath(new URL('./fake-usage.ts', import.meta.url));
  await saveAcpClients(t, [
    { id: 'acp', title: 'Existing workspace client', command: process.execPath, args: [usageScript, 'existing'], append: false, inputExcludesCache: false },
    { id: 'custom-acp', title: 'Custom ACP', command: process.execPath, args: [usageScript, 'existing'], append: false, inputExcludesCache: false },
  ]);
  const withLegacyAcp = await (await fetch(`${url}/api/adapters`)).json() as { name: string; title: string; capabilities: { requiresCommand: boolean } }[];
  assert.ok(withLegacyAcp.some((one) => one.name === 'acp' && one.title === 'Existing workspace client' && one.capabilities.requiresCommand === false));
  assert.ok(withLegacyAcp.some((one) => one.name === 'acp-generic' && one.title === '通用 ACP' && one.capabilities.requiresCommand === true));
  assert.ok(withLegacyAcp.some((one) => one.name === 'custom-acp' && one.title === 'Custom ACP'));

  // A generic acp member runs with per-member command, append, inputExcludesCache, and outputExcludesThought options; a named client ignores member-level overrides.
  const genericMember = t.members.save({
    name: 'Generic ACP Member',
    handle: 'genacp',
    adapter: 'acp-generic',
    options: { command: `"${process.execPath}" "${usageScript}" custom`, append: true, inputExcludesCache: true, outputExcludesThought: true },
  });
  const namedMember = t.members.save({
    name: 'Named ACP Member',
    handle: 'namedacp',
    adapter: 'custom-acp',
    options: { append: true, inputExcludesCache: true, outputExcludesThought: true },
  });
  const topic = t.topics.create({ title: 'Generic vs Named ACP run' });
  t.say(topic.id, `${mention(genericMember.handle)} hello`);
  await until(() => t.a2a.turns(topic.id, { memberId: genericMember.id }).some((turn) => turn.status !== 'running'), 'generic acp turn to settle');
  const genericTurn = t.a2a.turns(topic.id, { memberId: genericMember.id })[0]!;
  assert.equal(genericTurn.status, 'completed', genericTurn.error ?? undefined);
  assert.deepEqual(genericTurn.usage, { inputTokens: 3, cachedReadTokens: 0, cachedWriteTokens: 3, outputTokens: 9 });
  assert.equal(t.instances.canAppend(topic.id, genericMember.id), true);

  t.say(topic.id, `${mention(namedMember.handle)} hello`);
  await until(() => t.a2a.turns(topic.id, { memberId: namedMember.id }).some((turn) => turn.status !== 'running'), 'named acp turn to settle');
  const namedTurn = t.a2a.turns(topic.id, { memberId: namedMember.id })[0]!;
  assert.equal(namedTurn.status, 'completed', namedTurn.error ?? undefined);
  assert.deepEqual(namedTurn.usage, { cachedReadTokens: 300, cachedWriteTokens: 0, outputTokens: 20 });
  assert.equal(t.instances.canAppend(topic.id, namedMember.id), false, 'named ACP client keeps its declared append=false');

  // Removing the legacy "acp" client keeps "acp-generic" registered for existing generic members.
  await saveAcpClients(t, [
    { id: 'custom-acp', title: 'Custom ACP', command: process.execPath, args: [usageScript, 'existing'], append: false, inputExcludesCache: false },
  ]);
  const afterLegacyRemoval = await (await fetch(`${url}/api/adapters`)).json() as { name: string; title: string; capabilities: { requiresCommand: boolean } }[];
  assert.ok(afterLegacyRemoval.some((one) => one.name === 'acp-generic' && one.title === '通用 ACP' && one.capabilities.requiresCommand === true));

  // Adding a new custom client whose id collides with an active generic binding preserves the generic binding and keeps non-colliding clients working.
  await saveAcpClients(t, [
    { id: 'acp-generic', title: 'Colliding Custom', command: process.execPath, args: [usageScript, 'existing'], append: false, inputExcludesCache: false },
    { id: 'custom-acp', title: 'Custom ACP', command: process.execPath, args: [usageScript, 'existing'], append: false, inputExcludesCache: false },
  ]);
  const collided = await (await fetch(`${url}/api/adapters`)).json() as { name: string; title: string; capabilities: { requiresCommand: boolean } }[];
  assert.deepEqual(
    collided.filter((one) => one.title === '通用 ACP').map((one) => one.name),
    ['acp-generic'],
  );
  assert.ok(collided.some((one) => one.name === 'acp-generic' && one.title === '通用 ACP' && one.capabilities.requiresCommand === true));
  assert.ok(collided.some((one) => one.name === 'custom-acp' && one.title === 'Custom ACP'));
});

test('adapter-acp owns one persistent generic id across legacy acp-generic removal, restart, and colliding config', async (ctx) => {
  const t = await testHost();
  let current = t;
  ctx.after(() => current.close());
  const usageScript = fileURLToPath(new URL('./fake-usage.ts', import.meta.url));
  const listAdapters = async (hostUrl: string) =>
    await (await fetch(`${hostUrl}/api/adapters`)).json() as { name: string; title: string; capabilities: { requiresCommand: boolean } }[];

  // 1. Before any generic member exists, configure a named client literally id:"acp-generic" -> generic ACP claims "acp-generic-2".
  await saveAcpClients(t, [
    { id: 'acp-generic', title: 'Prior Named Generic', command: process.execPath, args: [usageScript, 'existing'], append: false, inputExcludesCache: false },
  ]);
  const before = await listAdapters(t.host.url);
  assert.deepEqual(before.filter((one) => one.title === '通用 ACP').map((one) => one.name), ['acp-generic-2']);
  assert.ok(before.some((one) => one.name === 'acp-generic' && one.title === 'Prior Named Generic' && one.capabilities.requiresCommand === false));

  // 2. Save one member on the named client and a second member on the generic entry.
  const priorNamed = t.members.save({ name: 'Prior Named Member', handle: 'prior-named', adapter: 'acp-generic', options: {} });
  const genericMember = t.members.save({
    name: 'Generic Member',
    handle: 'gen-member',
    adapter: 'acp-generic-2',
    options: { command: `"${process.execPath}" "${usageScript}" custom` },
  });

  // 3. Remove the named client -> only ONE generic entry ("acp-generic-2") remains, priorNamed becomes unavailable, genericMember stays bound.
  await saveAcpClients(t, []);
  const afterReload = await listAdapters(t.host.url);
  assert.deepEqual(afterReload.filter((one) => one.title === '通用 ACP').map((one) => one.name), ['acp-generic-2']);
  assert.equal(afterReload.find((one) => one.name === priorNamed.adapter), undefined, 'removed named client must stay unavailable');
  assert.equal(afterReload.find((one) => one.name === genericMember.adapter)?.title, '通用 ACP');

  // 4. Full host restart on the same home keeps the exact same single generic id and member bindings.
  const home = t.home;
  await t.close(true);
  current = await testHost(home);
  const afterRestart = await listAdapters(current.host.url);
  assert.deepEqual(afterRestart.filter((one) => one.title === '通用 ACP').map((one) => one.name), ['acp-generic-2']);
  assert.equal(afterRestart.find((one) => one.name === priorNamed.adapter), undefined);
  assert.equal(afterRestart.find((one) => one.name === genericMember.adapter)?.title, '通用 ACP');

  // 5. Adding a new custom client that collides with the owned generic id ("acp-generic-2") preserves the existing generic binding.
  await saveAcpClients(current, [
    { id: 'acp-generic-2', title: 'Hijacker', command: process.execPath, args: [usageScript, 'existing'], append: false, inputExcludesCache: false },
    { id: 'side-client', title: 'Side ACP', command: process.execPath, args: [usageScript, 'existing'], append: false, inputExcludesCache: false },
  ]);
  const afterCollide = await listAdapters(current.host.url);
  assert.deepEqual(afterCollide.filter((one) => one.title === '通用 ACP').map((one) => one.name), ['acp-generic-2']);
  assert.equal(afterCollide.find((one) => one.name === genericMember.adapter)?.title, '通用 ACP');
  assert.equal(afterCollide.find((one) => one.name === 'side-client')?.title, 'Side ACP');
});

test('plugin icons unify manifest, topicViews, member avatars, and HTTP icon serving with per-surface override', async (ctx) => {
  // 1. Manifest validation accepts named icons and relative image paths, and rejects path escapes or non-image extensions.
  const bad = testDirectory('bad-icon-manifest-');
  writeFileSync(join(bad, 'index.mjs'), 'export default { name: "bad-icon", start() {} };\n');
  writeFileSync(join(bad, 'icon.txt'), 'not an image');
  for (const [iconVal, pattern] of [
    ['../escape.svg', /icon 必须在插件目录内/],
    ['/abs/icon.svg', /icon 必须是插件目录内的相对路径/],
    ['missing.svg', /找不到 icon 指向的文件/],
    ['icon.txt', /图片文件/],
    ['123invalid', /找不到 icon 指向的文件/],
  ] as const) {
    writeFileSync(join(bad, 'plugin.yaml'), `pluginId: bad-icon\nicon: ${iconVal}\n`);
    assert.throws(() => readPluginPackage(bad), pattern, `should reject ${iconVal}`);
  }

  // 2. External plugin with image file icon: exposes /api/plugins/:name/icon, serves SVG with nosniff, and propagates to member avatar unless overridden.
  const imgSrc = testDirectory('img-icon-plugin-');
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><rect width="24" height="24" rx="6" fill="#2563eb"/></svg>';
  writeFileSync(join(imgSrc, 'icon.svg'), svg);
  writeFileSync(join(imgSrc, 'plugin.yaml'), 'pluginId: img-icon\nname: Image Icon Plugin\nicon: icon.svg\n');
  writeFileSync(join(imgSrc, 'index.mjs'), `export default {
    name: 'img-icon',
    start(ctx) {
      ctx.get('members').register(ctx, { name: 'Inherited Member', handle: 'img-inherited' });
      ctx.get('members').register(ctx, { namespace: 'custom', name: 'Override Member', handle: 'img-override', icon: 'bell' });
    },
  };\n`);

  // 3. External plugin omitting plugin.yaml icon but declaring a workbench topicView icon: inherits view icon automatically.
  const viewSrc = testDirectory('view-icon-plugin-');
  mkdirSync(join(viewSrc, 'console'), { recursive: true });
  writeFileSync(join(viewSrc, 'plugin.yaml'), 'pluginId: view-icon\nname: View Icon Plugin\nconsole: console/\n');
  writeFileSync(join(viewSrc, 'index.mjs'), `export default { name: 'view-icon', start() {} };\n`);
  writeFileSync(join(viewSrc, 'console', 'pdl.json'), JSON.stringify({
    topicViews: [{ id: 'view-icon-tab', view: 'view-icon.main', title: 'Map Tab', icon: 'map', places: ['panel'] }],
    views: { 'view-icon.main': { blocks: [{ type: 'empty', text: 'ok' }] } },
  }));

  const t = await testHost();
  ctx.after(() => t.close());
  const url = t.host.url;

  // Built-in plugins expose unified default icons (clients reuse /clients/*.svg, core tools use named icons, workbench plugins inherit topicViews icon).
  const initialPlugins = await (await fetch(`${url}/api/plugins`)).json() as { name: string; icon?: string }[];
  const iconOf = (list: { name: string; icon?: string }[], name: string) => list.find((p) => p.name === name)?.icon;
  assert.equal(iconOf(initialPlugins, 'adapter-codex'), '/clients/codex.svg');
  assert.equal(iconOf(initialPlugins, 'adapter-kimi'), '/clients/kimi.svg');
  assert.equal(iconOf(initialPlugins, 'terminal'), 'terminal');
  assert.equal(iconOf(initialPlugins, 'signals'), 'inbox');
  assert.equal(iconOf(initialPlugins, 'annotations'), 'stickyNote');

  // Install both external plugins and inspect API projections, icon HTTP endpoint, and registered members.
  assert.equal((await fetch(`${url}/api/plugins/install`, directoryInstall(imgSrc))).status, 200);
  assert.equal((await fetch(`${url}/api/plugins/install`, directoryInstall(viewSrc))).status, 200);

  const imgDetail = await (await fetch(`${url}/api/plugins/img-icon`)).json() as { icon?: string };
  assert.match(imgDetail.icon ?? '', /^\/api\/plugins\/img-icon\/icon\?v=/);
  const iconResp = await fetch(`${url}${imgDetail.icon}`);
  assert.equal(iconResp.status, 200);
  assert.match(iconResp.headers.get('content-type') ?? '', /^image\/svg\+xml\b/);
  assert.equal(iconResp.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(await iconResp.text(), svg);

  const viewDetail = await (await fetch(`${url}/api/plugins/view-icon`)).json() as { icon?: string };
  assert.equal(viewDetail.icon, 'map');
  assert.equal((await fetch(`${url}/api/plugins/view-icon/icon`)).status, 404);

  const allMembers = t.members.list();
  const inherited = allMembers.find((m) => m.handle === 'img-inherited');
  const overridden = allMembers.find((m) => m.handle === 'img-override');
  assert.ok(inherited?.avatarPath, 'member omitting icon should inherit plugin image icon as avatarPath');
  assert.equal(overridden?.icon, 'bell', 'member explicitly setting icon should override plugin image icon');
  assert.equal(overridden?.avatarPath, undefined, 'member explicitly setting icon should not inherit plugin avatarPath');
});

function makeCapabilityPackage(
  dir: string,
  id: string,
  opts: {
    name?: string;
    implements?: string[];
    failStart?: boolean;
    omitImplement?: boolean;
    withArtifacts?: boolean;
  } = {},
): string {
  mkdirSync(dir, { recursive: true });
  const lines = [
    `pluginId: ${id}`,
    `name: ${opts.name ?? id}`,
  ];
  if (opts.implements?.length) lines.push(`implements: [${opts.implements.join(', ')}]`);
  if (opts.withArtifacts) {
    lines.push('console: console/');
    mkdirSync(join(dir, 'console'), { recursive: true });
    writeFileSync(join(dir, 'console', 'pdl.json'), JSON.stringify({
      topicViews: [{ id: `${id}-tab`, view: `${id}.main`, title: `${opts.name ?? id} Tab`, places: ['panel'] }],
      views: { [`${id}.main`]: { blocks: [{ type: 'empty', text: id }] } },
    }));
    mkdirSync(join(dir, 'skills', `${id}-skill`), { recursive: true });
    writeFileSync(join(dir, 'skills', `${id}-skill`, 'SKILL.md'), `---\nname: ${id}-skill\ndescription: Skill from ${id}\n---\nBody for ${id}\n`);
  }
  writeFileSync(join(dir, 'plugin.yaml'), `${lines.join('\n')}\n`);
  const opName = `${id.replace(/-/g, '_')}.ping`;
  const toolName = `${id.replace(/-/g, '_')}_ping`;
  const implementLines = opts.omitImplement
    ? ''
    : (opts.implements ?? [])
      .map((g) => `      ctx.implement(${JSON.stringify(g)}, ${g === 'permission-prompt' ? '() => true' : `{ id: ${JSON.stringify(id)} }`});`)
      .join('\n');
  if (opts.failStart) {
    writeFileSync(join(dir, 'index.mjs'), `export default { name: ${JSON.stringify(id)}, start() { throw new Error('boom from ${id}'); } };\n`);
  } else if (opts.withArtifacts) {
    writeFileSync(join(dir, 'index.mjs'), `import { join } from 'node:path';
export default function (_home, ext) {
  return {
    name: ${JSON.stringify(id)},
    start(ctx) {
${implementLines}
      ctx.when('skills', (skills) => skills.registerDir(join(ext.dir, 'skills')));
      ctx.effect(ctx.get('entry').op({
        name: ${JSON.stringify(opName)},
        about: 'Ping from ${id}',
        http: ['GET', '/api/plugins/${id}/ping'],
        agent: true,
        tool: { server: 'hostlet', name: ${JSON.stringify(toolName)}, plugin: ${JSON.stringify(id)} },
        run: () => ({ ok: true, id: ${JSON.stringify(id)} }),
      }));
    },
  };
}
`);
  } else {
    writeFileSync(join(dir, 'index.mjs'), `export default { name: ${JSON.stringify(id)}, start(ctx) {\n${implementLines}\n} };\n`);
  }
  return dir;
}

test('Hostlet compatibility blocks install, falls back on boot without losing the override, and resumes it once compatible', async (t) => {
  const builtinRoot = testDirectory('compat-builtins-');
  const builtinDir = makeCapabilityPackage(join(builtinRoot, 'compat-builtin'), 'compat-builtin', { name: 'Compat Built-in' });
  writeFileSync(join(builtinRoot, 'builtin.json'), JSON.stringify({
    installed: [{ id: 'compat-builtin', version: '1.0.0', source: { kind: 'builtin', path: 'compat-builtin' }, installedAt: 0, updatedAt: 0 }],
  }));
  const homeDir = testDirectory('compat-home-');
  const overrideDir = join(homeDir, 'plugins', 'compat-builtin', '.override');
  mkdirSync(overrideDir, { recursive: true });
  writeFileSync(join(overrideDir, 'package.json'), JSON.stringify({ name: 'compat-builtin', version: '0.5.0', engines: { hostlet: '>=99.0.0' } }));
  writeFileSync(join(overrideDir, 'plugin.yaml'), 'pluginId: compat-builtin\nname: Compat Override\nversion: 0.5.0\nhostlet: ">=99.0.0"\n');
  writeFileSync(join(overrideDir, 'index.mjs'), "export default { name: 'compat-builtin', start() {} };\n");
  writeFileSync(join(homeDir, 'plugins.json'), JSON.stringify({ installed: [{
    id: 'compat-builtin', version: '0.5.0', codeDir: '.override', source: { kind: 'local-directory', path: 'compat-builtin' }, installedAt: 1, updatedAt: 1,
  }] }));

  const boot = async (home: ReturnType<typeof openHome>) => {
    const runtime = new Runtime();
    const packages = pluginPackages(home, runtime);
    for (const core of [pushPlugin, entryPlugin(home), configPlugin(home), packages.plugin]) await runtime.load(core);
    await packages.load([], builtinRoot);
    await runtime.finishStart(packages.recoverReadyFailures);
    return { runtime, packages };
  };
  const home = openHome(['--home', homeDir]);
  let first = await boot(home);
  t.after(async () => { await first.runtime.shutdown(true).catch(() => {}); });
  const detail = await (await fetch(`${first.runtime.get('entry').url}/api/plugins/compat-builtin`)).json() as { version?: string; overrideWarning?: string; overrides?: string };
  assert.equal(detail.version, '0.5.0');
  assert.equal(detail.overrides, 'builtin');
  assert.match(detail.overrideWarning ?? '', /^插件要求 Hostlet >=99\.0\.0，/);

  const other = testDirectory('compat-other-');
  writeFileSync(join(other, 'plugin.yaml'), 'pluginId: compat-other\nversion: 0.1.0\n');
  writeFileSync(join(other, 'index.mjs'), "export default { name: 'compat-other', start() {} };\n");
  assert.equal((await fetch(`${first.runtime.get('entry').url}/api/plugins/install`, directoryInstall(other))).status, 200);
  const saved = JSON.parse(readFileSync(join(homeDir, 'plugins.json'), 'utf8')) as { installed: { id: string }[] };
  assert.ok(saved.installed.some((item) => item.id === 'compat-builtin'), 'the shadowed override record survives another install');

  const incompatible = testDirectory('compat-install-');
  writeFileSync(join(incompatible, 'package.json'), JSON.stringify({ name: 'compat-install', version: '0.1.0', engines: { hostlet: '>=99.0.0' } }));
  writeFileSync(join(incompatible, 'plugin.yaml'), 'pluginId: compat-install\nversion: 0.1.0\nhostlet: ">=99.0.0"\n');
  writeFileSync(join(incompatible, 'index.mjs'), "export default { name: 'compat-install', start() {} };\n");
  assert.equal((await fetch(`${first.runtime.get('entry').url}/api/plugins/install`, directoryInstall(incompatible))).status, 400);

  await first.runtime.shutdown(true);
  writeFileSync(join(overrideDir, 'package.json'), JSON.stringify({ name: 'compat-builtin', version: '0.5.0', engines: { hostlet: '>=0.1.0-alpha.9' } }));
  writeFileSync(join(overrideDir, 'plugin.yaml'), 'pluginId: compat-builtin\nname: Compat Override\nversion: 0.5.0\nhostlet: ">=0.1.0-alpha.9"\n');
  (home as { codeVersion?: string }).codeVersion = '0.1.0-alpha.10';
  first = await boot(home);
  t.after(async () => { await first.runtime.shutdown(true).catch(() => {}); });
  assert.equal(first.runtime.list().find((item) => item.name === 'compat-builtin')?.state, 'started');
  assert.equal((await (await fetch(`${first.runtime.get('entry').url}/api/plugins/compat-builtin`)).json() as { version?: string }).version, '0.5.0');
  assert.equal((await fetch(`${first.runtime.get('entry').url}/api/plugins/install`, directoryInstall(overrideDir, true))).status, 200);
  writeFileSync(join(builtinDir, 'index.mjs'), "export default { name: 'compat-builtin', start() { } };\n// bundled code changed\n");
  const stale = await (await fetch(`${first.runtime.get('entry').url}/api/plugins/compat-builtin`)).json() as { overrideStale?: boolean; overrideWarning?: string };
  assert.equal(stale.overrideStale, true, 'a changed bundled code digest marks the override stale');
  assert.equal(stale.overrideWarning, undefined, 'stale code uses the localized page label, not a hard-coded warning');
});

test('plugin.yaml validates capability group implements declarations', () => {
  assert.deepEqual(Object.keys(CAPABILITY_GROUPS).sort(), ['adapter', 'key-provider', 'memory', 'model-family', 'permission-prompt', 'viewer']);
  assert.equal(CAPABILITY_GROUPS['key-provider'].cardinality, 'multiple');
  assert.equal(CAPABILITY_GROUPS.memory.cardinality, 'unique');
  assert.equal(CAPABILITY_GROUPS['permission-prompt'].cardinality, 'unique');
  assert.equal(CAPABILITY_GROUPS.adapter.cardinality, 'multiple');
  assert.equal(CAPABILITY_GROUPS['model-family'].cardinality, 'multiple');
  assert.equal(CAPABILITY_GROUPS.viewer.cardinality, 'multiple');
  assert.equal(capabilityGroup('memory'), CAPABILITY_GROUPS.memory);
  assert.equal(capabilityGroup('unknown-group'), undefined);

  const dir = testDirectory('cap-manifest-');
  writeFileSync(join(dir, 'index.mjs'), 'export default { name: "cap-demo", start() {} };\n');

  writeFileSync(join(dir, 'plugin.yaml'), 'pluginId: cap-demo\nimplements: [memory]\n');
  assert.deepEqual(readPluginPackage(dir).manifest?.implements, ['memory']);

  writeFileSync(join(dir, 'plugin.yaml'), 'pluginId: cap-demo\nfoundation: true\nimplements: [permission-prompt]\n');
  assert.deepEqual(readPluginPackage(dir).manifest?.implements, ['permission-prompt']);

  writeFileSync(join(dir, 'plugin.yaml'), 'pluginId: cap-demo\nimplements: [unknown]\n');
  assert.throws(() => readPluginPackage(dir), /未声明的能力组/);

  writeFileSync(join(dir, 'plugin.yaml'), 'pluginId: cap-demo\nimplements: [memory, memory]\n');
  assert.throws(() => readPluginPackage(dir), /重复声明了能力组/);

  writeFileSync(join(dir, 'plugin.yaml'), 'pluginId: cap-demo\nimplements: memory\n');
  assert.throws(() => readPluginPackage(dir), /plugin\.yaml/);

  const customGroups: Record<string, CapabilityGroup> = {
    multi: { id: 'multi', cardinality: 'multiple', title: '多实现组' },
  };
  writeFileSync(join(dir, 'plugin.yaml'), 'pluginId: cap-demo\nimplements: [multi]\n');
  assert.deepEqual(readPluginPackage(dir, customGroups).manifest?.implements, ['multi']);
});

test('unique capability group enforces conflict confirmation, automatic registration/withdrawal of skills, MCP, ops and PDL, rollback on failure, and approval integration', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  const url = t.host.url;
  const topic = t.topics.create({ title: 'Capability group checks' });
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });

  const pkgA = makeCapabilityPackage(testDirectory('fake-mem-a-'), 'fake-mem-a', {
    name: 'Fake Mem A', implements: ['memory'], withArtifacts: true,
  });
  const pkgB = makeCapabilityPackage(testDirectory('fake-mem-b-'), 'fake-mem-b', {
    name: 'Fake Mem B', implements: ['memory'], withArtifacts: true,
  });
  const pkgBroken = makeCapabilityPackage(testDirectory('fake-mem-broken-'), 'fake-mem-broken', {
    name: 'Fake Mem Broken', implements: ['memory'], failStart: true,
  });

  // Disabling the sole built-in implementation of a unique group is refused (400) even with confirm: true.
  const onlyDisable = await fetch(`${url}/api/plugins/fts-tree/switch`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'disable', confirm: true }),
  });
  assert.equal(onlyDisable.status, 400);
  assert.match((await onlyDisable.json() as { error: string }).error, /唯一可用的实现/);

  // Member requesting disable of the sole implementation is rejected before sending an approval card.
  await assert.rejects(
    t.host.runtime.get('entry').invoke('host.plugin_switch', { name: 'fts-tree', action: 'disable' }, {
      member: ann, topicId: topic.id, why: 'Try disabling sole memory impl',
    }),
    /唯一可用的实现/,
  );

  // Installing an external implementation while built-in fts-tree is active keeps it stopped without displacing fts-tree.
  const resA = await fetch(`${url}/api/plugins/install`, directoryInstall(pkgA));
  assert.equal(resA.status, 200);
  const detailA = await resA.json() as { state: string; implements?: string[] };
  assert.equal(detailA.state, 'stopped');
  assert.deepEqual(detailA.implements, ['memory']);
  assert.ok(t.config.get<string[]>('settings', 'plugins.disabled').includes('fake-mem-a'));

  // Confirm switching from built-in fts-tree to fake-mem-a.
  const previewA = await fetch(`${url}/api/plugins/fake-mem-a/switch`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'enable' }),
  });
  assert.equal(previewA.status, 409);
  const previewABody = await previewA.json() as { error: string; plan?: string };
  assert.match(previewABody.error, /Fake Mem A.*树结构检索/);
  assert.ok(previewABody.plan);
  const enableA = await fetch(`${url}/api/plugins/fake-mem-a/switch`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'enable', confirm: true, plan: previewABody.plan }),
  });
  assert.equal(enableA.status, 200);

  const readSurface = async () => {
    const [pdlRes, skillsRes, opsRes, pingA, pingB] = await Promise.all([
      fetch(`${url}/api/console/pdl`).then((r) => r.json() as Promise<{ plugin: string }[]>),
      fetch(`${url}/api/skills?topicId=${encodeURIComponent(topic.id)}`).then((r) => r.json() as Promise<{ skills: { name: string }[] }>),
      fetch(`${url}/api/openapi.json`).then((r) => r.json() as Promise<{ paths: Record<string, unknown> }>),
      fetch(`${url}/api/plugins/fake-mem-a/ping`),
      fetch(`${url}/api/plugins/fake-mem-b/ping`),
    ]);
    const toolNames = t.host.runtime.get('entry').ops().ops
      .filter((op) => op.tool?.name)
      .map((op) => op.tool!.name);
    return {
      pdl: pdlRes.map((row) => row.plugin),
      skills: skillsRes.skills.map((s) => s.name),
      paths: Object.keys(opsRes.paths),
      tools: toolNames,
      pingA: pingA.status,
      pingB: pingB.status,
    };
  };

  let surface = await readSurface();
  assert.ok(surface.pdl.includes('fake-mem-a'));
  assert.ok(surface.skills.includes('fake-mem-a-skill'));
  assert.ok(surface.tools.includes('fake_mem_a_ping'));
  assert.equal(surface.pingA, 200);

  // Installing a second implementation of the same unique group keeps it stopped without silently displacing A.
  const resB = await fetch(`${url}/api/plugins/install`, directoryInstall(pkgB));
  assert.equal(resB.status, 200);
  const detailB = await resB.json() as { state: string; implements?: string[] };
  assert.equal(detailB.state, 'stopped');
  assert.deepEqual(detailB.implements, ['memory']);
  assert.ok(t.config.get<string[]>('settings', 'plugins.disabled').includes('fake-mem-b'));

  // Enabling B without plan token returns 409 naming the active A and leaves both plugins untouched.
  const conflictRes = await fetch(`${url}/api/plugins/fake-mem-b/switch`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'enable' }),
  });
  assert.equal(conflictRes.status, 409);
  const conflictBody = await conflictRes.json() as { error: string; plan?: string };
  assert.match(conflictBody.error, /Fake Mem B.*Fake Mem A/);
  assert.ok(conflictBody.plan);
  assert.deepEqual(Object.keys(conflictBody).sort(), ['error', 'plan']);
  assert.equal((await (await fetch(`${url}/api/plugins/fake-mem-a`)).json() as { state: string }).state, 'started');
  assert.equal((await (await fetch(`${url}/api/plugins/fake-mem-b`)).json() as { state: string }).state, 'stopped');

  // Bare confirm: true without plan token must also return 409 rather than bypassing preview binding.
  const bareConfirm = await fetch(`${url}/api/plugins/fake-mem-b/switch`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'enable', confirm: true }),
  });
  assert.equal(bareConfirm.status, 409);

  // Confirming enable with the preview plan token switches B on and A off; skills, MCP tools, ops and PDL automatically swap.
  const enableB = await fetch(`${url}/api/plugins/fake-mem-b/switch`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'enable', confirm: true, plan: conflictBody.plan }),
  });
  assert.equal(enableB.status, 200);
  surface = await readSurface();
  assert.ok(!surface.pdl.includes('fake-mem-a'));
  assert.ok(surface.pdl.includes('fake-mem-b'));
  assert.ok(!surface.skills.includes('fake-mem-a-skill'));
  assert.ok(surface.skills.includes('fake-mem-b-skill'));
  assert.ok(!surface.tools.includes('fake_mem_a_ping'));
  assert.ok(surface.tools.includes('fake_mem_b_ping'));
  assert.equal(surface.pingA, 404);
  assert.equal(surface.pingB, 200);

  // Switching to a broken implementation rolls back to the previously active B.
  assert.equal((await fetch(`${url}/api/plugins/install`, directoryInstall(pkgBroken))).status, 200);
  const brokenPreview = await fetch(`${url}/api/plugins/fake-mem-broken/switch`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'enable' }),
  });
  assert.equal(brokenPreview.status, 409);
  const brokenPlan = (await brokenPreview.json() as { plan: string }).plan;
  const brokenSwitch = await fetch(`${url}/api/plugins/fake-mem-broken/switch`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'enable', confirm: true, plan: brokenPlan }),
  });
  assert.equal(brokenSwitch.status, 400);
  assert.match((await brokenSwitch.json() as { error: string }).error, /boom from fake-mem-broken/);
  assert.equal((await (await fetch(`${url}/api/plugins/fake-mem-b`)).json() as { state: string }).state, 'started');
  const brokenDetail = await (await fetch(`${url}/api/plugins/fake-mem-broken`)).json() as { state: string; error?: string; enabled?: boolean };
  assert.equal(brokenDetail.state, 'failed');
  assert.equal(brokenDetail.enabled, false);
  assert.match(brokenDetail.error ?? '', /boom from fake-mem-broken/);

  // Member approval flow surfaces the displaced plugin on the card and executes directly once approved.
  const entry = t.host.runtime.get('entry');
  const op = entry.ops().ops.find((item) => item.name === 'host.plugin_switch')!;
  const summary = op.approval!({ name: 'fake-mem-a', action: 'enable' }, {}, { member: ann, topicId: topic.id });
  assert.match(summary.risk ?? '', /Fake Mem B/);
  assert.match(summary.impact ?? '', /Fake Mem B/);
  const grant = op.grant!({ name: 'fake-mem-a', action: 'enable' });
  assert.equal(grant?.once, true);
  await entry.invoke('host.plugin_switch', { name: 'fake-mem-a', action: 'enable' }, {
    member: ann, topicId: topic.id, approved: 'owner', grant: grant!.key,
  });
  assert.equal((await (await fetch(`${url}/api/plugins/fake-mem-a`)).json() as { state: string }).state, 'started');
  assert.equal((await (await fetch(`${url}/api/plugins/fake-mem-b`)).json() as { state: string }).state, 'stopped');

  // Disabling A when built-in fts-tree and external B are available returns 409 naming built-in fts-tree as the fallback (built-in > other); confirming with plan performs the fallback.
  const disableA = await fetch(`${url}/api/plugins/fake-mem-a/switch`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'disable' }),
  });
  assert.equal(disableA.status, 409);
  const disableABody = await disableA.json() as { error: string; plan: string };
  assert.match(disableABody.error, /会改为启用「树结构检索」/);
  const disableAConfirm = await fetch(`${url}/api/plugins/fake-mem-a/switch`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'disable', confirm: true, plan: disableABody.plan }),
  });
  assert.equal(disableAConfirm.status, 200);
  assert.equal((await (await fetch(`${url}/api/plugins/fake-mem-a`)).json() as { state: string }).state, 'stopped');
  assert.equal((await (await fetch(`${url}/api/plugins/fts-tree`)).json() as { state: string }).state, 'started');
});

test('unique capability group enforces priority (enabled > built-in > other), uninstall fallback, and startup convergence', async (ctx) => {
  const builtinRoot = testDirectory('cap-builtins-');
  makeCapabilityPackage(join(builtinRoot, 'mem-builtin'), 'mem-builtin', { name: 'Built-in Mem', implements: ['memory'] });
  writeFileSync(join(builtinRoot, 'builtin.json'), JSON.stringify({
    installed: [{
      id: 'mem-builtin', version: '1.0.0', source: { kind: 'builtin', path: 'mem-builtin' }, installedAt: 0, updatedAt: 0,
    }],
  }));

  const extASrc = makeCapabilityPackage(testDirectory('mem-ext-a-'), 'mem-ext-a', { name: 'Ext Mem A', implements: ['memory'] });
  const extBSrc = makeCapabilityPackage(testDirectory('mem-ext-b-'), 'mem-ext-b', { name: 'Ext Mem B', implements: ['memory'] });

  const homeDir = testDirectory('cap-priority-home-');
  const boot = async (groups?: Record<string, CapabilityGroup>) => {
    const home = openHome(['--home', homeDir]);
    const runtime = new Runtime();
    const packages = pluginPackages(home, runtime, groups);
    for (const core of [pushPlugin, entryPlugin(home), configPlugin(home), packages.plugin]) await runtime.load(core);
    const problems = await packages.load([], builtinRoot);
    await runtime.finishStart(packages.recoverReadyFailures);
    return { home, runtime, problems, url: runtime.get('entry').url, stop: () => runtime.shutdown(true) };
  };

  let host = await boot();
  ctx.after(async () => { await host.stop().catch(() => {}); });
  const states = () => Object.fromEntries(host.runtime.list().filter((p) => p.name.startsWith('mem-')).map((p) => [p.name, p.state]));
  assert.deepEqual(states(), { 'mem-builtin': 'started' });

  // Install two external implementations: both start stopped while built-in stays active.
  assert.equal((await fetch(`${host.url}/api/plugins/install`, directoryInstall(extASrc))).status, 200);
  assert.equal((await fetch(`${host.url}/api/plugins/install`, directoryInstall(extBSrc))).status, 200);
  assert.deepEqual(states(), { 'mem-builtin': 'started', 'mem-ext-a': 'stopped', 'mem-ext-b': 'stopped' });

  // Switch to external B, then ask to disable B: prompt must choose built-in over external A (built-in > other).
  const enableBPreview = await fetch(`${host.url}/api/plugins/mem-ext-b/switch`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'enable' }),
  });
  assert.equal(enableBPreview.status, 409);
  const enableBPlan = (await enableBPreview.json() as { plan: string }).plan;
  assert.equal((await fetch(`${host.url}/api/plugins/mem-ext-b/switch`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'enable', confirm: true, plan: enableBPlan }),
  })).status, 200);
  assert.deepEqual(states(), { 'mem-builtin': 'stopped', 'mem-ext-a': 'stopped', 'mem-ext-b': 'started' });

  const disableB = await fetch(`${host.url}/api/plugins/mem-ext-b/switch`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'disable' }),
  });
  assert.equal(disableB.status, 409);
  assert.match((await disableB.json() as { error: string }).error, /会改为启用「Built-in Mem」/);

  // Uninstalling the active external B falls back automatically to built-in (built-in > other).
  const uninstallB = await fetch(`${host.url}/api/plugins/mem-ext-b`, { method: 'DELETE' });
  assert.equal(uninstallB.status, 200);
  assert.deepEqual(states(), { 'mem-builtin': 'started', 'mem-ext-a': 'stopped' });

  // Startup convergence A: both built-in and external A enabled in settings.json -> converges to built-in.
  await host.stop();
  writeFileSync(join(homeDir, 'settings.json'), JSON.stringify({ 'plugins.disabled': [] }));
  host = await boot();
  assert.deepEqual(states(), { 'mem-builtin': 'started', 'mem-ext-a': 'stopped' });
  assert.ok(host.runtime.get('config').get<string[]>('settings', 'plugins.disabled').includes('mem-ext-a'));

  // Startup convergence B: only external A enabled -> respects enabled > built-in.
  await host.stop();
  writeFileSync(join(homeDir, 'settings.json'), JSON.stringify({ 'plugins.disabled': ['mem-builtin'] }));
  host = await boot();
  assert.deepEqual(states(), { 'mem-builtin': 'stopped', 'mem-ext-a': 'started' });

  // Startup convergence C: all disabled -> automatically activates built-in (built-in > other).
  await host.stop();
  writeFileSync(join(homeDir, 'settings.json'), JSON.stringify({ 'plugins.disabled': ['mem-builtin', 'mem-ext-a'] }));
  host = await boot();
  assert.deepEqual(states(), { 'mem-builtin': 'started', 'mem-ext-a': 'stopped' });
  assert.deepEqual(host.runtime.get('config').get<string[]>('settings', 'plugins.disabled'), ['mem-ext-a']);

  // Startup convergence D: selected winner fails to start -> falls back to next candidate in priority order.
  await host.stop();
  writeFileSync(join(homeDir, 'plugins', 'mem-ext-a', 'index.mjs'), 'export default { name: "mem-ext-a", start() { throw new Error("boot boom"); } };\n');
  writeFileSync(join(homeDir, 'settings.json'), JSON.stringify({ 'plugins.disabled': ['mem-builtin'] }));
  host = await boot();
  assert.deepEqual(states(), { 'mem-builtin': 'started', 'mem-ext-a': 'failed' });
  assert.deepEqual(host.runtime.get('config').get<string[]>('settings', 'plugins.disabled'), ['mem-ext-a']);
  assert.equal(host.runtime.list().find((p) => p.name === 'mem-ext-a')?.error, 'boot boom');

  // This boot reports the failure. The persisted fallback keeps A off at the next boot.
  await host.stop();
  host = await boot();
  assert.deepEqual(states(), { 'mem-builtin': 'started', 'mem-ext-a': 'stopped' });
});

test('multiple capability group allows concurrent implementations without conflict prompts or forced fallback', async (ctx) => {
  const customGroups: Record<string, CapabilityGroup> = {
    connectors: { id: 'connectors', cardinality: 'multiple', title: '连接器' },
  };
  const builtinRoot = testDirectory('multi-builtins-');
  writeFileSync(join(builtinRoot, 'builtin.json'), JSON.stringify({ installed: [] }));
  const srcA = makeCapabilityPackage(testDirectory('multi-a-'), 'multi-a', { name: 'Multi A', implements: ['connectors'] });
  const srcB = makeCapabilityPackage(testDirectory('multi-b-'), 'multi-b', { name: 'Multi B', implements: ['connectors'] });

  const homeDir = testDirectory('multi-home-');
  const boot = async () => {
    const home = openHome(['--home', homeDir]);
    const runtime = new Runtime();
    const packages = pluginPackages(home, runtime, customGroups);
    for (const core of [pushPlugin, entryPlugin(home), configPlugin(home), packages.plugin]) await runtime.load(core);
    await packages.load([], builtinRoot);
    await runtime.finishStart(packages.recoverReadyFailures);
    return { runtime, url: runtime.get('entry').url, stop: () => runtime.shutdown(true) };
  };

  let host = await boot();
  ctx.after(async () => { await host.stop().catch(() => {}); });
  const states = () => Object.fromEntries(host.runtime.list().filter((p) => p.name.startsWith('multi-')).map((p) => [p.name, p.state]));

  assert.equal((await fetch(`${host.url}/api/plugins/install`, directoryInstall(srcA))).status, 200);
  assert.equal((await fetch(`${host.url}/api/plugins/install`, directoryInstall(srcB))).status, 200);
  assert.deepEqual(states(), { 'multi-a': 'started', 'multi-b': 'started' });

  // Disabling one or both succeeds directly with 200 (no 409 conflict and no forced fallback).
  assert.equal((await fetch(`${host.url}/api/plugins/multi-a/switch`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'disable' }),
  })).status, 200);
  assert.equal((await fetch(`${host.url}/api/plugins/multi-b/switch`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'disable' }),
  })).status, 200);
  assert.deepEqual(states(), { 'multi-a': 'stopped', 'multi-b': 'stopped' });

  // Restart preserves both disabled (no forced convergence for multiple groups).
  await host.stop();
  host = await boot();
  assert.deepEqual(states(), { 'multi-a': 'stopped', 'multi-b': 'stopped' });
});

test('ctx.implement enforces plugin.yaml implements and unique cardinality across built-in groups', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  const url = t.host.url;

  // Built-in plugins implement their declared capability groups via ctx.implement.
  assert.equal(t.host.runtime.implementation('permission-prompt')?.plugin, 'cards');
  assert.ok(t.host.runtime.implementations('model-family').some((e) => e.plugin === 'model-profiles'));
  assert.ok(t.host.runtime.implementations('viewer').some((e) => e.plugin === 'works'));
  assert.ok(t.host.runtime.implementations('adapter').some((e) => e.plugin === 'adapter-codex'));

  // A disk-loaded package calling ctx.implement without declaring implements in plugin.yaml fails to start.
  const undeclaredDir = testDirectory('cap-undeclared-');
  writeFileSync(join(undeclaredDir, 'plugin.yaml'), 'pluginId: undeclared-adapter\nname: Undeclared Adapter\n');
  writeFileSync(join(undeclaredDir, 'index.mjs'), `export default {
    name: 'undeclared-adapter',
    start(ctx) {
      ctx.implement('adapter', { name: 'undeclared', adapter: { title: 'x', applies: { tools: 'live', prompt: 'live', model: 'live', options: 'live' }, open() { throw new Error('unused'); } } });
    },
  };\n`);
  const undeclaredRes = await fetch(`${url}/api/plugins/install`, directoryInstall(undeclaredDir));
  assert.equal(undeclaredRes.status, 200);
  const undeclaredInfo = await undeclaredRes.json() as { state: string; error?: string };
  assert.equal(undeclaredInfo.state, 'failed');
  assert.match(undeclaredInfo.error ?? '', /未在 plugin\.yaml 中声明 implements: \[adapter\]/);

  // A second plugin attempting to implement an already-active unique group fails at runtime.
  await t.host.runtime.load({
    name: 'dup-permission-prompt',
    start(pctx) {
      pctx.implement('permission-prompt', () => true);
    },
  });
  const dupInfo = t.host.runtime.list().find((p) => p.name === 'dup-permission-prompt');
  assert.equal(dupInfo?.state, 'failed');
  assert.match(dupInfo?.error ?? '', /能力组「permission-prompt」同一时刻只能有一个实现.*cards/);

  // Installing an external permission-prompt plugin stays stopped until confirmed, then swaps with foundation cards cleanly.
  const extPromptDir = testDirectory('ext-perm-prompt-');
  writeFileSync(join(extPromptDir, 'plugin.yaml'), 'pluginId: ext-perm-prompt\nname: Ext Perm Prompt\nimplements: [permission-prompt]\n');
  writeFileSync(join(extPromptDir, 'index.mjs'), `export default {
    name: 'ext-perm-prompt',
    start(ctx) {
      ctx.implement('permission-prompt', () => true);
    },
  };\n`);
  const installExt = await fetch(`${url}/api/plugins/install`, directoryInstall(extPromptDir));
  assert.equal(installExt.status, 200);
  assert.equal((await installExt.json() as { state: string }).state, 'stopped');
  assert.equal(t.host.runtime.implementation('permission-prompt')?.plugin, 'cards');

  const conflictPrompt = await fetch(`${url}/api/plugins/ext-perm-prompt/switch`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'enable' }),
  });
  assert.equal(conflictPrompt.status, 409);
  const enablePlan = (await conflictPrompt.json() as { plan: string }).plan;

  const enableExt = await fetch(`${url}/api/plugins/ext-perm-prompt/switch`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'enable', confirm: true, plan: enablePlan }),
  });
  assert.equal(enableExt.status, 200);
  assert.equal(t.host.runtime.implementation('permission-prompt')?.plugin, 'ext-perm-prompt');

  const disablePreview = await fetch(`${url}/api/plugins/ext-perm-prompt/switch`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'disable' }),
  });
  assert.equal(disablePreview.status, 409);
  const disablePlan = (await disablePreview.json() as { plan: string }).plan;
  const disableExt = await fetch(`${url}/api/plugins/ext-perm-prompt/switch`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'disable', confirm: true, plan: disablePlan }),
  });
  assert.equal(disableExt.status, 200);
  assert.equal(t.host.runtime.implementation('permission-prompt')?.plugin, 'cards');
});

test('unique capability group preserves live registrations across dual-group switch, failed-first install, empty provider, replace, reload failure, and standby confirmation', async (ctx) => {
  const providers = (t: Awaited<ReturnType<typeof testHost>>, group: 'memory' | 'permission-prompt') =>
    t.host.runtime.implementations(group).map((entry) => entry.plugin);
  const confirmSwitch = async (url: string, id: string, action: 'enable' | 'disable') => {
    const preview = await fetch(`${url}/api/plugins/${id}/switch`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action }),
    });
    if (preview.status !== 409) return preview;
    const { plan } = await preview.json() as { plan?: string };
    assert.ok(plan);
    return fetch(`${url}/api/plugins/${id}/switch`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action, confirm: true, plan }),
    });
  };

  // 1. Dual-group plugin displaced by a single-group plugin must restore the vacated permission-prompt group (cards) and name both effects in 409 & grant.
  {
    const t = await testHost();
    ctx.after(() => t.close());
    const url = t.host.url;
    const dualPkg = makeCapabilityPackage(testDirectory('cap-dual-'), 'cap-dual', { name: 'Dual', implements: ['permission-prompt', 'memory'] });
    const memBPkg = makeCapabilityPackage(testDirectory('cap-memb-'), 'cap-memb', { name: 'Mem B', implements: ['memory'] });
    assert.equal((await fetch(`${url}/api/plugins/install`, directoryInstall(dualPkg))).status, 200);
    assert.equal((await confirmSwitch(url, 'cap-dual', 'enable')).status, 200);
    assert.deepEqual(providers(t, 'permission-prompt'), ['cap-dual']);
    assert.deepEqual(providers(t, 'memory'), ['cap-dual']);

    assert.equal((await fetch(`${url}/api/plugins/install`, directoryInstall(memBPkg))).status, 200);
    const preview = await fetch(`${url}/api/plugins/cap-memb/switch`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'enable' }),
    });
    assert.equal(preview.status, 409);
    const previewBody = await preview.json() as { error: string; plan: string };
    assert.match(previewBody.error, /Dual/);
    assert.match(previewBody.error, /卡片/);
    const op = t.host.runtime.get('entry').ops().ops.find((item) => item.name === 'host.plugin_switch')!;
    const grant = op.grant!({ name: 'cap-memb', action: 'enable' });
    assert.match(grant?.label ?? '', /cap-dual/);
    assert.match(grant?.label ?? '', /cards/);

    assert.equal((await fetch(`${url}/api/plugins/cap-memb/switch`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'enable', confirm: true, plan: previewBody.plan }),
    })).status, 200);
    assert.deepEqual(providers(t, 'memory'), ['cap-memb']);
    assert.deepEqual(providers(t, 'permission-prompt'), ['cards']);
  }

  const bootEmptyMemory = async (opts?: { home?: string; withCards?: boolean; extra?: { name: string; start(ctx: never): void }[] }) => {
    const builtinRoot = testDirectory('cap-empty-builtins-');
    const installed: { id: string; version: string; source: { kind: 'builtin'; path: string }; installedAt: number; updatedAt: number }[] = [];
    if (opts?.withCards) {
      makeCapabilityPackage(join(builtinRoot, 'cards'), 'cards', { name: 'Cards', implements: ['permission-prompt'] });
      installed.push({ id: 'cards', version: '1.0.0', source: { kind: 'builtin', path: 'cards' }, installedAt: 0, updatedAt: 0 });
    }
    writeFileSync(join(builtinRoot, 'builtin.json'), JSON.stringify({ installed }));
    const homeDir = opts?.home ?? testDirectory('cap-empty-home-');
    const home = openHome(['--home', homeDir]);
    const runtime = new Runtime();
    const packages = pluginPackages(home, runtime);
    for (const core of [pushPlugin, entryPlugin(home), configPlugin(home), packages.plugin]) await runtime.load(core);
    for (const extra of opts?.extra ?? []) await runtime.load(extra as never);
    await packages.load([], builtinRoot);
    await runtime.finishStart(packages.recoverReadyFailures);
    return {
      home: homeDir,
      config: configOwnership(runtime.get('config')),
      host: { runtime, url: runtime.get('entry').url },
      close: () => runtime.shutdown(true),
    };
  };

  // 2. Installing a healthy plugin when the first plugin failed to start activates the healthy plugin instead of keeping it stopped.
  {
    const t = await bootEmptyMemory();
    ctx.after(() => t.close());
    const url = t.host.url;
    const brokenA = makeCapabilityPackage(testDirectory('cap-ff-a-'), 'cap-ff-a', { implements: ['memory'], failStart: true });
    const goodB = makeCapabilityPackage(testDirectory('cap-ff-b-'), 'cap-ff-b', { implements: ['memory'] });
    assert.equal((await fetch(`${url}/api/plugins/install`, directoryInstall(brokenA))).status, 200);
    assert.deepEqual(providers(t as never, 'memory'), []);
    assert.equal((await (await fetch(`${url}/api/plugins/cap-ff-a`)).json() as { enabled: boolean }).enabled, true);
    assert.equal((await fetch(`${url}/api/plugins/install`, directoryInstall(goodB))).status, 200);
    assert.deepEqual(providers(t as never, 'memory'), ['cap-ff-b']);
    assert.ok(t.config.get<string[]>('settings', 'plugins.disabled').includes('cap-ff-a'));
    const failedA = await (await fetch(`${url}/api/plugins/cap-ff-a`)).json() as { state: string; enabled: boolean; error?: string };
    assert.equal(failedA.state, 'failed');
    assert.equal(failedA.enabled, false);
    assert.match(failedA.error ?? '', /boom from cap-ff-a/);
  }

  // 3. A plugin that declares a unique group in plugin.yaml without calling ctx.implement fails to start and rolls back to cards.
  {
    const t = await testHost();
    ctx.after(() => t.close());
    const url = t.host.url;
    const emptyPkg = makeCapabilityPackage(testDirectory('cap-empty-'), 'cap-empty', { implements: ['permission-prompt'], omitImplement: true });
    assert.equal((await fetch(`${url}/api/plugins/install`, directoryInstall(emptyPkg))).status, 200);
    const switchRes = await confirmSwitch(url, 'cap-empty', 'enable');
    assert.equal(switchRes.status, 400);
    assert.match((await switchRes.json() as { error: string }).error, /启动时未登记实现/);
    assert.deepEqual(providers(t, 'permission-prompt'), ['cards']);
  }

  // 4. Overwriting an active unique-group provider with a version that removes the group activates the standby peer.
  {
    const t = await bootEmptyMemory();
    ctx.after(() => t.close());
    const url = t.host.url;
    const pkgA = makeCapabilityPackage(testDirectory('cap-rep-a-'), 'cap-rep-a', { implements: ['memory'] });
    const pkgB = makeCapabilityPackage(testDirectory('cap-rep-b-'), 'cap-rep-b', { implements: ['memory'] });
    const pkgAPlain = makeCapabilityPackage(testDirectory('cap-rep-a2-'), 'cap-rep-a', { implements: [] });
    assert.equal((await fetch(`${url}/api/plugins/install`, directoryInstall(pkgA))).status, 200);
    assert.equal((await fetch(`${url}/api/plugins/install`, directoryInstall(pkgB))).status, 200);
    assert.deepEqual(providers(t as never, 'memory'), ['cap-rep-a']);
    assert.equal((await fetch(`${url}/api/plugins/install`, directoryInstall(pkgAPlain, true))).status, 200);
    assert.deepEqual(providers(t as never, 'memory'), ['cap-rep-b']);
  }

  // 5. Reloading an active unique-group provider that fails to start activates a healthy standby peer so the group is never left empty.
  {
    const t = await bootEmptyMemory();
    ctx.after(() => t.close());
    const url = t.host.url;
    const pkgA = makeCapabilityPackage(testDirectory('cap-rld-a-'), 'cap-rld-a', { implements: ['memory'] });
    const pkgB = makeCapabilityPackage(testDirectory('cap-rld-b-'), 'cap-rld-b', { implements: ['memory'] });
    assert.equal((await fetch(`${url}/api/plugins/install`, directoryInstall(pkgA))).status, 200);
    assert.equal((await fetch(`${url}/api/plugins/install`, directoryInstall(pkgB))).status, 200);
    writeFileSync(join(t.home, 'plugins', 'cap-rld-a', 'index.mjs'), "export default { name: 'cap-rld-a', start() { throw new Error('reload boom'); } };\n");
    const reloadRes = await fetch(`${url}/api/plugins/cap-rld-a/reload`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.equal(reloadRes.status, 200);
    assert.deepEqual(providers(t as never, 'memory'), ['cap-rld-b']);
  }

  // 6. Disabling A when announced standby B fails must roll back to A instead of silently enabling C; next preview proposes C for explicit confirmation.
  {
    const t = await bootEmptyMemory();
    ctx.after(() => t.close());
    const url = t.host.url;
    const pkgA = makeCapabilityPackage(testDirectory('cap-sb-a-'), 'cap-sb-a', { name: 'Standby A', implements: ['memory'] });
    const pkgB = makeCapabilityPackage(testDirectory('cap-sb-b-'), 'cap-sb-b', { name: 'Standby B', implements: ['memory'], failStart: true });
    const pkgC = makeCapabilityPackage(testDirectory('cap-sb-c-'), 'cap-sb-c', { name: 'Standby C', implements: ['memory'] });
    assert.equal((await fetch(`${url}/api/plugins/install`, directoryInstall(pkgA))).status, 200);
    assert.equal((await fetch(`${url}/api/plugins/install`, directoryInstall(pkgB))).status, 200);
    assert.equal((await fetch(`${url}/api/plugins/install`, directoryInstall(pkgC))).status, 200);

    const preview1 = await fetch(`${url}/api/plugins/cap-sb-a/switch`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'disable' }),
    });
    assert.equal(preview1.status, 409);
    const p1Body = await preview1.json() as { error: string; plan: string };
    assert.match(p1Body.error, /Standby B/);

    // Confirming B fails and keeps A active rather than silently activating C.
    const confirm1 = await fetch(`${url}/api/plugins/cap-sb-a/switch`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'disable', confirm: true, plan: p1Body.plan }),
    });
    assert.equal(confirm1.status, 400);
    assert.match((await confirm1.json() as { error: string }).error, /Standby B.*boom from cap-sb-b.*Standby A/);
    assert.deepEqual(providers(t as never, 'memory'), ['cap-sb-a']);

    // Now that B is known failed, the next disable preview names C and confirming with its plan switches cleanly to C.
    const preview2 = await fetch(`${url}/api/plugins/cap-sb-a/switch`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'disable' }),
    });
    assert.equal(preview2.status, 409);
    const p2Body = await preview2.json() as { error: string; plan: string };
    assert.match(p2Body.error, /Standby C/);

    const confirm2 = await fetch(`${url}/api/plugins/cap-sb-a/switch`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'disable', confirm: true, plan: p2Body.plan }),
    });
    assert.equal(confirm2.status, 200);
    assert.deepEqual(providers(t as never, 'memory'), ['cap-sb-c']);
  }

  // 7. Overwriting the sole provider (external or built-in cards) with a broken package rolls back and preserves the working implementation.
  {
    const tEmpty = await bootEmptyMemory();
    ctx.after(() => tEmpty.close());
    const pkgA = makeCapabilityPackage(testDirectory('cap-sole-a-'), 'cap-sole-a', { implements: ['memory'] });
    const pkgABroken = makeCapabilityPackage(testDirectory('cap-sole-a-bad-'), 'cap-sole-a', { implements: ['memory'], failStart: true });
    assert.equal((await fetch(`${tEmpty.host.url}/api/plugins/install`, directoryInstall(pkgA))).status, 200);
    assert.deepEqual(providers(tEmpty as never, 'memory'), ['cap-sole-a']);
    assert.equal((await fetch(`${tEmpty.host.url}/api/plugins/install`, directoryInstall(pkgABroken, true))).status, 400);
    assert.deepEqual(providers(tEmpty as never, 'memory'), ['cap-sole-a']);

    const t = await testHost();
    ctx.after(() => t.close());
    const url = t.host.url;
    const badCards = makeCapabilityPackage(testDirectory('cap-bad-cards-'), 'cards', { implements: ['permission-prompt'], failStart: true });
    assert.equal((await fetch(`${url}/api/plugins/install`, directoryInstall(badCards, true))).status, 400);
    assert.deepEqual(providers(t, 'permission-prompt'), ['cards']);
  }

  // 8. Restoring a multi-group built-in override promotes available standbys for groups dropped by the bundled version.
  {
    const builtinRoot = testDirectory('cap-restore-builtins-');
    makeCapabilityPackage(join(builtinRoot, 'cards'), 'cards', { name: 'Cards', implements: ['permission-prompt'] });
    writeFileSync(join(builtinRoot, 'builtin.json'), JSON.stringify({
      installed: [{ id: 'cards', version: '1.0.0', source: { kind: 'builtin', path: 'cards' }, installedAt: 0, updatedAt: 0 }],
    }));
    const homeDir = testDirectory('cap-restore-home-');
    const home = openHome(['--home', homeDir]);
    const runtime = new Runtime();
    const packages = pluginPackages(home, runtime);
    for (const core of [pushPlugin, entryPlugin(home), configPlugin(home), packages.plugin]) await runtime.load(core);
    await packages.load([], builtinRoot);
    await runtime.finishStart(packages.recoverReadyFailures);
    ctx.after(() => runtime.shutdown(true));
    const url = runtime.get('entry').url;
    const t = { host: { runtime } };
    const dualCards = makeCapabilityPackage(testDirectory('cap-dual-cards-'), 'cards', { implements: ['permission-prompt', 'memory'] });
    const memB = makeCapabilityPackage(testDirectory('cap-restore-b-'), 'cap-restore-b', { implements: ['memory'] });
    assert.equal((await fetch(`${url}/api/plugins/install`, directoryInstall(dualCards, true))).status, 200);
    assert.equal((await fetch(`${url}/api/plugins/install`, directoryInstall(memB))).status, 200);
    assert.deepEqual(providers(t as never, 'memory'), ['cards']);
    assert.equal((await fetch(`${url}/api/plugins/cards`, { method: 'DELETE' })).status, 200);
    assert.deepEqual(providers(t as never, 'permission-prompt'), ['cards']);
    assert.deepEqual(providers(t as never, 'memory'), ['cap-restore-b']);
  }

  // 9. Rebooting while a conflicting multi-group plugin is stopped keeps it stopped instead of colliding with cards.
  {
    const t = await testHost();
    const home = t.home;
    const dualPkg = makeCapabilityPackage(testDirectory('cap-reboot-dual-'), 'cap-reboot-dual', { implements: ['memory', 'permission-prompt'] });
    assert.equal((await fetch(`${t.host.url}/api/plugins/install`, directoryInstall(dualPkg))).status, 200);
    assert.equal(t.host.runtime.list().find((p) => p.name === 'cap-reboot-dual')?.state, 'stopped');
    await t.close(true);
    const rebooted = await testHost(home);
    ctx.after(() => rebooted.close());
    assert.equal(rebooted.host.runtime.list().find((p) => p.name === 'cap-reboot-dual')?.state, 'stopped');
    assert.deepEqual(providers(rebooted, 'permission-prompt'), ['cards']);
  }

  // 10. A stopped standby whose manifest drops the group on disk cannot take over; the active provider stays live.
  {
    const t = await bootEmptyMemory();
    ctx.after(() => t.close());
    const url = t.host.url;
    const pkgA = makeCapabilityPackage(testDirectory('cap-drift-a-'), 'cap-drift-a', { implements: ['memory'] });
    const pkgB = makeCapabilityPackage(testDirectory('cap-drift-b-'), 'cap-drift-b', { implements: ['memory'] });
    assert.equal((await fetch(`${url}/api/plugins/install`, directoryInstall(pkgA))).status, 200);
    assert.equal((await fetch(`${url}/api/plugins/install`, directoryInstall(pkgB))).status, 200);
    writeFileSync(join(t.home, 'plugins', 'cap-drift-b', 'plugin.yaml'), 'pluginId: cap-drift-b\nname: cap-drift-b\n');
    writeFileSync(join(t.home, 'plugins', 'cap-drift-b', 'index.mjs'), "export default { name: 'cap-drift-b', start() {} };\n");
    const confirmRes = await confirmSwitch(url, 'cap-drift-a', 'disable');
    assert.equal(confirmRes.status, 400);
    assert.deepEqual(providers(t as never, 'memory'), ['cap-drift-a']);
    assert.equal(t.host.runtime.list().find((p) => p.name === 'cap-drift-b')?.state, 'stopped');
  }

  // 11. If persisting plugins.json fails after promoting a standby on replace, rollback stops the promoted standby before restoring the original provider.
  {
    const t = await bootEmptyMemory();
    ctx.after(() => t.close());
    const url = t.host.url;
    const pkgA = makeCapabilityPackage(testDirectory('cap-idx-a-'), 'cap-idx-a', { implements: ['memory'] });
    const pkgB = makeCapabilityPackage(testDirectory('cap-idx-b-'), 'cap-idx-b', { implements: ['memory'] });
    const pkgAPlain = makeCapabilityPackage(testDirectory('cap-idx-a2-'), 'cap-idx-a', { implements: [] });
    assert.equal((await fetch(`${url}/api/plugins/install`, directoryInstall(pkgA))).status, 200);
    assert.equal((await fetch(`${url}/api/plugins/install`, directoryInstall(pkgB))).status, 200);
    const indexPath = join(t.home, 'plugins.json');
    const savedIndex = `${indexPath}.saved`;
    await renamePath(indexPath, savedIndex);
    mkdirSync(indexPath);
    try {
      const failRes = await fetch(`${url}/api/plugins/install`, directoryInstall(pkgAPlain, true));
      assert.equal(failRes.status, 500);
      assert.deepEqual(providers(t as never, 'memory'), ['cap-idx-a']);
      assert.equal(t.host.runtime.list().find((p) => p.name === 'cap-idx-a')?.state, 'started');
      assert.equal(t.host.runtime.list().find((p) => p.name === 'cap-idx-b')?.state, 'stopped');
      assert.ok(t.config.get<string[]>('settings', 'plugins.disabled').includes('cap-idx-b'));
    } finally {
      await removePath(indexPath, { recursive: true, force: true });
      await renamePath(savedIndex, indexPath);
    }
  }

  // 12. Automatic recovery skips a stopped standby whose disk manifest dropped the required group and promotes the next healthy candidate.
  {
    const updateOnDisk = (home: string, id: string, groups: string[]) => {
      const dir = join(home, 'plugins', id);
      writeFileSync(join(dir, 'plugin.yaml'), `pluginId: ${id}\nname: ${id}\n${groups.length ? `implements: [${groups.join(', ')}]\n` : ''}`);
      const stmts = groups.map((g) => `ctx.implement(${JSON.stringify(g)}, ${g === 'permission-prompt' ? '() => true' : `{ id: ${JSON.stringify(id)} }`});`).join('\n');
      writeFileSync(join(dir, 'index.mjs'), `export default { name: ${JSON.stringify(id)}, start(ctx) { ${stmts} } };\n`);
    };

    for (const action of ['uninstall', 'reload', 'replace', 'restore'] as const) {
      const t = await bootEmptyMemory({ withCards: action === 'restore' });
      ctx.after(() => t.close());
      const url = t.host.url;
      const provider = action === 'restore' ? 'cards' : 'cap-ob-a';
      if (action === 'restore') {
        assert.equal((await fetch(`${url}/api/plugins/install`, directoryInstall(makeCapabilityPackage(testDirectory('cap-ob-cards-'), 'cards', { implements: ['permission-prompt', 'memory'] }), true))).status, 200);
      } else {
        assert.equal((await fetch(`${url}/api/plugins/install`, directoryInstall(makeCapabilityPackage(testDirectory('cap-ob-a-'), 'cap-ob-a', { implements: ['memory'] })))).status, 200);
      }
      assert.equal((await fetch(`${url}/api/plugins/install`, directoryInstall(makeCapabilityPackage(testDirectory('cap-ob-b-'), 'cap-ob-b', { implements: ['memory'] })))).status, 200);
      assert.equal((await fetch(`${url}/api/plugins/install`, directoryInstall(makeCapabilityPackage(testDirectory('cap-ob-c-'), 'cap-ob-c', { implements: ['memory'] })))).status, 200);
      updateOnDisk(t.home, 'cap-ob-b', []);
      if (action === 'uninstall' || action === 'restore') {
        assert.equal((await fetch(`${url}/api/plugins/${provider}`, { method: 'DELETE' })).status, 200);
      } else if (action === 'reload') {
        writeFileSync(join(t.home, 'plugins', 'cap-ob-a', 'index.mjs'), "export default { name: 'cap-ob-a', start() { throw new Error('reload fail'); } };\n");
        assert.equal((await fetch(`${url}/api/plugins/cap-ob-a/reload`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status, 200);
      } else {
        assert.equal((await fetch(`${url}/api/plugins/install`, directoryInstall(makeCapabilityPackage(testDirectory('cap-ob-a2-'), 'cap-ob-a', { implements: [] }), true))).status, 200);
      }
      assert.deepEqual(providers(t as never, 'memory'), ['cap-ob-c']);
      assert.notEqual(t.host.runtime.list().find((p) => p.name === 'cap-ob-b')?.state, 'started');
    }

    // 13. Overlapping dual-group pair: if stopped B drops permission-prompt on disk, both enable B and disable A roll back to preserve both groups on A.
    for (const action of ['enable', 'disable'] as const) {
      const t = await bootEmptyMemory({ withCards: true });
      ctx.after(() => t.close());
      const url = t.host.url;
      assert.equal((await fetch(`${url}/api/plugins/install`, directoryInstall(makeCapabilityPackage(testDirectory('cap-ov-a-'), 'cap-ov-a', { implements: ['memory', 'permission-prompt'] })))).status, 200);
      assert.equal((await confirmSwitch(url, 'cap-ov-a', 'enable')).status, 200);
      assert.equal((await fetch(`${url}/api/plugins/install`, directoryInstall(makeCapabilityPackage(testDirectory('cap-ov-b-'), 'cap-ov-b', { implements: ['memory', 'permission-prompt'] })))).status, 200);
      updateOnDisk(t.home, 'cap-ov-b', ['memory']);
      const target = action === 'enable' ? 'cap-ov-b' : 'cap-ov-a';
      const switchRes = await confirmSwitch(url, target, action);
      assert.equal(switchRes.status, 400);
      assert.deepEqual(providers(t as never, 'memory'), ['cap-ov-a']);
      assert.deepEqual(providers(t as never, 'permission-prompt'), ['cap-ov-a']);
    }
  }

  // 10. Server-issued plan tokens prevent stale confirmations from silently executing a different switch plan.
  {
    const t = await bootEmptyMemory();
    ctx.after(() => t.close());
    const url = t.host.url;
    assert.equal((await fetch(`${url}/api/plugins/install`, directoryInstall(makeCapabilityPackage(testDirectory('cap-tok-a-'), 'cap-tok-a', { implements: ['memory'] })))).status, 200);
    assert.equal((await fetch(`${url}/api/plugins/install`, directoryInstall(makeCapabilityPackage(testDirectory('cap-tok-b-'), 'cap-tok-b', { implements: ['memory'], failStart: true })))).status, 200);
    assert.equal((await fetch(`${url}/api/plugins/install`, directoryInstall(makeCapabilityPackage(testDirectory('cap-tok-c-'), 'cap-tok-c', { implements: ['memory'] })))).status, 200);

    const preview1 = await fetch(`${url}/api/plugins/cap-tok-a/switch`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'disable' }),
    });
    assert.equal(preview1.status, 409);
    const p1 = await preview1.json() as { error: string; plan?: string };
    assert.match(p1.error, /cap-tok-b/);
    assert.ok(p1.plan);

    // First confirm fails on B -> rolls back to A and consumes p1.plan.
    const fail1 = await fetch(`${url}/api/plugins/cap-tok-a/switch`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'disable', confirm: true, plan: p1.plan }),
    });
    assert.equal(fail1.status, 400);
    assert.deepEqual(providers(t as never, 'memory'), ['cap-tok-a']);

    // Reusing the same stale plan token MUST NOT silently promote C; it returns 409 naming C with a fresh token.
    const retryStale = await fetch(`${url}/api/plugins/cap-tok-a/switch`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'disable', confirm: true, plan: p1.plan }),
    });
    assert.equal(retryStale.status, 409);
    const p2 = await retryStale.json() as { error: string; plan?: string };
    assert.match(p2.error, /cap-tok-c/);
    assert.ok(p2.plan && p2.plan !== p1.plan);
    assert.deepEqual(providers(t as never, 'memory'), ['cap-tok-a']);

    // Confirming with the fresh plan token succeeds and switches to C.
    const ok2 = await fetch(`${url}/api/plugins/cap-tok-a/switch`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'disable', confirm: true, plan: p2.plan }),
    });
    assert.equal(ok2.status, 200);
    assert.deepEqual(providers(t as never, 'memory'), ['cap-tok-c']);
  }

  // 11. Auto-recovery preserves failed standby state & error text so healthy D outranks failed B on next switch.
  {
    const t = await bootEmptyMemory();
    ctx.after(() => t.close());
    const url = t.host.url;
    assert.equal((await fetch(`${url}/api/plugins/install`, directoryInstall(makeCapabilityPackage(testDirectory('cap-fb-a-'), 'cap-fb-a', { implements: ['memory'] })))).status, 200);
    assert.equal((await fetch(`${url}/api/plugins/install`, directoryInstall(makeCapabilityPackage(testDirectory('cap-fb-b-'), 'cap-fb-b', { implements: ['memory'], failStart: true })))).status, 200);
    assert.equal((await fetch(`${url}/api/plugins/install`, directoryInstall(makeCapabilityPackage(testDirectory('cap-fb-c-'), 'cap-fb-c', { implements: ['memory'] })))).status, 200);
    assert.equal((await fetch(`${url}/api/plugins/install`, directoryInstall(makeCapabilityPackage(testDirectory('cap-fb-d-'), 'cap-fb-d', { implements: ['memory'] })))).status, 200);

    assert.equal((await fetch(`${url}/api/plugins/cap-fb-a`, { method: 'DELETE' })).status, 200);
    assert.deepEqual(providers(t as never, 'memory'), ['cap-fb-c']);
    const failedB = await (await fetch(`${url}/api/plugins/cap-fb-b`)).json() as { state: string; error?: string; enabled: boolean };
    assert.equal(failedB.state, 'failed');
    assert.equal(failedB.enabled, false);
    assert.match(failedB.error ?? '', /boom from cap-fb-b/);

    const nextDisable = await fetch(`${url}/api/plugins/cap-fb-c/switch`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'disable' }),
    });
    assert.equal(nextDisable.status, 409);
    assert.match((await nextDisable.json() as { error: string }).error, /cap-fb-d/);
  }

  // 12. Dual-group startup convergence disables competitors across every owned group regardless of install order.
  for (const order of [['cap-boot-a', 'cap-boot-b'], ['cap-boot-b', 'cap-boot-a']] as const) {
    const t = await bootEmptyMemory({ withCards: true });
    const url = t.host.url;
    for (const id of order) {
      const groups = id === 'cap-boot-a' ? ['memory', 'permission-prompt'] : ['memory'];
      assert.equal((await fetch(`${url}/api/plugins/install`, directoryInstall(makeCapabilityPackage(testDirectory(`${id}-`), id, { implements: groups })))).status, 200);
    }
    assert.equal((await confirmSwitch(url, 'cap-boot-a', 'enable')).status, 200);
    await t.close();
    writeFileSync(join(t.home, 'settings.json'), JSON.stringify({ 'plugins.disabled': ['cards'] }));
    const rebooted = await bootEmptyMemory({ home: t.home, withCards: true });
    ctx.after(() => rebooted.close());
    assert.deepEqual(providers(rebooted as never, 'memory'), ['cap-boot-a']);
    assert.deepEqual(providers(rebooted as never, 'permission-prompt'), ['cap-boot-a']);
    const states = Object.fromEntries(rebooted.host.runtime.list()
      .filter((p) => ['cards', 'cap-boot-a', 'cap-boot-b'].includes(p.name))
      .map((p) => [p.name, p.state]));
    assert.deepEqual(states, { 'cap-boot-a': 'started', 'cap-boot-b': 'stopped', cards: 'stopped' });
    assert.ok(rebooted.config.get<string[]>('settings', 'plugins.disabled').includes('cap-boot-b'));
  }

  // 13. Uninstall verifies standby handover and config persistence before removing the original package.
  {
    const t = await bootEmptyMemory();
    ctx.after(() => t.close());
    const url = t.host.url;
    assert.equal((await fetch(`${url}/api/plugins/install`, directoryInstall(makeCapabilityPackage(testDirectory('cap-un-a-'), 'cap-un-a', { implements: ['memory'] })))).status, 200);
    assert.equal((await fetch(`${url}/api/plugins/install`, directoryInstall(makeCapabilityPackage(testDirectory('cap-un-b-'), 'cap-un-b', { implements: ['memory'], failStart: true })))).status, 200);
    // Sole standby B fails -> uninstall A returns 400 and restores A on disk and in runtime while keeping B failed.
    const failedUninstall = await fetch(`${url}/api/plugins/cap-un-a`, { method: 'DELETE' });
    assert.equal(failedUninstall.status, 400);
    assert.deepEqual(providers(t as never, 'memory'), ['cap-un-a']);
    assert.ok(existsSync(join(t.home, 'plugins', 'cap-un-a', 'index.mjs')));
    const bInfo = await (await fetch(`${url}/api/plugins/cap-un-b`)).json() as { state: string; enabled: boolean; error?: string };
    assert.equal(bInfo.state, 'failed');
    assert.equal(bInfo.enabled, false);
    assert.match(bInfo.error ?? '', /boom from cap-un-b/);

    // Healthy C added, but saving plugins.disabled fails -> uninstall rolls back C and restores A.
    assert.equal((await fetch(`${url}/api/plugins/install`, directoryInstall(makeCapabilityPackage(testDirectory('cap-un-c-'), 'cap-un-c', { implements: ['memory'] })))).status, 200);
    const origSet = t.config.set;
    let blocked = false;
    t.config.set = ((scope: string, key: string, value: unknown, ...rest: unknown[]) => {
      if (scope === 'settings' && key === 'plugins.disabled' && !blocked) {
        blocked = true;
        throw new Error('simulated plugins.disabled save error');
      }
      return (origSet as (...a: unknown[]) => unknown).call(t.config, scope, key, value, ...rest);
    }) as typeof t.config.set;
    try {
      const saveErrUninstall = await fetch(`${url}/api/plugins/cap-un-a`, { method: 'DELETE' });
      assert.ok(saveErrUninstall.status >= 400);
    } finally {
      t.config.set = origSet;
    }
    assert.deepEqual(providers(t as never, 'memory'), ['cap-un-a']);
    assert.ok(existsSync(join(t.home, 'plugins', 'cap-un-a', 'index.mjs')));
    assert.equal((await (await fetch(`${url}/api/plugins/cap-un-c`)).json() as { state: string }).state, 'stopped');
  }

  // 14. Manual dual-group switch, replace, and restoreBundled roll back cleanly if saving settings.json fails.
  for (const action of ['enable', 'disable'] as const) {
    const t = await bootEmptyMemory({ withCards: true });
    ctx.after(() => t.close());
    const url = t.host.url;
    assert.equal((await fetch(`${url}/api/plugins/install`, directoryInstall(makeCapabilityPackage(testDirectory('cap-sw-a-'), 'cap-sw-a', { implements: ['memory', 'permission-prompt'] })))).status, 200);
    assert.equal((await confirmSwitch(url, 'cap-sw-a', 'enable')).status, 200);
    assert.equal((await fetch(`${url}/api/plugins/install`, directoryInstall(makeCapabilityPackage(testDirectory('cap-sw-b-'), 'cap-sw-b', { implements: ['memory'] })))).status, 200);
    const target = action === 'enable' ? 'cap-sw-b' : 'cap-sw-a';
    const preview = await fetch(`${url}/api/plugins/${target}/switch`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action }),
    });
    assert.equal(preview.status, 409);
    const { plan } = await preview.json() as { plan: string };
    const origSet = t.config.set;
    let writes = 0;
    t.config.set = ((scope: string, key: string, value: unknown, ...rest: unknown[]) => {
      if (scope === 'settings' && key === 'plugins.disabled' && writes++ === 0) throw new Error('simulated save failure');
      return (origSet as (...a: unknown[]) => unknown).call(t.config, scope, key, value, ...rest);
    }) as typeof t.config.set;
    try {
      const res = await fetch(`${url}/api/plugins/${target}/switch`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action, confirm: true, plan }),
      });
      assert.ok(res.status >= 400);
    } finally {
      t.config.set = origSet;
    }
    assert.deepEqual(providers(t as never, 'memory'), ['cap-sw-a']);
    assert.deepEqual(providers(t as never, 'permission-prompt'), ['cap-sw-a']);
    assert.equal((await (await fetch(`${url}/api/plugins/cap-sw-b`)).json() as { state: string }).state, 'stopped');
    assert.equal((await (await fetch(`${url}/api/plugins/cards`)).json() as { state: string }).state, 'stopped');
  }
  {
    // Replace & restoreBundled must not abort old-package recovery by re-writing unchanged plugins.disabled when initial config.set fails.
    const t = await bootEmptyMemory({ withCards: true });
    ctx.after(() => t.close());
    const url = t.host.url;
    assert.equal((await fetch(`${url}/api/plugins/install`, directoryInstall(makeCapabilityPackage(testDirectory('cap-ro-cards-'), 'cards', { implements: ['permission-prompt', 'memory'] }), true))).status, 200);
    assert.equal((await fetch(`${url}/api/plugins/install`, directoryInstall(makeCapabilityPackage(testDirectory('cap-ro-b-'), 'cap-ro-b', { implements: ['memory'] })))).status, 200);
    const origSet = t.config.set;
    t.config.set = ((scope: string, key: string, value: unknown, ...rest: unknown[]) => {
      if (scope === 'settings' && key === 'plugins.disabled') throw new Error('EACCES settings.json');
      return (origSet as (...a: unknown[]) => unknown).call(t.config, scope, key, value, ...rest);
    }) as typeof t.config.set;
    try {
      const restoreFail = await fetch(`${url}/api/plugins/cards`, { method: 'DELETE' });
      assert.ok(restoreFail.status >= 400);
    } finally {
      t.config.set = origSet;
    }
    assert.deepEqual(providers(t as never, 'memory'), ['cards']);
    assert.deepEqual(providers(t as never, 'permission-prompt'), ['cards']);
    assert.equal((await (await fetch(`${url}/api/plugins/cap-ro-b`)).json() as { state: string }).state, 'stopped');
  }

  // 15. Reload failure on a dual-group provider rolls back partial standbys and restores A when handover is uncovered or config save fails.
  for (const mode of ['broken', 'save-fail'] as const) {
    const changes: [string, string][] = [];
    const t = await bootEmptyMemory({
      withCards: true,
      extra: [{
        name: 'cap-reload-observer',
        start(c: { on(event: string, fn: (p: { name: string; kind: string }) => void): void }) {
          c.on('plugin.changed', (p) => changes.push([p.name, p.kind]));
        },
      }],
    });
    ctx.after(() => t.close());
    const url = t.host.url;
    const flag = join(testDirectory('cap-rld-flag-'), 'fail-once');
    const dirA = testDirectory('cap-rld-tx-a-');
    writeFileSync(join(dirA, 'plugin.yaml'), 'pluginId: cap-rld-tx-a\nname: cap-rld-tx-a\nimplements: [memory, permission-prompt]\n');
    writeFileSync(join(dirA, 'index.mjs'), [
      "import { existsSync, unlinkSync } from 'node:fs';",
      `const flag = ${JSON.stringify(flag)};`,
      "export default { name: 'cap-rld-tx-a', start(c) {",
      "  if (existsSync(flag)) { unlinkSync(flag); throw new Error('one-shot reload fail'); }",
      "  c.implement('memory', { name: 'cap-rld-tx-a' });",
      "  c.implement('permission-prompt', () => true);",
      '} };',
    ].join('\n'));
    assert.equal((await fetch(`${url}/api/plugins/install`, directoryInstall(dirA))).status, 200);
    assert.equal((await confirmSwitch(url, 'cap-rld-tx-a', 'enable')).status, 200);
    assert.equal((await fetch(`${url}/api/plugins/install`, directoryInstall(makeCapabilityPackage(
      testDirectory('cap-rld-tx-b-'), 'cap-rld-tx-b', { implements: ['memory'], failStart: mode === 'broken' },
    )))).status, 200);
    changes.length = 0;
    writeFileSync(flag, '1');
    const origSet = t.config.set;
    if (mode === 'save-fail') {
      t.config.set = ((scope: string, key: string, value: unknown, ...rest: unknown[]) => {
        if (scope === 'settings' && key === 'plugins.disabled') throw new Error('simulated reload save error');
        return (origSet as (...a: unknown[]) => unknown).call(t.config, scope, key, value, ...rest);
      }) as typeof t.config.set;
    }
    try {
      const res = await fetch(`${url}/api/plugins/cap-rld-tx-a/reload`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
      assert.ok(res.status >= 400);
    } finally {
      t.config.set = origSet;
    }
    assert.deepEqual(providers(t as never, 'memory'), ['cap-rld-tx-a']);
    assert.deepEqual(providers(t as never, 'permission-prompt'), ['cap-rld-tx-a']);
    assert.equal((await (await fetch(`${url}/api/plugins/cards`)).json() as { state: string }).state, 'stopped');
    assert.deepEqual(changes, []);
  }
});
