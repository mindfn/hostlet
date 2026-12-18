import { createHash } from 'node:crypto';
import { lstat, readdir, rm, statfs, unlink } from 'node:fs/promises';
import { basename, join } from 'node:path';
import type { AccountStorageEntry, StorageCategory, TopicCleanupEntry } from '../sdk/contracts.ts';
import { measureEntry } from './disk-usage.ts';
import type { Home } from './home.ts';
import type { Topic } from './types.ts';

interface Usage {
  files: number;
  bytes: number;
}

export interface Reclaimable extends Usage {
  /** Number of top-level cleanup units (files + whole directories) in this set. */
  units?: number;
  revision?: string;
}

interface CleanupEntry {
  id: string;
  files: number;
  bytes: number;
}

const empty = (): Usage => ({ files: 0, bytes: 0 });
const add = (total: Usage, value: Usage) => {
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

async function ifPresent<T>(read: Promise<T>): Promise<T | undefined> {
  try {
    return await read;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return;
    throw error;
  }
}

async function* childPaths(path: string) {
  for (const name of (await ifPresent(readdir(path)) ?? []).sort()) {
    yield { name, path: join(path, name) };
  }
}

const STAT_BATCH = 32;
const YIELD_EVERY_MS = 4;

export interface StorageInventoryOptions {
  /** Stop the scan promptly when the enclosing single-flight pass times out. */
  signal?: AbortSignal;
  /** Optional wrapper to time or span sub-phases (`globalAreas`, `topics`, `disks`). */
  trace?: <T>(phase: string, fn: () => Promise<T>) => Promise<T>;
  /** Host and plugin topic-root records (read-only whitelist shown in the storage dialog). */
  systemRecords?: readonly string[];
}

/** Count regular file lengths asynchronously. Skips links, excluded root, and subtrees already measured by cleanup candidates. */
async function fileUsage(root: string, excluded?: string, covered?: ReadonlyMap<string, Usage>, signal?: AbortSignal): Promise<Usage> {
  signal?.throwIfAborted();
  if (root === excluded) return empty();
  const knownRoot = covered?.get(root);
  if (knownRoot) return { ...knownRoot };
  const info = await ifPresent(lstat(root));
  if (info?.isFile()) return { files: 1, bytes: info.size };
  const total = empty();
  if (!info?.isDirectory()) return total;
  const queue: string[] = [root];
  let lastYield = performance.now();
  const maybeYield = async () => {
    if (performance.now() - lastYield >= YIELD_EVERY_MS) {
      await new Promise<void>((resolve) => setImmediate(resolve));
      lastYield = performance.now();
    }
  };
  while (queue.length) {
    signal?.throwIfAborted();
    const current = queue.pop()!;
    const entries = await ifPresent(readdir(current, { withFileTypes: true })) ?? [];
    const regular: string[] = [];
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const child = join(current, entry.name);
      if (child === excluded) continue;
      const known = covered?.get(child);
      if (known) {
        add(total, known);
        continue;
      }
      if (entry.isDirectory()) queue.push(child);
      else if (entry.isFile()) regular.push(child);
    }
    for (let i = 0; i < regular.length; i += STAT_BATCH) {
      signal?.throwIfAborted();
      const stats = await Promise.all(regular.slice(i, i + STAT_BATCH).map((file) => ifPresent(lstat(file))));
      for (const st of stats) {
        if (st?.isFile()) {
          total.files += 1;
          total.bytes += st.size;
        }
      }
      await maybeYield();
    }
  }
  return total;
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

async function topicUsage(topic: Topic, titles: ReadonlyMap<string, Topic>, candidates: readonly TopicCleanupEntry[], signal?: AbortSignal) {
  signal?.throwIfAborted();
  // Reuse already-measured candidate subtrees so 100k-file directories in tmp/ are never traversed twice.
  const covered = new Map<string, Usage>();
  for (const entry of candidates) {
    covered.set(join(topic.dir, entry.path), { files: entry.files, bytes: entry.bytes });
  }
  const usage = await fileUsage(topic.dir, undefined, covered, signal);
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

/** One backup snapshot: each top-level entry of `<home>/backups/`, measured whole. */
export interface BackupSnapshot {
  name: string;
  isDir: boolean;
  files: number;
  bytes: number;
  modifiedAt: number;
  version: string;
}

const snapshotName = (name: string) => !!name && name !== '.' && name !== '..' && !/[/\\]/.test(name);

/** The snapshots under `<home>/backups/`. A linked backups folder or a linked entry is never followed. */
export async function backupSnapshots(home: Home, signal?: AbortSignal): Promise<BackupSnapshot[]> {
  signal?.throwIfAborted();
  const root = home.path('backups');
  if (!(await ifPresent(lstat(root)))?.isDirectory()) return [];
  const out: BackupSnapshot[] = [];
  for await (const { name, path } of childPaths(root)) {
    signal?.throwIfAborted();
    if (path === home.topicsDir) continue;
    const measured = await measureEntry(path, signal);
    if (measured) out.push({ name, isDir: measured.isDir, files: measured.files, bytes: measured.bytes, modifiedAt: measured.newest, version: measured.version });
  }
  return out.sort((a, b) => b.modifiedAt - a.modifiedAt || a.name.localeCompare(b.name));
}

/**
 * Remove the confirmed snapshots after measuring each one again. Undefined (nothing removed) when any of them is
 * gone, became a link or changed in any way since the owner saw it.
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
    if (measured?.version !== version) return;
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
      if (snapshot.isDir) await rm(snapshot.path, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
      else await unlink(snapshot.path);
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

async function globalAreas(home: Home, accounts: readonly AccountStorageEntry[], signal?: AbortSignal) {
  const areas: (Usage & { path: string })[] = [];
  const databases = new Map<string, Usage>();
  const addArea = async (key: string, path: string, covered?: ReadonlyMap<string, Usage>) => areas.push({ path: key, ...await fileUsage(path, home.topicsDir, covered, signal) });
  let backups: BackupSnapshot[] = [];
  for await (const { name, path } of childPaths(home.root)) {
    signal?.throwIfAborted();
    if (path === home.topicsDir) continue;
    const db = DATABASES[name];
    if (db) {
      if (!databases.has(db)) databases.set(db, empty());
      add(databases.get(db)!, await fileUsage(path, home.topicsDir, undefined, signal));
      continue;
    }
    if (name === 'backups' && (await ifPresent(lstat(path)))?.isDirectory()) {
      backups = await backupSnapshots(home, signal);
      areas.push({ path: name, ...backups.reduce(add, empty()) });
      continue;
    }
    if (name === 'secrets' && (await ifPresent(lstat(path)))?.isDirectory()) {
      // Client account directories are shown on their own; reuse counts already measured by storage.accounts.
      const accountsDir = join(path, 'accounts');
      const coveredAccounts = new Map<string, Usage>();
      for (const account of accounts) {
        coveredAccounts.set(join(accountsDir, account.accountId), { files: account.files, bytes: account.bytes });
      }
      await addArea('secrets/accounts', accountsDir, coveredAccounts);
      await addArea(name, path, new Map([[accountsDir, empty()]]));
      continue;
    }
    if (name === 'plugins' && (await ifPresent(lstat(path)))?.isDirectory()) {
      for await (const entry of childPaths(path)) {
        signal?.throwIfAborted();
        if (entry.path !== home.topicsDir) await addArea(`plugins/${entry.name}`, entry.path);
      }
      continue;
    }
    await addArea(name, path);
  }
  for (const [db, usage] of databases) if (usage.files) areas.push({ path: db, ...usage });
  return { areas, backups };
}

/**
 * The volumes Hostlet's data sits on. The topics root may be configured onto another disk; each disk is
 * reported with only the Hostlet bytes stored on it, so a share is always measured against its own disk.
 */
async function disks(home: Home, rootBytes: number, topicsBytes: number) {
  const volume = async (path: string) => {
    const [fs, info] = await Promise.all([ifPresent(statfs(path)), ifPresent(lstat(path))]);
    return fs && info ? { dev: info.dev, total: fs.blocks * fs.bsize, free: fs.bavail * fs.bsize } : undefined;
  };
  const [root, topics] = await Promise.all([volume(home.root), volume(home.topicsDir)]);
  const out: { key: 'home' | 'topics'; total: number; free: number; hostlet: number }[] = [];
  if (root) out.push({ key: 'home', total: root.total, free: root.free, hostlet: rootBytes + (topics && topics.dev === root.dev ? topicsBytes : 0) });
  if (topics && (!root || topics.dev !== root.dev)) out.push({ key: 'topics', total: topics.total, free: topics.free, hostlet: topicsBytes });
  return out;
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
  candidates: readonly TopicCleanupEntry[],
  accounts: readonly AccountStorageEntry[] = [],
  options?: StorageInventoryOptions,
) {
  const signal = options?.signal;
  const trace = options?.trace ?? (<T>(_phase: string, fn: () => Promise<T>) => fn());
  signal?.throwIfAborted();
  const checkedAt = Date.now();
  const byId = new Map(all.map((topic) => [topic.id, topic]));
  const byTopic = Map.groupBy(candidates, (entry) => entry.topicId);
  const rows: Awaited<ReturnType<typeof topicUsage>>[] = new Array(all.length);
  let cursor = 0;
  const worker = async () => {
    while (cursor < all.length) {
      signal?.throwIfAborted();
      const index = cursor++;
      const topic = all[index]!;
      rows[index] = await topicUsage(topic, byId, byTopic.get(topic.id) ?? [], signal);
    }
  };
  const [{ areas, backups }, unregistered] = await Promise.all([
    trace('globalAreas', () => globalAreas(home, accounts, signal)),
    trace('topics', async () => {
      await Promise.all(Array.from({ length: Math.min(4, all.length) }, worker));
      const registered = new Set(all.map((entry) => entry.dir));
      const extra: Usage[] = [];
      for await (const { path } of childPaths(home.topicsDir)) {
        signal?.throwIfAborted();
        if (!registered.has(path)) extra.push(await fileUsage(path, undefined, undefined, signal));
      }
      return extra;
    }),
  ]);
  rows.sort((a, b) => b.reclaimable.bytes - a.reclaimable.bytes || b.usage.bytes - a.usage.bytes || a.id.localeCompare(b.id));
  const topicsUsage = empty();
  unregistered.forEach((extra) => add(topicsUsage, extra));
  rows.forEach((row) => add(topicsUsage, row.usage));
  const topicsReclaimable = empty();
  for (const row of rows) add(topicsReclaimable, row.reclaimable);

  const sum = (pick: (path: string) => boolean) => areas.filter(({ path }) => pick(path)).reduce(add, empty());
  const cache = sum((path) => cacheKinds.includes(path));
  const kinds: Record<string, Reclaimable> = Object.fromEntries(cacheKinds.map((kind) => [kind, cleanup.get(kind) ?? empty()]));
  const isPlugins = (path: string) => path === 'data' || path.startsWith('plugins/');
  const isDatabase = (path: string) => path === 'hostlet.db' || path === 'data.db';
  const offered = (kind?: string) => accounts.flatMap((account) => account.items).filter((item) => !kind || item.kind === kind).reduce(add, empty());
  const categories = {
    cache: { ...cache, reclaimable: Object.values(kinds).reduce(add, empty()), kinds },
    topics: { ...topicsUsage, reclaimable: topicsReclaimable },
    backups: { ...sum((path) => path === 'backups'), items: backups },
    accounts: { ...sum((path) => path === 'secrets/accounts'), reclaimable: offered(), sessions: offered('sessions') },
    plugins: sum(isPlugins),
    database: sum(isDatabase),
    other: sum((path) => path !== 'backups' && path !== 'secrets/accounts' && !cacheKinds.includes(path) && !isPlugins(path) && !isDatabase(path)),
  };
  const usage = [categories.cache, categories.topics, categories.backups, categories.accounts, categories.plugins, categories.database, categories.other]
    .reduce((total, part) => add(total, part), empty());
  const volumeDisks = await trace('disks', () => disks(home, usage.bytes - topicsUsage.bytes, topicsUsage.bytes));
  return { checkedAt, disks: volumeDisks, usage, categories, topics: rows, accounts, areas, systemRecords: [...(options?.systemRecords ?? [])] };
}
