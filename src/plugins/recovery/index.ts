import { join } from 'node:path';
import { Phase } from 'hostlet/sdk';
import type { ExternalPluginContext, Home, Plugin } from 'hostlet/sdk';
import { startFailures } from './failures.ts';
import { startOutage, type OutageOptions } from './outage.ts';
import { startRelay, type RelayController } from './relay.ts';

const id = 'recovery';

export function recoveryPlugin(home: Home, plugin: ExternalPluginContext, options: OutageOptions = {}): Plugin {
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

      let relay: RelayController | undefined;
      const failures = startFailures(home, ctx);
      const outage = startOutage(home, plugin, ctx, options, (memberIds) => {
        for (const memberId of memberIds) relay?.schedule(memberId);
      });
      relay = startRelay(home, plugin, ctx, failures, outage);

      if (home.checkOnly) return;
      ctx.use({
        phase: Phase.TURN_ENDED,
        handle({ turn, message, discardedReplyId }) {
          if (turn.status === 'completed') {
            outage.onTurnCompleted(turn.replyId);
            failures.onTurnCompleted(turn);
            return;
          }
          if (turn.status !== 'failed' || !message) return;
          // Outage marks ownership synchronously first (`candidates` / `pending`), then failures emits
          // `memberHealth.changed`; relay's async drain loop sees `outage.owns(replyId)` with zero race.
          outage.onTurnFailed(turn, message, discardedReplyId);
          failures.onTurnFailed(turn, message);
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
