import { address, errorText, HttpError, newId } from 'hostlet/sdk';
import type { Ctx, Member, Topic } from 'hostlet/sdk';

type Comment = { id: string; by: string; role: Member['kind']; body: string; request?: string };
/** A card as the follow-up sees it. `asks` are the request messages sent from it, the only follow-up state it saves. */
type Discussion = { id: string; resource: string; locator?: object; entries: Comment[]; asks?: string[] };
type State = 'pending' | 'running' | 'failed' | 'unwritten' | 'unreached';
type Attempt = { status: State; messageId?: string; turnId?: string; error?: string };
const statusOrder: State[] = ['running', 'pending', 'failed', 'unwritten', 'unreached'];

/**
 * Asking members about an annotation card is an ordinary message to them that links back to the card. Whether an ask
 * waits or runs is read from the channel (the request's receipt, the turn holding it). What only the last turn could
 * tell (it failed, it ended without writing back, a chosen member was not reached) is kept here until the next ask.
 */
export function annotationFollowups(ctx: Ctx, publish: (topicId?: string, cardIds?: string[]) => void) {
  const a2a = ctx.get('a2a'), members = ctx.get('members'), config = ctx.get('config'), messages = ctx.get('messages');
  const outcomes = new Map<string, { topicId: string; attempts: Map<string, Attempt> }>();
  const asked = new Map<string, { topicId: string; asks: readonly string[] }>();
  /** Requests a writeback answered, until the turn that wrote it ends. */
  const written = new Set<string>();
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

  /** Who still has to read each of the card's requests. */
  const waiting = (topicId: string, asks: readonly string[]) => {
    const open = new Map<string, string>();
    if (!asks.length) return open;
    for (const { messageId, memberId } of a2a.pending({ topicId })) if (asks.includes(messageId)) open.set(memberId, messageId);
    return open;
  };
  /** The requests that someone still has to read; the rest are not kept on the card. */
  const openAsks = (topicId: string, asks: readonly string[] = []) => {
    const open = new Set(waiting(topicId, asks).values());
    return asks.filter((id) => open.has(id));
  };
  /** The plugin tells which cards have asks out, when they load and whenever one is saved. */
  const track = (topicId: string, card: Discussion) => {
    if (card.asks?.length) asked.set(card.id, { topicId, asks: card.asks });
    else asked.delete(card.id);
  };

  ctx.on('turn.started', ({ turn }) => {
    const cards = [...asked].filter(([, one]) => one.topicId === turn.topicId && one.asks.some((id) => turn.delivered.includes(id)));
    if (cards.length) publish(turn.topicId, cards.map(([id]) => id));
  });
  ctx.on('turn.ended', ({ turn }) => {
    const delivered = turn.trace?.delivered ?? [];
    const changed: string[] = [];
    for (const [cardId, { topicId, asks }] of asked) {
      if (topicId !== turn.topicId) continue;
      const messageId = asks.find((id) => delivered.includes(id));
      if (!messageId) continue;
      const stillWaiting = waiting(topicId, [messageId]).get(turn.memberId) === messageId;
      const wrote = written.delete(messageId + '\0' + turn.memberId);
      const outcome = outcomes.get(cardId) ?? { topicId, attempts: new Map<string, Attempt>() };
      if (wrote) {
        outcome.attempts.delete(turn.memberId);
      } else if (turn.status !== 'completed' && stillWaiting) {
        outcome.attempts.set(turn.memberId, { status: 'failed', messageId, turnId: turn.id, ...(turn.error ? { error: turn.error } : {}) });
      } else if (turn.status === 'completed' && !stillWaiting) {
        // The turn settled the request without a writeback that names it.
        outcome.attempts.set(turn.memberId, { status: 'unwritten', messageId, turnId: turn.id });
      } else {
        outcome.attempts.delete(turn.memberId);
      }
      if (outcome.attempts.size) outcomes.set(cardId, outcome);
      else outcomes.delete(cardId);
      changed.push(cardId);
    }
    if (changed.length) publish(turn.topicId, changed);
  });
  /* A waiting request settles when its member reads it, which moves the topic's channel. */
  ctx.on('channel.updated', ({ topicId }) => {
    const cards = [...asked].filter(([, one]) => one.topicId === topicId).map(([id]) => id);
    if (cards.length) publish(topicId, cards);
  });
  ctx.on('topic.purged', ({ topicIds }) => {
    for (const map of [outcomes, asked]) for (const [id, one] of map) if (topicIds.includes(one.topicId)) map.delete(id);
  });

  /** The card's follow-ups as one reader sees them: a request or turn the reader cannot open is not pointed at. */
  function present(topicId: string, card: Discussion, viewer: string) {
    const shown = new Map(outcomes.get(card.id)?.attempts);
    const open = waiting(topicId, card.asks ?? []);
    const live = open.size ? a2a.live(topicId) : [];
    for (const [memberId, messageId] of open) {
      const turn = live.find((one) => one.memberId === memberId && one.delivered.includes(messageId));
      if (turn) shown.set(memberId, { status: 'running', messageId, turnId: turn.turnId });
      else if (shown.get(memberId)?.messageId !== messageId || shown.get(memberId)?.status !== 'failed') shown.set(memberId, { status: 'pending', messageId });
    }
    if (!shown.size) return;
    const history = messages.forMember(viewer);
    const targets = [...shown].map(([memberId, { status, messageId, turnId, error }]) => ({
      memberId, status, ...(turnId && messageId && history.get(messageId) ? { turnId } : {}), ...(error ? { error } : {}),
    }));
    return { status: statusOrder.find((status) => targets.some((target) => target.status === status)), targets };
  }

  /**
   * Ask members about the card. `save` stores the card's request ids with the message; it runs inside the send, so a
   * failure leaves neither the message nor the id.
   */
  function ask(topic: Topic, card: Discussion & { title: string }, actor: Member, to: string[] | undefined, save: (asks: string[]) => void) {
    const available = candidates(topic);
    const chosen = to === undefined ? defaultTarget(card.entries, available) : undefined;
    const targets = to === undefined ? (chosen ? [chosen] : []) : [...new Set(to)];
    if (!targets.length) throw new HttpError(400, '没有可追问的成员');
    const unavailable = targets.filter((id) => !available.eligible.has(id));
    if (unavailable.length) throw new HttpError(400, '当前主题无法追问：' + unavailable.map(name).join('、'));
    const open = waiting(topic.id, card.asks ?? []);
    const outcome = outcomes.get(card.id) ?? { topicId: topic.id, attempts: new Map<string, Attempt>() };
    const fresh: string[] = [];
    for (const id of targets) {
      const messageId = open.get(id);
      if (!messageId) { fresh.push(id); continue; }
      const attempt = outcome.attempts.get(id);
      if (attempt?.status !== 'failed' || attempt.messageId !== messageId || !attempt.turnId) {
        throw new HttpError(409, '这张批注已有发给该成员的追问');
      }
      const previous = a2a.turns(topic.id, { turnId: attempt.turnId, summary: true })[0];
      if (!previous) throw new HttpError(409, '找不到上次追问的回合');
      const result = a2a.retry(topic.id, previous.replyId, previous.id);
      if ('queued' in result) outcome.attempts.delete(id);
    }
    if (fresh.length) {
      const request = newId('msg');
      // The console opens the document at the annotated passage in the topic (the same address a selection quote uses).
      const source = encodeURIComponent(JSON.stringify({ resource: card.resource, ...(card.locator ? { locator: card.locator } : {}) }))
        .replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16));
      const link = `#${address.topic(topic.id)}?source=${source}`;
      const content = [
        `批注追问 · ${card.title}`,
        `[打开这条批注](${link})　资源 ${card.resource} · 批注编号 ${card.id} · request: ${request}`,
        `请用 annotations.read 读这张批注的全文。写回用 annotations.append，或用 annotations.edit_entry 订正指定条目，都带上 request: ${request}。写回即结清这条追问，本轮其他事项照常处理。`,
      ].join('\n\n');
      try {
        const sent = a2a.send({ id: request, topicId: topic.id, from: { kind: 'member', id: actor.id }, targets: fresh, requireRecipient: true, content },
          { recordChange: () => save([...openAsks(topic.id, card.asks), request]) });
        for (const id of fresh) {
          if (sent.targets.includes(id)) outcome.attempts.delete(id);
          else outcome.attempts.set(id, { status: 'unreached' });
        }
      } catch (error) {
        for (const id of fresh) outcome.attempts.set(id, { status: 'failed', error: errorText(error) });
      }
    }
    if (outcome.attempts.size) outcomes.set(card.id, outcome);
    else outcomes.delete(card.id);
    publish(topic.id, [card.id]);
  }

  /** A writeback that names its request must be answering one this card sent, in the writer's turn that holds it. */
  function claim(topicId: string, card: Discussion, memberId: string, request: string) {
    if (!(card.asks ?? []).includes(request)) throw new HttpError(409, '这条追问不属于这张批注');
    const turn = a2a.live(topicId).find((one) => one.memberId === memberId && one.unclaimed.includes(request));
    if (!turn) throw new HttpError(409, '这条追问已结清，或不在你当前这一轮里');
    return turn.turnId;
  }
  /** After its writeback is saved: settle exactly that request for the writer. Returns the requests still open. */
  function answered(topicId: string, card: Discussion, memberId: string, request: string) {
    written.add(request + '\0' + memberId);
    a2a.markRead(topicId, memberId, request);
    const outcome = outcomes.get(card.id);
    if (outcome?.attempts.get(memberId)?.messageId === request && outcome.attempts.delete(memberId) && !outcome.attempts.size) outcomes.delete(card.id);
    return openAsks(topicId, card.asks);
  }
  const remove = (id: string) => { outcomes.delete(id); asked.delete(id); };
  return { ask, candidates, defaultTarget, present, claim, answered, track, remove, openAsks };
}
