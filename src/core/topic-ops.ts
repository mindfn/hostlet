import { elsewhere } from './address.ts';
import { topicOrder } from './topic-index.ts';
import type { Ctx } from '../runtime/runtime.ts';
import { HttpError, type Op } from './entry.ts';
import { ltext } from './i18n.ts';
import { OWNER_ID } from './members.ts';
import { stripMentionMarks } from './mentions.ts';
import { array, check, object, type Schema } from './ops.ts';
import { blockText, topicText } from '../sdk/topic-text.ts';
import { Phase } from '../sdk/hooks.ts';
import type { OptionEdit } from './topic-options.ts';
import { topicOwnership, createTopicCapsContext, createTopicContext, draftRefSchema, refKey, requireTopic, SUMMARY_MAX_CHARS, topicCreateIdSchema, type TopicAbout, type TreeChange } from './topics.ts';
import { dirRefSchema as dirRef, isDirRef, isTopicRef, TOPIC_TARGET, topicRefSchema as topicRef, topicSchema } from './types.ts';
import type { Topic, TopicRef, TopicRefInput, TopicRouting, TopicView } from './types.ts';

/** Where a topic sits when it is under none. */
const ROOT = 'root';

declare module '../runtime/runtime.ts' {
  interface Events {
    /** The latest member tidy of a topic. Every committed change remains in the tree log. */
    'topic.tidied': { change: TreeChange; gained?: string[]; lost?: string[] };
    /** A plugin's contribution to what topics can do changed (its sources, its servers). Topics read their caps again. */
    'topic.capsChanged': Record<string, never>;
  }
}

const stringValue = { type: 'string' } as const;
const numberValue = { type: 'number' } as const;
const booleanValue = { type: 'boolean' } as const;
const fields = topicSchema.properties;
const { archivedAt, view: topicView } = fields;
const membersInput = {
  ...array({ type: 'string', member: true }), description: '在这个主题里干活的成员。空数组表示所有成员。',
} as const;
const routingInput = {
  oneOf: [
    fields.routing.oneOf[0],
    object({
      mode: fields.routing.oneOf[1].properties.mode,
      target: { type: 'string', description: `成员编号或 @ 名；填 ${TOPIC_TARGET} 是只发进频道、不叫醒谁` },
    }, ['mode', 'target']),
  ],
  description: `机主在这里没点名、也不是回复时发给谁：{ mode: 'recent' } 跟最近交谈的成员（没有就交全局默认成员），{ mode: 'fix', target } 固定交给 target`,
} as const;
const editableTopic = {
  title: fields.title, parentId: fields.parentId, tags: fields.tags, refs: fields.refs,
  order: { type: ['number', 'null'] as const }, caps: fields.caps,
  view: topicView,
  // The tree log uses null for absent values, and undo restores them.
  members: { ...fields.members, type: ['array', 'null'] },
  routing: { oneOf: [...fields.routing.oneOf, { type: 'null' }] }, visibility: { type: ['string', 'null'], enum: ['all', 'local', null] },
  archivedAt, deletedAt: fields.deletedAt,
} as const;
export const topicOutput = { ...topicSchema, properties: { ...fields, ...editableTopic, order: fields.order } };
const topicGetOutput = object(
  { ...topicOutput.properties, summaryVersion: stringValue },
  [...topicOutput.required, 'summaryVersion'],
);
const topicListOutput = array(object({ ...topicOutput.properties, unreadCount: { type: 'integer' } }, [...topicOutput.required, 'unreadCount']));

const topicName = { id: stringValue, title: stringValue };
const topicLink = object({ topicId: stringValue, title: stringValue, path: stringValue, summary: stringValue, archivedAt, note: stringValue },
  ['topicId', 'title', 'path', 'summary', 'archivedAt']);
const topicAboutOutput = object({
  topic: topicOutput, path: array(object(topicName, ['id', 'title'])),
  level: { type: 'integer' }, maxDepth: numberValue, summary: stringValue, summaryVersion: stringValue,
  above: array(object({ ...topicName, dir: stringValue, summary: stringValue, archivedAt }, ['id', 'title', 'dir', 'summary', 'archivedAt'])),
  children: array(object(topicName, ['id', 'title'])),
  refs: array(dirRef),
  topicRefs: array(topicLink), referencedBy: array(topicLink),
}, ['topic', 'path', 'level', 'maxDepth', 'summary', 'summaryVersion', 'above', 'children', 'refs', 'topicRefs', 'referencedBy']);

const topicCapsOutput = array(object({
  id: stringValue, title: stringValue, about: stringValue, group: stringValue, default: booleanValue,
  on: booleanValue, own: { type: ['boolean', 'null'] }, blockedByPlugin: booleanValue,
  labels: array(stringValue), installed: booleanValue,
  enable: object({ op: stringValue, args: { type: 'object', additionalProperties: true } }, ['op', 'args']),
}, ['id', 'title', 'group', 'default', 'on', 'own']));
const orderAnchorSchema = object({
  parentId: fields.parentId, beforeId: fields.parentId, afterId: fields.parentId,
}, ['parentId', 'beforeId', 'afterId']);
const treeLogOutput = array(object({
  id: stringValue, at: numberValue, by: stringValue, topicId: stringValue,
  before: object(editableTopic), after: object(editableTopic), affected: array(stringValue),
  beforeAnchor: orderAnchorSchema,
}, ['id', 'at', 'by', 'topicId', 'before', 'after']));
const SUMMARY_SOFT_CHARS = 1500;
const okOutput = object({ ok: { type: 'boolean', enum: [true] } }, ['ok']);
const summarySetOutput = object({
  ok: { type: 'boolean', enum: [true] },
  summaryVersion: { type: 'string', description: '保存后摘要的内容哈希版本' },
  warning: { type: 'string', description: '超过建议字数上限时的提醒；摘要仍已保存' },
}, ['ok', 'summaryVersion']);

/**
 * The tree of topics as operations: what the console does to it and what members do to it are these, each
 * declared once. A member does them to the topic it is in (or one under it, where that is said); the five it uses
 * most are tools of the group `topics` as well.
 */
export function topicOps(ctx: Ctx): void {
  const entry = ctx.get('entry');
  const topics = ctx.get('topics');
  const config = ctx.get('config');
  const op = <const I extends Schema>(decl: Op<I>) => ctx.effect(entry.op(decl));
  const topicId = { type: 'string', description: '主题编号' } as const;
  op({ name: 'channel.drafts', about: '列出所有主题未发送的草稿。', http: ['GET', '/api/drafts'], run: () => topics.drafts() });
  op({
    name: 'channel.drafts_topic', about: '列出一个主题下未发送的草稿（至多一条）。',
    input: object({ id: topicId }, ['id']), http: ['GET', '/api/topics/:id/drafts'], run: ({ id }) => topics.draftsOf(requireTopic(topics, id).id),
  });
  op({
    name: 'channel.draft', about: '读取一个主题的草稿、发送目标、引用和版本号。',
    input: object({ id: topicId }, ['id']),
    http: ['GET', '/api/topics/:id/draft'], run: ({ id }) => topics.draft(requireTopic(topics, id).id),
  });
  op({
    name: 'channel.draft_save', about: '按版本号保存一个主题的草稿、发送目标和引用，版本不同时返回已存的内容。',
    input: object({
      id: topicId,
      revision: { type: 'integer', minimum: 0 },
      text: { type: 'string' },
      replyTo: { type: ['string', 'null'] as const, description: '楼内回复目标消息编号' },
      quote: { type: ['string', 'null'] as const, description: '主线显式引用目标消息编号' },
      refs: array(draftRefSchema),
    }, ['id', 'revision']),
    http: ['PUT', '/api/topics/:id/draft'],
    run: ({ id, revision, text = '', replyTo = null, quote = null, refs = [] }) =>
      topics.saveDraft(requireTopic(topics, id).id, revision, text, { replyTo, quote, refs }),
  });
  op({
    name: 'channel.draft_clear', about: '清空一个主题的草稿。',
    input: object({ id: topicId }, ['id']),
    http: ['DELETE', '/api/topics/:id/draft'], run: ({ id }) => { topics.clearDraft(requireTopic(topics, id).id); },
  });

  const tool = (name: string, eager = false) => ({ server: 'hostlet', name, ...(eager ? { eager: true } : {}) });
  ctx.effect(entry.group('topics', '主题树、归档与垃圾桶，摘要、引用、能力开关、改动记录和撤销'));

  const need = (id: string): Topic => {
    const found = topics.get(id);
    if (!found || found.deletedAt !== null) throw new HttpError(404, `没有这个主题：${id}`);
    return found;
  };
  const pathText = (id: string) => topics.place(id).map((t) => t.title).join(' › ');
  const topicLabel = (id: string) => {
    const topic = topics.get(id);
    return topic ? `「${topic.title}」（${id}）` : id;
  };
  const nameOf = (id: string) => ctx.get('members').get(id)?.name ?? id;
  const resolveRouting = (routing: TopicRouting | undefined, topicId?: string): TopicRouting | undefined => {
    if (routing === undefined) return;
    // Validate the selected branch of the tagged union before resolving its target.
    const problem = check(routingInput.oneOf[routing?.mode === 'fix' ? 1 : 0], routing, 'routing');
    if (problem) throw new HttpError(400, problem);
    if (routing.mode !== 'fix' || routing.target === TOPIC_TARGET) return routing;
    const members = ctx.get('members');
    return { mode: 'fix', target: members.requireId(routing.target, topicId ? members.participants(topicId) : undefined) };
  };
  const parentOf = (value: string | null | undefined): string | null | undefined => (value === undefined ? undefined : value === null || value === ROOT || value === '' ? null : value);
  const cleanCapText = (value: string) => value.replace(/\s+/g, ' ').trim();
  const normalizeCapText = (value: string) => cleanCapText(value).normalize('NFKC');
  const foldCapText = (value: string) => normalizeCapText(value).toUpperCase();
  const capMatches = (cap: Awaited<ReturnType<typeof topics.pluginCaps>>[number], query: string) => {
    const text = foldCapText([cap.id, cap.title, cap.about, cap.group, ...(cap.labels ?? [])].filter(Boolean).join('\n'));
    return foldCapText(query).split(' ').every((term) => text.includes(term));
  };
  const capsOf = async (id: string, query?: string) => {
    const topic = topics.get(id);
    if (!topic) return [];
    const capsCtx = createTopicCapsContext(topic, query);
    await ctx.runtime.runPipeline(Phase.TOPIC_CAPS, capsCtx);
    const contributed = capsCtx.caps.filter((cap) => !cap.id.startsWith('plugin:'));
    const caps = [...new Map([...contributed, ...topics.pluginCaps()].map((cap) => [cap.id, cap])).values()];
    return query ? caps.filter((cap) => capMatches(cap, query)) : caps;
  };
  const capOn = (id: string, cap: Awaited<ReturnType<typeof capsOf>>[number]) =>
    !cap.blockedByPlugin && topics.uses(id, cap.id, cap.default);
  const enableOf = (cap: Awaited<ReturnType<typeof capsOf>>[number]) => cap.enable
    ?? (!cap.blockedByPlugin ? { op: 'topics.cap_set', args: { id: cap.id, on: true } } : undefined);
  /** A topic's capabilities as GET /api/topics/:id/caps lists them: each one, whether it is on, and its own word. */
  const capRows = async (id: string) => {
    const found = topics.get(id);
    if (!found || found.deletedAt !== null) return [];
    return (await capsOf(id)).map((cap) => {
      const { labels: _labels, installed: _installed, enable: _enable, ...base } = cap;
      return { ...base, on: capOn(id, cap), own: found.caps[cap.id] ?? null };
    });
  };
  /* What the console shows of a topic beyond the topic itself, pushed per topic in the queries' shape: its overview
     (path, summaries, children, directories, links) and its capabilities, and the trash. Any topic change can move
     another topic's overview (a child renamed, an ancestor's summary), so each topic a console holds is checked again;
     an unchanged one is not sent. */
  const push = ctx.get('push');
  const aboutPush = push.scoped<TopicAbout>('topic.about', {
    scope: 'topic',
    list: (id) => { const found = topics.get(id); return found && found.deletedAt === null ? [topics.describe(id)] : []; },
  });
  const capsPush = push.scoped('topic.caps', { list: capRows });
  /** What can be done on a topic now; no list when nothing is held back. */
  const opsOf = (topic: Topic) => {
    if (elsewhere(topic.id)) return entry.remoteOps(topic.id)!;
    const kept = (op: Op) => op.http[0] === 'GET' || op.archived;
    return { ops: topic.archivedAt === null ? null : entry.ops().ops.filter(kept).map(({ name }) => name), reachable: true };
  };
  const opsPush = push.scoped('topic.ops', {
    byTopic: false,   /* the tree shows it of topics that are not open */
    list: (id) => { const found = topics.get(id); return found && found.deletedAt === null ? [opsOf(found)] : []; },
  });
  ctx.on('topic.remote_changed', ({ topicId }) => opsPush.sync((id) => id === topicId));
  ctx.on('plugin.changed', () => opsPush.sync());
  const trashPush = push.collection('trash', { list: () => topics.trash(), key: (item) => item.id });
  /* An overview follows every update of a topic on its path; capabilities only a switch, a move or a reference
     change; the trash only topics going in or out of it. */
  ctx.on('topic.updated', ({ topic, capsChanged, tree, refsBefore, trashChanged }) => {
    aboutPush.sync();
    opsPush.sync((id) => id === topic.id);
    if (capsChanged?.length || tree || refsBefore) capsPush.sync();
    if (trashChanged?.length || topic.deletedAt != null) trashPush.sync();
  });
  ctx.on('topic.purged', () => trashPush.sync());
  /* A summary.md edited on disk (not through topics.setSummary) moves the overviews that show it. */
  ctx.on('resource.changed', ({ resource }) => { if (/^res:topic\/[^/]+\/summary\.md$/.test(resource)) aboutPush.sync(); });
  for (const event of ['plugin.changed', 'config.changed', 'topic.capsChanged'] as const) ctx.on(event, () => capsPush.sync());
  ctx.on('config.changed', ({ scope, key }) => {
    if (scope !== 'settings') return;
    if (!key || key === 'topics.trashKeepDays') trashPush.sync();   /* how long the trash keeps them */
    if (!key || key === 'topics.maxDepth') aboutPush.sync();
  });
  /** What a topic has from where it sits in the tree: the directories it can work in and the capabilities that are on. */
  const given = async (id: string) => new Map([
    ...topics.refsOf(id).map((ref) => [`dir:${ref.path}`, `目录 ${ref.path}`] as const),
    ...(await capsOf(id)).filter((cap) => capOn(id, cap)).map((cap) => [cap.id, `${cap.group} ${cap.title}`] as const),
  ]);
  const only = (a: Map<string, string>, b: Map<string, string>) =>
    [...a].filter(([key]) => !b.has(key)).map(([, label]) => label);
  const shortText = (text: string) => {
    const clean = cleanCapText(text);
    return [...clean].length > 80 ? [...clean].slice(0, 79).join('') + '…' : clean;
  };
  const capText = (cap: Awaited<ReturnType<typeof capsOf>>[number]) =>
    shortText(cap.labels?.length ? `${cap.title}(${cap.labels.join('/')})` : cap.title);
  const disabledText = async (id: string) => {
    const caps = (await capsOf(id)).filter((cap) => cap.installed !== false && !cap.blockedByPlugin && !capOn(id, cap));
    if (!caps.length) return undefined;
    const first = caps.find((cap) => enableOf(cap));
    const action = first && enableOf(first);
    const querySource = normalizeCapText(first?.title || first?.id || '');
    const queryText = (query: string) => `；查找 topics.caps({query:${JSON.stringify(query)}})`;
    const actionText = action ? `，启用 ${action.op}(${JSON.stringify(action.args)})` : '';
    const remainingText = (remaining: number) => remaining ? `、另有 ${remaining} 项` : '';
    const firstQuery = [...querySource][0] ?? '';
    const firstItem = `已装未启用：${capText(caps[0]!)}`;
    const withAction = !!action && [...`${firstItem}${remainingText(caps.length - 1)}${queryText(firstQuery)}${actionText}`].length <= 360;
    let text = '已装未启用：';
    let included = 0;
    for (const cap of caps) {
      const candidate = `${text}${included ? '、' : ''}${capText(cap)}`;
      const suffix = `${remainingText(caps.length - included - 1)}${queryText(firstQuery)}${withAction ? actionText : ''}`;
      if ([...`${candidate}${suffix}`].length > 360) break;
      text = candidate;
      included++;
    }
    const tail = remainingText(caps.length - included);
    const budget = 360 - [...`${text}${tail}${withAction ? actionText : ''}`].length;
    const chars = [...querySource];
    let low = 0;
    let high = chars.length;
    while (low < high) {
      const mid = Math.ceil((low + high) / 2);
      if ([...queryText(chars.slice(0, mid).join(''))].length <= budget) low = mid;
      else high = mid - 1;
    }
    const query = chars.slice(0, low).join('');
    return `${text}${tail}${queryText(query)}${withAction ? actionText : ''}`;
  };
  ctx.use({
    phase: Phase.TOPIC_CONTEXT,
    order: -20,
    async handle(topicCtx) {
      if (!topicCtx.opening) return;
      const text = await disabledText(topicCtx.topicId);
      if (text) topicCtx.appendBlock(text);
    },
    get: () => ({
      title: '本主题已装未启用的能力提示与启用入口',
      when: '新会话首轮，且存在已装未启用能力时',
    }),
  });
  const lastTidy = new WeakMap<Topic, string>();
  const tidied = (topic: Topic, change: TreeChange, had?: Map<string, string>) => {
    // Remember the commit before any asynchronous capability lookup can let a later write pass it.
    lastTidy.set(topic, change.id);
    if (!had) return ctx.runtime.emit('topic.tidied', { change });
    return given(topic.id).then((has) => {
      if (lastTidy.get(topic) !== change.id) return;
      ctx.runtime.emit('topic.tidied', { change, gained: only(has, had), lost: only(had, has) });
    });
  };

  const id = { type: 'string' as const, description: '主题编号' };
  const strings = (description?: string) => ({ type: 'array' as const, items: { type: 'string' as const }, ...(description ? { description } : {}) });
  type RefLists = { refs?: string[]; topicRefs?: string[] };
  const refsFrom = ({ refs, topicRefs }: RefLists, prior: TopicRef[] = []): TopicRefInput[] => {
    const notes = new Map(prior.map((ref) => [refKey(ref), ref.note]));
    const withNote = (ref: TopicRefInput): TopicRefInput => ({ ...ref, note: notes.get(refKey(ref)) });
    return [
      ...(refs ? refs.map((path) => withNote({ path })) : prior.filter(isDirRef)),
      ...(topicRefs ? topicRefs.map((topicId) => withNote({ topicId })) : prior.filter(isTopicRef)),
    ];
  };

  const navigationCursor = object({ at: numberValue, id: stringValue }, ['at', 'id']);
  const navigationRow = (topic: Topic) => ({
    topic, hasChildren: topic.archivedAt === null && topics.hasActiveChildren(topic.id),
  });
  op({
    name: 'topics.navigation', about: '按父级读取有界的主题子级，或读取归档、标题查找结果和指定主题的祖先。',
    input: object({
      view: { type: 'string', enum: ['tree', 'archive', 'search', 'recent', 'lookup'] as const },
      parents: array(object({ id: stringValue, cursor: navigationCursor }, ['id'])),
      cursor: navigationCursor, q: stringValue, ids: strings(),
    }),
    http: ['POST', '/api/topics/navigation'], maxBody: 64 * 1024,
    run({ view = 'tree', parents, cursor, q = '', ids = [] }) {
      const version = { ...topics.status.version(), treeVersion: topics.treeVersion() };
      if (view === 'lookup') {
        const found = new Map<string, Topic>();
        for (const id of new Set(ids)) for (const topic of topics.place(id)) found.set(topic.id, topic);
        return { ...version, items: [...found.values()].map(navigationRow) };
      }
      const wanted = parents ?? [{ id: '', cursor }];
      if (wanted.length > 64) throw new HttpError(400, '一次最多读取 64 个父级');
      const pages = wanted.map(({ id, cursor }) => {
        const key = cursor ? [cursor.at, cursor.id] as const : null;
        const page = topics.page(view, id, q.trim().toLowerCase(), key && [...key], 81);
        const items = page.slice(0, 80).map(navigationRow);
        const last = page.length > 80 && items.at(-1);
        const next = last ? topicOrder(last.topic, view) : null;
        return { parent: id, items, next: next && { at: next[0], id: next[1] } };
      });
      const ancestors = new Map<string, Topic>();
      if (view !== 'tree') {
        for (const page of pages) for (const row of page.items) {
          for (const topic of topics.place(row.topic.id).slice(0, -1)) ancestors.set(topic.id, topic);
        }
      }
      return { ...version, pages, ancestors: [...ancestors.values()].map(navigationRow),
        ...(view === 'tree' && wanted.some(({ id }) => !id) ? topics.navigationCounts() : {}) };
    },
  });
  op({
    name: 'topics.status', about: '读取主题路径及当前读者的稀疏状态快照。',
    http: ['GET', '/api/topics/status'], run: () => topics.status.snapshot(),
  });
  op({
    name: 'topics.list', workload: 'local', about: '查看主题树，列出每个主题的标题、编号、标签和摘要第一行。默认整棵树；可用 rootId 只看某一个主题的子树、depth 限制往下几层、includeArchived 决定是否列出已归档。',
    input: object({
      rootId: { type: 'string', description: '只看这个主题及其下面的子树（主题编号）' },
      depth: { type: 'integer', minimum: 0, description: '从 rootId（省略时从顶层）往下列几层；0 只列锚点本身' },
      includeArchived: { type: 'boolean', description: '是否列出已归档主题，默认列出' },
    }),
    output: topicListOutput, sdk: true,
    http: ['GET', '/api/topics'], agent: true, tool: tool('topic_tree'),
    run({ rootId, depth, includeArchived = true }: { rootId?: string; depth?: number; includeArchived?: boolean }) {
      if (rootId !== undefined) need(rootId);
      const unread = topics.status.values('unread');
      const all = topics.list();
      const anchor = rootId ?? null;
      const included = new Set<string>();
      if (anchor !== null) included.add(anchor);
      const walk = (parent: string | null, distance: number) => {
        if (depth !== undefined && distance > depth) return;
        for (const topic of all) {
          if (topic.parentId !== parent) continue;
          included.add(topic.id);
          walk(topic.id, distance + 1);
        }
      };
      walk(anchor, anchor === null ? 0 : 1);
      return all
        .filter((topic) => included.has(topic.id) && (includeArchived || topic.archivedAt === null))
        .map((topic) => ({ ...topic, unreadCount: (unread.get(topic.id) as number | undefined) ?? 0 }));
    },
    text(all: Topic[], { rootId }: { rootId?: string }) {
      const lines: string[] = [];
      const row = (t: Topic, label: string) => {
        const summary = topics.summary(t.id).split(/\r?\n/)[0]!.slice(0, 120);
        return `- ${label}（${t.id}）${t.tags.length ? ` #${t.tags.join(' #')}` : ''}${summary ? ` — ${summary}` : ''}`;
      };
      const active = all.filter((t) => t.archivedAt === null);
      const posOf = (t: Topic) => t.order ?? t.createdAt;
      const walk = (parent: string | null, depth: number) => active.filter((t) => t.parentId === parent)
        .sort((a, b) => (posOf(a) - posOf(b)) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
        .forEach((t) => {
        lines.push('  '.repeat(depth) + row(t, t.title));
        walk(t.id, depth + 1);
      });
      if (rootId === undefined) {
        walk(null, 0);
      } else {
        const root = active.find((t) => t.id === rootId);
        if (root) {
          lines.push(row(root, root.title));
          walk(rootId, 1);
        }
      }
      const archived = all.filter((t) => t.archivedAt !== null);
      if (archived.length) lines.push('已归档', ...archived.map((t) => row(t, pathText(t.id))));
      return lines.join('\n') || '（树上还没有主题）';
    },
  });
  op({
    name: 'topics.create', about: '开一个新主题。summary 是它的第一份摘要：它是干嘛的、要做成什么。',
    input: object({
      id: topicCreateIdSchema,
      title: { type: 'string' }, parentId: { type: 'string', description: `放在哪个主题下面（主题编号）；填 ${ROOT} 是顶层` },
      refs: strings('它用到的、在别处的目录'), topicRefs: strings('它引用的其他主题编号'),
      tags: strings(), summary: { type: 'string', description: '主题的用途和期望交付，作为第一份摘要' },
      members: membersInput, routing: routingInput,
    }),
    output: topicOutput, sdk: true,
    http: ['POST', '/api/topics'], agent: true, topic: 'parentId', reach: 'any', tool: tool('topic_create'),
    run(args, caller) {
      // A person may start one from a sentence, with no title yet; a member opens one for something it can name.
      if (caller.member && !args.title?.trim()) throw new Error('要给新主题一个标题（title）');
      return topics.create({
        id: args.id, members: args.members, routing: resolveRouting(args.routing, args.id),
        title: args.title, summary: args.summary, parentId: parentOf(args.parentId) ?? null, tags: args.tags, refs: refsFrom(args),
      }, caller.member?.id);
    },
    text: (made: Topic) => `已开主题「${pathText(made.id)}」，编号 ${made.id}。`,
  });
  op({
    name: 'topics.get', workload: 'local', about: '一个主题本身：标题、在谁下面、标签、引用的目录、谁在里面干活、主题目录和当前摘要版本。',
    input: object({ id }, ['id']), output: topicGetOutput, sdk: true,
    http: ['GET', '/api/topics/:id'], agent: true, topic: 'id', reach: 'any',
    run: (args: { id: string }) => {
      const topic = need(args.id);
      return { ...topic, summaryVersion: topics.summaryVersion(topic.id) };
    },
  });
  // The console resolves draft choices without exposing private values through topics.get.
  op({
    name: 'topics.options', about: '按目标主题和编辑草稿解析适用的设置分组与选项。',
    input: object({
      id, title: stringValue, tags: strings(), members: membersInput, parentId: { type: ['string', 'null'] },
      routing: routingInput, visibility: fields.visibility,
    }, ['id']),
    http: ['POST', '/api/topics/:id/options'],
    run({ id, members, parentId, title, routing, ...draft }, caller) {
      if (caller.member) throw new HttpError(403, '仅供本机设置使用');
      const topic = need(id);
      const parent = parentOf(parentId);
      return topicOwnership(topics).optionForm({
        ...topic, ...draft, ...(title?.trim() ? { title: title.trim() } : {}),
        ...(members !== undefined ? { members: [...new Set(members)] } : {}),
        ...(parent !== undefined ? { parentId: parent } : {}), ...(routing ? { routing: resolveRouting(routing, id) } : {}),
      }, ctx.runtime.has('i18n') ? ctx.get('i18n').lang() : 'zh');
    },
  });
  op({
    name: 'topics.ops', about: '在一个主题上现在能做哪些操作。ops 为 null 表示不限；已归档的主题只能浏览、取消归档和删除；在另一台宿主上的主题看对方开放了哪些，reachable 为 false 表示现在连不上对方。',
    input: object({ id }, ['id']),
    output: object({ ops: { type: ['array', 'null'], items: stringValue }, reachable: { type: 'boolean' } }, ['ops', 'reachable']),
    http: ['GET', '/api/topics/:id/ops'], agent: true, topic: 'id', reach: 'any',
    run: async ({ id: which }) => (await opsPush.read(need(which).id))[0]!,
  });
  op({
    name: 'topics.update', about: '增量修改主题的标题、父主题、同级顺序、标签、引用的目录、成员、投递策略（routing）、默认可见性和视图布局（view）；省略的字段保留原值，可清空字段传 null，移动时子主题随行且落在目标父级末尾。',
    input: object({
      id, title: { type: 'string' }, parentId: { type: ['string', 'null'], scope: 'host', description: `放在哪个主题下面（主题编号），任何主题都行；填 ${ROOT} 或 null 是顶层（自动放在末尾，不能与 beforeId/afterId 同传）` },
      beforeId: { type: 'string', scope: 'host', description: '同级排序：把主题放到这个同级主题之前（不能与 parentId 或 afterId 同传）' },
      afterId: { type: 'string', scope: 'host', description: '同级排序：把主题放到这个同级主题之后（不能与 parentId 或 beforeId 同传）' },
      tags: { ...strings(), scope: 'host' },
      refs: strings('整份替换这个主题自己引用的目录'), topicRefs: strings('整份替换这个主题自己引用的主题编号'),
      members: { ...membersInput, type: ['array', 'null'], description: '在这个主题里干活的成员。null 或空数组表示所有成员' },
      options: { type: 'object', additionalProperties: { type: 'object', additionalProperties: true }, description: '按插件编号分组的主题选项改动，省略保留，单键 null 清除。' },
      optionVersions: { type: 'object', additionalProperties: { type: 'integer' }, description: '各改动组编辑时的版本。' },
      routing: routingInput,
      visibility: { type: 'string', enum: ['all', 'local'], description: '主题里有外部成员时，只发给本机成员的消息默认谁看得到：all 公开，local 仅本机' },
      view: {
        type: ['object', 'null'] as const, scope: 'host',
        description: '主题的呈现视图（如 { main: "files", panel: "chat" }）；传 null 恢复默认对话视图。',
        properties: {
          main: { type: 'string' as const },
          panel: { type: 'string' as const },
          tabs: strings(),
          preset: { type: 'string' as const },
          args: { type: 'object' as const },
        },
      },
    }, ['id']),
    output: topicOutput, sdk: true,
    scope: 'topic', http: ['PATCH', '/api/topics/:id'], agent: true, topic: 'id', reach: 'below', tool: tool('topic_update'),
    approval: ({ id, parentId }) => {
      const parent = parentOf(parentId);
      return {
        title: '修改主题', target: topicLabel(id),
        ...(parent !== undefined ? { impact: `将主题放到${parent ? topicLabel(parent) + '下' : '顶层'}。移动时子主题随行，继承的引用和能力可能改变` } : {}),
      };
    },
    async run({ id: which, title, parentId, beforeId, afterId, refs, topicRefs, members, routing, options, optionVersions, ...rest }: { id: string; title?: string; parentId?: string | null; beforeId?: string; afterId?: string; tags?: string[]; members?: string[] | null; routing?: TopicRouting; visibility?: 'all' | 'local'; view?: TopicView | null } & RefLists & OptionEdit, caller) {
      const found = need(which);
      const parent = parentOf(parentId);
      const by = caller.member?.id;
      const had = by && parent !== undefined && parent !== found.parentId ? await given(found.id) : undefined;
      const { topic, change } = topicOwnership(topics).edit(found.id, {
        ...rest,
        ...(beforeId !== undefined ? { beforeId } : {}),
        ...(afterId !== undefined ? { afterId } : {}),
        ...(members !== undefined ? { members: members ?? [] } : {}),
        routing: resolveRouting(routing ?? undefined, found.id),
        ...(title?.trim() ? { title } : {}), ...(parent !== undefined ? { parentId: parent } : {}),
        ...(refs || topicRefs ? { refs: refsFrom({ refs, topicRefs }, found.refs) } : {}),
      }, by, { options, optionVersions });
      if (had && change?.after.parentId !== undefined) await tidied(topic, change, had);
      return topic;
    },
    text: (changed: Topic) => `已改：「${pathText(changed.id)}」。`,
  });
  for (const [name, label, about] of [
    ['archive', '归档', '归档一个主题和它下面活跃的主题。归档后可以浏览，宿主停止其中的回合、实例和后台任务。'],
    ['unarchive', '取消归档', '将主题和它下面同批归档的主题恢复为活跃。上级主题仍归档时须先恢复上级。'],
  ] as const) {
    op({
      name: `topics.${name}`, about,
      output: topicOutput, sdk: true,
      input: object({ id }, ['id']), scope: 'topic', http: ['POST', `/api/topics/:id/${name}`], agent: true, topic: 'id', reach: 'below', named: true,
      ...(name === 'unarchive' ? { archived: true } : {}),
      targets: name === 'archive' ? ({ id }) => topics.archiveTargets(id).map((topic) => topic.id) : undefined,
      approval: ({ id }) => {
        const below = name === 'archive' ? topics.archiveTargets(id).slice(1) : [];
        return {
          title: `${label}主题`, target: topicLabel(id),
          impact: name === 'archive'
            ? ['停止归档主题中的回合、实例和后台任务', below.length && `同时归档：${below.map((topic) => topicLabel(topic.id)).join('、')}`].filter(Boolean).join('\n')
            : '将主题和同批归档的子主题恢复为活跃',
        };
      },
      run({ id }: { id: string }, caller) {
        const found = need(id);
        const change = topics[name](id, caller.member?.id);
        if (change && caller.member) tidied(found, change);
        return found;
      },
      text: (topic: Topic) => `已${label}：「${pathText(topic.id)}」。`,
    });
  }
  op({
    name: 'topics.remove', about: '把主题及其子主题移入垃圾桶。主题已在垃圾桶时重复执行也成功。可以在垃圾桶恢复，也可以用 topics.undo 撤销本批删除。',
    input: object({ id }, ['id']),
    output: object({ ...topicName, under: { type: 'integer' }, alreadyTrashed: { type: 'boolean', enum: [true] } }, ['id', 'title', 'under']), sdk: true,
    archived: true, http: ['DELETE', '/api/topics/:id'], agent: true, topic: 'id', reach: 'below', named: true,
    approval: ({ id }) => ({
      title: '删除主题', target: topicLabel(id),
      impact: '将主题移入垃圾桶，可从垃圾桶恢复',
      risk: '全部子主题会一并移入垃圾桶，相关回合、实例和后台任务将停止',
    }),
    run({ id }, caller) {
      const found = topics.get(id);
      if (!found) throw new HttpError(404, `没有这个主题：${id}`);
      const { title } = found;
      if (found.deletedAt !== null) return { id, title, under: 0, alreadyTrashed: true };
      const change = topics.remove(id, caller.member?.id);
      const under = change.affected!.length - 1;
      if (caller.member) tidied(found, change);
      return { id, title, under };
    },
    text({ title, under, alreadyTrashed }: { title: string; under: number; alreadyTrashed?: true }) {
      if (alreadyTrashed) return `「${title}」已在垃圾桶。`;
      return `已删掉「${title}」${under ? `和它下面的 ${under} 个主题` : ''}。`;
    },
  });
  op({
    name: 'topics.trash', about: '列出垃圾桶里的主题，含原路径、同批删除的子主题数及到期时间。',
    http: ['GET', '/api/trash'], agent: true, run: () => trashPush.list(),
  });
  op({
    name: 'topics.trash_preview', about: '在垃圾桶里只读预览主题的摘要和最近消息。',
    input: object({ id }, ['id']), http: ['GET', '/api/trash/:id/preview'],
    run({ id }: { id: string }, caller) {
      const topic = topics.get(id);
      if (!topic || topic.deletedAt === null) throw new HttpError(404, '垃圾桶里没有这个主题');
      return {
        id, title: topic.title, summary: topics.summary(id),
        originalPath: topics.place(id, true).map((part) => part.title).join(' › '),
        messages: ctx.get('messages').forMember(caller.member?.id ?? OWNER_ID).page(id, { limit: 20 }).map(({ id, from, createdAt, content }) => ({
          id, createdAt, who: from.kind === 'member' ? nameOf(from.id) : from.id, content: stripMentionMarks(content).slice(0, 4000),
        })),
      };
    },
  });
  op({
    name: 'topics.restore', about: '恢复垃圾桶里的主题及同批删除的后代。原位置不可用时恢复到顶层。',
    input: object({ id }, ['id']), http: ['POST', '/api/trash/:id/restore'], agent: 'approve', topic: 'id', reach: 'any', named: true,
    approval: ({ id }) => ({
      title: '恢复主题', target: topicLabel(id), impact: '一并恢复同批删除的子主题。原位置不可用时放到顶层',
    }),
    run: ({ id }: { id: string }, caller) => topics.restore(id, caller.member?.id),
  });
  op({
    name: 'topics.purge', about: '彻底删除垃圾桶里的一个主题及它在垃圾桶里的后代。此操作无法撤销。',
    input: object({ id }, ['id']), http: ['DELETE', '/api/trash/:id'],
    run: ({ id }: { id: string }) => ({ topicIds: topics.purge(id) }),
  });
  op({
    name: 'topics.empty_trash', about: '彻底删除垃圾桶里的所有主题。此操作无法撤销。',
    http: ['POST', '/api/trash/empty'], run: () => ({ topicIds: topics.emptyTrash() }),
  });
  // What the topics service knows about a topic, the HTTP way out; hooks read the same service in process.
  op({
    name: 'topics.about', about: '一个主题的全部说明：在树上的位置、摘要、上级主题的摘要、子主题、引用的目录、产物和主题目录。',
    input: object({ id }, ['id']),
    output: topicAboutOutput, sdk: true,
    scope: 'topic', http: ['GET', '/api/topics/:id/about'], agent: true, topic: 'id', reach: 'any', tool: tool('topic_about', true),
    run: async (args: { id: string }) => (await aboutPush.read(need(args.id).id))[0]!,
    text: async (about: TopicAbout, { id }: { id: string }) => {
      // Over there it is a topic of its own, so whether it is a remote one is said here.
      if (elsewhere(id)) return topicText({ ...about, topic: { ...about.topic, id } });
      const topicCtx = createTopicContext({ topic: about.topic, opening: false });
      await ctx.runtime.runPipeline(Phase.TOPIC_CONTEXT, topicCtx);
      return topicText(about, topicCtx.blocks.filter((block) => block.section === 'topic').map((block) => blockText(block)));
    },
  });
  op({
    name: 'topics.caps', about: '一个主题可以启用或停用的东西（skill、MCP 服务、工具组和主题能力）：每一项现在开没开（on），和这个主题自己说的（own，没说过是 null，跟着上面的主题）。query 按名称、用途或 labels 过滤，并附 installed 与启用入口；目录中的未安装包也可查到。',
    input: object({ id, query: { type: 'string', description: '可选：能力名、用途关键词或静态 labels；只读过滤并附 installed / enable' } }, ['id']),
    output: topicCapsOutput, sdk: true,
    http: ['GET', '/api/topics/:id/caps'], agent: true, topic: 'id', reach: 'any',
    async run(args: { id: string; query?: string }) {
      const found = need(args.id);
      const query = args.query?.trim() || undefined;
      if (!query) return capsPush.read(found.id);
      const caps = await capsOf(found.id, query);
      return caps.map((cap) => {
        const { labels, installed, enable, ...base } = cap;
        const action = enableOf(cap);
        return {
          ...base, on: capOn(found.id, cap), own: found.caps[cap.id] ?? null,
          ...(query ? {
            ...(labels ? { labels } : {}), installed: installed !== false,
            ...(action ? { enable: action } : {}),
          } : {}),
        };
      });
    },
  });
  op({
    name: 'topics.cap_set', about: '在一个主题里启用或停用一项或多项能力（编号用 topics.caps 里列的），它下面的主题跟着。on 填 null 是收回本主题覆写、恢复跟随上级或默认；省略 id 和 ids 且 on 为 null（或省略）时收回本主题全部能力覆写。',
    input: object({
      topic: id,
      id: { type: 'string', description: '单个能力编号，比如 plugin:travel、skill:review、tools:topics（与 ids 二选一）' },
      ids: strings('批量设置或收回的多个能力编号（与 id 二选一）'),
      on: { type: ['boolean', 'null'] },
    }, ['topic']),
    output: topicOutput, sdk: true,
    http: ['PUT', '/api/topics/:topic/caps'], agent: true, topic: 'topic',
    run(args: { topic: string; id?: string; ids?: string[]; on?: boolean | null }, caller) {
      const found = need(args.topic);
      const clear = args.on === null || args.on === undefined;
      if (args.id !== undefined && args.ids !== undefined) {
        throw new HttpError(400, 'id 和 ids 不能同时提供');
      }
      if (args.id === undefined && args.ids === undefined) {
        if (!clear) throw new HttpError(400, '未指定能力编号时只能传入 on: null 以收回本主题全部设置');
        return topics.update(found.id, { caps: {} }, caller.member?.id);
      }
      const targets = args.ids !== undefined ? [...new Set(args.ids)] : [args.id!];
      if (!targets.length || targets.some((capId) => !capId.trim())) {
        throw new HttpError(400, '能力编号不能为空');
      }
      const allowedPlugins = new Set(topics.pluginCaps().map((cap) => cap.id));
      for (const capId of targets) {
        if (capId.startsWith('plugin:') && !allowedPlugins.has(capId)) {
          throw new HttpError(400, '这个插件没有声明按主题开关');
        }
      }
      const next = { ...found.caps };
      for (const capId of targets) {
        if (clear) delete next[capId];
        else next[capId] = args.on!;
      }
      return topics.update(found.id, { caps: next }, caller.member?.id);
    },
  });
  const refFields = { id, path: { type: 'string' as const, description: '目录的完整路径' }, topicId: id, note: stringValue };
  type RefArgs = { id: string; path?: string; topicId?: string; note?: string };
  const refFrom = ({ path, topicId, note }: RefArgs): TopicRefInput => {
    if (path !== undefined && topicId === undefined) return { path, note };
    if (topicId !== undefined && path === undefined) return { topicId, note };
    throw new Error('请在 path（目录）和 topicId（主题编号）中选填一个');
  };
  op({
    name: 'topics.ref_add', about: '引用一个目录或另一个主题。path 和 topicId 选填一个，note 是备注。只有目录引用会继承给子主题。',
    input: object(refFields, ['id']),
    output: topicOutput, sdk: true,
    scope: 'topic', http: ['POST', '/api/topics/:id/refs'], agent: true, topic: 'id', reach: 'own',
    validate: (args: RefArgs) => { refFrom(args); },
    approval: ({ id, path, topicId }) => ({
      title: '添加引用', target: topicLabel(id), impact: topicId ? `引用${topicLabel(topicId)}` : path,
    }),
    run(args: RefArgs, caller) {
      const found = need(args.id);
      const ref = refFrom(args);
      const key = refKey(ref);
      if (found.refs.some((r) => refKey(r) === key)) throw new Error(isDirRef(ref) ? '这个目录已经在了' : '这个主题已经引用了');
      return topics.update(found.id, { refs: [...found.refs, ref] }, caller.member?.id);
    },
  });
  op({
    name: 'topics.ref_update', about: '更新本主题目录引用的实际路径，保留原来的引用编号。',
    input: object({ id, refId: { type: 'string', description: '本主题目录引用的编号' }, path: refFields.path }, ['id', 'refId', 'path']),
    output: topicOutput, sdk: true,
    scope: 'topic', http: ['PATCH', '/api/topics/:id/refs/:refId'], agent: true, topic: 'id',
    run({ id, refId, path }, caller) {
      const found = need(id);
      const ref = found.refs.filter(isDirRef).find((ref) => ref.refId === refId);
      if (!ref) throw new HttpError(404, '本主题没有这个目录引用');
      const target = refKey({ path });
      if (found.refs.some((other) => other !== ref && refKey(other) === target)) throw new Error('这个目录已经在了');
      return topics.update(id, { refs: found.refs.map((other) => other === ref ? { ...ref, path } : other) }, caller.member?.id);
    },
  });
  op({
    name: 'topics.ref_remove', about: '去掉当前主题自己的目录或主题引用。path 和 topicId 选填一个。',
    input: object(refFields, ['id']),
    output: topicOutput, sdk: true,
    scope: 'topic', http: ['POST', '/api/topics/:id/refs/remove'], agent: true, topic: 'id',
    run(args: RefArgs, caller) {
      const found = need(args.id);
      const key = refKey(refFrom(args));
      return topics.update(found.id, { refs: found.refs.filter((r) => refKey(r) !== key) }, caller.member?.id);
    },
  });
  op({
    name: 'topics.summary_set',
    about: '整份替换一个主题的摘要（当前状态的快照，不是往后追加）：只写用途、入口、稳定规则和当前卡点，不写进行中事项、待办安排或逐条进展；建议不超过 10 行或 1500 字，超过配置上限会拒绝保存。上一版非本人所写时须传 expectedVersion（来自 topic_about 或 409 返回的 summaryVersion）。',
    input: object({
      id,
      text: { type: 'string' },
      expectedVersion: {
        type: 'string',
        description: '基于哪一版摘要修改（来自 topic_about 或 GET /api/topics/:id 的 summaryVersion）。上一版非本人所写时必须提供且匹配，否则返回 409 并附最新摘要与版本号。',
      },
    }, ['id', 'text']),
    output: summarySetOutput, sdk: true,
    scope: 'topic', http: ['PUT', '/api/topics/:id/summary'], agent: true, topic: 'id', tool: tool('topic_summary', true),
    run(args: { id: string; text: string; expectedVersion?: string }, caller) {
      const target = need(args.id);
      const chars = args.text.trim().length;
      const maxChars = config.get<number>('settings', SUMMARY_MAX_CHARS);
      if (chars > maxChars) {
        throw new HttpError(
          400,
          `摘要过长（${chars} 字，上限 ${maxChars} 字）：摘要是当前状态的快照，过程与历史进展请写进 RFC 或规划回执，精简后再保存。`,
          undefined,
          ltext('host.err.summaryTooLong', { chars, max: maxChars }),
        );
      }
      const summaryVersion = topics.setSummary(
        target.id,
        args.text,
        caller.member?.id,
        args.expectedVersion !== undefined ? { expectedVersion: args.expectedVersion } : undefined,
      );
      if (chars > SUMMARY_SOFT_CHARS) {
        return {
          ok: true as const,
          summaryVersion,
          warning: `摘要过长（${chars} 字，建议不超过 ${SUMMARY_SOFT_CHARS} 字）：摘要是当前状态的快照，请把过程与历史进展挪到 RFC 或规划回执后精简重写。`,
        };
      }
      return { ok: true as const, summaryVersion };
    },
    text: (result: { ok: true; summaryVersion: string; warning?: string }) => (result?.warning ? `摘要已更新。提示：${result.warning}` : '摘要已更新。'),
  });
  op({
    name: 'topics.log', about: '主题树最近的改动：谁、改了哪个主题的什么，每条有编号（撤销时用）。',
    input: object({ limit: { type: 'number' } }), http: ['GET', '/api/tree/log'], agent: true,
    output: treeLogOutput, sdk: true,
    run: (args: { limit?: number }, caller) => topics.log(Math.min(args.limit ?? (caller.member ? 20 : 50), 200)),
    text(log: TreeChange[]) {
      // Who works in a topic is among what changes: said by @ name, as everything a member is told is.
      const said = (part: object) => JSON.stringify(part, (_key, value) => { const member = typeof value === 'string' ? ctx.get('members').get(value) : undefined; return member ? `@${member.handle}` : value; });
      return log.map((c) => `${c.id} ${new Date(c.at).toLocaleString()} ${nameOf(c.by)} 改了「${topics.get(c.topicId)?.title ?? c.topicId}」：${said(c.before)} → ${said(c.after)}`).join('\n') || '（没有改动）';
    },
  });
  op({
    name: 'topics.undo', about: '撤销主题树的一条改动（编号来自 topics.log）。按流水记录的批次恢复，范围外须提请审批。',
    input: object({ id: { type: 'string', description: '改动的编号 chg_…' } }, ['id']), http: ['POST', '/api/tree/undo'], agent: true, reach: 'below',
    output: okOutput, sdk: true,
    approval: ({ id }) => ({ title: '撤销主题树改动', target: id, impact: '按流水记录撤销该批改动' }),
    targets: ({ id }: { id: string }) => topics.undoTargets(id),
    run: ({ id }: { id: string }, caller) => topics.undo(id, caller.member?.id),
    text: () => '已撤销。',
  });
}
