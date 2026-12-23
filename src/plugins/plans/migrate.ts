import { existsSync, copyFileSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { OWNER_ID } from 'hostlet/sdk';
import type { Ctx, Topic } from 'hostlet/sdk';
import type { Plan, Step } from './index.ts';
import { bookFile, type PlanLedger } from './ledger.ts';
import { parseIsoTime, topicArchived } from './progress.ts';

const LEGACY_NOTICE_KEY = 'plans.attention';
const LEGACY_NOTICE_PREFIX = 'plans.item:';

type LegacyPlan = Plan & {
  suspended?: boolean;
  resumeAt?: string;
  reminder?: string | null;
  reminderSeq?: number;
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
  legacyAttentionRemoved: boolean;
  legacyPatrolRemoved: boolean;
  backupDir?: string;
}

/**
 * Idempotent in-plugin startup cleanup for legacy plans book fields (`suspended`, `resumeAt`,
 * `reminder`, `reminderSeq`), legacy inbox notices (`plans.attention` / `plans.item:*`), and `patrol.json`.
 */
export function migratePlansV2OnStart(deps: {
  ctx: Ctx;
  ledger: PlanLedger;
  backupDir: string;
  patrolFile?: string;
  now?: number;
}): MigrationReport {
  const { ctx, ledger, backupDir, patrolFile } = deps;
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
    legacyAttentionRemoved: false,
    legacyPatrolRemoved: false,
  };

  for (const notice of notices.list()) {
    if (notice.key === LEGACY_NOTICE_KEY || notice.key?.startsWith(LEGACY_NOTICE_PREFIX)) {
      notices.removeKey(notice.key);
      report.legacyAttentionRemoved = true;
    }
  }
  if (patrolFile && existsSync(patrolFile)) {
    rmSync(patrolFile, { force: true });
    report.legacyPatrolRemoved = true;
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

  for (const topicId of ledger.bookIds()) {
    const home = topics.get(topicId);
    if (!home || home.deletedAt !== null) continue;
    const items = ledger.bookOf(home) as readonly LegacyPlan[];
    if (!items.length) continue;

    let bookDirty = false;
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
          || plan.waitSeq !== seq;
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
          report.waitingNormalized++;
          if (stripped404) report.waitingRestoredFrom404++;
          changed = true;
        }
      }

      // 4. Strip legacy reminder/reminderSeq fields replaced by approval.plan-action cards.
      if (plan.reminder !== undefined || plan.reminderSeq !== undefined) {
        delete plan.reminder;
        delete plan.reminderSeq;
        changed = true;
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

  return report;
}
