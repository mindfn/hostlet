import { HttpError, startChild } from 'hostlet/sdk';

// A Node timeout takes a signed 32-bit number of milliseconds.
export const MAX_READY_SECONDS = Math.floor(0x7fff_ffff / 1000);

export interface ReadinessInput {
  readyCommand?: string;
  readyPattern?: string;
  readyTimeout?: number;
}

export function serviceReadiness(service: boolean | undefined, { readyCommand, readyPattern, readyTimeout }: ReadinessInput) {
  if (readyCommand === undefined && readyPattern === undefined && readyTimeout === undefined) return;
  if (!service) throw new HttpError(400, '就绪探测只适用于常驻服务');
  if (readyCommand !== undefined && !readyCommand.trim()) throw new HttpError(400, 'readyCommand 不能为空');
  if (readyCommand?.includes('\0')) throw new HttpError(400, 'readyCommand 不能包含空字符');
  if (readyPattern !== undefined && !readyPattern.trim()) throw new HttpError(400, 'readyPattern 不能为空');
  if (!readyCommand && !readyPattern) throw new HttpError(400, 'readyTimeout 需要 readyCommand 或 readyPattern');
  const seconds = readyTimeout ?? 60;
  if (!Number.isInteger(seconds) || seconds < 1 || seconds > MAX_READY_SECONDS) throw new HttpError(400, `readyTimeout 必须为 1 到 ${MAX_READY_SECONDS} 之间的整数秒`);
  return { command: readyCommand, pattern: readyPattern, seconds };
}

type Child = ReturnType<typeof startChild>;
type Readiness = NonNullable<ReturnType<typeof serviceReadiness>>;

/** Watch only startup. The first match, timeout or stop owns all timers, listeners and the current probe tree. */
export function watchReadiness(child: Child, cwd: string, options: Readiness, startedAt: number, ready: () => void, timedOut: () => void) {
  const deadline = startedAt + options.seconds * 1000;
  let watching = true;
  let probe: Child | undefined;
  let next: NodeJS.Timeout | undefined;
  let limit: NodeJS.Timeout | undefined;
  const alarm = setTimeout(() => settle(false), Math.max(0, deadline - Date.now())).unref();
  const listeners = [child.proc.stdout!, child.proc.stderr!].map(stream => {
    const pattern = options.pattern;
    if (!pattern) return;
    let tail = '';
    const match = (chunk: string) => {
      const text = tail + chunk;
      if (text.includes(pattern)) settle(true);
      else tail = text.slice(Math.max(0, text.length - pattern.length + 1));
    };
    stream.on('data', match);
    return () => stream.off('data', match);
  });

  function cancel() {
    if (!watching) return;
    watching = false;
    clearTimeout(alarm);
    clearTimeout(next);
    clearTimeout(limit);
    probe?.kill(true);
    listeners.forEach(remove => remove?.());
    child.proc.off('exit', cancel).off('error', cancel);
  }
  function settle(matched: boolean) {
    if (!watching) return;
    cancel();
    if (child.proc.exitCode !== null || child.proc.signalCode !== null) return;
    if (matched && Date.now() < deadline) ready();
    else timedOut();
  }
  function poll(command: string) {
    const retry = () => { next = setTimeout(() => poll(command), 1_000).unref(); };
    try {
      probe = startChild(command, [], { cwd, shell: true, onLine() {} });
    } catch {
      retry();
      return;
    }
    let expired = false;
    limit = setTimeout(() => { expired = true; probe?.kill(true); }, 2_000).unref();
    void probe.exited.then(({ code }) => {
      if (!watching) return;
      clearTimeout(limit);
      probe = undefined;
      if (!expired && code === 0) settle(true);
      else retry();
    });
  }
  child.proc.once('exit', cancel).once('error', cancel);
  if (options.command) poll(options.command);
  return cancel;
}
