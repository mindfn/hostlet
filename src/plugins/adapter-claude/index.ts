import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import {
  createClientSetup, commandLine, detectCommand, contextWindowOption, keyedModel, keyedOptions, modelWindowFill,
  homebrewUpgrade, npmLatestVersion, npmUpgrade, readTurnImages, shellCommand, windowTokens, type ClientSetup, type ClientSetupController,
} from '@hostlet/adapter-kit';
import { errorText, firstLine, HttpError, onPath, resolveCommand, runCommand, startChild } from 'hostlet/sdk';
import type {
  Adapter, Child, ConfigField, Ctx, ExternalPluginContext, Home, Instance, InstanceContext, InstanceEvent, McpServer, Plugin,
  StartInput, ToolKind, Usage,
} from 'hostlet/sdk';
import { claudeQuota } from './quota.ts';
import { CLAUDE_MODELS_UNAVAILABLE, claudeModelSuggestions, probeClaudeModels } from './models.ts';

/** Clears inherited Claude auth variables for spawned child processes without touching host or system config. */
const CLAUDE_CLEAN_AUTH_ENV: NodeJS.ProcessEnv = {
  ANTHROPIC_API_KEY: undefined,
  ANTHROPIC_AUTH_TOKEN: undefined,
  CLAUDE_CODE_OAUTH_TOKEN: undefined,
  CLAUDE_ACCOUNT: undefined,
};

/**
 * Each turn starts a `claude -p --output-format stream-json` process. Subsequent turns pass the saved
 * session id with `--resume`. Each process receives its input when it starts.
 */

function reportedModel(value: unknown): string | undefined {
  const model = typeof value === 'string' ? value.trim() : '';
  return model && model !== '<synthetic>' ? model : undefined;
}

/**
 * Resolves a configured Claude model alias or context-window modifier (such as `sonnet`, `fable`, `sonnet[1m]`,
 * `claude-fable-5-2[1m]`, or an undated snapshot ID) against the concrete model reported in `system/init`.
 */
export function resolveClaudeAlias(configured: string, reported: string | undefined): string | undefined {
  const raw = configured.trim();
  const actual = reportedModel(reported);
  if (!raw || !actual) return undefined;
  const base = raw.replace(/\[[^\]]+\]$/, '').toLowerCase();
  const actualLower = actual.toLowerCase();
  if (!base) return undefined;
  if (actualLower === base) return raw === actual ? undefined : actual;
  if (base === 'default' && actualLower.startsWith('claude-')) return actual;
  const legacyFamily = /^claude-\d+(?:-\d+)*-([a-z]+)(?:-|$)/.exec(actualLower)?.[1];
  if (/^[a-z]+$/.test(base) && (actualLower.startsWith(`claude-${base}-`) || legacyFamily === base)) {
    return actual;
  }
  if (actualLower.startsWith(`${base}-`) && /^\d{8}$/.test(actualLower.slice(base.length + 1))) {
    return actual;
  }
  return undefined;
}

type ClaudeText = 'text' | 'thinking';
interface ClaudeMessage {
  id?: string;
  streamed: Map<number, { type: ClaudeText; length: number; echoed?: true }>;
  tools: Map<number, { id: string; name: string; json: string }>;
}

interface ClaudeOutput {
  message?: ClaudeMessage;
  reportedModel?: string;
}

/** Turn one line of Claude's stream-json output into instance events. Kept apart from the process so it can be tested. */
export function readClaudeLine(line: any, turn: string, state: ClaudeOutput): InstanceEvent[] {
  const out: InstanceEvent[] = [];
  const reportModel = (model: string | undefined) => {
    if (line.parent_tool_use_id != null || !model || model === state.reportedModel) return;
    state.reportedModel = model;
    out.push({ type: 'model', turn, model });
  };
  const startMessage = (id?: string): ClaudeMessage => {
    const message = state.message = { id, streamed: new Map(), tools: new Map() };
    // A top-level message can finish without any content blocks.
    if (id !== undefined) out.push({ type: 'text', turn, delta: '', message: id });
    return message;
  };
  const write = (message: ClaudeMessage, type: ClaudeText, delta: string) => {
    if (!delta) return;
    if (type === 'text') {
      out.push({ type, turn, delta, ...(message.id === undefined ? {} : { message: message.id }) });
    } else {
      out.push({ type, turn, delta });
    }
  };
  const writeStream = (message: ClaudeMessage, index: number, type: ClaudeText, delta: string) => {
    const block = message.streamed.get(index) ?? { type, length: 0 };
    block.length += delta.length;
    message.streamed.set(index, block);
    write(message, type, delta);
  };
  if (line.type === 'system' && line.subtype === 'init') {
    if (typeof line.session_id === 'string') out.push({ type: 'session', id: line.session_id });
    reportModel(reportedModel(line.model));
  } else if (line.type === 'stream_event' && line.parent_tool_use_id == null) {
    const event = line.event ?? {};
    if (event.type === 'message_start') {
      reportModel(reportedModel(event.message?.model));
      startMessage(event.message?.id);
      return out;
    }
    const message = state.message ?? startMessage();
    if (event.type === 'content_block_start') {
      const block = event.content_block;
      if (block?.type === 'tool_use') {
        message.tools.set(event.index, { id: block.id, name: block.name, json: '' });
        out.push({ type: 'tool', turn, id: block.id, phase: 'start', name: block.name, ...toolKindOf(block.name), ...(message.id === undefined ? {} : { message: message.id }) });
      } else if (block?.type === 'text' || block?.type === 'thinking') {
        writeStream(message, event.index, block.type, block[block.type] ?? '');
      }
    } else if (event.type === 'content_block_delta') {
      const delta = event.delta ?? {};
      if (delta.type === 'text_delta' && delta.text) {
        writeStream(message, event.index, 'text', delta.text);
      } else if (delta.type === 'thinking_delta' && delta.thinking) {
        writeStream(message, event.index, 'thinking', delta.thinking);
      } else if (delta.type === 'input_json_delta') {
        const tool = message.tools.get(event.index);
        if (tool) tool.json += delta.partial_json ?? '';
      }
    } else if (event.type === 'content_block_stop') {
      const tool = message.tools.get(event.index);
      if (tool) {
        out.push({ type: 'tool', turn, id: tool.id, phase: 'start', name: tool.name, input: toolInput(tool.json), ...toolKindOf(tool.name),
          ...(message.id === undefined ? {} : { message: message.id }) });
      }
    }
  } else if (line.type === 'assistant') {
    reportModel(reportedModel(line.message?.model));
    const id = line.message?.id;
    const message = line.parent_tool_use_id != null ? undefined
      : state.message && state.message.id === id ? state.message : startMessage(id);
    const blocks = line.message?.content ?? [];
    for (const [i, block] of blocks.entries()) {
      // With partial messages, Claude can echo a single completed block alongside the stream.
      if ((block.type === 'text' || block.type === 'thinking') && message) {
        const streamed = blocks.length === 1
          ? [...message.streamed.values()].find((part) => part.type === block.type && !part.echoed)
          : message.streamed.get(i);
        const full = block[block.type] ?? '';
        write(message, block.type, full.slice(streamed?.length ?? 0));
        if (streamed) {
          streamed.echoed = true;
          streamed.length = Math.max(streamed.length, full.length);
        }
      } else if (block.type === 'tool_use') {
        const tool = message && [...message.tools.values()].find(({ id }) => id === block.id);
        if (tool) tool.json ||= JSON.stringify(block.input);
        else out.push({ type: 'tool', turn, id: block.id, phase: 'start', name: block.name, input: toolInput(JSON.stringify(block.input)), ...toolKindOf(block.name),
          ...(message?.id === undefined ? {} : { message: message.id }) });
      }
    }
  } else if (line.type === 'user') {
    for (const block of Array.isArray(line.message?.content) ? line.message.content : []) {
      if (block.type !== 'tool_result') continue;
      const content = typeof block.content === 'string' ? block.content : (block.content ?? []).map((c: any) => c.text ?? '').join('\n');
      out.push({ type: 'tool', turn, id: block.tool_use_id, phase: 'end', output: String(content).slice(-4000), ...(block.is_error ? { failed: true } : {}) });
    }
  } else if (line.type === 'result' && line.parent_tool_use_id == null) {
    if (!state.reportedModel) {
      const models = Object.keys(line.modelUsage ?? {}).map(reportedModel).filter(Boolean);
      if (models.length === 1) reportModel(models[0]);
    }
    const u = line.usage ?? {};
    const contextSize = state.reportedModel ? windowTokens(line.modelUsage?.[state.reportedModel]?.contextWindow) : undefined;
    const usage: Usage = {
      inputTokens: u.input_tokens == null ? undefined : u.input_tokens + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0),
      outputTokens: u.output_tokens, cachedReadTokens: u.cache_read_input_tokens, cachedWriteTokens: u.cache_creation_input_tokens,
      ...(contextSize === undefined ? {} : { contextSize }),
    };
    out.push({ type: 'usage', turn, usage });
    const failed = line.is_error === true || line.subtype !== 'success';
    const reason = line.result ?? (Array.isArray(line.errors) ? line.errors.join('\n') : line.subtype);
    out.push({ type: 'turn_end', turn, outcome: failed ? 'failed' : 'completed', ...(failed ? { error: String(reason) } : {}) });
  }
  return out;
}

/**
 * A `result` frame that carries no answer of its own. `--resume` replays a background-task notification left in the
 * session: the CLI flushes an empty success result for it, then reads this turn's prompt and keeps working, so that
 * frame is not the turn's end and the real answer follows as another `result`. A turn that only ran tools and then
 * stayed silent looks the same, so `open` only holds it while the turn has shown nothing yet.
 */
export function isPreludeResult(line: any): boolean {
  if (line?.type !== 'result' || line?.parent_tool_use_id != null) return false;
  if (line?.subtype !== 'success' || line?.is_error === true) return false;
  return !String(line?.result ?? '').trim();
}

/* What Claude Code's own tools do (ACP's ToolKind); other tools (MCP servers, Task) carry none. */
const CLAUDE_TOOL_KINDS: Record<string, ToolKind> = {
  Bash: 'execute', Edit: 'edit', MultiEdit: 'edit', Write: 'edit', NotebookEdit: 'edit',
  Read: 'read', Grep: 'search', Glob: 'search', WebSearch: 'search', WebFetch: 'fetch',
};
function toolKindOf(name: string | undefined): { kind?: ToolKind } {
  const kind = name ? CLAUDE_TOOL_KINDS[name] : undefined;
  return kind ? { kind } : {};
}

function toolInput(json: string): string {
  try {
    const parsed = JSON.parse(json || '{}');
    return typeof parsed.command === 'string' ? parsed.command : typeof parsed.file_path === 'string' ? parsed.file_path : JSON.stringify(parsed).slice(0, 2000);
  } catch {
    return json.slice(0, 2000);
  }
}

function configuredModel(options: Record<string, unknown>): string {
  return typeof options.model === 'string' ? options.model.trim() : '';
}

/**
 * Whether the Claude Code a member starts takes `--system-prompt-snapshot`. A version that has it records the system
 * prompt of a session started with `--append-system-prompt` on its first request and reuses it on resume; an
 * earlier one renders it on every request already and stops at the unknown option. The CLI's own `--help` answers,
 * run like its turns (same program, environment and identity) each time an instance starts, so another program on
 * the member's PATH or an upgrade in place is asked again. One that cannot answer is started as before.
 */
async function takesFreshPrompt([command, ...before]: string[], cwd: string, member: InstanceContext['member'], env: NodeJS.ProcessEnv, track: (child: Child) => Child): Promise<boolean> {
  let help = '';
  try {
    const child = track(startChild(command, [...before, '--help'], { cwd, env, member, onLine(line) { help += line + '\n'; } }));
    child.proc.stdin!.end();
    const timer = setTimeout(() => child.kill(true), 10_000);
    await child.exited.finally(() => clearTimeout(timer));
  } catch {
    return false;
  }
  return help.includes('--system-prompt-snapshot');
}

/** The environment a member's Claude Code runs in: its own variables, then the selected key or login. */
function claudeEnv({ key, env, memberEnv }: StartInput): NodeJS.ProcessEnv {
  // Claude Code takes an Anthropic key and, for another address, a base URL from its environment.
  const authEnv: NodeJS.ProcessEnv = key
    ? { ...CLAUDE_CLEAN_AUTH_ENV, ANTHROPIC_API_KEY: key.apiKey, ...(key.endpoint ? { ANTHROPIC_BASE_URL: key.endpoint } : {}) }
    : env ?? {};
  return { ...memberEnv, CLAUDE_CODE_STARTUP_FAILURE_RESULTS: '1', ...authEnv };
}

/** The levels `claude --effort` takes. */
const CLAUDE_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];

/** The tools a Hostlet member reaches for on most turns, by MCP server. */
const COMMON_TOOLS: Record<string, string[]> = {
  hostlet: ['post_to_topic', 'post_message', 'message_get', 'host_invoke', 'topic_read'],
  plans: ['plan_note', 'plan_list', 'plan_set', 'plan_start'],
};
/** Common tools the host does not list in a server's `eager`: their server being mounted is all a turn knows of them. */
const NOT_EAGER = new Set(['message_get']);

/**
 * A line for the opening naming the tools of the servers this turn mounts. Claude Code may defer MCP tool schemas
 * behind `ToolSearch`; a fresh or compacted session then calls one before its schema is loaded and the CLI answers
 * with `InputValidationError`. Saying which tools to load, and that they load in one call, keeps the first call of a
 * turn from failing. Servers that are not mounted are not named, so nothing is asked of a CLI that cannot answer.
 * A host server's `eager` lists the eager tools this topic can see, so a tool the topic has switched off (`host_invoke`
 * without the host API, say) is left out; a server that names none of them (`eager` omitted) offers only the others.
 * An external server, or one whose whole group is eager, is taken at its mount.
 */
export function toolSearchHint(mcpServers: McpServer[]): string {
  const offered = (server: McpServer, tool: string) =>
    NOT_EAGER.has(tool) || server.external || server.eager === true || (Array.isArray(server.eager) && server.eager.includes(tool));
  const names = Object.entries(COMMON_TOOLS).flatMap(([name, tools]) => {
    const server = mcpServers.find((one) => one.name === name);
    return server ? tools.filter((tool) => offered(server, tool)).map((tool) => `mcp__${name}__${tool}`) : [];
  });
  return names.length
    ? `常用工具（若尚未加载，调用前先用 ToolSearch 一次加载）：ToolSearch("select:${names.join(',')}")`
    : '';
}

/** The text actually handed to the CLI this turn: the host's opening and the tool line, either of which may be absent. */
function openingText(systemPrompt: string | undefined, mcpServers: McpServer[]): string {
  return [systemPrompt, toolSearchHint(mcpServers)].filter(Boolean).join('\n\n');
}

/**
 * What one `claude` process is started with. The topic's referenced directories are handed over with `--add-dir`,
 * since Claude Code otherwise only looks in its working directory. The host's own MCP servers are pre-approved, so
 * that a tool call is not a permission prompt nobody can answer; servers the owner added are left to the mode.
 * The owner can name more calls a member runs without being asked (`allowedCommands`, Claude Code's own permission
 * rules), such as a step a review gate has already authorized. Each is attached to its option (`--allowedTools=rule`),
 * never an argument of its own, so a rule is only ever read as a rule, whatever it looks like; and the member's own
 * `--settings`, if its command has one, stays in force.
 *
 * The host's opening is handed over on every turn, with a line naming the tools a session loads first. A CLI that
 * records the opening once (`freshPrompt`, see `takesFreshPrompt`) is told to render the one it is given; the
 * session's exchanges are still read back by `--resume`. Any other CLI is started as before.
 */
export function claudeArgs(input: { cwd: string; sessionId: string; options: Record<string, unknown>; systemPrompt?: string; mcpServers: McpServer[]; dirs?: string[]; freshPrompt?: boolean }): string[] {
  const { cwd, options, systemPrompt, mcpServers, dirs, sessionId, freshPrompt } = input;
  const model = configuredModel(options);
  const permissionMode = typeof options.permissionMode === 'string' && options.permissionMode ? options.permissionMode : 'auto';
  const effort = typeof options.effort === 'string' && CLAUDE_EFFORTS.includes(options.effort) ? options.effort : '';
  const servers = Object.fromEntries(mcpServers.map((s) => [s.name, s.url ? { type: 'http', url: s.url, headers: s.headers ?? {} } : { command: s.command, args: s.args ?? [], env: s.env ?? {} }]));
  const allowed = [...new Set(dirs ?? [])].filter((dir) => dir !== cwd && existsSync(dir));
  const mayUse = mcpServers.filter((s) => !s.external).map((s) => `mcp__${s.name}`);
  const ownerRules = (Array.isArray(options.allowedCommands) ? options.allowedCommands : [])
    .filter((rule): rule is string => typeof rule === 'string').map((rule) => rule.trim()).filter(Boolean);
  const opening = openingText(systemPrompt, mcpServers);
  return [
    '-p', '--output-format', 'stream-json', '--include-partial-messages', '--verbose',
    '--permission-mode', permissionMode,
    ...(effort ? ['--effort', effort] : []),
    ...(sessionId ? ['--resume', sessionId] : []),
    ...(model ? ['--model', model] : []),
    ...allowed.flatMap((dir) => ['--add-dir', dir]),
    ...(mayUse.length ? ['--allowedTools', ...mayUse] : []),
    ...(opening && freshPrompt ? ['--system-prompt-snapshot', 'off'] : []),
    ...(opening ? ['--append-system-prompt', opening] : []),
    ...ownerRules.map((rule) => `--allowedTools=${rule}`),
    ...(Object.keys(servers).length ? ['--mcp-config', JSON.stringify({ mcpServers: servers })] : []),
  ];
}

function open(ctx: InstanceContext): Instance {
  let setup: StartInput | undefined;
  let fresh = false;
  let sessionId = '';
  let child: Child | undefined;
  const children = new Set<Child>();
  const track = (started: Child) => {
    children.add(started);
    started.proc.once('close', () => children.delete(started));
    return started;
  };
  let turn: string | undefined;
  let stopped = false;

  const end = (outcome: 'completed' | 'failed' | 'canceled', error?: string) => {
    if (!turn) return;
    const id = turn;
    turn = undefined;
    ctx.emit({ type: 'turn_end', turn: id, outcome, ...(error ? { error } : {}) });
  };

  return {
    get pid() {
      return child?.pid;
    },
    async start(input) {
      if (input.key) keyedModel(input.options, ctx.member.name);
      setup = input;
      sessionId = input.sessionId ?? '';
      // Probe by the opening the CLI is actually given, not only the host's text: the tool line can stand alone.
      // Passing the switch stays tied to that opening, so a session with no opening of its own keeps what it recorded.
      fresh = !!openingText(input.systemPrompt, input.mcpServers)
        && await takesFreshPrompt(commandLine(input.options.command, claudeAdapter.command!), input.cwd, ctx.member, claudeEnv(input), track);
      return sessionId;
    },
    send(input) {
      const { cwd, options } = setup!;
      const images = readTurnImages(input.attachments);
      const stdin = images.length ? JSON.stringify({
        type: 'user', session_id: sessionId, parent_tool_use_id: null,
        message: {
          role: 'user',
          content: [
            { type: 'text', text: input.text },
            ...images.map(({ mimeType, data }) => ({ type: 'image', source: { type: 'base64', media_type: mimeType, data } })),
          ],
        },
      }) + '\n' : input.text;
      const id = input.turnId;
      turn = id;
      stopped = false;
      const state: ClaudeOutput = {};
      // Content this turn has shown of its own, and the last quiet result frame with its usage, settled on a clean exit.
      let answered = false;
      let prelude: Extract<InstanceEvent, { type: 'turn_end' }> | undefined;
      let preludeUsage: Extract<InstanceEvent, { type: 'usage' }> | undefined;
      const model = configuredModel(options);
      let alias: string | undefined;
      const args = claudeArgs({ ...setup!, cwd, sessionId, freshPrompt: fresh });
      if (images.length) args.push('--input-format', 'stream-json');
      const [command, ...before] = commandLine(options.command, claudeAdapter.command!);
      const launch = () => {
        const started = track(startChild(command, [...before, ...args], {
          cwd,
          member: ctx.member,
          env: claudeEnv(setup!),
          onLine(text) {
            let line: any;
            try {
              line = JSON.parse(text);
            } catch {
              return;
            }
            if (line.type === 'system' && line.subtype === 'init') {
              alias = resolveClaudeAlias(model, line.model) ?? alias;
            }
            // A quiet frame before this turn has shown anything is the notification `--resume` replays, not the answer.
            const quiet = isPreludeResult(line) && !answered;
            for (const event of readClaudeLine(line, id, state)) {
              if (event.type === 'session') sessionId = event.id;
              if (event.type === 'turn_end') {
                if (turn !== id) continue;
                if (stopped) end('canceled');
                else if (quiet) prelude = event;
                else end(event.outcome, event.error);
                continue;
              }
              // The held frame's usage belongs to the turn only if it turns out to be the answer; keep it for that.
              if (event.type === 'usage' && quiet) {
                preludeUsage = event;
                continue;
              }
              if (turn === id || event.type === 'session') {
                // A message boundary names the message with an empty delta; only text, thinking and tools are content.
                if (event.type === 'tool' || ((event.type === 'text' || event.type === 'thinking') && event.delta !== '')) {
                  answered = true;
                }
                ctx.emit(event.type === 'model' && alias ? { ...event, configuredModel: alias } : event);
              }
            }
          },
        }));
        child = started;
        if (model) ctx.emit({ type: 'model', turn: id, model });
        started.proc.stdin!.end(stdin);
        void started.exited.then(({ code, stderr }) => {
          if (child === started) child = undefined;
          if (turn !== id) return;
          if (stopped) end('canceled');
          // A clean exit that never got past the replayed notification is the empty turn it looks like; its usage is real.
          else if (prelude && code === 0 && !answered) {
            if (preludeUsage) ctx.emit(preludeUsage);
            end(prelude.outcome, prelude.error);
          }
          // Anything else lost the rest of the answer: keep the partial text, the exit code and the diagnostic.
          else end('failed', `claude 退出（code ${code}）${stderr ? ` ${stderr.trim().split('\n').at(-1)}` : ''}`);
        });
      };
      // A finished turn's CLI can outlive its result, waiting on its own background tasks and then acting on them
      // unseen. One member has one process in a topic: whatever an earlier turn left running goes first, tree and all.
      const leftover = [...children];
      if (!leftover.length) return launch();
      // Nothing awaits `send`, so a failure here settles this turn, if it is still the current one; a stop comes first.
      void Promise.all(leftover.map((old) => old.stop())).then(() => {
        if (turn !== id) return;
        if (stopped) end('canceled');
        else launch();
      }).catch((error: unknown) => {
        if (turn !== id) return;
        if (stopped) end('canceled');
        else end('failed', errorText(error));
      });
    },
    async interrupt() {
      stopped = true;
      child?.kill();
    },
    answer() {},
    async stop({ force }) {
      stopped = true;
      end('canceled', '实例被停止');
      await Promise.all([...children].map((started) => started.stop(force)));
    },
  };
}

const CLAUDE_LOCAL_MODEL_FIELD: ConfigField = {
  key: 'model',
  label: { default: '模型', translations: { zh: '模型', en: 'Model' } },
  kind: 'string',
  default: '',
  suggestions: ['', 'sonnet', 'opus', 'haiku'].map((v) => ({
    value: v,
    label: v || { default: '跟随 Claude Code 的默认', translations: { zh: '跟随 Claude Code 的默认', en: "Follow Claude Code's default" } },
    fill: modelWindowFill(),
  })),
};

const CLAUDE_STATIC_OPTIONS: readonly ConfigField[] = [
  {
    key: 'effort', label: { default: '思考强度', translations: { zh: '思考强度', en: 'Effort' } }, kind: 'select', default: '',
    description: { default: 'Claude Code 的 --effort，按会话生效。', translations: { zh: 'Claude Code 的 --effort，按会话生效。', en: "Claude Code's --effort, applied per session." } },
    options: [
      { value: '', label: { default: '跟随 Claude Code 的默认', translations: { zh: '跟随 Claude Code 的默认', en: "Follow Claude Code's default" } } },
      ...CLAUDE_EFFORTS.map((value) => ({ value, label: value })),
    ],
  },
  { key: 'permissionMode', label: '权限模式', kind: 'select', default: 'auto', options: [
    { value: 'auto', label: '自动：不打断，由 Claude Code 的安全检查把关（默认）' },
    { value: 'acceptEdits', label: '自动接受文件修改，其他需要确认的会被拒绝' }, { value: 'bypassPermissions', label: '全部放行' },
    { value: 'plan', label: '只做计划' }, { value: 'default', label: 'Claude Code 的默认' },
  ] },
  { key: 'allowedCommands', label: '直接执行的命令', kind: 'list', default: [],
    description: 'Claude Code 的权限规则，每行一条，例如 Bash(scripts/release.sh:*)。命中的调用直接执行，不再询问。' },
];

const claudeLogin = {
  login: ['claude', 'auth', 'login'] as [string, ...string[]],
  loginBrowser: { endpoint: 'https://claude.com/cai/oauth/authorize', env: { BROWSER: 'none' } },
};
async function claudeSignedIn(cwd: string, env?: NodeJS.ProcessEnv): Promise<boolean | null> {
  let stdout: string;
  try {
    ({ stdout } = await runCommand('claude', ['auth', 'status', '--json'], { cwd, env, timeout: 10_000 }));
  } catch (error) {
    const e = error as { stdout?: string; killed?: boolean };
    if (e.killed || !e.stdout?.trim()) throw error;
    stdout = e.stdout;
  }
  const { loggedIn } = JSON.parse(stdout);
  return typeof loggedIn === 'boolean' ? loggedIn : null;
}

export const claudeAdapter: Adapter = {
  title: 'Claude Code',
  memberTemplate: { name: 'Claude', color: { primary: '#C96A4B' }, options: { handoffAt: 0.85 } },
  icon: '/clients/claude.svg',
  detect: () => detectCommand('claude', { firstLine, onPath }),
  command: 'claude',
  quotaAccountEnv: ['CLAUDE_CONFIG_DIR', 'HOME', 'USERPROFILE', 'ANTHROPIC_BASE_URL', ...Object.keys(CLAUDE_CLEAN_AUTH_ENV)],
  quotaOptionsKey: (options) => commandLine(options.command, 'claude'),
  skillsDir: '.claude/skills',
  protocols: ['anthropic'],
  account: {
    local: { ...claudeLogin, checkLogin: () => claudeSignedIn(tmpdir()) },
    env: (dir) => ({ ...CLAUDE_CLEAN_AUTH_ENV, CLAUDE_CONFIG_DIR: dir }),
    methods: [
      {
        id: 'login', name: '客户端登录（claude auth login）',
        ...claudeLogin,
        async checkLogin(dir, env) { return (await claudeSignedIn(dir, env)) === true; },
        logout: ['claude', 'auth', 'logout'],
      },
      {
        id: 'token', name: '长效订阅 Token（claude setup-token）',
        token: {
          label: '长效订阅 Token（claude setup-token）',
          placeholder: 'sk-ant-oat01-…',
          help: '在终端运行 claude setup-token 获取一年期订阅 Token，明文仅存在数据目录的 secrets/ 里，界面不再回显。',
          env: (dir, token) => ({ ...CLAUDE_CLEAN_AUTH_ENV, CLAUDE_CONFIG_DIR: dir, CLAUDE_CODE_OAUTH_TOKEN: token }),
        },
      },
    ],
  },
  async options(_fresh, key, env) {
    const window = contextWindowOption(false);
    if (key) {
      return [
        ...await keyedOptions(key, window),
        ...CLAUDE_STATIC_OPTIONS,
      ];
    }
    let modelField: ConfigField;
    try {
      const models = await probeClaudeModels(env);
      modelField = {
        ...CLAUDE_LOCAL_MODEL_FIELD,
        suggestions: claudeModelSuggestions(models, CLAUDE_EFFORTS),
      };
    } catch {
      modelField = {
        ...CLAUDE_LOCAL_MODEL_FIELD,
        error: CLAUDE_MODELS_UNAVAILABLE,
      };
    }
    return [modelField, window, ...CLAUDE_STATIC_OPTIONS];
  },
  quota: claudeQuota,
  applies: { tools: 'restart', prompt: 'restart', model: 'restart', options: 'restart' },
  open,
};

export const claudeClientSetup: ClientSetup = {
  command: 'claude',
  install({ platform }) {
    if (platform === 'win32') {
      const script = 'irm https://claude.ai/install.ps1 | iex';
      return { command: shellCommand(platform, script), summary: script };
    }
    const script = 'curl -fsSL https://claude.ai/install.sh | bash';
    return { command: shellCommand(platform, script), summary: script };
  },
  upgrade({ source }) {
    if (source?.kind === 'npm') return npmUpgrade(source.packageName ?? '@anthropic-ai/claude-code');
    // The native installer's `claude update` ships the same releases as the npm package.
    return homebrewUpgrade(source)
      ?? { command: ['claude', 'update'], summary: 'claude update', latest: (ctx) => npmLatestVersion('@anthropic-ai/claude-code', ctx) };
  },
};

export const claudeAdapterPlugin: Plugin = {
  name: 'adapter-claude',
  title: 'Claude Code',
  about: '通过 claude -p 的流式 JSON 接 Claude Code，每轮一个进程。',
  group: '客户端',
  icon: claudeAdapter.icon,
  caution: '关掉后，用它的成员正在跑的回合会跑完再结束实例，空闲实例立即结束；这些成员也收不到新消息了。',
  start(ctx) {
    ctx.implement('adapter', { name: 'claude', adapter: claudeAdapter });
  },
};

/** Wires the client install/upgrade control declared in this plugin's `plugin.yaml` to the shared kit flow. */
function clientSetupOps(ctx: Ctx, client: ClientSetupController, title: string): void {
  const entry = ctx.when('entry');
  if (!entry) return;
  const base = '/api/plugins/adapter-claude/client/';
  ctx.effect(entry.op({ name: 'adapter_claude.client_status', about: `读取 ${title} 客户端的安装、版本和升级任务状态。`, http: ['POST', base + 'status'], run: client.status }));
  ctx.effect(entry.op({ name: 'adapter_claude.client_install', about: `在本地控制台终端安装 ${title} 客户端。`, http: ['POST', base + 'install'], localPage: true, run: client.install }));
  ctx.effect(entry.op({ name: 'adapter_claude.client_upgrade', about: `在本地控制台终端升级 ${title} 客户端。`, http: ['POST', base + 'upgrade'], localPage: true, run: client.upgrade }));
  ctx.effect(entry.op({ name: 'adapter_claude.client_progress', about: `重新打开正在运行的 ${title} 安装/升级终端。`, http: ['POST', base + 'progress'], localPage: true, run: client.progress }));
  if (client.check) ctx.effect(entry.op({ name: 'adapter_claude.client_check', about: `立即检查 ${title} 客户端是否有新版本。`, http: ['POST', base + 'check'], run: client.check }));
}

export default function createClaudeAdapterPlugin(home?: Home, ext?: ExternalPluginContext): Plugin {
  return {
    ...claudeAdapterPlugin,
    start(ctx) {
      claudeAdapterPlugin.start(ctx);
      if (!home || !ext) return;
      clientSetupOps(ctx, createClientSetup(ctx, {
        host: { errorText, HttpError, resolveCommand },
        home,
        ext,
        id: 'claude',
        title: claudeAdapter.title,
        command: 'claude',
        detect: claudeAdapter.detect!,
        setup: claudeClientSetup,
      }), claudeAdapter.title);
    },
  };
}
