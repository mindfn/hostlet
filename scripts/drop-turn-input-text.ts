// One-time cleanup: drop legacy `a2a_turns.input_text` column from HOME/hostlet.db (2026-12).
// The runtime never imports or executes this script.
//
// Usage:
//   Preview (read-only):          node scripts/drop-turn-input-text.ts [HOME] [--home HOME]
//   Step 1 (backup + DROP COL):   node scripts/drop-turn-input-text.ts [HOME] --apply
//   Step 2 (reclaim disk space):  node scripts/drop-turn-input-text.ts [HOME] --vacuum
//   One-shot (both steps):        node scripts/drop-turn-input-text.ts [HOME] --apply --vacuum
//
// Split into two steps so an operator running against a live host can inspect `backupMs`
// (from `VACUUM INTO`) before deciding whether to run `VACUUM` immediately or during a quieter window.
//
// Rollback (before downgrading to an older Hostlet binary that still writes `a2a_turns.input_text`):
//   sqlite3 <HOME>/hostlet.db "ALTER TABLE a2a_turns ADD COLUMN input_text TEXT NOT NULL DEFAULT '';"
//   (~1 ms; no full backup restore needed.)
import { existsSync, mkdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

export interface DropTurnInputOptions {
  apply?: boolean;
  vacuum?: boolean;
  busyTimeoutMs?: number;
}

export interface DropTurnInputResult {
  dbFile: string;
  exists: boolean;
  hasTable: boolean;
  hadColumn: boolean;
  rows: number;
  inputTextBytes: number;
  dbBytesBefore: number;
  dbBytesAfter: number;
  walBytesAfter: number;
  dropped: boolean;
  vacuumed: boolean;
  backupPath?: string;
  backupMs?: number;
  dropMs?: number;
  vacuumMs?: number;
  checkpoint?: { busy: number; log: number; checkpointed: number };
  integrity?: string;
}

function dbSize(file: string): number {
  return existsSync(file) ? statSync(file).size : 0;
}

function hasInputTextColumn(db: DatabaseSync): boolean {
  const cols = db.prepare('PRAGMA table_info(a2a_turns)').all() as { name: string }[];
  return cols.some((col) => col.name === 'input_text');
}

function verifyIntegrity(db: DatabaseSync): string {
  const rows = db.prepare('PRAGMA integrity_check').all() as { integrity_check: string }[];
  const result = rows.map((row) => row.integrity_check).join('; ');
  if (result !== 'ok') throw new Error(`PRAGMA integrity_check failed: ${result}`);
  return result;
}

export function dropTurnInputText(home: string, opts: DropTurnInputOptions = {}): DropTurnInputResult {
  const apply = opts.apply === true;
  const vacuum = opts.vacuum === true;
  const busyTimeoutMs = opts.busyTimeoutMs ?? 30_000;
  const root = resolve(home);
  const dbFile = join(root, 'hostlet.db');
  const dbBytesBefore = dbSize(dbFile);

  if (!existsSync(dbFile)) {
    return {
      dbFile, exists: false, hasTable: false, hadColumn: false, rows: 0, inputTextBytes: 0,
      dbBytesBefore: 0, dbBytesAfter: 0, walBytesAfter: 0, dropped: false, vacuumed: false,
    };
  }

  const writing = apply || vacuum;
  const db = new DatabaseSync(dbFile, { readOnly: !writing });
  try {
    if (writing) db.exec(`PRAGMA busy_timeout = ${Math.max(1000, Math.floor(busyTimeoutMs))};`);
    const hasTable = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'a2a_turns'").get();
    if (!hasTable) {
      return {
        dbFile, exists: true, hasTable: false, hadColumn: false, rows: 0, inputTextBytes: 0,
        dbBytesBefore, dbBytesAfter: dbSize(dbFile), walBytesAfter: dbSize(`${dbFile}-wal`), dropped: false, vacuumed: false,
      };
    }

    const hadColumn = hasInputTextColumn(db);
    const stats = (hadColumn
      ? db.prepare('SELECT COUNT(*) AS rows, COALESCE(SUM(LENGTH(CAST(input_text AS BLOB))), 0) AS bytes FROM a2a_turns').get()
      : db.prepare('SELECT COUNT(*) AS rows, 0 AS bytes FROM a2a_turns').get()) as { rows: number; bytes: number };
    const rows = Number(stats.rows ?? 0);
    const inputTextBytes = Number(stats.bytes ?? 0);

    let dropped = false;
    let vacuumed = false;
    let backupPath: string | undefined;
    let backupMs: number | undefined;
    let dropMs: number | undefined;
    let vacuumMs: number | undefined;
    let checkpoint: { busy: number; log: number; checkpointed: number } | undefined;
    let integrity: string | undefined;

    if (apply && hadColumn) {
      const stamp = new Date().toISOString().replace(/[-:.]/g, '');
      let backupDir = join(root, 'backups', `drop-turn-input-text-${stamp}`);
      for (let n = 1; existsSync(backupDir); n++) backupDir = join(root, 'backups', `drop-turn-input-text-${stamp}-${n}`);
      mkdirSync(backupDir, { recursive: true });
      backupPath = join(backupDir, 'hostlet.db');
      const backupStart = Date.now();
      db.exec(`VACUUM INTO '${backupPath.replaceAll("'", "''")}'`);
      backupMs = Date.now() - backupStart;

      const dropStart = Date.now();
      db.exec('ALTER TABLE a2a_turns DROP COLUMN input_text');
      dropMs = Date.now() - dropStart;
      dropped = true;
      integrity = verifyIntegrity(db);
    }

    if (vacuum) {
      const vacuumStart = Date.now();
      db.exec('VACUUM');
      const cp = db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get() as { busy: number; log: number; checkpointed: number } | undefined;
      if (cp) checkpoint = { busy: Number(cp.busy), log: Number(cp.log), checkpointed: Number(cp.checkpointed) };
      vacuumMs = Date.now() - vacuumStart;
      vacuumed = true;
      integrity = verifyIntegrity(db);
    }

    return {
      dbFile, exists: true, hasTable: true, hadColumn, rows, inputTextBytes,
      dbBytesBefore, dbBytesAfter: dbSize(dbFile), walBytesAfter: dbSize(`${dbFile}-wal`), dropped, vacuumed,
      ...(backupPath ? { backupPath } : {}),
      ...(backupMs !== undefined ? { backupMs } : {}),
      ...(dropMs !== undefined ? { dropMs } : {}),
      ...(vacuumMs !== undefined ? { vacuumMs } : {}),
      ...(checkpoint ? { checkpoint } : {}),
      ...(integrity ? { integrity } : {}),
    };
  } finally {
    db.close();
  }
}

function parseArgs(argv: readonly string[]) {
  let home = process.env.HOSTLET_HOME ?? join(homedir(), '.hostlet');
  let apply = false;
  let vacuum = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--apply') apply = true;
    else if (arg === '--vacuum') vacuum = true;
    else if (arg === '--home') {
      const next = argv[++i];
      if (!next) throw new Error('--home requires a directory path');
      home = next;
    } else if (!arg.startsWith('-')) {
      home = arg;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return { home, apply, vacuum };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const { home, apply, vacuum } = parseArgs(process.argv.slice(2));
  const result = dropTurnInputText(home, { apply, vacuum });
  console.log(JSON.stringify(result, null, 2));
}
