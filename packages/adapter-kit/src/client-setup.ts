import { accessSync, constants, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import { homedir } from 'node:os';
import type {
  CommandTerminal, ConfigurationOperationResult, Ctx, ExternalPluginContext, Home,
} from 'hostlet/sdk';

export interface ClientCommandPlan {
  /** Executable and arguments launched inside the console's local CommandTerminal. */
  command: [string, ...string[]];
  /** Human-readable command summary shown before and during execution. */
  summary: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
}

/**
 * How an installed client is upgraded, and where that same channel says the newest version is. Pairing them keeps the
 * check honest: it only offers a version the shown command can actually reach.
 */
export interface ClientUpgradePlan extends ClientCommandPlan {
  latest?(ctx: { currentVersion: string; signal: AbortSignal }): Promise<ClientUpdateInfo | undefined>;
}

export interface ClientUpdateInfo {
  current: string;
  latest: string;
  releaseUrl?: string;
}

export interface ClientInstallSource {
  kind: 'homebrew-cask' | 'homebrew-formula' | 'npm' | 'other';
  binaryPath: string;
  realPath: string;
  /** Cask name, formula name, or npm package name inferred from realPath when available. */
  packageName?: string;
}

export interface ClientSetup {
  /** Primary executable name used to locate the installed binary (defaults to adapter command). */
  command?: string;
  /** Install command plan when the client is not installed on the current OS. */
  install?(ctx: { platform: NodeJS.Platform }): ClientCommandPlan | Promise<ClientCommandPlan | undefined>;
  /**
   * Upgrade plan for the installed client, chosen from where it was installed. Its `latest` is what the startup passive
   * check (24h cooldown) and the manual check ask; a plan without one offers the upgrade without a version check.
   */
  upgrade?(ctx: {
    platform: NodeJS.Platform;
    source?: ClientInstallSource;
    currentVersion?: string;
  }): ClientUpgradePlan | Promise<ClientUpgradePlan | undefined>;
  /** Override passive check cooldown in ms (default 24h). */
  cooldownMs?: number;
  /** How long after the host is ready the passive check waits, so it stays out of startup (default 30s). */
  startupDelayMs?: number;
}

export type ClientSetupHost = Pick<typeof import('hostlet/sdk'), 'errorText' | 'HttpError' | 'resolveCommand'>;

interface Detection {
  installed: boolean;
  version?: string;
  note?: string;
}

interface UpdateCache {
  checkedAt?: number;
  current?: string;
  latest?: string;
  releaseUrl?: string;
  /** The upgrade command whose channel reported `latest`; a different command means a different channel. */
  channel?: string;
}

interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
  normalized: string;
}

const DEFAULT_COOLDOWN_MS = 24 * 60 * 60 * 1000;
const DEFAULT_STARTUP_DELAY_MS = 30_000;
const PROBE_TIMEOUT_MS = 8000;
const SEMVER_RE = /(?:^|[^\d.])v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?/;

export function parseSemver(raw: string): ParsedSemver | undefined {
  const match = SEMVER_RE.exec(raw);
  if (!match) return undefined;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  const pre = match[4] ? match[4].split('.').filter(Boolean) : [];
  return {
    major,
    minor,
    patch,
    prerelease: pre,
    normalized: `${major}.${minor}.${patch}${pre.length ? `-${pre.join('.')}` : ''}`,
  };
}

export function compareSemver(a: string, b: string): number | undefined {
  const left = parseSemver(a);
  const right = parseSemver(b);
  if (!left || !right) return undefined;
  if (left.major !== right.major) return left.major - right.major;
  if (left.minor !== right.minor) return left.minor - right.minor;
  if (left.patch !== right.patch) return left.patch - right.patch;
  if (!left.prerelease.length && !right.prerelease.length) return 0;
  if (!left.prerelease.length) return 1;
  if (!right.prerelease.length) return -1;
  const len = Math.max(left.prerelease.length, right.prerelease.length);
  for (let i = 0; i < len; i++) {
    const l = left.prerelease[i];
    const r = right.prerelease[i];
    if (l === undefined) return -1;
    if (r === undefined) return 1;
    if (l === r) continue;
    const ln = /^\d+$/.test(l) ? Number(l) : undefined;
    const rn = /^\d+$/.test(r) ? Number(r) : undefined;
    if (ln !== undefined && rn !== undefined) return ln - rn;
    if (ln !== undefined) return -1;
    if (rn !== undefined) return 1;
    return l < r ? -1 : 1;
  }
  return 0;
}

/** Stable installs only notify on stable updates; prerelease installs notify on both newer prereleases and stable releases. */
export function isUpdateAvailable(current: string, latest: string): boolean {
  const cur = parseSemver(current);
  const next = parseSemver(latest);
  if (!cur || !next) return false;
  if (!cur.prerelease.length && next.prerelease.length) return false;
  return (compareSemver(next.normalized, cur.normalized) ?? 0) > 0;
}

export function shellCommand(platform: NodeJS.Platform, script: string): [string, ...string[]] {
  return platform === 'win32'
    ? ['powershell', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', script]
    : ['bash', '-lc', script];
}

/** The file that runs as `command`. A `.cmd` launcher from npm on Windows stands for the program it starts. */
function commandFile(
  command: string, resolveCommand: ClientSetupHost['resolveCommand'], env: NodeJS.ProcessEnv, platform: NodeJS.Platform,
): string | undefined {
  if (platform === 'win32') {
    const { file, args } = resolveCommand(command, [], env, platform);
    return typeof args === 'string' ? undefined : args.at(-1) ?? file;
  }
  const candidates = command.includes('/') ? [command] : (env.PATH ?? '').split(delimiter).filter(Boolean).map((dir) => join(dir, command));
  return candidates.find((candidate) => {
    try { accessSync(candidate, constants.X_OK); return true; } catch { return false; }
  });
}

export function inspectInstallSource(
  command: string, resolveCommand: ClientSetupHost['resolveCommand'], env: NodeJS.ProcessEnv = process.env, platform = process.platform,
): ClientInstallSource | undefined {
  const binaryPath = commandFile(command, resolveCommand, env, platform);
  if (!binaryPath) return undefined;
  let realPath = binaryPath;
  try { realPath = realpathSync(binaryPath); } catch { /* keep unresolved path */ }
  const normalized = realPath.replace(/\\/g, '/');
  const cask = /\/Caskroom\/([^/]+)\//i.exec(normalized);
  if (cask?.[1]) return { kind: 'homebrew-cask', binaryPath, realPath, packageName: cask[1] };
  const cellar = /\/Cellar\/([^/]+)\//i.exec(normalized);
  if (cellar?.[1]) return { kind: 'homebrew-formula', binaryPath, realPath, packageName: cellar[1] };
  const npm = /\/node_modules\/((?:@[^/]+\/)?[^/]+)\//i.exec(normalized);
  // `npm install -g` would put a second copy beside one pnpm manages.
  if (npm?.[1] && !normalized.includes('/.pnpm/')) return { kind: 'npm', binaryPath, realPath, packageName: npm[1] };
  return { kind: 'other', binaryPath, realPath };
}

/** The version Homebrew currently ships for a formula or cask (a cask's ",build" suffix dropped). */
export async function homebrewLatestVersion(
  pkg: { name: string; cask?: boolean },
  opts: { currentVersion: string; signal?: AbortSignal; api?: string },
): Promise<ClientUpdateInfo | undefined> {
  const current = parseSemver(opts.currentVersion);
  if (!current) return undefined;
  const kind = pkg.cask ? 'cask' : 'formula';
  const api = (opts.api ?? 'https://formulae.brew.sh/api').replace(/\/+$/, '');
  const response = await fetch(`${api}/${kind}/${encodeURIComponent(pkg.name)}.json`, { headers: { accept: 'application/json' }, signal: opts.signal });
  if (!response.ok) return undefined;
  const payload = await response.json() as { version?: unknown; versions?: { stable?: unknown } };
  const raw = pkg.cask ? payload.version : payload.versions?.stable;
  const latest = typeof raw === 'string' ? parseSemver(raw.split(',')[0]!)?.normalized : undefined;
  if (!latest || !isUpdateAvailable(current.normalized, latest)) return undefined;
  return { current: current.normalized, latest, releaseUrl: `https://formulae.brew.sh/${kind}/${pkg.name}` };
}

/** For a client Homebrew installed: `brew upgrade` paired with what Homebrew ships. Other sources get `undefined`. */
export function homebrewUpgrade(source: ClientInstallSource | undefined): ClientUpgradePlan | undefined {
  if (!source?.packageName || (source.kind !== 'homebrew-formula' && source.kind !== 'homebrew-cask')) return undefined;
  const name = source.packageName, cask = source.kind === 'homebrew-cask';
  const command: [string, ...string[]] = cask ? ['brew', 'upgrade', '--cask', name] : ['brew', 'upgrade', name];
  return { command, summary: command.join(' '), latest: (ctx) => homebrewLatestVersion({ name, cask }, ctx) };
}

/** `npm install -g <pkg>@latest` paired with npm's version of the same package. */
export function npmUpgrade(pkg: string): ClientUpgradePlan {
  return {
    command: ['npm', 'install', '-g', `${pkg}@latest`], summary: `npm install -g ${pkg}@latest`,
    latest: (ctx) => npmLatestVersion(pkg, ctx),
  };
}

export async function npmLatestVersion(
  pkg: string,
  opts: { currentVersion: string; signal?: AbortSignal; registry?: string },
): Promise<ClientUpdateInfo | undefined> {
  const registry = (opts.registry ?? 'https://registry.npmjs.org').replace(/\/+$/, '');
  const current = parseSemver(opts.currentVersion);
  if (!current) return undefined;
  // Prerelease installs inspect dist-tags to catch newer prereleases as well as a promoted stable release.
  const url = current.prerelease.length
    ? `${registry}/-/package/${encodeURIComponent(pkg)}/dist-tags`
    : `${registry}/${encodeURIComponent(pkg)}/latest`;
  const response = await fetch(url, { headers: { accept: 'application/json' }, signal: opts.signal });
  if (!response.ok) return undefined;
  const payload = await response.json() as Record<string, unknown>;
  const candidates = current.prerelease.length
    ? Object.values(payload).filter((value): value is string => typeof value === 'string')
    : typeof payload.version === 'string' ? [payload.version] : [];
  let best: string | undefined;
  for (const candidate of candidates) {
    if (!isUpdateAvailable(current.normalized, candidate)) continue;
    if (!best || (compareSemver(candidate, best) ?? 0) > 0) best = parseSemver(candidate)?.normalized;
  }
  if (!best) return undefined;
  return { current: current.normalized, latest: best, releaseUrl: `https://www.npmjs.com/package/${pkg}` };
}

export async function githubLatestRelease(
  repo: string,
  opts: { currentVersion: string; signal?: AbortSignal; apiBase?: string },
): Promise<ClientUpdateInfo | undefined> {
  const apiBase = (opts.apiBase ?? 'https://api.github.com').replace(/\/+$/, '');
  const current = parseSemver(opts.currentVersion);
  if (!current) return undefined;
  const response = await fetch(`${apiBase}/repos/${repo}/releases/latest`, {
    headers: { accept: 'application/vnd.github+json', 'user-agent': 'hostlet' },
    signal: opts.signal,
  });
  if (!response.ok) return undefined;
  const payload = await response.json() as { tag_name?: unknown; html_url?: unknown };
  const tag = typeof payload.tag_name === 'string' ? payload.tag_name : undefined;
  const latest = tag ? parseSemver(tag)?.normalized : undefined;
  if (!latest || !isUpdateAvailable(current.normalized, latest)) return undefined;
  return {
    current: current.normalized,
    latest,
    releaseUrl: typeof payload.html_url === 'string' ? payload.html_url : `https://github.com/${repo}/releases`,
  };
}

function readCache(file: string): UpdateCache {
  if (!existsSync(file)) return {};
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed as UpdateCache : {};
  } catch {
    return {};
  }
}

function writeCache(file: string, cache: UpdateCache): void {
  try {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${JSON.stringify(cache, null, 2)}\n`);
  } catch { /* ignore cache write errors */ }
}

/**
 * The shared install/upgrade flow, handed back to the adapter plugin that asked for it. The kit registers no
 * operations: the plugin declares its own `kind: operation` control in `plugin.yaml` and wires its own `entry.op`
 * endpoints to these methods, under names and paths it chooses. Every method resolves to the control's next step.
 */
export interface ClientSetupController {
  status(): Promise<ConfigurationOperationResult>;
  install(): Promise<ConfigurationOperationResult>;
  upgrade(): Promise<ConfigurationOperationResult>;
  /** Reattaches to the running install or upgrade terminal, or reports status when none runs. */
  progress(): Promise<ConfigurationOperationResult>;
  /** Present only when the plugin's setup can look up the latest version. */
  check?(): Promise<ConfigurationOperationResult>;
}

/**
 * Optional helper for adapters whose client is a local CLI. Probes for a newer version once the host is ready
 * (24h cooldown, silent on failure), posts and withdraws the inbox notice, and runs install/upgrade commands in
 * the console terminal. Everything is owned by the calling plugin's `ctx` and released when it stops.
 */
export function createClientSetup(
  ctx: Ctx,
  opts: {
    host: ClientSetupHost;
    home: Home;
    ext: ExternalPluginContext;
    id: string;
    title: string;
    command?: string;
    detect: () => Promise<Detection>;
    setup: ClientSetup;
  },
): ClientSetupController {
  const { host, home, ext, id, title, setup } = opts;
  const pluginId = ext.id;
  const commandName = setup.command ?? opts.command;
  const cacheFile = home.path('data', pluginId, 'client-update.json');
  const updateNoticeKey = `client-update:${id}`;
  const resultNoticeKey = `client-setup:${id}`;
  const cooldownMs = setup.cooldownMs ?? DEFAULT_COOLDOWN_MS;

  let disposed = false;
  let activeProbe: AbortController | undefined;
  let lastOutcome: { ok: boolean; text: string } | undefined;
  let activeRun: {
    mode: 'install' | 'upgrade';
    terminal: CommandTerminal;
    title: string;
    note: string;
    summary: string;
    exited: boolean;
    settled: Promise<void>;
  } | undefined;

  const notices = () => ctx.when('notices');
  const publishUpdateNotice = (info: ClientUpdateInfo) => {
    notices()?.add({
      key: updateNoticeKey,
      group: {
        key: 'client-update',
        title: '客户端更新',
        titleI18n: { key: 'host.notice.groups.clientUpdate' },
      },
      from: { kind: 'system', id: pluginId },
      text: `${title} 有新版本：${info.current} → ${info.latest}`,
      i18n: { key: 'host.notice.clients.updateAvailable', args: { name: title, current: info.current, latest: info.latest } },
      open: `plugins/${pluginId}`,
    });
  };
  const clearUpdateNotice = () => { notices()?.removeKey(updateNoticeKey); };

  const resolveSource = () => commandName ? inspectInstallSource(commandName, host.resolveCommand) : undefined;
  const upgradePlan = async (detected: Detection) => setup.upgrade
    ? await setup.upgrade({ platform: process.platform, source: resolveSource(), currentVersion: detected.version })
    : undefined;
  const safeDetect = (): Promise<Detection> => opts.detect().catch((error): Detection => ({ installed: false, note: host.errorText(error) }));

  async function probeUpdate(force: boolean, detected?: Detection): Promise<{ detected: Detection; update?: ClientUpdateInfo; checked: boolean }> {
    const current = detected ?? await safeDetect();
    const plan = current.installed && current.version ? await upgradePlan(current) : undefined;
    if (!plan?.latest || !current.version) {
      return { detected: current, checked: false };
    }
    const curVer = parseSemver(current.version)?.normalized ?? current.version;
    const cached = readCache(cacheFile);
    if (cached.latest && (cached.channel !== plan.summary || !isUpdateAvailable(curVer, cached.latest))) {
      delete cached.latest;
      delete cached.releaseUrl;
      cached.current = curVer;
      writeCache(cacheFile, cached);
      clearUpdateNotice();
    }
    const fresh = !force && cached.checkedAt !== undefined && Date.now() - cached.checkedAt < cooldownMs && cached.current === curVer
      && cached.channel === plan.summary;
    if (fresh) {
      if (cached.latest && isUpdateAvailable(curVer, cached.latest)) {
        const info: ClientUpdateInfo = { current: curVer, latest: cached.latest, releaseUrl: cached.releaseUrl };
        publishUpdateNotice(info);
        return { detected: current, update: info, checked: false };
      }
      return { detected: current, checked: false };
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
    timer.unref?.();
    activeProbe?.abort();
    activeProbe = controller;
    try {
      const info = await plan.latest({ currentVersion: current.version, signal: controller.signal });
      if (disposed) return { detected: current, checked: true };
      const next: UpdateCache = { checkedAt: Date.now(), current: curVer, channel: plan.summary };
      if (info && isUpdateAvailable(curVer, info.latest)) {
        next.latest = parseSemver(info.latest)?.normalized ?? info.latest;
        next.releaseUrl = info.releaseUrl;
        writeCache(cacheFile, next);
        publishUpdateNotice({ current: curVer, latest: next.latest, releaseUrl: next.releaseUrl });
        return { detected: current, update: { current: curVer, latest: next.latest, releaseUrl: next.releaseUrl }, checked: true };
      }
      writeCache(cacheFile, next);
      clearUpdateNotice();
      return { detected: current, checked: true };
    } catch {
      return { detected: current, checked: false };
    } finally {
      clearTimeout(timer);
      if (activeProbe === controller) activeProbe = undefined;
    }
  }

  async function buildStatus(): Promise<ConfigurationOperationResult> {
    if (activeRun?.exited) await activeRun.settled;
    if (activeRun) {
      return {
        state: 'pending',
        step: 'progress',
        label: `${activeRun.mode === 'install' ? '正在安装' : '正在升级'} ${title}（${activeRun.summary}，关闭弹窗不会中断后台任务）`,
      };
    }
    const detected = await safeDetect();
    const platform = process.platform;
    if (!detected.installed) {
      const plan = setup.install ? await setup.install({ platform }) : undefined;
      if (!plan) {
        return {
          state: 'done',
          step: 'unavailable',
          label: `${detected.note || '未检测到默认命令'}（当前系统暂未配置自动安装命令）`,
        };
      }
      const prefix = lastOutcome && !lastOutcome.ok ? `${lastOutcome.text} · ` : '';
      return {
        state: 'done',
        step: 'install',
        label: `${prefix}${detected.note || '未检测到默认命令'} · 将执行：${plan.summary}`,
      };
    }
    const curVer = detected.version ? (parseSemver(detected.version)?.normalized ?? detected.version) : undefined;
    const plan = await upgradePlan(detected);
    const cached = readCache(cacheFile);
    if (curVer && cached.latest && (cached.channel !== plan?.summary || !isUpdateAvailable(curVer, cached.latest))) {
      delete cached.latest;
      delete cached.releaseUrl;
      cached.current = curVer;
      writeCache(cacheFile, cached);
      clearUpdateNotice();
    }
    const update = curVer && cached.latest && isUpdateAvailable(curVer, cached.latest) ? cached.latest : undefined;
    const displayVer = curVer ?? detected.version;
    const suffix = lastOutcome ? `（${lastOutcome.text}）` : '';

    if (update && plan) {
      return {
        state: 'done',
        step: 'upgrade',
        label: `发现新版本：${displayVer} → ${update} · 将执行：${plan.summary}${suffix}`,
      };
    }

    const versionText = displayVer ? `当前版本：${displayVer}` : '已安装默认命令';
    if (plan?.latest) {
      return {
        state: 'done',
        step: 'check',
        label: `${versionText}${suffix}`,
      };
    }
    if (!plan) {
      return { state: 'done', step: 'unavailable', label: `${versionText}${suffix}` };
    }
    return {
      state: 'done',
      step: 'upgrade',
      label: `${versionText} · 将执行：${plan.summary}${suffix}`,
    };
  }

  async function launch(mode: 'install' | 'upgrade'): Promise<ConfigurationOperationResult> {
    if (activeRun?.exited) await activeRun.settled;
    if (activeRun) {
      return {
        state: 'pending',
        step: 'progress',
        render: 'terminal',
        label: `${activeRun.mode === 'install' ? '正在安装' : '正在升级'} ${title}…`,
        data: { path: activeRun.terminal.path, title: activeRun.title, note: activeRun.note },
      };
    }
    const terminalService = ctx.when('terminal');
    if (!terminalService) throw new host.HttpError(409, '请先启用工作台终端插件（terminal）');
    const detected = await safeDetect();
    const platform = process.platform;
    const plan = mode === 'install'
      ? (setup.install ? await setup.install({ platform }) : undefined)
      : await upgradePlan(detected);
    if (!plan) {
      throw new host.HttpError(409, `当前系统暂未配置 ${title} 的${mode === 'install' ? '安装' : '升级'}命令`);
    }
    const verb = mode === 'install' ? '安装' : '升级';
    const beforeVersion = detected.version;
    const dialogTitle = `${verb} ${title}`;
    const note = `将执行：${plan.summary}（关闭窗口不会中断后台${verb}；运行中的成员会在下次重启实例后生效）`;
    const terminal = terminalService.command(plan.command, plan.cwd ?? homedir(), plan.env ?? {});
    let doneResolve!: () => void;
    const settled = new Promise<void>((resolve) => { doneResolve = resolve; });
    const run = { mode, terminal, title: dialogTitle, note, summary: plan.summary, exited: false, settled };
    activeRun = run;
    lastOutcome = undefined;

    void terminal.exited.then(async (exit) => {
      run.exited = true;
      try {
        if (disposed) return;
        const instances = ctx.when('instances');
        const hasAdapter = instances?.adapters().some((item) => item.name === id);
        const after = await (hasAdapter ? instances!.detect(id, { fresh: true }) : opts.detect())
          .catch(() => ({ installed: false } as Detection));
        const succeeded = exit.code === 0 && !exit.signal;
        if (succeeded) {
          const beforeNorm = beforeVersion ? (parseSemver(beforeVersion)?.normalized ?? beforeVersion) : undefined;
          const afterVer = after.version ? (parseSemver(after.version)?.normalized ?? after.version) : undefined;
          const cached = readCache(cacheFile);
          if (afterVer) {
            cached.current = afterVer;
            if (cached.latest && !isUpdateAvailable(afterVer, cached.latest)) {
              delete cached.latest;
              delete cached.releaseUrl;
            }
            writeCache(cacheFile, cached);
          }
          if (!cached.latest) clearUpdateNotice();
          const detail = afterVer
            ? (beforeNorm && beforeNorm !== afterVer ? `${beforeNorm} → ${afterVer}` : afterVer)
            : '已执行完成';
          let stillBehind = Boolean(afterVer && cached.latest && isUpdateAvailable(afterVer, cached.latest));
          // The upgrade ran cleanly yet changed nothing: the cached "latest" may be beyond what this install source can
          // reach. Ask again now rather than offering the same no-op upgrade until the cooldown expires.
          let reachedLatest = false;
          if (stillBehind && beforeNorm === afterVer) {
            const again = await probeUpdate(true, after);
            if (again.checked && !again.update) { stillBehind = false; reachedLatest = true; }
            else if (again.update) cached.latest = again.update.latest;
          }
          lastOutcome = stillBehind
            ? { ok: true, text: `已执行${verb}，当前检测到仍为 ${afterVer}` }
            : reachedLatest
              ? { ok: true, text: `已是当前安装来源可获得的最新版本：${afterVer}` }
              : { ok: true, text: `${verb}完成：${detail}` };
          notices()?.add({
            key: resultNoticeKey,
            group: {
              key: 'client-setup',
              title: '客户端安装与升级',
              titleI18n: { key: 'host.notice.groups.clientSetup' },
            },
            from: { kind: 'system', id: pluginId },
            text: stillBehind
              ? `${title} 已执行${verb}，但当前检测到版本仍为 ${afterVer}（最新 ${cached.latest}）。`
              : reachedLatest
                ? `${title} 已是当前安装来源可获得的最新版本（${afterVer}）。`
                : `${title} ${verb}完成（${detail}）。在跑成员将在下次实例重启后使用新版本。`,
            open: `plugins/${pluginId}`,
          });
        } else {
          const reason = exit.signal ? `信号 ${exit.signal}` : exit.code !== null ? `退出码 ${exit.code}` : '已中止';
          const tail = exit.tail ? `\n${exit.tail.split('\n').slice(-4).join('\n')}` : '';
          lastOutcome = { ok: false, text: `上次${verb}失败（${reason}）` };
          notices()?.add({
            key: resultNoticeKey,
            group: {
              key: 'client-setup',
              title: '客户端安装与升级',
              titleI18n: { key: 'host.notice.groups.clientSetup' },
            },
            from: { kind: 'system', id: pluginId },
            text: `${title} ${verb}未完成（${reason}）${tail}`,
            open: `plugins/${pluginId}`,
          });
        }
      } finally {
        if (activeRun === run) activeRun = undefined;
        doneResolve();
      }
    });

    return {
      state: 'pending',
      step: 'progress',
      render: 'terminal',
      label: `正在${verb} ${title}…`,
      data: { path: terminal.path, title: dialogTitle, note },
    };
  }

  const progress = async (): Promise<ConfigurationOperationResult> => {
    if (activeRun?.exited) await activeRun.settled;
    return activeRun ? launch(activeRun.mode) : buildStatus();
  };

  async function check(): Promise<ConfigurationOperationResult> {
    if (activeRun?.exited) await activeRun.settled;
    if (activeRun) return buildStatus();
    lastOutcome = undefined;
    const result = await probeUpdate(true);
    if (!result.detected.installed) return buildStatus();
    const displayVer = result.detected.version
      ? (parseSemver(result.detected.version)?.normalized ?? result.detected.version)
      : '已安装';
    if (result.update) {
      const plan = await upgradePlan(result.detected);
      return {
        state: 'done',
        step: 'upgrade',
        label: `发现新版本：${result.update.current} → ${result.update.latest} · 将执行：${plan?.summary ?? ''}`,
      };
    }
    if (!(await upgradePlan(result.detected))?.latest) return buildStatus();
    if (!result.checked) {
      return { state: 'error', step: 'check', label: `未能获取最新版本信息（当前 ${displayVer}）` };
    }
    return { state: 'done', step: 'check', label: `当前版本：${displayVer}（已是最新）` };
  }

  let startupTimer: ReturnType<typeof setTimeout> | undefined;
  if (setup.upgrade && !home.checkOnly) {
    const schedule = () => {
      if (disposed) return;
      startupTimer = setTimeout(() => {
        startupTimer = undefined;
        if (!disposed) void probeUpdate(false);
      }, setup.startupDelayMs ?? DEFAULT_STARTUP_DELAY_MS);
      startupTimer.unref?.();
    };
    ctx.onReady(schedule);
  }

  ctx.effect(async () => {
    disposed = true;
    if (startupTimer) clearTimeout(startupTimer);
    activeProbe?.abort();
    if (activeRun) {
      const running = activeRun;
      activeRun = undefined;
      await running.terminal.close();
    }
  });

  return {
    status: buildStatus,
    install: () => launch('install'),
    upgrade: () => launch('upgrade'),
    progress,
    ...(setup.upgrade ? { check } : {}),
  };
}
