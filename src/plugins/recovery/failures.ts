import { createHash } from 'node:crypto';
import {
  address, apiPath, array, errorText, HttpError, ljoin, ltext, object, OWNER_ID, readJson, visibleTo, writeDocuments,
} from 'hostlet/sdk';
import type {
  Ctx, Home, Member, MemberHealthAttempt as Attempt, MemberHealthIssue as Issue,
  MemberHealthReference as Reference, Message, NoticeAction, NoticeField, NoticeGroup, TurnRecord,
} from 'hostlet/sdk';

const healthId = 'member-health';
const noticePrefix = healthId + ':';
const string = { type: 'string' } as const;
const boolean = { type: 'boolean' } as const;
const attemptFields = { replyId: string, turnId: string };
const attemptInput = object(attemptFields, ['replyId', 'turnId']);
const memberRef = { ...string, member: true } as const;
const batchInput = object({ memberId: memberRef, attempts: array(attemptInput) }, ['memberId', 'attempts']);
// `current` is every attempt the owner saw for the member; pausing in the same step checks it like a pause does.
const handoffInput = object({
  memberId: memberRef, attempts: array(attemptInput), current: array(attemptInput), to: memberRef, pause: boolean,
}, ['memberId', 'attempts', 'to']);

const packs = {
  zh: {
    failed: '回复失败',
    groupTitle: '{member} · 回复失败',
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
    receiptFallback: '查看回执',
    receiptLine: '最近可见回执：{sender} {link}',
    receiptLineExcerpt: '最近可见回执：{sender} {link}（{excerpt}）',
    stale: '这次失败已处理或已有新的尝试。请刷新后再操作。',
    ineligible: '这个成员无法接手该任务，或无法查看原任务出处。',
  },
  en: {
    failed: 'Reply failed',
    groupTitle: '{member} · Reply failures',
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
    receiptFallback: 'view receipt',
    receiptLine: 'Latest visible receipt: {sender} {link}',
    receiptLineExcerpt: 'Latest visible receipt: {sender} {link} ({excerpt})',
    stale: 'This failure was handled or has a newer attempt. Refresh before continuing.',
    ineligible: 'This member cannot take the work or cannot see the original request.',
  },
};
const msg = (key: keyof typeof packs.zh, params?: Record<string, string | number>) => ltext(healthId + '.' + key, params);
const md = (s: string) => s.replace(/\s+/g, ' ').replace(/[\\[\]<>\x60*_|]/g, '\\$&');
const link = (text: string, href: string) => '[' + md(text) + '](#' + href + ')';

type PendingRef = Reference & { dismissed?: true };
type Active = { ref: PendingRef; turn: TurnRecord; reply: Message; member: Member; issue: Issue };
type Snapshot = { active: Active; sources: Message[]; visibility: Message['visibility'] };
type HandoffContext = { floor?: Message; receipt?: Message };

export const handoffMessageId = (replyId: string, turnId: string) =>
  'msg_recho_' + createHash('sha256').update(`${replyId}:${turnId}`).digest('hex').slice(0, 16);

export interface FailuresController {
  status(memberId: string, viewerId: string): { state: 'ok' | 'failed'; since?: number; failures: Issue[] };
  /** Pending non-dismissed actionable failures visible to `viewerId`, newest first. */
  activeFailures(memberId: string, viewerId?: string): Issue[];
  /** Resolve a failed attempt directly from live channel/turn state (even before it enters `failures.json`). */
  resolveAttempt(ref: Reference, viewerId?: string): Issue | undefined;
  /** Hand off a single failed attempt to `to` (works whether or not the attempt is already in `failures.json`). */
  handoffAttempt(ref: Reference, to: string): { handed: boolean; remainingSources: string[]; reason?: string };
  /** Reconcile a deterministic automatic handoff message that committed before the recovery journal updated. */
  reconcileCommittedHandoff(ref: Reference): { remainingSources: string[] } | undefined;
  onTurnFailed(turn: TurnRecord, message: Message): void;
  onTurnCompleted(turn: TurnRecord): void;
  refresh(): void;
}

export function startFailures(home: Home, ctx: Ctx): FailuresController {
  const a2a = ctx.get('a2a'), members = ctx.get('members'), messages = ctx.get('messages'), topics = ctx.get('topics');
  const notifier = members.register(ctx, {
    name: '异常恢复', handle: 'recovery', icon: 'alert', color: { primary: '#b55a4a' }, needsHandling: true, suggest: false,
  });
  const ownerHistory = messages.forMember(OWNER_ID);
  const notices = ctx.get('notices'), entry = ctx.get('entry'), i18n = ctx.get('i18n');
  ctx.effect(i18n.register(healthId, packs));
  const text = (key: keyof typeof packs.zh, params?: Record<string, string | number>) => i18n.render(msg(key, params));
  const stale = () => new HttpError(409, text('stale'));
  const file = home.path('data', 'recovery', 'failures.json');
  const saved = home.checkOnly ? [] : readJson<PendingRef[]>(file, []);
  const pending = new Map<string, PendingRef>(saved.map((ref) => [ref.replyId, ref]));
  const assigning = new Set<string>();
  // Discardable in-memory cache of the latest completed turn timestamp per member (source of truth stays in a2a_turns).
  // Used only so dismissing an old failure notice after a later healthy turn clears the dismissed record immediately.
  const lastCompletedAt = new Map<string, number>();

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
  // What the owner can act on is what the inbox shows: not dismissed (a mute that hid it dismisses it), and not hidden now.
  const visible = (ref: PendingRef) => !ref.dismissed && !notices.hides(noticePrefix + ref.replyId);
  const forAttempt = (memberId: string, attempt: Attempt) => {
    const ref = pending.get(attempt.replyId);
    if (ref?.memberId === memberId && ref.turnId === attempt.turnId && visible(ref)) return actionable(ref);
  };
  const label = (key: keyof typeof packs.zh) => ({ label: text(key), labelI18n: msg(key) });
  const save = () => { if (!home.checkOnly) writeDocuments(home, [{ path: file, value: [...pending.values()] }]); };
  const isPublic = (visibility: Message['visibility']) => visibility === undefined || visibility === 'all';
  const visibleToScope = (messageVisibility: Message['visibility'], targetVisibility: Message['visibility'], viewerId?: string): boolean => {
    if (viewerId && !visibleTo(messageVisibility, viewerId, members.isLocal)) return false;
    if (isPublic(messageVisibility)) return true;
    if (isPublic(targetVisibility)) return false;
    if (messageVisibility === 'local' && targetVisibility === 'local') return true;
    return Array.isArray(targetVisibility) && targetVisibility.every((memberId) => visibleTo(messageVisibility, memberId, members.isLocal));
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
  const formatExcerpt = (message: Message): string => {
    const raw = message.content.trim() || message.parts.find((part) => part.type === 'card')?.title?.trim() || '';
    if (!raw) return '';
    const oneLine = raw.replace(/\u2063/g, '').replace(/\s+/g, ' ').trim();
    const chars = [...oneLine];
    return md(chars.length > 60 ? chars.slice(0, 60).join('') + '…' : oneLine);
  };
  const receiptLabel = (message: Message) => message.seq !== null ? '#' + message.seq : text('receiptFallback');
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
  const contextForAttempt = (
    active: Active, sources: Message[], targetVisibility: Message['visibility'], viewerId?: string,
  ): HandoffContext => {
    const floor = floorOf(active, sources, targetVisibility, viewerId);
    const receipt = latestVisibleReceipt(active, sources, floor, targetVisibility, viewerId);
    return { ...(floor ? { floor } : {}), ...(receipt ? { receipt } : {}) };
  };

  const inputsOf = ({ turn, reply }: Active) => {
    const ids = new Set(turn.trace?.delivered ?? turn.trace?.read ?? reply.read);
    if (reply.replyTo) ids.add(reply.replyTo);
    return ids;
  };
  const owedBy = ({ ref: { topicId, memberId, turnId } }: Active, ids: Iterable<string>) => {
    const unread = new Set(a2a.pending({ topicId, memberId }).map(({ messageId }) => messageId));
    return new Set([...ids].filter((id) => unread.has(id) && a2a.failedAttempt(topicId, memberId, id)?.id === turnId));
  };
  function sourceFor(active: Active, replacement: string) {
    const seen = messages.forMember(replacement);
    if (active.reply.thread && !seen.get(active.reply.thread)) return [];
    const ids = inputsOf(active);
    const invited = (message: Message) => message.parts.some((part) => part.type === 'card' && part.quorum?.who.includes(active.ref.memberId));
    return [...ids].flatMap((id) => {
      const message = seen.get(id);
      return message?.topicId === active.ref.topicId && ownerHistory.get(id) && !invited(message) ? [message] : [];
    });
  }
  function canTake(active: Active, to: string) {
    const member = members.get(to);
    if (to === active.ref.memberId || member?.kind !== 'agent' || !members.canReceive(to) || !a2a.worksIn(active.ref.topicId, to)) return false;
    return sourceFor(active, to).length > 0;
  }
  const snapshotsOf = (memberId: string, attempts?: Attempt[]): Snapshot[] => {
    const wanted = attempts ? new Map(attempts.map((attempt) => [attempt.replyId, attempt.turnId])) : undefined;
    return refsOf(memberId).flatMap((ref) => {
      if (wanted && wanted.get(ref.replyId) !== ref.turnId) return [];
      const active = actionable(ref);
      if (!active) return [];
      const sources = sourceFor(active, OWNER_ID);
      if (!sources.length) return [];
      const floor = active.reply.thread ? ownerHistory.get(active.reply.thread) : undefined;
      const allVisible = (message: Message) => message.visibility === undefined || message.visibility === 'all';
      const visibility = [active.reply, ...sources, ...(floor ? [floor] : [])].every(allVisible) ? 'all' as const : active.reply.visibility;
      return [{ active, sources, visibility }];
    });
  };
  const settleHanded = ({ topicId, memberId, turnId }: Reference, ids: readonly string[]) => a2a.settleFailed(topicId, memberId, turnId, ids);

  function requireCurrentAttempts(memberId: string, attempts: Attempt[]) {
    const refs = refsOf(memberId).filter((ref) => visible(ref) && actionable(ref));
    const member = members.get(memberId);
    const versions = new Map(attempts.map((attempt) => [attempt.replyId, attempt.turnId]));
    if (!member?.adapter || !refs.length || versions.size !== refs.length || versions.size !== attempts.length
      || refs.some((ref) => versions.get(ref.replyId) !== ref.turnId)) throw stale();
  }

  /** Mark one ref dismissed, or drop it immediately when the member already completed a later healthy turn. */
  const dismissRef = (ref: PendingRef): boolean => {
    const completed = lastCompletedAt.get(ref.memberId);
    if (completed !== undefined) {
      const resolved = resolve(ref);
      if (!resolved || resolved.issue.failedAt < completed) {
        pending.delete(ref.replyId);
        return true;
      }
    }
    if (ref.dismissed) return false;
    ref.dismissed = true;
    return true;
  };

  function publish(memberId: string, changed = false) {
    const active: Active[] = [];
    for (const ref of refsOf(memberId)) {
      const one = resolve(ref);
      if (!one) {
        pending.delete(ref.replyId);
        changed = true;
        continue;
      }
      if (!ref.dismissed && notices.hides(noticePrefix + ref.replyId)) {
        if (dismissRef(ref)) changed = true;
        if (!pending.has(ref.replyId)) continue;
      }
      if (!hasQueuedRetry(ref)) active.push(one);
    }
    if (changed) save();
    const groupKey = noticePrefix + memberId;
    const shown = active.filter(({ ref }) => visible(ref));
    const allAttempts = shown.map(({ ref }) => ({ replyId: ref.replyId, turnId: ref.turnId }));
    const pause = (member: Member, body: { attempts: Attempt[] }): NoticeAction => ({ ...label('pause'), method: 'POST', path: apiPath('/api/member-health/:memberId/pause', { memberId }), body, danger: true, confirm: {
      title: text('pauseTitle', { member: member.name }), titleI18n: msg('pauseTitle', { member: member.name }),
      text: text('pauseText'), textI18n: msg('pauseText'),
    } });
    const handoff = (
      member: Member, items: readonly Active[], body: { attempts: Attempt[]; current?: Attempt[] },
      labelKey: 'handoff' | 'handoffAll', textKey: 'handoffText' | 'handoffAllText',
    ): NoticeAction[] => {
      const candidates = members.list().filter((candidate) => items.some((item) => canTake(item, candidate.id)))
        .map(({ id: value, name: label }) => ({ value, label }));
      if (!candidates.length) return [];
      const fields: NoticeField[] = [
        { name: 'to', label: text('handoffTo'), labelI18n: msg('handoffTo'), options: candidates },
        { name: 'pause', label: text('handoffPause', { member: member.name }), labelI18n: msg('handoffPause', { member: member.name }), check: true },
      ];
      return [{ ...label(labelKey), method: 'POST', path: apiPath('/api/member-health/:memberId/handoff', { memberId }), body, confirm: {
        title: text('handoffTitle', { member: member.name }), titleI18n: msg('handoffTitle', { member: member.name }),
        text: text(textKey), textI18n: msg(textKey), ok: text('handoffOk'), okI18n: msg('handoffOk'), fields,
      } }];
    };
    const all = { attempts: allAttempts };
    const groupActions: NoticeAction[] | undefined = shown.length > 1 ? [
      pause(shown[0]!.member, all),
      ...handoff(shown[0]!.member, shown, all, 'handoffAll', 'handoffAllText'),
      { ...label('restartAll'), method: 'POST', path: apiPath('/api/member-health/:memberId/retry', { memberId }), body: all },
    ] : undefined;
    const desiredKeys = new Set<string>();
    for (const item of shown) {
      const { ref, issue, turn, member } = item;
      const key = noticePrefix + ref.replyId;
      desiredKeys.add(key);
      const open = address.message(ref.topicId, ref.replyId);
      const itemBody = { attempts: [{ replyId: ref.replyId, turnId: ref.turnId }] };
      const i18nText = ljoin([
        link(topics.get(ref.topicId)!.title, open),
        msg('failed'),
        ...(issue.reason ? [md(issue.reason)] : []),
        ...(turn.modelMismatch && turn.model ? [msg('modelMismatch', { configured: md(turn.modelMismatch), actual: md(turn.model) })] : []),
      ], ' · ');
      const actions: NoticeAction[] = [
        pause(member, all),
        ...handoff(member, [item], { ...itemBody, current: allAttempts }, 'handoff', 'handoffText'),
        { ...label('restart'), method: 'POST', path: apiPath('/api/member-health/:memberId/retry', { memberId }), body: itemBody },
      ];
      const group: NoticeGroup = {
        key: groupKey,
        title: text('groupTitle', { member: member.name }),
        titleI18n: msg('groupTitle', { member: member.name }),
        ...(groupActions ? { actions: groupActions } : {}),
      };
      const rendered = i18n.render(i18nText);
      const existing = notices.list().find((notice) => notice.key === key);
      if (!existing || existing.text !== rendered || existing.open !== open
        || JSON.stringify(existing.group) !== JSON.stringify(group)
        || JSON.stringify(existing.actions ?? []) !== JSON.stringify(actions)) {
        notices.add({ key, group, open, from: { kind: 'member', id: memberId }, text: rendered, i18n: i18nText, actions });
      }
    }
    for (const notice of notices.list()) {
      if (!notice.key?.startsWith(noticePrefix)) continue;
      if (notice.group?.key === groupKey && !desiredKeys.has(notice.key)) {
        notices.removeKey(notice.key);
      }
    }
    ctx.runtime.emit('memberHealth.changed', { memberId });
  }

  function pauseMember(memberId: string, attempts?: Attempt[]) {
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
    const feedback = [text('paused', { member: member.name })];
    for (const group of groups.values()) {
      const visibleFloor = group.thread ? visibleTopicMessage(group.topicId, group.thread, group.visibility) : undefined;
      const seenSources = new Map<string, Message>();
      const seenReceipts = new Map<string, Message>();
      let groupFloor = visibleFloor;
      for (const item of group.items) {
        const detail = contextForAttempt(item.active, item.sources, group.visibility);
        if (!groupFloor && detail.floor) groupFloor = detail.floor;
        for (const source of item.sources) if (!seenSources.has(source.id)) seenSources.set(source.id, source);
        if (detail.receipt && !seenReceipts.has(detail.receipt.id)) seenReceipts.set(detail.receipt.id, detail.receipt);
      }
      const lines = [text(seenReceipts.size > 0 ? 'pauseVerify' : 'pauseFallback', { member: member.name }), ''];
      lines.push(...formatFloorAndSourceLines(groupFloor, [...seenSources.values()]));
      for (const receipt of [...seenReceipts.values()].sort((a, b) => (b.seq ?? 0) - (a.seq ?? 0))) {
        lines.push(formatReceiptLine(receipt));
      }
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

  const status = (memberId: string, viewerId: string) => {
    const failures: Issue[] = [];
    for (const ref of refsOf(memberId)) {
      const issue = actionable(ref, viewerId)?.issue;
      if (issue) failures.push(issue);
    }
    failures.sort((a, b) => b.failedAt - a.failedAt);
    const latest = failures[0];
    return latest ? { state: 'failed' as const, since: latest.failedAt, failures } : { state: 'ok' as const, failures };
  };

  const activeFailures = (memberId: string, viewerId = OWNER_ID) => {
    const failures: Issue[] = [];
    for (const ref of refsOf(memberId)) {
      if (ref.dismissed) continue;
      const issue = actionable(ref, viewerId)?.issue;
      if (issue) failures.push(issue);
    }
    failures.sort((a, b) => b.failedAt - a.failedAt);
    return failures;
  };

  ctx.provide('memberHealth', { status });
  ctx.effect(entry.group('member_health', '处理成员的回合失败'));
  ctx.effect(entry.op({
    name: 'member_health.pause', about: '确认后在所有主题停用该成员。',
    input: batchInput, http: ['POST', '/api/member-health/:memberId/pause'],
    run: ({ memberId, attempts }) => {
      requireCurrentAttempts(memberId, attempts);
      return pauseMember(memberId, attempts);
    },
  }));
  ctx.effect(entry.op({
    name: 'member_health.retry', about: '按机主看到的尝试编号原位重试，报告开始、排队与跳过。',
    input: batchInput, http: ['POST', '/api/member-health/:memberId/retry'],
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
  const handoffActive = (active: Active, to: string, messageId?: string): { handed: boolean; remainingSources: string[]; reason?: string } => {
    const replyId = active.ref.replyId;
    const allOwed = [...owedBy(active, inputsOf(active))];
    if (!canTake(active, to)) return { handed: false, remainingSources: allOwed, reason: text('ineligible') };
    const work = active.ref.turnId;
    if (assigning.has(work)) return { handed: false, remainingSources: allOwed, reason: text('stale') };
    assigning.add(work);
    try {
      const all = sourceFor(active, to), owed = owedBy(active, all.map(({ id }) => id));
      const sources = all.filter(({ id }) => owed.has(id));
      if (!sources.length) return { handed: false, remainingSources: allOwed, reason: text('stale') };
      const threadFloor = active.reply.thread ? ownerHistory.get(active.reply.thread) : undefined;
      const visibility: Message['visibility'] = sources.every((source) => isPublic(source.visibility))
        && isPublic(active.reply.visibility)
        && (!threadFloor || isPublic(threadFloor.visibility)) ? 'all' : [OWNER_ID, to];
      const context = contextForAttempt(active, sources, visibility, to);
      const lines = [
        text(context.receipt ? 'handoffVerify' : 'handoffFallback'),
        '',
        ...formatFloorAndSourceLines(context.floor, sources),
        ...(context.receipt ? [formatReceiptLine(context.receipt)] : []),
      ];
      const fromThread = active.reply.thread && context.floor?.id === active.reply.thread ? context.floor.id : undefined;
      if (!messageId || !messages.stored(messageId, { includeDeleted: true })) {
        a2a.send({
          ...(messageId ? { id: messageId } : {}),
          topicId: active.ref.topicId, from: notifier.sender, targets: [to], requireRecipient: true,
          ...(fromThread ? { fromThread } : {}),
          visibility,
          content: lines.join('\n'),
        });
      }
      const handedIds = sources.map(({ id }) => id);
      settleHanded(active.ref, handedIds);
      const handedSet = new Set(handedIds);
      const remainingSources = allOwed.filter((id) => !handedSet.has(id));
      if (pending.delete(replyId)) publish(active.ref.memberId, true);
      return { handed: true, remainingSources };
    } catch (error) {
      return { handed: false, remainingSources: allOwed, reason: errorText(error) };
    } finally {
      assigning.delete(work);
    }
  };

  ctx.effect(entry.op({
    name: 'member_health.handoff', about: '把失败回合对应的原楼任务批量交给另一位可接手的成员。',
    input: handoffInput,
    http: ['POST', '/api/member-health/:memberId/handoff'],
    run({ memberId, attempts, current, to, pause }) {
      const unique = [...new Map(attempts.map((one) => [one.replyId, one])).values()];
      if (pause) {
        requireCurrentAttempts(memberId, current ?? attempts);
        if (!unique.length || unique.some((attempt) => !forAttempt(memberId, attempt))) throw stale();
      }
      const skipped: { replyId: string; reason: string }[] = [];
      const actives: Active[] = [];
      for (const attempt of unique) {
        const active = forAttempt(memberId, attempt);
        if (active) actives.push(active);
        else skipped.push({ replyId: attempt.replyId, reason: text('stale') });
      }
      const handed: string[] = [];
      for (const active of actives) {
        const res = handoffActive(active, to);
        if (res.handed) handed.push(active.ref.replyId);
        else skipped.push({ replyId: active.ref.replyId, reason: res.reason ?? text('stale') });
      }
      publish(memberId, true);
      let feedback = text('handoffResult', { member: members.get(to)?.name ?? to, handed: handed.length, skipped: skipped.length });
      if (pause) feedback += ' ' + pauseMember(memberId, current ?? attempts).feedback;
      return { handed, skipped, feedback };
    },
  }));

  if (!home.checkOnly) {
    let shuttingDown = false;
    ctx.on('host.stopping', () => { shuttingDown = true; });
    ctx.effect(() => {
      if (shuttingDown) return;
      for (const notice of notices.list()) if (notice.key?.startsWith(noticePrefix)) notices.removeKey(notice.key);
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
        if (!ref) continue;
        if (dismissRef(ref)) affected.add(ref.memberId);
      }
      if (affected.size) {
        save();
        for (const memberId of affected) publish(memberId);
      }
    });
    ctx.on('turn.retryQueued', ({ replyId }) => checkReply(replyId));
    ctx.on('turn.started', ({ turn }) => { if (turn.messageId) checkReply(turn.messageId); });
    ctx.on('message.deleted', ({ topicId }) => checkTopics([topicId]));
    ctx.on('topic.updated', ({ topic }) => checkTopics([topic.id]));
    ctx.on('members.changed', () => {
      for (const memberId of new Set([...pending.values()].map(({ memberId }) => memberId))) publish(memberId);
    });
  }

  return {
    status,
    activeFailures,
    resolveAttempt(ref, viewerId = OWNER_ID) {
      return resolve(ref, viewerId)?.issue;
    },
    handoffAttempt(ref, to) {
      const active = actionable(ref);
      if (!active) return { handed: false, remainingSources: [], reason: text('stale') };
      return handoffActive(active, to, handoffMessageId(ref.replyId, ref.turnId));
    },
    reconcileCommittedHandoff(ref) {
      const handoffMsg = messages.stored(handoffMessageId(ref.replyId, ref.turnId), { includeDeleted: true });
      if (!handoffMsg) return undefined;
      const reply = messages.stored(ref.replyId);
      const turn = a2a.turns(ref.topicId, { turnId: ref.turnId })[0];
      const inputIds = new Set<string>([
        ...(turn?.trace?.delivered ?? turn?.trace?.read ?? reply?.read ?? []),
        ...(reply?.replyTo ? [reply.replyTo] : []),
      ]);
      const owedNow = () => {
        const unread = new Set(a2a.pending({ topicId: ref.topicId, memberId: ref.memberId }).map(({ messageId }) => messageId));
        return [...inputIds].filter((id) => unread.has(id) && a2a.failedAttempt(ref.topicId, ref.memberId, id)?.id === ref.turnId);
      };
      const isInvitedQuorum = (id: string) => {
        const m = messages.stored(id);
        return !!m?.parts.some((part) => part.type === 'card' && part.quorum?.who.includes(ref.memberId));
      };
      const before = owedNow();
      const handedIds = before.filter((id) => !isInvitedQuorum(id) && handoffMsg.content.includes(address.message(ref.topicId, id)));
      if (handedIds.length) settleHanded(ref, handedIds);
      if (pending.delete(ref.replyId)) publish(ref.memberId, true);
      return { remainingSources: owedNow() };
    },
    onTurnFailed(turn, message) {
      const existing = pending.get(message.id);
      if (existing && existing.turnId === turn.id) return;
      const ref = { topicId: turn.topicId, memberId: turn.memberId, replyId: message.id, turnId: turn.id };
      if (!resolve(ref)) return;
      pending.set(ref.replyId, ref);
      publish(ref.memberId, true);
    },
    onTurnCompleted(turn) {
      const at = turn.endedAt ?? Date.now();
      if (at > (lastCompletedAt.get(turn.memberId) ?? 0)) lastCompletedAt.set(turn.memberId, at);
      let changed = false;
      for (const ref of refsOf(turn.memberId)) {
        if (!ref.dismissed) continue;
        const resolved = resolve(ref);
        if (!resolved || resolved.issue.failedAt < at) {
          pending.delete(ref.replyId);
          changed = true;
        }
      }
      if (changed) publish(turn.memberId, true);
    },
    refresh() {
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
    },
  };
}
