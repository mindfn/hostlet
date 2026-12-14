import { createHash } from 'node:crypto';
import { lstat, readdir, readFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { isDirRef, isTopicRef, parseResource, referenceMark, withExcerpts } from 'hostlet/sdk';
import type {
  Ctx, Disposer, MemoryDoc, MemoryEngine, MemoryKind, MemoryNote, MemorySearchFilters, MemorySearchResult,
  Message, ResourceChange, Topic,
} from 'hostlet/sdk';
import { artifact, documentFile, documentKey, fileId, originOf, resolveSource, summaryId, whereOf } from './origin.ts';
import type { NoteStore } from './notes.ts';

const BATCH = 200;
const EXACT_WINDOW = 512;
const FILE_BYTES = 512 * 1024;
type Place = Pick<MemoryDoc, 'topicId' | 'topicPath' | 'tags'>;
type PageLinks = { topicId: string; plugin: string; keys: string[]; addressed?: MemoryDoc };
type Stamp = Pick<MemoryDoc, 'kind' | 'fingerprint' | 'createdAt' | 'state'> & { authorId?: string; page?: PageLinks; file?: { mtimeMs: number; size: number } };
export type CorpusChange = (engine: MemoryEngine) => Promise<void>;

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

export function createCorpus(ctx: Ctx, notes: NoteStore, submit: (change: CorpusChange) => void) {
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
        yield fingerprint({
          ...place, origin: originOf({ topicId: topic.id, doc: 'summary.md' }), id: summary, kind: 'page', title: '摘要', who: '摘要', text, state: 'active',
          createdAt: topic.createdAt, updatedAt: topic.createdAt, meta: { sectionPlugin: 'topics' },
        });
      }
    }
    for (const { plugin: owner, value: source } of await ctx.runtime.serialBy('memory.sources', {}, plugin)) {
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
            ...(messages ? { rowMessages: messages } : {}),
          },
        });
      }
    }
  }

  async function* fileDocs(topic: Topic, place: Place, keepCached?: (id: string) => void, only?: string): AsyncIterable<MemoryDoc> {
    const root = join(topic.dir, 'artifacts');
    if (!(await missing(lstat(root)))?.isDirectory()) return;
    const names = only ? [only] : (await missing(readdir(root))) ?? [];
    for (const name of names) {
      if (!documentFile(name)) continue;
      const relPath = `artifacts/${name}`;
      const path = join(root, name);
      const stat = await missing(lstat(path));
      if (!stat?.isFile() || stat.size > FILE_BYTES) continue;
      const id = fileId(topic.id, relPath);
      const previous = keepCached && known.get(topic.id)?.get(id)?.file;
      if (previous && previous.mtimeMs === stat.mtimeMs && previous.size === stat.size) {
        keepCached(id);
        continue;
      }
      const text = await missing(readFile(path, 'utf8'));
      if (text === undefined || Buffer.byteLength(text) > FILE_BYTES) continue;
      yield fingerprint({
        ...place, origin: originOf({ topicId: topic.id, doc: relPath }), id, kind: 'file', title: name, who: relPath, text, state: 'active',
        createdAt: stat.mtimeMs, updatedAt: stat.mtimeMs, meta: { mtimeMs: stat.mtimeMs, size: stat.size },
      });
    }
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
    for (const note of notes.forTopic(topic.id)) yield noteDoc(note);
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
    for (const note of notes.forTopic(null)) {
      const doc = noteDoc(note);
      next.remember(doc);
      yield doc;
    }
  }

  async function reconcile(engine: MemoryEngine, force: boolean): Promise<boolean> {
    reportedConflicts.clear();
    await bindSources();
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

  async function put(engine: MemoryEngine, docs: MemoryDoc[]): Promise<void> {
    if (!docs.length) return;
    await engine.upsert(docs);
    for (const doc of docs) known.remember(doc);
  }

  async function drop(engine: MemoryEngine, topicId: string | null, ids: string[]): Promise<void> {
    if (!ids.length) return;
    await engine.remove(ids);
    for (const id of ids) known.forget(topicId, id);
  }

  async function refresh(engine: MemoryEngine, topic: Topic, kind: 'all' | 'sections' | 'pages' | 'files', plugin?: string): Promise<void> {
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
  async function flushPages(engine: MemoryEngine): Promise<void> {
    const ids = [...pages.keys()];
    for (const id of ids) clearTimeout(pages.get(id));
    pages.clear();
    for (const id of ids) {
      const topic = live(id);
      if (topic) await refresh(engine, topic, 'sections');
    }
  }

  const syncMessage = async (engine: MemoryEngine, id: string, topicId: string) => {
    const topic = live(topicId);
    const latest = topic && messages.get(id);
    const doc = latest && messageDoc(latest, placeOf(topic));
    const was = known.get(topicId)?.get(id);
    if (doc && was?.fingerprint !== doc.fingerprint) await put(engine, [doc]);
    if (!doc && was) await drop(engine, topicId, [id]);
  };
  const messageChanged = ({ message }: { message: Message }) => submit((engine) => syncMessage(engine, message.id, message.topicId));
  ctx.on('message.appended', messageChanged);
  const syncFile = async (engine: MemoryEngine, topicId: string, relPath: string) => {
    const topic = live(topicId);
    if (!topic) return;
    const id = fileId(topicId, relPath);
    let doc: MemoryDoc | undefined;
    for await (const current of fileDocs(topic, placeOf(topic), undefined, basename(relPath))) {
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
    const fullTopics = new Set<string>();
    for (const ref of refs) {
      const parsed = parseResource(ref);
      if (parsed?.kind !== 'topic') continue;
      if (artifact(parsed.path)) files.push({ topicId: parsed.topicId, path: parsed.path });
      else if (parsed.path === 'artifacts' || parsed.path === '') fullTopics.add(parsed.topicId);
    }
    if (!files.length && !fullTopics.size) return;
    submit(async (engine) => {
      for (const { topicId, path } of files) await syncFile(engine, topicId, path);
      for (const topicId of fullTopics) {
        const topic = live(topicId);
        if (topic) await refresh(engine, topic, 'files');
      }
    });
  });

  const refreshPages = async (engine: MemoryEngine, ids: Iterable<string>, plugin: string) => {
    for (const id of ids) {
      const topic = live(id);
      if (topic) await refresh(engine, topic, 'pages', plugin);
    }
  };
  const listeners = new Map<string, Disposer[]>();
  const scoped = new Set<string>();
  async function bindSources(name?: string): Promise<Set<string>> {
    const affected = new Set(Array.from(known.linked.get('plugin:' + name) ?? [], (page) => page.topicId));
    if (name) {
      reportedConflicts.clear();
      for (const release of listeners.get(name) ?? []) await release();
      listeners.delete(name);
      scoped.delete(name);
    }
    const bound = new Set(listeners.keys());
    for (const { plugin, value: source } of await ctx.runtime.serialBy('memory.sources', {}, name)) {
      if (source.topics) {
        scoped.add(plugin);
        if (name) for (const id of source.topics()) affected.add(id);
      }
      if (!source.event || bound.has(plugin)) continue;
      const subscriptions = listeners.get(plugin) ?? [];
      subscriptions.push(ctx.on(source.event, (payload) => {
        const change = payload as { topicIds: string[] } | { topicId: string };
        const ids = 'topicIds' in change ? change.topicIds : source.topics ? source.topics(change.topicId) : [change.topicId];
        submit((engine) => refreshPages(engine, ids, plugin));
      }));
      listeners.set(plugin, subscriptions);
    }
    return affected;
  }
  ctx.on('plugin.changed', ({ name, kind }) => {
    if (kind === 'configured') return;
    const contributes = ctx.runtime.hasHook('memory.sources', name);
    if (!contributes && !listeners.has(name) && !scoped.has(name) && !known.linked.has('plugin:' + name)) return;
    submit(async (engine) => {
      const affected = await bindSources(name);
      // A provider with no scope can have gained content anywhere. Read only that provider.
      const ids = !scoped.has(name) && ctx.runtime.hasHook('memory.sources', name) ? topics.list().map((topic) => topic.id) : affected;
      await refreshPages(engine, ids, name);
    });
  });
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
  ctx.on('topic.purged', ({ topicIds }) => {
    for (const id of topicIds) {
      clearTimeout(pages.get(id));
      pages.delete(id);
      tree.delete(id);
      notes.dropTopic(id);
    }
    submit(async (engine) => {
      for (const id of topicIds) {
        await engine.removeTopic(id);
        known.forgetTopic(id);
      }
    });
  });
  ctx.on('turn.ended', ({ turn, message }) => submit(async (engine) => {
    if (message) await syncMessage(engine, message.id, message.topicId);
    const topic = live(turn.topicId);
    if (topic) await refresh(engine, topic, 'files');
    if (engine.onTurnEnded) {
      try {
        await engine.onTurnEnded({ turn, message });
      } catch (error) {
        ctx.runtime.onError(`memory engine ${engine.id} onTurnEnded`, error);
      }
    }
  }));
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

  async function read(id: string, context: boolean) {
    if (id.startsWith('msg_')) {
      const message = messages.get(id);
      const topic = message && live(message.topicId);
      if (!topic || !message) return undefined;
      const place = placeOf(topic);
      const doc = messageDoc(message, place);
      if (!doc) return undefined;
      return { ...doc, where: whereOf(doc.origin), ...(context ? { context: { before: neighbour(message, 'before', place), after: neighbour(message, 'after', place) } } : {}) };
    }
    const match = /^(topic|page|file):([^:]+)(?::(.+))?$/.exec(id);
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
    const docs = match[1] === 'file' ? fileDocs(topic, place, undefined, basename(file!)) : pageDocs(topic, place, owner);
    for await (const doc of docs) {
      if (doc.id === id && live(topic.id)) return { ...doc, where: whereOf(doc.origin) };
    }
    return undefined;
  }

  // Message search already indexes literal substrings and pages newest first. A rare literal
  // can therefore reach an old message even when its individual words match thousands.
  async function exactMessages(query: string, opts: MemorySearchFilters): Promise<MemorySearchResult<MemoryDoc>> {
    const needle = query.toLowerCase();
    const hits: MemoryDoc[] = [];
    let before: Pick<Message, 'createdAt' | 'id'> | undefined = opts.until === undefined ? undefined : { createdAt: opts.until + 1, id: '' };
    let scanned = 0;
    while (scanned < EXACT_WINDOW) {
      const page = await messages.search({ q: query, author: opts.authorId, topicIds: opts.topicIds, before,
        limit: Math.min(opts.limit + 1, EXACT_WINDOW - scanned) });
      for (const hit of page.hits) {
        if (opts.since !== undefined && hit.createdAt < opts.since) return { by: 'exact', total: hits.length, hits };
        const message = messages.get(hit.id);
        const topic = message && live(message.topicId);
        const doc = message && topic && messageDoc(message, placeOf(topic));
        if (!doc || !doc.text.toLowerCase().includes(needle)) continue;
        if (hits.length === opts.limit) return { by: 'exact', total: hits.length + 1, partial: true, hits };
        hits.push(doc);
      }
      if (!page.more) return { by: 'exact', total: hits.length, hits };
      scanned += page.hits.length;
      before = page.hits.at(-1)!;
      await setImmediate();
    }
    return { by: 'exact', total: hits.length, partial: true, hits };
  }

  // Keep only a bounded recent window of eligible sources. Direct identifiers skip the window.
  async function exactSources(query: string, opts: MemorySearchFilters, key: ReturnType<typeof documentKey>): Promise<MemorySearchResult<MemoryDoc>> {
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
    const needle = query.toLowerCase();
    const hits: MemoryDoc[] = [];
    for (const [i, { id, stamp }] of window.entries()) {
      if (i % 16 === 0) await setImmediate();
      const note = stamp.kind === 'note' ? notes.get(id) : undefined;
      const doc = note ? noteDoc(note) : stamp.page?.addressed ?? await read(id, false);
      if (!doc || (literal && ![doc.title, doc.text].some((value) => value.toLowerCase().includes(needle)))) continue;
      if (hits.length === opts.limit) return { by: 'exact', total: hits.length + 1, partial: true, hits };
      hits.push(doc);
    }
    if (!literal) return { by: 'exact', total: count, hits };
    return { by: 'exact', total: hits.length, ...(count > window.length && { partial: true }), hits };
  }

  async function searchExact(query: string, opts: MemorySearchFilters): Promise<MemorySearchResult<MemoryDoc>> {
    if (!query || (opts.kinds && !opts.kinds.includes('message'))) return exactSources(query, opts, undefined);
    const messages = await exactMessages(query, opts);
    if (opts.kinds?.length === 1) return messages;
    const other = await exactSources(query, opts, undefined);
    const hits = [...messages.hits, ...other.hits].sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id));
    return { by: 'exact', total: messages.total + other.total, hits: hits.slice(0, opts.limit),
      ...(messages.partial || other.partial ? { partial: true } : {}) };
  }

  return {
    reconcile, flushPages, noteDoc, searchExact,
    async close() {
      for (const subscriptions of listeners.values()) for (const release of subscriptions) await release();
      listeners.clear();
    },
    direct(query: string, opts: MemorySearchFilters) {
      const pages = known.linked.get('item:' + query);
      if (!pages) {
        const key = documentKey(query);
        return key && exactSources(query, opts, key);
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
    noteChanged(note: MemoryNote) {
      submit(async (engine) => {
        const current = notes.get(note.id);
        if (!current || (current.topicId && !live(current.topicId))) return;
        const doc = noteDoc(current);
        if (known.get(note.topicId)?.get(note.id)?.fingerprint !== doc.fingerprint) await put(engine, [doc]);
      });
    },
    noteRemoved(note: MemoryNote) {
      submit((engine) => drop(engine, note.topicId, [note.id]));
    },
    read,
  };
}
