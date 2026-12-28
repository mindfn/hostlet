import { createHash } from 'node:crypto';
import { readCondition } from 'hostlet/sdk';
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

export type Filter = { sameAdapter?: boolean; preferMemberIds?: string[]; excludeFamilies?: string[] };

export type Action =
  | { kind: 'notify' }
  | { kind: 'retry' }
  | ({ kind: 'handoff' } & Filter)
  | { kind: 'switch_credential'; keyId?: string; model?: string; retry?: boolean };

export type Policy = {
  id: string;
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

/** An owner-confirmed, provider-permitted credential reference dedicated to one workload. Registration,
 *  protocol compatibility or sharing a host is never an authorization; isolation of a managed account must be
 *  explicitly verified, anything unverified fails closed. No credential details are ever stored here. */
export type Grant = {
  memberId: string;
  keyId: string;
  workload: string;
  providerPermitted: true;
  isolationVerified?: true;
};

export type Bundle = { policies: Policy[]; grants: Grant[] };

function fail(reason: string): never {
  throw new Error(`策略无效：${reason}`);
}
const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const strings = (value: unknown, label: string): string[] | undefined => {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some((one) => typeof one !== 'string' || !one)) fail(`${label} 必须是非空字符串数组`);
  return [...new Set(value as string[])];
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
  if (raw.kind === 'handoff') {
    for (const key of rest) if (!['sameAdapter', 'preferMemberIds', 'excludeFamilies'].includes(key)) fail(`${label} 未知字段 ${key}`);
    if (raw.sameAdapter !== undefined && typeof raw.sameAdapter !== 'boolean') fail(`${label} sameAdapter 必须是布尔值`);
    return {
      kind: 'handoff',
      ...(raw.sameAdapter === true ? { sameAdapter: true } : {}),
      ...(strings(raw.preferMemberIds, `${label} preferMemberIds`) ? { preferMemberIds: strings(raw.preferMemberIds, `${label} preferMemberIds`)! } : {}),
      ...(strings(raw.excludeFamilies, `${label} excludeFamilies`) ? { excludeFamilies: strings(raw.excludeFamilies, `${label} excludeFamilies`)! } : {}),
    };
  }
  if (raw.kind === 'switch_credential') {
    for (const key of rest) if (!['keyId', 'model', 'retry'].includes(key)) fail(`${label} 未知字段 ${key}`);
    if (raw.keyId !== undefined && (typeof raw.keyId !== 'string' || !raw.keyId)) fail(`${label} keyId 必须是非空字符串`);
    if (raw.model !== undefined && (typeof raw.model !== 'string' || !raw.model)) fail(`${label} model 必须是非空字符串`);
    if (raw.retry !== undefined && typeof raw.retry !== 'boolean') fail(`${label} retry 必须是布尔值`);
    return {
      kind: 'switch_credential',
      ...(raw.keyId !== undefined ? { keyId: raw.keyId as string } : {}),
      ...(raw.model !== undefined ? { model: raw.model as string } : {}),
      ...(raw.retry === true ? { retry: true } : {}),
    };
  }
  fail(`${label} 未知动作 ${String(raw.kind)}`);
}

export function readPolicy(input: unknown): Policy {
  if (!isObject(input)) fail('必须是对象');
  const raw = input as Record<string, unknown>;
  for (const key of Object.keys(raw)) if (!['id', 'enabled', 'dryRun', 'when', 'actions', 'guard'].includes(key)) fail(`未知字段 ${key}`);
  if (typeof raw.id !== 'string' || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(raw.id)) fail('id 必须是小写字母数字连字符');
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
    id: raw.id, enabled: raw.enabled, dryRun: raw.dryRun, when, actions,
    guard: {
      ...(memberIds ? { memberIds } : {}),
      ...(adapters ? { adapters } : {}),
      ...(topicIds ? { topicIds } : {}),
      maxAttemptsPerReply: number(guard.maxAttemptsPerReply, 'guard.maxAttemptsPerReply', 2),
      cooldownSeconds: number(guard.cooldownSeconds, 'guard.cooldownSeconds', 60),
    },
  };
  if (policy.enabled && !policy.guard.memberIds?.length && !policy.guard.adapters?.length && !policy.guard.topicIds?.length)
    fail(`策略 ${policy.id} 启用时必须限定成员、客户端或主题范围`);
  return policy;
}

export function readGrant(input: unknown): Grant {
  if (!isObject(input)) fail('授权必须是对象');
  const raw = input as Record<string, unknown>;
  for (const key of Object.keys(raw)) if (!['memberId', 'keyId', 'workload', 'providerPermitted', 'isolationVerified'].includes(key)) fail(`授权含未知字段 ${key}`);
  for (const field of ['memberId', 'keyId', 'workload'] as const)
    if (typeof raw[field] !== 'string' || !(raw[field] as string)) fail(`授权缺少 ${field}`);
  if (raw.providerPermitted !== true) fail('授权必须显式 providerPermitted: true，表明机主确认服务商允许这项工作需要该凭证');
  if (raw.isolationVerified !== undefined && typeof raw.isolationVerified !== 'boolean') fail('isolationVerified 必须是布尔值');
  return {
    memberId: raw.memberId as string, keyId: raw.keyId as string, workload: raw.workload as string,
    providerPermitted: true,
    ...(raw.isolationVerified === true ? { isolationVerified: true } : {}),
  };
}

export function readBundle(input: unknown): Bundle {
  if (!isObject(input)) fail('必须是对象');
  const raw = input as Record<string, unknown>;
  for (const key of Object.keys(raw)) if (!['policies', 'grants'].includes(key)) fail(`未知字段 ${key}`);
  if (!Array.isArray(raw.policies)) fail('policies 必须是数组');
  const policies = (raw.policies as unknown[]).map(readPolicy);
  const ids = new Set<string>();
  for (const policy of policies) {
    if (ids.has(policy.id)) fail(`策略 id 重复：${policy.id}`);
    ids.add(policy.id);
  }
  const grants = Array.isArray(raw.grants) ? (raw.grants as unknown[]).map(readGrant) : [];
  const grantKeys = new Set<string>();
  for (const grant of grants) {
    const key = grant.memberId + '|' + grant.keyId;
    if (grantKeys.has(key)) fail(`授权重复：${key}`);
    grantKeys.add(key);
  }
  return { policies, grants };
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

/** Canonical digest of the whole approved bundle: any edit, enable toggle or dryRun change invalidates it. */
export const bundleDigest = (bundle: Bundle): string =>
  createHash('sha256').update(JSON.stringify(sortValue(bundle))).digest('hex');
