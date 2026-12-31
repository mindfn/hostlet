/** Delivery: who is woken, what they are given, where replies go. Owns the addressed queue, cursors, depth,
 * result waits, retry queue, prompt composition and the send path. Turn execution lives in a2a-kernel.ts; this
 * module never touches turn tables or instance dispatch primitives. */
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { removePathSync } from '#platform';
import type { Ctx } from '../runtime/runtime.ts';
import { EMPTY_PARTS, Phase, type PromptPart } from '../sdk/hooks.ts';
import { ANCHOR_PREVIEW, deliveryWindow } from './a2a-window.ts';
import { deliveryWaits } from './a2a-waits.ts';
import { address, elsewhere } from './address.ts';
import { MAX_ATTACHMENT_BYTES } from './attachments.ts';
import { blockedHandoffs } from './blocked-handoffs.ts';
import { configOwnership } from './config.ts';
import { ArgsError, HttpError, invokeChannelSend, type Caller } from './entry.ts';
import { ljoin, ltext } from './i18n.ts';
import { admittedTo, OWNER_ID, resolveParticipant, type Participant, type ExternalChannelHandler } from './members.ts';
import { findMentions, stripMentionMarks } from './mentions.ts';
import { messageGist, narrowVisibility, relayBrief, visibleInTurn, visibleTo, withDeletedRefs } from './messages.ts';
import { cleanExternalText, cleanIncomingParts, isStepPart, withExcerpts } from './parts.ts';
import { requireHere, topicOwnership } from './topics.ts';
import { fixedMember, TOPIC_TARGET } from './types.ts';
import type { Member, Message, Part, Sender, SessionRefresh, Topic } from './types.ts';
import { errorText, log, newId } from './util.ts';
import type { TurnKernel } from './a2a-kernel.ts';
import type {
  A2A, DeliveryGrant, InterruptedTurn, LiveTurn, MessageReceiver, NewTopicSend, OpenTurnOptions, PostInput, PostResult,
  PreparedInput, PriorAttempt, QueuedRetry, Receipt, RecipientTopic, RecoveryNotice, RetryMode, RetryRequest, Row, RunningTurn, SendInput, SendOptions,
  StalledInput, TurnContextInput, TurnContinuation, TurnFailureTakeOver, TurnKernelHooks, TurnRecord, Unread,
} from './a2a-types.ts';
import { createTurnContext, floorExcerpt, floorOf, opensFloor, pairKey, sameVisibility } from './a2a-types.ts';

export type DeliveryModule = ReturnType<typeof createDeliveryModule>;

export const createDeliveryModule = (ctx: Ctx, kernel: TurnKernel) => {
  const store = ctx.get('store');
  const { db } = store;
  const config = configOwnership(ctx.get('config'));
  const members = ctx.get('members');
  const topics = ctx.get('topics');
  const messages = ctx.get('messages');
  const instances = ctx.get('instances');
  const notices = ctx.get('notices');
  db.exec(`
    CREATE TABLE IF NOT EXISTS a2a_sent (message_id TEXT PRIMARY KEY, depth INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS a2a_cursors (
      topic_id TEXT NOT NULL, member_id TEXT NOT NULL, seq INTEGER NOT NULL, PRIMARY KEY (topic_id, member_id)
    );
    CREATE TABLE IF NOT EXISTS a2a_addressed (
      topic_id TEXT NOT NULL, message_id TEXT NOT NULL, member_id TEXT NOT NULL, seq INTEGER NOT NULL, read_at INTEGER, delivery_error TEXT,
      PRIMARY KEY (message_id, member_id)
    );
    CREATE INDEX IF NOT EXISTS a2a_addressed_unread ON a2a_addressed (member_id, topic_id) WHERE read_at IS NULL;
    CREATE INDEX IF NOT EXISTS a2a_addressed_topic_unread ON a2a_addressed (topic_id, seq) WHERE read_at IS NULL;
    CREATE TABLE IF NOT EXISTS a2a_delivery_grants (
      credential TEXT PRIMARY KEY, topic_id TEXT NOT NULL, message_id TEXT NOT NULL,
      member_id TEXT NOT NULL, reply_id TEXT NOT NULL, UNIQUE (message_id, member_id)
    );
    CREATE TABLE IF NOT EXISTS a2a_retries (
      reply_id TEXT PRIMARY KEY, topic_id TEXT NOT NULL, member_id TEXT NOT NULL, turn_id TEXT NOT NULL, queued_at INTEGER NOT NULL
    );
  `);
  const key = pairKey;
  const interrupted = new Map<string, { turn: TurnRecord; notice?: (turn: InterruptedTurn) => RecoveryNotice }>();
  const retryQueue = new Map<string, RetryRequest[]>();
  const continuations = new Set<TurnContinuation>();
  const insertRetryRow = db.prepare('INSERT INTO a2a_retries (reply_id, topic_id, member_id, turn_id, queued_at) VALUES (?, ?, ?, ?, ?)');
  const deleteRetryRow = db.prepare('DELETE FROM a2a_retries WHERE reply_id = ?');

  /** How many hand-overs from member to member led to a message (0 for what a person or a plugin said). */
  const depthOf = (messageId: string) =>
    ((db.prepare('SELECT depth FROM a2a_sent WHERE message_id = ?').get(messageId) as Row | undefined)?.depth as number | undefined) ?? 0;
  const setDepth = (messageId: string, depth: number) => {
    if (depth > 0) db.prepare('INSERT OR REPLACE INTO a2a_sent (message_id, depth) VALUES (?, ?)').run(messageId, depth);
  };
  const selectCursor = db.prepare('SELECT seq FROM a2a_cursors WHERE topic_id = ? AND member_id = ?');
  const selectCursors = db.prepare('SELECT topic_id, seq FROM a2a_cursors WHERE member_id = ?');
  const cursorOf = (topicId: string, memberId: string) =>
    (selectCursor.get(topicId, memberId) as { seq: number } | undefined)?.seq ?? 0;
  const positions = (rows: { topic_id: string; seq: number }[]) => new Map(rows.map(({ topic_id, seq }) => [topic_id, seq]));
  const selectSomeCursors = db.prepare('SELECT topic_id, seq FROM a2a_cursors WHERE member_id = ? AND topic_id IN (SELECT value FROM json_each(?))');
  const cursorsOf = (memberId: string, ids?: ReadonlySet<string>) => positions(
    (ids ? selectSomeCursors.all(memberId, JSON.stringify([...ids])) : selectCursors.all(memberId)) as { topic_id: string; seq: number }[]);
  const unreadCounts = (memberId: string, ids?: ReadonlySet<string>) => messages.countsAfter(cursorsOf(memberId, ids), memberId, ids);
  const seedCursor = db.prepare('INSERT INTO a2a_cursors (topic_id, member_id, seq) VALUES (?, ?, ?) ON CONFLICT DO NOTHING');
  const addAddressed = db.prepare('INSERT OR IGNORE INTO a2a_addressed (topic_id, message_id, member_id, seq) VALUES (?, ?, ?, ?)');
  const advanceCursor = db.prepare(`INSERT INTO a2a_cursors (topic_id, member_id, seq) VALUES (?, ?, ?)
    ON CONFLICT(topic_id, member_id) DO UPDATE SET seq = MAX(a2a_cursors.seq, excluded.seq)`);
  const setCursor = (topicId: string, memberId: string, seq: number) => {
    advanceCursor.run(topicId, memberId, seq);
  };
  const unreadCount = (topicId: string, memberId: string) => messages.countAfter(topicId, cursorOf(topicId, memberId), memberId);
  const channelUpdated = (topicId: string) => {
    if (elsewhere(topicId)) return;   /* its messages are not here to count */
    const ownerUnread = unreadCount(topicId, OWNER_ID);
    ctx.runtime.emit('channel.updated', { topicId, ownerUnread });
    topics.status.set('unread', topicId, ownerUnread);
  };
  const queuedRetry = (request: RetryRequest, viewerId: string): QueuedRetry => {
    const active = kernel.liveSlot(request.topicId, request.memberId);
    return { ...request, waitingOnTurnId: active && visibleTo(kernel.visibilityOf(active), viewerId, members.isLocal) ? active.turnId : null };
  };
  const removeQueuedRetries = (discard: (request: RetryRequest) => boolean) => {
    const changed = new Set<string>();
    for (const [pair, queue] of retryQueue) {
      const remaining: RetryRequest[] = [];
      let removed = false;
      for (const request of queue) {
        if (!discard(request)) remaining.push(request);
        else {
          deleteRetryRow.run(request.replyId);
          removed = true;
        }
      }
      if (!removed) continue;
      changed.add(queue[0]!.topicId);
      if (remaining.length) retryQueue.set(pair, remaining);
      else retryQueue.delete(pair);
    }
    return changed;
  };

  const worksIn = (topicId: string) => {
    const topic = topics.get(topicId);
    return (id: string) => {
      const local = members.get(id);
      return local ? admittedTo(topic, local) : members.participants(topicId).some((p) => p.id === id);
    };
  };
  // Use one roster for the entire routing decision, including the explicit and implicit paths.
  const recipientsFor = (topic: RecipientTopic): Participant[] => topic.id ? members.participants(topic.id)
    : [...members.list(), ...members.people()].filter((m) => admittedTo(topic, m)).map((m) => ({ ...m, canReceive: members.canReceive(m.id) }));
  const canReceive = (rows: Participant[]) => {
    const ids = new Set(rows.filter((p) => p.canReceive).map((p) => p.id));
    return (id: string) => ids.has(id);
  };
  const canWake = (topicId: string) => {
    const topic = topics.get(topicId);
    return !!topic && !elsewhere(topic.id) && !topic.deletedAt && topic.archivedAt === null;
  };
  const isPerson = (id: string) => members.get(id)?.kind === 'person';
  const usable = (id: string | null | undefined): id is string => !!id && members.canReceive(id);
  const reconcileGlobalDefault = (): string => {
    const id = config.get<string>('settings', 'a2a.defaultMember');
    if (!id) return '';
    const previous = members.get(id);
    if (!previous?.topics && (usable(id) || (previous && !previous.adapter && members.acceptsDelivery(id)))) return id;

    const order = members.list();
    const start = order.findIndex((member) => member.id === id) + 1;
    const next = [...order.slice(start), ...order.slice(0, start)].find((member) => usable(member.id) && !member.topics);
    const nextId = next?.id ?? '';
    config.set('settings', 'a2a.defaultMember', nextId);
    const limited = !!previous?.enabled && !!previous.topics;
    const reason = limited ? `原全局默认成员「${previous.name}」现在只在部分主题里。` : previous ? `原全局默认成员「${previous.name}」已停用。` : '原全局默认成员已移除。';
    const change = next ? `已切换为「${next.name}」。` : '当前没有启用的成员，已清空全局默认。';
    const i18n = ljoin([
      previous ? ltext(limited ? 'host.notice.defaultMember.limited' : 'host.notice.defaultMember.disabled', { name: previous.name }) : ltext('host.notice.defaultMember.removed'),
      next ? ltext('host.notice.defaultMember.changedTo', { name: next.name }) : ltext('host.notice.defaultMember.cleared'),
    ], ltext('host.sep.sentence'));
    notices.add({ from: { kind: 'system', id: 'a2a' }, text: reason + change, i18n, open: 'members', key: 'a2a:default-member' });
    return nextId;
  };
  /** A hand-over adds one to the depth of the message it answers or, without a reply, the turn that sent it. */
  const handOver = (turn: LiveTurn | undefined, to: string[], replyTo?: string) => {
    const base = replyTo ? depthOf(replyTo) : (turn?.depth ?? 0);
    const depth = base + 1;
    const limit = config.get<number>('settings', 'a2a.maxDepth');
    return { depth, tooDeep: limit > 0 && depth > limit && to.some((id) => !isPerson(id)) };
  };
  const depthError = (id?: string) => new Error('接力深度已达上限，没有发出。' +
    (id ? '未送达交办已记录（' + id + '）。请接回这项工作，或说明还需要谁作决定。' : '成员之间连续交接的次数到了上限。'));
  // The turn's actual first input establishes its authority. Quoting a different old message changes depth, never authority.
  const authorityFor = (live: RunningTurn | undefined, from: string, answered?: Message) => {
    const input = (live ? kernel.firstSourceOf(live) : undefined) ?? (answered?.to.includes(from) ? answered.id : undefined);
    return handoffs.originOf(input);
  };
  const outgoingTurn = (from: Sender, fromTopic?: string, targetId?: string) => {
    const agent = from.kind === 'member' && !!members.get(from.id)?.adapter;
    const speaker = agent || (from.kind === 'member' && isPerson(from.id));
    const source = speaker && fromTopic && fromTopic !== targetId ? topics.get(fromTopic) : undefined;
    if (source?.archivedAt != null) throw new HttpError(409, '主题已归档');
    const room = fromTopic ?? targetId;
    const live = agent && room ? kernel.liveSlot(room, from.id) : undefined;
    return { agent, source, live };
  };

  /** A running turn is handed these too; `read` are the ones its default reply takes. */
  const handTo = (live: RunningTurn, ids: string[], read: readonly string[]) => {
    kernel.recordDelivered(live, ids, read, ids.map((id) => depthOf(id)));
  };

  const namedIn = (rows: Participant[], content: string, by: Sender, onUnknown: (name: string) => void = (name) => {
    throw new HttpError(400, '无法投递，当前主题没有这个点名：' + name);
  }) => {
    const person = by.kind === 'member' && isPerson(by.id);
    // Known but unavailable local names still take precedence and must not fall back to a fixed target.
    const handles = [...members.list(), ...members.people(), ...rows.filter((m) => m.kind === 'external')]
      .flatMap((m) => m.handle ? [{ memberId: m.id, handle: m.handle.toLowerCase() }] : []);
    return findMentions(content, handles, { markedOnly: person, onUnknown }).filter((id) => id !== by.id);
  };

  function* recentContacts(topicId: string): Iterable<string> {
    // Only what the owner said moves this. Both local agents and external participants can be contacts.
    const seen = new Set<string>();
    for (const { id: messageId, to } of messages.recentBySenders(topicId, [OWNER_ID])) {
      for (const id of to) {
        if (seen.has(id) || isPerson(id)) continue;
        if (members.get(id)?.kind === 'agent' && kernel.dismissedInput(topicId, id, messageId)) continue;
        seen.add(id);
        yield id;
      }
    }
  }

  /**
   * Resolve a participant's mentions, reply and the topic's routing in that order. An incoming connector cannot answer
   * itself. `channel`: the topic is fixed to its channel, so an empty list is what was meant.
   */
  const conversationTargets = (topic: Topic, rows: Participant[], from: Sender, content: string, answered: Message | undefined, quoted = false): { to: string[]; note?: string; channel?: true } => {
    const receives = canReceive(rows);
    const connector = isPerson(from.id) ? undefined : from.id;
    const available = (id: string) => id !== connector && receives(id);
    const unavailable = (id: string) => {
      const member = members.get(id);
      const external = rows.find((m) => m.id === id && m.kind === 'external');
      if (external) return external.name + ' 未声明接收消息';
      if (!member) return `成员 ${id} 已移除`;
      if (!member.enabled) return `${member.name} 已停用`;
      if (!members.acceptsDelivery(id)) return `${member.name} 未声明接收消息`;
      return `${member.name} 不在这个主题的成员名单里`;
    };

    const mentioned = connector === undefined ? namedIn(rows, content, from) : [];
    let specified = mentioned;
    // The part a message carries may say who a direct reply to it goes to (the member a card was asked on behalf of).
    // A main-line quote keeps the ordinary routing.
    const answerTo = quoted ? undefined : answered?.parts.map((part) => 'answerTo' in part ? part.answerTo : undefined).find((id) => typeof id === 'string');
    if (!specified.length && answerTo && answerTo !== from.id) specified = [answerTo];
    if (!specified.length && answered?.from.kind === 'member') {
      const author = answered.from.id;
      // Only an active, display-only author yields to topic routing. A missing recipient must stay unavailable.
      const active = rows.find((p) => p.id === author);
      const readOnly = active?.kind === 'external' ? !active.canReceive
        : members.get(author)?.kind === 'plugin' && !members.acceptsDelivery(author);
      if (!readOnly) specified = author === from.id ? answered.to.filter((id) => id !== connector) : [author];
    }
    if (specified.length) {
      const to = specified.filter(available);
      if (to.length === specified.length || (!mentioned.length && to.length)) return { to };
      const reasons = specified.filter((id) => !to.includes(id)).map(unavailable).join('、');
      const note = to.length ? `${reasons}，没有投递给它。` : `${reasons}，没有投递，请从 @ 菜单选择其他成员。`;
      return { to, note };
    }

    const routing = topic.routing;
    // A connector cannot be routed to itself; what it brings in then follows the recent conversation.
    if (routing?.mode === 'fix' && routing.target !== connector) {
      if (routing.target === TOPIC_TARGET) return { to: [], channel: true };
      if (available(routing.target)) return { to: [routing.target] };
      return { to: [], note: `这个主题固定交给的 ${unavailable(routing.target)}，没有投递，请从 @ 菜单选择成员，或在主题设置里更改投递策略。` };
    }
    let previous: string | undefined;
    for (const id of recentContacts(topic.id)) {
      if (id === connector) continue;
      if (available(id)) return { to: [id] };
      if (!members.get(id)?.enabled) continue;
      previous ??= id;
    }
    const globalDefault = reconcileGlobalDefault();
    const configured = previous || globalDefault === connector ? undefined : globalDefault || undefined;
    if (configured && available(configured)) return { to: [configured] };
    if (previous) return { to: [], note: `这个主题里之前交谈的 ${unavailable(previous)}，没有投递，请从 @ 菜单选择成员。` };
    if (configured) return { to: [], note: `默认回复成员 ${unavailable(configured)}，没有投递，请从 @ 菜单选择成员或在「成员」页更换默认回复成员。` };

    const avail = rows.filter((m) => m.kind !== 'person' && available(m.id));
    if (avail.length === 1) return { to: [avail[0]!.id] };
    const note = avail.length ? '没有设置默认成员，请从 @ 菜单选择成员，或在「成员」页设置默认成员。' : '没有可投递的成员。请先添加或启用成员。';
    return { to: [], note };
  };

  const resolveTargets = (rows: Participant[], targets: string[] | undefined) =>
    targets?.map((ref) => members.resolve(ref)?.id ?? resolveParticipant(rows, ref)?.id ?? ref);
  /**
   * Single default-target chain for unnamed handoffs (cross-topic relay and plan dispatch). A fixed topic: its fixed
   * member (none when fixed to the channel) -> optional fallback (e.g. sender), never the global default. Otherwise:
   * global default -> optional fallback -> sole eligible member only when no global default is configured.
   */
  const handoffRecipient = (
    topic: RecipientTopic,
    { fallback, visibility, kind }: { fallback?: string; visibility?: Message['visibility']; kind?: Member['kind'] } = {},
  ): string | undefined => {
    const rows = recipientsFor(topic);
    const receives = canReceive(rows);
    const eligible = (id: string) => receives(id) && visibleTo(visibility, id, members.isLocal)
      && !isPerson(id) && (!kind || members.get(id)?.kind === kind);
    // Fixed means no global default: the fixed member, else only the caller's own fallback (a sender keeping its work).
    if (topic.routing?.mode === 'fix') return [fixedMember(topic), fallback].find((id): id is string => !!id && eligible(id));
    const globalDefault = reconcileGlobalDefault() || undefined;
    const picked = [globalDefault, fallback].find((id): id is string => !!id && eligible(id));
    if (picked) return picked;
    if (!globalDefault) {
      const avail = rows.filter((m) => eligible(m.id));
      if (avail.length === 1) return avail[0]!.id;
    }
    return undefined;
  };
  const sendRecipients = (topic: RecipientTopic, rows: Participant[], { from, content, targets, requireRecipient }: NewTopicSend, visibility: Message['visibility'], handedOver: boolean,
    personRoute?: () => { to: string[]; note?: string; channel?: true }, crossReply?: { target?: string }, localFloor = false): { to: string[]; note?: string; channel?: true } => {
    const sender = from.kind === 'member' ? from.id : undefined;
    const available = canReceive(rows);
    const eligible = (id: string) => available(id) && visibleTo(visibility, id, members.isLocal);
    const route = personRoute?.() ?? { to: targets ?? namedIn(rows, content, from) };
    // What is said on this host stays on it: a local floor does not take in anyone from outside.
    const outsider = visibility === 'local' || localFloor ? route.to.find((id) => !members.isLocal(id)) : undefined;
    if (outsider) throw new HttpError(409, `这里仅本机可见，不能发给外部成员 ${rows.find((p) => p.id === outsider)?.name ?? members.get(outsider)?.name ?? outsider}。要对外说，请在主线另发。`);
    const to = [...new Set(route.to)].filter(eligible);
    // A forward supplies the names from its new note, even when that list is empty. A cross-topic reply goes only
    // to who it answers and never falls back to a new-floor default (which may be an external contact or group).
    if (handedOver && !route.to.length) {
      if (crossReply) {
        const target = crossReply.target;
        if (target !== undefined && target !== sender && eligible(target)) to.push(target);
        else throw new HttpError(409, '无法自动确定这条跨主题回复的收件人（原消息的发件人或指定接收人不可接收），不会回退到主题默认投递对象。请用 targets 显式指定收件人。');
      } else {
        const handler = handoffRecipient(topic, { fallback: sender, visibility });
        if (handler) to.push(handler);
      }
    }
    if (!to.length && (handedOver || requireRecipient)) throw new HttpError(409, '没有可见且能接收此消息的成员。请指定可在该主题接手的成员。');
    return { ...route, to };
  };

  const compose = async (init: TurnContextInput): Promise<{ text: string; parts: readonly PromptPart[] }> => {
    const topic = init.topic ?? topics.get(init.topicId);
    if (topic) {
      const turnCtx = createTurnContext({ ...init, topic });
      await ctx.runtime.runPipeline(Phase.TURN_INIT, turnCtx);
      if (!turnCtx.input.isEmpty) {
        return { text: turnCtx.input.join('\n\n'), parts: turnCtx.input.snapshot() };
      }
    }
    return {
      text: [init.note, ...init.messages.map((m) => withExcerpts(m, m.content))].filter(Boolean).join('\n\n'),
      parts: EMPTY_PARTS,
    };
  };
  let deletionVersion = 0;
  /** A prompt assembled before a deletion may still be waiting for a hook or for the client to start. */
  const prepareInput = (init: Omit<TurnContextInput, 'addressed'>, addressed: Message[]) => {
    const ids = new Set(addressed.map((m) => m.id));
    for (const m of init.messages) {
      ids.add(m.id);
      if (m.replyTo) ids.add(m.replyTo);
      if (m.thread) ids.add(m.thread);
    }
    if (init.reply?.thread) ids.add(init.reply.thread);
    const peers = () => {
      const running: Pick<LiveTurn, 'memberId' | 'replyTo'>[] = [];
      const allowed = (id: string) => {
        const m = messages.stored(id);
        return m && visibleInTurn(m.visibility, init.member.id, init.reply?.visibility, members.isLocal);
      };
      for (const live of kernel.runningValues()) {
        if (live.topicId !== init.topicId || live.memberId === init.member.id || live.stopping) continue;
        if (live.origin === 'host' && live.dispatchedAt === undefined) continue;
        if (!visibleInTurn(kernel.visibilityOf(live), init.member.id, init.reply?.visibility, members.isLocal)) continue;
        if ((live.thread && !allowed(live.thread)) || (live.replyTo && !allowed(live.replyTo))) continue;
        running.push({ memberId: live.memberId, replyTo: live.replyTo });
      }
      return running;
    };
    let version = -1, roster = '';
    let input: PreparedInput | undefined;
    return async (refreshed?: SessionRefresh) => {
      if (refreshed) version = -1;
      // A peer can finish while a hook is awaiting I/O or while the client starts.
      for (;;) {
        const running = peers();
        const current = JSON.stringify(running);
        if (version === deletionVersion && roster === current) return input;
        version = deletionVersion;
        roster = current;
        const deleted = messages.deletedIds(ids);
        const visible = (m: Message) => !deleted.has(m.id);
        const delivered = addressed.filter(visible);
        const own = new Set(delivered.map((m) => m.id));
        const render = (m: Message) => own.has(m.id) ? waits.input(m, init.member.id) : m;
        const trigger = delivered[0] && render(delivered[0]);
        if (!trigger && !init.note) {
          input = undefined;
          return;
        }
        const composed = await compose({
          ...init, running, ...(refreshed ? { refreshed } : {}), trigger, messages: init.messages.filter(visible).map(render),
          addressed: delivered.map((m) => m.id),
        });
        const attachmentPaths = delivered.filter((m) => deliveryVisible(m, init.member.id)).flatMap((m) => m.attachments);
        input = { text: composed.text, parts: composed.parts, ...(attachmentPaths.length ? { attachmentPaths } : {}) };
      }
    };
  };

  const withdrawSuperseded = db.prepare('DELETE FROM a2a_addressed WHERE message_id = ? AND read_at IS NULL');
  const handAgain = db.prepare('INSERT INTO a2a_addressed (topic_id, message_id, member_id, seq) VALUES (?, ?, ?, ?) ON CONFLICT (message_id, member_id) DO UPDATE SET read_at = NULL, delivery_error = NULL');
  const redeliver = (message: Message, to: string[]) => {
    for (const memberId of to) {
      if (waits.isResult(message, memberId)) continue;
      handAgain.run(message.topicId, message.id, memberId, message.seq ?? 0);
      stalled.get(key(message.topicId, memberId))?.delete(message.id);
    }
  };

  const pending: A2A['pending'] = ({ topicId, memberId }) => {
    const columns = ['read_at IS NULL', topicId !== undefined && 'topic_id = ?', memberId !== undefined && 'member_id = ?'].filter(Boolean);
    const args = [topicId, memberId].filter((id): id is string => id !== undefined);
    const rows = db.prepare(`SELECT topic_id AS topicId, message_id AS messageId, member_id AS memberId, delivery_error AS error FROM a2a_addressed
      WHERE ${columns.join(' AND ')} ORDER BY seq`).all(...args) as (Omit<Receipt, 'failed'> & { error: string | null })[];
    return rows.map(({ error, ...row }) => {
      if (error !== null) return { ...row, failed: { state: 'failed' as const, error } };
      const failed = stalled.get(key(row.topicId, row.memberId))?.get(row.messageId);
      return failed ? { ...row, failed } : row;
    });
  };
  const waiting = (topicId: string, memberId: string) => pending({ topicId, memberId })
    .filter(({ failed }) => !failed || !('error' in failed)).map(({ messageId }) => messages.stored(messageId)).filter((m): m is Message => !!m);
  // Rebuild only for pairs with outstanding receipts. This cache never decides whether an item was settled.
  const stalled = new Map<string, Map<string, StalledInput>>();
  const awaitingDelivery = (topicId: string, memberId: string) => {
    const failed = stalled.get(key(topicId, memberId));
    return waiting(topicId, memberId).filter(({ id }) => !failed?.has(id));
  };
  /** The channel position through which an ordinary batch scanned the member's background. */
  const scanned = new WeakMap<RunningTurn, number>();
  /** Marks them read; gives back the ones that were unread until now. */
  const read = (memberId: string, ids: readonly string[]) => {
    const mark = db.prepare('UPDATE a2a_addressed SET read_at = ? WHERE member_id = ? AND message_id = ? AND read_at IS NULL');
    return ids.filter((id) => mark.run(Date.now(), memberId, id).changes > 0);
  };
  const isUnreadAddressed = db.prepare('SELECT 1 FROM a2a_addressed WHERE topic_id = ? AND member_id = ? AND message_id = ? AND read_at IS NULL');
  const isReadAddressed = db.prepare('SELECT 1 FROM a2a_addressed WHERE topic_id = ? AND member_id = ? AND message_id = ? AND read_at IS NOT NULL');
  const grantFields = 'credential, topic_id AS topicId, message_id AS messageId, member_id AS memberId, reply_id AS replyId';
  const findGrant = db.prepare(`SELECT ${grantFields} FROM a2a_delivery_grants WHERE message_id = ? AND member_id = ?`);
  const redeemGrant = db.prepare(`SELECT ${grantFields} FROM a2a_delivery_grants WHERE credential = ? AND member_id = ?`);
  const saveGrant = db.prepare('INSERT INTO a2a_delivery_grants (credential, topic_id, message_id, member_id, reply_id) VALUES (?, ?, ?, ?, ?)');
  const credentialFor = ({ topicId, id }: Message, memberId: string) => {
    const previous = findGrant.get(id, memberId) as DeliveryGrant | undefined;
    if (previous) return previous.credential;
    const credential = randomBytes(32).toString('base64url');
    saveGrant.run(credential, topicId, id, memberId, newId('msg'));
    return credential;
  };
  const deliveryVisible = (message: Message, memberId: string) => visibleTo(message.visibility, memberId, members.isLocal);
  const markDelivered = (message: Message, memberId: string) => {
    if (!read(memberId, [message.id]).length) return;
    setCursor(message.topicId, memberId, message.seq!);
    channelUpdated(message.topicId);
  };

  const sourceFloorRef = (topicId: string, threadId: string, existing?: readonly Part[], strict = false): Extract<Part, { type: 'reference' }> | undefined => {
    const head = messages.stored(threadId, { includeDeleted: true });
    if (head?.topicId !== topicId || head.thread !== null) {
      if (strict) throw new HttpError(400, `这个主题里没有这栋楼：${threadId}`);
      return undefined;
    }
    const refAddress = address.message(topicId, threadId);
    if (existing?.some((part) => part.type === 'reference' && part.dir === 'in' && part.address === refAddress)) return undefined;
    return {
      type: 'reference', dir: 'in', address: refAddress,
      title: floorExcerpt(head.deletedAt === undefined ? head : undefined),
    };
  };
  const requireSourceFloor = (source: Topic, id: string, sender: string) => {
    const head = messages.forMember(sender).get(id);
    if (head?.topicId !== source.id || head.thread !== null) throw new HttpError(400, `来源主题里没有这栋楼：${id}`);
    return head.visibility;
  };
  /** Where in the source topic it is told that something was sent on: in the floor it came from, or in a new one that points back to it. */
  const receiptPlace = (topic: Topic, { replyTo, fromThread }: Pick<SendInput, 'replyTo' | 'fromThread'>,
    live: RunningTurn | undefined, scope: Message['visibility'], sourceFloorScope: Message['visibility']) => {
    const opensFloor = replyTo === undefined && fromThread === undefined;
    const thread = opensFloor ? undefined : fromThread ?? live?.thread;
    const liveScope = live && kernel.visibilityOf(live);
    const floorScope = thread && fromThread === undefined ? messages.storedRouting(thread)?.visibility : sourceFloorScope;
    const visibility = narrowVisibility([scope, liveScope, floorScope], members.isLocal);
    const current = live && sameVisibility(visibility, liveScope) ? live : undefined;
    const carrier = !opensFloor && current?.messageId && thread === current.thread ? current : undefined;
    return { topic, thread, sourceFloor: opensFloor ? live?.thread : undefined, visibility, current, carrier };
  };
  /** Tell it on the running turn's reply when it goes with that, or as a message of its own, also when that turn is over by now. */
  const leaveReceipt = ({ topic, receiptId, thread, sourceFloor, from, visibility, current, carrier }: ReturnType<typeof receiptPlace> & {
    receiptId: string; from: Sender;
  }, ref: Extract<Part, { type: 'reference' }>) => {
    if (carrier && kernel.reviseReply(carrier.topicId, carrier.memberId, carrier.turnId, (parts) => [...parts, ref])) return;
    const parts: Part[] = [ref];
    if (sourceFloor) {
      const head = messages.stored(sourceFloor, { includeDeleted: true });
      const visibleOrigin = head && (visibleTo(head.visibility) || sameVisibility(head.visibility, visibility)
        || (Array.isArray(visibility) && visibility.every((id) => visibleTo(head.visibility, id, members.isLocal))));
      const origin = visibleOrigin ? sourceFloorRef(topic.id, sourceFloor, parts) : undefined;
      if (origin) parts.push(origin);
    }
    const running = current && kernel.liveSlot(current.topicId, current.memberId) === current ? current : undefined;
    messages.publish({ id: receiptId, topicId: topic.id, from, visibility, replyTo: thread, content: '', parts },
      (receipt) => { if (running) kernel.recordIndependentPost(running, receipt, 'relay'); });
  };
  /** People, agents, persona plugins and bidirectional connectors (e.g. IM bridges) participate in dialogue. */
  const isConversationalSender = (from: Sender): boolean => from.kind === 'member' && members.converses(from.id);
  /** Notices from the system or a non-conversational plugin are operational noise for anyone but their recipients. */
  const isOperationalNotice = (m: Message): boolean => {
    if (m.from.kind === 'system') return true;
    if (m.from.kind !== 'member') return false;
    const sender = members.get(m.from.id);
    return sender ? !isConversationalSender(m.from) : m.threadable === false;
  };
  /** An empty message whose only payload is outgoing cross-topic references. */
  const isPureOutgoingReceipt = (m: Message) => !m.content.trim() && !m.attachments.length
    && m.parts.some((part) => part.type === 'reference' && part.dir === 'out')
    && m.parts.every((part) => (part.type === 'reference' && part.dir === 'out')
      || isStepPart(part)
      || (part.type === 'text' && !part.text.trim()));
  // Freeze the background independently of receipts. Local turns see local and public channel context;
  // public and list-scoped turns only project public background (never narrow list-scoped notes).
  const background = (topicId: string, memberId: string, cutoff: number, batch: Message[]) => {
    const start = cursorOf(topicId, memberId);
    const backgroundScope = batch[0]!.visibility === 'local' ? 'local' : undefined;
    const allowedRefs = new Map<string, boolean>();
    const refAllowed = (id: string) => {
      if (!allowedRefs.has(id)) {
        const ref = messages.storedRouting(id);
        allowedRefs.set(id, !!ref && visibleInTurn(ref.visibility, memberId, backgroundScope, members.isLocal));
      }
      return allowedRefs.get(id)!;
    };
    const candidates = messages.after(topicId, start, memberId, cutoff, { visibility: backgroundScope }).filter((m) => {
      if (m.to.includes(memberId) || isPureOutgoingReceipt(m)) return false;
      if ((m.thread && !refAllowed(m.thread)) || (m.replyTo && !refAllowed(m.replyTo))) return false;
      return !m.to.length || !isOperationalNotice(m) || (m.from.kind === 'member' && members.get(m.from.id)?.needsHandling);
    });
    return project(topicId, memberId, batch, candidates, start);
  };
  const project = (topicId: string, memberId: string, batch: Message[], candidates: Message[], start: number) => {
    const scope = batch[0]!.visibility;
    const reader = messages.forMember(memberId);
    // The budget chooses what goes in by what the messages say, not by how a prompt lays them out: a request or a
    // related message in full, an anchor by its preview. What the turn finally renders is not bounded by it.
    return deliveryWindow(batch, candidates, config.get<number>('settings', 'a2a.inputBudget'),
      (m, kind) => {
        if (kind === 'anchor') return Math.min([...messageGist(m).replace(/\s+/g, ' ').trim()].length, ANCHOR_PREVIEW) + 2;
        const input = kind === 'request' ? waits.input(m, memberId) : m;
        return [...withExcerpts(input, input.content)].length + 2;
      }, (id) => {
        const m = reader.get(id);
        if (!m || m.topicId !== topicId || m.seq === null || !visibleInTurn(m.visibility, memberId, scope, members.isLocal)) return undefined;
        if (m.seq > start) {
          // Never reclassify pending/directed work for this member or another recipient's operational notice as context.
          if (m.to.includes(memberId)) return undefined;
          if (m.to.length && isOperationalNotice(m) && !(m.from.kind === 'member' && members.get(m.from.id)?.needsHandling)) return undefined;
        }
        return m;
      });
  };

  /**
   * Which addressed messages a turn's default reply takes: those in the scope of the message it answers (the main
   * line counts as one, as a batch does) and those in the floor the reply goes to, in the reply's visibility.
   */
  const atDefault = (replyTo: string | undefined, thread: string | undefined, visibility: Message['visibility']) => {
    return (id: string) => {
      const m = messages.stored(id);
      if (!m || !sameVisibility(m.visibility, visibility)) return false;
      if (m.id === replyTo || (thread !== undefined && floorOf(m) === thread)) return true;
      // The destination was frozen at admission, even if somebody moves the trigger before an append.
      return !!replyTo && m.thread === null && (thread === replyTo || (thread === undefined && !opensFloor(m)));
    };
  };

  const retryTarget = (topicId: string, replyId: string, turnId: string) => {
    const topic = topics.get(topicId);
    if (!topic || topic.deletedAt) return new HttpError(404, '没有这个主题', undefined, ltext('host.err.topicNotFound'));
    if (topic.archivedAt !== null) return new HttpError(409, '主题已归档', undefined, ltext('host.err.topicArchived'));
    const reply = messages.stored(replyId);
    if (!reply || reply.topicId !== topicId || reply.from.kind !== 'member' || isPerson(reply.from.id) || !reply.turnId) {
      return new HttpError(404, '这个主题里没有这条成员回合的回复', undefined, ltext('host.err.turnReplyMissing'));
    }
    if (reply.turnId !== turnId) return new HttpError(409, '这条回复已换到新的回合', undefined, ltext('host.err.turnRetryChanged'));
    const turn = kernel.turnForReply(reply.turnId, reply.id);
    if (!turn) return new HttpError(404, '没有找到这条回复对应的回合', undefined, ltext('host.err.turnNotFound'));
    if (reply.terminal?.status !== turn.status) {
      return new HttpError(400, '只有失败或已取消的回合可以重试', undefined, ltext('host.err.turnRetryState'));
    }
    const member = members.get(turn.memberId);
    if (!member?.enabled) return new HttpError(409, '这个成员不存在或已停用', undefined, ltext('host.err.memberUnavailable'));
    if (!worksIn(topicId)(member.id)) return new HttpError(409, '这个成员不在这个主题的成员名单里', undefined, ltext('host.err.memberNotInTopic'));
    if (kernel.isStopped()) return new HttpError(409, '宿主正在等待重启，暂时不能开始新回合', undefined, ltext('host.err.restartHolding'));
    return { turn, reply, member };
  };

  const nextRetry = (pair: string) => {
    const queue = retryQueue.get(pair);
    while (queue?.length) {
      const request = queue[0]!;
      const target = retryTarget(request.topicId, request.replyId, request.turnId);
      if (!(target instanceof HttpError)) return target;
      queue.shift();
      deleteRetryRow.run(request.replyId);
      if (!queue.length) retryQueue.delete(pair);
      waits.schedule(request.topicId);
    }
  };
  const consumeQueuedRetry = (topicId: string, memberId: string, replyId: string) => {
    const pair = key(topicId, memberId);
    const queue = retryQueue.get(pair);
    if (!queue) return;
    const remaining = queue.filter((request) => request.replyId !== replyId);
    if (remaining.length === queue.length) return;
    if (remaining.length) retryQueue.set(pair, remaining);
    else retryQueue.delete(pair);
  };


  // Explicitly returned inputs belong to their own ordinary turn, even across restart or an immediate retry.
  const returned = new WeakMap<RunningTurn, ReadonlySet<string>>();
  const deliver = (topicId: string, member: Member, input: Message[] | PriorAttempt, postponed: ReadonlySet<string> = new Set()) => {
    const sessionId = instances.session(topicId, member.id);
    const opening = instances.opening(topicId, member.id);
    let depth: number;
    let options: OpenTurnOptions;
    let cutoff: number | undefined;
    let context: ReturnType<typeof deliveryWindow> | undefined;
    let batch: Message[];
    // A retry whose inputs were partly settled elsewhere (handed to another member) states what is left, never "go on".
    let narrowed = false;
    if (Array.isArray(input)) {
      const first = input[0]!;
      const split = input.findIndex((m) => !sameVisibility(m.visibility, first.visibility));
      batch = split < 0 ? input : input.slice(0, split);
      cutoff = messages.lastSeq(topicId);
      context = background(topicId, member.id, cutoff, batch);
      batch = context.requests;
      if (context.excluded.length) postponed = new Set([...postponed, ...context.excluded]);
      depth = Math.max(...batch.map((m) => depthOf(m.id)));
      options = { replyTo: first.id, thread: floorOf(first), visibility: first.visibility };
    } else {
      const { turn, reply } = input;
      const attempt = turn.trace!;
      const sources = attempt.delivered;
      postponed = new Set(attempt.deferred);
      const again = sources.length || !reply.replyTo ? sources : [reply.replyTo];
      // What this attempt still owed: not postponed, not already answered by its own exact replies.
      const owed = again.filter((id) => !postponed.has(id) && !attempt.read.includes(id));
      batch = owed.filter((id) => isUnreadAddressed.get(topicId, member.id, id))
        .map((id) => messages.stored(id)).filter((m): m is Message => !!m);
      narrowed = batch.length < owed.length;
      options = {
        replyTo: reply.replyTo ?? sources[0], thread: reply.thread ?? undefined, visibility: reply.visibility, previous: input,
      };
      depth = turn.depth;
    }
    const ids = batch.map((m) => m.id);
    const own = ids.filter(atDefault(options.replyTo, options.thread, options.visibility));
    const previous = options.previous?.turn;
    const mode: RetryMode = previous && !narrowed && previous.dispatchedAt !== null && previous.sessionId && previous.sessionId === sessionId
      && !opening && kernel.latestTurnId(topicId, member.id) === previous.id
      ? 'continue' : 'replay';
    const pair = key(topicId, member.id);
    const recovery = interrupted.get(pair);
    const resuming = previous && recovery?.turn.id === previous.id ? recovery : undefined;
    const notice = resuming?.notice?.(resuming.turn);
    const prior = options.previous;
    const live = kernel.openTurn(topicId, member.id, 'host', depth, {
      ...options, inputs: { delivered: ids, read: own },
      ...(prior ? { onOpened: () => {
        // Reopening replaces the old attempt. Withdraw outstanding callbacks in the same transaction.
        withdrawSuperseded.run(prior.reply.id);
        deleteRetryRow.run(prior.reply.id);
      } } : {}),
    });
    for (const id of live.delivered) stalled.get(pair)?.delete(id);
    if (postponed.size) returned.set(live, postponed);
    if (cutoff !== undefined) scanned.set(live, cutoff);
    if (prior) consumeQueuedRetry(topicId, member.id, prior.reply.id);
    if (resuming) interrupted.delete(pair);
    const reason = previous?.error ? `（原因：${previous.error}）` : '';
    const instruction = (words: string) => `[系统] 上一轮未能完成${reason}${words}${notice ? '\n\n[系统] ' + notice.content : ''}`;
    let prepare: ReturnType<typeof prepareInput> | undefined;
    let withScene = opening;
    kernel.sendTurn(live, async (refreshed) => {
      // Loading a saved session can fail or a StartInput change can require a new session before delivery.
      const changed = instances.session(topicId, member.id) !== sessionId || instances.opening(topicId, member.id) !== opening;
      if (mode === 'continue' && !changed) {
        const note = instruction('，请接着刚才中断的地方继续完成，不要重复已经完成的部分。');
        if (!refreshed) return { text: note, parts: EMPTY_PARTS };
        const composed = await compose({ topicId, turnId: live.turnId, member, messages: [], addressed: [], opening: false, append: false,
          reply: { replyTo: live.replyTo, thread: live.thread, visibility: kernel.visibilityOf(live) }, note, refreshed });
        return { text: composed.text, parts: composed.parts };
      }
      const sceneNeeded = opening || changed;
      if (!prepare || withScene !== sceneNeeded) {
        prepare = prepareInput({
          topicId, turnId: live.turnId, member, opening: sceneNeeded, append: false, defaultRead: own, crossFloor: own.length !== ids.length,
          messages: [...batch, ...(context?.messages ?? [])], skipped: context?.skipped, trees: context?.trees, full: context?.full, remainingBudget: context?.remainingBudget,
          reply: { replyTo: live.replyTo, thread: live.thread, visibility: kernel.visibilityOf(live) },
          ...(previous ? { note: instruction('。下面的消息请重新处理：') } : {}),
        }, batch);
        withScene = sceneNeeded;
      }
      return prepare(refreshed);
    });
    if (notice) {
      try {
        const ref = live.thread ? sourceFloorRef(topicId, live.thread) : undefined;
        messages.publish({
          topicId, ...notice, to: [], threadable: false, visibility: kernel.visibilityOf(live),
          ...(ref ? { parts: [ref] } : {}),
        });
      } catch (error) {
        log('a2a', 'could not publish the recovery notice', errorText(error));
      }
    }
    return { live, mode };
  };

  const appendInput = (live: RunningTurn, batch: Message[], input: PreparedInput | undefined, addressedTurnId?: string) =>
    kernel.appendToTurn(live, input, (committed) => {
      const ids = batch.map((m) => m.id);
      // A steer addressed to this exact attempt belongs to it regardless of where the control message is displayed.
      handTo(committed, ids, addressedTurnId === committed.turnId ? ids
        : ids.filter(atDefault(committed.replyTo, committed.thread, kernel.visibilityOf(committed))));
    });

  const appendTo = async (live: RunningTurn, member: Member, addressed: Message[]): Promise<boolean> => {
    const visibility = kernel.visibilityOf(live);
    const split = addressed.findIndex((m) => !sameVisibility(m.visibility, visibility));
    if (!addressed.length || split === 0) return false;
    const context = project(live.topicId, member.id, split < 0 ? addressed : addressed.slice(0, split), [], cursorOf(live.topicId, member.id));
    const batch = context.requests;
    const own = atDefault(live.replyTo, live.thread, visibility);
    const defaultRead = batch.map(({ id }) => id).filter(own);
    const prepare = prepareInput({
      topicId: live.topicId, turnId: live.turnId, member, messages: [...batch, ...context.messages], append: true, trees: context.trees, full: context.full, skipped: context.skipped,
      defaultRead, crossFloor: defaultRead.length !== batch.length,
      reply: { replyTo: live.replyTo, thread: live.thread, visibility },
    }, batch);
    // Let the triggering send/HTTP call finish before running turn.init hooks for the append.
    await new Promise<void>((resolve) => setImmediate(resolve));
    if (kernel.isStopped() || kernel.liveSlot(live.topicId, member.id) !== live) return false;
    const input = await prepare();
    const eligible = new Set(awaitingDelivery(live.topicId, member.id).map(({ id }) => id));
    if (batch.some(({ id }) => !eligible.has(id) || live.delivered.includes(id))) return false;
    const appended = await appendInput(live, batch, input);
    if (appended && context.excluded.length) returned.set(live, new Set([...(returned.get(live) ?? []), ...context.excluded]));
    return appended;
  };

  const readingNow = new Map<string, Set<string> | null>();
  const dispatchTurn = (topicId: string, member: Member, skipUnread = false) => {
    const pair = key(topicId, member.id);
    if (readingNow.get(pair) === null || kernel.isSettling(topicId, member.id)) return;
    if (interrupted.has(pair)) {
      recover(pair);
      if (interrupted.has(pair)) return;
    }
    const live = kernel.liveSlot(topicId, member.id);
    if (!live) {
      const retry = nextRetry(pair);
      if (retry) {
        deliver(topicId, member, retry);
        return;
      }
      if (skipUnread) return;
      const addressed = awaitingDelivery(topicId, member.id);
      const postponed = readingNow.get(pair);
      readingNow.delete(pair);
      const batch = postponed?.size ? addressed.filter(({ id }) => !postponed.has(id)) : addressed;
      if (batch.length) deliver(topicId, member, batch, postponed ?? undefined);
      else if (addressed.length) deliver(topicId, member, addressed);
    } else if (!skipUnread && live.messageId && !live.followUpOf && !retryQueue.has(pair) && instances.canAppend(topicId, member.id)) {
      const addressed = awaitingDelivery(topicId, member.id).filter((m) => !live.delivered.includes(m.id) && !returned.get(live)?.has(m.id));
      if (addressed.length) return appendTo(live, member, addressed);
    }
  };
  const delivering = new Map<string, MessageReceiver>();
  const dispatchMessages = (topicId: string, memberId: string, receive: MessageReceiver) => {
    for (const { id } of waiting(topicId, memberId)) {
      const pair = `${id}:${memberId}`;
      if (delivering.get(pair) === receive) continue;
      delivering.set(pair, receive);
      // A connector can take as long as it needs to accept the message. It holds no turn or other recipient.
      void Promise.resolve().then(async () => {
        if (kernel.isStopped() || held || members.receiver(memberId) !== receive || !canWake(topicId) || !worksIn(topicId)(memberId)) return;
        const message = messages.stored(id);
        if (!message || !deliveryVisible(message, memberId)) return;
        const credential = credentialFor(message, memberId);
        await receive({ message, credential });
        if (!kernel.isStopped() && members.receiver(memberId) === receive) markDelivered(message, memberId);
      }).catch((error) => ctx.runtime.onError(`delivery to ${memberId}`, error)).finally(() => {
        if (delivering.get(pair) === receive) delivering.delete(pair);
      });
    }
  };
  // The addressed row is the only retry record. An accepted asynchronous hand-off (pending)
  // belongs to the plugin just like a successful delivery. Neither should ever be invoked again.
  const pendingExternal = db.prepare(`SELECT message_id, member_id FROM a2a_addressed
    WHERE topic_id = ? AND read_at IS NULL AND delivery_error IS NULL AND instr(member_id, ':') > 0 ORDER BY seq, rowid`);
  const settleExternal = db.prepare(`UPDATE a2a_addressed SET delivery_error = ?, read_at = ?
    WHERE message_id = ? AND member_id = ? AND read_at IS NULL AND delivery_error IS NULL`);
  const invoking = new Set<string>();
  const deliverExternal = async (message: Message, handler: ExternalChannelHandler, targets: string[]) => {
    const { id, topicId } = message;
    const errors = new Map<string, string>();
    try {
      const result = await handler.invoke({ topicId, message, targets: [...targets] });
      for (const failed of result?.failed ?? []) errors.set(failed.id, failed.error || '投递失败');
    } catch (error) {
      for (const target of targets) errors.set(target, errorText(error) || '投递失败');
    }
    if (kernel.isStopped()) return;
    store.tx(() => {
      for (const target of targets) {
        const error = errors.get(target);
        settleExternal.run(error ?? null, error ? null : Date.now(), id, target);
      }
    });
    channelUpdated(topicId);
  };
  const dispatchExternal = (topicId: string, only?: ReadonlySet<string>, retryId?: string) => {
    const pending = pendingExternal.all(topicId) as { message_id: string; member_id: string }[];
    if (!pending.length) return;
    const external = new Set(members.participants(topicId).filter((p) => p.kind === 'external' && p.canReceive).map((p) => p.id));
    const groups = new Map<string, { message: Message; handler: ExternalChannelHandler; targets: string[] }>();
    for (const { message_id: id, member_id: target } of pending) {
      if ((retryId && id !== retryId) || (only && !only.has(target)) || members.get(target)) continue;
      const group = key(id, target.slice(0, target.indexOf(':')));
      if (invoking.has(group)) continue;
      const handler = members.channelFor(target);
      const current = groups.get(group);
      const message = current?.message ?? messages.stored(id);
      if (!message || !handler || !external.has(target) || !deliveryVisible(message, target)) {
        settleExternal.run('通道或收件人不可用', null, id, target);
        continue;
      }
      if (current) current.targets.push(target);
      else groups.set(group, { message, handler, targets: [target] });
    }
    for (const [group, { message, handler, targets }] of groups) {
      invoking.add(group);
      void deliverExternal(message, handler, targets)
        .catch((error) => ctx.runtime.onError('external delivery', error))
        .finally(() => invoking.delete(group));
    }
  };
  const retryExternal = (topicId: string, messageId: string) => {
    const message = messages.forMember(OWNER_ID).get(messageId);
    if (!message || message.topicId !== topicId) throw new HttpError(404, '没有这条消息');
    if (kernel.isStopped() || held || !canWake(topicId)) throw new HttpError(409, '当前不能重试投递');
    const retried = db.prepare(`UPDATE a2a_addressed SET delivery_error = NULL
      WHERE message_id = ? AND read_at IS NULL AND delivery_error IS NOT NULL RETURNING member_id`).all(messageId);
    if (!retried.length) throw new HttpError(409, '没有需要重试的外部投递');
    dispatchExternal(topicId, new Set(retried.map((row) => String(row.member_id))), messageId);
    channelUpdated(topicId);
    return { targets: retried.map((row) => String(row.member_id)) };
  };
  type DispatchTarget = () => void | Promise<unknown>;
  const dispatchTarget = (topicId: string, member: Member): DispatchTarget | undefined => {
    const receive = members.receiver(member.id);
    if (receive) return () => dispatchMessages(topicId, member.id, receive);
    if (member.kind === 'agent') return () => dispatchTurn(topicId, member);
  };
  const wakeOnce = async (topicId: string, only?: ReadonlySet<string>) => {
    if (kernel.isStopped() || held || !canWake(topicId)) return;
    dispatchExternal(topicId, only);
    for (const member of members.list()) {
      if (kernel.isStopped() || held || !canWake(topicId)) return;
      if (only && !only.has(member.id)) continue;
      if (!usable(member.id) || !worksIn(topicId)(member.id)) continue;
      const pending = dispatchTarget(topicId, member)?.();
      if (pending) await pending;
    }
    channelUpdated(topicId);
  };

  const waking = new Set<string>();
  const dirty = new Map<string, 'all' | Set<string>>();
  let held = false;
  let catchUpReady = false;

  const enqueueWake = (topicId: string, onlyMemberId?: string) => {
    const existing = dirty.get(topicId);
    if (!onlyMemberId || existing === 'all') {
      dirty.set(topicId, 'all');
    } else if (existing) {
      existing.add(onlyMemberId);
    } else {
      dirty.set(topicId, new Set([onlyMemberId]));
    }
  };
  const wake = async (topicId: string, onlyMemberId?: string) => {
    if (kernel.isStopped() || held || !canWake(topicId)) return;
    if (waking.has(topicId)) {
      enqueueWake(topicId, onlyMemberId);
      return;
    }
    waking.add(topicId);
    try {
      let scope: 'all' | Set<string> | undefined = onlyMemberId ? new Set([onlyMemberId]) : 'all';
      while (scope) {
        await wakeOnce(topicId, scope === 'all' ? undefined : scope);
        scope = dirty.get(topicId);
        dirty.delete(topicId);
      }
    } catch (error) {
      log('a2a', 'wake failed', error);
    } finally {
      waking.delete(topicId);
    }
  };
  const recover = (pair: string) => {
    const { id, topicId, memberId, replyId } = interrupted.get(pair)!.turn;
    if (!catchUpReady || held || kernel.isStopped() || kernel.isBusy(topicId, memberId)) return;
    try {
      const target = retryTarget(topicId, replyId, id);
      if (target instanceof HttpError) return;
      const { mode } = deliver(topicId, target.member, target);
      log('a2a', `turn resumed: topic=${topicId} member=${memberId} reply=${replyId} mode=${mode}`);
    } catch (error) {
      log('a2a', `could not resume: topic=${topicId} member=${memberId} reply=${replyId}`, errorText(error));
    } finally {
      interrupted.delete(pair);
    }
  };
  const pendingTopics = db.prepare(`
    SELECT DISTINCT topic_id FROM a2a_addressed
    WHERE read_at IS NULL AND delivery_error IS NULL AND (member_id IN (SELECT value FROM json_each(?)) OR instr(member_id, ':') > 0)
  `);
  const wakeAll = () => {
    if (kernel.isStopped() || held) return;
    for (const pair of interrupted.keys()) recover(pair);
    const recipients = members.list().filter((member) => usable(member.id)).map((member) => member.id);
    const pending = pendingTopics.all(JSON.stringify(recipients)) as { topic_id: string }[];
    const affected = new Set(pending.map(({ topic_id }) => topic_id));
    for (const queue of retryQueue.values()) affected.add(queue[0]!.topicId);
    for (const id of affected) void wake(id);
  };

  const isContinuing = (turn: TurnRecord): boolean => {
    const live = kernel.liveSlot(turn.topicId, turn.memberId);
    if (turn.interrupted || live?.followUpOf === turn.id || (Boolean(turn.replyId) && live?.messageId === turn.replyId)) return true;
    if (Boolean(turn.replyId) && retryQueue.get(key(turn.topicId, turn.memberId))?.some((r) => r.replyId === turn.replyId)) return true;
    for (const handler of continuations) {
      try {
        if (handler.isContinuing(turn)) return true;
      } catch (error) {
        ctx.runtime.onError('a2a.continuation', error);
      }
    }
    return false;
  };
  const waits = deliveryWaits(ctx, kernel, {
    available: (topic, id) => !!members.get(id)?.adapter && usable(id) && worksIn(topic)(id),
    isContinuing,
    wake,
  });

  const startingVisibility = (topic: Topic, from: string, to: readonly string[], inherited: Message['visibility']): Message['visibility'] =>
    visibleTo(inherited) && topic.visibility === 'local' && to.length && members.isLocal(from) && to.every(members.isLocal)
      ? 'local' : inherited;

  const send = (input: SendInput, { returning, recordChange }: SendOptions & {
    returning?: { source: Message; replyId: string };
  } = {}): { message: Message; targets: string[] } => {
    const { topicId, from, replyTo, quote, attachments, fromTopic, fromThread, summary, visibility: requested } = input;
    const rows = members.participants(topicId);
    const given = resolveTargets(rows, input.targets);
    const sender = from.kind === 'member' ? members.get(from.id) : undefined;
    const outside = from.kind === 'member' && !sender;
    const plugin = sender?.kind === 'plugin' || outside;
    if (plugin && !members.isRegisteredSender(from)) throw new HttpError(403, '插件成员未登记或已经停用');
    const external = plugin || from.kind === 'system';
    const explicitOnly = plugin || (from.kind === 'system' && input.parts?.some((part) => part.type === 'excerpt'));
    let { content } = input;
    if (typeof content !== 'string') throw new HttpError(400, '消息正文需要文字');
    if (external) content = cleanExternalText(content);
    if (attachments !== undefined && !Array.isArray(attachments)) throw new HttpError(400, '附件列表无效');
    if (returning) {
      content = content.trim();
      if (!content && !attachments?.length) throw new HttpError(400, '消息不能为空');
    }
    const parts = input.parts && cleanIncomingParts(input.parts, external);
    const topic = topics.get(topicId);
    if (!topic || topic.deletedAt) throw new Error(`没有这个 topic：${topicId}`);
    if (topic.archivedAt !== null) throw new HttpError(409, '主题已归档');
    requireHere(topics, topicId);
    if (attachments?.length) {
      for (const item of attachments) {
        if (typeof item === 'string') {
          if (plugin || !messages.attachment(topicId, item)?.file) {
            throw new HttpError(400, '附件须属于当前主题且可读取');
          }
        } else if (item && typeof item === 'object' && typeof item.name === 'string' && item.data instanceof Uint8Array) {
          if (item.data.byteLength > MAX_ATTACHMENT_BYTES) throw new HttpError(413, '太大了：一次最多 100 MB');
        } else {
          throw new HttpError(400, '附件需要提供文件名和二进制内容');
        }
      }
    }
    const incoming = plugin && sender?.needsHandling === true;
    const { agent, source, live } = outgoingTurn(from, fromTopic, topicId);
    const sourceFloorScope = source && fromThread !== undefined ? requireSourceFloor(source, fromThread, from.id) : undefined;
    const sameTopicSourceRef = !source && fromThread !== undefined ? sourceFloorRef(topicId, fromThread, parts, true) : undefined;
    const liveScope = live ? kernel.visibilityOf(live) : undefined;
    const answered = returning?.source ?? (replyTo === undefined ? undefined
      : from.kind === 'system' ? messages.stored(replyTo)
        : messages.forMember(from.id).get(replyTo)
          ?? (!source && live && (live.delivered.includes(replyTo) || kernel.hasIndependentClaim(live, replyTo)) ? messages.stored(replyTo) : undefined));
    const conversational = outside || isConversationalSender(from);
    const threadable = input.threadable ?? (conversational ? undefined : false);
    // The destination parent fixes placement. The floor root bounds both the message and its receipt.
    const boundary = source && answered?.thread ? messages.storedRouting(answered.thread) : answered;
    if (replyTo !== undefined && (answered?.topicId !== topicId || !boundary)) {
      throw new Error(`这个主题里没有这条消息：${replyTo}`);
    }
    const floor = !quote && answered ? answered.thread ?? answered.id : undefined;
    const citation: Part | undefined = quote && answered
      ? { type: 'reference', dir: 'in', address: address.message(topicId, answered.id), title: topic.title }
      : sameTopicSourceRef;
    const floorScope = floor ? messages.storedRouting(floor)?.visibility : undefined;
    const localFloor = !quote && (floorScope === 'local' || answered?.visibility === 'local');
    const audience = returning ? returning.source.visibility : requested ?? (visibleTo(liveScope) ? answered?.visibility ?? liveScope : liveScope);
    if (localFloor && requested !== undefined && (visibleTo(requested) || (Array.isArray(requested) && !requested.every(members.isLocal)))) {
      throw new HttpError(409, '这一楼仅本机可见，不能在里面发公开消息。要对外说，请在主线另发。');
    }
    let scoped = (source || from.kind === 'system') && answered
      ? narrowVisibility([audience, answered.visibility, source ? boundary?.visibility : floorScope], members.isLocal)
      : plugin && !visibleTo(boundary?.visibility) ? narrowVisibility([boundary?.visibility, audience], members.isLocal) : audience;
    // A local floor stays local: nothing said on it may be public or reach an external member.
    if (localFloor) {
      if (visibleTo(scoped)) throw new HttpError(409, '这一楼仅本机可见，不能在里面发公开消息。要对外说，请在主线另发。');
      if (Array.isArray(scoped)) scoped = scoped.filter(members.isLocal);
    }
    const person = sender?.kind === 'person';
    // Replies from an IM carry a parsed list, even when it is empty. A plugin can acknowledge a
    // delivery on the same floor by omitting the list.
    const findNext = !source && ((person && given === undefined) || (incoming && !given?.length && (!returning || given !== undefined)));
    const targets = given ?? (explicitOnly && !findNext ? [] : undefined);
    const answerTargets = source && answered
      ? [...new Set(answered.parts.map((part) => 'answerTo' in part ? part.answerTo : undefined).filter((id): id is string => typeof id === 'string'))]
      : [];
    const crossReply = source && answered
      ? { target: answerTargets.length > 1 ? undefined : answerTargets[0] ?? (answered.from.kind === 'member' ? answered.from.id : undefined) }
      : undefined;
    const { to, note: routingNote, channel } = sendRecipients(topic, rows, { ...input, targets }, scoped, !!source,
      findNext ? () => conversationTargets(topic, rows, from, content, answered, quote !== undefined) : undefined,
      crossReply, localFloor);
    const explicitTo = [...to];
    if (agent && !source && !quote && given === undefined && !to.length && content.trim()
      && answersOwner(from.id, answered ? [answered.id] : [], floor, scoped, parts)) {
      to.push(OWNER_ID);
    }
    let visibility = requested === undefined && !returning && from.kind === 'member' ? startingVisibility(topic, from.id, explicitTo, scoped) : scoped;
    const note = routingNote ?? (person && !to.length && given?.length !== 0 && !channel ? '没有可投递的成员。请先添加成员，或从 @ 菜单选择成员。' : undefined);
    // An unquoted message counts from the turn running in the topic the agent says it in.
    const relayDepth = agent || returning ? handOver(live, to, replyTo) : undefined;
    const localReply = source ? undefined : answered;
    const authority = relayDepth ? authorityFor(live, from.id, localReply) : null;
    if (relayDepth?.tooDeep) {
      const originThread = source ? fromThread ?? live?.thread : floor ?? live?.thread;
      const originMessage = input.sourceIds?.length === 1 ? input.sourceIds[0]
        : source && fromThread && fromThread !== live?.thread ? fromThread : localReply?.id ?? live?.replyTo ?? originThread;
      const id = handoffs.record({
        kind: source ? 'relay' : 'post', authority, from: from.id, sourceTopicId: source?.id ?? topicId,
        sourceMessageId: originMessage, sourceIds: input.sourceIds, sourceThread: originThread, topicId, thread: floor, replyTo, turnId: live?.turnId,
        blocked: to, delivered: [], content, visibility, depth: relayDepth.depth,
      }, liveScope);
      throw depthError(id);
    }
    // A relay may quote several sources. The forward and its receipt must stay inside every audience,
    // including the originating turn. A depth rejection above already records these bounds on its own fact.
    let inherited = scoped;
    if (input.sourceIds?.length) {
      const history = messages.forMember(from.id);
      const scopes = input.sourceIds.map((id) => {
        const m = history.get(id);
        if (!source || m?.topicId !== source.id) throw new HttpError(404, '来源主题里找不到这条消息');
        return m.visibility;
      });
      inherited = narrowVisibility([scoped, liveScope, ...scopes], members.isLocal);
      visibility = narrowVisibility([visibility, inherited], members.isLocal);
      if (to.some((id) => !visibleTo(visibility, id, members.isLocal)))
        throw new HttpError(409, '转发目标不可见来源消息');
    }
    if (person && topic.autoTitle && topic.title === '新主题') {
      // Only an accepted message can name the topic.
      const line = content.trim().split(/\r?\n/)[0]!;
      const called = stripMentionMarks(line.replace(/^(?:@[^\s\u2063]+\u2063\s*)+/, '')).slice(0, 40);
      if (called) topicOwnership(topics).autoTitle(topicId, called);
    }
    const current = !source && live && sameVisibility(visibility, liveScope) ? live : undefined;
    // Only the destination's *default* is specific to that topic. An actual restriction on a
    // reply, a forwarded original or the sending turn still protects both ends.
    let receiptScope = visibility;
    if (source && !elsewhere(source.id) && requested === undefined && visibleTo(inherited)) {
      receiptScope = startingVisibility(source, from.id, explicitTo, inherited);
      // Even a read-only visitor must not see a summary of a local delivery.
      if (visibility === 'local' && visibleTo(receiptScope) && !members.onlyLocalParticipants(source.id)) receiptScope = 'local';
    }
    const place = source && receiptPlace(source, input, live, receiptScope, sourceFloorScope);
    const relay = place && { ...place, receiptId: place.carrier?.messageId || newId('msg') };
    const canClaimLocal = !live || Boolean(live.messageId);
    const settleUnread = !!(agent && canClaimLocal && !relay && !quote && replyTo && answered && sameVisibility(answered.visibility, visibility)
      && isUnreadAddressed.get(topicId, from.id, replyTo) !== undefined);
    const claim = canClaimLocal && !relay && !quote && replyTo
      && ((current !== undefined && kernel.hasIndependentClaim(current, replyTo))
        || (current !== undefined && kernel.hasOutsideRead(current, replyTo)) || settleUnread) ? replyTo : undefined;
    const publishChange = (published: Message) => {
      if (relayDepth) {
        setDepth(published.id, relayDepth.depth);
        handoffs.inherit(published.id, authority);
      }
      if (settleUnread) read(from.id, [replyTo!]);
      if (input.gather) waits.register(published);
      if (claim) waits.recordClaim(published);
      recordChange?.(published);
      if (current) kernel.recordIndependentPost(current, published, 'post');
      if (current && claim) kernel.recordIndependentClaim(current, claim);
    };
    const written: string[] = [];
    let message: Message;
    try {
      const storedAttachments = attachments?.length
        ? attachments.map((item) => {
          if (typeof item === 'string') return item;
          const saved = messages.saveAttachment(topicId, item.name, item.data);
          written.push(saved.path);
          return saved.path;
        })
        : undefined;
      // Said is said: the message is in the channel at once. Who it asks decides who is woken to read it.
      message = messages.publish({
        ...(returning ? { id: returning.replyId } : input.id ? { id: input.id } : {}),
        topicId, from, source: input.source, content: person ? stripMentionMarks(content) : content, to, visibility,
        replyTo: quote ? undefined : replyTo,
        ...(threadable !== undefined ? { threadable } : {}), ...(storedAttachments ? { attachments: storedAttachments } : {}),
        parts: relay ? [...(parts ?? []), {
          // The conversation of a remote topic is not here to leave a receipt in.
          type: 'reference', dir: 'in', address: elsewhere(relay.topic.id) ? address.topic(relay.topic.id) : address.message(relay.topic.id, relay.receiptId), title: relay.topic.title,
        }] : citation ? [...(parts ?? []), citation] : parts,
        ...(note ? { note } : {}), ...(returning ? { read: [returning.source.id] } : claim ? { read: [claim] } : {}),
      }, publishChange);
    } catch (error) {
      for (const path of written) removePathSync(join(topic.dir, path), { force: true });
      throw error;
    }
    if (relay && !elsewhere(relay.topic.id)) {
      leaveReceipt({ ...relay, from }, {
        type: 'reference', dir: 'out', address: address.message(topicId, message.id), title: topic.title,
        recipients: to.map((id) => rows.find((p) => p.id === id)?.name ?? id), summary: relayBrief(content, summary),
      });
    }
    if (settleUnread) channelUpdated(topicId);
    void wake(topicId);
    return { message, targets: to };
  };

  const checkTargets: A2A['checkTargets'] = (topicId, targets) => {
    const rows = members.participants(topicId);
    const receives = canReceive(rows);
    for (const id of targets) {
      if (receives(id)) continue;
      const member = members.get(id);
      if (!member) {
        const participant = rows.find((m) => m.id === id);
        if (participant) throw new Error('成员 ' + participant.name + ' 未声明接收消息');
        throw new Error(`成员已经不在了：${id}`);
      }
      if (!member.enabled) throw new Error(`成员 ${member.name} 停用了`);
      if (!members.canReceive(id)) throw new Error(`成员 ${member.name} 未声明接收消息`);
      if (!worksIn(topicId)(id)) throw new Error(`成员 ${member.name} 不在这个主题的成员里`);
    }
  };

  type LocalPostContext = {
    rawContent: string;
    gather?: boolean;
    fromTopic?: string;
    fromThread?: string;
    summary?: string;
    sourceIds?: string[];
    requireRecipient?: boolean;
  };
  const localPosts = new WeakMap<Caller, LocalPostContext>();
  const consumeLocalPost = (caller: Caller): LocalPostContext | undefined => {
    const context = localPosts.get(caller);
    if (context) localPosts.delete(caller);
    return context;
  };

  const post: A2A['post'] = async ({ topicId, from, content, replyTo, targets, gather, fromTopic, fromThread, summary, sourceIds, requireRecipient }: PostInput): Promise<PostResult> => {
    const topic = topics.get(topicId), sender = { kind: 'member' as const, id: from };
    if (!topic || topic.deletedAt !== null) throw new HttpError(404, '没有这个主题');
    if (topic.archivedAt !== null) throw new HttpError(409, '主题已归档');
    const words = content.trim();
    if (!words) throw new HttpError(400, '消息不能为空');
    const speaker = isPerson(from) ? undefined : members.get(from);
    if (!isPerson(from) && !(speaker?.kind === 'agent' && usable(from))) {
      throw new HttpError(403, `没有权限以 ${from} 的身份往「${topic.title}」发消息`);
    }
    const { source, live } = outgoingTurn(sender, fromTopic, topicId);
    if (fromTopic && fromTopic !== topicId && (!source || source.deletedAt !== null)) {
      throw new HttpError(404, '没有这个来源主题');
    }
    const away = Boolean(elsewhere(topicId));
    if (!isPerson(from)) {
      if (!source || away) {
        if (!worksIn(topicId)(from)) throw new HttpError(403, `机主没有让你在「${topic.title}」里工作，不能往那里发消息`);
      } else if (!worksIn(source.id)(from)) {
        throw new HttpError(403, `机主没有让你在「${source.title}」里工作，不能从那里发消息`);
      }
    }
    // Everything about where it comes from is settled before dispatch: on an async remote send the turn may end meanwhile.
    const visibility = live ? kernel.visibilityOf(live) : undefined;
    if (away) {
      if (gather) throw new ArgsError('这个主题在另一台机器上，不支持 gather。去掉它再发，对方答复后会再叫你');
      if (sourceIds?.length) throw new ArgsError('不能把消息转发到另一台机器上的主题，请把要说的写进正文');
      if (Array.isArray(visibility) || visibility === 'local') throw new HttpError(409, '这一轮的内容只给部分人看，不能发到另一台机器上');
    }
    const sourceFloorScope = away && source && !elsewhere(source.id) && fromThread !== undefined ? requireSourceFloor(source, fromThread, from) : undefined;
    const place = away && source && receiptPlace(source, { replyTo, fromThread }, live, visibility, sourceFloorScope);
    const rows = members.participants(topicId);
    let sendTargets: string[] | undefined = targets;
    if (away) {
      // Whom it names is settled here, by the @ names of this host. An empty list calls nobody.
      sendTargets = [...new Set(resolveTargets(rows, targets) ?? namedIn(rows, words, sender))];
      checkTargets(topicId, sendTargets);
      if (requireRecipient && !sendTargets.length) throw new HttpError(409, '没有可见且能接收此消息的成员。请指定可在该主题接手的成员。');
    }
    const caller: Caller = isPerson(from) ? {} : { member: speaker!, topicId: source?.id ?? topicId };
    localPosts.set(caller, { rawContent: content, gather, fromTopic, fromThread, summary, sourceIds, requireRecipient });
    let dispatched: { result: unknown; remote: boolean };
    try {
      dispatched = await invokeChannelSend(ctx.get('entry'), {
        id: topicId,
        content: isPerson(from) ? stripMentionMarks(words) : words,
        ...(replyTo === undefined ? {} : { replyTo }),
        ...(sendTargets === undefined ? {} : { targets: sendTargets }),
      }, caller);
    } finally {
      localPosts.delete(caller);
    }
    if (!dispatched.remote) {
      const local = dispatched.result as { message: Message; targets: string[] };
      return { message: local.message, targets: local.targets };
    }
    const raw = dispatched.result && typeof dispatched.result === 'object'
      ? dispatched.result as { message?: unknown; targets?: unknown; waiting?: unknown } : undefined;
    const rawMessage = raw?.message;
    const validMessage = rawMessage && typeof rawMessage === 'object' && typeof (rawMessage as Message).id === 'string' && (rawMessage as Message).id.trim().length > 0
      ? rawMessage as Message : undefined;
    const explicitWaiting = raw?.waiting === true && rawMessage === undefined;
    if (!validMessage && !explicitWaiting) {
      throw new HttpError(502, '对方宿主返回了无法确认的发送结果，消息状态未确认，请勿重复发送');
    }
    const resultTargets = Array.isArray(raw?.targets)
      ? raw.targets.filter((id): id is string => typeof id === 'string') : (sendTargets ?? []);
    const result: PostResult = validMessage
      ? { message: validMessage, targets: resultTargets, remote: true }
      : { targets: resultTargets, waiting: true, remote: true };
    if (!source) {
      if (live) kernel.recordIndependentPost(live, { id: validMessage?.id ?? '', replyTo: replyTo ?? null }, 'post');
    } else if (place && !elsewhere(source.id)) {
      // It has arrived over there. Whatever became of the source topic meanwhile, saying that it failed would have it sent twice.
      try {
        const now = topics.get(source.id);
        if (!now || now.deletedAt !== null || now.archivedAt !== null) throw new Error('来源主题已归档或删除');
        leaveReceipt({ ...place, topic: now, receiptId: newId('msg'), from: sender }, {
          type: 'reference', dir: 'out', address: validMessage ? address.message(topicId, validMessage.id) : address.topic(topicId), title: topic.title,
          recipients: (validMessage ? resultTargets : (sendTargets ?? [])).map((id) => members.get(id)?.name ?? rows.find((p) => p.id === id)?.name ?? id), summary: relayBrief(words, summary),
        });
      } catch (error) {
        log('a2a', `no receipt in ${source.id} for what was sent on to ${topicId}`, errorText(error));
      }
    }
    return result;
  };

  let handoffs!: ReturnType<typeof blockedHandoffs>;

  /**
   * Whether an agent reply without explicit recipients answers the owner.
   * "Unnamed means to the owner" only holds when the member directly answers the owner, or lands in an
   * owner-headed floor where it was addressed on the floor head AND either could have mentioned its trigger
   * yet chose not to (another conversational participant), or received an explicit closure / owner-present
   * signal (its own gather completion receipt, or a card answered by the owner). Replies to non-conversational
   * notices (background jobs, reminders, operational plugins, peer quorum cards) cannot mention their sender,
   * so their empty `to` expresses no intent to report back to the owner.
   */
  const answeredByOwner = (m: Message): boolean =>
    m.parts.some((part) => part.type === 'card' && part.state === 'answered' && part.answer?.by === OWNER_ID);

  const answersOwner = (
    senderId: string,
    answeredIds: readonly string[],
    floorId: string | undefined,
    visibility: Message['visibility'],
    parts?: readonly Part[],
  ): boolean => {
    if (!visibleTo(visibility, OWNER_ID, members.isLocal)) return false;
    if (parts?.some((part) => part.type === 'card' && part.state === 'pending')) return false;
    const answered = answeredIds.map((id) => messages.stored(id)).filter((m): m is Message => !!m);
    if (answered.some((m) => m.from.kind === 'member' && m.from.id === OWNER_ID)) return true;
    if (!floorId) return false;
    const head = messages.stored(floorId, { includeDeleted: true });
    if (!(head?.from.kind === 'member' && head.from.id === OWNER_ID && head.to.includes(senderId))) return false;
    return answered.some((m) =>
      (m.from.kind === 'member' && m.from.id !== senderId && isConversationalSender(m.from))
      || waits.isReceipt(m.id, senderId)
      || answeredByOwner(m));
  };

  const kernelHooks: TurnKernelHooks = {
    resolveReplyRelay(live, { outcome, text, fullyClaimed, visibility, previous }) {
      // A completed reply can call the agents it names. A failure goes back to agents still awaiting a reply,
      // except the writers of failed replies: two members that fail do not go on telling each other. A message a
      // plugin sent on a member's behalf (`answerTo`, e.g. a card inviting signers) is awaited by that member.
      const rows = members.participants(live.topicId);
      const receives = canReceive(rows);
      const awaiting = (m: Message) => m.parts.map((part) => 'answerTo' in part ? part.answerTo : undefined).find((id) => typeof id === 'string')
        ?? (m.from.kind === 'member' ? m.from.id : undefined);
      const asked = () => [...new Set(live.unclaimed.map((id) => messages.stored(id)).flatMap((m) => {
        const id = m && m.status !== 'failed' ? awaiting(m) : undefined;
        return id ? [id] : [];
      }))]
        .filter((id) => id !== live.memberId && !isPerson(id) && usable(id) && receives(id));
      const canRelay = outcome === 'completed' && text && !fullyClaimed && !live.followUpOf;
      let note: string | undefined;
      let to = outcome === 'failed' ? asked() : canRelay ? namedIn(rows, text, { kind: 'member', id: live.memberId },
        (name) => { note = '无法投递，当前主题没有这个点名：' + name; }) : [];
      to = to.filter((id) => receives(id) && visibleTo(visibility, id, members.isLocal));
      const topic = !previous && canRelay ? topics.get(live.topicId) : undefined;
      const nextVisibility = topic ? startingVisibility(topic, live.memberId, to, visibility) : visibility;
      if (canRelay && !note && !to.length && answersOwner(live.memberId, live.read, live.thread, nextVisibility, live.parts)) {
        to = [OWNER_ID];
      }
      const handover = handOver(live, to, live.replyTo);
      const tooDeep = handover.tooDeep;
      const intended = to;
      if (tooDeep) to = to.filter(isPerson);
      return { to, note, tooDeep, depth: handover.depth, authority: authorityFor(live, live.memberId), canRelay: !!canRelay, intended, previous, visibility: nextVisibility };
    },
    takeOverFailure(live, { error, relay }) {
      if (!continuations.size) return false;
      const defaultRecipients = relay.to.filter((memberId) => !waits.pendingForLive(live, memberId));
      const info: TurnFailureTakeOver = {
        topicId: live.topicId, memberId: live.memberId, replyId: live.messageId, turnId: live.turnId,
        error, depth: relay.depth, visibility: relay.visibility, defaultRecipients,
      };
      for (const handler of continuations) {
        if (!handler.takeOverFailure) continue;
        try {
          if (handler.takeOverFailure(info)) return true;
        } catch (err) {
          ctx.runtime.onError('a2a.takeOverFailure', err);
        }
      }
      return false;
    },
    onReplyClosed(live, message, relay) {
      setDepth(message.id, relay.depth);
      handoffs.inherit(message.id, relay.authority);
      const blocked = relay.intended.filter((id) => !message.to.includes(id));
      if (relay.tooDeep && relay.canRelay && blocked.length) handoffs.record({
        kind: 'reply', authority: relay.authority, from: live.memberId, sourceTopicId: live.topicId, sourceMessageId: message.id,
        sourceThread: live.thread, topicId: live.topicId, thread: live.thread, turnId: live.turnId,
        blocked, delivered: message.to, content: message.content, visibility: relay.visibility, depth: relay.depth,
      });
      if (relay.previous) redeliver(message, relay.to);
    },
    onReplyTooDeep(live, visibility) {
      const ref = live.thread ? sourceFloorRef(live.topicId, live.thread) : undefined;
      messages.publish({
        topicId: live.topicId, from: { kind: 'system', id: 'a2a' }, content: '接力深度已达上限，没有继续往下交。',
        visibility, threadable: false, ...(ref ? { parts: [ref] } : {}),
      });
    },
    onChannelUpdated: (topicId) => channelUpdated(topicId),
    onTurnIdle: (topicId, opts) => {
      if (!opts?.canceledMemberId) {
        void wake(topicId);
        return;
      }
      if (kernel.isStopped() || held || !canWake(topicId)) return;
      const member = members.get(opts.canceledMemberId);
      if (!member || !usable(member.id) || !worksIn(topicId)(member.id) || !member.adapter) return;
      dispatchTurn(topicId, member, true);
      channelUpdated(topicId);
    },
    onTurnSettled(live, outcome, settled) {
      if (!live.messageId) return;
      waits.settled(live);
      read(live.memberId, settled);
      const through = scanned.get(live);
      if (outcome === 'completed' && live.dispatchedAt !== undefined && through !== undefined) setCursor(live.topicId, live.memberId, through);
      if (live.origin !== 'host' || live.followUpOf) return;
      const pair = key(live.topicId, live.memberId);
      const failed = stalled.get(pair) ?? new Map<string, StalledInput>();
      for (const id of live.delivered) failed.delete(id);
      if (outcome !== 'completed') for (const id of live.unclaimed) failed.set(id, { state: outcome, replyId: live.messageId });
      if (failed.size) stalled.set(pair, failed);
      else stalled.delete(pair);
    },
    onTurnEnded(turn) {
      waits.schedule(turn.topicId);
      handoffs.schedule();
    },
    isHeld: () => held,
    canAcceptSelfTurn: (topicId, memberId) => canWake(topicId) && !held && !interrupted.has(key(topicId, memberId)),
    canFollowUp: (topicId, memberId) => !held && canWake(topicId) && usable(memberId) && worksIn(topicId)(memberId),
    worksIn: (topicId, memberId) => worksIn(topicId)(memberId),
  };

  const start = (interruptedTurns: { turn: TurnRecord }[]) => {
    const outstanding = db.prepare(`SELECT topic_id, member_id, json_group_array(message_id) AS ids
      FROM a2a_addressed WHERE read_at IS NULL GROUP BY topic_id, member_id`);
    for (const row of outstanding.all() as { topic_id: string; member_id: string; ids: string }[]) {
      if (members.get(row.member_id)?.kind !== 'agent') continue;
      const { failed } = kernel.failedInputs(row.topic_id, row.member_id, new Set(JSON.parse(row.ids)));
      if (failed.size) stalled.set(key(row.topic_id, row.member_id), failed);
    }
    for (const { turn } of interruptedTurns) {
      const pair = key(turn.topicId, turn.memberId);
      if (!interrupted.has(pair)) interrupted.set(pair, { turn });
    }
    const savedRetries = db.prepare('SELECT reply_id, topic_id, member_id, turn_id, queued_at FROM a2a_retries ORDER BY rowid');
    for (const row of savedRetries.all() as Row[]) {
      const request = {
        replyId: row.reply_id as string,
        topicId: row.topic_id as string,
        memberId: row.member_id as string,
        turnId: row.turn_id as string,
        queuedAt: row.queued_at as number,
      };
      if (messages.stored(request.replyId)?.turnId !== request.turnId) {
        deleteRetryRow.run(request.replyId);
        continue;
      }
      const pair = key(request.topicId, request.memberId);
      const queue = retryQueue.get(pair);
      if (queue) queue.push(request);
      else retryQueue.set(pair, [request]);
    }
    // Upgrade existing topics without marking the whole history unread. Keep what was already waiting for the owner.
    const ownerPositions = cursorsOf(OWNER_ID);
    const firstWaiting = positions(db.prepare(`
      SELECT topic_id, MIN(seq) AS seq FROM a2a_addressed WHERE member_id = ? AND read_at IS NULL GROUP BY topic_id
    `).all(OWNER_ID) as { topic_id: string; seq: number }[]);
    store.tx(() => {
      for (const topic of topics.list()) {
        if (ownerPositions.has(topic.id)) continue;
        const first = firstWaiting.get(topic.id);
        seedCursor.run(topic.id, OWNER_ID, first === undefined ? messages.lastSeq(topic.id) : first - 1);
      }
    });
    // The addressed receipts and the read position are independent. The position also marks what the owner
    // has seen in the console, including messages addressed to nobody. Both are bookkeeping of the append itself,
    // so they commit or roll back in the same transaction as the message row.
    ctx.effect(messages.onAppend((message) => {
      const { topicId, from } = message;
      waits.recordClaim(message);
      for (const memberId of message.to) if (!waits.isResult(message, memberId)) addAddressed.run(topicId, message.id, memberId, message.seq!);
      if (from.kind === 'member' && isPerson(from.id) && message.replyTo) read(from.id, [message.replyTo]);
      if (from.kind === 'member' && from.id === OWNER_ID) setCursor(topicId, OWNER_ID, message.seq!);
      else seedCursor.run(topicId, OWNER_ID, 0); // The first message in a new topic establishes its unread baseline.
    }));
    // After the append commits: tell the console the channel's unread count changed.
    ctx.on('message.appended', ({ message }) => channelUpdated(message.topicId));
    // A message already in the channel that is handed to someone because it changed (a card that was answered goes
    // back to whoever sent it) waits for them unread, as if it had just been said to them. That is a person's or a
    // plugin's doing, so no hand-over from member to member led to it.
    ctx.on('message.changed', ({ message, tell }) => {
      if (message.status === 'processing') {
        const live = kernel.liveSlot(message.topicId, message.from.id);
        if (live?.messageId === message.id) live.thread = message.thread ?? undefined;
      }
      if (!tell.length) return;
      redeliver(message, tell);
      db.prepare('DELETE FROM a2a_sent WHERE message_id = ?').run(message.id);
      channelUpdated(message.topicId);
      void wake(message.topicId);
    });
    ctx.on('message.deleted', ({ topicId, id }) => {
      deletionVersion++;
      db.prepare('DELETE FROM a2a_addressed WHERE message_id = ?').run(id);
      db.prepare('DELETE FROM a2a_sent WHERE message_id = ?').run(id);
      db.prepare('DELETE FROM a2a_delivery_grants WHERE message_id = ?').run(id);
      removeQueuedRetries((request) => request.replyId === id);
      kernel.cancelIfAllDeleted(topicId, id);
      channelUpdated(topicId);
    });
    ctx.on('topic.purged', ({ topicIds }) => {
      db.prepare('DELETE FROM a2a_delivery_grants WHERE topic_id IN (SELECT value FROM json_each(?))').run(JSON.stringify(topicIds));
    });
    handoffs = blockedHandoffs(ctx, {
      worksIn: (topicId, memberId) => worksIn(topicId)(memberId),
      running: (turnId) => kernel.isRunningTurn(turnId),
      send: (input, recordChange) => send(input, { recordChange }).message, setDepth,
      ack(memberId, receipt) {
        if (read(memberId, [receipt.messageId]).length) queueMicrotask(() => { if (!kernel.isStopped()) channelUpdated(receipt.topicId); });
      },
      received: (message) => isReadAddressed.get(message.topicId, message.to[0]!, message.id) !== undefined,
    });
  };

  const startWatchers = () => {
    const rosters = new Map(topics.all().map((topic) => [topic.id, topic.members]));
    ctx.on('topic.updated', ({ topic }) => {
      const previous = rosters.get(topic.id);
      rosters.set(topic.id, topic.members);
      const closed = topic.deletedAt !== null || topic.archivedAt !== null;
      if (!closed && previous === topic.members) return;
      const admits = worksIn(topic.id);
      const changed = removeQueuedRetries((request) => request.topicId === topic.id && (closed || !admits(request.memberId)));
      if (changed.size) channelUpdated(topic.id);
      if (closed) {
        void kernel.cancel({ topicId: topic.id }, topic.deletedAt ? '主题已删除' : '主题已归档');
      } else {
        void wake(topic.id);
      }
    });
    ctx.on('members.changed', ({ id, removed }) => {
      reconcileGlobalDefault();
      if (removed || !members.get(id)?.enabled) {
        for (const topicId of removeQueuedRetries((request) => request.memberId === id)) channelUpdated(topicId);
        void kernel.cancel({ memberId: id }, '成员被移除或停用');
      }
      if (members.receiver(id) && ctx.runtime.ready) {
        const unreadTopics = new Set(pending({ memberId: id }).map(({ messageId }) => messages.stored(messageId)?.topicId));
        for (const topicId of unreadTopics) if (topicId) void wake(topicId);
      }
    });
    reconcileGlobalDefault();
    // Let every initial onReady callback finish before counting the grace period for interrupted turns.
    let catchUp: NodeJS.Timeout | undefined;
    const startCatchUp = () => {
      catchUp = setTimeout(() => {
        catchUpReady = true;
        wakeAll();
      }, 1500);
      catchUp.unref();
    };
    if (ctx.runtime.ready) startCatchUp();
    else ctx.on('host.started', startCatchUp);
    ctx.effect(() => clearTimeout(catchUp));
  };

  const methods: Pick<A2A, 'handoffRecipient' | 'checkNewTopicSend' | 'send' | 'post' | 'checkTargets' | 'replyToDelivery' | 'unread' | 'unreadCount' | 'unreadCounts'
    | 'queuedRetries' | 'hold' | 'held' | 'appendDuringHold' | 'readNow' | 'retry' | 'claimInterrupted' | 'markRead' | 'settleFailed' | 'markSeen' | 'defer'
    | 'registerTurnContinuation' | 'notifyTurnContinuation'> = {
  handoffRecipient(topic, opts) {
    const target = typeof topic === 'string' ? topics.get(topic) : topic;
    return target ? handoffRecipient(target, opts) : undefined;
  },
  checkNewTopicSend(input, lead) {
    const { agent, source, live } = outgoingTurn(input.from, input.fromTopic);
    const topic: RecipientTopic = { routing: lead ? { mode: 'fix', target: lead } : undefined };
    const rows = recipientsFor(topic);
    const { to } = sendRecipients(topic, rows, { ...input, targets: resolveTargets(rows, input.targets) },
      input.visibility ?? (live ? kernel.visibilityOf(live) : undefined), !!source);
    if (agent && handOver(live, to).tooDeep) throw depthError();
  },
  send,
  post,
  checkTargets,
  replyToDelivery(sender, credential, content, targets, attachments) {
    const memberId = sender.id;
    if (!members.isRegisteredSender(sender) || !members.receiver(memberId) || kernel.isStopped()) {
      throw new HttpError(403, '回复凭据不属于这个插件成员');
    }
    if (typeof credential !== 'string') throw new HttpError(400, '需要回复凭据');
    const grant = redeemGrant.get(credential, memberId) as DeliveryGrant | undefined;
    if (!grant) throw new HttpError(403, '回复凭据不属于这个插件成员');
    const source = messages.stored(grant.messageId);
    if (!source || !canWake(grant.topicId) || !worksIn(grant.topicId)(memberId) || !deliveryVisible(source, memberId)) {
      throw new HttpError(409, '这次投递已不能回复');
    }
    const already = messages.stored(grant.replyId, { includeDeleted: true });
    if (already) return already;
    const { message } = send({
      topicId: grant.topicId, from: sender, content, targets, attachments, replyTo: source.id,
    }, { returning: { source, replyId: grant.replyId } });
    markDelivered(source, memberId);
    return message;
  },
  unread: (topicId) => pending({ topicId }).flatMap(({ memberId, messageId, failed }) => {
    if (failed || members.get(memberId)?.enabled === false) return [];
    const live = kernel.liveSlot(topicId, memberId);
    if (live?.unclaimed.includes(messageId)) return [];
    const message = messages.stored(messageId);
    const deferred = live && kernel.deferredOf(live)?.has(messageId);
    return message ? [{ memberId, messageId, from: message.from, ...(deferred ? { deferred: true } : {}) }] : [];
  }),
  unreadCount,
  unreadCounts,
  queuedRetries(topicId, viewerId) {
    const history = messages.forMember(viewerId);
    return [...retryQueue.values()].flat()
      .filter((request) => request.topicId === topicId && history.get(request.replyId))
      .map((request) => queuedRetry(request, viewerId));
  },
  hold(on) {
    const changed = held !== on;
    held = on;
    if (changed) ctx.runtime.emit('a2a.holdChanged', { held: on });
    if (!on) wakeAll();
  },
  held: () => held,
  appendDuringHold({ topicId, memberId, turnId }, input) {
    const live = kernel.liveSlot(topicId, memberId);
    if (kernel.isStopped() || !held || live?.turnId !== turnId || !live.messageId || !instances.canAppend(topicId, memberId)) return;
    const { message, targets } = send({
      ...input, topicId, targets: [memberId],
      ...(live.thread ? { fromThread: live.thread } : {}),
      visibility: kernel.visibilityOf(live),
    });
    if (!targets.includes(memberId)) return;
    const batch = [message];
    const member = members.get(memberId)!;
    const prepare = prepareInput({ topicId, turnId, member, messages: batch, append: true, defaultRead: batch.map(({ id }) => id) }, batch);
    void prepare().then(async (input) => {
      if (held && pending({ topicId, memberId }).some(({ messageId }) => messageId === message.id)
        && await appendInput(live, batch, input, turnId)) channelUpdated(topicId);
    }).catch((error) => log('a2a', `append to ${member.name} failed`, errorText(error)));
    return message;
  },
  async readNow(topicId, memberId) {
    if (topics.isArchived(topicId)) throw new HttpError(409, '主题已归档');
    requireHere(topics, topicId);
    if (!worksIn(topicId)(memberId)) throw new HttpError(409, '这个成员不在这个主题的成员名单里');
    const pair = key(topicId, memberId);
    if (readingNow.has(pair)) return;
    readingNow.set(pair, null);
    try {
      if (kernel.liveSlot(topicId, memberId)) {
        await kernel.stop(topicId, memberId);
        if (!(await kernel.whenIdle(topicId, memberId, 10_000))) await kernel.stop(topicId, memberId, { force: true });
      }
      const outstanding = new Set(pending({ topicId, memberId }).map(({ messageId }) => messageId));
      const { postponed } = kernel.failedInputs(topicId, memberId, outstanding);
      readingNow.set(pair, postponed);
      // The console shows stalled receipts; say they are gone even when no turn starts now.
      if (stalled.delete(pair)) channelUpdated(topicId);
    } finally {
      if (readingNow.get(pair) === null) readingNow.delete(pair);
    }
    await wake(topicId);
  },
  retry(topicId, replyId, turnId) {
    const target = retryTarget(topicId, replyId, turnId);
    if (target instanceof HttpError) throw target;
    const memberId = target.member.id, pair = key(topicId, memberId);
    const active = kernel.isBusy(topicId, memberId);
    const queue = retryQueue.get(pair);
    if (active || queue || held) {
      const existing = queue?.find((request) => request.replyId === replyId && request.turnId === turnId);
      if (existing) return { queued: queuedRetry(existing, OWNER_ID), mode: 'replay' };
      const request = { topicId, memberId, replyId, turnId, queuedAt: Date.now() };
      insertRetryRow.run(request.replyId, request.topicId, request.memberId, request.turnId, request.queuedAt);
      if (queue) queue.push(request);
      else retryQueue.set(pair, [request]);
      const queued = queuedRetry(request, OWNER_ID);
      ctx.runtime.emit('turn.retryQueued', request);
      channelUpdated(topicId);
      if (!active) void wake(topicId);
      return { queued, mode: 'replay' };
    }
    const { live, mode } = deliver(topicId, target.member, target);
    return { turn: withDeletedRefs(messages, [kernel.liveView(live)])[0]!, mode };
  },
  claimInterrupted(pairs, notice) {
    return pairs.flatMap((pair) => {
      const recovery = interrupted.get(key(pair.topicId, pair.memberId));
      if (!recovery || (pair.turnId && recovery.turn.id !== pair.turnId)) return [];
      recovery.notice = notice;
      return [recovery.turn];
    });
  },
  markRead(topicId, memberId, messageId) {
    const live = kernel.liveSlot(topicId, memberId);
    if (live?.followUpOf) return 0;
    let taken: string[] = [];
    store.tx(() => {
      const ids = messageId === undefined ? waiting(topicId, memberId).map((m) => m.id)
        : typeof messageId === 'string' ? [messageId] : messageId;
      taken = read(memberId, ids);
      if (messageId === undefined && isPerson(memberId)) setCursor(topicId, memberId, messages.lastSeq(topicId));
      if (live && live.messageId) {
        const visibility = kernel.visibilityOf(live);
        for (const id of taken) {
          const m = messages.stored(id);
          if (m && sameVisibility(m.visibility, visibility)) kernel.recordOutsideRead(live, id);
        }
      }
    });
    channelUpdated(topicId);
    return taken.length;
  },
  settleFailed(topicId, memberId, turnId, messageIds) {
    let taken: string[] = [];
    store.tx(() => {
      const owed = [...new Set(messageIds)].filter((id) => isUnreadAddressed.get(topicId, memberId, id)
        && kernel.failedAttempt(topicId, memberId, id)?.id === turnId);
      taken = read(memberId, owed);
    });
    if (taken.length) channelUpdated(topicId);
    return taken;
  },
  markSeen(topicId, memberId, messageIds) {
    const live = kernel.liveSlot(topicId, memberId);
    if (!live || !live.messageId || live.followUpOf) return;
    const visibility = kernel.visibilityOf(live);
    const depths = messageIds.flatMap((id) => {
      const m = messages.stored(id);
      return m && isUnreadAddressed.get(topicId, memberId, id) && floorOf(m) === live.thread && sameVisibility(m.visibility, visibility) ? [depthOf(id)] : [];
    });
    if (depths.length) kernel.raiseDepth(live, depths);
  },
  defer(topicId, memberId, messageIds) {
    const live = kernel.liveSlot(topicId, memberId);
    if (!live) throw new Error('当前没有进行中的回合，不能延后消息');
    if (!live.messageId) throw new HttpError(409, '当前回合没有待认领的本机消息，不能延后。做不了就在回复里说明');
    const ids = [...new Set(messageIds.map(String).filter(Boolean))];
    if (!ids.length) throw new Error('至少传一条要延后的消息编号');
    for (const id of ids) {
      if (id === live.replyTo) throw new Error(`${id} 是唤醒本轮的触发消息，不能延后；请先完成本轮处理`);
      if (!live.delivered.includes(id) || kernel.hasIndependentClaim(live, id)) throw new Error(`本轮未读到这条消息，不能延后：${id}`);
    }
    // The receipts stay pending. Persist the decision with the attempt before returning to the client.
    kernel.recordDeferred(live, ids.filter((id) => live.unclaimed.includes(id)));
    channelUpdated(topicId);
    return { deferred: ids, remaining: live.read.length, outside: Math.max(0, live.unclaimed.length - live.read.length) };
  },
  registerTurnContinuation(handler) {
    continuations.add(handler);
    return () => {
      if (continuations.delete(handler)) waits.refresh();
    };
  },
  notifyTurnContinuation(topicId) {
    waits.schedule(topicId);
  },
  };

  return {
    kernelHooks,
    start,
    startWatchers,
    worksIn: (topicId: string, memberId: string) => worksIn(topicId)(memberId),
    recentContacts,
    retryExternal,
    pending,
    advanceOwnerCursor(topicId: string) {
      const seq = messages.lastSeq(topicId);
      if (seq > cursorOf(topicId, OWNER_ID)) {
        setCursor(topicId, OWNER_ID, seq);
        channelUpdated(topicId);
      }
    },
    clearOwnerUnread(ids: ReadonlySet<string>) {
      const changed = store.tx(() => {
        const unread = [...unreadCounts(OWNER_ID, ids).keys()];
        for (const id of unread) setCursor(id, OWNER_ID, messages.lastSeq(id));
        return unread;
      });
      // Only the navigation counts changed. Addressed deliveries and channel subscriptions stay untouched.
      topics.status.set('unread', changed, 0);
      return changed.length;
    },
    ...methods,
    consumeLocalPost,
    unreadCounts,
    get handoffs() { return handoffs; },
  };
};
