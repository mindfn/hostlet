import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { commandLine, commandText } from '@hostlet/adapter-kit';
import type { Adapter, Instance, InstanceContext, InstanceEvent, McpServer, StartInput, TempDirectory } from 'hostlet/sdk';

/**
 * Empirically verified on agy 1.5.23: MCP tools forced into Eager mode share a ~56.3 KB UTF-8 hard budget,
 * above which agy silently evicts the largest tools first with zero log warning and no Lazy fallback.
 * Keep Eager schemas safely below that ceiling so overflow tools are demoted to native Lazy (`call_mcp_tool`)
 * instead of silently dropped.
 */
export const AGY_SAFE_EAGER_BUDGET_BYTES = 46 * 1024;
export const AGY_HARD_BUDGET_WARN_BYTES = 52 * 1024;
export const AGY_UNCACHED_TOOL_ESTIMATE_BYTES = 1800;
export const AGY_UNCACHED_GROUP_RESERVE_BYTES = 12 * 1024;
export const AGY_MCP_READY_TIMEOUT_MS = 5000;
export const AGY_MCP_READY_POLL_MS = 25;

/**
 * Serialize per-`realGeminiDir` startup+readiness windows across concurrent topics of the same member.
 * Because `agy` shares `<realGeminiDir>/antigravity-cli/mcp/<server>/` across instances using the same
 * account directory, two simultaneous startups writing the same server's schema files collide and cause
 * `agy` to fall back to loading all tools of that server eagerly.
 */
const startLocks = new Map<string, Promise<void>>();

async function withGeminiDirLock<T>(dir: string, run: () => Promise<T>): Promise<T> {
  const prev = startLocks.get(dir) ?? Promise.resolve();
  let release!: () => void;
  const mine = new Promise<void>((r) => { release = r; });
  const tail = prev.then(() => mine);
  startLocks.set(dir, tail);
  await prev;
  try {
    return await run();
  } finally {
    release();
    if (startLocks.get(dir) === tail) startLocks.delete(dir);
  }
}

/** Cross-topic MCP loading hint (`McpServer.eager?: true | string[]`, aligned in RFC Skills/MCP §8). */
export type AgyMcpServer = McpServer;

export type ToolSizeMap = ReadonlyMap<string, ReadonlyMap<string, number>>;

export interface DemotedTool {
  server: string;
  tool: string;
  bytes: number;
  priority: 'core' | 'group';
}

export interface AgyMcpPlan {
  /** Servers that stay on ACP `session/new` / `session/load` (100% Eager, synchronously preloaded). */
  acpServers: AgyMcpServer[];
  /** Servers routed through per-instance `config/mcp_config.json` (native Lazy + selective `eager: true`). */
  configServers: { server: AgyMcpServer; eagerTools: string[] }[];
  /** Accepted Eager UTF-8 bytes (exact cached sizes plus conservative estimates for uncached declarations). */
  eagerBytes: number;
  /** Tools demoted from Eager to Lazy to stay under `budgetBytes`. */
  demoted: DemotedTool[];
  /** Servers whose `eager: true` group had no cached disk schemas yet (passed via ACP; audited post-start). */
  uncachedEagerGroups: string[];
}

export interface AgyMcpLoadingOptions {
  budgetBytes?: number;
  warnBytes?: number;
  readyTimeoutMs?: number;
  readyPollMs?: number;
  /** Called after the bounded wait when cached config servers still have no fresh tools/list schema. */
  onReadyTimeout?: (details: { pending: readonly string[]; cachedPending: readonly string[] }) => string | void;
  /** For unit tests with fake adapters that do not execute a real `agy` binary. */
  forceWrap?: boolean;
}

const isAgyAcpCommand = (command: string[]): boolean => {
  if (!command.length) return false;
  const [bin, ...args] = command;
  return args.includes('acp') && /^agy(?:\.exe|\.cmd)?$/i.test(basename(bin!)) && !args.includes('--');
};

/** Extract and optionally strip explicit `--gemini-dir` / `--gemini_dir` flags before `--`. */
export function extractGeminiDirFlag(args: readonly string[]): { dir?: string; stripped: string[] } {
  let dir: string | undefined;
  const stripped: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--') {
      stripped.push(...args.slice(i));
      break;
    }
    const match = /^--gemini[-_]dir(?:=(.*))?$/.exec(arg);
    if (match) {
      dir = match[1] ?? args[++i] ?? '';
      continue;
    }
    stripped.push(arg);
  }
  return { ...(dir !== undefined ? { dir } : {}), stripped };
}

/** Measure compact UTF-8 byte sizes of schemas cached by agy under `<appDataDir>/mcp/<server>/<tool>.json`. */
export function readCachedToolSizes(mcpCacheDir: string, serverNames: Iterable<string>): Map<string, Map<string, number>> {
  const result = new Map<string, Map<string, number>>();
  for (const name of serverNames) {
    const dir = join(mcpCacheDir, name);
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      continue;
    }
    const tools = new Map<string, number>();
    for (const file of entries) {
      if (!file.endsWith('.json')) continue;
      const full = join(dir, file);
      try {
        const raw = readFileSync(full, 'utf8');
        const parsed = JSON.parse(raw) as { name?: unknown };
        const toolName = typeof parsed?.name === 'string' && parsed.name ? parsed.name : file.slice(0, -'.json'.length);
        const bytes = Buffer.byteLength(JSON.stringify(parsed), 'utf8');
        tools.set(toolName, bytes);
      } catch {
        try {
          const info = statSync(full);
          if (info.isFile()) tools.set(file.slice(0, -'.json'.length), info.size);
        } catch {
          // Ignore races with concurrent agy cache writes.
        }
      }
    }
    if (tools.size) result.set(name, tools);
  }
  return result;
}

const normalizeToolList = (list: readonly string[]): string[] => {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of list) {
    const name = raw.trim();
    if (name && !seen.has(name)) {
      seen.add(name);
      out.push(name);
    }
  }
  return out;
};

/**
 * Plan how `agy` should load each MCP server:
 * - Priority 1: Explicit core tools (`Array.isArray(server.eager)`), packed first into `budgetBytes`.
 * - Priority 2: Whole-group eager servers (`server.eager === true`), packed next (smallest-first when cached so
 *   only the largest overflow tools demote to Lazy; uncached cold-start `eager: true` groups stay on ACP so `agy`
 *   populates their cache and are audited post-start).
 * - Everything else (omitted / `[]`, or overflow) is placed in per-instance `config/mcp_config.json` as Lazy so
 *   every tool remains listed in `<mcp_servers>` and callable via `call_mcp_tool` with zero silent drops.
 */
export function planAgyMcpLoading(
  servers: readonly AgyMcpServer[],
  toolSizes: ToolSizeMap,
  budgetBytes = AGY_SAFE_EAGER_BUDGET_BYTES,
): AgyMcpPlan {
  const eagerByServer = new Map<string, string[]>();
  const demotedByServer = new Map<string, number>();
  const demoted: DemotedTool[] = [];
  const uncachedEagerGroups: string[] = [];
  let usedBytes = 0;

  const accept = (serverName: string, toolName: string, bytes: number, priority: DemotedTool['priority']) => {
    if (usedBytes + bytes <= budgetBytes) {
      usedBytes += bytes;
      const list = eagerByServer.get(serverName) ?? [];
      list.push(toolName);
      eagerByServer.set(serverName, list);
      return true;
    }
    demoted.push({ server: serverName, tool: toolName, bytes, priority });
    demotedByServer.set(serverName, (demotedByServer.get(serverName) ?? 0) + 1);
    return false;
  };

  // Pass 1: explicitly declared core tools (`eager: string[]`).
  for (const server of servers) {
    if (!Array.isArray(server.eager)) continue;
    const cached = toolSizes.get(server.name);
    for (const toolName of normalizeToolList(server.eager)) {
      const bytes = cached?.get(toolName) ?? AGY_UNCACHED_TOOL_ESTIMATE_BYTES;
      accept(server.name, toolName, bytes, 'core');
    }
  }

  // Pass 2: whole-group eager servers (`eager: true`).
  const acpGroupSet = new Set<string>();
  for (const server of servers) {
    if (server.eager !== true) continue;
    const cached = toolSizes.get(server.name);
    if (!cached || cached.size === 0) {
      if (usedBytes + AGY_UNCACHED_GROUP_RESERVE_BYTES <= budgetBytes) {
        // Cold start without disk cache yet: keep on ACP so agy loads it eagerly and populates the cache.
        acpGroupSet.add(server.name);
        uncachedEagerGroups.push(server.name);
        usedBytes += AGY_UNCACHED_GROUP_RESERVE_BYTES;
      } else {
        demoted.push({ server: server.name, tool: '*', bytes: AGY_UNCACHED_GROUP_RESERVE_BYTES, priority: 'group' });
      }
      continue;
    }
    // Pack smallest-first so if the group overflows remaining budget, only the largest tools demote to Lazy.
    const sorted = [...cached.entries()].sort((a, b) => a[1] - b[1] || a[0].localeCompare(b[0]));
    for (const [toolName, bytes] of sorted) {
      accept(server.name, toolName, bytes, 'group');
    }
    if (!demotedByServer.has(server.name)) {
      acpGroupSet.add(server.name);
    }
  }

  const acpServers: AgyMcpServer[] = [];
  const configServers: { server: AgyMcpServer; eagerTools: string[] }[] = [];
  for (const server of servers) {
    if (acpGroupSet.has(server.name)) {
      acpServers.push(server);
    } else {
      configServers.push({ server, eagerTools: eagerByServer.get(server.name) ?? [] });
    }
  }

  return { acpServers, configServers, eagerBytes: usedBytes, demoted, uncachedEagerGroups };
}

function toAgyConfigEntry(server: AgyMcpServer, eagerTools: readonly string[]): Record<string, unknown> {
  const entry: Record<string, unknown> = server.url
    ? {
        serverUrl: server.url,
        ...(server.headers && Object.keys(server.headers).length ? { headers: server.headers } : {}),
      }
    : {
        command: server.command ?? '',
        ...(server.args?.length ? { args: server.args } : {}),
        ...(server.env && Object.keys(server.env).length ? { env: server.env } : {}),
      };
  if (eagerTools.length) {
    entry.tools = Object.fromEntries(eagerTools.map((name) => [name, { eager: true }]));
  }
  return entry;
}

/**
 * Create a per-instance `--gemini-dir` that shares `antigravity-cli` (OAuth, conversations, brain, settings)
 * and non-MCP config files with `realGeminiDir`, while isolating `config/mcp_config.json` (mode 0600) so
 * concurrent topics of the same member never clobber each other or leak topic tokens.
 */
export function prepareAgyGeminiDir(
  tempDir: string,
  realGeminiDir: string,
  configServers: readonly { server: AgyMcpServer; eagerTools: readonly string[] }[],
  acpServerNames: Iterable<string> = [],
): string {
  const realAppData = join(realGeminiDir, 'antigravity-cli');
  mkdirSync(realAppData, { recursive: true });

  const instGemini = join(tempDir, 'gemini');
  mkdirSync(instGemini, { recursive: true, mode: 0o700 });
  const dirSymlinkType = process.platform === 'win32' ? 'junction' : 'dir';
  symlinkSync(realAppData, join(instGemini, 'antigravity-cli'), dirSymlinkType);

  const instConfig = join(instGemini, 'config');
  mkdirSync(instConfig, { recursive: true, mode: 0o700 });
  writeFileSync(join(instConfig, '.migrated'), '', { mode: 0o600 });

  const realConfig = join(realGeminiDir, 'config');
  let mergedServers: Record<string, unknown> = {};
  if (existsSync(realConfig)) {
    for (const entry of readdirSync(realConfig)) {
      if (entry === 'mcp_config.json' || entry === '.migrated') continue;
      const src = join(realConfig, entry);
      const dst = join(instConfig, entry);
      const isDir = statSync(src).isDirectory();
      if (isDir) symlinkSync(src, dst, dirSymlinkType);
      else if (process.platform === 'win32') copyFileSync(src, dst);
      else symlinkSync(src, dst);
    }
    const existingMcp = join(realConfig, 'mcp_config.json');
    if (existsSync(existingMcp)) {
      try {
        const parsed = JSON.parse(readFileSync(existingMcp, 'utf8')) as { mcpServers?: unknown };
        if (parsed?.mcpServers && typeof parsed.mcpServers === 'object' && !Array.isArray(parsed.mcpServers)) {
          mergedServers = { ...(parsed.mcpServers as Record<string, unknown>) };
        }
      } catch {
        // Ignore empty or unreadable user mcp_config.json.
      }
    }
  }

  for (const name of acpServerNames) {
    delete mergedServers[name];
  }
  for (const { server, eagerTools } of configServers) {
    mergedServers[server.name] = toAgyConfigEntry(server, eagerTools);
  }

  writeFileSync(
    join(instConfig, 'mcp_config.json'),
    JSON.stringify({ mcpServers: mergedServers }, null, 2),
    { mode: 0o600 },
  );
  return instGemini;
}

const maxServerMtime = (mcpCacheDir: string, serverName: string): number => {
  const dir = join(mcpCacheDir, serverName);
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return 0;
  }
  let max = 0;
  for (const file of entries) {
    if (!file.endsWith('.json')) continue;
    try {
      const mtime = statSync(join(dir, file)).mtimeMs;
      if (mtime > max) max = mtime;
    } catch {
      // Ignore races with concurrent agy cache writes.
    }
  }
  return max;
};

export function snapshotServerMtimes(mcpCacheDir: string, serverNames: readonly string[]): Map<string, number> {
  return new Map(serverNames.map((name) => [name, maxServerMtime(mcpCacheDir, name)]));
}

const serverFreshStats = (mcpCacheDir: string, serverName: string, baselineMs: number): { freshCount: number; maxMtime: number } => {
  const dir = join(mcpCacheDir, serverName);
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return { freshCount: 0, maxMtime: 0 };
  }
  let freshCount = 0;
  let maxMtime = 0;
  for (const file of entries) {
    if (!file.endsWith('.json')) continue;
    try {
      const mtime = statSync(join(dir, file)).mtimeMs;
      if (mtime > baselineMs) {
        freshCount++;
        if (mtime > maxMtime) maxMtime = mtime;
      }
    } catch {
      // Ignore races with concurrent agy cache writes.
    }
  }
  return { freshCount, maxMtime };
};

/**
 * `agy acp` connects `config/mcp_config.json` servers asynchronously at startup and refreshes
 * `<appDataDir>/mcp/<server>/*.json` mtime upon completing `tools/list`. Wait until each configured
 * server writes fresh schema files strictly newer than its pre-start baseline and its write burst
 * settles across one poll tick, without ever blocking startup on dead/empty servers.
 */
export async function waitForMcpConfigReady(
  mcpCacheDir: string,
  serverNames: readonly string[],
  startedAtMs: number,
  options: { timeoutMs?: number; pollMs?: number; isAborted?: () => boolean; baselineMtimes?: ReadonlyMap<string, number> } = {},
): Promise<{ ready: string[]; pending: string[] }> {
  if (!serverNames.length) return { ready: [], pending: [] };
  const timeoutMs = options.timeoutMs ?? AGY_MCP_READY_TIMEOUT_MS;
  const pollMs = Math.max(5, options.pollMs ?? AGY_MCP_READY_POLL_MS);
  const fallbackBaseline = startedAtMs - 50;
  const deadline = Date.now() + timeoutMs;
  const remaining = new Set(serverNames);
  const seen = new Map<string, { freshCount: number; maxMtime: number }>();
  const ready: string[] = [];

  while (remaining.size > 0) {
    for (const name of [...remaining]) {
      const baseline = options.baselineMtimes ? (options.baselineMtimes.get(name) ?? 0) : fallbackBaseline;
      const stats = serverFreshStats(mcpCacheDir, name, baseline);
      if (stats.freshCount > 0) {
        const prev = seen.get(name);
        if (prev && prev.freshCount === stats.freshCount && prev.maxMtime === stats.maxMtime) {
          remaining.delete(name);
          ready.push(name);
        } else {
          seen.set(name, stats);
        }
      }
    }
    if (remaining.size === 0 || options.isAborted?.() || Date.now() >= deadline) break;
    await new Promise((r) => setTimeout(r, Math.min(pollMs, Math.max(1, deadline - Date.now()))));
  }
  return { ready, pending: [...remaining] };
}

export function auditEagerBudget(
  mcpCacheDir: string,
  plan: AgyMcpPlan,
  warnBytes = AGY_HARD_BUDGET_WARN_BYTES,
): { actualBytes: number; exceedsWarn: boolean; breakdown: { server: string; bytes: number; tools: number }[] } {
  const allNames = [
    ...plan.acpServers.map((s) => s.name),
    ...plan.configServers.filter((c) => c.eagerTools.length > 0).map((c) => c.server.name),
  ];
  const sizes = readCachedToolSizes(mcpCacheDir, allNames);
  let actualBytes = 0;
  const breakdown: { server: string; bytes: number; tools: number }[] = [];

  for (const server of plan.acpServers) {
    const map = sizes.get(server.name);
    if (!map) continue;
    let sum = 0;
    for (const bytes of map.values()) sum += bytes;
    actualBytes += sum;
    breakdown.push({ server: server.name, bytes: sum, tools: map.size });
  }
  for (const { server, eagerTools } of plan.configServers) {
    if (!eagerTools.length) continue;
    const map = sizes.get(server.name);
    if (!map) continue;
    let sum = 0;
    let count = 0;
    for (const tool of eagerTools) {
      const bytes = map.get(tool);
      if (bytes !== undefined) {
        sum += bytes;
        count++;
      }
    }
    actualBytes += sum;
    breakdown.push({ server: server.name, bytes: sum, tools: count });
  }
  return { actualBytes, exceedsWarn: actualBytes > warnBytes, breakdown };
}

/**
 * Wrap the `agy` ACP adapter so MCP servers leverage agy's native Lazy/Eager mechanism
 * (`config/mcp_config.json` + built-in `call_mcp_tool`), enforcing a safe UTF-8 Eager budget
 * with automatic demotion to Lazy and explicit warnings instead of silent upstream eviction.
 */
export function withAgyMcpLoading(
  adapter: Adapter,
  createTemp: (prefix: string) => TempDirectory,
  options: AgyMcpLoadingOptions = {},
): Adapter {
  const budgetBytes = options.budgetBytes ?? AGY_SAFE_EAGER_BUDGET_BYTES;
  const warnBytes = options.warnBytes ?? AGY_HARD_BUDGET_WARN_BYTES;
  const readyTimeoutMs = options.readyTimeoutMs ?? AGY_MCP_READY_TIMEOUT_MS;
  const readyPollMs = options.readyPollMs ?? AGY_MCP_READY_POLL_MS;

  return {
    ...adapter,
    open(ctx: InstanceContext): Instance {
      let temp: TempDirectory | undefined;
      let stopped = false;

      const releaseTemp = () => {
        const current = temp;
        temp = undefined;
        try {
          current?.release();
        } catch (error) {
          ctx.log(`could not remove agy mcp_config temp dir: ${error instanceof Error ? error.message : String(error)}`);
        }
      };

      const wrappedCtx: InstanceContext = {
        ...ctx,
        emit(event: InstanceEvent) {
          if (event.type === 'exit') {
            stopped = true;
            releaseTemp();
          }
          ctx.emit(event);
        },
      };

      const inner = adapter.open(wrappedCtx);

      return {
        get pid() {
          return inner.pid;
        },
        async start(input: StartInput) {
          stopped = false;
          const servers = input.mcpServers as AgyMcpServer[];
          if (!servers.length) return inner.start(input);

          const override = String(input.options.command ?? '').trim();
          const parsedCmd = override ? commandLine(override, '') : ['agy', 'acp'];
          if (!options.forceWrap && !isAgyAcpCommand(parsedCmd)) {
            return inner.start(input);
          }

          const flag = extractGeminiDirFlag(parsedCmd.slice(1));
          const rawGeminiDir = (flag.dir && flag.dir.trim())
            || input.env?.GEMINI_HOME
            || input.memberEnv?.GEMINI_HOME
            || process.env.GEMINI_HOME
            || join(homedir(), '.gemini');
          const realGeminiDir = resolve(input.cwd, rawGeminiDir);
          const mcpCacheDir = join(realGeminiDir, 'antigravity-cli', 'mcp');

          const cachedSizes = readCachedToolSizes(mcpCacheDir, servers.map((s) => s.name));
          const plan = planAgyMcpLoading(servers, cachedSizes, budgetBytes);

          if (plan.demoted.length > 0) {
            const sample = plan.demoted.slice(0, 8).map((d) => `${d.server}.${d.tool} (${d.bytes}B)`).join(', ');
            const suffix = plan.demoted.length > 8 ? ` (+${plan.demoted.length - 8} more)` : '';
            ctx.log(
              `agy MCP eager budget (${budgetBytes}B UTF-8): demoted ${plan.demoted.length} tool(s) to Lazy (call_mcp_tool) `
              + `to prevent silent eviction — ${sample}${suffix}`,
            );
          }

          // If every server fits cleanly on ACP as 100% Eager, no temp gemini dir or async wait is needed.
          if (!plan.configServers.length) {
            const sessionId = await inner.start(input);
            const audit = auditEagerBudget(mcpCacheDir, plan, warnBytes);
            if (audit.exceedsWarn) {
              const summary = audit.breakdown.map((b) => `${b.server}=${b.bytes}B/${b.tools}`).join(', ');
              ctx.log(
                `agy MCP eager warning: actual eager schemas total ${audit.actualBytes}B UTF-8 (> ${warnBytes}B warn; `
                + `agy ceiling ~56.3KB) [${summary}]; overflow will auto-demote to Lazy on next restart`,
              );
            }
            return sessionId;
          }

          return withGeminiDirLock(realGeminiDir, async () => {
            releaseTemp();
            const dir = createTemp('agy-mcp');
            temp = dir;
            const configServerNames = plan.configServers.map((c) => c.server.name);
            const baselineMtimes = snapshotServerMtimes(mcpCacheDir, configServerNames);
            const maxBaseline = Math.max(0, ...baselineMtimes.values());
            if (maxBaseline > 0 && Date.now() <= maxBaseline) {
              await new Promise((r) => setTimeout(r, Math.max(2, Math.ceil(maxBaseline - Date.now() + 2))));
            }
            const startedAt = Date.now();
            try {
              const instGemini = prepareAgyGeminiDir(
                dir.path,
                realGeminiDir,
                plan.configServers,
                plan.acpServers.map((s) => s.name),
              );
              const nextOptions = flag.dir !== undefined && override
                ? { ...input.options, command: commandText([parsedCmd[0]!, ...flag.stripped]) }
                : input.options;
              const nextInput: StartInput = {
                ...input,
                options: nextOptions,
                env: { ...input.env, GEMINI_HOME: instGemini },
                mcpServers: plan.acpServers,
              };
              const sessionId = await inner.start(nextInput);
              if (inner.pid) dir.track(inner.pid);

              const readyCheck = await waitForMcpConfigReady(
                mcpCacheDir,
                configServerNames,
                startedAt,
                { timeoutMs: readyTimeoutMs, pollMs: readyPollMs, isAborted: () => stopped, baselineMtimes },
              );
              if (readyCheck.pending.length && !stopped) {
                const cachedPending = readyCheck.pending.filter((name) => (cachedSizes.get(name)?.size ?? 0) > 0);
                const detail = options.onReadyTimeout?.({ pending: readyCheck.pending, cachedPending });
                ctx.log(
                  `agy mcp_config ready timeout (${readyTimeoutMs}ms); topic=${ctx.topicId}; `
                  + `continuing with pending server(s): ${readyCheck.pending.join(', ')}`
                  + (cachedPending.length ? `; cached pending: ${cachedPending.join(', ')}` : '')
                  + (detail ? `; ${detail}` : ''),
                );
              }

              const audit = auditEagerBudget(mcpCacheDir, plan, warnBytes);
              if (audit.exceedsWarn) {
                const summary = audit.breakdown.map((b) => `${b.server}=${b.bytes}B/${b.tools}`).join(', ');
                ctx.log(
                  `agy MCP eager warning: actual eager schemas total ${audit.actualBytes}B UTF-8 (> ${warnBytes}B warn; `
                  + `agy ceiling ~56.3KB) [${summary}]; overflow will auto-demote to Lazy on next restart`,
                );
              }
              return sessionId;
            } catch (error) {
              releaseTemp();
              throw error;
            }
          });
        },
        send: (input) => inner.send(input),
        ...(inner.append ? { append: (input) => inner.append!(input) } : {}),
        interrupt: () => inner.interrupt(),
        answer: (askId, optionId) => inner.answer(askId, optionId),
        async stop(opts) {
          stopped = true;
          try {
            await inner.stop(opts);
          } finally {
            releaseTemp();
          }
        },
      };
    },
  };
}
