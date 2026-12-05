// Offline, one time: every topic's files/ becomes artifacts/ (2026-12). The runtime does not use this script.
// Preview: node scripts/migrate-artifacts.ts HOME [TOPICS]
// Stop the host, then repeat with --apply. It backs up hostlet.db and every record it changes into
// HOME/backups/artifacts-migration-<time>/, rewrites the database in one transaction, then the topic records and
// documents, and renames each folder last, so an interrupted run simply runs again. Retire it once 4170 has moved.
import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, extname, join, relative, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { registerMessageSearchText } from '../src/core/message-search.ts';

const TOPIC = /^top_[a-z0-9]+$/;

/** Addresses and paths that name a topic's old folder, in any text. API routes and placeholders stay. */
export function rewriteText(text: string): string {
  return text
    .replace(/(res:topic\/top_[a-z0-9]+\/)files(?=[/"'\s)\]>`\\]|$)/g, '$1artifacts')
    .replace(/(?<!\/api\/topics)(\/top_[a-z0-9]+\/)files(?=\/)/g, '$1artifacts')
    .replace(/\]\(files\//g, '](artifacts/');
}

/** JSON records also hold topic-relative paths (`"files/a.png"`, a view's `"0:files"`); a bare `"files"` (a key, the files view) stays. */
export function rewriteJson(text: string): string {
  return rewriteText(text).replace(/"(\d+:)?files(\/[^"]*)?"/g, (whole, root: string | undefined, rest: string | undefined) =>
    root || rest ? `"${root ?? ''}artifacts${rest ?? ''}"` : whole);
}

function markdown(dir: string, depth = 0): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory() && depth < 16 && entry.name !== '.git' && entry.name !== 'node_modules') out.push(...markdown(path, depth + 1));
    else if (entry.isFile() && extname(entry.name).toLowerCase() === '.md') out.push(path);
  }
  return out;
}

/** What would change, and with `apply` change it. Returns undefined when no topic still has files/. */
export function migrateArtifacts(home: string, topicsDir = join(home, 'topics'), { apply = false } = {}) {
  if (!existsSync(topicsDir)) return;
  const all = readdirSync(topicsDir).filter((name) => TOPIC.test(name) && lstatSync(join(topicsDir, name)).isDirectory());
  const pending = all.filter((name) => lstatSync(join(topicsDir, name, 'files'), { throwIfNoEntry: false })?.isDirectory()
    && !existsSync(join(topicsDir, name, 'artifacts')));
  if (!pending.length) return;

  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*/, '');
  const backup = join(home, 'backups', `artifacts-migration-${stamp}`);
  if (apply) mkdirSync(backup, { recursive: true });

  let rows = 0;
  const dbFile = join(home, 'hostlet.db');
  if (existsSync(dbFile)) {
    const db = new DatabaseSync(dbFile, { readOnly: !apply });
    try {
      if (apply) {
        registerMessageSearchText(db);
        db.exec(`VACUUM INTO '${join(backup, 'hostlet.db').replaceAll("'", "''")}'`);
        db.exec('BEGIN IMMEDIATE');
      }
      const update = apply ? db.prepare('UPDATE messages SET content = ?, parts = ? WHERE id = ?') : undefined;
      for (const row of db.prepare(`SELECT id, content, parts FROM messages WHERE content LIKE '%files%' OR parts LIKE '%files%'`).all() as { id: string; content: string; parts: string }[]) {
        const content = rewriteText(row.content), parts = rewriteJson(row.parts);
        if (content === row.content && parts === row.parts) continue;
        update?.run(content, parts, row.id);
        rows++;
      }
      if (apply) db.exec('COMMIT');
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK');
      throw error;
    } finally {
      db.close();
    }
  }

  let files = 0;
  for (const name of all) {
    const dir = join(topicsDir, name);
    const records = readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && ['.json', '.jsonl', '.md'].includes(extname(entry.name).toLowerCase()))
      .map((entry) => join(dir, entry.name));
    // Documents link to each other; a topic's own skills and members' handoff notes link to its documents.
    const docs = ['files', 'artifacts', 'skills', 'handoff']
      .flatMap((folder) => lstatSync(join(dir, folder), { throwIfNoEntry: false })?.isDirectory() ? markdown(join(dir, folder)) : []);
    for (const file of [...records, ...docs]) {
      const text = readFileSync(file, 'utf8');
      const next = /\.jsonl?$/i.test(file) ? rewriteJson(text) : rewriteText(text);
      if (next === text) continue;
      files++;
      if (!apply) continue;
      const kept = join(backup, 'topics', relative(topicsDir, file));
      mkdirSync(dirname(kept), { recursive: true });
      copyFileSync(file, kept);
      writeFileSync(file + '.migrating', next);
      renameSync(file + '.migrating', file);
    }
  }
  if (apply) for (const name of pending) renameSync(join(topicsDir, name, 'files'), join(topicsDir, name, 'artifacts'));
  return { topics: pending.length, files, rows, ...(apply ? { backup } : {}) };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2), apply = args.includes('--apply');
  const [home, topics, ...rest] = args.filter((arg) => arg !== '--apply');
  if (!home || rest.length) throw Error('Usage: node scripts/migrate-artifacts.ts HOME [TOPICS] [--apply]');
  const result = migrateArtifacts(resolve(home), topics ? resolve(topics) : undefined, { apply });
  console.log(result ? JSON.stringify(result) : 'Nothing to move: no topic still has files/.');
  if (result && !apply) console.log('Preview only. Stop the host and repeat with --apply.');
}
