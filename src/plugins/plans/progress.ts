import { address, hasContent, ltext, OWNER_ID, Phase, visibleTo } from 'hostlet/sdk';
import type { Ctx, LText, Message, Sender, Topic, TurnSummary } from 'hostlet/sdk';
import { isExternalWaiting, isMemberWaiting } from './external-check.ts';
import type { Plan } from './index.ts';
import { planRefs } from './dependencies.ts';
import type { EscalationLevel, PatrolStore } from './patrol.ts';

export const activityKinds = ['advancing', 'recovering', 'waiting', 'stalled', 'blocked'] as const;
export const activityReasons = ['turn', 'unread', 'background', 'retry', 'recovery', 'silent', 'idle', 'unstarted', 'declared', 'external', 'failure', 'unavailable'] as const;
export type LaterBucket = 'ready' | 'conditions' | 'parked';

export interface PlanSignals {
  assignee?: string;
  handler?: string;
  ready?: true;
  due?: true;
  laterBucket?: LaterBucket;
  activity?: {
    kind: typeof activityKinds[number];
    reason: typeof activityReasons[number];
    detail?: string;
  };
  lastWorkAt?: number;
  escalation?: {
    level: EscalationLevel;
    lastAt: number;
  };
}

export type ReminderPlace = { topicId: string; fromThread?: string; visibility?: Message['visibility'] };
export type Reminder = ReminderPlace & { targets: string[]; content: string };

export interface EscalationAction {
  level: EscalationLevel;
  target: string;
  role: 'handler' | 'assignee' | 'creator' | 'owner';
  roundKey: string;
  isWaitNudge?: boolean;
  reminder?: Reminder;
}

export interface OwnerNoticeSpec {
  key: string;
  text: string;
  i18n: LText;
  open: string;
}

interface Observation {
  signals: PlanSignals;
  nextAt?: number;
  roundKey?: string;
  escalate?: EscalationAction;
  ownerNotice?: OwnerNoticeSpec;
  answered?: PlanAnswer;
  /** A declared wait whose expected recovery time has arrived. */
  waitDue?: true;
  /** True when the plan's latest turn ended in failure (the only state affected by recovery.changed). */
  failedTurn?: true;
}

type MessageHead = Pick<Message, 'id' | 'seq' | 'from' | 'to' | 'replyTo' | 'thread' | 'content' | 'status' | 'createdAt'>;
type PlanAnswer = Pick<Message, 'topicId' | 'id' | 'from' | 'createdAt'>;

export const LEGACY_NOTICE_KEY = 'plans.attention';
export const PLAN_NOTICE_PREFIX = 'plans.item:';
export const planNoticeKey = (planId: string) => `${PLAN_NOTICE_PREFIX}${planId}`;

const isoDateTime = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}|$)/;

export function parseIsoTime(value?: string): number | undefined {
  if (!value || !isoDateTime.test(value)) return undefined;
  const at = Date.parse(value);
  return Number.isFinite(at) ? at : undefined;
}

/** Shared readiness judgment for both the "规划 (later)" board buckets and automatic start. */
export function laterReadiness(
  plan: Pick<Plan, 'dependencies' | 'when' | 'trigger'>,
  doneIds: ReadonlySet<string>,
  now = Date.now(),
): { bucket: LaterBucket; ready?: true; due?: true; nextAt?: number } {
  const refs = planRefs(plan.dependencies ?? '');
  const hasRefs = refs.length > 0;
  const refsMet = !hasRefs || refs.every((id) => doneIds.has(id));
  const dueAt = parseIsoTime(plan.when);
  const hasWhen = dueAt !== undefined;
  const whenMet = !hasWhen || dueAt <= now;
  const nextAt = hasWhen && dueAt > now ? dueAt : undefined;
  if ((hasRefs || hasWhen) && refsMet && whenMet) {
    return {
      bucket: 'ready',
      ...(hasRefs ? { ready: true as const } : {}),
      ...(hasWhen ? { due: true as const } : {}),
    };
  }
  if ((hasRefs && !refsMet) || (hasWhen && !whenMet) || !!plan.trigger?.trim() || (!!plan.dependencies?.trim() && !hasRefs)) {
    return { bucket: 'conditions', ...(nextAt !== undefined ? { nextAt } : {}) };
  }
  return { bucket: 'parked' };
}

const noticePacks = {
  zh: {
    dueNotice: '规划「{title}」已到期，可安排开工或调整时间。',
    ownerWaitNotice: '规划「{title}」等你处理（已等 {elapsed}）：{why}',
    blockedNotice: '规划「{title}」受阻（{detail}），请查看或改派。',
    escalatedNotice: '规划「{title}」已停滞 {elapsed}（当前卡在 {who}：{why}），请介入改派、退回规划或结项。',
    nudge: '@{handle} 请跟进 {plan}。\n{why}',
    idleNudge: '停滞：无人推进。请继续工作、声明卡点，或更新规划状态。',
    escalateAssignee: '@{handle} 规划 {plan} 当前卡在 {who}（已过 {elapsed}{skip}）：{why}。请介入推进、改派或退回规划。',
    escalateCreator: '@{handle} 你登记的规划 {plan} 当前卡在 {who}（已过 {elapsed}{skip}）：{why}。负责人暂未推进，请协助协调或改派。',
    request: '原交办',
    floor: '原楼：#{where}',
    privateWaitWhy: '存在受限可见的等待交办',
    status: '当前状态：{state}（最近经过：{trail}）',
    statusOnly: '当前状态：{state}',
    receipt: '最近可见回执：#{where}（{by}：「{excerpt}」）',
    recheck: '执行前请先用 plans.get（id: "{id}"）核实当前状态与最近进展，确认仍需处理后再执行。',
    state: {
      later: '记着',
      doing: '在做',
      done: '做完',
      dropped: '不做了',
    },
    step: {
      noted: '登记',
      started: '开工交办',
      done: '标为做完',
      dropped: '放弃',
      reopened: '退回记着',
      retitled: '改标题',
      moved: '挪动归属',
      mentioned: '提到',
      suspended: '暂挂',
      resumed: '恢复',
      waiting: '声明等待',
      continued: '继续推进',
      reminded: '催办',
      checked: '记录验收',
      acceptanceAsked: '发起验收卡',
      sourceCorrected: '订正出处',
    },
    waitReturn: '@{handle} 等 {name} 处理 {plan} 已到期（{why}），但对方当前仍不可用，已交还你继续推进或转派。',
  },
  en: {
    dueNotice: 'Plan "{title}" is due. Start it or reschedule.',
    ownerWaitNotice: 'Plan "{title}" is waiting on you ({elapsed}): {why}',
    blockedNotice: 'Plan "{title}" is blocked ({detail}). Review or reassign.',
    escalatedNotice: 'Plan "{title}" stalled for {elapsed} (held by {who}: {why}). Reassign, return to planned, or close.',
    nudge: '@{handle} Please follow up on {plan}.\n{why}',
    idleNudge: 'Stalled: no work in progress. Resume work, declare a blocker, or update the plan status.',
    escalateAssignee: '@{handle} Plan {plan} is stuck with {who} ({elapsed}{skip}): {why}. Please intervene, reassign, or move back to planned.',
    escalateCreator: '@{handle} Plan {plan} (noted by you) is stuck with {who} ({elapsed}{skip}): {why}. Please help coordinate or reassign.',
    request: 'Original handoff',
    floor: 'Original thread: #{where}',
    privateWaitWhy: 'A restricted waiting handoff exists',
    status: 'Current status: {state} (latest trail: {trail})',
    statusOnly: 'Current status: {state}',
    receipt: 'Latest visible receipt: #{where} ({by}: "{excerpt}")',
    recheck: 'Before acting, check plans.get (id: "{id}") and recent progress to confirm this still needs work.',
    state: {
      later: 'Planned',
      doing: 'In progress',
      done: 'Done',
      dropped: 'Dropped',
    },
    step: {
      noted: 'noted',
      started: 'started',
      done: 'marked done',
      dropped: 'dropped',
      reopened: 'reopened',
      retitled: 'retitled',
      moved: 'moved',
      mentioned: 'mentioned',
      suspended: 'suspended',
      resumed: 'resumed',
      waiting: 'declared waiting',
      continued: 'resumed work',
      reminded: 'nudged',
      checked: 'recorded check',
      acceptanceAsked: 'requested acceptance',
      sourceCorrected: 'corrected source',
    },
    waitReturn: '@{handle} The wait on {name} for {plan} is due ({why}), but they are still unavailable. Returned to you to continue or reassign.',
  },
};

function formatElapsed(ms: number): string {
  const mins = Math.max(1, Math.round(ms / 60_000));
  if (mins < 60) return `${mins} 分钟`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours} 小时`;
  const days = Math.floor(hours / 24);
  return `${days} 天`;
}

function assignmentMessageId(plan: Plan, where?: string): string | undefined {
  if (!plan.at) return undefined;
  const prefix = address.topic(plan.at) + '/';
  return where?.startsWith(prefix) ? where.slice(prefix.length) : undefined;
}

export const waitRequest = (plan: Plan) => {
  if (!plan.waiting) return undefined;
  if (plan.waiting.where) return plan.waiting.where;
  if (plan.waiting.seq !== undefined) return undefined;
  if (!isMemberWaiting(plan.waiting)) return undefined;
  const step = plan.trail.findLast((s) => s.what === 'waiting');
  return step && step.at === plan.waiting.since && step.waitingOn === plan.waiting.on ? step.where : undefined;
};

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
  return scopes.find((scope): scope is string[] => Array.isArray(scope))?.filter((id) => scopes.every((scope) => visibleTo(scope, id)));
}

export function topicAudience(runtime: Ctx['runtime'], topicId: string): string[] | undefined {
  const only = runtime.get('topics').get(topicId)?.members;
  return only?.length ? [...new Set([...only, ...runtime.get('members').list().filter((m) => m.kind === 'person').map((m) => m.id)])] : undefined;
}

export function assigneeOf(plan: Pick<Plan, 'state' | 'assignee' | 'trail'>): string | undefined {
  if (plan.state !== 'doing') return undefined;
  return plan.assignee ?? plan.trail.findLast(({ what }) => what === 'started')?.assignee;
}

export type DeliveryResolution = {
  place?: ReminderPlace;
  includeRequestLink: boolean;
  redactWaitWhy: boolean;
  privateOrigin?: boolean;
};

/**
 * Shared audience-safety guard for a message posted at `place` to `recipientId`.
 * Ensures no referenced message, floor head, waiting reason or excerpt is narrower than `place`'s actual audience.
 */
function createPlaceVisibility(runtime: Ctx['runtime'], recipientId: string, place: ReminderPlace) {
  const topics = runtime.get('topics'), a2a = runtime.get('a2a'), messages = runtime.get('messages'), members = runtime.get('members');
  const isPerson = (id: string) => id === OWNER_ID || members.get(id)?.kind === 'person';
  const placeTopicOnly = topics.get(place.topicId)?.members;

  const visibleInPlace = (msg: Pick<Message, 'topicId' | 'visibility' | 'deletedAt'>): boolean => {
    if (msg.deletedAt !== undefined) return false;
    const topic = topics.get(msg.topicId);
    if (!topic || topic.deletedAt !== null) return false;
    if (!a2a.worksIn(msg.topicId, recipientId) || !visibleTo(msg.visibility, recipientId)) return false;
    if (Array.isArray(place.visibility)) {
      return place.visibility.every((id) =>
        visibleTo(msg.visibility, id) && (isPerson(id) || a2a.worksIn(msg.topicId, id)));
    }
    if (msg.visibility && msg.visibility !== 'all') return false;
    const msgTopicOnly = topic.members;
    if (msgTopicOnly?.length && msg.topicId !== place.topicId) {
      if (!placeTopicOnly?.length) return false;
      const allowed = new Set(msgTopicOnly);
      if (!placeTopicOnly.every((id) => allowed.has(id))) return false;
    }
    return true;
  };

  const resolveSafeMessage = (where?: string) => {
    if (!where) return undefined;
    const [chat, msgId] = where.split('/');
    const topicId = chat?.startsWith('chat-') ? chat.slice(5) : undefined;
    if (!topicId || !msgId) return undefined;
    const stored = messages.stored(msgId, { includeDeleted: true });
    if (!stored || stored.topicId !== topicId || !visibleInPlace(stored)) return undefined;
    const head = stored.thread ? messages.stored(stored.thread, { includeDeleted: true }) : stored;
    if (!head || head.topicId !== topicId || !visibleInPlace(head)) return undefined;
    return {
      message: stored,
      head,
      address: address.message(stored.topicId, stored.id),
      floorAddress: address.message(head.topicId, head.id),
    };
  };

  return { visibleInPlace, resolveSafeMessage };
}

/**
 * Determine a safe delivery place for nudging or escalating a plan without ever leaking private messages
 * and without ever silencing the plan when a waiting or starting message is missing (404).
 */
export function resolveDeliveryPlace(
  runtime: Ctx['runtime'],
  plan: Plan,
  recipient: string,
  kind: 'wait' | 'escalate',
  homeTopicId?: string,
): DeliveryResolution {
  const topics = runtime.get('topics'), a2a = runtime.get('a2a'), messages = runtime.get('messages');
  const topicAllowed = (id: string | undefined) => {
    if (!id) return false;
    const topic = topics.get(id);
    return topic?.archivedAt === null && topic.deletedAt === null && a2a.worksIn(id, recipient);
  };

  const where = waitRequest(plan);
  let originKind: 'absent' | 'missing' | 'private' | 'visible' = 'absent';
  let originPlace: ReminderPlace | undefined;
  if (where) {
    const [chat, msgId] = where.split('/');
    const originTopicId = chat?.startsWith('chat-') ? chat.slice(5) : undefined;
    const stored = msgId ? messages.stored(msgId, { includeDeleted: true }) : undefined;
    if (!stored || !originTopicId || stored.topicId !== originTopicId || stored.deletedAt !== undefined) {
      originKind = 'missing';
    } else {
      const history = messages.forMember(recipient);
      const visible = history.get(msgId!);
      if (!visible || !topicAllowed(stored.topicId)) {
        originKind = 'private';
      } else {
        const head = visible.thread ? history.get(visible.thread) : visible;
        if (!head || head.topicId !== visible.topicId) {
          originKind = 'private';
        } else {
          const scopes: Message['visibility'][] = [head.visibility, visible.visibility];
          if (plan.at && plan.at !== visible.topicId) {
            scopes.push(topicAudience(runtime, plan.at), topicAudience(runtime, visible.topicId));
          }
          const visibility = sharedVisibility(scopes);
          originKind = 'visible';
          originPlace = { topicId: visible.topicId, fromThread: head.id, ...(visibility ? { visibility } : {}) };
        }
      }
    }
  }

  if (kind === 'wait') {
    if (originKind === 'visible' && originPlace) {
      const originSafe = !!createPlaceVisibility(runtime, recipient, originPlace).resolveSafeMessage(where);
      return { place: originPlace, includeRequestLink: originSafe, redactWaitWhy: !originSafe };
    }
    if (originKind === 'private') {
      // Real message exists outside recipient's audience: never fall back to a wider floor; let caller escalate.
      return { place: undefined, includeRequestLink: false, redactWaitWhy: true, privateOrigin: true };
    }
    // Absent or missing/404 waiting message: send a fresh targeted todo directly in plan.at (never depends on started.where).
    if (topicAllowed(plan.at)) {
      return { place: { topicId: plan.at! }, includeRequestLink: false, redactWaitWhy: false };
    }
    return { place: undefined, includeRequestLink: false, redactWaitWhy: false };
  }

  // Escalation to assignee or creator: prefer plan.at, optionally falling back to home topic for creator.
  const targetTopic = topicAllowed(plan.at) ? plan.at : (homeTopicId && topicAllowed(homeTopicId) ? homeTopicId : undefined);
  if (!targetTopic) {
    const redact = originKind === 'private';
    return { place: undefined, includeRequestLink: false, redactWaitWhy: redact, privateOrigin: redact };
  }
  let fromThread: string | undefined;
  let visibility: Message['visibility'];
  if (!plan.waiting && targetTopic === plan.at) {
    const startMsgId = assignmentMessageId(plan, plan.trail.findLast(({ what }) => what === 'started')?.where);
    if (startMsgId) {
      const history = messages.forMember(recipient);
      const visible = history.get(startMsgId);
      const head = visible ? (visible.thread ? history.get(visible.thread) : visible) : undefined;
      if (visible && head && visible.topicId === targetTopic && head.topicId === targetTopic) {
        fromThread = head.id;
        visibility = sharedVisibility([head.visibility, visible.visibility]);
      }
    }
  }
  const place: ReminderPlace = { topicId: targetTopic, ...(fromThread ? { fromThread } : {}), ...(visibility ? { visibility } : {}) };
  // Redact waiting body/link whenever the origin is narrower than the actual delivery place's audience (even if `recipient` can see it).
  const originSafe = originKind === 'visible' && !!createPlaceVisibility(runtime, recipient, place).resolveSafeMessage(where);
  const redact = originKind === 'private' || (originKind === 'visible' && !originSafe);
  return {
    place,
    includeRequestLink: originSafe,
    redactWaitWhy: redact,
    ...(redact ? { privateOrigin: true } : {}),
  };
}

/** Backwards-compatible wrapper used by blocked-handoff delivery place resolution. */
export function reminderPlace(runtime: Ctx['runtime'], plan: Plan, recipient: string): ReminderPlace | undefined {
  return resolveDeliveryPlace(runtime, plan, recipient, plan.waiting ? 'wait' : 'escalate').place;
}

function excerptText(text: string, max = 48): string {
  const words = text.replace(/\s+/g, ' ').trim();
  return words.length > max ? `${words.slice(0, max)}…` : words;
}

/**
 * Context lines appended to member nudges and escalations: original handoff/floor, verifiable current plan state,
 * latest visible receipt, and a reminder to verify current state before acting. Every message reference and excerpt
 * is strictly gated by both the recipient's access and the delivery place's full audience so restricted floors never leak.
 */
function nudgeContextLines(
  runtime: Ctx['runtime'],
  plan: Plan,
  recipientId: string,
  place: ReminderPlace,
  whyShown: string,
  includeRequestLink: boolean,
  redactWaitWhy: boolean,
): string[] {
  const messages = runtime.get('messages'), members = runtime.get('members'), i18n = runtime.get('i18n');
  const nameOf = (id: string) => members.get(id)?.name ?? id;
  const { visibleInPlace, resolveSafeMessage } = createPlaceVisibility(runtime, recipientId, place);

  const lines: string[] = [];

  // 1. Original handoff / floor links (strictly filtered for place audience).
  const req = includeRequestLink ? resolveSafeMessage(waitRequest(plan)) : undefined;
  const started = resolveSafeMessage(plan.trail.findLast((s) => s.what === 'started')?.where);
  const links: string[] = [];
  if (req) {
    links.push(`[${i18n.render(ltext('plansAttention.request'))}](#${req.address})`);
    if (req.floorAddress !== req.address) {
      links.push(i18n.render(ltext('plansAttention.floor', { where: req.floorAddress })));
    } else if (started && started.floorAddress !== req.floorAddress) {
      links.push(i18n.render(ltext('plansAttention.floor', { where: started.floorAddress })));
    }
  } else if (started) {
    links.push(i18n.render(ltext('plansAttention.floor', { where: started.floorAddress })));
  }
  if (links.length) lines.push(links.join(' · '));

  // 2. Verifiable current plan state + latest trail step (redacting restricted step details).
  const stateText = i18n.render(ltext(`plansAttention.state.${plan.state}`));
  const lastStep = plan.trail.findLast((s) => s.what !== 'reminded') ?? plan.trail.at(-1);
  if (lastStep) {
    const actor = nameOf(lastStep.by);
    const whatText = i18n.render(ltext(`plansAttention.step.${lastStep.what}`));
    const stepSafe = lastStep.where ? !!resolveSafeMessage(lastStep.where) : !(lastStep.what === 'waiting' && redactWaitWhy);
    const stepWhy = stepSafe && lastStep.why?.trim() ? excerptText(lastStep.why) : '';
    const duplicateWhy = !!stepWhy && (stepWhy === whyShown.trim() || whyShown.includes(stepWhy));
    const sep = i18n.lang() === 'en' ? ': ' : '：';
    const trailText = `${actor} ${whatText}${stepWhy && !duplicateWhy ? `${sep}${stepWhy}` : ''}`;
    lines.push(i18n.render(ltext('plansAttention.status', { state: stateText, trail: trailText })));
  } else {
    lines.push(i18n.render(ltext('plansAttention.statusOnly', { state: stateText })));
  }

  // 3. Latest visible receipt across safe anchor floors and non-nudge trail records.
  const nudgeIds = new Set<string>();
  for (const s of plan.trail) {
    if (s.what === 'reminded' && s.where) {
      const id = s.where.split('/')[1];
      if (id) nudgeIds.add(id);
    }
  }
  if (plan.reminder) {
    const id = plan.reminder.split('/')[1];
    if (id) nudgeIds.add(id);
  }
  const candidateFloors = new Map<string, Message>();
  if (req) candidateFloors.set(req.floorAddress, req.head);
  if (started) candidateFloors.set(started.floorAddress, started.head);

  let floorReceipt: Message | undefined;
  const reader = messages.forMember(recipientId);
  for (const head of candidateFloors.values()) {
    let before = Number.MAX_SAFE_INTEGER;
    while (true) {
      const msgs = reader.page(head.topicId, { thread: head.id, before, limit: 50 });
      if (!msgs.length) break;
      let hit: Message | undefined;
      for (let i = msgs.length - 1; i >= 0; i--) {
        const m = msgs[i]!;
        if (m.seq === null || m.status === 'failed' || m.status === 'canceled') continue;
        if (nudgeIds.has(m.id) || !m.content.trim()) continue;
        if (!visibleInPlace(m)) continue;
        hit = m;
        break;
      }
      if (hit) {
        if (!floorReceipt || hit.createdAt > floorReceipt.createdAt) floorReceipt = hit;
        break;
      }
      const oldestSeq = msgs[0]!.seq;
      if (oldestSeq === null || !msgs[0]!.floorEarlier) break;
      before = oldestSeq;
    }
  }

  let trailReceipt: Message | undefined;
  for (let i = plan.trail.length - 1; i >= 0; i--) {
    const s = plan.trail[i]!;
    if (s.what === 'reminded' || !s.where) continue;
    const info = resolveSafeMessage(s.where);
    if (!info) continue;
    const m = info.message;
    if (m.seq === null || m.status === 'failed' || m.status === 'canceled') continue;
    if (nudgeIds.has(m.id) || !m.content.trim()) continue;
    trailReceipt = m;
    break;
  }

  const receiptMsg = floorReceipt && trailReceipt
    ? (floorReceipt.createdAt >= trailReceipt.createdAt ? floorReceipt : trailReceipt)
    : (floorReceipt ?? trailReceipt);
  if (receiptMsg && receiptMsg.id !== started?.message.id && receiptMsg.id !== req?.message.id) {
    const by = receiptMsg.from.kind === 'member' ? nameOf(receiptMsg.from.id) : receiptMsg.from.id;
    const where = address.message(receiptMsg.topicId, receiptMsg.id);
    lines.push(i18n.render(ltext('plansAttention.receipt', { where, by, excerpt: excerptText(receiptMsg.content) })));
  }

  // 4. Short reminder to verify current state before acting (no permanent system rule needed).
  lines.push(i18n.render(ltext('plansAttention.recheck', { id: plan.id })));

  return lines;
}

export function planNudge(
  runtime: Ctx['runtime'],
  plan: Plan,
  recipient: { id: string; handle: string },
  why: string,
  place: ReminderPlace,
  includeRequestLink = true,
  redactWaitWhy = false,
): Reminder {
  const i18n = runtime.get('i18n');
  const text = i18n.render(ltext('plansAttention.nudge', { handle: recipient.handle, plan: '#' + address.item('plans', plan.id), why }));
  const context = nudgeContextLines(runtime, plan, recipient.id, place, why, includeRequestLink, redactWaitWhy);
  return { ...place, targets: [recipient.id], content: [text, ...context].join('\n') };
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

/** The latest finished turn in the plan's work topic that counts as work on this plan. */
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
  const assignee = assigneeOf(plan) ?? plan.assignee ?? plan.trail.findLast(({ what }) => what === 'started')?.assignee;
  const getMessage = (id: string) => history.get(id, { includeDeleted: true });
  const { since, unanchored, related } = assignmentContext(plan, assignee, getMessage);
  const reminderId = assignmentMessageId(plan, plan.reminder ?? undefined);
  const matchesMember = (memberId: string) => !assignee || assignee === memberId;
  for (const { memberId, turn } of summariesOf ? summariesOf(topicId) : a2a.turnSummaries(topicId)) {
    if (!matchesMember(memberId) || turn.endedAt === null) continue;
    if (turn.endedAt < since) {
      if (assignee) break;
      continue;
    }
    const reply = getMessage(turn.replyId);
    if (!reply) continue;
    const read = reply.read;
    const independent = read.some((id) => id !== reminderId && related(id));
    if (reminderId && (reply.replyTo === reminderId || read.includes(reminderId)) && !independent && turn.status !== 'failed') continue;
    const failedReminder = turn.status === 'failed' && reminderId && a2a.turns(topicId, { turnId: turn.id, summary: true })[0]?.trace?.delivered[0] === reminderId;
    if (!failedReminder && !related(turn.replyId) && !independent && !related(reply.replyTo) && !unanchored(turn.startedAt, memberId)) continue;
    if (turn.status === 'failed' && !history.get(turn.replyId)) continue;
    return { memberId, turn, reply };
  }
  return undefined;
}

export type PlanProgressReader = ((plan: Plan, homeTopicId?: string) => Observation) & {
  /** Release any open SQLite turn iterators created during this read. */
  close(): void;
};

/** One live read of the board. Reuse topic facts within this read, never store derived signals in the book. */
export function planProgress(
  ctx: Ctx,
  plans: readonly Plan[],
  attentionMs: number,
  now = Date.now(),
  viewer?: string,
  opts?: {
    doneIds?: ReadonlySet<string>;
    patrol?: PatrolStore;
    openTarget?: (plan: Plan) => string;
    isOwnerAcceptance?: (plan: Plan) => boolean;
    hasPendingWaitCard?: (plan: Plan) => boolean;
  },
): PlanProgressReader {
  const { runtime } = ctx;
  const viewerId = viewer ?? OWNER_ID;
  const a2a = runtime.get('a2a'), topics = runtime.get('topics'), members = runtime.get('members');
  const history = runtime.get('messages').forMember(viewerId);
  const recovery = ctx.when('recovery');
  const health = ctx.when('memberHealth');
  const background = ctx.when('background');
  const i18n = runtime.get('i18n');
  const patrol = opts?.patrol;
  const openTarget = opts?.openTarget ?? ((plan: Plan) => address.item('plans', plan.id));
  const isOwnerAcceptance = opts?.isOwnerAcceptance ?? ((plan: Plan) =>
    isMemberWaiting(plan.waiting) && plan.waiting.on === OWNER_ID && plan.waiting.accept === true);
  const hasPendingWaitCard = opts?.hasPendingWaitCard ?? ((plan: Plan) => {
    if (!isMemberWaiting(plan.waiting) || !plan.waiting.where) return false;
    const msgId = plan.waiting.where.split('/')[1];
    if (!msgId) return false;
    const msg = runtime.get('messages').stored(msgId);
    return !!msg && msg.deletedAt === undefined
      && msg.parts.some((part) => part.type === 'card' && part.kind !== 'approval.plan-acceptance' && part.state === 'pending');
  });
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

  const floors = new Map<string, { since: number; heads: MessageHead[] }>();
  const headsOf = (topicId: string, minSince: number, reader = viewerId) => {
    const key = topicId + '/' + reader;
    const cached = floors.get(key);
    if (cached && cached.since <= minSince) return cached.heads;
    const heads = Number.isFinite(minSince) ? runtime.get('messages').forMember(reader).heads(topicId, minSince) : [];
    floors.set(key, { since: minSince, heads });
    return heads;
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
  const nameOf = (id: string) => id === OWNER_ID ? (members.get(OWNER_ID)?.name ?? '机主') : (members.get(id)?.name ?? id);

  const makeNotice = (plan: Plan, text: LText): OwnerNoticeSpec => ({
    key: planNoticeKey(plan.id),
    text: i18n.render(text),
    i18n: text,
    open: openTarget(plan),
  });

  const evaluate = (plan: Plan, homeTopicId?: string): Observation => {
    const assignee = assigneeOf(plan);
    const ownerAcceptance = plan.state === 'doing' && isOwnerAcceptance(plan);
    const handler = plan.state === 'doing'
      ? (plan.waiting
        ? (isMemberWaiting(plan.waiting)
          ? (plan.waiting.on === OWNER_ID ? (ownerAcceptance ? OWNER_ID : assignee) : plan.waiting.on)
          : undefined)
        : assignee)
      : undefined;
    const signals: PlanSignals = { ...(assignee ? { assignee } : {}), ...(handler ? { handler } : {}) };
    if (plan.at && topicArchived(topics.get(plan.at))) return { signals };

    if (plan.state === 'later') {
      const readiness = laterReadiness(plan, done, now);
      signals.laterBucket = readiness.bucket;
      if (readiness.ready) signals.ready = true;
      if (readiness.due) signals.due = true;
      if (readiness.nextAt !== undefined) return { signals, nextAt: readiness.nextAt };
      if (readiness.due) {
        return { signals, ownerNotice: makeNotice(plan, ltext('plansAttention.dueNotice', { title: plan.title })) };
      }
      return { signals };
    }
    if (plan.state !== 'doing') return { signals };

    const blocked = (reason: 'unavailable' | 'failure', detail?: string, withNotice = true): Observation => {
      const nextSignals: PlanSignals = { ...signals, activity: { kind: 'blocked', reason, ...(detail ? { detail } : {}) } };
      return {
        signals: nextSignals,
        ...(withNotice ? {
          ownerNotice: makeNotice(plan, ltext('plansAttention.blockedNotice', {
            title: plan.title,
            detail: detail ?? (reason === 'unavailable' ? '承接主题不可用' : '相关回合失败'),
          })),
        } : {}),
      };
    };

    const topic = plan.at ? topics.get(plan.at) : undefined;
    if (!topic || topic.deletedAt !== null) return blocked('unavailable');
    if (!a2a.worksIn(topic.id, viewerId)) return { signals };

    const assignment = assignmentContext(plan, assignee, getMessage);
    const { since, anchor, related, unanchored } = assignment;
    const reminderId = assignmentMessageId(plan, plan.reminder ?? undefined);
    const facts = factsFor(topic.id);
    const advancing = (reason: 'turn' | 'background' | 'unread' | 'retry'): Observation => ({
      signals: { ...signals, activity: { kind: 'advancing', reason } },
    });
    const readsPlan = (turn: ReturnType<typeof a2a.live>[number], inScope = related) =>
      inScope(turn.messageId) || inScope(turn.thread) || inScope(turn.replyTo) || turn.delivered.some(inScope);

    const createdBy = plan.trail[0]?.by;

    /**
     * Walk the unified 4-tier escalation chain (`handler -> assignee -> createdBy -> owner inbox`)
     * starting strictly after `curLevel`, skipping duplicates and unavailable/undeliverable agents.
     */
    const resolveEscalation = (
      roundKey: string,
      curLevel: EscalationLevel,
      displaySince: number,
      waitWhy: string,
      workedAt?: number,
      skipMemberHealthOwner = false,
    ): Pick<Observation, 'escalate' | 'ownerNotice' | 'nextAt'> => {
      const elapsed = formatElapsed(Math.max(0, now - displaySince));
      const handlerName = handler
        ? nameOf(handler)
        : (isExternalWaiting(plan.waiting) ? (plan.waiting.check.label || plan.waiting.check.op) : '未指定成员');
      const ownerWaitPrivate = !!plan.waiting && !!resolveDeliveryPlace(runtime, plan, OWNER_ID, 'wait').privateOrigin;
      const safeOwnerWhy = ownerWaitPrivate ? '存在受限可见的等待交办' : waitWhy;
      const ownerNoticeSpec = (): OwnerNoticeSpec => {
        if (isMemberWaiting(plan.waiting) && plan.waiting.on === OWNER_ID) {
          return makeNotice(plan, ltext('plansAttention.ownerWaitNotice', {
            title: plan.title, elapsed, why: safeOwnerWhy,
          }));
        }
        return makeNotice(plan, ltext('plansAttention.escalatedNotice', {
          title: plan.title, elapsed, who: handlerName, why: safeOwnerWhy,
        }));
      };
      if (curLevel >= 4) {
        return skipMemberHealthOwner ? {} : { ownerNotice: ownerNoticeSpec() };
      }
      if (handler === OWNER_ID || (isMemberWaiting(plan.waiting) && plan.waiting.on === OWNER_ID)) {
        return {
          escalate: { level: 4, target: OWNER_ID, role: 'owner', roundKey },
          ownerNotice: ownerNoticeSpec(),
        };
      }

      const ladder: { level: EscalationLevel; target: string; role: EscalationAction['role'] }[] = [];
      const seen = new Set<string>();
      const pushTier = (level: EscalationLevel, target: string | undefined, role: EscalationAction['role']) => {
        if (!target || seen.has(target)) return;
        seen.add(target);
        ladder.push({ level, target, role });
      };
      if (handler && handler !== OWNER_ID) pushTier(1, handler, 'handler');
      if (assignee && assignee !== OWNER_ID) pushTier(2, assignee, 'assignee');
      if (createdBy && createdBy !== OWNER_ID) pushTier(3, createdBy, 'creator');
      ladder.push({ level: 4, target: OWNER_ID, role: 'owner' });

      const skipped: string[] = [];
      for (const tier of ladder) {
        if (tier.level <= curLevel) continue;
        if (tier.level === 4) {
          if (skipMemberHealthOwner) return {};
          return {
            escalate: { level: 4, target: OWNER_ID, role: 'owner', roundKey },
            ownerNotice: ownerNoticeSpec(),
          };
        }
        const member = members.get(tier.target);
        if (!member || !member.enabled || !members.acceptsDelivery(tier.target)) {
          skipped.push(`${nameOf(tier.target)} 不可用`);
          continue;
        }
        const sinceFailure = health?.status(tier.target, viewerId).since;
        if (sinceFailure !== undefined && (workedAt === undefined || sinceFailure > workedAt)) {
          skipped.push(`${member.name} 账号/服务商异常`);
          continue;
        }
        const delivery = resolveDeliveryPlace(
          runtime,
          plan,
          tier.target,
          tier.level === 1 && plan.waiting ? 'wait' : 'escalate',
          tier.role === 'creator' ? homeTopicId : undefined,
        );
        if (!delivery.place) {
          skipped.push(`${member.name} 无法安全投递`);
          continue;
        }
        const safeWhy = delivery.redactWaitWhy ? i18n.render(ltext('plansAttention.privateWaitWhy')) : waitWhy;
        let reminder: Reminder;
        if (tier.level === 1) {
          reminder = planNudge(runtime, plan, member, safeWhy, delivery.place, delivery.includeRequestLink, delivery.redactWaitWhy);
        } else {
          const skipNote = skipped.length ? `，${skipped.join('、')}` : '';
          const key = tier.role === 'assignee' ? 'plansAttention.escalateAssignee' : 'plansAttention.escalateCreator';
          const text = i18n.render(ltext(key, {
            handle: member.handle,
            plan: '#' + address.item('plans', plan.id),
            who: handlerName,
            elapsed,
            skip: skipNote,
            why: safeWhy,
          }));
          const context = nudgeContextLines(runtime, plan, member.id, delivery.place, safeWhy, delivery.includeRequestLink, delivery.redactWaitWhy);
          reminder = { ...delivery.place, targets: [member.id], content: [text, ...context].join('\n') };
        }
        return {
          escalate: {
            level: tier.level,
            target: tier.target,
            role: tier.role,
            roundKey,
            isWaitNudge: tier.level === 1 && !!plan.waiting,
            reminder,
          },
          nextAt: now + attentionMs,
        };
      }
      return skipMemberHealthOwner ? {} : { ownerNotice: ownerNoticeSpec() };
    };

    const readPatrol = (roundKey: string, fallbackLastAt: number, workPrefix?: string) => {
      const entry = patrol?.get(plan.id);
      const sameRound = entry?.roundKey === roundKey;
      const curLevel: EscalationLevel = sameRound ? entry.level : 0;
      const curLastAt = sameRound ? entry.lastAt : fallbackLastAt;
      const baselineAt = (sameRound || (workPrefix && entry?.level === 0 && entry.roundKey.startsWith(workPrefix)))
        ? entry?.baselineAt
        : undefined;
      if (curLevel > 0) signals.escalation = { level: curLevel, lastAt: curLastAt };
      return { curLevel, curLastAt, baselineAt };
    };

    // ── Branch 1: Explicit declared waiting ────────────────────────────────
    if (plan.waiting) {
      const waiting = plan.waiting;
      const waitSeq = waiting.seq ?? 1;
      const roundKey = `wait:${waitSeq}`;
      if (isExternalWaiting(waiting)) {
        const label = waiting.check.label || waiting.check.op;
        if (waiting.until !== undefined) {
          if (waiting.until > now) {
            return {
              signals: { ...signals, activity: { kind: 'waiting', reason: 'external', detail: label } },
              nextAt: waiting.until,
              roundKey,
            };
          }
          const { curLevel, curLastAt, baselineAt } = readPatrol(roundKey, waiting.until);
          const dueNow = curLevel >= 4;
          const clockBase = curLevel === 0 ? Math.max(waiting.until, baselineAt ?? 0) : curLastAt;
          const deadline = clockBase + attentionMs;
          if (!dueNow && curLevel > 0 && deadline > now) {
            return {
              signals: { ...signals, activity: { kind: 'stalled', reason: 'external', detail: label } },
              nextAt: deadline,
              roundKey,
            };
          }
          const detailRef = waiting.check.url ? `${label}（${waiting.check.url}）` : label;
          return {
            signals: { ...signals, activity: { kind: 'stalled', reason: 'external', detail: label } },
            roundKey,
            ...resolveEscalation(roundKey, curLevel, waiting.since, `外部条件等待已超预计时间（${detailRef}）：${waiting.why}`),
          };
        }
        return {
          signals: { ...signals, activity: { kind: 'waiting', reason: 'external', detail: label } },
          roundKey,
        };
      }
      const { curLevel, curLastAt, baselineAt } = readPatrol(roundKey, waiting.until ?? waiting.since);

      // 1a. Explicit direct reply to THIS plan's own reminder message for THIS handoff seq.
      // Plain messages in the topic NEVER clear waiting (prevents releasing sibling plans in the same topic).
      const receipt = plan.reminder?.split('/')[1];
      const reminderMatchesSeq = !!plan.reminder && (plan.reminderSeq === undefined || plan.reminderSeq === waitSeq);
      if (receipt && reminderMatchesSeq) {
        const reader = viewer ?? waiting.on;
        const sent = runtime.get('messages').forMember(reader).get(receipt);
        if (sent && sent.seq !== null && sent.to.includes(waiting.on) && a2a.worksIn(sent.topicId, reader)) {
          const settled = (id: string) => !!runtime.get('messages').forMember(reader).get(id)?.read.includes(sent.id);
          const answer = headsOf(sent.topicId, sent.createdAt, reader).find((head) => head.seq !== null
            && head.seq > sent.seq!
            && head.from.kind === 'member' && head.from.id === waiting.on
            && head.status !== 'failed' && head.status !== 'canceled'
            && head.content.trim()
            && (head.replyTo === sent.id || head.thread === sent.id || settled(head.id)));
          if (answer) return { signals, answered: { ...answer, topicId: sent.topicId }, roundKey };
        }
      }

      // 1b. Check if the waited person is actively running a turn or job on this handoff -> pauses clock only.
      const request = waitRequest(plan);
      const askedId = request?.split('/')[1];
      const askedTopic = requestTopic(request) ?? topic.id;
      const remTopic = requestTopic(plan.reminder ?? undefined);
      const reader = viewer ?? waiting.on;
      const deliveryInfo = resolveDeliveryPlace(runtime, plan, reader, 'wait');
      const reviewing = (id?: string | null) => {
        if (!id) return false;
        if (id === receipt || id === askedId || id === deliveryInfo.place?.fromThread) return true;
        if (!askedId && related(id)) return true;
        const msg = (receipt || askedId) ? runtime.get('messages').forMember(reader).get(id) : undefined;
        return !!msg && (
          (receipt !== undefined && (msg.replyTo === receipt || msg.thread === receipt))
          || (askedId !== undefined && (msg.replyTo === askedId || (deliveryInfo.place?.fromThread !== undefined && msg.thread === deliveryInfo.place.fromThread)))
        );
      };
      for (const tid of new Set([askedTopic, topic.id, ...(remTopic ? [remTopic] : [])])) {
        if (factsFor(tid).live.some((turn) => turn.memberId === waiting.on && readsPlan(turn, reviewing))) return advancing('turn');
        if (factsFor(tid).jobs.some((job) => job.memberId === waiting.on && job.startedAt >= waiting.since && reviewing(job.thread))) return advancing('background');
      }

      // 1c. Scheduled (`until`) and standard wait clocks share the same 4-tier escalation path.
      // Mid-task wait on the owner with a bound pending choice/approval card stays calm until answered (unless `until` is set).
      if (waiting.on === OWNER_ID && !ownerAcceptance && hasPendingWaitCard(plan) && waiting.until === undefined) {
        return { signals: { ...signals, activity: { kind: 'waiting', reason: 'declared' } }, roundKey };
      }
      if (waiting.until !== undefined) {
        if (waiting.until > now) {
          return { signals: { ...signals, activity: { kind: 'waiting', reason: 'declared' } }, nextAt: waiting.until, roundKey };
        }
        if (waiting.on !== OWNER_ID && curLevel === 0) {
          return { signals: { ...signals, activity: { kind: 'stalled', reason: 'declared' } }, waitDue: true, roundKey };
        }
      }
      const dueNow = curLevel >= 4 || (waiting.until !== undefined && waiting.on === OWNER_ID);
      const clockBase = curLevel === 0 ? Math.max(waiting.since, baselineAt ?? 0) : curLastAt;
      const deadline = clockBase + attentionMs;
      if (!dueNow && deadline > now) {
        const stalled = waiting.until !== undefined || curLevel >= 2;
        return { signals: { ...signals, activity: { kind: stalled ? 'stalled' : 'waiting', reason: 'declared' } }, nextAt: deadline, roundKey };
      }
      return {
        signals: { ...signals, activity: { kind: 'stalled', reason: 'declared' } },
        roundKey,
        ...resolveEscalation(roundKey, curLevel, waiting.since, waiting.why),
      };
    }

    // ── Branch 2: Assignee working directly (no declared waiting) ──────────
    const unavailable = assignee
      ? (!members.get(assignee)?.enabled
        ? { suffix: 'unavail', detail: i18n.render(ltext('host.err.memberUnavailable')) }
        : !a2a.worksIn(topic.id, assignee)
          ? { suffix: 'notin', detail: i18n.render(ltext('host.err.memberNotInTopic')) }
          : undefined)
      : undefined;
    if (unavailable) {
      const roundKey = `work:${since}:${unavailable.suffix}`;
      const { curLevel } = readPatrol(roundKey, since);
      return {
        signals: { ...signals, activity: { kind: 'blocked', reason: 'unavailable', detail: unavailable.detail } },
        roundKey,
        ...resolveEscalation(roundKey, curLevel, since, unavailable.detail),
      };
    }

    const workPrefix = `work:${since}:`;
    const escalateIssue = (
      roundKey: string,
      issue: { failedAt: number; reason?: string | null },
      workedAt?: number,
      failedTurn?: true,
    ): Observation => {
      const { curLevel, curLastAt, baselineAt } = readPatrol(roundKey, issue.failedAt, workPrefix);
      const clockBase = curLevel === 0 ? Math.max(issue.failedAt, baselineAt ?? 0) : curLastAt;
      const nextAt = clockBase + attentionMs;
      const stateSignals: PlanSignals = {
        ...signals,
        activity: { kind: 'blocked', reason: 'failure', ...(issue.reason ? { detail: issue.reason } : {}) },
      };
      if (curLevel < 4 && nextAt > now) return { signals: stateSignals, nextAt, roundKey, ...(failedTurn ? { failedTurn } : {}) };
      return {
        signals: stateSignals,
        roundKey,
        ...(failedTurn ? { failedTurn } : {}),
        ...resolveEscalation(roundKey, curLevel, issue.failedAt, issue.reason ?? '成员回合失败', workedAt),
      };
    };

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
      const nextAt = Math.max(since, signals.lastWorkAt ?? 0, from) + attentionMs;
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
        if (issue) return escalateIssue(`work:${since}:${endedAt}`, issue, endedAt, true);
        const queued = unreadAt > endedAt ? pending(unreadAt) : undefined;
        if (queued) return { ...queued, failedTurn: true };
        return { ...blocked('failure', turn.error ?? undefined), failedTurn: true };
      }
      silent = !!anchor && found.turn.status === 'completed' && !hasContent(found.reply) && found.reply.read.includes(anchor);
    }

    const lastContinuedAt = plan.trail.findLast(({ what }) => what === 'continued')?.at ?? 0;
    const last = Math.max(since, signals.lastWorkAt ?? 0, lastContinuedAt);
    const registrar = plan.trail.findLast(({ what }) => what === 'started')?.by;
    const unstarted = !worked || (worked.turn.startedAt < since && worked.memberId === registrar);
    const memberIssue = assignee ? health?.status(assignee, viewerId).failures[0] : undefined;
    const blockedByMember = memberIssue && (!worked || worked.turn.endedAt === null || worked.turn.endedAt < memberIssue.failedAt)
      ? memberIssue : undefined;
    const queued = !blockedByMember || unreadAt > blockedByMember.failedAt ? pending(unreadAt) : undefined;
    if (queued) return queued;
    const roundKey = `work:${since}:${Math.max(signals.lastWorkAt ?? 0, lastContinuedAt)}`;
    if (blockedByMember) return escalateIssue(roundKey, blockedByMember, worked?.turn.endedAt ?? undefined);

    const { curLevel, curLastAt, baselineAt } = readPatrol(roundKey, last, workPrefix);
    const roundStart = Math.max(last, unreadAt);
    const clockBase = curLevel === 0 ? Math.max(roundStart, baselineAt ?? 0) : curLastAt;
    const nextAt = clockBase + attentionMs;
    signals.lastWorkAt = last;
    if (curLevel >= 4 || nextAt <= now) {
      const reason = unstarted ? 'unstarted' : 'idle';
      const why = i18n.render(ltext('plansAttention.idleNudge'));
      return {
        signals: { ...signals, activity: { kind: 'stalled', reason } },
        roundKey,
        ...resolveEscalation(roundKey, curLevel, roundStart, why, worked?.turn.endedAt ?? undefined),
      };
    }
    if (curLevel > 0) signals.activity = { kind: 'stalled', reason: unstarted ? 'unstarted' : 'idle' };
    else if (!unstarted && silent) signals.activity = { kind: 'stalled', reason: 'silent' };
    return { signals, nextAt, roundKey };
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

/**
 * Watches open plans, drives the unified 4-tier escalation chain, and maintains per-plan
 * owner inbox notices (`plans.item:<id>`) that auto-withdraw when resolved.
 */
export function watchPlanProgress(
  ctx: Ctx,
  sender: Sender,
  books: ProgressBooks,
  patrol: PatrolStore,
  openTarget: (home: Topic, plan: Plan) => string,
  attentionMs: number,
  update: {
    escalate(home: Topic, plan: Plan, action: EscalationAction): void;
    answered(home: Topic, plan: Plan, reply: PlanAnswer): void;
    /** A declared wait whose expected recovery time has arrived. */
    waitDue?(home: Topic, plan: Plan): void;
    /** An acceptance card or a returned delivery already has its own recipient. */
    hasSeparateNotice?(plan: Plan): boolean;
    /** Whether a doing plan's owner wait is formal acceptance/closeout rather than a mid-task question. */
    isOwnerAcceptance?(plan: Plan): boolean;
    /** Whether a doing plan's waiting.where points to a pending non-acceptance card (choice/approval). */
    hasPendingWaitCard?(plan: Plan): boolean;
    /** Plans whose turn has come: noted, with an arrangement, and ready/due. */
    ready?(plans: { topic: Topic; plan: Plan; rule: 'ready' | 'due' }[]): void;
    /** Plans whose live progress signals changed (added, updated, or cleared). */
    onSignalsChanged?(): void;
  },
): ProgressTracker {
  const notices = ctx.get('notices'), i18n = ctx.get('i18n');
  const members = ctx.get('members'), topics = ctx.get('topics'), a2a = ctx.get('a2a');
  ctx.effect(i18n.register('plansAttention', noticePacks));

  let workTopics = new Set<string>();
  const observations = new Map<string, { topic: Topic; plan: Plan; obs: Observation }>();
  const topicMembersSig = new Map<string, string>();
  const topicChannelSig = new Map<string, string>();
  let clock: NodeJS.Timeout | undefined;
  let pendingImmediate: NodeJS.Immediate | undefined;
  let lastSignalById = new Map<string, string>();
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
  const markMemberPlans = (memberId: string) => {
    let hit = false;
    for (const [planId, { plan, obs }] of observations) {
      if (plan.state !== 'doing') continue;
      if (obs.signals.assignee === memberId || (isMemberWaiting(plan.waiting) && plan.waiting.on === memberId)
        || plan.trail[0]?.by === memberId || !obs.signals.assignee) {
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

  const sentNoticeSig = new Map<string, string>();
  let seededSentNotices = false;

  function syncPerPlanNotices(items: { topic: Topic; plan: Plan; ownerNotice?: OwnerNoticeSpec }[]) {
    // Clean up legacy aggregate notice if still sitting in notices.json.
    if (notices.list().some((n) => n.key === LEGACY_NOTICE_KEY)) {
      notices.removeKey(LEGACY_NOTICE_KEY);
    }
    const desired = new Map<string, OwnerNoticeSpec>();
    for (const { plan, ownerNotice } of items) {
      if (!ownerNotice || update.hasSeparateNotice?.(plan)) continue;
      desired.set(ownerNotice.key, ownerNotice);
    }
    const existing = new Map(
      notices.list()
        .filter((n) => n.key?.startsWith(PLAN_NOTICE_PREFIX))
        .map((n) => [n.key!, n]),
    );
    if (!seededSentNotices) {
      seededSentNotices = true;
      for (const [key, n] of existing) {
        sentNoticeSig.set(key, JSON.stringify([n.open ?? '', n.i18n ?? n.text]));
      }
    }
    for (const key of existing.keys()) {
      if (!desired.has(key)) notices.removeKey(key);
    }
    for (const key of sentNoticeSig.keys()) {
      if (!desired.has(key)) sentNoticeSig.delete(key);
    }
    for (const [key, spec] of desired) {
      const sig = JSON.stringify([spec.open, spec.i18n ?? spec.text]);
      if (sentNoticeSig.get(key) === sig) continue;
      sentNoticeSig.set(key, sig);
      const prev = existing.get(key);
      if (prev && prev.open === spec.open && JSON.stringify(prev.i18n) === JSON.stringify(spec.i18n)) continue;
      notices.add({ key, from: sender, text: spec.text, i18n: spec.i18n, open: spec.open });
    }
  }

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

    const active = books.openEntries().filter(({ topic, plan }) => !planArchived(topics, topic, plan))
      .sort((a, b) => a.plan.id.localeCompare(b.plan.id));
    const activeIds = new Set(active.map(({ plan }) => plan.id));
    const doingIds = new Set(active.filter(({ plan }) => plan.state === 'doing').map(({ plan }) => plan.id));
    for (const id of observations.keys()) if (!activeIds.has(id)) observations.delete(id);
    patrol.prune(doingIds);

    const nextWorkTopics = new Set<string>();
    for (const { plan } of active) {
      if (plan.state !== 'doing' || !plan.at) continue;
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
      if (doneChanged && plan.state === 'later' && planRefs(plan.dependencies ?? '').length > 0) return true;
      if (evalTimer && prev.obs.nextAt !== undefined && prev.obs.nextAt <= now) return true;
      return planTopicsOf(topic, plan).some((id) => topicsChanged.has(id));
    });

    if (toEval.length) {
      const homeById = new Map(toEval.map(({ topic, plan }) => [plan.id, topic]));
      const read = planProgress(ctx, toEval.map(({ plan }) => plan), attentionMs, now, undefined, {
        doneIds: books.doneIds(),
        patrol,
        openTarget: (plan) => {
          const home = homeById.get(plan.id);
          return home ? openTarget(home, plan) : address.item('plans', plan.id);
        },
        isOwnerAcceptance: update.isOwnerAcceptance,
        hasPendingWaitCard: update.hasPendingWaitCard,
      });
      try {
        for (const { topic, plan } of toEval) observations.set(plan.id, { topic, plan, obs: read(plan, topic.id) });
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
    const nextSignalById = new Map<string, string>();
    for (const { plan, signals } of items) {
      nextSignalById.set(plan.id, JSON.stringify(signals));
    }
    const changedIds: string[] = [];
    for (const [id, sig] of nextSignalById) {
      if (lastSignalById.get(id) !== sig) changedIds.push(id);
    }
    for (const id of lastSignalById.keys()) {
      if (!nextSignalById.has(id)) changedIds.push(id);
    }
    lastSignalById = nextSignalById;
    if (changedIds.length) update.onSignalsChanged?.();
    const ready = items.flatMap(({ topic, plan, signals }) => plan.state === 'later' && plan.dispatch
      && !dispatchTargetArchived(topics, topic, plan.dispatch) && signals.laterBucket === 'ready'
      ? [{ topic, plan, rule: signals.ready ? 'ready' as const : 'due' as const }] : []);
    if (ready.length) update.ready?.(ready);

    syncPerPlanNotices(items);

    for (const { topic, plan, escalate, answered, waitDue } of items) {
      if (answered) update.answered(topic, plan, answered);
      else if (waitDue) update.waitDue?.(topic, plan);
      else if (escalate) {
        update.escalate(topic, plan, escalate);
        if (escalate.level === 4) {
          const entry = observations.get(plan.id);
          if (entry) entry.obs.signals.escalation = { level: 4, lastAt: now };
        }
      }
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
      if (markMemberPlans(id)) shouldSchedule = true;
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
      if (plan.state !== 'doing') continue;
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
    if (markMemberPlans(event.memberId)) schedule();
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
  ctx.use({
    phase: Phase.TURN_ENDED,
    handle({ turn }) { changedTopic(turn.topicId); },
    get: () => ({
      title: '刷新本主题规划的活跃进度与停滞判断',
      when: '成员回合结束后',
    }),
  });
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
    // Preserve persisted per-plan notices across plugin hot-reloads & host restarts;
    // the next refresh() reconciles and withdraws any resolved items.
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
