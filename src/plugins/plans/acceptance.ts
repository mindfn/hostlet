import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { array, object } from 'hostlet/sdk';
import type { Schema } from 'hostlet/sdk';

/** Built-in plugin that serves the live console static files from disk. */
export const CONSOLE_PLUGIN = 'console';

const byName = (a: { name: string }, b: { name: string }) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);

/** Deterministic SHA-256 content digest of every regular file under a directory, independent of Git. */
export function directoryDigest(dir: string, length = 12): string | undefined {
  if (!existsSync(dir)) return undefined;
  const hash = createHash('sha256');
  let count = 0;
  const walk = (current: string, prefix: string) => {
    for (const ent of readdirSync(current, { withFileTypes: true }).sort(byName)) {
      if (ent.name === '.DS_Store') continue;
      const rel = prefix ? `${prefix}/${ent.name}` : ent.name;
      const full = join(current, ent.name);
      if (ent.isDirectory()) walk(full, rel);
      else if (ent.isFile()) {
        const content = readFileSync(full);
        hash.update(rel);
        hash.update('\0');
        hash.update(String(content.length));
        hash.update('\0');
        hash.update(content);
        hash.update('\0');
        count++;
      }
    }
  };
  try {
    walk(dir, '');
  } catch {
    return undefined;
  }
  return count ? hash.digest('hex').slice(0, length) : undefined;
}

/** Combine the live console static assets digest with the loaded console plugin digest when available. */
export function consoleVersion(assetsHash?: string, serverHash?: string): string | undefined {
  if (!assetsHash) return undefined;
  return serverHash ? `console@${serverHash}+${assetsHash}` : `assets@${assetsHash}`;
}

/** Fallback digest for an external plans plugin that does not sit beside the host's console/ folder. */
export async function fetchConsoleAssetsDigest(baseUrl: string, length = 12): Promise<string | undefined> {
  const signal = AbortSignal.timeout(3_000);
  try {
    const rootRes = await fetch(`${baseUrl}/`, { signal });
    if (!rootRes.ok) return undefined;
    const html = await rootRes.text();
    const paths = new Set<string>(['/theme/theme.json']);
    for (const match of html.matchAll(/\b(?:href|src)="(\/[^"?#]+)"/g)) paths.add(match[1]!);
    const ordered = [...paths].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const fetched = await Promise.all(ordered.map(async (path) => {
      const res = await fetch(`${baseUrl}${path}`, { signal });
      return res.ok ? [path, Buffer.from(await res.arrayBuffer())] as const : undefined;
    }));
    const hash = createHash('sha256');
    hash.update('/\0');
    hash.update(html);
    hash.update('\0');
    for (const entry of fetched) {
      if (!entry) continue;
      hash.update(entry[0]);
      hash.update('\0');
      hash.update(entry[1]);
      hash.update('\0');
    }
    return hash.digest('hex').slice(0, length);
  } catch {
    return undefined;
  }
}

/**
 * Acceptance items on a plan: what has to be seen to call it done, and who looks. `self` is ticked by whoever does the
 * work (tests, builds), `member` by another member reproducing it, `owner` only by the owner (core flows, preferences,
 * what needs the owner's own account). The flow through the whole feature is in the RFC's "主流程验收", not here.
 */
export const acceptanceBy = ['self', 'member', 'owner'] as const;
export const acceptanceStates = ['pending', 'passed', 'failed'] as const;
export type AcceptanceBy = typeof acceptanceBy[number];
export type AcceptanceState = typeof acceptanceStates[number];

/** Where a check was made: the host, the code it ran and the plugin version, and when and by whom. */
export interface AcceptanceEnv {
  host: string;
  commit?: string;
  /** The version of the component checked, when the item targets a plugin. */
  plugin?: string;
  /** The plugin checked, when the item targets one. */
  component?: string;
}
/** A deployment target: a host, and on it a plugin whose running version counts (the host's own code otherwise). */
export interface AcceptanceTarget {
  host: string;
  plugin?: string;
}
/** What runs now on this host: its address, its code's commit, and each started plugin's version. */
export interface Running {
  host: string;
  commit?: string;
  plugins: Record<string, string | undefined>;
  /** True when clean commit `older` is an ancestor of clean commit `newer` in the host repository. */
  isAncestor?: (older: string, newer: string) => boolean;
}
/** Where a check is made by default: this host, the target plugin's running version, or the host's code. */
export const runningFor = (running: Running, target?: AcceptanceTarget): AcceptanceEnv => ({
  host: running.host,
  ...(running.commit && target?.plugin !== CONSOLE_PLUGIN ? { commit: running.commit } : {}),
  ...(target?.plugin ? { component: target.plugin, ...(running.plugins[target.plugin] ? { plugin: running.plugins[target.plugin] } : {}) } : {}),
});
export interface Acceptance {
  id: string;
  /** Where to start: a page, a command, a topic. */
  entry: string;
  /** What to do there. */
  action: string;
  /** What should be seen. */
  result: string;
  by: AcceptanceBy;
  /**
   * Where it has to be seen, for a deployment item: the host whose running version counts. Without one, the item is
   * judged by what was checked (a build or tests at a commit).
   */
  target?: AcceptanceTarget;
  state: AcceptanceState;
  /** Material that goes with this item: links to messages, files, screenshots, logs. */
  evidence?: string[];
  checked?: AcceptanceEnv & { by: string; at: number; note?: string };
}

const text = { type: 'string' } as const;
export const acceptanceInput = {
  type: ['array', 'null'],
  items: object({
    id: { type: 'string', description: '已有验收项的编号；省略即新增' },
    entry: { type: 'string', description: '入口：从哪里进去（页面、命令、主题）' },
    action: { type: 'string', description: '动作：做什么' },
    result: { type: 'string', description: '可观察的结果：应该看到什么' },
    by: { type: 'string', enum: acceptanceBy, description: 'self 自验（测试、构建）；member 由另一位成员验；owner 机主验（核心流程、偏好、只能用机主账号的那一步）' },
    target: {
      ...object({
        host: { type: 'string', description: '宿主地址（试用阶段只支持本宿主）' },
        plugin: { type: 'string', description: '验的是这台宿主上的哪个插件（控制台前端静态资源/交互改动填 "console"，按实际下发的静态资源版本判定，刷新浏览器即生效，无需重启宿主）；省略即宿主自身核心代码（按启动提交判定）' },
      }, ['host']),
      description: '部署项的验收目标：目标宿主上实际在跑的版本才算数（console 按当前实际下发的控制台资源指纹判定，其他插件按当前运行的版本，省略 plugin 才按宿主启动提交判定）。省略即按受验的提交判断（构建、测试）',
    },
  }, ['entry', 'action', 'result', 'by']),
  description: '整体设置这条规划的验收项（替换现有列表，按编号保留已验结果，传 null 清空）。有机主验时先通过其余项并用 waiting 声明等机主，结项验收卡由机主通过结项或退回；RFC 不带验收章节，交机主验收时另写临时验收声明（statement）。',
} satisfies Schema;
export const checkInput = {
  ...object({
    id: { type: 'string', description: '验收项编号（acc_…）' },
    state: { type: 'string', enum: acceptanceStates, description: 'passed 通过 / failed 未通过 / pending 退回待验' },
    evidence: { type: 'array', items: text, description: '这一项的资料：消息、文件或截图地址，追加到已有资料' },
    note: { type: 'string', description: '一句话：看到了什么' },
    on: {
      ...object({ host: text, commit: text, plugin: text, component: text }, ['host']),
      description: '实际在哪验、什么版本（宿主或构建，及其提交或插件版本）；省略即本宿主当前运行的版本。部署项只有在目标宿主当前版本上通过才算数，别处的结果照实记成资料',
    },
  }, ['id', 'state']),
  description: '记录一项验收的结果，宿主记下验收环境（宿主、提交、插件版本、时间、验收人）。机主验的项只有机主能记为通过；成员验的项要由跟进成员以外的成员验。',
} satisfies Schema;
export const acceptanceOutput = array(object({
  id: text, entry: text, action: text, result: text,
  by: { type: 'string', enum: acceptanceBy }, target: object({ host: text, plugin: text }, ['host']), state: { type: 'string', enum: acceptanceStates },
  evidence: array(text),
  checked: object({ by: text, at: { type: 'number' }, host: text, commit: text, plugin: text, component: text, note: text }, ['by', 'at', 'host']),
  effective: { type: 'string', enum: acceptanceStates, description: '按验收目标判定后的有效状态：记为通过但不在目标宿主当前版本上的项为 pending' },
}, ['id', 'entry', 'action', 'result', 'by', 'state']));

type Item = Pick<Acceptance, 'entry' | 'action' | 'result' | 'by' | 'target'> & { id?: string };

/**
 * The new list, keeping what was checked for items that stayed the same; a changed criterion goes back to pending (the
 * caller notes it in the trail). A target can only be this host for now: it is the only running version that can be read.
 */
const sameTarget = (a?: AcceptanceTarget, b?: AcceptanceTarget) => a?.host === b?.host && a?.plugin === b?.plugin;
export function withAcceptance(current: readonly Acceptance[] = [], items: readonly Item[], newId: () => string, running?: Running): { items: Acceptance[]; changed: Acceptance[] } {
  const changed: Acceptance[] = [];
  const list = items.map((input) => {
    const entry = input.entry.trim(), action = input.action.trim(), result = input.result.trim();
    const host = input.target?.host.trim(), plugin = input.target?.plugin?.trim();
    const target = host ? { host, ...(plugin ? { plugin } : {}) } : undefined;
    if (!entry || !action || !result) throw new Error('每项验收都要写入口、动作和可观察的结果');
    if (target && running && target.host !== running.host) throw new Error(`部署目标试用阶段只支持本宿主（${running.host}）`);
    if (target?.plugin && running && !(target.plugin in running.plugins)) throw new Error(`本宿主没有在运行的插件：${target.plugin}`);
    const before = input.id ? current.find((item) => item.id === input.id) : undefined;
    if (input.id && !before) throw new Error(`没有这一项验收：${input.id}`);
    const same = before && before.entry === entry && before.action === action && before.result === result && before.by === input.by && sameTarget(before.target, target);
    if (same) return before;
    const item: Acceptance = { id: before?.id ?? newId(), entry, action, result, by: input.by, ...(target ? { target } : {}), state: 'pending',
      ...(before?.evidence?.length ? { evidence: before.evidence } : {}) };
    if (before) changed.push(item);
    return item;
  });
  return { items: list, changed };
}

/**
 * One item's result. The owner checks owner items; a member item is checked by a member other than the one following
 * the plan (or the owner); a self item by anyone working on it.
 */
export function checkAcceptance(
  items: readonly Acceptance[], input: { id: string; state: AcceptanceState; evidence?: string[]; note?: string; on?: AcceptanceEnv },
  who: { id: string; owner: boolean; assignee?: string }, running: Running, at = Date.now(),
): { items: Acceptance[]; item: Acceptance } {
  const before = items.find((item) => item.id === input.id);
  if (!before) throw new Error(`没有这一项验收：${input.id}`);
  if (input.state === 'passed' && before.by === 'owner' && !who.owner) throw new Error('机主验的项只有机主能记为通过');
  if (input.state === 'passed' && before.by === 'member' && !who.owner && who.id === who.assignee) throw new Error('成员验的项要由跟进成员以外的成员验');
  const evidence = [...new Set([...(before.evidence ?? []), ...(input.evidence ?? []).map((one) => one.trim()).filter(Boolean)])];
  const note = input.note?.trim();
  const item: Acceptance = {
    ...before, state: input.state, ...(evidence.length ? { evidence } : {}),
    ...(input.state === 'pending' ? { checked: undefined } : { checked: { by: who.id, at, ...(input.on ?? runningFor(running, before.target)), ...(note ? { note } : {}) } }),
  };
  if (!item.checked) delete item.checked;
  return { items: items.map((one) => one.id === item.id ? item : one), item };
}

/**
 * Whether an item counts as passed: a deployment item counts when passed on its target host at the version that host
 * runs now — or, for clean Git commit versions (host core or built-in plugins `host@<sha>`), at an ancestor commit
 * already contained in the running clean commit. Passes from another host, dirty trees, rollbacks, diverged branches,
 * stopped plugins, or updated external/console assets stay pending. Any item without a target counts when passed.
 */
const CLEAN_COMMIT = /^[0-9a-f]{7,40}$/;
const cleanCommit = (version?: string, prefixed = false): string | undefined => {
  if (!version) return undefined;
  const raw = prefixed ? (version.startsWith('host@') ? version.slice(5) : undefined) : version;
  return raw && CLEAN_COMMIT.test(raw) ? raw : undefined;
};
const matchesVersion = (checked: string | undefined, active: string | undefined, running: Running, prefixed = false): boolean => {
  if (!checked || !active) return false;
  if (checked === active) return true;
  const older = cleanCommit(checked, prefixed), newer = cleanCommit(active, prefixed);
  return !!older && !!newer && !!running.isAncestor?.(older, newer);
};
const current = (item: Acceptance, running: Running) => {
  const target = item.target, checked = item.checked;
  if (!target) return true;
  if (!checked || target.host !== running.host || checked.host !== running.host) return false;
  // A plugin that is not running, or whose version cannot be known, cannot be verified: the item stays pending.
  if (target.plugin) return checked.component === target.plugin && matchesVersion(checked.plugin, running.plugins[target.plugin], running, true);
  return matchesVersion(checked.commit, running.commit, running, false);
};
export const counts = (item: Acceptance, running: Running) => item.state === 'passed' && current(item, running);
/** What an item stands at here: its state, except that a pass which does not count here is pending. */
export const effective = (item: Acceptance, running: Running): AcceptanceState => item.state === 'passed' && !counts(item, running) ? 'pending' : item.state;
export const unmet = (items: readonly Acceptance[] = [], running?: Running) => items.filter((item) => running ? !counts(item, running) : item.state !== 'passed');

/**
 * The owner's items are the owner's: a member may add items, but may not drop an owner item, change what it asks or
 * who checks it.
 */
export function guardOwnerItems(before: readonly Acceptance[] = [], after: readonly Acceptance[], owner: boolean) {
  if (owner) return;
  for (const item of before.filter((one) => one.by === 'owner')) {
    const kept = after.find((one) => one.id === item.id);
    if (!kept || kept.by !== 'owner' || kept.entry !== item.entry || kept.action !== item.action || kept.result !== item.result || !sameTarget(kept.target, item.target)) {
      throw new Error('机主验的项只有机主能删除或修改');
    }
  }
}

/**
 * Deployment items on this host whose pass was on another version than the target runs now (the plugin's version, or the
 * host's code): they go back to pending, whoever checked them. Items without a target stay.
 */
export function staleChecks(items: readonly Acceptance[] = [], running: Running): Acceptance[] {
  return items.filter((item) => item.state === 'passed' && item.target?.host === running.host && item.checked?.host === running.host && !current(item, running));
}

const BY_LABEL: Record<AcceptanceBy, string> = { self: '自验', member: '成员验', owner: '机主验' };
const STATE_LABEL: Record<AcceptanceState, string> = { pending: '待验', passed: '通过', failed: '未通过' };
export const targetText = (target: AcceptanceTarget) => `${target.host}${target.plugin ? ` 的 ${target.plugin}` : ''}`;
export const acceptanceLine = (item: Acceptance, running?: Running) =>
  `[${BY_LABEL[item.by]}·${STATE_LABEL[running ? effective(item, running) : item.state]}] ${item.entry} → ${item.action} → ${item.result}${item.target ? `（在 ${targetText(item.target)} 当前版本上验）` : ''}（${item.id}）`;
