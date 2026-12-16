#!/usr/bin/env node
/**
 * One-shot idempotent migration for the plans plugin v2 refactor (plan_mxqci6z057675b1f):
 *   1. Backfills explicit top-level `assignee` on `doing` plans (no more runtime fallback guessing).
 *   2. Removes `suspended` & `resumeAt`:
 *      - `doing + suspended` with valid `resumeAt` -> `later` with `when = resumeAt` and
 *        `dispatch = { mode: 'existing', topic: oldAt, member: assignee }` (when work topic is active).
 *      - `doing + suspended` without `resumeAt` -> `later` parked (clears `dispatch` and expired `when`).
 *      - `later + suspended` -> removes hold flags; moves `resumeAt -> when` if set, or clears `dispatch`
 *        when indefinite so removing `suspended` never triggers unexpected auto-start.
 *   3. Normalizes active `waiting` objects (`waitSeq` / `waiting.seq`, removes `after`/`requestAfter`,
 *      attaches `waiting.where` only when the referenced message actually exists and is not deleted).
 *   4. Seeds `plugins/plans/patrol.json` with a `baselineAt` for migrated active `doing` plans so
 *      member escalations start cleanly at Tier 1 on reload while preserving original `waiting.since`.
 *   5. Removes legacy aggregate notice `plans.attention` from `plugins/notices/notices.json`.
 *   6. Never auto-closes (`done` / `dropped`) any plan.
 *
 * Usage:
 *   node scripts/migrate-plans-v2.mjs [--home ~/.hostlet] [--dry-run] [--json]
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const ISO_DT = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}|$)/;
const parseIso = (v) => {
  if (typeof v !== 'string' || !ISO_DT.test(v)) return undefined;
  const ms = Date.parse(v);
  return Number.isFinite(ms) ? ms : undefined;
};

export function migratePlansV2({ homeDir, dryRun = false, now = Date.now() }) {
  const topicsDir = join(homeDir, 'topics');
  const membersFile = join(homeDir, 'members.json');
  const dbFile = join(homeDir, 'hostlet.db');
  const patrolFile = join(homeDir, 'plugins', 'plans', 'patrol.json');
  const noticesFile = join(homeDir, 'plugins', 'notices', 'notices.json');

  const membersById = new Map();
  if (existsSync(membersFile)) {
    for (const m of JSON.parse(readFileSync(membersFile, 'utf8'))) {
      if (m && typeof m.id === 'string') membersById.set(m.id, m);
    }
  }
  const isAgent = (id) => typeof id === 'string' && id !== 'owner' && membersById.get(id)?.kind === 'agent';

  const topicsById = new Map();
  if (existsSync(topicsDir)) {
    for (const entry of readdirSync(topicsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const metaPath = join(topicsDir, entry.name, 'topic.json');
      if (!existsSync(metaPath)) continue;
      try {
        const meta = JSON.parse(readFileSync(metaPath, 'utf8'));
        topicsById.set(meta.id ?? entry.name, { ...meta, dir: join(topicsDir, entry.name) });
      } catch {
        // Ignore malformed topic dirs
      }
    }
  }
  const isActiveTopic = (id) => {
    const t = topicsById.get(id);
    return !!t && t.deletedAt == null && t.archivedAt == null;
  };

  let db = null;
  if (existsSync(dbFile)) {
    db = new DatabaseSync(dbFile, { readOnly: true });
  }
  const msgStmt = db ? db.prepare('SELECT id, topic_id, to_members, deleted_at, parts FROM messages WHERE id = ?') : null;
  const readMessage = (where) => {
    if (!msgStmt || typeof where !== 'string') return null;
    const parts = where.split('/');
    if (parts.length !== 2) return null;
    const topicId = parts[0].startsWith('chat-') ? parts[0].slice(5) : null;
    const msgId = parts[1];
    if (!topicId || !msgId) return null;
    const row = msgStmt.get(msgId);
    if (!row || row.topic_id !== topicId) return null;
    let to = [];
    let msgParts = [];
    try { to = JSON.parse(row.to_members || '[]'); } catch {}
    try { msgParts = JSON.parse(row.parts || '[]'); } catch {}
    return { id: row.id, topicId: row.topic_id, to, deleted: row.deleted_at != null, parts: msgParts };
  };

  const hasPendingAcceptanceCard = (plan) => {
    const asked = [...(plan.trail ?? [])].reverse().find((s) => s.what === 'acceptanceAsked');
    if (!asked?.where) return false;
    const msg = readMessage(asked.where);
    if (!msg || msg.deleted) return false;
    return msg.parts.some((p) => p?.type === 'card' && p.kind === 'approval.plan-acceptance' && p.state === 'pending');
  };

  const inferAssignee = (plan) => {
    if (typeof plan.assignee === 'string' && plan.assignee) return plan.assignee;
    const started = [...(plan.trail ?? [])].reverse().find((s) => s.what === 'started');
    if (!started) return undefined;
    if (typeof started.assignee === 'string' && started.assignee) return started.assignee;
    if (started.where) {
      const msg = readMessage(started.where);
      const target = msg?.to.find((id) => isAgent(id));
      if (target) return target;
    }
    if (isAgent(started.by)) return started.by;
    return undefined;
  };

  const patrol = existsSync(patrolFile)
    ? JSON.parse(readFileSync(patrolFile, 'utf8'))
    : { version: 1, entries: {} };
  if (!patrol.entries || typeof patrol.entries !== 'object') patrol.entries = {};
  let patrolChanged = false;

  const summary = {
    homeDir,
    dryRun,
    booksScanned: 0,
    booksChanged: 0,
    plansScanned: 0,
    plansChanged: 0,
    doingSuspendedScheduled: 0,
    doingSuspendedIndefinite: 0,
    laterSuspendedCleaned: 0,
    assigneesBackfilled: 0,
    waitingNormalized: 0,
    waitingRestoredFrom404: 0,
    missingStartMessage: 0,
    patrolBaselinesSeeded: 0,
    legacyAttentionRemoved: false,
  };
  const actions = [];

  try {
    for (const [topicId, topic] of [...topicsById.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
      const bookPath = join(topic.dir, 'plans.json');
      if (!existsSync(bookPath)) continue;
      summary.booksScanned++;
      const raw = readFileSync(bookPath, 'utf8');
      const parsed = JSON.parse(raw);
      const items = Array.isArray(parsed?.items) ? parsed.items : [];
      let bookDirty = false;
      const homeArchived = topic.archivedAt != null || topic.deletedAt != null;

      const nextItems = items.map((original) => {
        summary.plansScanned++;
        const plan = structuredClone(original);
        const changes = [];
        const beforeState = plan.state;
        const beforeSuspended = !!plan.suspended;
        const beforeResumeAt = plan.resumeAt;

        // 1. Backfill assignee for doing plans (and before converting doing+suspended)
        const inferred = plan.state === 'doing' ? inferAssignee(plan) : undefined;
        if (plan.state === 'doing' && !plan.assignee && inferred) {
          plan.assignee = inferred;
          summary.assigneesBackfilled++;
          changes.push(`backfill assignee=${inferred}`);
        }

        // 2. Eliminate suspended / resumeAt
        if (plan.state === 'doing' && plan.suspended) {
          const oldAt = plan.at;
          const resumeMs = parseIso(plan.resumeAt);
          const lastSusp = [...(plan.trail ?? [])].reverse().find((s) => s.what === 'suspended');
          const holdWhy = lastSusp?.why?.trim();
          plan.state = 'later';
          delete plan.suspended;
          delete plan.resumeAt;
          delete plan.at;
          delete plan.waiting;
          delete plan.reminder;
          if (resumeMs !== undefined) {
            summary.doingSuspendedScheduled++;
            plan.when = beforeResumeAt;
            if (oldAt && isActiveTopic(oldAt)) {
              plan.dispatch = {
                mode: 'existing',
                topic: oldAt,
                ...(plan.assignee ? { member: plan.assignee } : {}),
              };
            }
            const why = [holdWhy, `定时恢复迁移为「规划」定时开工（${beforeResumeAt}）`].filter(Boolean).join('；');
            plan.trail.push({ at: now, by: 'plans', what: 'reopened', why });
            changes.push(`doing+suspended(scheduled) -> later when=${beforeResumeAt} dispatch=${plan.dispatch ? `existing:${oldAt}` : 'none'}`);
          } else {
            summary.doingSuspendedIndefinite++;
            delete plan.dispatch;
            const existingWhen = parseIso(plan.when);
            if (existingWhen !== undefined && existingWhen <= now) delete plan.when;
            const why = [holdWhy, '取消无期限暂挂，归回「规划」'].filter(Boolean).join('；');
            plan.trail.push({ at: now, by: 'plans', what: 'reopened', why });
            changes.push('doing+suspended(indefinite) -> later (parked, dispatch cleared)');
          }
        } else if (plan.state === 'later' && plan.suspended) {
          summary.laterSuspendedCleaned++;
          const resumeMs = parseIso(plan.resumeAt);
          delete plan.suspended;
          delete plan.resumeAt;
          if (resumeMs !== undefined) {
            if (parseIso(plan.when) === undefined) {
              plan.when = beforeResumeAt;
              changes.push(`later+suspended -> when=${beforeResumeAt}`);
            } else {
              changes.push('later+suspended -> cleared hold (kept existing when)');
            }
          } else {
            if (plan.dispatch) {
              delete plan.dispatch;
              changes.push('later+suspended(indefinite) -> cleared hold & dispatch to prevent auto-start');
            } else {
              changes.push('later+suspended(indefinite) -> cleared hold');
            }
          }
        } else if ('suspended' in plan || 'resumeAt' in plan) {
          delete plan.suspended;
          delete plan.resumeAt;
          changes.push('removed obsolete suspended/resumeAt');
        }

        // 3. Normalize active waiting on doing plans
        if (plan.state === 'doing' && plan.waiting) {
          const w = plan.waiting;
          const nextSeq = typeof w.seq === 'number' && w.seq >= 1 ? w.seq : (typeof plan.waitSeq === 'number' && plan.waitSeq >= 1 ? plan.waitSeq : 1);
          const lastWaitStep = [...(plan.trail ?? [])].reverse().find((s) => s.what === 'waiting');
          const rawWhere = w.where ?? lastWaitStep?.where;
          let validWhere;
          let was404 = false;
          if (rawWhere) {
            const msg = readMessage(rawWhere);
            if (msg && !msg.deleted) validWhere = rawWhere;
            else was404 = true;
          }
          const normalized = {
            on: w.on,
            why: w.why,
            since: w.since,
            seq: nextSeq,
            ...(w.until !== undefined ? { until: w.until } : {}),
            ...(validWhere ? { where: validWhere } : {}),
          };
          const changedWaiting = JSON.stringify(w) !== JSON.stringify(normalized) || plan.waitSeq !== nextSeq;
          if (changedWaiting) {
            plan.waitSeq = nextSeq;
            plan.waiting = normalized;
            summary.waitingNormalized++;
            if (was404) {
              summary.waitingRestoredFrom404++;
              changes.push(`waiting normalized (seq=${nextSeq}, stripped 404 placeholder where=${rawWhere})`);
            } else {
              changes.push(`waiting normalized (seq=${nextSeq})`);
            }
          }
        }

        // 4. Diagnostic check: started message 404 on active doing plan
        const workArchived = homeArchived || (plan.at ? !isActiveTopic(plan.at) : false);
        let missingStart = false;
        if (plan.state === 'doing' && !workArchived) {
          const lastStart = [...(plan.trail ?? [])].reverse().find((s) => s.what === 'started');
          if (lastStart?.where) {
            const msg = readMessage(lastStart.where);
            if (!msg || msg.deleted) {
              missingStart = true;
              summary.missingStartMessage++;
            }
          }
        }

        // 5. Seed patrol baseline for active doing plans so reload doesn't blast historical items to owner inbox
        if (plan.state === 'doing' && !workArchived) {
          const roundKey = plan.waiting ? `wait:${plan.waiting.seq ?? 1}` : `work:${([...(plan.trail ?? [])].reverse().find((s) => s.what === 'started')?.at ?? plan.trail?.[0]?.at ?? 0)}:0`;
          if (!patrol.entries[plan.id]) {
            patrol.entries[plan.id] = {
              roundKey,
              level: 0,
              lastAt: now,
              baselineAt: now,
            };
            patrolChanged = true;
            summary.patrolBaselinesSeeded++;
          }
        }

        if (changes.length) {
          bookDirty = true;
          summary.plansChanged++;
        }
        if (changes.length || missingStart || (plan.state === 'doing' && !workArchived)) {
          actions.push({
            id: plan.id,
            title: plan.title,
            homeTopic: topic.title ?? topicId,
            archived: workArchived,
            before: { state: beforeState, suspended: beforeSuspended, resumeAt: beforeResumeAt ?? null },
            after: {
              state: plan.state,
              assignee: plan.assignee ?? null,
              handler: plan.state === 'doing' ? (plan.waiting?.on ?? plan.assignee ?? null) : null,
              waitingOn: plan.waiting?.on ?? null,
              when: plan.when ?? null,
              dispatch: plan.dispatch ?? null,
              hasPendingAcceptanceCard: hasPendingAcceptanceCard(plan),
              missingStartMessage: missingStart,
            },
            changes,
          });
        }
        return plan;
      });

      if (bookDirty) {
        summary.booksChanged++;
        if (!dryRun) {
          writeFileSync(bookPath, `${JSON.stringify({ items: nextItems }, null, 2)}\n`);
        }
      }
    }

    if (patrolChanged && !dryRun) {
      mkdirSync(dirname(patrolFile), { recursive: true });
      writeFileSync(patrolFile, `${JSON.stringify(patrol, null, 2)}\n`);
    }

    if (existsSync(noticesFile)) {
      const notices = JSON.parse(readFileSync(noticesFile, 'utf8'));
      if (Array.isArray(notices) && notices.some((n) => n?.key === 'plans.attention')) {
        summary.legacyAttentionRemoved = true;
        if (!dryRun) {
          const kept = notices.filter((n) => n?.key !== 'plans.attention');
          writeFileSync(noticesFile, `${JSON.stringify(kept, null, 2)}\n`);
        }
      }
    }
  } finally {
    db?.close();
  }

  return { summary, actions };
}

// CLI entry
if (import.meta.url === `file://${process.argv[1]}`) {
  const argv = process.argv.slice(2);
  let homeDir = join(homedir(), '.hostlet');
  let dryRun = false;
  let asJson = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--dry-run') dryRun = true;
    else if (arg === '--json') asJson = true;
    else if (arg === '--home' && argv[i + 1]) homeDir = resolve(argv[++i]);
    else if (arg === '--help' || arg === '-h') {
      console.log('Usage: node scripts/migrate-plans-v2.mjs [--home ~/.hostlet] [--dry-run] [--json]');
      process.exit(0);
    }
  }
  const result = migratePlansV2({ homeDir, dryRun });
  if (asJson) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    const s = result.summary;
    console.log(`plans-v2 migration (${s.dryRun ? 'DRY RUN' : 'APPLIED'}) @ ${s.homeDir}`);
    console.log(`  books: ${s.booksChanged}/${s.booksScanned} changed | plans: ${s.plansChanged}/${s.plansScanned} changed`);
    console.log(`  doing+suspended -> later: ${s.doingSuspendedScheduled} scheduled, ${s.doingSuspendedIndefinite} indefinite`);
    console.log(`  later+suspended cleaned: ${s.laterSuspendedCleaned} | assignees backfilled: ${s.assigneesBackfilled}`);
    console.log(`  waiting normalized: ${s.waitingNormalized} (404 placeholders stripped: ${s.waitingRestoredFrom404}) | missing start msg: ${s.missingStartMessage}`);
    console.log(`  patrol baselines seeded: ${s.patrolBaselinesSeeded} | legacy plans.attention removed: ${s.legacyAttentionRemoved}`);
    const changed = result.actions.filter((a) => a.changes.length || a.after.missingStartMessage);
    if (changed.length) {
      console.log('\nAffected plans:');
      for (const a of changed) {
        console.log(`  - ${a.id} [${a.before.state}${a.before.suspended ? '+susp' : ''} -> ${a.after.state}] handler=${a.after.handler ?? '-'} assignee=${a.after.assignee ?? '-'} | ${a.title}`);
        for (const c of a.changes) console.log(`      * ${c}`);
        if (a.after.missingStartMessage) console.log('      * note: started message 404 (now still visible & actionable under v2)');
      }
    }
  }
}
