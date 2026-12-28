import { appendFileSync, closeSync, existsSync, openSync, readSync } from 'node:fs';
import { basename, join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import type { Plugin } from '../runtime/runtime.ts';
import { attachmentInputPath, attachmentLocation, referenceAttachment, saveAttachment } from './attachments.ts';
import type { AttachmentLocation, SavedAttachment } from './attachments.ts';
export type { SavedAttachment } from './attachments.ts';
import { HttpError, sendUserFile } from './entry.ts';
import { OWNER_ID } from './members.ts';
import { stripMentionMarks } from './mentions.ts';
import { createMessageSearch, searchLine, type SearchMessages } from './message-search.ts';
import { array, object } from './ops.ts';
import { dialogueParts, normalizeSteps, stepSummary } from './parts.ts';
import type { StepSummary } from './parts.ts';
import { ensureIndex } from './store.ts';
import { requireTopic } from './topics.ts';
import { messageSchema } from './types.ts';
import type { Message, MessageStatus, Part, Sender } from './types.ts';
import { log, newId } from './util.ts';

const stringValue = { type: 'string' } as const;
const booleanValue = { type: 'boolean' } as const;
export const deletedReferences = { replyToDeleted: booleanValue, threadDeleted: booleanValue };
const countValue = { type: 'integer', minimum: 0 } as const;
export type MessageReceiptState = 'answered' | 'read' | 'failed' | 'canceled';
export type MessageReceipt = { replyId: string; state: MessageReceiptState };
export type MessageReceipts = Record<string, MessageReceipt>;
const receiptOutput = object({
  replyId: stringValue,
  state: { type: 'string', enum: ['answered', 'read', 'failed', 'canceled'] },
}, ['replyId', 'state']);
export const messageOutput = {
  ...messageSchema,
  properties: {
    ...messageSchema.properties,
    ...deletedReferences,
    gist: stringValue,
    model: stringValue,
    modelMismatch: stringValue,
    readBy: { type: 'object' as const, additionalProperties: receiptOutput },
  },
};

export function messagePreview<T extends Message>(message: T): T & { steps?: StepSummary } {
  const inline = stepSummary(message.parts);
  if (!inline.count) return message;
  return { ...message, parts: dialogueParts(message.parts), steps: message.steps ?? inline };
}

/** Stream a UTF-8 JSONL file line by line without loading the whole file into memory at once. */
function forEachLine(file: string, visit: (line: string) => void): void {
  const fd = openSync(file, 'r');
  try {
    const buffer = Buffer.allocUnsafe(64 * 1024);
    const decoder = new StringDecoder('utf8');
    let tail = '';
    while (true) {
      const n = readSync(fd, buffer, 0, buffer.length, null);
      if (n === 0) break;
      const chunk = tail + decoder.write(buffer.subarray(0, n));
      let start = 0;
      while (true) {
        const nl = chunk.indexOf('\n', start);
        if (nl < 0) break;
        const line = chunk.slice(start, nl);
        if (line) visit(line.endsWith('\r') ? line.slice(0, -1) : line);
        start = nl + 1;
      }
      tail = chunk.slice(start);
    }
    const last = tail + decoder.end();
    if (last) visit(last.endsWith('\r') ? last.slice(0, -1) : last);
  } finally {
    closeSync(fd);
  }
}

export type MessageHead = Pick<Message, 'id' | 'seq' | 'from' | 'to' | 'replyTo' | 'thread' | 'content' | 'status' | 'createdAt'>;
export type MessageView = 'timeline' | 'floors';

export type MessageLocation =
  | { status: 'missing' }
  | { status: 'deleted' }
  | { status: 'live'; id: string; thread: string | null; threadSeq: number | null; floorSeq: number | null }
  | { status: 'ok'; id: string; seq: number; thread: string | null; threadSeq: number | null; floorSeq: number };

interface MessageReader {
  get(id: string, opts?: { includeDeleted?: boolean }): Message | undefined;
  locate(topicId: string, messageId: string): MessageLocation;
  /** Latest visible undeleted reply receipt per member for each requested visible source message in this topic. */
  receipts(topicId: string, sourceIds: Iterable<string>): Map<string, MessageReceipts>;
  floorCount(topicId: string, root: string, scope: Message['visibility']): number;
  /** A page of the history, oldest first. With `from`, begin at that sequence and page forward up to `before`. With a thread anchor, read back from that message, inclusive. */
  page(topicId: string, opts?: { before?: number; after?: number; from?: number; limit?: number; view?: MessageView; thread?: string }): Message[];
  /** All visible messages from the start of an already loaded range, including its revisions. */
  range(topicId: string, from: number, view?: MessageView): Message[];
  /** Who said what to whom since a time, oldest first, without reading the parts: for scanning a floor cheaply. */
  heads(topicId: string, since: number): MessageHead[];
  /** Search visible, positioned messages in non-deleted topics, newest first. */
  search: SearchMessages;
}

/**
 * The history of a topic. A message has a position (`seq`) once it has been said: an input when it enters
 * the history, a reply when its turn ends. Until then a reply is "processing" and has no position.
 *
 * Reopening a reply keeps its position. Every message that gets a position is also appended, as one JSON line, to `channel.jsonl` in its topic's
 * folder: the raw record people and agents can read and grep. The host only ever appends to it. A revision
 * (such as a card answer) or a deletion adds a line under the same id. Until a reply gets a position, its parts live
 * only in its turn trace; its message row keeps the step count. The tables index that record.
 */
export type MessageTurnRef = { turnId: string; priorParts: number };

/** Host-internal write hooks for deferred turn-failure settlement without widening the public Messages service. */
export interface MessageOwnership {
  closeReplyDeferred(
    id: string,
    result: { content: string; parts: Part[]; steps?: StepSummary; status: Exclude<MessageStatus, 'processing'>; to?: string[]; visibility?: Message['visibility']; reason?: string; read?: string[] },
    settle?: (message: Message) => void,
  ): { message: Message; firstAppend: boolean; openRead: string[] };
  finishDeferredReply(
    id: string,
    opts: { firstAppend: boolean; openRead: readonly string[]; addTo: readonly string[]; onCommit?: (message: Message) => void },
  ): Message;
  appendRecipients(
    id: string,
    to: readonly string[],
    onCommit?: (message: Message | undefined) => void,
    opts?: { ensureChannelRecord?: boolean },
  ): Message | undefined;
}

const ownership = new WeakMap<Messages, MessageOwnership>();
export function messageOwnership(messages: Messages): MessageOwnership {
  const owner = ownership.get(messages);
  if (!owner) throw new Error('messages service has no ownership handle');
  return owner;
}

export interface Messages extends MessageReader {
  forMember(memberId: string): MessageReader;
  /** The original message for delivery, recovery and execution review. */
  stored: MessageReader['get'];
  /** The recorded audience, including for a deleted reply retained in the turn history. */
  storedRouting(id: string): Routing | undefined;
  /** Of these ids, the ones a member cannot see: stored for others only (`hidden`) or not stored at all (`missing`). */
  unseen(ids: readonly string[], memberId: string): Map<string, 'hidden' | 'missing'>;
  /** Save one binary attachment into the topic's attachments folder, numbering collisions. */
  saveAttachment(topicId: string, name: string, data: Uint8Array): SavedAttachment;
  /** Resolve a topic-bound attachment name for validation, reading and preview. */
  attachment(topicId: string, path: string): AttachmentLocation | undefined;
  /** Add a complete message, optionally recording related state in the same transaction. */
  publish(input: Pick<Message, 'visibility' | 'threadable'> & { id?: string; topicId: string; from: Sender; content: string; to?: string[]; replyTo?: string; attachments?: string[]; note?: string; parts?: Part[]; steps?: StepSummary; read?: string[] }, recordChange?: (message: Message) => void): Message;
  /**
   * Register work that must be recorded in the same transaction as a newly appended message (a reply taking its
   * position included). It runs after the message row and caller bookkeeping, before the channel file is appended;
   * throwing rolls the whole append back. Undone when the caller's plugin unloads via ctx.effect.
   */
  onAppend(fn: (message: Message) => void): () => void;
  /**
   * Say a message again as it is now (a card that was answered): one more line in the channel file under the same
   * id and position, and the index holds the last one. `tell`: these members are handed it to read, again if they
   * had read it; they become ones it is for.
   */
  revise(id: string, now: { content: string; parts: Part[]; steps?: StepSummary; tell?: string[] }, recordChange?: () => void): Message;
  /** Messages containing a matching structured part, oldest first. Includes replies being processed. */
  withPart(filter: { type: Part['type']; state?: string; topicId?: string }): Message[];
  /** Open the bubble a turn will fill. */
  openReply(input: Pick<Message, 'visibility'> & { topicId: string; memberId: string; turnId: string; replyTo?: string }): Message;
  /** Start a new attempt on a positioned reply, keeping its existing content and address. */
  reopenReply(id: string, turnId: string): Message;
  /** Save the accumulated step count of a reply still being written; its parts live in the turn trace until closeReply. */
  checkpointReply(id: string, steps?: StepSummary): void;
  /** Close a reply: store what was produced and give it its position. */
  closeReply(id: string, result: { content: string; parts: Part[]; steps?: StepSummary; status: Exclude<MessageStatus, 'processing'>; to?: string[]; visibility?: Message['visibility']; reason?: string; read?: string[] }, settle?: (message: Message) => void): Message;
  /** Remove an unfinished reply that never had a channel position. */
  discardReply(id: string): void;
  /** Record a completed turn on a message it already published at that message's original position. */
  attachTurn(id: string, turn: { turnId: string; parts: Part[]; steps?: StepSummary; read: string[] }): Message;
  /** Hide a completed message from the history and record who deleted it and when. */
  remove(id: string, by: string): { id: string; topicId: string; deletedAt: number; deletedBy: string };
  /** Reparent a message. Its descendants follow it, without changing delivery or sequence. */
  move(id: string, replyTo: string | null, by: string): Message;
  deletedIds(ids: Iterable<string>): Set<string>;
  /** The latest published reply that accounts for this message on its `read` list. */
  readBy(id: string): Message | undefined;
  /** Context after `seq`, through `cutoff`, that `memberId` did not write. `floor` and `visibility` scope it; `latest` keeps only the last N matches. */
  after(topicId: string, seq: number, memberId: string, cutoff?: number, opts?: { floor?: string | null; visibility?: Message['visibility']; latest?: number }): Message[];
  /** Positioned visible messages before `before` on the main line or in one floor, oldest first. */
  floorBefore(topicId: string, before: number, memberId: string, floor: string | null, visibility?: Message['visibility']): Message[];
  /** Visible messages after a read position, excluding what the reader wrote. */
  countAfter(topicId: string, seq: number, memberId: string): number;
  /** Sparse grouped counts, with read positions supplied by their owner. */
  countsAfter(positions: ReadonlyMap<string, number>, memberId: string, ids?: ReadonlySet<string>): Map<string, number>;
  lastSeq(topicId: string): number;
  /** Members with a visible completed reply, in order of their most recent reply. */
  repliers(topicId: string): string[];
  /** The member whose completed reply is the most recent in the topic. */
  lastReplier(topicId: string): string | undefined;
  /** Positioned, non-deleted messages sent by any of `senders` in `topicId`, newest first, with their recipients. */
  recentBySenders(topicId: string, senders: readonly string[]): Iterable<{ id: string; to: string[] }>;
  /** Replies still open (left over from a host that stopped while they ran). */
  openReplies(): Message[];
  /** Ordered turn attempts persisted for a message in channel.jsonl, rebuildable without a2a_turns. */
  turnsOf(id: string): MessageTurnRef[];
}

declare module '../runtime/runtime.ts' {
  interface Services {
    messages: Messages;
  }
  interface Events {
    'message.appended': { message: Message };
    /** A message that is already in the channel is now something else. `tell`: the members it is handed to because of that. */
    'message.changed': { message: Message; tell: string[] };
    'message.deleted': { topicId: string; id: string; by: string; at: number };
  }
}

/** Preserve the state of references even when their targets are outside the current page. */
export function withDeletedRefs<T extends { replyTo?: string | null; thread?: string | null }>(messages: Messages, items: T[]) {
  const ids = new Set<string>();
  for (const { replyTo, thread } of items) {
    if (replyTo) ids.add(replyTo);
    if (thread) ids.add(thread);
  }
  const deleted = messages.deletedIds(ids);
  if (!deleted.size) return items;
  return items.map((item) => ({
    ...item,
    ...(item.replyTo && deleted.has(item.replyTo) ? { replyToDeleted: true } : {}),
    ...(item.thread && deleted.has(item.thread) ? { threadDeleted: true } : {}),
  }));
}

const relaySentences = new Intl.Segmenter('zh', { granularity: 'sentence' });
const RELAY_LEAD = /^(?:(?:#{1,6}|[-+*]|\d+[.)])\s+|>\s*|@[^\s,，、:：;；。!?！？]+[\s,，、:：;；。!?！？]*)+/;

export function relayBrief(content: string, summary?: string): string {
  const supplied = summary?.trim();
  let brief = (supplied || content.trimStart().replace(RELAY_LEAD, '')).replace(/\s+/g, ' ').trim();
  if (!supplied) brief = relaySentences.segment(brief).containing(0)?.segment.trimEnd() ?? '';
  const limit = supplied ? 120 : 80;
  const characters = [...brief];
  return characters.length > limit ? `${characters.slice(0, limit).join('')}…` : brief;
}

/** Project stored topic or message references next to the sender in a text-only channel view. */
export function referenceMark(message: Pick<Message, 'parts'>): string {
  const marks = message.parts
    .filter((p): p is Extract<Part, { type: 'reference' }> => p.type === 'reference')
    .map((ref) => {
      const title = ref.title.replace(/[[\]\\]/g, '\\$&');
      const to = ref.recipients?.length ? ' · ' + ref.recipients.join(', ') : '';
      const brief = ref.summary ? ` ${ref.summary}` : '';
      return `${ref.dir === 'in' ? '↙' : '↗'} [${title}](#${ref.address})${to}${brief}`;
    });
  return marks.length ? ` ${marks.join(' · ')}` : '';
}

function attachmentMarks(files: string[]) {
  const byMark = new Map(files.map((path) => [`[${basename(path)}]`, path]));
  const exact = [...byMark.keys()].sort((a, b) => b.length - a.length).map((mark) => mark.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  return { byMark, pattern: exact.join('|') };
}

/** Keep attachment marks from crowding the message's opening words out of a short excerpt. */
export function withoutLeadingAttachments(message: Pick<Message, 'content' | 'attachments'>): string {
  const body = message.content.trim();
  if (!message.attachments.length) return body;
  const { pattern } = attachmentMarks(message.attachments);
  return body.replace(new RegExp(`^(?:(?:${pattern})\\s*)+`), '').trim() || body;
}

/** Every reader names a message in at most a line of about 60 characters; the rest of a long reply stays out of the gist. */
const GIST_LIMIT = 200;

/**
 * The words that stand for a message when it is named in a few of them (a floor head, a quoted reply). A member's
 * reply that worked through tools opens with what it set out to do ("let me read the RFC first") and ends with what
 * it found, so its last piece of text stands for it. A trailing NO_REPLY is a control word, not something said.
 */
export function messageGist(message: Pick<Message, 'content' | 'attachments' | 'parts'>): string {
  const said = message.parts.flatMap((part) => {
    const text = part.type === 'text' ? part.text.trim() : '';
    return text && text !== 'NO_REPLY' ? [text] : [];
  });
  const gist = said.length > 1 ? said[said.length - 1]! : withoutLeadingAttachments(message);
  return [...gist.slice(0, GIST_LIMIT * 2)].slice(0, GIST_LIMIT).join('');
}
/** Whether a message says anything: text, structured parts or attachments. An empty reply only settles what it read. */
export function hasContent(m: Pick<Message, 'content' | 'parts' | 'attachments'>): boolean {
  return m.content !== '' || m.parts.length > 0 || m.attachments.length > 0;
}
const HAS_CONTENT = "(content != '' OR parts != '[]' OR attachments != '[]')";

function receiptState(status: MessageStatus | null, turnId: string | null, hasTextOrMedia: boolean): MessageReceiptState {
  if (status === 'failed') return 'failed';
  if (status === 'canceled') return 'canceled';
  if (status === 'completed' && turnId && !hasTextOrMedia) return 'read';
  return 'answered';
}

/** A message as it leaves the host: the state of its references, read receipts, and the words that stand for it. */
export function messagesOut(messages: Messages, items: Message[], viewerId: string | null = OWNER_ID) {
  const withRefs = withDeletedRefs(messages, items);
  const reader = viewerId === null ? messages : messages.forMember(viewerId);
  const receiptsById = new Map<string, MessageReceipts>();
  const byTopic = new Map<string, string[]>();
  for (const item of items) {
    let list = byTopic.get(item.topicId);
    if (!list) {
      list = [];
      byTopic.set(item.topicId, list);
    }
    list.push(item.id);
  }
  for (const [topicId, ids] of byTopic) {
    for (const [id, map] of reader.receipts(topicId, ids)) receiptsById.set(id, map);
  }
  return withRefs.map((message) => {
    const readBy = receiptsById.get(message.id);
    return { ...message, gist: messageGist(message), ...(readBy ? { readBy } : {}) };
  });
}

/** Name each referenced attachment alongside its full path. */
export function withFiles(message: Pick<Message, 'content' | 'attachments'>, dir: string): string {
  if (!message.attachments.length) return message.content;
  const { byMark, pattern } = attachmentMarks(message.attachments);
  const pointed = new Set<string>();
  const text = message.content.replace(new RegExp(pattern, 'g'), (mark) => {
    const path = byMark.get(mark)!;
    pointed.add(path);
    return `[${basename(path)}：${attachmentInputPath(dir, path)}]`;
  });
  const rest = message.attachments.filter((path) => !pointed.has(path)).map((path) => attachmentInputPath(dir, path));
  return rest.length ? `${text}\n（附件：${rest.join('、')}）`.trim() : text;
}

type Row = Record<string, string | number | null>;
type Tombstone = { op: 'delete'; id: string; by: string; at: number };

export function visibleTo(
  visibility: Message['visibility'],
  memberId?: string | null,
  isExternal: (id: string) => boolean = () => false,
): boolean {
  if (visibility === undefined || visibility === 'all') return true;
  if (memberId == null) return false;
  return visibility === 'local' ? !isExternal(memberId) : visibility.includes(memberId);
}

/** Narrow several visibility scopes to the audience that satisfies every one of them. */
export function narrowVisibility(
  scopes: readonly Message['visibility'][],
  isExternal: (id: string) => boolean = () => false,
): Message['visibility'] {
  const list = scopes.find((scope): scope is string[] => Array.isArray(scope));
  if (list) return list.filter((id) => scopes.every((scope) => visibleTo(scope, id, isExternal)));
  return scopes.includes('local') ? 'local' : undefined;
}

function sameVisibilityScope(a: Message['visibility'], b: Message['visibility']): boolean {
  if (a === b) return true;
  if ((a === undefined || a === 'all') && (b === undefined || b === 'all')) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    const left = [...new Set(a)].sort();
    const right = [...new Set(b)].sort();
    return left.length === right.length && left.every((id, index) => id === right[index]);
  }
  return false;
}

/** May a message with this visibility appear in the background of a turn with that visibility? */
export function visibleInTurn(
  messageVisibility: Message['visibility'],
  memberId: string,
  turnVisibility?: Message['visibility'],
  isExternal: (id: string) => boolean = () => false,
): boolean {
  if (!visibleTo(messageVisibility, memberId, isExternal)) return false;
  if (Array.isArray(turnVisibility)) return turnVisibility.every((id) => visibleTo(messageVisibility, id, isExternal));
  // A local turn is read by every local member: a list could reach one it does not name.
  if (turnVisibility === 'local') return !Array.isArray(messageVisibility);
  return visibleTo(messageVisibility, null);
}

type Routing = Pick<Message, 'to' | 'visibility'>;
// The routing cell of older rows is just the recipient list. Keep the scope with that list in the same index.
const pack = (to: string[], visibility: Message['visibility']) => JSON.stringify(visibility === undefined ? to : { to, visibility });
function routing(raw: string): Routing {
  const value = JSON.parse(raw) as string[] | Routing;
  return Array.isArray(value) ? { to: value } : value;
}

/** The first line of what a message says, as the short name of a link to it. Empty when that line names nothing. */
export function referenceExcerpt(content: string): string {
  const [first = ''] = stripMentionMarks(content).trimStart().split(/\r?\n/, 1);
  if (/^(?:```|~~~|---\s*$)/.test(first)) return '';
  const text = searchLine(first.replace(/^(?:(?:#{1,6}|[-+*]|\d+[.)])\s+|>\s*)+/, '')
    .replace(/!?\[([^\]]*)\]\((?:[^()]|\([^()]*\))*\)/g, '$1')
    .replace(/(`+|\*{1,3}|__)(.+?)\1/g, '$2'));
  if (/^(?:msg|plan)_[a-z0-9]+$/.test(text)) return '';
  const characters = [...text];
  return characters.length > 52 ? characters.slice(0, 52).join('') + '…' : text;
}

export const messagesPlugin: Plugin = {
  name: 'messages',
  core: true,
  start(ctx) {
    const store = ctx.get('store');
    const topics = ctx.get('topics');
    const push = ctx.get('push');
    const members = ctx.get('members');
    const { db } = store;
    // Not deterministic: `'local'` follows who is external on this host.
    db.function('message_visible', (route, memberId) =>
      Number(visibleTo(routing(route as string).visibility, memberId as string | null, members.isExternal)));
    const COLUMNS = ['id', 'topic_id', 'seq', 'from_kind', 'from_id', 'to_members', 'reply_to', 'root', 'threadable', 'attachments', 'content', 'parts', 'steps', 'status', 'turn_id', 'retry_of', 'note', 'terminal_reason', 'read_ids', 'created_at', 'deleted_at', 'deleted_by'];
    const PARTS_COLUMNS = ['message_id', 'topic_id', 'type', 'state'];
    const PART_INDEXES = ['message_parts_message', 'message_parts_lookup'];
    const PART_TRIGGERS = ['messages_parts_ai', 'messages_parts_au', 'messages_parts_ad'];
    const TURNS_COLUMNS = ['message_id', 'topic_id', 'seq_order', 'turn_id', 'prior_parts'];
    const TURN_INDEXES = ['message_turns_order', 'message_turns_topic'];
    const READS_COLUMNS = ['topic_id', 'source_id', 'member_id', 'reply_id', 'reply_seq'];
    const READ_INDEXES = ['message_reads_lookup'];
    const READ_TRIGGERS = ['messages_reads_ai', 'messages_reads_au', 'messages_reads_ad'];
    const insertMessageReads = `
        INSERT OR IGNORE INTO message_reads (topic_id, source_id, member_id, reply_id, reply_seq)
        SELECT DISTINCT NEW.topic_id, read.value, NEW.from_id, NEW.id, NEW.seq
        FROM json_each(NEW.read_ids) AS read
        WHERE NEW.from_kind = 'member' AND NEW.seq IS NOT NULL AND NEW.deleted_at IS NULL
          AND (NEW.status IS NULL OR NEW.status != 'processing')
          AND typeof(read.value) = 'text';`;
    const VISIBILITY_KEY = `CASE WHEN substr(to_members, 1, 1) = '{' THEN to_members ELSE '' END`;
    const TOPIC_SEQ_INDEX_SQL = `CREATE INDEX messages_topic_seq ON messages (topic_id, seq, deleted_at, from_kind, from_id, (${HAS_CONTENT}), (${VISIBILITY_KEY}))`;
    const TOPIC_ROOT_SEQ_INDEX_SQL = `CREATE INDEX messages_topic_root_seq ON messages (topic_id, root, seq, deleted_at, (${VISIBILITY_KEY}))`;
    const create = () => db.exec(`
      CREATE TABLE messages (
        id TEXT PRIMARY KEY, topic_id TEXT NOT NULL, seq INTEGER, from_kind TEXT NOT NULL, from_id TEXT NOT NULL,
        to_members TEXT NOT NULL DEFAULT '[]', reply_to TEXT, root TEXT NOT NULL, threadable INTEGER, attachments TEXT NOT NULL DEFAULT '[]', content TEXT NOT NULL,
        parts TEXT NOT NULL DEFAULT '[]', steps TEXT, status TEXT, turn_id TEXT, retry_of TEXT, note TEXT, terminal_reason TEXT, read_ids TEXT NOT NULL DEFAULT '[]', created_at INTEGER NOT NULL,
        deleted_at INTEGER, deleted_by TEXT
      );
      ${TOPIC_SEQ_INDEX_SQL};
      ${TOPIC_ROOT_SEQ_INDEX_SQL};
      CREATE INDEX messages_parent ON messages(reply_to);
      CREATE INDEX messages_topic_repliers ON messages (topic_id, (${HAS_CONTENT}), from_id, seq)
        WHERE from_kind = 'member' AND status = 'completed' AND deleted_at IS NULL;
      CREATE TABLE message_parts (
        message_id TEXT NOT NULL, topic_id TEXT NOT NULL, type TEXT NOT NULL, state TEXT
      );
      CREATE INDEX message_parts_message ON message_parts (message_id);
      CREATE INDEX message_parts_lookup ON message_parts (type, state, topic_id, message_id);
      CREATE TABLE message_turns (
        message_id TEXT NOT NULL, topic_id TEXT NOT NULL, seq_order INTEGER NOT NULL, turn_id TEXT NOT NULL, prior_parts INTEGER NOT NULL,
        PRIMARY KEY (message_id, turn_id)
      );
      CREATE INDEX message_turns_order ON message_turns (message_id, seq_order);
      CREATE INDEX message_turns_topic ON message_turns (topic_id);
      CREATE TRIGGER messages_parts_ai AFTER INSERT ON messages BEGIN
        DELETE FROM message_parts WHERE message_id = NEW.id;
        INSERT INTO message_parts (message_id, topic_id, type, state)
        SELECT DISTINCT NEW.id, NEW.topic_id, json_extract(part.value, '$.type'), json_extract(part.value, '$.state')
        FROM json_each(NEW.parts) AS part
        WHERE NEW.deleted_at IS NULL AND json_extract(part.value, '$.type') IS NOT NULL;
      END;
      CREATE TRIGGER messages_parts_au AFTER UPDATE OF parts, deleted_at ON messages BEGIN
        DELETE FROM message_parts WHERE message_id = OLD.id;
        INSERT INTO message_parts (message_id, topic_id, type, state)
        SELECT DISTINCT NEW.id, NEW.topic_id, json_extract(part.value, '$.type'), json_extract(part.value, '$.state')
        FROM json_each(NEW.parts) AS part
        WHERE NEW.deleted_at IS NULL AND json_extract(part.value, '$.type') IS NOT NULL;
      END;
      CREATE TRIGGER messages_parts_ad AFTER DELETE ON messages BEGIN
        DELETE FROM message_parts WHERE message_id = OLD.id;
        DELETE FROM message_turns WHERE message_id = OLD.id;
      END;
      CREATE TABLE message_reads (
        topic_id TEXT NOT NULL, source_id TEXT NOT NULL, member_id TEXT NOT NULL, reply_id TEXT NOT NULL, reply_seq INTEGER NOT NULL,
        PRIMARY KEY (reply_id, source_id)
      );
      CREATE INDEX message_reads_lookup ON message_reads (topic_id, source_id, member_id, reply_seq DESC);
      CREATE TRIGGER messages_reads_ai AFTER INSERT ON messages BEGIN
        DELETE FROM message_reads WHERE reply_id = NEW.id;
        ${insertMessageReads}
      END;
      CREATE TRIGGER messages_reads_au AFTER UPDATE OF read_ids, seq, status, deleted_at, from_kind, from_id, topic_id ON messages BEGIN
        DELETE FROM message_reads WHERE reply_id = OLD.id;
        ${insertMessageReads}
      END;
      CREATE TRIGGER messages_reads_ad AFTER DELETE ON messages BEGIN
        DELETE FROM message_reads WHERE reply_id = OLD.id;
      END;
    `);
    const markDeleted = 'UPDATE messages SET deleted_at = ?, deleted_by = ? WHERE id = ?';
    const have = (db.prepare('PRAGMA table_info(messages)').all() as Row[]).map((c) => c.name as string);
    const sameMessages = have.length === COLUMNS.length && COLUMNS.every((c) => have.includes(c));
    const turnsHave = (db.prepare('PRAGMA table_info(message_turns)').all() as Row[]).map((c) => c.name as string);
    const sameTurns = turnsHave.length === TURNS_COLUMNS.length && TURNS_COLUMNS.every((c) => turnsHave.includes(c));
    /**
     * The table is an index over the topics' channel files. When it is missing or has another shape (a new
     * data directory, a database from another version, a deleted database), it is made again from those files.
     */
    const rebuild = () => {
      let count = 0;
      store.tx(() => {
        // In-progress replies live only in SQLite (their parts also in the turn trace) until closeReply appends them to channel.jsonl.
        const openRows = sameMessages
          ? (db.prepare(`SELECT ${COLUMNS.join(', ')} FROM messages WHERE status = 'processing' AND deleted_at IS NULL ORDER BY rowid`).all() as Row[])
          : [];
        const openTurnRows = sameTurns && openRows.length
          ? (db.prepare(`SELECT ${TURNS_COLUMNS.join(', ')} FROM message_turns WHERE message_id IN (SELECT value FROM json_each(?)) ORDER BY message_id, seq_order`)
              .all(JSON.stringify(openRows.map((row) => row.id))) as Row[])
          : [];
        db.exec('DROP TABLE IF EXISTS message_reads; DROP TABLE IF EXISTS message_turns; DROP TABLE IF EXISTS message_parts; DROP TABLE IF EXISTS messages');
        create();
        const updateCols = COLUMNS.filter((c) => c !== 'id').map((c) => `${c} = excluded.${c}`).join(', ');
        const insert = db.prepare(`INSERT INTO messages (${COLUMNS.join(', ')}) VALUES (${COLUMNS.map(() => '?').join(', ')}) ON CONFLICT(id) DO UPDATE SET ${updateCols}`);
        const insertTurn = db.prepare('INSERT OR IGNORE INTO message_turns (message_id, topic_id, seq_order, turn_id, prior_parts) VALUES (?, ?, ?, ?, ?)');
        const remove = db.prepare(markDeleted);
        for (const topic of topics.all()) {
          const file = join(topic.dir, 'channel.jsonl');
          if (!existsSync(file)) continue;
          const seenTurns = new Map<string, Set<string>>();
          const partsCount = new Map<string, number>();
          forEachLine(file, (text) => {
            const line = JSON.parse(text) as (Partial<Message> & { op?: undefined }) | Tombstone;
            if (!line.id) return;
            if (line.op === 'delete') {
              remove.run(line.at, line.by, line.id);
              return;
            }
            if (!line.from) return;
            const steps = normalizeSteps(line.steps);
            const parts = Array.isArray(line.parts) ? line.parts : [];
            if (typeof line.turnId === 'string' && line.turnId) {
              let seen = seenTurns.get(line.id);
              if (!seen) {
                seen = new Set();
                seenTurns.set(line.id, seen);
              }
              if (!seen.has(line.turnId)) {
                const order = seen.size;
                const priorParts = order > 0 ? (partsCount.get(line.id) ?? 0) : 0;
                insertTurn.run(line.id, topic.id, order, line.turnId, priorParts);
                seen.add(line.turnId);
              }
            }
            partsCount.set(line.id, parts.length);
            insert.run(line.id, topic.id, line.seq ?? null, line.from.kind, line.from.id, pack(line.to ?? [], line.visibility), line.replyTo ?? null, line.id, line.threadable === undefined ? null : Number(line.threadable), JSON.stringify(line.attachments ?? []),
              line.content ?? '', JSON.stringify(parts), steps ? JSON.stringify(steps) : null, line.status ?? null, line.turnId ?? null, line.retryOf ?? null,
              line.note ?? null, line.terminal?.reason ?? null, JSON.stringify(line.read ?? []), line.createdAt ?? 0, null, null);
            count++;
          });
        }
        for (const row of openRows) insert.run(...COLUMNS.map((c) => c === 'root' ? row.id : row[c]));
        // A later revision may reparent an earlier message. Derive the cache only after the last revision.
        db.exec(`
          WITH RECURSIVE chain(id, topic, root) AS (
            SELECT id, topic_id, id FROM messages WHERE reply_to IS NULL
            UNION ALL
            SELECT m.id, m.topic_id, chain.root FROM chain JOIN messages m ON m.reply_to = chain.id AND m.topic_id = chain.topic
          )
          UPDATE messages SET root = chain.root FROM chain WHERE messages.id = chain.id AND messages.reply_to IS NOT NULL
        `);
        if (db.prepare('SELECT id FROM messages WHERE reply_to IS NOT NULL AND root = id LIMIT 1').get())
          throw new Error('频道中存在断开的回复链或循环引用');
        for (const row of openTurnRows) insertTurn.run(...TURNS_COLUMNS.map((c) => row[c]));
        const countMessageTurns = db.prepare('SELECT COUNT(*) AS n FROM message_turns WHERE message_id = ?');
        for (const row of openRows) {
          if (typeof row.turn_id !== 'string' || !row.turn_id) continue;
          const order = (countMessageTurns.get(row.id) as { n: number }).n;
          insertTurn.run(row.id, row.topic_id, order, row.turn_id, 0);
        }
      });
      if (count) log('messages', `index rebuilt from the channel files: ${count} messages`);
    };
    const partsInfo = db.prepare('PRAGMA table_info(message_parts)').all() as Row[];
    const partsHave = partsInfo.map((c) => c.name as string);
    const stateCol = partsInfo.find((c) => c.name === 'state');
    const indexesHave = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'message_parts'").all() as Row[]).map((r) => r.name as string);
    const turnIndexesHave = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'message_turns'").all() as Row[]).map((r) => r.name as string);
    const readsHave = (db.prepare('PRAGMA table_info(message_reads)').all() as Row[]).map((c) => c.name as string);
    const readIndexesHave = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'message_reads'").all() as Row[]).map((r) => r.name as string);
    const triggersHave = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'messages'").all() as Row[]).map((r) => r.name as string);
    if (!sameMessages
      || !sameTurns
      || partsHave.length !== PARTS_COLUMNS.length || PARTS_COLUMNS.some((c) => !partsHave.includes(c))
      || readsHave.length !== READS_COLUMNS.length || READS_COLUMNS.some((c) => !readsHave.includes(c))
      || stateCol?.notnull !== 0
      || PART_INDEXES.some((name) => !indexesHave.includes(name))
      || TURN_INDEXES.some((name) => !turnIndexesHave.includes(name))
      || READ_INDEXES.some((name) => !readIndexesHave.includes(name))
      || PART_TRIGGERS.some((name) => !triggersHave.includes(name))
      || READ_TRIGGERS.some((name) => !triggersHave.includes(name))) rebuild();
    ensureIndex(store, TOPIC_SEQ_INDEX_SQL);
    ensureIndex(store, TOPIC_ROOT_SEQ_INDEX_SQL);
    db.exec(`CREATE INDEX IF NOT EXISTS messages_topic_repliers
      ON messages (topic_id, (${HAS_CONTENT}), from_id, seq)
      WHERE from_kind = 'member' AND status = 'completed' AND deleted_at IS NULL`);
    const selectRepliers = db.prepare(`
      SELECT from_id FROM messages
      WHERE topic_id = ? AND from_kind = 'member' AND status = 'completed' AND deleted_at IS NULL AND (${HAS_CONTENT}) = 1
      GROUP BY from_id ORDER BY MAX(seq) DESC
    `);
    const selectRecentBySenders = db.prepare(`
      SELECT id, to_members FROM messages INDEXED BY messages_topic_seq
      WHERE topic_id = ? AND seq IS NOT NULL AND deleted_at IS NULL
        AND from_kind = 'member' AND from_id IN (SELECT value FROM json_each(?))
      ORDER BY seq DESC
    `);
    const recordMessageTurnStmt = db.prepare('INSERT OR IGNORE INTO message_turns (message_id, topic_id, seq_order, turn_id, prior_parts) VALUES (?, ?, ?, ?, ?)');
    const countMessageTurnsStmt = db.prepare('SELECT COUNT(*) AS n FROM message_turns WHERE message_id = ?');
    const selectMessageTurnsStmt = db.prepare('SELECT turn_id, prior_parts FROM message_turns WHERE message_id = ? ORDER BY seq_order ASC');
    const recordMessageTurn = (messageId: string, topicId: string, turnId: string, priorDialogueCount: number) => {
      const order = (countMessageTurnsStmt.get(messageId) as { n: number }).n;
      recordMessageTurnStmt.run(messageId, topicId, order, turnId, order > 0 ? priorDialogueCount : 0);
    };
    const search = createMessageSearch(store, topics, members, (raw) => routing(raw).to);
    // Last activity is derived from the messages themselves: refresh the in-memory topic ordering from the index.
    store.tx(() => {
      const rows = db.prepare('SELECT topic_id, MAX(created_at) AS at FROM messages WHERE seq IS NOT NULL GROUP BY topic_id')
        .all() as { topic_id: string; at: number }[];
      for (const row of rows) topics.noteActivity(row.topic_id, row.at);
    });
    db.prepare('DELETE FROM messages WHERE topic_id NOT IN (SELECT value FROM json_each(?))').run(JSON.stringify(topics.all().map((topic) => topic.id)));
    const deleteTopics = db.prepare('DELETE FROM messages WHERE topic_id IN (SELECT value FROM json_each(?))');
    ctx.on('topic.purged', ({ topicIds }) => { deleteTopics.run(JSON.stringify(topicIds)); });
    const withPartByState = db.prepare(`
      SELECT * FROM messages
      WHERE id IN (SELECT message_id FROM message_parts WHERE type = ? AND state = ? AND (? IS NULL OR topic_id = ?))
        AND deleted_at IS NULL
      ORDER BY created_at, rowid
    `);
    const withPartAnyState = db.prepare(`
      SELECT * FROM messages
      WHERE id IN (SELECT message_id FROM message_parts WHERE type = ? AND (? IS NULL OR topic_id = ?))
        AND deleted_at IS NULL
      ORDER BY created_at, rowid
    `);
    const read = (row: Row): Message => {
      const status = row.status as MessageStatus | null;
      const terminal = status === 'failed' || status === 'canceled' ? { status, reason: row.terminal_reason as string | null } : undefined;
      const steps = row.steps ? normalizeSteps(JSON.parse(row.steps as string) as StepSummary) : undefined;
      return {
        id: row.id as string,
        topicId: row.topic_id as string,
        seq: row.seq as number | null,
        from: { kind: row.from_kind as Sender['kind'], id: row.from_id as string },
        ...routing(row.to_members as string),
        replyTo: row.reply_to as string | null,
        thread: row.root === row.id ? null : row.root as string,
        ...(row.threadable === null ? {} : { threadable: Boolean(row.threadable) }),
        attachments: JSON.parse(row.attachments as string) as string[],
        content: row.content as string,
        parts: JSON.parse(row.parts as string) as Part[],
        ...(steps ? { steps } : {}),
        status,
        turnId: row.turn_id as string | null,
        retryOf: row.retry_of as string | null,
        note: row.note as string | null,
        ...(terminal ? { terminal } : {}),
        read: JSON.parse(row.read_ids as string) as string[],
        createdAt: row.created_at as number,
        ...(row.deleted_at === null ? {} : { deletedAt: row.deleted_at as number, deletedBy: row.deleted_by as string }),
      };
    };
    const stored: MessageReader['get'] = (id, { includeDeleted = false } = {}) => {
      const row = db.prepare(`SELECT * FROM messages WHERE id = ?${includeDeleted ? '' : ' AND deleted_at IS NULL'}`).get(id) as Row | undefined;
      return row ? read(row) : undefined;
    };
    const messageRouting = db.prepare('SELECT to_members FROM messages WHERE id = ?');
    // Public rows store a plain list, so only an object route can hide a message; the prefix test skips the rest.
    const unseenAmong = db.prepare(`SELECT ids.value AS id, m.id IS NULL AS missing FROM json_each(?) AS ids
      LEFT JOIN messages AS m ON m.id = ids.value
      WHERE m.id IS NULL OR (m.to_members LIKE '{%' AND NOT message_visible(m.to_members, ?))`);
    const selectLastSeq = db.prepare('SELECT MAX(seq) AS seq FROM messages WHERE topic_id = ?');
    const lastSeq = (topicId: string) =>
      ((selectLastSeq.get(topicId) as Row).seq as number | null) ?? 0;
    // Public rows store a plain list; only object routes carry a visibility restriction and need the JS predicate.
    const visibleExpr = (param = '?') => `((${VISIBILITY_KEY}) = '' OR message_visible((${VISIBILITY_KEY}), ${param}))`;
    // Only messages with something to read contribute to unread counts and background context.
    const fromOthers = `deleted_at IS NULL AND NOT (from_kind = 'member' AND from_id = $reader)
      AND (${HAS_CONTENT}) = 1`;
    const countUnread = `${fromOthers} AND ${visibleExpr('$reader')}`;
    const countAfter = db.prepare(`
      SELECT COUNT(*) AS count FROM messages INDEXED BY messages_topic_seq
      WHERE topic_id = $topic AND seq > $seq AND ${countUnread}
    `);
    const saveReplySteps = db.prepare("UPDATE messages SET steps = ? WHERE id = ? AND status = 'processing'");
    const packParts = (parts: readonly Part[], explicitSteps?: StepSummary, fallbackSteps?: StepSummary) => {
      const clean = dialogueParts(parts);
      const inline = stepSummary(parts);
      const steps = normalizeSteps(explicitSteps ?? (inline.count ? inline : fallbackSteps));
      return { parts: JSON.stringify(clean), steps: steps ? JSON.stringify(steps) : null };
    };
    const appendHooks = new Set<(message: Message) => void>();
    /** Record work that belongs to the same transaction as a newly appended message. */
    const appended = (message: Message) => {
      for (const hook of appendHooks) hook(message);
    };
    /** Append records to the topic's own channel. */
    const record = (topicId: string, ...lines: unknown[]) => {
      const topic = topics.get(topicId);
      if (topic) appendFileSync(join(topic.dir, 'channel.jsonl'), lines.map((line) => {
        // The channel stores the edge only. The floor is an index projection.
        const { thread: _root, ...entry } = line as Partial<Message>;
        return JSON.stringify(entry) + '\n';
      }).join(''));
    };
    const said = (message: Message) => {
      const event = { message: messagesOut(messages, [message])[0]! };
      /* Elsewhere a page needs only that the topic moved (its place in the side column). */
      if (visibleTo(message.visibility, OWNER_ID)) push.send('message.appended', event, undefined, {
        topic: message.topicId, light: { message: { id: message.id, topicId: message.topicId, createdAt: message.createdAt } },
      });
      ctx.runtime.emit('message.appended', event);
      return message;
    };
    const revised = (message: Message, tell: string[] = []) => {
      const event = { message: messagesOut(messages, [message])[0]!, tell };
      if (visibleTo(message.visibility, OWNER_ID)) push.send('message.changed', event, undefined, { topic: message.topicId });
      ctx.runtime.emit('message.changed', event);
      return message;
    };
    const visibleHistory = `topic_id = ? AND deleted_at IS NULL AND ${visibleExpr('?')}`;
    const heads = db.prepare(`SELECT id, seq, from_kind, from_id, to_members, reply_to, root, content, status, created_at FROM messages
      WHERE ${visibleHistory} AND seq IS NOT NULL AND created_at >= ? ORDER BY seq`);
    const forward = db.prepare(`SELECT * FROM messages INDEXED BY messages_topic_seq WHERE ${visibleHistory} AND seq >= ? AND seq < ? ORDER BY seq LIMIT ?`);
    const timelineAfter = db.prepare(`SELECT * FROM messages INDEXED BY messages_topic_seq WHERE ${visibleHistory} AND seq > ? ORDER BY seq LIMIT ?`);
    const timelineBefore = db.prepare(`SELECT * FROM messages INDEXED BY messages_topic_seq WHERE ${visibleHistory} AND seq < ? ORDER BY seq DESC LIMIT ?`);
    const floorLastSeq = db.prepare(`SELECT MAX(seq) AS seq FROM messages INDEXED BY messages_topic_root_seq WHERE ${visibleHistory} AND seq IS NOT NULL AND root = ?`);
    const selectReceipts = db.prepare(`
      SELECT s.id AS source_id, r.member_id, r.reply_id, m.id AS visible_reply_id, m.status, m.turn_id,
        (m.content != '' OR m.parts != '[]' OR m.attachments != '[]') AS has_content
      FROM json_each(?) AS wanted
      JOIN messages s ON s.id = wanted.value AND s.topic_id = ? AND s.deleted_at IS NULL
        AND (substr(s.to_members, 1, 1) != '{' OR message_visible(s.to_members, ?))
      LEFT JOIN message_reads r ON r.topic_id = s.topic_id AND r.source_id = s.id
      LEFT JOIN messages m ON m.id = r.reply_id AND m.deleted_at IS NULL
        AND (substr(m.to_members, 1, 1) != '{' OR message_visible(m.to_members, ?))
      ORDER BY s.id, r.member_id, r.reply_seq DESC
    `);
    const queryReceipts = (topicId: string, sourceIds: Iterable<string>, viewerId: string | null, includeEmpty = false) => {
      const ids = [...new Set(sourceIds)];
      const bySource = new Map<string, MessageReceipts>();
      if (!ids.length) return bySource;
      const rows = selectReceipts.all(JSON.stringify(ids), topicId, viewerId, viewerId) as {
        source_id: string; member_id: string | null; reply_id: string | null; visible_reply_id: string | null;
        status: MessageStatus | null; turn_id: string | null; has_content: number | null;
      }[];
      for (const row of rows) {
        let map = bySource.get(row.source_id);
        if (includeEmpty && !map) {
          map = {};
          bySource.set(row.source_id, map);
        }
        if (!row.visible_reply_id || !row.member_id || !row.reply_id) continue;
        if (!map) {
          map = {};
          bySource.set(row.source_id, map);
        }
        if (Object.hasOwn(map, row.member_id)) continue;
        map[row.member_id] = {
          replyId: row.reply_id,
          state: receiptState(row.status, row.turn_id, Boolean(row.has_content)),
        };
      }
      return bySource;
    };
    const floorScope = `${visibleHistory} AND root = ? AND seq IS NOT NULL`;
    const older = db.prepare(`SELECT * FROM messages INDEXED BY messages_topic_root_seq WHERE ${floorScope} AND seq < ? ORDER BY seq DESC LIMIT ?`);
    const newer = db.prepare(`SELECT * FROM messages INDEXED BY messages_topic_root_seq WHERE ${floorScope} AND seq >= ? AND seq < ? ORDER BY seq LIMIT ?`);
    const remaining = db.prepare(`SELECT COUNT(*) AS n FROM messages INDEXED BY messages_topic_root_seq WHERE ${floorScope} AND seq < ?`);
    const floorPage = (topic: string, viewer: string | null, root: string, before: number, cap: number, from?: number) => {
      const rows = from === undefined ? older.all(topic, viewer, root, before, cap).reverse()
        : newer.all(topic, viewer, root, from, before, cap);
      const page = (rows as Row[]).map(read);
      if (page.length) {
        const n = remaining.get(topic, viewer, root, page[0]!.seq!)!.n as number;
        if (n) page[0]!.floorEarlier = n;
      }
      return page;
    };
    const floorsBackward = db.prepare(`SELECT root AS floor_id, MAX(seq) AS last_seq, COUNT(*) AS count
      FROM messages INDEXED BY messages_topic_root_seq WHERE ${visibleHistory} AND seq IS NOT NULL
      GROUP BY root HAVING MAX(seq) < ? ORDER BY last_seq DESC LIMIT ?`);
    const floorsForward = db.prepare(`SELECT root AS floor_id, MAX(seq) AS last_seq, COUNT(*) AS count
      FROM messages INDEXED BY messages_topic_root_seq WHERE ${visibleHistory} AND seq IS NOT NULL
      GROUP BY root HAVING MAX(seq) >= ? AND MAX(seq) < ? ORDER BY last_seq ASC LIMIT ?`);
    const floorsAfter = db.prepare(`SELECT root AS floor_id, MAX(seq) AS last_seq, COUNT(*) AS count
      FROM messages INDEXED BY messages_topic_root_seq WHERE ${visibleHistory} AND seq IS NOT NULL
      GROUP BY root HAVING MAX(seq) > ? ORDER BY last_seq ASC LIMIT ?`);
    const floorsRange = db.prepare(`SELECT root AS floor_id
      FROM messages INDEXED BY messages_topic_root_seq WHERE ${visibleHistory} AND seq IS NOT NULL
      GROUP BY root HAVING MAX(seq) >= ?`);
    const loadFloors = (topicId: string, memberId: string | null, floorIds: string[]) => {
      const page: Message[] = [];
      for (const root of floorIds) {
        const tail = floorPage(topicId, memberId, root, Number.MAX_SAFE_INTEGER, 20);
        if (tail[0]?.floorEarlier && !tail.some((m) => m.id === root)) {
          const head = stored(root);
          if (head && visibleTo(head.visibility, memberId, members.isExternal)) page.push(head);
        }
        page.push(...tail);
      }
      return page.sort((a, b) => a.seq! - b.seq!);
    };
    const pickFloors = (rows: { floor_id: string; count: number }[], cap: number) => {
      const picked: string[] = [];
      let total = 0;
      for (const row of rows) {
        picked.push(row.floor_id);
        total += Math.min(20, row.count);
        if (total >= cap) break;
      }
      return picked;
    };
    const floorAudiences = db.prepare('SELECT to_members FROM messages INDEXED BY messages_topic_root_seq WHERE topic_id = ? AND root = ? AND id != root AND deleted_at IS NULL AND seq IS NOT NULL');
    const view = (memberId: string | null): MessageReader => ({
      floorCount(topicId, root, scope) {
        let count = 0;
        for (const row of floorAudiences.iterate(topicId, root)) {
          const audience = routing(row.to_members as string).visibility;
          if (memberId === null ? visibleTo(audience) : visibleInTurn(audience, memberId, scope, members.isExternal)) count++;
        }
        return count;
      },
      get(id, opts) {
        const message = stored(id, opts);
        return message && visibleTo(message.visibility, memberId, members.isExternal) ? message : undefined;
      },
      locate(topicId, messageId) {
        const message = this.get(messageId, { includeDeleted: true });
        if (!message || message.topicId !== topicId) return { status: 'missing' };
        if (message.deletedAt !== undefined) return { status: 'deleted' };
        const { id, seq, thread } = message;
        const root = thread ? this.get(thread) : undefined;
        const floorId = thread && thread !== id ? thread : id;
        const floorSeq = (floorLastSeq.get(topicId, memberId, floorId) as { seq: number | null } | undefined)?.seq ?? null;
        const at = { id, thread, threadSeq: root?.topicId === topicId ? root.seq : null };
        return seq === null ? { status: 'live', ...at, floorSeq } : { status: 'ok', seq, ...at, floorSeq: floorSeq ?? seq };
      },
      receipts(topicId, sourceIds) {
        return queryReceipts(topicId, sourceIds, memberId);
      },
      page: (topicId, { before, after, from, limit, view: mode = 'timeline', thread } = {}) => ctx.runtime.span('sqlite.read', { database: 'host', query: 'messages.page', view: mode }, () => {
        if (thread !== undefined) {
          const anchor = view(memberId).get(thread, { includeDeleted: true });
          if (anchor?.topicId !== topicId) return [];
          const root = anchor.thread ?? anchor.id;
          const cap = Math.max(0, Math.min(limit ?? 20, 200));
          const start = from ?? (after === undefined ? undefined : after + 1);
          const end = before ?? (start === undefined && anchor.seq !== null ? anchor.seq + 1 : Number.MAX_SAFE_INTEGER);
          return floorPage(topicId, memberId, root, end, cap, start);
        }
        const cap = limit ?? 50;
        if (mode === 'floors') {
          if (from !== undefined) {
            const size = Math.max(0, Math.min(cap, 200));
            if (size === 0) return [];
            const rows = floorsForward.all(topicId, memberId, from, before ?? Number.MAX_SAFE_INTEGER, size) as { floor_id: string; count: number }[];
            return loadFloors(topicId, memberId, pickFloors(rows, size));
          }
          if (after !== undefined) {
            const size = Math.max(0, cap);
            if (size === 0) return [];
            const rows = floorsAfter.all(topicId, memberId, after, size) as { floor_id: string; count: number }[];
            return loadFloors(topicId, memberId, pickFloors(rows, size));
          }
          const size = Math.max(0, cap);
          if (size === 0) return [];
          const rows = floorsBackward.all(topicId, memberId, before ?? Number.MAX_SAFE_INTEGER, size) as { floor_id: string; count: number }[];
          return loadFloors(topicId, memberId, pickFloors(rows, size));
        }
        if (from !== undefined) {
          const rows = forward.all(topicId, memberId, from, before ?? Number.MAX_SAFE_INTEGER, Math.max(0, Math.min(cap, 200))) as Row[];
          return rows.map(read);
        }
        if (after !== undefined) return (timelineAfter.all(topicId, memberId, after, cap) as Row[]).map(read);
        const rows = timelineBefore.all(topicId, memberId, before ?? Number.MAX_SAFE_INTEGER, cap) as Row[];
        return rows.reverse().map(read);
      }),
      heads(topicId, since) {
        return (heads.all(topicId, memberId, since) as Row[]).map((row) => ({
          id: row.id as string, seq: row.seq as number,
          from: { kind: row.from_kind as Sender['kind'], id: row.from_id as string },
          to: routing(row.to_members as string).to,
          replyTo: row.reply_to as string | null, thread: row.root === row.id ? null : row.root as string,
          content: row.content as string, createdAt: row.created_at as number,
          status: (row.status as MessageStatus | null) ?? null,
        }));
      },
      range(topicId, from, mode = 'timeline') {
        if (mode === 'floors') {
          const floorIds = (floorsRange.all(topicId, memberId, from) as { floor_id: string }[]).map((row) => row.floor_id);
          return loadFloors(topicId, memberId, floorIds);
        }
        return (forward.all(topicId, memberId, from, Number.MAX_SAFE_INTEGER, -1) as Row[]).map(read);
      },
      search: (opts) => search(memberId, opts),
    });
    const parent = db.prepare('SELECT root FROM messages WHERE id = ? AND topic_id = ?');
    function rootFor(topicId: string, id: string, replyTo?: string) {
      if (replyTo === undefined) return id;
      const row = parent.get(replyTo, topicId);
      if (!row) throw new HttpError(400, '这个主题里没有要回复的消息');
      return row.root as string;
    }

    function reparent(ids: string[], replyTo: string | null, by: string): Message[] {
      const history = view(by);
      const batch = [...new Set(ids)].map((id) => {
        const message = history.get(id);
        if (!message) throw new HttpError(404, '没有这条消息');
        return message;
      });
      const topic = requireTopic(topics, batch[0]!.topicId);
      if (topic.archivedAt !== null) throw new HttpError(409, '主题已归档');
      if (batch.some((m) => m.topicId !== topic.id)) throw new HttpError(400, '只能一起移动同一主题里的消息');
      const target = replyTo === null ? undefined : history.get(replyTo);
      if (replyTo !== null && (target?.topicId !== topic.id || target.seq === null || target.status === 'processing'))
        throw new HttpError(400, '这个主题里没有可回复的目标消息');
      const selected = new Set(ids);
      // Include tombstones as links, but never republish a deleted message.
      const rows = db.prepare(`WITH RECURSIVE branch(id) AS (
        SELECT value FROM json_each(?) UNION SELECT m.id FROM messages m JOIN branch ON m.reply_to = branch.id
      ) SELECT m.* FROM messages m JOIN branch USING (id)`).all(JSON.stringify(ids)) as Row[];
      const branch = rows.map(read);
      if (branch.some((m) => m.id === replyTo)) throw new HttpError(400, '回复链不能成环');
      if (batch.some((m) => m.seq === null || m.status === 'processing')) throw new HttpError(400, '这条回复还在进行中，请先停止再移动');
      if (target && branch.some((m) => !visibleInTurn(target.visibility, by, m.visibility, members.isExternal)))
        throw new HttpError(400, '目标消息的可见范围不能窄于移动的消息');
      const root = target ? target.thread ?? target.id : null;
      const previous = new Map(branch.map((m) => [m.id, m]));
      const changed: Message[] = [];
      for (const message of branch) {
        let top = message;
        while (!selected.has(top.id)) top = previous.get(top.replyTo!)!;
        const next = selected.has(message.id) ? replyTo : message.replyTo;
        const thread = root ?? (top.id === message.id ? null : top.id);
        if (message.replyTo !== next || message.thread !== thread) changed.push({ ...message, replyTo: next, thread });
      }
      store.tx(() => {
        const update = db.prepare('UPDATE messages SET reply_to = ?, root = ? WHERE id = ?');
        for (const m of changed) update.run(m.replyTo, m.thread ?? m.id, m.id);
        // Only the selected links change. Descendant roots are rebuilt from those links.
        record(topic.id, ...changed.filter((m) => selected.has(m.id)));
      });
      for (const m of changed) if (m.deletedAt === undefined) revised(m);
      return batch.map(({ id }) => stored(id)!);
    }
    const publicHistory = view(null);
    const notifyReads = (topicId: string, sourceIds: Iterable<string>) => {
      const current = queryReceipts(topicId, sourceIds, OWNER_ID, true);
      if (!current.size) return;
      push.send('message.reads', { topicId, receipts: Object.fromEntries(current) }, undefined, { topic: topicId });
    };
    const messages: Messages = {
      ...publicHistory,
      forMember: view,
      stored,
      onAppend(fn) {
        appendHooks.add(fn);
        return () => { appendHooks.delete(fn); };
      },
      storedRouting(id) {
        const row = messageRouting.get(id) as { to_members: string } | undefined;
        return row && routing(row.to_members);
      },
      unseen(ids, memberId) {
        const found = new Map<string, 'hidden' | 'missing'>();
        if (!ids.length) return found;
        for (const row of unseenAmong.iterate(JSON.stringify(ids), memberId) as Iterable<{ id: string; missing: number }>) {
          found.set(row.id, row.missing ? 'missing' : 'hidden');
        }
        return found;
      },
      saveAttachment(topicId, rawName, data) {
        const topic = requireTopic(topics, topicId);
        if (topic.archivedAt !== null) throw new HttpError(409, '主题已归档');
        return saveAttachment(topic.dir, rawName, data);
      },
      attachment(topicId, path) {
        return attachmentLocation(topicId, requireTopic(topics, topicId).dir, path);
      },
      lastSeq,
      countAfter: (topicId, seq, memberId) => (countAfter.get({ $topic: topicId, $seq: seq, $reader: memberId }) as { count: number }).count,
      countsAfter(positions, memberId, ids) {
        return ctx.runtime.span('sqlite.read', { database: 'host', query: 'messages.countsAfter', scoped: Boolean(ids) }, () => {
          const counts = new Map<string, number>();
          const countTopic = (topicId: string) => {
            const count = (countAfter.get({ $topic: topicId, $seq: positions.get(topicId) ?? 0, $reader: memberId }) as { count: number }).count;
            if (count > 0) counts.set(topicId, count);
          };
          if (ids) for (const topicId of ids) countTopic(topicId);
          else for (const topic of topics.all()) countTopic(topic.id);
          return counts;
        });
      },
      remove(id, by) {
        const message = stored(id, { includeDeleted: true });
        if (!message) throw new HttpError(404, '没有这条消息');
        if (message.seq === null || message.status === 'processing') throw new HttpError(400, '这条回复还在进行中，请先停止再删除');
        const { topicId } = message;
        if (message.deletedAt !== undefined) return { id, topicId, deletedAt: message.deletedAt, deletedBy: message.deletedBy! };
        const at = Date.now();
        const tombstone: Tombstone = { op: 'delete', id, by, at };
        store.tx(() => {
          db.prepare(markDeleted).run(at, by, id);
          record(topicId, tombstone);
        });
        const event = { topicId, id, by, at };
        if (visibleTo(message.visibility, OWNER_ID)) push.send('message.deleted', event);
        if (message.from.kind === 'member' && message.read.length && visibleTo(message.visibility, OWNER_ID)) {
          notifyReads(topicId, message.read);
        }
        ctx.runtime.emit('message.deleted', event);
        log('messages', `deleted ${id} in ${topicId} by ${by}`);
        return { id, topicId, deletedAt: at, deletedBy: by };
      },
      move(id, replyTo, by) {
        return reparent([id], replyTo, by)[0]!;
      },
      deletedIds(ids) {
        const list = [...ids];
        if (!list.length) return new Set();
        const rows = db.prepare('SELECT id FROM messages WHERE id IN (SELECT value FROM json_each(?)) AND deleted_at IS NOT NULL').all(JSON.stringify(list)) as { id: string }[];
        return new Set(rows.map((row) => row.id));
      },
      readBy(id) {
        const message = stored(id);
        if (!message || message.deletedAt !== undefined) return undefined;
        const isPublic = message.visibility === undefined || message.visibility === 'all';
        // A turn can attach later reads to an independent reply already in the channel.
        const rows = db.prepare(`
          SELECT m.* FROM message_reads r
          JOIN messages m ON m.id = r.reply_id
          WHERE r.topic_id = ? AND r.source_id = ? AND m.deleted_at IS NULL
          ORDER BY r.reply_seq DESC
        `).all(message.topicId, id) as Row[];
        for (const row of rows) {
          const candidate = read(row);
          if (isPublic ? visibleTo(candidate.visibility, null) : sameVisibilityScope(candidate.visibility, message.visibility)) {
            return candidate;
          }
        }
        return undefined;
      },
      publish({ id = newId('msg'), topicId, from, content, to = [], visibility, replyTo, threadable, attachments = [], note, parts = [], steps, read = [] }, recordChange) {
        if (topics.isArchived(topicId)) throw new HttpError(409, '主题已归档');
        const packed = packParts(parts, steps);
        const message = store.tx(() => {
          db.prepare('INSERT INTO messages (id, topic_id, seq, from_kind, from_id, to_members, reply_to, root, threadable, attachments, content, parts, steps, note, read_ids, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
            .run(id, topicId, lastSeq(topicId) + 1, from.kind, from.id, pack(to, visibility), replyTo ?? null, rootFor(topicId, id, replyTo), threadable === undefined ? null : Number(threadable), JSON.stringify(attachments), content, packed.parts, packed.steps, note ?? null, JSON.stringify(read), Date.now());
          const saved = stored(id)!;
          recordChange?.(saved);
          appended(saved);
          record(topicId, saved);
          topics.noteActivity(topicId, saved.createdAt);
          return saved;
        });
        const saved = said(message);
        if (message.from.kind === 'member' && message.read.length && visibleTo(message.visibility, OWNER_ID)) {
          notifyReads(topicId, message.read);
        }
        return saved;
      },
      revise(id, { content, parts, steps, tell = [] }, recordChange) {
        const was = stored(id);
        if (!was) throw new Error(`no such message: ${id}`);
        const packed = packParts(parts, steps, was.steps);
        const message = store.tx(() => {
          db.prepare('UPDATE messages SET content = ?, parts = ?, steps = ?, to_members = ? WHERE id = ?')
            .run(content, packed.parts, packed.steps, pack([...new Set([...was.to, ...tell])], was.visibility), id);
          const now = stored(id)!;
          recordChange?.();
          record(now.topicId, now);
          return now;
        });
        const updated = revised(message, tell);
        if (message.from.kind === 'member' && message.read.length && hasContent(was) !== hasContent(message) && visibleTo(message.visibility, OWNER_ID)) {
          notifyReads(message.topicId, message.read);
        }
        return updated;
      },
      withPart({ type, state, topicId }) {
        return ctx.runtime.span('sqlite.read', { database: 'host', query: 'messages.withPart', type }, () => {
          const rows = (state != null
            ? withPartByState.all(type, state, topicId ?? null, topicId ?? null)
            : withPartAnyState.all(type, topicId ?? null, topicId ?? null)) as Row[];
          return rows.map(read);
        });
      },
      openReply({ topicId, memberId, turnId, visibility, replyTo }) {
        const id = newId('msg');
        db.prepare(`INSERT INTO messages (id, topic_id, from_kind, from_id, to_members, reply_to, root, content, status, turn_id, read_ids, created_at)
          VALUES (?, ?, 'member', ?, ?, ?, ?, '', 'processing', ?, ?, ?)`)
          .run(id, topicId, memberId, pack([], visibility), replyTo ?? null, rootFor(topicId, id, replyTo), turnId, '[]', Date.now());
        recordMessageTurn(id, topicId, turnId, 0);
        return stored(id)!;
      },
      reopenReply(id, turnId) {
        const reply = stored(id);
        if (!reply || reply.seq === null || !reply.terminal) throw new Error(`cannot reopen reply: ${id}`);
        db.prepare("UPDATE messages SET status = 'processing', turn_id = ?, terminal_reason = NULL WHERE id = ?").run(turnId, id);
        recordMessageTurn(id, reply.topicId, turnId, reply.parts.length);
        if (reply.from.kind === 'member' && reply.read.length && visibleTo(reply.visibility, OWNER_ID)) {
          notifyReads(reply.topicId, reply.read);
        }
        return stored(id)!;
      },
      checkpointReply(id, steps) {
        const normalized = normalizeSteps(steps);
        saveReplySteps.run(normalized ? JSON.stringify(normalized) : null, id);
      },
      closeReply(id, { content, parts, steps, status, to, visibility, reason, read = [] }, settle) {
        const open = stored(id);
        if (!open) throw new Error(`no such message: ${id}`);
        const nextVisibility = visibility !== undefined ? visibility : open.visibility;
        const publishedAt = open.seq === null ? Math.max(open.createdAt, Date.now()) : open.createdAt;
        const packed = packParts(parts, steps);
        const message = store.tx(() => {
          db.prepare('UPDATE messages SET seq = ?, to_members = ?, content = ?, parts = ?, steps = ?, status = ?, terminal_reason = ?, read_ids = ?, created_at = ? WHERE id = ?')
            .run(open.seq ?? lastSeq(open.topicId) + 1, pack(to ?? open.to, nextVisibility), content, packed.parts, packed.steps, status, reason ?? null, JSON.stringify(read), publishedAt, id);
          const message = stored(id)!;
          settle?.(message);
          if (open.seq === null) appended(message);
          record(message.topicId, message);
          if (open.seq === null) topics.noteActivity(message.topicId, message.createdAt);
          return message;
        });
        const emitted = open.seq === null ? said(message) : revised(message);
        const touchedReads = [...new Set([...open.read, ...message.read])];
        if (message.from.kind === 'member' && touchedReads.length && visibleTo(message.visibility, OWNER_ID)) {
          notifyReads(message.topicId, touchedReads);
        }
        return emitted;
      },
      discardReply(id) {
        db.prepare("DELETE FROM messages WHERE id = ? AND seq IS NULL AND status = 'processing'").run(id);
      },
      attachTurn(id, { turnId, parts, steps, read }) {
        const before = stored(id);
        const packed = packParts(parts, steps);
        db.prepare("UPDATE messages SET turn_id = ?, status = 'completed', parts = ?, steps = ?, read_ids = ? WHERE id = ?")
          .run(turnId, packed.parts, packed.steps, JSON.stringify(read), id);
        const message = stored(id)!;
        recordMessageTurn(id, message.topicId, turnId, before?.parts.length ?? 0);
        record(message.topicId, message);
        const touchedReads = [...new Set([...(before?.read ?? []), ...message.read])];
        if (message.from.kind === 'member' && touchedReads.length && visibleTo(message.visibility, OWNER_ID)) {
          notifyReads(message.topicId, touchedReads);
        }
        return message;
      },
      after(topicId, seq, memberId, cutoff = Number.MAX_SAFE_INTEGER, opts) {
        const { floor, latest, visibility } = opts ?? {};
        const reader = visibility === undefined || visibility === 'all' ? null : memberId;
        const index = typeof floor === 'string' ? 'messages_topic_root_seq' : 'messages_topic_seq';
        const scope = floor === null ? 'AND root = id' : typeof floor === 'string' ? 'AND root = ?' : '';
        const args: (string | number | null)[] = [topicId, seq, cutoff, reader];
        if (typeof floor === 'string') args.push(floor);
        const stmt = db.prepare(
          `SELECT * FROM messages INDEXED BY ${index} WHERE topic_id = ? AND seq > ? AND seq <= ? AND ${fromOthers} AND ${visibleExpr('?')}
             AND (status IS NULL OR status = 'completed') ${scope}
             ORDER BY seq ${latest === undefined ? 'ASC' : 'DESC'}`,
        );
        if (latest !== undefined) {
          if (latest <= 0) return [];
          const picked: Message[] = [];
          for (const row of stmt.iterate({ $reader: memberId }, ...args) as Iterable<Row>) {
            const m = read(row);
            if (!visibleInTurn(m.visibility, memberId, visibility, members.isExternal)) continue;
            picked.push(m);
            if (picked.length >= latest) break;
          }
          return picked.reverse();
        }
        return (stmt.all({ $reader: memberId }, ...args) as Row[]).map(read)
          .filter((m) => visibleInTurn(m.visibility, memberId, visibility, members.isExternal));
      },
      floorBefore(topicId, before, memberId, floor, visibility) {
        const reader = visibility === undefined || visibility === 'all' ? null : memberId;
        const index = floor === null ? 'messages_topic_seq' : 'messages_topic_root_seq';
        const scope = floor === null ? 'AND root = id' : 'AND root = ?';
        const args: (string | number | null)[] = [topicId, before, reader];
        if (floor !== null) args.push(floor);
        const rows = db.prepare(`SELECT * FROM messages INDEXED BY ${index} WHERE topic_id = ? AND seq IS NOT NULL AND seq < ? AND deleted_at IS NULL
          AND (status IS NULL OR status = 'completed') AND ${visibleExpr('?')} ${scope} ORDER BY seq`).all(...args) as Row[];
        return rows.map(read).filter((m) => visibleInTurn(m.visibility, memberId, visibility, members.isExternal));
      },
      repliers(topicId) {
        return (selectRepliers.all(topicId) as Row[]).map((row) => row.from_id as string);
      },
      lastReplier: (topicId) => messages.repliers(topicId)[0],
      *recentBySenders(topicId, senders) {
        if (!senders.length) return;
        for (const row of selectRecentBySenders.iterate(topicId, JSON.stringify(senders)) as Iterable<{ id: string; to_members: string }>) {
          const to = routing(row.to_members).to;
          if (to.length) yield { id: row.id, to };
        }
      },
      openReplies: () => (db.prepare("SELECT * FROM messages WHERE status = 'processing'").all() as Row[]).map(read),
      turnsOf(id) {
        return (selectMessageTurnsStmt.all(id) as Row[]).map((row) => ({
          turnId: row.turn_id as string,
          priorParts: row.prior_parts as number,
        }));
      },
    };
    ownership.set(messages, {
      closeReplyDeferred(id, { content, parts, steps, status, to, visibility, reason, read = [] }, settle) {
        const open = stored(id);
        if (!open) throw new Error(`no such message: ${id}`);
        const nextVisibility = visibility !== undefined ? visibility : open.visibility;
        const firstAppend = open.seq === null;
        const publishedAt = firstAppend ? Math.max(open.createdAt, Date.now()) : open.createdAt;
        const packed = packParts(parts, steps);
        const message = store.tx(() => {
          db.prepare('UPDATE messages SET seq = ?, to_members = ?, content = ?, parts = ?, steps = ?, status = ?, terminal_reason = ?, read_ids = ?, created_at = ? WHERE id = ?')
            .run(open.seq ?? lastSeq(open.topicId) + 1, pack(to ?? open.to, nextVisibility), content, packed.parts, packed.steps, status, reason ?? null, JSON.stringify(read), publishedAt, id);
          const closed = stored(id)!;
          settle?.(closed);
          return closed;
        });
        return { message, firstAppend, openRead: open.read };
      },
      finishDeferredReply(id, { firstAppend, openRead, addTo, onCommit }) {
        const message = store.tx(() => {
          const current = stored(id);
          if (!current) return stored(id, { includeDeleted: true })!;
          if (addTo.length) {
            const merged = [...new Set([...current.to, ...addTo])];
            db.prepare('UPDATE messages SET to_members = ? WHERE id = ?').run(pack(merged, current.visibility), id);
          }
          const committed = stored(id)!;
          onCommit?.(committed);
          if (firstAppend) appended(committed);
          record(committed.topicId, committed);
          if (firstAppend) topics.noteActivity(committed.topicId, committed.createdAt);
          return committed;
        });
        if (message.deletedAt !== undefined) return message;
        const emitted = firstAppend ? said(message) : revised(message);
        const touchedReads = [...new Set([...openRead, ...message.read])];
        if (message.from.kind === 'member' && touchedReads.length && visibleTo(message.visibility, OWNER_ID)) {
          notifyReads(message.topicId, touchedReads);
        }
        return emitted;
      },
      appendRecipients(id, to, onCommit, opts) {
        let shouldEmit = false;
        const message = store.tx(() => {
          const was = stored(id);
          if (!was) {
            onCommit?.(undefined);
            return undefined;
          }
          const merged = [...new Set([...was.to, ...to])];
          const toChanged = merged.length !== was.to.length;
          if (toChanged) {
            db.prepare('UPDATE messages SET to_members = ? WHERE id = ?').run(pack(merged, was.visibility), id);
          }
          const now = stored(id)!;
          onCommit?.(now);
          if (toChanged || opts?.ensureChannelRecord) {
            record(now.topicId, now);
            topics.noteActivity(now.topicId, now.createdAt);
            shouldEmit = true;
          }
          return now;
        });
        if (message && shouldEmit) return revised(message, []);
        return message;
      },
    });
    ctx.provide('messages', messages);

    const entry = ctx.get('entry');
    const topicId = { type: 'string', description: '主题编号' } as const;
    const memberKey = { type: 'string', description: '成员编号' } as const;
    const enrichOut = <T extends Message>(items: T[], viewerId: string | null = OWNER_ID) => {
      const out = messagesOut(messages, items, viewerId);
      return ctx.runtime.has('a2a') ? ctx.get('a2a').withReplyModels(out) : out;
    };
    ctx.effect(entry.op({
      name: 'channel.messages', workload: 'local', about: '分页读一个主题的历史消息，可指定读取的条数、起点和视图。',
      input: object({
        id: topicId, before: { type: 'integer', description: '只读这个序号之前的消息（floors 视图下为楼最新序号游标）' },
        after: { type: 'integer', description: '只读这个序号之后的消息' },
        from: { type: 'integer', description: '从这个序号开始往后读，单批最多 200 条' },
        limit: { type: 'integer', description: '最多读几条，默认 50' },
        view: { type: 'string', enum: ['timeline', 'floors'], description: 'timeline：按原始消息序号排序（默认）；floors：按楼内最新消息序号聚合分页，每楼带楼主与最近一页' },
        thread: { type: 'string', description: '从楼内任意消息编号往前读，含该条，默认 20 条。用 before 或 after 续翻' },
        summary: { type: 'boolean', description: '只读可显示的正文和步骤计数，工具输入、结果与思考按单条消息读取' },
      }, ['id']),
      output: array(messageOutput), sdk: true,
      http: ['GET', '/api/topics/:id/messages'], agent: true, topic: 'id', reach: 'any',
      run({ id, before, after, from, limit, view: mode, thread, summary }, caller) {
        const viewerId = caller.member?.id ?? OWNER_ID;
        const replies = enrichOut(messages.forMember(viewerId).page(requireTopic(topics, id).id, { before, after, from, limit, view: mode, thread }), viewerId);
        return summary ? replies.map(messagePreview) : replies;
      },
    }));
    ctx.effect(entry.group('messages', '主题里的消息'));
    ctx.effect(entry.op({
      name: 'messages.detail', about: '打开一条可见消息的完整内容与执行步骤。',
      input: object({ id: topicId, messageId: stringValue }, ['id', 'messageId']), output: messageOutput,
      http: ['GET', '/api/topics/:id/messages/:messageId'],
      run({ id, messageId }, caller) {
        requireTopic(topics, id);
        const viewerId = caller.member?.id ?? OWNER_ID;
        const message = messages.forMember(viewerId).get(messageId);
        if (message?.topicId !== id) throw new HttpError(404, '消息不存在');
        const detailed = ctx.runtime.has('a2a') ? ctx.get('a2a').withReplyDetail(message) : message;
        return enrichOut([detailed], viewerId)[0]!;
      },
    }));
    ctx.when('console', (registry) => registry.registerLabels(({ addresses, memberId }) => {
      const history = messages.forMember(memberId);
      const labels: Record<string, string> = Object.create(null);
      for (const address of addresses) {
        const match = /^chat-([^/?]+)\/([^/?]+)$/.exec(address);
        if (!match) continue;
        const topic = topics.get(match[1]!);
        if (!topic || topic.deletedAt !== null) continue;
        const message = history.get(match[2]!);
        if (message?.topicId !== topic.id) continue;
        const sender = message.from.kind === 'member' ? members.get(message.from.id)?.name : message.from.id;
        labels[address] = referenceExcerpt(messageGist(message)) || [sender, topic.title].filter(Boolean).join(' · ');
      }
      return labels;
    }));
    ctx.effect(entry.op({
      name: 'messages.search', workload: 'local', about: '在指定范围（当前主题、当前主题及子主题或全部）的可见历史里查找，按作者或实际收件人筛选。',
      input: object({
        topicId, scope: { type: 'string', enum: ['topic', 'subtree', 'all'], description: 'topic：当前主题；subtree：当前主题及各级子主题；all：全部主题。' }, q: stringValue, author: memberKey, toMe: booleanValue,
        beforeAt: { type: 'integer' }, beforeId: stringValue, limit: { type: 'integer' },
      }),
      http: ['GET', '/api/messages/search'],
      run({ topicId, scope, q, author, toMe, beforeAt, beforeId, limit }, caller) {
        if ((beforeAt === undefined) !== (beforeId === undefined)) throw new HttpError(400, '消息查找的时间与编号游标要一起提供');
        const id = topicId === undefined ? undefined : requireTopic(topics, topicId).id;
        const topicIds = scope && id !== undefined ? topics.scopeIds(id, scope) : undefined;
        return messages.forMember(caller.member?.id ?? OWNER_ID).search({
          topicId: id, topicIds,
          q, author, toMe, limit,
          before: beforeAt === undefined ? undefined : { createdAt: beforeAt, id: beforeId! },
        });
      },
    }));
    ctx.effect(entry.op({
      name: 'messages.locate', about: '按固定地址查找主题里的消息位置、所在楼和是否仍可见。',
      input: object({ id: topicId, messageId: { type: 'string', description: '消息编号' } }, ['id', 'messageId']),
      http: ['GET', '/api/topics/:id/messages/:messageId/locate'],
      run: ({ id, messageId }, caller) => messages.forMember(caller.member?.id ?? OWNER_ID).locate(requireTopic(topics, id).id, messageId),
    }));
    ctx.effect(entry.op({
      name: 'messages.delete', about: '删除一条已进入历史的消息。',
      input: object({ id: { type: 'string' } }, ['id']),
      http: ['DELETE', '/api/messages/:id'], run: ({ id }) => messages.remove(id, OWNER_ID),
    }));
    ctx.effect(entry.op({
      name: 'messages.move', about: '把同一主题的一条或多条消息移回主线（replyTo 为 null），或挪到另一条消息下。',
      input: object({
        id: { type: 'string' },
        ids: { type: 'array', items: stringValue, description: '随路径中的消息一起移动的其他消息编号。提供时返回整批消息。' },
        replyTo: { type: ['string', 'null'], description: '要回复的消息编号；null 是主线' },
      }, ['id', 'replyTo']),
      output: { oneOf: [messageOutput, array(messageOutput)] },
      http: ['POST', '/api/messages/:id/move'],
      run({ id, ids, replyTo }, caller) {
        const viewerId = caller.member?.id ?? OWNER_ID;
        const moved = enrichOut(reparent([id, ...(ids ?? [])], replyTo, viewerId), viewerId);
        return ids ? moved : moved[0]!;
      },
    }));

    ctx.effect(entry.route('POST', '/api/topics/:id/attachments', ({ params, query, body }) => {
      if (!Buffer.isBuffer(body)) throw new HttpError(400, '附件要原样传（application/octet-stream）');
      return messages.saveAttachment(params.id!, query.get('name') ?? '', body);
    }));
    ctx.effect(entry.op({
      name: 'messages.reference_attachment',
      about: '将本机选中的单个文件登记为当前主题的附件，保留原件。',
      input: object({ id: topicId, source: { type: 'string', description: '选中的绝对路径或 file: URL' } }, ['id', 'source']),
      output: object({ path: stringValue, name: stringValue, size: countValue }, ['path', 'name', 'size']),
      localPage: true,
      http: ['POST', '/api/topics/:id/attachments/reference'],
      run({ id, source }) {
        const topic = requireTopic(topics, id);
        if (topic.archivedAt !== null) throw new HttpError(409, '主题已归档');
        return referenceAttachment(topic.dir, source);
      },
    }));
    ctx.effect(entry.route('GET', '/api/topics/:id/attachments/:name', ({ params, raw, res }) => {
      const file = messages.attachment(params.id!, 'attachments/' + params.name)?.file;
      if (!file) throw new HttpError(404, '附件不存在或原件已不可读');
      return sendUserFile(res, file, raw);
    }));
  },
};
