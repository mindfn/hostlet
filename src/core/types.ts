/** Shared data types of the core. Storage and behaviour live in the module that owns each of them. */
import type { Lang, LText } from './i18n.ts';
import type { ConfigField } from './config-schema.ts';
import { array, object, type FromSchema, type Schema } from './ops.ts';

const stringValue = { type: 'string' } as const;
const numberValue = { type: 'number' } as const;
const booleanValue = { type: 'boolean' } as const;
const nullableString = { type: ['string', 'null'] } as const;
const nullableNumber = { type: ['number', 'null'] } as const;
const strings = array(stringValue);
const record = { type: 'object' } as const;

/** A channel identity. Only members backed by an adapter have an instance. */
export const memberSchema = object({
  id: stringValue, kind: { type: 'string', enum: ['agent', 'person', 'plugin'] }, name: stringValue, handle: stringValue,
  adapter: stringValue,
  options: { ...record, description: '非敏感的客户端设置：宿主只存储、回显并原样交给适配器，不解析；凭据走 key，敏感环境变量走 env' },
  key: stringValue,
  env: { type: 'object', additionalProperties: stringValue },
  color: { ...object({ primary: stringValue }, ['primary']), type: ['string', 'object'] },
  avatarPath: stringValue, enabled: booleanValue,
}, ['id', 'kind', 'name', 'handle', 'adapter', 'options', 'enabled']);
export type Member = FromSchema<typeof memberSchema>;

/**
 * An API key as the owner keeps it: the protocol it speaks, where (absent: that protocol's usual address), and the key.
 * OpenAI's two APIs are two protocols: `openai` is chat completions (what most compatible gateways speak),
 * `openai-responses` is the responses API. A client may take one and refuse the other.
 */
export interface ApiKey {
  protocol: 'openai' | 'openai-responses' | 'anthropic' | 'gemini';
  endpoint?: string;
  apiKey: string;
}

/** An optional pasted subscription token mode alongside interactive login, sharing the account directory. */
export interface ClientAccountToken {
  label: string;
  placeholder?: string;
  help?: string;
  env(dir: string, token: string): NodeJS.ProcessEnv | Promise<NodeJS.ProcessEnv>;
}

/** A command that signs in, built from the account's resolved environment. */
export type ClientLoginCommand = [string, ...string[]] | ((env: NodeJS.ProcessEnv) => [string, ...string[]]);

/** A logout command; a function may return nothing when the account is already signed out at execution time. */
export type ClientLogoutCommand = [string, ...string[]] | ((env: NodeJS.ProcessEnv) => [string, ...string[]] | undefined | Promise<[string, ...string[]] | undefined>);

/** One way to sign in to a client: an interactive login, or a pasted subscription token. */
export interface ClientLoginMethod {
  /** Stable id stored on the account, e.g. `google-ai-plan` or `token`. */
  id: string;
  /** What the owner sees, e.g. "Google AI Ultra" or "长效订阅 Token". */
  name: string;
  login?: ClientLoginCommand;
  logout?: ClientLogoutCommand;
  credentialFile?(dir: string): string;
  /** Optional sign-in check when credentials live outside a single file (e.g. OS keychain). */
  checkLogin?(dir: string, env: NodeJS.ProcessEnv): boolean | Promise<boolean>;
  /** The authorization page printed by this CLI and any environment needed to suppress its own browser launch. */
  loginBrowser?: { endpoint: string; env?: NodeJS.ProcessEnv };
  /** Pasted subscription token mode, sharing the account directory. */
  token?: ClientAccountToken;
}

/** A client-owned login. Only the adapter knows how to place its native credentials in this directory. */
export interface ClientAccount {
  env(dir: string): NodeJS.ProcessEnv | Promise<NodeJS.ProcessEnv>;
  /** The ways this client can sign in. One account uses one of them. */
  methods: ClientLoginMethod[];
  /**
   * What the client keeps in this directory that the owner may clean from Storage, as paths relative to it:
   * rebuildable `cache`, its own `log`s, and `sessions` (conversation history; the next turn opens a new session).
   * Never credentials, configuration or skills.
   */
  storage?(dir: string): ClientAccountStorage[];
}

/** One path inside a client account directory that Storage may offer for cleanup. */
export interface ClientAccountStorage {
  path: string;
  kind: 'cache' | 'log' | 'sessions';
}

/** The two possible results of resolving a member's selected credential. */
/**
 * What a credential id resolves to. Either kind may carry variables for the client's process, such as the credential's
 * proxy under the standard names; a login's `env` also places its sign-in.
 */
export type ResolvedKey = (ApiKey & { env?: NodeJS.ProcessEnv }) | { adapter: string; env: NodeJS.ProcessEnv };

/** A working directory, which its descendants can use too. */
export const dirRefSchema = object({ refId: stringValue, path: stringValue, note: stringValue }, ['refId', 'path']);
export type DirRef = FromSchema<typeof dirRefSchema>;

/** Another topic this topic uses. Only the link and a note are stored. */
const linkedTopicRefSchema = object({ topicId: stringValue, note: stringValue }, ['topicId']);
export type LinkedTopicRef = FromSchema<typeof linkedTopicRefSchema>;

export const topicRefSchema = {
  ...object({ ...dirRefSchema.properties, ...linkedTopicRefSchema.properties }),
  oneOf: [{ required: dirRefSchema.required }, { required: linkedTopicRefSchema.required }],
} as const satisfies Schema;
export type TopicRef = FromSchema<typeof topicRefSchema>;
/** A new directory gets its id from topics; an existing one may carry its id to a new path. */
export type TopicRefInput = (Omit<DirRef, 'refId'> & { refId?: string }) | LinkedTopicRef;

export function isDirRef<T extends TopicRefInput>(ref: T): ref is Extract<T, { path: string }> { return 'path' in ref; }
export function isTopicRef<T extends TopicRefInput>(ref: T): ref is Extract<T, { topicId: string }> { return 'topicId' in ref; }

/** The main view and optional workbench that open with a topic. */
const topicViewSchema = object({
  main: stringValue, panel: stringValue, tabs: strings, preset: stringValue,
  args: { type: 'object', patternProperties: { '.*': { type: ['string', 'number', 'boolean'] } } },
}, ['main']);
export type TopicView = FromSchema<typeof topicViewSchema>;

/** One thing somebody wants done. A node of the tree with one channel and a folder of its own. */
export const topicSchema = object({
  title: stringValue, parentId: nullableString, tags: strings, refs: array(topicRefSchema), pinned: booleanValue,
  caps: { type: 'object', patternProperties: { '.*': booleanValue } },
  view: { ...topicViewSchema, type: ['object', 'null'] },
  /** The plugin that maintains this topic. Written only by the host, not by topic edits. */
  plugin: stringValue,
  /** Marks the host-maintained system container topic. Written only by the host, not by topic edits. */
  system: { type: 'boolean', const: true },
  /** True while the title is still a host-generated placeholder (untitled or first-message excerpt), cleared on explicit rename. */
  autoTitle: { type: 'boolean', const: true },
  /** A topic may limit which members are woken. An empty or absent list allows anyone. */
  members: strings,
  /** Who a message that names nobody is for when nobody has been talked to here yet. */
  defaultMember: stringValue,
  archivedAt: nullableNumber, deletedAt: nullableNumber,
  /** Its folder stays the same when the topic moves in the tree. */
  id: stringValue, dir: stringValue, createdAt: numberValue, lastActiveAt: numberValue,
}, ['id', 'title', 'parentId', 'tags', 'refs', 'pinned', 'caps', 'dir', 'createdAt', 'lastActiveAt', 'archivedAt', 'deletedAt']);
export type Topic = FromSchema<typeof topicSchema>;

/** Who said something: a member, or the host itself. */
export const senderSchema = object({
  kind: { type: 'string', enum: ['member', 'system'] }, id: stringValue,
}, ['kind', 'id']);
export type Sender = FromSchema<typeof senderSchema>;

export interface AskOption {
  id: string;
  label: string;
  kind?: string;
}

/** Whether something was done, and what is to be said about it. `unconfirmed`: it may or may not have been done. */
const cardResultSchema = object({ ok: booleanValue, text: stringValue, unconfirmed: booleanValue }, ['ok']);
export type CardResult = FromSchema<typeof cardResultSchema>;

/** An unfilled operation argument requested by a member, then described by the target declaration. */
const requestFields = {
  path: { ...stringValue, description: '操作参数的 JSON Pointer，例如 /env 或 /updates/api.key' },
  label: stringValue, description: stringValue, required: { type: 'boolean' },
} as const;
export const fillRequestSchema = object(requestFields, ['path']);
const approvalInputOptionSchema = object({ value: stringValue, label: stringValue }, ['value', 'label']);
const approvalInputSchema = object({
  ...requestFields, secret: { type: 'boolean' },
  format: { type: 'string', enum: ['key-value-lines'] },
  options: array(approvalInputOptionSchema),
}, ['path', 'label', 'required', 'secret']);
export type FillRequest = FromSchema<typeof fillRequestSchema>;
export type ApprovalInput = FromSchema<typeof approvalInputSchema>;
export type InputValues = Record<string, Record<string, string>>;
export type CardCloseReason = 'withdrawn' | 'expired' | 'target_unavailable' | 'superseded';

/** One thing to approve, with optional facts and an exact payload to inspect. */
const cardItemSchema = object({
  id: stringValue, title: stringValue, detail: stringValue, result: cardResultSchema, option: stringValue,
  inputs: array(approvalInputSchema),
  fields: array(object({ label: stringValue, value: stringValue, tone: { type: 'string', enum: ['warn'] } }, ['label', 'value'])),
  code: object({ label: stringValue, text: stringValue, open: booleanValue }, ['label', 'text']),
}, ['id']);
export type CardItem = FromSchema<typeof cardItemSchema>;

/** A structured value a member gives with its vote, as the sender of the card declares it. */
export const signFieldSchema = object({
  key: stringValue, label: stringValue, options: strings,
  when: { type: 'string', enum: ['approve', 'reject', 'always'] }, required: booleanValue,
}, ['key', 'label', 'when']);
export type SignField = FromSchema<typeof signFieldSchema>;

/** One member's vote on a card that members may sign, with the turn it was given in. */
const signatureSchema = object({
  by: stringValue, at: numberValue, turnId: stringValue, approved: booleanValue, text: stringValue,
  values: { type: 'object', additionalProperties: { type: 'string' } },
}, ['by', 'at', 'approved', 'text']);
export type Signature = FromSchema<typeof signatureSchema>;

/**
 * Who besides the people a card asks may sign it, and how many votes settle it. Fixed once `openedAt` is set:
 * `who` is invited, `need` approvals settle it, a dissent either blocks member settlement (`block`) or rejects it.
 */
const quorumSchema = object({
  need: { type: 'integer' }, who: strings, openedAt: numberValue,
  onReject: { type: 'string', enum: ['block', 'reject'] }, fields: array(signFieldSchema), blocked: stringValue,
}, ['need', 'who']);
export type Quorum = FromSchema<typeof quorumSchema>;

/** What a person answered a card with; `via: 'quorum'` when members' signatures settled it. */
const cardAnswerSchema = object({
  by: stringValue, at: numberValue, picked: strings, text: stringValue, approved: booleanValue, remember: booleanValue,
  filled: { type: 'object', additionalProperties: strings },
  via: { type: 'string', enum: ['owner', 'quorum', 'consent'] }, signs: array(signatureSchema),
  /** For `via: 'consent'`: the owner's own message the answer stands on, and the member that brought it. */
  evidence: stringValue, relayedBy: stringValue,
}, ['by', 'at']);
export type CardAnswer = FromSchema<typeof cardAnswerSchema>;

/** A question whose answer and outcome are kept on the same card. */
const cardSchema = object({
  kind: stringValue, ask: stringValue, to: strings, title: stringValue, body: stringValue, by: stringValue, data: record,
  /** A part may say who a reply to its message goes to: the member it was asked on behalf of. */
  answerTo: stringValue,
  options: array(object({ id: stringValue, label: stringValue, detail: stringValue, image: stringValue, open: stringValue }, ['id', 'label'])),
  multi: booleanValue, other: booleanValue, items: array(cardItemSchema),
  approve: stringValue, reject: stringValue, remember: stringValue, rev: { type: 'integer' },
  state: { type: 'string', enum: ['pending', 'answered', 'closed'] },
  answer: cardAnswerSchema, outcome: cardResultSchema, note: stringValue,
  closeReason: { type: 'string', enum: ['withdrawn', 'expired', 'target_unavailable', 'superseded'] },
  quorum: quorumSchema, signs: array(signatureSchema), expiresAt: numberValue,
  /**
   * An approved step that is still running, shown by the result view a plugin declares for `render` (its pdl
   * `results`), which is handed `data`. Gone once the card has an outcome.
   */
  live: object({ render: stringValue, data: record }, ['render', 'data']),
}, ['kind', 'title', 'rev', 'state']);

type LocalizedCard = {
  /** Plugin-provided display text. Options use their answer ids. */
  i18n?: { title: LText; body?: LText; options?: Record<string, LText> };
};
export type Card = FromSchema<typeof cardSchema> & LocalizedCard;

/** What a tool call does, in the vocabulary ACP clients report (ToolKind); the console picks its icon by it. */
export const TOOL_KINDS = ['read', 'edit', 'delete', 'move', 'search', 'execute', 'think', 'fetch', 'other'] as const;
export type ToolKind = (typeof TOOL_KINDS)[number];

const partSchema = {
  type: 'object',
  properties: { type: { type: 'string', enum: ['text', 'thinking', 'tool', 'card', 'reference', 'excerpt'] } },
  required: ['type'],
  oneOf: [
    // `answerTo`: a reply to the message goes to this member (text a plugin says on a member's behalf).
    object({ type: { type: 'string', enum: ['text', 'thinking'] }, text: stringValue, answerTo: stringValue }, ['type', 'text']),
    object({
      type: { type: 'string', enum: ['tool'] }, id: stringValue, name: stringValue, input: stringValue, output: stringValue,
      status: { type: 'string', enum: ['running', 'done', 'failed'] }, agent: booleanValue, kind: { type: 'string', enum: TOOL_KINDS },
    }, ['type', 'id', 'name', 'status']),
    object({ type: { type: 'string', enum: ['card'] }, ...cardSchema.properties }, ['type', ...cardSchema.required]),
    object({
      type: { type: 'string', enum: ['reference'] }, dir: { type: 'string', enum: ['in', 'out'] },
      address: stringValue, title: stringValue, recipients: strings, summary: stringValue,
    }, ['type', 'dir', 'address', 'title']),
    object({
      type: { type: 'string', enum: ['excerpt'] }, text: stringValue,
      title: stringValue, author: stringValue, url: stringValue,
    }, ['type', 'text']),
  ],
} as const satisfies Schema;
export const partsSchema = array(partSchema);
type PartValue = FromSchema<typeof partSchema>;
/** One piece of a message, including a bounded excerpt from an external source. */
export type Part = Exclude<PartValue, { type: 'card' }> | ({ type: 'card' } & Card);

const messageStatusSchema = { type: 'string', enum: ['processing', 'completed', 'failed', 'canceled'] } as const;
export type MessageStatus = FromSchema<typeof messageStatusSchema>;
const replyTerminalSchema = object({
  status: { type: 'string', enum: ['failed', 'canceled'] }, reason: nullableString,
}, ['status', 'reason']);

const countValue = { type: 'integer', minimum: 0 } as const;
export const stepsSchema = object({ count: countValue, tools: countValue, failed: countValue }, ['count', 'tools', 'failed']);

export const messageSchema = object({
  id: stringValue, topicId: stringValue, seq: { type: ['integer', 'null'] },
  from: senderSchema, to: strings, replyTo: nullableString, thread: nullableString, floorEarlier: countValue, threadable: booleanValue, attachments: strings,
  content: stringValue, parts: partsSchema, steps: stepsSchema,
  visibility: { oneOf: [{ type: 'string', enum: ['all'] }, strings] },
  status: { type: ['string', 'null'], enum: [...messageStatusSchema.enum, null] },
  turnId: nullableString, retryOf: nullableString, note: nullableString, terminal: replyTerminalSchema, read: strings, createdAt: numberValue,
  deletedAt: numberValue, deletedBy: stringValue,
}, ['id', 'topicId', 'seq', 'from', 'to', 'replyTo', 'thread', 'attachments', 'content', 'parts', 'status', 'turnId', 'retryOf', 'note', 'read', 'createdAt']);
/** One entry in the history, or a reply still being produced (seq is null). */
export type Message = Omit<FromSchema<typeof messageSchema>, 'parts'> & { parts: Part[] };

export const usageSchema = object({
  /** Total input in this report, including cache reads and writes. */
  inputTokens: numberValue, outputTokens: numberValue,
  cachedReadTokens: numberValue, cachedWriteTokens: numberValue,
  /** The client's reported total, which may include thinking or cover the whole session. */
  totalTokens: numberValue, contextUsed: numberValue, contextSize: numberValue,
});
export type Usage = FromSchema<typeof usageSchema>;

export interface McpServer {
  name: string;
  /** One the owner added, not one the host serves: an adapter does not pre-approve its tools. */
  external?: boolean;
  url?: string;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  headers?: Record<string, string>;
  /** Prefer these tools eagerly on clients with native lazy loading; omitted or empty means the whole group is lazy. */
  eager?: true | string[];
}

const applyModeSchema = { type: 'string', enum: ['live', 'restart', 'new-session'] } as const;
export type ApplyMode = FromSchema<typeof applyModeSchema>;
export const applyModesSchema = object({
  tools: applyModeSchema, prompt: applyModeSchema, model: applyModeSchema, options: applyModeSchema,
}, ['tools', 'prompt', 'model', 'options']);
export type ApplyDimension = keyof Adapter['applies'];

/** A session a client already has, as the client itself lists it. */
export interface ClientSession {
  id: string;
  title?: string;
  /** The directory it was last used in. */
  cwd?: string;
  updatedAt?: number;
  /** Open in another process now (its pid, when the client says): it cannot be continued anywhere else until that one is closed. */
  held?: { pid?: number };
}

export interface StartInput {
  /** The client's session to continue. Absent: open a new one. */
  sessionId?: string;
  /**
   * The session has not been given `systemPrompt` yet: it is new, or it was made outside the host and is continued
   * here for the first time. Continuing a session and being new to the host are two things.
   */
  opening: boolean;
  cwd: string;
  /** Directories besides `cwd` the client may read and write: the topic's own and inherited references. */
  dirs?: string[];
  /** Member-level text. An adapter without a system channel puts it in front of the first turn of a session that is `opening`. */
  systemPrompt?: string;
  /** Language of the host instructions, also used for adapter-supplied framing. */
  lang?: Lang;
  /** Start-input dimensions whose fingerprints differ from the session being continued. */
  changed?: ApplyDimension[];
  mcpServers: McpServer[];
  /** The key the member's client is to run with. How it is handed over (variables, config) is the adapter's to do. */
  key?: ApiKey;
  /** Environment of the selected client login, including for a resumed session. */
  env?: NodeJS.ProcessEnv;
  /** Resolved member-level environment templates, kept separate from account/key environment. */
  memberEnv?: NodeJS.ProcessEnv;
  options: Record<string, unknown>;
}

export interface SessionRefresh {
  /** Whether the adapter accepted an existing session id instead of opening a new session. */
  continued: boolean;
  /** External MCP services whose normalized connection or credentials changed since the last successful start. */
  mcpChanged: string[];
}

export interface TurnAttachment {
  kind: 'image' | 'file';
  /** Absolute path to the stored attachment or its selected original. */
  path: string;
  name: string;
  mimeType: string;
  size: number;
}

export interface TurnInput {
  turnId: string;
  text: string;
  /** Attachments delivered alongside the prompt text for this send or append. */
  attachments?: TurnAttachment[];
}

/**
 * The only failure an adapter reports beyond the error text: `session` means the current client session itself
 * cannot continue (e.g. accumulated media or context limits), so the host seals ordinary sessions automatically while
 * keeping first-delivery adopted sessions for manual handling. Every other failure is just a failed turn with its error.
 */
export type TurnFailure = 'session';

/** An adapter can report the same failure when opening a session as at turn end. */
export class TurnFailureError extends Error {
  readonly failure: TurnFailure;
  readonly sessionId?: string;

  constructor(failure: TurnFailure, cause: Error, sessionId?: string) {
    super(cause.message, { cause });
    this.failure = failure;
    this.sessionId = sessionId;
  }
}

/** An adapter reports that a saved session no longer exists on the client and must be replaced. */
export class SessionGoneError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'SessionGoneError';
  }
}

export type InstanceEvent =
  | { type: 'turn_start'; turn: string; origin: 'self' }
  /** The reported model and, when the adapter resolves a configured alias, its canonical ID. */
  | { type: 'model'; turn: string; model: string; configuredModel?: string }
  /** A different ID starts a new public reply, even with an empty delta. Without IDs the turn has one reply. */
  | { type: 'text'; turn: string; delta: string; message?: string }
  | { type: 'thinking'; turn: string; delta: string }
  /** `message` names the client's own message the call belongs to, when it says: that message's text is process. */
  | { type: 'tool'; turn: string; id: string; phase: 'start' | 'end'; name?: string; input?: string; output?: string; failed?: boolean; agent?: boolean; kind?: ToolKind; message?: string }
  | { type: 'ask'; turn: string; askId: string; title: string; options: AskOption[]; details?: Pick<CardItem, 'fields' | 'code'> }
  | { type: 'usage'; turn?: string; usage: Usage; turnOutputTokens?: number }
  | { type: 'turn_end'; turn: string; outcome: 'completed' | 'failed' | 'canceled'; error?: string; failure?: TurnFailure }
  | { type: 'session'; id: string }
  | { type: 'exit'; reason: string };

export interface InstanceContext {
  topicId: string;
  member: Member;
  /** The instance's only way out. Bound once, for as long as the instance lives. */
  emit(event: InstanceEvent): void;
  log(message: string): void;
}

/**
 * Holds the child process, the current session id and the current turn. Nothing else: no queue, no history.
 * Every turn it starts ends with exactly one `turn_end`, also when the process is lost.
 */
export interface Instance {
  readonly pid?: number;
  /** Start with a session id to continue it, without to open a new one. Resolves to the session id in use. */
  start(input: StartInput): Promise<string>;
  /** Begin a turn. The host only calls it while the instance is idle. */
  send(input: TurnInput): void;
  /** Add input to the running turn. Absent = not supported. */
  append?(input: TurnInput): Promise<void>;
  interrupt(): Promise<void>;
  answer(askId: string, optionId: string): void;
  stop(opts: { force: boolean }): Promise<void>;
}

/**
 * The account windows the service reports. Reset times are Unix milliseconds.
 * Windows come longest first within a group (a week before five hours); the console shows them in this order.
 */
export interface QuotaWindow {
  label: string;
  usedPercent?: number;
  resetsAt?: number;
  /** Present on a fallback reading. Unix milliseconds at the last successful upstream sample. */
  cachedAt?: number;
  /** The model ids this window limits, as members configure and turns report them. Absent: every model of the account. */
  models?: string[];
}

/**
 * The windows that limit `model`. An unknown model, or one no pool lists, is limited by every window: a pool the
 * adapter could not place it in is not evidence that it is free.
 */
export function quotaWindowsFor<T extends Pick<QuotaWindow, 'models'>>(windows: readonly T[], model: string | null | undefined): T[] {
  const id = model?.trim();
  if (!id) return [...windows];
  const pooled = windows.filter((window) => window.models?.includes(id));
  return pooled.length ? windows.filter((window) => !window.models || window.models.includes(id)) : [...windows];
}

/** A member's resolved credentials and adapter options. Without a key, the client uses its own login. */
export interface QuotaContext {
  key?: ApiKey;
  env?: NodeJS.ProcessEnv;
  /** Resolved member environment. Selected credentials in `env` take precedence over it. */
  memberEnv?: NodeJS.ProcessEnv;
  options?: Record<string, unknown>;
}

export interface Adapter {
  /** Shown when choosing an adapter for a member. */
  title: string;
  /** Defaults copied when a person adds a member of this client. Without a `name` the member is called by the client's `title`. */
  memberTemplate?: Partial<Pick<Member, 'name' | 'color'>> & { options?: Member['options'] };
  /** The client product's own mark, a console asset path (`/clients/claude.svg`). A member without a picture of its own is shown with it, on the member's colour: give it a light ground of its own. Absent: the initial is shown. */
  icon?: string;
  detect?(): Promise<{ installed: boolean; version?: string; note?: string }>;
  /** What can be chosen for a member. Answers may be remembered for a while; `fresh` asks the client again, which also shows whether it can be used at all. */
  options?(fresh?: boolean, key?: ApiKey, env?: NodeJS.ProcessEnv): Promise<ConfigField[]>;
  /** The command line that starts this client (`kimi acp`). A member may state another (a path, a wrapper). Absent: the client is not a command. */
  command?: string;
  /** A member must provide its own launch command in `options.command` (generic clients without a fixed default command). */
  requiresCommand?: boolean;
  /** Where this client looks for skills inside a working directory (`.claude/skills`). Absent: it is told the list and reads a skill with a tool. */
  skillsDir?: string;
  /** A turn of this client takes more input while it runs. What the host does with a busy member follows from this and nothing else. */
  append?: boolean;
  /** The protocols of API key this client can run with. Absent: only its own login. With a key, `options` lists the models that key can use. */
  protocols?: ApiKey['protocol'][];
  account?: ClientAccount;
  /**
   * The sessions this client already has under a directory, newest first, and with that the word that one of them,
   * made outside the host, can be continued in a topic. `options` are a member's (how its client is started).
   * Absent: the client cannot say, and nothing made outside is taken in.
   */
  sessions?(cwd: string, options: Record<string, unknown>, env?: NodeJS.ProcessEnv): Promise<ClientSession[]>;
  quota?(ctx?: QuotaContext): Promise<QuotaWindow[]>;
  /** Environment variables that can select a different native login for quota grouping. */
  quotaAccountEnv?: readonly string[];
  /** Canonical JSON shape for the options that affect a quota probe. Absent: all options do. */
  quotaOptionsKey?(options: Record<string, unknown>): unknown;
  /** How a change of each kind reaches a running instance. */
  applies: FromSchema<typeof applyModesSchema>;
  open(ctx: InstanceContext): Instance;
}
