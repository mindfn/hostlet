import { address, hasContent, ljoin, ltext, OWNER_ID, visibleTo } from 'hostlet/sdk';
import type { Ctx, Message, Sender, Topic, TurnSummary } from 'hostlet/sdk';
import type { Plan } from './index.ts';
import { planRefs } from './dependencies.ts';

export const activityKinds = ['advancing', 'recovering', 'waiting', 'stalled', 'blocked'] as const;
export const activityReasons = ['turn', 'unread', 'background', 'retry', 'recovery', 'silent', 'idle', 'reply', 'unstarted', 'declared', 'failure', 'unavailable'] as const;

export interface PlanSignals {
  assignee?: string;
  ready?: true;
  due?: true;
  activity?: {
    kind: typeof activityKinds[number];
    reason: typeof activityReasons[number];
    detail?: string;
  };
  lastWorkAt?: number;
  /** Whom the assignee's latest reply on this plan waits for, while nobody has answered it. */
  waitingOn?: string;
}

interface Observation {
  signals: PlanSignals;
  nextAt?: number;
  alert?: 'due' | 'stalled' | 'blocked' | 'waiting';
  reminder?: Reminder;
  answered?: PlanAnswer;
  /** A suspended plan whose resumeAt has arrived. */
  resume?: true;
  /** A declared wait whose expected recovery time has arrived. */
  waitDue?: true;
  /** True when the plan's latest turn ended in failure (the only state affected by recovery.changed). */
  failedTurn?: true;
}

type ReminderPlace = { topicId: string; fromThread?: string; visibility?: Message['visibility'] };
export type Reminder = ReminderPlace & { targets: string[]; content: string };
type MessageHead = Pick<Message, 'id' | 'seq' | 'from' | 'to' | 'replyTo' | 'thread' | 'content' | 'status' | 'createdAt'>;
type PlanAnswer = Pick<Message, 'topicId' | 'id' | 'from' | 'createdAt'>;

const noticeKey = 'plans.attention';
const day = 24 * 60 * 60_000;
const isoDateTime = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}|$)/;

export function parseIsoTime(value?: string): number | undefined {
  if (!value || !isoDateTime.test(value)) return undefined;
  const at = Date.parse(value);
  return Number.isFinite(at) ? at : undefined;
}

const noticePacks = {
  zh: { title: '{count} 条规划需要关注', due: '已到期', stalled: '停滞：无人推进', blocked: '受阻',
    ownerWait: '等你处理：{why}', waiting: '等 {name}：{why}', nudge: '@{handle} 请跟进 {plan}。\n{why}',
    idleNudge: '停滞：无人推进。请继续工作、声明卡点，或更新规划状态。', inferred: '推断：等 {name} 回应。',
    request: '原交办', resumeDue: '@{handle} 已到预定恢复时间，暂挂已自动解除。请继续跟进 {plan}。',
    waitReturn: '@{handle} 等 {name} 处理 {plan} 已到期（{why}），但对方当前仍不可用，已交还你继续推进或转派。' },
  en: { title: '{count} plans need attention', due: 'Due', stalled: 'Stalled: no work in progress', blocked: 'Blocked',
    ownerWait: 'Waiting for you: {why}', waiting: 'Waiting for {name}: {why}', nudge: '@{handle} Please follow up on {plan}.\n{why}',
    idleNudge: 'Stalled: no work in progress. Resume work, declare a blocker, or update the plan status.', inferred: 'Inferred: waiting for {name}.',
    request: 'Original handoff', resumeDue: '@{handle} Scheduled hold time reached; the hold has been lifted automatically. Please continue {plan}.',
    waitReturn: '@{handle} The wait on {name} for {plan} is due ({why}), but they are still unavailable. Returned to you to continue or reassign.' },
};

function assignmentMessageId(plan: Plan, where?: string): string | undefined {
  const prefix = address.topic(plan.at!) + '/';
  return where?.startsWith(prefix) ? where.slice(prefix.length) : undefined;
}

export const waitRequest = (plan: Plan) => plan.waiting ? plan.trail.findLast((step) => step.what === 'waiting')?.where : undefined;

export const requestTopic = (where?: string) => where?.split('/')[0]?.slice('chat-'.length);

type TopicLookup = { get(id: string): Topic | undefined };

export const topicArchived = (topic: Topic | undefined): boolean => !!topic && topic.archivedAt !== null;

/** Whether a plan is silenced by archiving: either its home topic or its assigned work topic is archived. */
export const planArchived = (topics: TopicLookup, home: Topic, plan: Pick<Plan, 'at'>): boolean =>
  home.archivedAt !== null || (!!plan.at && topicArchived(topics.get(plan.at)));

/** Whether a plan's automatic start target topic (an existing topic or a new subtopic's parent) is archived. */
export const dispatchTargetArchived = (topics: TopicLookup, home: Topic, dispatch?: Plan['dispatch']): boolean => {
  if (!dispatch) return false;
  const targetId = dispatch.mode === 'existing' ? dispatch.topic : (dispatch.parent ?? home.id);
  return !!targetId && topicArchived(topics.get(targetId));
};

export function sharedVisibility(scopes: Message['visibility'][]): Message['visibility'] {
  if (scopes.includes('shadow')) return 'shadow';
  return scopes.find((scope): scope is string[] => Array.isArray(scope))?.filter((id) => scopes.every((scope) => visibleTo(scope, id)));
}

// A handoff can move from a room with named participants to a wider room.
export function topicAudience(runtime: Ctx['runtime'], topicId: string): string[] | undefined {
  const only = runtime.get('topics').get(topicId)?.members;
  return only?.length ? [...new Set([...only, ...runtime.get('members').list().filter((m) => m.kind === 'person').map((m) => m.id)])] : undefined;
}

/** Locate the actual request with the recipient's access. A missing or private origin never becomes a public nudge. */
export function reminderPlace(runtime: Ctx['runtime'], plan: Plan, recipient: string): ReminderPlace | undefined {
  const topics = runtime.get('topics'), a2a = runtime.get('a2a');
  const allowed = (id: string) => {
    const topic = topics.get(id);
    return topic?.archivedAt === null && topic.deletedAt === null && a2a.worksIn(id, recipient);
  };
  if (!plan.at || !allowed(plan.at)) return;
  const started = plan.trail.findLast((step) => step.what === 'started')?.where;
  const assignment = assignmentMessageId(plan, started) ? started : undefined;
  const where = waitRequest(plan) ?? assignment;
  if (!where) return { topicId: plan.at };
  const history = runtime.get('messages').forMember(recipient);
  const source = history.get(where.split('/')[1]!);
  if (!source || where !== address.message(source.topicId, source.id) || !allowed(source.topicId)) return;
  const head = source.thread ? history.get(source.thread) : source;
  if (!head || head.topicId !== source.topicId) return;
  const assignmentMessage = assignment && assignment !== where ? history.get(assignment.split('/')[1]!) : source;
  if (!assignmentMessage) return;
  // A public question may refer to a restricted assignment, or a restricted question may be inside a public floor.
  const scopes = [assignmentMessage.visibility, head.visibility, source.visibility];
  if (plan.at !== source.topicId) scopes.push(topicAudience(runtime, plan.at), topicAudience(runtime, source.topicId));
  const visibility = sharedVisibility(scopes);
  return { topicId: source.topicId, fromThread: head.id, ...(visibility && { visibility }) };
}

export function planNudge(runtime: Ctx['runtime'], plan: Plan, recipient: { id: string; handle: string }, why: string, place: ReminderPlace): Reminder {
  const i18n = runtime.get('i18n'), request = waitRequest(plan);
  const text = i18n.render(ltext('plansAttention.nudge', { handle: recipient.handle, plan: '#' + address.item('plans', plan.id), why }));
  const content = request ? text + '\n[' + i18n.render(ltext('plansAttention.request')) + '](#' + request + ')' : text;
  return { ...place, targets: [recipient.id], content };
}

export function assigneeOf(runtime: Ctx['runtime'], plan: Plan): string | undefined {
  if (plan.state !== 'doing') return undefined;
  const step = plan.trail.findLast(({ what }) => what === 'started');
  if (!step || step.assignee) return step?.assignee;
  const messages = runtime.get('messages'), members = runtime.get('members');
  const id = assignmentMessageId(plan, step.where);
  const handoff = id && messages.get(id, { includeDeleted: true });
  // Existing plans already carry the delivery address, or the member that started the work here.
  const agent = (id: string) => id !== OWNER_ID && members.get(id)?.kind !== 'person';
  return (handoff && handoff.to.find(agent)) || (agent(step.by) ? step.by : undefined);
}

/** The handoff's floor, explicit plan references, and the time of an assignment without a handoff message. */
export function assignmentContext(plan: Plan, assignee: string | undefined, getMessage: (id: string) => Message | undefined) {
  const step = plan.trail.findLast(({ what }) => what === 'started');
  const since = step?.at ?? plan.trail[0]!.at;
  const anchor = assignmentMessageId(plan, step?.where);
  const floor = anchor ? getMessage(anchor)?.thread ?? anchor : undefined;
  const on = (message: Pick<Message, 'id' | 'thread' | 'content'>) => message.id === anchor || message.id === floor
    || floor !== undefined && message.thread === floor || planRefs(message.content).includes(plan.id);
  return {
    since, anchor, floor, on,
    unanchored: (at: number, memberId: string) => !anchor && assignee === memberId && at >= since,
    related(id?: string | null) {
      if (!id) return false;
      if (id === anchor || id === floor) return true;
      const message = getMessage(id);
      return !!message && on(message);
    },
  };
}

/**
 * The latest finished turn in the plan's work topic that counts as work on this plan, read through the viewer's
 * messages — what the viewer cannot see does not count. The board and the handoff point at the same progress. For a
 * plan not currently doing, the last started step's assignee stands in for the assignee.
 */
export function latestWork(
  runtime: Ctx['runtime'],
  plan: Plan,
  viewer: string,
  summariesOf?: (topicId: string) => Iterable<{ memberId: string; turn: TurnSummary }>,
): { memberId: string; turn: TurnSummary; reply: Message } | undefined {
  const a2a = runtime.get('a2a');
  const topicId = plan.at;
  if (!topicId) return undefined;
  const history = runtime.get('messages').forMember(viewer);
  const assignee = assigneeOf(runtime, plan) ?? plan.trail.findLast(({ what }) => what === 'started')?.assignee;
  const getMessage = (id: string) => history.get(id, { includeDeleted: true });
  const { since, unanchored, related } = assignmentContext(plan, assignee, getMessage);
  const reminderId = assignmentMessageId(plan, plan.reminder ?? undefined);
  const matchesMember = (memberId: string) => !assignee || assignee === memberId;
  for (const { memberId, turn } of summariesOf ? summariesOf(topicId) : a2a.turnSummaries(topicId)) {
    if (!matchesMember(memberId) || turn.endedAt === null) continue;
    if (turn.endedAt < since) {
      if (assignee) break;   // A member has one turn at a time in this topic.
      continue;
    }
    const reply = getMessage(turn.replyId);
    if (!reply) continue;
    const read = reply.read;
    const independent = read.some((id) => id !== reminderId && related(id));
    if (reminderId && (reply.replyTo === reminderId || read.includes(reminderId)) && !independent && turn.status !== 'failed') continue;
    // A failed flat answer has no settlement. Only its trigger identifies the failed reminder.
    const failedReminder = turn.status === 'failed' && reminderId && a2a.turns(topicId, { turnId: turn.id, summary: true })[0]?.trace?.delivered[0] === reminderId;
    if (!failedReminder && !related(turn.replyId) && !independent && !related(reply.replyTo) && !unanchored(turn.startedAt, memberId)) continue;
    if (turn.status === 'failed' && !history.get(turn.replyId)) continue;
    return { memberId, turn, reply };
  }
  return undefined;
}

export type PlanProgressReader = ((plan: Plan) => Observation) & {
  /** Release any open SQLite turn iterators created during this read. */
  close(): void;
};

/** One live read of the board. Reuse topic facts within this read, never store a derived condition in the book. */
export function planProgress(
  ctx: Ctx,
  plans: readonly Plan[],
  attentionMs: number,
  now = Date.now(),
  viewer?: string,
  opts?: { doneIds?: ReadonlySet<string> },
): PlanProgressReader {
  const { runtime } = ctx;
  const viewerId = viewer ?? OWNER_ID;
  const a2a = runtime.get('a2a'), topics = runtime.get('topics'), members = runtime.get('members');
  const history = runtime.get('messages').forMember(viewerId);
  const recovery = ctx.when('recovery');
  const health = ctx.when('memberHealth');
  const background = ctx.when('background');
  const i18n = runtime.get('i18n');
  const done = opts?.doneIds ?? new Set(plans.filter((plan) => plan.state === 'done').map((plan) => plan.id));
  const messages = new Map<string, Message | undefined>();
  const getMessage = (id: string) => {
    if (!messages.has(id)) messages.set(id, history.get(id, { includeDeleted: true }));
    return messages.get(id);
  };
  type TurnEntry = { memberId: string; turn: TurnSummary };
  const turnStreams = new Map<string, { iter: Iterator<TurnEntry>; items: TurnEntry[]; done: boolean }>();
  let streamsClosed = false;
  let closeScheduled = false;
  const closeStreams = () => {
    if (streamsClosed) return;
    streamsClosed = true;
    for (const stream of turnStreams.values()) {
      if (!stream.done) {
        stream.done = true;
        stream.iter.return?.();
      }
    }
    turnStreams.clear();
  };
  /** Lazy cached prefix over `a2a.turnSummaries(topicId)`: stops scanning SQLite once `latestWork` finds a match or passes `since`. */
  const summariesOf = (topicId: string): Iterable<TurnEntry> => ({
    *[Symbol.iterator]() {
      if (streamsClosed) {
        yield* a2a.turnSummaries(topicId);
        return;
      }
      let stream = turnStreams.get(topicId);
      if (!stream) {
        if (!closeScheduled) {
          closeScheduled = true;
          queueMicrotask(closeStreams);
        }
        stream = { iter: a2a.turnSummaries(topicId)[Symbol.iterator](), items: [], done: false };
        turnStreams.set(topicId, stream);
      }
      for (let i = 0; ; i++) {
        if (i < stream.items.length) {
          yield stream.items[i]!;
          continue;
        }
        if (stream.done) return;
        const next = stream.iter.next();
        if (next.done) {
          stream.done = true;
          return;
        }
        stream.items.push(next.value);
        yield next.value;
      }
    },
  });
  const startedAt = (plan: Plan) => plan.trail.findLast(({ what }) => what === 'started')?.at ?? plan.trail[0]!.at;
  const floors = new Map<string, { since: number; heads: MessageHead[] }>();
  /** Per-topic cached message heads from the tightest required timestamp, reused across plans in this read. */
  const headsOf = (topicId: string, minSince: number, reader = viewerId) => {
    const key = topicId + '/' + reader;
    const cached = floors.get(key);
    if (cached && cached.since <= minSince) return cached.heads;
    const heads = Number.isFinite(minSince) ? runtime.get('messages').forMember(reader).heads(topicId, minSince) : [];
    floors.set(key, { since: minSince, heads });
    return heads;
  };
  /**
   * The assignee spoke last on the plan and handed it to someone: the members it names, else the author of what it answers.
   * Anything a member says on the plan afterwards ends the wait; host and plugin notices do not.
   * New work supersedes an earlier wait, and an in-place retry can update a reply with an older timestamp.
   */
  const awaited = (topicId: string, assignee: string, since: number,
    { anchor, on, unanchored }: ReturnType<typeof assignmentContext>, work: { turn: TurnSummary; reply: Message } | undefined, reminderId?: string) => {
    // Plugin members (restart, background jobs, reminders) post as members too; only people and agents answer.
    const speaker = (id: string) => id === OWNER_ID || (members.get(id)?.kind ?? 'plugin') !== 'plugin';
    const known = (id: string) => id !== assignee && speaker(id);
    const minHeadAt = Math.max(since, work ? Math.min(work.turn.startedAt, work.reply.createdAt) : 0);
    const last = headsOf(topicId, minHeadAt).findLast((head) => head.createdAt >= since
      && (!work || head.createdAt >= work.turn.startedAt || head.id === work.turn.replyId)
      && head.from.kind === 'member' && speaker(head.from.id)
      && head.status !== 'failed' && head.status !== 'canceled'
      && (!reminderId || head.replyTo !== reminderId || head.to.some(known))
      && (on(head) || (reminderId !== undefined && head.replyTo === reminderId) || unanchored(head.createdAt, head.from.id)));
    if (!last || last.id === anchor || last.from.id !== assignee || !last.content.trim()) return undefined;
    const named = last.to.find(known);
    // A plain reply to the assignment records progress. An addressed reply can still pass the work on.
    const answered = !named && last.replyTo && last.replyTo !== anchor ? getMessage(last.replyTo) : undefined;
    const memberId = named ?? (answered?.from.kind === 'member' && known(answered.from.id) ? answered.from.id : undefined);
    return memberId ? { memberId, since: last.createdAt, named: !!named, messageId: last.id } : undefined;
  };
  const readTopic = (id: string) => ({
    live: a2a.live(id), unread: a2a.unread(id), jobs: background?.running(id) ?? [],
    retries: a2a.queuedRetries(id, viewerId),
  });
  const topicFacts = new Map<string, ReturnType<typeof readTopic>>();
  const factsFor = (topicId: string) => {
    let facts = topicFacts.get(topicId);
    if (!facts) topicFacts.set(topicId, facts = readTopic(topicId));
    return facts;
  };

  const evaluate = (plan: Plan): Observation => {
    const assignee = assigneeOf(runtime, plan);
    const signals: PlanSignals = assignee ? { assignee } : {};
    if (plan.at && topicArchived(topics.get(plan.at))) return { signals };
    if (plan.suspended) {
      const at = parseIsoTime(plan.resumeAt);
      if (at !== undefined) {
        if (at > now) return { signals, nextAt: at };
        return { signals, resume: true };
      }
      return { signals };
    }
    if (plan.state === 'later') {
      const refs = planRefs(plan.dependencies ?? '');
      if (refs.length && refs.every((id) => done.has(id))) signals.ready = true;
      const due = parseIsoTime(plan.when);
      if (due === undefined) return { signals };
      if (due > now) return { signals, nextAt: due };
      return { signals: { ...signals, due: true }, alert: 'due' };
    }
    if (plan.state !== 'doing') return { signals };

    const blocked = (reason: 'unavailable' | 'failure', detail?: string): Observation => ({
      signals: { ...signals, activity: { kind: 'blocked', reason, ...(detail ? { detail } : {}) } },
      alert: 'blocked',
    });
    const topic = plan.at ? topics.get(plan.at) : undefined;
    if (!topic || topic.deletedAt !== null) return blocked('unavailable');
    if (!a2a.worksIn(topic.id, viewerId)) return { signals };
    const assignment = assignmentContext(plan, assignee, getMessage);
    const { since, anchor, floor, on, unanchored, related } = assignment;
    const continued = plan.trail.findLast(({ what }) => what === 'continued')?.at ?? 0;
    const resumed = Math.max(continued, plan.trail.findLast(({ what }) => what === 'resumed')?.at ?? 0);
    const reminderId = assignmentMessageId(plan, plan.reminder ?? undefined);
    const reminderAttempt = plan.reminder !== undefined && plan.trail.findLast(({ what }) => what === 'reminded');
    const notify = (on: string | undefined, alert: 'waiting' | 'stalled', why: string, since: number, workSince?: number, workedAt?: number): Pick<Observation, 'alert' | 'reminder' | 'nextAt'> => {
      const recipient = on ? members.get(on) : undefined;
      if (!on || on === OWNER_ID || !recipient?.enabled || !members.acceptsDelivery(on)) return { alert };
      const place = reminderPlace(runtime, plan, on);
      if (!place) return { alert };
      const sinceFailure = health?.status(on, viewerId).since;
      if (sinceFailure !== undefined && (workedAt === undefined || sinceFailure > workedAt)) return { alert };
      const escalateAt = since + day;
      const ownerReminder = escalateAt <= now ? { alert } : { nextAt: escalateAt };
      if (reminderAttempt && (workSince === undefined || workSince <= reminderAttempt.at)) {
        return plan.reminder === null ? { alert } : ownerReminder;
      }
      return {
        ...ownerReminder,
        reminder: planNudge(runtime, plan, recipient, why, place),
      };
    };
    const facts = factsFor(topic.id);
    const advancing = (reason: 'turn' | 'background' | 'unread' | 'retry'): Observation => ({
      signals: { ...signals, activity: { kind: 'advancing', reason } },
    });
    const readsPlan = (turn: ReturnType<typeof a2a.live>[number], inScope = related) =>
      inScope(turn.messageId) || inScope(turn.thread) || inScope(turn.replyTo) || turn.delivered.some(inScope);
    if (plan.waiting) {
      const waiting = plan.waiting;
      const request = waitRequest(plan);
      const askedId = request?.split('/')[1];
      const reader = viewer ?? waiting.on;
      const place = reminderPlace(runtime, plan, reader);
      const askedTopic = requestTopic(request) ?? topic.id;
      const receipt = plan.reminder?.split('/')[1];
      const settled = (id: string, source: string | undefined) =>
        !!source && runtime.get('messages').forMember(reader).get(id)?.read.includes(source);
      const inReminder = (message: Pick<MessageHead, 'replyTo' | 'thread'>) =>
        receipt !== undefined && (message.replyTo === receipt || message.thread === receipt)
        || askedId !== undefined && (message.replyTo === askedId || message.thread === place?.fromThread);
      // Sequences belong to a topic. A declaration made elsewhere keeps that topic's watermark as well.
      const after = askedTopic === topic.id ? waiting.after : waiting.requestAfter;
      const answers = (head: MessageHead) => head.from.kind === 'member' && head.from.id === waiting.on
        && head.status !== 'failed' && head.status !== 'canceled' && head.content.trim();
      const waitSince = after === undefined ? waiting.since : Math.max(startedAt(plan), waiting.since - 5_000);
      const answered = place && headsOf(askedTopic, waitSince, reader).find((head) => head.seq !== null
        && (after === undefined ? head.createdAt > waiting.since : head.seq > after) && answers(head)
        && (inReminder(head) || settled(head.id, receipt) || settled(head.id, askedId) || !askedId && (floor ? head.thread === floor : on(head))));
      if (answered) return { signals, answered: { ...answered, topicId: askedTopic } };
      // A refused cross-topic tool send can have its addressed receipt in a different destination floor.
      const sent = place && receipt ? runtime.get('messages').forMember(reader).get(receipt) : undefined;
      if (sent && sent.seq !== null && sent.to.includes(waiting.on) && a2a.worksIn(sent.topicId, reader)
        && (sent.topicId !== askedTopic || sent.thread !== place?.fromThread)) {
        const answer = headsOf(sent.topicId, sent.createdAt, reader).find((head) => head.seq !== null && head.seq > sent.seq! && answers(head)
          && (head.replyTo === sent.id || head.thread === sent.id || settled(head.id, sent.id) || !!sent.thread && head.thread === sent.thread && planRefs(head.content).includes(plan.id)));
        if (answer) return { signals, answered: { ...answer, topicId: sent.topicId } };
      }
      const reviewing = (id?: string | null) => {
        if (!askedId && related(id) || (id && (id === receipt || id === askedId || id === place?.fromThread))) return true;
        const message = id && (receipt || askedId) ? runtime.get('messages').forMember(reader).get(id) : undefined;
        return !!message && inReminder(message);
      };
      if (place && factsFor(askedTopic).live.some((turn) => turn.memberId === waiting.on && readsPlan(turn, reviewing))) return advancing('turn');
      const start = Math.max(waiting.since, resumed);
      if (waiting.until !== undefined) {
        if (waiting.until > now) {
          return { signals: { ...signals, activity: { kind: 'waiting', reason: 'declared' } }, nextAt: waiting.until };
        }
        if (waiting.on === OWNER_ID) {
          return { signals: { ...signals, activity: { kind: 'stalled', reason: 'declared' } }, alert: 'waiting' };
        }
        const escalateAt = waiting.until + day;
        const ownerReminder = escalateAt <= now ? { alert: 'waiting' as const } : { nextAt: escalateAt };
        if (reminderAttempt && reminderAttempt.at >= waiting.until) {
          return {
            signals: { ...signals, activity: { kind: 'stalled', reason: 'declared' } },
            ...(plan.reminder === null ? { alert: 'waiting' as const } : ownerReminder),
          };
        }
        return {
          signals: { ...signals, activity: { kind: 'stalled', reason: 'declared' } },
          ...ownerReminder,
          waitDue: true,
        };
      }
      const deadline = start + attentionMs;
      if (deadline > now) return { signals: { ...signals, activity: { kind: 'waiting', reason: 'declared' } }, nextAt: deadline };
      return {
        signals: { ...signals, activity: { kind: 'stalled', reason: 'declared' } },
        ...notify(waiting.on, 'waiting', waiting.why, start),
      };
    }
    if (assignee && !members.get(assignee)?.enabled) {
      return blocked('unavailable', i18n.render(ltext('host.err.memberUnavailable')));
    }
    if (assignee && !a2a.worksIn(topic.id, assignee)) {
      return blocked('unavailable', i18n.render(ltext('host.err.memberNotInTopic')));
    }
    const matchesMember = (memberId: string) => !assignee || assignee === memberId;
    if (facts.live.some((turn) => matchesMember(turn.memberId) && (
      readsPlan(turn) || unanchored(turn.startedAt, turn.memberId)
    ))) return advancing('turn');
    if (facts.jobs.some((job) => matchesMember(job.memberId) && job.startedAt >= since && (
      related(job.thread) || unanchored(job.startedAt, job.memberId)
    ))) return advancing('background');

    const unreadAt = facts.unread.reduce((latest, { memberId, messageId }) => {
      if (!matchesMember(memberId) || messageId === reminderId) return latest;
      const at = getMessage(messageId)?.createdAt ?? 0;
      return related(messageId) || unanchored(at, memberId) ? Math.max(latest, at) : latest;
    }, 0);
    const pending = (from: number): Observation | undefined => {
      const nextAt = Math.max(since, resumed, signals.lastWorkAt ?? 0, from) + attentionMs;
      return from && nextAt > now ? { ...advancing('unread'), nextAt } : undefined;
    };
    let silent = false, worked: { memberId: string; turn: TurnSummary; reply: Message } | undefined;
    const found = latestWork(runtime, plan, viewerId, summariesOf);
    if (found) {
      const { turn } = found;
      const endedAt = turn.endedAt!;
      signals.lastWorkAt = endedAt;
      worked = found;
      if (turn.status === 'failed') {
        if (recovery?.waiting(turn.replyId, turn.id)) {
          return { signals: { ...signals, activity: { kind: 'recovering', reason: 'recovery' } }, failedTurn: true };
        }
        if (facts.retries.some((retry) => retry.turnId === turn.id)) return { ...advancing('retry'), failedTurn: true };
        const issue = health?.status(found.memberId, viewerId).failures.find((one) => one.topicId === topic.id && one.replyId === turn.replyId && one.turnId === turn.id);
        if (issue) {
          const { signals: state } = blocked('failure', issue.reason ?? undefined);
          return { signals: state, failedTurn: true };
        }
        const queued = unreadAt > endedAt ? pending(unreadAt) : undefined;
        if (queued) return { ...queued, failedTurn: true };
        return { ...blocked('failure', turn.error ?? undefined), failedTurn: true };
      }
      silent = !!anchor && found.turn.status === 'completed' && !hasContent(found.reply) && found.reply.read.includes(anchor);
    }
    const last = Math.max(since, resumed, signals.lastWorkAt ?? 0);
    const waiting = assignee ? awaited(topic.id, assignee, Math.max(since, continued), assignment, worked, reminderId) : undefined;
    // The turn in which a member marked its own plan as started does not count as beginning it, unless it handed the plan to someone by name.
    const registrar = plan.trail.findLast(({ what }) => what === 'started')?.by;
    const unstarted = (!worked || worked.turn.startedAt < since && worked.memberId === registrar) && !waiting?.named;
    const inferred = !unstarted && waiting;
    const memberIssue = !inferred && assignee ? health?.status(assignee, viewerId).failures[0] : undefined;
    const blockedByMember = memberIssue && (!worked || worked.turn.endedAt === null || worked.turn.endedAt < memberIssue.failedAt)
      ? memberIssue : undefined;
    const queued = !blockedByMember || unreadAt > blockedByMember.failedAt ? pending(unreadAt) : undefined;
    if (queued) return queued;
    if (blockedByMember) {
      const { signals: state } = blocked('failure', blockedByMember.reason ?? undefined);
      return { signals: state };
    }
    if (inferred) {
      const { memberId, messageId } = inferred;
      if (facts.live.some((turn) => turn.memberId === memberId && (readsPlan(turn) || turn.replyTo === messageId || turn.delivered.includes(messageId)))) return advancing('turn');
      if (facts.unread.some((item) => item.memberId === memberId && (related(item.messageId) || item.messageId === messageId))) {
        const queued = pending(inferred.since);
        if (queued) return queued;
      }
      signals.waitingOn = memberId;
    }
    const nextAt = Math.max(last, unreadAt, inferred ? inferred.since : 0) + attentionMs;
    signals.lastWorkAt = last;
    if (nextAt <= now) {
      const reason = unstarted ? 'unstarted' : inferred ? 'reply' : 'idle';
      const why = i18n.render(ljoin([ltext('plansAttention.idleNudge'), ...(inferred ? [ltext('plansAttention.inferred', {
        name: members.get(inferred.memberId)?.name ?? inferred.memberId,
      })] : [])], '\n'));
      return { signals: { ...signals, activity: { kind: 'stalled', reason } },
        ...notify(assignee, 'stalled', why, nextAt, last, worked?.turn.endedAt ?? undefined) };
    }
    if (inferred) signals.activity = { kind: 'waiting', reason: 'reply' };
    else if (!unstarted && silent && resumed <= since) signals.activity = { kind: 'stalled', reason: 'silent' };
    return { signals, nextAt };
  };
  return Object.assign(evaluate, { close: closeStreams });
}

export interface ProgressBooks {
  openEntries(): { topic: Topic; plan: Plan }[];
  doneIds(): ReadonlySet<string>;
  doneVersion(): number;
  booksTouching?(topicIds: Iterable<string>): Set<string>;
}

export interface ProgressTracker {
  /** Synchronously flush any queued updates or due timers before reading signals. */
  flush(now?: number): void;
  /** Return live OWNER_ID signals for a plan from the incremental projection. */
  signalsFor(plan: Plan): PlanSignals | undefined;
  /** True once the tracker has populated its initial snapshot. */
  initialized(): boolean;
}

/** The inbox receives only this plugin's keyed summary. Time wakes the same projection as an incoming change. */
export function watchPlanProgress(ctx: Ctx, sender: Sender, books: ProgressBooks, link: (plan: Plan) => string,
  attentionMs: number, update: {
    remind(home: Topic, plan: Plan, reminder: Reminder): void;
    answered(home: Topic, plan: Plan, reply: PlanAnswer): void;
    /** A suspended plan whose scheduled resumeAt has arrived. */
    resume?(home: Topic, plan: Plan): void;
    /** A declared wait whose expected recovery time has arrived. */
    waitDue?(home: Topic, plan: Plan): void;
    /** An acceptance card or a returned delivery already has its own recipient. */
    hasSeparateNotice?(plan: Plan): boolean;
    /** Plans whose turn has come: noted, not held, with an arrangement, and ready or due. */
    ready?(plans: { topic: Topic; plan: Plan; rule: 'ready' | 'due' }[]): void;
  }): ProgressTracker {
  const notices = ctx.get('notices'), push = ctx.get('push'), i18n = ctx.get('i18n');
  const members = ctx.get('members'), topics = ctx.get('topics'), a2a = ctx.get('a2a');
  ctx.effect(i18n.register('plansAttention', noticePacks));

  let workTopics = new Set<string>();
  const observations = new Map<string, { topic: Topic; plan: Plan; obs: Observation }>();
  const topicMembersSig = new Map<string, string>();
  const topicChannelSig = new Map<string, string>();
  let clock: NodeJS.Timeout | undefined;
  let pendingImmediate: NodeJS.Immediate | undefined;
  let lastSignals: string | undefined, lastNotice: string | undefined;
  let lastDoneVersion = -1;
  let dirtyAll = true;
  const dirtyTopics = new Set<string>();
  const dirtyPlans = new Set<string>();
  let dirtyTimer = false;
  let dirtyNotice = false;
  let pending = false, stopped = false, hasInitialized = false;
  const memberSigs = new Map<string, { status: string; name: string }>();
  let memberSigsSeeded = false;
  const PROGRESS_PLUGINS = new Set(['recovery', 'member-health', 'background']);
  const memberSnapshot = (id: string): { status: string; name: string } => {
    const member = members.get(id);
    if (!member) return { status: 'gone', name: '' };
    return { status: `${member.enabled ? 1 : 0}:${members.acceptsDelivery(id) ? 1 : 0}:${member.kind}`, name: member.name };
  };
  const seedMemberSigs = () => {
    memberSigs.clear();
    for (const member of [...members.list(), ...members.people()]) {
      memberSigs.set(member.id, memberSnapshot(member.id));
    }
    memberSigsSeeded = true;
  };
  const markMemberPlans = (memberId: string, includeInferred = true) => {
    let hit = false;
    for (const [planId, { plan, obs }] of observations) {
      if (plan.state !== 'doing' || plan.suspended) continue;
      if (obs.signals.assignee === memberId || plan.waiting?.on === memberId
        || (includeInferred && obs.signals.waitingOn === memberId) || !obs.signals.assignee) {
        dirtyPlans.add(planId);
        hit = true;
      }
    }
    return hit;
  };

  const membersSig = (topicId: string) => JSON.stringify(topics.get(topicId)?.members ?? null);
  const channelSig = (topicId: string) => JSON.stringify([
    a2a.unread(topicId).map((u) => `${u.memberId}:${u.messageId}`).sort(),
    a2a.queuedRetries(topicId, OWNER_ID).map((r) => r.turnId).sort(),
    a2a.live(topicId).map((t) => `${t.turnId}:${t.messageId}`).sort(),
  ]);

  const planTopicsOf = (home: Topic, plan: Plan): string[] => {
    const ids = [home.id];
    if (plan.at) ids.push(plan.at);
    const waitTopic = requestTopic(waitRequest(plan));
    if (waitTopic) ids.push(waitTopic);
    const remTopic = requestTopic(plan.reminder ?? undefined);
    if (remTopic) ids.push(remTopic);
    return ids;
  };

  function refresh(now = Date.now()) {
    const evalAll = dirtyAll || !hasInitialized;
    const topicsChanged = new Set(dirtyTopics);
    const plansChanged = new Set(dirtyPlans);
    const evalTimer = dirtyTimer;
    dirtyAll = false;
    dirtyTopics.clear();
    dirtyPlans.clear();
    dirtyTimer = false;
    dirtyNotice = false;
    if (!memberSigsSeeded) seedMemberSigs();

    const active = books.openEntries().filter(({ topic, plan }) => !planArchived(topics, topic, plan)
      && (!plan.suspended || !!plan.resumeAt))
      .sort((a, b) => a.plan.id.localeCompare(b.plan.id));
    const activeIds = new Set(active.map(({ plan }) => plan.id));
    for (const id of observations.keys()) if (!activeIds.has(id)) observations.delete(id);

    const nextWorkTopics = new Set<string>();
    for (const { plan } of active) {
      if (plan.suspended || plan.state !== 'doing' || !plan.at) continue;
      nextWorkTopics.add(plan.at);
      const waitTopic = requestTopic(waitRequest(plan));
      if (waitTopic) nextWorkTopics.add(waitTopic);
      const remTopic = requestTopic(plan.reminder ?? undefined);
      if (remTopic) nextWorkTopics.add(remTopic);
    }
    workTopics = nextWorkTopics;
    for (const id of topicMembersSig.keys()) if (!workTopics.has(id)) topicMembersSig.delete(id);
    for (const id of topicChannelSig.keys()) if (!workTopics.has(id)) topicChannelSig.delete(id);
    for (const id of workTopics) {
      if (!topicMembersSig.has(id)) topicMembersSig.set(id, membersSig(id));
      if (!topicChannelSig.has(id)) topicChannelSig.set(id, channelSig(id));
    }

    const doneVer = books.doneVersion();
    const doneChanged = doneVer !== lastDoneVersion;
    lastDoneVersion = doneVer;

    const toEval = evalAll ? active : active.filter(({ topic, plan }) => {
      const prev = observations.get(plan.id);
      if (!prev || prev.plan !== plan || prev.topic.id !== topic.id) return true;
      if (plansChanged.has(plan.id)) return true;
      if (doneChanged && plan.state === 'later' && !plan.suspended && planRefs(plan.dependencies ?? '').length > 0) return true;
      if (evalTimer && prev.obs.nextAt !== undefined && prev.obs.nextAt <= now) return true;
      return planTopicsOf(topic, plan).some((id) => topicsChanged.has(id));
    });

    if (toEval.length) {
      const read = planProgress(ctx, toEval.map(({ plan }) => plan), attentionMs, now, undefined, { doneIds: books.doneIds() });
      try {
        for (const { topic, plan } of toEval) observations.set(plan.id, { topic, plan, obs: read(plan) });
      } finally {
        read.close();
      }
      const syncTopics = evalAll ? workTopics : topicsChanged;
      for (const id of syncTopics) {
        if (!workTopics.has(id)) continue;
        topicMembersSig.set(id, membersSig(id));
        topicChannelSig.set(id, channelSig(id));
      }
    }

    const items = active.map(({ topic, plan }) => ({ topic, plan, ...observations.get(plan.id)!.obs }));
    hasInitialized = true;
    const signals = JSON.stringify(items.map(({ plan, signals }) => [plan.id, signals]));
    if (signals !== lastSignals) {
      lastSignals = signals;
      push.send('plans.progress', {});
    }
    const ready = items.flatMap(({ topic, plan, signals }) => !plan.suspended && plan.state === 'later' && plan.dispatch
      && !dispatchTargetArchived(topics, topic, plan.dispatch) && (signals.ready || signals.due)
      ? [{ topic, plan, rule: signals.ready ? 'ready' as const : 'due' as const }] : []);
    if (ready.length) update.ready?.(ready);
    const attention = items.filter(({ plan, alert }) => alert !== undefined && !update.hasSeparateNotice?.(plan)
      && (!plan.waiting || reminderPlace(ctx.runtime, plan, OWNER_ID)));
    const text = ljoin([ltext('plansAttention.title', { count: attention.length }),
      ljoin(attention.map(({ plan, alert }) => ljoin(['- ', link(plan), ' · ', alert === 'waiting' && plan.waiting
        ? ltext(plan.waiting.on === OWNER_ID ? 'plansAttention.ownerWait' : 'plansAttention.waiting',
          { name: members.get(plan.waiting.on)?.name ?? plan.waiting.on, why: plan.waiting.why })
        : ltext('plansAttention.' + alert)])), '\n'),
    ], '\n\n');
    const signature = attention.length ? JSON.stringify(text) : '';
    if (signature !== lastNotice) {
      lastNotice = signature;
      if (!attention.length) notices.removeKey(noticeKey);
      else if (JSON.stringify(notices.list().find(({ key }) => key === noticeKey)?.i18n) !== signature) {
        notices.add({ key: noticeKey, from: sender, text: i18n.render(text), i18n: text, open: address.item('plans', 'attention') });
      }
    }
    for (const { topic, plan, reminder, answered, resume, waitDue } of items) {
      if (resume) update.resume?.(topic, plan);
      else if (answered) update.answered(topic, plan, answered);
      else if (waitDue) update.waitDue?.(topic, plan);
      else if (reminder) update.remind(topic, plan, reminder);
    }
    clearTimeout(clock);
    const next = items.reduce((at, item) => Math.min(at, item.nextAt ?? Infinity), Infinity);
    if (Number.isFinite(next)) {
      clock = setTimeout(() => {
        if (stopped) return;
        dirtyTimer = true;
        if (pendingImmediate) {
          clearImmediate(pendingImmediate);
          pendingImmediate = undefined;
        }
        pending = false;
        try { refresh(); } catch (error) { ctx.runtime.onError('plans progress', error); }
      }, Math.min(2 ** 31 - 1, Math.max(1, next - Date.now()))).unref();
    }
  }

  function schedule() {
    if (stopped || pending || !ctx.runtime.ready) return;
    pending = true;
    // Defer to the next check phase instead of the microtask queue so synchronous senders (e.g. channel.send)
    // finish their HTTP response before progress recalculation runs; plans.list/get still call flush() on demand.
    pendingImmediate = setImmediate(() => {
      pendingImmediate = undefined;
      pending = false;
      if (stopped) return;
      try { refresh(); } catch (error) { ctx.runtime.onError('plans progress', error); }
    });
    pendingImmediate.unref?.();
  }

  const markAll = () => { dirtyAll = true; schedule(); };
  const changedTopic = (topicId: string) => {
    if (!workTopics.has(topicId)) return;
    dirtyTopics.add(topicId);
    schedule();
  };
  const markTopics = (topicIds: readonly string[]) => {
    if (!books.booksTouching) {
      markAll();
      return;
    }
    for (const id of topicIds) dirtyTopics.add(id);
    for (const id of books.booksTouching(topicIds)) dirtyTopics.add(id);
    schedule();
  };
  ctx.on('plans.changed', ({ topicIds }) => {
    for (const id of topicIds) dirtyTopics.add(id);
    schedule();
  });
  ctx.on('topic.updated', ({ topic, tree, trashChanged }) => {
    if (tree?.archiveDelta || trashChanged?.length) {
      markTopics(trashChanged ?? [topic.id]);
      return;
    }
    if (!workTopics.has(topic.id)) return;
    const sig = JSON.stringify(topic.members ?? null);
    if (sig === topicMembersSig.get(topic.id)) return;
    topicMembersSig.set(topic.id, sig);
    dirtyTopics.add(topic.id);
    schedule();
  });
  ctx.on('topic.purged', ({ topicIds }) => {
    if (topicIds?.length) markTopics(topicIds);
    else markAll();
  });
  ctx.on('plugin.changed', (event) => {
    if (event?.name && !PROGRESS_PLUGINS.has(event.name)) return;
    markAll();
  });
  ctx.on('members.changed', (event) => {
    if (!hasInitialized || !memberSigsSeeded) {
      markAll();
      return;
    }
    const checkIds = event?.id
      ? [event.id]
      : [...new Set([...memberSigs.keys(), ...members.list().map((m) => m.id), ...members.people().map((m) => m.id)])];
    let shouldSchedule = false;
    for (const id of checkIds) {
      const prev = memberSigs.get(id);
      const next = memberSnapshot(id);
      if (next.status === 'gone') memberSigs.delete(id);
      else memberSigs.set(id, next);
      if (prev && prev.status === next.status) {
        if (prev.name !== next.name) {
          dirtyNotice = true;
          shouldSchedule = true;
        }
        continue;
      }
      if (markMemberPlans(id, true)) shouldSchedule = true;
    }
    if (shouldSchedule) schedule();
  });
  ctx.on('recovery.changed', () => {
    if (!hasInitialized) {
      markAll();
      return;
    }
    let hit = false;
    for (const [planId, { plan, obs }] of observations) {
      if (plan.state !== 'doing' || plan.suspended) continue;
      if (obs.failedTurn) {
        dirtyPlans.add(planId);
        hit = true;
      }
    }
    if (hit) schedule();
  });
  ctx.on('memberHealth.changed', (event) => {
    if (!hasInitialized) {
      markAll();
      return;
    }
    if (!event?.memberId) {
      markAll();
      return;
    }
    if (markMemberPlans(event.memberId, false)) schedule();
  });
  ctx.on('channel.updated', ({ topicId }) => {
    if (!workTopics.has(topicId)) return;
    const sig = channelSig(topicId);
    if (sig === topicChannelSig.get(topicId)) return;
    topicChannelSig.set(topicId, sig);
    dirtyTopics.add(topicId);
    schedule();
  });
  ctx.on('message.appended', ({ message }) => changedTopic(message.topicId));
  ctx.on('message.changed', ({ message }) => changedTopic(message.topicId));
  ctx.on('message.deleted', ({ topicId }) => changedTopic(topicId));
  ctx.on('turn.started', ({ turn }) => changedTopic(turn.topicId));
  ctx.on('turn.ended', ({ turn }) => changedTopic(turn.topicId));
  ctx.on('background.started', ({ topicId }) => changedTopic(topicId));
  ctx.on('background.finished', ({ topicId }) => changedTopic(topicId));
  const stop = () => {
    if (stopped) return;
    stopped = true;
    clearTimeout(clock);
    if (pendingImmediate) {
      clearImmediate(pendingImmediate);
      pendingImmediate = undefined;
    }
    pending = false;
    notices.removeKey(noticeKey);
  };
  ctx.on('host.stopping', stop);
  ctx.effect(stop);
  if (ctx.runtime.ready) markAll();
  else ctx.hook('host.ready', markAll);

  return {
    flush(now = Date.now()) {
      if (stopped || !ctx.runtime.ready) return;
      let hasDue = false;
      if (hasInitialized && !pending && !dirtyAll && !dirtyTopics.size && !dirtyPlans.size && !dirtyTimer && !dirtyNotice) {
        for (const { obs } of observations.values()) {
          if (obs.nextAt !== undefined && obs.nextAt <= now) {
            hasDue = true;
            break;
          }
        }
      }
      if (!hasInitialized || pending || dirtyAll || dirtyTopics.size || dirtyPlans.size || dirtyTimer || dirtyNotice || hasDue) {
        if (hasDue) dirtyTimer = true;
        if (pendingImmediate) {
          clearImmediate(pendingImmediate);
          pendingImmediate = undefined;
        }
        pending = false;
        try { refresh(now); } catch (error) { ctx.runtime.onError('plans progress', error); }
      }
    },
    signalsFor(plan) {
      if (stopped || !hasInitialized) return undefined;
      return observations.get(plan.id)?.obs.signals;
    },
    initialized: () => hasInitialized && !stopped,
  };
}
