import { existsSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import type { ToolKind } from 'hostlet/sdk';
import type { Adapter, ApiKey, ClientSession, Instance, InstanceContext, ConfigField, Plugin, QuotaContext, QuotaWindow, SessionGoneError, TempDirectory, TurnFailure, TurnInput, Usage } from 'hostlet/sdk';
import { commandLine, commandText, detectCommand } from './command.ts';
import { readTurnImages } from './images.ts';
import { configuredContextWindow, contextWindowOption, keyedModel, keyedOptions, modelWindowFill, windowTokens } from './models.ts';
import { RpcFailure, startRpc, stopRpc, type RpcPeer } from './rpc.ts';

/** Host services stay with the calling adapter, including process-tree supervision and failure identity. */
type AcpHost = Pick<typeof import('hostlet/sdk'), 'startChild' | 'firstLine' | 'onPath' | 'TurnFailureError' | 'SessionGoneError' | 'errorText' | 'TOOL_KINDS'>;

// ACP adapter creation.
export type AcpCommand = ReturnType<typeof commandLine>;
/** `failure: 'session'` says the client session cannot continue; any other failure is just its error text. */
export type WatchedFailure = string | { error: string; failure?: TurnFailure };
/**
 * Armed before a turn's first prompt with the variables the client process was started with (over the host's own);
 * asked once the client reports `end_turn`. An answer may be pending while the client's own record of the turn is
 * still being written; the turn stays open until it settles.
 */
export type WatchFailure = (sessionId: string, env: NodeJS.ProcessEnv) => (() => WatchedFailure | undefined | Promise<WatchedFailure | undefined>) | undefined;
export type AcpMeta = Record<string, unknown>;
export type AcpRpcError = { code?: unknown; message?: string; data?: AcpMeta };
type WireError = Omit<AcpRpcError, 'message'> & { message?: unknown };
export type TokenField = 'inputTokens' | 'outputTokens' | 'thoughtTokens' | 'cachedReadTokens' | 'cachedWriteTokens';

/** How to start an ACP client, which capabilities it supports and how to read its protocol extensions. */
export interface AcpClient {
  /** The adapter name members refer to. */
  id: string;
  title: string;
  memberTemplate?: Adapter['memberTemplate'];
  icon?: Adapter['icon'];
  account?: Adapter['account'];
  /** Managed-login flags, or a replacement argument list when the client needs flags in a particular position. */
  accountArgs?: string[] | ((env: NodeJS.ProcessEnv, args: readonly string[]) => string[] | { args: string[] });
  command: string;
  args: string[];
  /** A prompt can join the running turn. With `true`, the first reply ends the turn. With `supersede`, an accepted prompt supersedes the current owner and replies carry usage deltas. */
  append?: boolean | 'supersede';
  /** The client streams its tool preambles as ordinary assistant text. Only its final segment is a reply. */
  textBeforeTools?: 'progress';
  /** An acknowledgement alone does not establish that this client applied a model change. */
  requireModelConfirmation?: boolean;
  /** The client counts cache reads and writes separately from inputTokens. The default is inclusive input. */
  inputExcludesCache?: boolean;
  /** The client counts thoughtTokens separately from outputTokens. The default is inclusive output. */
  outputExcludesThought?: boolean;
  /**
   * The client lists the sessions it has under a directory (`session/list`) and loads one that was made in another
   * directory and outside the host (verified per client: ACP says nothing about where a session may be loaded).
   */
  sessions?: boolean;
  /** Extra facts from a session/list item's metadata, or false when this client cannot load the item. */
  sessionMeta?(meta: AcpMeta): Pick<ClientSession, 'held'> | false;
  /** An explanation of a session/load or session/resume RPC error the client recognizes from its data or RPC envelope. */
  loadError?(data: AcpMeta, error?: AcpRpcError): string | SessionGoneError | undefined;
  /** Says the client session cannot continue, from this client's ACP error data and RPC envelope. */
  sessionFailure?(data: AcpMeta, error?: AcpRpcError): boolean;
  /**
   * A tool call this client reports in words of its own, in the common ones: the tool's name when it is not in ACP's
   * `name`, and arguments that call a shell command `command` and a file `path`.
   */
  toolCall?(call: { title?: string; status?: string; rawInput?: unknown; _meta?: AcpMeta }): { name?: string; rawInput?: unknown } | undefined;
  /** A count from usage metadata when the corresponding standard field is absent. */
  tokenFromMeta?(meta: AcpMeta, field: TokenField): unknown;
  /** An optional, read-only account quota lookup supplied by this client. */
  quota?(ctx?: QuotaContext): Promise<QuotaWindow[]>;
  quotaAccountEnv?: Adapter['quotaAccountEnv'];
  quotaOptionsKey?: Adapter['quotaOptionsKey'];
  /**
   * What this client needs before its process starts, beyond ACP: launch flags, environment variables and files.
   * `system: true` says the client was given the member-level text here, so it is not put in front of the first turn.
   * `model` is the explicit selection passed to the client by this setup, when it sets one.
   */
  prepare?(setup: { topicId: string; memberId: string; cwd: string; command: AcpCommand; systemPrompt?: string; key?: ApiKey; model?: string; contextWindow?: number; options: Record<string, unknown> }): {
    command?: AcpCommand;
    env?: NodeJS.ProcessEnv;
    system?: boolean;
    model?: string;
    temp?: TempDirectory;
    /** Called before each prompt. A client can confirm an execution failure even if it reports `end_turn`. */
    watchFailure?: WatchFailure;
  };
  /**
   * The `_meta` that hands the member-level text to the client's own system prompt in `session/new`,
   * `session/load` and `session/resume`, when its greeting (`agentCapabilities`) says it takes it there.
   * Text handed over this way is the same in every one of those requests and is not put in front of a turn. It says
   * that only the last set of Hostlet rules is in effect, since a client may keep the text a session was opened with.
   */
  systemPromptMeta?(can: AcpMeta, text: string): AcpMeta | undefined;
  /** For a client that can run with an API key: the protocols it takes, and how a model's id is written as a value of its model option. `prepare` is handed the key, the model and its context window. */
  /** Where this client looks for skills inside a working directory. */
  skillsDir?: string;
  keys?: { protocols: ApiKey['protocol'][]; value?(id: string): string; contextWindow?: boolean };
  /** Optional context sizes from the local client's model catalog, keyed by its actual model option values. */
  modelWindows?(env?: NodeJS.ProcessEnv): Promise<ReadonlyMap<string, number | undefined>>;
}

const CLIENT_INFO = { name: 'hostlet', version: '0.1.0' };
const BUSY_RETRY_MS = [2000, 5000, 15_000, 30_000];
/* What a tool is called when the client does not name it, by the kind of the call. The other kinds do not say what the tool is. */
const KIND_NAMES: Partial<Record<ToolKind, string>> = { execute: 'shell', read: 'read', edit: 'edit', delete: 'delete', move: 'move', search: 'search', fetch: 'fetch' };
/* ACP has no kind for handing work to a sub-agent; clients name that tool Task, Agent or run_subagent. */
const AGENT_TOOL = /^(task|agent|(run_)?sub-?agent)\b/i;
const FILE_KINDS: readonly unknown[] = ['read', 'edit', 'delete', 'move'] satisfies ToolKind[];
const tokenCounts = ['inputTokens', 'outputTokens', 'thoughtTokens', 'cachedReadTokens', 'cachedWriteTokens', 'totalTokens'] as const;

function clientCommand(client: AcpClient, stated?: unknown, env?: NodeJS.ProcessEnv): AcpCommand {
  const override = String(stated ?? '').trim();
  const command: AcpCommand = override || !client.command.trim()
    ? commandLine(override, '')
    : [client.command, ...client.args];
  if (env && client.accountArgs) {
    const args = typeof client.accountArgs === 'function' ? client.accountArgs(env, command.slice(1)) : client.accountArgs;
    if (!Array.isArray(args)) return [command[0], ...args.args];
    // ACP has no positional payload after a trailing option terminator.
    const end = command.at(-1) === '--' ? command.length - 1 : command.length;
    command.splice(end, 0, ...args);
  }
  return command;
}

/** `can`: what the client said it can do when it was greeted (`agentCapabilities`). */
async function connect(
  startChild: AcpHost['startChild'],
  [command, ...args]: AcpCommand, cwd: string,
  options: Pick<Parameters<typeof startRpc>[2], 'onNotification' | 'onRequest' | 'env' | 'member'>,
  started?: (peer: RpcPeer) => void,
): Promise<RpcPeer & { can: any }> {
  const peer = startRpc(command, args, { cwd, tagged: true, startChild, ...options });
  try {
    started?.(peer);
    const greeted = await peer.request('initialize', {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: CLIENT_INFO,
    }, 30_000);
    return Object.assign(peer, { can: greeted?.agentCapabilities ?? {} });
  } catch (error) {
    await peer.child.stop();
    throw error;
  }
}

/**
 * How an existing session is reopened. `session/load` (replays history) stays the default; a client that greets with
 * only `sessionCapabilities.resume` is reopened with `session/resume` (same params and result, no replay).
 */
const continueMethod = (can: any) =>
  !can?.loadSession && can?.sessionCapabilities?.resume ? 'session/resume' : 'session/load';

const isBusy = (error: unknown) =>
  error instanceof RpcFailure && (error.data?.code === 'turn.agent_busy' || /already in progress/i.test(error.message));

function clientError({ code, message, data }: WireError): AcpRpcError {
  return { code, message: typeof message === 'string' ? message : undefined, data };
}

/** The session boundary is the only failure the host acts on; everything else is the client's error as it said it. */
export function acpFailure(client: AcpClient, error: WireError): TurnFailure | undefined {
  // ACP AuthRequired and errors from a tool's command are about the login or the command, never the session.
  if (error.code === -32000 || error.data?.service === 'command') return;
  return client.sessionFailure?.(error.data ?? {}, clientError(error)) ? 'session' : undefined;
}

function describeRpcError(error: { code?: unknown; data?: unknown }): string {
  const parts = error.code === undefined ? [] : [`code=${String(error.code)}`];
  if (error.data !== undefined) {
    try { parts.push(`data=${JSON.stringify(error.data).slice(0, 400)}`); } catch { parts.push('data=[unserializable]'); }
  }
  return parts.join(' ') || 'no metadata';
}

type ConfigChoice = { value: string; name?: string };
type ConfigOption = {
  id: string;
  name?: string;
  type: string;
  category?: string;
  currentValue?: unknown;
  options?: (ConfigChoice | { options: ConfigChoice[] })[];
};
const isModelOption = (option: ConfigOption) => option.category === 'model' || option.id === 'model';
function modelOf(state?: { configOptions?: ConfigOption[]; models?: { currentModelId?: unknown } }): string | undefined {
  const option = state?.configOptions?.find(isModelOption);
  const model = option ? option.currentValue : state?.models?.currentModelId;
  return typeof model === 'string' && model.trim() ? model : undefined;
}

type PromptResult = { stopReason?: string; usage?: unknown; error?: { message?: unknown; code?: unknown; data?: AcpMeta } };
type PromptOutcome = { result: PromptResult | undefined } | { error: unknown };
type PendingAppend = {
  sequence: number;
  resolve: () => void;
  reject: (error: unknown) => void;
};
type RawUsage = Usage & { thoughtTokens?: number };
type SupersedePrompts = {
  sent: number;
  owner: number;
  pending: number; // Diagnostic only: superseded prompts need not reply.
  ownerOutcome?: PromptOutcome;
  appending?: PendingAppend;
  tokens: RawUsage;
};
type ActiveTurn = {
  id: string;
  retry?: NodeJS.Timeout;
  interrupting?: boolean;
  said?: boolean;
  reply?: BufferedReply;
  rawUsage?: RawUsage;
  checkFailure?: ReturnType<WatchFailure>;
  prompts?: SupersedePrompts;
  /** What each tool call has said of itself: an update carries only what changed. */
  toolCalls?: Map<string, { stated?: string; name?: string; kind?: ToolKind; locations?: { path?: unknown }[]; title?: string; args?: string; input?: string }>;
};

/** ACP chunks have no final/progress phase. Keep only the current tool step undecided. */
class BufferedReply {
  private segments: { chunks: { type: 'text' | 'thinking'; delta: string }[] }[] = [{ chunks: [] }];

  write(ctx: InstanceContext, turn: string, type: 'text' | 'thinking', delta: string) {
    const chunks = this.segments.at(-1)!.chunks;
    if (type === 'thinking' && this.segments.length === 1 && !chunks.length) {
      ctx.emit({ type, turn, delta });
      return;
    }
    const last = chunks.at(-1);
    if (last?.type === type) last.delta += delta;
    else chunks.push({ type, delta });
  }

  /** A rejected prompt rejoins its segment to the previous one if this tool step is still open. */
  split(provisional = false) {
    if (!provisional && !this.segments.at(-1)!.chunks.length) return;
    const segment: (typeof this.segments)[number] = { chunks: [] };
    this.segments.push(segment);
    return () => {
      const i = this.segments.indexOf(segment);
      if (i < 1) return;
      const previous = this.segments[i - 1]!;
      previous.chunks = previous.chunks.concat(segment.chunks);
      this.segments.splice(i, 1);
    };
  }

  flush(ctx: InstanceContext, turn: string, final: boolean) {
    const segments = this.segments.filter(({ chunks }) => chunks.length);
    this.segments = [{ chunks: [] }];
    const answer = final ? segments.findLast(({ chunks }) => chunks.some(c => c.type === 'text' && c.delta.trim())) : undefined;
    for (const segment of segments) {
      for (const [part, chunk] of segment.chunks.entries()) {
        const type = segment === answer ? chunk.type : 'thinking';
        const separator = type === 'thinking' && segment.chunks[part - 1]?.type !== chunk.type ? '\n\n' : '';
        ctx.emit({ type, turn, delta: separator + chunk.delta });
      }
    }
  }
}

function open(host: AcpHost, client: AcpClient, ctx: InstanceContext): Instance {
  let peer: (RpcPeer & { can?: { promptCapabilities?: { image?: boolean } } }) | undefined;
  let sessionId = '';
  let sessionModel: { name: string } | undefined;
  let configuredModel: string | undefined;
  let windowOverride: number | undefined;
  let stopping = false;
  let watchFailure: WatchFailure | undefined;
  let processEnv: NodeJS.ProcessEnv = {};
  /** Member-level text waiting for the first turn: ACP has no system channel. */
  let preface: string | undefined;
  let turn: ActiveTurn | undefined;
  let temp: TempDirectory | undefined;
  const release = () => {
    temp?.release();
    temp = undefined;
  };
  const asks = new Map<string, number | string>();

  const logPrompt = (id: string, prompts: SupersedePrompts, event: string) => {
    ctx.log(`ACP supersede turn=${id} ${event} owner=${prompts.owner} pending=${prompts.pending}`);
  };

  const end = (outcome: 'completed' | 'failed' | 'canceled', error?: string, failure?: TurnFailure) => {
    if (!turn) return;
    turn.reply?.flush(ctx, turn.id, true);
    clearTimeout(turn.retry);
    const id = turn.id;
    if (turn.prompts) logPrompt(id, turn.prompts, `end=${outcome}`);
    const pendingAppend = turn.prompts?.appending;
    if (pendingAppend) turn.prompts!.appending = undefined;
    turn = undefined;
    pendingAppend?.reject(new Error(error ? `这一轮已结束：${error}` : '这一轮已结束，未能追加'));
    for (const requestId of asks.values()) peer?.respond(requestId, { outcome: { outcome: 'cancelled' } });
    asks.clear();
    ctx.emit({
      type: 'turn_end', turn: id, outcome,
      ...(error !== undefined ? { error } : {}),
      ...(failure ? { failure } : {}),
    });
  };

  const usageOf = (source: any): RawUsage | undefined => {
    if (!source) return undefined;
    const tokenCount = (field: TokenField) => source[field] ?? client.tokenFromMeta?.(source._meta ?? {}, field);
    const usage: RawUsage = {
      inputTokens: tokenCount('inputTokens'),
      outputTokens: tokenCount('outputTokens'),
      thoughtTokens: tokenCount('thoughtTokens'),
      cachedReadTokens: tokenCount('cachedReadTokens'),
      cachedWriteTokens: tokenCount('cachedWriteTokens'),
      totalTokens: source.totalTokens,
      contextUsed: source.used,
      contextSize: windowTokens(source.size),
    };
    const fields = Object.entries(usage).filter(([, value]) => typeof value === 'number');
    return fields.length ? Object.fromEntries(fields) as RawUsage : undefined;
  };

  const isGeneric = !client.command.trim();
  const appendMode = isGeneric ? (ctx.member.options.append === true ? true : undefined) : client.append;
  const excludesCache = isGeneric ? ctx.member.options.inputExcludesCache === true : client.inputExcludesCache === true;
  const excludesThought = isGeneric ? ctx.member.options.outputExcludesThought === true : client.outputExcludesThought === true;

  const normalizeUsage = (snapshot: RawUsage): Usage | undefined => {
    const { thoughtTokens, ...rest } = snapshot;
    let normalized: Usage = rest.contextSize === undefined && rest.contextUsed !== undefined && windowOverride !== undefined
      ? { ...rest, contextSize: windowOverride } : rest;
    const { inputTokens, cachedReadTokens = 0, cachedWriteTokens = 0 } = normalized;
    if (inputTokens !== undefined) {
      if (excludesCache) {
        normalized = { ...normalized, inputTokens: inputTokens + cachedReadTokens + cachedWriteTokens };
      } else if (Math.max(cachedReadTokens, cachedWriteTokens) > inputTokens) {
        // Explicitly clear the denominator in the host's merged snapshot until the client reports a valid one.
        normalized = { ...normalized, inputTokens: undefined };
      }
    }
    if (excludesThought && thoughtTokens !== undefined) {
      normalized = { ...normalized, outputTokens: (normalized.outputTokens ?? 0) + thoughtTokens };
    }
    return Object.keys(normalized).length ? normalized : undefined;
  };

  const recordUsage = (current: ActiveTurn, snapshot: RawUsage | undefined, fromPrompt = false) => {
    if (snapshot) {
      const tokens = current.prompts?.tokens;
      if (tokens && fromPrompt) {
        for (const field of tokenCounts) {
          const count = snapshot[field];
          if (count !== undefined) tokens[field] = (tokens[field] ?? 0) + count;
        }
      }
      // Context and live usage are snapshots. Only prompt replies contribute to the summed counters.
      current.rawUsage = { ...current.rawUsage, ...snapshot, ...tokens };
    }
    const usage = current.rawUsage && normalizeUsage(current.rawUsage);
    if (snapshot && usage) ctx.emit({ type: 'usage', turn: current.id, usage });
    return usage;
  };

  const outputOf = (content: any): string | undefined => {
    if (!Array.isArray(content)) return undefined;
    const texts = content.map((c) => c?.content?.text ?? c?.text).filter((t) => typeof t === 'string');
    return texts.length ? texts.join('\n').slice(-4000) : undefined;
  };

  /* The client's kind of a tool call, when it is one of ACP's ToolKind values: an unknown one is not passed on. */
  const toolKind = (kind: unknown): ToolKind | undefined => (host.TOOL_KINDS as readonly unknown[]).includes(kind) ? kind as ToolKind : undefined;
  /* The trace lists the first line of an input, so a call on a file starts with its path; its other arguments follow. */
  const inputOf = (raw: any, path?: string): string | undefined => {
    if (raw === undefined || raw === null) return undefined;
    if (typeof raw === 'string') return path ? `${path}\n${raw}` : raw;
    if (typeof raw.command === 'string') return raw.command;
    if (!path) return JSON.stringify(raw).slice(0, 2000);
    const rest = Object.entries(raw).filter(([, value]) => value !== path);
    return rest.length ? `${path}\n${JSON.stringify(Object.fromEntries(rest)).slice(0, 2000)}` : path;
  };
  /*
   * ACP's `title` describes one call to a person and is often the whole command, so it never names the step. The tool itself is
   * in `name`, which is optional. Without one, the title may be all that says what was done: it leads the input when the kind does not
   * say which tool it is, and stands in for arguments that were not reported.
   */
  const toolCallOf = (current: ActiveTurn, update: any): { name: string; input?: string; kind?: ToolKind; agent?: true } => {
    const calls: NonNullable<ActiveTurn['toolCalls']> = current.toolCalls ??= new Map(), known = calls.get(update.toolCallId);
    const own = client.toolCall?.(update), raw: any = own?.rawInput ?? update.rawInput;
    const kind = toolKind(update.kind) ?? known?.kind, locations = update.locations ?? known?.locations;
    // A name said again changes nothing, so it does not replace the one read from the arguments of an earlier report.
    const name = own?.name || (update.name === known?.stated ? undefined : update.name) || known?.name;
    const path = FILE_KINDS.includes(kind)
      ? [locations?.[0]?.path, raw?.file_path, raw?.filePath, raw?.path].find((path): path is string => typeof path === 'string' && !!path) : undefined;
    const title = update.title || known?.title, args = inputOf(raw, path) || known?.args;
    const short = name || (kind && KIND_NAMES[kind]);
    const input = name || (short && args) || title === args ? args : [title?.slice(0, 2000), args].filter(Boolean).join('\n') || undefined;
    calls.set(update.toolCallId, { stated: update.name || known?.stated, name, kind, locations, title, args, input });
    // A later title may be about how the call went, so only the first one can tell a sub-agent. An empty input takes back a title told earlier.
    const agent = AGENT_TOOL.test(short || (!known && title) || '');
    return { name: short || 'tool', ...(input === known?.input ? {} : { input: input ?? '' }), ...(kind ? { kind } : {}), ...(agent ? { agent } : {}) };
  };

  const onNotification = (method: string, params: any) => {
    if (method !== 'session/update' || (sessionId && params.sessionId !== undefined && params.sessionId !== sessionId)) return;
    const update = params.update ?? {};
    if (update.sessionUpdate === 'config_option_update') {
      const model = modelOf(update);
      if (model) sessionModel = { name: model };
      return;
    }
    if (!turn) {
      // Played back while a session loads, or output outside a turn: what was said is not said again, but how full the session's context is, is told.
      const usage = update.sessionUpdate === 'usage_update' ? usageOf(update) : undefined;
      const normalized = usage && normalizeUsage(usage);
      if (normalized) ctx.emit({ type: 'usage', usage: normalized });
      return;
    }
    const id = turn.id;
    if (['agent_message_chunk', 'agent_thought_chunk', 'tool_call'].includes(update.sessionUpdate)) turn.said = true;
    switch (update.sessionUpdate) {
      case 'agent_message_chunk':
      case 'agent_thought_chunk': {
        const delta = update.content?.text;
        if (typeof delta === 'string' && delta) {
          const type = update.sessionUpdate === 'agent_message_chunk' ? 'text' : 'thinking';
          if (turn.reply) turn.reply.write(ctx, id, type, delta);
          else ctx.emit({ type, turn: id, delta });
        }
        return;
      }
      case 'user_message_chunk':
        turn.reply?.split();
        return;
      case 'tool_call': {
        turn.reply?.flush(ctx, id, false);
        ctx.emit({ type: 'tool', turn: id, id: update.toolCallId, phase: 'start', ...toolCallOf(turn, update) });
        return;
      }
      case 'tool_call_update': {
        const done = update.status === 'completed' || update.status === 'failed';
        const output = outputOf(update.content);
        ctx.emit({
          type: 'tool', turn: id, id: update.toolCallId, phase: done ? 'end' : 'start', ...toolCallOf(turn, update), ...(output ? { output } : {}),
          ...(update.status === 'failed' ? { failed: true } : {}),
        });
        return;
      }
      case 'usage_update':
        recordUsage(turn, usageOf(update));
        return;
      default:
        return;
    }
  };

  const onRequest = (id: number | string, method: string, params: any) => {
    if (method !== 'session/request_permission' || !turn) return peer?.reject(id, 'hostlet does not handle this request');
    turn.reply?.flush(ctx, turn.id, false);
    const askId = String(id);
    asks.set(askId, id);
    const call = params.toolCall;
    const input = call?.rawInput;
    const shell = call?.kind === 'execute';
    const cwd = shell && typeof input?.cwd === 'string' ? input.cwd : undefined;
    const locations = call?.locations;
    const paths = Array.isArray(locations)
      ? locations.map((location) => location?.path).filter((path) => typeof path === 'string')
      : [];
    const target = cwd || paths.join('、') || [input?.file_path, input?.path, input?.target]
      .find((value): value is string => typeof value === 'string' && !!value);
    const payload = typeof input === 'string' ? input : input == null ? undefined : JSON.stringify(input, null, 2);
    ctx.emit({
      type: 'ask', turn: turn.id, askId,
      title: shell ? '执行命令' : call?.title || call?.kind || '请求权限',
      options: (params.options ?? []).map((o: any) => ({ id: o.optionId, label: o.name ?? o.optionId, kind: o.kind })),
      details: {
        ...(target ? { fields: [{ label: cwd ? '工作目录' : '目标', value: target }] } : {}),
        ...(payload ? { code: { label: shell && typeof input === 'string' ? '命令' : '操作参数', text: payload } } : {}),
      },
    });
  };

  const finishPrompt = (current: ActiveTurn, outcome: PromptOutcome, usage: Usage | undefined) => {
    if ('error' in outcome) {
      const { error } = outcome;
      if (error instanceof RpcFailure && error.code === -32800) end('canceled');
      else {
        if (error instanceof RpcFailure) ctx.log(`prompt rpc error (${describeRpcError(error)})`);
        end('failed', host.errorText(error), error instanceof RpcFailure ? acpFailure(client, error) : undefined);
      }
      return;
    }
    const reason = outcome.result?.stopReason;
    if (reason === 'end_turn') {
      const judge = (observed: WatchedFailure | undefined) => {
        if (observed) {
          if (typeof observed === 'string') end('failed', observed);
          else end('failed', observed.error, observed.failure);
          return;
        }
        // Ended with nothing said, nothing spent and no reason given. Nothing here says why.
        if (!current.said && !usage?.inputTokens && !usage?.outputTokens) {
          end('failed', '客户端这一轮结束了，但没有任何输出，也没有用量，它也没有说明原因。');
          return;
        }
        end('completed');
      };
      const observed = current.checkFailure?.();
      if (!(observed instanceof Promise)) return judge(observed);
      void observed.catch((error: unknown) => {
        ctx.log(`failure check failed: ${host.errorText(error)}`);
        return undefined;
      }).then((found) => {
        // stop() owns the outcome of a turn it ended while the check was pending.
        if (turn === current && !stopping) judge(found);
      });
    } else if (reason === 'cancelled') end('canceled');
    else {
      const error = reason === 'error' ? outcome.result?.error : undefined;
      if (error) ctx.log(`prompt result error (${describeRpcError(error)})`);
      end('failed', typeof error?.message === 'string' ? error.message : `client stopped: ${reason}`, error ? acpFailure(client, error) : undefined);
    }
  };

  const run = (current: ActiveTurn, input: TurnInput, attempt?: number, pendingAppend?: PromiseWithResolvers<void>) => {
    if (stopping) {
      pendingAppend?.reject(new Error('这一轮现在不能追加'));
      return;
    }
    if (attempt !== undefined) {
      if (sessionModel) ctx.emit({ type: 'model', turn: current.id, model: sessionModel.name, ...(configuredModel ? { configuredModel } : {}) });
      current.checkFailure = watchFailure?.(sessionId, processEnv);
    }
    const prompts = current.prompts;
    const sequence = prompts ? ++prompts.sent : 0;
    if (prompts) {
      prompts.pending++;
      if (attempt !== undefined) prompts.owner = sequence;
      if (pendingAppend) prompts.appending = { sequence, resolve: pendingAppend.resolve, reject: pendingAppend.reject };
      logPrompt(current.id, prompts, `sent=${sequence}`);
    }

    const undoSplit = attempt === undefined ? current.reply?.split(true) : undefined;
    const settle = (outcome: PromptOutcome) => {
      // stop() owns the final outcome once the host has decided to end the process.
      if (turn !== current || stopping) return;
      const superseded = prompts && sequence < prompts.owner;
      if ('error' in outcome && !superseded) undoSplit?.();
      if (prompts) {
        prompts.pending--;
        logPrompt(current.id, prompts, `reply=${sequence}`);
        // A busy first prompt can be retried while it is still the only prompt for this turn.
        if ('error' in outcome && attempt !== undefined && attempt < BUSY_RETRY_MS.length &&
          prompts.sent === sequence && isBusy(outcome.error)) {
          current.retry = setTimeout(() => {
            current.retry = undefined;
            run(current, input, attempt + 1);
          }, BUSY_RETRY_MS[attempt]);
          return;
        }
        // A superseded reply can add usage until turn_end, but must never start a second failure check.
        const usage = recordUsage(current, 'result' in outcome ? usageOf(outcome.result?.usage) : undefined, true);
        if (superseded) return;
        const appending = prompts.appending;
        const accept = (append: PendingAppend, result?: PromptOutcome) => {
          prompts.appending = undefined;
          logPrompt(current.id, prompts, `accepted=${append.sequence}`);
          prompts.owner = append.sequence;
          prompts.ownerOutcome = result;
          logPrompt(current.id, prompts, `handoff=${append.sequence}`);
          append.resolve();
        };
        if (appending?.sequence === sequence) {
          if ('error' in outcome) {
            prompts.appending = undefined;
            appending.reject(outcome.error);
          } else if (outcome.result?.stopReason === 'cancelled' && (current.interrupting || prompts.ownerOutcome)) {
            prompts.appending = undefined;
            appending.reject(new Error('这一轮已取消，未能追加'));
          } else {
            accept(appending, outcome);
          }
        } else if (appending && 'result' in outcome && outcome.result?.stopReason === 'end_turn') {
          accept(appending);
        } else {
          prompts.ownerOutcome = outcome;
        }
        const terminal = prompts.ownerOutcome;
        if (!terminal || prompts.appending) return;
        // The append result can itself confirm delivery. Let append()'s awaiters commit
        // the accepted input before turn_end, even if both replies arrived in one read.
        if (pendingAppend) {
          setImmediate(() => {
            if (turn === current && !stopping) finishPrompt(current, terminal, recordUsage(current, undefined));
          });
        } else {
          finishPrompt(current, terminal, usage);
        }
        return;
      }

      // A busy first prompt can be retried.
      if ('error' in outcome && attempt !== undefined && attempt < BUSY_RETRY_MS.length && isBusy(outcome.error)) {
        current.retry = setTimeout(() => {
          current.retry = undefined;
          run(current, input, attempt + 1);
        }, BUSY_RETRY_MS[attempt]);
        return;
      }
      const usage = recordUsage(current, 'result' in outcome ? usageOf(outcome.result?.usage) : undefined, true);
      if (attempt !== undefined) finishPrompt(current, outcome, usage);
      else if ('error' in outcome) ctx.log(`append failed: ${host.errorText(outcome.error)}`);
    };

    try {
      const images = peer!.can?.promptCapabilities?.image === true ? readTurnImages(input.attachments) : [];
      void peer!.request<PromptResult>('session/prompt', { sessionId, prompt: [{ type: 'text', text: input.text }, ...images] }).then(
        (result) => settle({ result }),
        (error) => settle({ error }),
      );
    } catch (error) {
      settle({ error });
    }
  };

  return {
    get pid() {
      return peer?.child.pid;
    },
    async start(input) {
      const classify = (error: unknown): never => {
        const failure = error instanceof RpcFailure ? acpFailure(client, error) : undefined;
        throw failure && error instanceof Error ? new host.TurnFailureError(failure, error) : error;
      };
      const command = clientCommand(client, input.options.command, input.env);
      const selected = input.key ? {
        model: keyedModel(input.options, ctx.member.name),
        contextWindow: client.keys?.contextWindow ? configuredContextWindow(input.options) : undefined,
      } : undefined;
      windowOverride = selected?.contextWindow;
      const prepared = client.prepare?.({
        topicId: ctx.topicId, memberId: ctx.member.id, cwd: input.cwd, command, options: input.options,
        ...(input.key ? { key: input.key, ...selected } : {}),
        ...(input.systemPrompt ? { systemPrompt: input.systemPrompt } : {}),
      });
      temp = prepared?.temp;
      watchFailure = prepared?.watchFailure;
      processEnv = { ...input.memberEnv, ...prepared?.env, ...input.env };
      if (prepared?.model) sessionModel = { name: prepared.model };
      if (selected) configuredModel = prepared?.model ?? selected.model;
      const started = await connect(host.startChild, prepared?.command ?? command, input.cwd, {
        onNotification, onRequest, env: processEnv, member: ctx.member,
      }, (spawned) => {
        peer = spawned;
        if (temp) {
          spawned.child.proc.once('close', () => {
            try { release(); } catch (error) { ctx.log(`could not remove client temp files: ${host.errorText(error)}`); }
          });
          temp.track(spawned.child.pid);
        }
      }).catch(classify);
      void started.child.exited.then(({ code, stderr }) => {
        if (stopping) return;
        if (turn) turn.reply?.flush(ctx, turn.id, true);
        ctx.emit({ type: 'exit', reason: `${client.command || command[0]} 退出（code ${code}）${stderr ? ` ${stderr.trim().split('\n').at(-1)}` : ''}` });
      });
      const mcpServers = input.mcpServers.map((server) =>
        server.url
          ? { type: 'http', name: server.name, url: server.url, headers: Object.entries(server.headers ?? {}).map(([name, value]) => ({ name, value })) }
          : { name: server.name, command: server.command ?? '', args: server.args ?? [], env: Object.entries(server.env ?? {}).map(([name, value]) => ({ name, value })) },
      );
      const heading = input.lang === 'en'
        ? 'The following complete set of updated rules replaces the previous rules.'
        : '以下为更新后的完整规则，替换此前的规则。';
      const scope = input.lang === 'en'
        ? 'Hostlet rules follow. Where there is more than one set of Hostlet rules, only the last complete set is in effect.'
        : '以下为 Hostlet 规则。如有多份 Hostlet 规则，仅最后一份完整生效。';
      const rules = prepared?.system ? undefined : input.systemPrompt;
      // A session can keep the text it was opened with and add each reopen's after it. One text for both says which
      // set is in effect, and lets the client drop a reopen's text when it is the same.
      const system = rules && client.systemPromptMeta?.(started.can, `${scope}\n\n${rules}`);
      const params = { cwd: input.cwd, mcpServers, ...(system ? { _meta: system } : {}) };
      const reopen = continueMethod(started.can);
      const opened = await (input.sessionId
        ? started.request(reopen, { sessionId: input.sessionId, ...params }, 120_000).catch((error) => {
            if (error instanceof RpcFailure && acpFailure(client, error)) classify(error);
            const mapped = error instanceof RpcFailure ? client.loadError?.(error.data ?? {}, clientError(error)) : undefined;
            if (mapped instanceof Error) throw mapped;
            if (typeof mapped === 'string') throw new Error(mapped);
            // ACP v1 names an unknown session with -32002 and its ID in data, for either method.
            const unknown = error instanceof RpcFailure && error.code === -32002 && error.data?.sessionId === input.sessionId;
            // The older signs were seen on session/load; a resume refusal can quote a path, so only the client reads its text.
            if (error instanceof RpcFailure && (unknown || reopen === 'session/load' && (
              error.code === -32002
              || error.data?.code === 'session_not_found'
              || error.data?.errorKind === 'session_not_found'
              || /\bsession\b.*\bnot found\b|\bno such session\b|\bunknown session\b/i.test(error.message)
            ))) throw new host.SessionGoneError(error.message, { cause: error });
            throw error;
          })
        : started.request('session/new', params, 120_000)).catch(classify);
      sessionId = input.sessionId || opened.sessionId;
      const reported = modelOf(opened);
      if (reported) sessionModel = { name: reported };
      if (rules && !system) {
        if (input.opening) preface = rules;
        else if (input.changed?.includes('prompt')) preface = `${heading}\n\n${rules}`;
      }

      let configOptions = (opened?.configOptions ?? []) as ConfigOption[];
      // A model change can replace the available values and reset every other option. Set it first, then
      // use each response's configOptions as the state for the next option instead of the session-open snapshot.
      const optionOrder = [...configOptions].sort((a, b) => Number(isModelOption(b)) - Number(isModelOption(a)));
      const initialById = new Map(optionOrder.map((option) => [option.id, option]));
      const pending = optionOrder.map(({ id }) => id);
      const queued = new Set(pending);
      const attempted = new Set<string>();
      const enqueue = (id: string) => {
        if (attempted.has(id) || queued.has(id)) return;
        pending.push(id);
        queued.add(id);
      };
      let hasFreshOptions = true;
      while (pending.length) {
        const id = pending.shift()!;
        queued.delete(id);
        const option = configOptions.find((current) => current.id === id);
        const source = option ?? initialById.get(id);
        if (!source) continue;
        const modelOption = isModelOption(option ?? source);
        // A keyed model ID can be written by hand. Use the same client value as the launch config.
        const configured = modelOption && selected ? prepared?.model ?? selected.model : input.options[id];
        if (typeof configured !== 'string') {
          attempted.add(id);
          continue;
        }
        const wanted = modelOption && !selected ? configured.trim() : configured;
        if (!wanted) {
          attempted.add(id);
          continue;
        }
        if (!option) {
          if (hasFreshOptions) {
            ctx.log(`ACP config option warning: ${id}=${JSON.stringify(wanted)} is unavailable in configOptions`);
          }
          continue;
        }
        if (hasFreshOptions && wanted === option.currentValue) {
          attempted.add(id);
          continue;
        }
        attempted.add(id);
        const before = sessionModel;
        try {
          const updated = await started.request('session/set_config_option', { sessionId, configId: option.id, value: wanted }, 30_000);
          const returned = Array.isArray(updated?.configOptions) ? updated.configOptions as ConfigOption[] : undefined;
          if (returned) {
            configOptions = returned;
            hasFreshOptions = true;
            for (const current of returned) if (!attempted.has(current.id)) enqueue(current.id);
          } else {
            // Do not let a response without state make a later option look already applied from the old snapshot.
            hasFreshOptions = false;
            ctx.log(`ACP config option warning: ${option.id}=${JSON.stringify(wanted)} response did not include configOptions`);
          }
          const effective = returned?.find(({ id }) => id === option.id)?.currentValue;
          if (returned && effective !== wanted) {
            ctx.log(`ACP config option warning: ${option.id} requested ${JSON.stringify(wanted)}, effective ${JSON.stringify(effective)}`);
          }
          const model = modelOf(updated);
          if (model) {
            sessionModel = { name: model };
            if (modelOption && !client.requireModelConfirmation) configuredModel = model;
          } else if (modelOption && !client.requireModelConfirmation && sessionModel === before) sessionModel = { name: wanted };
        } catch (error) {
          if (modelOption && error instanceof RpcFailure && acpFailure(client, error)) classify(error);
          ctx.log(`could not set ${option.id}=${wanted}: ${host.errorText(error)}`);
        }
      }
      return sessionId;
    },
    send(input) {
      const current: ActiveTurn = { id: input.turnId };
      if (client.textBeforeTools === 'progress') current.reply = new BufferedReply();
      if (appendMode === 'supersede') current.prompts = { sent: 0, owner: 0, pending: 0, tokens: {} };
      turn = current;
      const text = preface ? `${preface}\n\n---\n\n${input.text}` : input.text;
      preface = undefined;
      run(current, { ...input, text }, 0);
    },
    ...(appendMode
      ? {
          async append(input: TurnInput) {
            const current = turn;
            if (!current || current.id !== input.turnId || stopping || current.interrupting) throw new Error('这一轮现在不能追加');
            if (current.retry) throw new Error('这一轮正在等待重试');
            if (asks.size > 0) throw new Error('这一轮正在等待权限确认');
            if (current.prompts) {
              if (current.prompts.ownerOutcome) throw new Error('这一轮现在不能追加');
              if (current.prompts.appending) throw new Error('上一条追加尚未确认');
              const pending = Promise.withResolvers<void>();
              run(current, input, undefined, pending);
              return pending.promise;
            }
            run(current, input);
          },
        }
      : {}),
    async interrupt() {
      if (!turn) return;
      turn.interrupting = true;
      if (turn.retry) return end('canceled');
      for (const requestId of asks.values()) peer!.respond(requestId, { outcome: { outcome: 'cancelled' } });
      asks.clear();
      peer!.notify('session/cancel', { sessionId });
    },
    answer(askId, optionId) {
      const id = asks.get(askId);
      if (id === undefined) return;
      asks.delete(askId);
      peer!.respond(id, { outcome: { outcome: 'selected', optionId } });
    },
    async stop({ force }) {
      stopping = true;
      if (peer) {
        if (force) await stopRpc(peer, true);
        if (!force || temp) await peer.child.stop();
      }
      end('canceled', '实例被停止');
      release();
    },
  };
}

export function acpAdapter(host: AcpHost, client: AcpClient): Adapter {
  const fixedCommand = client.command.trim();
  const readOptions = async (env?: NodeJS.ProcessEnv): Promise<ConfigOption[]> => {
    const cwd = tmpdir();
    const peer = await connect(host.startChild, clientCommand(client, undefined, env), cwd, { env, onNotification() {}, onRequest: (id) => peer.reject(id, 'not available') });
    try {
      const created = await peer.request('session/new', { cwd, mcpServers: [] }, 120_000);
      return (created.configOptions ?? []) as ConfigOption[];
    } finally {
      await stopRpc(peer, true);
    }
  };
  const fields = (options: ConfigOption[], windows?: ReadonlyMap<string, number | undefined>): ConfigField[] => options.flatMap((o) => {
    if (o.type !== 'select' || !Array.isArray(o.options)) return [];
    const model = isModelOption(o);
    const current = typeof o.currentValue === 'string' ? o.currentValue : '';
    const choice = (value: string, label: string) => ({
      value, label,
      ...(model ? { fill: modelWindowFill(windows?.get(value || current)) } : {}),
    });
    const choices = [
      choice('', `跟随 ${client.title} 的默认（${o.currentValue ?? ''}）`),
      ...o.options.flatMap((c) => 'options' in c ? c.options : [c]).map((c) => choice(c.value, c.name ?? c.value)),
    ];
    return [{
      key: o.id, label: o.name ?? o.id, kind: model ? 'string' as const : 'select' as const, default: '',
      ...(model ? { suggestions: choices } : { options: choices }),
    }];
  });
  const genericOptionFields: readonly ConfigField[] = [
    {
      key: 'command',
      label: { default: '启动命令', translations: { zh: '启动命令', en: 'Launch command' } },
      description: {
        default: '启动这个 ACP 客户端的完整命令行，例如 goose acp 或 /opt/bin/my-acp --stdio。',
        translations: {
          zh: '启动这个 ACP 客户端的完整命令行，例如 goose acp 或 /opt/bin/my-acp --stdio。',
          en: 'Full command line to start this ACP client, such as goose acp or /opt/bin/my-acp --stdio.',
        },
      },
      kind: 'string',
      required: true,
    },
    {
      key: 'model',
      label: { default: '模型', translations: { zh: '模型', en: 'Model' } },
      description: {
        default: '留空使用客户端默认模型，或直接填写模型 ID。',
        translations: {
          zh: '留空使用客户端默认模型，或直接填写模型 ID。',
          en: 'Leave blank for the client default, or enter a model ID directly.',
        },
      },
      kind: 'string',
      default: '',
    },
    contextWindowOption(false),
    {
      key: 'append',
      label: { default: '支持回合中追加', translations: { zh: '支持回合中追加', en: 'Supports appending during a turn' } },
      description: {
        default: '实测确认回合进行中再发 prompt 会并入当前轮时才开启。',
        translations: {
          zh: '实测确认回合进行中再发 prompt 会并入当前轮时才开启。',
          en: 'Enable only after verifying that prompts sent during a turn join the current turn.',
        },
      },
      kind: 'boolean',
      default: false,
    },
    {
      key: 'inputExcludesCache',
      label: { default: 'inputTokens 不含缓存', translations: { zh: 'inputTokens 不含缓存', en: 'inputTokens excludes cache' } },
      description: {
        default: '仅当客户端报告的 inputTokens 不含缓存读取和写入时开启。',
        translations: {
          zh: '仅当客户端报告的 inputTokens 不含缓存读取和写入时开启。',
          en: 'Enable only when the client’s reported inputTokens exclude cache reads and writes.',
        },
      },
      kind: 'boolean',
      default: false,
    },
    {
      key: 'outputExcludesThought',
      label: { default: 'outputTokens 不含思考', translations: { zh: 'outputTokens 不含思考', en: 'outputTokens excludes thinking' } },
      description: {
        default: '仅当客户端报告的 outputTokens 不含 thoughtTokens 时开启。',
        translations: {
          zh: '仅当客户端报告的 outputTokens 不含 thoughtTokens 时开启。',
          en: 'Enable only when the client’s reported outputTokens exclude thoughtTokens.',
        },
      },
      kind: 'boolean',
      default: false,
    },
  ];
  return {
    title: client.title,
    memberTemplate: client.memberTemplate,
    icon: client.icon,
    ...(fixedCommand ? { detect: () => detectCommand(fixedCommand, host) } : {}),
    // ACP lists a client's models only in the answer to session/new, so this opens a throwaway session.
    ...(fixedCommand ? { command: commandText([client.command, ...client.args]) } : { requiresCommand: true }),
    ...(client.skillsDir ? { skillsDir: client.skillsDir } : {}),
    append: Boolean(client.append),
    ...(client.keys ? { protocols: client.keys.protocols } : {}),
    ...(client.account ? { account: client.account } : {}),
    ...(client.quota ? { quota: client.quota } : {}),
    ...(client.quotaAccountEnv ? { quotaAccountEnv: client.quotaAccountEnv } : {}),
    ...(client.quotaOptionsKey ? { quotaOptionsKey: client.quotaOptionsKey } : {}),
    ...(client.sessions
      ? {
          async sessions(cwd: string, options: Record<string, unknown>, env?: NodeJS.ProcessEnv): Promise<ClientSession[]> {
            // The client keeps the real path of the directory a session was used in, and matches it exactly.
            const dir = existsSync(cwd) ? realpathSync(cwd) : cwd;
            const peer = await connect(host.startChild, clientCommand(client, options.command, env), tmpdir(), { env, onNotification() {}, onRequest: (id) => peer.reject(id, 'not available') });
            try {
              if (!peer.can.sessionCapabilities?.list) throw new Error(`${client.title} 这个版本没有说它能列出会话`);
              const found: ClientSession[] = [];
              let cursor: string | undefined;
              do {
                const page: any = await peer.request('session/list', { cwd: dir, ...(cursor ? { cursor } : {}) }, 30_000);
                for (const s of page?.sessions ?? []) {
                  if (typeof s?.sessionId !== 'string') continue;
                  const extra = client.sessionMeta?.(s._meta ?? {});
                  if (extra === false) continue;
                  const at = Date.parse(s.updatedAt);
                  found.push({
                    id: s.sessionId,
                    ...(typeof s.title === 'string' && s.title ? { title: s.title } : {}),
                    ...(typeof s.cwd === 'string' ? { cwd: s.cwd } : {}),
                    ...(Number.isFinite(at) ? { updatedAt: at } : {}),
                    ...extra,
                  });
                }
                cursor = typeof page?.nextCursor === 'string' && page.nextCursor ? page.nextCursor : undefined;
              } while (cursor && found.length < 200);
              return found;
            } finally {
              await stopRpc(peer, true);
            }
          },
        }
      : {}),
    async options(_fresh, key, env): Promise<ConfigField[]> {
      if (!fixedCommand) {
        return genericOptionFields.map((field) => ({ ...field }));
      }
      if (!key || !client.keys) {
        const window = contextWindowOption(false);
        const [localOptions, windows] = await Promise.all([
          readOptions(env),
          client.modelWindows
            ? client.modelWindows(env).catch(() => {
                window.error = `无法读取 ${client.title} 的模型窗口目录`;
                return undefined;
              })
            : undefined,
        ]);
        const result = fields(localOptions, windows);
        result.splice(result.findIndex((option) => option.key === 'model' || option.kind === 'string') + 1, 0, window);
        return result;
      }
      const [[model, window], options] = await Promise.all([
        keyedOptions(key, contextWindowOption(client.keys.contextWindow === true), client.keys.value),
        readOptions().catch((error) => ({ error: `读取客户端选项失败：${host.errorText(error)}` })),
      ]);
      if (!Array.isArray(options)) {
        model.error = model.error ? `${model.error}\n${options.error}` : options.error;
        return [model, window];
      }
      return [model, window, ...fields(options.filter((option) => !isModelOption(option)))];
    },
    applies: { tools: 'restart', prompt: 'restart', model: 'restart', options: 'restart' },
    open: (ctx) => open(host, client, ctx),
  };
}

const ACP_CAUTION = '关掉后，用它的成员正在跑的回合会跑完再结束实例，空闲实例立即结束；这些成员也收不到新消息了。';

/**
 * One ACP client as its own plugin: the protocol code is shared, what differs per client (how it is started,
 * what it does with input while it works) is stated where the client is declared, from what was measured.
 */
export function acpClientPlugin(host: AcpHost, client: AcpClient, about: string): Plugin {
  const adapter = acpAdapter(host, client);
  return {
    name: `adapter-${client.id}`,
    title: client.title,
    about,
    group: '客户端',
    ...(client.icon ? { icon: client.icon } : {}),
    caution: ACP_CAUTION,
    start(ctx) {
      ctx.implement('adapter', { name: client.id, adapter });
    },
  };
}
