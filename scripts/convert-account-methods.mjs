#!/usr/bin/env node
// One-time offline conversion for hosts that stored client accounts with `authMode` before accounts gained a
// `method`. Run it with the host stopped, before starting a host that carries the methods change:
//
//   node scripts/convert-account-methods.mjs <host home>
//
// It rewrites <home>/plugins/keys/keys.json only; secrets stay in <home>/secrets/. A client that declared only a
// login has method `login`; the old pasted-token accounts have method `token`.
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const home = process.argv[2];
if (!home) {
  console.error('usage: node scripts/convert-account-methods.mjs <host home>');
  process.exit(2);
}
const file = join(home, 'plugins', 'keys', 'keys.json');
let items;
try {
  items = JSON.parse(readFileSync(file, 'utf8'));
} catch (error) {
  console.error(`cannot read ${file}: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
if (!Array.isArray(items)) {
  console.error(`${file} is not a list`);
  process.exit(1);
}
let converted = 0;
for (const item of items) {
  if (!item || typeof item !== 'object' || !item.adapter) continue;
  if (!item.method) {
    item.method = item.authMode === 'token' ? 'token' : 'login';
    converted += 1;
  }
  delete item.authMode;
}
writeFileSync(file, `${JSON.stringify(items, null, 2)}\n`, { mode: 0o600 });
console.log(`converted ${converted} account(s) in ${file}`);
