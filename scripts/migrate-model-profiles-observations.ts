// Offline, one time: convert legacy data/model-profiles/observations.json into incremental SQLite
// data/model-profiles/observations.sqlite (2026-12).
// The runtime does not read observations.json and has no legacy fallback.
// Preview: node --conditions=source scripts/migrate-model-profiles-observations.ts <HOME>
// Apply:   node --conditions=source scripts/migrate-model-profiles-observations.ts <HOME> --apply [--remove-source] [--no-backup]
// Run right before reloading model-profiles (and pass --remove-source after reload, or stop the plugin first).
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openObservationsDb } from '../src/plugins/model-profiles/storage.ts';
import type { Observation } from '../src/plugins/model-profiles/types.ts';

export interface MigrateObservationsOptions {
  apply?: boolean;
  removeSource?: boolean;
  backup?: boolean;
  now?: number;
}

export interface MigrateObservationsResult {
  sourcePath: string;
  targetPath: string;
  sourceExists: boolean;
  sourceBytes: number;
  rawRows: number;
  uniqueRows: number;
  bySource: Record<string, number>;
  applied: boolean;
  removedSource: boolean;
  backupPath?: string;
  targetBytes?: number;
}

function formatStamp(now: number): string {
  return new Date(now).toISOString().replace(/[:.]/g, '-');
}

function removeSidecars(dbPath: string): void {
  for (const suffix of ['-wal', '-shm']) {
    const sidecar = `${dbPath}${suffix}`;
    if (existsSync(sidecar)) {
      try { unlinkSync(sidecar); } catch { /* ignore */ }
    }
  }
}

export function migrateObservationsIndex(
  homeDir: string,
  opts: MigrateObservationsOptions = {},
): MigrateObservationsResult {
  const apply = !!opts.apply;
  const removeSource = !!opts.removeSource;
  const doBackup = opts.backup !== false;
  const now = opts.now ?? Date.now();
  const root = resolve(homeDir);
  const dataDir = join(root, 'data', 'model-profiles');
  const sourcePath = join(dataDir, 'observations.json');
  const targetPath = join(dataDir, 'observations.sqlite');

  if (!existsSync(sourcePath)) {
    return {
      sourcePath,
      targetPath,
      sourceExists: false,
      sourceBytes: 0,
      rawRows: 0,
      uniqueRows: 0,
      bySource: {},
      applied: false,
      removedSource: false,
    };
  }

  const sourceBytes = statSync(sourcePath).size;
  const parsed = JSON.parse(readFileSync(sourcePath, 'utf8')) as unknown;
  if (!Array.isArray(parsed)) {
    throw new Error(`Invalid observations.json (expected JSON array): ${sourcePath}`);
  }

  const deduped = new Map<string, Observation>();
  for (const item of parsed) {
    if (!item || typeof item !== 'object') continue;
    const obs = item as Observation;
    if (typeof obs.id !== 'string' || !obs.id || typeof obs.source !== 'string' || typeof obs.at !== 'number') {
      continue;
    }
    deduped.set(obs.id, obs);
  }

  const sorted = [...deduped.values()].sort((a, b) => a.at - b.at || a.id.localeCompare(b.id));
  const bySource: Record<string, number> = {};
  for (const obs of sorted) {
    bySource[obs.source] = (bySource[obs.source] ?? 0) + 1;
  }

  if (!apply) {
    return {
      sourcePath,
      targetPath,
      sourceExists: true,
      sourceBytes,
      rawRows: parsed.length,
      uniqueRows: sorted.length,
      bySource,
      applied: false,
      removedSource: false,
    };
  }

  let backupPath: string | undefined;
  if (doBackup) {
    backupPath = join(root, 'backups', `model-profiles-observations-migration-${formatStamp(now)}`, 'observations.json');
    mkdirSync(dirname(backupPath), { recursive: true });
    copyFileSync(sourcePath, backupPath);
  }

  const tempPath = `${targetPath}.${process.pid}.${now}.tmp`;
  removeSidecars(tempPath);
  if (existsSync(tempPath)) unlinkSync(tempPath);

  const db = openObservationsDb(tempPath);
  try {
    const stmt = db.prepare(`
      INSERT INTO observations (id, source, at, model, client, data)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        source = excluded.source,
        at = excluded.at,
        model = excluded.model,
        client = excluded.client,
        data = excluded.data
    `);
    db.exec('BEGIN');
    try {
      for (const obs of sorted) {
        stmt.run(obs.id, obs.source, obs.at, obs.model ?? null, obs.client ?? null, JSON.stringify(obs));
      }
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    const { n } = db.prepare('SELECT count(*) AS n FROM observations').get() as { n: number };
    if (n !== sorted.length) {
      throw new Error(`Row count mismatch after conversion: expected ${sorted.length}, got ${n}`);
    }
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  } finally {
    db.close();
  }
  removeSidecars(tempPath);
  removeSidecars(targetPath);
  renameSync(tempPath, targetPath);

  let removedSource = false;
  if (removeSource) {
    unlinkSync(sourcePath);
    removedSource = true;
  }

  return {
    sourcePath,
    targetPath,
    sourceExists: true,
    sourceBytes,
    rawRows: parsed.length,
    uniqueRows: sorted.length,
    bySource,
    applied: true,
    removedSource,
    ...(backupPath ? { backupPath } : {}),
    targetBytes: statSync(targetPath).size,
  };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const args = process.argv.slice(2);
  let homeDir: string | undefined;
  let apply = false;
  let removeSource = false;
  let backup = true;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--apply') apply = true;
    else if (arg === '--remove-source') removeSource = true;
    else if (arg === '--no-backup') backup = false;
    else if (arg === '--home' && args[i + 1]) homeDir = args[++i];
    else if (!arg.startsWith('-') && !homeDir) homeDir = arg;
    else {
      console.error(`Unknown argument: ${arg}`);
      process.exit(1);
    }
  }
  if (!homeDir) {
    console.error('Usage: node --conditions=source scripts/migrate-model-profiles-observations.ts <HOME> [--apply] [--remove-source] [--no-backup]');
    process.exit(1);
  }
  const result = migrateObservationsIndex(homeDir, { apply, removeSource, backup });
  console.log(JSON.stringify(result, null, 2));
}
