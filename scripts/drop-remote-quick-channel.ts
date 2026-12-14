// One-time cleanup after quick tunnels were removed from remote access. Never run at startup.
// Preview: node scripts/drop-remote-quick-channel.ts /absolute/path/to/hostlet-home
// Once the old plugin is stopped or before reloading the new one, repeat with --apply.
// Only a saved quick channel is dropped; the port and any named channel stay untouched.
import { lstatSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { randomUUID } from 'node:crypto';

const [home, flag, ...rest] = process.argv.slice(2);
if (!home || !isAbsolute(home) || (flag !== undefined && flag !== '--apply') || rest.length) {
  throw new Error('Usage: node scripts/drop-remote-quick-channel.ts /absolute/hostlet-home [--apply]');
}
const dir = join(home, 'data', 'remote-access');
const file = join(dir, 'channel.json');
const stat = lstatSync(file, { throwIfNoEntry: false });
if (!stat) {
  console.log('No remote-access channel file.');
} else {
  if (!stat.isFile()) throw new Error('Expected a regular channel.json');
  let data: { channel?: { kind?: unknown }; enabled?: unknown } & Record<string, unknown>;
  try { data = JSON.parse(readFileSync(file, 'utf8')); }
  catch { throw new Error('Invalid channel.json'); }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Expected a JSON object');
  if (data.channel?.kind !== 'quick') console.log('No quick channel saved.');
  else if (!flag) console.log('Would remove the saved quick channel and turn the channel off. Use --apply to proceed.');
  else {
    delete data.channel;
    data.enabled = false;
    const tmp = join(dir, '.channel-' + randomUUID());
    try {
      writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
      renameSync(tmp, file);
    } finally { rmSync(tmp, { force: true }); }
    console.log('Removed the quick channel. Pick a subdomain in Settings → Remote access to connect again.');
  }
}
