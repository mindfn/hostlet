import {
  constants, copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmdirSync, statSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { removePathSync, renamePathSync } from '#platform';
import { registerMessageSearchText } from './message-search.ts';
import { steps as v1 } from './migrations/v1.ts';
import { steps as v2 } from './migrations/v2.ts';
import { steps as v3 } from './migrations/v3.ts';
import { steps as v4 } from './migrations/v4.ts';
import { steps as v6 } from './migrations/v6.ts';
import { steps as v7 } from './migrations/v7.ts';
import { steps as v8 } from './migrations/v8.ts';
import { steps as v9 } from './migrations/v9.ts';
import { errorText, log } from './util.ts';

/** What `PRAGMA user_version` of hostlet.db says once the data has the shape this host reads. The only version there is. */
// v5 adds optional, private topic fields. Old topics need no rewrite. Prevent an older
// reader from spreading the new fields into its public Topic projection on downgrade.
export const SCHEMA_VERSION = 9;

const VERSIONS: readonly (readonly Step[])[] = [v1, v2, v3, v4, [], v6, v7, v8, v9];
export const allSteps: readonly Step[] = VERSIONS.flat();

/** Where the data is. The topics may lie outside the root, even on another disk. */
export interface DataRoots {
  root: string;
  topicsDir: string;
}

/**
 * One conversion. It looks at the data as it is, changes nothing, and says what is left to do, or nothing. Older
 * databases never carried a version, so the data alone decides, and a run that was cut short goes on where it stopped.
 */
export type Step = (data: DataRoots & { db?: DatabaseSync }) => {
  what: string;
  files?: (files: FileChanges) => void;
  /** Runs after `files`. The database is copied before the first of these, and they commit together with the version. */
  database?: (db: DatabaseSync) => void;
} | undefined;

/** `--check` on data an ordinary start would convert first. Nothing was loaded and nothing was written. */
export class MigrationsPending extends Error {
  readonly steps: readonly string[];
  constructor(steps: readonly string[]) {
    super(`${steps.length} data migrations are pending`);
    this.steps = steps;
  }
}

const inside = (root: string, path: string) => {
  const rest = relative(root, path);
  return rest !== '' && rest !== '..' && !rest.startsWith(`..${sep}`) && !isAbsolute(rest) ? rest : undefined;
};

/** Rename, or copy and remove when the two lie on different disks. */
function relocate(from: string, to: string): void {
  try {
    renamePathSync(from, to);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error;
    cpSync(from, to, { recursive: true, preserveTimestamps: true, verbatimSymlinks: true });
    removePathSync(from, { recursive: true });
  }
}

/** Every file a migration changes goes through here: the original is in the backup first, and all of it can be undone. */
export class FileChanges {
  readonly backup: string;
  private readonly roots: DataRoots;
  private readonly undo: (() => void)[] = [];
  private readonly touched = new Set<string>();

  constructor(roots: DataRoots, name: string) {
    this.roots = roots;
    const backups = join(roots.root, 'backups');
    let backup = join(backups, name);
    for (let n = 2; existsSync(backup); n++) backup = join(backups, `${name}-${n}`);
    this.backup = backup;
  }

  /** Where the original of a path goes: the topics have a tree of their own, wherever they are. */
  slot(path: string): string {
    const topic = inside(this.roots.topicsDir, path), home = inside(this.roots.root, path);
    if (!topic && !home) throw new Error(`Not in the data directory: ${path}`);
    const slot = topic ? join(this.backup, 'topics', topic) : join(this.backup, 'home', home!);
    mkdirSync(dirname(slot), { recursive: true, mode: 0o700 });
    return slot;
  }

  write(file: string, text: string): void {
    this.directory(dirname(file));
    const mode = this.keep(file);
    const next = `${file}.migrating`;
    removePathSync(next, { force: true });
    writeFileSync(next, text, mode === undefined ? {} : { mode });
    renamePathSync(next, file);
  }

  remove(file: string): void {
    this.keep(file);
    removePathSync(file);
  }

  /** The target must be free: see `setAside`. */
  move(from: string, to: string): void {
    if (existsSync(to)) throw new Error(`Already exists: ${to}`);
    this.directory(dirname(to));
    relocate(from, to);
    this.undo.push(() => relocate(to, from));
  }

  /** Put something that has to give way into the backup. */
  setAside(path: string): void {
    const slot = this.slot(path);
    relocate(path, slot);
    this.undo.push(() => relocate(slot, path));
  }

  removeIfEmpty(dir: string): void {
    if (!existsSync(dir) || readdirSync(dir).length) return;
    rmdirSync(dir);
    this.undo.push(() => mkdirSync(dir, { recursive: true }));
  }

  /** Put everything back, latest first. Gives what could not be; the backup goes when nothing is left to need it for. */
  rollback(): string[] {
    const failed: string[] = [];
    for (const step of this.undo.splice(0).reverse()) {
      try { step(); } catch (error) { failed.push(errorText(error)); }
    }
    if (!failed.length) {
      removePathSync(this.backup, { recursive: true, force: true });
      try { rmdirSync(dirname(this.backup)); } catch { /* other backups are in there */ }
    }
    return failed;
  }

  /** Copy the original once. Gives its permissions, or nothing for a file that is new. */
  private keep(file: string): number | undefined {
    const info = lstatSync(file, { throwIfNoEntry: false });
    if (!this.touched.has(file)) {
      this.touched.add(file);
      if (info) {
        const slot = this.slot(file);
        copyFileSync(file, slot);
        this.undo.push(() => {
          const back = `${file}.migrating`;
          copyFileSync(slot, back);
          renamePathSync(back, file);
        });
      } else {
        this.undo.push(() => removePathSync(file, { force: true }));
      }
    }
    return info && info.mode & 0o777;
  }

  private directory(path: string): void {
    const created: string[] = [];
    for (let dir = path; !existsSync(dir) && dirname(dir) !== dir; dir = dirname(dir)) created.push(dir);
    if (!created.length) return;
    mkdirSync(path, { recursive: true });
    this.undo.push(() => { for (const dir of created) rmdirSync(dir); });
  }
}

function versionOf(db: DatabaseSync): number {
  const { user_version: version } = db.prepare('PRAGMA user_version').get() as { user_version: number };
  if (version <= SCHEMA_VERSION) return version;
  throw new Error(`This data was written by a newer hostlet (version ${version}, this one reads up to ${SCHEMA_VERSION}). Upgrade hostlet, or restore a copy from backups/. `
    + `/ 数据来自更新版本的 Hostlet（数据版本 ${version}，当前程序最高支持 ${SCHEMA_VERSION}）。请升级程序，或用 backups/ 里的备份还原。`);
}

const IN_USE = 'hostlet.db is in use or cannot be read. Stop the old hostlet and try again. / 数据库正在被占用或不可读，请停掉旧宿主后重试。';

/**
 * Read a database without leaving a trace beside it: even a read-only connection creates -wal and -shm files. An
 * immutable one does not, but it ignores the log, so a database that still has one is read from a copy elsewhere.
 */
export function readUntouched<T>(file: string, read: (db?: DatabaseSync) => T): T {
  if (!existsSync(file)) return read();
  const log = statSync(`${file}-wal`, { throwIfNoEntry: false })?.size ?? 0;
  const copy = log ? mkdtempSync(join(tmpdir(), 'hostlet-check-')) : undefined;
  try {
    let db: DatabaseSync;
    try {
      if (copy) {
        for (const suffix of ['', '-wal']) copyFileSync(file + suffix, join(copy, basename(file) + suffix), constants.COPYFILE_FICLONE);
        db = new DatabaseSync(join(copy, basename(file)));
      } else {
        const url = pathToFileURL(file);
        url.searchParams.set('immutable', '1');
        db = new DatabaseSync(url, { readOnly: true });
      }
      db.prepare('SELECT count(*) FROM sqlite_schema').get();
    } catch (error) {
      throw new Error(IN_USE, { cause: error });
    }
    try { return read(db); } finally { db.close(); }
  } finally {
    if (copy) removePathSync(copy, { recursive: true, force: true });
  }
}

function stepsFor(db: DatabaseSync | undefined, explicit?: readonly Step[]): readonly Step[] {
  if (explicit !== undefined) return explicit;
  const version = db ? versionOf(db) : 0;
  return version >= SCHEMA_VERSION ? [] : VERSIONS.slice(version).flat();
}

/** What an ordinary start would convert, without writing a byte. Refuses data of a newer host. */
export function pendingMigrations(data: DataRoots, steps?: readonly Step[]): string[] {
  return readUntouched(join(data.root, 'hostlet.db'), (db) => {
    if (db && versionOf(db) === SCHEMA_VERSION) return [];
    return stepsFor(db, steps).flatMap((step) => step({ ...data, db })?.what ?? []);
  });
}

/**
 * Bring the data to the shape this host reads, before the configuration or any plugin does. All of it or nothing: on an
 * error every file and the database are as they were, and the host does not start. Hold the home's lock.
 */
export function migrate(data: DataRoots, steps?: readonly Step[]): void {
  const file = join(data.root, 'hostlet.db');
  const db = existsSync(file) ? new DatabaseSync(file) : undefined;
  try {
    if (db) {
      if (versionOf(db) === SCHEMA_VERSION) return;
      // A host from before the home's lock existed can still be running. Its open connection makes this fail.
      try { db.exec('PRAGMA busy_timeout = 2000; PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE; COMMIT;'); }
      catch (error) { throw new Error(IN_USE, { cause: error }); }
      registerMessageSearchText(db);
      log('migrations', '数据来自旧版本，正在升级，请等它完成');
    }
    const selected = stepsFor(db, steps);
    const files = new FileChanges(data, `migration-v${SCHEMA_VERSION}-${new Date().toISOString().replace(/[:.]/g, '-')}`);
    const done: string[] = [];
    let current = '';
    try {
      for (const step of selected) {
        const work = step({ ...data, db });
        if (!work) continue;
        current = work.what;
        if (work.database && db && !db.isTransaction) {
          db.exec(`VACUUM INTO '${files.slot(file).replaceAll("'", "''")}'`);
          db.exec('BEGIN IMMEDIATE');
        }
        work.files?.(files);
        if (db) work.database?.(db);
        done.push(work.what);
      }
      db?.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
      if (db?.isTransaction) db.exec('COMMIT');
    } catch (error) {
      if (db?.isTransaction) db.exec('ROLLBACK');
      const left = files.rollback();
      throw new Error(`升级数据失败${current && `（${current}）`}：${errorText(error)}。${left.length
        ? `有 ${left.length} 处没能还原（${left.join('；')}），原件在 ${files.backup}` : '数据已全部还原，可以继续使用旧版本'}`, { cause: error });
    }
    if (done.length) log('migrations', `数据已升级到版本 ${SCHEMA_VERSION}：${done.join('；')}${existsSync(files.backup) ? `。原件在 ${files.backup}` : ''}`);
  } finally {
    db?.close();
  }
}
