import { createHash } from 'node:crypto';
import { parseConditionPath, readCondition } from 'hostlet/sdk';
import type { Condition } from 'hostlet/sdk';

/** What a relay action acts on: one member's failure or plan (or bare global member credential switch for owner). */
export type Work = {
  memberId: string;
  topicId?: string;
  replyId?: string;
  turnId?: string;
  planId?: string;
  review?: boolean;
  authorId?: string;
  /** Internal, derived from the matching review row: the author turn whose model decides the family. */
  authorTurnId?: string;
};

export type Filter = {
  sameAdapter?: boolean;
  targetMemberIds?: string[];
  preferMemberIds?: string[];
  excludeFamilies?: string[];
};

export type Action =
  | { kind: 'notify' }
  | { kind: 'retry' }
  | { kind: 'wait_network_retry'; maxWaitMinutes?: number }
  | ({ kind: 'handoff' } & Filter)
  | { kind: 'switch_credential'; keyIds?: string[]; model?: string; retry?: boolean };

export const DEFAULT_OUTAGE_POLICY_ID = 'network-outage-retry';
export const DEFAULT_OUTAGE_MAX_WAIT_MINUTES = 360;

export const defaultOutagePolicy = (overrides?: {
  enabled?: boolean;
  maxAttemptsPerReply?: number;
  maxWaitMinutes?: number;
}): Policy => ({
  id: DEFAULT_OUTAGE_POLICY_ID,
  name: '网络异常自动重试',
  enabled: overrides?.enabled ?? true,
  dryRun: false,
  when: { path: 'issue.networkUnreachable', equals: true },
  actions: [{ kind: 'wait_network_retry', maxWaitMinutes: overrides?.maxWaitMinutes ?? DEFAULT_OUTAGE_MAX_WAIT_MINUTES }],
  guard: {
    maxAttemptsPerReply: overrides?.maxAttemptsPerReply ?? 1,
    cooldownSeconds: 60,
  },
});

export type Policy = {
  id: string;
  name?: string;
  enabled: boolean;
  dryRun: boolean;
  when: Condition;
  actions: Action[];
  guard: {
    memberIds?: string[];
    adapters?: string[];
    topicIds?: string[];
    maxAttemptsPerReply: number;
    cooldownSeconds: number;
  };
};

export type Bundle = { policies: Policy[] };

function fail(reason: string): never {
  throw new Error(`策略无效：${reason}`);
}
const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const strings = (value: unknown, label: string): string[] | undefined => {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some((one) => typeof one !== 'string' || !one)) fail(`${label} 必须是非空字符串数组`);
  const unique = [...new Set(value as string[])];
  return unique.length ? unique : undefined;
};

function readAction(input: unknown, index: number): Action {
  const label = `动作 ${index + 1}`;
  if (!isObject(input) || typeof input.kind !== 'string') fail(`${label} 缺少 kind`);
  const raw = input as Record<string, unknown>;
  const rest = Object.keys(raw).filter((key) => key !== 'kind');
  if (raw.kind === 'notify' || raw.kind === 'retry') {
    if (rest.length) fail(`${label} ${raw.kind} 不接受其他字段`);
    return { kind: raw.kind };
  }
  if (raw.kind === 'wait_network_retry') {
    for (const key of rest) if (key !== 'maxWaitMinutes') fail(`${label} 未知字段 ${key}`);
    if (raw.maxWaitMinutes !== undefined && (typeof raw.maxWaitMinutes !== 'number' || !Number.isInteger(raw.maxWaitMinutes) || raw.maxWaitMinutes < 0)) {
      fail(`${label} maxWaitMinutes 必须是非负整数`);
    }
    return {
      kind: 'wait_network_retry',
      ...(raw.maxWaitMinutes !== undefined ? { maxWaitMinutes: raw.maxWaitMinutes as number } : {}),
    };
  }
  if (raw.kind === 'handoff') {
    for (const key of rest) if (!['sameAdapter', 'targetMemberIds', 'preferMemberIds', 'excludeFamilies'].includes(key)) fail(`${label} 未知字段 ${key}`);
    if (raw.sameAdapter !== undefined && typeof raw.sameAdapter !== 'boolean') fail(`${label} sameAdapter 必须是布尔值`);
    const targetMemberIds = strings(raw.targetMemberIds, `${label} targetMemberIds`);
    const preferMemberIds = strings(raw.preferMemberIds, `${label} preferMemberIds`);
    const excludeFamilies = strings(raw.excludeFamilies, `${label} excludeFamilies`);
    return {
      kind: 'handoff',
      ...(raw.sameAdapter === true ? { sameAdapter: true } : {}),
      ...(targetMemberIds ? { targetMemberIds } : {}),
      ...(preferMemberIds ? { preferMemberIds } : {}),
      ...(excludeFamilies ? { excludeFamilies } : {}),
    };
  }
  if (raw.kind === 'switch_credential') {
    for (const key of rest) if (!['keyIds', 'model', 'retry'].includes(key)) fail(`${label} 未知字段 ${key}`);
    const keyIds = strings(raw.keyIds, `${label} keyIds`);
    if (raw.model !== undefined && (typeof raw.model !== 'string' || !raw.model)) fail(`${label} model 必须是非空字符串`);
    if (raw.retry !== undefined && typeof raw.retry !== 'boolean') fail(`${label} retry 必须是布尔值`);
    return {
      kind: 'switch_credential',
      ...(keyIds ? { keyIds } : {}),
      ...(raw.model !== undefined ? { model: raw.model as string } : {}),
      ...(raw.retry === true ? { retry: true } : {}),
    };
  }
  fail(`${label} 未知动作 ${String(raw.kind)}`);
}

export function readPolicy(input: unknown): Policy {
  if (!isObject(input)) fail('必须是对象');
  const raw = input as Record<string, unknown>;
  for (const key of Object.keys(raw)) if (!['id', 'name', 'enabled', 'dryRun', 'when', 'actions', 'guard'].includes(key)) fail(`未知字段 ${key}`);
  if (typeof raw.id !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,62}$/.test(raw.id)) fail('id 格式无效');
  if (raw.name !== undefined && typeof raw.name !== 'string') fail('name 必须是字符串');
  const name = typeof raw.name === 'string' ? raw.name.trim() : '';
  if (typeof raw.enabled !== 'boolean' || typeof raw.dryRun !== 'boolean') fail('enabled/dryRun 必须是布尔值');
  const when = readCondition(raw.when);
  if (!Array.isArray(raw.actions) || !raw.actions.length) fail('actions 不能为空');
  const actions = (raw.actions as unknown[]).map((one, index) => readAction(one, index));
  if (!isObject(raw.guard)) fail('guard 缺失');
  const guard = raw.guard as Record<string, unknown>;
  for (const key of Object.keys(guard))
    if (!['memberIds', 'adapters', 'topicIds', 'maxAttemptsPerReply', 'cooldownSeconds'].includes(key)) fail(`guard 含未知字段 ${key}`);
  const number = (value: unknown, label: string, fallback: number) => {
    if (value === undefined) return fallback;
    if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) fail(`${label} 必须是正整数`);
    return value;
  };
  const memberIds = strings(guard.memberIds, 'guard.memberIds');
  const adapters = strings(guard.adapters, 'guard.adapters');
  const topicIds = strings(guard.topicIds, 'guard.topicIds');
  const policy: Policy = {
    id: raw.id,
    ...(name ? { name } : {}),
    enabled: raw.enabled,
    dryRun: raw.dryRun,
    when,
    actions,
    guard: {
      ...(memberIds ? { memberIds } : {}),
      ...(adapters ? { adapters } : {}),
      ...(topicIds ? { topicIds } : {}),
      maxAttemptsPerReply: number(guard.maxAttemptsPerReply, 'guard.maxAttemptsPerReply', 2),
      cooldownSeconds: number(guard.cooldownSeconds, 'guard.cooldownSeconds', 60),
    },
  };
  const isGlobalWaitOnly = policy.actions.every((one) => one.kind === 'wait_network_retry');
  if (policy.enabled && !isGlobalWaitOnly && !policy.guard.memberIds?.length && !policy.guard.adapters?.length && !policy.guard.topicIds?.length)
    fail(`策略 ${policy.name ?? policy.id} 启用时必须限定成员、客户端或主题范围`);
  return policy;
}

export function readBundle(input: unknown): Bundle {
  if (!isObject(input)) fail('必须是对象');
  const raw = input as Record<string, unknown>;
  for (const key of Object.keys(raw)) if (key !== 'policies') fail(`未知字段 ${key}`);
  if (!Array.isArray(raw.policies)) fail('policies 必须是数组');
  const policies = (raw.policies as unknown[]).map(readPolicy);
  const ids = new Set<string>();
  for (const policy of policies) {
    if (ids.has(policy.id)) fail(`策略 id 重复：${policy.id}`);
    ids.add(policy.id);
  }
  return { policies };
}

const sortValue = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(sortValue);
  if (isObject(value)) {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) out[key] = sortValue(value[key]);
    return out;
  }
  return value;
};

/**
 * Structurally inspect whether a condition references `issue.<field>` by walking `all`/`any`/`not`
 * and parsing leaf `path` values (never matching comparison literals such as `issue.reason`).
 * When `includeWholeIssue` is true, leaves inspecting root or `issue` as a whole also count.
 */
export function conditionUsesIssueField(
  condition: Condition | undefined,
  field: 'networkUnreachable' | 'quotaFull',
  options?: { includeWholeIssue?: boolean },
): boolean {
  if (!condition || typeof condition !== 'object') return false;
  if (Array.isArray(condition.all)) return condition.all.some((one) => conditionUsesIssueField(one, field, options));
  if (Array.isArray(condition.any)) return condition.any.some((one) => conditionUsesIssueField(one, field, options));
  if (condition.not) return conditionUsesIssueField(condition.not, field, options);
  if (typeof condition.path !== 'string') return !!options?.includeWholeIssue;
  try {
    const segments = parseConditionPath(condition.path);
    if (segments[0] !== 'issue') return false;
    if (segments.length === 1) return !!options?.includeWholeIssue;
    return segments[1] === field;
  } catch {
    return false;
  }
}

/** Canonical digest of an approved bundle: any edit, enable toggle or dryRun change invalidates it.
 *  Accepts generic JSON objects so previously approved bundles on disk remain verifiable until re-saved. */
export const bundleDigest = (bundle: unknown): string =>
  createHash('sha256').update(JSON.stringify(sortValue(bundle))).digest('hex');
