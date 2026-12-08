import { execFile, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { statSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import type { Duplex } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';

/**
 * A managed subprocess and its process-tree and stdio lifecycle.
 */
export interface Child {
  readonly pid: number | undefined;
  readonly proc: ChildProcess;
  /** Write one line to the child's stdin. */
  write(line: string): void;
  /** End the child and what it started. `force` does not wait for it to finish on its own. */
  kill(force?: boolean): void;
  /** End a short-lived child tree and wait for its inherited stdio to close. */
  stop(force?: boolean): Promise<void>;
  exited: Promise<{ code: number | null; signal: string | null; stderr: string }>;
}

const STOP_GRACE_MS = 2000;
const EXIT_DRAIN_IDLE_MS = 300;
const EXIT_DRAIN_MAX_MS = 1500;

// The launcher execs the actual command in place, retaining its PID and stdio. A shell in that
// same group owns the read end of fd 3. It can signal its own group even after the leader exits.
const POSIX_LAUNCH = String.raw`
set +m
(
  trap '' TERM
  grace=0.3
  term_sent=
  while IFS= read -r action <&3; do
    case "$action" in
      term) kill -s TERM 0; term_sent=yes ;;
      kill) kill -s KILL 0 ;;
      retire) grace=${STOP_GRACE_MS / 1000}; break ;;
    esac
  done
  exec 3<&-
  if [ "$action" != retire ] || [ -z "$term_sent" ]; then kill -s TERM 0; fi
  /bin/sleep "$grace"
  kill -s KILL 0
) </dev/null >/dev/null 2>&1 &
exec 3<&-
if [ -n "$BASH_VERSION" ]; then
  exec -- "$@"
else
  exec "$@"
fi
`;

const WINDOWS_NATIVE = /\.(exe|com)$/i;
const WINDOWS_SHIM = /\.(cmd|bat)$/i;

function envValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(env)) {
    if (key.toLowerCase() === target) return value;
  }
}

function resolveWindowsNative(command: string, env: NodeJS.ProcessEnv): string | undefined {
  if (WINDOWS_NATIVE.test(command)) return command;
  if (WINDOWS_SHIM.test(command)) return undefined;
  const exts = (envValue(env, 'PATHEXT') ?? '.COM;.EXE;.BAT;.CMD')
    .split(';')
    .map((ext) => ext.trim())
    .filter(Boolean);
  const dirs = /[\\/]/.test(command)
    ? ['']
    : (envValue(env, 'PATH') ?? '').split(';').map((dir) => dir.trim().replace(/^"|"$/g, '')).filter(Boolean);
  for (const dir of dirs) {
    const base = dir ? join(dir, command) : command;
    for (const ext of exts) {
      const candidate = `${base}${ext}`;
      try {
        if (!statSync(candidate).isFile()) continue;
      } catch {
        continue;
      }
      return WINDOWS_NATIVE.test(candidate) ? candidate : undefined;
    }
  }
  return undefined;
}

/**
 * Quote one Windows executable or argument for `cmd.exe /d /s /c` so spaces and cmd metacharacters
 * stay in one argv entry. Rejects `"`, `%`, and line breaks because cmd.exe does not honor `\"`
 * escaping and expands `%VAR%` even inside double quotes.
 */
export function quoteWindowsCommandArg(value: string): string {
  if (/["%\r\n]/.test(value)) {
    throw new Error('Windows .cmd 启动参数不能包含双引号、百分号或换行；请改用原生 .exe 可执行文件');
  }
  if (value.length > 0 && !/[\s&|<>()^;,=]/.test(value)) return value;
  return `"${value.replace(/(\\+)$/, '$1$1')}"`;
}

export interface ChildOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  /** Run `command` as a shell command line instead of launching one executable with argv. */
  shell?: boolean;
  onLine(line: string): void;
  /** Return true to consume a diagnostic line without keeping it in the child's error tail. */
  onStderrLine?(line: string): boolean;
}

export function startChild(command: string, args: readonly string[], opts: ChildOptions): Child {
  const windows = process.platform === 'win32';
  const { cwd, env } = opts;
  // The POSIX launcher reports exec failures through its real exit code and stderr.
  // On Windows, explicit shell lines run verbatim via cmd.exe, native .exe/.com binaries take
  // argv directly without a shell, and .cmd/.bat/PATH shims quote command and argv for cmd.exe.
  let proc: ChildProcess;
  if (windows) {
    if (opts.shell) {
      proc = spawn(command, [...args], { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], shell: true });
    } else {
      const native = resolveWindowsNative(command, env);
      proc = native
        ? spawn(native, [...args], { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] })
        : spawn([command, ...args].map(quoteWindowsCommandArg).join(' '), [], { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], shell: true });
    }
  } else {
    proc = spawn('/bin/sh', ['-c', POSIX_LAUNCH, 'hostlet', ...(opts.shell ? ['/bin/sh', '-c', command, ...args] : [command, ...args])], {
      cwd, env, stdio: ['pipe', 'pipe', 'pipe', 'pipe'], detached: true,
    });
  }
  const watchdog = proc.stdio[3] as Duplex | undefined;
  watchdog?.on('error', () => {}); // The reader may already have exited.
  let buffer = '';
  let stderr = '';
  let stopping = false;
  let retireTimer: NodeJS.Timeout | undefined;
  let exitInfo: { code: number | null; signal: string | null } | undefined;
  let settled = false;
  let drainIdle: NodeJS.Timeout | undefined;
  let drainCap: NodeJS.Timeout | undefined;
  let settleExit!: (result: { code: number | null; signal: string | null; stderr: string }) => void;
  const flushStdout = () => {
    const line = buffer.trim();
    buffer = '';
    if (line) opts.onLine(line);
  };
  const finishExit = () => {
    if (!exitInfo || settled) return;
    flushStdout();
    settleExit({ code: exitInfo.code, signal: exitInfo.signal, stderr });
  };
  const bumpDrain = () => {
    if (!exitInfo || settled) return;
    clearTimeout(drainIdle);
    drainIdle = setTimeout(finishExit, EXIT_DRAIN_IDLE_MS).unref();
  };
  const signalTree = (force: boolean) => {
    if (!force && proc.stdin!.writable) proc.stdin!.end();
    if (watchdog?.writable) {
      watchdog.write(force ? 'kill\n' : 'term\n');
    } else if (windows && proc.pid !== undefined && proc.exitCode === null && proc.signalCode === null) {
      spawnSync('taskkill', ['/pid', String(proc.pid), '/T', ...(force ? ['/F'] : [])]);
    }
  };
  if (watchdog) {
    // A finished wrapper can leave working descendants holding its stdout/stderr. Keep the watch channel
    // open for stop() and crash cleanup while those pipes are still held.
    const retire = () => {
      if ((proc.exitCode === null && proc.signalCode === null) || !proc.stdout!.closed || !proc.stderr!.closed) return;
      clearTimeout(retireTimer);
      if (stopping) signalTree(true);
      else if (watchdog.writable) watchdog.end('retire\n');
    };
    proc.stdout!.once('close', retire);
    proc.stderr!.once('close', retire);
    proc.once('exit', () => {
      if (!stopping) retireTimer = setTimeout(() => signalTree(true), STOP_GRACE_MS).unref();
      retire();
    });
  }
  proc.stdout!.setEncoding('utf8').on('data', (chunk: string) => {
    buffer += chunk;
    for (let at = buffer.indexOf('\n'); at >= 0; at = buffer.indexOf('\n')) {
      const line = buffer.slice(0, at).trim();
      buffer = buffer.slice(at + 1);
      if (line) opts.onLine(line);
    }
    bumpDrain();
  });
  proc.stdout!.once('end', flushStdout);
  const stdoutDone = new Promise<void>((resolve) => proc.stdout!.once('close', resolve));
  proc.stderr!.setEncoding('utf8');
  let stderrDone: Promise<void>;
  if (opts.onStderrLine) {
    const consume = opts.onStderrLine;
    const lines = createInterface({ input: proc.stderr!, crlfDelay: Infinity });
    lines.on('line', (line: string) => {
      if (!consume(line)) stderr = (stderr + line + '\n').slice(-4000);
      bumpDrain();
    });
    stderrDone = new Promise<void>((resolve) => lines.once('close', resolve));
  } else {
    proc.stderr!.on('data', (chunk: string) => {
      stderr = (stderr + chunk).slice(-4000);
      bumpDrain();
    });
    stderrDone = new Promise<void>((resolve) => proc.stderr!.once('close', resolve));
  }
  proc.stdin!.on('error', () => {});
  const exited = new Promise<{ code: number | null; signal: string | null; stderr: string }>((resolve) => {
    settleExit = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(drainIdle);
      clearTimeout(drainCap);
      resolve(result);
    };
    proc.once('error', (error) => {
      watchdog?.destroy();
      settleExit({ code: null, signal: null, stderr: `${error.message}\n${stderr}` });
    });
    proc.once('exit', (code, signal) => {
      exitInfo = { code, signal };
      // Wait briefly for stdout/stderr to finish draining (on Windows `exit` can fire first),
      // without blocking forever if a detached descendant keeps inherited pipes open.
      drainCap = setTimeout(finishExit, EXIT_DRAIN_MAX_MS).unref();
      bumpDrain();
      void Promise.all([stdoutDone, stderrDone]).then(finishExit);
    });
  });
  let pipesClosed = false;
  const closed = new Promise<void>((resolve) => proc.once('close', () => {
    pipesClosed = true;
    resolve();
  }));
  return {
    pid: proc.pid,
    proc,
    exited,
    write(line) {
      if (proc.stdin!.writable) proc.stdin!.write(`${line}\n`);
    },
    kill(force = false) {
      if (proc.exitCode === null && proc.signalCode === null) signalTree(force);
      else if (exitInfo) {
        if (!pipesClosed) signalTree(force);
        finishExit();
      }
    },
    async stop(force = false) {
      if (pipesClosed) return;
      stopping = true;
      clearTimeout(retireTimer);
      signalTree(force);
      if (!force) {
        await Promise.race([closed, delay(STOP_GRACE_MS, undefined, { ref: false })]);
        if (!pipesClosed) signalTree(true);
      }
      await closed;
    },
  };
}

/** Whether `command` can be started from PATH. */
export function onPath(command: string, env: NodeJS.ProcessEnv): Promise<boolean> {
  const probe = process.platform === 'win32' ? 'where' : 'which';
  return new Promise((resolve) => {
    const proc = spawn(probe, [command], { stdio: 'ignore', env });
    proc.once('error', () => resolve(false));
    proc.once('exit', (code) => resolve(code === 0));
  });
}

const lineOptions = { encoding: 'utf8', timeout: 8000, shell: process.platform === 'win32' } as const;
const firstNonblank = (stdout: string) => stdout.split(/\r?\n/).find((line) => line.trim())?.trim();

/** First line a command prints, or undefined when it cannot run. */
export function firstLine(command: string, args: readonly string[], env: NodeJS.ProcessEnv): Promise<string | undefined> {
  return new Promise((resolve) => {
    const proc = execFile(command, args, { ...lineOptions, env }, (error, stdout) => {
      resolve(error ? undefined : firstNonblank(stdout));
    });
    proc.stdin!.end();
  });
}

/** Synchronous first-line probe with the same timeout and output rules. */
export function firstLineSync(command: string, args: readonly string[], env: NodeJS.ProcessEnv): string | undefined {
  const result = spawnSync(command, [...args], { ...lineOptions, env });
  return result.status === 0 ? firstNonblank(result.stdout) : undefined;
}

export function interactiveShell(env: NodeJS.ProcessEnv = process.env, platform = process.platform): [string, ...string[]] {
  return platform === 'win32' ? [env.ComSpec || 'cmd.exe'] : [env.SHELL || '/bin/sh', '-i'];
}

export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

/** The managed child has its own process group on POSIX. */
export function isProcessTreeAlive(pid: number): boolean {
  return isProcessAlive(process.platform === 'win32' ? pid : -pid);
}
