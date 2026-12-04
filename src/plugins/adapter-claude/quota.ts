import { tmpdir } from 'node:os';
import { commandLine, quotaEnvironment } from '@hostlet/adapter-kit';
import { startChild } from 'hostlet/sdk';
import type { Child, QuotaContext, QuotaWindow } from 'hostlet/sdk';

const unavailable = 'Claude Code 暂时无法读取账号额度';
const TIMEOUT_MS = 30_000;

const labels = new Map([
  ['seven_day', '本周'],
  ['seven_day_opus', '本周 · Opus'],
  ['seven_day_sonnet', '本周 · Sonnet'],
  ['five_hour', '5 小时'],
]);
const labelOrder = new Map([...labels.keys()].map((name, order) => [name, order] as const));

/**
 * The cheapest turn that still reaches the API, whose response carries the account's windows: a small model, no
 * tools, a one-line system prompt, nothing kept. Without setting sources the owner's hooks, plugins and MCP servers
 * stay out of it; the login itself is not a setting.
 */
export const CLAUDE_QUOTA_ARGS = [
  '-p', '--output-format', 'stream-json', '--verbose', '--model', 'haiku', '--tools', '',
  '--system-prompt', 'Reply with one word.', '--setting-sources', '', '--strict-mcp-config', '--no-session-persistence',
];

function record(value: unknown): Record<string, unknown> | undefined {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
}

/** The windows of one `rate_limit_event`. Claude reports use as a fraction and resets in Unix seconds. */
export function claudeQuotaWindows(info: unknown): QuotaWindow[] {
  return Object.entries(record(record(info)?.unifiedWindows) ?? {}).flatMap(([name, raw]) => {
    const entry = record(raw);
    if (!entry) return [];
    const window: QuotaWindow = { label: labels.get(name) ?? name };
    const { utilization, resetsAt } = entry;
    if (typeof utilization === 'number' && Number.isFinite(utilization)) {
      window.usedPercent = Math.min(100, Math.max(0, Math.round(utilization * 100)));
    }
    if (typeof resetsAt === 'number' && Number.isFinite(resetsAt)) window.resetsAt = resetsAt * 1000;
    return [{ order: labelOrder.get(name) ?? labels.size, window }];
  }).sort((a, b) => a.order - b.order).map(({ window }) => window);
}

async function probe([command, ...before]: string[], env?: NodeJS.ProcessEnv): Promise<QuotaWindow[]> {
  const found = Promise.withResolvers<QuotaWindow[]>();
  let failed = false;
  let child: Child;
  try {
    child = startChild(command, [...before, ...CLAUDE_QUOTA_ARGS], {
      cwd: tmpdir(),
      env,
      onLine(text) {
        let line: any;
        try {
          line = JSON.parse(text);
        } catch {
          return;
        }
        if (line?.type === 'rate_limit_event') found.resolve(claudeQuotaWindows(line.rate_limit_info));
        else if (line?.type === 'result' && (line.is_error === true || line.subtype !== 'success')) failed = true;
      },
    });
  } catch {
    throw new Error(unavailable);
  }
  const timer = setTimeout(() => found.reject(new Error(unavailable)), TIMEOUT_MS);
  try {
    child.proc.stdin!.end('Hi');
    return await Promise.race([
      found.promise,
      // A login without a subscription (an API key in the environment) answers without any window.
      child.exited.then(({ code }) => {
        if (failed || code !== 0) throw new Error(unavailable);
        return [];
      }),
    ]);
  } finally {
    clearTimeout(timer);
    await child.stop();
  }
}

const pending = new Map<string, Promise<QuotaWindow[]>>();

/**
 * Claude Code reports the subscription's windows only with a model response (`rate_limit_event` in stream-json), so
 * a read is one minimal turn under the member's login. An API key is billed per token and has no windows.
 */
export function claudeQuota(ctx?: QuotaContext): Promise<QuotaWindow[]> {
  if (ctx?.key) return Promise.resolve([]);
  const target = commandLine(ctx?.options?.command, 'claude');
  const env = quotaEnvironment(ctx);
  const id = JSON.stringify([target, Object.entries(env ?? {}).sort()]);
  const running = pending.get(id);
  if (running) return running;
  const request = probe(target, env).finally(() => pending.delete(id));
  pending.set(id, request);
  return request;
}
