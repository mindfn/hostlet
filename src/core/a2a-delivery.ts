/** Delivery: who is woken, what they are given, where replies go. Owns the addressed queue, cursors, depth,
 * wake gates, retry queue, prompt composition and the send path. Turn execution lives in a2a-kernel.ts; this
 * module never touches turn tables or instance dispatch primitives. */
import { randomBytes } from 'node:crypto';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import type { Ctx } from '../runtime/runtime.ts';
import { address } from './address.ts';
import { MAX_ATTACHMENT_BYTES } from './attachments.ts';
import { blockedHandoffs } from './blocked-handoffs.ts';
import { configOwnership } from './config.ts';
import { HttpError } from './entry.ts';
import { ljoin, ltext } from './i18n.ts';
import { OWNER_ID } from './members.ts';
import { findMentions, stripMentionMarks } from './mentions.ts';
import { relayBrief, visibleInTurn, visibleTo, withDeletedRefs } from './messages.ts';
import { cleanExternalText, cleanIncomingParts, withExcerpts } from './parts.ts';
import type { Member, Message, Part, Sender, SessionRefresh, Topic } from './types.ts';
import { errorText, log, newId } from './util.ts';
import type { TurnKernel } from './a2a-kernel.ts';
import type {
  A2A, DeliveryGrant, FloorActivity, InterruptedTurn, LiveTurn, MessageReceiver, NewTopicSend, OpenTurnOptions, OtherFloorActivity,
  PreparedInput, PriorAttempt, QueuedRetry, RecipientTopic, RecoveryNotice, RetryMode, RetryRequest, Row, RunningTurn, SendInput, SendOptions,
  TurnInit, TurnKernelHooks, TurnRecord, Unread, WakeGate,
} from './a2a-types.ts';
import { floorExcerpt, floorOf, opensFloor, pairKey, sameVisibility } from './a2a-types.ts';

const BACKGROUND_BUDGET = 6000;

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
      topic_id TEXT NOT NULL, message_id TEXT NOT NULL, member_id TEXT NOT NULL, seq INTEGER NOT NULL, read_at INTEGER,
      PRIMARY KEY (message_id, member_id)
    );
    CREATE INDEX IF NOT EXISTS a2a_addressed_unread ON a2a_addressed (member_id, topic_id) WHERE read_at IS NULL;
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
  const advanceCursor = db.prepare(`INSERT INTO a2a_cursors (topic_id, member_id, seq) VALUES (?, ?, ?)
    ON CONFLICT(topic_id, member_id) DO UPDATE SET seq = MAX(a2a_cursors.seq, excluded.seq)`);
  const setCursor = (topicId: string, memberId: string, seq: number) => {
    advanceCursor.run(topicId, memberId, seq);
  };
  const unreadCount = (topicId: string, memberId: string) => messages.countAfter(topicId, cursorOf(topicId, memberId), memberId);
  const channelUpdated = (topicId: string, silentHandled?: string[]) => {
    const ownerUnread = unreadCount(topicId, OWNER_ID);
    ctx.runtime.emit('channel.updated', {
      topicId, ownerUnread,
      ...(silentHandled?.length ? { silentHandled } : {}),
    });
    topics.status.set('unread', topicId, ownerUnread);
  };
  const queuedRetry = (request: RetryRequest, viewerId: string): QueuedRetry => {
    const active = kernel.liveSlot(request.topicId, request.memberId);
    return { ...request, waitingOnTurnId: active && visibleTo(kernel.visibilityOf(active), viewerId) ? active.turnId : null };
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

  const admittedTo = (topic?: RecipientTopic) => {
    const only = topic?.members;
    return (id: string) => !only?.length || only.includes(id) || isPerson(id);
  };
  const worksIn = (topicId: string) => admittedTo(topics.get(topicId));
  const canWake = (topicId: string) => {
    const topic = topics.get(topicId);
    return !!topic && !topic.deletedAt && topic.archivedAt === null;
  };
  const isPerson = (id: string) => members.get(id)?.kind === 'person';
  const usable = (id: string | null | undefined): id is string => !!id && members.canReceive(id);
  const reconcileGlobalDefault = (): string => {
    const id = config.get<string>('settings', 'a2a.defaultMember');
    if (!id) return '';
    const previous = members.get(id);
    if (usable(id) || (previous && !previous.adapter && members.acceptsDelivery(id))) return id;

    const order = members.list();
    const start = order.findIndex((member) => member.id === id) + 1;
    const next = [...order.slice(start), ...order.slice(0, start)].find((member) => usable(member.id));
    const nextId = next?.id ?? '';
    config.set('settings', 'a2a.defaultMember', nextId);
    const reason = previous ? `原全局默认成员「${previous.name}」已停用。` : '原全局默认成员已移除。';
    const change = next ? `已切换为「${next.name}」。` : '当前没有启用的成员，已清空全局默认。';
    const i18n = ljoin([
      previous ? ltext('host.notice.defaultMember.disabled', { name: previous.name }) : ltext('host.notice.defaultMember.removed'),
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
  const handTo = (live: RunningTurn, ids: string[], read: readonly string[] = ids) => {
    kernel.recordDelivered(live, ids, read, ids.map((id) => depthOf(id)));
  };

  const namedIn = (content: string, by: Sender, include?: (id: string) => boolean) => {
    const person = by.kind === 'member' && isPerson(by.id);
    const handles = [...members.list(), ...members.people()]
      .filter((m) => !include || include(m.id))
      .map((m) => ({ memberId: m.id, handle: m.handle.toLowerCase() }));
    return findMentions(content, handles, { markedOnly: person });
  };

  function* recentContacts(topicId: string): Iterable<string> {
    yield* kernel.recentHostTurnMembers(topicId);
    yield* messages.repliers(topicId);
  }

  /** Resolve a participant's mentions, reply and fallback in that order. An incoming connector cannot answer itself. */
  const conversationTargets = (topic: Topic, from: Sender, content: string, answered: Message | undefined, quoted = false): { to: string[]; note?: string } => {
    const here = admittedTo(topic);
    const connector = isPerson(from.id) ? undefined : from.id;
    const available = (id: string) => id !== connector && usable(id) && here(id);
    const unavailable = (id: string) => {
      const member = members.get(id);
      if (!member) return `成员 ${id} 已移除`;
      if (!member.enabled) return `${member.name} 已停用`;
      if (!members.acceptsDelivery(id)) return `${member.name} 未声明接收消息`;
      return `${member.name} 不在这个主题的成员名单里`;
    };

    const mentioned = connector === undefined ? namedIn(content, from, (id) => id !== from.id) : [];
    let specified = mentioned;
    // The part a message carries may say who a direct reply to it goes to (the member a card was asked on behalf of).
    // A main-line quote keeps the ordinary routing.
    const answerTo = quoted ? undefined : answered?.parts.map((part) => 'answerTo' in part ? part.answerTo : undefined).find((id) => typeof id === 'string');
    if (!specified.length && answerTo && answerTo !== from.id) specified = [answerTo];
    if (!specified.length && answered?.from.kind === 'member'
      && (members.get(answered.from.id)?.kind !== 'plugin' || members.acceptsDelivery(answered.from.id))) {
      specified = answered.from.id === from.id ? answered.to.filter((id) => id !== connector) : [answered.from.id];
    }
    if (specified.length) {
      const to = specified.filter(available);
      if (to.length === specified.length || (!mentioned.length && to.length)) return { to };
      const reasons = specified.filter((id) => !to.includes(id)).map(unavailable).join('、');
      const note = to.length ? `${reasons}，没有投递给它。` : `${reasons}，没有投递，请从 @ 菜单选择其他成员。`;
      return { to, note };
    }

    let previous: string | undefined;
    for (const id of recentContacts(topic.id)) {
      if (id === connector) continue;
      if (available(id)) return { to: [id] };
      if (!members.get(id)?.enabled) continue;
      previous ??= id;
    }
    const other = (id: string | undefined) => id === connector ? undefined : id;
    const topicDefault = topic.defaultMember && members.get(topic.defaultMember)?.enabled ? other(topic.defaultMember) : undefined;
    const configured = topicDefault || (previous ? undefined : other(reconcileGlobalDefault()));
    if (configured && available(configured)) return { to: [configured] };
    if (previous) return { to: [], note: `这个主题里之前交谈的 ${unavailable(previous)}，没有投递，请从 @ 菜单选择成员。` };
    if (configured) return { to: [], note: `默认成员 ${unavailable(configured)}，没有投递，请从 @ 菜单选择成员或更换默认成员。` };

    const avail = members.list().filter((m) => available(m.id));
    if (avail.length === 1) return { to: [avail[0]!.id] };
    const note = avail.length ? '没有设置默认成员，请从 @ 菜单选择成员，或在「成员」页设置默认成员。' : '没有可投递的成员。请先添加或启用成员。';
    return { to: [], note };
  };

  const resolveTargets = (targets: string[] | undefined) => targets?.map((ref) => members.resolve(ref)?.id ?? ref);
  const sendRecipients = (topic: RecipientTopic, { from, content, targets, requireRecipient }: NewTopicSend, visibility: Message['visibility'], handedOver: boolean,
    personRoute?: () => { to: string[]; note?: string }): { to: string[]; note?: string } => {
    const here = admittedTo(topic);
    const sender = from.kind === 'member' ? from.id : undefined;
    const available = (id: string) => usable(id) && here(id);
    const eligible = (id: string) => available(id) && (visibility === 'shadow' ? !isPerson(id) : visibleTo(visibility, id));
    const route = visibility === 'shadow'
      ? { to: targets ?? [] }
      : personRoute?.() ?? { to: targets ?? namedIn(content, from, handedOver ? undefined : (id) => id !== sender && available(id)) };
    const to = [...new Set(route.to)].filter(eligible);
    // A forward supplies the names from its new note, even when that list is empty.
    if (handedOver && !route.to.length && visibility !== 'shadow') {
      const candidates = [topic.defaultMember, config.get<string>('settings', 'a2a.defaultMember'), sender];
      const handler = candidates.find((id): id is string => !!id && !isPerson(id) && eligible(id));
      if (handler) to.push(handler);
    }
    if (!to.length && (handedOver || requireRecipient)) throw new HttpError(409, '没有可见且能接收此消息的成员。请指定可在该主题接手的成员。');
    return { ...route, to };
  };

  const compose = async (init: TurnInit): Promise<string> => {
    const pieces = await ctx.runtime.serial('turn.init', init);
    if (pieces.length) return pieces.join('\n\n');
    return [init.note, ...init.messages.map((m) => withExcerpts(m, m.content))].filter(Boolean).join('\n\n');
  };
  let deletionVersion = 0;
  /** A prompt assembled before a deletion may still be waiting for a hook or for the client to start. */
  const prepareInput = (init: Omit<TurnInit, 'addressed' | 'otherFloorActivity'>, addressed: Message[], scanThrough?: number) => {
    const ids = new Set(addressed.map((m) => m.id));
    for (const m of [...init.messages, ...(init.recent ?? [])]) {
      ids.add(m.id);
      if (m.replyTo) ids.add(m.replyTo);
      if (m.thread) ids.add(m.thread);
    }
    if (init.reply?.thread) ids.add(init.reply.thread);
    let version = -1, deletedCount = -1;
    let input: PreparedInput | undefined;
    return async (refreshed?: SessionRefresh) => {
      if (refreshed) {
        version = -1;
        deletedCount = -1;
      }
      while (version !== deletionVersion) {
        version = deletionVersion;
        const deleted = messages.deletedIds(ids);
        if (deleted.size === deletedCount && init.recent === undefined && input?.cutoff === undefined) continue;
        deletedCount = deleted.size;
        const visible = (m: Message) => !deleted.has(m.id);
        const delivered = addressed.filter(visible);
        const trigger = delivered.at(-1);
        if (!trigger && !init.note) {
          input = undefined;
          break;
        }
        let cutoff: number | undefined;
        const otherFloorActivity = trigger && scanThrough !== undefined ? (limit: number) => {
          const activity = scanOtherFloors(init.topicId, init.member.id, trigger.thread, init.reply?.thread, scanThrough, limit);
          if (activity) cutoff = scanThrough;
          return activity;
        } : undefined;
        const text = await compose({ ...init, ...(refreshed ? { refreshed } : {}), trigger, messages: init.messages.filter(visible), addressed: delivered.map((m) => m.id), ...(init.recent ? { recent: init.recent.filter(visible) } : {}), otherFloorActivity });
        const attachmentPaths = delivered.filter((m) => deliveryVisible(m, init.member.id)).flatMap((m) => m.attachments);
        input = { text, cutoff, ...(attachmentPaths.length ? { attachmentPaths } : {}) };
      }
      return input;
    };
  };

  const handAgain = db.prepare('INSERT INTO a2a_addressed (topic_id, message_id, member_id, seq) VALUES (?, ?, ?, ?) ON CONFLICT (message_id, member_id) DO UPDATE SET read_at = NULL');
  const redeliver = (message: Message, to: string[]) => {
    for (const memberId of to) {
      handAgain.run(message.topicId, message.id, memberId, message.seq ?? 0);
      stalled.get(key(message.topicId, memberId))?.delete(message.id);
    }
  };

  const pending: A2A['pending'] = ({ topicId, memberId }) => {
    const columns = ['read_at IS NULL', topicId !== undefined && 'topic_id = ?', memberId !== undefined && 'member_id = ?'].filter(Boolean);
    const args = [topicId, memberId].filter((id): id is string => id !== undefined);
    return db.prepare(`SELECT message_id AS messageId, member_id AS memberId FROM a2a_addressed
      WHERE ${columns.join(' AND ')} ORDER BY seq`).all(...args) as Pick<Unread, 'messageId' | 'memberId'>[];
  };
  const waiting = (topicId: string, memberId: string) => pending({ topicId, memberId })
    .map(({ messageId }) => messages.stored(messageId)).filter((m): m is Message => !!m);
  const wakeGates = new Set<WakeGate>();
  // Rebuild only for pairs with outstanding receipts. This cache never decides whether an item was settled.
  const stalled = new Map<string, Set<string>>();
  const awaitingDelivery = (topicId: string, memberId: string) => {
    const failed = stalled.get(key(topicId, memberId));
    return waiting(topicId, memberId).filter(({ id }) => !failed?.has(id));
  };
  /** The channel position through which an ordinary batch scanned the member's background. */
  const scanned = new WeakMap<RunningTurn, number>();
  const dispatchable = (topicId: string, memberId: string, batch = awaitingDelivery(topicId, memberId)) => {
    if (!wakeGates.size || !batch.length) return batch;
    const heldIds = new Set<string>();
    for (const gate of wakeGates) {
      for (const id of gate(topicId, memberId, batch)) heldIds.add(id);
    }
    return batch.filter((message) => !heldIds.has(message.id));
  };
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
  const deliveryVisible = (message: Message, memberId: string) =>
    message.visibility === 'shadow' ? message.to.includes(memberId) : visibleTo(message.visibility, memberId);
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
  /** People, agents, persona plugins and bidirectional connectors (e.g. IM bridges) participate in dialogue. */
  const isConversationalSender = (from: Sender): boolean => {
    if (from.kind !== 'member') return false;
    const sender = members.get(from.id);
    if (!sender) return false;
    return sender.kind === 'person' || sender.kind === 'agent'
      || (sender.kind === 'plugin' && (!!sender.persona || members.acceptsDelivery(from.id)));
  };
  /** Notices from the system or a non-conversational plugin are operational noise for anyone but their recipients. */
  const isOperationalNotice = (m: Message): boolean => {
    if (m.from.kind === 'system') return true;
    if (m.from.kind !== 'member') return false;
    const sender = members.get(m.from.id);
    return sender ? !isConversationalSender(m.from) : m.threadable === false;
  };
  const unreadInTopic = db.prepare(`
    SELECT DISTINCT message_id AS id FROM a2a_addressed
    WHERE topic_id = ? AND read_at IS NULL AND message_id IN (SELECT value FROM json_each(?))
  `);
  const unreadForMemberInTopic = db.prepare(`
    SELECT DISTINCT message_id AS id FROM a2a_addressed
    WHERE topic_id = ? AND member_id = ? AND read_at IS NULL AND message_id IN (SELECT value FROM json_each(?))
  `);
  /**
   * Single generic rule shared by message output (`silentHandled`) and `openingContext`.
   * A main-line, non-conversational, non-card notice can fold when its relevant recipients have read
   * it, no running turn is handling it, and no visible positioned reply claims it.
   */
  const silentlyHandledIds = (
    items: readonly Message[],
    scope: string | { memberId: string; visibility: Message['visibility'] },
  ): Set<string> => {
    const byTopic = new Map<string, string[]>();
    const recipientId = typeof scope === 'object' ? scope.memberId : undefined;
    for (const m of items) {
      if (m.seq === null || m.deletedAt !== undefined || m.thread !== null || !m.to.length) continue;
      if (recipientId !== undefined && !m.to.includes(recipientId)) continue;
      if (!isOperationalNotice(m) || m.parts.some((part) => part.type === 'card')) continue;
      let ids = byTopic.get(m.topicId);
      if (!ids) {
        ids = [];
        byTopic.set(m.topicId, ids);
      }
      ids.push(m.id);
    }
    const result = new Set<string>();
    for (const [topicId, ids] of byTopic) {
      const active = new Set<string>();
      if (recipientId !== undefined) {
        const live = kernel.liveSlot(topicId, recipientId);
        if (live) for (const id of live.unclaimed) active.add(id);
      } else {
        for (const live of kernel.runningValues()) {
          if (live.topicId !== topicId) continue;
          for (const id of live.unclaimed) active.add(id);
        }
      }
      const remaining = ids.filter((id) => !active.has(id));
      if (!remaining.length) continue;
      const json = JSON.stringify(remaining);
      const unreadRows = (recipientId !== undefined
        ? unreadForMemberInTopic.all(topicId, recipientId, json)
        : unreadInTopic.all(topicId, json)) as { id: string }[];
      const unread = new Set(unreadRows.map((row) => row.id));
      const readOnly = remaining.filter((id) => !unread.has(id));
      if (!readOnly.length) continue;
      const claimed = messages.claimedIds(topicId, readOnly, scope);
      for (const id of readOnly) {
        if (!claimed.has(id)) result.add(id);
      }
    }
    return result;
  };
  const silentHandledForOwner = (ids: readonly string[]) => {
    const visible = ids.map((id) => messages.stored(id))
      .filter((message): message is Message => !!message && visibleTo(message.visibility, OWNER_ID));
    return [...silentlyHandledIds(visible, OWNER_ID)];
  };
  const withSilentHandled: A2A['withSilentHandled'] = (items, viewerId) => {
    const silent = silentlyHandledIds(items, viewerId);
    if (!silent.size) return items;
    return items.map((message) => silent.has(message.id) ? { ...message, silentHandled: true as const } : message);
  };
  /** An empty message whose only payload is outgoing cross-topic references. */
  const isPureOutgoingReceipt = (m: Message) => !m.content.trim() && !m.attachments.length
    && m.parts.some((part) => part.type === 'reference' && part.dir === 'out')
    && !m.parts.some((part) => part.type === 'card' || part.type === 'excerpt'
      || (part.type === 'reference' && part.dir !== 'out') || (part.type === 'text' && part.text.trim()));
  const isFilteredBystander = (m: Message, memberId: string, { includeConversationInputs = false } = {}) =>
    !m.to.includes(memberId) && (isPureOutgoingReceipt(m) || (m.to.length > 0 && isOperationalNotice(m)
      && !(includeConversationInputs && m.from.kind === 'member' && members.get(m.from.id)?.needsHandling)));

  const scanOtherFloors = (topicId: string, memberId: string, inputThread: string | null, replyThread: string | undefined,
    cutoff: number, limit: number): OtherFloorActivity | undefined => {
    const previous = kernel.latestActivityCutoff(topicId, memberId);
    if (previous !== undefined && previous >= cutoff) return;
    // Without a confirmed scan, use one ordinary history page without claiming it is an exact delta.
    const recent = previous === undefined;
    const candidates = messages.after(topicId, previous ?? 0, memberId, cutoff, recent ? { latest: 50 } : undefined);
    const groups = new Map<string | null, FloorActivity | null>();
    for (const m of candidates) {
      if (m.thread === inputThread || m.thread === replyThread || m.id === inputThread || m.id === replyThread
        || m.to.includes(memberId) || isFilteredBystander(m, memberId, { includeConversationInputs: true })) continue;
      const seq = m.seq!;
      let group = groups.get(m.thread);
      if (group === undefined) {
        const head = m.thread ? messages.stored(m.thread) : undefined;
        group = m.thread && (head?.seq == null || !visibleTo(head.visibility)) ? null
          : { thread: m.thread, headSeq: head?.seq ?? undefined, authors: [], count: 0, from: seq, to: seq };
        groups.set(m.thread, group);
      }
      if (!group) continue;
      group.count++;
      group.to = seq;
      if (!group.authors.some(({ id, kind }) => id === m.from.id && kind === m.from.kind)) group.authors.push(m.from);
    }
    const ranked = [...groups.values()].filter((group) => group !== null).sort((a, b) => b.to - a.to);
    const remaining = ranked.slice(limit);
    const omitted = remaining.length ? { count: remaining.length, from: remaining.reduce((first, group) => Math.min(first, group.from), cutoff) } : undefined;
    return { recent, floors: ranked.slice(0, limit), omitted };
  };
  const backgroundChars = (m: Message) => [...withExcerpts(m, m.content)].length;
  const highestFloorSeq = (floor: string, given: readonly Message[]) => given.reduce((highest, m) =>
    m.seq !== null && (m.id === floor || m.thread === floor) ? Math.max(highest, m.seq) : highest, 0);

  /**
   * How far `shown` carries a member's progress in one floor: walk the floor messages the member can see after
   * `progress` through the highest shown one. What was neither shown nor left out with an omission notice (`omitted`)
   * stops the walk — unless it is filtered bystander noise, or an addressed message with its own read receipt.
   */
  const coveredThrough = (topicId: string, memberId: string, floor: string, progress: number, shown: readonly Message[],
    omitted: readonly Message[] = []): number => {
    const top = highestFloorSeq(floor, shown);
    if (top <= progress) return progress;
    const ids = new Set(shown.map((m) => m.id));
    for (const m of omitted) ids.add(m.id);
    for (const m of messages.after(topicId, progress, memberId, top, { floor, visibility: [memberId] })) {
      if (ids.has(m.id) || isFilteredBystander(m, memberId)) continue;
      // A receipt covers this message once the preceding gap has been accounted for.
      if (m.to.includes(memberId) && isReadAddressed.get(topicId, memberId, m.id)) continue;
      return m.seq! - 1;
    }
    return top;
  };

  /**
   * How far this member has got in one floor, from verifiable delivery evidence only: what a dispatched turn input
   * or append handed it (`delivered` in the turn trace), or a continuous in-turn `topic_read` page of the floor
   * that reached back past the standing progress. Reading one addressed message or writing in the floor proves
   * neither. Without evidence this returns 0 and the first-visit path fills recent background instead.
   */
  const floorProgress = (topicId: string, memberId: string, floor: string): number => {
    const live = kernel.liveSlot(topicId, memberId);
    const liveDelivered = live ? kernel.deliveredSeqOf(live, floor) : 0;
    return Math.max(liveDelivered, kernel.completedFloorSeq(topicId, memberId, floor) ?? 0);
  };

  const selectDirectTargets = (topicId: string, memberId: string, visibility: Message['visibility'], batch: readonly Message[], floor: string | null,
    progressSeq: number, mode: { firstVisitFloor?: boolean; opening?: boolean; replay?: boolean }) => {
    const batchIds = new Set(batch.map((m) => m.id));
    const directTargets: Message[] = [];
    const directIds = new Set<string>();
    for (const m of batch) {
      if (!m.replyTo || batchIds.has(m.replyTo) || directIds.has(m.replyTo)) continue;
      const target = messages.stored(m.replyTo);
      if (!target || target.topicId !== topicId || target.seq === null || !visibleInTurn(target.visibility, memberId, visibility)) continue;
      if (mode.firstVisitFloor || mode.opening || mode.replay || (target.id !== floor && target.thread !== floor) || target.seq > progressSeq) {
        directTargets.push(target);
        directIds.add(target.id);
      }
    }
    return { batchIds, directTargets, directIds };
  };

  const selectFloorHead = (topicId: string, memberId: string, visibility: Message['visibility'], floor: string | null,
    batchIds: ReadonlySet<string>, directIds: ReadonlySet<string>, mode: { firstVisitFloor?: boolean; opening?: boolean }) => {
    if (floor === null || !(mode.firstVisitFloor || mode.opening)) return undefined;
    const head = messages.stored(floor);
    return head && head.topicId === topicId && head.seq !== null && visibleInTurn(head.visibility, memberId, visibility)
      && !batchIds.has(head.id) && !directIds.has(head.id) ? head : undefined;
  };

  /**
   * What is handed to a member now: its addressed batch, the originals it directly answers, and the last few
   * bystander messages of the same floor through the cutoff, within `a2a.recent` slots and the character budget.
   * The floor head reserves background room before any general background; on an opening it is placed above the line.
   */
  const windowFor = (topicId: string, memberId: string, batch: Message[], cutoff: number, progressSeq: number, opening: boolean, before?: number)
    : Pick<TurnInit, 'messages' | 'skipped'> & { omitted: Message[]; usedSlots: number; usedChars: number; openingHead?: Message } => {
    const floor = batch[0]!.thread;
    const visibility = batch[0]!.visibility;
    const firstVisitFloor = floor !== null && progressSeq === 0;
    const { batchIds, directTargets, directIds } = selectDirectTargets(topicId, memberId, visibility, batch, floor, progressSeq, { firstVisitFloor, opening });
    const floorHead = selectFloorHead(topicId, memberId, visibility, floor, batchIds, directIds, { firstVisitFloor, opening });
    const pool = messages.after(topicId, progressSeq, memberId, cutoff, { floor, visibility })
      .filter((m) => !batchIds.has(m.id) && !directIds.has(m.id) && m.id !== floorHead?.id && !m.to.includes(memberId)
        && visibleInTurn(m.visibility, memberId, visibility) && !isFilteredBystander(m, memberId));
    const limit = config.get<number>('settings', 'a2a.recent');
    const kept: Message[] = [];
    const omitted: Message[] = [];
    let usedSlots = 0;
    let usedChars = 0;
    let openingHead: Message | undefined;
    const headAboveLine = floorHead !== undefined && opening && before !== undefined && floorHead.seq! < before;
    if (floorHead) {
      if (usedSlots < limit && backgroundChars(floorHead) <= BACKGROUND_BUDGET) {
        usedSlots++;
        usedChars += backgroundChars(floorHead);
        if (headAboveLine) openingHead = floorHead;
        else kept.push(floorHead);
      } else if (!headAboveLine) omitted.push(floorHead);
    }
    const newestFirst = [...pool].reverse();
    for (let i = 0; i < newestFirst.length; i++) {
      const m = newestFirst[i]!;
      if (usedSlots < limit && usedChars + backgroundChars(m) <= BACKGROUND_BUDGET) {
        kept.push(m);
        usedSlots++;
        usedChars += backgroundChars(m);
      } else {
        omitted.push(...newestFirst.slice(i));
        break;
      }
    }
    omitted.sort((a, b) => a.seq! - b.seq!);
    return {
      messages: [...batch, ...directTargets, ...kept].sort((x, y) => x.seq! - y.seq!),
      omitted,
      ...(omitted.length ? { skipped: { count: omitted.length, from: omitted[0]!.seq!, to: omitted.at(-1)!.seq! } } : {}),
      usedSlots,
      usedChars,
      ...(openingHead ? { openingHead } : {}),
    };
  };

  const openingContext = (topicId: string, memberId: string, before: number, floor: string | null, visibility: Message['visibility'],
    excludeIds: ReadonlySet<string>, usedSlots: number, usedChars: number, reservedHead?: Message): Pick<TurnInit, 'recent' | 'earlier'> & { omitted?: Message[] } => {
    const visible = messages.floorBefore(topicId, before, memberId, floor, visibility)
      .filter((m) => visibleInTurn(m.visibility, memberId, visibility) && !excludeIds.has(m.id) && !isFilteredBystander(m, memberId));
    const silent = floor === null ? silentlyHandledIds(visible, { memberId, visibility }) : undefined;
    const candidates = silent?.size ? visible.filter((m) => !silent.has(m.id)) : visible;
    const slotRoom = Math.max(0, config.get<number>('settings', 'a2a.recent') - usedSlots);
    const charRoom = Math.max(0, BACKGROUND_BUDGET - usedChars);
    const recent: Message[] = [];
    const chosen = new Set<string>();
    if (reservedHead && candidates.some((m) => m.id === reservedHead.id)) {
      recent.push(reservedHead);
      chosen.add(reservedHead.id);
    }
    let slots = 0;
    let chars = 0;
    const pick = (m: Message) => {
      if (slots >= slotRoom || chars + backgroundChars(m) > charRoom) return false;
      recent.push(m);
      slots++;
      chars += backgroundChars(m);
      chosen.add(m.id);
      return true;
    };
    for (const m of [...candidates].reverse()) {
      if (chosen.has(m.id)) continue;
      if (!pick(m)) break;
    }
    recent.sort((a, b) => a.seq! - b.seq!);
    const earlier = candidates.length - recent.length;
    if (!recent.length && earlier === 0) return {};
    return { recent, earlier, ...(earlier ? { omitted: candidates.filter((m) => !chosen.has(m.id)) } : {}) };
  };

  /**
   * Which addressed messages a turn's default reply takes: those in the scope of the message it answers (the main
   * line counts as one, as a batch does) and those in the floor the reply goes to, in the reply's visibility.
   */
  const atDefault = (replyTo: string | undefined, thread: string | undefined, visibility: Message['visibility']) => {
    const anchor = replyTo ? messages.stored(replyTo) : undefined;
    return (id: string) => {
      const m = messages.stored(id);
      if (!m || !sameVisibility(m.visibility, visibility)) return false;
      if (m.id === replyTo || (thread !== undefined && floorOf(m) === thread)) return true;
      return !!anchor && m.thread === anchor.thread && !(anchor.thread === null && !opensFloor(anchor) && opensFloor(m));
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


  const deliver = (topicId: string, member: Member, input: Message[] | PriorAttempt) => {
    const sessionId = instances.session(topicId, member.id);
    const opening = instances.opening(topicId, member.id);
    let depth: number;
    let options: OpenTurnOptions;
    let scanThrough: number | undefined;
    let cursorThrough: number | undefined;
    let window: (sceneNeeded: boolean) => Pick<TurnInit, 'messages' | 'skipped'> & {
      batch: Message[]; before: number; floor: string | null; usedSlots: number; usedChars: number; openingHead?: Message; omitted?: Message[];
    };
    if (Array.isArray(input)) {
      const first = input[0]!;
      const split = input.findIndex((m) => m.thread !== first.thread || !sameVisibility(m.visibility, first.visibility)
        || (first.thread === null && !opensFloor(first) && opensFloor(m)));
      const batch = split < 0 ? input : input.slice(0, split);
      const cutoff = split < 0 ? messages.lastSeq(topicId) : input[split]!.seq! - 1;
      scanThrough = cutoff;
      const floor = first.thread;
      if (floor === null) cursorThrough = cutoff;
      const progressSeq = floor === null ? cursorOf(topicId, member.id) : floorProgress(topicId, member.id, floor);
      const before = Math.min(progressSeq + 1, first.seq!);
      window = (sceneNeeded: boolean) => {
        const { usedSlots, usedChars, ...given } = windowFor(topicId, member.id, batch, cutoff, progressSeq, sceneNeeded, before);
        return { ...given, batch, before, floor, usedSlots, usedChars };
      };
      depth = Math.max(...batch.map((m) => depthOf(m.id)));
      const ids = batch.map((m) => m.id);
      options = {
        replyTo: first.thread === null ? first.id : batch.at(-1)!.id, thread: floorOf(first), visibility: first.visibility,
        inputs: () => ({ delivered: ids, read: ids }),
      };
    } else {
      const { turn, reply } = input;
      // Hand again only what the attempt was given and nothing has settled since; with nothing left, what it answers.
      const sources = (turn.trace ?? turn.silent)!.delivered;
      const again = (sources.length || !reply.replyTo ? sources : [reply.replyTo])
        .filter((id) => isUnreadAddressed.get(topicId, member.id, id));
      const own = atDefault(reply.replyTo ?? undefined, reply.thread ?? undefined, reply.visibility);
      options = {
        replyTo: reply.replyTo ?? undefined, thread: reply.thread ?? undefined, previous: input,
        inputs: () => ({ delivered: again, read: again.filter(own) }),
      };
      depth = turn.depth;
      window = (sceneNeeded: boolean) => {
        const batch = live.delivered.map((id) => messages.stored(id)).filter((m): m is Message => !!m).sort((a, b) => a.seq! - b.seq!);
        const floor = batch[0]?.thread ?? (reply.thread && reply.thread !== batch[0]?.id ? reply.thread : null);
        const before = batch[0]?.seq ?? messages.lastSeq(topicId) + 1;
        if (!batch.length) return { batch, messages: batch, before, floor, usedSlots: 0, usedChars: 0 };
        const progressSeq = floor === null ? cursorOf(topicId, member.id) : floorProgress(topicId, member.id, floor);
        const visibility = kernel.visibilityOf(live);
        const { batchIds, directTargets, directIds } = selectDirectTargets(topicId, member.id, visibility, batch, floor, progressSeq, { opening: sceneNeeded, replay: true });
        const floorHead = selectFloorHead(topicId, member.id, visibility, floor, batchIds, directIds, { opening: sceneNeeded });
        const below: Message[] = [];
        let openingHead: Message | undefined;
        let usedSlots = 0;
        let usedChars = 0;
        if (floorHead && sceneNeeded) {
          const limit = config.get<number>('settings', 'a2a.recent');
          if (usedSlots < limit && backgroundChars(floorHead) <= BACKGROUND_BUDGET) {
            usedSlots++;
            usedChars += backgroundChars(floorHead);
            if (floorHead.seq! < before) openingHead = floorHead;
            else below.push(floorHead);
          }
        }
        return {
          batch,
          messages: [...batch, ...directTargets, ...below].sort((x, y) => x.seq! - y.seq!),
          before,
          floor,
          usedSlots,
          usedChars,
          ...(openingHead ? { openingHead } : {}),
        };
      };
    }
    const previous = options.previous?.turn;
    const mode: RetryMode = previous && previous.dispatchedAt !== null && previous.sessionId && previous.sessionId === sessionId
      && !opening && kernel.latestTurnId(topicId, member.id) === previous.id
      ? 'continue' : 'replay';
    const pair = key(topicId, member.id);
    const recovery = interrupted.get(pair);
    const resuming = previous && recovery?.turn.id === previous.id ? recovery : undefined;
    const notice = resuming?.notice?.(resuming.turn);
    const prior = options.previous;
    const live = kernel.openTurn(topicId, member.id, 'host', depth, {
      ...options,
      ...(prior ? { onOpened: () => deleteRetryRow.run(prior.reply.id) } : {}),
    });
    for (const id of live.delivered) stalled.get(pair)?.delete(id);
    if (cursorThrough !== undefined) scanned.set(live, cursorThrough);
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
        const text = refreshed ? await compose({ topicId, turnId: live.turnId, member, messages: [], addressed: [], opening: false, append: false,
          reply: { replyTo: live.replyTo, thread: live.thread, visibility: kernel.visibilityOf(live) }, note, refreshed }) : note;
        return { text };
      }
      const sceneNeeded = opening || changed;
      if (!prepare || withScene !== sceneNeeded) {
        const { batch, before, floor, usedSlots, usedChars, openingHead, omitted = [], ...given } = window(sceneNeeded);
        const { omitted: earlierOmissions = [], ...scene } = sceneNeeded
          ? openingContext(topicId, member.id, before, floor, kernel.visibilityOf(live), new Set(given.messages.map((m) => m.id)), usedSlots, usedChars, openingHead) : {};
        if (live.thread) {
          const progress = floorProgress(topicId, member.id, live.thread);
          const seq = coveredThrough(topicId, member.id, live.thread, progress,
            [...given.messages, ...(scene.recent ?? [])], [...omitted, ...earlierOmissions]);
          if (seq > progress) kernel.setPreparedFloorDelivery(live, { floor: live.thread, seq });
        }
        prepare = prepareInput({ topicId, turnId: live.turnId, member, ...given, ...scene, opening: sceneNeeded, append: false, reply: { replyTo: live.replyTo, thread: live.thread, visibility: kernel.visibilityOf(live) },
          ...(previous ? { note: instruction('。下面的消息请重新处理：') } : {}) }, batch, scanThrough);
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

  /** Normal delivery takes messages from the same input scope and advances its context window. */
  const appendInput = async (live: RunningTurn, batch: Message[], input: PreparedInput | undefined, cutoff?: number,
    givenMessages: readonly Message[] = batch, omitted?: readonly Message[]): Promise<boolean> => {
    return kernel.appendToTurn(live, input, (committed) => {
      if (!batch.length) return;
      const ids = batch.map((m) => m.id);
      handTo(committed, ids, ids.filter(atDefault(committed.replyTo, committed.thread, kernel.visibilityOf(committed))));
      if (committed.thread) {
        const progress = floorProgress(committed.topicId, committed.memberId, committed.thread);
        const seq = coveredThrough(committed.topicId, committed.memberId, committed.thread, progress, givenMessages, omitted);
        kernel.updateDeliveredFloor(committed, committed.thread, seq);
      }
    });
  };

  const appendTo = async (live: RunningTurn, member: Member, addressed: Message[]): Promise<boolean> => {
    const fits = (m: Message) => floorOf(m) === live.thread && sameVisibility(m.visibility, kernel.visibilityOf(live));
    const split = addressed.findIndex((m) => !fits(m));
    const batch = split < 0 ? addressed : addressed.slice(0, split);
    if (!batch.length) return false;
    const cutoff = split < 0 ? messages.lastSeq(live.topicId) : addressed[split]!.seq! - 1;
    const floor = batch[0]!.thread;
    const progressSeq = floor === null ? cursorOf(live.topicId, member.id) : floorProgress(live.topicId, member.id, floor);
    const { messages: givenMessages, skipped, omitted } = windowFor(live.topicId, member.id, batch, cutoff, progressSeq, false);
    const prepare = prepareInput({
      topicId: live.topicId, turnId: live.turnId, member, messages: givenMessages, skipped, append: true,
      reply: { replyTo: live.replyTo, thread: live.thread, visibility: kernel.visibilityOf(live) },
    }, batch);
    const input = await prepare();
    {
      const eligible = new Set(dispatchable(live.topicId, member.id).map(({ id }) => id));
      if (batch.some(({ id }) => !eligible.has(id) || live.delivered.includes(id))) return false;
    }
    return appendInput(live, batch, input, floor === null ? cutoff : undefined, givenMessages, omitted);
  };


  const readingNow = new Set<string>();
  const dispatchTurn = (topicId: string, member: Member) => {
    const pair = key(topicId, member.id);
    if (readingNow.has(pair) || kernel.isSettling(topicId, member.id)) return;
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
      const addressed = dispatchable(topicId, member.id);
      if (addressed.length) deliver(topicId, member, addressed);
    } else if (!live.followUpOf && !retryQueue.has(pair) && instances.canAppend(topicId, member.id)) {
      const addressed = dispatchable(topicId, member.id).filter((m) => !live.delivered.includes(m.id));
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
  type DispatchTarget = () => void | Promise<unknown>;
  const dispatchTarget = (topicId: string, member: Member): DispatchTarget | undefined => {
    const receive = members.receiver(member.id);
    if (receive) return () => dispatchMessages(topicId, member.id, receive);
    if (member.adapter) return () => dispatchTurn(topicId, member);
  };
  const wakeOnce = async (topicId: string) => {
    for (const member of members.list()) {
      if (kernel.isStopped() || held || !canWake(topicId)) return;
      if (!usable(member.id) || !worksIn(topicId)(member.id)) continue;
      const pending = dispatchTarget(topicId, member)?.();
      if (pending) await pending;
    }
    channelUpdated(topicId);
  };

  const waking = new Set<string>();
  const dirty = new Set<string>();
  let held = false;
  let catchUpReady = false;

  const everyone = () => [...members.list(), ...members.people()].filter((m) => m.enabled);
  const wake = async (topicId: string) => {
    if (kernel.isStopped() || held || !canWake(topicId)) return;
    if (waking.has(topicId)) {
      dirty.add(topicId);
      return;
    }
    waking.add(topicId);
    try {
      do {
        dirty.delete(topicId);
        await wakeOnce(topicId);
      } while (dirty.has(topicId));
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
    WHERE read_at IS NULL AND member_id IN (SELECT value FROM json_each(?))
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


  const send = (input: SendInput, { returning, recordChange }: SendOptions & {
    returning?: { source: Message; replyId: string };
  } = {}): { message: Message; targets: string[] } => {
    const { topicId, from, replyTo, quote, thread, attachments, fromTopic, fromThread, summary, visibility: requested } = input;
    const given = resolveTargets(input.targets);
    const sender = from.kind === 'member' ? members.get(from.id) : undefined;
    const plugin = sender?.kind === 'plugin';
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
    const incoming = plugin && sender.needsHandling === true;
    const { agent, source, live } = outgoingTurn(from, fromTopic, topicId);
    if (source && fromThread !== undefined) {
      const head = messages.stored(fromThread);
      if (head?.topicId !== source.id || head.thread !== null) throw new HttpError(400, `来源主题里没有这栋楼：${fromThread}`);
    }
    const sameTopicSourceRef = !source && fromThread !== undefined ? sourceFloorRef(topicId, fromThread, parts, true) : undefined;
    const liveScope = live ? kernel.visibilityOf(live) : undefined;
    const answered = returning?.source ?? (replyTo === undefined ? undefined
      : messages.forMember(from.id).get(replyTo)
        ?? ((live?.delivered.includes(replyTo) || (live !== undefined && kernel.hasIndependentClaim(live, replyTo))) ? messages.stored(replyTo) : undefined));
    const hasCard = Boolean(parts?.some((part) => part.type === 'card'));
    const conversational = isConversationalSender(from);
    const threadable = input.threadable ?? (conversational || hasCard ? undefined : false);
    if (replyTo !== undefined && answered?.topicId !== topicId) throw new Error(`这个主题里没有这条消息：${replyTo}`);
    const floor = quote ? undefined : answered ? floorOf(answered) : thread;
    if (floor !== undefined && !answered) {
      // An already scheduled message keeps its floor even when the head has since been deleted.
      const head = messages.stored(floor, { includeDeleted: true });
      if (head?.topicId !== topicId || head.thread !== null) throw new Error(`这个主题里没有这栋楼：${floor}`);
    }
    let visibility = returning ? returning.source.visibility : requested ?? (visibleTo(liveScope) ? answered?.visibility ?? liveScope : liveScope);
    const replyScope = plugin && Array.isArray(answered?.visibility) ? answered.visibility : undefined;
    if (replyScope && requested !== undefined && requested !== 'shadow') {
      visibility = replyScope.filter((id) => visibleTo(requested, id));
    }
    const person = sender?.kind === 'person';
    // Replies from an IM carry a parsed list, even when it is empty. A plugin can acknowledge a
    // delivery on the same floor by omitting the list.
    const findNext = !source && ((person && given === undefined) || (incoming && !given?.length && (!returning || given !== undefined)));
    const explicit = given ?? (explicitOnly && !findNext ? [] : undefined);
    const targets = replyScope && visibility === 'shadow' ? explicit?.filter((id) => replyScope.includes(id)) : explicit;
    const { to, note: routingNote } = sendRecipients(topic, { ...input, targets }, visibility, !!source,
      findNext ? () => conversationTargets(topic, from, content, answered, quote !== undefined) : undefined);
    const note = routingNote ?? (person && !to.length && given?.length !== 0 ? '没有可投递的成员。请先添加成员，或从 @ 菜单选择成员。' : undefined);
    // An unquoted message counts from the turn running in the topic the agent says it in.
    const relayDepth = agent || returning ? handOver(live, to, replyTo) : undefined;
    const authority = relayDepth ? authorityFor(live, from.id, answered) : null;
    if (relayDepth?.tooDeep) {
      const originThread = source ? fromThread ?? live?.thread : floor ?? live?.thread;
      const originMessage = input.sourceIds?.length === 1 ? input.sourceIds[0]
        : source && fromThread && fromThread !== live?.thread ? fromThread : answered?.id ?? live?.replyTo ?? originThread;
      const id = handoffs.record({
        kind: source ? 'relay' : 'post', authority, from: from.id, sourceTopicId: source?.id ?? topicId,
        sourceMessageId: originMessage, sourceIds: input.sourceIds, sourceThread: originThread, topicId, thread: floor, replyTo, turnId: live?.turnId,
        blocked: to, delivered: [], content, visibility, depth: relayDepth.depth,
      }, liveScope);
      throw depthError(id);
    }
    if (person && topic.title === '新主题') {
      // Only an accepted message can name the topic.
      const line = content.trim().split(/\r?\n/)[0]!;
      const called = stripMentionMarks(line.replace(/^(?:@[^\s\u2063]+\u2063\s*)+/, '')).slice(0, 40);
      if (called) topics.update(topicId, { title: called });
    }
    const current = live && sameVisibility(visibility, liveScope) ? live : undefined;
    // The receipt rides on the running reply when it is said on that reply's floor; elsewhere it is a line of its own.
    const carrier = current && (fromThread === undefined || fromThread === current.thread) ? current : undefined;
    const relay = source && { topic: source, receiptId: carrier?.messageId ?? newId('msg'), thread: fromThread ?? live?.thread };
    const settleUnread = !!(agent && !relay && !quote && replyTo && answered && sameVisibility(answered.visibility, visibility)
      && isUnreadAddressed.get(topicId, from.id, replyTo) !== undefined);
    const claim = !relay && !quote && replyTo
      && ((current !== undefined && kernel.hasIndependentClaim(current, replyTo))
        || (current !== undefined && kernel.hasOutsideRead(current, replyTo)) || settleUnread) ? replyTo : undefined;
    const publishChange = (published: Message) => {
      if (relayDepth) {
        setDepth(published.id, relayDepth.depth);
        handoffs.inherit(published.id, authority);
      }
      if (settleUnread) read(from.id, [replyTo!]);
      recordChange?.(published);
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
        ...(returning && { id: returning.replyId }),
        topicId, from, content: person ? stripMentionMarks(content) : content, to, visibility,
        ...(replyTo ? { replyTo } : {}), ...(floor ? { thread: floor } : {}),
        ...(threadable !== undefined ? { threadable } : {}), ...(storedAttachments ? { attachments: storedAttachments } : {}),
        parts: relay ? [...(parts ?? []), {
          type: 'reference', dir: 'in', address: address.message(relay.topic.id, relay.receiptId), title: relay.topic.title,
        }] : sameTopicSourceRef ? [...(parts ?? []), sameTopicSourceRef] : parts,
        ...(note ? { note } : {}), ...(returning ? { read: [returning.source.id] } : claim ? { read: [claim] } : {}),
      }, publishChange);
    } catch (error) {
      for (const path of written) rmSync(join(topic.dir, path), { force: true });
      throw error;
    }
    let local: Message | undefined = relay ? undefined : message;
    if (relay) {
      const ref: Extract<Part, { type: 'reference' }> = {
        type: 'reference', dir: 'out', address: address.message(topicId, message.id), title: topic.title,
        recipients: to.map((id) => members.get(id)?.name ?? id), summary: relayBrief(content, summary),
      };
      if (carrier) {
        kernel.reviseReply(carrier.topicId, carrier.memberId, carrier.turnId, (parts) => [...parts, ref]);
      } else {
        local = messages.publish({
          id: relay.receiptId, topicId: relay.topic.id, from, visibility, thread: relay.thread, content: '', parts: [ref],
        });
      }
    }
    if (settleUnread) channelUpdated(topicId);
    if (current) {
      if (local) kernel.recordIndependentPost(current, local.id);
    }
    void wake(topicId);
    return { message, targets: to };
  };

  let handoffs!: ReturnType<typeof blockedHandoffs>;

  const kernelHooks: TurnKernelHooks = {
    resolveReplyRelay(live, { outcome, text, fullyClaimed, visibility, previous }) {
      // A completed reply can call the agents it names. A failure goes back to agents still awaiting a reply,
      // except the writers of failed replies: two members that fail do not go on telling each other.
      const here = worksIn(live.topicId);
      const asked = () => [...new Set(live.unclaimed.map((id) => messages.stored(id)).filter((m) => m?.from.kind === 'member' && m.status !== 'failed').map((m) => m!.from.id))]
        .filter((id) => id !== live.memberId && !isPerson(id) && usable(id) && here(id));
      const canRelay = outcome === 'completed' && text && !fullyClaimed && !live.followUpOf;
      let to = outcome === 'failed' ? asked() : canRelay ? namedIn(text, { kind: 'member', id: live.memberId },
        (id) => id !== live.memberId && usable(id) && here(id)) : [];
      to = to.filter((id) => visibleTo(visibility, id));
      const handover = handOver(live, to, live.replyTo);
      const tooDeep = handover.tooDeep;
      const intended = to;
      if (tooDeep) to = to.filter(isPerson);
      return { to, tooDeep, depth: handover.depth, authority: authorityFor(live, live.memberId), canRelay: !!canRelay, intended, previous, visibility };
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
    silentHandledForOwner,
    onTurnIdle: (topicId) => { void wake(topicId); },
    onTurnSettled(live, outcome, settled) {
      read(live.memberId, settled);
      const through = scanned.get(live);
      if (outcome === 'completed' && live.dispatchedAt !== undefined && through !== undefined) setCursor(live.topicId, live.memberId, through);
      if (live.origin !== 'host' || live.followUpOf) return;
      const pair = key(live.topicId, live.memberId);
      const failed = stalled.get(pair) ?? new Set<string>();
      for (const id of live.delivered) failed.delete(id);
      if (outcome !== 'completed') for (const id of live.unclaimed) failed.add(id);
      if (failed.size) stalled.set(pair, failed);
      else stalled.delete(pair);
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
      if (isPerson(row.member_id)) continue;
      const failed = kernel.failedInputs(row.topic_id, row.member_id, new Set(JSON.parse(row.ids)));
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
    // has seen in the console, including messages addressed to nobody.
    ctx.on('message.appended', ({ message }) => {
      const { topicId, from } = message;
      const add = db.prepare('INSERT OR IGNORE INTO a2a_addressed (topic_id, message_id, member_id, seq) VALUES (?, ?, ?, ?)');
      for (const memberId of message.to) add.run(topicId, message.id, memberId, message.seq!);
      if (from.kind === 'member' && isPerson(from.id) && message.replyTo) read(from.id, [message.replyTo]);
      if (from.kind === 'member' && from.id === OWNER_ID) setCursor(topicId, OWNER_ID, message.seq!);
      else seedCursor.run(topicId, OWNER_ID, 0); // The first message in a new topic establishes its unread baseline.
      if (canWake(topicId)) topics.touch(topicId);
      channelUpdated(topicId);
    });
    // A message already in the channel that is handed to someone because it changed (a card that was answered goes
    // back to whoever sent it) waits for them unread, as if it had just been said to them. That is a person's or a
    // plugin's doing, so no hand-over from member to member led to it.
    ctx.on('message.changed', ({ message, tell }) => {
      if (!tell.length) return;
      redeliver(message, tell);
      db.prepare('DELETE FROM a2a_sent WHERE message_id = ?').run(message.id);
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
      const admits = admittedTo(topic);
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
    // Let every initial host.ready callback finish before counting the grace period for interrupted turns.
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

  const methods: Pick<A2A, 'checkNewTopicSend' | 'send' | 'checkTargets' | 'replyToDelivery' | 'unread' | 'unreadCount' | 'unreadCounts'
    | 'queuedRetries' | 'hold' | 'held' | 'appendDuringHold' | 'readNow' | 'retry' | 'claimInterrupted' | 'markRead' | 'markSeen' | 'markCovered' | 'defer'> = {
  checkNewTopicSend(input, defaultMember) {
    const { agent, source, live } = outgoingTurn(input.from, input.fromTopic);
    const { to } = sendRecipients({ defaultMember }, { ...input, targets: resolveTargets(input.targets) },
      input.visibility ?? (live ? kernel.visibilityOf(live) : undefined), !!source);
    if (agent && handOver(live, to).tooDeep) throw depthError();
  },
  send,
  checkTargets(topicId, targets) {
    for (const id of targets) {
      const member = members.get(id);
      if (!member) throw new Error(`成员已经不在了：${id}`);
      if (!member.enabled) throw new Error(`成员 ${member.name} 停用了`);
      if (!members.canReceive(id)) throw new Error(`成员 ${member.name} 未声明接收消息`);
      if (!worksIn(topicId)(id)) throw new Error(`成员 ${member.name} 不在这个主题的成员里`);
    }
  },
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
  unread: (topicId) => everyone().flatMap((m) => {
    const live = kernel.liveSlot(topicId, m.id);
    const postponed = live ? kernel.deferredOf(live) : undefined;
    return awaitingDelivery(topicId, m.id).filter(({ id }) => !live?.unclaimed.includes(id)).map((message) => ({
      messageId: message.id, memberId: m.id, from: message.from, ...(postponed?.has(message.id) ? { deferred: true } : {}),
    }));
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
    if (kernel.isStopped() || !held || live?.turnId !== turnId || !instances.canAppend(topicId, memberId)) return;
    const { message, targets } = send({
      ...input, topicId, targets: [memberId],
      ...(live.thread ? { fromThread: live.thread } : {}),
      visibility: kernel.visibilityOf(live),
    });
    if (!targets.includes(memberId)) return;
    const batch = [message];
    const member = members.get(memberId)!;
    const prepare = prepareInput({ topicId, turnId, member, messages: batch, append: true }, batch);
    void prepare().then(async (input) => {
      if (held && pending({ topicId, memberId }).some(({ messageId }) => messageId === message.id)
        && await appendInput(live, batch, input)) channelUpdated(topicId);
    }).catch((error) => log('a2a', `append to ${member.name} failed`, errorText(error)));
    return message;
  },
  async readNow(topicId, memberId) {
    if (topics.isArchived(topicId)) throw new HttpError(409, '主题已归档');
    if (!worksIn(topicId)(memberId)) throw new HttpError(409, '这个成员不在这个主题的成员名单里');
    const pair = key(topicId, memberId);
    if (readingNow.has(pair)) return;
    readingNow.add(pair);
    try {
      if (kernel.liveSlot(topicId, memberId)) {
        await kernel.stop(topicId, memberId);
        if (!(await kernel.whenIdle(topicId, memberId, 10_000))) await kernel.stop(topicId, memberId, { force: true });
      }
      stalled.delete(pair);
    } finally {
      readingNow.delete(pair);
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
      if (live) {
        const visibility = kernel.visibilityOf(live);
        const sameFloor: string[] = [];
        for (const id of taken) {
          const m = messages.stored(id);
          if (!m || !sameVisibility(m.visibility, visibility)) continue;
          if (floorOf(m) === live.thread) sameFloor.push(id);
          else kernel.recordOutsideRead(live, id);
        }
        handTo(live, sameFloor);
      }
    });
    channelUpdated(topicId, silentHandledForOwner(taken));
    return taken.length;
  },
  markSeen(topicId, memberId, messageIds) {
    const live = kernel.liveSlot(topicId, memberId);
    if (!live || live.followUpOf) return;
    const visibility = kernel.visibilityOf(live);
    const depths = messageIds.flatMap((id) => {
      const m = messages.stored(id);
      return m && isUnreadAddressed.get(topicId, memberId, id) && floorOf(m) === live.thread && sameVisibility(m.visibility, visibility) ? [depthOf(id)] : [];
    });
    if (depths.length) kernel.raiseDepth(live, depths);
  },
  markCovered(topicId, memberId, floor, shown) {
    const live = kernel.liveSlot(topicId, memberId);
    if (!live || live.followUpOf || live.thread !== floor || live.dispatchedAt === undefined) return;
    const progress = floorProgress(topicId, memberId, floor);
    const seq = coveredThrough(topicId, memberId, floor, progress, shown);
    kernel.updateDeliveredFloor(live, floor, seq);
  },
  defer(topicId, memberId, messageIds) {
    const live = kernel.liveSlot(topicId, memberId);
    if (!live) throw new Error('当前没有进行中的回合，不能延后消息');
    const ids = [...new Set(messageIds.map(String).filter(Boolean))];
    if (!ids.length) throw new Error('至少传一条要延后的消息编号');
    for (const id of ids) {
      if (id === live.replyTo) throw new Error(`${id} 是唤醒本轮的触发消息，不能延后；请先完成本轮处理`);
      if (!live.delivered.includes(id) || kernel.hasIndependentClaim(live, id)) throw new Error(`本轮未读到这条消息，不能延后：${id}`);
    }
    // Delivery never settled them, so nothing is written: they stay waiting and are not appended again this turn.
    for (const id of ids) if (live.unclaimed.includes(id)) kernel.recordDeferred(live, id);
    channelUpdated(topicId);
    return { deferred: ids, remaining: live.unclaimed.length };
  },
  };

  return {
    kernelHooks,
    start,
    startWatchers,
    worksIn: (topicId: string, memberId: string) => worksIn(topicId)(memberId),
    recentContacts,
    withSilentHandled,
    pending,
    wake,
    registerWakeGate(gate: WakeGate) {
      wakeGates.add(gate);
      return () => { wakeGates.delete(gate); };
    },
    settle: (memberId: string, messageIds: readonly string[]) => read(memberId, messageIds).length,
    advanceOwnerCursor(topicId: string) {
      const seq = messages.lastSeq(topicId);
      if (seq > cursorOf(topicId, OWNER_ID)) {
        setCursor(topicId, OWNER_ID, seq);
        channelUpdated(topicId);
      }
    },
    ...methods,
    unreadCounts,
    get handoffs() { return handoffs; },
  };
};
