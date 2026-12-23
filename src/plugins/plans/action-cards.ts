import type { Ctx, Message, Part, Sender } from 'hostlet/sdk';

export const ACTION_CARD = 'approval.plan-action';
export const MAX_CONTINUE_EXTENSIONS = 2;

export type EscalationLevel = 0 | 1 | 2 | 3 | 4;
export type PlanActionTier = 1 | 2 | 3 | 4;
export type PlanActionRole = 'handler' | 'assignee' | 'creator' | 'owner';
export type PlanActionKind = 'nudge' | 'escalate' | 'owner-escalate' | 'owner-wait' | 'blocked' | 'due';
export type ActionCardPart = Extract<Part, { type: 'card' }>;

export interface PlanActionData {
  plan: string;
  roundKey: string;
  tier: PlanActionTier;
  kind: PlanActionKind;
  role?: PlanActionRole;
  continued?: number;
}

export interface PlanActionRoundState {
  /** Active pending action card in this roundKey, if any. */
  pending?: { message: Message; card: ActionCardPart; data: PlanActionData };
  /** Highest tier already ended in this roundKey (expired, target_unavailable, or agent escalated/rejected). */
  closedTier: EscalationLevel;
  /** Highest tier that received a "continue" answer in this roundKey. */
  lastContinueTier: EscalationLevel;
  /** Timestamp of the most recent card activity in this roundKey. */
  lastAt: number;
  /** Number of consecutive "continue" answers recorded in this roundKey. */
  continueCount: number;
  /** Timestamp of the latest "continue" answer in this roundKey. */
  lastContinuedAt?: number;
  /** True once tier 4 (owner intervention card) has been answered in this roundKey. */
  ownerSettled: boolean;
  /** True while an answered action card is still awaiting its consumer (`useActionAnswer`) to write `outcome`. */
  settling?: boolean;
}

export const actionCardPart = (message?: Message): ActionCardPart | undefined =>
  message?.parts.find((part): part is ActionCardPart => part.type === 'card' && part.kind === ACTION_CARD);

export function actionCardData(card?: { kind?: string; data?: Record<string, unknown> }): PlanActionData | undefined {
  if (!card || card.kind !== ACTION_CARD) return undefined;
  const data = card.data;
  if (!data || typeof data.plan !== 'string' || typeof data.roundKey !== 'string') return undefined;
  const tier = data.tier;
  if (tier !== 1 && tier !== 2 && tier !== 3 && tier !== 4) return undefined;
  const kind = data.kind;
  if (kind !== 'nudge' && kind !== 'escalate' && kind !== 'owner-escalate'
    && kind !== 'owner-wait' && kind !== 'blocked' && kind !== 'due') return undefined;
  const role = data.role === 'handler' || data.role === 'assignee' || data.role === 'creator' || data.role === 'owner'
    ? data.role : undefined;
  const continued = typeof data.continued === 'number' && Number.isFinite(data.continued) ? data.continued : undefined;
  return {
    plan: data.plan,
    roundKey: data.roundKey,
    tier,
    kind,
    ...(role ? { role } : {}),
    ...(continued !== undefined ? { continued } : {}),
  };
}

/**
 * In-memory projection of all `approval.plan-action` cards sent by `plans`.
 * Cards stored in channel history are the sole persistent source of truth (no patrol.json).
 */
export class PlanActionIndex {
  private readonly sender: Sender;
  private readonly byPlan = new Map<string, Map<string, Message>>();
  private readonly planByMsg = new Map<string, string>();

  constructor(ctx: Ctx, sender: Sender) {
    this.sender = sender;
    const messages = ctx.get('messages');
    for (const message of messages.withPart({ type: 'card' })) {
      this.ingest(message);
    }
    ctx.on('message.appended', ({ message }) => this.ingest(message));
    ctx.on('message.changed', ({ message }) => this.ingest(message));
    ctx.on('message.deleted', ({ id }) => this.remove(id));
  }

  private isOurs(message: Message): boolean {
    return message.from.kind === this.sender.kind && message.from.id === this.sender.id;
  }

  private ingest(message: Message): void {
    if (message.deletedAt !== undefined) {
      this.remove(message.id);
      return;
    }
    if (!this.isOurs(message)) return;
    const card = actionCardPart(message);
    const data = actionCardData(card);
    if (!card || !data) {
      this.remove(message.id);
      return;
    }
    const prevPlan = this.planByMsg.get(message.id);
    if (prevPlan && prevPlan !== data.plan) {
      this.remove(message.id);
    }
    this.planByMsg.set(message.id, data.plan);
    let bucket = this.byPlan.get(data.plan);
    if (!bucket) {
      bucket = new Map();
      this.byPlan.set(data.plan, bucket);
    }
    bucket.set(message.id, message);
  }

  private remove(messageId: string): void {
    const planId = this.planByMsg.get(messageId);
    if (!planId) return;
    this.planByMsg.delete(messageId);
    const bucket = this.byPlan.get(planId);
    if (!bucket) return;
    bucket.delete(messageId);
    if (!bucket.size) this.byPlan.delete(planId);
  }

  /** Return all `approval.plan-action` message IDs ever issued for this plan (for latestWork & unread filtering). */
  cardIdsFor(planId: string): ReadonlySet<string> {
    const bucket = this.byPlan.get(planId);
    return bucket ? new Set(bucket.keys()) : EMPTY_IDS;
  }

  /** Return all currently pending `approval.plan-action` messages across plans (or for one plan). */
  pendingFor(planId?: string): Message[] {
    if (planId !== undefined) {
      const bucket = this.byPlan.get(planId);
      if (!bucket) return [];
      return [...bucket.values()].filter((m) => actionCardPart(m)?.state === 'pending');
    }
    const out: Message[] = [];
    for (const bucket of this.byPlan.values()) {
      for (const m of bucket.values()) {
        if (actionCardPart(m)?.state === 'pending') out.push(m);
      }
    }
    return out;
  }

  /** Return the pending action card for this plan addressed to `viewerId`, if any. */
  pendingForViewer(planId: string, viewerId: string): Message | undefined {
    const bucket = this.byPlan.get(planId);
    if (!bucket) return undefined;
    let latest: Message | undefined;
    for (const m of bucket.values()) {
      const card = actionCardPart(m);
      if (card?.state === 'pending' && (card.to ?? []).includes(viewerId)) {
        if (!latest || m.createdAt >= latest.createdAt) latest = m;
      }
    }
    return latest;
  }

  /** Derive the exact escalation state of `(planId, roundKey)` purely from stored action cards. */
  roundState(planId: string, roundKey: string): PlanActionRoundState {
    const state: PlanActionRoundState = {
      closedTier: 0,
      lastContinueTier: 0,
      lastAt: 0,
      continueCount: 0,
      ownerSettled: false,
    };
    const bucket = this.byPlan.get(planId);
    if (!bucket) return state;
    const cards = [...bucket.values()]
      .map((message) => {
        const card = actionCardPart(message);
        const data = actionCardData(card);
        return card && data && data.roundKey === roundKey ? { message, card, data } : undefined;
      })
      .filter((entry): entry is NonNullable<typeof entry> => !!entry)
      .sort((a, b) => a.message.createdAt - b.message.createdAt);

    for (const { message, card, data } of cards) {
      const activityAt = card.answer?.at ?? message.createdAt;
      if (activityAt > state.lastAt) state.lastAt = activityAt;

      if (card.state === 'pending') {
        state.pending = { message, card, data };
        continue;
      }
      if (card.state === 'closed') {
        // Only expiry or target unavailability advances the escalation tier; superseded/withdrawn do not.
        if (card.closeReason === 'expired' || card.closeReason === 'target_unavailable') {
          if (data.tier > state.closedTier) state.closedTier = data.tier;
        }
        continue;
      }
      if (card.state === 'answered' && card.answer) {
        if (!card.outcome) {
          state.settling = true;
          continue;
        }
        if (data.tier === 4) {
          state.ownerSettled = true;
          state.closedTier = 4;
          continue;
        }
        const picked = card.answer.picked?.[0];
        if (card.answer.approved && picked === 'continue') {
          state.continueCount += 1;
          if (data.tier > state.lastContinueTier) state.lastContinueTier = data.tier;
          state.lastContinuedAt = Math.max(state.lastContinuedAt ?? 0, card.answer.at);
        } else {
          // Member explicitly rejected or picked "handoff" to escalate upstream.
          if (data.tier > state.closedTier) state.closedTier = data.tier;
        }
      }
    }
    return state;
  }
}

const EMPTY_IDS: ReadonlySet<string> = new Set();
