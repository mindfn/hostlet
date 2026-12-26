import { tmpdir } from 'node:os';
import type { ApiKey, ConfigField } from 'hostlet/sdk';

const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);

/** A model as a key's endpoint describes it. Only the id is always there; the rest is whatever that endpoint tells. */
export interface ModelInfo {
  id: string;
  name?: string;
  /** The catalog's reported context size or input limit. */
  contextWindow?: number;
  maxOutput?: number;
}

const base = (key: ApiKey, usual: string) => (key.endpoint?.trim() || usual).replace(/\/+$/, '');
/** The first of these fields that holds a number: vendors and gateways name the same thing differently. */
const number = (from: Record<string, unknown>, ...names: string[]) => {
  for (const name of names) {
    const value = name.split('.').reduce<unknown>((at, part) => (at && typeof at === 'object' ? (at as Record<string, unknown>)[part] : undefined), from);
    if (typeof value === 'number' && windowTokens(value) !== undefined) return value;
  }
  return undefined;
};
const describe = (raw: Record<string, unknown>, id: string): ModelInfo => {
  const name = [raw.display_name, raw.displayName, raw.name].find((v): v is string => typeof v === 'string' && v !== id && !v.startsWith('models/'));
  const contextWindow = number(raw, 'context_length', 'context_window', 'max_context_length', 'max_input_tokens', 'inputTokenLimit', 'max_model_len', 'top_provider.context_length');
  const maxOutput = number(raw, 'max_completion_tokens', 'max_output_tokens', 'outputTokenLimit', 'max_tokens', 'top_provider.max_completion_tokens');
  return { id, ...(name ? { name } : {}), ...(contextWindow ? { contextWindow } : {}), ...(maxOutput ? { maxOutput } : {}) };
};

/**
 * The models a key can use, asked from the models endpoint of the protocol it speaks (OpenAI's two protocols
 * share one). This is the one place models are listed for a key: adapters call it for a member's form, and the
 * keys page asks the same thing over HTTP.
 */
export async function listModels(key: ApiKey): Promise<ModelInfo[]> {
  const ask = async (url: string, headers: Record<string, string>) => {
    try {
      const res = await fetch(url, { headers, signal: AbortSignal.timeout(20_000) });
      if (!res.ok) throw new Error(`取模型列表没成功：${res.status} ${(await res.text()).replace(/\s+/g, ' ')}`);
      return (await res.json()) as { data?: Record<string, unknown>[]; models?: Record<string, unknown>[] };
    } catch (error) {
      throw new Error(errorText(error).replaceAll(key.apiKey, '[已隐藏]').replaceAll(encodeURIComponent(key.apiKey), '[已隐藏]').slice(0, 220));
    }
  };
  const found = key.protocol === 'anthropic'
    ? ((await ask(`${base(key, 'https://api.anthropic.com')}/v1/models?limit=1000`, { 'x-api-key': key.apiKey, 'anthropic-version': '2023-06-01' })).data ?? []).map((m) => describe(m, String(m.id)))
    : key.protocol === 'gemini'
      ? ((await ask(`${base(key, 'https://generativelanguage.googleapis.com')}/v1beta/models?pageSize=1000&key=${encodeURIComponent(key.apiKey)}`, {})).models ?? []).map((m) => describe(m, String(m.name).replace(/^models\//, '')))
      : ((await ask(`${base(key, 'https://api.openai.com/v1')}/models`, { authorization: `Bearer ${key.apiKey}` })).data ?? []).map((m) => describe(m, String(m.id)));
  return found.sort((a, b) => a.id.localeCompare(b.id));
}

/** 262144 → 256K, 1048576 → 1M, 200000 → 200K. */
export const tokens = (n: number) => {
  const unit = n % 1024 === 0 ? 1024 : 1000;
  return n >= unit * unit ? `${+(n / (unit * unit)).toFixed(1)}M` : `${Math.round(n / unit)}K`;
};

export function windowTokens(value: unknown): number | undefined {
  const count = typeof value === 'number' || typeof value === 'string' ? Number(value) : NaN;
  return Number.isSafeInteger(count) && count > 0 ? count : undefined;
}

export function modelWindowFill(window?: number): { contextWindow: string } {
  return { contextWindow: window === undefined ? '' : String(window) };
}

export function contextWindowOption(editable: boolean, inherited?: number): ConfigField {
  return {
    key: 'contextWindow', label: '上下文窗口（token 数）', kind: 'string', default: '',
    ...(inherited === undefined ? {} : { inherited }),
    ...(editable
      ? { description: '留空沿用客户端默认。选择有窗口数据的模型可自动填入，也可手动输入。' }
      : { readonly: true, description: '由客户端配置。有模型目录或会话报告时显示参考值。' }),
  };
}

export type CatalogCommandRunner = (command: string, args: readonly string[], options: {
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeout: number;
  maxBuffer?: number;
}) => Promise<{ stdout: string; stderr: string }>;

/** Read a client's catalog without surfacing its raw output, which may include credentials. */
export async function catalogOutput(command: string, args: string[], env: NodeJS.ProcessEnv | undefined, run?: CatalogCommandRunner): Promise<string> {
  try {
    const execute = run ?? ((name: string, argv: readonly string[], options: Parameters<CatalogCommandRunner>[2]) =>
      import('hostlet/sdk').then(({ runCommand }) => runCommand(name, argv, options)));
    const { stdout } = await execute(command, args, { cwd: tmpdir(), env: env ?? {}, timeout: 10_000, maxBuffer: 8 * 1024 * 1024 });
    return stdout;
  } catch {
    throw new Error(`无法读取 ${command} 的模型窗口目录`);
  }
}

/** The model choices from the key's own catalog, with reported context windows. */
export async function keyedOptions(key: ApiKey, window: ConfigField, value = (id: string) => id): Promise<[ConfigField, ConfigField]> {
  const suggestions: NonNullable<ConfigField['suggestions']> = [{ value: '', label: '输入或选择模型 ID' }];
  const model: ConfigField = { key: 'model', label: '模型', kind: 'string', default: '', suggestions };
  const models = await listModels(key).catch((error) => {
    model.error = errorText(error);
    return [];
  });
  for (const m of models) {
    suggestions.push({
      value: value(m.id), label: `${m.id}${m.name ? `（${m.name}）` : ''}${m.contextWindow ? ` · ${tokens(m.contextWindow)} 上下文` : ''}`,
      fill: modelWindowFill(m.contextWindow),
    });
  }
  return [model, window];
}

export function keyedModel(options: Record<string, unknown>, memberName: string): string {
  const model = String(options.model ?? '').trim();
  if (!model) throw new Error(`${memberName} 用密钥接入，需要在「编辑」里输入或选择模型 ID`);
  return model;
}

/** A blank option lets the client use its own default. */
export function configuredContextWindow(options: Record<string, unknown>): number | undefined {
  const value = options.contextWindow;
  if (value == null || (typeof value === 'string' && !value.trim())) return undefined;
  const size = windowTokens(value);
  if (size === undefined) throw new Error('上下文窗口应填写正整数，或留空沿用客户端默认');
  return size;
}
