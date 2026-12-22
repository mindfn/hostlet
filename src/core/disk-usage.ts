import { createHash } from 'node:crypto';
import type { Stats } from 'node:fs';
import { lstat } from 'node:fs/promises';
import { availableParallelism } from 'node:os';
import { extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import type { MeasureResult, MeasureTask } from './disk-usage-worker.ts';

/** Regular files under a tree, their logical bytes (`lstat.size`) and the newest mtime seen (directories included). */
export interface TreeUsage {
  files: number;
  bytes: number;
  newest: number;
  /** Directories in the tree (the root included) holding an entry with the `marker` name, when one was asked for. */
  marked?: string[];
  /** Number of entries skipped due to permission or busy errors (`EPERM` / `EACCES` / `EBUSY`). Omitted when 0. */
  unreadable?: number;
}

export interface MeasureTreeOptions {
  /** Stop the walk promptly when aborted (for example when a storage scan times out). */
  signal?: AbortSignal;
  /** When `marker` is seen in a directory, record it in `marked` and do not walk inside it. */
  stopAtMarker?: boolean;
  /** When false, skip `lstat` on subdirectories (faster for pure byte/file totals that do not use `newest`). Defaults to true. */
  statDirs?: boolean;
}

/** One cleanup unit as measured now: a regular file or a whole directory. */
export interface MeasuredEntry extends TreeUsage {
  isDir: boolean;
  version: string;
}

const VANISHED = new Set(['ENOENT', 'ENOTDIR']);
const UNREADABLE = new Set(['EPERM', 'EACCES', 'EBUSY']);
const errCode = (error: unknown) => (error as NodeJS.ErrnoException | undefined)?.code;
const disappeared = (error: unknown) => {
  const code = errCode(error);
  return !!code && VANISHED.has(code);
};
const unreadableError = (error: unknown) => {
  const code = errCode(error);
  return !!code && UNREADABLE.has(code);
};

async function entryStat(path: string): Promise<{ stat?: Stats; unreadable?: boolean }> {
  try { return { stat: await lstat(path) }; }
  catch (error) {
    if (disappeared(error)) return {};
    if (unreadableError(error)) return { unreadable: true };
    throw error;
  }
}

/** File identity: replacing a file changes inode or ctime even when path, size and mtime match. */
export function fileVersion(stat: Stats): string {
  return [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(':');
}

/** Directory unit identity: device, inode, mtime and measured file/byte totals. */
export function dirVersion(stat: Stats, files: number, bytes: number, newest: number): string {
  return ['dir', stat.dev, stat.ino, stat.mtimeMs, files, bytes, newest].join(':');
}

export interface StorageUsage {
  files: number;
  bytes: number;
}

export interface Reclaimable extends StorageUsage {
  /** Number of top-level cleanup units (files + whole directories) in this set. */
  units?: number;
  revision?: string;
}

/** Hash and sum one cleanup set by its entries' identities, file counts and byte sizes. */
export function cleanupPreview(entries: readonly { id: string; files: number; bytes: number }[]): Reclaimable {
  let files = 0, bytes = 0;
  for (const entry of entries) {
    files += entry.files;
    bytes += entry.bytes;
  }
  if (!entries.length) return { files, bytes, units: 0 };
  const identities = entries.map(({ id, files, bytes }) => JSON.stringify([id, files, bytes])).sort();
  return { files, bytes, units: entries.length, revision: createHash('sha256').update(JSON.stringify(identities)).digest('hex') };
}

const WORKER_FILE = new URL(`./disk-usage-worker${extname(fileURLToPath(import.meta.url))}`, import.meta.url);
const MAX_WORKERS = Math.max(2, Math.min(8, Math.floor(availableParallelism() / 2)));
const IDLE_SHUTDOWN_MS = 15_000;

interface PendingJob {
  task: MeasureTask;
  signal?: AbortSignal;
  onAbort?: () => void;
  resolve: (usage: TreeUsage) => void;
  reject: (error: unknown) => void;
}

const cancelFlags = new WeakMap<AbortSignal, Int32Array>();

function cancelFlagFor(signal: AbortSignal): Int32Array {
  let flag = cancelFlags.get(signal);
  if (!flag) {
    flag = new Int32Array(new SharedArrayBuffer(4));
    if (signal.aborted) {
      Atomics.store(flag, 0, 1);
    } else {
      const target = flag;
      signal.addEventListener('abort', () => Atomics.store(target, 0, 1), { once: true });
    }
    cancelFlags.set(signal, flag);
  }
  return flag;
}

function abortReason(signal?: AbortSignal): unknown {
  return signal?.reason ?? new DOMException('The operation was aborted', 'AbortError');
}

const queue: PendingJob[] = [];
const idle: Worker[] = [];
const active = new Map<Worker, PendingJob>();
let nextId = 1;
let idleTimer: ReturnType<typeof setTimeout> | undefined;

function clearIdleTimer(): void {
  if (idleTimer) {
    clearTimeout(idleTimer);
    idleTimer = undefined;
  }
}

function scheduleIdleShutdown(): void {
  clearIdleTimer();
  if (active.size > 0 || queue.length > 0 || idle.length === 0) return;
  idleTimer = setTimeout(() => {
    idleTimer = undefined;
    if (active.size > 0 || queue.length > 0) return;
    while (idle.length) {
      const worker = idle.pop()!;
      void worker.terminate();
    }
  }, IDLE_SHUTDOWN_MS);
  idleTimer.unref();
}

function detachAbort(job: PendingJob): void {
  if (job.signal && job.onAbort) {
    job.signal.removeEventListener('abort', job.onAbort);
    job.onAbort = undefined;
  }
}

function retireWorker(worker: Worker, error?: unknown): void {
  const idx = idle.indexOf(worker);
  if (idx >= 0) idle.splice(idx, 1);
  const job = active.get(worker);
  if (job) {
    active.delete(worker);
    detachAbort(job);
    job.reject(error ?? new Error('Disk usage worker exited unexpectedly'));
  }
  pump();
}

function spawnWorker(): Worker {
  const worker = new Worker(WORKER_FILE, { execArgv: [] });
  worker.on('message', (result: MeasureResult) => {
    const job = active.get(worker);
    active.delete(worker);
    if (job) {
      detachAbort(job);
      if (result.aborted || job.signal?.aborted) {
        job.reject(abortReason(job.signal));
      } else if (result.error) {
        const err = new Error(result.error.message) as NodeJS.ErrnoException;
        if (result.error.code) err.code = result.error.code;
        job.reject(err);
      } else {
        const out: TreeUsage = { files: result.files, bytes: result.bytes, newest: result.newest };
        if (result.marked !== undefined) out.marked = result.marked;
        if (result.unreadable > 0) out.unreadable = result.unreadable;
        job.resolve(out);
      }
    }
    idle.push(worker);
    worker.unref();
    pump();
  });
  worker.on('error', (error) => retireWorker(worker, error));
  worker.on('exit', (code) => {
    if (active.has(worker)) retireWorker(worker, new Error(`Disk usage worker exited with code ${code}`));
    else {
      const idx = idle.indexOf(worker);
      if (idx >= 0) idle.splice(idx, 1);
    }
  });
  return worker;
}

function pump(): void {
  while (queue.length > 0) {
    if (queue[0]!.signal?.aborted) {
      const aborted = queue.shift()!;
      detachAbort(aborted);
      aborted.reject(abortReason(aborted.signal));
      continue;
    }
    let worker = idle.pop();
    if (!worker) {
      if (active.size >= MAX_WORKERS) break;
      worker = spawnWorker();
    }
    const job = queue.shift()!;
    clearIdleTimer();
    worker.ref();
    active.set(worker, job);
    worker.postMessage(job.task);
  }
  scheduleIdleShutdown();
}

/**
 * Measure a directory tree in the shared `worker_threads` pool: never follows symbolic links, runs synchronous
 * `readdirSync` + `lstatSync` off the main thread, and stops promptly when `signal` aborts. `skip` holds absolute
 * paths (inside the tree) left out of the count. With `marker`, the same walk also reports which directories hold an
 * entry of that name (of any kind, compared case-insensitively so a case-insensitive volume's `.GIT` counts as `.git`).
 * Permission/busy entries (`EPERM` / `EACCES` / `EBUSY`) are counted in `unreadable` instead of failing the whole walk.
 */
export function measureTree(
  dir: string,
  dirMtime: number,
  skip?: ReadonlySet<string>,
  marker?: string,
  options?: MeasureTreeOptions,
): Promise<TreeUsage> {
  const signal = options?.signal;
  if (signal?.aborted) return Promise.reject(abortReason(signal));
  const cancel = signal ? cancelFlagFor(signal) : undefined;
  const task: MeasureTask = {
    id: nextId++,
    dir,
    dirMtime,
    ...(skip?.size ? { skip: [...skip] } : {}),
    ...(marker !== undefined ? { marker } : {}),
    ...(options?.stopAtMarker ? { stopAtMarker: true } : {}),
    ...(options?.statDirs === false ? { statDirs: false } : {}),
    ...(cancel ? { cancel } : {}),
  };
  return new Promise<TreeUsage>((resolve, reject) => {
    const job: PendingJob = { task, signal, resolve, reject };
    if (signal) {
      job.onAbort = () => {
        const idx = queue.indexOf(job);
        if (idx >= 0) {
          queue.splice(idx, 1);
          detachAbort(job);
          reject(abortReason(signal));
        }
      };
      signal.addEventListener('abort', job.onAbort, { once: true });
    }
    queue.push(job);
    pump();
  });
}

/**
 * Measure one file or directory's regular-file totals without directory-mtime stats (used for storage area usage).
 * Skips symbolic links and any paths listed in `skip`.
 */
export async function measurePath(
  path: string,
  options?: { skip?: ReadonlySet<string>; signal?: AbortSignal },
): Promise<{ files: number; bytes: number; unreadable?: number }> {
  const signal = options?.signal;
  signal?.throwIfAborted();
  if (options?.skip?.has(path)) return { files: 0, bytes: 0 };
  const { stat, unreadable } = await entryStat(path);
  if (unreadable) return { files: 0, bytes: 0, unreadable: 1 };
  if (!stat) return { files: 0, bytes: 0 };
  if (stat.isFile()) return { files: 1, bytes: stat.size };
  if (!stat.isDirectory()) return { files: 0, bytes: 0 };
  const usage = await measureTree(path, stat.mtimeMs, options?.skip, undefined, { signal, statDirs: false });
  return usage.unreadable ? { files: usage.files, bytes: usage.bytes, unreadable: usage.unreadable } : { files: usage.files, bytes: usage.bytes };
}

/**
 * A regular file or directory measured whole, with the version a later cleanup compares against. Links and other
 * kinds of entries are not units (undefined), nor is an entry that is gone. An incomplete walk (unreadable entries)
 * gets an empty version, which never matches a version measured by a complete walk.
 */
export async function measureEntry(path: string, signal?: AbortSignal): Promise<MeasuredEntry | undefined> {
  signal?.throwIfAborted();
  const { stat, unreadable } = await entryStat(path);
  if (unreadable) return { isDir: false, files: 0, bytes: 0, newest: 0, unreadable: 1, version: '' };
  if (stat?.isFile()) return { isDir: false, files: 1, bytes: stat.size, newest: stat.mtimeMs, version: fileVersion(stat) };
  if (!stat?.isDirectory()) return;
  const usage = await measureTree(path, stat.mtimeMs, undefined, undefined, signal ? { signal } : undefined);
  return { isDir: true, ...usage, version: usage.unreadable ? '' : dirVersion(stat, usage.files, usage.bytes, usage.newest) };
}

