import { existsSync } from 'node:fs';
import { join } from 'node:path';
import {
  address, addressLink, cleanExternalText, elsewhere, errorText, HttpError, log, messageGist, newId, object, OWNER_ID, Phase, readJson, startChild, visibleInTurn, writeDocuments,
} from 'hostlet/sdk';
import type { Background, Events, ExternalPluginContext, Home, Job, JobStart, Lang, Message, Part, Plugin, SystemTopicRecord } from 'hostlet/sdk';
import { JobHistory, type JobRecord } from './history.ts';
import { MAX_READY_SECONDS, serviceReadiness, watchReadiness, type ReadinessInput } from './readiness.ts';
import { assertExternalWatchCommand } from './watch-guard.ts';

interface CheckSettings {
  checkEvery: number;
  timeout: number;
}

interface OpenJob {
  jobId: string;
  topicId: string;
  checkTaskId?: string;
}

type Completion = Pick<Events['background.finished'], 'code' | 'signal' | 'stopped' | 'error'> & { timedOut?: true };
type JobMode = { service: true; watch?: undefined } | (CheckSettings & { watch?: true; service?: undefined });
type JobMetadata = Pick<JobRecord, 'checkTaskId' | 'messageId' | 'startedBy' | 'originMessageId' | 'visibility' | 'readyTimeout' | 'readyAt'>;
type LiveJob = Job & JobMode & JobMetadata & { timedOut?: true; cancelReadiness?: () => void; timer?: NodeJS.Timeout; deadline?: NodeJS.Timeout };
type StartInput = Parameters<Background['start']>[0] & Partial<CheckSettings> & ReadinessInput & {
  service?: boolean;
  watch?: boolean;
  startedBy?: string;
  originMessageId?: string;
  visibility?: Message['visibility'];
  topicRecords?: readonly Pick<SystemTopicRecord, 'name' | 'owner'>[];
};

const RESTARTED = '宿主重启，命令中断';
const MINUTE = 60_000;
const historyFile = (dir: string) => join(dir, 'background.jsonl');
const isStarting = (job: JobMetadata) => job.readyTimeout !== undefined && job.readyAt === undefined;
const resultStatus = ({ code, stopped, timedOut, service }: Pick<JobRecord, 'code' | 'stopped' | 'timedOut' | 'service'>) =>
  timedOut ? 'failed' : stopped ? 'canceled' : !service && code === 0 ? 'completed' : 'failed';

function completionStatus(job: JobRecord, { code, signal, error, stopped, timedOut }: Completion, seconds: number) {
  const status = (title: string, detail?: string) => `${title}（${detail ? detail + '，' : ''}用时 ${seconds} 秒）`;
  if (error === RESTARTED) {
    const title = !job.service ? '后台任务中断' : isStarting(job) ? '服务启动中断' : '服务已停止';
    return status(title, '宿主重启');
  }
  if (job.watch) {
    if (error) return status('外部等待失败', error);
    if (timedOut) return status('外部等待超时', `已达等待上限 ${job.timeout} 分钟`);
    if (stopped) return status('外部等待已停止');
    return status('外部等待结束', `探测退出码 ${code}`);
  }
  const reason = error ?? (code === null ? `信号 ${signal}` : `退出码 ${code}`);
  if (job.service) {
    if (timedOut) return status('服务启动超时', `就绪期限 ${job.readyTimeout} 秒，${reason}`);
    if (stopped) return status('服务已停止', reason);
    return status(isStarting(job) ? '服务启动失败' : '服务意外退出', reason);
  }
  return status(timedOut ? '后台任务超时' : stopped ? '后台任务被停止' : '后台任务结束', reason);
}

function commandSummary(command: string): string {
  const compact = command.replace(/\s+/g, ' ').trim();
  return compact.slice(0, 60).replaceAll('`', '｀') + (compact.length > 60 ? '…' : '');
}

function fencedBlock(text: string): string {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const first = lines.findIndex((line) => line.trim());
  const last = lines.findLastIndex((line) => line.trim());
  const body = lines.slice(first, last + 1).join('\n');
  let maxRun = 2;
  for (const [run] of body.matchAll(/`+/g)) maxRun = Math.max(maxRun, run.length);
  const fence = '`'.repeat(maxRun + 1);
  return `${fence}\n${body}\n${fence}`;
}

function commandLine(status: string, command: string): string {
  return /[\r\n`]/.test(command) ? `${status}：\n${fencedBlock(command)}` : `${status}：\`${command}\``;
}

const checkMinutes = ({ checkEvery, timeout }: CheckSettings) => Math.max(1, Math.min(checkEvery, timeout || checkEvery));

/** The tool group that carries job_start. Another group may register a tool of the same name. */
const JOB_SERVER = 'hostlet';

export default function backgroundPlugin(home: Home, ext: ExternalPluginContext): Plugin {
  return {
    name: 'background',
    title: '后台任务',
    about: '成员用它启动耗时命令，命令由宿主管，结束时在主题里叫醒它。',
    group: '给成员的工具',
    icon: 'bolt',
    async start(ctx) {
      ctx.when('works', (works) => works.registerTopicRecords({ name: 'background.jsonl', about: '主题后台任务与托管服务记录' }));
      // Every client may have background tools of its own; what they start belongs to that client, not to the topic.
      const backgroundSessionHint = (lang: Lang) => lang === 'en'
        ? '- Run long commands with job_start; the topic is told when they end. Background tasks of your client itself may be ended by a restart, and their results do not come back to the topic.'
        : '- 耗时命令用 job_start，结束后会通知主题。客户端自带的后台任务重启可能中断，结果也不会回到主题。';
      const currentLang = (): Lang => (ctx.runtime.has('i18n') ? ctx.get('i18n').lang() : 'zh');
      // Only when the member can actually call job_start here: the tool group may be switched off for this topic or above it.
      const jobStartHere = (topicId: string) => ctx.when('tools')?.available(topicId, JOB_SERVER, 'job_start');
      ctx.use({
        phase: Phase.SESSION_INIT,
        order: -10,
        handle(sessionCtx) {
          if (!jobStartHere(sessionCtx.topicId)) return;
          sessionCtx.systemPrompt.append(backgroundSessionHint(sessionCtx.lang));
        },
        get: () => ({
          title: '耗时命令走 job_start，客户端自带的后台任务结果不回主题',
          when: '每段会话开头',
          content: backgroundSessionHint(currentLang()),
        }),
      });
      ctx.effect(ext.config.declare([
        {
          key: 'checkEvery', kind: 'number',
          label: { default: '状态检查间隔',
            translations: { en: 'Status check interval' } },
          description: { default: '每隔多少秒检查一次后台命令的运行状态。',
            translations: { en: 'How often to check whether background commands are still running.' } },
          default: 30, minimum: 1, unit: 'seconds', integer: true, presets: [10, 30, 60, 120, 300],
        },
        {
          key: 'timeout', kind: 'number',
          label: { default: '后台任务超时',
            translations: { en: 'Background task timeout' } },
          description: { default: '后台命令最多运行多少秒；0 表示不限制。',
            translations: { en: 'Maximum runtime of a background command in seconds; 0 means unlimited.' } },
          default: 240, minimum: 0, unit: 'seconds', integer: true, presets: [0, 60, 120, 240, 600, 1800],
        },
        {
          key: 'historyKeepDays', kind: 'number', default: 30, minimum: 0, unit: 'days', integer: true,
          label: { default: '后台命令历史保留天数', translations: { en: 'Job history retention in days' } },
          description: { default: '清理超过此天数的已结束命令，0 表示不限天数。',
            translations: { en: 'Remove finished jobs older than this many days. Use 0 for no age limit.' } },
        },
        {
          key: 'historyMaxJobs', kind: 'number', default: 500, minimum: 0, unit: 'items', integer: true,
          label: { default: '每个主题保留的历史命令数', translations: { en: 'Finished jobs to keep per topic' } },
          description: { default: '优先保留最近结束的命令，0 表示不限条数。',
            translations: { en: 'Keep the most recently finished jobs. Use 0 for no count limit.' } },
        },
      ]));
      const notifier = ctx.get('members').register(ctx, { name: '后台任务', handle: 'background', icon: 'terminal', color: { primary: '#7762a4' } });
      const topics = ctx.get('topics');
      const messages = ctx.get('messages');
      const members = ctx.get('members');
      const a2a = ctx.get('a2a');
      const entry = ctx.get('entry');
      const push = ctx.get('push');
      ctx.effect(ctx.get('i18n').register('background', {
        zh: { checkEvery: '检查间隔（分钟）', timeout: '超时上限（分钟，0 为不限）' },
        en: { checkEvery: 'Check interval (minutes)', timeout: 'Timeout (minutes, 0 for no limit)' },
      }));
      const jobs = new Map<string, LiveJob>();
      const openFile = home.path('data', 'background', 'open.json');
      const openJobs = new Map(readJson<OpenJob[]>(openFile, []).map((job) => [job.jobId, job]));
      const histories = new Map<string, JobHistory>();
      let scanning: JobHistory | undefined;
      const historyFor = (dir: string) => {
        const file = historyFile(dir);
        let history = histories.get(file);
        if (!history) {
          history = scanning?.file === file ? scanning : new JobHistory(file);
          histories.set(file, history);
        }
        return history;
      };
      const prune = (history: JobHistory) => history.prune(
        Number(ext.config.get('historyKeepDays')), Number(ext.config.get('historyMaxJobs')),
        (id) => openJobs.has(id) || jobs.has(id),
      );
      let active = true, sweepAgain = false;
      const sweep = async () => {
        if (scanning) {
          sweepAgain = true;
          return;
        }
        do {
          sweepAgain = false;
          for (const topic of topics.list()) {
            if (!active) break;
            const file = historyFile(topic.dir);
            if (!existsSync(file)) continue;
            // Cold topics only occupy memory for the duration of their sweep. A concurrent request adopts the same log.
            scanning = histories.get(file) ?? new JobHistory(file);
            try {
              const history = await scanning.load();
              if (active && topics.get(topic.id)?.deletedAt === null) {
                const removed = prune(history);
                if (removed.length) pushedJobs.remove(topic.id, removed);
              }
            } catch (error) {
              log('background', `could not prune history for ${topic.id}`, error);
            } finally {
              scanning = undefined;
            }
          }
        } while (active && sweepAgain);
      };
      const saveOpen = () => writeDocuments(home, [{ path: openFile, value: [...openJobs.values()] }]);
      const hasOp = (name: string) => entry.ops().ops.some((op) => op.name === name);
      const visibleMessage = (topicId: string, messageId?: string) => {
        if (!messageId) return false;
        if (a2a.live(topicId).some((turn) => turn.messageId === messageId)) return true;
        const message = messages.get(messageId, { includeDeleted: true });
        return message?.topicId === topicId && message.deletedAt === undefined;
      };
      const floorExcerpt = (message?: Message) => {
        const clean = message ? messageGist(message).replace(/\s+/g, ' ') : '';
        const chars = [...clean];
        return chars.length > 16 ? `${chars.slice(0, 16).join('')}…` : clean || '原楼';
      };
      const sourceFloorParts = (topicId: string, fromThread?: string): Part[] => {
        if (!fromThread) return [];
        const head = messages.stored(fromThread, { includeDeleted: true });
        if (head?.topicId !== topicId || head.thread !== null) return [];
        return [{
          type: 'reference', dir: 'in', address: address.message(topicId, fromThread),
          title: floorExcerpt(head.deletedAt === undefined ? head : undefined),
        }];
      };
      const jobChatTarget = ({ topicId, startedMessageId, thread, fromThread }: Pick<JobStart, 'topicId' | 'startedMessageId' | 'thread' | 'fromThread'>) =>
        visibleMessage(topicId, startedMessageId) ? startedMessageId
          : visibleMessage(topicId, thread) ? thread
            : visibleMessage(topicId, fromThread) ? fromThread
              : undefined;
      const jobTarget = (job: JobMetadata & JobStart) =>
        job.messageId ? (visibleMessage(job.topicId, job.messageId) ? job.messageId : undefined) : jobChatTarget(job);
      const runningFor = (memberId: string) => [...jobs.values()].filter((job) => !job.stopped && (job.memberId === memberId || job.startedBy === memberId));
      const originsOf = (job: LiveJob) => [job.originMessageId, job.startedMessageId, job.replyTo, job.thread, job.fromThread].filter((id): id is string => !!id);
      const storedOf = (id: string) => messages.stored(id, { includeDeleted: true });
      /** May this member's turn with this visibility be told of the job at all? */
      const tellable = (job: LiveJob, memberId: string, visibility?: Message['visibility']) =>
        [job.visibility, ...[...originsOf(job), ...(job.messageId ? [job.messageId] : [])].map((id) => storedOf(id)?.visibility)]
          .every((scope) => visibleInTurn(scope, memberId, visibility, members.isLocal));
      /** The command in short; undefined when its origin vanished before the job's visibility was kept, so nobody can say who may read it. */
      const commandOf = (job: LiveJob) => {
        const origins = originsOf(job);
        const primary = job.originMessageId ?? job.startedMessageId;
        if (job.visibility === undefined && ((primary && !storedOf(primary)) || (origins.length && !origins.some(storedOf)))) return;
        const command = job.command.replace(/\s+/g, ' ');
        return [...command].length > 80 ? `${[...command].slice(0, 80).join('')}…` : command;
      };
      ctx.effect(ctx.get('instances').registerWork((memberId) => runningFor(memberId).filter((job) => tellable(job, memberId, [memberId])).map((job) => {
        const label = tellable(job, memberId) ? commandOf(job) : undefined;
        const target = jobTarget(job);
        return {
          id: job.id, topicId: job.topicId, kind: job.service ? 'service' : job.watch ? 'watch' : 'command', startedAt: job.startedAt,
          ...(label === undefined ? {} : { about: label }),
          address: target ? address.message(job.topicId, target) : address.topic(job.topicId),
        };
      })));
      const runningView = ({ child, output: _output, stopped: _stopped, cancelReadiness: _cancel, timer: _timer, deadline: _deadline, ...record }: LiveJob) => {
        const target = jobTarget(record);
        return {
          ...record, status: isStarting(record) ? 'starting' : 'running', runningFor: `${Math.round((Date.now() - record.startedAt) / 1000)}s`,
          ...(child?.pid !== undefined ? { pid: child.pid } : {}),
          ...(record.messageId && !target ? { messageDeleted: true } : {}),
          ...(target ? { address: address.message(record.topicId, target) } : {}),
        };
      };
      ctx.use({
        phase: Phase.TOPIC_CONTEXT,
        order: 20,
        handle(topicCtx) {
          const { topicId, member, opening, visibility } = topicCtx;
          if (!opening || !member) return;
          const lines = runningFor(member.id).filter((job) => job.topicId === topicId)
            .flatMap((job) => {
              if (!tellable(job, member.id, visibility)) return [];
              const label = commandOf(job) ?? '后台任务';
              const target = jobTarget(job);
              const minutes = Math.max(1, Math.round((Date.now() - job.startedAt) / 60_000));
              return [`- ${label}（${job.id}，已跑 ${minutes} 分钟${job.memberId !== member.id ? `，通知 ${members.get(job.memberId)?.name ?? job.memberId}` : ''}）${target ? ` #${address.message(topicId, target)}` : ''}`];
            });
          if (lines.length) {
            topicCtx.appendBlock({ section: 'pickup', title: '在跑的后台任务', lines, more: `用 host_invoke 调 instances.jobs(topic: "${topicId}") 查看` });
          }
        },
        get: () => ({
          title: '② 和我有关的在跑后台任务（我启动的，或通知我的）',
          when: '新会话首轮',
        }),
      });
      const historyView = (record: JobRecord) => {
        if (record.endedAt === undefined) return { ...record, status: 'failed' as const, error: RESTARTED };
        const view = { ...record, status: resultStatus(record), durationMs: record.endedAt - record.startedAt };
        const message = record.messageId ? messages.get(record.messageId, { includeDeleted: true }) : undefined;
        if (message?.topicId !== record.topicId) return view;
        return message.deletedAt !== undefined ? { ...view, messageDeleted: true } : { ...view, address: address.message(record.topicId, message.id) };
      };
      type JobView = ReturnType<typeof runningView> | ReturnType<typeof historyView>;
      /* Background jobs are pushed per topic in GET /api/jobs's row shape: running rows on start/ready/check,
         history rows on completion, and removed ids when history is pruned or the plugin stops. */
      const pushedJobs = push.scoped<JobView>('background', {
        list: (topicId) => [...jobs.values()].filter((job) => job.topicId === topicId)
          .sort((a, b) => b.startedAt - a.startedAt).map(runningView),
      });

      // A running turn may still disappear on NO_REPLY. Its positioned, public input is a stable reference.
      const triggerMessage = (topicId: string, id?: string | null) => {
        const start = id ? messages.get(id) : undefined;
        if (start?.topicId !== topicId) return;
        const source = start.seq !== null && start.status !== 'processing' ? start : start.replyTo && messages.get(start.replyTo);
        if (source && source.topicId === topicId && source.seq !== null && source.status !== 'processing') return source;
      };
      const memberLabel = (id: string) => {
        const member = members.get(id);
        return member?.handle ? `@${member.handle}` : member?.name ?? id;
      };
      const cardText = (job: JobRecord, ...details: string[]) => {
        const who = job.startedBy && memberLabel(job.startedBy);
        const note = job.note?.trim();
        const kind = job.service ? '常驻服务' : job.watch ? '外部等待' : '后台命令';
        return [who && `${who} 触发了${kind}`, note && `备注：${note}`, ...details].filter(Boolean).join('\n\n');
      };
      const reportPosition = (job: JobRecord, original?: Message) => {
        // A surviving card anchors the notice even if its source has moved or been deleted.
        if (original && original.deletedAt === undefined) {
          return original.thread ? { replyTo: original.id } : { fromThread: job.fromThread };
        }
        const source = job.replyTo
          ? triggerMessage(job.topicId, job.replyTo)
          : job.fromThread && !job.thread ? undefined : triggerMessage(job.topicId, original?.replyTo ?? job.originMessageId ?? job.startedMessageId);
        const replyTo = source && (!job.thread || source.thread === job.thread || source.id === job.thread) ? source.id : undefined;
        return { replyTo: replyTo ?? job.thread, quote: !!replyTo && !job.thread, fromThread: job.fromThread };
      };
      const report = (job: JobRecord, status: string, output: string, interrupted = false) => {
        const topic = topics.get(job.topicId);
        const original = job.messageId ? messages.get(job.messageId, { includeDeleted: true }) : undefined;
        const card = original?.deletedAt === undefined ? original : undefined;
        const live = topic?.archivedAt === null && topic.deletedAt === null;
        const tail = output.trim();
        const detail = interrupted
          ? job.service ? '如果还需要此服务，可用原命令再次调用 `job_start`，并传入 `service: true`。' : '命令未自动重跑。'
          : tail ? `输出（末尾部分）：\n${fencedBlock(tail)}` : '没有输出。';
        const fullReport = (summary: string) => cardText(job, commandLine(summary, job.command), detail);
        if (card) {
          // An interruption gets a new channel position. Only that notice wakes the recipient.
          const tell = live && !interrupted && members.canReceive(job.memberId) && a2a.worksIn(job.topicId, job.memberId) ? [job.memberId] : [];
          const parts = card.parts.filter((part) => part.type === 'reference' && part.dir === 'in');
          messages.revise(card.id, { content: cleanExternalText(fullReport(status)), parts, tell });
          if (!interrupted) return card.id;
        }
        if (!live) return card?.id;
        let summary = status;
        if (interrupted) {
          const task = card ? addressLink(address.message(job.topicId, card.id), job.id) : job.id;
          summary = `${memberLabel(job.memberId)} ${status} · ${task}`;
        }
        const sent = a2a.send({
          from: notifier.sender, topicId: job.topicId, targets: [job.memberId], visibility: job.visibility,
          ...reportPosition(job, original), content: card ? summary : fullReport(summary),
        });
        return card?.id ?? sent.message.id;
      };

      const forget = ({ jobId }: OpenJob) => {
        openJobs.delete(jobId);
        saveOpen();
      };
      const removeCheck = async (id: string) => {
        await entry.invoke('schedule.remove', { id }).catch((error) => {
          // The task may have been canceled by the owner or already removed before a restart.
          if (!(error instanceof HttpError) || error.status !== 404) throw error;
        });
      };
      const clearCheck = async (open: OpenJob) => {
        if (open.checkTaskId) {
          if (!hasOp('schedule.remove')) return;
          await removeCheck(open.checkTaskId);
        }
        forget(open);
      };
      type ScheduledTask = { id: string; op?: string; args?: Record<string, unknown> };
      const isOrphanCheck = (task: ScheduledTask, onlyJobId?: string) => {
        if (task.op !== 'instances.job_check') return false;
        const jobId = task.args?.jobId;
        if (typeof jobId !== 'string') return false;
        if (onlyJobId !== undefined && jobId !== onlyJobId) return false;
        return !jobs.has(jobId) && !openJobs.has(jobId);
      };
      const sweepOrphanChecks = async (onlyJobId?: string) => {
        if (!active || !hasOp('schedule.tasks') || !hasOp('schedule.remove')) return;
        let listed: unknown;
        try {
          listed = await entry.invoke('schedule.tasks', {});
        } catch (error) {
          log('background', 'could not list scheduled job checks', error);
          return;
        }
        if (!Array.isArray(listed)) return;
        for (const task of listed as ScheduledTask[]) {
          if (!active) break;
          if (!isOrphanCheck(task, onlyJobId)) continue;
          try {
            await removeCheck(task.id);
          } catch (error) {
            log('background', `could not remove orphan job check ${task.id}`, error);
          }
        }
      };

      const finish = async (open: OpenJob, dir: string, record: JobRecord, result: Completion, output = '') => {
        const endedAt = Date.now();
        const seconds = Math.round((endedAt - record.startedAt) / 1000);
        const { code, signal, stopped, timedOut, error } = result;
        const identity = { jobId: record.id, topicId: record.topicId, memberId: record.memberId };
        const finished: Events['background.finished'] = { ...identity, code, signal, stopped, error };
        try {
          finished.messageId = report(record, completionStatus(record, result, seconds), output, error === RESTARTED);
        } catch (error) {
          finished.error ??= errorText(error);
        }
        const { messageId } = finished;
        try {
          if (existsSync(dir)) {
            const done: JobRecord = {
              ...record, checkTaskId: open.checkTaskId,
              endedAt, code, signal, stopped, timedOut, messageId, error: finished.error,
            };
            historyFor(dir).append(done);
            pushedJobs.upsert(record.topicId, [historyView(done)]);
          } else {
            pushedJobs.remove(record.topicId, [record.id]);
          }
          await clearCheck(open);
          if (existsSync(dir)) {
            const history = await historyFor(dir).load();
            const removed = active ? prune(history) : [];
            if (removed.length) pushedJobs.remove(record.topicId, removed);
          }
        } catch (error) {
          log('background', `could not finalize ${record.id}`, error);
        }
        ctx.runtime.emit('background.finished', finished);
      };

      const settle = async (job: LiveJob, result: Completion) => {
        if (!jobs.delete(job.id)) return;
        clearTimeout(job.timer);
        clearTimeout(job.deadline);
        delete job.timer;
        delete job.deadline;
        const topic = topics.get(job.topicId);
        if (!topic) {
          forget(openJobs.get(job.id) ?? { jobId: job.id, topicId: job.topicId });
          return;
        }
        topics.status.refresh('runningJobs', job.topicId);
        const { child: _child, output, cancelReadiness: _cancel, timer: _timer, deadline: _deadline, ...record } = job;
        await finish(openJobs.get(job.id) ?? { jobId: job.id, topicId: job.topicId }, topic.dir, record, result, output);
      };

      const registerCheck = (job: LiveJob, record: JobRecord, open: OpenJob, history: JobHistory) => {
        if (job.service || !hasOp('schedule.create')) return undefined;
        return entry.invoke('schedule.create', {
          when: { kind: 'every', minutes: checkMinutes(job), from: job.startedAt },
          op: 'instances.job_check', args: { jobId: job.id }, topicId: job.topicId, about: commandSummary(job.command),
        }).then(async (task) => {
          const { id } = task as { id: string };
          if (!jobs.has(job.id)) {
            await removeCheck(id);
            return undefined;
          }
          open.checkTaskId = job.checkTaskId = id;
          saveOpen();
          history.append({ ...record, checkTaskId: id });
          return undefined;
        }).catch((error) => `检查登记失败：${errorText(error)}`);
      };
      const later = (at: number, run: () => void, keep: (timer: NodeJS.Timeout) => void) => {
        const delay = at - Date.now();
        const timer = setTimeout(delay > 0x7fff_ffff ? () => later(at, run, keep) : run,
          Math.max(0, Math.min(delay, 0x7fff_ffff))).unref();
        keep(timer);
      };
      const arm = (job: LiveJob) => {
        if (!job.watch || job.stopped || jobs.get(job.id) !== job) return;
        clearTimeout(job.timer);
        const interval = checkMinutes(job) * MINUTE;
        const now = Date.now();
        const target = job.startedAt + (Math.floor((now - job.startedAt) / interval) + 1) * interval;
        later(target, () => {
          delete job.timer;
          checkJob(job);
        }, (timer) => { job.timer = timer; });
      };
      const armDeadline = (job: LiveJob) => {
        if (!job.watch || job.timeout <= 0 || job.stopped || jobs.get(job.id) !== job) return;
        clearTimeout(job.deadline);
        later(job.startedAt + job.timeout * MINUTE, () => {
          delete job.deadline;
          if (jobs.get(job.id) !== job || job.stopped) return;
          job.timedOut = true;
          job.child?.kill(true);
          void settle(job, { code: null, signal: null, stopped: false, timedOut: true });
        }, (timer) => { job.deadline = timer; });
      };

      const probe = (job: LiveJob) => {
        if (!job.watch || job.child || job.stopped) return;
        const topic = topics.get(job.topicId);
        if (!topic) return;
        job.output = '';
        let child: NonNullable<Job['child']>;
        try {
          child = startChild(job.command, [], {
            cwd: topic.dir,
            shell: true,
            onLine() {},
          });
        } catch (error) {
          job.output = errorText(error).slice(-6000);
          arm(job);
          return;
        }
        job.child = child;
        const append = (chunk: string) => {
          if (job.child === child) job.output = (job.output + chunk).slice(-6000);
        };
        child.proc.stdout!.on('data', append);
        child.proc.stderr!.on('data', append);
        let killed = false;
        const minutes = checkMinutes(job);
        let limit: NodeJS.Timeout | undefined;
        later(Date.now() + minutes * MINUTE, () => {
          if (jobs.get(job.id) !== job || job.child !== child) return;
          killed = true;
          job.output = `${job.output}（探测超过 ${minutes} 分钟未结束，已终止）\n`.slice(-6000);
          child.kill(true);
        }, (timer) => { limit = timer; });
        void child.exited.then(({ code }) => {
          clearTimeout(limit);
          if (job.child === child) delete job.child;
          if (jobs.get(job.id) !== job || job.stopped) return;
          const expired = job.timeout > 0 && Date.now() - job.startedAt >= job.timeout * MINUTE;
          if (!killed && code === 0 && !expired) void settle(job, { code: 0, signal: null, stopped: false });
          else arm(job);
        });
      };

      const checkJob = (job: LiveJob) => {
        if (job.service || job.stopped) return;
        const elapsed = Date.now() - job.startedAt;
        if (job.timeout > 0 && elapsed >= job.timeout * MINUTE) {
          job.timedOut = true;
          if (job.watch) {
            job.child?.kill(true);
            void settle(job, { code: null, signal: null, stopped: false, timedOut: true });
          } else {
            stop(job);
          }
          return;
        }
        if (job.watch) probe(job);
        else pushedJobs.upsert(job.topicId, [runningView(job)]);
      };

      const reconcile = async (open: OpenJob) => {
        if (jobs.has(open.jobId)) return;
        const topic = topics.get(open.topicId);
        if (!topic) {
          forget(open);
          return;
        }
        const journal = await historyFor(topic.dir).load();
        const record = journal.get(open.jobId);
        if (!record || record.endedAt !== undefined) {
          await clearCheck(open);
          return;
        }
        if (!record.watch) {
          await finish(open, topic.dir, record, { code: null, signal: null, stopped: false, error: RESTARTED });
          return;
        }
        if (topic.archivedAt !== null || topic.deletedAt !== null) {
          await finish(open, topic.dir, record, { code: null, signal: null, stopped: true });
          return;
        }
        if (jobs.has(open.jobId)) return;
        const job = { ...record, output: '' } as LiveJob;
        jobs.set(job.id, job);
        pushedJobs.upsert(topic.id, [runningView(job)]);
        topics.status.refresh('runningJobs', topic.id);
        ctx.runtime.emit('background.started', { topicId: topic.id });
        armDeadline(job);
        if (jobs.get(job.id) === job) checkJob(job);
      };

      const background = {
        start({ topicId, memberId, command, note = '', thread, fromThread, replyTo: explicitReplyTo, startedMessageId, startedBy, originMessageId, visibility: explicitVisibility, checkEvery, timeout, service, watch, topicRecords, ...probeInput }: StartInput) {
          const topic = topics.get(topicId);
          if (!topic || topic.deletedAt) throw new HttpError(404, '没有这个主题');
          if (topic.archivedAt !== null) throw new HttpError(409, '主题已归档');
          const recipient = members.get(memberId);
          if (!recipient?.enabled) throw new Error('没有这个成员，或者它停用了');
          if (!a2a.worksIn(topicId, memberId)) throw new Error(`成员 ${recipient.name} 不在这个主题的成员里`);
          if (!command.trim()) throw new Error('命令不能为空');
          if (thread) {
            const head = messages.stored(thread, { includeDeleted: true });
            if (head?.topicId !== topicId || head.thread !== null) throw new HttpError(400, `这个主题里没有这栋楼：${thread}`);
          }
          if (fromThread) {
            const head = messages.stored(fromThread, { includeDeleted: true });
            if (head?.topicId !== topicId || head.thread !== null) throw new HttpError(400, `这个主题里没有这栋楼：${fromThread}`);
          }
          const readiness = serviceReadiness(service, probeInput);
          if (watch && service) throw new HttpError(400, '外部等待不能与 service 同传');
          if (watch) {
            assertExternalWatchCommand(command, { home, entryUrl: entry.url, topicRecords });
          }
          let mode: JobMode;
          if (service) {
            if (checkEvery !== undefined || timeout !== undefined) throw new HttpError(400, '常驻服务不能同时设置 checkEvery 或 timeout');
            mode = { service: true };
          } else {
            const settings = ext.config.all();
            checkEvery ??= Number(settings.checkEvery);
            timeout ??= Number(settings.timeout);
            if (checkEvery < 1 || timeout < 0) throw new HttpError(400, '检查间隔至少 1 分钟，超时上限不能为负数');
            mode = { checkEvery, timeout, ...(watch ? { watch: true as const } : {}) };
          }
          const startedMsg = startedMessageId ? messages.stored(startedMessageId, { includeDeleted: true }) : undefined;
          const resolvedOriginId = explicitReplyTo
            ?? originMessageId
            ?? (startedMessageId
              ? (startedMsg && startedMsg.topicId === topicId
                ? (startedMsg.seq !== null && startedMsg.status !== 'processing' ? startedMsg.id
                  : startedMsg.replyTo && messages.stored(startedMsg.replyTo, { includeDeleted: true })?.topicId === topicId ? startedMsg.replyTo : undefined)
                : undefined)
              : thread ?? fromThread);
          const resolvedVisibility = explicitVisibility ?? [startedMessageId, startedMsg?.replyTo, resolvedOriginId, explicitReplyTo, thread, fromThread]
            .map((id) => id ? messages.stored(id, { includeDeleted: true }) : undefined)
            .find((msg) => msg?.topicId === topicId && msg.visibility !== undefined)?.visibility;
          const record: JobStart & JobMode & JobMetadata = {
            id: newId('job'), topicId, memberId, command, note, startedAt: Date.now(),
            ...mode,
            ...(readiness ? { readyTimeout: readiness.seconds } : {}),
            ...(startedBy ? { startedBy } : {}),
            ...(resolvedOriginId ? { originMessageId: resolvedOriginId } : {}),
            ...(resolvedVisibility !== undefined ? { visibility: resolvedVisibility } : {}),
            ...(thread ? { thread } : {}),
            ...(!thread && fromThread ? { fromThread } : {}),
            ...(explicitReplyTo ? { replyTo: explicitReplyTo } : {}),
            ...(startedMessageId ? { startedMessageId } : {}),
          };
          const history = historyFor(topic.dir);
          const open: OpenJob = { jobId: record.id, topicId };
          const job: LiveJob = { ...record, output: '' };
          if (!job.watch) {
            job.child = startChild(readiness ? command : `${command} 2>&1`, [], {
              cwd: topic.dir,
              shell: true,
              onLine: (line) => { if (!readiness) job.output = `${job.output}${line}\n`.slice(-6000); },
            });
          }
          try {
            const state = readiness ? '常驻服务启动中' : job.service ? '常驻服务运行中'
              : job.watch ? `外部等待中（每 ${checkMinutes(job)} 分钟探测）` : '后台命令运行中';
            const content = cardText(record, commandLine(state, commandSummary(command)));
            const replyTo = explicitReplyTo
              ? triggerMessage(topicId, explicitReplyTo)?.id
              : (!thread && fromThread ? undefined : triggerMessage(topicId, startedMessageId)?.id);
            const parts = !thread ? sourceFloorParts(topicId, fromThread) : [];
            messages.publish({ topicId, from: notifier.sender, to: [], threadable: false, replyTo: thread ? replyTo ?? thread : undefined,
              parts: !thread && replyTo ? [...parts, { type: 'reference', dir: 'in', address: address.message(topicId, replyTo), title: topic.title }] : parts, content: cleanExternalText(content) }, (message) => {
              job.messageId = record.messageId = message.id;
              history.append(record);
              openJobs.set(job.id, open);
              saveOpen();
            });
          } catch (error) {
            openJobs.delete(job.id);
            job.child?.kill(true);
            throw error;
          }
          jobs.set(job.id, job);
          if (readiness) {
            // Capture unbuffered stdout and stderr, including a readiness banner without a trailing newline.
            const append = (chunk: string) => { job.output = (job.output + chunk).slice(-6000); };
            const child = job.child!;
            child.proc.stdout!.on('data', append);
            child.proc.stderr!.on('data', append);
            job.cancelReadiness = watchReadiness(child, topic.dir, readiness, job.startedAt, () => {
              delete job.cancelReadiness;
              const readyAt = Date.now();
              record.readyAt = job.readyAt = readyAt;
              const seconds = Math.round((readyAt - job.startedAt) / 1000);
              try {
                history.append({ ...record });
                const mid = report(record, `常驻服务运行中（已就绪，启动用时 ${seconds} 秒）`, job.output);
                if (mid !== record.messageId) {
                  job.messageId = record.messageId = mid;
                  history.append({ ...record });
                }
              } catch (error) {
                log('background', `could not report readiness for ${job.id}`, error);
              }
              pushedJobs.upsert(topicId, [runningView(job)]);
            }, () => {
              job.timedOut = true;
              stop(job);
            });
          }
          const registration = job.watch ? undefined : registerCheck(job, record, open, history);
          if (registration) void registration.then((error) => {
            if (!error) return;
            job.child?.kill(true);
          });
          if (!job.watch) void job.child!.exited.then(async ({ code, signal, stderr }) => {
            job.cancelReadiness?.();
            const error = (await registration) ?? (readiness && code === null && signal === null ? stderr : undefined);
            await settle(job, { code, signal, stopped: job.stopped === true, timedOut: job.timedOut, error });
          });
          ctx.runtime.emit('background.started', { topicId });
          pushedJobs.upsert(topicId, [runningView(job)]);
          topics.status.refresh('runningJobs', topicId);
          if (job.watch) {
            armDeadline(job);
            probe(job);
          }
          return job.id;
        },
        get: (id) => jobs.get(id),
        running: (topicId) => [...jobs.values()].filter((job) => job.topicId === topicId && !job.stopped)
          .map(({ memberId, thread, fromThread, startedAt }) => ({ memberId, thread: thread ?? fromThread, startedAt })),
      } satisfies Background;
      ctx.provide('background', background);
      const stop = (job: LiveJob) => {
        job.cancelReadiness?.();
        job.stopped = true;
        clearTimeout(job.timer);
        clearTimeout(job.deadline);
        delete job.timer;
        delete job.deadline;
        job.child?.kill(true);
        if (job.watch) void settle(job, { code: null, signal: null, stopped: true });
      };
      ctx.on('topic.updated', ({ topic }) => {
        if (topic.deletedAt) histories.delete(historyFile(topic.dir));
        if (!topic.deletedAt && topic.archivedAt === null) return;
        for (const job of jobs.values()) if (job.topicId === topic.id) stop(job);
      });

      ctx.effect(entry.op({
        name: 'instances.job_start', about: '在主题目录启动耗时后台命令、常驻服务或外部等待。启动后可直接结束本轮，宿主会在任务结束、外部条件满足或超时停止时通知指定成员。配置了启动就绪探测的服务在就绪时也会通知。replyTo 决定放在哪个楼，省略时按默认（落主线，楼内发起时挂来源楼胶囊）。CLI 自带的后台任务无法通知主题。',
        input: object({
          topicId: { type: 'string', description: '命令运行的主题编号' },
          memberId: { type: 'string', member: true, description: '接收就绪及终态通知的成员，省略时通知调用者' },
          command: { type: 'string' },
          note: { type: 'string', description: '随完成消息附上的备注' },
          replyTo: { type: 'string', description: 'replyTo 决定放在哪个楼（msg_…），省略时按默认（落主线，楼内发起时挂来源楼胶囊）' },
          checkEvery: { type: 'number', minimum: 1, description: '检查间隔（分钟），省略时沿用插件配置' },
          timeout: { type: 'number', minimum: 0, description: '超时上限（分钟），省略时沿用插件默认上限，仅确需跨天等待的外部任务才传 0（不限）' },
          service: { type: 'boolean', description: '托管常驻服务，可声明启动就绪探测，不阻塞宿主重启，不能与 checkEvery 或 timeout 同传' },
          watch: { type: 'boolean', description: '外部等待：把 command 当作探测命令，宿主立即并每隔 checkEvery 分钟在主题目录执行一次，退出码 0 时通知收件人一次并结束，未满足期间不唤醒任何成员；到 timeout 仍未满足回报超时。仅用于等待外部系统或外部进程，禁止轮询宿主内部状态文件或本宿主接口。不托管常驻进程，宿主用自己的定时器按节奏探测，重启后继续等待。不能与 service 或就绪探测同传' },
          readyCommand: { type: 'string', description: '仅限常驻服务。在主题目录轮询的探测命令，退出码 0 表示就绪。两种探测先满足其一即通知收件人' },
          readyPattern: { type: 'string', description: '仅限常驻服务。stdout 或 stderr 包含此固定文本时就绪，区分大小写' },
          readyTimeout: { type: 'integer', minimum: 1, maximum: MAX_READY_SECONDS, description: '启动就绪期限（秒），有探测时默认 60。超时停止服务并回报' },
        }, ['topicId', 'command']),
        http: ['POST', '/api/jobs'], topic: 'topicId', agent: true,
        tool: { server: JOB_SERVER, name: 'job_start', plugin: ctx.name, eager: true },
        async run({ topicId, memberId, replyTo, ...options }, { member }) {
          if (elsewhere(topicId)) throw new HttpError(409, '这个主题在另一台宿主上，任务做完的消息发不过去。请在本机的主题里启动');
          const live = member && a2a.live(topicId).find((turn) => turn.memberId === member.id);
          const explicitReply = typeof replyTo === 'string' && replyTo.trim() ? replyTo.trim() : undefined;
          let targetReply: string | undefined;
          let targetThread: string | undefined;
          if (explicitReply) {
            if (!member) throw new HttpError(400, '只有成员在回合内调用 job_start 时才能指定 replyTo');
            const answered = messages.forMember(member.id).get(explicitReply);
            if (!answered || answered.topicId !== topicId) throw new HttpError(400, `这个主题里没有这条消息：${explicitReply}`);
            targetReply = answered.id;
            targetThread = answered.thread ?? ((answered.threadable ?? answered.from.kind === 'member') ? answered.id : undefined);
          }
          const topicRecords = options.watch ? await ctx.when('storage.topicResources')?.systemRecords() : undefined;
          const liveOrigin = live?.replyTo ?? live?.read[0];
          const id = background.start({
            ...options, topicId, memberId: memberId ?? member?.id ?? OWNER_ID, startedBy: member?.id ?? OWNER_ID,
            ...(topicRecords ? { topicRecords } : {}),
            ...(targetThread ? { thread: targetThread } : !explicitReply && live?.thread ? { fromThread: live.thread } : {}),
            ...(targetReply ? { replyTo: targetReply } : {}),
            ...(live?.messageId ? { startedMessageId: live.messageId } : {}),
            ...(!targetReply && liveOrigin ? { originMessageId: liveOrigin } : {}),
          });
          return {
            id, open: address.topic(topicId),
            ...(options.watch ? { watch: true, status: 'running' } : options.readyCommand || options.readyPattern ? { status: 'starting' } : {}),
          };
        },
        text: ({ id, status, watch }: { id: string; status?: string; watch?: boolean }) => watch
          ? `已登记外部等待，任务号 ${id}。条件满足、超时或停止时会自动通知收件人，本轮请直接收尾，勿在当前回合继续轮询。`
          : status === 'starting'
            ? `常驻服务启动中，任务号 ${id}。就绪或启动失败时会通知收件人。`
            : `已启动，任务号 ${id}。现在可以结束这一轮，结束后会有消息叫你。`,
      }));
      ctx.effect(entry.op({
        name: 'instances.job_check', about: '日程检查后台命令，刷新执行面板、停止已超时的任务或补报中断。',
        input: object({ jobId: { type: 'string', description: '任务编号' } }, ['jobId']),
        http: ['POST', '/api/jobs/:jobId/check'],
        async run({ jobId }) {
          const job = jobs.get(jobId);
          if (!job) {
            const open = openJobs.get(jobId);
            if (open) await reconcile(open);
            if (!jobs.has(jobId) && !openJobs.has(jobId)) await sweepOrphanChecks(jobId);
            return;
          }
          if (!job.watch) checkJob(job);
        },
      }));
      ctx.effect(entry.op({
        name: 'instances.jobs', about: '列出运行中的后台任务。指定主题可同时读取已记录的历史，成员只看当前主题。',
        input: object({
          topic: { type: 'string', description: '主题编号，省略时列出所有运行中的任务' },
          history: { type: 'boolean', description: '同时读取指定主题里的历史任务' },
          limit: { type: 'integer', minimum: 1, maximum: 100, description: '每页历史任务数，默认 20，上限 100。首页另列全部运行中任务' },
          before: { type: 'string', minLength: 1, description: '上一页最后一条历史任务的编号，续读更早的历史' },
        }),
        http: ['GET', '/api/jobs'], topic: 'topic', agent: true,
        async run({ topic: topicId, history, limit, before }: { topic?: string; history?: boolean; limit?: number; before?: string }) {
          if (limit !== undefined && (limit < 1 || limit > 100)) throw new HttpError(400, '每页历史任务数须在 1 到 100 之间');
          if (before === '') throw new HttpError(400, '历史游标不能为空');
          if (!history && (before !== undefined || limit !== undefined)) throw new HttpError(400, '分页参数需要 history=true');
          if (topicId === undefined) {
            if (history) throw new HttpError(400, '读取历史要指定主题（topic）');
            return [...jobs.values()].map(runningView);
          }
          const topic = topics.get(topicId);
          if (!topic || topic.deletedAt) throw new HttpError(404, '没有这个主题');
          if (!history) return pushedJobs.list(topic.id);
          const journal = await historyFor(topic.dir).load();
          if (active) {
            const removed = prune(journal);
            if (removed.length) pushedJobs.remove(topic.id, removed);
          }
          const records = journal.page(topic.id, limit ?? 20, before, jobs);
          const live = before === undefined ? await pushedJobs.list(topic.id) : [];
          return [...live, ...records.map(historyView)];
        },
      }));
      ctx.effect(entry.op({
        name: 'instances.job_get', about: '按任务编号查询单条后台任务的状态与结果（含运行中与已记录历史）。成员只看当前主题。',
        input: object({
          id: { type: 'string', minLength: 1, description: '任务编号' },
          topic: { type: 'string', description: '主题编号；省略时成员取当前主题，机主按运行中任务或已记录历史定位' },
        }, ['id']),
        http: ['GET', '/api/jobs/:id'], topic: 'topic', agent: true,
        async run({ id, topic: topicId }: { id: string; topic?: string }) {
          const live = jobs.get(id);
          if (live) {
            if (topicId !== undefined && live.topicId !== topicId) throw new HttpError(404, '没有这个任务');
            return runningView(live);
          }
          if (topicId !== undefined) {
            const topic = topics.get(topicId);
            if (!topic || topic.deletedAt) throw new HttpError(404, '没有这个主题');
            const journal = await historyFor(topic.dir).load();
            if (active) prune(journal);
            const record = journal.get(id);
            if (!record || record.topicId !== topic.id) throw new HttpError(404, '没有这个任务');
            return historyView(record);
          }
          const openTopicId = openJobs.get(id)?.topicId;
          const candidateTopics = openTopicId
            ? [topics.get(openTopicId), ...topics.list().filter((topic) => topic.id !== openTopicId)]
            : topics.list();
          for (const topic of candidateTopics) {
            if (!topic || topic.deletedAt) continue;
            const file = historyFile(topic.dir);
            if (!existsSync(file)) continue;
            const journal = await historyFor(topic.dir).load();
            const record = journal.get(id);
            if (record && record.topicId === topic.id) return historyView(record);
          }
          throw new HttpError(404, '没有这个任务');
        },
      }));
      ctx.effect(entry.op({
        name: 'instances.job_stop', about: '停止一个后台任务。成员可以直接停止当前主题里的任务；跨主题停止须带 why 提请机主审批。',
        input: object({ id: { type: 'string', description: '任务编号' } }, ['id']),
        http: ['POST', '/api/jobs/:id/stop'], agent: true, reach: 'own',
        targets: ({ id }: { id: string }) => {
          const job = jobs.get(id);
          return job ? [job.topicId] : [];
        },
        validate({ id }: { id: string }) {
          if (!jobs.get(id)) throw new HttpError(404, '没有这个任务，可能已经结束。');
        },
        approval({ id }: { id: string }) {
          const job = jobs.get(id);
          const kind = job?.service ? '常驻服务' : job?.watch ? '外部等待' : '后台命令';
          const topic = job ? topics.get(job.topicId)?.title ?? job.topicId : undefined;
          return {
            title: '停止后台任务',
            target: job
              ? `${kind} ${id}（主题「${topic}」，\`${commandSummary(job.command)}\`）`
              : id,
            impact: '立即停止该后台任务并在原主题记录取消状态',
          };
        },
        run({ id }: { id: string }, { member, topicId, approved }) {
          const job = jobs.get(id);
          if (!job) throw new HttpError(404, '没有这个任务，可能已经结束。');
          if (member && !approved && job.topicId !== topicId) throw new HttpError(403, '成员只能停止当前主题的后台任务。');
          stop(job);
        },
        text: () => '已停止。',
      }));
      ctx.when('restart', (restart) => restart.registerBusy(() => [...jobs.values()].filter(({ service, watch }) => !service && !watch).map((job) => {
        const { id, topicId, memberId, command } = job;
        const targetMid = jobChatTarget(job);
        const base = targetMid ? address.message(topicId, targetMid) : address.topic(topicId);
        const topic = addressLink(`${base}?job=${encodeURIComponent(id)}`, topics.get(topicId)?.title ?? topicId);
        const member = (members.get(memberId)?.name ?? memberId).replace(/\s+/g, ' ');
        return `后台任务 · ${member} · ${topic} · \`${commandSummary(command)}\``;
      })));
      ctx.effect(() => {
        active = false;
        const affected = new Map<string, string[]>();
        for (const job of jobs.values()) {
          const ids = affected.get(job.topicId) ?? [];
          ids.push(job.id);
          affected.set(job.topicId, ids);
          job.cancelReadiness?.();
          clearTimeout(job.timer);
          clearTimeout(job.deadline);
          job.child?.kill(true);
        }
        jobs.clear();
        for (const [topicId, ids] of affected) pushedJobs.remove(topicId, ids);
      });
      ctx.effect(topics.status.source('runningJobs', (ids) => {
        const counts = new Map<string, number>();
        for (const job of jobs.values()) {
          if (!ids || ids.has(job.topicId)) counts.set(job.topicId, (counts.get(job.topicId) ?? 0) + 1);
        }
        return counts;
      }));
      if (!home.checkOnly) {
        const timer = setInterval(() => void sweep(), 15 * MINUTE).unref();
        ctx.effect(() => clearInterval(timer));
        ctx.on('config.changed', ({ scope, key }) => {
          if (scope === 'plugin:background' && (key === 'historyKeepDays' || key === 'historyMaxJobs')) void sweep();
        });
        let restored = false;
        const restore = async () => {
          await Promise.all([...openJobs.values()].filter(({ jobId }) => !jobs.has(jobId)).map(reconcile));
          await sweepOrphanChecks();
          restored = true;
        };
        ctx.when('schedule', () => {
          if (restored) void restore().catch((error) => log('background', 'could not reconcile job checks after schedule start', error));
        });
        if (ctx.runtime.ready) await restore();
        else ctx.onReady(restore);
      }
    },
  };
}
