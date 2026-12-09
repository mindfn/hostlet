import type { Dirent, Stats } from 'node:fs';
import { lstat, readdir } from 'node:fs/promises';
import { join } from 'node:path';

/** Regular files under a tree, their logical bytes (`lstat.size`) and the newest mtime seen (directories included). */
export interface TreeUsage {
  files: number;
  bytes: number;
  newest: number;
  /** Directories in the tree (the root included) holding an entry with the `marker` name, when one was asked for. */
  marked?: string[];
}

/** One cleanup unit as measured now: a regular file or a whole directory. */
export interface MeasuredEntry extends TreeUsage {
  isDir: boolean;
  version: string;
}

const disappeared = (error: unknown) => ['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '');
async function entryStat(path: string): Promise<Stats | undefined> {
  try { return await lstat(path); }
  catch (error) { if (!disappeared(error)) throw error; }
}
async function entries(path: string): Promise<Dirent[]> {
  try { return await readdir(path, { withFileTypes: true }); }
  catch (error) { if (disappeared(error)) return []; throw error; }
}
const nextTick = () => new Promise<void>((resolve) => setImmediate(resolve));

/** File identity: replacing a file changes inode or ctime even when path, size and mtime match. */
export function fileVersion(stat: Stats): string {
  return [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(':');
}

/** Directory unit identity: device, inode, mtime and measured file/byte totals. */
export function dirVersion(stat: Stats, files: number, bytes: number, newest: number): string {
  return ['dir', stat.dev, stat.ino, stat.mtimeMs, files, bytes, newest].join(':');
}

/**
 * Measure a directory tree asynchronously: never follows symbolic links, stats in small batches and yields the
 * event loop between them. `skip` holds absolute paths (inside the tree) left out of the count. With `marker`, the
 * same walk also reports which directories hold an entry of that name (of any kind, compared case-insensitively so a
 * case-insensitive volume's `.GIT` counts as `.git`).
 */
export async function measureTree(dir: string, dirMtime: number, skip?: ReadonlySet<string>, marker?: string): Promise<TreeUsage> {
  let files = 0, bytes = 0, newest = dirMtime;
  const marked: string[] = [];
  const wanted = marker?.toLowerCase();
  const queue: string[] = [dir];
  while (queue.length) {
    const current = queue.pop()!;
    const targets: string[] = [];
    for (const entry of await entries(current)) {
      if (wanted && entry.name.toLowerCase() === wanted && marked.at(-1) !== current) marked.push(current);
      if (entry.isSymbolicLink() || (!entry.isFile() && !entry.isDirectory())) continue;
      const child = join(current, entry.name);
      if (!skip?.has(child)) targets.push(child);
    }
    for (let i = 0; i < targets.length; i += 8) {
      const batch = targets.slice(i, i + 8);
      const stats = await Promise.all(batch.map((child) => entryStat(child)));
      for (let j = 0; j < stats.length; j += 1) {
        const st = stats[j];
        if (!st) continue;
        if (st.mtimeMs > newest) newest = st.mtimeMs;
        if (st.isFile()) {
          files += 1;
          bytes += st.size;
        } else if (st.isDirectory()) {
          queue.push(batch[j]!);
        }
      }
      await nextTick();
    }
  }
  return marker ? { files, bytes, newest, marked } : { files, bytes, newest };
}

/**
 * A regular file or directory measured whole, with the version a later cleanup compares against. Links and other
 * kinds of entries are not units (undefined), nor is an entry that is gone.
 */
export async function measureEntry(path: string): Promise<MeasuredEntry | undefined> {
  const stat = await entryStat(path);
  if (stat?.isFile()) return { isDir: false, files: 1, bytes: stat.size, newest: stat.mtimeMs, version: fileVersion(stat) };
  if (!stat?.isDirectory()) return;
  const usage = await measureTree(path, stat.mtimeMs);
  return { isDir: true, ...usage, version: dirVersion(stat, usage.files, usage.bytes, usage.newest) };
}
