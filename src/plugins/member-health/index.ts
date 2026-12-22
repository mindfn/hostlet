import {
  address, array, errorText, HttpError, ljoin, ltext, object, OWNER_ID, Phase, readJson,
  writeDocuments,
} from 'hostlet/sdk';
import type {
  Home, Member, MemberHealthAttempt as Attempt, MemberHealthIssue as Issue,
  MemberHealthReference as Reference, Message, NoticeAction, NoticeField, Plugin, Services, TurnRecord,
} from 'hostlet/sdk';

const id = 'member-health';
const api = '/api/' + id;
const noticePrefix = id + ':';
const string = { type: 'string' } as const;
const boolean = { type: 'boolean' } as const;
const attemptFields = { replyId: string, turnId: string };
const attemptInput = object(attemptFields, ['replyId', 'turnId']);
const memberRef = { ...string, member: true } as const;
const batchInput = object({ memberId: memberRef, attempts: array(attemptInput) }, ['memberId', 'attempts']);
// `current` is every attempt the owner saw for the member; pausing in the same step checks it like a pause does.
const handoffInput = object({ memberId: memberRef, attempts: array(attemptInput), current: array(attemptInput), to: memberRef, pause: boolean }, ['memberId', 'attempts', 'to']);

const packs = {
  zh: {
    failed: '回复失败',
    modelMismatch: '配置模型：{configured} · 实际模型：{actual}',
    pause: '暂停这个成员',
    pauseTitle: '暂停 {member}？',
    pauseText: '将停用该成员，停止其所有主题进行中的回合，并在受影响的原楼发不点名的交接消息，由默认接话成员接手。可在成员设置重新启用。',
    paused: '已暂停 {member}',
    pauseTopic: '{topic} 交给 {member}',
    pauseNobody: '{topic} 没有成员接手：{note}',
    handoff: '换成员接手',
    handoffTitle: '把 {member} 的工作交给谁？',
    handoffText: '将这项待处置工作交给选定成员；接手成员无法接手时会跳过。',
    handoffOk: '确认交接',
    handoffTo: '接手成员',
    handoffPause: '同时暂停 {member}',
    handoffResult: '已交给 {member} {handed} 项，跳过 {skipped} 项。',
    restart: '再试一次',
    handoffAll: '全部换成员接手',
    handoffAllText: '一次交接这一组全部待处置工作；接手成员无法接手的条目会跳过。',
    restartAll: '全部再试一次',
    retryResult: '已开始 {started} 条，已排队 {queued} 条，跳过 {skipped} 条。',
    original: '原楼的任务',
    floor: '原楼',
    floorPrefix: '原楼：',
    handoffVerify: '请核对原楼当前状态，如有剩余工作请接手（执行前请先复查最新进展）。',
    handoffFallback: '请核对原楼，接手剩余工作。执行前请先复查当前状态。',
    pauseVerify: '{member} 已暂停，请核对原楼当前状态，如有剩余工作请接手（执行前请先复查最新进展）。',
    pauseFallback: '{member} 已暂停，请核对原楼，接手剩余工作。执行前请先复查当前状态。',
    pausePlanHint: '如确认需接手且存在未结关联规划，接手后请用 `plan_set` 把承接成员改成自己。',
    planItem: '关联规划：',
    planLine: '关联规划：{plan}（{details}）',
    planStateLabel: '状态：',
    planStateLater: '记着',
    planStateDoing: '在做',
    planStateDone: '已做完',
    planStateDropped: '不做了',
    planAssignee: '由 {member} 跟进',
    planWaitingOn: '等 {member}：{why}',
    planWaitingCheck: '等外部条件（{label}）：{why}',
    planReceipt: '回执：',
    receiptFallback: '查看回执',
    planReason: '原因：{why}',
    receiptLine: '最近可见回执：{sender} {link}',
    receiptLineExcerpt: '最近可见回执：{sender} {link}（{excerpt}）',
    stale: '这次失败已处理或已有新的尝试。请刷新后再操作。',
    ineligible: '这个成员无法接手该任务，或无法查看原任务出处。',
  },
  en: {
    failed: 'Reply failed',
    modelMismatch: 'Configured model: {configured} · Actual model: {actual}',
    pause: 'Pause member',
    pauseTitle: 'Pause {member}?',
    pauseText: 'This disables the member, stops their active turns in every topic, and sends an unaddressed handoff message on each affected floor so the default conversation member can take over. You can enable the member again in member settings.',
    paused: 'Paused {member}',
    pauseTopic: '{topic} went to {member}',
    pauseNobody: 'Nobody took over in {topic}: {note}',
    handoff: 'Reassign',
    handoffTitle: 'Who should take over {member}’s work?',
    handoffText: 'Hands over this pending work to the selected member. Entries the member cannot take are skipped.',
    handoffOk: 'Confirm handoff',
    handoffTo: 'Replacement member',
    handoffPause: 'Also pause {member}',
    handoffResult: 'Handed {handed} items to {member}; skipped {skipped}.',
    restart: 'Try again',
    handoffAll: 'Reassign all',
    handoffAllText: 'Hands over all pending work in this group at once. Entries the member cannot take are skipped.',
    restartAll: 'Try all again',
    retryResult: 'Started {started}, queued {queued}, skipped {skipped}.',
    original: 'Original work',
    floor: 'Original floor',
    floorPrefix: 'Original floor: ',
    handoffVerify: 'Please check the current state of the original floor and take over any remaining work (verify the latest progress before acting).',
    handoffFallback: 'Please check the original floor and take over any remaining work. Verify the current state before acting.',
    pauseVerify: '{member} was paused. Please check the current state of the original floor and take over any remaining work (verify the latest progress before acting).',
    pauseFallback: '{member} was paused. Please check the original floor and take over any remaining work. Verify the current state before acting.',
    pausePlanHint: 'If you confirm there is an open associated plan to take over, update its assignee with `plan_set`.',
    planItem: 'Associated plan: ',
    planLine: 'Associated plan: {plan} ({details})',
    planStateLabel: 'status: ',
    planStateLater: 'later',
    planStateDoing: 'in progress',
    planStateDone: 'done',
    planStateDropped: 'dropped',
    planAssignee: 'assignee: {member}',
    planWaitingOn: 'waiting on {member}: {why}',
    planWaitingCheck: 'waiting on external check ({label}): {why}',
    planReceipt: 'receipt: ',
    receiptFallback: 'view receipt',
    planReason: 'reason: {why}',
    receiptLine: 'Latest visible receipt: {sender} {link}',
    receiptLineExcerpt: 'Latest visible receipt: {sender} {link} ({excerpt})',
    stale: 'This failure was handled or has a newer attempt. Refresh before continuing.',
    ineligible: 'This member cannot take the work or cannot see the original request.',
  },
};
const msg = (key: keyof typeof packs.zh, params?: Record<string, string | number>) => ltext(id + '.' + key, params);
const md = (s: string) => s.replace(/\s+/g, ' ').replace(/[\\[\]<>\x60*_|]/g, '\\$&');
const link = (text: string, href: string) => '[' + md(text) + '](#' + href + ')';
type RelatedPlan = ReturnType<Services['plans']['affectedWork']>[number];
type PendingRef = Reference & { dismissed?: true };
type Active = { ref: PendingRef; turn: TurnRecord; reply: Message; member: Member; issue: Issue };
type Selection = { active: Active; plan?: RelatedPlan };
type Snapshot = { active: Active; plans: RelatedPlan[]; sources: Message[]; visibility: Message['visibility'] };
type PlanStep = { at: number; by: string; what: string; where?: string; why?: string; member?: string; waitingOn?: string };
type PlanWait =
  | { on: string; why: string; where?: string }
  | { check: { op: string; label?: string }; why: string; where?: string };
type ListedPlan = {
  id: string;
  title: string;
  state: 'later' | 'doing' | 'done' | 'dropped';
  topicId: string;
  at?: string;
  assignee?: string;
  from: { message?: string; doc?: { resource: string; section?: string } };
  waiting?: PlanWait;
  trail: PlanStep[];
};
type HandoffContext = { floor?: Message; plans: ListedPlan[]; receipt?: Message };

export default function memberHealthPlugin(home: Home): Plugin {
  return {
    name: id,
    title: '成员异常',
    about: '成员回合失败时逐条发通知，按成员分组，提示机主重试、换人或暂停。',
    group: '成员',
    start(ctx) {
      const a2a = ctx.get('a2a'), members = ctx.get('members'), messages = ctx.get('messages'), topics = ctx.get('topics');
      const notifier = members.register(ctx, { name: '成员异常', handle: 'member-health', icon: 'alert', color: { primary: '#b55a4a' }, needsHandling: true, suggest: false });
      const ownerHistory = messages.forMember(OWNER_ID);
      const notices = ctx.get('notices'), entry = ctx.get('entry'), i18n = ctx.get('i18n');
      ctx.effect(i18n.register(id, packs));
      const text = (key: keyof typeof packs.zh, params?: Record<string, string | number>) => i18n.render(msg(key, params));
      const stale = () => new HttpError(409, text('stale'));
      const file = home.path('plugins', id, 'pending.json');
      const saved = home.checkOnly ? [] : readJson<PendingRef[]>(file, []);
      const pending = new Map<string, PendingRef>(saved.map((ref) => [ref.replyId, ref]));
      const assigning = new Set<string>();

      function resolve(ref: PendingRef, viewerId = OWNER_ID): Active | undefined {
        const reply = messages.forMember(viewerId).get(ref.replyId);
        if (!reply || reply.turnId !== ref.turnId) return;
        const topic = topics.get(ref.topicId), member = members.get(ref.memberId);
        if (!topic || topic.deletedAt !== null || topic.archivedAt !== null || !member?.enabled
          || !a2a.worksIn(ref.topicId, ref.memberId) || !a2a.worksIn(ref.topicId, viewerId)) return;
        const turn = a2a.turns(ref.topicId, { turnId: ref.turnId })[0];
        if (!turn) return;
        if (reply.terminal?.status !== 'failed') return;
        const { dismissed: _dismissed, ...baseRef } = ref;
        return { ref, issue: { ...baseRef, reason: turn.error, failedAt: turn.endedAt ?? turn.startedAt }, turn, reply, member };
      }
      const hasQueuedRetry = ({ topicId, replyId, turnId }: PendingRef) =>
        a2a.queuedRetries(topicId, OWNER_ID).some((retry) => retry.replyId === replyId && retry.turnId === turnId);
      const actionable = (ref: PendingRef, viewerId = OWNER_ID) => {
        const attempt = resolve(ref, viewerId);
        if (attempt && !hasQueuedRetry(ref)) return attempt;
      };
      const refsOf = (memberId: string) => [...pending.values()].filter((ref) => ref.memberId === memberId);
      const related = ({ turn, reply }: Active) => ctx.when('plans')?.affectedWork(turn, reply);
      // What the owner can act on is what the inbox shows: not dismissed (a mute that hid it dismisses it), and not hidden now.
      const visible = (ref: PendingRef) => !ref.dismissed && !notices.hides(noticePrefix + ref.replyId);
      const forAttempt = (memberId: string, attempt: Attempt) => {
        const ref = pending.get(attempt.replyId);
        if (ref?.memberId === memberId && ref.turnId === attempt.turnId && visible(ref)) return actionable(ref);
      };
      const label = (key: keyof typeof packs.zh) => ({ label: text(key), labelI18n: msg(key) });
      const save = () => writeDocuments(home, [{ path: file, value: [...pending.values()] }]);
      const isPublic = (visibility: Message['visibility']) => visibility === undefined || visibility === 'all';
      const visibleToScope = (messageVisibility: Message['visibility'], targetVisibility: Message['visibility'], viewerId?: string): boolean => {
        if (viewerId && !isPublic(messageVisibility) && !(Array.isArray(messageVisibility) && messageVisibility.includes(viewerId))) return false;
        if (isPublic(messageVisibility)) return true;
        if (!Array.isArray(messageVisibility) || isPublic(targetVisibility)) return false;
        return Array.isArray(targetVisibility) && targetVisibility.every((memberId) => messageVisibility.includes(memberId));
      };
      const topicReadableToScope = (topicId: string, currentTopicId: string, targetVisibility: Message['visibility'], viewerId?: string): boolean => {
        const topic = topics.get(topicId);
        if (!topic || topic.deletedAt !== null) return false;
        if (viewerId && !a2a.worksIn(topicId, viewerId)) return false;
        if (topicId === currentTopicId || !Array.isArray(topic.members)) return true;
        if (isPublic(targetVisibility)) {
          const current = topics.get(currentTopicId);
          return Array.isArray(current?.members) && current.members.every((memberId) => topic.members!.includes(memberId));
        }
        return Array.isArray(targetVisibility) && targetVisibility.every((memberId) => memberId === OWNER_ID || a2a.worksIn(topicId, memberId));
      };
      const parseChatAddress = (addr?: string): { topicId: string; messageId: string } | undefined => {
        if (!addr?.startsWith('chat-')) return;
        const slash = addr.indexOf('/');
        if (slash <= 5 || slash >= addr.length - 1) return;
        return { topicId: addr.slice(5, slash), messageId: addr.slice(slash + 1) };
      };
      const visibleMessageAt = (currentTopicId: string, addr: string | undefined, targetVisibility: Message['visibility'], viewerId?: string): Message | undefined => {
        const parsed = parseChatAddress(addr);
        if (!parsed || !topicReadableToScope(parsed.topicId, currentTopicId, targetVisibility, viewerId)) return;
        const message = ownerHistory.get(parsed.messageId);
        if (!message || message.topicId !== parsed.topicId) return;
        return visibleToScope(message.visibility, targetVisibility, viewerId) ? message : undefined;
      };
      const visibleTopicMessage = (topicId: string, messageId: string | undefined, targetVisibility: Message['visibility'], viewerId?: string): Message | undefined => {
        if (!messageId) return;
        const message = ownerHistory.get(messageId);
        if (!message || message.topicId !== topicId) return;
        return visibleToScope(message.visibility, targetVisibility, viewerId) ? message : undefined;
      };
      const hasVisibleBody = (message: Message) =>
        message.content.trim().length > 0 || message.parts.some((part) => part.type !== 'reference');
      const floorOf = (active: Active, sources: Message[], targetVisibility: Message['visibility'], viewerId?: string): Message | undefined => {
        const floorId = active.reply.thread ?? (() => {
          const roots = [...new Set(sources.map((source) => source.thread ?? source.id))];
          return roots.length === 1 ? roots[0] : undefined;
        })();
        return visibleTopicMessage(active.ref.topicId, floorId, targetVisibility, viewerId);
      };
      const latestVisibleReceipt = (
        active: Active, sources: Message[], floor: Message | undefined, targetVisibility: Message['visibility'], viewerId?: string,
      ): Message | undefined => {
        if (!floor) return;
        const sourceIds = new Set(sources.map((source) => source.id));
        const baselineSeq = sources.reduce((max, source) => Math.max(max, source.seq ?? 0), 0) || (active.reply.seq ?? 0);
        const reader = viewerId ? messages.forMember(viewerId) : ownerHistory;
        let before = messages.lastSeq(active.ref.topicId) + 1;
        for (;;) {
          const page = reader.page(active.ref.topicId, { thread: floor.id, before, limit: 200 });
          if (!page.length) return;
          for (let index = page.length - 1; index >= 0; index--) {
            const candidate = page[index]!;
            if (candidate.seq === null || candidate.seq <= baselineSeq) return;
            if (candidate.id === active.reply.id || sourceIds.has(candidate.id) || candidate.from.id === notifier.sender.id) continue;
            if (candidate.status === 'failed' || candidate.status === 'canceled' || candidate.status === 'processing') continue;
            if (!hasVisibleBody(candidate)) continue;
            if (!visibleToScope(candidate.visibility, targetVisibility, viewerId)) continue;
            return candidate;
          }
          const firstSeq = page[0]!.seq;
          if (page.length < 200 || firstSeq === null || firstSeq <= baselineSeq || firstSeq >= before) return;
          before = firstSeq;
        }
      };
      const loadTopicPlans = async (topicId: string, cache: Map<string, ListedPlan[]>, viewer?: Member): Promise<ListedPlan[]> => {
        if (!ctx.when('plans')) return [];
        const key = topicId + ':' + (viewer?.id ?? OWNER_ID);
        const cached = cache.get(key);
        if (cached) return cached;
        const listed = await entry.invoke(
          'plans.list', { topic: topicId, closed: true }, viewer ? { member: viewer, topicId } : undefined,
        ) as ListedPlan[];
        cache.set(key, listed);
        return listed;
      };
      const verifiablePlans = (
        active: Active, sources: Message[], floor: Message | undefined, knownPlanIds: ReadonlySet<string>,
        topicPlans: readonly ListedPlan[], targetVisibility: Message['visibility'], viewerId?: string,
      ): ListedPlan[] => {
        const topicId = active.ref.topicId;
        const directIds = new Set<string>([
          ...sources.map((source) => source.id), active.reply.id, ...(active.reply.replyTo ? [active.reply.replyTo] : []),
        ]);
        const earliestSourceAt = sources.reduce((min, source) => Math.min(min, source.createdAt), active.reply.createdAt);
        const matched: ListedPlan[] = [];
        for (const plan of topicPlans) {
          if (!topicReadableToScope(plan.topicId, topicId, targetVisibility, viewerId)) continue;
          const anchors = [
            visibleMessageAt(topicId, plan.from.message, targetVisibility, viewerId),
            ...plan.trail.map((step) => visibleMessageAt(topicId, step.where, targetVisibility, viewerId)),
            visibleMessageAt(topicId, plan.waiting?.where, targetVisibility, viewerId),
          ].filter((message): message is Message => !!message && message.topicId === topicId);
          const known = knownPlanIds.has(plan.id);
          const direct = anchors.some((message) => directIds.has(message.id));
          const named = sources.some((source) => source.content.includes('#plans/' + plan.id) || source.content.includes(plan.id));
          const onFloor = !!floor && anchors.some((message) => (message.thread ?? message.id) === floor.id);
          const relevantOnFloor = onFloor && (
            plan.state === 'doing' || plan.state === 'later' || (plan.trail.at(-1)?.at ?? 0) >= earliestSourceAt
          );
          if (known || direct || named || relevantOnFloor) matched.push(plan);
        }
        matched.sort((left, right) => Number(knownPlanIds.has(right.id)) - Number(knownPlanIds.has(left.id)));
        return matched;
      };
      const formatExcerpt = (message: Message): string => {
        const raw = message.content.trim() || message.parts.find((part) => part.type === 'card')?.title?.trim() || '';
        if (!raw) return '';
        const oneLine = raw.replace(/\u2063/g, '').replace(/\s+/g, ' ').trim();
        const chars = [...oneLine];
        return md(chars.length > 60 ? chars.slice(0, 60).join('') + '…' : oneLine);
      };
      const receiptLabel = (message: Message) => message.seq !== null ? '#' + message.seq : text('receiptFallback');
      const planStateKey = { later: 'planStateLater', doing: 'planStateDoing', done: 'planStateDone', dropped: 'planStateDropped' } as const;
      const formatPlanLine = (plan: ListedPlan, currentTopicId: string, targetVisibility: Message['visibility'], viewerId?: string): string => {
        const details = [text('planStateLabel') + text(planStateKey[plan.state])];
        if (plan.state === 'doing') {
          if (plan.assignee) details.push(text('planAssignee', { member: md(members.get(plan.assignee)?.name ?? plan.assignee) }));
          if (plan.waiting && (!plan.waiting.where || visibleMessageAt(currentTopicId, plan.waiting.where, targetVisibility, viewerId))) {
            if ('on' in plan.waiting) {
              details.push(text('planWaitingOn', {
                member: md(members.get(plan.waiting.on)?.name ?? plan.waiting.on),
                why: md(plan.waiting.why),
              }));
            } else {
              details.push(text('planWaitingCheck', {
                label: md(plan.waiting.check.label || plan.waiting.check.op),
                why: md(plan.waiting.why),
              }));
            }
          }
        } else if (plan.state === 'done') {
          const doneStep = plan.trail.findLast((step) => step.what === 'done');
          const receipt = visibleMessageAt(currentTopicId, doneStep?.where, targetVisibility, viewerId);
          if (receipt) details.push(text('planReceipt') + link(receiptLabel(receipt), address.message(receipt.topicId, receipt.id)));
        } else if (plan.state === 'dropped') {
          const droppedStep = plan.trail.findLast((step) => step.what === 'dropped');
          const receipt = droppedStep?.where ? visibleMessageAt(currentTopicId, droppedStep.where, targetVisibility, viewerId) : undefined;
          if (droppedStep?.why && (!droppedStep.where || receipt)) details.push(text('planReason', { why: md(droppedStep.why) }));
          if (receipt) details.push(text('planReceipt') + link(receiptLabel(receipt), address.message(receipt.topicId, receipt.id)));
        }
        return '- ' + text('planLine', {
          plan: link(plan.title, address.item('plans', plan.id)),
          details: details.join(' · '),
        });
      };
      const formatReceiptLine = (receipt: Message): string => {
        const sender = receipt.from.kind === 'member' ? (members.get(receipt.from.id)?.name ?? receipt.from.id) : receipt.from.id;
        const excerpt = formatExcerpt(receipt);
        const target = link(receiptLabel(receipt), address.message(receipt.topicId, receipt.id));
        return '- ' + (excerpt
          ? text('receiptLineExcerpt', { sender: md(sender), link: target, excerpt })
          : text('receiptLine', { sender: md(sender), link: target }));
      };
      const formatFloorAndSourceLines = (floor: Message | undefined, sources: readonly Message[]): string[] => {
        const lines: string[] = [];
        const hasFloorInSources = !!floor && sources.some((source) => source.id === floor.id);
        if (floor && !hasFloorInSources) lines.push('- ' + text('floorPrefix') + link(text('floor'), address.message(floor.topicId, floor.id)));
        for (const source of sources) {
          const prefix = floor && source.id === floor.id ? text('floorPrefix') : '';
          lines.push('- ' + prefix + link(text('original'), address.message(source.topicId, source.id)));
        }
        return lines;
      };
      const contextForAttempt = async (
        active: Active, sources: Message[], knownPlanIds: ReadonlySet<string>,
        targetVisibility: Message['visibility'], planCache: Map<string, ListedPlan[]>, viewer?: Member,
      ): Promise<HandoffContext> => {
        const viewerId = viewer?.id;
        const floor = floorOf(active, sources, targetVisibility, viewerId);
        const topicPlans = await loadTopicPlans(active.ref.topicId, planCache, viewer);
        const plans = verifiablePlans(active, sources, floor, knownPlanIds, topicPlans, targetVisibility, viewerId);
        const receipt = latestVisibleReceipt(active, sources, floor, targetVisibility, viewerId);
        return { ...(floor ? { floor } : {}), plans, ...(receipt ? { receipt } : {}) };
      };

      const inputsOf = ({ turn, reply }: Active) => {
        const ids = new Set(turn.trace?.delivered ?? turn.trace?.read ?? reply.read);
        if (reply.replyTo) ids.add(reply.replyTo);
        return ids;
      };
      /* Of these inputs, what the failed attempt still owes: unread, and that attempt is still the last one handed them.
         A later attempt (read now, the next turn after a deferral) or whoever settled them has them now, not this failure. */
      const owedBy = ({ ref: { topicId, memberId, turnId } }: Active, ids: Iterable<string>) => {
        const unread = new Set(a2a.pending({ topicId, memberId }).map(({ messageId }) => messageId));
        return new Set([...ids].filter((id) => unread.has(id) && a2a.failedAttempt(topicId, memberId, id)?.id === turnId));
      };
      function sourceFor(active: Active, replacement: string) {
        const seen = messages.forMember(replacement);
        if (active.reply.thread && !seen.get(active.reply.thread)) return [];
        const ids = inputsOf(active);
        // An invitation to sign is for the invited member only: its failure goes back to the requester, who withdraws
        // the card and asks another member. Handing it over would give the work to someone who cannot sign.
        const invited = (message: Message) => message.parts.some((part) => part.type === 'card' && part.quorum?.who.includes(active.ref.memberId));
        return [...ids].flatMap((id) => {
          const message = seen.get(id);
          return message?.topicId === active.ref.topicId && ownerHistory.get(id) && !invited(message) ? [message] : [];
        });
      }
      function canTake({ active, plan }: Selection, to: string) {
        const member = members.get(to);
        if (to === active.ref.memberId || member?.kind !== 'agent' || !members.canReceive(to) || !a2a.worksIn(active.ref.topicId, to)) return false;
        if (plan) return !plan.sourceMessageId || !!messages.forMember(to).get(plan.sourceMessageId);
        return sourceFor(active, to).length > 0;
      }
      function selectionsFor(refs: PendingRef[]): Selection[] {
        const selections = new Map<string, Selection>();
        for (const ref of refs) {
          const active = actionable(ref);
          if (!active) continue;
          const plans = related(active);
          if (plans?.length) {
            for (const plan of plans) if (!selections.has(plan.id)) selections.set(plan.id, { active, plan });
          } else if (!ref.planned) selections.set(ref.replyId, { active });
        }
        return [...selections.values()];
      }
      const snapshotsOf = (memberId: string, attempts?: Attempt[]): Snapshot[] => {
        const wanted = attempts ? new Map(attempts.map((attempt) => [attempt.replyId, attempt.turnId])) : undefined;
        return refsOf(memberId).flatMap((ref) => {
          if (wanted && wanted.get(ref.replyId) !== ref.turnId) return [];
          const active = actionable(ref);
          if (!active) return [];
          const plans = related(active) ?? [];
          const sources = sourceFor(active, OWNER_ID);
          if (!plans.length && !sources.length) return [];
          const planSources = plans.flatMap((plan) => {
            const source = plan.sourceMessageId ? ownerHistory.get(plan.sourceMessageId) : undefined;
            return source ? [source] : [];
          });
          const floor = active.reply.thread ? ownerHistory.get(active.reply.thread) : undefined;
          const allVisible = (message: Message) => message.visibility === undefined || message.visibility === 'all';
          const visibility = [active.reply, ...sources, ...planSources, ...(floor ? [floor] : [])].every(allVisible) ? 'all' as const : active.reply.visibility;
          return [{ active, plans, sources, visibility }];
        });
      };

      /* Work handed to another member is settled for the one whose attempt failed, by exactly what was handed over and only
         while that failed attempt still owes it. Anyone who would retry the old attempt then finds nothing left to do. */
      const settleHanded = ({ topicId, memberId, turnId }: Reference, ids: readonly string[]) => a2a.settleFailed(topicId, memberId, turnId, ids);
      const assignmentOf = (planId: string, topicId: string) => {
        const at = ctx.when('plans')?.source(planId)?.assignment;
        const [topic, id] = at?.replace(/^chat-/, '').split('/') ?? [];
        return topic === topicId && id ? id : undefined;
      };

      // Pausing stops the member everywhere, so it needs the owner to have seen every current attempt, and hands all of them over.
      function requireCurrentAttempts(memberId: string, attempts: Attempt[]) {
        const refs = refsOf(memberId).filter((ref) => visible(ref) && actionable(ref));
        const member = members.get(memberId);
        const versions = new Map(attempts.map((attempt) => [attempt.replyId, attempt.turnId]));
        if (!member?.adapter || !refs.length || versions.size !== refs.length || versions.size !== attempts.length
          || refs.some((ref) => versions.get(ref.replyId) !== ref.turnId)) throw stale();
      }

      function publish(memberId: string, changed = false) {
        const active: { one: Active; plans: RelatedPlan[] }[] = [];
        for (const ref of refsOf(memberId)) {
          const one = resolve(ref);
          const plans = one && related(one);
          if (!one || (ref.planned && plans?.length === 0)) {
            pending.delete(ref.replyId);
            changed = true;
            continue;
          }
          if (plans?.length && !ref.planned) {
            ref.planned = true;
            changed = true;
          }
          // A failure the owner's mute hid stays handled once the mute is lifted: it remains a health fact,
          // and only a later attempt notifies again.
          if (!ref.dismissed && notices.hides(noticePrefix + ref.replyId)) {
            ref.dismissed = true;
            changed = true;
          }
          // The queue is in memory. Preserve the failed attempt so a restart can show it again if still current.
          if (!hasQueuedRetry(ref)) active.push({ one, plans: plans ?? [] });
        }
        if (changed) save();
        const groupKey = noticePrefix + memberId;
        const shown = active.filter(({ one: { ref } }) => visible(ref));
        const allAttempts = shown.map(({ one: { ref } }) => ({ replyId: ref.replyId, turnId: ref.turnId }));
        const base = api + '/' + encodeURIComponent(memberId);
        const pause = (member: Member, body: { attempts: Attempt[] }): NoticeAction => ({ ...label('pause'), method: 'POST', path: base + '/pause', body, danger: true, confirm: {
          title: text('pauseTitle', { member: member.name }), titleI18n: msg('pauseTitle', { member: member.name }),
          text: text('pauseText'), textI18n: msg('pauseText'),
        } });
        // Offer handoff only when someone can take at least one of the listed attempts.
        const handoff = (member: Member, refs: PendingRef[], body: { attempts: Attempt[]; current?: Attempt[] }, labelKey: 'handoff' | 'handoffAll', textKey: 'handoffText' | 'handoffAllText'): NoticeAction[] => {
          const selections = selectionsFor(refs);
          const candidates = members.list().filter((candidate) => selections.some((selection) => canTake(selection, candidate.id)))
            .map(({ id: value, name: label }) => ({ value, label }));
          if (!candidates.length) return [];
          const fields: NoticeField[] = [
            { name: 'to', label: text('handoffTo'), labelI18n: msg('handoffTo'), options: candidates },
            { name: 'pause', label: text('handoffPause', { member: member.name }), labelI18n: msg('handoffPause', { member: member.name }), check: true },
          ];
          return [{ ...label(labelKey), method: 'POST', path: base + '/handoff', body, confirm: {
            title: text('handoffTitle', { member: member.name }), titleI18n: msg('handoffTitle', { member: member.name }),
            text: text(textKey), textI18n: msg(textKey), ok: text('handoffOk'), okI18n: msg('handoffOk'), fields,
          } }];
        };
        const all = { attempts: allAttempts };
        // Pause covers every current attempt, so it and the group actions change on every notice when the group
        // changes; refreshing only actions keeps each notice's time and place.
        const groupActions: NoticeAction[] | undefined = shown.length > 1 ? [
          pause(shown[0]!.one.member, all),
          ...handoff(shown[0]!.one.member, shown.map(({ one: { ref } }) => ref), all, 'handoffAll', 'handoffAllText'),
          { ...label('restartAll'), method: 'POST', path: base + '/retry', body: all },
        ] : undefined;
        const desiredKeys = new Set<string>();
        for (const { one: { ref, issue, turn, member }, plans } of shown) {
          const key = noticePrefix + ref.replyId;
          desiredKeys.add(key);
          const open = address.message(ref.topicId, ref.replyId);
          const itemBody = { attempts: [{ replyId: ref.replyId, turnId: ref.turnId }] };
          const i18nText = ljoin([
            link(topics.get(ref.topicId)!.title, open),
            msg('failed'),
            ...(issue.reason ? [md(issue.reason)] : []),
            ...(turn.modelMismatch && turn.model ? [msg('modelMismatch', { configured: md(turn.modelMismatch), actual: md(turn.model) })] : []),
            ...plans.map((plan) => link(plan.title, address.item('plans', plan.id))),
          ], ' · ');
          const actions: NoticeAction[] = [
            pause(member, all),
            ...handoff(member, [ref], { ...itemBody, current: allAttempts }, 'handoff', 'handoffText'),
            { ...label('restart'), method: 'POST', path: base + '/retry', body: itemBody },
          ];
          const rendered = i18n.render(i18nText);
          const existing = notices.list().find((notice) => notice.key === key);
          if (!existing || existing.text !== rendered || existing.open !== open || existing.group !== groupKey
            || JSON.stringify(existing.actions ?? []) !== JSON.stringify(actions)
            || JSON.stringify(existing.groupActions) !== JSON.stringify(groupActions)) {
            notices.add({ key, group: groupKey, open, from: { kind: 'member', id: memberId }, text: rendered, i18n: i18nText, actions,
              ...(groupActions ? { groupActions } : {}) });
          }
        }
        for (const notice of notices.list()) {
          if (!notice.key?.startsWith(noticePrefix)) continue;
          if (notice.group === groupKey && !desiredKeys.has(notice.key)) {
            notices.removeKey(notice.key);
          }
        }
        ctx.runtime.emit('memberHealth.changed', { memberId });
      }

      async function pauseMember(memberId: string, attempts?: Attempt[]) {
        const items = snapshotsOf(memberId, attempts);
        const member = members.get(memberId);
        if (!member?.adapter) throw stale();
        members.save({ id: member.id, enabled: false });
        if (!items.length) return { feedback: text('paused', { member: member.name }) };

        const groups = new Map<string, { topicId: string; thread?: string; visibility: Message['visibility']; items: Snapshot[] }>();
        for (const item of items) {
          const topicId = item.active.ref.topicId, thread = item.active.reply.thread ?? '';
          const visibilityKey = Array.isArray(item.visibility) ? JSON.stringify([...item.visibility].sort()) : String(item.visibility ?? '');
          const key = topicId + '\n' + thread + '\n' + visibilityKey;
          let group = groups.get(key);
          if (!group) groups.set(key, group = { topicId, ...(thread ? { thread } : {}), visibility: item.visibility, items: [] });
          group.items.push(item);
        }
        const planCache = new Map<string, ListedPlan[]>();
        const feedback = [text('paused', { member: member.name })];
        for (const group of groups.values()) {
          const contexts = await Promise.all(group.items.map((item) => contextForAttempt(
            item.active, item.sources, new Set(item.plans.map((plan) => plan.id)), group.visibility, planCache,
          )));
          const visibleFloor = group.thread ? visibleTopicMessage(group.topicId, group.thread, group.visibility) : undefined;
          const seenSources = new Map<string, Message>();
          const seenPlans = new Map<string, ListedPlan>();
          const seenReceipts = new Map<string, Message>();
          let groupFloor = visibleFloor;
          for (const [index, item] of group.items.entries()) {
            const detail = contexts[index]!;
            if (!groupFloor && detail.floor) groupFloor = detail.floor;
            for (const source of item.sources) if (!seenSources.has(source.id)) seenSources.set(source.id, source);
            for (const plan of detail.plans) if (!seenPlans.has(plan.id)) seenPlans.set(plan.id, plan);
            if (detail.receipt && !seenReceipts.has(detail.receipt.id)) seenReceipts.set(detail.receipt.id, detail.receipt);
          }
          const hasVerifiableContext = seenPlans.size > 0 || seenReceipts.size > 0;
          const lines = [text(hasVerifiableContext ? 'pauseVerify' : 'pauseFallback', { member: member.name }), ''];
          lines.push(...formatFloorAndSourceLines(groupFloor, [...seenSources.values()]));
          for (const plan of seenPlans.values()) lines.push(formatPlanLine(plan, group.topicId, group.visibility));
          for (const receipt of [...seenReceipts.values()].sort((a, b) => (b.seq ?? 0) - (a.seq ?? 0))) {
            lines.push(formatReceiptLine(receipt));
          }
          lines.push('', text('pausePlanHint'));
          const { message } = a2a.send({
            topicId: group.topicId, from: notifier.sender,
            ...(visibleFloor ? { fromThread: visibleFloor.id } : {}),
            ...(group.visibility !== undefined ? { visibility: group.visibility } : {}),
            content: lines.join('\n'),
          });
          for (const item of group.items) pending.delete(item.active.ref.replyId);
          const topic = topics.get(group.topicId)!.title;
          const names = message.to.map((memberId) => members.get(memberId)?.name ?? memberId).join('、');
          feedback.push(message.to.length
            ? text('pauseTopic', { topic, member: names })
            : text('pauseNobody', { topic, note: message.note ?? '' }));
        }
        save();
        return { feedback: feedback.join(' ') };
      }

      ctx.provide('memberHealth', {
        status(memberId, viewerId) {
          const failures: Issue[] = [];
          for (const ref of refsOf(memberId)) {
            const issue = actionable(ref, viewerId)?.issue;
            if (issue) failures.push(issue);
          }
          failures.sort((a, b) => b.failedAt - a.failedAt);
          const latest = failures[0];
          return latest ? { state: 'failed' as const, since: latest.failedAt, failures } : { state: 'ok' as const, failures };
        },
      });
      ctx.effect(entry.group('member_health', '处理成员的回合失败'));
      ctx.effect(entry.op({
        name: 'member_health.pause', about: '确认后在所有主题停用该成员。',
        input: batchInput, http: ['POST', api + '/:memberId/pause'],
        run: ({ memberId, attempts }) => {
          requireCurrentAttempts(memberId, attempts);
          return pauseMember(memberId, attempts);
        },
      }));
      ctx.effect(entry.op({
        name: 'member_health.retry', about: '按机主看到的尝试编号原位重试，报告开始、排队与跳过。',
        input: batchInput, http: ['POST', api + '/:memberId/retry'],
        run: ({ memberId, attempts }) => {
          const started: string[] = [], queued: string[] = [], skipped: { replyId: string; reason: string }[] = [];
          for (const attempt of new Map(attempts.map((one) => [one.replyId, one])).values()) {
            try {
              const active = forAttempt(memberId, attempt);
              if (!active) throw stale();
              const result = a2a.retry(active.ref.topicId, attempt.replyId, attempt.turnId);
              ('queued' in result ? queued : started).push(attempt.replyId);
            } catch (error) {
              skipped.push({ replyId: attempt.replyId, reason: errorText(error) });
            }
          }
          return { started, queued, skipped, feedback: text('retryResult', { started: started.length, queued: queued.length, skipped: skipped.length }) };
        },
      }));
      ctx.effect(entry.op({
        name: 'member_health.handoff', about: '把卡上的规划或原楼任务批量交给另一位可接手的成员。',
        input: handoffInput,
        http: ['POST', api + '/:memberId/handoff'],
        async run({ memberId, attempts, current, to, pause }) {
          const unique = [...new Map(attempts.map((one) => [one.replyId, one])).values()];
          if (pause) {
            requireCurrentAttempts(memberId, current ?? attempts);
            if (!unique.length || unique.some((attempt) => !forAttempt(memberId, attempt))) throw stale();
          }
          const skipped: { replyId: string; reason: string }[] = [];
          const refs: Reference[] = [];
          for (const attempt of unique) {
            const active = forAttempt(memberId, attempt);
            if (active) refs.push(active.ref);
            else skipped.push({ replyId: attempt.replyId, reason: text('stale') });
          }
          const handed: string[] = [];
          const planCache = new Map<string, ListedPlan[]>();
          const recipientMember = members.get(to);
          for (const selection of selectionsFor(refs)) {
            const { active, plan } = selection;
            const replyId = active.ref.replyId;
            if (!canTake(selection, to)) {
              skipped.push({ replyId, reason: text('ineligible') });
              continue;
            }
            const work = plan?.id ?? active.ref.turnId;
            if (assigning.has(work)) {
              skipped.push({ replyId, reason: text('stale') });
              continue;
            }
            assigning.add(work);
            try {
              // A retry accepted while this hand-over was being prepared took the work back; do not give it twice.
              const stillOwed = () => !!forAttempt(memberId, { replyId, turnId: active.ref.turnId });
              // Only what this failure still owes is handed over: what another attempt took or someone settled stays with them.
              const owedSources = () => {
                const all = sourceFor(active, to), owed = owedBy(active, all.map(({ id }) => id));
                return all.filter(({ id }) => owed.has(id));
              };
              if (plan) {
                const assignment = assignmentOf(plan.id, active.ref.topicId);
                const inputs = inputsOf(active), owed = owedBy(active, inputs);
                // The plan goes with this failure while it owes some input, and the assignment itself when it was one.
                if (!stillOwed() || (inputs.size && !owed.size) || (assignment && inputs.has(assignment) && !owed.has(assignment))) throw stale();
                await entry.invoke('plans.set', { id: plan.id, member: to });
                if (assignment) settleHanded(active.ref, [assignment]);
              } else {
                const sources = owedSources();
                if (!sources.length) throw stale();
                const threadFloor = active.reply.thread ? ownerHistory.get(active.reply.thread) : undefined;
                const visibility: Message['visibility'] = sources.every((source) => isPublic(source.visibility))
                  && isPublic(active.reply.visibility)
                  && (!threadFloor || isPublic(threadFloor.visibility)) ? 'all' : [OWNER_ID, to];
                const context = await contextForAttempt(active, sources, new Set(), visibility, planCache, recipientMember);
                const hasVerifiableContext = context.plans.length > 0 || !!context.receipt;
                const lines = [
                  text(hasVerifiableContext ? 'handoffVerify' : 'handoffFallback'),
                  '',
                  ...formatFloorAndSourceLines(context.floor, sources),
                  ...context.plans.map((one) => formatPlanLine(one, active.ref.topicId, visibility, to)),
                  ...(context.receipt ? [formatReceiptLine(context.receipt)] : []),
                ];
                const fromThread = active.reply.thread && context.floor?.id === active.reply.thread ? context.floor.id : undefined;
                // Looking up the context waited; if a retry or another attempt took any of it meanwhile, this selection is stale.
                if (!stillOwed() || owedSources().map(({ id }) => id).join() !== sources.map(({ id }) => id).join()) throw stale();
                a2a.send({
                  topicId: active.ref.topicId, from: notifier.sender, targets: [to], requireRecipient: true,
                  ...(fromThread ? { fromThread } : {}),
                  visibility,
                  content: lines.join('\n'),
                });
                settleHanded(active.ref, sources.map(({ id }) => id));
                pending.delete(replyId);
              }
              handed.push(replyId);
            } catch (error) {
              skipped.push({ replyId, reason: errorText(error) });
            } finally {
              assigning.delete(work);
            }
          }
          publish(memberId, true);
          let feedback = text('handoffResult', { member: members.get(to)?.name ?? to, handed: handed.length, skipped: skipped.length });
          // Pause hands over only what the owner confirmed, never a failure they had already dismissed.
          if (pause) feedback += ' ' + (await pauseMember(memberId, current ?? attempts)).feedback;
          return { handed, skipped, feedback };
        },
      }));

      if (home.checkOnly) return;
      let shuttingDown = false;
      ctx.on('host.stopping', () => { shuttingDown = true; });
      ctx.effect(() => {
        if (shuttingDown) return;
        for (const notice of notices.list()) if (notice.key?.startsWith(noticePrefix)) notices.removeKey(notice.key);
      });
      ctx.use({
        phase: Phase.TURN_ENDED,
        handle({ turn, message }) {
          if (!message || turn.status !== 'failed') return;
          const ref = { topicId: turn.topicId, memberId: turn.memberId, replyId: message.id, turnId: turn.id };
          if (!resolve(ref)) return;
          pending.set(ref.replyId, ref);
          publish(ref.memberId, true);
        },
        get: () => ({
          title: '回合失败时发一条通知，按成员分组，带重试、换成员和暂停',
          when: '成员回合以失败结束时',
        }),
      });
      const checkReply = (replyId: string) => {
        const ref = pending.get(replyId);
        if (ref) publish(ref.memberId);
      };
      const checkTopics = (topicIds: readonly string[]) => {
        for (const memberId of new Set([...pending.values()].filter(({ topicId }) => topicIds.includes(topicId)).map(({ memberId }) => memberId))) {
          publish(memberId);
        }
      };
      ctx.on('notice.dismissed', ({ notices: dismissed }) => {
        const affected = new Set<string>();
        for (const notice of dismissed) {
          if (!notice.key?.startsWith(noticePrefix)) continue;
          const ref = pending.get(notice.key.slice(noticePrefix.length));
          if (!ref || ref.dismissed) continue;
          ref.dismissed = true;
          affected.add(ref.memberId);
        }
        if (affected.size) {
          save();
          for (const memberId of affected) publish(memberId);
        }
      });
      ctx.on('turn.retryQueued', ({ replyId }) => checkReply(replyId));
      ctx.on('turn.started', ({ turn }) => checkReply(turn.messageId));
      ctx.on('message.deleted', ({ topicId }) => checkTopics([topicId]));
      ctx.on('topic.updated', ({ topic }) => checkTopics([topic.id]));
      ctx.on('members.changed', () => {
        for (const memberId of new Set([...pending.values()].map(({ memberId }) => memberId))) publish(memberId);
      });
      ctx.on('plans.changed', ({ topicIds }) => checkTopics(topicIds));
      const refresh = () => {
        const ids = new Set(saved.map(({ memberId }) => memberId));
        for (const notice of notices.list()) {
          if (notice.key?.startsWith(noticePrefix)) ids.add((notice.from as { kind: 'member'; id: string }).id);
        }
        for (const memberId of ids) publish(memberId);
        for (const notice of notices.list()) {
          if (notice.key?.startsWith(noticePrefix) && !pending.has(notice.key.slice(noticePrefix.length))) {
            notices.removeKey(notice.key);
          }
        }
      };
      if (ctx.runtime.ready) refresh();
      else ctx.hook('host.ready', refresh);
    },
  };
}
