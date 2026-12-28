import { address, HttpError, newId, Phase } from 'hostlet/sdk';
import type { Ctx, Member, Topic } from 'hostlet/sdk';

type Comment = { id: string; by: string; role: Member['kind']; body: string; request?: string };
/** A card as the follow-up sees it. `asks` are the requests sent from it that someone still has to read. */
type Discussion = { id: string; resource: string; entries: Comment[]; asks?: string[] };
type State = 'pending' | 'running' | 'failed' | 'unwritten' | 'unreached';
type Attempt = { status: State; messageId?: string; turnId?: string; error?: string };
const statusOrder: State[] = ['running', 'pending', 'failed', 'unwritten', 'unreached'];
/** How the plugin's own records are read and kept: the card is the only place a request id is saved. */
type Cards = { read(topicId: string, id: string): Discussion | undefined; keepAsks(topicId: string, id: string, asks: string[]): void };

/**
 * Asking members about an annotation card is an ordinary message to them that links back to the card. Whether a
 * request waits, runs or failed is read from the channel each time: its receipt, the turn holding it, the last turn
 * it was handed to. The card saves only the ids of requests still waiting. What nothing records (a turn ended
 * without a writeback, a chosen member was not reached) is shown until the next ask or a reload.
 */
export function annotationFollowups(ctx: Ctx, publish: (topicId?: string, cardIds?: string[]) => void, cards: Cards) {
  const a2a = ctx.get('a2a'), members = ctx.get('members'), config = ctx.get('config'), messages = ctx.get('messages');
  const asked = new Map<string, { topicId: string; asks: readonly string[] }>();
  const noted = new Map<string, Map<string, Attempt>>();
  const name = (id: string) => members.get(id)?.name || id;

  function candidates(topic: Topic) {
    const options = topic.archivedAt === null
      ? members.list().filter((member) => members.canReceive(member.id) && a2a.worksIn(topic.id, member.id))
        .map(({ id }) => id)
      : [];
    const eligible = new Set(options);
    if (options.length <= 1) return { options, eligible, fallback: options[0] };
    // The topic's routing, as an unnamed message from the owner would go: its fixed member, else whom the owner talked to.
    const fixed = topic.routing?.mode === 'fix' ? topic.routing.target : undefined;
    if (fixed && eligible.has(fixed)) return { options, eligible, fallback: fixed };
    for (const id of a2a.recentContacts(topic.id)) {
      if (eligible.has(id)) return { options, eligible, fallback: id };
    }
    const fallback = [config.get<string>('settings', 'a2a.defaultMember')]
      .find((id): id is string => !!id && eligible.has(id));
    return { options, eligible, fallback };
  }
  const defaultTarget = (entries: Comment[], { eligible, fallback }: ReturnType<typeof candidates>) =>
    entries.findLast(({ by, role }) => role === 'agent' && eligible.has(by))?.by ?? fallback;

  /** Who still has to read each of the card's requests. */
  const waiting = (topicId: string, asks: readonly string[] = []) => {
    const open = new Map<string, string>();
    if (!asks.length) return open;
    for (const { messageId, memberId } of a2a.pending({ topicId })) if (asks.includes(messageId)) open.set(memberId, messageId);
    return open;
  };
  const openAsks = (topicId: string, asks: readonly string[] = []) => {
    const open = new Set(waiting(topicId, asks).values());
    return asks.filter((id) => open.has(id));
  };
  const holding = (topicId: string, memberId: string, messageId: string) =>
    a2a.live(topicId).find((turn) => turn.memberId === memberId && turn.delivered.includes(messageId));
  /** The last attempt handed this waiting request, when it failed: a retry continues that reply. */
  const failedTurn = (topicId: string, memberId: string, messageId: string) => a2a.failedAttempt(topicId, memberId, messageId);
  const note = (cardId: string, memberId: string, attempt?: Attempt) => {
    const attempts = noted.get(cardId) ?? new Map<string, Attempt>();
    if (attempt) attempts.set(memberId, attempt);
    else attempts.delete(memberId);
    if (attempts.size) noted.set(cardId, attempts);
    else noted.delete(cardId);
  };
  /** Keep on the card only the requests someone still has to read. */
  const prune = (topicId: string, card: Discussion) => {
    const open = openAsks(topicId, card.asks);
    if (open.length !== (card.asks?.length ?? 0)) cards.keepAsks(topicId, card.id, open);
  };

  /** The plugin tells which cards have requests out whenever one is saved (a new request is not waiting yet then). */
  const track = (topicId: string, card: Discussion) => {
    if (card.asks?.length) asked.set(card.id, { topicId, asks: card.asks });
    else asked.delete(card.id);
  };
  /** A card read from disk keeps only requests someone still has to read: a send that rolled back left none. */
  const load = (topicId: string, card: Discussion) => {
    track(topicId, card);
    prune(topicId, card);
  };
  const cardsIn = (topicId: string, holds: (asks: readonly string[]) => boolean = () => true) =>
    [...asked].filter(([, one]) => one.topicId === topicId && holds(one.asks)).map(([id]) => id);

  ctx.on('turn.started', ({ turn }) => {
    const ids = cardsIn(turn.topicId, (asks) => asks.some((id) => turn.delivered.includes(id)));
    if (ids.length) publish(turn.topicId, ids);
  });
  ctx.use({
    phase: Phase.TURN_ENDED,
    handle({ turn }) {
      const delivered = turn.trace?.delivered ?? [];
      const changed: string[] = [];
      for (const cardId of cardsIn(turn.topicId, (asks) => asks.some((id) => delivered.includes(id)))) {
        const card = cards.read(turn.topicId, cardId);
        const messageId = card?.asks?.find((id) => delivered.includes(id));
        if (!card || !messageId) continue;
        // A writeback settles its request outside the turn; one the turn itself took (its reply, a claim) was not written.
        note(cardId, turn.memberId, turn.status === 'completed' && turn.trace?.read.includes(messageId)
          ? { status: 'unwritten', messageId, turnId: turn.id } : undefined);
        prune(turn.topicId, card);
        changed.push(cardId);
      }
      if (changed.length) publish(turn.topicId, changed);
    },
    get: () => ({
      title: '根据成员回合结果更新批注交办卡的送达与执行状态',
      when: '存在待跟进的批注交办时',
    }),
  });
  /* A waiting request settles when its member reads it, which moves the topic's channel. */
  ctx.on('channel.updated', ({ topicId }) => {
    const ids = cardsIn(topicId);
    if (ids.length) publish(topicId, ids);
  });
  /* A deleted request is no longer asked: it can no longer be answered from the card. */
  ctx.on('message.deleted', ({ topicId, id }) => {
    for (const cardId of cardsIn(topicId, (asks) => asks.includes(id))) {
      const card = cards.read(topicId, cardId);
      if (card) cards.keepAsks(topicId, cardId, (card.asks ?? []).filter((one) => one !== id));
    }
  });
  ctx.on('topic.purged', ({ topicIds }) => {
    for (const [id, one] of asked) if (topicIds.includes(one.topicId)) { asked.delete(id); noted.delete(id); }
  });

  /** The card's follow-ups as one reader sees them: a request or turn the reader cannot open is not pointed at. */
  function present(topicId: string, card: Discussion, viewer: string) {
    const shown = new Map<string, Attempt>();
    for (const [memberId, messageId] of waiting(topicId, card.asks)) {
      const turn = holding(topicId, memberId, messageId);
      const failed = turn ? undefined : failedTurn(topicId, memberId, messageId);
      shown.set(memberId, turn ? { status: 'running', messageId, turnId: turn.turnId }
        : failed ? { status: 'failed', messageId, turnId: failed.id, ...(failed.error ? { error: failed.error } : {}) }
        : { status: 'pending', messageId });
    }
    for (const [memberId, attempt] of noted.get(card.id) ?? []) if (!shown.has(memberId)) shown.set(memberId, attempt);
    if (!shown.size) return;
    const history = messages.forMember(viewer);
    // A reader who cannot open the request is told its state, not which turn ran it nor what went wrong there.
    const targets = [...shown].map(([memberId, { status, messageId, turnId, error }]) => {
      const readable = !!messageId && !!history.get(messageId);
      return { memberId, status, ...(readable && turnId ? { turnId } : {}), ...(readable && error ? { error } : {}) };
    });
    return { status: statusOrder.find((status) => targets.some((target) => target.status === status)), targets };
  }

  /**
   * Ask members about the card. A member whose request failed gets it again on the same reply; one still holding a
   * request is not asked twice. `save` stores the card's request ids with the message; it runs inside the send, so
   * a failure leaves neither. Reaching nobody is the caller's error.
   */
  function ask(topic: Topic, card: Discussion & { title: string }, actor: Member, to: string[] | undefined, save: (asks: string[]) => void) {
    const available = candidates(topic);
    const chosen = to === undefined ? defaultTarget(card.entries, available) : undefined;
    const targets = to === undefined ? (chosen ? [chosen] : []) : [...new Set(to)];
    if (!targets.length) throw new HttpError(400, '没有可追问的成员');
    const unavailable = targets.filter((id) => !available.eligible.has(id));
    if (unavailable.length) throw new HttpError(400, '当前主题无法追问：' + unavailable.map(name).join('、'));
    const open = waiting(topic.id, card.asks);
    const retry = targets.flatMap((id) => {
      const messageId = open.get(id);
      if (!messageId) return [];
      const failed = holding(topic.id, id, messageId) ? undefined : failedTurn(topic.id, id, messageId);
      if (!failed) throw new HttpError(409, '这张批注已有发给该成员的追问');
      return [{ ...failed, memberId: id }];
    });
    for (const failed of retry) a2a.retry(topic.id, failed.replyId, failed.id);
    const fresh = targets.filter((id) => !open.has(id));
    if (fresh.length) {
      const request = newId('msg');
      // The console opens the document on this one card. The link names the card only; its passage stays on the card.
      const source = encodeURIComponent(JSON.stringify({ resource: card.resource, locator: { annotation: card.id } }))
        .replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16));
      const content = [
        `批注追问 · ${card.title}`,
        `[打开这条批注](#${address.topic(topic.id)}?source=${source})　批注编号 ${card.id} · request: ${request}`,
        `请用 annotations.read 读这张批注的全文。写回用 annotations.append，或用 annotations.edit_entry 订正指定条目，都带上 request: ${request}。写回即结清这条追问，本轮其他事项照常处理。`,
      ].join('\n\n');
      let sent: ReturnType<typeof a2a.send>;
      try {
        sent = a2a.send({ id: request, topicId: topic.id, from: { kind: 'member', id: actor.id }, targets: fresh, requireRecipient: true, content },
          { recordChange: () => save([...openAsks(topic.id, card.asks), request]) });
      } catch (error) {
        // The card may already hold the id of the request that rolled back.
        const saved = cards.read(topic.id, card.id);
        if (saved) prune(topic.id, saved);
        throw error;
      }
      for (const id of fresh) note(card.id, id, sent.targets.includes(id) ? undefined : { status: 'unreached' });
    }
    for (const failed of retry) note(card.id, failed.memberId);
    publish(topic.id, [card.id]);
  }

  /** A writeback that names its request must answer one this card sent, still waiting, in the writer's turn holding it. */
  function claim(topicId: string, card: Discussion, memberId: string, request: string) {
    if (!(card.asks ?? []).includes(request)) throw new HttpError(409, '这条追问不属于这张批注');
    if (!a2a.pending({ topicId, memberId }).some(({ messageId }) => messageId === request)) throw new HttpError(409, '这条追问已结清');
    const turn = a2a.live(topicId).find((one) => one.memberId === memberId && one.unclaimed.includes(request));
    if (!turn) throw new HttpError(409, '这条追问不在你当前这一轮里');
    return turn.turnId;
  }
  /** After its writeback is saved: settle exactly that request for the writer. Returns the requests still waiting. */
  function answered(topicId: string, card: Discussion, memberId: string, request: string) {
    a2a.markRead(topicId, memberId, request);
    note(card.id, memberId);
    return openAsks(topicId, card.asks);
  }
  const remove = (id: string) => { asked.delete(id); noted.delete(id); };
  return { ask, candidates, defaultTarget, present, claim, answered, track, load, remove };
}
