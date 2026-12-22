// Offline, one time: stored messages with the retired `visibility: 'shadow'` (2026-12). The runtime does not use this script.
// Check: node scripts/migrate-shadow-visibility.ts HOME
// Convert: stop the host, then node scripts/migrate-shadow-visibility.ts HOME --out NEW_DIR. HOME is only read.
// A request (it has recipients) becomes visible to its recipients, a reply (none) to its author; anything else stops
// the run and is listed. NEW_DIR receives hostlet.db and the changed topics/<id>/channel.jsonl; copy them over the same
// stopped copy of HOME, remove the old database's -wal/-shm, and start the new version. To go back, restore the old
// version and the copy taken before converting. Nobody gains a waiting message and the owner is on no list; the
// recipients and authors can look these messages up from now on. Retire it once 4170 has moved.
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

type Sender = { kind: string; id: string };
type Conversion = { topicId: string; to: string[]; next: string[]; from?: Sender };
type Row = Record<string, string | number | null>;
const SHADOW = '"visibility":"shadow"';
const routingOf = (raw: string): { to: string[]; visibility?: unknown } => { const v = JSON.parse(raw); return Array.isArray(v) ? { to: v } : v; };
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
function check(ok: unknown, what: string): asserts ok { if (!ok) throw new Error(what); }

/** Every channel file and the shadow lines in it with what each becomes; throws listing anything the rules do not cover. */
function scanChannels(topicsDir: string) {
  const files = new Map<string, { rows: string[]; changes: { index: number; rewritten: string }[] }>();
  const converted = new Map<string, Conversion>(), problems: string[] = [];
  for (const topicId of existsSync(topicsDir) ? readdirSync(topicsDir).sort() : []) {
    const file = join(topicsDir, topicId, 'channel.jsonl');
    if (!existsSync(file)) continue;
    const rows = readFileSync(file, 'utf8').split('\n'), changes: { index: number; rewritten: string }[] = [];
    rows.forEach((line, index) => {
      if (!line.trim()) return;
      const row = JSON.parse(line) as { id?: string; to?: string[]; from?: Sender; visibility?: unknown };
      if (row.visibility !== 'shadow' || !row.id) return;
      const where = `${topicId}:${index + 1} ${row.id}`;
      const to = Array.isArray(row.to) ? row.to : [];
      const next = to.length ? [...to] : row.from?.kind === 'member' ? [row.from.id] : undefined;
      if (!next) { problems.push(`${where} 发送者不是成员且没有收件人`); return; }
      if (next.includes('owner')) { problems.push(`${where} 名单里会有 owner`); return; }
      if (line.split(SHADOW).length !== 2) { problems.push(`${where} 一行里 shadow 字样不止一处`); return; }
      const rewritten = line.replace(SHADOW, '"visibility":' + JSON.stringify(next));
      check(same(JSON.parse(rewritten), { ...row, visibility: next }), `${where} 改写后其他字段变了`);
      const known = converted.get(row.id);
      if (known && !same(known.next, next)) { problems.push(`${where} 多行改写结果不一致`); return; }
      converted.set(row.id, { topicId, to, next, ...(row.from ? { from: row.from } : {}) });
      changes.push({ index, rewritten });
    });
    files.set(topicId, { rows, changes });
  }
  if (problems.length) throw new Error('无法按规则转换：\n' + problems.join('\n'));
  return { files, converted };
}

function scanDb(db: DatabaseSync, converted: Map<string, Conversion>) {
  const scalar = (sql: string, ...args: string[]) => Object.values(db.prepare(sql).get(...args) as Row)[0];
  check(scalar('PRAGMA integrity_check') === 'ok', '数据库完整性检查没通过');
  const hashOf = (sql: string, ...args: string[]) => {
    const hash = createHash('sha256');
    for (const row of db.prepare(sql).iterate(...args)) hash.update(JSON.stringify(row) + '\n');
    return hash.digest('hex');
  };
  const ids = JSON.stringify([...converted.keys()]);
  return {
    messages: scalar('SELECT COUNT(*) FROM messages') as number,
    shadow: db.prepare(`SELECT id, to_members FROM messages WHERE json_valid(to_members) AND json_type(to_members) = 'object'
      AND json_extract(to_members, '$.visibility') = 'shadow'`).all() as { id: string; to_members: string }[],
    unreadOnConverted: scalar('SELECT COUNT(*) FROM a2a_addressed WHERE read_at IS NULL AND message_id IN (SELECT value FROM json_each(?))', ids) as number,
    addressed: hashOf('SELECT * FROM a2a_addressed ORDER BY message_id, member_id'),
    others: hashOf('SELECT id, to_members FROM messages WHERE id NOT IN (SELECT value FROM json_each(?)) ORDER BY id', ids),
  };
}

export async function migrateShadowVisibility(home: string, out?: string) {
  if (out) {
    check(out !== home && !out.startsWith(home + '/'), '输出目录要在 HOME 之外');
    check(!existsSync(out), '输出目录要是一个还不存在的新目录');
  }
  const source = new DatabaseSync(join(home, 'hostlet.db'), { readOnly: true });
  try {
    const { files, converted } = scanChannels(join(home, 'topics'));
    const before = scanDb(source, converted);
    // The index must hold exactly the shadow messages the channel files hold, with the same recipients.
    check(same(before.shadow.map(({ id }) => id).sort(), [...converted.keys()].sort()), '频道文件与库里的 shadow 消息不是同一批');
    for (const { id, to_members } of before.shadow) check(same(routingOf(to_members).to, converted.get(id)!.to), `${id} 库里的收件人与频道文件不同`);
    check(before.unreadOnConverted === 0, '被转换的消息里还有未结清的待读');
    const kinds = [...converted.values()];
    const report = {
      converted: converted.size, requests: kinds.filter(({ to }) => to.length).length, replies: kinds.filter(({ to }) => !to.length).length,
      topics: new Set(kinds.map(({ topicId }) => topicId)).size, messages: before.messages, ...(out ? { out } : { dryRun: true }),
    };
    if (!out) return report;

    mkdirSync(out, { recursive: true, mode: 0o700 });
    const file = join(out, 'hostlet.db');
    await backup(source, file);
    {
      const db = new DatabaseSync(file);
      try {
        db.exec('BEGIN IMMEDIATE');
        const update = db.prepare(`UPDATE messages SET to_members = json_set(to_members, '$.visibility', json(?))
          WHERE id = ? AND json_extract(to_members, '$.visibility') = 'shadow'`);
        for (const [id, { next }] of converted) check(update.run(JSON.stringify(next), id).changes === 1, `${id} 没有改到库里`);
        db.exec('COMMIT');
        const written: string[] = [];
        for (const [topicId, { rows, changes }] of files) {
          if (!changes.length) continue;
          const next = [...rows];
          for (const { index, rewritten } of changes) next[index] = rewritten;
          mkdirSync(join(out, 'topics', topicId), { recursive: true });
          writeFileSync(join(out, 'topics', topicId, 'channel.jsonl'), next.join('\n'));
          written.push(topicId);
        }
        // Check the output against the input; any difference stops here.
        const after = scanDb(db, converted);
        check(after.shadow.length === 0, '库里还有 shadow');
        check(after.messages === before.messages, '消息总数变了');
        check(after.addressed === before.addressed, '待读记录变了，有人会多出待读');
        check(after.others === before.others, '其余消息的路由变了');
        const routed = db.prepare('SELECT to_members FROM messages WHERE id = ?');
        for (const [id, { to, next, from }] of converted) {
          const routing = routingOf((routed.get(id) as { to_members: string }).to_members);
          check(same(routing.to, to), `${id} 原收件人变了`);
          check(same(routing.visibility, next), `${id} 库里的名单不对`);
          const allowed = new Set([...to, ...(from?.kind === 'member' ? [from.id] : [])]);
          check(next.every((member) => allowed.has(member) && member !== 'owner'), `${id} 名单里有原收件人和作者以外的人`);
        }
        // The channel files rebuild the same routing: unchanged lines stay byte for byte, the last line of each converted
        // message carries its new list.
        for (const topicId of written) {
          const original = files.get(topicId)!;
          const rewritten = readFileSync(join(out, 'topics', topicId, 'channel.jsonl'), 'utf8').split('\n');
          check(rewritten.length === original.rows.length, `${topicId} 行数变了`);
          const changed = new Set(original.changes.map(({ index }) => index));
          rewritten.forEach((line, index) => check(changed.has(index) ? !line.includes(SHADOW) : line === original.rows[index], `${topicId}:${index + 1} 改动不对`));
          const last = new Map<string, { visibility?: unknown }>();
          for (const line of rewritten) if (line.trim()) { const row = JSON.parse(line); if (row.id && !row.op) last.set(row.id, row); }
          for (const [id, { topicId: at, next }] of converted) if (at === topicId) check(same(last.get(id)?.visibility, next), `${id} 频道文件与库不一致`);
        }
        return { ...report, written: written.length };
      } catch (error) {
        if (db.isTransaction) db.exec('ROLLBACK');
        throw error;
      } finally {
        db.close();
      }
    }
  } finally {
    source.close();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2), at = args.indexOf('--out');
  const out = at >= 0 ? args.splice(at, 2)[1] : undefined;
  const [home, ...rest] = args;
  if (!home || rest.length || (at >= 0 && !out)) throw Error('Usage: node scripts/migrate-shadow-visibility.ts HOME [--out NEW_DIR]');
  console.log(JSON.stringify(await migrateShadowVisibility(resolve(home), out && resolve(out)), null, 2));
  if (!out) console.log('Check only. Stop the host and repeat with --out NEW_DIR.');
}
