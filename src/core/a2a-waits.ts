/** Part of delivery. A reply is either ordinary work for its addressee or a result of a request they are waiting on. */
import type { Ctx } from '../runtime/runtime.ts';
import type { TurnKernel } from './a2a-kernel.ts';
import type { RunningTurn, TurnRecord } from './a2a-types.ts';
import type { Message } from './types.ts';
import { HttpError } from './entry.ts';
import { narrowVisibility, visibleInTurn, visibleTo } from './messages.ts';

const labels = { replied: '已回复', silent: '静默', aborted: '异常中止', unavailable: '不可用' };
type Outcome = keyof typeof labels;
type Request = { source: string; topic: string; author: string };
type Target = Request & {
  member: string; state: 'pending' | Outcome; attempt: string | null; result: string | null;
};

export function deliveryWaits(ctx: Ctx, kernel: TurnKernel, ops: {
  available(topic: string, member: string): boolean;
  isContinuing(turn: TurnRecord): boolean;
  wake(topic: string, memberId?: string): Promise<void>;
}) {
  const { db } = ctx.get('store');
  const messages = ctx.get('messages'), members = ctx.get('members'), topics = ctx.get('topics');
  db.exec(`
    CREATE TABLE IF NOT EXISTS a2a_waits (
      source TEXT NOT NULL, topic TEXT NOT NULL, author TEXT NOT NULL, member TEXT NOT NULL,
      state TEXT NOT NULL DEFAULT 'pending', attempt TEXT, result TEXT, receipt TEXT,
      PRIMARY KEY (source, member)
    );
    CREATE INDEX IF NOT EXISTS a2a_waits_open ON a2a_waits(topic, member, author) WHERE receipt IS NULL;
    CREATE INDEX IF NOT EXISTS a2a_waits_receipt ON a2a_waits(receipt) WHERE receipt IS NOT NULL;
  `);
  const add = db.prepare('INSERT INTO a2a_waits (source, topic, author, member) VALUES (?, ?, ?, ?)');
  const open = db.prepare('SELECT DISTINCT topic FROM a2a_waits WHERE receipt IS NULL');
  const requests = db.prepare('SELECT DISTINCT source, topic, author FROM a2a_waits WHERE topic = ? AND receipt IS NULL');
  const targets = db.prepare('SELECT * FROM a2a_waits WHERE source = ? ORDER BY rowid');
  const bySender = db.prepare('SELECT * FROM a2a_waits WHERE topic = ? AND member = ? AND author = ? AND receipt IS NULL');
  const pendingBySender = db.prepare("SELECT * FROM a2a_waits WHERE topic = ? AND member = ? AND author = ? AND receipt IS NULL AND state = 'pending'");
  const bind = db.prepare("UPDATE a2a_waits SET attempt = ? WHERE source = ? AND member = ? AND state = 'pending' AND result IS NULL");
  const claim = db.prepare("UPDATE a2a_waits SET attempt = ?, result = ? WHERE source = ? AND member = ? AND state = 'pending'");
  const finish = db.prepare("UPDATE a2a_waits SET state = ?, result = ? WHERE source = ? AND member = ? AND state = 'pending'");
  const complete = db.prepare('UPDATE a2a_waits SET receipt = ? WHERE source = ? AND receipt IS NULL');
  const results = db.prepare('SELECT * FROM a2a_waits WHERE receipt = ? AND author = ? ORDER BY rowid');
  const hasReceipt = db.prepare('SELECT 1 FROM a2a_waits WHERE receipt = ? AND author = ? LIMIT 1');
  const drop = db.prepare('DELETE FROM a2a_waits WHERE source = ?');
  const enqueue = db.prepare('INSERT OR IGNORE INTO a2a_addressed (topic_id, message_id, member_id, seq) VALUES (?, ?, ?, ?)');

  function register(source: Message) {
    const author = source.from.id;
    if (source.to.includes(author)) throw new HttpError(400, '汇聚收件人不能包含发起人自己');
    const clients = source.to.filter((member) => ops.available(source.topicId, member));
    if (!clients.length) throw new HttpError(400, '汇聚至少需要一位可接话的客户端成员');
    if (!visibleTo(source.visibility, author, members.isLocal) || !floor(source, author)) throw new HttpError(400, '汇聚发起人须能查看交单及所在楼');
    for (const member of clients) add.run(source.id, source.topicId, author, member);
  }

  function floor(source: Message, author: string) {
    return source.thread ? messages.forMember(author).get(source.thread, { includeDeleted: true }) : source;
  }

  // No pending receipt is created for the requester. Unrelated mentions, even on this floor, are ordinary work.
  const related = (message: Message, target: Target) => message.from.kind === 'member' && message.from.id === target.member
    && (message.replyTo === target.source || message.read.includes(target.source) || message.id === target.result
      || (message.status === 'failed' && message.turnId !== null && message.turnId === target.attempt));
  const relatedTo = (rows: Target[], message: Message) => rows.some((t) => related(message, t));
  /** Held back from the requester: an answer for a target still pending. A target already settled answers anew as ordinary work. */
  const isResult = (message: Message, to: string) => message.from.kind === 'member'
    && relatedTo(pendingBySender.all(message.topicId, message.from.id, to) as Target[], message);
  const inOpenRequest = (message: Message, to: string) => message.from.kind === 'member'
    && relatedTo(bySender.all(message.topicId, message.from.id, to) as Target[], message);

  function recordClaim(message: Message) {
    if (message.turnId || !message.replyTo || !message.read.includes(message.replyTo) || message.from.kind !== 'member') return;
    const live = kernel.liveSlot(message.topicId, message.from.id);
    if (live && !live.followUpOf) claim.run(live.turnId, message.id, message.replyTo, live.memberId);
  }

  function settled(live: RunningTurn) {
    if (live.followUpOf) return;
    const returned = kernel.deferredOf(live);
    for (const id of live.delivered) bind.run(returned.has(id) ? null : live.turnId, id, live.memberId);
  }

  /** Whether `author` has a pending gather wait on `live.memberId` that `settled(live)` will bind to `live.turnId`. */
  function pendingForLive(live: RunningTurn, author: string) {
    if (live.followUpOf) return false;
    const returned = kernel.deferredOf(live);
    const bound = new Set(live.delivered.filter((id) => !returned.has(id)));
    const rows = pendingBySender.all(live.topicId, live.memberId, author) as Target[];
    return rows.some((t) => t.result === null && (
      bound.has(t.source)
      || (t.attempt !== null && t.attempt === live.turnId)
      || (live.replyTo !== undefined && t.source === live.replyTo && !returned.has(t.source))
    ));
  }

  function outcome(t: Target) {
    if (!ops.available(t.topic, t.member)) return { state: 'unavailable' as const, result: null };
    if (!t.attempt) return;
    const turn = kernel.turns(t.topic, { turnId: t.attempt })[0];
    if (!turn || turn.status === 'running') return;
    if (t.result) return { state: 'replied' as const, result: t.result };
    if (ops.isContinuing(turn)) return;
    if (turn.status === 'completed') {
      const trace = turn.trace;
      if (!trace?.read.includes(t.source)) return;
      const attached = turn.replyId ? trace.replies?.find((reply) => reply.messageId === turn.replyId) : undefined;
      const answeredHere = !attached || attached.kind === 'default'
        || (attached.kind === 'post' && attached.replyTo === t.source);
      const output = answeredHere && trace.parts.some((part) => part.type === 'text' ? !!part.text.trim()
        : part.type !== 'thinking' && part.type !== 'tool' && part.type !== 'reference');
      const result = output && turn.replyId && messages.stored(turn.replyId)?.seq != null ? turn.replyId : null;
      return { state: result ? 'replied' as const : 'silent' as const, result };
    }
    // A failure is final for the request. Whoever retries it later, a person or a plugin, starts ordinary work.
    return { state: 'aborted' as const, result: null };
  }

  function reconcile(request: Request) {
    const { source, topic, author } = request;
    const current = topics.get(topic);
    const history = messages.forMember(author);
    const original = history.get(source);
    const head = original && floor(original, author);
    const rows = targets.all(source) as Target[];
    if (!original || !head || !current || current.deletedAt || current.archivedAt !== null || !ops.available(topic, author)) {
      // Cancellation restores only actual, visible mentions. Replies sent to nobody stay informational.
      ctx.get('store').tx(() => {
        drop.run(source);
        for (const m of history.range(topic, 0)) {
          if (m.to.includes(author) && rows.some((t) => related(m, t)) && !inOpenRequest(m, author))
            enqueue.run(topic, m.id, author, m.seq);
        }
      });
      void ops.wake(topic, author);
      return;
    }
    let pending = false;
    for (const t of rows) {
      if (t.state !== 'pending') continue;
      const answer = outcome(t);
      if (!answer) pending = true;
      else finish.run(answer.state, answer.result, source, t.member);
    }
    if (pending) return;
    const visibility = narrowVisibility([head.visibility, original.visibility], members.isLocal);
    messages.publish({
      topicId: topic, from: { kind: 'system', id: 'a2a' }, replyTo: source,
      content: '本次交单的收件人均已处理完。', to: [author], visibility,
    }, (notice) => {
      if (!complete.run(notice.id, source).changes) throw new Error('交单已经结清');
      enqueue.run(topic, notice.id, author, notice.seq);
    });
    void ops.wake(topic, author);
  }

  // Resolve after turn.ended listeners have reserved cleanup or queued a retry.
  const scheduled = new Set<string>();
  function schedule(topic: string) {
    if (scheduled.has(topic) || !ctx.runtime.ready) return;
    scheduled.add(topic);
    queueMicrotask(() => {
      scheduled.delete(topic);
      if (kernel.isStopped()) return;
      for (const request of requests.all(topic) as Request[]) {
        try { reconcile(request); }
        catch (error) { ctx.runtime.onError('a2a.wait', error); }
      }
    });
  }
  const refresh = () => {
    if (kernel.isStopped() || !ctx.runtime.ready) return;
    for (const row of open.all()) schedule(row.topic as string);
  };
  ctx.on('host.started', refresh);
  ctx.on('message.deleted', ({ topicId, id }) => {
    db.prepare('DELETE FROM a2a_waits WHERE receipt = ?').run(id);
    schedule(topicId);
  });
  ctx.on('members.changed', refresh);
  ctx.on('topic.updated', ({ topic, trashChanged }) => {
    schedule(topic.id);
    for (const id of trashChanged ?? []) schedule(id);
  });
  ctx.on('topic.purged', ({ topicIds }) => {
    for (const id of topicIds) db.prepare('DELETE FROM a2a_waits WHERE topic = ?').run(id);
  });

  // Re-check visibility at dispatch and replay. Never persist the per-recipient details in the public message.
  function input(message: Message, member: string) {
    if (message.from.kind !== 'system') return message;
    const rows = results.all(message.id, member) as Target[];
    if (!rows.length) return message;
    const lines = rows.map((t) => {
      const m = t.result && messages.forMember(member).get(t.result);
      const id = m && visibleInTurn(m.visibility, member, message.visibility, members.isLocal) ? ' · ' + m.id : '';
      return '- ' + (members.get(t.member)?.name ?? t.member) + '：' + labels[t.state as Outcome] + id;
    });
    return { ...message, content: [message.content, ...lines].join('\n') };
  }
  const isReceipt = (messageId: string, author: string) => hasReceipt.get(messageId, author) !== undefined;
  return { register, recordClaim, isResult, isReceipt, pendingForLive, settled, input, schedule, refresh };
}
