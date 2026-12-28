import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { after } from 'node:test';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import type { Ctx, Events, LifecyclePhase, LifecyclePhases, Plugin, Runtime, Services } from '../src/runtime/runtime.ts';
import type { ModelFamilyResolver } from '../src/sdk/contracts.ts';
import { EMPTY_PARTS, Phase } from '../src/sdk/hooks.ts';
import { blockText } from '../src/sdk/topic-text.ts';
import type { Adapter, Member, Message, SessionRefresh } from '../src/core/types.ts';
import type { Lang } from '../src/core/i18n.ts';
import type { TurnContextInput, TurnEndContext, TurnRecord } from '../src/core/a2a-types.ts';
import { createTurnContext } from '../src/core/a2a-types.ts';
import { createSessionContext } from '../src/core/instances.ts';
import { createTopicCapsContext, createTopicContext } from '../src/core/topics.ts';
import type { PluginMember } from '../src/core/members.ts';
import { inboxFor } from '../src/plugins/inbox/index.ts';
import { topicParticipants } from '../src/plugins/sessions/participants.ts';
import { configOwnership } from '../src/core/config.ts';
import { MENTION_MARK } from '../src/core/mentions.ts';

process.env.HOSTLET_PORT = '0';
process.env.HOSTLET_LOG = 'silent';

// node --test isolates each test file in a process. Give its host fixtures and spawned CLIs one disposable root.
// The file tree returns canonical paths. TEMP can contain a Windows 8.3 alias.
const testRoot = realpathSync.native(mkdtempSync(join(tmpdir(), 'hostlet-test-run-')));
process.env.TMPDIR = testRoot;
if (process.platform === 'win32') process.env.TEMP = testRoot;

export function testDirectory(prefix: string): string {
  return mkdtempSync(join(testRoot, prefix));
}

export function tarArchive(entries: [name: string, content: string, type?: string][]): Uint8Array<ArrayBuffer> {
  const blocks: Buffer[] = [];
  for (const [name, content, type = '0'] of entries) {
    const data = Buffer.from(content), header = Buffer.alloc(512);
    header.write(name);
    header.write('0000644\0', 100);
    header.write(data.length.toString(8).padStart(11, '0') + '\0', 124);
    header.write(type, 156);
    header.write('ustar\0', 257);
    header.fill(32, 148, 156);
    header.write(header.reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, '0') + '\0 ', 148);
    blocks.push(header, data, Buffer.alloc((512 - data.length % 512) % 512));
  }
  return Uint8Array.from(gzipSync(Buffer.concat([...blocks, Buffer.alloc(1024)])));
}

/**
 * The tests ask the host as its console does. A browser says which page a request that changes something comes
 * from (`Origin`), and the host takes such a request only from a page of its own; Node's `fetch` says nothing, so
 * here it says what the console's page would. `plainFetch` is the one that says nothing.
 */
export const plainFetch = globalThis.fetch;
export const mention = (handle: string) => `@${handle}${MENTION_MARK}`;

export async function checkUsageSummary(url: string, topicId: string, attempts: TurnRecord[]) {
  const response = await fetch(`${url}/api/ops/usage?topicId=${encodeURIComponent(topicId)}`);
  assert.equal(response.status, 200);
  const { total } = await response.json();
  const ended = attempts.filter(turn => turn.endedAt !== null);
  assert.equal(total.turns, ended.length);
  for (const field of ['inputTokens', 'outputTokens', 'cachedReadTokens', 'cachedWriteTokens'] as const) {
    const values = ended.flatMap(({ usage }) => usage?.[field] == null ? [] : [usage[field]]);
    assert.equal(total[field], values.length ? values.reduce((sum, value) => sum + value, 0) : null, field);
    assert.equal(total.coverage[field], values.length, field);
  }
}

globalThis.fetch = (input, init = {}) => {
  const headers = new Headers(init.headers);
  if ((init.method ?? 'GET') !== 'GET' && !headers.has('origin')) headers.set('origin', new URL(String(input)).origin);
  // Fixture work can block the event loop until the host's idle connection expires.
  if (!headers.has('connection')) headers.set('connection', 'close');
  return plainFetch(input, { ...init, headers });
};

const { startHost } = await import('../src/main.ts');
const { echoAdapter, echoAdapterPlugin } = await import('./fixtures/echo-adapter.ts');

/** The echo member without `append` and without any way to take an API key: stands for a client that cannot take input while it works and runs only on its own login. */
const { protocols: _none, ...keyless } = echoAdapter;
const plainAdapter: Adapter = {
  ...keyless,
  append: false,
  command: 'plain-client --serve',
  skillsDir: '.plain/skills',
  title: 'echo without append',
  open(ctx) {
    const { append: _append, ...rest } = echoAdapter.open(ctx);
    return rest;
  },
};

// A test that fails before its own close() would leave its host open and the run would never end.
const open = new Set<() => Promise<void>>();
after(async () => {
  try {
    for (const close of open) await close();
  } finally {
    // This includes homes saved for a restart when a failing assertion prevents the reopen.
    await rm(testRoot, { recursive: true, force: true, maxRetries: 5 });
  }
});

export async function testHost(home = testDirectory('hostlet-test-'), extra: Plugin[] = []) {
  let plainCtx: Ctx | undefined;
  const plainPlugin: Plugin = {
    name: 'adapter-plain',
    start(ctx) {
      plainCtx = ctx;
      ctx.implement('adapter', { name: 'plain', adapter: plainAdapter });
    },
  };
  const turnInputs = new Map<string, string>();
  const captureTurnInputsPlugin: Plugin = {
    name: 'test-capture-turn-inputs',
    start(ctx) {
      const instances = ctx.get('instances');
      const sendToInstance = instances.send;
      instances.send = (topicId, memberId, input, current, prepare, onDispatch) => {
        let preparedText: string | undefined;
        const wrappedPrepare = prepare
          ? async (refreshed?: SessionRefresh) => {
              const ready = await prepare(refreshed);
              if (ready) preparedText = ready.text;
              return ready;
            }
          : undefined;
        return sendToInstance(topicId, memberId, input, current, wrappedPrepare, (adapter) => {
          turnInputs.set(input.turnId, preparedText ?? input.text);
          onDispatch?.(adapter);
        });
      };
      const appendToInstance = instances.append;
      instances.append = async (topicId, memberId, input) => {
        await appendToInstance(topicId, memberId, input);
        const prev = turnInputs.get(input.turnId) ?? '';
        turnInputs.set(input.turnId, `${prev}\n\n— 追加 —\n${input.text}`);
      };
    },
  };
  // Every failed turn makes recovery probe its endpoints. Tests never reach the public defaults; a test that wants
  // probing names its own endpoints (or injects a probe) before the host starts.
  if (!('endpoints' in readPluginSettings(home, 'recovery'))) writePluginSettings(home, 'recovery', { endpoints: [] });
  const host = await startHost(['--home', home], [echoAdapterPlugin, plainPlugin, captureTurnInputsPlugin, ...extra]);
  const get = host.runtime.get.bind(host.runtime);
  const listeners = new Set<{ name: string; read: (payload: unknown) => void }>();
  const push = get('push');
  const send = push.send;
  push.send = (name, payload, client, about) => {
    send(name, payload, client, about);
    for (const listener of listeners) if (listener.name === name) listener.read(payload);
  };
  let stopping: Promise<void> | undefined;
  const stop = () => {
    if (!stopping) {
      open.delete(stop);
      stopping = host.stop();
    }
    return stopping;
  };
  open.add(stop);
  let closing: Promise<void> | undefined;
  return {
    host,
    home,
    members: get('members'),
    topics: get('topics'),
    messages: get('messages'),
    a2a: get('a2a'),
    turnInput: (turnOrId: string | { id: string } | undefined) =>
      (typeof turnOrId === 'string' ? turnInputs.get(turnOrId) : turnOrId ? turnInputs.get(turnOrId.id) : undefined) ?? '',
    inbox: (memberId: string) => inboxFor(plainCtx!, memberId),
    participants: (topicId: string, viewer = 'owner') => topicParticipants(host.runtime, topicId, viewer),
    instances: get('instances'),
    pluginContext: plainCtx!,
    registerAdapter: (name: string, adapter: Adapter) => plainCtx!.implement('adapter', { name, adapter }),
    registerFamilyResolver: (resolver: ModelFamilyResolver) => plainCtx!.implement('model-family', resolver),
    config: configOwnership(get('config')),
    watchPush(name: string, read: (payload: unknown) => void) {
      const listener = { name, read };
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    say: (topicId: string, content: string) => get('a2a').send({ topicId, from: { kind: 'member', id: 'owner' }, content }),
    /** Readable text of the history, as `sender: content`. */
    history: (topicId: string) => {
      const members = get('members');
      return get('messages').page(topicId, { limit: 200 }).map((m) => {
        const who = m.from.kind !== 'member' ? m.from.kind : m.from.id === 'owner' ? 'user' : (members.get(m.from.id)?.handle ?? m.from.id);
        return `${who}${m.status && m.status !== 'completed' ? `(${m.status})` : ''}: ${m.content}`;
      });
    },
    close(keepHome = false) {
      // Once close(true) hands home off to a restarted host, later t.after(() => first.close()) hooks must not remove it.
      if (!closing) {
        closing = (async () => {
          await stop();
          if (!keepHome) await rm(home, { recursive: true, force: true, maxRetries: 5 });
        })();
      }
      return closing;
    },
  };
}

export function consumeCards(t: Awaited<ReturnType<typeof testHost>>, sender: string, consumer: Parameters<Events['card.answering']['accept']>[0]) {
  return t.host.runtime._listen('card.answering', (event) => {
    const { message, accept } = event as Events['card.answering'];
    if (message.from.id === sender) accept(consumer);
  });
}

export async function registerTestNotifier(t: Awaited<ReturnType<typeof testHost>>, id: string) {
  let member!: PluginMember;
  await t.host.runtime.load({
    name: id,
    start(ctx) { member = ctx.get('members').register(ctx, { name: id, handle: id }); },
  });
  return member;
}

/** Leave a turn open during an independent send, before giving its input to the adapter. */
export function pauseTurnInput(t: Awaited<ReturnType<typeof testHost>>) {
  const ready = Promise.withResolvers<void>();
  const off = onPhase(t.pluginContext, Phase.TURN_INIT, () => ready.promise);
  return () => { off(); ready.resolve(); };
}

export function readPluginSettings(home: string, plugin: string): Record<string, unknown> {
  const file = join(home, 'data', plugin, 'settings.json');
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown> : {};
}

export function writePluginSettings(home: string, plugin: string, patch: Record<string, unknown>): void {
  const dir = join(home, 'data', plugin);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'settings.json'), `${JSON.stringify({ ...readPluginSettings(home, plugin), ...patch }, null, 2)}\n`);
}

// Integration fixtures may start child CLIs on shared runners. Tests with a time contract pass their own limit.
/**
 * Stand in for the provider of a registry service and keep, per plugin, what each one registers through `method`;
 * the stand-in's other methods accept anything and undo nothing. Registrations follow plugins as they come and go.
 * `restore` puts the real provider back, and plugins register with it again.
 */
export async function captureRegistrations(runtime: Runtime, service: keyof Services & string, method: string) {
  const registered = new Map<string, unknown[]>();
  const owner = runtime.list().find(({ provides }) => provides.includes(service))?.name;
  if (owner) await runtime.disable(owner);
  const view = (plugin: string) => new Proxy({}, {
    get: (_, name) => name !== method ? (name === 'then' || typeof name === 'symbol' ? undefined : () => () => {}) : (value: unknown) => {
      registered.set(plugin, [...registered.get(plugin) ?? [], value]);
      return () => {
        const rest = registered.get(plugin)?.filter((one) => one !== value) ?? [];
        if (rest.length) registered.set(plugin, rest);
        else registered.delete(plugin);
      };
    },
  });
  const probe = `${service}-probe`;
  await runtime.load({ name: probe, start(ctx) {
    ctx.provide(service, view('') as never, ({ name }) => view(name) as never);
  } });
  return {
    registered,
    async restore() {
      await runtime.unload(probe);
      if (owner) await runtime.enable(owner);
    },
  };
}

export async function until(check: () => boolean, what: string, timeoutMs = 10_000): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

export function onPhase<P extends LifecyclePhase>(
  ctx: Ctx,
  phase: P,
  handle: (context: LifecyclePhases[P]) => void | Promise<void>,
  order?: number,
) {
  return ctx.use({ phase, ...(order !== undefined ? { order } : {}), handle, get: () => ({ title: `test ${phase}` }) });
}

export async function runSessionInit(runtime: Runtime, input: { topicId: string; member: Member; lang?: Lang }) {
  const topic = runtime.get('topics').get(input.topicId)!;
  const lang = input.lang ?? (runtime.has('i18n') ? runtime.get('i18n').lang() : 'zh');
  const ctx = createSessionContext(topic, input.member, lang);
  await runtime.runPipeline(Phase.SESSION_INIT, ctx);
  return ctx;
}

export async function runSessionMcp(runtime: Runtime, input: { topicId: string; member: Member; lang?: Lang }) {
  const topic = runtime.get('topics').get(input.topicId)!;
  const lang = input.lang ?? (runtime.has('i18n') ? runtime.get('i18n').lang() : 'zh');
  const ctx = createSessionContext(topic, input.member, lang);
  await runtime.runPipeline(Phase.SESSION_MCP, ctx);
  return [...ctx.mcpServers];
}

export async function runSessionInput(runtime: Runtime, input: { topicId: string; member: Member; lang?: Lang }) {
  const topic = runtime.get('topics').get(input.topicId)!;
  const lang = input.lang ?? (runtime.has('i18n') ? runtime.get('i18n').lang() : 'zh');
  const ctx = createSessionContext(topic, input.member, lang);
  await runtime.runPipeline(Phase.SESSION_INPUT, ctx);
  return ctx.extraFingerprints;
}

export async function runSessionPrepare(runtime: Runtime, input: { topicId: string; member: Member; lang?: Lang }) {
  const topic = runtime.get('topics').get(input.topicId)!;
  const lang = input.lang ?? (runtime.has('i18n') ? runtime.get('i18n').lang() : 'zh');
  const ctx = createSessionContext(topic, input.member, lang);
  await runtime.runPipeline(Phase.SESSION_PREPARE, ctx);
  return ctx;
}

export async function runTurnInit(runtime: Runtime, input: TurnContextInput) {
  const topic = input.topic ?? runtime.get('topics').get(input.topicId)!;
  const ctx = createTurnContext({ ...input, topic });
  await runtime.runPipeline(Phase.TURN_INIT, ctx);
  return ctx;
}

export async function runTurnContext(runtime: Runtime, input: TurnContextInput) {
  const topic = input.topic ?? runtime.get('topics').get(input.topicId)!;
  const ctx = createTurnContext({ ...input, topic });
  await runtime.runPipeline(Phase.TURN_CONTEXT, ctx);
  return ctx;
}

export function emitTurnEnded(runtime: Runtime, input: Pick<TurnEndContext, 'turn'> & Partial<Omit<TurnEndContext, 'turn'>>): TurnEndContext {
  const ctx: TurnEndContext = {
    turn: input.turn,
    message: input.message,
    discardedReplyId: input.discardedReplyId,
    systemPromptParts: input.systemPromptParts ?? EMPTY_PARTS,
    inputParts: input.inputParts ?? EMPTY_PARTS,
    followUp: input.followUp ?? (() => false),
    claimFailure: input.claimFailure ?? (() => null),
  };
  runtime.emitPhase(Phase.TURN_ENDED, ctx);
  return ctx;
}

export async function runTopicContext(runtime: Runtime, input: { topicId: string; member?: Member; opening?: boolean; floor?: string | null; visibility?: Message['visibility'] }) {
  const topic = runtime.get('topics').get(input.topicId)!;
  const ctx = createTopicContext({ topic, member: input.member, opening: input.opening, floor: input.floor, visibility: input.visibility });
  await runtime.runPipeline(Phase.TOPIC_CONTEXT, ctx);
  return ctx;
}

export async function runTopicCaps(runtime: Runtime, input: { topicId: string; query?: string }) {
  const topic = runtime.get('topics').get(input.topicId)!;
  const ctx = createTopicCapsContext(topic, input.query);
  await runtime.runPipeline(Phase.TOPIC_CAPS, ctx);
  return [...ctx.caps];
}

/** What `topic.context` contributors return, each block in words. */
export async function topicContext(runtime: Runtime, input: { topicId: string; member?: Member; opening?: boolean; floor?: string | null; visibility?: Message['visibility'] }): Promise<string[]> {
  return (await runTopicContext(runtime, input)).blocks.map((block) => blockText(block));
}

/**
 * Isolate npm child processes to a temporary `.npmrc` and cache directory, clearing any inherited `npm_config_*`
 * environment overrides (case-insensitive, e.g. `npm_config_cache` / `NPM_CONFIG_CACHE` / `npm_config_registry`) that
 * otherwise take precedence over `npmrc`. Restores the previous environment on teardown.
 */
export function useIsolatedNpmConfig(
  t: { after(fn: () => void): void },
  prefix: string,
  rcLines: string,
): { rc: string; cacheDir: string } {
  const settings = testDirectory(prefix);
  const rc = join(settings, 'npmrc');
  const cacheDir = join(settings, 'cache');
  const body = rcLines.endsWith('\n') ? rcLines : `${rcLines}\n`;
  writeFileSync(rc, `${body}cache=${cacheDir}\nupdate-notifier=false\n`);
  const saved = new Map<string, string>();
  for (const key of Object.keys(process.env)) {
    if (/^npm_config_/i.test(key) && process.env[key] !== undefined) {
      saved.set(key, process.env[key]!);
      delete process.env[key];
    }
  }
  process.env.npm_config_userconfig = rc;
  process.env.npm_config_cache = cacheDir;
  t.after(() => {
    delete process.env.npm_config_userconfig;
    delete process.env.npm_config_cache;
    for (const [key, value] of saved) process.env[key] = value;
  });
  return { rc, cacheDir };
}
