import { createHash, randomBytes } from 'node:crypto';
import { closeSync, constants, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { isProcessAlive, isProcessTreeAlive, openNoFollow, readAndTouchFile, removePath, removePathSync, renamePath, renamePathSync } from '#platform';
import type { Plugin } from '../runtime/runtime.ts';
import { configOwnership } from './config.ts';
import { HttpError } from './entry.ts';
import { cleanupPreview, fileVersion, measureEntry } from './disk-usage.ts';
import { validateMigrationTarget, type Home, type PathValidationError } from './home.ts';
import { ltext } from './i18n.ts';
import { instanceOutput } from './instances.ts';
import { memberWork, memberWorkOutput } from './member-work.ts';
import { noticeSourceGroupKey, type NoticeGroup } from './notices.ts';
import { object, type Schema } from './ops.ts';
import { topicOutput } from './topic-ops.ts';
import { applyModesSchema } from './types.ts';
import { errorText, log } from './util.ts';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const ORPHAN_HOURS = 1;
const LOG_LIMIT = 10 * 1024 ** 2;
const LOG_FLAGS = constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT;
const TEMP_NAME = /^hostlet-[a-z0-9-]+-([1-9]\d{0,9})-[a-zA-Z0-9]{6}$/;
const CHILD_MARKER = /^\.child-([1-9]\d{0,9})$/;
const CACHE_NAME = /^hostlet-[a-z0-9-]+-[a-f0-9]{64}\.json$/;
const ARCHIVE_NAME = /^host\.log\.(\d{13})\.[a-f0-9]{12}$/;
const CACHE_DAYS = 'storage.cacheIdleDays';
const LOG_DAYS = 'storage.logKeepDays';
const managedKinds = ['tmp', 'cache', 'logs'] as const;
type Kind = typeof managedKinds[number];
const storageChanged = () => new HttpError(409, '可清理项已变化，请重新盘点后确认。');

const stat = (path: string) => lstatSync(path, { throwIfNoEntry: false });
const directory = (path: string) => stat(path)?.isDirectory() === true;

interface Retention {
  cacheIdleDays: number;
  logKeepDays: number;
}

export interface TempDirectory {
  path: string;
  /** Record a subprocess before waiting on it. It can survive the host that started it. */
  track(pid: number | undefined): void;
  release(): void;
}

function expire(now: number, since: number, days: number) {
  return days > 0 && now - since >= days * DAY;
}

function size(path: string): { files: number; bytes: number } {
  const info = stat(path);
  if (info?.isFile()) return { files: 1, bytes: info.size };
  const total = { files: 0, bytes: 0 };
  if (!info?.isDirectory()) return total;
  for (const { name } of readdirSync(path, { withFileTypes: true })) {
    if (name === '.hostlet-owner' || CHILD_MARKER.test(name)) continue;
    const child = size(join(path, name));
    total.files += child.files;
    total.bytes += child.bytes;
  }
  return total;
}

/** Files managed by the host. Registration is encoded in the names and owner marker its writers create. */
export function openStorage(root: string) {
  const logs = join(root, 'logs');
  const hostLog = join(logs, 'host.log');
  const paths = { tmp: join(root, 'tmp'), cache: join(root, 'cache'), logs, hostLog };
  for (const path of [paths.tmp, paths.cache, logs]) {
    if (!stat(path)) mkdirSync(path, { mode: 0o700, recursive: true });
  }
  let policy = (): Retention => ({ cacheIdleDays: 0, logKeepDays: 0 });
  const refreshing = new Map<string, Promise<unknown>>();

  const writable = (path: string) => {
    if (!directory(path)) throw new Error(`宿主管理目录需要是实际目录：${path}`);
  };

  const temporary = (purpose: string): TempDirectory => {
    writable(paths.tmp);
    const path = mkdtempSync(join(paths.tmp, `hostlet-${purpose}-${process.pid}-`));
    const release = () => {
      if (directory(paths.tmp) && directory(path)) removePathSync(path, { recursive: true, force: true });
    };
    try {
      writeFileSync(join(path, '.hostlet-owner'), '', { flag: 'wx', mode: 0o600 });
    } catch (error) {
      release();
      throw error;
    }
    return {
      path,
      track(pid) {
        if (pid !== undefined) closeSync(openNoFollow(join(path, `.child-${pid}`), constants.O_WRONLY | constants.O_CREAT, 0o600));
      },
      release,
    };
  };

  function cacheFile<T>(purpose: string, key: unknown) {
    const hash = createHash('sha256').update(JSON.stringify(key)).digest('hex');
    const path = join(paths.cache, `hostlet-${purpose}-${hash}.json`);
    const discard = () => {
      refreshing.delete(path);
      try {
        if (directory(paths.cache) && stat(path)?.isFile()) removePathSync(path);
      } catch (error) {
        log('storage', '移除缓存失败', errorText(error));
      }
    };
    return {
      read(): T | undefined {
        if (!directory(paths.cache)) return;
        const info = stat(path);
        const now = Date.now();
        if (!info?.isFile() || expire(now, info.mtimeMs, policy().cacheIdleDays)) return;
        try {
          return readAndTouchFile(path, new Date(now), (fd) => JSON.parse(readFileSync(fd, 'utf8')) as T);
        } catch (error) {
          log('storage', '读取缓存失败', errorText(error));
        }
      },
      refresh(load: () => Promise<T>): Promise<T> {
        const pending = refreshing.get(path) as Promise<T> | undefined;
        if (pending) return pending;
        const loading = load().then(async (value) => {
          if (refreshing.get(path) !== loading) return value;
          const discarded = new Error('缓存刷新已作废');
          try {
            writable(paths.cache);
            const stage = temporary('cache-write');
            try {
              const file = join(stage.path, 'data.json');
              writeFileSync(file, JSON.stringify(value), { mode: 0o600, flag: 'wx' });
              if (stat(path)?.isSymbolicLink()) throw new Error(`缓存文件是符号链接：${path}`);
              await renamePath(file, path, { prepare: () => {
                if (refreshing.get(path) !== loading) throw discarded;
              } });
            } finally {
              stage.release();
            }
          } catch (error) {
            if (error !== discarded) log('storage', '写入缓存失败', errorText(error));
          }
          return value;
        }, (error) => {
          if (refreshing.get(path) === loading) discard();
          throw error;
        }).finally(() => {
          if (refreshing.get(path) === loading) refreshing.delete(path);
        });
        refreshing.set(path, loading);
        return loading;
      },
      discard,
    };
  }

  function rotateLog(now: number, bytes = 0) {
    writable(logs);
    const info = stat(hostLog);
    if (!info) return;
    if (!info.isFile()) throw new Error(`宿主日志需要是普通文件：${hostLog}`);
    const differentDay = Math.floor(info.mtimeMs / DAY) !== Math.floor(now / DAY);
    if (info.size > 0 && (differentDay || info.size + bytes >= LOG_LIMIT)) {
      renamePathSync(hostLog, `${hostLog}.${now}.${randomBytes(6).toString('hex')}`);
      closeSync(openNoFollow(hostLog, LOG_FLAGS, 0o600));
    }
  }

  type OwnedEntry = { kind: Kind; name: string; path: string };
  type CleanupItem = OwnedEntry & { files: number; bytes: number; id: string; version?: string };
  /** `byHand`: the owner cleans from Storage, where every rotated log volume may go; the live `host.log` always stays. */
  function* reclaimable(now: number, only?: Kind, byHand = false): Generator<OwnedEntry> {
    const { cacheIdleDays, logKeepDays } = policy();
    const kinds = only ? [only] : managedKinds;
    for (const kind of kinds) {
      const dir = paths[kind];
      if (!directory(dir) || (kind === 'cache' && !cacheIdleDays) || (kind === 'logs' && !logKeepDays && !byHand)) continue;
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const { name } = entry;
        const path = join(dir, name);
        if (kind === 'tmp') {
          const owner = TEMP_NAME.exec(name);
          if (!owner || !entry.isDirectory() || !stat(join(path, '.hostlet-owner'))?.isFile()) continue;
          const info = stat(path);
          if (!info?.isDirectory() || now - info.mtimeMs < ORPHAN_HOURS * HOUR || isProcessAlive(Number(owner[1]))) continue;
          const active = readdirSync(path, { withFileTypes: true }).some((file) => {
            const child = CHILD_MARKER.exec(file.name);
            return child && file.isFile() && isProcessTreeAlive(Number(child[1]));
          });
          if (active) continue;
        } else if (kind === 'cache') {
          if (!entry.isFile() || !CACHE_NAME.test(name) || refreshing.has(path)) continue;
          const info = stat(path);
          if (!info?.isFile() || !expire(now, info.mtimeMs, cacheIdleDays)) continue;
        } else {
          const archive = ARCHIVE_NAME.exec(name);
          if (!entry.isFile() || !archive || (!byHand && !expire(now, Number(archive[1]), logKeepDays))) continue;
        }
        yield { kind, name, path };
      }
    }
  }

  function remove({ kind, path }: OwnedEntry) {
    try {
      removePathSync(path, { recursive: kind === 'tmp', force: kind === 'tmp' });
      return true;
    } catch (error) {
      log('storage', `清理失败：${path}`, errorText(error));
      return false;
    }
  }

  async function removeAsync({ kind, path, version }: CleanupItem) {
    try {
      await removePath(path, {
        recursive: kind === 'tmp', force: kind === 'tmp',
        prepare: async () => {
          if (!version) throw new Error('cleanup entry changed');
          const current = await measureEntry(path);
          if (refreshing.has(path) || current?.version !== version) throw new Error('cleanup entry changed');
        },
      });
      return true;
    } catch (error) {
      log('storage', `清理失败：${path}`, errorText(error));
      return false;
    }
  }

  function cleanupPlan(kind: Kind) {
    const items: CleanupItem[] = [];
    for (const entry of reclaimable(Date.now(), kind, true)) {
      const info = stat(entry.path);
      if (!info) continue;
      const id = JSON.stringify([entry.name, info.dev, info.ino, info.ctimeMs, info.mtimeMs]);
      items.push({
        ...entry, ...size(entry.path), id,
        version: info.isFile() ? fileVersion(info) : undefined,
      });
    }
    return { items, preview: cleanupPreview(items) };
  }

  return {
    paths,
    temporary,
    cacheFile,
    configure(read: () => Retention) { policy = read; },
    retention: () => ({ ...policy(), orphanTempHours: ORPHAN_HOURS, logRotateBytes: LOG_LIMIT }),
    writeLog(line: string) {
      rotateLog(Date.now(), Buffer.byteLength(line));
      const fd = openNoFollow(hostLog, LOG_FLAGS, 0o600);
      try {
        writeFileSync(fd, line);
      } finally {
        closeSync(fd);
      }
    },
    maintain(only?: Kind) {
      const now = Date.now();
      if (!only) {
        try {
          rotateLog(now);
        } catch (error) {
          // Write failures cannot be reported through the same log file.
          console.error(`[storage] 日志轮转失败：${errorText(error)}`);
        }
      }
      for (const entry of reclaimable(now, only)) remove(entry);
    },
    cleanupPreviews() {
      return new Map(managedKinds.map((kind) => [kind, cleanupPlan(kind).preview]));
    },
    async clean(
      kind: Kind,
      revision: string,
      options?: {
        signal?: AbortSignal;
        onPlan?: (plan: { units: number; files: number; bytes: number }) => void;
        onProgress?: (step: { outcome: 'removed' | 'failed'; name: string; files: number; bytes: number }) => void;
      },
    ) {
      if (options?.signal?.aborted) return { removed: [], failed: [], cancelled: true };
      const { items, preview } = cleanupPlan(kind);
      if (preview.revision !== revision) throw storageChanged();
      for (const item of items) {
        if (options?.signal?.aborted) return { removed: [], failed: [], cancelled: true };
        if (!item.version) item.version = (await measureEntry(item.path))?.version;
      }
      options?.onPlan?.({ units: items.length, files: preview.files, bytes: preview.bytes });
      const removed: string[] = [];
      const failed: string[] = [];
      let cancelled = false;
      for (const entry of items) {
        if (options?.signal?.aborted) {
          cancelled = true;
          break;
        }
        const ok = await removeAsync(entry);
        (ok ? removed : failed).push(`${kind}/${entry.name}`);
        options?.onProgress?.({ outcome: ok ? 'removed' : 'failed', name: `${kind}/${entry.name}`, files: entry.files, bytes: entry.bytes });
      }
      return cancelled ? { removed, failed, cancelled: true } : { removed, failed };
    },
  };
}

const stringValue = { type: 'string' } as const;
const numberValue = { type: 'number' } as const;
const nullableString: Schema = { type: ['string', 'null'] };
const record = { type: 'object' } as const;
const hostStatusOutput = object({
  paths: object({
    codeRoot: stringValue, codeMode: { type: 'string', enum: ['source', 'package'] },
    home: stringValue, topics: stringValue, tmp: stringValue, cache: stringValue, logs: stringValue, hostLog: stringValue,
    settings: stringValue, members: stringValue, prompts: stringValue,
  }, ['codeRoot', 'codeMode', 'home', 'topics', 'tmp', 'cache', 'logs', 'hostLog', 'settings', 'members', 'prompts']),
  retention: object({
    cacheIdleDays: numberValue, logKeepDays: numberValue, orphanTempHours: numberValue, logRotateBytes: numberValue,
  }, ['cacheIdleDays', 'logKeepDays', 'orphanTempHours', 'logRotateBytes']),
  you: object({
    name: stringValue, handle: stringValue, adapter: stringValue, options: record, session: nullableString,
    instance: { ...instanceOutput, type: ['object', 'null'] },
  }, ['name', 'handle', 'adapter', 'options', 'session', 'instance']),
  yourAdapter: {
    ...object({
      title: stringValue,
      changesApply: applyModesSchema,
      canAppendToRunningTurn: { type: ['boolean', 'null'] },
    }, ['title', 'changesApply', 'canAppendToRunningTurn']),
    type: ['object', 'null'],
  },
  topic: topicOutput,
  work: memberWorkOutput,
}, ['paths', 'retention']);

export function homePlugin(home: Home): Plugin {
  const { storage } = home;
  return {
    name: 'home',
    core: true,
    start(ctx) {
      const config = configOwnership(ctx.get('config'));
      const entry = ctx.get('entry');
      const instances = ctx.get('instances');
      const topics = ctx.get('topics');
      const notices = ctx.get('notices');

      const validationMessages: Record<PathValidationError, string> = {
        pathAbsolute: '目录路径必须是完整的绝对路径',
        pathNotDir: '所选路径不是目录',
        pathOverlap: '目标目录不能与原目录重叠',
        pathConflict: '目标目录存在同名条目',
      };
      const storageNoticeGroup: NoticeGroup = {
        key: noticeSourceGroupKey('storage'),
        title: '存储空间',
        titleI18n: ltext('host.notice.sources.storage'),
      };
      for (const outcome of home.migrations) {
        const label = outcome.target === 'topics' ? '主题目录' : '数据目录';
        const labelKey = outcome.target === 'topics' ? 'host.notice.storage.topicsDir' : 'host.notice.storage.homeDir';
        const key = `storage:migration:${outcome.target}`;
        if (outcome.ok) {
          notices.add({
            key,
            group: storageNoticeGroup,
            from: { kind: 'system', id: 'storage' },
            text: `已将${label}迁移到 ${outcome.to} 并生效。`,
            i18n: ltext('host.notice.storage.migrated', { target: ltext(labelKey), to: outcome.to }),
            open: 'system',
          });
        } else if (outcome.timedOut) {
          notices.add({
            key,
            group: storageNoticeGroup,
            from: { kind: 'system', id: 'storage' },
            text: `${label}迁移到 ${outcome.to} 超时，已继续使用原目录 ${outcome.from} 启动，原有数据未受影响。`,
            i18n: ltext('host.notice.storage.migrationTimeout', { target: ltext(labelKey), to: outcome.to, from: outcome.from }),
            open: 'system',
          });
        } else {
          const code = outcome.error as PathValidationError | undefined;
          const isKnownCode = code !== undefined && code in validationMessages;
          const names = outcome.conflicts?.join('、') ?? '';
          const reasonText = outcome.error === 'rollbackIncomplete'
            ? '回滚未完全完成，目标中保留了已搬入条目'
            : outcome.error === 'topicsMigrationFailed'
            ? '主题目录迁移未完成，数据目录未搬移'
            : code === 'pathConflict' && names
            ? `${validationMessages[code]}：${names}`
            : isKnownCode ? validationMessages[code] : (outcome.error ?? '未知错误');
          const reasonArg = outcome.error === 'rollbackIncomplete' || outcome.error === 'topicsMigrationFailed'
            ? ltext(`host.notice.storage.${outcome.error}`)
            : code === 'pathConflict'
            ? ltext('host.err.pathConflict', { names })
            : isKnownCode ? ltext(`host.err.${code}`) : reasonText;
          notices.add({
            key,
            group: storageNoticeGroup,
            from: { kind: 'system', id: 'storage' },
            text: `${label}迁移到 ${outcome.to} 失败（${reasonText}），已继续使用原目录 ${outcome.from} 启动，原有数据未受影响。`,
            i18n: ltext('host.notice.storage.migrationFailed', { target: ltext(labelKey), to: outcome.to, from: outcome.from, reason: reasonArg }),
            open: 'system',
          });
        }
      }
      const currentPaths = () => ({
        codeRoot: home.codeRoot, codeMode: home.codeMode,
        home: home.root, topics: home.topicsDir, ...storage.paths,
        settings: home.path('settings.json'), members: home.path('members.json'), prompts: home.path('prompts'),
      });
      ctx.effect(entry.op({
        name: 'host.status', about: '宿主代码根目录和运行模式、数据、主题、暂存、缓存、日志和配置文件的路径（paths），以及当前的轮转和保留期限（retention）。成员调的还有它自己的配置、会话、实例、适配器能力、所在主题，以及它在各主题的在途事项（work）：别的主题里在跑的回合、所有在跑的后台任务，和还没处理的交办条数与最新一条（failed 是上次处理失败、要重试才会再投递的）。',
        output: hostStatusOutput, sdk: true,
        http: ['GET', '/api/host/status'], agent: true,
        run(_args, { topicId, member }) {
          const paths = currentPaths();
          const retention = storage.retention();
          if (!member || !topicId) return { paths, retention };
          const instance = instances.list().find((i) => i.topicId === topicId && i.memberId === member.id);
          const adapter = instances.adapters().find((a) => a.name === member.adapter)?.adapter;
          return {
            you: { name: member.name, handle: `@${member.handle}`, adapter: member.adapter, options: member.options, session: instances.session(topicId, member.id) ?? null, instance: instance ?? null },
            yourAdapter: adapter ? { title: adapter.title, changesApply: adapter.applies, canAppendToRunningTurn: instance?.canAppend ?? null } : null,
            topic: topics.get(topicId),
            work: memberWork(ctx, member.id, topicId),
            paths, retention,
          };
        },
      }));
      /* The host's data and topic directories, one row pushed in the shape GET /api/host/paths returns. */
      const pushedPaths = ctx.get('push').collection('host.paths', { list: () => [home.locations()], key: () => 'paths' });
      ctx.on('config.changed', () => pushedPaths.sync());
      ctx.effect(entry.op({
        name: 'host.paths',
        about: '读取当前运行与已配置的宿主数据目录和主题目录路径。',
        http: ['GET', '/api/host/paths'],
        run: () => home.locations(),
      }));
      ctx.effect(entry.op({
        name: 'host.paths_set',
        about: '登记宿主数据目录或主题目录的下一次重启迁移目标（传入原路径可取消待迁移），重启启动前由宿主自动搬移现有数据。',
        input: object({
          target: { type: 'string', enum: ['home', 'topics'] },
          path: { type: 'string' },
        }, ['target', 'path']),
        http: ['PUT', '/api/host/paths'],
        localPage: true,
        run({ target, path }) {
          const current = home.locations().configured;
          if (target === 'home' && current.homeLocked) {
            throw new HttpError(400, '当前数据目录由环境变量 HOSTLET_HOME 指定，无法在界面修改', undefined, ltext('host.err.pathEnvLocked', { name: 'HOSTLET_HOME' }));
          }
          if (target === 'topics' && current.topicsLocked) {
            throw new HttpError(400, '当前主题目录由环境变量 HOSTLET_TOPICS_DIR 指定，无法在界面修改', undefined, ltext('host.err.pathEnvLocked', { name: 'HOSTLET_TOPICS_DIR' }));
          }
          const active = target === 'home' ? home.root : home.topicsDir;
          const check = validateMigrationTarget(active, path, target, target === 'home' && resolve(home.bootstrapRoot) === resolve(path), home.topicsDir);
          if (!check.ok) {
            const names = 'conflicts' in check ? check.conflicts.join('、') : '';
            const message = names ? `${validationMessages[check.code]}：${names}` : validationMessages[check.code];
            const i18n = check.code === 'pathConflict'
              ? ltext('host.err.pathConflict', { names })
              : ltext(`host.err.${check.code}`);
            throw new HttpError(400, message, undefined, i18n);
          }
          const updated = home.setLocation(target, check.resolved);
          ctx.runtime.emit('config.changed', { scope: 'env', key: target === 'home' ? 'HOSTLET_HOME' : 'HOSTLET_TOPICS_DIR' });
          return { ...updated, paths: currentPaths() };
        },
      }));
      ctx.effect(config.declare({ scope: 'settings', owner: 'core', fields: [{
        key: CACHE_DAYS, kind: 'number', default: 7, minimum: 0, maximum: 365, unit: 'days', presets: [0, 1, 3, 7, 14, 30, 90], section: 'storage',
        label: { default: '缓存闲置保留', translations: { zh: '缓存闲置保留', en: 'Cache idle retention' } },
        description: { default: '外部 MCP 工具探测结果等可重建缓存从上次读写起算的保留天数；0 表示永久保留。', translations: { zh: '外部 MCP 工具探测结果等可重建缓存从上次读写起算的保留天数；0 表示永久保留。', en: 'Idle days to retain rebuildable host cache such as external MCP probes; 0 keeps cache forever.' } },
      }] }));
      ctx.effect(config.declare({ scope: 'settings', owner: 'core', fields: [{
        key: LOG_DAYS, kind: 'number', default: 30, minimum: 0, maximum: 365, unit: 'days', presets: [0, 7, 14, 30, 60, 90, 180], section: 'storage',
        label: { default: '旧日志保留时长', translations: { zh: '旧日志保留时长', en: 'Rotated log retention' } },
        description: { default: '轮转后的历史宿主日志保留天数；0 表示永久保留所有旧卷。', translations: { zh: '轮转后的历史宿主日志保留天数；0 表示永久保留所有旧卷。', en: 'Days to keep rotated host logs; 0 keeps all rotated archives.' } },
      }] }));
      storage.configure(() => ({
        cacheIdleDays: config.get('settings', CACHE_DAYS),
        logKeepDays: config.get('settings', LOG_DAYS),
      }));
      const maintain = (only?: Kind) => {
        try {
          storage.maintain(only);
        } catch (error) {
          log('storage', '盘点宿主文件失败', errorText(error));
        }
      };
      maintain();
      const timer = setInterval(maintain, 15 * MINUTE).unref();
      ctx.effect(() => clearInterval(timer));
      ctx.on('config.changed', ({ scope, key }) => {
        if (scope !== 'settings') return;
        if (key === CACHE_DAYS) maintain('cache');
        if (key === LOG_DAYS) maintain('logs');
        if (!key) maintain();
      });
    },
  };
}
