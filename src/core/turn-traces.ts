import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isStepPart } from './parts.ts';
import type { Part } from './types.ts';
import { errorText, log } from './util.ts';

/** Topic-root directory holding per-turn execution traces (tool calls and thinking). */
export const TRACE_DIR = 'traces';

const PLAIN_TURN_ID = /^[a-z0-9_-]{1,120}$/;
const WINDOWS_RESERVED = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/;

/**
 * Deterministic, collision-free, cross-platform filename for any non-empty turnId.
 * Standard lowercase Hostlet turn IDs stay human-readable (`<turnId>.json`); any other ID
 * (such as external/self-origin IDs like `codex:<id>`, uppercase IDs, or long IDs) maps to
 * `<slug>~<sha256>.json`, which cannot collide with plain names or under case-insensitive filesystems.
 */
export function traceFileName(turnId: string): string | undefined {
  if (!turnId) return undefined;
  if (PLAIN_TURN_ID.test(turnId) && !WINDOWS_RESERVED.test(turnId)) {
    return `${turnId}.json`;
  }
  const slug = turnId.toLowerCase().replace(/[^a-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 24);
  const hash = createHash('sha256').update(turnId, 'utf8').digest('hex');
  return `${slug ? `${slug}~` : '~'}${hash}.json`;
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

/** Atomically persist one turn's full parts under `<topicDir>/traces/<traceFileName(turnId)>`. */
export function writeTurnTrace(topicDir: string, turnId: string, parts: readonly Part[]): boolean {
  const target = traceFilePath(topicDir, turnId);
  if (!target) {
    if (parts.length) throw new Error('Cannot write turn trace: empty turnId');
    return false;
  }
  if (!parts.length) {
    unlinkQuiet(target);
    return false;
  }
  const dir = join(topicDir, TRACE_DIR);
  mkdirSync(dir, { recursive: true });
  const stage = join(dir, `.tmp-${process.pid}-${randomBytes(8).toString('hex')}`);
  try {
    writeFileSync(stage, `${JSON.stringify({ turnId, parts })}\n`);
    renameSync(stage, target);
    return true;
  } catch (error) {
    try { unlinkQuiet(stage); } catch { /* ignore cleanup failure */ }
    throw error;
  }
}

/** Read and validate one turn's persisted parts on demand; returns undefined when absent, corrupt, or malformed. */
export function readTurnTrace(topicDir: string, turnId: string): Part[] | undefined {
  const target = traceFilePath(topicDir, turnId);
  if (!target) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(target, 'utf8')) as { turnId?: unknown; parts?: unknown };
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.parts) || !parsed.parts.every(isValidPart)) {
      return undefined;
    }
    if (parsed.turnId !== undefined && parsed.turnId !== turnId) return undefined;
    return parsed.parts;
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
