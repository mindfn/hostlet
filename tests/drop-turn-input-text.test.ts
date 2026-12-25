import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { dropTurnInputText } from '../scripts/drop-turn-input-text.ts';
import { mention, testDirectory, testHost, until } from './helpers.ts';

test('drop-turn-input-text previews, backs up, drops legacy input_text, vacuums, stays idempotent, and works cleanly against a live host', async (ctx) => {
  const home = testDirectory('hostlet-drop-input-text-');
  const dbFile = join(home, 'hostlet.db');

  // Seed a legacy hostlet.db containing the old input_text column with large payloads and a2a_turn_clients FK rows.
  const seed = new DatabaseSync(dbFile);
  seed.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    CREATE TABLE a2a_turns (
      id TEXT PRIMARY KEY, topic_id TEXT NOT NULL, member_id TEXT NOT NULL, status TEXT NOT NULL, origin TEXT NOT NULL,
      reply_id TEXT NOT NULL, input_text TEXT NOT NULL DEFAULT '', usage TEXT, error TEXT, depth INTEGER NOT NULL DEFAULT 0,
      started_at INTEGER NOT NULL, ended_at INTEGER, dispatched_at INTEGER, session_id TEXT, model TEXT, trace TEXT
    );
    CREATE TABLE a2a_turn_clients (
      turn_id TEXT PRIMARY KEY REFERENCES a2a_turns(id) ON DELETE CASCADE,
      client TEXT NOT NULL
    );
  `);
  const payload = '重复拼接的提示词正文 '.repeat(4000);
  const insertTurn = seed.prepare(`INSERT INTO a2a_turns
    (id, topic_id, member_id, status, origin, reply_id, input_text, usage, error, depth, started_at, ended_at, dispatched_at, session_id, model, trace)
    VALUES (?, 'top_legacy', 'mem_ann', 'completed', 'host', ?, ?, '{"inputTokens":12,"outputTokens":3}', NULL, 0, ?, ?, ?, 'sess-1', 'echo', ?)`);
  const insertClient = seed.prepare('INSERT INTO a2a_turn_clients (turn_id, client) VALUES (?, ?)');
  for (let i = 0; i < 40; i++) {
    const id = `turn_legacy_${i}`;
    insertTurn.run(id, `msg_reply_${i}`, `${payload}#${i}`, 1000 + i, 2000 + i, 1100 + i,
      JSON.stringify({ read: [`msg_in_${i}`], delivered: [`msg_in_${i}`], deferred: [], replies: [] }));
    insertClient.run(id, 'echo');
  }
  seed.close();

  // 1. Dry-run is read-only and reports legacy column + byte volume accurately.
  const preview = dropTurnInputText(home);
  assert.equal(preview.exists, true);
  assert.equal(preview.hasTable, true);
  assert.equal(preview.hadColumn, true);
  assert.equal(preview.rows, 40);
  assert.ok(preview.inputTextBytes > 1_000_000, `expected >1MB input_text, got ${preview.inputTextBytes}`);
  assert.equal(preview.dropped, false);
  assert.equal(preview.vacuumed, false);
  assert.equal(preview.backupPath, undefined);

  // 2. Start a live host on the legacy DB (still carrying input_text) and verify new turns work without touching input_text.
  const host = await testHost(home);
  ctx.after(() => host.close());
  const ann = host.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const topic = host.topics.create({ title: 'Live cleanup' });
  host.say(topic.id, `${mention('ann')} before drop\n!say ok`);
  await until(() => host.a2a.turns(topic.id)[0]?.status === 'completed', 'turn before drop');
  const beforeTurn = host.a2a.turns(topic.id)[0]!;
  assert.equal('inputText' in beforeTurn, false);
  const rawBefore = host.host.runtime.get('store').db.prepare('SELECT input_text FROM a2a_turns WHERE id = ?').get(beforeTurn.id) as { input_text: string };
  assert.equal(rawBefore.input_text, '', 'new host leaves legacy input_text empty');

  // 3. Step 1 (--apply without --vacuum): backs up via VACUUM INTO and drops input_text while the host is running.
  const applied = dropTurnInputText(home, { apply: true });
  assert.equal(applied.hadColumn, true);
  assert.equal(applied.dropped, true);
  assert.equal(applied.vacuumed, false);
  assert.equal(applied.integrity, 'ok');
  assert.ok(applied.backupPath && existsSync(applied.backupPath), 'backup file exists');
  assert.ok((applied.backupMs ?? -1) >= 0 && (applied.dropMs ?? -1) >= 0);

  // Backup retains the legacy input_text column intact.
  const backupDb = new DatabaseSync(applied.backupPath!, { readOnly: true });
  try {
    const backupCols = (backupDb.prepare('PRAGMA table_info(a2a_turns)').all() as { name: string }[]).map((c) => c.name);
    assert.equal(backupCols.includes('input_text'), true);
    const backupRow = backupDb.prepare('SELECT input_text FROM a2a_turns WHERE id = ?').get('turn_legacy_0') as { input_text: string };
    assert.ok(backupRow.input_text.startsWith('重复拼接的提示词正文'));
  } finally {
    backupDb.close();
  }

  // 4. Step 2 (--vacuum separately): reclaims disk space and keeps all legacy + live rows & FK records intact.
  const vacuumed = dropTurnInputText(home, { vacuum: true });
  assert.equal(vacuumed.hadColumn, false);
  assert.equal(vacuumed.dropped, false);
  assert.equal(vacuumed.vacuumed, true);
  assert.equal(vacuumed.integrity, 'ok');
  assert.ok(vacuumed.dbBytesAfter < preview.dbBytesBefore / 2, `expected DB to shrink (${preview.dbBytesBefore} -> ${vacuumed.dbBytesAfter})`);

  // 5. Idempotency: running --apply again makes no backup and no changes.
  const again = dropTurnInputText(home, { apply: true });
  assert.equal(again.hadColumn, false);
  assert.equal(again.dropped, false);
  assert.equal(again.backupPath, undefined);
  assert.equal(again.rows, 41);

  // 6. The same live host continues running turns after DROP COLUMN + VACUUM (prepared statements transparently re-prepare).
  host.say(topic.id, `${mention('ann')} after drop\n!say still works`);
  await until(() => host.a2a.turns(topic.id).length === 2 && host.a2a.turns(topic.id)[0]?.status === 'completed', 'turn after drop');
  const db = host.host.runtime.get('store').db;
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM a2a_turn_clients WHERE turn_id LIKE ?').get('turn_legacy_%') as { n: number }).n, 40);
  const legacyRow = db.prepare('SELECT model, usage, trace FROM a2a_turns WHERE id = ?').get('turn_legacy_0') as { model: string; usage: string; trace: string };
  assert.equal(legacyRow.model, 'echo');
  assert.equal(JSON.parse(legacyRow.usage).inputTokens, 12);
  assert.deepEqual(JSON.parse(legacyRow.trace).delivered, ['msg_in_0']);

  // 7. Rollback DDL documented in script header restores compatibility for older host binaries in-place.
  db.exec("ALTER TABLE a2a_turns ADD COLUMN input_text TEXT NOT NULL DEFAULT ''");
  const colsAfterRollback = (db.prepare('PRAGMA table_info(a2a_turns)').all() as { name: string }[]).map((c) => c.name);
  assert.equal(colsAfterRollback.includes('input_text'), true);
});
