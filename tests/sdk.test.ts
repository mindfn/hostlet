import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { after, before, test } from 'node:test';
import { check } from '../src/core/ops.ts';
import type { McpServer, Message } from '../src/core/types.ts';
import type { Transport } from '../src/sdk/transport.ts';
import { installSdkMemoryAndBridge, installSdkSamples } from './fixtures/sdk-samples.ts';

type SdkClient = Record<string, Record<string, (args?: object) => Promise<unknown>>>;

const root = fileURLToPath(new URL('../', import.meta.url));
const sandbox = realpathSync.native(mkdtempSync(join(tmpdir(), 'hostlet-sdk-test-')));
const project = join(sandbox, 'build');
const tsc = join(root, 'node_modules', 'typescript', 'bin', 'tsc');

const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
  bundleDependencies: string[];
  dependencies: Record<string, string>;
};
const bundled = manifest.bundleDependencies.flatMap((name) => {
  const dependency = manifest.dependencies[name];
  return dependency?.startsWith('file:packages/') ? [{ name, path: dependency.slice('file:'.length) }] : [];
});

function linkDependencies(dir: string): void {
  mkdirSync(join(dir, 'node_modules', '@hostlet'), { recursive: true });
  for (const name of readdirSync(join(root, 'node_modules'))) {
    if (name === '@hostlet' || name.startsWith('.')) continue;
    symlinkSync(join(root, 'node_modules', name), join(dir, 'node_modules', name), 'junction');
  }
}

before(() => {
  for (const path of ['src', 'scripts', 'console', 'package.json', 'tsconfig.json', 'tsconfig.build.json']) {
    cpSync(join(root, path), join(project, path), { recursive: true });
  }
  linkDependencies(project);
  for (const { name, path } of bundled) {
    for (const entry of ['src', 'package.json']) {
      cpSync(join(root, path, entry), join(project, path, entry), { recursive: true });
    }
    symlinkSync(join(project, path), join(project, 'node_modules', name), 'junction');
  }
  execFileSync(process.execPath, ['scripts/build.mjs'], { cwd: project });
  process.env.HOSTLET_PORT = '0';
  process.env.HOSTLET_HOST = '127.0.0.1';
  process.env.HOSTLET_LOG = 'silent';
});
after(() => rmSync(sandbox, { recursive: true, force: true }));

type ToolResult = { isError?: boolean; content: { text: string }[] };

async function mcpRpc<T>(server: McpServer | undefined, method: string, params: object = {}): Promise<T> {
  assert.ok(server?.url, `the member receives an HTTP MCP server for ${method}`);
  const response = await fetch(server.url, {
    method: 'POST', headers: { ...server.headers, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  assert.equal(response.status, 200, method);
  const { result } = await response.json() as { result: T };
  return result;
}

function callTool(server: McpServer | undefined, name: string, args: object = {}) {
  return mcpRpc<ToolResult>(server, 'tools/call', { name, arguments: args });
}

async function toolText(server: McpServer | undefined, name: string, args: object = {}) {
  const result = await callTool(server, name, args);
  assert.notEqual(result.isError, true, result.content[0]?.text);
  return result.content[0]!.text;
}

async function waitFor<T>(read: () => T | Promise<T>, ready: (value: T) => boolean, what: string) {
  const deadline = Date.now() + 5_000;
  while (true) {
    const value = await read();
    if (ready(value)) return value;
    assert.ok(Date.now() < deadline, `Timed out waiting for ${what}`);
    await delay(10);
  }
}

test('the source export uses the same classes as the source host', () => {
  execFileSync(process.execPath, ['--conditions=source', '--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import * as sdk from 'hostlet/sdk';
    import { pickDirectory, pickFiles } from '#platform';
    import * as exportedKit from 'hostlet/adapter-kit';
    import { acpClientPlugin } from '@hostlet/adapter-kit';
    import { HttpError as HostError } from './src/core/entry.ts';
    import { startChild as HostStartChild } from './src/core/spawn.ts';
    import { SessionGoneError as HostSessionGoneError } from './src/core/types.ts';
    import * as adapterKit from '@hostlet/adapter-kit';
    assert.equal(sdk.HttpError, HostError);
    assert.equal(sdk.SessionGoneError, HostSessionGoneError);
    assert.equal(sdk.startChild, HostStartChild);
    assert.equal(sdk.pickDirectory, pickDirectory);
    assert.equal(sdk.pickFiles, pickFiles);
    assert.equal('preparePrivateFiles' in sdk, false);
    assert.equal('SessionGoneError' in adapterKit, false);
    assert.equal(typeof acpClientPlugin, 'function');
    assert.equal(exportedKit.acpClientPlugin, acpClientPlugin);
    assert.equal(exportedKit.quotaEnvironment, adapterKit.quotaEnvironment);
    assert.equal('acpClientPlugin' in sdk, false);
    assert.equal('topicOwnership' in sdk, false, 'the ownership write entry stays internal');
    assert.deepEqual(sdk.parseResource(sdk.topicResource('top_demo', 'a b.md')), {
      kind: 'topic', topicId: 'top_demo', path: 'artifacts/a b.md',
    });
    assert.equal(sdk.apiPath('/api/topics/:id/stop', { id: 'share:alice/topic/top_1' }), '/api/topics/share%3Aalice%2Ftopic%2Ftop_1/stop');
    assert.equal(sdk.CAPABILITY_GROUPS.memory.cardinality, 'unique');
  `], { cwd: project });
});

test('the built SDK serves its public contract over HTTP and in process, with usable types', async (t) => {
  // Resolve the same package subpath that an installed plugin would import.
  writeFileSync(join(project, 'sdk.mjs'), "export * from 'hostlet/sdk';\n");
  writeFileSync(join(project, 'consumer.ts'), `
    import {
      createClient, address, addressRules, apiPath, object, array, HttpError, ArgsError, HANDLED, packageRoot, mentions, SessionGoneError, startChild,
      conditionSchema, readCondition, evaluateCondition, describeCondition, readConditionPath,
      createMemoryCorpus, mountMemoryPlugin, tokenize,
      type ApiPathParams, type ApiPathQuery, type Child, type Condition, type Ctx, type Events, type Plugin, type Disposer, type Adapter, type Instance, type InstanceContext,
      type InstanceEvent, type TurnAttachment, type TurnInput, type Op, type Caller, type Schema,
      type ConsoleFragment, type Sender, type Topic, type Message, type Member, type MentionParse, type Card, type Part,
      type ChannelMessagesOutput, type TopicsCreateOutput, type TopicsAboutOutput, type PlansNoteInput,
      type PluginDelivery, type PluginMember, type PluginMemberAttachment, type PluginMemberRegistration, type SavedAttachment,
      type MemoryCorpus, type MemoryDoc, type MemoryEngine, type MemoryService,
    } from 'hostlet/sdk';
    void createMemoryCorpus;
    void tokenize;
    const defaultRules: string = addressRules();
    const enRules: string = addressRules('en');
    const encodedStop: string = apiPath('/api/topics/:id/stop', { id: 'share:a/topic/top_1' } satisfies ApiPathParams, { force: true } satisfies ApiPathQuery);
    void defaultRules;
    void enRules;
    void encodedStop;
    type _CorpusCheck = MemoryCorpus;
    type _ServiceCheck = MemoryService;
    import { acpClientPlugin, quotaEnvironment, contextWindowOption } from 'hostlet/adapter-kit';
    void acpClientPlugin;
    void quotaEnvironment;
    void contextWindowOption;

    const attachment: TurnAttachment = { kind: 'image', path: '/topic/attachments/demo.png', name: 'demo.png', mimeType: 'image/png', size: 13 };
    const turnInput: TurnInput = { turnId: 'turn_demo', text: 'See the attachment.', attachments: [attachment] };
    void turnInput;

    const engine: MemoryEngine = {
      id: 'external', title: 'External engine', about: 'SDK contract fixture',
      open() {}, needsRebuild: () => false, fingerprints: () => new Map(),
      async rebuild(corpus: AsyncIterable<MemoryDoc>) { for await (const doc of corpus) this.upsert([doc]); },
      upsert() {}, remove() {}, removeTopic() {},
      modes: () => [{ id: 'text', label: 'Text' }],
      async search() { return { by: 'text', total: 0, hits: [] }; },
      status: () => ({ state: 'ready', label: 'Ready' }),
    };
    void SessionGoneError;
    const cond: Condition = readCondition({ all: [{ path: 'items[0].count', gt: 0 }, { not: { path: 'muted', equals: true } }] });
    void conditionSchema;
    void evaluateCondition({ items: [{ count: 1 }], muted: false }, cond);
    void describeCondition(cond);
    void readConditionPath({ items: [{ count: 1 }] }, 'items.length');
    const launch = (): Child => startChild(process.execPath, ['--version'], { cwd: process.cwd(), onLine() {} });
    void launch;
    const plugin: Plugin = {
      name: 'sdk-fixture',
      start(ctx: Ctx) {
        const declaration: PluginMemberRegistration = {
          namespace: 'example', name: 'Example', handle: 'example', needsHandling: true,
          receive({ message, credential }: PluginDelivery) {
            const attachment: PluginMemberAttachment = { name: 'note.txt', data: new Uint8Array([1, 2, 3]) };
            const saved: Message = member.reply({ credential, content: message.content, attachments: [attachment] });
            void saved.id;
          },
        };
        const member: PluginMember = ctx.get('members').register(ctx, declaration);
        const forward = (topicId: string, text: string) => {
          const parsed: MentionParse = mentions.parse(text, [{ memberId: 'fixture-member', handle: 'fixture', aliases: ['alias'] }]);
          const attachment: PluginMemberAttachment = { name: 'pic.png', data: new Uint8Array([137, 80, 78, 71]) };
          const stored: SavedAttachment = ctx.get('messages').saveAttachment(topicId, attachment.name, attachment.data);
          void stored.path;
          return member.send({ topicId, content: text, targets: parsed.targets, attachments: [attachment] });
        };
        void forward;
        const mounted = mountMemoryPlugin(ctx, { dir: '/tmp/sdk-fixture-index', engine });
        void mounted.service.search('SDK fixture');
        ctx.on('resource.changed', async (change: Events['resource.changed']) => {
          const changedWork: string = change.kind === 'moved' ? change.nextResource : change.resource;
          await Promise.resolve(changedWork);
        });
        ctx.on('restart.changed', (status: Events['restart.changed']) => status.waiting?.holding);
        ctx.on('plugin.changed', (change: Events['plugin.changed']) => change.kind === 'updated' && change.name);
        ctx.on('skills.changed', (change: Events['skills.changed']) => change.kind === 'selected' && change.place);
        ctx.on('mcp.changed', (change: Events['mcp.changed']) => change.kind === 'overridden' && change.on);
        void ctx.runtime.implementations('memory')[0]?.value.search('SDK fixture');
      },
    };
    const http = createClient({ url: 'http://127.0.0.1:4170' });
    const checkCardPart = (rows: ChannelMessagesOutput, part: Part) => {
      const first = rows[0]?.parts[0];
      if (first?.type === 'card') {
        const skeleton: [string, string, number, 'pending' | 'answered' | 'closed'] = [first.kind, first.title, first.rev, first.state];
        const extended: unknown = first.live;
        void skeleton;
        void extended;
      }
      if (part.type === 'card') {
        const full: Card = part;
        void full.live?.render;
      }
    };
    void checkCardPart;
    const topic: TopicsCreateOutput = await http.topics.create({ title: 'Example' });
    const about: TopicsAboutOutput = await http.topics.about({ id: topic.id });
    const doc = { resource: 'res:topic/' + about.topic.id + '/files/example.md', section: 'Next' };
    const plan: PlansNoteInput = { topic: about.topic.id, title: 'Next', doc };
    const note = await http.plans.note(plan);
    const id: string = note.id;
    // @ts-expect-error HTTP needs the path parameter.
    await http.topics.get();
    // @ts-expect-error Only public operations are generated.
    await http.keys.list();
    // @ts-expect-error The owner transport cannot supply a sender.
    await http.channel.send({ id: topic.id, content: 'hello', from: 'someone-else' });
    // @ts-expect-error The result has its declared property types.
    const numeric: number = topic.id;

    declare const caller: Caller & { member: NonNullable<Caller['member']>; topicId: string; approved?: undefined };
    const sourceCard: string | undefined = caller.approvalCard;
    const asMember = createClient({ invoke: () => null, caller });
    await asMember.topics.get();
    await asMember.plans.note({ title: 'Next', doc });
    // @ts-expect-error The member's current topic is supplied by entry.
    await asMember.plans.note({ topic: topic.id, title: 'Next', doc });
  `);
  execFileSync(process.execPath, [
    tsc, '--noEmit', '--strict', '--module', 'nodenext', '--target', 'es2024', 'consumer.ts',
  ], { cwd: project, stdio: 'inherit' });

  const { startHost } = await import(pathToFileURL(join(project, 'dist', 'main.js')).href) as typeof import('../src/main.ts');
  const sdk = await import(pathToFileURL(join(project, 'sdk.mjs')).href) as {
    createClient(transport: Transport): SdkClient;
    address: { item(kind: string, name: string): string };
    addressRules(lang?: 'zh' | 'en'): string;
  };
  assert.equal(sdk.address.item('views', 'an example'), 'views/an%20example');
  assert.equal(sdk.addressRules(), sdk.addressRules('zh'));
  assert.match(sdk.addressRules('zh'), /#<路由>\[\/<编号>\][\s\S]*res:<类型>\/<属主>\/<路径>/);
  assert.match(sdk.addressRules('en'), /#<route>\[\/<id>\][\s\S]*res:<kind>\/<owner>\/<path>/);
  const host = await startHost(['--home', join(project, 'home')]);
  try {
    assert.deepEqual(host.problems, []);
    const entry = host.runtime.get('entry');
    const ann = host.runtime.get('members').save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
    await t.test('skill_read serves the bundled host-api skills and prefers a topic copy', async () => {
      const topics = host.runtime.get('topics');
      const ordinary = topics.create({ title: 'Ordinary topic' });
      const customized = topics.create({ title: 'Customized topic' });

      for (const name of ['host-ops', 'hostlet-plugin-dev', 'host-self-sense'] as const) {
        const bundled = readFileSync(join(project, 'dist', 'plugins', 'host-api', 'skills', name, 'SKILL.md'), 'utf8');
        assert.doesNotMatch(bundled, /\/(?:Users|home)\/|\b4170\b/, name);

        const localDir = join(customized.dir, 'skills', name);
        const local = `---\nname: ${name}\ndescription: Topic-specific ${name} skill\n---\n\n# Local ${name}\n`;
        mkdirSync(localDir, { recursive: true });
        writeFileSync(join(localDir, 'SKILL.md'), local);

        for (const [topic, expected] of [[ordinary, bundled], [customized, local]] as const) {
          const mcpServers: McpServer[] = [];
          await host.runtime.runPipeline('session.mcp', {
            topicId: topic.id, topic, member: ann, lang: 'zh',
            systemPrompt: undefined as never,
            get mcpServers() { return mcpServers; },
            addMcpServers(items: readonly McpServer[]) { mcpServers.push(...items); },
            dirs: [], addDirs() {},
            extraFingerprints: { prompt: [], tools: [], model: [], options: [] },
            addFingerprint() {},
          });
          const result = await callTool(mcpServers.find((one) => one.name === 'hostlet'), 'skill_read', { name });
          assert.deepEqual(result, { content: [{ type: 'text', text: expected }] }, `${topic.title} (${name})`);
        }
      }
    });
    const a2a = host.runtime.get('a2a');
    a2a.hold(true);
    const exposed = new Map(entry.ops().ops.filter((op) => op.sdk).map((op) => [op.name, op]));
    assert.equal(exposed.size, 29);
    const inProcess = sdk.createClient(entry);
    const overHttp = sdk.createClient({ url: host.url, headers: { 'x-client': 'sdk-test' } });
    for (const [mode, client] of [['in-process', inProcess], ['HTTP', overHttp]] as const) {
      const checked = new Set<string>();
      const call = async <R = unknown>(name: string, args?: object): Promise<R> => {
        const [group, method] = name.split('.');
        const run = client[group!]?.[method!];
        assert.ok(run, `${mode} exposes ${name}`);
        const result = await run(args);
        const schema = exposed.get(name)?.output;
        assert.ok(schema, name);
        assert.equal(check(schema, result), undefined, `${mode} ${name}`);
        checked.add(name);
        return result as R;
      };
      assert.equal(client.keys, undefined);
      assert.deepEqual(Object.entries(client).flatMap(([group, methods]) => Object.keys(methods).map((name) => `${group}.${name}`)).sort(), [...exposed.keys()].sort());

      const { id } = await call<{ id: string }>('topics.create', { title: mode });
      const child = await call<{ id: string }>('topics.create', { parentId: id, title: 'Child' });
      await call('topics.update', { id, tags: ['sdk'] });
      const added = await call<{ refs: { refId: string }[] }>('topics.ref_add', { id, path: host.home.root, note: 'Fixture' });
      const refId = added.refs[0]!.refId, directory = host.home.path('topics');
      const retargeted = await call<{ refs: { refId: string; path: string; note: string }[] }>('topics.ref_update', { id, refId, path: directory });
      assert.deepEqual(retargeted.refs, [{ refId, path: directory, note: 'Fixture' }]);
      await call('topics.list');
      const beforeSummary = await call<{ summaryVersion: string }>('topics.get', { id });
      const aboutBefore = await call<{ summaryVersion: string }>('topics.about', { id });
      assert.match(beforeSummary.summaryVersion, /^[0-9a-f]{16}$/);
      assert.equal(aboutBefore.summaryVersion, beforeSummary.summaryVersion);
      await call('topics.cap_set', { topic: id, id: 'tools:plans', on: true });
      await call('topics.caps', { id });
      await call('topics.ref_remove', { id, path: directory });
      const savedSummary = await call<{ ok: true; summaryVersion: string }>('topics.summary_set', { id, text: 'SDK topic', expectedVersion: beforeSummary.summaryVersion });
      assert.equal(savedSummary.ok, true);
      assert.match(savedSummary.summaryVersion, /^[0-9a-f]{16}$/);
      assert.notEqual(savedSummary.summaryVersion, beforeSummary.summaryVersion);
      assert.equal((await call<{ summaryVersion: string }>('topics.get', { id })).summaryVersion, savedSummary.summaryVersion);
      await call('topics.archive', { id: child.id });
      await call('topics.unarchive', { id: child.id });
      await call('topics.remove', { id: child.id });
      const [change] = await call<{ id: string }[]>('topics.log', { limit: 1 });
      assert.deepEqual(await call('topics.undo', { id: change!.id }), { ok: true });
      await call('members.list');
      await call('members.get', { id: ann.id });
      await call('members.owner');
      const { paths } = await call<{ paths: Record<string, string> }>('host.status');
      assert.equal(paths.codeRoot, project);
      assert.equal(paths.codeMode, 'package');
      const sdkBuilt = await import(pathToFileURL(join(project, 'dist', 'sdk', 'index.js')).href) as { createPartsList(): import('../src/sdk/hooks.ts').PartsList };
      const topicObj = host.runtime.get('topics').get(id)!;
      const systemPrompt = sdkBuilt.createPartsList();
      await host.runtime.runPipeline('session.init', {
        topicId: id, topic: topicObj, member: ann, lang: 'zh', systemPrompt,
        mcpServers: [], addMcpServers() {},
        dirs: [], addDirs() {}, extraFingerprints: { prompt: [], tools: [], model: [], options: [] }, addFingerprint() {},
      });
      const prompt = systemPrompt.join('\n\n');
      assert.ok(prompt.includes(`| host ${project} (package) home ${paths.home} logs ${paths.hostLog}`));

      const posted = await call<{ message: { id: string; from: object }; targets: string[]; open: string }>('channel.send', {
        id, content: 'SDK message', targets: ['owner'],
      });
      assert.deepEqual([posted.message.from, posted.targets, posted.open],
        [{ kind: 'member', id: 'owner' }, ['owner'], 'chat-' + id + '/' + posted.message.id]);
      const page = await call<{ id: string }[]>('channel.messages', { id, limit: 1 });
      assert.deepEqual(page.map((message) => message.id), [posted.message.id]);
      await call('channel.state', { id });
      const plan = await call<{ id: string }>('plans.note', { topic: id, title: 'Next step', message: posted.message.id });
      const fetched = await call<{ id: string }>('plans.get', { id: plan.id });
      assert.equal(fetched.id, plan.id);
      await call('plans.start', { id: plan.id, topic: child.id, member: ann.id });
      await call('plans.set', { id: plan.id, state: 'done' });
      const closed = await call<{ id: string }[]>('plans.list', { topic: id, closed: true });
      assert.ok(closed.some((one) => one.id === plan.id));
      const history = await call<{ items: { id: string }[]; total: number }>('plans.history', { topic: id });
      assert.deepEqual([history.items.map((one) => one.id), history.total], [closed.map((one) => one.id), closed.length]);
      assert.deepEqual([...checked].sort(), [...exposed.keys()].sort());
    }

    const foreign = sdk.createClient({ url: host.url, origin: 'http://example.invalid' });
    await assert.rejects(foreign.topics!.create!({ title: 'Foreign request' }), /Origin/);
    await assert.rejects(overHttp.topics!.get!({ id: 'top_missing' }), /没有这个主题/);
    const memberTopic = host.runtime.get('topics').create({ title: 'Caller topic' });
    const asMember = sdk.createClient({ invoke: entry.invoke, caller: { member: ann, topicId: memberTopic.id } });
    const doc = { resource: `res:topic/${memberTopic.id}/summary.md` };
    const note = await asMember.plans!.note!({ title: 'Local plan', doc }) as { topicId: string };
    assert.equal(note.topicId, memberTopic.id);
    await assert.rejects(asMember.plans!.note!({ topic: memberTopic.id, title: 'Explicit topic', doc }), {
      status: 400, detail: { kind: 'topic_own', op: 'plans.note', field: 'topic' },
    });
  } finally {
    await host.stop();
  }
});

test('installed plans track the boot build separately from each reloaded built-in', async (t) => {
  const marker = join(project, 'dist', 'build-id');
  const original = readFileSync(marker, 'utf8');
  const build = original.trim();
  assert.match(build, /^build-[a-f0-9]{32}$/);
  const { startHost } = await import(pathToFileURL(join(project, 'dist', 'main.js')).href) as typeof import('../src/main.ts');
  const host = await startHost(['--home', join(sandbox, 'plans-home')]);
  t.after(() => host.stop());
  t.after(() => writeFileSync(marker, original));
  assert.deepEqual(host.problems, []);
  assert.equal(host.home.codeCommit, undefined);
  assert.equal(host.home.codeId, build);
  const { runtime, url } = host;
  runtime.get('a2a').hold(true);
  const entry = runtime.get('entry');
  const ann = runtime.get('members').save({ name: 'Ann', handle: 'ann', adapter: 'codex' });
  const { id: topic } = runtime.get('topics').create({ title: 'Deployment', summary: 'Delivery' });
  const acceptance = [{ host: url }, { host: url, plugin: 'schedule' }].map((target, i) =>
    ({ entry: 'app', action: 'open', result: 'ready ' + i, by: 'owner', target }));
  const { id } = await entry.invoke('plans.note', { title: 'Build', topic, doc: { resource: `res:topic/${topic}/summary.md` }, acceptance }) as { id: string };
  await entry.invoke('plans.start', { id, topic, member: ann.id });
  await entry.invoke('plans.set', { id, waiting: { on: 'owner', why: 'Check deployment' } });
  const card = () => runtime.get('cards').pending({ topicId: topic }).flatMap((m) => m.parts).find(
    (p) => p.type === 'card' && p.kind === 'approval.plan-acceptance' && p.data?.plan === id);
  const versions = () => {
    const p = card();
    return p?.type === 'card' ? p.data?.versions : undefined;
  };
  assert.deepEqual(await waitFor(versions, Array.isArray, 'deployment card'), [build, `host@${build}`]);
  const reload = () => entry.invoke('host.plugin_reload', { name: 'schedule' });
  const changed = 'build-' + '1'.repeat(32);
  writeFileSync(marker, changed);
  assert.deepEqual(versions(), [build, `host@${build}`]);
  await reload();
  assert.deepEqual(await waitFor(versions, (v) => Array.isArray(v) && v[1] === `host@${changed}`, 'updated plugin'), [build, `host@${changed}`]);
  for (const invalid of ['abcdef01', undefined]) {
    if (invalid) writeFileSync(marker, invalid);
    else rmSync(marker);
    await reload();
    const plugins = await entry.invoke('host.plugins', {}) as { name: string; code?: string }[];
    assert.equal(plugins.find((p) => p.name === 'schedule')!.code, undefined);
    await waitFor(card, (p) => !p, 'unknown build retracts the card');
  }
  await entry.invoke('host.plugin_switch', { name: 'schedule', action: 'disable' });
  writeFileSync(marker, original);
  await entry.invoke('host.plugin_switch', { name: 'schedule', action: 'enable' });
  assert.deepEqual(await waitFor(versions, Array.isArray, 're-enabled plugin'), [build, `host@${build}`]);
});

type PluginState = { name: string; state: string };
type ConsolePdl = {
  ns?: string;
  i18n?: Record<string, Record<string, string>>;
  topicViews?: { view: string; places: string[] }[];
  views: Record<string, { route?: string; vm?: string }>;
  inserts?: { id: string; anchor: string; node: { title: string; open: { action: string } } }[];
};

test('an installed host loads independent plugins through the SDK', async (t) => {
  const install = join(sandbox, 'install');
  const installedHost = join(install, 'node_modules', 'hostlet');
  mkdirSync(installedHost, { recursive: true });
  for (const path of ['dist', 'console', 'package.json']) {
    cpSync(join(project, path), join(installedHost, path), { recursive: true });
  }
  linkDependencies(installedHost);
  for (const { name, path } of bundled) {
    for (const entry of ['dist', 'package.json']) {
      cpSync(join(project, path, entry), join(installedHost, 'node_modules', name, entry), { recursive: true });
    }
  }

  const home = join(install, 'home');
  const { plans, baseEcho, echo } = installSdkSamples(home);
  const { memory, bridge } = installSdkMemoryAndBridge(home);
  writeFileSync(join(home, 'plugins.json'), JSON.stringify({
    installed: [plans, baseEcho, echo, memory, bridge].map(({ name }) => ({
      id: name, version: null, source: { kind: 'local-archive', filename: `${name}.tgz` }, installedAt: 1, updatedAt: 1,
    })),
  }));
  writeFileSync(join(home, 'settings.json'), JSON.stringify({ 'plugins.disabled': ['plans', 'fts-tree'] }));
  const scheduleConsumer = join(install, 'schedule-consumer.mts');
  writeFileSync(scheduleConsumer, `
    import type { Plugin, Services } from 'hostlet/sdk';

    const plugin: Plugin = {
      name: 'schedule-consumer',
      start(ctx) {
        ctx.when('schedule', (schedule: Services['schedule']) => schedule.register({
          key: 'plugin:schedule-consumer:refresh',
          when: { kind: 'every', minutes: 15 },
          op: 'topics.list',
          args: {},
        }, 'owner'));
      },
    };
    export default plugin;
  `);
  execFileSync(process.execPath, [
    tsc, '--noEmit', '--strict', '--module', 'nodenext', '--target', 'es2024', '--allowImportingTsExtensions',
    '--typeRoots', join(project, 'node_modules', '@types'), plans.entry, baseEcho.entry, echo.entry, memory.entry, bridge.entry, scheduleConsumer,
  ], { cwd: install, stdio: 'inherit' });

  const consumer = join(install, 'host.mjs');
  writeFileSync(consumer, "export { startHost } from 'hostlet';\n");
  const { startHost } = await import(pathToFileURL(consumer).href) as typeof import('../src/main.ts');
  const host = await startHost(['--home', home]);
  t.after(() => host.stop());
  assert.deepEqual(host.problems, []);
  const request = (path: string, method = 'GET', body?: object) => fetch(host.url + path, {
    method, headers: { origin: host.url, 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const json = async <T>(path: string, method = 'GET', body?: object) => {
    const response = await request(path, method, body);
    assert.equal(response.status, 200, path);
    return await response.json() as T;
  };
  const disable = async (name: string) => {
    const plugins = await json<PluginState[]>(`/api/plugins/${name}/switch`, 'POST', { action: 'disable' });
    assert.equal(plugins.find((plugin) => plugin.name === name)?.state, 'stopped');
  };

  const plugins = new Map((await json<PluginState[]>('/api/plugins')).map(({ name, state }) => [name, state]));
  assert.equal(plugins.get('plans'), 'stopped');
  assert.equal(plugins.get(plans.name), 'started');
  assert.equal(plugins.get('adapter-echo'), undefined);
  assert.equal(plugins.get('adapter-devin'), undefined);
  assert.equal(plugins.get(baseEcho.name), 'started');
  assert.equal(plugins.get(echo.name), 'started');
  assert.equal(plugins.get('fts-tree'), 'stopped');
  assert.equal(plugins.get(memory.name), 'started');
  assert.equal(plugins.get(bridge.name), 'started');
  const member = host.runtime.get('members').save({ name: 'Tester', handle: 'tester', adapter: 'echo' });
  const sdkBuilt = await import(pathToFileURL(join(project, 'dist', 'sdk', 'index.js')).href) as { createPartsList(): import('../src/sdk/hooks.ts').PartsList };
  const servers = async (topicId: string) => {
    const topic = host.runtime.get('topics').get(topicId)!;
    const mcpServers: McpServer[] = [];
    await host.runtime.runPipeline('session.mcp', {
      topicId, topic, member, lang: 'zh', systemPrompt: sdkBuilt.createPartsList(),
      get mcpServers() { return mcpServers; }, addMcpServers(items: readonly McpServer[]) { mcpServers.push(...items); },
      dirs: [], addDirs() {}, extraFingerprints: { prompt: [], tools: [], model: [], options: [] }, addFingerprint() {},
    });
    return mcpServers;
  };
  const opening = async (topicId: string) => {
    const topic = host.runtime.get('topics').get(topicId)!;
    const systemPrompt = sdkBuilt.createPartsList();
    await host.runtime.runPipeline('session.init', {
      topicId, topic, member, lang: 'zh', systemPrompt,
      mcpServers: [], addMcpServers() {},
      dirs: [], addDirs() {}, extraFingerprints: { prompt: [], tools: [], model: [], options: [] }, addFingerprint() {},
    });
    return systemPrompt.join('\n');
  };
  const pdl = async () => Object.fromEntries((await json<(ConsolePdl & { plugin: string })[]>('/api/console/pdl')).map((row) => [row.plugin, row]));
  const skills = async () => (await json<{ skills: { name: string; file: string }[] }>('/api/skills')).skills;

  await t.test('external plans owns its MCP tools, console contributions, address help and skill', async () => {
    const topic = host.runtime.get('topics').create({ title: 'External planning' });
    const activeServers = await servers(topic.id);
    const mcp = activeServers.find(({ name }) => name === 'plans');
    const hostlet = activeServers.find(({ name }) => name === 'hostlet');
    const readSkill = () => callTool(hostlet, 'skill_read', { name: plans.name });

    const title = 'A plan created through the external package';
    assert.match(await toolText(mcp, 'plan_note', { title, doc: { resource: `res:topic/${topic.id}/summary.md` } }), /记下了/);
    const [plan] = await json<{ id: string; title: string; topicId: string }[]>('/api/plans');
    assert.ok(plan);
    assert.deepEqual([plan.title, plan.topicId], [title, topic.id]);
    assert.match(await toolText(mcp, 'plan_list'), new RegExp(plan.id));
    assert.match(await toolText(mcp, 'plan_start', { id: plan.id, topic: topic.id }), /开始了/);
    assert.match(await toolText(mcp, 'plan_set', { id: plan.id, state: 'done' }), /现在是做完/);
    const closed = await json<{ id: string; state: string }[]>(`/api/plans?topic=${topic.id}&closed=true`);
    assert.deepEqual(closed.map(({ id, state }) => [id, state]), [[plan.id, 'done']]);

    const index = (await pdl())[plans.name];
    assert.ok(index);
    assert.equal(index.views['page.plans']?.route, 'plans');
    assert.equal(index.views['ws.plans']?.vm, `plugin:${plans.name}/hlPlans`);
    assert.deepEqual(index.topicViews?.find(({ view }) => view === 'ws.plans')?.places, ['main', 'panel']);
    assert.deepEqual(index.inserts?.map(({ id, anchor }) => [id, anchor]), [['overview', 'overview.sections']], 'the in-progress section on the topic overview');
    assert.equal(index.i18n?.zh?.s01, '规划');
    const fragment = await json<{ views: Record<string, { blocks: object[] }>; components: { module: string } }>(`/api/console/pdl/${plans.name}`);
    assert.ok(fragment.views['page.plans']?.blocks.length && fragment.views['ws.plans']?.blocks.length);
    assert.match(fragment.components.module, /\bhlPlanEdit\b/);
    assert.doesNotMatch(fragment.components.module, /\bhlPlanNote\b/);
    assert.equal((await skills()).find(({ name }) => name === plans.name)?.file, realpathSync(plans.skillFile));
    assert.deepEqual(await readSkill(), { content: [{ type: 'text', text: plans.skill }] });
    assert.doesNotMatch(await opening(topic.id), /`#plans`/, 'plugin page addresses stay out of static session.init');

    await disable(plans.name);
    assert.ok(!(await servers(topic.id)).some(({ name }) => name === 'plans'));
    assert.equal((await request('/api/plans')).status, 404);
    assert.equal((await pdl())[plans.name], undefined);
    assert.equal((await request(`/api/console/pdl/${plans.name}`)).status, 404);
    assert.ok(!(await skills()).some(({ name }) => name === plans.name));
    assert.equal((await readSkill()).isError, true);
    assert.doesNotMatch(await opening(topic.id), /`#plans`/);
  });

  await t.test('disabling the overriding external echo stops its instance and restores the base adapter-kit plugin', async () => {
    const topic = host.runtime.get('topics').create({ title: 'External adapter' });
    const a2a = host.runtime.get('a2a');
    const instance = () => host.runtime.get('instances').list().find((one) => one.topicId === topic.id && one.memberId === member.id);
    const reply = async () => {
      const { promise, resolve } = Promise.withResolvers<Message | undefined>();
      let unlisten: (() => void) | undefined;
      await host.runtime.load({
        name: `sdk-turn-observer-${Date.now()}-${Math.random().toString(36).slice(2)}`,
        start(ctx) {
          unlisten = ctx.use({
            phase: 'turn.ended',
            handle({ turn, message }) {
              if (turn.topicId === topic.id && turn.memberId === member.id) resolve(message);
            },
            get: () => ({ title: 'sdk test observer' }),
          });
        },
      });
      try {
        a2a.send({
          topicId: topic.id, from: { kind: 'member', id: 'owner' },
          content: '!say Reply from built-in echo', targets: [member.id],
        });
        const message = await promise;
        assert.ok(message, 'the adapter published its reply');
        assert.equal(message.status, 'completed', message.terminal?.reason ?? undefined);
        return message.content;
      } finally {
        unlisten?.();
      }
    };

    assert.equal(await reply(), 'Hello from the external adapter');
    assert.ok(instance());
    await disable(echo.name);
    assert.equal(instance(), undefined);
    assert.equal(readFileSync(join(echo.dir, 'stopped.txt'), 'utf8'), member.id);
    assert.equal(await reply(), 'Reply from built-in echo');
  });

  await t.test('external memory indexes notes and withdraws its tools, API, page and address help', async () => {
    const topic = host.runtime.get('topics').create({ title: 'External memory' });
    const mcp = (await servers(topic.id)).find(({ name }) => name === 'hostlet');
    const memoryTools = async () => {
      const { tools } = await mcpRpc<{ tools: { name: string }[] }>(mcp, 'tools/list');
      return tools.map(({ name }) => name).filter((name) => name.startsWith('memory_')).sort();
    };

    const status = await waitFor(
      () => json<{ sync: { state: string; error?: string } }>('/api/memory'),
      ({ sync }) => sync.state !== 'syncing',
      'the external memory corpus',
    );
    assert.equal(status.sync.state, 'ready', status.sync.error);
    assert.deepEqual(await memoryTools(), ['memory_get', 'memory_note', 'memory_search', 'memory_update']);

    const text = 'The zephyrquill key is recorded in this topic.';
    const noted = await toolText(mcp, 'memory_note', { text, title: 'A note from the external memory package' });
    const id = /note_[a-z0-9]+/.exec(noted)?.[0];
    assert.ok(id, noted);
    const found = await toolText(mcp, 'memory_search', { query: 'zephyrquill', scope: 'topic', kinds: ['note'], mode: 'lexical' });
    assert.ok(found.includes(id) && found.includes(text), found);
    const note = JSON.parse(await toolText(mcp, 'memory_get', { id })) as { id: string; text: string; topicId: string };
    assert.deepEqual([note.id, note.text, note.topicId], [id, text, topic.id]);

    const page = (await pdl())[memory.name]?.views['page.memory'];
    assert.equal(page?.route, 'memory');
    assert.equal(page?.vm, `plugin:${memory.name}/view`);
    const promptText = await opening(topic.id);
    assert.doesNotMatch(promptText, /`#memory`/, 'plugin page addresses stay out of static session.init');
    assert.match(promptText, /memory_search/, 'active memory plugin supplies the concise session hint');

    const topics = host.runtime.get('topics');
    const child = topics.create({ title: 'Memory overrides', parentId: topic.id });
    const cap = `plugin:${memory.name}`;
    topics.update(topic.id, { caps: { [cap]: false } });
    assert.doesNotMatch(await opening(child.id), /memory_search/, 'disabled provider is inherited with the hostlet group still on');
    topics.update(child.id, { caps: { [cap]: true } });
    assert.match(await opening(child.id), /memory_search/, 'a local provider override restores the hint');
    topics.update(topic.id, { caps: {} });

    const disablePreview = await request(`/api/plugins/${memory.name}/switch`, 'POST', { action: 'disable' });
    assert.equal(disablePreview.status, 409);
    const { plan } = await disablePreview.json() as { plan: string };
    const switched = await json<PluginState[]>(`/api/plugins/${memory.name}/switch`, 'POST', { action: 'disable', confirm: true, plan });
    assert.equal(switched.find((plugin) => plugin.name === memory.name)?.state, 'stopped');
    assert.equal(switched.find((plugin) => plugin.name === 'fts-tree')?.state, 'started');
    assert.deepEqual(await memoryTools(), ['memory_get', 'memory_note', 'memory_search', 'memory_update']);
    assert.equal((await pdl())[memory.name], undefined);
    assert.ok((await pdl())['fts-tree']?.views['page.memory'], 'built-in fts-tree takes over the memory page');
  });

  await t.test('a stdio child exchanges messages through the SDK and exits when disabled', async () => {
    const topic = host.runtime.get('topics').create({ title: 'Stdio bridge test' });
    const activeServers = await servers(topic.id);
    const mcp = activeServers.find(({ name }) => name === bridge.name);
    const hostlet = activeServers.find(({ name }) => name === 'hostlet');
    const pid = Number(readFileSync(join(bridge.child, 'pid'), 'utf8'));
    assert.ok(Number.isInteger(pid) && pid > 0);
    process.kill(pid, 0);

    const text = 'Published by the stdio child through the SDK';
    const sent = JSON.parse(await toolText(mcp, 'bridge_publish', { text })) as { messageId: string; threadId: string; topicTitle: string };
    assert.deepEqual([sent.threadId, sent.topicTitle], [topic.id, topic.title]);
    const messagesPath = `/api/topics/${topic.id}/messages`;
    const history = await json<Message[]>(messagesPath);
    assert.equal(history.find(({ id }) => id === sent.messageId)?.content, text);

    const content = 'A Hostlet message to deliver to the child';
    const { message } = await json<{ message: Message }>(messagesPath, 'POST', { content });
    type Delivery = {
      kind: string;
      reason: string;
      threadId: string;
      envelope: { messageId: string; payload: { elements: { payload: { text: string } }[] } };
    };
    const readDelivery = () => readFileSync(join(bridge.child, 'deliveries.jsonl'), 'utf8')
      .split('\n').filter(Boolean).map((line) => JSON.parse(line) as Delivery)
      .find(({ envelope }) => envelope.messageId === message.id);
    const delivery = await waitFor(readDelivery, Boolean, 'the stdio delivery');
    assert.ok(delivery);
    assert.deepEqual([delivery.kind, delivery.reason, delivery.threadId], ['message', 'subscription', topic.id]);
    assert.equal(delivery.envelope.payload.elements[0]?.payload.text, content);

    const readSkill = () => callTool(hostlet, 'skill_read', { name: 'stdio-bridge' });
    const skillText = readFileSync(join(bridge.child, 'skills', 'stdio-bridge', 'SKILL.md'), 'utf8');
    assert.deepEqual(await readSkill(), { content: [{ type: 'text', text: skillText }] });
    assert.equal((await pdl())[bridge.name]?.views['page.stdio-bridge']?.route, 'stdio-bridge');
    assert.doesNotMatch(await opening(topic.id), /`#stdio-bridge`/, 'plugin page addresses stay out of static session.init');

    await disable(bridge.name);
    assert.equal(readFileSync(join(bridge.child, 'exit-code'), 'utf8'), '0');
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
    assert.ok(!(await servers(topic.id)).some(({ name }) => name === bridge.name));
    assert.ok(!(await skills()).some(({ name }) => name === 'stdio-bridge'));
    assert.equal((await readSkill()).isError, true);
    assert.equal((await pdl())[bridge.name], undefined);
    assert.doesNotMatch(await opening(topic.id), /`#stdio-bridge`/);
  });
});
