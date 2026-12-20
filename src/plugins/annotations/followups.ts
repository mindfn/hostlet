import { errorText, HttpError } from 'hostlet/sdk';
import type { Ctx, LiveTurn, Member, Topic } from 'hostlet/sdk';

type Comment = { id: string; by: string; role: Member['kind']; body: string };
type Discussion = { id: string; title: string; resource: string; excerpt: string; entries: Comment[] };
type State = 'pending' | 'running' | 'failed' | 'unwritten';
type Attempt = {
  status: State; messageId?: string; turnId?: string; error?: string;
};
type Delivery = { topicId: string; attempts: Map<string, Attempt> };
const statusOrder: State[] = ['running', 'pending', 'failed', 'unwritten'];
const active = (attempt: Attempt | undefined) => attempt?.status === 'pending' || attempt?.status === 'running';

export function annotationFollowups(ctx: Ctx, publish: (topicId?: string, cardIds?: string[]) => void) {
  const a2a = ctx.get('a2a'), members = ctx.get('members'), config = ctx.get('config');
  const deliveries = new Map<string, Delivery>();
  const name = (id: string) => members.get(id)?.name || id;

  function candidates(topic: Topic) {
    const options = topic.archivedAt === null
      ? members.list().filter((member) => members.canReceive(member.id) && a2a.worksIn(topic.id, member.id))
        .map(({ id }) => id)
      : [];
    const eligible = new Set(options);
    if (options.length <= 1) return { options, eligible, fallback: options[0] };
    for (const id of a2a.recentContacts(topic.id)) {
      if (eligible.has(id)) return { options, eligible, fallback: id };
    }
    const fallback = [topic.defaultMember, config.get<string>('settings', 'a2a.defaultMember')]
      .find((id): id is string => !!id && eligible.has(id));
    return { options, eligible, fallback };
  }
  const defaultTarget = (entries: Comment[], { eligible, fallback }: ReturnType<typeof candidates>) =>
    entries.findLast(({ by, role }) => role === 'agent' && eligible.has(by))?.by ?? fallback;

  function forInputs(topicId: string, memberId: string, ids: string[], update: (attempt: Attempt) => Attempt) {
    const changed: string[] = [];
    for (const [cardId, { topicId: owner, attempts }] of deliveries) {
      if (owner !== topicId) continue;
      const attempt = attempts.get(memberId);
      if (!attempt?.messageId || !ids.includes(attempt.messageId)) continue;
      attempts.set(memberId, update(attempt));
      changed.push(cardId);
    }
    if (changed.length) publish(topicId, changed);
  }
  const running = (attempt: Attempt, turn: LiveTurn): Attempt =>
    ({ status: 'running', messageId: attempt.messageId, turnId: turn.turnId });

  ctx.on('turn.started', ({ turn }) => {
    forInputs(turn.topicId, turn.memberId, turn.delivered, (attempt) => running(attempt, turn));
  });
  ctx.on('turn.ended', ({ turn, message }) => {
    if (!deliveries.size) return;
    const evidence = turn.trace;
    const settled = new Set([...(evidence?.read ?? []), ...(message?.read ?? [])]);
    const waiting = new Set(a2a.pending({ topicId: turn.topicId, memberId: turn.memberId }).map(({ messageId }) => messageId));
    // The card reports a failed attempt even when its addressed input is still outstanding.
    forInputs(turn.topicId, turn.memberId, [...new Set([...(evidence?.delivered ?? []), ...settled])], ({ messageId }) => {
      if (evidence?.deferred.includes(messageId!) || (turn.status === 'completed' && (!settled.has(messageId!) || waiting.has(messageId!)))) {
        return { status: 'pending', messageId };
      }
      return {
        status: turn.status === 'completed' ? 'unwritten' : 'failed',
        messageId, turnId: turn.id,
        ...(turn.error ? { error: turn.error } : {}),
      };
    });
  });
  /* A pending input settles when its member reads it, which moves the topic's channel. */
  ctx.on('channel.updated', ({ topicId }) => {
    const waiting = [...deliveries].filter(([, delivery]) => delivery.topicId === topicId &&
      [...delivery.attempts.values()].some(({ status }) => status === 'pending')).map(([id]) => id);
    if (waiting.length) publish(topicId, waiting);
  });
  ctx.on('topic.purged', ({ topicIds }) => {
    for (const [id, delivery] of deliveries) if (topicIds.includes(delivery.topicId)) deliveries.delete(id);
  });

  function present(topicId: string, id: string) {
    const delivery = deliveries.get(id);
    if (!delivery) return;
    const live = [...delivery.attempts.values()].some(({ status }) => status === 'pending') ? a2a.live(topicId) : [];
    const targets = [...delivery.attempts].map(([memberId, attempt]) => {
      // An appendable client can take this input in an already running shadow turn.
      const input = attempt.messageId;
      const turn = attempt.status === 'pending' && input && live.find((one) => one.memberId === memberId && one.delivered.includes(input));
      const { messageId: _input, ...state } = turn ? running(attempt, turn) : attempt;
      return { memberId, ...state };
    });
    return { status: statusOrder.find((status) => targets.some((target) => target.status === status)), targets };
  }

  function ask(topic: Topic, card: Discussion, actor: Member, to?: string[]) {
    const available = candidates(topic);
    const chosen = to === undefined ? defaultTarget(card.entries, available) : undefined;
    const targets = to === undefined ? (chosen ? [chosen] : []) : [...new Set(to)];
    if (!targets.length) throw new HttpError(400, '没有可追问的成员');
    const unavailable = targets.filter((id) => !available.eligible.has(id));
    if (unavailable.length) throw new HttpError(400, '当前主题无法追问：' + unavailable.map(name).join('、'));
    const delivery = deliveries.get(card.id) ?? { topicId: topic.id, attempts: new Map<string, Attempt>() };
    if (targets.some((id) => active(delivery.attempts.get(id)))) throw new HttpError(409, '这张批注已有发给该成员的追问');
    const fresh: string[] = [];
    for (const id of targets) {
      const attempt = delivery.attempts.get(id);
      if (attempt?.status !== 'failed' || !attempt.turnId || !attempt.messageId ||
          !a2a.pending({ topicId: topic.id, memberId: id }).some(({ messageId }) => messageId === attempt.messageId)) {
        fresh.push(id);
        continue;
      }
      const previous = a2a.turns(topic.id, { turnId: attempt.turnId, summary: true })[0];
      if (!previous) throw new HttpError(409, '找不到上次追问的回合');
      const result = a2a.retry(topic.id, previous.replyId, previous.id);
      if ('queued' in result) delivery.attempts.set(id, { status: 'pending', messageId: attempt.messageId });
    }
    if (!fresh.length) return publish(topic.id, [card.id]);
    const content = [
      `批注追问 · ${card.title}`,
      `资源 ${card.resource}\n批注编号 ${card.id}\n原文摘录：${card.excerpt}`,
      ...card.entries.map(({ id, by, body }) => `[${id}] ${name(by)}\n${body}`),
      '请在本主题用 annotations.append 写回这张批注卡，或调用 annotations.edit_entry 订正指定编号的条目。写回后以 NO_REPLY 结束。',
    ].join('\n\n');
    try {
      const { message } = a2a.send({
        topicId: topic.id, from: { kind: 'member', id: actor.id }, targets: fresh, visibility: 'shadow', content,
      });
      const live = a2a.live(topic.id);
      for (const id of fresh) {
        const turn = live.find((one) => one.memberId === id && one.delivered.includes(message.id));
        const attempt: Attempt = { status: 'pending', messageId: message.id };
        delivery.attempts.set(id, turn ? running(attempt, turn) : attempt);
      }
    } catch (error) {
      for (const id of fresh) delivery.attempts.set(id, { status: 'failed', error: errorText(error) });
    }
    deliveries.set(card.id, delivery);
    publish(topic.id, [card.id]);
  }
  function wrote(id: string, actor: Member) {
    const delivery = deliveries.get(id);
    if (delivery?.attempts.delete(actor.id) && !delivery.attempts.size) deliveries.delete(id);
  }
  return { ask, candidates, defaultTarget, present, wrote, remove: (id: string) => deliveries.delete(id) };
}
