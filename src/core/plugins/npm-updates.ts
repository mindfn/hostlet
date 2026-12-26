import type { Home } from '../home.ts';
import { ltext } from '../i18n.ts';
import type { Notices } from '../notices.ts';
import { errorText, log } from '../util.ts';
import { isNpmVersion, newerNpmVersion, npmCompatibleRelease, npmRelease, type NpmRelease } from './npm.ts';

export const PLUGIN_UPDATE_NOTICE_GROUP = 'plugin-update';
export const PLUGIN_UPDATE_NOTICE_PREFIX = 'plugin-update:';
const PLUGIN_UPDATE_GROUP = {
  key: PLUGIN_UPDATE_NOTICE_GROUP,
  title: '插件更新',
  titleI18n: ltext('host.notice.groups.pluginUpdate'),
};
export const PASSIVE_UPDATE_COOLDOWN_MS = 24 * 60 * 60 * 1000;
export const PASSIVE_UPDATE_TIMEOUT_MS = 10_000;
export const PASSIVE_UPDATE_CONCURRENCY = 2;

export interface NpmUpdateTarget {
  id: string;
  package: string;
  version: string;
  title: string;
  hostVersion?: string;
}

export interface NpmUpdateCache {
  checkedAt: number;
  installed: string;
  available: NpmRelease | null;
}

export interface PluginUpdateCheckerDeps {
  home: Home;
  notices: () => Notices | undefined;
  listNpm: () => NpmUpdateTarget[];
  getNpm: (id: string) => NpmUpdateTarget | undefined;
  fetchRelease?: typeof npmRelease;
  fetchCompatibleRelease?: typeof npmCompatibleRelease;
  cooldownMs?: number;
  timeoutMs?: number;
  concurrency?: number;
}

export function pluginUpdateNoticeKey(id: string): string {
  return `${PLUGIN_UPDATE_NOTICE_PREFIX}${id}`;
}

/**
 * Coordinates passive post-startup npm update probes, 24h per-plugin local cooldown cache,
 * and inbox notice publication/withdrawal.
 */
export function pluginUpdateChecker(deps: PluginUpdateCheckerDeps) {
  const fetchRelease = deps.fetchRelease ?? npmRelease;
  const fetchCompatibleRelease = deps.fetchCompatibleRelease;
  const cooldownMs = deps.cooldownMs ?? PASSIVE_UPDATE_COOLDOWN_MS;
  const timeoutMs = deps.timeoutMs ?? PASSIVE_UPDATE_TIMEOUT_MS;
  const concurrency = Math.max(1, deps.concurrency ?? PASSIVE_UPDATE_CONCURRENCY);

  // Monotonic per-plugin check generation prevents an older in-flight probe from
  // overwriting a newer check result or surviving an install/uninstall clear.
  let seq = 0;
  const committedSeq = new Map<string, number>();
  const writeQueue = new Map<string, Promise<void>>();

  const begin = (_id: string): number => ++seq;

  const cacheFile = (id: string, pkg: string) =>
    deps.home.storage.cacheFile<NpmUpdateCache>('plugin-update', [id, pkg]);

  const queueWrite = (id: string, pkg: string, token: number, entry: NpmUpdateCache): Promise<void> => {
    const cacheKey = `${id}\0${pkg}`;
    const prev = writeQueue.get(cacheKey) ?? Promise.resolve();
    const next = prev.then(async () => {
      if (token < (committedSeq.get(id) ?? 0)) return;
      await cacheFile(id, pkg).refresh(() => Promise.resolve(entry));
    }).catch((error: unknown) => {
      log('plugins', `写入插件 ${id} 更新检查缓存失败`, errorText(error));
    });
    const tracked = next.finally(() => {
      if (writeQueue.get(cacheKey) === tracked) writeQueue.delete(cacheKey);
    });
    writeQueue.set(cacheKey, tracked);
    return tracked;
  };

  const publishNotice = (target: NpmUpdateTarget, available: NpmRelease): boolean => {
    const notices = deps.notices();
    if (!notices) return true;
    const key = pluginUpdateNoticeKey(target.id);
    const text = `插件「${target.title}」有新版本：${target.version} → ${available.version}`;
    const i18n = ltext('host.notice.plugins.updateAvailable', {
      name: target.title,
      installed: target.version,
      latest: available.version,
    });
    const open = `plugins/${encodeURIComponent(target.id)}`;
    const existing = notices.list().find((item) => item.key === key);
    if (existing && existing.text === text && existing.open === open && JSON.stringify(existing.i18n) === JSON.stringify(i18n)
      && JSON.stringify(existing.group) === JSON.stringify(PLUGIN_UPDATE_GROUP)) {
      return true;
    }
    try {
      notices.add({
        key,
        group: PLUGIN_UPDATE_GROUP,
        from: { kind: 'system', id: 'plugins' },
        text,
        i18n,
        open,
      });
      return true;
    } catch (error) {
      log('plugins', `发布插件 ${target.id} 更新提醒失败`, errorText(error));
      return false;
    }
  };

  const clearNotice = (id: string): boolean => {
    try {
      deps.notices()?.removeKey(pluginUpdateNoticeKey(id));
      return true;
    } catch (error) {
      log('plugins', `撤回插件 ${id} 更新提醒失败`, errorText(error));
      return false;
    }
  };

  async function record(target: NpmUpdateTarget, available: NpmRelease | null, token = begin(target.id)): Promise<void> {
    if (token < (committedSeq.get(target.id) ?? 0)) return;
    committedSeq.set(target.id, token);
    const synced = available ? publishNotice(target, available) : clearNotice(target.id);
    if (!synced) return;
    await queueWrite(target.id, target.package, token, {
      checkedAt: Date.now(),
      installed: target.version,
      available,
    });
  }

  function clear(id: string, pkg?: string): void {
    const token = ++seq;
    committedSeq.set(id, token);
    clearNotice(id);
    if (!pkg) return;
    const cacheKey = `${id}\0${pkg}`;
    const pending = writeQueue.get(cacheKey);
    cacheFile(id, pkg).discard();
    if (pending) {
      const cleanup = pending.then(() => {
        if (committedSeq.get(id) === token) cacheFile(id, pkg).discard();
      }).catch(() => {});
      const tracked = cleanup.finally(() => {
        if (writeQueue.get(cacheKey) === tracked) writeQueue.delete(cacheKey);
      });
      writeQueue.set(cacheKey, tracked);
    }
  }

  async function reconcileAndCheck(signal: AbortSignal): Promise<void> {
    const notices = deps.notices();
    if (notices) {
      for (const notice of [...notices.list()]) {
        if (!notice.key?.startsWith(PLUGIN_UPDATE_NOTICE_PREFIX)) continue;
        const id = notice.key.slice(PLUGIN_UPDATE_NOTICE_PREFIX.length);
        const current = deps.getNpm(id);
        if (!current) {
          clearNotice(id);
          continue;
        }
        const cached = cacheFile(current.id, current.package).read();
        if (cached?.available && isNpmVersion(cached.available.version)
            && !newerNpmVersion(cached.available.version, current.version)) {
          clearNotice(id);
        }
      }
    }

    const now = Date.now();
    const queue = deps.listNpm().filter((target) => {
      if (notices?.hides(pluginUpdateNoticeKey(target.id))) return false;
      const cached = cacheFile(target.id, target.package).read();
      if (cached && cached.installed === target.version
          && typeof cached.checkedAt === 'number'
          && now >= cached.checkedAt && now - cached.checkedAt < cooldownMs) {
        return false;
      }
      return true;
    });
    if (!queue.length || signal.aborted) return;

    let cursor = 0;
    const worker = async () => {
      while (!signal.aborted) {
        const target = queue[cursor++];
        if (!target) return;
        const before = deps.getNpm(target.id);
        if (!before || before.package !== target.package || before.version !== target.version) continue;
        const token = begin(target.id);
        let release: NpmRelease | undefined;
        try {
          if (target.hostVersion !== undefined) {
            const resolveRelease = fetchCompatibleRelease ?? npmCompatibleRelease;
            const result = await resolveRelease(target.package, target.hostVersion, { timeoutMs, signal });
            release = result.release ?? undefined;
          } else {
            release = await fetchRelease(target.package, undefined, { timeoutMs, signal });
          }
        } catch {
          continue;
        }
        if (signal.aborted) return;
        const after = deps.getNpm(target.id);
        if (!after || after.package !== target.package || after.version !== target.version) continue;
        if (!release) {
          await record(after, null, token);
          continue;
        }
        const available = newerNpmVersion(release.version, after.version) ? release : null;
        await record(after, available, token);
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, queue.length) }, worker));
  }

  return { begin, record, clear, reconcileAndCheck };
}
