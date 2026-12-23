import { HttpError, object } from 'hostlet/sdk';
import type { ExternalPluginContext, Home, Plugin } from 'hostlet/sdk';
import { createStorageCleanManager, type ManagedStorageKind, type StorageCleanJob } from './clean.ts';
import { storageCategories } from './inventory.ts';
import { createStorageScanManager } from './scan.ts';

const TOPIC_WHITELIST = 'topicWhitelist';
const managedKinds = ['tmp', 'cache', 'logs'] as const;
const DEFAULT_STORAGE_SCAN_TIMEOUT_MS = 120_000;

/** A custom topic-root whitelist entry: a file or folder name, with optional simple `*` prefix/suffix glob. */
const whitelistEntryValid = (entry: string) => {
  if (!entry || entry === '.' || entry === '..' || /[/\\\0]/.test(entry)) return false;
  const literal = entry.replace(/^\*/, '').replace(/\*$/, '');
  return literal.length > 0 && !literal.includes('*');
};

const CLEAN_NOTICE_PACKS = {
  zh: {
    notice: {
      storage: {
        cleanDone: '存储清理完成：已删除 {files} 个文件（释放 {size}）。',
        cleanDoneWithNotes: '存储清理完成：已删除 {files} 个文件（释放 {size}），{notes}。',
        cleanCancelled: '已中止存储清理：已删除 {files} 个文件（释放 {size}），剩余 {remainingFiles} 个文件（{remainingSize}）未清理。',
        cleanCancelledWithNotes: '已中止存储清理：已删除 {files} 个文件（释放 {size}），{notes}，剩余 {remainingFiles} 个文件（{remainingSize}）未清理。',
        cleanChanged: '存储清理未执行：可清理项已变化，请重新盘点后确认。',
        cleanFailed: '存储清理失败：{error}',
        cleanNoteSkippedTopics: '跳过 {count} 个已变化的主题',
        cleanNoteSkippedItems: '跳过 {count} 项',
        cleanNoteFailedItems: '失败 {count} 项',
      },
    },
  },
  en: {
    notice: {
      storage: {
        cleanDone: 'Storage cleanup finished: removed {files} file(s) ({size} freed).',
        cleanDoneWithNotes: 'Storage cleanup finished: removed {files} file(s) ({size} freed), {notes}.',
        cleanCancelled: 'Storage cleanup cancelled: removed {files} file(s) ({size} freed); {remainingFiles} file(s) ({remainingSize}) left untouched.',
        cleanCancelledWithNotes: 'Storage cleanup cancelled: removed {files} file(s) ({size} freed), {notes}; {remainingFiles} file(s) ({remainingSize}) left untouched.',
        cleanChanged: 'Storage cleanup did not run: cleanable items changed. Scan storage again before confirming.',
        cleanFailed: 'Storage cleanup failed: {error}',
        cleanNoteSkippedTopics: 'skipped {count} changed topic(s)',
        cleanNoteSkippedItems: 'skipped {count} item(s)',
        cleanNoteFailedItems: '{count} failed',
      },
    },
  },
};

export interface StoragePluginOptions {
  scanTimeoutMs?: number;
  scanStaleMs?: number;
  scanThrottleMs?: number;
}

export function storagePlugin(home: Home, ext: ExternalPluginContext, options?: StoragePluginOptions): Plugin {
  const { storage } = home;
  return {
    name: ext.id,
    title: '存储空间',
    about: '宿主存储空间盘点、渐进加载、后台清理与主题根目录保留白名单。',
    group: '宿主',
    start(ctx) {
      const entry = ctx.get('entry');
      const topics = ctx.get('topics');
      const notices = ctx.get('notices');
      const push = ctx.get('push');

      ctx.effect(ctx.get('i18n').register('host', CLEAN_NOTICE_PACKS));

      const readWhitelist = (): string[] => {
        const value = ext.config.get(TOPIC_WHITELIST);
        return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
      };
      // Contribute the owner's custom topic-root whitelist through `works.registerTopicRecords` so `works` keeps them on scan, recheck and clean.
      ctx.when('works', (works) => works.registerTopicRecords(() => readWhitelist()));

      const topicResources = () => ctx.when('storage.topicResources');
      const accountStorage = () => ctx.when('storage.accounts');
      const systemRecords = async () => (await topicResources()?.systemRecords() ?? []).filter((item) => item.owner !== ext.id);

      const scanTimeoutMs = options?.scanTimeoutMs ?? DEFAULT_STORAGE_SCAN_TIMEOUT_MS;
      const cleaner = createStorageCleanManager({
        home,
        topics,
        notices,
        topicResources,
        accountStorage,
        cleanArea: (kind, revision, cleanOptions) => storage.clean(kind, revision, cleanOptions),
        emit: (job) => {
          if ((job.status === 'done' || job.status === 'cancelled') && job.done.units > 0) {
            scanner.invalidate();
          }
          publishClean(job);
        },
      });
      const scanner = createStorageScanManager({
        home,
        topics,
        cleanupPreviews: () => storage.cleanupPreviews(),
        rememberInventory: (report) => cleaner.rememberInventory(report),
        rememberPartial: (partial) => cleaner.rememberPartial(partial),
        topicResources,
        accountStorage,
        push,
        span: (name, attrs, run) => ctx.runtime.span(name, attrs, run),
        scanTimeoutMs,
        staleAfterMs: options?.scanStaleMs,
        throttleMs: options?.scanThrottleMs,
      });

      /* The cleaning job as a one-row collection `storage.clean`: the job GET /api/host/storage/clean returns. */
      function publishClean(job: StorageCleanJob, client?: string) {
        push.send('storage.clean', { op: 'replace', items: [job] }, client);
      }

      ctx.effect(() => cleaner.dispose());
      ctx.effect(() => scanner.dispose());
      ctx.on('topic.purged', () => scanner.invalidate());
      ctx.on('push.connected', ({ id }) => {
        const current = cleaner.status();
        if (current) publishClean(current, id);
      });

      ctx.effect(entry.op({
        name: 'host.storage',
        about: '按需只读盘点宿主占用：磁盘占比、缓存与暂存、主题数据（按主题和目录列出可清理量）、备份快照、成员账号目录（按账号列出可清理的缓存、日志和会话历史）、插件数据、数据库和其他数据。',
        http: ['GET', '/api/host/storage'],
        agent: true,
        run: () => scanner.runToCompletion(),
      }));
      ctx.effect(entry.op({
        name: 'host.storage_scan_status',
        about: '读取当前内存中的存储空间渐进盘点快照（集合 storage.scan 的全量条目）；尚未盘点或已失效时返回空数组。',
        http: ['GET', '/api/host/storage/scan'],
        run: () => scanner.items(),
      }));
      ctx.effect(entry.op({
        name: 'host.storage_scan',
        about: '启动或复用渐进式存储盘点并立即返回当前快照条目；未传 refresh 时若存在 10 分钟内的完整内存快照则直接返回，否则在后台渐进扫描并经资源集合 storage.scan 增量推送。',
        input: object({ refresh: { type: 'boolean' } }),
        http: ['POST', '/api/host/storage/scan'],
        run: ({ refresh }) => scanner.start({ refresh }),
      }));
      ctx.effect(entry.op({
        name: 'host.storage_scan_cancel',
        about: '中止当前进行中的渐进式存储盘点，保留已盘点出的分区、账号与主题结果。',
        http: ['POST', '/api/host/storage/scan/cancel'],
        run: () => scanner.cancel(),
      }));
      ctx.effect(entry.op({
        name: 'host.storage_clean',
        about: '提交宿主后台存储清理任务并立即返回任务快照。area 清理宿主暂存、缓存或旧日志；topics 按图片/富媒体/文件整批清理所选主题；topicId + items 清理单个主题中的指定项；backups 删除所选备份快照；accounts 清理所选成员账号目录里的缓存、日志或会话历史。同一时间只运行一个清理任务，实际删除在后台逐单元复查版本后异步执行，进度经单行集合 storage.clean 推送。',
        input: object({
          area: { type: 'string', enum: [...managedKinds] },
          revision: { type: 'string' },
          topics: {
            type: 'array',
            items: object({
              topicId: { type: 'string' },
              category: { type: 'string', enum: [...storageCategories] },
              revision: { type: 'string' },
            }, ['topicId', 'category', 'revision']),
          },
          topicId: { type: 'string' },
          items: {
            type: 'array',
            items: object({
              resource: { type: 'string' },
              version: { type: 'string' },
            }, ['resource', 'version']),
          },
          backups: {
            type: 'array',
            items: object({
              name: { type: 'string' },
              version: { type: 'string' },
            }, ['name', 'version']),
          },
          accounts: {
            type: 'array',
            items: object({
              accountId: { type: 'string' },
              items: {
                type: 'array',
                items: object({
                  path: { type: 'string' },
                  version: { type: 'string' },
                }, ['path', 'version']),
              },
            }, ['accountId', 'items']),
          },
        }),
        http: ['POST', '/api/host/storage/clean'],
        run({ area, revision, topics: picked, topicId, items, backups, accounts }) {
          return cleaner.start({
            area: area as ManagedStorageKind | undefined,
            revision,
            topics: picked,
            topicId,
            items,
            backups,
            accounts,
          });
        },
      }));
      ctx.effect(entry.op({
        name: 'host.storage_clean_status',
        about: '查询当前或最近一次后台存储清理任务的状态、已清理与剩余量。',
        http: ['GET', '/api/host/storage/clean'],
        run: () => ({ job: cleaner.status() }),
      }));
      ctx.effect(entry.op({
        name: 'host.storage_clean_cancel',
        about: '请求中止当前进行中的后台存储清理任务（完成当前清理单元后停止）。',
        http: ['POST', '/api/host/storage/clean/cancel'],
        run: () => ({ job: cleaner.cancel() }),
      }));
      ctx.effect(entry.op({
        name: 'host.storage_whitelist',
        about: '读取主题根目录保留白名单：返回只读的宿主与插件系统记录（system，含来源与说明）以及全局自定义白名单（entries）。',
        http: ['GET', '/api/host/storage/whitelist'],
        run: async () => ({
          system: await systemRecords(),
          entries: readWhitelist(),
        }),
      }));
      ctx.effect(entry.op({
        name: 'host.storage_whitelist_set',
        about: '保存全局自定义保留白名单（对每个主题根目录的 other 生效）。每项是文件或目录名称，支持精确名称和简单 * 前后缀通配（如 .venv-*、*.local）。',
        input: object({ entries: { type: 'array', items: { type: 'string' } } }, ['entries']),
        http: ['PUT', '/api/host/storage/whitelist'],
        async run({ entries }) {
          const list = [...new Set(entries.map((item) => item.trim()))];
          const invalid = list.find((item) => !whitelistEntryValid(item));
          if (invalid !== undefined) {
            throw new HttpError(400, `白名单项无效：${JSON.stringify(invalid)}（不能为空，不能含 /、\\ 或 ..，* 只能出现在开头或结尾）`);
          }
          ext.config.set(TOPIC_WHITELIST, list);
          scanner.invalidate();
          return {
            system: await systemRecords(),
            entries: list,
          };
        },
      }));
    },
  };
}

export default storagePlugin;
