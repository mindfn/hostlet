import { get, type IncomingMessage } from 'node:http';
import { tmpdir } from 'node:os';
import { json } from 'node:stream/consumers';
import { commandLine, quotaEnvironment } from '@hostlet/adapter-kit';
import { startChild } from 'hostlet/sdk';
import type { Child, QuotaContext, QuotaWindow } from 'hostlet/sdk';

export const KIMI_COMMAND = 'kimi';
const LOOPBACK = '127.0.0.1';
const MANAGED_PROVIDER = 'managed:kimi-code';
const WEB_TIMEOUT_MS = 12_000;
const KEY_TIMEOUT_MS = 8_000;

const windowKinds = new Map<string, { label: string; order: number }>(([
  ['monthTotal', '月度总额度'],
  ['monthCode', '月度代码额度'],
  ['limit7d', '7 天窗口'],
  ['limit5h', '5 小时窗口'],
] as const).map(([id, label], order) => [id, { label, order }] as const));
const keyWindowNames = new Map([
  ['limit_5h', 'limit5h'],
  ['limit_7d', 'limit7d'],
  ['limit_month_total', 'monthTotal'],
  ['limit_month_code', 'monthCode'],
]);

function record(value: unknown): Record<string, unknown> | undefined {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
}

/** A server window with its unrounded used ratio: shown rounded, judged spent only when the ratio itself reaches 1. */
type ServerWindow = { window: QuotaWindow; ratio?: number };

function windowsOf(usages: unknown, keyFormat = false): ServerWindow[] {
  return Object.entries(record(usages) ?? {}).flatMap(([name, raw]) => {
    const entry = record(raw);
    if (!entry) return [];
    const kind = windowKinds.get(keyFormat ? keyWindowNames.get(name) ?? name : name);
    const ratio = entry[keyFormat ? 'used_ratio' : 'usedRatio'];
    const usedRatio = keyFormat && typeof ratio === 'string' && ratio.trim() ? Number(ratio) : ratio;
    const reset = entry[keyFormat ? 'reset_time' : 'resetAt'];
    const resetsAt = typeof reset === 'string' ? Date.parse(reset) : NaN;
    const window: QuotaWindow = { label: kind?.label ?? name };
    const valid = typeof usedRatio === 'number' && Number.isFinite(usedRatio);
    if (valid) window.usedPercent = Math.min(100, Math.max(0, Math.round(usedRatio * 100)));
    if (Number.isFinite(resetsAt)) window.resetsAt = resetsAt;
    return [{ order: kind?.order ?? windowKinds.size, window, ...(valid ? { ratio: usedRatio } : {}) }];
  }).sort((a, b) => a.order - b.order).map(({ window, ratio }) => ({ window, ...(ratio !== undefined ? { ratio } : {}) }));
}

const headersFor = (token: string) => ({ authorization: `Bearer ${token}`, accept: 'application/json' });

function keyUsageUrl(endpoint: string | undefined): string | undefined {
  const url = URL.parse(endpoint ?? '');
  if (!url || (url.origin !== 'https://api.kimi.com' && url.origin !== 'https://api.kimi.ai')) return;
  if (url.username || url.password || url.search || url.hash) return;
  const path = url.pathname.replace(/\/+$/, '');
  if (path === '/coding' || path === '/coding/v1') return `${url.origin}/coding/v1/usages`;
}

async function queryKey(url: string, token: string): Promise<ServerWindow[]> {
  const signal = AbortSignal.timeout(KEY_TIMEOUT_MS);
  let status: number | undefined;
  let raw: unknown;
  // Upstream bodies and network errors can echo the credential.
  try {
    const response = await fetch(url, { headers: headersFor(token), redirect: 'error', signal });
    if (response.ok) raw = await response.json();
    else {
      status = response.status;
      await response.body?.cancel();
    }
  } catch {
    throw new Error(signal.aborted ? 'Kimi 额度查询超时' : 'Kimi 额度查询请求失败');
  }
  if (status !== undefined) throw new Error(`Kimi 额度查询失败（HTTP ${status}）`);
  return windowsOf(record(raw)?.usages, true);
}

async function webData(port: number, path: string, token: string, signal: AbortSignal): Promise<Record<string, unknown>> {
  let raw: unknown;
  try {
    const response = await new Promise<IncomingMessage>((resolve, reject) => {
      // A direct connection keeps the Web bearer on loopback even when the host uses an HTTP proxy.
      get({ hostname: LOOPBACK, port, path: `/api/v1/${path}`, headers: headersFor(token), agent: false, signal }, resolve).once('error', reject);
    });
    if (response.statusCode === 200) raw = await json(response);
    else response.destroy();
  } catch {
    throw new Error(signal.aborted ? 'Kimi 额度查询超时' : 'Kimi Web 额度接口请求失败');
  }
  const envelope = record(raw);
  const data = record(envelope?.data);
  if (envelope?.code !== 0 || !data) throw new Error('Kimi Web 额度接口响应无效');
  return data;
}

async function queryOAuth(command: string, prefix: readonly string[], model: string, env?: NodeJS.ProcessEnv): Promise<ServerWindow[]> {
  const signal = AbortSignal.timeout(WEB_TIMEOUT_MS);
  const ready = Promise.withResolvers<{ port: number; token: string }>();
  const timedOut = () => ready.reject(new Error('Kimi Web 服务启动超时'));
  let child: Child;
  try {
    child = startChild(command, [...prefix, 'web', '--no-open', '--port', '0', '--host', LOOPBACK, '--log-level', 'silent'], {
      cwd: tmpdir(),
      env: { ...env, FORCE_COLOR: '0' },
      onLine(line) {
        // Use the actual port and credential from the documented startup banner.
        const match = /^Local:\s+http:\/\/127\.0\.0\.1:([1-9]\d{0,4})\/#token=([A-Za-z0-9_-]+)$/.exec(line);
        if (!match) return;
        const port = Number(match[1]);
        if (port <= 65535) ready.resolve({ port, token: match[2]! });
      },
    });
  } catch {
    throw new Error('无法启动 Kimi Web 服务');
  }
  signal.addEventListener('abort', timedOut, { once: true });
  try {
    const { port, token } = await Promise.race([
      ready.promise,
      child.exited.then(() => { throw new Error('Kimi Web 服务意外退出'); }),
    ]);
    const read = (path: string) => webData(port, path, token, signal);
    const [auth, config] = await Promise.all([read('auth'), read('config')]);
    const provider = record(auth.managed_provider);
    if (provider?.status !== 'authenticated' || provider.name !== MANAGED_PROVIDER) return [];
    const selectedModel = model || config.default_model;
    if (typeof selectedModel !== 'string' || record(record(config.models)?.[selectedModel])?.provider !== MANAGED_PROVIDER) return [];

    const data = await read(`oauth/usage?${new URLSearchParams({ provider: MANAGED_PROVIDER })}`);
    if (data.kind !== 'ok') throw new Error('Kimi 账号额度查询失败');
    return windowsOf(record(data.quota)?.usages);
  } finally {
    signal.removeEventListener('abort', timedOut);
    await child.stop();
  }
}

interface KimiQuotaOptions {
  command: string;
  prefix: string[];
  model: string;
  valid: boolean;
}

function parseKimiQuotaOptions(options: Record<string, unknown>): KimiQuotaOptions {
  const [command, ...args] = commandLine(options.command, KIMI_COMMAND);
  const valid = !args.length || args.at(-1) === 'acp';
  return {
    command,
    prefix: valid && args.length ? args.slice(0, -1) : args,
    model: String(options.model ?? '').trim(),
    valid,
  };
}

export function kimiQuotaOptionsKey(options: Record<string, unknown>): unknown {
  const { command, prefix, model, valid } = parseKimiQuotaOptions(options);
  return { command: [command, ...prefix], model, valid };
}

function serverWindows(ctx?: QuotaContext): Promise<ServerWindow[]> {
  if (ctx?.key) {
    const { endpoint, apiKey } = ctx.key;
    const url = keyUsageUrl(endpoint);
    return url ? queryKey(url, apiKey) : Promise.resolve([]);
  }
  const { command, prefix, model, valid } = parseKimiQuotaOptions(ctx?.options ?? {});
  if (!valid) return Promise.resolve([]);
  // A wrapper can select the account before handing off to the Kimi subcommand.
  return queryOAuth(command, prefix, model, quotaEnvironment(ctx));
}

export async function kimiQuota(ctx?: QuotaContext): Promise<QuotaWindow[]> {
  return (await serverWindows(ctx)).map(({ window }) => window);
}

/** The latest upcoming reset among the windows whose used ratio has reached 1, from the same sources as `kimiQuota`. */
export async function kimiSpentUntil(ctx?: QuotaContext, now = Date.now()): Promise<number | undefined> {
  const resets = (await serverWindows(ctx)).flatMap(({ window, ratio }) =>
    ratio !== undefined && ratio >= 1 && window.resetsAt !== undefined && window.resetsAt > now ? [window.resetsAt] : []);
  return resets.length ? Math.max(...resets) : undefined;
}
