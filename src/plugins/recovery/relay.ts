import { createHash, randomBytes } from 'node:crypto';
import { join } from 'node:path';
import {
  ArgsError, describeCondition, evaluateCondition, HttpError, object, OWNER_ID, readJson, writeJson,
} from 'hostlet/sdk';
import type { Caller, Ctx, ExternalPluginContext, Home, Member, Message, QuotaWindow, TurnRecord } from 'hostlet/sdk';
import { candidates, quotaFull } from './candidates.ts';
import type { CandidateDeps } from './candidates.ts';
import type { FailuresController } from './failures.ts';
import type { FailureClaims } from './index.ts';
import type { OutageController } from './outage.ts';
import { bundleDigest, readBundle } from './policy.ts';
import type { Action, Bundle, Filter, Policy, Work } from './policy.ts';

const api = '/api/recovery';
const text = { type: 'string' } as const;
const workFields = {
  memberId: { ...text, member: true }, topicId: text, replyId: text, turnId: text, planId: text,
  review: { type: 'boolean' }, authorId: text,
} as const;
const filterFields = {
  sameAdapter: { type: 'boolean' },
  preferMemberIds: { type: 'array', items: text },
  excludeFamilies: { type: 'array', items: text },
} as const;

interface Stored { bundle: Bundle; approved?: { by: string; at: number; digest: string } }
export type Run = {
  id: string;
  at: number;
  kind: string;
  memberId: string;
  topicId?: string;
  replyId?: string;
  policyId?: string;
  action?: string;
  target?: string;
  candidates?: string[];
  dryRun?: boolean;
  outcome: string;
};

const MAX_RUNS_STORED = 200;
const DEFAULT_RUN_KEEP_DAYS = 30;
const DAY_MS = 86_400_000;
const PURGE_INTERVAL_MS = 6 * 3_600_000;
const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');
const runId = () => `run_${Date.now().toString(36)}_${randomBytes(4).toString('hex')}`;

export interface RelayController {
  schedule(memberId: string): void;
  /** Whether an approved live policy may handle this failure via a short-bounded automatic recovery action. */
  canClaimShortRecovery(turn: TurnRecord, message: Message): boolean;
}

export function startRelay(
  home: Home,
  plugin: ExternalPluginContext,
  ctx: Ctx,
  failures: FailuresController,
  outage: OutageController,
  claims: FailureClaims,
): RelayController {
  const entry = ctx.get('entry');
  const members = ctx.get('members');
  const topics = ctx.get('topics');
  const instances = ctx.get('instances');
  const messages = ctx.get('messages');
  const a2a = ctx.get('a2a');
  const notices = ctx.get('notices');
  const push = ctx.get('push');
  const models = () => ctx.when('models');

  const dir = home.path('data', 'recovery');
  const storedFile = join(dir, 'policies.json');
  const attemptsFile = join(dir, 'attempts.json');
  const switchesFile = join(dir, 'switches.json');
  const runsFile = join(dir, 'runs.json');

  let stopped = false;
  ctx.effect(() => { stopped = true; });

  let stored = home.checkOnly ? undefined : readJson<Stored | undefined>(storedFile, undefined);
  const attempts = home.checkOnly
    ? new Map<string, { turnId: string; count: number; limit?: string }>()
    : new Map(Object.entries(readJson<Record<string, { turnId: string; count: number; limit?: string }>>(attemptsFile, {})));
  const switches = home.checkOnly
    ? new Map<string, number>()
    : new Map(Object.entries(readJson<Record<string, number>>(switchesFile, {})));
  const saveAttempts = () => { if (!home.checkOnly) writeJson(attemptsFile, Object.fromEntries(attempts)); };
  const saveSwitches = () => { if (!home.checkOnly) writeJson(switchesFile, Object.fromEntries(switches)); };
  const runs: Run[] = home.checkOnly ? [] : readJson<Run[]>(runsFile, []);

  // The approved bundle is authoritative only while its digest still matches: any edit fails closed.
  const active = (): (Stored & { approved: { by: string; at: number; digest: string } }) | undefined =>
    stored && stored.approved && stored.approved.by === OWNER_ID && stored.approved.digest === bundleDigest(stored.bundle)
      ? stored as Stored & { approved: { by: string; at: number; digest: string } }
      : undefined;

  const ownerPolicies = () => {
    const current = active();
    if (current) return { policies: current.bundle.policies, approved: true, digest: current.approved.digest };
    // Preserve an unapproved bundle (e.g. stripped during migration from disabled member-relay) for owner inspection;
    // runtime execution still fails closed until the owner explicitly saves again.
    return {
      policies: stored?.bundle?.policies ?? [],
      approved: false,
      digest: '-',
    };
  };

  const keepDays = () => {
    const raw = plugin?.config.get('runKeepDays');
    const parsed = typeof raw === 'number' ? raw : Number(raw);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_RUN_KEEP_DAYS;
  };

  const visibleRuns = (now = Date.now()): Run[] => {
    const days = keepDays();
    const cutoff = days > 0 ? now - days * DAY_MS : -Infinity;
    const list = days > 0 ? runs.filter((run) => run.at >= cutoff) : runs;
    return [...list].reverse();
  };

  const policiesPush = push.collection('recovery.policies', { list: () => [ownerPolicies()] });
  const runsPush = push.collection('recovery.runs', {
    list: () => visibleRuns(),
    key: (row) => row.id,
  });

  ctx.effect(plugin.config.declare([
    {
      key: 'runKeepDays', kind: 'number', section: 'runs',
      label: { default: '执行记录保留天数', translations: { en: 'Run history retention' } },
      description: {
        default: '续借与演练执行记录保留天数。超期记录会自动清理，0 表示不按天清理（仍保留最近 200 条上限）。',
        translations: { en: 'Days to keep relay and dry-run records. Older records are cleaned automatically; 0 disables age pruning (200-record cap still applies).' },
      },
      default: DEFAULT_RUN_KEEP_DAYS, minimum: 0, unit: 'days', integer: true, presets: [0, 7, 14, 30, 60, 90],
    },
  ]));

  const purgeExpiredRuns = (now = Date.now()): string[] => {
    const days = keepDays();
    if (!(days > 0) || runs.length === 0) return [];
    const cutoff = now - days * DAY_MS;
    const removed: string[] = [];
    for (let i = runs.length - 1; i >= 0; i--) {
      if (runs[i]!.at < cutoff) {
        removed.push(runs[i]!.id);
        runs.splice(i, 1);
      }
    }
    if (removed.length > 0) {
      if (!home.checkOnly) writeJson(runsFile, runs);
      if (!stopped && !home.checkOnly) runsPush.remove(removed);
    }
    return removed;
  };

  if (!home.checkOnly) {
    purgeExpiredRuns();
    ctx.on('config.changed', ({ scope, key }) => {
      if (scope === 'plugin:recovery' && (!key || key === 'runKeepDays')) purgeExpiredRuns();
    });
    const purgeTimer = setInterval(() => { if (!stopped) purgeExpiredRuns(); }, PURGE_INTERVAL_MS);
    purgeTimer.unref?.();
    ctx.effect(() => clearInterval(purgeTimer));
  }

  const record = (input: Omit<Run, 'id'>) => {
    const run: Run = { id: runId(), ...input };
    const evicted: string[] = purgeExpiredRuns(run.at);
    runs.push(run);
    while (runs.length > MAX_RUNS_STORED) {
      const oldest = runs.shift();
      if (oldest) evicted.push(oldest.id);
    }
    if (!home.checkOnly) writeJson(runsFile, runs);
    if (!stopped && !home.checkOnly) {
      if (evicted.length > 0) runsPush.remove(evicted);
      runsPush.upsert([run]);
    }
  };

  const deps = (): CandidateDeps => ({
    entry, members, instances, a2a, messages, memberHealth: { status: failures.status }, models: models(),
  });

  const liveTopic = (topicId: string) => {
    const found = topics.get(topicId);
    if (!found || found.deletedAt !== null) throw new HttpError(404, '找不到这个主题');
    if (found.archivedAt !== null) throw new HttpError(409, '主题已归档');
    return found;
  };
  const readWork = (raw: Record<string, unknown>): Work => ({
    memberId: raw.memberId as string,
    ...(raw.topicId ? { topicId: raw.topicId as string } : {}),
    ...(raw.replyId ? { replyId: raw.replyId as string } : {}),
    ...(raw.turnId ? { turnId: raw.turnId as string } : {}),
    ...(raw.planId ? { planId: raw.planId as string } : {}),
    ...(raw.review === true ? { review: true } : {}),
    ...(raw.authorId ? { authorId: raw.authorId as string } : {}),
  });
  const readFilter = (raw: Record<string, unknown>): Filter => ({
    ...(raw.sameAdapter === true ? { sameAdapter: true } : {}),
    ...(Array.isArray(raw.preferMemberIds) ? { preferMemberIds: raw.preferMemberIds as string[] } : {}),
    ...(Array.isArray(raw.excludeFamilies) ? { excludeFamilies: raw.excludeFamilies as string[] } : {}),
  });

  const previews = new Map<string, { at: number; credentials: { keyId: string }[]; members: { memberId: string }[] }>();
  const previewKey = (caller: Caller, work: Work, filter: Filter) =>
    (caller.member?.id ?? OWNER_ID) + '|' + JSON.stringify(work) + '|' + JSON.stringify(filter);
  const pin = (caller: Caller, work: Work, filter: Filter) => {
    const found = previews.get(previewKey(caller, work, filter));
    return found && Date.now() - found.at < 5 * 60_000 ? found : undefined;
  };
  const pinPreview = (caller: Caller, work: Work, filter: Filter, found: { credentials: { keyId: string }[]; members: { memberId: string }[] }) => {
    if (!caller.member) return;
    if (previews.size >= 100) {
      const oldest = [...previews.entries()].sort((a, b) => a[1].at - b[1].at)[0];
      if (oldest) previews.delete(oldest[0]);
    }
    previews.set(previewKey(caller, work, filter), { at: Date.now(), ...found });
  };
  ctx.effect(() => previews.clear());

  const busy = (memberId: string) =>
    topics.list().some((one) => one.deletedAt === null && a2a.live(one.id).some((turn) => turn.memberId === memberId));

  type Resolved = {
    work: Work;
    failure?: { replyId: string; turnId: string };
    plan?: { id: string };
    sourceIds: string[];
    bound?: boolean;
  };

  async function resolveWork(work: Work, viewerId: string, opts: { allowBare?: boolean; allowNoTopic?: boolean; caller?: Caller } = {}): Promise<Resolved> {
    if (work.replyId && work.planId) throw new ArgsError('失败与规划二选一，不能混用');
    if ((work.replyId ? 1 : 0) !== (work.turnId ? 1 : 0)) throw new ArgsError('replyId 与 turnId 要一起给出');
    if (opts.caller?.member && !work.topicId) throw new ArgsError('成员调用必须指定 topicId');
    if ((work.replyId || work.planId) && !work.topicId) throw new ArgsError('指定失败或规划时必须同时给出 topicId');
    if (!work.topicId && !opts.allowNoTopic) throw new ArgsError('缺少 topicId');

    const member = members.get(work.memberId);
    if (!member?.adapter) throw new HttpError(404, '成员不存在');

    if (!work.topicId) {
      return { work: { memberId: work.memberId }, sourceIds: [] };
    }

    liveTopic(work.topicId);
    if (opts.caller?.member && opts.caller.topicId && opts.caller.topicId !== work.topicId)
      throw new ArgsError('成员只能处理自己所在主题的工作');
    if (!a2a.worksIn(work.topicId, work.memberId)) throw new HttpError(409, '这个成员不在该主题工作');
    if (viewerId !== OWNER_ID && !a2a.worksIn(work.topicId, viewerId)) throw new HttpError(404, '找不到这个主题');

    const sourceIds = new Set<string>();
    const trusted: Work = {
      memberId: work.memberId, topicId: work.topicId,
      ...(work.replyId ? { replyId: work.replyId } : {}),
      ...(work.turnId ? { turnId: work.turnId } : {}),
      ...(work.planId ? { planId: work.planId } : {}),
    };
    const resolved: Resolved = { work: trusted, sourceIds: [] };
    if (work.replyId && work.turnId) {
      const visible = failures.status(work.memberId, viewerId).failures
        .some((one) => one.topicId === work.topicId && one.replyId === work.replyId && one.turnId === work.turnId);
      if (!visible) throw new HttpError(409, '这条失败不存在或已处理');
      const reply = messages.forMember(viewerId).get(work.replyId);
      if (!reply) throw new HttpError(404, '看不到这条失败消息');
      const turn = a2a.turns(work.topicId, { turnId: work.turnId })[0];
      if (!turn) throw new HttpError(404, '找不到这次尝试');
      sourceIds.add(work.replyId);
      const replyShape = reply as { thread?: string; replyTo?: string; read?: string[] };
      if (replyShape.thread) sourceIds.add(replyShape.thread);
      if (replyShape.replyTo) sourceIds.add(replyShape.replyTo);
      const trace = (turn as { trace?: { delivered?: string[]; read?: string[] } }).trace;
      for (const id of trace?.delivered ?? trace?.read ?? replyShape.read ?? []) sourceIds.add(id);
      resolved.failure = { replyId: work.replyId, turnId: work.turnId };
    } else if (work.planId) {
      const plan = await entry.invoke('plans.get', { id: work.planId }, {}) as {
        state: string; assignee?: string; at?: string; topicId: string; suspended?: boolean; from?: { message?: string };
      };
      if (plan.state !== 'doing' || plan.suspended) throw new HttpError(409, '规划不在在做状态');
      if ((plan.at ?? plan.topicId) !== work.topicId) throw new HttpError(409, '规划不属于这个主题');
      if (plan.assignee !== work.memberId) throw new HttpError(409, '规划不在该成员手上');
      const source = plan.from?.message?.split('/')[1];
      if (source) sourceIds.add(source);
      resolved.plan = { id: work.planId };
    } else if (!opts.allowBare) throw new ArgsError('指定 replyId+turnId（失败）或 planId（在做规划）');

    for (const id of sourceIds) if (!messages.forMember(viewerId).get(id)) throw new HttpError(404, '工作的出处对查看者不可见');
    resolved.sourceIds = [...sourceIds];

    for (const id of resolved.sourceIds) {
      const message = messages.forMember(OWNER_ID).get(id);
      if (message?.parts.some((part) => part.type === 'card' && part.state === 'pending' && part.quorum?.who.includes(work.memberId))) {
        resolved.bound = true;
        break;
      }
    }

    const review = ctx.when('review');
    if (review) {
      let after: string | undefined;
      for (;;) {
        const page = review.list({ ...(after ? { after } : {}), limit: 100 });
        const row = page.items.find((one) => one.reviewer === work.memberId && one.topicId === work.topicId && one.status === 'pending'
          && (resolved.sourceIds.includes(one.card) || (one.plan !== undefined && one.plan === resolved.plan?.id)
            || (one.source?.message && resolved.sourceIds.includes(one.source.message.split('/')[1] ?? ''))));
        if (row) {
          resolved.work = {
            ...trusted, review: true, authorId: row.author,
            ...(row.turnId ? { authorTurnId: row.turnId } : {}),
          };
          if (resolved.sourceIds.includes(row.card)) resolved.bound = true;
          break;
        }
        if (!page.next) break;
        after = page.next;
      }
    }
    if (!resolved.work.review && work.review) resolved.work = { ...resolved.work, review: true, ...(work.authorId ? { authorId: work.authorId } : {}) };
    return resolved;
  }

  const claimActive = (work: Work) => !work.replyId || !work.turnId || claims.isActive(work.replyId, work.turnId);

  function prepare(resolved: Resolved, needFailure: boolean, requireActiveClaim = false) {
    const approved = active();
    const before = JSON.stringify(members.get(resolved.work.memberId));
    const check = () => {
      if (stopped || approved !== active() || before !== JSON.stringify(members.get(resolved.work.memberId)))
        throw new HttpError(409, '状态已变化，请重新批准');
      if (requireActiveClaim && !claimActive(resolved.work))
        throw new HttpError(409, '认领已失效，停止执行');
      if (needFailure && resolved.failure) {
        const still = failures.status(resolved.work.memberId, OWNER_ID).failures
          .some((one) => one.topicId === resolved.work.topicId && one.replyId === resolved.failure!.replyId && one.turnId === resolved.failure!.turnId);
        if (!still) throw new HttpError(409, '这条失败已被处理');
      }
    };
    return check;
  }

  async function pickCredential(resolved: Resolved, explicitKeyId: string | undefined, allowedKeyIds?: readonly string[]) {
    const found = await candidates(deps(), resolved.work, {}, resolved.sourceIds, allowedKeyIds);
    const keyId = explicitKeyId ?? found.credentials[0]?.keyId;
    if (!keyId) throw new ArgsError('没有可换的兼容凭证；只能转交或通知');
    if (!found.credentials.some((one) => one.keyId === keyId)) throw new ArgsError('这把凭证不在当前可用的候选里');
    return { keyId, listed: found.credentials.map((one) => one.keyId) };
  }
  async function pickMember(resolved: Resolved, filter: Filter, explicitTo: string | undefined) {
    const found = await candidates(deps(), resolved.work, filter, resolved.sourceIds);
    const to = explicitTo ?? found.members[0]?.memberId;
    if (!to) throw new ArgsError('没有可接手且看得到出处的健康成员');
    if (!found.members.some((one) => one.memberId === to)) throw new ArgsError('这个成员不在当前可接手的候选里');
    return { to, listed: found.members.map((one) => one.memberId) };
  }

  async function switchCredential(
    resolved: Resolved,
    input: {
      keyId?: string; keyIds?: readonly string[]; model?: string; retry?: boolean;
      requireActiveClaim?: boolean; automatic?: boolean; topicAllowed?: (topicId: string) => boolean;
    },
  ) {
    const work = resolved.work;
    if (resolved.bound) throw new HttpError(409, '不可替换已绑定的会签成员');
    const check = prepare(resolved, !!resolved.failure, input.requireActiveClaim === true);
    const member = members.get(work.memberId);
    if (!member?.adapter || !member.enabled) throw new HttpError(409, '成员不存在或已停用');
    const { keyId, listed } = await pickCredential(resolved, input.keyId, input.keyIds);
    let model: string | null | undefined = input.model || undefined;
    if (!model) {
      const current = typeof member.options?.model === 'string' ? member.options.model : undefined;
      if (current) {
        let known = false;
        try {
          const fields = await entry.invoke('members.adapter_options', { name: member.adapter, key: keyId }) as { key: string; options?: { value: string }[]; suggestions?: { value: string }[] }[];
          const field = fields.find((one) => one.key === 'model');
          known = !!field && [...field.options ?? [], ...field.suggestions ?? []].some((one) => one.value === current);
        } catch { known = false; }
        if (!known) model = null;
      }
    }
    check();
    const stillEligible = (await candidates(deps(), resolved.work, {}, resolved.sourceIds)).credentials.some((one) => one.keyId === keyId);
    if (!stillEligible) throw new HttpError(409, '候选已变化，请重新挑选');
    if (busy(member.id)) throw new HttpError(409, '这个成员正在工作，换凭证会打断它');
    check();
    // Skip any pending reply owned by outage recovery; during automatic policy switches only include
    // other failures that still hold an active short claim within this policy's topic scope (never
    // piggybacking unclaimed or already-ended attempts whose caller already received failure).
    const includeOther = (one: { topicId: string; replyId: string; turnId: string }) =>
      !outage.owns(one.replyId)
      && (!input.automatic || (claims.isActive(one.replyId, one.turnId) && (!input.topicAllowed || input.topicAllowed(one.topicId))));
    const before = failures.activeFailures(member.id, OWNER_ID)
      .filter(includeOther)
      .map(({ topicId, replyId, turnId }) => ({ topicId, replyId, turnId }));
    await entry.invoke('members.save', { id: member.id, key: keyId, ...(model !== undefined ? { options: { model } } : {}) }, {});
    switches.set(member.id, Date.now());
    saveSwitches();
    let outcome = '已换凭证';
    if (input.retry && resolved.failure) {
      if (input.requireActiveClaim && !claimActive(work)) {
        return { switched: member.id, keyId, candidates: listed, outcome: '已换凭证，但认领已超时未重试' };
      }
      const own = resolved.failure.replyId;
      // Re-check every pre-switch failure right before member_health.retry: an older attempt may have
      // timed out / released or been claimed by outage while members.save was awaiting.
      const othersBefore = before
        .filter((one) => one.replyId !== own && includeOther(one))
        .map(({ replyId, turnId }) => ({ replyId, turnId }));
      const attemptsList = [resolved.failure, ...othersBefore];
      try {
        const retried = await entry.invoke('member_health.retry', { memberId: member.id, attempts: attemptsList }, {}) as
          { started: string[]; queued: string[]; skipped: { replyId: string; reason: string }[] };
        outcome = retried.started.includes(own) ? '已换凭证并重试' : retried.queued.includes(own) ? '已换凭证，重试排队' : '已换凭证，但重试未生效';
        const others = [...retried.started, ...retried.queued].filter((id) => id !== own).length;
        if (others) outcome += `，另重试 ${others} 条之前的失败`;
      } catch {
        outcome = '已换凭证，但重试出错';
      }
    }
    return { switched: member.id, keyId, candidates: listed, outcome };
  }

  async function handoff(
    resolved: Resolved,
    filter: Filter,
    explicitTo: string | undefined,
    opts: { requireActiveClaim?: boolean; beforeCommit?: () => void } = {},
  ) {
    const work = resolved.work;
    if (resolved.bound) throw new HttpError(409, '不可替换已绑定的会签成员');
    const check = prepare(resolved, !!resolved.failure, opts.requireActiveClaim === true);
    const member = members.get(work.memberId);
    if (!member?.adapter) throw new HttpError(404, '成员不存在');
    const { to, listed } = await pickMember(resolved, filter, explicitTo);
    check();
    if (resolved.failure) {
      // Release any short failure claim BEFORE member_health.handoff settles the failed input, so default failure
      // back-delivery reaches the original caller with intact owed inputs (v3 spec: auto handoff never suppresses it).
      opts.beforeCommit?.();
      const result = await entry.invoke('member_health.handoff', {
        memberId: member.id, to, pause: false, attempts: [{ replyId: resolved.failure.replyId, turnId: resolved.failure.turnId }],
      }, {}) as { handed: string[]; skipped: { replyId: string; reason: string }[] };
      if (!result.handed.includes(resolved.failure.replyId)) throw new HttpError(409, '转交未生效');
      return { handed: result.handed, to, candidates: listed, outcome: '已转交' };
    }
    if (resolved.plan) {
      const plan = await entry.invoke('plans.get', { id: resolved.plan.id }, {}) as { state: string; assignee?: string; at?: string; topicId: string; suspended?: boolean };
      check();
      if (plan.state !== 'doing' || plan.suspended || plan.assignee !== member.id || (plan.at ?? plan.topicId) !== work.topicId)
        throw new HttpError(409, '规划状态已变化');
      await entry.invoke('plans.set', { id: resolved.plan.id, member: to }, {});
      return { handed: [resolved.plan.id], to, candidates: listed, outcome: '已转派规划' };
    }
    throw new ArgsError('指定 replyId+turnId（失败转交）或 planId（在做规划转派）');
  }

  const canonicalMemberRef = (ref: unknown) => {
    if (typeof ref !== 'string' || !ref.trim()) return ref;
    return members.get(ref)?.id ?? members.resolve(ref)?.id ?? ref;
  };
  const normalizePolicyInput = <T extends { policies: Record<string, unknown>[] }>(raw: T): T => {
    const normList = (arr: unknown) => Array.isArray(arr) ? arr.map(canonicalMemberRef) : arr;
    const policies = raw.policies.map((p) => {
      if (!p || typeof p !== 'object' || Array.isArray(p)) return p;
      const guard = p.guard && typeof p.guard === 'object' && !Array.isArray(p.guard)
        ? { ...(p.guard as Record<string, unknown>), ...('memberIds' in (p.guard as Record<string, unknown>) ? { memberIds: normList((p.guard as Record<string, unknown>).memberIds) } : {}) }
        : p.guard;
      const actions = Array.isArray(p.actions) ? p.actions.map((act) => {
        if (!act || typeof act !== 'object' || Array.isArray(act)) return act;
        const a = act as Record<string, unknown>;
        return 'preferMemberIds' in a ? { ...a, preferMemberIds: normList(a.preferMemberIds) } : a;
      }) : p.actions;
      return { ...p, guard, actions };
    });
    return { ...raw, policies };
  };

  // ---- read-only operations ----
  ctx.effect(entry.op({
    name: 'recovery.candidates', about: '只读：现算一件工作可换的兼容凭证与可接手的成员及排序理由。',
    input: object({ ...workFields, ...filterFields }, ['memberId']),
    http: ['POST', `${api}/candidates`], agent: true,
    async run(raw, caller) {
      const work = readWork(raw);
      const filter = readFilter(raw);
      const viewerId = caller.member?.id ?? OWNER_ID;
      const resolved = await resolveWork(work, viewerId, { allowBare: true, allowNoTopic: !caller.member, caller });
      if (resolved.bound) return { credentials: [], members: [] };
      const found = await candidates(deps(), resolved.work, filter, resolved.sourceIds);
      pinPreview(caller, work, filter, found);
      return found;
    },
  }));

  ctx.effect(entry.op({
    name: 'recovery.policies', about: '只读：查看自动续借策略摘要。',
    http: ['GET', `${api}/policies`], agent: true,
    run(_args: unknown, caller: Caller) {
      if (!caller.member) return ownerPolicies();
      const current = active();
      if (!current) return { policies: [], approved: false };
      return {
        approved: true,
        policies: current.bundle.policies.map((policy) => ({
          id: policy.id, ...(policy.name ? { name: policy.name } : {}), enabled: policy.enabled, dryRun: policy.dryRun,
          actions: policy.actions.map((one) => one.kind),
        })),
      };
    },
  }));

  ctx.effect(entry.op({
    name: 'recovery.runs', about: '只读：查看最近的续借执行与演练记录（最新在前，按保留天数过滤，成员视角脱敏）。',
    http: ['GET', `${api}/runs`], agent: true,
    run(_args: unknown, caller: Caller) {
      const all = visibleRuns();
      if (!caller.member) return { runs: all };
      return {
        runs: all
          .filter((run) => run.topicId && run.topicId === caller.topicId && (!run.replyId || messages.forMember(caller.member!.id).get(run.replyId)))
          .map(({ id, at, kind, memberId, action, outcome }) => ({ id, at, kind, memberId, action, outcome })),
      };
    },
  }));

  ctx.effect(entry.op({
    name: 'recovery.run_remove', about: '删除一条异常恢复执行与演练记录。',
    input: object({ id: text }, ['id']),
    http: ['DELETE', `${api}/runs/:id`], agent: 'approve',
    validate({ id }) {
      if (!runs.some((run) => run.id === id)) throw new HttpError(404, '找不到这条执行记录');
    },
    bind({ id }) {
      const found = runs.find((run) => run.id === id);
      return found ? `recovery_run_remove:${id}:${found.at}:${found.kind}` : undefined;
    },
    approval({ id }) {
      const found = runs.find((run) => run.id === id);
      return {
        title: '删除异常恢复执行记录',
        target: found ? `${found.policyId ?? found.kind}（${id}）` : id,
      };
    },
    run({ id }) {
      const idx = runs.findIndex((run) => run.id === id);
      if (idx < 0) throw new HttpError(404, '找不到这条执行记录');
      runs.splice(idx, 1);
      if (!home.checkOnly) writeJson(runsFile, runs);
      if (!stopped && !home.checkOnly) runsPush.remove([id]);
      return { removed: id };
    },
    text: () => '已删除。',
  }));

  ctx.effect(entry.op({
    name: 'recovery.runs_clear', about: '清空全部异常恢复执行与演练记录。',
    input: object({}),
    http: ['DELETE', `${api}/runs`], agent: 'approve',
    approval() {
      return {
        title: '清空异常恢复执行记录',
        target: `${runs.length} 条记录`,
      };
    },
    run() {
      const cleared = runs.length;
      if (cleared > 0) {
        runs.length = 0;
        if (!home.checkOnly) writeJson(runsFile, runs);
        if (!stopped && !home.checkOnly) runsPush.replace();
      }
      return { cleared };
    },
    text: ({ cleared }) => `已清空 ${cleared} 条记录。`,
  }));

  // ---- mutations, owner-approved ----
  const approvedAsOwner = { agent: 'approve' as const, loosen: 'owner' as const };

  ctx.effect(entry.op({
    name: 'recovery.policy_save', about: '整组替换自动续借策略。任何修改（含启用、关闭演练）都要机主重新批准。',
    input: object({
      policies: { type: 'array', items: { type: 'object', additionalProperties: true } },
      base: text,
    }, ['policies']),
    http: ['POST', `${api}/policies`], ...approvedAsOwner,
    normalize(raw) {
      return normalizePolicyInput(raw);
    },
    validate(raw) {
      readBundle({ policies: raw.policies });
    },
    bind(raw) {
      return sha256((active()?.approved.digest ?? '-') + '|' + bundleDigest(readBundle({ policies: raw.policies })));
    },
    approval(raw) {
      const bundle = readBundle({ policies: raw.policies });
      const guardText = (policy: Policy) => [
        policy.guard.memberIds ? '成员 ' + policy.guard.memberIds.join('、') : '',
        policy.guard.adapters ? '客户端 ' + policy.guard.adapters.join('、') : '',
        policy.guard.topicIds ? '主题 ' + policy.guard.topicIds.join('、') : '',
        `每条失败最多 ${policy.guard.maxAttemptsPerReply} 次`, `冷却 ${policy.guard.cooldownSeconds} 秒`,
      ].filter(Boolean).join('，');
      const actionText = (act: Action) => {
        if (act.kind === 'switch_credential') {
          const scope = act.keyIds?.length ? `指定凭证 ${act.keyIds.join('、')}` : '全部兼容凭证（含以后新增的兼容凭证）';
          return `${act.retry ? '换凭证并重试' : '换凭证'}[${scope}]`;
        }
        return JSON.stringify(act);
      };
      return {
        title: '批准异常恢复策略',
        target: bundle.policies.map((policy) => `${policy.name ?? policy.id}${policy.enabled ? '' : '（停用）'}${policy.dryRun ? '（演练）' : ''}`).join('、') || '（空策略组）',
        impact: bundle.policies.map((policy) =>
          `${policy.name ?? policy.id}：当 ${describeCondition(policy.when)} → ${policy.actions.map(actionText).join('，不行就 ')}（${guardText(policy)}）`,
        ).join('\n'),
        risk: '批准后插件以机主身份自动执行重试、转交和全局更换成员凭证；未限定凭证时换凭证策略默认覆盖该客户端全部兼容且已登录的凭证（含以后新增的兼容凭证），不逐项检查服务商条款或账号隔离；旧账号会话结束，不会自动切回。',
      };
    },
    run(raw) {
      const currentBase = active()?.approved.digest ?? '-';
      if (raw.base !== undefined && raw.base !== currentBase) {
        throw new HttpError(409, '策略已被其他窗口更新，请刷新后再保存');
      }
      const bundle = readBundle({ policies: raw.policies });
      const digest = bundleDigest(bundle);
      const next: Stored = { bundle, approved: { by: OWNER_ID, at: Date.now(), digest } };
      if (!home.checkOnly) writeJson(storedFile, next);
      stored = next;
      if (!stopped && !home.checkOnly) policiesPush.replace();
      record({ at: Date.now(), kind: 'policy_save', memberId: '-', outcome: `${bundle.policies.length} 条策略` });
      return { saved: bundle.policies.length, digest };
    },
  }));

  const bindTarget = (raw: Record<string, unknown>, target: string) =>
    sha256(JSON.stringify(members.get(raw.memberId as string)) + '|' + target + '|' + (active()?.approved.digest ?? '-'));

  ctx.effect(entry.op({
    name: 'recovery.switch_credential', about: '给成员换一把兼容凭证（对该成员全部主题的工作全局生效，旧会话结束，不自动切回），可选原位重试失败。',
    input: object({ ...workFields, keyId: text, model: text, retry: { type: 'boolean' } }, ['memberId']),
    http: ['POST', `${api}/switch-credential`], ...approvedAsOwner,
    normalize(raw, caller) {
      if (raw.keyId || !caller.member) return raw;
      const pinned = pin(caller, readWork(raw), {});
      if (!pinned?.credentials.length) throw new ArgsError('请先调 recovery.candidates 查看候选，或显式指定 keyId');
      return { ...raw, keyId: pinned.credentials[0]!.keyId };
    },
    validate(raw) {
      if ((raw.replyId ? 1 : 0) !== (raw.turnId ? 1 : 0)) throw new ArgsError('replyId 与 turnId 要一起给出');
      if (raw.replyId && raw.planId) throw new ArgsError('失败与规划二选一');
      if (raw.retry === true && !raw.replyId) throw new ArgsError('没有失败可重试时不能指定 retry');
      if ((raw.replyId || raw.planId) && !raw.topicId) throw new ArgsError('指定失败或规划时必须同时给出 topicId');
    },
    bind(raw) {
      return bindTarget(raw, [raw.keyId ?? '', raw.replyId ?? '', raw.turnId ?? ''].join('|'));
    },
    approval(raw) {
      const member = members.get(raw.memberId as string);
      return {
        title: '更换成员凭证',
        target: `${member?.name ?? raw.memberId} → ${raw.keyId ?? '（自动挑选）'}${raw.model ? '（模型 ' + String(raw.model) + '）' : ''}`,
        impact: `对 ${member?.name ?? raw.memberId} 在全部主题的所有工作全局生效：旧账号会话结束，用新凭证开新会话，不自动切回${raw.retry ? '；并重试失败 ' + String(raw.replyId) + '，以及该成员换之前其余待处理的失败' : ''}`,
        risk: '凭证一经更换即影响该成员的所有主题',
      };
    },
    async run(raw, caller) {
      const work = readWork(raw);
      const resolved = await resolveWork(work, caller.member?.id ?? OWNER_ID, {
        allowBare: !raw.retry,
        allowNoTopic: !caller.member && !raw.replyId && !raw.planId && !raw.retry,
        caller,
      });
      const result = await switchCredential(resolved, { keyId: raw.keyId, model: raw.model, retry: raw.retry === true });
      record({
        at: Date.now(), kind: 'switch_credential', memberId: work.memberId,
        ...(work.topicId ? { topicId: work.topicId } : {}),
        ...(work.replyId ? { replyId: work.replyId } : {}),
        action: 'switch_credential', target: result.keyId, candidates: result.candidates, outcome: result.outcome,
      });
      return result;
    },
  }));

  ctx.effect(entry.op({
    name: 'recovery.handoff', about: '把成员的失败工作或在做的规划交给另一位健康成员。',
    input: object({ ...workFields, ...filterFields, to: { ...text, member: true } }, ['memberId', 'topicId']),
    http: ['POST', `${api}/handoff`], ...approvedAsOwner,
    normalize(raw, caller) {
      if (raw.to || !caller.member) return raw;
      const pinned = pin(caller, readWork(raw), readFilter(raw));
      if (!pinned?.members.length) throw new ArgsError('请先调 recovery.candidates 查看候选，或显式指定 to');
      return { ...raw, to: pinned.members[0]!.memberId };
    },
    validate(raw) {
      if ((raw.replyId ? 1 : 0) + (raw.planId ? 1 : 0) !== 1) throw new ArgsError('replyId+turnId 与 planId 二选一');
      if ((raw.replyId ? 1 : 0) !== (raw.turnId ? 1 : 0) && !raw.planId) throw new ArgsError('replyId 与 turnId 要一起给出');
    },
    bind(raw) {
      return bindTarget(raw, [raw.to ?? '', raw.replyId ?? '', raw.turnId ?? '', raw.planId ?? ''].join('|'));
    },
    approval(raw) {
      const member = members.get(raw.memberId as string);
      const to = raw.to ? members.get(raw.to as string)?.name ?? raw.to : '（自动挑选）';
      return {
        title: '转交成员工作',
        target: `${member?.name ?? raw.memberId} → ${to}`,
        impact: raw.replyId ? `失败工作 ${String(raw.replyId)} 交由接手成员在原楼处理` : `在做规划 ${String(raw.planId)} 转派`,
      };
    },
    async run(raw, caller) {
      const work = readWork(raw);
      const resolved = await resolveWork(work, caller.member?.id ?? OWNER_ID, { caller });
      const result = await handoff(resolved, readFilter(raw), raw.to);
      record({
        at: Date.now(), kind: 'handoff', memberId: work.memberId, topicId: work.topicId,
        ...(work.replyId ? { replyId: work.replyId } : {}),
        action: 'handoff', target: result.to, candidates: result.candidates, outcome: result.outcome,
      });
      return result;
    },
  }));

  // ---- async policy drain loop: never awaits inside TURN_ENDED ----
  const inScope = (policy: Policy, member: Member, topicId: string) =>
    (!policy.guard.memberIds || policy.guard.memberIds.includes(member.id))
    && (!policy.guard.adapters || policy.guard.adapters.includes(member.adapter ?? ''))
    && (!policy.guard.topicIds || policy.guard.topicIds.includes(topicId));
  const drySeen = new Set<string>();

  const stillCurrent = (approved: ReturnType<typeof active>, work: Work, requireActiveClaim: boolean) => () =>
    !stopped && active() === approved
    && (!requireActiveClaim || claimActive(work))
    && (!work.replyId || !outage.owns(work.replyId))
    && failures.activeFailures(work.memberId, OWNER_ID)
      .some((one) => one.turnId === work.turnId && one.replyId === work.replyId && one.topicId === work.topicId);

  const policyUsesQuota = (policy: Policy) => JSON.stringify(policy.when).includes('quotaFull');

  const canClaimShortRecovery = (turn: TurnRecord, _message: Message): boolean => {
    const approved = active();
    if (!approved || stopped) return false;
    const member = members.get(turn.memberId);
    if (!member?.adapter || !member.enabled) return false;
    const entry0 = attempts.get(turn.replyId);
    if (entry0?.turnId === turn.id) return false;
    const lastSwitch = switches.get(member.id) ?? 0;
    const now = Date.now();
    for (const policy of approved.bundle.policies) {
      if (!policy.enabled || !inScope(policy, member, turn.topicId)) continue;
      const usesQuota = policyUsesQuota(policy);
      let staticMatch = false;
      if (!usesQuota) {
        try {
          staticMatch = evaluateCondition({
            member: { id: member.id, adapter: member.adapter },
            issue: { quotaFull: null, reason: turn.error ?? null, topicId: turn.topicId },
            topic: { id: turn.topicId },
          }, policy.when);
        } catch {
          staticMatch = false;
        }
        if (!staticMatch) continue;
      }
      const cooled = now - lastSwitch >= policy.guard.cooldownSeconds * 1000;
      const canShortRun = !policy.dryRun
        && (entry0?.count ?? 0) < policy.guard.maxAttemptsPerReply
        && policy.actions.some((action) =>
          action.kind === 'retry' || (action.kind === 'switch_credential' && action.retry === true && cooled));
      if (canShortRun) return true;
      // An earlier non-quota policy definitely wins in process() and has no short-recovery action; later policies won't run.
      if (staticMatch) return false;
    }
    return false;
  };

  async function runAction(
    policy: Policy,
    action: Action,
    resolved: Resolved,
    requireActiveClaim: boolean,
    onReleaseClaim?: () => void,
  ): Promise<'done' | 'next' | 'stop'> {
    const work = resolved.work;
    if (policy.dryRun) {
      const key = [work.replyId, work.turnId, policy.id, action.kind].join('|');
      if (drySeen.has(key)) return 'done';
      drySeen.add(key);
      const preview = await candidates(
        deps(), work,
        action.kind === 'handoff' ? action as Filter : {},
        resolved.sourceIds,
        action.kind === 'switch_credential' ? action.keyIds : undefined,
      );
      const target = action.kind === 'handoff'
        ? preview.members[0]?.memberId
        : action.kind === 'switch_credential'
          ? preview.credentials[0]?.keyId
          : undefined;
      const effecting = action.kind === 'handoff' || action.kind === 'switch_credential';
      record({
        at: Date.now(), kind: 'dryrun', memberId: work.memberId, topicId: work.topicId, replyId: work.replyId,
        policyId: policy.id, action: action.kind, dryRun: true,
        ...(target ? { target } : {}),
        candidates: action.kind === 'handoff' ? preview.members.map((one) => one.memberId)
          : action.kind === 'switch_credential' ? preview.credentials.map((one) => one.keyId)
          : [],
        outcome: target ? `建议 ${action.kind} → ${target}`
          : effecting ? `建议 ${action.kind}，但当前没有候选`
          : `建议 ${action.kind}`,
      });
      return 'next';
    }
    if (requireActiveClaim && !claimActive(work)) return 'stop';
    if (action.kind === 'notify') {
      notices.add({
        key: `recovery-relay:${work.replyId}`, from: { kind: 'system', id: 'recovery' },
        text: `异常恢复策略 ${policy.name ?? policy.id}：没有可用动作，请机主处理 ${members.get(work.memberId)?.name ?? work.memberId} 的失败。`,
      });
      record({ at: Date.now(), kind: 'notify', memberId: work.memberId, topicId: work.topicId, replyId: work.replyId, policyId: policy.id, action: 'notify', outcome: '已通知机主' });
      return 'done';
    }
    if (action.kind === 'retry') {
      if (requireActiveClaim && !claimActive(work)) return 'stop';
      const result = await entry.invoke('member_health.retry', {
        memberId: work.memberId, attempts: [{ replyId: resolved.failure!.replyId, turnId: resolved.failure!.turnId }],
      }, {}) as { started: string[]; queued: string[]; skipped: { replyId: string }[] };
      record({
        at: Date.now(), kind: 'retry', memberId: work.memberId, topicId: work.topicId, replyId: work.replyId,
        policyId: policy.id, action: 'retry',
        outcome: result.started.length ? '已开始重试' : result.queued.length ? '重试排队' : '重试未生效',
      });
      return result.started.length || result.queued.length ? 'done' : 'next';
    }
    if (action.kind === 'switch_credential') {
      const result = await switchCredential(resolved, {
        keyIds: action.keyIds, model: action.model, retry: action.retry, requireActiveClaim, automatic: true,
        topicAllowed: (topicId) => !policy.guard.topicIds || policy.guard.topicIds.includes(topicId),
      });
      record({
        at: Date.now(), kind: 'switch_credential', memberId: work.memberId, topicId: work.topicId, replyId: work.replyId,
        policyId: policy.id, action: 'switch_credential', target: result.keyId, candidates: result.candidates, outcome: result.outcome,
      });
      return 'done';
    }
    const result = await handoff(resolved, action as Filter, undefined, {
      requireActiveClaim,
      ...(requireActiveClaim ? { beforeCommit: () => {
        if (work.replyId && work.turnId) claims.release(work.replyId, work.turnId);
        onReleaseClaim?.();
      } } : {}),
    });
    record({
      at: Date.now(), kind: 'handoff', memberId: work.memberId, topicId: work.topicId, replyId: work.replyId,
      policyId: policy.id, action: 'handoff', target: result.to, candidates: result.candidates, outcome: result.outcome,
    });
    return 'done';
  }

  async function processOne(approved: ReturnType<typeof active>, policy: Policy, resolved: Resolved, requireActiveClaim: boolean) {
    const work = resolved.work;
    let claimReleasedByPolicy = false;
    const current = stillCurrent(approved, work, requireActiveClaim);
    if (!current()) return;
    const prevAttempt = attempts.get(work.replyId!);
    let attemptRecorded = false;
    if (!policy.dryRun) {
      if (prevAttempt?.turnId === work.turnId) return;
      if ((prevAttempt?.count ?? 0) >= policy.guard.maxAttemptsPerReply) {
        if (prevAttempt?.limit !== work.turnId) {
          if (!current()) return;
          attempts.set(work.replyId!, { turnId: work.turnId!, count: prevAttempt!.count, limit: work.turnId! });
          saveAttempts();
          notices.add({
            key: `recovery-relay-limit:${work.replyId}`, from: { kind: 'system', id: 'recovery' },
            text: `异常恢复策略 ${policy.id}：${members.get(work.memberId)?.name ?? work.memberId} 的失败已达尝试上限，请机主处理。`,
          });
          record({ at: Date.now(), kind: 'limit', memberId: work.memberId, topicId: work.topicId, replyId: work.replyId, policyId: policy.id, outcome: '已达尝试上限' });
        }
        return;
      }
      if (!current()) return;
      attempts.set(work.replyId!, { turnId: work.turnId!, count: (prevAttempt?.count ?? 0) + 1 });
      saveAttempts();
      attemptRecorded = true;
    }
    const rollbackAttempt = () => {
      if (!attemptRecorded) return;
      if (prevAttempt) attempts.set(work.replyId!, prevAttempt);
      else attempts.delete(work.replyId!);
      saveAttempts();
      attemptRecorded = false;
    };
    const lastSwitch = switches.get(work.memberId) ?? 0;
    const cooled = Date.now() - lastSwitch >= policy.guard.cooldownSeconds * 1000;
    const keyBefore = members.get(work.memberId)?.key;
    for (const action of policy.actions) {
      if (!policy.dryRun && !current()) {
        if (requireActiveClaim && !claimReleasedByPolicy && !claimActive(work) && members.get(work.memberId)?.key === keyBefore) rollbackAttempt();
        return;
      }
      if (action.kind === 'switch_credential' && !cooled) continue;
      if ((action.kind === 'handoff' || action.kind === 'switch_credential') && resolved.bound) {
        if (policy.dryRun) {
          record({ at: Date.now(), kind: 'dryrun', memberId: work.memberId, topicId: work.topicId, replyId: work.replyId, policyId: policy.id, dryRun: true, outcome: '绑定复核卡，仅建议通知' });
          return;
        }
        notices.add({
          key: `recovery-relay-bound:${work.replyId ?? work.planId}`, from: { kind: 'system', id: 'recovery' },
          text: `异常恢复策略 ${policy.id}：${members.get(work.memberId)?.name ?? work.memberId} 绑定了待决复核卡，不自动替换，请机主处理。`,
        });
        record({ at: Date.now(), kind: 'notify', memberId: work.memberId, topicId: work.topicId, replyId: work.replyId, policyId: policy.id, action: 'notify', outcome: '绑定复核卡，仅通知' });
        return;
      }
      try {
        const step = await runAction(policy, action, resolved, requireActiveClaim, () => { claimReleasedByPolicy = true; });
        if (step === 'stop') {
          if (members.get(work.memberId)?.key === keyBefore) rollbackAttempt();
          return;
        }
        if (step !== 'next') return;
      } catch {
        if (members.get(work.memberId)?.key !== keyBefore) {
          record({
            at: Date.now(), kind: 'switch_credential', memberId: work.memberId, topicId: work.topicId, replyId: work.replyId,
            policyId: policy.id, action: action.kind, outcome: '已换凭证，但后续步骤未完成',
          });
          return;
        }
        if (claimReleasedByPolicy) {
          record({
            at: Date.now(), kind: 'error', memberId: work.memberId, topicId: work.topicId, replyId: work.replyId,
            policyId: policy.id, action: action.kind, outcome: '动作未生效',
          });
          return;
        }
        if (requireActiveClaim && !claimActive(work)) {
          rollbackAttempt();
          return;
        }
        record({
          at: Date.now(), kind: 'error', memberId: work.memberId, topicId: work.topicId, replyId: work.replyId,
          policyId: policy.id, action: action.kind, outcome: '动作未生效',
        });
      }
    }
  }

  async function process(memberId: string) {
    const approved = active();
    if (!approved) {
      claims.releaseMember(memberId, (replyId) => outage.owns(replyId));
      return;
    }
    const member = members.get(memberId);
    if (!member?.adapter || !member.enabled) {
      claims.releaseMember(memberId, (replyId) => outage.owns(replyId));
      return;
    }
    // Active (non-dismissed) failures not currently owned by outage recovery (neither probing nor queued)
    // and whose claim has not already ended (prevents release() -> memberHealth.changed bounce-back).
    const open = failures.activeFailures(memberId, OWNER_ID)
      .filter((one) => !outage.owns(one.replyId) && !claims.isEnded(one.replyId, one.turnId));
    if (!open.length) return;
    let full: Promise<boolean | null> | undefined;
    const poolFull = () => full ??= (entry.invoke('keys.quota', { name: member.adapter, member: member.id, fresh: true }, {}) as Promise<QuotaWindow[]>)
      .then((windows) => quotaFull(windows, models()?.effectiveModel(member.id)), () => null);
    for (const failure of open) {
      if (stopped || active() !== approved || outage.owns(failure.replyId)) continue;
      if (claims.isEnded(failure.replyId, failure.turnId)) continue;
      const work: Work = { memberId, topicId: failure.topicId, replyId: failure.replyId, turnId: failure.turnId };
      const requireActiveClaim = claims.wasClaimed(failure.replyId, failure.turnId);
      try {
        if (requireActiveClaim && !claimActive(work)) continue;
        const policies = approved.bundle.policies.filter((policy) => policy.enabled && inScope(policy, member, failure.topicId));
        if (!policies.length) continue;
        const quotaFullNow = policies.some(policyUsesQuota) ? await poolFull() : null;
        if (stopped || active() !== approved || outage.owns(failure.replyId) || (requireActiveClaim && !claimActive(work))) continue;
        for (const policy of policies) {
          let matched = false;
          try {
            matched = evaluateCondition({
              member: { id: member.id, adapter: member.adapter },
              issue: { quotaFull: quotaFullNow, reason: failure.reason, topicId: failure.topicId },
              topic: { id: failure.topicId },
            }, policy.when);
          } catch { matched = false; }
          if (!matched) continue;
          try {
            const resolved = await resolveWork(work, OWNER_ID);
            if (resolved.failure) await processOne(approved, policy, resolved, requireActiveClaim);
          } catch { /* no longer current */ }
          break;
        }
      } finally {
        if (!stopped && !outage.owns(failure.replyId)) {
          claims.release(failure.replyId, failure.turnId);
        }
      }
    }
  }

  const pendingQueue = new Set<string>();
  const running = new Set<string>();
  async function drain(memberId: string) {
    running.add(memberId);
    try {
      while (!stopped && pendingQueue.delete(memberId)) await process(memberId);
    } catch {
      record({ at: Date.now(), kind: 'error', memberId, outcome: '策略循环中断' });
    } finally {
      running.delete(memberId);
    }
  }

  const schedule = (memberId: string) => {
    if (home.checkOnly || stopped) return;
    pendingQueue.add(memberId);
    if (!running.has(memberId)) void drain(memberId);
  };

  if (!home.checkOnly) {
    ctx.on('memberHealth.changed', ({ memberId }) => schedule(memberId));
  }

  return { schedule, canClaimShortRecovery };
}
