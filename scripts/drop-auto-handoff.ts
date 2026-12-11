// Offline, one time: what the old handoff plugin left behind (2026-12). The runtime does not use this script.
// Preview: node scripts/drop-auto-handoff.ts HOME [TOPICS]
// Stop the host, then repeat with --apply. It backs up hostlet.db and every note it changes into
// HOME/backups/drop-auto-handoff-<time>/, then
// - withdraws seal requests the old plugin sent over the shadow sideband (system sender 会话续接) that no member has
//   read yet: marked read, deleted in the index, and a delete line appended to the topic's channel.jsonl;
// - strips the [宿主自动结构化交接] part from every handoff/<handle>.md, deleting notes left empty.
// Running it again finds nothing more. Retire it once 4170 has moved.
import { appendFileSync, copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { registerMessageSearchText } from '../src/core/message-search.ts';

const TOPIC = /^top_[a-z0-9]+$/;
const SENDER = '会话续接';
const AUTO = '[宿主自动结构化交接]';
const SPLIT = `\n\n---\n\n${AUTO}`;

/** A note without the host's automatic part: '' when nothing the member wrote is left. */
export function memberNotes(text: string): string {
  const trimmed = text.trim();
  if (trimmed.startsWith(AUTO)) return '';
  const at = trimmed.indexOf(SPLIT);
  return (at >= 0 ? trimmed.slice(0, at) : trimmed).trim();
}

interface ChannelState {
  deleted: Set<string>;
  /** Valid newline-terminated prefix before any truncated trailing write. */
  prefix: string;
  truncated: boolean;
  needsNewline: boolean;
}

function inspectChannel(file: string): ChannelState {
  const raw = readFileSync(file, 'utf8');
  const deleted = new Set<string>();
  const lastNl = raw.lastIndexOf('\n');
  const complete = lastNl >= 0 ? raw.slice(0, lastNl) : '';
  const tail = lastNl >= 0 ? raw.slice(lastNl + 1) : raw;

  if (complete) {
    const lines = complete.split('\n');
    for (let i = 0; i < lines.length; i++) {
      const trimmed = lines[i]!.trim();
      if (!trimmed) continue;
      let event: { op?: string; id?: string };
      try {
        event = JSON.parse(trimmed) as { op?: string; id?: string };
      } catch (error) {
        throw new Error(`Invalid JSONL at ${file}:${i + 1}: ${error instanceof Error ? error.message : String(error)}`);
      }
      if (event.op === 'delete' && typeof event.id === 'string') deleted.add(event.id);
    }
  }

  let truncated = false;
  let needsNewline = false;
  let prefix = lastNl >= 0 ? raw.slice(0, lastNl + 1) : '';
  if (tail.trim()) {
    try {
      const event = JSON.parse(tail.trim()) as { op?: string; id?: string };
      if (event.op === 'delete' && typeof event.id === 'string') deleted.add(event.id);
      prefix = `${raw}\n`;
      needsNewline = true;
    } catch {
      // Unterminated malformed trailing line from an interrupted append: truncate back to the last valid newline on apply.
      truncated = true;
    }
  }

  return { deleted, prefix, truncated, needsNewline };
}

export function dropAutoHandoff(home: string, topicsDir = join(home, 'topics'), { apply = false } = {}) {
  const stamp = new Date().toISOString().replace(/[-:.]/g, '');
  let backup = join(home, 'backups', `drop-auto-handoff-${stamp}`);
  for (let n = 1; apply && existsSync(backup); n++) backup = join(home, 'backups', `drop-auto-handoff-${stamp}-${n}`);
  let backupCreated = false;
  const ensureBackup = () => {
    if (!backupCreated) {
      mkdirSync(backup, { recursive: true });
      backupCreated = true;
    }
  };

  const requests: { id: string; topicId: string; channel: string; deletedAt: number | null; needsDb: boolean; needsChannel: boolean }[] = [];
  const dbFile = join(home, 'hostlet.db');
  if (existsSync(dbFile)) {
    const db = new DatabaseSync(dbFile, { readOnly: !apply });
    try {
      const rows = db.prepare(`SELECT m.id AS id, m.topic_id AS topicId, m.deleted_at AS deletedAt,
          MAX(CASE WHEN a.message_id IS NOT NULL AND a.read_at IS NULL THEN 1 ELSE 0 END) AS hasUnread
        FROM messages m
        LEFT JOIN a2a_addressed a ON a.message_id = m.id
        WHERE m.from_kind = 'system' AND m.from_id = ?
          AND ((a.message_id IS NOT NULL AND a.read_at IS NULL AND m.deleted_at IS NULL)
            OR (m.deleted_at IS NOT NULL AND m.deleted_by = 'handoff'))
        GROUP BY m.id, m.topic_id, m.deleted_at`)
        .all(SENDER) as { id: string; topicId: string; deletedAt: number | null; hasUnread: number }[];
      const channelCache = new Map<string, ChannelState>();
      const stateFor = (channel: string) => {
        let state = channelCache.get(channel);
        if (!state) {
          state = inspectChannel(channel);
          channelCache.set(channel, state);
        }
        return state;
      };
      for (const row of rows) {
        const channel = join(topicsDir, row.topicId, 'channel.jsonl');
        const state = stateFor(channel);
        const needsDb = row.deletedAt === null || row.hasUnread === 1;
        const needsChannel = !state.deleted.has(row.id) || state.truncated;
        if (needsDb || needsChannel) requests.push({ ...row, channel, needsDb, needsChannel });
      }
      if (apply && requests.length) {
        const at = Date.now();
        // Write and verify authoritative channel tombstones before modifying SQLite.
        const byChannel = new Map<string, typeof requests>();
        for (const req of requests) {
          const group = byChannel.get(req.channel);
          if (group) group.push(req);
          else byChannel.set(req.channel, [req]);
        }
        for (const [channel, group] of byChannel) {
          const state = stateFor(channel);
          const toAppend = group
            .filter((req) => !state.deleted.has(req.id))
            .map((req) => `${JSON.stringify({ op: 'delete', id: req.id, by: 'handoff', at: req.deletedAt ?? at })}\n`)
            .join('');
          if (state.truncated) {
            ensureBackup();
            const copy = join(backup, 'topics', relative(topicsDir, channel));
            mkdirSync(dirname(copy), { recursive: true });
            copyFileSync(channel, copy);
            const tmp = `${channel}.tmp.${process.pid}`;
            writeFileSync(tmp, `${state.prefix}${toAppend}`);
            renameSync(tmp, channel);
          } else if (toAppend) {
            appendFileSync(channel, `${state.needsNewline ? '\n' : ''}${toAppend}`);
          }
          // Re-read and verify valid JSONL and every expected tombstone before touching SQLite.
          const verified = inspectChannel(channel);
          if (verified.truncated) throw new Error(`Authoritative channel log remains truncated: ${channel}`);
          for (const req of group) {
            if (!verified.deleted.has(req.id)) throw new Error(`Missing delete tombstone for ${req.id} in ${channel}`);
          }
          channelCache.set(channel, verified);
        }
        const dbWork = requests.filter((req) => req.needsDb);
        if (dbWork.length) {
          ensureBackup();
          registerMessageSearchText(db);
          db.exec(`VACUUM INTO '${join(backup, 'hostlet.db').replaceAll("'", "''")}'`);
          db.exec('BEGIN IMMEDIATE');
          const read = db.prepare('UPDATE a2a_addressed SET read_at = ? WHERE message_id = ? AND read_at IS NULL');
          const remove = db.prepare('UPDATE messages SET deleted_at = ?, deleted_by = ? WHERE id = ?');
          for (const { id } of dbWork) {
            read.run(at, id);
            remove.run(at, 'handoff', id);
          }
          db.exec('COMMIT');
        }
      }
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK');
      throw error;
    } finally {
      db.close();
    }
  }

  let stripped = 0, removed = 0;
  const topics = existsSync(topicsDir) ? readdirSync(topicsDir).filter((name) => TOPIC.test(name)) : [];
  for (const name of topics) {
    const dir = join(topicsDir, name, 'handoff');
    if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) continue;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
      const file = join(dir, entry.name);
      const text = readFileSync(file, 'utf8');
      if (!text.includes(AUTO)) continue;
      const kept = memberNotes(text);
      if (kept) stripped++;
      else removed++;
      if (!apply) continue;
      ensureBackup();
      const copy = join(backup, 'topics', relative(topicsDir, file));
      mkdirSync(dirname(copy), { recursive: true });
      copyFileSync(file, copy);
      if (kept) writeFileSync(file, `${kept}\n`);
      else rmSync(file);
    }
  }
  return { requests: requests.map(({ id }) => id), stripped, removed, ...(apply ? { backup } : {}) };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2), apply = args.includes('--apply');
  const [home, topics, ...rest] = args.filter((arg) => arg !== '--apply');
  if (!home || rest.length) throw Error('Usage: node scripts/drop-auto-handoff.ts HOME [TOPICS] [--apply]');
  console.log(JSON.stringify(dropAutoHandoff(resolve(home), topics ? resolve(topics) : undefined, { apply })));
  if (!apply) console.log('Preview only. Stop the host and repeat with --apply.');
}
