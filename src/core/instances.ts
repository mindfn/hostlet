import { createHash } from 'node:crypto';
import { isAbsolute } from 'node:path';
import type { CapabilityEntry, Disposer, Plugin } from '../runtime/runtime.ts';
import {
  EMPTY_PARTS, Phase, STAMP_OWNER, createPartsList, promptFingerprintRuns,
  type PartsList, type PromptPart, type StampableContext,
} from '../sdk/hooks.ts';
import type { Lang } from './i18n.ts';
import { HttpError } from './entry.ts';
import { object, type FromSchema } from './ops.ts';
import { configOwnership } from './config.ts';
import { localizeText, type ConfigField } from './config-schema.ts';
import type { Home } from './home.ts';
import { SessionGoneError, TurnFailureError } from './types.ts';
import type { Adapter, ApplyDimension, ApplyMode, ClientLoginMethod, ClientSession, Instance, InstanceEvent, McpServer, Member, QuotaContext, ResolvedKey, SessionRefresh, StartInput, Topic, TurnInput } from './types.ts';
import { createReadCache } from './read-cache.ts';
import { layerEnv, proxyEnv, proxySecrets, withoutProxy } from './spawn.ts';
import { errorText, log } from './util.ts';

const stringValue = { type: 'string' } as const;
const numberValue = { type: 'number' } as const;
const booleanValue = { type: 'boolean' } as const;
export const instanceOutput = object({
  topicId: stringValue, memberId: stringValue, adapter: stringValue, pid: { type: 'integer' }, sessionId: stringValue,
  startedAt: numberValue, lastUsedAt: numberValue, busy: booleanValue, canAppend: booleanValue,
}, ['topicId', 'memberId', 'adapter', 'startedAt', 'lastUsedAt', 'busy', 'canAppend']);

export type InstanceInfo = FromSchema<typeof instanceOutput>;

export type { ApplyDimension } from './types.ts';
export type StartFingerprints = Record<ApplyDimension, string>;

export interface SessionFingerprintEntry {
  readonly source: string;
  readonly value: string;
}

/**
 * Shared public context across `session.prepare`, `session.init`, `session.mcp`, and `session.input`.
 * Resolved credentials (`key` / `env` / `memberEnv`) and redactions stay private inside `instances`.
 */
export interface SessionContext {
  readonly topicId: string;
  readonly topic: Topic;
  readonly member: Member;
  readonly lang: Lang;
  /** Ordered static prompt parts written by `session.init` hooks. */
  readonly systemPrompt: PartsList;
  /** MCP servers contributed by `session.mcp` hooks. */
  readonly mcpServers: readonly McpServer[];
  addMcpServers(servers: readonly McpServer[]): void;
  /** Directories of this computer contributed by `session.input` hooks, for the client to work in beside those the topic refers to. */
  readonly dirs: readonly string[];
  /** A path that is not absolute is passed over: it would be read from wherever the host was started. */
  addDirs(dirs: readonly string[]): void;
  /** Non-text static fingerprints contributed by `session.input` hooks, keyed by apply dimension. */
  readonly extraFingerprints: Readonly<Record<ApplyDimension, readonly SessionFingerprintEntry[]>>;
  addFingerprint(dimension: ApplyDimension, value: string): void;
}

export interface SessionEndContext {
  readonly topicId: string;
  readonly memberId: string;
  readonly sessionId: string;
  readonly reason: SessionEndReason;
  readonly adapter?: string;
  readonly at: number;
}

const DIMENSIONS: readonly ApplyDimension[] = ['prompt', 'tools', 'model', 'options'];

export function createSessionContext(topic: Topic, member: Member, lang: Lang): SessionContext & StampableContext {
  const systemPrompt = createPartsList();
  const mcpServers: McpServer[] = [], dirs: string[] = [];
  const extraFingerprints: Record<ApplyDimension, { source: string; value: string }[]> = {
    prompt: [], tools: [], model: [], options: [],
  };
  return {
    topicId: topic.id,
    topic,
    member,
    lang,
    systemPrompt,
    get mcpServers() { return mcpServers; },
    addMcpServers(servers) { mcpServers.push(...servers); },
    dirs,
    addDirs(paths) { dirs.push(...paths.filter((path) => isAbsolute(path))); },
    extraFingerprints,
    addFingerprint(dimension, value) {
      extraFingerprints[dimension].push({ source: '', value });
    },
    [STAMP_OWNER](plugin: string) {
      systemPrompt[STAMP_OWNER](plugin);
      for (const dim of DIMENSIONS) {
        for (const entry of extraFingerprints[dim]) {
          if (entry.source === '') entry.source = plugin;
        }
      }
    },
  };
}
const APPLY_RANK: Record<ApplyMode, number> = { live: 0, restart: 1, 'new-session': 2 };
/** Sessions older than 15 days open a fresh session on next launch (shorter than the 30-day MCP key overlap). */
export const SESSION_MAX_AGE_MS = 15 * 86_400_000;

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>)
      .filter(([, entry]) => entry !== undefined)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, entry]) => [k, canonical(entry)]));
  }
  return value;
}

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');

const ACCOUNT_LEGACY_KEYS = ['login', 'logout', 'credentialFile', 'checkLogin', 'loginBrowser', 'token'] as const;

function adapterAccountProblem(account: unknown): string | undefined {
  const methods = (account as { methods?: unknown } | null | undefined)?.methods;
  if (!Array.isArray(methods) || methods.length === 0) {
    const legacy = !!account && typeof account === 'object' && ACCOUNT_LEGACY_KEYS.some((key) => key in account);
    return legacy
      ? 'account 仍是旧的单登录写法，请改为 methods: [{ id, name, login, ... }]'
      : 'account.methods 必须是非空数组';
  }
  const seen = new Set<string>();
  for (const method of methods) {
    const id = (method as { id?: unknown } | null | undefined)?.id;
    const name = (method as { name?: unknown } | null | undefined)?.name;
    if (typeof id !== 'string' || !id.trim()) return '每个登录方式都必须有非空的 id';
    if (seen.has(id)) return `登录方式 id 重复：${id}`;
    if (typeof name !== 'string' || !name.trim()) return `登录方式 ${id} 缺少 name`;
    seen.add(id);
  }
  return undefined;
}

function redactionPatterns(redactions: readonly string[]): string[] {
  return [...new Set(redactions.flatMap((secret) => {
    if (!secret) return [];
    const encoded = encodeURIComponent(secret);
    return encoded === secret ? [secret] : [secret, encoded];
  }))].sort((a, b) => b.length - a.length);
}

export function redactText(text: string, redactions: readonly string[]): string {
  const secrets = redactionPatterns(redactions);
  let out = text;
  for (const secret of secrets) out = out.split(secret).join('[REDACTED]');
  return out;
}

function pendingPrefixLength(text: string, patterns: readonly string[]): number {
  const limit = Math.min(text.length, (patterns[0]?.length ?? 1) - 1);
  for (let len = limit; len >= 1; len--) {
    const suffix = text.slice(text.length - len);
    if (patterns.some((pattern) => pattern.startsWith(suffix))) return len;
  }
  return 0;
}

function redactEvent(event: InstanceEvent, redactions: readonly string[]): InstanceEvent {
  if (!redactions.length) return event;
  const clean = (value: string) => redactText(value, redactions);
  switch (event.type) {
    case 'exit':
      return { ...event, reason: clean(event.reason) };
    case 'turn_end':
      return event.error ? { ...event, error: clean(event.error) } : event;
    case 'tool':
      return {
        ...event,
        ...(event.name !== undefined ? { name: clean(event.name) } : {}),
        ...(event.input !== undefined ? { input: clean(event.input) } : {}),
        ...(event.output !== undefined ? { output: clean(event.output) } : {}),
      };
    case 'ask':
      return {
        ...event,
        title: clean(event.title),
        options: event.options.map((option) => ({ ...option, label: clean(option.label) })),
        ...(event.details ? {
          details: {
            ...(event.details.fields ? {
              fields: event.details.fields.map((field) => ({ ...field, label: clean(field.label), value: clean(field.value) })),
            } : {}),
            ...(event.details.code ? {
              code: { ...event.details.code, label: clean(event.details.code.label), text: clean(event.details.code.text) },
            } : {}),
          },
        } : {}),
      };
    case 'model':
      return {
        ...event,
        model: clean(event.model),
        ...(event.configuredModel !== undefined ? { configuredModel: clean(event.configuredModel) } : {}),
      };
    default:
      return event;
  }
}

/** Copy an error with its class and custom properties intact while replacing secret-bearing messages. */
export function redactError(error: unknown, redactions: readonly string[]): unknown {
  if (!(error instanceof Error)) return typeof error === 'string' ? redactText(error, redactions) : error;
  const copy = Object.create(Object.getPrototypeOf(error)) as Error;
  Object.assign(copy, error);
  copy.message = redactText(error.message, redactions);
  if (typeof error.stack === 'string') copy.stack = redactText(error.stack, redactions);
  if (error.cause instanceof Error) copy.cause = redactError(error.cause, redactions);
  else if (typeof error.cause === 'string') copy.cause = redactText(error.cause, redactions);
  else if (error.cause && typeof error.cause === 'object' && 'message' in error.cause && typeof error.cause.message === 'string') {
    copy.cause = { ...error.cause, message: redactText(error.cause.message, redactions) };
  }
  return copy;
}
const normalizeServer = (server: McpServer): McpServer => {
  if (!Array.isArray(server.eager) || server.eager.length) return server;
  const { eager: _eager, ...rest } = server;
  return rest;
};
const stableServer = (server: McpServer) => server.external
  ? server
  : { name: server.name, ...(server.url ? { url: server.url } : {}), ...(server.eager !== undefined ? { eager: server.eager } : {}) };
const sortServers = <T extends { name: string }>(list: T[]) => [...list].sort((a, b) => a.name.localeCompare(b.name));

export interface TopicSessionInfo {
  topicId: string;
  memberId: string;
  updatedAt: number;
  sessionId: string | null;
  adopted: boolean;
  sealed: boolean;
  instance?: InstanceInfo & { context?: { used: number; size: number } };
}

export interface SealableSession {
  topicId: string;
  memberId: string;
  sessionId?: string;
  /** `retiring`: active/starting/delivering instance (retires after current turn); `idle`: settled live instance; `dormant`: stored session without live instance. */
  state: 'retiring' | 'idle' | 'dormant';
  adopted: boolean;
}

export type SessionEndReason = 'sealed' | 'threshold' | 'session' | 'prompt' | 'gone' | 'adopted' | 'adapter' | 'account' | 'expired';
export interface SessionEndInfo {
  memberId: string;
  sessionId: string;
  reason: SessionEndReason;
  at: number;
}

export interface StopScope {
  topicId?: string;
  memberId?: string;
  adapter?: string;
}

export interface AdapterImplementation {
  name: string;
  adapter: Adapter;
}

/**
 * Asks a person for a client's permission. `answer` gives the choice back to the client that asked: it takes effect once,
 * and only while that turn is still running on that instance. Returns whether the question could be put.
 */
type PermissionPrompt = (topicId: string, memberId: string, ask: Extract<InstanceEvent, { type: 'ask' }>, answer: (optionId: string) => void) => boolean;

export type AdapterDetection = { installed: boolean; version?: string; note?: string; [key: string]: unknown };

/**
 * (topic, member) → at most one instance. Instances are created, continued, stopped and reclaimed here and
 * nowhere else. The session id of each pair is kept so a later instance can continue it.
 */
export interface Instances {
  adapters(): { name: string; adapter: Adapter }[];
  /** Check whether this adapter's client is installed, sharing cached probes unless `fresh` is set. */
  detect(name: string, opts?: { fresh?: boolean }): Promise<AdapterDetection>;
  /** Hand a turn to the pair's instance, reporting the resolved adapter before the client can emit turn events. */
  send(topicId: string, memberId: string, input: TurnInput, current: () => boolean, prepare?: (refreshed?: SessionRefresh) => Promise<TurnInput | undefined>,
    onDispatch?: (adapter: string) => void): Promise<void>;
  append(topicId: string, memberId: string, input: TurnInput): Promise<void>;
  /** Whether a turn sent to this pair now could take more input while it runs. */
  canAppend(topicId: string, memberId: string): boolean;
  /** Interrupt the turn handed to an instance, if it has one. */
  interrupt(topicId: string, memberId: string, expectedTurnId?: string): Promise<void> | undefined;
  /**
   * The one stop operation. Without `force`, instances with a running turn are left alone and returned.
   * With `force`, their turn ends as canceled and the process is ended. With `retire` (and without `force`),
   * settled instances stop at once and the rest are marked to be stopped as soon as they settle, so a turn
   * already running finishes first; the next dispatch opens a new instance instead.
   */
  stop(scope: StopScope, opts: { force: boolean; reason?: string; startingOnly?: boolean; retire?: boolean; expectedTurnId?: string }): Promise<InstanceInfo[]>;
  list(): InstanceInfo[];
  /** Frozen read-only snapshot of `session.init` prompt parts for this pair's open instance (empty if unopened). */
  sessionPromptParts(topicId: string, memberId: string): readonly PromptPart[];
  /** The topic's saved sessions and live instances, including sessions no longer usable by the member. */
  topicSessions(topicId: string): TopicSessionInfo[];
  /** Sessions or live instances in `topicId` (optionally for one member) that are currently unsealed and would be sealed by `seal()`. */
  sealable(topicId: string, memberId?: string): SealableSession[];
  sessionEnds(topicId: string): SessionEndInfo[];
  session(topicId: string, memberId: string): string | undefined;
  /** Adapter recorded for this exact saved session, independent of the member's current configuration. */
  storedSessionAdapter(topicId: string, memberId: string, sessionId: string): string | undefined;
  /**
   * The pair's next turn is the first its session has here: there is no session yet, or it was made outside the host
   * and taken in (`adopt`) and has not been given a turn. Whatever a session is given once, when it opens, goes by this.
   */
  opening(topicId: string, memberId: string): boolean;
  /** Whether any topic holds a session the member's client made outside the host, taken in and not yet given a turn. */
  hasAdopted(memberId: string): boolean;
  /** Forget the pair's session: the next instance opens a new one. `threshold` when its context filled up, `session` when the client session can no longer continue, else `sealed`. */
  seal(topicId: string, memberId: string, reason?: 'sealed' | 'threshold' | 'session'): Promise<void>;
  /**
   * The sessions the member's client already has under a directory, as its adapter lists them; `topicId` on one that
   * is some pair's session here already. Throws when the client cannot say.
   */
  sessions(memberId: string, cwd: string): Promise<(ClientSession & { topicId?: string })[]>;
  /**
   * Take a session the member's client made outside the host as the pair's own. Its idle instance is stopped and the
   * session is continued at once, so that one that cannot be (it is open elsewhere, it is gone) is said now and the
   * pair keeps what it had. Refused while the pair has a turn running. `replaced` is the session the pair had; the
   * client still has it.
   */
  adopt(topicId: string, memberId: string, sessionId: string): Promise<{ sessionId: string; replaced?: string; ms: number; /** How full its context is, when the client said so while loading it. */ context?: { used: number; size: number } }>;
  /** Throws unless the adapter's client can run with this key: what an adapter can take is what it declares, checked here and nowhere else. */
  accepts(adapterName: string, key: ResolvedKey): void;
  /** The credential behind an id a member names, from the one credential store that owns the id; undefined when it is gone. */
  resolveKey(id: string): Promise<ResolvedKey | undefined>;
  /** Fields a plugin adds to every member's form (a threshold of its own, say), kept with the member's other options. */
  registerOptions(fields: MemberOptionsProvider): Disposer;
  /** Work a plugin keeps running for members outside their turns. Its owner is asked each time; nothing is copied. */
  registerWork(read: MemberJobs): Disposer;
  /** What the registered owners are running for this member now, in every topic. */
  work(memberId: string): MemberJob[];
}

/** One piece of work that runs outside a turn. `about` is left out when not everyone in its topic may read it. */
export interface MemberJob {
  id: string;
  topicId: string;
  kind: string;
  startedAt: number;
  about?: string;
  address: string;
}
export type MemberJobs = (memberId: string) => MemberJob[];

/** A credential store. It owns the ids starting with `prefix`; the one store without a prefix owns every other id. */
export interface KeyProvider {
  readonly prefix?: string;
  resolve(id: string): ResolvedKey | undefined | Promise<ResolvedKey | undefined>;
}

/** What a plugin adds to the form of a member on this adapter. */
export type MemberOptionsProvider = (adapter: string) => ConfigField[] | Promise<ConfigField[]>;

declare module '../runtime/runtime.ts' {
  interface Services {
    instances: Instances;
  }
  interface Capabilities {
    adapter: AdapterImplementation;
    'permission-prompt': PermissionPrompt;
    'key-provider': KeyProvider;
  }
  interface Events {
    /** What a topic's sessions query shows changed: a saved session or a live instance there. Coalesced per tick. */
    'sessions.changed': { topicId: string };
    'instance.event': { topicId: string; memberId: string; event: InstanceEvent; adapter?: string };
    /** A credential changed in place (edited, removed, logged in or out): what resolves for its id is different now. */
    'key.changed': { id: string };
    /** The active registration of this adapter changed. */
    'adapter.changed': { name: string };
  }
  interface PipelinePhases {
    /** Pure, read-only static prompt segments for a session; joined in order and hashed into the `prompt` fingerprint. */
    'session.init': SessionContext;
    /** Pure, read-only MCP servers to hand to a member's CLI when its instance starts. */
    'session.mcp': SessionContext;
    /** Pure, read-only non-text static inputs: more directories to work in, and fingerprints of what a client reads by itself (e.g. skill links or native MCP files), keyed by apply dimension. */
    'session.input': SessionContext;
    /** Side-effecting preparation run right before starting or restarting an instance (e.g. syncing skill symlinks or reconciling notices). Never called during change checks. */
    'session.prepare': SessionContext;
  }
  interface EventPhases {
    /** A pair's client session ended (sealed, switched adapter/account, expired, gone, prompt reset, or replaced by adopt). */
    'session.ended': SessionEndContext;
  }
}

interface PendingStream {
  kind: 'text' | 'thinking';
  turn: string;
  message?: string;
  buffer: string;
}

interface Handle {
  topicId: string;
  memberId: string;
  adapter: string;
  instance: Instance;
  sessionId?: string;
  startedAt: number;
  lastUsedAt: number;
  busyTurn?: string;
  /** Set while the current turn is the first delivery into an externally adopted session. */
  adoptedFirstTurn?: { turnId: string; sessionId: string };
  /** Why this instance is to be ended once it settles: its adapter was replaced or unloaded. */
  retire?: string;
  /** Set once this instance's session was sealed while active: reject appends, never persist the old session back, and record its end when an ID arrives. */
  sealed?: 'sealed' | 'threshold' | 'session';
  /** True while a freshly opened session has not yet been dispatched its first opening turn. */
  awaitingOpening?: boolean;
  /** Whether it can take more input while it runs, as the registration it was opened with declared. */
  canAppend: boolean;
  refreshed?: SessionRefresh;
  fingerprints?: StartFingerprints;
  liveToolsFingerprint?: string;
  liveEnvFingerprint?: string;
  systemPromptParts?: readonly PromptPart[];
  redactions?: string[];
  errorRedactions?: string[];
  pendingStream?: PendingStream;
  /** How full the session's context is, as its client last said. */
  context?: { used: number; size: number };
}

type Row = Record<string, string | number | null>;
type SessionRow = {
  topic_id: string;
  member_id: string;
  session_id: string | null;
  adapter: string | null;
  adopted: number;
  updated_at: number;
};
type FingerprintRow = {
  session_id: string;
  adapter: string;
  prompt: string;
  tools: string;
  model: string;
  options: string;
};

export const instancesPlugin = (home: Home): Plugin => ({
  name: 'instances',
  core: true,
  start(ctx) {
    const { db } = ctx.get('store');
    const config = configOwnership(ctx.get('config'));
    const currentLang = () => ctx.when('i18n')?.lang() ?? 'zh';
    const members = ctx.get('members');
    const topics = ctx.get('topics');
    db.exec(`CREATE TABLE IF NOT EXISTS sessions (
      topic_id TEXT NOT NULL, member_id TEXT NOT NULL, session_id TEXT, updated_at INTEGER NOT NULL,
      adapter TEXT, adopted INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (topic_id, member_id)
    );
    CREATE TABLE IF NOT EXISTS session_fingerprints (
      topic_id TEXT NOT NULL, member_id TEXT NOT NULL,
      session_id TEXT NOT NULL, adapter TEXT NOT NULL,
      prompt TEXT NOT NULL, tools TEXT NOT NULL, model TEXT NOT NULL, options TEXT NOT NULL,
      PRIMARY KEY (topic_id, member_id)
    );
    CREATE TABLE IF NOT EXISTS session_ends (
      topic_id TEXT NOT NULL, member_id TEXT NOT NULL, session_id TEXT NOT NULL,
      reason TEXT NOT NULL, at INTEGER NOT NULL,
      PRIMARY KEY (topic_id, member_id, session_id)
    );
    CREATE TABLE IF NOT EXISTS session_starts (
      topic_id TEXT NOT NULL, member_id TEXT NOT NULL, session_id TEXT NOT NULL,
      started_at INTEGER NOT NULL,
      PRIMARY KEY (topic_id, member_id, session_id)
    );
    CREATE TABLE IF NOT EXISTS session_keys (
      topic_id TEXT NOT NULL, member_id TEXT NOT NULL, session_id TEXT NOT NULL,
      key_id TEXT NOT NULL,
      PRIMARY KEY (topic_id, member_id)
    )`);
    for (const declaration of [
      { key: 'a2a.autoAllow', kind: 'boolean' as const, default: true, label: { default: '自动答复允许项', translations: { zh: '自动答复允许项', en: 'Auto-approve client prompts' } }, section: 'clientPermissions', description: { default: '自动答复客户端明确提供的允许选项；需要人工确认的请求仍进收件箱。', translations: { zh: '自动答复客户端明确提供的允许选项；需要人工确认的请求仍进收件箱。', en: 'Automatically answer explicit allow options from clients; prompts requiring confirmation still go to the inbox.' } } },
      { key: 'instances.keepAlive', kind: 'boolean' as const, default: true, label: { default: '回合后保留进程', translations: { zh: '回合后保留进程', en: 'Keep processes alive' } }, section: 'runtime', description: { default: '关闭后每轮结束即退出客户端进程。', translations: { zh: '关闭后每轮结束即退出客户端进程。', en: 'When off, client processes exit after each turn finishes.' } } },
      { key: 'instances.idleMinutes', kind: 'number' as const, default: 30, minimum: 1, maximum: 1440, unit: 'minutes' as const, presets: [5, 10, 15, 30, 60, 120, 240], section: 'runtime', label: { default: '空闲回收时长', translations: { zh: '空闲回收时长', en: 'Idle instance timeout' } }, description: { default: '实例空闲超过该时长后自动回收。', translations: { zh: '实例空闲超过该时长后自动回收。', en: 'Recycle an idle instance after this many minutes.' } } },
      { key: 'instances.max', kind: 'number' as const, default: 8, minimum: 1, maximum: 64, unit: 'count' as const, presets: [1, 2, 4, 6, 8, 12, 16, 24, 32], section: 'runtime', label: { default: '最大并发实例数', translations: { zh: '最大并发实例数', en: 'Max active instances' } }, description: { default: '最多同时保留的实例数；超出时回收最久没用的空闲实例。', translations: { zh: '最多同时保留的实例数；超出时回收最久没用的空闲实例。', en: 'Maximum active instances kept at once; least-recently-used idle instances are recycled first.' } } },
    ]) ctx.effect(config.declare({ scope: 'settings', owner: 'core', fields: [declaration] }));

    const adapters = new Map<string, CapabilityEntry<'adapter'>[]>();
    const adapterOf = (name: string) => adapters.get(name)?.at(-1)?.value.adapter;
    const currentAdapters = () => [...adapters.values()].map((stack) => stack.at(-1)!);
    ctx.guardCapability('adapter', ({ name, adapter }) => {
      if (adapter.account) {
        const problem = adapterAccountProblem(adapter.account);
        if (problem) throw new Error(`${adapter.title ?? name} 的账号声明不合契约：${problem}`);
      }
    });
    for (const registration of ctx.runtime.implementations('adapter')) {
      const stack = adapters.get(registration.value.name) ?? [];
      stack.push(registration);
      adapters.set(registration.value.name, stack);
    }
    const handles = new Map<string, Handle>();
    const externalMcpStarts = new Map<string, Map<string, string>>();
    const starting = new Map<string, Promise<Handle | undefined>>();
    // A ready instance still needs protection from reclamation until its awaited send can take it.
    const delivering = new Map<string, string>();
    const stopping = new Map<string, Promise<void>>();
    const key = (topicId: string, memberId: string) => `${topicId}:${memberId}`;
    const push = ctx.get('push');
    const selectSession = db.prepare('SELECT topic_id, member_id, session_id, adapter, adopted, updated_at FROM sessions WHERE topic_id = ? AND member_id = ?');
    const selectAdopted = db.prepare('SELECT 1 FROM sessions WHERE member_id = ? AND adopted = 1 AND session_id IS NOT NULL LIMIT 1');
    const selectTopicSessions = db.prepare('SELECT topic_id, member_id, session_id, adapter, adopted, updated_at FROM sessions WHERE topic_id = ?');
    const selectSessionKey = db.prepare('SELECT session_id, key_id FROM session_keys WHERE topic_id = ? AND member_id = ?');
    const upsertSessionKey = db.prepare(`INSERT INTO session_keys (topic_id, member_id, session_id, key_id) VALUES (?, ?, ?, ?)
      ON CONFLICT(topic_id, member_id) DO UPDATE SET session_id = excluded.session_id, key_id = excluded.key_id`);
    const deleteSessionKey = db.prepare('DELETE FROM session_keys WHERE topic_id = ? AND member_id = ?');
    const selectFingerprints = db.prepare('SELECT session_id, adapter, prompt, tools, model, options FROM session_fingerprints WHERE topic_id = ? AND member_id = ?');
    const upsertFingerprints = db.prepare(`INSERT INTO session_fingerprints (topic_id, member_id, session_id, adapter, prompt, tools, model, options)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(topic_id, member_id) DO UPDATE SET
        session_id = excluded.session_id, adapter = excluded.adapter,
        prompt = excluded.prompt, tools = excluded.tools, model = excluded.model, options = excluded.options`);
    const deleteFingerprints = db.prepare('DELETE FROM session_fingerprints WHERE topic_id = ? AND member_id = ?');
    const upsertSessionEnd = db.prepare(`INSERT INTO session_ends (topic_id, member_id, session_id, reason, at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(topic_id, member_id, session_id) DO UPDATE SET reason = excluded.reason, at = excluded.at`);
    const insertSessionEndIfAbsent = db.prepare(`INSERT INTO session_ends (topic_id, member_id, session_id, reason, at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(topic_id, member_id, session_id) DO NOTHING`);
    const deleteSessionEnd = db.prepare('DELETE FROM session_ends WHERE topic_id = ? AND member_id = ? AND session_id = ?');
    const selectSessionEnd = db.prepare('SELECT 1 FROM session_ends WHERE topic_id = ? AND member_id = ? AND session_id = ?');
    const selectLatestSessionEnd = db.prepare('SELECT reason FROM session_ends WHERE topic_id = ? AND member_id = ? ORDER BY at DESC LIMIT 1');
    const selectTopicSessionEnds = db.prepare('SELECT member_id, session_id, reason, at FROM session_ends WHERE topic_id = ?');
    const selectSessionStart = db.prepare('SELECT started_at FROM session_starts WHERE topic_id = ? AND member_id = ? AND session_id = ?');
    const insertSessionStartIfAbsent = db.prepare(`INSERT INTO session_starts (topic_id, member_id, session_id, started_at) VALUES (?, ?, ?, ?)
      ON CONFLICT(topic_id, member_id, session_id) DO NOTHING`);
    const upsertSessionStart = db.prepare(`INSERT INTO session_starts (topic_id, member_id, session_id, started_at) VALUES (?, ?, ?, ?)
      ON CONFLICT(topic_id, member_id, session_id) DO UPDATE SET started_at = excluded.started_at`);
    const deleteSessionStart = db.prepare('DELETE FROM session_starts WHERE topic_id = ? AND member_id = ? AND session_id = ?');
    const sessionStartedAt = (topicId: string, memberId: string, saved: SessionRow): number => {
      if (!saved.session_id) return saved.updated_at;
      const row = selectSessionStart.get(topicId, memberId, saved.session_id) as { started_at?: number } | undefined;
      return row?.started_at ?? saved.updated_at;
    };
    const recordSessionEnd = (topicId: string, memberId: string, sessionId: string | null | undefined, reason: SessionEndReason, adapter?: string | null, ifAbsent = false) => {
      if (!sessionId) return;
      const at = Date.now();
      const result = ifAbsent
        ? insertSessionEndIfAbsent.run(topicId, memberId, sessionId, reason, at)
        : upsertSessionEnd.run(topicId, memberId, sessionId, reason, at);
      if (ifAbsent && Number(result.changes) === 0) return;
      changed(topicId);
      ctx.runtime.emitPhase(Phase.SESSION_ENDED, { topicId, memberId, sessionId, reason, ...(adapter ? { adapter } : {}), at });
    };
    const clearSessionEnd = (topicId: string, memberId: string, sessionId: string) => {
      deleteSessionEnd.run(topicId, memberId, sessionId);
    };
    const latestSessionEnd = (topicId: string, memberId: string): SessionEndReason | undefined => {
      const row = selectLatestSessionEnd.get(topicId, memberId) as { reason?: SessionEndReason } | undefined;
      return row?.reason;
    };
    const sessionMatches = (row: SessionRow, member: Member | undefined) => {
      if (!member || row.adapter !== member.adapter) return false;
      if (!row.session_id) return true;
      if (selectSessionEnd.get(row.topic_id, row.member_id, row.session_id) !== undefined) return false;
      const savedKey = selectSessionKey.get(row.topic_id, row.member_id) as { session_id: string; key_id: string } | undefined;
      return !savedKey || savedKey.session_id !== row.session_id || savedKey.key_id === (member.key ?? '');
    };
    const sessionRow = (topicId: string, memberId: string) => {
      const row = selectSession.get(topicId, memberId) as SessionRow | undefined;
      return row && sessionMatches(row, members.get(memberId)) ? row : undefined;
    };
    const savedFingerprints = (topicId: string, memberId: string, sessionId: string, adapterName: string): StartFingerprints | undefined => {
      const row = selectFingerprints.get(topicId, memberId) as FingerprintRow | undefined;
      if (!row || row.session_id !== sessionId || row.adapter !== adapterName) return undefined;
      return { prompt: row.prompt, tools: row.tools, model: row.model, options: row.options };
    };
    const saveFingerprints = (topicId: string, memberId: string, sessionId: string | undefined, adapterName: string, fp: StartFingerprints | undefined) => {
      if (!sessionId || !fp) return;
      upsertFingerprints.run(topicId, memberId, sessionId, adapterName, fp.prompt, fp.tools, fp.model, fp.options);
    };
    const clearSession = (topicId: string, memberId: string) => {
      changed(topicId);
      db.prepare('UPDATE sessions SET session_id = NULL, adopted = 0, updated_at = ? WHERE topic_id = ? AND member_id = ?')
        .run(Date.now(), topicId, memberId);
      deleteFingerprints.run(topicId, memberId);
      deleteSessionKey.run(topicId, memberId);
    };
    /** The mark belongs to the session: saving the same id again keeps it, another id takes the one given. */
    const saveSession = (topicId: string, memberId: string, sessionId: string | null, adopted = false) => {
      const now = Date.now();
      const member = members.get(memberId);
      db.prepare(`INSERT INTO sessions (topic_id, member_id, session_id, adapter, adopted, updated_at) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(topic_id, member_id) DO UPDATE SET adopted = CASE WHEN excluded.session_id IS sessions.session_id THEN sessions.adopted ELSE excluded.adopted END,
          session_id = excluded.session_id, adapter = excluded.adapter, updated_at = excluded.updated_at`)
        .run(topicId, memberId, sessionId, member?.adapter ?? null, adopted ? 1 : 0, now);
      if (sessionId) {
        upsertSessionKey.run(topicId, memberId, sessionId, member?.key ?? '');
        if (adopted) upsertSessionStart.run(topicId, memberId, sessionId, now);
        else insertSessionStartIfAbsent.run(topicId, memberId, sessionId, now);
        clearSessionEnd(topicId, memberId, sessionId);
      } else {
        deleteSessionKey.run(topicId, memberId);
      }
    };
    const info = (handle: Handle): InstanceInfo => ({
      topicId: handle.topicId,
      memberId: handle.memberId,
      adapter: handle.adapter,
      ...(handle.instance.pid !== undefined ? { pid: handle.instance.pid } : {}),
      ...(handle.sessionId ? { sessionId: handle.sessionId } : {}),
      startedAt: handle.startedAt,
      lastUsedAt: handle.lastUsedAt,
      busy: handle.busyTurn !== undefined,
      canAppend: handle.canAppend,
    });
    /* The instance list is a pushed collection keyed `${topicId}:${memberId}`: each change sends only the rows that
       differ from what was last sent, in the shape GET /api/instances returns. Then, once per tick, which topics' sessions
       changed (a topic whose instance row changed, or whose saved session was written). */
    const touchedTopics = new Set<string>();
    const pushed = push.collection<InstanceInfo>('instances', {
      list: () => [...handles.values()].map(info),
      key: (item) => key(item.topicId, item.memberId),
      synced: ({ upserted, removed }) => { for (const item of [...upserted, ...removed]) touchedTopics.add(item.topicId); },
    });
    let flushing = false, active = true;
    ctx.effect(() => { active = false; });   /* a flush still queued when the host stops sends nothing */
    const flush = () => {
      flushing = false;
      if (!active) return;
      const topicIds = [...touchedTopics];
      touchedTopics.clear();
      for (const topicId of topicIds) ctx.runtime.emit('sessions.changed', { topicId });
    };
    const changed = (topicId?: string) => {
      if (topicId) touchedTopics.add(topicId);
      pushed.sync();   /* queued first, so its rows go out (and add their topics) before the flush below */
      if (flushing) return;
      flushing = true;
      queueMicrotask(flush);
    };

    const AUTO_SEALED_SESSION_HINT = '宿主已自动封存原会话，重试或继续发送消息将开启新会话。';
    const ADOPTED_SESSION_FAILURE_HINT = '当前会话为外部接管会话，宿主已保留绑定、未自动封存；如需继续，请手动封存会话后重试。';
    const appendSessionFailureHint = (error: string | undefined, hint: string) => {
      const base = error?.trim();
      return base ? (base.includes(hint) ? base : `${base}\n${hint}`) : hint;
    };

    const dispatchEvent = (handle: Handle, event: InstanceEvent) => {
      const k = key(handle.topicId, handle.memberId);
      if (event.type === 'ask') {
        const allow = config.get<boolean>('settings', 'a2a.autoAllow') ? event.options.find((option) => option.kind?.startsWith('allow')) : undefined;
        if (allow) {
          handle.instance.answer(event.askId, allow.id);
          return;
        }
        const promptPermission = ctx.runtime.implementation('permission-prompt')?.value;
        const { turn, askId } = event;
        let answered = false;
        const answer = (optionId: string) => {
          if (answered || handles.get(k) !== handle || handle.busyTurn !== turn) return;
          answered = true;
          handle.instance.answer(askId, optionId);
        };
        if (!promptPermission?.(handle.topicId, handle.memberId, event, answer)) {
          void stopHandle(handle, true, '客户端需要人工确认，但没有权限确认入口').then(() => changed());
          return;
        }
      }
      if (event.type === 'turn_start') handle.busyTurn = event.turn;
      if (event.type === 'usage' && event.usage.contextUsed !== undefined && event.usage.contextSize) handle.context = { used: event.usage.contextUsed, size: event.usage.contextSize };
      const sessionChanged = event.type === 'session' && event.id !== handle.sessionId;
      if (event.type === 'session') {
        if (sessionChanged && handle.sessionId) handle.context = undefined;
        handle.sessionId = event.id;
        if (handle.sealed) {
          recordSessionEnd(handle.topicId, handle.memberId, event.id, handle.sealed, handle.adapter, true);
        } else if (selectSessionEnd.get(handle.topicId, handle.memberId, event.id) === undefined) {
          saveSession(handle.topicId, handle.memberId, event.id);
        }
      }
      let autoSealSessionId: string | undefined;
      if (event.type === 'turn_end') {
        const adoptedFirstTurn = handle.adoptedFirstTurn?.turnId === event.turn ? handle.adoptedFirstTurn : undefined;
        handle.adoptedFirstTurn = undefined;
        handle.busyTurn = undefined;
        handle.lastUsedAt = Date.now();
        if (event.outcome === 'completed' && !handle.sealed && handle.sessionId && handle.fingerprints) {
          saveFingerprints(handle.topicId, handle.memberId, handle.sessionId, handle.adapter, handle.fingerprints);
        }
        if (event.outcome === 'failed' && event.failure === 'session') {
          const saved = sessionRow(handle.topicId, handle.memberId);
          if (adoptedFirstTurn) {
            if (!handle.sealed && saved?.session_id === adoptedFirstTurn.sessionId) {
              // Keep first-delivery external adopted sessions bound for manual confirmation, matching SessionGoneError.
              db.prepare('UPDATE sessions SET adopted = 1 WHERE topic_id = ? AND member_id = ? AND session_id = ?')
                .run(handle.topicId, handle.memberId, adoptedFirstTurn.sessionId);
              event = { ...event, error: appendSessionFailureHint(event.error, ADOPTED_SESSION_FAILURE_HINT) };
            }
          } else {
            const topic = topics.get(handle.topicId);
            const candidateSessionId = handle.sessionId ?? saved?.session_id ?? undefined;
            const sameSession = !saved?.session_id || !handle.sessionId || saved.session_id === handle.sessionId;
            const stillCurrent = handles.get(k) === handle || (!!handle.sessionId && saved?.session_id === handle.sessionId);
            if (!handle.sealed && topic && !topic.deletedAt && topic.archivedAt === null && candidateSessionId && sameSession && stillCurrent) {
              autoSealSessionId = candidateSessionId;
              event = { ...event, error: appendSessionFailureHint(event.error, AUTO_SEALED_SESSION_HINT) };
            }
          }
        }
        // Retired while this turn ran: end it now that it settled, before the turn's end is published,
        // so what dispatches next waits for the stop and opens a new instance under the current adapter.
        retireIfSettled(handle);
      }
      if (event.type === 'exit') {
        handles.delete(k);
        handle.adoptedFirstTurn = undefined;
        if (handle.busyTurn) {
          const turn = handle.busyTurn;
          handle.busyTurn = undefined;
          ctx.runtime.emit('instance.event', {
            topicId: handle.topicId, memberId: handle.memberId, adapter: handle.adapter,
            event: { type: 'turn_end', turn, outcome: 'failed', error: `进程退出：${event.reason}` },
          });
        }
      }
      ctx.runtime.emit('instance.event', { topicId: handle.topicId, memberId: handle.memberId, adapter: handle.adapter, event });
      if (autoSealSessionId) {
        const currentSaved = sessionRow(handle.topicId, handle.memberId);
        const alreadyEnded = selectSessionEnd.get(handle.topicId, handle.memberId, autoSealSessionId) !== undefined;
        if (!handle.sealed && !alreadyEnded && (!currentSaved?.session_id || currentSaved.session_id === autoSealSessionId)) {
          void instances.seal(handle.topicId, handle.memberId, 'session');
        }
      }
      if (sessionChanged || event.type === 'turn_end' || event.type === 'exit' || event.type === 'turn_start') changed();
      if (event.type === 'turn_end' && !config.get<boolean>('settings', 'instances.keepAlive')) {
        void instances.stop({ topicId: handle.topicId, memberId: handle.memberId }, { force: false });
      }
    };

    const flushPendingStream = (handle: Handle) => {
      const pending = handle.pendingStream;
      if (!pending) return;
      handle.pendingStream = undefined;
      if (!pending.buffer) return;
      const delta = redactText(pending.buffer, handle.redactions ?? []);
      if (!delta) return;
      dispatchEvent(handle, pending.kind === 'text'
        ? { type: 'text', turn: pending.turn, delta, ...(pending.message !== undefined ? { message: pending.message } : {}) }
        : { type: 'thinking', turn: pending.turn, delta });
    };

    const onEvent = (handle: Handle, rawEvent: InstanceEvent) => {
      const k = key(handle.topicId, handle.memberId);
      if (handles.get(k) !== handle && rawEvent.type !== 'turn_end') return; // a reclaimed instance has nothing more to say
      if ('turn' in rawEvent && rawEvent.turn !== undefined && handle.busyTurn !== rawEvent.turn
        && (rawEvent.type !== 'turn_start' || handle.busyTurn !== undefined)) return;
      const redactions = handle.redactions ?? [];
      const errorRedactions = handle.errorRedactions ?? redactions;
      if (rawEvent.type === 'text' || rawEvent.type === 'thinking') {
        const pending = handle.pendingStream;
        if (pending && (pending.kind !== rawEvent.type || pending.turn !== rawEvent.turn
          || (rawEvent.type === 'text' && pending.message !== rawEvent.message))) {
          flushPendingStream(handle);
        }
        const patterns = redactionPatterns(redactions);
        if (!patterns.length) {
          dispatchEvent(handle, rawEvent);
          return;
        }
        if (rawEvent.type === 'text' && rawEvent.delta === '' && !handle.pendingStream) {
          dispatchEvent(handle, rawEvent);
          return;
        }
        const combined = (handle.pendingStream?.buffer ?? '') + rawEvent.delta;
        const redacted = redactText(combined, patterns);
        const hold = pendingPrefixLength(redacted, patterns);
        const safe = hold ? redacted.slice(0, -hold) : redacted;
        const tail = hold ? redacted.slice(-hold) : '';
        handle.pendingStream = tail
          ? {
            kind: rawEvent.type,
            turn: rawEvent.turn,
            ...(rawEvent.type === 'text' && rawEvent.message !== undefined ? { message: rawEvent.message } : {}),
            buffer: tail,
          }
          : undefined;
        if (safe) {
          dispatchEvent(handle, rawEvent.type === 'text'
            ? { type: 'text', turn: rawEvent.turn, delta: safe, ...(rawEvent.message !== undefined ? { message: rawEvent.message } : {}) }
            : { type: 'thinking', turn: rawEvent.turn, delta: safe });
        }
        return;
      }
      if (rawEvent.type === 'tool' || rawEvent.type === 'ask' || rawEvent.type === 'turn_end' || rawEvent.type === 'exit' || rawEvent.type === 'turn_start') {
        flushPendingStream(handle);
      }
      dispatchEvent(handle, redactEvent(rawEvent, rawEvent.type === 'exit' || rawEvent.type === 'turn_end' ? errorRedactions : redactions));
    };

    /** A member whose client can list the sessions it has, which is also its word that one made outside the host can be continued here. */
    const outside = (memberId: string) => {
      const member = members.get(memberId);
      if (!member || member.kind !== 'agent') throw new Error(`没有这个成员：${memberId}`);
      const adapter = adapterOf(member.adapter);
      if (!adapter) throw new Error(`成员 ${member.name} 用的适配器 ${member.adapter} 没有加载`);
      if (!adapter.sessions) throw new Error(`${adapter.title} 不能列出它已有的会话，外面开的会话接不进来`);
      return { member, adapter };
    };

    // Each credential id has one owner: the store whose prefix it starts with, else the one store without a prefix.
    ctx.guardCapability('key-provider', ({ prefix }, plugin) => {
      for (const { plugin: other, value } of ctx.runtime.implementations('key-provider')) {
        const theirs = value.prefix;
        if (!prefix && !theirs) throw new Error(`${plugin} 与 ${other} 都没有声明凭据编号前缀：同一个编号只能归一个凭据库`);
        if (prefix && theirs && (prefix.startsWith(theirs) || theirs.startsWith(prefix))) {
          throw new Error(`${plugin} 的凭据编号前缀「${prefix}」与 ${other} 的「${theirs}」重叠`);
        }
      }
    });
    /** The key a member names, for its client; a member naming a key that is gone is not started without it. */
    const resolveKey = async (id: string) => {
      const stores = ctx.runtime.implementations('key-provider');
      const owner = stores.find(({ value }) => value.prefix && id.startsWith(value.prefix)) ?? stores.find(({ value }) => !value.prefix);
      return owner?.value.resolve(id);
    };
    const optionProviders = new Set<{ fields: MemberOptionsProvider }>();
    const workOwners = new Set<{ read: MemberJobs }>();
    /**
     * The credential a member names, for its client. Its proxy variables come apart as `proxyEnv`, which goes beneath the
     * member's own env (one credential serves several members); the rest of what a login sets stays above it.
     */
    const keyOf = async (adapter: string, id?: string): Promise<Pick<QuotaContext, 'key' | 'env'> & { proxyEnv?: NodeJS.ProcessEnv }> => {
      if (!id) return {};
      const key = await resolveKey(id);
      if (!key) throw new HttpError(404, '所选密钥或账号不在了，到成员的「编辑」里重新选择');
      instances.accepts(adapter, key);
      const proxy = proxyEnv(key.env);
      if ('adapter' in key) return { env: withoutProxy(key.env), ...(proxy ? { proxyEnv: proxy } : {}) };
      const { env: _env, ...apiKey } = key;
      return { key: apiKey, ...(proxy ? { proxyEnv: proxy } : {}) };
    };
    /** Where the member's env is not involved, a login's proxy simply stays with its env. */
    const clientEnv = ({ env, proxyEnv: proxy }: { env?: NodeJS.ProcessEnv; proxyEnv?: NodeJS.ProcessEnv }) => env && proxy ? layerEnv(proxy, env) : env;

    const resolveCredentials = async (member: Member) => {
      const { proxyEnv: credentialProxy, ...keyInput } = await keyOf(member.adapter, member.key);
      const resolvedMemberEnv = config.resolveMemberEnv(member.env ?? {});
      const memberEnv = layerEnv(credentialProxy, resolvedMemberEnv.env);
      // What the client's proxy variables come to: the host's (process and system settings), then the credential's and the member's.
      const liveEnv = layerEnv(proxyEnv(process.env), memberEnv);
      const redactions = [...new Set(resolvedMemberEnv.redactions)];
      const errorRedactions = [...new Set([...redactions, ...(keyInput.key?.apiKey ? [keyInput.key.apiKey] : []), ...proxySecrets(liveEnv)])];
      return { keyInput, memberEnv, liveEnv, redactions, errorRedactions };
    };

    const collectStartInput = async (
      topicId: string,
      member: Member,
      prepared?: { credentials: Awaited<ReturnType<typeof resolveCredentials>>; context: SessionContext & StampableContext },
    ) => {
      const topic = topics.get(topicId);
      if (!topic || topic.deletedAt) throw new Error(`没有这个 topic：${topicId}`);
      const lang = prepared?.context.lang ?? currentLang();
      const sessionCtx = prepared?.context ?? createSessionContext(topic, member, lang);
      const credentials = prepared?.credentials ?? await resolveCredentials(member);
      await ctx.runtime.runPipeline(Phase.SESSION_INIT, sessionCtx);
      await ctx.runtime.runPipeline(Phase.SESSION_MCP, sessionCtx);
      await ctx.runtime.runPipeline(Phase.SESSION_INPUT, sessionCtx);

      const { keyInput, memberEnv, liveEnv, redactions, errorRedactions } = credentials;
      const systemPromptParts = sessionCtx.systemPrompt.snapshot();
      const systemPrompt = sessionCtx.systemPrompt.isEmpty ? undefined : sessionCtx.systemPrompt.join('\n\n');
      const mcpServers = sessionCtx.mcpServers.map(normalizeServer);

      const extraFor = (dim: ApplyDimension) => sessionCtx.extraFingerprints[dim]
        .map(({ source, value }) => [source, value] as const)
        .sort(([a], [b]) => a.localeCompare(b));
      const referred = topics.refsOf(topicId).map((ref) => ref.path);
      const dirs = sessionCtx.dirs.length ? [...new Set([...referred, ...sessionCtx.dirs])] : referred;
      const { model, ...otherOptions } = member.options;
      const promptParts = promptFingerprintRuns(systemPromptParts);
      const fingerprints: StartFingerprints = {
        prompt: digest({ pieces: promptParts, extra: extraFor('prompt') }),
        tools: digest({ servers: sortServers(mcpServers.map(stableServer)), extra: extraFor('tools') }),
        model: digest({ model: model ?? null, extra: extraFor('model') }),
        options: digest({
          cwd: topic.dir, dirs,
          key: keyInput.key
            ? { protocol: keyInput.key.protocol, endpoint: keyInput.key.endpoint ?? '', apiKey: digest(keyInput.key.apiKey) }
            : keyInput.env
              ? Object.entries(keyInput.env).sort(([a], [b]) => a.localeCompare(b)).map(([key, value]) => [key, value === undefined ? null : digest(value)])
              : null,
          options: otherOptions,
          extra: extraFor('options'),
        }),
      };
      const liveToolsFingerprint = digest({ servers: sortServers(mcpServers), extra: extraFor('tools') });
      const liveEnvFingerprint = digest(Object.entries(liveEnv).sort(([a], [b]) => a.localeCompare(b)).map(([key, value]) => [key, value === undefined ? null : digest(value)]));
      return {
        startInputBase: {
          cwd: topic.dir, dirs,
          ...(systemPrompt !== undefined ? { systemPrompt, lang } : {}),
          mcpServers, ...keyInput, ...(Object.keys(memberEnv).length ? { memberEnv } : {}), options: member.options,
        },
        systemPromptParts,
        fingerprints, liveToolsFingerprint, liveEnvFingerprint, redactions, errorRedactions,
      };
    };

    const ensure = async (topicId: string, memberId: string, current: () => boolean, ownerTurnId?: string): Promise<Handle | undefined> => {
      const k = key(topicId, memberId);
      // Adapter absence right now may mean a reload is between stop and start rather than the adapter being
      // gone: wait for reloads in flight to settle, then judge. The whole round — the wait, the fingerprint
      // decision, the final check — goes by one registration; if the registration changed underneath the
      // asynchronous parts, the round starts over, so a changed model or prompt is judged by the applies of
      // the registration that will actually open the instance. From the final comparison through opened()
      // to the adapter lookup in open() there is no await, so a delivery withdrawn or a topic deleted while
      // waiting is still caught there. A truly disabled or unloaded adapter fails in open() as before.
      for (;;) {
        let member = members.get(memberId);
        let adapter = member ? adapterOf(member.adapter) : undefined;
        if (member && !adapter) {
          await ctx.runtime.reloaded();
          member = members.get(memberId);
          adapter = member ? adapterOf(member.adapter) : undefined;
        }
        let idle = handles.get(k);
        // Retired while a delivery was in flight or no turn came after it: end it now, so what opens next
        // is a new instance under the current adapter. From here on the pair is treated as having no instance.
        if (idle?.retire && !idle.busyTurn && !starting.has(k)) {
          await stopHandle(idle, false, idle.retire);
          idle = undefined;
        }
        const topic = topics.get(topicId);
        let saved = sessionRow(topicId, memberId);
        if (member && adapter && topic && !topic.deletedAt && topic.archivedAt === null
          && !starting.has(k) && !idle?.busyTurn && saved?.session_id
          && Date.now() - sessionStartedAt(topicId, memberId, saved) >= SESSION_MAX_AGE_MS) {
          const judged = () => adapterOf(member!.adapter) === adapter;
          if (current() && judged() && handles.get(k) === idle && !idle?.busyTurn) {
            const why = '会话已超过 15 天，按交接逻辑开启新会话';
            log('instances', `${member.name} ${why}（旧会话 ${saved.session_id}）`);
            if (idle) {
              await stopHandle(idle, false, why);
              idle = undefined;
            }
            if (!judged()) continue;
            if (sessionRow(topicId, memberId)?.session_id === saved.session_id) {
              const expiredId = saved.session_id;
              const expiredAdapter = saved.adapter ?? member.adapter;
              clearSession(topicId, memberId);
              recordSessionEnd(topicId, memberId, expiredId, 'expired', expiredAdapter);
            }
            saved = undefined;
          }
        }
        let baseline: StartFingerprints | undefined;
        let missingSavedFp = false;
        let changedDims: ApplyDimension[] = [];
        if (!starting.has(k) && !(idle?.busyTurn) && member) {
          const savedFp = saved?.session_id ? savedFingerprints(topicId, memberId, saved.session_id, member.adapter) : undefined;
          if (saved?.session_id && !savedFp) {
            if (idle?.fingerprints && idle.sessionId === saved.session_id) baseline = idle.fingerprints;
            else {
              missingSavedFp = true;
              changedDims = [...DIMENSIONS];
            }
          } else {
            baseline = savedFp ?? idle?.fingerprints;
          }
        }
        if (member && adapter && (baseline || missingSavedFp) && topic && !topic.deletedAt && topic.archivedAt === null) {
          const collected = await collectStartInput(topicId, member);
          if (!missingSavedFp && baseline) changedDims = DIMENSIONS.filter((dim) => baseline[dim] !== collected.fingerprints[dim]);
          let action: ApplyMode = 'live';
          for (const dim of changedDims) {
            const mode = adapter.applies[dim];
            if (APPLY_RANK[mode] > APPLY_RANK[action]) action = mode;
          }
          const liveTokenChanged = idle !== undefined && idle.liveToolsFingerprint !== collected.liveToolsFingerprint;
          if (liveTokenChanged && APPLY_RANK[action] < APPLY_RANK.restart && APPLY_RANK[adapter.applies.tools] >= APPLY_RANK.restart) {
            action = 'restart';
          }
          const liveEnvChanged = idle !== undefined && idle.liveEnvFingerprint !== collected.liveEnvFingerprint;
          if (liveEnvChanged && APPLY_RANK[action] < APPLY_RANK.restart) {
            action = 'restart';
          }
          // The registration that judged the change must still be the one in place before anything is written.
          const judged = () => adapterOf(member!.adapter) === adapter;
          if (current() && judged() && handles.get(k) === idle && !idle?.busyTurn) {
            if (action === 'new-session' && saved?.adopted !== 1) {
              const why = `启动输入变化（${changedDims.join('、')}），需开新会话`;
              log('instances', `${member.name} ${why}`);
              if (idle) await stopHandle(idle, false, why);
              if (!judged()) continue;
              const endedId = saved?.session_id;
              if (endedId && sessionRow(topicId, memberId)?.session_id === endedId) {
                const endedAdapter = saved?.adapter ?? member.adapter;
                clearSession(topicId, memberId);
                recordSessionEnd(topicId, memberId, endedId, 'prompt', endedAdapter);
              }
            } else if ((action === 'restart' || (action === 'new-session' && saved?.adopted === 1)) && idle) {
              const why = `启动输入变化（${(changedDims.length ? changedDims : [liveEnvChanged ? 'env' : 'tools']).join('、')}）`;
              log('instances', `${member.name} 的实例重新拉起：${why}`);
              await stopHandle(idle, false, why);
            }
          }
        }
        while (stopping.has(k)) await stopping.get(k);
        const now = members.get(memberId);
        if (now && adapterOf(now.adapter) !== adapter) {
          if (!current()) return;
          continue;
        }
        if (current()) return opened(topicId, memberId, undefined, current, ownerTurnId);
        return;
      }
    };
    const opened = (
      topicId: string,
      memberId: string,
      adoption?: { id: string; previous: SessionRow | undefined; previousFp: FingerprintRow | undefined; previousKey: { session_id: string; key_id: string } | undefined },
      current?: () => boolean,
      ownerTurnId?: string,
    ): Promise<Handle | undefined> => {
      const topic = topics.get(topicId);
      if (!topic || topic.deletedAt) return Promise.reject(new Error(`没有这个 topic：${topicId}`));
      if (topic.archivedAt !== null) return Promise.reject(new HttpError(409, '主题已归档'));
      const k = key(topicId, memberId);
      const pending = starting.get(k);
      if (pending) return pending;
      const existing = handles.get(k);
      if (existing && !adoption) return Promise.resolve(existing);
      const promise = (async () => {
        const member = members.get(memberId);
        if (!member) throw new Error(`没有这个成员：${memberId}`);
        let activeSessionId: string | undefined;
        let activeAdopted = false;
        let activeSaved: SessionRow | undefined;
        const open = async (opts: { forceFresh?: boolean; adoptId?: string } = {}): Promise<Handle> => {
          const adapter = adapterOf(member.adapter);
          if (!adapter) {
            // A missing member adapter can hide the credential's own failure; resolve a named credential first.
            if (member.key) await resolveKey(member.key);
            throw new Error(`成员 ${member.name} 用的适配器 ${member.adapter} 没有加载`);
          }
          // Resolve credentials & member env privately BEFORE reading the session slot and registering a handle,
          // so the handoff from persisted `sessions` to live `handles` is synchronous with zero await gap:
          // - a seal before this point clears `sessions` and writes `session_ends`, so we open a fresh session instead of reviving the sealed ID;
          // - a seal after this point sees the registered handle, marks it sealed/retiring, and never writes it back.
          const credentials = await resolveCredentials(member);
          const currentTopic = topics.get(topicId);
          if (!currentTopic || currentTopic.deletedAt) throw new Error(`没有这个 topic：${topicId}`);
          if (currentTopic.archivedAt !== null) throw new HttpError(409, '主题已归档');
          const currentSaved = sessionRow(topicId, memberId);
          let sessionId: string | undefined;
          let opening: boolean;
          if (opts.adoptId !== undefined) {
            if (currentSaved?.session_id !== opts.adoptId) throw new Error('接管会话已中止');
            sessionId = opts.adoptId;
            opening = true;
            activeSessionId = sessionId;
            activeAdopted = true;
            activeSaved = currentSaved;
          } else if (opts.forceFresh) {
            sessionId = undefined;
            opening = true;
            activeSessionId = undefined;
            activeAdopted = false;
            activeSaved = undefined;
          } else {
            sessionId = currentSaved?.session_id ?? undefined;
            const adopted = !!sessionId && currentSaved?.adopted === 1;
            opening = !sessionId || adopted;
            activeSessionId = sessionId;
            activeAdopted = adopted;
            activeSaved = currentSaved;
          }
          const handle: Handle = {
            topicId, memberId, adapter: member.adapter, startedAt: Date.now(), lastUsedAt: Date.now(),
            canAppend: adapter.append === true,
            redactions: credentials.redactions,
            errorRedactions: credentials.errorRedactions,
            ...(sessionId ? {} : { awaitingOpening: true }),
            instance: undefined as unknown as Instance,
          };
          handle.instance = adapter.open({
            topicId, member,
            emit: (event) => onEvent(handle, event),
            log: (message) => log(`instance ${member.handle}`, redactText(message, handle.errorRedactions ?? handle.redactions ?? [])),
          });
          handle.canAppend = adapter.append === true || typeof handle.instance.append === 'function';
          handles.set(k, handle);
          let collected: Awaited<ReturnType<typeof collectStartInput>> | undefined;
          try {
            const sessionCtx = createSessionContext(currentTopic, member, currentLang());
            // Side-effecting preparation runs only when an instance is actually starting or restarting,
            // strictly before read-only session.init / session.mcp / session.input so disk symlinks are hashed accurately.
            await ctx.runtime.runPipeline(Phase.SESSION_PREPARE, sessionCtx);
            if (handles.get(k) !== handle) throw new Error('实例已停止');
            collected = await collectStartInput(topicId, member, { credentials, context: sessionCtx });
            handle.fingerprints = collected.fingerprints;
            handle.liveToolsFingerprint = collected.liveToolsFingerprint;
            handle.liveEnvFingerprint = collected.liveEnvFingerprint;
            handle.systemPromptParts = collected.systemPromptParts;
            handle.redactions = collected.redactions;
            handle.errorRedactions = collected.errorRedactions;
            if (handles.get(k) !== handle) throw new Error('实例已停止');
            const startInput: StartInput = {
              ...(sessionId ? { sessionId } : {}),
              opening,
              ...collected!.startInputBase,
            };
            if (sessionId && !opening) {
              const prevFp = savedFingerprints(topicId, memberId, sessionId, member.adapter);
              const diffs = prevFp ? DIMENSIONS.filter((dim) => prevFp[dim] !== collected!.fingerprints[dim]) : [...DIMENSIONS];
              if (diffs.length) Object.assign(startInput, { changed: diffs });
            }
            const currentMcp = new Map(startInput.mcpServers.filter((server) => server.external)
              .map((server) => [server.name, digest(stableServer(server))]));
            const previousMcp = externalMcpStarts.get(k);
            const mcpChanged = previousMcp ? [...new Set([...previousMcp.keys(), ...currentMcp.keys()])]
              .filter((name) => previousMcp.get(name) !== currentMcp.get(name)).sort((a, b) => a.localeCompare(b)) : [];
            handle.sessionId = await handle.instance.start(startInput);
            if (handles.get(k) !== handle) throw new Error('实例已停止');
            externalMcpStarts.set(k, currentMcp);
            handle.refreshed = { continued: sessionId !== undefined, mcpChanged };
            if (handle.sealed) recordSessionEnd(topicId, memberId, handle.sessionId, handle.sealed, handle.adapter, true);
            else if (selectSessionEnd.get(topicId, memberId, handle.sessionId) === undefined) saveSession(topicId, memberId, handle.sessionId);
            return handle;
          } catch (error) {
            if (handles.get(k) === handle) handles.delete(k);
            await handle.instance.stop({ force: true }).catch(() => {});
            throw redactError(error, collected?.errorRedactions ?? handle.errorRedactions ?? handle.redactions ?? []);
          }
        };
        if (adoption) {
          const { id, previous, previousFp, previousKey } = adoption;
          const previousStart = selectSessionStart.get(topicId, memberId, id) as { started_at: number } | undefined;
          // Reserve the session while it loads, and restore the pair before reporting a failed start.
          saveSession(topicId, memberId, id, true);
          try {
            if (existing) await stopHandle(existing, false, '接上另一个会话');
            return await open({ adoptId: id });
          } catch (error) {
            const currentRow = selectSession.get(topicId, memberId) as SessionRow | undefined;
            if (currentRow?.session_id === id) {
              changed(topicId);
              if (previous) {
                db.prepare('UPDATE sessions SET session_id = ?, adapter = ?, adopted = ?, updated_at = ? WHERE topic_id = ? AND member_id = ?')
                  .run(previous.session_id, previous.adapter, previous.adopted, previous.updated_at, topicId, memberId);
              } else {
                db.prepare('DELETE FROM sessions WHERE topic_id = ? AND member_id = ?').run(topicId, memberId);
              }
              if (previousKey) upsertSessionKey.run(topicId, memberId, previousKey.session_id, previousKey.key_id);
              else deleteSessionKey.run(topicId, memberId);
              if (previousStart) upsertSessionStart.run(topicId, memberId, id, previousStart.started_at);
              else deleteSessionStart.run(topicId, memberId, id);
              if (previousFp) {
                upsertFingerprints.run(topicId, memberId, previousFp.session_id, previousFp.adapter, previousFp.prompt, previousFp.tools, previousFp.model, previousFp.options);
              } else {
                deleteFingerprints.run(topicId, memberId);
              }
            }
            throw error;
          }
        }
        try {
          return await open();
        } catch (error) {
          const sessionId = activeSessionId;
          const adopted = activeAdopted;
          const saved = activeSaved;
          if (error instanceof TurnFailureError && error.failure === 'session' && sessionId
            && !topic.deletedAt && topic.archivedAt === null && !stopping.has(k) && adapterOf(member.adapter)) {
            const currentSaved = sessionRow(topicId, memberId);
            if (currentSaved?.session_id !== sessionId) throw error;
            if (adopted) {
              throw new TurnFailureError('session', new Error(appendSessionFailureHint(error.message, ADOPTED_SESSION_FAILURE_HINT), { cause: error }), sessionId);
            }
            clearSession(topicId, memberId);
            recordSessionEnd(topicId, memberId, sessionId, 'session', saved?.adapter ?? member.adapter);
            throw new TurnFailureError('session', new Error(appendSessionFailureHint(error.message, AUTO_SEALED_SESSION_HINT), { cause: error }), sessionId);
          }
          // A session taken in from outside that cannot be continued is said so, not quietly replaced by a new one.
          if (!(error instanceof SessionGoneError) || !sessionId || adopted || topic.deletedAt || topic.archivedAt !== null
            || stopping.has(k) || !adapterOf(member.adapter)) throw error;
          if (sessionRow(topicId, memberId)?.session_id === sessionId) {
            clearSession(topicId, memberId);
            recordSessionEnd(topicId, memberId, sessionId, 'gone', saved?.adapter ?? member.adapter);
          }
          if (current && !current() && (!ownerTurnId || delivering.get(k) === ownerTurnId)) return undefined;
          log('instances', `${member.name} 续接 session ${sessionId} 失败，改开新 session`, errorText(error));
          return open({ forceFresh: true });
        }
      })();
      starting.set(k, promise);
      promise.finally(() => {
        starting.delete(k);
        const handle = handles.get(k);
        if (handle) retireIfSettled(handle);
        changed();
      }).catch(() => {});
      return promise;
    };

    const stopHandle = async (handle: Handle, force: boolean, reason: string) => {
      const k = key(handle.topicId, handle.memberId);
      handles.delete(k);
      const turn = handle.busyTurn;
      handle.adoptedFirstTurn = undefined;
      // The turn's end is the host's word, with the host's reason: it goes first, so a cancel the adapter
      // itself emits while stopping is filtered out as belonging to no running turn.
      if (turn) {
        flushPendingStream(handle);
        handle.busyTurn = undefined;
        ctx.runtime.emit('instance.event', {
          topicId: handle.topicId, memberId: handle.memberId, adapter: handle.adapter,
          event: { type: 'turn_end', turn, outcome: 'canceled', error: redactText(reason, handle.redactions ?? []) },
        });
      } else {
        handle.pendingStream = undefined;
      }
      const pending = starting.get(k);
      const stopped = (async () => {
        await handle.instance.stop({ force }).catch((error) => log('instances', 'stop failed', errorText(redactError(error, handle.redactions ?? []))));
        // A new instance must wait until a stopped start has released the session too.
        if (pending) await Promise.allSettled([pending]);
      })();
      stopping.set(k, stopped);
      await stopped;
      stopping.delete(k);
    };

    /** Nothing holds this instance: no turn, no start in flight, no delivery waiting to hand it a turn. */
    const settled = (handle: Handle) => {
      const k = key(handle.topicId, handle.memberId);
      return !handle.busyTurn && !starting.has(k) && !delivering.has(k);
    };

    /** A retired instance ends as soon as nothing holds it any more: no turn, no start in flight, no delivery. */
    const retireIfSettled = (handle: Handle) => {
      if (handle.retire && settled(handle)) void stopHandle(handle, false, handle.retire).then(() => changed());
    };

    /** Idle too long, or more than the limit: reclaim idle instances, least recently used first. */
    const reclaim = () => {
      const idleMs = config.get<number>('settings', 'instances.idleMinutes') * 60_000;
      const max = config.get<number>('settings', 'instances.max');
      const idle = [...handles.values()]
        .filter((handle) => settled(handle))
        .sort((a, b) => a.lastUsedAt - b.lastUsedAt);
      let over = handles.size - max;
      for (const handle of idle) {
        if (Date.now() - handle.lastUsedAt > idleMs || over > 0) {
          over -= 1;
          void stopHandle(handle, false, '空闲回收').then(() => changed());
        }
      }
    };
    const timer = setInterval(reclaim, 60_000);
    timer.unref();
    ctx.effect(() => clearInterval(timer));

    const instances: Instances = {
      resolveKey,
      registerOptions(fields) {
        const entry = { fields };
        optionProviders.add(entry);
        return () => void optionProviders.delete(entry);
      },
      registerWork(read) {
        const entry = { read };
        workOwners.add(entry);
        return () => void workOwners.delete(entry);
      },
      work: (memberId) => [...workOwners].flatMap(({ read }) => read(memberId)),
      adapters: () => currentAdapters().map(({ value }) => ({ ...value })),
      detect(name, opts) {
        const adapter = adapterOf(name);
        if (!adapter) return Promise.resolve({ installed: false });
        return detectAdapter(name, adapter, opts?.fresh === true);
      },
      async send(topicId, memberId, input, current, prepare, onDispatch) {
        const k = key(topicId, memberId);
        delivering.set(k, input.turnId);
        let handle: Handle | undefined;
        const reclaimUnusedOpening = async (candidate: Handle | undefined) => {
          if (delivering.get(k) !== input.turnId) return;
          if (!candidate?.awaitingOpening || handles.get(k) !== candidate || candidate.busyTurn) return;
          clearSession(topicId, memberId);
          await stopHandle(candidate, false, '首轮未投递，回收空会话');
        };
        try {
          handle = await ensure(topicId, memberId, current, input.turnId);
          if (!handle && current()) handle = await ensure(topicId, memberId, current, input.turnId);
          if (!handle || !current()) {
            await reclaimUnusedOpening(handle);
            return;
          }
          const refreshed = handle.refreshed;
          handle.refreshed = undefined;
          const ready = prepare ? await prepare(refreshed) : input;
          if (!ready || !current()) {
            await reclaimUnusedOpening(handle);
            return;
          }
          if (handles.get(k) !== handle) throw new Error('实例在收到这一轮之前已停止');
          onDispatch?.(handle.adapter);
          const currentRow = sessionRow(topicId, memberId);
          const adoptedSessionId = currentRow?.adopted === 1 && currentRow.session_id ? currentRow.session_id : undefined;
          handle.busyTurn = input.turnId;
          handle.adoptedFirstTurn = adoptedSessionId ? { turnId: input.turnId, sessionId: adoptedSessionId } : undefined;
          handle.lastUsedAt = Date.now();
          changed();
          reclaim();
          if (adoptedSessionId) {
            db.prepare('UPDATE sessions SET adopted = 0 WHERE topic_id = ? AND member_id = ? AND session_id = ? AND adopted = 1')
              .run(topicId, memberId, adoptedSessionId);
          }
          handle.instance.send(ready);
          handle.awaitingOpening = false;
        } catch (error) {
          if (handle?.busyTurn === input.turnId) {
            handle.busyTurn = undefined;
            if (handle.adoptedFirstTurn?.turnId === input.turnId) {
              db.prepare('UPDATE sessions SET adopted = 1 WHERE topic_id = ? AND member_id = ? AND session_id = ?')
                .run(topicId, memberId, handle.adoptedFirstTurn.sessionId);
              handle.adoptedFirstTurn = undefined;
            }
            changed();
          }
          throw redactError(error, handle?.errorRedactions ?? handle?.redactions ?? handles.get(k)?.errorRedactions ?? handles.get(k)?.redactions ?? []);
        } finally {
          if (delivering.get(k) === input.turnId) delivering.delete(k);
          const currentHandle = handles.get(k);
          if (currentHandle) retireIfSettled(currentHandle);
        }
      },
      async append(topicId, memberId, input) {
        const handle = handles.get(key(topicId, memberId));
        if (!handle?.instance.append || handle.busyTurn !== input.turnId) throw new Error('这个实例现在不能追加');
        try {
          await handle.instance.append(input);
        } catch (error) {
          throw redactError(error, handle.errorRedactions ?? handle.redactions ?? []);
        }
      },
      canAppend(topicId, memberId) {
        const handle = handles.get(key(topicId, memberId));
        return !!handle?.canAppend && !handle.sealed;
      },
      interrupt(topicId, memberId, expectedTurnId) {
        const handle = handles.get(key(topicId, memberId));
        if (!handle?.busyTurn || (expectedTurnId !== undefined && handle.busyTurn !== expectedTurnId)) return;
        try {
          return handle.instance.interrupt().catch((error) => { throw redactError(error, handle.redactions ?? []); });
        } catch (error) {
          throw redactError(error, handle.errorRedactions ?? handle.redactions ?? []);
        }
      },
      async stop(scope, { force, reason = '被强制停止', startingOnly = false, retire = false, expectedTurnId }) {
        const busy: InstanceInfo[] = [];
        const stops: Promise<void>[] = [];
        for (const handle of [...handles.values()]) {
          if (scope.topicId && handle.topicId !== scope.topicId) continue;
          if (scope.memberId && handle.memberId !== scope.memberId) continue;
          if (scope.adapter && handle.adapter !== scope.adapter) continue;
          if (expectedTurnId !== undefined && handle.busyTurn !== expectedTurnId) continue;
          if (startingOnly && !starting.has(key(handle.topicId, handle.memberId))) continue;
          if (retire && !force) {
            if (settled(handle)) stops.push(stopHandle(handle, force, reason));
            else {
              handle.retire = reason;
              busy.push(info(handle));
            }
          } else if (handle.busyTurn && !force) busy.push(info(handle));
          else stops.push(stopHandle(handle, force, reason));
        }
        await Promise.all(stops);
        changed();
        return busy;
      },
      list: () => pushed.list(),
      sessionPromptParts: (topicId, memberId) => handles.get(key(topicId, memberId))?.systemPromptParts ?? EMPTY_PARTS,
      topicSessions(topicId) {
        const sessions = new Map<string, TopicSessionInfo>();
        for (const row of selectTopicSessions.all(topicId) as SessionRow[]) {
          const member = members.get(row.member_id);
          const matches = sessionMatches(row, member);
          const sessionId = member && matches ? row.session_id || null : null;
          sessions.set(row.member_id, {
            topicId, memberId: row.member_id, updatedAt: row.updated_at, sessionId,
            adopted: sessionId !== null && row.adopted === 1,
            sealed: row.session_id === null && ['sealed', 'threshold', 'session'].includes(latestSessionEnd(topicId, row.member_id) ?? ''),
          });
        }
        for (const handle of handles.values()) {
          if (handle.topicId !== topicId) continue;
          const instance = { ...info(handle), ...(handle.context ? { context: handle.context } : {}) };
          const session = sessions.get(handle.memberId);
          if (session) {
            session.instance = instance;
            session.sealed = Boolean(handle.sealed);
          } else sessions.set(handle.memberId, {
            topicId, memberId: handle.memberId, updatedAt: handle.lastUsedAt,
            sessionId: null, adopted: false, sealed: Boolean(handle.sealed), instance,
          });
        }
        return [...sessions.values()];
      },
      sealable(topicId, memberId) {
        const items = new Map<string, SealableSession>();
        const rows = memberId !== undefined
          ? [selectSession.get(topicId, memberId) as SessionRow | undefined].filter((row): row is SessionRow => Boolean(row))
          : (selectTopicSessions.all(topicId) as SessionRow[]);
        for (const row of rows) {
          const member = members.get(row.member_id);
          if (!row.session_id || !sessionMatches(row, member)) continue;
          items.set(row.member_id, {
            topicId,
            memberId: row.member_id,
            sessionId: row.session_id,
            state: 'dormant',
            adopted: row.adopted === 1,
          });
        }
        for (const handle of handles.values()) {
          if (handle.topicId !== topicId) continue;
          if (memberId !== undefined && handle.memberId !== memberId) continue;
          const existing = items.get(handle.memberId);
          const state: SealableSession['state'] = settled(handle) ? 'idle' : 'retiring';
          if (existing) {
            if (!handle.sealed) existing.state = state;
          } else if (!handle.sealed) {
            items.set(handle.memberId, {
              topicId,
              memberId: handle.memberId,
              ...(handle.sessionId ? { sessionId: handle.sessionId } : {}),
              state,
              adopted: false,
            });
          }
        }
        return [...items.values()];
      },
      sessionEnds(topicId) {
        return (selectTopicSessionEnds.all(topicId) as Row[]).map((row) => ({
          memberId: row.member_id as string,
          sessionId: row.session_id as string,
          reason: row.reason as SessionEndReason,
          at: row.at as number,
        }));
      },
      session: (topicId, memberId) => sessionRow(topicId, memberId)?.session_id ?? undefined,
      storedSessionAdapter(topicId, memberId, sessionId) {
        const row = selectSession.get(topicId, memberId) as SessionRow | undefined;
        return row?.session_id === sessionId ? row.adapter ?? undefined : undefined;
      },
      opening(topicId, memberId) {
        if (handles.get(key(topicId, memberId))?.awaitingOpening) return true;
        const row = sessionRow(topicId, memberId);
        return !row?.session_id || row.adopted === 1;
      },
      hasAdopted: (memberId) => selectAdopted.get(memberId) !== undefined,
      async sessions(memberId, cwd) {
        const { member, adapter } = outside(memberId);
        const used = new Map((db.prepare('SELECT session_id, topic_id FROM sessions WHERE session_id IS NOT NULL').all() as Row[]).map((r) => [r.session_id as string, r.topic_id as string]));
        const env = clientEnv(await keyOf(member.adapter, member.key));
        return (await adapter.sessions!(cwd, member.options, env)).map((s) => ({ ...s, ...(used.has(s.id) ? { topicId: used.get(s.id)! } : {}) }));
      },
      async adopt(topicId, memberId, sessionId) {
        const { member } = outside(memberId);
        const topic = topics.get(topicId);
        if (!topic || topic.deletedAt) throw new Error(`没有这个 topic：${topicId}`);
        const id = sessionId.trim();
        if (!id) throw new Error('要说接哪个会话');
        const k = key(topicId, memberId);
        // A session is one pair's. (A topic that was removed no longer holds on to its sessions.)
        const user = (db.prepare('SELECT topic_id, member_id FROM sessions WHERE session_id = ?').all(id) as Row[]).find((r) => topics.get(r.topic_id as string) && !topics.get(r.topic_id as string)!.deletedAt);
        if (user) throw new Error(user.topic_id === topicId && user.member_id === memberId ? `${member.name} 在这个主题里用的已经是这个会话` : `这个会话已经是主题「${topics.get(user.topic_id as string)?.title ?? user.topic_id}」里的会话`);
        if (starting.has(k) || handles.get(k)?.busyTurn) throw new Error(`${member.name} 在这个主题里正在工作，等它这一轮结束再接`);
        const previous = selectSession.get(topicId, memberId) as SessionRow | undefined;
        const previousFp = selectFingerprints.get(topicId, memberId) as FingerprintRow | undefined;
        const previousKey = selectSessionKey.get(topicId, memberId) as { session_id: string; key_id: string } | undefined;
        const replaced = previous && sessionMatches(previous, member) ? previous.session_id : null;
        const at = Date.now();
        const handle = await opened(topicId, memberId, { id, previous, previousFp, previousKey });
        if (!handle) throw new Error('接管会话已中止');
        if (replaced) recordSessionEnd(topicId, memberId, replaced, 'adopted', previous?.adapter ?? member.adapter);
        reclaim();
        log('instances', `${member.name} 在 ${topic.title} 接上了会话 ${id}，用时 ${Date.now() - at}ms`);
        return { sessionId: id, ...(replaced ? { replaced } : {}), ms: Date.now() - at, ...(handle.context ? { context: handle.context } : {}) };
      },
      accepts(adapterName, key) {
        const adapter = adapterOf(adapterName);
        if ('adapter' in key) {
          if (key.adapter !== adapterName || !adapter?.account) throw new Error(`该账号只能用于 ${key.adapter} 客户端`);
          return;
        }
        if (!adapter?.protocols?.includes(key.protocol)) {
          throw new Error(adapter?.protocols?.length
            ? `${adapter.title} 不认 ${key.protocol} 协议的密钥（它认：${adapter.protocols.join('、')}）`
            : `${adapter?.title ?? adapterName} 不支持用密钥，只能用它自己登录的账号：到成员的「编辑」里去掉密钥`);
        }
      },
      async seal(topicId, memberId, reason = 'sealed') {
        const prev = sessionRow(topicId, memberId);
        const live = handles.get(key(topicId, memberId));
        const endedId = prev?.session_id ?? live?.sessionId;
        const endedAdapter = prev?.adapter ?? live?.adapter ?? members.get(memberId)?.adapter;
        if (live) live.sealed = reason;
        // stop removes idle handles synchronously and marks any busy handle to retire once settled.
        const stopReason = reason === 'session' ? '会话不可继续，已自动封存' : '会话已封存';
        const stopped = instances.stop({ topicId, memberId }, { force: false, retire: true, reason: stopReason });
        clearSession(topicId, memberId);
        recordSessionEnd(topicId, memberId, endedId, reason, endedAdapter);
        await stopped;
      },
    };
    ctx.phase(Phase.SESSION_INIT, { title: '会话开始', group: '一段会话', about: '纯只读的静态提示词片段：汇总后计入 prompt 指纹，变更时按适配器能力刷新。', order: 10, mode: 'pipeline' });
    ctx.phase(Phase.SESSION_MCP, { title: '交给客户端的工具', group: '一段会话', about: '纯只读的 MCP 服务清单：实例启动时交给客户端，并计入 tools 指纹。', order: 20, mode: 'pipeline' });
    ctx.phase(Phase.SESSION_INPUT, { title: '启动静态指纹', group: '一段会话', about: '非文本静态输入：额外的工作目录，以及客户端自读内容（如 Skill 链接、原生 MCP 配置）的只读指纹，参与四维刷新比对。', order: 22, mode: 'pipeline' });
    ctx.phase(Phase.SESSION_PREPARE, { title: '启动前准备', group: '一段会话', about: '仅在真正拉起或重启实例前执行的准备工作（如同步工作目录软链、对账来源提示），变更检查阶段不触碰磁盘。', order: 25, mode: 'pipeline' });
    ctx.phase(Phase.SESSION_ENDED, { title: '会话结束', group: '一段会话', about: '某主题的成员客户端会话因封存、切换客户端或账号、失效或过期结束时触发。', order: 30, mode: 'event' });
    ctx.on('capability.changed', ({ group, plugin, kind, value }) => {
      if (group !== 'adapter') return;
      const registration = value as AdapterImplementation;
      const { name } = registration;
      if (kind === 'added') {
        const stack = adapters.get(name) ?? [];
        const replacing = stack.length > 0;
        stack.push({ plugin, value: registration });
        adapters.set(name, stack);
        ctx.runtime.emit('adapter.changed', { name });
        if (replacing) void instances.stop({ adapter: name }, { force: false, retire: true, reason: '适配器已替换' });
        return;
      }
      const stack = adapters.get(name);
      if (!stack) return;
      const index = stack.findIndex((item) => item.plugin === plugin && item.value === registration);
      if (index === -1) return;
      const active = index === stack.length - 1;
      stack.splice(index, 1);
      if (!stack.length) adapters.delete(name);
      if (active) {
        ctx.runtime.emit('adapter.changed', { name });
        void instances.stop({ adapter: name }, { force: false, retire: true, reason: '适配器被卸载' });
      }
    });

    ctx.provide('instances', instances);

    const entry = ctx.get('entry');
    const memberId = { type: 'string', member: true } as const;
    const topicId = { type: 'string', description: '主题编号' } as const;
    const memberKey = { type: 'string', description: '成员编号' } as const;
    /* The clients the host supports, pushed as a collection in the shape GET /api/adapters returns. Client detection
       is cached per adapter (5m TTL + indefinite stale-while-revalidate): warm and stale reads return immediately
       while stale probes refresh in the background and push diffs; `fresh: true` starts a new probe superseding any
       in-flight one while keeping the previous snapshot until it settles. */
    const DETECTION_TTL_MS = 300_000;
    const DETECTION_TIMEOUT_MS = 10_000;
    const pendingAdapterChanges = new Set<string>();
    const failedProbes = new Map<string, AdapterDetection>();
    const probeSeq = new Map<string, number>();
    let nextProbeSeq = 0;
    const detectionCache = createReadCache({
      ttlMs: DETECTION_TTL_MS,
      staleWhileRevalidate: Infinity,
      onSettled: () => syncAdapters(),
    });
    const knownDetection = (name: string) => detectionCache.peek<AdapterDetection>(name).value ?? failedProbes.get(name);
    const syncAdapters = () => {
      // Wait for all cold-probing adapters to settle before emitting the first replace, so the console never receives
      // an incomplete list that scrambles row order or drops cold-failing adapters.
      if (instances.adapters().some(({ name, adapter }) => adapter.detect && !knownDetection(name) && detectionCache.peek(name).refreshing)) return;
      pushedAdapters.sync();
    };
    const runDetect = async (name: string, adapter: Adapter): Promise<AdapterDetection> => {
      const seq = ++nextProbeSeq;
      probeSeq.set(name, seq);
      let timer: NodeJS.Timeout | undefined;
      try {
        const result = await Promise.race([
          Promise.resolve().then(() => adapter.detect!() as Promise<AdapterDetection>),
          new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => reject(new Error('检测超时')), DETECTION_TIMEOUT_MS);
            timer.unref?.();
          }),
        ]);
        if (probeSeq.get(name) === seq) failedProbes.delete(name);
        return result;
      } catch (error) {
        if (probeSeq.get(name) === seq && !detectionCache.peek<AdapterDetection>(name).value) {
          failedProbes.set(name, { installed: false, note: String(error) });
        }
        throw error;
      } finally {
        if (timer) clearTimeout(timer);
      }
    };
    const detectAdapter = async (name: string, adapter: Adapter, fresh = false): Promise<AdapterDetection> => {
      if (!adapter.detect) {
        pendingAdapterChanges.delete(name);
        failedProbes.delete(name);
        probeSeq.delete(name);
        return { installed: true };
      }
      const dirty = pendingAdapterChanges.delete(name);
      const read = fresh || dirty
        ? detectionCache.refresh<AdapterDetection>(name, () => runDetect(name, adapter))
        : detectionCache.read<AdapterDetection>(name, false, () => runDetect(name, adapter));
      try {
        return await read;
      } catch (error) {
        return knownDetection(name) ?? { installed: false, note: String(error) };
      }
    };
    const usableAccountMethod = (method: ClientLoginMethod) => {
      const login = typeof method.login === 'function' || (Array.isArray(method.login) && method.login.length > 0);
      const token = method.token;
      const usableToken = !!token && typeof token.label === 'string' && !!token.label.trim() && typeof token.env === 'function';
      return login || usableToken;
    };
    const adapterRow = ({ plugin, value: { name, adapter } }: CapabilityEntry<'adapter'>, found: AdapterDetection) => {
      const accountMethods = adapter.account && typeof adapter.account.env === 'function'
        ? adapter.account.methods.filter(usableAccountMethod).map((method) => ({
          id: method.id,
          name: method.name,
          ...(method.token ? {
            token: {
              label: method.token.label,
              ...(method.token.placeholder ? { placeholder: method.token.placeholder } : {}),
              ...(method.token.help ? { help: method.token.help } : {}),
            },
          } : {}),
        }))
        : [];
      return {
        name,
        title: adapter.title,
        plugin,
        memberTemplate: adapter.memberTemplate,
        icon: adapter.icon,
        applies: adapter.applies,
        // What this client can do, as its adapter declares it. The console shows it; the host acts on the same declarations.
        capabilities: {
          detect: !!adapter.detect, options: !!adapter.options, quota: !!adapter.quota, append: adapter.append === true,
          keys: adapter.protocols ?? [], account: accountMethods.length > 0,
          ...(adapter.account?.local ? { localLogin: true } : {}),
          ...(accountMethods.length ? { accountMethods } : {}),
          command: adapter.command ?? '', requiresCommand: adapter.requiresCommand === true, sessions: !!adapter.sessions,
        },
        detected: found,
      };
    };
    const pushedAdapters = push.collection('adapters', {
      list: () => currentAdapters().flatMap((registration) => {
        const { name, adapter } = registration.value;
        const found = adapter.detect ? knownDetection(name) : { installed: true };
        return found ? [adapterRow(registration, found)] : [];
      }),
      key: (row) => row.name,
    });
    ctx.on('adapter.changed', ({ name }) => {
      if (ctx.runtime.ready) pendingAdapterChanges.add(name);
    });
    ctx.on('plugin.changed', () => {
      if (!ctx.runtime.ready || home.checkOnly || !pendingAdapterChanges.size) return;
      const changed = [...pendingAdapterChanges];
      pendingAdapterChanges.clear();
      for (const name of changed) {
        const adapter = adapterOf(name);
        if (!adapter) {
          detectionCache.invalidate((key) => key === name);
          failedProbes.delete(name);
          probeSeq.delete(name);
          continue;
        }
        if (adapter.detect) void detectAdapter(name, adapter, true);
        else {
          detectionCache.invalidate((key) => key === name);
          failedProbes.delete(name);
          probeSeq.delete(name);
        }
      }
      syncAdapters();
    });
    ctx.effect(() => {
      pendingAdapterChanges.clear();
      failedProbes.clear();
      probeSeq.clear();
      detectionCache.clear();
    });
    ctx.effect(entry.op({
      name: 'members.adapters', about: '列出宿主支持的客户端、安装情况和适配器能力。',
      input: object({
        fresh: { type: 'boolean', description: '强制重新探测所有客户端的安装情况与版本。' },
      }),
      http: ['GET', '/api/adapters'], agent: true,
      run: async ({ fresh }) => {
        const force = fresh === true;
        return Promise.all(currentAdapters().map(async (registration) => {
          const { name, adapter } = registration.value;
          return adapterRow(registration, await detectAdapter(name, adapter, force));
        }));
      },
    }));
    const OPTIONS_CACHE_TTL_MS = 600_000;
    const OPTIONS_CACHE_MAX = 32;
    const optionsCache = new WeakMap<Adapter, Map<string, { at: number; options: ConfigField[] }>>();
    const optionsInFlight = new WeakMap<Adapter, Map<string, Promise<ConfigField[]>>>();
    const optionsCacheKey = (key?: QuotaContext['key'], env?: NodeJS.ProcessEnv): string => {
      if (!key && !env) return 'default';
      return createHash('sha256').update(JSON.stringify({
        ...(key ? { key: { protocol: key.protocol, endpoint: key.endpoint ?? '', apiKeyHash: createHash('sha256').update(key.apiKey).digest('hex') } } : {}),
        ...(env ? { env: Object.entries(env).sort(([a], [b]) => a.localeCompare(b)) } : {}),
      })).digest('hex');
    };
    const readAdapterOptions = async (adapter: Adapter, forceFresh: boolean, key?: QuotaContext['key'], env?: NodeJS.ProcessEnv): Promise<ConfigField[]> => {
      if (!adapter.options) return [];
      const cacheKey = optionsCacheKey(key, env);
      let cache = optionsCache.get(adapter);
      if (!cache) {
        cache = new Map();
        optionsCache.set(adapter, cache);
      }
      if (!forceFresh) {
        const hit = cache.get(cacheKey);
        if (hit && Date.now() - hit.at < OPTIONS_CACHE_TTL_MS) return hit.options;
      }
      let inflight = optionsInFlight.get(adapter);
      if (!inflight) {
        inflight = new Map();
        optionsInFlight.set(adapter, inflight);
      }
      if (!forceFresh && inflight.has(cacheKey)) return inflight.get(cacheKey)!;
      const probe = adapter.options(forceFresh, key, env).then((result) => {
        if (inflight.get(cacheKey) === probe && !result.some((field) => field.error !== undefined)) {
          cache.delete(cacheKey);
          cache.set(cacheKey, { at: Date.now(), options: result });
          while (cache.size > OPTIONS_CACHE_MAX) {
            const oldest = cache.keys().next().value;
            if (oldest === undefined) break;
            cache.delete(oldest);
          }
        }
        return result;
      }).finally(() => {
        if (inflight.get(cacheKey) === probe) inflight.delete(cacheKey);
      });
      inflight.set(cacheKey, probe);
      return probe;
    };
    ctx.effect(entry.op({
      name: 'members.adapter_options', about: '查看适配器的可配置选项，可指定成员所用的密钥来查可选模型。',
      input: object({
        name: { type: 'string', description: '适配器的名字' },
        key: { type: 'string', description: 'API 密钥或客户端账号的编号' },
        fresh: { type: 'string', description: '填 1 重新获取客户端的选项' },
      }, ['name']),
      http: ['GET', '/api/adapters/:name/options'], agent: true,
      async run({ name, key: keyId, fresh }) {
        const adapter = instances.adapters().find((a) => a.name === name)?.adapter;
        if (!adapter) throw new HttpError(404, '没有这个适配器');
        // With a key, the choices (the models above all) are what that key can use.
        const credential = await keyOf(name, keyId);
        const { key } = credential, env = clientEnv(credential);
        const options = await readAdapterOptions(adapter, fresh === '1', key, env).catch((error) => {
          throw new HttpError(400, errorText(error));
        });
        // What a member of this adapter can be set to: how its client is started (when it is a command), what the
        // adapter itself offers, and what plugins add for every member.
        const language = currentLang();
        const localized = (field: ConfigField): ConfigField => ({
          ...field,
          label: localizeText(field.label, language, field.key),
          ...(field.description !== undefined ? { description: localizeText(field.description, language) } : {}),
          ...(field.error !== undefined ? { error: localizeText(field.error, language) } : {}),
          options: field.options?.map((option) => ({ ...option, label: localizeText(option.label, language, option.value), ...(option.hint !== undefined ? { hint: localizeText(option.hint, language) } : {}) })),
          suggestions: field.suggestions?.map((option) => ({ ...option, label: localizeText(option.label, language, option.value), ...(option.hint !== undefined ? { hint: localizeText(option.hint, language) } : {}) })),
        });
        return [
          ...(adapter.command ? [{ key: 'command', label: '启动命令', kind: 'string' as const, default: adapter.command, description: '这个客户端是怎么启动的。通常不用改；装在别处或要包一层时写完整的命令行，比如 /opt/bin/kimi acp。' }] : []),
          ...options,
          ...(await Promise.all([...optionProviders].map(({ fields }) => fields(name)))).flat(),
          { key: 'env', label: '环境变量', kind: 'map' as const, description: '成员专属环境变量模板；值可用 ${name} 引用系统可见配置或宿主环境变量。' },
        ].map(localized);
      },
    }));
    ctx.effect(entry.group('instances', '运行中的实例、外部会话、交接和后台任务'));
    ctx.effect(entry.op({ name: 'instances.list', about: '查看宿主的实例及其运行状态。', http: ['GET', '/api/instances'], agent: true, run: () => instances.list() }));
    ctx.effect(entry.op({
      name: 'instances.stop', about: '停止指定范围的实例。默认只停空闲实例，返回仍忙的实例。',
      input: object({
        scope: object({ topicId, memberId: { ...memberKey, member: true }, adapter: { type: 'string' } }),
        force: { type: 'boolean', description: '强制停止正在运行的实例' },
      }),
      http: ['POST', '/api/instances/stop'],
      run: ({ scope = {}, force = false }) => instances.stop(scope, { force, reason: '在实例列表里被结束' }),
    }));

    ctx.on('members.changed', ({ id, previousKey }) => {
      const member = members.get(id);
      if (!member) return;
      const adapterRows = db.prepare(`
        SELECT s.topic_id, s.session_id, s.adapter FROM sessions s
        WHERE s.member_id = ? AND s.session_id IS NOT NULL AND s.adapter IS NOT NULL AND s.adapter != ?
          AND NOT EXISTS (SELECT 1 FROM session_ends se WHERE se.topic_id = s.topic_id AND se.member_id = s.member_id AND se.session_id = s.session_id)
      `).all(id, member.adapter) as { topic_id: string; session_id: string; adapter: string }[];
      for (const row of adapterRows) {
        recordSessionEnd(row.topic_id, id, row.session_id, 'adapter', row.adapter, true);
      }
      // Moved to another client: what runs under the old one is not this member any more.
      if (member.enabled && [...handles.values()].some((h) => h.memberId === id && h.adapter !== member.adapter)) {
        void instances.stop({ memberId: id }, { force: true, reason: '成员换了客户端' });
      }
      const currentKey = member.key ?? '';
      const keySwitched = previousKey !== undefined && previousKey !== currentKey;
      const accountRows = db.prepare(`
        SELECT s.topic_id, s.session_id, s.adapter, sk.key_id
        FROM sessions s
        LEFT JOIN session_keys sk ON sk.topic_id = s.topic_id AND sk.member_id = s.member_id AND sk.session_id = s.session_id
        WHERE s.member_id = ? AND s.session_id IS NOT NULL AND s.adapter = ?
          AND NOT EXISTS (SELECT 1 FROM session_ends se WHERE se.topic_id = s.topic_id AND se.member_id = s.member_id AND se.session_id = s.session_id)
      `).all(id, member.adapter) as { topic_id: string; session_id: string; adapter: string | null; key_id: string | null }[];
      const endedForAccount = accountRows.filter((row) => (row.key_id !== null ? row.key_id !== currentKey : keySwitched));
      for (const row of endedForAccount) {
        if (row.key_id === null && previousKey !== undefined) upsertSessionKey.run(row.topic_id, id, row.session_id, previousKey);
        recordSessionEnd(row.topic_id, id, row.session_id, 'account', row.adapter ?? member.adapter, true);
      }
      if (keySwitched || endedForAccount.length) {
        void instances.stop({ memberId: id }, { force: true, reason: '成员换了账号' });
      }
    });
    ctx.effect(async () => {
      await instances.stop({}, { force: true, reason: '宿主退出' });
      await Promise.all(stopping.values());
    });
  },
});
