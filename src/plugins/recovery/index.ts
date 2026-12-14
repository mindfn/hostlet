import { setTimeout as wait } from 'node:timers/promises';
import { address, errorText, isReadReceipt, ljoin, log, ltext, OWNER_ID, readJson, writeDocuments } from 'hostlet/sdk';
import type { ExternalPluginContext, Home, Message, NoticeAction, Plugin, TurnFailure } from 'hostlet/sdk';
import { networkReachable, parseEndpoints, type ProbeInput } from './probe.ts';

const id = 'recovery';
const failPrefix = id + '.fail:';
const outageKey = id + '.outage';
const api = '/api/recovery';
const failureKey = (replyId: string) => failPrefix + replyId;
const markdownLabel = (text: string) => text.replace(/[\r\n]+/g, ' ').replace(/[[\]\\]/g, '\\$&');
const time = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
const packs = {
  zh: {
    failure: '回复失败',
    reason: '回复失败：{reason}',
    retry: '重试',
    outage: '网络不可达，{count} 条回复等待恢复。',
    next: '下次检测时间 {time}',
    checking: '正在检测网络',
    probe: '立即检测',
    retryAll: '全部重试',
    cancel: '取消等待',
  },
  en: {
    failure: 'Reply failed',
    reason: 'Reply failed: {reason}',
    retry: 'Retry',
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

interface Cooldown extends Failure {
  retryAt: number;
  failure?: TurnFailure;
}

interface SavedRecovery {
  outage: boolean;
  outageDismissed?: boolean;
  lastProbeAt: number | null;
  items: Failure[];
  candidates?: Failure[];
  cooldowns?: Cooldown[];
  retryCounts: Record<string, number>;
}

interface Options {
  probe?: (input: ProbeInput) => Promise<boolean>;
  backoffMs?: readonly number[];
  staggerMs?: number;
  maxWaitMs?: number;
}

export function recoveryPlugin(home: Home, plugin: ExternalPluginContext, {
  probe = networkReachable, backoffMs = [15_000, 30_000, 60_000, 120_000], staggerMs = 500,
  maxWaitMs: optionsMaxWaitMs,
}: Options = {}): Plugin {
  return {
    name: id,
    title: '异常恢复',
    about: '提醒机主回复失败，网络恢复后在原回复重试。',
    group: '宿主',
    needs: ['a2a', 'entry', 'i18n', 'members', 'messages', 'notices', 'push', 'store', 'topics'],
    start(ctx) {
      ctx.effect(plugin.config.declare([
        {
          key: 'autoRetry', kind: 'boolean',
          label: { default: '网络恢复或限额重置后自动重试',
            translations: { en: 'Retry automatically after network recovery or rate-limit reset' } },
          description: { default: '关闭后可在原回复上手动重试。',
            translations: { en: 'When off, retry manually from the original reply.' } },
          default: true,
        },
        {
          key: 'endpoints', kind: 'list',
          label: { default: '网络探测地址',
            translations: { en: 'Network probe endpoints' } },
          description: { default: '可填 HTTP 或 HTTPS 地址，包括内网地址。清空后停用探测。',
            translations: { en: 'HTTP or HTTPS endpoints, including internal addresses. Clear the list to disable probing.' } },
          default: ['https://www.google.com/generate_204', 'https://api.openai.com', 'https://api.deepseek.com', 'https://1.1.1.1/cdn-cgi/trace'],
        },
        {
          key: 'probeTimeoutSeconds', kind: 'number',
          label: { default: '单个地址的超时时间',
            translations: { en: 'Timeout per endpoint' } },
          description: { default: '每个网络探测地址最多等待多少秒，取值范围为 1 至 60 秒。',
            translations: { en: 'Maximum seconds to wait for each network probe endpoint, from 1 to 60.' } },
          minimum: 1, maximum: 60, default: 5, unit: 'seconds', integer: true, presets: [3, 5, 10, 15, 30],
        },
        {
          key: 'maxAutoRetries', kind: 'number',
          label: { default: '单条回复的自动重试次数',
            translations: { en: 'Automatic retries per reply' } },
          description: { default: '设为 0 时，保留探测和手动重试。',
            translations: { en: 'Set to 0 to keep probing and manual retry only.' } },
          minimum: 0, default: 1, unit: 'count', integer: true, presets: [0, 1, 2, 3, 5],
        },
        {
          key: 'maxWaitMinutes', kind: 'number',
          label: { default: '自动重试最长等待时间',
            translations: { en: 'Maximum wait before auto-retry' } },
          description: { default: '超过该时长（含限额重置冷却与断网等待）后不再自动重试，保留手动重试。设为 0 表示关闭限额冷却等待。',
            translations: { en: 'Stop automatic retries (rate-limit cooldown and network wait) once wait time exceeds this limit. Set to 0 to disable timed waits.' } },
          minimum: 0, default: 360, unit: 'minutes', integer: true, presets: [0, 30, 60, 180, 360, 720],
        },
      ]));
      const a2a = ctx.get('a2a'), members = ctx.get('members'), topics = ctx.get('topics');
      const messages = ctx.get('messages'), history = messages.forMember(OWNER_ID);
      const notices = ctx.get('notices'), entry = ctx.get('entry'), i18n = ctx.get('i18n');
      ctx.effect(i18n.register(id, packs));
      ctx.effect(ctx.get('push').forward('recovery.changed'));

      ctx.on('config.changed', ({ scope }) => { if (scope === 'plugin:recovery') plugin.reload(); });
      const settings = plugin.config.all();
      const endpoints = parseEndpoints(Array.isArray(settings.endpoints) ? settings.endpoints : []);
      const detects = settings.autoRetry === true && endpoints.length > 0;
      const timeoutMs = Math.trunc(1000 * Math.min(60, Math.max(1, Number(settings.probeTimeoutSeconds) || 1)));
      const maxRetries = Math.max(0, Math.floor(Number(settings.maxAutoRetries) || 0));
      const maxWaitMs = optionsMaxWaitMs ?? Math.max(0, Math.floor(Number(settings.maxWaitMinutes) || 0)) * 60_000;
      const file = home.path('plugins', id, 'pending.json');
      const empty: SavedRecovery = { outage: false, lastProbeAt: null, items: [], retryCounts: {} };
      const saved = home.checkOnly ? empty : readJson(file, empty);
      const pending = new Map(saved.items.map((item) => [item.replyId, item]));
      const cooldowns = new Map((saved.cooldowns ?? []).map((item) => [item.replyId, item]));
      const retryCounts = new Map(Object.entries(saved.retryCounts));
      const candidates = new Map((saved.candidates ?? []).map((item) => [item.replyId, item]));
      let { outage, lastProbeAt, outageDismissed = false } = saved;
      let nextProbeAt: number | null = null;
      let step = 0, poll: NodeJS.Timeout | undefined;
      let checking: { control: AbortController; task: Promise<boolean | null> } | undefined;
      let dispatching: { control: AbortController; task: Promise<void> } | undefined;
      let cooldownTimer: NodeJS.Timeout | undefined;
      let flushing: { control: AbortController; task: Promise<void> } | undefined;
      let stopped = false;

      const { db } = ctx.get('store');
      db.exec(`CREATE TABLE IF NOT EXISTS recovery_gave_up (
        turn_id TEXT PRIMARY KEY, reply_id TEXT NOT NULL
      )`);
      const gaveUpQuery = db.prepare('SELECT 1 FROM recovery_gave_up WHERE turn_id = ? AND reply_id = ?');
      const recordGiveUp = db.prepare('INSERT OR IGNORE INTO recovery_gave_up (turn_id, reply_id) VALUES (?, ?)');
      const gaveUp = (replyId: string, turnId: string) => !!gaveUpQuery.get(turnId, replyId);
      ctx.provide('recovery', {
        waiting: (replyId, turnId) => (pending.get(replyId) ?? candidates.get(replyId) ?? cooldowns.get(replyId))?.turnId === turnId,
        gaveUp,
      });
      const save = () => {
        if (home.checkOnly) return;
        writeDocuments(home, [{ path: file, value: {
          outage, ...(outageDismissed ? { outageDismissed: true } : {}), lastProbeAt, items: [...pending.values()],
          ...(candidates.size ? { candidates: [...candidates.values()] } : {}),
          ...(cooldowns.size ? { cooldowns: [...cooldowns.values()] } : {}), retryCounts: Object.fromEntries(retryCounts),
        } satisfies SavedRecovery }]);
        ctx.runtime.emit('recovery.changed', {});
      };
      const status = (viewerId = OWNER_ID) => {
        const visible = messages.forMember(viewerId);
        return {
          outage, lastProbeAt, nextProbeAt,
          items: [...pending.values()].filter((item) => visible.get(item.replyId)),
          cooldowns: [...cooldowns.values()].filter((item) => visible.get(item.replyId)),
        };
      };
      const mayRetry = (replyId: string) => detects && (retryCounts.get(replyId) ?? 0) < maxRetries;
      const mayCooldown = (replyId: string) => settings.autoRetry === true && maxWaitMs > 0 && (retryCounts.get(replyId) ?? 0) < maxRetries;
      const isFloorProgress = (message: Message) => message.from.kind === 'member' && !isReadReceipt(message)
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
      const cooldownExpired = (item: Cooldown, now = Date.now()) => {
        if (maxWaitMs <= 0) return true;
        const grace = Math.min(60_000, Math.floor(maxWaitMs * 0.1));
        return item.retryAt - item.failedAt > maxWaitMs || now - item.failedAt > maxWaitMs + grace;
      };
      const outageExpired = (item: Failure, now = Date.now()) => maxWaitMs > 0 && now - item.failedAt > maxWaitMs;
      const failedReply = (replyId: string) => {
        const reply = history.get(replyId);
        if (reply?.from.kind !== 'member' || reply.terminal?.status !== 'failed') return;
        const topic = topics.get(reply.topicId), member = members.get(reply.from.id);
        if (!topic || topic.archivedAt !== null || topic.deletedAt !== null || !member?.enabled || !a2a.worksIn(topic.id, member.id)) return;
        return reply;
      };
      const hasQueuedRetry = (topicId: string, replyId: string, turnId: string) =>
        a2a.queuedRetries(topicId, OWNER_ID).some((retry) => retry.replyId === replyId && retry.turnId === turnId);
      const abandon = ({ topicId, memberId, replyId, turnId }: Failure) => {
        const retrying = a2a.live(topicId).some((turn) => turn.messageId === replyId && turn.turnId !== turnId);
        if (retrying || hasQueuedRetry(topicId, replyId, turnId) || !recordGiveUp.run(turnId, replyId).changes) return;
        queueMicrotask(() => { if (!stopped) ctx.runtime.emit('recovery.gaveUp', { topicId, memberId, replyId, turnId }); });
      };
      const current = (item: Failure) => failedReply(item.replyId)?.turnId === item.turnId
        && !gaveUp(item.replyId, item.turnId) && a2a.turns(item.topicId, { turnId: item.turnId })[0]?.failure === 'network';
      const currentCooldown = (item: Cooldown) => {
        const reply = failedReply(item.replyId);
        return item.failure === 'account' && reply?.turnId === item.turnId && !gaveUp(item.replyId, item.turnId)
          && !hasQueuedRetry(item.topicId, item.replyId, item.turnId) && !floorAdvanced(reply, item.afterSeq);
      };
      const pairBusy = (item: Cooldown) => a2a.held()
        || a2a.live(item.topicId).some((turn) => turn.memberId === item.memberId)
        || a2a.queuedRetries(item.topicId, OWNER_ID).some((retry) => retry.memberId === item.memberId);
      const action = (key: string, path: string, body?: Record<string, unknown>): NoticeAction => {
        const labelI18n = ltext(id + '.' + key);
        return { label: i18n.render(labelI18n), labelI18n, method: 'POST', path, ...(body ? { body } : {}) };
      };
      const individual = (item: Failure) => {
        const i18nText = item.reason ? ltext(id + '.reason', { reason: item.reason }) : ltext(id + '.failure');
        const path = '/api/topics/' + encodeURIComponent(item.topicId) + '/turns/' + encodeURIComponent(item.replyId) + '/retry';
        notices.add({
          key: failureKey(item.replyId), from: { kind: 'member', id: item.memberId },
          text: i18n.render(i18nText), i18n: i18nText, open: address.message(item.topicId, item.replyId),
          actions: [action('retry', path, { turnId: item.turnId })],
        });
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
        clearTimeout(poll);
        poll = undefined;
        nextProbeAt = null;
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
      const forget = (replyId: string, removeCount: boolean, deleted = false) => {
        const item = pending.get(replyId) ?? candidates.get(replyId) ?? cooldowns.get(replyId);
        const probing = candidates.delete(replyId);
        notices.removeKey(failureKey(replyId));
        const removed = pending.delete(replyId);
        const cooling = cooldowns.delete(replyId);
        const cleared = removeCount && retryCounts.delete(replyId);
        if (deleted && item) abandon(item);
        if (cooling) scheduleCooldown();
        if (removed || cleared) persistPending();
        else if (cooling || probing) save();
      };
      const prune = () => {
        let changed = false;
        let coolingChanged = false;
        let candidatesChanged = false;
        for (const [replyId, item] of candidates) {
          const reply = failedReply(item.replyId);
          if (!current(item) || (reply && floorAdvanced(reply, item.afterSeq))) {
            candidates.delete(replyId);
            abandon(item);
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
        for (const [replyId, item] of cooldowns) {
          if (!currentCooldown(item)) {
            cooldowns.delete(replyId);
            abandon(item);
            coolingChanged = true;
          }
        }
        for (const notice of notices.list()) {
          if (!notice.key?.startsWith(failPrefix)) continue;
          const reply = failedReply(notice.key.slice(failPrefix.length));
          if (!reply?.turnId || reply.turnId !== notice.actions?.[0]?.body?.turnId || hasQueuedRetry(reply.topicId, reply.id, reply.turnId)) {
            notices.removeKey(notice.key);
          }
        }
        if (coolingChanged) scheduleCooldown();
        if (changed) persistPending();
        else if (coolingChanged || candidatesChanged) save();
      };
      const background = (task: Promise<unknown>) => {
        void task.catch((error: unknown) => log(id, errorText(error)));
      };
      const scheduleCooldown = () => {
        clearTimeout(cooldownTimer);
        cooldownTimer = undefined;
        if (stopped || home.checkOnly || !cooldowns.size || flushing) return;
        const now = Date.now();
        const times = [...cooldowns.values()].flatMap((item) => item.retryAt > now || !pairBusy(item) ? [item.retryAt] : []);
        if (!times.length) return;
        const earliest = Math.min(...times);
        const delay = Math.max(0, Math.min(2_147_483_647, earliest - now));
        cooldownTimer = setTimeout(() => {
          cooldownTimer = undefined;
          background(flushCooldowns());
        }, delay).unref();
      };
      const flushCooldowns = (): Promise<void> => {
        if (flushing) return flushing.task;
        const due = [...cooldowns.values()].filter((item) => item.retryAt <= Date.now())
          .sort((a, b) => a.retryAt - b.retryAt || a.failedAt - b.failedAt);
        if (!due.length) {
          scheduleCooldown();
          return Promise.resolve();
        }
        const groups = new Map<string, Cooldown[]>();
        for (const item of due) {
          const pair = item.topicId + ':' + item.memberId;
          const group = groups.get(pair) ?? [];
          group.push(item);
          groups.set(pair, group);
        }
        const control = new AbortController(), { signal } = control;
        const task = Promise.resolve().then(async () => {
          for (const [index, group] of [...groups.values()].entries()) {
            if (index > 0) await wait(staggerMs, undefined, { signal, ref: false });
            if (signal.aborted) return;
            for (const item of group) {
              if (cooldowns.get(item.replyId) !== item) continue;
              if (pairBusy(item)) continue;
              cooldowns.delete(item.replyId);
              const reply = failedReply(item.replyId);
              let handedOff = false;
              if (reply?.turnId === item.turnId && !gaveUp(item.replyId, item.turnId)
                && !hasQueuedRetry(item.topicId, item.replyId, item.turnId) && mayCooldown(item.replyId)) {
                if (floorAdvanced(reply, item.afterSeq)) {
                  log(id, 'skipped cooldown retry because the floor advanced: ' + item.replyId);
                } else if (cooldownExpired(item)) {
                  log(id, 'skipped cooldown retry because the wait expired: ' + item.replyId);
                } else {
                  try {
                    a2a.retry(item.topicId, item.replyId, item.turnId);
                    handedOff = true;
                    retryCounts.set(item.replyId, (retryCounts.get(item.replyId) ?? 0) + 1);
                  } catch (error) {
                    log(id, 'could not retry cooled down reply ' + item.replyId, errorText(error));
                  }
                }
              }
              if (!handedOff) abandon(item);
              save();
            }
          }
        }).catch((error: unknown) => {
          if (!signal.aborted) throw error;
        }).finally(() => {
          if (flushing?.control !== control) return;
          flushing = undefined;
          if (!stopped && cooldowns.size) scheduleCooldown();
        });
        flushing = { control, task };
        return task;
      };
      const schedule = (delay: number) => {
        nextProbeAt = Date.now() + delay;
        poll = setTimeout(() => {
          poll = undefined;
          background(check());
        }, delay).unref();
      };

      const retryAll = (automatic = false): Promise<void> => {
        if (dispatching) return dispatching.task;
        if (!pending.size || stopped || home.checkOnly) return Promise.resolve();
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
          for (const [index, group] of [...groups.values()].entries()) {
            if (index > 0) await wait(staggerMs, undefined, { signal, ref: false });
            if (signal.aborted) return;
            for (const item of group) {
              if (pending.get(item.replyId) !== item) continue;
              const reply = failedReply(item.replyId);
              const advanced = !!reply && floorAdvanced(reply, item.afterSeq);
              const valid = current(item);
              let handedOff = false;
              if (valid && (!automatic || (!advanced && !outageExpired(item)))) {
                try {
                  a2a.retry(item.topicId, item.replyId, item.turnId);
                  handedOff = true;
                  retryCounts.set(item.replyId, (retryCounts.get(item.replyId) ?? 0) + 1);
                } catch (error) {
                  log(id, 'could not retry ' + item.replyId, errorText(error));
                  if (current(item)) individual(item);
                }
              } else if (automatic && valid && !advanced && outageExpired(item)) {
                individual(item);
              }
              pending.delete(item.replyId);
              if (!handedOff) abandon(item);
              save();
            }
          }
        }).catch((error: unknown) => {
          if (!signal.aborted) throw error;
        }).finally(() => {
          if (dispatching?.control !== control) return;
          dispatching = undefined;
          if (!stopped && candidates.size) background(check());
        });
        dispatching = { control, task };
        return task;
      };

      const check = (): Promise<boolean | null> => {
        if (checking) return checking.task;
        if (!endpoints.length || dispatching || stopped || home.checkOnly) return Promise.resolve(null);
        clearPoll();
        const control = new AbortController(), { signal } = control;
        const task = Promise.resolve().then(() => probe({ endpoints, timeoutMs, homeEnv: home.env, signal })).then((reachable) => {
          if (signal.aborted) return null;
          lastProbeAt = Date.now();
          for (const item of candidates.values()) {
            if (!current(item)) {
              abandon(item);
              continue;
            }
            if (pending.get(item.replyId)?.turnId !== item.turnId) outageDismissed = false;
            pending.set(item.replyId, item);
          }
          candidates.clear();
          if (reachable) {
            save();
            if (pending.size) background(retryAll(true));
          } else {
            outage = pending.size > 0;
            if (outage) schedule(backoffMs[Math.min(step++, backoffMs.length - 1)]!);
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
        abortProbe();
        dispatching?.control.abort();
        dispatching = undefined;
        for (const item of candidates.values()) abandon(item);
        candidates.clear();
        leaveOutage();
        for (const item of pending.values()) {
          if (current(item)) individual(item);
          abandon(item);
        }
        pending.clear();
        save();
      };
      const stop = () => {
        if (stopped) return;
        stopped = true;
        clearPoll();
        clearTimeout(cooldownTimer);
        cooldownTimer = undefined;
        abortProbe();
        dispatching?.control.abort();
        flushing?.control.abort();
        if (!home.checkOnly) notices.removeKey(outageKey);
      };
      ctx.on('host.stopping', stop);
      ctx.effect(stop);

      ctx.effect(entry.group(id, '异常失败与网络恢复'));
      ctx.effect(entry.op({
        name: 'recovery.status', about: '查看网络恢复与等待重试的回复。',
        http: ['GET', api], agent: true, run: (_args, caller) => status(caller.member?.id),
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
        name: 'recovery.cancel', about: '停止等待网络恢复，将回复恢复为单条失败提醒。',
        http: ['POST', api + '/cancel'], run: () => { cancel(); return status(); },
      }));

      if (home.checkOnly) return;
      ctx.note('turn.ended', {
        title: '网络失败后探测并原位重试，未分类失败直接推送收件箱提醒',
        when: '回合失败时（网络失败或未分类失败）',
      });
      ctx.on('turn.ended', ({ turn, message, discardedReplyId }) => {
        if (stopped) return;
        if ([...cooldowns.values()].some((item) => item.topicId === turn.topicId && item.memberId === turn.memberId && item.retryAt <= Date.now())) {
          background(flushCooldowns());
        }
        if (turn.status === 'completed') {
          forget(turn.replyId, true);
          return;
        }
        if (turn.status !== 'failed' || !message || message.seq === null || discardedReplyId) return;
        const located = history.locate(turn.topicId, turn.replyId);
        const floorSeq = located.status === 'ok' ? located.floorSeq : message.seq;
        const item: Failure = {
          topicId: turn.topicId, memberId: turn.memberId, replyId: turn.replyId, turnId: turn.id,
          failedAt: turn.endedAt ?? Date.now(), reason: turn.error,
          ...(typeof floorSeq === 'number' ? { afterSeq: floorSeq } : {}),
        };
        if (turn.failure === 'account' && turn.retryAt !== undefined) {
          if (mayCooldown(item.replyId) && failedReply(item.replyId)?.turnId === item.turnId
            && !hasQueuedRetry(item.topicId, item.replyId, item.turnId)
            && turn.retryAt > item.failedAt && turn.retryAt - item.failedAt <= maxWaitMs) {
            notices.removeKey(failureKey(item.replyId));
            cooldowns.set(item.replyId, { ...item, retryAt: turn.retryAt, ...(turn.failure ? { failure: turn.failure } : {}) });
            save();
            scheduleCooldown();
            return;
          }
        }
        if (turn.failure === undefined && failedReply(item.replyId)?.turnId === item.turnId) individual(item);
        if (turn.failure !== 'network' || !current(item)) {
          abandon(item);
          return;
        }
        const eligible = mayRetry(item.replyId);
        if (outage && eligible) {
          if (pending.get(item.replyId)?.turnId !== item.turnId) outageDismissed = false;
          pending.set(item.replyId, item);
          persistPending();
          return;
        }
        if (eligible) {
          candidates.set(item.replyId, item);
          save();
        } else {
          abandon(item);
        }
        if (detects && (eligible || maxRetries === 0) && !dispatching) background(check());
      });
      ctx.note('notice.dismissed', { title: '机主删除或清空断网汇总卡时持久化忽略状态，不再随轮询、重载或重启复活', when: '通知是断网汇总卡时' });
      ctx.on('notice.dismissed', ({ notices: dismissed }) => {
        if (dismissed.some((notice) => notice.key === outageKey) && !outageDismissed) {
          outageDismissed = true;
          save();
        }
      });
      ctx.on('a2a.holdChanged', ({ held }) => { if (!held) background(flushCooldowns()); });
      ctx.on('turn.retryQueued', ({ replyId }) => forget(replyId, false));
      ctx.on('turn.started', ({ turn }) => forget(turn.messageId, false));
      ctx.on('message.deleted', ({ id: replyId }) => forget(replyId, true, true));
      ctx.on('message.appended', ({ message }) => {
        if (!isFloorProgress(message)) return;
        if ([...candidates.values(), ...pending.values(), ...cooldowns.values()].some((item) => item.topicId === message.topicId)) prune();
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

      const restore = () => {
        prune();
        for (const [replyId, item] of candidates) {
          if (mayRetry(replyId) && !outageExpired(item)) continue;
          candidates.delete(replyId);
          abandon(item);
        }
        for (const [replyId, item] of cooldowns) {
          if (mayCooldown(replyId) && !cooldownExpired(item)) continue;
          cooldowns.delete(replyId);
          abandon(item);
        }
        for (const [replyId, item] of pending) {
          if (mayRetry(replyId) && !outageExpired(item)) continue;
          individual(item);
          pending.delete(replyId);
          abandon(item);
        }
        if (pending.size) {
          if (outage) schedule(Math.min(1000, backoffMs[0]!));
          else background(retryAll(true));
        } else if (candidates.size) background(check());
        scheduleCooldown();
        if (saved.items.length || saved.candidates?.length || saved.outage || saved.cooldowns?.length || cooldowns.size) persistPending();
      };
      if (ctx.runtime.ready) restore();
      else ctx.hook('host.ready', restore);
    },
  };
}

export default recoveryPlugin;
