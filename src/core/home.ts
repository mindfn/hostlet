import {
  chmodSync, createReadStream, createWriteStream, existsSync, lstatSync, mkdirSync,
  readdirSync, readFileSync, readlinkSync, renameSync, rmdirSync, rmSync, symlinkSync,
  unlinkSync, writeFileSync,
} from 'node:fs';
import { execFileSync } from 'node:child_process';
import { homedir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { openStorage } from './storage.ts';
import { errorText, log } from './util.ts';

const PENDING_FILE = 'pending-migration.json';
export const DEFAULT_MIGRATION_TIMEOUT_MS = 60_000;

export interface PendingMigration {
  home?: string;
  topics?: string;
  requestedAt: number;
}

export interface MigrationOutcome {
  target: 'home' | 'topics';
  from: string;
  to: string;
  ok: boolean;
  timedOut?: boolean;
  error?: string;
}

export interface HomeLocations {
  /** Active runtime data directory for this running host. */
  home: string;
  /** Active topics root directory for this running host. */
  topics: string;
  /** Configured target paths that will take effect on next start (may differ from active until restart). */
  configured: {
    home: string;
    topics: string;
    homeLocked?: 'env';
    topicsLocked?: 'env';
  };
}

export interface Home {
  /** The data root. Host runtime state lives under it. */
  root: string;
  /** Bootstrap root from `--home` / `HOSTLET_HOME` / default `~/.hostlet` before following `.env` `HOSTLET_HOME`. */
  bootstrapRoot: string;
  /** The topics tree directory. Defaults to `<root>/topics`, or can be configured independently via `HOSTLET_TOPICS_DIR`. */
  topicsDir: string;
  /** This start checks that the host can load and then exits. */
  checkOnly: boolean;
  path(...parts: string[]): string;
  topicsPath(...parts: string[]): string;
  storage: ReturnType<typeof openStorage>;
  /** `.env` entries: the few settings that only take effect on restart. */
  env: Record<string, string>;
  /** Directory migration outcomes recorded during startup before services booted. */
  migrations: readonly MigrationOutcome[];
  /** The commit of the code this process started from, when it runs from a repository; what is on disk later may differ. */
  codeCommit?: string;
  /** Whether that commit describes the worktree at startup. */
  codeCommitClean?: boolean;
  /** The installed package version at startup, when this host does not run from a repository. */
  codeVersion?: string;
  /** Configured directory targets (mutable when user schedules or cancels a directory migration before restart). */
  locations(): HomeLocations;
  setLocation(target: 'home' | 'topics', nextPath: string): HomeLocations & { restartRequired: boolean };
}

export type PathValidationError = 'pathAbsolute' | 'pathNotDir' | 'pathOverlap' | 'pathNotEmpty';

function isSubpath(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}

/** Validate a directory move destination. Same path as `from` is allowed (cancels any pending move). */
export function validateMigrationTarget(from: string, to: string): { ok: true; resolved: string; same: boolean } | { ok: false; code: PathValidationError } {
  const trimmed = to.trim();
  if (!trimmed || !isAbsolute(trimmed)) return { ok: false, code: 'pathAbsolute' };
  const resolvedFrom = resolve(from);
  const resolved = resolve(trimmed);
  if (resolved === resolvedFrom) return { ok: true, resolved, same: true };
  if (isSubpath(resolvedFrom, resolved) || isSubpath(resolved, resolvedFrom)) return { ok: false, code: 'pathOverlap' };
  const info = lstatSync(resolved, { throwIfNoEntry: false });
  if (info && !info.isDirectory()) return { ok: false, code: 'pathNotDir' };
  if (info && readdirSync(resolved).length > 0) return { ok: false, code: 'pathNotEmpty' };
  return { ok: true, resolved, same: false };
}

function resolveRoots(argv: readonly string[]) {
  const flag = argv.indexOf('--home');
  const cliHome = flag >= 0 && argv[flag + 1] ? argv[flag + 1]! : undefined;
  const envHome = !cliHome && process.env.HOSTLET_HOME?.trim() ? process.env.HOSTLET_HOME.trim() : undefined;
  const bootstrapRoot = resolve(cliHome ?? envHome ?? join(homedir(), '.hostlet'));
  const bootstrapEnv = readEnv(join(bootstrapRoot, '.env'));
  const redirected = !envHome && bootstrapEnv.HOSTLET_HOME?.trim() ? resolve(bootstrapEnv.HOSTLET_HOME.trim()) : undefined;
  const root = redirected ?? bootstrapRoot;
  const env = root === bootstrapRoot ? bootstrapEnv : readEnv(join(root, '.env'));

  const envTopics = process.env.HOSTLET_TOPICS_DIR?.trim() ? process.env.HOSTLET_TOPICS_DIR.trim() : undefined;
  const configuredTopicsRaw = envTopics ?? (env.HOSTLET_TOPICS_DIR?.trim() || undefined);
  const topicsDir = resolve(configuredTopicsRaw ?? join(root, 'topics'));
  return {
    bootstrapRoot,
    root,
    env,
    topicsDir,
    homeLocked: envHome ? ('env' as const) : undefined,
    topicsLocked: envTopics ? ('env' as const) : undefined,
  };
}

function readPending(root: string): PendingMigration | null {
  const file = join(root, PENDING_FILE);
  if (!existsSync(file)) return null;
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as Partial<PendingMigration>;
    if (!parsed || typeof parsed !== 'object') return null;
    const out: PendingMigration = { requestedAt: typeof parsed.requestedAt === 'number' ? parsed.requestedAt : Date.now() };
    if (typeof parsed.home === 'string' && parsed.home.trim()) out.home = resolve(parsed.home.trim());
    if (typeof parsed.topics === 'string' && parsed.topics.trim()) out.topics = resolve(parsed.topics.trim());
    return out.home || out.topics ? out : null;
  } catch {
    return null;
  }
}

function writePending(root: string, pending: PendingMigration | null): void {
  const file = join(root, PENDING_FILE);
  if (!pending || (!pending.home && !pending.topics)) {
    if (existsSync(file)) unlinkSync(file);
    return;
  }
  writeFileSync(file, `${JSON.stringify(pending, null, 2)}\n`, 'utf8');
}

export interface MigrationOptions {
  timeoutMs?: number;
  /** Test hook: bypass same-filesystem atomic rename and exercise the streaming copy + timeout path. */
  forceCopy?: boolean;
  /** Test hook: optional per-file delay in ms during streaming copy to deterministically exercise timeout handling. */
  copyDelayMs?: number;
}

class MigrationTimeoutError extends Error {
  constructor() {
    super('MIGRATION_TIMEOUT');
  }
}

async function copyFileAbortable(src: string, dst: string, mode: number, signal: AbortSignal, delayMs?: number): Promise<void> {
  if (signal.aborted) throw new MigrationTimeoutError();
  if (delayMs && delayMs > 0) {
    await new Promise<void>((resolveDelay, rejectDelay) => {
      const onAbort = () => {
        clearTimeout(timer);
        rejectDelay(new MigrationTimeoutError());
      };
      const timer = setTimeout(() => {
        signal.removeEventListener('abort', onAbort);
        resolveDelay();
      }, delayMs);
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }
  try {
    await pipeline(createReadStream(src), createWriteStream(dst, { mode }), { signal });
    try { chmodSync(dst, mode & 0o777); } catch { /* ignore unsupported mode changes */ }
  } catch (error) {
    if (signal.aborted) throw new MigrationTimeoutError();
    throw error;
  }
}

async function copyTreeAbortable(
  from: string,
  to: string,
  signal: AbortSignal,
  skipTopLevel: ReadonlySet<string>,
  delayMs?: number,
  topLevel = true,
): Promise<void> {
  if (signal.aborted) throw new MigrationTimeoutError();
  mkdirSync(to, { recursive: true });
  for (const entry of readdirSync(from, { withFileTypes: true })) {
    if (signal.aborted) throw new MigrationTimeoutError();
    if (topLevel && skipTopLevel.has(entry.name)) continue;
    const src = join(from, entry.name);
    const dst = join(to, entry.name);
    const info = lstatSync(src);
    if (info.isSymbolicLink()) {
      symlinkSync(readlinkSync(src), dst);
    } else if (info.isDirectory()) {
      await copyTreeAbortable(src, dst, signal, skipTopLevel, delayMs, false);
    } else if (info.isFile()) {
      await copyFileAbortable(src, dst, info.mode, signal, delayMs);
    }
  }
}

function cleanupTarget(to: string, existedBefore: boolean): void {
  try {
    if (!existsSync(to)) return;
    if (!existedBefore) {
      rmSync(to, { recursive: true, force: true });
      return;
    }
    for (const entry of readdirSync(to)) {
      rmSync(join(to, entry), { recursive: true, force: true });
    }
  } catch (error) {
    log('storage', `清理未完成迁移目标目录失败：${to}`, errorText(error));
  }
}

function parseTimeout(raw: string | undefined, fallback: number): number {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function copyNonHomeEnvEntries(fromEnvFile: string, toEnvFile: string): void {
  const entries = readEnv(fromEnvFile);
  for (const [key, value] of Object.entries(entries)) {
    if (key === 'HOSTLET_HOME') continue;
    updateEnvFile(toEnvFile, key, value);
  }
}

async function migrateTopics(from: string, to: string, activeRoot: string, opts: Required<Pick<MigrationOptions, 'timeoutMs'>> & MigrationOptions): Promise<MigrationOutcome> {
  const check = validateMigrationTarget(from, to);
  if (!check.ok) return { target: 'topics', from, to, ok: false, error: check.code };
  if (check.same) return { target: 'topics', from, to: check.resolved, ok: true };
  if (!existsSync(from)) return { target: 'topics', from, to: check.resolved, ok: false, error: 'sourceMissing' };

  const target = check.resolved;
  const existedBefore = existsSync(target);
  const commitEnv = () => {
    const defaultTopics = join(activeRoot, 'topics');
    updateEnvFile(join(activeRoot, '.env'), 'HOSTLET_TOPICS_DIR', target === defaultTopics ? null : target);
  };

  if (!opts.forceCopy) {
    try {
      mkdirSync(dirname(target), { recursive: true });
      if (existedBefore) rmdirSync(target);
      renameSync(from, target);
      commitEnv();
      return { target: 'topics', from, to: target, ok: true };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EXDEV') {
        if (existedBefore && !existsSync(target)) {
          try { mkdirSync(target, { recursive: true }); } catch { /* ignore */ }
        }
        return { target: 'topics', from, to: target, ok: false, error: errorText(error) };
      }
      if (existedBefore && !existsSync(target)) mkdirSync(target, { recursive: true });
    }
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new MigrationTimeoutError()), opts.timeoutMs);
  timer.unref?.();
  try {
    await copyTreeAbortable(from, target, controller.signal, new Set(), opts.copyDelayMs);
    commitEnv();
    try { rmSync(from, { recursive: true, force: true }); } catch (error) { log('storage', `移除旧主题目录失败：${from}`, errorText(error)); }
    return { target: 'topics', from, to: target, ok: true };
  } catch (error) {
    cleanupTarget(target, existedBefore);
    const timedOut = error instanceof MigrationTimeoutError || controller.signal.aborted;
    return { target: 'topics', from, to: target, ok: false, timedOut, error: timedOut ? 'timeout' : errorText(error) };
  } finally {
    clearTimeout(timer);
  }
}

async function migrateHome(from: string, to: string, bootstrapRoot: string, opts: Required<Pick<MigrationOptions, 'timeoutMs'>> & MigrationOptions): Promise<MigrationOutcome> {
  const check = validateMigrationTarget(from, to);
  if (!check.ok) return { target: 'home', from, to, ok: false, error: check.code };
  if (check.same) return { target: 'home', from, to: check.resolved, ok: true };
  if (!existsSync(from)) return { target: 'home', from, to: check.resolved, ok: false, error: 'sourceMissing' };

  const target = check.resolved;
  const existedBefore = existsSync(target);
  const skip = new Set(['.env', PENDING_FILE]);

  const commitEnv = () => {
    const fromEnv = join(from, '.env');
    const toEnv = join(target, '.env');
    if (existsSync(fromEnv)) copyNonHomeEnvEntries(fromEnv, toEnv);
    mkdirSync(bootstrapRoot, { recursive: true });
    updateEnvFile(join(bootstrapRoot, '.env'), 'HOSTLET_HOME', target === bootstrapRoot ? null : target);
  };

  if (!opts.forceCopy) {
    const moved: string[] = [];
    let crossDevice = false;
    try {
      mkdirSync(target, { recursive: true });
      for (const entry of readdirSync(from, { withFileTypes: true })) {
        if (skip.has(entry.name)) continue;
        renameSync(join(from, entry.name), join(target, entry.name));
        moved.push(entry.name);
      }
      commitEnv();
      if (from !== bootstrapRoot) {
        try { rmSync(from, { recursive: true, force: true }); } catch (error) { log('storage', `移除旧数据目录失败：${from}`, errorText(error)); }
      }
      return { target: 'home', from, to: target, ok: true };
    } catch (error) {
      for (const name of moved.reverse()) {
        try { renameSync(join(target, name), join(from, name)); } catch { /* best-effort rollback */ }
      }
      if ((error as NodeJS.ErrnoException).code === 'EXDEV') {
        crossDevice = true;
      } else {
        cleanupTarget(target, existedBefore);
        return { target: 'home', from, to: target, ok: false, error: errorText(error) };
      }
    }
    if (!crossDevice) return { target: 'home', from, to: target, ok: false, error: 'unknown' };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new MigrationTimeoutError()), opts.timeoutMs);
  timer.unref?.();
  try {
    await copyTreeAbortable(from, target, controller.signal, skip, opts.copyDelayMs);
    commitEnv();
    for (const entry of readdirSync(from, { withFileTypes: true })) {
      if (skip.has(entry.name)) continue;
      try { rmSync(join(from, entry.name), { recursive: true, force: true }); } catch (error) { log('storage', `清理旧数据项失败：${entry.name}`, errorText(error)); }
    }
    if (from !== bootstrapRoot) {
      try { rmSync(from, { recursive: true, force: true }); } catch { /* ignore */ }
    }
    return { target: 'home', from, to: target, ok: true };
  } catch (error) {
    cleanupTarget(target, existedBefore);
    const timedOut = error instanceof MigrationTimeoutError || controller.signal.aborted;
    return { target: 'home', from, to: target, ok: false, timedOut, error: timedOut ? 'timeout' : errorText(error) };
  } finally {
    clearTimeout(timer);
  }
}

/** Execute any scheduled directory migration before opening SQLite/plugins; failure or timeout never blocks startup. */
/**
 * The data roots a start may touch: the one the arguments and environment point at and, when a migration is pending,
 * the one it will move to. Both are locked before anything in either is touched.
 */
export function homeRoots(argv: readonly string[] = process.argv.slice(2)): string[] {
  const initial = resolveRoots(argv);
  const pending = argv.includes('--check') || initial.homeLocked ? null : readPending(initial.root);
  return pending?.home && pending.home !== initial.root ? [initial.root, pending.home] : [initial.root];
}

/**
 * One host per home, however it was started (a port, a socket, a desktop shell): an exclusive SQLite lock on the file
 * `<root>.lock` next to the home (outside it, so that moving the home never moves a held file), held until `release`.
 * The system releases it when the process ends, even when it is killed, so nothing is left behind.
 */
export function lockHome(root: string): () => void {
  mkdirSync(dirname(root), { recursive: true });
  const lock = new DatabaseSync(`${root}.lock`);
  try {
    lock.exec('PRAGMA journal_mode = OFF; PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE;');
  } catch (error) {
    lock.close();
    throw new Error(`another hostlet is already running on ${root} / ${root} 上已有一个 hostlet 在运行`, { cause: error });
  }
  let held = true;
  return () => {
    if (held) lock.close();
    held = false;
  };
}

export async function prepareHome(argv: readonly string[] = process.argv.slice(2), options: MigrationOptions = {}): Promise<Home> {
  if (argv.includes('--check')) return openHome(argv);
  const initial = resolveRoots(argv);
  const pending = readPending(initial.root);
  if (!pending) return openHome(argv);

  // Consume the pending marker immediately so a crash during migration never loops on subsequent boots.
  writePending(initial.root, null);

  const timeoutMs = options.timeoutMs ?? parseTimeout(process.env.HOSTLET_MIGRATION_TIMEOUT_MS, DEFAULT_MIGRATION_TIMEOUT_MS);
  const runOpts = { ...options, timeoutMs };
  const outcomes: MigrationOutcome[] = [];

  if (pending.topics && !initial.topicsLocked) {
    const outcome = await migrateTopics(initial.topicsDir, pending.topics, initial.root, runOpts);
    outcomes.push(outcome);
    if (!outcome.ok) log('storage', `主题目录迁移未完成（${outcome.from} -> ${outcome.to}）`, outcome.error ?? 'unknown');
  }
  if (pending.home && !initial.homeLocked) {
    const outcome = await migrateHome(initial.root, pending.home, initial.bootstrapRoot, runOpts);
    outcomes.push(outcome);
    if (!outcome.ok) log('storage', `数据目录迁移未完成（${outcome.from} -> ${outcome.to}）`, outcome.error ?? 'unknown');
  }

  return openHome(argv, outcomes);
}

/** Read with the startup modules, before a data migration can wait on I/O. */
function readBootCode(): Pick<Home, 'codeCommit' | 'codeCommitClean' | 'codeVersion'> {
  const dir = fileURLToPath(new URL('../../', import.meta.url));
  if (!existsSync(join(dir, '.git'))) {
    return { codeVersion: JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).version };
  }
  const git = (...args: string[]) => execFileSync('git', ['--no-optional-locks', '-C', dir, ...args], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
  });
  const boot: Pick<Home, 'codeCommit' | 'codeCommitClean' | 'codeVersion'> = {};
  try {
    boot.codeCommit = git('rev-parse', '--short', 'HEAD').trim() || undefined;
    boot.codeCommitClean = git('status', '--porcelain', '-z', '--untracked-files=normal', '--ignore-submodules=none') === '';
  } catch {
    // An unavailable worktree status does not invalidate the version label.
  }
  return boot;
}
const bootCode = readBootCode();

/** `--home <dir>` wins over `HOSTLET_HOME`; the default is `~/.hostlet`. */
export function openHome(argv: readonly string[] = process.argv.slice(2), migrations: readonly MigrationOutcome[] = []): Home {
  const { bootstrapRoot, root, env, topicsDir, homeLocked, topicsLocked } = resolveRoots(argv);

  for (const dir of ['', 'plugins', 'secrets']) {
    mkdirSync(join(root, dir), { recursive: true, ...(dir === 'secrets' ? { mode: 0o700 } : {}) });
  }
  mkdirSync(topicsDir, { recursive: true });

  const initialPending = readPending(root);
  let pendingHome = initialPending?.home;
  let pendingTopics = initialPending?.topics;

  const locations = (): HomeLocations => ({
    home: root,
    topics: topicsDir,
    configured: {
      home: pendingHome ?? root,
      topics: pendingTopics ?? topicsDir,
      ...(homeLocked ? { homeLocked } : {}),
      ...(topicsLocked ? { topicsLocked } : {}),
    },
  });

  const setLocation = (target: 'home' | 'topics', nextPath: string) => {
    const resolved = resolve(nextPath);
    if (target === 'home') {
      pendingHome = resolved === root ? undefined : resolved;
    } else {
      pendingTopics = resolved === topicsDir ? undefined : resolved;
    }
    const nextPending: PendingMigration | null = pendingHome || pendingTopics
      ? { ...(pendingHome ? { home: pendingHome } : {}), ...(pendingTopics ? { topics: pendingTopics } : {}), requestedAt: Date.now() }
      : null;
    writePending(root, nextPending);
    const next = locations();
    return { ...next, restartRequired: next.configured.home !== root || next.configured.topics !== topicsDir };
  };

  return {
    root,
    bootstrapRoot,
    topicsDir,
    checkOnly: argv.includes('--check'),
    path: (...parts) => join(root, ...parts),
    topicsPath: (...parts) => join(topicsDir, ...parts),
    env,
    migrations,
    ...bootCode,
    storage: openStorage(root),
    locations,
    setLocation,
  };
}

function readEnv(file: string): Record<string, string> {
  if (!existsSync(file)) return {};
  const out: Record<string, string> = {};
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const match = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
    if (match) out[match[1]!] = match[2]!.replace(/^(['"])(.*)\1$/, '$2');
  }
  return out;
}

function formatEnvValue(value: string): string {
  return /[\s#"'\\]/.test(value) ? JSON.stringify(value) : value;
}

export function updateEnvFile(file: string, key: string, value: string | null): void {
  const existing = existsSync(file) ? readFileSync(file, 'utf8').split(/\r?\n/) : [];
  if (existing.length && existing.at(-1) === '') existing.pop();
  const pattern = new RegExp(`^\\s*${key}\\s*=`);
  const nextLines: string[] = [];
  let replaced = false;
  for (const line of existing) {
    if (pattern.test(line)) {
      if (value !== null && !replaced) {
        nextLines.push(`${key}=${formatEnvValue(value)}`);
        replaced = true;
      }
      continue;
    }
    nextLines.push(line);
  }
  if (value !== null && !replaced) nextLines.push(`${key}=${formatEnvValue(value)}`);
  writeFileSync(file, nextLines.length ? `${nextLines.join('\n')}\n` : '', 'utf8');
}
