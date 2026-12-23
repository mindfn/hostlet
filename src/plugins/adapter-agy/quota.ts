import { readFile, writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { atLeast, cliVersion } from './version.ts';
import { agyAccountArgs, agyCommandTimeoutMs, runAgy, type AgyCommand } from './command.ts';
import { commandLine, quotaEnvironment } from '@hostlet/adapter-kit';
import type { QuotaContext, QuotaWindow, TempDirectory } from 'hostlet/sdk';

const unavailable = 'Gemini 暂时无法读取账号额度';
const minimumVersion = [1, 1, 11] as const;
// The 1.5.8 release notes document --settings taking a file. Older clients can advertise it in --help.
const documentedSettingsVersion = [1, 5, 8] as const;
const incompatibleOptions = new Set([
  '--', '--disable-slash-commands',
  '-p', '--print', '--prompt', '-i', '--prompt-interactive',
  '-c', '--continue', '-r', '--conversation', '--resume',
  '--input-format', '--output-format', '--json-schema', '--remote-control', '--new-project',
]);

const isSettingsArg = (arg: string) => /^--?settings(?:=|$)/.test(arg);

async function memberSettings(prefix: string[]) {
  const index = prefix.findIndex(isSettingsArg);
  if (index === -1) return { index, count: 0, values: {} };
  const arg = prefix[index];
  const equals = arg.indexOf('=');
  const count = equals === -1 ? 2 : 1;
  const value = equals === -1 ? prefix[index + 1] : arg.slice(equals + 1);
  if (!value || prefix.slice(index + 1).some(isSettingsArg)) return;
  try {
    // A relative file would resolve against the quota probe's cwd instead of the member session's cwd.
    const json = isAbsolute(value) ? await readFile(value, 'utf8') : value;
    const values: unknown = JSON.parse(json.replace(/^\uFEFF/, ''));
    if (values && typeof values === 'object' && !Array.isArray(values)) return { index, count, values };
  } catch {
    // Unreadable or unrecognized settings cannot be replaced with the default account's settings.
  }
}

interface UsageBucket {
  window?: unknown;
  name?: unknown;
  id?: unknown;
  remaining_fraction?: unknown;
  reset_time?: unknown;
}

interface UsageResponse {
  num_turns?: unknown;
  status?: unknown;
  command?: { name?: unknown; data?: { groups?: { name?: unknown; description?: unknown; buckets?: UsageBucket[] }[] } };
}

const nonBlank = (value: unknown) => typeof value === 'string' && value.trim() ? value : undefined;

/** Each group's windows and the model names its description lists ("Models within this group: A, B"). */
function quotaGroups(stdout: string): { windows: QuotaWindow[]; names: string[] }[] {
  let response: UsageResponse | null;
  try {
    response = JSON.parse(stdout);
  } catch {
    throw new Error(unavailable);
  }
  if (response?.num_turns !== 0 || response.command?.name !== 'usage' || (response.status !== undefined && response.status !== 'SUCCESS')) {
    throw new Error(unavailable);
  }
  const groups = response.command.data?.groups;
  if (!Array.isArray(groups)) throw new Error(unavailable);

  const result: { windows: QuotaWindow[]; names: string[] }[] = [];
  for (const group of groups) {
    const groupName = nonBlank(group?.name);
    if (!groupName || !Array.isArray(group.buckets)) throw new Error(unavailable);
    const listed = typeof group.description === 'string' ? /:\s*(.+)$/s.exec(group.description)?.[1] : undefined;
    const windows: QuotaWindow[] = [];
    result.push({ windows, names: listed ? listed.split(',').map((name) => name.trim()).filter(Boolean) : [] });
    for (const bucket of group.buckets) {
      const window = nonBlank(bucket?.window);
      let name = window ?? nonBlank(bucket?.name) ?? nonBlank(bucket?.id);
      if (window === '5h') name = '5 小时';
      if (window === 'weekly') name = '每周';
      if (!name) throw new Error(unavailable);

      const quota: QuotaWindow = { label: `${groupName} · ${name}` };
      const fraction = bucket.remaining_fraction;
      if (typeof fraction === 'number' && fraction >= 0 && fraction <= 1) {
        quota.usedPercent = Math.min(100, Math.max(0, Math.round((1 - fraction) * 100)));
      }
      const resetsAt = typeof bucket.reset_time === 'string' ? Date.parse(bucket.reset_time) : NaN;
      if (Number.isFinite(resetsAt)) quota.resetsAt = resetsAt;
      windows.push(quota);
    }
  }
  return result;
}

/**
 * Tag each group's windows with the model ids it covers, from `agy models` ("<id>\t<name>" lines). A group lists base
 * names ("Gemini Neon") while the catalog lists each effort ("gemini-4-neon-high\tGemini Neon (High)"); members and
 * turns use the base id, so it is listed too. A group that matches nothing stays account-wide.
 */
function withModels(groups: { windows: QuotaWindow[]; names: string[] }[], catalog: string): QuotaWindow[] {
  const entries = catalog.split('\n').map((line) => line.split('\t')).filter((parts) => parts.length === 2)
    .map(([id, name]) => ({ id: id!.trim(), name: name!.trim() })).filter((one) => one.id && one.name);
  return groups.flatMap(({ windows, names }) => {
    const ids = new Set<string>();
    for (const { id, name } of entries) {
      if (names.includes(name)) ids.add(id);
      const effort = / \(([^)]+)\)$/.exec(name);
      if (!effort || !names.includes(name.slice(0, effort.index))) continue;
      ids.add(id);
      const suffix = '-' + effort[1]!.toLowerCase();
      if (id.endsWith(suffix)) ids.add(id.slice(0, -suffix.length));
    }
    const models = [...ids].sort();
    return models.length ? windows.map((window) => ({ ...window, models })) : windows;
  });
}

async function readQuota([command, ...prefix]: AgyCommand, timeoutMs: number, temporary: (purpose: string) => TempDirectory, env?: NodeJS.ProcessEnv): Promise<QuotaWindow[]> {
  const settings = await memberSettings(prefix);
  if (!settings) return [];
  const quotaUnavailable = () => { throw new Error(unavailable); };
  let temp: TempDirectory;
  try {
    temp = temporary('agy-settings');
  } catch {
    throw new Error(unavailable);
  }
  try {
    // Keep member settings off argv. A per-invocation override also wins over the saved preference.
    const file = join(temp.path, 'settings.json');
    const values = { ...settings.values, disableSlashCommands: false };
    await writeFile(file, JSON.stringify(values), { mode: 0o600 }).catch(quotaUnavailable);
    if (settings.index !== -1) prefix.splice(settings.index, settings.count, '--settings', file);
    const target: AgyCommand = [command, ...prefix];
    const run = (args: string[]) => runAgy(target, args, timeoutMs, temp, env).catch(quotaUnavailable);

    const version = await run(['--version']);
    if (version.code !== 0) throw new Error(unavailable);
    const parsed = cliVersion(version.stdout);
    if (!parsed || !atLeast(parsed, minimumVersion)) throw new Error(`Gemini CLI 需要 ${minimumVersion.join('.')} 或更高版本才能读取账号额度`);
    if (!atLeast(parsed, documentedSettingsVersion)) {
      const help = await run(['--help']);
      if (help.code !== 0 || !/^[ \t]*--settings[ \t]+[^\r\n]*\b(?:file|path)\b/im.test(help.stdout)) return [];
    }

    const args = ['-p', '/usage', '--output-format', 'json'];
    if (settings.index === -1) args.unshift('--settings', file);
    const usage = await run(args);
    if (usage.code === 2) return [];
    if (usage.code !== 0) throw new Error(unavailable);
    const groups = quotaGroups(usage.stdout);
    if (!groups.some((group) => group.names.length)) return groups.flatMap((group) => group.windows);
    // Which models share a pool is the client's own fact; without its catalog every window limits the whole account.
    const catalog = await runAgy(target, ['models'], timeoutMs, temp, env).catch(() => undefined);
    return withModels(groups, catalog?.code === 0 ? catalog.stdout : '');
  } finally {
    try { temp.release(); } catch { quotaUnavailable(); }
  }
}

// `agy -p /usage` takes about 8.5 s against the service (measured 2026-11-29 on 1.5.16).
export const agyQuotaOptionsKey = (options: Record<string, unknown>) => commandLine(options.command, 'agy acp');

export function createAgyQuota(temporary: (purpose: string) => TempDirectory, timeoutMs = agyCommandTimeoutMs) {
  return async function quota(ctx?: QuotaContext): Promise<QuotaWindow[]> {
    if (ctx?.key) return [];
    const [command, ...args] = agyQuotaOptionsKey(ctx?.options ?? {});
    if (args.length && args.at(-1) !== 'acp') return [];
    if (args.some((arg) => {
      const flag = arg.split('=', 1)[0];
      return incompatibleOptions.has(flag) || (flag.startsWith('-') && incompatibleOptions.has(`-${flag}`));
    })) return [];
    const target: AgyCommand = [command, ...args.slice(0, -1), ...agyAccountArgs(ctx?.env)];
    return readQuota(target, timeoutMs, temporary, quotaEnvironment(ctx));
  };
}
