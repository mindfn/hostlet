import { AsyncLocalStorage } from 'node:async_hooks';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { renamePathSync } from '#platform';
import { HttpError } from '../core/entry.ts';
import { object } from '../core/ops.ts';
import type { Schema } from '../core/ops.ts';
import { errorText } from '../core/util.ts';
import type { Ctx } from '../runtime/runtime.ts';
import type {
  MemoryEngine, MemoryHit, MemoryKind, MemoryNote, MemoryScope, MemorySearchFilters, MemorySearchMode,
  MemorySearchOpts, MemorySearchResult, MemoryService, MemoryStatus, NotesService, RankedDoc, ToolCaller as Caller,
} from './contracts.ts';
import { Phase } from './hooks.ts';
import { mountMemoryAnchors } from './memory-anchors.ts';
import { createMemoryCorpus } from './memory-corpus.ts';
import type { MemoryCorpus, MemoryCorpusChange } from './memory-corpus.ts';
import { whereOf } from './memory-origin.ts';

const MEMORY_KINDS = ['topic', 'message', 'note', 'page', 'file'] as const satisfies readonly MemoryKind[];
const LIMIT = 6;
const RANKED_SEARCHES = 2;
const MAX_SEARCHES = 8;
const FLUSH_SLICE_MS = 20;
const string = { type: 'string' } as const;
const boolean = { type: 'boolean' } as const;
const scope = { type: 'string', enum: ['all', 'topic', 'subtree'] } as const satisfies Schema;
type SyncTimes = Pick<MemoryStatus['sync'], 'syncedAt' | 'rebuiltAt'>;

const searchFields = {
  mode: { type: 'string', description: '检索模式，省略时用当前引擎的默认模式。可用模式见 memory.status。' },
  author: { type: 'string', description: '消息或笔记作者的 @句柄或成员编号。' },
  topicId: { type: 'string', description: '仅查此主题；配合 scope=subtree 包含它的子主题。' },
  scope, since: string, until: string, includeRetired: boolean, limit: { type: 'integer' },
} satisfies Record<string, Schema>;

export const MEMORY_SESSION_HINT = {
  zh: '不确定事实或要改删现有机制、约定时，先用 memory_search 搜名称或意图，回读原文并核对是否仍有效。刚定下或改了、以后还用得上的事，用 memory_note 记一句并连回原话；RFC 定稿或机主拍板时由交付方记。',
  en: 'Before changing or removing a mechanism or agreement, or when uncertain, use memory_search by name or intent and verify the current original. Record reusable decisions and changes in one sentence with memory_note and link the source; the deliverer does this when an RFC is finalized or the owner decides.',
} as const;

export interface MemoryPluginOptions {
  /** Directory where this memory plugin stores its index and sync.json. */
  dir: string;
  /** Engine instance or factory receiving the shared corpus reader. */
  engine: MemoryEngine | ((corpus: MemoryCorpus) => MemoryEngine);
  /** Optional bundled skills directory, registered with the `skills` service. */
  skillsDir?: string;
  /** Active MCP reads by member ID. Nonblank searches report the returned IDs, get reports the main record. */
  onRead?(action: 'search' | 'get', ids: string[], actor: string): void;
}

export interface MemoryPluginHandle {
  readonly corpus: MemoryCorpus;
  readonly service: MemoryService;
  /** Run an exclusive plugin operation serialized with index sync and flushes once ready. */
  withReady<T>(run: () => Promise<T> | T): Promise<T>;
  /** Notify console clients that memory state or indexed data changed. */
  changed(indexed?: boolean): void;
}

function dateBound(value: string | undefined, end: boolean): number | undefined {
  if (value === undefined) return undefined;
  const millis = Date.parse(value);
  if (!Number.isFinite(millis)) throw new HttpError(400, '时间请填 ISO 日期或时间');
  return end && /^\d{4}-\d{2}-\d{2}$/.test(value) ? millis + 86_400_000 - 1 : millis;
}

function lineAt(text: string, offset: number): number {
  return text.slice(0, offset).split('\n').length;
}

function hitOf(doc: RankedDoc, query: string): MemoryHit {
  const text = doc.match?.text ?? doc.text;
  let start = 0;
  if (text.length > 300) {
    const lower = text.toLowerCase();
    const at = [query, ...query.split(/\s+/)].map((term) => lower.indexOf(term.toLowerCase())).find((index) => index >= 0);
    start = Math.max(0, (at ?? 0) - 65);
    if (/[\uDC00-\uDFFF]/.test(text.charAt(start))) start--;
  }
  const from = start > 0 ? '…' : '';
  const length = 300 - from.length;
  const more = start + length < text.length;
  const excerpt = text.slice(start, start + length - Number(more)).replace(/[\uD800-\uDBFF]$/, '');
  const range = doc.origin.range ?? (doc.kind === 'file' && !doc.meta?.source ? {
    line: doc.match?.line ?? lineAt(text, start),
    endLine: doc.match?.endLine ?? lineAt(text, start + Math.max(0, excerpt.length - 1)),
    heading: doc.match?.heading,
  } : undefined);
  return {
    id: doc.id, kind: doc.kind, state: doc.state, topicId: doc.topicId, path: doc.topicPath.join(' › '),
    who: doc.who, ...(doc.meta?.authorId === undefined ? {} : { authorId: doc.meta.authorId }), title: doc.title, text: from + excerpt + (more ? '…' : ''), createdAt: doc.createdAt,
    where: whereOf(doc.origin, range, query), score: doc.score,
  };
}

function brief(text: string, max = 96): string {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length <= max ? line : line.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, '') + '…';
}

// A source identifies the note's provenance. It never invalidates the message itself.
function noteChange(notes: NotesService, archived: (topicId: string) => boolean, note: MemoryNote, fromMessage: boolean, topicIds?: string[]): string {
  // Both memory pages use a single-line heading. Keep the conclusion ahead of long IDs.
  const reason = note.reason ? ` · 原因「${brief(note.reason, 48)}」` : '';
  const describe = (change: string, link = '') => `笔记 v${note.version} ${change}${reason} · ${note.id}${link}`;
  if (!note.replacedBy && note.state === 'active') {
    // Updating tags, title or metadata also increments the version.
    if (note.version === 1 || !notes.read(note.id, { history: true })?.history?.some(v => v.text !== note.text)) return '';
    return describe('正文已修订' + (fromMessage ? ` · 当前「${brief(note.text)}」` : ''));
  }

  const status = note.state === 'retired' ? '已退役' : '标有替代记录';
  if (!note.replacedBy) return describe(status + ' · 未指定替代笔记');
  const seen = new Set([note.id]);
  let target = note.replacedBy;
  for (;;) {
    if (seen.has(target)) return describe(status + ' · 替代关系循环');
    seen.add(target);
    const next = notes.read(target);
    if (!next) return describe(`${status} · 未找到替代笔记 ${brief(target, 48)}`);
    if (next.topicId && topicIds && !topicIds.includes(next.topicId)) return describe(`${status} · 替代笔记在检索范围外`, ` → ${next.id}`);
    if (!next.replacedBy) {
      const id = `${next.id} v${next.version}`;
      if (next.state === 'retired') return describe(status + ' · 替代笔记也已退役', ` → ${id}`);
      if (next.topicId && archived(next.topicId)) return describe(status + ' · 替代笔记所在主题已归档', ` → ${id}`);
      return describe(`${status} · 当前「${brief(next.text)}」`, ` 由 ${id} 替代`);
    }
    target = next.replacedBy;
  }
}

// Only explain the selected hits. Keep their original excerpts, links and ranking intact.
function explainNotes(hits: MemoryHit[], notes: NotesService, archived: (topicId: string) => boolean, topicIds?: string[]): void {
  for (const hit of hits) {
    if (hit.kind === 'note') {
      const note = notes.get(hit.id);
      const change = note && noteChange(notes, archived, note, false, topicIds);
      if (change) hit.title = [change, hit.title].filter(Boolean).join(' · ');
    } else if (hit.kind === 'message' && hit.topicId) {
      const changes: string[] = [];
      for (const note of [...notes.forTopic(hit.topicId), ...notes.forTopic(null)]) {
        if (note.source?.messageId !== hit.id || note.source.topicId !== hit.topicId) continue;
        const change = noteChange(notes, archived, note, true, topicIds);
        if (!change) continue;
        if (changes.length === 2) {
          changes.push('另有笔记变更');
          break;
        }
        changes.push(change);
      }
      if (changes.length) hit.title = '引用此消息的' + changes.join(' · ');
    }
  }
}

function connectionError(error: unknown): boolean {
  for (let depth = 0; depth < 5 && error instanceof Error; depth++, error = error.cause) {
    const code = (error as NodeJS.ErrnoException).code ?? '';
    if (/^(?:ECONNRESET|ECONNREFUSED|EPIPE|ETIMEDOUT|ERR_SOCKET_CLOSED|UND_ERR_(?:SOCKET|CONNECT_TIMEOUT))$/.test(code)
      || /\b(?:socket (?:closed|hang up)|other side closed|connection reset)\b/i.test(error.message)) return true;
  }
  return false;
}

const exactReasons = {
  broad: '候选过多', busy: '并发检索较多，可稍后重试', connection: '引擎连接中断', author: '按原文作者过滤',
} as const;

function searchText(result: MemorySearchResult, told: (who: string, authorId?: string) => string): string {
  return [
    `检索方式：${result.by}${result.degraded ? `（${exactReasons[result.degraded]}）` : ''}`,
    ...result.hits.map((hit) => {
      const day = new Date(hit.createdAt).toISOString().slice(0, 10);
      const label = hit.where.label.replace(/\[/g, '［').replace(/\]/g, '］');
      const stateTag = hit.state !== 'active' ? `state=${hit.state}` : '';
      const title = hit.kind === 'note' || hit.kind === 'message' ? hit.title : '';
      const excerpt = title ? `【${hit.kind === 'message' ? '原消息' : '笔记摘录'}】${hit.text}\n${brief(title, 512)}` : hit.text;
      return `[${[hit.id, hit.kind, stateTag, day, told(hit.who, hit.authorId), hit.path].filter(Boolean).join(' · ')}] [${label}](${hit.where.url})\n${excerpt}`;
    }),
    ...(!result.hits.length ? [result.partial ? '（已查范围内没有找到）' : '（没有找到）'] : []),
    `${result.partial ? '至少' : '共'} ${result.total} 条，显示 ${result.hits.length} 条（可用 memory_get 读全文或当前版本，或按 author/topicId/kinds/since 收窄）`,
  ].join('\n\n');
}

function blocksFallback(mode: MemorySearchMode | undefined, query: string): boolean {
  if (!mode?.noExactFallback) return false;
  return mode.noExactFallback === true || mode.noExactFallback.includes(query);
}

/**
 * Mount a standalone `memory` capability-group plugin on top of the shared SDK corpus:
 * registers `ctx.implement('memory', ...)`, `memory_search` / `memory_get` tools,
 * `memory.*` host operations, the concise `session.init` hint, an optional skills directory,
 * and serialized fingerprint reconciliation + incremental sync.
 */
export function mountMemoryPlugin(ctx: Ctx, opts: MemoryPluginOptions): MemoryPluginHandle {
  const entry = ctx.get('entry');
  const topics = ctx.get('topics');
  const members = ctx.get('members');
  const push = ctx.get('push');
  mkdirSync(opts.dir, { recursive: true });
  const syncPath = join(opts.dir, 'sync.json');

  let opened = false;
  let closed = false;
  let sync: MemoryStatus['sync'] = { state: 'syncing' };
  let tail = Promise.resolve();
  let scheduled = false;
  const pending: MemoryCorpusChange[] = [];

  function serial<T>(work: () => Promise<T> | T): Promise<T> {
    const result = tail.then(work);
    tail = result.then(() => undefined, () => undefined);
    return result;
  }

  const operation = new AsyncLocalStorage<{ running: boolean }>();
  function withEngine<T>(work: () => Promise<T>): Promise<T> {
    return operation.getStore()?.running ? work() : serial(work);
  }

  const corpus = createMemoryCorpus(ctx, submit);
  // Only the active memory implementation is started, so the registry moves with it when the owner switches.
  ctx.provide('memory.sources', { register: (source) => corpus.registerSource('', source) }, ({ name }) => ({
    register: (source) => corpus.registerSource(name, source),
  }));
  const engine = typeof opts.engine === 'function' ? opts.engine(corpus) : opts.engine;
  const readStatus = (): MemoryStatus => ({
    plugin: ctx.name,
    engineId: engine.id,
    title: engine.title,
    about: engine.about,
    modes: opened ? engine.modes() : [],
    engine: opened ? engine.status() : undefined,
    counts: corpus.counts(),
    sync,
  });
  const STATUS_PUSH_MS = 2000;
  const pushed = push.collection('memory', { list: () => [readStatus()], key: () => 'status' });
  /* Indexing moves the status (counts, syncedAt) with every batch of new messages: it goes out at most once per
     STATUS_PUSH_MS, with the latest values. A change of sync state (syncing, ready, error) goes out at once. */
  let pushTimer: ReturnType<typeof setTimeout> | undefined, lastPush = 0, lastState = sync.state;
  const sendStatus = () => {
    pushTimer = undefined;
    if (closed) return;
    lastPush = Date.now();
    lastState = sync.state;
    pushed.sync();
  };
  const changed = (_indexed = false) => {
    if (closed) return;
    if (sync.state !== lastState || Date.now() - lastPush >= STATUS_PUSH_MS) {
      if (pushTimer) clearTimeout(pushTimer);
      sendStatus();
    } else pushTimer ??= setTimeout(sendStatus, STATUS_PUSH_MS - (Date.now() - lastPush));
  };
  ctx.effect(() => { if (pushTimer) clearTimeout(pushTimer); });

  const notifyUnready = () => { if (!opened || sync.state !== 'ready') changed(); };
  ctx.on('note.changed', notifyUnready);
  ctx.on('note.removed', notifyUnready);

  ctx.effect(() => serial(async () => {
    closed = true;
    await corpus.close();
    if (opened) {
      opened = false;
      await engine.close?.();
    }
  }));

  function failed(error: unknown): void {
    sync = { ...sync, state: 'error', error: errorText(error) };
    changed();
  }

  function markSynced(rebuilt = false): void {
    const syncedAt = Date.now();
    const times: SyncTimes = { syncedAt, rebuiltAt: rebuilt ? syncedAt : sync.rebuiltAt };
    writeFileSync(syncPath + '.tmp', JSON.stringify(times) + '\n');
    renamePathSync(syncPath + '.tmp', syncPath);
    sync = { state: 'ready', ...times };
    changed(true);
  }

  async function flush(): Promise<void> {
    if (!pending.length || closed) return;
    try {
      let slice = performance.now();
      while (pending.length && !closed) {
        await pending.shift()!(engine);
        if (pending.length && performance.now() - slice >= FLUSH_SLICE_MS) {
          await setImmediate();
          slice = performance.now();
        }
      }
      if (!closed && sync.state === 'ready') markSynced();
    } catch (error) {
      failed(error);
      throw error;
    }
  }

  function submit(change: MemoryCorpusChange): void {
    if (closed) return;
    pending.push(change);
    if (scheduled) return;
    scheduled = true;
    void serial(async () => {
      scheduled = false;
      if (closed || !opened || sync.state !== 'ready' || !pending.length) return;
      try {
        await flush();
      } catch (error) {
        ctx.runtime.onError('memory corpus update', error);
      }
    });
  }

  async function synchronize(force = false): Promise<void> {
    if (closed) return;
    sync = opened ? { state: 'syncing', syncedAt: sync.syncedAt, rebuiltAt: sync.rebuiltAt } : { state: 'syncing' };
    changed();
    try {
      if (!opened) {
        mkdirSync(opts.dir, { recursive: true });
        if (existsSync(syncPath)) Object.assign(sync, JSON.parse(readFileSync(syncPath, 'utf8')) as SyncTimes);
        try {
          await engine.open({ dir: opts.dir, changed });
        } catch (error) {
          try { await engine.close?.(); }
          catch (closeError) { ctx.runtime.onError('memory engine cleanup after open', closeError); }
          throw error;
        }
        if (closed) {
          await engine.close?.();
          return;
        }
        opened = true;
      }
      const rebuilt = await corpus.reconcile(engine, force);
      do {
        if (closed) return;
        await flush();
        if (closed) return;
        await corpus.flushPages(engine);
      } while (!closed && (pending.length || corpus.pagesPending));
      if (!closed) markSynced(rebuilt);
    } catch (error) {
      if (!closed) failed(error);
      throw error;
    }
  }

  function inBackground(work: () => Promise<unknown>): void {
    void serial(work).catch((error) => {
      if (!closed) {
        failed(error);
        ctx.runtime.onError(`memory plugin ${ctx.name} sync`, error);
      }
    });
  }

  function scopeIds(which: MemoryScope = 'all', topicId?: string): string[] | undefined {
    if (which === 'all') return undefined;
    if (!topicId) throw new HttpError(400, '请指定搜索或浏览的主题');
    return topics.scopeIds(topicId, which);
  }

  let searches = 0;
  async function searchIndex(
    query: string,
    filters: MemorySearchFilters,
    modeSpec: MemorySearchMode | undefined,
    busy: boolean,
  ): Promise<MemorySearchResult<RankedDoc>> {
    const row = await corpus.direct(query, filters);
    if (row) return row;
    if (!query) return corpus.searchExact(query, filters);
    const strict = blocksFallback(modeSpec, query);
    const fallback = async (reason: NonNullable<MemorySearchResult['degraded']>) => {
      if (strict) {
        if (reason === 'busy') throw new HttpError(429, '记忆检索繁忙，当前模式查询无法降级，请稍后重试');
        if (reason === 'connection') throw new HttpError(503, '记忆引擎连接中断，当前模式查询无法降级，请稍后重试');
        throw new HttpError(400, '当前模式查询无法按原文作者过滤降级，请省略关键词或切换模式');
      }
      return { ...await corpus.searchExact(query, filters), degraded: reason };
    };
    if (busy) return fallback('busy');
    if (filters.authorId !== undefined && !engine.supportsAuthor) return fallback('author');
    try {
      return await engine.search(query, filters);
    } catch (error) {
      if (!connectionError(error)) throw error;
      return fallback('connection');
    }
  }

  const service: MemoryService = {
    async search(query, searchOpts = {}) {
      const q = query.trim();
      const limit = Math.min(20, Math.max(1, searchOpts.limit ?? LIMIT));
      if (searches >= MAX_SEARCHES) throw new HttpError(429, '记忆检索繁忙，请稍后重试');
      const busy = ++searches > RANKED_SEARCHES;
      return withEngine(async () => {
        if (sync.state === 'error') {
          throw new HttpError(503, `记忆索引同步失败：${sync.error ?? '未知错误'}，请重建索引后再试`);
        }
        if (!opened || sync.state !== 'ready') {
          throw new HttpError(503, '记忆索引尚未就绪，请稍后重试');
        }
        await flush();
        const modes = engine.modes();
        if (searchOpts.mode !== undefined && !modes.some(({ id }) => id === searchOpts.mode)) {
          throw new HttpError(400, `当前引擎不支持检索模式「${searchOpts.mode}」。可用模式：${modes.map(({ id }) => id).join('、') || '无'}`);
        }
        const modeSpec = searchOpts.mode !== undefined ? modes.find(({ id }) => id === searchOpts.mode) : modes[0];
        const mode = modeSpec?.id;
        if (!q && searchOpts.author === undefined && searchOpts.topicId === undefined) return { by: mode ?? engine.id, total: 0, hits: [] };
        const author = searchOpts.author?.trim();
        if (author === '') throw new HttpError(400, '请填写作者的 @句柄或成员编号');
        const effectiveScope = searchOpts.topicId !== undefined && searchOpts.scope !== 'subtree' ? 'topic' : searchOpts.scope;
        const filters = {
          mode, authorId: author && (members.resolve(author)?.id ?? author),
          topicIds: scopeIds(effectiveScope, searchOpts.topicId), kinds: searchOpts.kinds,
          since: dateBound(searchOpts.since, false), until: dateBound(searchOpts.until, true),
          includeRetired: searchOpts.includeRetired, limit,
        };
        const result = await searchIndex(q, filters, modeSpec, busy);
        const hits = result.hits.slice(0, limit).map((doc) => hitOf(doc, q));
        const notes = ctx.when('notes');
        if (notes) explainNotes(hits, notes, (id) => topics.isArchived(id), filters.topicIds);
        return { ...result, hits };
      }).finally(() => { searches--; });
    },
    get(id, readOpts = {}) {
      return corpus.read(id, readOpts);
    },
    rebuild: () => withEngine(async () => { await synchronize(true); }),
    async status() {
      return pushed.list()[0]!;
    },
  };

  ctx.implement('memory', service);

  ctx.use({
    phase: Phase.SESSION_INIT,
    order: 10,
    handle(sessionCtx) {
      if (!ctx.when('tools')?.available(sessionCtx.topicId, 'hostlet', 'memory_search', 'memory_get', 'memory_note')) return;
      sessionCtx.systemPrompt.append(MEMORY_SESSION_HINT[sessionCtx.lang]);
    },
    get: () => ({
      title: '两句常驻规则：先查记忆核对，后记可复用决定',
      when: '每段会话开头',
      content: MEMORY_SESSION_HINT[ctx.runtime.has('i18n') ? ctx.get('i18n').lang() : 'zh'],
    }),
  });
  mountMemoryAnchors(ctx, async (name, topicId, deadline) => {
    if (closed || !opened || sync.state !== 'ready' || searches >= RANKED_SEARCHES || performance.now() >= deadline) return [];
    searches++;
    try {
      return await withEngine(async () => {
        if (closed || sync.state !== 'ready' || performance.now() >= deadline) return [];
        await flush();
        if (performance.now() >= deadline) return [];
        const mode = engine.modes().find((mode) => mode.id === 'lexical')?.id;
        if (!mode) return [];
        const local = await engine.search(name, { mode, topicIds: [topicId], kinds: ['file', 'note', 'page'], limit: 8 });
        if (performance.now() >= deadline) return local.hits;
        const global = await engine.search(name, { mode, kinds: ['note', 'file', 'page'], limit: 12 });
        return [...local.hits, ...global.hits];
      });
    } finally {
      searches--;
    }
  });

  if (opts.skillsDir) {
    const dir = opts.skillsDir;
    ctx.when('skills', (skills) => skills.registerDir(dir));
  }

  function registerTool<T>(name: string, description: string, input: Schema, run: (args: T, caller: Caller) => unknown) {
    ctx.when('tools', (tools) => tools.register('hostlet', { name, description, input, plugin: ctx.name, run }));
  }
  async function reportRead(action: 'search' | 'get', ids: string[], caller: Caller) {
    if (!ids.length) return;
    try { await opts.onRead?.(action, ids, caller.member.id); }
    catch (error) { ctx.runtime.onError(`memory ${action} onRead`, error); }
  }
  /** An author as agents are told of them: what is found may be the words of somebody outside. */
  const told = (who: string, authorId?: string) => authorId === undefined ? who : members.toldName(authorId) ?? who;
  registerTool(
    'memory_search',
    '查找消息、资料和笔记。不确定某件事是否发生过时按意图先搜一次，并核对返回结果的 state 与时效。可只传 author 或 topicId 浏览最近记录；scope=topic/subtree 未指定 topicId 时从当前主题起查；用 memory_get 读全文或当前版本。',
    object({ query: string, ...searchFields, kinds: { type: 'array', items: { type: 'string', enum: [...MEMORY_KINDS] } } }),
    async ({ query = '', ...searchOpts }: MemorySearchOpts & { query?: string }, caller) => {
      const topicId = searchOpts.topicId ?? (searchOpts.scope === 'topic' || searchOpts.scope === 'subtree' ? caller.topicId : undefined);
      const result = await service.search(query, { ...searchOpts, topicId });
      const text = searchText(result, told);
      if (query.trim()) void reportRead('search', result.hits.map(hit => hit.id), caller);
      return text;
    },
  );
  registerTool(
    'memory_get',
    '按记忆编号读当前原文和出处。context 可附同楼相邻消息；history 可读笔记的版本记录。',
    object({ id: string, context: boolean, history: boolean }, ['id']),
    async ({ id, ...readOpts }: { id: string; context?: boolean; history?: boolean }, caller) => {
      const result = await service.get(id, readOpts);
      if (!result) throw new HttpError(404, '没有这条记忆');
      const { fingerprint: _fingerprint, note, history, ...doc } = result;
      void reportRead('get', [result.id], caller);
      if (note) return { ...note, who: told(note.who, note.authorId), where: doc.where, history };
      const known = <D extends { who: string; meta?: { authorId?: string } }>(one: D): D => ({ ...one, who: told(one.who, one.meta?.authorId) });
      const { context, ...found } = doc;
      return { ...known(found), ...(context ? { context: { before: context.before && known(context.before), after: context.after && known(context.after) } } : {}) };
    },
  );

  ctx.effect(entry.group('memory', '跨主题记忆检索与索引'));
  ctx.effect(entry.op({ name: 'memory.status', about: '查看记忆语料、同步和当前记忆插件的状态。', http: ['GET', '/api/memory'], agent: true, run: service.status }));
  ctx.effect(entry.op({
    name: 'memory.rebuild', about: '从原文重建当前记忆索引。', http: ['POST', '/api/memory/rebuild'],
    run: () => service.rebuild(),
  }));
  ctx.effect(entry.op({
    name: 'memory.search', about: '跨主题查找消息、笔记和主题资料。',
    input: object({ q: string, ...searchFields, kinds: { type: 'string', description: '逗号分隔的文档类型' } }),
    http: ['GET', '/api/memory/search'],
    run({ q = '', kinds, ...searchOpts }: Omit<MemorySearchOpts, 'kinds'> & { q?: string; kinds?: string }) {
      const values = kinds?.split(',').map((kind) => kind.trim());
      if (values?.some((kind) => !MEMORY_KINDS.includes(kind as MemoryKind))) throw new HttpError(400, 'kinds 包含未知的文档类型');
      return service.search(q, { ...searchOpts, kinds: values as MemoryKind[] | undefined });
    },
  }));

  const startIndex = () => inBackground(() => synchronize(false));
  ctx.onReady(startIndex);

  return {
    corpus,
    service,
    changed,
    withReady<T>(run: () => Promise<T> | T): Promise<T> {
      return withEngine(async () => {
        if (closed || !opened || sync.state !== 'ready') throw new HttpError(409, '记忆索引尚未就绪');
        await flush();
        const frame = { running: true };
        try { return await operation.run(frame, run); }
        finally { frame.running = false; }
      });
    },
  };
}
