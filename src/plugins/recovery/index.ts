import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { errorText, HttpError, log, OWNER_ID, Phase, readJson, writeJson } from 'hostlet/sdk';
import type { ExternalPluginContext, Home, Plugin } from 'hostlet/sdk';
import { handoffMessageId, startFailures } from './failures.ts';
import { startOutage, type OutageOptions, type ReleasedFailure } from './outage.ts';
import { startRelay, type RecoveringItem, type RelayController } from './relay.ts';

const id = 'recovery';
const fallbackMessageId = (replyId: string, turnId: string) =>
  'msg_recfb_' + createHash('sha256').update(`${replyId}:${turnId}`).digest('hex').slice(0, 16);

export function recoveryPlugin(home: Home, plugin: ExternalPluginContext, options: OutageOptions = {}): Plugin {
  return {
    name: id,
    title: '异常恢复',
    about: '成员回合失败通知与处置、断网探测自动恢复，以及机主批准后的自动续借策略与凭证授权。',
    group: '宿主',
    start(ctx) {
      const entry = ctx.get('entry');
      const a2a = ctx.get('a2a');
      const members = ctx.get('members');
      const messages = ctx.get('messages');
      const topics = ctx.get('topics');
      ctx.effect(entry.group(id, '异常恢复：断网恢复、续借策略、换凭证与转交'));
      const skillsDir = join(plugin?.dir ?? import.meta.dirname, 'skills');
      ctx.when('skills', (skills) => skills.registerDir(skillsDir));

      const recoveringFile = home.path('data', id, 'recovering.json');
      const recovering = new Map<string, RecoveringItem>(
        home.checkOnly ? [] : readJson<RecoveringItem[]>(recoveringFile, []).map((item) => [item.replyId, item]),
      );
      const saveRecovering = () => {
        if (!home.checkOnly) writeJson(recoveringFile, [...recovering.values()]);
      };
      const inFlight = new Set<string>();
      let fallbackTimer: ReturnType<typeof setTimeout> | undefined;
      let stopped = false;
      let shuttingDown = false;
      let relay!: RelayController;

      const scheduleFallbackRetry = () => {
        if (stopped || fallbackTimer) return;
        fallbackTimer = setTimeout(() => {
          fallbackTimer = undefined;
          if (stopped) return;
          for (const item of [...recovering.values()]) {
            if (item.phase === 'fallback') giveUp(item, { detail: item.fallbackDetail });
          }
        }, 3_000);
        fallbackTimer.unref?.();
      };

      const replyStillFailed = (item: Pick<RecoveringItem, 'replyId' | 'turnId'>) => {
        const reply = messages.stored(item.replyId);
        return reply?.turnId === item.turnId && reply.terminal?.status === 'failed' ? reply : undefined;
      };

      const hasCommittedFallback = (item: Pick<RecoveringItem, 'replyId' | 'turnId'>) =>
        !!messages.stored(fallbackMessageId(item.replyId, item.turnId), { includeDeleted: true });

      const hasCommittedHandoff = (item: Pick<RecoveringItem, 'replyId' | 'turnId'>) =>
        !!messages.stored(handoffMessageId(item.replyId, item.turnId), { includeDeleted: true });

      const isQueuedInCore = (item: Pick<RecoveringItem, 'topicId' | 'replyId' | 'turnId'>) =>
        a2a.queuedRetries(item.topicId, OWNER_ID)
          .some((r) => r.replyId === item.replyId && r.turnId === item.turnId);

      const hasLiveReplacement = (item: Pick<RecoveringItem, 'topicId' | 'replyId' | 'turnId'>) =>
        a2a.live(item.topicId)
          .some((t) => t.messageId === item.replyId && t.turnId !== item.turnId);

      const dropRecovering = (replyId: string, topicId: string) => {
        if (!recovering.delete(replyId)) return;
        saveRecovering();
        a2a.notifyTurnContinuation(topicId);
      };

      /**
       * Reconcile a journal item against authoritative core state (`messages`, `a2a_turns`, `a2a_retries`)
       * before acting on it, covering crash windows between a core commit and the plugin's journal write.
       */
      const reconcileWithCore = (item: RecoveringItem): 'done' | 'queued' | 'active' => {
        const reply = replyStillFailed(item);
        if (!reply || hasLiveReplacement(item)) {
          dropRecovering(item.replyId, item.topicId);
          return 'done';
        }
        if (hasCommittedFallback(item)) {
          const turn = a2a.turns(item.topicId, { turnId: item.turnId })[0];
          if (turn) failures.onTurnFailed(turn, reply);
          dropRecovering(item.replyId, item.topicId);
          return 'done';
        }
        const committedHandoff = failures.reconcileCommittedHandoff(item);
        if (committedHandoff) {
          if (committedHandoff.remainingSources.length) {
            const remainingCallers = callersOfSources(committedHandoff.remainingSources, item);
            giveUp(item, { detail: '仅部分交办已转交', recipients: remainingCallers, recordFailure: true });
          } else {
            dropRecovering(item.replyId, item.topicId);
          }
          return 'done';
        }
        if (isQueuedInCore(item)) {
          if (item.phase !== 'queued') {
            item.phase = 'queued';
            saveRecovering();
            a2a.notifyTurnContinuation(item.topicId);
          }
          return 'queued';
        }
        return 'active';
      };

      /**
       * Exit recovery and deliver fallback cleanly:
       * 1) Send fallback message (with deterministic ID for restart deduplication) BEFORE deleting from recovering.json;
       *    if a retryable write error prevents commit, keep `phase: 'fallback'` durably in recovering.json and retry later;
       * 2) Record the failure in failures.ts so the owner inbox notice appears;
       * 3) Notify a2a-waits so open gathers settle immediately (never blocked on fallback persistence).
       */
      const giveUp = (
        item: RecoveringItem,
        opts: { detail?: string; recipients?: readonly string[]; recordFailure?: boolean } = {},
      ) => {
        const current = recovering.get(item.replyId);
        if (!current || current.turnId !== item.turnId) return;
        const reply = replyStillFailed(item);
        if (!reply) {
          dropRecovering(item.replyId, item.topicId);
          return;
        }
        const topic = topics.get(item.topicId);
        const candidates = opts.recipients ?? item.defaultRecipients;
        const targets = [...new Set(candidates)].filter((memberId) =>
          memberId !== item.memberId
          && members.get(memberId)?.kind !== 'person'
          && members.canReceive(memberId)
          && a2a.worksIn(item.topicId, memberId),
        );
        const fallbackId = fallbackMessageId(item.replyId, item.turnId);
        let delivered = !targets.length || !topic || topic.deletedAt !== null || topic.archivedAt !== null || hasCommittedFallback(item);
        if (!delivered) {
          const memberName = members.get(item.memberId)?.name ?? item.memberId;
          const parts = [
            `${memberName} 处理失败${item.reason ? `（${item.reason}）` : ''}`,
            opts.detail ? `自动恢复未完成：${opts.detail}` : '自动恢复未完成',
            '请接手或重试。',
          ];
          try {
            a2a.send({
              id: fallbackId,
              topicId: item.topicId,
              from: { kind: 'system', id },
              replyTo: item.replyId,
              targets,
              requireRecipient: true,
              ...(item.visibility !== undefined ? { visibility: item.visibility } : {}),
              content: parts.join('；'),
            });
            delivered = true;
          } catch (error) {
            if (error instanceof HttpError && error.status >= 400 && error.status < 500) {
              // Confirmed no eligible/visible recipient or archived/invalid floor: permanent, safe to clear.
              log(id, `fallback send skipped for ${item.replyId}`, errorText(error));
              delivered = true;
            } else {
              log(id, `fallback send failed for ${item.replyId}, retaining recovering journal`, errorText(error));
            }
          }
        }
        if (opts.recordFailure !== false) {
          const turn = a2a.turns(item.topicId, { turnId: item.turnId })[0];
          if (turn) failures.onTurnFailed(turn, reply);
        }
        if (delivered) {
          dropRecovering(item.replyId, item.topicId);
        } else {
          current.phase = 'fallback';
          current.defaultRecipients = targets;
          if (opts.detail) current.fallbackDetail = opts.detail;
          saveRecovering();
          a2a.notifyTurnContinuation(item.topicId);
          scheduleFallbackRetry();
        }
      };

      const callersOfSources = (sourceIds: readonly string[], item: RecoveringItem): string[] => {
        const allowed = new Set(item.defaultRecipients);
        const out = new Set<string>();
        for (const sourceId of sourceIds) {
          const m = messages.stored(sourceId);
          if (!m || m.status === 'failed') continue;
          const answerTo = m.parts.map((part) => 'answerTo' in part ? part.answerTo : undefined).find((v): v is string => typeof v === 'string');
          const callerId = answerTo ?? (m.from.kind === 'member' ? m.from.id : undefined);
          if (callerId && allowed.has(callerId)) out.add(callerId);
        }
        return [...out];
      };

      const runRecovering = (item: RecoveringItem, networkUnreachable: boolean | null = null) => {
        const k = `${item.replyId}:${item.turnId}`;
        if (stopped || inFlight.has(k)) return;
        if (recovering.get(item.replyId)?.turnId !== item.turnId || item.phase !== 'recovering') return;
        if (reconcileWithCore(item) !== 'active') return;
        inFlight.add(k);
        const isStillActive = () => {
          if (stopped) return false;
          const cur = recovering.get(item.replyId);
          return !!cur && cur.turnId === item.turnId && cur.phase === 'recovering' && !!replyStillFailed(cur);
        };
        void relay.recoverItem(item, isStillActive, networkUnreachable).then((outcome) => {
          if (stopped) return;
          const cur = recovering.get(item.replyId);
          if (!cur || cur.turnId !== item.turnId || cur.phase !== 'recovering') return;
          if (outcome.kind === 'yielded') return;
          if (outcome.kind === 'retried') {
            dropRecovering(item.replyId, item.topicId);
            return;
          }
          if (outcome.kind === 'stale') {
            if (!replyStillFailed(cur)) dropRecovering(item.replyId, item.topicId);
            else giveUp(cur);
            return;
          }
          if (outcome.kind === 'queued') {
            cur.phase = 'queued';
            saveRecovering();
            a2a.notifyTurnContinuation(item.topicId);
            return;
          }
          if (outcome.kind === 'handed') {
            if (outcome.remainingSources.length) {
              const remainingCallers = callersOfSources(outcome.remainingSources, cur);
              giveUp(cur, { detail: '仅部分交办已转交', recipients: remainingCallers, recordFailure: true });
            } else {
              dropRecovering(item.replyId, item.topicId);
            }
            return;
          }
          giveUp(cur, { detail: outcome.detail });
        }, (error) => {
          log(id, `recovery pipeline error for ${item.replyId}`, errorText(error));
          if (!stopped) {
            const cur = recovering.get(item.replyId);
            if (cur?.turnId === item.turnId && cur.phase === 'recovering') giveUp(cur);
          }
        }).finally(() => {
          inFlight.delete(k);
        });
      };

      const checkQueuedEvictions = (topicFilter?: string) => {
        if (stopped) return;
        for (const item of [...recovering.values()]) {
          if (topicFilter && item.topicId !== topicFilter) continue;
          const state = reconcileWithCore(item);
          if (state !== 'active') continue;
          if (item.phase === 'fallback') continue;
          if (item.phase === 'queued') {
            giveUp(item, { detail: '排队中的自动重试已取消' });
            continue;
          }
          // If member was disabled/removed or topic archived while recovering, stop holding and deliver fallback.
          const topic = topics.get(item.topicId);
          const member = members.get(item.memberId);
          if (!topic || topic.deletedAt !== null || topic.archivedAt !== null || !member?.enabled || !a2a.worksIn(item.topicId, item.memberId)) {
            giveUp(item, { detail: '成员或主题状态已变化' });
          }
        }
      };

      const failures = startFailures(home, ctx);
      const outage = startOutage(home, plugin, ctx, options, {
        onReleased(released: readonly ReleasedFailure[]) {
          for (const ref of released) {
            const cur = recovering.get(ref.replyId);
            if (cur && cur.turnId === ref.turnId && cur.phase === 'recovering') {
              if (ref.afterSeq !== undefined) cur.afterSeq = ref.afterSeq;
              runRecovering(cur, ref.networkUnreachable !== undefined ? ref.networkUnreachable : (cur.networkUnreachable ?? null));
            } else if (!cur) {
              const task = relay.handlePassiveFailure(ref);
              if (task) void task.catch((error) => log(id, errorText(error)));
            }
          }
        },
        onEnteredOutage(replyId, turnId) {
          const cur = recovering.get(replyId);
          if (cur && cur.turnId === turnId && cur.phase === 'recovering') {
            giveUp(cur, { detail: '网络不可达，已转入断网退避等待' });
          }
        },
        onRetried(ref, policyId) {
          relay.recordOutageRetry(ref, policyId);
        },
        hasNetworkPolicy: () => relay.hasNetworkPolicy(),
        needsNetworkProbe: (item, canWait) => relay.needsNetworkProbe(item, canWait),
        decideWait: (item, networkUnreachable) => relay.decideWait(item, networkUnreachable),
      });
      relay = startRelay(home, plugin, ctx, failures, outage, () => outage.reconcilePolicies());

      if (home.checkOnly) return;

      // Register TurnContinuation BEFORE host.started so a2a-waits sees persisted recovering items on startup.
      ctx.effect(a2a.registerTurnContinuation({
        takeOverFailure(info) {
          const knownNetwork: boolean | null | undefined = outage.isOutage() ? true : (outage.canProbe() ? undefined : null);
          if (stopped || !relay.canTakeOverFailure(info, knownNetwork)) return false;
          const prev = recovering.get(info.replyId);
          const item: RecoveringItem = {
            topicId: info.topicId,
            memberId: info.memberId,
            replyId: info.replyId,
            turnId: info.turnId,
            ...(info.visibility !== undefined ? { visibility: info.visibility } : {}),
            defaultRecipients: [...info.defaultRecipients],
            keyAtFailure: members.get(info.memberId)?.key ?? null,
            failedAt: Date.now(),
            reason: info.error,
            ...(knownNetwork !== undefined ? { networkUnreachable: knownNetwork } : {}),
            phase: 'recovering',
          };
          recovering.set(item.replyId, item);
          try {
            saveRecovering();
          } catch (error) {
            if (prev) recovering.set(item.replyId, prev);
            else recovering.delete(item.replyId);
            throw error;
          }
          return true;
        },
        isContinuing(turn) {
          if (!turn.replyId) return false;
          const item = recovering.get(turn.replyId);
          return !!item
            && item.turnId === turn.id
            && item.phase === 'recovering'
            && !!replyStillFailed(item)
            && !hasCommittedFallback(item)
            && !hasCommittedHandoff(item);
        },
      }));

      ctx.use({
        phase: Phase.TURN_ENDED,
        handle({ turn, message, discardedReplyId }) {
          if (!turn.replyId) return;
          if (turn.status === 'completed') {
            outage.onTurnCompleted(turn.replyId);
            failures.onTurnCompleted(turn);
            if (recovering.has(turn.replyId)) dropRecovering(turn.replyId, turn.topicId);
            return;
          }
          if (turn.status !== 'failed' || !message) return;
          const located = messages.forMember(OWNER_ID).locate(turn.topicId, turn.replyId);
          const floorSeq = located.status === 'ok' ? located.floorSeq : (typeof message.seq === 'number' ? message.seq : undefined);
          const item = recovering.get(turn.replyId);
          if (item && item.turnId === turn.id) {
            if (discardedReplyId) {
              dropRecovering(item.replyId, item.topicId);
              return;
            }
            item.failedAt = turn.endedAt ?? item.failedAt;
            item.reason = turn.error;
            if (typeof floorSeq === 'number') item.afterSeq = floorSeq;
            saveRecovering();
            outage.onTurnFailed(turn, message, discardedReplyId);
            if (recovering.get(item.replyId)?.turnId !== item.turnId) return;
            if (!outage.owns(item.replyId)) runRecovering(item, item.networkUnreachable !== undefined ? item.networkUnreachable : (outage.isOutage() ? true : null));
            return;
          }
          outage.onTurnFailed(turn, message, discardedReplyId);
          failures.onTurnFailed(turn, message);
          if (!outage.owns(turn.replyId)) {
            const task = relay.handlePassiveFailure({
              topicId: turn.topicId, memberId: turn.memberId, replyId: turn.replyId, turnId: turn.id,
              failedAt: turn.endedAt ?? Date.now(), reason: turn.error,
              ...(typeof floorSeq === 'number' ? { afterSeq: floorSeq } : {}),
              networkUnreachable: outage.isOutage() ? true : null,
            });
            if (task) void task.catch((error) => log(id, errorText(error)));
          }
        },
        get: () => ({
          title: '回合失败时按策略路由自动恢复、登记通知与断网探测',
          when: '成员回合结束时',
        }),
      });

      ctx.on('turn.started', ({ turn }) => {
        if (!turn.messageId) return;
        const cur = recovering.get(turn.messageId);
        if (cur && cur.turnId !== turn.turnId) dropRecovering(cur.replyId, cur.topicId);
      });
      ctx.on('turn.retryQueued', ({ replyId, turnId }) => {
        const cur = recovering.get(replyId);
        if (cur && cur.turnId === turnId && cur.phase === 'recovering') {
          cur.phase = 'queued';
          saveRecovering();
          a2a.notifyTurnContinuation(cur.topicId);
        }
      });
      ctx.on('message.deleted', ({ topicId, id: replyId }) => {
        if (recovering.has(replyId)) dropRecovering(replyId, topicId);
      });
      ctx.on('members.changed', () => checkQueuedEvictions());
      ctx.on('topic.updated', ({ topic }) => checkQueuedEvictions(topic.id));
      ctx.on('channel.updated', ({ topicId }) => checkQueuedEvictions(topicId));

      let resumed = false;
      const resumeRecovering = () => {
        if (stopped || resumed) return;
        resumed = true;
        for (const item of [...recovering.values()]) {
          const state = reconcileWithCore(item);
          if (state !== 'active') continue;
          if (item.phase === 'queued') {
            giveUp(item, { detail: '排队中的自动重试已取消' });
            continue;
          }
          if (item.phase === 'fallback') {
            giveUp(item, { detail: item.fallbackDetail });
            continue;
          }
          const topic = topics.get(item.topicId);
          const member = members.get(item.memberId);
          if (!topic || topic.deletedAt !== null || topic.archivedAt !== null || !member?.enabled || !a2a.worksIn(item.topicId, item.memberId)) {
            giveUp(item, { detail: '成员或主题状态已变化' });
            continue;
          }
          if (outage.owns(item.replyId)) {
            if (outage.isOutage()) giveUp(item, { detail: '网络不可达，已转入断网退避等待' });
            continue;
          }
          runRecovering(item, item.networkUnreachable !== undefined ? item.networkUnreachable : (outage.isOutage() ? true : null));
        }
      };

      ctx.onReady(() => {
        failures.refresh();
        outage.restore();
        if (ctx.runtime.ready) resumeRecovering();
      });
      ctx.on('host.started', resumeRecovering);

      ctx.on('host.stopping', () => { shuttingDown = true; });
      // Registered LAST so LIFO teardown drains in-flight recovering items on plugin disable/reload
      // BEFORE failures & TurnContinuation unregister (while host shutdown preserves recovering.json for restart).
      ctx.effect(() => {
        stopped = true;
        if (fallbackTimer) {
          clearTimeout(fallbackTimer);
          fallbackTimer = undefined;
        }
        if (shuttingDown) return;
        for (const item of [...recovering.values()]) {
          const state = reconcileWithCore(item);
          if (state !== 'active') continue;
          if (item.phase === 'queued') {
            giveUp(item, { detail: '排队中的自动重试已取消' });
            continue;
          }
          giveUp(item, { detail: item.phase === 'fallback' ? item.fallbackDetail : '异常恢复插件已停用或重载' });
        }
      });
    },
  };
}

export default recoveryPlugin;
