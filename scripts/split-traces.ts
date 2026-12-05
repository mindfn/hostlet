import { closeSync, createWriteStream, existsSync, openSync, readdirSync, readSync, renameSync, statSync, unlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { dialogueParts, isStepPart, normalizeSteps, stepSummary, textOf } from '../src/core/parts.ts';
import { digestsCover, partDigest, readTurnTrace, stepDigests, traceCoversStepDigests, traceCoversSteps, traceFilePath, writeTurnTrace } from '../src/core/turn-traces.ts';
import type { Message, Part } from '../src/core/types.ts';
import { rewriteJson } from './migrate-artifacts.ts';

interface Options {
  home: string;
  dryRun: boolean;
}

interface LegacyTurnTrace {
  parts?: Part[];
  read?: string[];
  failure?: { kind: string; reason: string; at: number };
  modelMismatch?: { configured: string; actual: string };
  delivered?: { ids: string[]; prompt: string; background: string[] };
  prior?: { content: string; parts: number };
}

interface AttemptMeta {
  turnId: string;
  lineIndex: number;
  sliceStart: number;
  packedSteps: string;
}

interface DiskTraceInfo {
  packed: string;
  nonEmpty: boolean;
}

interface ChannelLineRef {
  lineIndex: number;
  sliceStart: number;
}

interface PendingConflict {
  topicId: string;
  turnId: string;
  channelRefs: ChannelLineRef[];
}

type TurnDecision =
  | { action: 'keep-disk'; topicId: string; turnId: string; requiredPacked: string }
  | { action: 'write-db'; topicId: string; turnId: string; requiredPacked: string }
  | { action: 'write-channel'; topicId: string; turnId: string; lineIndex: number; sliceStart: number; requiredPacked: string }
  | { action: 'conflict'; topicId: string; turnId: string; reason: string };

function parseArgs(argv: string[]): Options {
  let home = process.env.HOSTLET_HOME ?? join(process.env.HOME ?? '.', '.hostlet');
  let dryRun = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--dry-run') {
      dryRun = true;
    } else if (arg === '--home') {
      const next = argv[++i];
      if (!next) throw new Error('--home requires a directory path');
      home = next;
    } else if (arg.startsWith('--home=')) {
      home = arg.slice('--home='.length);
    } else if (arg === '-h' || arg === '--help') {
      console.log('Usage: node --conditions=source scripts/split-traces.ts [--home <dir>] [--dry-run]');
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return { home: resolve(home), dryRun };
}

const CHUNK_SIZE = 64 * 1024;
const TURN_BATCH_SIZE = 500;

function forEachLine(file: string, onLine: (line: string, lineIndex: number) => void): void {
  const fd = openSync(file, 'r');
  const buf = Buffer.allocUnsafe(CHUNK_SIZE);
  let carry: Buffer = Buffer.alloc(0);
  let lineIndex = 0;
  try {
    for (;;) {
      const n = readSync(fd, buf, 0, CHUNK_SIZE, null);
      if (n === 0) break;
      const view = buf.subarray(0, n);
      let start = 0;
      for (;;) {
        const nl = view.indexOf(0x0a, start);
        if (nl < 0) break;
        const slice = view.subarray(start, nl);
        const raw = carry.length ? Buffer.concat([carry, slice]).toString('utf8') : slice.toString('utf8');
        carry = Buffer.alloc(0);
        const trimmed = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
        if (trimmed.trim()) onLine(trimmed, lineIndex++);
        start = nl + 1;
      }
      if (start < n) {
        const rest = view.subarray(start, n);
        carry = carry.length ? Buffer.concat([carry, rest]) : Buffer.from(rest);
      }
    }
    if (carry.length) {
      const raw = carry.toString('utf8');
      const trimmed = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
      if (trimmed.trim()) onLine(trimmed, lineIndex++);
    }
  } finally {
    closeSync(fd);
  }
}

function writeLine(stream: ReturnType<typeof createWriteStream>, line: string): void {
  stream.write(line);
}

function finishStream(stream: ReturnType<typeof createWriteStream>): Promise<void> {
  return new Promise((resolveDone, rejectDone) => {
    stream.once('error', rejectDone);
    stream.end(() => resolveDone());
  });
}

function formatMB(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function packDigests(parts: readonly Part[]): string {
  if (!parts.length) return '';
  let out = partDigest(parts[0]!);
  for (let i = 1; i < parts.length; i++) out += `|${partDigest(parts[i]!)}`;
  return out;
}

function packStepDigests(parts: readonly Part[], start = 0): string {
  let out = '';
  for (let i = start; i < parts.length; i++) {
    const part = parts[i]!;
    if (!isStepPart(part)) continue;
    const digest = partDigest(part);
    out = out ? `${out}|${digest}` : digest;
  }
  return out;
}

function isPrefixPacked(prefix: string, full: string): boolean {
  if (!prefix) return true;
  return full === prefix || full.startsWith(`${prefix}|`);
}

function packedDigestsCover(availablePacked: string | undefined, requiredPacked: string): boolean {
  if (!requiredPacked) return true;
  if (!availablePacked) return false;
  if (availablePacked === requiredPacked) return true;
  return digestsCover(availablePacked.split('|'), requiredPacked.split('|'));
}

/**
 * Strict step-level equivalence used only when exact digest matching flags a potential conflict:
 * `candidate` covers `required` iff they are identical, differ only by the exact historical
 * `scripts/migrate-artifacts.ts` `.jsonl` rewrite (`rewriteJson`), or `candidate` is the
 * completed upgrade of an interrupted tool call with the exact same non-empty tool `id` and `input`.
 */
function stepPartCovers(candidate: Part, required: Part): boolean {
  if (candidate.type !== required.type) return false;
  const candRaw = JSON.stringify(candidate);
  const reqRaw = JSON.stringify(required);
  if (candRaw === reqRaw) return true;
  if (candidate.type === 'thinking' && required.type === 'thinking') {
    return rewriteJson(candRaw) === rewriteJson(reqRaw);
  }
  if (candidate.type === 'tool' && required.type === 'tool') {
    if (!candidate.id || candidate.id !== required.id) return false;
    if (rewriteJson(candRaw) === rewriteJson(reqRaw)) return true;
    // Interrupted tool snapshot (no output, non-done status) superseded by the same tool ID finishing with output.
    if (required.status !== 'done' && !required.output && candidate.status === 'done'
      && rewriteJson(JSON.stringify(candidate.input ?? '')) === rewriteJson(JSON.stringify(required.input ?? ''))) {
      return true;
    }
  }
  return false;
}

function stepPartsCover(candidateParts: readonly Part[] | undefined, requiredParts: readonly Part[] | undefined): boolean {
  if (!requiredParts?.length) return true;
  const required = requiredParts.filter(isStepPart);
  if (!required.length) return true;
  if (!candidateParts?.length) return false;
  const available = candidateParts.filter(isStepPart);
  let cursor = 0;
  for (const req of required) {
    let found = -1;
    for (let i = cursor; i < available.length; i++) {
      if (stepPartCovers(available[i]!, req)) {
        found = i;
        break;
      }
    }
    if (found < 0) return false;
    cursor = found + 1;
  }
  return true;
}

function exportAndVerifyTrace(
  topicDir: string,
  turnId: string,
  parts: readonly Part[],
  requiredPacked: string,
  dryRun: boolean,
): number {
  const target = traceFilePath(topicDir, turnId);
  if (!target) throw new Error(`Refusing to export trace with empty turnId in ${topicDir}`);
  const payloadBytes = Buffer.byteLength(`${JSON.stringify({ turnId, parts })}\n`);
  if (!dryRun) {
    const wrote = writeTurnTrace(topicDir, turnId, parts);
    if (!wrote) throw new Error(`Trace write returned false for ${turnId}`);
    const verified = readTurnTrace(topicDir, turnId);
    const required = requiredPacked ? requiredPacked.split('|') : [];
    if (!verified || verified.length !== parts.length || !traceCoversSteps(verified, parts) || !traceCoversStepDigests(verified, required)) {
      throw new Error(`Trace write verification failed for ${turnId}`);
    }
  }
  return payloadBytes;
}

/**
 * Low-memory streaming scan for messages that appear on multiple lines (revisions, retries, deletes).
 * Retains ONLY compact part digests, line numbers, and slice boundaries — never full payloads.
 */
function collectMultiLineAttemptMetas(file: string, onlyIds: ReadonlySet<string>): Map<string, AttemptMeta[]> {
  const attemptsByMsg = new Map<string, AttemptMeta[] | 'deleted'>();
  const prevStateByMsg = new Map<string, { packed: string; count: number }>();
  const beforeTurnByKey = new Map<string, { packed: string; count: number }>();

  forEachLine(file, (raw, lineIndex) => {
    let parsed: (Partial<Message> & { op?: string }) | undefined;
    try {
      parsed = JSON.parse(raw) as Partial<Message> & { op?: string };
    } catch {
      return;
    }
    if (!parsed.id || !onlyIds.has(parsed.id)) return;
    if (parsed.op === 'delete') {
      attemptsByMsg.set(parsed.id, 'deleted');
      prevStateByMsg.delete(parsed.id);
      return;
    }
    if (!Array.isArray(parsed.parts)) return;

    const curPacked = packDigests(parsed.parts);
    const curCount = parsed.parts.length;
    const turnId = typeof parsed.turnId === 'string' && parsed.turnId ? parsed.turnId : '';
    const existing = attemptsByMsg.get(parsed.id);
    const list: AttemptMeta[] = Array.isArray(existing) ? existing : [];
    const last = list.at(-1);

    if (last && last.turnId === turnId) {
      // Same attempt revised in place: update its slice boundary if it still carries steps.
      const prevPrior = list.length > 1 ? beforeTurnByKey.get(`${parsed.id}\0${turnId}`) : undefined;
      const sliceStart = prevPrior && isPrefixPacked(prevPrior.packed, curPacked) ? prevPrior.count : 0;
      const packedSteps = packStepDigests(parsed.parts, sliceStart);
      if (packedSteps) {
        last.lineIndex = lineIndex;
        last.sliceStart = sliceStart;
        last.packedSteps = packedSteps;
      }
    } else if (turnId) {
      const priorAll = prevStateByMsg.get(parsed.id);
      const isContinuation = !!priorAll && isPrefixPacked(priorAll.packed, curPacked);
      const sliceStart = isContinuation ? priorAll.count : 0;
      if (isContinuation) beforeTurnByKey.set(`${parsed.id}\0${turnId}`, priorAll);
      const packedSteps = packStepDigests(parsed.parts, sliceStart);
      list.push({ turnId, lineIndex, sliceStart, packedSteps });
    } else {
      const packedSteps = packStepDigests(parsed.parts, 0);
      if (packedSteps) list.push({ turnId: '', lineIndex, sliceStart: 0, packedSteps });
    }

    attemptsByMsg.set(parsed.id, list);
    prevStateByMsg.set(parsed.id, { packed: curPacked, count: curCount });
  });

  const live = new Map<string, AttemptMeta[]>();
  for (const [id, value] of attemptsByMsg) {
    if (Array.isArray(value)) live.set(id, value);
  }
  return live;
}

export async function migrateHome({ home, dryRun }: Options) {
  const dbPath = join(home, 'hostlet.db');
  const topicsRoot = join(home, 'topics');
  if (!existsSync(dbPath)) throw new Error(`Database not found: ${dbPath}`);
  if (!existsSync(topicsRoot)) throw new Error(`Topics directory not found: ${topicsRoot}`);

  const dbBytesBefore = statSync(dbPath).size;
  const db = new DatabaseSync(dbPath, { readOnly: dryRun });

  let turnsScanned = 0;
  let turnsMigrated = 0;
  let traceFilesWritten = 0;
  let traceBytesWritten = 0;
  let orphanTurnTraces = 0;

  try {
    const hasTurns = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'a2a_turns'").get();
    const hasMessages = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'messages'").get();

    // Preflight before touching any trace file, channel.jsonl, or SQLite row.
    if (!dryRun) {
      if (hasMessages) {
        const openCount = (db.prepare("SELECT COUNT(*) AS n FROM messages WHERE status = 'processing' AND deleted_at IS NULL").get() as { n: number }).n;
        if (openCount > 0) {
          throw new Error(`Refusing to migrate while ${openCount} in-progress replies exist; stop the host cleanly first.`);
        }
      }
      if (hasTurns) {
        const turnCols = (db.prepare('PRAGMA table_info(a2a_turns)').all() as { name: string }[]).map((col) => col.name);
        if (turnCols.includes('status')) {
          const runningCount = (db.prepare("SELECT COUNT(*) AS n FROM a2a_turns WHERE status = 'running'").get() as { n: number }).n;
          if (runningCount > 0) {
            throw new Error(`Refusing to migrate while ${runningCount} running turns exist; stop the host cleanly first.`);
          }
        }
      }
    }

    const traceKey = (topicId: string, turnId: string) => `${topicId}\0${turnId}`;

    // Single per-turn recovery plan shared by preflight, trace export, SQLite compaction, and channel stripping.
    // Turns that take the common `write-db` fast path without any existing disk trace or divergence stay omitted
    // from `turnDecisions` to keep memory bounded on large histories.
    const dbTurnDigests = new Map<string, string>();
    const diskTurnInfo = new Map<string, DiskTraceInfo | null>();
    const turnDecisions = new Map<string, TurnDecision>();
    const pendingVerify = new Map<string, PendingConflict>();
    const invalidDbTurns: string[] = [];

    const queuePendingVerify = (topicId: string, turnId: string, channelRef?: ChannelLineRef) => {
      const key = traceKey(topicId, turnId);
      let entry = pendingVerify.get(key);
      if (!entry) {
        entry = { topicId, turnId, channelRefs: [] };
        pendingVerify.set(key, entry);
      }
      if (channelRef && !entry.channelRefs.some((r) => r.lineIndex === channelRef.lineIndex && r.sliceStart === channelRef.sliceStart)) {
        entry.channelRefs.push(channelRef);
      }
    };

    const readDiskInfo = (topicId: string, topicDir: string, turnId: string): DiskTraceInfo | null => {
      const key = traceKey(topicId, turnId);
      const cached = diskTurnInfo.get(key);
      if (cached !== undefined) return cached;
      const target = traceFilePath(topicDir, turnId);
      if (!target || !existsSync(target)) return null;
      const parts = readTurnTrace(topicDir, turnId);
      const info = parts ? { packed: stepDigests(parts).join('|'), nonEmpty: parts.length > 0 } : null;
      diskTurnInfo.set(key, info);
      return info;
    };

    // 1. Low-memory preflight over a2a_turns: collect compact step digests and inspect any pre-existing on-disk trace.
    if (hasTurns) {
      for (const row of db.prepare('SELECT id, topic_id, trace FROM a2a_turns WHERE trace IS NOT NULL').iterate() as Iterable<{ id: string; topic_id: string; trace: string }>) {
        let parsed: LegacyTurnTrace;
        try {
          parsed = JSON.parse(row.trace) as LegacyTurnTrace;
        } catch {
          continue;
        }
        if (!Array.isArray(parsed.parts) || parsed.parts.length === 0) continue;
        const topicDir = join(topicsRoot, row.topic_id);
        if (!existsSync(topicDir)) continue;
        if (!traceFilePath(topicDir, row.id)) {
          invalidDbTurns.push(`${row.topic_id}/${row.id}`);
          continue;
        }
        const key = traceKey(row.topic_id, row.id);
        const dbPacked = stepDigests(parsed.parts).join('|');
        dbTurnDigests.set(key, dbPacked);

        const diskInfo = readDiskInfo(row.topic_id, topicDir, row.id);
        if (!diskInfo) continue;

        if (diskInfo.packed || dbPacked) {
          if (packedDigestsCover(diskInfo.packed, dbPacked)) {
            turnDecisions.set(key, { action: 'keep-disk', topicId: row.topic_id, turnId: row.id, requiredPacked: diskInfo.packed });
          } else if (packedDigestsCover(dbPacked, diskInfo.packed)) {
            turnDecisions.set(key, { action: 'write-db', topicId: row.topic_id, turnId: row.id, requiredPacked: dbPacked });
          } else {
            queuePendingVerify(row.topic_id, row.id);
            turnDecisions.set(key, {
              action: 'conflict',
              topicId: row.topic_id,
              turnId: row.id,
              reason: 'existing on-disk trace and SQLite a2a_turns contain mutually missing steps',
            });
          }
        } else if (diskInfo.nonEmpty) {
          turnDecisions.set(key, { action: 'keep-disk', topicId: row.topic_id, turnId: row.id, requiredPacked: '' });
        }
      }
    }

    if (invalidDbTurns.length > 0) {
      throw new Error(`Refusing to compact a2a_turns without a valid trace target for ${invalidDbTurns.length} turn(s): ${invalidDbTurns.slice(0, 5).join(', ')}`);
    }

    // 2. Low-memory preflight over every topic's channel.jsonl: resolve ONE unified recovery decision per turn
    // ensuring the chosen final trace covers ALL required steps across channel, SQLite, and any readable disk trace.
    const topicDirs = readdirSync(topicsRoot, { withFileTypes: true }).filter((entry) => entry.isDirectory());
    const unrecoverable: string[] = [];

    const resolveChannelAttempt = (topicId: string, topicDir: string, messageId: string, attempt: AttemptMeta) => {
      if (!attempt.packedSteps) return;
      const { turnId, packedSteps: channelPacked } = attempt;
      if (!turnId || !traceFilePath(topicDir, turnId)) {
        unrecoverable.push(`${topicId}/${messageId}`);
        return;
      }

      const key = traceKey(topicId, turnId);
      const hasDb = dbTurnDigests.has(key);
      const dbPacked = dbTurnDigests.get(key) ?? '';
      const diskInfo = readDiskInfo(topicId, topicDir, turnId);
      const diskPacked = diskInfo?.packed ?? '';
      const existing = turnDecisions.get(key);
      const extraRequired = existing && existing.action !== 'conflict' ? existing.requiredPacked : '';

      const coversAll = (candidate: string) =>
        packedDigestsCover(candidate, dbPacked)
        && packedDigestsCover(candidate, channelPacked)
        && packedDigestsCover(candidate, diskPacked)
        && packedDigestsCover(candidate, extraRequired);

      if (diskInfo && coversAll(diskPacked)) {
        turnDecisions.set(key, { action: 'keep-disk', topicId, turnId, requiredPacked: diskPacked });
      } else if (hasDb && coversAll(dbPacked)) {
        // Keep `write-db` explicit whenever an existing decision or disk file was involved.
        if (existing || diskInfo) {
          turnDecisions.set(key, { action: 'write-db', topicId, turnId, requiredPacked: dbPacked });
        }
      } else if (coversAll(channelPacked)) {
        turnDecisions.set(key, {
          action: 'write-channel',
          topicId,
          turnId,
          lineIndex: attempt.lineIndex,
          sliceStart: attempt.sliceStart,
          requiredPacked: channelPacked,
        });
      } else {
        queuePendingVerify(topicId, turnId, { lineIndex: attempt.lineIndex, sliceStart: attempt.sliceStart });
        turnDecisions.set(key, {
          action: 'conflict',
          topicId,
          turnId,
          reason: 'no single source covers all steps across channel.jsonl, SQLite a2a_turns, and existing trace file',
        });
      }
    };

    for (const entry of topicDirs) {
      const topicId = entry.name;
      const topicDir = join(topicsRoot, topicId);
      const file = join(topicDir, 'channel.jsonl');
      if (!existsSync(file)) continue;

      const seenIds = new Set<string>();
      const multiLineIds = new Set<string>();
      const singleSpecial = new Map<string, AttemptMeta>();

      forEachLine(file, (raw, lineIndex) => {
        let parsed: (Partial<Message> & { op?: string }) | undefined;
        try {
          parsed = JSON.parse(raw) as Partial<Message> & { op?: string };
        } catch {
          return;
        }
        if (!parsed.id) return;
        if (parsed.op === 'delete') {
          seenIds.add(parsed.id);
          multiLineIds.add(parsed.id);
          singleSpecial.delete(parsed.id);
          return;
        }
        if (seenIds.has(parsed.id)) {
          multiLineIds.add(parsed.id);
          singleSpecial.delete(parsed.id);
          return;
        }
        seenIds.add(parsed.id);
        if (!Array.isArray(parsed.parts)) return;
        const packedSteps = packStepDigests(parsed.parts, 0);
        if (!packedSteps) return;
        const turnId = typeof parsed.turnId === 'string' && parsed.turnId ? parsed.turnId : '';
        if (turnId) {
          const key = traceKey(topicId, turnId);
          // Common fast path: SQLite trace exists with identical step digests and no pre-existing disk trace or prior decision.
          const target = traceFilePath(topicDir, turnId);
          if (target && !turnDecisions.has(key) && !diskTurnInfo.has(key) && dbTurnDigests.get(key) === packedSteps && !existsSync(target)) {
            return;
          }
        }
        singleSpecial.set(parsed.id, { turnId, lineIndex, sliceStart: 0, packedSteps });
      });

      seenIds.clear();

      for (const [messageId, attempt] of singleSpecial) {
        resolveChannelAttempt(topicId, topicDir, messageId, attempt);
      }

      if (multiLineIds.size > 0) {
        for (const [messageId, attempts] of collectMultiLineAttemptMetas(file, multiLineIds)) {
          for (const attempt of attempts) {
            resolveChannelAttempt(topicId, topicDir, messageId, attempt);
          }
        }
      }
    }

    // Release preflight-only digest maps before step-level conflict verification and payload export.
    dbTurnDigests.clear();
    diskTurnInfo.clear();

    // 2b. On-demand step-level verification for any turns flagged by exact digest comparison (zero bulk payload retention).
    if (pendingVerify.size > 0) {
      const selectTurnById = hasTurns ? db.prepare('SELECT trace FROM a2a_turns WHERE id = ?') : null;
      const pendingByTopic = new Map<string, PendingConflict[]>();
      for (const item of pendingVerify.values()) {
        // Skip turns already upgraded to a non-conflict decision by a later covering source.
        const current = turnDecisions.get(traceKey(item.topicId, item.turnId));
        if (current && current.action !== 'conflict') continue;
        let list = pendingByTopic.get(item.topicId);
        if (!list) {
          list = [];
          pendingByTopic.set(item.topicId, list);
        }
        list.push(item);
      }

      for (const [topicId, items] of pendingByTopic) {
        const topicDir = join(topicsRoot, topicId);
        const file = join(topicDir, 'channel.jsonl');
        const resolveItem = (item: PendingConflict, channelSlices: { ref: ChannelLineRef; parts: Part[] }[]) => {
          const key = traceKey(topicId, item.turnId);
          let dbParts: Part[] | undefined;
          if (selectTurnById) {
            const row = selectTurnById.get(item.turnId) as { trace?: string | null } | undefined;
            if (row?.trace) {
              try {
                const parsed = JSON.parse(row.trace) as LegacyTurnTrace;
                if (Array.isArray(parsed.parts) && parsed.parts.length > 0) dbParts = parsed.parts;
              } catch { /* ignore */ }
            }
          }
          const diskParts = readTurnTrace(topicDir, item.turnId);
          const allRequired: (readonly Part[] | undefined)[] = [dbParts, diskParts, ...channelSlices.map((s) => s.parts)];
          const coversEverySource = (candidate: readonly Part[] | undefined) =>
            !!candidate && allRequired.every((req) => stepPartsCover(candidate, req));

          if (coversEverySource(diskParts)) {
            turnDecisions.set(key, { action: 'keep-disk', topicId, turnId: item.turnId, requiredPacked: stepDigests(diskParts!).join('|') });
          } else if (coversEverySource(dbParts)) {
            turnDecisions.set(key, { action: 'write-db', topicId, turnId: item.turnId, requiredPacked: stepDigests(dbParts!).join('|') });
          } else {
            const coveringSlice = channelSlices.find((slice) => coversEverySource(slice.parts));
            if (coveringSlice) {
              turnDecisions.set(key, {
                action: 'write-channel',
                topicId,
                turnId: item.turnId,
                lineIndex: coveringSlice.ref.lineIndex,
                sliceStart: coveringSlice.ref.sliceStart,
                requiredPacked: stepDigests(coveringSlice.parts).join('|'),
              });
            }
          }
        };

        const refsByLine = new Map<number, { item: PendingConflict; ref: ChannelLineRef }[]>();
        const pendingSlicesByKey = new Map<string, { ref: ChannelLineRef; parts: Part[] }[]>();
        for (const item of items) {
          if (!item.channelRefs.length || !existsSync(file)) {
            resolveItem(item, []);
            continue;
          }
          for (const ref of item.channelRefs) {
            let list = refsByLine.get(ref.lineIndex);
            if (!list) {
              list = [];
              refsByLine.set(ref.lineIndex, list);
            }
            list.push({ item, ref });
          }
        }

        if (refsByLine.size > 0 && existsSync(file)) {
          forEachLine(file, (raw, lineIndex) => {
            const matched = refsByLine.get(lineIndex);
            if (!matched) return;
            const parsed = JSON.parse(raw) as Partial<Message>;
            const parts = Array.isArray(parsed.parts) ? parsed.parts : [];
            for (const { item, ref } of matched) {
              const slice = { ref, parts: ref.sliceStart > 0 ? parts.slice(ref.sliceStart) : parts };
              if (item.channelRefs.length === 1) {
                resolveItem(item, [slice]);
              } else {
                const key = traceKey(topicId, item.turnId);
                let collected = pendingSlicesByKey.get(key);
                if (!collected) {
                  collected = [];
                  pendingSlicesByKey.set(key, collected);
                }
                collected.push(slice);
                if (collected.length >= item.channelRefs.length) {
                  pendingSlicesByKey.delete(key);
                  resolveItem(item, collected);
                }
              }
            }
          });
          // Resolve any multi-ref item whose line was missing or unparseable.
          for (const item of items) {
            const key = traceKey(topicId, item.turnId);
            const leftover = pendingSlicesByKey.get(key);
            if (leftover) {
              pendingSlicesByKey.delete(key);
              resolveItem(item, leftover);
            }
          }
        }
      }
      pendingVerify.clear();
    }

    if (unrecoverable.length > 0) {
      throw new Error(`Refusing to strip tool/thinking parts without a recoverable turnId for ${unrecoverable.length} message(s): ${unrecoverable.slice(0, 5).join(', ')}`);
    }

    const conflicts: string[] = [];
    for (const decision of turnDecisions.values()) {
      if (decision.action === 'conflict') conflicts.push(`${decision.topicId}/${decision.turnId} (${decision.reason})`);
    }
    if (conflicts.length > 0) {
      throw new Error(`Refusing to migrate ${conflicts.length} turn(s) whose steps cannot be fully covered by any single source: ${conflicts.slice(0, 5).join('; ')}`);
    }

    // 3. Export and read-back verify EVERY trace file BEFORE modifying SQLite a2a_turns or channel.jsonl.
    // 3a. Export turns resolved to `write-db` (default when not `keep-disk` and not `write-channel`).
    if (hasTurns) {
      for (const row of db.prepare('SELECT id, topic_id, trace FROM a2a_turns WHERE trace IS NOT NULL').iterate() as Iterable<{ id: string; topic_id: string; trace: string }>) {
        turnsScanned++;
        let parsed: LegacyTurnTrace;
        try {
          parsed = JSON.parse(row.trace) as LegacyTurnTrace;
        } catch {
          continue;
        }
        if (!Array.isArray(parsed.parts)) continue;
        turnsMigrated++;
        const parts = parsed.parts;
        if (parts.length === 0) continue;

        const key = traceKey(row.topic_id, row.id);
        const decision = turnDecisions.get(key);
        if (decision?.action === 'keep-disk' || decision?.action === 'write-channel') continue;

        const topicDir = join(topicsRoot, row.topic_id);
        if (existsSync(topicDir)) {
          const requiredPacked = decision?.action === 'write-db' ? decision.requiredPacked : stepDigests(parts).join('|');
          traceBytesWritten += exportAndVerifyTrace(topicDir, row.id, parts, requiredPacked, dryRun);
          traceFilesWritten++;
        } else {
          orphanTurnTraces++;
        }
      }
    }

    // 3b. Re-read only targeted channel.jsonl lines on demand for turns resolved to `write-channel`.
    const channelWritesByTopic = new Map<string, Map<number, Extract<TurnDecision, { action: 'write-channel' }>>>();
    for (const decision of turnDecisions.values()) {
      if (decision.action !== 'write-channel') continue;
      let byLine = channelWritesByTopic.get(decision.topicId);
      if (!byLine) {
        byLine = new Map();
        channelWritesByTopic.set(decision.topicId, byLine);
      }
      byLine.set(decision.lineIndex, decision);
    }

    const writtenChannelKeys = new Set<string>();
    for (const [topicId, targetsByLine] of channelWritesByTopic) {
      const topicDir = join(topicsRoot, topicId);
      const file = join(topicDir, 'channel.jsonl');
      forEachLine(file, (raw, lineIndex) => {
        const target = targetsByLine.get(lineIndex);
        if (!target) return;
        const key = traceKey(topicId, target.turnId);
        if (writtenChannelKeys.has(key)) return;
        const parsed = JSON.parse(raw) as Partial<Message>;
        if (!Array.isArray(parsed.parts)) return;
        const sliceParts = target.sliceStart > 0 ? parsed.parts.slice(target.sliceStart) : parsed.parts;
        traceBytesWritten += exportAndVerifyTrace(topicDir, target.turnId, sliceParts, target.requiredPacked, dryRun);
        writtenChannelKeys.add(key);
        traceFilesWritten++;
      });
    }

    // 3c. Final readability & coverage check on every `keep-disk` trace before mutating SQLite or channel.jsonl.
    if (!dryRun) {
      for (const decision of turnDecisions.values()) {
        if (decision.action !== 'keep-disk') continue;
        const topicDir = join(topicsRoot, decision.topicId);
        const verified = readTurnTrace(topicDir, decision.turnId);
        const required = decision.requiredPacked ? decision.requiredPacked.split('|') : [];
        if (!verified || !traceCoversStepDigests(verified, required)) {
          throw new Error(`Pre-strip verification failed for preserved on-disk trace ${decision.topicId}/${decision.turnId}`);
        }
      }
    }

    // 4. Compact SQLite a2a_turns.trace in bounded batches inside one atomic transaction (only after all traces are verified on disk).
    if (!dryRun && hasTurns) {
      const selectBatch = db.prepare(`SELECT rowid, id, topic_id, trace FROM a2a_turns WHERE rowid > ? AND trace IS NOT NULL ORDER BY rowid LIMIT ${TURN_BATCH_SIZE}`);
      const updateTrace = db.prepare('UPDATE a2a_turns SET trace = ? WHERE id = ?');
      db.exec('BEGIN');
      try {
        let lastRowId = 0;
        for (;;) {
          const batch = selectBatch.all(lastRowId) as { rowid: number; id: string; topic_id: string; trace: string }[];
          if (!batch.length) break;
          for (const row of batch) {
            lastRowId = row.rowid;
            let parsed: LegacyTurnTrace;
            try {
              parsed = JSON.parse(row.trace) as LegacyTurnTrace;
            } catch {
              continue;
            }
            if (!Array.isArray(parsed.parts)) continue;
            const parts = parsed.parts;
            const compact = {
              read: Array.isArray(parsed.read) ? parsed.read : [],
              preview: { content: textOf(parts).slice(0, 120), steps: stepSummary(parts) },
              ...(parsed.failure ? { failure: parsed.failure } : {}),
              ...(parsed.modelMismatch ? { modelMismatch: parsed.modelMismatch } : {}),
              ...(parsed.delivered ? { delivered: parsed.delivered } : {}),
              ...(parsed.prior ? { prior: parsed.prior } : {}),
            };
            updateTrace.run(JSON.stringify(compact), row.id);
          }
        }
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    }

    // 5. Stream-rewrite each topic's channel.jsonl to strip tool/thinking parts and persist `steps`.
    let channelsScanned = 0;
    let channelsRewritten = 0;
    let linesRewritten = 0;
    let channelBytesBefore = 0;
    let channelBytesAfter = 0;

    for (const entry of topicDirs) {
      const file = join(topicsRoot, entry.name, 'channel.jsonl');
      if (!existsSync(file)) continue;
      channelsScanned++;
      const beforeSize = statSync(file).size;
      channelBytesBefore += beforeSize;

      const tmp = join(topicsRoot, entry.name, `.channel.jsonl.migrate.${process.pid}`);
      const out = dryRun ? null : createWriteStream(tmp, { encoding: 'utf8' });
      let changed = false;
      let afterSize = 0;

      try {
        forEachLine(file, (raw) => {
          let parsed: (Partial<Message> & { op?: string }) | undefined;
          try {
            parsed = JSON.parse(raw) as Partial<Message> & { op?: string };
          } catch {
            const line = `${raw}\n`;
            afterSize += Buffer.byteLength(line);
            if (out) writeLine(out, line);
            return;
          }
          if (parsed.op === 'delete' || !Array.isArray(parsed.parts)) {
            const line = `${raw}\n`;
            afterSize += Buffer.byteLength(line);
            if (out) writeLine(out, line);
            return;
          }
          const hasSteps = parsed.parts.some(isStepPart);
          if (!hasSteps) {
            const line = `${raw}\n`;
            afterSize += Buffer.byteLength(line);
            if (out) writeLine(out, line);
            return;
          }
          changed = true;
          linesRewritten++;
          const clean = dialogueParts(parsed.parts);
          const steps = normalizeSteps(parsed.steps ?? stepSummary(parsed.parts));
          const { steps: _oldSteps, ...rest } = parsed;
          const next = { ...rest, parts: clean, ...(steps ? { steps } : {}) };
          const line = `${JSON.stringify(next)}\n`;
          afterSize += Buffer.byteLength(line);
          if (out) writeLine(out, line);
        });

        if (out) {
          await finishStream(out);
          if (changed) {
            renameSync(tmp, file);
            channelsRewritten++;
          } else {
            unlinkSync(tmp);
          }
        } else if (changed) {
          channelsRewritten++;
        }
        channelBytesAfter += changed ? afterSize : beforeSize;
      } catch (error) {
        if (out) {
          out.destroy();
          if (existsSync(tmp)) unlinkSync(tmp);
        }
        throw error;
      }
    }

    // Drop legacy messages/message_parts/message_turns/message_search tables so the next host startup rebuilds them cleanly,
    // and VACUUM immediately so SQLite reclaims the stripped space.
    if (!dryRun) {
      if (hasMessages) {
        db.exec('DROP TABLE IF EXISTS message_search_fts; DROP TABLE IF EXISTS message_search_keys; DROP TABLE IF EXISTS message_turns; DROP TABLE IF EXISTS message_parts; DROP TABLE IF EXISTS messages;');
      }
      db.exec('VACUUM');
      try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch { /* non-WAL mode */ }
    }

    const dbBytesAfter = statSync(dbPath).size;
    return {
      home,
      dryRun,
      turnsScanned,
      turnsMigrated,
      traceFilesWritten,
      traceBytesWritten,
      orphanTurnTraces,
      channelsScanned,
      channelsRewritten,
      linesRewritten,
      channelBytesBefore,
      channelBytesAfter,
      dbBytesBefore,
      dbBytesAfter,
    };
  } finally {
    db.close();
  }
}

if (import.meta.main) {
  const options = parseArgs(process.argv.slice(2));
  const summary = await migrateHome(options);
  console.log(JSON.stringify({
    ...summary,
    traceWrittenHuman: formatMB(summary.traceBytesWritten),
    channelBeforeHuman: formatMB(summary.channelBytesBefore),
    channelAfterHuman: formatMB(summary.channelBytesAfter),
    dbBeforeHuman: formatMB(summary.dbBytesBefore),
    dbAfterHuman: formatMB(summary.dbBytesAfter),
  }, null, 2));
}
