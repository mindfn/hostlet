/** Turn execution: the lifecycle, persistence and client-event flow of a2a turns. Who is woken, what they are
 * given and where replies go is delivery, in a2a-delivery.ts; this module never touches delivery tables or state. */
import { DatabaseSync } from 'node:sqlite';
import { setImmediate as yieldToLoop } from 'node:timers/promises';
import type { Ctx } from '../runtime/runtime.ts';
import { EMPTY_PARTS, Phase } from '../sdk/hooks.ts';
import { turnAttachments } from './attachments.ts';
import { HttpError } from './entry.ts';
import type { StopScope } from './instances.ts';
import { OWNER_ID } from './members.ts';
import { messageGist, messagesOut, visibleTo, withDeletedRefs } from './messages.ts';
import { addStepSummary, dialogueParts, foldEvent, isStepPart, stepSummary, textOf } from './parts.ts';
import { ensureIndex } from './store.ts';
import { turnClientsSchema } from './turn-clients.ts';
import { appendTurnTrace, readTurnTrace, startTurnTrace, writeTurnTrace } from './turn-traces.ts';
import { TurnFailureError } from './types.ts';
import type { InstanceEvent, Message, Part, SessionRefresh, TurnFailure, TurnInput, Usage } from './types.ts';
import { errorText, log, newId } from './util.ts';
import type { A2A, LiveTurn, OpenTurnOptions, PreparedInput, Row, RunningTurn, SavedTurnMeta, StalledInput, TextMessage, TurnKernelHooks, TurnRecord, TurnRef, TurnSummary, TurnTrace } from './a2a-types.ts';
import {
  NO_REPLY, configuredModel, deferred, independent, pairKey, priorReply,
  processMessages, replyVisibility, revisedReply, stopReason, textMessage, turnInputParts, turnSessionParts,
} from './a2a-types.ts';

/** How long reading usage may hold the event loop before giving way. */
const BATCH_SLICE_MS = 8;

function paragraphEnd(text: string, from: number): number {
  let end = text.lastIndexOf('\n');
  while (end >= from && end > 0) {
    const previous = text.lastIndexOf('\n', end - 1);
    if (previous < 0) break;
    if (!text.slice(previous + 1, end).trim()) return end + 1;
    end = previous;
  }
  return 0;
}

/** Strip a terminal control line from the last client reply without dropping its tool or card parts. */
function silentTail(parts: Part[], start: number, separator: string, allClaimed: boolean): Part[] | undefined {
  const tail = parts.slice(start);
  const text = tail.flatMap((part) => part.type === 'text' ? [part.text] : []).join(separator).trimEnd();
  const line = text.lastIndexOf('\n') + 1;
  if (text.slice(line).trimStart() !== NO_REPLY) return;

  let remain = allClaimed ? 0 : text.slice(0, line).trimEnd().length;
  return [...parts.slice(0, start), ...tail.flatMap<Part>((part) => {
    if (part.type !== 'text') return [part];
    if (remain <= 0) return [];
    const clipped = remain < part.text.length ? { ...part, text: part.text.slice(0, remain) } : part;
    remain -= part.text.length + separator.length;
    return [clipped];
  })];
}

export type TurnKernel = ReturnType<typeof createTurnKernel>;

export const createTurnKernel = (ctx: Ctx, hooks: TurnKernelHooks) => {
  const store = ctx.get('store');
  const { db } = store;
  const members = ctx.get('members');
  const topics = ctx.get('topics');
  const messages = ctx.get('messages');
  const instances = ctx.get('instances');
  const push = ctx.get('push');
  db.exec(`
    CREATE TABLE IF NOT EXISTS a2a_turns (
      id TEXT PRIMARY KEY, topic_id TEXT NOT NULL, member_id TEXT NOT NULL, status TEXT NOT NULL, origin TEXT NOT NULL,
      reply_id TEXT NOT NULL, usage TEXT, error TEXT, depth INTEGER NOT NULL DEFAULT 0,
      started_at INTEGER NOT NULL, ended_at INTEGER, dispatched_at INTEGER, session_id TEXT, model TEXT, trace TEXT
    );
    DROP TABLE IF EXISTS a2a_route_boundaries;
    DROP INDEX IF EXISTS a2a_turns_ended;
    ${turnClientsSchema}
  `);
  for (const ddl of [
    'CREATE INDEX a2a_turns_topic ON a2a_turns (topic_id, started_at)',
    'CREATE INDEX a2a_turns_bills ON a2a_turns (ended_at, id, topic_id, member_id, session_id, model, usage) WHERE ended_at IS NOT NULL',
    'CREATE INDEX a2a_turns_topic_member_session ON a2a_turns (topic_id, member_id, session_id, started_at, ended_at)',
    'CREATE INDEX a2a_turns_topic_member_latest ON a2a_turns (topic_id, member_id, started_at)',
    'CREATE INDEX a2a_turns_topic_member_usage ON a2a_turns (topic_id, member_id, session_id, started_at) WHERE usage IS NOT NULL',
    'CREATE INDEX a2a_turns_topic_replies ON a2a_turns (topic_id, reply_id, started_at, id)',
    'CREATE INDEX a2a_turns_member_latest ON a2a_turns (member_id, started_at)',
  ]) ensureIndex(store, ddl);
  const key = pairKey;
  const saveTurnModel = db.prepare('UPDATE a2a_turns SET model = ? WHERE id = ?');
  const saveTurnClient = db.prepare('INSERT INTO a2a_turn_clients (turn_id, client) VALUES (?, ?)');

  const running = new Map<string, RunningTurn>();
  const settling = new Set<string>();

  const idleWaiters = new Map<string, (() => void)[]>();
  const textMessageOf = new WeakMap<Part, string>();
  const pendingStarts = new Map<RunningTurn, { event: { turn: LiveTurn }; timer: ReturnType<typeof setImmediate> }>();
  const pendingSends = new Set<ReturnType<typeof setImmediate>>();
  const clearPendingWork = () => {
    for (const { timer } of pendingStarts.values()) clearImmediate(timer);
    pendingStarts.clear();
    for (const timer of pendingSends) clearImmediate(timer);
    pendingSends.clear();
  };
  ctx.effect(clearPendingWork);
  const emitTurnStarted = (live: RunningTurn) => {
    const pending = pendingStarts.get(live);
    if (!pending) return;
    clearImmediate(pending.timer);
    pendingStarts.delete(live);
    if (stopped || running.get(key(live.topicId, live.memberId)) !== live) return;
    ctx.runtime.emit('turn.started', pending.event);
  };
  // Once the host is stopping nothing new is started: the store may already be closed.
  let stopped = false;

  const readTurnSummary = (row: Row): TurnSummary => ({
    id: row.id as string,
    status: row.status === 'interrupted' ? 'failed' : row.status as TurnRecord['status'],
    replyId: row.reply_id as string,
    error: row.error as string | null,
    startedAt: row.started_at as number,
    endedAt: row.ended_at as number | null,
    sessionId: row.session_id as string | null,
  });
  const readUsage = (row: Row): Usage | null => {
    // Rows from before 0.1.0-alpha.11 carry a marker of their own.
    const saved = row.usage ? JSON.parse(row.usage as string) as (Usage & { _inputFormat?: 'inclusive' }) | null : null;
    if (!saved) return null;
    const { _inputFormat, ...usage } = saved;
    return usage;
  };
  const billColumns = `t.id, t.topic_id, t.member_id, t.session_id,
    COALESCE(t.model, json_extract(t.usage, '$.model')) AS model, t.ended_at, t.usage, c.client`;
  const billRange = `FROM a2a_turns t LEFT JOIN a2a_turn_clients c ON c.turn_id = t.id
    WHERE t.ended_at >= ? AND t.ended_at < ?`;
  /* What is handed out while it is read gets a statement per reading: iterating a statement again ends the reading still
     open on it, and callers read side by side. */
  const settledBills = () => db.prepare(`SELECT ${billColumns}, t.status, t.reply_id, t.started_at,
    json_extract(t.trace, '$.failure') AS trace_failure,
    json_extract(t.trace, '$.modelMismatch') AS trace_model_mismatch ${billRange}`);
  const readBill = (row: Row) => ({
    id: row.id as string, topicId: row.topic_id as string, memberId: row.member_id as string,
    sessionId: row.session_id as string | null, model: (row.model as string | null) ?? null,
    endedAt: row.ended_at as number, usage: readUsage(row), client: row.client as string | null,
  });
  const memberAttempts = db.prepare(`SELECT id, status, reply_id, error, started_at, ended_at, session_id,
    json_extract(trace, '$.delivered') AS inputs, json_extract(trace, '$.deferred') AS postponed
    FROM a2a_turns WHERE topic_id = ? AND member_id = ? AND origin = 'host' ORDER BY started_at DESC, rowid DESC`);
  /** For each input, the last attempt this member was handed it in, and whether that attempt put it off. A member's
   * attempts in a topic never overlap, so one that ended before the oldest input was published ends the search. */
  const lastAttempts = (topicId: string, memberId: string, ids: Iterable<string>) => {
    const found = new Map<string, { row: Row; postponed: boolean }>(), wanted = new Set(ids);
    if (!wanted.size) return found;
    const list = (raw: unknown) => JSON.parse((raw as string | null) ?? '[]') as string[];
    const oldest = Math.min(...[...wanted].map((id) => messages.stored(id, { includeDeleted: true })?.createdAt ?? -Infinity));
    for (const row of memberAttempts.iterate(topicId, memberId) as Iterable<Row>) {
      if (row.ended_at !== null && (row.ended_at as number) < oldest) break;
      const postponed = list(row.postponed);
      for (const id of list(row.inputs)) if (wanted.delete(id)) found.set(id, { row, postponed: postponed.includes(id) });
      if (!wanted.size) break;
    }
    return found;
  };
  const failedInputs = (topicId: string, memberId: string, ids: ReadonlySet<string>) => {
    const failed = new Map<string, StalledInput>(), postponed = new Set<string>();
    for (const [id, last] of lastAttempts(topicId, memberId, ids)) {
      const { status, reply_id: replyId } = last.row;
      if (last.postponed) postponed.add(id);
      else if (status === 'failed' || status === 'canceled') failed.set(id, { state: status, replyId: replyId as string });
    }
    return { failed, postponed };
  };
  const latestMemberModel = db.prepare(`SELECT id, COALESCE(model, json_extract(usage, '$.model')) AS model,
    COALESCE(ended_at, started_at) AS at
    FROM a2a_turns
    WHERE member_id = ? AND COALESCE(model, json_extract(usage, '$.model')) IS NOT NULL
      AND COALESCE(model, json_extract(usage, '$.model')) != ''
    ORDER BY started_at DESC, rowid DESC LIMIT 1`);
  const modelOfTurn = db.prepare(`SELECT COALESCE(model, json_extract(usage, '$.model')) AS model FROM a2a_turns WHERE id = ?`);
  const readMeta = (row: Row): SavedTurnMeta => {
    const parsed = JSON.parse(row.trace as string) as SavedTurnMeta;
    return {
      read: parsed.read,
      delivered: parsed.delivered,
      deferred: parsed.deferred,
      replies: parsed.replies,
      ...(parsed.preview ? { preview: parsed.preview } : {}),
      // Traces written before failure classes were removed can still carry other values; only the session boundary remains.
      ...(parsed.failure === 'session' ? { failure: parsed.failure } : {}),
      ...(parsed.modelMismatch ? { modelMismatch: parsed.modelMismatch } : {}),
      ...(parsed.prior ? { prior: parsed.prior } : {}),
      ...(parsed.followUpOf ? { followUpOf: parsed.followUpOf } : {}),
    };
  };
  const saveTurnParts = (topicId: string, turnId: string, parts: readonly Part[]) => {
    const topic = topics.get(topicId);
    if (topic) writeTurnTrace(topic.dir, turnId, parts);
  };
  const appendTurnParts = (topicId: string, turnId: string, parts: readonly Part[]) => {
    const topic = topics.get(topicId);
    if (topic) appendTurnTrace(topic.dir, turnId, parts);
  };
  const loadTurnParts = (topicId: string, turnId: string): Part[] | undefined => {
    const topic = topics.get(topicId);
    return topic ? readTurnTrace(topic.dir, turnId) : undefined;
  };
  const turnColumns = 'id, topic_id, member_id, status, origin, reply_id, usage, error, depth, started_at, ended_at, dispatched_at, session_id, model, trace';
  const aliasedTurnColumns = 't.id, t.topic_id, t.member_id, t.status, t.origin, t.reply_id, t.usage, t.error, t.depth, t.started_at, t.ended_at, t.dispatched_at, t.session_id, t.model, t.trace';
  const saveTrace = db.prepare('UPDATE a2a_turns SET trace = ? WHERE id = ?');
  const turnById = db.prepare(`SELECT ${turnColumns} FROM a2a_turns WHERE id = ?`);
  const replyTurns = db.prepare('SELECT id, topic_id, member_id, status, trace FROM a2a_turns WHERE topic_id = ? AND reply_id = ? ORDER BY started_at, id');
  const latestTurn = db.prepare('SELECT id FROM a2a_turns WHERE topic_id = ? AND member_id = ? ORDER BY started_at DESC, rowid DESC LIMIT 1');
  const selectTurnSummaries = () => db.prepare(`SELECT id, member_id, status, reply_id, error, started_at, ended_at, session_id, usage
    FROM a2a_turns WHERE topic_id = ? ORDER BY started_at DESC, rowid DESC`);
  // A participant's turns, counted as the reader may see them: `hidden` (JSON ids) are left out. With nothing hidden the
  // statements stay on their covering indexes.
  const turnsSeen = (hidden: boolean) => hidden ? ' AND id NOT IN (SELECT value FROM json_each(?))' : '';
  const participantStatements = (hidden: boolean) => ({
    sessionStats: db.prepare(`SELECT member_id, session_id,
      COUNT(*) AS turn_count, MIN(started_at) AS first_at, MAX(MAX(started_at, COALESCE(ended_at, 0))) AS last_at
      FROM a2a_turns WHERE topic_id = ?${turnsSeen(hidden)} GROUP BY member_id, session_id`),
    sessionStatsExcluding: db.prepare(`SELECT session_id,
      COUNT(*) AS turn_count, MIN(started_at) AS first_at, MAX(MAX(started_at, COALESCE(ended_at, 0))) AS last_at
      FROM a2a_turns WHERE topic_id = ? AND member_id = ? AND id != ?${turnsSeen(hidden)} GROUP BY session_id`),
    latestTurn: db.prepare(`SELECT id, member_id, status, reply_id, error, started_at, ended_at, session_id
      FROM a2a_turns WHERE topic_id = ? AND member_id = ?${turnsSeen(hidden)} ORDER BY started_at DESC, rowid DESC LIMIT 1`),
    latestUsage: db.prepare(`SELECT usage
      FROM a2a_turns WHERE topic_id = ? AND member_id = ? AND session_id = ? AND usage IS NOT NULL${turnsSeen(hidden)}
      ORDER BY started_at DESC, rowid DESC LIMIT 1`),
  });
  const participantQueries = { all: participantStatements(false), seen: participantStatements(true) };
  const selectTopicTurnReplies = db.prepare('SELECT id, member_id, reply_id FROM a2a_turns WHERE topic_id = ?');
  const selectTurnInputs = db.prepare(`SELECT id, json_extract(trace, '$.read') AS read, json_extract(trace, '$.delivered') AS delivered
    FROM a2a_turns WHERE id IN (SELECT value FROM json_each(?))`);
  const selectTurnTiming = db.prepare('SELECT session_id, started_at, ended_at FROM a2a_turns WHERE topic_id = ? AND member_id = ? AND id = ?');
  const replyModels = db.prepare(`
    SELECT t.id, t.reply_id, COALESCE(t.model, json_extract(t.usage, '$.model')) AS model,
      json_extract(t.trace, '$.modelMismatch') AS model_mismatch
      FROM json_each(?) AS wanted JOIN a2a_turns AS t ON t.id = wanted.value
  `);
  const withReplyModels: A2A['withReplyModels'] = (items) => {
    const ids = items.flatMap(({ turnId }) => turnId ? [turnId] : []);
    if (!ids.length) return items;
    const rows = replyModels.all(JSON.stringify([...new Set(ids)])) as Row[];
    const byTurn = new Map(rows.map((row) => [row.id, row]));
    return items.map((message) => {
      const row = byTurn.get(message.turnId ?? '');
      if (!row || !row.reply_id || row.reply_id !== message.id || typeof row.model !== 'string' || !row.model) return message;
      return { ...message, model: row.model, ...(row.model_mismatch ? { modelMismatch: row.model_mismatch as string } : {}) };
    });
  };
  const sameDialoguePart = (a: Part, b: Part): boolean => {
    if (a.type !== b.type) return false;
    if (a.type === 'text' && b.type === 'text') return a.text === b.text;
    if (a.type === 'card' && b.type === 'card') return a.ask === b.ask && a.kind === b.kind;
    if (a.type === 'reference' && b.type === 'reference') return a.dir === b.dir && a.address === b.address;
    if (a.type === 'excerpt' && b.type === 'excerpt') return a.text === b.text && a.url === b.url;
    return false;
  };
  const alignDialogue = (authoritative: readonly Part[], from: number, attemptDialogue: readonly Part[]): number => {
    if (!attemptDialogue.length) return from;
    for (let i = from; i <= authoritative.length - attemptDialogue.length; i++) {
      if (attemptDialogue.every((part, offset) => sameDialoguePart(authoritative[i + offset]!, part))) return i;
    }
    for (let i = from; i < authoritative.length; i++) {
      if (sameDialoguePart(authoritative[i]!, attemptDialogue[0]!)) return i;
    }
    return -1;
  };
  const withReplyDetail: A2A['withReplyDetail'] = (message) => {
    if (!message.id) return message;
    const rows = replyTurns.all(message.topicId, message.id) as Row[];
    const persisted = messages.turnsOf(message.id);
    const rowByTurn = new Map<string, { active?: RunningTurn; priorParts?: number }>();
    for (const row of rows) {
      const turnId = row.id as string;
      const active = row.status === 'running' ? running.get(key(row.topic_id as string, row.member_id as string)) : undefined;
      const priorParts = row.trace ? readMeta(row).prior?.parts : undefined;
      rowByTurn.set(turnId, { active: active?.turnId === turnId ? active : undefined, priorParts });
    }
    // Persisted channel order (rebuilt into message_turns) is the durable attempt chain; enrich with live/a2a_turns state
    // and append any turns recorded only in a2a_turns (e.g. not yet flushed to channel.jsonl).
    const sources: { turnId: string; active?: RunningTurn; priorParts?: number }[] = [];
    const seen = new Set<string>();
    for (const item of persisted) {
      const liveInfo = rowByTurn.get(item.turnId);
      sources.push({
        turnId: item.turnId,
        active: liveInfo?.active,
        priorParts: liveInfo?.priorParts ?? item.priorParts,
      });
      seen.add(item.turnId);
    }
    for (const row of rows) {
      const turnId = row.id as string;
      if (seen.has(turnId)) continue;
      const liveInfo = rowByTurn.get(turnId);
      sources.push({ turnId, active: liveInfo?.active, priorParts: liveInfo?.priorParts });
      seen.add(turnId);
    }
    if (!sources.length) return message;
    const { steps: _steps, ...base } = message;
    const authoritative = message.parts;
    const merged: Part[] = [];
    let authIndex = 0;
    for (const source of sources) {
      const attempt = source.active ? publishedParts(source.active) : loadTurnParts(message.topicId, source.turnId);
      if (!attempt?.length) continue;
      if (source.priorParts !== undefined) {
        const floor = Math.min(source.priorParts, authoritative.length);
        if (floor > authIndex) {
          merged.push(...authoritative.slice(authIndex, floor));
          authIndex = floor;
        }
      }
      if (source.active) {
        // Sampling a running attempt no longer checkpoints its dialogue into message.parts, so live parts are
        // authoritative for this attempt; keep any already revised parts from message.parts and append newer live ones.
        for (const part of attempt) {
          if (isStepPart(part)) {
            merged.push(part);
            continue;
          }
          if (authIndex < authoritative.length && sameDialoguePart(authoritative[authIndex]!, part)) {
            merged.push(authoritative[authIndex++]!);
          } else {
            merged.push(part);
          }
        }
        continue;
      }
      const aligned = alignDialogue(authoritative, authIndex, dialogueParts(attempt));
      if (aligned > authIndex) {
        merged.push(...authoritative.slice(authIndex, aligned));
        authIndex = aligned;
      }
      for (const part of attempt) {
        if (isStepPart(part)) {
          merged.push(part);
          continue;
        }
        if (authIndex < authoritative.length && sameDialoguePart(authoritative[authIndex]!, part)) {
          merged.push(authoritative[authIndex++]!);
        }
      }
    }
    if (authIndex < authoritative.length) merged.push(...authoritative.slice(authIndex));
    return { ...base, parts: merged };
  };
  const pendingText: Part = { type: 'text', text: '' };
  const pendingFrom = (live: RunningTurn) => {
    const message = live[textMessage];
    return message?.prefix === undefined ? undefined : message.start;
  };
  const publishedParts = (live: RunningTurn, parts = live.parts) => {
    const from = pendingFrom(live);
    // Keep the same part positions in snapshots and the stream, even when tools split a candidate.
    return from === undefined ? parts : parts.map((part, i) => i >= from && part.type === 'text' ? pendingText : part);
  };
  const buildTurnRecord = (row: Row, meta: SavedTurnMeta, parts: Part[], compact = false): TurnRecord => {
    const live = row.status === 'running' ? running.get(key(row.topic_id as string, row.member_id as string)) : undefined;
    const effectiveParts = live?.turnId === row.id ? publishedParts(live) : parts;
    const trace: TurnTrace = { parts: effectiveParts, read: meta.read, delivered: meta.delivered, deferred: meta.deferred, ...(meta.replies && { replies: meta.replies }) };
    const preview = !compact ? undefined : live?.turnId === row.id
      ? { content: textOf(effectiveParts).slice(0, 120), steps: stepSummary(effectiveParts) }
      : meta.preview ?? { content: '', steps: { count: 0, tools: 0, failed: 0 } };
    return {
      ...readTurnSummary(row),
      ...(meta.failure ? { failure: meta.failure } : {}),
      ...(meta.modelMismatch ? { modelMismatch: meta.modelMismatch } : {}),
      ...(row.status === 'interrupted' ? { interrupted: true as const } : {}),
      ...(meta.followUpOf ? { followUpOf: meta.followUpOf } : {}),
      topicId: row.topic_id as string,
      memberId: row.member_id as string,
      origin: row.origin as TurnRecord['origin'],
      model: row.model as string | null,
      usage: readUsage(row),
      depth: row.depth as number,
      dispatchedAt: row.dispatched_at as number | null,
      ...(preview ? { preview } : {}),
      trace,
    };
  };
  const readTurn = (row: Row, loadedParts?: Part[]): TurnRecord => {
    const meta = readMeta(row);
    const live = row.status === 'running' ? running.get(key(row.topic_id as string, row.member_id as string)) : undefined;
    const parts = loadedParts ?? (live?.turnId === row.id ? publishedParts(live) : (loadTurnParts(row.topic_id as string, row.id as string) ?? []));
    return buildTurnRecord(row, meta, parts, false);
  };
  const readTurnPreview = (row: Row): TurnRecord => buildTurnRecord(row, readMeta(row), [], true);
  /** What this attempt has settled: its exact independent replies, and on success what its default reply takes. */
  const settledBy = (live: RunningTurn, completed: boolean) => {
    const ids = new Set([...live[independent].claimed, ...(completed ? live.read : [])]);
    const ordered = live.delivered.filter((id) => ids.delete(id));
    return [...ordered, ...ids];
  };
  const traceOf = (live: RunningTurn, parts: Part[], completed: boolean): TurnTrace =>
    ({ parts, read: settledBy(live, completed), delivered: [...live.delivered], deferred: [...live[deferred]] });
  const savedMetaOf = (live: RunningTurn, parts = live.parts, extra: Partial<SavedTurnMeta> = {}): SavedTurnMeta => ({
    read: settledBy(live, false),
    delivered: [...live.delivered],
    deferred: [...live[deferred]],
    replies: live[independent].posted,
    preview: { content: textOf(parts).slice(0, 120), steps: stepSummary(parts) },
    ...(live.followUpOf ? { followUpOf: live.followUpOf } : {}),
    ...(live[priorReply] ? { prior: { parts: live[priorReply].parts.length, ...(live[priorReply].steps ? { steps: live[priorReply].steps } : {}) } } : {}),
    ...extra,
  });
  const replyParts = (live: RunningTurn, parts = live.parts) =>
    live[priorReply] ? [...live[priorReply].parts, ...parts] : parts;
  // Save the accumulated public reply together with the raw output of this attempt.
  const checkpoint = (live: RunningTurn, parts = live.parts) => {
    appendTurnParts(live.topicId, live.turnId, parts);
    const publicSteps = addStepSummary(live[priorReply]?.steps, stepSummary(parts));
    store.tx(() => {
      if (live.messageId) messages.checkpointReply(live.messageId, publicSteps);
      saveTrace.run(JSON.stringify(savedMetaOf(live, parts)), live.turnId);
    });
  };
  const settleParts = (parts: Part[], completed: boolean): Part[] =>
    parts.map((part) =>
      part.type === 'tool' && part.status === 'running' ? { ...part, status: completed ? 'done' : 'failed' } : part);
  const turnFilters = `
    FROM a2a_turns AS t LEFT JOIN json_each(?) AS preparing ON preparing.key = t.id
    WHERE t.topic_id = ? AND (? IS NULL OR t.member_id = ?)
      AND (? IS NULL OR t.id = ?)
      AND (? IS NULL OR COALESCE(NULLIF(t.session_id, ''), preparing.value) = ?)
      AND (? = 0 OR COALESCE(NULLIF(t.session_id, ''), preparing.value) IS NULL)
      AND (? IS NULL OR (t.started_at, t.rowid) < (SELECT b.started_at, b.rowid FROM a2a_turns AS b WHERE b.id = ?))
    ORDER BY t.started_at DESC, t.rowid DESC LIMIT ?
  `;
  const filteredTurns = db.prepare(`SELECT ${aliasedTurnColumns} ${turnFilters}`);
  const logFailed = (turn: TurnRecord) =>
    log('a2a', `turn failed: topic=${turn.topicId} member=${members.get(turn.memberId)?.name ?? turn.memberId} reply=${turn.replyId} dispatched=${turn.dispatchedAt !== null} reason=${turn.error ?? 'unknown'}`);

  // Close replies left open by the previous host. Other startup handlers can claim their turns before catch-up.
  const reconcileInterrupted = (): { turn: TurnRecord }[] => {
    const interruptedReason = '宿主停止时这一轮还在进行';
    const failInterrupted = db.prepare("UPDATE a2a_turns SET status = 'interrupted', error = ?, ended_at = ?, trace = ? WHERE id = ?");
    for (const open of messages.openReplies()) {
      const row = open.turnId ? turnById.get(open.turnId) as Row | undefined : undefined;
      const savedMeta = row?.status === 'running' ? readMeta(row) : undefined;
      const savedParts = row?.status === 'running' ? loadTurnParts(open.topicId, open.turnId!) : undefined;
      const settledAttempt = savedParts ? settleParts(savedParts, false) : undefined;
      const priorParts = savedMeta?.prior ? open.parts.slice(0, savedMeta.prior.parts) : [];
      const finalParts = settledAttempt ? [...priorParts, ...dialogueParts(settledAttempt)] : dialogueParts(open.parts);
      const finalSteps = settledAttempt
        ? addStepSummary(savedMeta?.prior?.steps, stepSummary(settledAttempt))
        : open.steps;
      if (settledAttempt && open.turnId) saveTurnParts(open.topicId, open.turnId, settledAttempt);
      messages.closeReply(open.id, {
        content: textOf(finalParts), parts: finalParts, steps: finalSteps, status: 'failed', reason: interruptedReason, read: [],
      }, () => {
        if (!savedMeta || !open.turnId) return;
        const fallbackParts = open.parts.slice(savedMeta.prior?.parts ?? 0);
        const preview = settledAttempt
          ? { content: textOf(settledAttempt).slice(0, 120), steps: stepSummary(settledAttempt) }
          : savedMeta.preview ?? { content: textOf(fallbackParts).slice(0, 120), steps: stepSummary(fallbackParts) };
        const meta: SavedTurnMeta = {
          read: savedMeta.read,
          delivered: savedMeta.delivered,
          deferred: savedMeta.deferred,
          replies: savedMeta.replies,
          preview,
          ...(savedMeta.prior ? { prior: savedMeta.prior } : {}),
          ...(savedMeta.followUpOf ? { followUpOf: savedMeta.followUpOf } : {}),
        };
        failInterrupted.run(interruptedReason, Date.now(), JSON.stringify(meta), open.turnId);
      });
      if (row?.status === 'running') logFailed({ ...readTurn(row, settledAttempt), error: interruptedReason });
    }
    const failRunning = db.prepare("UPDATE a2a_turns SET status = 'failed', error = ?, ended_at = ?, trace = ? WHERE id = ?");
    const stillRunning = db.prepare(`SELECT ${turnColumns} FROM a2a_turns WHERE status = 'running'`).all() as Row[];
    for (const row of stillRunning) {
      const topicId = row.topic_id as string, turnId = row.id as string;
      const savedMeta = row.trace ? readMeta(row) : undefined;
      const savedParts = loadTurnParts(topicId, turnId);
      const settledAttempt = savedParts ? settleParts(savedParts, false) : undefined;
      if (settledAttempt) saveTurnParts(topicId, turnId, settledAttempt);
      const meta: SavedTurnMeta = savedMeta ? {
        read: savedMeta.read,
        delivered: savedMeta.delivered,
        deferred: savedMeta.deferred,
        replies: savedMeta.replies,
        preview: settledAttempt
          ? { content: textOf(settledAttempt).slice(0, 120), steps: stepSummary(settledAttempt) }
          : savedMeta.preview,
        ...(savedMeta.prior ? { prior: savedMeta.prior } : {}),
        ...(savedMeta.followUpOf ? { followUpOf: savedMeta.followUpOf } : {}),
      } : { read: [], delivered: [], deferred: [] };
      failRunning.run(interruptedReason, Date.now(), JSON.stringify(meta), turnId);
      logFailed({ ...readTurn(row, settledAttempt), status: 'failed', error: interruptedReason });
    }
    const recoverable = db.prepare(`SELECT ${turnColumns} FROM a2a_turns WHERE status = 'interrupted' ORDER BY started_at DESC, rowid DESC`);
    const found: { turn: TurnRecord }[] = [];
    for (const row of recoverable.all() as Row[]) {
      if (!row.reply_id || messages.stored(row.reply_id as string)?.turnId !== row.id) continue;
      const turn = readTurn(row);
      if (turn.followUpOf) continue;
      if (!found.some((item) => item.turn.topicId === turn.topicId && item.turn.memberId === turn.memberId)) found.push({ turn });
    }
    return found;
  };

  /* A turn's stream and model belong to its topic: connections that do not look at it get none. Its end gets there
     light (who is no longer at work, for the side column); its start is light already and goes to everyone. */
  const pushTurn = (live: RunningTurn, event: string, payload: unknown) => {
    if (!visibleTo(live[replyVisibility], OWNER_ID)) return;
    if (event === 'turn.started') return push.send(event, payload);
    const turn = (payload as { turn?: { topicId: string; memberId: string; turnId?: string; id?: string; replyId?: string } }).turn;
    const light = event === 'turn.ended' && turn
      ? { turn: { topicId: turn.topicId, memberId: turn.memberId, ...(turn.turnId ? { turnId: turn.turnId } : {}), ...(turn.id ? { id: turn.id } : {}), ...(turn.replyId ? { replyId: turn.replyId } : {}) } }
      : undefined;
    push.send(event, payload, undefined, { topic: live.topicId, ...(light ? { light } : {}) });
  };

  const openTurn = (topicId: string, memberId: string, origin: 'host' | 'self', depth: number,
    opts: OpenTurnOptions = {}): RunningTurn => {
    const turnId = opts.turnId ?? newId('turn');
    const { replyTo, thread, previous } = opts;
    const startedAt = Date.now();
    const model = members.get(memberId)?.options.model;
    const live = store.tx((): RunningTurn => {
      const { delivered, read } = opts.inputs ?? { delivered: [], read: [] };
      const reply = opts.reply === false ? undefined
        : previous ? messages.reopenReply(previous.reply.id, turnId)
          : messages.openReply({ topicId, memberId, turnId, replyTo: thread ? replyTo : undefined, visibility: opts.visibility });
      const messageId = reply?.id ?? '';
      const attempt: RunningTurn = {
        turnId, topicId, memberId, messageId, origin, depth, parts: [], startedAt, replyTo, thread,
        delivered, read: [...read], unclaimed: [...delivered],
        ...(opts.followUpOf ? { followUpOf: opts.followUpOf } : {}),
        ...(previous && reply ? { [priorReply]: reply, seq: reply.seq! } : {}),
        [configuredModel]: typeof model === 'string' ? model.trim() : undefined,
        [replyVisibility]: reply ? reply.visibility : opts.visibility,
        [deferred]: new Set(),
        [processMessages]: new Set(),
        [independent]: { posted: [], claimed: new Set(), outsideRead: new Set() },
        [turnInputParts]: EMPTY_PARTS,
        ...(origin === 'self' ? { [turnSessionParts]: instances.sessionPromptParts(topicId, memberId) } : {}),
      };
      db.prepare('INSERT INTO a2a_turns (id, topic_id, member_id, status, origin, reply_id, depth, started_at, trace) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(turnId, topicId, memberId, 'running', origin, messageId, depth, startedAt, JSON.stringify(savedMetaOf(attempt)));
      opts.onOpened?.();
      if (opts.client !== undefined) saveTurnClient.run(turnId, opts.client);
      return attempt;
    });
    running.set(key(topicId, memberId), live);
    const topic = topics.get(topicId);
    if (topic) startTurnTrace(topic.dir, turnId);
    const event = { turn: withDeletedRefs(messages, [liveView(live)])[0]! };
    pushTurn(live, 'turn.started', event);
    // Defer plugin turn.started listeners off the synchronous send/HTTP path; sendTurn flushes it before turn.init.
    const timer = setImmediate(() => emitTurnStarted(live));
    pendingStarts.set(live, { event, timer });
    return live;
  };

  const finalize = (live: RunningTurn, outcome: 'completed' | 'failed' | 'canceled', error?: string, failure?: TurnFailure, sessionId?: string) => {
    const k = key(live.topicId, live.memberId);
    if (stopped || running.get(k) !== live || settling.has(k)) return;
    settling.add(k);
    let replyStatus: Message['status'] | undefined;
    try {
      replyStatus = settleTurn(live, outcome, error, failure, sessionId);
    } finally {
      settling.delete(k);
    }
    hooks.onTurnIdle(live.topicId, live.messageId && replyStatus === 'canceled' ? { canceledMemberId: live.memberId } : undefined);
  };

  const processText = (live: RunningTurn): Set<Part> => {
    const found = new Set<Part>();
    if (!live[processMessages].size) return found;
    for (const part of live.parts) {
      const message = textMessageOf.get(part);
      if (part.type === 'text' && message !== undefined && live[processMessages].has(message)) found.add(part);
    }
    return found;
  };

  const settleTurn = (live: RunningTurn, outcome: 'completed' | 'failed' | 'canceled', error?: string, failure?: TurnFailure, sessionId?: string) => {
    const { topicId, memberId, turnId } = live;
    const k = key(topicId, memberId);
    const pendingStart = pendingStarts.get(live);
    if (pendingStart) {
      clearImmediate(pendingStart.timer);
      pendingStarts.delete(live);
    }
    ctx.runtime.emit('turn.closing', { turn: live });
    running.delete(k);
    const last = live[textMessage];
    const completed = outcome === 'completed';
    const hasSlot = Boolean(live.messageId);
    const fullyClaimed = live[independent].claimed.size > 0 && live.read.length === 0;
    const allClaimed = completed && fullyClaimed;
    const controlled = completed && last ? silentTail(live.parts, last.start, last.id === undefined ? '\n\n' : '',
      allClaimed) : undefined;
    const settled = controlled ?? live.parts;
    const parts = settleParts(settled, completed);
    // A client that claimed every addressed message speaks with the text of its answer, not with what it wrote in
    // the messages that ran tools. Keep that in the trace; the reply carries only the text of answer messages.
    // A slotless turn has no local inputs to claim; once it has posted by itself and closes with NO_REPLY, strip narration.
    const answered = !hasSlot && !!controlled && live[independent].posted.some((entry) => entry.kind === 'post');
    const narration = answered ? new Set(parts.filter((part) => part.type === 'text')) : allClaimed ? processText(live) : new Set<Part>();
    const spoken = narration.size ? parts.filter((part) => !(part.type === 'text' && narration.has(part))) : parts;
    const text = textOf(spoken);
    const previous = live[priorReply];
    const visibility = live[replyVisibility];
    const quiet = outcome === 'completed' && !text;
    // A positioned reply and a reply with a durable card both keep their address.
    const durable = quiet && (previous || live[revisedReply]);
    const defaultFloor = live.thread ?? live.replyTo;
    // A cross-topic relay receipt never absorbs default settlement. Check only the last non-relay independent post
    // (if it was deleted, settle in place instead of falling back to an earlier post). While unclaimed default-scope
    // reads remain, neither an off-floor post nor an independent post answering another message may absorb them.
    const lastPost = hasSlot && quiet && !durable ? live[independent].posted.findLast((entry) => entry.kind !== 'relay') : undefined;
    const candidate = lastPost?.messageId ? messages.stored(lastPost.messageId) : undefined;
    const target = candidate && (live.read.length === 0
      || (defaultFloor !== undefined && (candidate.thread ?? candidate.id) === defaultFloor && !candidate.read.length
        && (!lastPost!.replyTo || lastPost!.replyTo === live.replyTo)))
      ? candidate : undefined;
    const expected = live[configuredModel];
    const modelMismatch = expected && live.model && live.model !== expected ? expected : undefined;
    const closeTurn = (replyId: string, trace: TurnTrace) => {
      hooks.onTurnSettled(live, outcome, outcome === 'completed' ? live.read : []);
      db.prepare('UPDATE a2a_turns SET reply_id = ?, status = ?, usage = ?, error = ?, ended_at = ?, session_id = COALESCE(session_id, ?), trace = ? WHERE id = ?')
        .run(replyId, outcome, live.usage ? JSON.stringify(live.usage) : null, error ?? null, Date.now(),
          sessionId ?? instances.session(live.topicId, live.memberId) ?? null,
          JSON.stringify(savedMetaOf(live, trace.parts, {
            read: trace.read,
            modelMismatch,
            ...(outcome === 'failed' && failure ? { failure } : {}),
          })), live.turnId);
    };
    let message: Message;
    let tooDeep = false;
    let finalVisibility = visibility;
    let finalTurnParts: Part[] = parts;
    if (target) {
      const postedParts = target.content && !target.parts.some((part) => part.type === 'text')
        ? [{ type: 'text' as const, text: target.content }, ...target.parts] : target.parts;
      finalTurnParts = [...postedParts, ...parts];
      saveTurnParts(live.topicId, live.turnId, finalTurnParts);
      message = store.tx(() => {
        messages.discardReply(live.messageId);
        closeTurn(target.id, traceOf(live, finalTurnParts, true));
        return messages.attachTurn(target.id, {
          turnId: live.turnId,
          parts: [...target.parts, ...dialogueParts(spoken)],
          steps: addStepSummary(target.steps, stepSummary(spoken)),
          read: [...new Set([...target.read, ...live.read])],
        });
      });
    } else if (!hasSlot) {
      // No local reply slot: keep the turn and its trace here, and hand the in-memory result to `turn.ended` listeners.
      saveTurnParts(topicId, turnId, finalTurnParts);
      message = store.tx(() => {
        closeTurn('', traceOf(live, finalTurnParts, completed));
        return {
          id: '',
          topicId,
          seq: null,
          from: { kind: 'member', id: memberId },
          to: [],
          replyTo: null,
          thread: null,
          attachments: [],
          content: text,
          parts: dialogueParts(spoken),
          steps: stepSummary(spoken),
          status: outcome,
          turnId,
          retryOf: null,
          note: null,
          read: [],
          createdAt: live.startedAt,
          ...(completed ? {} : { terminal: { status: outcome, reason: error ?? null } }),
        };
      });
    } else {
      // A completed reply can call the agents it names. A failure goes back to agents still awaiting a reply,
      // except the writers of failed replies: two members that fail do not go on telling each other.
      const relay = hooks.resolveReplyRelay(live, { outcome, text, fullyClaimed, visibility, previous });
      const takenOver = outcome === 'failed' && !live.followUpOf && hooks.takeOverFailure(live, {
        error: error ?? null, relay,
      });
      const effectiveRelay = takenOver ? { ...relay, to: [] } : relay;
      tooDeep = effectiveRelay.tooDeep;
      finalVisibility = effectiveRelay.visibility;
      const content = [previous?.content, text].filter(Boolean).join('\n\n');
      saveTurnParts(live.topicId, live.turnId, finalTurnParts);
      message = messages.closeReply(live.messageId, {
        content, parts: replyParts(live, dialogueParts(spoken)), steps: addStepSummary(previous?.steps, stepSummary(spoken)), status: outcome,
        note: effectiveRelay.note,
        to: previous ? [...new Set([...previous.to, ...effectiveRelay.to])] : effectiveRelay.to,
        ...(effectiveRelay.visibility !== visibility ? { visibility: effectiveRelay.visibility } : {}),
        read: outcome === 'completed' ? live.read : [], reason: error,
      }, (message) => {
        if (outcome === 'completed' && !quiet) {
          live[independent].posted.push({ kind: 'default', messageId: message.id, replyTo: message.replyTo });
        }
        closeTurn(message.id, traceOf(live, finalTurnParts, outcome === 'completed'));
        hooks.onReplyClosed(live, message, effectiveRelay);
      });
    }
    const turn = readTurn(turnById.get(live.turnId) as Row, finalTurnParts);
    if (outcome === 'failed') logFailed(turn);
    const event = {
      turn,
      message: hasSlot ? withReplyModels(messagesOut(messages, [message]))[0]! : {
        ...message,
        gist: messageGist(message),
        ...(turn.model ? { model: turn.model } : {}),
        ...(turn.modelMismatch ? { modelMismatch: turn.modelMismatch } : {}),
      },
      ...(target ? { discardedReplyId: live.messageId } : {}),
    };
    // Without a local message slot, publish only the turn summary to live subscribers.
    pushTurn(live, 'turn.ended', hasSlot ? event : { turn });
    let nextInput: string | undefined;
    let closed = false;
    const available = () => !stopped && hooks.canFollowUp(topicId, memberId);
    const canReserve = hasSlot && outcome === 'canceled' && !live.followUpOf;
    const systemPromptParts = live[turnSessionParts] ?? instances.sessionPromptParts(topicId, memberId);
    const inputParts = live[turnInputParts];
    ctx.runtime.emitPhase(Phase.TURN_ENDED, {
      ...event,
      systemPromptParts,
      inputParts,
      followUp(text: string): boolean {
        if (closed || !canReserve || nextInput !== undefined || !available()) return false;
        nextInput = text;
        return true;
      },
    });
    closed = true;
    hooks.onTurnEnded(turn);
    if (target || previous) hooks.onChannelUpdated(live.topicId);
    if (tooDeep) hooks.onReplyTooDeep(live, finalVisibility);
    for (const wakeUp of idleWaiters.get(k) ?? []) wakeUp();
    idleWaiters.delete(k);
    if (nextInput !== undefined && available()) {
      const input = nextInput;
      settling.delete(k);
      const next = openTurn(topicId, memberId, 'host', live.depth, {
        replyTo: turn.replyId, thread: message?.thread ?? message?.id, visibility: finalVisibility, followUpOf: turnId,
      });
      sendTurn(next, async () => ({ text: input, parts: EMPTY_PARTS }));
    }
    return message.status;
  };

  const cancel = (scope: Pick<StopScope, 'topicId' | 'memberId'>, reason: string, startingOnly = false) => {
    for (const live of [...running.values()]) {
      if (scope.topicId && live.topicId !== scope.topicId) continue;
      if (scope.memberId && live.memberId !== scope.memberId) continue;
      finalize(live, 'canceled', reason);
    }
    return instances.stop(scope, { force: true, reason, startingOnly });
  };

  const markDispatched = (live: RunningTurn) => {
    if (live.origin !== 'host' || live.dispatchedAt !== undefined) return;
    live.dispatchedAt = Date.now();
    db.prepare('UPDATE a2a_turns SET dispatched_at = ?, session_id = ?, trace = ? WHERE id = ?')
      .run(live.dispatchedAt, instances.session(live.topicId, live.memberId) ?? null,
        JSON.stringify(savedMetaOf(live)), live.turnId);
    ctx.runtime.emitPhase(Phase.TURN_DISPATCHED, { topicId: live.topicId, memberId: live.memberId, turnId: live.turnId, dispatchedAt: live.dispatchedAt });
  };
  const adapterInput = ({ topicId, turnId }: RunningTurn, { text, attachmentPaths }: PreparedInput): TurnInput => {
    const attachments = attachmentPaths ? turnAttachments(topics.get(topicId)!.dir, attachmentPaths) : [];
    return { turnId, text, ...(attachments.length ? { attachments } : {}) };
  };
  const sendTurn = (live: RunningTurn, prepare: (refreshed?: SessionRefresh) => Promise<PreparedInput | undefined>) => {
    const { topicId, memberId, turnId } = live;
    const current = () => !stopped && running.get(key(topicId, memberId)) === live;
    const ready = async (refreshed?: SessionRefresh) => {
      const input = await prepare(refreshed);
      if (!current()) return;
      if (!input) finalize(live, 'canceled', '唤醒这轮的消息已删除');
      return input;
    };
    const timer = setImmediate(() => {
      pendingSends.delete(timer);
      if (!current()) return;
      emitTurnStarted(live);
      void (async () => {
        const input = await ready();
        if (!input) return;
        await instances.send(topicId, memberId, { turnId, text: input.text }, current, async (refreshed) => {
          const input = await ready(refreshed);
          if (!input) return;
          live[turnInputParts] = input.parts ?? EMPTY_PARTS;
          return adapterInput(live, input);
        }, adapter => {
          live[turnSessionParts] = instances.sessionPromptParts(topicId, memberId);
          saveTurnClient.run(turnId, adapter);
        });
        if (current()) markDispatched(live);
      })().catch((error) => {
        if (current()) finalize(
          live, 'failed', errorText(error),
          error instanceof TurnFailureError ? error.failure : undefined,
          error instanceof TurnFailureError ? error.sessionId : undefined,
        );
      });
    });
    pendingSends.add(timer);
  };

  const stream = (live: RunningTurn, index: number, delta?: string) => {
    const raw = live.parts[index]!;
    const pending = raw.type === 'text' && index >= (pendingFrom(live) ?? Infinity);
    if (pending && delta !== undefined) return;
    const part = pending ? pendingText : raw;
    pushTurn(live, 'turn.stream', {
      topicId: live.topicId, turnId: live.turnId, messageId: live.messageId, index: (live[priorReply]?.parts.length ?? 0) + index,
      ...(delta !== undefined && 'text' in part ? { delta, offset: part.text.length - delta.length } : { part }),
    });
  };
  const revealText = (live: RunningTurn, message: TextMessage) => {
    delete message.prefix;
    for (let i = message.start; i < live.parts.length; i++) {
      if (live.parts[i]!.type === 'text') stream(live, i);
    }
  };

  const liveView = (live: RunningTurn): LiveTurn => {
    const previous = live[priorReply];
    const parts = publishedParts(live);
    if (parts === live.parts && !previous) return live;
    return { ...live, parts: replyParts(live, parts), priorParts: previous?.parts.length };
  };

  const onEvent = (topicId: string, memberId: string, event: InstanceEvent, adapter?: string) => {
    if (stopped) return;
    const k = key(topicId, memberId);
    if (event.type === 'turn_start') {
      if (hooks.canAcceptSelfTurn(topicId, memberId) && !running.has(k) && !settling.has(k) && !turnById.get(event.turn)) {
        openTurn(topicId, memberId, 'self', 0, { turnId: event.turn, client: adapter });
      }
      return;
    }
    const live = running.get(k);
    // Some clients only tell us their session after accepting the prompt. A replacement starts its own usage.
    if (event.type === 'session' && live) {
      const { session_id: previous } = db.prepare('SELECT session_id FROM a2a_turns WHERE id = ?').get(live.turnId) as Row;
      if (previous !== event.id) {
        if (previous) {
          delete live.usage;
          db.prepare('UPDATE a2a_turns SET session_id = ?, usage = NULL WHERE id = ?').run(event.id, live.turnId);
        } else db.prepare('UPDATE a2a_turns SET session_id = ? WHERE id = ?').run(event.id, live.turnId);
      }
      return;
    }
    if (!live || !('turn' in event) || (event.turn !== undefined && event.turn !== live.turnId)) return;
    if (event.turn !== undefined) markDispatched(live);
    if (event.type === 'model') {
      const alias = event.configuredModel?.trim();
      if (alias && live[configuredModel]) live[configuredModel] = alias;
      const model = event.model.trim();
      if (!model || live.model === model) return;
      saveTurnModel.run(model, live.turnId);
      live.model = model;
      pushTurn(live, 'turn.model', { topicId, turnId: live.turnId, messageId: live.messageId, model });
      return;
    }
    if (event.type === 'usage') {
      // Usage reported while a session loads belongs to the instance, before it has a turn.
      if (event.turn === undefined && live.origin === 'host' && live.dispatchedAt === undefined) return;
      live.usage = { ...live.usage, ...event.usage };
      db.prepare('UPDATE a2a_turns SET usage = ? WHERE id = ?').run(JSON.stringify(live.usage), live.turnId);
      return;
    }
    if (event.type === 'turn_end') {
      const outcome = live.stopping && event.outcome === 'failed' ? 'canceled' : event.outcome;
      const reason = (outcome === 'canceled' ? live[stopReason] : undefined)
        ?? event.error ?? (live.stopping && outcome === 'canceled' ? '被手动停止' : undefined);
      finalize(live, outcome, reason, event.failure);
      return;
    }
    const before = live.parts.length;
    let message = live[textMessage];
    const newMessage = event.type === 'text' && (!message || event.message !== message.id);
    const closesMessage = newMessage && !!message;
    if (event.type === 'text' && newMessage) {
      if (message) {
        if (message.prefix !== undefined) revealText(live, message);
        checkpoint(live);
      }
      message = live[textMessage] = { id: event.message, start: before, prefix: '' };
    }
    const changed = foldEvent(live.parts, event, event.type === 'text' && message?.start === before);
    if (event.type === 'tool' && event.message !== undefined) live[processMessages].add(event.message);
    let revealedFrom: number | undefined;
    if (event.type === 'text' && message?.prefix !== undefined) {
      // Unnumbered clients still match the turn's text projection, with paragraph breaks between its parts.
      if (message.id === undefined && changed && changed.delta === undefined && message.prefix) message.prefix += '\n\n';
      message.prefix = (message.prefix + event.delta).trimStart();
      if (!NO_REPLY.startsWith(message.prefix.trimEnd())) {
        revealText(live, message);
        revealedFrom = message.start;
      }
    }
    if (!changed) return;
    const part = live.parts[changed.index]!;
    if (part.type === 'text' && message?.id !== undefined) textMessageOf.set(part, message.id);
    if (event.type === 'tool' && (changed.index === before || event.phase === 'end')) {
      checkpoint(live);
    } else if (part.type === 'text' || part.type === 'thinking') {
      // Keep the unfinished tail in memory. A blank line can straddle two deltas.
      const added = changed.delta ?? part.text;
      const end = added.includes('\n') ? paragraphEnd(part.text, part.text.length - added.length) : 0;
      if (end) {
        checkpoint(live, [...live.parts.slice(0, -1), { ...part, text: part.text.slice(0, end) }]);
      } else if (changed.index === before && !closesMessage) {
        const previous = live.parts[before - 1];
        if (previous?.type === 'text' || previous?.type === 'thinking' || (revealedFrom ?? before) < before) {
          checkpoint(live, live.parts.slice(0, -1));
        }
      }
    }
    if (revealedFrom === undefined) stream(live, changed.index, changed.delta);
  };

  const whenIdle = (topicId: string, memberId: string, timeoutMs: number) =>
    new Promise<boolean>((resolve) => {
      const k = key(topicId, memberId);
      if (!running.has(k)) return resolve(true);
      const timer = setTimeout(() => resolve(false), timeoutMs);
      idleWaiters.set(k, [...(idleWaiters.get(k) ?? []), () => (clearTimeout(timer), resolve(true))]);
    });

  // A turn is recorded before dispatch. Group and filter it with the current session while its session ID is still pending.
  const preparingSessions = (topicId: string) => {
    const preparing: Record<string, string> = {};
    for (const live of running.values()) {
      if (live.topicId !== topicId) continue;
      const sessionId = instances.session(topicId, live.memberId);
      if (sessionId) preparing[live.turnId] = sessionId;
    }
    return JSON.stringify(preparing);
  };

  /** Append more input to a running turn: the client accepts it, then the accepted IDs and the input text commit in one transaction. */
  const appendToTurn = async (live: RunningTurn, input: PreparedInput | undefined, onCommitted?: (live: RunningTurn) => void): Promise<boolean> => {
    const { topicId, memberId, turnId } = live;
    if (stopped || !input || running.get(key(topicId, memberId)) !== live) return false;
    const member = members.get(memberId)!;
    if (!hooks.worksIn(topicId, memberId)) return false;
    try {
      await instances.append(topicId, memberId, adapterInput(live, input));
    } catch (error) {
      log('a2a', `append to ${member.name} refused`, errorText(error));
      return false;
    }
    if (stopped || running.get(key(topicId, memberId)) !== live) return false;
    store.tx(() => {
      onCommitted?.(live);
      if (input.parts?.length) {
        live[turnInputParts] = Object.freeze([...live[turnInputParts], ...input.parts]);
      }
    });
    return true;
  };

  /** The turn has seen messages this deep without claiming them: its unquoted hand-overs count from them too. */
  const raiseDepth = (live: RunningTurn, depths: number[]) => {
    const next = Math.max(live.depth, ...depths);
    if (next === live.depth) return;
    live.depth = next;
    db.prepare('UPDATE a2a_turns SET depth = ? WHERE id = ?').run(next, live.turnId);
  };

  const saveInputs = (live: RunningTurn) => {
    db.prepare("UPDATE a2a_turns SET depth = ?, trace = json_set(trace, '$.read', json(?), '$.delivered', json(?), '$.deferred', json(?)) WHERE id = ?")
      .run(live.depth, JSON.stringify(settledBy(live, false)), JSON.stringify(live.delivered), JSON.stringify([...live[deferred]]), live.turnId);
  };
  /** A running turn has been handed these too; `read` are those its default reply takes. Its unquoted hand-overs
   * count from the deepest of all the messages it was handed. */
  const recordDelivered = (live: RunningTurn, ids: readonly string[], read: readonly string[], depths: number[]) => {
    const added = ids.filter((id) => !live.delivered.includes(id));
    if (!added.length) return;
    live.delivered.push(...added);
    live.unclaimed.push(...added);
    live.read.push(...read.filter((id) => added.includes(id)));
    live.depth = Math.max(live.depth, ...depths);
    saveInputs(live);
  };
  const withdraw = (live: RunningTurn, id: string) => {
    live.read = live.read.filter((one) => one !== id);
    live.unclaimed = live.unclaimed.filter((one) => one !== id);
  };

  const cancelIfAllDeleted = (topicId: string, messageId: string) => {
    for (const live of [...running.values()]) {
      if (live.topicId !== topicId || live.dispatchedAt !== undefined) continue;
      const isGone = (mid: string) => {
        const msg = messages.stored(mid, { includeDeleted: true });
        return !msg || msg.deletedAt !== undefined;
      };
      if (live.delivered.includes(messageId) && live.delivered.every((mid) => mid === messageId || isGone(mid))) {
        finalize(live, 'canceled', '唤醒这轮的消息已删除');
      }
    }
  };

  const isSettling = (topicId: string, memberId: string) => settling.has(key(topicId, memberId));
  const isBusy = (topicId: string, memberId: string) => {
    const k = key(topicId, memberId);
    return running.has(k) || settling.has(k);
  };

  const a2aQueries = {
    *turnSummaries(topicId: string) {
      for (const row of selectTurnSummaries().iterate(topicId) as Iterable<Row>) {
        yield { memberId: row.member_id as string, turn: readTurnSummary(row), usage: readUsage(row) };
      }
    },
    participantTurnHistory(
      topicId: string,
      opts?: { currentSessions?: ReadonlyMap<string, string | null>; liveTurns?: ReadonlyMap<string, string>; hidden?: (turns: TurnRef[]) => ReadonlySet<string> },
    ) {
      const hiddenIds = opts?.hidden ? [...opts.hidden((selectTopicTurnReplies.all(topicId) as Row[])
        .map((row) => ({ id: row.id as string, memberId: row.member_id as string, replyId: row.reply_id as string })))] : [];
      const q = hiddenIds.length ? participantQueries.seen : participantQueries.all;
      const seen = hiddenIds.length ? [JSON.stringify(hiddenIds)] : [];
      const grouped = new Map<string, Map<string | null, { sessionId: string | null; turnCount: number; firstAt: number; lastAt: number }>>();
      const mergeRow = (
        map: Map<string | null, { sessionId: string | null; turnCount: number; firstAt: number; lastAt: number }>,
        sessionId: string | null,
        turnCount: number,
        firstAt: number,
        lastAt: number,
      ) => {
        const existing = map.get(sessionId);
        if (existing) {
          existing.turnCount += turnCount;
          existing.firstAt = Math.min(existing.firstAt, firstAt);
          existing.lastAt = Math.max(existing.lastAt, lastAt);
        } else {
          map.set(sessionId, { sessionId, turnCount, firstAt, lastAt });
        }
      };
      for (const row of q.sessionStats.all(topicId, ...seen) as Row[]) {
        const memberId = row.member_id as string;
        let map = grouped.get(memberId);
        if (!map) {
          map = new Map();
          grouped.set(memberId, map);
        }
        const sid = (row.session_id as string | null) || null;
        mergeRow(map, sid, row.turn_count as number, row.first_at as number, row.last_at as number);
      }
      const results: {
        memberId: string;
        latest: TurnSummary;
        usage: Usage | null;
        sessions: { sessionId: string | null; turnCount: number; firstAt: number; lastAt: number }[];
      }[] = [];
      for (const [memberId, groups] of grouped) {
        const latestRow = q.latestTurn.get(topicId, memberId, ...seen) as Row | undefined;
        if (!latestRow) continue;
        const latest = readTurnSummary(latestRow);
        const current = opts?.currentSessions?.get(memberId) || null;
        const liveTurnId = opts?.liveTurns?.get(memberId);
        let memberGroups = groups;
        // A live turn whose session_id has not been written yet belongs to the member's current session bucket.
        if (current && liveTurnId && !hiddenIds.includes(liveTurnId)) {
          const liveRow = latest.id === liveTurnId
            ? { session_id: latest.sessionId, started_at: latest.startedAt, ended_at: latest.endedAt }
            : selectTurnTiming.get(topicId, memberId, liveTurnId) as Row | undefined;
          if (liveRow && !((liveRow.session_id as string | null) || null)) {
            memberGroups = new Map();
            for (const row of q.sessionStatsExcluding.all(topicId, memberId, liveTurnId, ...seen) as Row[]) {
              const sid = (row.session_id as string | null) || null;
              mergeRow(memberGroups, sid, row.turn_count as number, row.first_at as number, row.last_at as number);
            }
            const startedAt = liveRow.started_at as number;
            const endedAt = (liveRow.ended_at as number | null) ?? 0;
            mergeRow(memberGroups, current, 1, startedAt, Math.max(startedAt, endedAt));
          }
        }
        const usageRow = current ? q.latestUsage.get(topicId, memberId, current, ...seen) as Row | undefined : undefined;
        results.push({
          memberId,
          latest,
          usage: usageRow ? readUsage(usageRow) : null,
          sessions: [...memberGroups.values()],
        });
      }
      return results;
    },
    /** What these turns were handed, for turns that have no stored reply to tell who may see them. */
    turnInputs(ids: readonly string[]) {
      const found = new Map<string, string[]>();
      if (!ids.length) return found;
      const list = (raw: unknown) => (typeof raw === 'string' ? JSON.parse(raw) as string[] : []);
      for (const row of selectTurnInputs.iterate(JSON.stringify(ids)) as Iterable<Row>) found.set(row.id as string, [...list(row.read), ...list(row.delivered)]);
      return found;
    },
    failedAttempt(topicId: string, memberId: string, messageId: string): TurnSummary | undefined {
      const last = lastAttempts(topicId, memberId, [messageId]).get(messageId);
      if (!last || last.postponed || !['failed', 'canceled', 'interrupted'].includes(last.row.status as string)) return;
      return readTurnSummary(last.row);
    },
    *settledUsage(from: number, until: number) {
      for (const row of settledBills().iterate(from, until) as Iterable<Row>) {
        const failure = row.trace_failure === 'session' ? 'session' as const : undefined;
        const modelMismatch = row.trace_model_mismatch as string | null;
        yield {
          ...readBill(row),
          status: row.status === 'interrupted' ? 'failed' : row.status as TurnRecord['status'],
          replyId: row.reply_id as string, startedAt: row.started_at as number,
          ...(failure ? { failure } : {}),
          ...(modelMismatch ? { modelMismatch } : {}),
        };
      }
    },
    async *usageBatches(from: number, until: number) {
      // Keep a stable WAL snapshot across event-loop turns without retaining a cursor on the writer.
      const reader = new DatabaseSync(db.location()!, { readOnly: true });
      try {
        reader.exec('PRAGMA busy_timeout = 5000;');
        const rows = reader.prepare(`SELECT ${billColumns} ${billRange}`);
        let batch: ReturnType<typeof readBill>[] = [], resumed = performance.now();
        for (const row of rows.iterate(from, until) as Iterable<Row>) {
          batch.push(readBill(row));
          if (batch.length < 128) continue;
          yield batch;
          batch = [];
          // Every pass of the loop waits for all other work, so give way by time held (the reader's included), not by rows.
          if (performance.now() - resumed < BATCH_SLICE_MS) continue;
          await yieldToLoop();
          resumed = performance.now();
        }
        if (batch.length) yield batch;
      } finally { reader.close(); }
    },
    lastModel(memberId: string) {
      const row = latestMemberModel.get(memberId) as Row | undefined;
      const model = typeof row?.model === 'string' && row.model.trim() ? row.model.trim() : null;
      return model ? { model, turnId: row!.id as string, at: row!.at as number } : null;
    },
    turnModel(turnId: string) {
      const row = modelOfTurn.get(turnId) as Row | undefined;
      return typeof row?.model === 'string' && row.model.trim() ? row.model.trim() : null;
    },
  };

  const shutdown = () => {
    if (stopped) return;
    clearPendingWork();
    for (const live of running.values()) checkpoint(live);
    stopped = true;
  };

  const kernel = {
    ...a2aQueries,
    live: (topicId?: string) => [...running.values()].filter((t) => topicId === undefined || t.topicId === topicId).map(liveView),
    liveSlot: (topicId: string, memberId: string) => running.get(key(topicId, memberId)),
    liveView,
    isBusy,
    isSettling,
    isStopped: () => stopped,
    isRunningTurn: (turnId: string) => [...running.values()].some((turn) => turn.turnId === turnId),
    runningValues: () => running.values(),
    openTurn,
    sendTurn,
    appendToTurn,
    cancel,
    whenIdle,
    reconcileInterrupted,
    withReplyModels,
    withReplyDetail,
    async appendNote({ topicId, memberId, turnId }: { topicId: string; memberId: string; turnId: string }, text: string) {
      const live = running.get(key(topicId, memberId));
      if (hooks.isHeld() || live?.turnId !== turnId || live.stopping || !instances.canAppend(topicId, memberId)) return false;
      return appendToTurn(live, { text });
    },
    reviseReply(topicId: string, memberId: string, turnId: string, revise: (parts: readonly Part[]) => Part[]) {
      const live = running.get(key(topicId, memberId));
      if (!live || live.turnId !== turnId || !live.messageId) return;
      live.parts = revise(live.parts);
      live[revisedReply] = true;
      appendTurnParts(live.topicId, live.turnId, live.parts);
      const snapshot = replyParts(live, dialogueParts(publishedParts(live)));
      const steps = addStepSummary(live[priorReply]?.steps, stepSummary(live.parts));
      return messages.revise(live.messageId, { content: textOf(snapshot), parts: snapshot, steps },
        () => saveTrace.run(JSON.stringify(savedMetaOf(live)), live.turnId));
    },
    async stop(topicId: string, memberId?: string, { force = false, expectedTurnId, reason }: { force?: boolean; expectedTurnId?: string; reason?: string } = {}) {
      const targets = memberId === undefined
        ? [...new Set([...running.values()].filter((turn) => turn.topicId === topicId).map((turn) => turn.memberId))]
        : [memberId];
      const stops: Promise<unknown>[] = [];
      for (const target of targets) {
        const live = running.get(key(topicId, target));
        if (expectedTurnId !== undefined && live?.turnId !== expectedTurnId) continue;
        if (live) {
          live.stopping = true;
          live[stopReason] = reason;
        }
        if (force && expectedTurnId !== undefined && live?.dispatchedAt !== undefined) {
          stops.push(instances.stop({ topicId, memberId: target }, { force, reason, expectedTurnId }));
          continue;
        }
        if (!force) {
          const interrupted = instances.interrupt(topicId, target, expectedTurnId);
          if (interrupted) {
            if (live && running.get(key(topicId, target)) === live) checkpoint(live);
            stops.push(interrupted);
            continue;
          }
          if (!live) continue;
          if (expectedTurnId !== undefined && live.dispatchedAt !== undefined) continue;
        }
        stops.push(cancel({ topicId, memberId: target }, reason ?? (force ? '被手动强制结束' : '被手动停止'), !force));
      }
      await Promise.all(stops);
    },
    turns(topicId: string, opts: Parameters<NonNullable<A2A['turns']>>[1] = {}) {
      const { memberId = null, turnId = null, sessionId, withoutSession, limit = 50, before = null, summary = false } = typeof opts === 'number' ? { limit: opts } : opts;
      if (sessionId !== undefined) {
        if (withoutSession) throw new HttpError(400, 'sessionId 与 withoutSession 不能同时使用');
        if (!sessionId.trim()) throw new HttpError(400, 'sessionId 不能为空');
      }
      const preparing = sessionId !== undefined || withoutSession ? preparingSessions(topicId) : '{}';
      const rows = filteredTurns.all(preparing, topicId, memberId, memberId, turnId, turnId,
        sessionId ?? null, sessionId ?? null, withoutSession ? 1 : 0, before, before, limit) as Row[];
      return rows.map((row) => (summary ? readTurnPreview(row) : readTurn(row)));
    },
    // Narrow reads and slot mutations for delivery.
    recordDelivered,
    raiseDepth,
    cancelIfAllDeleted,
    failedInputs,
    latestTurnId: (topicId: string, memberId: string) => latestTurn.get(topicId, memberId)?.id as string | undefined,
    turnForReply: (turnId: string, replyId: string) => {
      if (!replyId) return undefined;
      const row = db.prepare(`SELECT ${turnColumns} FROM a2a_turns WHERE id = ? AND reply_id = ?`).get(turnId, replyId) as Row | undefined;
      return row ? readTurn(row) : undefined;
    },
    /** True when the agent's latest attempt for `messageId` ended in a silent empty reply or a deleted reply. */
    dismissedInput(topicId: string, memberId: string, messageId: string): boolean {
      const last = lastAttempts(topicId, memberId, [messageId]).get(messageId);
      if (!last || last.postponed) return false;
      const replyId = last.row.reply_id as string;
      if (!replyId) return false;
      const reply = messages.stored(replyId);
      if (!reply) return true;
      return reply.status === 'completed' && !reply.content.trim() && !reply.parts.length && !reply.attachments.length;
    },
    firstSourceOf: (live: RunningTurn) => live.delivered[0],
    visibilityOf: (live: RunningTurn) => live[replyVisibility],
    deferredOf: (live: RunningTurn): ReadonlySet<string> => live[deferred],
    hasIndependentClaim: (live: RunningTurn, id: string) => live[independent].claimed.has(id),
    hasOutsideRead: (live: RunningTurn, id: string) => live[independent].outsideRead.has(id),
    recordIndependentPost: (live: RunningTurn, message: { id: string; replyTo: string | null }, kind: 'post' | 'relay') => {
      if (running.get(key(live.topicId, live.memberId)) !== live) return;
      live[independent].posted.push({ kind, messageId: message.id, replyTo: message.replyTo });
      db.prepare("UPDATE a2a_turns SET trace = json_set(trace, '$.replies', json(?)) WHERE id = ?")
        .run(JSON.stringify(live[independent].posted), live.turnId);
    },
    /** An exact independent reply of this turn settled `id`. */
    recordIndependentClaim: (live: RunningTurn, id: string) => {
      live[independent].claimed.add(id);
      live[deferred].delete(id);
      withdraw(live, id);
      saveInputs(live);
    },
    recordOutsideRead: (live: RunningTurn, id: string) => {
      live[independent].outsideRead.add(id);
      if (live[deferred].delete(id)) saveInputs(live);
      withdraw(live, id);
    },
    recordDeferred: (live: RunningTurn, ids: string[]) => {
      for (const id of ids) {
        live[deferred].add(id);
        withdraw(live, id);
      }
      saveInputs(live);
    },
    start() {
      ctx.on('host.stopping', shutdown);
      ctx.effect(shutdown);
      ctx.on('instance.event', ({ topicId, memberId, event, adapter }) => onEvent(topicId, memberId, event, adapter));
    },
  };

  return kernel;
};
