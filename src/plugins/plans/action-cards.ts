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
  pending?: { message: Message; card: ActionCardPart; data: PlanActionData };
  closedTier: EscalationLevel;
  lastContinueTier: EscalationLevel;
  lastAt: number;
  continueCount: number;
  lastContinuedAt?: number;
  ownerSettled: boolean;
  settling?: boolean;
}

const ACTION_KINDS = new Set<string>(['nudge', 'escalate', 'owner-escalate', 'owner-wait', 'blocked', 'due']);
const ACTION_ROLES = new Set<string>(['handler', 'assignee', 'creator', 'owner']);
const EMPTY_IDS: ReadonlySet<string> = new Set();

export const actionCardPart = (message?: Message): ActionCardPart | undefined =>
  message?.parts.find((part): part is ActionCardPart => part.type === 'card' && part.kind === ACTION_CARD);

export function actionCardData(card?: { kind?: string; data?: Record<string, unknown> }): PlanActionData | undefined {
  if (!card || card.kind !== ACTION_CARD || !card.data) return undefined;
  const { plan, roundKey, tier, kind, role, continued } = card.data;
  if (typeof plan !== 'string' || typeof roundKey !== 'string') return undefined;
  if (tier !== 1 && tier !== 2 && tier !== 3 && tier !== 4) return undefined;
  if (typeof kind !== 'string' || !ACTION_KINDS.has(kind)) return undefined;
  return {
    plan,
    roundKey,
    tier,
    kind: kind as PlanActionKind,
    ...(typeof role === 'string' && ACTION_ROLES.has(role) ? { role: role as PlanActionRole } : {}),
    ...(typeof continued === 'number' && Number.isFinite(continued) ? { continued } : {}),
  };
}

/** In-memory projection of all `approval.plan-action` cards sent by `plans` (channel history is the sole truth). */
export class PlanActionIndex {
  private readonly sender: Sender;
  private readonly byPlan = new Map<string, Map<string, Message>>();
  private readonly planByMsg = new Map<string, string>();

  constructor(ctx: Ctx, sender: Sender) {
    this.sender = sender;
    for (const message of ctx.get('messages').withPart({ type: 'card' })) this.ingest(message);
    ctx.on('message.appended', ({ message }) => this.ingest(message));
    ctx.on('message.changed', ({ message }) => this.ingest(message));
    ctx.on('message.deleted', ({ id }) => this.remove(id));
  }

  private ingest(message: Message): void {
    if (message.deletedAt !== undefined) return this.remove(message.id);
    if (message.from.kind !== this.sender.kind || message.from.id !== this.sender.id) return;
    const data = actionCardData(actionCardPart(message));
    if (!data) return this.remove(message.id);
    if (this.planByMsg.get(message.id) && this.planByMsg.get(message.id) !== data.plan) this.remove(message.id);
    this.planByMsg.set(message.id, data.plan);
    let bucket = this.byPlan.get(data.plan);
    if (!bucket) this.byPlan.set(data.plan, bucket = new Map());
    bucket.set(message.id, message);
  }

  private remove(messageId: string): void {
    const planId = this.planByMsg.get(messageId);
    if (!planId) return;
    this.planByMsg.delete(messageId);
    const bucket = this.byPlan.get(planId);
    bucket?.delete(messageId);
    if (bucket && !bucket.size) this.byPlan.delete(planId);
  }

  cardIdsFor(planId: string): ReadonlySet<string> {
    const bucket = this.byPlan.get(planId);
    return bucket ? new Set(bucket.keys()) : EMPTY_IDS;
  }

  pendingFor(planId?: string): Message[] {
    const buckets = planId !== undefined ? [this.byPlan.get(planId)].filter(Boolean) as Map<string, Message>[] : [...this.byPlan.values()];
    const out: Message[] = [];
    for (const bucket of buckets) {
      for (const m of bucket.values()) if (actionCardPart(m)?.state === 'pending') out.push(m);
    }
    return out;
  }

  pendingForViewer(planId: string, viewerId: string): Message | undefined {
    let latest: Message | undefined;
    for (const m of this.byPlan.get(planId)?.values() ?? []) {
      const card = actionCardPart(m);
      if (card?.state === 'pending' && (card.to ?? []).includes(viewerId) && (!latest || m.createdAt >= latest.createdAt)) latest = m;
    }
    return latest;
  }

  roundState(planId: string, roundKey: string): PlanActionRoundState {
    const state: PlanActionRoundState = { closedTier: 0, lastContinueTier: 0, lastAt: 0, continueCount: 0, ownerSettled: false };
    const cards = [...(this.byPlan.get(planId)?.values() ?? [])]
      .flatMap((message) => {
        const card = actionCardPart(message), data = actionCardData(card);
        return card && data && data.roundKey === roundKey ? [{ message, card, data }] : [];
      })
      .sort((a, b) => a.message.createdAt - b.message.createdAt);

    for (const { message, card, data } of cards) {
      const activityAt = card.answer?.at ?? message.createdAt;
      if (activityAt > state.lastAt) state.lastAt = activityAt;
      if (card.state === 'pending') { state.pending = { message, card, data }; continue; }
      if (card.state === 'closed') {
        if ((card.closeReason === 'expired' || card.closeReason === 'target_unavailable') && data.tier > state.closedTier) {
          state.closedTier = data.tier;
        }
        continue;
      }
      if (card.state === 'answered' && card.answer) {
        if (!card.outcome) { state.settling = true; continue; }
        if (data.tier === 4) { state.ownerSettled = true; state.closedTier = 4; continue; }
        if (card.answer.approved && card.answer.picked?.[0] === 'continue') {
          state.continueCount += 1;
          if (data.tier > state.lastContinueTier) state.lastContinueTier = data.tier;
          state.lastContinuedAt = Math.max(state.lastContinuedAt ?? 0, card.answer.at);
        } else if (data.tier > state.closedTier) {
          state.closedTier = data.tier;
        }
      }
    }
    return state;
  }
}
