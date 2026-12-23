#!/usr/bin/env node
/**
 * One-time idempotent offline migration for unified cards triad (`from / by / to`)
 * and retired `plans` parallel patrol/notice artifacts (plan_mxzjydr1fa72c633).
 *
 * Stop the Hostlet host before running without `--dry-run`.
 *
 * Rules:
 *   1. Always back up modified files & `hostlet.db` to `<home>/backups/cards-triad-<timestamp>/` first.
 *   2. Only backfill missing fields; never rename or rewrite existing card fields:
 *      - Direct agent cards missing `card.by`: backfill `by = message.from.id`.
 *      - Historical cards missing `card.to`: backfill strictly via `message.to.filter(isPerson)`
 *        (deterministically excludes `tell`-appended agents; embedded `choice.ask` permission prompts
 *        whose reply `message.to` is empty fall back to `['owner']`).
 *   3. Clean retired `plans` artifacts: remove `plans.item:*` / `plans.attention` from `notices.json`,
 *      delete `plugins/plans/patrol.json`, and strip legacy `reminder` / `reminderSeq` from `plans.json`.
 *   4. Verify before/after total card count and pending card count across both `channel.jsonl` and `hostlet.db`.
 *      Exits non-zero if any count or invariant mismatches.
 *
 * Usage:
 *   node scripts/migrate-cards-triad.mjs [--home ~/.hostlet] [--dry-run] [--json]
 */

import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { registerMessageSearchText } from '../src/core/message-search.ts';

function check(ok, message) {
  if (!ok) throw new Error(message);
}

function writeAtomic(filePath, content) {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  writeFileSync(tmp, content, 'utf8');
  renameSync(tmp, filePath);
}

function loadMembers(homeDir) {
  const byId = new Map();
  const file = join(homeDir, 'members.json');
  if (existsSync(file)) {
    const list = JSON.parse(readFileSync(file, 'utf8'));
    if (Array.isArray(list)) {
      for (const m of list) {
        if (m && typeof m.id === 'string') byId.set(m.id, m);
      }
    }
  }
  const isPerson = (id) => typeof id === 'string' && (id === 'owner' || byId.get(id)?.kind === 'person');
  const isAgent = (id) => typeof id === 'string' && id !== 'owner' && byId.get(id)?.kind === 'agent';
  return { byId, isPerson, isAgent };
}

function routingToOf(rawToMembers) {
  try {
    const parsed = JSON.parse(rawToMembers || '[]');
    if (Array.isArray(parsed)) return parsed;
    if (parsed && typeof parsed === 'object' && Array.isArray(parsed.to)) return parsed.to;
  } catch {
    // Fall through
  }
  return [];
}

/**
 * Pure deterministic backfill for card parts on one message row.
 * Returns `{ changed, parts, addedBy, addedTo }`.
 */
function backfillCardParts(parts, { from, to, isPerson, isAgent, where }) {
  if (!Array.isArray(parts) || !parts.length) return { changed: false, parts, addedBy: 0, addedTo: 0 };
  let changed = false;
  let addedBy = 0;
  let addedTo = 0;
  const directAgent = from?.kind === 'member' && isAgent(from.id);
  const peopleTo = [...new Set((Array.isArray(to) ? to : []).filter(isPerson))];

  const nextParts = parts.map((part) => {
    if (!part || part.type !== 'card') return part;
    let next = part;
    const needBy = !part.by && directAgent;
    const needTo = !Array.isArray(part.to) || part.to.length === 0;
    if (!needBy && !needTo) return part;
    next = { ...part };
    if (needBy) {
      next.by = from.id;
      addedBy++;
      changed = true;
    }
    if (needTo) {
      const targetTo = peopleTo.length ? peopleTo : (part.kind === 'choice.ask' ? ['owner'] : []);
      check(targetTo.length > 0, `${where}: 无法按 message.to.filter(isPerson) 确定卡片收件人（kind=${part.kind}）`);
      next.to = targetTo;
      addedTo++;
      changed = true;
    }
    return next;
  });

  return { changed, parts: changed ? nextParts : parts, addedBy, addedTo };
}

function scanChannels(topicsDir, { isPerson, isAgent }) {
  const topicDirs = existsSync(topicsDir)
    ? readdirSync(topicsDir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort()
    : [];

  const filePlans = [];
  let totalCardMessages = 0;
  let pendingCardMessages = 0;
  let missingToLines = 0;
  let missingByLines = 0;
  let linesChanged = 0;
  let addedByTotal = 0;
  let addedToTotal = 0;

  for (const topicId of topicDirs) {
    const file = join(topicsDir, topicId, 'channel.jsonl');
    if (!existsSync(file)) continue;
    const raw = readFileSync(file, 'utf8');
    const lines = raw.split('\n');
    const latestById = new Map();
    const deletedIds = new Set();
    let fileChanged = false;
    const nextLines = lines.map((line, idx) => {
      if (!line.trim()) return line;
      const row = JSON.parse(line);
      if (!row || !row.id) return line;
      if (row.op === 'delete') {
        deletedIds.add(row.id);
        return line;
      }
      deletedIds.delete(row.id);
      if (!Array.isArray(row.parts) || !row.parts.some((p) => p?.type === 'card')) {
        latestById.set(row.id, row);
        return line;
      }
      const res = backfillCardParts(row.parts, {
        from: row.from,
        to: row.to,
        isPerson,
        isAgent,
        where: `${topicId}:${idx + 1} ${row.id}`,
      });
      latestById.set(row.id, row);
      if (res.addedBy) missingByLines++;
      if (res.addedTo) missingToLines++;
      if (!res.changed) return line;
      fileChanged = true;
      linesChanged++;
      addedByTotal += res.addedBy;
      addedToTotal += res.addedTo;
      return JSON.stringify({ ...row, parts: res.parts });
    });

    for (const [id, row] of latestById) {
      if (deletedIds.has(id)) continue;
      const cardParts = Array.isArray(row.parts) ? row.parts.filter((p) => p?.type === 'card') : [];
      if (!cardParts.length) continue;
      totalCardMessages += cardParts.length;
      for (const p of cardParts) {
        if (p.state === 'pending') pendingCardMessages++;
      }
    }

    if (fileChanged) {
      filePlans.push({ topicId, file, nextContent: nextLines.join('\n') });
    }
  }

  return {
    filePlans,
    stats: {
      totalCards: totalCardMessages,
      pendingCards: pendingCardMessages,
      missingToLines,
      missingByLines,
      linesChanged,
      addedByTotal,
      addedToTotal,
    },
  };
}

function scanDb(db, { isPerson, isAgent }) {
  const integrity = Object.values(db.prepare('PRAGMA integrity_check').get())[0];
  check(integrity === 'ok', `hostlet.db 完整性检查失败：${integrity}`);
  const hasMessages = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'messages'").get();
  if (!hasMessages) {
    return {
      updates: [],
      stats: { totalCards: 0, pendingCards: 0, missingToRows: 0, missingByRows: 0, addedByTotal: 0, addedToTotal: 0 },
    };
  }
  const rows = db.prepare(`
    SELECT id, topic_id, from_kind, from_id, to_members, parts, deleted_at
    FROM messages
    WHERE parts LIKE '%"type":"card"%'
  `).all();

  const updates = [];
  let totalCards = 0;
  let pendingCards = 0;
  let missingToRows = 0;
  let missingByRows = 0;
  let addedByTotal = 0;
  let addedToTotal = 0;

  for (const row of rows) {
    let parts;
    try { parts = JSON.parse(row.parts || '[]'); } catch { continue; }
    if (!Array.isArray(parts)) continue;
    const cardParts = parts.filter((p) => p?.type === 'card');
    if (!cardParts.length) continue;
    if (row.deleted_at == null) {
      totalCards += cardParts.length;
      for (const p of cardParts) {
        if (p.state === 'pending') pendingCards++;
      }
    }
    const res = backfillCardParts(parts, {
      from: { kind: row.from_kind, id: row.from_id },
      to: routingToOf(row.to_members),
      isPerson,
      isAgent,
      where: `db:${row.topic_id}/${row.id}`,
    });
    if (res.addedBy) missingByRows++;
    if (res.addedTo) missingToRows++;
    if (res.changed) {
      addedByTotal += res.addedBy;
      addedToTotal += res.addedTo;
      updates.push({ id: row.id, parts: JSON.stringify(res.parts) });
    }
  }

  return {
    updates,
    stats: { totalCards, pendingCards, missingToRows, missingByRows, addedByTotal, addedToTotal },
  };
}

function scanPlansCleanup(homeDir) {
  const topicsDir = join(homeDir, 'topics');
  const noticesFile = join(homeDir, 'plugins', 'notices', 'notices.json');
  const patrolFile = join(homeDir, 'plugins', 'plans', 'patrol.json');

  let noticesChange = null;
  if (existsSync(noticesFile)) {
    const raw = JSON.parse(readFileSync(noticesFile, 'utf8'));
    if (Array.isArray(raw)) {
      const kept = raw.filter((n) => n?.key !== 'plans.attention' && !n?.key?.startsWith('plans.item:'));
      if (kept.length !== raw.length) {
        noticesChange = {
          file: noticesFile,
          removed: raw.length - kept.length,
          nextContent: JSON.stringify(kept, null, 2) + '\n',
        };
      }
    }
  }

  const removePatrol = existsSync(patrolFile) ? patrolFile : null;

  const planBookChanges = [];
  let strippedReminderPlans = 0;
  if (existsSync(topicsDir)) {
    for (const entry of readdirSync(topicsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const file = join(topicsDir, entry.name, 'plans.json');
      if (!existsSync(file)) continue;
      const raw = JSON.parse(readFileSync(file, 'utf8'));
      const list = Array.isArray(raw) ? raw : (raw && typeof raw === 'object' && Array.isArray(raw.items) ? raw.items : null);
      if (!list) continue;
      let changed = false;
      const nextList = list.map((plan) => {
        if (!plan || typeof plan !== 'object') return plan;
        if (!('reminder' in plan) && !('reminderSeq' in plan)) return plan;
        const { reminder: _r, reminderSeq: _s, ...rest } = plan;
        changed = true;
        strippedReminderPlans++;
        return rest;
      });
      if (changed) {
        const nextDoc = Array.isArray(raw) ? nextList : { ...raw, items: nextList };
        planBookChanges.push({ topicId: entry.name, file, nextContent: JSON.stringify(nextDoc, null, 2) + '\n' });
      }
    }
  }

  return { noticesChange, removePatrol, planBookChanges, strippedReminderPlans };
}

export async function migrateCardsTriad({ homeDir, dryRun = false, now = Date.now() }) {
  const root = resolve(homeDir);
  check(existsSync(root), `目录不存在：${root}`);
  const members = loadMembers(root);
  const topicsDir = join(root, 'topics');
  const dbFile = join(root, 'hostlet.db');
  const hasDb = existsSync(dbFile);

  const beforeChannels = scanChannels(topicsDir, members);
  let beforeDb = {
    updates: [],
    stats: { totalCards: 0, pendingCards: 0, missingToRows: 0, missingByRows: 0, addedByTotal: 0, addedToTotal: 0 },
  };
  if (hasDb) {
    const db = new DatabaseSync(dbFile, { readOnly: true });
    try {
      beforeDb = scanDb(db, members);
    } finally {
      db.close();
    }
  }
  const cleanup = scanPlansCleanup(root);

  const hasChanges = beforeChannels.filePlans.length > 0
    || beforeDb.updates.length > 0
    || !!cleanup.noticesChange
    || !!cleanup.removePatrol
    || cleanup.planBookChanges.length > 0;

  const summary = {
    homeDir: root,
    dryRun,
    changed: hasChanges,
    backupDir: null,
    before: {
      channelTotalCards: beforeChannels.stats.totalCards,
      channelPendingCards: beforeChannels.stats.pendingCards,
      dbTotalCards: beforeDb.stats.totalCards,
      dbPendingCards: beforeDb.stats.pendingCards,
    },
    planned: {
      channelFilesToUpdate: beforeChannels.filePlans.length,
      channelLinesToUpdate: beforeChannels.stats.linesChanged,
      channelAddedBy: beforeChannels.stats.addedByTotal,
      channelAddedTo: beforeChannels.stats.addedToTotal,
      dbRowsToUpdate: beforeDb.updates.length,
      dbAddedBy: beforeDb.stats.addedByTotal,
      dbAddedTo: beforeDb.stats.addedToTotal,
      legacyNoticesToRemove: cleanup.noticesChange?.removed ?? 0,
      patrolFileToRemove: !!cleanup.removePatrol,
      planBooksToStripReminder: cleanup.planBookChanges.length,
      plansStrippedReminder: cleanup.strippedReminderPlans,
    },
    after: null,
  };

  if (dryRun || !hasChanges) {
    summary.after = { ...summary.before, verified: true };
    return summary;
  }

  // 1. Complete backup of every file to be mutated (and hostlet.db).
  const stamp = new Date(now).toISOString().replace(/[:.]/g, '-');
  const backupDir = join(root, 'backups', `cards-triad-${stamp}`);
  mkdirSync(backupDir, { recursive: true, mode: 0o700 });
  summary.backupDir = backupDir;

  for (const plan of beforeChannels.filePlans) {
    const dest = join(backupDir, 'topics', plan.topicId, 'channel.jsonl');
    mkdirSync(dirname(dest), { recursive: true });
    copyFileSync(plan.file, dest);
  }
  for (const book of cleanup.planBookChanges) {
    const dest = join(backupDir, 'topics', book.topicId, 'plans.json');
    mkdirSync(dirname(dest), { recursive: true });
    copyFileSync(book.file, dest);
  }
  if (cleanup.noticesChange) {
    const dest = join(backupDir, 'plugins', 'notices', 'notices.json');
    mkdirSync(dirname(dest), { recursive: true });
    copyFileSync(cleanup.noticesChange.file, dest);
  }
  if (cleanup.removePatrol) {
    const dest = join(backupDir, 'plugins', 'plans', 'patrol.json');
    mkdirSync(dirname(dest), { recursive: true });
    copyFileSync(cleanup.removePatrol, dest);
  }
  if (hasDb && beforeDb.updates.length > 0) {
    const src = new DatabaseSync(dbFile, { readOnly: true });
    try {
      await backup(src, join(backupDir, 'hostlet.db'));
    } finally {
      src.close();
    }
  }

  // 2. Apply mutations atomically to channel files, plans.json, notices.json, patrol.json, and hostlet.db.
  for (const plan of beforeChannels.filePlans) {
    writeAtomic(plan.file, plan.nextContent);
  }
  for (const book of cleanup.planBookChanges) {
    writeAtomic(book.file, book.nextContent);
  }
  if (cleanup.noticesChange) {
    writeAtomic(cleanup.noticesChange.file, cleanup.noticesChange.nextContent);
  }
  if (cleanup.removePatrol) {
    rmSync(cleanup.removePatrol, { force: true });
  }
  if (hasDb && beforeDb.updates.length > 0) {
    const db = new DatabaseSync(dbFile);
    try {
      registerMessageSearchText(db);
      db.exec('BEGIN IMMEDIATE');
      const stmt = db.prepare('UPDATE messages SET parts = ? WHERE id = ?');
      for (const { id, parts } of beforeDb.updates) {
        const res = stmt.run(parts, id);
        check(res.changes === 1, `hostlet.db 未更新到预期消息：${id}`);
      }
      db.exec('COMMIT');
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK');
      throw error;
    } finally {
      db.close();
    }
  }

  // 3. Re-read from disk & SQLite and strictly verify before/after counts & zero remaining gaps.
  const afterChannels = scanChannels(topicsDir, members);
  let afterDb = {
    updates: [],
    stats: { totalCards: 0, pendingCards: 0, missingToRows: 0, missingByRows: 0, addedByTotal: 0, addedToTotal: 0 },
  };
  if (hasDb) {
    const db = new DatabaseSync(dbFile, { readOnly: true });
    try {
      afterDb = scanDb(db, members);
    } finally {
      db.close();
    }
  }
  const afterCleanup = scanPlansCleanup(root);

  summary.after = {
    channelTotalCards: afterChannels.stats.totalCards,
    channelPendingCards: afterChannels.stats.pendingCards,
    dbTotalCards: afterDb.stats.totalCards,
    dbPendingCards: afterDb.stats.pendingCards,
    remainingMissingToChannel: afterChannels.stats.missingToLines,
    remainingMissingByChannel: afterChannels.stats.missingByLines,
    remainingMissingToDb: afterDb.stats.missingToRows,
    remainingMissingByDb: afterDb.stats.missingByRows,
    verified: false,
  };

  check(
    afterChannels.stats.totalCards === beforeChannels.stats.totalCards,
    `迁移前后频道卡片总数不一致：before=${beforeChannels.stats.totalCards}, after=${afterChannels.stats.totalCards}`,
  );
  check(
    afterChannels.stats.pendingCards === beforeChannels.stats.pendingCards,
    `迁移前后频道待答卡数不一致：before=${beforeChannels.stats.pendingCards}, after=${afterChannels.stats.pendingCards}`,
  );
  check(
    afterDb.stats.totalCards === beforeDb.stats.totalCards,
    `迁移前后数据库卡片总数不一致：before=${beforeDb.stats.totalCards}, after=${afterDb.stats.totalCards}`,
  );
  check(
    afterDb.stats.pendingCards === beforeDb.stats.pendingCards,
    `迁移前后数据库待答卡数不一致：before=${beforeDb.stats.pendingCards}, after=${afterDb.stats.pendingCards}`,
  );
  check(afterChannels.stats.missingToLines === 0 && afterChannels.stats.missingByLines === 0, '迁移后频道仍有缺字段的卡片行');
  check(afterDb.stats.missingToRows === 0 && afterDb.stats.missingByRows === 0, '迁移后数据库仍有缺字段的卡片行');
  check(!afterCleanup.noticesChange && !afterCleanup.removePatrol && afterCleanup.planBookChanges.length === 0, '迁移后仍有未清理的旧 plans 残留文件');

  summary.after.verified = true;
  return summary;
}

function parseArgs(argv) {
  let homeDir = join(homedir(), '.hostlet');
  let dryRun = false;
  let json = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--dry-run') dryRun = true;
    else if (arg === '--json') json = true;
    else if (arg === '--home' && argv[i + 1]) { homeDir = argv[++i]; }
    else if (!arg.startsWith('-')) { homeDir = arg; }
    else throw new Error(`未知参数：${arg}\n用法：node scripts/migrate-cards-triad.mjs [--home <dir>] [--dry-run] [--json]`);
  }
  return { homeDir, dryRun, json };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { homeDir, dryRun, json } = parseArgs(process.argv.slice(2));
  const result = await migrateCardsTriad({ homeDir, dryRun });
  if (json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(`[migrate-cards-triad] home=${result.homeDir} dryRun=${result.dryRun} changed=${result.changed}`);
    if (result.backupDir) console.log(`  backup: ${result.backupDir}`);
    console.log(`  before: channel total=${result.before.channelTotalCards} pending=${result.before.channelPendingCards} | db total=${result.before.dbTotalCards} pending=${result.before.dbPendingCards}`);
    console.log(`  planned: channelLines=${result.planned.channelLinesToUpdate} (+by=${result.planned.channelAddedBy}, +to=${result.planned.channelAddedTo}) | dbRows=${result.planned.dbRowsToUpdate} | notices=${result.planned.legacyNoticesToRemove} patrol=${result.planned.patrolFileToRemove} planBooks=${result.planned.planBooksToStripReminder}`);
    console.log(`  after:  channel total=${result.after.channelTotalCards} pending=${result.after.channelPendingCards} | db total=${result.after.dbTotalCards} pending=${result.after.dbPendingCards} | verified=${result.after.verified}`);
  }
}
