import { setTimeout as wait } from 'node:timers/promises';
import { address, errorText, ljoin, log, ltext, OWNER_ID, readJson, writeDocuments } from 'hostlet/sdk';
import type { ExternalPluginContext, Home, NoticeAction, Plugin } from 'hostlet/sdk';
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
}

interface SavedRecovery {
  outage: boolean;
  outageDismissed?: boolean;
  lastProbeAt: number | null;
  items: Failure[];
  retryCounts: Record<string, number>;
}

interface Options {
  probe?: (input: ProbeInput) => Promise<boolean>;
  backoffMs?: readonly number[];
  staggerMs?: number;
}

export function recoveryPlugin(home: Home, plugin: ExternalPluginContext, {
  probe = networkReachable, backoffMs = [15_000, 30_000, 60_000, 120_000], staggerMs = 500,
}: Options = {}): Plugin {
  return {
    name: id,
    title: '异常恢复',
    about: '提醒机主回复失败，网络恢复后在原回复重试。',
    group: '宿主',
    needs: ['a2a', 'entry', 'i18n', 'members', 'messages', 'notices', 'push', 'topics'],
    start(ctx) {
      ctx.effect(plugin.config.declare([
        {
          key: 'autoRetry', kind: 'boolean',
          label: { default: '网络恢复后自动重试',
            translations: { en: 'Retry automatically when network returns' } },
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
      const file = home.path('plugins', id, 'pending.json');
      const empty: SavedRecovery = { outage: false, lastProbeAt: null, items: [], retryCounts: {} };
      const saved = home.checkOnly ? empty : readJson(file, empty);
      const pending = new Map(saved.items.map((item) => [item.replyId, item]));
      const retryCounts = new Map(Object.entries(saved.retryCounts));
      const candidates = new Map<string, Failure>();
      let { outage, lastProbeAt, outageDismissed = false } = saved;
      let nextProbeAt: number | null = null;
      let step = 0, poll: NodeJS.Timeout | undefined;
      let checking: { control: AbortController; task: Promise<boolean | null> } | undefined;
      let dispatching: { control: AbortController; task: Promise<void> } | undefined;
      let stopped = false;

      ctx.provide('recovery', {
        waiting: (replyId, turnId) => (pending.get(replyId) ?? candidates.get(replyId))?.turnId === turnId,
      });
      const save = () => {
        if (home.checkOnly) return;
        writeDocuments(home, [{ path: file, value: {
          outage, ...(outageDismissed ? { outageDismissed: true } : {}), lastProbeAt, items: [...pending.values()], retryCounts: Object.fromEntries(retryCounts),
        } satisfies SavedRecovery }]);
        ctx.runtime.emit('recovery.changed', {});
      };
      const status = (viewerId = OWNER_ID) => {
        const visible = messages.forMember(viewerId);
        return { outage, lastProbeAt, nextProbeAt, items: [...pending.values()].filter((item) => visible.get(item.replyId)) };
      };
      const mayRetry = (replyId: string) => detects && (retryCounts.get(replyId) ?? 0) < maxRetries;
      const failedReply = (replyId: string) => {
        const reply = history.get(replyId);
        if (reply?.from.kind !== 'member' || reply.terminal?.status !== 'failed') return;
        const topic = topics.get(reply.topicId), member = members.get(reply.from.id);
        if (!topic || topic.archivedAt !== null || topic.deletedAt !== null || !member?.enabled || !a2a.worksIn(topic.id, member.id)) return;
        return reply;
      };
      const hasQueuedRetry = (topicId: string, replyId: string, turnId: string) =>
        a2a.queuedRetries(topicId, OWNER_ID).some((retry) => retry.replyId === replyId && retry.turnId === turnId);
      const current = (item: Failure) => failedReply(item.replyId)?.turnId === item.turnId
        && a2a.turns(item.topicId, { turnId: item.turnId })[0]?.failure === 'network';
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
      const forget = (replyId: string, removeCount: boolean) => {
        const probing = candidates.delete(replyId);
        notices.removeKey(failureKey(replyId));
        const removed = pending.delete(replyId);
        const cleared = removeCount && retryCounts.delete(replyId);
        if (removed || cleared) persistPending();
        else if (probing) ctx.runtime.emit('recovery.changed', {});
      };
      const prune = () => {
        let changed = false;
        for (const [replyId, item] of candidates) if (!current(item)) candidates.delete(replyId);
        for (const [replyId, item] of pending) {
          if (!current(item)) {
            pending.delete(replyId);
            changed = true;
          }
        }
        for (const notice of notices.list()) {
          if (!notice.key?.startsWith(failPrefix)) continue;
          const reply = failedReply(notice.key.slice(failPrefix.length));
          if (!reply?.turnId || reply.turnId !== notice.actions?.[0]?.body?.turnId || hasQueuedRetry(reply.topicId, reply.id, reply.turnId)) {
            notices.removeKey(notice.key);
          }
        }
        if (changed) persistPending();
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
      };

      const retryAll = (): Promise<void> => {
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
              if (current(item)) {
                try {
                  a2a.retry(item.topicId, item.replyId, item.turnId);
                  retryCounts.set(item.replyId, (retryCounts.get(item.replyId) ?? 0) + 1);
                } catch (error) {
                  log(id, 'could not retry ' + item.replyId, errorText(error));
                  if (current(item)) individual(item);
                }
              }
              pending.delete(item.replyId);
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
            if (!current(item)) continue;
            if (pending.get(item.replyId)?.turnId !== item.turnId) outageDismissed = false;
            pending.set(item.replyId, item);
          }
          candidates.clear();
          if (reachable) {
            if (pending.size) background(retryAll());
            else save();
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
        candidates.clear();
        leaveOutage();
        for (const item of pending.values()) if (current(item)) individual(item);
        pending.clear();
        save();
      };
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
        if (turn.status === 'completed') {
          forget(turn.replyId, true);
          return;
        }
        if (turn.status !== 'failed' || !message || message.seq === null || discardedReplyId) return;
        const item: Failure = {
          topicId: turn.topicId, memberId: turn.memberId, replyId: turn.replyId, turnId: turn.id,
          failedAt: turn.endedAt ?? Date.now(), reason: turn.error,
        };
        if (turn.failure === undefined) {
          if (failedReply(item.replyId)?.turnId !== item.turnId) return;
          individual(item);
          return;
        }
        if (turn.failure !== 'network' || !current(item)) return;
        const eligible = mayRetry(item.replyId);
        if (outage && eligible) {
          if (pending.get(item.replyId)?.turnId !== item.turnId) outageDismissed = false;
          pending.set(item.replyId, item);
          persistPending();
          return;
        }
        if (eligible) {
          candidates.set(item.replyId, item);
          ctx.runtime.emit('recovery.changed', {});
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
      ctx.on('turn.retryQueued', ({ replyId }) => forget(replyId, false));
      ctx.on('turn.started', ({ turn }) => forget(turn.messageId, false));
      ctx.on('message.deleted', ({ id: replyId }) => forget(replyId, true));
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
        for (const [replyId, item] of pending) {
          if (mayRetry(replyId)) continue;
          individual(item);
          pending.delete(replyId);
        }
        if (pending.size) {
          if (outage) schedule(Math.min(1000, backoffMs[0]!));
          else background(retryAll());
        }
        if (saved.items.length || saved.outage) persistPending();
      };
      if (ctx.runtime.ready) restore();
      else ctx.hook('host.ready', restore);
    },
  };
}

export default recoveryPlugin;
