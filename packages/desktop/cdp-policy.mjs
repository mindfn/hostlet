// Pure-Node security policy, exact CDP allowlists, socket path resolution and file-root guards
// for the Hostlet desktop built-in browser bridge. Kept free of Electron imports so it runs in
// cross-platform unit tests as well as inside the desktop shell.
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, realpathSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';

export const PERSIST_BROWSER_PARTITION = 'persist:browser';
export const MAX_UNIX_SOCKET_BYTES = 100; // macOS sockaddr_un.sun_path limit is 104 bytes

/** Permissions granted only to hostlet://app console pages (never to preview frames or sites). */
export const CONSOLE_PERMISSIONS = Object.freeze(new Set([
  'notifications', 'clipboard-read', 'clipboard-sanitized-write', 'fullscreen',
]));

/** Permissions granted to external sites inside persist:browser and ephemeral-* partitions. */
export const SITE_PERMISSIONS = Object.freeze(new Set([
  'clipboard-sanitized-write', 'fullscreen',
]));

/** Exact root-session CDP methods handled locally by the bridge (never domain wildcards). */
export const ROOT_COMMAND_ALLOWLIST = Object.freeze(new Set([
  'Browser.cancelDownload',
  'Browser.getVersion',
  'Browser.setDownloadBehavior',
  'Storage.clearCookies',
  'Storage.getCookies',
  'Storage.setCookies',
  'Target.activateTarget',
  'Target.closeTarget',
  'Target.createBrowserContext',
  'Target.createTarget',
  'Target.disposeBrowserContext',
  'Target.getBrowserContexts',
  'Target.getTargetInfo',
  'Target.setAutoAttach',
  'Target.setDiscoverTargets',
]));

/** Exact tab & OOPIF/worker child-session CDP methods (never domain wildcards). */
export const TAB_COMMAND_ALLOWLIST = Object.freeze(new Set([
  'CSS.disable',
  'CSS.enable',
  'Console.disable',
  'Console.enable',
  'DOM.describeNode',
  'DOM.disable',
  'DOM.enable',
  'DOM.getBoxModel',
  'DOM.getContentQuads',
  'DOM.getDocument',
  'DOM.getFrameOwner',
  'DOM.requestNode',
  'DOM.resolveNode',
  'DOM.scrollIntoViewIfNeeded',
  'DOM.setFileInputFiles',
  'Emulation.clearDeviceMetricsOverride',
  'Emulation.setDefaultBackgroundColorOverride',
  'Emulation.setDeviceMetricsOverride',
  'Emulation.setEmulatedMedia',
  'Emulation.setFocusEmulationEnabled',
  'Emulation.setLocaleOverride',
  'Emulation.setScriptExecutionDisabled',
  'Emulation.setTimezoneOverride',
  'Emulation.setTouchEmulationEnabled',
  'Emulation.setUserAgentOverride',
  'Fetch.continueRequest',
  'Fetch.continueWithAuth',
  'Fetch.disable',
  'Fetch.enable',
  'Fetch.failRequest',
  'Fetch.fulfillRequest',
  'IO.close',
  'IO.read',
  'Input.dispatchDragEvent',
  'Input.dispatchKeyEvent',
  'Input.dispatchMouseEvent',
  'Input.dispatchTouchEvent',
  'Input.dispatchWheelEvent',
  'Input.insertText',
  'Input.setInterceptDrags',
  'Log.disable',
  'Log.enable',
  'Network.clearBrowserCache',
  'Network.disable',
  'Network.emulateNetworkConditions',
  'Network.enable',
  'Network.getResponseBody',
  'Network.setBypassServiceWorker',
  'Network.setCacheDisabled',
  'Network.setExtraHTTPHeaders',
  'Page.addScriptToEvaluateOnNewDocument',
  'Page.bringToFront',
  'Page.captureScreenshot',
  'Page.close',
  'Page.createIsolatedWorld',
  'Page.disable',
  'Page.enable',
  'Page.getFrameTree',
  'Page.getLayoutMetrics',
  'Page.getNavigationHistory',
  'Page.handleJavaScriptDialog',
  'Page.navigate',
  'Page.navigateToHistoryEntry',
  'Page.printToPDF',
  'Page.reload',
  'Page.removeScriptToEvaluateOnNewDocument',
  'Page.screencastFrameAck',
  'Page.setBypassCSP',
  'Page.setDownloadBehavior',
  'Page.setFontFamilies',
  'Page.setInterceptFileChooserDialog',
  'Page.setLifecycleEventsEnabled',
  'Page.startScreencast',
  'Page.stopLoading',
  'Page.stopScreencast',
  'Runtime.addBinding',
  'Runtime.callFunctionOn',
  'Runtime.disable',
  'Runtime.enable',
  'Runtime.evaluate',
  'Runtime.getProperties',
  'Runtime.releaseObject',
  'Runtime.removeBinding',
  'Runtime.runIfWaitingForDebugger',
  'Target.detachFromTarget',
  'Target.getTargetInfo',
  'Target.setAutoAttach',
]));

/** Exact root-level CDP events emitted by the bridge to topic-bound connections. */
export const ROOT_EVENT_ALLOWLIST = Object.freeze(new Set([
  'Browser.downloadProgress',
  'Browser.downloadWillBegin',
  'Target.attachedToTarget',
  'Target.detachedFromTarget',
]));

/** Exact tab & OOPIF/worker child-session CDP events forwarded from Electron debuggers. */
export const TAB_EVENT_ALLOWLIST = Object.freeze(new Set([
  'Console.messageAdded',
  'Fetch.authRequired',
  'Fetch.requestPaused',
  'Input.dragIntercepted',
  'Inspector.targetCrashed',
  'Inspector.targetReloadedAfterCrash',
  'Inspector.workerScriptLoaded',
  'Log.entryAdded',
  'Network.loadingFailed',
  'Network.loadingFinished',
  'Network.requestServedFromCache',
  'Network.requestWillBeSent',
  'Network.requestWillBeSentExtraInfo',
  'Network.responseReceived',
  'Network.responseReceivedExtraInfo',
  'Network.webSocketClosed',
  'Network.webSocketCreated',
  'Network.webSocketFrameError',
  'Network.webSocketFrameReceived',
  'Network.webSocketFrameSent',
  'Network.webSocketHandshakeResponseReceived',
  'Network.webSocketWillSendHandshakeRequest',
  'Page.domContentEventFired',
  'Page.fileChooserOpened',
  'Page.frameAttached',
  'Page.frameDetached',
  'Page.frameNavigated',
  'Page.frameRequestedNavigation',
  'Page.javascriptDialogClosed',
  'Page.javascriptDialogOpening',
  'Page.lifecycleEvent',
  'Page.loadEventFired',
  'Page.navigatedWithinDocument',
  'Page.screencastFrame',
  'Page.windowOpen',
  'Runtime.bindingCalled',
  'Runtime.consoleAPICalled',
  'Runtime.exceptionThrown',
  'Runtime.executionContextCreated',
  'Runtime.executionContextDestroyed',
  'Runtime.executionContextsCleared',
  'Target.attachedToTarget',
  'Target.detachedFromTarget',
  'Target.didCommitProvisionalTarget',
]));

/** Exact control-plane ops accepted over authenticated private bridge connections. */
export const CONTROL_OP_ALLOWLIST = Object.freeze(new Set([
  'call.begin',
  'call.end',
  'closeAgentTabs',
  'disposeEphemerals',
  'listTabs',
  'ping',
  'setActiveTab',
]));

export const INPUT_COMMANDS = Object.freeze(new Set([
  'Input.dispatchDragEvent',
  'Input.dispatchKeyEvent',
  'Input.dispatchMouseEvent',
  'Input.dispatchTouchEvent',
  'Input.dispatchWheelEvent',
  'Input.insertText',
]));

const ALLOWED_CHILD_TARGET_TYPES = Object.freeze(new Set([
  'iframe', 'worker', 'service_worker', 'shared_worker',
]));

const DOWNLOAD_BEHAVIORS = Object.freeze(new Set([
  'default', 'allow', 'allowAndName', 'deny',
]));

export function isHostPage(address) {
  if (typeof address !== 'string') return false;
  try {
    const u = new URL(address);
    return u.protocol === 'hostlet:' && u.host === 'app';
  } catch {
    return false;
  }
}

export function isWebUrl(address) {
  if (typeof address !== 'string') return false;
  try {
    const protocol = new URL(address).protocol;
    return protocol === 'http:' || protocol === 'https:';
  } catch {
    return false;
  }
}

export function isAllowedPageUrl(address) {
  if (address === '' || address === 'about:blank') return true;
  return isWebUrl(address);
}

export function isAllowedSubresourceUrl(address) {
  if (typeof address !== 'string' || !address) return false;
  try {
    const protocol = new URL(address).protocol;
    return protocol === 'http:' || protocol === 'https:' || protocol === 'about:'
      || protocol === 'data:' || protocol === 'blob:' || protocol === 'ws:' || protocol === 'wss:';
  } catch {
    return false;
  }
}

export function isAllowedChildTarget(targetInfo) {
  if (!targetInfo || typeof targetInfo !== 'object') return false;
  if (!ALLOWED_CHILD_TARGET_TYPES.has(targetInfo.type)) return false;
  const url = typeof targetInfo.url === 'string' ? targetInfo.url : '';
  if (!url) return true;
  return isAllowedSubresourceUrl(url);
}

/**
 * Resolve the private socket / Windows named pipe path for the desktop browser bridge.
 * On POSIX, falls back to a short 0o700 tmpdir path when `<userData>/run/browser.sock`
 * would exceed 99 UTF-8 bytes (macOS sockaddr_un.sun_path limit is 104 bytes).
 */
export function resolveBrowserSocketPath(userDataDir, { platform = process.platform, tmp = tmpdir(), randomHex } = {}) {
  if (platform === 'win32') {
    const hex = randomHex ?? randomBytes(16).toString('hex');
    if (typeof hex !== 'string' || !/^[0-9a-f]{32}$/i.test(hex)) {
      throw new Error('Windows browser pipe requires 32 hex chars');
    }
    return `\\\\.\\pipe\\hostlet-browser-${hex.toLowerCase()}`;
  }
  if (typeof userDataDir !== 'string' || !userDataDir) {
    throw new Error('userDataDir is required on POSIX');
  }
  const preferred = join(userDataDir, 'run', 'browser.sock');
  if (Buffer.byteLength(preferred, 'utf8') < MAX_UNIX_SOCKET_BYTES) return preferred;
  const hash8 = createHash('sha256').update(userDataDir).digest('hex').slice(0, 8);
  const fallback = join(tmp, `hl-${hash8}`, 'b.sock');
  if (Buffer.byteLength(fallback, 'utf8') < MAX_UNIX_SOCKET_BYTES) return fallback;
  return join('/tmp', `hl-${hash8}`, 'b.sock');
}

const realpath = (p) => (typeof realpathSync.native === 'function' ? realpathSync.native(p) : realpathSync(p));

/**
 * Resolve a filesystem path to its canonical form, walking up to the deepest existing ancestor
 * when the leaf does not yet exist so symlinks anywhere on the existing prefix are resolved.
 */
export function canonicalPath(rawPath) {
  if (typeof rawPath !== 'string' || !rawPath || rawPath.includes('\0')) {
    throw new Error('Invalid filesystem path');
  }
  const resolved = resolve(rawPath);
  const tail = [];
  let cursor = resolved;
  while (true) {
    try {
      const base = realpath(cursor);
      return tail.length ? join(base, ...tail.reverse()) : base;
    } catch (error) {
      if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') throw error;
      const parent = dirname(cursor);
      if (parent === cursor) return resolved;
      tail.push(basename(cursor));
      cursor = parent;
    }
  }
}

export function insideFileRoot(targetPath, rootPath, { platform = process.platform } = {}) {
  const canonTarget = canonicalPath(targetPath);
  const canonRoot = canonicalPath(rootPath);
  const fold = platform === 'win32' || platform === 'darwin';
  const r = fold ? canonRoot.toLowerCase() : canonRoot;
  const t = fold ? canonTarget.toLowerCase() : canonTarget;
  const rel = relative(r, t);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !rel.startsWith('../') && !isAbsolute(rel));
}

export function validatePathsInRoots(paths, roots, { platform = process.platform } = {}) {
  if (!Array.isArray(roots) || roots.length === 0) {
    return { ok: false, error: 'File operation requires an active call lease with authorized roots' };
  }
  const canonRoots = [];
  for (const root of roots) {
    if (typeof root !== 'string' || !root || root.includes('\0')) {
      return { ok: false, error: 'Invalid authorized root path' };
    }
    let canonRoot;
    try {
      canonRoot = canonicalPath(root);
      if (!statSync(canonRoot).isDirectory()) {
        return { ok: false, error: `Authorized root is not a directory: ${root}` };
      }
    } catch {
      return { ok: false, error: `Authorized root does not exist: ${root}` };
    }
    canonRoots.push(canonRoot);
  }
  if (!Array.isArray(paths)) {
    return { ok: false, error: 'Expected an array of file paths' };
  }
  const checked = [];
  for (const raw of paths) {
    if (typeof raw !== 'string' || !raw || raw.includes('\0')) {
      return { ok: false, error: 'Invalid file path in command parameters' };
    }
    let canonTarget;
    try {
      canonTarget = canonicalPath(raw);
    } catch (error) {
      return { ok: false, error: `Cannot resolve file path: ${error instanceof Error ? error.message : String(error)}` };
    }
    const allowed = canonRoots.some((root) => insideFileRoot(canonTarget, root, { platform }));
    if (!allowed) {
      return { ok: false, error: `File path is outside authorized topic roots: ${raw}` };
    }
    checked.push(canonTarget);
  }
  return { ok: true, paths: checked };
}

export function sanitizeDownloadFilename(suggested) {
  const raw = typeof suggested === 'string' ? suggested : '';
  const leaf = raw.replace(/\\/g, '/').split('/').pop() ?? '';
  let clean = leaf
    .replace(/[\x00-\x1f\x7f]/g, '')
    .replace(/[<>:"|?*]/g, '_')
    .trim()
    .replace(/^\.+|\.+$/g, '');
  if (!clean || clean === '.' || clean === '..') clean = 'download';
  if (clean.length > 180) {
    const ext = extname(clean).slice(0, 24);
    const stem = clean.slice(0, 180 - ext.length) || 'download';
    clean = `${stem}${ext}`;
  }
  return clean;
}

/**
 * Compute a safe destination inside `<roots[0]>/tmp/browser/` for an unambiguously attributed
 * Agent download, ensuring no symlink or filename traversal can escape `roots[0]`.
 */
export function resolveAgentDownloadPath(roots, suggestedFilename, { exists = existsSync, platform = process.platform } = {}) {
  const rootCheck = validatePathsInRoots([], roots, { platform });
  if (!rootCheck.ok) return rootCheck;
  const topicRoot = canonicalPath(roots[0]);
  const dir = join(topicRoot, 'tmp', 'browser');
  const dirCheck = validatePathsInRoots([dir], [topicRoot], { platform });
  if (!dirCheck.ok) return { ok: false, error: 'Download directory resolves outside topic root' };
  const safeName = sanitizeDownloadFilename(suggestedFilename);
  const ext = extname(safeName);
  const stem = ext ? safeName.slice(0, -ext.length) : safeName;
  let candidate = join(dir, safeName);
  for (let i = 1; exists(candidate) && i < 10_000; i++) {
    candidate = join(dir, `${stem}-${i}${ext}`);
  }
  const finalCheck = validatePathsInRoots([candidate], [topicRoot], { platform });
  if (!finalCheck.ok) return { ok: false, error: 'Download destination resolves outside topic root' };
  return { ok: true, dir: dirCheck.paths[0], path: finalCheck.paths[0] };
}

function mapSameSiteToCdp(sameSite) {
  if (sameSite === 'strict') return 'Strict';
  if (sameSite === 'lax') return 'Lax';
  if (sameSite === 'no_restriction') return 'None';
  return undefined;
}

function mapSameSiteToElectron(sameSite) {
  if (sameSite === 'Strict') return 'strict';
  if (sameSite === 'Lax') return 'lax';
  if (sameSite === 'None') return 'no_restriction';
  return undefined;
}

export function electronCookieToCdp(cookie) {
  const sameSite = mapSameSiteToCdp(cookie.sameSite);
  return {
    name: cookie.name,
    value: cookie.value,
    domain: cookie.domain,
    path: cookie.path || '/',
    expires: cookie.session ? -1 : (cookie.expirationDate ?? -1),
    size: Buffer.byteLength(String(cookie.name) + String(cookie.value)),
    httpOnly: !!cookie.httpOnly,
    secure: !!cookie.secure,
    session: !!cookie.session,
    ...(sameSite ? { sameSite } : {}),
    priority: 'Medium',
    sameParty: false,
    sourceScheme: cookie.secure ? 'Secure' : 'NonSecure',
  };
}

export function cdpCookieToElectron(cookie) {
  if (!cookie || typeof cookie !== 'object' || typeof cookie.name !== 'string') {
    throw new Error('Invalid cookie object');
  }
  let url = typeof cookie.url === 'string' && cookie.url ? cookie.url : '';
  if (!url) {
    const domain = typeof cookie.domain === 'string' ? cookie.domain.replace(/^\./, '') : '';
    if (!domain) throw new Error('Cookie requires url or domain');
    const scheme = cookie.secure ? 'https' : 'http';
    const path = typeof cookie.path === 'string' && cookie.path.startsWith('/') ? cookie.path : '/';
    url = `${scheme}://${domain}${path}`;
  }
  if (!isWebUrl(url)) {
    throw new Error(`Blocked cookie URL scheme: ${url}`);
  }
  const sameSite = mapSameSiteToElectron(cookie.sameSite);
  const details = {
    url,
    name: cookie.name,
    value: typeof cookie.value === 'string' ? cookie.value : '',
  };
  if (typeof cookie.domain === 'string' && cookie.domain) details.domain = cookie.domain;
  if (typeof cookie.path === 'string' && cookie.path) details.path = cookie.path;
  if (typeof cookie.secure === 'boolean') details.secure = cookie.secure;
  if (typeof cookie.httpOnly === 'boolean') details.httpOnly = cookie.httpOnly;
  if (sameSite) details.sameSite = sameSite;
  if (typeof cookie.expires === 'number' && cookie.expires > 0) details.expirationDate = cookie.expires;
  return details;
}

export function validateRootCommand(method, params = {}, { activeRoots = null, platform = process.platform } = {}) {
  if (typeof method !== 'string' || !ROOT_COMMAND_ALLOWLIST.has(method)) {
    return { ok: false, error: `Disallowed root CDP command: ${String(method)}` };
  }
  if (method === 'Target.createTarget') {
    const url = params?.url ?? 'about:blank';
    if (typeof url !== 'string' || !isAllowedPageUrl(url)) {
      return { ok: false, error: `Blocked URL scheme in Target.createTarget: ${String(url)}` };
    }
  }
  if (method === 'Browser.setDownloadBehavior') {
    const behavior = params?.behavior ?? 'default';
    if (!DOWNLOAD_BEHAVIORS.has(behavior)) {
      return { ok: false, error: `Unsupported download behavior: ${String(behavior)}` };
    }
    if (params?.downloadPath !== undefined && params?.downloadPath !== '') {
      const checked = validatePathsInRoots([params.downloadPath], activeRoots, { platform });
      if (!checked.ok) return checked;
    }
  }
  if (method === 'Storage.setCookies') {
    if (!Array.isArray(params?.cookies)) {
      return { ok: false, error: 'Storage.setCookies requires a cookies array' };
    }
    try {
      for (const c of params.cookies) cdpCookieToElectron(c);
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }
  return { ok: true };
}

export function validateTabCommand(method, params = {}, {
  activeRoots = null,
  isMainTabSession = true,
  isRegisteredChildSession = () => false,
  platform = process.platform,
} = {}) {
  if (typeof method !== 'string' || !TAB_COMMAND_ALLOWLIST.has(method)) {
    return { ok: false, error: `Disallowed tab CDP command: ${String(method)}` };
  }
  if (method === 'Page.navigate') {
    if (typeof params?.url !== 'string' || !isAllowedPageUrl(params.url)) {
      return { ok: false, error: `Blocked URL scheme in Page.navigate: ${String(params?.url)}` };
    }
  }
  if (method === 'Page.setDownloadBehavior') {
    const behavior = params?.behavior ?? 'default';
    if (!DOWNLOAD_BEHAVIORS.has(behavior)) {
      return { ok: false, error: `Unsupported download behavior: ${String(behavior)}` };
    }
    if (params?.downloadPath !== undefined && params?.downloadPath !== '') {
      const checked = validatePathsInRoots([params.downloadPath], activeRoots, { platform });
      if (!checked.ok) return checked;
    }
  }
  if (method === 'DOM.setFileInputFiles') {
    if (!Array.isArray(params?.files)) {
      return { ok: false, error: 'DOM.setFileInputFiles requires a files array' };
    }
    if (params.files.length > 0) {
      const checked = validatePathsInRoots(params.files, activeRoots, { platform });
      if (!checked.ok) return checked;
    }
  }
  if (method === 'Fetch.continueRequest') {
    if (params?.url !== undefined && (typeof params.url !== 'string' || !isAllowedSubresourceUrl(params.url))) {
      return { ok: false, error: `Blocked URL scheme in Fetch.continueRequest: ${String(params?.url)}` };
    }
  }
  if (method === 'Target.setAutoAttach') {
    if (params?.flatten !== true) {
      return { ok: false, error: 'Tab Target.setAutoAttach requires flatten: true' };
    }
  }
  if (method === 'Target.getTargetInfo') {
    if (!isMainTabSession && !params?.targetId) {
      return { ok: false, error: 'Child session Target.getTargetInfo requires registered target' };
    }
  }
  if (method === 'Target.detachFromTarget') {
    if (typeof params?.sessionId !== 'string' || !isRegisteredChildSession(params.sessionId)) {
      return { ok: false, error: `Unknown child session in Target.detachFromTarget: ${String(params?.sessionId)}` };
    }
  }
  return { ok: true };
}
