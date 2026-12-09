import { lstat, readdir, realpath, rm, unlink } from 'node:fs/promises';
import type { Dirent, Stats } from 'node:fs';
import { dirname, extname, join } from 'node:path';
import { dirVersion, fileVersion, measureTree, parseResource, resourceWithin, topicPathResource } from 'hostlet/sdk';
import type { ResourceProtection, ResourceRetention, ResourceRef, StorageCategory, Topic, TopicCleanupEntry, TopicResourceZone } from 'hostlet/sdk';
import { relativeFile } from './resource.ts';

/** The topic folders with a meaning of their own. Anything else at the topic root nobody declared is `other`. */
const folders = ['artifacts', 'attachments', 'tmp'] as const;
/** Topic-root entries the host itself writes; plugins add theirs through the `topic.records` hook. */
export const coreRecords = ['topic.json', 'channel.jsonl', 'summary.md', '.git'];

const IMAGE_EXTS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg', '.bmp', '.ico', '.avif', '.heic', '.heif', '.tif', '.tiff',
]);
const MEDIA_EXTS = new Set([
  '.mp4', '.mov', '.webm', '.mkv', '.avi', '.m4v', '.wmv', '.flv',
  '.mp3', '.wav', '.m4a', '.ogg', '.oga', '.flac', '.aac', '.opus', '.wma',
]);

export function storageCategory(path: string, isDir: boolean): StorageCategory {
  if (isDir) return 'file';
  const ext = extname(path).toLowerCase();
  if (IMAGE_EXTS.has(ext)) return 'image';
  if (MEDIA_EXTS.has(ext)) return 'media';
  return 'file';
}

export function storageZone(path: string): TopicResourceZone | undefined {
  return folders.find((zone) => path === zone || path.startsWith(zone + '/'));
}

export function managedResource(topicId: string, resource: string) {
  const at = parseResource(resource);
  if (at?.kind !== 'topic' || at.topicId !== topicId) return;
  const zone = storageZone(at.path);
  if (zone) return { path: at.path, zone };
}

export interface RetentionMarks {
  retained?: string[];
  pinned: string[];
}

export function resourceRetention(resource: string, { retained = [], pinned }: RetentionMarks): ResourceRetention {
  return {
    retained: retained.includes(resource),
    protected: pinned.includes(resource) || retained.some((root) => resourceWithin(resource, root as ResourceRef)),
  };
}

function hasProtectedDescendant(resource: ResourceRef, { retained = [], pinned }: RetentionMarks): boolean {
  return pinned.some((item) => resourceWithin(item, resource))
    || retained.some((root) => resourceWithin(root, resource));
}

/**
 * Git checkouts are never cleanup units: a worktree may hold unmerged, uncommitted or locked work, and removing its
 * folder would leave the repository's registration behind. A checkout root is a folder holding `.git` (a directory, or
 * the file a linked worktree has). This is the one place the rule is decided; scanning, verified removal and
 * `protection()` all ask here.
 */
const GIT_MARKER = '.git';
async function isCheckout(dir: string): Promise<boolean> {
  if (await fileStat(join(dir, GIT_MARKER))) return true;
  // A case-sensitive volume can still hold a `.GIT` Git accepts elsewhere; the name is matched without case either way.
  return (await directoryEntries(dir)).some((entry) => entry.name.toLowerCase() === GIT_MARKER);
}
/** Some folder from the topic root (included: a topic folder may itself be a checkout) up to `file` (not included) is a checkout root. */
async function insideCheckout(base: string, file: string): Promise<boolean> {
  for (let dir = dirname(file); relativeFile(base, dir) !== undefined; dir = dirname(dir)) {
    if (await isCheckout(dir)) return true;
    if (dir === base) break;
  }
  return false;
}
/** Measure a folder whole, and say whether a checkout sits strictly below it. */
async function measureUnit(dir: string, stat: Stats) {
  const measured = await measureTree(dir, stat.mtimeMs, undefined, GIT_MARKER);
  return { ...measured, gitDescendant: (measured.marked ?? []).some((path) => path !== dir) };
}

const disappeared = (error: unknown) => ['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '');
async function fileStat(path: string): Promise<Stats | undefined> {
  try { return await lstat(path); }
  catch (error) { if (!disappeared(error)) throw error; }
}
async function directoryEntries(path: string): Promise<Dirent[]> {
  try { return await readdir(path, { withFileTypes: true }); }
  catch (error) { if (disappeared(error)) return []; throw error; }
}

export type CleanupUnit = TopicCleanupEntry & { file: string; stat: Stats };

type Policy = {
  /** Only `tmp`, `attachments` and `other` are ever scanned; `artifacts` is never touched. */
  zones: readonly Exclude<TopicResourceZone, 'artifacts'>[];
  activeTmp: boolean;
  mounted: readonly string[];
  marks: RetentionMarks;
  /** Topic-root names that are records (the host's and those plugins declare); never `other`. */
  records?: ReadonlySet<string>;
};

export async function cleanupCandidates(topic: Topic, policy: Policy): Promise<CleanupUnit[]> {
  if (topic.deletedAt !== null || topic.archivedAt !== null) return [];
  let base: string;
  try { base = await realpath(topic.dir); }
  catch (error) { if (disappeared(error)) return []; throw error; }
  // A topic folder that is itself a checkout keeps everything in it: its tracked files are the repository's.
  if (await isCheckout(base)) return [];
  const mounted = policy.mounted.filter((root) => relativeFile(join(base, 'tmp'), root) !== undefined);
  const isMounted = (file: string) => mounted.some((root) => relativeFile(root, file) !== undefined);
  const containsMounted = (dir: string) => mounted.some((root) => relativeFile(dir, root) !== undefined);
  const eligible: CleanupUnit[] = [];
  let ops = 0;
  const yieldLoop = async () => {
    if ((++ops & 255) === 0) await new Promise<void>((resolve) => setImmediate(resolve));
  };

  /** Walk attachments/ down to individual unprotected files so each image/media/file can be inspected or retained. */
  async function walkFiles(path: string, zone: 'attachments', stat: Stats): Promise<void> {
    await yieldLoop();
    const file = join(base, path), resource = topicPathResource(topic.id, path);
    if (resourceRetention(resource, policy.marks).protected) return;
    if (stat.isFile()) {
      eligible.push({
        topicId: topic.id, resource, path, file, zone,
        category: storageCategory(path, false), isDir: false,
        files: 1, bytes: stat.size, modifiedAt: stat.mtimeMs, version: fileVersion(stat), stat,
      });
      return;
    }
    if (!stat.isDirectory() || await isCheckout(file)) return;
    for (const entry of await directoryEntries(file)) {
      if (entry.isSymbolicLink() || (!entry.isFile() && !entry.isDirectory())) continue;
      const child = path + '/' + entry.name;
      const st = await fileStat(join(base, child));
      if (st) await walkFiles(child, zone, st);
    }
  }

  /** Collect unprotected whole-directory or single-file units under `tmp/` and `other`. */
  async function walkUnits(path: string, zone: 'tmp' | 'other', stat: Stats): Promise<void> {
    await yieldLoop();
    const file = join(base, path), resource = topicPathResource(topic.id, path);
    if (zone === 'tmp' && isMounted(file)) return;
    if (resourceRetention(resource, policy.marks).protected) return;
    if (stat.isFile()) {
      eligible.push({
        topicId: topic.id, resource, path, file, zone,
        category: storageCategory(path, false), isDir: false,
        files: 1, bytes: stat.size, modifiedAt: stat.mtimeMs, version: fileVersion(stat), stat,
      });
      return;
    }
    if (!stat.isDirectory() || await isCheckout(file)) return;
    const partial = hasProtectedDescendant(resource, policy.marks) || (zone === 'tmp' && containsMounted(file));
    const measured = partial ? undefined : await measureUnit(file, stat);
    // A folder holding a checkout below it is split like one holding a mounted worktree.
    if (measured && !measured.gitDescendant) {
      eligible.push({
        topicId: topic.id, resource, path, file, zone,
        category: 'file', isDir: true,
        files: measured.files, bytes: measured.bytes, modifiedAt: measured.newest,
        version: dirVersion(stat, measured.files, measured.bytes, measured.newest), stat,
      });
      return;
    }
    for (const entry of await directoryEntries(file)) {
      if (entry.isSymbolicLink() || (!entry.isFile() && !entry.isDirectory())) continue;
      const child = path + '/' + entry.name;
      const st = await fileStat(join(base, child));
      if (st) await walkUnits(child, zone, st);
    }
  }

  for (const zone of policy.zones) {
    if (zone === 'other') {
      const records = policy.records ?? new Set(coreRecords);
      for (const entry of await directoryEntries(base)) {
        if ((folders as readonly string[]).includes(entry.name) || records.has(entry.name) || entry.isSymbolicLink() || (!entry.isFile() && !entry.isDirectory())) continue;
        const st = await fileStat(join(base, entry.name));
        if (st) await walkUnits(entry.name, 'other', st);
      }
      continue;
    }
    const root = join(base, zone);
    if (zone === 'tmp' && policy.activeTmp) continue;
    const rootStat = await fileStat(root);
    if (!rootStat?.isDirectory() || await isCheckout(root)) continue;
    if (resourceRetention(topicPathResource(topic.id, zone), policy.marks).protected) continue;
    if (zone === 'attachments') {
      await walkFiles(zone, 'attachments', rootStat);
      continue;
    }
    for (const entry of await directoryEntries(root)) {
      if (entry.isSymbolicLink() || (!entry.isFile() && !entry.isDirectory())) continue;
      const path = zone + '/' + entry.name;
      const st = await fileStat(join(base, path));
      if (st) await walkUnits(path, 'tmp', st);
    }
  }
  return eligible;
}

export function inventoryEntry({ topicId, resource, path, zone, category, isDir, files, bytes, modifiedAt, version }: CleanupUnit): TopicCleanupEntry {
  return { topicId, resource, path, zone, category, isDir, files, bytes, modifiedAt, version };
}

/** Verify one requested entry directly (without rescanning the whole topic) and remove it asynchronously. */
export async function removeVerifiedTarget(
  topic: Topic,
  target: { resource: string; version: string },
  policy: Omit<Policy, 'zones'>,
): Promise<TopicCleanupEntry | undefined> {
  if (topic.deletedAt !== null || topic.archivedAt !== null) return;
  const parsed = parseResource(target.resource);
  if (parsed?.kind !== 'topic' || parsed.topicId !== topic.id || !parsed.path) return;
  const path = parsed.path;
  if (path === 'tmp' || path === 'attachments') return;
  const top = path.split('/')[0]!;
  if (top === 'artifacts') return;
  let zone: Exclude<TopicResourceZone, 'artifacts'>;
  if (top === 'attachments') zone = 'attachments';
  else if (top === 'tmp') {
    if (policy.activeTmp) return;
    zone = 'tmp';
  } else {
    const records = policy.records ?? new Set(coreRecords);
    if (records.has(top)) return;
    zone = 'other';
  }
  const resource = topicPathResource(topic.id, path);
  if (resource !== target.resource) return;
  if (resourceRetention(resource, policy.marks).protected) return;
  if ((zone === 'tmp' || zone === 'attachments') && resourceRetention(topicPathResource(topic.id, zone), policy.marks).protected) return;
  let base: string;
  try { base = await realpath(topic.dir); }
  catch (error) { if (disappeared(error)) return; throw error; }
  const file = join(base, path);
  if (relativeFile(base, file) === undefined || file === base) return;
  const mounted = policy.mounted.filter((root) => relativeFile(join(base, 'tmp'), root) !== undefined);
  if (zone === 'tmp' && mounted.some((root) => relativeFile(root, file) !== undefined)) return;

  const latest = await fileStat(file);
  if (!latest) return;
  let real: string;
  try { real = await realpath(file); }
  catch (error) { if (disappeared(error)) return; throw error; }
  if (real !== file) return;
  if (await insideCheckout(base, file)) return;

  if (latest.isDirectory()) {
    if (zone === 'attachments') return;
    if (hasProtectedDescendant(resource, policy.marks)) return;
    if (zone === 'tmp' && mounted.some((root) => relativeFile(file, root) !== undefined)) return;
    // Match the scanned directory identity (dev, ino, mtime) and reuse its measured file/byte counts.
    const parts = target.version.split(':');
    if (parts[0] !== 'dir' || parts.length !== 7) return;
    const [dev, ino, mtimeMs, files, bytes, newest] = parts.slice(1).map(Number);
    if (latest.dev !== dev || latest.ino !== ino || latest.mtimeMs !== mtimeMs) return;
    if (await isCheckout(file) || (await measureUnit(file, latest)).gitDescendant) return;
    try {
      await rm(file, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
    } catch (error) {
      if (disappeared(error)) return;
      throw error;
    }
    return {
      topicId: topic.id, resource, path, zone, category: 'file', isDir: true,
      files: files!, bytes: bytes!, modifiedAt: newest!, version: target.version,
    };
  }

  if (latest.isFile()) {
    if (fileVersion(latest) !== target.version) return;
    try {
      await unlink(file);
    } catch (error) {
      if (disappeared(error)) return;
      throw error;
    }
    return {
      topicId: topic.id, resource, path, zone, category: storageCategory(path, false), isDir: false,
      files: 1, bytes: latest.size, modifiedAt: latest.mtimeMs, version: target.version,
    };
  }
}

/** The keep rules for one resource of a live topic, judged as cleanup judges them. */
export async function resourceProtection(
  topic: Topic, resource: string, policy: Pick<Policy, 'marks' | 'mounted'>,
): Promise<ResourceProtection | undefined> {
  if (topic.deletedAt !== null || topic.archivedAt !== null) return;
  const parsed = parseResource(resource);
  if (parsed?.kind !== 'topic' || parsed.topicId !== topic.id) return;
  const address = topicPathResource(topic.id, parsed.path);
  let base: string;
  try { base = await realpath(topic.dir); }
  catch (error) { if (disappeared(error)) return; throw error; }
  const file = parsed.path ? join(base, parsed.path) : base;
  if (relativeFile(base, file) === undefined) return;
  const mounted = policy.mounted.filter((root) => relativeFile(join(base, 'tmp'), root) !== undefined);
  const { retained = [], pinned } = policy.marks;
  const stat = await fileStat(file);
  const directory = !!stat?.isDirectory() && file !== base;
  const self = directory && await isCheckout(file);
  return {
    retained: retained.some((root) => resourceWithin(address, root as ResourceRef)),
    pinned: pinned.includes(address),
    mounted: mounted.some((root) => relativeFile(root, file) !== undefined),
    protectedDescendant: hasProtectedDescendant(address, policy.marks) || mounted.some((root) => root !== file && relativeFile(file, root) !== undefined),
    gitSelf: self || (file !== base && await insideCheckout(base, file)),
    // Reported on its own: a checkout (or a folder inside one) may still hold another repository below it.
    gitDescendant: directory && (await measureUnit(file, stat!)).gitDescendant,
  };
}
