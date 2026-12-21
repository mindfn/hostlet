import { createHash } from 'node:crypto';
import { lstat, readdir, statfs } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { removePath } from '#platform';
import type { AccountStorageEntry, StorageCategory, TopicCleanupEntry, TopicScanResult } from '../sdk/contracts.ts';
import { measureEntry, measurePath } from './disk-usage.ts';
import type { Home } from './home.ts';
import type { Topic } from './types.ts';

export interface StorageUsage {
  files: number;
  bytes: number;
}

export interface StorageArea extends StorageUsage {
  path: string;
}

export interface StorageDisk {
  key: 'home' | 'topics';
  total: number;
  free: number;
  hostlet: number;
}

export interface DiskVolumeInfo {
  dev: number;
  total: number;
  free: number;
}

export interface StorageVolumes {
  root?: DiskVolumeInfo;
  topics?: DiskVolumeInfo;
}

export interface Reclaimable extends StorageUsage {
  /** Number of top-level cleanup units (files + whole directories) in this set. */
  units?: number;
  revision?: string;
}

interface CleanupEntry {
  id: string;
  files: number;
  bytes: number;
}

const empty = (): StorageUsage => ({ files: 0, bytes: 0 });
const add = (total: StorageUsage, value: StorageUsage) => {
  total.files += value.files;
  total.bytes += value.bytes;
  return total;
};

export function cleanupPreview(entries: readonly CleanupEntry[]): Reclaimable {
  const total = entries.reduce(add, empty());
  if (!entries.length) return { ...total, units: 0 };
  const identities = entries.map(({ id, files, bytes }) => JSON.stringify([id, files, bytes])).sort();
  return { ...total, units: entries.length, revision: createHash('sha256').update(JSON.stringify(identities)).digest('hex') };
}

const IGNORABLE_FS_CODES = new Set(['ENOENT', 'ENOTDIR', 'EPERM', 'EACCES', 'EBUSY']);

async function ifPresent<T>(read: Promise<T>): Promise<T | undefined> {
  try {
    return await read;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code && IGNORABLE_FS_CODES.has(code)) return;
    throw error;
  }
}

async function childPaths(path: string): Promise<{ name: string; path: string }[]> {
  const names = (await ifPresent(readdir(path)) ?? []).sort();
  return names.map((name) => ({ name, path: join(path, name) }));
}

/** Content categories shown in Storage: images, rich media (audio/video), and files (including scratch directories). */
export const storageCategories = ['image', 'media', 'file'] as const satisfies readonly StorageCategory[];
const cacheKinds = ['tmp', 'cache', 'logs'];

/** Identity of one topic category's cleanup set: every unit's address, version, file count and byte size. */
export function topicCleanupPreview(entries: readonly TopicCleanupEntry[]): Reclaimable {
  return cleanupPreview(entries.map(({ resource, files, bytes, version }) => ({
    id: JSON.stringify([resource, version]), files, bytes,
  })));
}

export function buildTopicStorageRow(
  topic: Topic,
  titles: ReadonlyMap<string, Topic>,
  usage: StorageUsage,
  candidates: readonly TopicCleanupEntry[],
) {
  const byCategory = Map.groupBy(candidates, (entry) => entry.category);
  const categories = Object.fromEntries(
    storageCategories.map((cat) => [cat, topicCleanupPreview(byCategory.get(cat) ?? [])]),
  ) as Record<StorageCategory, Reclaimable>;
  const reclaimable = storageCategories.reduce((total, cat) => add(total, categories[cat]), empty());
  const items = candidates
    .map(({ resource, path, zone, category, isDir, files, bytes, version }) => ({
      resource, path, name: basename(path), zone, category, isDir, files, bytes, version,
      retainable: !isDir,
    }))
    .sort((a, b) => b.bytes - a.bytes || a.path.localeCompare(b.path));
  const path: string[] = [];
  for (let parent = topic.parentId ? titles.get(topic.parentId) : undefined; parent; parent = parent.parentId ? titles.get(parent.parentId) : undefined) {
    path.unshift(parent.title);
  }
  const { id, title, parentId, archivedAt, deletedAt, lastActiveAt } = topic;
  return { id, title, parentId, path, archived: archivedAt !== null, deleted: deletedAt !== null, lastActiveAt, usage, reclaimable, categories, items };
}

export type TopicStorageRow = ReturnType<typeof buildTopicStorageRow>;

/** One backup snapshot: each top-level entry of `<home>/backups/`, measured whole. */
export interface BackupSnapshot {
  name: string;
  isDir: boolean;
  files: number;
  bytes: number;
  modifiedAt: number;
  version: string;
}

export interface StorageInventoryOptions {
  /** Stop the scan promptly when the enclosing single-flight pass times out. */
  signal?: AbortSignal;
  /** Optional wrapper to time or span sub-phases (`topics`, `accounts`, `globalAreas`, `disks`). */
  trace?: <T>(phase: string, fn: () => Promise<T>) => Promise<T>;
  /** Single-pass topic scanner (`storage.topicResources.scan`). When omitted, topic usage is measured with no candidates. */
  scanTopics?: (topicIds: readonly string[], options: { signal?: AbortSignal; onTopic?: (result: TopicScanResult) => void }) => Promise<TopicScanResult[]>;
  /** Account directory scanner (`storage.accounts.inventory`). When omitted, returns `[]`. */
  scanAccounts?: (signal?: AbortSignal, onAccount?: (entry: AccountStorageEntry) => void) => Promise<AccountStorageEntry[]>;
  /** Called as soon as fast host areas (`tmp`/`cache`/`logs`/`backups`/`plugins`/`database`/`other`) and disk volumes are ready. */
  onAreasReady?: (partial: { areas: StorageArea[]; backups: BackupSnapshot[]; hasSecretsDir: boolean; volumes: StorageVolumes }) => void;
  /** Called as each topic finishes scanning. */
  onTopic?: (row: TopicStorageRow) => void;
  /** Called as each account finishes scanning. */
  onAccount?: (entry: AccountStorageEntry) => void;
}

const snapshotName = (name: string) => !!name && name !== '.' && name !== '..' && !/[/\\]/.test(name);

async function scanBackups(home: Home, signal?: AbortSignal): Promise<{ usage: StorageUsage; items: BackupSnapshot[] }> {
  signal?.throwIfAborted();
  const root = home.path('backups');
  if (!(await ifPresent(lstat(root)))?.isDirectory()) return { usage: empty(), items: [] };
  const entries = (await childPaths(root)).filter((entry) => entry.path !== home.topicsDir);
  const measuredList = await Promise.all(entries.map(async ({ name, path }) => ({
    name,
    measured: await measureEntry(path, signal),
  })));
  const usage = empty();
  const items: BackupSnapshot[] = [];
  for (const { name, measured } of measuredList) {
    if (!measured) continue;
    add(usage, measured);
    // Unreadable entries still count toward total backup usage, but are never offered as cleanable snapshots.
    if (measured.unreadable) continue;
    items.push({ name, isDir: measured.isDir, files: measured.files, bytes: measured.bytes, modifiedAt: measured.newest, version: measured.version });
  }
  items.sort((a, b) => b.modifiedAt - a.modifiedAt || a.name.localeCompare(b.name));
  return { usage, items };
}

/** The snapshots under `<home>/backups/`. A linked backups folder or a linked entry is never followed. */
export async function backupSnapshots(home: Home, signal?: AbortSignal): Promise<BackupSnapshot[]> {
  return (await scanBackups(home, signal)).items;
}

/**
 * Remove the confirmed snapshots after measuring each one again. Undefined (nothing removed) when any of them is
 * gone, became a link, became unreadable, or changed in any way since the owner saw it.
 */
export async function cleanBackups(
  home: Home,
  wanted: readonly { name: string; version: string }[],
  options?: {
    signal?: AbortSignal;
    onPlan?: (plan: { units: number; files: number; bytes: number }) => void;
    onProgress?: (step: { outcome: 'removed' | 'failed'; snapshot: BackupSnapshot }) => void;
  },
) {
  if (options?.signal?.aborted) return { removed: 0, files: 0, bytes: 0, failed: 0, cancelled: true };
  const root = home.path('backups');
  if (!wanted.length || new Set(wanted.map(({ name }) => name)).size !== wanted.length) return;
  if (wanted.some(({ name }) => !snapshotName(name))) return;
  if (!(await ifPresent(lstat(root)))?.isDirectory()) return;
  const current: (BackupSnapshot & { path: string })[] = [];
  for (const { name, version } of wanted) {
    if (options?.signal?.aborted) return { removed: 0, files: 0, bytes: 0, failed: 0, cancelled: true };
    const path = join(root, name);
    if (path === home.topicsDir) return;
    const measured = await measureEntry(path);
    if (!measured || measured.unreadable || measured.version !== version) return;
    current.push({ name, path, isDir: measured.isDir, files: measured.files, bytes: measured.bytes, modifiedAt: measured.newest, version });
  }
  options?.onPlan?.({
    units: current.length,
    files: current.reduce((sum, snapshot) => sum + snapshot.files, 0),
    bytes: current.reduce((sum, snapshot) => sum + snapshot.bytes, 0),
  });
  let removed = 0, files = 0, bytes = 0, failed = 0, cancelled = false;
  for (const snapshot of current) {
    if (options?.signal?.aborted) {
      cancelled = true;
      break;
    }
    try {
      await removePath(snapshot.path, {
        recursive: snapshot.isDir, force: snapshot.isDir,
        prepare: async () => {
          const measured = await measureEntry(snapshot.path);
          if (!measured || measured.unreadable || measured.version !== snapshot.version) throw new Error('backup snapshot changed');
        },
      });
      removed += 1;
      files += snapshot.files;
      bytes += snapshot.bytes;
      options?.onProgress?.({ outcome: 'removed', snapshot });
    } catch {
      failed += 1;
      options?.onProgress?.({ outcome: 'failed', snapshot });
    }
  }
  return cancelled ? { removed, files, bytes, failed, cancelled: true } : { removed, files, bytes, failed };
}

const DATABASES: Record<string, string> = Object.fromEntries(['hostlet.db', 'data.db'].flatMap((db) => ['', '-wal', '-shm'].map((tail) => [db + tail, db])));

async function scanGlobalAreas(home: Home, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const skipTopics = new Set([home.topicsDir]);
  const entries = (await childPaths(home.root)).filter((entry) => entry.path !== home.topicsDir);
  let backups: BackupSnapshot[] = [];
  let hasSecretsDir = false;
  const dbRows: { db: string; usage: StorageUsage }[] = [];

  const buckets = await Promise.all(entries.map(async ({ name, path }): Promise<StorageArea[]> => {
    signal?.throwIfAborted();
    const db = DATABASES[name];
    if (db) {
      const usage = await measurePath(path, { skip: skipTopics, signal });
      dbRows.push({ db, usage: { files: usage.files, bytes: usage.bytes } });
      return [];
    }
    if (name === 'backups' && (await ifPresent(lstat(path)))?.isDirectory()) {
      const scanned = await scanBackups(home, signal);
      backups = scanned.items;
      return [{ path: name, ...scanned.usage }];
    }
    if (name === 'secrets' && (await ifPresent(lstat(path)))?.isDirectory()) {
      hasSecretsDir = true;
      // Client account directories are scanned in parallel by `storage.accounts` and merged once accounts finish.
      const accountsDir = join(path, 'accounts');
      const usage = await measurePath(path, { skip: new Set([home.topicsDir, accountsDir]), signal });
      return [{ path: name, files: usage.files, bytes: usage.bytes }];
    }
    if (name === 'plugins' && (await ifPresent(lstat(path)))?.isDirectory()) {
      const children = (await childPaths(path)).filter((entry) => entry.path !== home.topicsDir);
      return Promise.all(children.map(async (entry) => {
        const usage = await measurePath(entry.path, { skip: skipTopics, signal });
        return { path: `plugins/${entry.name}`, files: usage.files, bytes: usage.bytes };
      }));
    }
    const usage = await measurePath(path, { skip: skipTopics, signal });
    return [{ path: name, files: usage.files, bytes: usage.bytes }];
  }));

  const areas = buckets.flat();
  const databases = new Map<string, StorageUsage>();
  for (const { db, usage } of dbRows) {
    if (!databases.has(db)) databases.set(db, empty());
    add(databases.get(db)!, usage);
  }
  for (const [db, usage] of databases) if (usage.files) areas.push({ path: db, ...usage });
  return { areas, backups, hasSecretsDir };
}

/** Probe volume capacity for `home.root` and `home.topicsDir` once; `computeDisks` updates Hostlet shares in memory. */
export async function probeDiskVolumes(home: Home): Promise<StorageVolumes> {
  const volume = async (path: string): Promise<DiskVolumeInfo | undefined> => {
    const [fs, info] = await Promise.all([ifPresent(statfs(path)), ifPresent(lstat(path))]);
    return fs && info ? { dev: info.dev, total: fs.blocks * fs.bsize, free: fs.bavail * fs.bsize } : undefined;
  };
  const [root, topics] = await Promise.all([volume(home.root), volume(home.topicsDir)]);
  return { root, topics };
}

/**
 * The volumes Hostlet's data sits on. The topics root may be configured onto another disk; each disk is
 * reported with only the Hostlet bytes stored on it, so a share is always measured against its own disk.
 */
export function computeDisks({ root, topics }: StorageVolumes, rootBytes: number, topicsBytes: number): StorageDisk[] {
  const out: StorageDisk[] = [];
  if (root) out.push({ key: 'home', total: root.total, free: root.free, hostlet: rootBytes + (topics && topics.dev === root.dev ? topicsBytes : 0) });
  if (topics && (!root || topics.dev !== root.dev)) out.push({ key: 'topics', total: topics.total, free: topics.free, hostlet: topicsBytes });
  return out;
}

export function assembleStorageCategories(
  areas: readonly StorageArea[],
  backups: readonly BackupSnapshot[],
  cleanup: ReadonlyMap<string, Reclaimable>,
  accounts: readonly AccountStorageEntry[],
  topicsUsage: StorageUsage,
  topicsReclaimable: StorageUsage,
) {
  const sum = (pick: (path: string) => boolean) => areas.filter(({ path }) => pick(path)).reduce(add, empty());
  const cache = sum((path) => cacheKinds.includes(path));
  const kinds: Record<string, Reclaimable> = Object.fromEntries(cacheKinds.map((kind) => [kind, cleanup.get(kind) ?? empty()]));
  const isPlugins = (path: string) => path === 'data' || path.startsWith('plugins/');
  const isDatabase = (path: string) => path === 'hostlet.db' || path === 'data.db';
  const offered = (kind?: string) => accounts.flatMap((account) => account.items).filter((item) => !kind || item.kind === kind).reduce(add, empty());
  return {
    cache: { ...cache, reclaimable: Object.values(kinds).reduce(add, empty()), kinds },
    topics: { ...topicsUsage, reclaimable: { ...topicsReclaimable } },
    backups: { ...sum((path) => path === 'backups'), items: [...backups] },
    accounts: { ...sum((path) => path === 'secrets/accounts'), reclaimable: offered(), sessions: offered('sessions') },
    plugins: sum(isPlugins),
    database: sum(isDatabase),
    other: sum((path) => path !== 'backups' && path !== 'secrets/accounts' && !cacheKinds.includes(path) && !isPlugins(path) && !isDatabase(path)),
  };
}

export type StorageCategories = ReturnType<typeof assembleStorageCategories>;

export function sumStorageUsage(categories: StorageCategories): StorageUsage {
  return [categories.cache, categories.topics, categories.backups, categories.accounts, categories.plugins, categories.database, categories.other]
    .reduce((total, part) => add(total, part), empty());
}

/**
 * One storage report in the shape of the console's storage dialog: totals against the disk,
 * host-managed categories (tmp/cache/logs, backups with their snapshots, client account directories with what each
 * offers, plugin data, databases and other), and per-topic reclaimable units grouped by image, rich media, and file.
 * `artifacts/` is never listed as reclaimable.
 */
export async function storageInventory(
  home: Home,
  all: Topic[],
  cleanup: ReadonlyMap<string, Reclaimable>,
  options?: StorageInventoryOptions,
) {
  const signal = options?.signal;
  const trace = options?.trace ?? (<T>(_phase: string, fn: () => Promise<T>) => fn());
  signal?.throwIfAborted();
  const checkedAt = Date.now();
  const byId = new Map(all.map((topic) => [topic.id, topic]));

  const volumesPromise = trace('disks', () => probeDiskVolumes(home));
  const globalAreasPromise = trace('globalAreas', () => scanGlobalAreas(home, signal));
  const areasReady = Promise.all([globalAreasPromise, volumesPromise]).then(([global, volumes]) => {
    if (!signal?.aborted) {
      options?.onAreasReady?.({
        areas: global.areas.map((area) => ({ ...area })),
        backups: global.backups,
        hasSecretsDir: global.hasSecretsDir,
        volumes,
      });
    }
    return { global, volumes };
  });

  const [accounts, { global: { areas, backups, hasSecretsDir }, volumes }, { rows, unregistered }] = await Promise.all([
    trace('accounts', async () => options?.scanAccounts ? await options.scanAccounts(signal, options.onAccount) : []),
    areasReady,
    trace('topics', async () => {
      const registered = new Set(all.map((entry) => entry.dir));
      const scanUnregistered = async () => {
        const extra = (await childPaths(home.topicsDir)).filter((entry) => !registered.has(entry.path));
        return Promise.all(extra.map(async ({ path }) => {
          const usage = await measurePath(path, { signal });
          return { files: usage.files, bytes: usage.bytes };
        }));
      };
      const scanRegistered = async (): Promise<TopicStorageRow[]> => {
        if (options?.scanTopics) {
          const rowsById = new Map<string, TopicStorageRow>();
          const scanned = await options.scanTopics(all.map(({ id }) => id), {
            signal,
            onTopic: (result) => {
              const topic = byId.get(result.topicId);
              if (!topic) return;
              const row = buildTopicStorageRow(topic, byId, result.usage, result.candidates);
              rowsById.set(topic.id, row);
              options.onTopic?.(row);
            },
          });
          for (const result of scanned) {
            if (rowsById.has(result.topicId)) continue;
            const topic = byId.get(result.topicId);
            if (!topic) continue;
            const row = buildTopicStorageRow(topic, byId, result.usage, result.candidates);
            rowsById.set(topic.id, row);
            options.onTopic?.(row);
          }
          return all.map((topic) => rowsById.get(topic.id) ?? buildTopicStorageRow(topic, byId, empty(), []));
        }
        const out: TopicStorageRow[] = new Array(all.length);
        let cursor = 0;
        const worker = async () => {
          while (cursor < all.length) {
            signal?.throwIfAborted();
            const index = cursor++;
            const topic = all[index]!;
            const usage = await measurePath(topic.dir, { signal });
            const row = buildTopicStorageRow(topic, byId, { files: usage.files, bytes: usage.bytes }, []);
            out[index] = row;
            options?.onTopic?.(row);
          }
        };
        await Promise.all(Array.from({ length: Math.min(8, all.length) }, worker));
        return out;
      };
      const [topicRows, extra] = await Promise.all([scanRegistered(), scanUnregistered()]);
      return { rows: topicRows, unregistered: extra };
    }),
  ]);

  if (hasSecretsDir) {
    const accountsDir = home.path('secrets', 'accounts');
    const skip = new Set([home.topicsDir, ...accounts.map((account) => join(accountsDir, account.accountId))]);
    const stray = await measurePath(accountsDir, { skip, signal });
    const accountsArea = accounts.reduce((total, entry) => add(total, entry), { files: stray.files, bytes: stray.bytes });
    const row = { path: 'secrets/accounts', ...accountsArea };
    const secretsIndex = areas.findIndex((area) => area.path === 'secrets');
    if (secretsIndex >= 0) areas.splice(secretsIndex, 0, row);
    else areas.push(row);
  }

  rows.sort((a, b) => b.reclaimable.bytes - a.reclaimable.bytes || b.usage.bytes - a.usage.bytes || a.id.localeCompare(b.id));
  const topicsUsage = empty();
  unregistered.forEach((extra) => add(topicsUsage, extra));
  rows.forEach((row) => add(topicsUsage, row.usage));
  const topicsReclaimable = empty();
  for (const row of rows) add(topicsReclaimable, row.reclaimable);

  const categories = assembleStorageCategories(areas, backups, cleanup, accounts, topicsUsage, topicsReclaimable);
  const usage = sumStorageUsage(categories);
  const volumeDisks = computeDisks(volumes, usage.bytes - topicsUsage.bytes, topicsUsage.bytes);
  return { checkedAt, disks: volumeDisks, usage, categories, topics: rows, accounts, areas };
}

export type StorageReport = Awaited<ReturnType<typeof storageInventory>>;
