import { hash } from 'node:crypto';
import { appendFileSync, closeSync, createReadStream, existsSync, lstatSync, mkdirSync, realpathSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { appendFile, lstat, readFile, realpath, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve, sep, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  apiPath, elsewhere, array, check, createFileLock, errorText, fileMime, HANDLED, HttpError, inTopicArtifacts, isDirRef, locatorField, log, newId,
  object, packageRoot, parseResource, Phase, refResource, removePath, removePathSync, replaceFile, resourceField, resourceWithin,
  runCommand, sandboxUserContent, sendUserFile, topicPathResource, topicResource, validateLocator, workResource, writeExclusiveFile,
} from 'hostlet/sdk';
import type {
  Caller, ContextBlock, FileBasis, Home, Locator, Plugin, ResolvedResource, ResourceChange,
  ResourceRef, ScopedCollection, ServiceCaller, Services, SystemTopicRecord, Topic, TopicCleanupEntry, TopicRecordDecl, TopicRecords, TopicScanResult,
  Work, WorkEvent, WorkOp, WorkReceiver, WorkSource,
} from 'hostlet/sdk';
import { EVENT_SIZE, eventFields, publicEvent, recentEvents } from './events.ts';
import { ARTIFACT_LIMIT, fileVersion, localFile, localFiles, localFilesAsync, sameVersion, snapshotFiles } from './files.ts';
import type { FileAttribution, FileAuthor, FileVersion, LocalFile } from './files.ts';
import { registerProjectFiles, type ProjectListings } from './project.ts';
import { fileResource, locateFile, previewFile, projectWriteAccess, relativeFile, resourceFile, TOPIC_ROOT, topicFileRoots } from './resource.ts';
import type { FileRoot } from './resource.ts';
import { BUILTIN_VIEWERS, matchBuiltinFileViewer, viewers } from './viewers.ts';
import { buildLocalPreviewView, createLocalPreviewStore, normalizeLocalPath, openRegularLocalFile, sendEphemeralFile } from './local-preview.ts';
import { documentWords } from './document-words.ts';
import { cleanupCandidates, coreRecordEntries, inventoryEntry, managedResource, removeVerifiedTarget, resourceMarks, resourceProtection, resourceRetention, retentionChecker, scanTopic, storageZone } from './retention.ts';

type Stored = Omit<Work, 'resource' | 'pinned' | 'current' | 'from'>;

const workTimeFormat = new Intl.DateTimeFormat(undefined, {
  year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: '2-digit', second: '2-digit',
});
const opTimeFormat = new Intl.DateTimeFormat(undefined, {
  hour: 'numeric', minute: '2-digit', second: '2-digit',
});
const HEX_SHA = /^[0-9a-f]{40,64}$/;

function gitAsync(repo: string, args: string[], input?: string): Promise<string> {
  return runCommand('git', ['-C', repo, ...args], { cwd: repo, timeout: 10_000, input }).then(({ stdout }) => stdout.trim());
}

function findPackedRef(packed: string, refRel: string): string | undefined {
  const suffix = ' ' + refRel;
  for (const rawLine of packed.split('\n')) {
    const line = rawLine.trimEnd();
    if (!line || line[0] === '#' || line[0] === '^') continue;
    if (line.endsWith(suffix)) {
      const sha = line.slice(0, line.length - suffix.length);
      if (HEX_SHA.test(sha)) return sha;
    }
  }
  return undefined;
}

/** Resolve HEAD directly from git ref files without spawning a subprocess; returns undefined for reftable/unborn/unknown layouts. */
function fastHeadSync(repo: string): string | undefined {
  const dotGit = join(repo, '.git');
  const st = lstatSync(dotGit, { throwIfNoEntry: false });
  if (!st) return undefined;
  let gitDir = dotGit;
  let commonDir = dotGit;
  if (st.isFile()) {
    let content = '';
    try { content = readFileSync(dotGit, 'utf8'); } catch { return undefined; }
    const match = /^gitdir:\s*(.+)$/.exec(content.trim());
    if (!match) return undefined;
    gitDir = resolve(repo, match[1]!.trim());
    try {
      const commonText = readFileSync(join(gitDir, 'commondir'), 'utf8').trim();
      commonDir = commonText ? resolve(gitDir, commonText) : gitDir;
    } catch {
      commonDir = gitDir;
    }
  } else if (!st.isDirectory()) {
    return undefined;
  }
  if (lstatSync(join(commonDir, 'reftable'), { throwIfNoEntry: false })) return undefined;
  let headText = '';
  try { headText = readFileSync(join(gitDir, 'HEAD'), 'utf8').trim(); } catch { return undefined; }
  if (HEX_SHA.test(headText)) return headText;
  const refMatch = /^ref:\s*(refs\/[^\s]+)$/.exec(headText);
  if (!refMatch || refMatch[1]!.includes('..')) return undefined;
  const refRel = refMatch[1]!;
  for (const base of gitDir === commonDir ? [commonDir] : [gitDir, commonDir]) {
    try {
      const sha = readFileSync(join(base, refRel), 'utf8').trim();
      if (HEX_SHA.test(sha)) return sha;
    } catch { /* fall through to commonDir / packed-refs */ }
  }
  const packedPath = join(commonDir, 'packed-refs');
  const packedStat = lstatSync(packedPath, { throwIfNoEntry: false });
  if (packedStat?.isFile() && packedStat.size <= 512 * 1024) {
    try { return findPackedRef(readFileSync(packedPath, 'utf8'), refRel); }
    catch { /* fall back to git */ }
  }
  return undefined;
}

/** Async variant for turn-end and background git checks. */
async function fastHeadAsync(repo: string): Promise<string | undefined> {
  const dotGit = join(repo, '.git');
  const st = await lstat(dotGit).catch(() => undefined);
  if (!st) return undefined;
  let gitDir = dotGit;
  let commonDir = dotGit;
  if (st.isFile()) {
    const content = await readFile(dotGit, 'utf8').catch(() => '');
    const match = /^gitdir:\s*(.+)$/.exec(content.trim());
    if (!match) return undefined;
    gitDir = resolve(repo, match[1]!.trim());
    const commonText = await readFile(join(gitDir, 'commondir'), 'utf8').catch(() => '');
    commonDir = commonText.trim() ? resolve(gitDir, commonText.trim()) : gitDir;
  } else if (!st.isDirectory()) {
    return undefined;
  }
  if (await lstat(join(commonDir, 'reftable')).then(() => true, () => false)) return undefined;
  const headText = (await readFile(join(gitDir, 'HEAD'), 'utf8').catch(() => '')).trim();
  if (HEX_SHA.test(headText)) return headText;
  const refMatch = /^ref:\s*(refs\/[^\s]+)$/.exec(headText);
  if (!refMatch || refMatch[1]!.includes('..')) return undefined;
  const refRel = refMatch[1]!;
  for (const base of gitDir === commonDir ? [commonDir] : [gitDir, commonDir]) {
    const sha = (await readFile(join(base, refRel), 'utf8').catch(() => '')).trim();
    if (HEX_SHA.test(sha)) return sha;
  }
  const packedPath = join(commonDir, 'packed-refs');
  const packedStat = await lstat(packedPath).catch(() => undefined);
  if (packedStat?.isFile() && packedStat.size <= 512 * 1024) {
    const packed = await readFile(packedPath, 'utf8').catch(() => '');
    return findPackedRef(packed, refRel);
  }
  return undefined;
}

/** Resolve existing links before creating directories or writing a file. */
function topicFile(root: string, path: string): string {
  const parts = path.split(/[\\/]+/).filter((part) => part && part !== '.');
  if (win32.parse(path).root || parts.includes('..') || !parts.length || path.includes('\0')) {
    throw new Error('文件路径须为相对路径，不能含 ..');
  }
  const prefix = root.endsWith(sep) ? root : root + sep;
  let target = root;
  for (const [i, part] of parts.entries()) {
    target = join(target, part);
    let info = lstatSync(target, { throwIfNoEntry: false });
    if (!info) return join(target, ...parts.slice(i + 1));
    if (info.isSymbolicLink()) {
      if (!existsSync(target)) throw new Error(`路径里的符号链接不可用：${target}`);
      target = realpathSync.native(target);
      if (target !== root && !target.startsWith(prefix)) throw new Error('路径里的符号链接超出主题 artifacts/');
      info = statSync(target);
    }
    const last = i === parts.length - 1;
    if (last && !info.isFile()) throw new Error(`写入目标须为文件：${target}`);
    if (!last && !info.isDirectory()) throw new Error(`路径的上级须为目录：${target}`);
  }
  return target;
}

/**
 * The works of a topic: what it made, shown first when the topic is opened; a viewer for them; and one small
 * language for what is done with a work (open, go to a place, select, play, pause) that a person's actions in the
 * viewer are recorded in and a member's tool calls are written in. Files under the topic's `artifacts/` are works
 * without anyone registering them; commits made during a topic's turns in the repositories it references are
 * claimed for it, each commit by one topic only.
 */
export default function worksPlugin(home: Home): Plugin {
  return {
    name: 'works',
    title: '文件与产物',
    about: '浏览主题文件和引用目录，管理文件、链接、结论和代码提交，并查看原件与操作记录。',
    group: '主题页',
    start(ctx) {
      const topics = ctx.get('topics');
      const messages = ctx.get('messages');
      const members = ctx.get('members');
      const a2a = ctx.get('a2a');
      ctx.effect(ctx.get('i18n').register('works', {
        zh: { document: documentWords.zh }, en: { document: documentWords.en },
      }));
      const actorOf = (caller: Caller) => caller.member?.id ?? members.people()[0]!.id;
      const entry = ctx.get('entry');
      type FileTurns = { files: Map<ResourceRef, LocalFile>; skipped: Set<ResourceRef>; active: Map<string, string>; uncertain?: boolean };
      const fileTurns = new Map<string, FileTurns>();
      /* Every synchronous write of a topic's works.json bumps this revision, so an async capture
         that read the book earlier notices the overlap before replacing it. */
      const revisions = new Map<string, number>();
      const bumpRevision = (id: string) => revisions.set(id, (revisions.get(id) ?? 0) + 1);
      const tails = new Map<string, Promise<void>>();
      const enqueue = (id: string, fn: () => Promise<void>) => {
        const next = (tails.get(id) ?? Promise.resolve()).then(fn).catch((error) => ctx.runtime.onError('works: file snapshot', error));
        tails.set(id, next);
        void next.then(() => { if (tails.get(id) === next) tails.delete(id); });
      };
      let claimedTail: Promise<void> = Promise.resolve();
      ctx.effect(async () => { await Promise.allSettled([...tails.values(), claimedTail]); fileTurns.clear(); tails.clear(); });
      /* The console keeps the overview (`works`), the roots and the folder listings it holds in step from pushes; it
         hears resource.changed only as the fact that a resource was made, changed, moved or removed (drafts, the
         selection and open tabs follow a move; an open document reads itself again). */
      let listings: ProjectListings | undefined;
      let worksView: ScopedCollection<unknown> | undefined;
      /* Whether the overview of topic `scope` shows what topic `id` holds: it is that topic, under it, or refers to it. */
      const sees = (scope: string, id: string) => {
        if (scope === id) return true;
        const topic = topics.get(scope);
        return !!topic && (topics.path(scope).some((one) => one.id === id)
          || (topic.refs as { topicId?: string }[]).some((ref) => ref.topicId === id));
      };
      const changed = (change: ResourceChange) => queueMicrotask(() => {
        ctx.runtime.emit('resource.changed', change);
        if (change.resource.startsWith('res:work/')) ctx.runtime.emit('address.changed', { addresses: [change.resource] });
        worksView?.sync((scope) => sees(scope, change.topicId));
        listings?.filesChanged(change);
      });
      ctx.effect(ctx.get('push').forward('resource.changed'));
      ctx.guardCapability('viewer', (viewer) => {
        if (ctx.runtime.implementations('viewer').some((entry) => entry.value.id === viewer.id)) {
          throw new Error('已有查看器：' + viewer.id);
        }
      });
      for (const viewer of BUILTIN_VIEWERS) ctx.implement('viewer', viewer);
      ctx.on('capability.changed', ({ group }) => {
        if (group !== 'viewer') return;
        worksView?.sync();
        listings?.viewersChanged();
      });
      const registry = viewers(() => ctx.runtime.implementations('viewer').map((entry) => entry.value));
      let linkIndex: Map<string, string[]> | undefined;
      const linksIn = (book: Book) => book.items.flatMap((item) => item.kind === 'link' && item.url ? [item.url] : []);
      const ensureLinkIndex = () => linkIndex ??= new Map(topics.list().map((topic) => [topic.id, linksIn(bookOf(topic))]));
      /* A topic moved, put in or out of the trash, or given other references: the overviews that show what it holds,
         and the roots and listings of the topics under it. A rename or plain touch changes none of them (rows name
         topics and members by id). */
      ctx.on('topic.updated', ({ topic, refsBefore, tree, trashChanged }) => {
        const moved = new Set([topic.id, ...(trashChanged ?? [])]);
        const structural = !!refsBefore || !!tree || !!trashChanged?.length || topic.deletedAt !== null;
        if (structural) worksView?.sync((scope) => [...moved].some((id) => sees(scope, id)));
        if (structural) listings?.topicsMoved((scope) => scope === topic.id || moved.has(scope) || topics.path(scope).some((one) => moved.has(one.id)));
      });
      ctx.on('topic.updated', ({ topic, refsBefore }) => {
        if (linkIndex) {
          if (topic.deletedAt) linkIndex.delete(topic.id);
          else if (!linkIndex.has(topic.id)) linkIndex.set(topic.id, linksIn(bookOf(topic)));
        }
        if (!refsBefore) return;
        const before = new Map(refsBefore.map((ref) => [ref.refId, ref.path]));
        for (const ref of topic.refs.filter(isDirRef)) {
          const prior = before.get(ref.refId);
          before.delete(ref.refId);
          if (prior !== ref.path) changed({ topicId: topic.id, kind: prior === undefined ? 'created' : 'updated', resource: refResource(ref.refId, '') });
        }
        for (const refId of before.keys()) changed({ topicId: topic.id, kind: 'deleted', resource: refResource(refId, '') });
      });
      const localPreviews = createLocalPreviewStore();
      ctx.effect(() => localPreviews.clear());
      ctx.on('topic.updated', ({ topic }) => {
        if (topic.deletedAt !== null) localPreviews.dropTopic(topic.id);
      });
      ctx.on('topic.purged', ({ topicIds }) => {
        for (const id of topicIds) {
          linkIndex?.delete(id);
          fileTurns.delete(id);
          revisions.delete(id);
          localPreviews.dropTopic(id);
        }
      });
      ctx.effect(entry.group('works', '一个主题的产物、工作台观测和查看器操作'));
      ctx.when('console', (registry) => registry.registerLabels(({ addresses }) => {
        const labels: Record<string, string> = Object.create(null);
        const books = new Map<string, Book>();
        for (const href of addresses) {
          const parsed = parseResource(href);
          if (parsed?.kind !== 'work') continue;
          const topic = topics.get(parsed.topicId);
          if (!topic || topic.deletedAt !== null) continue;
          let book = books.get(topic.id);
          if (!book) {
            book = bookOf(topic);
            books.set(topic.id, book);
          }
          const item = book.items.find((entry) => entry.id === href);
          if (item?.title) labels[href] = item.title;
        }
        return labels;
      }));

      const need = (id: string): Topic => {
        const topic = topics.get(id);
        if (!topic || topic.deletedAt) throw new HttpError(400, `没有这个主题：${id}`);
        return topic;
      };
      const writable = (id: string) => {
        const topic = need(id);
        if (topic.archivedAt !== null) throw new HttpError(409, '主题已归档');
        return topic;
      };
      const rootsOf = (topic: Topic) => topicFileRoots(topic, topics.refsOf(topic.id));
      /** `hidden`: works the owner took off the topic's page that are not the book's to remove (a file under `artifacts/`, a commit): they stay where they are and are not listed. */
      type Book = {
        items: Stored[];
        pinned: string[];
        hidden?: string[];
        retained?: string[];
        heads: Record<string, string>;
        files?: Record<string, FileAttribution>;
      };
      const bookOf = (topic: Topic): Book => ({ items: [], pinned: [], heads: {}, ...(existsSync(join(topic.dir, 'works.json')) ? JSON.parse(readFileSync(join(topic.dir, 'works.json'), 'utf8')) as Partial<Book> : {}) });
      const bookFile = (topic: Topic) => join(topic.dir, 'works.json');
      const save = (topic: Topic, book: Book) => {
        writeFileSync(bookFile(topic), `${JSON.stringify(book, null, 2)}\n`);
        bumpRevision(topic.id);
        if (linkIndex && !topic.deletedAt) linkIndex.set(topic.id, linksIn(book));
        topics.touch(topic.id);
      };
      const readBookAsync = async (topic: Topic): Promise<Book> => {
        try {
          return { items: [], pinned: [], heads: {}, ...JSON.parse(await readFile(bookFile(topic), 'utf8')) as Partial<Book> };
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { items: [], pinned: [], heads: {} };
          throw error;
        }
      };
      const conflictError = () => Object.assign(new Error('works.json 在盘点期间被改写'), { conflict: true });
      /* Stage the new book next to works.json, then replace it only while no synchronous write has
         landed since `revision` was read; the check and the rename happen without a yield. */
      const saveAsync = async (topic: Topic, book: Book, revision: number, touch = true) => {
        const file = bookFile(topic);
        const temp = join(topic.dir, '.' + newId('works'));
        let staged = false, moved = false;
        try {
          await writeFile(temp, `${JSON.stringify(book, null, 2)}\n`, { flag: 'wx' });
          staged = true;
          await replaceFile(temp, file, () => {
            /* The check and the rename happen without a yield: the topic must still be alive and no
               synchronous write may have landed since this revision was read. */
            const current = topics.get(topic.id);
            if (!current || current.archivedAt !== null || current.deletedAt !== null ||
                (revisions.get(topic.id) ?? 0) !== revision) throw conflictError();
            return true;
          });
          moved = true;
        } finally {
          /* Only ever remove a temp file this write staged itself; a colliding name is never ours. */
          if (staged && !moved) await removePath(temp, { force: true }).catch(() => { /* best-effort cleanup of the staged book */ });
        }
        bumpRevision(topic.id);
        if (linkIndex && !topic.deletedAt) linkIndex.set(topic.id, linksIn(book));
        if (touch) topics.touch(topic.id);
      };
      /* Files worth a direct lookup even when their directory stayed outside the enumeration budget:
         registered file items, pinned entries and explicitly written files — not historic auto rows. */
      const explicitIds = (topic: Topic, book: Book) => {
        const ids = new Set<ResourceRef>();
        for (const item of book.items) if (item.kind === 'file') ids.add(item.id);
        for (const id of book.pinned) ids.add(id as ResourceRef);
        for (const [id, attribution] of Object.entries(book.files ?? {})) {
          if (attribution.created?.basis === 'write' || attribution.updated?.basis === 'write') ids.add(id as ResourceRef);
        }
        return new Set([...ids].filter((id) => inTopicArtifacts(topic.id, id)));
      };
      const rewriteFileRecords = (book: Book, rewrite: (id: string) => string | undefined) => {
        let dirty = false;
        const replace = (id: string) => {
          const next = rewrite(id);
          if (next !== id) dirty = true;
          return next;
        };
        const addresses = (ids: string[]) => ids.flatMap((id) => replace(id) ?? []);
        book.pinned = addresses(book.pinned);
        if (book.hidden) book.hidden = addresses(book.hidden);
        if (book.retained) book.retained = addresses(book.retained);
        book.items = book.items.flatMap((item) => {
          const id = replace(item.id) as ResourceRef | undefined;
          return id ? [{ ...item, id }] : [];
        });
        if (book.files) book.files = Object.fromEntries(Object.entries(book.files).flatMap(([id, authors]) => {
          const key = replace(id);
          return key ? [[key, authors]] : [];
        }));
        return dirty;
      };
      const updateFileRecords = (book: Book, resource: ResourceRef, next?: ResourceRef) =>
        rewriteFileRecords(book, (id) => resourceWithin(id, resource) ? next && next + id.slice(resource.length) : id);
      const retentionFor = (topic: Topic, book = bookOf(topic)) => {
        const checkRetention = retentionChecker(book);
        return (resource: ResourceRef) => managedResource(topic.id, resource) ? checkRetention(resource) : undefined;
      };
      const projectChanged = (change: ResourceChange) => {
        try {
          if (change.kind !== 'moved' && change.kind !== 'deleted') return;
          const { resource, topicId } = change;
          const next = change.kind === 'moved' ? change.nextResource : undefined;
          // The same reference resource can be registered by multiple topics through inheritance.
          const affected = resource.startsWith('res:ref/') ? topics.all() : [need(topicId)];
          for (const topic of affected) {
            const book = bookOf(topic);
            if (updateFileRecords(book, resource, next)) save(topic, book);
          }
          const snapshot = fileTurns.get(topicId)?.files;
          if (!snapshot) return;
          for (const [key, file] of [...snapshot]) {
            if (!resourceWithin(key, resource)) continue;
            snapshot.delete(key);
            if (next) {
              const address = (next + key.slice(resource.length)) as ResourceRef;
              const location = parseResource(address);
              if (location?.kind === 'topic') snapshot.set(address, { ...file, path: join(need(topicId).dir, location.path) });
            }
          }
        } finally {
          /* Snapshot moves and deletes shift coverage even when no book write happened. */
          if (change.kind === 'moved' || change.kind === 'deleted') bumpRevision(change.topicId);
          changed(change);
        }
      };
      const madeFile = (id: ResourceRef, { path, version }: LocalFile): Stored => ({
        id, kind: 'file', title: basename(path), path, by: '', at: version[0],
      });
      const present = (item: Stored) => ({ ...item, resource: item.id });
      const attributed = (work: Stored, attribution?: FileAttribution, version?: FileVersion): Stored => {
        const created = attribution?.created;
        const updated = version && sameVersion(attribution?.version, version) ? attribution?.updated : undefined;
        return {
          ...work, by: created?.by ?? '', updatedBy: updated?.by ?? '',
          ...(created ? { byBasis: created.basis } : {}), ...(updated ? { updatedByBasis: updated.basis } : {}),
        };
      };
      const ownList = (topic: Topic): Work[] => {
        const book = bookOf(topic);
        const local = localFiles(topic, true, explicitIds(topic, book));
        const rows = new Map([...local].map(([id, file]) => [id, madeFile(id, file)]));
        const pinned = new Set(book.pinned);
        let roots: ReturnType<typeof rootsOf> | undefined;
        for (const item of book.items) {
          if (item.kind !== 'file') {
            rows.set(item.id, item);
            continue;
          }
          const file = local.get(item.id);
          if (file) {
            rows.set(item.id, { ...madeFile(item.id, file), title: item.title, registeredBy: item.registeredBy });
            continue;
          }
          let path = item.path;
          if (!path) {
            const at = resourceFile(topic.id, roots ??= rootsOf(topic), item.id);
            const candidate = at && join(at.root.dir, at.path);
            if (candidate && existsSync(candidate)) {
              const real = realpathSync.native(candidate);
              if (relativeFile(at.boundary, real) !== undefined) path = real;
            }
          }
          if (!path && inTopicArtifacts(topic.id, item.id)) continue;
          const stat = path ? statSync(path, { throwIfNoEntry: false }) : undefined;
          rows.set(item.id, attributed({ ...item, path }, book.files?.[item.id], stat && fileVersion(stat)));
        }
        for (const [id, file] of local) rows.set(id, attributed(rows.get(id)!, book.files?.[id], file.version));
        const all = [...rows.values()].filter((w) => !book.hidden?.includes(w.id)).sort((a, b) => b.at - a.at);
        return all.map((w) => {
          const isPinned = pinned.has(w.id);
          return { ...present(w), pinned: isPinned, current: isPinned || w.kind === 'note' || inTopicArtifacts(topic.id, w.id) };
        });
      };
      const sharedList = (topic: Topic, own = ownList(topic)): Work[] => {
        const ancestors = topics.scopeIds(topic.id, 'lineage').filter((id) => id !== topic.id).reverse();
        const inherited = new Set(ancestors);
        const seen = new Set(own.map((work) => work.resource));
        const share = (source: Topic, via: WorkSource['via'], note?: string) => {
          const from = { topicId: source.id, via, ...(note ? { note } : {}) };
          return ownList(source).filter((w) => !seen.has(w.resource) && seen.add(w.resource)).map((w) => ({ ...w, from }));
        };
        return [
          ...ancestors.flatMap((id) => share(topics.get(id)!, 'ancestor')),
          ...topics.topicRefsOf(topic.id).filter((ref) => !inherited.has(ref.topicId))
            .flatMap((ref) => share(topics.get(ref.topicId)!, 'ref', ref.note)),
        ];
      };
      type OwnListData = { works: Work[]; book: Book; verifiedFiles: Set<ResourceRef> };
      const ownListAsync = async (topic: Topic): Promise<OwnListData> => {
        const book = await readBookAsync(topic);
        const local = await localFilesAsync(topic, true, explicitIds(topic, book));
        const rows = new Map([...local].map(([id, file]) => [id, madeFile(id, file)]));
        const verifiedFiles = new Set<ResourceRef>(local.keys());
        const pinned = new Set(book.pinned);
        let roots: FileRoot[] | undefined;
        const registeredFiles: Stored[] = [];
        for (const item of book.items) {
          if (item.kind !== 'file') {
            rows.set(item.id, item);
            continue;
          }
          const file = local.get(item.id);
          if (file) {
            rows.set(item.id, { ...madeFile(item.id, file), title: item.title, registeredBy: item.registeredBy });
            continue;
          }
          registeredFiles.push(item);
        }
        if (registeredFiles.length) {
          await Promise.all(registeredFiles.map(async (item) => {
            let path = item.path;
            if (!path) {
              const at = resourceFile(topic.id, roots ??= rootsOf(topic), item.id);
              const candidate = at && join(at.root.dir, at.path);
              if (candidate) {
                const real = await realpath(candidate).catch(() => undefined);
                if (real && relativeFile(at.boundary, real) !== undefined) path = real;
              }
            }
            if (!path && inTopicArtifacts(topic.id, item.id)) return;
            const info = path ? await stat(path).catch(() => undefined) : undefined;
            if (info?.isFile()) verifiedFiles.add(item.id);
            rows.set(item.id, attributed({ ...item, path }, book.files?.[item.id], info && fileVersion(info)));
          }));
        }
        for (const [id, file] of local) rows.set(id, attributed(rows.get(id)!, book.files?.[id], file.version));
        const hidden = book.hidden?.length ? new Set(book.hidden) : undefined;
        const all = [...rows.values()].filter((w) => !hidden?.has(w.id)).sort((a, b) => b.at - a.at);
        const works = all.map((w) => {
          const isPinned = pinned.has(w.id);
          return { ...present(w), pinned: isPinned, current: isPinned || w.kind === 'note' || inTopicArtifacts(topic.id, w.id) };
        });
        return { works, book, verifiedFiles };
      };
      const sharedSources = (topic: Topic) => {
        const ancestors = topics.scopeIds(topic.id, 'lineage').filter((id) => id !== topic.id).reverse();
        const inherited = new Set(ancestors);
        return [
          ...ancestors.map((id) => ({ source: topics.get(id)!, via: 'ancestor' as const, note: undefined as string | undefined })),
          ...topics.topicRefsOf(topic.id).filter((ref) => !inherited.has(ref.topicId))
            .map((ref) => ({ source: topics.get(ref.topicId)!, via: 'ref' as const, note: ref.note })),
        ];
      };
      const assembleShared = (own: Work[], sources: { source: Topic; via: WorkSource['via']; note?: string; data: OwnListData }[]) => {
        const seen = new Set(own.map((work) => work.resource));
        const verifiedFiles = new Set<ResourceRef>();
        const shared: Work[] = [];
        for (const { source, via, note, data } of sources) {
          const from: WorkSource = { topicId: source.id, via, ...(note ? { note } : {}) };
          for (const w of data.works) {
            if (seen.has(w.resource)) continue;
            seen.add(w.resource);
            shared.push({ ...w, from });
            if (data.verifiedFiles.has(w.resource)) verifiedFiles.add(w.resource);
          }
        }
        return { shared, verifiedFiles };
      };
      const listAllAsync = async (topic: Topic, includeShared: boolean) => {
        const specs = includeShared ? sharedSources(topic) : [];
        const [ownData, ...sharedData] = await Promise.all([
          ownListAsync(topic),
          ...specs.map(({ source }) => ownListAsync(source)),
        ]);
        if (!includeShared) return { own: ownData.works, shared: [] as Work[], book: ownData.book, verifiedFiles: ownData.verifiedFiles };
        const { shared, verifiedFiles: sharedVerified } = assembleShared(
          ownData.works,
          specs.map((spec, i) => ({ ...spec, data: sharedData[i]! })),
        );
        const verifiedFiles = new Set<ResourceRef>(ownData.verifiedFiles);
        for (const res of sharedVerified) verifiedFiles.add(res);
        return { own: ownData.works, shared, book: ownData.book, verifiedFiles };
      };
      const list = (topic: Topic) => {
        const own = ownList(topic);
        return [...own, ...sharedList(topic, own)];
      };
      const sourceOf = (topic: Topic, work: Work) => work.from ? topics.get(work.from.topicId)! : topic;
      /* Where a shared work comes from, named by its topic as it is titled now (the work keeps only the topic id). */
      const sourceLine = (from: WorkSource) => (from.via === 'ancestor' ? '继承自' : '引用自') + '「' + (topics.get(from.topicId)?.title ?? from.topicId) + '」';
      const requireOwn = (topic: Topic, resource: string, action: string) => {
        const work = findWork(topic, resource);
        if (work.from) throw new HttpError(403, `共享${work.current ? '产物' : '素材'}来自「${topics.get(work.from.topicId)?.title ?? work.from.topicId}」，请在来源主题${action}`);
        return work;
      };
      const add = (topic: Topic, input: { title: string; path?: string; url?: string; text?: string }, by: string) => {
        const title = input.title.trim();
        if (!title) throw new Error('产物要有一个标题');
        if (input.path) {
          const path = isAbsolute(input.path) ? input.path : resolve(topic.dir, input.path);
          if (!existsSync(path)) throw new Error(`没有这个文件：${path}`);
          const book = bookOf(topic);
          const real = realpathSync.native(path);
          const stat = statSync(real);
          if (!stat.isFile()) throw new Error('产物登记需要文件路径');
          const zone = storageZone(relativeFile(realpathSync.native(topic.dir), real) ?? '');
          if (zone === 'attachments' || zone === 'tmp') {
            throw new HttpError(400, '正式产物请放入 artifacts/。聊天附件和临时文件可直接引用原路径。');
          }
          const at = locateFile(rootsOf(topic), real);
          const resource = at && fileResource(topic.id, at.root, at.path);
          const index = book.items.findIndex((item) => item.kind === 'file' && (resource ? item.id === resource :
            item.path === path || (!!item.path && existsSync(item.path) && realpathSync.native(item.path) === real)));
          const prior = book.items[index];
          const work: Stored = {
            id: resource ?? prior?.id ?? workResource(topic.id, newId('wrk')), kind: 'file', title,
            ...(resource ? {} : { path: prior?.path ?? path }), by: '', registeredBy: by, at: Date.now(),
          };
          if (prior) book.items[index] = work;
          else book.items.push(work);
          save(topic, book);
          changed({ topicId: topic.id, resource: work.id, kind: prior || resource && inTopicArtifacts(topic.id, resource) ? 'updated' : 'created' });
          return present(attributed({ ...work, path }, book.files?.[work.id], fileVersion(stat)));
        }
        const book = bookOf(topic);
        const work: Stored = { id: workResource(topic.id, newId('wrk')), kind: 'note', title, by, at: Date.now() };
        if (input.url) Object.assign(work, { kind: 'link', url: input.url });
        else if (input.text) work.text = input.text;
        else throw new Error('产物是一个文件（path）、一个链接（url）或一段结论（text）。主题目录 artifacts/ 下的文件不用登记，本来就是产物');
        save(topic, { ...book, items: [...book.items, work] });
        changed({ topicId: topic.id, resource: work.id, kind: 'created' });
        return present(work);
      };
      const authoredWrite = (topic: Topic, book: Book, resource: ResourceRef, path: string, file: string, existed: boolean, by: string) => {
        try {
          const snapshot = localFile(path, statSync(file));
          const op = fileChanged(book, resource, snapshot.version, !existed, { by, basis: 'write' });
          save(topic, book);
          record(topic, op);
          if (inTopicArtifacts(topic.id, resource) && relativeFile(join(topic.dir, 'artifacts'), path)?.split('/').every((part) => !part.startsWith('.'))) {
            fileTurns.get(topic.id)?.files.set(resource, snapshot);
          }
          changed({ topicId: topic.id, resource, kind: existed ? 'updated' : 'created' });
          return present(attributed(madeFile(resource, snapshot), book.files?.[resource], snapshot.version));
        } catch (error) {
          throw new Error(`已写入 ${path}。更新产物记录时出错：${errorText(error)}`);
        }
      };
      const revisionOf = (bytes: Buffer) => hash('sha256', bytes);
      /** Whoever writes a file under this lock sees it as the last one left it. */
      const saveLock = createFileLock();
      /** Put the bytes in place of the file in one step. `verify` runs right before that, and what it returns comes back. */
      const replace = async <T>(file: string, bytes: Buffer, mode: number, verify: () => T): Promise<T> => {
        const temp = join(dirname(file), '.' + newId('edit'));
        let staged = false, moved = false;
        try {
          writeExclusiveFile(temp, bytes, mode);
          staged = true;
          const verified = await replaceFile(temp, file, verify);
          moved = true;
          return verified;
        } finally {
          if (staged && !moved) {
            try { removePathSync(temp, { force: true }); }
            catch { /* best-effort cleanup of the staged file */ }
          }
        }
      };
      const write = async (topic: Topic, input: { path: string; content: string; revision?: string }, by: string) => {
        const base = join(topic.dir, 'artifacts');
        const root = join(realpathSync.native(topic.dir), 'artifacts');
        const folder = lstatSync(root, { throwIfNoEntry: false });
        if (folder && !folder.isDirectory()) throw new Error(`主题目录 artifacts/ 须为实际目录：${base}`);
        const file = topicFile(root, input.path);
        const rel = relativeFile(root, file)!;
        const bytes = Buffer.from(input.content);
        /** What is there now, unless the writer has seen something else. */
        const verify = () => {
          // The topic may have been archived or removed while another write held the file.
          writable(topic.id);
          const existed = existsSync(file);
          if (input.revision === undefined) return existed;
          if (input.revision === '' && existed) throw new HttpError(409, '这个文件已经有了。先用 files.edit 读它最新的正文和版本，再带上版本写');
          if (input.revision !== '' && !(existed && revisionOf(readFileSync(file)) === input.revision)) {
            throw new HttpError(409, existed ? '这个文件在你读过之后被改了。先用 files.edit 读最新的正文和版本，再写' : '这个文件已经不在了');
          }
          return existed;
        };
        return saveLock(file, async () => {
          const mode = verify() ? statSync(file).mode & 0o777 : 0o666 & ~process.umask();
          mkdirSync(dirname(file), { recursive: true });
          const { existed, book } = await replace(file, bytes, mode, () => ({ existed: verify(), book: bookOf(topic) }));
          return { ...authoredWrite(topic, book, topicResource(topic.id, rel), join(base, rel), file, existed, by), revision: revisionOf(bytes) };
        });
      };
      const contentUrl = (id: string, resource: ResourceRef, render = false) =>
        apiPath('/api/topics/:id/works/content', { id }, render ? { resource, render: true } : { resource });
      const fileView = (id: string, resource: ResourceRef, path: string, url?: string, title = basename(path)): ResolvedResource => {
        const content = contentUrl(id, resource);
        return { resource, kind: 'file', path, title, url: url ?? contentUrl(id, resource, true), content };
      };
      type Openable = ResolvedResource & { repo?: string; hash?: string; from?: WorkSource };
      const cachedRootsOf = (source: Topic, rootsCache?: Map<string, FileRoot[]>) => {
        if (!rootsCache) return rootsOf(source);
        let roots = rootsCache.get(source.id);
        if (!roots) {
          roots = rootsOf(source);
          rootsCache.set(source.id, roots);
        }
        return roots;
      };
      const workView = (topic: Topic, work: Work, rootsCache?: Map<string, FileRoot[]>, verifiedFiles?: ReadonlySet<ResourceRef>): Openable | undefined => {
        const { resource, title, kind, path, url, text, repo, hash } = work;
        if (kind !== 'file') return { resource, title, kind, url, text, repo, hash, from: work.from, content: contentUrl(topic.id, resource) };
        if (!path || (!verifiedFiles?.has(resource) && !statSync(path, { throwIfNoEntry: false })?.isFile())) return;
        const source = sourceOf(topic, work), at = resourceFile(source.id, cachedRootsOf(source, rootsCache), resource);
        return { ...fileView(topic.id, resource, path, at && previewFile(source.id, at.root, at.path), title), from: work.from };
      };
      const resolveResource = (topic: Topic, address: string): Openable | undefined => {
        const work = list(topic).find((work) => work.resource === address);
        if (work) return workView(topic, work);
        const at = resourceFile(topic.id, rootsOf(topic), address);
        if (!at) return;
        const attachment = at.root.root === TOPIC_ROOT && messages.attachment(topic.id, at.path);
        if (attachment) {
          if (attachment.file) return fileView(topic.id, address as ResourceRef, attachment.file, attachment.url, basename(at.path));
          return;
        }
        const candidate = join(at.root.dir, at.path);
        if (!statSync(candidate, { throwIfNoEntry: false })?.isFile()) return;
        const path = realpathSync.native(candidate);
        if (relativeFile(at.boundary, path) === undefined) return;
        return fileView(topic.id, address as ResourceRef, path, previewFile(topic.id, at.root, at.path));
      };
      const workAtPath = (topic: Topic, file: string) => list(topic).find((work) => work.kind === 'file' && work.path &&
        (work.path === file || existsSync(work.path) && realpathSync.native(work.path) === file));
      const resolveFilePath = (topic: Topic, file: string) => {
        const at = locateFile(rootsOf(topic), file);
        if (at) return resolveResource(topic, fileResource(topic.id, at.root, at.path));
        const work = workAtPath(topic, file);
        return work && workView(topic, work);
      };
      const realTopicsDir = realpathSync.native(home.topicsDir);
      const topicAtPath = (path: string, file: string) =>
        topics.ofFolder((relativeFile(realTopicsDir, file) ?? relativeFile(home.topicsDir, resolve(path)))?.split('/', 1)[0] ?? '')?.id;
      const readingTarget = (topic: Topic, originalId: string | undefined, read: (from: Topic) => Openable | undefined) => {
        const available = read(topic);
        if (available) return { topic, resource: available };
        const original = originalId && originalId !== topic.id ? topics.get(originalId) : undefined;
        if (original?.deletedAt !== null) return;
        const resource = read(original);
        if (resource) return { topic: original, resource };
      };
      const dataRoot = realpathSync.native(home.root);
      const editablePath = (topic: Topic, resource: Openable) => {
        if (topic.archivedAt !== null || resource.from || !resource.path) return;
        const roots = rootsOf(topic);
        const at = resourceFile(topic.id, roots, resource.resource);
        if (!at || (!at.path.startsWith('artifacts/') && at.root === roots[0])) return;
        const file = realpathSync.native(resource.path);
        const canonical = locateFile(roots, file);
        if (!canonical || fileResource(topic.id, canonical.root, canonical.path) !== resource.resource ||
            !projectWriteAccess(roots, dataRoot, file, false).canEdit) return;
        // Only the current topic's real artifacts/ or the exact mounted reference can supply the writable original.
        if (file !== join(at.root.dir, at.path)) return;
        if (at.root === roots[0] && !lstatSync(at.boundary, { throwIfNoEntry: false })?.isDirectory()) return;
        return { file, path: at.root === roots[0] ? join(topic.dir, at.path) : file };
      };
      const viewOf = (topic: Topic, resource: Openable, locator?: Locator) =>
        registry.open(resource, { topicId: topic.id, locator, canEdit: !!editablePath(topic, resource) });
      const open = (topic: Topic, address: string, locator?: Locator) => {
        const resource = resolveResource(topic, address);
        return resource && viewOf(topic, resource, locator);
      };
      listings = registerProjectFiles(ctx, dataRoot,
        (topicId, resource, file, url) => viewOf(need(topicId), fileView(topicId, resource, file, url)),
        (path) => registry.match('file', path)?.capabilities, projectChanged,
        (topicId, address) => {
          const topic = need(topicId), resource = resolveResource(topic, address);
          if (resource?.kind !== 'file' || !resource.path) return;
          const at = parseResource(address);
          const path = at?.kind === 'topic' || at?.kind === 'ref' ? at.path : basename(resource.path);
          return { file: resource.path, path, view: viewOf(topic, resource) };
        },
        (topicId, file) => workAtPath(need(topicId), file)?.resource,
        (topicId) => retentionFor(need(topicId)));
      ctx.effect(entry.op({
        name: 'files.retain', about: '保留或取消保留主题 artifacts/、attachments/、tmp/ 内的原件。保留目录会保护里面的文件。',
        input: object({ id: { type: 'string' }, resource: resourceField, on: { type: 'boolean' } }, ['id', 'resource', 'on']),
        http: ['PUT', '/api/topics/:id/files/retention'], topic: 'id', agent: true,
        run({ id, resource, on }) {
          const topic = writable(id);
          const target = managedResource(id, resource);
          if (!target) throw new HttpError(403, '只能保留本主题管理的文件或目录');
          const file = join(realpathSync.native(topic.dir), target.path);
          const stat = lstatSync(file, { throwIfNoEntry: false });
          if (!stat) throw new HttpError(404, '文件或目录不存在');
          if (!(stat.isDirectory() || stat.isFile()) || realpathSync.native(file) !== file) {
            throw new HttpError(403, '请选择文件树里的原始位置');
          }
          const book = bookOf(topic);
          const retained = new Set(book.retained);
          if (retained.has(resource) !== on) {
            if (on) retained.add(resource);
            else retained.delete(resource);
            book.retained = [...retained];
            save(topic, book);
            changed({ topicId: id, resource: resource as ResourceRef, kind: 'retention', entry: { path: file } });
          }
          return resourceRetention(resource, book);
        },
      }));
      const editTarget = (id: string, address: string) => {
        const topic = writable(id);
        const resource = resolveResource(topic, address);
        if (!resource) throw new HttpError(404, '找不到这份文件');
        const path = editablePath(topic, resource);
        if (!path) throw new HttpError(403, '这个原件不在当前主题的可写范围中');
        const editor = registry.editor(resource);
        if (!editor) throw new HttpError(415, '这个格式只支持阅读');
        return { topic, ...path, editor };
      };
      ctx.effect(entry.op({
        name: 'files.edit', about: '读取完整的可编辑正文、文档段落或工作表编辑信息及原件版本。',
        input: object({
          id: { type: 'string' },
          resource: resourceField,
          sheet: { type: 'integer', minimum: 0, description: '工作表序号（从 0 开始，仅用于表格）' },
        }, ['id', 'resource']),
        http: ['GET', '/api/topics/:id/files/edit'], topic: 'id', agent: true,
        async run({ id, resource, sheet }) {
          const { file, editor } = editTarget(id, resource);
          const bytes = readFileSync(file);
          return { ...(await editor.read(bytes, sheet === undefined ? undefined : { sheet })), revision: revisionOf(bytes) };
        },
      }));
      ctx.effect(entry.op({
        name: 'files.save', about: '按读取时的版本将正文、DOCX 段落或 XLSX 单元格改动写回原件。',
        input: object({
          id: { type: 'string' }, resource: resourceField, revision: { type: 'string' },
          text: { type: 'string' },
          segments: array(object({ index: { type: 'integer', minimum: 0 }, text: { type: 'string' } }, ['index', 'text'])),
          cells: array(object({
            sheet: { type: 'integer', minimum: 0 },
            ref: { type: 'string' },
            value: { type: ['string', 'number', 'boolean', 'null'] },
          }, ['sheet', 'ref', 'value'])),
        }, ['id', 'resource', 'revision']),
        http: ['PUT', '/api/topics/:id/files/edit'], topic: 'id', agent: true,
        async run({ id, resource, revision, text, segments, cells }, caller) {
          const provided = [text, segments, cells].filter((value) => value !== undefined).length;
          if (provided !== 1) throw new HttpError(400, '每次保存必须提供且仅提供一份改动内容');
          const initial = editTarget(id, resource);
          const bytes = readFileSync(initial.file);
          const conflict = () => new HttpError(409, '原件已更新，草稿仍保留');
          if (revisionOf(bytes) !== revision) throw conflict();
          const updated = await initial.editor.apply(bytes, { text, segments, cells });
          const verify = () => {
            const current = editTarget(id, resource);
            if (current.file !== initial.file || current.editor !== initial.editor ||
                revisionOf(readFileSync(current.file)) !== revision) throw conflict();
            return current;
          };
          return saveLock(initial.file, async () => {
            let current = verify();
            if (bytes.equals(updated)) return { revision };
            const book = await replace(current.file, updated, statSync(current.file).mode & 0o777, () => {
              current = verify();
              return bookOf(current.topic);
            });
            authoredWrite(current.topic, book, resource as ResourceRef, current.path, current.file, true, actorOf(caller));
            return { revision: revisionOf(updated) };
          });
        },
      }));
      const parseLocator = (locator?: string): Locator | undefined => {
        if (!locator) return undefined;
        let location: Locator;
        try { location = JSON.parse(locator) as Locator; }
        catch { throw new HttpError(400, 'locator 须为 JSON 对象'); }
        const problem = check(locatorField, location, 'locator');
        if (problem) throw new HttpError(400, problem);
        validateLocator(location);
        return location;
      };
      ctx.effect(entry.op({
        name: 'works.resource', about: '读取资源的查看器、能力及原件内容地址。打开完整路径或提供链接来源主题时，需切题则返回目标主题编号。',
        input: {
          ...object({
            id: { type: 'string' }, resource: resourceField, path: { type: 'string', description: '文件的完整路径' },
            locator: { type: 'string', description: 'JSON 编码的定位信息' },
            sourceTopicId: { type: 'string', description: '链接来源主题编号，允许打开当前主题无法读取的原件' },
          }, ['id']),
          anyOf: [{ required: ['resource'] }, { required: ['path'] }],
        },
        http: ['GET', '/api/topics/:id/works/resource'],
        run({ id, resource, path, locator, sourceTopicId }) {
          const location = parseLocator(locator);
          const topic = need(id);
          let target;
          if (path !== undefined) {
            if (!isAbsolute(path)) throw new HttpError(400, '请填写文件的完整路径');
            const file = existsSync(path) ? realpathSync.native(path) : path;
            target = readingTarget(topic, topicAtPath(path, file), (from) => resolveFilePath(from, file));
          } else if (resource !== undefined) {
            const address = sourceTopicId === undefined ? undefined : parseResource(resource);
            const originalId = address?.kind === 'topic' || address?.kind === 'work' ? address.topicId : sourceTopicId;
            target = readingTarget(topic, originalId, (from) => resolveResource(from, resource));
          }
          if (!target) throw new HttpError(404, '找不到这份产物或文件');
          const view = viewOf(target.topic, target.resource, location);
          return target.topic.id === id ? view : { ...view, topicId: target.topic.id };
        },
      }));
      ctx.effect(entry.op({
        name: 'files.local_preview',
        about: '在机主控制台解析本机路径：命中本主题、引用目录、已登记产物或其他本机主题时返回规范原件视图，否则签发仅驻留内存的临时只读预览句柄。',
        input: object({
          id: { type: 'string', description: '当前主题编号' },
          path: { type: 'string', description: '本机文件的绝对路径或 ~/ 路径' },
          locator: { type: 'string', description: 'JSON 编码的定位信息（仅用于命中规范原件时）' },
        }, ['id', 'path']),
        http: ['POST', '/api/topics/:id/files/local-preview'], localPage: true, archived: true,
        run({ id, path, locator }) {
          if (elsewhere(id)) throw new HttpError(403, '远端主题不能打开本机路径');
          const location = parseLocator(locator);
          const topic = need(id);
          const expanded = normalizeLocalPath(path);
          const { real, stat, fd } = openRegularLocalFile(expanded);
          try {
            const target = readingTarget(topic, topicAtPath(expanded, real), (from) => resolveFilePath(from, real));
            if (target) {
              const view = viewOf(target.topic, target.resource, location);
              return target.topic.id === id ? view : { ...view, topicId: target.topic.id };
            }
            const preview = localPreviews.mint(topic.id, real);
            return buildLocalPreviewView(preview, stat, matchBuiltinFileViewer(real, fd));
          } finally {
            closeSync(fd);
          }
        },
      }));
      ctx.effect(entry.op({
        name: 'files.local_preview_get',
        about: '按临时只读预览句柄读取非主题本机文件的查看器元信息。',
        input: object({
          id: { type: 'string', description: '当前主题编号' },
          token: { type: 'string', description: '临时只读预览句柄' },
        }, ['id', 'token']),
        http: ['GET', '/api/topics/:id/files/local-preview/:token'], archived: true,
        run({ id, token }) {
          if (elsewhere(id)) throw new HttpError(403, '远端主题不能打开本机路径');
          const topic = need(id);
          const { entry, stat, fd } = localPreviews.open(topic.id, token);
          try {
            return buildLocalPreviewView(entry, stat, matchBuiltinFileViewer(entry.path, fd));
          } finally {
            closeSync(fd);
          }
        },
      }));
      const nameOf = (id: string) => (id ? members.toldName(id) ?? id : '');
      const fileAuthors = (w: Work) => {
        const label = (id: string | undefined, basis?: FileBasis) =>
          (nameOf(id ?? '') || '未确认') + (basis === 'turn' ? '（回合推定）' : '');
        return [
          '创建者 ' + label(w.by, w.byBasis),
          '最近修改者 ' + label(w.updatedBy, w.updatedByBasis),
          ...(w.registeredBy ? ['登记者 ' + nameOf(w.registeredBy)] : []),
        ];
      };

      const mountedRoots = () => [...new Set(topics.list().filter((topic) => topic.archivedAt === null)
        .flatMap((topic) => topic.refs.filter(isDirRef).map(({ path }) => path)))]
        .filter((path) => existsSync(path)).map((path) => realpathSync.native(path));
      // Who declared which names at topic roots: the host's modules count as `core`, a plugin by its own name.
      const declaredRecords = new Set<{ owner: string; ownerTitle?: string; records: TopicRecords | (() => TopicRecords) }>();
      const registerTopicRecords = (owner: Pick<ServiceCaller, 'name' | 'title' | 'core'> | undefined, records: TopicRecords | (() => TopicRecords)) => {
        const entry = { owner: !owner || owner.core ? 'core' : owner.name, ...(owner && !owner.core ? { ownerTitle: owner.title } : {}), records };
        declaredRecords.add(entry);
        return () => void declaredRecords.delete(entry);
      };
      /** What sits at a topic's root and belongs to someone: the host's records and what plugins declare. */
      const systemRecords = async (): Promise<SystemTopicRecord[]> => {
        const seen = new Map<string, SystemTopicRecord>();
        const put = (entry: SystemTopicRecord) => {
          const name = entry.name.trim();
          if (!name) return;
          const existing = seen.get(name);
          if (!existing || (!existing.about && entry.about)) seen.set(name, { ...entry, name });
        };
        for (const entry of coreRecordEntries) put(entry);
        for (const { owner, ownerTitle, records } of declaredRecords) {
          const value = typeof records === 'function' ? records() : records;
          const items: readonly (string | TopicRecordDecl)[] = Array.isArray(value) ? value : [value];
          for (const item of items) {
            const name = typeof item === 'string' ? item : item.name;
            const about = typeof item === 'string' ? undefined : item.about?.trim() || undefined;
            put({ name, owner, ...(ownerTitle ? { ownerTitle } : {}), ...(about ? { about } : {}) });
          }
        }
        return [...seen.values()];
      };
      /** Everything cleanup never treats as undeclared `other`: host records and everything declared via `registerTopicRecords`. */
      const records = async () => (await systemRecords()).map((entry) => entry.name);
      const activeTmp = (topicId: string) => !!a2a.live(topicId).length ||
        (!!ctx.when('background')?.running(topicId).length);
      ctx.provide('storage.topicResources', {
        systemRecords,
        async candidates(topicIds, signal) {
          signal?.throwIfAborted();
          const mounted = mountedRoots(), kept = await records();
          signal?.throwIfAborted();
          const active: Topic[] = [];
          for (const id of topicIds) {
            const topic = topics.get(id);
            if (topic && topic.deletedAt === null && topic.archivedAt === null) active.push(topic);
          }
          const buckets: TopicCleanupEntry[][] = new Array(active.length);
          let cursor = 0;
          const worker = async () => {
            while (cursor < active.length) {
              signal?.throwIfAborted();
              const index = cursor++;
              const topic = active[index]!;
              const list = await cleanupCandidates(topic, {
                marks: bookOf(topic), mounted, zones: ['attachments', 'tmp', 'other'], records: kept,
                activeTmp: activeTmp(topic.id),
                signal,
              });
              buckets[index] = list.map(inventoryEntry);
            }
          };
          const workers = Math.min(8, active.length);
          await Promise.all(Array.from({ length: workers }, worker));
          return buckets.flat();
        },
        async scan(topicIds, options) {
          const signal = options?.signal;
          signal?.throwIfAborted();
          const mounted = mountedRoots(), kept = await records();
          signal?.throwIfAborted();
          const list: Topic[] = [];
          for (const id of topicIds) {
            const topic = topics.get(id);
            if (topic) list.push(topic);
          }
          const out: TopicScanResult[] = new Array(list.length);
          let cursor = 0;
          const worker = async () => {
            while (cursor < list.length) {
              signal?.throwIfAborted();
              const index = cursor++;
              const topic = list[index]!;
              const scanned = await scanTopic(topic, {
                marks: bookOf(topic), mounted, records: kept,
                activeTmp: activeTmp(topic.id),
                signal,
              });
              const result: TopicScanResult = {
                topicId: topic.id,
                usage: scanned.usage,
                candidates: scanned.candidates.map(inventoryEntry),
              };
              out[index] = result;
              options?.onTopic?.(result);
            }
          };
          const workers = Math.min(8, list.length);
          await Promise.all(Array.from({ length: workers }, worker));
          return out;
        },
        async clean(id, entries, options): Promise<TopicCleanupEntry[]> {
          if (options?.signal?.aborted) return [];
          const kept = await records();
          const topic = writable(id);
          const policy = {
            marks: () => bookOf(topic), mounted: () => mountedRoots(), records: kept, activeTmp: () => activeTmp(topic.id),
          };
          const removed: TopicCleanupEntry[] = [];
          for (const target of entries) {
            if (options?.signal?.aborted) break;
            try {
              const done = await removeVerifiedTarget(topic, target, policy);
              if (done) {
                removed.push(done);
                options?.onProgress?.({ outcome: 'removed', resource: target.resource, entry: done });
              } else {
                options?.onProgress?.({ outcome: 'skipped', resource: target.resource });
              }
            } catch (error) {
              ctx.runtime.onError(`works: removing ${target.resource}`, error);
              options?.onProgress?.({ outcome: 'failed', resource: target.resource });
            }
          }
          if (!removed.length) return removed;
          const gone = removed.map(({ resource }) => resource);
          try {
            /* The removals were awaited: the book read before them is stale, rewrite the current one. */
            const latest = bookOf(topic);
            if (rewriteFileRecords(latest, (res) => gone.some((root) => resourceWithin(res, root)) ? undefined : res)) save(topic, latest);
            else topics.touch(topic.id);
          } finally {
            const base = existsSync(topic.dir) ? realpathSync.native(topic.dir) : topic.dir;
            const turns = fileTurns.get(topic.id)?.files;
            for (const { resource, path } of removed) {
              if (turns) {
                for (const key of [...turns.keys()]) if (resourceWithin(key, resource)) turns.delete(key);
              }
              changed({ topicId: topic.id, resource, kind: 'deleted', entry: { path: join(base, path) } });
            }
          }
          return removed;
        },
        async protection(id, resource) {
          const topic = topics.get(id);
          return topic ? resourceProtection(topic, resource, { marks: bookOf(topic), mounted: mountedRoots() }) : undefined;
        },
        marks(id, resource) {
          const topic = topics.get(id);
          return topic ? resourceMarks(topic, resource, { marks: bookOf(topic), mounted: mountedRoots() }) : undefined;
        },
      });

      // ── observations and command delivery ─────────────────────────────────
      const opsFile = (topic: Topic) => join(topic.dir, 'works.jsonl');
      const journal = (topic: Topic, limit: number, matches: (op: WorkOp) => boolean) => recentEvents(opsFile(topic), limit, matches);
      const record = (topic: Topic, op: WorkOp): WorkOp => {
        appendFileSync(opsFile(topic), `${JSON.stringify(op)}\n`);
        return op;
      };
      const findWork = (topic: Topic, target: string) => {
        const work = list(topic).find((w) => w.resource === target);
        if (!work) throw new HttpError(400, `没有这个产物：${target}（用 works.list 看有哪些）`);
        return work;
      };
      const observe = (topic: Topic, input: WorkEvent, by: string): WorkOp => {
        if (input.event === 'annotate') {
          if (topic.archivedAt !== null) throw new HttpError(409, '主题已归档');
          const body = input.payload?.body;
          if (typeof body !== 'string' || !body.trim()) throw new HttpError(400, '请填写批注正文');
          if (input.resource && !resolveResource(topic, input.resource)) throw new HttpError(404, '找不到这份产物或文件');
          input.payload = { ...input.payload, body: body.trim(), annotationId: newId('ann') };
        }
        return record(topic, { ...input, by, at: Date.now() });
      };
      const receivers = new Map<string, WorkReceiver>();
      const receiverKey = (surface: string, target: string) => JSON.stringify([surface, target]);
      const worksService: Services['works'] = {
        list, open, parseResource, resourceWithin,
        registerTopicRecords: (records) => registerTopicRecords(undefined, records),
        links(prefix) {
          const hits: { topicId: string; url: string }[] = [];
          for (const [topicId, urls] of ensureLinkIndex()) {
            for (const url of urls) if (url.startsWith(prefix)) hits.push({ topicId, url });
          }
          return hits;
        },
        link(topic, input, by) {
          const target = writable(topic.id);
          if (bookOf(target).items.some((item) => item.kind === 'link' && item.url === input.url)) return;
          add(target, input, by);
        },
        register(receiver) {
          const key = receiverKey(receiver.surface, receiver.target);
          if (receivers.has(key)) throw new Error(`已有操作接收者：${receiver.surface} ${receiver.target}`);
          receivers.set(key, receiver);
          return () => void receivers.delete(key);
        },
      };
      ctx.provide('works', worksService, (caller) => ({
        ...worksService,
        registerTopicRecords: (records) => registerTopicRecords(caller, records),
      }));
      const dispatch = async (topic: Topic, input: WorkEvent, by: string): Promise<WorkOp> => {
        const op: WorkOp = { ...input, by, at: Date.now() };
        if (op.resource === undefined) {
          const receiver = receivers.get(receiverKey(op.surface, op.target));
          if (!receiver?.events.includes(op.event)) throw new HttpError(400, `未声明此动作：${op.surface} ${op.target} ${op.event}`);
          await receiver.receive(topic.id, op);
          return record(topic, op);
        }
        const view = open(topic, op.resource, op.locator);
        if (!view) throw new HttpError(404, '找不到这份产物或文件');
        if (!view.capabilities.actions?.includes(op.event)) throw new HttpError(400, `查看器不支持此动作：${op.event}`);
        const { url, frame, initialUrl, renderer } = view.open;
        const written = record(topic, op);
        if (frame) ctx.get('push').send('works.op', { topicId: topic.id, op: written });
        if (op.event === 'open') {
          ctx.get('push').send('console.open', {
            topicId: topic.id, url,
            ...(view.reveal ? { source: { resource: view.resource, locator: op.locator } } : {}),
            ...(frame ? {
              frame, title: view.title, initialUrl: renderer ? (initialUrl ?? url) + '#dispatched-open' : initialUrl,
            } : {}),
          });
        }
        return written;
      };
      const opLine = (op: WorkOp, works: Map<string, Work>) => {
        const { page, time, text, ...position } = op.locator ?? {};
        const details = [
          page !== undefined && `第 ${page} 页`, time !== undefined && `${time} 秒处`, text && `「${text}」`,
          Object.keys(position).length && JSON.stringify(position), op.payload && JSON.stringify(op.payload),
        ].filter(Boolean);
        const target = op.resource ? works.get(op.resource)?.title ?? op.resource : `${op.surface} ${op.target}`;
        return [`[${opTimeFormat.format(op.at)}]`, nameOf(op.by) || '归属未确认', op.event, target, ...details].join(' ');
      };

      // ── file authorship: compare at each turn boundary ─────────────────────────
      const fileChanged = (book: Book | undefined, id: ResourceRef, version: FileVersion, created: boolean, author?: FileAuthor): WorkOp => {
        if (book) {
          book.files ??= {};
          const original = created ? author : book.files[id]?.created;
          book.files[id] = { version, ...(original ? { created: original } : {}), ...(author ? { updated: author } : {}) };
        }
        return {
          resource: id, event: created ? 'create' : 'update', by: author?.by ?? '',
          at: Date.now(), payload: { basis: author?.basis ?? 'unknown' },
        };
      };
      /* A directory whose contents stayed outside the enumeration budget covers everything beneath it:
         nothing there may be treated as deleted or created, because the scan never saw it. Ancestors are
         tested by walking the resource up, never by scanning the skipped set per entry. */
      const coveredBy = (resource: ResourceRef, skipped: Set<ResourceRef>) => {
        let at: string = resource;
        for (;;) {
          if (skipped.has(at as ResourceRef)) return true;
          const slash = at.lastIndexOf('/');
          if (slash < 0) return false;
          at = at.slice(0, slash);
        }
      };
      const artifactsRoot = (topic: Topic) => topicPathResource(topic.id, 'artifacts');
      /* Compare one asynchronous snapshot with the state of the active turns. Pure bookkeeping happens on the
         book copy; the capture writes it back atomically and appends the observations in one write. */
      const captureAsync = async (topic: Topic, state: FileTurns) => {
        for (let attempt = 0; ; attempt++) {
          const live = topics.get(topic.id);
          if (!live || live.deletedAt !== null || live.archivedAt !== null) return; // a trashed or archived topic discards the stale capture
          if (attempt >= 5) throw new Error('works.json 在盘点期间持续被改写');
          const revision = revisions.get(topic.id) ?? 0;
          const baseFiles = new Map(state.files);
          const baseSkipped = new Set(state.skipped);
          let book: Book;
          try {
            book = await readBookAsync(live);
          } catch (error) {
            /* A synchronous write landing inside the read can corrupt the parse; retry against the new revision. */
            if ((revisions.get(topic.id) ?? 0) !== revision) continue;
            throw error;
          }
          const explicit = explicitIds(live, book);
          const snap = await snapshotFiles(live, explicit);
          if ((revisions.get(topic.id) ?? 0) !== revision) continue;
          const changedFile = (kind: 'created' | 'updated' | 'deleted', resource: ResourceRef): ResourceChange => ({ topicId: topic.id, resource, kind });
          const appeared = new Map([...snap.files].filter(([id, file]) => file.identity && !baseFiles.has(id)).map(([id, file]) => [file.identity!, id]));
          const movedPairs: [ResourceRef, ResourceRef][] = [];
          const moved = new Map<ResourceRef, LocalFile>();
          const deleted: ResourceRef[] = [];
          let metadataChanged = false;
          for (const [resource, prior] of baseFiles) {
            if (snap.files.has(resource)) continue;
            if (coveredBy(resource, snap.skipped)) continue; // unknown coverage, never a delete
            const nextResource = prior.identity && appeared.get(prior.identity) as ResourceRef | undefined;
            if (nextResource && !coveredBy(nextResource, baseSkipped)) {
              movedPairs.push([resource, nextResource]);
              moved.set(nextResource, prior);
            } else {
              if (book.files?.[resource]) {
                delete book.files[resource];
                metadataChanged = true;
              }
              deleted.push(resource);
            }
          }
          if (movedPairs.length) {
            /* Exact file pairs in one pass over the records — never collapse them into a directory move,
               two unrelated files leaving the same parent must not relocate everything beneath it. */
            const lookup = new Map(movedPairs);
            if (rewriteFileRecords(book, (id) => lookup.get(id as ResourceRef) ?? id)) metadataChanged = true;
          }
          const by = !state.uncertain && state.active.size === 1 ? state.active.values().next().value : undefined;
          const author: FileAuthor | undefined = by ? { by, basis: 'turn' } : undefined;
          /* New automatic attribution rows stay inside the enumeration budget: explicit, pinned and
             already written rows never wait for a slot, but the book does not grow without bound as
             coverage rotates. Events go out regardless. */
          let slots = ARTIFACT_LIMIT - Object.keys(book.files ?? {}).filter((id) =>
            inTopicArtifacts(topic.id, id as ResourceRef) && !explicit.has(id as ResourceRef)).length;
          const observations: WorkOp[] = [];
          const createdUpdated: ResourceChange[] = [];
          for (const [resource, file] of snap.files) {
            const prior = baseFiles.get(resource) ?? moved.get(resource);
            if (!prior && coveredBy(resource, baseSkipped)) continue; // newly visible coverage is not a creation
            if (sameVersion(prior?.version, file.version) || sameVersion(book.files?.[resource]?.version, file.version)) continue;
            const existed = !!prior || !!book.files?.[resource];
            const recordable = book.files?.[resource] || explicit.has(resource) || slots-- > 0;
            observations.push(fileChanged(recordable ? book : undefined, resource, file.version, !existed, author));
            if (!moved.has(resource)) createdUpdated.push(changedFile(existed ? 'updated' : 'created', resource));
          }
          const dirty = observations.length || metadataChanged;
          if (dirty) {
            try {
              await saveAsync(live, book, revision);
            } catch (error) {
              if ((error as { conflict?: boolean }).conflict) continue; // rescan against the latest book
              throw error;
            }
            if (observations.length) {
              await appendFile(opsFile(live), observations.map((op) => JSON.stringify(op) + '\n').join(''));
            }
          }
          // A successful replace advances our own revision. Never retry a committed journal batch.
          const current = topics.get(topic.id);
          if (!current || current.deletedAt !== null || current.archivedAt !== null) return;
          /* Reconcile with the live state after the awaits: entries an explicit write, cleanup or move
             touched concurrently keep their newer value instead of the capture's stale one. */
          const nextFiles = snap.files;
          for (const [resource, entry] of state.files) {
            if (baseFiles.get(resource) !== entry) nextFiles.set(resource, entry); // concurrently updated by authoredWrite or a move
          }
          for (const resource of baseFiles.keys()) {
            if (!state.files.has(resource)) nextFiles.delete(resource); // concurrently removed by cleanup or a move
          }
          state.files = nextFiles;
          state.skipped = snap.skipped;
          state.uncertain = false;
          /* Batch the invalidations: several creations, updates or deletes — or any coverage shift — are one
             root updated event; a single precise change keeps its exact address. */
          const coverageChanged = baseSkipped.size !== snap.skipped.size || [...baseSkipped].some((key) => !snap.skipped.has(key));
          const aggregate = coverageChanged || createdUpdated.length > 1 || deleted.length > 1;
          if (aggregate) changed({ topicId: topic.id, resource: artifactsRoot(topic), kind: 'updated' });
          else if (createdUpdated.length) changed(createdUpdated[0]!);
          if (deleted.length === 1) changed(changedFile('deleted', deleted[0]!));
          let moveCount = 0;
          for (const [from, to] of movedPairs) {
            changed({ topicId: topic.id, resource: from, kind: 'moved', nextResource: to });
            if (++moveCount % 16 === 0) await new Promise<void>((resolve) => setImmediate(resolve));
          }
          return book;
        }
      };
      const scanBaseline = async (topic: Topic): Promise<{ state: FileTurns; book: Book }> => {
        const book = await readBookAsync(topic);
        const snap = await snapshotFiles(topic, explicitIds(topic, book));
        return { state: { files: snap.files, skipped: snap.skipped, active: new Map() }, book };
      };
      /* A failed capture leaves coverage uncertain: later boundaries must not guess authorship. */
      const captureGuarded = async (topic: Topic, state: FileTurns): Promise<Book | undefined> => {
        try {
          return await captureAsync(topic, state);
        } catch (error) {
          state.uncertain = true;
          throw error;
        }
      };
      // ── commits: what was committed during this topic's turns, in the repositories it references ──
      mkdirSync(home.path('data', 'works'), { recursive: true });
      const claimedFile = home.path('data', 'works', 'claimed.json');
      // An archive is a source for individually verified claims. It is never a project root or a source of new claims.
      const archivesFile = home.path('data', 'works', 'commit-archives.json');
      const archives: Record<string, string[]> = existsSync(archivesFile) ? JSON.parse(readFileSync(archivesFile, 'utf8')) : {};
      const archiveOf = new Map<string, string>();
      for (const [directory, claims] of Object.entries(archives)) {
        for (const claim of claims) archiveOf.set(claim, directory);
      }
      const reposOfAsync = async (topicId: string) => {
        const refs = topics.refsOf(topicId);
        if (!refs.length) return [];
        const checks = await Promise.all(refs.map((ref) => lstat(join(ref.path, '.git')).then(() => true, () => false)));
        return refs.filter((_, i) => checks[i]);
      };
      const repoPath = (topicId: string, work: Pick<Work, 'repo' | 'hash'>) => {
        const ref = topics.refsOf(topicId).find((ref) => ref.refId === work.repo);
        return ref && (archiveOf.get(`${work.repo}:${work.hash}`) ?? ref.path);
      };
      const headOfAsync = async (repo: string) => {
        const fast = await fastHeadAsync(repo);
        if (fast) return fast;
        try { return await gitAsync(repo, ['rev-parse', 'HEAD']); } catch { return ''; }
      };
      const missingCommitAsync = async (repo: string, commitHash: string) =>
        (await gitAsync(repo, ['--no-replace-objects', 'cat-file', '--batch-check=%(objecttype)'], commitHash + '\n')) === `${commitHash} missing`;
      const observeHeads = async (topic: Topic) => {
        const repos = await reposOfAsync(topic.id);
        if (!repos.length) return [];
        return Promise.all(repos.map(async ({ refId, path }) => ({ refId, path, head: await headOfAsync(path) })));
      };
      const applyHeadCheckpoints = async (topic: Topic, observed: { refId: string; path: string; head: string }[], initialBook?: Book) => {
        if (initialBook) {
          let needed = false;
          for (const { refId, path, head } of observed) {
            const old = initialBook.heads[refId];
            if (old === undefined || (old && head && old !== head && await missingCommitAsync(path, old))) {
              needed = true;
              break;
            }
          }
          if (!needed) return;
        }
        for (let attempt = 0; ; attempt++) {
          const live = topics.get(topic.id);
          if (!live || live.deletedAt !== null || live.archivedAt !== null) return;
          if (attempt >= 5) throw new Error('works.json 在记录仓库基线期间持续被改写');
          const revision = revisions.get(topic.id) ?? 0;
          let book: Book;
          try {
            book = await readBookAsync(live);
          } catch (error) {
            if ((revisions.get(topic.id) ?? 0) !== revision) continue;
            throw error;
          }
          const updates: [string, string][] = [];
          for (const { refId, path, head } of observed) {
            const old = book.heads[refId];
            // A replacement clone can have no common objects with the repository that supplied the last checkpoint.
            // Start at this turn's observed HEAD so an unrelated history is never attributed to this member.
            if (old === undefined || (old && head && old !== head && await missingCommitAsync(path, old))) {
              updates.push([refId, head]);
            }
          }
          if (!updates.length) return;
          if ((revisions.get(topic.id) ?? 0) !== revision) continue;
          for (const [refId, head] of updates) book.heads[refId] = head;
          try {
            await saveAsync(live, book, revision, false);
            return;
          } catch (error) {
            if ((error as { conflict?: boolean }).conflict) continue;
            throw error;
          }
        }
      };
      const claimStore = <T>(fn: (claimed: Set<string>) => T): Promise<T> => {
        const next = claimedTail.then(async () => {
          let stored: string[] = [];
          try {
            stored = JSON.parse(await readFile(claimedFile, 'utf8')) as string[];
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
          }
          const claimed = new Set<string>(stored);
          const before = claimed.size;
          const result = fn(claimed);
          if (claimed.size !== before) {
            const temp = join(dirname(claimedFile), '.' + newId('claimed'));
            let staged = false, moved = false;
            try {
              await writeFile(temp, JSON.stringify([...claimed]), { flag: 'wx' });
              staged = true;
              await replaceFile(temp, claimedFile, () => true);
              moved = true;
            } finally {
              if (staged && !moved) await removePath(temp, { force: true }).catch(() => { /* best-effort cleanup */ });
            }
          }
          return result;
        });
        claimedTail = next.then(() => undefined, () => undefined);
        return next;
      };
      const claimCommits = async (topic: Topic, memberId: string, knownBook?: Book) => {
        const observed = await observeHeads(topic);
        if (!observed.length) return;
        const initialBook = knownBook ?? await readBookAsync(topic);
        const moved = observed.filter(({ refId, head }) => {
          const old = initialBook.heads[refId];
          return old !== undefined && head !== old;
        });
        if (!moved.length) return;
        const logs = new Map<string, { head: string; commits: { hash: string; at: number; title: string }[] }>();
        for (const { refId, path, head } of moved) {
          const old = initialBook.heads[refId]!;
          try {
            const out = await gitAsync(path, ['log', '--format=%H%x09%ct%x09%s', '-n', '100', old ? `${old}..HEAD` : 'HEAD']);
            const commits = out.split('\n').filter(Boolean).map((line) => {
              const [commitHash, at, title] = line.split('\t');
              return { hash: commitHash!, at: Number(at) * 1000, title: title ?? commitHash! };
            });
            logs.set(refId, { head, commits });
          } catch (problem) {
            ctx.runtime.onError('works: reading commits', problem);
          }
        }
        if (!logs.size) return;
        const found = await claimStore((claimed) => {
          const hashes = new Set([...claimed].map((claim) => claim.slice(claim.indexOf(':') + 1)));
          const newlyClaimed: Stored[] = [];
          for (const [refId, { commits }] of logs) {
            for (const { hash: commitHash, at, title } of commits) {
              if (hashes.has(commitHash)) continue; // one topic claims a commit, even through another reference to the same repository
              hashes.add(commitHash);
              claimed.add(`${refId}:${commitHash}`);
              newlyClaimed.push({
                id: workResource(topic.id, `commit:${commitHash.slice(0, 12)}`), kind: 'commit', title,
                repo: refId, hash: commitHash, by: memberId, at,
              });
            }
          }
          return newlyClaimed;
        });
        for (let attempt = 0; ; attempt++) {
          const live = topics.get(topic.id);
          if (!live || live.deletedAt !== null || live.archivedAt !== null) return;
          if (attempt >= 5) throw new Error('works.json 在认领提交期间持续被改写');
          const revision = revisions.get(topic.id) ?? 0;
          let book: Book;
          try {
            book = await readBookAsync(live);
          } catch (error) {
            if ((revisions.get(topic.id) ?? 0) !== revision) continue;
            throw error;
          }
          for (const [refId, { head }] of logs) book.heads[refId] = head;
          if (found.length) book.items = [...book.items, ...found];
          try {
            await saveAsync(live, book, revision);
            break;
          } catch (error) {
            if ((error as { conflict?: boolean }).conflict) continue;
            throw error;
          }
        }
        for (const work of found) changed({ topicId: topic.id, resource: work.id, kind: 'created' });
      };
      ctx.on('turn.started', ({ turn }) => {
        const topic = topics.get(turn.topicId);
        if (!topic || topic.deletedAt !== null || topic.archivedAt !== null) return;
        /* Capture loose/packed HEAD synchronously without spawning git so a commit made immediately after
           turn.started is never absorbed into the opening checkpoint; unknown layouts fall back asynchronously. */
        const openingRefs = topics.refsOf(topic.id)
          .filter(({ path }) => !!lstatSync(join(path, '.git'), { throwIfNoEntry: false }))
          .map(({ refId, path }) => ({ refId, path, head: fastHeadSync(path) }));
        enqueue(topic.id, async () => {
          const live = topics.get(turn.topicId);
          if (!live || live.deletedAt !== null || live.archivedAt !== null) return;
          /* Resolve any fallback git HEADs in parallel with the artifact baseline, then apply any needed head updates
             serially after the file baseline so the two never race on works.json revisions. */
          const headsPromise = openingRefs.length
            ? Promise.all(openingRefs.map(async ({ refId, path, head }) => ({
              refId, path, head: head ?? await headOfAsync(path),
            })))
            : Promise.resolve([] as { refId: string; path: string; head: string }[]);
          let latestBook: Book | undefined;
          try {
            const state = fileTurns.get(live.id);
            if (!state) {
              const { state: baseline, book } = await scanBaseline(live);
              latestBook = book;
              baseline.active.set(turn.turnId, turn.memberId);
              fileTurns.set(live.id, baseline);
            } else {
              try {
                latestBook = await captureGuarded(live, state);
              } finally {
                state.active.set(turn.turnId, turn.memberId);
              }
            }
          } finally {
            const observed = await headsPromise;
            if (observed.length) await applyHeadCheckpoints(live, observed, latestBook);
          }
        });
      });
      ctx.use({
        phase: Phase.TURN_ENDED,
        handle({ turn }) {
          enqueue(turn.topicId, async () => {
            const topic = topics.get(turn.topicId);
            const state = fileTurns.get(turn.topicId);
            let latestBook: Book | undefined;
            try {
              if (state?.active.has(turn.id)) {
                try {
                  if (topic && topic.deletedAt === null && topic.archivedAt === null) latestBook = await captureGuarded(topic, state);
                } finally {
                  state.active.delete(turn.id);
                  if (!state.active.size) fileTurns.delete(turn.topicId);
                }
              }
            } finally {
              const live = topics.get(turn.topicId);
              if (live && live.deletedAt === null && live.archivedAt === null) await claimCommits(live, turn.memberId, latestBook);
            }
          });
        },
        get: () => ({
          title: '异步捕捉本轮新增/修改的文件署名与引用仓库提交归属',
          when: '成员完成一轮后（异步排队，不阻塞主队列）',
        }),
      });
      /* A CLI must not write before its opening file baseline and git checkpoint exist: the first turn of a burst
         waits for the queued opening snapshot, without adding anything to its prompt. */
      ctx.use({
        phase: Phase.TURN_INIT,
        order: -50,
        async handle({ topicId, append }) {
          if (!append) await tails.get(topicId);
        },
        get: () => ({
          title: '等待本主题开场文件基线与 Git 检查点就绪',
          when: '新回合开始前（不向提示词追加正文）',
        }),
      });

      const workLine = (topic: Topic, w: Work) => {
        const detail = w.kind === 'file' ? `文件 ${w.path ?? w.resource}` : w.kind === 'link' ? `链接 ${w.url}` :
          w.kind === 'commit' ? `提交 ${w.hash!.slice(0, 8)} @ ${repoPath(sourceOf(topic, w).id, w) ?? w.repo}` : `结论：${w.text}`;
        return [
          `- ${w.title}（${w.id}）${detail}`,
          ...(w.kind === 'file' ? fileAuthors(w) : [nameOf(w.by)]),
          (w.from ? '共享' : '') + (w.current ? '产物' : '素材'), w.pinned && '置顶', w.from && sourceLine(w.from),
        ].filter(Boolean).join(' · ');
      };
      /* What the work is, in its own terms: the file's path in its source, the link, the commit, or the note's text. */
      const workDetail = (topic: Topic, w: Work) => {
        const path = w.kind === 'file' && w.path ? relativeFile(sourceOf(topic, w).dir, w.path) ?? w.path : w.resource;
        return w.kind === 'file' ? `文件 ${path}` : w.kind === 'link' ? `链接 ${w.url}` :
          w.kind === 'commit' ? `提交 ${w.hash!.slice(0, 8)} · ${basename(repoPath(sourceOf(topic, w).id, w) ?? w.repo!)}` : w.text;
      };
      /* For members reading a list: the detail with where it comes from, who made it and when. */
      const workSubtitle = (topic: Topic, w: Work) => {
        return [workDetail(topic, w), w.from && sourceLine(w.from), w.from?.note,
          ...(w.kind === 'file' ? fileAuthors(w) : [nameOf(w.by)]), workTimeFormat.format(w.at)].filter(Boolean).join('　· ');
      };
      const describeWork = (topic: Topic, w: Work, rootsCache?: Map<string, FileRoot[]>, verifiedFiles?: ReadonlySet<ResourceRef>) => {
        const target = workView(topic, w, rootsCache, verifiedFiles);
        const address = target && registry.openTarget(target, { topicId: topic.id });
        return {
          detail: workDetail(topic, w),
          ...(address ? { open: { url: address.url, ...(address.frame ? { frame: true } : {}) } } : {}),
        };
      };
      /* Listing waits for queued turn-boundary captures, so a caller right after a turn sees the attribution and
         commits that boundary produced. The plain service stays synchronous. */
      const listWorks = async (topic: Topic, scope?: string, target?: string) => {
        await tails.get(topic.id);
        const { own, shared, book, verifiedFiles } = await listAllAsync(topic, scope !== 'own');
        const available = scope === 'own' ? own : scope === 'shared' ? shared : [...own, ...shared];
        const selected = target ? available.filter((work) => work.resource === target) : available;
        const retentionOf = retentionFor(topic, book);
        const rootsCache = new Map<string, FileRoot[]>();
        return selected.map((work) => ({ ...work, ...describeWork(topic, work, rootsCache, verifiedFiles),
          retention: work.from ? undefined : retentionOf(work.resource) }));
      };
      /* The overview of a topic as GET /api/topics/:id/works returns it, pushed per topic. */
      worksView = ctx.get('push').scoped('works', {
        list: (id) => { const topic = topics.get(id); return topic && topic.deletedAt === null ? listWorks(topic) : []; },
      });
      ctx.effect(entry.op({
        name: 'works.list', about: '列出本主题及来自祖先、直接引用主题的产物与素材。',
        input: object({
          id: { type: 'string' },
          scope: { type: 'string', enum: ['all', 'own', 'shared'], description: '默认 all，own 列本主题的产物和素材，shared 列共享产物和共享素材' },
          target: { type: 'string', description: '按资源地址查一项' },
        }, ['id']),
        http: ['GET', '/api/topics/:id/works'], topic: 'id', agent: true,
        async run({ id, scope, target }) {
          const topic = need(id);
          if (!scope && !target) return worksView!.read(topic.id);
          return listWorks(topic, scope, target);
        },
        text: (works: Work[], { id }) => {
          const topic = need(id);
          return works.map((work) => workLine(topic, work)).join('\n') || '（还没有产物）';
        },
      }));
      ctx.effect(entry.op({
        name: 'works.add', about: '用 title 和 text 登记正式结论，用 url 或外部原件的 path 登记参考素材。artifacts/ 的文件自动列为产物。临时文件和聊天附件可直接按路径引用。',
        input: object({
          id: { type: 'string' }, title: { type: 'string' },
          path: { type: 'string' }, url: { type: 'string' }, text: { type: 'string' },
          kind: { type: 'string', enum: ['path', 'url', 'text'] }, value: { type: 'string' },
        }, ['id', 'title']),
        http: ['POST', '/api/topics/:id/works'], topic: 'id', agent: true,
        run: ({ id, title, kind, value, path, url, text }, caller) =>
          add(writable(id), kind ? { title, [kind]: value } : { title, path, url, text }, actorOf(caller)),
        text: (work: Stored) => `已登记「${work.title}」。`,
      }));
      ctx.effect(entry.op({
        name: 'works.write', about: '在主题 artifacts/ 写入当前主题的正式产物（RFC、标准文档、资料包）。临时脚本、补丁和验收过程文件直接写入 tmp/。',
        input: object({
          id: { type: 'string' },
          path: { type: 'string', description: '相对于主题 artifacts/ 的文件路径，如 reports/plan.md' },
          content: { type: 'string', description: '要写入的 UTF-8 文本内容' },
          revision: { type: 'string', description: '读到的版本（取自 files.edit 或上一次写入），文件被别人改过就不写。空串表示只新建。省略则直接覆盖' },
        }, ['id', 'path', 'content']),
        http: ['POST', '/api/topics/:id/works/write'], topic: 'id', agent: true,
        run: ({ id, path, content, revision }, caller) => write(writable(id), { path, content, revision }, actorOf(caller)),
        // A path on another host is not told here. The address is.
        text: (work: { path?: string; id?: string; resource: string; revision: string }) =>
          `已写入 ${work.path ? `${work.path}（${work.id}）` : work.resource}。版本 ${work.revision}`,
      }));
      ctx.effect(entry.op({
        name: 'works.remove', about: '按资源地址从主题页移除一件产物。文件仍留在原处。',
        input: object({ id: { type: 'string' }, work: { type: 'string' } }, ['id', 'work']),
        http: ['DELETE', '/api/topics/:id/works/:work'], topic: 'id', agent: true,
        run({ id, work }) {
          const topic = writable(id);
          const { resource } = requireOwn(topic, work, '移除');
          const book = bookOf(topic);
          // A file under artifacts/ is only hidden. Registered and claimed works are removed from the book.
          const derived = inTopicArtifacts(topic.id, resource);
          if (!derived && book.files) delete book.files[resource];
          save(topic, { ...book, items: derived ? book.items : book.items.filter((w) => w.id !== resource),
            pinned: book.pinned.filter((id) => id !== resource), ...(derived ? { hidden: [...(book.hidden ?? []), resource] } : {}) });
          changed({ topicId: id, resource, kind: 'deleted' });
        },
      }));
      ctx.effect(entry.op({
        name: 'works.pin', about: '按编号将本主题的条目置顶为产物。on 为 true 时置顶，为 false 或省略时恢复原分类。',
        input: object({ id: { type: 'string' }, work: { type: 'string' }, on: { type: 'boolean' } }, ['id', 'work']),
        http: ['POST', '/api/topics/:id/works/pin'], topic: 'id', agent: true,
        run({ id, work, on }) {
          const topic = writable(id);
          requireOwn(topic, work, on ? '置顶' : '取消置顶');
          const book = bookOf(topic);
          const rest = book.pinned.filter((id) => id !== work);
          save(topic, { ...book, pinned: on ? [...rest, work] : rest });
          const target = managedResource(id, work);
          if (target) changed({ topicId: id, resource: work as ResourceRef, kind: 'retention',
            entry: { path: join(realpathSync.native(topic.dir), target.path) } });
          else changed({ topicId: id, resource: work as ResourceRef, kind: 'updated' });
        },
      }));
      ctx.effect(entry.op({
        name: 'works.log', about: '按需查看当前主题的观测、批注和已投递动作。可按资源地址、界面、对象、事件或批注编号筛选。',
        input: object({
          id: { type: 'string' }, resource: resourceField, surface: eventFields.surface, target: eventFields.target, event: eventFields.event,
          annotationId: { type: 'string' }, limit: { type: 'number', description: '筛选后最多返回几条' },
        }, ['id']),
        http: ['GET', '/api/topics/:id/works/ops'], topic: 'id', agent: true,
        run({ id, limit, resource, surface, target, event, annotationId }, { member }) {
          const topic = need(id);
          const size = Math.trunc(Math.max(1, Math.min(limit || (member ? 30 : 50), member ? 200 : 500)));
          return journal(topic, size, (op) =>
            (resource === undefined || op.resource === resource) &&
            (surface === undefined || op.surface === surface) && (target === undefined || op.target === target) &&
            (event === undefined || op.event === event) &&
            (annotationId === undefined || (op.event === 'annotate' && op.payload?.annotationId === annotationId)));
        },
        text(ops: WorkOp[], { id }) {
          if (!ops.length) return '（没有匹配的工作台事件）';
          const works = ops.some((op) => op.resource) ? new Map<string, Work>(list(need(id)).map((w) => [w.resource, w])) : new Map<string, Work>();
          return ops.map((op) => opLine(op, works)).join('\n');
        },
      }));
      ctx.effect(entry.op({
        name: 'works.observe', about: '记下工作台观测事件（查看、定位等），只进工作台流水，不产生批注。要写批注用 annotations.create，读取用 annotations.list。',
        input: object({ id: { type: 'string' }, ...eventFields }, ['id', 'event']),
        http: ['POST', '/api/topics/:id/works/events'], topic: 'id', agent: true, archived: true, maxBody: 2 * EVENT_SIZE,
        run: ({ id, ...input }, caller) => observe(need(id), publicEvent(input), actorOf(caller)),
        text: (op: WorkOp) => op.event === 'annotate' ? '已记录批注观测（批注请用 annotations.create）' : `已记录 ${op.event}`,
      }));
      ctx.effect(entry.op({
        name: 'works.act', about: '向查看器投递 resource、event 与可选 locator。非文件工作台动作使用 surface 和 target 指定接收者。',
        input: object({ id: { type: 'string' }, ...eventFields }, ['id', 'event']),
        http: ['POST', '/api/topics/:id/works/ops'], topic: 'id', agent: true, maxBody: 2 * EVENT_SIZE,
        run: ({ id, ...input }, caller) => dispatch(need(id), publicEvent(input), actorOf(caller)),
        text(op: WorkOp, { id }) {
          const works = op.resource ? new Map<string, Work>(list(need(id)).map((w) => [w.resource, w])) : new Map<string, Work>();
          return `好：${opLine(op, works)}`;
        },
      }));
      ctx.when('skills', (skills) => skills.registerDir(fileURLToPath(new URL('./skills', import.meta.url))));
      ctx.when('works', (works) => works.registerTopicRecords([
        { name: 'works.json', about: '主题产物、外链与文件保留配置' },
        { name: 'works.jsonl', about: '主题产物与文件操作记录' },
      ]));

      // ── for the overview, topic context and memory ────────────────────────
      const groupsForAsync = async (topic: Topic) => {
        const { own, shared } = await listAllAsync(topic, true);
        return [
          { id: 'works', title: '产物', rows: own.filter((w) => w.current), scope: 'own' },
          { id: 'shared-works', title: '共享产物', rows: shared.filter((w) => w.current), scope: 'shared' },
          { id: 'materials', title: '素材', rows: own.filter((w) => !w.current), scope: 'own' },
          { id: 'shared-materials', title: '共享素材', rows: shared.filter((w) => !w.current), scope: 'shared' },
        ];
      };
      ctx.use({
        phase: Phase.TOPIC_CONTEXT,
        order: -10,
        async handle(topicCtx) {
          const { topicId } = topicCtx;
          const topic = topics.get(topicId);
          if (!topic) return;
          const line = (w: Work) => `- ${w.title}（${w.id}）：${workSubtitle(topic, w)}`;
          topicCtx.appendBlock((await groupsForAsync(topic)).flatMap(({ id, title, rows, scope }): ContextBlock[] => {
            if (id === 'works') {
              // The topic's standard documents (artifacts/rfc-*.md) are where its design is read: never trimmed.
              const rfc = rows.filter((w) => w.kind === 'file' && /^rfc-.*\.md$/i.test(basename(w.path ?? '')));
              const compactRfc = (w: Work) => {
                const chars = [...w.title.replace(/\s+/g, ' ').trim()];
                return `- ${w.id}　· ${chars.length > 40 ? `${chars.slice(0, 39).join('')}…` : chars.join('')}`;
              };
              return [
                ...(rfc.length ? [{ section: 'topic' as const, title: '正式 RFC', lines: rfc.map(line), compact: rfc.map(compactRfc), keep: true, more: `用 host_invoke 调 works.list(id: "${topicId}", scope: "own") 查看` }] : []),
                ...(rows.length > rfc.length || !rfc.length ? [{ section: 'topic' as const, title, lines: rows.filter((w) => !rfc.includes(w)).map(line), more: `用 host_invoke 调 works.list(id: "${topicId}", scope: "own") 查看` }] : []),
              ];
            }
            return rows.length ? [{ section: 'topic', lines: [`${title}：${rows.length} 份（需要时用 host_invoke 调 works.list(scope: "${scope}") 查看）`] }] : [];
          }));
        },
        get: () => ({
          title: '本主题产物清单以及素材和共享条目数量',
          when: '成员查看主题说明或进入主题首轮时，按需用 works.list 查明细',
        }),
      });
      ctx.when('memory.sources', (sources) => sources.register({
        event: 'resource.changed' as const,
        topics(sourceId?: string) {
          const sources = sourceId ? [sourceId] : topics.list().filter((topic) => ownList(topic).length).map((topic) => topic.id);
          const affected = new Set(sources);
          for (const id of affected) for (const child of topics.children(id)) if (!elsewhere(child.id)) affected.add(child.id);
          for (const id of sources) for (const ref of topics.referencedBy(id)) affected.add(ref.topicId);
          return affected;
        },
        async docs(topicId: string) {
          const topic = topics.get(topicId);
          if (!topic) return [];
          return (await groupsForAsync(topic)).filter(({ rows }) => rows.length).map(({ id, title, rows }) => ({
            id, title,
            text: rows.map((w) => [w.title, workSubtitle(topic, w)].filter(Boolean).join('：')).join('\n'),
            rowIds: rows.map((row) => row.id),
          }));
        },
      }));
      // What the viewer shows: the file of a work as it is (with ranges, for video), or what a commit changed.
      ctx.effect(entry.route('GET', '/api/topics/:id/works/content', async ({ params, query, raw, res }) => {
        const topic = need(params.id!);
        const address = query.get('resource');
        const work = address && resolveResource(topic, address);
        if (!work) throw new HttpError(404, '没有这个资源');
        if (work.kind === 'commit') {
          const repo = repoPath(work.from?.topicId ?? topic.id, work);
          if (!repo) throw new HttpError(404, '没有这个仓库引用');
          try {
            return { text: (await gitAsync(repo, ['--no-replace-objects', 'show', '--no-ext-diff', '--no-textconv', '--stat', '--patch', '--format=%H%n%an  %ad%n%n%B', work.hash!, '--'])).slice(0, 400_000) };
          } catch (error) {
            throw new HttpError(400, errorText(error));
          }
        }
        if (work.kind !== 'file') throw new HttpError(404, '这个产物的文件不在了');
        const file = work.path!;
        if (query.get('render') === 'true' || !fileMime(file).startsWith('text/html')) return sendUserFile(res, file, raw);
        sandboxUserContent(res);
        res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-cache', 'content-length': statSync(file).size });
        const stream = createReadStream(file);
        res.once('close', () => stream.destroy());
        stream.on('error', (error) => res.destroy(error)).pipe(res);
        return HANDLED;
      }, { remoteContent: 'id' }));
      ctx.effect(entry.route('GET', '/api/topics/:id/files/local-preview/:token/content', ({ params, query, raw, res }) => {
        if (elsewhere(params.id!)) throw new HttpError(403, '远端主题不能打开本机路径');
        const topic = need(params.id!);
        const { entry, stat, fd } = localPreviews.open(topic.id, params.token!);
        return sendEphemeralFile(res, entry.path, stat, fd, raw, {
          previewText: query.get('preview') === 'text',
          renderHtml: query.get('render') === 'true',
          download: query.get('download') === '1',
        });
      }));
      // The viewer page and its document libraries, straight from where npm put them.
      const mount = (prefix: string, dir: string) => { if (existsSync(dir)) ctx.effect(entry.files(prefix, dir)); };
      const here = fileURLToPath(new URL('.', import.meta.url));
      mount('/works/lib/docx-preview', join(packageRoot('docx-preview', import.meta.url), 'dist'));
      mount('/works/lib/jszip', join(packageRoot('jszip', import.meta.url), 'dist'));
      mount('/works/lib/pdfjs', packageRoot('pdfjs-dist', import.meta.url));
      mount('/works/lib/pptx-wasm', join(packageRoot('pptx-wasm', import.meta.url), 'dist'));
      mount('/works/lib/read-excel-file', join(packageRoot('read-excel-file/package.json', import.meta.url), 'bundle'));
      mount('/works', join(here, 'web'));
    },
  };
}
