import { createHash, randomBytes } from 'node:crypto';
import { join } from 'node:path';
import {
  address, ArgsError, describeCondition, evaluateCondition, HttpError, object, OWNER_ID, readJson, writeJson,
} from 'hostlet/sdk';
import type { Caller, Ctx, ExternalPluginContext, Home, Member, Message, QuotaWindow, TurnFailureTakeOver } from 'hostlet/sdk';
import { candidates, credentialEligible, quotaFull } from './candidates.ts';
import type { CandidateDeps } from './candidates.ts';
import type { FailuresController } from './failures.ts';
import type { OutageController, ReleasedFailure, WaitPolicy } from './outage.ts';
import {
  bundleDigest, conditionUsesIssueField, DEFAULT_OUTAGE_MAX_WAIT_MINUTES, DEFAULT_OUTAGE_POLICY_ID, defaultOutagePolicy, readBundle,
} from './policy.ts';
import type { Action, Bundle, Filter, Policy, Work } from './policy.ts';

const api = '/api/recovery';
const text = { type: 'string' } as const;
const workFields = {
  memberId: { ...text, member: true }, topicId: text, replyId: text, turnId: text, planId: text,
  review: { type: 'boolean' }, authorId: text,
} as const;
const filterFields = {
  sameAdapter: { type: 'boolean' },
  targetMemberIds: { type: 'array', items: text },
  preferMemberIds: { type: 'array', items: text },
  excludeFamilies: { type: 'array', items: text },
} as const;

interface Stored { bundle: Bundle; approved?: { by: string; at: number; digest: string }; outageMigrated?: true }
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

export interface RecoveringItem {
  topicId: string;
  memberId: string;
  replyId: string;
  turnId: string;
  visibility?: Message['visibility'];
  defaultRecipients: string[];
  /** Member credential key at the moment this turn failed (null when using adapter default). */
  keyAtFailure: string | null;
  failedAt: number;
  reason: string | null;
  afterSeq?: number;
  networkUnreachable?: boolean | null;
  phase: 'recovering' | 'queued' | 'fallback';
  fallbackDetail?: string;
}

export type RecoveryOutcome =
  | { kind: 'retried' }
  | { kind: 'queued' }
  | { kind: 'yielded' }
  | { kind: 'handed'; remainingSources: string[] }
  | { kind: 'giveup'; detail?: string }
  | { kind: 'stale' };

export interface RelayController {
  /** Synchronous pre-close check: whether an approved non-dryRun instant policy wants to route this failure. */
  canTakeOverFailure(info: TurnFailureTakeOver, networkUnreachable?: boolean | null): boolean;
  /** Whether any active enabled policy structurally inspects `issue.networkUnreachable` or uses `wait_network_retry`. */
  hasNetworkPolicy(): boolean;
  /** Whether a failure needs a connectivity probe before policy evaluation (based on scope and policy dependency). */
  needsNetworkProbe(
    item: { topicId: string; memberId: string; replyId: string; turnId: string; reason: string | null },
    canWait: (maxRetries: number, maxWaitMs: number) => boolean,
  ): boolean;
  /** Single-evaluator wait check used when reconciling pending outage items or before dispatching automatic outage retries. */
  decideWait(
    item: { topicId: string; memberId: string; replyId: string; turnId: string; reason: string | null },
    networkUnreachable: boolean | null,
  ): WaitPolicy | undefined | Promise<WaitPolicy | undefined>;
  /** Record a run entry when outage recovery automatically retries a reply after connectivity returns. */
  recordOutageRetry(ref: ReleasedFailure, policyId: string): void;
  /** Execute the single-turn async recovery pipeline for one persisted `RecoveringItem`. */
  recoverItem(item: RecoveringItem, isStillActive: () => boolean, networkUnreachable?: boolean | null): Promise<RecoveryOutcome>;
  /** Execute passive/post-probe policies (`wait_network_retry`, `dryRun`, `notify`, `handoff`, etc.) for one specific failure. */
  handlePassiveFailure(ref: ReleasedFailure): Promise<void> | void;
}

export function startRelay(
  home: Home,
  plugin: ExternalPluginContext,
  ctx: Ctx,
  failures: FailuresController,
  outage: OutageController,
  onPoliciesChanged?: () => Promise<void> | void,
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
  const legacySettingsFile = join(dir, 'settings.json');
  const attemptsFile = join(dir, 'attempts.json');
  const switchesFile = join(dir, 'switches.json');
  const runsFile = join(dir, 'runs.json');

  let stopped = false;
  ctx.effect(() => { stopped = true; });

  const policyUsesQuota = (policy: Policy) =>
    conditionUsesIssueField(policy.when, 'quotaFull', { includeWholeIssue: true });
  const policyUsesNetwork = (policy: Policy) =>
    conditionUsesIssueField(policy.when, 'networkUnreachable', { includeWholeIssue: true })
    || policy.actions.some((act) => act.kind === 'wait_network_retry');
  const policyHasOutageWait = (policy: Policy) =>
    policy.id === DEFAULT_OUTAGE_POLICY_ID
    || policy.actions.some((act) => act.kind === 'wait_network_retry');

  // One-time legacy migration boundary: reads retired settings.json outage keys only until policies.json is migrated.
  const stripLegacyOutageSettings = () => {
    if (home.checkOnly) return;
    const raw = readJson<Record<string, unknown>>(legacySettingsFile, {});
    if (!('autoRetry' in raw) && !('maxAutoRetries' in raw) && !('maxWaitMinutes' in raw)) return;
    const { autoRetry: _a, maxAutoRetries: _m, maxWaitMinutes: _w, ...rest } = raw;
    writeJson(legacySettingsFile, rest);
  };

  const loadAndMigratePolicies = (): {
    stored: Stored | undefined;
    defaultApproved: Stored & { approved: { by: string; at: number; digest: string } };
    unmigratedOutageFallback: Policy | undefined;
  } => {
    const parseNonNeg = (value: unknown, fallback: number) => {
      if (typeof value === 'number' && Number.isFinite(value)) return Math.max(0, Math.floor(value));
      if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) return Math.max(0, Math.floor(Number(value)));
      return fallback;
    };
    const buildLegacyOutagePolicy = (): Policy => {
      const raw = readJson<Record<string, unknown>>(legacySettingsFile, {});
      const legacyAutoRetry = raw.autoRetry !== false && raw.autoRetry !== 'false';
      const legacyMaxRetries = parseNonNeg(raw.maxAutoRetries, 1);
      const legacyMaxWait = parseNonNeg(raw.maxWaitMinutes, DEFAULT_OUTAGE_MAX_WAIT_MINUTES);
      return defaultOutagePolicy({
        enabled: legacyAutoRetry && legacyMaxRetries > 0,
        maxAttemptsPerReply: legacyMaxRetries > 0 ? legacyMaxRetries : 1,
        maxWaitMinutes: legacyMaxWait,
      });
    };

    const existing = readJson<Stored | undefined>(storedFile, undefined);
    if (existing?.outageMigrated) {
      const fallbackBundle: Bundle = { policies: [defaultOutagePolicy()] };
      return {
        stored: existing,
        defaultApproved: { bundle: fallbackBundle, approved: { by: OWNER_ID, at: 0, digest: bundleDigest(fallbackBundle) }, outageMigrated: true },
        unmigratedOutageFallback: undefined,
      };
    }

    const legacyOutage = buildLegacyOutagePolicy();
    const defaultBundle: Bundle = { policies: [legacyOutage] };
    const defaultApproved: Stored & { approved: { by: string; at: number; digest: string } } = {
      bundle: defaultBundle,
      approved: { by: OWNER_ID, at: 0, digest: bundleDigest(defaultBundle) },
      outageMigrated: true,
    };
    if (!existing) {
      return { stored: undefined, defaultApproved, unmigratedOutageFallback: undefined };
    }

    const policies = Array.isArray(existing.bundle?.policies) ? existing.bundle.policies : [];
    const hasOutage = policies.some(policyHasOutageWait);
    const wasApproved = !!existing.approved
      && existing.approved.by === OWNER_ID
      && existing.approved.digest === bundleDigest(existing.bundle);
    if (hasOutage) {
      const migrated: Stored = { ...existing, outageMigrated: true };
      if (!home.checkOnly) writeJson(storedFile, migrated);
      stripLegacyOutageSettings();
      return { stored: migrated, defaultApproved, unmigratedOutageFallback: undefined };
    }
    if (wasApproved) {
      const nextBundle: Bundle = { policies: [legacyOutage, ...policies] };
      const migrated: Stored = {
        bundle: nextBundle,
        approved: { ...existing.approved!, digest: bundleDigest(nextBundle) },
        outageMigrated: true,
      };
      if (!home.checkOnly) writeJson(storedFile, migrated);
      stripLegacyOutageSettings();
      return { stored: migrated, defaultApproved, unmigratedOutageFallback: undefined };
    }
    // Unapproved pre-migration bundle stays fail-closed for its own rules while keeping outage recovery active until saved.
    return { stored: existing, defaultApproved, unmigratedOutageFallback: legacyOutage };
  };

  let { stored, defaultApproved, unmigratedOutageFallback } = loadAndMigratePolicies();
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
  // A fresh host with no policies.json uses the built-in default outage policy in memory until first save.
  const active = (): (Stored & { approved: { by: string; at: number; digest: string } }) | undefined => {
    if (!stored) return defaultApproved;
    return stored.approved && stored.approved.by === OWNER_ID && stored.approved.digest === bundleDigest(stored.bundle)
      ? stored as Stored & { approved: { by: string; at: number; digest: string } }
      : undefined;
  };

  const ownerPolicies = () => {
    const current = active();
    if (current) return { policies: current.bundle.policies, approved: true, digest: current.approved.digest };
    // Preserve an unapproved bundle (e.g. stripped during migration from disabled member-relay) for owner inspection;
    // runtime execution still fails closed until the owner explicitly saves again.
    const existing = stored?.bundle?.policies ?? [];
    const preview = unmigratedOutageFallback && !existing.some(policyHasOutageWait)
      ? [unmigratedOutageFallback, ...existing]
      : existing;
    return {
      policies: preview,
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
    ...(Array.isArray(raw.targetMemberIds) ? { targetMemberIds: raw.targetMemberIds as string[] } : {}),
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

  async function resolveWork(work: Work, viewerId: string, opts: { allowBare?: boolean; allowNoTopic?: boolean; caller?: Caller; liveAttempt?: boolean } = {}): Promise<Resolved> {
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
      const visible = opts.liveAttempt
        ? !!failures.resolveAttempt({ topicId: work.topicId, memberId: work.memberId, replyId: work.replyId, turnId: work.turnId }, viewerId)
        : failures.status(work.memberId, viewerId).failures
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

  function prepare(resolved: Resolved, needFailure: boolean, liveAttempt = false) {
    const approved = active();
    const before = JSON.stringify(members.get(resolved.work.memberId));
    const check = () => {
      if (stopped || approved !== active() || before !== JSON.stringify(members.get(resolved.work.memberId)))
        throw new HttpError(409, '状态已变化，请重新批准');
      if (needFailure && resolved.failure && resolved.work.topicId) {
        const still = liveAttempt
          ? !!failures.resolveAttempt({
            topicId: resolved.work.topicId, memberId: resolved.work.memberId,
            replyId: resolved.failure.replyId, turnId: resolved.failure.turnId,
          }, OWNER_ID)
          : failures.status(resolved.work.memberId, OWNER_ID).failures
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

  async function switchCredential(resolved: Resolved, input: { keyId?: string; keyIds?: readonly string[]; model?: string; retry?: boolean }) {
    const work = resolved.work;
    if (resolved.bound) throw new HttpError(409, '不可替换已绑定的会签成员');
    const check = prepare(resolved, !!resolved.failure);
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
    // Skip any pending reply currently owned by outage recovery so switch_credential retry never collides with outage retryAll.
    const before = failures.activeFailures(member.id, OWNER_ID)
      .filter((one) => !outage.owns(one.replyId))
      .map(({ replyId, turnId }) => ({ replyId, turnId }));
    await entry.invoke('members.save', { id: member.id, key: keyId, ...(model !== undefined ? { options: { model } } : {}) }, {});
    switches.set(member.id, Date.now());
    saveSwitches();
    let outcome = '已换凭证';
    if (input.retry && resolved.failure) {
      const own = resolved.failure.replyId;
      const attemptsList = [resolved.failure, ...before.filter((one) => one.replyId !== own)];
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

  async function handoff(resolved: Resolved, filter: Filter, explicitTo: string | undefined) {
    const work = resolved.work;
    if (resolved.bound) throw new HttpError(409, '不可替换已绑定的会签成员');
    const check = prepare(resolved, !!resolved.failure);
    const member = members.get(work.memberId);
    if (!member?.adapter) throw new HttpError(404, '成员不存在');
    const { to, listed } = await pickMember(resolved, filter, explicitTo);
    check();
    if (resolved.failure) {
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
        return {
          ...a,
          ...('targetMemberIds' in a ? { targetMemberIds: normList(a.targetMemberIds) } : {}),
          ...('preferMemberIds' in a ? { preferMemberIds: normList(a.preferMemberIds) } : {}),
        };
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
        if (act.kind === 'handoff') {
          const scope = act.targetMemberIds?.length
            ? `限定目标 ${act.targetMemberIds.map((id) => members.get(id)?.name ?? id).join('、')}`
            : '全部健康成员';
          return `转交给健康成员[${scope}]`;
        }
        if (act.kind === 'wait_network_retry') {
          const waitText = (act.maxWaitMinutes ?? DEFAULT_OUTAGE_MAX_WAIT_MINUTES) === 0
            ? '不限时'
            : `最长等待 ${act.maxWaitMinutes ?? DEFAULT_OUTAGE_MAX_WAIT_MINUTES} 分钟`;
          return `等待网络恢复后原位重试[${waitText}]`;
        }
        if (act.kind === 'retry') return '原位重试';
        if (act.kind === 'notify') return '通知机主';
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
    async run(raw) {
      const currentBase = active()?.approved.digest ?? '-';
      if (raw.base !== undefined && raw.base !== currentBase) {
        throw new HttpError(409, '策略已被其他窗口更新，请刷新后再保存');
      }
      const bundle = readBundle({ policies: raw.policies });
      const digest = bundleDigest(bundle);
      const next: Stored = { bundle, approved: { by: OWNER_ID, at: Date.now(), digest }, outageMigrated: true };
      if (!home.checkOnly) writeJson(storedFile, next);
      stripLegacyOutageSettings();
      stored = next;
      unmigratedOutageFallback = undefined;
      if (!stopped && !home.checkOnly) policiesPush.replace();
      record({ at: Date.now(), kind: 'policy_save', memberId: '-', outcome: `${bundle.policies.length} 条策略` });
      await onPoliciesChanged?.();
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

  // ---- single-turn async policy execution: never awaits inside takeOverFailure / TURN_ENDED ----
  const inScope = (policy: Policy, member: Member, topicId: string) =>
    (!policy.guard.memberIds || policy.guard.memberIds.includes(member.id))
    && (!policy.guard.adapters || policy.guard.adapters.includes(member.adapter ?? ''))
    && (!policy.guard.topicIds || policy.guard.topicIds.includes(topicId));
  const drySeen = new Set<string>();

  const outagePolicies = (): readonly Policy[] => {
    const approved = active();
    if (approved) return approved.bundle.policies;
    // Unapproved legacy bundle (e.g. disabled member-relay migration) still keeps built-in outage recovery until owner saves.
    return unmigratedOutageFallback ? [unmigratedOutageFallback] : [];
  };

  const hasNetworkPolicy = (): boolean =>
    !stopped && outagePolicies().some((policy) => policy.enabled && policyUsesNetwork(policy));

  const needsNetworkProbe = (
    item: { topicId: string; memberId: string; replyId: string; turnId: string; reason: string | null },
    canWait: (maxRetries: number, maxWaitMs: number) => boolean,
  ): boolean => {
    if (stopped) return false;
    const list = outagePolicies();
    if (!list.length) return false;
    const member = members.get(item.memberId);
    if (!member?.adapter || !member.enabled) return false;
    const scoped = list.filter((policy) => policy.enabled && inScope(policy, member, item.topicId));
    for (let i = 0; i < scoped.length; i++) {
      const policy = scoped[i]!;
      if (policyUsesNetwork(policy)) {
        const primary = policy.actions[0];
        if (policy.actions.length === 1 && primary?.kind === 'wait_network_retry' && !policy.dryRun) {
          const maxWaitMs = (primary.maxWaitMinutes ?? DEFAULT_OUTAGE_MAX_WAIT_MINUTES) * 60_000;
          if (canWait(policy.guard.maxAttemptsPerReply, maxWaitMs)) return true;
          // Exhausted wait policy still claims offline failures exclusively, so we MUST probe whenever
          // a later in-scope policy exists (otherwise a still-offline failure would fall through to it).
          // Only skip probing when nothing follows this exhausted wait policy.
          return i + 1 < scoped.length;
        }
        return true;
      }
      if (!policyUsesQuota(policy)) {
        let staticMatch = false;
        try {
          staticMatch = evaluateCondition({
            member: { id: member.id, adapter: member.adapter },
            issue: { networkUnreachable: null, quotaFull: null, reason: item.reason, topicId: item.topicId },
            topic: { id: item.topicId },
          }, policy.when);
        } catch { staticMatch = false; }
        if (staticMatch) return false;
      }
    }
    return false;
  };

  const fetchQuotaFull = async (member: Member): Promise<boolean | null> => {
    try {
      const windows = await entry.invoke('keys.quota', { name: member.adapter!, member: member.id, fresh: true }, {}) as QuotaWindow[];
      return quotaFull(windows, models()?.effectiveModel(member.id));
    } catch {
      return null;
    }
  };

  type PolicyDecision = { kind: 'matched'; policy: Policy } | { kind: 'none' } | { kind: 'aborted' };

  /**
   * Single policy evaluator shared across instant recovery, passive handling, and outage queue reconciliation.
   * Evaluates enabled in-scope policies in strict list order, fetching `quotaFull` lazily only when reached,
   * and stays synchronous when no earlier policy depends on `issue.quotaFull`.
   */
  const evaluatePolicies = (
    policies: readonly Policy[],
    member: Member,
    topicId: string,
    reason: string | null,
    networkUnreachable: boolean | null,
    isStillValid: () => boolean,
  ): PolicyDecision | Promise<PolicyDecision> => {
    const evalOne = (policy: Policy, quotaFullNow: boolean | null): boolean => {
      try {
        return evaluateCondition({
          member: { id: member.id, adapter: member.adapter },
          issue: { networkUnreachable, quotaFull: quotaFullNow, reason, topicId },
          topic: { id: topicId },
        }, policy.when);
      } catch {
        return false;
      }
    };
    for (let i = 0; i < policies.length; i++) {
      const policy = policies[i]!;
      if (policyUsesQuota(policy)) {
        return (async (): Promise<PolicyDecision> => {
          const quotaFullNow = await fetchQuotaFull(member);
          if (!isStillValid()) return { kind: 'aborted' };
          for (let j = i; j < policies.length; j++) {
            const candidate = policies[j]!;
            if (evalOne(candidate, quotaFullNow)) return { kind: 'matched', policy: candidate };
          }
          return { kind: 'none' };
        })();
      }
      if (evalOne(policy, null)) return { kind: 'matched', policy };
    }
    return { kind: 'none' };
  };

  const toWaitPolicy = (policy: Policy): WaitPolicy | undefined => {
    if (policy.dryRun) return undefined;
    const primary = policy.actions[0];
    if (primary?.kind !== 'wait_network_retry') return undefined;
    return {
      policyId: policy.id,
      maxRetries: policy.guard.maxAttemptsPerReply,
      maxWaitMs: (primary.maxWaitMinutes ?? DEFAULT_OUTAGE_MAX_WAIT_MINUTES) * 60_000,
    };
  };

  const decideWait = (
    item: { topicId: string; memberId: string; replyId: string; turnId: string; reason: string | null },
    networkUnreachable: boolean | null,
  ): WaitPolicy | undefined | Promise<WaitPolicy | undefined> => {
    if (stopped) return undefined;
    const list = outagePolicies();
    if (!list.length) return undefined;
    const member = members.get(item.memberId);
    if (!member?.adapter || !member.enabled) return undefined;
    const scoped = list.filter((policy) => policy.enabled && inScope(policy, member, item.topicId));
    if (!scoped.length) return undefined;
    const snapshot = active();
    const res = evaluatePolicies(
      scoped, member, item.topicId, item.reason, networkUnreachable,
      () => !stopped && active() === snapshot,
    );
    if (res instanceof Promise) {
      return res.then((decision) => (decision.kind === 'matched' ? toWaitPolicy(decision.policy) : undefined));
    }
    return res.kind === 'matched' ? toWaitPolicy(res.policy) : undefined;
  };

  const recordOutageRetry = (ref: ReleasedFailure, policyId: string) => {
    record({
      at: Date.now(), kind: 'wait_network_retry', memberId: ref.memberId, topicId: ref.topicId, replyId: ref.replyId,
      policyId, action: 'wait_network_retry', outcome: '网络恢复后已重试',
    });
  };

  const canTakeOverFailure = (info: TurnFailureTakeOver, networkUnreachable?: boolean | null): boolean => {
    const approved = active();
    if (!approved || stopped) return false;
    const member = members.get(info.memberId);
    if (!member?.adapter || !member.enabled) return false;
    const entry0 = attempts.get(info.replyId);
    if (entry0?.turnId === info.turnId) return false;
    for (const policy of approved.bundle.policies) {
      if (!policy.enabled || !inScope(policy, member, info.topicId)) continue;
      const usesQuota = policyUsesQuota(policy);
      const usesNetwork = policyUsesNetwork(policy);
      const deterministic = !usesQuota && (!usesNetwork || networkUnreachable !== undefined);
      let staticMatch = false;
      if (deterministic) {
        try {
          staticMatch = evaluateCondition({
            member: { id: member.id, adapter: member.adapter },
            issue: { networkUnreachable: networkUnreachable ?? null, quotaFull: null, reason: info.error, topicId: info.topicId },
            topic: { id: info.topicId },
          }, policy.when);
        } catch {
          staticMatch = false;
        }
        if (!staticMatch) continue;
      }
      const actionable = !policy.dryRun
        && (entry0?.count ?? 0) < policy.guard.maxAttemptsPerReply
        && policy.actions.some((act) => act.kind === 'retry' || act.kind === 'handoff' || act.kind === 'switch_credential');
      if (actionable) return true;
      // An earlier deterministic policy definitely wins (e.g. wait_network_retry / dryRun / notify-only / over attempt cap); later policies won't run.
      if (staticMatch) return false;
    }
    return false;
  };

  type SwitchWave = { keyId: string; candidates: string[] };
  const switchWaves = new Map<string, Promise<SwitchWave>>();

  async function rotateMemberCredential(
    resolved: Resolved,
    approved: Stored,
    action: Extract<Action, { kind: 'switch_credential' }>,
    isStillActive: () => boolean,
  ): Promise<SwitchWave> {
    const work = resolved.work;
    if (resolved.bound) throw new HttpError(409, '不可替换已绑定的会签成员');
    const check = prepare(resolved, !!resolved.failure, true);
    const member = members.get(work.memberId);
    if (!member?.adapter || !member.enabled) throw new HttpError(409, '成员不存在或已停用');
    const { keyId, listed } = await pickCredential(resolved, undefined, action.keyIds);
    let model: string | null | undefined = action.model || undefined;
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
    if (!isStillActive() || active() !== approved) throw new HttpError(409, '失败恢复已结束');
    const stillEligible = (await candidates(deps(), resolved.work, {}, resolved.sourceIds, action.keyIds)).credentials.some((one) => one.keyId === keyId);
    if (!stillEligible) throw new HttpError(409, '候选已变化，请重新挑选');
    if (busy(member.id)) throw new HttpError(409, '这个成员正在工作，换凭证会打断它');
    check();
    if (!isStillActive() || active() !== approved) throw new HttpError(409, '失败恢复已结束');
    await entry.invoke('members.save', { id: member.id, key: keyId, ...(model !== undefined ? { options: { model } } : {}) }, {});
    switches.set(member.id, Date.now());
    saveSwitches();
    return { keyId, candidates: listed };
  }

  async function autoSwitchCredential(
    item: RecoveringItem,
    resolved: Resolved,
    approved: Stored,
    policy: Policy,
    action: Extract<Action, { kind: 'switch_credential' }>,
    isStillActive: () => boolean,
  ): Promise<RecoveryOutcome | 'next'> {
    const memberId = item.memberId;
    const currentKey = () => members.get(memberId)?.key ?? null;
    const canReuseCurrentKey = async (keyId: string | null): Promise<string | undefined> => {
      if (!keyId || keyId === item.keyAtFailure) return undefined;
      if (action.model && members.get(memberId)?.options?.model !== action.model) return undefined;
      if (!await credentialEligible(deps(), memberId, keyId, action.keyIds)) return undefined;
      return currentKey() === keyId ? keyId : undefined;
    };
    const retrySelf = (keyId: string | undefined, listed: string[] | undefined, reused: boolean): RecoveryOutcome | 'next' => {
      if (!isStillActive()) return { kind: 'stale' };
      if (active() !== approved) return { kind: 'giveup', detail: '恢复策略已变更' };
      const actualKey = currentKey();
      if (action.keyIds?.length && (!actualKey || !action.keyIds.includes(actualKey))) return 'next';
      if (action.model && members.get(memberId)?.options?.model !== action.model) return 'next';
      if (!action.retry) {
        record({
          at: Date.now(), kind: 'switch_credential', memberId, topicId: item.topicId, replyId: item.replyId,
          policyId: policy.id, action: 'switch_credential', ...(keyId ? { target: keyId } : {}),
          ...(listed ? { candidates: listed } : {}), outcome: reused ? '已换凭证（复用同波切号）' : '已换凭证',
        });
        return { kind: 'giveup', detail: '已自动换凭证（策略未开启自动重试）' };
      }
      const res = a2a.retry(item.topicId, item.replyId, item.turnId);
      const queued = 'queued' in res;
      record({
        at: Date.now(), kind: 'switch_credential', memberId, topicId: item.topicId, replyId: item.replyId,
        policyId: policy.id, action: 'switch_credential', ...(keyId ? { target: keyId } : {}),
        ...(listed ? { candidates: listed } : {}),
        outcome: queued ? '已换凭证，重试排队' : '已换凭证并重试',
      });
      return queued ? { kind: 'queued' } : { kind: 'retried' };
    };

    const reusable = await canReuseCurrentKey(currentKey());
    if (!isStillActive()) return { kind: 'stale' };
    if (active() !== approved) return { kind: 'giveup', detail: '恢复策略已变更' };
    if (reusable) return retrySelf(reusable, undefined, true);

    const inflight = switchWaves.get(memberId);
    if (inflight) {
      const wave = await inflight.catch(() => undefined);
      if (!isStillActive()) return { kind: 'stale' };
      if (active() !== approved) return { kind: 'giveup', detail: '恢复策略已变更' };
      const waveReusable = await canReuseCurrentKey(currentKey());
      if (!isStillActive()) return { kind: 'stale' };
      if (active() !== approved) return { kind: 'giveup', detail: '恢复策略已变更' };
      if (waveReusable) return retrySelf(waveReusable, wave?.keyId === waveReusable ? wave.candidates : undefined, true);
    }

    const lastSwitch = switches.get(memberId) ?? 0;
    if (Date.now() - lastSwitch < policy.guard.cooldownSeconds * 1000) return 'next';

    const wavePromise = rotateMemberCredential(resolved, approved, action, isStillActive);
    switchWaves.set(memberId, wavePromise);
    try {
      const wave = await wavePromise;
      return retrySelf(wave.keyId, wave.candidates, false);
    } finally {
      if (switchWaves.get(memberId) === wavePromise) switchWaves.delete(memberId);
    }
  }

  async function recordDryRun(policy: Policy, resolved: Resolved) {
    const work = resolved.work;
    for (const action of policy.actions) {
      const k = [work.replyId, work.turnId, policy.id, action.kind].join('|');
      if (drySeen.has(k)) continue;
      drySeen.add(k);
      if (action.kind === 'wait_network_retry') {
        record({
          at: Date.now(), kind: 'dryrun', memberId: work.memberId, topicId: work.topicId, replyId: work.replyId,
          policyId: policy.id, action: action.kind, dryRun: true,
          candidates: [], outcome: '建议等待网络恢复后原位重试',
        });
        continue;
      }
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
    }
  }

  async function recoverItem(
    item: RecoveringItem,
    isStillActive: () => boolean,
    networkUnreachable: boolean | null = null,
  ): Promise<RecoveryOutcome> {
    const approved = active();
    if (stopped) return { kind: 'stale' };
    if (!isStillActive()) {
      outage.abandonAttempt(item);
      return { kind: 'stale' };
    }
    if (!approved) {
      outage.abandonAttempt(item);
      return { kind: 'giveup', detail: '恢复策略未启用' };
    }
    const member = members.get(item.memberId);
    if (!member?.adapter || !member.enabled) {
      outage.abandonAttempt(item);
      return { kind: 'giveup', detail: '成员不可用' };
    }
    if (outage.owns(item.replyId)) return { kind: 'yielded' };

    const policies = approved.bundle.policies.filter((policy) => policy.enabled && inScope(policy, member, item.topicId));
    if (!policies.length) {
      outage.abandonAttempt(item);
      return { kind: 'giveup' };
    }

    const decision = await evaluatePolicies(
      policies, member, item.topicId, item.reason, networkUnreachable,
      () => !stopped && isStillActive() && !outage.owns(item.replyId) && active() === approved,
    );
    if (decision.kind === 'aborted') {
      if (stopped) return { kind: 'stale' };
      if (outage.owns(item.replyId)) return { kind: 'yielded' };
      outage.abandonAttempt(item);
      if (!isStillActive()) return { kind: 'stale' };
      return { kind: 'giveup', detail: '恢复策略已变更' };
    }
    if (decision.kind === 'none') {
      outage.abandonAttempt(item);
      return { kind: 'giveup' };
    }
    const matchedPolicy = decision.policy;

    const waitPolicy = toWaitPolicy(matchedPolicy);
    if (waitPolicy) {
      if (networkUnreachable === true) {
        const queued = outage.enqueueWait({
          topicId: item.topicId, memberId: item.memberId, replyId: item.replyId, turnId: item.turnId,
          failedAt: item.failedAt, reason: item.reason,
          ...(item.afterSeq !== undefined ? { afterSeq: item.afterSeq } : {}),
          networkUnreachable: true,
        }, waitPolicy);
        if (queued) return { kind: 'yielded' };
        if (matchedPolicy.actions.length === 1) return { kind: 'giveup', detail: '断网重试已达上限或超期' };
      } else {
        outage.abandonAttempt(item);
        if (matchedPolicy.actions.length === 1) return { kind: 'giveup', detail: '当前网络未确认中断，未进入断网等待' };
      }
    } else {
      outage.abandonAttempt(item);
    }

    const work: Work = { memberId: item.memberId, topicId: item.topicId, replyId: item.replyId, turnId: item.turnId };
    let resolved: Resolved;
    try {
      resolved = await resolveWork(work, OWNER_ID, { liveAttempt: true });
    } catch {
      return isStillActive() ? { kind: 'giveup' } : { kind: 'stale' };
    }
    if (!resolved.failure) return isStillActive() ? { kind: 'giveup' } : { kind: 'stale' };
    if (!isStillActive()) return { kind: 'stale' };

    if (matchedPolicy.dryRun) {
      await recordDryRun(matchedPolicy, resolved);
      return { kind: 'giveup' };
    }

    const prevAttempt = attempts.get(item.replyId);
    if (prevAttempt?.turnId === item.turnId) return { kind: 'giveup' };
    if ((prevAttempt?.count ?? 0) >= matchedPolicy.guard.maxAttemptsPerReply) {
      if (prevAttempt?.limit !== item.turnId) {
        attempts.set(item.replyId, { turnId: item.turnId, count: prevAttempt!.count, limit: item.turnId });
        saveAttempts();
        notices.add({
          key: `recovery-relay-limit:${item.replyId}`, from: { kind: 'system', id: 'recovery' },
          open: address.message(item.topicId, item.replyId),
          text: `异常恢复策略 ${matchedPolicy.id}：${member.name} 的失败已达尝试上限，请机主处理。`,
        });
        record({ at: Date.now(), kind: 'limit', memberId: item.memberId, topicId: item.topicId, replyId: item.replyId, policyId: matchedPolicy.id, outcome: '已达尝试上限' });
      }
      return { kind: 'giveup', detail: '自动恢复已达尝试上限' };
    }
    attempts.set(item.replyId, { turnId: item.turnId, count: (prevAttempt?.count ?? 0) + 1 });
    saveAttempts();

    const keyBefore = members.get(item.memberId)?.key ?? null;
    for (const action of matchedPolicy.actions) {
      if (stopped || !isStillActive()) return { kind: 'stale' };
      if (outage.owns(item.replyId)) return { kind: 'yielded' };
      if (active() !== approved) return { kind: 'giveup', detail: '恢复策略已变更' };
      if ((action.kind === 'handoff' || action.kind === 'switch_credential') && resolved.bound) {
        notices.add({
          key: `recovery-relay-bound:${item.replyId}`, from: { kind: 'system', id: 'recovery' },
          open: address.message(item.topicId, item.replyId),
          text: `异常恢复策略 ${matchedPolicy.id}：${member.name} 绑定了待决复核卡，不自动替换，请机主处理。`,
        });
        record({ at: Date.now(), kind: 'notify', memberId: item.memberId, topicId: item.topicId, replyId: item.replyId, policyId: matchedPolicy.id, action: 'notify', outcome: '绑定复核卡，仅通知' });
        return { kind: 'giveup', detail: '成员绑定待决复核卡，未自动替换' };
      }
      if (action.kind === 'notify') {
        notices.add({
          key: `recovery-relay:${item.replyId}`, from: { kind: 'system', id: 'recovery' },
          open: address.message(item.topicId, item.replyId),
          text: `异常恢复策略 ${matchedPolicy.name ?? matchedPolicy.id}：没有可用动作，请机主处理 ${member.name} 的失败。`,
        });
        record({ at: Date.now(), kind: 'notify', memberId: item.memberId, topicId: item.topicId, replyId: item.replyId, policyId: matchedPolicy.id, action: 'notify', outcome: '已通知机主' });
        return { kind: 'giveup', detail: '无可用自动恢复动作' };
      }
      try {
        if (action.kind === 'wait_network_retry') {
          continue;
        }
        if (action.kind === 'retry') {
          const res = a2a.retry(item.topicId, item.replyId, item.turnId);
          const queued = 'queued' in res;
          record({
            at: Date.now(), kind: 'retry', memberId: item.memberId, topicId: item.topicId, replyId: item.replyId,
            policyId: matchedPolicy.id, action: 'retry',
            outcome: queued ? '重试排队' : '已开始重试',
          });
          return queued ? { kind: 'queued' } : { kind: 'retried' };
        }
        if (action.kind === 'switch_credential') {
          const outcome = await autoSwitchCredential(item, resolved, approved, matchedPolicy, action, isStillActive);
          if (outcome !== 'next') return outcome;
          continue;
        }
        const { to, listed } = await pickMember(resolved, action as Filter, undefined);
        if (stopped || !isStillActive()) return { kind: 'stale' };
        if (active() !== approved) return { kind: 'giveup', detail: '恢复策略已变更' };
        const res = failures.handoffAttempt({ topicId: item.topicId, memberId: item.memberId, replyId: item.replyId, turnId: item.turnId }, to);
        if (!res.handed) throw new HttpError(409, res.reason ?? '转交未生效');
        record({
          at: Date.now(), kind: 'handoff', memberId: item.memberId, topicId: item.topicId, replyId: item.replyId,
          policyId: matchedPolicy.id, action: 'handoff', target: to, candidates: listed, outcome: '已转交',
        });
        return { kind: 'handed', remainingSources: res.remainingSources };
      } catch {
        if (stopped || !isStillActive()) return { kind: 'stale' };
        if (active() !== approved) return { kind: 'giveup', detail: '恢复策略已变更' };
        if ((members.get(item.memberId)?.key ?? null) !== keyBefore) {
          record({
            at: Date.now(), kind: 'switch_credential', memberId: item.memberId, topicId: item.topicId, replyId: item.replyId,
            policyId: matchedPolicy.id, action: action.kind, outcome: '已换凭证，但后续步骤未完成',
          });
          return { kind: 'giveup', detail: '已换凭证但重试未生效' };
        }
        record({
          at: Date.now(), kind: 'error', memberId: item.memberId, topicId: item.topicId, replyId: item.replyId,
          policyId: matchedPolicy.id, action: action.kind, outcome: '动作未生效',
        });
      }
    }
    return { kind: 'giveup', detail: '自动恢复策略未能完成' };
  }

  /**
   * Handle a single failure that was NOT taken over at `takeOverFailure` (e.g. `wait_network_retry`, `dryRun`,
   * `notify`-only, or a failure explicitly released by outage). Runs synchronously when no earlier policy needs
   * `issue.quotaFull` so outage waiting registers immediately in the same tick. Never scans historical `failures.json`.
   */
  function handlePassiveFailure(ref: ReleasedFailure, depth = 0): Promise<void> | void {
    if (stopped || outage.owns(ref.replyId)) return;
    const list = outagePolicies();
    if (!list.length) {
      outage.abandonAttempt(ref);
      return;
    }
    const member = members.get(ref.memberId);
    if (!member?.adapter || !member.enabled) {
      outage.abandonAttempt(ref);
      return;
    }
    const policies = list.filter((policy) => policy.enabled && inScope(policy, member, ref.topicId));
    if (!policies.length) {
      outage.abandonAttempt(ref);
      return;
    }
    const reason = ref.reason !== undefined ? ref.reason : (failures.resolveAttempt(ref, OWNER_ID)?.reason ?? null);
    const networkUnreachable = ref.networkUnreachable ?? null;
    const approvedSnapshot = active();

    const applyDecision = (decision: PolicyDecision): Promise<void> | void => {
      if (decision.kind === 'aborted') {
        if (stopped || outage.owns(ref.replyId)) return;
        if (active() !== approvedSnapshot && depth < 2) return handlePassiveFailure(ref, depth + 1);
        outage.abandonAttempt(ref);
        return;
      }
      if (decision.kind === 'none') {
        outage.abandonAttempt(ref);
        return;
      }
      const policy = decision.policy;
      const waitPolicy = toWaitPolicy(policy);
      if (waitPolicy) {
        if (networkUnreachable === true) {
          const queued = outage.enqueueWait(ref, waitPolicy);
          if (queued || policy.actions.length === 1) return;
        } else {
          outage.abandonAttempt(ref);
          if (policy.actions.length === 1) return;
        }
      }
      if (!approvedSnapshot || active() !== approvedSnapshot) {
        if (!stopped && active() !== approvedSnapshot && depth < 2) return handlePassiveFailure(ref, depth + 1);
        outage.abandonAttempt(ref);
        return;
      }
      return (async () => {
        try {
          const issue = failures.resolveAttempt(ref, OWNER_ID);
          if (!issue) return;
          let resolved: Resolved;
          try {
            resolved = await resolveWork({ memberId: ref.memberId, topicId: ref.topicId, replyId: ref.replyId, turnId: ref.turnId }, OWNER_ID);
          } catch { return; }
          if (stopped) return;
          if (!resolved.failure) return;
          if (policy.dryRun) {
            await recordDryRun(policy, resolved);
            return;
          }
          if (!policy.actions.some((act) => act.kind === 'notify' || act.kind === 'handoff')) return;
          const prevAttempt = attempts.get(ref.replyId);
          if (prevAttempt?.turnId === ref.turnId) return;
          if ((prevAttempt?.count ?? 0) >= policy.guard.maxAttemptsPerReply) return;
          attempts.set(ref.replyId, { turnId: ref.turnId, count: (prevAttempt?.count ?? 0) + 1 });
          saveAttempts();
          for (const action of policy.actions) {
            if (stopped || active() !== approvedSnapshot || outage.owns(ref.replyId)) return;
            if (action.kind === 'wait_network_retry') continue;
            if (action.kind === 'notify') {
              notices.add({
                key: `recovery-relay:${ref.replyId}`, from: { kind: 'system', id: 'recovery' },
                open: address.message(ref.topicId, ref.replyId),
                text: `异常恢复策略 ${policy.name ?? policy.id}：没有可用动作，请机主处理 ${member.name} 的失败。`,
              });
              record({ at: Date.now(), kind: 'notify', memberId: ref.memberId, topicId: ref.topicId, replyId: ref.replyId, policyId: policy.id, action: 'notify', outcome: '已通知机主' });
              return;
            }
            if (action.kind === 'handoff' && !resolved.bound) {
              try {
                const { to, listed } = await pickMember(resolved, action as Filter, undefined);
                const res = failures.handoffAttempt(ref, to);
                if (!res.handed) continue;
                record({
                  at: Date.now(), kind: 'handoff', memberId: ref.memberId, topicId: ref.topicId, replyId: ref.replyId,
                  policyId: policy.id, action: 'handoff', target: to, candidates: listed, outcome: '已转交',
                });
                return;
              } catch {
                record({
                  at: Date.now(), kind: 'error', memberId: ref.memberId, topicId: ref.topicId, replyId: ref.replyId,
                  policyId: policy.id, action: 'handoff', outcome: '动作未生效',
                });
              }
            }
          }
        } finally {
          if (!stopped) outage.abandonAttempt(ref);
        }
      })();
    };

    const decisionOrPromise = evaluatePolicies(
      policies, member, ref.topicId, reason, networkUnreachable,
      () => !stopped && active() === approvedSnapshot && !outage.owns(ref.replyId),
    );
    if (decisionOrPromise instanceof Promise) {
      return decisionOrPromise.then((decision) => applyDecision(decision));
    }
    return applyDecision(decisionOrPromise);
  }

  return { canTakeOverFailure, hasNetworkPolicy, needsNetworkProbe, decideWait, recordOutageRetry, recoverItem, handlePassiveFailure };
}
