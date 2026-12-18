import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { OWNER_ID } from 'hostlet/sdk';
import type { Ctx, Topic } from 'hostlet/sdk';
import type { Plan, Step } from './index.ts';
import { bookFile, type PlanLedger } from './ledger.ts';
import type { PatrolStore } from './patrol.ts';
import { LEGACY_NOTICE_KEY, parseIsoTime, topicArchived } from './progress.ts';

type LegacyPlan = Plan & {
  suspended?: boolean;
  resumeAt?: string;
  waiting?: NonNullable<Plan['waiting']> & { after?: number; requestAfter?: number };
};

export interface MigrationReport {
  booksChanged: number;
  plansChanged: number;
  doingSuspendedScheduled: number;
  doingSuspendedIndefinite: number;
  laterSuspendedCleaned: number;
  assigneesBackfilled: number;
  waitingNormalized: number;
  waitingRestoredFrom404: number;
  patrolBaselinesSeeded: number;
  legacyAttentionRemoved: boolean;
  backupDir?: string;
}

/**
 * Idempotent in-plugin startup migration from plans v1 to v2 (plan_mxqci6z057675b1f).
 *
 * Runs synchronously right after PlanLedger hydrates and before watchPlanProgress/autoStart:
 * - Zero race window with live PlanLedger or in-memory notices service.
 * - Backs up every pre-migration plans.json before writing via ledger.writeBooks().
 * - Removes legacy aggregate `plans.attention` via the live notices service.
 * - Seeds patrol.json `baselineAt` for migrated active `doing` plans so reload never bursts nudges.
 * - Never auto-closes (`done` / `dropped`) any plan.
 */
export function migratePlansV2OnStart(deps: {
  ctx: Ctx;
  ledger: PlanLedger;
  patrol: PatrolStore;
  backupDir: string;
  now?: number;
}): MigrationReport {
  const { ctx, ledger, patrol, backupDir } = deps;
  const topics = ctx.get('topics');
  const members = ctx.get('members');
  const messages = ctx.get('messages');
  const notices = ctx.get('notices');
  const now = deps.now ?? Date.now();
  const report: MigrationReport = {
    booksChanged: 0,
    plansChanged: 0,
    doingSuspendedScheduled: 0,
    doingSuspendedIndefinite: 0,
    laterSuspendedCleaned: 0,
    assigneesBackfilled: 0,
    waitingNormalized: 0,
    waitingRestoredFrom404: 0,
    patrolBaselinesSeeded: 0,
    legacyAttentionRemoved: false,
  };

  if (notices.list().some((n) => n.key === LEGACY_NOTICE_KEY)) {
    notices.removeKey(LEGACY_NOTICE_KEY);
    report.legacyAttentionRemoved = true;
  }

  const isActiveTopic = (id?: string) => {
    if (!id) return false;
    const t = topics.get(id);
    return !!t && t.deletedAt === null && t.archivedAt === null;
  };
  const isAgent = (id?: string) => !!id && id !== OWNER_ID && members.get(id)?.kind === 'agent';
  const messageExists = (where?: string): boolean => {
    if (!where) return false;
    const [chat, msgId] = where.split('/');
    const topicId = chat?.startsWith('chat-') ? chat.slice(5) : undefined;
    if (!topicId || !msgId) return false;
    const stored = messages.stored(msgId, { includeDeleted: true });
    return !!stored && stored.topicId === topicId && stored.deletedAt === undefined;
  };

  const dirtyBooks: [Topic, Plan[]][] = [];
  const seedPatrol: { id: string; roundKey: string }[] = [];

  for (const topicId of ledger.bookIds()) {
    const home = topics.get(topicId);
    if (!home || home.deletedAt !== null) continue;
    const items = ledger.bookOf(home) as readonly LegacyPlan[];
    if (!items.length) continue;

    let bookDirty = false;
    const homeArchived = topicArchived(home);
    const nextItems: Plan[] = items.map((original) => {
      const plan: LegacyPlan = structuredClone(original);
      let changed = false;

      const trail: Step[] = Array.isArray(plan.trail) ? plan.trail : [];
      const startedStep = [...trail].reverse().find((s) => s?.what === 'started');
      const suspendedStep = [...trail].reverse().find((s) => s?.what === 'suspended');

      // 1. Backfill explicit `assignee` on `doing` plans.
      if (plan.state === 'doing' && !plan.assignee) {
        const inferred = startedStep?.assignee ?? (isAgent(startedStep?.by) ? startedStep?.by : undefined);
        if (inferred) {
          plan.assignee = inferred;
          report.assigneesBackfilled++;
          changed = true;
        }
      }

      // 2. Eliminate `suspended` & `resumeAt`.
      if (plan.suspended || plan.resumeAt !== undefined) {
        const wasSuspended = !!plan.suspended;
        const rawResumeAt = plan.resumeAt;
        const resumeMs = parseIsoTime(rawResumeAt);
        const holdWhy = suspendedStep?.why?.trim();

        if (plan.state === 'doing' && wasSuspended) {
          const oldAt = plan.at;
          const oldAssignee = plan.assignee ?? startedStep?.assignee;
          plan.state = 'later';
          delete plan.at;
          delete plan.waiting;
          delete plan.reminder;
          delete plan.reminderSeq;

          if (resumeMs !== undefined && rawResumeAt) {
            plan.when = rawResumeAt;
            if (!plan.dispatch && oldAt && isActiveTopic(oldAt)) {
              const dispatch: NonNullable<Plan['dispatch']> = {
                mode: 'existing',
                topic: oldAt,
                ...(isAgent(oldAssignee) ? { member: oldAssignee } : {}),
              };
              plan.dispatch = dispatch;
            }
            trail.push({
              at: now, what: 'reopened', by: 'plans',
              why: holdWhy ? `迁移定时暂挂为定时规划：${holdWhy}` : '迁移定时暂挂为定时规划',
            });
            report.doingSuspendedScheduled++;
          } else {
            delete plan.dispatch;
            const existingWhen = parseIsoTime(plan.when);
            if (existingWhen !== undefined && existingWhen <= now) delete plan.when;
            trail.push({
              at: now, what: 'reopened', by: 'plans',
              why: holdWhy ? `迁移无期限暂挂退回规划：${holdWhy}` : '迁移无期限暂挂退回规划',
            });
            report.doingSuspendedIndefinite++;
          }
          plan.trail = trail;
          changed = true;
        } else if (plan.state === 'later') {
          if (resumeMs !== undefined && rawResumeAt && !plan.when) {
            plan.when = rawResumeAt;
          } else if (!resumeMs && plan.dispatch) {
            delete plan.dispatch;
          }
          report.laterSuspendedCleaned++;
          changed = true;
        } else {
          changed = true;
        }
        delete plan.suspended;
        delete plan.resumeAt;
      }

      // 3. Normalize active member `waiting` objects (seq, remove legacy after/requestAfter, strip 404 where).
      if (plan.state === 'doing' && plan.waiting && typeof plan.waiting.on === 'string') {
        const w = plan.waiting;
        const waitOn = w.on;
        const waitStep = [...trail].reverse().find((s) => s?.what === 'waiting' && s.at === w.since && s.waitingOn === waitOn);
        const seq = typeof w.seq === 'number' && w.seq >= 1 ? w.seq : (plan.waitSeq ?? 1);
        const candidateWhere = w.where ?? (w.seq === undefined ? waitStep?.where : undefined);
        let validWhere: string | undefined;
        let stripped404 = false;
        if (candidateWhere) {
          if (messageExists(candidateWhere)) validWhere = candidateWhere;
          else stripped404 = true;
        }
        const hadLegacy = w.seq !== seq
          || w.after !== undefined
          || w.requestAfter !== undefined
          || w.where !== validWhere
          || plan.waitSeq !== seq
          || (plan.reminder !== undefined && plan.reminderSeq !== seq);
        if (hadLegacy) {
          plan.waitSeq = seq;
          plan.waiting = {
            on: waitOn,
            ...(w.accept === true ? { accept: true as const } : {}),
            why: w.why,
            since: w.since,
            seq,
            ...(w.until !== undefined ? { until: w.until } : {}),
            ...(validWhere ? { where: validWhere } : {}),
          };
          if (plan.reminder !== undefined) plan.reminderSeq = seq;
          report.waitingNormalized++;
          if (stripped404) report.waitingRestoredFrom404++;
          changed = true;
        }
      }

      // 4. Seed patrol baseline for migrated active `doing` plans so hot-reload starts cleanly at Tier 1.
      const workArchived = plan.at ? topicArchived(topics.get(plan.at)) : false;
      if (changed && plan.state === 'doing' && !homeArchived && !workArchived && !patrol.get(plan.id)) {
        const roundKey = plan.waiting
          ? `wait:${plan.waiting.seq ?? 1}`
          : `work:${startedStep?.at ?? trail[0]?.at ?? now}:0`;
        seedPatrol.push({ id: plan.id, roundKey });
      }

      if (changed) {
        report.plansChanged++;
        bookDirty = true;
      }
      return plan;
    });

    if (bookDirty) {
      dirtyBooks.push([home, nextItems]);
      report.booksChanged++;
    }
  }

  if (dirtyBooks.length) {
    const stamp = new Date(now).toISOString().replace(/[:.]/g, '-');
    const dir = join(backupDir, `v2-${stamp}`);
    mkdirSync(dir, { recursive: true });
    for (const [home] of dirtyBooks) {
      const src = bookFile(home);
      if (existsSync(src)) copyFileSync(src, join(dir, `${home.id}.plans.json`));
    }
    report.backupDir = dir;
    ledger.writeBooks(dirtyBooks);
  }

  for (const { id, roundKey } of seedPatrol) {
    patrol.set(id, { roundKey, level: 0, lastAt: now, baselineAt: now });
    report.patrolBaselinesSeeded++;
  }

  return report;
}
