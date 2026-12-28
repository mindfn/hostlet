import { createHash } from 'node:crypto';
import type { Ctx } from '../runtime/runtime.ts';
import { Phase } from '../sdk/hooks.ts';
import { address } from './address.ts';
import { OWNER_ID, type PluginMember } from './members.ts';
import { narrowVisibility, relayBrief, visibleInTurn, visibleTo } from './messages.ts';
import type { Message, Part, Sender } from './types.ts';

type Place = { topicId: string; messageId: string };
type Action = 'resume' | 'return' | 'owner';
type State = 'pending' | 'returned' | 'resumed' | 'escalated' | 'handled';
type Visibility = Message['visibility'];
export interface BlockedHandoff {
  id: string;
  /** Opaque identity of the original addressed input. Null when there is no evidence of it. */
  authority: string | null;
  /** The original input address is included only for its readers. */
  origin?: Place;
  kind: 'reply' | 'post' | 'relay';
  from: string;
  sourceTopicId: string;
  sourceMessageId?: string;
  sourceThread?: string;
  /** Selected originals when forwarding more than the current turn's message. */
  sourceIds?: string[];
  topicId: string;
  thread?: string;
  replyTo?: string;
  /** Delivery was rejected for these recipients. Nobody is included in both lists. */
  blocked: string[];
  delivered: string[];
  /** Original misses for which there is still no positive delivery or handling receipt. */
  remaining: string[];
  content: string;
  visibility?: Visibility;
  depth: number;
  turnId?: string;
  createdAt: number;
  state: State;
  /** A fresh delivery may be claimed. A repeated successful claim can still return its existing receipt. */
  canResume: boolean;
  receipt?: Place;
  /** Actual recovery messages by recipient, including when other recipients still need a decision. */
  receipts?: Record<string, Place>;
  /** A human has taken over contact in this topic; these addresses alone do not prove which work was delivered. */
  contacts?: Record<string, Place>;
}

type Attempt = Omit<BlockedHandoff, 'id' | 'createdAt' | 'state' | 'receipt' | 'receipts' | 'contacts' | 'remaining' | 'origin' | 'canResume'>;
type Row = { id: string; data: string; state: State; receipt: string | null; remaining: string };
type Delivery = {
  from: Sender; topicId: string; content: string; targets: string[]; visibility?: Visibility;
  fromThread?: string; replyTo?: string; parts?: Part[]; requireRecipient: true;
};
export interface HandoffConsumer {
  blockedHandoffs(topicId: string, viewerId: string): BlockedHandoff[];
  claimBlockedHandoff(id: string, request: { from: PluginMember['sender']; viewerId: string; memberId: string; content?: string; visibility?: Visibility }): Place | undefined;
  returnBlockedHandoff(id: string, viewerId: string): Place | undefined;
  resolveBlockedHandoff(id: string, viewerId: string, memberId?: string): void;
}

export interface HandoffBlockedContext {
  readonly id: string;
  readonly sourceTopicId: string;
  readonly topicId: string;
  /** Synchronously claim this blocked handoff so core skips its automatic fallback ping. */
  hold(): void;
}

declare module '../runtime/runtime.ts' {
  interface EventPhases {
    /** An active workflow may take responsibility synchronously, then use the persisted receipt. */
    'a2a.handoffBlocked': HandoffBlockedContext;
  }
}

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const fact = (row: Row): BlockedHandoff => ({
  ...JSON.parse(row.data), canResume: false, id: row.id, state: row.state, remaining: JSON.parse(row.remaining), ...(row.receipt && { receipt: JSON.parse(row.receipt) }),
});

export function blockedHandoffs(ctx: Ctx, ops: {
  worksIn(topicId: string, memberId: string): boolean;
  running(turnId: string): boolean;
  send(input: Delivery, record: (message: Message) => void): Message;
  setDepth(messageId: string, depth: number): void;
  ack(memberId: string, receipt: Place): void;
  received(message: Message): boolean;
}) {
  const store = ctx.get('store');
  const { db } = store, members = ctx.get('members'), messages = ctx.get('messages'), topics = ctx.get('topics');
  db.exec(`
    CREATE TABLE IF NOT EXISTS a2a_blocked_handoffs (
      id TEXT PRIMARY KEY, source_topic TEXT NOT NULL, destination TEXT NOT NULL,
      data TEXT NOT NULL, state TEXT NOT NULL, receipt TEXT, remaining TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS a2a_blocked_source ON a2a_blocked_handoffs (source_topic);
    CREATE INDEX IF NOT EXISTS a2a_blocked_destination ON a2a_blocked_handoffs (destination);
    CREATE INDEX IF NOT EXISTS a2a_blocked_pending ON a2a_blocked_handoffs (state) WHERE state = 'pending';
    CREATE TABLE IF NOT EXISTS a2a_relay_origins (
      message_id TEXT PRIMARY KEY, authority TEXT NOT NULL, action TEXT, handoff_id TEXT, used_at INTEGER,
      UNIQUE(authority, action)
    );
  `);
  const origin = db.prepare('SELECT authority FROM a2a_relay_origins WHERE message_id = ?');
  const remember = db.prepare('INSERT OR IGNORE INTO a2a_relay_origins (message_id, authority) VALUES (?, ?)');
  const used = db.prepare('SELECT handoff_id, message_id, used_at FROM a2a_relay_origins WHERE authority = ? AND action = ?');
  const use = db.prepare('INSERT INTO a2a_relay_origins (message_id, authority, action, handoff_id, used_at) VALUES (?, ?, ?, ?, ?)');
  const insert = db.prepare(`INSERT OR IGNORE INTO a2a_blocked_handoffs
    (id, source_topic, destination, data, remaining, state) VALUES (?, ?, ?, ?, ?, 'pending')`);
  const byId = db.prepare('SELECT id, data, state, receipt, remaining FROM a2a_blocked_handoffs WHERE id = ?');
  const inTopic = db.prepare('SELECT id, data, state, receipt, remaining FROM a2a_blocked_handoffs WHERE source_topic = ? OR destination = ?');
  const addressed = db.prepare("SELECT id, data, state, receipt, remaining FROM a2a_blocked_handoffs WHERE destination = ? AND state IN ('pending','returned','escalated')");
  const refersTo = db.prepare(`SELECT id, data, state, receipt, remaining FROM a2a_blocked_handoffs
    WHERE json_extract(data, '$.authority') = ? OR json_extract(data, '$.sourceMessageId') = ?
      OR EXISTS (SELECT 1 FROM json_each(data, '$.sourceIds') WHERE value = ?)`);
  const setRemaining = db.prepare('UPDATE a2a_blocked_handoffs SET remaining = ? WHERE id = ?');
  const saveReceipts = db.prepare("UPDATE a2a_blocked_handoffs SET data = json_set(data, '$.receipts', json(?)) WHERE id = ?");
  const saveContacts = db.prepare("UPDATE a2a_blocked_handoffs SET data = json_set(data, '$.contacts', json(?)) WHERE id = ?");
  const pending = db.prepare("SELECT id, data, state, receipt, remaining FROM a2a_blocked_handoffs WHERE state = 'pending' ORDER BY rowid");
  const update = db.prepare('UPDATE a2a_blocked_handoffs SET state = ?, receipt = ? WHERE id = ?');
  const get = (id: string) => { const row = byId.get(id) as Row | undefined; return row && fact(row); };
  const state = (h: BlockedHandoff, next: State, receipt?: Place) => update.run(next, receipt ? JSON.stringify(receipt) : null, h.id);
  const active = (topicId: string) => { const t = topics.get(topicId); return t && t.archivedAt === null && t.deletedAt === null; };
  // A deleted source cannot be recovered from the independent copy of a rejected tool argument.
  const current = (h: BlockedHandoff) => active(h.sourceTopicId) && active(h.topicId)
    && (!h.authority || !!messages.stored(h.authority))
    && (!h.sourceMessageId || !!messages.stored(h.sourceMessageId)) && (h.sourceIds ?? []).every((id) => !!messages.stored(id));
  const visible = (h: BlockedHandoff, viewer: string) => (viewer === OWNER_ID || viewer === h.from || h.blocked.includes(viewer) || h.delivered.includes(viewer))
    && visibleTo(h.visibility, viewer, members.isExternal)
    && ops.worksIn(viewer === h.from ? h.sourceTopicId : h.topicId, viewer)
    && (!h.sourceMessageId || !!messages.forMember(viewer).get(h.sourceMessageId))
    && (h.sourceIds ?? []).every((id) => !!messages.forMember(viewer).get(id));
  // Unproven sends have no automatic continuation. Repeated failures can still be returned once.
  const budget = (h: BlockedHandoff) => h.authority ?? 'unproven:' + digest([h.from, h.sourceTopicId, h.sourceThread, h.visibility]);
  const has = (h: BlockedHandoff, action: Action) => !!used.get(budget(h), action);
  function originOf(id: string | undefined): string | null {
    // Existing addressed reply chains carry their own ancestry. Unquoted older sends don't.
    const seen = new Set<string>();
    while (id && !seen.has(id)) {
      const row = origin.get(id) as { authority: string } | undefined;
      if (row) return row.authority.startsWith('unproven:') ? null : row.authority;
      seen.add(id);
      const m = messages.stored(id);
      if (!m) return null;
      if (m.from.kind === 'system' || ['person', 'plugin'].includes(members.get(m.from.id)?.kind ?? '')) return id;
      const parent = m.replyTo && messages.stored(m.replyTo);
      if (!parent || !parent.to.includes(m.from.id)) return null;
      id = parent.id;
    }
    return null;
  }
  const clearReceipt = (h: BlockedHandoff) => {
    if (h.receipt && (h.state === 'escalated' || h.state === 'returned')) {
      const recipient = messages.stored(h.receipt.messageId)?.to[0];
      if (recipient) ops.ack(recipient, h.receipt);
    }
  };
  const settle = (h: BlockedHandoff, recipients: string[], receipt?: Place) => {
    const remaining = h.remaining.filter((id) => !recipients.includes(id));
    setRemaining.run(JSON.stringify(remaining), h.id);
    if (receipt) {
      const receipts = { ...h.receipts };
      for (const id of recipients) receipts[id] = receipt;
      saveReceipts.run(JSON.stringify(receipts), h.id);
    }
    return remaining;
  };
  const recordDelivery = (h: BlockedHandoff, action: Action, next: State, m: Message) => {
    use.run(m.id, budget(h), action, h.id, m.createdAt);
    if (action !== 'owner') ops.setDepth(m.id, h.depth);
    const receipt = { topicId: m.topicId, messageId: m.id };
    if (action === 'resume') {
      clearReceipt(h);
      if (settle(h, m.to, receipt).length) next = 'pending';
    }
    state(h, next, receipt);
  };
  function claimBlockedHandoff(id: string, { from, viewerId, memberId, content, visibility: requested }: Parameters<HandoffConsumer['claimBlockedHandoff']>[1]) {
    const h = get(id);
    if (!h || !current(h) || !members.isRegisteredSender(from) || !visible(h, viewerId) || !h.blocked.includes(memberId)) return;
    const grant = used.get(budget(h), 'resume') as { handoff_id: string; message_id: string } | undefined;
    if (grant) {
      const m = grant.handoff_id === h.id ? messages.forMember(viewerId).get(grant.message_id) : undefined;
      return m?.to.includes(memberId) ? { topicId: m.topicId, messageId: m.id } : undefined;
    }
    if (!h.remaining.includes(memberId) || h.contacts?.[memberId] || h.state === 'handled' || h.state === 'escalated' || !h.authority
      || members.get(memberId)?.kind === 'person' || !visibleTo(h.visibility, memberId, members.isExternal)
      || !ops.worksIn(h.topicId, memberId) || !members.canReceive(memberId)) return;
    const visibility = requested !== undefined ? narrowVisibility([h.visibility, requested], members.isExternal) : h.visibility;
    if (!visibleTo(visibility, memberId, members.isExternal) || !visibleTo(visibility, viewerId, members.isExternal)) return;
    const parent = h.thread ? h.kind === 'reply' ? h.sourceMessageId : h.replyTo : undefined;
    const replyTo = parent && messages.forMember(from.id).get(parent) ? parent : undefined;
    const source = h.sourceTopicId !== h.topicId && h.sourceMessageId && messages.forMember(memberId).get(h.sourceMessageId);
    const body = !content || content === h.content ? h.content : h.kind === 'reply' && replyTo ? content : content + '\n\n' + h.content;
    const msg = ops.send({ from, topicId: h.topicId, content: body, targets: [memberId], requireRecipient: true,
      visibility, replyTo: replyTo ?? h.thread,
      ...(source ? { parts: [{ type: 'reference', dir: 'in', address: address.message(source.topicId, source.id),
        title: topics.get(source.topicId)!.title }] } : {}),
    }, (m) => recordDelivery(h, 'resume', 'resumed', m));
    schedule();
    return { topicId: msg.topicId, messageId: msg.id };
  }
  function resolveBlockedHandoff(id: string, viewerId: string, memberId?: string) {
    const h = get(id);
    if (!h || !current(h) || !visible(h, viewerId) || h.state === 'handled') return;
    if (memberId ? !h.remaining.includes(memberId) : h.remaining.length > 1) return;
    store.tx(() => {
      if (settle(h, memberId ? [memberId] : h.remaining).length) return;
      clearReceipt(h);
      state(h, 'handled', h.state === 'resumed' ? h.receipt : undefined);
    });
  }
  const sender: Sender = { kind: 'system', id: 'a2a' };
  function fallback(h: BlockedHandoff) {
    const input = h.authority && messages.stored(h.authority);
    const assigned = input ? input.to.filter((id) => members.get(id)?.kind === 'agent') : [];
    const eligible = (id: string) => members.canReceive(id) && ops.worksIn(h.sourceTopicId, id)
      && visibleTo(h.visibility, id, members.isExternal)
      && (id === h.from || !h.sourceMessageId || !!messages.forMember(id).get(h.sourceMessageId));
    const responsible = assigned.length === 1 && eligible(assigned[0]!) && !h.contacts?.[assigned[0]!] ? assigned[0]! : h.from;
    const canReturn = eligible(responsible);
    const alreadyReturned = used.get(budget(h), 'return') as { handoff_id: string; message_id: string; used_at: number } | undefined;
    // Several calls from the same turn all received their tool error. A repeated observation is not a new decision.
    const previous = alreadyReturned && get(alreadyReturned.handoff_id);
    const returned = alreadyReturned && messages.stored(alreadyReturned.message_id);
    if (previous && (previous.id === h.id || h.turnId && previous.turnId === h.turnId
      || h.createdAt < alreadyReturned!.used_at || returned && !ops.received(returned))) {
      state(h, 'returned');
      return;
    }
    if (canReturn && !alreadyReturned && h.kind !== 'reply' && responsible === h.from) {
      use.run(h.id, budget(h), 'return', h.id, Date.now());
      state(h, 'returned');
      return;
    }
    const escalate = !canReturn || !!alreadyReturned;
    if (escalate && (!visible(h, OWNER_ID) || has(h, 'owner'))) { state(h, 'returned'); return; }
    const names = h.remaining.map((id) => members.get(id)?.name ?? id).join('、');
    const link = h.sourceMessageId ? ' [交办原处](#' + address.message(h.sourceTopicId, h.sourceMessageId) + ')' : '';
    const contacted = h.remaining.filter((id) => h.contacts?.[id]).map((id) => members.get(id)?.name ?? id).join('、');
    const content = escalate
      ? '接力仍然受阻。' + (members.get(h.from)?.name ?? h.from) + ' 未能交给 ' + names + '。请决定继续、转派或停止。' + link
      : contacted ? '本主题里已有人联系了 ' + contacted + '。请在原交办核对送达情况，接回仍未办理的部分。' + link
      : '接力深度已达上限，' + names + ' 没有收到交办。请接回这项工作，安排接续或说明需要机主决定的事项。' + link;
    const recipient = escalate ? OWNER_ID : responsible;
    ops.send({ from: sender, topicId: h.sourceTopicId, targets: [recipient], content: content + '\n' + relayBrief(h.content), requireRecipient: true,
      ...(h.sourceThread ? { fromThread: h.sourceThread } : {}), visibility: h.visibility,
    }, (m) => recordDelivery(h, escalate ? 'owner' : 'return', escalate ? 'escalated' : 'returned', m));
  }
  function returnBlockedHandoff(id: string, viewerId: string) {
    let h = get(id);
    if (!h || !current(h) || !visible(h, viewerId)) return;
    if (h.state === 'pending' && h.remaining.length) {
      fallback(h);
      h = get(id)!;
    }
    if ((h.state === 'escalated' || h.state === 'returned') && h.receipt && messages.forMember(viewerId).get(h.receipt.messageId)) return h.receipt;
  }
  let scheduled = false, stopped = false;
  function schedule() {
    if (scheduled || stopped || !ctx.runtime.ready) return;
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      if (stopped) return;
      for (const row of pending.all() as Row[]) {
        const h = fact(row);
        if (!current(h)) { state(h, 'handled'); continue; }
        if (h.turnId && ops.running(h.turnId)) continue;
        let held = false;
        ctx.runtime.emitPhase(Phase.HANDOFF_BLOCKED, { id: h.id, sourceTopicId: h.sourceTopicId, topicId: h.topicId, hold() { held = true; } });
        if (!held && get(h.id)?.state === 'pending') {
          try { fallback(h); } catch (error) { ctx.runtime.onError('blocked handoff ' + h.id, error); }
        }
      }
    });
  }
  ctx.effect(() => { stopped = true; });
  ctx.on('host.stopping', () => { stopped = true; });
  // A real human contact takes precedence over an automatic ping. Only a link to the work or
  // a unique handoff in its own floor can also settle the delivery. The wording is immaterial.
  const matchDelivered = (m: Message): { byFact: Map<BlockedHandoff, { received: string[]; contacted: string[] }>; place: Place } | undefined => {
    if (!m.to.length || m.from.kind !== 'member') return;
    const open = (addressed.all(m.topicId) as Row[]).map(fact);
    if (!open.length) return;
    const person = members.get(m.from.id)?.kind === 'person';
    const inputId = !person && originOf(m.id);
    const input = inputId ? messages.stored(inputId) : undefined;
    const pushed = input?.from.kind === 'member' && members.get(input.from.id)?.kind === 'person' ? input : undefined;
    const confirms = (h: BlockedHandoff) => {
      if (m.replyTo && (m.replyTo === h.receipt?.messageId || m.replyTo === h.sourceMessageId)) return true;
      if (m.from.id === h.from && (pushed?.replyTo && pushed.replyTo === h.sourceMessageId && visibleTo(h.visibility, pushed.from.id, members.isExternal)
        || m.content === h.content && inputId && inputId === h.authority)) return true;
      const source = h.sourceMessageId && address.message(h.sourceTopicId, h.sourceMessageId);
      return !!source && (m.content.includes('#' + source) || m.parts.some((p) => p.type === 'reference' && p.address === source));
    };
    const byFact = new Map<BlockedHandoff, { received: string[]; contacted: string[] }>();
    for (const memberId of m.to) {
      const candidates = open.filter((h) => h.remaining.includes(memberId) && visibleInTurn(m.visibility, memberId, h.visibility, members.isExternal)
        && (!person || visible(h, m.from.id)));
      const named = candidates.filter(confirms);
      const matched = named.length || !person ? named : candidates.filter((h) =>
        h.thread && m.thread === h.thread && (!m.replyTo || m.replyTo === h.thread || m.replyTo === h.sourceMessageId));
      for (const h of candidates) {
        const confirmed = matched.length === 1 && matched[0] === h;
        if (!confirmed && (!person || h.contacts?.[memberId])) continue;
        const update = byFact.get(h) ?? { received: [], contacted: [] };
        (confirmed ? update.received : update.contacted).push(memberId);
        byFact.set(h, update);
      }
    }
    if (!byFact.size) return;
    return { byFact, place: { topicId: m.topicId, messageId: m.id } };
  };
  const applyDelivered = ({ byFact, place }: NonNullable<ReturnType<typeof matchDelivered>>) => {
    for (const [h, { received, contacted }] of byFact) {
      if (contacted.length) {
        const contacts = { ...h.contacts };
        for (const id of contacted) contacts[id] = place;
        saveContacts.run(JSON.stringify(contacts), h.id);
      }
      if (received.length && !settle(h, received, place).length) {
        clearReceipt(h);
        state(h, 'handled', place);
      }
    }
  };
  const delivered = (m: Message) => {
    const matched = matchDelivered(m);
    if (!matched) return;
    store.tx(() => applyDelivered(matched));
    schedule();
  };
  // Appended messages record their delivery receipt in the append transaction itself.
  ctx.effect(messages.onAppend((message) => {
    const matched = matchDelivered(message);
    if (matched) applyDelivered(matched);
  }));
  ctx.on('message.appended', schedule);
  ctx.on('message.changed', ({ message, tell }) => { if (tell.length) delivered({ ...message, to: tell }); });
  ctx.on('message.deleted', ({ id }) => {
    for (const row of refersTo.all(id, id, id) as Row[]) {
      clearReceipt(fact(row));
      db.prepare('DELETE FROM a2a_blocked_handoffs WHERE id = ?').run(row.id);
    }
    db.prepare('DELETE FROM a2a_relay_origins WHERE message_id = ? AND action IS NULL').run(id);
  });
  ctx.on('members.changed', schedule);
  ctx.on('topic.updated', ({ topic }) => {
    if (topic.archivedAt === null && topic.deletedAt === null) return;
    for (const row of inTopic.all(topic.id, topic.id) as Row[]) {
      const h = fact(row);
      if (h.state !== 'handled' && h.state !== 'resumed') {
        clearReceipt(h);
        state(h, 'handled');
      }
    }
  });
  ctx.onReady(schedule);
  ctx.on('topic.purged', ({ topicIds }) => {
    const ids = JSON.stringify(topicIds);
    db.prepare('DELETE FROM a2a_blocked_handoffs WHERE source_topic IN (SELECT value FROM json_each(?)) OR destination IN (SELECT value FROM json_each(?))').run(ids, ids);
  });
  ctx.phase(Phase.HANDOFF_BLOCKED, { title: '成员接力未送达', group: '投递', about: '工作流可在原发起授权内接续实际被拦的交办。', order: 51, mode: 'event' });
  return {
    schedule,
    originOf,
    inherit(messageId: string, authority: string | null) { if (authority) remember.run(messageId, authority); },
    record(attempt: Attempt, sourceScope?: Visibility) {
      const scopes = [attempt.visibility, sourceScope,
        ...(attempt.authority ? [messages.storedRouting(attempt.authority)?.visibility] : []),
        ...[attempt.sourceMessageId, ...(attempt.sourceIds ?? [])].flatMap((id) => id ? [messages.storedRouting(id)?.visibility] : []),
      ];
      const visibility = narrowVisibility(scopes, members.isExternal) ?? attempt.visibility;
      const input = { ...attempt, visibility };
      // Two relays can answer different requests on one floor with the same text.
      const destination = input.kind === 'relay' ? input.replyTo : input.thread;
      const id = 'handoff_' + digest([input.authority, input.kind, input.from, input.sourceTopicId, input.sourceMessageId,
        input.sourceThread, input.topicId, destination, [...input.blocked].sort(), input.visibility, input.content]);
      insert.run(id, input.sourceTopicId, input.topicId, JSON.stringify({ ...input, createdAt: Date.now() }), JSON.stringify(input.blocked));
      schedule();
      return id;
    },
    blockedHandoffs(topicId: string, viewerId: string) {
      return (inTopic.all(topicId, topicId) as Row[]).map(fact).filter((h) => current(h) && visible(h, viewerId)).map((h) => {
        const input = h.authority && messages.forMember(viewerId).get(h.authority);
        const canResume = h.authority !== null && (h.state === 'pending' || h.state === 'returned') && !has(h, 'resume')
          && h.remaining.some((id) => !h.contacts?.[id]);
        const { receipt, receipts, contacts, ...details } = h;
        const readable = (p: Place) => !!messages.forMember(viewerId).get(p.messageId);
        return { ...details, canResume, authority: h.authority && digest(['input', h.authority]),
          ...(receipt && readable(receipt) && { receipt }),
          ...(receipts && { receipts: Object.fromEntries(Object.entries(receipts).filter(([, p]) => readable(p))) }),
          ...(contacts && { contacts: Object.fromEntries(Object.entries(contacts).filter(([, p]) => readable(p))) }),
          ...(input && { origin: { topicId: input.topicId, messageId: input.id } }) };
      });
    },
    claimBlockedHandoff, returnBlockedHandoff, resolveBlockedHandoff,
  };
}
