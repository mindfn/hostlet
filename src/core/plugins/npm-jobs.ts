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

const KEEP = 20;

/** Accepts npm installs at once and runs them in the background; every change of a job is emitted. */
export function pluginJobs(emit: (job: PluginJob) => void) {
  const jobs = new Map<string, { job: PluginJob; done: Promise<{ name: string }> }>();
  const copy = (job: PluginJob): PluginJob => ({ ...job, ...(job.error ? { error: { ...job.error } } : {}) });
  const forget = () => {
    for (const [id, { job }] of jobs) {
      if (jobs.size <= KEEP) return;
      if (job.status !== 'running') jobs.delete(id);
    }
  };

  return {
    start<T extends { name: string }>(init: Pick<PluginJob, 'package' | 'version' | 'name' | 'replace'>,
      work: (progress: (change: Progress) => void) => Promise<T>): PluginJob {
      if ([...jobs.values()].some(({ job }) => job.status === 'running' && job.package === init.package)) {
        throw new HttpError(409, `${init.package} 已有安装任务在进行`);
      }
      const job: PluginJob = { id: newId('pjob'), ...init, status: 'running', phase: 'resolve', startedAt: Date.now() };
      const progress = (change: Progress) => {
        Object.assign(job, change);
        emit(copy(job));
      };
      const done = work(progress).then((result) => {
        Object.assign(job, { status: 'done', name: result.name, endedAt: Date.now() });
        emit(copy(job));
        return result;
      }, (error: unknown) => {
        const status = error instanceof HttpError ? error.status : 500;
        Object.assign(job, { status: 'failed', endedAt: Date.now(), error: { status, message: errorText(error) } });
        emit(copy(job));
        throw error;
      });
      done.catch(() => {});
      jobs.set(job.id, { job, done });
      forget();
      emit(copy(job));
      return copy(job);
    },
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
