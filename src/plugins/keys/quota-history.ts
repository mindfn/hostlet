import { appendFileSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export interface QuotaSample {
  at: number;
  account: string;
  window: string;
  usedPercent?: number;
  resetsAt?: number;
}

export type QuotaRange = '24h' | '7d' | '14d';
export type PredictionStatus = 'depleted' | 'predicted' | 'no_consumption' | 'insufficient_samples' | 'awaiting_sample';

export const RETENTION_DAYS = 14;
export const RETENTION_MS = RETENTION_DAYS * 86_400_000;
export const RANGE_MS: Record<QuotaRange, number> = { '24h': 86_400_000, '7d': 7 * 86_400_000, '14d': 14 * 86_400_000 };

export function parseTierMultiplier(tier?: string | null): number | null {
  if (typeof tier !== 'string') return null;
  const match = tier.trim().match(/(?:^|[^\d.])(\d+(?:\.\d+)?)\s*[xX](?![a-zA-Z0-9_])/);
  if (!match) return null;
  const value = Number(match[1]);
  return Number.isFinite(value) && value > 0 && value <= 10_000 ? value : null;
}

export function sanitizeQuotaSample(input: unknown): QuotaSample | null {
  if (!input || typeof input !== 'object') return null;
  const row = input as Record<string, unknown>;
  if (typeof row.at !== 'number' || !Number.isFinite(row.at)) return null;
  if (typeof row.account !== 'string' || !row.account) return null;
  if (typeof row.window !== 'string' || !row.window) return null;
  const sample: QuotaSample = { at: row.at, account: row.account, window: row.window };
  if (row.usedPercent !== undefined) {
    if (typeof row.usedPercent !== 'number' || !Number.isFinite(row.usedPercent)) return null;
    sample.usedPercent = Math.max(0, Math.min(100, row.usedPercent));
  }
  if (typeof row.resetsAt === 'number' && Number.isFinite(row.resetsAt) && row.resetsAt > 0) sample.resetsAt = row.resetsAt;
  if (sample.usedPercent === undefined && sample.resetsAt === undefined) return null;
  return sample;
}

export function quotaSampleStore(file: string) {
  let rows: QuotaSample[] = [];
  let compactedAt = 0;
  let lastExists = false;
  let lastMtimeMs = 0;
  let lastSize = -1;

  const fileState = () => {
    const stat = statSync(file, { throwIfNoEntry: false });
    const exists = !!stat?.isFile();
    return { exists, mtimeMs: exists ? stat!.mtimeMs : 0, size: exists ? stat!.size : -1 };
  };
  const refreshState = () => {
    const state = fileState();
    lastExists = state.exists;
    lastMtimeMs = state.mtimeMs;
    lastSize = state.size;
  };
  const readRows = (cutoff: number | null) => {
    const out: QuotaSample[] = [];
    let expired = false;
    if (!fileState().exists) return { rows: out, expired };
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      let parsed: unknown;
      try { parsed = JSON.parse(line); } catch { continue; }
      const sample = sanitizeQuotaSample(parsed);
      if (!sample) continue;
      if (cutoff != null && sample.at < cutoff) expired = true;
      else out.push(sample);
    }
    out.sort((a, b) => a.at - b.at);
    return { rows: out, expired };
  };
  const writeAll = () => {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, rows.length ? rows.map((row) => JSON.stringify(row)).join('\n') + '\n' : '');
    refreshState();
  };
  const syncFromDisk = () => {
    const state = fileState();
    if (state.exists === lastExists && state.mtimeMs === lastMtimeMs && state.size === lastSize) return;
    rows = state.exists ? readRows(null).rows : [];
    refreshState();
  };

  const initial = readRows(Date.now() - RETENTION_MS);
  rows = initial.rows;
  if (initial.expired) writeAll();
  else refreshState();

  function prune(now = Date.now()): number {
    syncFromDisk();
    const cutoff = now - RETENTION_MS;
    const before = rows.length;
    rows = rows.filter((row) => row.at >= cutoff);
    if (rows.length !== before) writeAll();
    compactedAt = now;
    return before - rows.length;
  }

  return {
    append(samples: QuotaSample[], now = Date.now()): number {
      syncFromDisk();
      const valid = samples.map(sanitizeQuotaSample).filter((sample): sample is QuotaSample => !!sample);
      if (!valid.length) return 0;
      mkdirSync(dirname(file), { recursive: true });
      appendFileSync(file, valid.map((row) => JSON.stringify(row)).join('\n') + '\n');
      rows.push(...valid);
      rows.sort((a, b) => a.at - b.at);
      refreshState();
      if (rows[0] && rows[0].at < now - RETENTION_MS && now - compactedAt >= 3_600_000) prune(now);
      return valid.length;
    },
    prune,
    samples(since: number, until: number): QuotaSample[] {
      syncFromDisk();
      return rows.filter((row) => row.at >= since && row.at <= until).sort((a, b) => a.at - b.at);
    },
    stats(now = Date.now()): { count: number; lastAt: number | null } {
      syncFromDisk();
      const retained = rows.filter((row) => row.at >= now - RETENTION_MS);
      const upto = retained.filter((row) => row.at <= now);
      const latest = upto.length ? upto[upto.length - 1] : retained[retained.length - 1];
      return { count: retained.length, lastAt: latest?.at ?? null };
    },
  };
}

interface Segment {
  start: number;
  end: number;
  delta: number;
  reset: boolean;
}

interface WindowEpoch {
  startAt: number | null;
  resetsAt: number | null;
  resetsAtValidFrom: number | null;
  observations: { at: number; usedPercent: number }[];
  lastPercent: { at: number; usedPercent: number } | null;
  points: { at: number; usedPercent?: number; resetsAt?: number; reset?: true }[];
}

const MIN_SPAN_MS = 5 * 60_000;
const GRACE_MS = 20 * 60_000;
const RESET_JUMP_MS = 60_000;

function computeRate(allSegments: Segment[], percentSamples: QuotaSample[], spanMs: number, now: number, multiplier: number | null) {
  const winStart = now - spanMs;
  const winEnd = now;
  let delta = 0;
  let elapsedMs = 0;
  for (const segment of allSegments) {
    if (segment.end <= winStart || segment.start >= winEnd) continue;
    if (segment.start < winStart && segment.start < winStart - GRACE_MS) continue;
    const totalMs = segment.end - segment.start;
    if (totalMs <= 0) continue;
    const start = Math.max(segment.start, winStart);
    const end = Math.min(segment.end, winEnd);
    const clippedMs = end - start;
    elapsedMs += clippedMs;
    delta += segment.delta * (clippedMs / totalMs);
  }
  const inWindowCount = percentSamples.filter((point) => point.at >= winStart && point.at <= winEnd).length;
  if (elapsedMs < MIN_SPAN_MS) {
    return { deltaPercent: null, elapsedMs, ratePerHour: null, normalizedRatePerHour: null, samples: inWindowCount, sufficient: false };
  }
  const ratePerHour = delta / (elapsedMs / 3_600_000);
  return {
    deltaPercent: delta,
    elapsedMs,
    ratePerHour,
    normalizedRatePerHour: multiplier != null ? ratePerHour * multiplier : null,
    samples: inWindowCount,
    sufficient: true,
  };
}

export function computeWindowBurn(
  allSamplesAsc: QuotaSample[],
  range: QuotaRange,
  multiplier: number | null,
  now: number,
  includePoints = false,
) {
  const validSamples = [...allSamplesAsc].filter((sample) => sample.at <= now).sort((a, b) => a.at - b.at);
  const percentSamples = validSamples.filter((sample) => sample.usedPercent != null);
  const epochs: WindowEpoch[] = [];

  for (const sample of validSamples) {
    let reset = false;
    let target: WindowEpoch | null = null;

    if (epochs.length === 0) {
      target = {
        startAt: null,
        resetsAt: sample.resetsAt ?? null,
        resetsAtValidFrom: sample.resetsAt != null ? sample.at : null,
        observations: [],
        lastPercent: null,
        points: [],
      };
      epochs.push(target);
    } else {
      const current = epochs[epochs.length - 1];

      if (sample.resetsAt != null) {
        for (let i = epochs.length - 2; i >= 0; i--) {
          if (epochs[i].resetsAt != null && Math.abs(sample.resetsAt - epochs[i].resetsAt!) <= RESET_JUMP_MS) {
            target = epochs[i];
            break;
          }
        }
        if (
          target == null &&
          sample.resetsAt <= sample.at &&
          current.resetsAt != null &&
          current.resetsAt > sample.at &&
          sample.resetsAt <= current.resetsAt - RESET_JUMP_MS
        ) {
          if (current.startAt != null && sample.resetsAt <= current.startAt + RESET_JUMP_MS && epochs.length >= 2) {
            let chosen = epochs[epochs.length - 2];
            for (let i = epochs.length - 2; i >= 0; i--) {
              if ((epochs[i].resetsAt ?? Infinity) >= sample.resetsAt - RESET_JUMP_MS) {
                chosen = epochs[i];
                break;
              }
            }
            target = chosen;
          } else if (epochs.length < 2) {
            const prior: WindowEpoch = {
              startAt: null,
              resetsAt: sample.resetsAt,
              resetsAtValidFrom: null,
              observations: [],
              lastPercent: null,
              points: [],
            };
            epochs.unshift(prior);
            target = prior;
          }
        }
      }

      if (target == null) {
        if (current.resetsAt != null && current.resetsAt <= sample.at) {
          if (sample.resetsAt != null && sample.resetsAt <= current.resetsAt + RESET_JUMP_MS) {
            target = current;
          } else {
            reset = true;
            const resetBoundary = current.resetsAt;
            const startAt = current.resetsAtValidFrom != null && resetBoundary >= current.resetsAtValidFrom ? resetBoundary : null;
            target = {
              startAt,
              resetsAt: sample.resetsAt ?? null,
              resetsAtValidFrom: sample.resetsAt != null ? sample.at : null,
              observations: [],
              lastPercent: null,
              points: [],
            };
            epochs.push(target);
          }
        } else {
          target = current;
          if (sample.resetsAt != null) {
            current.resetsAt = sample.resetsAt;
            current.resetsAtValidFrom = sample.at;
          }
        }
      }
    }

    const pointAt = target!.resetsAt != null ? Math.min(sample.at, target!.resetsAt) : sample.at;
    target!.points.push({
      at: pointAt,
      ...(sample.usedPercent != null ? { usedPercent: sample.usedPercent } : {}),
      ...(sample.resetsAt ? { resetsAt: sample.resetsAt } : {}),
      ...(reset ? { reset: true as const } : {}),
    });
    if (sample.usedPercent != null) {
      target!.observations.push({ at: pointAt, usedPercent: sample.usedPercent });
      if (target!.lastPercent == null || pointAt >= target!.lastPercent.at) {
        target!.lastPercent = { at: pointAt, usedPercent: sample.usedPercent };
      }
    }
  }

  const allSegments: Segment[] = [];
  let lastSegEnd = -Infinity;
  for (const epoch of epochs) {
    let prevAt: number | null = null;
    let prevPercent = 0;
    let lastEpochSeg: Segment | null = null;
    for (const obs of epoch.observations) {
      if (prevAt == null) {
        if (epoch.startAt != null) {
          const start = Math.max(epoch.startAt, lastSegEnd);
          if (start < obs.at) {
            lastEpochSeg = { start, end: obs.at, delta: Math.max(0, obs.usedPercent), reset: true };
            allSegments.push(lastEpochSeg);
            lastSegEnd = obs.at;
          }
        }
        prevAt = obs.at;
        prevPercent = obs.usedPercent;
      } else if (obs.at > prevAt) {
        const start = Math.max(prevAt, lastSegEnd);
        if (start < obs.at) {
          lastEpochSeg = { start, end: obs.at, delta: Math.max(0, obs.usedPercent - prevPercent), reset: false };
          allSegments.push(lastEpochSeg);
          lastSegEnd = obs.at;
        }
        prevAt = obs.at;
        prevPercent = obs.usedPercent;
      } else if (obs.usedPercent > prevPercent) {
        if (lastEpochSeg != null) lastEpochSeg.delta += obs.usedPercent - prevPercent;
        prevPercent = obs.usedPercent;
      }
    }
  }

  const h1 = computeRate(allSegments, percentSamples, 3_600_000, now, multiplier);
  const h24 = computeRate(allSegments, percentSamples, RANGE_MS['24h'], now, multiplier);
  const latest = validSamples.at(-1) ?? null;
  const lastSampleAt = latest?.at ?? null;
  const sampleCount = validSamples.length;
  const currentEpoch = epochs.at(-1) ?? null;
  const resetsAt = currentEpoch?.resetsAt ?? null;
  const expired = resetsAt != null && resetsAt <= now;
  const resetInMs = resetsAt != null && resetsAt > now ? resetsAt - now : null;
  const baseRateBasis = h1.ratePerHour != null && h1.ratePerHour > 0 ? 'h1' : h24.ratePerHour != null && h24.ratePerHour > 0 ? 'h24' : null;
  const activeRate = baseRateBasis === 'h1' ? h1.ratePerHour! : baseRateBasis === 'h24' ? h24.ratePerHour! : null;

  let currentPercent: number | null = null;
  let observedAt: number | null = null;
  let predictionStatus: PredictionStatus;
  let hoursToDeplete: number | null = null;
  let depletesAt: number | null = null;
  let marginMs: number | null = null;
  let beforeReset: boolean | null = null;

  if (expired) {
    predictionStatus = 'awaiting_sample';
  } else {
    currentPercent = currentEpoch?.lastPercent?.usedPercent ?? null;
    observedAt = currentEpoch?.lastPercent?.at ?? null;
    if (currentPercent == null || observedAt == null) {
      predictionStatus = 'insufficient_samples';
    } else if (currentPercent >= 100) {
      predictionStatus = 'depleted';
      depletesAt = observedAt;
      hoursToDeplete = 0;
      marginMs = resetsAt != null && resetsAt > now ? resetsAt - depletesAt : null;
      beforeReset = marginMs != null ? marginMs > 0 : null;
    } else if (activeRate != null) {
      predictionStatus = 'predicted';
      depletesAt = observedAt + ((100 - currentPercent) / activeRate) * 3_600_000;
      hoursToDeplete = Math.max(0, (depletesAt - now) / 3_600_000);
      marginMs = resetsAt != null && resetsAt > now ? resetsAt - depletesAt : null;
      beforeReset = marginMs != null ? marginMs > 0 : null;
    } else if (h1.sufficient || h24.sufficient) {
      predictionStatus = 'no_consumption';
      beforeReset = resetInMs != null ? false : null;
    } else {
      predictionStatus = 'insufficient_samples';
    }
  }
  const rateBasis = expired || currentPercent == null ? null : baseRateBasis;

  const result: Record<string, unknown> = {
    currentPercent,
    lastSampleAt,
    sampleCount,
    resetsAt,
    resetInMs: expired ? null : resetInMs,
    h1,
    h24,
    rateBasis,
    predictionStatus,
    hoursToDeplete,
    depletesAt,
    beforeReset,
    marginMs,
  };
  if (includePoints) {
    result.points = epochs
      .flatMap((epoch) => [...epoch.points].sort((a, b) => a.at - b.at))
      .filter((point) => point.at >= now - RANGE_MS[range]);
  }
  return result as {
    currentPercent: number | null;
    lastSampleAt: number | null;
    sampleCount: number;
    resetsAt: number | null;
    resetInMs: number | null;
    h1: ReturnType<typeof computeRate>;
    h24: ReturnType<typeof computeRate>;
    rateBasis: 'h1' | 'h24' | null;
    predictionStatus: PredictionStatus;
    hoursToDeplete: number | null;
    depletesAt: number | null;
    beforeReset: boolean | null;
    marginMs: number | null;
    points?: { at: number; usedPercent?: number; resetsAt?: number; reset?: true }[];
  };
}

export interface UsageLike {
  inputTokens?: number | null;
  outputTokens?: number | null;
  cachedReadTokens?: number | null;
  cachedWriteTokens?: number | null;
}

export interface UsageTotals {
  turns: number;
  inputTokens: number | null;
  outputTokens: number | null;
  cachedReadTokens: number | null;
  cachedWriteTokens: number | null;
  cacheHitRate: number | null;
  coverage: {
    any: number;
    inputTokens: number;
    outputTokens: number;
    cachedReadTokens: number;
    cachedWriteTokens: number;
    cacheHitRate: number;
  };
}

const comparableUsage = new WeakMap<UsageTotals, { input: number; read: number }>();

export function emptyUsageTotals(): UsageTotals {
  const totals: UsageTotals = {
    turns: 0,
    inputTokens: null,
    outputTokens: null,
    cachedReadTokens: null,
    cachedWriteTokens: null,
    cacheHitRate: null,
    coverage: { any: 0, inputTokens: 0, outputTokens: 0, cachedReadTokens: 0, cachedWriteTokens: 0, cacheHitRate: 0 },
  };
  comparableUsage.set(totals, { input: 0, read: 0 });
  return totals;
}

export function addUsageTotals(target: UsageTotals, usage: UsageLike | null | undefined): void {
  target.turns += 1;
  if (!usage) return;
  let any = false;
  for (const key of ['inputTokens', 'outputTokens', 'cachedReadTokens', 'cachedWriteTokens'] as const) {
    const value = usage[key];
    if (typeof value !== 'number' || !Number.isFinite(value)) continue;
    target[key] = (target[key] ?? 0) + value;
    target.coverage[key] += 1;
    any = true;
  }
  if (any) target.coverage.any += 1;
  if (typeof usage.inputTokens === 'number' && usage.inputTokens > 0 && typeof usage.cachedReadTokens === 'number') {
    const comparable = comparableUsage.get(target)!;
    comparable.input += usage.inputTokens;
    comparable.read += usage.cachedReadTokens;
    target.coverage.cacheHitRate += 1;
  }
}

export function finalizeUsageTotals(target: UsageTotals): UsageTotals {
  const comparable = comparableUsage.get(target)!;
  target.cacheHitRate = comparable.input > 0 ? comparable.read / comparable.input : null;
  return target;
}
