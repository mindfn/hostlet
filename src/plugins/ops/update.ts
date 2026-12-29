import { createHash, randomBytes } from 'node:crypto';
import { createWriteStream, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { join } from 'node:path';
import semver from 'semver';
import {
  comparablePath, errorText, HttpError, log, ltext, object, startChild,
} from 'hostlet/sdk';
import type { Ctx, Home, NoticeAction, NoticeGroup } from 'hostlet/sdk';

const RELEASE_API_URL = 'https://api.github.com/repos/mindfn/hostlet/releases/latest';
const UPDATER_KEY_HEADER = 'x-hostlet-updater-key';
export const HOST_UPDATE_NOTICE_KEY = 'host-update';
export const HOST_UPDATE_RESULT_NOTICE_KEY = 'host-update:result';
export const HOST_UPDATE_COOLDOWN_MS = 24 * 60 * 60 * 1000;
const CHECK_TIMEOUT_MS = 15_000;
const DOWNLOAD_TIMEOUT_MS = 10 * 60_000;
const MAX_INSTALLER_BYTES = 512 * 1024 * 1024;
const MAX_REDIRECTS = 5;
const PROGRESS_THROTTLE_MS = 200;

const UPDATE_GROUP: NoticeGroup = {
  key: 'host-update',
  title: '版本更新',
  titleI18n: ltext('host.notice.groups.hostUpdate'),
};

export type HostUpdateMode = 'desktop' | 'npm' | 'source';
export type HostInstallMode = 'nsis' | 'macos-replace' | 'macos-open-dmg' | 'macos-data-in-app' | 'npm-manual' | 'none';
export type HostUpdatePhase =
  | 'idle'
  | 'checking'
  | 'up-to-date'
  | 'available'
  | 'downloading'
  | 'verifying'
  | 'ready'
  | 'installing'
  | 'error'
  | 'unsupported';

export interface HostUpdateAvailable {
  version: string;
  releaseUrl: string;
  assetName?: string;
  size?: number;
  canDownload: boolean;
  manualCommand?: string;
}

export interface HostUpdateReady {
  taskId: string;
  version: string;
  assetName: string;
  sha256: string;
  verifiedAt: number;
  installMode: 'nsis' | 'macos-replace' | 'macos-open-dmg' | 'macos-data-in-app';
  recoveryPath?: string;
}

export interface HostUpdateResult {
  taskId?: string;
  status: 'succeeded' | 'failed';
  fromVersion?: string;
  version: string;
  stage?: string;
  oldIntact?: boolean;
  error?: string;
  packagePath?: string;
  recoveryPath?: string;
  at: number;
}

export interface HostUpdateSnapshot {
  currentVersion: string;
  mode: HostUpdateMode;
  installMode: HostInstallMode;
  phase: HostUpdatePhase;
  checkedAt: number | null;
  available: HostUpdateAvailable | null;
  progress: { downloaded: number; total: number } | null;
  ready: HostUpdateReady | null;
  busyCount?: number;
  error: string | null;
  lastResult: HostUpdateResult | null;
}

interface InternalRelease {
  version: string;
  releaseUrl: string;
  assetName?: string;
  downloadUrl?: string;
  size?: number;
  sha256?: string;
  canDownload: boolean;
  manualCommand?: string;
}

interface UpdateCache {
  checkedAt: number;
  currentVersion: string;
  etag?: string;
  release: InternalRelease | null;
  notifiedResultTaskId?: string;
}

interface DesktopUpdaterInfo {
  platform: string;
  arch: string;
  appVersion: string;
  isPackaged: boolean;
  installMode: HostInstallMode;
  appPath: string | null;
  programDir: string;
  incomingDir: string;
  recoveryPath: string;
  activeTaskId: string | null;
  pending: Record<string, unknown> | null;
  lastResult: HostUpdateResult | null;
}

export interface HostUpdateDeps {
  busyCount?: () => Promise<number>;
  fetch?: typeof globalThis.fetch;
  runNpm?: (args: string[], signal?: AbortSignal) => Promise<string>;
  releaseApiUrl?: string;
  currentVersion?: string;
  platform?: string;
  arch?: string;
  codeMode?: 'source' | 'package';
  codeRoot?: string;
  desktopUpdater?: { readonly socket: string; readonly key: string };
  cooldownMs?: number;
  disablePassive?: boolean;
  pollStopMs?: number;
  pollStopMaxTicks?: number;
  /** Test-only override to relax HTTPS/host checks for local mock servers. Never set in production. */
  allowInsecureDownloadUrlForTest?: boolean;
}

const SHA256_DIGEST_RE = /^sha256:([0-9a-f]{64})$/i;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/;
const TASK_ID_RE = /^upd_[a-f0-9]{16,32}$/;

function isNormalizedSemver(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 128) return false;
  const parsed = semver.parse(value);
  return !!parsed && (parsed.version + (parsed.build.length ? '+' + parsed.build.join('.') : '')) === value;
}

export function expectedDesktopAssetName(version: string, platform: string = process.platform, arch: string = process.arch): string | null {
  if (!isNormalizedSemver(version)) return null;
  if (platform === 'darwin' && (arch === 'arm64' || arch === 'x64')) return `Hostlet-${version}-${arch}.dmg`;
  if (platform === 'win32' && arch === 'x64') return `Hostlet-${version}-x64.exe`;
  return null;
}

/** Strict HTTPS + GitHub host allowlist applied identically to the initial asset URL and every redirect hop. */
export function validateReleaseDownloadUrl(rawUrl: string): URL {
  const parsed = URL.parse(rawUrl);
  if (!parsed) throw new HttpError(502, '更新包下载地址格式无效。');
  if (parsed.protocol !== 'https:') throw new HttpError(502, '更新包下载地址必须使用 HTTPS。');
  if (parsed.username || parsed.password) throw new HttpError(502, '更新包下载地址不允许包含凭据。');
  const host = parsed.hostname.toLowerCase().replace(/\.$/, '');
  const allowed = host === 'github.com'
    || host === 'api.github.com'
    || (host.endsWith('.githubusercontent.com') && host.length > '.githubusercontent.com'.length);
  if (!allowed) throw new HttpError(502, `拒绝从不受信任的主机下载更新包：${host}`);
  return parsed;
}

function readPackageVersion(codeRoot: string): string {
  try {
    const parsed = JSON.parse(readFileSync(join(codeRoot, 'package.json'), 'utf8')) as { version?: unknown };
    if (typeof parsed.version === 'string' && parsed.version.trim()) return parsed.version.trim();
  } catch {}
  return '0.0.0';
}

function sha256File(filePath: string): Promise<string> {
  return new Promise((resolveHash, rejectHash) => {
    const hash = createHash('sha256');
    import('node:fs').then(({ createReadStream }) => {
      const stream = createReadStream(filePath);
      stream.on('data', (chunk) => hash.update(chunk));
      stream.once('error', rejectHash);
      stream.once('end', () => resolveHash(hash.digest('hex')));
    }, rejectHash);
  });
}

function callDesktopSocket<T>(endpoint: { readonly socket: string; readonly key: string }, method: string, path: string, body?: unknown): Promise<T> {
  return new Promise((resolveCall, rejectCall) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = httpRequest({
      socketPath: endpoint.socket,
      agent: false,
      method,
      path,
      headers: {
        host: 'updater',
        [UPDATER_KEY_HEADER]: endpoint.key,
        ...(payload ? { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(payload)) } : {}),
      },
    }, async (res) => {
      let text = '';
      try {
        for await (const chunk of res.setEncoding('utf8')) text += chunk;
      } catch (error) {
        return rejectCall(error);
      }
      let data: unknown = {};
      if (text.trim()) {
        try { data = JSON.parse(text); } catch { data = { error: text }; }
      }
      if ((res.statusCode ?? 500) >= 400) {
        const msg = (data && typeof data === 'object' && 'error' in data && typeof (data as { error: unknown }).error === 'string')
          ? (data as { error: string }).error
          : `桌面更新服务返回错误（HTTP ${res.statusCode}）`;
        return rejectCall(new HttpError(res.statusCode ?? 502, msg));
      }
      resolveCall(data as T);
    });
    req.once('error', (error) => rejectCall(new HttpError(502, `无法连接桌面壳更新通道：${errorText(error)}`)));
    if (payload) req.end(payload);
    else req.end();
  });
}

async function defaultRunNpm(args: string[], signal?: AbortSignal): Promise<string> {
  if (signal?.aborted) throw new HttpError(504, 'npm 请求已取消');
  let output = '';
  let problem: HttpError | undefined;
  const child = startChild('npm', [
    '--loglevel=error', '--prefer-online', '--fetch-retries=0', '--fetch-timeout=8000', ...args,
  ], {
    cwd: process.cwd(),
    onLine(line) {
      if (problem) return;
      if (output.length + line.length > 64 * 1024) {
        problem = new HttpError(502, 'npm 返回的数据过多');
        child.kill(true);
      } else {
        output += line + '\n';
      }
    },
  });
  const onAbort = () => {
    if (problem) return;
    problem = new HttpError(504, 'npm 请求已取消');
    child.kill(true);
  };
  signal?.addEventListener('abort', onAbort, { once: true });
  const timer = setTimeout(() => {
    if (problem) return;
    problem = new HttpError(504, '等待 npm Registry 超时');
    child.kill(true);
  }, CHECK_TIMEOUT_MS);
  timer.unref?.();
  try {
    const result = await child.exited;
    if (problem) throw problem;
    if (result.code !== 0) throw new HttpError(502, '检查 npm 版本失败，请检查网络或 npm 设置');
    return output;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

export function startHostUpdate(ctx: Ctx, home: Home, deps: HostUpdateDeps = {}) {
  const entry = ctx.get('entry');
  const notices = ctx.get('notices');
  const push = ctx.get('push');
  const language = ctx.get('i18n');

  const fetchImpl = deps.fetch ?? globalThis.fetch;
  const runNpmImpl = deps.runNpm ?? defaultRunNpm;
  const releaseApiUrl = deps.releaseApiUrl ?? RELEASE_API_URL;
  const codeRoot = deps.codeRoot ?? home.codeRoot;
  const codeMode = deps.codeMode ?? home.codeMode;
  const currentVersion = deps.currentVersion ?? home.codeVersion ?? readPackageVersion(codeRoot);
  const platform = deps.platform ?? process.platform;
  const arch = deps.arch ?? process.arch;
  const desktopUpdater = deps.desktopUpdater ?? entry.desktopUpdater;
  const cooldownMs = deps.cooldownMs ?? HOST_UPDATE_COOLDOWN_MS;
  const pollStopMs = deps.pollStopMs ?? 1_000;
  const pollStopMaxTicks = deps.pollStopMaxTicks ?? 30;
  const getBusyCount = deps.busyCount ?? (async () => 0);

  let mode: HostUpdateMode = desktopUpdater ? 'desktop' : (codeMode === 'package' ? 'npm' : 'source');
  let installMode: HostInstallMode = mode === 'npm' ? 'npm-manual' : 'none';
  let phase: HostUpdatePhase = mode === 'source' ? 'unsupported' : 'idle';
  let checkedAt: number | null = null;
  let availableInternal: InternalRelease | null = null;
  let progress: { downloaded: number; total: number } | null = null;
  let ready: HostUpdateReady | null = null;
  let error: string | null = null;
  let lastResult: HostUpdateResult | null = null;

  interface ActiveDownload {
    readonly id: string;
    readonly taskId: string;
    readonly abort: AbortController;
    partPath?: string;
    done?: Promise<HostUpdateSnapshot>;
  }

  let desktopInfo: DesktopUpdaterInfo | null = null;
  let activeCheck: {
    promise: Promise<HostUpdateSnapshot>;
    abort: AbortController;
    manual: boolean;
    owner?: ActiveDownload;
    detachOwnerAbort?: () => void;
  } | null = null;
  let activeDownload: ActiveDownload | null = null;
  let lastDownloadDone: Promise<HostUpdateSnapshot> | null = null;
  let claimedTaskId: string | null = null;
  let stopWatchdog: NodeJS.Timeout | null = null;
  let cachedNpmGlobal: boolean | null = null;
  let disposed = false;
  let lastPublishedSig = '';
  let notifiedResultTaskId: string | undefined;

  const cacheFile = () => home.storage.cacheFile<UpdateCache>('host-update', [mode, platform, arch]);
  const zh = (text: ReturnType<typeof ltext>) => language.render(text, undefined, 'zh');

  const publicAvailable = (rel: InternalRelease | null): HostUpdateAvailable | null => rel ? {
    version: rel.version,
    releaseUrl: rel.releaseUrl,
    ...(rel.assetName ? { assetName: rel.assetName } : {}),
    ...(rel.size !== undefined ? { size: rel.size } : {}),
    canDownload: rel.canDownload,
    ...(rel.manualCommand ? { manualCommand: rel.manualCommand } : {}),
  } : null;

  const snapshot = (busyCount?: number): HostUpdateSnapshot => ({
    currentVersion,
    mode,
    installMode,
    phase,
    checkedAt,
    available: publicAvailable(availableInternal),
    progress: progress ? { downloaded: progress.downloaded, total: progress.total } : null,
    ready: ready ? { ...ready } : null,
    ...(busyCount !== undefined ? { busyCount } : {}),
    error,
    lastResult: lastResult ? { ...lastResult } : null,
  });

  const publish = (force = false) => {
    if (disposed) return;
    const current = snapshot();
    const sig = JSON.stringify(current);
    if (!force && sig === lastPublishedSig) return;
    lastPublishedSig = sig;
    push.send('host.update', { op: 'replace', items: [current] });
  };

  ctx.on('push.connected', ({ id }) => {
    if (disposed) return;
    push.send('host.update', { op: 'replace', items: [snapshot()] }, id);
  });

  const saveCache = async (patch: Partial<UpdateCache>) => {
    const prev = cacheFile().read();
    const next: UpdateCache = {
      checkedAt: patch.checkedAt ?? prev?.checkedAt ?? Date.now(),
      currentVersion,
      etag: patch.etag !== undefined ? patch.etag : prev?.etag,
      release: patch.release !== undefined ? patch.release : (prev?.release ?? null),
      notifiedResultTaskId: patch.notifiedResultTaskId ?? notifiedResultTaskId ?? prev?.notifiedResultTaskId,
    };
    notifiedResultTaskId = next.notifiedResultTaskId;
    await cacheFile().refresh(() => Promise.resolve(next)).catch((err: unknown) => {
      log('update', '写入更新检查缓存失败', errorText(err));
    });
  };

  const syncNotice = async () => {
    if (disposed || home.checkOnly) return;
    if (phase === 'ready' && ready) {
      const busyCount = await getBusyCount().catch(() => 0);
      const isOpenDmg = ready.installMode === 'macos-open-dmg';
      const isDataInApp = ready.installMode === 'macos-data-in-app';
      const textI18n = ltext(
        isDataInApp ? 'host.notice.update.readyDataInApp' : isOpenDmg ? 'host.notice.update.readyOpenDmg' : 'host.notice.update.readyReplace',
        { latest: `v${ready.version}` },
      );
      const applyLabel = ltext(
        isDataInApp ? 'host.notice.update.actionSaveGuide' : isOpenDmg ? 'host.notice.update.actionOpenDmg' : 'host.notice.update.actionApply',
      );
      const viewLabel = ltext('host.notice.update.actionView');
      const recovery = ready.recoveryPath ?? desktopInfo?.recoveryPath ?? '';
      const confirmTitle = ltext(
        isDataInApp ? 'host.notice.update.confirmDataInAppTitle' : isOpenDmg ? 'host.notice.update.confirmOpenTitle' : 'host.notice.update.confirmTitle',
        { latest: `v${ready.version}` },
      );
      const confirmOk = ltext(
        isDataInApp ? 'host.notice.update.confirmDataInAppOk' : isOpenDmg ? 'host.notice.update.confirmOpenOk' : 'host.notice.update.confirmOk',
      );
      const confirmText = isDataInApp
        ? ltext('host.notice.update.confirmDataInAppText', { recovery })
        : isOpenDmg
          ? ltext('host.notice.update.confirmOpenText', { recovery })
          : busyCount > 0
            ? ltext('host.notice.update.confirmBusy', { count: busyCount, latest: `v${ready.version}`, recovery })
            : ltext('host.notice.update.confirmIdle', { latest: `v${ready.version}`, recovery });
      const actions: NoticeAction[] = [
        {
          label: zh(applyLabel),
          labelI18n: applyLabel,
          method: 'POST',
          path: '/api/host/update/apply',
          body: { taskId: ready.taskId, version: ready.version, assetName: ready.assetName, sha256: ready.sha256, confirm: true },
          danger: !isOpenDmg && !isDataInApp && busyCount > 0,
          confirm: {
            title: zh(confirmTitle),
            titleI18n: confirmTitle,
            text: zh(confirmText),
            textI18n: confirmText,
            ok: zh(confirmOk),
            okI18n: confirmOk,
          },
        },
        { label: zh(viewLabel), labelI18n: viewLabel, open: 'about' },
      ];
      notices.add({
        key: HOST_UPDATE_NOTICE_KEY,
        group: UPDATE_GROUP,
        from: { kind: 'system', id: 'ops' },
        text: zh(textI18n),
        i18n: textI18n,
        open: 'about',
        actions,
      });
      return;
    }
    if ((phase === 'available' || phase === 'downloading' || phase === 'verifying') && availableInternal) {
      const textI18n = ltext(
        mode === 'npm' ? 'host.notice.update.availableNpm' : 'host.notice.update.availableDesktop',
        { current: currentVersion, latest: availableInternal.version },
      );
      const viewLabel = ltext('host.notice.update.actionView');
      const actions: NoticeAction[] = [];
      if (mode === 'desktop' && availableInternal.canDownload && phase === 'available') {
        const downloadLabel = ltext('host.notice.update.actionDownload');
        actions.push({ label: zh(downloadLabel), labelI18n: downloadLabel, method: 'POST', path: '/api/host/update/download' });
      }
      actions.push({ label: zh(viewLabel), labelI18n: viewLabel, open: 'about' });
      notices.add({
        key: HOST_UPDATE_NOTICE_KEY,
        group: UPDATE_GROUP,
        from: { kind: 'system', id: 'ops' },
        text: zh(textI18n),
        i18n: textI18n,
        open: 'about',
        actions,
      });
      return;
    }
    if (phase === 'up-to-date' || phase === 'unsupported') {
      notices.removeKey(HOST_UPDATE_NOTICE_KEY);
    }
  };

  const notifyResultOnce = async (result: HostUpdateResult | null) => {
    if (!result || home.checkOnly || disposed) return;
    const prev = cacheFile().read();
    const seen = notifiedResultTaskId ?? prev?.notifiedResultTaskId;
    if (result.taskId && seen === result.taskId) return;
    if (result.status === 'succeeded') {
      const i18n = ltext('host.notice.update.succeeded', { version: `v${result.version}` });
      notices.removeKey(HOST_UPDATE_NOTICE_KEY);
      notices.add({
        key: HOST_UPDATE_RESULT_NOTICE_KEY,
        group: UPDATE_GROUP,
        from: { kind: 'system', id: 'ops' },
        text: zh(i18n),
        i18n,
        open: 'about',
      });
    } else {
      const i18n = ltext('host.notice.update.failed', {
        version: `v${result.version}`,
        error: result.error ?? result.stage ?? '未知错误',
      });
      notices.add({
        key: HOST_UPDATE_RESULT_NOTICE_KEY,
        group: UPDATE_GROUP,
        from: { kind: 'system', id: 'ops' },
        text: zh(i18n),
        i18n,
        open: 'about',
      });
    }
    if (result.taskId) await saveCache({ notifiedResultTaskId: result.taskId });
  };

  async function refreshDesktopInfo(): Promise<DesktopUpdaterInfo | null> {
    if (!desktopUpdater) return null;
    const qs = new URLSearchParams({ home: home.root, topics: home.topicsDir }).toString();
    const info = await callDesktopSocket<DesktopUpdaterInfo>(desktopUpdater, 'GET', `/info?${qs}`);
    desktopInfo = info;
    if (!info.isPackaged) {
      mode = 'source';
      installMode = 'none';
      if (phase === 'idle') phase = 'unsupported';
    } else {
      mode = 'desktop';
      installMode = info.installMode;
    }
    if (info.lastResult) lastResult = info.lastResult;
    return info;
  }

  async function detectNpmGlobal(): Promise<boolean> {
    if (cachedNpmGlobal !== null) return cachedNpmGlobal;
    try {
      const root = (await runNpmImpl(['root', '-g'])).trim();
      cachedNpmGlobal = Boolean(root && comparablePath(codeRoot) === comparablePath(join(root, 'hostlet')));
    } catch {
      cachedNpmGlobal = false;
    }
    return cachedNpmGlobal;
  }

  async function fetchDesktopLatestRelease(etag?: string, signal?: AbortSignal): Promise<{ notModified: true; etag?: string } | { notModified: false; etag?: string; release: InternalRelease | null }> {
    const headers: Record<string, string> = {
      accept: 'application/vnd.github+json',
      'user-agent': `Hostlet/${currentVersion}`,
    };
    if (etag) headers['if-none-match'] = etag;
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    signal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => controller.abort(), CHECK_TIMEOUT_MS);
    timer.unref?.();
    let res: Response;
    try {
      res = await fetchImpl(releaseApiUrl, { headers, signal: controller.signal, redirect: 'manual' });
    } catch (err) {
      throw new HttpError(502, `无法连接 GitHub Releases：${errorText(err)}`);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }
    const nextEtag = res.headers.get('etag') ?? etag;
    if (res.status === 304) return { notModified: true, etag: nextEtag };
    if (res.status === 403 || res.status === 429) {
      throw new HttpError(503, 'GitHub 更新接口暂时限流，请稍后再试或前往 Releases 查看。');
    }
    if (!res.ok) throw new HttpError(502, `GitHub Releases 返回 HTTP ${res.status}`);
    let data: unknown;
    try { data = await res.json(); } catch { throw new HttpError(502, 'GitHub Releases 返回的数据无效。'); }
    if (!data || typeof data !== 'object') throw new HttpError(502, 'GitHub Releases 返回的数据无效。');
    const obj = data as Record<string, unknown>;
    if (obj.draft === true) return { notModified: false, etag: nextEtag, release: null };
    const rawTag = typeof obj.tag_name === 'string' ? obj.tag_name.trim() : '';
    const version = rawTag.startsWith('v') ? rawTag.slice(1) : rawTag;
    if (!isNormalizedSemver(version)) throw new HttpError(502, `发行版版本号无效：${rawTag || '(空)'}`);
    const releaseUrl = typeof obj.html_url === 'string' && obj.html_url.startsWith('https://')
      ? obj.html_url
      : `https://github.com/mindfn/hostlet/releases/tag/v${version}`;
    if (!isNormalizedSemver(currentVersion) || !semver.gt(version, currentVersion)) {
      return { notModified: false, etag: nextEtag, release: null };
    }
    const targetAsset = expectedDesktopAssetName(version, platform, arch);
    const assets = Array.isArray(obj.assets) ? obj.assets : [];
    const matched = targetAsset
      ? assets.find((item) => item && typeof item === 'object' && (item as Record<string, unknown>).name === targetAsset) as Record<string, unknown> | undefined
      : undefined;
    if (!matched) {
      return {
        notModified: false,
        etag: nextEtag,
        release: { version, releaseUrl, ...(targetAsset ? { assetName: targetAsset } : {}), canDownload: false },
      };
    }
    const size = typeof matched.size === 'number' && Number.isInteger(matched.size) && matched.size > 0 && matched.size <= MAX_INSTALLER_BYTES
      ? matched.size
      : undefined;
    const digestMatch = typeof matched.digest === 'string' ? SHA256_DIGEST_RE.exec(matched.digest.trim()) : null;
    const sha256 = digestMatch ? digestMatch[1]!.toLowerCase() : undefined;
    const downloadUrl = typeof matched.browser_download_url === 'string' ? matched.browser_download_url.trim() : undefined;
    let urlOk = false;
    if (downloadUrl) {
      if (deps.allowInsecureDownloadUrlForTest) urlOk = true;
      else {
        try { validateReleaseDownloadUrl(downloadUrl); urlOk = true; } catch { urlOk = false; }
      }
    }
    const canDownload = Boolean(installMode !== 'none' && size !== undefined && sha256 && urlOk);
    return {
      notModified: false,
      etag: nextEtag,
      release: {
        version,
        releaseUrl,
        assetName: targetAsset!,
        ...(downloadUrl ? { downloadUrl } : {}),
        ...(size !== undefined ? { size } : {}),
        ...(sha256 ? { sha256 } : {}),
        canDownload,
      },
    };
  }

  async function fetchNpmLatestRelease(signal?: AbortSignal): Promise<InternalRelease | null> {
    const raw = await runNpmImpl(['view', '--json', 'hostlet@latest', 'name', 'version'], signal);
    let data: unknown;
    try { data = JSON.parse(raw); } catch { throw new HttpError(502, 'npm 返回的版本信息无效。'); }
    if (!data || typeof data !== 'object' || (data as Record<string, unknown>).name !== 'hostlet') {
      throw new HttpError(502, 'npm 返回的包信息不匹配。');
    }
    const version = (data as Record<string, unknown>).version;
    if (!isNormalizedSemver(version)) throw new HttpError(502, 'npm 返回的版本号无效。');
    if (!isNormalizedSemver(currentVersion) || !semver.gt(version, currentVersion)) return null;
    const isGlobal = await detectNpmGlobal();
    return {
      version,
      releaseUrl: `https://github.com/mindfn/hostlet/releases/tag/v${version}`,
      canDownload: false,
      manualCommand: isGlobal ? `npm install -g hostlet@${version}` : `npm install hostlet@${version}`,
    };
  }

  function attachCheckOwner(
    entry: NonNullable<typeof activeCheck>,
    owner: ActiveDownload,
    forceManual: boolean,
  ) {
    entry.detachOwnerAbort?.();
    entry.owner = owner;
    if (forceManual) entry.manual = true;
    const onOwnerAbort = () => entry.abort.abort(owner.abort.signal.reason ?? 'cancelled');
    if (owner.abort.signal.aborted) {
      onOwnerAbort();
    } else {
      owner.abort.signal.addEventListener('abort', onOwnerAbort, { once: true });
      entry.detachOwnerAbort = () => owner.abort.signal.removeEventListener('abort', onOwnerAbort);
    }
  }

  async function checkForUpdate({ manual, ownerDownload }: { manual: boolean; ownerDownload?: ActiveDownload }): Promise<HostUpdateSnapshot> {
    if (phase === 'installing') {
      return snapshot(await getBusyCount().catch(() => 0));
    }
    if (!ownerDownload && (activeDownload || phase === 'downloading' || phase === 'verifying')) {
      return snapshot(await getBusyCount().catch(() => 0));
    }
    if (activeCheck) {
      if (!activeCheck.owner && ownerDownload) {
        // Adopt the in-flight unowned release check so it commits its result for this download instead of discarding it.
        attachCheckOwner(activeCheck, ownerDownload, manual);
        return activeCheck.promise;
      }
      if (!activeCheck.owner || (activeDownload === activeCheck.owner && !activeCheck.owner.abort.signal.aborted)) {
        if (manual) activeCheck.manual = true;
        return activeCheck.promise;
      }
    }
    const checkEntry: NonNullable<typeof activeCheck> = {
      promise: null as unknown as Promise<HostUpdateSnapshot>,
      abort: new AbortController(),
      manual,
    };
    if (ownerDownload) attachCheckOwner(checkEntry, ownerDownload, manual);
    const stillOwns = () => !disposed && (
      checkEntry.owner
        ? (activeDownload === checkEntry.owner && !checkEntry.owner.abort.signal.aborted)
        : !activeDownload
    );
    const run = (async () => {
      if (desktopUpdater && !desktopInfo) {
        try { await refreshDesktopInfo(); } catch (err) { log('update', '读取桌面更新通道信息失败', errorText(err)); }
      }
      if (!stillOwns()) return snapshot(await getBusyCount().catch(() => 0));
      if (mode === 'source') {
        phase = 'unsupported';
        availableInternal = null;
        ready = null;
        error = null;
        checkedAt = Date.now();
        publish();
        await syncNotice();
        return snapshot(await getBusyCount().catch(() => 0));
      }

      const cached = cacheFile().read();
      const now = Date.now();
      if (!checkEntry.manual && cached && cached.currentVersion === currentVersion
          && typeof cached.checkedAt === 'number' && now >= cached.checkedAt && now - cached.checkedAt < cooldownMs) {
        checkedAt = cached.checkedAt;
        if (cached.release && isNormalizedSemver(cached.release.version) && isNormalizedSemver(currentVersion)
            && semver.gt(cached.release.version, currentVersion)) {
          availableInternal = mode === 'desktop'
            ? { ...cached.release, canDownload: Boolean(installMode !== 'none' && cached.release.size && cached.release.sha256 && cached.release.downloadUrl) }
            : cached.release;
          phase = 'available';
        } else {
          availableInternal = null;
          phase = 'up-to-date';
        }
        error = null;
        publish();
        await syncNotice();
        return snapshot();
      }

      const prevPhase = phase;
      phase = 'checking';
      error = null;
      publish();

      try {
        if (mode === 'desktop') {
          await refreshDesktopInfo();
          if (!stillOwns()) return snapshot(await getBusyCount().catch(() => 0));
          if (mode !== 'desktop') {
            phase = 'unsupported';
            checkedAt = Date.now();
            publish();
            await syncNotice();
            return snapshot(await getBusyCount().catch(() => 0));
          }
          const result = await fetchDesktopLatestRelease(cached?.etag, checkEntry.abort.signal);
          if (!stillOwns()) return snapshot(await getBusyCount().catch(() => 0));
          const nextCheckedAt = Date.now();
          checkedAt = nextCheckedAt;
          const rawRelease = result.notModified ? (cached?.release ?? null) : result.release;
          const release = rawRelease
            ? { ...rawRelease, canDownload: Boolean(installMode !== 'none' && rawRelease.size && rawRelease.sha256 && rawRelease.downloadUrl) }
            : null;
          if (release && isNormalizedSemver(release.version) && isNormalizedSemver(currentVersion) && semver.gt(release.version, currentVersion)) {
            availableInternal = release;
            if (ready && (ready.version !== release.version || ready.assetName !== release.assetName || ready.sha256 !== release.sha256)) {
              ready = null;
            }
            phase = ready ? 'ready' : 'available';
          } else {
            availableInternal = null;
            ready = null;
            phase = 'up-to-date';
          }
          await saveCache({ checkedAt: nextCheckedAt, etag: result.etag, release: availableInternal });
        } else {
          const release = await fetchNpmLatestRelease(checkEntry.abort.signal);
          if (!stillOwns()) return snapshot(await getBusyCount().catch(() => 0));
          const nextCheckedAt = Date.now();
          checkedAt = nextCheckedAt;
          if (release) {
            availableInternal = release;
            phase = 'available';
          } else {
            availableInternal = null;
            phase = 'up-to-date';
          }
          await saveCache({ checkedAt: nextCheckedAt, release: availableInternal });
        }
        error = null;
      } catch (err) {
        if (!stillOwns()) return snapshot(await getBusyCount().catch(() => 0));
        error = errorText(err);
        phase = availableInternal ? (ready ? 'ready' : 'available') : (prevPhase === 'up-to-date' ? 'up-to-date' : 'error');
        if (checkEntry.manual) {
          publish();
          throw err;
        }
      }
      if (!stillOwns()) return snapshot(await getBusyCount().catch(() => 0));
      publish();
      await syncNotice();
      return snapshot(await getBusyCount().catch(() => 0));
    })().finally(() => {
      checkEntry.detachOwnerAbort?.();
      checkEntry.detachOwnerAbort = undefined;
      if (activeCheck === checkEntry) activeCheck = null;
    });
    checkEntry.promise = run;
    activeCheck = checkEntry;
    return run;
  }

  async function fetchDownloadStream(initialUrl: string, signal: AbortSignal): Promise<Response> {
    let currentUrl = deps.allowInsecureDownloadUrlForTest ? new URL(initialUrl) : validateReleaseDownloadUrl(initialUrl);
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const res = await fetchImpl(currentUrl.href, {
        headers: { 'user-agent': `Hostlet/${currentVersion}` },
        signal,
        redirect: 'manual',
      });
      if (res.status >= 300 && res.status < 400) {
        const location = res.headers.get('location');
        await res.body?.cancel().catch(() => {});
        if (!location) throw new HttpError(502, '下载重定向缺少 Location 头。');
        if (hop === MAX_REDIRECTS) throw new HttpError(502, '更新包下载重定向次数过多。');
        const resolved = new URL(location, currentUrl).href;
        currentUrl = deps.allowInsecureDownloadUrlForTest ? new URL(resolved) : validateReleaseDownloadUrl(resolved);
        continue;
      }
      if (!res.ok || !res.body) throw new HttpError(502, `下载更新包失败（HTTP ${res.status}）。`);
      return res;
    }
    throw new HttpError(502, '更新包下载重定向次数过多。');
  }

  async function startDownloadUpdate(): Promise<HostUpdateSnapshot & { taskId?: string; feedback?: string }> {
    if (mode !== 'desktop' || !desktopUpdater) {
      throw new HttpError(400, '当前运行形态不支持应用内下载安装包。');
    }
    if (activeDownload || phase === 'downloading' || phase === 'verifying') {
      throw new HttpError(409, '更新包正在下载或校验中。');
    }
    if (phase === 'installing' || claimedTaskId !== null) {
      throw new HttpError(409, '正在安装更新，请稍候。');
    }

    // Synchronous atomic claim BEFORE any await: concurrent download requests immediately receive 409,
    // and each attempt owns its own taskId, AbortController, and isolated `.part` path.
    const current: ActiveDownload = {
      id: `dl_${randomBytes(8).toString('hex')}`,
      taskId: `upd_${randomBytes(12).toString('hex')}`,
      abort: new AbortController(),
    };
    activeDownload = current;
    // Synchronously adopt any unowned in-flight check BEFORE our first await so a check resolving during
    // refreshDesktopInfo() commits its release result for this download instead of discarding it.
    const adoptedCheck = activeCheck && !activeCheck.owner ? activeCheck : null;
    if (adoptedCheck) attachCheckOwner(adoptedCheck, current, !availableInternal);
    const isCurrent = () => !disposed && activeDownload === current && !current.abort.signal.aborted;
    const releasePreStream = () => {
      if (adoptedCheck && adoptedCheck.owner === current && !current.abort.signal.aborted) {
        adoptedCheck.detachOwnerAbort?.();
        adoptedCheck.detachOwnerAbort = undefined;
        adoptedCheck.owner = undefined;
      }
      if (activeDownload === current) activeDownload = null;
    };

    let info: DesktopUpdaterInfo | null;
    let target: InternalRelease | null;
    let incomingDir: string;
    let finalPath: string;
    try {
      info = await refreshDesktopInfo();
      if (!isCurrent()) throw new HttpError(409, '更新包下载已取消。');
      if (!info || !info.isPackaged || info.installMode === 'none') {
        throw new HttpError(400, '当前桌面形态不支持应用内升级。');
      }
      if (adoptedCheck) {
        await adoptedCheck.promise;
        if (!isCurrent()) throw new HttpError(409, '更新包下载已取消。');
      } else if (!availableInternal) {
        await checkForUpdate({ manual: true, ownerDownload: current });
        if (!isCurrent()) throw new HttpError(409, '更新包下载已取消。');
      }
      target = availableInternal;
      if (!target) {
        if (error) throw new HttpError(502, error);
        throw new HttpError(409, '当前已是最新版本。');
      }
      if (!target.canDownload || !target.assetName || !target.downloadUrl || !target.sha256 || !target.size) {
        throw new HttpError(400, '该发行包缺少有效的平台资产或 SHA-256 校验值，已拒绝自动下载，请前往 GitHub Releases 手动核对。');
      }
      if (!deps.allowInsecureDownloadUrlForTest) validateReleaseDownloadUrl(target.downloadUrl);

      incomingDir = info.incomingDir;
      mkdirSync(incomingDir, { recursive: true, mode: 0o700 });
      finalPath = join(incomingDir, target.assetName);

      // Reuse an already verified file in incomingDir only if it is a regular file with matching size and SHA-256.
      if (existsSync(finalPath)) {
        try {
          const st = lstatSync(finalPath);
          if (st.isFile() && !st.isSymbolicLink() && st.size === target.size) {
            const existingHash = await sha256File(finalPath);
            if (!isCurrent()) throw new HttpError(409, '更新包下载已取消。');
            if (existingHash === target.sha256) {
              releasePreStream();
              lastDownloadDone = null;
              ready = {
                taskId: current.taskId,
                version: target.version,
                assetName: target.assetName,
                sha256: target.sha256,
                verifiedAt: Date.now(),
                installMode: info.installMode as HostUpdateReady['installMode'],
                recoveryPath: info.recoveryPath,
              };
              progress = { downloaded: target.size, total: target.size };
              phase = 'ready';
              error = null;
              publish(true);
              await syncNotice();
              return { ...snapshot(await getBusyCount().catch(() => 0)), taskId: current.taskId, feedback: `v${target.version} 已校验就绪，确认后即可升级重启。` };
            }
          }
          rmSync(finalPath, { force: true });
        } catch (err) {
          if (err instanceof HttpError) throw err;
          rmSync(finalPath, { force: true });
        }
      }
    } catch (err) {
      releasePreStream();
      throw err;
    }

    const partPath = `${finalPath}.${current.id}.part`;
    current.partPath = partPath;
    const timeout = setTimeout(() => current.abort.abort(new Error('下载超时')), DOWNLOAD_TIMEOUT_MS);
    timeout.unref?.();

    ready = null;
    error = null;
    progress = { downloaded: 0, total: target.size };
    phase = 'downloading';
    publish(true);
    await syncNotice();

    if (!isCurrent()) {
      clearTimeout(timeout);
      releasePreStream();
      throw new HttpError(409, '更新包下载已取消。');
    }

    const cleanupPart = () => { try { rmSync(partPath, { force: true }); } catch {} };

    const job = (async (): Promise<HostUpdateSnapshot> => {
      try {
        const res = await fetchDownloadStream(target.downloadUrl!, current.abort.signal);
        if (!isCurrent()) {
          await res.body?.cancel().catch(() => {});
          return snapshot(await getBusyCount().catch(() => 0));
        }
        const declaredLength = Number(res.headers.get('content-length') ?? 0);
        if (declaredLength > MAX_INSTALLER_BYTES || (declaredLength > 0 && declaredLength !== target.size!)) {
          await res.body?.cancel().catch(() => {});
          throw new HttpError(502, `更新包体积与发行清单不一致（清单 ${target.size} 字节，响应 ${declaredLength} 字节）。`);
        }

        cleanupPart();
        const writer = createWriteStream(partPath, { flags: 'wx', mode: 0o600 });
        let writerError: Error | null = null;
        writer.on('error', (e) => { writerError = e; });
        const closeWriter = () => new Promise<void>((resolveClose) => {
          if (writer.closed) return resolveClose();
          writer.once('close', () => resolveClose());
          writer.destroy();
        });
        const hash = createHash('sha256');
        let downloaded = 0;
        let lastPushAt = 0;
        let lastPushRatio = 0;
        const reader = res.body!.getReader();
        try {
          for (;;) {
            if (writerError) throw writerError;
            if (!isCurrent()) throw new HttpError(409, '更新包下载已取消。');
            const { done, value } = await reader.read();
            if (done) break;
            if (writerError) throw writerError;
            if (!isCurrent()) throw new HttpError(409, '更新包下载已取消。');
            downloaded += value.byteLength;
            if (downloaded > MAX_INSTALLER_BYTES || downloaded > target.size!) {
              throw new HttpError(502, '下载体积超出预期上限，已中止。');
            }
            hash.update(value);
            if (!writer.write(value)) {
              await new Promise<void>((resolveDrain, rejectDrain) => {
                const onErr = (e: Error) => { writer.off('drain', onDrain); rejectDrain(e); };
                const onDrain = () => { writer.off('error', onErr); resolveDrain(); };
                writer.once('drain', onDrain);
                writer.once('error', onErr);
              });
            }
            const now = Date.now();
            const ratio = target.size! > 0 ? downloaded / target.size! : 0;
            if (isCurrent() && (now - lastPushAt >= PROGRESS_THROTTLE_MS || ratio - lastPushRatio >= 0.01)) {
              lastPushAt = now;
              lastPushRatio = ratio;
              progress = { downloaded, total: target.size! };
              publish();
            }
          }
          if (writerError) throw writerError;
          await new Promise<void>((resolveEnd, rejectEnd) => {
            const onErr = (e: Error) => { writer.off('finish', onFinish); rejectEnd(e); };
            const onFinish = () => { writer.off('error', onErr); resolveEnd(); };
            writer.once('finish', onFinish);
            writer.once('error', onErr);
            writer.end();
          });
        } catch (streamErr) {
          reader.cancel().catch(() => {});
          await closeWriter();
          throw streamErr;
        }

        if (!isCurrent()) {
          cleanupPart();
          return snapshot(await getBusyCount().catch(() => 0));
        }

        progress = { downloaded, total: target.size! };
        phase = 'verifying';
        publish(true);

        if (downloaded !== target.size!) {
          throw new HttpError(502, `更新包下载不完整（实际 ${downloaded} 字节，预期 ${target.size} 字节）。`);
        }
        const actualHash = hash.digest('hex');
        if (actualHash !== target.sha256) {
          throw new HttpError(502, '更新包 SHA-256 校验失败，已删除损坏文件。');
        }
        if (!isCurrent()) {
          cleanupPart();
          return snapshot(await getBusyCount().catch(() => 0));
        }

        renameSync(partPath, finalPath);
        ready = {
          taskId: current.taskId,
          version: target.version,
          assetName: target.assetName!,
          sha256: target.sha256!,
          verifiedAt: Date.now(),
          installMode: info!.installMode as HostUpdateReady['installMode'],
          recoveryPath: info!.recoveryPath,
        };
        phase = 'ready';
        error = null;
        publish(true);
        await syncNotice();
        return snapshot(await getBusyCount().catch(() => 0));
      } catch (err) {
        cleanupPart();
        // Only the owning active download may touch shared state; a cancelled attempt unwinding after a retry must stay silent.
        if (activeDownload !== current) {
          return snapshot(await getBusyCount().catch(() => 0));
        }
        progress = null;
        if (current.abort.signal.aborted && !disposed) {
          const abortedByUser = current.abort.signal.reason === 'cancelled';
          if (abortedByUser) {
            phase = availableInternal ? 'available' : 'idle';
            error = null;
            publish(true);
            await syncNotice();
            return snapshot(await getBusyCount().catch(() => 0));
          }
        }
        error = errorText(err);
        phase = 'error';
        publish(true);
        await syncNotice();
        return snapshot(await getBusyCount().catch(() => 0));
      } finally {
        clearTimeout(timeout);
        if (activeDownload === current) activeDownload = null;
      }
    })();
    current.done = job;
    lastDownloadDone = job;
    void job.catch(() => {});
    return { ...snapshot(await getBusyCount().catch(() => 0)), taskId: current.taskId, feedback: `已开始下载 Hostlet v${target.version}，可在「关于」页查看进度。` };
  }

  async function waitForDownload(): Promise<HostUpdateSnapshot> {
    const pending = activeDownload?.done ?? lastDownloadDone;
    return pending ? pending : snapshot(await getBusyCount().catch(() => 0));
  }

  function cancelDownload(): HostUpdateSnapshot {
    const running = activeDownload;
    activeDownload = null;
    if (running) {
      running.abort.abort('cancelled');
    }
    if (running || phase === 'downloading' || phase === 'verifying' || phase === 'checking') {
      progress = null;
      phase = availableInternal ? 'available' : 'idle';
      error = null;
      publish(true);
      void syncNotice();
    }
    return snapshot();
  }

  function stopWatchdogTimer() {
    if (stopWatchdog) {
      clearInterval(stopWatchdog);
      stopWatchdog = null;
    }
  }

  function startInstallingWatchdog(taskId: string) {
    stopWatchdogTimer();
    let ticks = 0;
    stopWatchdog = setInterval(async () => {
      if (disposed || claimedTaskId !== taskId || phase !== 'installing') {
        stopWatchdogTimer();
        return;
      }
      ticks++;
      if (ticks > pollStopMaxTicks) {
        stopWatchdogTimer();
        return;
      }
      try {
        const info = await refreshDesktopInfo();
        if (disposed || claimedTaskId !== taskId || phase !== 'installing') return;
        if (info && info.activeTaskId !== taskId && info.lastResult?.taskId === taskId && info.lastResult.status === 'failed') {
          stopWatchdogTimer();
          claimedTaskId = null;
          lastResult = info.lastResult;
          error = info.lastResult.error ?? '升级安装未能继续，请重试。';
          phase = 'error';
          publish(true);
          await notifyResultOnce(info.lastResult);
        }
      } catch {
        // Desktop bridge closing during normal upgrade exit is expected.
      }
    }, pollStopMs);
    stopWatchdog.unref?.();
  }

  async function applyUpdate(input: { taskId: string; version: string; assetName: string; sha256: string; confirm: boolean }) {
    if (input.confirm !== true) {
      throw new HttpError(400, '安装更新必须经过明确确认。');
    }
    if (!TASK_ID_RE.test(input.taskId) || !SHA256_HEX_RE.test(input.sha256)) {
      throw new HttpError(400, '更新任务参数无效。');
    }
    if (mode !== 'desktop' || !desktopUpdater) {
      throw new HttpError(400, '当前运行形态不支持应用内安装更新。');
    }
    // Synchronous atomic claim before any await: prevents duplicate clicks, re-downloaded same version, or stale confirmations.
    const currentReady = ready;
    if (
      activeDownload !== null
      || phase !== 'ready'
      || !currentReady
      || claimedTaskId !== null
      || currentReady.taskId !== input.taskId
      || currentReady.version !== input.version
      || currentReady.assetName !== input.assetName
      || currentReady.sha256 !== input.sha256
    ) {
      throw new HttpError(409, '待安装更新已变化或已提交，请重新确认。');
    }

    claimedTaskId = currentReady.taskId;
    ready = null;
    phase = 'installing';
    error = null;
    publish(true);

    try {
      const result = await callDesktopSocket<{
        ok: true;
        mode: 'restarting' | 'open-dmg' | 'open-dmg-failed' | 'data-in-app';
        opened?: string;
        packagePath?: string;
        recoveryPath?: string;
        error?: string;
      }>(desktopUpdater, 'POST', '/apply', {
        taskId: currentReady.taskId,
        version: currentReady.version,
        assetName: currentReady.assetName,
        expectedSha256: currentReady.sha256,
        expectedHomeDir: home.root,
        expectedTopicsDir: home.topicsDir,
      });

      if (result.mode === 'data-in-app') {
        claimedTaskId = null;
        phase = availableInternal ? 'available' : 'idle';
        error = `检测到数据或主题目录位于当前 Hostlet.app 内部，已保留校验通过的安装镜像（${result.packagePath}），未关闭或替换应用。请先在「设置 → 系统配置」把数据迁出应用目录，再退出并替换应用（指引：${result.recoveryPath}）。`;
        publish(true);
        await syncNotice();
        return { ...result, feedback: error };
      }

      if (result.mode === 'open-dmg') {
        claimedTaskId = null;
        phase = availableInternal ? 'available' : 'idle';
        error = null;
        publish(true);
        await syncNotice();
        const feedback = `已打开已校验的安装镜像（${result.opened}），请退出 Hostlet 后将 Hostlet.app 拖入「应用程序」覆盖替换。`;
        return { ...result, feedback };
      }

      if (result.mode === 'open-dmg-failed') {
        claimedTaskId = null;
        phase = availableInternal ? 'available' : 'idle';
        error = `未能自动打开安装镜像（${result.error ?? '未知错误'}），已校验的镜像保留在：${result.packagePath}`;
        publish(true);
        await syncNotice();
        return { ...result, feedback: error };
      }

      startInstallingWatchdog(currentReady.taskId);
      return {
        ...result,
        feedback: `正在关闭 Hostlet 并安装 v${currentReady.version}，完成后将自动重新启动。`,
      };
    } catch (err) {
      claimedTaskId = null;
      phase = 'error';
      error = errorText(err);
      publish(true);
      await syncNotice();
      throw err;
    }
  }

  async function onHostStarted() {
    if (disposed || home.checkOnly) return;
    if (desktopUpdater) {
      try {
        await refreshDesktopInfo();
        if (mode === 'desktop') {
          const confirmed = await callDesktopSocket<{ ok: true; settled: boolean; lastResult: HostUpdateResult | null }>(
            desktopUpdater,
            'POST',
            '/confirm-boot',
            { version: currentVersion, homeDir: home.root, topicsDir: home.topicsDir },
          );
          if (confirmed.lastResult) {
            lastResult = confirmed.lastResult;
            publish();
            await notifyResultOnce(confirmed.lastResult);
          }
        }
      } catch (err) {
        log('update', '启动后核对更新状态失败', errorText(err));
      }
    }
    if (
      deps.disablePassive
      || mode === 'source'
      || process.env.HOSTLET_DESKTOP_SMOKE === '1'
      || notices.hides(HOST_UPDATE_NOTICE_KEY)
    ) {
      publish();
      return;
    }
    void checkForUpdate({ manual: false }).catch((err: unknown) => {
      log('update', '被动检查更新失败', errorText(err));
    });
  }

  ctx.on('host.started', () => { void onHostStarted(); });

  ctx.effect(() => {
    disposed = true;
    stopWatchdogTimer();
    if (activeCheck) {
      activeCheck.abort.abort('shutdown');
      activeCheck = null;
    }
    if (activeDownload) {
      activeDownload.abort.abort('shutdown');
      activeDownload = null;
    }
  });

  // Console-only operations (no `agent: true`); all mutating ops require `localPage: 'local-listener'`.
  ctx.effect(entry.op({
    name: 'host.update_status',
    about: '读取宿主与桌面版的当前更新状态与实时在跑工作计数。',
    http: ['GET', '/api/host/update'],
    async run() {
      if (desktopUpdater && !desktopInfo) {
        try { await refreshDesktopInfo(); } catch {}
      }
      const busyCount = await getBusyCount().catch(() => 0);
      return snapshot(busyCount);
    },
  }));

  ctx.effect(entry.op({
    name: 'host.update_check',
    about: '在本机控制台手动检查 Hostlet 新版本。',
    http: ['POST', '/api/host/update/check'],
    localPage: 'local-listener',
    run: () => checkForUpdate({ manual: true }),
  }));

  ctx.effect(entry.op({
    name: 'host.update_download',
    about: '在本机控制台下载并校验当前发现的桌面安装包。',
    http: ['POST', '/api/host/update/download'],
    localPage: 'local-listener',
    run: () => startDownloadUpdate(),
  }));

  ctx.effect(entry.op({
    name: 'host.update_cancel',
    about: '取消正在进行的安装包下载并清理临时文件。',
    http: ['POST', '/api/host/update/cancel'],
    localPage: 'local-listener',
    run: () => cancelDownload(),
  }));

  ctx.effect(entry.op({
    name: 'host.update_apply',
    about: '在本机控制台经明确确认后原子认领并应用已校验的桌面更新包。',
    input: object({
      taskId: { type: 'string', description: '已校验就绪的更新任务编号' },
      version: { type: 'string', description: '确认安装的目标版本号' },
      assetName: { type: 'string', description: '确认安装的资产文件名' },
      sha256: { type: 'string', description: '确认安装的 SHA-256 摘要' },
      confirm: { type: 'boolean', description: '必须为 true，表示已由机主明确确认' },
    }, ['taskId', 'version', 'assetName', 'sha256', 'confirm']),
    http: ['POST', '/api/host/update/apply'],
    localPage: 'local-listener',
    run: (args) => applyUpdate(args),
  }));

  return {
    snapshot,
    checkForUpdate: (opts: { manual: boolean }) => checkForUpdate(opts),
    downloadUpdate: startDownloadUpdate,
    waitForDownload,
    cancelDownload,
    applyUpdate,
    onHostStarted,
  };
}
