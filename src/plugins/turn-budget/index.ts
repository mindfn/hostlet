import { address, Phase, written } from 'hostlet/sdk';
import type { ExternalPluginContext, Home, LiveTurn, Plugin } from 'hostlet/sdk';

const name = 'turn-budget';
const cap = 'plugin:' + name;
const notice = '本轮已达到软预算。请收完手上的操作，保存进度并确认资源已释放，然后简短汇报并结束这一轮。';
const budgetStop = '本轮超过预算且收到提醒后继续启动新操作';
const cleanupStop = '清场收尾窗口已满';
const wrapGraceMs = 45_000;
const stopGraceMs = 10_000;
const cleanupMs = 60_000;
const cleanupGroups = 2;
const softOnlyReminders = 3;

interface BudgetSettings {
  toolSteps: number;
  elapsedMinutes: number;
  outputTokens: number;
  hardStop: boolean;
  missedReminders: number;
}

interface Watch {
  turn: Pick<LiveTurn, 'turnId' | 'topicId' | 'memberId'>;
  cleanup: boolean;
  settings?: BudgetSettings;
  seen: Set<string>;
  inFlight: Set<string>;
  asks: Set<string>;
  groups: number;
  due: boolean;
  missed: number;
  incompleteTools: boolean;
  reminded?: { at: number; group: number };
  offering?: symbol;
  triedAtGroup?: number;
  elapsed?: ReturnType<typeof setTimeout>;
  stop?: { cleanupAfter: boolean; due: boolean; timer?: ReturnType<typeof setTimeout> };
}

export default function turnBudgetPlugin(home: Home, plugin: ExternalPluginContext): Plugin {
  return {
    name,
    title: '回合预算',
    about: '回合达到软预算后提醒成员收尾，可为继续启动操作的回合启用分级中断。',
    group: '宿主',
    start(ctx) {
      ctx.effect(plugin.config.declare([
        {
          key: 'toolSteps', kind: 'number', integer: true, minimum: 0, default: 48, unit: 'count',
          label: '工具步数软线', description: '按回合计独立工具调用，设为 0 时关闭此项。',
        },
        {
          key: 'elapsedMinutes', kind: 'number', integer: true, minimum: 0, maximum: 30_000, default: 25, unit: 'minutes',
          label: '耗时软线', description: '从实际分发起计时，设为 0 时关闭此项。',
        },
        {
          key: 'outputTokens', kind: 'number', integer: true, minimum: 0, default: 32_768, unit: 'count',
          label: '生成 token 软线', description: '只使用适配器确认的本轮累计生成量，设为 0 时关闭此项。',
        },
        {
          key: 'hardStop', kind: 'boolean', default: false,
          label: '启用分级中断', description: '多次收到提醒后继续开始新操作，在安全边界中断该回合。',
        },
        {
          key: 'missedReminders', kind: 'number', integer: true, minimum: 2, default: 3, unit: 'count',
          label: '触发中断的漏答数', description: '每次有效提醒后再次开启操作至多记一次。',
        },
      ]));
      if (home.checkOnly || process.platform === 'win32') return;

      const a2a = ctx.get('a2a'), instances = ctx.get('instances'), members = ctx.get('members'), topics = ctx.get('topics');
      const watches = new Map<string, Watch>();
      const cleanups = new Set<string>();
      const enabled = (topicId: string) => !!topics.get(topicId) && !topics.isArchived(topicId) && topics.uses(topicId, cap, false);
      const release = (watch: Watch) => {
        watches.delete(watch.turn.turnId);
        clearTimeout(watch.elapsed);
        clearTimeout(watch.stop?.timer);
      };
      const dispose = () => {
        for (const watch of watches.values()) release(watch);
        cleanups.clear();
      };
      ctx.effect(dispose);
      ctx.on('host.stopping', dispose);

      const current = (watch: Watch) => {
        const { topicId, memberId, turnId } = watch.turn;
        return watches.get(turnId) === watch && enabled(topicId) && members.get(memberId)?.enabled
          && a2a.worksIn(topicId, memberId) && a2a.live(topicId).some((live) => live.turnId === turnId);
      };
      const mayAct = (watch: Watch) => !!watch.settings && !a2a.held() && current(watch);
      const hardEnabled = (watch: Watch) => watch.settings?.hardStop === true && plugin.config.get('hardStop') === true;
      const reminderLimit = (watch: Watch) => hardEnabled(watch) ? watch.settings!.missedReminders : softOnlyReminders;
      const mayRemind = (watch: Watch) => mayAct(watch) && watch.due && !watch.cleanup && !watch.stop && !watch.reminded
        && watch.offering === undefined && watch.missed < reminderLimit(watch) && watch.asks.size === 0;
      const finishOffer = (watch: Watch, ticket: symbol, sent: boolean) => {
        if (watch.offering !== ticket) return;
        delete watch.offering;
        if (sent && mayAct(watch)) watch.reminded = { at: Date.now(), group: watch.groups };
      };

      const reportStopError = (error: unknown) => ctx.runtime.onError('turn-budget stop', error);
      const stop = (watch: Watch) => {
        const { topicId, memberId, turnId } = watch.turn;
        const state: NonNullable<Watch['stop']> = {
          cleanupAfter: !watch.cleanup && !instances.canAppend(topicId, memberId),
          due: false,
        };
        watch.stop = state;
        if (!watch.cleanup) {
          state.timer = setTimeout(() => {
            state.due = true;
            intervene(watch);
          }, stopGraceMs);
          state.timer.unref();
        }
        void a2a.stop(topicId, memberId, { expectedTurnId: turnId, reason: watch.cleanup ? cleanupStop : budgetStop })
          .catch(reportStopError);
      };

      const intervene = (watch: Watch) => {
        if (!mayAct(watch) || watch.inFlight.size || watch.asks.size || !watch.due) return;
        const { topicId, memberId, turnId } = watch.turn;
        if (watch.stop) {
          if (watch.stop.due && hardEnabled(watch) && !watch.incompleteTools) {
            watch.stop.due = false;
            void a2a.stop(topicId, memberId, { expectedTurnId: turnId, force: true, reason: budgetStop }).catch(reportStopError);
          }
          return;
        }
        if (watch.cleanup || (hardEnabled(watch) && !watch.incompleteTools && watch.missed >= reminderLimit(watch))) {
          stop(watch);
          return;
        }
        if (!mayRemind(watch) || watch.triedAtGroup === watch.groups || !instances.canAppend(topicId, memberId)) return;
        const ticket = Symbol();
        watch.offering = ticket;
        const offeredAtGroup = watch.triedAtGroup = watch.groups;
        void a2a.appendNote(watch.turn, '[系统] ' + notice).then((sent) => {
          finishOffer(watch, ticket, sent);
          if (!sent && watch.groups !== offeredAtGroup) intervene(watch);
        }).catch((error) => {
          finishOffer(watch, ticket, false);
          ctx.runtime.onError('turn-budget append', error);
        });
      };

      ctx.on('turn.started', ({ turn }) => {
        if (turn.origin !== 'host' || !enabled(turn.topicId)) return;
        const cleanup = !!turn.followUpOf && cleanups.delete(turn.followUpOf);
        if (turn.followUpOf && !cleanup) return;
        watches.set(turn.turnId, {
          turn: { topicId: turn.topicId, memberId: turn.memberId, turnId: turn.turnId },
          cleanup, seen: new Set(), inFlight: new Set(), asks: new Set(),
          groups: 0, missed: 0, due: false, incompleteTools: false,
        });
      });
      ctx.use({
        phase: Phase.TURN_DISPATCHED,
        handle({ turnId, dispatchedAt }) {
          const watch = watches.get(turnId);
          if (!watch || !current(watch)) return;
          const settings: BudgetSettings = {
            toolSteps: Number(plugin.config.get('toolSteps')),
            elapsedMinutes: Number(plugin.config.get('elapsedMinutes')),
            outputTokens: Number(plugin.config.get('outputTokens')),
            hardStop: plugin.config.get('hardStop') === true,
            missedReminders: Number(plugin.config.get('missedReminders')),
          };
          watch.settings = settings;
          const time = watch.cleanup ? cleanupMs : settings.elapsedMinutes * 60_000;
          if (time > 0) {
            watch.elapsed = setTimeout(() => {
              watch.due = true;
              intervene(watch);
            }, Math.max(0, dispatchedAt + time - Date.now()));
            watch.elapsed.unref();
          }
        },
        get: () => ({
          title: '按本轮预算计时',
          when: '主题启用回合预算',
        }),
      });
      ctx.on('instance.event', ({ event }) => {
        if (!('turn' in event) || !event.turn) return;
        const watch = watches.get(event.turn);
        if (!watch?.settings) return;
        if (event.type === 'ask') watch.asks.add(event.askId);
        if (event.type === 'tool') {
          if (event.phase === 'start') {
            if (watch.seen.has(event.id)) return;
            watch.seen.add(event.id);
            if (!watch.inFlight.size) {
              watch.groups++;
              const reminded = watch.reminded;
              if (reminded && watch.groups > reminded.group + 1 && Date.now() - reminded.at >= wrapGraceMs) {
                watch.missed++;
                delete watch.reminded;
              }
            }
            watch.inFlight.add(event.id);
            const steps = watch.settings.toolSteps;
            if (watch.cleanup ? watch.groups >= cleanupGroups : steps > 0 && watch.seen.size >= steps) watch.due = true;
            return;
          }
          if (!watch.seen.has(event.id)) watch.incompleteTools = true;
          watch.inFlight.delete(event.id);
          intervene(watch);
        }
        if (event.type === 'usage' && !watch.cleanup && watch.settings.outputTokens > 0
          && event.turnOutputTokens !== undefined && event.turnOutputTokens >= watch.settings.outputTokens) {
          watch.due = true;
          intervene(watch);
        }
      });
      ctx.on('card.answered', ({ message, card }) => {
        const watch = message.turnId ? watches.get(message.turnId) : undefined;
        if (watch && card.ask !== undefined && watch.asks.delete(card.ask)) intervene(watch);
      });
      ctx.on('a2a.holdChanged', ({ held }) => {
        if (held) return;
        for (const watch of watches.values()) {
          delete watch.triedAtGroup;
          intervene(watch);
        }
      });
      ctx.on('topic.updated', () => {
        for (const watch of watches.values()) if (!enabled(watch.turn.topicId)) release(watch);
      });
      ctx.on('members.changed', ({ id }) => {
        if (members.get(id)?.enabled) return;
        for (const watch of watches.values()) if (watch.turn.memberId === id) release(watch);
      });
      const cleanupNotice = '[系统] 这是一轮清场收尾。请只核对上一轮的资源释放和进度落盘，必要时补完已有收尾，随后简短汇报并结束。';
      ctx.use({
        phase: Phase.TURN_ENDED,
        handle(endCtx) {
          const { turn } = endCtx;
          const watch = watches.get(turn.id);
          if (!watch) return;
          release(watch);
          if (turn.replyId && turn.status === 'canceled' && turn.error === budgetStop && watch.stop?.cleanupAfter
            && enabled(turn.topicId) && !a2a.held() && endCtx.followUp(
              cleanupNotice + '\n上一轮回复 ' + written(address.message(turn.topicId, turn.replyId)),
            )) {
            cleanups.add(turn.id);
            queueMicrotask(() => cleanups.delete(turn.id));
          }
        },
        get: () => ({
          title: '按已结算回合登记一次清场',
          when: '不可追加的回合由本插件中断',
          content: cleanupNotice,
        }),
      });
      ctx.use({
        phase: Phase.TOOLS_RESULT,
        handle(toolCtx) {
          const { topicId, memberId, turnId } = toolCtx;
          const watch = watches.get(turnId);
          if (!watch || !mayRemind(watch) || instances.canAppend(topicId, memberId)) return;
          const ticket = Symbol();
          toolCtx.appendNote({
            text: notice,
            active() {
              if (!mayRemind(watch) || instances.canAppend(topicId, memberId)) return false;
              watch.offering = ticket;
              return true;
            },
            finished(sent) { finishOffer(watch, ticket, sent); },
          });
        },
        get: () => ({
          title: '在宿主工具结果附回合收尾说明',
          when: '当前回合达到软线且实例不能追加',
          content: notice,
        }),
      });
    },
  };
}
