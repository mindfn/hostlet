import { address, hasContent, ltext, OWNER_ID, Phase, visibleTo } from 'hostlet/sdk';
import type { Ctx, Message, Sender, Topic, TurnSummary } from 'hostlet/sdk';
import {
  ACTION_CARD,
  actionCardData,
  actionCardPart,
  MAX_CONTINUE_EXTENSIONS,
  type EscalationLevel,
  type PlanActionIndex,
  type PlanActionKind,
  type PlanActionRole,
  type PlanActionRoundState,
  type PlanActionTier,
} from './action-cards.ts';
import { isExternalWaiting, isMemberWaiting } from './external-check.ts';
import type { Plan } from './index.ts';
import { planRefs } from './dependencies.ts';

export const activityKinds = ['advancing', 'waiting', 'stalled', 'blocked'] as const;
export const activityReasons = ['turn', 'unread', 'background', 'retry', 'silent', 'idle', 'unstarted', 'declared', 'external', 'failure', 'unavailable'] as const;
export type LaterBucket = 'ready' | 'conditions' | 'parked';

/** Single choke point for plan ownership (returns OWNER_ID until multi-user identities land). */
export const planOwnerOf = (_plan?: Pick<Plan, 'id'>): string => OWNER_ID;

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

export type DeliveryPlace = { topicId: string; fromThread?: string; visibility?: Message['visibility'] };

export interface PlanActionSpec {
  tier: PlanActionTier;
  kind: PlanActionKind;
  target: string;
  by: string;
  role: PlanActionRole;
  roundKey: string;
  title: string;
  why: string;
  elapsed?: string;
  handlerName?: string;
  skipNote?: string;
  isWaitNudge?: boolean;
  continueCount?: number;
  place: DeliveryPlace;
  includeRequestLink: boolean;
  redactWaitWhy: boolean;
}

export interface Observation {
  signals: PlanSignals;
  nextAt?: number;
  roundKey?: string;
  actionCard?: PlanActionSpec;
  /** A declared member wait whose expected recovery time has arrived. */
  waitDue?: true;
}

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
    claimNudge: '@{handle} 请跟进 {plan}。\n{why}',
    idleNudge: '停滞：无人推进。请继续工作、声明卡点，或更新规划状态。',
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
    claimNudge: '@{handle} Please follow up on {plan}.\n{why}',
    idleNudge: 'Stalled: no work in progress. Resume work, declare a blocker, or update the plan status.',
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

export function formatElapsed(ms: number): string {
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
  place?: DeliveryPlace;
  includeRequestLink: boolean;
  redactWaitWhy: boolean;
  privateOrigin?: boolean;
};

/**
 * Shared audience-safety guard for a message or card posted at `place` to `recipientId`.
 * Ensures no referenced message, floor head, waiting reason or excerpt is narrower than `place`'s actual audience.
 */
function createPlaceVisibility(runtime: Ctx['runtime'], recipientId: string, place: DeliveryPlace) {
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
  let originPlace: DeliveryPlace | undefined;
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
  const place: DeliveryPlace = { topicId: targetTopic, ...(fromThread ? { fromThread } : {}), ...(visibility ? { visibility } : {}) };
  const originSafe = originKind === 'visible' && !!createPlaceVisibility(runtime, recipient, place).resolveSafeMessage(where);
  const redact = originKind === 'private' || (originKind === 'visible' && !originSafe);
  return {
    place,
    includeRequestLink: originSafe,
    redactWaitWhy: redact,
    ...(redact ? { privateOrigin: true } : {}),
  };
}

/** Wrapper used by blocked-handoff delivery place resolution. */
export function reminderPlace(runtime: Ctx['runtime'], plan: Plan, recipient: string): DeliveryPlace | undefined {
  return resolveDeliveryPlace(runtime, plan, recipient, plan.waiting ? 'wait' : 'escalate').place;
}

function excerptText(text: string, max = 48): string {
  const words = text.replace(/\s+/g, ' ').trim();
  return words.length > max ? `${words.slice(0, max)}…` : words;
}

/**
 * Context lines included in member action cards and blocked-handoff claim messages: original handoff/floor,
 * verifiable current plan state, latest visible receipt, and a reminder to check `plans.get` before acting.
 * Every message reference and excerpt is gated by both the recipient's access and the delivery place's audience.
 */
export function actionContextLines(
  runtime: Ctx['runtime'],
  plan: Plan,
  recipientId: string,
  place: DeliveryPlace,
  whyShown: string,
  includeRequestLink: boolean,
  redactWaitWhy: boolean,
  excludeIds?: ReadonlySet<string>,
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
  const ignoredIds = new Set<string>(excludeIds ?? []);
  for (const s of plan.trail) {
    if (s.what === 'reminded' && s.where) {
      const id = s.where.split('/')[1];
      if (id) ignoredIds.add(id);
    }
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
        if (ignoredIds.has(m.id) || !m.content.trim()) continue;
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
    if (ignoredIds.has(m.id) || !m.content.trim()) continue;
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

  // 4. Short reminder to verify current state before acting.
  lines.push(i18n.render(ltext('plansAttention.recheck', { id: plan.id })));

  return lines;
}

/** Build the content passed to `a2a.claimBlockedHandoff` when recovering a depth-blocked handoff. */
export function blockedClaimContent(
  runtime: Ctx['runtime'],
  plan: Plan,
  recipient: { id: string; handle: string },
  why: string,
  place: DeliveryPlace,
  includeRequestLink = true,
  redactWaitWhy = false,
): string {
  const i18n = runtime.get('i18n');
  const text = i18n.render(ltext('plansAttention.claimNudge', {
    handle: recipient.handle,
    plan: '#' + address.item('plans', plan.id),
    why,
  }));
  const context = actionContextLines(runtime, plan, recipient.id, place, why, includeRequestLink, redactWaitWhy);
  return [text, ...context].join('\n');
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
 * The latest finished turn in the plan's work topic that counts as substantive work on this plan.
 * Non-failed turns triggered solely by `approval.plan-action` cards are excluded so a plain-text reply
 * to an action card never fakes progress or closes the card; failed action-card turns still surface as blocked.
 */
export function latestWork(
  runtime: Ctx['runtime'],
  plan: Plan,
  viewer: string,
  summariesOf?: (topicId: string) => Iterable<{ memberId: string; turn: TurnSummary }>,
  actionCardIds?: ReadonlySet<string>,
): { memberId: string; turn: TurnSummary; reply: Message } | undefined {
  const a2a = runtime.get('a2a');
  const topicId = plan.at;
  if (!topicId) return undefined;
  const history = runtime.get('messages').forMember(viewer);
  const assignee = assigneeOf(plan) ?? plan.assignee ?? plan.trail.findLast(({ what }) => what === 'started')?.assignee;
  const getMessage = (id: string) => history.get(id, { includeDeleted: true });
  const { since, unanchored, related } = assignmentContext(plan, assignee, getMessage);
  const isActionCard = (id?: string | null) => !!id && !!actionCardIds?.has(id);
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
    const triggeredByAction = isActionCard(reply.replyTo) || read.some(isActionCard);
    const independent = read.some((id) => !isActionCard(id) && related(id));
    if (triggeredByAction && !independent && turn.status !== 'failed') continue;
    const failedAction = turn.status === 'failed'
      && !!actionCardIds?.size
      && (a2a.turns(topicId, { turnId: turn.id, summary: true })[0]?.trace?.delivered.some(isActionCard) ?? false);
    if (!failedAction && !related(turn.replyId) && !independent && !related(reply.replyTo) && !unanchored(turn.startedAt, memberId)) continue;
    if (turn.status === 'failed' && !history.get(turn.replyId)) continue;
    return { memberId, turn, reply };
  }
  return undefined;
}

const EMPTY_ROUND: PlanActionRoundState = {
  closedTier: 0,
  lastContinueTier: 0,
  lastAt: 0,
  continueCount: 0,
  ownerSettled: false,
};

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
    actionIndex?: PlanActionIndex;
    startedAt?: number;
    isOwnerAcceptance?: (plan: Plan) => boolean;
    hasPendingWaitCard?: (plan: Plan) => boolean;
  },
): PlanProgressReader {
  const { runtime } = ctx;
  const viewerId = viewer ?? OWNER_ID;
  const a2a = runtime.get('a2a'), topics = runtime.get('topics'), members = runtime.get('members');
  const history = runtime.get('messages').forMember(viewerId);
  const background = ctx.when('background');
  const i18n = runtime.get('i18n');
  const actionIndex = opts?.actionIndex;
  const baseline = opts?.startedAt !== undefined && opts.startedAt <= now ? opts.startedAt : 0;
  const isOwnerAcceptance = opts?.isOwnerAcceptance ?? ((plan: Plan) =>
    isMemberWaiting(plan.waiting) && plan.waiting.on === planOwnerOf(plan) && plan.waiting.accept === true);
  const hasPendingWaitCard = opts?.hasPendingWaitCard ?? ((plan: Plan) => {
    if (!isMemberWaiting(plan.waiting) || !plan.waiting.where) return false;
    const msgId = plan.waiting.where.split('/')[1];
    if (!msgId) return false;
    const msg = runtime.get('messages').stored(msgId);
    return !!msg && msg.deletedAt === undefined
      && msg.parts.some((part) => part.type === 'card' && part.kind !== 'approval.plan-acceptance' && part.kind !== ACTION_CARD && part.state === 'pending');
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
  const roundStateOf = (planId: string, roundKey: string): PlanActionRoundState =>
    actionIndex ? actionIndex.roundState(planId, roundKey) : EMPTY_ROUND;

  const ownerPlaceOf = (plan: Plan, owner: string, homeTopicId?: string): DeliveryPlace => {
    const work = plan.at ? topics.get(plan.at) : undefined;
    const topicId = work && work.deletedAt === null && work.archivedAt === null ? work.id : (homeTopicId ?? plan.at ?? '');
    if (!topicId) return { topicId: '' };
    if (plan.state === 'doing' && topicId === plan.at) {
      const ownerHistory = runtime.get('messages').forMember(owner);
      const replyWhere = plan.trail.findLast((step) => (step.what === 'waiting' || step.what === 'started')
        && step.where?.startsWith(address.topic(topicId) + '/'))?.where;
      const replyId = replyWhere?.split('/')[1];
      const msg = replyId ? ownerHistory.get(replyId) : undefined;
      if (msg && msg.topicId === topicId && (!msg.visibility || msg.visibility === 'all')) {
        const head = msg.thread ? ownerHistory.get(msg.thread) : msg;
        if (head && head.topicId === topicId && (!head.visibility || head.visibility === 'all')) {
          return { topicId, fromThread: head.id };
        }
      }
    }
    return { topicId };
  };

  const evaluate = (plan: Plan, homeTopicId?: string): Observation => {
    const owner = planOwnerOf(plan);
    const assignee = assigneeOf(plan);
    const ownerAcceptance = plan.state === 'doing' && isOwnerAcceptance(plan);
    const handler = plan.state === 'doing'
      ? (plan.waiting
        ? (isMemberWaiting(plan.waiting)
          ? (plan.waiting.on === owner ? (ownerAcceptance ? owner : assignee) : plan.waiting.on)
          : undefined)
        : assignee)
      : undefined;
    const signals: PlanSignals = { ...(assignee ? { assignee } : {}), ...(handler ? { handler } : {}) };
    if (plan.at && topicArchived(topics.get(plan.at))) return { signals };

    // ── Later plans (due intervention card) ────────────────────────────────
    if (plan.state === 'later') {
      const readiness = laterReadiness(plan, done, now);
      signals.laterBucket = readiness.bucket;
      if (readiness.ready) signals.ready = true;
      if (readiness.due) signals.due = true;
      if (readiness.nextAt !== undefined) return { signals, nextAt: readiness.nextAt };
      if (readiness.due) {
        const roundKey = `due:${plan.when ?? ''}`;
        const rs = roundStateOf(plan.id, roundKey);
        if (rs.ownerSettled || rs.settling) return { signals, roundKey };
        return {
          signals,
          roundKey,
          actionCard: {
            tier: 4,
            kind: 'due',
            target: owner,
            by: owner,
            role: 'owner',
            roundKey,
            title: plan.title,
            why: plan.when ?? '',
            place: { topicId: homeTopicId ?? plan.at ?? '' },
            includeRequestLink: false,
            redactWaitWhy: false,
          },
        };
      }
      return { signals };
    }
    if (plan.state !== 'doing') return { signals };

    // ── Work topic deleted / unavailable ───────────────────────────────────
    const topic = plan.at ? topics.get(plan.at) : undefined;
    if (!topic || topic.deletedAt !== null) {
      const roundKey = 'blocked:topic-unavailable';
      const rs = roundStateOf(plan.id, roundKey);
      const nextSignals: PlanSignals = { ...signals, activity: { kind: 'blocked', reason: 'unavailable' } };
      if (rs.ownerSettled || rs.settling) {
        if (rs.ownerSettled) nextSignals.escalation = { level: 4, lastAt: rs.lastAt };
        return { signals: nextSignals, roundKey };
      }
      if (rs.pending) nextSignals.escalation = { level: rs.pending.data.tier, lastAt: rs.pending.message.createdAt };
      return {
        signals: nextSignals,
        roundKey,
        actionCard: {
          tier: 4,
          kind: 'blocked',
          target: owner,
          by: owner,
          role: 'owner',
          roundKey,
          title: plan.title,
          why: '承接主题不可用',
          place: { topicId: homeTopicId ?? '' },
          includeRequestLink: false,
          redactWaitWhy: false,
        },
      };
    }
    if (!a2a.worksIn(topic.id, viewerId)) return { signals };

    const actionCardIds = actionIndex?.cardIdsFor(plan.id);
    const isActionCard = (id?: string | null) => !!id && !!actionCardIds?.has(id);
    const assignment = assignmentContext(plan, assignee, getMessage);
    const { since, anchor, related, unanchored } = assignment;
    const facts = factsFor(topic.id);
    const advancing = (reason: 'turn' | 'background' | 'unread' | 'retry'): Observation => ({
      signals: { ...signals, activity: { kind: 'advancing', reason } },
    });
    const readsPlan = (turn: ReturnType<typeof a2a.live>[number], inScope = related) => {
      // A live turn woken solely by an action card never counts as substantive advancing work.
      if (turn.delivered.length > 0 && turn.delivered.every(isActionCard)) return false;
      return inScope(turn.messageId) || inScope(turn.thread) || inScope(turn.replyTo)
        || turn.delivered.some((id) => !isActionCard(id) && inScope(id));
    };

    const createdBy = plan.trail[0]?.by;

    /**
     * Walk the unified 4-tier escalation chain (`handler -> assignee -> createdBy -> owner`)
     * derived purely from channel action cards for `roundKey`, skipping unavailable/undeliverable agents.
     */
    const resolveTierCard = (
      roundKey: string,
      rs: PlanActionRoundState,
      displaySince: number,
      waitWhy: string,
      defaultOwnerKind: 'owner-escalate' | 'owner-wait' | 'blocked',
    ): Pick<Observation, 'actionCard'> => {
      const elapsed = formatElapsed(Math.max(0, now - displaySince));
      const handlerName = handler
        ? nameOf(handler)
        : (isExternalWaiting(plan.waiting) ? (plan.waiting.check.label || plan.waiting.check.op) : '未指定成员');
      const ownerWaitPrivate = !!plan.waiting && !!resolveDeliveryPlace(runtime, plan, owner, 'wait').privateOrigin;
      const safeOwnerWhy = ownerWaitPrivate ? i18n.render(ltext('plansAttention.privateWaitWhy')) : waitWhy;
      const ownerPlace = ownerPlaceOf(plan, owner, homeTopicId);
      const ownerCard = (kind: 'owner-escalate' | 'owner-wait' | 'blocked'): PlanActionSpec => ({
        tier: 4,
        kind,
        target: owner,
        by: owner,
        role: 'owner',
        roundKey,
        title: plan.title,
        why: safeOwnerWhy,
        elapsed,
        handlerName,
        place: ownerPlace,
        includeRequestLink: !ownerWaitPrivate,
        redactWaitWhy: ownerWaitPrivate,
      });

      // Keep an existing pending card in this roundKey alive (do not supersede or re-send).
      if (rs.pending) {
        signals.escalation = { level: rs.pending.data.tier, lastAt: rs.pending.message.createdAt };
        if (rs.pending.data.tier === 4) {
          const kind = rs.pending.data.kind === 'owner-wait' || rs.pending.data.kind === 'blocked'
            ? rs.pending.data.kind : 'owner-escalate';
          return { actionCard: ownerCard(kind) };
        }
        return {
          actionCard: {
            tier: rs.pending.data.tier,
            kind: rs.pending.data.kind,
            target: rs.pending.card.to?.[0] ?? '',
            by: rs.pending.card.by ?? owner,
            role: rs.pending.data.role ?? 'handler',
            roundKey,
            title: plan.title,
            why: waitWhy,
            elapsed,
            handlerName,
            continueCount: rs.continueCount,
            place: { topicId: rs.pending.message.topicId },
            includeRequestLink: false,
            redactWaitWhy: false,
          },
        };
      }

      if (rs.ownerSettled || rs.settling) {
        if (rs.ownerSettled) signals.escalation = { level: 4, lastAt: rs.lastAt };
        return {};
      }

      // Compute the effective closed tier respecting Clay Red Line #2 (cap consecutive "continue" clicks).
      let curLevel: EscalationLevel = rs.closedTier;
      if (rs.continueCount > 0 && rs.lastContinueTier > rs.closedTier) {
        curLevel = rs.continueCount < MAX_CONTINUE_EXTENSIONS
          ? (rs.lastContinueTier - 1) as EscalationLevel
          : rs.lastContinueTier;
      }

      if (curLevel >= 4 || handler === owner || (isMemberWaiting(plan.waiting) && plan.waiting.on === owner)) {
        const ownerKind = isMemberWaiting(plan.waiting) && plan.waiting.on === owner ? 'owner-wait' : defaultOwnerKind;
        return { actionCard: ownerCard(ownerKind) };
      }

      const ladder: { level: PlanActionTier; target: string; role: PlanActionRole }[] = [];
      const seen = new Set<string>();
      const pushTier = (level: PlanActionTier, target: string | undefined, role: PlanActionRole) => {
        if (!target || seen.has(target)) return;
        seen.add(target);
        ladder.push({ level, target, role });
      };
      if (handler && handler !== owner) pushTier(1, handler, 'handler');
      if (assignee && assignee !== owner) pushTier(2, assignee, 'assignee');
      if (createdBy && createdBy !== owner) pushTier(3, createdBy, 'creator');
      ladder.push({ level: 4, target: owner, role: 'owner' });

      const skipped: string[] = [];
      for (const tier of ladder) {
        if (tier.level <= curLevel) continue;
        if (tier.level === 4) return { actionCard: ownerCard(defaultOwnerKind) };
        const member = members.get(tier.target);
        if (!member || !member.enabled || !members.acceptsDelivery(tier.target)) {
          skipped.push(`${nameOf(tier.target)} 不可用`);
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
        const by = tier.level === 1 && isMemberWaiting(plan.waiting)
          ? ((assignee && assignee !== tier.target ? assignee : undefined)
            ?? (createdBy && createdBy !== tier.target ? createdBy : undefined)
            ?? owner)
          : tier.level <= 2
            ? ((createdBy && createdBy !== tier.target ? createdBy : undefined) ?? owner)
            : owner;
        return {
          actionCard: {
            tier: tier.level,
            kind: tier.level === 1 ? 'nudge' : 'escalate',
            target: tier.target,
            by,
            role: tier.role,
            roundKey,
            title: plan.title,
            why: safeWhy,
            elapsed,
            handlerName,
            skipNote: skipped.length ? `，${skipped.join('、')}` : '',
            isWaitNudge: tier.level === 1 && !!plan.waiting,
            continueCount: rs.continueCount,
            place: delivery.place,
            includeRequestLink: delivery.includeRequestLink,
            redactWaitWhy: delivery.redactWaitWhy,
          },
        };
      }
      return { actionCard: ownerCard(defaultOwnerKind) };
    };

    // ── Branch 1: Explicit declared waiting ────────────────────────────────
    if (plan.waiting) {
      const waiting = plan.waiting;
      const waitSeq = waiting.seq ?? 1;
      const roundKey = `wait:${waitSeq}`;
      const rs = roundStateOf(plan.id, roundKey);

      if (isExternalWaiting(waiting)) {
        const label = waiting.check.label || waiting.check.op;
        if (waiting.until === undefined) {
          return {
            signals: { ...signals, activity: { kind: 'waiting', reason: 'external', detail: label } },
            roundKey,
          };
        }
        if (waiting.until > now) {
          return {
            signals: { ...signals, activity: { kind: 'waiting', reason: 'external', detail: label } },
            nextAt: waiting.until,
            roundKey,
          };
        }
        const detailRef = waiting.check.url ? `${label}（${waiting.check.url}）` : label;
        const why = `外部条件等待已超预计时间（${detailRef}）：${waiting.why}`;
        if (rs.pending) {
          return {
            signals: { ...signals, activity: { kind: 'stalled', reason: 'external', detail: label } },
            roundKey,
            ...resolveTierCard(roundKey, rs, waiting.since, why, 'owner-escalate'),
          };
        }
        if (rs.ownerSettled || rs.settling) {
          if (rs.ownerSettled) signals.escalation = { level: 4, lastAt: rs.lastAt };
          return {
            signals: { ...signals, activity: { kind: 'stalled', reason: 'external', detail: label } },
            roundKey,
          };
        }
        if (rs.continueCount > 0 && rs.lastContinueTier > rs.closedTier) {
          const deadline = rs.lastContinuedAt! + attentionMs;
          if (deadline > now) {
            signals.escalation = { level: rs.lastContinueTier, lastAt: rs.lastContinuedAt! };
            return {
              signals: { ...signals, activity: { kind: 'stalled', reason: 'external', detail: label } },
              nextAt: deadline,
              roundKey,
            };
          }
        }
        return {
          signals: { ...signals, activity: { kind: 'stalled', reason: 'external', detail: label } },
          roundKey,
          ...resolveTierCard(roundKey, rs, waiting.since, why, 'owner-escalate'),
        };
      }

      // Member / owner wait: keep pending action card alive regardless of woken turn.
      if (rs.pending) {
        const stalled = rs.pending.data.tier >= 2 || (waiting.until !== undefined && waiting.until <= now);
        const resolved = resolveTierCard(roundKey, rs, waiting.since, waiting.why, 'owner-escalate');
        return {
          signals: { ...signals, activity: { kind: stalled ? 'stalled' : 'waiting', reason: 'declared' } },
          roundKey,
          ...resolved,
        };
      }
      if (rs.ownerSettled || rs.settling) {
        if (rs.ownerSettled) signals.escalation = { level: 4, lastAt: rs.lastAt };
        return {
          signals: { ...signals, activity: { kind: 'stalled', reason: 'declared' } },
          roundKey,
        };
      }

      // Check if the waited person is actively running a substantive turn or job on this handoff.
      const request = waitRequest(plan);
      const askedId = request?.split('/')[1];
      const askedTopic = requestTopic(request) ?? topic.id;
      const reader = viewer ?? waiting.on;
      const deliveryInfo = resolveDeliveryPlace(runtime, plan, reader, 'wait');
      const reviewing = (id?: string | null) => {
        if (!id || isActionCard(id)) return false;
        if (id === askedId || id === deliveryInfo.place?.fromThread) return true;
        if (!askedId && related(id)) return true;
        const msg = askedId ? runtime.get('messages').forMember(reader).get(id) : undefined;
        return !!msg && (msg.replyTo === askedId
          || (deliveryInfo.place?.fromThread !== undefined && msg.thread === deliveryInfo.place.fromThread));
      };
      for (const tid of new Set([askedTopic, topic.id])) {
        if (factsFor(tid).live.some((turn) => turn.memberId === waiting.on && readsPlan(turn, reviewing))) return advancing('turn');
        if (factsFor(tid).jobs.some((job) => job.memberId === waiting.on && job.startedAt >= waiting.since && reviewing(job.thread))) return advancing('background');
      }

      // Mid-task wait on the owner with a bound pending choice/approval card stays calm until answered (unless `until` is set).
      if (waiting.on === owner && !ownerAcceptance && hasPendingWaitCard(plan) && waiting.until === undefined) {
        return { signals: { ...signals, activity: { kind: 'waiting', reason: 'declared' } }, roundKey };
      }

      // Scheduled (`until`) waits fire `waitDue` once when due (for quota check / blocked handoff claim / handback).
      if (waiting.until !== undefined) {
        if (waiting.until > now) {
          return { signals: { ...signals, activity: { kind: 'waiting', reason: 'declared' } }, nextAt: waiting.until, roundKey };
        }
        if (waiting.on !== owner && rs.closedTier === 0 && rs.continueCount === 0) {
          return { signals: { ...signals, activity: { kind: 'stalled', reason: 'declared' } }, waitDue: true, roundKey };
        }
      }

      // Extension grace window after member clicked "continue".
      if (rs.continueCount > 0 && rs.lastContinueTier > rs.closedTier) {
        const deadline = rs.lastContinuedAt! + attentionMs;
        if (deadline > now) {
          signals.escalation = { level: rs.lastContinueTier, lastAt: rs.lastContinuedAt! };
          return {
            signals: { ...signals, activity: { kind: rs.lastContinueTier >= 2 ? 'stalled' : 'waiting', reason: 'declared' } },
            nextAt: deadline,
            roundKey,
          };
        }
      } else if (rs.closedTier === 0) {
        const dueNow = waiting.until !== undefined && waiting.on === owner;
        const clockBase = Math.max(waiting.since, baseline);
        const deadline = clockBase + attentionMs;
        if (!dueNow && deadline > now) {
          return {
            signals: { ...signals, activity: { kind: waiting.until !== undefined ? 'stalled' : 'waiting', reason: 'declared' } },
            nextAt: deadline,
            roundKey,
          };
        }
      }

      const resolved = resolveTierCard(roundKey, rs, waiting.since, waiting.why, 'owner-escalate');
      return {
        signals: { ...signals, activity: { kind: 'stalled', reason: 'declared' } },
        roundKey,
        ...resolved,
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
      const rs = roundStateOf(plan.id, roundKey);
      const resolved = resolveTierCard(roundKey, rs, since, unavailable.detail, 'blocked');
      return {
        signals: { ...signals, activity: { kind: 'blocked', reason: 'unavailable', detail: unavailable.detail } },
        roundKey,
        ...resolved,
      };
    }

    const matchesMember = (memberId: string) => !assignee || assignee === memberId;
    const unreadAt = facts.unread.reduce((latest, { memberId, messageId }) => {
      if (!matchesMember(memberId) || isActionCard(messageId)) return latest;
      const at = getMessage(messageId)?.createdAt ?? 0;
      return related(messageId) || unanchored(at, memberId) ? Math.max(latest, at) : latest;
    }, 0);
    const pendingUnread = (from: number): Observation | undefined => {
      const nextAt = Math.max(since, signals.lastWorkAt ?? 0, from) + attentionMs;
      return from && nextAt > now ? { ...advancing('unread'), nextAt } : undefined;
    };

    const found = latestWork(runtime, plan, viewerId, summariesOf, actionCardIds);

    // Sub-branch 2a: Latest work ended in a failed turn.
    if (found && found.turn.status === 'failed') {
      const endedAt = found.turn.endedAt!;
      signals.lastWorkAt = endedAt;
      const roundKey = `work:${since}:${endedAt}`;
      const rs = roundStateOf(plan.id, roundKey);
      const stateSignals = (): PlanSignals => ({
        ...signals,
        activity: { kind: 'blocked', reason: 'failure', ...(found.turn.error ? { detail: found.turn.error } : {}) },
      });
      if (rs.pending) {
        const resolved = resolveTierCard(roundKey, rs, endedAt, found.turn.error ?? '成员回合失败', 'blocked');
        return { signals: stateSignals(), roundKey, ...resolved };
      }
      if (facts.retries.some((retry) => retry.turnId === found.turn.id)) return advancing('retry');
      if (facts.live.some((turn) => matchesMember(turn.memberId) && (
        readsPlan(turn) || unanchored(turn.startedAt, turn.memberId)
      ))) return advancing('turn');
      if (facts.jobs.some((job) => matchesMember(job.memberId) && job.startedAt >= since && (
        related(job.thread) || unanchored(job.startedAt, job.memberId)
      ))) return advancing('background');
      const queued = unreadAt > endedAt ? pendingUnread(unreadAt) : undefined;
      if (queued) return queued;
      if (rs.ownerSettled || rs.settling) {
        if (rs.ownerSettled) signals.escalation = { level: 4, lastAt: rs.lastAt };
        return { signals: stateSignals(), roundKey };
      }
      if (rs.continueCount > 0 && rs.lastContinueTier > rs.closedTier) {
        const deadline = rs.lastContinuedAt! + attentionMs;
        if (deadline > now) {
          signals.escalation = { level: rs.lastContinueTier, lastAt: rs.lastContinuedAt! };
          return { signals: stateSignals(), nextAt: deadline, roundKey };
        }
      } else if (rs.closedTier === 0) {
        const clockBase = Math.max(endedAt, baseline);
        const nextAt = clockBase + attentionMs;
        if (nextAt > now) return { signals: stateSignals(), nextAt, roundKey };
      }
      const resolved = resolveTierCard(roundKey, rs, endedAt, found.turn.error ?? '成员回合失败', 'blocked');
      return { signals: stateSignals(), roundKey, ...resolved };
    }

    // Sub-branch 2b: Direct work stall / idle / unstarted.
    let silent = false;
    if (found) {
      signals.lastWorkAt = found.turn.endedAt!;
      silent = !!anchor && found.turn.status === 'completed' && !hasContent(found.reply) && found.reply.read.includes(anchor);
    }
    const lastContinuedAt = plan.trail.findLast(({ what }) => what === 'continued')?.at ?? 0;
    const last = Math.max(since, signals.lastWorkAt ?? 0, lastContinuedAt);
    const registrar = plan.trail.findLast(({ what }) => what === 'started')?.by;
    const unstarted = !found || (found.turn.startedAt < since && found.memberId === registrar);
    const roundKey = `work:${since}:${Math.max(signals.lastWorkAt ?? 0, lastContinuedAt)}`;
    const rs = roundStateOf(plan.id, roundKey);
    const idleReason = unstarted ? 'unstarted' : 'idle';
    const idleWhy = i18n.render(ltext('plansAttention.idleNudge'));

    // Keep pending action card alive regardless of its woken turn.
    if (rs.pending) {
      signals.lastWorkAt = last;
      const resolved = resolveTierCard(roundKey, rs, Math.max(last, unreadAt), idleWhy, 'owner-escalate');
      return {
        signals: { ...signals, activity: { kind: 'stalled', reason: idleReason } },
        roundKey,
        ...resolved,
      };
    }

    if (facts.live.some((turn) => matchesMember(turn.memberId) && (
      readsPlan(turn) || unanchored(turn.startedAt, turn.memberId)
    ))) return advancing('turn');
    if (facts.jobs.some((job) => matchesMember(job.memberId) && job.startedAt >= since && (
      related(job.thread) || unanchored(job.startedAt, job.memberId)
    ))) return advancing('background');
    const queued = pendingUnread(unreadAt);
    if (queued) return queued;

    signals.lastWorkAt = last;
    if (rs.ownerSettled || rs.settling) {
      if (rs.ownerSettled) signals.escalation = { level: 4, lastAt: rs.lastAt };
      return { signals: { ...signals, activity: { kind: 'stalled', reason: idleReason } }, roundKey };
    }

    if (rs.continueCount > 0 && rs.lastContinueTier > rs.closedTier) {
      const deadline = rs.lastContinuedAt! + attentionMs;
      if (deadline > now) {
        signals.escalation = { level: rs.lastContinueTier, lastAt: rs.lastContinuedAt! };
        return { signals, nextAt: deadline, roundKey };
      }
    } else if (rs.closedTier === 0) {
      const roundStart = Math.max(last, unreadAt);
      const clockBase = Math.max(roundStart, baseline);
      const nextAt = clockBase + attentionMs;
      if (nextAt > now) {
        if (!unstarted && silent) signals.activity = { kind: 'stalled', reason: 'silent' };
        return { signals, nextAt, roundKey };
      }
    }

    const resolved = resolveTierCard(roundKey, rs, Math.max(last, unreadAt), idleWhy, 'owner-escalate');
    return {
      signals: { ...signals, activity: { kind: 'stalled', reason: idleReason } },
      roundKey,
      ...resolved,
    };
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
  /** Plugin startup timestamp baseline used to prevent post-restart tier-1 bursts. */
  startedAt: number;
}

/**
 * Watches open plans and drives the unified `approval.plan-action` card lifecycle
 * (member tier 1–3 nudge/escalation cards and owner tier 4 intervention cards).
 */
export function watchPlanProgress(
  ctx: Ctx,
  _sender: Sender,
  books: ProgressBooks,
  actionIndex: PlanActionIndex,
  attentionMs: number,
  update: {
    /** Reconcile desired action cards (close superseded pending cards, send newly desired cards). */
    syncActionCards(items: ({ topic: Topic; plan: Plan } & Observation)[], now: number): { planId: string; tier: PlanActionTier; at: number }[];
    /** A declared member wait whose expected recovery time has arrived. */
    waitDue?(home: Topic, plan: Plan): void;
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
  const i18n = ctx.get('i18n');
  const members = ctx.get('members'), topics = ctx.get('topics'), a2a = ctx.get('a2a');
  ctx.effect(i18n.register('plansAttention', noticePacks));

  const startedAt = Date.now();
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
  let pending = false, stopped = false, hasInitialized = false, inSync = false;
  const memberSigs = new Map<string, { status: string; name: string }>();
  let memberSigsSeeded = false;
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
    if (!memberSigsSeeded) seedMemberSigs();

    const active = books.openEntries().filter(({ topic, plan }) => !planArchived(topics, topic, plan))
      .sort((a, b) => a.plan.id.localeCompare(b.plan.id));
    const activeIds = new Set(active.map(({ plan }) => plan.id));
    for (const id of observations.keys()) if (!activeIds.has(id)) observations.delete(id);

    const nextWorkTopics = new Set<string>();
    for (const { plan } of active) {
      if (plan.state !== 'doing' || !plan.at) continue;
      nextWorkTopics.add(plan.at);
      const waitTopic = requestTopic(waitRequest(plan));
      if (waitTopic) nextWorkTopics.add(waitTopic);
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
      const read = planProgress(ctx, toEval.map(({ plan }) => plan), attentionMs, now, undefined, {
        doneIds: books.doneIds(),
        actionIndex,
        startedAt,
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

    const ready = items.flatMap(({ topic, plan, signals }) => plan.state === 'later' && plan.dispatch
      && !dispatchTargetArchived(topics, topic, plan.dispatch) && signals.laterBucket === 'ready'
      ? [{ topic, plan, rule: signals.ready ? 'ready' as const : 'due' as const }] : []);
    if (ready.length) update.ready?.(ready);

    inSync = true;
    let sent: { planId: string; tier: PlanActionTier; at: number }[];
    try {
      sent = update.syncActionCards(items, now);
    } finally {
      inSync = false;
    }
    for (const id of workTopics) topicChannelSig.set(id, channelSig(id));
    for (const { planId, tier, at } of sent) {
      const entry = observations.get(planId);
      if (entry) entry.obs.signals.escalation = { level: tier, lastAt: at };
    }

    const nextSignalById = new Map<string, string>();
    for (const { plan } of active) {
      const obs = observations.get(plan.id)?.obs;
      if (obs) nextSignalById.set(plan.id, JSON.stringify(obs.signals));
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

    for (const { topic, plan, waitDue } of items) {
      if (waitDue) update.waitDue?.(topic, plan);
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
  ctx.on('card.answered', ({ card }) => {
    if (inSync) return;
    const data = actionCardData(card);
    if (!data) return;
    dirtyPlans.add(data.plan);
    schedule();
  });
  ctx.on('card.closed', ({ card }) => {
    if (inSync || card.closeReason === 'superseded') return;
    const data = actionCardData(card);
    if (!data) return;
    dirtyPlans.add(data.plan);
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
    if (event?.name && event.name !== 'background' && event.name !== 'cards') return;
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
      if (prev && prev.status === next.status) continue;
      if (markMemberPlans(id)) shouldSchedule = true;
    }
    if (shouldSchedule) schedule();
  });
  ctx.on('channel.updated', ({ topicId }) => {
    if (inSync || !workTopics.has(topicId)) return;
    const sig = channelSig(topicId);
    if (sig === topicChannelSig.get(topicId)) return;
    topicChannelSig.set(topicId, sig);
    dirtyTopics.add(topicId);
    schedule();
  });
  ctx.on('message.appended', ({ message }) => { if (!inSync) changedTopic(message.topicId); });
  ctx.on('message.changed', ({ message }) => {
    if (inSync) return;
    const data = actionCardData(actionCardPart(message));
    if (data) {
      dirtyPlans.add(data.plan);
      schedule();
      return;
    }
    changedTopic(message.topicId);
  });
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
  };
  ctx.on('host.stopping', stop);
  ctx.effect(stop);
  ctx.onReady(markAll);

  return {
    startedAt,
    flush(now = Date.now()) {
      if (stopped || !ctx.runtime.ready) return;
      let hasDue = false;
      if (hasInitialized && !pending && !dirtyAll && !dirtyTopics.size && !dirtyPlans.size && !dirtyTimer) {
        for (const { obs } of observations.values()) {
          if (obs.nextAt !== undefined && obs.nextAt <= now) {
            hasDue = true;
            break;
          }
        }
      }
      if (!hasInitialized || pending || dirtyAll || dirtyTopics.size || dirtyPlans.size || dirtyTimer || hasDue) {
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
