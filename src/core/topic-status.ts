import type { Ctx } from '../runtime/runtime.ts';
import type { Topic } from './types.ts';
import { newId } from './util.ts';

export type TopicMetric = number | string[];
type Values = Record<string, TopicMetric>;
type Group = 'tree' | 'archive';
type Read = (ids?: ReadonlySet<string>) => ReadonlyMap<string, TopicMetric>;
type StatusSet = { type: 'set'; path: string[]; group: Group; values: Values; replace?: true };
type StatusMove = { type: 'move'; from: string[]; to: string[] };
type Operation = StatusSet | StatusMove;

const nonempty = (metric: TopicMetric) => Array.isArray(metric) ? metric.length !== 0 : metric !== 0;

/** Sources own their data. This service orders their sparse snapshots and path changes on the console stream. */
export function makeTopicStatus(ctx: Ctx, pathOf: (id: string, includeDeleted?: boolean) => Topic[], treeVersion: () => number) {
  const push = ctx.get('push');
  const epoch = newId('nav');
  let seq = 0;
  let batch: Operation[] | undefined;
  /** Several sources may tell one kind of state, each for the topics it knows: what they say of one topic is put together. */
  const sources = new Map<string, Set<Read>>();
  const version = () => ({ epoch, seq });
  ctx.on('push.connected', ({ id }) => push.send('topic.status_ready', { ...version(), treeVersion: treeVersion() }, id));

  function publish(operations: Operation[]) {
    if (!operations.length) return;
    if (batch) {
      batch.push(...operations);
      return;
    }
    seq++;
    push.send('topic.status_changed', { ...version(), operations });
  }
  const groupOf = (topic: Topic): Group => topic.archivedAt === null ? 'tree' : 'archive';
  const keys = (path: Topic[]) => path.map(({ id }) => id);
  function values(kind: string, ids?: ReadonlySet<string>) {
    const loads = sources.get(kind) ?? [];
    const merged = new Map<string, TopicMetric>();
    for (const load of loads) {
      for (const [id, value] of load(ids)) {
        if (!nonempty(value) || (ids && !ids.has(id))) continue;
        const known = merged.get(id);
        if (known === undefined) merged.set(id, value);
        else if (Array.isArray(known) && Array.isArray(value)) merged.set(id, [...new Set([...known, ...value])].sort());
        else if (typeof known === 'number' && typeof value === 'number') merged.set(id, known + value);
        else throw new Error(`topic status ${kind}: sources disagree on its type`);
      }
    }
    return merged;
  }
  function read(ids?: ReadonlySet<string>) {
    const data = new Map<string, StatusSet>();
    for (const kind of sources.keys()) {
      for (const [id, value] of values(kind, ids)) {
        let row = data.get(id);
        if (!row) {
          const path = pathOf(id);
          if (!path.length) continue;
          row = { type: 'set', path: keys(path), group: groupOf(path.at(-1)!), values: {} };
          data.set(id, row);
        }
        row.values[kind] = value;
      }
    }
    return data;
  }
  function set(kind: string, ids: string | readonly string[], value: TopicMetric) {
    const operations: StatusSet[] = [];
    for (const id of typeof ids === 'string' ? [ids] : ids) {
      const path = pathOf(id);
      if (path.length) operations.push({ type: 'set', path: keys(path), group: groupOf(path.at(-1)!), values: { [kind]: value } });
    }
    publish(operations);
  }
  const refresh = (kind: string, id: string) => {
    if (sources.has(kind)) set(kind, id, values(kind, new Set([id])).get(id) ?? 0);
  };
  return {
    version,
    /** What every source of this kind says together, for topics with something to say. */
    values,
    snapshot: () => ({ ...version(), operations: [...read().values()] }),
    source(kind: string, load: Read) {
      const loads = sources.get(kind) ?? new Set();
      sources.set(kind, loads.add(load));
      const told = () => [...load()].filter(([, value]) => nonempty(value)).map(([id]) => id);
      if (ctx.runtime.ready) for (const id of told()) refresh(kind, id);
      return () => {
        if (!loads.delete(load) || !ctx.runtime.ready) return;
        for (const id of told()) refresh(kind, id);
        if (!loads.size) sources.delete(kind);
      };
    },
    set,
    refresh,
    /** A change of display group and any resulting state writes share the prefix move's version. */
    topology<T>(ids: string[], moving: string | undefined, write: () => T) {
      const affected = new Set(ids);
      const before = ids.length ? read(affected) : new Map<string, StatusSet>();
      const from = moving ? keys(pathOf(moving, true)) : [];
      const previous = batch;
      const pending: Operation[] = [];
      batch = pending;
      try {
        const result = write();
        const operations: Operation[] = [];
        if (moving) {
          const to = keys(pathOf(moving, true));
          operations.push({ type: 'move', from, to });
        }
        operations.push(...pending);
        if (ids.length) {
          const after = read(affected);
          for (const [id, row] of before) {
            if (!after.has(id)) operations.push({ ...row, path: keys(pathOf(id, true)), values: {}, replace: true });
          }
          for (const row of after.values()) operations.push({ ...row, replace: true });
        }
        batch = previous;
        publish(operations);
        return result;
      } finally {
        batch = previous;
      }
    },
  };
}

export type TopicStatus = ReturnType<typeof makeTopicStatus>;
