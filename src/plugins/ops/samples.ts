import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const browserKinds = ['page', 'container', 'frame', 'topic'] as const;
export const kinds = ['http', ...browserKinds] as const;
export const windows = ['100', '1000', '1h', '2d'] as const;
export type Kind = typeof kinds[number];
export type Window = typeof windows[number];
export type Workload = 'local' | 'external' | 'unclassified' | 'browser';
export interface Sample {
  kind: Kind; key: string; workload: Workload; at: number; ms: number;
  redrawn?: boolean; status?: number; trace?: string;
}
interface Row { id: number; key: string; workload: Workload; at: number; ms: number; redrawn: number; status: number | null; trace: string | null }
const day = 86_400_000;
const limit = 50_000;
const byDuration = (a: Row, b: Row) => a.ms - b.ms || a.id - b.id;
const percentile = (sorted: number[], fraction: number) => sorted[Math.ceil(sorted.length * fraction) - 1]!;

/** Keep four days for two adjacent two-day windows. The per-kind cap also bounds busy browser workloads. */
export function sampleStore(directory: string) {
  mkdirSync(directory, { recursive: true });
  const db = new DatabaseSync(join(directory, 'observations.sqlite'));
  db.exec(`PRAGMA journal_mode=WAL;
    PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS observations (
      id INTEGER PRIMARY KEY, kind TEXT NOT NULL, key TEXT NOT NULL, workload TEXT NOT NULL,
      at REAL NOT NULL, ms REAL NOT NULL, redrawn INTEGER NOT NULL, status INTEGER, trace TEXT);
    CREATE INDEX IF NOT EXISTS observed_kind ON observations(kind, at DESC, id DESC);
    CREATE INDEX IF NOT EXISTS observed_key ON observations(kind, key, workload, at DESC, id DESC);`);
  const insert = db.prepare('INSERT INTO observations (kind,key,workload,at,ms,redrawn,status,trace) VALUES (?,?,?,?,?,?,?,?)');
  const expire = db.prepare('DELETE FROM observations WHERE kind=? AND at<?');
  const cap = db.prepare(`DELETE FROM observations WHERE kind=? AND (at,id) <=
    (SELECT at,id FROM observations WHERE kind=? ORDER BY at DESC,id DESC LIMIT 1 OFFSET ?)`);
  const recent = db.prepare(`SELECT * FROM observations WHERE kind=? AND at>=? AND at<=?
    ORDER BY at DESC,id DESC LIMIT ?`);
  const reference = db.prepare(`SELECT ms FROM observations WHERE kind=? AND key=? AND workload=?
    AND at>=? AND (at,id)<(?,?) AND (status IS NULL OR status BETWEEN 200 AND 399)
    ORDER BY at DESC,id DESC LIMIT 1000`);
  let pending: Sample[] = [], closed = false, sinceTrim = limit, nextTrim = 0, dropped = 0;
  function flush() {
    if (!pending.length) return;
    const now = Date.now();
    db.exec('BEGIN');
    try {
      for (const s of pending) insert.run(s.kind, s.key, s.workload, s.at, s.ms, Number(s.redrawn ?? false), s.status ?? null, s.trace ?? null);
      sinceTrim += pending.length;
      if (sinceTrim >= 512 || now >= nextTrim) {
        for (const k of kinds) { expire.run(k, now - 4 * day); cap.run(k, k, limit); }
        sinceTrim = 0;
        nextTrim = now + 60_000;
      }
      db.exec('COMMIT');
      pending = [];
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  }
  function add(s: Sample) {
    if (closed) return;
    if (pending.length >= 4096) { dropped++; return; }
    pending.push(s);
  }
  function summary(kind: Kind, window: Window, now = Date.now()) {
    flush();
    const duration = window === '1h' ? 3_600_000 : window === '2d' ? 2 * day : 0;
    const from = now - (duration || 4 * day);
    const rows = recent.all(kind, from, now, duration ? limit : Number(window)) as unknown as Row[];
    const first = rows.at(-1), last = rows[0];
    const boundary = duration ? from : first?.at ?? now;
    const boundaryId = duration ? 0 : first?.id ?? 0;
    const groups = Map.groupBy(rows, s => s.key + '\n' + s.workload);
    const ranked = [...groups.values()].map(group => {
      const latest = group[0]!, earliest = group.at(-1)!;
      const sorted = group.toSorted(byDuration);
      const values = sorted.map(r => r.ms);
      const refStart = Math.max(now - 4 * day, duration ? from - duration : boundary - 2 * day);
      const prior = reference.all(kind, latest.key, latest.workload, refStart, boundary, boundaryId)
        .map(s => Number(s.ms)).sort((a,b) => a-b);
      return {
        key: latest.key, workload: latest.workload, count: group.length,
        redraws: group.reduce((n, row) => n + row.redrawn, 0), first: earliest.at, last: latest.at,
        p95: percentile(values, .95), p99: percentile(values, .99),
        reference: { count: prior.length, low: prior.length >= 20 ? percentile(prior, .5) : null,
          high: prior.length >= 20 ? percentile(prior, .95) : null },
        slow: sorted.slice(-5).reverse().map(({ id, at, ms, status, trace }) => ({ id, at, ms, status, trace })),
      };
    }).sort((a, b) => b.p95 - a.p95 || b.count - a.count || a.key.localeCompare(b.key));
    return { kind, window, count: rows.length, first: first?.at ?? null, last: last?.at ?? null,
      capped: Boolean(duration && rows.length === limit), dropped, groups: ranked };
  }
  return { add, flush, summary, noteDropped(count: number) { dropped += count; },
    close() { closed = true; try { flush(); } finally { db.close(); } } };
}
