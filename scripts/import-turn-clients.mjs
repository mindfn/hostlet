import { readFileSync, realpathSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { turnClientsSchema } from '../src/core/turn-clients.ts';

const [database, catalog, mode, ...extra] = process.argv.slice(2);
if (!database || !catalog || (mode !== undefined && mode !== '--apply') || extra.length) {
  throw new Error('Usage: node scripts/import-turn-clients.mjs <hostlet.db> <verified-catalog.json> [--apply]');
}
const apply = mode === '--apply';
const { recoverable } = JSON.parse(readFileSync(catalog, 'utf8'));
if (!Array.isArray(recoverable)) throw new Error('Expected a verified catalog with a recoverable array');

const fields = ['turnId', 'topicId', 'memberId', 'sessionId', 'adapter'];
const candidates = new Map();
const disagreements = new Set();
for (const [index, row] of recoverable.entries()) {
  if (!row || fields.some(field => typeof row[field] !== 'string' || !row[field].trim())) {
    throw new Error('Invalid verified catalog entry at index ' + index);
  }
  const previous = candidates.get(row.turnId);
  if (previous && fields.some(field => previous[field] !== row[field])) disagreements.add(row.turnId);
  candidates.set(row.turnId, row);
}

const db = new DatabaseSync(realpathSync(database), { readOnly: !apply });
try {
  db.exec('PRAGMA busy_timeout = 5000');
  db.exec(apply ? 'BEGIN IMMEDIATE' : 'BEGIN');
  if (apply) db.exec(turnClientsSchema);
  const recorded = db.prepare(`SELECT t.topic_id, t.member_id, t.session_id, t.ended_at,
      NULLIF(s.adapter, '') AS session_client
    FROM a2a_turns t LEFT JOIN sessions s
      ON s.topic_id = t.topic_id AND s.member_id = t.member_id AND s.session_id = t.session_id
    WHERE t.id = ?`);
  const hasFacts = db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'a2a_turn_clients'").get();
  const fact = hasFacts ? db.prepare('SELECT client FROM a2a_turn_clients WHERE turn_id = ?') : undefined;
  const insert = apply ? db.prepare('INSERT INTO a2a_turn_clients (turn_id, client) VALUES (?, ?)') : undefined;
  const conflicts = [...disagreements].map(turnId => ({ turnId, source: 'catalog' }));
  const skipped = [];
  const byClient = new Map();
  let eligible = 0, alreadyRecorded = 0;
  for (const { turnId, topicId, memberId, sessionId, adapter } of candidates.values()) {
    if (disagreements.has(turnId)) continue;
    const turn = recorded.get(turnId);
    if (!turn || turn.ended_at === null || turn.topic_id !== topicId || turn.member_id !== memberId || turn.session_id !== sessionId) {
      skipped.push({ turnId, reason: !turn ? 'missing turn' : turn.ended_at === null ? 'turn is still running' : 'identity mismatch' });
      continue;
    }
    const persisted = fact?.get(turnId)?.client;
    const existing = persisted ?? turn.session_client;
    if (existing !== null && existing !== adapter) {
      conflicts.push({ turnId, source: 'recorded', existing, proposed: adapter });
      continue;
    }
    if (persisted !== undefined) {
      alreadyRecorded++;
      continue;
    }
    insert?.run(turnId, adapter);
    eligible++;
    byClient.set(adapter, (byClient.get(adapter) ?? 0) + 1);
  }
  db.exec('COMMIT');
  console.log(JSON.stringify({
    mode: apply ? 'apply' : 'preview', listed: recoverable.length, eligible,
    written: apply ? eligible : 0, alreadyRecorded, skipped, conflicts, byClient: Object.fromEntries(byClient),
  }, null, 2));
} finally {
  db.close();
}
