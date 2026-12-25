import { createHash } from 'node:crypto';
import { lstat, readdir, readFile, stat as statFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import type { TurnRecord } from '../core/a2a.ts';
import { referenceMark } from '../core/messages.ts';
import { withExcerpts } from '../core/parts.ts';
import { parseResource } from '../core/resource.ts';
import type { ResourceChange } from '../core/resource.ts';
import { isDirRef, isTopicRef } from '../core/types.ts';
import type { Message, Topic } from '../core/types.ts';
import type { Ctx, Disposer } from '../runtime/runtime.ts';
import { Phase } from './hooks.ts';
import type {
  MemoryDoc, MemoryKind, MemoryNote, MemoryRead, MemorySearchFilters, MemorySearchResult, MemorySource,
} from './contracts.ts';
import {
  isMemoryArtifact as artifact, isMemoryArtifactDir as artifactDir, isMemoryDocumentFile as documentFile,
  MEMORY_ARTIFACT_MAX_DEPTH as ARTIFACT_MAX_DEPTH, memoryDocumentKey as documentKey, memoryFileId as fileId,
  memorySummaryId as summaryId, originOf, resolveSource, whereOf,
} from './memory-origin.ts';
import { isStrongToken, strongNoteMatch, tokenize } from './memory-text.ts';

const BATCH = 200;
const EXACT_WINDOW = 512;
const EXACT_QUERY_TERMS = 16;
const FILE_BYTES = 512 * 1024;

export interface MemoryCorpusTarget {
  readonly id?: string;
  needsRebuild(): boolean;
  fingerprints(): Promise<Map<string, string>> | Map<string, string>;
  rebuild(docs: AsyncIterable<MemoryDoc>): Promise<void>;
  upsert(docs: MemoryDoc[]): Promise<void> | void;
  remove(ids: string[]): Promise<void> | void;
  removeTopic(topicId: string): Promise<void> | void;
  onTurnEnded?(payload: { turn: TurnRecord; message?: Message }): Promise<void> | void;
}

export type MemoryCorpusChange = (target: MemoryCorpusTarget) => Promise<void>;

export interface MemoryCorpus {
  reconcile(target: MemoryCorpusTarget, force?: boolean): Promise<boolean>;
  flushPages(target: MemoryCorpusTarget): Promise<void>;
  noteDoc(note: MemoryNote): MemoryDoc;
  read(id: string, opts?: { context?: boolean; history?: boolean }): Promise<MemoryRead | undefined>;
  direct(query: string, opts: MemorySearchFilters): Promise<MemorySearchResult<MemoryDoc> | undefined> | MemorySearchResult<MemoryDoc> | undefined;
  searchExact(query: string, opts: MemorySearchFilters): Promise<MemorySearchResult<MemoryDoc>>;
  counts(): Record<MemoryKind, number>;
  readonly pagesPending: boolean;
  /** Pages a plugin contributes, bound to its change event while the registration lasts. */
  registerSource(plugin: string, source: MemorySource): Disposer;
  close(): Promise<void>;
}

function exactTerms(query: string): string[] {
  const normalized = query.normalize('NFC').toLowerCase().trim();
  if (!normalized) return [];
  const unique = [...new Set(tokenize(normalized))].slice(0, EXACT_QUERY_TERMS);
  return unique.length ? unique : [normalized];
}

type ExactPlan = { terms: string[]; strong: string[]; weak: string[]; hasTier2: boolean };
function exactPlan(query: string): ExactPlan {
  const terms = exactTerms(query);
  const strong: string[] = [];
  const weak: string[] = [];
  if (terms.length > 3) {
    for (const term of terms) {
      if (isStrongToken(term)) strong.push(term);
      else weak.push(term);
    }
  }
  return { terms, strong, weak, hasTier2: strong.length > 0 && weak.length > 0 };
}

type ScoredExact = { doc: MemoryDoc; tier: 1 | 2 | 3; matched: number };
type ExactRescue = { plan: ExactPlan; archived: (topicId: string) => boolean };

function scoreExactDoc(doc: MemoryDoc, plan: ExactPlan): ScoredExact | undefined {
  const fields = doc.kind === 'message'
    ? [doc.text]
    : [doc.title, ...doc.topicPath, ...doc.tags, ...(doc.kind === 'file' && doc.origin.doc ? [doc.origin.doc] : []), doc.text];
  const haystack = fields.join('\n').toLowerCase();
  let matched = 0;
  for (const term of plan.terms) {
    if (haystack.includes(term)) matched++;
  }
  if (!matched) return undefined;
  if (matched === plan.terms.length) return { doc, tier: 3, matched };
  if (plan.hasTier2 && plan.strong.every((term) => haystack.includes(term)) && plan.weak.some((term) => haystack.includes(term))) {
    return { doc, tier: 2, matched };
  }
  return { doc, tier: 1, matched };
}

function rankExact(entries: ScoredExact[], limit: number, partial: boolean, rescue?: ExactRescue): MemorySearchResult<MemoryDoc> {
  if (!entries.length) return { by: 'exact', total: 0, ...(partial ? { partial: true } : {}), hits: [] };
  const bestTier = entries.reduce((max, item) => Math.max(max, item.tier), 0);
  const chosen = entries.filter((item) => item.tier === bestTier)
    .sort((a, b) => b.matched - a.matched || b.doc.createdAt - a.doc.createdAt || a.doc.id.localeCompare(b.doc.id));
  let total = chosen.length;
  let hits = chosen;
  if (rescue) {
    const eligible = entries.map((item) => {
      if (item.doc.kind !== 'note' || item.doc.state !== 'active') return undefined;
      if (item.doc.topicId && rescue.archived(item.doc.topicId)) return undefined;
      const tokens = new Set(tokenize(item.doc.title + ' ' + item.doc.text, true));
      const matched = rescue.plan.terms.filter((term) => tokens.has(term));
      return strongNoteMatch(rescue.plan.terms, matched) ? { item, matched: matched.length } : undefined;
    }).filter((item): item is { item: ScoredExact; matched: number } => item !== undefined)
      .sort((a, b) => b.matched - a.matched || b.item.doc.updatedAt - a.item.doc.updatedAt)
      .slice(0, 2)
      .map(({ item }) => item);
    if (eligible.length) {
      total += eligible.filter((item) => !chosen.includes(item)).length;
      const rest = chosen.filter((item) => !eligible.includes(item));
      hits = rest.slice();
      const firstAt = rest[0]?.tier === 3 ? 1 : 0;
      hits.splice(firstAt, 0, eligible[0]!);
      if (eligible[1]) hits.splice(firstAt + 2, 0, eligible[1]);
    }
  }
  return {
    by: 'exact', total,
    ...(partial ? { partial: true } : {}),
    hits: hits.slice(0, limit).map(({ doc }) => doc),
  };
}

type Place = Pick<MemoryDoc, 'topicId' | 'topicPath' | 'tags'>;
type PageLinks = { topicId: string; plugin: string; keys: string[]; addressed?: MemoryDoc };
type Stamp = Pick<MemoryDoc, 'kind' | 'fingerprint' | 'createdAt' | 'state'> & { authorId?: string; page?: PageLinks; file?: { mtimeMs: number; size: number } };

function fingerprint(doc: Omit<MemoryDoc, 'fingerprint'>, revision?: unknown): MemoryDoc {
  return { ...doc, fingerprint: createHash('sha256').update(JSON.stringify([doc, revision])).digest('hex') };
}

/** The page links follow the same upserts, deletions and rebuild as the document fingerprints. */
class Catalogue extends Map<string | null, Map<string, Stamp>> {
  readonly linked = new Map<string, Set<PageLinks>>();

  private link(page: PageLinks, add: boolean): void {
    for (const key of page.keys) {
      const entries = this.linked.get(key) ?? new Set<PageLinks>();
      if (add) this.linked.set(key, entries.add(page));
      else if (entries.delete(page) && !entries.size) this.linked.delete(key);
    }
  }
  forget(topicId: string | null, id: string): void {
    const entries = this.get(topicId);
    const page = entries?.get(id)?.page;
    if (page) this.link(page, false);
    entries?.delete(id);
  }
  forgetTopic(id: string): void {
    for (const stamp of this.get(id)?.values() ?? []) if (stamp.page) this.link(stamp.page, false);
    this.delete(id);
  }
  remember(doc: MemoryDoc): void {
    this.forget(doc.topicId, doc.id);
    const entries = this.get(doc.topicId) ?? new Map<string, Stamp>();
    this.set(doc.topicId, entries);
    const file = doc.kind === 'file' ? { mtimeMs: doc.meta!.mtimeMs!, size: doc.meta!.size! } : undefined;
    let page: PageLinks | undefined;
    if (doc.kind === 'page') {
      const { sectionPlugin, rowMessages } = doc.meta!;
      const { rowAddresses } = doc.origin;
      const items = Object.keys(rowAddresses ?? {}).map((id) => 'item:' + id);
      page = { plugin: sectionPlugin!, topicId: doc.topicId!, keys: ['plugin:' + sectionPlugin, ...items, ...(rowMessages ?? [])],
        addressed: rowAddresses ? doc : undefined };
      this.link(page, true);
    }
    entries.set(doc.id, { kind: doc.kind, fingerprint: doc.fingerprint, createdAt: doc.createdAt, state: doc.state,
      authorId: doc.meta?.authorId, file, page });
  }
}

async function missing<T>(read: Promise<T>): Promise<T | undefined> {
  try {
    return await read;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return undefined;
  }
}

/** Shared corpus reader, fingerprinter, incremental event subscriber, and exact-search fallback for memory plugins. */
export function createMemoryCorpus(ctx: Ctx, submit: (change: MemoryCorpusChange) => void): MemoryCorpus {
  const topics = ctx.get('topics');
  const messages = ctx.get('messages');
  const members = ctx.get('members');
  let known = new Catalogue();
  const pages = new Map<string, NodeJS.Timeout>();
  const live = (id: string) => {
    const topic = topics.get(id);
    return topic && topic.deletedAt === null ? topic : undefined;
  };
  const placeOf = (topic: Topic): Place => ({ topicId: topic.id, topicPath: topics.path(topic.id).map((node) => node.title), tags: topic.tags });

  const topicDoc = (topic: Topic, place = placeOf(topic)) => fingerprint({
    ...place, origin: originOf({ topicId: topic.id }), id: `topic:${topic.id}`, kind: 'topic', title: topic.title, who: '主题', text: topic.title, state: 'active',
    createdAt: topic.createdAt, updatedAt: topic.createdAt,
    meta: { parentId: topic.parentId, dirRefs: topics.refsOf(topic.id).map((ref) => ref.path), topicRefs: topic.refs.filter(isTopicRef).map((ref) => ref.topicId), archivedAt: topic.archivedAt },
  });
  const messageDoc = (item: Message, place: Place): MemoryDoc | undefined => {
    const text = withExcerpts(item, [referenceMark(item).trimStart(), item.content].filter(Boolean).join('\n\n'));
    if (item.from.kind === 'system' || item.seq === null || !text.trim()) return undefined;
    return fingerprint({
      ...place, origin: originOf({ topicId: item.topicId, messageId: item.id }), id: item.id, kind: 'message', title: '', who: members.get(item.from.id)?.name ?? item.from.id, text,
      state: 'active', createdAt: item.createdAt, updatedAt: item.createdAt,
      meta: { authorId: item.from.id, thread: item.thread, replyTo: item.replyTo, read: item.read },
    }, item.parts);
  };
  const noteDoc = (note: MemoryNote): MemoryDoc => fingerprint({
    origin: (note.source && resolveSource(note.source)?.origin) ?? originOf({ topicId: note.source?.topicId ?? note.topicId }),
    id: note.id, kind: 'note', topicId: note.topicId, topicPath: note.topicId ? topics.path(note.topicId).map((node) => node.title) : [],
    tags: note.tags, title: note.title ?? '', who: note.who, text: note.text, state: note.state, version: note.version,
    createdAt: note.at, updatedAt: note.updatedAt, meta: { authorId: note.authorId, source: note.source },
  });
  const reportedConflicts = new Set<string>();
  const reportPageConflict = (id: string, existing: string, incoming: string) => {
    const key = `${id}\0${existing}\0${incoming}`;
    if (reportedConflicts.has(key)) return;
    reportedConflicts.add(key);
    ctx.runtime.onError('memory source page conflict', new Error(`记忆栏目编号冲突（${id}）：${existing} 与 ${incoming}，已忽略 ${incoming} 的冲突条目`));
  };

  async function* pageDocs(topic: Topic, place: Place, plugin?: string): AsyncIterable<MemoryDoc> {
    const seen = new Map<string, string>();
    const summary = summaryId(topic.id);
    if (!plugin || plugin === 'topics') {
      const text = topics.summary(topic.id).trim();
      if (text) {
        seen.set(summary, 'topics');
        const stat = await missing(statFile(join(topic.dir, 'summary.md')));
        yield fingerprint({
          ...place, origin: originOf({ topicId: topic.id, doc: 'summary.md' }), id: summary, kind: 'page', title: '摘要', who: '摘要', text, state: 'active',
          createdAt: topic.createdAt, updatedAt: stat?.mtimeMs ?? topic.createdAt, meta: { sectionPlugin: 'topics' },
        });
      }
    }
    for (const { plugin: owner, source } of [...sources].filter((entry) => !plugin || entry.plugin === plugin)) {
      for (const item of await source.docs(topic.id)) {
        const text = item.text.trim();
        if (!text) continue;
        const id = `page:${topic.id}:${item.id}`;
        const existing = seen.get(id) ?? (id === summary ? 'topics' : plugin ? known.get(topic.id)?.get(id)?.page?.plugin : undefined);
        if (existing && (existing !== owner || seen.has(id))) {
          reportPageConflict(id, existing, owner);
          continue;
        }
        seen.set(id, owner);
        const addresses = item.rowAddresses && Object.keys(item.rowAddresses).length ? item.rowAddresses : undefined;
        const messages = item.rowMessages?.length ? [...new Set(item.rowMessages)] : undefined;
        yield fingerprint({
          ...place, origin: originOf({ topicId: topic.id }, addresses), id, kind: 'page', title: item.title, who: item.title, text, state: 'active',
          createdAt: topic.createdAt, updatedAt: topic.createdAt, meta: {
            sectionPlugin: owner,
            ...(item.rowIds ? { rowIds: item.rowIds } : {}),
            ...(item.rowAnchors ? { rowAnchors: item.rowAnchors } : {}),
            ...(messages ? { rowMessages: messages } : {}),
          },
        });
      }
    }
  }

  async function loadArtifactFile(
    topic: Topic, place: Place, path: string, relPath: string, name: string, stat: { isFile(): boolean; mtimeMs: number; size: number }, keepCached?: (id: string) => void,
  ): Promise<MemoryDoc | undefined> {
    if (!stat.isFile() || stat.size > FILE_BYTES) return undefined;
    const id = fileId(topic.id, relPath);
    const previous = keepCached && known.get(topic.id)?.get(id)?.file;
    if (previous && previous.mtimeMs === stat.mtimeMs && previous.size === stat.size) {
      keepCached(id);
      return undefined;
    }
    const text = await missing(readFile(path, 'utf8'));
    if (text === undefined || Buffer.byteLength(text) > FILE_BYTES) return undefined;
    return fingerprint({
      ...place, origin: originOf({ topicId: topic.id, doc: relPath }), id, kind: 'file', title: name, who: relPath, text, state: 'active',
      createdAt: stat.mtimeMs, updatedAt: stat.mtimeMs, meta: { mtimeMs: stat.mtimeMs, size: stat.size },
    });
  }

  async function readArtifact(
    topic: Topic, place: Place, root: string, relPath: string, keepCached?: (id: string) => void,
  ): Promise<MemoryDoc | undefined> {
    const parts = relPath.slice('artifacts/'.length).split('/');
    let current = root;
    for (let i = 0; i < parts.length - 1; i++) {
      current = join(current, parts[i]!);
      if (!(await missing(lstat(current)))?.isDirectory()) return undefined;
    }
    const name = parts.at(-1)!;
    const path = join(current, name);
    const stat = await missing(lstat(path));
    return stat ? loadArtifactFile(topic, place, path, relPath, name, stat, keepCached) : undefined;
  }

  async function* fileDocs(topic: Topic, place: Place, keepCached?: (id: string) => void, only?: string): AsyncIterable<MemoryDoc> {
    const root = join(topic.dir, 'artifacts');
    if (!(await missing(lstat(root)))?.isDirectory()) return;
    if (only !== undefined) {
      if (!artifact(only)) return;
      const doc = await readArtifact(topic, place, root, only, keepCached);
      if (doc) yield doc;
      return;
    }
    const walk = async function* (dir: string, prefix: string, depth: number): AsyncIterable<MemoryDoc> {
      const names = (await missing(readdir(dir))) ?? [];
      for (const name of names) {
        const path = join(dir, name);
        const stat = await missing(lstat(path));
        if (!stat) continue;
        if (stat.isDirectory()) {
          if (depth < ARTIFACT_MAX_DEPTH && artifactDir(name)) {
            yield* walk(path, prefix ? `${prefix}/${name}` : name, depth + 1);
          }
          continue;
        }
        if (!documentFile(name)) continue;
        const relPath = `artifacts/${prefix ? `${prefix}/${name}` : name}`;
        const doc = await loadArtifactFile(topic, place, path, relPath, name, stat, keepCached);
        if (doc) yield doc;
      }
    };
    yield* walk(root, '', 0);
  }

  async function* topicDocs(topic: Topic): AsyncIterable<MemoryDoc> {
    const place = placeOf(topic);
    yield topicDoc(topic, place);
    for (let after = 0; ; ) {
      const batch = messages.page(topic.id, { after, limit: BATCH });
      for (const message of batch) {
        const doc = messageDoc(message, place);
        if (doc) yield doc;
      }
      if (batch.length < BATCH) break;
      after = batch.at(-1)!.seq!;
      await setImmediate();
    }
    for (const note of ctx.when('notes')?.forTopic(topic.id) ?? []) yield noteDoc(note);
    yield* pageDocs(topic, place);
    yield* fileDocs(topic, place);
  }

  async function* allDocs(next: Catalogue): AsyncIterable<MemoryDoc> {
    for (const topic of topics.list()) {
      if (topic.deletedAt !== null) continue;
      for await (const doc of topicDocs(topic)) {
        next.remember(doc);
        yield doc;
      }
    }
    for (const note of ctx.when('notes')?.forTopic(null) ?? []) {
      const doc = noteDoc(note);
      next.remember(doc);
      yield doc;
    }
  }

  async function reconcile(engine: MemoryCorpusTarget, force = false): Promise<boolean> {
    reportedConflicts.clear();
    reconciling = true;
    const next = new Catalogue();
    const rebuilt = force || engine.needsRebuild();
    if (rebuilt) {
      await engine.rebuild(allDocs(next));
    } else {
      const indexed = await engine.fingerprints();
      let changed: MemoryDoc[] = [];
      for await (const doc of allDocs(next)) {
        if (indexed.get(doc.id) !== doc.fingerprint) changed.push(doc);
        indexed.delete(doc.id);
        if (changed.length === BATCH) {
          await engine.upsert(changed);
          changed = [];
        }
      }
      if (changed.length) await engine.upsert(changed);
      if (indexed.size) await engine.remove([...indexed.keys()]);
    }
    known = next;
    return rebuilt;
  }

  async function put(engine: MemoryCorpusTarget, docs: MemoryDoc[]): Promise<void> {
    if (!docs.length) return;
    await engine.upsert(docs);
    for (const doc of docs) known.remember(doc);
  }

  async function drop(engine: MemoryCorpusTarget, topicId: string | null, ids: string[]): Promise<void> {
    if (!ids.length) return;
    await engine.remove(ids);
    for (const id of ids) known.forget(topicId, id);
  }

  async function refresh(engine: MemoryCorpusTarget, topic: Topic, kind: 'all' | 'sections' | 'pages' | 'files', plugin?: string): Promise<void> {
    const entries = known.get(topic.id);
    const stale = new Set<string>();
    for (const [id, stamp] of entries ?? []) {
      if (plugin && stamp.page?.plugin !== plugin) continue;
      if (kind === 'all' || (kind !== 'pages' && stamp.kind === 'file') || (kind !== 'files' && stamp.kind === 'page')) stale.add(id);
    }
    const place = placeOf(topic);
    const docs = kind === 'all' ? topicDocs(topic) : sections();
    async function* sections() {
      if (kind !== 'files') yield* pageDocs(topic, place, plugin);
      if (kind !== 'pages') yield* fileDocs(topic, place, (id) => stale.delete(id));
    }
    let batch: MemoryDoc[] = [];
    for await (const doc of docs) {
      stale.delete(doc.id);
      if (entries?.get(doc.id)?.fingerprint !== doc.fingerprint) batch.push(doc);
      if (batch.length === BATCH) {
        await put(engine, batch);
        batch = [];
      }
    }
    await put(engine, batch);
    await drop(engine, topic.id, [...stale]);
  }

  const lineage = (topic: Topic) => JSON.stringify([topic.title, topic.parentId, topic.tags, topic.refs.filter(isDirRef), topic.caps]);
  const tree = new Map(topics.list().map((topic) => [topic.id, lineage(topic)]));
  function later(id: string): void {
    clearTimeout(pages.get(id));
    pages.set(id, setTimeout(() => {
      pages.delete(id);
      submit(async (engine) => {
        const topic = live(id);
        if (topic) await refresh(engine, topic, 'sections');
      });
    }, 300));
  }
  async function flushPages(engine: MemoryCorpusTarget): Promise<void> {
    const ids = [...pages.keys()];
    for (const id of ids) clearTimeout(pages.get(id));
    pages.clear();
    for (const id of ids) {
      const topic = live(id);
      if (topic) await refresh(engine, topic, 'sections');
    }
  }

  const syncMessage = async (engine: MemoryCorpusTarget, id: string, topicId: string) => {
    const topic = live(topicId);
    const latest = topic && messages.get(id);
    const doc = latest && messageDoc(latest, placeOf(topic));
    const was = known.get(topicId)?.get(id);
    if (doc && was?.fingerprint !== doc.fingerprint) await put(engine, [doc]);
    if (!doc && was) await drop(engine, topicId, [id]);
  };
  const messageChanged = ({ message }: { message: Message }) => submit((engine) => syncMessage(engine, message.id, message.topicId));
  ctx.on('message.appended', messageChanged);
  const syncFile = async (engine: MemoryCorpusTarget, topicId: string, relPath: string) => {
    const topic = live(topicId);
    if (!topic) return;
    const id = fileId(topicId, relPath);
    let doc: MemoryDoc | undefined;
    for await (const current of fileDocs(topic, placeOf(topic), undefined, relPath)) {
      if (current.id === id) { doc = current; break; }
    }
    const was = known.get(topicId)?.get(id);
    if (doc && was?.fingerprint !== doc.fingerprint) await put(engine, [doc]);
    if (!doc && was) await drop(engine, topicId, [id]);
  };
  ctx.on('resource.changed', (change: ResourceChange) => {
    if (change.kind === 'retention') return;
    const refs = change.kind === 'moved' ? [change.resource, change.nextResource] : [change.resource];
    const files: { topicId: string; path: string }[] = [];
    const dirs: { topicId: string; path: string }[] = [];
    const fullTopics = new Set<string>();
    for (const ref of refs) {
      const parsed = parseResource(ref);
      if (parsed?.kind !== 'topic') continue;
      if (artifact(parsed.path)) files.push({ topicId: parsed.topicId, path: parsed.path });
      else if (parsed.path === 'artifacts' || parsed.path === '') fullTopics.add(parsed.topicId);
      else if (parsed.path.startsWith('artifacts/')) dirs.push({ topicId: parsed.topicId, path: parsed.path });
    }
    if (!files.length && !dirs.length && !fullTopics.size) return;
    submit(async (engine) => {
      for (const { topicId, path } of files) await syncFile(engine, topicId, path);
      for (const { topicId, path } of dirs) {
        if (fullTopics.has(topicId)) continue;
        const topic = live(topicId);
        if (!topic) continue;
        const prefix = `file:${topicId}:${path}/`;
        const hadNested = [...(known.get(topicId)?.keys() ?? [])].some((id) => id.startsWith(prefix));
        if (hadNested || (await missing(lstat(join(topic.dir, ...path.split('/')))))?.isDirectory()) {
          fullTopics.add(topicId);
        }
      }
      for (const topicId of fullTopics) {
        const topic = live(topicId);
        if (topic) await refresh(engine, topic, 'files');
      }
    });
  });

  const refreshPages = async (engine: MemoryCorpusTarget, ids: Iterable<string>, plugin: string) => {
    for (const id of ids) {
      const topic = live(id);
      if (topic) await refresh(engine, topic, 'pages', plugin);
    }
  };
  // Pages come from registered sources. Once the first reconcile has begun, a source that comes or goes
  // refreshes only its own plugin's pages; before that, the reconcile reads every source there is.
  const sources = new Set<{ plugin: string; source: MemorySource; off?: Disposer }>();
  let reconciling = false;
  const changedSources = new Set<string>();
  const sourcesChanged = (plugin: string) => {
    if (!reconciling) return;
    if (!changedSources.size) submit(async (engine) => {
      const names = [...changedSources];
      changedSources.clear();
      reportedConflicts.clear();
      for (const name of names) {
        // Where its pages were, and where they can be now: what it scopes, or every topic when it does not say.
        const ids = new Set(Array.from(known.linked.get('plugin:' + name) ?? [], (page) => page.topicId));
        for (const { plugin, source } of sources) {
          if (plugin !== name) continue;
          for (const id of source.topics ? source.topics() : topics.list().map((topic) => topic.id)) ids.add(id);
        }
        await refreshPages(engine, ids, name);
      }
    });
    changedSources.add(plugin);
  };
  function registerSource(plugin: string, source: MemorySource): Disposer {
    const { event } = source;
    const entry = {
      plugin, source,
      ...(event ? { off: ctx.on(event, (payload) => {
        const change = payload as { topicIds: string[] } | { topicId: string };
        const ids = 'topicIds' in change ? change.topicIds : source.topics ? source.topics(change.topicId) : [change.topicId];
        submit((engine) => refreshPages(engine, ids, plugin));
      }) } : {}),
    };
    sources.add(entry);
    sourcesChanged(plugin);
    return async () => {
      if (!sources.delete(entry)) return;
      await entry.off?.();
      sourcesChanged(plugin);
    };
  }
  const sourceChanged = (id: string, topicId: string) => submit(async (engine) => {
    await syncMessage(engine, id, topicId);
    const affected = new Map<string, Set<string>>();
    for (const { plugin, topicId } of known.linked.get(id) ?? []) {
      const ids = affected.get(plugin) ?? new Set<string>();
      affected.set(plugin, ids.add(topicId));
    }
    for (const [plugin, ids] of affected) await refreshPages(engine, ids, plugin);
  });
  ctx.on('message.changed', ({ message }) => sourceChanged(message.id, message.topicId));
  ctx.on('message.deleted', ({ id, topicId }) => sourceChanged(id, topicId));
  ctx.on('topic.updated', ({ topic: changed }) => {
    const id = changed.id;
    const next = lineage(changed);
    const moved = tree.has(id) && tree.get(id) !== next;
    tree.set(id, next);
    submit(async (engine) => {
      const topic = live(id);
      if (!topic) {
        await engine.removeTopic(id);
        known.forgetTopic(id);
        return;
      }
      if (moved || !known.get(id)?.has(`topic:${id}`)) {
        await refresh(engine, topic, 'all');
        if (moved) {
          for (const childId of topics.scopeIds(id, 'subtree')) {
            if (childId === id) continue;
            const child = live(childId);
            if (child) await refresh(engine, child, 'all');
          }
        }
        return;
      }
      const doc = topicDoc(topic);
      if (known.get(id)?.get(doc.id)?.fingerprint !== doc.fingerprint) await put(engine, [doc]);
    });
    later(id);
  });
  let initializing = true;
  ctx.when('notes', (notes) => {
    if (!initializing && ctx.runtime.ready) submit(async (engine) => { await reconcile(engine, false); });
    ctx.on('note.changed', ({ note }) => submit(async (engine) => {
      const current = notes.get(note.id);
      if (!current || (current.topicId && !live(current.topicId))) return;
      const doc = noteDoc(current);
      if (known.get(current.topicId)?.get(current.id)?.fingerprint !== doc.fingerprint) await put(engine, [doc]);
    }));
    ctx.on('note.removed', ({ note }) => submit((engine) => drop(engine, note.topicId, [note.id])));
  });
  initializing = false;
  ctx.on('topic.purged', ({ topicIds }) => {
    for (const id of topicIds) {
      clearTimeout(pages.get(id));
      pages.delete(id);
      tree.delete(id);
    }
    submit(async (engine) => {
      for (const id of topicIds) {
        await engine.removeTopic(id);
        known.forgetTopic(id);
      }
    });
  });
  ctx.use({
    phase: Phase.TURN_ENDED,
    handle({ turn, message }) {
      submit(async (engine) => {
        if (message) await syncMessage(engine, message.id, message.topicId);
        const topic = live(turn.topicId);
        if (topic) await refresh(engine, topic, 'files');
        if (engine.onTurnEnded) {
          try {
            await engine.onTurnEnded({ turn, message });
          } catch (error) {
            ctx.runtime.onError(`memory engine ${engine.id ?? ctx.name} onTurnEnded`, error);
          }
        }
      });
    },
    get: () => ({
      title: '异步同步本轮回复消息与主题产物文件至记忆索引',
      when: '成员完成一轮后（异步排队，不阻塞主队列）',
    }),
  });
  ctx.effect(() => {
    for (const timer of pages.values()) clearTimeout(timer);
    pages.clear();
  });

  function neighbour(message: Message, direction: 'before' | 'after', place: Place): MemoryDoc | undefined {
    for (let edge = message.seq!; ; ) {
      const page = messages.page(message.topicId, { [direction]: edge, limit: BATCH });
      if (direction === 'before') page.reverse();
      for (const item of page) {
        if (item.thread !== message.thread && item.id !== message.thread) continue;
        const doc = messageDoc(item, place);
        if (doc) return doc;
      }
      if (page.length < BATCH) return undefined;
      edge = page.at(-1)!.seq!;
    }
  }

  async function read(id: string, { context = false, history = false }: { context?: boolean; history?: boolean } = {}): Promise<MemoryRead | undefined> {
    if (id.startsWith('note_')) {
      const notes = ctx.when('notes');
      if (!notes) return undefined;
      const note = notes.get(id);
      const readNote = note && notes.read(id, { history });
      if (!note || !readNote) return undefined;
      const doc = noteDoc(note);
      return { ...doc, note, where: readNote.where, ...(readNote.history ? { history: readNote.history } : {}) };
    }
    if (id.startsWith('msg_')) {
      const message = messages.get(id);
      const topic = message && live(message.topicId);
      if (!topic || !message) return undefined;
      const place = placeOf(topic);
      const doc = messageDoc(message, place);
      if (!doc) return undefined;
      return { ...doc, where: whereOf(doc.origin), ...(context ? { context: { before: neighbour(message, 'before', place), after: neighbour(message, 'after', place) } } : {}) };
    }
    const match = /^(topic|page|file):((?:[a-z][a-z0-9]*:[a-z0-9]+\/topic\/)?[^:]+)(?::(.+))?$/.exec(id);
    const topic = match && live(match[2]!);
    if (!topic || !match) return undefined;
    if (match[1] === 'topic') {
      const doc = topicDoc(topic);
      return { ...doc, where: whereOf(doc.origin) };
    }
    const place = placeOf(topic);
    const file = match[3];
    if (match[1] === 'file' && (!file || !artifact(file))) return undefined;
    const owner = match[1] === 'page' ? known.get(topic.id)?.get(id)?.page?.plugin : undefined;
    const docs = match[1] === 'file' ? fileDocs(topic, place, undefined, file!) : pageDocs(topic, place, owner);
    for await (const doc of docs) {
      if (doc.id === id && live(topic.id)) return { ...doc, where: whereOf(doc.origin) };
    }
    return undefined;
  }

  async function exactMessages(query: string, plan: ExactPlan, opts: MemorySearchFilters): Promise<{ entries: ScoredExact[]; partial: boolean }> {
    if (plan.terms.length <= 1) {
      const needle = (plan.terms[0] ?? query).toLowerCase();
      const entries: ScoredExact[] = [];
      let before: Pick<Message, 'createdAt' | 'id'> | undefined = opts.until === undefined ? undefined : { createdAt: opts.until + 1, id: '' };
      let scanned = 0;
      while (scanned < EXACT_WINDOW) {
        const page = await messages.search({ q: query, author: opts.authorId, topicIds: opts.topicIds, before,
          limit: Math.min(opts.limit + 1, EXACT_WINDOW - scanned) });
        for (const hit of page.hits) {
          if (opts.since !== undefined && hit.createdAt < opts.since) return { entries, partial: false };
          const message = messages.get(hit.id);
          const topic = message && live(message.topicId);
          const doc = message && topic && messageDoc(message, placeOf(topic));
          if (!doc || !doc.text.toLowerCase().includes(needle)) continue;
          entries.push({ doc, tier: 3, matched: 1 });
          if (entries.length > opts.limit) return { entries, partial: true };
        }
        if (!page.more) return { entries, partial: false };
        scanned += page.hits.length;
        before = page.hits.at(-1)!;
        await setImmediate();
      }
      return { entries, partial: true };
    }

    const ordered = [...plan.terms].sort((a, b) => b.length - a.length);
    const perTerm = Math.max(opts.limit + 1, Math.floor(EXACT_WINDOW / ordered.length));
    const seen = new Map<string, ScoredExact>();
    let partial = false;
    let totalScanned = 0;
    for (const term of ordered) {
      if (totalScanned >= EXACT_WINDOW) { partial = true; break; }
      let before: Pick<Message, 'createdAt' | 'id'> | undefined = opts.until === undefined ? undefined : { createdAt: opts.until + 1, id: '' };
      let scanned = 0;
      let reachedSince = false;
      let hasMore = false;
      const cap = Math.min(perTerm, EXACT_WINDOW - totalScanned);
      while (scanned < cap) {
        const page = await messages.search({ q: term, author: opts.authorId, topicIds: opts.topicIds, before,
          limit: Math.min(100, cap - scanned) });
        for (const hit of page.hits) {
          if (opts.since !== undefined && hit.createdAt < opts.since) { reachedSince = true; break; }
          if (seen.has(hit.id)) continue;
          const message = messages.get(hit.id);
          const topic = message && live(message.topicId);
          const doc = message && topic && messageDoc(message, placeOf(topic));
          if (!doc) continue;
          const scored = scoreExactDoc(doc, plan);
          if (scored) seen.set(doc.id, scored);
        }
        scanned += page.hits.length;
        totalScanned += page.hits.length;
        if (reachedSince || !page.more) { hasMore = false; break; }
        hasMore = true;
        before = page.hits.at(-1)!;
        await setImmediate();
      }
      if (hasMore) partial = true;
    }
    return { entries: [...seen.values()], partial };
  }

  async function exactSources(
    query: string, opts: MemorySearchFilters, key: ReturnType<typeof documentKey>, plan?: ExactPlan,
  ): Promise<{ entries: ScoredExact[]; count: number; partial: boolean }> {
    const literal = !!query && !key;
    const eligible = (stamp: Stamp) => (!literal || stamp.kind !== 'message')
      && (!opts.kinds || opts.kinds.includes(stamp.kind))
      && (opts.authorId === undefined || stamp.authorId === opts.authorId)
      && (opts.includeRetired || stamp.state === 'active')
      && (opts.since === undefined || stamp.createdAt >= opts.since)
      && (opts.until === undefined || stamp.createdAt <= opts.until);
    type Candidate = { id: string; stamp: Stamp };
    const recent = (a: Candidate, b: Candidate) => b.stamp.createdAt - a.stamp.createdAt || a.id.localeCompare(b.id);
    const window: Candidate[] = [];
    const keep = literal ? EXACT_WINDOW : opts.limit;
    let count = 0, visited = 0;
    function consider(id: string, stamp: Stamp) {
      if (!eligible(stamp)) return;
      count++;
      window.push({ id, stamp });
      if (window.length === 2 * keep) {
        window.sort(recent);
        window.length = keep;
      }
    }
    for (const topicId of opts.topicIds ?? known.keys()) {
      const entries = known.get(topicId);
      if (!entries) continue;
      if (key) {
        const id = 'id' in key ? key.id : topicId ? fileId(topicId, key.path) : undefined;
        if (!id) continue;
        const stamp = entries.get(id);
        if (stamp) consider(id, stamp);
        continue;
      }
      for (const [id, stamp] of entries) {
        if (++visited % 1024 === 0) await setImmediate();
        consider(id, stamp);
      }
    }
    window.sort(recent);
    if (window.length > keep) window.length = keep;
    const activePlan = literal ? (plan ?? exactPlan(query)) : undefined;
    const entries: ScoredExact[] = [];
    let fullMatches = 0;
    for (const [i, { id, stamp }] of window.entries()) {
      if (i % 16 === 0) await setImmediate();
      const note = stamp.kind === 'note' ? ctx.when('notes')?.get(id) : undefined;
      const doc = note ? noteDoc(note) : stamp.page?.addressed ?? await read(id);
      if (!doc) continue;
      if (!activePlan) {
        entries.push({ doc, tier: 3, matched: 1 });
        continue;
      }
      const scored = scoreExactDoc(doc, activePlan);
      if (!scored) continue;
      entries.push(scored);
      if (scored.tier === 3 && ++fullMatches > opts.limit) return { entries, count, partial: true };
    }
    return { entries, count, partial: literal && count > window.length };
  }

  async function searchExact(query: string, opts: MemorySearchFilters): Promise<MemorySearchResult<MemoryDoc>> {
    if (!query) {
      const other = await exactSources(query, opts, undefined);
      return { by: 'exact', total: other.count, hits: other.entries.slice(0, opts.limit).map(({ doc }) => doc) };
    }
    const plan = exactPlan(query);
    if (opts.kinds && !opts.kinds.includes('message')) {
      const other = await exactSources(query, opts, undefined, plan);
      return rankExact(other.entries, opts.limit, other.partial);
    }
    const msgs = await exactMessages(query, plan, opts);
    if (opts.kinds?.length === 1) return rankExact(msgs.entries, opts.limit, msgs.partial);
    const other = await exactSources(query, opts, undefined, plan);
    const rescue = opts.kinds ? undefined : { plan, archived: (topicId: string) => topics.isArchived(topicId) };
    return rankExact([...msgs.entries, ...other.entries], opts.limit, msgs.partial || other.partial, rescue);
  }

  return {
    reconcile, flushPages, noteDoc, read, searchExact, registerSource,
    async close() {
      for (const { off } of sources) await off?.();
      sources.clear();
    },
    direct(query: string, opts: MemorySearchFilters) {
      const pages = known.linked.get('item:' + query);
      if (!pages) {
        const key = documentKey(query);
        return key && exactSources(query, opts, key).then(({ entries, count }) => ({
          by: 'exact', total: count, hits: entries.slice(0, opts.limit).map(({ doc }) => doc),
        }));
      }
      const matches = Array.from(pages, (page) => page.addressed!).filter((page) => (!opts.topicIds || opts.topicIds.includes(page.topicId!))
        && opts.authorId === undefined && (!opts.kinds || opts.kinds.includes('page'))
        && (opts.since === undefined || page.createdAt >= opts.since)
        && (opts.until === undefined || page.createdAt <= opts.until))
        .sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id));
      return { by: 'exact', total: matches.length, hits: matches.slice(0, opts.limit) };
    },
    get pagesPending() { return pages.size > 0; },
    counts(): Record<MemoryKind, number> {
      const counts = { topic: 0, message: 0, note: 0, page: 0, file: 0 };
      for (const entries of known.values()) for (const { kind } of entries.values()) counts[kind]++;
      return counts;
    },
  };
}
