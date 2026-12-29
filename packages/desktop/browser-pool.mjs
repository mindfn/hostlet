// Electron-backed built-in browser tab pool for the Hostlet desktop shell.
// Sole owner of the WebContentsView -> { tabId, partition, target, session, topicId, origin, adoptedByHuman }
// registry, hidden parkWindow, persist:browser & ephemeral-* session security, popups and downloads.
import { randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  isAllowedPageUrl,
  isAllowedSubresourceUrl,
  isWebUrl,
  PERSIST_BROWSER_PARTITION,
  resolveAgentDownloadPath,
  SITE_PERMISSIONS,
} from './cdp-policy.mjs';

export function limitSessionPermissions(targetSession, allowed, { fromHost = false, isHostPage } = {}) {
  const may = (permission, origin) => allowed.has(permission) && (!fromHost || !!isHostPage?.(origin ?? ''));
  targetSession.setPermissionRequestHandler((_contents, permission, done, details) => done(may(permission, details.requestingUrl)));
  targetSession.setPermissionCheckHandler((_contents, permission, origin) => may(permission, origin));
  targetSession.setDevicePermissionHandler(() => false);
}

export function createBrowserPool({
  BaseWindow,
  WebContentsView,
  session,
  shell,
  here,
  smoke = false,
  onDownloadTelemetry,
}) {
  let bridge = null;
  let parkWindow = null;
  let standaloneWindow = null;
  let standaloneToolbar = null;
  let standaloneTabId = null;

  let nextTabId = 1;
  let nextSessionId = 1;
  let nextDownloadId = 1;

  /** tabId -> entry (ONLY shell-registered built-in browser views/popups; NEVER mainWindow). */
  const entries = new Map();
  /** WebContents -> tabId */
  const wcToTabId = new WeakMap();
  /** browserContextId ('ephemeral-...') -> { partition, topicId, ownerId, session } */
  const ephemerals = new Map();
  /** Sessions already wired with SITE_PERMISSIONS + webRequest + will-download. */
  const wiredSessions = new WeakSet();
  /** Active Agent-attributed downloads: guid -> { topicId, item } */
  const activeDownloads = new Map();
  /** Last active Agent tab per topic (consumed by Step 3 workbench focus tracking). */
  const activeAgentTabs = new Map();

  function ensureParkWindow() {
    if (parkWindow && !parkWindow.isDestroyed()) return parkWindow;
    const isWin = process.platform === 'win32';
    // On Windows, Chromium suspends Viz compositor frames (stalling Page.captureScreenshot) on an unshown HWND.
    // Keep the Windows park window 100% invisible, click-through, non-focusable and taskbar-hidden while active.
    parkWindow = new BaseWindow({
      width: 1280,
      height: 800,
      show: false,
      ...(isWin ? {
        x: 0,
        y: 0,
        frame: false,
        skipTaskbar: true,
        focusable: false,
        resizable: false,
        minimizable: false,
        maximizable: false,
        hasShadow: false,
        opacity: 0,
      } : {}),
    });
    if (isWin) {
      parkWindow.setIgnoreMouseEvents?.(true);
      parkWindow.showInactive?.();
    }
    parkWindow.on('closed', () => { parkWindow = null; });
    return parkWindow;
  }

  function wireBrowserSession(targetSession) {
    if (wiredSessions.has(targetSession)) return targetSession;
    wiredSessions.add(targetSession);

    limitSessionPermissions(targetSession, SITE_PERMISSIONS);

    targetSession.webRequest.onBeforeRequest((details, callback) => {
      if (isAllowedSubresourceUrl(details.url)) callback({});
      else callback({ cancel: true });
    });

    targetSession.on('will-download', (_event, item, webContents) => {
      const tabId = wcToTabId.get(webContents);
      const entry = tabId != null ? entries.get(tabId) : null;
      const downloadInfo = {
        url: item.getURL?.() ?? '',
        urlChain: typeof item.getURLChain === 'function' ? item.getURLChain() : [],
        hasUserGesture: typeof item.hasUserGesture === 'function' ? !!item.hasUserGesture() : false,
      };
      const attribution = bridge?.resolveDownloadAttribution(entry, downloadInfo) ?? { attributed: false, reason: 'no-bridge' };

      if (!attribution.attributed) {
        const telemetry = {
          tabId: entry?.tabId ?? null,
          topicId: entry?.topicId ?? null,
          filename: item.getFilename(),
          action: attribution.deny ? 'denied' : 'user-confirmation',
          reason: attribution.reason,
        };
        onDownloadTelemetry?.(telemetry);
        bridge?.recordDownloadTelemetry(telemetry);
        if (attribution.deny || smoke) {
          // Never auto-write into a topic folder; in headless smoke mode cancel so no OS dialog hangs CI.
          item.cancel();
        }
        return;
      }

      const dest = resolveAgentDownloadPath(attribution.roots, item.getFilename());
      if (!dest.ok) {
        const telemetry = {
          tabId: entry.tabId,
          topicId: entry.topicId,
          filename: item.getFilename(),
          action: 'denied',
          reason: dest.error,
        };
        onDownloadTelemetry?.(telemetry);
        bridge?.recordDownloadTelemetry(telemetry);
        item.cancel();
        return;
      }

      mkdirSync(dest.dir, { recursive: true, mode: 0o700 });
      try { chmodSync(dest.dir, 0o700); } catch {}
      item.setSavePath(dest.path);

      const guid = `hl-dl-${nextDownloadId++}`;
      activeDownloads.set(guid, { topicId: entry.topicId, item });
      const telemetry = {
        tabId: entry.tabId,
        topicId: entry.topicId,
        filename: item.getFilename(),
        savePath: dest.path,
        action: 'agent-saved',
        callId: attribution.callId,
      };
      onDownloadTelemetry?.(telemetry);
      bridge?.recordDownloadTelemetry(telemetry);

      bridge?.onDownloadEvent(entry.topicId, 'Browser.downloadWillBegin', {
        frameId: entry.targetInfo?.targetId ?? '',
        guid,
        url: item.getURL(),
        suggestedFilename: item.getFilename(),
      });

      item.on('updated', (_e, state) => {
        bridge?.onDownloadEvent(entry.topicId, 'Browser.downloadProgress', {
          guid,
          totalBytes: item.getTotalBytes(),
          receivedBytes: item.getReceivedBytes(),
          state: state === 'interrupted' ? 'canceled' : 'inProgress',
        });
      });

      item.once('done', (_e, state) => {
        activeDownloads.delete(guid);
        bridge?.onDownloadEvent(entry.topicId, 'Browser.downloadProgress', {
          guid,
          totalBytes: item.getTotalBytes(),
          receivedBytes: item.getReceivedBytes(),
          state: state === 'completed' ? 'completed' : 'canceled',
        });
      });
    });

    return targetSession;
  }

  // Always secure persist:browser upfront so any human or Agent view starts protected.
  const persistSession = wireBrowserSession(session.fromPartition(PERSIST_BROWSER_PARTITION));

  function detachEntry(entry) {
    if (!entry.sessionId) return;
    const sid = entry.sessionId;
    const tid = entry.targetInfo?.targetId ?? null;
    entry.sessionId = null;
    entry.childSessions.clear();
    bridge?.onTabDetached(entry, sid, tid);
  }

  function removeFromContainer(entry) {
    if (!entry.view) return;
    if (entry.containerWindow && !entry.containerWindow.isDestroyed()) {
      try { entry.containerWindow.contentView.removeChildView(entry.view); } catch {}
    }
    entry.containerWindow = null;
    if (parkWindow && !parkWindow.isDestroyed()) {
      try { parkWindow.contentView.removeChildView(entry.view); } catch {}
    }
  }

  function parkEntry(entry) {
    if (!entry.view) return;
    const park = ensureParkWindow();
    removeFromContainer(entry);
    park.contentView.addChildView(entry.view);
    entry.containerWindow = park;
    entry.view.setBounds({ x: 0, y: 0, width: 1280, height: 800 });
    entry.mode = 'parked';
  }

  function wireWebContents(entry) {
    const { wc } = entry;
    wcToTabId.set(wc, entry.tabId);

    wc.on('will-navigate', (event, url) => {
      if (!isAllowedPageUrl(url)) event.preventDefault();
    });

    wc.on('will-redirect', (event, url) => {
      if (!isAllowedPageUrl(url)) event.preventDefault();
    });

    const consumeExpectedCdpInput = (kind, coords) => {
      const pending = entry.pendingCdpInputs;
      if (!pending || pending.length === 0) return false;
      for (let i = 0; i < pending.length; i++) {
        const tok = pending[i];
        if (tok.kind !== kind) continue;
        if (kind === 'mouseDown' && coords && Number.isFinite(coords.x) && Number.isFinite(coords.y)
            && Number.isFinite(tok.x) && Number.isFinite(tok.y)) {
          if (Math.abs(coords.x - tok.x) > 2 || Math.abs(coords.y - tok.y) > 2) continue;
        }
        pending.splice(i, 1);
        return true;
      }
      return false;
    };

    const noteHumanInput = () => {
      if (entry.mode === 'parked') return;
      entry.lastHumanInputAt = Date.now();
      // Ephemeral (isolatedContext: true) tabs are NEVER adopted for persistent retention.
      if (!entry.ephemeral) entry.adoptedByHuman = true;
    };

    // Electron delivers keyboard events on `before-input-event` and mouse events on `before-mouse-event`.
    // Match exact single-use CDP tokens instead of blindly dropping all concurrent inputs while a CDP call is in flight.
    wc.on('before-mouse-event', (_event, mouse) => {
      if (mouse?.type !== 'mouseDown') return;
      if (entry.mode === 'parked') return;
      if (consumeExpectedCdpInput('mouseDown', mouse)) return;
      noteHumanInput();
    });

    wc.on('before-input-event', (_event, input) => {
      if (input?.type !== 'keyDown') return;
      if (entry.mode === 'parked') return;
      if (consumeExpectedCdpInput('keyDown')) return;
      noteHumanInput();
    });

    wc.setWindowOpenHandler(({ url }) => {
      if (!isAllowedPageUrl(url)) return { action: 'deny' };
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          show: !smoke && entry.mode !== 'parked',
          width: 1024,
          height: 768,
          webPreferences: {
            partition: entry.partition,
            contextIsolation: true,
            sandbox: true,
            nodeIntegration: false,
            backgroundThrottling: false,
          },
        },
      };
    });

    wc.on('did-create-window', (childWin) => {
      const childWc = childWin.webContents;
      const popupEntry = {
        tabId: nextTabId++,
        view: null,
        wc: childWc,
        popupWin: childWin,
        partition: entry.partition,
        browserContextId: entry.browserContextId,
        ephemeral: entry.ephemeral,
        targetInfo: null,
        sessionId: null,
        childSessions: new Map(),
        topicId: entry.topicId,
        origin: entry.origin,
        adoptedByHuman: entry.ephemeral ? false : entry.adoptedByHuman,
        popupOf: entry.tabId,
        mode: 'popup',
        containerWindow: null,
        pendingCdpInputs: [],
        lastHumanInputAt: 0,
        lastAgentNavigation: null,
        lastAgentGestureAction: null,
        debuggerWired: false,
      };
      entries.set(popupEntry.tabId, popupEntry);
      wireWebContents(popupEntry);
      if (popupEntry.topicId && bridge?.hasAutoAttachForTopic?.(popupEntry.topicId)) {
        void attachTab(popupEntry).catch(() => {});
      }
    });

    wc.once('destroyed', () => {
      detachEntry(entry);
      entries.delete(entry.tabId);
      if (standaloneTabId === entry.tabId) standaloneTabId = null;
    });
  }

  async function attachTab(entry) {
    if (!entry || entry.wc.isDestroyed()) throw new Error('Tab is destroyed');
    if (entry.sessionId && entry.targetInfo) return entry;
    const { wc } = entry;
    if (!wc.debugger.isAttached()) {
      wc.debugger.attach('1.3');
    }
    // Keeps parked / tray-hidden tabs responsive to Playwright click()/hover() without OS focus stealing.
    await wc.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
    const infoRes = await wc.debugger.sendCommand('Target.getTargetInfo');
    entry.targetInfo = {
      ...infoRes.targetInfo,
      type: 'page',
      ...(entry.browserContextId ? { browserContextId: entry.browserContextId } : {}),
    };
    entry.sessionId = `hl-tab-${nextSessionId++}`;

    if (!entry.debuggerWired) {
      entry.debuggerWired = true;
      wc.debugger.on('message', (_event, method, params, childSessionId) => {
        bridge?.onTabEvent(entry, method, params, childSessionId);
      });
      wc.debugger.on('detach', () => {
        detachEntry(entry);
      });
    }

    bridge?.onTabAttached(entry);
    return entry;
  }

  function createTab({
    url = 'about:blank',
    topicId = null,
    browserContextId = null,
    origin = 'agent',
    mode = 'parked',
  } = {}) {
    if (!isAllowedPageUrl(url)) throw new Error(`Blocked URL scheme: ${url}`);
    let partition = PERSIST_BROWSER_PARTITION;
    let ephemeral = false;
    if (browserContextId) {
      const ctx = ephemerals.get(browserContextId);
      if (!ctx || (topicId && ctx.topicId !== topicId)) {
        throw new Error(`Unknown browserContextId: ${browserContextId}`);
      }
      partition = ctx.partition;
      ephemeral = true;
    }

    const view = new WebContentsView({
      webPreferences: {
        partition,
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        backgroundThrottling: false,
      },
    });
    const entry = {
      tabId: nextTabId++,
      view,
      wc: view.webContents,
      popupWin: null,
      partition,
      browserContextId: ephemeral ? browserContextId : null,
      ephemeral,
      targetInfo: null,
      sessionId: null,
      childSessions: new Map(),
      topicId,
      origin,
      adoptedByHuman: !ephemeral && origin === 'human',
      popupOf: null,
      mode,
      containerWindow: null,
      pendingCdpInputs: [],
      lastHumanInputAt: 0,
      lastAgentNavigation: null,
      lastAgentGestureAction: null,
      debuggerWired: false,
    };
    entries.set(entry.tabId, entry);
    wireWebContents(entry);

    if (mode === 'parked') parkEntry(entry);
    // Always call loadURL (even for about:blank) so Electron 45 initializes a renderer/frame tree immediately.
    void entry.wc.loadURL(url || 'about:blank').catch(() => {});
    return entry;
  }

  function closeTab(entry) {
    if (!entry) return;
    removeFromContainer(entry);
    detachEntry(entry);
    entries.delete(entry.tabId);
    if (entry.popupWin && !entry.popupWin.isDestroyed()) {
      entry.popupWin.destroy();
    } else if (!entry.wc.isDestroyed()) {
      try { if (entry.wc.debugger.isAttached()) entry.wc.debugger.detach(); } catch {}
      entry.wc.close();
    }
  }

  function closeAgentTabsForTopic(topicId) {
    let closed = 0;
    let kept = 0;
    for (const entry of [...entries.values()]) {
      if (entry.topicId !== topicId) continue;
      if (entry.ephemeral || (entry.origin === 'agent' && !entry.adoptedByHuman)) {
        closeTab(entry);
        closed++;
      } else {
        kept++;
      }
    }
    const disposedEphemerals = disposeEphemeralsForTopic(topicId);
    return { closed, kept, disposedEphemerals };
  }

  function createEphemeralContext(topicId, ownerId) {
    if (!topicId) throw new Error('Ephemeral context requires topicId');
    const id = `ephemeral-${randomBytes(8).toString('hex')}`;
    const targetSession = wireBrowserSession(session.fromPartition(id));
    ephemerals.set(id, { partition: id, topicId, ownerId, session: targetSession });
    return { browserContextId: id };
  }

  function disposeSingleEphemeral(ctxId) {
    const ctx = ephemerals.get(ctxId);
    if (!ctx) return false;
    ephemerals.delete(ctxId);
    for (const entry of [...entries.values()]) {
      if (entry.browserContextId === ctxId) closeTab(entry);
    }
    void ctx.session.clearStorageData().catch(() => {});
    void ctx.session.clearCache().catch(() => {});
    return true;
  }

  function disposeEphemeralContext(ctxId, topicId) {
    const ctx = ephemerals.get(ctxId);
    if (!ctx || ctx.topicId !== topicId) return false;
    return disposeSingleEphemeral(ctxId);
  }

  function disposeEphemeralsForTopic(topicId) {
    let count = 0;
    for (const [ctxId, ctx] of [...ephemerals.entries()]) {
      if (ctx.topicId === topicId && disposeSingleEphemeral(ctxId)) count++;
    }
    return count;
  }

  function disposeEphemeralsByOwner(ownerId) {
    let count = 0;
    for (const [ctxId, ctx] of [...ephemerals.entries()]) {
      if (ctx.ownerId === ownerId && disposeSingleEphemeral(ctxId)) count++;
    }
    return count;
  }

  function listEphemeralContexts(topicId) {
    const ids = [];
    for (const [ctxId, ctx] of ephemerals) {
      if (ctx.topicId === topicId) ids.push(ctxId);
    }
    return ids;
  }

  function resolvePartitionForContext(browserContextId, topicId) {
    if (!browserContextId) return PERSIST_BROWSER_PARTITION;
    const ctx = ephemerals.get(browserContextId);
    if (!ctx || ctx.topicId !== topicId) {
      throw new Error(`Unknown browserContextId for topic: ${String(browserContextId)}`);
    }
    return ctx.partition;
  }

  function sessionForPartition(partition) {
    if (partition === PERSIST_BROWSER_PARTITION) return persistSession;
    const ctx = ephemerals.get(partition);
    if (!ctx) throw new Error(`Unknown partition: ${String(partition)}`);
    return ctx.session;
  }

  /**
   * Standalone human built-in browser window (preserved cleanly until Step 3 embeds into ws.preview).
   * Registered with topicId: null so it is strictly invisible to all Agents.
   */
  function openStandaloneView(address) {
    if (!isWebUrl(address)) return;
    if (!standaloneWindow || standaloneWindow.isDestroyed()) {
      const isWin = process.platform === 'win32';
      standaloneWindow = new BaseWindow({
        width: 1280,
        height: 860,
        title: 'Hostlet',
        show: !smoke,
        ...(smoke && isWin ? { x: 0, y: 0, skipTaskbar: true, focusable: false, opacity: 0 } : {}),
      });
      const toolbar = new WebContentsView({
        webPreferences: {
          preload: join(here, 'browser', 'toolbar-preload.cjs'),
          contextIsolation: true,
          sandbox: true,
          nodeIntegration: false,
        },
      });
      const entry = createTab({ url: 'about:blank', topicId: null, origin: 'human', mode: 'window' });
      standaloneTabId = entry.tabId;
      standaloneToolbar = toolbar.webContents;
      standaloneWindow.contentView.addChildView(toolbar);
      standaloneWindow.contentView.addChildView(entry.view);
      entry.containerWindow = standaloneWindow;
      const BAR = 44;
      const layout = () => {
        if (!standaloneWindow || standaloneWindow.isDestroyed()) return;
        const { width, height } = standaloneWindow.getContentBounds();
        toolbar.setBounds({ x: 0, y: 0, width, height: BAR });
        entry.view.setBounds({ x: 0, y: BAR, width, height: Math.max(0, height - BAR) });
      };
      layout();
      standaloneWindow.on('resize', layout);
      const contents = entry.wc;
      const pushState = () => {
        if (toolbar.webContents.isDestroyed() || contents.isDestroyed()) return;
        toolbar.webContents.send('browser:state', {
          url: contents.getURL(),
          title: contents.getTitle(),
          loading: contents.isLoading(),
          back: contents.navigationHistory.canGoBack(),
          forward: contents.navigationHistory.canGoForward(),
        });
      };
      for (const evt of ['did-navigate', 'did-navigate-in-page', 'page-title-updated', 'did-start-loading', 'did-stop-loading']) {
        contents.on(evt, pushState);
      }
      standaloneWindow.on('closed', () => {
        if (!toolbar.webContents.isDestroyed()) toolbar.webContents.close();
        closeTab(entry);
        standaloneWindow = null;
        standaloneToolbar = null;
        standaloneTabId = null;
      });
      void toolbar.webContents.loadFile(join(here, 'browser', 'toolbar.html'));
      void contents.loadURL(address);
      if (smoke && isWin) {
        standaloneWindow.setIgnoreMouseEvents?.(true);
        standaloneWindow.showInactive?.();
      }
    } else {
      const entry = standaloneTabId != null ? entries.get(standaloneTabId) : null;
      if (entry && !entry.wc.isDestroyed()) {
        entry.lastHumanInputAt = Date.now();
        void entry.wc.loadURL(address);
      }
    }
    if (!smoke) {
      standaloneWindow.show();
      standaloneWindow.focus();
    }
  }

  function handleToolbarCommand(sender, command, value) {
    if (!standaloneToolbar || sender !== standaloneToolbar) return;
    const entry = standaloneTabId != null ? entries.get(standaloneTabId) : null;
    if (!entry || entry.wc.isDestroyed()) return;
    const contents = entry.wc;
    entry.lastHumanInputAt = Date.now();
    if (command === 'back') contents.navigationHistory.goBack();
    else if (command === 'forward') contents.navigationHistory.goForward();
    else if (command === 'reload') {
      if (contents.isLoading()) contents.stop();
      else contents.reload();
    } else if (command === 'go') {
      const text = String(value ?? '').trim();
      const address = /^[a-z]+:\/\//i.test(text) ? text : `https://${text}`;
      if (isWebUrl(address)) void contents.loadURL(address);
    } else if (command === 'external' && isWebUrl(contents.getURL())) {
      void shell.openExternal(contents.getURL());
    }
  }

  function getStandaloneRefs() {
    const entry = standaloneTabId != null ? entries.get(standaloneTabId) : null;
    return { window: standaloneWindow, page: entry?.wc ?? null, toolbar: standaloneToolbar };
  }

  function markHumanInteraction(tabId) {
    const entry = entries.get(tabId);
    if (!entry) return false;
    entry.lastHumanInputAt = Date.now();
    if (!entry.ephemeral) entry.adoptedByHuman = true;
    return true;
  }

  function attachViewToHostWindow(tabId, hostWindow, bounds = { x: 0, y: 0, width: 1280, height: 800 }, mode = 'docked') {
    const entry = entries.get(tabId);
    if (!entry?.view || !hostWindow || hostWindow.isDestroyed()) return false;
    removeFromContainer(entry);
    hostWindow.contentView.addChildView(entry.view);
    entry.containerWindow = hostWindow;
    entry.view.setBounds(bounds);
    entry.mode = mode;
    return true;
  }

  function parkTab(tabId) {
    const entry = entries.get(tabId);
    if (!entry?.view) return false;
    parkEntry(entry);
    return true;
  }

  function dispose() {
    for (const ctxId of [...ephemerals.keys()]) disposeSingleEphemeral(ctxId);
    if (standaloneWindow && !standaloneWindow.isDestroyed()) standaloneWindow.close();
    for (const entry of [...entries.values()]) closeTab(entry);
    if (parkWindow && !parkWindow.isDestroyed()) parkWindow.destroy();
    parkWindow = null;
  }

  return {
    setBridge(nextBridge) { bridge = nextBridge; },
    getVersion() {
      return {
        protocolVersion: '1.3',
        product: `Chrome/${process.versions.chrome}`,
        revision: 'hostlet-desktop',
        userAgent: persistSession.getUserAgent(),
        jsVersion: process.versions.v8,
      };
    },
    listTabsForTopic(topicId) {
      const list = [];
      for (const entry of entries.values()) {
        if (entry.topicId === topicId && !entry.wc.isDestroyed()) list.push(entry);
      }
      return list;
    },
    getTabByTargetIdForTopic(targetId, topicId) {
      if (typeof targetId !== 'string' || !targetId) return null;
      for (const entry of entries.values()) {
        if (entry.topicId === topicId && entry.targetInfo?.targetId === targetId && !entry.wc.isDestroyed()) {
          return entry;
        }
      }
      return null;
    },
    getTabBySessionIdForTopic(sessionId, topicId) {
      if (typeof sessionId !== 'string' || !sessionId) return null;
      for (const entry of entries.values()) {
        if (entry.topicId !== topicId || entry.wc.isDestroyed()) continue;
        if (entry.sessionId === sessionId) return { entry, childSessionId: undefined };
        if (entry.childSessions.has(sessionId)) return { entry, childSessionId: sessionId };
      }
      return null;
    },
    attachTab,
    createTab,
    closeTab,
    closeAgentTabsForTopic,
    activateTab(entry) {
      if (entry?.topicId) activeAgentTabs.set(entry.topicId, entry.tabId);
    },
    createEphemeralContext,
    disposeEphemeralContext,
    disposeEphemeralsForTopic,
    disposeEphemeralsByOwner,
    listEphemeralContexts,
    resolvePartitionForContext,
    async getCookies(partition) {
      return await sessionForPartition(partition).cookies.get({});
    },
    async setCookies(partition, cookies) {
      const target = sessionForPartition(partition);
      for (const cookie of cookies) await target.cookies.set(cookie);
    },
    async clearCookies(partition) {
      await sessionForPartition(partition).clearStorageData({ storages: ['cookies'] });
    },
    async sendTabCommand(entry, method, params, childSessionId) {
      if (!entry || entry.wc.isDestroyed()) throw new Error('Tab is destroyed');
      let token = null;
      if (method === 'Input.dispatchMouseEvent' && params?.type === 'mousePressed') {
        token = { kind: 'mouseDown', x: Math.round(Number(params.x)), y: Math.round(Number(params.y)) };
      } else if (method === 'Input.dispatchKeyEvent' && (params?.type === 'keyDown' || params?.type === 'rawKeyDown')) {
        token = { kind: 'keyDown' };
      }
      if (token) entry.pendingCdpInputs.push(token);
      try {
        return await entry.wc.debugger.sendCommand(method, params || {}, childSessionId);
      } finally {
        if (token) {
          const idx = entry.pendingCdpInputs.indexOf(token);
          if (idx !== -1) entry.pendingCdpInputs.splice(idx, 1);
        }
      }
    },
    cancelDownload(guid, topicId) {
      const active = activeDownloads.get(guid);
      if (!active || active.topicId !== topicId) return false;
      active.item.cancel();
      return true;
    },
    setActiveAgentTab(topicId, tabId) {
      if (tabId == null) activeAgentTabs.delete(topicId);
      else activeAgentTabs.set(topicId, tabId);
    },
    getActiveAgentTab(topicId) {
      return activeAgentTabs.get(topicId) ?? null;
    },
    openStandaloneView,
    handleToolbarCommand,
    getStandaloneRefs,
    markHumanInteraction,
    attachViewToHostWindow,
    parkTab,
    getEntry(tabId) { return entries.get(tabId) ?? null; },
    dispose,
  };
}
