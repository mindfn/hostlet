import { setTimeout as wait } from 'node:timers/promises';
import { address, errorText, hasContent, ljoin, log, ltext, OWNER_ID, readJson, writeDocuments } from 'hostlet/sdk';
import type { Ctx, ExternalPluginContext, Home, Message, NoticeAction, TurnRecord } from 'hostlet/sdk';
import { networkReachable, parseEndpoints, type ProbeInput } from './probe.ts';

const id = 'recovery';
const outageKey = id + '.outage';
const api = '/api/recovery';
const outageConfigKeys = new Set(['endpoints', 'probeTimeoutSeconds']);
const sameEndpoints = (left: readonly URL[], right: readonly URL[]) =>
  left.length === right.length && left.every((url, index) => url.href === right[index]!.href);
const markdownLabel = (text: string) => text.replace(/[\r\n]+/g, ' ').replace(/[[\]\\]/g, '\\$&');
const time = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
const packs = {
  zh: {
    outage: '网络不可达，{count} 条回复等待恢复。',
    next: '下次检测时间 {time}',
    checking: '正在检测网络',
    probe: '立即检测',
    retryAll: '全部重试',
    cancel: '取消等待',
  },
  en: {
    outage: 'Network unreachable. {count} replies are waiting to retry.',
    next: 'Next check at {time}',
    checking: 'Checking connectivity',
    probe: 'Check now',
    retryAll: 'Retry all',
    cancel: 'Stop waiting',
  },
};

interface Failure {
  topicId: string;
  memberId: string;
  replyId: string;
  turnId: string;
  failedAt: number;
  reason: string | null;
  afterSeq?: number;
}

interface SavedRecovery {
  outage: boolean;
  outageDismissed?: boolean;
  lastProbeAt: number | null;
  items: Failure[];
  candidates?: Failure[];
  retryCounts: Record<string, number>;
}

export interface OutageOptions {
  probe?: (input: ProbeInput) => Promise<boolean>;
  backoffMs?: readonly number[];
  staggerMs?: number;
  maxWaitMs?: number;
}

export interface ReleasedFailure {
  topicId: string;
  memberId: string;
  replyId: string;
  turnId: string;
  failedAt?: number;
  reason?: string | null;
  afterSeq?: number;
  /** Confirmed connectivity state when released: `true` offline, `false` online, `null` unknown (unprobed/aborted). */
  networkUnreachable?: boolean | null;
}

export interface WaitPolicy {
  policyId: string;
  maxRetries: number;
  maxWaitMs: number;
}

export interface OutagePolicyHooks {
  onReleased(items: readonly ReleasedFailure[]): void;
  onEnteredOutage?(replyId: string, turnId: string): void;
  onRetried?(item: ReleasedFailure, policyId: string): void;
  hasNetworkPolicy(): boolean;
  needsNetworkProbe(
    item: { topicId: string; memberId: string; replyId: string; turnId: string; reason: string | null },
    canWait: (maxRetries: number, maxWaitMs: number) => boolean,
  ): boolean;
  /** Re-evaluate a pending outage item through the single policy evaluator (for policy changes and retryAll). */
  decideWait(
    item: { topicId: string; memberId: string; replyId: string; turnId: string; reason: string | null },
    networkUnreachable: boolean | null,
  ): WaitPolicy | undefined | Promise<WaitPolicy | undefined>;
}

export interface OutageController {
  /** Whether outage recovery currently owns `replyId` (either probing in `candidates` or queued in `pending`). */
  owns(replyId: string): boolean;
  /** Whether the host is currently in confirmed network outage backoff mode. */
  isOutage(): boolean;
  /** Whether connectivity probe endpoints are configured. */
  canProbe(): boolean;
  /** Execution entry for a matched `wait_network_retry` policy: checks retry cap & max wait, enqueues into outage pending. */
  enqueueWait(ref: ReleasedFailure, policy: WaitPolicy): boolean;
  /** Record that outage recovery gave up on this failed attempt (not waiting). */
  abandonAttempt(ref: { topicId: string; replyId: string; turnId: string }): void;
  /** Reconcile active outage queues when recovery policies change (live, no plugin reload). */
  reconcilePolicies(): Promise<void>;
  onTurnCompleted(replyId: string): void;
  onTurnFailed(turn: TurnRecord, message: Message | undefined, discardedReplyId?: string): void;
  restore(): void;
}

export function startOutage(
  home: Home,
  plugin: ExternalPluginContext,
  ctx: Ctx,
  {
    probe = networkReachable, backoffMs = [15_000, 30_000, 60_000, 120_000], staggerMs = 500,
    maxWaitMs: optionsMaxWaitMs,
  }: OutageOptions,
  hooks: OutagePolicyHooks,
): OutageController {
  ctx.effect(plugin.config.declare([
    {
      key: 'endpoints', kind: 'list', section: 'network',
      label: { default: '网络探测地址', translations: { en: 'Network probe endpoints' } },
      description: { default: '可填 HTTP 或 HTTPS 地址，包括内网地址。清空后停用探测。', translations: { en: 'HTTP or HTTPS endpoints, including internal addresses. Clear the list to disable probing.' } },
      default: ['https://www.google.com/generate_204', 'https://api.openai.com', 'https://api.deepseek.com', 'https://1.1.1.1/cdn-cgi/trace'],
    },
    {
      key: 'probeTimeoutSeconds', kind: 'number', section: 'network',
      label: { default: '单个地址的超时时间', translations: { en: 'Timeout per endpoint' } },
      description: { default: '每个网络探测地址最多等待多少秒，取值范围为 1 至 60 秒。', translations: { en: 'Maximum seconds to wait for each network probe endpoint, from 1 to 60.' } },
      minimum: 1, maximum: 60, default: 5, unit: 'seconds', integer: true, presets: [3, 5, 10, 15, 30],
    },
  ]));

  const a2a = ctx.get('a2a'), members = ctx.get('members'), topics = ctx.get('topics');
  const messages = ctx.get('messages'), history = messages.forMember(OWNER_ID);
  const notices = ctx.get('notices'), entry = ctx.get('entry'), i18n = ctx.get('i18n'), push = ctx.get('push');
  ctx.effect(i18n.register(id, packs));

  const readConfig = () => {
    const settings = plugin.config.all();
    const nextEndpoints = parseEndpoints(Array.isArray(settings.endpoints) ? settings.endpoints : []);
    const nextTimeoutMs = Math.trunc(1000 * Math.min(60, Math.max(1, Number(settings.probeTimeoutSeconds) || 1)));
    return {
      endpoints: nextEndpoints,
      timeoutMs: nextTimeoutMs,
    };
  };
  let { endpoints, timeoutMs } = readConfig();
  const detects = () => endpoints.length > 0 && hooks.hasNetworkPolicy();
  const file = home.path('data', id, 'pending.json');
  const empty: SavedRecovery = { outage: false, lastProbeAt: null, items: [], retryCounts: {} };
  const saved = home.checkOnly ? empty : readJson(file, empty);
  const pending = new Map(saved.items.map((item) => [item.replyId, item]));
  const retryCounts = new Map(Object.entries(saved.retryCounts));
  const candidates = new Map((saved.candidates ?? []).map((item) => [item.replyId, item]));
  /** Candidates already probed offline whose async policy decision is still in flight (kept persisted until settled). */
  const deciding = new Set<string>();
  const hasUnprobedCandidates = () => [...candidates.keys()].some((replyId) => !deciding.has(replyId));
  let { outage, lastProbeAt, outageDismissed = false } = saved;
  let nextProbeAt: number | null = null;
  let step = 0, poll: NodeJS.Timeout | undefined;
  let checking: { control: AbortController; task: Promise<boolean | null> } | undefined;
  let dispatching: { control: AbortController; task: Promise<void> } | undefined;
  let reconcileSeq = 0;
  let stopped = false;

  const { db } = ctx.get('store');
  db.exec(`CREATE TABLE IF NOT EXISTS recovery_gave_up (
    turn_id TEXT PRIMARY KEY, reply_id TEXT NOT NULL
  )`);
  const gaveUpQuery = db.prepare('SELECT 1 FROM recovery_gave_up WHERE turn_id = ? AND reply_id = ?');
  const recordGiveUp = db.prepare('INSERT OR IGNORE INTO recovery_gave_up (turn_id, reply_id) VALUES (?, ?)');
  const gaveUp = (replyId: string, turnId: string) => !!gaveUpQuery.get(turnId, replyId);
  const status = (viewerId = OWNER_ID) => {
    const visible = messages.forMember(viewerId);
    return {
      outage, lastProbeAt, nextProbeAt,
      items: [...pending.values()].filter((item) => visible.get(item.replyId)),
    };
  };
  let lastPushed = '';
  const pushed = push.collection('recovery', { list: () => [status(OWNER_ID)] });
  const pushStatus = () => {
    if (home.checkOnly || stopped) return;
    const json = JSON.stringify(status(OWNER_ID));
    if (json === lastPushed) return;
    lastPushed = json;
    pushed.replace();
  };
  const save = () => {
    if (home.checkOnly) return;
    writeDocuments(home, [{ path: file, value: {
      outage, ...(outageDismissed ? { outageDismissed: true } : {}), lastProbeAt, items: [...pending.values()],
      ...(candidates.size ? { candidates: [...candidates.values()] } : {}), retryCounts: Object.fromEntries(retryCounts),
    } satisfies SavedRecovery }]);
    ctx.runtime.emit('recovery.changed', {});
    pushStatus();
  };
  const effectiveMaxWaitMs = (policyMaxWaitMs: number) => optionsMaxWaitMs ?? policyMaxWaitMs;
  const outageExpired = (item: Failure, policyMaxWaitMs: number, now = Date.now()) => {
    const limit = effectiveMaxWaitMs(policyMaxWaitMs);
    return limit > 0 && now - item.failedAt > limit;
  };
  const canWait = (item: Failure, maxRetries: number, maxWaitMs: number) =>
    (retryCounts.get(item.replyId) ?? 0) < maxRetries && !outageExpired(item, maxWaitMs);
  const matchWait = async (item: Failure, networkUnreachable: boolean | null): Promise<WaitPolicy | undefined> => {
    if (!endpoints.length) return undefined;
    const matched = await hooks.decideWait(item, networkUnreachable);
    if (!endpoints.length || !matched) return undefined;
    if (!canWait(item, matched.maxRetries, matched.maxWaitMs)) return undefined;
    return matched;
  };
  const needsProbe = (item: Failure): boolean => {
    if (!detects()) return false;
    return hooks.needsNetworkProbe(item, (maxRetries, maxWaitMs) => canWait(item, maxRetries, maxWaitMs));
  };
  const isFloorProgress = (message: Message) => message.from.kind === 'member' && hasContent(message)
    && message.status !== 'failed' && message.status !== 'canceled' && message.status !== 'processing';
  const someAfter = (topicId: string, query: { thread?: string }, since: number, predicate: (message: Message) => boolean): boolean => {
    let cursor = since;
    for (;;) {
      const page = history.page(topicId, { ...query, after: cursor, limit: 200 });
      if (page.some(predicate)) return true;
      const last = page.at(-1)?.seq;
      if (page.length < 200 || last === null || last === undefined || last <= cursor) return false;
      cursor = last;
    }
  };
  const floorAdvanced = (reply: Message, afterSeq?: number): boolean => {
    const since = afterSeq ?? reply.seq;
    if (since === null || since === undefined) return false;
    const floor = reply.thread ?? reply.id;
    if (someAfter(reply.topicId, { thread: floor }, since, isFloorProgress)) return true;
    if (reply.thread !== null) return false;
    return someAfter(reply.topicId, {}, since, (message) => isFloorProgress(message)
      && (message.replyTo === reply.id || (reply.replyTo !== null && message.replyTo === reply.replyTo)));
  };
  const failedReply = (replyId: string) => {
    const reply = history.get(replyId);
    if (reply?.from.kind !== 'member' || reply.terminal?.status !== 'failed') return;
    const topic = topics.get(reply.topicId), member = members.get(reply.from.id);
    if (!topic || topic.archivedAt !== null || topic.deletedAt !== null || !member?.enabled || !a2a.worksIn(topic.id, member.id)) return;
    return reply;
  };
  const hasQueuedRetry = (topicId: string, replyId: string, turnId: string) =>
    a2a.queuedRetries(topicId, OWNER_ID).some((retry) => retry.replyId === replyId && retry.turnId === turnId);
  const abandon = ({ topicId, replyId, turnId }: Failure) => {
    const retrying = a2a.live(topicId).some((turn) => turn.messageId === replyId && turn.turnId !== turnId);
    if (retrying || hasQueuedRetry(topicId, replyId, turnId)) return;
    recordGiveUp.run(turnId, replyId);
  };
  const owingTurns = (topicId: string, memberId: string) => new Set(a2a.pending({ topicId, memberId })
    .map(({ messageId }) => a2a.failedAttempt(topicId, memberId, messageId)?.id));
  const owes = ({ topicId, memberId, turnId }: Failure) => owingTurns(topicId, memberId).has(turnId);
  const current = (item: Failure) => failedReply(item.replyId)?.turnId === item.turnId && !gaveUp(item.replyId, item.turnId) && owes(item);
  const action = (key: string, path: string, body?: Record<string, unknown>): NoticeAction => {
    const labelI18n = ltext(id + '.' + key);
    return { label: i18n.render(labelI18n), labelI18n, method: 'POST', path, ...(body ? { body } : {}) };
  };
  const outageActions = [action('probe', api + '/probe'), action('retryAll', api + '/retry-all'), action('cancel', api + '/cancel')];
  const showOutage = () => {
    if (outageDismissed) return;
    const links = [...pending.values()].map(({ topicId, memberId, replyId }) => {
      const label = [topics.get(topicId)?.title ?? topicId, members.get(memberId)?.name ?? memberId].join(' · ');
      return '- [' + markdownLabel(label) + '](#' + address.message(topicId, replyId) + ')';
    }).join('\n');
    const i18nText = ljoin([
      ltext(outageKey, { count: pending.size }),
      links,
      nextProbeAt === null ? ltext(id + '.checking') : ltext(id + '.next', { time: time.format(nextProbeAt) }),
    ], '\n\n');
    const text = i18n.render(i18nText);
    if (notices.list().find((notice) => notice.key === outageKey)?.text === text) return;
    notices.add({ key: outageKey, from: { kind: 'system', id }, text, i18n: i18nText, actions: outageActions });
  };
  const clearPoll = () => {
    const hadNext = nextProbeAt !== null;
    clearTimeout(poll);
    poll = undefined;
    nextProbeAt = null;
    if (hadNext) pushStatus();
  };
  const leaveOutage = () => {
    outage = false;
    outageDismissed = false;
    step = 0;
    clearPoll();
    notices.removeKey(outageKey);
  };
  const persistPending = () => {
    if (!pending.size) leaveOutage();
    save();
    if (outage) showOutage();
  };
  const abortProbe = () => {
    checking?.control.abort();
    checking = undefined;
  };
  const toReleased = ({ topicId, memberId, replyId, turnId, failedAt, reason, afterSeq }: Failure, networkUnreachable?: boolean | null): ReleasedFailure => ({
    topicId, memberId, replyId, turnId, failedAt, reason,
    ...(afterSeq !== undefined ? { afterSeq } : {}),
    ...(networkUnreachable !== undefined ? { networkUnreachable } : {}),
  });
  const notifyReleased = (items: readonly ReleasedFailure[]) => {
    if (items.length && !stopped) hooks.onReleased(items);
  };
  const forget = (replyId: string, removeCount: boolean, deleted = false) => {
    const item = pending.get(replyId) ?? candidates.get(replyId);
    deciding.delete(replyId);
    const probing = candidates.delete(replyId);
    const removed = pending.delete(replyId);
    const cleared = removeCount && retryCounts.delete(replyId);
    if (deleted && item) abandon(item);
    if (removed || cleared) persistPending();
    else if (probing) save();
  };
  const prune = () => {
    let changed = false;
    let candidatesChanged = false;
    const droppedCandidates: ReleasedFailure[] = [];
    for (const [replyId, item] of candidates) {
      const reply = failedReply(item.replyId);
      if (!current(item) || (reply && floorAdvanced(reply, item.afterSeq))) {
        deciding.delete(replyId);
        candidates.delete(replyId);
        abandon(item);
        droppedCandidates.push(toReleased(item, outage ? true : null));
        candidatesChanged = true;
      }
    }
    for (const [replyId, item] of pending) {
      const reply = failedReply(item.replyId);
      if (!current(item) || (reply && floorAdvanced(reply, item.afterSeq))) {
        pending.delete(replyId);
        abandon(item);
        changed = true;
      }
    }
    if (changed) persistPending();
    else if (candidatesChanged) save();
    if (droppedCandidates.length) notifyReleased(droppedCandidates);
  };
  const background = (task: Promise<unknown>) => {
    void task.catch((error: unknown) => log(id, errorText(error)));
  };
  const schedule = (delay: number) => {
    nextProbeAt = Date.now() + delay;
    poll = setTimeout(() => {
      poll = undefined;
      background(check());
    }, delay).unref();
    pushStatus();
  };

  const retryAll = (automatic = false): Promise<void> => {
    if (dispatching) return dispatching.task;
    if (!pending.size || stopped || home.checkOnly) return Promise.resolve();
    reconcileSeq++;
    const wasOutage = outage;
    abortProbe();
    leaveOutage();
    save();
    const groups = new Map<string, Failure[]>();
    for (const item of [...pending.values()].sort((a, b) => a.failedAt - b.failedAt)) {
      const pair = item.topicId + ':' + item.memberId;
      const group = groups.get(pair) ?? [];
      group.push(item);
      groups.set(pair, group);
    }
    const control = new AbortController(), { signal } = control;
    const task = Promise.resolve().then(async () => {
      const released: ReleasedFailure[] = [];
      for (const [index, group] of [...groups.values()].entries()) {
        if (index > 0) await wait(staggerMs, undefined, { signal, ref: false });
        if (signal.aborted || stopped) return;
        for (const item of group) {
          if (signal.aborted || stopped) return;
          if (pending.get(item.replyId) !== item) continue;
          // Re-validate the matched wait policy as an offline failure (for which it was queued) before dispatching retry.
          const waitMatch = automatic ? await matchWait(item, true) : undefined;
          if (signal.aborted || stopped) return;
          if (pending.get(item.replyId) !== item) continue;
          const reply = failedReply(item.replyId);
          const advanced = !!reply && floorAdvanced(reply, item.afterSeq);
          const valid = current(item);
          let handedOff = false;
          if (valid && (!automatic || (!advanced && !!waitMatch))) {
            try {
              a2a.retry(item.topicId, item.replyId, item.turnId);
              handedOff = true;
              retryCounts.set(item.replyId, (retryCounts.get(item.replyId) ?? 0) + 1);
              if (automatic && waitMatch) hooks.onRetried?.(toReleased(item), waitMatch.policyId);
            } catch (error) {
              log(id, 'could not retry ' + item.replyId, errorText(error));
            }
          }
          pending.delete(item.replyId);
          if (!handedOff) {
            abandon(item);
            if (valid) released.push(toReleased(item, automatic ? false : (wasOutage ? true : null)));
          }
          save();
        }
      }
      if (!signal.aborted && !stopped) notifyReleased(released);
    }).catch((error: unknown) => {
      if (!signal.aborted) throw error;
    }).finally(() => {
      if (dispatching?.control !== control) return;
      dispatching = undefined;
      if (!stopped && hasUnprobedCandidates()) background(check());
    });
    dispatching = { control, task };
    return task;
  };

  const check = (): Promise<boolean | null> => {
    if (checking) return checking.task;
    if (!endpoints.length || dispatching || stopped || home.checkOnly) return Promise.resolve(null);
    clearPoll();
    const control = new AbortController(), { signal } = control;
    const task = Promise.resolve().then(() => probe({ endpoints, timeoutMs, signal })).then((reachable) => {
      if (signal.aborted) return null;
      lastProbeAt = Date.now();
      const released: ReleasedFailure[] = [];
      const batch = [...candidates.values()].filter((item) => !deciding.has(item.replyId));
      // Do not evaluate policies here with partial signals: release probed candidates with confirmed
      // connectivity (`networkUnreachable = !reachable`) so the single policy evaluator decides once.
      // Offline candidates remain persisted in `candidates` (marked in-memory as `deciding`) until
      // `enqueueWait` moves them to `pending` or `abandonAttempt` settles them, so restarts preserve them.
      for (const item of batch) {
        if (reachable || !current(item)) {
          deciding.delete(item.replyId);
          candidates.delete(item.replyId);
          abandon(item);
          if (reachable) released.push(toReleased(item, false));
          continue;
        }
        deciding.add(item.replyId);
        released.push(toReleased(item, true));
      }
      save();
      if (reachable) {
        if (pending.size) background(retryAll(true));
        notifyReleased(released);
      } else {
        notifyReleased(released);
        outage = pending.size > 0;
        if (outage && !poll) schedule(backoffMs[Math.min(step++, backoffMs.length - 1)]!);
        persistPending();
      }
      return reachable;
    }).finally(() => {
      if (checking?.control !== control) return;
      checking = undefined;
      if (outage && !poll) {
        schedule(backoffMs[Math.min(step++, backoffMs.length - 1)]!);
        showOutage();
      }
    });
    checking = { control, task };
    if (outage) showOutage();
    return task;
  };

  const cancel = () => {
    if (home.checkOnly) return;
    reconcileSeq++;
    const wasOutage = outage;
    abortProbe();
    dispatching?.control.abort();
    dispatching = undefined;
    const released: ReleasedFailure[] = [];
    for (const item of candidates.values()) {
      abandon(item);
      released.push(toReleased(item, wasOutage ? true : null));
    }
    deciding.clear();
    candidates.clear();
    leaveOutage();
    for (const item of pending.values()) {
      abandon(item);
      released.push(toReleased(item, wasOutage ? true : false));
    }
    pending.clear();
    save();
    notifyReleased(released);
  };
  const dropIneligibleCandidates = () => {
    const released: ReleasedFailure[] = [];
    let droppedCandidates = false;
    for (const [replyId, item] of candidates) {
      if (needsProbe(item)) continue;
      deciding.delete(replyId);
      candidates.delete(replyId);
      abandon(item);
      released.push(toReleased(item, outage ? true : null));
      droppedCandidates = true;
    }
    return { droppedCandidates, released };
  };
  // Phase 1 (pure async evaluation): collect pending items to drop without mutating `pending` or `recovery_gave_up`.
  const collectIneligiblePending = async (seq: number, wasOutage: boolean): Promise<Failure[] | null> => {
    const toDrop: Failure[] = [];
    for (const [replyId, item] of [...pending.entries()]) {
      const keep = endpoints.length > 0 ? !!(await matchWait(item, wasOutage ? true : false)) : false;
      if (stopped || seq !== reconcileSeq) return null;
      if (pending.get(replyId) !== item) continue;
      if (!keep) toDrop.push(item);
    }
    if (stopped || seq !== reconcileSeq) return null;
    return toDrop;
  };
  const reconcileState = async (probeChanged: boolean) => {
    if (stopped || home.checkOnly) return;
    const seq = ++reconcileSeq;
    const wasOutage = outage;
    const pendingDrops = await collectIneligiblePending(seq, wasOutage);
    if (!pendingDrops || stopped || seq !== reconcileSeq) return;
    // Phase 2 (atomic synchronous commit): still the latest reconcile pass, commit all drops and releases together.
    const released: ReleasedFailure[] = [];
    let droppedPending = false;
    for (const item of pendingDrops) {
      if (pending.get(item.replyId) !== item) continue;
      pending.delete(item.replyId);
      abandon(item);
      released.push(toReleased(item, wasOutage ? true : false));
      droppedPending = true;
    }
    const cand = dropIneligibleCandidates();
    const droppedCandidates = cand.droppedCandidates;
    released.push(...cand.released);
    const activeDetect = detects();
    const needReset = probeChanged || !endpoints.length
      || ((!pending.size && !hasUnprobedCandidates()) && (droppedPending || droppedCandidates || outage || !!poll));
    if (needReset) {
      abortProbe();
      clearPoll();
      step = 0;
    }
    if (needReset && activeDetect) {
      if (pending.size) {
        if (outage) schedule(Math.min(1000, backoffMs[0]!));
        else background(retryAll(true));
      } else if (hasUnprobedCandidates() && !dispatching) {
        background(check());
      }
    }
    if (droppedPending || (!pending.size && outage)) {
      persistPending();
    } else if (droppedCandidates) {
      save();
    } else if (needReset && outage) {
      showOutage();
    }
    notifyReleased(released);
  };
  const reconfigure = () => {
    if (stopped) return;
    const next = readConfig();
    const probeChanged = !sameEndpoints(endpoints, next.endpoints) || timeoutMs !== next.timeoutMs;
    if (!probeChanged) return;
    endpoints = next.endpoints;
    timeoutMs = next.timeoutMs;
    if (!endpoints.length) {
      reconcileSeq++;
      // Clearing endpoints needs no async signal checks: drop immediately so config saves observe clean state.
      const released: ReleasedFailure[] = [];
      for (const item of candidates.values()) {
        abandon(item);
        released.push(toReleased(item, outage ? true : null));
      }
      deciding.clear();
      candidates.clear();
      const wasOutage = outage;
      for (const item of pending.values()) {
        abandon(item);
        released.push(toReleased(item, wasOutage ? true : false));
      }
      pending.clear();
      abortProbe();
      clearPoll();
      step = 0;
      persistPending();
      notifyReleased(released);
      return;
    }
    background(reconcileState(true));
  };
  ctx.on('config.changed', ({ scope, key }) => {
    if (scope === 'plugin:recovery' && (!key || outageConfigKeys.has(key))) reconfigure();
  });

  const stop = () => {
    if (stopped) return;
    stopped = true;
    clearPoll();
    abortProbe();
    dispatching?.control.abort();
    if (!home.checkOnly) notices.removeKey(outageKey);
  };
  ctx.on('host.stopping', stop);
  ctx.effect(stop);

  ctx.effect(entry.op({
    name: 'recovery.status', about: '查看网络恢复与等待重试的回复。',
    http: ['GET', api], agent: true, run: (_args, caller) => caller.member?.id ? status(caller.member.id) : pushed.list()[0]!,
  }));
  ctx.effect(entry.op({
    name: 'recovery.probe', about: '立即检测配置中的网络探测地址。',
    http: ['POST', api + '/probe'], run: async () => ({ reachable: await check(), ...status() }),
  }));
  ctx.effect(entry.op({
    name: 'recovery.retry_all', about: '原位重试等待恢复的回复。',
    http: ['POST', api + '/retry-all'], run: async () => { await retryAll(); return status(); },
  }));
  ctx.effect(entry.op({
    name: 'recovery.cancel', about: '停止等待网络恢复，失败回复留给成员异常通知或自动策略处理。',
    http: ['POST', api + '/cancel'], run: () => { cancel(); return status(); },
  }));

  if (!home.checkOnly) {
    ctx.on('notice.dismissed', ({ notices: dismissed }) => {
      if (dismissed.some((notice) => notice.key === outageKey) && !outageDismissed) {
        outageDismissed = true;
        save();
      }
    });
    ctx.on('turn.retryQueued', ({ replyId }) => forget(replyId, false));
    ctx.on('channel.updated', ({ topicId }) => {
      const owing = new Map<string, Set<string | undefined>>();
      const owed = ({ memberId, turnId }: Failure) => {
        let turns = owing.get(memberId);
        if (!turns) owing.set(memberId, turns = owingTurns(topicId, memberId));
        return turns.has(turnId);
      };
      const settled = [...candidates.values(), ...pending.values()].filter((item) => item.topicId === topicId && !owed(item));
      for (const item of settled) forget(item.replyId, true, true);
    });
    ctx.on('turn.started', ({ turn }) => { if (turn.messageId) forget(turn.messageId, false); });
    ctx.on('message.deleted', ({ id: replyId }) => forget(replyId, true, true));
    ctx.on('message.appended', ({ message }) => {
      if (!isFloorProgress(message)) return;
      if ([...candidates.values(), ...pending.values()].some((item) => item.topicId === message.topicId)) prune();
    });
    ctx.on('members.changed', ({ id: memberId, removed }) => {
      if (removed || !members.get(memberId)?.enabled) prune();
    });
    const rosters = new Map(topics.all().map((topic) => [topic.id, topic.members]));
    ctx.on('topic.updated', ({ topic }) => {
      const previous = rosters.get(topic.id);
      rosters.set(topic.id, topic.members);
      if (topic.deletedAt !== null || topic.archivedAt !== null || previous !== topic.members) prune();
    });
  }

  const buildFailure = (ref: ReleasedFailure): Failure => {
    const reply = failedReply(ref.replyId);
    let afterSeq = ref.afterSeq;
    if (afterSeq === undefined) {
      const located = history.locate(ref.topicId, ref.replyId);
      if (located.status === 'ok') afterSeq = located.floorSeq;
      else if (reply && typeof reply.seq === 'number') afterSeq = reply.seq;
    }
    const failedAt = ref.failedAt ?? a2a.turns(ref.topicId, { turnId: ref.turnId })[0]?.endedAt ?? Date.now();
    const reason = ref.reason !== undefined ? ref.reason : (reply?.terminal?.reason ?? null);
    return {
      topicId: ref.topicId, memberId: ref.memberId, replyId: ref.replyId, turnId: ref.turnId,
      failedAt, reason,
      ...(typeof afterSeq === 'number' ? { afterSeq } : {}),
    };
  };

  return {
    owns: (replyId) => pending.has(replyId) || (candidates.has(replyId) && !deciding.has(replyId)),
    isOutage: () => outage,
    canProbe: () => endpoints.length > 0,
    enqueueWait(ref, policy) {
      if (stopped || home.checkOnly) return false;
      const item = buildFailure(ref);
      const hadCandidate = candidates.get(item.replyId)?.turnId === item.turnId && candidates.delete(item.replyId);
      if (hadCandidate) deciding.delete(item.replyId);
      if (!endpoints.length || !current(item) || !canWait(item, policy.maxRetries, policy.maxWaitMs)) {
        abandon(item);
        if (hadCandidate) save();
        return false;
      }
      if (pending.get(item.replyId)?.turnId !== item.turnId) outageDismissed = false;
      pending.set(item.replyId, item);
      outage = true;
      if (!poll && !checking) schedule(backoffMs[Math.min(step++, backoffMs.length - 1)]!);
      persistPending();
      hooks.onEnteredOutage?.(item.replyId, item.turnId);
      return true;
    },
    abandonAttempt(ref) {
      if (stopped || home.checkOnly || pending.has(ref.replyId)) return;
      if (candidates.has(ref.replyId) && !deciding.has(ref.replyId)) return;
      const hadCandidate = candidates.get(ref.replyId)?.turnId === ref.turnId && candidates.delete(ref.replyId);
      if (hadCandidate) deciding.delete(ref.replyId);
      abandon({
        topicId: ref.topicId, memberId: '', replyId: ref.replyId, turnId: ref.turnId,
        failedAt: Date.now(), reason: null,
      });
      if (hadCandidate) save();
    },
    reconcilePolicies() {
      return reconcileState(false);
    },
    onTurnCompleted(replyId) {
      if (!stopped) forget(replyId, true);
    },
    onTurnFailed(turn, message, discardedReplyId) {
      if (stopped || !message || message.seq === null || discardedReplyId) return;
      const located = history.locate(turn.topicId, turn.replyId);
      const floorSeq = located.status === 'ok' ? located.floorSeq : message.seq;
      const item: Failure = {
        topicId: turn.topicId, memberId: turn.memberId, replyId: turn.replyId, turnId: turn.id,
        failedAt: turn.endedAt ?? Date.now(), reason: turn.error,
        ...(typeof floorSeq === 'number' ? { afterSeq: floorSeq } : {}),
      };
      if (!current(item)) {
        abandon(item);
        return;
      }
      // When already in confirmed outage, persist in `candidates` (marked `deciding`) without triggering a
      // redundant probe so async policy decisions survive a restart before `enqueueWait` or `abandonAttempt`.
      if (outage) {
        if (needsProbe(item)) {
          candidates.set(item.replyId, item);
          deciding.add(item.replyId);
          save();
        } else {
          abandon(item);
        }
        return;
      }
      if (needsProbe(item)) {
        deciding.delete(item.replyId);
        candidates.set(item.replyId, item);
        save();
        if (!dispatching) background(check());
      } else {
        abandon(item);
      }
    },
    restore() {
      prune();
      if (pending.size && !endpoints.length) {
        const wasOutage = outage;
        const released = [...pending.values()].map((item) => {
          abandon(item);
          return toReleased(item, wasOutage ? true : false);
        });
        pending.clear();
        persistPending();
        notifyReleased(released);
        return;
      }
      if (pending.size) {
        if (outage) schedule(Math.min(1000, backoffMs[0]!));
        if (saved.items.length || saved.candidates?.length || saved.outage) persistPending();
        background(reconcileState(false).then(() => {
          if (stopped) return;
          if (pending.size && !outage) background(retryAll(true));
          else if (!pending.size && hasUnprobedCandidates() && !dispatching) background(check());
        }));
        return;
      }
      const { released } = dropIneligibleCandidates();
      if (hasUnprobedCandidates()) background(check());
      if (saved.items.length || saved.candidates?.length || saved.outage) persistPending();
      notifyReleased(released);
    },
  };
}
