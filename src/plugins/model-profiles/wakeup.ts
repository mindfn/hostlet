import { OWNER_ID, quotaWindowsFor } from 'hostlet/sdk';
import type { Ctx, Member, PluginMember, QuotaWindow, Topic } from 'hostlet/sdk';
import { actionableEvidenceForModel, familiesOverlap, independentConfirmationCount } from './rules.ts';
import {
  MAX_WAKEUP_EVIDENCE, QUOTA_HIGH_PERCENT, WAKEUP_COOLDOWN_MS, WINDOW_MS,
  type Observation, type SourceKind, type StoredProfileRecord, type WakeupState,
} from './types.ts';

type QuotaStatus = 'ok' | 'low' | 'unknown';

export interface WakeupResult {
  woke: { model: string; memberId: string; reason: string; messageId: string }[];
  deferred: string[];
}

export interface WakeupDeps {
  ctx: Ctx;
  topic: Topic;
  notifier: PluginMember;
  state: WakeupState;
  saveState: () => void;
  observations: () => ReadonlyMap<string, Observation>;
  sourceKinds: ReadonlyMap<string, SourceKind>;
  modelProfile: (model: string) => StoredProfileRecord | undefined;
  allModelProfiles: () => StoredProfileRecord[];
  isFamilyBootstrapped: () => boolean;
  resolveMemberModel: (memberId: string, now: number) => { model: string | null };
  preferredBaselineMember?: ReadonlyMap<string, string>;
  isStopped?: () => boolean;
}

async function quotaStatusOf(ctx: Ctx, member: Member): Promise<QuotaStatus> {
  if (!member.adapter) return 'unknown';
  try {
    const entry = ctx.get('entry');
    const windows = await Promise.race([
      entry.invoke('keys.quota', { name: member.adapter, member: member.id }) as Promise<QuotaWindow[]>,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('quota timeout')), 5_000).unref()),
    ]);
    if (!Array.isArray(windows) || !windows.length) return 'unknown';
    const mine = quotaWindowsFor(windows, ctx.when('models')?.effectiveModel(member.id));
    return mine.some((w) => (w.usedPercent ?? 0) >= QUOTA_HIGH_PERCENT) ? 'low' : 'ok';
  } catch {
    return 'unknown';
  }
}

function isBusy(ctx: Ctx, topicId: string, memberId: string): boolean {
  const instances = ctx.get('instances');
  if (instances.list().some((inst) => inst.memberId === memberId && inst.busy)) return true;
  const a2a = ctx.get('a2a');
  return a2a.live(topicId).some((turn) => turn.memberId === memberId);
}

function isUnhealthy(ctx: Ctx, memberId: string): boolean {
  return (ctx.when('memberHealth')?.status(memberId, OWNER_ID).state ?? 'ok') !== 'ok';
}

function formatEvidenceLines(
  items: readonly Observation[],
  opts: { freshIds?: ReadonlySet<string>; domainLabel?: (id: string) => string } = {},
): string {
  return items.map((obs) => {
    const date = new Date(obs.at).toISOString().slice(0, 10);
    const freshTag = opts.freshIds?.has(obs.id) ? '[新] ' : '';
    const dom = obs.domain ? ` · 领域 ${opts.domainLabel ? opts.domainLabel(obs.domain) : obs.domain} (${obs.domain})` : '';
    const judge = obs.judge ? ` · 判断人 ${obs.judge.member}${obs.judge.model ? ` (${obs.judge.model})` : ''}` : '';
    const note = obs.note ? `：${obs.note}` : '';
    const work = obs.workId ? ` · 工作项 ${obs.workId}` : '';
    return `- ${freshTag}\`${obs.id}\` [${date}] ${obs.role}·${obs.kind} (${obs.sign})${dom}${judge}${work}${note} · ${obs.link}`;
  }).join('\n');
}

export async function runWakeupCheck(deps: WakeupDeps, now = Date.now()): Promise<WakeupResult> {
  const { ctx, topic, notifier, state, saveState, observations, sourceKinds, modelProfile, resolveMemberModel } = deps;
  const stopped = () => !!deps.isStopped?.() || !ctx.runtime.has('a2a') || !ctx.runtime.has('topics');
  if (stopped()) return { woke: [], deferred: [] };
  const topics = ctx.get('topics');
  const currentTopic = topics.get(topic.id);
  if (!currentTopic || currentTopic.deletedAt !== null || currentTopic.archivedAt !== null) {
    return { woke: [], deferred: [] };
  }

  const members = ctx.get('members');
  const a2a = ctx.get('a2a');
  const models = ctx.when('models');
  if (!models) return { woke: [], deferred: [] };
  const allObs = [...observations().values()];
  const woke: WakeupResult['woke'] = [];
  const deferred: string[] = [];
  let stateChanged = false;

  // Notices older than the evidence window can no longer be answered, even when nothing new is sent.
  for (const modelState of Object.values(state.models)) {
    if (!modelState.notices) continue;
    for (const [id, item] of Object.entries(modelState.notices)) {
      if (now - item.at > WINDOW_MS) { delete modelState.notices[id]; stateChanged = true; }
    }
    if (!Object.keys(modelState.notices).length) delete modelState.notices;
  }

  // Collect all models that have a reason to wake.
  const triggers = new Map<string, {
    reason: 'evidence' | 'expired' | 'new_model';
    evidence: Observation[];
    totalQualifyingCount?: number;
    freshIds?: Set<string>;
    writableSummary?: string;
  }>();

  // 1. Models with explicit pending reasons (e.g. expired line or deferred new_model).
  //    Deferred 'evidence' triggers are re-validated below against actual writable thresholds to prevent empty wakeups.
  for (const [model, entry] of Object.entries(state.models)) {
    if (!entry.pendingReason) continue;
    if (entry.pendingReason === 'new_model' && modelProfile(model)) {
      delete entry.pendingReason;
      delete entry.pendingEvidenceIds;
      stateChanged = true;
      continue;
    }
    if (entry.pendingReason === 'evidence') continue;
    const ev = (entry.pendingEvidenceIds ?? [])
      .map((id) => observations().get(id))
      .filter((obs): obs is Observation => !!obs);
    triggers.set(model, { reason: entry.pendingReason, evidence: ev });
  }

  // 2. Models whose 14-day cross-family judgment observations actually satisfy writable strengths/cautions thresholds.
  const candidateModels = new Set<string>();
  for (const obs of allObs) {
    if (obs.model && sourceKinds.get(obs.source) === 'judgment' && (obs.sign === '+' || obs.sign === '-')) {
      candidateModels.add(obs.model);
    }
  }
  for (const [model, entry] of Object.entries(state.models)) {
    if (entry.pendingReason === 'evidence') candidateModels.add(model);
  }

  for (const model of candidateModels) {
    const modelState = state.models[model];
    const existingProfile = modelProfile(model);
    const actionable = actionableEvidenceForModel({
      observations: allObs,
      model,
      targetFamilies: models.familiesOf(model),
      familiesOf: (m) => models.familiesOf(m),
      sourceKinds,
      existing: existingProfile,
      reviewedEvidenceIds: modelState?.reviewedEvidenceIds,
      now,
    });
    if (actionable.shouldWake) {
      const hints: string[] = [];
      if (actionable.batchStrengthRoles.length) hints.push(`「擅长」（角色：${actionable.batchStrengthRoles.join('、')}）`);
      if (actionable.batchCautionRoles.length) hints.push(`「注意」（角色：${actionable.batchCautionRoles.join('、')}）`);
      const existingTrigger = triggers.get(model);
      if (!existingTrigger || existingTrigger.reason === 'new_model') {
        triggers.set(model, {
          reason: 'evidence',
          evidence: actionable.displayEvidence,
          totalQualifyingCount: actionable.qualifying.length,
          freshIds: new Set(actionable.fresh.map((o) => o.id)),
          writableSummary: hints.join('、'),
        });
      } else if (!existingTrigger.evidence.length) {
        existingTrigger.evidence = actionable.displayEvidence;
        existingTrigger.totalQualifyingCount = actionable.qualifying.length;
        existingTrigger.freshIds = new Set(actionable.fresh.map((o) => o.id));
      }
    } else if (modelState?.pendingReason === 'evidence') {
      delete modelState.pendingReason;
      delete modelState.pendingEvidenceIds;
      stateChanged = true;
    }
  }

  const pendingFamilyRecords = deps.allModelProfiles().filter((record) => !!record.pendingFamilies);
  if (!triggers.size && !pendingFamilyRecords.length) {
    if (stateChanged) saveState();
    return { woke, deferred };
  }

  // Cache quota checks per pass.
  const quotaCache = new Map<string, QuotaStatus>();
  const getQuota = async (member: Member): Promise<QuotaStatus> => {
    let q = quotaCache.get(member.id);
    if (!q) {
      q = await quotaStatusOf(ctx, member);
      quotaCache.set(member.id, q);
    }
    return q;
  };

  // Track members woken in this pass so we don't wake the same member twice in one pass.
  const wokenThisPass = new Set<string>();

  const eligibleAgents = members.list().filter(
    (m) => m.kind === 'agent' && m.enabled && a2a.worksIn(topic.id, m.id),
  );

  // Wake independent verifiers for pending model family tags first.
  const bootstrapped = deps.isFamilyBootstrapped();
  for (const record of pendingFamilyRecords) {
    if (stopped()) break;
    const pending = record.pendingFamilies;
    if (!pending) continue;
    const model = record.key;
    const confirmedCount = independentConfirmationCount(pending.confirmers, bootstrapped);
    const stage = `${pending.families.join(',')}:${confirmedCount}`;
    const modelState = state.models[model] ?? (state.models[model] = {});
    if (
      modelState.lastFamilyWokeStage === stage
      && modelState.lastFamilyWokeAt !== undefined
      && now - modelState.lastFamilyWokeAt < WAKEUP_COOLDOWN_MS
    ) {
      deferred.push(model);
      continue;
    }

    const existingFamilies = models.familiesOf(model);
    const ranked: { member: Member; quota: QuotaStatus; lastWoke: number }[] = [];
    for (const m of eligibleAgents) {
      if (stopped()) break;
      if (wokenThisPass.has(m.id)) continue;
      if (isBusy(ctx, topic.id, m.id) || isUnhealthy(ctx, m.id)) continue;
      const resolved = resolveMemberModel(m.id, now);
      if (!resolved.model || resolved.model.trim().toLowerCase() === model.trim().toLowerCase()) continue;
      const candidateModel = resolved.model.trim().toLowerCase();
      const candidateFamilies = models.familiesOf(resolved.model);
      if (bootstrapped && !candidateFamilies.length) continue;
      if (familiesOverlap(candidateFamilies, pending.families) || familiesOverlap(candidateFamilies, existingFamilies)) continue;
      if (pending.confirmers.some((c) => {
        if (c.member === m.id) return true;
        if (bootstrapped) return familiesOverlap(c.families, candidateFamilies);
        const priorModel = c.model?.trim().toLowerCase();
        if (priorModel && priorModel === candidateModel) return true;
        return candidateFamilies.length > 0 && c.families.length > 0 && familiesOverlap(c.families, candidateFamilies);
      })) continue;
      const quota = await getQuota(m);
      if (stopped()) break;
      if (quota === 'low') continue;
      ranked.push({ member: m, quota, lastWoke: state.memberLastWokeAt[m.id] ?? 0 });
    }
    if (stopped()) break;
    ranked.sort((a, b) =>
      Number(b.quota === 'ok') - Number(a.quota === 'ok')
      || a.lastWoke - b.lastWoke,
    );
    const chosen = ranked[0]?.member;
    if (!chosen) {
      deferred.push(model);
      continue;
    }

    const content = [
      `模型 \`${model}\` 有待确认的系列标签：\`${pending.families.join(' + ')}\`（当前已获 ${confirmedCount}/2 位独立成员确认）。`,
      '',
      `请核对模型名称与公开资料后调用 \`profiles.write\`（\`model: "${model}"\`，\`baseVersion: ${record.version}\`，\`families: ${JSON.stringify(pending.families)}\`；若判断实际所属系列不同，请直接填写更正后的 \`families\`）。`,
    ].join('\n');
    const { message } = notifier.send({
      topicId: topic.id,
      targets: [chosen.id],
      content,
    });
    wokenThisPass.add(chosen.id);
    modelState.lastFamilyWokeAt = now;
    modelState.lastFamilyWokeStage = stage;
    state.memberLastWokeAt[chosen.id] = now;
    stateChanged = true;
    woke.push({ model, memberId: chosen.id, reason: 'family', messageId: message.id });
  }

  for (const [model, trigger] of triggers) {
    if (stopped()) break;
    const modelState = state.models[model] ?? (state.models[model] = {});
    if (modelState.lastWokeAt !== undefined && now - modelState.lastWokeAt < WAKEUP_COOLDOWN_MS) {
      modelState.pendingReason = trigger.reason;
      modelState.pendingEvidenceIds = trigger.evidence.map((e) => e.id);
      stateChanged = true;
      deferred.push(model);
      continue;
    }

    let chosen: Member | undefined;

    if (trigger.reason === 'new_model') {
      // Trigger 3: wake an idle member currently using this model to write a baseline self-description.
      const preferredId = deps.preferredBaselineMember?.get(model);
      const users = eligibleAgents.filter((m) => {
        if (wokenThisPass.has(m.id)) return false;
        if (isBusy(ctx, topic.id, m.id) || isUnhealthy(ctx, m.id)) return false;
        const resolved = resolveMemberModel(m.id, now);
        return resolved.model === model || m.id === preferredId;
      });
      const ranked: { member: Member; quota: QuotaStatus; lastWoke: number; preferred: boolean }[] = [];
      for (const m of users) {
        if (stopped()) break;
        const quota = await getQuota(m);
        if (stopped()) break;
        if (quota === 'low') continue;
        ranked.push({
          member: m,
          quota,
          lastWoke: state.memberLastWokeAt[m.id] ?? 0,
          preferred: m.id === preferredId,
        });
      }
      if (stopped()) break;
      ranked.sort((a, b) =>
        Number(b.preferred) - Number(a.preferred)
        || Number(b.quota === 'ok') - Number(a.quota === 'ok')
        || a.lastWoke - b.lastWoke,
      );
      chosen = ranked[0]?.member;
    } else {
      // Trigger 1 & 2: MUST be a cross-family idle member; never fall back to same-family.
      const targetFamilies = models.familiesOf(model);
      if (targetFamilies.length) {
        const ranked: { member: Member; quota: QuotaStatus; lastWoke: number }[] = [];
        for (const m of eligibleAgents) {
          if (stopped()) break;
          if (wokenThisPass.has(m.id)) continue;
          if (isBusy(ctx, topic.id, m.id) || isUnhealthy(ctx, m.id)) continue;
          const resolved = resolveMemberModel(m.id, now);
          const candidateFamilies = models.familiesOf(resolved.model);
          if (!candidateFamilies.length || familiesOverlap(candidateFamilies, targetFamilies)) continue;
          const quota = await getQuota(m);
          if (stopped()) break;
          if (quota === 'low') continue;
          ranked.push({ member: m, quota, lastWoke: state.memberLastWokeAt[m.id] ?? 0 });
        }
        if (stopped()) break;
        // Known sufficient quota ranks ahead of unknown quota; least recently woken rotates first.
        ranked.sort((a, b) =>
          Number(b.quota === 'ok') - Number(a.quota === 'ok')
          || a.lastWoke - b.lastWoke,
        );
        chosen = ranked[0]?.member;
      }
    }

    if (stopped()) break;

    if (!chosen) {
      modelState.pendingReason = trigger.reason;
      modelState.pendingEvidenceIds = trigger.evidence.map((e) => e.id);
      stateChanged = true;
      deferred.push(model);
      continue;
    }

    const existing = modelProfile(model);
    const baseVersion = existing?.version ?? 0;
    let content: string;
    if (trigger.reason === 'new_model') {
      const knownFamilies = models.familiesOf(model);
      content = [
        `模型 \`${model}\` 刚在回合记录中出现，尚无模型画像${knownFamilies.length ? '' : '（尚未标记所属系列）'}。`,
        '',
        knownFamilies.length
          ? `请按公开模型资料调用 \`profiles.write\` 写一份简短的基础画像，放到 \`lines.review\`（作为自述，总正文不超过 200 字，\`baseVersion: ${baseVersion}\`）。`
          : `请按公开模型资料调用 \`profiles.write\` 写一份简短的基础画像，放到 \`lines.review\`（作为自述，总正文不超过 200 字，\`baseVersion: ${baseVersion}\`），并同时传入 \`families\` 标明所属模型系列（复合模型填多个，如 \`["anthropic", "cognition"]\`；非机主提交后将由 2 位独立成员核对确认生效）。`,
      ].join('\n');
    } else if (trigger.reason === 'expired') {
      content = [
        `模型 \`${model}\` 的画像中有结论因最新证据超过 14 天被自动降级到「待复核」。`,
        '',
        `请审阅近期证据后调用 \`profiles.write\`（\`model: "${model}"\`，\`baseVersion: ${baseVersion}\`，\`notice\` 填本条消息编号）补上有效证据或删掉过时结论。`,
        ...(trigger.evidence.length ? ['', '近期观察：', formatEvidenceLines(trigger.evidence.slice(0, MAX_WAKEUP_EVIDENCE), { domainLabel: (id) => topics.get(id)?.title ?? id })] : []),
      ].join('\n');
    } else {
      const freshCount = trigger.freshIds?.size ?? trigger.evidence.length;
      const totalCount = trigger.totalQualifyingCount ?? trigger.evidence.length;
      const shownCount = trigger.evidence.length;
      const capNote = totalCount > shownCount ? `，以下展示 ${shownCount} 条并已保留达标所需的跨系列证据组合` : '';
      const summary = trigger.writableSummary ? `已满足可写入门槛：${trigger.writableSummary}` : '已满足跨系列可写入门槛';
      content = [
        `模型 \`${model}\` 近 14 天共有 ${totalCount} 条跨系列判断观察（含 ${freshCount} 条未审新观察${capNote}），${summary}。`,
        '',
        formatEvidenceLines(trigger.evidence, {
          freshIds: trigger.freshIds,
          domainLabel: (id) => topics.get(id)?.title ?? id,
        }),
        '',
        `请调用 \`profiles.write\`（\`model: "${model}"\`，\`baseVersion: ${baseVersion}\`，\`notice\` 填本条消息编号，写回后本条列出的观察记为已审）修订「擅长」「注意」（「擅长」写跨领域通用优势时可省略 \`domain\`，写特定领域优势时填对应主题编号；不要加入无证据支撑的结论）。`,
      ].join('\n');
    }

    const { message } = notifier.send({
      topicId: topic.id,
      targets: [chosen.id],
      content,
    });
    wokenThisPass.add(chosen.id);
    modelState.lastWokeAt = now;
    delete modelState.pendingReason;
    delete modelState.pendingEvidenceIds;
    if (trigger.reason === 'new_model') modelState.baselineRequested = true;
    else {
      // Every notice that asks for its ID can be answered by it; the answer settles exactly what it showed.
      const notices = modelState.notices ?? (modelState.notices = {});
      notices[message.id] = { member: chosen.id, at: now, ids: trigger.evidence.map((e) => e.id) };
    }
    state.memberLastWokeAt[chosen.id] = now;
    stateChanged = true;
    woke.push({ model, memberId: chosen.id, reason: trigger.reason, messageId: message.id });
  }

  if (stateChanged) saveState();
  return { woke, deferred };
}
