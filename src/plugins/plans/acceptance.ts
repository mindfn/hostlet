import type { Step } from './index.ts';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { array, object, OWNER_ID } from 'hostlet/sdk';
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

const statDigestCache = new Map<string, { fingerprint: string; digest: string | undefined }>();
const STAT_FRESH_GUARD_NS = 2_000_000_000n;

/**
 * Stat-fingerprinted content digest for read paths when no watcher is active: avoids reading and SHA-256 hashing every
 * static asset on repeated reads while falling back to full hashing whenever any file's stat signature changed or was
 * touched within the last 2 seconds (protecting coarse-timestamp filesystems).
 */
export function directoryDigestCached(dir: string, length = 12): string | undefined {
  if (!existsSync(dir)) {
    statDigestCache.delete(`${dir}\0${length}`);
    return undefined;
  }
  const nowNs = BigInt(Date.now()) * 1_000_000n;
  const parts: string[] = [];
  let recent = false;
  let count = 0;
  const walk = (current: string, prefix: string) => {
    for (const ent of readdirSync(current, { withFileTypes: true }).sort(byName)) {
      if (ent.name === '.DS_Store') continue;
      const rel = prefix ? `${prefix}/${ent.name}` : ent.name;
      const full = join(current, ent.name);
      if (ent.isDirectory()) walk(full, rel);
      else if (ent.isFile()) {
        const st = statSync(full, { bigint: true });
        if (nowNs - st.mtimeNs < STAT_FRESH_GUARD_NS || nowNs - st.ctimeNs < STAT_FRESH_GUARD_NS) recent = true;
        parts.push(`${rel}\0${st.size}\0${st.mtimeNs}\0${st.ctimeNs}\0${st.ino}`);
        count++;
      }
    }
  };
  try {
    walk(dir, '');
  } catch {
    return undefined;
  }
  const key = `${dir}\0${length}`;
  if (!count) {
    statDigestCache.set(key, { fingerprint: '', digest: undefined });
    return undefined;
  }
  const fingerprint = parts.join('\n');
  if (!recent) {
    const cached = statDigestCache.get(key);
    if (cached && cached.fingerprint === fingerprint) return cached.digest;
  }
  const digest = directoryDigest(dir, length);
  if (statDigestCache.size >= 32) statDigestCache.clear();
  statDigestCache.set(key, { fingerprint, digest });
  return digest;
}

/** Async equivalent of `directoryDigest`, avoiding event-loop stalls on background/startup reads. */
export async function directoryDigestAsync(dir: string, length = 12): Promise<string | undefined> {
  if (!existsSync(dir)) return undefined;
  const hash = createHash('sha256');
  let count = 0;
  const walk = async (current: string, prefix: string) => {
    const entries = (await readdir(current, { withFileTypes: true })).sort(byName);
    for (const ent of entries) {
      if (ent.name === '.DS_Store') continue;
      const rel = prefix ? `${prefix}/${ent.name}` : ent.name;
      const full = join(current, ent.name);
      if (ent.isDirectory()) await walk(full, rel);
      else if (ent.isFile()) {
        const content = await readFile(full);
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
    await walk(dir, '');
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
  /** Host commit or package build ID. Only clean Git commits support ancestry. */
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
/** What runs now on this host: its address, startup revision and each started plugin's version. */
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

/** The check event identifies its item and the entries it attested in the item's append-only evidence list. */
export interface CheckReceipt {
  item: string;
  previousEvidence: number;
  evidence: number[];
}

/** Project material from actual checks. The ledger, receipts and original documents each keep their own audience. */
export function visibleAcceptance(items: Acceptance[], trail: Step[], running: Running,
  permits: (where: string) => boolean, visibleEvidence: (value: string) => boolean) {
  const checks = trail.filter((s) => s.what === 'checked');
  const unlinked = checks.filter((s) => !s.check);
  const canRead = (s: Step) => !s.where || permits(s.where);
  return items.map((item) => {
    const { evidence: recorded, checked, ...criterion } = item;
    const receipts = checks.filter((s) => s.check?.item === item.id);
    const seen = new Set(receipts.filter(canRead).flatMap((s) => s.check!.evidence));
    // A book may contain material with no per-check attribution. It is safe to retain it when all its
    // possible receipts are visible. Later checks cannot publish or conceal that original text by accident.
    const unlinkedCount = receipts[0]?.check?.previousEvidence ?? recorded?.length ?? 0;
    const inherited = unlinkedCount > 0 && unlinked.every(canRead);
    const evidence = recorded?.filter((value, i) => (seen.has(i) || (i < unlinkedCount && inherited)) && visibleEvidence(value));
    let metadata = checked;
    if (checked?.note) {
      const origin = receipts.findLast((s) => s.at === checked.at && s.by === checked.by);
      const permitted = origin ? canRead(origin) : unlinked.filter((s) => s.by === checked.by && s.at <= checked.at).every(canRead);
      if (!permitted) {
        const { note, ...stamp } = checked;
        metadata = stamp;
      }
    }
    return { ...criterion, ...(evidence?.length ? { evidence } : {}), ...(metadata ? { checked: metadata } : {}), effective: effective(item, running) };
  });
}

const text = { type: 'string' } as const;
const acceptanceFields = {
  entry: { type: 'string', description: '入口（页面、命令、主题）' },
  action: { type: 'string', description: '做什么' },
  result: { type: 'string', description: '应看到什么' },
  by: { type: 'string', enum: acceptanceBy, description: 'self 自验 / member 他人验 / owner 机主验' },
  target: {
    ...object({
      host: { type: 'string', description: '宿主地址（只支持本宿主）' },
      plugin: { type: 'string', description: '受验插件，控制台前端填 console；省略即宿主核心' },
    }, ['host']),
    description: '部署项：在哪台宿主按当前运行版本验；省略按受验提交判断',
  },
} satisfies Record<string, Schema>;
export const acceptanceInput = {
  type: ['array', 'null'],
  items: object({
    id: { type: 'string', description: '已有验收项的编号，带上即保留该项已验结果；省略即新增' },
    ...acceptanceFields,
  }, ['entry', 'action', 'result', 'by']),
  description: '整组设置验收项：替换现有列表，null 清空。仅部署验收需要；轻量事项留空，只走 note/start/done。有机主验时先通过其余项并用 waiting 声明等机主，由结项验收卡验收',
} satisfies Schema;
export const checkInput = {
  ...object({
    id: { type: 'string', description: '验收项编号（acc_…）' },
    state: { type: 'string', enum: acceptanceStates, description: 'passed / failed / pending（退回待验）' },
    evidence: { type: 'array', items: text, description: '资料地址（消息、文件、截图），追加到已有资料' },
    note: { type: 'string', description: '一句话：看到了什么' },
    on: {
      ...object({ host: text, commit: text, plugin: text, component: text }, ['host']),
      description: '在哪验、什么版本；省略即自动取目标当前运行版本（推荐）；手填与目标当前版本不符会报错并给出期望值',
    },
  }, ['id', 'state']),
  description: '记录一项验收结果。机主验的项只有机主能记通过；成员验的项要由跟进成员以外的成员验',
} satisfies Schema;
export const acceptanceOutput = array(object({
  id: text, entry: text, action: text, result: text,
  by: { type: 'string', enum: acceptanceBy }, target: object({ host: text, plugin: text }, ['host']), state: { type: 'string', enum: acceptanceStates },
  evidence: array(text),
  checked: object({ by: { ...text, member: true }, at: { type: 'number' }, host: text, commit: text, plugin: text, component: text, note: text }, ['by', 'at', 'host']),
  effective: { type: 'string', enum: acceptanceStates, description: '按验收目标判定后的有效状态：记为通过但不在目标宿主当前版本上的项为 pending' },
}, ['id', 'entry', 'action', 'result', 'by', 'state']));

type Item = Pick<Acceptance, 'entry' | 'action' | 'result' | 'by' | 'target'> & { id?: string };

/**
 * The new list, keeping what was checked for items that stayed the same; a changed criterion goes back to pending (the
 * caller notes it in the trail). A target can only be this host for now: it is the only running version that can be read.
 */
const sameTarget = (a?: AcceptanceTarget, b?: AcceptanceTarget) => a?.host === b?.host && a?.plugin === b?.plugin;
/** The trimmed target, or undefined; a target can only be this host for now: it is the only running version that can be read. */
const checkedTarget = (raw: AcceptanceTarget | undefined, running?: Running): AcceptanceTarget | undefined => {
  const host = raw?.host.trim(), plugin = raw?.plugin?.trim();
  const target = host ? { host, ...(plugin ? { plugin } : {}) } : undefined;
  if (target && running && target.host !== running.host) throw new Error(`部署目标试用阶段只支持本宿主（${running.host}）`);
  if (target?.plugin && running && !(target.plugin in running.plugins)) throw new Error(`本宿主没有在运行的插件：${target.plugin}`);
  return target;
};
export function withAcceptance(current: readonly Acceptance[] = [], items: readonly Item[], newId: () => string, running?: Running): { items: Acceptance[]; changed: Acceptance[] } {
  const changed: Acceptance[] = [];
  const list = items.map((input) => {
    const entry = input.entry.trim(), action = input.action.trim(), result = input.result.trim();
    const target = checkedTarget(input.target, running);
    if (!entry || !action || !result) throw new Error('每项验收都要写入口、动作和可观察的结果');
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
): { items: Acceptance[]; item: Acceptance; receipt: CheckReceipt } {
  const before = items.find((item) => item.id === input.id);
  if (!before) throw new Error(`没有这一项验收：${input.id}`);
  if (input.state === 'passed' && before.by === 'owner' && !who.owner) throw new Error('机主验的项只有机主能记为通过');
  if (input.state === 'passed' && before.by === 'member' && !who.owner && who.id === who.assignee) throw new Error('成员验的项要由跟进成员以外的成员验');
  if (!who.owner && ownerPassed(before)) throw new Error(OWNER_PASSED_GUARD);
  const positions = new Map((before.evidence ?? []).map((value, index) => [value, index]));
  const previousEvidence = positions.size;
  const submitted = new Set<number>();
  for (const value of input.evidence ?? []) {
    const text = value.trim();
    if (!text) continue;
    if (!positions.has(text)) positions.set(text, positions.size);
    submitted.add(positions.get(text)!);
  }
  const evidence = [...positions.keys()];
  const note = input.note?.trim();
  const item: Acceptance = {
    ...before, state: input.state, ...(evidence.length ? { evidence } : {}),
    ...(input.state === 'pending' ? { checked: undefined } : { checked: { by: who.id, at, ...(input.on ?? runningFor(running, before.target)), ...(note ? { note } : {}) } }),
  };
  if (!item.checked) delete item.checked;
  if (input.state !== 'pending' && before.target && input.on && !current(item, running)) {
    throw new Error(`验收环境与 ${targetText(before.target)} 当前运行版本不符。期望 on 为 ${JSON.stringify(runningFor(running, before.target))}；省略 on 会自动填写。在别处验的结果请写进 evidence 或 note`);
  }
  return { items: items.map((one) => one.id === item.id ? item : one), item,
    receipt: { item: item.id, previousEvidence, evidence: [...submitted] } };
}

/**
 * Whether an item counts as passed: a deployment item counts when passed on its target host at the version that host
 * runs now — or, for clean Git commit versions (host core or built-in plugins `host@<sha>`), at an ancestor commit
 * already contained in the running clean commit. Passes from another host, dirty trees, rollbacks, diverged branches,
 * stopped plugins, or updated external/console assets stay pending. Any item without a target counts when passed.
 */
export const CLEAN_COMMIT = /^[0-9a-f]{7,40}$/;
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
 * An owner item the owner has passed stays protected even when a stale deployment version sends it back to pending:
 * the automatic reset keeps the check record, so the pass is still the owner's. Owner-failed means the owner has
 * un-passed it and the item is in play again.
 */
export const ownerPassed = (item: Acceptance) => item.by === 'owner' && item.checked?.by === OWNER_ID && item.state !== 'failed';
/** Shared wording: editing the list and recording a check result guard the same owner pass. */
export const OWNER_PASSED_GUARD = '机主已验通过的项只有机主能改动';

/**
 * The owner's items are the owner's: a member who does not follow the plan may not drop an owner item, change what it
 * asks or who checks it. The follower may correct or drop an owner item the owner has not passed — the trail says who
 * did, so the owner can audit — but not one the owner passed.
 */
export function guardOwnerItems(before: readonly Acceptance[] = [], after: readonly Acceptance[], who: { owner: boolean; follower: boolean }) {
  if (who.owner) return;
  for (const item of before.filter((one) => one.by === 'owner')) {
    const kept = after.find((one) => one.id === item.id);
    const touched = !kept || kept.by !== 'owner' || kept.entry !== item.entry || kept.action !== item.action || kept.result !== item.result || !sameTarget(kept.target, item.target);
    if (!touched) continue;
    if (!who.follower) throw new Error('机主验的项只有机主能删除或修改');
    if (ownerPassed(item)) throw new Error(OWNER_PASSED_GUARD);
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
