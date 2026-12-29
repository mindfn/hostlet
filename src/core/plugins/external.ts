import { createHash, randomBytes } from 'node:crypto';
import { closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync } from 'node:fs';
import { cp } from 'node:fs/promises';
import { basename, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonicalPath, removePath, renamePath, runCommandSync } from '#platform';
import { extractPluginArchive, PLUGIN_ARCHIVE_LIMIT } from '../archive.ts';
import { writeDocuments } from '../documents.ts';
import { ArgsError, HttpError, sendUserFile, type Caller } from '../entry.ts';
import { isSubpath, readPackageBuildId, type Home } from '../home.ts';
import { object } from '../ops.ts';
import { errorText, log, readJson } from '../util.ts';
import type { Disposer, Plugin, PluginInfo, Runtime } from '../../runtime/runtime.ts';
import { Phase } from '../../sdk/hooks.ts';
import { readPlugin } from './index.ts';
import {
  isNpmPackage, isNpmVersion, newerNpmVersion, npmArchive, npmCompatibleRelease, npmRelease,
  npmReleaseCompatible, sha512Integrity,
} from './npm.ts';
import { pluginJobs, type PluginJob } from './npm-jobs.ts';
import { pluginUpdateChecker, type NpmUpdateTarget } from './npm-updates.ts';
import { pluginCatalog, type CatalogEntry } from './catalog.ts';
import type { ExternalPluginContext, PluginManifest } from 'hostlet/sdk';
import { CAPABILITY_GROUPS, capabilityGroup, type CapabilityGroup } from '../../sdk/capability-groups.ts';
import { PLUGIN_ICON_EXT, PLUGIN_ICON_NAME, PLUGIN_ID, readPluginPackage, validateConfigFields } from './plugin-manifest.ts';
import type { PluginPackage } from './plugin-manifest.ts';
import type { ConfigField, Setting } from 'hostlet/sdk';
import { configOwnership } from '../config.ts';
import { measurePath } from '../disk-usage.ts';
import { topicOwnership, type TopicOwnership, type Topics } from '../topics.ts';
import { hostletCompatibilityError, hostletRange, hostletSatisfies } from './compatibility.ts';

const stringValue = { type: 'string' } as const;
const booleanValue = { type: 'boolean' } as const;
const nullableString = { type: ['string', 'null'] } as const;
const overrideSubdir = '.override';

type Source = { kind: 'local-directory'; path: string } | { kind: 'local-archive'; filename: string } | { kind: 'npm'; package: string };
interface InstalledPlugin {
  id: string;
  version: string | null;
  source: Source | { kind: 'builtin'; path: string };
  /** A package installed beside an existing built-in's data lives in this subdirectory. */
  codeDir?: typeof overrideSubdir;
  installedAt: number;
  updatedAt: number;
  /** Digest of the bundled code when a built-in override was installed. */
  bundledDigest?: string;
}
interface PluginIndex {
  installed: InstalledPlugin[];
}
interface Installation {
  record: InstalledPlugin;
  dir: string;
  package?: PluginPackage;
  readError?: string;
  configDisposer?: Disposer;
}

type PluginSummary = PluginInfo & Partial<Omit<InstalledPlugin, 'id' | 'codeDir'>> & {
  external?: true; overrides?: 'builtin'; overrideStale?: true; overrideWarning?: string; hasConfig?: boolean; foundation?: true; implements?: string[]; enabled: boolean;
  /** For a built-in plugin: the commit or package build its running instance was read from. */
  code?: string };

function applyManifest(info: PluginSummary, manifest?: PluginManifest): PluginSummary {
  if (!manifest) return info;
  const { name, version, description } = manifest;
  return {
    ...info,
    ...(manifest.foundation ? { foundation: true } : {}),
    ...(manifest.implements?.length ? { implements: manifest.implements } : {}),
    ...(version === undefined ? {} : { version }),
    title: name ?? info.title,
    about: (typeof description === 'object' ? description.default : description) ?? info.about,
  };
}

const builtinRoot = fileURLToPath(new URL('../../plugins/', import.meta.url));

function declaredHostlet(dir: string, pkg: PluginPackage): string | undefined {
  const identity = readJson<{ engines?: { hostlet?: unknown } }>(join(dir, 'package.json'), {});
  const packageRange = hostletRange(identity.engines?.hostlet);
  const manifestRange = hostletRange(pkg.manifest?.hostlet);
  if (packageRange && manifestRange && packageRange !== manifestRange) {
    throw new Error(`package.json engines.hostlet 与 plugin.yaml hostlet 不一致：${packageRange} !== ${manifestRange}`);
  }
  return packageRange ?? manifestRange;
}

/**
 * The code a package directory would load, as one digest: every file's path and bytes, following links the way the
 * loader does (a link is digested as what it points to), without its saved settings.
 */
function contentDigest(dir: string): string {
  const hash = createHash('sha256');
  const seen = new Set<string>();
  const walk = (at: string, rel: string) => {
    const real = realpathSync(at);
    if (seen.has(real)) return;
    seen.add(real);
    for (const entry of readdirSync(at, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const path = join(at, entry.name), name = rel ? `${rel}/${entry.name}` : entry.name;
      if (name === 'settings.json') continue;
      let stat;
      try { stat = statSync(path); } catch { hash.update(name).update('\0broken\0'); continue; }
      if (stat.isDirectory()) walk(path, name);
      else if (stat.isFile()) hash.update(name).update('\0').update(readFileSync(path)).update('\0');
    }
  };
  walk(dir, '');
  return hash.digest('hex').slice(0, 16);
}

/** Owns the registry of shipped and installed packages. Mutations use the host's plugin change queue. */
export function pluginPackages(home: Home, runtime: Runtime, groups: Readonly<Record<string, CapabilityGroup>> = CAPABILITY_GROUPS) {
  runtime.setCapabilityGroups(groups);
  const bundled = new Map<string, Installation>();
  const registered = new Map<string, Installation>();
  const shadowed = new Map<string, Installation>();
  const bundledNoticeKey = (id: string) => `plugin-bundled:${id}`;
  const displayed = (id: string): Installation | undefined => {
    const active = registered.get(id);
    return active && active.record.source.kind !== 'builtin' ? active : shadowed.get(id) ?? active;
  };
  const staleOverride = (id: string): { installed: string; bundled: string } | undefined => {
    const active = registered.get(id);
    const item = active && active.record.source.kind !== 'builtin' ? active : undefined;
    const fallback = bundled.get(id);
    if (!item || !fallback || !item.record.bundledDigest) return undefined;
    let shipped: string;
    try { shipped = contentDigest(fallback.dir); } catch { return undefined; }
    if (shipped === item.record.bundledDigest) return undefined;
    return { installed: item.record.bundledDigest, bundled: shipped };
  };
  const syncBundledNotice = (id: string): void => {
    if (!runtime.has('notices')) return;
    const notices = runtime.get('notices');
    const stale = staleOverride(id);
    const item = displayed(id);
    if (!stale || !item || !bundled.has(id)) {
      notices.removeKey(bundledNoticeKey(id));
      return;
    }
    const title = item.package?.manifest?.name ?? id;
    notices.add({
      key: bundledNoticeKey(id),
      group: { key: 'plugin-update', title: '插件更新', titleI18n: { key: 'host.notice.groups.pluginUpdate' } },
      from: { kind: 'system', id: 'plugins' },
      text: `插件「${title}」随包版本更新，可一键切回`,
      i18n: { key: 'host.notice.plugins.bundledUpdate', args: { name: title, installed: stale.installed, bundled: stale.bundled } },
      open: `plugins/${encodeURIComponent(id)}`,
    });
  };
  const config = () => configOwnership(runtime.get('config'));
  const off = () => config().get<string[]>('settings', 'plugins.disabled');
  const stoppedByDefault = (item: Installation) => config().get<string[]>('settings', 'plugins.disabled').includes(item.record.id);
  /** The code of an installed plugin. Its settings and whatever it saves are in `dataOf`, which outlives the code. */
  const dirOf = (id: string) => home.path('plugins', id);
  const dataOf = (id: string) => home.path('data', id);
  const recordList = () => Array.from(new Map([...registered, ...shadowed]).values(), (item) => item.record)
    .filter(({ source }) => source.kind !== 'builtin');
  const saveIndex = (records: InstalledPlugin[]) => writeDocuments(home, [{ path: home.path('plugins.json'), value: { installed: records } }]);
  const manifestOf = (name: string) => registered.get(name)?.package?.manifest;
  const groupTitle = (groupId: string): string => {
    const title = capabilityGroup(groupId, groups)?.title;
    if (!title) return groupId;
    return typeof title === 'string' ? title : title.default;
  };
  const pluginLabel = (id: string): string =>
    registered.get(id)?.package?.manifest?.name ?? runtime.list().find((info) => info.name === id)?.title ?? id;
  const uniqueGroupsOf = (manifest?: PluginManifest): string[] =>
    (manifest?.implements ?? []).filter((id) => capabilityGroup(id, groups)?.cardinality === 'unique');
  const runtimeState = (id: string) => runtime.list().find((info) => info.name === id)?.state;
  const isStarted = (id: string): boolean => runtimeState(id) === 'started';
  const hasLiveImplementation = (groupId: string, pluginId?: string): boolean => {
    const entries = runtime.implementations(groupId as never);
    return pluginId === undefined ? entries.length > 0 : entries.some((entry) => entry.plugin === pluginId);
  };
  const isLiveInGroup = (groupId: string, id: string): boolean =>
    runtimeState(id) === 'started' && hasLiveImplementation(groupId, id);
  /** Verify a plugin is started and actually registered every obligated unique group as well as its current manifest's unique groups. */
  const satisfiesUniqueGroups = (pluginId: string, requiredGroups: Iterable<string>): boolean => {
    if (!isStarted(pluginId)) return false;
    for (const groupId of requiredGroups) if (!hasLiveImplementation(groupId, pluginId)) return false;
    for (const groupId of uniqueGroupsOf(manifestOf(pluginId))) if (!hasLiveImplementation(groupId, pluginId)) return false;
    return true;
  };
  const failedPlugins = (): Set<string> =>
    new Set(runtime.list().filter((info) => info.state === 'failed').map((info) => info.name));
  /** Priority for a unique capability group: currently live > non-failed > built-in > other (deterministic by id). */
  const compareGroupMember = (enabled: ReadonlySet<string>, failed: ReadonlySet<string> = new Set()) => (a: string, b: string): number =>
    Number(enabled.has(b)) - Number(enabled.has(a))
    || Number(failed.has(a)) - Number(failed.has(b))
    || Number(bundled.has(b)) - Number(bundled.has(a))
    || a.localeCompare(b);
  const uniqueMembers = (groupId: string): string[] =>
    Array.from(registered.values())
      .filter((item) => !item.readError && uniqueGroupsOf(item.package?.manifest).includes(groupId))
      .map((item) => item.record.id);
  const canTakeOverUnique = (candidateId: string, claimedGroups: ReadonlySet<string>, vacatedBy: ReadonlySet<string>): boolean => {
    for (const groupId of uniqueGroupsOf(manifestOf(candidateId))) {
      if (claimedGroups.has(groupId)) return false;
      const liveOwners = runtime.implementations(groupId as never).map((entry) => entry.plugin);
      if (liveOwners.some((owner) => !vacatedBy.has(owner))) return false;
    }
    return true;
  };
  const pluginSecretsFile = (id: string) => `secrets/${id}.json`;
  const boundTopic = (id: string) => runtime.has('topics')
    ? runtime.get('topics').all().find((topic) => topic.plugin === id && topic.deletedAt === null)
    : undefined;
  const clearTrashedBindings = (topics: Topics, ownership: TopicOwnership, owner: string, keepId: string) => {
    for (const old of topics.all().filter((topic) => topic.plugin === owner && topic.deletedAt !== null && topic.id !== keepId)) {
      ownership.bind(old.id, null);
    }
  };

  function declareStaticConfig(item: Installation, pkg?: PluginPackage): void {
    item.configDisposer?.();
    delete item.configDisposer;
    const manifest = pkg?.manifest;
    if (!manifest) return;
    item.configDisposer = config().declare({
      scope: `plugin:${item.record.id}`,
      owner: item.record.id,
      source: item.record.source.kind === 'builtin' ? 'builtin' : 'external',
      ...(manifest.name !== undefined ? { title: manifest.name } : {}),
      ...(manifest.description !== undefined ? { description: manifest.description } : {}),
      ...(manifest.steps !== undefined ? { steps: manifest.steps } : {}),
      ...(manifest.configurationVariants !== undefined ? { variants: manifest.configurationVariants } : {}),
      ...(manifest.visibility !== undefined ? { visibility: manifest.visibility } : {}),
      ...(manifest.approvalRisk !== undefined ? { approvalRisk: manifest.approvalRisk } : {}),
      fields: manifest.configuration ?? [],
    }, 'manifest');
  }

  // A plugin asking for its own reload once per batch of configuration keys: one is enough, it re-reads everything.
  const reloadPending = new Set<string>();

  // Each change can stop plugins and remove registrations. Finish it before another can change them.
  let pluginChange = Promise.resolve();
  const changePlugin = async <T>(change: () => Promise<T>): Promise<T> => {
    const before = pluginChange;
    const { promise, resolve } = Promise.withResolvers<void>();
    pluginChange = promise;
    await before;
    try {
      return await change();
    } finally {
      resolve();
    }
  };

  // Dynamic declarations are valid only while the plugin is running; the wrapper in loadPackage owns their disposal.
  const dynamicConfig = new Map<string, Disposer[]>();
  function pluginContext(id: string, manifest: PluginManifest | undefined, dir: string, disposers: Disposer[]): ExternalPluginContext {
    const scope = `plugin:${id}`;
    const dynamicFields: ConfigField[] = [];
    let schemaRefresh = false;
    const refreshRunningSchema = (active: Disposer[]) => {
      if (schemaRefresh || dynamicConfig.get(id) !== active || !runtime.list().some((p) => p.name === id && p.state === 'started')) return;
      schemaRefresh = true;
      queueMicrotask(() => {
        schemaRefresh = false;
        if (dynamicConfig.get(id) === active) runtime.emit('plugin.changed', { name: id, kind: 'configured' });
      });
    };
    return {
      id, dir, manifest,
      config: {
        get: (key) => config().get<Setting | undefined>(scope, key, { owner: id, includeSecret: false }),
        all: () => config().all(scope, { owner: id }) as Record<string, Setting>,
        set: (key, value) => config().set(scope, key, value, { owner: id }),
        declare: (fields: ConfigField[]) => {
          const active = dynamicConfig.get(id);
          if (active !== disposers) throw new Error(`插件 ${id} 只能在运行中声明动态配置`);
          validateConfigFields(fields, [...manifest?.configuration ?? [], ...dynamicFields, ...fields]);
          const dispose = config().declare({ scope, owner: id, fields });
          dynamicFields.push(...fields);
          refreshRunningSchema(active);
          let activeUndo = true;
          const undo = () => {
            if (!activeUndo) return;
            activeUndo = false;
            dispose();
            for (const field of fields) {
              const at = dynamicFields.indexOf(field);
              if (at >= 0) dynamicFields.splice(at, 1);
            }
            const idx = active.indexOf(undo);
            if (idx >= 0) active.splice(idx, 1);
            refreshRunningSchema(active);
          };
          active.push(undo);
          return undo;
        },
        applyOperation: async (operationKey, updates) => {
          const field = manifest?.configuration?.find((one) => one.key === operationKey) ??
            dynamicFields.find((one) => one.key === operationKey);
          if (field?.kind !== 'operation') throw new Error(`插件 ${id} 没有配置操作 ${operationKey}`);
          const outside = Object.keys(updates).filter((key) => !field.target?.includes(key));
          if (outside.length) throw new Error(`配置操作 ${operationKey} 不能写：${outside.join(', ')}`);
          return config().patch(scope, updates, { owner: id, operation: operationKey });
        },
      },
      topicOptions(group) {
        if (dynamicConfig.get(id) !== disposers) throw new Error('只能在插件运行期间声明主题配置');
        const registration = topicOwnership(runtime.get('topics')).declareOptions(id, group);
        disposers.push(registration.dispose);
        return registration.access;
      },
      secrets: { get: (key) => config().get<string | undefined>(scope, key, { owner: id, includeSecret: true }) },
      topic() {
        const declared = manifest?.topic;
        if (!declared) throw new Error(`插件 ${id} 没有在 plugin.yaml 声明 topic`);
        if (!runtime.has('topics')) throw new Error('主题服务还没有准备好');
        const topics = runtime.get('topics');
        const ownership = topicOwnership(topics);
        const bound = topics.all().find((topic) => topic.plugin === id && topic.deletedAt === null);
        if (bound) {
          clearTrashedBindings(topics, ownership, id, bound.id);
          return bound;
        }
        const system = ownership.ensureSystem();
        let parentId: string | null = system.id;
        if (system.archivedAt !== null) {
          parentId = null;
          log('host', `系统主题 ${system.id} 已归档，插件 ${id} 的主题改建在顶层`);
        } else {
          const depth = topics.path(system.id).length;
          const maxDepth = config().get<number>('settings', 'topics.maxDepth');
          if (depth >= maxDepth) {
            parentId = null;
            log('host', `系统主题 ${system.id} 位于第 ${depth} 层，已达最大层级 ${maxDepth}，插件 ${id} 的主题改建在顶层`);
          }
        }
        const result = ownership.create({
          title: declared.title, summary: declared.summary, parentId, pinned: declared.pinned, view: declared.view ?? null,
        }, id);
        clearTrashedBindings(topics, ownership, id, result.id);
        return result;
      },
      reload() {
        if (reloadPending.has(id)) return;
        reloadPending.add(id);
        setImmediate(() => {
          changePlugin(async () => {
            try {
              await reload(id);
            } finally {
              reloadPending.delete(id);
            }
          }).catch((error: unknown) => log('host', `插件 ${id} 自行重启失败`, errorText(error)));
        });
      },
    };
  }

  /**
   * The code of the built-in plugin instance that runs now: set when an instance read from that code starts. The first
   * read uses the startup revision. A later read takes the package build or source revision then on disk.
   * A recorded null means unknown and must not fall back to the startup revision.
   */
  const loadedCode = new Map<string, string | null>();
  const hasCheckout = () => home.codeMode === 'source' && existsSync(join(home.codeRoot, '.git'));
  const gitCommitNow = (): string | undefined => {
    try {
      const git = (...args: string[]) => runCommandSync('git', ['--no-optional-locks', ...args], {
        cwd: home.codeRoot, env: process.env, timeout: 10_000,
      }).stdout.trim();
      const head = git('rev-parse', '--short', 'HEAD');
      return head && `${head}${git('status', '--porcelain') ? '+changes' : ''}`;
    } catch {
      return undefined;
    }
  };
  const codeNow = () => {
    if (home.codeMode === 'package') return readPackageBuildId(home.codeRoot);
    if (!hasCheckout()) return;
    const commit = gitCommitNow();
    return commit?.includes('+changes') ? commit.replace('+changes', `+changes@${Date.now()}`) : commit;
  };

  const iconFileOf = (rawIcon: string | undefined): string | undefined =>
    rawIcon && isAbsolute(rawIcon) && !rawIcon.startsWith('/clients/') && PLUGIN_ICON_EXT.test(rawIcon) && existsSync(rawIcon)
      ? rawIcon : undefined;

  const publicIcon = (name: string, rawIcon: string | undefined, item?: Installation): string | undefined => {
    if (!rawIcon) return undefined;
    const file = iconFileOf(rawIcon);
    if (file) {
      let tag = item?.record.updatedAt ? String(item.record.updatedAt) : '';
      if (!tag) {
        try { tag = String(Math.floor(statSync(file).mtimeMs)); } catch { tag = '1'; }
      }
      return `/api/plugins/${encodeURIComponent(name)}/icon?v=${encodeURIComponent(tag)}`;
    }
    if (rawIcon.startsWith('/clients/') || rawIcon.startsWith('plugin:') || PLUGIN_ICON_NAME.test(rawIcon)) return rawIcon;
    return undefined;
  };

  function summary(name: string, running?: PluginInfo, disabledSet: ReadonlySet<string> = new Set(off())): PluginSummary {
    const item = displayed(name);
    if (!item && !running) throw new HttpError(404, `没有这个插件：${name}`);
    const enabled = !disabledSet.has(name);
    const info: PluginInfo = running ?? {
      name, core: false, state: item && !enabled ? 'stopped' : 'failed',
      provides: [], error: item?.readError,
    };
    const manifest = manifestOf(name);
    const fallbackManifestIcon = manifest?.icon !== undefined
      ? (PLUGIN_ICON_NAME.test(manifest.icon) ? manifest.icon : item ? join(item.dir, manifest.icon) : undefined)
      : undefined;
    const fallbackViewIcon = item?.package?.fragment?.topicViews?.find((v) => v.icon)?.icon;
    const rawIcon = info.icon ?? fallbackManifestIcon ?? (fallbackViewIcon && (item?.package?.fragment?.icons?.[fallbackViewIcon] ? `plugin:${name}/${fallbackViewIcon}` : fallbackViewIcon));
    const icon = publicIcon(name, rawIcon, item);
    const baseInfo: PluginInfo = { ...info, ...(icon ? { icon } : {}) };
    if (!icon) delete baseInfo.icon;
    if (!item || item.record.source.kind === 'builtin') {
      const code = loadedCode.has(name) ? loadedCode.get(name) : home.codeId;
      return { ...applyManifest({ ...baseInfo, enabled, ...(code ? { code } : {}) }, manifest), hasConfig: config().hasVisibleConfig(`plugin:${name}`) };
    }
    const { version, source, installedAt, updatedAt } = item.record;
    const fallback = bundled.get(name);
    const stale = staleOverride(name);
    const shadow = shadowed.get(name);
    const warning = shadow?.readError;
    return {
      ...applyManifest({ ...baseInfo, enabled, version, source, installedAt, updatedAt, external: true }, manifest),
      ...(source.kind === 'npm' ? { version } : {}),
      ...(fallback ? { overrides: 'builtin' as const } : {}),
      ...(stale ? { overrideStale: true as const } : warning ? { overrideWarning: warning } : {}),
      ...(fallback?.package?.manifest?.foundation ? { foundation: true as const } : {}),
      hasConfig: config().hasVisibleConfig(`plugin:${name}`),
    };
  }

  function list() {
    const entries = new Map(runtime.list().map((info) => [info.name, info]));
    const disabledSet = new Set(off());
    return Array.from(new Set([...entries.keys(), ...registered.keys(), ...shadowed.keys()]), (name) => summary(name, entries.get(name), disabledSet));
  }

  function detail(name: string) {
    return summary(name, runtime.list().find((plugin) => plugin.name === name));
  }

  function external(name: string): Installation {
    const item = displayed(name);
    if (item && item.record.source.kind !== 'builtin') return item;
    if (item || runtime.list().some((info) => info.name === name)) throw new HttpError(400, `插件 ${name} 没有本地安装记录`);
    throw new HttpError(404, `没有这个插件：${name}`);
  }

  async function preparePackage(item: Installation, { pkg: initial, stopped = stoppedByDefault(item), boot = false }:
    { pkg?: PluginPackage; stopped?: boolean; boot?: boolean } = {}) {
    const { dir, record: { id, source } } = item;
    let reads = 0;
    const read = async (pkg = readPluginPackage(dir, groups)): Promise<Plugin> => {
      // The code this read takes (told before reading), recorded for the instance that starts from it, and only then.
      const code = source.kind !== 'builtin' ? null : reads++ === 0 && boot ? home.codeId ?? null : codeNow() ?? null;
      const plugin = await readOnce(pkg);
      if (source.kind !== 'builtin') return plugin;
      return { ...plugin, stop: plugin.stop?.bind(plugin), async start(ctx) {
        await plugin.start.call(plugin, ctx);
        if (ctx.active) loadedCode.set(id, code);
      } };
    };
    const readOnce = async (pkg: PluginPackage): Promise<Plugin> => {
      const { fragment, manifest } = pkg;
      if (manifest && manifest.pluginId !== id) throw new Error(`plugin.yaml 的 pluginId 应为 ${id}`);
      item.package = pkg;
      declareStaticConfig(item, pkg);
      const disposers: Disposer[] = [];
      const ext = pluginContext(id, manifest, dir, disposers);
      const plugin = await readPlugin(join(dir, pkg.entrypoint), home, ext);
      if (plugin.name !== id) throw new Error(`插件必须以 ${id} 为名`);
      if (source.kind !== 'builtin' && plugin.core) throw new Error(`外部插件必须可卸载：${id}`);
      const manifestIcon = manifest?.icon;
      const declaredIcon = manifestIcon !== undefined
        ? (PLUGIN_ICON_NAME.test(manifestIcon) ? manifestIcon : join(dir, manifestIcon))
        : plugin.icon;
      const defaultViewIcon = fragment?.topicViews?.find((v) => v.icon)?.icon;
      const icon = declaredIcon ?? (defaultViewIcon && (fragment?.icons?.[defaultViewIcon] ? `plugin:${id}/${defaultViewIcon}` : defaultViewIcon));
      const title = manifest?.name ?? plugin.title;
      return {
        ...plugin,
        ...(title !== undefined ? { title } : {}),
        implements: manifest?.implements ?? [],
        mcpServers: manifest?.mcpServers ?? [],
        ...(manifest?.name === undefined ? {} : { title: manifest.name }),
        scope: manifest?.scope ?? 'host',
        topicSwitch: manifest?.topicSwitch ?? !bundled.has(id),
        icon,
        stop: plugin.stop?.bind(plugin),
        async start(ctx) {
          dynamicConfig.set(id, disposers);
          ctx.effect(() => {
            if (dynamicConfig.get(id) === disposers) dynamicConfig.delete(id);
            while (disposers.length) disposers.pop()!();
          });
          await plugin.start(ctx);
          if (!ctx.active) return;
          const missing = uniqueGroupsOf(manifest).filter((groupId) => !hasLiveImplementation(groupId, id));
          if (missing.length) {
            throw new Error(`插件 ${id} 声明了能力组「${missing.map(groupTitle).join('、')}」，但启动时未登记实现`);
          }
          if (fragment) ctx.when('console', (ui) => ui.register(ctx.name, fragment));
        },
      };
    };
    const plugin = await read(initial);
    return async () => {
      await runtime.load(plugin, { stopped, source: read });
      delete item.readError;
    };
  }

  async function loadPackage(item: Installation, options: Parameters<typeof preparePackage>[1]) {
    const start = await preparePackage(item, options);
    await start();
  }

  async function restoreItem(item: Installation, boot = false, pkg?: PluginPackage): Promise<string | undefined> {
    const { id } = item.record;
    try {
      await loadPackage(item, { pkg, boot });
    } catch (error) {
      item.readError = errorText(error);
      const problem = `插件 ${id} 读不进来：${item.readError}`;
      log('host', problem);
      return problem;
    }
  }

  function readIndex({ installed }: PluginIndex, root: string, builtin: boolean, reserved: ReadonlySet<string>, problems: string[]) {
    const entries = new Map<string, Installation>();
    const physicalRoot = canonicalPath(root);
    for (const record of installed) {
      const { id, source, codeDir } = record;
      const validSource = builtin ? source?.kind === 'builtin' :
        source?.kind === 'local-directory' || source?.kind === 'local-archive' ||
        (source?.kind === 'npm' && isNpmPackage(source.package) && isNpmVersion(record.version));
      if (typeof id !== 'string' || !PLUGIN_ID.test(id) || reserved.has(id) || entries.has(id) || !validSource ||
        (codeDir !== undefined && (builtin || codeDir !== overrideSubdir))) {
        problems.push(`插件登记清单中有无效或重复的记录：${id}`);
        continue;
      }
      const path = source.kind === 'builtin' ? source.path : id;
      const dir = typeof path === 'string' && !isAbsolute(path) ? resolve(root, path, codeDir ?? '') : '';
      // Keep the registered path for updates, but check where the final directory (including .override) points.
      if (!dir || !isSubpath(root, dir) || !isSubpath(physicalRoot, canonicalPath(dir))) {
        problems.push(`插件 ${id} 的目录必须在清单所在的插件目录内`);
        continue;
      }
      entries.set(id, { record, dir });
    }
    return entries;
  }

  async function load(extra: readonly Plugin[] = [], root = builtinRoot): Promise<string[]> {
    const problems: string[] = [];
    shadowed.clear();
    const disabled = new Set(off());
    const reserved = new Set(runtime.list().map(({ name }) => name));
    const shipped: PluginIndex = JSON.parse(readFileSync(join(root, 'builtin.json'), 'utf8'));
    for (const [id, item] of readIndex(shipped, root, true, reserved, problems)) bundled.set(id, item);
    const index = readJson<PluginIndex>(home.path('plugins.json'), { installed: [] });
    const installed = readIndex(index, home.path('plugins'), false, new Set([...reserved, ...extra.map(({ name }) => name)]), problems);
    const ordered: Installation[] = [];
    for (const [id, fallback] of bundled) {
      let override = installed.get(id);
      if (override) {
        let fallbackToBundled: string | undefined;
        // Keep the bundled policy even when its code is not started.
        try {
          fallback.package = readPluginPackage(fallback.dir, groups);
        } catch (error) {
          const problem = `插件 ${id} 的随包版本读不进来：${errorText(error)}`;
          log('host', problem);
          problems.push(problem);
        }
        try {
          override.package ??= readPluginPackage(override.dir, groups);
          const range = declaredHostlet(override.dir, override.package);
          if (range && !hostletSatisfies(range, home.codeVersion)) {
            fallbackToBundled = hostletCompatibilityError(range, home.codeVersion);
            override.readError = fallbackToBundled;
            log('host', `插件 ${id} 的本地覆盖版本不兼容当前 Hostlet，已使用随包版本`, fallbackToBundled);
            override = undefined;
          }
        } catch (error) {
          fallbackToBundled = errorText(error);
          const saved = installed.get(id)!;
          saved.readError = fallbackToBundled;
          log('host', `插件 ${id} 的本地覆盖版本校验失败，已使用随包版本`, fallbackToBundled);
          shadowed.set(id, saved);
          override = undefined;
        }
        if (fallbackToBundled && !shadowed.has(id)) {
          const saved = installed.get(id)!;
          saved.readError = fallbackToBundled;
          shadowed.set(id, saved);
        }
        if (override) {
          log('host', `插件 ${id} 使用本地覆盖版本`, override.record.source);
        }
      }
      ordered.push(override ?? fallback);
    }
    for (const [id, item] of installed) if (!bundled.has(id)) ordered.push(item);

    // Pre-read package manifests so unique capability groups converge before any conflicting plugin starts.
    const uniqueByGroup = new Map<string, string[]>();
    for (const item of ordered) {
      registered.set(item.record.id, item);
      try {
        item.package = readPluginPackage(item.dir, groups);
        if (item.record.source.kind !== 'builtin') {
          const range = declaredHostlet(item.dir, item.package);
          if (range && !hostletSatisfies(range, home.codeVersion)) throw new Error(hostletCompatibilityError(range, home.codeVersion));
        }
        delete item.readError;
        for (const groupId of uniqueGroupsOf(item.package.manifest)) {
          const list = uniqueByGroup.get(groupId) ?? [];
          list.push(item.record.id);
          uniqueByGroup.set(groupId, list);
        }
      } catch (error) {
        item.readError = errorText(error);
        const problem = `插件 ${item.record.id} 读不进来：${item.readError}`;
        log('host', problem);
        problems.push(problem);
      }
    }

    let disabledChanged = false;
    const enabledBefore = new Set(ordered.filter((item) => !item.readError && !disabled.has(item.record.id)).map((item) => item.record.id));
    // Converge all unique capability groups in global priority order (enabled > built-in > deterministic id)
    // so multi-group winners disable competitors across every group they own regardless of install order.
    const claimedAtBoot = new Set<string>();
    const chosenAtBoot = new Set<string>();
    const allUniquePlugins = [...new Set([...uniqueByGroup.values()].flat())].sort(compareGroupMember(enabledBefore));
    for (const id of allUniquePlugins) {
      const pluginGroups = uniqueGroupsOf(manifestOf(id));
      if (pluginGroups.some((og) => claimedAtBoot.has(og))) continue;
      chosenAtBoot.add(id);
      for (const og of pluginGroups) claimedAtBoot.add(og);
    }
    for (const id of allUniquePlugins) {
      const groupTitles = uniqueGroupsOf(manifestOf(id)).map(groupTitle).join('、');
      if (chosenAtBoot.has(id)) {
        if (disabled.delete(id)) {
          disabledChanged = true;
          log('host', `能力组「${groupTitles}」启动收敛：自动启用 ${id}`);
        }
      } else if (!disabled.has(id)) {
        disabled.add(id);
        disabledChanged = true;
        log('host', `能力组「${groupTitles}」启动收敛：与已选实现冲突，停用 ${id}`);
      }
    }
    if (disabledChanged) config().set('settings', 'plugins.disabled', [...disabled]);

    // Prepare concurrently, then invoke every start in manifest order. No start
    // waits for another, and synchronous hooks retain deterministic ordering.
    const queue = await Promise.allSettled(ordered.map((item) =>
      item.readError ? undefined : preparePackage(item, { boot: true, pkg: item.package })));
    const starts = queue.map(async (prepared, index) => {
      const item = ordered[index]!;
      try {
        if (prepared.status === 'rejected') throw prepared.reason;
        await prepared.value?.();
      } catch (error) {
        item.readError = errorText(error);
        const problem = `插件 ${item.record.id} 读不进来：${item.readError}`;
        problems.push(problem);
        log('host', problem);
      }
    });
    await Promise.all([...starts, ...extra.map((plugin) => runtime.load(plugin, { stopped: disabled.has(plugin.name) }))]);

    await startStandbys(uniqueByGroup, disabled);
    for (const id of new Set([...bundled.keys(), ...registered.keys(), ...shadowed.keys()])) syncBundledNotice(id);
    return problems;
  }

  function recoverReadyFailures(failed: ReadonlySet<string>) {
    const affected = new Map<string, string[]>();
    for (const id of failed) {
      for (const group of uniqueGroupsOf(manifestOf(id))) affected.set(group, uniqueMembers(group));
    }
    return startStandbys(affected, new Set(off()));
  }

  // Both start and ready failures release the same registrations. Each provider gets one attempt per boot.
  async function startStandbys(uniqueByGroup: ReadonlyMap<string, string[]>, disabled: Set<string>) {
    const activated = new Set<string>();
    for (const groupId of [...uniqueByGroup.keys()].sort((a, b) => a.localeCompare(b))) {
      const members = uniqueByGroup.get(groupId) ?? [];
      if (hasLiveImplementation(groupId)) continue;
      const failedWinners = members.filter((id) => !disabled.has(id));
      const candidates = members
        .filter((id) => disabled.has(id) && runtimeState(id) !== 'failed' && canTakeOverUnique(id, new Set(), new Set(failedWinners)))
        .sort(compareGroupMember(new Set()));
      for (const candidate of candidates) {
        const item = registered.get(candidate);
        if (!item) continue;
        try {
          // Failed activations already rolled back. Keep the cause visible to plugins.settled.
          for (const broken of failedWinners) {
            if (isStarted(broken)) await runtime.disable(broken);
          }
          if (runtime.list().some((info) => info.name === candidate)) await runtime.enable(candidate);
          else await loadPackage(item, { pkg: item.package, stopped: false, boot: true });
          if (satisfiesUniqueGroups(candidate, [groupId])) {
            for (const broken of failedWinners) disabled.add(broken);
            disabled.delete(candidate);
            activated.add(candidate);
            log('host', `能力组「${groupTitle(groupId)}」首选实现启动失败，已按优先级回退至 ${candidate}`);
            break;
          }
          if (isStarted(candidate)) await runtime.disable(candidate);
        } catch (error) {
          log('host', `能力组「${groupTitle(groupId)}」替补 ${candidate} 启动失败`, errorText(error));
        }
      }
    }
    if (activated.size) config().set('settings', 'plugins.disabled', [...disabled]);
    return activated;
  }

  async function discoverId(pkg: PluginPackage, dir: string, source: Source): Promise<string> {
    // A manifest-free factory can use its source name during discovery. Activation uses the exported ID.
    const id = source.kind === 'local-directory' ? basename(source.path) :
      source.kind === 'local-archive' ? source.filename.replace(/\.(?:tgz|tar\.gz)$/i, '') : source.package.split('/').at(-1)!;
    const unset = () => undefined;
    const ext: ExternalPluginContext = { id, dir, config: { get: unset, all: () => ({}), set: () => {}, declare: () => () => {}, applyOperation: async () => ({ saved: true, scope: `plugin:${id}` }) }, secrets: { get: unset }, topicOptions: () => { throw new Error('主题配置只能在启动时声明'); }, topic: () => { throw new Error('主题服务还没有准备好'); }, reload: () => {} };
    return (await readPlugin(join(dir, pkg.entrypoint), home, ext)).name;
  }

  async function install(source: Source, populate: (dir: string) => Promise<void>, replace: boolean,
    { expectedId, version, basis }: { expectedId?: string; version?: string; basis?: Map<string, string> } = {}) {
    const stage = home.storage.temporary('plugin-install');
    const candidate = join(stage.path, 'package'), backup = join(stage.path, 'before');
    let committed = false;
    try {
      mkdirSync(candidate);
      await populate(candidate);

      let pkg: PluginPackage, id: string;
      try {
        pkg = readPluginPackage(candidate, groups);
        const range = declaredHostlet(candidate, pkg);
        if (range && !hostletSatisfies(range, home.codeVersion)) {
          throw new Error(hostletCompatibilityError(range, home.codeVersion));
        }
        if (source.kind === 'npm') {
          const identity = readJson<{ name?: string; version?: string }>(join(candidate, 'package.json'), {});
          if (identity.name !== source.package || identity.version !== version ||
              (pkg.manifest?.version !== undefined && pkg.manifest.version !== version)) {
            throw new Error('npm 包的名称或版本与包内声明不匹配');
          }
        }
        id = pkg.manifest?.pluginId ?? expectedId ?? await discoverId(pkg, candidate, source);
        if (!PLUGIN_ID.test(id)) throw new Error(`插件 ID 无效：${id}`);
        if (expectedId && id !== expectedId) throw new Error(`更新来源声明了 ${id}，应为 ${expectedId}`);
      } catch (error) {
        throw new HttpError(400, errorText(error));
      }
      const before = registered.get(id);
      // Accepted earlier and downloaded outside the change queue: the plugin may have been uninstalled or replaced since.
      if (basis && stampOf(before) !== basis.get(id)) {
        throw new HttpError(409, `插件 ${id} 在下载期间被卸载或重装过，这次安装已停止，没有改动它。需要的话请重新发起`);
      }
      const running = runtime.list().find((info) => info.name === id);
      let attempted: Installation | undefined;
      if (running && (!before || running.core)) {
        throw new HttpError(400, `插件 ID 已被宿主使用：${id}`);
      }
      const previous = before?.record.source.kind === 'builtin' ? undefined : before;
      const codeDir = previous ? previous.record.codeDir : bundled.has(id) ? overrideSubdir : undefined;
      const dataDir = dirOf(id);
      const dest = codeDir ? join(dataDir, codeDir) : dataDir;
      const parent = codeDir && lstatSync(dataDir, { throwIfNoEntry: false });
      if (parent && !parent.isDirectory()) throw new HttpError(400, `安装位置需要是目录：${dataDir}`);
      const occupied = lstatSync(dest, { throwIfNoEntry: false });
      if ((before || occupied) && !replace) throw new HttpError(409, `插件 ${id} 已有安装记录或目录，确认后可以覆盖更新`);
      if (occupied && !occupied.isDirectory()) throw new HttpError(400, `安装位置需要是目录：${dest}`);

      const previousOff = off();
      const disabledSet = new Set(previousOff);
      const beforeUniqueGroups = uniqueGroupsOf(before?.package?.manifest);
      const afterUniqueGroups = uniqueGroupsOf(pkg.manifest);
      const wasLiveUniqueGroups = before ? beforeUniqueGroups.filter((groupId) => isLiveInGroup(groupId, id)) : [];
      const liveConflictGroup = afterUniqueGroups.find((groupId) =>
        uniqueMembers(groupId).some((other) => other !== id && isLiveInGroup(groupId, other)),
      );
      if (before && wasLiveUniqueGroups.length && liveConflictGroup) {
        const currentOwner = uniqueMembers(liveConflictGroup).find((other) => other !== id && isLiveInGroup(liveConflictGroup, other))!;
        throw new HttpError(409, `更新「${pluginLabel(id)}」新增的能力组「${groupTitle(liveConflictGroup)}」当前由「${pluginLabel(currentOwner)}」提供，请先处理冲突后再更新`);
      }
      const uniqueConflictOnInstall = liveConflictGroup !== undefined;
      const installStopped = disabledSet.has(id) || uniqueConflictOnInstall;
      let changedOff = false;
      const promotedStandbys: string[] = [];

      await runtime.unload(id);
      before?.configDisposer?.();
      if (before) delete before.configDisposer;
      try {
        if (occupied) await renamePath(dest, backup);
        if (codeDir) mkdirSync(dataDir, { recursive: true });
        await renamePath(candidate, dest);
        const now = Date.now();
        let bundledDigest: string | undefined;
        if (codeDir && bundled.has(id)) {
          try { bundledDigest = contentDigest(bundled.get(id)!.dir); } catch (error) { log('host', `插件 ${id} 的随包代码摘要读取失败`, errorText(error)); }
        }
        const record = { id, version: version ?? pkg.manifest?.version ?? null, source, ...(codeDir ? { codeDir } : {}),
          ...(bundledDigest ? { bundledDigest } : {}),
          installedAt: previous?.record.installedAt ?? now, updatedAt: now };
        const item = { record, dir: dest };
        attempted = item;
        await loadPackage(item, { pkg, stopped: installStopped }).catch((error: unknown) => { throw new HttpError(400, errorText(error)); });
        if (source.kind === 'npm' && running?.state === 'started' && !installStopped) {
          const active = runtime.list().find((row) => row.name === id);
          if (active?.state !== 'started') throw new HttpError(400, active?.error ?? '新版插件未能启动');
        }
        // If replacing a live unique-group provider that still declares the group failed to start or register it, roll back to the working previous version.
        const lostDeclared = wasLiveUniqueGroups.filter((groupId) => afterUniqueGroups.includes(groupId) && !hasLiveImplementation(groupId, id));
        if (before && !installStopped && lostDeclared.length) {
          const active = runtime.list().find((row) => row.name === id);
          throw new HttpError(400, active?.error ?? `更新「${pluginLabel(id)}」后未能登记能力组「${lostDeclared.map(groupTitle).join('、')}」，已恢复原版本`);
        }
        // If replacing a live unique-group provider intentionally dropped a group that has other candidates, promote a standby (or roll back if none can start).
        const droppedWithPeers = wasLiveUniqueGroups.filter((groupId) =>
          !afterUniqueGroups.includes(groupId) && !hasLiveImplementation(groupId, id) && uniqueMembers(groupId).some((other) => other !== id),
        );
        if (before && droppedWithPeers.length) {
          const recovery = await recoverUniqueGroups(droppedWithPeers, { exclude: new Set([id]) });
          promotedStandbys.push(...recovery.activated);
          if (recovery.uncovered.length) {
            const missingTitles = recovery.uncovered.map(groupTitle).join('、');
            throw new HttpError(400, `更新「${pluginLabel(id)}」后能力组「${missingTitles}」无可用替补，已恢复原版本`);
          }
          const nextDisabled = new Set(previousOff);
          if (installStopped) nextDisabled.add(id);
          for (const enabledId of recovery.activated) nextDisabled.delete(enabledId);
          for (const disabledId of recovery.disabled) nextDisabled.add(disabledId);
          const nextList = [...nextDisabled];
          if (nextList.length !== previousOff.length || nextList.some((x, i) => x !== previousOff[i])) {
            config().set('settings', 'plugins.disabled', nextList);
            changedOff = true;
          }
          saveIndex([...recordList().filter((row) => row.id !== id), record]);
          registered.set(id, item);
          committed = true;
          for (const enabledId of recovery.activated) runtime.emit('plugin.changed', { name: enabledId, kind: 'enabled' });
          for (const disabledId of recovery.disabled) runtime.emit('plugin.changed', { name: disabledId, kind: 'disabled' });
        } else {
          const nextDisabled = new Set(previousOff);
          if (installStopped) nextDisabled.add(id);
          const cleanedFailed: string[] = [];
          // If this fresh or updated plugin is now live in a unique group, move stale failed peers in the same group to disabled.
          if (!installStopped && isStarted(id) && afterUniqueGroups.length) {
            for (const groupId of afterUniqueGroups) {
              if (!hasLiveImplementation(groupId, id)) continue;
              for (const other of uniqueMembers(groupId)) {
                if (other === id) continue;
                if (runtimeState(other) === 'failed') {
                  if (!nextDisabled.has(other)) {
                    nextDisabled.add(other);
                    cleanedFailed.push(other);
                  }
                } else if (!nextDisabled.has(other) && !isLiveInGroup(groupId, other)) {
                  nextDisabled.add(other);
                }
              }
            }
          }
          const nextList = [...nextDisabled];
          if (nextList.length !== previousOff.length || nextList.some((x, i) => x !== previousOff[i])) {
            config().set('settings', 'plugins.disabled', nextList);
            changedOff = true;
          }
          saveIndex([...recordList().filter((row) => row.id !== id), record]);
          registered.set(id, item);
          committed = true;
          for (const disabledId of cleanedFailed) runtime.emit('plugin.changed', { name: disabledId, kind: 'disabled' });
        }
      } catch (error) {
        attempted?.configDisposer?.();
        await runtime.unload(id);
        for (const standby of promotedStandbys) await disableOne(standby).catch(() => {});
        if (changedOff) {
          try { config().set('settings', 'plugins.disabled', previousOff); } catch (rollbackError) { log('host', `插件 ${id} 的停用名单回滚失败`, rollbackError); }
        }
        if (!existsSync(candidate) && existsSync(dest)) await renamePath(dest, candidate);
        if (existsSync(backup)) await renamePath(backup, dest);
        if (before) await restoreItem(before);
        throw error;
      }
      try {
        // Only a fresh reinstall unarchives the bound topic, and only when the plugin's own uninstall archived it.
        // An overwrite update never touches topics; recovery happens after the install is committed.
        if (!before) {
          const owned = boundTopic(id);
          if (owned && owned.archivedAt !== null && topicOwnership(runtime.get('topics')).archivedBy(owned.id) === `plugin:${id}`) {
            const state = runtime.list().find((plugin) => plugin.name === id)?.state;
            if (state === 'started') runtime.get('topics').unarchive(owned.id, `plugin:${id}`);
            else log('host', `插件 ${id} 启动后状态为 ${state ?? 'missing'}，主题 ${owned.id} 保持归档`);
          }
        }
      } catch (recoveryError) {
        log('host', `插件 ${id} 的主题恢复失败，安装已完成`, recoveryError);
      }
      const oldPkg = before?.record.source.kind === 'npm' ? before.record.source.package : undefined;
      const newPkg = source.kind === 'npm' ? source.package : undefined;
      updates.clear(id, oldPkg);
      if (newPkg && newPkg !== oldPkg) updates.clear(id, newPkg);
      shadowed.delete(id);
      syncBundledNotice(id);
      runtime.emit('plugin.changed', { name: id, kind: before ? 'updated' : 'installed' });
      return detail(id);
    } finally {
      if (committed || !existsSync(backup)) stage.release();
    }
  }

  function installDirectory(path: string, replace = false, expectedId?: string) {
    if (!isAbsolute(path) || !existsSync(path) || !statSync(path).isDirectory()) throw new HttpError(400, '请选择实际存在的本地插件目录（绝对路径）');
    const root = realpathSync(path);
    return install({ kind: 'local-directory', path: resolve(path) }, (dir) => cp(root, dir, {
      recursive: true,
      filter(file) {
        if (join(root, basename(file)) === file && basename(file).toLowerCase() === 'settings.json') return false;
        const info = lstatSync(file);
        if (!info.isFile() && !info.isDirectory()) throw new HttpError(400, `插件目录只支持普通文件和目录：${file}`);
        return true;
      },
    }), replace, { expectedId });
  }

  async function reload(name: string) {
    const before = runtime.list().find((plugin) => plugin.name === name);
    if (!before) throw new HttpError(404, `没有这个插件：${name}`);
    if (before.core) throw new HttpError(400, `core plugin cannot be switched off: ${name}`);
    if (before.state !== 'started') throw new HttpError(400, `${name} 现在没在运行（${before.state}），重新读不了：要启用它用 host.plugin_switch`);
    const wasLiveUniqueGroups = uniqueGroupsOf(registered.get(name)?.package?.manifest).filter((groupId) => isLiveInGroup(groupId, name));
    await runtime.reload(name);
    const vacated = wasLiveUniqueGroups.filter((groupId) => !hasLiveImplementation(groupId, name));
    if (vacated.length) {
      const previousOff = off();
      const activated: string[] = [];
      const disabledPeers: string[] = [];
      let changedOff = false;
      try {
        const recovery = await recoverUniqueGroups(vacated, { exclude: new Set([name]) });
        activated.push(...recovery.activated);
        disabledPeers.push(...recovery.disabled);
        if (recovery.uncovered.length) {
          throw new HttpError(400, `热重载「${pluginLabel(name)}」后能力组「${recovery.uncovered.map(groupTitle).join('、')}」无可用替补`);
        }
        const nextDisabled = new Set(previousOff);
        for (const enabledId of activated) nextDisabled.delete(enabledId);
        for (const disabledId of disabledPeers) nextDisabled.add(disabledId);
        if (activated.length && !isStarted(name)) nextDisabled.add(name);
        const nextList = [...nextDisabled];
        if (nextList.length !== previousOff.length || nextList.some((x, i) => x !== previousOff[i])) {
          config().set('settings', 'plugins.disabled', nextList);
          changedOff = true;
        }
      } catch (error) {
        for (const standby of activated) await disableOne(standby).catch(() => {});
        if (changedOff) {
          try { config().set('settings', 'plugins.disabled', previousOff); } catch (rollbackError) { log('host', `插件 ${name} 热重载回滚停用名单失败`, rollbackError); }
        }
        if (!isStarted(name)) await enableOne(name).catch(() => {});
        throw error;
      }
      for (const id of disabledPeers) runtime.emit('plugin.changed', { name: id, kind: 'disabled' });
      for (const id of activated) runtime.emit('plugin.changed', { name: id, kind: 'enabled' });
    }
    runtime.emit('plugin.changed', { name, kind: 'reloaded' });
    return runtime.list().filter((plugin) => plugin.name === name);
  }

  function installArchive(filename: string, buffer: Buffer, replace: boolean) {
    return install({ kind: 'local-archive', filename }, (dir) => extractPluginArchive(buffer, dir), replace);
  }

  /**
   * A package on this machine is read once from the file descriptor that was opened: its type and size are what
   * that descriptor shows, so a path that changes after it was picked is refused like a bad upload. Opening does
   * not wait on a pipe or device. The installed copy does not depend on the file afterwards.
   */
  function installArchiveFile(path: string, replace = false) {
    const filename = basename(path);
    const missing = () => new HttpError(400, '请选择实际存在的 .tgz 或 .tar.gz 插件离线包（绝对路径）');
    if (!isAbsolute(path) || !/\.(?:tgz|tar\.gz)$/i.test(filename)) throw missing();
    let fd: number;
    try {
      fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
    } catch {
      throw missing();
    }
    try {
      if (!fstatSync(fd).isFile()) throw missing();
      const buffer = Buffer.alloc(PLUGIN_ARCHIVE_LIMIT + 1);
      let size = 0, read: number;
      while (size < buffer.length && (read = readSync(fd, buffer, size, buffer.length - size, null)) > 0) size += read;
      if (size > PLUGIN_ARCHIVE_LIMIT) throw new HttpError(413, '插件离线包太大');
      return installArchive(filename, buffer.subarray(0, size), replace);
    } finally {
      closeSync(fd);
    }
  }

  const jobs = pluginJobs((job) => runtime.emit('plugin.job.changed', job));
  const stampOf = (item?: Installation) => item && `${JSON.stringify(item.record.source)}@${item.record.updatedAt}`;

  /** Resolving and downloading wait for npm, not for other plugin changes; only the install itself takes its turn. */
  async function installNpm(pkg: string, replace: boolean, expected: { id: string; version: string; integrity: string } | undefined,
    basis: Map<string, string>, progress: (change: Partial<Pick<PluginJob, 'phase' | 'version'>>) => void) {
    const resolved = expected
      ? { release: await npmRelease(pkg, expected.version), latestCompatible: true }
      : await npmCompatibleRelease(pkg, home.codeVersion);
    if (!resolved.release) throw new HttpError(409, 'latest 不兼容、无兼容更新');
    const release = resolved.release;
    if (!npmReleaseCompatible(release, home.codeVersion)) {
      throw new HttpError(409, hostletCompatibilityError(release.hostlet, home.codeVersion));
    }
    if (expected && release.integrity !== expected.integrity) throw new HttpError(409, 'npm 版本的完整性记录已变，请重新检查更新');
    progress({ phase: 'download', version: release.version });
    const stage = home.storage.temporary('plugin-npm');
    try {
      const downloads = join(stage.path, 'download');
      mkdirSync(downloads);
      const archive = await npmArchive(release, downloads);
      progress({ phase: 'install' });
      return await changePlugin(() => install({ kind: 'npm', package: pkg }, (dir) => extractPluginArchive(archive, dir), replace,
        { expectedId: expected?.id, version: release.version, basis }));
    } finally {
      stage.release();
    }
  }

  /**
   * npm work takes seconds to half a minute. A person gets the accepted job at once and follows it on the plugins page;
   * a member's call waits for the result, as before.
   */
  function npmJob(init: Pick<PluginJob, 'package' | 'version' | 'name' | 'replace'>, caller: Caller,
    expected?: { id: string; version: string; integrity: string }) {
    // What is installed when the job is accepted; the install itself goes ahead only if its plugin is still that.
    const basis = new Map([...registered].flatMap(([id, item]) => { const stamp = stampOf(item); return stamp ? [[id, stamp] as const] : []; }));
    const job = jobs.start(init, (progress) => installNpm(init.package, init.replace, expected, basis, progress));
    return caller.member ? jobs.wait(job.id) : job;
  }

  function installNpmPackage(pkg: string, replace: boolean, caller: Caller) {
    if (!isNpmPackage(pkg)) throw new HttpError(400, '请提供 npm 包名');
    jobs.idle(pkg);
    const installed = [...registered.values()].find(({ record: { source } }) => source.kind === 'npm' && source.package === pkg);
    if (installed && !replace) throw new HttpError(409, `插件 ${installed.record.id} 已从 ${pkg} 安装，确认后可以覆盖更新`);
    return npmJob({ package: pkg, replace }, caller);
  }

  const npmTarget = (id: string): NpmUpdateTarget | undefined => {
    const active = registered.get(id);
    const item = active && active.record.source.kind !== 'builtin' ? active : shadowed.get(id);
    if (!item || item.record.source.kind !== 'npm' || !isNpmVersion(item.record.version)) return undefined;
    return { id, package: item.record.source.package, version: item.record.version, title: pluginLabel(id), hostVersion: home.codeVersion ?? '' };
  };
  const updates = pluginUpdateChecker({
    home,
    notices: () => (runtime.has('notices') ? runtime.get('notices') : undefined),
    listNpm: () => Array.from(registered.keys(), npmTarget).filter((target): target is NpmUpdateTarget => !!target),
    getNpm: npmTarget,
    fetchCompatibleRelease: npmCompatibleRelease,
  });

  async function checkUpdate(name: string) {
    const { source, version } = external(name).record;
    if (source.kind !== 'npm' || !isNpmVersion(version)) throw new HttpError(400, '只有 npm 安装的插件可检查 Registry 更新');
    const token = updates.begin(name);
    const resolved = await npmCompatibleRelease(source.package, home.codeVersion);
    const available = resolved.release && newerNpmVersion(resolved.release.version, version) ? resolved.release : null;
    const current = npmTarget(name);
    if (current && current.package === source.package && current.version === version) {
      await updates.record(current, available, token);
    }
    return {
      installed: version,
      available,
      ...(!resolved.latestCompatible && !available ? { message: 'latest 不兼容、无兼容更新', latest: resolved.latest } : {}),
    };
  }

  async function update(name: string, caller: Caller, version?: string, integrity?: string) {
    const { source, version: installed } = external(name).record;
    if (source.kind === 'npm') {
      if (!isNpmVersion(version) || !integrity || sha512Integrity(integrity) !== integrity) {
        throw new HttpError(400, '请先检查 npm 更新，确认具体版本和 SHA-512 后升级');
      }
      jobs.idle(source.package);
      if (!isNpmVersion(installed) || !newerNpmVersion(version, installed)) throw new HttpError(409, '所选版本没有比已安装的版本新');
      return npmJob({ package: source.package, version, name, replace: true }, caller, { id: name, version, integrity });
    }
    // Read where it comes from again in the queue: an uninstall or reinstall ahead of it may have changed that.
    return changePlugin(async () => {
      const { source } = external(name).record;
      if (source.kind === 'npm' || version !== undefined || integrity !== undefined) throw new HttpError(409, '插件的安装来源已变，请重新确认');
      if (source.kind === 'local-directory') return installDirectory(source.path, true, name);
      throw new HttpError(400, '离线包插件需要上传新版安装包来更新');
    });
  }

  interface SwitchEffect {
    group: string;
    groupTitle: string;
    plugin: string;
    pluginTitle: string;
  }
  interface SwitchPlan {
    disable: SwitchEffect[];
    enable: SwitchEffect[];
    /** Exact unique-group handover obligations recorded before per-plugin deduplication: groupId -> expected live pluginId. */
    obligations: Map<string, string>;
  }
  interface IssuedSwitchPlan {
    name: string;
    action: 'enable' | 'disable';
    key: string;
    used: boolean;
  }
  const pendingSwitchPlans = new Map<string, IssuedSwitchPlan>();
  let switchPlanSeq = 0;

  const installStamp = (id: string): string => {
    const it = registered.get(id);
    return it ? `${it.record.source.kind}:${it.record.installedAt}:${it.record.updatedAt}` : '';
  };

  function switchPlanKey(name: string, action: 'enable' | 'disable', plan: SwitchPlan): string {
    const disable = plan.disable.map((e) => `${e.plugin}@${installStamp(e.plugin)}`).sort().join(',');
    const enable = plan.enable.map((e) => `${e.plugin}@${installStamp(e.plugin)}`).sort().join(',');
    const obligations = [...plan.obligations.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([g, owner]) => `${g}=${owner}@${installStamp(owner)}`)
      .join(',');
    return `${name}@${installStamp(name)}|${action}|off:${disable}|on:${enable}|own:${obligations}`;
  }

  function issueSwitchPlan(name: string, action: 'enable' | 'disable', plan: SwitchPlan): { plan: string } {
    const token = `sp_${++switchPlanSeq}_${randomBytes(6).toString('hex')}`;
    pendingSwitchPlans.set(token, { name, action, key: switchPlanKey(name, action, plan), used: false });
    if (pendingSwitchPlans.size > 128) {
      const oldest = pendingSwitchPlans.keys().next().value;
      if (oldest) pendingSwitchPlans.delete(oldest);
    }
    return { plan: token };
  }

  function planSwitch(name: string, action: 'enable' | 'disable'): SwitchPlan {
    const plan: SwitchPlan = { disable: [], enable: [], obligations: new Map() };
    const item = registered.get(name);
    const running = runtime.list().find((info) => info.name === name);
    if (!item && !running) throw new HttpError(404, `没有这个插件：${name}`);
    if (running?.core) throw new HttpError(400, `core plugin cannot be switched off: ${name}`);
    const uniqueGroups = uniqueGroupsOf(item?.package?.manifest);
    if (!uniqueGroups.length) return plan;
    const disabled = new Set(off());
    const failedNow = failedPlugins();
    if (action === 'enable') {
      if (!disabled.has(name) && running?.state === 'started' && uniqueGroups.every((g) => hasLiveImplementation(g, name))) return plan;
      const seen = new Set<string>();
      const displaced = new Set<string>();
      for (const groupId of uniqueGroups) {
        plan.obligations.set(groupId, name);
        const liveOthers = uniqueMembers(groupId)
          .filter((other) => other !== name && isLiveInGroup(groupId, other))
          .sort(compareGroupMember(new Set(uniqueMembers(groupId).filter((id) => isLiveInGroup(groupId, id))), failedNow));
        for (const other of liveOthers) {
          displaced.add(other);
          if (seen.has(other)) continue;
          seen.add(other);
          plan.disable.push({ group: groupId, groupTitle: groupTitle(groupId), plugin: other, pluginTitle: pluginLabel(other) });
        }
      }
      // If any displaced plugin uniquely owns additional groups not covered by `name`, plan replacements for them too.
      const claimed = new Set(uniqueGroups);
      for (const other of displaced) {
        for (const vacatedGroup of uniqueGroupsOf(manifestOf(other))) {
          if (claimed.has(vacatedGroup)) continue;
          if (uniqueMembers(vacatedGroup).some((id) => id !== name && !displaced.has(id) && isLiveInGroup(vacatedGroup, id))) continue;
          const candidates = uniqueMembers(vacatedGroup)
            .filter((id) => id !== name && !displaced.has(id) && canTakeOverUnique(id, claimed, displaced))
            .sort(compareGroupMember(new Set(), failedNow));
          if (!candidates.length) {
            throw new HttpError(400, `停用「${pluginLabel(other)}」会导致能力组「${groupTitle(vacatedGroup)}」没有可用替补，不能启用「${pluginLabel(name)}」`);
          }
          const chosen = candidates[0]!;
          for (const og of uniqueGroupsOf(manifestOf(chosen))) {
            claimed.add(og);
            plan.obligations.set(og, chosen);
          }
          plan.enable.push({ group: vacatedGroup, groupTitle: groupTitle(vacatedGroup), plugin: chosen, pluginTitle: pluginLabel(chosen) });
        }
      }
      return plan;
    }
    if (disabled.has(name) && (!running || running.state === 'stopped')) return plan;
    const vacatedBy = new Set([name]);
    const claimed = new Set<string>();
    for (const groupId of uniqueGroups) {
      if (!isLiveInGroup(groupId, name) && hasLiveImplementation(groupId)) continue;
      if (claimed.has(groupId)) continue;
      const members = uniqueMembers(groupId);
      if (members.some((other) => other !== name && isLiveInGroup(groupId, other))) continue;
      const candidates = members
        .filter((other) => other !== name && canTakeOverUnique(other, claimed, vacatedBy))
        .sort(compareGroupMember(new Set(), failedNow));
      if (!candidates.length) {
        throw new HttpError(400, `「${pluginLabel(name)}」是能力组「${groupTitle(groupId)}」当前唯一可用的实现，不能停用`);
      }
      const chosen = candidates[0]!;
      for (const og of uniqueGroupsOf(manifestOf(chosen))) {
        claimed.add(og);
        plan.obligations.set(og, chosen);
      }
      plan.enable.push({ group: groupId, groupTitle: groupTitle(groupId), plugin: chosen, pluginTitle: pluginLabel(chosen) });
    }
    return plan;
  }

  function switchNotice(name: string, action: 'enable' | 'disable', plan: SwitchPlan): string {
    if (action === 'enable' && (plan.disable.length || plan.enable.length)) {
      const disableDetails = plan.disable.map((e) => `「${e.groupTitle}」当前的「${e.pluginTitle}」`).join('、');
      const enableDetails = plan.enable.map((e) => `「${e.pluginTitle}」（${e.groupTitle}）`).join('、');
      if (plan.disable.length && plan.enable.length) {
        return `启用「${pluginLabel(name)}」将同时停用${disableDetails}，并改为启用${enableDetails}，确认后继续。`;
      }
      return `启用「${pluginLabel(name)}」将同时停用${disableDetails}，确认后继续。`;
    }
    if (action === 'disable' && plan.enable.length) {
      const details = plan.enable.map((e) => `「${e.pluginTitle}」（${e.groupTitle}）`).join('、');
      return `停用「${pluginLabel(name)}」后，会改为启用${details}，确认后继续。`;
    }
    return '';
  }

  async function disableOne(name: string): Promise<void> {
    const item = registered.get(name);
    const before = runtime.list().find((info) => info.name === name);
    if (!item || before) await runtime.disable(name);
  }

  async function enableOne(name: string): Promise<void> {
    const item = registered.get(name);
    const before = runtime.list().find((info) => info.name === name);
    if (item && !before) await loadPackage(item, { stopped: false });
    else await runtime.enable(name);
  }

  async function recoverUniqueGroups(
    groupIds: Iterable<string>,
    opts: { exclude?: ReadonlySet<string> } = {},
  ): Promise<{ activated: string[]; disabled: string[]; uncovered: string[] }> {
    const { exclude = new Set<string>() } = opts;
    const disabledNow = new Set(off());
    const activated: string[] = [];
    const disabledList: string[] = [];
    const uncovered: string[] = [];
    for (const groupId of groupIds) {
      if (hasLiveImplementation(groupId)) continue;
      const members = uniqueMembers(groupId).filter((id) => !exclude.has(id));
      if (!members.length) continue;
      const candidates = members
        .filter((id) => canTakeOverUnique(id, new Set(), new Set()))
        .sort(compareGroupMember(new Set(), failedPlugins()));
      let chosen: string | undefined;
      for (const candidate of candidates) {
        try {
          await enableOne(candidate);
          if (satisfiesUniqueGroups(candidate, [groupId])) {
            disabledNow.delete(candidate);
            // Exclude non-live/failed peers from next boot without overwriting their runtime `failed` state and error reason.
            for (const og of uniqueGroupsOf(manifestOf(candidate))) {
              for (const peer of uniqueMembers(og)) {
                if (peer !== candidate && !exclude.has(peer) && !disabledNow.has(peer) && !isLiveInGroup(og, peer)) {
                  disabledNow.add(peer);
                  disabledList.push(peer);
                }
              }
            }
            activated.push(candidate);
            chosen = candidate;
            break;
          }
          // If the candidate changed on disk while stopped and started without registering the required group, stop it before trying the next candidate.
          // If it failed to start, preserve its `failed` state and error text so subsequent selection ranks healthy candidates ahead of it.
          if (isStarted(candidate)) await disableOne(candidate).catch(() => {});
        } catch (error) {
          log('host', `恢复能力组「${groupTitle(groupId)}」替补 ${candidate} 失败`, errorText(error));
        }
      }
      if (!chosen) uncovered.push(groupId);
    }
    return { activated, disabled: disabledList, uncovered };
  }

  async function switchPlugin(
    name: string,
    action: 'enable' | 'disable',
    opts: { approved?: boolean; confirm?: boolean; plan?: string } = {},
  ) {
    const plan = planSwitch(name, action);
    const hasEffects = plan.disable.length > 0 || plan.enable.length > 0;
    if (!opts.approved) {
      if (opts.plan !== undefined) {
        const issued = pendingSwitchPlans.get(opts.plan);
        const currentKey = switchPlanKey(name, action, plan);
        if (opts.confirm === false || !issued || issued.used || issued.name !== name || issued.action !== action || issued.key !== currentKey) {
          const message = hasEffects ? switchNotice(name, action, plan) : '受影响的插件组合已变化，请重新确认';
          throw new HttpError(409, message, undefined, undefined, issueSwitchPlan(name, action, plan));
        }
        issued.used = true;
      } else if (hasEffects) {
        throw new HttpError(409, switchNotice(name, action, plan), undefined, undefined, issueSwitchPlan(name, action, plan));
      }
    }
    const overrides = new Set(off());
    const beforeStates = new Map(runtime.list().map((info) => [info.name, info.state]));
    const wasStarted = beforeStates.get(name) === 'started';
    const disabling = action === 'disable';
    const disabledTargets: string[] = [];
    const enabledTargets: string[] = [];
    const enableEffects = plan.enable.filter((effect, idx, arr) => arr.findIndex((other) => other.plugin === effect.plugin) === idx);
    const obligationsFor = (pluginId: string): string[] =>
      [...plan.obligations.entries()].filter(([, owner]) => owner === pluginId).map(([groupId]) => groupId);

    const persistOverrides = (): boolean => {
      let changed = false;
      const setDisabled = (id: string, stop: boolean) => {
        if (overrides.has(id) === stop) return;
        if (stop) overrides.add(id);
        else overrides.delete(id);
        changed = true;
      };
      setDisabled(name, disabling);
      for (const id of disabledTargets) setDisabled(id, true);
      for (const id of enabledTargets) setDisabled(id, false);
      if (changed) config().set('settings', 'plugins.disabled', [...overrides]);
      return changed;
    };

    let overridesChanged = false;
    if (disabling) {
      const activated: string[] = [];
      try {
        await disableOne(name);
        if (enableEffects.length) {
          let fallbackError: string | undefined;
          for (const effect of enableEffects) {
            const candidate = effect.plugin;
            const required = obligationsFor(candidate);
            try {
              await enableOne(candidate);
              const state = runtime.list().find((info) => info.name === candidate);
              if (satisfiesUniqueGroups(candidate, required)) {
                activated.push(candidate);
                continue;
              }
              if (state?.state === 'started') {
                await disableOne(candidate).catch(() => {});
                const missingTitles = required.filter((g) => !hasLiveImplementation(g, candidate)).map(groupTitle).join('、') || effect.groupTitle;
                fallbackError = `能力组「${missingTitles}」的替补实现「${effect.pluginTitle}」未登记该能力组，已保留「${pluginLabel(name)}」`;
              } else {
                const errMsg = state?.error ?? `状态为 ${state?.state ?? 'missing'}`;
                fallbackError = `能力组「${effect.groupTitle}」的替补实现「${effect.pluginTitle}」未能启动（${errMsg}），已保留「${pluginLabel(name)}」`;
              }
              break;
            } catch (error) {
              fallbackError = `能力组「${effect.groupTitle}」的替补实现「${effect.pluginTitle}」未能启动（${errorText(error)}），已保留「${pluginLabel(name)}」`;
              break;
            }
          }
          if (!fallbackError) {
            const missing = [...plan.obligations.entries()].filter(([g, owner]) => !hasLiveImplementation(g, owner));
            if (missing.length) {
              fallbackError = `能力组「${missing.map(([g]) => groupTitle(g)).join('、')}」未能完成接替登记，已保留「${pluginLabel(name)}」`;
            }
          }
          if (fallbackError) throw new HttpError(400, fallbackError);
          enabledTargets.push(...activated);
        }
        overridesChanged = persistOverrides();
      } catch (error) {
        for (const id of activated) await disableOne(id).catch(() => {});
        if (wasStarted) await enableOne(name).catch(() => {});
        throw error;
      }
    } else {
      const disabledLive: string[] = [];
      const activatedReplacements: string[] = [];
      try {
        for (const effect of plan.disable) {
          await disableOne(effect.plugin);
          disabledLive.push(effect.plugin);
          disabledTargets.push(effect.plugin);
        }
        // Record stale failed peers in the same unique groups in plugins.disabled without erasing their failed state/reason.
        for (const groupId of uniqueGroupsOf(manifestOf(name))) {
          for (const peer of uniqueMembers(groupId)) {
            if (peer === name || disabledTargets.includes(peer)) continue;
            if (runtimeState(peer) === 'failed') {
              disabledTargets.push(peer);
            }
          }
        }
        const requiredForName = obligationsFor(name);
        await enableOne(name);
        if (disabledTargets.length || enableEffects.length) {
          const started = runtime.list().find((info) => info.name === name);
          if (!satisfiesUniqueGroups(name, requiredForName)) {
            const missingTitles = requiredForName.filter((g) => !hasLiveImplementation(g, name)).map(groupTitle).join('、');
            throw new HttpError(400, started?.error ?? (missingTitles
              ? `插件 ${name} 未登记能力组「${missingTitles}」，已保留原组合`
              : `插件 ${name} 未能登记所需能力组`));
          }
        }
        for (const effect of enableEffects) {
          const candidate = effect.plugin;
          const required = obligationsFor(candidate);
          await enableOne(candidate);
          const state = runtime.list().find((info) => info.name === candidate);
          if (!satisfiesUniqueGroups(candidate, required)) {
            if (state?.state === 'started') await disableOne(candidate).catch(() => {});
            const missingTitles = required.filter((g) => !hasLiveImplementation(g, candidate)).map(groupTitle).join('、') || effect.groupTitle;
            const errMsg = state?.state === 'started'
              ? `未登记能力组「${missingTitles}」`
              : (state?.error ?? `状态为 ${state?.state ?? 'missing'}`);
            throw new HttpError(400, `能力组「${missingTitles}」的替补实现「${effect.pluginTitle}」未能启动（${errMsg}），已保留原组合`);
          }
          activatedReplacements.push(candidate);
        }
        if (disabledTargets.length || enableEffects.length) {
          const missing = [...plan.obligations.entries()].filter(([g, owner]) => !hasLiveImplementation(g, owner));
          if (missing.length) {
            throw new HttpError(400, `能力组「${missing.map(([g]) => groupTitle(g)).join('、')}」未能完成接替登记，已保留原组合`);
          }
        }
        enabledTargets.push(...activatedReplacements);
        overridesChanged = persistOverrides();
      } catch (error) {
        if (!wasStarted && isStarted(name)) await disableOne(name).catch(() => {});
        for (const id of activatedReplacements) await disableOne(id).catch(() => {});
        for (const id of disabledLive) await enableOne(id).catch(() => {});
        throw error;
      }
    }

    const plugins = list();
    for (const id of disabledTargets) runtime.emit('plugin.changed', { name: id, kind: 'disabled' });
    if (overridesChanged || beforeStates.get(name) !== plugins.find((info) => info.name === name)?.state) {
      runtime.emit('plugin.changed', { name, kind: disabling ? 'disabled' : 'enabled' });
    }
    for (const id of enabledTargets) runtime.emit('plugin.changed', { name: id, kind: 'enabled' });
    return plugins;
  }

  async function restoreBundled(item: Installation, fallback: Installation) {
    const name = item.record.id;
    let pkg: PluginPackage;
    try {
      pkg = readPluginPackage(fallback.dir, groups);
    } catch (error) {
      throw new HttpError(400, `插件 ${name} 的随包版本读不进来：${errorText(error)}`);
    }
    const previousOff = off();
    const wasLiveUniqueGroups = uniqueGroupsOf(item.package?.manifest).filter((groupId) => isLiveInGroup(groupId, name));
    const stage = home.storage.temporary('plugin-restore-builtin');
    const backup = join(stage.path, 'package');
    let committed = false;
    let changedOff = false;
    const promotedStandbys: string[] = [];
    const disabledStandbys: string[] = [];
    try {
      await runtime.unload(name);
      item.configDisposer?.();
      delete item.configDisposer;
      try {
        if (existsSync(item.dir)) await renamePath(item.dir, backup);
        await loadPackage(fallback, { pkg });
        const running = runtime.list().find((info) => info.name === name);
        if (running?.state === 'failed') throw new Error(running.error ?? '随包版本启动失败');
        const droppedWithPeers = wasLiveUniqueGroups.filter((groupId) =>
          !hasLiveImplementation(groupId, name) && uniqueMembers(groupId).some((other) => other !== name),
        );
        if (droppedWithPeers.length) {
          const recovery = await recoverUniqueGroups(droppedWithPeers, { exclude: new Set([name]) });
          promotedStandbys.push(...recovery.activated);
          disabledStandbys.push(...recovery.disabled);
          if (recovery.uncovered.length) {
            throw new Error(`切回随包版后能力组「${recovery.uncovered.map(groupTitle).join('、')}」无可用替补`);
          }
          const nextDisabled = new Set(previousOff);
          for (const enabledId of recovery.activated) nextDisabled.delete(enabledId);
          for (const disabledId of recovery.disabled) nextDisabled.add(disabledId);
          const nextList = [...nextDisabled];
          if (nextList.length !== previousOff.length || nextList.some((x, i) => x !== previousOff[i])) {
            config().set('settings', 'plugins.disabled', nextList);
            changedOff = true;
          }
        }
        saveIndex(recordList().filter((record) => record.id !== name));
        registered.set(name, fallback);
        committed = true;
      } catch (error) {
        await runtime.unload(name);
        fallback.configDisposer?.();
        delete fallback.configDisposer;
        for (const standby of promotedStandbys) await disableOne(standby).catch(() => {});
        if (changedOff) {
          try { config().set('settings', 'plugins.disabled', previousOff); } catch (rollbackError) { log('host', `插件 ${name} 切回随包版的停用名单回滚失败`, rollbackError); }
        }
        if (existsSync(backup)) {
          if (existsSync(item.dir)) await renamePath(item.dir, join(stage.path, 'discarded'));
          await renamePath(backup, item.dir);
        }
        await restoreItem(item);
        throw new HttpError(400, `插件 ${name} 切回随包版失败：${errorText(error)}`);
      }
    } finally {
      if (committed || !existsSync(backup)) stage.release();
    }
    for (const enabledId of promotedStandbys) runtime.emit('plugin.changed', { name: enabledId, kind: 'enabled' });
    for (const disabledId of disabledStandbys) runtime.emit('plugin.changed', { name: disabledId, kind: 'disabled' });
    updates.clear(name, item.record.source.kind === 'npm' ? item.record.source.package : undefined);
    shadowed.delete(name);
    syncBundledNotice(name);
    runtime.emit('plugin.changed', { name, kind: 'updated' });
    return { name };
  }

  async function uninstall(name: string, purgeData: boolean) {
    const item = external(name);
    const fallback = bundled.get(name);
    if (fallback) return restoreBundled(item, fallback);
    const previousOff = off();
    const wasLiveUniqueGroups = uniqueGroupsOf(item.package?.manifest).filter((groupId) => isLiveInGroup(groupId, name));
    const stage = home.storage.temporary('plugin-uninstall');
    const files = [dirOf(name), ...(purgeData ? [dataOf(name), home.path(pluginSecretsFile(name))] : [])];
    const moved: { from: string; to: string }[] = [];
    let committed = false;
    let changedOff = false;
    const promotedStandbys: string[] = [];
    const disabledStandbys: string[] = [];
    const owned = boundTopic(name);
    const archiveIt = !!owned && owned.archivedAt === null;
    try {
      if (archiveIt) runtime.get('topics').archive(owned.id, `plugin:${name}`);
      await runtime.unload(name);
      item.configDisposer?.();
      for (const [i, from] of files.entries()) {
        if (!existsSync(from)) continue;
        const to = join(stage.path, String(i));
        await renamePath(from, to);
        moved.push({ from, to });
      }
      // If uninstalling a live unique-group provider that has other candidates, verify standby handover and persistence before committing.
      const groupsWithPeers = wasLiveUniqueGroups.filter((groupId) => uniqueMembers(groupId).some((other) => other !== name));
      const nextDisabled = new Set(previousOff);
      nextDisabled.delete(name);
      if (groupsWithPeers.length) {
        const recovery = await recoverUniqueGroups(groupsWithPeers, { exclude: new Set([name]) });
        promotedStandbys.push(...recovery.activated);
        disabledStandbys.push(...recovery.disabled);
        if (recovery.uncovered.length) {
          throw new HttpError(400, `卸载「${pluginLabel(name)}」后能力组「${recovery.uncovered.map(groupTitle).join('、')}」无可用替补，已保留原插件`);
        }
        for (const enabledId of recovery.activated) nextDisabled.delete(enabledId);
        for (const disabledId of recovery.disabled) nextDisabled.add(disabledId);
      }
      const nextList = [...nextDisabled];
      if (nextList.length !== previousOff.length || nextList.some((x, i) => x !== previousOff[i])) {
        config().set('settings', 'plugins.disabled', nextList);
        changedOff = true;
      }
      saveIndex(recordList().filter((record) => record.id !== name));
      registered.delete(name);
      committed = true;
    } catch (error) {
      if (archiveIt && owned) {
        try { runtime.get('topics').unarchive(owned.id, `plugin:${name}`); } catch (rollbackError) { log('host', `插件 ${name} 的主题归档回滚失败`, rollbackError); }
      }
      for (const standby of promotedStandbys) await disableOne(standby).catch(() => {});
      if (changedOff) {
        try { config().set('settings', 'plugins.disabled', previousOff); } catch (rollbackError) { log('host', `插件 ${name} 的停用名单回滚失败`, rollbackError); }
      }
      for (const { from, to } of moved.reverse()) if (existsSync(to)) await renamePath(to, from);
      await restoreItem(item);
      throw error;
    } finally {
      // A plugin's data can be a hundred thousand files.
      if (committed) for (const { to } of moved) await removePath(to, { recursive: true, force: true }).catch(() => {});
      if (committed || !moved.some(({ to }) => existsSync(to))) stage.release();
    }
    for (const enabledId of promotedStandbys) runtime.emit('plugin.changed', { name: enabledId, kind: 'enabled' });
    for (const disabledId of disabledStandbys) runtime.emit('plugin.changed', { name: disabledId, kind: 'disabled' });
    updates.clear(name, item.record.source.kind === 'npm' ? item.record.source.package : undefined);
    shadowed.delete(name);
    syncBundledNotice(name);
    runtime.emit('plugin.changed', { name, kind: 'uninstalled' });
    return { name };
  }

  const plugin: Plugin = {
    name: 'plugins',
    core: true,
    start(ctx) {
      const entry = ctx.get('entry');
      ctx.use({
        phase: Phase.TOPIC_CAPS,
        order: 10,
        async handle(capsCtx) {
          if (!capsCtx.query?.trim()) return;
          const installed = new Set([...registered.values()].filter((item) => item.record.source.kind !== 'builtin').map((item) => item.record.id));
          const installedPackages = new Set([...registered.values()].flatMap((item) => item.record.source.kind === 'npm' ? [item.record.source.package] : []));
          const available = new Map<string, CatalogEntry>();
          for (const source of await pluginCatalog(config().get<string[]>('settings', 'plugins.registries'))) {
            for (const item of source.plugins) {
              if (!installed.has(item.id ?? item.package) && !installedPackages.has(item.package) && !available.has(item.package)) available.set(item.package, item);
            }
          }
          capsCtx.addCaps([...available.values()].map((item) => ({
            id: `catalog:${item.package}`, title: item.name ?? item.id ?? item.package, about: item.description,
            group: '可安装插件', default: false, installed: false,
            enable: { op: 'host.plugin_install', args: { source: { kind: 'npm', package: item.package } } },
          })));
        },
        get: () => ({
          title: '插件目录中尚未安装的可发现能力包',
          when: '带 query 搜索主题能力时',
        }),
      });
      ctx.effect(config().declare({ scope: 'settings', owner: 'core', fields: [
        { key: 'plugins.startTimeoutMs', kind: 'number', minimum: 1, maximum: 2_147_483_647, integer: true, default: 30_000, section: 'runtime',
          label: { default: '插件启动超时（毫秒）', translations: { en: 'Plugin startup timeout (ms)' } },
          description: { default: '每个插件的启动和就绪回调各自使用该时限。', translations: { en: 'Applies independently to each plugin start and ready hook.' } } },
        { key: 'plugins.disabled', kind: 'list', default: [], managedBy: 'host.plugin_switch', description: { default: '被停用的插件。', translations: { zh: '被停用的插件。', en: 'Plugins switched off.' } } },
        { key: 'plugins.registries', kind: 'list', default: ['https://hostlet.dev/plugins.json'],
          label: { default: '插件目录源', translations: { en: 'Plugin catalogs' } },
          description: { default: '能力扩展中浏览的 JSON 目录地址。清空后关闭目录发现。', translations: { en: 'JSON catalog URLs browsed under Extensions. Clear the list to disable discovery.' } } },
      ] }));
      const updateTimeout = () => { runtime.startTimeoutMs = config().get<number>('settings', 'plugins.startTimeoutMs'); };
      updateTimeout();
      ctx.on('config.changed', ({ scope, key }) => {
        if (scope === 'settings' && key === 'plugins.startTimeoutMs') updateTimeout();
      });
      let updateCheckAbort: AbortController | undefined;
      ctx.effect(() => {
        updateCheckAbort?.abort();
        updateCheckAbort = undefined;
      });
      ctx.on('host.started', () => {
        for (const id of registered.keys()) syncBundledNotice(id);
        const failed = list().filter((p) => p.state === 'failed').map(({ name, error }) => ({ name, error: error ?? '启动失败' }));
        runtime.emit('plugins.settled', { failed });
        if (home.checkOnly) return;
        updateCheckAbort?.abort();
        updateCheckAbort = new AbortController();
        void updates.reconcileAndCheck(updateCheckAbort.signal).catch((error: unknown) => {
          log('plugins', '启动后检查 npm 插件更新失败', errorText(error));
        });
      });
      config().setPluginLifecycle({
        isOperationAvailable: (pluginId) => runtime.list().some((plugin) => plugin.name === pluginId && plugin.state === 'started'),
      });
      const pluginName = object({ name: { type: 'string', description: '插件的名字（host.plugins 里列的）' } }, ['name']);
      // A standing or one-time permission for one package: this installation, this action and, to enable, this code.
      const installation = (item: Installation) => `${item.record.source.kind}:${item.record.installedAt}:${item.record.updatedAt}`;
      const switchGrant = (name: string, action: 'enable' | 'disable') => {
        const item = registered.get(name);
        if (!item) return undefined;
        let plan: SwitchPlan;
        try { plan = planSwitch(name, action); } catch { return undefined; }
        const sideEffects = [
          ...plan.disable.map((e) => {
            const other = registered.get(e.plugin);
            return `off:${e.plugin}:${other ? installation(other) : ''}`;
          }),
          ...plan.enable.map((e) => {
            const other = registered.get(e.plugin);
            return `on:${e.plugin}:${other ? `${installation(other)}:${contentDigest(other.dir)}` : ''}`;
          }),
          ...[...plan.obligations.entries()]
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([g, owner]) => `own:${g}=${owner}`),
        ];
        // Enabling loads code from a directory that can change under the loader: bound to what was shown, but asked every
        // time until the loader can take a checked snapshot of the package.
        if (action === 'enable') {
          const suffix = sideEffects.length ? `|${sideEffects.join(',')}` : '';
          const parts: string[] = [];
          if (plan.disable.length) parts.push(`同时停用 ${plan.disable.map((e) => e.plugin).join('、')}`);
          if (plan.enable.length) parts.push(`改为启用 ${plan.enable.map((e) => e.plugin).join('、')}`);
          const note = parts.length ? `，${parts.join('，')}` : '';
          return { key: `${[name, installation(item), action, contentDigest(item.dir)].join('|')}${suffix}`, label: `启用插件 ${name}（当前安装和代码${note}）`, once: true as const };
        }
        if (sideEffects.length) {
          const note = `改为启用 ${plan.enable.map((e) => e.plugin).join('、')}`;
          return { key: `${[name, installation(item), action].join('|')}|${sideEffects.join(',')}`, label: `停用插件 ${name}（${note}）`, once: true as const };
        }
        return { key: [name, installation(item), action].join('|'), label: `停用插件 ${name}（当前安装）` };
      };
      const uninstallGrant = (name: string, purgeData?: boolean) => {
        const item = registered.get(name);
        if (!item || item.record.source.kind === 'builtin') return undefined;
        if (bundled.has(name)) return { key: `${name}|${installation(item)}|builtin`, label: `将插件 ${name} 切回随包版` };
        // Removing what it saved as well binds the same installation, but is asked for every time.
        if (purgeData) return { key: `${name}|${installation(item)}|purge`, label: `卸载插件 ${name} 并删除配置、数据和密钥`, once: true as const };
        return { key: `${name}|${installation(item)}`, label: `卸载插件 ${name}（当前安装，保留配置、数据和密钥）` };
      };
      /** Checked where the change happens, in the queue: what was allowed has to be what is there now. */
      const heldTo = (caller: Caller, current: { key: string } | undefined) => {
        if (caller.grant !== undefined && (current?.key ?? null) !== caller.grant) {
          throw new HttpError(409, '批准的对象已经变了（插件重装、代码或状态变化），这次没有执行。请重新提请，让机主按现在的对象确认');
        }
      };
      /* Every plugin with its state, pushed as a collection in the shape GET /api/plugins returns. */
      const pushedPlugins = ctx.get('push').collection('plugins', { list, key: (row) => row.name });
      ctx.on('plugin.changed', () => pushedPlugins.sync());
      ctx.on('config.changed', () => pushedPlugins.sync());
      /* npm install jobs, pushed as a collection in the shape GET /api/plugin-jobs returns; ended ones drop out of it. */
      const pushedJobs = ctx.get('push').collection('plugin.jobs', { list: () => jobs.list(), key: (job) => job.id });
      ctx.on('plugin.job.changed', () => pushedJobs.sync());
      ctx.effect(entry.op({ name: 'host.plugins', about: '列出核心、内置和已安装的外部插件，以及它们的状态、来源、提供的服务与启动失败原因。', http: ['GET', '/api/plugins'], agent: true, run: list }));
      ctx.effect(entry.op({
        name: 'host.plugin_catalog', about: '读取配置的插件目录源。控制台按源返回地址、包清单或错误；成员仅返回去重后的可安装包清单与不可用源数量。',
        http: ['GET', '/api/plugin-catalog'], agent: true,
        run: async (_input, caller) => {
          const sources = await pluginCatalog(config().get<string[]>('settings', 'plugins.registries'));
          if (!caller.member) return sources;
          const plugins = new Map<string, CatalogEntry>();
          let unavailable = 0;
          for (const source of sources) {
            if (source.error) { unavailable++; continue; }
            for (const item of source.plugins) {
              if (!plugins.has(item.package)) plugins.set(item.package, item);
            }
          }
          return { plugins: Array.from(plugins.values()), unavailable };
        },
      }));
      ctx.effect(entry.op({
        name: 'host.plugin_detail', about: '查看插件详情及声明的版本、来源、状态与错误。',
        input: pluginName, http: ['GET', '/api/plugins/:name'], agent: true,
        run: ({ name }) => detail(name),
      }));
      ctx.effect(entry.route('GET', '/api/plugins/:name/icon', ({ params, res, raw }) => {
        const name = params.name ?? '';
        const running = runtime.list().find((info) => info.name === name);
        const item = registered.get(name);
        const manifest = manifestOf(name);
        const fallbackManifestIcon = manifest?.icon !== undefined && !PLUGIN_ICON_NAME.test(manifest.icon) && item
          ? join(item.dir, manifest.icon)
          : undefined;
        const file = iconFileOf(running?.icon ?? fallbackManifestIcon);
        if (!file) throw new HttpError(404, '这个插件没有自定义图标文件');
        return sendUserFile(res, file, raw);
      }));
      const coreStatus = async () => {
        const running = home.codeCommit ? `${home.codeCommit}${home.codeCommitClean === false ? '+changes' : ''}` : home.codeVersion;
        const disk = hasCheckout() ? gitCommitNow() : JSON.parse(readFileSync(join(home.codeRoot, 'package.json'), 'utf8')).version;
        return `核心提交：运行中 ${running ?? '未知'}；磁盘 ${disk ?? '未知'}。`;
      };
      ctx.effect(entry.op({
        name: 'host.plugin_reload', about: '重新读取在运行的插件代码并重启该插件，给出它现在的状态。此操作适用于内置和外部插件。',
        input: pluginName,
        http: ['POST', '/api/plugins/:name/reload'], agent: true,
        run: ({ name }) => changePlugin(() => reload(name)),
        async text(plugins) {
          return `${JSON.stringify(plugins)}\n${await coreStatus()}`;
        },
        async errorSuffix() {
          return await coreStatus();
        },
      }));
      ctx.effect(entry.op({
        name: 'host.plugin_switch', about: '停用或启用一个插件：立刻生效，下次启动也照这样。启用时重新读它自己的代码。涉及 unique 能力组联动停用或回退时，未带有效计划令牌 plan 返回 409 提示受影响插件并签发一次性 plan；带 plan 确认时在变更队列内核对启停对象与各组接手者，计划变化或令牌已消费时保持原组合并返回新的 409。成员审批沿用 grant 核对。核心的停不了。',
        input: object({
          name: { type: 'string' },
          action: { type: 'string', enum: ['enable', 'disable'] },
          confirm: booleanValue,
          plan: stringValue,
        }, ['name', 'action']),
        http: ['POST', '/api/plugins/:name/switch'], agent: 'approve',
        validate: ({ name, action }) => { planSwitch(name, action); },
        // The same package doing the same thing; enabling also reads its code again, so the code is part of it.
        grant: ({ name, action }) => switchGrant(name, action),
        grantKey: /^[^|]+\|[\w-]+:\d+:\d+\|disable$/,
        approval: ({ name, action }) => {
          let notice = '';
          try { notice = switchNotice(name, action, planSwitch(name, action)); } catch { /* validated separately */ }
          return {
            title: action === 'disable' ? '停用插件' : '启用插件', target: name,
            impact: notice ? `立即生效，宿主下次启动时沿用；${notice}` : '立即生效，宿主下次启动时沿用',
            ...(action === 'disable'
              ? { risk: notice || '插件提供的能力将撤下，依赖这些能力的插件可能停止' }
              : notice ? { risk: notice } : {}),
          };
        },
        run: ({ name, action, confirm, plan }, caller) => changePlugin(() => {
          heldTo(caller, switchGrant(name, action));
          return switchPlugin(name, action, { approved: Boolean(caller.approved), confirm, plan });
        }),
      }));
      ctx.effect(entry.op({
        name: 'host.plugin_install', about: '按 npm 包名、本地目录或本机离线包安装插件。传 replace: true 可覆盖，保留现有配置和密钥。npm 来源由人调用时先受理并返回任务（进度见 host.plugin_jobs），成员调用等到装完再返回。',
        input: object({ source: object({
          kind: { type: 'string', enum: ['local-directory', 'local-archive', 'npm'] },
          package: { type: 'string', description: 'kind 为 npm 时提供的 npm 包名' },
          path: { type: 'string', description: '插件源目录或离线包的绝对路径' },
        }, ['kind']), replace: booleanValue }, ['source']),
        http: ['POST', '/api/plugins/install'], agent: 'approve',
        validate({ source }) {
          if (source.kind === 'npm') {
            if (!source.package?.trim()) throw new ArgsError('npm 插件安装需要填写 package');
          } else if (!source.path?.trim()) {
            throw new ArgsError('本地插件安装需要填写 path');
          }
        },
        approval: ({ source, replace }) => ({
          title: replace ? '覆盖安装插件' : '安装插件',
          target: source.kind === 'npm' ? `${source.package ?? ''}@latest` : source.path ?? '',
          impact: source.kind === 'npm' ? '从本机 npm Registry 下载并校验 SHA-512，保留配置和密钥' :
            source.kind === 'local-archive' ? '将离线包解到宿主的插件目录，按插件的启用状态加载' : '将本地代码复制到宿主的插件目录，按插件的启用状态加载',
          ...(replace ? { risk: '已有同名插件时会替换其代码，保留现有配置和密钥' } : {}),
        }),
        run: ({ source, replace = false }, caller) => {
          if (source.kind === 'npm') return installNpmPackage(source.package ?? '', replace, caller);
          return changePlugin(() => source.kind === 'local-archive' ? installArchiveFile(source.path ?? '', replace) : installDirectory(source.path ?? '', replace));
        },
      }));
      ctx.effect(entry.route('POST', '/api/plugins/install/archive', ({ query, body }) => {
        const filename = query.get('filename'), replace = query.get('replace');
        if (!Buffer.isBuffer(body)) throw new HttpError(400, '插件离线包要原样传（application/octet-stream）');
        if (!filename || !/^[^/\\]+\.(?:tgz|tar\.gz)$/i.test(filename)) throw new HttpError(400, '请选择 .tgz 或 .tar.gz 插件离线包');
        if (replace !== null && replace !== '1') throw new HttpError(400, '覆盖安装请传 replace=1');
        return changePlugin(() => installArchive(filename, body, replace === '1'));
      }, { maxBody: PLUGIN_ARCHIVE_LIMIT }));
      ctx.effect(entry.op({
        name: 'host.plugin_check_update', about: '用本机 npm Registry 检查已安装插件的可用版本和 SHA-512 完整性记录。',
        input: pluginName, http: ['GET', '/api/plugins/:name/update'], agent: true, run: ({ name }) => checkUpdate(name),
      }));
      ctx.effect(entry.op({
        name: 'host.plugin_update', about: '从登记的本地目录更新插件，或按检查结果指定 version 和 integrity 升级 npm 插件。保留配置与密钥。npm 升级由人调用时先受理并返回任务，成员调用等到升级完再返回。',
        input: object({ name: stringValue, version: stringValue, integrity: stringValue }, ['name']),
        http: ['POST', '/api/plugins/:name/update'], agent: 'approve',
        approval: ({ name, version }) => registered.get(name)?.record.source.kind === 'npm' ? {
          title: '升级 npm 插件', target: `${name} → ${version ?? ''}`, impact: '按指定版本校验 SHA-512 并热重载，保留配置和密钥',
        } : {
          title: '更新插件', target: name, impact: '重新同步原本地目录的代码，保留配置和密钥',
        },
        run: ({ name, version, integrity }, caller) => update(name, caller, version, integrity),
      }));
      ctx.effect(entry.op({
        name: 'host.plugin_jobs', about: '列出 npm 插件安装与升级任务：进行中的和最近结束的，新的在前。',
        http: ['GET', '/api/plugin-jobs'], run: () => jobs.list(),
      }));
      /** What an uninstall leaves behind, or removes for good with `purgeData`. */
      const dataUsage = async (name: string) => {
        external(name);
        const { files, bytes } = await measurePath(dataOf(name));
        return { files, bytes, secrets: existsSync(home.path(pluginSecretsFile(name))) };
      };
      const measured = new Map<string, Awaited<ReturnType<typeof dataUsage>>>();
      const sizeText = (bytes: number) => bytes >= 2 ** 30 ? `${(bytes / 2 ** 30).toFixed(1)} GB` : bytes >= 2 ** 20 ? `${(bytes / 2 ** 20).toFixed(1)} MB` : `${Math.ceil(bytes / 1024)} KB`;
      ctx.effect(entry.op({
        name: 'host.plugin_data', about: '查看外部插件保存的配置和数据占用的空间，以及有没有保存密钥。',
        input: pluginName, http: ['GET', '/api/plugins/:name/data'], agent: true, run: ({ name }) => dataUsage(name),
      }));
      ctx.effect(entry.op({
        name: 'host.plugin_uninstall', about: '卸载外部插件，或将覆盖过的内置插件切回随包版。都保留 data/<id>/ 里的配置和数据，以及密钥。卸载时传 purgeData: true 则一并删除。',
        input: object({ name: stringValue, purgeData: booleanValue }, ['name']),
        http: ['DELETE', '/api/plugins/:name'], agent: 'approve',
        async resolve(args) {
          measured.delete(args.name);
          if (registered.has(args.name) && !bundled.has(args.name)) measured.set(args.name, await dataUsage(args.name));
          return args;
        },
        // An ordinary uninstall of this installation. Removing what it saved as well is asked every time.
        grant: ({ name, purgeData }) => uninstallGrant(name, purgeData),
        grantKey: /^[^|]+\|[\w-]+:\d+:\d+(?:\|builtin)?$/,
        approval: ({ name, purgeData }) => bundled.has(name) ? {
          title: '切回随包版', target: name, impact: '移除覆盖代码并加载随包版本，保留配置、密钥和主题',
        } : (() => {
          const usage = measured.get(name);
          const saved = `配置和数据（${usage ? `${sizeText(usage.bytes)}，${usage.files} 个文件` : '大小未知'}）${usage?.secrets ? '以及密钥' : ''}`;
          return purgeData
            ? { title: '卸载外部插件并删除数据', target: name, impact: `删除插件代码、${saved}`, risk: '删除后不能恢复，重新安装时一切从头开始' }
            : { title: '卸载外部插件', target: name, impact: `删除插件代码，保留${saved}，重新安装后继续使用` };
        })(),
        run: ({ name, purgeData = false }, caller) => changePlugin(() => {
          heldTo(caller, uninstallGrant(name, purgeData));
          return uninstall(name, purgeData);
        }),
      }));
    },
  };
  return { plugin, load, recoverReadyFailures };
}
