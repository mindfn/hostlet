import { randomBytes } from 'node:crypto';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import type { Plugin } from '../runtime/runtime.ts';
import { address } from './address.ts';
import { MAX_ATTACHMENT_BYTES, turnAttachments } from './attachments.ts';
import { blockedHandoffs, type HandoffConsumer } from './blocked-handoffs.ts';
import { configOwnership } from './config.ts';
import { ArgsError, HttpError } from './entry.ts';
import { ljoin, ltext } from './i18n.ts';
import type { StopScope } from './instances.ts';
import { OWNER_ID } from './members.ts';
import type { PluginMember, PluginMemberAttachment, PluginMemberRegistration, PluginMemberReply } from './members.ts';
import { findMentions, stripMentionMarks } from './mentions.ts';
import { deletedReferences, messageGist, messageOutput, messagePreview, messagesOut, relayBrief, visibleInTurn, visibleTo, withDeletedRefs, type Messages } from './messages.ts';
import { array, object } from './ops.ts';
import { cleanExternalText, cleanIncomingParts, dialogueParts, foldEvent, isStepPart, stepSummary, textOf, withExcerpts, addStepSummary, type StepSummary } from './parts.ts';
import { draftSchema, requireTopic, type Draft } from './topics.ts';
import { turnClientsSchema } from './turn-clients.ts';
import { TRACE_DIR, readTurnTrace, writeTurnTrace } from './turn-traces.ts';
import { TurnFailureError, partsSchema, senderSchema, usageSchema } from './types.ts';
import type { InstanceEvent, Member, Message, Part, Sender, SessionRefresh, Topic, TurnFailure, TurnInput, Usage } from './types.ts';
import { errorText, log, newId } from './util.ts';

const stringValue = { type: 'string' } as const;
const numberValue = { type: 'number' } as const;
const booleanValue = { type: 'boolean' } as const;
const strings = array(stringValue);
const channelStateOutput = object({
  live: array(object({
    turnId: stringValue, topicId: stringValue, memberId: stringValue, messageId: stringValue,
    origin: { type: 'string', enum: ['host', 'self'] }, depth: numberValue, parts: partsSchema, startedAt: numberValue,
    replyTo: stringValue, thread: stringValue, seq: numberValue, priorParts: numberValue, ...deletedReferences,
    read: strings, dispatchedAt: numberValue, model: stringValue, stopping: booleanValue, followUpOf: stringValue,
    usage: usageSchema,
  }, ['turnId', 'topicId', 'memberId', 'messageId', 'origin', 'depth', 'parts', 'startedAt', 'read'])),
  unread: array(object({ messageId: stringValue, memberId: stringValue, from: senderSchema, deferred: booleanValue }, ['messageId', 'memberId', 'from'])),
  queuedRetries: array(object({
    topicId: stringValue, memberId: stringValue, replyId: stringValue, turnId: stringValue,
    waitingOnTurnId: { type: ['string', 'null'] }, queuedAt: numberValue,
  }, ['topicId', 'memberId', 'replyId', 'turnId', 'waitingOnTurnId', 'queuedAt'])),
  messages: array(messageOutput), through: numberValue, turns: array({ type: 'object' }),
}, ['live', 'unread', 'queuedRetries']);

/** A message addressed to a member that the member has not read yet. */
export interface Unread {
  messageId: string;
  memberId: string;
  from: Sender;
  deferred?: boolean;
}

/** A turn that is running now. Its content lives here until the turn ends. */
export interface LiveTurn {
  turnId: string;
  topicId: string;
  memberId: string;
  messageId: string;
  origin: 'host' | 'self';
  /** How many hand-overs from agent to agent led to the deepest message this turn has read. */
  depth: number;
  parts: Part[];
  startedAt: number;
  /** The message this turn's reply answers. */
  replyTo?: string;
  /** The floor where this turn's reply is kept. */
  thread?: string;
  /** Channel position, if this reply already has one. */
  seq?: number;
  /** Number of parts that were already in the reply before this attempt. */
  priorParts?: number;
  /** The messages read by this turn that its default reply still accounts for. */
  read: string[];
  dispatchedAt?: number;
  model?: string;
  usage?: Usage;
  stopping?: boolean;
  /** A short follow-up reserved by a listener of the preceding turn's settlement. */
  followUpOf?: string;
}

interface TurnTrace {
  parts: Part[];
  /** All input sources, including reads later accounted for by a separate post. */
  read: string[];
}

type DeliveredFloor = { floor: string; seq: number };
type TurnPreview = { content: string; steps: StepSummary };
type PriorBaseline = { parts: number; steps?: StepSummary };
type SavedTurnMeta = {
  read: string[];
  preview?: TurnPreview;
  failure?: TurnFailure;
  retryAt?: number;
  modelMismatch?: string;
  delivered?: DeliveredFloor;
  cutoff?: number;
  prior?: PriorBaseline;
  followUpOf?: string;
};

function validRetryAt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.trunc(value) : undefined;
}

export interface TurnRecord {
  id: string;
  topicId: string;
  memberId: string;
  status: 'running' | 'completed' | 'failed' | 'canceled';
  origin: 'host' | 'self';
  replyId: string;
  /** Exactly what was handed to the member for this turn, appended input included. */
  inputText: string;
  /** The model recorded at execution time, when the adapter could identify it. */
  model: string | null;
  /** The configured model for this attempt, present when it differs from the reported model. */
  modelMismatch?: string;
  usage: Usage | null;
  error: string | null;
  /** A class reported by the adapter for this failed attempt. */
  failure?: TurnFailure;
  /** Earliest time (Unix ms) the adapter reported this failed attempt can be retried. */
  retryAt?: number;
  depth: number;
  startedAt: number;
  endedAt: number | null;
  dispatchedAt: number | null;
  sessionId: string | null;
  /** The previous host stopped this attempt before settlement. */
  interrupted?: true;
  followUpOf?: string;
  /** Compact summary populated by summary reads without loading disk traces. */
  preview?: TurnPreview & { silent: boolean };
  /** A turn with a trace and read receipts but no published reply. */
  silent?: TurnTrace;
  /** What this attempt produced, independent of the reply's accumulated content. */
  trace?: TurnTrace;
}

export type TurnSummary = Pick<TurnRecord, 'id' | 'replyId' | 'status' | 'startedAt' | 'endedAt' | 'error' | 'sessionId'>;
export type SettledUsage = Pick<TurnRecord, 'id' | 'topicId' | 'memberId' | 'sessionId' | 'model' | 'usage' | 'status' | 'failure' | 'replyId' | 'startedAt' | 'modelMismatch'> & {
  endedAt: number; client: string | null;
};

function turnPreview({ inputText, trace, silent, preview, ...turn }: TurnRecord, detail = false) {
  const output = silent || trace;
  const compact = preview ?? (output ? { content: textOf(output.parts).slice(0, 120), steps: stepSummary(output.parts), silent: !!silent } : undefined);
  return {
    ...turn,
    inputPreview: inputText.slice(0, 240),
    ...(detail ? { trace, silent } : compact ? { preview: compact } : {}),
  };
}

interface TurnFilters {
  turnId?: string;
  memberId?: string;
  sessionId?: string;
  withoutSession?: boolean;
  limit?: number;
  summary?: boolean;
}

type RetryMode = 'continue' | 'replay';
interface RetryRequest {
  topicId: string;
  memberId: string;
  replyId: string;
  turnId: string;
  queuedAt: number;
}
export interface QueuedRetry extends RetryRequest {
  /** The member's currently running turn, when visible to the caller. */
  waitingOnTurnId: string | null;
}
type RetryResult = { turn: LiveTurn; mode: RetryMode } | { queued: QueuedRetry; mode: 'replay' };
type PriorAttempt = { turn: TurnRecord; reply: Message };
type PreparedInput = { text: string; attachmentPaths?: string[]; cutoff?: number };
type OpenTurnOptions = Pick<LiveTurn, 'replyTo' | 'thread'> & Pick<Message, 'visibility'> & {
  turnId?: string; client?: string; read?: () => string[]; previous?: PriorAttempt; followUpOf?: string;
};
type InterruptedTurn = Pick<TurnRecord, 'id' | 'topicId' | 'memberId'>;
type RecoveryNotice = { from: Sender; content: string };

const NO_REPLY = 'NO_REPLY';

/** Strip a terminal control line from the last client reply without dropping its tool or card parts. */
function silentTail(parts: Part[], start: number, separator: string, allClaimed: boolean): Part[] | undefined {
  const tail = parts.slice(start);
  const text = tail.flatMap((part) => part.type === 'text' ? [part.text] : []).join(separator).trimEnd();
  const line = text.lastIndexOf('\n') + 1;
  if (text.slice(line).trimStart() !== NO_REPLY) return;

  let remain = allClaimed ? 0 : text.slice(0, line).trimEnd().length;
  return [...parts.slice(0, start), ...tail.flatMap<Part>((part) => {
    if (part.type !== 'text') return [part];
    if (remain <= 0) return [];
    const clipped = remain < part.text.length ? { ...part, text: part.text.slice(0, remain) } : part;
    remain -= part.text.length + separator.length;
    return [clipped];
  })];
}

function sameVisibility(a: Message['visibility'], b: Message['visibility']): boolean {
  return (a ?? 'all') === (b ?? 'all') || (Array.isArray(a) && Array.isArray(b)
    && a.every((id) => b.includes(id)) && b.every((id) => a.includes(id)));
}

const opensFloor = (message: Message) => message.threadable ?? message.from.kind === 'member';
const floorOf = (message: Message): string | undefined => message.thread ?? (opensFloor(message) ? message.id : undefined);
const floorExcerpt = (message?: Message) => {
  const clean = message ? messageGist(message).replace(/\s+/g, ' ') : '';
  const chars = [...clean];
  return chars.length > 16 ? `${chars.slice(0, 16).join('')}…` : clean || '原楼';
};

/** How much room, in Unicode characters, the bystander background of one turn may take. */
const BACKGROUND_BUDGET = 6000;

type SendInput = Pick<Message, 'visibility' | 'threadable'> & {
  topicId: string; from: Sender; content: string; targets?: string[]; replyTo?: string;
  requireRecipient?: boolean;
  quote?: boolean; thread?: string; attachments?: readonly (string | PluginMemberAttachment)[]; sourceIds?: string[]; fromTopic?: string; fromThread?: string; summary?: string; parts?: Part[];
};
type SendOptions = { recordChange?: (message: Message) => void };
type WakeGate = (topicId: string, memberId: string, waiting: readonly Message[]) => readonly string[];
type NewTopicSend = Pick<SendInput, 'from' | 'fromTopic' | 'content' | 'targets' | 'visibility' | 'requireRecipient'>;
type RecipientTopic = Pick<Topic, 'members' | 'defaultMember'>;
type MessageReceiver = NonNullable<PluginMemberRegistration['receive']>;
type DeliveryGrant = { credential: string; topicId: string; messageId: string; memberId: string; replyId: string };

/** The single way in for every input, and the only place that decides who gets what and when. */
export interface A2A extends HandoffConsumer {
  /**
   * What an agent says is one hand-over deeper than what it answers, or than its turn without `replyTo`.
   * When `a2a.maxDepth` is positive, sending to an agent past that limit throws with the reason; `0` means unlimited.
   * A person can still be asked.
   *
   * `fromTopic`: the topic a member or a person says this in. When that is another topic, it hands the work to this one:
   * with no names, the target is the other topic's available default member, then the sender itself there.
   * The topic it was said from gets a brief receipt. `summary` supplies the words for that receipt. The receipt goes
   * on the floor `fromThread` heads there; without one, on the floor of the member's running turn, else the main line.
   *
   * `replyTo`: the message this one answers. The reply joins that floor or starts a floor under that message.
   * `quote` keeps a citation on the main line. Without an answer or citation, `thread` lets a plugin put a
   * message under an existing floor head.
   *
   * `parts`: structured content such as a card or an external excerpt. Excerpts carry their own original text.
   * Plugin members use explicit targets. Identities declared as conversation input share the
   * person's recipient fallback when their target list is empty.
   */
  send(input: SendInput, options?: SendOptions): { message: Message; targets: string[] };
  /** Called by a registered plugin member handle. Destination and sender are taken from the grant. */
  replyToDelivery(sender: PluginMember['sender'], credential: string, content: string, targets?: PluginMemberReply['targets'], attachments?: PluginMemberReply['attachments']): Message;
  checkTargets(topicId: string, targets: string[]): void;
  /** Check the first, unquoted hand-off before creating a topic with the given default member. */
  checkNewTopicSend(input: NewTopicSend, defaultMember?: string): void;
  /** Would this member be woken in this topic: a topic can say who works in it, and then only those are. A person is never kept out. */
  worksIn(topicId: string, memberId: string): boolean;
  /** Most recent people-to-agent conversations, then other published repliers. */
  recentContacts(topicId: string): Iterable<string>;
  /** Who has not yet read what was addressed to them. There is no queue: a message is in the channel, read or unread. */
  unread(topicId: string): Unread[];
  /** All visible messages from others since this member's read position. */
  unreadCount(topicId: string, memberId: string): number;
  unreadCounts(memberId: string): Map<string, number>;
  live(topicId: string): LiveTurn[];
  /** Per-attempt facts, newest first, without prompt text or trace payloads. */
  turnSummaries(topicId: string): Iterable<{ memberId: string; turn: TurnSummary; usage: Usage | null }>;
  /** One final bill per ended attempt in the half-open interval, without content or trace payloads. */
  settledUsage(from: number, until: number): Iterable<SettledUsage>;
  /** The most recent actual model reported by this member's turns, if any. */
  lastModel(memberId: string): { model: string; turnId: string; at: number } | null;
  /** The actual model reported for one turn, if any. */
  turnModel(turnId: string): string | null;
  /** Unread delivery receipts, including those for a member who cannot currently be woken. */
  pending(filter: { topicId?: string; memberId?: string }): Pick<Unread, 'messageId' | 'memberId'>[];
  /** Keep the returned message IDs unread until they are eligible for automatic turn delivery. */
  registerWakeGate(gate: WakeGate): () => void;
  /** Ask the ordinary delivery scheduler to check this topic again. */
  wake(topicId: string): Promise<void>;
  /** Close these pending receipts without adding input to a running turn. May join a send transaction. */
  settle(memberId: string, messageIds: readonly string[]): number;
  /**
   * While held, normal delivery pauses. New messages are stored unread until delivery resumes.
   */
  hold(on: boolean): void;
  /** Whether delivery is currently on hold. */
  held(): boolean;
  /** Publish and append one scoped message to an exact running turn during a delivery hold. */
  appendDuringHold(turn: Pick<LiveTurn, 'topicId' | 'memberId' | 'turnId'>, input: Pick<SendInput, 'from' | 'content'>): Message | undefined;
  /** Append text to the exact running turn without creating a channel message or claiming input. */
  appendNote(turn: Pick<LiveTurn, 'topicId' | 'memberId' | 'turnId'>, text: string): Promise<boolean>;
  /** Reserve one same-floor follow-up synchronously during the specified turn's canceled event. */
  reserveFollowUp(turn: Pick<TurnRecord, 'id' | 'topicId' | 'memberId'>, text: string): boolean;
  /** Interrupt the member's turn so that it reads what waits for it now. */
  readNow(topicId: string, memberId: string): Promise<void>;
  /** Interrupt the member's turn; with `force`, end its instance. Without `memberId`, every running turn in the topic. */
  stop(topicId: string, memberId?: string, opts?: { force?: boolean; expectedTurnId?: string; reason?: string }): Promise<void>;
  /** Retry a failed or canceled reply in place, waiting if the member is busy here. */
  retry(topicId: string, replyId: string, turnId: string): RetryResult;
  queuedRetries(topicId: string, viewerId: string): QueuedRetry[];
  /** Supply the planned restart receipt for these interrupted turns. */
  claimInterrupted(pairs: { topicId: string; memberId: string; turnId?: string }[], notice: (turn: InterruptedTurn) => RecoveryNotice): InterruptedTurn[];
  /** Persist a change to the structured content of this exact reply while its turn is running. */
  reviseReply(topicId: string, memberId: string, turnId: string, revise: (parts: readonly Part[]) => Part[]): Message | undefined;
  turns(topicId: string, opts?: number | TurnFilters): TurnRecord[];
  withReplyModels<T extends Message>(messages: T[]): (T & { model?: string; modelMismatch?: string })[];
  /** Mark main-line operational notices that every recipient has read without any visible saved reply. */
  withSilentHandled<T extends Message>(messages: T[], viewerId: string): (T & { silentHandled?: true })[];
  /** Hydrate a single visible message with full execution parts loaded on demand from turn traces. */
  withReplyDetail(message: Message): Message;
  /**
   * The member has read by itself: the whole topic up to now, or the messages named. A member reads what the
   * host hands it at a turn, what it pulls or greps and then marks, and what it asks for by id.
   * Returns how many were waiting and are now read.
   */
  markRead(topicId: string, memberId: string, messageId?: string | string[]): number;
  /** A page of one floor the member read in its running turn. Moves the floor's delivered position to the page's end when the page reaches back to the first message past it. */
  markCovered(topicId: string, memberId: string, floor: string, shown: readonly Message[]): void;
  /** Defer extra/appended messages in the current running turn until after this turn finishes. */
  defer(topicId: string, memberId: string, messageIds: string[]): { deferred: string[]; remaining: number };
}

type FloorActivity = {
  thread: string | null;
  headSeq?: number;
  authors: Sender[];
  count: number;
  from: number;
  to: number;
};

type OtherFloorActivity = {
  recent: boolean;
  floors: FloorActivity[];
  omitted?: { count: number; from: number };
};

export interface TurnInit {
  topicId: string;
  /** The turn this input is composed for. */
  turnId: string;
  member: Member;
  /** True on the first turn a session has here (a new session, or one adopted from outside). */
  opening?: boolean;
  /** Present only while composing after an instance start succeeded. */
  refreshed?: SessionRefresh;
  /** The message that woke the member, when there is one. */
  trigger?: Message;
  /** Where the turn's default reply will appear. */
  reply?: Pick<LiveTurn, 'replyTo' | 'thread'> & { visibility?: Message['visibility'] };
  /** Everything in the topic the member has not been given yet, oldest first. */
  messages: Message[];
  /**
   * The ids among `messages` that this batch hands to the member: what it is to deal with now. The rest is context.
   * `Message.to` is not the same thing: a revision can add recipients to a message that was said before.
   */
  addressed: string[];
  /** For the first turn a session has here only (a new one, or one made outside the host and taken in): what was said just before, so the member knows where the channel stands. */
  recent?: Message[];
  /** How many older messages were left out (they are in the topic's channel file). */
  earlier?: number;
  /** Messages since the member was last given the channel that are not handed over now: not addressed to it, and before the last few. */
  skipped?: { count: number; from: number; to: number };
  /** Read-only public activity through this ordinary batch's frozen boundary. Call only when rendering it. */
  otherFloorActivity?: (limit: number) => OtherFloorActivity | undefined;
  /** True when this input joins a turn that is already running. */
  append: boolean;
  /** System instruction before the messages being replayed. */
  note?: string;
}

declare module '../runtime/runtime.ts' {
  interface Services {
    a2a: A2A;
  }
  interface Events {
    'channel.updated': { topicId: string; ownerUnread: number; silentHandled?: string[] };
    /** A retry was accepted for a reply whose failed or canceled turn is still current. */
    'turn.retryQueued': RetryRequest;
    'a2a.holdChanged': { held: boolean };
    'turn.started': { turn: LiveTurn };
    'turn.dispatched': { topicId: string; memberId: string; turnId: string; dispatchedAt: number };
    /** The last synchronous changes to a processing reply before it is settled. */
    'turn.closing': { turn: LiveTurn };
    'turn.ended': { turn: TurnRecord; message?: Message; discardedReplyId?: string; silentHandled?: string[] };
  }
  interface Hooks {
    /** Text for one turn's input; the pieces are joined in order. */
    'turn.init': [TurnInit, string];
  }
}

type Row = Record<string, string | number | null>;
function paragraphEnd(text: string, from: number): number {
  let end = text.lastIndexOf('\n');
  while (end >= from && end > 0) {
    const previous = text.lastIndexOf('\n', end - 1);
    if (previous < 0) break;
    if (!text.slice(previous + 1, end).trim()) return end + 1;
    end = previous;
  }
  return 0;
}
export const a2aPlugin: Plugin = {
  name: 'a2a',
  core: true,
  needs: ['store', 'config', 'members', 'topics', 'messages', 'instances', 'notices', 'push', 'entry'],
  start(ctx) {
    const store = ctx.get('store');
    const { db } = store;
    const config = configOwnership(ctx.get('config'));
    const members = ctx.get('members');
    const topics = ctx.get('topics');
    const messages = ctx.get('messages');
    const instances = ctx.get('instances');
    const notices = ctx.get('notices');
    const push = ctx.get('push');
    db.exec(`
      CREATE TABLE IF NOT EXISTS a2a_sent (message_id TEXT PRIMARY KEY, depth INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS a2a_turns (
        id TEXT PRIMARY KEY, topic_id TEXT NOT NULL, member_id TEXT NOT NULL, status TEXT NOT NULL, origin TEXT NOT NULL,
        reply_id TEXT NOT NULL, input_text TEXT NOT NULL DEFAULT '', usage TEXT, error TEXT, depth INTEGER NOT NULL DEFAULT 0,
        started_at INTEGER NOT NULL, ended_at INTEGER, dispatched_at INTEGER, session_id TEXT, model TEXT, trace TEXT
      );
      CREATE INDEX IF NOT EXISTS a2a_turns_topic ON a2a_turns (topic_id, started_at);
      CREATE INDEX IF NOT EXISTS a2a_turns_ended ON a2a_turns (ended_at) WHERE ended_at IS NOT NULL;
      ${turnClientsSchema}
      CREATE TABLE IF NOT EXISTS a2a_cursors (
        topic_id TEXT NOT NULL, member_id TEXT NOT NULL, seq INTEGER NOT NULL, PRIMARY KEY (topic_id, member_id)
      );
      CREATE TABLE IF NOT EXISTS a2a_addressed (
        topic_id TEXT NOT NULL, message_id TEXT NOT NULL, member_id TEXT NOT NULL, seq INTEGER NOT NULL, read_at INTEGER,
        PRIMARY KEY (message_id, member_id)
      );
      CREATE INDEX IF NOT EXISTS a2a_addressed_unread ON a2a_addressed (member_id, topic_id) WHERE read_at IS NULL;
      CREATE TABLE IF NOT EXISTS a2a_delivery_grants (
        credential TEXT PRIMARY KEY, topic_id TEXT NOT NULL, message_id TEXT NOT NULL,
        member_id TEXT NOT NULL, reply_id TEXT NOT NULL, UNIQUE (message_id, member_id)
      );
      CREATE TABLE IF NOT EXISTS a2a_retries (
        reply_id TEXT PRIMARY KEY, topic_id TEXT NOT NULL, member_id TEXT NOT NULL, turn_id TEXT NOT NULL, queued_at INTEGER NOT NULL
      );
    `);
    const saveTurnModel = db.prepare('UPDATE a2a_turns SET model = ? WHERE id = ?');
    const saveTurnClient = db.prepare('INSERT INTO a2a_turn_clients (turn_id, client) VALUES (?, ?)');
    for (const declaration of [
      { key: 'chat.floorFoldAt', kind: 'number' as const, default: 3, minimum: 1, maximum: 100, unit: 'items' as const, presets: [1, 3, 4, 6, 8, 10, 15, 20], section: 'general', label: { default: '楼内回复折叠条数', translations: { zh: '楼内回复折叠条数', en: 'Fold floors at' } }, description: { default: '打开主题时，一栋楼的回复达到这个条数就收起（手动展开或收起只留在当前浏览会话中，切题或刷新后重新按此规则收起）。看着主题时新来的回复不会让楼折叠。', translations: { zh: '打开主题时，一栋楼的回复达到这个条数就收起（手动展开或收起只留在当前浏览会话中，切题或刷新后重新按此规则收起）。看着主题时新来的回复不会让楼折叠。', en: 'When a topic opens, a floor with at least this many replies starts folded (manual expand/collapse stays in memory for the current visit and resets when switching topics or refreshing). Replies that arrive while you are reading never fold it.' } } },
      { key: 'chat.floorTail', kind: 'number' as const, default: 2, minimum: 0, maximum: 50, unit: 'items' as const, presets: [0, 1, 2, 3, 5, 8], section: 'general', label: { default: '折叠后保留最新回复', translations: { zh: '折叠后保留最新回复', en: 'Replies kept when folded' } }, description: { default: '楼收起后，楼主下面默认仍然显示的最新回复条数；设为 0 表示默认全收起（待你处理和进行中的回复仍会露出）。', translations: { zh: '楼收起后，楼主下面默认仍然显示的最新回复条数；设为 0 表示默认全收起（待你处理和进行中的回复仍会露出）。', en: 'How many of the newest replies stay visible under a folded floor head; 0 folds ordinary replies away by default while keeping replies waiting for you or still streaming visible.' } } },
      { key: 'a2a.recent', kind: 'number' as const, default: 20, minimum: 0, maximum: 200, unit: 'items' as const, presets: [0, 5, 10, 20, 30, 50, 100], section: 'runtime', label: { default: '新会话附带消息', translations: { zh: '新会话附带消息', en: 'Recent context messages' } }, description: { default: '新进主题或交接后重开会话时，默认带给成员的最近消息条数。', translations: { zh: '新进主题或交接后重开会话时，默认带给成员的最近消息条数。', en: 'Number of recent messages included in the first turn of a new session.' } } },
      { key: 'a2a.maxDepth', kind: 'number' as const, default: 0, minimum: 0, integer: true, unit: 'levels' as const, presets: [0, 5, 10, 20, 50], section: 'runtime', label: { default: '成员接力上限', translations: { zh: '成员接力上限', en: 'Max member relay depth' } }, description: { default: '成员之间连续 @ 接力的最大深度；0 表示不限，找人不受此限制。', translations: { zh: '成员之间连续 @ 接力的最大深度；0 表示不限，找人不受此限制。', en: 'Maximum relay depth between members; 0 means unlimited, and mentioning the owner is not limited.' } } },
      { key: 'a2a.defaultMember', kind: 'member' as const, default: '', section: 'members', label: { default: '默认回复成员', translations: { zh: '默认回复成员', en: 'Default member' } }, description: { default: '新主题里没有指定成员时默认回复的成员。', translations: { zh: '新主题里没有指定成员时默认回复的成员。', en: 'Default member that replies when a new topic does not mention anyone.' } } },
    ]) ctx.effect(config.declare({ scope: 'settings', owner: 'core', fields: [declaration] }));

    const independent = Symbol('independent replies');
    const textMessage = Symbol('current client text message');
    /** Client messages that ran a tool: what they said is the process around it, not an answer. */
    const processMessages = Symbol('client messages that ran tools');
    /** Which client message each text part came from, told apart even after a reply revision. */
    const textMessageOf = new WeakMap<Part, string>();
    const configuredModel = Symbol('configured model');
    const replyVisibility = Symbol('reply visibility');
    const priorReply = Symbol('prior reply');
    const revisedReply = Symbol('revised reply');
    const sources = Symbol('input sources');
    const deferred = Symbol('deferred messages');
    const deliveredFloor = Symbol('delivered floor seq');
    const activityCutoff = Symbol('activity scan cutoff');
    const stopReason = Symbol('stop reason');
    type TextMessage = { id: string | undefined; start: number; prefix?: string };
    type RunningTurn = Omit<LiveTurn, 'priorParts'> & {
      [independent]: { posted: string[]; claimed: Set<string>; outsideRead: Set<string> };
      [textMessage]?: TextMessage;
      [processMessages]: Set<string>;
      [configuredModel]?: string;
      [replyVisibility]: Message['visibility'];
      [priorReply]?: Message;
      [revisedReply]?: true;
      [sources]: Set<string>;
      [deferred]: Set<string>;
      [deliveredFloor]?: DeliveredFloor;
      [activityCutoff]?: number;
      [stopReason]?: string;
    };
    const running = new Map<string, RunningTurn>();
    const settling = new Map<string, { turnId: string; registerFollowUp?: (text: string) => boolean }>();
    const preparedFloorDelivery = new WeakMap<RunningTurn, DeliveredFloor>();
    const idleWaiters = new Map<string, (() => void)[]>();
    const waking = new Set<string>();
    const dirty = new Set<string>();
    const key = (topicId: string, memberId: string) => `${topicId}:${memberId}`;
    const interrupted = new Map<string, { turn: TurnRecord; notice?: (turn: InterruptedTurn) => RecoveryNotice }>();
    const retryQueue = new Map<string, RetryRequest[]>();
    const insertRetryRow = db.prepare('INSERT INTO a2a_retries (reply_id, topic_id, member_id, turn_id, queued_at) VALUES (?, ?, ?, ?, ?)');
    const deleteRetryRow = db.prepare('DELETE FROM a2a_retries WHERE reply_id = ?');

    /** How many hand-overs from member to member led to a message (0 for what a person or a plugin said). */
    const depthOf = (messageId: string) =>
      ((db.prepare('SELECT depth FROM a2a_sent WHERE message_id = ?').get(messageId) as Row | undefined)?.depth as number | undefined) ?? 0;
    const setDepth = (messageId: string, depth: number) => {
      if (depth > 0) db.prepare('INSERT OR REPLACE INTO a2a_sent (message_id, depth) VALUES (?, ?)').run(messageId, depth);
    };
    const selectCursor = db.prepare('SELECT seq FROM a2a_cursors WHERE topic_id = ? AND member_id = ?');
    const selectCursors = db.prepare('SELECT topic_id, seq FROM a2a_cursors WHERE member_id = ?');
    const cursorOf = (topicId: string, memberId: string) =>
      (selectCursor.get(topicId, memberId) as { seq: number } | undefined)?.seq ?? 0;
    const positions = (rows: { topic_id: string; seq: number }[]) => new Map(rows.map(({ topic_id, seq }) => [topic_id, seq]));
    const selectSomeCursors = db.prepare('SELECT topic_id, seq FROM a2a_cursors WHERE member_id = ? AND topic_id IN (SELECT value FROM json_each(?))');
    const cursorsOf = (memberId: string, ids?: ReadonlySet<string>) => positions(
      (ids ? selectSomeCursors.all(memberId, JSON.stringify([...ids])) : selectCursors.all(memberId)) as { topic_id: string; seq: number }[]);
    const unreadCounts = (memberId: string, ids?: ReadonlySet<string>) => messages.countsAfter(cursorsOf(memberId, ids), memberId, ids);
    const seedCursor = db.prepare('INSERT INTO a2a_cursors (topic_id, member_id, seq) VALUES (?, ?, ?) ON CONFLICT DO NOTHING');
    const advanceCursor = db.prepare(`INSERT INTO a2a_cursors (topic_id, member_id, seq) VALUES (?, ?, ?)
      ON CONFLICT(topic_id, member_id) DO UPDATE SET seq = MAX(a2a_cursors.seq, excluded.seq)`);
    const setCursor = (topicId: string, memberId: string, seq: number) => {
      advanceCursor.run(topicId, memberId, seq);
    };
    const unreadCount = (topicId: string, memberId: string) => messages.countAfter(topicId, cursorOf(topicId, memberId), memberId);
    ctx.effect(push.forward('channel.updated'));
    const channelUpdated = (topicId: string, silentHandled?: string[]) => {
      const ownerUnread = unreadCount(topicId, OWNER_ID);
      ctx.runtime.emit('channel.updated', {
        topicId, ownerUnread,
        ...(silentHandled?.length ? { silentHandled } : {}),
      });
      topics.status.set('unread', topicId, ownerUnread);
    };
    const queuedRetry = (request: RetryRequest, viewerId: string): QueuedRetry => {
      const active = running.get(key(request.topicId, request.memberId));
      return { ...request, waitingOnTurnId: active && visibleTo(active[replyVisibility], viewerId) ? active.turnId : null };
    };
    const removeQueuedRetries = (discard: (request: RetryRequest) => boolean) => {
      const changed = new Set<string>();
      for (const [pair, queue] of retryQueue) {
        const remaining: RetryRequest[] = [];
        let removed = false;
        for (const request of queue) {
          if (!discard(request)) remaining.push(request);
          else {
            deleteRetryRow.run(request.replyId);
            removed = true;
          }
        }
        if (!removed) continue;
        changed.add(queue[0]!.topicId);
        if (remaining.length) retryQueue.set(pair, remaining);
        else retryQueue.delete(pair);
      }
      return changed;
    };
    const readTurnSummary = (row: Row): TurnSummary => ({
      id: row.id as string,
      status: row.status === 'interrupted' ? 'failed' : row.status as TurnRecord['status'],
      replyId: row.reply_id as string,
      error: row.error as string | null,
      startedAt: row.started_at as number,
      endedAt: row.ended_at as number | null,
      sessionId: row.session_id as string | null,
    });
    const readUsage = (row: Row): Usage | null => {
      const saved = row.usage ? JSON.parse(row.usage as string) as (Usage & { _inputFormat: 'inclusive' }) | null : null;
      if (!saved) return null;
      const { _inputFormat, ...usage } = saved;
      return usage;
    };
    const settledBills = db.prepare(`SELECT t.id, t.topic_id, t.member_id, t.session_id,
      COALESCE(t.model, json_extract(t.usage, '$.model')) AS model,
      t.status, t.reply_id, t.started_at, t.ended_at, t.usage,
      json_extract(t.trace, '$.failure') AS trace_failure,
      json_extract(t.trace, '$.modelMismatch') AS trace_model_mismatch,
      c.client
      FROM a2a_turns t LEFT JOIN a2a_turn_clients c ON c.turn_id = t.id
      WHERE t.ended_at >= ? AND t.ended_at < ?`);
    const latestMemberModel = db.prepare(`SELECT id, COALESCE(model, json_extract(usage, '$.model')) AS model,
      COALESCE(ended_at, started_at) AS at
      FROM a2a_turns
      WHERE member_id = ? AND COALESCE(model, json_extract(usage, '$.model')) IS NOT NULL
        AND COALESCE(model, json_extract(usage, '$.model')) != ''
      ORDER BY started_at DESC, rowid DESC LIMIT 1`);
    const modelOfTurn = db.prepare(`SELECT COALESCE(model, json_extract(usage, '$.model')) AS model FROM a2a_turns WHERE id = ?`);
    const readMeta = (row: Row): SavedTurnMeta => {
      const parsed = row.trace ? JSON.parse(row.trace as string) as Partial<SavedTurnMeta> : {};
      return {
        read: Array.isArray(parsed.read) ? parsed.read : [],
        ...(parsed.preview ? { preview: parsed.preview } : {}),
        ...(parsed.failure ? { failure: parsed.failure } : {}),
        ...(validRetryAt(parsed.retryAt) ? { retryAt: validRetryAt(parsed.retryAt) } : {}),
        ...(parsed.modelMismatch ? { modelMismatch: parsed.modelMismatch } : {}),
        ...(parsed.delivered ? { delivered: parsed.delivered } : {}),
        ...(parsed.prior ? { prior: parsed.prior } : {}),
        ...(parsed.followUpOf ? { followUpOf: parsed.followUpOf } : {}),
      };
    };
    const saveTurnParts = (topicId: string, turnId: string, parts: readonly Part[]) => {
      const topic = topics.get(topicId);
      if (topic) writeTurnTrace(topic.dir, turnId, parts);
    };
    const loadTurnParts = (topicId: string, turnId: string): Part[] | undefined => {
      const topic = topics.get(topicId);
      return topic ? readTurnTrace(topic.dir, turnId) : undefined;
    };
    const saveTrace = db.prepare('UPDATE a2a_turns SET trace = ? WHERE id = ?');
    const turnById = db.prepare('SELECT * FROM a2a_turns WHERE id = ?');
    const replyTurns = db.prepare('SELECT id, topic_id, member_id, status, trace FROM a2a_turns WHERE reply_id = ? ORDER BY started_at ASC, rowid ASC');
    const turnInput = db.prepare('SELECT input_text FROM a2a_turns WHERE topic_id = ? AND id = ?');
    const latestTurn = db.prepare('SELECT id FROM a2a_turns WHERE topic_id = ? AND member_id = ? ORDER BY started_at DESC, rowid DESC LIMIT 1');
    const latestActivityCutoff = db.prepare(`SELECT json_extract(trace, '$.cutoff') AS cutoff FROM a2a_turns
      WHERE topic_id = ? AND member_id = ? AND status = 'completed' AND dispatched_at IS NOT NULL
        AND json_extract(trace, '$.cutoff') IS NOT NULL ORDER BY started_at DESC, rowid DESC LIMIT 1`);
    const replyModels = db.prepare(`
      SELECT t.id, t.reply_id, COALESCE(t.model, json_extract(t.usage, '$.model')) AS model,
        json_extract(t.trace, '$.modelMismatch') AS model_mismatch
        FROM json_each(?) AS wanted JOIN a2a_turns AS t ON t.id = wanted.value
    `);
    const withReplyModels: A2A['withReplyModels'] = (items) => {
      const ids = items.flatMap(({ turnId }) => turnId ? [turnId] : []);
      if (!ids.length) return items;
      const rows = replyModels.all(JSON.stringify([...new Set(ids)])) as Row[];
      const byTurn = new Map(rows.map((row) => [row.id, row]));
      return items.map((message) => {
        const row = byTurn.get(message.turnId ?? '');
        if (!row || row.reply_id !== message.id || typeof row.model !== 'string' || !row.model) return message;
        return { ...message, model: row.model, ...(row.model_mismatch ? { modelMismatch: row.model_mismatch as string } : {}) };
      });
    };
    const sameDialoguePart = (a: Part, b: Part): boolean => {
      if (a.type !== b.type) return false;
      if (a.type === 'text' && b.type === 'text') return a.text === b.text;
      if (a.type === 'card' && b.type === 'card') return a.ask === b.ask && a.kind === b.kind;
      if (a.type === 'reference' && b.type === 'reference') return a.dir === b.dir && a.address === b.address;
      if (a.type === 'excerpt' && b.type === 'excerpt') return a.text === b.text && a.url === b.url;
      return false;
    };
    const alignDialogue = (authoritative: readonly Part[], from: number, attemptDialogue: readonly Part[]): number => {
      if (!attemptDialogue.length) return from;
      for (let i = from; i <= authoritative.length - attemptDialogue.length; i++) {
        if (attemptDialogue.every((part, offset) => sameDialoguePart(authoritative[i + offset]!, part))) return i;
      }
      for (let i = from; i < authoritative.length; i++) {
        if (sameDialoguePart(authoritative[i]!, attemptDialogue[0]!)) return i;
      }
      return -1;
    };
    const withReplyDetail: A2A['withReplyDetail'] = (message) => {
      const rows = replyTurns.all(message.id) as Row[];
      const persisted = messages.turnsOf(message.id);
      const rowByTurn = new Map<string, { active?: RunningTurn; priorParts?: number }>();
      for (const row of rows) {
        const turnId = row.id as string;
        const active = row.status === 'running' ? running.get(key(row.topic_id as string, row.member_id as string)) : undefined;
        const priorParts = row.trace ? readMeta(row).prior?.parts : undefined;
        rowByTurn.set(turnId, { active: active?.turnId === turnId ? active : undefined, priorParts });
      }
      // Persisted channel order (rebuilt into message_turns) is the durable attempt chain; enrich with live/a2a_turns state
      // and append any turns recorded only in a2a_turns (e.g. not yet flushed to channel.jsonl).
      const sources: { turnId: string; active?: RunningTurn; priorParts?: number }[] = [];
      const seen = new Set<string>();
      for (const item of persisted) {
        const liveInfo = rowByTurn.get(item.turnId);
        sources.push({
          turnId: item.turnId,
          active: liveInfo?.active,
          priorParts: liveInfo?.priorParts ?? item.priorParts,
        });
        seen.add(item.turnId);
      }
      for (const row of rows) {
        const turnId = row.id as string;
        if (seen.has(turnId)) continue;
        const liveInfo = rowByTurn.get(turnId);
        sources.push({ turnId, active: liveInfo?.active, priorParts: liveInfo?.priorParts });
        seen.add(turnId);
      }
      if (!sources.length) return message;
      const { steps: _steps, ...base } = message;
      const authoritative = message.parts;
      const merged: Part[] = [];
      let authIndex = 0;
      for (const source of sources) {
        const attempt = source.active ? publishedParts(source.active) : loadTurnParts(message.topicId, source.turnId);
        if (!attempt?.length) continue;
        if (source.priorParts !== undefined) {
          const floor = Math.min(source.priorParts, authoritative.length);
          if (floor > authIndex) {
            merged.push(...authoritative.slice(authIndex, floor));
            authIndex = floor;
          }
        }
        const aligned = alignDialogue(authoritative, authIndex, dialogueParts(attempt));
        if (aligned > authIndex) {
          merged.push(...authoritative.slice(authIndex, aligned));
          authIndex = aligned;
        }
        for (const part of attempt) {
          if (isStepPart(part)) {
            merged.push(part);
            continue;
          }
          if (authIndex < authoritative.length && sameDialoguePart(authoritative[authIndex]!, part)) {
            merged.push(authoritative[authIndex++]!);
          }
        }
      }
      if (authIndex < authoritative.length) merged.push(...authoritative.slice(authIndex));
      return { ...base, parts: merged };
    };
    const pendingText: Part = { type: 'text', text: '' };
    const pendingFrom = (live: RunningTurn) => {
      const message = live[textMessage];
      return message?.prefix === undefined ? undefined : message.start;
    };
    const publishedParts = (live: RunningTurn, parts = live.parts) => {
      const from = pendingFrom(live);
      // Keep the same part positions in snapshots and the stream, even when tools split a candidate.
      return from === undefined ? parts : parts.map((part, i) => i >= from && part.type === 'text' ? pendingText : part);
    };
    const buildTurnRecord = (row: Row, meta: SavedTurnMeta, parts: Part[], compact = false): TurnRecord => {
      const live = row.status === 'running' ? running.get(key(row.topic_id as string, row.member_id as string)) : undefined;
      const effectiveParts = live?.turnId === row.id ? publishedParts(live) : parts;
      const reply = messages.storedRouting(row.reply_id as string);
      const silent = !reply;
      const trace: TurnTrace = { parts: effectiveParts, read: meta.read };
      const preview = compact
        ? {
            ...(live?.turnId === row.id
              ? { content: textOf(effectiveParts).slice(0, 120), steps: stepSummary(effectiveParts) }
              : meta.preview ?? { content: '', steps: { count: 0, tools: 0, failed: 0 } }),
            silent,
          }
        : undefined;
      return {
        ...readTurnSummary(row),
        ...(meta.failure ? { failure: meta.failure } : {}),
        ...(meta.retryAt ? { retryAt: meta.retryAt } : {}),
        ...(meta.modelMismatch ? { modelMismatch: meta.modelMismatch } : {}),
        ...(row.status === 'interrupted' ? { interrupted: true as const } : {}),
        ...(meta.followUpOf ? { followUpOf: meta.followUpOf } : {}),
        topicId: row.topic_id as string,
        memberId: row.member_id as string,
        origin: row.origin as TurnRecord['origin'],
        inputText: row.input_text as string,
        model: row.model as string | null,
        usage: readUsage(row),
        depth: row.depth as number,
        dispatchedAt: row.dispatched_at as number | null,
        ...(preview ? { preview } : {}),
        ...(silent ? { silent: trace } : { trace }),
      };
    };
    const readTurn = (row: Row, loadedParts?: Part[]): TurnRecord => {
      const meta = readMeta(row);
      const live = row.status === 'running' ? running.get(key(row.topic_id as string, row.member_id as string)) : undefined;
      const parts = loadedParts ?? (live?.turnId === row.id ? publishedParts(live) : (loadTurnParts(row.topic_id as string, row.id as string) ?? []));
      return buildTurnRecord(row, meta, parts, false);
    };
    const readTurnPreview = (row: Row): TurnRecord => buildTurnRecord(row, readMeta(row), [], true);
    const traceOf = (live: RunningTurn, parts = live.parts): TurnTrace => ({ parts, read: [...live[sources]] });
    const savedMetaOf = (live: RunningTurn, parts = live.parts, extra: Partial<SavedTurnMeta> = {}): SavedTurnMeta => ({
      read: [...live[sources]],
      preview: { content: textOf(parts).slice(0, 120), steps: stepSummary(parts) },
      ...(live[deliveredFloor] ? { delivered: live[deliveredFloor] } : {}),
      ...(live.followUpOf ? { followUpOf: live.followUpOf } : {}),
      ...(live[priorReply] ? { prior: { parts: live[priorReply].parts.length, ...(live[priorReply].steps ? { steps: live[priorReply].steps } : {}) } } : {}),
      ...extra,
    });
    const replyParts = (live: RunningTurn, parts = live.parts) =>
      live[priorReply] ? [...live[priorReply].parts, ...parts] : parts;
    // Save the accumulated public reply together with the raw output of this attempt.
    const checkpoint = (live: RunningTurn, parts = live.parts) => {
      saveTurnParts(live.topicId, live.turnId, parts);
      const publicParts = replyParts(live, dialogueParts(publishedParts(live, parts)));
      const publicSteps = addStepSummary(live[priorReply]?.steps, stepSummary(parts));
      store.tx(() => {
        messages.checkpointReply(live.messageId, publicParts, publicSteps);
        saveTrace.run(JSON.stringify(savedMetaOf(live, parts)), live.turnId);
      });
    };
    const settleParts = (parts: Part[], completed: boolean): Part[] =>
      parts.map((part) =>
        part.type === 'tool' && part.status === 'running' ? { ...part, status: completed ? 'done' : 'failed' } : part);
    const turnFilters = `
      FROM a2a_turns AS t LEFT JOIN json_each(?) AS preparing ON preparing.key = t.id
      WHERE t.topic_id = ? AND (? IS NULL OR t.member_id = ?)
        AND (? IS NULL OR t.id = ?)
        AND (? IS NULL OR COALESCE(NULLIF(t.session_id, ''), preparing.value) = ?)
        AND (? = 0 OR COALESCE(NULLIF(t.session_id, ''), preparing.value) IS NULL)
      ORDER BY t.started_at DESC, t.rowid DESC LIMIT ?
    `;
    const filteredTurns = db.prepare(`SELECT t.* ${turnFilters}`);
    const filteredTurnPreviews = db.prepare(`
      SELECT t.id, t.topic_id, t.member_id, t.status, t.origin, t.reply_id,
        substr(t.input_text, 1, 240) AS input_text, t.usage, t.error, t.depth,
        t.started_at, t.ended_at, t.dispatched_at, t.session_id, t.model, t.trace
      ${turnFilters}
    `);
    const logFailed = (turn: TurnRecord) =>
      log('a2a', `turn failed: topic=${turn.topicId} member=${members.get(turn.memberId)?.name ?? turn.memberId} reply=${turn.replyId} dispatched=${turn.dispatchedAt !== null} reason=${turn.error ?? 'unknown'}`);

    // Close replies left open by the previous host. Other startup handlers can claim their turns before catch-up.
    const interruptedReason = '宿主停止时这一轮还在进行';
    const failInterrupted = db.prepare("UPDATE a2a_turns SET status = 'interrupted', error = ?, ended_at = ?, trace = ? WHERE id = ?");
    for (const open of messages.openReplies()) {
      const row = open.turnId ? turnById.get(open.turnId) as Row | undefined : undefined;
      const savedMeta = row?.status === 'running' ? readMeta(row) : undefined;
      const savedParts = row?.status === 'running' ? loadTurnParts(open.topicId, open.turnId!) : undefined;
      const settledAttempt = savedParts ? settleParts(savedParts, false) : undefined;
      const priorParts = savedMeta?.prior ? open.parts.slice(0, savedMeta.prior.parts) : [];
      const finalParts = settledAttempt ? [...priorParts, ...dialogueParts(settledAttempt)] : dialogueParts(open.parts);
      const finalSteps = settledAttempt
        ? addStepSummary(savedMeta?.prior?.steps, stepSummary(settledAttempt))
        : open.steps;
      if (settledAttempt && open.turnId) saveTurnParts(open.topicId, open.turnId, settledAttempt);
      messages.closeReply(open.id, {
        content: textOf(finalParts), parts: finalParts, steps: finalSteps, status: 'failed', reason: interruptedReason, read: open.read,
      }, () => {
        if (!savedMeta || !open.turnId) return;
        const fallbackParts = open.parts.slice(savedMeta.prior?.parts ?? 0);
        const preview = settledAttempt
          ? { content: textOf(settledAttempt).slice(0, 120), steps: stepSummary(settledAttempt) }
          : savedMeta.preview ?? { content: textOf(fallbackParts).slice(0, 120), steps: stepSummary(fallbackParts) };
        const meta: SavedTurnMeta = {
          read: savedMeta.read,
          preview,
          ...(savedMeta.delivered ? { delivered: savedMeta.delivered } : {}),
          ...(savedMeta.prior ? { prior: savedMeta.prior } : {}),
          ...(savedMeta.followUpOf ? { followUpOf: savedMeta.followUpOf } : {}),
        };
        failInterrupted.run(interruptedReason, Date.now(), JSON.stringify(meta), open.turnId);
      });
      if (row?.status === 'running') logFailed({ ...readTurn(row, settledAttempt), error: interruptedReason });
    }
    db.prepare("UPDATE a2a_turns SET status = 'failed', error = ?, ended_at = ? WHERE status = 'running'").run(interruptedReason, Date.now());
    const recoverable = db.prepare("SELECT * FROM a2a_turns WHERE status = 'interrupted' ORDER BY started_at DESC, rowid DESC");
    for (const row of recoverable.all() as Row[]) {
      if (messages.stored(row.reply_id as string)?.turnId !== row.id) continue;
      const turn = readTurn(row);
      if (turn.followUpOf) continue;
      const pair = key(turn.topicId, turn.memberId);
      if (!interrupted.has(pair)) interrupted.set(pair, { turn });
    }
    const savedRetries = db.prepare('SELECT reply_id, topic_id, member_id, turn_id, queued_at FROM a2a_retries ORDER BY rowid');
    for (const row of savedRetries.all() as Row[]) {
      const request = {
        replyId: row.reply_id as string,
        topicId: row.topic_id as string,
        memberId: row.member_id as string,
        turnId: row.turn_id as string,
        queuedAt: row.queued_at as number,
      };
      if (messages.stored(request.replyId)?.turnId !== request.turnId) {
        deleteRetryRow.run(request.replyId);
        continue;
      }
      const pair = key(request.topicId, request.memberId);
      const queue = retryQueue.get(pair);
      if (queue) queue.push(request);
      else retryQueue.set(pair, [request]);
    }
    // Upgrade existing topics without marking the whole history unread. Keep what was already waiting for the owner.
    const ownerPositions = cursorsOf(OWNER_ID);
    const firstWaiting = positions(db.prepare(`
      SELECT topic_id, MIN(seq) AS seq FROM a2a_addressed WHERE member_id = ? AND read_at IS NULL GROUP BY topic_id
    `).all(OWNER_ID) as { topic_id: string; seq: number }[]);
    store.tx(() => {
      for (const topic of topics.list()) {
        if (ownerPositions.has(topic.id)) continue;
        const first = firstWaiting.get(topic.id);
        seedCursor.run(topic.id, OWNER_ID, first === undefined ? messages.lastSeq(topic.id) : first - 1);
      }
    });
    /** A topic can say who works in it: then only those are woken there. A person is never kept out; a topic that names nobody keeps nobody out. */
    const admittedTo = (topic?: RecipientTopic) => {
      const only = topic?.members;
      return (id: string) => !only?.length || only.includes(id) || isPerson(id);
    };
    const worksIn = (topicId: string) => admittedTo(topics.get(topicId));
    const canWake = (topicId: string) => {
      const topic = topics.get(topicId);
      return !!topic && !topic.deletedAt && topic.archivedAt === null;
    };
    const isPerson = (id: string) => members.get(id)?.kind === 'person';
    const usable = (id: string | null | undefined): id is string => !!id && members.canReceive(id);
    const reconcileGlobalDefault = (): string => {
      const id = config.get<string>('settings', 'a2a.defaultMember');
      if (!id) return '';
      const previous = members.get(id);
      if (usable(id) || (previous && !previous.adapter && members.acceptsDelivery(id))) return id;

      const order = members.list();
      const start = order.findIndex((member) => member.id === id) + 1;
      const next = [...order.slice(start), ...order.slice(0, start)].find((member) => usable(member.id));
      const nextId = next?.id ?? '';
      config.set('settings', 'a2a.defaultMember', nextId);
      const reason = previous ? `原全局默认成员「${previous.name}」已停用。` : '原全局默认成员已移除。';
      const change = next ? `已切换为「${next.name}」。` : '当前没有启用的成员，已清空全局默认。';
      const i18n = ljoin([
        previous ? ltext('host.notice.defaultMember.disabled', { name: previous.name }) : ltext('host.notice.defaultMember.removed'),
        next ? ltext('host.notice.defaultMember.changedTo', { name: next.name }) : ltext('host.notice.defaultMember.cleared'),
      ], ltext('host.sep.sentence'));
      notices.add({ from: { kind: 'system', id: 'a2a' }, text: reason + change, i18n, open: 'members', key: 'a2a:default-member' });
      return nextId;
    };
    /** A hand-over adds one to the depth of the message it answers or, without a reply, the turn that sent it. */
    const handOver = (turn: LiveTurn | undefined, to: string[], replyTo?: string) => {
      const base = replyTo ? depthOf(replyTo) : (turn?.depth ?? 0);
      const depth = base + 1;
      const limit = config.get<number>('settings', 'a2a.maxDepth');
      return { depth, tooDeep: limit > 0 && depth > limit && to.some((id) => !isPerson(id)) };
    };
    const depthError = (id?: string) => new Error('接力深度已达上限，没有发出。' +
      (id ? '未送达交办已记录（' + id + '）。请接回这项工作，或说明还需要谁作决定。' : '成员之间连续交接的次数到了上限。'));
    // The turn's actual first input establishes its authority. Quoting a different old message changes depth, never authority.
    const authorityFor = (live: RunningTurn | undefined, from: string, answered?: Message) => {
      const input = live?.[sources].values().next().value ?? (answered?.to.includes(from) ? answered.id : undefined);
      return handoffs.originOf(input);
    };
    const outgoingTurn = (from: Sender, fromTopic?: string, targetId?: string) => {
      const agent = from.kind === 'member' && !!members.get(from.id)?.adapter;
      const speaker = agent || (from.kind === 'member' && isPerson(from.id));
      const source = speaker && fromTopic && fromTopic !== targetId ? topics.get(fromTopic) : undefined;
      if (source?.archivedAt != null) throw new HttpError(409, '主题已归档');
      const room = fromTopic ?? targetId;
      const live = agent && room ? running.get(key(room, from.id)) : undefined;
      return { agent, source, live };
    };
    /** A running turn has read these too. Its unquoted hand-overs count from the deepest of all the messages it read. */
    const alsoRead = (live: RunningTurn, ids: string[]) => {
      if (!ids.length) return;
      live.read.push(...ids);
      for (const id of ids) live[sources].add(id);
      live.depth = Math.max(live.depth, ...ids.map(depthOf));
      messages.setReplyRead(live.messageId, live.read);
      db.prepare("UPDATE a2a_turns SET depth = ?, trace = json_set(trace, '$.read', json(?)) WHERE id = ?")
        .run(live.depth, JSON.stringify([...live[sources]]), live.turnId);
    };

    /** Marked owner drafts and member hand-offs still name their recipients in the message. */
    const namedIn = (content: string, by: Sender, include?: (id: string) => boolean) => {
      const person = by.kind === 'member' && isPerson(by.id);
      const handles = [...members.list(), ...members.people()]
        .filter((m) => !include || include(m.id))
        .map((m) => ({ memberId: m.id, handle: m.handle.toLowerCase() }));
      return findMentions(content, handles, { markedOnly: person });
    };

    function* recentContacts(topicId: string): Iterable<string> {
      const addressed = db.prepare(`
        SELECT member_id FROM a2a_turns WHERE topic_id = ? AND origin = 'host' AND depth = 0
        GROUP BY member_id ORDER BY MAX(started_at) DESC
      `).all(topicId) as { member_id: string }[];
      for (const row of addressed) yield row.member_id;
      yield* messages.repliers(topicId);
    }

    /** Resolve a participant's mentions, reply and fallback in that order. An incoming connector cannot answer itself. */
    const conversationTargets = (topic: Topic, from: Sender, content: string, answered: Message | undefined): { to: string[]; note?: string } => {
      const here = admittedTo(topic);
      const connector = isPerson(from.id) ? undefined : from.id;
      const available = (id: string) => id !== connector && usable(id) && here(id);
      const unavailable = (id: string) => {
        const member = members.get(id);
        if (!member) return `成员 ${id} 已移除`;
        if (!member.enabled) return `${member.name} 已停用`;
        if (!members.acceptsDelivery(id)) return `${member.name} 未声明接收消息`;
        return `${member.name} 不在这个主题的成员名单里`;
      };

      const mentioned = connector === undefined ? namedIn(content, from, (id) => id !== from.id) : [];
      let specified = mentioned;
      if (!specified.length && answered?.from.kind === 'member'
        && (members.get(answered.from.id)?.kind !== 'plugin' || members.acceptsDelivery(answered.from.id))) {
        specified = answered.from.id === from.id ? answered.to.filter((id) => id !== connector) : [answered.from.id];
      }
      if (specified.length) {
        const to = specified.filter(available);
        if (to.length === specified.length || (!mentioned.length && to.length)) return { to };
        const reasons = specified.filter((id) => !to.includes(id)).map(unavailable).join('、');
        const note = to.length ? `${reasons}，没有投递给它。` : `${reasons}，没有投递，请从 @ 菜单选择其他成员。`;
        return { to, note };
      }

      let previous: string | undefined;
      for (const id of recentContacts(topic.id)) {
        if (id === connector) continue;
        if (available(id)) return { to: [id] };
        if (!members.get(id)?.enabled) continue;
        previous ??= id;
      }
      const other = (id: string | undefined) => id === connector ? undefined : id;
      const topicDefault = topic.defaultMember && members.get(topic.defaultMember)?.enabled ? other(topic.defaultMember) : undefined;
      const configured = topicDefault || (previous ? undefined : other(reconcileGlobalDefault()));
      if (configured && available(configured)) return { to: [configured] };
      if (previous) return { to: [], note: `这个主题里之前交谈的 ${unavailable(previous)}，没有投递，请从 @ 菜单选择成员。` };
      if (configured) return { to: [], note: `默认成员 ${unavailable(configured)}，没有投递，请从 @ 菜单选择成员或更换默认成员。` };

      const avail = members.list().filter((m) => available(m.id));
      if (avail.length === 1) return { to: [avail[0]!.id] };
      const note = avail.length ? '没有设置默认成员，请从 @ 菜单选择成员，或在「成员」页设置默认成员。' : '没有可投递的成员。请先添加或启用成员。';
      return { to: [], note };
    };

    const resolveTargets = (targets: string[] | undefined) => targets?.map((ref) => members.resolve(ref)?.id ?? ref);
    const sendRecipients = (topic: RecipientTopic, { from, content, targets, requireRecipient }: NewTopicSend, visibility: Message['visibility'], handedOver: boolean,
      personRoute?: () => { to: string[]; note?: string }): { to: string[]; note?: string } => {
      const here = admittedTo(topic);
      const sender = from.kind === 'member' ? from.id : undefined;
      const available = (id: string) => usable(id) && here(id);
      const eligible = (id: string) => available(id) && (visibility === 'shadow' ? !isPerson(id) : visibleTo(visibility, id));
      const route = visibility === 'shadow'
        ? { to: targets ?? [] }
        : personRoute?.() ?? { to: targets ?? namedIn(content, from, handedOver ? undefined : (id) => id !== sender && available(id)) };
      const to = [...new Set(route.to)].filter(eligible);
      // A forward supplies the names from its new note, even when that list is empty.
      if (handedOver && !route.to.length && visibility !== 'shadow') {
        const candidates = [topic.defaultMember, config.get<string>('settings', 'a2a.defaultMember'), sender];
        const handler = candidates.find((id): id is string => !!id && !isPerson(id) && eligible(id));
        if (handler) to.push(handler);
      }
      if (!to.length && (handedOver || requireRecipient)) throw new HttpError(409, '没有可见且能接收此消息的成员。请指定可在该主题接手的成员。');
      return { ...route, to };
    };

    const compose = async (init: TurnInit): Promise<string> => {
      const pieces = await ctx.runtime.serial('turn.init', init);
      if (pieces.length) return pieces.join('\n\n');
      return [init.note, ...init.messages.map((m) => withExcerpts(m, m.content))].filter(Boolean).join('\n\n');
    };
    let deletionVersion = 0;
    /** A prompt assembled before a deletion may still be waiting for a hook or for the client to start. */
    const prepareInput = (init: Omit<TurnInit, 'addressed' | 'otherFloorActivity'>, addressed: Message[], scanThrough?: number) => {
      const ids = new Set(addressed.map((m) => m.id));
      for (const m of [...init.messages, ...(init.recent ?? [])]) {
        ids.add(m.id);
        if (m.replyTo) ids.add(m.replyTo);
        if (m.thread) ids.add(m.thread);
      }
      if (init.reply?.thread) ids.add(init.reply.thread);
      let version = -1, deletedCount = -1;
      let input: PreparedInput | undefined;
      return async (refreshed?: SessionRefresh) => {
        if (refreshed) {
          version = -1;
          deletedCount = -1;
        }
        while (version !== deletionVersion) {
          version = deletionVersion;
          const deleted = messages.deletedIds(ids);
          if (deleted.size === deletedCount && init.recent === undefined && input?.cutoff === undefined) continue;
          deletedCount = deleted.size;
          const visible = (m: Message) => !deleted.has(m.id);
          const delivered = addressed.filter(visible);
          const trigger = delivered.at(-1);
          if (!trigger && !init.note) {
            input = undefined;
            break;
          }
          let cutoff: number | undefined;
          const otherFloorActivity = trigger && scanThrough !== undefined ? (limit: number) => {
            const activity = scanOtherFloors(init.topicId, init.member.id, trigger.thread, init.reply?.thread, scanThrough, limit);
            if (activity) cutoff = scanThrough;
            return activity;
          } : undefined;
          const text = await compose({ ...init, ...(refreshed ? { refreshed } : {}), trigger, messages: init.messages.filter(visible), addressed: delivered.map((m) => m.id), ...(init.recent ? { recent: init.recent.filter(visible) } : {}), otherFloorActivity });
          const attachmentPaths = delivered.filter((m) => deliveryVisible(m, init.member.id)).flatMap((m) => m.attachments);
          input = { text, cutoff, ...(attachmentPaths.length ? { attachmentPaths } : {}) };
        }
        return input;
      };
    };

    // The addressed receipts and the read position are independent. The position also marks what the owner
    // has seen in the console, including messages addressed to nobody.
    ctx.on('message.appended', ({ message }) => {
      const { topicId, from } = message;
      const add = db.prepare('INSERT OR IGNORE INTO a2a_addressed (topic_id, message_id, member_id, seq) VALUES (?, ?, ?, ?)');
      for (const memberId of message.to) add.run(topicId, message.id, memberId, message.seq!);
      if (from.kind === 'member' && isPerson(from.id) && message.replyTo) read(from.id, [message.replyTo]);
      if (from.kind === 'member' && from.id === OWNER_ID) setCursor(topicId, OWNER_ID, message.seq!);
      else seedCursor.run(topicId, OWNER_ID, 0); // The first message in a new topic establishes its unread baseline.
      if (canWake(topicId)) topics.touch(topicId);
      channelUpdated(topicId);
    });
    // A message already in the channel that is handed to someone because it changed (a card that was answered goes
    // back to whoever sent it) waits for them unread, as if it had just been said to them. That is a person's or a
    // plugin's doing, so no hand-over from member to member led to it.
    const handAgain = db.prepare('INSERT INTO a2a_addressed (topic_id, message_id, member_id, seq) VALUES (?, ?, ?, ?) ON CONFLICT (message_id, member_id) DO UPDATE SET read_at = NULL');
    const redeliver = (message: Message, to: string[]) => {
      for (const memberId of to) handAgain.run(message.topicId, message.id, memberId, message.seq ?? 0);
    };
    ctx.on('message.changed', ({ message, tell }) => {
      if (!tell.length) return;
      redeliver(message, tell);
      db.prepare('DELETE FROM a2a_sent WHERE message_id = ?').run(message.id);
      void wake(message.topicId);
    });
    ctx.on('message.deleted', ({ topicId, id }) => {
      deletionVersion++;
      db.prepare('DELETE FROM a2a_addressed WHERE message_id = ?').run(id);
      db.prepare('DELETE FROM a2a_sent WHERE message_id = ?').run(id);
      db.prepare('DELETE FROM a2a_delivery_grants WHERE message_id = ?').run(id);
      removeQueuedRetries((request) => request.replyId === id);
      for (const live of [...running.values()]) {
        if (live.topicId !== topicId || live.dispatchedAt !== undefined) continue;
        const isGone = (mid: string) => {
          const msg = messages.stored(mid, { includeDeleted: true });
          return !msg || msg.deletedAt !== undefined;
        };
        if (live.read.includes(id) && live.read.every((mid) => mid === id || isGone(mid))) {
          finalize(live, 'canceled', '唤醒这轮的消息已删除');
        }
      }
      channelUpdated(topicId);
    });
    ctx.on('topic.purged', ({ topicIds }) => {
      db.prepare('DELETE FROM a2a_delivery_grants WHERE topic_id IN (SELECT value FROM json_each(?))').run(JSON.stringify(topicIds));
    });
    const pending: A2A['pending'] = ({ topicId, memberId }) => {
      const columns = ['read_at IS NULL', topicId !== undefined && 'topic_id = ?', memberId !== undefined && 'member_id = ?'].filter(Boolean);
      const args = [topicId, memberId].filter((id): id is string => id !== undefined);
      return db.prepare(`SELECT message_id AS messageId, member_id AS memberId FROM a2a_addressed
        WHERE ${columns.join(' AND ')} ORDER BY seq`).all(...args) as Pick<Unread, 'messageId' | 'memberId'>[];
    };
    const waiting = (topicId: string, memberId: string) => pending({ topicId, memberId })
      .map(({ messageId }) => messages.stored(messageId)).filter((m): m is Message => !!m);
    const wakeGates = new Set<WakeGate>();
    const dispatchable = (topicId: string, memberId: string, batch = waiting(topicId, memberId)) => {
      if (!wakeGates.size || !batch.length) return batch;
      const heldIds = new Set<string>();
      for (const gate of wakeGates) {
        for (const id of gate(topicId, memberId, batch)) heldIds.add(id);
      }
      return batch.filter((message) => !heldIds.has(message.id));
    };
    /** Marks them read; gives back the ones that were unread until now. */
    const read = (memberId: string, ids: readonly string[]) => {
      const mark = db.prepare('UPDATE a2a_addressed SET read_at = ? WHERE member_id = ? AND message_id = ? AND read_at IS NULL');
      return ids.filter((id) => mark.run(Date.now(), memberId, id).changes > 0);
    };
    const isUnreadAddressed = db.prepare('SELECT 1 FROM a2a_addressed WHERE topic_id = ? AND member_id = ? AND message_id = ? AND read_at IS NULL');
    const isReadAddressed = db.prepare('SELECT 1 FROM a2a_addressed WHERE topic_id = ? AND member_id = ? AND message_id = ? AND read_at IS NOT NULL');
    const grantFields = 'credential, topic_id AS topicId, message_id AS messageId, member_id AS memberId, reply_id AS replyId';
    const findGrant = db.prepare(`SELECT ${grantFields} FROM a2a_delivery_grants WHERE message_id = ? AND member_id = ?`);
    const redeemGrant = db.prepare(`SELECT ${grantFields} FROM a2a_delivery_grants WHERE credential = ? AND member_id = ?`);
    const saveGrant = db.prepare('INSERT INTO a2a_delivery_grants (credential, topic_id, message_id, member_id, reply_id) VALUES (?, ?, ?, ?, ?)');
    const credentialFor = ({ topicId, id }: Message, memberId: string) => {
      const previous = findGrant.get(id, memberId) as DeliveryGrant | undefined;
      if (previous) return previous.credential;
      const credential = randomBytes(32).toString('base64url');
      saveGrant.run(credential, topicId, id, memberId, newId('msg'));
      return credential;
    };
    const deliveryVisible = (message: Message, memberId: string) =>
      message.visibility === 'shadow' ? message.to.includes(memberId) : visibleTo(message.visibility, memberId);
    const markDelivered = (message: Message, memberId: string) => {
      if (!read(memberId, [message.id]).length) return;
      setCursor(message.topicId, memberId, message.seq!);
      channelUpdated(message.topicId);
    };
    const sourceFloorRef = (topicId: string, threadId: string, existing?: readonly Part[], strict = false): Extract<Part, { type: 'reference' }> | undefined => {
      const head = messages.stored(threadId, { includeDeleted: true });
      if (head?.topicId !== topicId || head.thread !== null) {
        if (strict) throw new HttpError(400, `这个主题里没有这栋楼：${threadId}`);
        return undefined;
      }
      const refAddress = address.message(topicId, threadId);
      if (existing?.some((part) => part.type === 'reference' && part.dir === 'in' && part.address === refAddress)) return undefined;
      return {
        type: 'reference', dir: 'in', address: refAddress,
        title: floorExcerpt(head.deletedAt === undefined ? head : undefined),
      };
    };
    /** People, agents, persona plugins and bidirectional connectors (e.g. IM bridges) participate in dialogue. */
    const isConversationalSender = (from: Sender): boolean => {
      if (from.kind !== 'member') return false;
      const sender = members.get(from.id);
      if (!sender) return false;
      return sender.kind === 'person' || sender.kind === 'agent'
        || (sender.kind === 'plugin' && (!!sender.persona || members.acceptsDelivery(from.id)));
    };
    /** Notices from the system or a non-conversational plugin are operational noise for anyone but their recipients. */
    const isOperationalNotice = (m: Message): boolean => {
      if (m.from.kind === 'system') return true;
      if (m.from.kind !== 'member') return false;
      const sender = members.get(m.from.id);
      return sender ? !isConversationalSender(m.from) : m.threadable === false;
    };
    const unreadInTopic = db.prepare(`
      SELECT DISTINCT message_id AS id FROM a2a_addressed
      WHERE topic_id = ? AND read_at IS NULL AND message_id IN (SELECT value FROM json_each(?))
    `);
    const unreadForMemberInTopic = db.prepare(`
      SELECT DISTINCT message_id AS id FROM a2a_addressed
      WHERE topic_id = ? AND member_id = ? AND read_at IS NULL AND message_id IN (SELECT value FROM json_each(?))
    `);
    /**
     * Single generic rule shared by message output (`silentHandled`) and `openingContext`:
     * main-line, non-conversational, non-card notices with explicit recipients where the relevant recipient(s)
     * have read them (neither unread nor in a running turn) and no visible positioned reply claims them.
     * Normal dialogue and in-floor messages never hit SQLite.
     */
    const silentlyHandledIds = (
      items: readonly Message[],
      scope: string | { memberId: string; visibility: Message['visibility'] },
    ): Set<string> => {
      const byTopic = new Map<string, string[]>();
      const recipientId = typeof scope === 'object' ? scope.memberId : undefined;
      for (const m of items) {
        if (m.seq === null || m.deletedAt !== undefined || m.thread !== null || !m.to.length) continue;
        if (recipientId !== undefined && !m.to.includes(recipientId)) continue;
        if (!isOperationalNotice(m) || m.parts.some((part) => part.type === 'card')) continue;
        let ids = byTopic.get(m.topicId);
        if (!ids) {
          ids = [];
          byTopic.set(m.topicId, ids);
        }
        ids.push(m.id);
      }
      if (!byTopic.size) return new Set();
      const result = new Set<string>();
      for (const [topicId, ids] of byTopic) {
        const active = new Set<string>();
        if (recipientId !== undefined) {
          const live = running.get(key(topicId, recipientId));
          if (live) for (const id of live.read) active.add(id);
        } else {
          for (const live of running.values()) {
            if (live.topicId !== topicId) continue;
            for (const id of live.read) active.add(id);
          }
        }
        const remaining = ids.filter((id) => !active.has(id));
        if (!remaining.length) continue;
        const json = JSON.stringify(remaining);
        const unreadRows = (recipientId !== undefined
          ? unreadForMemberInTopic.all(topicId, recipientId, json)
          : unreadInTopic.all(topicId, json)) as { id: string }[];
        const unread = new Set(unreadRows.map((row) => row.id));
        const readOnly = remaining.filter((id) => !unread.has(id));
        if (!readOnly.length) continue;
        const claimed = messages.claimedIds(topicId, readOnly, scope);
        for (const id of readOnly) {
          if (!claimed.has(id)) result.add(id);
        }
      }
      return result;
    };
    const withSilentHandled: A2A['withSilentHandled'] = (items, viewerId) => {
      const silent = silentlyHandledIds(items, viewerId);
      if (!silent.size) return items;
      return items.map((message) => silent.has(message.id) ? { ...message, silentHandled: true as const } : message);
    };
    /** An empty message whose only payload is outgoing cross-topic references. */
    const isPureOutgoingReceipt = (m: Message) => !m.content.trim() && !m.attachments.length
      && m.parts.some((part) => part.type === 'reference' && part.dir === 'out')
      && !m.parts.some((part) => part.type === 'card' || part.type === 'excerpt'
        || (part.type === 'reference' && part.dir !== 'out') || (part.type === 'text' && part.text.trim()));
    const isFilteredBystander = (m: Message, memberId: string, { includeConversationInputs = false } = {}) =>
      !m.to.includes(memberId) && (isPureOutgoingReceipt(m) || (m.to.length > 0 && isOperationalNotice(m)
        && !(includeConversationInputs && m.from.kind === 'member' && members.get(m.from.id)?.needsHandling)));

    const scanOtherFloors = (topicId: string, memberId: string, inputThread: string | null, replyThread: string | undefined,
      cutoff: number, limit: number): OtherFloorActivity | undefined => {
      const previous = (latestActivityCutoff.get(topicId, memberId) as { cutoff: number } | undefined)?.cutoff;
      if (previous !== undefined && previous >= cutoff) return;
      // Without a confirmed scan, use one ordinary history page without claiming it is an exact delta.
      const recent = previous === undefined;
      const candidates = messages.after(topicId, previous ?? 0, memberId, cutoff, recent ? { latest: 50 } : undefined);
      const groups = new Map<string | null, FloorActivity | null>();
      for (const m of candidates) {
        if (m.thread === inputThread || m.thread === replyThread || m.id === inputThread || m.id === replyThread
          || m.to.includes(memberId) || isFilteredBystander(m, memberId, { includeConversationInputs: true })) continue;
        const seq = m.seq!;
        let group = groups.get(m.thread);
        if (group === undefined) {
          const head = m.thread ? messages.stored(m.thread) : undefined;
          group = m.thread && (head?.seq == null || !visibleTo(head.visibility)) ? null
            : { thread: m.thread, headSeq: head?.seq ?? undefined, authors: [], count: 0, from: seq, to: seq };
          groups.set(m.thread, group);
        }
        if (!group) continue;
        group.count++;
        group.to = seq;
        if (!group.authors.some(({ id, kind }) => id === m.from.id && kind === m.from.kind)) group.authors.push(m.from);
      }
      const ranked = [...groups.values()].filter((group) => group !== null).sort((a, b) => b.to - a.to);
      const remaining = ranked.slice(limit);
      const omitted = remaining.length ? { count: remaining.length, from: remaining.reduce((first, group) => Math.min(first, group.from), cutoff) } : undefined;
      return { recent, floors: ranked.slice(0, limit), omitted };
    };
    const backgroundChars = (m: Message) => [...withExcerpts(m, m.content)].length;
    const highestFloorSeq = (floor: string, given: readonly Message[]) => given.reduce((highest, m) =>
      m.seq !== null && (m.id === floor || m.thread === floor) ? Math.max(highest, m.seq) : highest, 0);

    /**
     * How far `shown` carries a member's progress in one floor: walk the floor messages the member can see after
     * `progress` through the highest shown one. What was neither shown nor left out with an omission notice (`omitted`)
     * stops the walk — unless it is filtered bystander noise, or an addressed message with its own read receipt.
     */
    const coveredThrough = (topicId: string, memberId: string, floor: string, progress: number, shown: readonly Message[],
      omitted: readonly Message[] = []): number => {
      const top = highestFloorSeq(floor, shown);
      if (top <= progress) return progress;
      const ids = new Set(shown.map((m) => m.id));
      for (const m of omitted) ids.add(m.id);
      for (const m of messages.after(topicId, progress, memberId, top, { floor, visibility: [memberId] })) {
        if (ids.has(m.id) || isFilteredBystander(m, memberId)) continue;
        // A receipt covers this message once the preceding gap has been accounted for.
        if (m.to.includes(memberId) && isReadAddressed.get(topicId, memberId, m.id)) continue;
        return m.seq! - 1;
      }
      return top;
    };

    const completedFloorDelivery = db.prepare(`SELECT MAX(CAST(json_extract(trace, '$.delivered.seq') AS INTEGER)) AS seq
      FROM a2a_turns WHERE topic_id = ? AND member_id = ? AND status = 'completed' AND dispatched_at IS NOT NULL
        AND json_extract(trace, '$.delivered.floor') = ?`);
    /**
     * How far this member has got in one floor, from verifiable delivery evidence only: what a dispatched turn input
     * or append handed it (`delivered` in the turn trace), or a continuous in-turn `topic_read` page of the floor
     * that reached back past the standing progress. Reading one addressed message or writing in the floor proves
     * neither. Without evidence this returns 0 and the first-visit path fills recent background instead.
     */
    const floorProgress = (topicId: string, memberId: string, floor: string): number => {
      const live = running.get(key(topicId, memberId));
      const liveDelivered = live?.dispatchedAt !== undefined && live[deliveredFloor]?.floor === floor ? live[deliveredFloor].seq : 0;
      const completed = completedFloorDelivery.get(topicId, memberId, floor) as { seq: number | null };
      return Math.max(liveDelivered, completed.seq ?? 0);
    };

    const selectDirectTargets = (topicId: string, memberId: string, visibility: Message['visibility'], batch: readonly Message[], floor: string | null,
      progressSeq: number, mode: { firstVisitFloor?: boolean; opening?: boolean; replay?: boolean }) => {
      const batchIds = new Set(batch.map((m) => m.id));
      const directTargets: Message[] = [];
      const directIds = new Set<string>();
      for (const m of batch) {
        if (!m.replyTo || batchIds.has(m.replyTo) || directIds.has(m.replyTo)) continue;
        const target = messages.stored(m.replyTo);
        if (!target || target.topicId !== topicId || target.seq === null || !visibleInTurn(target.visibility, memberId, visibility)) continue;
        if (mode.firstVisitFloor || mode.opening || mode.replay || (target.id !== floor && target.thread !== floor) || target.seq > progressSeq) {
          directTargets.push(target);
          directIds.add(target.id);
        }
      }
      return { batchIds, directTargets, directIds };
    };

    const selectFloorHead = (topicId: string, memberId: string, visibility: Message['visibility'], floor: string | null,
      batchIds: ReadonlySet<string>, directIds: ReadonlySet<string>, mode: { firstVisitFloor?: boolean; opening?: boolean }) => {
      if (floor === null || !(mode.firstVisitFloor || mode.opening)) return undefined;
      const head = messages.stored(floor);
      return head && head.topicId === topicId && head.seq !== null && visibleInTurn(head.visibility, memberId, visibility)
        && !batchIds.has(head.id) && !directIds.has(head.id) ? head : undefined;
    };

    /**
     * What is handed to a member now: its addressed batch, the originals it directly answers, and the last few
     * bystander messages of the same floor through the cutoff, within `a2a.recent` slots and the character budget.
     * The floor head reserves background room before any general background; on an opening it is placed above the line.
     */
    const windowFor = (topicId: string, memberId: string, batch: Message[], cutoff: number, progressSeq: number, opening: boolean, before?: number)
      : Pick<TurnInit, 'messages' | 'skipped'> & { omitted: Message[]; usedSlots: number; usedChars: number; openingHead?: Message } => {
      const floor = batch[0]!.thread;
      const visibility = batch[0]!.visibility;
      const firstVisitFloor = floor !== null && progressSeq === 0;
      const { batchIds, directTargets, directIds } = selectDirectTargets(topicId, memberId, visibility, batch, floor, progressSeq, { firstVisitFloor, opening });
      const floorHead = selectFloorHead(topicId, memberId, visibility, floor, batchIds, directIds, { firstVisitFloor, opening });
      const pool = messages.after(topicId, progressSeq, memberId, cutoff, { floor, visibility })
        .filter((m) => !batchIds.has(m.id) && !directIds.has(m.id) && m.id !== floorHead?.id && !m.to.includes(memberId)
          && visibleInTurn(m.visibility, memberId, visibility) && !isFilteredBystander(m, memberId));
      const limit = config.get<number>('settings', 'a2a.recent');
      const kept: Message[] = [];
      const omitted: Message[] = [];
      let usedSlots = 0;
      let usedChars = 0;
      let openingHead: Message | undefined;
      const headAboveLine = floorHead !== undefined && opening && before !== undefined && floorHead.seq! < before;
      if (floorHead) {
        if (usedSlots < limit && backgroundChars(floorHead) <= BACKGROUND_BUDGET) {
          usedSlots++;
          usedChars += backgroundChars(floorHead);
          if (headAboveLine) openingHead = floorHead;
          else kept.push(floorHead);
        } else if (!headAboveLine) omitted.push(floorHead);
      }
      const newestFirst = [...pool].reverse();
      for (let i = 0; i < newestFirst.length; i++) {
        const m = newestFirst[i]!;
        if (usedSlots < limit && usedChars + backgroundChars(m) <= BACKGROUND_BUDGET) {
          kept.push(m);
          usedSlots++;
          usedChars += backgroundChars(m);
        } else {
          omitted.push(...newestFirst.slice(i));
          break;
        }
      }
      omitted.sort((a, b) => a.seq! - b.seq!);
      return {
        messages: [...batch, ...directTargets, ...kept].sort((x, y) => x.seq! - y.seq!),
        omitted,
        ...(omitted.length ? { skipped: { count: omitted.length, from: omitted[0]!.seq!, to: omitted.at(-1)!.seq! } } : {}),
        usedSlots,
        usedChars,
        ...(openingHead ? { openingHead } : {}),
      };
    };

    const pushTurn = (live: RunningTurn, event: string, payload: unknown) => {
      if (visibleTo(live[replyVisibility], OWNER_ID)) push.send(event, payload);
    };
    /** The reply and its read list are recorded together, before anything is handed to the instance. */
    const openTurn = (topicId: string, memberId: string, origin: 'host' | 'self', depth: number,
      opts: OpenTurnOptions = {}): RunningTurn => {
      const turnId = opts.turnId ?? newId('turn');
      const { replyTo, thread, previous } = opts;
      const startedAt = Date.now();
      const model = members.get(memberId)?.options.model;
      const live = store.tx((): RunningTurn => {
        const read = previous ? [...previous.reply.read] : opts.read?.() ?? [];
        const reply = previous ? messages.reopenReply(previous.reply.id, turnId)
          : messages.openReply({ topicId, memberId, turnId, replyTo, thread, read, visibility: opts.visibility });
        const attempt: RunningTurn = {
          turnId, topicId, memberId, messageId: reply.id, origin, depth, parts: [], startedAt, replyTo, thread, read,
          ...(opts.followUpOf ? { followUpOf: opts.followUpOf } : {}),
          ...(previous ? { [priorReply]: reply, seq: reply.seq! } : {}),
          [configuredModel]: typeof model === 'string' ? model.trim() : undefined,
          [replyVisibility]: reply.visibility,
          [sources]: new Set(previous ? previous.turn.trace!.read : read),
          [deferred]: new Set(),
          [processMessages]: new Set(),
          [independent]: { posted: [], claimed: new Set(), outsideRead: new Set() },
        };
        db.prepare('INSERT INTO a2a_turns (id, topic_id, member_id, status, origin, reply_id, depth, started_at, trace) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
          .run(turnId, topicId, memberId, 'running', origin, reply.id, depth, startedAt, JSON.stringify(savedMetaOf(attempt)));
        if (previous) deleteRetryRow.run(previous.reply.id);
        if (opts.client !== undefined) saveTurnClient.run(turnId, opts.client);
        return attempt;
      });
      if (previous) consumeQueuedRetry(topicId, memberId, previous.reply.id);
      running.set(key(topicId, memberId), live);
      const event = { turn: withDeletedRefs(messages, [liveView(live)])[0]! };
      pushTurn(live, 'turn.started', event);
      ctx.runtime.emit('turn.started', event);
      return live;
    };

    const finalize = (live: RunningTurn, outcome: 'completed' | 'failed' | 'canceled', error?: string, failure?: TurnFailure, retryAt?: number) => {
      const k = key(live.topicId, live.memberId);
      if (stopped || running.get(k) !== live || settling.has(k)) return;
      settling.set(k, { turnId: live.turnId });
      try {
        settleTurn(live, outcome, error, failure, retryAt);
      } finally {
        settling.delete(k);
      }
      void wake(live.topicId);
    };

    /** The text parts a client wrote in the same message as a tool call: its process, not its answer. */
    const processText = (live: RunningTurn): Set<Part> => {
      const found = new Set<Part>();
      if (!live[processMessages].size) return found;
      for (const part of live.parts) {
        const message = textMessageOf.get(part);
        if (part.type === 'text' && message !== undefined && live[processMessages].has(message)) found.add(part);
      }
      return found;
    };

    const settleTurn = (live: RunningTurn, outcome: 'completed' | 'failed' | 'canceled', error?: string, failure?: TurnFailure, retryAt?: number) => {
      const { topicId, memberId, turnId } = live;
      const k = key(topicId, memberId);
      ctx.runtime.emit('turn.closing', { turn: live });
      running.delete(k);
      const last = live[textMessage];
      const completed = outcome === 'completed';
      const fullyClaimed = live[independent].claimed.size > 0 && live.read.length === 0;
      const allClaimed = completed && fullyClaimed && live[deferred].size === 0;
      const controlled = completed && last ? silentTail(live.parts, last.start, last.id === undefined ? '\n\n' : '',
        allClaimed) : undefined;
      const settled = controlled ?? live.parts;
      const parts = settleParts(settled, completed);
      // A client that claimed every addressed message speaks with the text of its answer, not with what it wrote in
      // the messages that ran tools. Keep that in the trace; the reply carries only the text of answer messages.
      const narration = allClaimed ? processText(live) : new Set<Part>();
      const spoken = narration.size ? parts.filter((part) => !(part.type === 'text' && narration.has(part))) : parts;
      const text = textOf(spoken);
      const previous = live[priorReply];
      const visibility = live[replyVisibility];
      const postedId = live[independent].posted.at(-1);
      const quiet = outcome === 'completed' && !text;
      // A positioned reply and a reply with a durable card both keep their address.
      const durable = quiet && (previous || live[revisedReply]);
      const target = quiet && !durable && postedId ? messages.stored(postedId) : undefined;
      const empty = quiet && !durable && !postedId && !controlled && !spoken.some((part) => part.type !== 'thinking');
      if (empty) {
        outcome = 'failed';
        error = '客户端这一轮没有产出任何内容';
      }
      const discard = !!target || (quiet && (!!controlled || narration.size > 0) && !durable);
      const expected = live[configuredModel];
      const modelMismatch = expected && live.model && live.model !== expected ? expected : undefined;
      const closeTurn = (replyId: string, trace: TurnTrace) =>
        db.prepare('UPDATE a2a_turns SET reply_id = ?, status = ?, usage = ?, error = ?, ended_at = ?, session_id = COALESCE(session_id, ?), trace = ? WHERE id = ?')
          .run(replyId, outcome, live.usage ? JSON.stringify({ ...live.usage, _inputFormat: 'inclusive' }) : null, error ?? null, Date.now(),
            instances.session(live.topicId, live.memberId) ?? null,
            JSON.stringify(savedMetaOf(live, trace.parts, {
              read: trace.read,
              modelMismatch,
              ...(outcome === 'completed' && live.dispatchedAt !== undefined ? { cutoff: live[activityCutoff] } : {}),
              ...(outcome === 'failed' && failure ? { failure } : {}),
              ...(outcome === 'failed' && validRetryAt(retryAt) ? { retryAt: validRetryAt(retryAt) } : {}),
            })), live.turnId);
      let message: Message | undefined;
      let tooDeep = false;
      let finalTurnParts: Part[] = parts;
      if (discard) {
        if (target) {
          const postedParts = target.content && !target.parts.some((part) => part.type === 'text')
            ? [{ type: 'text' as const, text: target.content }, ...target.parts] : target.parts;
          finalTurnParts = [...postedParts, ...parts];
        }
        saveTurnParts(live.topicId, live.turnId, finalTurnParts);
        message = store.tx(() => {
          messages.discardReply(live.messageId);
          if (!target) {
            closeTurn(live.messageId, traceOf(live, finalTurnParts));
            return;
          }
          closeTurn(target.id, traceOf(live, finalTurnParts));
          return messages.attachTurn(target.id, {
            turnId: live.turnId,
            parts: [...target.parts, ...dialogueParts(spoken)],
            steps: addStepSummary(target.steps, stepSummary(spoken)),
            read: [...new Set([...target.read, ...live.read])],
          });
        });
      } else {
        // A completed reply can call the agents it names. A failure goes back to agents still awaiting a reply,
        // except the writers of failed replies: two members that fail do not go on telling each other.
        const here = worksIn(live.topicId);
        const asked = () => [...new Set(live.read.map((id) => messages.stored(id)).filter((m) => m?.from.kind === 'member' && m.status !== 'failed').map((m) => m!.from.id))]
          .filter((id) => id !== live.memberId && !isPerson(id) && usable(id) && here(id));
        const canRelay = outcome === 'completed' && text && !fullyClaimed && !live.followUpOf;
        let to = outcome === 'failed' ? asked() : canRelay ? namedIn(text, { kind: 'member', id: live.memberId },
          (id) => id !== live.memberId && usable(id) && here(id)) : [];
        to = to.filter((id) => visibleTo(visibility, id));
        const handover = handOver(live, to, live.replyTo);
        tooDeep = handover.tooDeep;
        const intended = to;
        if (tooDeep) to = to.filter(isPerson);
        const content = [previous?.content, text].filter(Boolean).join('\n\n');
        saveTurnParts(live.topicId, live.turnId, finalTurnParts);
        message = messages.closeReply(live.messageId, {
          content, parts: replyParts(live, dialogueParts(spoken)), steps: addStepSummary(previous?.steps, stepSummary(spoken)), status: outcome,
          to: previous ? [...new Set([...previous.to, ...to])] : to, read: live.read, reason: error,
        }, (message) => {
          setDepth(message.id, handover.depth);
          const authority = authorityFor(live, live.memberId);
          handoffs.inherit(message.id, authority);
          const blocked = intended.filter((id) => !message.to.includes(id));
          if (tooDeep && canRelay && blocked.length) handoffs.record({
            kind: 'reply', authority, from: live.memberId, sourceTopicId: live.topicId, sourceMessageId: message.id,
            sourceThread: live.thread, topicId: live.topicId, thread: live.thread, turnId: live.turnId,
            blocked, delivered: message.to, content, visibility, depth: handover.depth,
          });
          closeTurn(message.id, traceOf(live, finalTurnParts));
          if (previous) redeliver(message, to);
        });
      }
      const turn = readTurn(turnById.get(live.turnId) as Row, finalTurnParts);
      if (outcome === 'failed') logFailed(turn);
      const silentHandled = discard && !target && live.read.length
        ? [...silentlyHandledIds(live.read.map((id) => messages.stored(id)).filter((m): m is Message => !!m && visibleTo(m.visibility, OWNER_ID)), OWNER_ID)]
        : [];
      const event = {
        turn,
        ...(message ? { message: withReplyModels(messagesOut(messages, [message]))[0]! } : {}),
        ...(discard ? { discardedReplyId: live.messageId } : {}),
        ...(silentHandled.length ? { silentHandled } : {}),
      };
      pushTurn(live, 'turn.ended', event);
      const settlement = settling.get(k)!;
      let nextInput: string | undefined;
      const available = () => !stopped && !held && canWake(topicId) && usable(memberId) && worksIn(topicId)(memberId);
      if (outcome === 'canceled' && !live.followUpOf) {
        settlement.registerFollowUp = (text) => {
          if (nextInput !== undefined || !available()) return false;
          nextInput = text;
          return true;
        };
      }
      ctx.runtime.emit('turn.ended', event);
      delete settlement.registerFollowUp;
      if (target || previous) channelUpdated(live.topicId);
      if (tooDeep) {
        const ref = live.thread ? sourceFloorRef(live.topicId, live.thread) : undefined;
        messages.publish({
          topicId: live.topicId, from: { kind: 'system', id: 'a2a' }, content: '接力深度已达上限，没有继续往下交。',
          visibility, threadable: false, ...(ref ? { parts: [ref] } : {}),
        });
      }
      for (const wakeUp of idleWaiters.get(k) ?? []) wakeUp();
      idleWaiters.delete(k);
      if (nextInput !== undefined && available()) {
        const input = nextInput;
        settling.delete(k);
        const next = openTurn(topicId, memberId, 'host', live.depth, {
          replyTo: turn.replyId, thread: live.thread, visibility, followUpOf: turnId,
        });
        sendTurn(next, async () => ({ text: input }));
      }
    };

    // A turn can be preparing before there is an instance to report its end.
    const cancel = (scope: Pick<StopScope, 'topicId' | 'memberId'>, reason: string, startingOnly = false) => {
      for (const live of [...running.values()]) {
        if (scope.topicId && live.topicId !== scope.topicId) continue;
        if (scope.memberId && live.memberId !== scope.memberId) continue;
        finalize(live, 'canceled', reason);
      }
      return instances.stop(scope, { force: true, reason, startingOnly });
    };

    const everyone = () => [...members.list(), ...members.people()].filter((m) => m.enabled);

    const markDispatched = (live: RunningTurn) => {
      if (live.origin !== 'host' || live.dispatchedAt !== undefined) return;
      live.dispatchedAt = Date.now();
      const prepared = preparedFloorDelivery.get(live);
      if (live.thread && prepared?.floor === live.thread && prepared.seq > 0) {
        live[deliveredFloor] = {
          floor: live.thread,
          seq: Math.max(live[deliveredFloor]?.seq ?? 0, prepared.seq),
        };
      }
      db.prepare('UPDATE a2a_turns SET dispatched_at = ?, session_id = ?, trace = ? WHERE id = ?')
        .run(live.dispatchedAt, instances.session(live.topicId, live.memberId) ?? null,
          JSON.stringify(savedMetaOf(live)), live.turnId);
      ctx.runtime.emit('turn.dispatched', { topicId: live.topicId, memberId: live.memberId, turnId: live.turnId, dispatchedAt: live.dispatchedAt });
    };
    const adapterInput = ({ topicId, turnId }: RunningTurn, { text, attachmentPaths }: PreparedInput): TurnInput => {
      const attachments = attachmentPaths ? turnAttachments(topics.get(topicId)!.dir, attachmentPaths) : [];
      return { turnId, text, ...(attachments.length ? { attachments } : {}) };
    };
    const sendTurn = (live: RunningTurn, prepare: (refreshed?: SessionRefresh) => Promise<PreparedInput | undefined>) => {
      const { topicId, memberId, turnId } = live;
      const current = () => !stopped && running.get(key(topicId, memberId)) === live;
      const ready = async (refreshed?: SessionRefresh) => {
        const input = await prepare(refreshed);
        if (!current()) return;
        if (!input) finalize(live, 'canceled', '唤醒这轮的消息已删除');
        return input;
      };
      void (async () => {
        const input = await ready();
        if (!input) return;
        await instances.send(topicId, memberId, { turnId, text: input.text }, current, async (refreshed) => {
          const input = await ready(refreshed);
          if (!input) return;
          live[activityCutoff] = input.cutoff;
          db.prepare('UPDATE a2a_turns SET input_text = ? WHERE id = ?').run(input.text, turnId);
          return adapterInput(live, input);
        }, adapter => { saveTurnClient.run(turnId, adapter); });
        if (current()) markDispatched(live);
      })().catch((error) => {
        if (current()) finalize(live, 'failed', errorText(error), error instanceof TurnFailureError ? error.failure : undefined, error instanceof TurnFailureError ? error.retryAt : undefined);
      });
    };

    /** A session opening here also gets the recent history of the same floor from before what the member was last given. */
    const openingContext = (topicId: string, memberId: string, before: number, floor: string | null, visibility: Message['visibility'],
      excludeIds: ReadonlySet<string>, usedSlots: number, usedChars: number, reservedHead?: Message): Pick<TurnInit, 'recent' | 'earlier'> & { omitted?: Message[] } => {
      const visible = messages.floorBefore(topicId, before, memberId, floor, visibility)
        .filter((m) => visibleInTurn(m.visibility, memberId, visibility) && !excludeIds.has(m.id) && !isFilteredBystander(m, memberId));
      const silent = floor === null ? silentlyHandledIds(visible, { memberId, visibility }) : undefined;
      const candidates = silent?.size ? visible.filter((m) => !silent.has(m.id)) : visible;
      const slotRoom = Math.max(0, config.get<number>('settings', 'a2a.recent') - usedSlots);
      const charRoom = Math.max(0, BACKGROUND_BUDGET - usedChars);
      const recent: Message[] = [];
      const chosen = new Set<string>();
      if (reservedHead && candidates.some((m) => m.id === reservedHead.id)) {
        recent.push(reservedHead);
        chosen.add(reservedHead.id);
      }
      let slots = 0;
      let chars = 0;
      const pick = (m: Message) => {
        if (slots >= slotRoom || chars + backgroundChars(m) > charRoom) return false;
        recent.push(m);
        slots++;
        chars += backgroundChars(m);
        chosen.add(m.id);
        return true;
      };
      for (const m of [...candidates].reverse()) {
        if (chosen.has(m.id)) continue;
        if (!pick(m)) break;
      }
      recent.sort((a, b) => a.seq! - b.seq!);
      const earlier = candidates.length - recent.length;
      if (!recent.length && earlier === 0) return {};
      return { recent, earlier, ...(earlier ? { omitted: candidates.filter((m) => !chosen.has(m.id)) } : {}) };
    };

    const retryTarget = (topicId: string, replyId: string, turnId: string) => {
      const topic = topics.get(topicId);
      if (!topic || topic.deletedAt) return new HttpError(404, '没有这个主题', undefined, ltext('host.err.topicNotFound'));
      if (topic.archivedAt !== null) return new HttpError(409, '主题已归档', undefined, ltext('host.err.topicArchived'));
      const reply = messages.stored(replyId);
      if (!reply || reply.topicId !== topicId || reply.from.kind !== 'member' || isPerson(reply.from.id) || !reply.turnId) {
        return new HttpError(404, '这个主题里没有这条成员回合的回复', undefined, ltext('host.err.turnReplyMissing'));
      }
      if (reply.turnId !== turnId) return new HttpError(409, '这条回复已换到新的回合', undefined, ltext('host.err.turnRetryChanged'));
      const row = db.prepare('SELECT * FROM a2a_turns WHERE id = ? AND reply_id = ?').get(reply.turnId, reply.id) as Row | undefined;
      if (!row) return new HttpError(404, '没有找到这条回复对应的回合', undefined, ltext('host.err.turnNotFound'));
      const turn = readTurn(row);
      if (reply.terminal?.status !== turn.status) {
        return new HttpError(400, '只有失败或已取消的回合可以重试', undefined, ltext('host.err.turnRetryState'));
      }
      const member = members.get(turn.memberId);
      if (!member?.enabled) return new HttpError(409, '这个成员不存在或已停用', undefined, ltext('host.err.memberUnavailable'));
      if (!worksIn(topicId)(member.id)) return new HttpError(409, '这个成员不在这个主题的成员名单里', undefined, ltext('host.err.memberNotInTopic'));
      if (stopped) return new HttpError(409, '宿主正在等待重启，暂时不能开始新回合', undefined, ltext('host.err.restartHolding'));
      return { turn, reply, member };
    };

    const nextRetry = (pair: string) => {
      const queue = retryQueue.get(pair);
      while (queue?.length) {
        const request = queue[0]!;
        const target = retryTarget(request.topicId, request.replyId, request.turnId);
        if (!(target instanceof HttpError)) return target;
        queue.shift();
        deleteRetryRow.run(request.replyId);
        if (!queue.length) retryQueue.delete(pair);
      }
    };
    const consumeQueuedRetry = (topicId: string, memberId: string, replyId: string) => {
      const pair = key(topicId, memberId);
      const queue = retryQueue.get(pair);
      if (!queue) return;
      const remaining = queue.filter((request) => request.replyId !== replyId);
      if (remaining.length === queue.length) return;
      if (remaining.length) retryQueue.set(pair, remaining);
      else retryQueue.delete(pair);
    };

    /** First delivery, manual retry and restart recovery open one attempt and dispatch through the same path. */
    const deliver = (topicId: string, member: Member, input: Message[] | PriorAttempt) => {
      const sessionId = instances.session(topicId, member.id);
      const opening = instances.opening(topicId, member.id);
      let depth: number;
      let options: OpenTurnOptions;
      let scanThrough: number | undefined;
      let window: (sceneNeeded: boolean) => Pick<TurnInit, 'messages' | 'skipped'> & {
        batch: Message[]; before: number; floor: string | null; usedSlots: number; usedChars: number; openingHead?: Message; omitted?: Message[];
      };
      if (Array.isArray(input)) {
        const first = input[0]!;
        const split = input.findIndex((m) => m.thread !== first.thread || !sameVisibility(m.visibility, first.visibility)
          || (first.thread === null && !opensFloor(first) && opensFloor(m)));
        const batch = split < 0 ? input : input.slice(0, split);
        const cutoff = split < 0 ? messages.lastSeq(topicId) : input[split]!.seq! - 1;
        scanThrough = cutoff;
        const floor = first.thread;
        const progressSeq = floor === null ? cursorOf(topicId, member.id) : floorProgress(topicId, member.id, floor);
        const before = Math.min(progressSeq + 1, first.seq!);
        window = (sceneNeeded: boolean) => {
          const { usedSlots, usedChars, ...given } = windowFor(topicId, member.id, batch, cutoff, progressSeq, sceneNeeded, before);
          return { ...given, batch, before, floor, usedSlots, usedChars };
        };
        depth = Math.max(...batch.map((m) => depthOf(m.id)));
        options = {
          replyTo: first.thread === null ? first.id : batch.at(-1)!.id, thread: floorOf(first), visibility: first.visibility,
          read: () => {
            if (floor === null) setCursor(topicId, member.id, cutoff);
            return read(member.id, batch.map((m) => m.id));
          },
        };
      } else {
        const { turn, reply } = input;
        options = { replyTo: reply.replyTo ?? undefined, thread: reply.thread ?? undefined, previous: input };
        depth = turn.depth;
        window = (sceneNeeded: boolean) => {
          const ids = [...live[sources]];
          if (!ids.length && reply.replyTo) ids.push(reply.replyTo);
          const batch = ids.map((id) => messages.stored(id)).filter((m): m is Message => !!m).sort((a, b) => a.seq! - b.seq!);
          const floor = batch[0]?.thread ?? (reply.thread && reply.thread !== batch[0]?.id ? reply.thread : null);
          const before = batch[0]?.seq ?? messages.lastSeq(topicId) + 1;
          if (!batch.length) return { batch, messages: batch, before, floor, usedSlots: 0, usedChars: 0 };
          const progressSeq = floor === null ? cursorOf(topicId, member.id) : floorProgress(topicId, member.id, floor);
          const visibility = live[replyVisibility];
          const { batchIds, directTargets, directIds } = selectDirectTargets(topicId, member.id, visibility, batch, floor, progressSeq, { opening: sceneNeeded, replay: true });
          const floorHead = selectFloorHead(topicId, member.id, visibility, floor, batchIds, directIds, { opening: sceneNeeded });
          const below: Message[] = [];
          let openingHead: Message | undefined;
          let usedSlots = 0;
          let usedChars = 0;
          if (floorHead && sceneNeeded) {
            const limit = config.get<number>('settings', 'a2a.recent');
            if (usedSlots < limit && backgroundChars(floorHead) <= BACKGROUND_BUDGET) {
              usedSlots++;
              usedChars += backgroundChars(floorHead);
              if (floorHead.seq! < before) openingHead = floorHead;
              else below.push(floorHead);
            }
          }
          return {
            batch,
            messages: [...batch, ...directTargets, ...below].sort((x, y) => x.seq! - y.seq!),
            before,
            floor,
            usedSlots,
            usedChars,
            ...(openingHead ? { openingHead } : {}),
          };
        };
      }
      const previous = options.previous?.turn;
      const mode: RetryMode = previous && previous.dispatchedAt !== null && previous.sessionId && previous.sessionId === sessionId
        && !opening && latestTurn.get(topicId, member.id)?.id === previous.id
        ? 'continue' : 'replay';
      const pair = key(topicId, member.id);
      const recovery = interrupted.get(pair);
      const resuming = previous && recovery?.turn.id === previous.id ? recovery : undefined;
      const notice = resuming?.notice?.(resuming.turn);
      const live = openTurn(topicId, member.id, 'host', depth, options);
      if (resuming) interrupted.delete(pair);
      const reason = previous?.error ? `（原因：${previous.error}）` : '';
      const instruction = (words: string) => `[系统] 上一轮未能完成${reason}${words}${notice ? '\n\n[系统] ' + notice.content : ''}`;
      let prepare: ReturnType<typeof prepareInput> | undefined;
      let withScene = opening;
      sendTurn(live, async (refreshed) => {
        // Loading a saved session can fail or a StartInput change can require a new session before delivery.
        const changed = instances.session(topicId, member.id) !== sessionId || instances.opening(topicId, member.id) !== opening;
        if (mode === 'continue' && !changed) {
          const note = instruction('，请接着刚才中断的地方继续完成，不要重复已经完成的部分。');
          const text = refreshed ? await compose({ topicId, turnId: live.turnId, member, messages: [], addressed: [], opening: false, append: false,
            reply: { replyTo: live.replyTo, thread: live.thread, visibility: live[replyVisibility] }, note, refreshed }) : note;
          return { text };
        }
        const sceneNeeded = opening || changed;
        if (!prepare || withScene !== sceneNeeded) {
          const { batch, before, floor, usedSlots, usedChars, openingHead, omitted = [], ...given } = window(sceneNeeded);
          const { omitted: earlierOmissions = [], ...scene } = sceneNeeded
            ? openingContext(topicId, member.id, before, floor, live[replyVisibility], new Set(given.messages.map((m) => m.id)), usedSlots, usedChars, openingHead) : {};
          if (live.thread) {
            const progress = floorProgress(topicId, member.id, live.thread);
            const seq = coveredThrough(topicId, member.id, live.thread, progress,
              [...given.messages, ...(scene.recent ?? [])], [...omitted, ...earlierOmissions]);
            if (seq > progress) preparedFloorDelivery.set(live, { floor: live.thread, seq });
          }
          prepare = prepareInput({ topicId, turnId: live.turnId, member, ...given, ...scene, opening: sceneNeeded, append: false, reply: { replyTo: live.replyTo, thread: live.thread, visibility: live[replyVisibility] },
            ...(previous ? { note: instruction('。下面的消息请重新处理：') } : {}) }, batch, scanThrough);
          withScene = sceneNeeded;
        }
        return prepare(refreshed);
      });
      if (notice) {
        try {
          const ref = live.thread ? sourceFloorRef(topicId, live.thread) : undefined;
          messages.publish({
            topicId, ...notice, to: [], threadable: false, visibility: live[replyVisibility],
            ...(ref ? { parts: [ref] } : {}),
          });
        } catch (error) {
          log('a2a', 'could not publish the recovery notice', errorText(error));
        }
      }
      return { live, mode };
    };

    const appendInput = async (live: RunningTurn, batch: Message[], input: PreparedInput | undefined, cutoff?: number,
      givenMessages: readonly Message[] = batch, omitted?: readonly Message[]): Promise<boolean> => {
      const { topicId, memberId, turnId } = live;
      if (stopped || !input || running.get(key(topicId, memberId)) !== live) return false;
      const member = members.get(memberId)!;
      if (!worksIn(topicId)(memberId)) return false;
      try {
        await instances.append(topicId, memberId, adapterInput(live, input));
      } catch (error) {
        log('a2a', `append to ${member.name} refused`, errorText(error));
        return false;
      }
      if (stopped || running.get(key(topicId, memberId)) !== live) return false;
      store.tx(() => {
        if (batch.length) {
          if (cutoff !== undefined) setCursor(topicId, memberId, cutoff);
          alsoRead(live, read(memberId, batch.map((m) => m.id)));
          if (live.thread) {
            const progress = floorProgress(topicId, memberId, live.thread);
            const seq = coveredThrough(topicId, memberId, live.thread, progress, givenMessages, omitted);
            if (seq > (live[deliveredFloor]?.seq ?? 0)) {
              live[deliveredFloor] = { floor: live.thread, seq };
              saveTrace.run(JSON.stringify(savedMetaOf(live)), live.turnId);
            }
          }
        }
        db.prepare("UPDATE a2a_turns SET input_text = input_text || ? WHERE id = ?").run(`\n\n— 追加 —\n${input.text}`, turnId);
      });
      return true;
    };

    /** Normal delivery takes messages from the same input scope and advances its context window. */
    const appendTo = async (live: RunningTurn, member: Member, addressed: Message[]): Promise<boolean> => {
      const fits = (m: Message) => floorOf(m) === live.thread && sameVisibility(m.visibility, live[replyVisibility]);
      const split = addressed.findIndex((m) => !fits(m));
      const batch = split < 0 ? addressed : addressed.slice(0, split);
      if (!batch.length) return false;
      const cutoff = split < 0 ? messages.lastSeq(live.topicId) : addressed[split]!.seq! - 1;
      const floor = batch[0]!.thread;
      const progressSeq = floor === null ? cursorOf(live.topicId, member.id) : floorProgress(live.topicId, member.id, floor);
      const { messages: givenMessages, skipped, omitted } = windowFor(live.topicId, member.id, batch, cutoff, progressSeq, false);
      const prepare = prepareInput({
        topicId: live.topicId, turnId: live.turnId, member, messages: givenMessages, skipped, append: true,
        reply: { replyTo: live.replyTo, thread: live.thread, visibility: live[replyVisibility] },
      }, batch);
      const input = await prepare();
      if (wakeGates.size) {
        const eligible = new Set(dispatchable(live.topicId, member.id).map(({ id }) => id));
        if (batch.some(({ id }) => !eligible.has(id))) return false;
      }
      return appendInput(live, batch, input, floor === null ? cutoff : undefined, givenMessages, omitted);
    };

    /** Resume interrupted or queued work before a fresh batch. A busy client may accept an append. */
    const dispatchTurn = (topicId: string, member: Member) => {
      const pair = key(topicId, member.id);
      if (settling.has(pair)) return;
      if (interrupted.has(pair)) {
        recover(pair);
        if (interrupted.has(pair)) return;
      }
      const live = running.get(pair);
      if (!live) {
        const retry = nextRetry(pair);
        if (retry) {
          deliver(topicId, member, retry);
          return;
        }
        const addressed = dispatchable(topicId, member.id);
        if (addressed.length) deliver(topicId, member, addressed);
      } else if (!live.followUpOf && !retryQueue.has(pair) && instances.canAppend(topicId, member.id)) {
        const addressed = dispatchable(topicId, member.id).filter((m) => !live[deferred].has(m.id));
        if (addressed.length) return appendTo(live, member, addressed);
      }
    };
    const delivering = new Map<string, MessageReceiver>();
    const dispatchMessages = (topicId: string, memberId: string, receive: MessageReceiver) => {
      for (const { id } of waiting(topicId, memberId)) {
        const pair = `${id}:${memberId}`;
        if (delivering.get(pair) === receive) continue;
        delivering.set(pair, receive);
        // A connector can take as long as it needs to accept the message. It holds no turn or other recipient.
        void Promise.resolve().then(async () => {
          if (stopped || held || members.receiver(memberId) !== receive || !canWake(topicId) || !worksIn(topicId)(memberId)) return;
          const message = messages.stored(id);
          if (!message || !deliveryVisible(message, memberId)) return;
          const credential = credentialFor(message, memberId);
          await receive({ message, credential });
          if (!stopped && members.receiver(memberId) === receive) markDelivered(message, memberId);
        }).catch((error) => ctx.runtime.onError(`delivery to ${memberId}`, error)).finally(() => {
          if (delivering.get(pair) === receive) delivering.delete(pair);
        });
      }
    };
    type DispatchTarget = () => void | Promise<unknown>;
    const dispatchTarget = (topicId: string, member: Member): DispatchTarget | undefined => {
      const receive = members.receiver(member.id);
      if (receive) return () => dispatchMessages(topicId, member.id, receive);
      if (member.adapter) return () => dispatchTurn(topicId, member);
    };
    const wakeOnce = async (topicId: string) => {
      for (const member of members.list()) {
        if (stopped || held || !canWake(topicId)) return;
        if (!usable(member.id) || !worksIn(topicId)(member.id)) continue;
        const pending = dispatchTarget(topicId, member)?.();
        if (pending) await pending;
      }
      channelUpdated(topicId);
    };

    // Once the host is stopping nothing new is started: the store may already be closed.
    let stopped = false;
    let held = false;
    let catchUpReady = false;
    const stop = () => {
      if (stopped) return;
      for (const live of running.values()) checkpoint(live);
      stopped = true;
    };
    ctx.on('host.stopping', stop);
    ctx.effect(stop);
    const wake = async (topicId: string) => {
      if (stopped || held || !canWake(topicId)) return;
      if (waking.has(topicId)) {
        dirty.add(topicId);
        return;
      }
      waking.add(topicId);
      try {
        do {
          dirty.delete(topicId);
          await wakeOnce(topicId);
        } while (dirty.has(topicId));
      } catch (error) {
        log('a2a', 'wake failed', error);
      } finally {
        waking.delete(topicId);
      }
    };
    const recover = (pair: string) => {
      if (!catchUpReady || held || stopped || running.has(pair) || settling.has(pair)) return;
      const { id, topicId, memberId, replyId } = interrupted.get(pair)!.turn;
      try {
        const target = retryTarget(topicId, replyId, id);
        if (target instanceof HttpError) return;
        const { mode } = deliver(topicId, target.member, target);
        log('a2a', `turn resumed: topic=${topicId} member=${memberId} reply=${replyId} mode=${mode}`);
      } catch (error) {
        log('a2a', `could not resume: topic=${topicId} member=${memberId} reply=${replyId}`, errorText(error));
      } finally {
        interrupted.delete(pair);
      }
    };
    const pendingTopics = db.prepare(`
      SELECT DISTINCT topic_id FROM a2a_addressed
      WHERE read_at IS NULL AND member_id IN (SELECT value FROM json_each(?))
    `);
    const wakeAll = () => {
      if (stopped || held) return;
      for (const pair of interrupted.keys()) recover(pair);
      const recipients = members.list().filter((member) => usable(member.id)).map((member) => member.id);
      const pending = pendingTopics.all(JSON.stringify(recipients)) as { topic_id: string }[];
      const affected = new Set(pending.map(({ topic_id }) => topic_id));
      for (const queue of retryQueue.values()) affected.add(queue[0]!.topicId);
      for (const id of affected) void wake(id);
    };

    const stream = (live: RunningTurn, index: number, delta?: string) => {
      const raw = live.parts[index]!;
      const pending = raw.type === 'text' && index >= (pendingFrom(live) ?? Infinity);
      if (pending && delta !== undefined) return;
      const part = pending ? pendingText : raw;
      pushTurn(live, 'turn.stream', {
        topicId: live.topicId, turnId: live.turnId, messageId: live.messageId, index: (live[priorReply]?.parts.length ?? 0) + index,
        ...(delta !== undefined && 'text' in part ? { delta, offset: part.text.length - delta.length } : { part }),
      });
    };
    const revealText = (live: RunningTurn, message: TextMessage) => {
      delete message.prefix;
      for (let i = message.start; i < live.parts.length; i++) {
        if (live.parts[i]!.type === 'text') stream(live, i);
      }
    };

    const liveView = (live: RunningTurn): LiveTurn => {
      const previous = live[priorReply];
      const parts = publishedParts(live);
      if (parts === live.parts && !previous) return live;
      return { ...live, parts: replyParts(live, parts), priorParts: previous?.parts.length };
    };

    const onEvent = (topicId: string, memberId: string, event: InstanceEvent, adapter?: string) => {
      if (stopped) return;
      const k = key(topicId, memberId);
      if (event.type === 'turn_start') {
        if (canWake(topicId) && !held && !running.has(k) && !settling.has(k) && !interrupted.has(k) && !turnById.get(event.turn)) {
          openTurn(topicId, memberId, 'self', 0, { turnId: event.turn, client: adapter });
        }
        return;
      }
      const live = running.get(k);
      // Some clients only tell us their session after accepting the prompt. A replacement starts its own usage.
      if (event.type === 'session' && live) {
        const { session_id: previous } = db.prepare('SELECT session_id FROM a2a_turns WHERE id = ?').get(live.turnId) as Row;
        if (previous !== event.id) {
          if (previous) {
            delete live.usage;
            db.prepare('UPDATE a2a_turns SET session_id = ?, usage = NULL WHERE id = ?').run(event.id, live.turnId);
          } else db.prepare('UPDATE a2a_turns SET session_id = ? WHERE id = ?').run(event.id, live.turnId);
        }
        return;
      }
      if (!live || !('turn' in event) || (event.turn !== undefined && event.turn !== live.turnId)) return;
      if (event.turn !== undefined) markDispatched(live);
      if (event.type === 'model') {
        const alias = event.configuredModel?.trim();
        if (alias && live[configuredModel]) live[configuredModel] = alias;
        const model = event.model.trim();
        if (!model || live.model === model) return;
        saveTurnModel.run(model, live.turnId);
        live.model = model;
        pushTurn(live, 'turn.model', { topicId, turnId: live.turnId, messageId: live.messageId, model });
        return;
      }
      if (event.type === 'usage') {
        // Usage reported while a session loads belongs to the instance, before it has a turn.
        if (event.turn === undefined && live.origin === 'host' && live.dispatchedAt === undefined) return;
        live.usage = { ...live.usage, ...event.usage };
        db.prepare('UPDATE a2a_turns SET usage = ? WHERE id = ?').run(JSON.stringify({ ...live.usage, _inputFormat: 'inclusive' }), live.turnId);
        return;
      }
      if (event.type === 'turn_end') {
        const outcome = live.stopping && event.outcome === 'failed' ? 'canceled' : event.outcome;
        const reason = (outcome === 'canceled' ? live[stopReason] : undefined)
          ?? event.error ?? (live.stopping && outcome === 'canceled' ? '被手动停止' : undefined);
        finalize(live, outcome, reason, event.failure, event.retryAt);
        return;
      }
      const before = live.parts.length;
      let message = live[textMessage];
      const newMessage = event.type === 'text' && (!message || event.message !== message.id);
      const closesMessage = newMessage && !!message;
      if (event.type === 'text' && newMessage) {
        if (message) {
          if (message.prefix !== undefined) revealText(live, message);
          checkpoint(live);
        }
        message = live[textMessage] = { id: event.message, start: before, prefix: '' };
      }
      const changed = foldEvent(live.parts, event, event.type === 'text' && message?.start === before);
      if (event.type === 'tool' && event.message !== undefined) live[processMessages].add(event.message);
      let revealedFrom: number | undefined;
      if (event.type === 'text' && message?.prefix !== undefined) {
        // Unnumbered clients still match the turn's text projection, with paragraph breaks between its parts.
        if (message.id === undefined && changed && changed.delta === undefined && message.prefix) message.prefix += '\n\n';
        message.prefix = (message.prefix + event.delta).trimStart();
        if (!NO_REPLY.startsWith(message.prefix.trimEnd())) {
          revealText(live, message);
          revealedFrom = message.start;
        }
      }
      if (!changed) return;
      const part = live.parts[changed.index]!;
      if (part.type === 'text' && message?.id !== undefined) textMessageOf.set(part, message.id);
      if (event.type === 'tool' && (changed.index === before || event.phase === 'end')) {
        checkpoint(live);
      } else if (part.type === 'text' || part.type === 'thinking') {
        // Keep the unfinished tail in memory. A blank line can straddle two deltas.
        const added = changed.delta ?? part.text;
        const end = added.includes('\n') ? paragraphEnd(part.text, part.text.length - added.length) : 0;
        if (end) {
          checkpoint(live, [...live.parts.slice(0, -1), { ...part, text: part.text.slice(0, end) }]);
        } else if (changed.index === before && !closesMessage) {
          const previous = live.parts[before - 1];
          if (previous?.type === 'text' || previous?.type === 'thinking' || (revealedFrom ?? before) < before) {
            checkpoint(live, live.parts.slice(0, -1));
          }
        }
      }
      if (revealedFrom === undefined) stream(live, changed.index, changed.delta);
    };
    ctx.on('instance.event', ({ topicId, memberId, event, adapter }) => onEvent(topicId, memberId, event, adapter));

    const whenIdle = (topicId: string, memberId: string, timeoutMs: number) =>
      new Promise<boolean>((resolve) => {
        const k = key(topicId, memberId);
        if (!running.has(k)) return resolve(true);
        const timer = setTimeout(() => resolve(false), timeoutMs);
        idleWaiters.set(k, [...(idleWaiters.get(k) ?? []), () => (clearTimeout(timer), resolve(true))]);
      });

    // A turn is recorded before dispatch. Group and filter it with the current session while its session ID is still pending.
    const preparingSessions = (topicId: string) => {
      const preparing: Record<string, string> = {};
      for (const live of running.values()) {
        if (live.topicId !== topicId) continue;
        const sessionId = instances.session(topicId, live.memberId);
        if (sessionId) preparing[live.turnId] = sessionId;
      }
      return JSON.stringify(preparing);
    };

    const send = (input: SendInput, { returning, recordChange }: SendOptions & {
      returning?: { source: Message; replyId: string };
    } = {}): { message: Message; targets: string[] } => {
      const { topicId, from, replyTo, quote, thread, attachments, fromTopic, fromThread, summary, visibility: requested } = input;
      const given = resolveTargets(input.targets);
      const sender = from.kind === 'member' ? members.get(from.id) : undefined;
      const plugin = sender?.kind === 'plugin';
      if (plugin && !members.isRegisteredSender(from)) throw new HttpError(403, '插件成员未登记或已经停用');
      const external = plugin || from.kind === 'system';
      const explicitOnly = plugin || (from.kind === 'system' && input.parts?.some((part) => part.type === 'excerpt'));
      let { content } = input;
      if (typeof content !== 'string') throw new HttpError(400, '消息正文需要文字');
      if (external) content = cleanExternalText(content);
      if (attachments !== undefined && !Array.isArray(attachments)) throw new HttpError(400, '附件列表无效');
      if (returning) {
        content = content.trim();
        if (!content && !attachments?.length) throw new HttpError(400, '消息不能为空');
      }
      const parts = input.parts && cleanIncomingParts(input.parts, external);
      const topic = topics.get(topicId);
      if (!topic || topic.deletedAt) throw new Error(`没有这个 topic：${topicId}`);
      if (topic.archivedAt !== null) throw new HttpError(409, '主题已归档');
      if (attachments?.length) {
        for (const item of attachments) {
          if (typeof item === 'string') {
            if (plugin || !messages.attachment(topicId, item)?.file) {
              throw new HttpError(400, '附件须属于当前主题且可读取');
            }
          } else if (item && typeof item === 'object' && typeof item.name === 'string' && item.data instanceof Uint8Array) {
            if (item.data.byteLength > MAX_ATTACHMENT_BYTES) throw new HttpError(413, '太大了：一次最多 100 MB');
          } else {
            throw new HttpError(400, '附件需要提供文件名和二进制内容');
          }
        }
      }
      const incoming = plugin && sender.needsHandling === true;
      const { agent, source, live } = outgoingTurn(from, fromTopic, topicId);
      if (source && fromThread !== undefined) {
        const head = messages.stored(fromThread);
        if (head?.topicId !== source.id || head.thread !== null) throw new HttpError(400, `来源主题里没有这栋楼：${fromThread}`);
      }
      const sameTopicSourceRef = !source && fromThread !== undefined ? sourceFloorRef(topicId, fromThread, parts, true) : undefined;
      const liveScope = live?.[replyVisibility];
      const answered = returning?.source ?? (replyTo === undefined ? undefined
        : messages.forMember(from.id).get(replyTo)
          ?? ((live?.read.includes(replyTo) || live?.[independent].claimed.has(replyTo)) ? messages.stored(replyTo) : undefined));
      const hasCard = Boolean(parts?.some((part) => part.type === 'card'));
      const conversational = isConversationalSender(from);
      const threadable = input.threadable ?? (conversational || hasCard ? undefined : false);
      if (replyTo !== undefined && answered?.topicId !== topicId) throw new Error(`这个主题里没有这条消息：${replyTo}`);
      const floor = quote ? undefined : answered ? floorOf(answered) : thread;
      if (floor !== undefined && !answered) {
        // An already scheduled message keeps its floor even when the head has since been deleted.
        const head = messages.stored(floor, { includeDeleted: true });
        if (head?.topicId !== topicId || head.thread !== null) throw new Error(`这个主题里没有这栋楼：${floor}`);
      }
      let visibility = returning ? returning.source.visibility : requested ?? (visibleTo(liveScope) ? answered?.visibility ?? liveScope : liveScope);
      const replyScope = plugin && Array.isArray(answered?.visibility) ? answered.visibility : undefined;
      if (replyScope && requested !== undefined && requested !== 'shadow') {
        visibility = replyScope.filter((id) => visibleTo(requested, id));
      }
      const person = sender?.kind === 'person';
      // Replies from an IM carry a parsed list, even when it is empty. A plugin can acknowledge a
      // delivery on the same floor by omitting the list.
      const findNext = !source && ((person && given === undefined) || (incoming && !given?.length && (!returning || given !== undefined)));
      const explicit = given ?? (explicitOnly && !findNext ? [] : undefined);
      const targets = replyScope && visibility === 'shadow' ? explicit?.filter((id) => replyScope.includes(id)) : explicit;
      const { to, note: routingNote } = sendRecipients(topic, { ...input, targets }, visibility, !!source,
        findNext ? () => conversationTargets(topic, from, content, answered) : undefined);
      const note = routingNote ?? (person && !to.length && given?.length !== 0 ? '没有可投递的成员。请先添加成员，或从 @ 菜单选择成员。' : undefined);
      // An unquoted message counts from the turn running in the topic the agent says it in.
      const relayDepth = agent || returning ? handOver(live, to, replyTo) : undefined;
      const authority = relayDepth ? authorityFor(live, from.id, answered) : null;
      if (relayDepth?.tooDeep) {
        const originThread = source ? fromThread ?? live?.thread : floor ?? live?.thread;
        const originMessage = input.sourceIds?.length === 1 ? input.sourceIds[0]
          : source && fromThread && fromThread !== live?.thread ? fromThread : answered?.id ?? live?.replyTo ?? originThread;
        const id = handoffs.record({
          kind: source ? 'relay' : 'post', authority, from: from.id, sourceTopicId: source?.id ?? topicId,
          sourceMessageId: originMessage, sourceIds: input.sourceIds, sourceThread: originThread, topicId, thread: floor, replyTo, turnId: live?.turnId,
          blocked: to, delivered: [], content, visibility, depth: relayDepth.depth,
        }, liveScope);
        throw depthError(id);
      }
      if (person && topic.title === '新主题') {
        // Only an accepted message can name the topic.
        const line = content.trim().split(/\r?\n/)[0]!;
        const called = stripMentionMarks(line.replace(/^(?:@[^\s\u2063]+\u2063\s*)+/, '')).slice(0, 40);
        if (called) topics.update(topicId, { title: called });
      }
      const current = live && sameVisibility(visibility, liveScope) ? live : undefined;
      // The receipt rides on the running reply when it is said on that reply's floor; elsewhere it is a line of its own.
      const carrier = current && (fromThread === undefined || fromThread === current.thread) ? current : undefined;
      const relay = source && { topic: source, receiptId: carrier?.messageId ?? newId('msg'), thread: fromThread ?? live?.thread };
      const settleUnread = !!(agent && !relay && !quote && replyTo && answered && sameVisibility(answered.visibility, visibility)
        && isUnreadAddressed.get(topicId, from.id, replyTo) !== undefined);
      const claim = !relay && !quote && replyTo
        && (current?.read.includes(replyTo) || current?.[independent].claimed.has(replyTo)
          || current?.[independent].outsideRead.has(replyTo) || settleUnread) ? replyTo : undefined;
      const publishChange = (published: Message) => {
        if (relayDepth) {
          setDepth(published.id, relayDepth.depth);
          handoffs.inherit(published.id, authority);
        }
        if (settleUnread) read(from.id, [replyTo!]);
        recordChange?.(published);
      };
      const written: string[] = [];
      let message: Message;
      try {
        const storedAttachments = attachments?.length
          ? attachments.map((item) => {
            if (typeof item === 'string') return item;
            const saved = messages.saveAttachment(topicId, item.name, item.data);
            written.push(saved.path);
            return saved.path;
          })
          : undefined;
        // Said is said: the message is in the channel at once. Who it asks decides who is woken to read it.
        message = messages.publish({
          ...(returning && { id: returning.replyId }),
          topicId, from, content: person ? stripMentionMarks(content) : content, to, visibility,
          ...(replyTo ? { replyTo } : {}), ...(floor ? { thread: floor } : {}),
          ...(threadable !== undefined ? { threadable } : {}), ...(storedAttachments ? { attachments: storedAttachments } : {}),
          parts: relay ? [...(parts ?? []), {
            type: 'reference', dir: 'in', address: address.message(relay.topic.id, relay.receiptId), title: relay.topic.title,
          }] : sameTopicSourceRef ? [...(parts ?? []), sameTopicSourceRef] : parts,
          ...(note ? { note } : {}), ...(returning ? { read: [returning.source.id] } : claim ? { read: [claim] } : {}),
        }, publishChange);
      } catch (error) {
        for (const path of written) rmSync(join(topic.dir, path), { force: true });
        throw error;
      }
      let local: Message | undefined = relay ? undefined : message;
      if (relay) {
        const ref: Extract<Part, { type: 'reference' }> = {
          type: 'reference', dir: 'out', address: address.message(topicId, message.id), title: topic.title,
          recipients: to.map((id) => members.get(id)?.name ?? id), summary: relayBrief(content, summary),
        };
        if (carrier) {
          a2a.reviseReply(carrier.topicId, carrier.memberId, carrier.turnId, (parts) => [...parts, ref]);
        } else {
          local = messages.publish({
            id: relay.receiptId, topicId: relay.topic.id, from, visibility, thread: relay.thread, content: '', parts: [ref],
          });
        }
      }
      if (settleUnread) {
        current?.[independent].outsideRead.add(replyTo!);
        channelUpdated(topicId);
      }
      if (current) {
        if (local) current[independent].posted.push(local.id);
        if (claim && current.read.includes(claim)) {
          current[independent].claimed.add(claim);
          current.read = current.read.filter((id) => id !== claim);
          messages.setReplyRead(current.messageId, current.read);
        }
      }
      void wake(topicId);
      return { message, targets: to };
    };

    const handoffs = blockedHandoffs(ctx, {
      worksIn: (topicId, memberId) => worksIn(topicId)(memberId),
      running: (turnId) => [...running.values()].some((turn) => turn.turnId === turnId),
      send: (input, recordChange) => send(input, { recordChange }).message, setDepth,
      ack(memberId, receipt) {
        if (read(memberId, [receipt.messageId]).length) queueMicrotask(() => { if (!stopped) channelUpdated(receipt.topicId); });
      },
      received: (message) => isReadAddressed.get(message.topicId, message.to[0]!, message.id) !== undefined,
    });
    const a2a: A2A = {
      blockedHandoffs: handoffs.blockedHandoffs, claimBlockedHandoff: handoffs.claimBlockedHandoff,
      returnBlockedHandoff: handoffs.returnBlockedHandoff, resolveBlockedHandoff: handoffs.resolveBlockedHandoff,
      worksIn: (topicId, memberId) => worksIn(topicId)(memberId),
      recentContacts, pending, wake,
      registerWakeGate(gate) {
        wakeGates.add(gate);
        return () => { wakeGates.delete(gate); };
      },
      settle: (memberId, messageIds) => read(memberId, messageIds).length,
      *turnSummaries(topicId) {
        const rows = db.prepare(`SELECT id, member_id, status, reply_id, error, started_at, ended_at, session_id, usage
          FROM a2a_turns WHERE topic_id = ? ORDER BY started_at DESC, rowid DESC`);
        for (const row of rows.iterate(topicId) as Iterable<Row>) {
          yield { memberId: row.member_id as string, turn: readTurnSummary(row), usage: readUsage(row) };
        }
      },
      *settledUsage(from, until) {
        for (const row of settledBills.iterate(from, until) as Iterable<Row>) {
          const failure = row.trace_failure as TurnFailure | null;
          const modelMismatch = row.trace_model_mismatch as string | null;
          yield {
            id: row.id as string, topicId: row.topic_id as string, memberId: row.member_id as string,
            sessionId: row.session_id as string | null, model: (row.model as string | null) ?? null,
            status: row.status === 'interrupted' ? 'failed' : row.status as TurnRecord['status'],
            replyId: row.reply_id as string, startedAt: row.started_at as number,
            endedAt: row.ended_at as number, usage: readUsage(row), client: row.client as string | null,
            ...(failure ? { failure } : {}),
            ...(modelMismatch ? { modelMismatch } : {}),
          };
        }
      },
      lastModel(memberId) {
        const row = latestMemberModel.get(memberId) as Row | undefined;
        const model = typeof row?.model === 'string' && row.model.trim() ? row.model.trim() : null;
        return model ? { model, turnId: row!.id as string, at: row!.at as number } : null;
      },
      turnModel(turnId) {
        const row = modelOfTurn.get(turnId) as Row | undefined;
        return typeof row?.model === 'string' && row.model.trim() ? row.model.trim() : null;
      },
      checkNewTopicSend(input, defaultMember) {
        const { agent, source, live } = outgoingTurn(input.from, input.fromTopic);
        const { to } = sendRecipients({ defaultMember }, { ...input, targets: resolveTargets(input.targets) },
          input.visibility ?? live?.[replyVisibility], !!source);
        if (agent && handOver(live, to).tooDeep) throw depthError();
      },
      send,
      checkTargets(topicId, targets) {
        for (const id of targets) {
          const member = members.get(id);
          if (!member) throw new Error(`成员已经不在了：${id}`);
          if (!member.enabled) throw new Error(`成员 ${member.name} 停用了`);
          if (!members.canReceive(id)) throw new Error(`成员 ${member.name} 未声明接收消息`);
          if (!worksIn(topicId)(id)) throw new Error(`成员 ${member.name} 不在这个主题的成员里`);
        }
      },
      replyToDelivery(sender, credential, content, targets, attachments) {
        const memberId = sender.id;
        if (!members.isRegisteredSender(sender) || !members.receiver(memberId) || stopped) {
          throw new HttpError(403, '回复凭据不属于这个插件成员');
        }
        if (typeof credential !== 'string') throw new HttpError(400, '需要回复凭据');
        const grant = redeemGrant.get(credential, memberId) as DeliveryGrant | undefined;
        if (!grant) throw new HttpError(403, '回复凭据不属于这个插件成员');
        const source = messages.stored(grant.messageId);
        if (!source || !canWake(grant.topicId) || !worksIn(grant.topicId)(memberId) || !deliveryVisible(source, memberId)) {
          throw new HttpError(409, '这次投递已不能回复');
        }
        const already = messages.stored(grant.replyId, { includeDeleted: true });
        if (already) return already;
        const { message } = send({
          topicId: grant.topicId, from: sender, content, targets, attachments, replyTo: source.id,
        }, { returning: { source, replyId: grant.replyId } });
        markDelivered(source, memberId);
        return message;
      },
      unread: (topicId) => everyone().flatMap((m) => {
        const postponed = running.get(key(topicId, m.id))?.[deferred];
        return waiting(topicId, m.id).map((message) => ({
          messageId: message.id, memberId: m.id, from: message.from, ...(postponed?.has(message.id) ? { deferred: true } : {}),
        }));
      }),
      unreadCount,
      unreadCounts,
      live: (topicId) => [...running.values()].filter((t) => t.topicId === topicId).map(liveView),
      queuedRetries(topicId, viewerId) {
        const history = messages.forMember(viewerId);
        return [...retryQueue.values()].flat()
          .filter((request) => request.topicId === topicId && history.get(request.replyId))
          .map((request) => queuedRetry(request, viewerId));
      },
      hold(on) {
        const changed = held !== on;
        held = on;
        if (changed) ctx.runtime.emit('a2a.holdChanged', { held: on });
        if (!on) wakeAll();
      },
      held: () => held,
      async appendNote({ topicId, memberId, turnId }, text) {
        const live = running.get(key(topicId, memberId));
        if (held || live?.turnId !== turnId || live.stopping || !instances.canAppend(topicId, memberId)) return false;
        return appendInput(live, [], { text });
      },
      reserveFollowUp({ topicId, memberId, id }, text) {
        const settlement = settling.get(key(topicId, memberId));
        return settlement?.turnId === id && settlement.registerFollowUp?.(text) === true;
      },
      appendDuringHold({ topicId, memberId, turnId }, input) {
        const live = running.get(key(topicId, memberId));
        if (stopped || !held || live?.turnId !== turnId || !instances.canAppend(topicId, memberId)) return;
        const { message, targets } = send({
          ...input, topicId, targets: [memberId],
          ...(live.thread ? { fromThread: live.thread } : {}),
          visibility: live[replyVisibility],
        });
        if (!targets.includes(memberId)) return;
        const batch = [message];
        const member = members.get(memberId)!;
        const prepare = prepareInput({ topicId, turnId, member, messages: batch, append: true }, batch);
        void prepare().then(async (input) => {
          if (held && pending({ topicId, memberId }).some(({ messageId }) => messageId === message.id)
            && await appendInput(live, batch, input)) channelUpdated(topicId);
        }).catch((error) => log('a2a', `append to ${member.name} failed`, errorText(error)));
        return message;
      },
      async readNow(topicId, memberId) {
        if (topics.isArchived(topicId)) throw new HttpError(409, '主题已归档');
        if (!worksIn(topicId)(memberId)) throw new HttpError(409, '这个成员不在这个主题的成员名单里');
        if (running.has(key(topicId, memberId))) {
          await a2a.stop(topicId, memberId);
          if (!(await whenIdle(topicId, memberId, 10_000))) await a2a.stop(topicId, memberId, { force: true });
        }
        await wake(topicId);
      },
      async stop(topicId, memberId, { force = false, expectedTurnId, reason } = {}) {
        const targets = memberId === undefined
          ? [...new Set([...running.values()].filter((turn) => turn.topicId === topicId).map((turn) => turn.memberId))]
          : [memberId];
        const stops: Promise<unknown>[] = [];
        for (const target of targets) {
          const live = running.get(key(topicId, target));
          if (expectedTurnId !== undefined && live?.turnId !== expectedTurnId) continue;
          if (live) {
            live.stopping = true;
            live[stopReason] = reason;
          }
          if (force && expectedTurnId !== undefined && live?.dispatchedAt !== undefined) {
            stops.push(instances.stop({ topicId, memberId: target }, { force, reason, expectedTurnId }));
            continue;
          }
          if (!force) {
            const interrupted = instances.interrupt(topicId, target, expectedTurnId);
            if (interrupted) {
              if (live && running.get(key(topicId, target)) === live) checkpoint(live);
              stops.push(interrupted);
              continue;
            }
            if (!live) continue;
            if (expectedTurnId !== undefined && live.dispatchedAt !== undefined) continue;
          }
          stops.push(cancel({ topicId, memberId: target }, reason ?? (force ? '被手动强制结束' : '被手动停止'), !force));
        }
        await Promise.all(stops);
      },
      retry(topicId, replyId, turnId) {
        const target = retryTarget(topicId, replyId, turnId);
        if (target instanceof HttpError) throw target;
        const memberId = target.member.id, pair = key(topicId, memberId);
        const active = running.has(pair) || settling.has(pair);
        const queue = retryQueue.get(pair);
        if (active || queue || held) {
          const existing = queue?.find((request) => request.replyId === replyId && request.turnId === turnId);
          if (existing) return { queued: queuedRetry(existing, OWNER_ID), mode: 'replay' };
          const request = { topicId, memberId, replyId, turnId, queuedAt: Date.now() };
          insertRetryRow.run(request.replyId, request.topicId, request.memberId, request.turnId, request.queuedAt);
          if (queue) queue.push(request);
          else retryQueue.set(pair, [request]);
          const queued = queuedRetry(request, OWNER_ID);
          ctx.runtime.emit('turn.retryQueued', request);
          channelUpdated(topicId);
          if (!active) void wake(topicId);
          return { queued, mode: 'replay' };
        }
        const { live, mode } = deliver(topicId, target.member, target);
        return { turn: withDeletedRefs(messages, [liveView(live)])[0]!, mode };
      },
      claimInterrupted(pairs, notice) {
        return pairs.flatMap((pair) => {
          const recovery = interrupted.get(key(pair.topicId, pair.memberId));
          if (!recovery || (pair.turnId && recovery.turn.id !== pair.turnId)) return [];
          recovery.notice = notice;
          return [recovery.turn];
        });
      },
      reviseReply(topicId, memberId, turnId, revise) {
        const live = running.get(key(topicId, memberId));
        if (!live || live.turnId !== turnId) return;
        live.parts = revise(live.parts);
        live[revisedReply] = true;
        saveTurnParts(live.topicId, live.turnId, live.parts);
        const snapshot = replyParts(live, dialogueParts(publishedParts(live)));
        const steps = addStepSummary(live[priorReply]?.steps, stepSummary(live.parts));
        return messages.revise(live.messageId, { content: textOf(snapshot), parts: snapshot, steps },
          () => saveTrace.run(JSON.stringify(savedMetaOf(live)), live.turnId));
      },
      markRead(topicId, memberId, messageId) {
        const live = running.get(key(topicId, memberId));
        if (live?.followUpOf) return 0;
        let taken: string[] = [];
        store.tx(() => {
          const ids = messageId === undefined ? waiting(topicId, memberId).map((m) => m.id)
            : typeof messageId === 'string' ? [messageId] : messageId;
          taken = read(memberId, ids);
          if (messageId === undefined) setCursor(topicId, memberId, messages.lastSeq(topicId));
          if (live) {
            const visibility = live[replyVisibility];
            const sameFloor: string[] = [];
            for (const id of taken) {
              const m = messages.stored(id);
              if (!m || !sameVisibility(m.visibility, visibility)) continue;
              if (floorOf(m) === live.thread) sameFloor.push(id);
              else live[independent].outsideRead.add(id);
            }
            alsoRead(live, sameFloor);
          }
        });
        const silentHandled = taken.length
          ? [...silentlyHandledIds(taken.map((id) => messages.stored(id)).filter((m): m is Message => !!m && visibleTo(m.visibility, OWNER_ID)), OWNER_ID)]
          : [];
        channelUpdated(topicId, silentHandled);
        return taken.length;
      },
      markCovered(topicId, memberId, floor, shown) {
        const live = running.get(key(topicId, memberId));
        if (!live || live.followUpOf || live.thread !== floor || live.dispatchedAt === undefined) return;
        const progress = floorProgress(topicId, memberId, floor);
        const seq = coveredThrough(topicId, memberId, floor, progress, shown);
        if (seq > (live[deliveredFloor]?.seq ?? 0)) {
          live[deliveredFloor] = { floor, seq };
          saveTrace.run(JSON.stringify(savedMetaOf(live)), live.turnId);
        }
      },
      defer(topicId, memberId, messageIds) {
        const live = running.get(key(topicId, memberId));
        if (!live) throw new Error('当前没有进行中的回合，不能延后消息');
        const ids = [...new Set(messageIds.map(String).filter(Boolean))];
        if (!ids.length) throw new Error('至少传一条要延后的消息编号');
        for (const id of ids) {
          if (id === live.replyTo) throw new Error(`${id} 是唤醒本轮的触发消息，不能延后；请先完成本轮处理`);
          if (!live.read.includes(id) && !live[deferred].has(id)) throw new Error(`本轮未读到这条消息，不能延后：${id}`);
        }
        const toDefer = ids.filter((id) => live.read.includes(id));
        if (toDefer.length) {
          const markUnread = db.prepare('UPDATE a2a_addressed SET read_at = NULL WHERE topic_id = ? AND message_id = ? AND member_id = ?');
          const insertRow = db.prepare('INSERT OR REPLACE INTO a2a_addressed (topic_id, message_id, member_id, seq, read_at) VALUES (?, ?, ?, ?, NULL)');
          store.tx(() => {
            for (const id of toDefer) {
              if (markUnread.run(topicId, id, memberId).changes === 0) {
                insertRow.run(topicId, id, memberId, messages.stored(id)?.seq ?? 0);
              }
            }
            live.read = live.read.filter((id) => !toDefer.includes(id));
            messages.setReplyRead(live.messageId, live.read);
          });
          for (const id of toDefer) live[deferred].add(id);
          channelUpdated(topicId);
        }
        return { deferred: ids, remaining: live.read.length };
      },
      withReplyModels,
      withSilentHandled,
      withReplyDetail,
      turns(topicId, opts = {}) {
        const { memberId = null, turnId = null, sessionId, withoutSession, limit = 50, summary = false } = typeof opts === 'number' ? { limit: opts } : opts;
        if (sessionId !== undefined) {
          if (withoutSession) throw new HttpError(400, 'sessionId 与 withoutSession 不能同时使用');
          if (!sessionId.trim()) throw new HttpError(400, 'sessionId 不能为空');
        }
        const preparing = sessionId !== undefined || withoutSession ? preparingSessions(topicId) : '{}';
        const rows = (summary ? filteredTurnPreviews : filteredTurns).all(preparing, topicId, memberId, memberId, turnId, turnId,
          sessionId ?? null, sessionId ?? null, withoutSession ? 1 : 0, limit) as Row[];
        return rows.map((row) => (summary ? readTurnPreview(row) : readTurn(row)));
      },
    };
    ctx.hook('topic.records', () => TRACE_DIR);
    ctx.point('turn.init', { title: '组装这一轮的输入', group: '每一轮', about: '把同一位置的待读消息交给成员，带上下一批待读之前最近的旁观消息，组装成这一轮发给它的文字。', order: 30 });
    ctx.point('turn.dispatched', { title: '实际分发回合', group: '每一轮', about: '宿主首次记录本轮输入已交给当前实例时通知插件。', order: 40 });
    ctx.point('turn.ended', { title: '回合结束', group: '每一轮', about: '成员的一轮落定之后，插件可以在这里做后续的事。静默结束的回合只带执行记录。', order: 50 });
    ctx.effect(topics.status.source('unread', (ids) => unreadCounts(OWNER_ID, ids)));
    ctx.effect(topics.status.source('running', (ids) => {
      const active = new Map<string, Set<string>>();
      const add = ({ topicId, memberId }: { topicId: string; memberId: string }) => {
        if (ids && !ids.has(topicId)) return;
        const people = active.get(topicId) ?? new Set<string>();
        people.add(memberId);
        active.set(topicId, people);
      };
      for (const turn of running.values()) add(turn);
      for (const instance of instances.list()) if (instance.busy) add(instance);
      return new Map([...active].map(([id, people]) => [id, [...people].sort()]));
    }));
    const statusRunning = (id: string) => topics.status.refresh('running', id);
    ctx.on('turn.started', ({ turn }) => statusRunning(turn.topicId));
    ctx.on('turn.ended', ({ turn }) => statusRunning(turn.topicId));
    ctx.on('instances.busy_changed', ({ topicId }) => statusRunning(topicId));
    ctx.provide('a2a', a2a);

    const visibleTurns = (turns: TurnRecord[], memberId: string, summary?: boolean) => turns
      .filter((turn) => (turn.silent?.read ?? [turn.replyId]).every((id) => {
        const audience = messages.storedRouting(id);
        return audience && visibleTo(audience.visibility, memberId);
      }))
      .map((turn) => {
        if (summary) return turnPreview(turn);
        const { trace, ...record } = turn;
        return record;
      });
    const entry = ctx.get('entry');
    ctx.effect(entry.group('channel', '主题的消息、回合、草稿、收件箱和通知'));
    const topicId = { type: 'string', description: '主题编号' } as const;
    const memberKey = { type: 'string', description: '成员编号' } as const;
    ctx.effect(entry.op({
      name: 'channel.send', about: '在主题里发消息，也可以在指定消息下面回复或在主线上引用它。',
      input: object({
        id: topicId, content: { type: 'string', description: '消息正文' },
        attachments: { type: 'array', items: { type: 'string' }, description: '当前主题已上传或登记原件的附件路径' },
        replyTo: { type: 'string', description: '要在楼内回复的消息编号' },
        quote: { type: 'string', description: '要在主线上引用的消息编号' },
        thread: { type: 'string', description: '所属楼的楼主编号' },
        targets: { type: 'array', items: { type: 'string', member: true }, description: '显式指定的收件成员' },
        draftRevision: { type: 'integer', minimum: 0, description: '本次发送对应的频道草稿修订号' },
      }, ['id']),
      output: object({
        message: messageOutput, targets: strings, open: stringValue,
        draft: draftSchema,
      }, ['message', 'targets']), sdk: true,
      http: ['POST', '/api/topics/:id/messages'],
      run({ id, content: words = '', attachments = [], replyTo, quote, thread, targets, draftRevision }) {
        const content = words.trim();
        const found = requireTopic(topics, id);
        if (!content && !attachments.length) throw new Error('消息不能为空');
        if (targets) a2a.checkTargets(id, targets);
        const place = replyTo !== undefined ? { replyTo } : quote !== undefined ? { replyTo: quote, quote: true } : { thread };
        let draft: Draft | undefined, notifyDraft: (() => void) | undefined;
        const recordChange = draftRevision === undefined ? undefined : () => {
          const saved = topics.saveDraft(id, draftRevision, '', { afterCommit: (notify) => { notifyDraft = notify; } });
          if (!saved.conflict) draft = saved;
        };
        const result = send({
          topicId: found.id, from: { kind: 'member', id: OWNER_ID },
          content, targets, ...(attachments.length ? { attachments } : {}), ...place,
        }, { recordChange });
        notifyDraft?.();
        return { ...result, ...(draft && { draft }), open: address.message(id, result.message.id) };
      },
    }));
    ctx.effect(entry.op({
      name: 'channel.state', workload: 'local', about: '查看一个主题正在运行的回合及其当前内容、排队重试的回复和等成员读的消息。',
      input: object({
        id: topicId, from: { type: 'integer', minimum: 1, description: '重连时从这个序号起返回完整消息范围及近期回合' },
        view: { type: 'string', enum: ['timeline', 'floors'], description: '重连快照消息范围的视图模式，默认 timeline；floors 按楼内最新消息序号补齐整楼' },
        summary: { type: 'boolean', description: '重连快照中的历史消息和回合使用摘要；运行中的回复保留流式更新所需的片段' },
      }, ['id']), output: channelStateOutput, sdk: true,
      http: ['GET', '/api/topics/:id/state'], agent: true, topic: 'id', reach: 'any',
      run({ id, from, view: mode, summary }, caller) {
        const topic = requireTopic(topics, id);
        const memberId = caller.member?.id ?? OWNER_ID;
        const history = messages.forMember(memberId);
        return {
          live: withDeletedRefs(messages, a2a.live(topic.id).filter(({ messageId }) => history.get(messageId))),
          unread: a2a.unread(id).filter(({ messageId }) => history.get(messageId)),
          queuedRetries: a2a.queuedRetries(topic.id, memberId),
          ...(from === undefined ? {} : {
            messages: withSilentHandled(withReplyModels(messagesOut(messages, history.range(topic.id, from, mode))), memberId).map((message) => summary ? messagePreview(message) : message),
            through: messages.lastSeq(topic.id),
            turns: visibleTurns(a2a.turns(topic.id, { summary }), memberId, summary),
          }),
        };
      },
    }));
    ctx.effect(entry.op({
      name: 'channel.turns', about: '查看一个主题的回合记录，可按成员与会话筛选。',
      input: object({
        id: topicId, memberId: { ...memberKey, member: true },
        turnId: { type: 'string', description: '只读指定回合' },
        sessionId: { type: 'string', description: '只读这个会话的回合' },
        withoutSession: { type: 'boolean', description: '为 true 时只读缺少会话编号的历史回合，此时不能同时指定 sessionId' },
        limit: { type: 'integer', description: '最多读几轮，默认 50' },
        detail: { type: 'boolean', description: '在控制台打开执行轨迹，读取该轮原始输入和回复' },
        summary: { type: 'boolean', description: '省略完整输入。未要求 detail 时只读步骤计数和回复摘录；要求 detail 时保留执行步骤' },
      }, ['id']), http: ['GET', '/api/topics/:id/turns'], agent: true, topic: 'id', reach: 'any',
      run({ id, turnId, memberId, sessionId, withoutSession, limit, detail, summary }, caller) {
        const turns = a2a.turns(requireTopic(topics, id).id, { turnId, memberId, sessionId, withoutSession, limit, summary: summary && !detail });
        if (detail && !caller.member) {
          const live = new Map(a2a.live(id).map((item) => [item.turnId, item]));
          return turns.map((turn) => {
            const running = live.get(turn.id);
            const reply = messages.stored(turn.replyId);
            return { ...(summary ? turnPreview(turn, true) : turn),
              ...(reply?.turnId === turn.id ? { reply: summary ? messagePreview(reply) : reply } : {}),
              ...(running ? { live: running } : {}) };
          });
        }
        return visibleTurns(turns, caller.member?.id ?? OWNER_ID, summary);
      },
    }));
    ctx.effect(entry.op({
      name: 'channel.turn_input', about: '查看这一回合实际收到的输入原文，包括中途追加的内容。',
      input: object({ id: topicId, turnId: stringValue }, ['id', 'turnId']),
      output: object({ inputText: stringValue }, ['inputText']),
      http: ['GET', '/api/topics/:id/turns/:turnId/input'],
      run({ id, turnId }) {
        const row = turnInput.get(requireTopic(topics, id).id, turnId) as { input_text: string } | undefined;
        if (!row) throw new HttpError(404, '回合不存在');
        return { inputText: row.input_text };
      },
    }));
    ctx.effect(entry.group('a2a', '频道消息与回合控制'));
    ctx.effect(entry.op({
      name: 'a2a.retry', about: '原位重试成员在这个主题失败或已取消的回复。成员忙时排队，空闲后自动开始。',
      input: object({
        id: topicId, replyId: { type: 'string', description: '失败或已取消的回复消息编号' },
        turnId: { type: 'string', description: '要重试的那次回合编号' },
      }, ['id', 'replyId', 'turnId']),
      http: ['POST', '/api/topics/:id/turns/:replyId/retry'], run: ({ id, replyId, turnId }) => a2a.retry(id, replyId, turnId),
    }));
    const liveTurn = (id: string, memberId?: string, turnId?: string) =>
      a2a.live(id).some((item) => item.memberId === memberId && item.turnId === turnId);
    ctx.effect(entry.op({
      name: 'channel.stop', about: '停止主题里的回合；不传成员时停掉这个主题的全部在跑回合。force 会结束对应实例。成员提请时要带 memberId 和 turnId，经机主或其他成员会签后执行。',
      input: object({
        id: topicId,
        memberId: { type: 'string', member: true, description: '成员；不传就是主题里所有在跑的回合' },
        force: { type: 'boolean', description: '结束对应实例。只有人能用' },
        turnId: { type: 'string', description: '指定要停止的在跑回合。回合已换时返回冲突。' },
      }, ['id']),
      http: ['POST', '/api/topics/:id/stop'],
      agent: 'approve', topic: 'id', reach: 'any', named: true,
      sign: { members: 2, wait: 5 },
      targets: ({ id }) => [id],
      subjects: ({ memberId }) => (memberId ? [memberId] : []),
      stale: ({ id, memberId, turnId }) => (liveTurn(id, memberId, turnId) ? undefined : '原回合已结束'),
      validate({ memberId, turnId, force }, caller) {
        if (!caller.member) return;
        if (force) throw new ArgsError('成员不能强制结束实例：要强制结束，请人在控制台里做');
        if (!memberId || !turnId) throw new ArgsError('成员停回合要带 memberId 和 turnId，只停那一个回合');
      },
      approval: ({ id, memberId, turnId }) => ({
        title: '停止回合',
        target: `@${members.get(memberId!)?.handle ?? memberId} 在「${topics.get(id)?.title ?? id}」的回合 ${turnId}`,
        impact: '只停这一个回合。停止后它收到新消息仍会被叫醒',
      }),
      run({ id, memberId, force, turnId }) {
        const found = requireTopic(topics, id);
        const turn = turnId === undefined ? undefined
          : a2a.live(found.id).find((item) => item.turnId === turnId && (memberId === undefined || item.memberId === memberId));
        if (turnId !== undefined && !turn) throw new HttpError(409, '这个回合已结束或已换回合');
        return a2a.stop(found.id, turn ? turn.memberId : memberId, { force });
      },
    }));
    ctx.effect(entry.op({
      name: 'channel.read_now', about: '让成员现在就读等着它的消息，必要时打断进行中的回合。',
      input: object({ id: topicId, memberId: { ...memberKey, member: true } }, ['id', 'memberId']),
      http: ['POST', '/api/topics/:id/read-now'], run: ({ id, memberId }) => a2a.readNow(requireTopic(topics, id).id, memberId),
    }));

    ctx.effect(entry.op({
      name: 'channel.read', about: '推进机主的频道已读位置，或只把指定的收件箱消息标为已读。',
      input: object({ id: topicId, messageId: { type: ['string', 'null'], description: '消息编号，空值推进普通频道游标' } }, ['id']), http: ['POST', '/api/topics/:id/read'],
      run({ id, messageId }) {
        requireTopic(topics, id);
        if (messageId == null) {
          const seq = messages.lastSeq(id);
          if (seq > cursorOf(id, OWNER_ID)) {
            setCursor(id, OWNER_ID, seq);
            channelUpdated(id);
          }
          return;
        }
        if (messages.forMember(OWNER_ID).get(messageId)?.topicId !== id) throw new HttpError(404, '这个主题里没有这条消息');
        a2a.markRead(id, OWNER_ID, messageId);
      },
    }));
    // The update event also fires when a message touches the topic, before send has recorded its depth.
    const rosters = new Map(topics.all().map((topic) => [topic.id, topic.members]));
    ctx.on('topic.updated', ({ topic }) => {
      const previous = rosters.get(topic.id);
      rosters.set(topic.id, topic.members);
      const closed = topic.deletedAt !== null || topic.archivedAt !== null;
      if (!closed && previous === topic.members) return;
      const admits = admittedTo(topic);
      const changed = removeQueuedRetries((request) => request.topicId === topic.id && (closed || !admits(request.memberId)));
      if (changed.size) channelUpdated(topic.id);
      if (closed) {
        void cancel({ topicId: topic.id }, topic.deletedAt ? '主题已删除' : '主题已归档');
      } else {
        void wake(topic.id);
      }
    });
    ctx.on('members.changed', ({ id, removed }) => {
      reconcileGlobalDefault();
      if (removed || !members.get(id)?.enabled) {
        for (const topicId of removeQueuedRetries((request) => request.memberId === id)) channelUpdated(topicId);
        void cancel({ memberId: id }, '成员被移除或停用');
      }
      if (members.receiver(id) && ctx.runtime.ready) {
        const unreadTopics = new Set(pending({ memberId: id }).map(({ messageId }) => messages.stored(messageId)?.topicId));
        for (const topicId of unreadTopics) if (topicId) void wake(topicId);
      }
    });
    reconcileGlobalDefault();
    // Recover interrupted turns before handing over what was still unread, once the adapters have loaded.
    const catchUp = setTimeout(() => {
      catchUpReady = true;
      wakeAll();
    }, 1500);
    catchUp.unref();
    ctx.effect(() => clearTimeout(catchUp));
  },
};
