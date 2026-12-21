import type { AccountStorageEntry } from '../sdk/contracts.ts';
import type { Services, SpanAttributes } from '../runtime/runtime.ts';
import { HttpError } from './entry.ts';
import type { Home } from './home.ts';
import type { Push } from './push.ts';
import {
  assembleStorageCategories, computeDisks, storageInventory, sumStorageUsage,
  type BackupSnapshot, type Reclaimable, type StorageArea, type StorageCategories,
  type StorageDisk, type StorageReport, type StorageUsage, type StorageVolumes, type TopicStorageRow,
} from './storage-inventory.ts';
import type { Topic } from './types.ts';
import { errorText, log, newId } from './util.ts';

export type StorageScanStatus = 'scanning' | 'done' | 'cancelled' | 'failed';

export interface StorageScanMeta {
  id: string;
  status: StorageScanStatus;
  startedAt: number;
  finishedAt?: number;
  checkedAt: number;
  areasDone: boolean;
  topicsDone: number;
  topicsTotal: number;
  accountsDone: number;
  accountsComplete: boolean;
  /** True when a cleanup, whitelist update, or topic purge landed after this scan started. */
  stale?: boolean;
  error?: { status: number; message: string };
}

export type StorageScanItem =
  | {
    key: 'summary';
    kind: 'summary';
    scan: StorageScanMeta;
    disks: StorageDisk[];
    usage: StorageUsage;
    categories: StorageCategories;
    areas: StorageArea[];
  }
  | {
    key: string;
    kind: 'account';
    account: AccountStorageEntry;
  }
  | {
    key: string;
    kind: 'topic';
    topic: TopicStorageRow;
  };

export interface StorageScanDeps {
  home: Home;
  topics: { all(): Topic[] };
  cleanupPreviews: () => ReadonlyMap<string, Reclaimable>;
  rememberInventory: (report: StorageReport) => void;
  rememberPartial: (partial: {
    cacheKinds?: ReadonlyMap<string, Reclaimable>;
    backups?: readonly BackupSnapshot[];
    topic?: TopicStorageRow;
    account?: AccountStorageEntry;
  }) => void;
  topicResources: () => Services['storage.topicResources'] | undefined;
  accountStorage: () => Services['storage.accounts'] | undefined;
  push: Push;
  span: <T>(name: string, attrs: SpanAttributes, run: () => Promise<T>) => Promise<T>;
  scanTimeoutMs: number;
  staleAfterMs?: number;
  throttleMs?: number;
}

const DEFAULT_STALE_AFTER_MS = 10 * 60_000;
const DEFAULT_THROTTLE_MS = 250;
const PHASE_ORDER = ['topics', 'accounts', 'globalAreas', 'disks', 'inventory'];

interface SnapshotState {
  scan: StorageScanMeta;
  cleanup: ReadonlyMap<string, Reclaimable>;
  volumes: StorageVolumes;
  areas: StorageArea[];
  backups: BackupSnapshot[];
  hasSecretsDir: boolean;
  accounts: Map<string, AccountStorageEntry>;
  topics: Map<string, TopicStorageRow>;
  topicsUsage: StorageUsage;
  topicsReclaimable: StorageUsage;
  finalReport?: StorageReport;
}

interface ActiveRun {
  id: string;
  controller: AbortController;
  promise: Promise<StorageReport>;
  cancelledByUser: boolean;
  timedOut: boolean;
  invalidated: boolean;
}

/**
 * Progressive, single-flight storage inventory coordinator backed by a resource-scoped `storage.scan` push collection.
 * Serves both instant/progressive console scans (`GET/POST /api/host/storage/scan` + cancel) and the blocking full
 * report (`GET /api/host/storage`) through one shared scan pass and in-memory snapshot.
 */
export function createStorageScanManager(deps: StorageScanDeps) {
  const staleAfterMs = deps.staleAfterMs ?? DEFAULT_STALE_AFTER_MS;
  const throttleMs = deps.throttleMs ?? DEFAULT_THROTTLE_MS;

  let snapshot: SnapshotState | null = null;
  let active: ActiveRun | null = null;
  let dirty = new Map<string, StorageScanItem>();
  let pushedKeys = new Set<string>();
  let flushTimer: ReturnType<typeof setTimeout> | undefined;
  let lastFlushAt = 0;
  let disposed = false;

  const clearFlushTimer = () => {
    if (flushTimer !== undefined) {
      clearTimeout(flushTimer);
      flushTimer = undefined;
    }
  };

  function buildSummaryItem(state: SnapshotState): Extract<StorageScanItem, { kind: 'summary' }> {
    if (state.finalReport) {
      const { disks, usage, categories, areas } = state.finalReport;
      return { key: 'summary', kind: 'summary', scan: { ...state.scan }, disks, usage, categories, areas };
    }
    const liveAccounts = [...state.accounts.values()];
    const liveAreas = state.areas.map((area) => ({ ...area }));
    if (state.hasSecretsDir) {
      const accountsUsage = liveAccounts.reduce(
        (acc, entry) => ({ files: acc.files + entry.files, bytes: acc.bytes + entry.bytes }),
        { files: 0, bytes: 0 },
      );
      const row: StorageArea = { path: 'secrets/accounts', ...accountsUsage };
      const idx = liveAreas.findIndex((area) => area.path === 'secrets');
      if (idx >= 0) liveAreas.splice(idx, 0, row);
      else liveAreas.push(row);
    }
    const categories = assembleStorageCategories(
      liveAreas,
      state.backups,
      state.cleanup,
      liveAccounts,
      state.topicsUsage,
      state.topicsReclaimable,
    );
    const usage = sumStorageUsage(categories);
    const disks = computeDisks(state.volumes, usage.bytes - state.topicsUsage.bytes, state.topicsUsage.bytes);
    return { key: 'summary', kind: 'summary', scan: { ...state.scan }, disks, usage, categories, areas: liveAreas };
  }

  function listItems(): StorageScanItem[] {
    if (!snapshot) return [];
    const out: StorageScanItem[] = [buildSummaryItem(snapshot)];
    for (const account of snapshot.accounts.values()) {
      out.push({ key: `account:${account.accountId}`, kind: 'account', account });
    }
    for (const topic of snapshot.topics.values()) {
      out.push({ key: `topic:${topic.id}`, kind: 'topic', topic });
    }
    return out;
  }

  const collection = deps.push.collection<StorageScanItem>('storage.scan', {
    resource: true,
    key: (item) => item.key,
    list: listItems,
  });

  function flush(immediate = false) {
    if (disposed || !snapshot) return;
    const send = () => {
      clearFlushTimer();
      if (disposed || !snapshot) return;
      lastFlushAt = Date.now();
      const batch: StorageScanItem[] = [buildSummaryItem(snapshot), ...dirty.values()];
      for (const key of dirty.keys()) pushedKeys.add(key);
      dirty = new Map();
      collection.upsert(batch);
    };
    if (immediate) {
      send();
      return;
    }
    const wait = throttleMs - (Date.now() - lastFlushAt);
    if (wait <= 0) {
      send();
    } else if (flushTimer === undefined) {
      flushTimer = setTimeout(send, wait).unref();
    }
  }

  function launchScan(): ActiveRun {
    clearFlushTimer();
    dirty = new Map();
    pushedKeys = new Set();
    const id = newId('scan');
    const startedAt = Date.now();
    const all = deps.topics.all();
    const cleanup = deps.cleanupPreviews();
    const controller = new AbortController();
    const state: SnapshotState = {
      scan: {
        id,
        status: 'scanning',
        startedAt,
        checkedAt: startedAt,
        areasDone: false,
        topicsDone: 0,
        topicsTotal: all.length,
        accountsDone: 0,
        accountsComplete: false,
      },
      cleanup,
      volumes: {},
      areas: [],
      backups: [],
      hasSecretsDir: false,
      accounts: new Map(),
      topics: new Map(),
      topicsUsage: { files: 0, bytes: 0 },
      topicsReclaimable: { files: 0, bytes: 0 },
    };
    snapshot = state;
    lastFlushAt = Date.now();
    collection.replace();

    const inProgress = new Set<string>();
    const timings: Record<string, number> = {};
    let failedPhase: string | undefined;
    const formatTimings = () => {
      const keys = Object.keys(timings).sort((a, b) => {
        const ia = PHASE_ORDER.indexOf(a), ib = PHASE_ORDER.indexOf(b);
        return (ia === -1 ? PHASE_ORDER.length : ia) - (ib === -1 ? PHASE_ORDER.length : ib) || a.localeCompare(b);
      });
      return keys.map((k) => `${k}=${timings[k]}ms`).join(', ') || 'none';
    };
    const trace = <T>(phase: string, fn: () => Promise<T>): Promise<T> =>
      deps.span(`storage.${phase}`, { 'storage.phase': phase }, async () => {
        const t0 = Date.now();
        inProgress.add(phase);
        try {
          return await fn();
        } catch (error) {
          failedPhase ??= phase;
          throw error;
        } finally {
          inProgress.delete(phase);
          timings[phase] = Date.now() - t0;
          if (phase === 'accounts' && active === run && !run.cancelledByUser && !run.timedOut) {
            state.scan.accountsComplete = true;
            flush(false);
          }
        }
      });

    const resources = deps.topicResources();
    const accountsSvc = deps.accountStorage();
    let timer: ReturnType<typeof setTimeout> | undefined;

    const run: ActiveRun = {
      id,
      controller,
      promise: undefined as unknown as Promise<StorageReport>,
      cancelledByUser: false,
      timedOut: false,
      invalidated: false,
    };

    const scanWork = (async () => {
      const report = await trace('inventory', () =>
        storageInventory(deps.home, all, cleanup, {
          signal: controller.signal,
          trace,
          ...(resources ? { scanTopics: (ids, opts) => resources.scan(ids, opts) } : {}),
          ...(accountsSvc ? { scanAccounts: (signal, onAccount) => accountsSvc.inventory(signal, onAccount) } : {}),
          onAreasReady({ areas, backups, hasSecretsDir, volumes }) {
            if (active !== run || run.cancelledByUser || run.timedOut) return;
            state.areas = areas;
            state.backups = backups;
            state.hasSecretsDir = hasSecretsDir;
            state.volumes = volumes;
            state.scan.areasDone = true;
            deps.rememberPartial({ cacheKinds: cleanup, backups });
            flush(true);
          },
          onAccount(entry) {
            if (active !== run || run.cancelledByUser || run.timedOut) return;
            state.accounts.set(entry.accountId, entry);
            state.scan.accountsDone = state.accounts.size;
            deps.rememberPartial({ account: entry });
            dirty.set(`account:${entry.accountId}`, { key: `account:${entry.accountId}`, kind: 'account', account: entry });
            flush(false);
          },
          onTopic(row) {
            if (active !== run || run.cancelledByUser || run.timedOut) return;
            const prior = state.topics.get(row.id);
            if (!prior) {
              state.topicsUsage.files += row.usage.files;
              state.topicsUsage.bytes += row.usage.bytes;
              state.topicsReclaimable.files += row.reclaimable.files;
              state.topicsReclaimable.bytes += row.reclaimable.bytes;
            }
            state.topics.set(row.id, row);
            state.scan.topicsDone = state.topics.size;
            deps.rememberPartial({ topic: row });
            dirty.set(`topic:${row.id}`, { key: `topic:${row.id}`, kind: 'topic', topic: row });
            flush(false);
          },
        }),
      );
      if (active === run && !run.cancelledByUser && !run.timedOut) {
        const finishedAt = Date.now();
        state.finalReport = report;
        state.areas = report.areas;
        state.backups = report.categories.backups.items;
        state.accounts = new Map(report.accounts.map((account) => [account.accountId, account]));
        state.topics = new Map(report.topics.map((topic) => [topic.id, topic]));
        state.scan = {
          ...state.scan,
          status: 'done',
          finishedAt,
          checkedAt: finishedAt,
          areasDone: true,
          topicsDone: report.topics.length,
          topicsTotal: report.topics.length,
          accountsDone: report.accounts.length,
          accountsComplete: true,
          ...(run.invalidated ? { stale: true } : {}),
        };
        for (const account of report.accounts) {
          const key = `account:${account.accountId}`;
          if (!pushedKeys.has(key)) dirty.set(key, { key, kind: 'account', account });
        }
        for (const topic of report.topics) {
          const key = `topic:${topic.id}`;
          if (!pushedKeys.has(key)) dirty.set(key, { key, kind: 'topic', topic });
        }
        deps.rememberInventory(report);
        flush(true);
        const totalMs = finishedAt - startedAt;
        log('storage', `存储盘点完成（${totalMs}ms，${report.usage.files} 文件，${formatTimings()}）`);
      }
      return report;
    })();
    scanWork.catch(() => {});

    run.promise = new Promise<StorageReport>((resolve, reject) => {
      timer = setTimeout(() => {
        if (active !== run || run.cancelledByUser) return;
        run.timedOut = true;
        const stuck = [...inProgress].filter((phase) => phase !== 'inventory' || inProgress.size === 1);
        const elapsedMs = Date.now() - startedAt;
        const phaseLabel = stuck.join(', ') || 'unknown';
        const err = new HttpError(504, `存储盘点超时（${Math.round(elapsedMs / 1000)} 秒），卡在阶段：${phaseLabel}，请重试`);
        state.scan.status = 'failed';
        state.scan.finishedAt = Date.now();
        state.scan.error = { status: 504, message: err.message };
        controller.abort(err);
        if (active === run) active = null;
        flush(true);
        log('storage', `存储盘点超时（${elapsedMs}ms），卡在阶段：${phaseLabel}，已完成：${formatTimings()}`);
        reject(err);
      }, deps.scanTimeoutMs);
      timer.unref();
      scanWork.then(
        (report) => {
          if (!run.timedOut && !run.cancelledByUser) resolve(report);
        },
        (error) => {
          if (run.timedOut) return;
          if (run.cancelledByUser) {
            reject(error);
            return;
          }
          const elapsedMs = Date.now() - startedAt;
          const status = error instanceof HttpError ? error.status : 500;
          const message = errorText(error);
          if (snapshot === state) {
            state.scan.status = 'failed';
            state.scan.finishedAt = Date.now();
            state.scan.error = { status, message };
            flush(true);
          }
          log('storage', `存储盘点失败（${elapsedMs}ms，阶段：${failedPhase ?? ([...inProgress].join(', ') || 'unknown')}，已完成：${formatTimings()}）`, message);
          reject(error);
        },
      );
    }).finally(() => {
      if (timer) clearTimeout(timer);
      if (active === run) active = null;
    });
    run.promise.catch(() => {});
    active = run;
    return run;
  }

  function isFreshSnapshot(state: SnapshotState | null): state is SnapshotState {
    return !!state
      && state.scan.status === 'done'
      && !state.scan.stale
      && Date.now() - state.scan.checkedAt <= staleAfterMs;
  }

  return {
    items(): StorageScanItem[] {
      return listItems();
    },
    start(options?: { refresh?: boolean }): StorageScanItem[] {
      if (active) return listItems();
      if (!options?.refresh && isFreshSnapshot(snapshot)) return listItems();
      launchScan();
      return listItems();
    },
    cancel(): StorageScanItem[] {
      if (!active || !snapshot) return listItems();
      const run = active;
      run.cancelledByUser = true;
      active = null;
      snapshot.scan.status = 'cancelled';
      snapshot.scan.finishedAt = Date.now();
      run.controller.abort(new DOMException('Storage scan cancelled', 'AbortError'));
      flush(true);
      log('storage', `存储盘点已中止（${Date.now() - snapshot.scan.startedAt}ms，已盘点 ${snapshot.scan.topicsDone}/${snapshot.scan.topicsTotal} 个主题、${snapshot.scan.accountsDone} 个账号）`);
      return listItems();
    },
    async runToCompletion(): Promise<StorageReport> {
      const current = active ?? launchScan();
      try {
        return await current.promise;
      } catch (error) {
        // If another client cancelled the progressive scan while GET /api/host/storage was waiting, run a fresh pass.
        if (current.cancelledByUser) return await launchScan().promise;
        throw error;
      }
    },
    invalidate() {
      if (active) {
        active.invalidated = true;
        if (snapshot) snapshot.scan.stale = true;
        return;
      }
      if (!snapshot) return;
      clearFlushTimer();
      dirty = new Map();
      snapshot = null;
      collection.replace();
    },
    dispose() {
      disposed = true;
      clearFlushTimer();
      dirty = new Map();
      if (active) {
        active.cancelledByUser = true;
        active.controller.abort(new DOMException('Storage scan disposed', 'AbortError'));
        active = null;
      }
    },
  };
}
