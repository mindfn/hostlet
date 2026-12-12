import { address, addressLink, HttpError, visibleInTurn, visibleTo } from 'hostlet/sdk';
import type { Message, Plugin, TurnRecord } from 'hostlet/sdk';

const name = 'gather';
const labels = { replied: '已回复', silent: '静默', aborted: '异常中止', unavailable: '不可用' };
type Outcome = keyof typeof labels;
type Group = { source: string; topic: string; author: string };
type Target = {
  source: string;
  member: string;
  state: 'pending' | Outcome;
  turn: string | null;
  reply: string | null;
  claim: string | null;
  deferred: number;
  result: string | null;
};
type SettledTarget = Target & { state: Outcome };

const evidence = (turn: TurnRecord) => turn.trace ?? turn.silent;
const publicOutput = (turn: TurnRecord) => evidence(turn)?.parts.some((part) => {
  if (part.type === 'text') return part.text.trim().length > 0;
  return part.type !== 'thinking' && part.type !== 'tool';
});

export default function gatherPlugin(): Plugin {
  return {
    name,
    title: '汇聚唤醒',
    about: '等一条交单的客户端收件人全部处理完，再在交单当前所在楼唤醒发起人一次。',
    group: '宿主',
    needs: ['a2a', 'members', 'messages', 'store', 'topics'],
    start(ctx) {
      ctx.note('turn.ended', { title: '按本次交单的实际尝试结算收件人', when: '有等这位收件人处理完的汇聚' });
      const a2a = ctx.get('a2a'), members = ctx.get('members'), messages = ctx.get('messages'), topics = ctx.get('topics');
      const { db } = ctx.get('store');
      const { sender } = members.register(ctx, { name: '汇聚唤醒', handle: 'gather', suggest: false });
      db.exec(`
        CREATE TABLE IF NOT EXISTS gather_groups (
          source TEXT PRIMARY KEY, topic TEXT NOT NULL, author TEXT NOT NULL, floor TEXT NOT NULL,
          state TEXT NOT NULL DEFAULT 'waiting', summary TEXT
        );
        CREATE INDEX IF NOT EXISTS gather_waiting ON gather_groups(topic, author) WHERE state = 'waiting';
        CREATE TABLE IF NOT EXISTS gather_targets (
          source TEXT NOT NULL, member TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'pending',
          turn TEXT, reply TEXT, claim TEXT, deferred INTEGER NOT NULL DEFAULT 0, result TEXT,
          PRIMARY KEY (source, member)
        );
      `);
      const waiting = db.prepare("SELECT source, topic, author FROM gather_groups WHERE state = 'waiting'");
      const inTopic = db.prepare("SELECT source, topic, author FROM gather_groups WHERE state = 'waiting' AND topic = ?");
      const matching = db.prepare(`SELECT g.source, g.topic, g.author, t.member, t.state,
        t.turn, t.reply, t.claim, t.deferred, t.result FROM gather_groups g JOIN gather_targets t USING (source)
        WHERE g.state = 'waiting' AND t.state = 'pending' AND g.topic = ? AND t.member = ?`);
      const heldTargets = db.prepare(`SELECT g.source, t.member, t.turn, t.claim FROM gather_groups g JOIN gather_targets t USING (source)
        WHERE g.state = 'waiting' AND g.topic = ? AND g.author = ?`);
      const targets = db.prepare('SELECT * FROM gather_targets WHERE source = ? ORDER BY rowid');
      const addGroup = db.prepare('INSERT INTO gather_groups (source, topic, author, floor) VALUES (?, ?, ?, ?)');
      const addTarget = db.prepare('INSERT INTO gather_targets (source, member) VALUES (?, ?)');
      const remember = db.prepare(`UPDATE gather_targets SET claim = CASE WHEN turn = ? OR reply = ? THEN claim ELSE NULL END,
        turn = ?, reply = ?, deferred = ? WHERE source = ? AND member = ?`);
      const claim = db.prepare('UPDATE gather_targets SET claim = ? WHERE source = ? AND member = ?');
      const finish = db.prepare('UPDATE gather_targets SET state = ?, result = ? WHERE source = ? AND member = ?');
      const done = db.prepare("UPDATE gather_groups SET state = 'done', summary = ? WHERE source = ? AND state = 'waiting'");
      const cancel = db.prepare("UPDATE gather_groups SET state = 'canceled' WHERE source = ? AND state = 'waiting'");
      const purgeTargets = db.prepare('DELETE FROM gather_targets WHERE source IN (SELECT source FROM gather_groups WHERE topic = ?)');
      const purgeGroups = db.prepare('DELETE FROM gather_groups WHERE topic = ?');
      const of = (source: string) => targets.all(source) as Target[];
      const forMember = (topic: string, member: string) => matching.all(topic, member) as (Group & Target)[];

      type Binding = Pick<Target, 'source' | 'member' | 'turn' | 'claim'>;
      // Use the same causal edges when holding a callback and when consuming it with the summary.
      const belongs = (message: Message | undefined, bindings: Binding[]) => {
        if (!message || message.from.kind !== 'member') return false;
        const related = bindings.filter(({ member }) => message.from.id === member);
        if (!related.length) return false;
        if (related.some(({ source, claim }) => message.replyTo === source || message.read.includes(source) || message.id === claim)) return true;
        if (message.status !== 'failed' || !message.turnId) return false;
        if (related.some(({ turn }) => turn === message.turnId)) return true;
        // An appended source can fail before turn.ended has bound it to this attempt.
        const attempt = a2a.turns(message.topicId, { turnId: message.turnId, summary: true })[0];
        return !!attempt && related.some(({ source }) => evidence(attempt)?.delivered.includes(source));
      };
      const unregisterGate = a2a.registerWakeGate((topic, author, unread) => {
        const held = heldTargets.all(topic, author) as Binding[];
        return held.length ? unread.filter((message) => belongs(message, held)).map(({ id }) => id) : [];
      });

      const available = (topic: string, id: string) => {
        const member = members.get(id);
        return !!member?.enabled && !!member.adapter && a2a.worksIn(topic, id);
      };
      const unread = (topic: string, member: string) => new Set(a2a.pending({ topicId: topic, memberId: member }).map(({ messageId }) => messageId));
      const rememberAttempt = (target: Target, id: string, reply: string, deferred = false) =>
        remember.run(id, reply, id, reply, Number(deferred), target.source, target.member);
      const activeRetry = (group: Group, turn: TurnRecord) => {
        if (a2a.live(group.topic).some((live) => live.memberId === turn.memberId
          && (live.turnId === turn.id || live.messageId === turn.replyId || live.followUpOf === turn.id))) return true;
        return a2a.queuedRetries(group.topic, turn.memberId).some((retry) => retry.memberId === turn.memberId && retry.replyId === turn.replyId);
      };

      const settleTarget = (group: Group, target: Target, turn: TurnRecord | undefined) => {
        if (!available(group.topic, target.member)) {
          finish.run('unavailable', null, group.source, target.member);
          return;
        }
        if (!turn || target.deferred || turn.status === 'running') return;
        // A reply on disk that exactly claimed the source stands, whatever else the same attempt did afterwards.
        if (target.claim) {
          finish.run('replied', target.claim, group.source, target.member);
          return;
        }
        if (turn.interrupted || activeRetry(group, turn)) return;
        if (turn.status === 'completed') {
          // Marking a receipt outside the attempt cannot turn an unrelated answer into a result.
          if (!evidence(turn)?.read.includes(group.source)) return;
          const published = messages.stored(turn.replyId);
          const result = published?.seq != null && publicOutput(turn) ? published.id : null;
          finish.run(result ? 'replied' : 'silent', result, group.source, target.member);
          return;
        }
        const recovery = ctx.runtime.has('recovery') ? ctx.get('recovery') : undefined;
        if (!recovery?.gaveUp(turn.replyId, turn.id) && recovery?.waiting(turn.replyId, turn.id)) return;
        finish.run('aborted', null, group.source, target.member);
      };

      const floorFor = (source: Message) => source.thread === null ? source
        : messages.forMember(source.from.id).get(source.thread, { includeDeleted: true });

      const summarize = (group: Group, source: Message, floor: Message, settled: SettledTarget[]) => {
        const history = messages.forMember(group.author);
        const visibility = Array.isArray(floor.visibility)
          ? floor.visibility.filter((id) => visibleTo(source.visibility, id)) : source.visibility;
        const held = [...unread(group.topic, group.author)].filter((id) => belongs(messages.stored(id), settled));
        const rows = settled.map(({ member, state, result }) => {
          const shown = result ? history.get(result) : undefined;
          const link = shown?.seq != null && visibleInTurn(shown.visibility, group.author, visibility)
            ? ` · ${addressLink(address.message(group.topic, shown.id), '查看回复')}` : '';
          return `- ${members.get(member)?.name ?? member}：${labels[state]}${link}`;
        });
        const heading = addressLink(address.message(group.topic, source.id), '本次交单');
        a2a.send({ topicId: group.topic, thread: floor.id, from: sender, targets: [group.author],
          visibility, requireRecipient: true, content: `${heading}的收件人均已处理完。\n\n${rows.join('\n')}` }, {
          recordChange(message) {
            if (!done.run(message.id, group.source).changes) throw new Error('汇聚已经结清');
            a2a.settle(group.author, held);
          },
        });
      };

      const reconcile = (group: Group) => {
        const topic = topics.get(group.topic);
        const source = messages.forMember(group.author).get(group.source);
        const floor = source && floorFor(source);
        if (!topic || topic.deletedAt || topic.archivedAt !== null || !available(group.topic, group.author) || !source || !floor) {
          cancel.run(group.source);
          void a2a.wake(group.topic);
          return;
        }
        for (const target of of(group.source)) {
          if (target.state !== 'pending') continue;
          const turn = target.turn ? a2a.turns(group.topic, { turnId: target.turn })[0] : undefined;
          settleTarget(group, target, turn);
        }
        const settled = of(group.source);
        if (settled.every((target): target is SettledTarget => target.state !== 'pending')) summarize(group, source, floor, settled);
      };

      let stopped = false;
      const scheduled = new Set<string>();
      const schedule = (topic: string) => {
        if (stopped || !ctx.runtime.ready || scheduled.has(topic)) return;
        scheduled.add(topic);
        queueMicrotask(() => {
          scheduled.delete(topic);
          if (stopped) return;
          for (const group of inTopic.all(topic) as Group[]) {
            try { reconcile(group); }
            catch (error) { ctx.runtime.onError('gather.settle', error); }
          }
        });
      };

      ctx.provide('gather', {
        register(source) {
          const author = source.from.id;
          if (source.to.includes(author)) throw new HttpError(400, '汇聚收件人不能包含发起人自己');
          const participants = source.to.filter((id) => available(source.topicId, id));
          if (!participants.length) throw new HttpError(400, '汇聚至少需要一位可接话的客户端成员');
          const floor = floorFor(source);
          if (!floor || !visibleTo(source.visibility, author)) throw new HttpError(400, '汇聚发起人须能查看交单及所在楼');
          addGroup.run(source.id, source.topicId, author, floor.id);
          for (const id of participants) addTarget.run(source.id, id);
        },
      });

      ctx.on('message.appended', ({ message }) => {
        if (!message.replyTo || !message.read.includes(message.replyTo) || message.from.kind !== 'member') return;
        const target = forMember(message.topicId, message.from.id).find(({ source }) => source === message.replyTo);
        if (!target) return;
        const live = a2a.live(message.topicId).find(({ memberId, followUpOf }) => memberId === target.member && !followUpOf);
        if (!live) return;
        rememberAttempt(target, live.turnId, live.messageId);
        claim.run(message.id, target.source, target.member);
      });
      ctx.on('turn.started', ({ turn }) => {
        if (turn.followUpOf) return;
        for (const target of forMember(turn.topicId, turn.memberId)) {
          if (turn.delivered.includes(target.source)) rememberAttempt(target, turn.turnId, turn.messageId);
        }
      });
      ctx.on('turn.ended', ({ turn }) => {
        if (!turn.followUpOf) {
          const sources = evidence(turn)?.delivered ?? [];
          const remaining = unread(turn.topicId, turn.memberId);
          for (const target of forMember(turn.topicId, turn.memberId)) {
            if (target.turn !== turn.id && !sources.includes(target.source)) continue;
            // Explicit deferral survives any outcome. An implicit omission waits only after a successful turn.
            rememberAttempt(target, turn.id, turn.replyId, evidence(turn)?.deferred.includes(target.source) || (turn.status === 'completed' && remaining.has(target.source)));
          }
        }
        // Recovery claims the attempt and any reserved cleanup opens before this check runs.
        schedule(turn.topicId);
      });
      ctx.on('recovery.gaveUp', ({ topicId }) => schedule(topicId));
      ctx.on('message.deleted', ({ topicId }) => schedule(topicId));
      ctx.on('topic.updated', ({ topic, trashChanged }) => {
        schedule(topic.id);
        for (const id of trashChanged ?? []) schedule(id);
      });
      ctx.on('members.changed', () => {
        for (const group of waiting.all() as Group[]) schedule(group.topic);
      });
      ctx.on('topic.purged', ({ topicIds }) => {
        for (const id of topicIds) {
          purgeTargets.run(id);
          purgeGroups.run(id);
        }
      });

      const restore = () => {
        for (const group of waiting.all() as Group[]) {
          for (const target of of(group.source)) {
            if (target.state !== 'pending') continue;
            // A committed attempt can precede the last process's turn.ended listener.
            const turn = a2a.turns(group.topic, { memberId: target.member, summary: true, limit: -1 })
              .find((turn) => !turn.followUpOf && (turn.id === target.turn || evidence(turn)?.delivered.includes(group.source)));
            if (!turn) continue;
            const wasDeferred = evidence(turn)?.deferred.includes(group.source) || (turn.id === target.turn && target.deferred === 1);
            rememberAttempt(target, turn.id, turn.replyId, wasDeferred || (turn.status === 'completed' && unread(group.topic, target.member).has(group.source)));
          }
          schedule(group.topic);
        }
      };
      if (ctx.runtime.ready) restore();
      else ctx.hook('host.ready', restore);
      ctx.on('host.stopping', () => { stopped = true; });
      ctx.effect(() => {
        unregisterGate();
        if (!stopped) for (const group of waiting.all() as Group[]) void a2a.wake(group.topic);
        stopped = true;
      });
    },
  };
}
