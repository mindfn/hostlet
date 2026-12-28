import { OWNER_ID, quotaWindowsFor } from 'hostlet/sdk';
import type { Entry, Member, ModelsService, QuotaWindow } from 'hostlet/sdk';
import type { Filter, Grant, Work } from './policy.ts';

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
  grants(memberId: string): Grant[];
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

/**
 * Compute credential and member candidates for one piece of work, read-only and at event time. Only
 * owner-granted, provider-permitted references take part; managed accounts must be logged in and have
 * explicitly verified isolation. Nothing secret is read and nothing is probed (local quota snapshots only).
 */
export async function candidates(deps: CandidateDeps, work: Work, filter: Filter, sourceIds: readonly string[] = []) {
  const { entry, members, instances, a2a, messages, memberHealth, models } = deps;
  const member = members.get(work.memberId);
  const credentials: { keyId: string; reason: string }[] = [];
  const picks: { memberId: string; reason: string }[] = [];
  if (!member?.adapter) return { credentials, members: picks };
  const adapterEntry = instances.adapters().find((one) => one.name === member.adapter);
  const now = Date.now();
  const modelOf = (id: string) => models?.effectiveModel(id);

  // Credentials: explicit grants for this member only, resolved against the current key list. With no grants
  // the key service is never consulted, and when it is unavailable handoff candidates still come back.
  const grants = deps.grants(member.id);
  let byId = new Map<string, { id: string; protocol?: string } | { id: string; adapter: string }>();
  if (grants.length) {
    try {
      const keys = await entry.invoke('keys.list', {}) as ({ id: string; protocol?: string } | { id: string; adapter: string })[];
      byId = new Map(keys.map((key) => [key.id, key]));
    } catch { /* keys unavailable: no credentials, members below are unaffected */ }
  }
  for (const grant of grants) {
    if (grant.keyId === member.key) continue;
    const item = byId.get(grant.keyId);
    if (!item) continue;
    if ('adapter' in item) {
      if (item.adapter !== member.adapter) continue;
      if (grant.isolationVerified !== true) continue;
      if (!adapterEntry?.adapter.account) continue;
      try {
        const status = await entry.invoke('keys.credential_status', { id: grant.keyId }) as { loggedIn?: boolean };
        if (status.loggedIn !== true) continue;
      } catch { continue; }
    } else {
      if (!item.protocol || !adapterEntry?.adapter.protocols?.includes(item.protocol)) continue;
    }
    try {
      const quota = await entry.invoke('keys.quota_state', { name: member.adapter, key: grant.keyId }) as { windows: QuotaWindow[] };
      if (quotaFull(quota.windows, modelOf(member.id), now)) continue;
    } catch { /* no reading yet: the window facts are unknown, not exhausted */ }
    credentials.push({ keyId: grant.keyId, reason: '机主已授权此工作' });
  }
  credentials.sort((a, b) => a.keyId < b.keyId ? -1 : 1);

  if (!work.topicId) return { credentials, members: picks };

  // Members: enabled agents that work in the topic, can receive, see the source, are healthy and not full.
  const familiesOf = (id: string) => models ? models.familiesOf(models.effectiveModel(id)) : [];
  const mine = familiesOf(member.id);
  const authorFamilies = work.authorId
    ? (models ? models.familiesOf(models.effectiveModel(work.authorId, work.authorTurnId)) : [])
    : undefined;
  const eligible: { id: string; sameFamily: boolean }[] = [];
  for (const candidate of members.list()) {
    if (candidate.id === member.id || candidate.kind !== 'agent' || !candidate.enabled || !candidate.adapter) continue;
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
    (preferred.get(a.id) ?? 999) - (preferred.get(b.id) ?? 999)
    || Number(b.sameFamily) - Number(a.sameFamily)
    || (a.id < b.id ? -1 : 1));
  for (const one of eligible) {
    picks.push({
      memberId: one.id,
      reason: preferred.has(one.id) ? '策略优先' : one.sameFamily ? '同模型系列' : '可用成员',
    });
  }
  return { credentials, members: picks };
}
