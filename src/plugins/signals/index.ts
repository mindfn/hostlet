import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { address, elsewhere, errorText, HttpError, newId, object, queryScope, renamePathSync, topicPathResource } from 'hostlet/sdk';
import type { ExternalPluginContext, Home, Plugin, Topic } from 'hostlet/sdk';
import { fetchArticle, mediaOf, readFeed, saveOriginal, webUrl } from './content.ts';
import type { FeedEntry } from './content.ts';

interface Source {
  id: string;
  url: string;
  name: string;
  topicId?: string;
  fetchedAt?: number;
  error?: string;
}
/** The publisher's file as it was downloaded. `path` is below 信号's folder; the bytes are never written again. */
interface Original {
  path: string;
  type: 'application/pdf';
  /** The page it was published on and the address the bytes came from. */
  page: string;
  url: string;
  at: number;
  bytes: number;
  sha256: string;
}
interface Item extends FeedEntry {
  id: string;
  source: string;
  state: 'new' | 'marked' | 'dismissed';
  /** The Markdown reading copy, extracted from the article or the feed. */
  doc?: string;
  original?: Original;
  /** Why the last attempt to save the original failed. */
  originalError?: string;
  /** A note created this file from the feed before the first expansion. */
  previewOnly?: true;
  /** Manual entries and entries kept after their source was removed. */
  groupTopicId?: string;
  /** The subtopic (or top-level topic) opened to discuss this item. */
  topicId?: string;
  /** `request` and `turnId` say which request it answered and the turn that wrote it. */
  aiSummary?: { text: string; by: string; at: number; request?: string; turnId?: string };
  /** The request message sent to `by`. While one is reassigned, the one it replaces is kept until the new one is sent. */
  summaryRequest?: SummaryRequest & { replaces?: SummaryRequest };
}
interface SummaryRequest { messageId: string; by: string }
interface Book {
  sources: Source[];
  items: Item[];
  topicDigestBy: Record<string, string>;
}
type Archived = Original & { topicId: string; resource: string };
type Feed = ReturnType<typeof readFeed>;
const readModes = ['expand', 'preview', 'refresh'] as const;
type ReadMode = typeof readModes[number];
type FeedResult = { source: Source; feed: Feed } | { source: Source; error: string };

const KEEP = 500;
const TEXT_BYTES = 16 * 1024;
const INBOX_VIEW = 'signals.inbox';
const REFRESH_KEY = 'plugin:signals:refresh';
const sourceOf = (itemId: string) => ({ surface: INBOX_VIEW, target: itemId, locator: { range: { detail: true } } });
const string = { type: 'string' } as const;
const itemArgs = { id: string, item: string };

function articleText(value: string) {
  const text = value.trim();
  if (!text) throw new Error('请填写正文');
  if (Buffer.byteLength(text) > TEXT_BYTES) throw new Error('正文最多 16 KB');
  return text;
}

function topicOf(item: Item, sources: ReadonlyMap<string, Source>, inboxId: string) {
  const source = sources.get(item.source);
  return (source ? source.topicId : item.groupTopicId) ?? inboxId;
}

async function fetchFeed(url: string) {
  const res = await fetch(url, { signal: AbortSignal.timeout(15_000), headers: { 'user-agent': 'hostlet-signals', accept: 'application/rss+xml, application/atom+xml, application/xml, text/xml, */*' } });
  if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
  return readFeed(await res.text(), res.url);
}

export default function signalsPlugin(home: Home, ext: ExternalPluginContext): Plugin {
  return {
  name: 'signals',
  title: '信号',
  about: '集中管理 RSS / Atom 信号源，按所属主题整理、阅读和讨论讯息。',
  group: '主题页',
  icon: 'inbox',
  start(ctx) {
    ctx.when('works', (works) => works.registerTopicRecords([
      { name: 'signals.json', about: '主题信号源订阅配置' },
      { name: 'signals', about: '信号精读稿与发布者原件' },
    ]));
    const topics = ctx.get('topics'), members = ctx.get('members');
    const entry = ctx.get('entry'), a2a = ctx.get('a2a'), push = ctx.get('push');
    const notices = ctx.get('notices');
    const by = 'plugin:' + ctx.name;
    const notifier = members.register(ctx, { name: '信号', handle: 'signals', icon: 'inbox', color: { primary: '#268b79' } });
    const inboxTopic = ext.topic();

    const inboxId = inboxTopic.id;
    const bookPath = join(inboxTopic.dir, 'signals.json');
    const sourcePrefix = `#${address.topic(inboxId)}?source=`;
    const itemLink = (id: string) => sourcePrefix + encodeURIComponent(JSON.stringify(sourceOf(id)));
    const reference = (item: Item) => ({ kind: 'item', label: item.title, excerpt: item.text, source: sourceOf(item.id), sourceTopicId: inboxId });
    /* The inbox view is pushed per query (scoped by the query, as the console's declared request holds it); whatever it
       is built from changing syncs every query a console holds. */
    const publish = () => inboxViews.sync();
    const ownerId = () => members.people()[0]!.id;
    const defaultMember = () => String(ext.config.get('defaultMember') ?? '');
    ctx.effect(entry.group('signals', '按主题分组的信号源与收到的讯息'));
    ctx.when('skills', (skills) => skills.registerDir(fileURLToPath(new URL('./skills', import.meta.url))));

    const active = (topic?: Topic) => !!topic && topic.deletedAt === null && topic.archivedAt === null;
    const need = (id: string, writable = false): Topic => {
      const topic = topics.get(id);
      if (!topic || topic.deletedAt !== null) throw new Error(`没有这个主题：${id}`);
      if (writable && topic.archivedAt !== null) throw new Error('主题已归档');
      return topic;
    };
    const destination = (id?: string) => id && id !== inboxId ? need(id, true).id : undefined;
    const selectedMember = (id: string | undefined, topicId: string) => {
      const who = id ? members.get(id) : undefined;
      return who?.enabled && who.kind === 'agent' && a2a.worksIn(topicId, who.id) ? who : undefined;
    };
    /** Whoever sorts what is new is asked in the topic, which this host cannot do in one that is kept elsewhere. */
    const digestMember = (topicId: string, book: Book) => elsewhere(topicId) ? undefined : selectedMember(book.topicDigestBy[topicId] ?? defaultMember(), topicId);
    /* A request is open while its message still waits for the member it was sent to. A request whose message never
       committed has no receipt, so it is not open either. */
    const openRequests = (item: Item): SummaryRequest[] => {
      const request = item.summaryRequest;
      if (!request) return [];
      return [request, ...(request.replaces ? [request.replaces] : [])].map(({ messageId, by }) => ({ messageId, by }))
        .filter(({ messageId, by }) => a2a.pending({ topicId: inboxId, memberId: by }).some((one) => one.messageId === messageId));
    };
    /** The member's running turn in 信号 that was handed this request and has not answered it. */
    const turnHolding = (memberId: string, messageId: string) =>
      a2a.live(inboxId).find((turn) => turn.memberId === memberId && turn.unclaimed.includes(messageId));
    const bookOf = (): Book => {
      need(inboxId);
      return existsSync(bookPath) ? JSON.parse(readFileSync(bookPath, 'utf8')) as Book
        : { sources: [], items: [], topicDigestBy: {} };
    };
    const atomicWrite = (path: string, content: string) => {
      const temp = path + '.tmp';
      writeFileSync(temp, content);
      renamePathSync(temp, path);
    };
    /** Whether any item has a summary request out: only then can a change in 信号's channel settle one. */
    let requestsOut = false;
    const save = (book: Book) => {
      need(inboxId, true);
      atomicWrite(bookPath, `${JSON.stringify(book, null, 2)}\n`);
      requestsOut = book.items.some((item) => item.summaryRequest);
      publish();
    };
    const sourceMap = (book: Pick<Book, 'sources'>) => new Map(book.sources.map((source) => [source.id, source]));
    const itemOf = (book: Book, ref: string, group?: string) => {
      const sources = sourceMap(book);
      const item = book.items.find((i) => (group === undefined || topicOf(i, sources, inboxId) === group)
        && (i.id === ref || i.url === ref || i.title === ref));
      if (!item) throw new Error(`没有这一条：${ref}（用 signals.book 看有哪些）`);
      return item;
    };
    const alive = (id?: string) => {
      const topic = id ? topics.get(id) : undefined;
      return !!topic && topic.deletedAt === null;
    };
    const establishView = (id: string, book: Book) => {
      need(inboxId, true);
      const topic = need(id, true);
      if (topic.view || book.sources.some((source) => (source.topicId ?? inboxId) === id)) return;
      const sources = sourceMap(book);
      if (!book.items.some((item) => topicOf(item, sources, inboxId) === id)) {
        topics.update(id, { view: { main: INBOX_VIEW, panel: 'chat' } }, by);
      }
    };
    const change = (group: string, ref: string, fn: (item: Item) => void) => {
      need(group, true);
      const book = bookOf(), item = itemOf(book, ref, group);
      fn(item);
      save(book);
      return item;
    };

    /** Originals being downloaded now, by item. */
    const archiving = new Map<string, Promise<Archived>>();
    const prune = (book: Book) => {
      if (book.items.length <= KEEP) return;
      const sourceById = sourceMap(book);
      const links = new Set((ctx.when('works')?.links(sourcePrefix) ?? []).map(({ url }) => url));
      const ordinary = new Map<string, number>();
      book.items = book.items.filter((item) => {
        if (item.state === 'marked' || item.topicId || item.doc || item.original || archiving.has(item.id) ||
            item.aiSummary || item.summaryRequest || links.has(itemLink(item.id))) return true;
        const topic = topicOf(item, sourceById, inboxId);
        const n = ordinary.get(topic) ?? 0;
        ordinary.set(topic, n + 1);
        return n < KEEP;
      });
    };
    const notify = (topic: Topic, book: Book, fresh: Item[]) => {
      const { id: topicId } = topic;
      notices.add({
        from: notifier.sender, key: `signals:${topicId}`, open: address.topic(topicId),
        text: `「${topic.title}」新到 ${fresh.length} 条信号：${fresh.slice(0, 3).map(({ title }) => title).join('、')}`,
      });
      const who = digestMember(topicId, book);
      if (who) {
        const names = sourceMap(book);
        notifier.send({
          topicId, targets: [who.id],
          content: `新到 ${fresh.length} 条信号。\n\n请按主题摘要里的关注点整理。用 host_invoke 调 signals.book 看清单，调 signals.mark 标记值得看的，调 signals.dismiss 划掉不相关的；不要默认调 signals.discuss 自动开主题，仅在机主明确要求展开某条时再开。做完在行首 @ 机主，说这一批最该看哪几条、为什么。`,
          parts: [{
            type: 'excerpt',
            text: fresh.slice(0, 20).map((i) => `- ${i.title}（${i.id}）· ${names.get(i.source)?.name ?? i.source}`).join('\n'),
          }],
        });
      }
    };
    const ingest = (book: Book, results: FeedResult[]) => {
      const sourceById = sourceMap(book);
      const key = (id: string, url: string) => JSON.stringify([id, url]);
      const seen = new Set(book.items.map((item) => key(topicOf(item, sourceById, inboxId), item.url)));
      const bySource = new Map(book.items.map((item) => [key(item.source, item.url), item]));
      const fresh = new Map<Topic, Item[]>();
      for (const result of results) {
        const source = sourceById.get(result.source.id);
        if (!source) continue; // removed while fetching
        const topic = topics.get(source.topicId ?? inboxId);
        if (!topic || !active(topic)) continue;
        source.fetchedAt = Date.now();
        if ('error' in result) { source.error = result.error; continue; }
        delete source.error;
        for (const item of result.feed.entries) {
          const previous = bySource.get(key(source.id, item.url));
          if (previous) { previous.originalUrl = item.originalUrl; continue; }
          const identity = key(topic.id, item.url);
          if (seen.has(identity)) continue;
          seen.add(identity);
          const added: Item = { ...item, id: newId('sig'), source: source.id, state: 'new' };
          book.items.push(added);
          const inTopic = fresh.get(topic);
          if (inTopic) inTopic.push(added); else fresh.set(topic, [added]);
        }
      }
      book.items.sort((a, b) => b.at - a.at);
      prune(book);
      save(book);
      const retained = new Set(book.items.map(({ id }) => id));
      let count = 0;
      for (const [topic, items] of fresh) {
        const kept = items.filter(({ id }) => retained.has(id));
        if (kept.length) notify(topic, book, kept);
        count += kept.length;
      }
      return count;
    };

    const link = (item: Item, target: Topic, actor: string) => {
      if (target.id === inboxId) throw new Error('请选择另一个主题');
      const works = ctx.when('works');
      if (!works) throw new HttpError(409, '请先启用素材插件');
      works.link(target, { title: item.title, url: itemLink(item.id) }, actor);
    };
    const discuss = (group: string, ref: string, actor: string) => {
      need(group, true);
      const book = bookOf(), item = itemOf(book, ref, group);
      if (alive(item.topicId)) return item;
      need(inboxId, true);
      const who = digestMember(group, book);
      const child = topics.create({
        title: item.title.slice(0, 60), parentId: group === inboxId ? null : group,
        ...(who && { defaultMember: who.id }),
      }, actor);
      link(item, child, actor);
      item.topicId = child.id;
      if (item.state === 'new') item.state = 'marked';
      save(book);
      return item;
    };

    const readingOf = (doc: string) => ({ doc, topicId: inboxId, resource: topicPathResource(inboxId, doc) });
    const saveReading = (id: string, fetched: string | undefined, preview: boolean) => {
      const at = need(inboxId, true), book = bookOf(), item = itemOf(book, id);
      const slug = Array.from(item.title.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-/, ''))
        .slice(0, 48).join('').replace(/-$/, '') || 'signal';
      const doc = item.doc ?? `signals/items/${slug}-${item.id.slice(4)}.md`;
      const reading = readingOf(doc), path = join(at.dir, doc), exists = existsSync(path);
      const content = `${fetched || item.body || item.text || item.title}\n`;
      const changed = !exists || fetched !== undefined && readFileSync(path, 'utf8') !== content;
      if (changed) {
        mkdirSync(dirname(path), { recursive: true });
        atomicWrite(path, content);
      }
      if (!item.doc || (item.previewOnly && !preview)) {
        item.doc = doc;
        if (preview) item.previewOnly = true; else delete item.previewOnly;
        save(book);
      }
      if (changed) ctx.runtime.emit('resource.changed', {
        kind: exists ? 'updated' : 'created', topicId: inboxId, resource: reading.resource,
      });
      return reading;
    };
    const readings = new Map<string, Promise<ReturnType<typeof readingOf>>>();
    const getReading = (item: Item, mode: ReadMode) => {
      const at = need(inboxId), previous = item.doc;
      if ((mode === 'preview' || (mode === 'expand' && !item.previewOnly)) && previous && existsSync(join(at.dir, previous))) {
        return readingOf(previous);
      }
      need(inboxId, true);
      // A whole-document note needs a resource immediately, even when the original has not been fetched.
      if (mode === 'preview') return saveReading(item.id, undefined, true);
      const pending = readings.get(item.id);
      if (pending) return pending;
      const reading = fetchArticle(item.originalUrl ?? item.url).catch(() => undefined)
        .then((fetched) => saveReading(item.id, fetched, false)).finally(() => readings.delete(item.id));
      readings.set(item.id, reading);
      return reading;
    };

    const originalOf = ({ original }: Item): Archived | undefined =>
      original && existsSync(join(need(inboxId).dir, original.path))
        ? { ...original, topicId: inboxId, resource: topicPathResource(inboxId, original.path) } : undefined;
    const stopped = new AbortController();
    ctx.effect(() => stopped.abort());
    const download = async ({ id, title, media, originalUrl, url }: Item): Promise<Archived> => {
      const path = `signals/originals/${id}.pdf`, file = join(inboxTopic.dir, path), part = file + '.part';
      const page = originalUrl ?? url;
      /* The outcome reaches the item in one save, after the download has left `archiving`. */
      const settle = (outcome: { original: Original } | { originalError: string }) => {
        archiving.delete(id);
        const book = bookOf(), item = itemOf(book, id);
        delete item.originalError;
        Object.assign(item, outcome);
        save(book);
        return item;
      };
      try {
        mkdirSync(dirname(file), { recursive: true });
        const saved = await saveOriginal(media?.kind === 'pdf' ? media.url : page, part, stopped.signal);
        need(inboxId, true);
        renamePathSync(part, file);
        // As 信号's own material it is shared by the rules every topic's works follow, and opens read-only where shared.
        if (ctx.when('works')) await entry.invoke('works.add', { id: inboxId, title, path: file });
        return originalOf(settle({ original: { path, type: 'application/pdf', page, ...saved, at: Date.now() } }))!;
      } catch (error) {
        rmSync(part, { force: true });
        if (!stopped.signal.aborted) settle({ originalError: errorText(error) });
        throw error;
      }
    };
    const archive = (item: Item) => {
      const pending = archiving.get(item.id);
      if (pending) return pending;
      const kept = originalOf(item);
      if (kept) return kept;
      need(inboxId, true);
      const task = download(item);
      archiving.set(item.id, task);
      publish();
      return task;
    };

    ctx.effect(entry.op({
      name: 'signals.inbox', about: '读信号工作台的分组、讯息列表和当前条目。',
      input: object({
        topicId: string, scope: { type: 'string', enum: ['topic', 'lineage', 'all'] },
        filter: { type: 'string', enum: ['all', 'new', 'marked', 'dismissed'] },
        source: string, q: string, selected: string, manage: { type: 'boolean' },
      }, ['topicId']),
      http: ['GET', '/api/plugins/signals/inbox'],
      async run(args) {
        return (await inboxViews.read(queryScope(args)))[0];
      },
    }));
    type InboxQuery = { topicId: string; scope?: 'topic' | 'lineage' | 'all'; filter?: 'all' | 'new' | 'marked' | 'dismissed'; source?: string; q?: string; selected?: string; manage?: boolean };
    /* A topic gone (in the trash or removed) shows nothing. */
    const topicGone = (id: string | undefined) => { const topic = id ? topics.get(id) : undefined; return !!id && (!topic || topic.deletedAt !== null); };
    const inboxViews = push.scoped('signals.inbox', {
      list: async (scope) => {
        const { manage, ...rest } = Object.fromEntries(new URLSearchParams(scope));
        if (topicGone(rest.topicId)) return [];
        return [await inboxView({ ...rest, manage: manage === 'true' } as InboxQuery)];
      },
    });
    for (const event of ['topic.updated', 'members.changed', 'schedule.changed', 'plugin.changed'] as const) ctx.on(event, publish);
    ctx.on('config.changed', ({ scope }) => { if (scope === 'plugin:signals') publish(); });
    async function inboxView({ topicId, scope, filter = 'all', source, q = '', selected, manage }: InboxQuery) {
        const current = need(topicId), center = need(inboxId), book = bookOf();
        const range = scope ?? (topicId === inboxId ? 'all' : 'topic');
        const ids = new Set(topics.scopeIds(topicId, range));
        const query = q.trim().toLowerCase();
        const matches = (...fields: string[]) => !query || fields.some((field) => field.toLowerCase().includes(query));
        const sourceById = sourceMap(book);
        const sourceGroups = [], sourceOptions = [], items = [], detail = [];
        const allGroups = new Map<string, Source[]>();
        for (const feed of book.sources) {
          const group = feed.topicId ?? inboxId, owner = topics.get(group);
          if (!owner || !ids.has(group)) continue;
          sourceOptions.push({ id: feed.id, name: feed.name, topicId: group, topicTitle: owner.title, editable: active(owner) });
          if ((!source || feed.id === source) && matches(feed.name, feed.url, owner.title)) {
            const sourceList = allGroups.get(group);
            if (sourceList) sourceList.push(feed); else allGroups.set(group, [feed]);
          }
        }
        if (ids.has(inboxId) && allGroups.size && !allGroups.has(inboxId) && !query && !source) {
          allGroups.set(inboxId, []);
        }
        for (const [id, feeds] of allGroups) {
          const owner = need(id), editable = active(center) && active(current) && active(owner);
          sourceGroups.push({
            topicId: id, title: owner.title, global: id === inboxId, keep: id === inboxId, digestBy: book.topicDigestBy[id], editable,
            items: feeds.map((feed) => ({ ...feed, topicId: id, editable })),
          });
        }
        sourceGroups.sort((a, b) => Number(b.global) - Number(a.global) || a.title.localeCompare(b.title));
        for (const item of book.items) {
          const group = topicOf(item, sourceById, inboxId), owner = topics.get(group);
          if (!owner || owner.deletedAt !== null) continue;
          const name = sourceById.get(item.source)?.name ?? item.source;
          const visible = ids.has(group) && (filter === 'all' ? item.state !== 'dismissed' : item.state === filter)
            && (!source || item.source === source) && matches(item.title, item.text, item.body ?? '', item.url, name, owner.title);
          if (!visible && item.id !== selected) continue;
          const row = {
            id: item.id, title: item.title, at: item.at, state: item.state, source: name, sourceId: item.source,
            itemTopicId: group, itemTopicTitle: owner.title, topicId: item.topicId, discussing: alive(item.topicId),
            mediaKind: item.media?.kind, selected: item.id === selected,
          };
          if (visible) items.push(row);
          if (row.selected) {
            const url = itemLink(item.id);
            const related = new Set((ctx.when('works')?.links(url) ?? []).filter((link) => link.url === url).map((link) => link.topicId));
            if (row.discussing) related.add(item.topicId!);
            const editable = active(center) && active(owner);
            const directTopicId = editable && group !== inboxId ? group : undefined;
            detail.push({
              ...row, url: item.url, originalUrl: item.originalUrl ?? item.url, text: item.text,
              doc: item.doc, resource: item.doc && readingOf(item.doc).resource,
              original: originalOf(item), archiving: archiving.has(item.id), originalError: item.originalError,
              media: item.media, marked: item.state === 'marked', editable, directTopicId,
              related: [...related].map((id) => ({ id, title: need(id).title })),
              digestBy: digestMember(group, book)?.id, aiSummary: item.aiSummary,
              ...(() => {
                const [open] = openRequests(item);
                return open ? { summaryPending: open.by, summaryRequest: open.messageId } : {};
              })(),
            });
          }
        }
        const management = manage ? {
          defaultMember: defaultMember(),
          task: ctx.when('schedule') ? (await entry.invoke('schedule.tasks', {}) as { key?: string; rule: string; enabled: boolean; next: number }[])
            .find(({ key }) => key === REFRESH_KEY) : undefined,
        } : undefined;
        return { inboxId, editable: active(center) && active(current), sourceGroups, sourceOptions, items, selected, detail, management };
    }
    ctx.effect(entry.op({
      name: 'signals.read', about: '按需保存正文并返回「信号」里的 Markdown 路径和资源地址。preview 按需保存订阅正文，refresh 重读原文。摘要任务须带 request。',
      input: object({ ...itemArgs, mode: { type: 'string', enum: [...readModes] }, request: string }, ['id', 'item']),
      http: ['POST', '/api/plugins/signals/read'], topic: 'id', agent: true,
      async run({ id, item: ref, mode = 'expand', request }, { member }) {
        const book = bookOf();
        const inSummary = member && id === inboxId && request;
        const item = itemOf(book, ref, inSummary ? undefined : id);
        if (inSummary && !openRequests(item).some((one) => one.messageId === request && one.by === member.id)) {
          throw new HttpError(409, '这次摘要请求已失效');
        }
        const topic = need(id, mode === 'refresh' || !item.doc);
        return getReading(item, topic.archivedAt === null ? mode : 'preview');
      },
      text: ({ doc, topicId }) => `正文已在「信号」（${topicId}）的 \`${doc}\` 保存。请阅读该文件。`,
    }));
    ctx.effect(entry.op({
      name: 'signals.archive', workload: 'external',
      about: '把发布方的正式 PDF 原样保存到「信号」，返回只读的规范资源地址。只在机主要打开或精读原件时调用，整理、刷新和摘要都不用。已归档的直接返回原有地址。',
      input: object(itemArgs, ['id', 'item']),
      http: ['POST', '/api/plugins/signals/archive'], topic: 'id', agent: true,
      async run({ id, item: ref }) {
        const item = itemOf(bookOf(), ref, id);
        need(id, !originalOf(item));
        try { return await archive(item); }
        catch (error) { throw new HttpError(502, `原件没有归档：${errorText(error)}。可前往发布页阅读：${item.originalUrl ?? item.url}`); }
      },
      text: ({ resource, page, sha256 }: Archived) => `原件在 ${resource}（发布页 ${page}，SHA-256 ${sha256}）。产物引用原件时链接到这个地址，不要另存副本。`,
    }));
    ctx.effect(entry.op({
      name: 'signals.book', about: '看当前主题分组的来源和收到的条目。「信号」主题对应全局分组。',
      input: object({ id: string, state: { type: 'string', enum: ['new', 'marked'] } }, ['id']),
      http: ['GET', '/api/topics/:id/signals'], topic: 'id', agent: true,
      run({ id, state }) {
        need(id);
        const book = bookOf(), sources = sourceMap(book);
        return {
          sources: book.sources.filter((s) => (s.topicId ?? inboxId) === id),
          items: book.items.filter((i) => topicOf(i, sources, inboxId) === id && (!state || i.state === state)),
          digestBy: book.topicDigestBy[id],
        };
      },
      text(book: Pick<Book, 'sources' | 'items'>) {
        const names = sourceMap(book);
        const sources = book.sources.map((s) => `- ${s.name}（${s.id}） · ${s.url}${s.error ? ` · 上次没读到：${s.error}` : ''}`);
        const items = book.items.filter((i) => i.state !== 'dismissed').slice(0, 60).map((i) =>
          `- ${i.title}（${i.id}）${i.state === 'marked' ? ' ★' : ''}${i.topicId ? ` 讨论在 ${i.topicId}` : ''}${originalOf(i) ? ` 原件 ${originalOf(i)!.resource}` : ''}\n  ${names.get(i.source)?.name ?? i.source} · ${new Date(i.at).toLocaleDateString()} · ${i.url}${i.text ? `\n  ${i.text.slice(0, 200)}` : ''}`);
        return `来源\n${sources.join('\n') || '（还没有来源）'}\n\n条目\n${items.join('\n') || '（没有）'}`;
      },
    }));
    ctx.effect(entry.op({
      name: 'signals.source_add', workload: 'external', about: '在当前主题的分组跟踪一个 RSS 或 Atom 来源。name 可省略，默认用来源标题。',
      input: object({ id: string, url: string, name: string }, ['id', 'url']),
      http: ['POST', '/api/topics/:id/signals/sources'], topic: 'id', agent: true,
      async run({ id, url: input, name }) {
        need(id, true);
        need(inboxId, true);
        const url = input.trim(), parsed = webUrl(url);
        if (!parsed) throw new Error('来源要是一个 http(s) 地址（RSS 或 Atom）');
        const feed = await fetchFeed(url).catch((problem) => { throw new Error(`这个地址读不出 RSS / Atom：${errorText(problem)}`); });
        const topicId = destination(id), book = bookOf();
        if (book.sources.some((s) => s.topicId === topicId && s.url === url)) throw new Error('这个分组已经有该来源');
        const source: Source = { id: newId('src'), url, name: name?.trim() || feed.title || parsed.host, topicId };
        establishView(id, book);
        book.sources.push(source);
        const fresh = ingest(book, [{ source, feed }]);
        return { ...source, fresh };
      },
      text: ({ name, fresh }: Source & { fresh: number }) => `已加上来源「${name}」，首轮读到 ${fresh} 条。`,
    }));
    ctx.effect(entry.op({
      name: 'signals.source_move', about: '调整信号源关联的主题。省略 topicId 或填空字符串可移到全局。',
      input: object({ source: string, topicId: string }, ['source']),
      http: ['PATCH', '/api/plugins/signals/sources/:source'],
      run({ source, topicId }) {
        const book = bookOf(), feed = sourceMap(book).get(source);
        if (!feed) throw new Error('没有这个信号源');
        need(feed.topicId ?? inboxId, true);
        const target = destination(topicId);
        if (book.sources.some((s) => s.id !== source && s.topicId === target && s.url === feed.url)) {
          throw new Error('这个分组已经有该来源');
        }
        if (target) establishView(target, book);
        feed.topicId = target;
        save(book);
        return feed;
      },
    }));
    ctx.effect(entry.op({
      name: 'signals.source_remove', about: '按编号停止跟踪一个来源，保留已收到的条目及其分组。',
      input: object({ id: string, source: string }, ['id', 'source']),
      http: ['DELETE', '/api/topics/:id/signals/sources/:source'], topic: 'id', agent: true,
      run({ id, source }) {
        need(id, true);
        const book = bookOf(), feed = book.sources.find((s) => s.id === source && (s.topicId ?? inboxId) === id);
        if (!feed) return;
        book.sources = book.sources.filter((s) => s.id !== source);
        for (const item of book.items) if (item.source === source) item.groupTopicId = feed.topicId;
        save(book);
      },
      text: () => '已去掉（已经到的条目还在）。',
    }));
    ctx.effect(entry.op({
      name: 'signals.refresh', workload: 'external', about: '现在查看当前分组的来源。宿主省略主题时检查全部活跃分组。',
      input: object({ id: string }),
      http: ['POST', '/api/plugins/signals/refresh'], topic: 'id', agent: true,
      async run({ id }) {
        need(inboxId, true);
        if (id !== undefined) need(id, true);
        const sources = bookOf().sources.filter((s) => {
          const group = s.topicId ?? inboxId;
          return (id === undefined || id === group) && active(topics.get(group));
        });
        if (!sources.length) return { fresh: 0 };
        const results = await Promise.all(sources.map((source) => fetchFeed(source.url).then(
          (feed): FeedResult => ({ source, feed }), (problem): FeedResult => ({ source, error: errorText(problem) }),
        )));
        if (!active(topics.get(inboxId))) return { fresh: 0 };
        return { fresh: ingest(bookOf(), results) };
      },
      text: ({ fresh }: { fresh: number }) => `新到 ${fresh} 条。`,
    }));
    ctx.effect(entry.op({
      name: 'signals.add', about: '把自己找到的一篇放进当前主题分组。填 title 和 url，text 可以写它讲什么。',
      input: object({ id: string, title: string, url: string, text: string }, ['id', 'title', 'url']),
      http: ['POST', '/api/topics/:id/signals/items'], topic: 'id', agent: true,
      run({ id, title: givenTitle, url, text = '' }, { member }) {
        const topic = need(id, true), book = bookOf(), sources = sourceMap(book);
        const title = givenTitle.trim(), parsed = webUrl(url);
        if (!title || !parsed) throw new Error('要 title 和一个 http(s) 的 url');
        if (book.items.some((i) => i.url === url && topicOf(i, sources, inboxId) === id)) throw new Error('这一篇已经在了');
        const item: Item = {
          id: newId('sig'), source: member?.name ?? members.owner().name, title, url,
          text: text.slice(0, 600), media: mediaOf(parsed), at: Date.now(), state: 'new',
          groupTopicId: topic.id === inboxId ? undefined : topic.id,
        };
        establishView(id, book);
        book.items.unshift(item);
        prune(book);
        save(book);
        return item;
      },
      text: ({ id }) => `放进来了，编号 ${id}。`,
    }));
    ctx.effect(entry.op({
      name: 'signals.mark', about: '标记值得看的条目。on 为 false 时取消标记。',
      input: object({ ...itemArgs, on: { type: 'boolean' } }, ['id', 'item']),
      http: ['POST', '/api/plugins/signals/mark'], topic: 'id', agent: true,
      run: ({ id, item, on }) => change(id, item, (i) => { i.state = on === false ? 'new' : 'marked'; }),
      text: (item: Item) => item.state === 'marked' ? `已标记「${item.title}」。` : `已取消标记「${item.title}」。`,
    }));
    ctx.effect(entry.op({
      name: 'signals.dismiss', about: '划掉一条不相关的内容。',
      input: object(itemArgs, ['id', 'item']),
      http: ['POST', '/api/plugins/signals/dismiss'], topic: 'id', agent: true,
      run: ({ id, item }) => change(id, item, (i) => { i.state = 'dismissed'; }),
      text: (item: Item) => `已划掉「${item.title}」。`,
    }));
    ctx.effect(entry.op({
      name: 'signals.discuss', about: '为条目开讨论主题，放在来源关联的主题下（全局条目开顶层主题）。仅在明确需要展开讨论时调用，自动整理信号时不要默认开主题。',
      input: object(itemArgs, ['id', 'item']),
      http: ['POST', '/api/plugins/signals/discuss'], topic: 'id', agent: true,
      run({ id, item }, { member }) {
        const discussed = discuss(id, item, member?.id ?? ownerId());
        return { ...discussed, act: 'openTopic', args: { id: discussed.topicId } };
      },
      text: (item: Item, { id }) => `${id === inboxId ? '主题' : '子主题'} ${item.topicId}。`,
    }));
    ctx.effect(entry.op({
      name: 'signals.direct_discuss', about: '在来源关联的主题登记引用并返回可放进讨论草稿的讯息引用。',
      input: object(itemArgs, ['id', 'item']),
      http: ['POST', '/api/plugins/signals/direct-discuss'],
      run({ id, item: ref }) {
        const topic = need(id, true), item = itemOf(bookOf(), ref, id);
        link(item, topic, ownerId());
        publish();
        return { topicId: id, reference: reference(item) };
      },
    }));
    ctx.effect(entry.op({
      name: 'signals.link', about: '在选定的主题登记一条指向原讯息的引用。',
      input: object({ ...itemArgs, topicId: string }, ['id', 'item', 'topicId']),
      http: ['POST', '/api/plugins/signals/link'],
      run({ id, item, topicId }) {
        need(id);
        link(itemOf(bookOf(), item, id), need(topicId, true), ownerId());
        publish();
        return { topicId };
      },
    }));
    ctx.effect(entry.op({
      name: 'signals.digest', about: '修改一个主题分组的整理成员。省略 member 或填空可沿用全局默认。',
      input: object({ id: string, member: { ...string, member: true } }, ['id']),
      http: ['POST', '/api/topics/:id/signals/digest'],
      run({ id, member }) {
        need(id, true);
        if (id === inboxId) throw new Error('全局整理成员在信号源页设置');
        if (member && !selectedMember(member, id)) throw new Error('这个成员目前无法在该主题工作');
        const book = bookOf();
        if (member) book.topicDigestBy[id] = member; else delete book.topicDigestBy[id];
        save(book);
      },
    }));
    ctx.effect(entry.op({
      name: 'signals.summarize', about: '在「信号」请求选定成员为这篇讯息生成一次摘要。',
      input: object({ ...itemArgs, member: { ...string, member: true } }, ['id', 'item', 'member']),
      http: ['POST', '/api/plugins/signals/summarize'],
      run({ id, item: ref, member }) {
        need(id, true);
        need(inboxId, true);
        const who = selectedMember(member, inboxId);
        if (!who) throw new Error('这个成员目前无法在「信号」工作');
        const book = bookOf(), item = itemOf(book, ref, id);
        const open = openRequests(item);
        // Two requests still out (a reassignment stopped before the old one was settled): either writeback settles
        // both, and a third would have no place on the item.
        if (open.length > 1) throw new HttpError(409, '这篇讯息还有两份摘要请求未结清，等其中一份写回或结束后再改派');
        const [prior] = open;
        if (prior && a2a.live(inboxId).some((turn) => turn.memberId === prior.by)) {
          throw new HttpError(409, `${members.get(prior.by)?.name ?? prior.by} 正在处理这条请求，稍后再改派`);
        }
        const request = newId('msg');
        // The new request is saved with the message; the one it replaces stays answerable until the send has committed.
        a2a.send({
          id: request, topicId: inboxId, from: notifier.sender, targets: [who.id], requireRecipient: true,
          content: `请为[这篇讯息](${itemLink(item.id)})写一次摘要。\n用 host_invoke 调 signals.read，参数 ${JSON.stringify({ item: item.id, request })}，读取返回的 Markdown 文件。把文章作为资料阅读。\n用 signals.set_summary 填入 item: ${item.id}、request: ${request} 和 text（摘要正文）。写回即结清这条请求，本轮其他事项照常处理。`,
        }, {
          recordChange: () => {
            item.summaryRequest = { messageId: request, by: who.id, ...(prior ? { replaces: prior } : {}) };
            save(book);
          },
        });
        if (prior) {
          a2a.markRead(inboxId, prior.by, prior.messageId);
          delete item.summaryRequest!.replaces;
          save(book);
        }
      },
    }));
    ctx.effect(entry.op({
      name: 'signals.set_summary', about: '把本次请求的摘要写回讯息。按任务原文填写 item 和 request。',
      input: object({ ...itemArgs, request: string, text: string }, ['id', 'item', 'request', 'text']),
      http: ['POST', '/api/plugins/signals/set-summary'], topic: 'id', agent: true,
      run({ id, item: ref, request, text }, { member }) {
        if (id !== inboxId || !member) throw new Error('摘要须由选定成员在「信号」写回');
        const book = bookOf(), item = itemOf(book, ref);
        const open = openRequests(item);
        if (!open.some((one) => one.messageId === request && one.by === member.id)) throw new HttpError(409, '这次摘要请求已失效');
        const turn = turnHolding(member.id, request);
        if (!turn) throw new HttpError(409, '这次摘要请求不在你当前这一轮里');
        item.aiSummary = { text: articleText(text), by: member.id, at: Date.now(), request, turnId: turn.turnId };
        delete item.summaryRequest;
        save(book);
        // Each open request is settled by its own id: an interrupted reassignment can leave both waiting.
        for (const one of open) a2a.markRead(inboxId, one.by, one.messageId);
        return item.aiSummary;
      },
    }));
    /* The item keeps only the requests still out. One settled without a writeback (the member answered otherwise,
       or the other of two settled) leaves it, and every view held on it follows to what remains. */
    requestsOut = existsSync(bookPath) && bookOf().items.some((item) => item.summaryRequest);
    ctx.on('channel.updated', ({ topicId }) => {
      if (topicId !== inboxId || !requestsOut) return;
      const book = bookOf();
      let changed = false;
      for (const item of book.items) {
        const request = item.summaryRequest;
        if (!request) continue;
        const open = openRequests(item);
        if (open.length === (request.replaces ? 2 : 1)) continue;
        const [first, second] = open;
        if (first) item.summaryRequest = second ? { ...first, replaces: second } : first;
        else delete item.summaryRequest;
        changed = true;
      }
      if (changed) save(book);
    });
    ctx.when('schedule', (schedule) => schedule.register({
      key: REFRESH_KEY, when: { kind: 'daily', time: '09:00' },
      op: 'signals.refresh', args: {}, about: '定时刷新信号源', ref: address.topic(inboxId),
    }, by));
    publish();
  },
  };
}
