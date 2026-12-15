import { AsyncLocalStorage } from 'node:async_hooks';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { errorText, HttpError, object, resolveSource, whereOf } from 'hostlet/sdk';
import type {
  ExternalPluginContext, Home, MemoryEngine, MemoryHit, MemoryKind, MemoryScope,
  MemorySearchFilters, MemorySearchMode, MemorySearchOpts, MemorySearchResult, MemoryService, MemoryStatus,
  Plugin, RankedDoc, Schema, ToolCaller as Caller,
} from 'hostlet/sdk';
import { createCorpus } from './corpus.ts';
import { engineCapabilities } from './capabilities.ts';
import type { CorpusChange } from './corpus.ts';
import { registerFtsTree } from './engines/fts-tree.ts';

const MEMORY_KINDS = ['topic', 'message', 'note', 'page', 'file'] as const satisfies readonly MemoryKind[];
const LIMIT = 6;
const RANKED_SEARCHES = 2;
const MAX_SEARCHES = 8;
const FLUSH_SLICE_MS = 20;
const DEFAULT_ENGINE = 'fts-tree';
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
    id: doc.id, kind: doc.kind, topicId: doc.topicId, path: doc.topicPath.join(' › '), who: doc.who, title: doc.title,
    text: from + excerpt + (more ? '…' : ''), createdAt: doc.createdAt, where: whereOf(doc.origin, range, query), score: doc.score,
  };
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

function searchText(result: MemorySearchResult): string {
  return [
    `检索方式：${result.by}${result.degraded ? `（${exactReasons[result.degraded]}）` : ''}`,
    ...result.hits.map((hit) => {
      const day = new Date(hit.createdAt).toISOString().slice(0, 10);
      const label = hit.where.label.replace(/\[/g, '［').replace(/\]/g, '］');
      return `[${[hit.id, hit.kind, day, hit.who, hit.path].filter(Boolean).join(' · ')}] [${label}](${hit.where.url})\n${hit.text}`;
    }),
    ...(!result.hits.length ? [result.partial ? '（已查范围内没有找到）' : '（没有找到）'] : []),
    `${result.partial ? '至少' : '共'} ${result.total} 条，显示 ${result.hits.length} 条（可用 memory_get 读全文，或按 author/topicId/kinds/since 收窄）`,
  ].join('\n\n');
}

export function memoryPlugin(home: Home, ext: ExternalPluginContext): Plugin {
  return {
    name: 'memory',
    title: '记忆',
    about: '跨主题查找消息、主题资料和笔记。索引可以切换引擎或从原文重建。',
    group: '给成员的工具',
    icon: 'memory',
    start(ctx) {
      const entry = ctx.get('entry');
      const topics = ctx.get('topics');
      const members = ctx.get('members');
      const dir = home.path('plugins', 'memory');
      mkdirSync(dir, { recursive: true });
      const selectedId = () => String(ext.config.get('engine') || DEFAULT_ENGINE);
      const changed = (indexed = false) => ctx.get('push').send('memory.changed', indexed ? { indexed } : {});

      let active: MemoryEngine | undefined;
      let sync: MemoryStatus['sync'] = { state: 'syncing' };
      let tail = Promise.resolve();
      let scheduled = false;
      const pending: CorpusChange[] = [];
      const enginePath = (engine: MemoryEngine) => join(dir, 'engines', engine.id);
      const syncPath = (engine: MemoryEngine) => join(enginePath(engine), 'sync.json');
      // Searches, switches, and flushes use the same engine until their operation finishes.
      function serial<T>(work: () => Promise<T> | T): Promise<T> {
        const result = tail.then(work);
        tail = result.then(() => undefined, () => undefined);
        return result;
      }
      // An engine operation may itself use the public memory service. Keep that work inside
      // the current switch barrier. Detached callbacks must queue again once the operation ends.
      const operation = new AsyncLocalStorage<{ running: boolean }>();
      function withEngine<T>(work: () => Promise<T>): Promise<T> {
        return operation.getStore()?.running ? work() : serial(work);
      }
      const corpus = createCorpus(ctx, submit);
      const writableNotes = () => {
        const notes = ctx.when('notes');
        if (!notes) throw new HttpError(409, '请先启用笔记插件');
        return notes;
      };
      const notifyUnready = () => { if (!active || sync.state !== 'ready') changed(); };
      ctx.on('note.changed', notifyUnready);
      ctx.on('note.removed', notifyUnready);
      let candidates: Promise<Map<string, MemoryEngine>> | undefined;
      let owners = new Set<string>();
      const capabilities = engineCapabilities(ctx, (engine, run) => withEngine(async () => {
        if (engine !== active || sync.state !== 'ready') throw new HttpError(409, '记忆引擎已切换或尚未就绪');
        await flush(engine);
        const frame = { running: true };
        try { return await operation.run(frame, run); }
        finally { frame.running = false; }
      }));
      ctx.effect(() => serial(async () => {
        await capabilities.withdraw();
        await corpus.close();
        const engine = active;
        active = undefined;
        await engine?.close?.();
      }));
      const tree = registerFtsTree(ctx, { direct: corpus.direct, searchExact: corpus.searchExact }, capabilities.registerEngine);

      // The hook belongs to the provider plugin, whose name can differ from every engine it supplies.
      function registry(): Promise<Map<string, MemoryEngine>> {
        if (candidates) return candidates;
        const scan: Promise<Map<string, MemoryEngine>> = ctx.runtime.serialBy('memory.engines', {}, undefined, { isolate: true }).then(entries => {
          if (scan !== candidates) return registry(); // A provider changed while the hooks were running.
          owners = new Set(entries.map(({ plugin }) => plugin));
          const found = new Map<string, MemoryEngine>();
          const sources = new Map<string, string>();
          for (const { plugin, value: engine } of entries) {
            const owner = plugin || 'unknown';
            if (!engine || typeof engine.id !== 'string' || !/^[a-z0-9][a-z0-9_-]*$/.test(engine.id)) {
              ctx.runtime.onError(`memory engine candidate (${owner})`, new Error(`无效的记忆引擎 ID：${String(engine?.id)}`));
              continue;
            }
            const first = sources.get(engine.id);
            if (first !== undefined) {
              ctx.runtime.onError(`memory engine candidate (${owner})`, new Error(`记忆引擎 ID 重复：${engine.id}（已由 ${first} 登记，忽略 ${owner}）`));
              continue;
            }
            sources.set(engine.id, owner);
            found.set(engine.id, engine);
          }
          return found;
        });
        candidates = scan;
        void scan.catch(() => { if (candidates === scan) candidates = undefined; });
        return scan;
      }
      async function engineOf(id: string): Promise<MemoryEngine> {
        const engine = (await registry()).get(id);
        if (!engine) throw new HttpError(404, `没有这个记忆引擎：${id}`);
        return engine;
      }
      const availableEngine = (engines: Map<string, MemoryEngine>, id: string) => engines.get(id) ?? tree;
      function failed(error: unknown): void {
        void capabilities.withdraw();
        sync = { ...sync, state: 'error', error: errorText(error) };
        changed();
      }
      function markSynced(engine: MemoryEngine, rebuilt = false): void {
        const syncedAt = Date.now();
        const times: SyncTimes = { syncedAt, rebuiltAt: rebuilt ? syncedAt : sync.rebuiltAt };
        const path = syncPath(engine);
        writeFileSync(path + '.tmp', JSON.stringify(times) + '\n');
        renameSync(path + '.tmp', path);
        sync = { state: 'ready', ...times };
        changed(true);
      }
      async function flush(engine: MemoryEngine): Promise<void> {
        if (!pending.length) return;
        try {
          let slice = performance.now();
          while (pending.length) {
            await pending.shift()!(engine);
            if (pending.length && performance.now() - slice >= FLUSH_SLICE_MS) {
              await setImmediate();
              slice = performance.now();
            }
          }
          if (sync.state === 'ready') markSynced(engine);
        } catch (error) {
          failed(error);
          throw error;
        }
      }
      function submit(change: CorpusChange): void {
        pending.push(change);
        if (scheduled) return;
        scheduled = true;
        void serial(async () => {
          scheduled = false;
          if (!active || sync.state !== 'ready' || !pending.length) return;
          try {
            await flush(active);
          } catch (error) {
            ctx.runtime.onError('memory corpus update', error);
          }
        });
      }
      async function synchronize(engine: MemoryEngine, force = false): Promise<void> {
        sync = engine === active ? { state: 'syncing', syncedAt: sync.syncedAt, rebuiltAt: sync.rebuiltAt } : { state: 'syncing' };
        changed();
        try {
          if (active !== engine) {
            const previous = active;
            active = undefined;
            await capabilities.withdraw();
            await previous?.close?.();
            const path = enginePath(engine);
            mkdirSync(path, { recursive: true });
            const saved = syncPath(engine);
            if (existsSync(saved)) Object.assign(sync, JSON.parse(readFileSync(saved, 'utf8')) as SyncTimes);
            try {
              await engine.open({ dir: path, changed });
            } catch (error) {
              try { await engine.close?.(); }
              catch (closeError) { ctx.runtime.onError('memory engine cleanup after open', closeError); }
              throw error;
            }
            active = engine;
          }
          const rebuilt = await corpus.reconcile(engine, force);
          do {
            await flush(engine);
            await corpus.flushPages(engine);
          } while (pending.length || corpus.pagesPending);
          await capabilities.publish(engine);
          markSynced(engine, rebuilt);
        } catch (error) {
          failed(error);
          throw error;
        }
      }
      async function ensureActive(force = false, engineId?: string): Promise<MemoryEngine> {
        const engine = availableEngine(await registry(), selectedId());
        if (engineId !== undefined && engine.id !== engineId) {
          throw new HttpError(409, `当前选用的是「${engine.title}」。请选用要重建的引擎后再试。`);
        }
        if (engine !== active || sync.state !== 'ready' || force) await synchronize(engine, force);
        return engine;
      }
      function inBackground(work: () => Promise<unknown>): void {
        void serial(work).catch((error) => {
          failed(error);
          ctx.runtime.onError('memory engine selection', error);
        });
      }

      function scopeIds(which: MemoryScope = 'all', topicId?: string): string[] | undefined {
        if (which === 'all') return undefined;
        if (!topicId) throw new HttpError(400, '请指定搜索或浏览的主题');
        return topics.scopeIds(topicId, which);
      }

      function blocksFallback(mode: MemorySearchMode | undefined, query: string): boolean {
        if (!mode?.noExactFallback) return false;
        return mode.noExactFallback === true || mode.noExactFallback.includes(query);
      }

      let searches = 0;
      async function searchIndex(
        engine: MemoryEngine,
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
        where: whereOf, resolveSource,
        registerEngine(owner, engine, caps) {
          owner.effect(() => { candidates = undefined; });
          capabilities.registerEngine(owner, engine, caps);
          candidates = undefined;
        },
        async search(query, opts = {}) {
          const q = query.trim();
          const limit = Math.min(20, Math.max(1, opts.limit ?? LIMIT));
          if (searches >= MAX_SEARCHES) throw new HttpError(429, '记忆检索繁忙，请稍后重试');
          const busy = ++searches > RANKED_SEARCHES;
          return withEngine(async () => {
            if (sync.state === 'error') {
              throw new HttpError(503, `记忆索引同步失败：${sync.error ?? '未知错误'}，请重建索引后再试`);
            }
            if (!active || sync.state !== 'ready') {
              throw new HttpError(503, '记忆索引尚未就绪，请稍后重试');
            }
            const engine = active;
            await flush(engine);
            const modes = engine.modes();
            if (opts.mode !== undefined && !modes.some(({ id }) => id === opts.mode)) {
              throw new HttpError(400, `当前引擎不支持检索模式「${opts.mode}」。可用模式：${modes.map(({ id }) => id).join('、') || '无'}`);
            }
            const modeSpec = opts.mode !== undefined ? modes.find(({ id }) => id === opts.mode) : modes[0];
            const mode = modeSpec?.id;
            if (!q && opts.author === undefined && opts.topicId === undefined) return { by: mode ?? engine.id, total: 0, hits: [] };
            const author = opts.author?.trim();
            if (author === '') throw new HttpError(400, '请填写作者的 @句柄或成员编号');
            const scope = opts.topicId !== undefined && opts.scope !== 'subtree' ? 'topic' : opts.scope;
            const filters = {
              mode, authorId: author && (members.resolve(author)?.id ?? author),
              topicIds: scopeIds(scope, opts.topicId), kinds: opts.kinds, since: dateBound(opts.since, false),
              until: dateBound(opts.until, true), includeRetired: opts.includeRetired, limit,
            };
            const result = await searchIndex(engine, q, filters, modeSpec, busy);
            return { ...result, hits: result.hits.slice(0, limit).map((doc) => hitOf(doc, q)) };
          }).finally(() => { searches--; });
        },
        async get(id, { context = false, history = false } = {}) {
          if (!id.startsWith('note_')) return corpus.read(id, context);
          const notes = ctx.when('notes');
          if (!notes) return undefined;
          const note = notes.get(id);
          const read = note && notes.read(id, { history });
          if (!note || !read) return undefined;
          const doc = corpus.noteDoc(note);
          return { ...doc, note, where: read.where, ...(read.history ? { history: read.history } : {}) };
        },
        listNotes(opts = {}) {
          return ctx.when('notes')?.list(opts) ?? [];
        },
        async saveNote(input) {
          return writableNotes().add(input);
        },
        async updateNote(id, patch) {
          return writableNotes().update(id, patch);
        },
        async forgetNote(id) {
          if (!writableNotes().remove(id)) return;
          await withEngine(async () => active && sync.state === 'ready' ? flush(active) : changed());
        },
        rebuild: (engineId) => withEngine(async () => { await ensureActive(true, engineId); }),
        async status() {
          const engines = await registry();
          const id = selectedId();
          const engine = availableEngine(engines, id);
          const current = active === engine;
          return {
            engineId: engine.id,
            panel: capabilities.panel(engine),
            ...(id !== engine.id ? { unavailableEngineId: id } : {}),
            engines: [...engines.values()].map(({ id, title, about, manageUrl }) => ({ id, title, about, manageUrl })),
            modes: current ? engine.modes() : [],
            engine: current ? engine.status() : undefined, counts: corpus.counts(), notes: service.listNotes(),
            sync: current || sync.state === 'error' ? sync : { state: 'syncing' },
          };
        },
      };
      ctx.provide('memory', service);
      ctx.on('plugin.changed', ({ name, kind }) => {
        if (kind === 'configured' || (!owners.has(name) && !ctx.runtime.hasHook('memory.engines', name))) return;
        candidates = undefined;
        inBackground(async () => {
          const previous = active;
          if (await ensureActive() === previous) changed(); // A switch already publishes its own sync status.
        });
      });
      ctx.on('config.changed', ({ scope, key }) => {
        if (scope === 'plugin:' + ext.id && key === 'engine') changed();
      });

      function register<T>(name: string, description: string, input: Schema, run: (args: T, caller: Caller) => unknown) {
        ctx.when('tools', (tools) => tools.register('hostlet', { name, description, input, plugin: 'memory', run }));
      }
      register('memory_search', '查找消息、资料和笔记。遇到涉及「最近」「之前」「别的主题」的设计或经验问题，先用 scope=all 搜一次。可只传 author 或 topicId 浏览最近记录。scope=topic/subtree 未指定 topicId 时从当前主题起查；用 memory_get 读全文。',
        object({ query: string, ...searchFields, kinds: { type: 'array', items: { type: 'string', enum: [...MEMORY_KINDS] } } }),
        async ({ query = '', ...opts }: MemorySearchOpts & { query?: string }, caller) => {
          const topicId = opts.topicId ?? (opts.scope === 'topic' || opts.scope === 'subtree' ? caller.topicId : undefined);
          return searchText(await service.search(query, { ...opts, topicId }));
        });
      register('memory_get', '按记忆编号读当前原文和出处。context 可附同楼相邻消息；history 可读笔记的版本记录。',
        object({ id: string, context: boolean, history: boolean }, ['id']),
        async ({ id, ...opts }: { id: string; context?: boolean; history?: boolean }) => {
          const result = await service.get(id, opts);
          if (!result) throw new HttpError(404, '没有这条记忆');
          const { fingerprint: _fingerprint, note, history, ...doc } = result;
          return note ? { ...note, where: doc.where, history } : doc;
        });
      ctx.note('turn.ended', { title: '异步同步主题产物文件', when: '成员完成一轮后' });

      ctx.effect(entry.group('memory', '跨主题记忆、索引和笔记'));
      ctx.effect(entry.op({ name: 'memory.status', about: '查看记忆语料、同步和当前引擎的状态。', http: ['GET', '/api/memory'], agent: true, run: service.status }));
      ctx.effect(entry.op({
        name: 'memory.engine_select', about: '切换记忆引擎并对账索引。', input: object({ id: string }, ['id']),
        http: ['POST', '/api/memory/engine'],
        run: ({ id }: { id: string }) => serial(async () => {
          const engine = await engineOf(id);
          try {
            if (engine !== active || sync.state !== 'ready') await synchronize(engine);
          } catch (error) {
            if (id !== selectedId()) {
              try { await ensureActive(); }
              catch (restoreError) { ctx.runtime.onError('memory engine restore', restoreError); }
            }
            throw error;
          }
          if (selectedId() !== id) ext.config.set('engine', id);
          return { id };
        }),
      }));
      ctx.effect(entry.op({
        name: 'memory.rebuild', about: '从原文重建当前记忆索引。', http: ['POST', '/api/memory/rebuild'],
        input: object({ engineId: { ...string, description: '指定时，仅在这个引擎仍被选用时执行重建。' } }),
        run: ({ engineId }) => service.rebuild(engineId),
      }));
      ctx.effect(entry.op({
        name: 'memory.search', about: '跨主题查找消息、笔记和主题资料。',
        input: object({ q: string, ...searchFields, kinds: { type: 'string', description: '逗号分隔的文档类型' } }),
        http: ['GET', '/api/memory/search'],
        run({ q = '', kinds, ...opts }: Omit<MemorySearchOpts, 'kinds'> & { q?: string; kinds?: string }) {
          const values = kinds?.split(',').map((kind) => kind.trim());
          if (values?.some((kind) => !MEMORY_KINDS.includes(kind as MemoryKind))) throw new HttpError(400, 'kinds 包含未知的文档类型');
          return service.search(q, { ...opts, kinds: values as MemoryKind[] | undefined });
        },
      }));

      const startIndex = () => inBackground(ensureActive);
      if (ctx.runtime.ready) startIndex();
      else ctx.hook('host.ready', startIndex);
    },
  };
}

export default memoryPlugin;
