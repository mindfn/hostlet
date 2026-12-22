import { tmpdir } from 'node:os';
import { commandLine, modelWindowFill } from '@hostlet/adapter-kit';
import { startChild } from 'hostlet/sdk';
import type { Child, ConfigOption, LocalizedText } from 'hostlet/sdk';

const TIMEOUT_MS = 20_000;
const INIT_REQUEST_ID = 'hostlet_init';

export const CLAUDE_MODELS_UNAVAILABLE: LocalizedText = {
  default: 'Claude Code 暂时无法读取模型列表',
  translations: {
    zh: 'Claude Code 暂时无法读取模型列表',
    en: 'Claude Code could not load the model list',
  },
};

/**
 * Minimal stream-json invocation for the `initialize` control handshake. It runs no inference and spends zero tokens;
 * empty setting sources and `--no-session-persistence` keep user hooks, plugins, MCP servers and session files out.
 */
export const CLAUDE_INIT_ARGS = [
  '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
  '--tools', '', '--setting-sources', '', '--strict-mcp-config', '--no-session-persistence',
] as const;

export interface ClaudeInitModel {
  value: string;
  resolvedModel?: string;
  displayName?: string;
  description?: string;
  supportsEffort?: boolean;
  supportedEffortLevels?: string[];
}

export type ClaudeInitParseResult =
  | { status: 'ignore' }
  | { status: 'error' }
  | { status: 'ok'; models: ClaudeInitModel[] };

function record(value: unknown): Record<string, unknown> | undefined {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
}

function trimmedString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const text = value.trim();
  return text || undefined;
}

/** Parses one stream-json line from Claude Code looking for the `initialize` `control_response`. */
export function parseClaudeInitModels(line: unknown, requestId?: string): ClaudeInitParseResult {
  const frame = record(line);
  if (frame?.type === 'result' && frame.is_error === true) return { status: 'error' };
  if (frame?.type !== 'control_response') return { status: 'ignore' };
  const response = record(frame.response);
  if (!response) return { status: 'ignore' };
  if (requestId !== undefined && typeof response.request_id === 'string' && response.request_id !== requestId) {
    return { status: 'ignore' };
  }
  if (response.subtype !== 'success') return { status: 'error' };
  const rawModels = record(response.response)?.models;
  if (!Array.isArray(rawModels)) return { status: 'error' };

  const seen = new Set<string>();
  const models: ClaudeInitModel[] = [];
  for (const item of rawModels) {
    const entry = record(item);
    const value = trimmedString(entry?.value);
    if (!entry || !value || seen.has(value)) continue;
    seen.add(value);
    const resolvedModel = trimmedString(entry.resolvedModel);
    const displayName = trimmedString(entry.displayName);
    const description = trimmedString(entry.description);
    const supportsEffort = typeof entry.supportsEffort === 'boolean' ? entry.supportsEffort : undefined;
    const supportedEffortLevels = Array.isArray(entry.supportedEffortLevels)
      ? entry.supportedEffortLevels.map(trimmedString).filter((level): level is string => level !== undefined)
      : undefined;
    models.push({
      value,
      ...(resolvedModel ? { resolvedModel } : {}),
      ...(displayName ? { displayName } : {}),
      ...(description ? { description } : {}),
      ...(supportsEffort !== undefined ? { supportsEffort } : {}),
      ...(supportedEffortLevels ? { supportedEffortLevels } : {}),
    });
  }
  return models.length ? { status: 'ok', models } : { status: 'error' };
}

function modelTitle(entry: ClaudeInitModel): string {
  const displayName = entry.displayName?.trim() ?? '';
  const description = entry.description?.trim() ?? '';
  const firstPart = description.split('·')[0]?.trim() ?? '';
  if (displayName && firstPart && firstPart.toLowerCase().startsWith(displayName.toLowerCase())) {
    const rest = firstPart.slice(displayName.length);
    if (description.includes('·') || /^\s+\d/.test(rest)) return firstPart;
  }
  return displayName || entry.resolvedModel?.trim() || entry.value;
}

function effortRestriction(entry: ClaudeInitModel | undefined, allowedEfforts: readonly string[]): ConfigOption['allowedValues'] | undefined {
  if (!entry) return undefined;
  if (entry.supportsEffort === false) return { effort: [''] };
  if (!Array.isArray(entry.supportedEffortLevels)) return undefined;
  const levels = [...new Set(entry.supportedEffortLevels.filter((level) => allowedEfforts.includes(level)))];
  return { effort: ['', ...levels] };
}

function defaultModelLabel(target: string): LocalizedText {
  if (!target) {
    return {
      default: '跟随 Claude Code 的默认',
      translations: {
        zh: '跟随 Claude Code 的默认',
        en: "Follow Claude Code's default",
      },
    };
  }
  return {
    default: `跟随 Claude Code 的默认（${target}）`,
    translations: {
      zh: `跟随 Claude Code 的默认（${target}）`,
      en: `Follow Claude Code's default (${target})`,
    },
  };
}

/**
 * Turns Claude Code's `initialize` model list into member form suggestions.
 * The `default` entry is folded into the empty `""` choice ("follow Claude Code's default") so members do not pass
 * `--model default` unnecessarily while still seeing which concrete model/version the default resolves to.
 */
export function claudeModelSuggestions(models: readonly ClaudeInitModel[], allowedEfforts: readonly string[]): ConfigOption[] {
  const defaultEntry = models.find((one) => one.value === 'default');
  const choices = models.filter((one) => one.value !== 'default');
  const defaultMatched = defaultEntry?.resolvedModel
    ? choices.find((one) => one.resolvedModel === defaultEntry.resolvedModel)
    : undefined;
  const defaultFirstPart = defaultEntry?.description?.includes('·')
    ? defaultEntry.description.split('·')[0]!.trim()
    : '';
  const defaultTarget = defaultMatched
    ? modelTitle(defaultMatched)
    : defaultEntry?.resolvedModel
      || (defaultFirstPart && !/^use the default\b/i.test(defaultFirstPart) ? defaultFirstPart : '');

  const defaultAllowed = effortRestriction(defaultEntry ?? defaultMatched, allowedEfforts);
  const suggestions: ConfigOption[] = [{
    value: '',
    label: defaultModelLabel(defaultTarget),
    ...(defaultEntry?.description ? { hint: defaultEntry.description } : {}),
    fill: modelWindowFill(),
    ...(defaultAllowed ? { allowedValues: defaultAllowed } : {}),
  }];

  for (const entry of choices) {
    const title = modelTitle(entry);
    const resolved = entry.resolvedModel?.trim();
    const bareValue = entry.value.replace(/\[[^\]]+\]$/, '');
    const showResolved = Boolean(
      resolved
      && resolved.toLowerCase() !== bareValue.toLowerCase()
      && !title.toLowerCase().includes(resolved.toLowerCase()),
    );
    const label = showResolved ? `${title} · ${resolved}` : title;
    const allowedValues = effortRestriction(entry, allowedEfforts);
    suggestions.push({
      value: entry.value,
      label,
      ...(entry.description ? { hint: entry.description } : {}),
      fill: modelWindowFill(),
      ...(allowedValues ? { allowedValues } : {}),
    });
  }
  return suggestions;
}

/** Queries the account's live model catalog via Claude Code's `stream-json` `initialize` control handshake. */
export async function probeClaudeModels(
  env?: NodeJS.ProcessEnv,
  opts: { command?: string; timeoutMs?: number } = {},
): Promise<ClaudeInitModel[]> {
  const [command, ...before] = commandLine(opts.command, 'claude');
  const timeoutMs = opts.timeoutMs ?? TIMEOUT_MS;
  const found = Promise.withResolvers<ClaudeInitModel[]>();
  let child: Child;
  try {
    child = startChild(command, [...before, ...CLAUDE_INIT_ARGS], {
      cwd: tmpdir(),
      env,
      onLine(text) {
        let line: unknown;
        try {
          line = JSON.parse(text);
        } catch {
          return;
        }
        const parsed = parseClaudeInitModels(line, INIT_REQUEST_ID);
        if (parsed.status === 'ok') found.resolve(parsed.models);
        else if (parsed.status === 'error') found.reject(new Error('Claude Code initialize failed'));
      },
    });
  } catch (error) {
    throw new Error('Claude Code failed to start', { cause: error });
  }
  const timer = setTimeout(() => found.reject(new Error('Claude Code initialize timed out')), timeoutMs);
  void child.exited.then(() => found.reject(new Error('Claude Code exited before initialize')));
  try {
    child.write(JSON.stringify({
      type: 'control_request',
      request_id: INIT_REQUEST_ID,
      request: { subtype: 'initialize' },
    }));
    return await found.promise;
  } finally {
    clearTimeout(timer);
    await child.stop();
  }
}
