// One-time cleanup after switching to the gateway-owned passphrase. Never run at startup.
// Preview: node scripts/drop-remote-access-key.ts /absolute/path/to/hostlet-home
// Once the old host is stopped, repeat with --apply. No credentials are migrated or printed.
import { lstatSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { randomUUID } from 'node:crypto';

const [home, flag, ...rest] = process.argv.slice(2);
if (!home || !isAbsolute(home) || (flag !== undefined && flag !== '--apply') || rest.length) {
  throw new Error('Usage: node scripts/drop-remote-access-key.ts /absolute/hostlet-home [--apply]');
}
const dir = join(home, 'secrets');
const file = join(dir, 'remote-access.json');
const stat = lstatSync(file, { throwIfNoEntry: false });
if (!stat) {
  console.log('No legacy remote-access file.');
} else {
  if (!stat.isFile() || !lstatSync(dir).isDirectory()) throw new Error('Expected a regular secrets directory and file');
  let data: Record<string, unknown>;
  try { data = JSON.parse(readFileSync(file, 'utf8')); }
  catch { throw new Error('Invalid legacy remote-access JSON'); }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Expected a JSON object');
  if (!Object.hasOwn(data, 'accessKey')) console.log('No legacy accessKey.');
  else if (!flag) console.log('Would remove only remote-access.accessKey. Use --apply to proceed.');
  else {
    delete data.accessKey;
    if (!Object.keys(data).length) rmSync(file);
    else {
      const tmp = join(dir, '.remote-access-' + randomUUID());
      try {
        writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
        renameSync(tmp, file);
      } finally { rmSync(tmp, { force: true }); }
    }
    console.log('Removed legacy accessKey. Set the new passphrase in Settings → Remote access.');
  }
}
