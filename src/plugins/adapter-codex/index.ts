import { realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  commandLine, detectCommand, catalogOutput, configuredContextWindow, contextWindowOption, keyedModel,
  keyedOptions, modelWindowFill, windowTokens, RpcFailure, startRpc, stopRpc, type RpcPeer, classifiedError,
  upstreamCode, upstreamRateLimited, upstreamRetryAt, upstreamStatus,
} from '@hostlet/adapter-kit';
import { errorText, firstLine, onPath, SessionGoneError, startChild, TurnFailureError } from 'hostlet/sdk';
import type {
  Adapter, ApiKey, AskOption, ClientSession, Instance, InstanceContext, McpServer, ConfigField, Plugin, QuotaContext,
  QuotaWindow, TurnFailure, TurnInput, Usage,
} from 'hostlet/sdk';
import { ResponsesModels, responsesTracing } from './responses-model.ts';

/** Clears inherited Codex/OpenAI auth variables for spawned child processes without touching host or system config. */
const CODEX_CLEAN_AUTH_ENV: NodeJS.ProcessEnv = {
  OPENAI_API_KEY: undefined,
  CODEX_API_KEY: undefined,
};
const CODEX_FILE_STORE_ARGS = ['-c', 'cli_auth_credentials_store="file"'] as const;
// Codex rebuilds a fresh TLS client per analytics event, causing connection storms across managed app-server instances.
const CODEX_DISABLE_ANALYTICS_ARGS = ['-c', 'analytics.enabled=false'] as const;
// The owner's Codex config can load desktop-control servers from the ChatGPT app (Computer Use, the CUA/node REPL)
// and a turn-ended hook that wakes them. They drive the owner's own browser and apps without Hostlet's approval cards,
// so managed instances turn them off and leave members the host's headless browser and approved computer-use tools.
const CODEX_DESKTOP_SERVERS = ['computer-use', 'cua_repl', 'node_repl', 'codex_app'] as const;
const CODEX_DESKTOP_FEATURES = ['computer_use', 'browser_use', 'browser_use_external', 'in_app_browser'] as const;
const CODEX_NO_DESKTOP_ARGS = [...CODEX_DESKTOP_FEATURES.flatMap((name) => ['-c', `features.${name}=false`]), '-c', 'notify=[]'] as const;

/**
 * Thread settings that keep the desktop-control servers from starting. Plugin toggles are ignored by app-server 0.172,
 * so the servers are turned off by name, against the configuration this app-server actually loaded: a server it
 * already has keeps its own transport; one only a plugin adds needs a placeholder transport to parse, and is never run.
 * Without a readable configuration every server gets the placeholder, which only an HTTP server of the same name rejects.
 */
async function desktopOff(peer: RpcPeer, cwd: string): Promise<Record<string, unknown>> {
  const loaded = await peer.request<{ config?: { mcp_servers?: Record<string, unknown> | null } }>('config/read', { cwd }, 30_000)
    .then(({ config }) => config?.mcp_servers ?? {}, () => ({}));
  return Object.fromEntries(CODEX_DESKTOP_SERVERS.flatMap((name) => [
    ...(Object.hasOwn(loaded, name) ? [] : [[`mcp_servers.${name}.command`, 'false']]),
    [`mcp_servers.${name}.enabled`, false],
  ]));
}

/**
 * Codex through `codex app-server`: one long-lived process per instance, one Codex thread per session.
 * Adding input to a running turn is `turn/steer`; stopping one is `turn/interrupt`.
 */
const CLIENT = { name: 'hostlet', title: 'hostlet', version: '0.1.0' };
const APPROVAL_METHODS = ['item/commandExecution/requestApproval', 'item/fileChange/requestApproval', 'execCommandApproval', 'applyPatchApproval'];
const APPROVAL_OPTIONS: AskOption[] = [
  { id: 'accept', label: '允许这一次', kind: 'allow_once' },
  { id: 'acceptForSession', label: '本次会话都允许', kind: 'allow_always' },
  { id: 'decline', label: '拒绝', kind: 'reject_once' },
];
const turnItems = ({ text, attachments }: TurnInput) => [
  { type: 'text', text, text_elements: [] },
  ...(attachments ?? []).filter(({ kind }) => kind === 'image').map(({ path }) => ({ type: 'localImage', path })),
];

const COMMAND = 'codex app-server';
const RESUME_INSTRUCTIONS_METHOD = 'thread/inject_items';
const STANDARD_TIER = 'default';
// Responses diagnostics may be delivered after the completion on the independent protocol pipe.
const MODEL_EVIDENCE_GRACE_MS = 200;
const FOLLOW_DEFAULT = { value: '', label: '跟随默认' };
const SESSION_LIMIT = 200;
type Command = ReturnType<typeof commandLine>;

// OpenAI's workspace route discovery can fail or time out while the upstream is briefly unreachable:
// the turn dies after ~150s with no work done and succeeds when retried, but Codex reports it as the
// generic `other` envelope, so the prose is the only thing that tells it apart from a hard failure.
const ROUTING_DISCOVERY_FAILURE = /workspace routing discovery (?:failed|timed out)/i;

export function codexFailure(info: unknown, message?: unknown): TurnFailure | undefined {
  switch (info) {
    case 'usageLimitExceeded': case 'apiKeySpendLimitExceeded': case 'projectSpendLimitExceeded':
    case 'organizationSpendLimitExceeded': case 'unauthorized':
      return 'account';
    case 'serverOverloaded': case 'internalServerError': case 'modelNotFound': case 'flexUnavailable':
      return 'provider';
  }
  if (!info || typeof info !== 'object') {
    return typeof message === 'string' && ROUTING_DISCOVERY_FAILURE.test(message) ? 'network' : undefined;
  }
  const variants = info as Record<string, { httpStatusCode?: unknown }>;
  for (const name of ['httpConnectionFailed', 'responseStreamConnectionFailed', 'responseStreamDisconnected']) {
    const detail = variants[name];
    if (detail && typeof detail === 'object') {
      return upstreamStatus(detail.httpStatusCode) ?? (detail.httpStatusCode == null ? 'network' : undefined);
    }
  }
  return upstreamStatus(variants.responseTooManyFailedAttempts?.httpStatusCode)
    ?? (typeof message === 'string' && ROUTING_DISCOVERY_FAILURE.test(message) ? 'network' : undefined);
}

export function rpcFailure(error: unknown): TurnFailure | undefined {
  if (error instanceof RpcFailure) {
    return codexFailure(error.data?.codexErrorInfo, error.data?.message ?? error.message)
      ?? upstreamCode(error.data?.code) ?? upstreamStatus(error.data?.httpStatusCode);
  }
}

function codexRateLimited(error: any): boolean {
  return error?.codexErrorInfo === 'usageLimitExceeded' || upstreamRateLimited(error) || upstreamRateLimited(error?.additionalDetails);
}

function codexStructuredRetryAt(error: any, now = Date.now()): number | undefined {
  if (!codexRateLimited(error)) return;
  return upstreamRetryAt(error, now) ?? upstreamRetryAt(error?.additionalDetails, now);
}

async function connect(
  cwd: string,
  options: Pick<Parameters<typeof startRpc>[2], 'onNotification' | 'onRequest' | 'member' | 'onStderrLine'>,
  mcpServers: McpServer[] = [],
  key?: ApiKey,
  contextWindow?: number,
  [command, ...before]: Command = commandLine(undefined, COMMAND),
  env?: NodeJS.ProcessEnv,
  memberEnv?: NodeJS.ProcessEnv,
): Promise<RpcPeer> {
  // Codex takes MCP servers as configuration; each instance has its own process, so per-instance overrides fit.
  // The host's own tools are approved as a group: a member told not to ask could otherwise never call them.
  const table = (pairs: Record<string, string> = {}) => `{${Object.entries(pairs).map(([k, v]) => `${JSON.stringify(k)}=${JSON.stringify(v)}`).join(',')}}`;
  const overrides = mcpServers.flatMap((server) => [
    ...(server.url
      ? ['-c', `mcp_servers.${server.name}.url=${JSON.stringify(server.url)}`, ...(Object.keys(server.headers ?? {}).length ? ['-c', `mcp_servers.${server.name}.http_headers=${table(server.headers)}`] : [])]
      : ['-c', `mcp_servers.${server.name}.command=${JSON.stringify(server.command ?? '')}`, '-c', `mcp_servers.${server.name}.args=${JSON.stringify(server.args ?? [])}`, '-c', `mcp_servers.${server.name}.env=${table(server.env)}`]),
    '-c', `mcp_servers.${server.name}.default_tools_approval_mode="approve"`,
  ]);
  // With an API key Codex is pointed at a model provider of its own: the address, and the variable the key is read from.
  const provider = key ? ['-c', 'model_provider="hostlet"', '-c', 'model_providers.hostlet.name="hostlet"', '-c', `model_providers.hostlet.base_url=${JSON.stringify((key.endpoint ?? 'https://api.openai.com/v1').replace(/\/+$/, ''))}`, '-c', 'model_providers.hostlet.wire_api="responses"', '-c', 'model_providers.hostlet.env_key="OPENAI_API_KEY"', '-c', 'model_providers.hostlet.requires_openai_auth=false'] : [];
  const store = env && !key ? [...CODEX_FILE_STORE_ARGS] : [];
  const window = contextWindow === undefined ? [] : ['-c', `model_context_window=${contextWindow}`];
  const authEnv = key ? { ...CODEX_CLEAN_AUTH_ENV, OPENAI_API_KEY: key.apiKey } : env;
  const baseEnv = { ...memberEnv, ...authEnv };
  const childEnv = options.onStderrLine ? { ...baseEnv, RUST_LOG: responsesTracing(baseEnv) } : baseEnv;
  const peer = startRpc(command, [...before, ...CODEX_DISABLE_ANALYTICS_ARGS, ...CODEX_NO_DESKTOP_ARGS, ...overrides, ...provider, ...store, ...window], { cwd, tagged: false, startChild, env: childEnv, ...options });
  try {
    await peer.request('initialize', { clientInfo: CLIENT, capabilities: { experimentalApi: true, requestAttestation: false } }, 30_000);
  } catch (error) {
    await stopRpc(peer, true);
    throw error;
  }
  peer.notify('initialized');
  return peer;
}

/** A short-lived server for queries that need no loaded thread. */
async function query<T>(read: (peer: RpcPeer) => Promise<T>, { command, key, env, memberEnv }: { command?: Command; key?: ApiKey; env?: NodeJS.ProcessEnv; memberEnv?: NodeJS.ProcessEnv }): Promise<T> {
  const peer = await connect(tmpdir(), { onNotification() {}, onRequest: (id) => peer.reject(id, 'not available') }, [], key, undefined, command, env, memberEnv);
  try {
    return await read(peer);
  } finally {
    await stopRpc(peer, true);
  }
}

interface AgentMessage {
  type?: 'text' | 'thinking';
  pending: string;
  emitted: number;
}

interface CodexTurn {
  id: string;
  codexId?: string;
  starting?: PromiseWithResolvers<void>;
  startedAt: number;
  afterEnd?: [method: string, params: any, receivedAt: number][];
  reroutedModel?: string;
  reroutes?: Map<string, string>;
  replyItems: Set<string>;
  messages: Map<string, AgentMessage>;
  reportedWindow?: number;
  /** Tokens of every model request in this turn, summed from the thread's cumulative counts. */
  spent?: TokenCounts;
}

const TOKEN_FIELDS = ['inputTokens', 'outputTokens', 'cachedInputTokens'] as const;
type TokenCounts = Record<(typeof TOKEN_FIELDS)[number], number>;

/** The counts of a `TokenUsageBreakdown`, or nothing when one is missing or not a count. */
function tokenCounts(breakdown: any): TokenCounts | undefined {
  const counts = Object.fromEntries(TOKEN_FIELDS.map((field) => [field, breakdown?.[field]]));
  return TOKEN_FIELDS.every((field) => Number.isSafeInteger(counts[field]) && counts[field] >= 0) ? counts as TokenCounts : undefined;
}

function messageType(phase: unknown): AgentMessage['type'] {
  if (phase === 'commentary') return 'thinking';
  if (phase === 'partial_answer' || phase === 'final_answer') return 'text';
}

function agentMessage(turn: CodexTurn, id: string): AgentMessage {
  let message = turn.messages.get(id);
  if (!message) turn.messages.set(id, message = { pending: '', emitted: 0 });
  return message;
}

function open(ctx: InstanceContext): Instance {
  let peer: RpcPeer | undefined;
  let threadId = '';
  // The thread's cumulative counts at its last report. Unknown on a resumed thread until it first reports.
  let threadTotal: TokenCounts | undefined;
  let configuredModel: string | undefined;
  let alias: Promise<string | undefined> | undefined;
  const observed = new ResponsesModels();
  let windowOverride: number | undefined;
  let turnSettings: { effort?: string; serviceTier?: string } = {};
  let stopping = false;
  let turn: CodexTurn | undefined;
  let exhaustedResetAt: number | undefined;
  let checkModelEvidence: (() => void) | undefined;
  const asks = new Map<string, number | string>();

  const emitMessage = (current: CodexTurn, id: string, message: AgentMessage, delta: string) => {
    if (!delta) return;
    message.emitted += delta.length;
    if (message.type === 'thinking') ctx.emit({ type: 'thinking', turn: current.id, delta });
    else ctx.emit({ type: 'text', turn: current.id, delta, message: id });
  };
  const flushMessages = (current: CodexTurn) => {
    for (const [id, message] of current.messages) emitMessage(current, id, message, message.pending);
  };

  const reportModel = (current: CodexTurn, model: string, expected?: string) =>
    ctx.emit({ type: 'model', turn: current.id, model, ...(expected ? { configuredModel: expected } : {}) });
  const modelOf = (current: CodexTurn) =>
    current.reroutedModel ?? observed.modelFor(threadId, current.startedAt, current.replyItems);

  const waitForModel = (current: CodexTurn) => {
    const item = [...current.replyItems].at(-1);
    const lastReply = item ? new Set([item]) : undefined;
    const ready = () => current.reroutedModel ?? (lastReply
      ? observed.modelFor(threadId, current.startedAt, lastReply, false)
      : modelOf(current));
    const known = ready();
    if (known || !current.codexId) return Promise.resolve(known);
    return new Promise<string | undefined>((resolve) => {
      const finish = (model: string | undefined) => {
        clearTimeout(deadline);
        checkModelEvidence = undefined;
        resolve(model);
      };
      // A thread-wide observation can describe a preceding tool step. Prefer the final reply if its trace is still arriving.
      const deadline = setTimeout(() => finish(modelOf(current)), MODEL_EVIDENCE_GRACE_MS);
      checkModelEvidence = () => {
        const reported = ready();
        if (reported) finish(reported);
      };
    });
  };

  const resolveAlias = (model: string) => {
    const requested = configuredModel;
    if (!requested || requested === model) return;
    if (requested.toLowerCase() === model.toLowerCase()) return model;
    // Resolve an alias against the client's own catalog, independently of what the reply reported.
    return alias ??= peer!.request<{ data: CodexModel[] }>('model/list', { includeHidden: true }, 1000)
      .then(({ data }) => data?.find(({ id }) => id === requested)?.model)
      .catch(() => undefined);
  };

  const codexRetryAt = (error: any, now = Date.now()): number | undefined => {
    const direct = codexStructuredRetryAt(error, now);
    if (direct !== undefined) return direct;
    if (error?.codexErrorInfo === 'usageLimitExceeded' && exhaustedResetAt && exhaustedResetAt > now) return exhaustedResetAt;
  };

  const end = async (outcome: 'completed' | 'failed' | 'canceled', error?: string, failure?: TurnFailure, retryAt?: number) => {
    const current = turn;
    if (!current || current.afterEnd) return;
    current.afterEnd = [];
    current.starting?.resolve();
    const model = await waitForModel(current);
    if (turn !== current) return;
    if (model) {
      const expected = await resolveAlias(model);
      if (turn !== current) return;
      reportModel(current, model, expected);
    }
    turn = undefined;
    if (outcome === 'completed') exhaustedResetAt = undefined;
    asks.clear();
    flushMessages(current);
    ctx.emit({ type: 'turn_end', turn: current.id, outcome, ...(error ? { error } : {}), ...(failure ? { failure } : {}),
      ...(retryAt !== undefined ? { retryAt } : {}) });
    for (const [method, params, receivedAt] of current.afterEnd) onNotification(method, params, receivedAt);
  };

  const toolOf = (item: any): { name: string; input?: string; output?: string; failed?: boolean; agent?: boolean } | undefined => {
    switch (item.type) {
      case 'commandExecution':
        return { name: 'shell', input: String(item.command ?? ''), output: item.aggregatedOutput ?? undefined, failed: item.status === 'failed' || (item.exitCode ?? 0) !== 0 };
      case 'fileChange':
        return { name: 'edit', input: (item.changes ?? []).map((c: any) => c.path).join('\n'), failed: item.status === 'failed' };
      case 'mcpToolCall':
        return { name: `${item.server}.${item.tool}`, input: JSON.stringify(item.arguments ?? {}), failed: item.status === 'failed' };
      case 'webSearch':
        return { name: 'web search', input: String(item.query ?? '') };
      case 'collabToolCall':
      case 'collabAgentToolCall':
        return { name: String(item.tool ?? 'agent'), agent: true, input: String(item.prompt ?? ''), failed: item.status === 'failed' };
      default:
        return undefined;
    }
  };

  const identifyTurn = (current: CodexTurn, codexId: string) => {
    if (current.codexId) return;
    current.codexId = codexId;
    current.reroutedModel = current.reroutes?.get(codexId);
    delete current.reroutes;
    current.starting?.resolve();
  };

  const onNotification = (method: string, params: any, receivedAt = Date.now()) => {
    if (method === 'account/rateLimits/updated') {
      const found: number[] = [];
      for (const window of [params?.rateLimits?.primary, params?.rateLimits?.secondary]) {
        if (typeof window?.usedPercent === 'number' && window.usedPercent >= 100
          && typeof window?.resetsAt === 'number' && Number.isFinite(window.resetsAt) && window.resetsAt > 0) {
          found.push(Math.trunc(window.resetsAt * 1000));
        }
      }
      exhaustedResetAt = found.length ? Math.max(...found) : undefined;
      return;
    }
    if (turn?.afterEnd && !(method === 'model/rerouted' && params.turnId === turn.codexId)) {
      turn.afterEnd.push([method, params, receivedAt]);
      return;
    }
    if (method === 'turn/started') {
      const codexId = params.turn?.id;
      if (!threadId || params.threadId !== threadId || typeof codexId !== 'string') return;
      if (turn) {
        if (!turn.codexId) identifyTurn(turn, codexId);
      } else {
        turn = { id: `codex:${codexId}`, codexId, startedAt: receivedAt, replyItems: new Set(), messages: new Map() };
        ctx.emit({ type: 'turn_start', turn: turn.id, origin: 'self' });
      }
      return;
    }
    if (method === 'model/rerouted') {
      const { turnId, toModel } = params;
      if (!turn || params.threadId !== threadId || typeof turnId !== 'string' || typeof toModel !== 'string' || !toModel.trim()) return;
      if (turnId === turn.codexId) {
        turn.reroutedModel = toModel.trim();
        checkModelEvidence?.();
      }
      // Notifications can be read before the turn/start response has been handled.
      else if (!turn.codexId) (turn.reroutes ??= new Map()).set(turnId, toModel.trim());
      return;
    }
    if (method === 'thread/tokenUsage/updated') {
      // Another thread (a sub-agent's) is billed on its own.
      if (!threadId || params.threadId !== threadId) return;
      const last = params.tokenUsage?.last ?? {};
      const reportedWindow = windowTokens(params.tokenUsage?.modelContextWindow);
      if (turn && reportedWindow !== undefined) turn.reportedWindow = reportedWindow;
      // `last` is only the latest model request; a turn makes many. The growth of the thread's total since its
      // previous report is what this report adds, so a repeated snapshot adds nothing. Without a previous total
      // (a resumed thread's first report) or after the total went down, the latest request is all that is known.
      const total = tokenCounts(params.tokenUsage?.total);
      const latest = tokenCounts(last);
      let added: TokenCounts | undefined;
      if (total) {
        const grew = threadTotal && TOKEN_FIELDS.every((field) => total[field] >= threadTotal![field]);
        added = grew ? Object.fromEntries(TOKEN_FIELDS.map((field) => [field, total[field] - threadTotal![field]])) as TokenCounts : latest;
        threadTotal = total;
      }
      const context: Usage = { contextSize: reportedWindow ?? turn?.reportedWindow ?? windowOverride, contextUsed: last.totalTokens };
      if (!turn) {
        ctx.emit({ type: 'usage', usage: context });
        return;
      }
      // A report for another turn of this thread moves the thread's total but is not this turn's spending. That
      // includes the report a resumed thread replays for its previous turn, which can arrive after the host has
      // sent a turn but before Codex named it; a request's own report always comes after the turn is named.
      if (!turn.codexId || params.turnId !== turn.codexId) {
        ctx.emit({ type: 'usage', turn: turn.id, usage: context });
        return;
      }
      if (added) turn.spent = Object.fromEntries(TOKEN_FIELDS.map((field) => [field, (turn!.spent?.[field] ?? 0) + added![field]])) as TokenCounts;
      const usage: Usage = {
        ...(turn.spent ? { inputTokens: turn.spent.inputTokens, outputTokens: turn.spent.outputTokens, cachedReadTokens: turn.spent.cachedInputTokens } : {}),
        totalTokens: params.tokenUsage?.total?.totalTokens, ...context,
      };
      ctx.emit({ type: 'usage', turn: turn.id, usage, ...(turn.spent ? { turnOutputTokens: turn.spent.outputTokens } : {}) });
      return;
    }
    if (!turn) return;
    const current = turn;
    const item = params.item;
    switch (method) {
      case 'item/agentMessage/delta': {
        const message = agentMessage(current, params.itemId);
        // Older clients may omit phase; newer clients can first report it in the completed snapshot.
        if (message.type) emitMessage(current, params.itemId, message, params.delta);
        else message.pending += params.delta;
        return;
      }
      case 'item/reasoning/summaryTextDelta':
      case 'item/reasoning/textDelta':
        ctx.emit({ type: 'thinking', turn: current.id, delta: params.delta });
        return;
      case 'item/started': {
        if (item.type === 'agentMessage') {
          const message = agentMessage(current, item.id);
          message.type = messageType(item.phase);
          if (message.type) {
            emitMessage(current, item.id, message, message.pending);
            message.pending = '';
          }
          return;
        }
        const tool = toolOf(item);
        if (tool) ctx.emit({ type: 'tool', turn: current.id, id: item.id, phase: 'start', name: tool.name, ...(tool.input ? { input: tool.input } : {}), ...(tool.agent ? { agent: true } : {}) });
        return;
      }
      case 'item/completed': {
        if (item.type === 'agentMessage') {
          const message = agentMessage(current, item.id);
          message.type ??= messageType(item.phase);
          if (message.type !== 'thinking' && params.threadId === threadId && params.turnId === current.codexId
            && typeof item.id === 'string') current.replyItems.add(item.id);
          const snapshot = item.text || message.pending;
          if (item.text === '' && !snapshot && !message.emitted && message.type !== 'thinking') {
            ctx.emit({ type: 'text', turn: current.id, delta: '', message: item.id });
          } else {
            emitMessage(current, item.id, message, snapshot.slice(message.emitted));
          }
          current.messages.delete(item.id);
          return;
        }
        const tool = toolOf(item);
        if (tool) ctx.emit({ type: 'tool', turn: current.id, id: item.id, phase: 'end', ...(tool.output ? { output: tool.output.slice(-4000) } : {}), ...(tool.failed ? { failed: true } : {}) });
        return;
      }
      case 'turn/completed': {
        const status = params.turn?.status;
        if ((params.threadId && params.threadId !== threadId)
          || (current.codexId && params.turn?.id && params.turn.id !== current.codexId)) return;
        const error = params.turn?.error;
        void end(status === 'completed' ? 'completed' : status === 'interrupted' ? 'canceled' : 'failed',
          error?.message, status === 'failed' ? codexFailure(error?.codexErrorInfo, error?.message) : undefined,
          status === 'failed' ? codexRetryAt(error) : undefined);
        return;
      }
      default:
        return;
    }
  };

  const onRequest = (id: number | string, method: string, params: any) => {
    if (!turn || !APPROVAL_METHODS.includes(method)) return peer?.reject(id, 'hostlet does not handle this request');
    const askId = String(id);
    asks.set(askId, id);
    const shell = method === 'item/commandExecution/requestApproval' || method === 'execCommandApproval';
    const changes = method === 'applyPatchApproval' ? params.fileChanges : undefined;
    const target = shell ? params.cwd : changes ? Object.keys(changes).join('、') : params.grantRoot;
    const fields = [
      ...(target ? [{ label: shell ? '工作目录' : '目标', value: target }] : []),
      ...(params.reason ? [{ label: '理由', value: params.reason }] : []),
    ];
    const command = Array.isArray(params.command) ? params.command.map((arg: string) => JSON.stringify(arg)).join(' ') : params.command;
    const code = command ? { label: '命令', text: command }
      : changes ? { label: '修改内容', text: JSON.stringify(changes, null, 2) } : undefined;
    ctx.emit({
      type: 'ask', turn: turn.id, askId, title: shell ? '执行命令' : '修改文件', options: APPROVAL_OPTIONS,
      details: { fields, ...(code ? { code } : {}) },
    });
  };

  return {
    get pid() {
      return peer?.child.pid;
    },
    async start(input) {
      const { options } = input;
      const model = input.key ? keyedModel(options, ctx.member.name) : typeof options.model === 'string' ? options.model.trim() : undefined;
      windowOverride = configuredContextWindow(options);
      const { effort, serviceTier } = options;
      turnSettings = {
        ...(typeof effort === 'string' && effort ? { effort } : {}),
        ...(typeof serviceTier === 'string' && serviceTier ? { serviceTier } : {}),
      };
      const classify = (error: unknown): never => {
        throw classifiedError(error, rpcFailure(error), TurnFailureError, error instanceof RpcFailure ? codexStructuredRetryAt(error.data) : undefined);
      };
      const started = await connect(input.cwd, {
        onNotification, onRequest, member: ctx.member,
        onStderrLine(line) {
          const consumed = observed.read(line);
          if (consumed) checkModelEvidence?.();
          return consumed;
        },
      }, input.mcpServers, input.key, windowOverride, commandLine(options.command, COMMAND), input.env, input.memberEnv).catch(classify);
      peer = started;
      void started.child.exited.then(({ code, stderr }) => {
        if (stopping) return;
        if (turn) {
          const current = turn;
          turn = undefined;
          current.starting?.resolve();
          const model = modelOf(current);
          if (model) reportModel(current, model);
          flushMessages(current);
        }
        ctx.emit({ type: 'exit', reason: `codex app-server 退出（code ${code}）${stderr ? ` ${stderr.trim().split('\n').at(-1)}` : ''}` });
      });
      const params = {
        cwd: input.cwd,
        approvalPolicy: options.approvalPolicy ?? 'never',
        sandbox: options.sandbox ?? 'workspace-write',
        ...(model ? { model } : {}),
        config: { ...await desktopOff(started, input.cwd), ...(turnSettings.effort ? { model_reasoning_effort: turnSettings.effort } : {}) },
        ...(turnSettings.serviceTier ? { serviceTier: turnSettings.serviceTier } : {}),
        ...(input.systemPrompt ? { developerInstructions: input.systemPrompt } : {}),
      };
      const result = await (input.sessionId
        ? started.request('thread/resume', { threadId: input.sessionId, ...params }, 60_000).catch((error) => {
            if (error instanceof RpcFailure && !rpcFailure(error)
              && /\b(?:thread|session|rollout)\b.*\bnot found\b|\bno rollout found\b/i.test(error.message)) {
              throw new SessionGoneError(error.message, { cause: error });
            }
            throw error;
          })
        : started.request('thread/start', params, 60_000)).catch(classify);
      threadId = result.thread.id;
      threadTotal = input.sessionId ? undefined : { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 };
      if (input.sessionId && (input.opening || input.changed?.includes('prompt'))) {
        // A resumed Codex thread replays its original developer message. Install the current
        // Hostlet instructions in model-visible history before the next turn can start.
        const instructions = input.systemPrompt
          ? `以下是 Hostlet 当前的完整说明，取代此前由 Hostlet 提供的说明。\n\n${input.systemPrompt}`
          : 'Hostlet 已撤回此前提供的说明，当前没有新的 Hostlet 说明。';
        await started.request(RESUME_INSTRUCTIONS_METHOD, {
          threadId, items: [{ type: 'message', role: 'developer', content: [{ type: 'input_text', text: instructions }] }],
        }, 60_000).catch(classify);
      }
      configuredModel = params.model;
      return threadId;
    },
    send(input) {
      observed.beginDispatch();
      const current: CodexTurn = {
        id: input.turnId, starting: Promise.withResolvers<void>(), startedAt: Date.now(), replyItems: new Set(), messages: new Map(),
      };
      turn = current;
      peer!.request('turn/start', {
        threadId, input: turnItems(input), ...turnSettings,
      }, 60_000).then(
        (result) => {
          if (turn !== current) return;
          const codexId = result?.turn?.id;
          if (typeof codexId === 'string' && codexId) identifyTurn(current, codexId);
          else if (!current.codexId) void end('failed', 'Codex 没有返回回合编号');
        },
        (error) => {
          if (turn === current) void end('failed', errorText(error), rpcFailure(error));
        },
      );
    },
    async append(input) {
      const current = turn;
      if (current?.id !== input.turnId) throw new Error('Codex 回合已切换，不能追加');
      // The host can dispatch an append before the client reports its turn ID.
      if (!current.codexId) await current.starting?.promise;
      const expectedTurnId = current.codexId;
      if (!expectedTurnId || turn !== current || current.afterEnd || stopping) throw new Error('Codex 回合当前不能追加');
      await peer!.request('turn/steer', { threadId, expectedTurnId, input: turnItems(input) }, 15_000);
    },
    async interrupt() {
      if (!turn) return;
      for (const id of asks.values()) peer!.respond(id, { decision: 'cancel' });
      asks.clear();
      if (turn.codexId) await peer!.request('turn/interrupt', { threadId, turnId: turn.codexId }, 15_000);
      else end('canceled');
    },
    answer(askId, optionId) {
      const id = asks.get(askId);
      if (id === undefined) return;
      asks.delete(askId);
      peer!.respond(id, { decision: optionId });
    },
    async stop({ force }) {
      stopping = true;
      if (peer) await stopRpc(peer, force);
      end('canceled', '实例被停止');
    },
  };
}

interface CodexModel {
  id: string;
  model: string;
  displayName: string;
  hidden: boolean;
  isDefault: boolean;
  supportedReasoningEfforts: { reasoningEffort: string }[];
  serviceTiers?: { id: string; name: string }[];
  defaultServiceTier?: string | null;
}

interface ModelCatalog {
  models: CodexModel[];
  /** null means there is no override. undefined means the configuration is unknown. */
  configuredModel?: string | null;
  configuredWindow?: number;
  windows?: Map<string, number | undefined>;
  windowError?: string;
}

async function modelCatalog(_fresh?: boolean, key?: ApiKey, env?: NodeJS.ProcessEnv): Promise<ModelCatalog> {
  const catalogPromise = query(async (peer) => {
    const models: CodexModel[] = [];
    let cursor: string | null | undefined;
    do {
      const page = await peer.request<{ data: CodexModel[]; nextCursor?: string | null }>('model/list', { includeHidden: true, cursor }, 30_000);
      models.push(...page.data);
      cursor = page.nextCursor;
    } while (cursor);
    const config = key ? undefined : await peer.request<{ config: { model: string | null; model_context_window?: number | null } }>('config/read', {}, 30_000)
      .then((result) => result.config)
      .catch(() => undefined);
    return { models, configuredModel: config?.model, configuredWindow: windowTokens(config?.model_context_window) };
  }, { key, env });
  const windowsPromise = key ? Promise.resolve(undefined) : catalogOutput('codex', [...(env ? CODEX_FILE_STORE_ARGS : []), 'debug', 'models'], env)
    .then((stdout) => {
      const raw = JSON.parse(stdout) as { models: { slug: string; context_window?: number }[] };
      return { windows: new Map(raw.models.map(({ slug, context_window }) => [slug, windowTokens(context_window)])) };
    })
    .catch(() => ({ windowError: 'Codex 暂时无法读取模型窗口目录' }));
  const [catalog, extra] = await Promise.all([catalogPromise, windowsPromise]);
  if (extra) Object.assign(catalog, extra);
  return catalog;
}

function modelControls(models: CodexModel[], catalogError: boolean) {
  const efforts = new Set(catalogError ? ['low', 'medium', 'high', 'xhigh'] : []);
  const tiers = new Map([[STANDARD_TIER, '标准']]);
  const allowed = new Map<string, { effort: string[]; serviceTier: string[] }>();
  for (const model of models) {
    const modelEfforts = model.supportedReasoningEfforts.map((option) => option.reasoningEffort);
    for (const effort of modelEfforts) efforts.add(effort);
    const modelTiers = new Set([STANDARD_TIER]);
    for (const tier of model.serviceTiers ?? []) {
      modelTiers.add(tier.id);
      if (tier.id !== STANDARD_TIER) tiers.set(tier.id, tier.name);
    }
    if (model.defaultServiceTier) {
      modelTiers.add(model.defaultServiceTier);
      if (!tiers.has(model.defaultServiceTier)) tiers.set(model.defaultServiceTier, model.defaultServiceTier);
    }
    allowed.set(model.id, { effort: ['', ...modelEfforts], serviceTier: ['', ...modelTiers] });
  }
  const fields: ConfigField[] = [
    { key: 'effort', label: '思考强度', kind: 'select' as const, default: '', options: [FOLLOW_DEFAULT, ...Array.from(efforts, (value) => ({ value, label: value }))] },
    { key: 'serviceTier', label: '速度', kind: 'select' as const, default: '', options: [FOLLOW_DEFAULT, ...Array.from(tiers, ([value, label]) => ({ value, label }))] },
  ];
  return { fields, allowed };
}

interface RateLimitWindow {
  windowDurationMins?: unknown;
  usedPercent?: unknown;
  resetsAt?: unknown;
}

async function readQuota(command: Command, env?: NodeJS.ProcessEnv, memberEnv?: NodeJS.ProcessEnv): Promise<QuotaWindow[]> {
  const result = await query(
    (peer) => peer.request<{ rateLimits?: { primary?: RateLimitWindow; secondary?: RateLimitWindow } }>('account/rateLimits/read', {}, 30_000),
    { command, env, memberEnv },
  ).catch((error) => {
    // Raw app-server errors can include details of the client's own login.
    throw new Error('Codex 暂时无法读取账号额度', { cause: error });
  });
  return (['primary', 'secondary'] as const).flatMap((name) => {
    const window = result?.rateLimits?.[name];
    if (!window) return [];
    const { windowDurationMins: minutes, usedPercent } = window;
    const resetsAt = typeof window.resetsAt === 'number' ? window.resetsAt * 1000 : 0;
    const duration = typeof minutes === 'number' && minutes > 0 && Number.isFinite(minutes) ? minutes : undefined;
    const label = duration !== undefined
      ? (duration >= 1440 ? `${Math.round(duration / 1440)} 天窗口` : `${Math.round(duration / 60)} 小时窗口`)
      : name;
    return [{
      duration,
      window: {
        label,
        ...(typeof usedPercent === 'number' && usedPercent >= 0 && usedPercent <= 100 ? { usedPercent } : {}),
        ...(Number.isFinite(resetsAt) && resetsAt > 0 ? { resetsAt } : {}),
      },
    }];
  }).sort((a, b) => (b.duration ?? -1) - (a.duration ?? -1)).map(({ window }) => window);
}

interface CodexThreadSummary {
  id: string;
  name: string | null;
  cwd: string;
  updatedAt: number;
}

export const codexAdapter: Adapter = {
  title: 'Codex',
  memberTemplate: { name: 'Dex', color: { primary: '#123C34' }, avatarPath: '/avatars/codex.svg', options: { handoffAt: 0.85 } },
  icon: '/clients/codex.svg',
  detect: () => detectCommand('codex', { firstLine, onPath }),
  command: COMMAND,
  quotaAccountEnv: ['CODEX_HOME', 'HOME', 'USERPROFILE', ...Object.keys(CODEX_CLEAN_AUTH_ENV)],
  skillsDir: '.codex/skills',
  append: true,
  // Codex speaks only the responses API to a provider of its own (it refuses `wire_api = "chat"`).
  protocols: ['openai-responses'],
  account: {
    env: (dir) => ({ ...CODEX_CLEAN_AUTH_ENV, CODEX_HOME: dir }),
    methods: [{
      id: 'login', name: '客户端登录（codex login）',
      credentialFile: (dir) => join(dir, 'auth.json'),
      login: ['codex', ...CODEX_FILE_STORE_ARGS, 'login'],
      logout: ['codex', ...CODEX_FILE_STORE_ARGS, 'logout'],
      loginBrowser: { endpoint: 'https://auth.openai.com/oauth/authorize', env: { BROWSER: 'none' } },
    }],
  },
  async sessions(cwd, options, env) {
    const real = realpathSync(cwd);
    const directory = cwd === real ? cwd : [cwd, real];
    return query(async (peer) => {
      const sessions: ClientSession[] = [];
      let cursor: string | null | undefined;
      do {
        const page = await peer.request<{ data: CodexThreadSummary[]; nextCursor: string | null }>('thread/list', {
          cwd: directory,
          // The default list omits threads opened with codex exec.
          sourceKinds: ['cli', 'vscode', 'exec', 'appServer'],
          sortKey: 'updated_at',
          limit: Math.min(50, SESSION_LIMIT - sessions.length),
          cursor,
        }, 30_000);
        for (const thread of page.data) {
          sessions.push({
            id: thread.id,
            ...(thread.name ? { title: thread.name } : {}),
            cwd: thread.cwd,
            updatedAt: thread.updatedAt * 1000,
          });
        }
        cursor = page.nextCursor;
      } while (cursor && sessions.length < SESSION_LIMIT);
      return sessions;
    }, { command: commandLine(options.command, COMMAND), env });
  },
  async options(fresh, key, env): Promise<ConfigField[]> {
    const [catalog, keyFields]: [ModelCatalog & { error?: string }, ConfigField[]] = await Promise.all([
      modelCatalog(fresh, key, env).catch(() => ({
        models: [], configuredModel: undefined, error: 'Codex 暂时无法读取模型列表',
      })),
      key ? keyedOptions(key, contextWindowOption(true)) : [],
    ]);
    const { models, configuredModel } = catalog;
    let defaultModel: CodexModel | undefined;
    if (configuredModel === null) defaultModel = models.find((model) => model.isDefault);
    else if (configuredModel) defaultModel = models.find((model) => model.id === configuredModel || model.model === configuredModel);
    const visible = models.filter((model) => !model.hidden);
    const catalogError = catalog.error !== undefined;
    const { fields, allowed } = modelControls(key ? models : models.filter((model) => !model.hidden || model === defaultModel), catalogError);
    const restrict = (choice: NonNullable<ConfigField['suggestions']>[number], modelId = choice.value) => {
      const allowedValues = allowed.get(modelId);
      return allowedValues ? { ...choice, allowedValues } : choice;
    };
    const defaultName = defaultModel?.displayName ?? configuredModel;
    const modelWindow = (id?: string) => id ? catalog.windows?.get(id) : undefined;
    const localWindow = contextWindowOption(true, catalog.configuredWindow);
    if (catalog.windowError) localWindow.error = catalog.windowError;
    const localModel = {
      key: 'model', label: '模型', kind: 'string' as const, default: '',
      suggestions: [
        restrict({
          value: '', label: `跟随 Codex 的默认${defaultName ? `（${defaultName}）` : ''}`,
          fill: modelWindowFill(catalog.configuredWindow ?? modelWindow(defaultModel?.model ?? configuredModel ?? undefined)),
        }, defaultModel?.id),
        ...visible.map(({ id, model, displayName }) => restrict({
          value: id, label: displayName, fill: modelWindowFill(modelWindow(model) ?? modelWindow(id)),
        })),
      ],
      ...(catalogError ? { error: catalog.error } : {}),
    };
    // The key's endpoint supplies IDs and windows. Codex can restrict settings for the IDs it knows.
    const modelFields = key ? keyFields.map((field) => field.key === 'model'
      ? { ...field, kind: 'string' as const, suggestions: field.suggestions?.map((choice) => restrict(choice)) }
      : field) : [localModel, localWindow];
    return [
      ...modelFields, ...fields,
      { key: 'approvalPolicy', label: '什么时候问我', kind: 'select' as const, default: 'never', options: [{ value: 'never', label: '不问（在沙箱里直接做）' }, { value: 'on-request', label: '它觉得需要时问' }, { value: 'untrusted', label: '不认识的命令都问' }] },
      { key: 'sandbox', label: '沙箱', kind: 'select' as const, default: 'workspace-write', options: [{ value: 'read-only', label: '只读' }, { value: 'workspace-write', label: '可写项目目录' }, { value: 'danger-full-access', label: '不限制' }] },
    ];
  },
  quotaOptionsKey: (options) => commandLine(options.command, COMMAND),
  async quota(ctx?: QuotaContext) {
    if (ctx?.key) return [];
    return readQuota(commandLine(ctx?.options?.command, COMMAND), ctx?.env, ctx?.memberEnv);
  },
  applies: { tools: 'restart', prompt: 'restart', model: 'restart', options: 'restart' },
  open,
};

export const codexAdapterPlugin: Plugin = {
  name: 'adapter-codex',
  title: 'Codex',
  about: '通过 codex app-server 接 Codex：流式、追加、打断、模型列表、额度。',
  group: '客户端',
  icon: codexAdapter.icon,
  caution: '关掉后，用它的成员正在跑的回合会跑完再结束实例，空闲实例立即结束；这些成员也收不到新消息了。',
  needs: ['instances'],
  start(ctx) {
    ctx.effect(ctx.get('instances').registerAdapter('codex', codexAdapter));
    // An older adapter may have fingerprinted the current text without ever delivering it on resume.
    ctx.note('session.input', { title: 'Codex 续接时写入宿主说明的方式', when: '投递方式变化时，在原会话补发当前说明' });
    ctx.hook('session.input', ({ member }) => member.adapter === 'codex' ? { prompt: RESUME_INSTRUCTIONS_METHOD } : undefined);
  },
};

export default codexAdapterPlugin;
