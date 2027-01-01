import { address, hasContent, ltext, OWNER_ID, Phase, visibleTo } from 'hostlet/sdk';
import type { Ctx, Lang, Message, Sender, Topic, TurnSummary } from 'hostlet/sdk';
import {
  ACTION_CARD, actionCardData, actionCardPart, MAX_CONTINUE_EXTENSIONS,
  type EscalationLevel, type PlanActionIndex, type PlanActionKind, type PlanActionRole, type PlanActionRoundState, type PlanActionTier,
} from './action-cards.ts';
import { isExternalWaiting, isMemberWaiting } from './external-check.ts';
import type { Plan } from './index.ts';
import { planRefs } from './dependencies.ts';

export const activityKinds = ['advancing', 'waiting', 'stalled', 'blocked'] as const;
export const activityReasons = ['turn', 'unread', 'background', 'retry', 'busy', 'silent', 'idle', 'unstarted', 'declared', 'external', 'failure', 'unavailable'] as const;
export type LaterBucket = 'ready' | 'conditions' | 'parked';

/** Single choke point for plan ownership (returns OWNER_ID until multi-user identities land). */
export const planOwnerOf = (_plan?: Pick<Plan, 'id'>): string => OWNER_ID;

export interface PlanSignals {
  assignee?: string;
  handler?: string;
  ready?: true;
  due?: true;
  laterBucket?: LaterBucket;
  activity?: { kind: typeof activityKinds[number]; reason: typeof activityReasons[number]; detail?: string };
  lastWorkAt?: number;
  escalation?: { level: EscalationLevel; lastAt: number };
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
    return { bucket: 'ready', ...(hasRefs ? { ready: true as const } : {}), ...(hasWhen ? { due: true as const } : {}) };
  }
  if ((hasRefs && !refsMet) || (hasWhen && !whenMet) || !!plan.trigger?.trim() || (!!plan.dependencies?.trim() && !hasRefs)) {
    return { bucket: 'conditions', ...(nextAt !== undefined ? { nextAt } : {}) };
  }
  return { bucket: 'parked' };
}

export const plansAttentionPacks = {
  zh: {
    colon: '：',
    listSep: '、',
    skipPrefix: '，{items}',
    claimNudge: '@{handle} 请跟进 {plan}。\n{why}',
    idleNudge: '停滞：无人推进。请继续工作、声明卡点，或更新规划状态。',
    request: '原交办',
    floor: '原楼：#{where}',
    privateWaitWhy: '存在受限可见的等待交办',
    status: '当前状态：{state}（最近经过：{trail}）',
    statusOnly: '当前状态：{state}',
    receipt: '最近可见回执：#{where}（{by}：「{excerpt}」）',
    recheck: '执行前请先用 plans.get（id: "{id}"）核实当前状态与最近进展，确认仍需处理后再执行。',
    waitReturn: '@{handle} 等 {name} 处理 {plan} 已到期（{why}），但对方当前仍不可用，已交还你继续推进或转派。',
    topicUnavailable: '承接主题不可用',
    turnFailed: '成员回合失败',
    extOverdue: '外部条件等待已超预计时间（{ref}）：{why}',
    unassigned: '未指定成员',
    ownerFallback: '机主',
    memberUnavailable: '{name} 不可用',
    memberUndeliverable: '{name} 无法安全投递',
    waitDueUndeliverable: '等 {name} 已到期，但对方与原跟进人均不可投递（{why}）',
    state: { later: '记着', doing: '在做', done: '做完', dropped: '不做了' },
    step: {
      noted: '登记', started: '开工交办', done: '标为做完', dropped: '放弃', reopened: '退回记着', retitled: '改标题',
      moved: '挪动归属', mentioned: '提到', suspended: '暂挂', resumed: '恢复', waiting: '声明等待', continued: '继续推进',
      reminded: '催办', checked: '记录验收', acceptanceAsked: '发起验收卡', sourceCorrected: '订正出处',
    },
    card: {
      titleNudge: '请跟进 · {title}',
      titleEscalate: '请介入推进 · {title}',
      titleDue: '规划到期 · {title}',
      titleOwnerWait: '等你处理 · {title}',
      titleBlocked: '规划受阻 · {title}',
      titleStalled: '规划停滞 · {title}',
      headNudge: '请跟进规划 {link}：\n{why}',
      headEscalate: '规划 {link} 当前卡在 {handler}（已过 {elapsed}{skipNote}）：{why}。',
      continueNote: '\n\n本轮已确认继续推进 {count}/{max} 次；本次超时仍无实质进展将自动升级。',
      guideWait: '如已通过 plan_set 结束等待或更新状态，本卡会自动关闭；否则请调用 cards.answer 作答本卡（选择「继续推进」或「交回负责人」）。',
      guideWork: '如已通过 plan_set 更新规划状态，本卡会自动关闭；若仍在原楼继续处理，请调用 cards.answer 作答本卡（选择「继续推进」或「提请上游介入」）。',
      bodyDue: '{link} 已到达约定时间（{when}），可安排开工或调整时间。',
      bodyDueDesc: '说明：{desc}',
      bodyOwnerWait: '{link} 已等你处理 {elapsed}：{why}',
      bodyOwnerWaitHint: '批准将把下方输入文字直接转交并唤醒负责人继续推进；拒绝则暂缓并退回规划（later）。',
      openRequest: '打开原交办',
      bodyBlocked: '{link} 当前受阻（{why}），请介入重新投递、改派、退回规划或结项。',
      bodyStalled: '{link} 已停滞 {elapsed}（当前卡在 {handler}：{why}），请介入重新投递、改派、退回规划或结项。',
      noCandidates: '当前主题暂无可改派的可用成员，可先退回规划或调整主题成员后再改派。',
      fieldPlan: '规划', fieldAssignee: '负责人', fieldPrevAssignee: '原负责人', fieldHandler: '当前处理',
      fieldBlocker: '当前卡点', fieldStalled: '已停滞', fieldWaited: '已等待', fieldDuration: '已持续', fieldWhen: '约定时间',
      optContinue: '继续推进', optContinueDetail: '已接手处理，本轮继续跟进（不唤醒上游）',
      optReturn: '交回负责人', optReturnDetail: '结束对你的等待并交回负责人继续推进（可在 text 补充说明）',
      optEscalate: '提请上游介入', optEscalateDetail: '当前无法推进，立即升级给下一级负责人或规划主人（可在 text 补充原因）',
      optStart: '立即开工', optStartDetail: '按执行安排或在归属主题下开子主题开工交办',
      optClearWhen: '清空时间，转为先不做', optClearWhenDetail: '清除定时，继续留在规划列表',
      optRedeliver: '重新投递给原负责人（{name}）', optRedeliverDetail: '原负责人当前可用，重新发送交办并唤醒继续跟进（可在下方填写补充说明）',
      optRedeliverDetailClearWait: '原负责人当前可用，将结束当前等待、重新发送交办并唤醒继续跟进（可在下方填写补充说明）',
      optReassign: '换成员接手', optReassignDetail: '选择当前主题可用的新成员接手并重新交办',
      optReopen: '退回规划（later）', optReopenDetail: '暂缓执行，退回规划列表',
      optDone: '标为做完', optDoneDetail: '直接将此规划标为已完成（可在下方填写结项说明）',
      optDrop: '放弃（dropped）', optDropDetail: '不再继续，标为放弃（可在下方填写原因）',
      reassignTitle: '选择接手成员', reassignLabel: '接手成员', reassignDesc: '从当前主题可用成员中选择新负责人',
      approveConfirm: '确认选择', approveRun: '执行所选操作', approveOwnerReply: '答复并交回负责人',
      rejectReturn: '无法处理，交回负责人', rejectEscalate: '无法处理，提请上游介入',
      rejectDue: '暂不处理，忽略本次到期', rejectOwnerWait: '暂缓，退回规划（later）', rejectIgnore: '暂不介入，忽略本轮',
    },
    outcome: {
      invalid: '卡片数据无效', missing: '规划已不存在', notDoing: '规划已不在进行中，无需处理',
      ownerOnly: '仅规划归属人可操作此介入卡', changed: '规划状态已变化，无需再处理', pickOne: '请选择要执行的操作',
      superseded: '规划状态已更新，当前无需在这张卡上处理', staleState: '这张卡已经不再对应当前规划状态',
      continued: '已确认继续推进（本轮第 {count}/{max} 次确认）',
      handoffWhy: '交回负责人：{text}', handoffDefault: '已交回负责人',
      returned: '已结束等待并交回负责人', escalated: '已提请上游介入处理',
      dueIgnored: '已忽略本次到期提醒', started: '已开工交办至「{topic}」',
      startedWoke: '已开工交办至「{topic}」（{woke}）', whenCleared: '已清空到期时间，规划保留为先不做',
      ownerReplyWhy: '机主答复并交回：{text}', ownerReplyDefault: '机主已处理并交回负责人',
      ownerReplied: '已答复并交回负责人继续推进', ownerDeferredWhy: '机主暂缓，退回规划',
      deferred: '已暂缓，退回规划（later）', ignored: '已暂不介入，忽略本轮提醒',
      redelivered: '已重新投递给 {name} 继续跟进',
      reassigned: '已改派给 {name} 继续跟进', reopenDefault: '机主退回规划', reopened: '已退回规划（later）',
      done: '已标为做完', dropDefault: '机主放弃该规划', dropped: '已放弃（dropped）',
      topicClosed: '目标主题已归档或不可用，无法改派',
      memberStale: '所选成员当前已不可用或不在该主题中，请刷新或选择其他成员',
      cannotReassign: '规划状态已变化，无法改派',
    },
  },
  en: {
    colon: ': ',
    listSep: ', ',
    skipPrefix: ', {items}',
    claimNudge: '@{handle} Please follow up on {plan}.\n{why}',
    idleNudge: 'Stalled: no work in progress. Resume work, declare a blocker, or update the plan status.',
    request: 'Original handoff',
    floor: 'Original thread: #{where}',
    privateWaitWhy: 'A restricted waiting handoff exists',
    status: 'Current status: {state} (latest trail: {trail})',
    statusOnly: 'Current status: {state}',
    receipt: 'Latest visible receipt: #{where} ({by}: "{excerpt}")',
    recheck: 'Before acting, check plans.get (id: "{id}") and recent progress to confirm this still needs work.',
    waitReturn: '@{handle} The wait on {name} for {plan} is due ({why}), but they are still unavailable. Returned to you to continue or reassign.',
    topicUnavailable: 'Work topic unavailable',
    turnFailed: 'Member turn failed',
    extOverdue: 'External condition wait exceeded estimate ({ref}): {why}',
    unassigned: 'unassigned',
    ownerFallback: 'Owner',
    memberUnavailable: '{name} unavailable',
    memberUndeliverable: '{name} cannot be safely notified',
    waitDueUndeliverable: 'Wait on {name} is due, but neither handler nor assignee is reachable ({why})',
    state: { later: 'Planned', doing: 'In progress', done: 'Done', dropped: 'Dropped' },
    step: {
      noted: 'noted', started: 'started', done: 'marked done', dropped: 'dropped', reopened: 'reopened', retitled: 'retitled',
      moved: 'moved', mentioned: 'mentioned', suspended: 'suspended', resumed: 'resumed', waiting: 'declared waiting', continued: 'resumed work',
      reminded: 'nudged', checked: 'recorded check', acceptanceAsked: 'requested acceptance', sourceCorrected: 'corrected source',
    },
    card: {
      titleNudge: 'Follow up · {title}',
      titleEscalate: 'Intervene · {title}',
      titleDue: 'Plan due · {title}',
      titleOwnerWait: 'Waiting on you · {title}',
      titleBlocked: 'Plan blocked · {title}',
      titleStalled: 'Plan stalled · {title}',
      headNudge: 'Please follow up on #{address}:\n{why}',
      headEscalate: 'Plan #{address} is stuck with {handler} ({elapsed}{skipNote}): {why}.',
      continueNote: '\n\nContinued {count}/{max} times in this round; next timeout without progress will escalate.',
      guideWait: 'Updating plan status via plan_set closes this card automatically; otherwise answer this card with cards.answer ("Continue" or "Return to assignee").',
      guideWork: 'Updating plan status via plan_set closes this card automatically; otherwise answer this card with cards.answer ("Continue" or "Escalate upstream").',
      bodyDue: 'Plan #{address} reached its scheduled time ({when}). Start it now or clear the schedule.',
      bodyDueDesc: 'Details: {desc}',
      bodyOwnerWait: 'Plan #{address} has been waiting on you for {elapsed}: {why}',
      bodyOwnerWaitHint: 'Approve to forward your text and wake the assignee; reject to defer and return the plan to planned (later).',
      openRequest: 'Open original handoff',
      bodyBlocked: 'Plan #{address} is blocked ({why}). Redeliver, reassign, return to planned, or close it.',
      bodyStalled: 'Plan #{address} has stalled for {elapsed} (stuck with {handler}: {why}). Redeliver, reassign, return to planned, or close it.',
      noCandidates: 'No available member to reassign in this topic. Return to planned or adjust topic members first.',
      fieldPlan: 'Plan', fieldAssignee: 'Assignee', fieldPrevAssignee: 'Previous assignee', fieldHandler: 'Handler',
      fieldBlocker: 'Blocker', fieldStalled: 'Stalled', fieldWaited: 'Waited', fieldDuration: 'Duration', fieldWhen: 'Scheduled',
      optContinue: 'Continue', optContinueDetail: 'Picked up and continuing work in this round',
      optReturn: 'Return to assignee', optReturnDetail: 'Clear the wait and return to the assignee',
      optEscalate: 'Escalate upstream', optEscalateDetail: 'Escalate immediately to the next tier or plan owner',
      optStart: 'Start now', optStartDetail: 'Launch via dispatch or a new subtopic under home',
      optClearWhen: 'Clear schedule', optClearWhenDetail: 'Remove due time and keep in planned',
      optRedeliver: 'Redeliver to {name}', optRedeliverDetail: 'Current assignee is available; resend the handoff and wake them to continue (optional note below)',
      optRedeliverDetailClearWait: 'Current assignee is available; clears the current wait, resends the handoff, and wakes them to continue (optional note below)',
      optReassign: 'Reassign member', optReassignDetail: 'Pick an available member in this topic and re-handoff',
      optReopen: 'Return to planned (later)', optReopenDetail: 'Defer work and move back to planned',
      optDone: 'Mark done', optDoneDetail: 'Mark this plan completed (optional note below)',
      optDrop: 'Drop plan', optDropDetail: 'Cancel this plan (optional reason below)',
      reassignTitle: 'Select new assignee', reassignLabel: 'New assignee', reassignDesc: 'Pick an available member in this topic',
      approveConfirm: 'Confirm', approveRun: 'Run selected action', approveOwnerReply: 'Reply & return to assignee',
      rejectReturn: 'Cannot handle, return to assignee', rejectEscalate: 'Cannot handle, escalate upstream',
      rejectDue: 'Ignore this reminder', rejectOwnerWait: 'Defer, return to planned', rejectIgnore: 'Ignore for this round',
    },
    outcome: {
      invalid: 'Invalid card data', missing: 'Plan no longer exists', notDoing: 'Plan is no longer in progress',
      ownerOnly: 'Only the plan owner can act on this intervention card', changed: 'Plan status changed; no action needed',
      pickOne: 'Select an action to perform', superseded: 'Plan updated; this card is no longer needed',
      staleState: 'This card no longer matches the current plan state',
      continued: 'Confirmed continuing ({count}/{max} in this round)',
      handoffWhy: 'Returned to assignee: {text}', handoffDefault: 'Returned to assignee',
      returned: 'Wait cleared and returned to assignee', escalated: 'Escalated upstream',
      dueIgnored: 'Ignored due reminder', started: 'Started in "{topic}"',
      startedWoke: 'Started in "{topic}" ({woke})', whenCleared: 'Schedule cleared; plan kept in planned',
      ownerReplyWhy: 'Owner replied: {text}', ownerReplyDefault: 'Owner handled and returned to assignee',
      ownerReplied: 'Replied and returned to assignee', ownerDeferredWhy: 'Deferred by owner',
      deferred: 'Deferred and returned to planned', ignored: 'Ignored for this round',
      redelivered: 'Redelivered to {name} to continue',
      reassigned: 'Reassigned to {name}', reopenDefault: 'Returned to planned by owner', reopened: 'Returned to planned',
      done: 'Marked done', dropDefault: 'Dropped by owner', dropped: 'Dropped',
      topicClosed: 'Target topic is archived or unavailable',
      memberStale: 'Selected member is unavailable or not in this topic',
      cannotReassign: 'Plan status changed; cannot reassign',
    },
  },
};

export function formatElapsed(ms: number, lang: Lang = 'zh'): string {
  const mins = Math.max(1, Math.round(ms / 60_000));
  if (mins < 60) return lang === 'en' ? `${mins} min` : `${mins} 分钟`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return lang === 'en' ? `${hours} hr` : `${hours} 小时`;
  const days = Math.floor(hours / 24);
  return lang === 'en' ? `${days} d` : `${days} 天`;
}

function assignmentMessageId(plan: Plan, where?: string): string | undefined {
  if (!plan.at) return undefined;
  const prefix = address.topic(plan.at) + '/';
  return where?.startsWith(prefix) ? where.slice(prefix.length) : undefined;
}

export const waitRequest = (plan: Plan) => {
  if (!plan.waiting) return undefined;
  if (plan.waiting.where) return plan.waiting.where;
  if (plan.waiting.seq !== undefined || !isMemberWaiting(plan.waiting)) return undefined;
  const step = plan.trail.findLast((s) => s.what === 'waiting');
  return step && step.at === plan.waiting.since && step.waitingOn === plan.waiting.on ? step.where : undefined;
};

export const requestTopic = (where?: string) => where?.split('/')[0]?.slice('chat-'.length);
type TopicLookup = { get(id: string): Topic | undefined };
export const topicArchived = (topic: Topic | undefined): boolean => !!topic && topic.archivedAt !== null;
export const planArchived = (topics: TopicLookup, home: Topic, plan: Pick<Plan, 'at'>): boolean =>
  home.archivedAt !== null || (!!plan.at && topicArchived(topics.get(plan.at)));
export const dispatchTargetArchived = (topics: TopicLookup, home: Topic, dispatch?: Plan['dispatch']): boolean => {
  if (!dispatch) return false;
  const targetId = dispatch.mode === 'existing' ? dispatch.topic : (dispatch.parent ?? home.id);
  return !!targetId && topicArchived(topics.get(targetId));
};
export const sharedVisibility = (scopes: Message['visibility'][], isLocal?: (id: string) => boolean): Message['visibility'] => {
  const list = scopes.find((scope): scope is string[] => Array.isArray(scope));
  if (list) return list.filter((id) => scopes.every((scope) => visibleTo(scope, id, isLocal)));
  return scopes.includes('local') ? 'local' : undefined;
};
export function topicAudience(runtime: Ctx['runtime'], topicId: string): string[] | undefined {
  const only = runtime.get('topics').get(topicId)?.members;
  return only?.length ? [...new Set([...only, ...runtime.get('members').list().filter((m) => m.kind === 'person').map((m) => m.id)])] : undefined;
}
export function assigneeOf(plan: Pick<Plan, 'state' | 'assignee' | 'trail'>): string | undefined {
  return plan.state === 'doing' ? (plan.assignee ?? plan.trail.findLast(({ what }) => what === 'started')?.assignee) : undefined;
}

export type DeliveryResolution = {
  place?: DeliveryPlace;
  includeRequestLink: boolean;
  redactWaitWhy: boolean;
  privateOrigin?: boolean;
};

/** Audience-safety guard ensuring no referenced message, floor, wait reason, or excerpt leaks past `place`. */
function createPlaceVisibility(runtime: Ctx['runtime'], recipientId: string, place: DeliveryPlace) {
  const topics = runtime.get('topics'), a2a = runtime.get('a2a'), messages = runtime.get('messages'), members = runtime.get('members');
  const isPerson = (id: string) => id === OWNER_ID || members.get(id)?.kind === 'person';
  const placeTopicOnly = topics.get(place.topicId)?.members;

  const visibleInPlace = (msg: Pick<Message, 'topicId' | 'visibility' | 'deletedAt'>): boolean => {
    if (msg.deletedAt !== undefined) return false;
    const topic = topics.get(msg.topicId);
    if (!topic || topic.deletedAt !== null) return false;
    if (!a2a.worksIn(msg.topicId, recipientId) || !visibleTo(msg.visibility, recipientId, members.isLocal)) return false;
    if (Array.isArray(place.visibility)) {
      return place.visibility.every((id) => visibleTo(msg.visibility, id, members.isLocal) && (isPerson(id) || a2a.worksIn(msg.topicId, id)));
    }
    if (place.visibility === 'local') {
      if (Array.isArray(msg.visibility)) return false;
    } else if (msg.visibility && msg.visibility !== 'all') return false;
    if (topic.members?.length && msg.topicId !== place.topicId) {
      if (!placeTopicOnly?.length) return false;
      const allowed = new Set(topic.members);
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
    return { message: stored, head, address: address.message(stored.topicId, stored.id), floorAddress: address.message(head.topicId, head.id) };
  };

  return { visibleInPlace, resolveSafeMessage };
}

/** Determine a safe delivery place without leaking restricted messages or silencing plans on 404 origins. */
export function resolveDeliveryPlace(
  runtime: Ctx['runtime'], plan: Plan, recipient: string, kind: 'wait' | 'escalate', homeTopicId?: string,
): DeliveryResolution {
  const topics = runtime.get('topics'), a2a = runtime.get('a2a'), messages = runtime.get('messages'), members = runtime.get('members');
  const topicAllowed = (id: string | undefined) => {
    const topic = id ? topics.get(id) : undefined;
    return !!topic && topic.archivedAt === null && topic.deletedAt === null && a2a.worksIn(id!, recipient);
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
      const head = visible ? (visible.thread ? history.get(visible.thread) : visible) : undefined;
      if (!visible || !head || head.topicId !== visible.topicId || !topicAllowed(stored.topicId)) {
        originKind = 'private';
      } else {
        const scopes: Message['visibility'][] = [head.visibility, visible.visibility];
        if (plan.at && plan.at !== visible.topicId) scopes.push(topicAudience(runtime, plan.at), topicAudience(runtime, visible.topicId));
        const visibility = sharedVisibility(scopes, members.isLocal);
        originKind = 'visible';
        originPlace = { topicId: visible.topicId, fromThread: head.id, ...(visibility ? { visibility } : {}) };
      }
    }
  }

  if (kind === 'wait') {
    if (originKind === 'visible' && originPlace) {
      const originSafe = !!createPlaceVisibility(runtime, recipient, originPlace).resolveSafeMessage(where);
      return { place: originPlace, includeRequestLink: originSafe, redactWaitWhy: !originSafe };
    }
    if (originKind === 'private') return { place: undefined, includeRequestLink: false, redactWaitWhy: true, privateOrigin: true };
    return { place: topicAllowed(plan.at) ? { topicId: plan.at! } : undefined, includeRequestLink: false, redactWaitWhy: false };
  }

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
        visibility = sharedVisibility([head.visibility, visible.visibility], members.isLocal);
      }
    }
  }
  const place: DeliveryPlace = { topicId: targetTopic, ...(fromThread ? { fromThread } : {}), ...(visibility ? { visibility } : {}) };
  const originSafe = originKind === 'visible' && !!createPlaceVisibility(runtime, recipient, place).resolveSafeMessage(where);
  const redact = originKind === 'private' || (originKind === 'visible' && !originSafe);
  return { place, includeRequestLink: originSafe, redactWaitWhy: redact, ...(redact ? { privateOrigin: true } : {}) };
}

const excerptText = (text: string, max = 48) => {
  const words = text.replace(/\s+/g, ' ').trim();
  return words.length > max ? `${words.slice(0, max)}…` : words;
};

/** Context lines included in member action cards and blocked-handoff claim messages (strictly audience-gated). */
export function actionContextLines(
  runtime: Ctx['runtime'], plan: Plan, recipientId: string, place: DeliveryPlace,
  whyShown: string, includeRequestLink: boolean, redactWaitWhy: boolean, excludeIds?: ReadonlySet<string>,
): string[] {
  const messages = runtime.get('messages'), members = runtime.get('members'), i18n = runtime.get('i18n');
  const tr = (key: string, args?: Record<string, unknown>) => i18n.render(ltext(`plansAttention.${key}`, args));
  const nameOf = (id: string) => members.get(id)?.name ?? id;
  const { visibleInPlace, resolveSafeMessage } = createPlaceVisibility(runtime, recipientId, place);
  const lines: string[] = [];

  const req = includeRequestLink ? resolveSafeMessage(waitRequest(plan)) : undefined;
  const started = resolveSafeMessage(plan.trail.findLast((s) => s.what === 'started')?.where);
  const links: string[] = [];
  if (req) {
    links.push(`[${tr('request')}](#${req.address})`);
    if (req.floorAddress !== req.address) links.push(tr('floor', { where: req.floorAddress }));
    else if (started && started.floorAddress !== req.floorAddress) links.push(tr('floor', { where: started.floorAddress }));
  } else if (started) {
    links.push(tr('floor', { where: started.floorAddress }));
  }
  if (links.length) lines.push(links.join(' · '));

  const stateText = tr(`state.${plan.state}`);
  const lastStep = plan.trail.findLast((s) => s.what !== 'reminded') ?? plan.trail.at(-1);
  if (lastStep) {
    const stepSafe = lastStep.where ? !!resolveSafeMessage(lastStep.where) : !(lastStep.what === 'waiting' && redactWaitWhy);
    const stepWhy = stepSafe && lastStep.why?.trim() ? excerptText(lastStep.why) : '';
    const dup = !!stepWhy && (stepWhy === whyShown.trim() || whyShown.includes(stepWhy));
    const trail = `${nameOf(lastStep.by)} ${tr(`step.${lastStep.what}`)}${stepWhy && !dup ? `${tr('colon')}${stepWhy}` : ''}`;
    lines.push(tr('status', { state: stateText, trail }));
  } else {
    lines.push(tr('statusOnly', { state: stateText }));
  }

  const ignoredIds = new Set<string>(excludeIds ?? []);
  for (const s of plan.trail) if (s.what === 'reminded' && s.where) ignoredIds.add(s.where.split('/')[1]!);
  const floors = new Map<string, Message>();
  if (req) floors.set(req.floorAddress, req.head);
  if (started) floors.set(started.floorAddress, started.head);

  let floorReceipt: Message | undefined;
  const reader = messages.forMember(recipientId);
  for (const head of floors.values()) {
    for (let before = Number.MAX_SAFE_INTEGER; ;) {
      const msgs = reader.page(head.topicId, { thread: head.id, before, limit: 50 });
      if (!msgs.length) break;
      const hit = msgs.findLast((m) => m.seq !== null && m.status !== 'failed' && m.status !== 'canceled'
        && !ignoredIds.has(m.id) && !!m.content.trim() && visibleInPlace(m));
      if (hit) {
        if (!floorReceipt || hit.createdAt > floorReceipt.createdAt) floorReceipt = hit;
        break;
      }
      if (msgs[0]!.seq === null || !msgs[0]!.floorEarlier) break;
      before = msgs[0]!.seq;
    }
  }

  let trailReceipt: Message | undefined;
  for (let i = plan.trail.length - 1; i >= 0; i--) {
    const s = plan.trail[i]!;
    if (s.what === 'reminded' || !s.where) continue;
    const m = resolveSafeMessage(s.where)?.message;
    if (m && m.seq !== null && m.status !== 'failed' && m.status !== 'canceled' && !ignoredIds.has(m.id) && m.content.trim()) {
      trailReceipt = m;
      break;
    }
  }

  const receiptMsg = floorReceipt && trailReceipt
    ? (floorReceipt.createdAt >= trailReceipt.createdAt ? floorReceipt : trailReceipt)
    : (floorReceipt ?? trailReceipt);
  if (receiptMsg && receiptMsg.id !== started?.message.id && receiptMsg.id !== req?.message.id) {
    const by = receiptMsg.from.kind === 'member' ? nameOf(receiptMsg.from.id) : receiptMsg.from.id;
    lines.push(tr('receipt', { where: address.message(receiptMsg.topicId, receiptMsg.id), by, excerpt: excerptText(receiptMsg.content) }));
  }

  lines.push(tr('recheck', { id: plan.id }));
  return lines;
}

/** Content passed to `a2a.claimBlockedHandoff` when recovering a depth-blocked handoff. */
export function blockedClaimContent(
  runtime: Ctx['runtime'], plan: Plan, recipient: { id: string; handle: string }, why: string,
  place: DeliveryPlace, includeRequestLink = true, redactWaitWhy = false,
): string {
  const text = runtime.get('i18n').render(ltext('plansAttention.claimNudge', {
    handle: recipient.handle, plan: '#' + address.item('plans', plan.id), why,
  }));
  return [text, ...actionContextLines(runtime, plan, recipient.id, place, why, includeRequestLink, redactWaitWhy)].join('\n');
}

/** The handoff's floor, explicit plan references, and the time of an assignment without a handoff message. */
export function assignmentContext(plan: Plan, assignee: string | undefined, getMessage: (id: string) => Message | undefined) {
  const step = plan.trail.findLast(({ what }) => what === 'started');
  const since = step?.at ?? plan.trail[0]!.at;
  const anchor = assignmentMessageId(plan, step?.where);
  const floor = anchor ? getMessage(anchor)?.thread ?? anchor : undefined;
  const on = (message: Pick<Message, 'id' | 'thread' | 'content'>) => message.id === anchor || message.id === floor
    || (floor !== undefined && message.thread === floor) || planRefs(message.content).includes(plan.id);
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

/** Latest finished substantive turn on this plan (excludes non-failed turns woken solely by action cards). */
export function latestWork(
  runtime: Ctx['runtime'], plan: Plan, viewer: string,
  summariesOf?: (topicId: string) => Iterable<{ memberId: string; turn: TurnSummary }>,
  actionCardIds?: ReadonlySet<string>,
): { memberId: string; turn: TurnSummary; reply: Message } | undefined {
  const a2a = runtime.get('a2a'), topicId = plan.at;
  if (!topicId) return undefined;
  const history = runtime.get('messages').forMember(viewer);
  const assignee = assigneeOf(plan) ?? plan.assignee ?? plan.trail.findLast(({ what }) => what === 'started')?.assignee;
  const getMessage = (id: string) => history.get(id, { includeDeleted: true });
  const { since, unanchored, related } = assignmentContext(plan, assignee, getMessage);
  const isActionCard = (id?: string | null) => !!id && !!actionCardIds?.has(id);
  for (const { memberId, turn } of summariesOf ? summariesOf(topicId) : a2a.turnSummaries(topicId)) {
    if ((assignee && assignee !== memberId) || turn.endedAt === null) continue;
    if (turn.endedAt < since) { if (assignee) break; continue; }
    const reply = getMessage(turn.replyId);
    if (!reply) continue;
    const triggeredByAction = isActionCard(reply.replyTo) || reply.read.some(isActionCard);
    const independent = reply.read.some((id) => !isActionCard(id) && related(id));
    if (triggeredByAction && !independent && turn.status !== 'failed') continue;
    const failedAction = turn.status === 'failed' && !!actionCardIds?.size
      && (a2a.turns(topicId, { turnId: turn.id, summary: true })[0]?.trace?.delivered.some(isActionCard) ?? false);
    if (!failedAction && !related(turn.replyId) && !independent && !related(reply.replyTo) && !unanchored(turn.startedAt, memberId)) continue;
    if (turn.status === 'failed' && !history.get(turn.replyId)) continue;
    return { memberId, turn, reply };
  }
  return undefined;
}

const EMPTY_ROUND: PlanActionRoundState = { closedTier: 0, lastContinueTier: 0, lastAt: 0, continueCount: 0, ownerSettled: false };

export type PlanProgressReader = ((plan: Plan, homeTopicId?: string) => Observation) & { close(): void };

/** One live read of the board. Reuse topic facts within this read, never store derived signals in the book. */
export function planProgress(
  ctx: Ctx, plans: readonly Plan[], attentionMs: number, now = Date.now(), viewer?: string,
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
  const background = ctx.when('background'), i18n = runtime.get('i18n');
  const tr = (key: string, args?: Record<string, unknown>) => i18n.render(ltext(`plansAttention.${key}`, args));
  const actionIndex = opts?.actionIndex;
  const baseline = opts?.startedAt !== undefined && opts.startedAt <= now ? opts.startedAt : 0;
  const isOwnerAcceptance = opts?.isOwnerAcceptance ?? ((plan: Plan) =>
    isMemberWaiting(plan.waiting) && plan.waiting.on === planOwnerOf(plan) && plan.waiting.accept === true);
  const hasPendingWaitCard = opts?.hasPendingWaitCard ?? ((plan: Plan) => {
    if (!isMemberWaiting(plan.waiting) || !plan.waiting.where) return false;
    const msg = runtime.get('messages').stored(plan.waiting.where.split('/')[1] ?? '');
    return !!msg && msg.deletedAt === undefined
      && msg.parts.some((p) => p.type === 'card' && p.kind !== 'approval.plan-acceptance' && p.kind !== ACTION_CARD && p.state === 'pending');
  });
  const done = opts?.doneIds ?? new Set(plans.filter((plan) => plan.state === 'done').map((plan) => plan.id));
  const messages = new Map<string, Message | undefined>();
  const getMessage = (id: string) => {
    if (!messages.has(id)) messages.set(id, history.get(id, { includeDeleted: true }));
    return messages.get(id);
  };

  type TurnEntry = { memberId: string; turn: TurnSummary };
  const turnStreams = new Map<string, { iter: Iterator<TurnEntry>; items: TurnEntry[]; done: boolean }>();
  let streamsClosed = false, closeScheduled = false;
  const closeStreams = () => {
    if (streamsClosed) return;
    streamsClosed = true;
    for (const stream of turnStreams.values()) if (!stream.done) { stream.done = true; stream.iter.return?.(); }
    turnStreams.clear();
  };
  const summariesOf = (topicId: string): Iterable<TurnEntry> => ({
    *[Symbol.iterator]() {
      if (streamsClosed) { yield* a2a.turnSummaries(topicId); return; }
      let stream = turnStreams.get(topicId);
      if (!stream) {
        if (!closeScheduled) { closeScheduled = true; queueMicrotask(closeStreams); }
        turnStreams.set(topicId, stream = { iter: a2a.turnSummaries(topicId)[Symbol.iterator](), items: [], done: false });
      }
      for (let i = 0; ; i++) {
        if (i < stream.items.length) { yield stream.items[i]!; continue; }
        if (stream.done) return;
        const next = stream.iter.next();
        if (next.done) { stream.done = true; return; }
        stream.items.push(next.value);
        yield next.value;
      }
    },
  });

  const topicFacts = new Map<string, { live: ReturnType<typeof a2a.live>; unread: ReturnType<typeof a2a.unread>; jobs: ReturnType<NonNullable<typeof background>['running']>; retries: ReturnType<typeof a2a.queuedRetries> }>();
  const factsFor = (topicId: string) => {
    let facts = topicFacts.get(topicId);
    if (!facts) topicFacts.set(topicId, facts = { live: a2a.live(topicId), unread: a2a.unread(topicId), jobs: background?.running(topicId) ?? [], retries: a2a.queuedRetries(topicId, viewerId) });
    return facts;
  };
  const nameOf = (id: string) => id === OWNER_ID ? (members.get(OWNER_ID)?.name ?? tr('ownerFallback')) : (members.get(id)?.name ?? id);
  const roundStateOf = (planId: string, roundKey: string): PlanActionRoundState => actionIndex ? actionIndex.roundState(planId, roundKey) : EMPTY_ROUND;

  const ownerPlaceOf = (plan: Plan, owner: string, homeTopicId?: string): DeliveryPlace => {
    const work = plan.at ? topics.get(plan.at) : undefined;
    const topicId = work && work.deletedAt === null && work.archivedAt === null ? work.id : (homeTopicId ?? plan.at ?? '');
    if (!topicId || plan.state !== 'doing' || topicId !== plan.at) return { topicId };
    const ownerHistory = runtime.get('messages').forMember(owner);
    const replyId = plan.trail.findLast((s) => (s.what === 'waiting' || s.what === 'started')
      && s.where?.startsWith(address.topic(topicId) + '/'))?.where?.split('/')[1];
    const msg = replyId ? ownerHistory.get(replyId) : undefined;
    const head = msg && msg.topicId === topicId && (!msg.visibility || msg.visibility === 'all')
      ? (msg.thread ? ownerHistory.get(msg.thread) : msg) : undefined;
    return head && head.topicId === topicId && (!head.visibility || head.visibility === 'all')
      ? { topicId, fromThread: head.id } : { topicId };
  };

  const evaluate = (plan: Plan, homeTopicId?: string): Observation => {
    const owner = planOwnerOf(plan);
    const assignee = assigneeOf(plan);
    const ownerAcceptance = plan.state === 'doing' && isOwnerAcceptance(plan);
    const handler = plan.state === 'doing'
      ? (plan.waiting ? (isMemberWaiting(plan.waiting) ? (plan.waiting.on === owner ? (ownerAcceptance ? owner : assignee) : plan.waiting.on) : undefined) : assignee)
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
      if (!readiness.due) return { signals };
      const roundKey = `due:${plan.when ?? ''}`;
      const rs = roundStateOf(plan.id, roundKey);
      if (rs.ownerSettled || rs.settling) return { signals, roundKey };
      return {
        signals, roundKey,
        actionCard: {
          tier: 4, kind: 'due', target: owner, by: owner, role: 'owner', roundKey, title: plan.title,
          why: plan.when ?? '', place: { topicId: homeTopicId ?? plan.at ?? '' }, includeRequestLink: false, redactWaitWhy: false,
        },
      };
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
        signals: nextSignals, roundKey,
        actionCard: {
          tier: 4, kind: 'blocked', target: owner, by: owner, role: 'owner', roundKey, title: plan.title,
          why: tr('topicUnavailable'), place: { topicId: homeTopicId ?? '' }, includeRequestLink: false, redactWaitWhy: false,
        },
      };
    }
    if (!a2a.worksIn(topic.id, viewerId)) return { signals };

    const actionCardIds = actionIndex?.cardIdsFor(plan.id);
    const isActionCard = (id?: string | null) => !!id && !!actionCardIds?.has(id);
    const { since, anchor, related, unanchored } = assignmentContext(plan, assignee, getMessage);
    const facts = factsFor(topic.id);
    const createdBy = plan.trail[0]?.by;
    const advancing = (reason: 'turn' | 'background' | 'unread' | 'retry'): Observation => ({
      signals: { ...signals, activity: { kind: 'advancing', reason } },
    });
    const readsPlan = (turn: ReturnType<typeof a2a.live>[number], inScope = related) =>
      !(turn.delivered.length > 0 && turn.delivered.every(isActionCard))
      && (inScope(turn.messageId) || inScope(turn.thread) || inScope(turn.replyTo) || turn.delivered.some((id) => !isActionCard(id) && inScope(id)));
    const hasLiveTurn = (topicIds: Iterable<string>, memberId: string) => {
      for (const tid of topicIds) {
        if (factsFor(tid).live.some((t) => t.memberId === memberId)) {
          return true;
        }
      }
      return false;
    };

    const resolveTierCard = (
      roundKey: string, rs: PlanActionRoundState, displaySince: number, waitWhy: string,
      defaultOwnerKind: 'owner-escalate' | 'owner-wait' | 'blocked',
    ): Pick<Observation, 'actionCard'> => {
      const elapsed = formatElapsed(Math.max(0, now - displaySince), i18n.lang());
      const handlerName = handler ? nameOf(handler) : (isExternalWaiting(plan.waiting) ? (plan.waiting.check.label || plan.waiting.check.op) : tr('unassigned'));
      const ownerWaitPrivate = !!plan.waiting && !!resolveDeliveryPlace(runtime, plan, owner, 'wait').privateOrigin;
      const safeOwnerWhy = ownerWaitPrivate ? tr('privateWaitWhy') : waitWhy;
      const ownerCard = (kind: 'owner-escalate' | 'owner-wait' | 'blocked'): PlanActionSpec => ({
        tier: 4, kind, target: owner, by: owner, role: 'owner', roundKey, title: plan.title, why: safeOwnerWhy,
        elapsed, handlerName, place: ownerPlaceOf(plan, owner, homeTopicId), includeRequestLink: !ownerWaitPrivate, redactWaitWhy: ownerWaitPrivate,
      });

      if (rs.pending) {
        const { message, card, data } = rs.pending;
        signals.escalation = { level: data.tier, lastAt: message.createdAt };
        if (data.tier === 4) return { actionCard: ownerCard(data.kind === 'owner-wait' || data.kind === 'blocked' ? data.kind : 'owner-escalate') };
        return {
          actionCard: {
            tier: data.tier, kind: data.kind, target: card.to?.[0] ?? '', by: card.by ?? owner, role: data.role ?? 'handler',
            roundKey, title: plan.title, why: waitWhy, elapsed, handlerName, continueCount: rs.continueCount,
            place: { topicId: message.topicId }, includeRequestLink: false, redactWaitWhy: false,
          },
        };
      }
      if (rs.ownerSettled || rs.settling) {
        if (rs.ownerSettled) signals.escalation = { level: 4, lastAt: rs.lastAt };
        return {};
      }

      let curLevel: EscalationLevel = rs.closedTier;
      if (rs.continueCount > 0 && rs.lastContinueTier > rs.closedTier) {
        curLevel = rs.continueCount < MAX_CONTINUE_EXTENSIONS ? (rs.lastContinueTier - 1) as EscalationLevel : rs.lastContinueTier;
      }
      if (curLevel >= 4 || handler === owner || (isMemberWaiting(plan.waiting) && plan.waiting.on === owner)) {
        return { actionCard: ownerCard(isMemberWaiting(plan.waiting) && plan.waiting.on === owner ? 'owner-wait' : defaultOwnerKind) };
      }

      const ladder: { level: PlanActionTier; target: string; role: PlanActionRole }[] = [];
      const seen = new Set<string>();
      for (const [level, target, role] of [[1, handler, 'handler'], [2, assignee, 'assignee'], [3, createdBy, 'creator']] as const) {
        if (target && target !== owner && !seen.has(target)) { seen.add(target); ladder.push({ level, target, role }); }
      }
      ladder.push({ level: 4, target: owner, role: 'owner' });

      const skipped: string[] = [];
      for (const tier of ladder) {
        if (tier.level <= curLevel) continue;
        if (tier.level === 4) return { actionCard: ownerCard(defaultOwnerKind) };
        const member = members.get(tier.target);
        if (!member || !member.enabled || !members.acceptsDelivery(tier.target)) {
          skipped.push(tr('memberUnavailable', { name: nameOf(tier.target) }));
          continue;
        }
        const delivery = resolveDeliveryPlace(runtime, plan, tier.target, tier.level === 1 && plan.waiting ? 'wait' : 'escalate', tier.role === 'creator' ? homeTopicId : undefined);
        if (!delivery.place) {
          skipped.push(tr('memberUndeliverable', { name: member.name }));
          continue;
        }
        const by = tier.level === 1 && isMemberWaiting(plan.waiting)
          ? ((assignee && assignee !== tier.target ? assignee : undefined) ?? (createdBy && createdBy !== tier.target ? createdBy : undefined) ?? owner)
          : (tier.level <= 2 ? ((createdBy && createdBy !== tier.target ? createdBy : undefined) ?? owner) : owner);
        return {
          actionCard: {
            tier: tier.level, kind: tier.level === 1 ? 'nudge' : 'escalate', target: tier.target, by, role: tier.role, roundKey,
            title: plan.title, why: delivery.redactWaitWhy ? tr('privateWaitWhy') : waitWhy, elapsed, handlerName,
            skipNote: skipped.length ? tr('skipPrefix', { items: skipped.join(tr('listSep')) }) : '',
            isWaitNudge: tier.level === 1 && !!plan.waiting, continueCount: rs.continueCount,
            place: delivery.place, includeRequestLink: delivery.includeRequestLink, redactWaitWhy: delivery.redactWaitWhy,
          },
        };
      }
      return { actionCard: ownerCard(defaultOwnerKind) };
    };

    const stepEscalation = (cfg: {
      roundKey: string; rs: PlanActionRoundState; displaySince: number; clockSince?: number; skipInitialWait?: boolean;
      why: string; ownerKind: 'owner-escalate' | 'owner-wait' | 'blocked';
      emitActivity: PlanSignals['activity']; settledActivity?: PlanSignals['activity'];
      waitActivity?: (level: EscalationLevel) => PlanSignals['activity'];
    }): Observation => {
      const { roundKey, rs, displaySince, clockSince = displaySince, skipInitialWait, why, ownerKind, emitActivity, settledActivity, waitActivity } = cfg;
      const withAct = (activity?: PlanSignals['activity']): PlanSignals => (activity ? { ...signals, activity } : signals);
      if (rs.ownerSettled || rs.settling) {
        if (rs.ownerSettled) signals.escalation = { level: 4, lastAt: rs.lastAt };
        return { signals: withAct(settledActivity ?? emitActivity), roundKey };
      }
      if (rs.continueCount > 0 && rs.lastContinueTier > rs.closedTier) {
        const nextAt = rs.lastContinuedAt! + attentionMs;
        if (nextAt > now) {
          signals.escalation = { level: rs.lastContinueTier, lastAt: rs.lastContinuedAt! };
          return { signals: withAct(waitActivity?.(rs.lastContinueTier)), nextAt, roundKey };
        }
      } else if (rs.closedTier === 0 && !skipInitialWait) {
        const nextAt = Math.max(clockSince, baseline) + attentionMs;
        if (nextAt > now) return { signals: withAct(waitActivity?.(0)), nextAt, roundKey };
      }
      return { signals: withAct(emitActivity), roundKey, ...resolveTierCard(roundKey, rs, displaySince, why, ownerKind) };
    };

    // ── Branch 1: Explicit declared waiting ────────────────────────────────
    if (plan.waiting) {
      const waiting = plan.waiting;
      const roundKey = `wait:${waiting.seq ?? 1}`;
      const rs = roundStateOf(plan.id, roundKey);

      if (isExternalWaiting(waiting)) {
        const label = waiting.check.label || waiting.check.op;
        if (waiting.until === undefined || waiting.until > now) {
          return {
            signals: { ...signals, activity: { kind: 'waiting', reason: 'external', detail: label } },
            ...(waiting.until !== undefined ? { nextAt: waiting.until } : {}),
            roundKey,
          };
        }
        const ref = waiting.check.url ? `${label} (${waiting.check.url})` : label;
        const why = tr('extOverdue', { ref, why: waiting.why });
        const emitActivity = { kind: 'stalled' as const, reason: 'external' as const, detail: label };
        if (rs.pending) return { signals: { ...signals, activity: emitActivity }, roundKey, ...resolveTierCard(roundKey, rs, waiting.since, why, 'owner-escalate') };
        return stepEscalation({
          roundKey, rs, displaySince: waiting.since, skipInitialWait: true, why, ownerKind: 'owner-escalate',
          emitActivity, waitActivity: () => emitActivity,
        });
      }

      if (rs.pending) {
        const stalled = rs.pending.data.tier >= 2 || (waiting.until !== undefined && waiting.until <= now);
        return {
          signals: { ...signals, activity: { kind: stalled ? 'stalled' : 'waiting', reason: 'declared' } },
          roundKey, ...resolveTierCard(roundKey, rs, waiting.since, waiting.why, 'owner-escalate'),
        };
      }
      if (rs.ownerSettled || rs.settling) {
        if (rs.ownerSettled) signals.escalation = { level: 4, lastAt: rs.lastAt };
        return { signals: { ...signals, activity: { kind: 'stalled', reason: 'declared' } }, roundKey };
      }

      const request = waitRequest(plan), askedId = request?.split('/')[1], askedTopic = requestTopic(request) ?? topic.id;
      const reader = viewer ?? waiting.on;
      const deliveryInfo = resolveDeliveryPlace(runtime, plan, reader, 'wait');
      const reviewing = (id?: string | null) => {
        if (!id || isActionCard(id)) return false;
        if (id === askedId || id === deliveryInfo.place?.fromThread || (!askedId && related(id))) return true;
        const msg = askedId ? runtime.get('messages').forMember(reader).get(id) : undefined;
        return !!msg && (msg.replyTo === askedId || (deliveryInfo.place?.fromThread !== undefined && msg.thread === deliveryInfo.place.fromThread));
      };
      for (const tid of new Set([askedTopic, topic.id])) {
        if (factsFor(tid).live.some((t) => t.memberId === waiting.on && readsPlan(t, reviewing))) return advancing('turn');
        if (factsFor(tid).jobs.some((j) => j.memberId === waiting.on && j.startedAt >= waiting.since && reviewing(j.thread))) return advancing('background');
      }
      if (waiting.on === owner && !ownerAcceptance && hasPendingWaitCard(plan) && waiting.until === undefined) {
        return { signals: { ...signals, activity: { kind: 'waiting', reason: 'declared' } }, roundKey };
      }
      if (waiting.until !== undefined && waiting.until > now) {
        return { signals: { ...signals, activity: { kind: 'waiting', reason: 'declared' } }, nextAt: waiting.until, roundKey };
      }
      if (waiting.on !== owner && hasLiveTurn(new Set([askedTopic, topic.id]), waiting.on)) {
        return { signals: { ...signals, activity: { kind: 'waiting', reason: 'busy' } }, roundKey };
      }
      if (waiting.until !== undefined && waiting.on !== owner && rs.closedTier === 0 && rs.continueCount === 0) {
        return { signals: { ...signals, activity: { kind: 'stalled', reason: 'declared' } }, waitDue: true, roundKey };
      }
      return stepEscalation({
        roundKey, rs, displaySince: waiting.since, skipInitialWait: waiting.until !== undefined && waiting.on === owner,
        why: waiting.why, ownerKind: 'owner-escalate',
        emitActivity: { kind: 'stalled', reason: 'declared' },
        waitActivity: (level) => ({ kind: (level >= 2 || (level === 0 && waiting.until !== undefined)) ? 'stalled' : 'waiting', reason: 'declared' }),
      });
    }

    // ── Branch 2: Assignee working directly (no declared waiting) ──────────
    // This host observes no turns or quota of a remote participant.
    if (assignee && members.channelFor(assignee) && members.participants(topic.id).some((p) => p.id === assignee && p.canReceive)) return { signals };
    const unavailable = assignee
      ? (!members.get(assignee)?.enabled
        ? { suffix: 'unavail', detail: i18n.render(ltext('host.err.memberUnavailable')) }
        : !a2a.worksIn(topic.id, assignee) ? { suffix: 'notin', detail: i18n.render(ltext('host.err.memberNotInTopic')) } : undefined)
      : undefined;
    if (unavailable) {
      const roundKey = `work:${since}:${unavailable.suffix}`;
      return {
        signals: { ...signals, activity: { kind: 'blocked', reason: 'unavailable', detail: unavailable.detail } },
        roundKey, ...resolveTierCard(roundKey, roundStateOf(plan.id, roundKey), since, unavailable.detail, 'blocked'),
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
    const activeWork = (): Observation | undefined => {
      if (facts.live.some((t) => matchesMember(t.memberId) && (readsPlan(t) || unanchored(t.startedAt, t.memberId)))) return advancing('turn');
      if (facts.jobs.some((j) => matchesMember(j.memberId) && j.startedAt >= since && (related(j.thread) || unanchored(j.startedAt, j.memberId)))) return advancing('background');
      return undefined;
    };

    const found = latestWork(runtime, plan, viewerId, summariesOf, actionCardIds);

    // Sub-branch 2a: Latest work ended in a failed turn.
    if (found && found.turn.status === 'failed') {
      const endedAt = found.turn.endedAt!;
      signals.lastWorkAt = endedAt;
      const roundKey = `work:${since}:${endedAt}`;
      const rs = roundStateOf(plan.id, roundKey);
      const failAct = { kind: 'blocked' as const, reason: 'failure' as const, ...(found.turn.error ? { detail: found.turn.error } : {}) };
      const failWhy = found.turn.error ?? tr('turnFailed');
      if (rs.pending) return { signals: { ...signals, activity: failAct }, roundKey, ...resolveTierCard(roundKey, rs, endedAt, failWhy, 'blocked') };
      if (facts.retries.some((r) => r.turnId === found.turn.id)) return advancing('retry');
      const liveOrJob = activeWork();
      if (liveOrJob) return liveOrJob;
      const queued = unreadAt > endedAt ? pendingUnread(unreadAt) : undefined;
      if (queued) return queued;
      if (!rs.ownerSettled && !rs.settling && assignee && hasLiveTurn([topic.id], assignee)) {
        return { signals: { ...signals, activity: failAct }, roundKey };
      }
      return stepEscalation({
        roundKey, rs, displaySince: endedAt, why: failWhy, ownerKind: 'blocked',
        emitActivity: failAct, waitActivity: () => failAct,
      });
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
    const idleWhy = tr('idleNudge');
    const roundStart = Math.max(last, unreadAt);

    if (rs.pending) {
      signals.lastWorkAt = last;
      return { signals: { ...signals, activity: { kind: 'stalled', reason: idleReason } }, roundKey, ...resolveTierCard(roundKey, rs, roundStart, idleWhy, 'owner-escalate') };
    }
    const liveOrJob = activeWork();
    if (liveOrJob) return liveOrJob;
    const queued = pendingUnread(unreadAt);
    if (queued) return queued;
    if (!rs.ownerSettled && !rs.settling && assignee && hasLiveTurn([topic.id], assignee)) {
      signals.lastWorkAt = last;
      return { signals: { ...signals, activity: { kind: 'waiting', reason: 'busy' } }, roundKey };
    }

    signals.lastWorkAt = last;
    return stepEscalation({
      roundKey, rs, displaySince: roundStart, clockSince: roundStart, why: idleWhy, ownerKind: 'owner-escalate',
      emitActivity: { kind: 'stalled', reason: idleReason },
      waitActivity: (level) => (level === 0 && !unstarted && silent ? { kind: 'stalled', reason: 'silent' } : undefined),
    });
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
  flush(now?: number): void;
  signalsFor(plan: Plan): PlanSignals | undefined;
  initialized(): boolean;
  startedAt: number;
}

/** Watches open plans and drives the unified `approval.plan-action` card lifecycle. */
export function watchPlanProgress(
  ctx: Ctx, _sender: Sender, books: ProgressBooks, actionIndex: PlanActionIndex, attentionMs: number,
  update: {
    syncActionCards(items: ({ topic: Topic; plan: Plan } & Observation)[], now: number): { planId: string; tier: PlanActionTier; at: number }[];
    waitDue?(home: Topic, plan: Plan): void;
    isOwnerAcceptance?(plan: Plan): boolean;
    hasPendingWaitCard?(plan: Plan): boolean;
    ready?(plans: { topic: Topic; plan: Plan; rule: 'ready' | 'due' }[]): void;
    onSignalsChanged?(): void;
  },
): ProgressTracker {
  const members = ctx.get('members'), topics = ctx.get('topics'), a2a = ctx.get('a2a');
  ctx.effect(ctx.get('i18n').register('plansAttention', plansAttentionPacks));

  const startedAt = Date.now();
  let workTopics = new Set<string>();
  const observations = new Map<string, { topic: Topic; plan: Plan; obs: Observation }>();
  const topicMembersSig = new Map<string, string>(), topicChannelSig = new Map<string, string>();
  let clock: NodeJS.Timeout | undefined, pendingImmediate: NodeJS.Immediate | undefined;
  let lastSignalById = new Map<string, string>(), lastDoneVersion = -1;
  let dirtyAll = true, dirtyTimer = false, pending = false, stopped = false, hasInitialized = false, inSync = false;
  const dirtyTopics = new Set<string>(), dirtyPlans = new Set<string>();
  const memberSigs = new Map<string, string>();
  let memberSigsSeeded = false;

  const memberSnapshot = (id: string) => {
    const m = members.get(id);
    return m ? `${m.enabled ? 1 : 0}:${members.acceptsDelivery(id) ? 1 : 0}:${m.kind}` : 'gone';
  };
  const seedMemberSigs = () => {
    memberSigs.clear();
    for (const m of [...members.list(), ...members.people()]) memberSigs.set(m.id, memberSnapshot(m.id));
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
  const planTopicsOf = (home: Topic, plan: Plan) => [home.id, plan.at, requestTopic(waitRequest(plan))].filter((x): x is string => !!x);

  function refresh(now = Date.now()) {
    const evalAll = dirtyAll || !hasInitialized, topicsChanged = new Set(dirtyTopics), plansChanged = new Set(dirtyPlans), evalTimer = dirtyTimer;
    dirtyAll = false; dirtyTopics.clear(); dirtyPlans.clear(); dirtyTimer = false;
    if (!memberSigsSeeded) seedMemberSigs();

    const active = books.openEntries().filter(({ topic, plan }) => !planArchived(topics, topic, plan)).sort((a, b) => a.plan.id.localeCompare(b.plan.id));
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
    for (const map of [topicMembersSig, topicChannelSig]) for (const id of map.keys()) if (!workTopics.has(id)) map.delete(id);
    for (const id of workTopics) {
      if (!topicMembersSig.has(id)) topicMembersSig.set(id, membersSig(id));
      if (!topicChannelSig.has(id)) topicChannelSig.set(id, channelSig(id));
    }

    const doneVer = books.doneVersion(), doneChanged = doneVer !== lastDoneVersion;
    lastDoneVersion = doneVer;

    const toEval = evalAll ? active : active.filter(({ topic, plan }) => {
      const prev = observations.get(plan.id);
      if (!prev || prev.plan !== plan || prev.topic.id !== topic.id || plansChanged.has(plan.id)) return true;
      if (doneChanged && plan.state === 'later' && planRefs(plan.dependencies ?? '').length > 0) return true;
      if (evalTimer && prev.obs.nextAt !== undefined && prev.obs.nextAt <= now) return true;
      return planTopicsOf(topic, plan).some((id) => topicsChanged.has(id));
    });

    if (toEval.length) {
      const read = planProgress(ctx, toEval.map(({ plan }) => plan), attentionMs, now, undefined, {
        doneIds: books.doneIds(), actionIndex, startedAt, isOwnerAcceptance: update.isOwnerAcceptance, hasPendingWaitCard: update.hasPendingWaitCard,
      });
      try {
        for (const { topic, plan } of toEval) observations.set(plan.id, { topic, plan, obs: read(plan, topic.id) });
      } finally { read.close(); }
      for (const id of evalAll ? workTopics : topicsChanged) {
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
    try { sent = update.syncActionCards(items, now); } finally { inSync = false; }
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
    const signalsChanged = nextSignalById.size !== lastSignalById.size
      || [...nextSignalById].some(([id, sig]) => lastSignalById.get(id) !== sig);
    lastSignalById = nextSignalById;
    if (signalsChanged) update.onSignalsChanged?.();

    for (const { topic, plan, waitDue } of items) if (waitDue) update.waitDue?.(topic, plan);

    clearTimeout(clock);
    const next = items.reduce((at, item) => Math.min(at, item.nextAt ?? Infinity), Infinity);
    if (Number.isFinite(next)) {
      clock = setTimeout(() => {
        if (stopped) return;
        dirtyTimer = true;
        if (pendingImmediate) { clearImmediate(pendingImmediate); pendingImmediate = undefined; }
        pending = false;
        try { refresh(); } catch (error) { ctx.runtime.onError('plans progress', error); }
      }, Math.min(2 ** 31 - 1, Math.max(1, next - Date.now()))).unref();
    }
  }

  function schedule() {
    if (stopped || pending || !ctx.runtime.ready) return;
    pending = true;
    pendingImmediate = setImmediate(() => {
      pendingImmediate = undefined; pending = false;
      if (stopped) return;
      try { refresh(); } catch (error) { ctx.runtime.onError('plans progress', error); }
    });
    pendingImmediate.unref?.();
  }

  const markAll = () => { dirtyAll = true; schedule(); };
  const changedTopic = (topicId: string) => { if (workTopics.has(topicId)) { dirtyTopics.add(topicId); schedule(); } };
  const markTopics = (topicIds: readonly string[]) => {
    if (!books.booksTouching) return markAll();
    for (const id of [...topicIds, ...books.booksTouching(topicIds)]) dirtyTopics.add(id);
    schedule();
  };
  const markActionCard = (card?: { kind?: string; data?: Record<string, unknown> }) => {
    const data = actionCardData(card);
    if (!data) return false;
    dirtyPlans.add(data.plan);
    schedule();
    return true;
  };
  ctx.on('plans.changed', ({ topicIds }) => { for (const id of topicIds) dirtyTopics.add(id); schedule(); });
  ctx.on('card.answered', ({ card }) => { if (!inSync) markActionCard(card); });
  ctx.on('card.closed', ({ card }) => { if (!inSync && card.closeReason !== 'superseded') markActionCard(card); });
  ctx.on('topic.updated', ({ topic, tree, trashChanged }) => {
    if (tree?.archiveDelta || trashChanged?.length) return markTopics(trashChanged ?? [topic.id]);
    if (!workTopics.has(topic.id)) return;
    const sig = JSON.stringify(topic.members ?? null);
    if (sig === topicMembersSig.get(topic.id)) return;
    topicMembersSig.set(topic.id, sig);
    dirtyTopics.add(topic.id);
    schedule();
  });
  ctx.on('topic.purged', ({ topicIds }) => (topicIds?.length ? markTopics(topicIds) : markAll()));
  for (const service of ['background', 'cards'] as const) {
    ctx.when(service, () => {
      markAll();
      return markAll;
    });
  }
  ctx.on('members.changed', (event) => {
    if (!hasInitialized || !memberSigsSeeded) return markAll();
    const checkIds = event?.id ? [event.id] : [...new Set([...memberSigs.keys(), ...members.list().map((m) => m.id), ...members.people().map((m) => m.id)])];
    let shouldSchedule = false;
    for (const id of checkIds) {
      const prev = memberSigs.get(id), next = memberSnapshot(id);
      if (next === 'gone') memberSigs.delete(id); else memberSigs.set(id, next);
      if (prev !== next && markMemberPlans(id)) shouldSchedule = true;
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
  ctx.on('message.changed', ({ message }) => { if (!inSync && !markActionCard(actionCardPart(message))) changedTopic(message.topicId); });
  ctx.on('message.deleted', ({ topicId }) => changedTopic(topicId));
  ctx.on('turn.started', ({ turn }) => changedTopic(turn.topicId));
  ctx.use({
    phase: Phase.TURN_ENDED,
    handle({ turn }) { changedTopic(turn.topicId); },
    get: () => ({ title: '刷新本主题规划的活跃进度与停滞判断', when: '成员回合结束后' }),
  });
  ctx.on('background.started', ({ topicId }) => changedTopic(topicId));
  ctx.on('background.finished', ({ topicId }) => changedTopic(topicId));
  const stop = () => {
    if (stopped) return;
    stopped = true; clearTimeout(clock);
    if (pendingImmediate) { clearImmediate(pendingImmediate); pendingImmediate = undefined; }
    pending = false;
  };
  ctx.on('host.stopping', stop);
  ctx.effect(stop);
  ctx.onReady(markAll);

  return {
    startedAt,
    flush(now = Date.now()) {
      if (stopped || !ctx.runtime.ready) return;
      const hasDue = hasInitialized && !pending && !dirtyAll && !dirtyTopics.size && !dirtyPlans.size && !dirtyTimer
        && [...observations.values()].some(({ obs }) => obs.nextAt !== undefined && obs.nextAt <= now);
      if (!hasInitialized || pending || dirtyAll || dirtyTopics.size || dirtyPlans.size || dirtyTimer || hasDue) {
        if (hasDue) dirtyTimer = true;
        if (pendingImmediate) { clearImmediate(pendingImmediate); pendingImmediate = undefined; }
        pending = false;
        try { refresh(now); } catch (error) { ctx.runtime.onError('plans progress', error); }
      }
    },
    signalsFor: (plan) => (stopped || !hasInitialized ? undefined : observations.get(plan.id)?.obs.signals),
    initialized: () => hasInitialized && !stopped,
  };
}
