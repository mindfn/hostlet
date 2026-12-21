import { createHash, randomBytes } from 'node:crypto';
import { appendFileSync, mkdirSync, readFileSync, truncateSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { renamePathSync } from '#platform';
import { isStepPart } from './parts.ts';
import type { Part } from './types.ts';
import { errorText, log } from './util.ts';

/** Topic-root directory holding per-turn execution traces (tool calls and thinking). */
export const TRACE_DIR = 'traces';

const TRACE_EXT = '.jsonl';
const PLAIN_TURN_ID = /^[a-z0-9_-]{1,120}$/;
const WINDOWS_RESERVED = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/;

/**
 * Deterministic, collision-free, cross-platform filename for any non-empty turnId.
 * Standard lowercase Hostlet turn IDs stay human-readable (`<turnId>.jsonl`); any other ID
 * (such as external/self-origin IDs like `codex:<id>`, uppercase IDs, or long IDs) maps to
 * `<slug>~<sha256>.jsonl`, which cannot collide with plain names or under case-insensitive filesystems.
 */
export function traceFileName(turnId: string): string | undefined {
  if (!turnId) return undefined;
  if (PLAIN_TURN_ID.test(turnId) && !WINDOWS_RESERVED.test(turnId)) {
    return `${turnId}${TRACE_EXT}`;
  }
  const slug = turnId.toLowerCase().replace(/[^a-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 24);
  const hash = createHash('sha256').update(turnId, 'utf8').digest('hex');
  return `${slug ? `${slug}~` : '~'}${hash}${TRACE_EXT}`;
}

export function traceFilePath(topicDir: string, turnId: string): string | undefined {
  const name = traceFileName(turnId);
  return name ? join(topicDir, TRACE_DIR, name) : undefined;
}

function isValidPart(value: unknown): value is Part {
  return typeof value === 'object' && value !== null && typeof (value as { type?: unknown }).type === 'string';
}

function unlinkQuiet(path: string): void {
  try {
    unlinkSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

/** A running turn's journal state: what has been written, and whether the file is already one line per part. */
interface TraceJournal {
  digests: string[];
  compact: boolean;
}

const journals = new Map<string, TraceJournal>();

function traceLine(part: Part, index: number): string {
  return `${JSON.stringify({ index, part })}\n`;
}

function compactTrace(parts: readonly Part[]): string {
  return parts.map((part, index) => traceLine(part, index)).join('');
}

/** Atomically persist one turn's full parts under `<topicDir>/traces/<traceFileName(turnId)>`. */
export function writeTurnTrace(topicDir: string, turnId: string, parts: readonly Part[]): boolean {
  const target = traceFilePath(topicDir, turnId);
  if (!target) {
    if (parts.length) throw new Error('Cannot write turn trace: empty turnId');
    return false;
  }
  const journal = journals.get(target);
  journals.delete(target);
  if (!parts.length) {
    unlinkQuiet(target);
    return false;
  }
  if (journal?.compact && journal.digests.length === parts.length
    && parts.every((part, index) => journal.digests[index] === partDigest(part))) {
    return true;
  }
  const dir = join(topicDir, TRACE_DIR);
  mkdirSync(dir, { recursive: true });
  const stage = join(dir, `.tmp-${process.pid}-${randomBytes(8).toString('hex')}`);
  try {
    writeFileSync(stage, compactTrace(parts));
    renamePathSync(stage, target);
    return true;
  } catch (error) {
    try { unlinkQuiet(stage); } catch { /* ignore cleanup failure */ }
    throw error;
  }
}

/** Begin a turn's trace journal, dropping any stale file left under the same turn id. */
export function startTurnTrace(topicDir: string, turnId: string): void {
  const target = traceFilePath(topicDir, turnId);
  if (!target) return;
  journals.delete(target);
  unlinkQuiet(target);
}

/**
 * Append only the parts changed since the previous snapshot to a running turn's trace journal.
 * The file stays in place and only grows by the changed lines; a checkpoint that changes nothing writes nothing.
 */
export function appendTurnTrace(topicDir: string, turnId: string, parts: readonly Part[]): boolean {
  const target = traceFilePath(topicDir, turnId);
  if (!target) {
    if (parts.length) throw new Error('Cannot write turn trace: empty turnId');
    return false;
  }
  if (!parts.length) {
    journals.delete(target);
    unlinkQuiet(target);
    return false;
  }
  let previous = journals.get(target);
  if (!previous) {
    let text: string | undefined;
    try {
      text = readFileSync(target, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    if (text === undefined) previous = { digests: [], compact: true };
    else {
      // A crash can leave an unfinished final line. Drop it before appending so the next record starts on a clean line.
      if (text.length && !text.endsWith('\n')) {
        const end = text.lastIndexOf('\n') + 1;
        truncateSync(target, Buffer.byteLength(text.slice(0, end), 'utf8'));
        text = text.slice(0, end);
      }
      const replayed = replayTrace(text);
      if (replayed) {
        previous = { digests: replayed.parts.map(partDigest), compact: replayed.compact };
      } else {
        // A corrupt or legacy trace under this turn id cannot be replayed; start a clean journal.
        unlinkQuiet(target);
        previous = { digests: [], compact: true };
      }
    }
  }
  const digests = parts.map(partDigest);
  const previousCount = previous.digests.length;
  const count = parts.length;
  const shared = Math.min(previousCount, count);
  let prefix = 0;
  while (prefix < shared && previous.digests[prefix] === digests[prefix]) prefix++;
  const lines: string[] = [];
  let compact = previous.compact;
  if (count < previousCount) {
    lines.push(`${JSON.stringify({ index: count })}\n`);
    compact = false;
  }
  for (let index = prefix; index < count; index++) {
    if (index < previousCount && previous.digests[index] === digests[index]) continue;
    lines.push(traceLine(parts[index]!, index));
    if (index < previousCount) compact = false;
  }
  if (lines.length) {
    mkdirSync(join(topicDir, TRACE_DIR), { recursive: true });
    appendFileSync(target, lines.join(''));
  }
  journals.set(target, { digests, compact });
  return true;
}

interface ReplayedTrace {
  parts: Part[];
  compact: boolean;
}

function replayTrace(text: string): ReplayedTrace | undefined {
  const parts: Part[] = [];
  let start = 0;
  let records = 0;
  let compact = true;
  while (start < text.length) {
    const newline = text.indexOf('\n', start);
    // A crash can leave the final line unfinished: keep every complete record before it.
    if (newline < 0) {
      compact = false;
      break;
    }
    const line = text.slice(start, newline).trim();
    start = newline + 1;
    if (!line) continue;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      return undefined;
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
    const record = value as { index?: unknown; part?: unknown };
    if (!Number.isInteger(record.index) || (record.index as number) < 0 || (record.index as number) > parts.length) return undefined;
    const index = record.index as number;
    if (Object.prototype.hasOwnProperty.call(record, 'part')) {
      if (!isValidPart(record.part)) return undefined;
      if (index === parts.length) parts.push(record.part);
      else {
        parts[index] = record.part;
        compact = false;
      }
    } else {
      parts.length = index;
      compact = false;
    }
    records++;
  }
  return records ? { parts, compact } : undefined;
}

/** A trace written before journals were appended: one `{turnId, parts}` snapshot in `<name>.json`. Read as is, never rewritten. */
function readSnapshot(target: string, turnId: string): Part[] | undefined {
  const parsed = JSON.parse(readFileSync(target.replace(/\.jsonl$/, '.json'), 'utf8')) as { turnId?: unknown; parts?: unknown };
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.parts) || !parsed.parts.every(isValidPart)) return undefined;
  if (parsed.turnId !== undefined && parsed.turnId !== turnId) return undefined;
  return parsed.parts;
}

/** Read and replay one turn's trace on demand, falling back to its snapshot; returns undefined when absent, corrupt, or malformed. */
export function readTurnTrace(topicDir: string, turnId: string): Part[] | undefined {
  const target = traceFilePath(topicDir, turnId);
  if (!target) return undefined;
  try {
    try {
      return replayTrace(readFileSync(target, 'utf8'))?.parts;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      return readSnapshot(target, turnId);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    log('a2a', `failed to read turn trace ${turnId}: ${errorText(error)}`);
    return undefined;
  }
}

/** Compact 128-bit digest of a serialized Part for low-memory coverage and prefix comparisons. */
export function partDigest(part: Part): string {
  return createHash('sha256').update(JSON.stringify(part), 'utf8').digest('base64url').slice(0, 22);
}

export function stepDigests(parts: readonly Part[]): string[] {
  const out: string[] = [];
  for (const part of parts) {
    if (isStepPart(part)) out.push(partDigest(part));
  }
  return out;
}

export function digestsCover(available: readonly string[] | undefined, required: readonly string[]): boolean {
  if (!required.length) return true;
  if (!available || available.length < required.length) return false;
  let cursor = 0;
  for (const digest of required) {
    const found = available.indexOf(digest, cursor);
    if (found < 0) return false;
    cursor = found + 1;
  }
  return true;
}

/**
 * Shared durability predicate used by migration and verification:
 * a readable candidate trace covers `requiredDigests` iff every required tool/thinking step
 * appears in order with identical serialized content in `candidateParts`.
 */
export function traceCoversStepDigests(candidateParts: readonly Part[] | undefined, requiredDigests: readonly string[]): boolean {
  if (!requiredDigests.length) return true;
  if (!candidateParts) return false;
  return digestsCover(stepDigests(candidateParts), requiredDigests);
}

export function traceCoversSteps(candidateParts: readonly Part[] | undefined, requiredParts: readonly Part[]): boolean {
  return traceCoversStepDigests(candidateParts, stepDigests(requiredParts));
}
