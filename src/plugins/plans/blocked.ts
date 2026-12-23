import { address } from 'hostlet/sdk';
import type { BlockedHandoff, Ctx, Message, Topic } from 'hostlet/sdk';
import type { Plan, Step } from './index.ts';
import { planRefs } from './dependencies.ts';
import { requestTopic } from './progress.ts';

type Book = { topic: Topic; plan: Plan };
export type BlockedWait = { fact: BlockedHandoff; step: Step };
export type BlockedWaitAnswer = Pick<Message, 'topicId' | 'id' | 'from' | 'createdAt'>;

/** A floor can contain many revisions. Only a declaration about this particular rejected delivery can take it over. */
export function blockedPlanWaits(ctx: Ctx, books: () => Book[]) {
  const messages = ctx.get('messages'), a2a = ctx.get('a2a');
  const matches = (fact: BlockedHandoff, plan: Plan, step: Step) => {
    if (!step.where || !step.waitingOn || !fact.blocked.includes(step.waitingOn)
      || fact.delivered.includes(step.waitingOn) || requestTopic(step.where) !== fact.sourceTopicId) return false;
    const request = messages.forMember(step.by).get(step.where.split('/')[1]!);
    if (!request || request.topicId !== fact.sourceTopicId) return false;
    if (fact.kind === 'reply') return request.from.id === fact.from && request.id === fact.sourceMessageId;
    // Tool sends have no published destination message. An explicit plan reference binds the same turn or quoted request.
    return (step.by === fact.from || request.from.id === fact.from) && planRefs(fact.content).includes(plan.id)
      && (request.id === fact.sourceMessageId || fact.sourceIds?.includes(request.id)
        || !!fact.turnId && request.turnId === fact.turnId);
  };
  const forWait = (plan: Plan): BlockedWait | undefined => {
    if (!plan.waiting || !('on' in plan.waiting)) return;
    const step = plan.trail.findLast((s) => s.what === 'waiting');
    const topicId = requestTopic(plan.waiting.where ?? step?.where);
    if (!step || !topicId) return;
    const matchedStep = plan.waiting.where && !step.where ? { ...step, where: plan.waiting.where } : step;
    const fact = a2a.blockedHandoffs(topicId, matchedStep.by).findLast((h) => matches(h, plan, matchedStep));
    return fact && { fact, step: matchedStep };
  };
  const forEvent = (event: { id: string; sourceTopicId: string }) => {
    const candidates: (Book & BlockedWait)[] = [];
    const reads = new Map<string, BlockedHandoff | undefined>();
    for (const book of books()) {
      for (const step of book.plan.trail.toReversed()) {
        if (step.what !== 'waiting' || requestTopic(step.where) !== event.sourceTopicId) continue;
        if (!reads.has(step.by)) reads.set(step.by, a2a.blockedHandoffs(event.sourceTopicId, step.by).find((h) => h.id === event.id));
        const fact = reads.get(step.by);
        if (!fact || !matches(fact, book.plan, step)) continue;
        candidates.push({ ...book, fact, step });
        break;
      }
    }
    // One message cannot decide between two plans that both claim the same delivery.
    return candidates.length === 1 ? candidates[0] : undefined;
  };
  const resolve = ({ fact, step }: BlockedWait) => {
    a2a.resolveBlockedHandoff(fact.id, step.by, fact.remaining.length ? step.waitingOn : undefined);
  };
  return { forWait, forEvent, resolve };
}

/** A returned or escalated receipt goes to someone else. Only an addressed message in the original destination proves delivery. */
export function receivedHandoff(ctx: Ctx, fact: BlockedHandoff, memberId: string, receipt = fact.receipts?.[memberId] ?? fact.receipt) {
  if (!receipt || receipt.topicId !== fact.topicId) return;
  const message = ctx.get('messages').forMember(memberId).get(receipt.messageId);
  if (!message || message.topicId !== fact.topicId || !message.to.includes(memberId)) return;
  // A person can explicitly quote this handoff on another floor. Only the transport's individual receipt proves that link.
  if ((message.thread ?? undefined) !== fact.thread && fact.receipts?.[memberId]?.messageId !== message.id) return;
  return address.message(message.topicId, message.id);
}

/**
 * Check whether the receiver of a claimed or manually delivered blocked handoff has replied to that recovered message.
 * Only applies to transport-recovered blocked handoffs (normal stall nudges use `approval.plan-action` cards).
 */
export function answeredBlockedWait(ctx: Ctx, blocked: BlockedWait, waitingOn: string): BlockedWaitAnswer | undefined {
  const where = receivedHandoff(ctx, blocked.fact, waitingOn);
  if (!where) return undefined;
  const msgId = where.split('/')[1];
  if (!msgId) return undefined;
  const messages = ctx.get('messages');
  const a2a = ctx.get('a2a');
  const reader = messages.forMember(waitingOn);
  const sent = reader.get(msgId);
  if (!sent || sent.seq === null || !sent.to.includes(waitingOn) || !a2a.worksIn(sent.topicId, waitingOn)) return undefined;
  const answer = reader.heads(sent.topicId, sent.createdAt).find((head) => head.seq !== null
    && head.seq > sent.seq!
    && head.from.kind === 'member' && head.from.id === waitingOn
    && head.status !== 'failed' && head.status !== 'canceled'
    && head.content.trim()
    && (head.replyTo === sent.id || head.thread === sent.id || !!reader.get(head.id)?.read.includes(sent.id)));
  return answer ? { topicId: sent.topicId, id: answer.id, from: answer.from, createdAt: answer.createdAt } : undefined;
}
