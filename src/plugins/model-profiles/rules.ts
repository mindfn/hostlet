import { ArgsError, HttpError, OWNER_ID } from 'hostlet/sdk';
import {
  MAX_BODY_CHARS, MAX_LINES, MAX_WAKEUP_EVIDENCE, ROLES, WAKEUP_THRESHOLD, WINDOW_DAYS, WINDOW_MS,
  type FamilyConfirmer, type MeasuredStats, type Observation, type PendingFamilies,
  type ProfileLine, type ProfileLines, type ProfileRole, type SourceKind, type StoredProfileRecord,
} from './types.ts';

const ROLE_SET = new Set<string>(ROLES);
// Any link, external or into the host: Markdown links, bare URLs, #chat-/#plans/ addresses and res: resources.
const URL_RE = /https?:\/\/|\]\(|#(?:chat|plans)-?\/?[\w-]|\bres:/i;
const MAX_REASON_CHARS = 12;
const FAMILY_TAG_RE = /^[a-z0-9][a-z0-9._-]{0,31}$/;
const MAX_FAMILY_TAGS = 8;

export function familiesOverlap(a: readonly string[], b: readonly string[]): boolean {
  return a.some((item) => b.includes(item));
}

export function sameStringArray(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  const left = a ?? [];
  const right = b ?? [];
  return left.length === right.length && left.every((item, idx) => item === right[idx]);
}

function uniqueSorted(items: readonly string[]): string[] {
  return [...new Set(items)].sort();
}

export function normalizeFamilyTags(raw: readonly string[]): string[] {
  if (!Array.isArray(raw) || !raw.length) {
    throw new ArgsError('families 必须是非空数组');
  }
  if (raw.length > MAX_FAMILY_TAGS) {
    throw new ArgsError(`families 最多包含 ${MAX_FAMILY_TAGS} 个系列标签`);
  }
  const normalized: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') throw new ArgsError('families 中的系列标签必须是字符串');
    const tag = item.trim().toLowerCase();
    if (!FAMILY_TAG_RE.test(tag)) {
      throw new ArgsError(`无效的系列标签：${item}（须为小写字母或数字开头的 1-32 位标识，可含 . _ -）`);
    }
    normalized.push(tag);
  }
  return uniqueSorted(normalized);
}

/** Whether the host already has at least two models with mutually disjoint verified families. */
export function hasVerifiedFamilyBootstrap(verifiedByModel: ReadonlyMap<string, readonly string[]>): boolean {
  const sets = [...verifiedByModel.values()].filter((f) => f.length > 0);
  for (let i = 0; i < sets.length; i++) {
    for (let j = i + 1; j < sets.length; j++) {
      if (!familiesOverlap(sets[i]!, sets[j]!)) return true;
    }
  }
  return false;
}

export function hasTwoIndependentConfirmers(
  confirmers: readonly FamilyConfirmer[],
  bootstrapped = true,
): boolean {
  for (let i = 0; i < confirmers.length; i++) {
    for (let j = i + 1; j < confirmers.length; j++) {
      const first = confirmers[i]!;
      const second = confirmers[j]!;
      if (first.member === second.member) continue;
      if (bootstrapped) {
        if (
          first.families.length > 0
          && second.families.length > 0
          && !familiesOverlap(first.families, second.families)
        ) {
          return true;
        }
      } else {
        const firstModel = first.model?.trim().toLowerCase();
        const secondModel = second.model?.trim().toLowerCase();
        if (!firstModel || !secondModel || firstModel === secondModel) continue;
        if (first.families.length > 0 && second.families.length > 0 && familiesOverlap(first.families, second.families)) {
          continue;
        }
        return true;
      }
    }
  }
  return false;
}

export function independentConfirmationCount(
  confirmers: readonly FamilyConfirmer[],
  bootstrapped = true,
): number {
  if (!confirmers.length) return 0;
  if (hasTwoIndependentConfirmers(confirmers, bootstrapped)) return 2;
  if (bootstrapped) return confirmers.some((c) => c.families.length > 0) ? 1 : 0;
  return confirmers.some((c) => !!c.model?.trim()) ? 1 : 0;
}

export interface FamilyTagValidationContext {
  key: string;
  inputFamilies: readonly string[] | undefined;
  current: StoredProfileRecord | undefined;
  bootstrapped: boolean;
  familiesOf: (model: string | null | undefined) => string[];
  callerId: string;
  callerModel: string | null;
  now: number;
}

export interface FamilyTagResult {
  verifiedFamilies?: string[];
  pendingFamilies?: PendingFamilies;
}

export function validateFamilyTagUpdate(ctx: FamilyTagValidationContext): FamilyTagResult {
  const { key, inputFamilies, current, bootstrapped, familiesOf, callerId, callerModel, now } = ctx;
  const currentVerified = current?.verifiedFamilies?.length ? uniqueSorted(current.verifiedFamilies) : [];
  const preserveCurrent = (): FamilyTagResult => ({
    ...(currentVerified.length ? { verifiedFamilies: [...currentVerified] } : {}),
    ...(current?.pendingFamilies ? { pendingFamilies: structuredClone(current.pendingFamilies) } : {}),
  });

  if (inputFamilies === undefined) {
    return preserveCurrent();
  }

  const nextFamilies = normalizeFamilyTags(inputFamilies);

  if (callerId === OWNER_ID) {
    return { verifiedFamilies: nextFamilies };
  }

  if (sameStringArray(nextFamilies, currentVerified)) {
    return preserveCurrent();
  }

  const callerFamilies = familiesOf(callerModel);
  const isSelfModel = !!callerModel && callerModel.trim().toLowerCase() === key.trim().toLowerCase();
  const isEligibleVerifier = !!callerModel
    && !isSelfModel
    && !familiesOverlap(callerFamilies, nextFamilies)
    && !familiesOverlap(callerFamilies, currentVerified)
    && (!bootstrapped || callerFamilies.length > 0);

  if (!isEligibleVerifier) {
    if (currentVerified.length > 0) {
      throw new ArgsError('不能自己修改所属系列：调用者模型系列未知或与目标模型系列重叠，须由无关的跨系列成员或机主修订');
    }
    if (current?.pendingFamilies && current.pendingFamilies.confirmers.length > 0) {
      if (sameStringArray(current.pendingFamilies.families, nextFamilies)) {
        return { pendingFamilies: structuredClone(current.pendingFamilies) };
      }
      throw new ArgsError('已有独立成员提交了待确认的系列标签，不能由同模型或同系列成员覆盖');
    }
    return {
      pendingFamilies: {
        families: nextFamilies,
        proposedBy: callerId,
        updatedAt: now,
        confirmers: [],
      },
    };
  }

  const confirmer: FamilyConfirmer = {
    member: callerId,
    model: callerModel,
    families: [...callerFamilies],
    at: now,
  };

  if (current?.pendingFamilies && sameStringArray(current.pendingFamilies.families, nextFamilies)) {
    const merged = [
      ...current.pendingFamilies.confirmers.filter((one) => one.member !== callerId),
      confirmer,
    ];
    if (hasTwoIndependentConfirmers(merged, bootstrapped)) {
      return { verifiedFamilies: nextFamilies };
    }
    return {
      ...(currentVerified.length ? { verifiedFamilies: [...currentVerified] } : {}),
      pendingFamilies: {
        families: nextFamilies,
        proposedBy: current.pendingFamilies.proposedBy,
        updatedAt: now,
        confirmers: merged,
      },
    };
  }

  return {
    ...(currentVerified.length ? { verifiedFamilies: [...currentVerified] } : {}),
    pendingFamilies: {
      families: nextFamilies,
      proposedBy: callerId,
      updatedAt: now,
      confirmers: [confirmer],
    },
  };
}

export function emptyLines(): ProfileLines {
  return { strengths: [], cautions: [], review: [] };
}

export function bodyCharCount(lines: ProfileLines): number {
  const all = [...lines.strengths, ...lines.cautions, ...lines.review];
  return all.reduce((sum, line) => sum + Array.from(line.text.trim()).length, 0);
}

export function computeMeasured(
  observations: readonly Observation[],
  key: string,
  kind: 'model' | 'client',
  now: number,
): MeasuredStats {
  const cutoff = now - WINDOW_MS;
  const relevant = observations.filter((obs) => obs.at >= cutoff && (kind === 'model' ? obs.model === key : obs.client === key));

  const turns = relevant.filter((obs) => obs.source === 'turn');
  const mismatches = relevant.filter((obs) => obs.source === 'mismatch');
  const plans = relevant.filter((obs) => obs.source === 'plan');
  const reviews = relevant.filter((obs) => obs.source === 'review');

  const stats: MeasuredStats = { windowDays: WINDOW_DAYS, computedAt: now };

  if (turns.length || (kind === 'client' && mismatches.length)) {
    let completed = 0;
    let failed = 0;
    let canceled = 0;
    const failuresByClass: Record<string, number> = {};
    const replyCounts = new Map<string, number>();
    let durationSum = 0;
    let durationCount = 0;

    for (const obs of turns) {
      const status = obs.meta?.status ?? obs.kind;
      if (status === 'completed') completed++;
      else if (status === 'canceled') canceled++;
      else {
        failed++;
        const cls = obs.kind || 'failed';
        failuresByClass[cls] = (failuresByClass[cls] ?? 0) + 1;
      }
      if (obs.meta?.replyId) {
        replyCounts.set(obs.meta.replyId, (replyCounts.get(obs.meta.replyId) ?? 0) + 1);
      }
      if (typeof obs.meta?.durationMs === 'number' && Number.isFinite(obs.meta.durationMs)) {
        durationSum += obs.meta.durationMs;
        durationCount++;
      }
    }

    let inPlaceRetries = 0;
    for (const count of replyCounts.values()) {
      if (count > 1) inPlaceRetries += count - 1;
    }

    stats.turns = {
      total: turns.length,
      completed,
      failed,
      canceled,
      failuresByClass,
      inPlaceRetries,
      avgDurationMs: durationCount ? Math.round(durationSum / durationCount) : null,
      ...(kind === 'client' && mismatches.length ? { modelMismatches: mismatches.length } : {}),
    };
  }

  if (reviews.length) {
    let submitted = 0;
    let firstPassApproved = 0;
    let reviewerTestsPassed = 0;
    for (const obs of reviews) {
      if (obs.meta?.submitted) submitted++;
      if (obs.meta?.firstPassApproved) firstPassApproved++;
      if (obs.meta?.reviewerTestsPassed) reviewerTestsPassed++;
    }
    if (submitted || firstPassApproved || reviewerTestsPassed) {
      stats.review = { submitted, firstPassApproved, reviewerTestsPassed };
    }
  }

  if (plans.length) {
    let reassigned = 0;
    let dropped = 0;
    let waitSum = 0;
    let waitCount = 0;
    for (const obs of plans) {
      if (obs.kind === 'reassigned') reassigned++;
      else if (obs.kind === 'dropped') dropped++;
      else if (typeof obs.meta?.waitMs === 'number' && Number.isFinite(obs.meta.waitMs)) {
        waitSum += obs.meta.waitMs;
        waitCount++;
      }
    }
    if (reassigned || dropped || waitCount) {
      stats.plans = {
        reassigned,
        dropped,
        avgWaitMs: waitCount ? Math.round(waitSum / waitCount) : null,
        waitCount,
      };
    }
  }

  return stats;
}

function normalizeLine(raw: ProfileLine, section: string, index: number): ProfileLine {
  const text = typeof raw.text === 'string' ? raw.text.trim() : '';
  if (!text) throw new ArgsError(`${section}第 ${index + 1} 行正文不能为空`);
  const evidence = Array.isArray(raw.evidence)
    ? [...new Set(raw.evidence.map((id) => String(id).trim()).filter(Boolean))]
    : [];
  const role = raw.role !== undefined ? String(raw.role).trim() as ProfileRole : undefined;
  if (role !== undefined && !ROLE_SET.has(role)) {
    throw new ArgsError(`${section}第 ${index + 1} 行的角色无效：${raw.role}`);
  }
  const domain = typeof raw.domain === 'string' && raw.domain.trim() ? raw.domain.trim() : undefined;
  return {
    text,
    ...(role ? { role } : {}),
    ...(domain ? { domain } : {}),
    evidence,
    ...(raw.selfDescribed ? { selfDescribed: true } : {}),
    ...(typeof raw.expiredAt === 'number' ? { expiredAt: raw.expiredAt } : {}),
    ...(typeof raw.reason === 'string' && raw.reason.trim() ? { reason: raw.reason.trim() } : {}),
  };
}

function sameProfileLine(x: ProfileLine, y: ProfileLine): boolean {
  if (x.text.trim() !== y.text.trim()) return false;
  if ((x.role ?? undefined) !== (y.role ?? undefined)) return false;
  if ((x.domain ?? undefined) !== (y.domain ?? undefined)) return false;
  const xe = [...new Set(x.evidence)].sort();
  const ye = [...new Set(y.evidence)].sort();
  return xe.length === ye.length && !xe.some((id, idx) => id !== ye[idx]);
}

function sameProfileLines(a: readonly ProfileLine[], b: readonly ProfileLine[]): boolean {
  return a.length === b.length && a.every((line, i) => sameProfileLine(line, b[i]!));
}

/** Confirmed post-merge fix observation from an approved, non-revoked review card (`fixes.missed: true`). */
export function isConfirmedMissedFix(obs: Observation): boolean {
  return obs.source === 'review' && obs.role === '复核' && obs.kind === '漏检' && obs.sign === '-';
}

/**
 * Single source of truth for whether an observation qualifies for cross-family threshold counting
 * within the active 14-day window (`obs.at >= cutoff`).
 */
export function isQualifyingCrossFamilyObservation(
  obs: Observation,
  params: {
    model: string;
    targetFamilies: readonly string[];
    familiesOf: (model: string | null | undefined) => string[];
    sourceKinds: ReadonlyMap<string, SourceKind>;
    cutoff: number;
  },
): boolean {
  const { model, targetFamilies, familiesOf, sourceKinds, cutoff } = params;
  if (!targetFamilies.length) return false;
  if (obs.model !== model || obs.at < cutoff) return false;
  if (sourceKinds.get(obs.source) !== 'judgment') return false;
  if (obs.sign !== '+' && obs.sign !== '-') return false;
  if (!obs.workId || !obs.judge?.model) return false;
  const judgeFamilies = familiesOf(obs.judge.model);
  return judgeFamilies.length > 0 && !familiesOverlap(judgeFamilies, targetFamilies);
}

/**
 * Finds a 2-observation witness from a newest-first list of qualifying observations with
 * 2 distinct workIds and 2 distinct judges. Exists iff distinct works >= 2 and distinct judges >= 2.
 */
export function findPairWitness(group: readonly Observation[]): [Observation, Observation] | null {
  if (group.length < 2) return null;
  const first = group[0]!;
  for (let i = 1; i < group.length; i++) {
    const candidate = group[i]!;
    if (candidate.workId !== first.workId && candidate.judge!.member !== first.judge!.member) {
      return [first, candidate];
    }
  }
  const diffWork = group.find((o) => o.workId !== first.workId);
  const diffJudge = group.find((o) => o.judge!.member !== first.judge!.member);
  if (diffWork && diffJudge) return [diffWork, diffJudge];
  return null;
}

export interface EvidenceGroupEvaluation {
  ok: boolean;
  baseOk: boolean;
  qualified: Observation[];
  witness: [Observation, Observation] | null;
  worksCount: number;
  judgesCount: number;
  missedOnlyRequired?: boolean;
  missedWorksCount?: number;
  missedJudgesCount?: number;
}

/**
 * Shared threshold evaluator used by both `validateProfileWrite` and `actionableEvidenceForModel`.
 * Only observations within `[cutoff, now]` participate in cross-family work/judge counting.
 * For `cautions` on role `复核` citing any `漏检` observation, at least 2 distinct confirmed
 * post-merge fix review observations (`source: 'review'`) and 2 distinct cross-family judges are required.
 */
export function evaluateEvidenceGroup(
  list: readonly Observation[],
  params: {
    section: 'strengths' | 'cautions';
    role: ProfileRole;
    model: string;
    targetFamilies: readonly string[];
    familiesOf: (model: string | null | undefined) => string[];
    sourceKinds: ReadonlyMap<string, SourceKind>;
    cutoff: number;
  },
): EvidenceGroupEvaluation {
  const qualified = list
    .filter((obs) => isQualifyingCrossFamilyObservation(obs, params))
    .sort((a, b) => b.at - a.at || b.id.localeCompare(a.id));

  const worksCount = new Set(qualified.map((o) => o.workId!)).size;
  const judgesCount = new Set(qualified.map((o) => o.judge!.member)).size;
  const baseWitness = findPairWitness(qualified);
  const baseOk = baseWitness !== null;

  if (params.section === 'cautions' && params.role === '复核' && list.some((obs) => obs.kind === '漏检')) {
    const confirmedMissed = qualified.filter(isConfirmedMissedFix);
    const missedWorksCount = new Set(confirmedMissed.map((o) => o.workId!)).size;
    const missedJudgesCount = new Set(confirmedMissed.map((o) => o.judge!.member)).size;
    const missedWitness = findPairWitness(confirmedMissed);
    return {
      ok: baseOk && missedWitness !== null,
      baseOk,
      qualified,
      witness: missedWitness,
      worksCount,
      judgesCount,
      missedOnlyRequired: true,
      missedWorksCount,
      missedJudgesCount,
    };
  }

  return {
    ok: baseOk,
    baseOk,
    qualified,
    witness: baseWitness,
    worksCount,
    judgesCount,
  };
}

/**
 * Selects up to `limit` newest-first observations for wakeup notifications while guaranteeing
 * that every required witness observation needed to satisfy the advertised write threshold is kept.
 */
export function selectDisplayEvidence(
  qualifying: readonly Observation[],
  requiredIds: ReadonlySet<string>,
  limit = MAX_WAKEUP_EVIDENCE,
  isUnreviewed: (obs: Observation) => boolean = () => true,
): Observation[] {
  if (qualifying.length <= limit) return [...qualifying];
  const required = qualifying.filter((o) => requiredIds.has(o.id));
  const fillLimit = Math.max(0, limit - required.length);
  // Spare slots go to unreviewed observations first, so a backlog is seen before it expires.
  const others = qualifying.filter((o) => !requiredIds.has(o.id));
  const rest = [...others.filter(isUnreviewed), ...others.filter((o) => !isUnreviewed(o))].slice(0, fillLimit);
  return [...required, ...rest].sort((a, b) => b.at - a.at || b.id.localeCompare(a.id));
}

export interface WriteValidationContext {
  kind: 'model' | 'client';
  key: string;
  lines: ProfileLines;
  baseVersion: number;
  current: StoredProfileRecord | undefined;
  observations: ReadonlyMap<string, Observation>;
  sourceKinds: ReadonlyMap<string, SourceKind>;
  familiesOf: (model: string | null | undefined) => string[];
  callerId: string;
  callerModel: string | null;
  now: number;
  /** A labels-only write: check the version and keep the three sections exactly as stored. */
  keepLines?: boolean;
}

export function validateProfileWrite(ctx: WriteValidationContext): ProfileLines {
  const { kind, key, baseVersion, current, observations, sourceKinds, familiesOf, callerId, callerModel, now } = ctx;

  if (!Number.isInteger(baseVersion) || baseVersion < 0) {
    throw new ArgsError('baseVersion 必须是非负整数');
  }
  const expectedVersion = current?.version ?? 0;
  if (baseVersion !== expectedVersion) {
    throw new HttpError(409, `版本冲突：当前版本为 ${expectedVersion}，传入的 baseVersion 为 ${baseVersion}`);
  }
  if (ctx.keepLines) return structuredClone(current?.lines ?? emptyLines());

  // A conclusion written into 擅长/注意 is confirmed now: any earlier expiry mark does not come with it.
  const confirmed = (line: ProfileLine): ProfileLine => { const { expiredAt: _old, ...rest } = line; return rest; };
  const strengths = (ctx.lines.strengths ?? []).map((line, i) => confirmed(normalizeLine(line, '擅长', i)));
  const cautions = (ctx.lines.cautions ?? []).map((line, i) => confirmed(normalizeLine(line, '注意', i)));
  // A line written back exactly as a stored demoted line is that line: it keeps its expiry mark, tag and evidence.
  // Each stored demoted line can be carried back once, as is; an edited reason makes it a line written now.
  const unclaimed = (current?.lines.review ?? []).filter((prior) => prior.expiredAt !== undefined);
  const carried = new Set<ProfileLine>();
  const review: ProfileLine[] = (ctx.lines.review ?? []).map((line, i) => {
    const normalized = normalizeLine(line, '待复核', i);
    const at = unclaimed.findIndex((item) => sameProfileLine(normalized, item)
      && (normalized.reason === undefined || normalized.reason === item.reason));
    if (at >= 0) {
      const kept = structuredClone(unclaimed.splice(at, 1)[0]!);
      carried.add(kept);
      return kept;
    }
    return confirmed(normalized);
  });

  if (strengths.length > MAX_LINES) {
    throw new ArgsError(`「擅长」最多 ${MAX_LINES} 行，当前有 ${strengths.length} 行`);
  }
  if (cautions.length > MAX_LINES) {
    throw new ArgsError(`「注意」最多 ${MAX_LINES} 行，当前有 ${cautions.length} 行`);
  }
  // 待复核 holds conclusions awaiting cross-family confirmation and a line or two of self-description;
  // not notes on why something was left out, nor copied specs, prices, scores or links. Lines the expiry
  // check demoted keep their evidence and do not count, so demotion never blocks the next write.
  const written = review.filter((line) => !carried.has(line));
  if (written.length > MAX_LINES) {
    throw new ArgsError(`「待复核」最多 ${MAX_LINES} 行（不含过期降级的行），当前有 ${written.length} 行：只留待跨系列确认的结论和一两句模型定位`);
  }
  written.forEach((line, i) => {
    if (URL_RE.test(line.text) || (line.reason && URL_RE.test(line.reason))) {
      throw new ArgsError(`「待复核」第 ${i + 1} 行不要放链接：资料来源写进观察记录，画像只写结论`);
    }
    if (line.reason && [...line.reason].length > MAX_REASON_CHARS) {
      throw new ArgsError(`「待复核」第 ${i + 1} 行的 reason 最多 ${MAX_REASON_CHARS} 字，只写短标签（如「仅 1 位判断人」）`);
    }
  });

  const normalized: ProfileLines = { strengths, cautions, review };
  const totalChars = bodyCharCount(normalized);
  if (totalChars > MAX_BODY_CHARS) {
    throw new ArgsError(`画像正文（不含证据编号）不能超过 ${MAX_BODY_CHARS} 字，当前 ${totalChars} 字`);
  }

  if (kind === 'model') {
    const targetFamilies = familiesOf(key);
    const callerFamilies = familiesOf(callerModel);
    const existingStrengths = current?.lines.strengths ?? [];
    const existingCautions = current?.lines.cautions ?? [];
    const sameFamilyCaller = callerId !== OWNER_ID && (
      (!!callerModel && callerModel.trim().toLowerCase() === key.trim().toLowerCase())
      || familiesOverlap(callerFamilies, targetFamilies)
    );
    const unknownFamilyCaller = callerId !== OWNER_ID && !sameFamilyCaller && (!callerFamilies.length || !targetFamilies.length);

    if (sameFamilyCaller || unknownFamilyCaller) {
      const unchanged = sameProfileLines(strengths, existingStrengths) && sameProfileLines(cautions, existingCautions);
      if (!unchanged) {
        throw new ArgsError(
          sameFamilyCaller
            ? '不能自己评自己：调用者当前模型与目标模型同系列，不能修改或清空「擅长」「注意」，只能写进「待复核」并标「自述」'
            : '无法核实跨系列：调用者当前模型或目标模型系列未知，不能修改或清空「擅长」「注意」，只能改「待复核」',
        );
      }
      const existingReview = current?.lines.review ?? [];
      const nextReview = sameFamilyCaller
        ? review.map((line) => {
          if (carried.has(line)) return line;
          const prior = existingReview.find((item) => item.expiredAt === undefined && sameProfileLine(line, item)
            && (line.reason === undefined || line.reason === item.reason));
          if (prior) return { ...prior, evidence: [...prior.evidence] };
          return { ...line, selfDescribed: true, reason: line.reason || '自述' };
        })
        : review;
      return {
        strengths: existingStrengths.map((line) => ({ ...line, evidence: [...line.evidence] })),
        cautions: existingCautions.map((line) => ({ ...line, evidence: [...line.evidence] })),
        review: nextReview,
      };
    }

    const resolveModelEvidence = (line: ProfileLine, section: string, index: number): Observation[] => {
      if (!line.role) {
        throw new ArgsError(`「${section}」第 ${index + 1} 行必须标明角色`);
      }
      if (!line.evidence.length) {
        throw new ArgsError(`「${section}」第 ${index + 1} 行必须引用观察记录编号`);
      }
      const list: Observation[] = [];
      let latestAt = 0;
      for (const id of line.evidence) {
        const obs = observations.get(id);
        if (!obs) throw new ArgsError(`「${section}」第 ${index + 1} 行引用了不存在的观察记录：${id}`);
        if (obs.model !== key) {
          throw new ArgsError(`「${section}」第 ${index + 1} 行的证据 ${id} 不属于模型 ${key}`);
        }
        const sourceKind = sourceKinds.get(obs.source);
        if (sourceKind !== 'judgment') {
          throw new ArgsError(`「${section}」只认判断类观察，拒绝引用事实类证据：${id}（来源 ${obs.source}）`);
        }
        if (obs.at > latestAt) latestAt = obs.at;
        list.push(obs);
      }
      if (now - latestAt > WINDOW_MS) {
        throw new ArgsError(`「${section}」第 ${index + 1} 行引用的最新证据已超过 ${WINDOW_DAYS} 天，应放进「待复核」`);
      }
      return list;
    };

    const cutoff = now - WINDOW_MS;

    const assertEvidenceThreshold = (
      list: Observation[],
      sectionKey: 'strengths' | 'cautions',
      sectionLabel: string,
      role: ProfileRole,
      index: number,
    ): void => {
      if (!targetFamilies.length) {
        throw new ArgsError(`「${sectionLabel}」第 ${index + 1} 行无法核实跨系列：目标模型 ${key} 所属系列未知`);
      }
      const evalRes = evaluateEvidenceGroup(list, {
        section: sectionKey,
        role,
        model: key,
        targetFamilies,
        familiesOf,
        sourceKinds,
        cutoff,
      });
      if (!evalRes.ok) {
        if (evalRes.missedOnlyRequired && evalRes.baseOk) {
          throw new ArgsError(
            `「${sectionLabel}」第 ${index + 1} 行涉及复核·漏检，需要近 ${WINDOW_DAYS} 天内至少 2 次已确认的不同事后修复和 2 位不同跨系列判断人（当前 ${evalRes.missedWorksCount} 次已确认修复、${evalRes.missedJudgesCount} 位判断人）`,
          );
        }
        throw new ArgsError(
          `「${sectionLabel}」第 ${index + 1} 行不满足跨系列门槛：需要近 ${WINDOW_DAYS} 天内至少 2 个不同工作项和 2 位不同跨系列判断人（当前 ${evalRes.worksCount} 个工作项、${evalRes.judgesCount} 位判断人）`,
        );
      }
    };

    strengths.forEach((line, i) => {
      // Carry over an unchanged line on the same rule the expiry check uses; new or edited lines meet the full threshold.
      if (existingStrengths.some((prior) => sameProfileLine(line, prior)) && isActiveLine(line, observations, now)) return;
      const list = resolveModelEvidence(line, '擅长', i);
      for (const obs of list) {
        if (obs.sign !== '+') {
          throw new ArgsError(`「擅长」第 ${i + 1} 行只能引用正面观察（sign: '+'），证据 ${obs.id} 为 ${obs.sign}`);
        }
        if (obs.role !== line.role) {
          throw new ArgsError(`「擅长」第 ${i + 1} 行引用的证据 ${obs.id} 角色为 ${obs.role}，与声明角色 ${line.role} 不一致`);
        }
        if (line.domain && obs.domain !== line.domain) {
          throw new ArgsError(`「擅长」第 ${i + 1} 行引用的证据 ${obs.id} 领域为 ${obs.domain}，与声明领域 ${line.domain} 不一致`);
        }
      }
      assertEvidenceThreshold(list, 'strengths', '擅长', line.role!, i);
    });

    cautions.forEach((line, i) => {
      // Carry over an unchanged line on the same rule the expiry check uses; new or edited lines meet the full threshold.
      if (existingCautions.some((prior) => sameProfileLine(line, prior)) && isActiveLine(line, observations, now)) return;
      const list = resolveModelEvidence(line, '注意', i);
      for (const obs of list) {
        if (obs.sign !== '-') {
          throw new ArgsError(`「注意」第 ${i + 1} 行只能引用负面观察（sign: '-'），证据 ${obs.id} 为 ${obs.sign}`);
        }
        if (obs.role !== line.role) {
          throw new ArgsError(`「注意」第 ${i + 1} 行引用的证据 ${obs.id} 角色为 ${obs.role}，与声明角色 ${line.role} 不一致`);
        }
      }
      assertEvidenceThreshold(list, 'cautions', '注意', line.role!, i);
    });
  } else {
    // Client profile: validate evidence exists, belongs to this client, and is within 14 days.
    const checkClientSection = (list: ProfileLine[], section: string) => {
      list.forEach((line, i) => {
        if (!line.evidence.length) {
          throw new ArgsError(`客户端画像「${section}」第 ${i + 1} 行必须引用观察记录编号`);
        }
        let latestAt = 0;
        for (const id of line.evidence) {
          const obs = observations.get(id);
          if (!obs) throw new ArgsError(`客户端画像「${section}」第 ${i + 1} 行引用了不存在的观察记录：${id}`);
          if (obs.client !== key) {
            throw new ArgsError(`客户端画像「${section}」第 ${i + 1} 行的证据 ${id} 不属于客户端 ${key}`);
          }
          if (obs.at > latestAt) latestAt = obs.at;
        }
        if (now - latestAt > WINDOW_MS) {
          throw new ArgsError(`客户端画像「${section}」第 ${i + 1} 行引用的最新证据已超过 ${WINDOW_DAYS} 天`);
        }
      });
    };
    checkClientSection(strengths, '擅长');
    checkClientSection(cautions, '注意');
  }

  return normalized;
}

/**
 * Whether a written 擅长/注意 line is still active: its newest evidence still in the index is within 14 days.
 * Expiry checks and write validation of unchanged lines share this rule, so a line the expiry check keeps
 * can be carried over unchanged while other sections are edited.
 */
export function isActiveLine(line: ProfileLine, observations: ReadonlyMap<string, Observation>, now: number): boolean {
  let latestAt = 0;
  for (const id of line.evidence) {
    const obs = observations.get(id);
    if (obs && obs.at > latestAt) latestAt = obs.at;
  }
  return latestAt > 0 && now - latestAt <= WINDOW_MS;
}

export function demoteExpiredLines(
  lines: ProfileLines,
  observations: ReadonlyMap<string, Observation>,
  now: number,
): { next: ProfileLines; demoted: number } {
  const expired = (line: ProfileLine) => !isActiveLine(line, observations, now);

  const keptStrengths: ProfileLine[] = [];
  const keptCautions: ProfileLine[] = [];
  const moved: ProfileLine[] = [];

  for (const line of lines.strengths) {
    if (expired(line)) moved.push({ ...line, expiredAt: now, reason: '原擅长，证据已过期' });
    else keptStrengths.push(line);
  }
  for (const line of lines.cautions) {
    if (expired(line)) moved.push({ ...line, expiredAt: now, reason: '原注意，证据已过期' });
    else keptCautions.push(line);
  }

  if (!moved.length) return { next: lines, demoted: 0 };
  return {
    demoted: moved.length,
    next: {
      strengths: keptStrengths,
      cautions: keptCautions,
      review: [...lines.review, ...moved],
    },
  };
}

export interface ActionableEvidence {
  /** All 14-day cross-family qualifying judgment observations for this model, newest first. */
  qualifying: Observation[];
  /** Capped display subset of `qualifying` guaranteed to retain every required witness combination. */
  displayEvidence: Observation[];
  /** Unreviewed & uncited qualifying observations belonging to at least one writable group. */
  fresh: Observation[];
  /** Whether a cross-family strengths line can be written with unreviewed evidence. */
  canWriteStrength: boolean;
  /** Roles for which a cross-family strengths line can be written with unreviewed evidence. */
  canWriteStrengthRoles: ProfileRole[];
  /** Roles for which a cross-family cautions line can be written with unreviewed evidence. */
  canWriteCautionRoles: ProfileRole[];
  /** Strengths roles whose complete evidence combination is included in `displayEvidence`. */
  batchStrengthRoles: ProfileRole[];
  /** Cautions roles whose complete evidence combination is included in `displayEvidence`. */
  batchCautionRoles: ProfileRole[];
  /** True only when waking a cross-family member can actually write/update strengths or cautions. */
  shouldWake: boolean;
}

export function actionableEvidenceForModel(params: {
  observations: readonly Observation[];
  model: string;
  targetFamilies: readonly string[];
  familiesOf: (model: string | null | undefined) => string[];
  sourceKinds: ReadonlyMap<string, SourceKind>;
  existing: StoredProfileRecord | undefined;
  reviewedEvidenceIds?: readonly string[];
  now: number;
  displayLimit?: number;
}): ActionableEvidence {
  const {
    observations, model, targetFamilies, familiesOf, sourceKinds, existing,
    reviewedEvidenceIds, now, displayLimit = MAX_WAKEUP_EVIDENCE,
  } = params;
  if (!targetFamilies.length) {
    return {
      qualifying: [],
      displayEvidence: [],
      fresh: [],
      canWriteStrength: false,
      canWriteStrengthRoles: [],
      canWriteCautionRoles: [],
      batchStrengthRoles: [],
      batchCautionRoles: [],
      shouldWake: false,
    };
  }

  const cutoff = now - WINDOW_MS;
  const qualCtx = { model, targetFamilies, familiesOf, sourceKinds, cutoff };
  const qualifying = observations
    .filter((obs) => isQualifyingCrossFamilyObservation(obs, qualCtx))
    .sort((a, b) => b.at - a.at || b.id.localeCompare(a.id));

  const citedIds = new Set<string>([
    ...(existing?.lines.strengths.flatMap((line) => line.evidence) ?? []),
    ...(existing?.lines.cautions.flatMap((line) => line.evidence) ?? []),
  ]);
  const reviewedIds = new Set<string>(reviewedEvidenceIds ?? []);
  const isAlreadyReviewedOrCited = (obs: Observation): boolean => citedIds.has(obs.id) || reviewedIds.has(obs.id);
  const isUnreviewed = (obs: Observation): boolean => !isAlreadyReviewedOrCited(obs);

  const hasExistingStrengths = (existing?.lines.strengths.length ?? 0) > 0;
  const hasExistingCautions = (existing?.lines.cautions.length ?? 0) > 0;

  const canWriteStrengthRoles: ProfileRole[] = [];
  const canWriteCautionRoles: ProfileRole[] = [];
  const actionableUnreviewedIds = new Set<string>();
  let firstWritableStrength = false;
  let firstWritableCaution = false;

  const posByRole = new Map<ProfileRole, Observation[]>();
  const negByRole = new Map<ProfileRole, Observation[]>();
  for (const obs of qualifying) {
    if (!ROLE_SET.has(obs.role)) continue;
    const role = obs.role as ProfileRole;
    const bucket = obs.sign === '+' ? posByRole : negByRole;
    let list = bucket.get(role);
    if (!list) { list = []; bucket.set(role, list); }
    list.push(obs);
  }

  /** A writable (section, role) combination and the observations a reviewer must see to write it. */
  interface WritableGroup {
    section: 'strengths' | 'cautions';
    role: ProfileRole;
    required: string[];
    unreviewed: Observation[];
  }
  const groups: WritableGroup[] = [];

  for (const [role, group] of posByRole) {
    const evalRes = evaluateEvidenceGroup(group, { ...qualCtx, section: 'strengths', role });
    if (!evalRes.ok || !evalRes.witness || !group.some(isUnreviewed)) continue;
    canWriteStrengthRoles.push(role);
    const unreviewed = group.filter(isUnreviewed);
    for (const obs of unreviewed) actionableUnreviewedIds.add(obs.id);
    groups.push({ section: 'strengths', role, required: [...new Set([...evalRes.witness.map((w) => w.id), unreviewed[0]!.id])], unreviewed });
    if (!hasExistingStrengths) {
      const priorGroup = group.filter(isAlreadyReviewedOrCited);
      const priorEval = evaluateEvidenceGroup(priorGroup, { ...qualCtx, section: 'strengths', role });
      if (!priorEval.ok) firstWritableStrength = true;
    }
  }

  const pickWritableCautionPool = (
    role: ProfileRole,
    group: readonly Observation[],
  ): { pool: readonly Observation[]; evalRes: EvidenceGroupEvaluation } | null => {
    const evalFull = evaluateEvidenceGroup(group, { ...qualCtx, section: 'cautions', role });
    if (evalFull.ok && evalFull.witness) return { pool: group, evalRes: evalFull };
    if (role === '复核') {
      const nonMissed = group.filter((o) => o.kind !== '漏检');
      const evalNonMissed = evaluateEvidenceGroup(nonMissed, { ...qualCtx, section: 'cautions', role });
      if (evalNonMissed.ok && evalNonMissed.witness) return { pool: nonMissed, evalRes: evalNonMissed };
    }
    return null;
  };

  for (const [role, group] of negByRole) {
    const picked = pickWritableCautionPool(role, group);
    if (!picked || !picked.pool.some(isUnreviewed)) continue;
    canWriteCautionRoles.push(role);
    const unreviewed = picked.pool.filter(isUnreviewed);
    for (const obs of unreviewed) actionableUnreviewedIds.add(obs.id);
    groups.push({ section: 'cautions', role, required: [...new Set([...picked.evalRes.witness!.map((w) => w.id), unreviewed[0]!.id])], unreviewed });
    if (!hasExistingCautions) {
      const priorGroup = group.filter(isAlreadyReviewedOrCited);
      if (!pickWritableCautionPool(role, priorGroup)) firstWritableCaution = true;
    }
  }

  // Promise only the combinations whose complete evidence fits in this notification; the rest stay pending.
  const requiredIds = new Set<string>();
  const batchStrengthRoles: ProfileRole[] = [];
  const batchCautionRoles: ProfileRole[] = [];
  const heldBack = new Set<string>();
  for (const group of groups) {
    const added = group.required.filter((id) => !requiredIds.has(id));
    if (requiredIds.size + added.length > displayLimit) {
      for (const obs of group.unreviewed) heldBack.add(obs.id);
      continue;
    }
    for (const id of added) requiredIds.add(id);
    (group.section === 'strengths' ? batchStrengthRoles : batchCautionRoles).push(group.role);
  }
  for (const id of requiredIds) heldBack.delete(id);

  const fresh = qualifying.filter((obs) => actionableUnreviewedIds.has(obs.id));
  const canWriteStrength = canWriteStrengthRoles.length > 0;
  const hasWritable = canWriteStrength || canWriteCautionRoles.length > 0;
  const shouldWake = hasWritable && (firstWritableStrength || firstWritableCaution || fresh.length >= WAKEUP_THRESHOLD);
  // Observations of held-back combinations are not shown, so they are not counted as delivered to this reviewer.
  const displayEvidence = selectDisplayEvidence(qualifying.filter((obs) => !heldBack.has(obs.id)), requiredIds, displayLimit, isUnreviewed);

  return {
    qualifying,
    displayEvidence,
    fresh,
    canWriteStrength,
    canWriteStrengthRoles,
    canWriteCautionRoles,
    batchStrengthRoles,
    batchCautionRoles,
    shouldWake,
  };
}
