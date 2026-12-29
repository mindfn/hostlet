#!/usr/bin/env node
// Run once, with the old host stopped. No plugins or channel history are loaded.
import { existsSync, lstatSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';

const { values } = parseArgs({ options: { home: { type: 'string' }, apply: { type: 'boolean' } } });
const home = resolve(values.home || join(homedir(), '.hostlet'));
const file = join(home, 'plugin-members.json');
const database = join(home, 'hostlet.db');
if (!existsSync(file) && !existsSync(database)) throw new Error('No hostlet data in ' + home);

function clean() {
  const original = existsSync(file) ? readFileSync(file) : undefined;
  const records = original ? JSON.parse(original.toString('utf8')) : [];
  if (!Array.isArray(records)) throw new Error('Expected a list in ' + file);
  const keep = records.filter((m) => m.identity?.external !== true && m.external !== true);
  const removed = records.length - keep.length;
  const db = existsSync(database) ? new DatabaseSync(database, { readOnly: !values.apply }) : undefined;
  try {
    const columns = db?.prepare('PRAGMA table_info(a2a_addressed)').all() ?? [];
    const addColumn = columns.length > 0 && !columns.some((c) => c.name === 'delivery_error');
    console.log(JSON.stringify({ home, apply: !!values.apply, removed, addColumn }));
    if (!values.apply || !(removed || addColumn)) return;
    let staged;
    if (removed) {
      const backup = mkdtempSync(join(home, 'backup-external-members-'));
      writeFileSync(join(backup, 'plugin-members.json'), original, { mode: 0o600, flag: 'wx', flush: true });
      console.log('Backup: ' + backup);
      staged = join(backup, 'clean.json');
      writeFileSync(staged, JSON.stringify(keep, null, 2) + '\n', { mode: 0o600, flag: 'wx', flush: true });
    }
    // An additive, atomic DDL statement. All old receipt values stay intact even on rollback to the old host.
    if (addColumn) db.exec('ALTER TABLE a2a_addressed ADD COLUMN delivery_error TEXT');
    if (staged) renameSync(staged, file);
  } finally { db?.close(); }
}

if (!values.apply) clean();
else {
  // Same zero-byte SQLite lock as lockHome. An interrupted run can safely be repeated.
  const path = join(home, '.hostlet.lock');
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (info && (!info.isFile() || info.size || info.nlink !== 1)) throw new Error('Invalid home lock: ' + path);
  const lock = new DatabaseSync(path);
  try {
    lock.exec('PRAGMA journal_mode = MEMORY; BEGIN EXCLUSIVE;');
    clean();
  } finally { lock.close(); }
}
