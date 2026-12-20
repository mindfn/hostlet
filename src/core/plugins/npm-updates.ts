import type { Home } from '../home.ts';
import { ltext } from '../i18n.ts';
import type { Notices } from '../notices.ts';
import { isNpmVersion, newerNpmVersion, npmRelease, type NpmRelease } from './npm.ts';

export const PLUGIN_UPDATE_NOTICE_GROUP = 'plugin-update';
export const PLUGIN_UPDATE_NOTICE_PREFIX = 'plugin-update:';
export const PASSIVE_UPDATE_COOLDOWN_MS = 24 * 60 * 60 * 1000;
export const PASSIVE_UPDATE_TIMEOUT_MS = 10_000;
export const PASSIVE_UPDATE_CONCURRENCY = 2;

export interface NpmUpdateTarget {
  id: string;
  package: string;
  version: string;
  title: string;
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
  const cooldownMs = deps.cooldownMs ?? PASSIVE_UPDATE_COOLDOWN_MS;
  const timeoutMs = deps.timeoutMs ?? PASSIVE_UPDATE_TIMEOUT_MS;
  const concurrency = Math.max(1, deps.concurrency ?? PASSIVE_UPDATE_CONCURRENCY);

  const cacheFile = (id: string, pkg: string) =>
    deps.home.storage.cacheFile<NpmUpdateCache>('plugin-update', [id, pkg]);

  const writeCache = (id: string, pkg: string, entry: NpmUpdateCache): Promise<void> =>
    cacheFile(id, pkg).refresh(() => Promise.resolve(entry)).then(() => {}, () => {});

  const publishNotice = (target: NpmUpdateTarget, available: NpmRelease) => {
    const notices = deps.notices();
    if (!notices) return;
    const key = pluginUpdateNoticeKey(target.id);
    const text = `插件「${target.title}」有新版本：${target.version} → ${available.version}`;
    const i18n = ltext('host.notice.plugins.updateAvailable', {
      name: target.title,
      installed: target.version,
      latest: available.version,
    });
    const open = `plugins/${encodeURIComponent(target.id)}`;
    const existing = notices.list().find((item) => item.key === key);
    if (existing && existing.text === text && existing.open === open && JSON.stringify(existing.i18n) === JSON.stringify(i18n)) {
      return;
    }
    notices.add({
      key,
      group: PLUGIN_UPDATE_NOTICE_GROUP,
      from: { kind: 'system', id: 'plugins' },
      text,
      i18n,
      open,
    });
  };

  const clearNotice = (id: string) => {
    deps.notices()?.removeKey(pluginUpdateNoticeKey(id));
  };

  async function record(target: NpmUpdateTarget, available: NpmRelease | null): Promise<void> {
    await writeCache(target.id, target.package, {
      checkedAt: Date.now(),
      installed: target.version,
      available,
    });
    if (available) publishNotice(target, available);
    else clearNotice(target.id);
  }

  function clear(id: string, pkg?: string): void {
    clearNotice(id);
    if (pkg) cacheFile(id, pkg).discard();
  }

  async function reconcileAndCheck(signal: AbortSignal): Promise<void> {
    const notices = deps.notices();
    if (notices) {
      for (const notice of [...notices.list()]) {
        if (!notice.key?.startsWith(PLUGIN_UPDATE_NOTICE_PREFIX)) continue;
        const id = notice.key.slice(PLUGIN_UPDATE_NOTICE_PREFIX.length);
        const current = deps.getNpm(id);
        if (!current) {
          notices.removeKey(notice.key);
          continue;
        }
        const cached = cacheFile(current.id, current.package).read();
        if (cached?.available && isNpmVersion(cached.available.version)
            && !newerNpmVersion(cached.available.version, current.version)) {
          notices.removeKey(notice.key);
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
        let release: NpmRelease;
        try {
          release = await fetchRelease(target.package, undefined, { timeoutMs, signal });
        } catch {
          continue;
        }
        if (signal.aborted) return;
        const after = deps.getNpm(target.id);
        if (!after || after.package !== target.package || after.version !== target.version) continue;
        const available = newerNpmVersion(release.version, after.version) ? release : null;
        await record(after, available);
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, queue.length) }, worker));
  }

  return { record, clear, reconcileAndCheck };
}
