import { lstatSync, opendirSync, readdirSync, realpathSync, statSync } from 'node:fs';
import type { Dir, Dirent, Stats } from 'node:fs';
import { lstat, opendir, readdir, realpath, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { parseResource, topicPathResource, topicResource } from 'hostlet/sdk';
import type { FileBasis, ResourceRef, Topic } from 'hostlet/sdk';
import { relativeFile } from './resource.ts';

export type FileVersion = [mtime: number, size: number];
export interface FileAuthor {
  by: string;
  basis: FileBasis;
}
export interface FileAttribution {
  version: FileVersion;
  created?: FileAuthor;
  updated?: FileAuthor;
}

export const fileVersion = (stat: Stats): FileVersion => [stat.mtimeMs, stat.size];
export const sameVersion = (a: FileVersion | undefined, b: FileVersion) => a?.[0] === b[0] && a[1] === b[1];

export interface LocalFile {
  path: string;
  version: FileVersion;
  identity?: string;
}

/** Compare the identity of regular files across turn snapshots, including after a rename. */
export const localFile = (path: string, stat: Stats): LocalFile => ({
  path, version: fileVersion(stat),
  identity: stat.nlink === 1 ? `${stat.dev}:${stat.ino}:${stat.birthtimeMs}` : undefined,
});

/** One enumeration budget for a whole topic: visible file and subdirectory entries, not per directory. */
export const ARTIFACT_LIMIT = 2048;

export interface FileSnapshot {
  files: Map<ResourceRef, LocalFile>;
  /** Canonical directory resources whose contents were left unexpanded inside this snapshot. */
  skipped: Set<ResourceRef>;
}

interface ScanDir {
  dir: string;
  rel: string;
}
interface Leaf {
  rel: string;
  path: string;
  link: boolean;
}
interface Scan extends FileSnapshot {
  topic: Topic;
  linkFiles: boolean;
  root: string;
  realRoot: string;
  queue: ScanDir[];
  budget: number;
  attempts: number;
}

/** Directory reads stream entry by entry and stop as soon as the visible entries can no longer fit the
    remaining budget, so one oversized directory never costs more than the budget and the scan as a whole
    never reads more than twice it — however many oversized siblings follow. */
const ATTEMPT_LIMIT = 2 * ARTIFACT_LIMIT;

const missing = (error: unknown): undefined => {
  const code = (error as NodeJS.ErrnoException).code;
  if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error;
};
const dirResource = (topicId: string, rel: string): ResourceRef =>
  topicPathResource(topicId, rel ? 'artifacts/' + rel : 'artifacts');
function scanOpen(topic: Topic, linkFiles: boolean): Scan {
  const root = join(topic.dir, 'artifacts');
  return {
    topic, linkFiles, root, realRoot: '',
    files: new Map(), skipped: new Set(), queue: [{ dir: root, rel: '' }], budget: ARTIFACT_LIMIT, attempts: ATTEMPT_LIMIT,
  };
}

// Appending children to the queue during iteration gives a stable breadth-first walk.
function* directories(scan: Scan) {
  for (const current of scan.queue) {
    if (scan.budget && scan.attempts) yield current;
    else scan.skipped.add(dirResource(scan.topic.id, current.rel));
  }
}

function take(scan: Scan, entries: Dirent[], entry: Dirent) {
  scan.attempts--;
  if (!entry.name.startsWith('.')) entries.push(entry);
  return entries.length <= scan.budget && scan.attempts > 0;
}

// Never accept part of a directory. An incomplete read is unknown coverage, not a deletion.
function accept(scan: Scan, current: ScanDir, entries: Dirent[]): Leaf[] {
  scan.budget -= entries.length;
  entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  const leaves: Leaf[] = [];
  for (const entry of entries) {
    const rel = current.rel ? current.rel + '/' + entry.name : entry.name;
    const path = join(current.dir, entry.name);
    if (entry.isDirectory()) scan.queue.push({ dir: path, rel });
    else if (entry.isFile()) leaves.push({ rel, path, link: false });
    else if (scan.linkFiles && entry.isSymbolicLink()) leaves.push({ rel, path, link: true });
  }
  return leaves;
}

// Missing or non-real directories have no eligible children. Only a truncated read returns undefined.
function readDirSync(scan: Scan, current: ScanDir): Dirent[] | undefined {
  let handle: Dir | undefined;
  try {
    if (!lstatSync(current.dir).isDirectory()) return [];
    const real = realpathSync.native(current.dir);
    if (!current.rel) scan.realRoot = real;
    else if (relativeFile(scan.realRoot, real) !== current.rel) return [];
    handle = opendirSync(current.dir);
    const entries: Dirent[] = [];
    for (;;) {
      const entry = handle.readSync();
      if (!entry) return entries;
      if (!take(scan, entries, entry)) return;
    }
  } catch (error) {
    missing(error);
    return [];
  } finally {
    handle?.closeSync();
  }
}

const DIR_CONCURRENCY_HIGH = 16;
const DIR_CONCURRENCY_LOW = 4;
const STAT_BATCH = 32;

interface DirReadResult {
  current: ScanDir;
  entries: Dirent[];
  readCount: number;
  truncated: boolean;
}

// Missing or non-real directories have no eligible children. Only a truncated read returns truncated: true.
async function readDirAsync(scan: Scan, current: ScanDir, maxVisible: number, maxAttempts: number): Promise<DirReadResult> {
  let handle: Dir | undefined;
  try {
    if (!(await lstat(current.dir)).isDirectory()) return { current, entries: [], readCount: 0, truncated: false };
    const real = await realpath(current.dir);
    if (!current.rel) scan.realRoot = real;
    else if (relativeFile(scan.realRoot, real) !== current.rel) return { current, entries: [], readCount: 0, truncated: false };
    handle = await opendir(current.dir, { bufferSize: 256 });
    const entries: Dirent[] = [];
    let readCount = 0;
    for (;;) {
      const entry = await handle.read();
      if (!entry) return { current, entries, readCount, truncated: false };
      readCount++;
      if (!entry.name.startsWith('.')) entries.push(entry);
      if (entries.length > maxVisible || readCount >= maxAttempts) {
        return { current, entries, readCount, truncated: true };
      }
    }
  } catch (error) {
    missing(error);
    return { current, entries: [], readCount: 0, truncated: false };
  } finally {
    await handle?.close();
  }
}

function scanRunSync(scan: Scan) {
  for (const current of directories(scan)) {
    const read = readDirSync(scan, current);
    if (!read) {
      scan.skipped.add(dirResource(scan.topic.id, current.rel));
      continue;
    }
    for (const leaf of accept(scan, current, read)) {
      const stat = (leaf.link ? statSync : lstatSync)(leaf.path, { throwIfNoEntry: false });
      if (!stat?.isFile()) continue;
      const target = leaf.link ? relativeFile(scan.realRoot, realpathSync.native(leaf.path)) : leaf.rel;
      if (target && target.split('/').every((part) => !part.startsWith('.'))) {
        scan.files.set(topicResource(scan.topic.id, target), localFile(join(scan.root, target), stat));
      }
    }
  }
}

async function scanRunAsync(scan: Scan) {
  let head = 0;
  while (head < scan.queue.length) {
    if (!scan.budget || !scan.attempts) {
      while (head < scan.queue.length) scan.skipped.add(dirResource(scan.topic.id, scan.queue[head++]!.rel));
      break;
    }
    /* Read the root alone first so scan.realRoot is set before child directories validate against it;
       then read queued BFS directories in bounded parallel batches and commit in exact BFS order. */
    const width = head === 0 ? 1 : (scan.budget > 256 ? DIR_CONCURRENCY_HIGH : DIR_CONCURRENCY_LOW);
    const batch = scan.queue.slice(head, head + width);
    head += batch.length;
    const maxVisible = scan.budget;
    const maxAttempts = scan.attempts;
    const results = await Promise.all(batch.map((current) => readDirAsync(scan, current, maxVisible, maxAttempts)));
    const leaves: Leaf[] = [];
    for (const result of results) {
      if (!scan.budget || !scan.attempts) {
        scan.skipped.add(dirResource(scan.topic.id, result.current.rel));
        continue;
      }
      const overflow = result.truncated || result.entries.length > scan.budget || result.readCount >= scan.attempts;
      scan.attempts = Math.max(0, scan.attempts - result.readCount);
      if (overflow) {
        scan.skipped.add(dirResource(scan.topic.id, result.current.rel));
        continue;
      }
      leaves.push(...accept(scan, result.current, result.entries));
    }
    /* Stat accepted leaves in parallel batches instead of one synchronous loop, never following directory links. */
    for (let at = 0; at < leaves.length; at += STAT_BATCH) {
      const chunk = leaves.slice(at, at + STAT_BATCH);
      const resolved = await Promise.all(chunk.map(async (leaf) => {
        if (!leaf.link) {
          const info = await lstat(leaf.path).catch(missing);
          return info?.isFile() ? { rel: leaf.rel, path: leaf.path, info } : undefined;
        }
        const info = await stat(leaf.path).catch(missing);
        if (!info?.isFile()) return undefined;
        const real = await realpath(leaf.path).catch(missing);
        const target = real ? relativeFile(scan.realRoot, real) : undefined;
        if (target && target.split('/').every((part) => !part.startsWith('.'))) {
          return { rel: target, path: join(scan.root, target), info };
        }
        return undefined;
      }));
      for (const item of resolved) {
        if (item) scan.files.set(topicResource(scan.topic.id, item.rel), localFile(item.path, item.info));
      }
    }
  }
}

/** The canonical relative artifacts path of an explicit resource, verified through the SDK parser. */
function artifactRel(topic: Topic, resource: ResourceRef): string | undefined {
  const at = parseResource(resource);
  if (at?.kind !== 'topic' || at.topicId !== topic.id) return;
  if (!at.path.startsWith('artifacts/')) return;
  const rel = at.path.slice('artifacts/'.length);
  if (!rel || rel.includes('\\')) return;
  const parts = rel.split('/');
  if (parts.some((part) => !part || part === '..' || part.startsWith('.'))) return;
  return rel;
}

/* A file named exactly, without enumerating its directory: it must resolve inside the real artifacts
   root. Only a genuinely absent path is treated as absent; anything else propagates. */
function directFileSync(scan: Scan, rel: string): LocalFile | undefined {
  const path = join(scan.realRoot, rel);
  try {
    const info = lstatSync(path);
    if (info.isFile() && relativeFile(scan.realRoot, realpathSync.native(path)) === rel) return localFile(join(scan.root, rel), info);
  } catch (error) {
    return missing(error);
  }
}
async function directFileAsync(scan: Scan, rel: string): Promise<LocalFile | undefined> {
  const path = join(scan.realRoot, rel);
  const info = await lstat(path).catch(missing);
  if (!info?.isFile()) return;
  const real = await realpath(path).catch(missing);
  if (real && relativeFile(scan.realRoot, real) === rel) return localFile(join(scan.root, rel), info);
}

/* When the root directory itself overflowed, its standard documents are still picked up one at a time
   by name — a bounded, sorted selection so the synchronous and asynchronous scans pick the same set.
   This never claims the directory complete; it only keeps the priority files visible. */
function priorityPaths(topic: Topic, names: string[], explicit?: Iterable<ResourceRef>): string[] {
  const rels = new Set(names.filter((name) => /^rfc-.*\.md$/i.test(name)).sort().slice(0, ARTIFACT_LIMIT));
  for (const resource of explicit ?? []) {
    const rel = artifactRel(topic, resource);
    if (rel) rels.add(rel);
  }
  return [...rels];
}

/** The work listing walks the topic's visible files, bounded by the shared enumeration budget. Only the
    listing resolves in-tree file links; the turn snapshots never do. `explicit` resources (registered,
    pinned, explicitly written) are looked up directly even when their directory stayed outside the budget. */
export function localFiles(topic: Topic, linkFiles = false, explicit?: Iterable<ResourceRef>): Map<ResourceRef, LocalFile> {
  const scan = scanOpen(topic, linkFiles);
  scanRunSync(scan);
  if (!scan.realRoot) return scan.files;
  let names: string[] = [];
  if (scan.skipped.has(dirResource(topic.id, ''))) {
    try {
      names = readdirSync(scan.root);
    } catch (error) {
      missing(error);
      return scan.files;
    }
  }
  for (const rel of priorityPaths(topic, names, explicit)) {
    const resource = topicResource(topic.id, rel);
    if (!scan.files.has(resource)) {
      const found = directFileSync(scan, rel);
      if (found) scan.files.set(resource, found);
    }
  }
  return scan.files;
}

async function scanAsyncWithPriority(topic: Topic, linkFiles: boolean, explicit?: Iterable<ResourceRef>): Promise<FileSnapshot> {
  const scan = scanOpen(topic, linkFiles);
  await scanRunAsync(scan);
  if (!scan.realRoot) return { files: scan.files, skipped: scan.skipped };
  const root = dirResource(topic.id, '');
  const names = scan.skipped.has(root) ? await readdir(scan.root).catch(missing) : [];
  if (!names) {
    scan.skipped.delete(root);
    return { files: scan.files, skipped: scan.skipped };
  }
  const rels = priorityPaths(topic, names, explicit);
  for (let at = 0; at < rels.length; at += STAT_BATCH) {
    const batch = rels.slice(at, at + STAT_BATCH);
    const found = await Promise.all(batch.map((rel) =>
      scan.files.has(topicResource(topic.id, rel)) ? undefined : directFileAsync(scan, rel)));
    batch.forEach((rel, i) => {
      const resource = topicResource(topic.id, rel);
      if (found[i]) scan.files.set(resource, found[i]);
    });
  }
  return { files: scan.files, skipped: scan.skipped };
}

/** Asynchronous bounded work listing: same semantics as `localFiles` without blocking the event loop. */
export async function localFilesAsync(topic: Topic, linkFiles = false, explicit?: Iterable<ResourceRef>): Promise<Map<ResourceRef, LocalFile>> {
  return (await scanAsyncWithPriority(topic, linkFiles, explicit)).files;
}

/** The turn snapshots use the same enumeration asynchronously: no synchronous stat loop inside a turn boundary. */
export async function snapshotFiles(topic: Topic, explicit?: Iterable<ResourceRef>): Promise<FileSnapshot> {
  return scanAsyncWithPriority(topic, false, explicit);
}
