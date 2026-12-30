/** The a2a plugin: the single way in for every input. The facade wires the turn kernel (a2a-kernel.ts) and
 * delivery (a2a-delivery.ts) together, owns the public service surface, and declares the operations. */
import type { Plugin } from '../runtime/runtime.ts';
import { Phase } from '../sdk/hooks.ts';
import { address } from './address.ts';
import { createDeliveryModule, type DeliveryModule } from './a2a-delivery.ts';
import { createTurnKernel } from './a2a-kernel.ts';
import type { A2A, LiveCursors, LiveTurn, PostInput, PostResult, TurnKernelHooks, TurnRecord, TurnRef } from './a2a-types.ts';
import { briefSteps, turnPreview } from './a2a-types.ts';
import { configOwnership } from './config.ts';
import { ArgsError, HttpError } from './entry.ts';
import { OWNER_ID } from './members.ts';
import { deletedReferences, messageOutput, messagePreview, messagesOut, visibleTo, withDeletedRefs } from './messages.ts';
import { array, object } from './ops.ts';
import { partsSchema, senderSchema, usageSchema } from './types.ts';
import { draftSchema, requireTopic, type Draft } from './topics.ts';
import { errorText, log } from './util.ts';

export type {
  A2A, LiveTurn, PostInput, PostResult, QueuedRetry, SettledUsage, TurnClue, TurnContext, TurnContinuation, TurnDispatchedContext,
  TurnEndContext, TurnFailureTakeOver, TurnRecord, TurnSummary, Unread,
} from './a2a-types.ts';

const stringValue = { type: 'string' } as const;
const numberValue = { type: 'number' } as const;
const booleanValue = { type: 'boolean' } as const;
const strings = array(stringValue);
export const channelSendOutput = object({
  message: messageOutput, targets: strings, open: stringValue,
  draft: draftSchema, waiting: booleanValue,
}, ['targets']);
const channelStateOutput = object({
  live: array(object({
    turnId: stringValue, topicId: stringValue, memberId: stringValue, messageId: stringValue,
    origin: { type: 'string', enum: ['host', 'self'] }, depth: numberValue, parts: partsSchema, startedAt: numberValue,
    replyTo: stringValue, thread: stringValue, seq: numberValue, priorParts: numberValue, ...deletedReferences,
    delivered: strings, read: strings, unclaimed: strings, dispatchedAt: numberValue, model: stringValue, stopping: booleanValue, followUpOf: stringValue,
    usage: usageSchema,
  }, ['turnId', 'topicId', 'memberId', 'messageId', 'origin', 'depth', 'parts', 'startedAt', 'delivered', 'read', 'unclaimed'])),
  unread: array(object({ messageId: stringValue, memberId: stringValue, from: senderSchema, deferred: booleanValue }, ['messageId', 'memberId', 'from'])),
  stalled: array(object({
    messageId: stringValue, memberId: stringValue, state: { type: 'string', enum: ['failed', 'canceled'] }, replyId: stringValue, error: stringValue,
  }, ['messageId', 'memberId', 'state'])),
  queuedRetries: array(object({
    topicId: stringValue, memberId: stringValue, replyId: stringValue, turnId: stringValue,
    waitingOnTurnId: { type: ['string', 'null'] }, queuedAt: numberValue,
  }, ['topicId', 'memberId', 'replyId', 'turnId', 'waitingOnTurnId', 'queuedAt'])),
  recentContacts: strings,
  messages: array(messageOutput), through: numberValue, turns: array({ type: 'object' }),
}, ['live', 'unread', 'stalled', 'queuedRetries']);

export const a2aPlugin: Plugin = {
  name: 'a2a',
  core: true,
  start(ctx) {
    const config = configOwnership(ctx.get('config'));
    const members = ctx.get('members');
    const topics = ctx.get('topics');
    const messages = ctx.get('messages');
    const push = ctx.get('push');
    for (const declaration of [
      { key: 'chat.floorFoldAt', kind: 'number' as const, default: 3, minimum: 1, maximum: 100, unit: 'items' as const, presets: [1, 3, 4, 6, 8, 10, 15, 20], section: 'general', label: { default: '楼内回复折叠条数', translations: { zh: '楼内回复折叠条数', en: 'Fold floors at' } }, description: { default: '打开主题时，一栋楼的回复达到这个条数就收起（手动展开或收起只留在当前浏览会话中，切题或刷新后重新按此规则收起）。看着主题时新来的回复不会让楼折叠。', translations: { zh: '打开主题时，一栋楼的回复达到这个条数就收起（手动展开或收起只留在当前浏览会话中，切题或刷新后重新按此规则收起）。看着主题时新来的回复不会让楼折叠。', en: 'When a topic opens, a floor with at least this many replies starts folded (manual expand/collapse stays in memory for the current visit and resets when switching topics or refreshing). Replies that arrive while you are reading never fold it.' } } },
      { key: 'chat.floorTail', kind: 'number' as const, default: 2, minimum: 0, maximum: 50, unit: 'items' as const, presets: [0, 1, 2, 3, 5, 8], section: 'general', label: { default: '折叠后保留最新回复', translations: { zh: '折叠后保留最新回复', en: 'Replies kept when folded' } }, description: { default: '楼收起后，楼主下面默认仍然显示的最新回复条数；设为 0 表示默认全收起（待你处理和进行中的回复仍会露出）。', translations: { zh: '楼收起后，楼主下面默认仍然显示的最新回复条数；设为 0 表示默认全收起（待你处理和进行中的回复仍会露出）。', en: 'How many of the newest replies stay visible under a folded floor head; 0 folds ordinary replies away by default while keeping replies waiting for you or still streaming visible.' } } },
      { key: 'a2a.inputBudget', kind: 'number' as const, default: 6000, minimum: 1, integer: true, presets: [4000, 6000, 8000], section: 'runtime',
        label: { default: '每批消息字数', translations: { zh: '每批消息字数', en: 'Message budget per batch' } },
        description: { default: '定向全文优先，最早一条必投。其余依次给相关路径、上文和旁观，未展开的点名留待后续投递。', translations: { zh: '定向全文优先，最早一条必投。其余依次给相关路径、上文和旁观，未展开的点名留待后续投递。', en: 'Budget in Unicode code points. Always include the oldest request. Unshown requests stay pending.' } } },
      { key: 'a2a.maxDepth', kind: 'number' as const, default: 0, minimum: 0, integer: true, unit: 'levels' as const, presets: [0, 5, 10, 20, 50], section: 'runtime', label: { default: '成员接力上限', translations: { zh: '成员接力上限', en: 'Max member relay depth' } }, description: { default: '成员之间连续 @ 接力的最大深度；0 表示不限，找人不受此限制。', translations: { zh: '成员之间连续 @ 接力的最大深度；0 表示不限，找人不受此限制。', en: 'Maximum relay depth between members; 0 means unlimited, and mentioning the owner is not limited.' } } },
      { key: 'a2a.defaultMember', kind: 'member' as const, default: '', section: 'members', label: { default: '默认回复成员', translations: { zh: '默认回复成员', en: 'Default member' } }, description: { default: '新主题里没有指定成员时默认回复的成员。', translations: { zh: '新主题里没有指定成员时默认回复的成员。', en: 'Default member that replies when a new topic does not mention anyone.' } } },
    ]) ctx.effect(config.declare({ scope: 'settings', owner: 'core', fields: [declaration] }));

    let delivery!: DeliveryModule;
    let onTurnEndedUi: ((topicId: string) => void) | undefined;
    const hooks: TurnKernelHooks = {
      resolveReplyRelay: (live, input) => delivery.kernelHooks.resolveReplyRelay(live, input),
      takeOverFailure: (live, input) => delivery.kernelHooks.takeOverFailure(live, input),
      onReplyClosed: (live, message, relay) => delivery.kernelHooks.onReplyClosed(live, message, relay),
      onReplyTooDeep: (live, visibility) => delivery.kernelHooks.onReplyTooDeep(live, visibility),
      onChannelUpdated: (topicId) => delivery.kernelHooks.onChannelUpdated(topicId),
      onTurnIdle: (topicId, opts) => delivery.kernelHooks.onTurnIdle(topicId, opts),
      onTurnSettled: (live, outcome, settled) => delivery.kernelHooks.onTurnSettled(live, outcome, settled),
      onTurnEnded: (turn) => {
        onTurnEndedUi?.(turn.topicId);
        delivery.kernelHooks.onTurnEnded(turn);
      },
      isHeld: () => delivery.kernelHooks.isHeld(),
      canAcceptSelfTurn: (topicId, memberId) => delivery.kernelHooks.canAcceptSelfTurn(topicId, memberId),
      canFollowUp: (topicId, memberId) => delivery.kernelHooks.canFollowUp(topicId, memberId),
      worksIn: (topicId, memberId) => delivery.kernelHooks.worksIn(topicId, memberId),
    };
    const kernel = createTurnKernel(ctx, hooks);
    delivery = createDeliveryModule(ctx, kernel);
    // Close replies left open by the previous host before delivery starts watching new messages.
    const interruptedTurns = kernel.reconcileInterrupted();
    delivery.start(interruptedTurns);
    kernel.start();

    /* Which of these turns a member cannot see: one with a stored reply goes by the reply's audience; a slotless turn
       (empty replyId) or an orphan with nothing handed locally goes to the owner and its executor; an orphan with
       recorded local inputs goes by the audience of everything it was handed. Routes are read in batches. */
    const hiddenFrom = (memberId: string) => (turns: TurnRef[]): Set<string> => {
      const hidden = new Set<string>();
      const replies = messages.unseen(turns.flatMap(({ replyId }) => replyId ? [replyId] : []), memberId);
      const orphans = turns.filter((turn) => {
        if (!turn.replyId) {
          if (memberId !== OWNER_ID && memberId !== turn.memberId) hidden.add(turn.id);
          return false;
        }
        const unseen = replies.get(turn.replyId);
        if (unseen === 'hidden') hidden.add(turn.id);
        return unseen === 'missing';
      });
      if (!orphans.length) return hidden;
      const handed = kernel.turnInputs(orphans.filter(({ inputs }) => !inputs).map(({ id }) => id));
      const inputsOf = (turn: TurnRef) => turn.inputs ?? handed.get(turn.id) ?? [];
      const sources = messages.unseen([...new Set(orphans.flatMap(inputsOf))], memberId);
      for (const turn of orphans) {
        const inputs = inputsOf(turn);
        if (!inputs.length) {
          if (memberId !== OWNER_ID && memberId !== turn.memberId) hidden.add(turn.id);
          continue;
        }
        if (inputs.some((id) => sources.has(id))) hidden.add(turn.id);
      }
      return hidden;
    };
    const a2a: A2A = {
      blockedHandoffs: delivery.handoffs.blockedHandoffs,
      claimBlockedHandoff: delivery.handoffs.claimBlockedHandoff,
      returnBlockedHandoff: delivery.handoffs.returnBlockedHandoff,
      resolveBlockedHandoff: delivery.handoffs.resolveBlockedHandoff,
      worksIn: (topicId, memberId) => delivery.worksIn(topicId, memberId),
      recentContacts: delivery.recentContacts,
      pending: delivery.pending,
      turnSummaries: kernel.turnSummaries,
      participantTurnHistory: (topicId, opts) => kernel.participantTurnHistory(topicId, {
        ...opts, ...(opts?.viewer === undefined ? {} : { hidden: hiddenFrom(opts.viewer) }),
      }),
      failedAttempt: (topicId, memberId, messageId) => kernel.failedAttempt(topicId, memberId, messageId),
      settledUsage: kernel.settledUsage,
      usageBatches: kernel.usageBatches,
      lastModel: kernel.lastModel,
      turnModel: kernel.turnModel,
      live: (topicId, opts) => {
        const all = kernel.live(topicId);
        if (opts?.viewer === undefined) return all;
        const history = messages.forMember(opts.viewer);
        return all.filter(({ messageId, memberId }) =>
          messageId ? Boolean(history.get(messageId)) : (opts.viewer === OWNER_ID || opts.viewer === memberId));
      },
      appendNote: (turn, text) => kernel.appendNote(turn, text),
      stop: (topicId, memberId, opts) => kernel.stop(topicId, memberId, opts),
      reviseReply: (topicId, memberId, turnId, revise) => kernel.reviseReply(topicId, memberId, turnId, revise),
      withReplyModels: kernel.withReplyModels,
      withReplyDetail: kernel.withReplyDetail,
      turns: kernel.turns,
      handoffRecipient: delivery.handoffRecipient,
      checkNewTopicSend: delivery.checkNewTopicSend,
      send: delivery.send,
      checkTargets: delivery.checkTargets,
      replyToDelivery: delivery.replyToDelivery,
      unread: delivery.unread,
      unreadCount: delivery.unreadCount,
      unreadCounts: delivery.unreadCounts,
      queuedRetries: delivery.queuedRetries,
      hold: delivery.hold,
      held: delivery.held,
      appendDuringHold: delivery.appendDuringHold,
      readNow: delivery.readNow,
      runTurn({ topicId, memberId, text }) {
        const topic = topics.get(topicId), member = members.get(memberId);
        if (!topic || topic.deletedAt !== null) throw new HttpError(404, '没有这个主题');
        if (topic.archivedAt !== null) throw new HttpError(409, '主题已归档');
        if (!member?.enabled || member.kind !== 'agent') throw new HttpError(409, '这个成员不存在或已停用');
        if (!delivery.worksIn(topicId, memberId)) throw new HttpError(409, '这个成员不在这个主题的成员名单里');
        if (kernel.isStopped() || delivery.held() || kernel.isBusy(topicId, memberId)) throw new HttpError(409, '这个成员现在不能开始新回合');
        const live = kernel.openTurn(topicId, memberId, 'host', 0, { reply: false });
        // The kernel prepares the input again once the client is up. Fetch it only once.
        let given: Promise<string | undefined> | undefined;
        kernel.sendTurn(live, async () => {
          const input = await (given ??= text());
          return input?.trim() ? { text: input, parts: [] } : undefined;
        });
        return { turnId: live.turnId };
      },
      post: delivery.post,
      retry: delivery.retry,
      claimInterrupted: delivery.claimInterrupted,
      markRead: delivery.markRead,
      settleFailed: delivery.settleFailed,
      markSeen: delivery.markSeen,
      defer: delivery.defer,
      registerTurnContinuation: delivery.registerTurnContinuation,
      notifyTurnContinuation: delivery.notifyTurnContinuation,
    };
    ctx.phase(Phase.TURN_INIT, { title: '组装这一轮的输入', group: '每一轮', about: '把同一位置的待读消息交给成员，带上下一批待读之前最近的旁观消息，组装成这一轮发给它的文字。', order: 30, mode: 'pipeline' });
    ctx.phase(Phase.TURN_DISPATCHED, { title: '实际分发回合', group: '每一轮', about: '宿主首次记录本轮输入已交给当前实例时通知插件。', order: 40, mode: 'event' });
    ctx.phase(Phase.TURN_ENDED, { title: '回合结束', group: '每一轮', about: '成员的一轮落定之后，插件可以在这里做后续的事。静默完成的回合同样带回复消息和执行记录。', order: 50, mode: 'event' });
    ctx.effect(topics.status.source('unread', (ids) => delivery.unreadCounts(OWNER_ID, ids)));
    ctx.effect(topics.status.source('running', (ids) => {
      const active = new Map<string, Set<string>>();
      const add = ({ topicId, memberId }: { topicId: string; memberId: string }) => {
        if (ids && !ids.has(topicId)) return;
        const people = active.get(topicId) ?? new Set<string>();
        people.add(memberId);
        active.set(topicId, people);
      };
      const owner = messages.forMember(OWNER_ID);
      for (const turn of kernel.runningValues()) {
        if (turn.messageId ? owner.get(turn.messageId) : visibleTo(kernel.visibilityOf(turn), OWNER_ID)) add(turn);
      }
      return new Map([...active].map(([id, people]) => [id, [...people].sort()]));
    }));
    const statusRunning = (id: string) => topics.status.refresh('running', id);
    ctx.on('turn.started', ({ turn }) => statusRunning(turn.topicId));
    ctx.provide('a2a', a2a);

    // A turn opens at its reply. A turn that ended before replies were always stored opens at what it read.
    // Only a source that can still be opened is an address; a deleted one leaves the turn without one.
    const anchorOf = (turn: TurnRecord) => (turn.replyId && messages.storedRouting(turn.replyId)) ? {}
      : { anchor: [...turn.trace?.read ?? [], ...turn.trace?.delivered ?? []].find((id) => messages.stored(id)) ?? null };
    const visibleTurns = (turns: TurnRecord[], memberId: string, summary?: boolean) => {
      const hidden = hiddenFrom(memberId)(turns.map((turn) => ({
        id: turn.id, memberId: turn.memberId, replyId: turn.replyId, inputs: [...turn.trace?.read ?? [], ...turn.trace?.delivered ?? []],
      })));
      return turns.filter((turn) => !hidden.has(turn.id)).map((turn) => {
        const anchor = anchorOf(turn);
        if (summary) return { ...turnPreview(turn), ...anchor };
        const { trace, ...record } = turn;
        return { ...record, ...anchor };
      });
    };
    const entry = ctx.get('entry');
    ctx.effect(entry.group('channel', '主题的消息、回合、草稿、收件箱和通知'));
    const topicId = { type: 'string', description: '主题编号' } as const;
    const memberKey = { type: 'string', description: '成员编号' } as const;
    ctx.effect(entry.op({
      name: 'channel.send', about: '在主题里发消息，也可以在指定消息下面回复或在主线上引用它。',
      input: object({
        id: topicId, content: { type: 'string', description: '消息正文' },
        attachments: { type: 'array', items: { type: 'string' }, description: '当前主题已上传或登记原件的附件路径' },
        replyTo: { type: 'string', description: '要在楼内回复的消息编号' },
        quote: { type: 'string', description: '要在主线上引用的消息编号' },
        targets: { type: 'array', items: { type: 'string' }, description: '本主题可接收的成员 ID 或 @ 名' },
        draftRevision: { type: 'integer', minimum: 0, description: '本次发送对应的频道草稿修订号' },
        visibility: { type: 'string', enum: ['all', 'local'], description: '这一条谁看得到：all 公开，local 仅本机成员；省略时按回复对象和主题设置决定。仅本机的楼里只能是 local' },
      }, ['id']),
      output: channelSendOutput, sdk: true,
      scope: 'topic', http: ['POST', '/api/topics/:id/messages'],
      run({ id, content: words = '', attachments = [], replyTo, quote, targets, draftRevision, visibility }, caller) {
        const localPost = delivery.consumeLocalPost(caller);
        const content = localPost ? localPost.rawContent : words.trim();
        const found = requireTopic(topics, id);
        if (!content.trim() && !attachments.length) throw new Error('消息不能为空');
        if (targets && !localPost) {
          const rows = members.participants(id);
          targets = targets.map((ref) => members.requireId(ref, rows));
          a2a.checkTargets(id, targets);
        }
        const place = replyTo !== undefined ? { replyTo } : quote !== undefined ? { replyTo: quote, quote: true } : {};
        let draft: Draft | undefined, notifyDraft: (() => void) | undefined;
        const recordChange = draftRevision === undefined ? undefined : () => {
          const saved = topics.saveDraft(id, draftRevision, '', { afterCommit: (notify) => { notifyDraft = notify; } });
          if (!saved.conflict) draft = saved;
        };
        const result = a2a.send({
          topicId: found.id, from: { kind: 'member', id: caller.member?.id ?? OWNER_ID },
          content, targets, ...(attachments.length ? { attachments } : {}), ...place, ...(visibility ? { visibility } : {}),
          ...(localPost ? {
            gather: localPost.gather, fromTopic: localPost.fromTopic, fromThread: localPost.fromThread,
            summary: localPost.summary, sourceIds: localPost.sourceIds, requireRecipient: localPost.requireRecipient,
          } : {}),
        }, { recordChange });
        notifyDraft?.();
        return { ...result, ...(draft && { draft }), open: address.message(id, result.message.id) };
      },
    }));
    /* What channel.state shows a viewer, part by part: the running turns and the unread messages they can see. */
    const visibleUnread = (topicId: string, viewerId: string) => {
      const history = messages.forMember(viewerId);
      return a2a.unread(topicId).filter(({ messageId }) => history.get(messageId));
    };
    /* Receipts whose last attempt failed or was canceled, pointing at that reply only when the viewer can see it. */
    const visibleStalled = (topicId: string, viewerId: string) => {
      const history = messages.forMember(viewerId);
      return a2a.pending({ topicId }).flatMap(({ messageId, memberId, failed }) => failed && history.get(messageId)
        ? [{ messageId, memberId, state: failed.state, ...('error' in failed ? { error: failed.error } : history.get(failed.replyId) ? { replyId: failed.replyId } : {}) }] : []);
    };
    /* The parts of channel.state that move with each read and delivery are pushed per topic, as the owner sees them,
       in the shape that query returns: its unread messages, its queued retries, and each running turn's delivery
       cursors (the turn's content comes with turn.started / turn.stream / turn.ended). Changes within a tick go together. */
    const cursorsOf = (turn: LiveTurn): LiveCursors => ({
      messageId: turn.messageId, turnId: turn.turnId, delivered: turn.delivered, read: turn.read, unclaimed: turn.unclaimed,
    });
    /* Recent owner-addressed contacts for routing preview, stopping once a member that can currently receive in this
       topic is found (matching conversationTargets without scanning older history past a live recipient). */
    const recentForOwner = (topicId: string): string[] => {
      const topic = topics.get(topicId);
      if (!topic || topic.deletedAt) return [];
      const out: string[] = [];
      const available = new Set(members.participants(topicId).filter((m) => m.canReceive).map((m) => m.id));
      for (const id of a2a.recentContacts(topicId)) {
        if (available.has(id)) { out.push(id); break; }
        if (!out.length && members.get(id)?.enabled) out.push(id);
      }
      return out;
    };
    const recentPush = push.scoped('channel.recent', { list: recentForOwner });
    const pushed = [
      push.scoped('channel.unread', { scope: 'topic', list: (topicId) => visibleUnread(topicId, OWNER_ID) }),
      push.scoped('channel.stalled', { scope: 'topic', list: (topicId) => visibleStalled(topicId, OWNER_ID) }),
      push.scoped('channel.retries', { scope: 'topic', list: (topicId) => a2a.queuedRetries(topicId, OWNER_ID) }),
      push.scoped('channel.live', { list: (topicId) => a2a.live(topicId, { viewer: OWNER_ID }).map(cursorsOf) }),
      recentPush,
    ];
    const touched = new Set<string>();
    let flushing = false, active = true;
    ctx.effect(() => { active = false; });
    const touch = (topicId: string) => {
      touched.add(topicId);
      if (flushing) return;
      flushing = true;
      queueMicrotask(() => {
        flushing = false;
        const ids = [...touched];
        touched.clear();
        if (!active) return;
        for (const topicId of ids) {
          const topic = topics.get(topicId);
          if (!topic || topic.deletedAt) continue;
          for (const collection of pushed) collection.replace(topicId).catch((error) => log('a2a', `${collection.name} 推送失败：${topicId}`, errorText(error)));
        }
      });
    };
    ctx.on('channel.updated', ({ topicId }) => touch(topicId));
    ctx.on('turn.started', ({ turn }) => touch(turn.topicId));
    ctx.on('members.changed', () => recentPush.sync());
    ctx.on('participants.changed', ({ topicId }) => recentPush.sync(topicId ? (id) => id === topicId : undefined));
    ctx.on('adapter.changed', () => recentPush.sync());
    ctx.on('topic.updated', ({ topic }) => {
      if (!topic.deletedAt) recentPush.sync((scope) => scope === topic.id);
    });
    onTurnEndedUi = (topicId) => {
      statusRunning(topicId);
      touch(topicId);
    };
    ctx.effect(entry.op({
      name: 'channel.state', workload: 'local', about: '查看一个主题正在运行的回合及其当前内容、排队重试的回复、等成员读的消息，以及最近一次投递失败或取消、等重试的消息（stalled）。',
      input: object({
        id: topicId, from: { type: 'integer', minimum: 1, description: '重连时从这个序号起返回完整消息范围及近期回合' },
        view: { type: 'string', enum: ['timeline', 'floors'], description: '重连快照消息范围的视图模式，默认 timeline；floors 按楼内最新消息序号补齐整楼' },
        summary: { type: 'boolean', description: '重连快照中的历史消息和回合使用摘要；运行中的回复保留流式更新所需的片段' },
      }, ['id']), output: channelStateOutput, sdk: true,
      scope: 'topic', http: ['GET', '/api/topics/:id/state'], agent: true, topic: 'id', reach: 'any',
      async run({ id, from, view: mode, summary }, caller) {
        const topic = requireTopic(topics, id);
        const memberId = caller.member?.id ?? OWNER_ID;
        const history = messages.forMember(memberId);
        return {
          live: withDeletedRefs(messages, a2a.live(topic.id, { viewer: memberId })),
          unread: visibleUnread(topic.id, memberId),
          stalled: visibleStalled(topic.id, memberId),
          queuedRetries: a2a.queuedRetries(topic.id, memberId),
          ...(caller.member ? {} : { recentContacts: await recentPush.read(topic.id) }),
          ...(from === undefined ? {} : {
            messages: a2a.withReplyModels(messagesOut(messages, history.range(topic.id, from, mode), memberId))
              .map((message) => summary ? messagePreview(message) : message),
            through: messages.lastSeq(topic.id),
            turns: visibleTurns(a2a.turns(topic.id, { summary }), memberId, summary),
          }),
        };
      },
    }));
    ctx.effect(entry.op({
      name: 'channel.turns', about: '查看一个主题的回合记录，可按成员与会话筛选。',
      input: object({
        id: topicId, memberId: { ...memberKey, member: true },
        turnId: { type: 'string', description: '只读指定回合' },
        sessionId: { type: 'string', description: '只读这个会话的回合' },
        withoutSession: { type: 'boolean', description: '为 true 时只读缺少会话编号的历史回合，此时不能同时指定 sessionId' },
        limit: { type: 'integer', description: '最多读几轮，默认 50' },
        before: { type: 'string', description: '只读这一回合之前开始的回合（按开始时间从新到旧翻下一页）' },
        detail: { type: 'boolean', description: '在控制台打开执行轨迹，读取该轮执行过程和回复' },
        summary: { type: 'boolean', description: '未要求 detail 时只读步骤计数和回复摘录；要求 detail 时保留每一步，但正文、思考和工具输入只留开头，工具输出省略（trimmed）' },
      }, ['id']), http: ['GET', '/api/topics/:id/turns'], agent: true, topic: 'id', reach: 'any',
      run({ id, turnId, memberId, sessionId, withoutSession, limit, before, detail, summary }, caller) {
        const turns = a2a.turns(requireTopic(topics, id).id, { turnId, memberId, sessionId, withoutSession, limit, before, summary: summary && !detail });
        if (detail && !caller.member) {
          const live = new Map(a2a.live(id).map((item) => [item.turnId, item]));
          return turns.map((turn) => {
            const running = live.get(turn.id);
            const stored = turn.replyId ? messages.stored(turn.replyId) : undefined;
            // A running reply's parts are only in the live turn and its trace until the turn settles.
            const reply = stored && running?.turnId === turn.id ? kernel.withReplyDetail(stored) : stored;
            return { ...(summary ? briefSteps(turnPreview(turn, true)) : turn), ...anchorOf(turn),
              ...(reply?.turnId === turn.id ? { reply: summary ? messagePreview(reply) : reply } : {}),
              ...(running ? { live: running } : {}) };
          });
        }
        return visibleTurns(turns, caller.member?.id ?? OWNER_ID, summary);
      },
    }));
    ctx.effect(entry.group('a2a', '频道消息与回合控制'));
    ctx.effect(entry.op({
      name: 'channel.retry_delivery', about: '重投原消息中失败的外部收件人。',
      input: object({ id: topicId, messageId: stringValue }, ['id', 'messageId']),
      http: ['POST', '/api/topics/:id/messages/:messageId/retry'],
      run: ({ id, messageId }) => delivery.retryExternal(id, messageId),
    }));
    ctx.effect(entry.op({
      name: 'a2a.retry', about: '原位重试成员在这个主题失败或已取消的回复。成员忙时排队，空闲后自动开始。',
      input: object({
        id: topicId, replyId: { type: 'string', description: '失败或已取消的回复消息编号' },
        turnId: { type: 'string', description: '要重试的那次回合编号' },
      }, ['id', 'replyId', 'turnId']),
      scope: 'topic', http: ['POST', '/api/topics/:id/turns/:replyId/retry'], run: ({ id, replyId, turnId }) => a2a.retry(id, replyId, turnId),
    }));
    const liveTurn = (id: string, memberId?: string, turnId?: string) =>
      a2a.live(id).some((item) => item.memberId === memberId && item.turnId === turnId);
    ctx.effect(entry.op({
      name: 'channel.stop', about: '停止主题里的回合；不传成员时停掉这个主题的全部在跑回合。force 会结束对应实例。成员提请时要带 memberId 和 turnId，经机主或其他成员会签后执行。',
      input: object({
        id: topicId,
        memberId: { type: 'string', member: true, description: '成员；不传就是主题里所有在跑的回合' },
        force: { type: 'boolean', description: '结束对应实例。只有人能用' },
        turnId: { type: 'string', description: '指定要停止的在跑回合。回合已换时返回冲突。' },
      }, ['id']),
      http: ['POST', '/api/topics/:id/stop'],
      agent: 'approve', topic: 'id', reach: 'any', named: true,
      sign: { members: 2, wait: 5 },
      targets: ({ id }) => [id],
      subjects: ({ memberId }) => (memberId ? [memberId] : []),
      stale: ({ id, memberId, turnId }) => (liveTurn(id, memberId, turnId) ? undefined : '原回合已结束'),
      validate({ memberId, turnId, force }, caller) {
        if (!caller.member) return;
        if (force) throw new ArgsError('成员不能强制结束实例：要强制结束，请人在控制台里做');
        if (!memberId || !turnId) throw new ArgsError('成员停回合要带 memberId 和 turnId，只停那一个回合');
      },
      approval: ({ id, memberId, turnId }) => ({
        title: '停止回合',
        target: `@${members.get(memberId!)?.handle ?? memberId} 在「${topics.get(id)?.title ?? id}」的回合 ${turnId}`,
        impact: '只停这一个回合。停止后它收到新消息仍会被叫醒',
      }),
      run({ id, memberId, force, turnId }) {
        const found = requireTopic(topics, id);
        const turn = turnId === undefined ? undefined
          : a2a.live(found.id).find((item) => item.turnId === turnId && (memberId === undefined || item.memberId === memberId));
        if (turnId !== undefined && !turn) throw new HttpError(409, '这个回合已结束或已换回合');
        return a2a.stop(found.id, turn ? turn.memberId : memberId, { force });
      },
    }));
    ctx.effect(entry.op({
      name: 'channel.read_now', about: '让成员现在就读等着它的消息，必要时打断进行中的回合。',
      input: object({ id: topicId, memberId: { ...memberKey, member: true } }, ['id', 'memberId']),
      scope: 'topic', http: ['POST', '/api/topics/:id/read-now'], run: ({ id, memberId }) => a2a.readNow(requireTopic(topics, id).id, memberId),
    }));

    ctx.effect(entry.op({
      name: 'channel.clear_unread', about: '清除活跃主题的普通未读计数，保留收件箱消息、待答卡和通知。',
      input: object({
        scope: { type: 'string', enum: ['topic', 'subtree', 'all'], description: '单个主题、本主题及子主题或全部活跃主题' },
        id: { ...topicId, description: '单题或子树的根主题编号，全量时省略' },
      }, ['scope']),
      output: object({ cleared: { type: 'integer', description: '已推进游标的主题数' } }, ['cleared']),
      http: ['POST', '/api/topics/read'],
      run({ scope, id }) {
        if (scope === 'all') {
          if (id !== undefined) throw new ArgsError('清除全部未读计数时不能指定主题');
        } else {
          if (!id) throw new ArgsError('请指定主题');
          if (requireTopic(topics, id).archivedAt !== null) throw new HttpError(409, '主题已归档');
        }
        const ids = topics.scopeIds(id ?? '', scope).filter((key) => topics.get(key)?.archivedAt === null);
        return { cleared: delivery.clearOwnerUnread(new Set(ids)) };
      },
    }));

    ctx.effect(entry.op({
      name: 'channel.read', about: '推进机主的频道已读位置，或只把指定的收件箱消息标为已读。',
      input: object({ id: topicId, messageId: { type: ['string', 'array', 'null'], items: { type: 'string' }, description: '消息编号或编号列表，空值推进普通频道游标' } }, ['id']), scope: 'topic', http: ['POST', '/api/topics/:id/read'], archived: true,
      run({ id, messageId }) {
        requireTopic(topics, id);
        if (messageId == null) {
          delivery.advanceOwnerCursor(id);
          return;
        }
        const ids = Array.isArray(messageId) ? [...new Set(messageId)] : [messageId];
        if (!ids.length) return;
        const visible = messages.forMember(OWNER_ID);
        for (const mid of ids) {
          if (visible.get(mid)?.topicId !== id) throw new HttpError(404, '这个主题里没有这条消息');
        }
        a2a.markRead(id, OWNER_ID, ids);
      },
    }));

    // The update event also fires when a message touches the topic, before send has recorded its depth.
    delivery.startWatchers();
  },
};
