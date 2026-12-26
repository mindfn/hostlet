import { lstat, readdir, realpath } from 'node:fs/promises';
import { realpathSync, type Dirent, type Stats } from 'node:fs';
import { dirname, extname, join } from 'node:path';
import { dirVersion, fileVersion, measurePath, measureTree, parseResource, removePath, resourceWithin, topicPathResource } from 'hostlet/sdk';
import type { MeasureTreeOptions, ResourceMarks, ResourceProtection, ResourceRetention, ResourceRef, StorageCategory, SystemTopicRecord, Topic, TopicCleanupEntry, TopicResourceZone } from 'hostlet/sdk';
import { relativeFile } from './resource.ts';

/** The topic folders with a meaning of their own. Anything else at the topic root nobody declared is `other`. */
const folders = ['artifacts', 'attachments', 'tmp'] as const;
/** Topic-root entries the host itself writes; plugins add theirs through `works.registerTopicRecords`. */
export const coreRecordEntries: readonly SystemTopicRecord[] = [
  { name: 'topic.json', owner: 'core', about: '主题元信息与目录引用' },
  { name: 'channel.jsonl', owner: 'core', about: '主题频道消息记录' },
  { name: 'summary.md', owner: 'core', about: '主题当前状态摘要' },
  { name: 'traces', owner: 'core', about: '成员回合执行轨迹' },
  { name: '.attachment-refs', owner: 'core', about: '聊天附件引用记录' },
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
const unreadable = (error: unknown) => ['EPERM', 'EACCES', 'EBUSY'].includes((error as NodeJS.ErrnoException).code ?? '');
const CHILD_CONCURRENCY = 32;

async function mapBounded<T>(items: readonly T[], limit: number, fn: (item: T) => Promise<void>, signal?: AbortSignal): Promise<void> {
  if (!items.length) return;
  let cursor = 0;
  const worker = async () => {
    while (cursor < items.length) {
      signal?.throwIfAborted();
      await fn(items[cursor++]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

async function fileStat(path: string): Promise<Stats | undefined> {
  try { return await lstat(path); }
  catch (error) { if (!disappeared(error) && !unreadable(error)) throw error; }
}
async function directoryEntries(path: string): Promise<Dirent[]> {
  try { return await readdir(path, { withFileTypes: true }); }
  catch (error) { if (disappeared(error) || unreadable(error)) return []; throw error; }
}

export type CleanupUnit = TopicCleanupEntry & { file: string; stat: Stats };

export interface TopicScan {
  usage: { files: number; bytes: number };
  candidates: CleanupUnit[];
}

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

async function walkTopic(topic: Topic, policy: Policy, collectUsage: boolean): Promise<TopicScan> {
  policy.signal?.throwIfAborted();
  const usage = { files: 0, bytes: 0 };
  const addUsage = (delta: { files: number; bytes: number }) => {
    usage.files += delta.files;
    usage.bytes += delta.bytes;
  };
  const countPath = async (file: string, stat?: Stats) => {
    if (!collectUsage) return;
    if (stat?.isFile()) {
      usage.files += 1;
      usage.bytes += stat.size;
      return;
    }
    if (stat?.isDirectory()) {
      addUsage(await measureTree(file, stat.mtimeMs, undefined, undefined, { signal: policy.signal, statDirs: false }));
      return;
    }
    addUsage(await measurePath(file, { signal: policy.signal }));
  };

  if (topic.deletedAt !== null || topic.archivedAt !== null) {
    if (collectUsage) await countPath(topic.dir);
    return { usage, candidates: [] };
  }
  let base: string;
  try { base = await realpath(topic.dir); }
  catch (error) {
    if (disappeared(error) || unreadable(error)) return { usage, candidates: [] };
    throw error;
  }
  // A topic folder that is itself a checkout keeps everything in it: its tracked files are the repository's.
  if (await isCheckout(base)) {
    if (collectUsage) await countPath(base);
    return { usage, candidates: [] };
  }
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

  /** Walk attachments/ down to individual unprotected files so each image/media/file can be inspected or retained. */
  async function walkFiles(path: string, zone: 'attachments', stat: Stats): Promise<void> {
    policy.signal?.throwIfAborted();
    const file = join(base, path), resource = topicPathResource(topic.id, path);
    if (resourceRetention(resource, policy.marks).protected) {
      await countPath(file, stat);
      return;
    }
    if (stat.isFile()) {
      if (collectUsage) {
        usage.files += 1;
        usage.bytes += stat.size;
      }
      eligible.push({
        topicId: topic.id, resource, path, file, zone,
        category: storageCategory(path, false), isDir: false,
        files: 1, bytes: stat.size, modifiedAt: stat.mtimeMs, version: fileVersion(stat), stat,
      });
      return;
    }
    if (!stat.isDirectory()) return;
    if (await isCheckout(file)) {
      await countPath(file, stat);
      return;
    }
    const entries = await directoryEntries(file);
    await mapBounded(entries, CHILD_CONCURRENCY, async (entry) => {
      if (entry.isSymbolicLink() || (!entry.isFile() && !entry.isDirectory())) return;
      const child = path + '/' + entry.name;
      const st = await fileStat(join(base, child));
      if (st) await walkFiles(child, zone, st);
    }, policy.signal);
  }

  /** Collect unprotected whole-directory or single-file units under `tmp/` and `other`. */
  async function walkUnits(path: string, zone: 'tmp' | 'other', stat: Stats): Promise<void> {
    policy.signal?.throwIfAborted();
    const file = join(base, path), resource = topicPathResource(topic.id, path);
    if ((zone === 'tmp' && isMounted(file)) || resourceRetention(resource, policy.marks).protected) {
      await countPath(file, stat);
      return;
    }
    if (stat.isFile()) {
      if (collectUsage) {
        usage.files += 1;
        usage.bytes += stat.size;
      }
      eligible.push({
        topicId: topic.id, resource, path, file, zone,
        category: storageCategory(path, false), isDir: false,
        files: 1, bytes: stat.size, modifiedAt: stat.mtimeMs, version: fileVersion(stat), stat,
      });
      return;
    }
    if (!stat.isDirectory()) return;
    if (knownGitRoots.has(file) || await isCheckout(file)) {
      await countPath(file, stat);
      return;
    }
    const partial = hasProtectedDescendant(resource, policy.marks)
      || (zone === 'tmp' && containsMounted(file))
      || hasKnownGitDescendant(file);
    if (!partial) {
      const measured = await measureUnit(file, stat, { signal: policy.signal, stopAtMarker: true });
      if (measured.marked) {
        for (const root of measured.marked) knownGitRoots.add(root);
      }
      // A folder holding a checkout below it is split like one holding a mounted worktree; one that became a checkout is kept.
      if (measured.gitAny && !measured.gitDescendant) {
        await countPath(file, stat);
        return;
      }
      // Directories with unreadable descendants are split so only readable siblings are offered for cleanup.
      if (!measured.gitDescendant && !measured.unreadable) {
        if (collectUsage) addUsage(measured);
        eligible.push({
          topicId: topic.id, resource, path, file, zone,
          category: 'file', isDir: true,
          files: measured.files, bytes: measured.bytes, modifiedAt: measured.newest,
          version: dirVersion(stat, measured.files, measured.bytes, measured.newest), stat,
        });
        return;
      }
    }
    const entries = await directoryEntries(file);
    await mapBounded(entries, CHILD_CONCURRENCY, async (entry) => {
      if (entry.isSymbolicLink() || (!entry.isFile() && !entry.isDirectory())) return;
      const child = path + '/' + entry.name;
      const st = await fileStat(join(base, child));
      if (st) await walkUnits(child, zone, st);
    }, policy.signal);
  }

  const records = policy.records ?? coreRecords;
  if (collectUsage) {
    const topEntries = await directoryEntries(base);
    await mapBounded(topEntries, CHILD_CONCURRENCY, async (entry) => {
      if (entry.isSymbolicLink() || (!entry.isFile() && !entry.isDirectory())) return;
      const childPath = join(base, entry.name);
      const st = await fileStat(childPath);
      if (!st) return;
      if (entry.name === 'artifacts') {
        await countPath(childPath, st);
        return;
      }
      if (entry.name === 'attachments') {
        if (!st.isDirectory()) { await countPath(childPath, st); return; }
        await walkFiles('attachments', 'attachments', st);
        return;
      }
      if (entry.name === 'tmp') {
        if (!st.isDirectory()) { await countPath(childPath, st); return; }
        if (policy.activeTmp || await isCheckout(childPath) || resourceRetention(topicPathResource(topic.id, 'tmp'), policy.marks).protected) {
          await countPath(childPath, st);
          return;
        }
        const tmpEntries = await directoryEntries(childPath);
        await mapBounded(tmpEntries, CHILD_CONCURRENCY, async (child) => {
          if (child.isSymbolicLink() || (!child.isFile() && !child.isDirectory())) return;
          const rel = 'tmp/' + child.name;
          const childSt = await fileStat(join(base, rel));
          if (childSt) await walkUnits(rel, 'tmp', childSt);
        }, policy.signal);
        return;
      }
      if (isRecordName(entry.name, records)) {
        await countPath(childPath, st);
        return;
      }
      await walkUnits(entry.name, 'other', st);
    }, policy.signal);
    return { usage, candidates: eligible };
  }

  for (const zone of policy.zones) {
    if (zone === 'other') {
      const entries = await directoryEntries(base);
      await mapBounded(entries, CHILD_CONCURRENCY, async (entry) => {
        if ((folders as readonly string[]).includes(entry.name) || isRecordName(entry.name, records) || entry.isSymbolicLink() || (!entry.isFile() && !entry.isDirectory())) return;
        const st = await fileStat(join(base, entry.name));
        if (st) await walkUnits(entry.name, 'other', st);
      }, policy.signal);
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
    const entries = await directoryEntries(root);
    await mapBounded(entries, CHILD_CONCURRENCY, async (entry) => {
      if (entry.isSymbolicLink() || (!entry.isFile() && !entry.isDirectory())) return;
      const path = zone + '/' + entry.name;
      const st = await fileStat(join(base, path));
      if (st) await walkUnits(path, 'tmp', st);
    }, policy.signal);
  }
  return { usage, candidates: eligible };
}

export async function cleanupCandidates(topic: Topic, policy: Policy): Promise<CleanupUnit[]> {
  return (await walkTopic(topic, policy, false)).candidates;
}

export async function scanTopic(topic: Topic, policy: Omit<Policy, 'zones'>): Promise<TopicScan> {
  return walkTopic(topic, { ...policy, zones: ['attachments', 'tmp', 'other'] }, true);
}

export function inventoryEntry({ topicId, resource, path, zone, category, isDir, files, bytes, modifiedAt, version }: CleanupUnit): TopicCleanupEntry {
  return { topicId, resource, path, zone, category, isDir, files, bytes, modifiedAt, version };
}

/** Values that can change while removal scans or waits between retries; functions are read again when judged. */
type Refreshable<T> = T | (() => T);
type RemovalPolicy = Omit<Policy, 'zones' | 'activeTmp' | 'mounted' | 'marks'> & {
  activeTmp: Refreshable<boolean>;
  mounted: Refreshable<readonly string[]>;
  marks: Refreshable<RetentionMarks>;
};

function currentValue<T>(value: Refreshable<T>): T {
  return typeof value === 'function' ? (value as () => T)() : value;
}

/** Verify one requested entry directly (without rescanning the whole topic) and remove it asynchronously. */
export async function removeVerifiedTarget(
  topic: Topic,
  target: { resource: string; version: string },
  policy: RemovalPolicy,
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
  else if (top === 'tmp') zone = 'tmp';
  else {
    const records = policy.records ?? coreRecords;
    if (isRecordName(top, records)) return;
    zone = 'other';
  }
  const resource = topicPathResource(topic.id, path);
  if (resource !== target.resource) return;
  let base: string;
  try { base = await realpath(topic.dir); }
  catch (error) { if (disappeared(error) || unreadable(error)) return; throw error; }
  const file = join(base, path);
  if (relativeFile(base, file) === undefined || file === base) return;

  const directoryTarget = target.version.startsWith('dir:');
  const currentMarks = () => currentValue(policy.marks);
  /** The keep rules at this moment; `directory` includes the protected-descendant rule. */
  const protectedNow = (marks: RetentionMarks, directory: boolean) => {
    if (resourceRetention(resource, marks).protected) return true;
    if ((zone === 'tmp' || zone === 'attachments') && resourceRetention(topicPathResource(topic.id, zone), marks).protected) return true;
    if (directory && hasProtectedDescendant(resource, marks)) return true;
    if (zone !== 'tmp') return false;
    if (currentValue(policy.activeTmp)) return true;
    const mounted = currentValue(policy.mounted)
      .filter((root) => relativeFile(join(base, 'tmp'), root) !== undefined);
    return mounted.some((root) => relativeFile(root, file) !== undefined)
      || (directory && mounted.some((root) => relativeFile(file, root) !== undefined));
  };

  const stale = new Error('cleanup target changed');
  let verified: { isDir: boolean; files: number; bytes: number; modifiedAt: number } | undefined;
  /** One judgment for the first attempt and every retry: keep rules, target path, type, version and Git state. */
  const unchanged = async () => {
    verified = undefined;
    if (topic.deletedAt !== null || topic.archivedAt !== null) return false;
    if (protectedNow(currentMarks(), directoryTarget)) return false;
    const stat = await fileStat(file);
    if (!stat) return false;
    let real: string;
    try { real = await realpath(file); }
    catch (error) { if (disappeared(error) || unreadable(error)) return false; throw error; }
    if (real !== file) return false;
    const isDir = stat.isDirectory();
    if (isDir !== directoryTarget || (!isDir && !stat.isFile())) return false;
    if (isDir) {
      // Attachments are cleaned file by file only; a directory target is never a cleanup unit.
      if (zone === 'attachments') return false;
      // Match the scanned directory identity (dev, ino, mtime) before the slow walk.
      const parts = target.version.split(':');
      if (parts[0] !== 'dir' || parts.length !== 7) return false;
      const [dev, ino, mtimeMs] = parts.slice(1, 4).map(Number);
      if (stat.dev !== dev || stat.ino !== ino || stat.mtimeMs !== mtimeMs) return false;
      const measured = await measureUnit(file, stat, { stopAtMarker: true });
      // Git, readability and contents are judged after the walk; keep marks are read after the last await.
      if (measured.gitAny || measured.unreadable || await isCheckout(file) || await insideCheckout(base, file)) return false;
      if (dirVersion(stat, measured.files, measured.bytes, measured.newest) !== target.version) return false;
      if (topic.deletedAt !== null || topic.archivedAt !== null || protectedNow(currentMarks(), true)) return false;
      verified = { isDir: true, files: measured.files, bytes: measured.bytes, modifiedAt: measured.newest };
      return true;
    }
    if (fileVersion(stat) !== target.version || await insideCheckout(base, file)) return false;
    if (topic.deletedAt !== null || topic.archivedAt !== null || protectedNow(currentMarks(), false)) return false;
    verified = { isDir: false, files: 1, bytes: stat.size, modifiedAt: stat.mtimeMs };
    return true;
  };
  try {
    await removePath(file, {
      recursive: directoryTarget, force: directoryTarget,
      prepare: async () => { if (!await unchanged()) throw stale; },
    });
  } catch (error) {
    if (error === stale || disappeared(error)) return;
    throw error;
  }
  if (!verified) return;
  return {
    topicId: topic.id, resource, path, zone,
    category: verified.isDir ? 'file' : storageCategory(path, false),
    isDir: verified.isDir, files: verified.files, bytes: verified.bytes,
    modifiedAt: verified.modifiedAt, version: target.version,
  };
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
  catch (error) { if (disappeared(error) || unreadable(error)) return; throw error; }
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
