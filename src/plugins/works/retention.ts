import { lstat, readdir, realpath } from 'node:fs/promises';
import { realpathSync, type Dirent, type Stats } from 'node:fs';
import { dirname, extname, join } from 'node:path';
import { dirVersion, fileVersion, measureTree, parseResource, removePath, resourceWithin, topicPathResource } from 'hostlet/sdk';
import type { MeasureTreeOptions, ResourceMarks, ResourceProtection, ResourceRetention, ResourceRef, StorageCategory, SystemTopicRecord, Topic, TopicCleanupEntry, TopicResourceZone } from 'hostlet/sdk';
import { relativeFile } from './resource.ts';

/** The topic folders with a meaning of their own. Anything else at the topic root nobody declared is `other`. */
const folders = ['artifacts', 'attachments', 'tmp'] as const;
/** Topic-root entries the host itself writes; plugins add theirs through the `topic.records` hook. */
export const coreRecordEntries: readonly SystemTopicRecord[] = [
  { name: 'topic.json', owner: 'core', about: '主题元信息与目录引用' },
  { name: 'channel.jsonl', owner: 'core', about: '主题频道消息记录' },
  { name: 'summary.md', owner: 'core', about: '主题当前状态摘要' },
  { name: '.git', owner: 'core', about: 'Git 仓库元数据' },
];
export const coreRecords: readonly string[] = coreRecordEntries.map((entry) => entry.name);

/** Whether `name` is a root record: an exact name, or a simple `*` prefix/suffix glob such as `.venv-*` or `*.local`. */
export function isRecordName(name: string, records: readonly string[]): boolean {
  return records.some((record) => {
    if (!record.includes('*')) return record === name;
    const starts = record.startsWith('*'), ends = record.endsWith('*');
    const middle = record.slice(starts ? 1 : 0, ends ? record.length - 1 : record.length);
    if (!middle || middle.includes('*')) return false;
    if (starts && ends) return name.includes(middle);
    return starts ? name.endsWith(middle) : name.startsWith(middle);
  });
}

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

export function retentionChecker({ retained = [], pinned }: RetentionMarks): (resource: string) => ResourceRetention {
  const retainedSet = new Set(retained);
  const pinnedSet = new Set(pinned);
  return (resource: string) => ({
    retained: retainedSet.has(resource),
    protected: pinnedSet.has(resource) || retainedSet.has(resource)
      || (retained.length > 0 && retained.some((root) => resourceWithin(resource, root as ResourceRef))),
  });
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
/** One lookup per folder: the volume's own case rules decide, as they do for Git (`.GIT` counts on a case-insensitive volume). */
async function isCheckout(dir: string): Promise<boolean> {
  return !!(await fileStat(join(dir, GIT_MARKER)));
}
/** Some folder from the topic root (included: a topic folder may itself be a checkout) up to `file` (not included) is a checkout root. */
async function insideCheckout(base: string, file: string): Promise<boolean> {
  for (let dir = dirname(file); relativeFile(base, dir) !== undefined; dir = dirname(dir)) {
    if (await isCheckout(dir)) return true;
    if (dir === base) break;
  }
  return false;
}
/**
 * Measure a folder whole and find checkouts in the same walk: `gitDescendant` strictly below it, `gitAny` including the
 * folder itself. The walk matches the marker without case, a superset of `isCheckout` on any volume, so it only ever
 * keeps more. Removal decides on `gitAny` from this last walk, so a checkout made after earlier checks still stops it.
 */
async function measureUnit(dir: string, stat: Stats, options?: MeasureTreeOptions) {
  const measured = await measureTree(dir, stat.mtimeMs, undefined, GIT_MARKER, options);
  const marked = measured.marked ?? [];
  return { ...measured, gitDescendant: marked.some((path) => path !== dir), gitAny: marked.length > 0 };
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
  /** Topic-root names that are records (the host's, declared by plugins, or the owner's whitelist); never `other`. */
  records?: readonly string[];
  /** Abort scanning promptly when the enclosing storage scan times out. */
  signal?: AbortSignal;
};

export async function cleanupCandidates(topic: Topic, policy: Policy): Promise<CleanupUnit[]> {
  policy.signal?.throwIfAborted();
  if (topic.deletedAt !== null || topic.archivedAt !== null) return [];
  let base: string;
  try { base = await realpath(topic.dir); }
  catch (error) { if (disappeared(error)) return []; throw error; }
  // A topic folder that is itself a checkout keeps everything in it: its tracked files are the repository's.
  if (await isCheckout(base)) return [];
  const mounted = policy.mounted.filter((root) => relativeFile(join(base, 'tmp'), root) !== undefined);
  const isMounted = (file: string) => mounted.some((root) => relativeFile(root, file) !== undefined);
  const containsMounted = (dir: string) => mounted.some((root) => relativeFile(dir, root) !== undefined);
  const knownGitRoots = new Set<string>();
  const hasKnownGitDescendant = (dir: string) => {
    for (const root of knownGitRoots) {
      if (root !== dir && relativeFile(dir, root) !== undefined) return true;
    }
    return false;
  };
  const eligible: CleanupUnit[] = [];
  let ops = 0;
  const yieldLoop = async () => {
    policy.signal?.throwIfAborted();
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
    if (!stat.isDirectory() || knownGitRoots.has(file) || await isCheckout(file)) return;
    const partial = hasProtectedDescendant(resource, policy.marks)
      || (zone === 'tmp' && containsMounted(file))
      || hasKnownGitDescendant(file);
    const measured = partial ? undefined : await measureUnit(file, stat, { signal: policy.signal, stopAtMarker: true });
    if (measured?.marked) {
      for (const root of measured.marked) knownGitRoots.add(root);
    }
    // A folder holding a checkout below it is split like one holding a mounted worktree; one that became a checkout is kept.
    if (measured?.gitAny && !measured.gitDescendant) return;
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
      const records = policy.records ?? coreRecords;
      for (const entry of await directoryEntries(base)) {
        if ((folders as readonly string[]).includes(entry.name) || isRecordName(entry.name, records) || entry.isSymbolicLink() || (!entry.isFile() && !entry.isDirectory())) continue;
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

/** Values that can change while removal waits between retries; functions are read again before each attempt. */
type Refreshable<T> = T | (() => T);
type RemovalPolicy = Omit<Policy, 'zones' | 'activeTmp' | 'mounted' | 'marks'> & {
  activeTmp: Refreshable<boolean>;
  mounted: Refreshable<readonly string[]>;
  marks: Refreshable<RetentionMarks>;
};

function currentRemovalPolicy(policy: RemovalPolicy): Omit<Policy, 'zones'> {
  return {
    ...policy,
    activeTmp: typeof policy.activeTmp === 'function' ? policy.activeTmp() : policy.activeTmp,
    mounted: typeof policy.mounted === 'function' ? policy.mounted() : policy.mounted,
    marks: typeof policy.marks === 'function' ? policy.marks() : policy.marks,
  };
}

/** Verify one requested entry directly (without rescanning the whole topic) and remove it asynchronously. */
export async function removeVerifiedTarget(
  topic: Topic,
  target: { resource: string; version: string },
  policy: RemovalPolicy,
): Promise<TopicCleanupEntry | undefined> {
  const initial = currentRemovalPolicy(policy);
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
    if (initial.activeTmp) return;
    zone = 'tmp';
  } else {
    const records = initial.records ?? coreRecords;
    if (isRecordName(top, records)) return;
    zone = 'other';
  }
  const resource = topicPathResource(topic.id, path);
  if (resource !== target.resource) return;
  if (resourceRetention(resource, initial.marks).protected) return;
  if ((zone === 'tmp' || zone === 'attachments') && resourceRetention(topicPathResource(topic.id, zone), initial.marks).protected) return;
  let base: string;
  try { base = await realpath(topic.dir); }
  catch (error) { if (disappeared(error)) return; throw error; }
  const file = join(base, path);
  if (relativeFile(base, file) === undefined || file === base) return;
  const mounted = initial.mounted.filter((root) => relativeFile(join(base, 'tmp'), root) !== undefined);
  if (zone === 'tmp' && mounted.some((root) => relativeFile(root, file) !== undefined)) return;

  const latest = await fileStat(file);
  if (!latest) return;
  let real: string;
  try { real = await realpath(file); }
  catch (error) { if (disappeared(error)) return; throw error; }
  if (real !== file) return;

  const stale = new Error('cleanup target changed');
  /** Re-verify the current keep rules, target version, its path and any checkout at or below it before each attempt. */
  const unchanged = async () => {
    if (topic.deletedAt !== null || topic.archivedAt !== null) return false;
    const current = currentRemovalPolicy(policy);
    const marks = current.marks;
    if (zone === 'tmp' && current.activeTmp) return false;
    if (resourceRetention(resource, marks).protected) return false;
    if ((zone === 'tmp' || zone === 'attachments') && resourceRetention(topicPathResource(topic.id, zone), marks).protected) return false;
    const mounted = current.mounted.filter((root) => relativeFile(join(base, 'tmp'), root) !== undefined);
    if (zone === 'tmp' && mounted.some((root) => relativeFile(root, file) !== undefined)) return false;
    if (latest.isDirectory()) {
      if (zone === 'attachments' || hasProtectedDescendant(resource, marks)) return false;
      if (zone === 'tmp' && mounted.some((root) => relativeFile(file, root) !== undefined)) return false;
    }
    const stat = await fileStat(file);
    if (!stat) return false;
    let real: string;
    try { real = await realpath(file); }
    catch (error) { if (disappeared(error)) return false; throw error; }
    if (real !== file) return false;
    if (latest.isDirectory()) {
      if (!stat.isDirectory()) return false;
      const measured = await measureUnit(file, stat, { stopAtMarker: true });
      if (measured.gitAny || await insideCheckout(base, file)) return false;
      return dirVersion(stat, measured.files, measured.bytes, measured.newest) === target.version;
    }
    return stat.isFile() && fileVersion(stat) === target.version && !(await insideCheckout(base, file));
  };
  if (latest.isDirectory()) {
    if (zone === 'attachments') return;
    if (hasProtectedDescendant(resource, initial.marks)) return;
    if (zone === 'tmp' && mounted.some((root) => relativeFile(file, root) !== undefined)) return;
    // Match the scanned directory identity (dev, ino, mtime) and reuse its measured file/byte counts.
    const parts = target.version.split(':');
    if (parts[0] !== 'dir' || parts.length !== 7) return;
    const [dev, ino, mtimeMs, files, bytes, newest] = parts.slice(1).map(Number);
    if (latest.dev !== dev || latest.ino !== ino || latest.mtimeMs !== mtimeMs) return;
    // Git is judged last, after the slow walk, so a repository made around the target meanwhile still stops removal.
    if ((await measureUnit(file, latest, { stopAtMarker: true })).gitAny || await insideCheckout(base, file)) return;
    try {
      await removePath(file, {
        recursive: true, force: true,
        prepare: async () => {
          if (!await unchanged()) throw stale;
        },
      });
    } catch (error) {
      if (error === stale || disappeared(error)) return;
      throw error;
    }
    return {
      topicId: topic.id, resource, path, zone, category: 'file', isDir: true,
      files: files!, bytes: bytes!, modifiedAt: newest!, version: target.version,
    };
  }

  if (latest.isFile()) {
    if (fileVersion(latest) !== target.version) return;
    if (await insideCheckout(base, file)) return;
    try {
      await removePath(file, {
        prepare: async () => {
          if (!await unchanged()) throw stale;
        },
      });
    } catch (error) {
      if (error === stale || disappeared(error)) return;
      throw error;
    }
    return {
      topicId: topic.id, resource, path, zone, category: storageCategory(path, false), isDir: false,
      files: 1, bytes: latest.size, modifiedAt: latest.mtimeMs, version: target.version,
    };
  }
}

/** The keep rules for one resource of a live topic, judged as cleanup judges them. */
/** The four keep rules on one resource, judged from the record: shared by the synchronous and the full query. */
function marksAt(address: string, file: string, base: string, policy: Pick<Policy, 'marks' | 'mounted'>): ResourceMarks {
  const mounted = policy.mounted.filter((root) => relativeFile(join(base, 'tmp'), root) !== undefined);
  const { retained = [], pinned } = policy.marks;
  return {
    retained: retained.some((root) => resourceWithin(address, root as ResourceRef)),
    pinned: pinned.includes(address),
    mounted: mounted.some((root) => relativeFile(root, file) !== undefined),
    protectedDescendant: hasProtectedDescendant(address as ResourceRef, policy.marks) || mounted.some((root) => root !== file && relativeFile(file, root) !== undefined),
  };
}

/** Where a topic resource is on disk: its canonical address and file inside the topic's real folder. */
function located(topic: Topic, resource: string, base: string) {
  const parsed = parseResource(resource);
  if (parsed?.kind !== 'topic' || parsed.topicId !== topic.id) return;
  const file = parsed.path ? join(base, parsed.path) : base;
  if (relativeFile(base, file) === undefined) return;
  return { address: topicPathResource(topic.id, parsed.path), file };
}

/**
 * The keep marks on one topic resource, read synchronously from what is recorded now: kept, pinned, mounted, or holding
 * any of those below it. For a caller that must decide and act without yielding (removing a folder right after).
 * Undefined outside a live topic or a path outside it. Says nothing about Git checkouts; `resourceProtection` does.
 */
export function resourceMarks(topic: Topic, resource: string, policy: Pick<Policy, 'marks' | 'mounted'>): ResourceMarks | undefined {
  if (topic.deletedAt !== null || topic.archivedAt !== null) return;
  let base: string;
  try { base = realpathSync.native(topic.dir); } catch { return; }
  const at = located(topic, resource, base);
  return at && marksAt(at.address, at.file, base, policy);
}

export async function resourceProtection(
  topic: Topic, resource: string, policy: Pick<Policy, 'marks' | 'mounted'>,
): Promise<ResourceProtection | undefined> {
  if (topic.deletedAt !== null || topic.archivedAt !== null) return;
  let base: string;
  try { base = await realpath(topic.dir); }
  catch (error) { if (disappeared(error)) return; throw error; }
  const at = located(topic, resource, base);
  if (!at) return;
  const { file } = at;
  const stat = await fileStat(file);
  const directory = !!stat?.isDirectory() && file !== base;
  const measured = directory ? await measureUnit(file, stat!) : undefined;
  // The same answer cleanup gives: the folder's own marker, as the volume or the case-blind walk sees it.
  const self = directory && (await isCheckout(file) || (!!measured?.gitAny && !measured.gitDescendant) || (measured?.marked ?? []).includes(file));
  return {
    ...marksAt(at.address, file, base, policy),
    gitSelf: self || (file !== base && await insideCheckout(base, file)),
    // Reported on its own: a checkout (or a folder inside one) may still hold another repository below it.
    gitDescendant: !!measured?.gitDescendant,
  };
}
