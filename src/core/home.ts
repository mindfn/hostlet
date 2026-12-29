import {
  chmodSync, createReadStream, createWriteStream, existsSync, lstatSync, mkdirSync,
  readdirSync, readFileSync, readlinkSync, realpathSync, rmdirSync, symlinkSync,
  unlinkSync, writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { removePath, removePathSync, renamePath, runCommandSync } from '#platform';
import { MigrationsPending, pendingMigrations } from './migrations.ts';
import { openStorage } from './storage.ts';
import { errorText, log } from './util.ts';

const PENDING_FILE = 'pending-migration.json';
const HOME_LOCK = '.hostlet.lock';
const MIGRATION_MANIFEST = '.hostlet-migration.json';
const IGNORED_EXTERNAL_ENTRIES = new Set(['.DS_Store', 'Thumbs.db', 'desktop.ini']);
export const RESERVED_HOME_ENTRIES = new Set([
  'data', 'backups', 'uploads', 'cache', 'tmp', 'cards',
  'settings.json', 'members.json', 'plugins.json', 'plugin-members.json',
  'owner-avatar.json', 'notes.jsonl', 'member-icons', 'plugins', 'prompts',
  'secrets', 'skills', 'logs', 'topics', 'hostlet.db', 'hostlet.db-wal',
  'hostlet.db-shm', 'data.db', 'data.db-wal', 'data.db-shm',
]);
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
  conflicts?: string[];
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
  /** Startup revision: the source commit or the installed build ID. A package version alone cannot identify a build. */
  readonly codeId?: string;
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
  /** The package version declared by the loaded host code, including source worktrees. */
  codeVersion?: string;
  /** Configured directory targets (mutable when user schedules or cancels a directory migration before restart). */
  locations(): HomeLocations;
  setLocation(target: 'home' | 'topics', nextPath: string): HomeLocations & { restartRequired: boolean };
}

export type PathValidationError = 'pathAbsolute' | 'pathNotDir' | 'pathOverlap' | 'pathConflict';

interface MigrationManifest {
  version: 1;
  foreign: string[];
}

interface MigrationCheckConflict {
  ok: false;
  code: 'pathConflict';
  conflicts: string[];
}

type MigrationTargetCheck =
  | { ok: true; resolved: string; same: boolean }
  | { ok: false; code: Exclude<PathValidationError, 'pathConflict'> }
  | MigrationCheckConflict;

function isMigrationBookkeeping(name: string, kind: 'home' | 'topics'): boolean {
  return name === MIGRATION_MANIFEST || name === HOME_LOCK || name === PENDING_FILE || (kind === 'home' && name === '.env')
    || isIgnoredExternalEntry(name);
}

function isIgnoredExternalEntry(name: string): boolean {
  const folded = name.toLowerCase();
  return [...IGNORED_EXTERNAL_ENTRIES].some(entry => entry.toLowerCase() === folded);
}

function nestedEntryName(root: string, nestedPath: string | undefined): string | undefined {
  if (!nestedPath) return undefined;
  const rootPhysical = physicalPath(root);
  const nestedPhysical = physicalPath(nestedPath);
  if (!isSubpath(rootPhysical, nestedPhysical)) return undefined;
  const first = relative(rootPhysical, nestedPhysical).split(sep)[0];
  return first || undefined;
}

function readMigrationManifest(root: string): MigrationManifest | undefined {
  const file = join(root, MIGRATION_MANIFEST);
  if (!existsSync(file)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as Partial<MigrationManifest>;
    if (parsed?.version !== 1 || !Array.isArray(parsed.foreign)
      || parsed.foreign.some(name => typeof name !== 'string' || !name || name.includes('/') || name.includes('\\') || name.includes('\0'))) return undefined;
    return { version: 1, foreign: [...new Set(parsed.foreign)] };
  } catch {
    return undefined;
  }
}

function migrationEntries(root: string, kind: 'home' | 'topics'): string[] {
  if (!existsSync(root)) return [];
  const foreign = new Set(readMigrationManifest(root)?.foreign ?? []);
  return readdirSync(root).filter(name => !isMigrationBookkeeping(name, kind) && !foreign.has(name));
}

function targetForeignEntries(root: string, kind: 'home' | 'topics', nestedPath?: string): string[] {
  if (!existsSync(root)) return [];
  const entries = readdirSync(root).filter(name => !isMigrationBookkeeping(name, kind));
  const nestedName = nestedEntryName(root, nestedPath);
  return entries.filter(name => name !== nestedName);
}

function migrationConflicts(
  from: string,
  to: string,
  kind: 'home' | 'topics',
  allowExistingEnv = false,
  nestedPath?: string,
): string[] {
  if (!existsSync(to)) return [];
  const destination = readdirSync(to);
  const sourceEntries = migrationEntries(from, kind);
  if (kind === 'home' && !allowExistingEnv && destination.includes('.env')) sourceEntries.push('.env');
  const conflicts: string[] = [];
  for (const sourceName of sourceEntries) {
    const exact = destination.find(name => name === sourceName);
    const folded = process.platform === 'darwin' || process.platform === 'win32'
      ? destination.find(name => name.toLowerCase() === sourceName.toLowerCase()) : undefined;
    const match = exact ?? folded;
    if (match) conflicts.push(match);
  }
  if (kind === 'home') {
    const nestedName = nestedEntryName(to, nestedPath);
    for (const name of RESERVED_HOME_ENTRIES) {
      const match = destination.find(entry => entry === name
        || ((process.platform === 'darwin' || process.platform === 'win32') && entry.toLowerCase() === name.toLowerCase()));
      if (match && match !== nestedName && !conflicts.includes(match)) conflicts.push(match);
    }
  }
  return conflicts;
}

function destinationNameConflict(to: string, name: string, kind: 'home' | 'topics'): string | undefined {
  const names = readdirSync(to);
  const exact = names.find(entry => entry === name);
  if (exact) return exact;
  if (process.platform === 'darwin' || process.platform === 'win32') {
    const folded = names.find(entry => entry.toLowerCase() === name.toLowerCase());
    if (folded) return folded;
  }
  return undefined;
}

function writeMigrationManifest(target: string, kind: 'home' | 'topics', nestedPath?: string): boolean {
  const file = join(target, MIGRATION_MANIFEST);
  const foreign = targetForeignEntries(target, kind, nestedPath);
  const existed = existsSync(file);
  writeFileSync(file, `${JSON.stringify({ version: 1, foreign }, null, 2)}\n`, 'utf8');
  return !existed;
}

/** Register files already present when a data directory is first enabled. */
function ensureHomeMigrationManifest(root: string, topicsDir: string): void {
  if (existsSync(join(root, MIGRATION_MANIFEST))) return;
  // A home made by an older Hostlet has no manifest. Its reserved names are the only reliable ownership
  // signal, so preserve the old migration behavior instead of marking the database and secrets as user files.
  if (readdirSync(root).some((name) => [...RESERVED_HOME_ENTRIES].some((reserved) =>
    name === reserved || ((process.platform === 'darwin' || process.platform === 'win32') && name.toLowerCase() === reserved.toLowerCase())))) return;
  writeMigrationManifest(root, 'home', topicsDir);
}

export function isSubpath(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel !== '' && rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel);
}

/** Resolve existing ancestors too: a not-yet-created destination may be under a link back into the source. */
function physicalPath(path: string): string {
  if (existsSync(path) || dirname(path) === path) return realpathSync.native(path);
  return join(physicalPath(dirname(path)), basename(path));
}

/** Validate a directory move destination. Same path as `from` is allowed (cancels any pending move). */
export function validateMigrationTarget(
  from: string,
  to: string,
  kind: 'home' | 'topics',
  allowExistingEnv = false,
  nestedPath?: string,
): MigrationTargetCheck {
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
  const conflicts = migrationConflicts(resolvedFrom, resolved, kind, allowExistingEnv, nestedPath);
  if (conflicts.length) return { ok: false, code: 'pathConflict', conflicts };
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

export function resolveRoots(argv: readonly string[]) {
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
  created: Set<string>,
  delayMs?: number,
  topLevel = true,
): Promise<void> {
  if (signal.aborted) throw new MigrationTimeoutError();
  for (const entry of readdirSync(from, { withFileTypes: true })) {
    if (signal.aborted) throw new MigrationTimeoutError();
    if (topLevel && skipTopLevel.has(entry.name)) continue;
    const src = join(from, entry.name);
    const dst = join(to, entry.name);
    if (lstatSync(dst, { throwIfNoEntry: false })) throw new Error(`MIGRATION_CONFLICT:${entry.name}`);
    const info = lstatSync(src);
    if (info.isSymbolicLink()) {
      symlinkSync(readlinkSync(src), dst);
      created.add(dst);
    } else if (info.isDirectory()) {
      mkdirSync(dst);
      created.add(dst);
      await copyTreeAbortable(src, dst, signal, skipTopLevel, created, delayMs, false);
    } else if (info.isFile()) {
      created.add(dst);
      await copyFileAbortable(src, dst, info.mode, signal, delayMs);
    }
  }
}

async function cleanupCreated(paths: Iterable<string>): Promise<void> {
  const ordered = [...paths].sort((a, b) => b.length - a.length);
  for (const path of ordered) {
    try { await removePath(path, { recursive: true, force: true }); }
    catch (error) { log('storage', `清理未完成迁移路径失败：${path}`, errorText(error)); }
  }
}

function cleanupEmptyTarget(path: string, existedBefore: boolean): void {
  if (existedBefore) return;
  try { rmdirSync(path); } catch { /* a non-empty or already removed target is left intact */ }
}

function captureFile(path: string): { path: string; existed: boolean; data?: Buffer } {
  return existsSync(path) ? { path, existed: true, data: readFileSync(path) } : { path, existed: false };
}

function restoreFile(backup: { path: string; existed: boolean; data?: Buffer }): void {
  if (backup.existed) writeFileSync(backup.path, backup.data!);
  else if (existsSync(backup.path)) unlinkSync(backup.path);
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
  if (!check.ok) return { target: 'topics', from, to, ok: false, error: check.code, conflicts: 'conflicts' in check ? check.conflicts : undefined };
  if (check.same) return { target: 'topics', from, to: check.resolved, ok: true };
  if (!existsSync(from)) return { target: 'topics', from, to: check.resolved, ok: false, error: 'sourceMissing' };

  const target = check.resolved;
  const commitEnv = () => {
    const defaultTopics = join(activeRoot, 'topics');
    updateEnvFile(join(activeRoot, '.env'), 'HOSTLET_TOPICS_DIR', target === defaultTopics ? null : target);
  };

  const targetExisted = existsSync(target);
  const created = new Set<string>();
  const moved: string[] = [];
  const selectedNames = migrationEntries(from, 'topics');
  const manifestBackup = captureFile(join(target, MIGRATION_MANIFEST));
  const envBackup = captureFile(join(activeRoot, '.env'));
  const prepareTarget = () => {
    if (!targetExisted) {
      mkdirSync(target, { recursive: true });
    }
    if (writeMigrationManifest(target, 'topics')) created.add(join(target, MIGRATION_MANIFEST));
  };
  const rollbackRenames = async () => {
    let complete = true;
    for (const name of moved.reverse()) {
      try { await renamePath(join(target, name), join(from, name)); }
      catch (error) { complete = false; log('storage', `撤回主题迁移条目失败：${name}`, errorText(error)); }
    }
    return complete;
  };
  const finish = () => {
    try {
      const remaining = readdirSync(from);
      if (remaining.every(name => isMigrationBookkeeping(name, 'topics') || isIgnoredExternalEntry(name))) {
        for (const name of remaining) if (isIgnoredExternalEntry(name)) unlinkSync(join(from, name));
      }
      const sourceManifest = join(from, MIGRATION_MANIFEST);
      if (existsSync(sourceManifest)) unlinkSync(sourceManifest);
      if (readdirSync(from).length === 0) rmdirSync(from);
    } catch (error) { log('storage', `清理旧主题目录收尾失败：${from}`, errorText(error)); }
  };

  const tryRename = async (): Promise<'copied' | MigrationOutcome> => {
    if (opts.forceCopy) return 'copied';
    try {
      prepareTarget();
      for (const name of migrationEntries(from, 'topics')) {
        const conflict = destinationNameConflict(target, name, 'topics');
        if (conflict) throw new Error(`MIGRATION_CONFLICT:${conflict}`);
        await renamePath(join(from, name), join(target, name));
        moved.push(name);
      }
      commitEnv();
      finish();
      return { target: 'topics', from, to: target, ok: true };
    } catch (error) {
      const rollbackComplete = await rollbackRenames();
      restoreFile(envBackup);
      if ((error as NodeJS.ErrnoException).code === 'EXDEV') {
        await cleanupCreated(created);
        restoreFile(manifestBackup);
        cleanupEmptyTarget(target, targetExisted);
        created.clear();
        return 'copied';
      }
      await cleanupCreated(created);
      restoreFile(manifestBackup);
      cleanupEmptyTarget(target, targetExisted);
      return { target: 'topics', from, to: target, ok: false, error: rollbackComplete ? errorText(error) : 'rollbackIncomplete' };
    }
  };

  const renamed = await tryRename();
  if (renamed !== 'copied') return renamed;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new MigrationTimeoutError()), opts.timeoutMs);
  timer.unref?.();
  try {
    prepareTarget();
    const selected = new Set(selectedNames);
    const skip = new Set(readdirSync(from).filter(name => !selected.has(name)));
    await copyTreeAbortable(from, target, controller.signal, skip, created, opts.copyDelayMs);
    commitEnv();
    for (const name of selected) {
      try { await removePath(join(from, name), { recursive: true, force: true }); }
      catch (error) { log('storage', `清理旧主题目录失败：${name}`, errorText(error)); }
    }
    finish();
    return { target: 'topics', from, to: target, ok: true };
  } catch (error) {
    restoreFile(envBackup);
    await cleanupCreated(created);
    restoreFile(manifestBackup);
    cleanupEmptyTarget(target, targetExisted);
    const timedOut = error instanceof MigrationTimeoutError || controller.signal.aborted;
    return { target: 'topics', from, to: target, ok: false, timedOut, error: timedOut ? 'timeout' : errorText(error) };
  } finally {
    clearTimeout(timer);
  }
}

async function migrateHome(
  from: string,
  to: string,
  bootstrapRoot: string,
  opts: Required<Pick<MigrationOptions, 'timeoutMs'>> & MigrationOptions,
  topicsFrom?: string,
  topicsTo?: string,
  activeTopics?: string,
): Promise<MigrationOutcome> {
  const check = validateMigrationTarget(from, to, 'home', resolve(to) === resolve(bootstrapRoot), activeTopics);
  if (!check.ok) return { target: 'home', from, to, ok: false, error: check.code, conflicts: 'conflicts' in check ? check.conflicts : undefined };
  if (check.same) return { target: 'home', from, to: check.resolved, ok: true };
  if (!existsSync(from)) return { target: 'home', from, to: check.resolved, ok: false, error: 'sourceMissing' };

  const target = check.resolved;
  // The two lock files belong to the directories. Neither moving data nor rollback may replace either inode.
  const keepBootstrap = physicalPath(from) === physicalPath(bootstrapRoot);
  const targetExisted = existsSync(target);
  const created = new Set<string>();
  const moved: string[] = [];
  const selectedNames = migrationEntries(from, 'home');
  const manifestBackup = captureFile(join(target, MIGRATION_MANIFEST));
  const fromEnv = join(from, '.env');
  const toEnv = join(target, '.env');
  const bootstrapEnv = join(bootstrapRoot, '.env');
  const backups = [captureFile(toEnv), captureFile(bootstrapEnv), ...(!keepBootstrap ? [captureFile(fromEnv)] : [])]
    .filter((backup, index, list) => list.findIndex(other => other.path === backup.path) === index);

  const commitEnv = () => {
    if (existsSync(fromEnv)) copyNonHomeEnvEntries(fromEnv, toEnv);
    if (topicsFrom && topicsTo && isSubpath(physicalPath(from), physicalPath(topicsFrom))) {
      const defaultTopics = resolve(join(target, 'topics'));
      updateEnvFile(toEnv, 'HOSTLET_TOPICS_DIR', resolve(topicsTo) === defaultTopics ? null : topicsTo);
    }
    mkdirSync(bootstrapRoot, { recursive: true });
    updateEnvFile(join(bootstrapRoot, '.env'), 'HOSTLET_HOME', target === bootstrapRoot ? null : target);
    if (!keepBootstrap) {
      try { removePathSync(fromEnv, { force: true }); } catch (error) { log('storage', `清理旧配置失败：${fromEnv}`, errorText(error)); }
    }
  };

  const targetSetup = () => {
    if (!targetExisted) {
      mkdirSync(target, { recursive: true });
    }
    if (writeMigrationManifest(target, 'home', activeTopics)) created.add(join(target, MIGRATION_MANIFEST));
  };
  const rollbackRenames = async () => {
    let complete = true;
    for (const name of moved.reverse()) {
      try { await renamePath(join(target, name), join(from, name)); }
      catch (error) { complete = false; log('storage', `撤回数据迁移条目失败：${name}`, errorText(error)); }
    }
    return complete;
  };
  const restoreBackups = () => { for (const backup of backups) restoreFile(backup); };
  const finish = () => {
    const sourceManifest = join(from, MIGRATION_MANIFEST);
    if (existsSync(sourceManifest)) {
      try { unlinkSync(sourceManifest); }
      catch (error) { log('storage', `清理旧数据清单失败：${sourceManifest}`, errorText(error)); }
    }
    if (!keepBootstrap) {
      try { removePathSync(fromEnv, { force: true }); } catch (error) { log('storage', `清理旧配置失败：${fromEnv}`, errorText(error)); }
    }
  };

  const tryRename = async (): Promise<'copied' | MigrationOutcome> => {
    if (opts.forceCopy) return 'copied';
    let crossDevice = false;
    try {
      targetSetup();
      for (const name of selectedNames) {
        const conflict = destinationNameConflict(target, name, 'home');
        if (conflict) throw new Error(`MIGRATION_CONFLICT:${conflict}`);
        await renamePath(join(from, name), join(target, name));
        moved.push(name);
      }
      commitEnv();
      finish();
      return { target: 'home', from, to: target, ok: true };
    } catch (error) {
      const rollbackComplete = await rollbackRenames();
      restoreBackups();
      if ((error as NodeJS.ErrnoException).code === 'EXDEV') {
        crossDevice = true;
      } else {
        await cleanupCreated(created);
        restoreFile(manifestBackup);
        cleanupEmptyTarget(target, targetExisted);
        return { target: 'home', from, to: target, ok: false, error: rollbackComplete ? errorText(error) : 'rollbackIncomplete' };
      }
    }
    if (crossDevice) {
      await cleanupCreated(created);
      restoreFile(manifestBackup);
      cleanupEmptyTarget(target, targetExisted);
      created.clear();
      return 'copied';
    }
    return { target: 'home', from, to: target, ok: false, error: 'unknown' };
  };

  const renamed = await tryRename();
  if (renamed !== 'copied') return renamed;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new MigrationTimeoutError()), opts.timeoutMs);
  timer.unref?.();
  try {
    targetSetup();
    const skip = new Set(readdirSync(from).filter(name => !selectedNames.includes(name)));
    await copyTreeAbortable(from, target, controller.signal, skip, created, opts.copyDelayMs);
    commitEnv();
    for (const name of selectedNames) {
      try { await removePath(join(from, name), { recursive: true, force: true }); }
      catch (error) { log('storage', `清理旧数据项失败：${name}`, errorText(error)); }
    }
    finish();
    return { target: 'home', from, to: target, ok: true };
  } catch (error) {
    restoreBackups();
    await cleanupCreated(created);
    restoreFile(manifestBackup);
    cleanupEmptyTarget(target, targetExisted);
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
function reserveDestination(from: string, to: string, allowExistingEnv = false, nestedPath?: string): HomeLock | MigrationOutcome {
  const move = { target: 'home' as const, from, to };
  try {
    const check = validateMigrationTarget(from, to, 'home', allowExistingEnv, nestedPath);
    if (check.ok) return check.same ? { ...move, ok: true } : lockHome(to);
    // An in-use home usually already contains data. Check for a live owner before rejecting it as nonempty.
    if (existsSync(join(to, HOME_LOCK))) lockHome(to).release();
    return { ...move, ok: false, error: check.code, conflicts: 'conflicts' in check ? check.conflicts : undefined };
  } catch (error) {
    if (error instanceof HomeInUse) throw error;
    return { ...move, ok: false, error: errorText(error) };
  }
}

/** Take the source before reading pending work, and both ends before consuming it or moving any files. */
export async function prepareHome(argv: readonly string[] = process.argv.slice(2), options: MigrationOptions = {}) {
  const expectHome = process.env.HOSTLET_DESKTOP_EXPECT_HOME?.trim() || undefined;
  const expectTopics = process.env.HOSTLET_DESKTOP_EXPECT_TOPICS?.trim() || undefined;
  delete process.env.HOSTLET_DESKTOP_EXPECT_HOME;
  delete process.env.HOSTLET_DESKTOP_EXPECT_TOPICS;
  const asked = resolveRoots(argv);
  const fold = (p: string) => (process.platform === 'darwin' || process.platform === 'win32' ? p.toLowerCase() : p);
  const sameRoot = (a: string, b: string) => fold(physicalPath(a)) === fold(physicalPath(b));
  const checkUpgradeRoots = (roots: ReturnType<typeof resolveRoots>, queued: PendingMigration | null) => {
    if (!expectHome && !expectTopics) return;
    if ((expectHome && !sameRoot(roots.root, expectHome)) || (expectTopics && !sameRoot(roots.topicsDir, expectTopics))) {
      throw new Error(`HOSTLET_HOME_MISMATCH: expected home=${expectHome ?? '*'} topics=${expectTopics ?? '*'}, resolved home=${roots.root} topics=${roots.topicsDir}`);
    }
    const movesHome = Boolean(queued?.home && !roots.homeLocked && !sameRoot(queued.home, roots.root));
    const movesTopics = Boolean(queued?.topics && !roots.topicsLocked && !sameRoot(queued.topics, roots.topicsDir));
    if (movesHome || movesTopics) {
      const planned = [movesHome ? `home->${queued!.home}` : '', movesTopics ? `topics->${queued!.topics}` : ''].filter(Boolean).join(', ');
      throw new Error(`HOSTLET_HOME_MISMATCH: pending storage migration (${planned}) cannot run during an upgrade boot; complete the storage migration first before upgrading.`);
    }
  };
  checkUpgradeRoots(asked, asked.checkOnly ? null : readPending(asked.root));
  // `--check` leaves data that waits for its conversion as it found it, down to a lock file no host has made there yet.
  const check = () => {
    const steps = pendingMigrations(asked);
    if (steps.length) throw new MigrationsPending(steps);
  };
  if (asked.checkOnly && !existsSync(join(asked.root, HOME_LOCK))) check();
  const source = lockHome(asked.root);
  let destination: HomeLock | undefined;
  let keep: HomeLock | undefined;
  try {
    // A different process may have committed a redirect between reading .env and acquiring the source.
    const initial = resolveRoots(argv);
    if (realpathSync.native(initial.root) !== source.root) throw new Error('Hostlet home changed during startup');
    const pending = initial.checkOnly ? null : readPending(initial.root);
    // Re-check under the lock BEFORE ensureHomeMigrationManifest or clearing pending-migration.json.
    checkUpgradeRoots(initial, pending);
    if (!initial.checkOnly) ensureHomeMigrationManifest(initial.root, initial.topicsDir);
    const outcomes: MigrationOutcome[] = [];
    if (pending) {
      const to = initial.homeLocked ? undefined : pending.home;
      const sourceRootPhysical = physicalPath(initial.root);
      const sourceTopicsPhysical = physicalPath(initial.topicsDir);
      const sourceTopicsInsideHome = isSubpath(sourceRootPhysical, sourceTopicsPhysical);
      const mappedTopics = to && sourceTopicsInsideHome
        ? resolve(join(to, relative(sourceRootPhysical, sourceTopicsPhysical)))
        : undefined;
      const move = to
        ? reserveDestination(initial.root, to, resolve(to) === resolve(initial.bootstrapRoot), initial.topicsDir)
        : undefined;
      if (move && 'release' in move) destination = move;
      const topicsCoveredByHome = Boolean(
        pending.topics && !initial.topicsLocked && mappedTopics
          && resolve(pending.topics) === mappedTopics,
      );

      // Consume once so a crash mid-migration never loops on subsequent boots.
      writePending(initial.root, null);
      const timeoutMs = options.timeoutMs ?? parseTimeout(process.env.HOSTLET_MIGRATION_TIMEOUT_MS, DEFAULT_MIGRATION_TIMEOUT_MS);
      const runOpts = { ...options, timeoutMs };
      let topicsMigrationFailed = false;
      if (pending.topics && !initial.topicsLocked && !topicsCoveredByHome) {
        const topicTree = physicalPath(initial.topicsDir);
        const topicContainsHome = topicTree === source.root || isSubpath(topicTree, source.root);
        const outcome: MigrationOutcome = topicContainsHome
          ? { target: 'topics', from: initial.topicsDir, to: pending.topics, ok: false, error: 'pathOverlap' }
          : await migrateTopics(initial.topicsDir, pending.topics, initial.root, runOpts);
        outcomes.push(outcome);
        if (!outcome.ok) {
          topicsMigrationFailed = true;
          log('storage', `主题目录迁移未完成（${outcome.from} -> ${outcome.to}）`, outcome.error ?? 'unknown');
        }
      }
      if (to && move) {
        const outcome = 'ok' in move
          ? move
          : await migrateHome(initial.root, to, initial.bootstrapRoot, runOpts,
            sourceTopicsInsideHome ? initial.topicsDir : undefined,
            topicsCoveredByHome || !pending.topics || topicsMigrationFailed ? mappedTopics : undefined,
            resolveRoots(argv).topicsDir);
        outcomes.push(outcome);
        if (!outcome.ok) log('storage', `数据目录迁移未完成（${outcome.from} -> ${outcome.to}）`, outcome.error ?? 'unknown');
        if (topicsCoveredByHome) {
          const topicOutcome: MigrationOutcome = outcome.ok
            ? { target: 'topics', from: initial.topicsDir, to: pending.topics!, ok: true }
            : { target: 'topics', from: initial.topicsDir, to: pending.topics!, ok: false, error: 'topicsMigrationFailed' };
          outcomes.push(topicOutcome);
        }
      }
    }

    const roots = pending ? resolveRoots(argv) : initial;
    const held = destination && outcomes.some(outcome => outcome.target === 'home' && outcome.ok) ? destination : source;
    if (realpathSync.native(roots.root) !== held.root) throw new Error('Hostlet home changed during migration');
    if (roots.checkOnly) check();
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
const codeMode = import.meta.filename.endsWith('.ts') ? 'source' : 'package';

/** Shared by startup and subsequent reads of bundled code. Never interpret a malformed ID as a Git commit. */
export function readPackageBuildId(root: string): string | undefined {
  try {
    const id = readFileSync(join(root, 'dist', 'build-id'), 'utf8').trim();
    return /^build-[0-9a-f]{32}$/.test(id) ? id : undefined;
  } catch {
    return undefined;
  }
}

/** Read with the startup modules, before a data migration can wait on I/O. */
function readBootCode(): Pick<Home, 'codeCommit' | 'codeCommitClean' | 'codeVersion'> {
  const packageJson = JSON.parse(readFileSync(join(codeRoot, 'package.json'), 'utf8')) as { version?: unknown };
  const codeVersion = typeof packageJson.version === 'string' && packageJson.version.trim() ? packageJson.version.trim() : undefined;
  if (codeMode === 'package' || !existsSync(join(codeRoot, '.git'))) {
    return { codeVersion };
  }
  const git = (...args: string[]) => runCommandSync('git', ['--no-optional-locks', '-C', codeRoot, ...args], {
    cwd: codeRoot, env: process.env, timeout: 10_000,
  }).stdout;
  const boot: Pick<Home, 'codeCommit' | 'codeCommitClean' | 'codeVersion'> = { codeVersion };
  try {
    boot.codeCommit = git('rev-parse', '--short', 'HEAD').trim() || undefined;
    boot.codeCommitClean = git('status', '--porcelain', '-z', '--untracked-files=normal', '--ignore-submodules=none') === '';
  } catch {
    // An unavailable worktree status does not invalidate the version label.
  }
  return boot;
}
const bootCode = readBootCode();
const codeId = codeMode === 'package' ? readPackageBuildId(codeRoot) : bootCode.codeCommit;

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
    codeMode,
    codeId,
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
