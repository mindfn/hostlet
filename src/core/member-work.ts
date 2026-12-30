/** What one member has under way across topics, read from the modules that own it. Nothing here is stored. */
import type { Ctx } from '../runtime/runtime.ts';
import { address } from './address.ts';
import { messageGist, referenceExcerpt, visibleTo } from './messages.ts';
import { array, object, type FromSchema } from './ops.ts';
import type { Message } from './types.ts';

const stringValue = { type: 'string' } as const;
const numberValue = { type: 'number' } as const;

export const memberWorkOutput = array(object({
  topicId: stringValue, title: stringValue,
  turn: object({ startedAt: numberValue, about: stringValue, address: stringValue }, ['startedAt', 'address']),
  jobs: array(object({
    id: stringValue, kind: stringValue, startedAt: numberValue, about: stringValue, address: stringValue,
  }, ['id', 'kind', 'startedAt', 'address'])),
  waiting: object({
    count: numberValue, failed: numberValue,
    latest: object({ from: stringValue, at: numberValue, about: stringValue, address: stringValue }, ['from', 'at', 'address']),
  }, ['count', 'failed', 'latest']),
}, ['topicId', 'title']));

type TopicWork = FromSchema<typeof memberWorkOutput>[number];

/** The answer is read into the asking turn, which anyone in its topic may open: only what everyone may read is excerpted. */
const about = (message?: Message) => {
  const text = message && visibleTo(message.visibility) ? referenceExcerpt(messageGist(message)) : '';
  return text ? { about: text } : {};
};

/** One row per topic with work, those with a turn or a job first, then by the newest thing in it. `asking`: the topic whose running turn is the one asking. */
export function memberWork(ctx: Ctx, memberId: string, asking: string): TopicWork[] {
  const a2a = ctx.get('a2a');
  const history = ctx.get('messages').forMember(memberId);
  const topics = ctx.get('topics');
  const rows = new Map<string, { work: TopicWork; at: number }>();
  const rowOf = (topicId: string, at: number) => {
    const topic = topics.get(topicId);
    // Nothing is delivered in an archived or deleted topic until it is back.
    if (!topic || topic.deletedAt || topic.archivedAt !== null) return;
    const row = rows.get(topicId) ?? { work: { topicId, title: topic.title }, at };
    row.at = Math.max(row.at, at);
    rows.set(topicId, row);
    return row.work;
  };

  const inHand = new Set<string>();
  for (const turn of a2a.live()) {
    if (turn.memberId !== memberId) continue;
    for (const id of turn.unclaimed) inHand.add(id);
    if (turn.topicId === asking) continue;
    const work = rowOf(turn.topicId, turn.startedAt);
    const source = history.get(turn.replyTo ?? turn.delivered[0] ?? '');
    const targetId = source?.id || turn.messageId;
    if (work) work.turn = { startedAt: turn.startedAt, ...about(source), address: targetId ? address.message(turn.topicId, targetId) : address.topic(turn.topicId) };
  }
  for (const { topicId, ...job } of ctx.get('instances').work(memberId)) {
    const work = rowOf(topicId, job.startedAt);
    if (work) (work.jobs ??= []).push(job);
  }
  for (const { topicId, messageId, failed } of a2a.pending({ memberId })) {
    // A receipt outlives the member's place in the topic, but is delivered there only while it works there.
    const message = inHand.has(messageId) || !a2a.worksIn(topicId, memberId) ? undefined : history.get(messageId);
    const work = message && rowOf(topicId, message.createdAt);
    if (!work) continue;
    const { count, failed: before } = work.waiting ?? { count: 0, failed: 0 };
    // Receipts come in channel order, so the last one read is the newest.
    work.waiting = {
      count: count + 1, failed: before + (failed ? 1 : 0),
      latest: { from: message.from.id, at: message.createdAt, ...about(message), address: address.message(topicId, messageId) },
    };
  }
  const active = ({ turn, jobs }: TopicWork) => Number(!!turn || !!jobs);
  return [...rows.values()].sort((a, b) => active(b.work) - active(a.work) || b.at - a.at).map(({ work }) => work);
}
