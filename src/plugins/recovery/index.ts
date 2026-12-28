import { join } from 'node:path';
import { Phase, readJson, writeJson } from 'hostlet/sdk';
import type { ExternalPluginContext, Home, Plugin, TurnFailureClaim } from 'hostlet/sdk';
import { startFailures } from './failures.ts';
import { startOutage, type OutageOptions } from './outage.ts';
import { startRelay, type RelayController } from './relay.ts';

const id = 'recovery';
const DEFAULT_SHORT_CLAIM_MS = 15_000;
const MAX_ENDED_CLAIMS = 500;

export interface RecoveryOptions extends OutageOptions {
  claimTimeoutMs?: number;
}

export interface FailureClaims {
  register(memberId: string, replyId: string, turnId: string, claim: TurnFailureClaim, timeoutMs: number): void;
  isActive(replyId: string, turnId: string): boolean;
  wasClaimed(replyId: string, turnId: string): boolean;
  isEnded(replyId: string, turnId: string): boolean;
  release(replyId: string, turnId?: string): void;
  releaseMember(memberId: string, keep?: (replyId: string) => boolean): void;
  releaseAll(): void;
}

function createFailureClaims(home: Home, onVisibleFallback: (memberId: string) => void): FailureClaims {
  type Tracked = {
    memberId: string;
    replyId: string;
    turnId: string;
    claim: TurnFailureClaim;
    timer: NodeJS.Timeout;
  };
  const claimsFile = home.path('data', 'recovery', 'claims.json');
  const active = new Map<string, Tracked>();
  // Persisted across plugin reloads, restarts, and crashes: any (replyId, turnId) in `known` that is no
  // longer actively held in `active` has already reached an automatic terminal state (released, expired, or
  // unloaded), so a reloaded recovery instance will never auto-retry an attempt already flushed to callers.
  const persisted = home.checkOnly ? [] : readJson<string[]>(claimsFile, []);
  const known = new Set<string>(Array.isArray(persisted) ? persisted.slice(-MAX_ENDED_CLAIMS) : []);
  const saveKnown = () => {
    if (!home.checkOnly) writeJson(claimsFile, [...known]);
  };
  const attemptKey = (replyId: string, turnId: string) => `${replyId}\0${turnId}`;
  const remember = (replyId: string, turnId: string) => {
    const key = attemptKey(replyId, turnId);
    const had = known.has(key);
    if (had) known.delete(key);
    known.add(key);
    while (known.size > MAX_ENDED_CLAIMS) {
      const oldest = known.values().next().value;
      if (oldest === undefined) break;
      known.delete(oldest);
    }
    if (!had) saveKnown();
  };
  const finish = (entry: Tracked, notifyOnInactive: boolean) => {
    clearTimeout(entry.timer);
    if (active.get(entry.replyId) === entry) active.delete(entry.replyId);
    remember(entry.replyId, entry.turnId);
    const stillActive = entry.claim.active;
    if (stillActive) entry.claim.release();
    if (stillActive || notifyOnInactive) onVisibleFallback(entry.memberId);
  };
  return {
    register(memberId, replyId, turnId, claim, timeoutMs) {
      const previous = active.get(replyId);
      if (previous) {
        clearTimeout(previous.timer);
        active.delete(replyId);
        remember(previous.replyId, previous.turnId);
      }
      const entry: Tracked = {
        memberId,
        replyId,
        turnId,
        claim,
        timer: setTimeout(() => {
          if (active.get(replyId) !== entry) return;
          if (!entry.claim.active) finish(entry, true);
        }, Math.max(1, timeoutMs) + 25),
      };
      entry.timer.unref?.();
      active.set(replyId, entry);
      remember(replyId, turnId);
    },
    isActive(replyId, turnId) {
      const entry = active.get(replyId);
      if (!entry || entry.turnId !== turnId) return false;
      if (!entry.claim.active) {
        clearTimeout(entry.timer);
        active.delete(replyId);
        remember(entry.replyId, entry.turnId);
        return false;
      }
      return true;
    },
    wasClaimed(replyId, turnId) {
      const entry = active.get(replyId);
      return (entry?.turnId === turnId) || known.has(attemptKey(replyId, turnId));
    },
    isEnded(replyId, turnId) {
      const entry = active.get(replyId);
      if (entry?.turnId === turnId) {
        if (entry.claim.active) return false;
        clearTimeout(entry.timer);
        active.delete(replyId);
        remember(entry.replyId, entry.turnId);
      }
      return known.has(attemptKey(replyId, turnId));
    },
    release(replyId, turnId) {
      const entry = active.get(replyId);
      if (!entry || (turnId !== undefined && entry.turnId !== turnId)) return;
      finish(entry, false);
    },
    releaseMember(memberId, keep) {
      for (const entry of [...active.values()]) {
        if (entry.memberId !== memberId) continue;
        if (keep?.(entry.replyId)) continue;
        finish(entry, false);
      }
    },
    releaseAll() {
      for (const entry of [...active.values()]) {
        clearTimeout(entry.timer);
        active.delete(entry.replyId);
        remember(entry.replyId, entry.turnId);
        if (entry.claim.active) entry.claim.release();
      }
    },
  };
}

export function recoveryPlugin(home: Home, plugin: ExternalPluginContext, options: RecoveryOptions = {}): Plugin {
  return {
    name: id,
    title: '异常恢复',
    about: '成员回合失败通知与处置、断网探测自动恢复，以及机主批准后的自动续借策略与凭证授权。',
    group: '宿主',
    start(ctx) {
      const entry = ctx.get('entry');
      ctx.effect(entry.group(id, '异常恢复：断网恢复、续借策略、换凭证与转交'));
      const skillsDir = join(plugin?.dir ?? import.meta.dirname, 'skills');
      ctx.when('skills', (skills) => skills.registerDir(skillsDir));

      let stopped = false;
      let relay: RelayController | undefined;
      let failures!: ReturnType<typeof startFailures>;
      const claims = createFailureClaims(home, (memberId) => {
        if (!stopped) failures.refreshMember(memberId);
      });
      ctx.effect(() => {
        stopped = true;
        claims.releaseAll();
      });

      failures = startFailures(home, ctx, {
        isClaimed: (replyId, turnId) => claims.isActive(replyId, turnId),
      });
      const outage = startOutage(home, plugin, ctx, options, (memberIds) => {
        for (const memberId of memberIds) relay?.schedule(memberId);
      }, (replyId, turnId) => {
        claims.release(replyId, turnId);
      });
      relay = startRelay(home, plugin, ctx, failures, outage, claims);

      if (home.checkOnly) return;
      const shortClaimMs = options.claimTimeoutMs ?? DEFAULT_SHORT_CLAIM_MS;
      ctx.use({
        phase: Phase.TURN_ENDED,
        handle({ turn, message, discardedReplyId, claimFailure }) {
          if (turn.status === 'completed') {
            outage.onTurnCompleted(turn.replyId);
            failures.onTurnCompleted(turn);
            return;
          }
          if (turn.status !== 'failed' || !message) return;
          // Claim short-bounded recovery before outage & failures run so:
          // 1) failures.onTurnFailed suppresses the owner inbox red badge during the short claim window;
          // 2) if outage is already in outage mode or failures does not track the attempt, releasing
          //    synchronously inside TURN_ENDED lets core take the default single-write path.
          let claimed = false;
          if (!discardedReplyId && !outage.isOutage() && relay?.canClaimShortRecovery(turn, message)) {
            const claim = claimFailure({ timeoutMs: shortClaimMs });
            if (claim) {
              claims.register(turn.memberId, turn.replyId, turn.id, claim, shortClaimMs);
              claimed = true;
            }
          }
          // Outage marks ownership synchronously first (`candidates` / `pending`), then failures emits
          // `memberHealth.changed`; relay's async drain loop sees `outage.owns(replyId)` with zero race.
          outage.onTurnFailed(turn, message, discardedReplyId);
          const tracked = failures.onTurnFailed(turn, message);
          if (claimed && !tracked) claims.release(turn.replyId, turn.id);
        },
        get: () => ({
          title: '回合失败时登记通知与断网探测，断网恢复原位重试，在线失败按机主批准的策略自动续借',
          when: '成员回合结束时',
        }),
      });
      ctx.onReady(() => {
        failures.refresh();
        outage.restore();
      });
    },
  };
}

export default recoveryPlugin;
