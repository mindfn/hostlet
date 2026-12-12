import type { HandoffConsumer } from './blocked-handoffs.ts';
import type { PluginMember, PluginMemberAttachment, PluginMemberRegistration, PluginMemberReply } from './members.ts';
import { messageGist } from './messages.ts';
import { stepSummary, textOf, type StepSummary } from './parts.ts';
import type { Member, Message, Part, Sender, SessionRefresh, Topic, TurnFailure, Usage } from './types.ts';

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
  /** Every addressed message handed to this turn, at its start or by an accepted append. Only grows. */
  delivered: string[];
  /** Delivered messages at the default reply's position that its successful end settles: not claimed or deferred. */
  read: string[];
  /** Delivered messages not yet claimed by an exact reply and not deferred, on any floor. */
  unclaimed: string[];
  dispatchedAt?: number;
  model?: string;
  usage?: Usage;
  stopping?: boolean;
  /** A short follow-up reserved by a listener of the preceding turn's settlement. */
  followUpOf?: string;
}

// Snapshot at publication. A later edit to a message's replyTo must not rewrite the turn.
export type TurnReply = { kind: 'post' | 'default' | 'relay'; messageId: string; replyTo: string | null };

export interface TurnTrace {
  parts: Part[];
  /** What this attempt actually settled: its successful default reply and its exact independent replies. */
  read: string[];
  /** Every addressed message handed to this attempt, settled or not. */
  delivered: string[];
  /** Given back to ordinary delivery even if this attempt failed or was canceled. */
  deferred: string[];
  replies?: TurnReply[];
}

export type TurnPreview = { content: string; steps: StepSummary };
export type PriorBaseline = { parts: number; steps?: StepSummary };
export type SavedTurnMeta = {
  read: string[];
  delivered: string[];
  deferred: string[];
  replies?: TurnReply[];
  preview?: TurnPreview;
  failure?: TurnFailure;
  retryAt?: number;
  modelMismatch?: string;
  prior?: PriorBaseline;
  followUpOf?: string;
};

export function validRetryAt(value: unknown): number | undefined {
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

export function turnPreview({ inputText, trace, silent, preview, ...turn }: TurnRecord, detail = false) {
  const output = silent || trace;
  const compact = preview ?? (output ? { content: textOf(output.parts).slice(0, 120), steps: stepSummary(output.parts), silent: !!silent } : undefined);
  return {
    ...turn,
    inputPreview: inputText.slice(0, 240),
    ...(detail ? { trace, silent } : compact ? { preview: compact } : {}),
  };
}

export interface TurnFilters {
  turnId?: string;
  memberId?: string;
  sessionId?: string;
  withoutSession?: boolean;
  limit?: number;
  summary?: boolean;
}

export type RetryMode = 'continue' | 'replay';
export interface RetryRequest {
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
export type RetryResult = { turn: LiveTurn; mode: RetryMode } | { queued: QueuedRetry; mode: 'replay' };
export type PriorAttempt = { turn: TurnRecord; reply: Message };
export type PreparedInput = { text: string; attachmentPaths?: string[] };
export type OpenTurnOptions = Pick<LiveTurn, 'replyTo' | 'thread'> & Pick<Message, 'visibility'> & {
  turnId?: string; client?: string; previous?: PriorAttempt; followUpOf?: string;
  /** What this attempt is handed, and which of it its default reply can settle. */
  inputs?: TurnInputs;
  /** Runs inside the opening transaction so delivery can clear the retried row in the same commit. */
  onOpened?: () => void;
};
export type TurnInputs = { delivered: string[]; read: string[] };
export type InterruptedTurn = Pick<TurnRecord, 'id' | 'topicId' | 'memberId'>;
export type RecoveryNotice = { from: Sender; content: string };

export const NO_REPLY = 'NO_REPLY';

export function sameVisibility(a: Message['visibility'], b: Message['visibility']): boolean {
  return (a ?? 'all') === (b ?? 'all') || (Array.isArray(a) && Array.isArray(b)
    && a.every((id) => b.includes(id)) && b.every((id) => a.includes(id)));
}

export const opensFloor = (message: Message) => message.threadable ?? message.from.kind === 'member';
export const floorOf = (message: Message): string | undefined => message.thread ?? (opensFloor(message) ? message.id : undefined);
export const floorExcerpt = (message?: Message) => {
  const clean = message ? messageGist(message).replace(/\s+/g, ' ') : '';
  const chars = [...clean];
  return chars.length > 16 ? `${chars.slice(0, 16).join('')}…` : clean || '原楼';
};

export type SendInput = Pick<Message, 'visibility' | 'threadable'> & {
  topicId: string; from: Sender; content: string; targets?: string[]; replyTo?: string;
  requireRecipient?: boolean;
  quote?: boolean; gather?: boolean; attachments?: readonly (string | PluginMemberAttachment)[]; sourceIds?: string[]; fromTopic?: string; fromThread?: string; summary?: string; parts?: Part[];
};
export type SendOptions = { recordChange?: (message: Message) => void };
export type NewTopicSend = Pick<SendInput, 'from' | 'fromTopic' | 'content' | 'targets' | 'visibility' | 'requireRecipient'>;
export type RecipientTopic = Pick<Topic, 'members' | 'defaultMember'>;
export type MessageReceiver = NonNullable<PluginMemberRegistration['receive']>;
export type DeliveryGrant = { credential: string; topicId: string; messageId: string; memberId: string; replyId: string };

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
   * `replyTo`: a message visible to the sender in the destination topic. The reply joins its floor.
   * On a hand-off, the root bounds the audience. Omit `replyTo` to start a new main-line message.
   * `quote` keeps a citation on the main line. `gather` asks for a single completion once all clients finish.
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
  /** Waiting for delivery, including deferred items, excluding live inputs and failed/canceled attempts awaiting retry. */
  unread(topicId: string): Unread[];
  /** Channel browsing counts since the viewer's cursor, independent of addressed receipts. */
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
  /** All unsettled addressed receipts, including in-flight, failed, canceled and currently ineligible inputs. */
  pending(filter: { topicId?: string; memberId?: string }): Pick<Unread, 'messageId' | 'memberId'>[];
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
   * Explicitly settle a receipt (for example, a card answer) or all outstanding receipts.
   * This does not add to a live turn's delivery list. Looking up a message alone does not settle it.
   */
  markRead(topicId: string, memberId: string, messageId?: string | string[]): number;
  /** The member looked these up in its running turn without answering them. Those still waiting for it, on the same floor
   * and in the turn's visibility, deepen the turn as a hand-over would; they stay waiting. Handled ones do not count. */
  markSeen(topicId: string, memberId: string, messageIds: readonly string[]): void;
  /** Defer extra/appended messages in the current running turn until after this turn finishes. */
  defer(topicId: string, memberId: string, messageIds: string[]): { deferred: string[]; remaining: number };
}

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
  /** Addressed inputs in channel order followed by the selected public background. */
  messages: Message[];
  /**
   * The ids among `messages` that this batch hands to the member: what it is to deal with now. The rest is context.
   * `Message.to` is not the same thing: a revision can add recipients to a message that was said before.
   */
  addressed: string[];
  /** Other members actually executing in this topic, with only anchors the turn is allowed to cite. */
  running?: Pick<LiveTurn, 'memberId' | 'replyTo'>[];
  /** Selected paths in newest-activity order. Presentation never decides which work is settled. */
  trees?: { anchor?: string; ids: string[] }[];
  /** Related context shown in full, never a receipt or an attachment grant. */
  full?: ReadonlySet<string>;
  /** Visible unread nodes omitted by the projection. Omitted requests remain pending. */
  skipped?: { count: number; from: number; to: number; addressed?: number };
  /** Some addressed item in this delivery needs an independent reply away from the default position. */
  crossFloor?: boolean;
  /** True when this input joins a turn that is already running. */
  append: boolean;
  /** System instruction before the messages being replayed. */
  note?: string;
}

declare module '../runtime/runtime.ts' {
  interface Services {
    /** Optional synchronous projection of the code-point cost of a message block. */
    turnBlocks: (topicId: string, member: Member, scope: Message['visibility'], count: number) =>
      (message: Message, kind: import('./a2a-window.ts').BlockKind, lookup?: string) => number;
    a2a: A2A;
  }
  interface Events {
    'channel.updated': { topicId: string; ownerUnread: number; silentHandled?: string[] };
    /**
     * The owner said this: in the console (`channel.send`), a fact only a person's own request can produce, or through
     * a plugin channel declared as the owner's own (`via`, its member id), which checked the platform sender.
     * `answered` is the message it replies to directly, as sent (not a quote, not a floor it was put in). A channel
     * may add the binding it came through, the platform event id and the platform's own time.
     */
    'owner.said': { message: Message; answered?: string; via?: string; binding?: string; event?: string; at?: number };
    /** The owner's own channel confirmed the platform showed this message there (a card at version `rev`). */
    'owner.delivered': { via: string; message: string; at: number; binding?: string; rev?: number };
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

export type Row = Record<string, string | number | null>;

/** Key of the per-topic execution slot one member's turn occupies. */
export const pairKey = (topicId: string, memberId: string) => `${topicId}:${memberId}`;

export const independent = Symbol('independent replies');
export const textMessage = Symbol('current client text message');
/** Client messages that ran a tool: what they said is the process around it, not an answer. */
export const processMessages = Symbol('client messages that ran tools');
export const configuredModel = Symbol('configured model');
export const replyVisibility = Symbol('reply visibility');
export const priorReply = Symbol('prior reply');
export const revisedReply = Symbol('revised reply');
export const deferred = Symbol('deferred messages');
export const stopReason = Symbol('stop reason');
export type TextMessage = { id: string | undefined; start: number; prefix?: string };
export type RunningTurn = Omit<LiveTurn, 'priorParts'> & {
  [independent]: { posted: TurnReply[]; claimed: Set<string>; outsideRead: Set<string> };
  [textMessage]?: TextMessage;
  [processMessages]: Set<string>;
  [configuredModel]?: string;
  [replyVisibility]: Message['visibility'];
  [priorReply]?: Message;
  [revisedReply]?: true;
  [deferred]: Set<string>;
  [stopReason]?: string;
};

/** What delivery decides for one settling reply: who it calls, at what depth, and what was blocked. */
export type ReplyRelay = {
  to: string[];
  tooDeep: boolean;
  depth: number;
  authority: string | null;
  canRelay: boolean;
  intended: string[];
  previous: Message | undefined;
  visibility: Message['visibility'];
};

/** Delivery-side concerns the turn kernel delegates so that execution never touches routing state. */
export interface TurnKernelHooks {
  resolveReplyRelay(live: RunningTurn, input: {
    outcome: 'completed' | 'failed' | 'canceled';
    text: string;
    fullyClaimed: boolean;
    visibility: Message['visibility'];
    previous: Message | undefined;
  }): ReplyRelay;
  onReplyClosed(live: RunningTurn, message: Message, relay: ReplyRelay): void;
  onReplyTooDeep(live: RunningTurn, visibility: Message['visibility']): void;
  onChannelUpdated(topicId: string): void;
  silentHandledForOwner(read: readonly string[]): string[];
  onTurnIdle(topicId: string): void;
  /**
   * Runs inside the closing transaction, before `turn.ended`: write what the attempt settled. `settled` is the
   * default reply's share on success and empty otherwise; exact independent replies settled when they were posted.
   */
  onTurnSettled(live: RunningTurn, outcome: 'completed' | 'failed' | 'canceled', settled: readonly string[]): void;
  isHeld(): boolean;
  canAcceptSelfTurn(topicId: string, memberId: string): boolean;
  canFollowUp(topicId: string, memberId: string): boolean;
  worksIn(topicId: string, memberId: string): boolean;
}
