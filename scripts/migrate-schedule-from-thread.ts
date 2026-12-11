// One-time offline migration for persisted schedule tasks: rename legacy `args.thread` / `notify.thread` to `fromThread`.
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

type RecordData = Record<string, unknown>;
type Change = { id: string; fields: string[] };

function record(value: unknown): value is RecordData {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function nonEmpty(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function moveThreadField(container: RecordData): boolean {
  if (!('thread' in container)) return false;
  const legacy = nonEmpty(container.thread);
  delete container.thread;
  if (legacy && !nonEmpty(container.fromThread)) container.fromThread = legacy;
  return true;
}

export function migrateScheduleFromThread(home: string, apply = false): { changes: Change[]; backup?: string } {
  const file = join(home, 'plugins', 'schedule', 'tasks.json');
  if (!existsSync(file)) return { changes: [] };
  const items: unknown = JSON.parse(readFileSync(file, 'utf8'));
  if (!Array.isArray(items)) throw new Error(`${file} must contain a JSON array.`);

  const changes: Change[] = [];
  for (const item of items) {
    if (!record(item)) continue;
    const id = nonEmpty(item.id) ?? '(unknown)';
    const fields: string[] = [];
    if (item.op === 'schedule.remind' && record(item.args) && moveThreadField(item.args)) {
      fields.push('args.thread -> args.fromThread');
    }
    if (record(item.notify) && moveThreadField(item.notify)) {
      fields.push('notify.thread -> notify.fromThread');
    }
    if (Array.isArray(item.steps)) {
      for (const [index, step] of item.steps.entries()) {
        if (record(step) && step.op === 'schedule.remind' && record(step.args) && moveThreadField(step.args)) {
          fields.push(`steps[${index}].args.thread -> fromThread`);
        }
      }
    }
    if (fields.length) changes.push({ id, fields });
  }
  if (!apply || !changes.length) return { changes };

  const backups = join(home, 'backups');
  mkdirSync(backups, { mode: 0o700, recursive: true });
  const backupDir = mkdtempSync(join(backups, 'schedule-from-thread-'));
  const backup = join(backupDir, 'tasks.json');
  copyFileSync(file, backup);
  chmodSync(backup, 0o600);
  const staging = mkdtempSync(join(dirname(file), '.schedule-from-thread-'));
  try {
    const next = join(staging, 'tasks.json');
    writeFileSync(next, `${JSON.stringify(items, null, 2)}\n`, { mode: 0o600 });
    renameSync(next, file);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
  return { changes, backup };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [home, ...extra] = process.argv.slice(2);
  const apply = extra.length === 1 && extra[0] === '--apply';
  if (!home || (extra.length && !apply)) {
    throw new Error('Usage: node scripts/migrate-schedule-from-thread.ts HOME [--apply]');
  }
  const result = migrateScheduleFromThread(resolve(home), apply);
  console.log(JSON.stringify(result, null, 2));
  if (!apply && result.changes.length) console.log('Preview only. Stop the host before repeating with --apply.');
}
