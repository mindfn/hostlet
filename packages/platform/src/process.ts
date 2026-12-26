import { execFile, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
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

// Scan only on shutdown, in the watchdog. A process can leave the group but still carry the
// spawn ID. Ancestry also finds descendants launched with a clean environment. Match their start
// times before reusing PID hints after the TERM grace period. On macOS, exclude apps started via
// `open` / LaunchServices (identified by a distinct XPC_SERVICE_NAME or __CFBundleIdentifier) and
// their descendant subtrees even when they inherited HOSTLET_SPAWN_ID.
const POSIX_SWEEP = String.raw`
  export PATH=/usr/bin:/bin LC_ALL=C
  seen=
  snapshot() {
    if [ -r /proc/self/stat ]; then
      ps -ax -o pid=,ppid=,pgid=,lstart=
      printf '%s\0' /proc/[0-9]*/environ |
        xargs -0 grep -aHzEm1 '^HOSTLET_SPAWN_ID=[0-9a-f-]{36}$' 2>/dev/null | tr '\000' '\n'
    else
      ps axeww -o pid=,ppid=,pgid=,lstart=,command=
    fi
  }
  sweep() {
    targets=$(
      { snapshot; printf '%s\n' "$seen"; } | HOSTLET_SELF_XPC="$XPC_SERVICE_NAME" awk -v root="$$" '
        BEGIN {
          marker = ENVIRON["HOSTLET_SPAWN_ID"];
          self_xpc = ENVIRON["HOSTLET_SELF_XPC"];
          self_bundle = ENVIRON["__CFBundleIdentifier"];
        }
        function value(name,  rest, found) {
          rest = $0;
          while (match(rest, "[[:blank:]]" name "=[^[:blank:]]*")) {
            found = substr(rest, RSTART + length(name) + 2, RLENGTH - length(name) - 2);
            rest = substr(rest, RSTART + RLENGTH);
          }
          return found;
        }
        # macOS open passes our environment on, but gives the app its own launchd job name and bundle ID.
        # The bundle ID also reaches what the app starts through a system shell, which resets the job name to 0.
        function opened(  job, bundle) {
          job = value("XPC_SERVICE_NAME");
          bundle = value("__CFBundleIdentifier");
          return (job != "" && job != "0" && job != self_xpc) || (bundle != "" && bundle != self_bundle);
        }
        /^\/proc\/[0-9]+\/environ:/ {
          split($0, path, "/");
          owner[path[3]] = substr($0, index($0, "=") + 1);
          next;
        }
        $1 == "seen" { prior[$2] = $3 " " $4 " " $5 " " $6 " " $7; next }
        $1 ~ /^[0-9]+$/ && $1 > 1 && NF >= 8 {
          pid = $1;
          group[pid] = $3;
          started[pid] = $4 " " $5 " " $6 " " $7 " " $8;
          children[$2] = children[$2] " " pid;
          if (match($0, /[[:blank:]]HOSTLET_SPAWN_ID=[0-9a-f-]+([[:blank:]]|$)/)) {
            env = substr($0, RSTART, RLENGTH);
            sub(/^[[:blank:]]HOSTLET_SPAWN_ID=/, "", env);
            sub(/[[:blank:]]$/, "", env);
            if (length(env) == 36) {
              if (env == marker && group[pid] != root && opened()) {
                external[pid] = 1;
                ext_queue[++ext_tail] = pid;
              } else {
                owner[pid] = env;
              }
            }
          }
        }
        function add(pid) {
          if (!(pid in external) && !(pid in tree)) {
            tree[pid] = 1;
            queue[++tail] = pid;
          }
        }
        END {
          for (i = 1; i <= ext_tail; i++) {
            count = split(children[ext_queue[i]], descendants, " ");
            for (j = 1; j <= count; j++) {
              pid = descendants[j];
              if (group[pid] != root && !(pid in external)) {
                external[pid] = 1;
                ext_queue[++ext_tail] = pid;
              }
            }
          }
          # Leave nested managed groups to their own watchdog when their host loses fd 3.
          for (pid in group) {
            if (group[pid] != root && owner[pid] != "" && owner[pid] != marker) nested[group[pid]] = 1;
          }
          for (pid in group) {
            if (!(group[pid] in nested) && (group[pid] == root || owner[pid] == marker || started[pid] == prior[pid])) add(pid);
          }
          for (i = 1; i <= tail; i++) {
            count = split(children[queue[i]], descendants, " ");
            for (j = 1; j <= count; j++) {
              pid = descendants[j];
              if (!(group[pid] in nested)) add(pid);
            }
          }
          for (pid in tree) if (group[pid] != root) print "seen", pid, started[pid];
        }
      '
    )
    while read -r label pid started; do
      if [ -n "$pid" ]; then kill -s "$1" "$pid"; fi
    done <<EOF
$targets
EOF
    seen=$targets
  }
  signal_tree() {
    sweep "$1"
    kill -s "$1" 0
  }
`;

// The launcher execs the actual command in place, retaining its PID and stdio. A shell in that
// same group owns the read end of fd 3 and can clean up after the leader or the host exits.
const POSIX_LAUNCH = String.raw`
set +m
shift
(
  trap '' TERM
${POSIX_SWEEP}
  grace=0.3
  term_sent=
  while IFS= read -r action <&3; do
    case "$action" in
      term) signal_tree TERM; term_sent=yes ;;
      kill) signal_tree KILL ;;
      retire) grace=${STOP_GRACE_MS / 1000}; break ;;
    esac
  done
  exec 3<&-
  if [ "$action" != retire ] || [ -z "$term_sent" ]; then signal_tree TERM; fi
  /bin/sleep "$grace"
  signal_tree KILL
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
const CMD_UNSAFE = /["%\r\n]/;

/** Windows ignores the case of variable names. Of `PATH` and `Path` a child gets the one Node sorts first. */
function envValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const key = Object.keys(env).sort().find((key) => key.toUpperCase() === name.toUpperCase());
  return key && env[key];
}

/** The file Windows starts for `command`, looked up through PATH and PATHEXT as `cmd.exe` does. */
function findWindowsCommand(command: string, env: NodeJS.ProcessEnv): string | undefined {
  if ((WINDOWS_NATIVE.test(command) || WINDOWS_SHIM.test(command)) && /[\\/]/.test(command)) return command;
  const exts = (envValue(env, 'PATHEXT') ?? '.COM;.EXE;.BAT;.CMD').split(';').map((ext) => ext.trim()).filter(Boolean);
  const names = [...(exts.some((ext) => command.toLowerCase().endsWith(ext.toLowerCase())) ? [command] : []), ...exts.map((ext) => `${command}${ext}`)];
  const dirs = /[\\/]/.test(command)
    ? ['']
    : (envValue(env, 'PATH') ?? '').split(';').map((dir) => dir.trim().replace(/^"|"$/g, '')).filter(Boolean);
  for (const dir of dirs) {
    for (const name of names) {
      const candidate = dir ? join(dir, name) : name;
      if (existsSync(candidate)) return candidate;
    }
  }
}

// The line of an npm or pnpm launcher that hands its arguments on: `"%_prog%"  "%dp0%\cli.js" %*`, `node  "%~dp0\cli.js" %*`,
// or the program alone.
const SHIM_LINE = /(?:(?:("%_prog%")|\b([\w.-]+))[ ]+([^"%\r\n]*)|^[ @]*)"%(?:~dp0|dp0%)\\([^"%\r\n]+)"[ ]+%\*[ ]*$/im;

/** The program and leading arguments an npm or pnpm `.cmd` launcher starts, or undefined for any other script. */
function shimTarget(shim: string, env: NodeJS.ProcessEnv): [string, ...string[]] | undefined {
  let script: string;
  try { script = readFileSync(shim, 'utf8'); } catch { return; }
  const line = SHIM_LINE.exec(script);
  // A launcher that sets variables for its program is left to cmd.exe. pnpm's NODE_PATH lists folders Node searches anyway.
  if (!line || /^\s*@SET(?!\s+"?(?:NODE_PATH|PATHEXT)=)\s/im.test(script)) return;
  const target = join(dirname(shim), ...line[4]!.split('\\'));
  const interpreter = line[1] ? /SET "_prog=([\w.-]+)"/i.exec(script)?.[1] : line[2];
  if (!interpreter) return !line[1] && WINDOWS_NATIVE.test(target) ? [target] : undefined;
  const beside = join(dirname(shim), `${interpreter}.exe`);
  const program = existsSync(beside) ? beside : findWindowsCommand(interpreter, env);
  return program && WINDOWS_NATIVE.test(program) ? [program, ...line[3]!.split(' ').filter(Boolean), target] : undefined;
}

/**
 * What to start for a command and its arguments. Windows starts only `.exe` and `.com` files itself, so a name is looked
 * up first, and an npm or pnpm launcher is replaced by the program it runs: `cmd.exe` cannot pass on quotes, percent signs
 * or line breaks. Any other script goes through `cmd.exe`, with `args` as one ready command line, the form `node-pty` takes too.
 */
export function resolveCommand(
  command: string, args: readonly string[], env: NodeJS.ProcessEnv, platform = process.platform,
): { file: string; args: string[] | string } {
  if (platform !== 'win32') return { file: command, args: [...args] };
  const found = findWindowsCommand(command, env) ?? (WINDOWS_NATIVE.test(command) ? command : undefined);
  if (found && WINDOWS_NATIVE.test(found)) return { file: found, args: [...args] };
  const [file, ...before] = found ? shimTarget(found, env) ?? [] : [];
  if (file) return { file, args: [...before, ...args] };
  if (!found && args.some((arg) => CMD_UNSAFE.test(arg))) throw new Error(`没有找到 ${command} 命令`);
  return { file: envValue(env, 'ComSpec') || 'cmd.exe', args: `/d /s /c "${[found ?? command, ...args].map(quoteWindowsCommandArg).join(' ')}"` };
}

/**
 * Quote one Windows executable or argument for `cmd.exe /d /s /c` so spaces and cmd metacharacters
 * stay in one argv entry. Rejects `"`, `%`, and line breaks because cmd.exe does not honor `\"`
 * escaping and expands `%VAR%` even inside double quotes.
 */
export function quoteWindowsCommandArg(value: string): string {
  if (CMD_UNSAFE.test(value)) {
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
  // On Windows, explicit shell lines run verbatim via cmd.exe, and `resolveCommand` finds the program for the rest.
  let proc: ChildProcess;
  if (windows) {
    if (opts.shell) {
      proc = spawn(command, [...args], { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], shell: true, windowsHide: true });
    } else {
      const { file, args: resolved } = resolveCommand(command, args, env);
      proc = typeof resolved === 'string'
        ? spawn(file, [resolved], { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], windowsVerbatimArguments: true, windowsHide: true })
        : spawn(file, resolved, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    }
  } else {
    const spawnId = randomUUID();
    const argv = opts.shell ? ['/bin/sh', '-c', command, ...args] : [command, ...args];
    // macOS hides environment data for protected system binaries such as /bin/sh.
    // The watchdog also exposes its spawn ID in its args so outer watchdogs can spot it.
    proc = spawn('/bin/sh', ['-c', POSIX_LAUNCH, 'hostlet', `HOSTLET_SPAWN_ID=${spawnId}`, ...argv], {
      cwd, env: { ...env, HOSTLET_SPAWN_ID: spawnId }, stdio: ['pipe', 'pipe', 'pipe', 'pipe'], detached: true, windowsHide: true,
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
      // Once the root exits, taskkill cannot identify its original tree by PID.
      spawnSync('taskkill', ['/pid', String(proc.pid), '/T', ...(force ? ['/F'] : [])], { windowsHide: true });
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

export interface CommandOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  /** Milliseconds until the command and what it started are ended. */
  timeout: number;
  /** Optional stdin payload for a short-lived command. */
  input?: string;
  /** Maximum captured stdout bytes before the process tree is stopped. */
  maxBuffer?: number;
}

export interface SyncCommandOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  /** Milliseconds until the command is ended. */
  timeout: number;
}

/** Merge child-process environment layers, respecting Windows' case-insensitive variable names. */
export function mergeEnv(layers: readonly (NodeJS.ProcessEnv | undefined)[], platform: NodeJS.Platform = process.platform): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const layer of layers) {
    if (!layer) continue;
    for (const [name, value] of Object.entries(layer)) {
      if (platform === 'win32') {
        const upper = name.toUpperCase();
        for (const existing of Object.keys(out)) if (existing.toUpperCase() === upper) delete out[existing];
      }
      out[name] = value;
    }
  }
  return out;
}

/** Whether environment variable names compare case-insensitively on the target platform. */
export function envCaseInsensitive(platform: NodeJS.Platform = process.platform): boolean {
  return platform === 'win32';
}

/**
 * Run a command to its end and return what it printed. It is started as `startChild` starts one, so a Windows `.cmd`
 * shim runs too. A failed start, a non-zero exit or a timeout rejects, and the error carries `code`, `killed` and the
 * output, as the one of Node's `execFile` does.
 */
export async function runCommand(command: string, args: readonly string[], { timeout, input, maxBuffer = 10 * 1024 * 1024, ...options }: CommandOptions): Promise<{ stdout: string; stderr: string }> {
  let stdout = '';
  let stdoutBytes = 0;
  let exceeded = false;
  let killed = false;
  const child = startChild(command, args, { ...options, onLine() {} });
  child.proc.stdout!.on('data', (chunk: string) => {
    stdout += chunk;
    stdoutBytes += Buffer.byteLength(chunk);
    if (!exceeded && stdoutBytes > maxBuffer) {
      exceeded = true;
      void child.stop(true);
    }
  });
  if (input === undefined) child.proc.stdin!.end();
  else child.proc.stdin!.end(input);
  const timer = setTimeout(() => {
    killed = true;
    void child.stop(true);
  }, timeout);
  const { code, stderr } = await child.exited;
  clearTimeout(timer);
  if (code === 0 && !killed && !exceeded) return { stdout, stderr };
  throw Object.assign(new Error(`${command} ${exceeded ? 'output too large' : killed ? 'timed out' : `ended with ${code ?? 'no exit code'}`}`), {
    code: exceeded ? 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' : code, killed, stdout, stderr,
  });
}

/** Synchronous counterpart for small platform checks that cannot yield to an async caller. */
export function runCommandSync(command: string, args: readonly string[], { cwd, env, timeout }: SyncCommandOptions): { stdout: string; stderr: string } {
  const windows = process.platform === 'win32';
  const resolved = windows ? resolveCommand(command, args, env) : { file: command, args: [...args] as string[] | string };
  const result = typeof resolved.args === 'string'
    ? spawnSync(resolved.file, [resolved.args], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], windowsVerbatimArguments: true, windowsHide: true, timeout, encoding: 'utf8' })
    : spawnSync(resolved.file, resolved.args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, timeout, encoding: 'utf8' });
  const stdout = String(result.stdout ?? '');
  const stderr = String(result.stderr ?? '');
  const spawnError = result.error as (Error & { code?: string }) | undefined;
  const timedOut = spawnError?.code === 'ETIMEDOUT' || result.signal !== null;
  if (result.status === 0 && !result.error) return { stdout, stderr };
  throw Object.assign(new Error(`${command} ${timedOut ? 'timed out' : `ended with ${result.status ?? 'no exit code'}`}`), {
    code: spawnError?.code ?? result.status,
    killed: timedOut,
    stdout,
    stderr,
  });
}

/** Whether `command` can be started from PATH. */
export function onPath(command: string, env: NodeJS.ProcessEnv): Promise<boolean> {
  const probe = process.platform === 'win32' ? 'where' : 'which';
  return new Promise((resolve) => {
    const proc = spawn(probe, [command], { stdio: 'ignore', env, windowsHide: true });
    proc.once('error', () => resolve(false));
    proc.once('exit', (code) => resolve(code === 0));
  });
}

const lineOptions = { encoding: 'utf8', timeout: 8000, shell: process.platform === 'win32' } as const;
const firstNonblank = (stdout: string) => stdout.split(/\r?\n/).find((line) => line.trim())?.trim();

/** First line a command prints, or undefined when it cannot run. */
export function firstLine(command: string, args: readonly string[], env: NodeJS.ProcessEnv): Promise<string | undefined> {
  return new Promise((resolve) => {
    const proc = execFile(command, args, { ...lineOptions, env, windowsHide: true }, (error, stdout) => {
      resolve(error ? undefined : firstNonblank(stdout));
    });
    proc.stdin!.end();
  });
}

/** Synchronous first-line probe with the same timeout and output rules. */
export function firstLineSync(command: string, args: readonly string[], env: NodeJS.ProcessEnv): string | undefined {
  const result = spawnSync(command, [...args], { ...lineOptions, env, windowsHide: true });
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
