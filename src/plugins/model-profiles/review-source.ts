import { address, OWNER_ID } from 'hostlet/sdk';
import type {
  A2A, Ctx, Members, Messages, PlanSource, ReviewRecord, ReviewService, Services, Signature,
} from 'hostlet/sdk';
import { familiesOverlap } from './rules.ts';
import { domainOfTopic, type PlanViewLike } from './sources.ts';
import type { Observation, SourceModule } from './types.ts';

type Models = Services['models'];

const PAGE_LIMIT = 100;

interface ActorInfo {
  member: string;
  model: string | null;
  client: string | null;
}

interface RelayerInfo {
  member: string | null;
  model: string | null;
  client: string | null;
  label: '无独立转述' | null;
}

/**
 * Fetch every review record across all pages without silent truncation.
 * Throws if pagination stalls, loops, or returns duplicate cards.
 */
export function listAllReviews(review: ReviewService): ReviewRecord[] {
  const all: ReviewRecord[] = [];
  const seenCursors = new Set<string>();
  const seenCards = new Set<string>();
  let after: string | undefined;

  while (true) {
    const page = review.list({ ...(after ? { after } : {}), limit: PAGE_LIMIT });
    if (!page || !Array.isArray(page.items)) {
      throw new Error('review.list 返回格式无效，拒绝使用不完整的复核统计');
    }
    for (const item of page.items) {
      if (!item || typeof item.card !== 'string' || !item.card) {
        throw new Error('review.list 返回缺少卡号的复核记录');
      }
      if (seenCards.has(item.card)) {
        throw new Error(`review.list 分页返回重复卡号 ${item.card}，拒绝使用异常结果`);
      }
      seenCards.add(item.card);
      all.push(item);
    }
    if (page.next === null) break;
    if (typeof page.next !== 'string' || !page.next || seenCursors.has(page.next)) {
      throw new Error(`review.list 分页游标异常：${String(page.next)}`);
    }
    if (!page.items.length) {
      throw new Error('review.list 返回空页但仍有 next 游标，无法继续分页');
    }
    seenCursors.add(page.next);
    after = page.next;
  }

  return all;
}

function parseChatAddress(raw: string | undefined): { topicId?: string; messageId?: string } {
  if (!raw) return {};
  const cleaned = raw.trim().replace(/^#/, '');
  const match = /^chat-([a-zA-Z0-9_-]+)\/([a-zA-Z0-9_-]+)$/.exec(cleaned);
  if (match) return { topicId: match[1]!, messageId: match[2]! };
  return { messageId: cleaned || undefined };
}

function matchesPlanSource(
  cited: string | undefined,
  primary: PlanSource | undefined,
  fallbackFrom?: { message?: string; doc?: { resource: string; section?: string } },
): boolean {
  const raw = cited?.trim();
  if (!raw) return false;
  const normalized = raw.replace(/^#/, '');

  const checkSource = (src?: { message?: string; doc?: { resource: string } }): boolean => {
    if (!src) return false;
    if (src.message) {
      const canonical = src.message.replace(/^#/, '');
      const msgId = parseChatAddress(canonical).messageId;
      if (normalized === canonical || (!!msgId && normalized === msgId)) return true;
    }
    if (src.doc?.resource && raw === src.doc.resource) return true;
    return false;
  };

  return checkSource(primary) || checkSource(fallbackFrom);
}

function rootCardOf(row: ReviewRecord, byCard: ReadonlyMap<string, ReviewRecord>): string {
  let current = row;
  const seen = new Set<string>([current.card]);
  while (current.supersedes) {
    const parent = byCard.get(current.supersedes);
    if (!parent) return current.supersedes;
    if (seen.has(parent.card)) return current.card;
    seen.add(parent.card);
    current = parent;
  }
  return current.card;
}

function assigneeAt(plan: PlanViewLike | undefined, at: number): string | undefined {
  if (!plan) return undefined;
  const startedBefore = (plan.trail ?? []).filter((step) => step.what === 'started' && step.assignee && step.at <= at);
  if (startedBefore.length) return startedBefore.at(-1)!.assignee;
  const anyStarted = (plan.trail ?? []).some((step) => step.what === 'started');
  return anyStarted ? undefined : plan.assignee;
}

function resolveTurnModelInTopic(
  topicId: string,
  memberId: string,
  at: number,
  replyId: string | undefined,
  deps: { a2a: A2A; models: Models },
): string | null {
  for (const live of deps.a2a.live(topicId)) {
    if (live.memberId === memberId && live.startedAt <= at) {
      const m = live.model ?? deps.models.turnModel(live.turnId) ?? null;
      if (m) return m;
    }
  }
  const turns = deps.a2a.turns(topicId, { memberId, limit: 200 });
  if (replyId) {
    const byReply = turns.find((t) => t.replyId === replyId);
    if (byReply) return byReply.model ?? deps.models.turnModel(byReply.id) ?? null;
  }
  const spanning = turns.find((t) => t.startedAt <= at && (t.endedAt === null || at <= t.endedAt));
  if (spanning) return spanning.model ?? deps.models.turnModel(spanning.id) ?? null;
  return null;
}

function resolveMessageTurnModel(
  assignmentAddress: string,
  relayerMember: string,
  planHomeTopicId: string | undefined,
  deps: { messages: Messages; a2a: A2A; models: Models },
): string | null {
  const parsed = parseChatAddress(assignmentAddress);
  const msg = parsed.messageId ? deps.messages.get(parsed.messageId) : undefined;
  if (!msg) return null;

  if (msg.turnId) {
    return deps.models.turnModel(msg.turnId) ?? null;
  }

  // Cross-topic handoff carries an incoming reference pointing to the relayer's receipt reply in the source topic.
  const incomingRef = msg.parts.find((p): p is Extract<typeof p, { type: 'reference' }> =>
    p.type === 'reference' && p.dir === 'in');
  if (incomingRef) {
    const refParsed = parseChatAddress(incomingRef.address);
    const refMsg = refParsed.messageId ? deps.messages.get(refParsed.messageId) : undefined;
    if (refMsg?.turnId) {
      const m = deps.models.turnModel(refMsg.turnId);
      if (m) return m;
    }
    const refTopicId = refMsg?.topicId ?? refParsed.topicId;
    if (refTopicId) {
      const m = resolveTurnModelInTopic(refTopicId, relayerMember, msg.createdAt, refMsg?.id, deps);
      if (m) return m;
    }
  }

  const inMsgTopic = resolveTurnModelInTopic(msg.topicId, relayerMember, msg.createdAt, msg.id, deps);
  if (inMsgTopic) return inMsgTopic;

  if (planHomeTopicId && planHomeTopicId !== msg.topicId) {
    const inHomeTopic = resolveTurnModelInTopic(planHomeTopicId, relayerMember, msg.createdAt, undefined, deps);
    if (inHomeTopic) return inHomeTopic;
  }

  return null;
}

function resolveImplementer(
  row: ReviewRecord,
  plan: PlanViewLike | undefined,
  deps: { models: Models; members: Members },
): { actor: ActorInfo; isProxy: boolean } {
  const assignee = assigneeAt(plan, row.at);
  const isProxy = !!assignee && assignee !== row.author;
  if (isProxy) {
    return {
      actor: { member: 'unknown', model: null, client: null },
      isProxy: true,
    };
  }
  return {
    actor: {
      member: row.author,
      model: row.turnId ? (deps.models.turnModel(row.turnId) ?? null) : null,
      client: deps.members.get(row.author)?.adapter ?? null,
    },
    isProxy: false,
  };
}

function resolveRelayer(
  row: ReviewRecord,
  plan: PlanViewLike | undefined,
  deps: { messages: Messages; a2a: A2A; models: Models; members: Members },
): RelayerInfo {
  const startedSteps = (plan?.trail ?? []).filter((step) => step.what === 'started' && step.where && step.at <= row.at);
  const latestStarted = startedSteps.at(-1);
  const assignment = row.source?.assignment ?? latestStarted?.where;
  const sourceMessage = row.source?.message ?? plan?.from?.message;

  if (!assignment || (sourceMessage && assignment.replace(/^#/, '') === sourceMessage.replace(/^#/, ''))) {
    return { member: null, model: null, client: null, label: '无独立转述' };
  }

  const parsed = parseChatAddress(assignment);
  const msg = parsed.messageId ? deps.messages.get(parsed.messageId) : undefined;
  const matchedStep = startedSteps.findLast((step) => step.where?.replace(/^#/, '') === assignment.replace(/^#/, ''))
    ?? latestStarted;

  // When a member took on a plan directly in their own topic (`plan_note(state: 'doing')`), `where` may point
  // to the trigger message sent by someone else rather than an independent handoff message.
  if (matchedStep && matchedStep.by === matchedStep.assignee && msg && msg.from.id !== matchedStep.by) {
    return { member: null, model: null, client: null, label: '无独立转述' };
  }

  const relayerMember = msg?.from.kind === 'member' ? msg.from.id : (matchedStep?.by ?? null);
  if (!relayerMember) {
    return { member: null, model: null, client: null, label: '无独立转述' };
  }

  const relayerModel = resolveMessageTurnModel(assignment, relayerMember, plan?.topicId, deps);
  return {
    member: relayerMember,
    model: relayerModel,
    client: deps.members.get(relayerMember)?.adapter ?? null,
    label: null,
  };
}

function pickFixJudge(
  fixRow: ReviewRecord,
  targetModel: string | null,
  models: Models,
): { member: string; model: string | null } {
  const approvedSigs = fixRow.signatures.filter((sig) => sig.approved);
  if (!approvedSigs.length) {
    return { member: OWNER_ID, model: null };
  }
  const targetFamilies = models.familiesOf(targetModel);
  const resolved = approvedSigs.map((sig) => ({
    member: sig.by,
    model: sig.turnId ? (models.turnModel(sig.turnId) ?? null) : null,
  }));
  if (targetFamilies.length) {
    const cross = resolved.find((item) => {
      const fams = models.familiesOf(item.model);
      return fams.length > 0 && !familiesOverlap(fams, targetFamilies);
    });
    if (cross) return cross;
  }
  return resolved[0]!;
}

function settledTimestamp(row: ReviewRecord): number {
  if (row.decision?.answer?.at) return row.decision.answer.at;
  let latest = row.at;
  for (const sig of row.signatures) {
    if (sig.at > latest) latest = sig.at;
  }
  return latest;
}

export async function extractReviewObservations(ctx: Ctx, since: number): Promise<Observation[]> {
  if (!ctx.runtime.has('review')) return [];
  const review = ctx.get('review');
  const topics = ctx.get('topics');
  const members = ctx.get('members');
  const messages = ctx.get('messages');
  const models = ctx.get('models');
  const a2a = ctx.get('a2a');
  const entry = ctx.get('entry');

  const records = listAllReviews(review);
  if (!records.length) return [];

  const plansById = new Map<string, PlanViewLike>();
  if (ctx.runtime.has('plans')) {
    const allPlans = await entry.invoke('plans.list', { closed: true }) as PlanViewLike[];
    if (Array.isArray(allPlans)) {
      for (const plan of allPlans) plansById.set(plan.id, plan);
    }
  }

  const byCard = new Map<string, ReviewRecord>(records.map((row) => [row.card, row]));
  const deps = { messages, a2a, models, members };
  const out: Observation[] = [];

  const pushIfInWindow = (obs: Observation) => {
    if (obs.at >= since) out.push(obs);
  };

  for (const row of records) {
    // Pending, withdrawn, and expired cards are void / unsettled and ignored completely.
    if (row.status === 'pending' || row.status === 'withdrawn' || row.status === 'expired') continue;

    const workId = rootCardOf(row, byCard);
    const domain = domainOfTopic(topics, row.topicId);
    const cardLink = `#${address.message(row.topicId, row.card)}`;
    const isRevoked = row.status === 'revoked' || !!row.revoked;
    const isApproved = !isRevoked && (row.status === 'approved' || row.status === 'merged');
    const plan = plansById.get(row.plan);
    const { actor: impl, isProxy } = resolveImplementer(row, plan, deps);
    const relayer = resolveRelayer(row, plan, deps);
    const settledAt = settledTimestamp(row);

    // 1. Submission summary fact for `measured.review` (submitted / firstPassApproved / reviewerTestsPassed).
    const firstPassApproved = isApproved && !row.supersedes;
    const reviewerTestsPassed = !isRevoked && row.signatures.some((sig) => sig.values?.tests === 'passed');
    pushIfInWindow({
      id: `review:${row.card}:submission`,
      source: 'review',
      at: settledAt,
      member: impl.member,
      model: impl.model,
      client: impl.client,
      role: '实现',
      kind: isRevoked ? 'revoked' : isApproved ? 'approved' : 'rejected',
      sign: '·',
      domain,
      link: cardLink,
      ...(isProxy ? { note: '代交提交（实现者未知）' } : {}),
      workId,
      meta: {
        submitted: true,
        ...(firstPassApproved ? { firstPassApproved: true } : {}),
        ...(reviewerTestsPassed ? { reviewerTestsPassed: true } : {}),
        ...(relayer.label ? { relayer: relayer.label } : {}),
      },
    });

    // 2. Signatures: positive highlights (only on approved, non-revoked cards with explicit highlight)
    //    and structured rejections attributed to the designated stage.
    for (const sig of row.signatures) {
      const sigModel = sig.turnId ? (models.turnModel(sig.turnId) ?? null) : null;
      const judge = { member: sig.by, model: sigModel };

      if (sig.approved) {
        if (!isApproved) continue;
        const highlight = sig.values?.highlight?.trim();
        if (!highlight) continue;
        pushIfInWindow({
          id: `review:${row.card}:highlight:${sig.by}`,
          source: 'review',
          at: sig.at,
          member: impl.member,
          model: impl.model,
          client: impl.client,
          role: '实现',
          kind: '亮点',
          sign: '+',
          domain,
          link: cardLink,
          note: highlight,
          workId,
          judge,
        });
        continue;
      }

      // Rejected signature: validate stage and required source citation for 转述 / 需求.
      const reason = sig.values?.reason?.trim() || '其他';
      const rawStage = sig.values?.stage?.trim() || '实现';
      const citedSource = sig.values?.source?.trim();
      const validSource = matchesPlanSource(citedSource, row.source, plan?.from);
      const effectiveStage = (rawStage === '转述' || rawStage === '需求') && !validSource ? '实现' : rawStage;
      const note = sig.text.trim() || undefined;

      if (effectiveStage === '实现') {
        pushIfInWindow({
          id: `review:${row.card}:reject:${sig.by}`,
          source: 'review',
          at: sig.at,
          member: impl.member,
          model: impl.model,
          client: impl.client,
          role: '实现',
          kind: reason,
          sign: '-',
          domain,
          link: cardLink,
          ...(note ? { note } : {}),
          workId,
          judge,
        });
      } else if (effectiveStage === '转述') {
        if (relayer.member) {
          pushIfInWindow({
            id: `review:${row.card}:reject:${sig.by}`,
            source: 'review',
            at: sig.at,
            member: relayer.member,
            model: relayer.model,
            client: relayer.client,
            role: '转述',
            kind: reason,
            sign: '-',
            domain,
            link: cardLink,
            ...(note ? { note } : {}),
            workId,
            judge,
          });
        } else {
          pushIfInWindow({
            id: `review:${row.card}:reject:${sig.by}`,
            source: 'review',
            at: sig.at,
            member: '无独立转述',
            model: null,
            client: null,
            role: '转述',
            kind: reason,
            sign: '·',
            domain,
            link: cardLink,
            ...(note ? { note } : {}),
            workId,
            judge,
          });
        }
      } else if (effectiveStage === '需求') {
        const sourceRef = row.source?.message ?? plan?.from?.message;
        const sourceMsgId = parseChatAddress(sourceRef).messageId;
        const sourceMsg = sourceMsgId ? messages.get(sourceMsgId) : undefined;
        const demandMember = sourceMsg?.from.kind === 'member' ? sourceMsg.from.id : OWNER_ID;
        pushIfInWindow({
          id: `review:${row.card}:reject:${sig.by}`,
          source: 'review',
          at: sig.at,
          member: demandMember,
          model: null,
          client: null,
          role: '需求',
          kind: reason,
          sign: '·',
          domain,
          link: sourceRef ? `#${sourceRef.replace(/^#/, '')}` : cardLink,
          ...(note ? { note } : {}),
          workId,
          judge,
        });
      } else {
        // 未知: neutral fact, no blame on any model.
        pushIfInWindow({
          id: `review:${row.card}:reject:${sig.by}`,
          source: 'review',
          at: sig.at,
          member: 'unknown',
          model: null,
          client: null,
          role: '实现',
          kind: '未知',
          sign: '·',
          domain,
          link: cardLink,
          ...(note ? { note } : {}),
          workId,
        });
      }
    }

    // 3. Merge receipts (发起合入): turnId absent -> model is unknown (null).
    for (let i = 0; i < (row.updates?.length ?? 0); i++) {
      const update = row.updates[i]!;
      const mergerMember = update.by ?? 'unknown';
      const mergerModel = update.turnId ? (models.turnModel(update.turnId) ?? null) : null;
      const mergerClient = update.by ? (members.get(update.by)?.adapter ?? null) : null;
      pushIfInWindow({
        id: `review:${row.card}:merged:${update.new}:${i}`,
        source: 'review',
        at: update.at,
        member: mergerMember,
        model: mergerModel,
        client: mergerClient,
        role: '发起合入',
        kind: 'merged',
        sign: '·',
        domain,
        link: cardLink,
        note: update.by ? `合入提交 ${update.new.slice(0, 8)}` : `手工合入提交 ${update.new.slice(0, 8)}（合入人未知）`,
        workId,
      });
    }

    // 4. Post-merge fixes (`row.fixes`): only processed when the fix review card is approved and not revoked.
    if (row.fixes && isApproved) {
      const fixes = row.fixes;
      const orig = records.findLast((candidate) =>
        candidate.repo === row.repo
        && candidate.commit === fixes.commit
        && (candidate.status === 'merged' || candidate.status === 'approved')
        && !candidate.revoked,
      );
      const origPlan = orig ? plansById.get(orig.plan) : undefined;
      const origDomain = orig ? domainOfTopic(topics, orig.topicId) : domain;
      const validFixSource = matchesPlanSource(fixes.source, orig?.source, origPlan?.from)
        || matchesPlanSource(fixes.source, row.source, plan?.from);
      const effectiveFixStage = (fixes.stage === '转述' || fixes.stage === '需求') && !validFixSource
        ? '实现'
        : fixes.stage;

      if (effectiveFixStage === '未知') {
        pushIfInWindow({
          id: `review:${row.card}:fix:unknown`,
          source: 'review',
          at: settledAt,
          member: 'unknown',
          model: null,
          client: null,
          role: '实现',
          kind: '事后修复',
          sign: '·',
          domain: origDomain,
          link: cardLink,
          note: `事后修复提交 ${fixes.commit.slice(0, 8)}（根因未知）`,
          workId,
        });
      } else if (effectiveFixStage === '需求') {
        // Demand change: no blame attributed to any model or reviewer.
      } else if (orig) {
        if (effectiveFixStage === '实现') {
          const { actor: origImpl } = resolveImplementer(orig, origPlan, deps);
          const implJudge = pickFixJudge(row, origImpl.model, models);
          pushIfInWindow({
            id: `review:${row.card}:fix:impl`,
            source: 'review',
            at: settledAt,
            member: origImpl.member,
            model: origImpl.model,
            client: origImpl.client,
            role: '实现',
            kind: '事后',
            sign: '-',
            domain: origDomain,
            link: cardLink,
            note: `事后修复提交 ${orig.commit.slice(0, 8)}`,
            workId,
            judge: implJudge,
          });

          if (fixes.missed === true) {
            const origApprovedSigs = orig.signatures.filter((s: Signature) => s.approved);
            for (const origSig of origApprovedSigs) {
              const origRevModel = origSig.turnId ? (models.turnModel(origSig.turnId) ?? null) : null;
              const origRevClient = members.get(origSig.by)?.adapter ?? null;
              const revJudge = pickFixJudge(row, origRevModel, models);
              pushIfInWindow({
                id: `review:${row.card}:fix:missed:${origSig.by}`,
                source: 'review',
                at: settledAt,
                member: origSig.by,
                model: origRevModel,
                client: origRevClient,
                role: '复核',
                kind: '漏检',
                sign: '-',
                domain: origDomain,
                link: cardLink,
                note: `原复核应当发现的问题，事后修复提交 ${orig.commit.slice(0, 8)}`,
                workId,
                judge: revJudge,
              });
            }
          }
        } else if (effectiveFixStage === '转述') {
          const origRelayer = resolveRelayer(orig, origPlan, deps);
          if (origRelayer.member) {
            const relayJudge = pickFixJudge(row, origRelayer.model, models);
            pushIfInWindow({
              id: `review:${row.card}:fix:relay`,
              source: 'review',
              at: settledAt,
              member: origRelayer.member,
              model: origRelayer.model,
              client: origRelayer.client,
              role: '转述',
              kind: '事后',
              sign: '-',
              domain: origDomain,
              link: cardLink,
              note: `转述偏差导致事后修复提交 ${orig.commit.slice(0, 8)}`,
              workId,
              judge: relayJudge,
            });
          } else {
            pushIfInWindow({
              id: `review:${row.card}:fix:relay`,
              source: 'review',
              at: settledAt,
              member: '无独立转述',
              model: null,
              client: null,
              role: '转述',
              kind: '事后',
              sign: '·',
              domain: origDomain,
              link: cardLink,
              note: `事后修复提交 ${orig.commit.slice(0, 8)}（无独立转述）`,
              workId,
            });
          }
        }
      }
    }
  }

  return out;
}

export function createReviewSource(opts: { checkOnly?: boolean } = {}): SourceModule {
  return {
    id: 'review',
    kind: 'judgment',
    available: (ctx) => ctx.runtime.has('review'),
    start(ctx, _record, replace) {
      let active = true;
      let queued = false;
      let running = false;
      let rerun = false;

      const sync = async () => {
        if (!active || !ctx.runtime.has('review')) return;
        if (running) {
          rerun = true;
          return;
        }
        running = true;
        try {
          do {
            rerun = false;
            if (!active || !ctx.runtime.has('review')) break;
            const list = await extractReviewObservations(ctx, 0);
            if (!active) break;
            replace('review', list);
          } while (rerun && active);
        } catch (error) {
          if (active) ctx.runtime.onError('model-profiles review sync', error);
        } finally {
          running = false;
        }
      };

      const scheduleSync = () => {
        if (!active || !ctx.runtime.has('review') || queued) return;
        queued = true;
        queueMicrotask(() => {
          queued = false;
          void sync();
        });
      };

      ctx.on('host.stopping', () => { active = false; });
      ctx.on('approval.settled', (event) => {
        if (event.op === 'review.request') scheduleSync();
      });
      ctx.on('review.merged', () => scheduleSync());
      ctx.on('review.revoked', () => scheduleSync());
      // Follow the review service rather than a plugin name: resync when it appears or its provider restarts.
      let provider = ctx.runtime.has('review') ? ctx.get('review') : undefined;
      ctx.on('plugin.changed', () => {
        const next = ctx.runtime.has('review') ? ctx.get('review') : undefined;
        if (next && next !== provider) scheduleSync();
        provider = next;
      });

      // Sync once on startup/reload so reviews settled while disabled or reloading are picked up without manual rebuild.
      if (!opts.checkOnly) {
        if (ctx.runtime.ready) scheduleSync();
        else ctx.hook('host.ready', () => { scheduleSync(); });
      }

      return () => { active = false; };
    },
    rebuild: (ctx, since) => extractReviewObservations(ctx, since),
  };
}
