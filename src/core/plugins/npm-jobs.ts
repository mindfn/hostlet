import { HttpError } from '../entry.ts';
import { errorText, newId } from '../util.ts';

/** One npm install or upgrade running in the background. */
export interface PluginJob {
  id: string;
  package: string;
  /** Requested for an upgrade; the resolved `latest` once the install has resolved it. */
  version?: string;
  /** The plugin it upgrades, or the plugin it installed once done. */
  name?: string;
  replace: boolean;
  status: 'running' | 'done' | 'failed';
  /** The step it is on while running, the last step it reached once ended. */
  phase: 'resolve' | 'download' | 'install';
  startedAt: number;
  endedAt?: number;
  error?: { status: number; message: string };
}

declare module '../../runtime/runtime.ts' {
  interface Events {
    'plugin.job.changed': PluginJob;
  }
}

type Progress = Partial<Pick<PluginJob, 'phase' | 'version'>>;

/** Ended jobs kept for the console, by when they ended. Running ones are always kept. */
const KEEP = 20;

/** Accepts npm installs at once and runs them in the background; every change of a job is emitted. */
export function pluginJobs(emit: (job: PluginJob) => void) {
  const jobs = new Map<string, { job: PluginJob; done: Promise<{ name: string }> }>();
  /** Ended job IDs, oldest end first. */
  const ended: string[] = [];
  const copy = (job: PluginJob): PluginJob => ({ ...job, ...(job.error ? { error: { ...job.error } } : {}) });
  const end = (job: PluginJob, change: Partial<PluginJob>) => {
    Object.assign(job, change, { endedAt: Date.now() });
    ended.push(job.id);
    for (const id of ended.splice(0, Math.max(0, ended.length - KEEP))) jobs.delete(id);
    emit(copy(job));
  };
  /** Refuses as busy, before anything else is asked about the package, while a job for it runs. */
  const idle = (pkg: string): void => {
    const busy = [...jobs.values()].find(({ job }) => job.status === 'running' && job.package === pkg);
    if (busy) throw new HttpError(409, `${pkg} 已有安装任务在进行`, undefined, undefined, { running: busy.job.id });
  };

  return {
    start<T extends { name: string }>(init: Pick<PluginJob, 'package' | 'version' | 'name' | 'replace'>,
      work: (progress: (change: Progress) => void) => Promise<T>): PluginJob {
      idle(init.package);
      const job: PluginJob = { id: newId('pjob'), ...init, status: 'running', phase: 'resolve', startedAt: Date.now() };
      const progress = (change: Progress) => {
        if (job.status !== 'running') return;
        Object.assign(job, change);
        emit(copy(job));
      };
      const entry = { job, done: Promise.resolve({ name: '' }) };
      jobs.set(job.id, entry);
      emit(copy(job));
      entry.done = work(progress).then((result) => {
        end(job, { status: 'done', name: result.name });
        return result;
      }, (error: unknown) => {
        const status = error instanceof HttpError ? error.status : 500;
        end(job, { status: 'failed', error: { status, message: errorText(error) } });
        throw error;
      });
      entry.done.catch(() => {});
      return copy(job);
    },
    idle,
    /** Newest first. */
    list: (): PluginJob[] => [...jobs.values()].map(({ job }) => copy(job)).reverse(),
    /** Settles with the job: the installed plugin, or the error it failed with. */
    wait(id: string): Promise<{ name: string }> {
      const found = jobs.get(id);
      if (!found) throw new HttpError(404, `没有这个安装任务：${id}`);
      return found.done;
    },
  };
}
