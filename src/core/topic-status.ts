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
export function makeTopicStatus(ctx: Ctx, pathOf: (id: string, includeDeleted?: boolean) => Topic[]) {
  const push = ctx.get('push');
  const epoch = newId('nav');
  let seq = 0;
  let batch: Operation[] | undefined;
  const sources = new Map<string, Read>();
  const version = () => ({ epoch, seq });
  ctx.on('push.connected', ({ id }) => push.send('topic.status_ready', version(), id));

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
  function read(ids?: ReadonlySet<string>) {
    const data = new Map<string, StatusSet>();
    for (const [kind, load] of sources) {
      for (const [id, value] of load(ids)) {
        if (!nonempty(value) || (ids && !ids.has(id))) continue;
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
  return {
    version,
    snapshot: () => ({ ...version(), operations: [...read().values()] }),
    source(kind: string, load: Read) {
      sources.set(kind, load);
      if (ctx.runtime.ready) for (const [id, value] of load()) set(kind, id, value);
      return () => {
        if (!sources.delete(kind) || !ctx.runtime.ready) return;
        for (const [id, value] of load()) if (nonempty(value)) set(kind, id, 0);
      };
    },
    set,
    refresh(kind: string, id: string) {
      const load = sources.get(kind);
      if (load) set(kind, id, load(new Set([id])).get(id) ?? 0);
    },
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
