/** Select before admission: a request left out here cannot enter the turn, its attachments or its receipts. */
import type { Message } from './types.ts';

export type BlockKind = 'request' | 'related' | 'anchor';
type Cost = (m: Message, kind: BlockKind, lookup?: string) => number;
type Tree = { anchor?: string; ids: string[]; latest: number };
export function deliveryWindow(requests: Message[], background: Message[], cursor: number, budget: number,
  cost: Cost, parentOf: (id: string) => Message | undefined) {
  const pending = new Set(requests.map((m) => m.id));
  const visible = new Map(background.map((m) => [m.id, m]));
  const selection = new Map<string, Message>();
  const groups = new Map<string, Tree>();
  const full = new Set<string>();
  let remaining = budget;
  function take(m: Message, kind: BlockKind, anchor?: string, required = false) {
    if (selection.has(m.id)) return true;
    const key = anchor ? 'ask/' + anchor : 'floor/' + (m.thread ?? m.id);
    const group = groups.get(key);
    // A root on its own has no lookup. The first child introduces it, exactly once.
    const first = group?.ids.length === 1 ? selection.get(group.ids[0]!) : undefined;
    const lookup = group ? (first && !first.thread ? first.id : undefined) : (m.thread ? m.id : undefined);
    const size = cost(m, kind, lookup);
    if (!required && size > remaining) return false;
    remaining -= size;
    selection.set(m.id, m);
    if (kind === 'related') full.add(m.id);
    if (group) {
      group.latest = Math.max(group.latest, m.seq!);
      group.ids.push(m.id);
    } else groups.set(key, { anchor, ids: [m.id], latest: m.seq! });
    return true;
  }

  // Preserve the oldest default trigger even when its body alone exceeds the budget. Fill newest first.
  const first = requests[0];
  if (first) take(first, 'request', first.id, true);
  const newest = requests.toReversed();
  for (const m of newest) {
    if (remaining <= 0) break;
    take(m, 'request', m.id);
  }
  const chosen = newest.filter((m) => selection.has(m.id));
  // Follow each visible unread edge at most once. Stop at the closest request, never jump a hidden edge.
  const parents = new Set([...requests, ...background].map((m) => m.replyTo));
  const visited = new Set<string>();
  const paths = new Map<string, Message[]>();
  for (let i = background.length - 1; i >= 0 && remaining > 0; i--) {
    const path: Message[] = [];
    let m: Message | undefined = background[i];
    while (m && !visited.has(m.id)) {
      visited.add(m.id);
      path.push(m);
      if (!m.replyTo) break;
      if (pending.has(m.replyTo)) {
        if (!paths.has(m.replyTo)) paths.set(m.replyTo, path);
        break;
      }
      m = visible.get(m.replyTo);
    }
  }
  for (const kind of ['related', 'anchor'] as const) {
    for (const [id, path] of paths) {
      if (!selection.has(id) || remaining <= 0) continue;
      for (const m of kind === 'related' ? path.slice(0, 2) : path) {
        if (remaining <= 0) break;
        take(m, kind, id);
      }
    }
  }
  // A request may need an explanation from before the cursor. Never reclassify pending work as context.
  for (const request of chosen) {
    let id = request.replyTo;
    for (let i = 0; remaining > 0 && id && i < 2 && !pending.has(id); i++) {
      const parent = visible.get(id) ?? parentOf(id);
      if (!parent || parent.seq === null || (parent.seq > cursor && !visible.has(id) && parent.to.length)) break;
      if (!take(parent, 'anchor', request.id)) break;
      id = parent.replyTo;
    }
  }
  for (let i = background.length - 1; i >= 0 && remaining > 0; i--) {
    const leaf = background[i]!;
    if (selection.has(leaf.id) || parents.has(leaf.id)) continue;
    let m: Message | undefined = leaf;
    for (let depth = 0; m && depth <= 3; depth++) {
      if (selection.has(m.id) || !take(m, 'anchor')) break;
      m = m.replyTo ? visible.get(m.replyTo) : undefined;
    }
  }
  const excluded = requests.filter((m) => !selection.has(m.id)).map((m) => m.id);
  const skipped = [...requests, ...background].filter((m) => !selection.has(m.id));
  const trees = [...groups.values()].sort((a, b) => b.latest - a.latest);
  return {
    remainingBudget: Math.max(0, remaining),
    trees, excluded, full,
    requests: requests.filter((m) => selection.has(m.id)),
    messages: [...selection.values()].filter((m) => !pending.has(m.id)).sort((a, b) => a.seq! - b.seq!),
    skipped: skipped.length ? {
      count: skipped.length, addressed: excluded.length,
      from: skipped.reduce((n, m) => Math.min(n, m.seq!), Infinity),
      to: skipped.reduce((n, m) => Math.max(n, m.seq!), 0),
    } : undefined,
  };
}
