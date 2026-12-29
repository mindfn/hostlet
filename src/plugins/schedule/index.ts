import { createHash } from 'node:crypto';
import { addAbortListener } from 'node:events';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import {
  elsewhere, address, addressLink, ArgsError, array, check, describeCondition, errorText, evaluateCondition,
  HttpError, ltext, memberArgs, newId, object, OWNER_ID,
} from 'hostlet/sdk';
import { queryScope } from 'hostlet/sdk';
import type { Caller, Condition, ExternalPluginContext, Home, Plugin, Schema, Services, When } from 'hostlet/sdk';
import {
  combineDaySpan, describeEventSpan, eventCoversDay, eventOverlapsRange, eventSortKey, eventSpanPosition,
  formatYmd, parseYmd, readEventReminder, readEventSpan,
  type CalendarEvent, type EventReminder, type EventReminderInput, type EventSpan,
} from './events.ts';
import {
  formatOpArgsSummary, formatResultExcerpt, formatStepsSummary, readTaskNotify, readTaskSteps,
  STEPS_TIMEOUT_MS, taskNotifySchema, taskStepsSchema,
  type StepOutcome, type TaskNotify, type TaskNotifyInput, type TaskStep, type TaskStepInput,
} from './notify.ts';
import { between, describe, lastDue, nextAfter, readWhen } from './when.ts';

export type { CalendarEvent, Condition, EventReminder, StepOutcome, TaskNotify, TaskStep };

interface Operation {
  op?: string;
  args?: Record<string, unknown>;
  steps?: TaskStep[];
  about?: string;
  ref?: string;
  topicId?: string;
  by: string;
  notify?: TaskNotify;
}

export interface Task extends Operation {
  id: string;
  when: When;
  key?: string;
  enabled: boolean;
  next: number;
  createdAt: number;
  /** Timestamp of the last explicit `schedule.update`; resets the consecutive auto-failure streak across restarts. */
  updatedAt?: number;
  /** Set only when a member explicitly passes `replyTo` to `schedule.wake_later`. */
  replyTo?: string;
  replyThread?: string;
}

export interface Run extends Operation {
  id: string;
  taskId: string;
  due: number;
  at: number;
  missed?: number;
  manual?: true;
  ok?: true;
  notified?: boolean;
  stepsResult?: StepOutcome[];
  open?: string;
  error?: string;
}

const text = { type: 'string' } as const, number = { type: 'number' } as const, yes = { type: 'boolean' } as const;
const by = { type: 'string', member: true } as const, called = { type: 'object' } as const;
const operationOutput = {
  op: text, args: called, about: text, title: text, ref: text, topicId: text, by,
  steps: array(object({ as: text, op: text, args: called }, ['as', 'op', 'args'])),
  notify: object({ when: called, content: text, targets: array(by), fromThread: text, includeResult: yes }),
} satisfies Record<string, Schema>;
const runOutput = object({
  ...operationOutput, id: text, taskId: text, due: number, at: number, missed: number, manual: yes, ok: yes, notified: yes, open: text, error: text, late: yes,
  outcome: { type: 'string', enum: ['running', 'completed', 'failed'] },
  stepsResult: array(object({ as: text, op: text, ok: yes, error: text, open: text }, ['as', 'op', 'ok'])),
}, ['id', 'taskId', 'due', 'at', 'by', 'late', 'outcome']);
const taskOutput = object({
  ...operationOutput, id: text, when: called, key: text, enabled: yes, next: number, createdAt: number, updatedAt: number, replyTo: text, replyThread: text,
  running: yes, rule: text, notifySummary: text, last: runOutput,
}, ['id', 'when', 'enabled', 'next', 'createdAt', 'by', 'running', 'rule']);
const eventOutput = object({
  id: text, title: text, note: text, allDay: yes, startDate: text, endDate: text, start: number, end: number, topicId: text, ref: text, key: text, source: text, by,
  remind: object({ at: number, beforeMinutes: number, targets: array(by), content: text, sentAt: number, open: text, error: text }, ['at']),
  createdAt: number, updatedAt: number, spanText: text, remindState: { type: 'string', enum: ['none', 'pending', 'sent', 'failed'] },
}, ['id', 'title', 'allDay', 'by', 'createdAt', 'updatedAt', 'spanText', 'remindState']);

const LATE = 60_000;
/** A machine that slept does not count the time it slept. */
const LOOK = 30_000;
/** Give the plugins and clients time to come up before making up overdue runs. */
const SETTLE = 2000;
const MOST_DUE = 200;
const DAY_MS = 24 * 60 * 60_000;
const DAY = /^(\d{4})-(\d\d)-(\d\d)$/;
const RESTARTED = '宿主重启，操作中断';
const MAX_CONSECUTIVE_FAILURES = 5;

class PermanentTaskError extends HttpError {
  constructor(message: string, status = 400) {
    super(status, message);
  }
}

function isPermanentFailure(error: unknown): boolean {
  if (error instanceof PermanentTaskError || error instanceof ArgsError) return true;
  return error instanceof HttpError && error.status === 403;
}

function readRuns(file: string): Map<string, Run> {
  const latest = new Map<string, Run>();
  if (existsSync(file)) for (const line of readFileSync(file, 'utf8').split('\n').filter(Boolean)) {
    const run = JSON.parse(line) as Run;
    latest.set(run.id, run);
  }
  return latest;
}

function operation({ op, args, steps, about, ref, topicId, by, notify }: Operation): Operation {
  return {
    ...(op !== undefined ? { op, args: args ?? {} } : {}),
    ...(steps?.length ? { steps } : {}),
    about, ref, topicId, by,
    ...(notify ? { notify } : {}),
  };
}

function hasOperationBinding(row: Operation): boolean {
  return (typeof row.op === 'string' && row.op.length > 0 && row.args !== undefined)
    || (Array.isArray(row.steps) && row.steps.length > 0);
}

const TITLE_MAX = 60;
/** What a task is called: the name it was given, else the first line of what it sends. */
function ownTitle({ about, op, args, notify }: Pick<Operation, 'about' | 'op' | 'args' | 'notify'>): string | undefined {
  const name = about?.replace(/\s+/g, ' ').trim();
  if (name) return name;
  const content = op === 'schedule.remind' ? args?.content : notify?.content;
  const line = typeof content === 'string' ? [...content.trim().split('\n')[0]!.replace(/\s+/g, ' ').trim()] : [];
  return line.length > TITLE_MAX ? `${line.slice(0, TITLE_MAX).join('')}…` : line.join('') || undefined;
}

function callLabel({ op, steps }: Pick<Operation, 'op' | 'steps'>): string {
  return op || (steps ?? []).map((step) => step.op).join(' → ');
}

function taskTitle(row: Pick<Operation, 'about' | 'op' | 'args' | 'steps' | 'notify'>): string {
  return ownTitle(row) ?? callLabel(row);
}

async function withStepTimeout<T>(promise: Promise<T>, remainingMs: number, stepLabel: string, signal: AbortSignal): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const cancel = clearTimeout;
  let listener: ReturnType<typeof addAbortListener> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`多步任务执行超时（超过 ${Math.round(STEPS_TIMEOUT_MS / 1000)} 秒），中止于${stepLabel}`)), remainingMs);
    timer.unref();
    listener = addAbortListener(signal, () => reject(signal.reason));
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    cancel(timer);
    listener?.[Symbol.dispose]();
  }
}

export function schedulePlugin(home: Home, ext: ExternalPluginContext): Plugin {
  return {
    name: 'schedule',
    title: '日程',
    about: '到点调用宿主操作。人在「日程」页定任务，成员也能给自己约叫醒。',
    group: '给成员的工具',
    icon: 'clock',
    start(ctx) {
      const members = ctx.get('members');
      const { sender } = members.register(ctx, { name: '日程', handle: 'schedule', icon: 'clock', color: { primary: '#b58242' } });
      const reminder = members.register(ctx, {
        namespace: 'reminder', name: '定时提醒', handle: 'reminder', icon: 'bell', color: { primary: '#b06e54' }, needsHandling: true,
      });
      const topics = ctx.get('topics');
      const a2a = ctx.get('a2a');
      const entry = ctx.get('entry');
      const messages = ctx.get('messages');
      const notices = ctx.get('notices');
      const push = ctx.get('push');

      mkdirSync(home.path('data', 'schedule'), { recursive: true });
      const tasksFile = home.path('data', 'schedule', 'tasks.json');
      const runsFile = home.path('data', 'schedule', 'runs.jsonl');
      const eventsFile = home.path('data', 'schedule', 'events.json');
      let tasks: Task[] = existsSync(tasksFile) ? JSON.parse(readFileSync(tasksFile, 'utf8')) : [];
      let events: CalendarEvent[] = existsSync(eventsFile) ? JSON.parse(readFileSync(eventsFile, 'utf8')) : [];
      const runs = readRuns(runsFile);
      if ([...tasks, ...runs.values()].some((row) => !hasOperationBinding(row))) {
        throw new Error('日程任务和运行记录须包含 op 和 args，或 steps');
      }
      const running = new Map<string, string>(); // run id -> task id
      const reminding = new Set<string>(); // event ids currently sending a reminder
      const activeKeys = new Set<string>();
      const visible = (task: Task) => task.key === undefined || activeKeys.has(task.key);
      const busy = (id: string) => [...running.values()].includes(id);
      /* The console's views of the schedule (the task list, the days in view, one day) are pushed per query as scoped
         collections; anything that changes tasks, runs or events syncs every query a console holds. */
      const views: { sync(): void }[] = [];
      const publish = () => {
        for (const view of views) view.sync();
        ctx.runtime.emit('schedule.changed', {});   /* for plugins that show something of a task (signals' refresh task) */
      };
      const record = (run: Run) => {
        appendFileSync(runsFile, JSON.stringify(run) + '\n');
        runs.set(run.id, run);
      };
      const rewriteRuns = () => {
        const lines = [...runs.values()].map((run) => JSON.stringify(run));
        writeFileSync(runsFile, lines.length ? lines.join('\n') + '\n' : '');
      };
      const purgeExpiredRuns = (now = Date.now()) => {
        const days = Number(ext.config.get('runKeepDays') ?? 30);
        if (!(days > 0)) return 0;
        const cutoff = now - days * DAY_MS;
        let removed = 0;
        for (const [id, run] of runs) {
          if (running.has(id) || run.at > cutoff) continue;
          runs.delete(id);
          removed++;
        }
        if (removed) {
          rewriteRuns();
          publish();
        }
        return removed;
      };
      const liveRef = (run: Run, taskRefs?: ReadonlyMap<string, string>) => {
        if (run.open) return run.ref;
        if (taskRefs) return taskRefs.get(run.taskId) ?? run.ref;
        const task = tasks.find((one) => one.id === run.taskId && visible(one));
        return task?.key !== undefined && task.ref !== undefined ? task.ref : run.ref;
      };
      const visibleTaskRefs = () => {
        const refs = new Map<string, string>();
        for (const task of tasks) if (visible(task) && task.key !== undefined && task.ref !== undefined) refs.set(task.id, task.ref);
        return refs;
      };
      const interrupted = (run: Run) => !run.ok && run.error === undefined && !running.has(run.id);
      const runView = (run: Run, taskRefs?: ReadonlyMap<string, string>) => {
        const error = interrupted(run) ? RESTARTED : run.error;
        return { ...run, title: ownTitle(run), ref: liveRef(run, taskRefs), error, late: run.at - run.due > LATE, outcome: error !== undefined ? 'failed' : run.ok ? 'completed' : 'running' };
      };
      const lastFinishedRun = (taskId: string) => {
        let last: Run | undefined;
        for (const run of runs.values()) if (run.taskId === taskId && !running.has(run.id)) last = run;
        return last;
      };
      const taskView = (task: Task, lastByTask?: ReadonlyMap<string, Run>, taskRefs?: ReadonlyMap<string, string>) => {
        const last = lastByTask ? lastByTask.get(task.id) : lastFinishedRun(task.id);
        return {
          ...task,
          title: ownTitle(task),
          running: busy(task.id),
          rule: describe(task.when),
          ...(task.notify?.when ? { notifySummary: describeCondition(task.notify.when) } : {}),
          ...(last ? { last: runView(last, taskRefs) } : {}),
        };
      };
      const eventView = (event: CalendarEvent) => ({
        ...event,
        spanText: describeEventSpan(event),
        remindState: !event.remind ? 'none'
          : event.remind.error !== undefined ? 'failed'
          : event.remind.sentAt !== undefined ? 'sent'
          : 'pending',
      });

      const topicFor = (id: string) => {
        const topic = topics.get(id);
        if (!topic || topic.deletedAt !== null) throw new PermanentTaskError('主题已经删掉了');
        if (topic.archivedAt !== null) throw new PermanentTaskError('主题已归档');
        // What is about a topic of another host is kept there, and was passed on before it got here.
        if (elsewhere(id)) throw new PermanentTaskError('这个主题在另一台宿主上，不能把本机的日程放过去。请在那个主题里新建');
        return topic;
      };
      const checkTargetsPermanent = (topicId: string, targets: string[]) => {
        try {
          a2a.checkTargets(topicId, targets);
        } catch (error) {
          throw new PermanentTaskError(errorText(error));
        }
      };
      const declared = (name: string) => entry.ops().ops.find((op) => op.name === name);
      /**
       * A member of this host has what it made itself to itself, and may always be reminded in its own topic. For one that
       * a plugin answers for, the plugin says what it may see, change and send.
       */
      const ordinary = (member: Caller['member']) => !!member && !members.channelFor(member.id);
      /**
       * By whose leave something is done, once somebody has said anew what is to be done. Those from outside have only
       * their own to give, so neither do they change what is done by another's, nor does what others say wait for theirs.
       */
      const changedBy = (member: Caller['member'], { by }: { by: string }) => {
        const now = member?.id ?? OWNER_ID;
        return [now, by].some((id) => members.channelFor(id) || members.get(id)?.kind === 'plugin') ? now : by;
      };
      /** Whom a reminder is for, once it is known that the member may send it. The schedule sends it in its own name, whoever asked. */
      const addressees = (by: string, topicId: string, said: { content: string; targets?: string[] }) => {
        const author = members.actor(by, topicId);
        if (!author && by !== OWNER_ID && !by.startsWith('plugin:')) throw new PermanentTaskError('创建任务的成员已经移除或停用了');
        if (author?.kind !== 'plugin') return said.targets;
        if (!author.enabled) throw new PermanentTaskError('创建任务的成员已经移除或停用了');
        return (entry.prepare('schedule.remind', { id: topicId, ...said }, { member: author, topicId }, { resolvedMembers: true }).args as { targets?: string[] }).targets;
      };
      const needOp = (name: string) => {
        if (!declared(name)) throw new Error('没有 ' + name + ' 这个接口');
      };
      const invokeOp = (opName: string, opArgs: Record<string, unknown>, task: Task) => {
        const topic = task.topicId === undefined ? undefined : topicFor(task.topicId);
        const caller: Caller = topic ? { topicId: topic.id } : {};
        if (task.by !== OWNER_ID && !task.by.startsWith('plugin:')) {
          const author = members.actor(task.by, task.topicId);
          if (!author?.enabled) throw new PermanentTaskError('创建任务的成员已经移除或停用了');
          if (!topic || !a2a.worksIn(topic.id, author.id)) throw new PermanentTaskError('创建任务的成员不在这个主题的成员里');
          // Only `schedule.remind` targeting the task's own topic runs as the reminder sender; every other operation
          // runs with the author's own member permissions so scheduling never grants extra authority (G1).
          if (opName === 'schedule.remind' && ordinary(author)) {
            if (opArgs.id !== topic.id) throw new PermanentTaskError('成员创建的提醒任务只能发到任务所属主题');
          } else {
            caller.member = author;
          }
        }
        return caller.member
          ? entry.invoke(opName, opArgs, caller, { resolvedMembers: true })
          : entry.invoke(opName, opArgs, caller);
      };

      const lifetime = new AbortController();
      const { signal } = lifetime;
      let disarm: (() => void) | undefined;
      const held = new Set(tasks.filter((task) => task.next <= Date.now()).map((task) => task.id));
      const heldEvents = new Set(
        events.filter((event) => event.remind && !event.remind.sentAt && !event.remind.error && event.remind.at <= Date.now())
          .map((event) => event.id),
      );
      const pendingEventReminder = (event: CalendarEvent) =>
        event.remind && !event.remind.sentAt && !event.remind.error && !heldEvents.has(event.id) && !reminding.has(event.id);
      const arm = () => {
        if (signal.aborted) return;
        disarm?.();
        disarm = undefined;
        const nextTask = Math.min(...tasks.filter((task) => visible(task) && task.enabled && !held.has(task.id) && !busy(task.id)).map((task) => task.next));
        const nextEvent = Math.min(...events.filter((event) => pendingEventReminder(event)).map((event) => event.remind!.at));
        const first = Math.min(nextTask, nextEvent);
        if (first === Infinity) return;
        const cancel = clearTimeout;
        const timer = setTimeout(look, Math.max(0, Math.min(first - Date.now(), LOOK)));
        disarm = () => cancel(timer);
        timer.unref();
      };
      const changed = () => {
        writeFileSync(tasksFile, JSON.stringify(tasks, null, 2) + '\n');
        arm();
        publish();
      };
      const eventsChanged = () => {
        writeFileSync(eventsFile, JSON.stringify(events, null, 2) + '\n');
        arm();
        publish();
      };

      const archived = ({ topicId }: { topicId?: string }) => topicId !== undefined && topics.isArchived(topicId);
      const clearPending = (matches: (row: Pick<Operation, 'topicId' | 'by'>) => boolean) => {
        const removed: Task[] = [];
        tasks = tasks.filter((task) => {
          if (!matches(task)) return true;
          if (!task.enabled) {
            if (archived(task)) notices.removeKey('schedule:' + task.id);
            return true;
          }
          removed.push(task);
          held.delete(task.id);
          notices.removeKey('schedule:' + task.id);
          return false;
        });
        let reminders = 0;
        for (const event of events) {
          const remind = event.remind;
          if (!remind || remind.sentAt !== undefined || !matches(event)) continue;
          if (remind.error !== undefined) {
            if (archived(event)) notices.removeKey('schedule:event:' + event.id);
            continue;
          }
          if (reminding.has(event.id)) continue;
          delete event.remind;
          event.updatedAt = Date.now();
          heldEvents.delete(event.id);
          notices.removeKey('schedule:event:' + event.id);
          reminders++;
        }
        if (removed.length) changed();
        if (reminders) eventsChanged();
        return { tasks: removed.length, reminders };
      };

      ctx.on('topic.updated', ({ topic, tree }) => {
        if (tree?.archiveDelta === 1) clearPending((row) => row.topicId === topic.id);
        /* A search matches topic titles and a lineage follows the tree: only rows on that topic, or a move, can change. */
        if (tree || [...tasks, ...events, ...runs.values()].some((row) => row.topicId === topic.id)) publish();
      });
      // The topic may have been archived before this version was installed or while schedule was stopped.
      clearPending(archived);

      async function fireEventReminder(event: CalendarEvent, now: number) {
        const remind = event.remind;
        if (!remind) return;
        reminding.add(event.id);
        const span = describeEventSpan(event);
        const detail = remind.content ? `：${remind.content}` : event.note ? `：${event.note}` : '';
        const text = `日程提醒：${event.title}（${span}）${detail}`;
        try {
          if (event.topicId !== undefined) {
            const targets = addressees(event.by, event.topicId, { content: text, targets: remind.targets });
            const result = await entry.invoke('schedule.remind', {
              id: event.topicId,
              content: text,
              ...(targets?.length ? { targets } : {}),
            }, { topicId: event.topicId }) as { open?: unknown } | undefined;
            if (signal.aborted) return;
            remind.sentAt = now;
            if (typeof result?.open === 'string') remind.open = result.open;
          } else {
            const open = event.ref || address.page('schedule');
            notices.add({
              from: reminder.sender,
              key: 'schedule:event:' + event.id,
              text,
              i18n: ltext('host.notice.schedule.eventReminder', { title: event.title, span, detail }),
              open,
            });
            remind.sentAt = now;
            remind.open = open;
          }
          delete remind.error;
        } catch (error) {
          if (signal.aborted) return;
          remind.error = errorText(error);
          if (!archived(event)) notices.add({
            from: sender,
            key: 'schedule:event:' + event.id,
            text: `日程提醒发送失败（${remind.error}）：${event.title}`,
            i18n: ltext('host.notice.schedule.failedEventReminder', { error: remind.error, title: event.title }),
            open: event.ref || address.page('schedule'),
          });
        } finally {
          reminding.delete(event.id);
        }
        if (events.includes(event)) eventsChanged();
        else arm();
      }

      const consecutiveAutoFailures = (task: Task, currentRunId: string): number => {
        const boundary = task.updatedAt;
        const prior = [...runs.values()]
          .filter((row) => row.taskId === task.id && row.id !== currentRunId && !running.has(row.id))
          .sort((a, b) => a.at - b.at);
        let count = 1;
        for (let i = prior.length - 1; i >= 0; i--) {
          const row = prior[i]!;
          if (boundary !== undefined && row.at <= boundary) break;
          if (row.ok) break;
          if (row.manual) continue;
          if (row.error === undefined || row.error === RESTARTED) continue;
          count++;
        }
        return count;
      };

      const addOwnerFailureNotice = (task: Task, summary: string, detail: string, disable: boolean) => {
        notices.add({
          from: sender,
          key: 'schedule:' + task.id,
          text: '定时任务执行失败（' + detail + '）' + (disable ? '，已停用' : '') + '：' + summary,
          i18n: ltext(disable ? 'host.notice.schedule.failedOpDisabled' : 'host.notice.schedule.failedOp', { error: detail, summary }),
          open: address.page('schedule'),
        });
      };

      const notifyAgentTaskFailure = (task: Task, summary: string, detail: string, disable: boolean): string | undefined => {
        const topicId = task.topicId;
        if (!topicId) return undefined;
        const topic = topics.get(topicId);
        if (!topic || topic.deletedAt !== null || topic.archivedAt !== null) return undefined;
        const author = members.actor(task.by, task.topicId);
        if (!author?.enabled || author.kind !== 'agent') return undefined;
        try {
          a2a.checkTargets(topicId, [author.id]);
        } catch {
          return undefined;
        }
        const visibleInTopic = (id?: string) => {
          if (!id) return undefined;
          const msg = messages.forMember(reminder.id).get(id);
          return msg && msg.topicId === topicId && msg.deletedAt === undefined ? msg : undefined;
        };
        const targetReply = visibleInTopic(task.replyTo);
        const replyTo = targetReply && (!task.replyThread || targetReply.id === task.replyThread || targetReply.thread === task.replyThread)
          ? targetReply.id
          : visibleInTopic(task.replyThread)?.id;
        const rawFromThread = !replyTo
          ? (task.notify?.fromThread ?? (typeof task.args?.fromThread === 'string' && task.args.fromThread ? task.args.fromThread : undefined))
          : undefined;
        const fromFloor = visibleInTopic(rawFromThread);
        const fromThread = fromFloor ? (fromFloor.thread ?? fromFloor.id) : undefined;
        const content = disable
          ? `定时任务「${summary}」（${task.id}）执行失败（${detail}），已自动停用。请检查并修复后按需重新启用或重建。`
          : `一次性定时任务「${summary}」（${task.id}）执行失败（${detail}）。请检查原因并按需处理。`;
        try {
          const { message } = reminder.send({
            topicId,
            content,
            targets: [author.id],
            ...(replyTo ? { replyTo } : fromThread ? { fromThread } : {}),
          });
          return address.message(topicId, message.id);
        } catch {
          return undefined;
        }
      };

      async function run(task: Task, now: number, manual = false, next?: Task) {
        if (signal.aborted) throw new HttpError(400, RESTARTED);
        const { due, missed } = manual ? { due: now, missed: 0 } : lastDue(task.when, task.next, now);
        const ran: Run = {
          ...operation(task), id: newId('run'), taskId: task.id, due, at: now,
          ...(missed ? { missed } : {}), ...(manual ? { manual: true } : {}),
        };
        record(ran);
        running.set(ran.id, task.id);
        publish();

        const finished: Run = { ...ran };
        let caught: unknown;
        try {
          let result: unknown;
          if (task.steps?.length) {
            const deadline = Date.now() + STEPS_TIMEOUT_MS;
            const aggregated: Record<string, unknown> = {};
            const stepsResult: StepOutcome[] = [];
            let lastOpen: string | undefined;
            for (let i = 0; i < task.steps.length; i++) {
              const step = task.steps[i]!;
              const stepLabel = `步骤 ${i + 1}（${step.as} · ${step.op}）`;
              const remaining = deadline - Date.now();
              if (remaining <= 0) {
                const msg = `多步任务执行超时（超过 ${Math.round(STEPS_TIMEOUT_MS / 1000)} 秒），中止于${stepLabel}`;
                stepsResult.push({ as: step.as, op: step.op, ok: false, error: msg });
                finished.stepsResult = stepsResult;
                throw new Error(msg);
              }
              try {
                const stepResult = await withStepTimeout(
                  Promise.resolve(invokeOp(step.op, step.args, task)),
                  remaining,
                  stepLabel,
                  signal,
                );
                signal.throwIfAborted();
                aggregated[step.as] = stepResult;
                const stepOpen = typeof (stepResult as { open?: unknown } | undefined)?.open === 'string'
                  ? (stepResult as { open: string }).open
                  : undefined;
                if (stepOpen) lastOpen = stepOpen;
                stepsResult.push({ as: step.as, op: step.op, ok: true, ...(stepOpen ? { open: stepOpen } : {}) });
              } catch (err) {
                const detail = errorText(err);
                stepsResult.push({ as: step.as, op: step.op, ok: false, error: detail });
                finished.stepsResult = stepsResult;
                const msg = detail.startsWith('多步任务执行超时') ? detail : `${stepLabel}失败：${detail}`;
                throw isPermanentFailure(err) ? new PermanentTaskError(msg) : new Error(msg);
              }
            }
            finished.stepsResult = stepsResult;
            if (lastOpen) finished.open = lastOpen;
            result = aggregated;
          } else if (task.op === 'schedule.remind' && (task.replyTo || task.replyThread)) {
            const id = String(task.args?.id ?? task.topicId ?? '');
            const content = String(task.args?.content ?? '');
            const targets = Array.isArray(task.args?.targets) ? task.args.targets.map(String) : undefined;
            topicFor(id);
            if (targets) checkTargetsPermanent(id, targets);
            const targetReply = task.replyTo && messages.stored(task.replyTo);
            const replyTo = targetReply && targetReply.topicId === id && targetReply.deletedAt === undefined
              && (!task.replyThread || targetReply.id === task.replyThread || targetReply.thread === task.replyThread)
              ? targetReply.id : undefined;
            const { message } = reminder.send({
              topicId: id, content, targets,
              replyTo: replyTo ?? task.replyThread,
            });
            const single = { open: address.message(id, message.id) };
            finished.open = single.open;
            result = single;
          } else {
            const single = await invokeOp(task.op!, task.args ?? {}, task) as { open?: unknown } | undefined;
            signal.throwIfAborted();
            if (typeof single?.open === 'string') finished.open = single.open;
            result = single;
          }
          if (task.notify) {
            const matched = !task.notify.when || evaluateCondition(result, task.notify.when);
            finished.notified = matched;
            if (matched) {
              if (!task.topicId) throw new PermanentTaskError('配置通知的定时任务缺少归属主题');
              topicFor(task.topicId);
              if (task.notify.targets?.length) checkTargetsPermanent(task.topicId, task.notify.targets);
              const label = task.about?.trim() || callLabel(task);
              const outcome = task.notify.when ? '命中通知条件' : '已执行';
              const body = task.notify.content
                || (task.about?.trim() ? `定时任务${outcome}：${task.about.trim()}` : `定时任务 ${label} ${outcome}`);
              const excerpt = task.notify.includeResult !== false ? formatResultExcerpt(result) : '';
              const parts = excerpt ? [{ type: 'excerpt' as const, title: label, text: excerpt }] : undefined;
              const fromThread = task.notify.fromThread;
              const { message } = reminder.send({
                topicId: task.topicId,
                content: body,
                targets: addressees(task.by, task.topicId, { content: body, targets: task.notify.targets }),
                ...(fromThread ? { fromThread } : {}),
                parts,
              });
              finished.open = address.message(task.topicId, message.id);
            }
          }
          finished.ok = true;
        } catch (error) {
          caught = error;
          finished.error = errorText(error);
        }
        if (signal.aborted) return { ...finished, error: RESTARTED };
        if (!running.has(ran.id)) return finished;
        let disabled = false;
        if (finished.ok) {
          notices.removeKey('schedule:' + task.id);
        } else if (!manual && finished.error !== undefined && !archived(task) && (!next || tasks.some((one) => one.id === task.id))) {
          const recurring = next !== undefined && tasks.includes(next);
          const oneShot = next === undefined;
          const permanent = isPermanentFailure(caught);
          const count = recurring && !permanent ? consecutiveAutoFailures(task, ran.id) : 0;
          const disable = recurring && (permanent || count >= MAX_CONSECUTIVE_FAILURES);
          if (disable) {
            next.enabled = false;
            disabled = true;
          }
          const summary = taskTitle(task);
          const detail = recurring && !permanent
            ? (disable ? `连续失败 ${count} 次：${finished.error}` : `连续失败 ${count}/${MAX_CONSECUTIVE_FAILURES} 次：${finished.error}`)
            : finished.error;
          const agentTopicTask = task.topicId !== undefined && task.by !== OWNER_ID && !task.by.startsWith('plugin:');
          if (agentTopicTask) {
            if (disable || oneShot) {
              const open = notifyAgentTaskFailure(task, summary, detail, disable);
              if (open) finished.open = open;
              else addOwnerFailureNotice(task, summary, detail, disable);
            }
          } else {
            addOwnerFailureNotice(task, summary, detail, disable);
          }
        }
        running.delete(ran.id);
        record(finished);
        if (disabled) { changed(); return finished; }
        arm();
        publish();
        return finished;
      }

      function look() {
        if (signal.aborted) return;
        const now = Date.now();
        const due = tasks.filter((task) => visible(task) && task.enabled && !held.has(task.id) && !busy(task.id) && task.next <= now);
        const dueEvents = events.filter((event) => pendingEventReminder(event) && event.remind!.at <= now);
        if (!due.length && !dueEvents.length) { arm(); return; }
        if (due.length) {
          const pending = due.map((task) => {
            const time = nextAfter(task.when, now);
            const next = time === null ? undefined : { ...task, next: time };
            const index = tasks.indexOf(task);
            if (next) tasks[index] = next; else tasks.splice(index, 1);
            return { task, next };
          });
          changed();
          for (const { task, next } of pending) {
            if (!archived(task)) {
              void run(task, now, false, next).catch((error) => ctx.runtime.onError('schedule.run', error));
            }
          }
        }
        for (const event of dueEvents) {
          void fireEventReminder(event, now).catch((error) => ctx.runtime.onError('schedule.eventReminder', error));
        }
        if (!due.length) arm();
      }

      const cancelSettle = clearTimeout;
      const settle = (held.size || heldEvents.size) ? setTimeout(() => { held.clear(); heldEvents.clear(); look(); }, SETTLE) : undefined;
      settle?.unref();
      ctx.when('restart', (restart) => restart.registerBusy(() => [...running.keys()].map((id) => {
        const runRow = runs.get(id)!;
        const { topicId, args, notify } = runRow;
        const label = taskTitle(runRow);
        if (topicId === undefined) return `${addressLink(address.page('schedule'), '日程')} · ${label}`;
        const thread = (typeof args?.fromThread === 'string' && args.fromThread) || notify?.fromThread || undefined;
        const target = thread ? address.message(topicId, thread) : address.topic(topicId);
        return `日程 · ${addressLink(target, topics.get(topicId)?.title ?? topicId)} · ${label}`;
      })));

      ctx.on('topic.purged', ({ topicIds }) => {
        const gone = new Set<string | undefined>(topicIds), removed = new Set<string>();
        tasks = tasks.filter((task) => {
          if (!gone.has(task.topicId)) return true;
          held.delete(task.id);
          removed.add(task.id);
          return false;
        });
        let rewrite = false;
        for (const [id, run] of runs) {
          if (!gone.has(run.topicId)) continue;
          runs.delete(id);
          running.delete(id);
          removed.add(run.taskId);
          rewrite = true;
        }
        if (rewrite) {
          const rows = readFileSync(runsFile, 'utf8').split('\n');
          writeFileSync(runsFile, rows.filter((row) => !row || !gone.has((JSON.parse(row) as Run).topicId)).join('\n'));
        }
        const removedEvents = new Set<string>();
        events = events.filter((event) => {
          if (!gone.has(event.topicId)) return true;
          heldEvents.delete(event.id);
          removedEvents.add(event.id);
          return false;
        });
        for (const id of removed) {
          notices.removeKey('schedule:' + id);
        }
        for (const id of removedEvents) notices.removeKey('schedule:event:' + id);
        if (removed.size) changed();
        if (removedEvents.size) eventsChanged();
      });

      const add = (input: Operation & { when: When; key?: string; replyTo?: string; replyThread?: string }, now: number): Task => {
        const task: Task = { ...input, id: newId('task'), enabled: true, next: nextAfter(input.when, now - 1)!, createdAt: now };
        tasks.push(task);
        changed();
        return task;
      };
      const found = (id: string) => {
        const task = tasks.find((one) => one.id === id && visible(one));
        if (!task) throw new HttpError(404, '没有这个定时任务');
        return task;
      };

      ctx.effect(entry.group('schedule', '定时任务、日历和执行记录'));

      ctx.effect(entry.op({
        name: 'schedule.remind', about: '在指定主题发提醒：默认发在主线，可选挂来源楼胶囊，给出 replyTo 就回在那条消息的楼里。未指定收件人时按主题接话规则投递。',
        http: ['POST', '/api/schedule/remind'], topic: 'id',
        input: object({
          id: { type: 'string' }, content: { type: 'string', minLength: 1 },
          targets: { type: 'array', items: { type: 'string', member: true } }, fromThread: { type: 'string' }, replyTo: { type: 'string' },
        }, ['id', 'content']),
        output: object({ open: { type: 'string' } }, ['open']),
        /* A member that names nobody means itself. */
        normalize: (args, { member }) => member && !args.targets?.length ? { ...args, targets: [member.id] } : args,
        run({ id, content: said, targets, fromThread, replyTo }, { member }) {
          topicFor(id);
          if (targets) checkTargetsPermanent(id, targets);
          const content = member ? `${members.toldName(member.id)} 约的提醒：\n${said}` : said;
          const { message } = reminder.send({ topicId: id, content, targets, ...(replyTo ? { replyTo } : fromThread ? { fromThread } : {}) });
          return { open: address.message(id, message.id) };
        },
      }));

      ctx.effect(entry.op({
        name: 'schedule.wake_later',
        about: '过一段时间后叫醒你自己：到时间平台会在当前主题里发消息给你。用于“过会儿再来看结果”。replyTo 决定放在哪个楼，省略时按默认（落主线，楼内发起时挂来源楼胶囊）。无固定落点的周期性职责（如巡检、定时汇总）不要填 replyTo，让每次提醒在主线自成一楼。',
        input: object({
          topicId: { type: 'string' },
          minutes: { type: 'number' },
          note: { type: 'string', description: '到时候要做什么，会原样带回给你' },
          replyTo: { type: 'string', description: 'replyTo 决定放在哪个楼（msg_…），省略时按默认（落主线，楼内发起时挂来源楼胶囊）。周期性职责不要填 replyTo，让每次提醒在主线自成一楼' },
        }, ['topicId', 'minutes']),
        output: taskOutput,
        http: ['POST', '/api/schedule/wake'], agent: true, topic: 'topicId', tool: { server: 'hostlet', name: 'wake_later', plugin: 'schedule' },
        run({ topicId, minutes, note = '', replyTo }, { member }) {
          if (!member) throw new HttpError(400, '只有成员能约自己');
          topicFor(topicId);
          const now = Date.now();
          const explicitReply = replyTo?.trim() || undefined;
          const answered = explicitReply ? messages.forMember(member.id).get(explicitReply) : undefined;
          if (explicitReply && answered?.topicId !== topicId) throw new HttpError(400, `这个主题里没有这条消息：${explicitReply}`);
          const replyThread = answered && (answered.thread ?? ((answered.threadable ?? answered.from.kind === 'member') ? answered.id : undefined));
          const fromThread = answered ? undefined : a2a.live(topicId).find((turn) => turn.memberId === member.id)?.thread;
          return taskView(add({
            when: { kind: 'once', at: now + Math.max(0, minutes) * 60_000 }, op: 'schedule.remind',
            args: { id: topicId, content: note.trim() || '到你约定的时间了。', targets: [member.id], ...(fromThread ? { fromThread } : {}) },
            ref: address.topic(topicId), topicId, by: member.id,
            ...(answered ? { replyTo: answered.id } : {}), ...(replyThread ? { replyThread } : {}),
          }, now));
        },
        text: (task: Pick<Task, 'id' | 'next'>) => `已约定在 ${new Date(task.next).toLocaleString()} 叫你，编号 ${task.id}。`,
      }));

      function listTasks(args: Search, caller: Pick<Caller, 'member' | 'topicId'>) {
        const keep = wanted(args, caller);
        const matched = tasks.filter((task) => visible(task) && keep(task) && (!ordinary(caller.member) || task.enabled))
          .sort((a, b) => a.next - b.next);
        if (!matched.length) return [];
        const wantedIds = new Set(matched.map((task) => task.id));
        const lastByTask = new Map<string, Run>();
        for (const run of runs.values()) {
          if (wantedIds.has(run.taskId) && !running.has(run.id)) lastByTask.set(run.taskId, run);
        }
        const taskRefs = visibleTaskRefs();
        return matched.map((task) => taskView(task, lastByTask, taskRefs));
      }
      type Search = { topic?: string; scope?: 'topic' | 'lineage' | 'all'; q?: string };
      const scopeArgs = (scope: string) => Object.fromEntries(new URLSearchParams(scope)) as Record<string, string>;
      const owner: Pick<Caller, 'member' | 'topicId'> = {};
      const taskViews = push.scoped('schedule.tasks', { list: (scope) => listTasks(scopeArgs(scope) as Search, owner) });
      views.push(taskViews);
      const wanted = ({ topic, scope, q }: { topic?: string; scope?: 'topic' | 'lineage' | 'all'; q?: string }, { member, topicId }: Caller) => {
        const term = q?.trim().toLowerCase();
        const ids = topic ? new Set(scope ? topics.scopeIds(topic, scope) : [topic]) : undefined;
        return (one: Operation) =>
          (!member || (one.topicId === topicId && (!ordinary(member) || one.by === member.id))) &&
          (!ids || (one.topicId !== undefined && ids.has(one.topicId))) &&
          (!term || [one.op, one.about, one.ref, one.args && JSON.stringify(one.args), one.steps && JSON.stringify(one.steps), one.notify && JSON.stringify(one.notify), one.topicId && topics.get(one.topicId)?.title]
            .some((word) => word && word.toLowerCase().includes(term)));
      };
      const search = {
        topic: { type: 'string', description: '只看指定主题的任务' },
        scope: { type: 'string', enum: ['topic', 'lineage', 'all'] as const, description: 'topic：当前主题；lineage：当前主题及父主题；all：全部主题。' },
        q: { type: 'string', description: '在操作名、参数、任务说明、链接和主题标题中查找' },
      } satisfies Record<string, Schema>;
      const rule = object({
        kind: { type: 'string', enum: ['once', 'every', 'daily'] },
        at: { type: ['number', 'string'], description: '一次性任务的时间，毫秒时间戳或日期时间字符串' },
        minutes: { type: 'number', description: '每隔多少分钟执行一次' },
        from: { type: 'number', description: '间隔从这个毫秒时间戳开始算，省略时从现在算' },
        time: { type: 'string', description: '几点几分，格式为 HH:MM，使用宿主所在时区' },
        days: { type: 'array', items: { type: 'integer' }, description: '每周哪几天，0 是周日，省略时每天执行' },
      }, ['kind']);
      const taskFields = {
        when: rule,
        op: { type: 'string', description: '宿主声明的操作名（发定时提醒用 schedule.remind；与 steps 二选一）' },
        args: { type: 'object', description: '调用操作的参数，缺省为空对象（仅与 op 搭配）。调用 schedule.remind 时需带 id（主题编号）和 content（提醒内容），可选 targets（成员 @ 名或编号）和 fromThread（来源楼编号）' },
        steps: taskStepsSchema,
        about: { type: 'string', description: '任务名，用作列表标题；省略时取发送内容的首行，没有内容时用操作名' },
        ref: { type: 'string', description: '平台地址或网页链接' },
        topicId: { type: ['string', 'null'], description: '归属主题，null 表示全局' },
        notify: taskNotifySchema,
      } satisfies Record<string, Schema>;

      const isMemberTask = (by: string) => by !== OWNER_ID && !by.startsWith('plugin:') && !!(members.get(by) ?? members.channelFor(by));
      const topicIdCandidates = (topicId?: string) => topicId ? members.participants(topicId) : undefined;
      const byName = (topicId?: string) => (ref: string) => members.requireId(ref, topicIdCandidates(topicId));
      const knownMemberId = (topicId?: string) => (id: string): string => {
        if (!members.get(id) && !topicIdCandidates(topicId)?.some((p) => p.id === id && p.canReceive)) throw new ArgsError(`成员已经不在了：${id}`);
        return id;
      };
      const resolveRemindTargets = (targets: string[], topicId?: string, resolvedOnly = false): string[] =>
        targets.map(resolvedOnly ? knownMemberId(topicId) : byName(topicId));
      const normalizeRemindArgs = (raw: Record<string, unknown>, resolvedOnly = false): Record<string, unknown> => (
        Array.isArray(raw.targets) && raw.targets.every((one) => typeof one === 'string')
          ? { ...raw, targets: resolveRemindTargets(raw.targets, String(raw.id), resolvedOnly) }
          : raw
      );
      const normalizeOpArgs = (opName: string, raw: Record<string, unknown>, topicId?: string): Record<string, unknown> => {
        if (opName === 'schedule.remind') return normalizeRemindArgs(raw);
        const targetOp = declared(opName);
        if (!targetOp) return raw;
        return memberArgs(targetOp.input, raw, byName(topicId)) as Record<string, unknown>;
      };
      const verifyStoredOpArgs = (opName: string, raw: Record<string, unknown>, topicId?: string): Record<string, unknown> => {
        if (opName === 'schedule.remind') return normalizeRemindArgs(raw, true);
        const targetOp = declared(opName);
        if (!targetOp) return raw;
        return memberArgs(targetOp.input, raw, knownMemberId(topicId)) as Record<string, unknown>;
      };
      const validateRemindArgs = (rawArgs: Record<string, unknown>, topicId: string | undefined, alreadyResolved = false) => {
        const remindOp = declared('schedule.remind');
        if (!remindOp) throw new ArgsError('没有 schedule.remind 这个接口');
        const problem = check(remindOp.input, rawArgs, 'args', true);
        if (problem) throw new ArgsError(problem);
        if (topicId !== undefined && rawArgs.id !== topicId) {
          throw new ArgsError('schedule.remind 的 args.id 必须与任务归属主题 topicId 一致');
        }
        const targetTopic = String(rawArgs.id);
        topicFor(targetTopic);
        const normalized = normalizeRemindArgs(rawArgs, alreadyResolved);
        if (Array.isArray(normalized.targets)) a2a.checkTargets(targetTopic, normalized.targets as string[]);
      };
      const canonical = (value: unknown): string => JSON.stringify(value, (_key, item: unknown) => (
        item && typeof item === 'object' && !Array.isArray(item)
          ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
          : item
      ));
      const digest = (value: unknown) => createHash('sha256').update(canonical(value)).digest('hex').slice(0, 16);
      const normalizeStepsArgs = (steps: readonly TaskStep[], topicId?: string): TaskStep[] =>
        steps.map((step) => ({ ...step, args: normalizeOpArgs(step.op, step.args, topicId) }));
      const verifyStoredStepsArgs = (steps: readonly TaskStep[], topicId?: string): TaskStep[] =>
        steps.map((step) => ({ ...step, args: verifyStoredOpArgs(step.op, step.args, topicId) }));
      const resolveCreateBinding = (
        input: { op?: string; args?: Record<string, unknown>; steps?: readonly TaskStepInput[] },
      ): { kind: 'single'; op: string; args: Record<string, unknown> } | { kind: 'steps'; steps: TaskStep[] } => {
        if (input.op !== undefined && input.steps !== undefined) {
          throw new ArgsError('op 与 steps 不能同时提供，请二选一');
        }
        if (input.steps !== undefined) {
          if (input.args !== undefined) {
            throw new ArgsError('使用 steps 时请在各步骤内传 args，不要同时提供顶层 args');
          }
          return { kind: 'steps', steps: readTaskSteps(input.steps) };
        }
        if (input.op !== undefined && input.op.trim()) {
          return { kind: 'single', op: input.op, args: input.args ?? {} };
        }
        throw new ArgsError('请提供 op 或 steps');
      };
      const taskMeaning = (task: Task) => ({
        op: task.op ?? null, args: task.args ?? null, steps: task.steps ?? null,
        by: task.by, topicId: task.topicId ?? null, notify: task.notify ?? null,
      });
      const taskSnapshot = (task: Task) => ({
        ...taskMeaning(task), when: task.when, enabled: task.enabled, about: task.about ?? null, ref: task.ref ?? null,
      });
      const normalizeTaskNotify = (
        raw: TaskNotifyInput | null | undefined,
        ops: readonly string[],
        topicId: string | undefined,
        opts: { resolvedOnly?: boolean; member?: Caller['member'] } = {},
      ): TaskNotify | undefined => {
        const parsed = readTaskNotify(raw);
        if (!parsed) return undefined;
        if (!topicId) throw new ArgsError('配置通知（notify）的定时任务必须归属一个主题（不能为全局任务）');
        if (ops.includes('schedule.remind')) throw new ArgsError('schedule.remind 本身就会发送主题消息，不需要再配置 notify');
        topicFor(topicId);
        if (parsed.targets?.length) {
          parsed.targets = resolveRemindTargets(parsed.targets, topicId, opts.resolvedOnly);
          a2a.checkTargets(topicId, parsed.targets);
        }
        if (opts.member) addressees(opts.member.id, topicId, { content: parsed.content || ops.join(' → '), targets: parsed.targets });
        return parsed;
      };
      const normalizeNotifyForBind = (raw: TaskNotifyInput | null | undefined, topicId?: string): TaskNotify | null => {
        const parsed = readTaskNotify(raw);
        if (!parsed) return null;
        if (parsed.targets?.length) {
          parsed.targets = resolveRemindTargets(parsed.targets, topicId);
        }
        return parsed;
      };
      const notifySummary = (raw: TaskNotifyInput | TaskNotify) => {
        const parsed = readTaskNotify(raw as TaskNotifyInput);
        if (!parsed) return '';
        let targets = '';
        if (parsed.targets?.length) {
          try {
            targets = resolveRemindTargets(parsed.targets).map((id) => members.get(id)?.name ?? id).join('、');
          } catch {
            targets = parsed.targets.join('、');
          }
        }
        const content = parsed.content ? parsed.content.replace(/\s+/g, ' ').trim() : '';
        const preview = content.length > 60 ? `${content.slice(0, 60)}…` : content;
        const detail = `通知${targets ? `（给 ${targets}）` : ''}${preview ? `：「${preview}」` : ''}`;
        return parsed.when ? `命中条件「${describeCondition(parsed.when)}」时${detail}；未命中静默` : `执行成功后${detail}`;
      };
      const validateMemberBinding = (
        opName: string,
        rawArgs: Record<string, unknown>,
        topicId: string | undefined,
        member: NonNullable<Caller['member']>,
        alreadyResolved = false,
      ) => {
        const targetOp = declared(opName);
        if (!targetOp) throw new ArgsError('没有 ' + opName + ' 这个接口');
        if (!topicId) throw new ArgsError('成员创建的定时任务必须归属一个主题（不能为全局任务）');
        topicFor(topicId);
        if (!a2a.worksIn(topicId, member.id)) throw new ArgsError('你不在该主题的成员里，不能为该主题创建定时任务');
        if (opName === 'schedule.remind') {
          validateRemindArgs(rawArgs, topicId, alreadyResolved);
          if (ordinary(member)) return;
        } else if (!targetOp.agent && ordinary(member)) throw new ArgsError('成员不能创建调用 ' + opName + ' 的定时任务（该操作只能由人在控制台执行）');
        const normalized = alreadyResolved ? rawArgs : normalizeOpArgs(opName, rawArgs, topicId);
        const prepared = entry.prepare(opName, normalized, { member, topicId }, { resolvedMembers: true });
        if (prepared.outside) throw new ArgsError('定时任务调用的目标超出该主题的直接操作范围');
        if (prepared.needsApproval) {
          throw new ArgsError(`操作 ${opName} 当前需要审批，成员定时任务不能绕过审批；请先由机主在审批例外里放行或改由机主创建`);
        }
      };
      const remindSummary = (raw: Record<string, unknown>) => {
        const content = typeof raw.content === 'string' ? raw.content.replace(/\s+/g, ' ').trim() : '';
        let targets = '';
        if (Array.isArray(raw.targets) && raw.targets.length && raw.targets.every((one) => typeof one === 'string')) {
          try {
            targets = resolveRemindTargets(raw.targets).map((id) => members.get(id)?.name ?? id).join('、');
          } catch {
            targets = raw.targets.join('、');
          }
        }
        const preview = content.length > 60 ? `${content.slice(0, 60)}…` : content;
        return `到点发提醒${targets ? `（给 ${targets}）` : ''}${preview ? `：「${preview}」` : ''}`;
      };
      const topicLabel = (topicId?: string | null) => {
        if (!topicId) return '';
        const title = topics.get(topicId)?.title;
        return title ? `（主题「${title}」）` : `（主题 ${topicId}）`;
      };

      const validateMemberSteps = (
        steps: readonly TaskStep[],
        topicId: string | undefined,
        member: NonNullable<Caller['member']>,
        alreadyResolved = false,
      ) => {
        for (const step of steps) validateMemberBinding(step.op, step.args, topicId, member, alreadyResolved);
      };

      ctx.effect(entry.op({
        name: 'schedule.tasks', about: '列出定时任务。成员可查看自己在当前主题约的启用任务。',
        input: object(search),
        output: array(taskOutput),
        http: ['GET', '/api/schedule/tasks'], topic: 'topic', agent: true,
        run(args, caller) {
          return caller.member ? listTasks(args, caller) : taskViews.read(queryScope(args));
        },
      }));
      ctx.effect(entry.op({
        name: 'schedule.create', about: '新建定时任务，指定何时调用单个宿主操作（op）或多步顺序组合（steps），可选配置执行成功后的通知（notify，可按返回值设条件）。',
        input: {
          ...object(taskFields, ['when']),
          anyOf: [{ required: ['op'] }, { required: ['steps'] }],
        },
        output: taskOutput,
        http: ['POST', '/api/schedule/tasks'], agent: 'approve', topic: 'topicId', reach: 'own',
        validate({ when, topicId, op, args, steps, notify }, { member }) {
          if (!member) return;
          readWhen(when, Date.now());
          const binding = resolveCreateBinding({ op, args, steps: steps as TaskStepInput[] | undefined });
          if (binding.kind === 'steps') {
            validateMemberSteps(binding.steps, topicId ?? undefined, member, false);
            normalizeTaskNotify(notify as TaskNotifyInput | null | undefined, binding.steps.map((s) => s.op), topicId ?? undefined, { member });
          } else {
            validateMemberBinding(binding.op, binding.args, topicId ?? undefined, member, false);
            normalizeTaskNotify(notify as TaskNotifyInput | null | undefined, [binding.op], topicId ?? undefined, { member });
          }
        },
        bind({ when, topicId, op, args, steps, about, ref, notify }) {
          const binding = resolveCreateBinding({ op, args, steps: steps as TaskStepInput[] | undefined });
          const resolvedNotify = normalizeNotifyForBind(notify as TaskNotifyInput | null | undefined, topicId ?? undefined);
          const payload = binding.kind === 'steps'
            ? { op: null, args: null, steps: normalizeStepsArgs(binding.steps, topicId ?? undefined) }
            : { op: binding.op, args: normalizeOpArgs(binding.op, binding.args, topicId ?? undefined), steps: null };
          return `create:${digest({ when, topicId: topicId ?? null, ...payload, about: about ?? null, ref: ref ?? null, notify: resolvedNotify })}`;
        },
        approval({ when, topicId, op, args, steps, about, notify }) {
          const ruleText = describe(readWhen(when, Date.now()));
          const binding = resolveCreateBinding({ op, args, steps: steps as TaskStepInput[] | undefined });
          let impact: string;
          if (binding.kind === 'steps') {
            const callPart = `到点以发起成员身份${formatStepsSummary(binding.steps)}`;
            const notifyPart = notify ? `；${notifySummary(notify as TaskNotifyInput)}` : '';
            impact = callPart + notifyPart;
          } else if (binding.op === 'schedule.remind') {
            impact = remindSummary(binding.args);
          } else {
            const argsPreview = formatOpArgsSummary(binding.args);
            const callPart = `到点以发起成员身份调用 ${binding.op}${argsPreview ? `（参数：${argsPreview}）` : ''}`;
            const notifyPart = notify ? `；${notifySummary(notify as TaskNotifyInput)}` : '';
            impact = callPart + notifyPart;
          }
          return {
            title: '新建定时任务',
            target: `${ruleText} · ${taskTitle({ ...binding, about, notify: readTaskNotify(notify as TaskNotifyInput | null | undefined) })}${topicLabel(topicId)}`,
            impact,
          };
        },
        run({ when, topicId, op, args, steps, about, ref, notify }, { member }) {
          const binding = resolveCreateBinding({ op, args, steps: steps as TaskStepInput[] | undefined });
          if (binding.kind === 'steps') {
            for (const step of binding.steps) needOp(step.op);
          } else {
            needOp(binding.op);
          }
          if (topicId != null) topicFor(topicId);
          const now = Date.now();
          const by = member?.id ?? OWNER_ID;
          const storedNotify = normalizeTaskNotify(
            notify as TaskNotifyInput | null | undefined,
            binding.kind === 'steps' ? binding.steps.map((s) => s.op) : [binding.op],
            topicId ?? undefined,
          );
          if (binding.kind === 'steps') {
            const storedSteps = isMemberTask(by) ? normalizeStepsArgs(binding.steps, topicId ?? undefined) : binding.steps;
            return taskView(add({
              when: readWhen(when, now), steps: storedSteps, about, ref,
              topicId: topicId ?? undefined, by, ...(storedNotify ? { notify: storedNotify } : {}),
            }, now));
          }
          const storedArgs = isMemberTask(by) ? normalizeOpArgs(binding.op, binding.args, topicId ?? undefined) : binding.args;
          return taskView(add({
            when: readWhen(when, now), op: binding.op, args: storedArgs, about, ref,
            topicId: topicId ?? undefined, by, ...(storedNotify ? { notify: storedNotify } : {}),
          }, now));
        },
      }));
      ctx.effect(entry.op({
        name: 'schedule.update', about: '增量修改一项定时任务的规则、开关、调用参数、多步组合（steps）或条件通知（省略的字段保留原值，notify/topicId 传 null 清除，空更新直接返回原记录）。',
        input: object({
          id: { type: 'string' },
          ...taskFields,
          notify: { ...taskNotifySchema, description: '条件通知；省略保留原值，传 null 清除条件通知' },
          enabled: { type: 'boolean' },
        }, ['id']),
        output: taskOutput,
        http: ['PATCH', '/api/schedule/tasks/:id'], agent: 'approve',
        targets: ({ id, topicId }) => {
          const previous = tasks.find((one) => one.id === id && visible(one));
          const ids = new Set<string>();
          if (previous?.topicId) ids.add(previous.topicId);
          if (typeof topicId === 'string') ids.add(topicId);
          return [...ids];
        },
        validate({ id, when: newRule, enabled: on, topicId: destination, op, args, steps, about, ref, notify }, { member }) {
          if (!member) return;
          const previous = found(id);
          if (previous.key !== undefined && [destination, op, args, steps, about, ref, notify].some((value) => value !== undefined)) {
            throw new ArgsError('插件登记的任务只能改执行时间和开关');
          }
          const bindingChanged = destination !== undefined || op !== undefined || args !== undefined || steps !== undefined || notify !== undefined;
          if (previous.by !== member.id && bindingChanged && ordinary(member)) {
            throw new ArgsError('成员不能修改他人或机主任务的执行操作、参数、条件通知或归属主题，请改为调整时间/开关或新建自己的定时任务');
          }
          if (steps !== undefined && (op !== undefined || args !== undefined)) {
            throw new ArgsError('steps 不能与 op 或顶层 args 同时修改');
          }
          if (args !== undefined && op === undefined && !previous.op) {
            throw new ArgsError('多步任务请通过 steps 修改各步参数');
          }
          // Whoever changes what a task does has it done, and has to be one that may.
          const mine = previous.by === member.id || bindingChanged;
          const nextTopicId = destination === undefined ? previous.topicId : destination ?? undefined;
          const now = Date.now();
          const nextWhen = newRule === undefined ? previous.when : readWhen(newRule, now);
          const nextEnabled = on ?? previous.enabled;
          if ((newRule !== undefined || (nextEnabled && !previous.enabled)) && nextAfter(nextWhen, now) === null) {
            throw new ArgsError('这个时间已经过了，换一个时间');
          }
          if (nextTopicId !== undefined) topicFor(nextTopicId);
          let nextOps: string[];
          if (steps !== undefined) {
            const parsedSteps = readTaskSteps(steps as TaskStepInput[]);
            nextOps = parsedSteps.map((s) => s.op);
            if (mine) validateMemberSteps(parsedSteps, nextTopicId, member, false);
          } else if (op !== undefined || previous.op) {
            const nextOp = op ?? previous.op!;
            const nextArgs = args ?? (op !== undefined && !previous.op ? {} : previous.args ?? {});
            nextOps = [nextOp];
            if (mine && (bindingChanged || nextEnabled)) {
              validateMemberBinding(nextOp, nextArgs, nextTopicId, member, args === undefined && previous.op !== undefined);
            }
          } else {
            const keptSteps = previous.steps!;
            nextOps = keptSteps.map((s) => s.op);
            if (mine && (bindingChanged || nextEnabled)) {
              validateMemberSteps(keptSteps, nextTopicId, member, true);
            }
          }
          if (notify === null) {
            // clearing notify is always valid once ownership checks pass
          } else if (notify !== undefined) {
            normalizeTaskNotify(notify as TaskNotifyInput, nextOps, nextTopicId, { member });
          } else if (previous.notify && (bindingChanged || nextEnabled)) {
            normalizeTaskNotify(previous.notify, nextOps, nextTopicId, { resolvedOnly: true, ...(mine ? { member } : {}) });
          }
        },
        bind({ id, when, enabled, topicId, op, args, steps, about, ref, notify }) {
          const previous = tasks.find((one) => one.id === id && visible(one));
          if (!previous) return undefined;
          const nextOp = op ?? previous.op;
          const resolvedArgs = args !== undefined && nextOp ? normalizeOpArgs(nextOp, args, topicId === undefined ? previous.topicId : topicId ?? undefined) : undefined;
          const resolvedSteps = steps !== undefined ? normalizeStepsArgs(readTaskSteps(steps as TaskStepInput[]), topicId === undefined ? previous.topicId : topicId ?? undefined) : undefined;
          const resolvedNotify = notify === undefined ? '__keep__' : normalizeNotifyForBind(notify as TaskNotifyInput | null, topicId === undefined ? previous.topicId : topicId ?? undefined);
          return `update:${id}:${digest({
            current: taskSnapshot(previous),
            patch: {
              when: when ?? null, enabled: enabled ?? null,
              topicId: topicId === undefined ? '__keep__' : topicId,
              op: op ?? null, args: resolvedArgs ?? null, steps: resolvedSteps ?? null,
              about: about ?? null, ref: ref ?? null, notify: resolvedNotify,
            },
          })}`;
        },
        approval({ id, when: newRule, enabled: on, op, args, steps, about, topicId: destination, notify }) {
          const previous = tasks.find((one) => one.id === id && visible(one));
          const label = about?.trim() || (previous ? taskTitle(previous) : '') || op || id;
          const nextTopicId = destination === undefined ? previous?.topicId : destination ?? undefined;
          const nextOp = op ?? previous?.op;
          const changes: string[] = [];
          if (newRule !== undefined) changes.push(`时间改为 ${describe(readWhen(newRule, Date.now()))}`);
          if (on !== undefined) changes.push(on ? '启用任务' : '停用任务');
          if (steps !== undefined) {
            changes.push(`改为${formatStepsSummary(readTaskSteps(steps as TaskStepInput[]))}`);
          } else {
            if (op !== undefined && op !== previous?.op) changes.push(`操作改为 ${op}`);
            if (args !== undefined) {
              if (nextOp === 'schedule.remind') {
                changes.push(remindSummary(args));
              } else {
                const argsPreview = formatOpArgsSummary(args);
                changes.push(argsPreview ? `更新调用参数（${argsPreview}）` : '清空调用参数');
              }
            }
          }
          if (notify === null) changes.push('清除条件通知');
          else if (notify !== undefined) changes.push(`更新条件通知：${notifySummary(notify as TaskNotifyInput)}`);
          const actor = previous ? `（执行身份：${members.get(previous.by)?.name ?? previous.by}）` : '';
          return {
            title: '修改定时任务',
            target: `${label}（${id}）${topicLabel(nextTopicId)}${actor}`,
            impact: changes.length ? changes.join('；') : '更新定时任务配置',
          };
        },
        run({ id, when: newRule, enabled: on, topicId: destination, op, args, steps, about, ref, notify }, { member }) {
          const previous = found(id);
          if ([newRule, on, destination, op, args, steps, about, ref, notify].every((value) => value === undefined)) {
            return taskView(previous);
          }
          if (steps !== undefined && (op !== undefined || args !== undefined)) {
            throw new ArgsError('steps 不能与 op 或顶层 args 同时修改');
          }
          if (args !== undefined && op === undefined && !previous.op) {
            throw new ArgsError('多步任务请通过 steps 修改各步参数');
          }
          const by = [destination, op, args, steps, notify].some((value) => value !== undefined) ? changedBy(member, previous) : previous.by;
          const topicId = destination === undefined ? previous.topicId : destination ?? undefined;
          if (topicId !== undefined) topicFor(topicId);
          if (previous.key !== undefined && [destination, op, args, steps, about, ref, notify].some((value) => value !== undefined)) {
            throw new Error('插件登记的任务可以改执行时间和开关');
          }
          const now = Date.now();
          const when = newRule === undefined ? previous.when : readWhen(newRule, now);
          const enabled = on ?? previous.enabled;
          const next = newRule !== undefined || (enabled && !previous.enabled) ? nextAfter(when, now) : previous.next;
          if (next === null) throw new Error('这个时间已经过了，换一个时间');
          const { op: _prevOp, args: _prevArgs, steps: _prevSteps, notify: _prevNotify, ...rest } = previous;
          let bindingFields: Pick<Operation, 'op' | 'args' | 'steps'>;
          let nextOps: string[];
          if (steps !== undefined) {
            const parsedSteps = readTaskSteps(steps as TaskStepInput[]);
            for (const step of parsedSteps) needOp(step.op);
            const storedSteps = isMemberTask(by) ? normalizeStepsArgs(parsedSteps, topicId) : parsedSteps;
            bindingFields = { steps: storedSteps };
            nextOps = storedSteps.map((s) => s.op);
          } else if (op !== undefined || previous.op) {
            if (op !== undefined) needOp(op);
            const nextOp = op ?? previous.op!;
            const baseArgs = previous.op ? (previous.args ?? {}) : {};
            const nextArgs = !isMemberTask(by)
              ? (args ?? baseArgs)
              : args !== undefined
                ? normalizeOpArgs(nextOp, args, topicId)
                : (op !== undefined || enabled)
                  ? verifyStoredOpArgs(nextOp, baseArgs, topicId)
                  : baseArgs;
            bindingFields = { op: nextOp, args: nextArgs };
            nextOps = [nextOp];
          } else {
            const storedSteps = isMemberTask(by) && enabled
              ? verifyStoredStepsArgs(previous.steps!, topicId)
              : previous.steps!;
            bindingFields = { steps: storedSteps };
            nextOps = storedSteps.map((s) => s.op);
          }
          const nextNotify = notify === null
            ? undefined
            : notify !== undefined
              ? normalizeTaskNotify(notify as TaskNotifyInput, nextOps, topicId)
              : previous.notify && (destination !== undefined || op !== undefined || steps !== undefined || enabled)
                ? normalizeTaskNotify(previous.notify, nextOps, topicId, { resolvedOnly: true })
                : previous.notify;
          const task: Task = {
            ...rest, ...bindingFields, by, topicId, about: about ?? previous.about,
            ref: ref ?? previous.ref, when, enabled, next, updatedAt: now,
            ...(nextNotify ? { notify: nextNotify } : {}),
          };
          tasks[tasks.indexOf(previous)] = task;
          if (enabled) notices.removeKey('schedule:' + id);
          changed();
          return taskView(task);
        },
      }));
      ctx.effect(entry.op({
        name: 'schedule.run', about: '立即执行一次定时任务，保留原来的下次执行时间。',
        input: object({ id: { type: 'string' } }, ['id']),
        output: runOutput,
        http: ['POST', '/api/schedule/tasks/:id/run'], agent: 'approve',
        targets: ({ id }) => {
          const task = tasks.find((one) => one.id === id && visible(one));
          return task?.topicId ? [task.topicId] : [];
        },
        validate({ id }, { member }) {
          if (!member) return;
          const task = found(id);
          if (busy(id)) throw new HttpError(409, '这项定时任务正在运行');
          if (task.topicId !== undefined) topicFor(task.topicId);
        },
        bind({ id }) {
          const task = tasks.find((one) => one.id === id && visible(one));
          return task ? `run:${id}:${digest(taskMeaning(task))}` : undefined;
        },
        approval({ id }) {
          const task = tasks.find((one) => one.id === id && visible(one));
          const actor = task ? `（执行身份：${members.get(task.by)?.name ?? task.by}）` : '';
          let impact = '立即执行一次定时任务';
          if (task) {
            if (task.steps?.length) {
              const notifyPart = task.notify ? `；${notifySummary(task.notify)}` : '';
              impact = `立即${formatStepsSummary(task.steps)}${notifyPart}；保留原下次执行时间`;
            } else if (task.op === 'schedule.remind') {
              impact = `${remindSummary(task.args ?? {})}；保留原下次执行时间`;
            } else {
              const argsPreview = formatOpArgsSummary(task.args ?? {});
              const notifyPart = task.notify ? `；${notifySummary(task.notify)}` : '';
              impact = `立即调用 ${task.op}${argsPreview ? `（参数：${argsPreview}）` : ''}${notifyPart}；保留原下次执行时间`;
            }
          }
          return {
            title: '立即执行定时任务',
            target: `${task ? taskTitle(task) : id}（${id}）${topicLabel(task?.topicId)}${actor}`,
            impact,
          };
        },
        async run({ id }) {
          const task = found(id);
          if (busy(id)) throw new HttpError(409, '这项定时任务正在运行');
          const ran = await run(task, Date.now(), true);
          if (ran.error !== undefined) throw new HttpError(400, ran.error);
          return runView(ran);
        },
      }));
      ctx.effect(entry.op({
        name: 'schedule.remove', about: '按编号取消定时任务。成员只能取消自己约的任务。',
        input: object({ id: { type: 'string' } }, ['id']),
        http: ['DELETE', '/api/schedule/tasks/:id'], agent: true, reach: 'any',
        targets: ({ id }) => [found(id).topicId ?? []].flat(),
        run({ id }, { member }) {
          const task = found(id);
          if (ordinary(member) && task.by !== member!.id) throw new HttpError(403, '这个定时任务不是你约的');
          tasks = tasks.filter((other) => other !== task);
          notices.removeKey('schedule:' + id);
          changed();
        },
        text: () => '已取消。',
      }));
      ctx.effect(entry.op({
        name: 'schedule.clear_pending', about: '按主题取消启用的定时任务及日程事项的待发提醒。成员仅清理本人创建的项。保留事项和执行记录。',
        input: object({ topicId: { type: 'string', minLength: 1, description: '要清理的主题编号' } }, ['topicId']),
        http: ['DELETE', '/api/schedule/topics/:topicId/pending'], agent: true, topic: 'topicId', reach: 'own', named: true,
        run({ topicId }, { member }) {
          topicFor(topicId);
          return clearPending((row) => row.topicId === topicId && (!ordinary(member) || row.by === member!.id));
        },
      }));
      ctx.effect(entry.op({
        name: 'schedule.run_remove', about: '删除一条已结束的日程执行记录。',
        input: object({ id: { type: 'string' } }, ['id']),
        http: ['DELETE', '/api/schedule/runs/:id'], agent: 'approve',
        targets: ({ id }) => {
          const record = runs.get(id);
          return record?.topicId ? [record.topicId] : [];
        },
        validate({ id }, { member }) {
          if (!member) return;
          if (!runs.has(id)) throw new HttpError(404, '没有这条执行记录');
          if (running.has(id)) throw new HttpError(409, '这条记录还在执行中');
        },
        bind({ id }) {
          const record = runs.get(id);
          return record ? `run_remove:${id}:${record.taskId}:${record.at}` : undefined;
        },
        approval({ id }) {
          const record = runs.get(id);
          return {
            title: '删除日程执行记录',
            target: `${record ? taskTitle(record) : id}（${id}）${topicLabel(record?.topicId)}`,
          };
        },
        run({ id }) {
          if (!runs.has(id)) throw new HttpError(404, '没有这条执行记录');
          if (running.has(id)) throw new HttpError(409, '这条记录还在执行中');
          runs.delete(id);
          rewriteRuns();
          publish();
        },
        text: () => '已删除。',
      }));

      const dayOf = (text: string) => {
        const parts = DAY.exec(text);
        if (!parts) throw new HttpError(400, '日期要写成 YYYY-MM-DD');
        return new Date(Number(parts[1]), Number(parts[2]) - 1, Number(parts[3]));
      };
      const after = (day: Date, days = 1) => new Date(day.getFullYear(), day.getMonth(), day.getDate() + days);
      const name = (day: Date) => formatYmd(day);

      const wantedEvent = ({ topic, scope, q, key }: { topic?: string; scope?: 'topic' | 'lineage' | 'all'; q?: string; key?: string }, { member, topicId }: Caller) => {
        const term = q?.trim().toLowerCase();
        const ids = topic ? new Set(scope ? topics.scopeIds(topic, scope) : [topic]) : undefined;
        return (one: CalendarEvent) =>
          (!member || one.topicId === topicId) &&
          (!ids || (one.topicId !== undefined && ids.has(one.topicId))) &&
          (!key || one.key === key) &&
          (!term || [one.title, one.note, one.ref, one.source, one.key, one.topicId && topics.get(one.topicId)?.title]
            .some((word) => word && word.toLowerCase().includes(term)));
      };

      const remindSchema = {
        type: ['object', 'null'] as const,
        description: '提醒设置；省略或传 null 表示不提醒（纯日程占位）',
        properties: {
          at: { type: ['number', 'string'] as const, description: '提醒时间，毫秒时间戳或日期时间字符串' },
          beforeMinutes: { type: 'number' as const, description: '提前多少分钟提醒（0 为开始时；全天事项按开始日 09:00 算）' },
          targets: { type: 'array' as const, items: { type: 'string' as const, member: true as const }, description: '主题提醒的收件人（@ 名或成员编号，仅归属主题的事项可用）' },
          content: { type: 'string' as const, description: '自定义提醒文案（选填）' },
        },
        additionalProperties: false,
      } satisfies Schema;
      const eventFields = {
        title: { type: 'string', minLength: 1, description: '日程事项标题' },
        note: { type: 'string', description: '备注说明（选填）' },
        allDay: { type: 'boolean', description: '是否为全天/按日期范围的事项（传入 startDate 时默认为 true）' },
        startDate: { type: 'string', description: '全天事项开始日期，格式 YYYY-MM-DD' },
        endDate: { type: 'string', description: '全天事项结束日期（含当日），格式 YYYY-MM-DD，省略时与 startDate 相同' },
        start: { type: ['number', 'string'], description: '精确时间段开始时刻，毫秒时间戳或日期时间字符串' },
        end: { type: ['number', 'string'], description: '精确时间段结束时刻，省略时与 start 相同' },
        topicId: { type: ['string', 'null'], description: '归属主题，null 表示全局事项' },
        ref: { type: 'string', description: '点击直达的平台地址（如 chat-<topicId>?tab=<viewId>）或网页链接' },
        key: { type: 'string', minLength: 1, description: '可选幂等键（插件/应用按 key 同步同一事项，重复创建时自动覆盖更新）' },
        source: { type: 'string', description: '可选来源标识（如插件名 travel）' },
        remind: remindSchema,
      } satisfies Record<string, Schema>;

      const foundEvent = (id: string) => {
        const event = events.find((one) => one.id === id);
        if (!event) throw new HttpError(404, '没有这项日程事项');
        return event;
      };
      const eventSpanOf = (event: CalendarEvent): EventSpan => event.allDay
        ? { allDay: true, startDate: event.startDate!, endDate: event.endDate! }
        : { allDay: false, start: event.start!, end: event.end! };
      const eventSpanChanged = (previous: CalendarEvent | undefined, next: EventSpan): boolean =>
        previous !== undefined && JSON.stringify(next) !== JSON.stringify(eventSpanOf(previous));
      const stripGlobalTargets = (remind: EventReminder, topicId: string | undefined): EventReminder => {
        if (topicId === undefined && remind.targets?.length) {
          const { targets: _drop, ...rest } = remind;
          return rest;
        }
        return remind;
      };
      const normalizeEventRemind = (
        raw: EventReminderInput | null | undefined,
        span: EventSpan,
        topicId: string | undefined,
        now: number,
        existing?: EventReminder,
        spanChanged = false,
      ): EventReminder | undefined => {
        if (raw === null) return undefined;
        if (raw === undefined) {
          if (!existing) return undefined;
          if (spanChanged && existing.beforeMinutes !== undefined) {
            const shifted = readEventReminder({
              beforeMinutes: existing.beforeMinutes,
              targets: topicId !== undefined ? existing.targets : undefined,
              content: existing.content,
            }, span, now, { allowPast: true })!;
            if (shifted.at === existing.at) return stripGlobalTargets(existing, topicId);
            if (shifted.at <= now) throw new ArgsError('提醒时间已经过了，请调整提醒时间或关闭提醒');
            return shifted;
          }
          return stripGlobalTargets(existing, topicId);
        }
        const parsed = readEventReminder(raw, span, now, { allowPast: true });
        if (!parsed) return undefined;
        if (parsed.targets?.length) {
          if (topicId === undefined) throw new ArgsError('全局日程提醒不支持指定主题收件人');
          parsed.targets = resolveRemindTargets(parsed.targets, topicId);
          a2a.checkTargets(topicId, parsed.targets);
        }
        if (existing?.sentAt !== undefined && parsed.at === existing.at) {
          return { ...parsed, sentAt: existing.sentAt, ...(existing.open ? { open: existing.open } : {}) };
        }
        if (parsed.at <= now) throw new ArgsError('提醒时间已经过了，请调整提醒时间或关闭提醒');
        return parsed;
      };
      const mergeEventSpan = (
        previous: CalendarEvent,
        patch: { allDay?: boolean; startDate?: string; endDate?: string; start?: number | string; end?: number | string },
      ): { span: EventSpan; changed: boolean } => {
        const touched = patch.allDay !== undefined || patch.startDate !== undefined || patch.endDate !== undefined
          || patch.start !== undefined || patch.end !== undefined;
        const prevSpan = eventSpanOf(previous);
        if (!touched) return { span: prevSpan, changed: false };
        const nextAllDay = patch.allDay ?? (patch.startDate !== undefined || patch.endDate !== undefined ? true
          : patch.start !== undefined || patch.end !== undefined ? false : previous.allDay);
        const span = nextAllDay === previous.allDay
          ? (nextAllDay
            ? readEventSpan({ allDay: true, startDate: patch.startDate ?? previous.startDate, endDate: patch.endDate ?? previous.endDate, start: patch.start, end: patch.end })
            : readEventSpan({ allDay: false, start: patch.start ?? previous.start, end: patch.end ?? previous.end, startDate: patch.startDate, endDate: patch.endDate }))
          : readEventSpan({ allDay: nextAllDay, startDate: patch.startDate, endDate: patch.endDate, start: patch.start, end: patch.end });
        return { span, changed: eventSpanChanged(previous, span) };
      };
      /** Whose an event is once changed. */
      const reminderBy = (remind: unknown, member: Caller['member'], event: CalendarEvent) => remind ? changedBy(member, event) : event.by;
      const eventSpanFields = (span: EventSpan) => span.allDay
        ? { allDay: true as const, startDate: span.startDate, endDate: span.endDate }
        : { allDay: false as const, start: span.start, end: span.end };

      ctx.effect(entry.op({
        name: 'schedule.events', about: '列出通用日程事项，支持按日期范围、主题范围、关键词或幂等键筛选。',
        input: object({
          from: { type: 'string', description: '起始日期 YYYY-MM-DD（含）' },
          to: { type: 'string', description: '结束日期 YYYY-MM-DD（含）' },
          key: { type: 'string', description: '按幂等键精确查找' },
          ...search,
        }),
        output: array(eventOutput),
        http: ['GET', '/api/schedule/events'], topic: 'topic', agent: true,
        run({ from, to, key, topic, scope, q }, caller) {
          const keep = wantedEvent({ topic, scope, q, key }, caller);
          let range: { fromYmd: string; toYmd: string; start: number; end: number } | undefined;
          if (from !== undefined || to !== undefined) {
            const first = parseYmd(from ?? to!);
            const last = parseYmd(to ?? from!);
            if (last < first) throw new ArgsError('结束日期不能早于开始日期');
            range = { fromYmd: formatYmd(first), toYmd: formatYmd(last), start: first.getTime(), end: after(last).getTime() };
          }
          return events
            .filter((event) => keep(event) && (!range || eventOverlapsRange(event, range.fromYmd, range.toYmd, range.start, range.end)))
            .sort((a, b) => eventSortKey(a) - eventSortKey(b))
            .map(eventView);
        },
      }));

      ctx.effect(entry.op({
        name: 'schedule.event_create', about: '新建通用日程事项（单日/跨多日或时间段），可选提醒；传入 key 时按 key 幂等更新。成员可在当前主题直接写入。',
        input: object(eventFields, ['title']),
        output: eventOutput,
        http: ['POST', '/api/schedule/events'], agent: true, topic: 'topicId', reach: 'own',
        targets: ({ key, topicId }) => {
          const existing = key ? events.find((one) => one.key === key) : undefined;
          const ids = new Set<string>();
          if (existing?.topicId) ids.add(existing.topicId);
          if (typeof topicId === 'string') ids.add(topicId);
          return [...ids];
        },
        validate(args, { member, approved }) {
          const title = args.title.trim();
          if (!title) throw new ArgsError('请填写日程事项标题');
          const span = readEventSpan(args);
          const topicId = args.topicId ?? undefined;
          if (topicId !== undefined) topicFor(topicId);
          const existing = args.key ? events.find((one) => one.key === args.key) : undefined;
          if (member) {
            if (!topicId) throw new ArgsError('成员创建的日程事项必须归属一个主题（不能为全局事项）');
            if (!a2a.worksIn(topicId, member.id)) throw new ArgsError('你不在该主题的成员里，不能为该主题创建日程事项');
            if (existing && !approved && existing.by !== member.id && ordinary(member)) {
              throw new HttpError(403, '该 key 对应的日程事项不是你创建的，不能直接覆盖');
            }
          }
          const remind = normalizeEventRemind(
            args.remind as EventReminderInput | null | undefined,
            span,
            topicId,
            Date.now(),
            existing?.remind,
            eventSpanChanged(existing, span),
          );
          if (member && args.remind && remind) addressees(member.id, topicId!, { content: remind.content || title, targets: remind.targets });
        },
        approval(args) {
          const span = readEventSpan(args);
          return {
            title: '写入日程事项',
            target: `${args.title.trim()}（${describeEventSpan({ ...eventSpanFields(span), id: '', title: '', by: '', createdAt: 0, updatedAt: 0 })}）${topicLabel(args.topicId)}`,
            impact: args.remind ? '写入日程事项并开启到期提醒' : '写入日程占位事项（不提醒）',
          };
        },
        run(args, { member }) {
          const now = Date.now();
          const title = args.title.trim();
          const span = readEventSpan(args);
          const topicId = args.topicId ?? undefined;
          if (topicId !== undefined) topicFor(topicId);
          const existing = args.key ? events.find((one) => one.key === args.key) : undefined;
          const remind = normalizeEventRemind(
            args.remind as EventReminderInput | null | undefined,
            span,
            topicId,
            now,
            existing?.remind,
            eventSpanChanged(existing, span),
          );
          const note = args.note?.trim() || undefined;
          const ref = args.ref?.trim() || undefined;
          const source = args.source?.trim() || undefined;
          if (existing) {
            const updated: CalendarEvent = {
              id: existing.id,
              title,
              ...(note ? { note } : {}),
              ...eventSpanFields(span),
              ...(topicId !== undefined ? { topicId } : {}),
              ...(ref ? { ref } : {}),
              ...(existing.key ? { key: existing.key } : {}),
              ...(source ?? existing.source ? { source: source ?? existing.source } : {}),
              by: reminderBy(args.remind, member, existing),
              ...(remind ? { remind } : {}),
              createdAt: existing.createdAt,
              updatedAt: now,
            };
            events[events.indexOf(existing)] = updated;
            heldEvents.delete(updated.id);
            if (!remind || remind.sentAt === undefined) notices.removeKey('schedule:event:' + updated.id);
            eventsChanged();
            return eventView(updated);
          }
          const by = member?.id ?? (source ? `plugin:${source}` : OWNER_ID);
          const created: CalendarEvent = {
            id: newId('evt'),
            title,
            ...(note ? { note } : {}),
            ...eventSpanFields(span),
            ...(topicId !== undefined ? { topicId } : {}),
            ...(ref ? { ref } : {}),
            ...(args.key ? { key: args.key } : {}),
            ...(source ? { source } : {}),
            by,
            ...(remind ? { remind } : {}),
            createdAt: now,
            updatedAt: now,
          };
          events.push(created);
          eventsChanged();
          return eventView(created);
        },
      }));

      ctx.effect(entry.op({
        name: 'schedule.event_update', about: '增量修改一项通用日程事项的标题、时间范围、提醒或关联地址（省略的字段保留原值，remind/topicId 传 null 清除，空更新直接返回原记录）。',
        input: object({
          id: { type: 'string' },
          ...eventFields,
          remind: { ...remindSchema, description: '提醒设置；省略保留原值，传 null 清除提醒' },
        }, ['id']),
        output: eventOutput,
        http: ['PATCH', '/api/schedule/events/:id'], agent: true, reach: 'own',
        targets: ({ id, topicId }) => {
          const previous = events.find((one) => one.id === id);
          const ids = new Set<string>();
          if (previous?.topicId) ids.add(previous.topicId);
          if (typeof topicId === 'string') ids.add(topicId);
          return [...ids];
        },
        validate(args, { member, approved }) {
          const previous = foundEvent(args.id);
          if (args.title !== undefined && !args.title.trim()) throw new ArgsError('日程事项标题不能为空');
          if (member) {
            if (!approved && previous.by !== member.id && ordinary(member)) {
              throw new HttpError(403, '这个日程事项不是你创建的，不能修改');
            }
            if (args.topicId === null) throw new ArgsError('成员不能将日程事项改为全局事项');
          }
          const nextTopicId = args.topicId === undefined ? previous.topicId : args.topicId ?? undefined;
          if (nextTopicId !== undefined) {
            topicFor(nextTopicId);
            if (member && !a2a.worksIn(nextTopicId, member.id)) throw new ArgsError('你不在该主题的成员里，不能把日程事项放到该主题');
          }
          if (args.key !== undefined && args.key !== previous.key && events.some((one) => one.key === args.key)) {
            throw new HttpError(409, `幂等键 ${args.key} 已被其他日程事项使用`);
          }
          const { span, changed: spanChanged } = mergeEventSpan(previous, args);
          const remind = normalizeEventRemind(args.remind as EventReminderInput | null | undefined, span, nextTopicId, Date.now(), previous.remind, spanChanged);
          if (member && args.remind && remind && nextTopicId) addressees(member.id, nextTopicId, { content: remind.content || previous.title, targets: remind.targets });
        },
        approval(args) {
          const previous = events.find((one) => one.id === args.id);
          const label = args.title?.trim() || previous?.title || args.id;
          const nextTopicId = args.topicId === undefined ? previous?.topicId : args.topicId ?? undefined;
          return {
            title: '修改日程事项',
            target: `${label}（${args.id}）${topicLabel(nextTopicId)}`,
            impact: '更新跨主题日程事项',
          };
        },
        run(args, { member }) {
          const now = Date.now();
          const previous = foundEvent(args.id);
          if ((Object.keys(eventFields) as (keyof typeof eventFields)[]).every((key) => args[key] === undefined)) {
            return eventView(previous);
          }
          const title = args.title !== undefined ? args.title.trim() : previous.title;
          const nextTopicId = args.topicId === undefined ? previous.topicId : args.topicId ?? undefined;
          if (nextTopicId !== undefined) topicFor(nextTopicId);
          const { span, changed: spanChanged } = mergeEventSpan(previous, args);
          const remind = normalizeEventRemind(args.remind as EventReminderInput | null | undefined, span, nextTopicId, now, previous.remind, spanChanged);
          const note = args.note === undefined ? previous.note : (args.note.trim() || undefined);
          const ref = args.ref === undefined ? previous.ref : (args.ref.trim() || undefined);
          const source = args.source === undefined ? previous.source : (args.source.trim() || undefined);
          const key = args.key === undefined ? previous.key : args.key;
          const updated: CalendarEvent = {
            id: previous.id,
            title,
            ...(note ? { note } : {}),
            ...eventSpanFields(span),
            ...(nextTopicId !== undefined ? { topicId: nextTopicId } : {}),
            ...(ref ? { ref } : {}),
            ...(key ? { key } : {}),
            ...(source ? { source } : {}),
            by: reminderBy(args.remind, member, previous),
            ...(remind ? { remind } : {}),
            createdAt: previous.createdAt,
            updatedAt: now,
          };
          events[events.indexOf(previous)] = updated;
          heldEvents.delete(updated.id);
          if (!remind || remind.sentAt === undefined) notices.removeKey('schedule:event:' + updated.id);
          eventsChanged();
          return eventView(updated);
        },
      }));

      const removable = ({ id, key }: { id?: string; key?: string }) => {
        if (!id && !key) throw new ArgsError('请提供日程事项 id 或 key');
        const event = id ? events.find((one) => one.id === id) : events.find((one) => one.key === key);
        if (!event) throw new HttpError(404, '没有这项日程事项');
        return event;
      };
      ctx.effect(entry.op({
        name: 'schedule.event_remove', about: '按编号或幂等键删除日程事项。成员只能删除自己在当前主题创建的事项。',
        input: object({ id: { type: 'string', description: '日程事项编号' }, key: { type: 'string', description: '按幂等键删除（用于插件/成员同步撤销）' } }),
        http: ['DELETE', '/api/schedule/events/:id'], agent: true, reach: 'any',
        targets: (args) => [removable(args).topicId ?? []].flat(),
        run(args, { member, topicId }) {
          const event = removable(args);
          if (member) {
            if (event.topicId !== topicId) throw new HttpError(403, '只能删除当前主题的日程事项');
            if (event.by !== member.id && ordinary(member)) throw new HttpError(403, '这个日程事项不是你创建的');
          }
          events = events.filter((one) => one !== event);
          heldEvents.delete(event.id);
          notices.removeKey('schedule:event:' + event.id);
          eventsChanged();
        },
        text: () => '已删除。',
      }));

      const due = (start: number, end: number, keep: (task: Task) => boolean) => {
        const out: (Operation & { at: number; taskId: string; rule: string })[] = [];
        for (const task of tasks) {
          if (!visible(task) || !task.enabled || task.next >= end || !keep(task)) continue;
          const times = between(task.when, Math.max(start, task.next), end);
          if (!times.length) continue;
          const op = operation(task);
          const rule = describe(task.when);
          for (const at of times) out.push({ ...op, at, taskId: task.id, rule });
        }
        return out.sort((a, b) => a.at - b.at);
      };
      const ranIn = (start: number, end: number, keep: (run: Run) => boolean) => {
        const out: Run[] = [];
        for (const run of runs.values()) {
          if (!running.has(run.id) && run.at >= start && run.at < end && keep(run)) out.push(run);
        }
        return out;
      };
      const eventsIn = (ymd: string, start: number, end: number, keep: (event: CalendarEvent) => boolean) =>
        events.filter((event) => keep(event) && eventCoversDay(event, ymd, start, end))
          .sort((a, b) => Number(b.allDay) - Number(a.allDay) || eventSortKey(a) - eventSortKey(b));
      ctx.effect(entry.op({
        name: 'schedule.day', about: '查看某一天的日程事项、已执行和等待执行的任务。date 用 YYYY-MM-DD。',
        input: object({ date: { type: 'string' }, ...search }, ['date']),
        output: object({
          date: text, events: array(eventOutput), ran: array(runOutput), more: number,
          due: array(object({ ...operationOutput, at: number, taskId: text, rule: text }, ['at', 'taskId', 'rule', 'by'])),
        }, ['date', 'events', 'ran', 'due', 'more']),
        http: ['GET', '/api/schedule/day'], topic: 'topic', agent: true,
        async run(args, caller) {
          return caller.member ? readDay(args, caller) : (await dayViews.read(queryScope(args)))[0];
        },
      }));
      function readDay({ date, topic, scope, q }: Search & { date: string }, caller: Pick<Caller, 'member' | 'topicId'>) {
          const day = dayOf(date);
          const ymd = name(day);
          const [start, end] = [day.getTime(), after(day).getTime()];
          const keep = wanted({ topic, scope, q }, caller);
          const keepEvent = wantedEvent({ topic, scope, q }, caller);
          const todo = due(start, end, keep);
          const taskRefs = visibleTaskRefs();
          return {
            date: ymd,
            events: eventsIn(ymd, start, end, keepEvent).map(eventView),
            ran: ranIn(start, end, keep).map((run) => runView(run, taskRefs)),
            due: todo.slice(0, MOST_DUE),
            more: Math.max(0, todo.length - MOST_DUE),
          };
      }
      /* One day's view is a list of that day alone, keyed by its date. */
      const dayViews = push.scoped('schedule.day', { list: (scope) => [readDay(scopeArgs(scope) as Search & { date: string }, owner)] });
      views.push(dayViews);
      ctx.effect(entry.op({
        name: 'schedule.days', about: '查看一段日期内每天还会执行的已启用任务数（同一任务一天只算一次）与覆盖的日程事项数。从 from 到 to，两端都包含，日期用 YYYY-MM-DD。',
        input: object({ from: { type: 'string' }, to: { type: 'string' }, ...search }, ['from', 'to']),
        output: array(object({
          date: text, tasks: number, events: number, span: { type: 'string', enum: ['start', 'mid', 'end', 'single'] },
        }, ['date', 'tasks'])),
        http: ['GET', '/api/schedule/days'], topic: 'topic', agent: true,
        run(args, caller) {
          return caller.member ? readDays(args, caller) : daysViews.read(queryScope(args));
        },
      }));
      function readDays({ from, to, topic, scope, q }: Search & { from: string; to: string }, caller: Pick<Caller, 'member' | 'topicId'>) {
          const first = dayOf(from);
          const last = dayOf(to);
          if (last < first || after(first, 62) < last) throw new HttpError(400, '一次最多看 62 天');
          const keep = wanted({ topic, scope, q }, caller);
          const keepEvent = wantedEvent({ topic, scope, q }, caller);
          const activeTasks = tasks.filter((task) => visible(task) && task.enabled && keep(task));
          const out = [];
          for (let day = first; day <= last; day = after(day)) {
            const ymd = name(day);
            const [start, end] = [day.getTime(), after(day).getTime()];
            const dayEvents = eventsIn(ymd, start, end, keepEvent);
            const span = combineDaySpan(dayEvents.map((event) => eventSpanPosition(event, ymd)));
            let taskCount = 0;
            for (const task of activeTasks) {
              const begin = Math.max(start, task.next);
              if (begin >= end) continue;
              const at = nextAfter(task.when, begin - 1);
              if (at !== null && at < end) taskCount++;
            }
            out.push({
              date: ymd,
              tasks: taskCount,
              ...(dayEvents.length ? { events: dayEvents.length, ...(span ? { span } : {}) } : {}),
            });
          }
          return out;
      }
      const daysViews = push.scoped('schedule.days', { list: (scope) => readDays(scopeArgs(scope) as Search & { from: string; to: string }, owner) });
      views.push(daysViews);

      const schedule: Services['schedule'] = {
        register({ key, when, op, args, about, ref }, by) {
          const binding = { op, args, about, ref };
          const previous = tasks.find((task) => task.key === key);
          activeKeys.add(key);
          if (previous) {
            Object.assign(previous, binding);
            changed();
          } else {
            const now = Date.now();
            add({ ...binding, key, when: readWhen(when, now), by }, now);
          }
          return () => { activeKeys.delete(key); arm(); publish(); };
        },
      };
      ctx.provide('schedule', schedule);
      purgeExpiredRuns();
      ctx.on('config.changed', ({ scope, key }) => { if (scope === 'plugin:schedule' && key === 'runKeepDays') purgeExpiredRuns(); });
      const sweep = setInterval(() => purgeExpiredRuns(), 15 * 60_000).unref();
      ctx.effect(() => {
        lifetime.abort();
        cancelSettle(settle);
        disarm?.();
        clearInterval(sweep);
        running.clear();
        reminding.clear();
      });
      arm();
    },
  };
}

export default schedulePlugin;
