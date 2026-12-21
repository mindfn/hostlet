import { lstatSync, readdirSync, type Dirent, type Stats } from 'node:fs';
import { join } from 'node:path';
import { parentPort } from 'node:worker_threads';

export interface MeasureTask {
  id: number;
  dir: string;
  dirMtime: number;
  skip?: string[];
  marker?: string;
  stopAtMarker?: boolean;
  /** When false, skip `lstatSync` on subdirectories (pure file/byte totals that do not need directory mtime). */
  statDirs?: boolean;
  cancel?: Int32Array;
}

export interface MeasureResult {
  id: number;
  files: number;
  bytes: number;
  newest: number;
  marked?: string[];
  unreadable: number;
  aborted?: boolean;
  error?: { message: string; code?: string };
}

const VANISHED = new Set(['ENOENT', 'ENOTDIR']);
const UNREADABLE = new Set(['EPERM', 'EACCES', 'EBUSY']);

function errCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}

function measure(task: MeasureTask): MeasureResult {
  const { id, dir, dirMtime, stopAtMarker, cancel } = task;
  const statDirs = task.statDirs !== false;
  const skip = task.skip?.length ? new Set(task.skip) : undefined;
  const wanted = task.marker?.toLowerCase();
  let files = 0, bytes = 0, newest = dirMtime, unreadable = 0;
  const marked: string[] = [];
  const queue: string[] = [dir];
  let ops = 0;
  const cancelled = () => cancel !== undefined && (++ops & 63) === 0 && Atomics.load(cancel, 0) !== 0;

  while (queue.length) {
    if (cancel && Atomics.load(cancel, 0) !== 0) {
      return { id, files: 0, bytes: 0, newest: dirMtime, unreadable: 0, aborted: true };
    }
    const current = queue.pop()!;
    let list: Dirent[];
    try {
      list = readdirSync(current, { withFileTypes: true });
    } catch (error) {
      const code = errCode(error);
      if (code && VANISHED.has(code)) continue;
      if (code && UNREADABLE.has(code)) {
        unreadable += 1;
        continue;
      }
      throw error;
    }
    if (wanted && list.some((entry) => entry.name.toLowerCase() === wanted)) {
      marked.push(current);
      if (stopAtMarker) continue;
    }
    for (const entry of list) {
      if (cancelled()) {
        return { id, files: 0, bytes: 0, newest: dirMtime, unreadable: 0, aborted: true };
      }
      if (entry.isSymbolicLink()) continue;
      const isDir = entry.isDirectory();
      const isFile = !isDir && entry.isFile();
      if (!isDir && !isFile) continue;
      const child = join(current, entry.name);
      if (skip?.has(child)) continue;
      if (isDir && !statDirs) {
        queue.push(child);
        continue;
      }
      let st: Stats;
      try {
        st = lstatSync(child);
      } catch (error) {
        const code = errCode(error);
        if (code && VANISHED.has(code)) continue;
        if (code && UNREADABLE.has(code)) {
          unreadable += 1;
          continue;
        }
        throw error;
      }
      if (st.mtimeMs > newest) newest = st.mtimeMs;
      if (st.isFile()) {
        files += 1;
        bytes += st.size;
      } else if (st.isDirectory()) {
        queue.push(child);
      }
    }
  }
  return wanted ? { id, files, bytes, newest, marked, unreadable } : { id, files, bytes, newest, unreadable };
}

parentPort?.on('message', (task: MeasureTask) => {
  try {
    parentPort!.postMessage(measure(task));
  } catch (error) {
    const code = errCode(error);
    const message = error instanceof Error ? error.message : String(error);
    parentPort!.postMessage({
      id: task.id,
      files: 0,
      bytes: 0,
      newest: task.dirMtime,
      unreadable: 0,
      error: { message, ...(code ? { code } : {}) },
    } satisfies MeasureResult);
  }
});
