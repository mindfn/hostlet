// One-time offline migration. See docs/host-design.md, "Member configuration".
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { preparePrivateFiles } from '../packages/platform/src/files.ts';

type RecordData = Record<string, unknown>;
type Change = { id: string; adapter: string; fallback: ('adapterTitle' | 'methodName')[] };

function record(value: unknown): value is RecordData {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function label(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}

export function migrateKeyAccountDisplay(home: string, catalog: unknown, apply = false): { changes: Change[]; backup?: string } {
  if (!Array.isArray(catalog) || catalog.some((row: unknown) => !record(row) || !label(row.name))) {
    throw new Error('The adapter catalog must be the JSON array from GET /api/adapters.');
  }
  const clients = new Map((catalog as RecordData[]).map(row => [row.name, row]));
  const file = join(home, 'plugins', 'keys', 'keys.json');
  if (!existsSync(file)) return { changes: [] };
  const source = readFileSync(file, 'utf8');
  const items: unknown = JSON.parse(source);
  if (!Array.isArray(items)) throw new Error(`${file} must contain an array.`);

  const changes: Change[] = [];
  for (const item of items as unknown[]) {
    if (!record(item) || !('adapter' in item)) continue;
    const id = label(item.id), adapter = label(item.adapter), method = label(item.method);
    // Never change the selected auth method or infer a new one from today's catalog.
    if (!id || !adapter) throw new Error('Invalid account id or adapter in keys.json.');
    if (label(item.adapterTitle) && (!method || label(item.methodName)) && label(item.dir)) continue;
    const row = clients.get(adapter);
    const methods = record(row?.capabilities) && Array.isArray(row.capabilities.accountMethods) ? row.capabilities.accountMethods : [];
    const selected: unknown = method
      ? methods.find((candidate: unknown) => record(candidate) && candidate.id === method)
      : methods.length === 1 ? methods[0] : undefined;
    const fallback: Change['fallback'] = [];
    if (!label(item.adapterTitle)) {
      const title = label(row?.title);
      item.adapterTitle = title ?? adapter;
      if (!title) fallback.push('adapterTitle');
    }
    if (!label(item.methodName)) {
      const title = record(selected) ? label(selected.name) : undefined;
      if (title ?? method) item.methodName = title ?? method;
      if (!title && method) fallback.push('methodName');
    }
    if (!label(item.dir)) item.dir = join('secrets', 'accounts', id);
    if (!label(item.icon) && label(row?.icon)) item.icon = row?.icon;
    const color = record(row?.memberTemplate) ? row.memberTemplate.color : undefined;
    const primary = label(record(color) ? color.primary : color);
    if (!label(item.color) && primary) item.color = primary;
    changes.push({ id, adapter, fallback });
  }
  if (!apply || !changes.length) return { changes };

  const backups = join(home, 'backups');
  mkdirSync(backups, { mode: 0o700, recursive: true });
  const backupDir = mkdtempSync(join(backups, 'key-account-display-'));
  const backup = join(backupDir, 'keys.json');
  const staging = mkdtempSync(join(dirname(file), '.key-account-display-'));
  try {
    const next = join(staging, 'keys.json');
    // The backup and replacement live in different private directories. Protect and reserve each
    // stage independently so every file has its ACL before either write starts.
    preparePrivateFiles([backup], dirname(backup));
    preparePrivateFiles([next], dirname(next));
    writeFileSync(backup, source, { mode: 0o600 });
    writeFileSync(next, `${JSON.stringify(items, null, 2)}\n`, { mode: 0o600 });
    renameSync(next, file);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
  return { changes, backup };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [home, catalog, ...extra] = process.argv.slice(2);
  const apply = extra.length === 1 && extra[0] === '--apply';
  if (!home || !catalog || (extra.length && !apply)) {
    throw new Error('Usage: node scripts/migrate-key-account-display.ts HOME ADAPTERS_JSON [--apply]');
  }
  const result = migrateKeyAccountDisplay(resolve(home), JSON.parse(readFileSync(catalog, 'utf8')), apply);
  console.log(JSON.stringify(result, null, 2));
  if (!apply && result.changes.length) console.log('Preview only. Stop the host before repeating with --apply.');
}
