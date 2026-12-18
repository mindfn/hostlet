// One-time offline migration. See docs/host-design.md, "回合失败" (failed turns go to member-health).
// Older hosts sent one `recovery.fail:<replyId>` notice per unclassified failure. This moves each of them into
// member-health's pending list, so the next start shows it as a grouped member-health notice, and takes the old
// notice away. A notice is left exactly as it was when its reply, attempt, topic or member cannot be read, or when
// the topic's own records no longer show that attempt as the reply's failed end (archived or deleted topic, deleted
// or retried reply): member-health would not take it over, and the old notice is the only place it still shows.
// Quota cooldowns saved by recovery are gone with the cooldown itself; their failures already have member-health
// notices, so the saved list is only dropped from recovery's state.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { preparePrivateFiles } from '../packages/platform/src/files.ts';

type RecordData = Record<string, unknown>;
type Reference = { topicId: string; memberId: string; replyId: string; turnId: string };
type Kept = { key: string; reason: string };

const prefix = 'recovery.fail:';

function record(value: unknown): value is RecordData {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value ? value : undefined;
}

function readArray(file: string): { source?: string; items: unknown[] } {
  if (!existsSync(file)) return { items: [] };
  const source = readFileSync(file, 'utf8');
  const items: unknown = JSON.parse(source);
  if (!Array.isArray(items)) throw new Error(`${file} must contain an array.`);
  return { source, items };
}

function referenceOf(notice: RecordData, replyId: string): Reference | string {
  const from = notice.from;
  const memberId = record(from) && from.kind === 'member' ? text(from.id) : undefined;
  if (!memberId) return 'not sent for a member';
  const actions = Array.isArray(notice.actions) ? notice.actions.filter(record) : [];
  const retry = actions.find((action) => record(action.body) && text(action.body.turnId));
  const turnId = retry && record(retry.body) ? text(retry.body.turnId) : undefined;
  if (!turnId) return 'no attempt on the retry action';
  const opened = /^chat-([^/]+)\/(.+)$/.exec(text(notice.open) ?? '');
  const path = /^\/api\/topics\/([^/]+)\/turns\/([^/]+)\/retry$/.exec(text(retry?.path) ?? '');
  const topicId = opened?.[2] === replyId ? opened[1] : path && decodeURIComponent(path[2]!) === replyId ? decodeURIComponent(path[1]!) : undefined;
  if (!topicId) return 'no topic for the reply';
  return { topicId, memberId, replyId, turnId };
}

// The topic's channel is the record of its messages: the last full line of a reply is its current state.
function stillFailed(topicsDir: string, { topicId, replyId, turnId }: Reference): string | undefined {
  const dir = join(topicsDir, topicId);
  const topic = existsSync(join(dir, 'topic.json')) ? JSON.parse(readFileSync(join(dir, 'topic.json'), 'utf8')) as unknown : undefined;
  if (!record(topic)) return 'topic not found';
  if (topic.archivedAt != null || topic.deletedAt != null) return 'topic archived or deleted';
  let last: RecordData | undefined;
  if (existsSync(join(dir, 'channel.jsonl'))) {
    for (const line of readFileSync(join(dir, 'channel.jsonl'), 'utf8').split('\n')) {
      if (!line.includes(replyId)) continue;
      const entry: unknown = JSON.parse(line);
      if (record(entry) && entry.id === replyId) last = entry;
    }
  }
  if (!last) return 'reply not found';
  if (last.op === 'delete') return 'reply deleted';
  if (last.turnId !== turnId || !record(last.terminal) || last.terminal.status !== 'failed') return 'reply has moved past this attempt';
}

type Result = { moved: Reference[]; kept: Kept[]; cooldowns: number; backup?: string };

function readRecord(file: string): { source?: string; value?: RecordData } {
  if (!existsSync(file)) return {};
  const source = readFileSync(file, 'utf8');
  const value: unknown = JSON.parse(source);
  if (!record(value)) throw new Error(`${file} must contain an object.`);
  return { source, value };
}

export function migrateRecoveryFailNotices(home: string, apply = false, topicsDir = join(home, 'topics')): Result {
  const recoveryFile = join(home, 'plugins', 'recovery', 'pending.json');
  const recovery = readRecord(recoveryFile);
  const cooldowns = recovery.value && 'cooldowns' in recovery.value
    ? Array.isArray(recovery.value.cooldowns) ? recovery.value.cooldowns.length : 0 : undefined;
  const noticesFile = join(home, 'plugins', 'notices', 'notices.json');
  const pendingFile = join(home, 'plugins', 'member-health', 'pending.json');
  const notices = readArray(noticesFile), pending = readArray(pendingFile);
  // A muted replacement would never show, so the old notice stays where the owner can still see it.
  const muted = readArray(join(home, 'plugins', 'notices', 'muted.json')).items.flatMap((rule) => record(rule) && text(rule.key) ? [rule.key as string] : []);
  const silenced = (key: string) => muted.some((rule) => rule === key || (rule.endsWith(':') && key.startsWith(rule) && !key.slice(rule.length).includes(':')));
  const known = new Map(pending.items.filter(record).flatMap((ref) => text(ref.replyId) ? [[ref.replyId as string, ref]] : []));
  const moved: Reference[] = [], kept: Kept[] = [], gone = new Set<unknown>();
  for (const notice of notices.items) {
    if (!record(notice) || !text(notice.key)?.startsWith(prefix)) continue;
    const key = notice.key as string, replyId = key.slice(prefix.length);
    const ref = referenceOf(notice, replyId);
    if (typeof ref === 'string') {
      kept.push({ key, reason: ref });
      continue;
    }
    if (silenced('member-health:' + replyId)) {
      kept.push({ key, reason: 'member-health notices are muted' });
      continue;
    }
    const stale = stillFailed(topicsDir, ref);
    if (stale) {
      kept.push({ key, reason: stale });
      continue;
    }
    const existing = known.get(replyId);
    if (existing && existing.turnId !== ref.turnId) {
      kept.push({ key, reason: 'member-health already tracks another attempt of this reply' });
      continue;
    }
    if (!existing) {
      pending.items.push(ref);
      known.set(replyId, ref);
    }
    moved.push(ref);
    gone.add(notice);
  }
  if (!apply || (!moved.length && cooldowns === undefined)) return { moved, kept, cooldowns: cooldowns ?? 0 };

  const backups = join(home, 'backups');
  mkdirSync(backups, { mode: 0o700, recursive: true });
  const backupDir = mkdtempSync(join(backups, 'recovery-fail-notices-'));
  const writes: [string, string, string | undefined, string][] = [];
  if (moved.length) {
    writes.push([pendingFile, `${JSON.stringify(pending.items, null, 2)}\n`, pending.source, 'member-health-pending.json']);
    writes.push([noticesFile, `${JSON.stringify(notices.items.filter((notice) => !gone.has(notice)), null, 2)}\n`, notices.source, 'notices.json']);
  }
  if (cooldowns !== undefined) {
    const { cooldowns: _dropped, ...rest } = recovery.value!;
    writes.push([recoveryFile, `${JSON.stringify(rest, null, 2)}\n`, recovery.source, 'recovery-pending.json']);
  }
  for (const [, , source, name] of writes) {
    if (source === undefined) continue;
    const backup = join(backupDir, name);
    preparePrivateFiles([backup]);
    writeFileSync(backup, source, { mode: 0o600 });
  }
  // Member-health's list is written first: if the second step fails, the failure shows twice rather than never.
  for (const [file, content] of writes) {
    mkdirSync(dirname(file), { recursive: true });
    const staging = mkdtempSync(join(dirname(file), '.recovery-fail-notices-'));
    try {
      const next = join(staging, 'next.json');
      preparePrivateFiles([next]);
      writeFileSync(next, content, { mode: 0o600 });
      renameSync(next, file);
    } finally {
      rmSync(staging, { recursive: true, force: true });
    }
  }
  return { moved, kept, cooldowns: cooldowns ?? 0, backup: backupDir };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [home, ...extra] = process.argv.slice(2);
  const apply = extra.length === 1 && extra[0] === '--apply';
  if (!home || (extra.length && !apply)) throw new Error('Usage: [HOSTLET_TOPICS_DIR=DIR] node scripts/migrate-recovery-fail-notices.ts HOME [--apply]');
  // Hosts that keep topics elsewhere name the folder with HOSTLET_TOPICS_DIR, as when starting the host.
  const topics = process.env.HOSTLET_TOPICS_DIR?.trim();
  const result = migrateRecoveryFailNotices(resolve(home), apply, topics ? resolve(topics) : undefined);
  console.log(JSON.stringify(result, null, 2));
  if (!apply && (result.moved.length || result.cooldowns)) console.log('Preview only. Stop the host before repeating with --apply.');
}
