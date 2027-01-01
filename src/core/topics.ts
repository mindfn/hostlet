import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { removePathSync, renamePathSync } from '#platform';
import type { Plugin } from '../runtime/runtime.ts';
import { Phase } from '../sdk/hooks.ts';
import { address, conversationAt, elsewhere } from './address.ts';
import { configOwnership } from './config.ts';
import { HttpError } from './entry.ts';
import type { Home } from './home.ts';
import { ltext } from './i18n.ts';
import { array, object } from './ops.ts';
import { makeTopicOptions, type OptionEdit, type StoredOptions } from './topic-options.ts';
import { topicOps } from './topic-ops.ts';
import { makeTopicIndex, type TopicCursor, type TopicPage } from './topic-index.ts';
import { makeTopicStatus, type TopicStatus } from './topic-status.ts';
import { isDirRef, isTopicRef } from './types.ts';
import type { DirRef, Member, Message, Topic, TopicRef, TopicRefInput, TopicRouting, TopicView } from './types.ts';
import { log, newId } from './util.ts';

export interface DraftRef {
  id: string;
  kind: 'item' | 'selection' | 'work' | 'file';
  label: string;
  excerpt?: string;
  source?: Record<string, unknown> | null;
  href?: string;
}

export interface Draft {
  revision: number;
  text: string;
  /** Message id to reply to in its floor, or null. */
  replyTo: string | null;
  /** Message id to quote on the main line, or null. */
  quote: string | null;
  /** Quoted selections, works, or files attached to this draft revision. */
  refs: DraftRef[];
}

export interface DraftEntry extends Draft {
  topicId: string;
  updatedAt: number;
}

export interface DraftSaveOptions {
  replyTo?: string | null;
  quote?: string | null;
  refs?: DraftRef[];
  afterCommit?: (notify: () => void) => void;
}

export const draftRefSchema = object({
  id: { type: 'string' },
  kind: { type: 'string', enum: ['item', 'selection', 'work', 'file'] as const },
  label: { type: 'string' },
  excerpt: { type: 'string' },
  source: { type: ['object', 'null'] as const },
  href: { type: 'string' },
}, ['id', 'kind', 'label']);

export const draftSchema = object({
  revision: { type: 'integer' },
  text: { type: 'string' },
  replyTo: { type: ['string', 'null'] as const },
  quote: { type: ['string', 'null'] as const },
  refs: array(draftRefSchema),
}, ['revision', 'text', 'replyTo', 'quote', 'refs']);

type Editable = Pick<Topic, 'title' | 'parentId' | 'tags' | 'refs' | 'order' | 'caps' | 'view' | 'members' | 'routing' | 'visibility' | 'deletedAt' | 'archivedAt'>;
export interface OrderAnchor {
  parentId: string | null;
  beforeId: string | null;
  afterId: string | null;
}
type OrderPlacement = { kind: 'before'; id: string } | { kind: 'after'; id: string } | { kind: 'end' };
type TopicPatch = Partial<Omit<Editable, 'deletedAt' | 'archivedAt' | 'refs' | 'order'>> & {
  refs?: TopicRefInput[];
  beforeId?: string;
  afterId?: string;
};
type TopicCreateInput = Partial<Pick<Topic, 'id' | 'title' | 'parentId' | 'tags' | 'members' | 'routing' | 'visibility'>> & {
  refs?: TopicRefInput[];
  summary?: string;
};

export interface DescribedTopicRef {
  topicId: string;
  title: string;
  path: string;
  note?: string;
  summary: string;
  archivedAt: number | null;
}

/** A directory's spelling can change without changing the reference it identifies. */
const refPath = (path: string) => isAbsolute(path.trim()) ? resolve(path.trim()) : path.trim();
export const refKey = (ref: TopicRefInput) => isDirRef(ref) ? `dir:${refPath(ref.path)}` : `topic:${ref.topicId.trim()}`;
const directoryAvailable = (path: string) => existsSync(path) && statSync(path, { throwIfNoEntry: false })?.isDirectory() === true;
const withinDir = (base: string, target: string) => {
  const rel = relative(base, target);
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`));
};

function checkDirectory(path: string): void {
  if (!isAbsolute(path)) throw new Error('要写目录的完整路径');
  if (!directoryAvailable(path)) throw new Error(`没有这个目录：${path}`);
}

/** What a topic is, as data: the one description that the console (over HTTP) and whatever tells a member (in process) both read. */
export interface TopicAbout {
  topic: Topic;
  /** From the root down to the topic itself. */
  path: { id: string; title: string }[];
  level: number;
  maxDepth: number;
  summary: string;
  /** Content hash of the topic's current summary.md, used as optimistic concurrency version. */
  summaryVersion: string;
  /** The topics above it, root first, with their summaries. */
  above: { id: string; title: string; dir: string; summary: string; archivedAt: number | null }[];
  children: { id: string; title: string }[];
  refs: DirRef[];
  topicRefs: DescribedTopicRef[];
  referencedBy: DescribedTopicRef[];
}

/** Something a topic can use or not: plugins say what they have. */
export interface TopicCap {
  id: string;
  title: string;
  about?: string;
  group: string;
  /** Used when no topic on the way up says otherwise. */
  default: boolean;
  /** A finer-grained switch whose contributing plugin is off in this topic. */
  blockedByPlugin?: boolean;
  /** Two or three short, spoken-use words for lightweight discovery. */
  labels?: string[];
  /** False only for a catalog package that is not installed yet. */
  installed?: boolean;
  /** The existing operation that enables or installs this capability. */
  enable?: { op: string; args: Record<string, unknown> };
}

/** One change to the tree: who, what it was, what it became. Undoing puts `before` back. */
export interface TreeChange {
  id: string;
  at: number;
  by: string;
  topicId: string;
  before: Partial<Editable>;
  after: Partial<Editable>;
  affected?: string[];
  beforeAnchor?: OrderAnchor;
}

export interface TrashTopic extends Pick<Topic, 'id' | 'title' | 'parentId' | 'archivedAt' | 'tags'> {
  deletedAt: number;
  originalPath: string;
  batchRoot: string;
  underCount: number;
  summary: string;
  expiresAt: number | null;
}

export interface RestoredTopic {
  topic: Topic;
  restored: string[];
  movedToRoot: boolean;
  reason?: string;
}

/**
 * Topics are folders: `topics/<id>/topic.json` is what a topic is, `summary.md` where it stands, `files/` what
 * was made in it. Folders are flat by id, so moving a topic on the tree changes one field and nothing on disk.
 * Anyone may change the tree, people and agents alike; every change is logged and can be undone. (How far a
 * member's change may reach from the topic it is in is said where the operations are declared: topic-ops.ts.)
 */
export interface Topics {
  list(): Topic[];
  /** Every topic that has a folder, removed ones included. */
  all(): Topic[];
  get(id: string): Topic | undefined;
  /** The topic whose folder goes by this name in the topics directory. */
  ofFolder(name: string): Topic | undefined;
  children(id: string | null): Topic[];
  hasActiveChildren(id: string): boolean;
  navigationCounts(): { total: number; archiveCount: number };
  page(view: TopicPage, parentId: string, q: string, after: TopicCursor | null, limit: number): Topic[];
  status: TopicStatus;
  treeVersion(): number;
  /** From the root down to the topic itself, as far as it takes anything from them (see `place`). */
  path(id: string, includeDeleted?: boolean): Topic[];
  /** Where it hangs in this host's tree, for showing it there. `path` is what it takes from: it ends below the nearest remote topic, and a remote one is on its own. */
  place(id: string, includeDeleted?: boolean): Topic[];
  /** Topic ids in a scope: this topic, what it takes from, its subtree (a remote topic has none), or every live topic. */
  scopeIds(id: string, scope: 'topic' | 'lineage' | 'subtree' | 'all'): string[];
  /** The topic's own directory references, then its ancestors' (nearest first), without repeats. */
  refsOf(id: string): DirRef[];
  topicRefsOf(id: string): DescribedTopicRef[];
  referencedBy(id: string): DescribedTopicRef[];
  create(input: TopicCreateInput, by?: string): Topic;
  /**
   * Take in a topic that lives on another host, under an address its protocol's resolver answers for. Again for
   * one already here: brings it back from the trash and follows its title. Leaving is `remove`. `members`
   * are the agents of this host that work in it. Without any, nobody does.
   */
  attach(input: { id: string; title: string; members?: string[] }): Topic;
  update(id: string, patch: TopicPatch, by?: string): Topic;
  updateWithChange(id: string, patch: TopicPatch, by?: string): { topic: Topic; change?: TreeChange };
  isArchived(id: string): boolean;
  archiveTargets(id: string): Topic[];
  archive(id: string, by?: string): TreeChange | undefined;
  unarchive(id: string, by?: string): TreeChange | undefined;
  describe(id: string): TopicAbout;
  /** Does this topic use the capability: its own word, else the nearest topic above that has one, else `fallback`. */
  uses(id: string, capId: string, fallback: boolean): boolean;
  /** Is a contribution from this plugin available in this topic? An unscoped lookup sees all contributions. */
  pluginEnabled(topicId: string | undefined, plugin: string | undefined): boolean;
  /** The topic switches declared by the installed plugins. */
  pluginCaps(): TopicCap[];
  /** Soft delete: the topic leaves the tree with everything under it; the folders stay. Undoing it brings them all back. */
  remove(id: string, by?: string): TreeChange;
  trash(): TrashTopic[];
  restore(id: string, by?: string): RestoredTopic;
  purge(id: string): string[];
  emptyTrash(): string[];
  purgeExpired(): void;
  touch(id: string): void;
  /**
   * Note activity that came from a message: advance the in-memory ordering and its index entry without rewriting
   * topic.json or announcing topic.updated. The messages themselves are the durable record; activity is read back
   * from them at startup, and any later topic save writes the current value to topic.json.
   */
  noteActivity(id: string, at: number): void;
  summary(id: string): string;
  /** Content hash of the topic's current summary.md (dynamically computed from disk). */
  summaryVersion(id: string): string;
  setSummary(id: string, text: string, by?: string, opts?: { expectedVersion?: string }): string;
  log(limit?: number): TreeChange[];
  undoTargets(changeId: string): string[];
  undo(changeId: string, by?: string): void;
  /** All unsent channel drafts across live topics, newest first. */
  drafts(): DraftEntry[];
  /** The unsent draft belonging to one topic (at most one entry). */
  draftsOf(id: string): DraftEntry[];
  draft(id: string): Draft;
  /** Write a topic's single composer draft. Refused (returns the stored one) when `revision` is not the stored revision. */
  saveDraft(id: string, revision: number, text: string, opts?: DraftSaveOptions): Draft & { conflict?: true };
  /** Unconditionally clear a topic's draft (used when discarding from inbox). */
  clearDraft(id: string): void;
}

/**
 * The host-internal ownership write entry: binding a plugin to its topic, creating the declared topic,
 * and telling who archived one. Deliberately not on the public `Topics` service and not exported through the SDK.
 */
export interface TopicOwnership {
  declareOptions: ReturnType<typeof makeTopicOptions>['declare'];
  optionForm: ReturnType<typeof makeTopicOptions>['form'];
  edit(id: string, patch: TopicPatch, by?: string, settings?: OptionEdit): { topic: Topic; change?: TreeChange };
  /** Create a topic owned by a plugin (top-level unless `parentId` is given), with the declared view. */
  create(input: { title: string; summary: string; parentId?: string | null; view?: TopicView | null }, plugin: string): Topic;
  /** Return the live host-maintained system container topic, creating it at top-level on demand. */
  ensureSystem(): Topic;
  bind(id: string, plugin: string | null): Topic;
  /** `by` of the change that produced the topic's current archive, if archived. */
  archivedBy(id: string): string | undefined;
  /** Replace a host-generated placeholder title with an auto-extracted excerpt, keeping `autoTitle: true`. */
  autoTitle(id: string, title: string): Topic;
}
const ownerships = new WeakMap<Topics, TopicOwnership>();
export const topicOwnership = (topics: Topics): TopicOwnership => {
  const ownership = ownerships.get(topics);
  if (!ownership) throw new Error('这个主题服务没有归属入口');
  return ownership;
};

export function requireTopic(topics: Topics, id: string): Topic {
  const topic = topics.get(id);
  if (!topic || topic.deletedAt) throw new HttpError(404, '没有这个 topic');
  return topic;
}

/** What is said in a topic living on another host is kept there: none of it is written or delivered here. */
export function requireHere(topics: Topics, id: string): void {
  if (elsewhere(id)) throw new HttpError(409, '这个主题在另一台宿主上，消息和附件都存在那边，还不能从这里写进去');
}

export interface TopicBaseContext {
  readonly topicId: string;
  readonly topic: Topic;
}

/** Shared context for `topic.context` (used by `topics.about` and opening `turn.init`). */
export interface TopicContext extends TopicBaseContext {
  readonly member?: Member;
  readonly opening: boolean;
  readonly floor?: string | null;
  readonly visibility?: Message['visibility'];
  /** Structured blocks preserving `section` ('pickup' | 'topic' | 'resume'), `lines`, `compact`, `keep`, `more`. */
  readonly blocks: readonly ContextBlock[];
  /** Append structured block(s) or a plain string (wrapped as a `topic` block). */
  appendBlock(block: string | ContextBlock | readonly ContextBlock[]): void;
}

/** Shared context for `topic.caps`. */
export interface TopicCapsContext extends TopicBaseContext {
  readonly query?: string;
  readonly caps: readonly TopicCap[];
  addCaps(caps: readonly TopicCap[]): void;
}

export function createTopicContext(input: {
  topic: Topic;
  member?: Member;
  opening?: boolean;
  floor?: string | null;
  visibility?: Message['visibility'];
}): TopicContext {
  const blocks: ContextBlock[] = [];
  return {
    topicId: input.topic.id,
    topic: input.topic,
    ...(input.member !== undefined ? { member: input.member } : {}),
    opening: input.opening === true,
    ...(input.floor !== undefined ? { floor: input.floor } : {}),
    ...(input.visibility !== undefined ? { visibility: input.visibility } : {}),
    get blocks() { return blocks; },
    appendBlock(block) {
      if (typeof block === 'string') {
        const trimmed = block.trim();
        if (trimmed) blocks.push({ section: 'topic', lines: [trimmed] });
        return;
      }
      if (Array.isArray(block)) {
        for (const item of block) blocks.push(item);
        return;
      }
      blocks.push(block as ContextBlock);
    },
  };
}

export function createTopicCapsContext(topic: Topic, query?: string): TopicCapsContext {
  const caps: TopicCap[] = [];
  return {
    topicId: topic.id,
    topic,
    ...(query !== undefined ? { query } : {}),
    get caps() { return caps; },
    addCaps(items) {
      caps.push(...items);
    },
  };
}

declare module '../runtime/runtime.ts' {
  interface Services {
    topics: Topics;
  }
  interface Events {
    'topic.updated': {
      topic: Topic;
      capsChanged?: { id: string; on: boolean | null }[];
      refsBefore?: DirRef[];
      /** The topics moved into or out of the trash, on the root's update once the batch is written. */
      trashChanged?: string[];
      tree?: {
        version: number; hasChildren: boolean; parents: { id: string; hasChildren: boolean }[];
        oldParent: string | null; totalDelta: number; archiveDelta: number; reorderedParent?: string;
      };
    };
    'topic.purged': { topicIds: string[] };
  }
  interface PipelinePhases {
    /** What a plugin has that a topic can use or not. */
    'topic.caps': TopicCapsContext;
    /**
     * Topic context contributed by plugins for `topic_about` and new-session opening turns. A string is one `topic`
     * block that can only be dropped whole; `pickup` and `resume` blocks are read on opening turns only.
     */
    'topic.context': TopicContext;
  }
}

/**
 * One block of an opening: ② `pickup` (what this member still has open here), ③ `topic`, ④ `resume` (the member's last
 * session here). `lines` are the smallest units an over-long opening drops from the end; `more` says where to read what
 * was dropped. `keep` blocks stay ahead of other blocks and only trim trailing lines or switch to `compact` lines when
 * `keep` blocks alone still exceed the budget.
 */
export interface ContextBlock {
  section: 'pickup' | 'topic' | 'resume';
  title?: string;
  lines: string[];
  /** Optional compact locatable form per line (same index as `lines`), keeping IDs and waiting targets intact under tight budgets. */
  compact?: string[];
  more?: string;
  keep?: boolean;
}

type Row = Record<string, string | number | null>;
type Ownership = { plugin?: string; system?: boolean };
const UNTITLED = '新主题';
const SYSTEM_TITLE = '系统';
const SYSTEM_SUMMARY = '收纳系统运行与插件自动创建的主题。';
const RECENT: TopicRouting = { mode: 'recent' };
const TOPIC_ID_PATTERN = /^top_[0-9a-z]+$/;
export const topicCreateIdSchema = {
  type: 'string', pattern: TOPIC_ID_PATTERN.source, maxLength: 128,
  description: '自定义主题编号，必须以 top_ 开头，后接小写英文字母或数字，最长 128 字符。省略时自动生成。',
} as const;
const TOPIC_PATCH_KEYS = ['title', 'parentId', 'tags', 'refs', 'beforeId', 'afterId', 'caps', 'view', 'members', 'routing', 'visibility'] as const;
const ORDER_STEP = 1024;
const KEEP_DAYS = 'topics.trashKeepDays';
export const SUMMARY_MAX_CHARS = 'topics.summaryMaxChars';
const DAY = 86_400_000;
const normalizeSummary = (text: string) => text.replace(/\r\n?/g, '\n').trim();
const normalizeMembers = (members: string[] | null | undefined) => [...new Set((members ?? []).map(String))];
const summaryVersionOf = (text: string) => createHash('sha256').update(normalizeSummary(text)).digest('hex').slice(0, 16);
type SummaryAuthor = { version: string; by: string };
const parseSummaryAuthor = (raw: unknown): SummaryAuthor | undefined => {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  return typeof obj.version === 'string' && typeof obj.by === 'string' ? { version: obj.version, by: obj.by } : undefined;
};
const summaryConflictError = ({ expectedVersion, currentSummary, currentVersion }: {
  expectedVersion?: string; currentSummary: string; currentVersion: string;
}) => new HttpError(
  409,
  expectedVersion !== undefined
    ? `摘要版本冲突：expectedVersion 为 ${expectedVersion}，当前最新 summaryVersion 为 ${currentVersion}。请对照以下最新摘要合并后，带 expectedVersion: "${currentVersion}" 重新保存：\n\n${currentSummary || '（空）'}`
    : `摘要上一版非你所写（当前 summaryVersion: ${currentVersion}），写入时须提供 expectedVersion。请对照以下最新摘要合并后，带 expectedVersion: "${currentVersion}" 重新保存：\n\n${currentSummary || '（空）'}`,
  undefined,
  ltext('host.err.summaryConflict', { summaryVersion: currentVersion }),
  { summary: currentSummary, summaryVersion: currentVersion },
);

export function topicsPlugin(home: Home): Plugin {
  return {
    name: 'topics',
    core: true,
    start(ctx) {
      const store = ctx.get('store');
      const { db } = store;
      const config = configOwnership(ctx.get('config'));
      const push = ctx.get('push');
      const pushedTopics = push.collection<Topic>('topics', { list: () => [...all.values()] });
      ctx.effect(config.declare({ scope: 'settings', owner: 'core', fields: [{
        key: 'topics.maxDepth', kind: 'number', default: 5, minimum: 1, maximum: 20, unit: 'levels', presets: [2, 3, 4, 5, 6, 8, 10], section: 'runtime',
        label: { default: '主题树最大层级', translations: { zh: '主题树最大层级', en: 'Max topic depth' } },
        description: { default: '主题树允许嵌套的最多层数。', translations: { zh: '主题树允许嵌套的最多层数。', en: 'Maximum nesting depth allowed in the topic tree.' } },
      }] }));
      ctx.effect(config.declare({ scope: 'settings', owner: 'core', fields: [{
        key: KEEP_DAYS, kind: 'number', default: 30, minimum: 0, maximum: 365, unit: 'days', presets: [0, 7, 14, 30, 60, 90], section: 'trash',
        label: { default: '垃圾桶保留时长', translations: { zh: '垃圾桶保留时长', en: 'Trash retention' } },
        description: { default: '主题移入垃圾桶后保留的天数，到期后彻底删除；选「仅手动清理」则不自动删除。', translations: { zh: '主题移入垃圾桶后保留的天数，到期后彻底删除；选「仅手动清理」则不自动删除。', en: 'Days to keep deleted topics in Trash before automatic permanent removal; choose Manual only to disable auto-purge.' } },
      }] }));
      ctx.effect(config.declare({ scope: 'settings', owner: 'core', fields: [{
        key: SUMMARY_MAX_CHARS, kind: 'number', default: 3000, minimum: 500, maximum: 20000, unit: 'chars', presets: [1500, 2000, 3000, 5000, 10000], section: 'runtime',
        label: { default: '主题摘要字数上限', translations: { zh: '主题摘要字数上限', en: 'Max topic summary length' } },
        description: { default: '主题摘要允许保存的最大字数上限；超出时拒绝保存。', translations: { zh: '主题摘要允许保存的最大字数上限；超出时拒绝保存。', en: 'Maximum character count allowed when saving a topic summary; longer summaries are rejected.' } },
      }] }));
      ctx.effect(config.declare({ scope: 'settings', owner: 'core', fields: [{
        key: 'topics.locateFollow', kind: 'boolean', default: true, section: 'general',
        label: { default: '主题树定位跟随', translations: { zh: '主题树定位跟随', en: 'Follow current topic in tree' } },
        description: { default: '从收件箱、规划或其他站内入口切到另一主题时，自动将左栏主题树滚动到当前主题（筛选或手动滚动左栏时优先保留当前位置）。', translations: { zh: '从收件箱、规划或其他站内入口切到另一主题时，自动将左栏主题树滚动到当前主题（筛选或手动滚动左栏时优先保留当前位置）。', en: 'Automatically scroll the topic tree to the opened topic when jumping from Inbox, Plans, or other in-app links (active filters and manual sidebar scrolling take precedence).' } },
      }] }));
      db.exec(`CREATE TABLE IF NOT EXISTS drafts (
        topic_id TEXT PRIMARY KEY,
        revision INTEGER NOT NULL,
        text TEXT NOT NULL,
        reply_to TEXT,
        quote TEXT,
        refs TEXT NOT NULL DEFAULT '[]',
        updated_at INTEGER NOT NULL DEFAULT 0
      );`);
      const root = home.topicsDir;
      const realRoot = realpathSync(root);
      const nativeRoot = realpathSync.native(root);
      const logFile = join(root, 'tree-log.jsonl');
      /** No file system takes a `/` in a name, and Windows no `:`. The topic.json in it says whose folder it is. */
      const dirOf = (id: string) => join(root, id.replace(/[:/]+/g, '-'));
      const isOwnTopicDir = (id: string, path: string) => {
        const own = dirOf(id);
        if (withinDir(own, path)) return true;
        const realOwn = existsSync(own) ? realpathSync.native(own) : join(nativeRoot, basename(own));
        return withinDir(realOwn, realpathSync.native(path));
      };
      const summaryFile = (id: string) => join(dirOf(id), 'summary.md');
      const writeSummary = (id: string, text: string) => writeFileSync(summaryFile(id), `${normalizeSummary(text)}\n`);
      const all = new Map<string, Topic>();
      const owners = new Map<string, string>();
      const systems = new Set<string>();
      const trashChanges = new Map<string, string>();
      const settings = makeTopicOptions({
        need: (id) => need(id),
        enabled: (topic, plugin) => pluginEnabled(topic, plugin),
        commit(topic, snapshot) {
          save(topic, undefined, snapshot);
          announce(topic);
        },
        refresh: (topic) => pushedTopics.upsert([topic]),
      });
      const summaryAuthors = new Map<string, SummaryAuthor>();
      const ownedTopic = <T extends Topic>(topic: T, ownership?: Ownership): T => {
        if (ownership?.plugin) owners.set(topic.id, ownership.plugin);
        if (ownership?.system) systems.add(topic.id);
        Object.defineProperties(topic, {
          plugin: { get: () => owners.get(topic.id), enumerable: true, configurable: false },
          system: { get: () => systems.has(topic.id) ? true : undefined, enumerable: true, configurable: false },
        });
        return topic;
      };
      for (const entry of readdirSync(root, { withFileTypes: true })) {
        const file = join(root, entry.name, 'topic.json');
        if (entry.isDirectory() && existsSync(file)) {
          const { trashChangeId, summaryAuthor, plugin, system, autoTitle, options, optionVersions, pinned: _legacyPinned, order: rawOrder, ...stored } = JSON.parse(readFileSync(file, 'utf8')) as Omit<Topic, 'dir'> & Partial<StoredOptions> & { trashChangeId?: string; summaryAuthor?: unknown; pinned?: unknown };
          const id = elsewhere(stored.id) ? stored.id : entry.name;
          if (options || optionVersions) settings.stored.set(id, { options: options ?? {}, optionVersions: optionVersions ?? {} });
          if (trashChangeId) trashChanges.set(id, trashChangeId);
          const parsedAuthor = parseSummaryAuthor(summaryAuthor);
          if (parsedAuthor) summaryAuthors.set(id, parsedAuthor);
          all.set(id, ownedTopic({
            ...stored, ...(autoTitle === true ? { autoTitle: true as const } : {}),
            ...(typeof rawOrder === 'number' && Number.isFinite(rawOrder) ? { order: rawOrder } : {}),
            caps: stored.caps ?? {}, view: stored.view ?? null, archivedAt: stored.archivedAt ?? null,
            deletedAt: stored.deletedAt ?? null, id, dir: dirOf(id),
          }, { plugin, system: system === true }));
        }
      }
      const index = makeTopicIndex(store, all.values());
      const normalizeView = (raw: unknown): TopicView | null => {
        if (raw === null) return null;
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new HttpError(400, '视图声明必须是对象或 null');
        const obj = raw as Record<string, unknown>;
        const main = typeof obj.main === 'string' ? obj.main.trim() : '';
        if (!main) throw new HttpError(400, '视图声明需要非空的 main 字段');
        const out: TopicView = { main };
        if (obj.panel !== undefined && obj.panel !== null && obj.panel !== '') {
          if (typeof obj.panel !== 'string') throw new HttpError(400, '视图声明的 panel 必须是字符串');
          out.panel = obj.panel.trim();
        }
        if (obj.preset !== undefined && obj.preset !== null && obj.preset !== '') {
          if (typeof obj.preset !== 'string') throw new HttpError(400, '视图声明的 preset 必须是字符串');
          out.preset = obj.preset.trim();
        }
        if (obj.tabs !== undefined) {
          if (!Array.isArray(obj.tabs) || obj.tabs.some((t) => typeof t !== 'string' || !t.trim())) throw new HttpError(400, '视图声明的 tabs 必须是字符串数组');
          out.tabs = obj.tabs.map((t) => t.trim());
        }
        if (obj.args !== undefined) {
          if (!obj.args || typeof obj.args !== 'object' || Array.isArray(obj.args)) throw new HttpError(400, '视图声明的 args 必须是键值对象');
          const cleanArgs: Record<string, string | number | boolean> = {};
          for (const [k, v] of Object.entries(obj.args as Record<string, unknown>)) {
            if (typeof v !== 'string' && typeof v !== 'number' && typeof v !== 'boolean') throw new HttpError(400, `视图参数 ${k} 只支持字符串、数字或布尔值`);
            cleanArgs[k] = v;
          }
          out.args = cleanArgs;
        }
        return out;
      };
      const save = (topic: Topic, trashChangeId: string | null | undefined = trashChanges.get(topic.id), snapshot = settings.stored.get(topic.id)) => {
        const { dir: _dir, ...stored } = topic;
        const summaryAuthor = summaryAuthors.get(topic.id);
        // Topics may be on another volume than the data root. Stage beside the file being replaced.
        const file = join(topic.dir, 'topic.json');
        const staged = file + '.' + newId('tmp');
        try {
          writeFileSync(staged, JSON.stringify({ ...stored, trashChangeId: trashChangeId ?? undefined, summaryAuthor, ...snapshot }, null, 2) + '\n', { flag: 'wx' });
          renamePathSync(staged, file);
        } catch (error) {
          removePathSync(staged, { force: true });
          throw error;
        }
        if (snapshot) settings.stored.set(topic.id, snapshot);
        index.write(topic);
      };
      const live = (topic: Topic | undefined): topic is Topic => !!topic && topic.deletedAt === null;
      const pathOf = (id: string, includeDeleted = false): Topic[] => {
        const out: Topic[] = [];
        for (let at = all.get(id); at && (includeDeleted || live(at)) && !out.includes(at); at = at.parentId ? all.get(at.parentId) : undefined) out.unshift(at);
        return out;
      };
      // What a topic takes from those above it (folders, summaries, switches, skills) stays on this host, and nothing is
      // taken from another: a remote topic is on its own, and below one it starts afresh.
      const takesFrom = (id: string, includeDeleted = false): Topic[] => {
        const path = pathOf(id, includeDeleted), last = path.findLastIndex((topic) => elsewhere(topic.id));
        return path.slice(last === path.length - 1 ? last : last + 1);
      };
      const topicPlugins = () => ctx.runtime.list().filter(({ topicSwitch }) => topicSwitch);
      // A form may be previewing a new parent. Resolve local overrides against that same path on save.
      const pluginEnabled = (topic: Topic | undefined, plugin: string | undefined) => {
        if (!topic || !plugin) return true;
        const registered = topicPlugins().find(({ name }) => name === plugin);
        if (!registered) return true;
        const key = 'plugin:' + plugin;
        const fallback = registered.topicCap?.default ?? true;
        return topic.caps[key] ?? (topic.parentId ? topics.uses(topic.parentId, key, fallback) : fallback);
      };
      let treeVersion = 0;
      const status = makeTopicStatus(ctx, pathOf, () => treeVersion);
      const under = (parent: string, includeDeleted = false): Topic[] => index.descendants(parent, includeDeleted).map((id) => all.get(id)!);
      const pathText = (id: string) => pathOf(id).map((t) => t.title).join(' › ');
      const describeRef = (topic: Topic, note?: string): DescribedTopicRef => ({
        topicId: topic.id, title: topic.title, path: pathText(topic.id), summary: topics.summary(topic.id), archivedAt: topic.archivedAt,
        ...(note ? { note } : {}),
      });
      type Placement = Pick<Topic, 'parentId' | 'archivedAt' | 'deletedAt'>;
      const announce = (topic: Topic, { before, trashChanged, prior, reorderedParent }: {
        before?: Partial<Editable>; trashChanged?: string[]; prior?: Placement | null; reorderedParent?: string;
      } = {}) => {
        const caps = before?.caps;
        const capsChanged = caps && [...new Set([...Object.keys(caps), ...Object.keys(topic.caps)])]
          .filter((id) => caps[id] !== topic.caps[id]).map((id) => ({ id, on: topic.caps[id] ?? null }));
        const refsBefore = before?.refs?.filter(isDirRef);
        const tree = prior !== undefined && {
          version: ++treeVersion, oldParent: prior?.parentId ?? null,
          totalDelta: Number(live(topic)) - Number(prior?.deletedAt === null),
          archiveDelta: Number(live(topic) && topic.archivedAt !== null) - Number(prior?.deletedAt === null && prior.archivedAt !== null),
          hasChildren: live(topic) && topic.archivedAt === null && index.hasChildren(topic.id),
          parents: [...new Set([prior?.parentId, topic.parentId])].flatMap((id) => id ? [{ id, hasChildren: index.hasChildren(id) }] : []),
          ...(reorderedParent !== undefined ? { reorderedParent } : {}),
        };
        ctx.runtime.emit('topic.updated', {
          topic, ...(capsChanged?.length ? { capsChanged } : {}), ...(refsBefore ? { refsBefore } : {}), ...(trashChanged ? { trashChanged } : {}),
          ...(tree ? { tree } : {}),
        });
        /* The console's topics: the changed row in the shape GET /api/topics/:id returns, then how the tree it hangs in
           moved (counts and which parents have children), which the side column applies in order. */
        pushedTopics.upsert([topic]);
        if (tree) push.send('topics.tree', { topicId: topic.id, ...tree });
        return topic;
      };
      const record = (topicId: string, before: Partial<Editable>, after: Partial<Editable>, by: string, affected?: string[], id = newId('chg'), beforeAnchor?: OrderAnchor): TreeChange => {
        const entry: TreeChange = { id, at: Date.now(), by, topicId, before, after, ...(affected ? { affected } : {}), ...(beforeAnchor ? { beforeAnchor } : {}) };
        appendFileSync(logFile, `${JSON.stringify(entry)}\n`);
        return entry;
      };
      const posOf = (topic: Topic) => topic.order ?? topic.createdAt;
      const compareTree = (a: Topic, b: Topic) => (posOf(a) - posOf(b)) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
      const activeSiblings = (parentId: string | null, excludeId?: string) =>
        index.children(parentId).map((id) => all.get(id)!).filter((t) => live(t) && t.archivedAt === null && t.id !== excludeId).sort(compareTree);
      const anchorOf = (topic: Topic): OrderAnchor => {
        const sibs = activeSiblings(topic.parentId);
        const idx = sibs.findIndex((t) => t.id === topic.id);
        return {
          parentId: topic.parentId,
          afterId: idx > 0 ? sibs[idx - 1]!.id : null,
          beforeId: idx >= 0 && idx + 1 < sibs.length ? sibs[idx + 1]!.id : null,
        };
      };
      const endOrderFor = (parentId: string | null, excludeId?: string, now = Date.now()) => {
        const sibs = activeSiblings(parentId, excludeId);
        const maxPos = sibs.length ? Math.max(...sibs.map(posOf)) : undefined;
        return { maxPos, order: maxPos !== undefined ? Math.max(now, maxPos + ORDER_STEP) : now };
      };
      const planPlacement = (topic: Topic, targetParent: string | null, placement: OrderPlacement):
        { noop: true } | { noop: false; order: number; rebalanced: { topic: Topic; nextOrder: number }[] } => {
        if (placement.kind === 'end') {
          return { noop: false, order: endOrderFor(targetParent, topic.id).order, rebalanced: [] };
        }
        const anchor = all.get(placement.id);
        if (!live(anchor)) throw new HttpError(400, `没有这个参照主题：${placement.id}`);
        if (anchor.archivedAt !== null) throw new HttpError(409, `参照主题「${anchor.title}」已归档`);
        if (anchor.id === topic.id) throw new HttpError(400, '不能以主题自身作为排序参照');
        if ((anchor.parentId ?? null) !== (targetParent ?? null)) throw new HttpError(400, '同级排序的参照主题必须与目标主题处于同一父级');
        if ((topic.parentId ?? null) === (targetParent ?? null)) {
          const cur = activeSiblings(targetParent);
          const curIdx = cur.findIndex((t) => t.id === topic.id);
          const ancIdx = cur.findIndex((t) => t.id === anchor.id);
          if ((placement.kind === 'before' && curIdx + 1 === ancIdx) || (placement.kind === 'after' && curIdx - 1 === ancIdx)) {
            return { noop: true };
          }
        }
        const sibs = activeSiblings(targetParent, topic.id);
        const targetIdx = sibs.findIndex((t) => t.id === anchor.id);
        const insertAt = placement.kind === 'before' ? targetIdx : targetIdx + 1;
        const prev = sibs[insertAt - 1];
        const next = sibs[insertAt];
        const p = prev ? posOf(prev) : null;
        const n = next ? posOf(next) : null;
        if (p === null && n !== null) {
          const cand = n - ORDER_STEP;
          if (Number.isFinite(cand) && cand < n) return { noop: false, order: cand, rebalanced: [] };
        } else if (p !== null && n === null) {
          const cand = p + ORDER_STEP;
          if (Number.isFinite(cand) && cand > p) return { noop: false, order: cand, rebalanced: [] };
        } else if (p !== null && n !== null) {
          const mid = p + (n - p) / 2;
          if (Number.isFinite(mid) && mid > p && mid < n) return { noop: false, order: mid, rebalanced: [] };
        }
        const ordered = [...sibs.slice(0, insertAt), topic, ...sibs.slice(insertAt)];
        const rebalanced: { topic: Topic; nextOrder: number }[] = [];
        let ownOrder = (insertAt + 1) * ORDER_STEP;
        for (let i = 0; i < ordered.length; i++) {
          const one = ordered[i]!;
          const nextOrder = (i + 1) * ORDER_STEP;
          if (one.id === topic.id) ownOrder = nextOrder;
          else if (one.order !== nextOrder) rebalanced.push({ topic: one, nextOrder });
        }
        return { noop: false, order: ownOrder, rebalanced };
      };
      const maxDepth = () => config.get<number>('settings', 'topics.maxDepth');
      /** How many levels a topic takes with everything under it. */
      const heightOf = (id: string): number => index.children(id).reduce((height, child) => Math.max(height, 1 + heightOf(child)), 1);
      const fits = (parentId: string, height: number) => {
        if (pathOf(parentId).length + height > maxDepth()) throw new Error(`主题树最多 ${maxDepth()} 层，这里放不下。换一个浅一点的位置；层数在系统配置的 topics.maxDepth。`);
      };
      const checkParent = (id: string) => {
        const parent = all.get(id);
        if (!live(parent)) throw new Error('没有这个父主题');
        if (parent.archivedAt !== null) throw new HttpError(409, `父主题「${parent.title}」已归档`);
      };
      const needLocal = (topic: Topic, status = 409) => {
        if (elsewhere(topic.id)) throw new HttpError(status, `「${topic.title}」在另一台宿主上，这一项由对方决定`);
      };
      /** Archiving or removing a topic takes everything under it along. A remote one is left on its own, so it says so first. */
      const keepRemotes = (under: Topic[]) => {
        const remote = under.filter((topic) => elsewhere(topic.id));
        if (remote.length) {
          throw new HttpError(409, `下面有别的宿主上的主题：${remote.map(({ title }) => `「${title}」`).join('、')}。请先把它移到别处，或单独退出`);
        }
      };
      /** Apply a change to one topic and return the resulting log entry. */
      const change = (topic: Topic, rawPatch: Partial<Editable> & { beforeId?: string; afterId?: string }, by: string, opts?: { keepAutoTitle?: boolean; unlogged?: true; settings?: OptionEdit; member?: boolean; placement?: OrderPlacement }) => {
        const { beforeId, afterId, order: _ignoreRawOrder, ...cleanPatch } = rawPatch;
        if (beforeId !== undefined && afterId !== undefined) throw new HttpError(400, 'beforeId 和 afterId 不能同时指定');
        if (cleanPatch.parentId !== undefined && (beforeId !== undefined || afterId !== undefined)) {
          throw new HttpError(400, '跨层移动默认放到目标父级末尾，不能同时指定同级位置');
        }
        const patch: Partial<Editable> = cleanPatch.view !== undefined ? { ...cleanPatch, view: normalizeView(cleanPatch.view) } : { ...cleanPatch };
        if (patch.parentId !== undefined && patch.parentId !== null) {
          checkParent(patch.parentId);
          if (pathOf(patch.parentId).some((x) => x.id === topic.id)) throw new Error('不能把一个主题放到它自己的下面');
          fits(patch.parentId, heightOf(topic.id));
        }
        const targetParent = patch.parentId !== undefined ? patch.parentId : topic.parentId;
        const parentChanged = patch.parentId !== undefined && patch.parentId !== topic.parentId;
        const placement: OrderPlacement | undefined = opts?.placement
          ?? (beforeId !== undefined ? { kind: 'before', id: beforeId }
            : afterId !== undefined ? { kind: 'after', id: afterId }
              : parentChanged ? { kind: 'end' } : undefined);
        let beforeAnchor: OrderAnchor | undefined;
        let rebalanced: { topic: Topic; nextOrder: number }[] = [];
        let reordered = false;
        if (placement) {
          const planned = planPlacement(topic, targetParent, placement);
          if (!planned.noop) {
            beforeAnchor = anchorOf(topic);
            patch.order = planned.order;
            rebalanced = planned.rebalanced;
            reordered = true;
          }
        }
        const before: Partial<Editable> = {};
        const after: Partial<Editable> = {};
        for (const key of Object.keys(patch) as (keyof Editable)[]) {
          if (patch[key] === undefined) continue;
          if (!(key === 'order' && reordered) && JSON.stringify(patch[key]) === JSON.stringify(topic[key])) continue;
          (before as Record<string, unknown>)[key] = topic[key] ?? null;
          (after as Record<string, unknown>)[key] = patch[key];
        }
        const clearAutoTitle = !opts?.keepAutoTitle && patch.title !== undefined && topic.autoTitle === true;
        const snapshot = opts?.settings && settings.prepare({ ...topic, ...after }, opts.settings, opts.member ? 'member' : 'owner');
        if (!Object.keys(after).length && !clearAutoTitle && !snapshot && !rebalanced.length) return;
        // Navigation caches complete topic records, including settings used for routing a reply.
        const rowChanged = Object.keys(after).length > 0 || clearAutoTitle || rebalanced.length > 0;
        const prior = rowChanged ? ownedTopic({ ...topic }) : undefined;
        const commit = () => {
          const next = clearAutoTitle
            ? (() => { const { autoTitle: _drop, ...rest } = topic; return ownedTopic({ ...rest, ...after }); })()
            : ownedTopic({ ...topic, ...after });
          const previous = settings.stored.get(topic.id);
          const savedPrev: { topic: Topic; prev: Topic }[] = [];
          let topicWritten = false;
          let entry: TreeChange | undefined;
          try {
            for (const item of rebalanced) {
              const prevSib = ownedTopic({ ...item.topic });
              const nextSib = ownedTopic({ ...item.topic, order: item.nextOrder });
              save(nextSib);
              item.topic.order = item.nextOrder;
              savedPrev.push({ topic: item.topic, prev: prevSib });
            }
            save(next, undefined, snapshot);
            topicWritten = true;
            if (!opts?.unlogged && Object.keys(after).length) entry = record(topic.id, before, after, by, undefined, undefined, beforeAnchor);
          } catch (error) {
            // Roll back topic, rebalanced siblings, and settings together so failures never leave partial order state.
            if (previous) settings.stored.set(topic.id, previous);
            else settings.stored.delete(topic.id);
            if (topicWritten) save(topic);
            for (const { topic: sib, prev } of savedPrev.reverse()) {
              if (prev.order === undefined) delete sib.order;
              else sib.order = prev.order;
              save(prev);
            }
            throw error;
          }
          Object.assign(topic, after);
          if (clearAutoTitle) delete topic.autoTitle;
          if (rebalanced.length) pushedTopics.upsert(rebalanced.map((item) => item.topic));
          announce(topic, { before, prior, ...(rebalanced.length ? { reorderedParent: targetParent ?? '' } : {}) });
          if ('title' in after) ctx.runtime.emit('address.changed', { addresses: [address.topic(topic.id)] });
          return entry;
        };
        return after.parentId === undefined ? commit() : status.topology([], topic.id, commit);
      };
      const need = (id: string) => {
        const topic = all.get(id);
        if (!topic) throw new Error(`没有这个主题：${id}`);
        return topic;
      };
      const readLog = (): TreeChange[] => (existsSync(logFile) ? readFileSync(logFile, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as TreeChange) : []);

      const needActive = (id: string) => {
        const topic = need(id);
        if (!live(topic)) throw new HttpError(404, `没有这个主题：${id}`);
        if (topic.archivedAt !== null) throw new HttpError(409, '主题已归档');
        return topic;
      };
      const needDeleted = (id: string) => {
        const topic = all.get(id);
        if (!topic) throw new HttpError(404, '垃圾桶里没有这个主题');
        if (topic.deletedAt === null) throw new HttpError(409, '只能对垃圾桶里的主题执行此操作');
        return topic as Topic & { deletedAt: number };
      };

      // Keep references already stored on the topic, including directories temporarily offline and deleted
      // targets that may be restored. Validate new inputs even when they name an existing reference.
      const normalizeRefs = (id: string, refs: TopicRefInput[], previous: TopicRef[]) => {
        const kept = new Set<TopicRefInput>(previous);
        const previousDirs = previous.filter(isDirRef);
        const keptDirs = new Map(previousDirs.map((ref) => [refKey(ref), ref]));
        const edits = new Map(previousDirs.map((ref) => [ref.refId, ref]));
        const seen = new Set<string>();
        const seenIds = new Set<string>();
        const normalized: TopicRef[] = [];
        for (const ref of refs) {
          const key = refKey(ref);
          if (seen.has(key)) continue;
          seen.add(key);
          if (kept.has(ref)) {
            const stored = ref as TopicRef;
            if (isDirRef(stored)) seenIds.add(stored.refId);
            normalized.push(stored);
            continue;
          }
          const note = ref.note?.trim();
          if (isDirRef(ref)) {
            const path = refPath(ref.path);
            checkDirectory(path);
            if (isOwnTopicDir(id, path)) throw new Error('不能引用本主题自己的目录，主题目录和 tmp 已默认包含在当前主题内');
            const old = ref.refId ? edits.get(ref.refId) : keptDirs.get(key);
            // A directory keeps its number in this topic when it is removed and added again, so earlier res:ref links still open.
            const derived = `ref_${createHash('sha256').update(`${id}\0${path}`).digest('hex').slice(0, 16)}`;
            const refId = old?.refId ?? (seenIds.has(derived) || previousDirs.some((one) => one.refId === derived) ? newId('ref') : derived);
            if (seenIds.has(refId)) throw new Error('不能在同一主题重复使用目录引用编号');
            seenIds.add(refId);
            normalized.push({ refId, path, ...(note ? { note } : {}) });
          } else {
            const topicId = ref.topicId.trim();
            if (topicId === id) throw new Error('不能引用主题自身');
            if (!live(all.get(topicId))) throw new Error(`没有这个主题：${topicId}`);
            normalized.push({ topicId, ...(note ? { note } : {}) });
          }
        }
        return normalized;
      };

      const currentArchives = (log = readLog()) => {
        const latest = new Map<string, TreeChange>();
        for (const change of log) {
          if (change.affected && change.after.archivedAt !== undefined) {
            for (const id of change.affected) latest.set(id, change);
          }
        }
        return latest;
      };
      const applyArchive = (topic: Topic, affected: Topic[], archivedAt: number | null, by: string) => {
        return status.topology(affected.map((t) => t.id), undefined, () => {
          const before = topic.archivedAt;
          const prior = new Map(affected.map((one) => [one.id, ownedTopic({ ...one })]));
          // Write ancestors first when restoring, descendants first when archiving. Notify after the batch.
          for (const t of archivedAt === null ? affected : affected.slice().reverse()) {
            save(ownedTopic({ ...t, archivedAt }));
            t.archivedAt = archivedAt;
          }
          const entry = record(topic.id, { archivedAt: before }, { archivedAt }, by, affected.map((t) => t.id));
          affected.forEach((topic) => announce(topic, { prior: prior.get(topic.id)! }));
          return entry;
        });
      };
      const checkUnarchive = (affected: Topic[]) => {
        const ids = new Set(affected.map((t) => t.id));
        for (const t of affected) {
          const above = pathOf(t.id).slice(0, -1).find((p) => p.archivedAt !== null && !ids.has(p.id));
          if (above) throw new HttpError(409, `上级主题「${above.title}」已归档，请先取消它的归档`);
        }
      };

      const draftRow = (r: Row): DraftEntry => ({
        topicId: r.topic_id as string,
        revision: r.revision as number,
        text: r.text as string,
        replyTo: (r.reply_to as string | null) || null,
        quote: (r.quote as string | null) || null,
        refs: JSON.parse((r.refs as string) || '[]') as DraftRef[],
        updatedAt: (r.updated_at as number) || 0,
      });
      const selectAllDrafts = db.prepare("SELECT topic_id, revision, text, reply_to, quote, refs, updated_at FROM drafts WHERE text <> '' OR refs <> '[]' ORDER BY updated_at DESC");
      const selectDraftsFor = db.prepare("SELECT topic_id, revision, text, reply_to, quote, refs, updated_at FROM drafts WHERE (text <> '' OR refs <> '[]') AND topic_id IN (SELECT value FROM json_each(?)) ORDER BY updated_at DESC");
      const pushedDrafts = push.collection<DraftEntry>('drafts', {
        list: () => (selectAllDrafts.all() as Row[]).filter((r) => live(all.get(r.topic_id as string))).map(draftRow),
      });
      const sameDeletion = (topic: Topic, other: Topic) =>
        other.deletedAt !== null && trashChanges.get(topic.id) === trashChanges.get(other.id);
      const deletionBatch = (root: Topic) => [root, ...under(root.id, true).filter((t) => sameDeletion(root, t))];
      const applyDeletion = (topic: Topic, affected: Topic[], deletedAt: number | null, by: string, parentId = topic.parentId, unlogged = false) => {
        if (deletedAt !== null) {
          // Leaving a topic of another host is about that one alone.
          if (elsewhere(topic.id) && affected.length > 1) {
            throw new HttpError(409, `下面还有主题：${affected.slice(1).map(({ title }) => `「${title}」`).join('、')}。请先把它们移到别处或垃圾桶，再退出「${topic.title}」`);
          }
          keepRemotes(affected.filter((item) => item !== topic));
          // Removing it is leaving it, which drops this host's access. What is said there may talk a member into it.
          if (elsewhere(topic.id) && by !== 'owner') throw new HttpError(403, '退出别的宿主上的主题只能由机主来做');
        }
        const moved = parentId !== topic.parentId;
        return status.topology(affected.map((t) => t.id), moved ? topic.id : undefined, () => {
          const before = { deletedAt: topic.deletedAt, ...(moved ? { parentId: topic.parentId } : {}) };
          const after = { deletedAt, ...(moved ? { parentId } : {}) };
          const changeId = newId('chg');
          const prior = new Map(affected.map((one) => [one.id, ownedTopic({ ...one })]));
          // The root is written last on deletion, and first on restoration.
          for (const item of deletedAt === null ? affected : affected.slice().reverse()) {
            const patch = item === topic ? after : { deletedAt };
            save(ownedTopic({ ...item, ...patch }), unlogged ? null : changeId);
            Object.assign(item, patch);
            if (unlogged) trashChanges.delete(item.id);
            else trashChanges.set(item.id, changeId);
          }
          const ids = affected.map((t) => t.id);
          const affectedDrafts = (selectDraftsFor.all(JSON.stringify(ids)) as Row[]).map(draftRow);
          if (affectedDrafts.length) {
            if (deletedAt === null) pushedDrafts.upsert(affectedDrafts);
            else pushedDrafts.remove(affectedDrafts.map((d) => d.topicId));
          }
          const entry = unlogged ? undefined : record(topic.id, before, after, by, ids, changeId);
          for (const item of affected) announce(item, { prior: prior.get(item.id)!, ...(item === topic ? { trashChanged: ids } : {}) });
          return entry;
        });
      };
      const restoreBatch = (topic: Topic, affected: Topic[], by: string, unlogged?: true): RestoredTopic => {
        let reason: string | undefined;
        if (topic.parentId) {
          const parent = all.get(topic.parentId);
          if (!parent) reason = '原父主题已彻底删除';
          else if (parent.deletedAt !== null) reason = '原父主题仍在垃圾桶';
          else if (topic.archivedAt === null && parent.archivedAt !== null) reason = '原父主题已归档';
          else {
            const depth = pathOf(topic.id, true).length;
            const height = Math.max(...affected.map((t) => pathOf(t.id, true).length - depth + 1));
            if (pathOf(parent.id).length + height > maxDepth()) reason = `原位置超过主题树的 ${maxDepth()} 层上限`;
          }
        }
        applyDeletion(topic, affected, null, by, reason ? null : topic.parentId, unlogged);
        return { topic, restored: affected.map((t) => t.id), movedToRoot: !!reason, ...(reason ? { reason } : {}) };
      };
      const expiry = (deletedAt: number, days: number) => days > 0 ? deletedAt + days * DAY : null;
      const trashRows = (deleted: (Topic & { deletedAt: number })[]) => {
        if (!deleted.length) return [];
        const counts = new Map<string, number>();
        const rows: Omit<TrashTopic, 'underCount'>[] = [];
        const days = config.get<number>('settings', KEEP_DAYS);
        for (const topic of deleted) {
          const { id, title, parentId, deletedAt, archivedAt, tags } = topic;
          const path = pathOf(id, true);
          const batch = path.filter((t) => sameDeletion(topic, t));
          for (const parent of batch.slice(0, -1)) counts.set(parent.id, (counts.get(parent.id) ?? 0) + 1);
          rows.push({
            id, title, parentId, deletedAt, archivedAt, tags, originalPath: path.map((t) => t.title).join(' › '),
            batchRoot: batch[0]!.id, summary: topics.summary(id), expiresAt: expiry(deletedAt, days),
          });
        }
        return rows.map((row) => ({ ...row, underCount: counts.get(row.id) ?? 0 }));
      };
      const trashed = () => [...all.values()].filter((t): t is Topic & { deletedAt: number } => t.deletedAt !== null);
      const erase = (items: Topic[]): string[] => {
        // Topic directories are flat, and a replaced symlink must not point a purge elsewhere.
        for (const item of items) {
          const stat = lstatSync(item.dir, { throwIfNoEntry: false });
          if (dirname(resolve(item.dir)) !== root || (stat && (!stat.isDirectory() || dirname(realpathSync(item.dir)) !== realRoot))) {
            throw new HttpError(409, `不能清理主题目录：${item.id}`);
          }
        }
        const removed: string[] = [];
        try {
          const ordered = items.map((item) => ({ item, depth: pathOf(item.id, true).length })).sort((a, b) => b.depth - a.depth);
          for (const { item } of ordered) {
            removePathSync(item.dir, { recursive: true, force: true });
            all.delete(item.id);
            settings.stored.delete(item.id);
            owners.delete(item.id);
            systems.delete(item.id);
            index.erase(item.id);
            trashChanges.delete(item.id);
            summaryAuthors.delete(item.id);
            removed.push(item.id);
          }
        } finally {
          if (removed.length) {
            ctx.runtime.emit('topic.purged', { topicIds: removed });
            pushedTopics.remove(removed);
          }
        }
        return removed;
      };
      const undoPlan = (id: string) => {
        const history = readLog();
        const entryIndex = history.findIndex((change) => change.id === id);
        const entry = history[entryIndex];
        if (!entry) throw new Error('没有这条改动记录');
        const topic = need(entry.topicId);
        const covered = new Set(entry.affected ?? [entry.topicId]);
        // Creation, unlike restoration, has no affected batch. A later creation ends the old topic's history.
        for (let i = history.length - 1; i > entryIndex; i--) {
          const later = history[i]!;
          if (!later.affected && later.before.deletedAt != null && later.after.deletedAt === null && covered.has(later.topicId)) {
            throw new HttpError(409, `主题编号已重新使用，不能撤销这条记录：${later.topicId}`);
          }
        }
        let affected = [topic];
        if (entry.after.deletedAt != null) {
          if (trashChanges.get(topic.id) !== id) {
            throw new HttpError(409, '删除状态已发生变化，不能撤销这条记录');
          }
          affected = deletionBatch(topic);
        } else if (entry.before.deletedAt != null) {
          affected = [topic, ...under(topic.id)];
          if (!live(topic) || (entry.affected && (
            affected.length !== entry.affected.length || affected.some((t) => !entry.affected!.includes(t.id))
            || trashChanges.get(topic.id) !== id
          ))) throw new HttpError(409, '恢复的主题或子主题已发生变化，不能撤销这条记录');
        } else if (entry.affected) {
          affected = entry.affected.map(need);
        }
        return { entry, topic, affected, history };
      };

      const createTopic = (input: TopicCreateInput & { view?: TopicView | null }, by: string, ownership?: Ownership, remoteId?: string) => {
        if (input.id !== undefined && (typeof input.id !== 'string' || input.id.length > topicCreateIdSchema.maxLength || !TOPIC_ID_PATTERN.test(input.id))) {
          throw new HttpError(400, topicCreateIdSchema.description);
        }
        const id = remoteId ?? input.id ?? newId('top');
        const existing = all.get(id);
        if (existing) throw new HttpError(409, existing.deletedAt !== null ? `主题已在垃圾桶：${id}` : `主题编号已存在：${id}`);
        const now = Date.now();
        const title = input.title?.trim() ?? '';
        const refs = normalizeRefs(id, input.refs ?? [], []);
        const members = normalizeMembers(input.members).filter(Boolean);
        let parentId: string | null = null;
        if (input.parentId) {
          checkParent(input.parentId);
          fits(input.parentId, 1);
          parentId = input.parentId;
        }
        const { maxPos, order: endOrder } = endOrderFor(parentId, undefined, now);
        const topic: Topic = {
          id, title: title || UNTITLED, ...(title ? {} : { autoTitle: true as const }), parentId, tags: input.tags ?? [], refs,
          ...(maxPos !== undefined && maxPos >= now ? { order: endOrder } : {}),
          caps: {}, view: input.view ? normalizeView(input.view) : null, dir: dirOf(id), createdAt: now, lastActiveAt: now, archivedAt: null, deletedAt: null,
          ...(members.length ? { members } : {}),
          ...(input.routing && input.routing.mode !== 'recent' ? { routing: input.routing } : {}),
          ...(input.visibility === 'local' ? { visibility: input.visibility } : {}),
        };
        const initialSummary = normalizeSummary(input.summary ?? '');
        try {
          mkdirSync(topic.dir);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new HttpError(409, `主题目录已存在：${id}`);
          throw error;
        }
        try {
          for (const sub of ['artifacts', 'tmp']) mkdirSync(join(topic.dir, sub));
          writeSummary(id, initialSummary);
          if (initialSummary) summaryAuthors.set(id, { version: summaryVersionOf(initialSummary), by });
          ownedTopic(topic, ownership);
          save(topic);
          if (!remoteId) record(id, { deletedAt: now }, { deletedAt: null }, by);
        } catch (error) {
          removePathSync(topic.dir, { recursive: true, force: true });
          index.erase(id);
          summaryAuthors.delete(id);
          owners.delete(id);
          systems.delete(id);
          throw error;
        }
        all.set(id, topic);
        return announce(topic, { prior: null, ...(refs.some(isDirRef) ? { before: { refs: [] } } : {}) });
      };
      const edit: TopicOwnership['edit'] = (id, input, by, settings) => {
        const topic = needActive(id);
        const source = input as Record<string, unknown>;
        const picked: Record<string, unknown> = {};
        for (const key of TOPIC_PATCH_KEYS) if (Object.hasOwn(source, key)) picked[key] = source[key];
        const { refs, title: rawTitle, ...patch } = picked as TopicPatch;
        const title = rawTitle?.trim();
        const who = patch.members !== undefined ? { members: normalizeMembers(patch.members) } : {};
        // Absent, null (an undone change) and `recent` are one routing; absent, null and `all` are one visibility.
        if (patch.routing !== undefined && JSON.stringify(patch.routing ?? RECENT) === JSON.stringify(topic.routing ?? RECENT)) delete patch.routing;
        if (patch.visibility !== undefined && (patch.visibility ?? 'all') === (topic.visibility ?? 'all')) delete patch.visibility;
        const edited = change(topic, {
          ...patch, ...who, ...(title ? { title } : {}),
          ...(refs ? { refs: normalizeRefs(id, refs, topic.refs) } : {}),
        }, by ?? 'owner', { settings, member: by !== undefined });
        return { topic, change: edited };
      };
      const topics: Topics = {
        list: () => [...all.values()].filter(live).sort((a, b) => b.lastActiveAt - a.lastActiveAt),
        all: () => [...all.values()],
        get: (id) => all.get(id),
        ofFolder: (name) => all.get(name) ?? [...all.values()].find(({ dir }) => dir === join(root, name)),
        children: (id) => index.children(id).map((child) => all.get(child)!),
        hasActiveChildren: index.hasChildren,
        navigationCounts: index.counts,
        page: (view, parentId, q, after, limit) => index.page(view, parentId, q, after, limit).map((id) => all.get(id)!),
        status,
        treeVersion: () => treeVersion,
        path: takesFrom,
        place: pathOf,
        scopeIds(id, scope) {
          if (scope === 'all') return topics.list().map((topic) => topic.id);
          if (scope === 'lineage') return takesFrom(id).map((topic) => topic.id);
          if (!live(all.get(id))) return [];
          return scope === 'subtree' ? [id, ...index.descendants(id, false)] : [id];
        },
        describe(id) {
          const topic = need(id);
          const path = takesFrom(id);
          const summary = topics.summary(id);
          return {
            topic, path: path.map((t) => ({ id: t.id, title: t.title })), level: path.length, maxDepth: maxDepth(),
            summary, summaryVersion: summaryVersionOf(summary),
            above: path.slice(0, -1).map((t) => ({ id: t.id, title: t.title, dir: t.dir, summary: topics.summary(t.id), archivedAt: t.archivedAt })),
            children: topics.children(id).sort(compareTree).map((t) => ({ id: t.id, title: t.title })), refs: topics.refsOf(id),
            topicRefs: topics.topicRefsOf(id), referencedBy: topics.referencedBy(id),
          };
        },
        uses(id, capId, fallback) {
          const said = takesFrom(id).reverse().find((t) => capId in t.caps);
          return said ? said.caps[capId]! : fallback;
        },
        pluginEnabled: (topicId, plugin) => pluginEnabled(topicId ? all.get(topicId) : undefined, plugin),
        pluginCaps() {
          return topicPlugins().map(({ name, title, about, topicCap }) => ({
            id: `plugin:${name}`, title: title ?? name, about, group: '插件', default: topicCap?.default ?? true,
            ...(topicCap?.labels ? { labels: topicCap.labels } : {}),
            enable: { op: 'topics.cap_set', args: { id: `plugin:${name}`, on: true } },
          }));
        },
        refsOf(id) {
          const seen = new Set<string>();
          return takesFrom(id).reverse().flatMap((t) => t.refs.filter(isDirRef)).filter((r) => !seen.has(r.path) && seen.add(r.path));
        },
        topicRefsOf(id) {
          return need(id).refs.filter(isTopicRef).flatMap((ref) => {
            const target = all.get(ref.topicId);
            return live(target) ? [describeRef(target, ref.note)] : [];
          });
        },
        referencedBy(id) {
          return topics.list().flatMap((topic) => {
            const ref = topic.refs.filter(isTopicRef).find((r) => r.topicId === id);
            return ref ? [describeRef(topic, ref.note)] : [];
          });
        },
        create: (input, by = 'owner') => createTopic(input, by),
        attach({ id, title: given, members }) {
          const title = given.trim(), by = elsewhere(id)?.protocol;
          if (!by || elsewhere(id)!.topicId !== id) throw new HttpError(400, '远端主题的编号要带上来源');
          if (!title) throw new HttpError(400, '远端主题要有标题');
          const here = all.get(id);
          if (here && here.deletedAt !== null) restoreBatch(here, [here], by, true);
          const topic = here ?? createTopic({ title }, by, undefined, id);
          change(topic, { title, ...(members ? { members: [...new Set(members)] } : {}) }, by, { unlogged: true });
          return topic;
        },
        update(id, patch, by) {
          return topics.updateWithChange(id, patch, by).topic;
        },
        updateWithChange: (id, input, by) => edit(id, input, by),
        isArchived(id) {
          const topic = all.get(id);
          return live(topic) && topic.archivedAt !== null;
        },
        archiveTargets(id) {
          const topic = need(id);
          if (!live(topic)) throw new HttpError(404, `没有这个主题：${id}`);
          needLocal(topic);
          if (topic.archivedAt !== null) return [];
          const below = under(id).filter((t) => t.archivedAt === null);
          keepRemotes(below);
          return [topic, ...below];
        },
        archive(id, by = 'owner') {
          const affected = topics.archiveTargets(id);
          if (affected.length) return applyArchive(affected[0]!, affected, Date.now(), by);
        },
        unarchive(id, by = 'owner') {
          const topic = need(id);
          if (!live(topic)) throw new HttpError(404, `没有这个主题：${id}`);
          needLocal(topic);
          if (topic.archivedAt === null) return;
          const latest = currentArchives();
          const batch = latest.get(id);
          const affected = [topic, ...under(id).filter((t) => batch && t.archivedAt === topic.archivedAt && latest.get(t.id) === batch)];
          checkUnarchive(affected);
          return applyArchive(topic, affected, null, by);
        },
        remove(id, by = 'owner') {
          const topic = need(id);
          if (!live(topic)) throw new HttpError(404, `没有这个主题：${id}`);
          return applyDeletion(topic, [topic, ...under(id)], Date.now(), by)!;
        },
        trash: () => trashRows(trashed().sort((a, b) => b.deletedAt - a.deletedAt)),
        restore(id, by = 'owner') {
          const topic = needDeleted(id);
          return restoreBatch(topic, deletionBatch(topic), by);
        },
        purge(id) {
          const topic = needDeleted(id);
          // Nothing left together with a remote topic, so what is in the trash below it was put there by itself.
          return erase(elsewhere(topic.id) ? [topic] : [topic, ...under(id, true).filter((t) => t.deletedAt !== null)]);
        },
        emptyTrash: () => erase(trashed()),
        purgeExpired() {
          const days = config.get<number>('settings', KEEP_DAYS);
          if (days === 0) return;
          const now = Date.now();
          const expired = trashed().filter((t) => expiry(t.deletedAt, days)! <= now);
          if (!expired.length) return;
          try {
            const ids = erase(expired);
            log('topics', `自动清理了 ${ids.length} 个到期主题：${ids.join('、')}`);
          } catch (error) {
            log('topics', '清理到期主题失败', error);
          }
        },
        touch(id) {
          const topic = need(id);
          topic.lastActiveAt = Date.now();
          save(topic);
          announce(topic);
        },
        noteActivity(id, at) {
          const topic = all.get(id);
          if (!topic || at <= topic.lastActiveAt) return;
          topic.lastActiveAt = at;
          index.write(topic);
        },
        summary(id) {
          const file = summaryFile(id);
          return existsSync(file) ? normalizeSummary(readFileSync(file, 'utf8')) : '';
        },
        summaryVersion(id) {
          return summaryVersionOf(topics.summary(id));
        },
        setSummary(id, text, by = 'owner', opts) {
          const topic = needActive(id);
          needLocal(topic, 403);
          const currentSummary = topics.summary(id);
          const currentVersion = summaryVersionOf(currentSummary);
          const expected = opts?.expectedVersion;
          const author = summaryAuthors.get(id);
          const writtenBySelf = author !== undefined && author.version === currentVersion && author.by === by;
          const unwrittenEmpty = currentSummary === '' && author === undefined;
          if (expected !== undefined) {
            if (expected !== currentVersion) {
              throw summaryConflictError({ expectedVersion: expected, currentSummary, currentVersion });
            }
          } else if (!writtenBySelf && !unwrittenEmpty) {
            throw summaryConflictError({ currentSummary, currentVersion });
          }
          writeSummary(id, text);
          const nextVersion = summaryVersionOf(text);
          summaryAuthors.set(id, { version: nextVersion, by });
          save(topic);
          record(id, {}, {}, by);
          announce(topic);
          return nextVersion;
        },
        log: (limit = 50) => readLog().slice(-limit).reverse(),
        undoTargets: (id) => undoPlan(id).affected.map((t) => t.id),
        undo(changeId, by = 'owner') {
          const { entry, topic, affected, history } = undoPlan(changeId);
          if (entry.before.archivedAt !== undefined && entry.after.archivedAt !== undefined) {
            const latest = currentArchives(history);
            if (affected.some((t) => !live(t) || t.archivedAt !== entry.after.archivedAt || latest.get(t.id) !== entry)) {
              throw new HttpError(409, '归档状态已发生变化，不能撤销这条记录');
            }
            if (entry.before.archivedAt === null) checkUnarchive(affected);
            else {
              const ids = new Set(affected.map((t) => t.id));
              if (affected.some((t) => topics.children(t.id).some((child) => child.archivedAt === null && !ids.has(child.id)))) {
                throw new HttpError(409, '主题下已有新的活跃子主题，不能撤销这条记录');
              }
            }
            applyArchive(topic, affected, entry.before.archivedAt, by);
            return;
          }
          if (entry.after.deletedAt != null) restoreBatch(topic, affected, by);
          // Undo creation or a restoration by returning its subtree to the trash.
          else if (entry.before.deletedAt != null) applyDeletion(topic, affected, Date.now(), by);
          else {
            const activeTopic = needActive(topic.id);
            const { order: _dropOrder, pinned: _dropPinned, ...restBefore } = entry.before as Partial<Editable> & { pinned?: unknown };
            let placement: OrderPlacement | undefined;
            if (entry.beforeAnchor) {
              const targetParent = restBefore.parentId !== undefined ? restBefore.parentId : activeTopic.parentId;
              const isReorderOnly = restBefore.parentId === undefined;
              if (isReorderOnly && (activeTopic.parentId ?? null) !== (entry.beforeAnchor.parentId ?? null)) {
                throw new HttpError(409, '主题已移动到其他层级，无法撤销此排序');
              }
              const sibs = activeSiblings(targetParent, activeTopic.id);
              const { afterId, beforeId } = entry.beforeAnchor;
              const pIdx = afterId ? sibs.findIndex((s) => s.id === afterId) : -1;
              const nIdx = beforeId ? sibs.findIndex((s) => s.id === beforeId) : -1;
              if (afterId && beforeId) {
                if (pIdx >= 0 && nIdx >= 0) {
                  if (pIdx > nIdx) throw new HttpError(409, '原相邻主题顺序已变化，无法可靠撤销此排序');
                  placement = { kind: 'after', id: afterId };
                } else if (pIdx >= 0) placement = { kind: 'after', id: afterId };
                else if (nIdx >= 0) placement = { kind: 'before', id: beforeId };
                else if (sibs.length === 0) placement = { kind: 'end' };
                else throw new HttpError(409, '原相邻主题已不在该层级，无法可靠撤销此排序');
              } else if (beforeId) {
                if (nIdx >= 0) placement = { kind: 'before', id: beforeId };
                else if (sibs.length === 0) placement = { kind: 'end' };
                else throw new HttpError(409, '原相邻主题已不在该层级，无法可靠撤销此排序');
              } else if (afterId) {
                if (pIdx >= 0) placement = { kind: 'after', id: afterId };
                else if (sibs.length === 0) placement = { kind: 'end' };
                else throw new HttpError(409, '原相邻主题已不在该层级，无法可靠撤销此排序');
              } else {
                placement = { kind: 'end' };
              }
            }
            if (Object.keys(restBefore).length || placement) change(activeTopic, restBefore, by, placement ? { placement } : undefined);
          }
        },
        drafts: () => pushedDrafts.list(),
        draftsOf: (id) => (db.prepare("SELECT topic_id, revision, text, reply_to, quote, refs, updated_at FROM drafts WHERE topic_id = ? AND (text <> '' OR refs <> '[]')").all(id) as Row[]).map(draftRow),
        draft(id) {
          const row = db.prepare('SELECT revision, text, reply_to, quote, refs FROM drafts WHERE topic_id = ?').get(id) as Row | undefined;
          return row
            ? {
              revision: row.revision as number,
              text: row.text as string,
              replyTo: (row.reply_to as string | null) || null,
              quote: (row.quote as string | null) || null,
              refs: JSON.parse((row.refs as string) || '[]') as DraftRef[],
            }
            : { revision: 0, text: '', replyTo: null, quote: null, refs: [] };
        },
        saveDraft(id, revision, text, opts = {}) {
          const replyTo = opts.replyTo?.trim() || null;
          const quote = opts.quote?.trim() || null;
          if (replyTo && quote) throw new HttpError(400, '草稿不能同时设置回复和引用目标');
          const refs = opts.refs ?? [];
          const stored = topics.draft(id);
          if (stored.revision !== revision) return { ...stored, conflict: true };
          const now = Date.now();
          const nextRevision = revision + 1;
          const refsJson = JSON.stringify(refs);
          db.prepare('INSERT INTO drafts (topic_id, revision, text, reply_to, quote, refs, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(topic_id) DO UPDATE SET revision = excluded.revision, text = excluded.text, reply_to = excluded.reply_to, quote = excluded.quote, refs = excluded.refs, updated_at = excluded.updated_at')
            .run(id, nextRevision, text, replyTo, quote, refsJson, now);
          const hadContent = stored.text !== '' || stored.refs.length > 0;
          const hasContent = text !== '' || refs.length > 0;
          const entry: DraftEntry = {
            topicId: id,
            revision: nextRevision,
            text,
            replyTo,
            quote,
            refs: JSON.parse(refsJson) as DraftRef[],
            updatedAt: now,
          };
          const notify = () => {
            if (hasContent && live(all.get(id))) pushedDrafts.upsert([entry]);
            else if (hadContent) pushedDrafts.remove([id]);
            status.refresh('drafts', id);
          };
          if (opts.afterCommit) opts.afterCommit(notify);
          else notify();
          return { revision: nextRevision, text, replyTo, quote, refs };
        },
        clearDraft(id) {
          const stored = topics.draft(id);
          if (!stored.text && !stored.replyTo && !stored.quote && !stored.refs.length && stored.revision === 0) return;
          const hadContent = stored.text !== '' || stored.refs.length > 0;
          db.prepare('INSERT INTO drafts (topic_id, revision, text, reply_to, quote, refs, updated_at) VALUES (?, ?, ?, NULL, NULL, ?, ?) ON CONFLICT(topic_id) DO UPDATE SET revision = excluded.revision, text = excluded.text, reply_to = NULL, quote = NULL, refs = excluded.refs, updated_at = excluded.updated_at')
            .run(id, stored.revision + 1, '', '[]', Date.now());
          if (hadContent) pushedDrafts.remove([id]);
          status.refresh('drafts', id);
        },
      };
      // The directories are authoritative, including after an interrupted purge.
      db.prepare('DELETE FROM drafts WHERE topic_id NOT IN (SELECT value FROM json_each(?))').run(JSON.stringify([...all.keys()]));
      const draftCounts = db.prepare("SELECT topic_id, count(*) AS count FROM drafts WHERE text <> '' OR refs <> '[]' GROUP BY topic_id");
      const draftCountsFor = db.prepare("SELECT topic_id, count(*) AS count FROM drafts WHERE (text <> '' OR refs <> '[]') AND topic_id IN (SELECT value FROM json_each(?)) GROUP BY topic_id");
      ctx.effect(status.source('drafts', (ids) => {
        const rows = (ids ? draftCountsFor.all(JSON.stringify([...ids])) : draftCounts.all()) as { topic_id: string; count: number }[];
        return new Map(rows.map(({ topic_id, count }) => [topic_id, count]));
      }));
      const deleteDrafts = db.prepare('DELETE FROM drafts WHERE topic_id IN (SELECT value FROM json_each(?))');
      ctx.on('topic.purged', ({ topicIds }) => {
        if (!topicIds.length) return;
        const idsJson = JSON.stringify(topicIds);
        const removed = (selectDraftsFor.all(idsJson) as Row[]).map((r) => r.topic_id as string);
        deleteDrafts.run(idsJson);
        pushedDrafts.remove(removed);
      });
      const sweep = setInterval(topics.purgeExpired, 15 * 60_000).unref();
      ctx.effect(() => clearInterval(sweep));
      ctx.phase(Phase.TOPIC_CONTEXT, { title: '主题说明的补充上下文', group: '主题页', about: '供成员查看主题说明和进入主题首轮时附加的结构化上下文（如产物、规划）。', order: 90, mode: 'pipeline' });
      ctx.phase(Phase.TOPIC_CAPS, { title: '主题可用的能力', group: '主题页', about: '一个主题可以启用或停用的东西：skill、MCP 服务、工具组和主题能力。', order: 91, mode: 'pipeline' });
      ownerships.set(topics, {
        declareOptions: settings.declare, optionForm: settings.form, edit,
        create: (input, plugin) => createTopic(input, `plugin:${plugin}`, { plugin }),
        ensureSystem() {
          const existing = [...all.values()].find((topic) => topic.system === true && live(topic));
          const result = existing ?? createTopic({ title: SYSTEM_TITLE, summary: SYSTEM_SUMMARY }, 'system', { system: true });
          for (const old of all.values()) {
            if (old.system === true && old.deletedAt !== null && old.id !== result.id) {
              systems.delete(old.id);
              save(old);
              announce(old);
            }
          }
          return result;
        },
        bind(id, plugin) {
          const topic = need(id);
          if ((topic.plugin ?? null) === plugin) return topic;
          if (plugin === null) owners.delete(id);
          else owners.set(id, plugin);
          save(topic);
          return announce(topic);
        },
        archivedBy(id) {
          const topic = all.get(id);
          if (!topic || topic.archivedAt === null) return undefined;
          return currentArchives().get(id)?.by;
        },
        autoTitle(id, title) {
          const topic = needActive(id);
          const trimmed = title.trim();
          if (!trimmed || topic.autoTitle !== true) return topic;
          change(topic, { title: trimmed }, 'owner', { keepAutoTitle: true });
          return topic;
        },
      });
      ctx.when('console', (registry) => registry.registerLabels(({ addresses }) => {
        const labels: Record<string, string> = Object.create(null);
        for (const href of addresses) {
          const { topicId, messageId } = conversationAt(href) ?? {};
          if (!topicId || messageId) continue;
          const topic = all.get(topicId);
          if (!topic || topic.deletedAt !== null) continue;
          labels[href] = topic.title;
        }
        return labels;
      }));
      ctx.provide('topics', topics);
      topicOps(ctx);
    },
  };
}
