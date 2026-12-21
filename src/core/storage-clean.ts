import type { AccountStorageEntry, StorageCategory, TopicCleanupEntry } from '../sdk/contracts.ts';
import type { Services } from '../runtime/runtime.ts';
import { HttpError } from './entry.ts';
import type { Home } from './home.ts';
import { ljoin, ltext, type LText } from './i18n.ts';
import type { Notices } from './notices.ts';
import { cleanBackups, topicCleanupPreview, type BackupSnapshot, type Reclaimable, type StorageReport, type TopicStorageRow } from './storage-inventory.ts';
import type { Topic } from './types.ts';
import { errorText, log, newId } from './util.ts';

export type ManagedStorageKind = 'tmp' | 'cache' | 'logs';
export type StorageCleanKind = 'area' | 'topics' | 'topic' | 'backups' | 'accounts';
export type StorageCleanStatus = 'running' | 'cancelling' | 'done' | 'cancelled' | 'failed';
export type StorageCleanPhase = 'verifying' | 'cleaning' | 'done' | 'cancelled' | 'failed';

export interface StorageCleanTotals {
  units: number;
  files: number;
  bytes: number;
}

export interface StorageCleanJob {
  id: string;
  kind: StorageCleanKind;
  status: StorageCleanStatus;
  phase: StorageCleanPhase;
  startedAt: number;
  finishedAt?: number;
  percent: number;
  total: StorageCleanTotals;
  done: StorageCleanTotals;
  remaining: StorageCleanTotals;
  skipped: number;
  skippedTopics: number;
  failed: number;
  current?: string;
  error?: { status: number; message: string };
}

export interface StorageCleanInput {
  area?: ManagedStorageKind;
  revision?: string;
  topics?: readonly { topicId: string; category: StorageCategory; revision: string }[];
  topicId?: string;
  items?: readonly { resource: string; version: string }[];
  backups?: readonly { name: string; version: string }[];
  accounts?: readonly { accountId: string; items: readonly { path: string; version: string }[] }[];
}

declare module '../runtime/runtime.ts' {
  interface Events {
    'storage.clean.changed': StorageCleanJob;
  }
}

type InventoryReport = StorageReport;

const CHANGED_MESSAGE = '可清理项已变化，请重新盘点后确认。';
const BUSY_MESSAGE = '已有存储清理任务正在进行中。';
const THROTTLE_MS = 120;

const emptyTotals = (): StorageCleanTotals => ({ units: 0, files: 0, bytes: 0 });
const cloneTotals = (t: StorageCleanTotals): StorageCleanTotals => ({ units: t.units, files: t.files, bytes: t.bytes });

function addTotals(target: StorageCleanTotals, delta: StorageCleanTotals) {
  target.units += delta.units;
  target.files += delta.files;
  target.bytes += delta.bytes;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = bytes / 1024;
  let index = 0;
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024;
    index += 1;
  }
  return `${value >= 100 ? value.toFixed(0) : value.toFixed(1)} ${units[index]}`;
}

interface InventoryCache {
  areas: Map<string, StorageCleanTotals>;
  topicCats: Map<string, StorageCleanTotals>;
  topicItems: Map<string, StorageCleanTotals>;
  backups: Map<string, StorageCleanTotals>;
  accountItems: Map<string, StorageCleanTotals>;
  accountNames: Map<string, string>;
}

function emptyCache(): InventoryCache {
  return {
    areas: new Map(),
    topicCats: new Map(),
    topicItems: new Map(),
    backups: new Map(),
    accountItems: new Map(),
    accountNames: new Map(),
  };
}

function addCacheKinds(target: InventoryCache, kinds: ReadonlyMap<string, Reclaimable> | Record<string, Reclaimable>) {
  const entries = kinds instanceof Map ? kinds.entries() : Object.entries(kinds);
  for (const [kind, info] of entries) {
    if (info.revision) target.areas.set(`${kind}\n${info.revision}`, { units: info.units ?? info.files, files: info.files, bytes: info.bytes });
  }
}

function addTopicToCache(target: InventoryCache, row: TopicStorageRow) {
  for (const [cat, info] of Object.entries(row.categories) as [string, Reclaimable][]) {
    if (info.revision) {
      target.topicCats.set(`${row.id}\n${cat}\n${info.revision}`, { units: info.units ?? info.files, files: info.files, bytes: info.bytes });
    }
  }
  for (const item of row.items) {
    target.topicItems.set(`${row.id}\n${item.resource}\n${item.version}`, { units: 1, files: item.files, bytes: item.bytes });
  }
}

function addBackupsToCache(target: InventoryCache, items: readonly BackupSnapshot[]) {
  for (const snap of items) {
    target.backups.set(`${snap.name}\n${snap.version}`, { units: 1, files: snap.files, bytes: snap.bytes });
  }
}

function addAccountToCache(target: InventoryCache, account: AccountStorageEntry) {
  target.accountNames.set(account.accountId, account.name);
  for (const item of account.items) {
    target.accountItems.set(`${account.accountId}\n${item.path}\n${item.version}`, { units: 1, files: item.files, bytes: item.bytes });
  }
}

function indexInventory(report: InventoryReport): InventoryCache {
  const out = emptyCache();
  addCacheKinds(out, report.categories.cache.kinds);
  for (const row of report.topics) addTopicToCache(out, row);
  addBackupsToCache(out, report.categories.backups.items);
  for (const account of report.accounts as readonly AccountStorageEntry[]) addAccountToCache(out, account);
  return out;
}

export interface StorageCleanDeps {
  home: Home;
  topics: { get(id: string): Topic | undefined };
  notices: Notices;
  topicResources: () => Services['storage.topicResources'] | undefined;
  accountStorage: () => Services['storage.accounts'] | undefined;
  cleanArea: (
    kind: ManagedStorageKind,
    revision: string,
    options?: {
      signal?: AbortSignal;
      onPlan?: (plan: StorageCleanTotals) => void;
      onProgress?: (step: { outcome: 'removed' | 'failed'; name: string; files: number; bytes: number }) => void;
    },
  ) => Promise<{ removed: string[]; failed: string[]; cancelled?: boolean }>;
  emit: (job: StorageCleanJob) => void;
}

type ValidatedPlan =
  | { kind: 'area'; area: ManagedStorageKind; revision: string }
  | { kind: 'topics'; picked: readonly { topicId: string; category: StorageCategory; revision: string }[] }
  | { kind: 'topic'; topicId: string; items: readonly { resource: string; version: string }[] }
  | { kind: 'backups'; backups: readonly { name: string; version: string }[] }
  | { kind: 'accounts'; accounts: readonly { accountId: string; items: readonly { path: string; version: string }[] }[] };

function validateInput(input: StorageCleanInput): ValidatedPlan {
  if (input.backups !== undefined) {
    if (!input.backups.length) throw new HttpError(400, '请指定要删除的备份。');
    return { kind: 'backups', backups: input.backups };
  }
  if (input.accounts !== undefined) {
    if (!input.accounts.length || input.accounts.some((a) => !a.items.length)) {
      throw new HttpError(400, '请指定要清理的账号目录项。');
    }
    return { kind: 'accounts', accounts: input.accounts };
  }
  if (input.area !== undefined) {
    if (input.revision === undefined) throw new HttpError(400, '清理宿主目录需要本次盘点的 revision。');
    return { kind: 'area', area: input.area, revision: input.revision };
  }
  if (input.topicId !== undefined && input.items?.length) {
    return { kind: 'topic', topicId: input.topicId, items: input.items };
  }
  if (input.topics?.length) {
    return { kind: 'topics', picked: input.topics };
  }
  throw new HttpError(400, '请指定要清理的宿主目录或主题范围。');
}

function isRunning(job: StorageCleanJob | null): boolean {
  return job !== null && (job.status === 'running' || job.status === 'cancelling');
}

function cloneJob(job: StorageCleanJob): StorageCleanJob {
  return {
    ...job,
    total: cloneTotals(job.total),
    done: cloneTotals(job.done),
    remaining: cloneTotals(job.remaining),
    ...(job.error ? { error: { ...job.error } } : {}),
  };
}

/**
 * Host-managed background storage cleanup coordinator.
 * Runs at most one cleanup job at a time, reports unit-level progress via SSE,
 * stops safely at unit boundaries when cancelled, and posts a completion notice.
 */
export function createStorageCleanManager(deps: StorageCleanDeps) {
  let latest: StorageCleanJob | null = null;
  let controller: AbortController | null = null;
  let cache: InventoryCache | null = null;
  let lastEmitAt = 0;
  let pendingTimer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;

  const clearTimer = () => {
    if (pendingTimer !== undefined) {
      clearTimeout(pendingTimer);
      pendingTimer = undefined;
    }
  };

  const publish = (force = false) => {
    if (disposed || !latest) return;
    if (force) {
      clearTimer();
      lastEmitAt = Date.now();
      deps.emit(cloneJob(latest));
      return;
    }
    const now = Date.now();
    const wait = THROTTLE_MS - (now - lastEmitAt);
    if (wait <= 0) {
      clearTimer();
      lastEmitAt = now;
      deps.emit(cloneJob(latest));
    } else if (pendingTimer === undefined) {
      pendingTimer = setTimeout(() => {
        pendingTimer = undefined;
        if (!disposed && latest) {
          lastEmitAt = Date.now();
          deps.emit(cloneJob(latest));
        }
      }, wait).unref();
    }
  };

  const initialTotals = (plan: ValidatedPlan): StorageCleanTotals => {
    const out = emptyTotals();
    if (!cache) return out;
    if (plan.kind === 'area') {
      const hit = cache.areas.get(`${plan.area}\n${plan.revision}`);
      if (hit) addTotals(out, hit);
    } else if (plan.kind === 'backups') {
      for (const item of plan.backups) {
        const hit = cache.backups.get(`${item.name}\n${item.version}`);
        if (hit) addTotals(out, hit);
      }
    } else if (plan.kind === 'topic') {
      for (const item of plan.items) {
        const hit = cache.topicItems.get(`${plan.topicId}\n${item.resource}\n${item.version}`);
        if (hit) addTotals(out, hit);
      }
    } else if (plan.kind === 'topics') {
      for (const set of plan.picked) {
        const hit = cache.topicCats.get(`${set.topicId}\n${set.category}\n${set.revision}`);
        if (hit) addTotals(out, hit);
      }
    } else if (plan.kind === 'accounts') {
      for (const account of plan.accounts) {
        for (const item of account.items) {
          const hit = cache.accountItems.get(`${account.accountId}\n${item.path}\n${item.version}`);
          if (hit) addTotals(out, hit);
        }
      }
    }
    return out;
  };

  const notifyCompletion = (job: StorageCleanJob) => {
    if (disposed) return;
    const key = 'storage:clean';
    const from = { kind: 'system' as const, id: 'storage' };
    const size = formatBytes(job.done.bytes);
    const remainingSize = formatBytes(job.remaining.bytes);
    const textNotes: string[] = [];
    const i18nNotes: LText[] = [];
    if (job.skippedTopics > 0) {
      textNotes.push(`跳过 ${job.skippedTopics} 个已变化的主题`);
      i18nNotes.push(ltext('host.notice.storage.cleanNoteSkippedTopics', { count: job.skippedTopics }));
    }
    if (job.skipped > 0) {
      textNotes.push(`跳过 ${job.skipped} 项`);
      i18nNotes.push(ltext('host.notice.storage.cleanNoteSkippedItems', { count: job.skipped }));
    }
    if (job.failed > 0) {
      textNotes.push(`失败 ${job.failed} 项`);
      i18nNotes.push(ltext('host.notice.storage.cleanNoteFailedItems', { count: job.failed }));
    }
    if (job.status === 'done') {
      const text = textNotes.length
        ? `存储清理完成：已删除 ${job.done.files} 个文件（释放 ${size}），${textNotes.join('，')}。`
        : `存储清理完成：已删除 ${job.done.files} 个文件（释放 ${size}）。`;
      const i18n = i18nNotes.length
        ? ltext('host.notice.storage.cleanDoneWithNotes', { files: job.done.files, size, notes: ljoin(i18nNotes, ltext('host.sep.list')) })
        : ltext('host.notice.storage.cleanDone', { files: job.done.files, size });
      deps.notices.add({ key, from, text, i18n, open: 'system' });
      return;
    }
    if (job.status === 'cancelled') {
      const text = textNotes.length
        ? `已中止存储清理：已删除 ${job.done.files} 个文件（释放 ${size}），${textNotes.join('，')}，剩余 ${job.remaining.files} 个文件（${remainingSize}）未清理。`
        : `已中止存储清理：已删除 ${job.done.files} 个文件（释放 ${size}），剩余 ${job.remaining.files} 个文件（${remainingSize}）未清理。`;
      const i18n = i18nNotes.length
        ? ltext('host.notice.storage.cleanCancelledWithNotes', {
          files: job.done.files, size, notes: ljoin(i18nNotes, ltext('host.sep.list')),
          remainingFiles: job.remaining.files, remainingSize,
        })
        : ltext('host.notice.storage.cleanCancelled', {
          files: job.done.files, size, remainingFiles: job.remaining.files, remainingSize,
        });
      deps.notices.add({ key, from, text, i18n, open: 'system' });
      return;
    }
    if (job.error?.status === 409) {
      deps.notices.add({
        key, from,
        text: '存储清理未执行：可清理项已变化，请重新盘点后确认。',
        i18n: ltext('host.notice.storage.cleanChanged'),
        open: 'system',
      });
      return;
    }
    const reason = job.error?.message || '未知错误';
    deps.notices.add({
      key, from,
      text: `存储清理失败：${reason}`,
      i18n: ltext('host.notice.storage.cleanFailed', { error: reason }),
      open: 'system',
    });
  };

  async function runJob(job: StorageCleanJob, plan: ValidatedPlan, signal: AbortSignal) {
    const processed = emptyTotals();

    const syncProgress = (terminal = false) => {
      job.total.units = Math.max(job.total.units, processed.units);
      job.total.files = Math.max(job.total.files, processed.files);
      job.total.bytes = Math.max(job.total.bytes, processed.bytes);
      job.remaining.units = Math.max(0, job.total.units - processed.units);
      job.remaining.files = Math.max(0, job.total.files - processed.files);
      job.remaining.bytes = Math.max(0, job.total.bytes - processed.bytes);
      if (terminal) {
        job.remaining = emptyTotals();
        job.percent = 100;
        return;
      }
      let ratio = 0;
      if (job.total.bytes > 0) ratio = processed.bytes / job.total.bytes;
      else if (job.total.files > 0) ratio = processed.files / job.total.files;
      else if (job.total.units > 0) ratio = processed.units / job.total.units;
      job.percent = Math.min(99, Math.max(0, Math.round(ratio * 100)));
    };

    const setExactTotal = (exact: StorageCleanTotals) => {
      job.total = cloneTotals(exact);
      syncProgress();
    };

    const adjustTotal = (delta: StorageCleanTotals) => {
      job.total.units = Math.max(processed.units, job.total.units + delta.units);
      job.total.files = Math.max(processed.files, job.total.files + delta.files);
      job.total.bytes = Math.max(processed.bytes, job.total.bytes + delta.bytes);
      syncProgress();
    };

    const fail = (status: number, message: string) => {
      job.status = 'failed';
      job.phase = 'failed';
      job.finishedAt = Date.now();
      job.current = undefined;
      job.error = { status, message };
      publish(true);
      notifyCompletion(job);
    };

    const finishCancelled = () => {
      syncProgress();
      job.status = 'cancelled';
      job.phase = 'cancelled';
      job.finishedAt = Date.now();
      job.current = undefined;
      publish(true);
      notifyCompletion(job);
    };

    const finishDone = () => {
      syncProgress(true);
      job.status = 'done';
      job.phase = 'done';
      job.finishedAt = Date.now();
      job.current = undefined;
      publish(true);
      notifyCompletion(job);
    };

    try {
      if (plan.kind === 'area') {
        job.current = plan.area;
        publish(true);
        const result = await deps.cleanArea(plan.area, plan.revision, {
          signal,
          onPlan(exact) {
            setExactTotal(exact);
            job.phase = 'cleaning';
            publish(true);
          },
          onProgress(step) {
            const delta = { units: 1, files: step.files, bytes: step.bytes };
            addTotals(processed, delta);
            if (step.outcome === 'removed') addTotals(job.done, delta);
            else job.failed += 1;
            syncProgress();
            publish();
          },
        });
        if (result.cancelled || signal.aborted) return finishCancelled();
        return finishDone();
      }

      if (plan.kind === 'backups') {
        const result = await cleanBackups(deps.home, plan.backups, {
          signal,
          onPlan(exact) {
            setExactTotal(exact);
            job.phase = 'cleaning';
            publish(true);
          },
          onProgress(step) {
            job.current = step.snapshot.name;
            const delta = { units: 1, files: step.snapshot.files, bytes: step.snapshot.bytes };
            addTotals(processed, delta);
            if (step.outcome === 'removed') addTotals(job.done, delta);
            else job.failed += 1;
            syncProgress();
            publish();
          },
        });
        if (!result) return signal.aborted ? finishCancelled() : fail(409, CHANGED_MESSAGE);
        if (result.cancelled || signal.aborted) return finishCancelled();
        return finishDone();
      }

      if (plan.kind === 'accounts') {
        const storage = deps.accountStorage();
        if (!storage) return fail(409, CHANGED_MESSAGE);
        let readyAccounts = 0;
        const plannedByAccount = new Map<string, StorageCleanTotals>();
        for (const account of plan.accounts) {
          const sum = emptyTotals();
          if (cache) {
            for (const item of account.items) {
              const hit = cache.accountItems.get(`${account.accountId}\n${item.path}\n${item.version}`);
              if (hit) addTotals(sum, hit);
            }
          }
          plannedByAccount.set(account.accountId, sum);
        }
        for (const account of plan.accounts) {
          if (signal.aborted) return finishCancelled();
          job.current = cache?.accountNames.get(account.accountId) ?? account.accountId;
          publish(true);
          const planned = plannedByAccount.get(account.accountId) ?? emptyTotals();
          const result = await storage.clean(account.accountId, account.items, {
            signal,
            onPlan(exact) {
              adjustTotal({
                units: exact.units - planned.units,
                files: exact.files - planned.files,
                bytes: exact.bytes - planned.bytes,
              });
              job.phase = 'cleaning';
              publish(true);
            },
            onProgress(step) {
              const delta = { units: 1, files: step.item.files, bytes: step.item.bytes };
              addTotals(processed, delta);
              if (step.outcome === 'removed') addTotals(job.done, delta);
              else job.failed += 1;
              syncProgress();
              publish();
            },
          });
          if (!result) {
            job.skipped += account.items.length;
            addTotals(processed, planned.units ? planned : { units: account.items.length, files: 0, bytes: 0 });
            syncProgress();
            publish();
            continue;
          }
          readyAccounts += 1;
          if (result.cancelled || signal.aborted) return finishCancelled();
        }
        if (signal.aborted) return finishCancelled();
        if (!readyAccounts) return fail(409, CHANGED_MESSAGE);
        return finishDone();
      }

      const resources = deps.topicResources();
      if (!resources) return fail(409, CHANGED_MESSAGE);

      if (plan.kind === 'topic') {
        const topic = deps.topics.get(plan.topicId);
        job.current = topic?.title ?? plan.topicId;
        publish(true);
        const listed = await resources.candidates([plan.topicId], signal);
        if (signal.aborted) return finishCancelled();
        const byResource = new Map<string, TopicCleanupEntry>(listed.map((entry) => [entry.resource, entry]));
        const exact = emptyTotals();
        for (const item of plan.items) {
          const found = byResource.get(item.resource);
          if (!found || found.version !== item.version) return fail(409, CHANGED_MESSAGE);
          addTotals(exact, { units: 1, files: found.files, bytes: found.bytes });
        }
        setExactTotal(exact);
        job.phase = 'cleaning';
        publish(true);
        await resources.clean(plan.topicId, plan.items, {
          signal,
          onProgress(step) {
            const matched = step.entry ?? byResource.get(step.resource);
            const delta = { units: 1, files: matched?.files ?? 0, bytes: matched?.bytes ?? 0 };
            addTotals(processed, delta);
            if (step.outcome === 'removed') addTotals(job.done, delta);
            else if (step.outcome === 'skipped') job.skipped += 1;
            else job.failed += 1;
            syncProgress();
            publish();
          },
        });
        if (signal.aborted) return finishCancelled();
        if (job.done.units === 0 && job.failed === 0) return fail(409, CHANGED_MESSAGE);
        return finishDone();
      }

      // Multi-topic batch: verify and clean one topic at a time so progress starts immediately and cancel responds quickly.
      const requestedByTopic = Map.groupBy(plan.picked, ({ topicId }) => topicId);
      const totalTopicCount = requestedByTopic.size;
      let processedTopicCount = 0;
      let readyTopics = 0;
      const hasCachedTotals = job.total.units > 0 || job.total.bytes > 0 || job.total.files > 0;

      for (const [id, sets] of requestedByTopic) {
        if (signal.aborted) return finishCancelled();
        const topic = deps.topics.get(id);
        job.current = topic?.title ?? id;
        if (readyTopics === 0 && job.phase === 'verifying') publish(true);
        else publish();

        const plannedTopic = emptyTotals();
        if (cache) {
          for (const set of sets) {
            const hit = cache.topicCats.get(`${id}\n${set.category}\n${set.revision}`);
            if (hit) addTotals(plannedTopic, hit);
          }
        }

        const entries = await resources.candidates([id], signal);
        if (signal.aborted) return finishCancelled();

        const bucket: TopicCleanupEntry[] = [];
        let stale = false;
        for (const { category, revision: expected } of sets) {
          const set = entries.filter((entry) => entry.category === category);
          if (topicCleanupPreview(set).revision !== expected) {
            stale = true;
            break;
          }
          bucket.push(...set);
        }

        if (stale) {
          job.skippedTopics += 1;
          addTotals(processed, plannedTopic.units ? plannedTopic : { units: 1, files: 0, bytes: 0 });
          processedTopicCount += 1;
          syncProgress();
          if (!hasCachedTotals && totalTopicCount > 0) {
            job.percent = Math.min(99, Math.round((processedTopicCount / totalTopicCount) * 100));
          }
          publish();
          continue;
        }

        readyTopics += 1;
        const actualTopic = bucket.reduce((acc, entry) => {
          addTotals(acc, { units: 1, files: entry.files, bytes: entry.bytes });
          return acc;
        }, emptyTotals());
        adjustTotal({
          units: actualTopic.units - plannedTopic.units,
          files: actualTopic.files - plannedTopic.files,
          bytes: actualTopic.bytes - plannedTopic.bytes,
        });

        if (job.phase !== 'cleaning') {
          job.phase = 'cleaning';
          publish(true);
        }

        const byResource = new Map<string, TopicCleanupEntry>(bucket.map((entry) => [entry.resource, entry]));
        let topicUnitsDone = 0;
        await resources.clean(id, bucket.map(({ resource, version }) => ({ resource, version })), {
          signal,
          onProgress(step) {
            topicUnitsDone += 1;
            const matched = step.entry ?? byResource.get(step.resource);
            const delta = { units: 1, files: matched?.files ?? 0, bytes: matched?.bytes ?? 0 };
            addTotals(processed, delta);
            if (step.outcome === 'removed') addTotals(job.done, delta);
            else if (step.outcome === 'skipped') job.skipped += 1;
            else job.failed += 1;
            syncProgress();
            if (!hasCachedTotals && totalTopicCount > 0) {
              const frac = (processedTopicCount + topicUnitsDone / Math.max(1, bucket.length)) / totalTopicCount;
              job.percent = Math.min(99, Math.round(frac * 100));
            }
            publish();
          },
        });
        if (signal.aborted) return finishCancelled();
        processedTopicCount += 1;
        if (!hasCachedTotals && totalTopicCount > 0) {
          job.percent = Math.min(99, Math.round((processedTopicCount / totalTopicCount) * 100));
          publish();
        }
      }

      if (signal.aborted) return finishCancelled();
      if (!readyTopics) return fail(409, CHANGED_MESSAGE);
      return finishDone();
    } catch (error) {
      if (signal.aborted) return finishCancelled();
      if (error instanceof HttpError) return fail(error.status, error.message);
      log('storage', '后台存储清理失败', errorText(error));
      return fail(500, errorText(error));
    } finally {
      if (controller?.signal === signal) controller = null;
      if (cache && (job.done.units > 0 || job.status === 'done')) cache = null;
    }
  }

  return {
    rememberInventory(report: InventoryReport) {
      cache = indexInventory(report);
    },
    rememberPartial(partial: {
      cacheKinds?: ReadonlyMap<string, Reclaimable>;
      backups?: readonly BackupSnapshot[];
      topic?: TopicStorageRow;
      account?: AccountStorageEntry;
    }) {
      cache ??= emptyCache();
      if (partial.cacheKinds) addCacheKinds(cache, partial.cacheKinds);
      if (partial.backups) addBackupsToCache(cache, partial.backups);
      if (partial.topic) addTopicToCache(cache, partial.topic);
      if (partial.account) addAccountToCache(cache, partial.account);
    },
    status(): StorageCleanJob | null {
      return latest ? cloneJob(latest) : null;
    },
    start(input: StorageCleanInput): StorageCleanJob {
      const plan = validateInput(input);
      if (isRunning(latest)) throw new HttpError(409, BUSY_MESSAGE);
      const totals = initialTotals(plan);
      const job: StorageCleanJob = {
        id: newId('clean'),
        kind: plan.kind,
        status: 'running',
        phase: 'verifying',
        startedAt: Date.now(),
        percent: 0,
        total: cloneTotals(totals),
        done: emptyTotals(),
        remaining: cloneTotals(totals),
        skipped: 0,
        skippedTopics: 0,
        failed: 0,
      };
      latest = job;
      const ac = new AbortController();
      controller = ac;
      publish(true);
      void runJob(job, plan, ac.signal);
      return cloneJob(job);
    },
    cancel(): StorageCleanJob | null {
      if (!latest || !isRunning(latest)) return latest ? cloneJob(latest) : null;
      if (latest.status === 'running') {
        latest.status = 'cancelling';
        publish(true);
      }
      controller?.abort();
      return cloneJob(latest);
    },
    dispose() {
      disposed = true;
      clearTimer();
      controller?.abort();
      controller = null;
    },
  };
}
