import {
  chmodSync, createReadStream, createWriteStream, existsSync, lstatSync, mkdirSync,
  readdirSync, readFileSync, readlinkSync, realpathSync, rmdirSync, symlinkSync,
  unlinkSync, writeFileSync,
} from 'node:fs';
import { execFileSync } from 'node:child_process';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { removePath, removePathSync, renamePath } from '#platform';
import { openStorage } from './storage.ts';
import { errorText, log } from './util.ts';

const PENDING_FILE = 'pending-migration.json';
const HOME_LOCK = '.hostlet.lock';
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
  /** Host code actually loaded, independent of the data root and plugin installation directories. */
  readonly codeRoot: string;
  readonly codeMode: 'source' | 'package';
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
  return rel !== '' && rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel);
}

/** Resolve existing ancestors too: a not-yet-created destination may be under a link back into the source. */
function physicalPath(path: string): string {
  if (existsSync(path) || dirname(path) === path) return realpathSync.native(path);
  return join(physicalPath(dirname(path)), basename(path));
}

/** Validate a directory move destination. Same path as `from` is allowed (cancels any pending move). */
export function validateMigrationTarget(from: string, to: string, kind: 'home' | 'topics'): { ok: true; resolved: string; same: boolean } | { ok: false; code: PathValidationError } {
  const trimmed = to.trim();
  if (!trimmed || !isAbsolute(trimmed)) return { ok: false, code: 'pathAbsolute' };
  const resolved = resolve(trimmed);
  const resolvedFrom = resolve(from);
  const source = physicalPath(resolvedFrom);
  const destination = physicalPath(resolved);
  if (source === destination) return { ok: true, resolved: resolvedFrom, same: true };
  if (isSubpath(resolvedFrom, resolved) || isSubpath(resolved, resolvedFrom)
    || isSubpath(source, destination) || isSubpath(destination, source)) return { ok: false, code: 'pathOverlap' };
  const info = lstatSync(resolved, { throwIfNoEntry: false });
  if (info && !info.isDirectory()) return { ok: false, code: 'pathNotDir' };
  if (info && readdirSync(resolved).some(name => kind !== 'home' || name !== HOME_LOCK)) return { ok: false, code: 'pathNotEmpty' };
  return { ok: true, resolved, same: false };
}

const CLI_USAGE = 'Usage: hostlet [--home <dir>] [--check]';

/** Strictly parse the host entry arguments before resolving or touching any data directory. */
function parseCliArgs(argv: readonly string[]): { home?: string; checkOnly: boolean } {
  let home: string | undefined;
  let checkOnly = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--check') {
      if (checkOnly) throw new Error(`duplicate argument: --check\n${CLI_USAGE}`);
      checkOnly = true;
      continue;
    }
    if (arg === '--home') {
      if (home !== undefined) throw new Error(`duplicate argument: --home\n${CLI_USAGE}`);
      const value = argv[i + 1];
      if (value === undefined || !value.trim() || value.startsWith('--')) throw new Error(`--home requires a directory\n${CLI_USAGE}`);
      home = value;
      i++;
      continue;
    }
    throw new Error(`unknown argument: ${arg}\n${CLI_USAGE}`);
  }
  return { home, checkOnly };
}

function resolveRoots(argv: readonly string[]) {
  const { home: cliHome, checkOnly } = parseCliArgs(argv);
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
    checkOnly,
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

async function cleanupTarget(to: string, existedBefore: boolean, keep?: string): Promise<void> {
  try {
    if (!existsSync(to)) return;
    if (!existedBefore) {
      await removePath(to, { recursive: true, force: true });
      return;
    }
    for (const entry of readdirSync(to)) {
      if (entry === keep) continue;
      await removePath(join(to, entry), { recursive: true, force: true });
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
  const check = validateMigrationTarget(from, to, 'topics');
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
      await renamePath(from, target);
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
    try { await removePath(from, { recursive: true, force: true }); } catch (error) { log('storage', `移除旧主题目录失败：${from}`, errorText(error)); }
    return { target: 'topics', from, to: target, ok: true };
  } catch (error) {
    await cleanupTarget(target, existedBefore);
    const timedOut = error instanceof MigrationTimeoutError || controller.signal.aborted;
    return { target: 'topics', from, to: target, ok: false, timedOut, error: timedOut ? 'timeout' : errorText(error) };
  } finally {
    clearTimeout(timer);
  }
}

async function migrateHome(from: string, to: string, bootstrapRoot: string, opts: Required<Pick<MigrationOptions, 'timeoutMs'>> & MigrationOptions): Promise<MigrationOutcome> {
  const check = validateMigrationTarget(from, to, 'home');
  if (!check.ok) return { target: 'home', from, to, ok: false, error: check.code };
  if (check.same) return { target: 'home', from, to: check.resolved, ok: true };
  if (!existsSync(from)) return { target: 'home', from, to: check.resolved, ok: false, error: 'sourceMissing' };

  const target = check.resolved;
  // The two lock files belong to the directories. Neither moving data nor rollback may replace either inode.
  const skip = new Set(['.env', PENDING_FILE, HOME_LOCK]);
  const keepBootstrap = physicalPath(from) === physicalPath(bootstrapRoot);

  const commitEnv = () => {
    const fromEnv = join(from, '.env');
    const toEnv = join(target, '.env');
    if (existsSync(fromEnv)) copyNonHomeEnvEntries(fromEnv, toEnv);
    mkdirSync(bootstrapRoot, { recursive: true });
    updateEnvFile(join(bootstrapRoot, '.env'), 'HOSTLET_HOME', target === bootstrapRoot ? null : target);
    if (!keepBootstrap) {
      try { removePathSync(fromEnv, { force: true }); } catch (error) { log('storage', `清理旧配置失败：${fromEnv}`, errorText(error)); }
    }
  };

  if (!opts.forceCopy) {
    const moved: string[] = [];
    let crossDevice = false;
    try {
      for (const entry of readdirSync(from, { withFileTypes: true })) {
        if (skip.has(entry.name)) continue;
        await renamePath(join(from, entry.name), join(target, entry.name));
        moved.push(entry.name);
      }
      commitEnv();
      return { target: 'home', from, to: target, ok: true };
    } catch (error) {
      for (const name of moved.reverse()) {
        try { await renamePath(join(target, name), join(from, name)); } catch { /* best-effort rollback */ }
      }
      if ((error as NodeJS.ErrnoException).code === 'EXDEV') {
        crossDevice = true;
      } else {
        await cleanupTarget(target, true, HOME_LOCK);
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
      try { await removePath(join(from, entry.name), { recursive: true, force: true }); } catch (error) { log('storage', `清理旧数据项失败：${entry.name}`, errorText(error)); }
    }
    return { target: 'home', from, to: target, ok: true };
  } catch (error) {
    await cleanupTarget(target, true, HOME_LOCK);
    const timedOut = error instanceof MigrationTimeoutError || controller.signal.aborted;
    return { target: 'home', from, to: target, ok: false, timedOut, error: timedOut ? 'timeout' : errorText(error) };
  } finally {
    clearTimeout(timer);
  }
}

class HomeInUse extends Error {}

/** The file stays in its directory for good. The exclusive transaction, never its presence, denotes ownership. */
function lockHome(path: string) {
  mkdirSync(path, { recursive: true });
  const root = realpathSync.native(path);
  const file = join(root, HOME_LOCK);
  const info = lstatSync(file, { throwIfNoEntry: false });
  if (info && (!info.isFile() || info.size !== 0 || info.nlink !== 1 || !readdirSync(root).includes(HOME_LOCK))) {
    throw new Error(`Invalid hostlet lock file: ${file}`);
  }
  const db = new DatabaseSync(file);
  try {
    // No writes and no on-disk journal to move. A process exit also releases the OS lock.
    db.exec('PRAGMA journal_mode = MEMORY; BEGIN EXCLUSIVE;');
  } catch (error) {
    db.close();
    if ((error as { errcode?: number }).errcode !== 5) throw error; // SQLITE_BUSY
    throw new HomeInUse(`another hostlet is already running on ${root} / 数据目录已被另一个宿主占用：${root}`, { cause: error });
  }
  return { root, release: () => db.close() };
}

type HomeLock = ReturnType<typeof lockHome>;

/** Contention keeps the request pending. Other invalid destinations follow the normal migration failure path. */
function reserveDestination(from: string, to: string): HomeLock | MigrationOutcome {
  const move = { target: 'home' as const, from, to };
  try {
    const check = validateMigrationTarget(from, to, 'home');
    if (check.ok) return check.same ? { ...move, ok: true } : lockHome(to);
    // An in-use home usually already contains data. Check for a live owner before rejecting it as nonempty.
    if (existsSync(join(to, HOME_LOCK))) lockHome(to).release();
    return { ...move, ok: false, error: check.code };
  } catch (error) {
    if (error instanceof HomeInUse) throw error;
    return { ...move, ok: false, error: errorText(error) };
  }
}

/** Take the source before reading pending work, and both ends before consuming it or moving any files. */
export async function prepareHome(argv: readonly string[] = process.argv.slice(2), options: MigrationOptions = {}) {
  const source = lockHome(resolveRoots(argv).root);
  let destination: HomeLock | undefined;
  let keep: HomeLock | undefined;
  try {
    // A different process may have committed a redirect between reading .env and acquiring the source.
    const initial = resolveRoots(argv);
    if (realpathSync.native(initial.root) !== source.root) throw new Error('Hostlet home changed during startup');
    const pending = initial.checkOnly ? null : readPending(initial.root);
    const outcomes: MigrationOutcome[] = [];
    if (pending) {
      const to = initial.homeLocked ? undefined : pending.home;
      const move = to ? reserveDestination(initial.root, to) : undefined;
      if (move && 'release' in move) destination = move;

      // Consume once so a crash mid-migration never loops on subsequent boots.
      writePending(initial.root, null);
      const timeoutMs = options.timeoutMs ?? parseTimeout(process.env.HOSTLET_MIGRATION_TIMEOUT_MS, DEFAULT_MIGRATION_TIMEOUT_MS);
      const runOpts = { ...options, timeoutMs };
      if (pending.topics && !initial.topicsLocked) {
        // A separately configured topics tree must never carry a locked home along with it.
        const tree = physicalPath(initial.topicsDir);
        const containsHome = (root: string) => tree === root || isSubpath(tree, root);
        const outcome: MigrationOutcome = containsHome(source.root) || (destination && containsHome(destination.root))
          ? { target: 'topics', from: initial.topicsDir, to: pending.topics, ok: false, error: 'pathOverlap' }
          : await migrateTopics(initial.topicsDir, pending.topics, initial.root, runOpts);
        outcomes.push(outcome);
        if (!outcome.ok) log('storage', `主题目录迁移未完成（${outcome.from} -> ${outcome.to}）`, outcome.error ?? 'unknown');
      }
      if (to && move) {
        const outcome = 'ok' in move ? move : await migrateHome(initial.root, to, initial.bootstrapRoot, runOpts);
        outcomes.push(outcome);
        if (!outcome.ok) log('storage', `数据目录迁移未完成（${outcome.from} -> ${outcome.to}）`, outcome.error ?? 'unknown');
      }
    }

    const roots = pending ? resolveRoots(argv) : initial;
    const held = destination && outcomes.some(outcome => outcome.target === 'home' && outcome.ok) ? destination : source;
    if (realpathSync.native(roots.root) !== held.root) throw new Error('Hostlet home changed during migration');
    const home = openResolvedHome(roots, outcomes);
    keep = held;
    return { home, release: held.release };
  } finally {
    if (keep !== source) source.release();
    if (keep !== destination) destination?.release();
  }
}

// Both src/core/home.ts and dist/core/home.js live two directories below the host root.
const codeRoot = resolve(fileURLToPath(new URL('../../', import.meta.url)));

/** Read with the startup modules, before a data migration can wait on I/O. */
function readBootCode(): Pick<Home, 'codeCommit' | 'codeCommitClean' | 'codeVersion'> {
  if (!existsSync(join(codeRoot, '.git'))) {
    return { codeVersion: JSON.parse(readFileSync(join(codeRoot, 'package.json'), 'utf8')).version };
  }
  const git = (...args: string[]) => execFileSync('git', ['--no-optional-locks', '-C', codeRoot, ...args], {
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
  return openResolvedHome(resolveRoots(argv), migrations);
}

function openResolvedHome(roots: ReturnType<typeof resolveRoots>, migrations: readonly MigrationOutcome[]): Home {
  const { bootstrapRoot, root, env, topicsDir, homeLocked, topicsLocked, checkOnly } = roots;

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
    codeRoot,
    codeMode: import.meta.filename.endsWith('.ts') ? 'source' : 'package',
    root,
    bootstrapRoot,
    topicsDir,
    checkOnly,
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

/**
 * Matches Windows path roots using either `\` or `/` separators:
 * - Drive root: `C:\...` or `C:/...` (both hand-written `C:\...` and JSON-escaped `C:\\...`)
 * - Raw UNC / device root: `\\host\...`, `\\host/...`, `//host\...`, `//host/...`
 *   (JSON-escaped `\\host...` starts with `\\\\`, so it falls through directly to `JSON.parse`.)
 */
const WINDOWS_PATH_PREFIX = /^(?:[A-Za-z]:[\\/]|(?:\\\\|\/\/)[^\\/]+[\\/])/;

/** True when every backslash in a double-quoted Windows path is paired (`\\`), as `formatEnvValue` writes it. */
function isEscapedWindowsPath(inner: string): boolean {
  if (inner.startsWith('\\\\')) return false;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]!;
    if (ch === '"' || inner.charCodeAt(i) < 0x20) return false;
    if (ch === '\\' && inner[++i] !== '\\') return false;
  }
  return true;
}

function parseEnvValue(raw: string): string {
  if (raw.length >= 2 && raw.startsWith('"') && raw.endsWith('"')) {
    const inner = raw.slice(1, -1);
    if (WINDOWS_PATH_PREFIX.test(inner) && !isEscapedWindowsPath(inner)) return inner;
    try {
      const parsed: unknown = JSON.parse(raw);
      if (typeof parsed === 'string') return parsed;
    } catch {
      // Keep hand-written double-quoted values with non-JSON backslashes literal.
    }
    return inner;
  }
  if (raw.length >= 2 && raw.startsWith("'") && raw.endsWith("'")) {
    return raw.slice(1, -1);
  }
  return raw;
}

export function readEnv(file: string): Record<string, string> {
  if (!existsSync(file)) return {};
  const out: Record<string, string> = {};
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const match = /^[ \t\uFEFF]*([A-Z0-9_]+)[ \t]*=[ \t]*(.*?)[ \t]*$/s.exec(line);
    if (match) out[match[1]!] = parseEnvValue(match[2]!);
  }
  return out;
}

function formatEnvValue(value: string): string {
  return /[\x00-\x1f\s#"'\\]/.test(value) ? JSON.stringify(value) : value;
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
