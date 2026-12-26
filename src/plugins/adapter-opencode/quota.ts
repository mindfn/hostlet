import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { commandLine, quotaEnvironment } from 'hostlet/adapter-kit';
import { layerEnv, runCommand } from 'hostlet/sdk';
import type { QuotaContext, QuotaWindow } from 'hostlet/sdk';

export const OPENCODE_COMMAND = 'opencode';
const CLI_TIMEOUT_MS = 15_000;
const KEY_TIMEOUT_MS = 8_000;
const UNAVAILABLE = 'OpenCode 暂时无法读取账号额度';

const runOpencode = (command: string, args: readonly string[], options: { cwd: string; env: NodeJS.ProcessEnv; timeout: number; maxBuffer?: number }) =>
  runCommand(command, args, options);

const goWindowLabels = [
  ['monthly', 'OpenCode Go · 月度'],
  ['weekly', 'OpenCode Go · 每周'],
  ['rolling', 'OpenCode Go · 5 小时'],
] as const;

function record(value: unknown): Record<string, unknown> | undefined {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
}

function parseResetTime(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
}

export function goWindowsOf(go: unknown): QuotaWindow[] {
  const meters = record(go);
  if (!meters) throw new Error(UNAVAILABLE);
  return goWindowLabels.map(([name, label]) => {
    const meter = record(meters[name]);
    if (!meter) throw new Error(UNAVAILABLE);
    const { percent, resetsAt } = meter;
    if (typeof percent !== 'number' || !Number.isFinite(percent)) throw new Error(UNAVAILABLE);
    const window: QuotaWindow = { label, usedPercent: Math.min(100, Math.max(0, Math.round(percent))) };
    const reset = parseResetTime(resetsAt);
    if (reset !== undefined) window.resetsAt = reset;
    return window;
  });
}

function usedPercentOf(spent: number, limit: number): number {
  return limit > 0 ? Math.min(100, Math.max(0, Math.round((spent / limit) * 100))) : 100;
}

interface ParsedBudgetModel {
  providerID: string;
  modelID: string;
  name: string;
  spent: number;
}

function parseBudgetModels(rawModels: unknown): ParsedBudgetModel[] {
  if (!Array.isArray(rawModels)) throw new Error(UNAVAILABLE);
  return rawModels.map((item) => {
    const model = record(item);
    if (!model) throw new Error(UNAVAILABLE);
    const providerID = typeof model.providerID === 'string' ? model.providerID.trim() : '';
    const modelID = typeof model.modelID === 'string' ? model.modelID.trim() : '';
    const name = typeof model.name === 'string' ? model.name.trim() : '';
    if (!providerID || !modelID || !name) throw new Error(UNAVAILABLE);
    let spent = 0;
    if (model.spent !== undefined) {
      if (typeof model.spent !== 'number' || !Number.isFinite(model.spent) || model.spent < 0) throw new Error(UNAVAILABLE);
      spent = model.spent;
    }
    return { providerID, modelID, name, spent };
  });
}

function budgetTargetLabel(budget: Record<string, unknown>, models: readonly ParsedBudgetModel[]): string {
  if (budget.coverage === 'all') return '';
  const vendors = Array.isArray(budget.vendors)
    ? budget.vendors.filter((item): item is string => typeof item === 'string' && !!item.trim()).map((item) => item.trim())
    : [];
  const price = typeof budget.inputPriceAtLeast === 'number' && Number.isFinite(budget.inputPriceAtLeast)
    ? `≥$${budget.inputPriceAtLeast}/1M`
    : '';
  if (vendors.length && price) return `${vendors.join('/')} ${price}`;
  if (vendors.length) return vendors.join('/');
  if (price) return price;
  if (budget.picked === true && models.length) {
    const names = models.map((model) => model.name);
    if (names.length > 2) return `${names.slice(0, 2).join('、')} 等 ${names.length} 个`;
    return names.join('、');
  }
  return '';
}

function budgetWindowsOf(rawBudgets: unknown): QuotaWindow[] {
  if (!Array.isArray(rawBudgets)) throw new Error(UNAVAILABLE);
  return rawBudgets.flatMap((item) => {
    const budget = record(item);
    if (!budget) throw new Error(UNAVAILABLE);
    const { limit, spent, resetsAt, scope, shared, per, coverage } = budget;
    if (
      typeof limit !== 'number' || !Number.isFinite(limit) || limit < 0 ||
      typeof spent !== 'number' || !Number.isFinite(spent) || spent < 0 ||
      (scope !== 'each' && scope !== 'combined') ||
      (per !== 'set' && per !== 'model') ||
      (coverage !== 'all' && coverage !== 'models')
    ) {
      throw new Error(UNAVAILABLE);
    }
    const models = parseBudgetModels(budget.models);
    const who = scope === 'each' ? '个人预算' : shared === true ? '工作区预算' : '共享预算';
    const reset = parseResetTime(resetsAt);
    const withReset = (window: QuotaWindow): QuotaWindow => {
      if (reset !== undefined) window.resetsAt = reset;
      return window;
    };
    if (per === 'model') {
      if (!models.length) {
        if (coverage === 'models') {
          if (spent > 0) throw new Error(UNAVAILABLE);
          return [];
        }
        return [withReset({ label: `Console · ${who}（单模型）`, usedPercent: usedPercentOf(spent, limit) })];
      }
      if (spent > 0 && models.every((model) => model.spent === 0)) throw new Error(UNAVAILABLE);
      const nameCounts = new Map<string, number>();
      for (const model of models) nameCounts.set(model.name, (nameCounts.get(model.name) ?? 0) + 1);
      return models.map((model) => {
        const modelLabel = (nameCounts.get(model.name) ?? 0) > 1
          ? `${model.name} (${model.providerID}/${model.modelID})`
          : model.name;
        return withReset({
          label: `Console · ${who} · ${modelLabel}`,
          usedPercent: usedPercentOf(model.spent, limit),
        });
      });
    }
    const target = budgetTargetLabel(budget, models);
    return [withReset({
      label: `Console · ${who}${target ? `（${target}）` : ''}`,
      usedPercent: usedPercentOf(spent, limit),
    })];
  });
}

/**
 * Parse `opencode --standalone api get /api/experimental/usage/limits` output (`{ location, data }`).
 * `data: null` means the account is not signed in to OpenCode Console (e.g. a `google-ai-plan` account).
 */
export function opencodeUsageLimitsWindows(stdout: string): QuotaWindow[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    throw new Error(UNAVAILABLE);
  }
  const envelope = record(parsed);
  if (!envelope || !('data' in envelope)) throw new Error(UNAVAILABLE);
  if (envelope.data === null) return [];
  const data = record(envelope.data);
  if (!data) throw new Error(UNAVAILABLE);
  const windows: QuotaWindow[] = [];
  if (data.go !== undefined && data.go !== null) windows.push(...goWindowsOf(data.go));
  windows.push(...budgetWindowsOf(data.budgets));
  return windows;
}

export function goKeyUsageUrl(endpoint: string | undefined): string | undefined {
  const url = URL.parse(endpoint ?? '');
  if (!url || url.origin !== 'https://opencode.ai') return;
  if (url.username || url.password || url.search || url.hash) return;
  const path = url.pathname.replace(/\/+$/, '');
  if (path === '/inference/go' || path.startsWith('/inference/go/') || path === '/zen/go' || path.startsWith('/zen/go/')) {
    return `${url.origin}/inference/go/v1/usage`;
  }
}

async function queryGoKey(url: string, token: string): Promise<QuotaWindow[]> {
  const signal = AbortSignal.timeout(KEY_TIMEOUT_MS);
  let status: number | undefined;
  let raw: unknown;
  try {
    const response = await fetch(url, {
      headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
      redirect: 'error',
      signal,
    });
    if (response.ok) raw = await response.json();
    else {
      status = response.status;
      await response.body?.cancel();
    }
  } catch {
    throw new Error(signal.aborted ? 'OpenCode 额度查询超时' : 'OpenCode 额度查询请求失败');
  }
  if (status !== undefined) throw new Error(`OpenCode 额度查询失败（HTTP ${status}）`);
  return goWindowsOf(record(raw)?.usage);
}

function parseOpencodeQuotaOptions(options: Record<string, unknown>) {
  const [command, ...args] = commandLine(options.command, OPENCODE_COMMAND);
  const valid = !args.length || args.at(-1) === 'acp';
  return {
    command,
    prefix: valid && args.length ? args.slice(0, -1) : args,
    valid,
  };
}

export function opencodeQuotaOptionsKey(options: Record<string, unknown>): unknown {
  const { command, prefix, valid } = parseOpencodeQuotaOptions(options);
  return { command: [command, ...prefix], valid };
}

export async function opencodeQuota(ctx?: QuotaContext): Promise<QuotaWindow[]> {
  if (ctx?.key) {
    const url = goKeyUsageUrl(ctx.key.endpoint);
    return url ? queryGoKey(url, ctx.key.apiKey) : [];
  }
  const env = quotaEnvironment(ctx);
  if (typeof env?.OPENCODE_DB === 'string' && env.OPENCODE_DB && !existsSync(env.OPENCODE_DB)) return [];
  const { command, prefix, valid } = parseOpencodeQuotaOptions(ctx?.options ?? {});
  if (!valid) return [];
  let stdout: string;
  try {
    ({ stdout } = await runOpencode(
      command,
      [...prefix, '--standalone', 'api', 'get', '/api/experimental/usage/limits'],
      {
        cwd: tmpdir(),
        env: layerEnv(env, { OPENCODE_DISABLE_MODELS_FETCH: '1' }),
        timeout: CLI_TIMEOUT_MS,
      },
    ));
  } catch (error) {
    const timedOut = (error as { killed?: unknown; code?: unknown })?.killed === true ||
      (error as { code?: unknown })?.code === 'ETIMEDOUT';
    throw new Error(timedOut ? 'OpenCode 额度查询超时' : UNAVAILABLE);
  }
  return opencodeUsageLimitsWindows(stdout);
}
