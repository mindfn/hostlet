// Run offline AFTER the last old process has written its receipt and BEFORE starting the new code.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { preparePrivateFiles } from '../packages/platform/src/files.ts';

function object(source: string, path: string): Record<string, unknown> {
  const value = JSON.parse(source);
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`Expected an object in ${path}`);
  return value;
}

export function migrateRestartToOps(home: string, apply = false) {
  const old = join(home, 'plugins', 'restart');
  const ops = join(home, 'plugins', 'ops');
  const changes = [];
  for (const name of ['settings.json', 'pending.json']) {
    const source = join(old, name);
    if (!existsSync(source)) continue;
    const target = join(ops, name);
    const original = readFileSync(source, 'utf8');
    const input = object(original, source);
    const previous = existsSync(target) ? readFileSync(target, 'utf8') : undefined;
    const current = previous === undefined ? {} : object(previous, target);
    if (name === 'pending.json') {
      if (previous !== undefined && !isDeepStrictEqual(input, current)) throw new Error('Conflicting pending restart receipts');
    } else {
      for (const [key, value] of Object.entries(input)) {
        if (Object.hasOwn(current, key) && !isDeepStrictEqual(current[key], value)) throw new Error(`Conflicting ops setting: ${key}`);
      }
    }
    const next = name === 'pending.json' ? original : JSON.stringify({ ...current, ...input }, null, 2) + '\n';
    changes.push({ name, source, target, original, previous, next });
  }
  const files = changes.map((change) => change.name);
  if (!apply || !changes.length) return { files };

  const backups = join(home, 'backups');
  mkdirSync(backups, { recursive: true, mode: 0o700 });
  const backup = mkdtempSync(join(backups, 'restart-to-ops-'));
  mkdirSync(ops, { recursive: true, mode: 0o700 });
  const staging = mkdtempSync(join(ops, '.restart-to-ops-'));
  const write = (path: string, value: string) => {
    preparePrivateFiles([path]);
    writeFileSync(path, value, { mode: 0o600 });
  };
  try {
    for (const { name, original, previous, next } of changes) {
      write(join(backup, 'restart-' + name), original);
      if (previous !== undefined) write(join(backup, 'ops-' + name), previous);
      write(join(staging, name), next);
    }
    // A partial run is retryable. Delete no source before every destination is in place.
    for (const { name, target } of changes) renameSync(join(staging, name), target);
    for (const { source } of changes) rmSync(source);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
  return { files, backup };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const [home, flag, extra] = process.argv.slice(2);
  if (!home || home.startsWith('-') || (flag !== undefined && flag !== '--apply') || extra !== undefined) {
    throw new Error('Usage: node scripts/migrate-restart-to-ops.ts HOME [--apply]');
  }
  console.log(JSON.stringify(migrateRestartToOps(resolve(home), flag === '--apply')));
}
