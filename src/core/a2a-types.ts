import type { Disposer } from '../runtime/runtime.ts';
import { STAMP_OWNER, createPartsList, type PartsList, type PromptPart, type StampableContext } from '../sdk/hooks.ts';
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

/** How the last attempt to hand an addressed message to a member ended without it being read: retried in place, not redelivered. */
export interface StalledInput {
  state: 'failed' | 'canceled';
  /** The reply of that attempt. */
  replyId: string;
}

/** An addressed input its member has not settled. */
export type Receipt = { topicId: string; messageId: string; memberId: string; failed?: StalledInput | { state: 'failed'; error: string } };

/** What a running turn has been handed and has read so far: the part of a LiveTurn that moves as messages arrive. */
export type LiveCursors = Pick<LiveTurn, 'messageId' | 'turnId' | 'delivered' | 'read' | 'unclaimed'>;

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
  modelMismatch?: string;
  prior?: PriorBaseline;
  followUpOf?: string;
};

export interface TurnRecord {
  id: string;
  topicId: string;
  memberId: string;
  status: 'running' | 'completed' | 'failed' | 'canceled';
  origin: 'host' | 'self';
  replyId: string;
  /** The model recorded at execution time, when the adapter could identify it. */
  model: string | null;
  /** The configured model for this attempt, present when it differs from the reported model. */
  modelMismatch?: string;
  usage: Usage | null;
  error: string | null;
  /** Set when the adapter reported that this attempt's client session cannot continue. */
  failure?: TurnFailure;
  depth: number;
  startedAt: number;
  endedAt: number | null;
  dispatchedAt: number | null;
  sessionId: string | null;
  /** The previous host stopped this attempt before settlement. */
  interrupted?: true;
  followUpOf?: string;
  /** Compact summary populated by summary reads without loading disk traces. */
  preview?: TurnPreview;
  /** What this attempt produced, independent of the reply's accumulated content. */
  trace?: TurnTrace;
}

export type TurnSummary = Pick<TurnRecord, 'id' | 'replyId' | 'status' | 'startedAt' | 'endedAt' | 'error' | 'sessionId'>;
export type SettledUsage = Pick<TurnRecord, 'id' | 'topicId' | 'memberId' | 'sessionId' | 'model' | 'usage' | 'status' | 'failure' | 'replyId' | 'startedAt' | 'modelMismatch'> & {
  endedAt: number; client: string | null;
};

export function turnPreview({ trace, preview, ...turn }: TurnRecord, detail = false) {
  const compact = preview ?? (trace ? { content: textOf(trace.parts).slice(0, 120), steps: stepSummary(trace.parts) } : undefined);
  return {
    ...turn,
    ...(detail ? { trace } : compact ? { preview: compact } : {}),
  };
}

/** How long the start of a step's text stays in a list read (briefSteps): longer than any list row shows. */
const BRIEF_CHARS = 240;
/**
 * A turn as the trajectory list shows it: every step is kept, but its text, thinking and tool input only to their
 * start and the tool output not at all (marked trimmed). Opening a step reads that turn in full.
 */
export function briefSteps<T extends object>(turn: T): T {
  if (!('trace' in turn) || !turn.trace) return turn;
  const trace = turn.trace as TurnTrace;
  const cut = (text: string | undefined) => (text && text.length > BRIEF_CHARS ? text.slice(0, BRIEF_CHARS) : text);
  const parts = trace.parts.map((part): Part => {
    if (part.type === 'text' || part.type === 'thinking') {
      return part.text.length > BRIEF_CHARS ? { ...part, text: cut(part.text)!, trimmed: true } as Part : part;
    }
    if (part.type === 'tool') {
      if (!part.output && (part.input?.length ?? 0) <= BRIEF_CHARS) return part;
      const { output: _output, ...rest } = part;
      return { ...rest, input: cut(part.input), trimmed: true } as Part;
    }
    return part;
  });
  return { ...turn, trace: { ...trace, parts } };
}

export interface TurnFilters {
  turnId?: string;
  memberId?: string;
  sessionId?: string;
  withoutSession?: boolean;
  limit?: number;
  /** Only turns that started before this one (the next page of a list read newest first). */
  before?: string;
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
export type PreparedInput = { text: string; parts?: readonly PromptPart[]; attachmentPaths?: string[] };
export type OpenTurnOptions = Pick<LiveTurn, 'replyTo' | 'thread'> & Pick<Message, 'visibility'> & {
  turnId?: string; client?: string; previous?: PriorAttempt; followUpOf?: string;
  /** `false` runs the turn without creating a local channel reply slot (`reply_id = ''`). */
  reply?: false;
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

export type SendInput = Pick<Message, 'visibility' | 'threadable' | 'source'> & {
  id?: string;
  topicId: string; from: Sender; content: string; targets?: string[]; replyTo?: string;
  requireRecipient?: boolean;
  quote?: boolean; gather?: boolean; attachments?: readonly (string | PluginMemberAttachment)[]; sourceIds?: string[]; fromTopic?: string; fromThread?: string; summary?: string; parts?: Part[];
};
export type PostInput = Pick<SendInput, 'topicId' | 'content' | 'replyTo' | 'targets' | 'gather' | 'fromTopic' | 'fromThread' | 'summary' | 'sourceIds' | 'requireRecipient'> & {
  /** The owner or a local agent, by id. */
  from: string;
};
export interface PostResult {
  /** Present once recorded in the destination topic; omitted while awaiting approval (`waiting: true`). */
  message?: Message;
  targets: string[];
  /** Present when the destination host requires approval before posting. */
  waiting?: true;
  /** Present when `entry` routed the send to an external resolver rather than this host's local channel. */
  remote?: true;
}
export type SendOptions = { recordChange?: (message: Message) => void };
export type NewTopicSend = Pick<SendInput, 'from' | 'fromTopic' | 'content' | 'targets' | 'visibility' | 'requireRecipient'>;
export type RecipientTopic = Pick<Topic, 'members' | 'routing'> & Partial<Pick<Topic, 'id'>>;
export type MessageReceiver = NonNullable<PluginMemberRegistration['receive']>;
export type DeliveryGrant = { credential: string; topicId: string; messageId: string; memberId: string; replyId: string };

/** The single way in for every input, and the only place that decides who gets what and when. */
export interface ParticipantSessionTurns {
  sessionId: string | null;
  turnCount: number;
  firstAt: number;
  lastAt: number;
}

/** A turn as the visibility rule reads it: its executor, its reply, and (when it has none stored) what it was handed. */
export interface TurnRef { id: string; memberId: string; replyId: string; inputs?: string[] }

export interface ParticipantTurnHistory {
  memberId: string;
  latest: TurnSummary;
  usage: Usage | null;
  sessions: ParticipantSessionTurns[];
}

export interface A2A extends HandoffConsumer {
  /**
   * What an agent says is one hand-over deeper than what it answers, or than its turn without `replyTo`.
   * When `a2a.maxDepth` is positive, sending to an agent past that limit throws with the reason; `0` means unlimited.
   * A person can still be asked.
   *
   * `fromTopic`: the topic a member or a person says this in. When that is another topic, it hands the work to this one:
   * with no names, a reply goes to the sender of the message it answers; a new floor goes to the member the topic is
   * fixed to, else the global default, then the sender itself there (members must name the recipient of a new floor).
   * The topic it was said from gets a brief receipt. `summary` supplies the words for that receipt. The receipt goes
   * on the floor `fromThread` heads there; without one, omitting `replyTo` opens a new main-line floor linked back to
   * the originating floor, while providing `replyTo` keeps the receipt on the member's running turn, else the main line.
   *
   * `replyTo`: a message visible to the sender in the destination topic. The reply joins its floor.
   * On a hand-off, the root bounds the audience. Omit `replyTo` to start a new main-line message.
   * `quote` keeps a citation on the main line. `gather` asks for a single completion once all clients finish.
   *
   * `source`: the entry surface, set by the trusted in-process caller. It does not change the sender's identity.
   * `parts`: structured content such as a card or an external excerpt. Excerpts carry their own original text.
   * Plugin members use explicit targets. Identities declared as conversation input share the
   * person's recipient fallback when their target list is empty.
   */
  send(input: SendInput, options?: SendOptions): { message: Message; targets: string[] };
  /** Called by a registered plugin member handle. Destination and sender are taken from the grant. */
  replyToDelivery(sender: PluginMember['sender'], credential: string, content: string, targets?: PluginMemberReply['targets'], attachments?: PluginMemberReply['attachments']): Message;
  checkTargets(topicId: string, targets: string[]): void;
  /**
   * Who takes an unnamed handoff into a topic. A fixed topic: its fixed member when eligible (none when fixed to the channel),
   * else the optional fallback, never the global default. Otherwise the global default, the optional fallback, or the sole
   * eligible member when no global default is set.
   */
  handoffRecipient(topic: string | RecipientTopic, opts?: { fallback?: string; visibility?: Message['visibility']; kind?: Member['kind'] }): string | undefined;
  /** Check the first, unquoted hand-off before creating a topic; `lead` takes it when it names nobody. */
  checkNewTopicSend(input: NewTopicSend, lead?: string): void;
  /** Would this member be woken in this topic: a topic can say who works in it, and then only those are. A person is never kept out. */
  worksIn(topicId: string, memberId: string): boolean;
  /** The members the owner talked to here, most recent first. */
  recentContacts(topicId: string): Iterable<string>;
  /** Waiting for delivery, including deferred items, excluding live inputs and failed/canceled attempts awaiting retry. */
  unread(topicId: string): Unread[];
  /** Channel browsing counts since the viewer's cursor, independent of addressed receipts. */
  unreadCount(topicId: string, memberId: string): number;
  unreadCounts(memberId: string): Map<string, number>;
  /** Running turns, of every topic when none is named; with a viewer, only those whose reply the viewer can see (what every view of "at work" shows them). */
  live(topicId?: string, opts?: { viewer?: string }): LiveTurn[];
  /** Per-attempt facts, newest first, without prompt text or trace payloads. */
  turnSummaries(topicId: string): Iterable<{ memberId: string; turn: TurnSummary; usage: Usage | null }>;
  /** Aggregated per-member session counts, latest turn and latest usage for the active session. */
  participantTurnHistory(
    topicId: string,
    /** With a viewer, only the turns that viewer can see, by the same rule as the turn history. */
    opts?: { currentSessions?: ReadonlyMap<string, string | null>; liveTurns?: ReadonlyMap<string, string>; viewer?: string },
  ): ParticipantTurnHistory[];
  /** The last attempt this member was handed the input in, when that attempt failed or was canceled: retry it there. */
  failedAttempt(topicId: string, memberId: string, messageId: string): TurnSummary | undefined;
  /** One final bill per ended attempt in the half-open interval, without content or trace payloads. */
  settledUsage(from: number, until: number): Iterable<SettledUsage>;
  /** Narrow, cooperative batches from a single read snapshot; no diagnostic metadata. */
  usageBatches(from: number, until: number): AsyncIterable<ReadonlyArray<Pick<SettledUsage, 'id' | 'topicId' | 'memberId' | 'sessionId' | 'model' | 'endedAt' | 'usage' | 'client'>>>;
  /** The most recent actual model reported by this member's turns, if any. */
  lastModel(memberId: string): { model: string; turnId: string; at: number } | null;
  /** The actual model reported for one turn, if any. */
  turnModel(turnId: string): string | null;
  /**
   * All unsettled addressed receipts, including in-flight, failed, canceled and currently ineligible inputs. `failed`:
   * the last attempt with it failed or was canceled, so it waits for a retry instead of the next delivery.
   */
  pending(filter: { topicId?: string; memberId?: string }): Receipt[];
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
  /** Interrupt the member's turn so that it reads what waits for it now. */
  readNow(topicId: string, memberId: string): Promise<void>;
  /** Interrupt the member's turn; with `force`, end its instance. Without `memberId`, every running turn in the topic. */
  stop(topicId: string, memberId?: string, opts?: { force?: boolean; expectedTurnId?: string; reason?: string }): Promise<void>;
  /**
   * Run one agent turn in `topicId` without creating a local channel reply slot (`reply_id = ''`).
   * `text` is requested once when the turn starts; returning empty/undefined cancels before dispatch.
   * Execution trace and usage are recorded in `a2a_turns` and the result is delivered through `Phase.TURN_ENDED`.
   * Refused while the member is busy in that topic or delivery is held.
   */
  runTurn(input: { topicId: string; memberId: string; text: () => Promise<string | undefined> }): { turnId: string };
  /**
   * Speak in any topic (local or externally resolved) as the owner or a local agent.
   * Enforces sender authorization, restricted-turn isolation, target validation, and local source receipts.
   */
  post(input: PostInput): Promise<PostResult>;
  /** Retry a failed or canceled reply in place, waiting if the member is busy here. */
  retry(topicId: string, replyId: string, turnId: string): RetryResult;
  queuedRetries(topicId: string, viewerId: string): QueuedRetry[];
  /** Supply the planned restart receipt for these interrupted turns. */
  claimInterrupted(pairs: { topicId: string; memberId: string; turnId?: string }[], notice: (turn: InterruptedTurn) => RecoveryNotice): InterruptedTurn[];
  /** Persist a change to the structured content of this exact reply while its turn is running. */
  reviseReply(topicId: string, memberId: string, turnId: string, revise: (parts: readonly Part[]) => Part[]): Message | undefined;
  turns(topicId: string, opts?: number | TurnFilters): TurnRecord[];
  withReplyModels<T extends Message>(messages: T[]): (T & { model?: string; modelMismatch?: string })[];
  /** Hydrate a single visible message with full execution parts loaded on demand from turn traces. */
  withReplyDetail(message: Message): Message;
  /**
   * Explicitly settle a receipt (for example, a card answer) or all outstanding receipts.
   * This does not add to a live turn's delivery list. Looking up a message alone does not settle it.
   */
  markRead(topicId: string, memberId: string, messageId?: string | string[]): number;
  /**
   * Settle, of these inputs, those that still wait for the member because of this failed attempt (its last attempt with
   * them, not postponed). The work was handled elsewhere, so no turn is touched. Returns the settled ids.
   */
  settleFailed(topicId: string, memberId: string, turnId: string, messageIds: readonly string[]): string[];
  /** The member looked these up in its running turn without answering them. Those still waiting for it, on the same floor
   * and in the turn's visibility, deepen the turn as a hand-over would; they stay waiting. Handled ones do not count. */
  markSeen(topicId: string, memberId: string, messageIds: readonly string[]): void;
  /** Defer extra/appended messages in the current running turn until after this turn finishes. */
  defer(topicId: string, memberId: string, messageIds: string[]): { deferred: string[]; remaining: number; outside: number };
  /** Register a post-turn continuation / failure-routing handler (returns a Disposer for `ctx.effect`). */
  registerTurnContinuation(handler: TurnContinuation): Disposer;
  /** Notify delivery that a registered continuation changed or settled for `topicId` so waits re-evaluate. */
  notifyTurnContinuation(topicId: string): void;
}

/** Failure-routing context handed synchronously to `TurnContinuation.takeOverFailure` before `closeReply`. */
export interface TurnFailureTakeOver {
  readonly topicId: string;
  readonly memberId: string;
  readonly replyId: string;
  readonly turnId: string;
  readonly error: string | null;
  readonly depth: number;
  readonly visibility: Message['visibility'];
  /** Non-gather recipients core would otherwise back-deliver this failed reply to. */
  readonly defaultRecipients: readonly string[];
}

/** Generic post-turn continuation / failure-routing handler registered via `a2a.registerTurnContinuation`. */
export interface TurnContinuation {
  /**
   * Synchronously claim failure routing before `messages.closeReply` on a failed non-followUp turn.
   * Return `true` only after the handler has persisted its own ownership; core skips default back-delivery
   * (`to = []`) while still committing the failed reply once.
   */
  takeOverFailure?(context: TurnFailureTakeOver): boolean;
  /** Whether this handler still has an active continuation in flight for `turn` (not yet final). */
  isContinuing(turn: Pick<TurnRecord, 'id' | 'topicId' | 'memberId' | 'replyId' | 'status'>): boolean;
}

export interface TurnClue {
  readonly heading: string;
  readonly lines: readonly string[];
  included?(count: number): void;
}

/** Shared context across `turn.init` and `turn.context`. */
export interface TurnContext {
  readonly topicId: string;
  readonly topic: Topic;
  /** The turn this input is composed for. */
  readonly turnId: string;
  readonly member: Member;
  /** True on the first turn a session has here (a new session, or one adopted from outside). */
  readonly opening: boolean;
  /** Present only while composing after an instance start succeeded. */
  readonly refreshed?: SessionRefresh;
  /** The message that woke the member, when there is one. */
  readonly trigger?: Message;
  /** Where the turn's default reply will appear. */
  readonly reply?: Pick<LiveTurn, 'replyTo' | 'thread'> & { visibility?: Message['visibility'] };
  /** Addressed inputs in channel order followed by the selected public background. */
  readonly messages: readonly Message[];
  /**
   * The ids among `messages` that this batch hands to the member: what it is to deal with now. The rest is context.
   * `Message.to` is not the same thing: a revision can add recipients to a message that was said before.
   */
  readonly addressed: readonly string[];
  /** Other members actually executing in this topic, with only anchors the turn is allowed to cite. */
  readonly running: readonly Pick<LiveTurn, 'memberId' | 'replyTo'>[];
  /** Unused Unicode code points after projecting the initial delivery, for optional context. */
  readonly remainingBudget?: number;
  /** Selected paths in newest-activity order. Presentation never decides which work is settled. */
  readonly trees?: readonly { anchor?: string; ids: string[] }[];
  /** Related context shown in full, never a receipt or an attachment grant. */
  readonly full?: ReadonlySet<string>;
  /** Visible unread nodes omitted by the projection. Omitted requests remain pending. */
  readonly skipped?: { count: number; from: number; to: number; addressed?: number };
  /** Addressed message ids in this batch settled by the turn's default reply unless claimed or deferred. */
  readonly defaultRead?: readonly string[];
  /** Some addressed item in this delivery needs an independent reply away from the default position. */
  readonly crossFloor?: boolean;
  /** True when this input joins a turn that is already running. */
  readonly append: boolean;
  /** System instruction before the messages being replayed. */
  readonly note?: string;
  /** Ordered prompt fragments assembled during `turn.init` (joined by consumer on send). */
  readonly input: PartsList;
  /** Optional structured clues contributed during `turn.context` within `remainingBudget`. */
  readonly clues: readonly TurnClue[];
  addClue(clue: TurnClue): void;
}

export type TurnContextInput = Omit<TurnContext, 'topic' | 'opening' | 'running' | 'input' | 'clues' | 'addClue'> & {
  topic?: Topic;
  opening?: boolean;
  running?: readonly Pick<LiveTurn, 'memberId' | 'replyTo'>[];
};

export function createTurnContext(input: TurnContextInput & { topic: Topic }): TurnContext & StampableContext {
  const parts = createPartsList();
  const clues: TurnClue[] = [];
  return {
    topicId: input.topicId,
    topic: input.topic,
    turnId: input.turnId,
    member: input.member,
    opening: input.opening === true,
    ...(input.refreshed !== undefined ? { refreshed: input.refreshed } : {}),
    ...(input.trigger !== undefined ? { trigger: input.trigger } : {}),
    ...(input.reply !== undefined ? { reply: input.reply } : {}),
    messages: input.messages,
    addressed: input.addressed,
    running: input.running ?? [],
    ...(input.remainingBudget !== undefined ? { remainingBudget: input.remainingBudget } : {}),
    ...(input.trees !== undefined ? { trees: input.trees } : {}),
    ...(input.full !== undefined ? { full: input.full } : {}),
    ...(input.skipped !== undefined ? { skipped: input.skipped } : {}),
    ...(input.defaultRead !== undefined ? { defaultRead: input.defaultRead } : {}),
    ...(input.crossFloor !== undefined ? { crossFloor: input.crossFloor } : {}),
    append: input.append,
    ...(input.note !== undefined ? { note: input.note } : {}),
    input: parts,
    get clues() { return clues; },
    addClue(clue) { clues.push(clue); },
    [STAMP_OWNER](plugin: string) {
      parts[STAMP_OWNER](plugin);
    },
  };
}

/** Lightweight dispatch notification context for `turn.dispatched`. */
export interface TurnDispatchedContext {
  readonly topicId: string;
  readonly memberId: string;
  readonly turnId: string;
  readonly dispatchedAt: number;
}

/**
 * Unified `afterCompletion` context for `turn.ended`.
 * Carries frozen read-only snapshots of the prompt parts actually sent (`systemPromptParts`, `inputParts`)
 * plus explicit synchronous `followUp(text)`.
 */
export interface TurnEndContext {
  readonly turn: TurnRecord;
  readonly message?: Message;
  readonly discardedReplyId?: string;
  /** Immutable snapshot of `session.init` parts sent for the session this turn ran on (empty if unopened). */
  readonly systemPromptParts: readonly PromptPart[];
  /** Immutable snapshot of `turn.init` parts assembled for this turn (empty if none). */
  readonly inputParts: readonly PromptPart[];
  /**
   * Reserve one same-floor follow-up turn synchronously during `turn.ended` (e.g. `turn-budget` cleanup turn).
   * Succeeds only synchronously during `emitPhase('turn.ended')` on a non-followUp canceled turn when host is available;
   * returns `false` if called asynchronously or already reserved.
   */
  followUp(text: string): boolean;
}

declare module '../runtime/runtime.ts' {
  interface Services {
    a2a: A2A;
  }
  interface Events {
    'channel.updated': { topicId: string; ownerUnread: number };
    /** A retry was accepted for a reply whose failed or canceled turn is still current. */
    'turn.retryQueued': RetryRequest;
    'a2a.holdChanged': { held: boolean };
    'turn.started': { turn: LiveTurn };
    /** The last synchronous changes to a processing reply before it is settled. */
    'turn.closing': { turn: LiveTurn };
  }
  interface PipelinePhases {
    /** Ordered text fragments for one turn's input; joined in order on send. */
    'turn.init': TurnContext;
    /** Optional whole lines, placed and charged by the prompt's `turn.init` hook. */
    'turn.context': TurnContext;
  }
  interface EventPhases {
    'turn.dispatched': TurnDispatchedContext;
    'turn.ended': TurnEndContext;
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
export const turnInputParts = Symbol('turn input parts');
export const turnSessionParts = Symbol('turn session prompt parts');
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
  [turnInputParts]: readonly PromptPart[];
  [turnSessionParts]?: readonly PromptPart[];
};

/** What delivery decides for one settling reply: who it calls, at what depth, and what was blocked. */
export type ReplyRelay = {
  note?: string;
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
  takeOverFailure(live: RunningTurn, input: { error: string | null; relay: ReplyRelay }): boolean;
  onReplyClosed(live: RunningTurn, message: Message, relay: ReplyRelay): void;
  onReplyTooDeep(live: RunningTurn, visibility: Message['visibility']): void;
  onChannelUpdated(topicId: string): void;
  onTurnIdle(topicId: string, opts?: { canceledMemberId?: string }): void;
  /**
   * Runs inside the closing transaction, before `turn.ended`: write what the attempt settled. `settled` is the
   * default reply's share on success and empty otherwise; exact independent replies settled when they were posted.
   */
  onTurnSettled(live: RunningTurn, outcome: 'completed' | 'failed' | 'canceled', settled: readonly string[]): void;
  /** Runs synchronously right after `emitPhase('turn.ended')` for a2a's own internal settlement updates. */
  onTurnEnded(turn: TurnRecord): void;
  isHeld(): boolean;
  canAcceptSelfTurn(topicId: string, memberId: string): boolean;
  canFollowUp(topicId: string, memberId: string): boolean;
  worksIn(topicId: string, memberId: string): boolean;
}
