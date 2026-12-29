import { OWNER_ID, quotaWindowsFor } from 'hostlet/sdk';
import type { Entry, Member, ModelsService, QuotaWindow } from 'hostlet/sdk';
import type { Filter, Work } from './policy.ts';

type Members = {
  list(): Member[];
  get(id: string): Member | undefined;
  canReceive(id: string): boolean;
  acceptsDelivery(id: string): boolean;
};

export interface CandidateDeps {
  entry: Entry;
  members: Members;
  instances: { adapters(): { name: string; adapter: { protocols?: string[]; account?: unknown } }[] };
  a2a: { worksIn(topicId: string, memberId: string): boolean };
  messages: { forMember(id: string): { get(id: string): unknown } };
  memberHealth: { status(memberId: string, viewerId: string): { state: string } };
  models?: ModelsService;
}

/**
 * Whether a window limiting `model` is used up and not yet reset; another pool of the same account does not count.
 * `null` when none of those windows has a reading (no windows, or none with a percentage): unknown, not free.
 */
export function quotaFull(windows: readonly QuotaWindow[], model: string | null | undefined, now = Date.now()): boolean | null {
  const read = quotaWindowsFor(windows, model).filter((window) => typeof window.usedPercent === 'number');
  if (!read.length) return null;
  return read.some((window) => window.usedPercent! >= 100 && (window.resetsAt === undefined || window.resetsAt > now));
}

const overlap = (a: readonly string[], b: readonly string[]) => a.some((one) => b.includes(one));

type KeyItem = { id: string; protocol?: string } | { id: string; adapter: string };

async function isKeyItemEligible(
  deps: Pick<CandidateDeps, 'entry' | 'instances' | 'models'>,
  member: Member,
  adapterEntry: { name: string; adapter: { protocols?: string[]; account?: unknown } } | undefined,
  item: KeyItem,
  now: number,
): Promise<boolean> {
  if ('adapter' in item) {
    if (item.adapter !== member.adapter) return false;
    if (!adapterEntry?.adapter.account) return false;
    try {
      const status = await deps.entry.invoke('keys.credential_status', { id: item.id }) as { loggedIn?: boolean };
      if (status.loggedIn !== true) return false;
    } catch { return false; }
  } else {
    if (!item.protocol || !adapterEntry?.adapter.protocols?.includes(item.protocol)) return false;
  }
  try {
    const quota = await deps.entry.invoke('keys.quota_state', { name: member.adapter!, key: item.id }) as { windows: QuotaWindow[] };
    if (quotaFull(quota.windows, deps.models?.effectiveModel(member.id), now)) return false;
  } catch { /* no reading yet: the window facts are unknown, not exhausted */ }
  return true;
}

/** Check whether an already-active credential (`keyId`) satisfies compatibility, login, quota, and policy allowlist. */
export async function credentialEligible(
  deps: Pick<CandidateDeps, 'entry' | 'members' | 'instances' | 'models'>,
  memberId: string,
  keyId: string,
  allowedKeyIds?: readonly string[],
): Promise<boolean> {
  const member = deps.members.get(memberId);
  if (!member?.adapter) return false;
  if (allowedKeyIds?.length && !allowedKeyIds.includes(keyId)) return false;
  const adapterEntry = deps.instances.adapters().find((one) => one.name === member.adapter);
  let keys: KeyItem[] = [];
  try {
    keys = await deps.entry.invoke('keys.list', {}) as KeyItem[];
  } catch { return false; }
  const item = keys.find((one) => one.id === keyId);
  if (!item) return false;
  return isKeyItemEligible(deps, member, adapterEntry, item, Date.now());
}

/**
 * Compute credential and member candidates for one piece of work, read-only and at event time.
 * By default all compatible credentials registered in Keys (logged-in managed accounts for the same adapter,
 * or API keys whose protocol is supported by the adapter) are eligible; an optional `allowedKeyIds` list
 * restricts candidates to that subset. Nothing secret is read and nothing is probed (local quota snapshots only).
 */
export async function candidates(
  deps: CandidateDeps,
  work: Work,
  filter: Filter,
  sourceIds: readonly string[] = [],
  allowedKeyIds?: readonly string[],
) {
  const { entry, members, instances, a2a, messages, memberHealth, models } = deps;
  const member = members.get(work.memberId);
  const credentials: { keyId: string; reason: string }[] = [];
  const picks: { memberId: string; reason: string }[] = [];
  if (!member?.adapter) return { credentials, members: picks };
  const adapterEntry = instances.adapters().find((one) => one.name === member.adapter);
  const now = Date.now();
  const modelOf = (id: string) => models?.effectiveModel(id);

  // Credentials: all compatible registered credentials (or only `allowedKeyIds` when specified).
  const allowed = allowedKeyIds?.length ? new Set(allowedKeyIds) : null;
  let keys: KeyItem[] = [];
  try {
    keys = await entry.invoke('keys.list', {}) as KeyItem[];
  } catch { /* keys unavailable: no credentials, members below are unaffected */ }
  for (const item of keys) {
    if (item.id === member.key) continue;
    if (allowed && !allowed.has(item.id)) continue;
    if (!await isKeyItemEligible(deps, member, adapterEntry, item, now)) continue;
    credentials.push({ keyId: item.id, reason: allowed ? '策略指定凭证' : '可用凭证' });
  }
  credentials.sort((a, b) => a.keyId < b.keyId ? -1 : 1);

  if (!work.topicId) return { credentials, members: picks };

  // Members: enabled agents that work in the topic, can receive, see the source, are healthy and not full.
  const familiesOf = (id: string) => models ? models.familiesOf(models.effectiveModel(id)) : [];
  const mine = familiesOf(member.id);
  const authorFamilies = work.authorId
    ? (models ? models.familiesOf(models.effectiveModel(work.authorId, work.authorTurnId)) : [])
    : undefined;
  const targetOrder = filter.targetMemberIds?.length
    ? new Map(filter.targetMemberIds.map((id, index) => [id, index]))
    : null;
  const eligible: { id: string; sameFamily: boolean }[] = [];
  for (const candidate of members.list()) {
    if (candidate.id === member.id || candidate.kind !== 'agent' || !candidate.enabled || !candidate.adapter) continue;
    if (targetOrder && !targetOrder.has(candidate.id)) continue;
    if (!instances.adapters().some((one) => one.name === candidate.adapter)) continue;
    if (!members.canReceive(candidate.id) || !members.acceptsDelivery(candidate.id)) continue;
    if (!a2a.worksIn(work.topicId, candidate.id)) continue;
    if (filter.sameAdapter && candidate.adapter !== member.adapter) continue;
    if (memberHealth.status(candidate.id, OWNER_ID).state !== 'ok') continue;
    if (work.replyId && !messages.forMember(candidate.id).get(work.replyId)) continue;
    if (!sourceIds.every((id) => messages.forMember(candidate.id).get(id))) continue;
    try {
      const quota = await entry.invoke('keys.quota_state', { name: candidate.adapter, member: candidate.id }) as { windows: QuotaWindow[] };
      if (quotaFull(quota.windows, modelOf(candidate.id), now)) continue;
    } catch { /* unknown is not exhausted */ }
    const theirs = familiesOf(candidate.id);
    if (filter.excludeFamilies?.length && overlap(theirs, filter.excludeFamilies)) continue;
    if (work.review) {
      if (!work.authorId || authorFamilies === undefined) continue;
      if (!authorFamilies.length || !theirs.length || overlap(theirs, authorFamilies)) continue;
      if (candidate.id === work.authorId) continue;
    }
    eligible.push({ id: candidate.id, sameFamily: overlap(theirs, mine) && mine.length > 0 });
  }
  const preferred = new Map((filter.preferMemberIds ?? []).map((id, index) => [id, index]));
  eligible.sort((a, b) =>
    (targetOrder?.get(a.id) ?? 999) - (targetOrder?.get(b.id) ?? 999)
    || (preferred.get(a.id) ?? 999) - (preferred.get(b.id) ?? 999)
    || Number(b.sameFamily) - Number(a.sameFamily)
    || (a.id < b.id ? -1 : 1));
  for (const one of eligible) {
    picks.push({
      memberId: one.id,
      reason: targetOrder?.has(one.id) ? '策略指定成员' : preferred.has(one.id) ? '策略优先' : one.sameFamily ? '同模型系列' : '可用成员',
    });
  }
  return { credentials, members: picks };
}
