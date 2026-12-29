// Electron-backed built-in browser tab pool for the Hostlet desktop shell.
// Sole owner of the WebContentsView -> { tabId, partition, target, session, topicId, origin, adoptedByHuman }
// registry, hidden parkWindow, persist:browser & ephemeral-* session security, popups and downloads.
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import {
  isAllowedPageUrl,
  isAllowedSubresourceUrl,
  isWebUrl,
  PERSIST_BROWSER_PARTITION,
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
  zh = false,
  onDownloadTelemetry,
  onStateChange,
  onFocusTopicTab,
}) {
  let bridge = null;
  let parkWindow = null;
  let standaloneTabId = null;
  let dockedTabId = null;
  let dockedBounds = null;
  let dockOpSeq = 0;
  let activeConsoleTopicId = null;
  let stateRevision = 0;
  let stateTimer = null;
  let stateImmediatePending = false;
  let lastAgentActivityTs = 0;

  function nextAgentActivityTs() {
    lastAgentActivityTs = Math.max(Date.now(), lastAgentActivityTs + 1);
    return lastAgentActivityTs;
  }

  let nextTabId = 1;
  let nextSessionId = 1;

  /** tabId -> entry (ONLY shell-registered built-in browser views/popups; NEVER mainWindow). */
  const entries = new Map();
  /** tabId -> { window, toolbar, toolbarView, handingOff } for standalone / popped-out BaseWindows. */
  const detachedWindows = new Map();
  /** WebContents -> tabId */
  const wcToTabId = new WeakMap();
  /** browserContextId ('ephemeral-...') -> { partition, topicId, ownerId, session } */
  const ephemerals = new Map();
  /** Sessions already wired with SITE_PERMISSIONS + webRequest + will-download. */
  const wiredSessions = new WeakSet();
  /** Last active Agent tab per topic (consumed by Step 3 workbench focus tracking). */
  const activeAgentTabs = new Map();

  function safeUrl(wc) {
    try { return wc.isDestroyed() ? '' : String(wc.getURL?.() ?? ''); }
    catch { return ''; }
  }

  function safeTitle(wc) {
    try { return wc.isDestroyed() ? '' : String(wc.getTitle?.() ?? ''); }
    catch { return ''; }
  }

  function serializeTab(entry) {
    const wc = entry.wc;
    return {
      tabId: entry.tabId,
      topicId: entry.topicId ?? null,
      url: safeUrl(wc),
      title: safeTitle(wc),
      loading: Boolean(!wc.isDestroyed() && wc.isLoading?.()),
      canGoBack: Boolean(!wc.isDestroyed() && wc.navigationHistory?.canGoBack?.()),
      canGoForward: Boolean(!wc.isDestroyed() && wc.navigationHistory?.canGoForward?.()),
      origin: entry.origin,
      adoptedByHuman: Boolean(entry.adoptedByHuman),
      ephemeral: Boolean(entry.ephemeral),
      mode: entry.mode,
      isPopup: Boolean(entry.popupWin),
      popupOf: entry.popupOf ?? null,
      popupVisible: Boolean(entry.popupWin && !entry.popupWin.isDestroyed() && entry.popupWin.isVisible?.()),
      devToolsOpen: Boolean(entry.devToolsOpen),
      activeAgent: Boolean(entry.topicId && activeAgentTabs.get(entry.topicId) === entry.tabId),
      lastAgentActivityAt: entry.lastAgentActivityAt || 0,
    };
  }

  function getStateSnapshot() {
    const tabs = [];
    for (const entry of entries.values()) {
      if ((!entry.view && !entry.popupWin) || entry.wc.isDestroyed()) continue;
      tabs.push(serializeTab(entry));
    }
    return {
      revision: stateRevision,
      dockedTabId,
      activeAgentTabs: Object.fromEntries(activeAgentTabs),
      tabs,
    };
  }

  function flushState() {
    if (stateTimer) {
      clearTimeout(stateTimer);
      stateTimer = null;
    }
    stateImmediatePending = false;
    stateRevision++;
    onStateChange?.(getStateSnapshot());
  }

  function emitState(immediate = false) {
    if (!onStateChange) return;
    if (immediate) {
      if (stateTimer) {
        clearTimeout(stateTimer);
        stateTimer = null;
      }
      if (stateImmediatePending) return;
      stateImmediatePending = true;
      queueMicrotask(() => {
        if (!stateImmediatePending) return;
        flushState();
      });
      return;
    }
    if (stateImmediatePending || stateTimer) return;
    stateTimer = setTimeout(flushState, 24);
    stateTimer.unref?.();
  }

  function pushDetachedToolbarState(tabId) {
    const rec = detachedWindows.get(tabId);
    const entry = entries.get(tabId);
    if (!rec || !entry || rec.toolbar.isDestroyed() || entry.wc.isDestroyed()) return;
    const contents = entry.wc;
    rec.toolbar.send('browser:state', {
      url: safeUrl(contents),
      title: safeTitle(contents),
      loading: Boolean(contents.isLoading?.()),
      back: Boolean(contents.navigationHistory?.canGoBack?.()),
      forward: Boolean(contents.navigationHistory?.canGoForward?.()),
      hasTopic: Boolean(entry.topicId),
      canDock: Boolean(entry.topicId || activeConsoleTopicId),
      devToolsOpen: Boolean(entry.devToolsOpen),
      ephemeral: Boolean(entry.ephemeral),
      zh: Boolean(zh),
    });
  }

  function refreshAllDetachedToolbars() {
    for (const tabId of detachedWindows.keys()) pushDetachedToolbarState(tabId);
  }

  function closeDetachedWindowOnly(tabId) {
    const rec = detachedWindows.get(tabId);
    if (!rec) return false;
    rec.handingOff = true;
    detachedWindows.delete(tabId);
    if (standaloneTabId === tabId) standaloneTabId = null;
    const entry = entries.get(tabId);
    if (entry?.view && !rec.window.isDestroyed()) {
      try { rec.window.contentView.removeChildView(entry.view); } catch {}
      if (entry.containerWindow === rec.window) entry.containerWindow = null;
    }
    if (!rec.toolbar.isDestroyed()) {
      try { rec.toolbar.close(); } catch {}
    }
    if (!rec.window.isDestroyed()) {
      try { rec.window.close(); } catch {}
    }
    return true;
  }

  function normalizeBounds(bounds, hostWindow) {
    const content = hostWindow?.getContentBounds?.() ?? { width: 1280, height: 800 };
    const maxW = Math.max(0, Math.round(Number(content.width) || 0));
    const maxH = Math.max(0, Math.round(Number(content.height) || 0));
    const rawX = Number(bounds?.x);
    const rawY = Number(bounds?.y);
    const rawW = Number(bounds?.width);
    const rawH = Number(bounds?.height);
    if (![rawX, rawY, rawW, rawH].every(Number.isFinite)) return null;
    const x = Math.max(0, Math.min(maxW, Math.round(rawX)));
    const y = Math.max(0, Math.min(maxH, Math.round(rawY)));
    const width = Math.max(0, Math.min(maxW - x, Math.round(rawW)));
    const height = Math.max(0, Math.min(maxH - y, Math.round(rawH)));
    return { x, y, width, height };
  }

  function normalizeUserUrl(raw) {
    const text = String(raw ?? '').trim();
    if (!text) return null;
    if (text === 'about:blank') return 'about:blank';
    let candidate = text;
    if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(candidate)) {
      const local = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:[/?#]|$)/i.test(candidate);
      candidate = (local ? 'http://' : 'https://') + candidate;
    }
    return isWebUrl(candidate) ? candidate : null;
  }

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
      if (isAllowedSubresourceUrl(details.url)) return callback({});
      // Electron's detached DevTools frontend shares the inspected tab's session and loads bundled devtools:// assets
      // from an internal remote/devtools WebContents (never registered in wcToTabId). Registered page tabs and
      // WebContents-less background requests remain strictly blocked from devtools://.
      const reqType = details.webContents?.getType?.();
      const isDevToolsFrontend =
        typeof details.url === 'string'
        && (details.url.startsWith('devtools://devtools/') || details.url.startsWith('devtools://theme/'))
        && Boolean(details.webContents)
        && !wcToTabId.has(details.webContents)
        && (reqType === 'remote' || reqType === 'devtools');
      callback(isDevToolsFrontend ? {} : { cancel: true });
    });

    targetSession.on('will-download', (_event, item, webContents) => {
      const tabId = wcToTabId.get(webContents);
      const entry = tabId != null ? entries.get(tabId) : null;
      const decision = bridge?.evaluateDownloadPolicy(entry) ?? { action: 'user-confirmation', reason: 'no-bridge' };
      const telemetry = {
        tabId: entry?.tabId ?? null,
        topicId: entry?.topicId ?? null,
        filename: item.getFilename(),
        action: decision.action === 'deny' ? 'denied' : 'user-confirmation',
        reason: decision.reason,
      };
      onDownloadTelemetry?.(telemetry);
      bridge?.recordDownloadTelemetry(telemetry);
      // Never auto-write ordinary page downloads into a topic folder without reliable per-download attribution.
      // In headless smoke mode cancel so no OS Save dialog hangs CI; in desktop mode leave savePath unset for OS confirmation.
      if (decision.action === 'deny' || smoke) {
        item.cancel();
      }
    });

    return targetSession;
  }

  // Always secure persist:browser upfront so any human or Agent view starts protected.
  const persistSession = wireBrowserSession(session.fromPartition(PERSIST_BROWSER_PARTITION));

  function detachEntry(entry) {
    entry.attachGeneration = (entry.attachGeneration ?? 0) + 1;
    entry.attachPromise = null;
    if (!entry.sessionId) return;
    const sid = entry.sessionId;
    const tid = entry.targetInfo?.targetId ?? null;
    entry.sessionId = null;
    entry.childSessions.clear();
    bridge?.onTabDetached(entry, sid, tid);
  }

  function detachTopicDebuggers(topicId) {
    if (!topicId) return;
    for (const entry of entries.values()) {
      if (entry.topicId !== topicId || entry.wc.isDestroyed()) continue;
      entry.attachGeneration = (entry.attachGeneration ?? 0) + 1;
      entry.attachPromise = null;
      if (entry.wc.debugger.isAttached()) {
        try { entry.wc.debugger.detach(); } catch {}
      }
      detachEntry(entry);
    }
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
    if (dockedTabId === entry.tabId) {
      dockedTabId = null;
      dockedBounds = null;
    }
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
      const wasAdopted = entry.adoptedByHuman;
      // Ephemeral (isolatedContext: true) tabs are NEVER adopted for persistent retention.
      if (!entry.ephemeral) entry.adoptedByHuman = true;
      if (entry.adoptedByHuman !== wasAdopted) emitState();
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
        lastAgentActivityAt: entry.origin === 'agent' ? nextAgentActivityTs() : 0,
        devToolsOpen: false,
        debuggerWired: false,
        attachPromise: null,
        attachGeneration: 0,
      };
      entries.set(popupEntry.tabId, popupEntry);
      wireWebContents(popupEntry);
      emitState(true);
      if (popupEntry.topicId && bridge?.hasAutoAttachForTopic?.(popupEntry.topicId)) {
        void attachTab(popupEntry).catch(() => {});
      }
    });

    if (entry.view || entry.popupWin) {
      const onNavEvent = () => {
        if (entry.view) pushDetachedToolbarState(entry.tabId);
        emitState();
      };
      for (const evt of ['did-navigate', 'did-navigate-in-page', 'page-title-updated', 'did-start-loading', 'did-stop-loading']) {
        wc.on(evt, onNavEvent);
      }
      wc.on('devtools-opened', () => {
        entry.devToolsOpen = true;
        if (entry.view) pushDetachedToolbarState(entry.tabId);
        emitState(true);
      });
      wc.on('devtools-closed', () => {
        entry.devToolsOpen = false;
        if (entry.view) pushDetachedToolbarState(entry.tabId);
        emitState(true);
      });
    }
    if (entry.popupWin) {
      entry.popupWin.on?.('show', () => emitState(true));
      entry.popupWin.on?.('hide', () => emitState(true));
    }

    wc.once('destroyed', () => {
      detachEntry(entry);
      if (dockedTabId === entry.tabId) {
        dockedTabId = null;
        dockedBounds = null;
      }
      if (entry.topicId && activeAgentTabs.get(entry.topicId) === entry.tabId) {
        activeAgentTabs.delete(entry.topicId);
      }
      entries.delete(entry.tabId);
      if (standaloneTabId === entry.tabId) standaloneTabId = null;
      if (detachedWindows.has(entry.tabId)) closeDetachedWindowOnly(entry.tabId);
      emitState(true);
    });
  }

  async function attachTab(entry) {
    if (!entry || entry.wc.isDestroyed()) throw new Error('Tab is destroyed');
    if (entry.sessionId && entry.targetInfo) return entry;
    if (entry.attachPromise) return entry.attachPromise;

    const gen = (entry.attachGeneration ?? 0) + 1;
    entry.attachGeneration = gen;
    const stillValid = () => entry.attachGeneration === gen && !entry.wc.isDestroyed() && entries.has(entry.tabId);

    const pending = (async () => {
      const { wc } = entry;
      if (!entry.debuggerWired) {
        entry.debuggerWired = true;
        wc.debugger.on('message', (_event, method, params, childSessionId) => {
          bridge?.onTabEvent(entry, method, params, childSessionId);
        });
        wc.debugger.on('detach', () => {
          detachEntry(entry);
        });
      }
      if (!wc.debugger.isAttached()) {
        wc.debugger.attach('1.3');
      }
      // Keeps parked / tray-hidden tabs responsive to Playwright click()/hover() without OS focus stealing.
      await wc.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
      if (!stillValid() || !wc.debugger.isAttached()) throw new Error('Tab detached during attach');
      const infoRes = await wc.debugger.sendCommand('Target.getTargetInfo');
      if (!stillValid() || !wc.debugger.isAttached()) throw new Error('Tab detached during attach');
      entry.targetInfo = {
        ...infoRes.targetInfo,
        type: 'page',
        ...(entry.browserContextId ? { browserContextId: entry.browserContextId } : {}),
      };
      entry.sessionId = `hl-tab-${nextSessionId++}`;
      bridge?.onTabAttached(entry);
      return entry;
    })();

    entry.attachPromise = pending;
    try {
      return await pending;
    } finally {
      if (entry.attachPromise === pending) entry.attachPromise = null;
    }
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
      lastAgentActivityAt: origin === 'agent' ? nextAgentActivityTs() : 0,
      devToolsOpen: false,
      debuggerWired: false,
      attachPromise: null,
      attachGeneration: 0,
    };
    entries.set(entry.tabId, entry);
    wireWebContents(entry);

    if (mode === 'parked') parkEntry(entry);
    // Always call loadURL (even for about:blank) so Electron 45 initializes a renderer/frame tree immediately.
    void entry.wc.loadURL(url || 'about:blank').catch(() => {});
    if (origin === 'agent' && topicId) activeAgentTabs.set(topicId, entry.tabId);
    emitState(true);
    return entry;
  }

  function closeTab(entry) {
    if (!entry) return;
    if (detachedWindows.has(entry.tabId)) closeDetachedWindowOnly(entry.tabId);
    removeFromContainer(entry);
    if (dockedTabId === entry.tabId) {
      dockedTabId = null;
      dockedBounds = null;
    }
    if (entry.topicId && activeAgentTabs.get(entry.topicId) === entry.tabId) {
      activeAgentTabs.delete(entry.topicId);
    }
    detachEntry(entry);
    entries.delete(entry.tabId);
    if (entry.popupWin && !entry.popupWin.isDestroyed()) {
      entry.popupWin.destroy();
    } else if (!entry.wc.isDestroyed()) {
      try { if (entry.wc.debugger.isAttached()) entry.wc.debugger.detach(); } catch {}
      entry.wc.close();
    }
    emitState(true);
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

  function attachEntryToDetachedWindow(entry) {
    if (!entry?.view || entry.wc.isDestroyed()) return null;
    const existing = detachedWindows.get(entry.tabId);
    if (existing && !existing.window.isDestroyed()) {
      if (!smoke) {
        existing.window.show();
        existing.window.focus();
      }
      return existing;
    }
    if (dockedTabId === entry.tabId) {
      dockedTabId = null;
      dockedBounds = null;
    }
    removeFromContainer(entry);
    const isWin = process.platform === 'win32';
    const win = new BaseWindow({
      width: 1280,
      height: 860,
      title: safeTitle(entry.wc) || 'Hostlet',
      show: !smoke,
      ...(smoke && isWin ? { x: 0, y: 0, skipTaskbar: true, focusable: false, opacity: 0 } : {}),
    });
    const toolbarView = new WebContentsView({
      webPreferences: {
        preload: join(here, 'browser', 'toolbar-preload.cjs'),
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
      },
    });
    const rec = { window: win, toolbar: toolbarView.webContents, toolbarView, handingOff: false };
    detachedWindows.set(entry.tabId, rec);
    win.contentView.addChildView(toolbarView);
    win.contentView.addChildView(entry.view);
    entry.containerWindow = win;
    entry.mode = 'window';
    const BAR = 44;
    const layout = () => {
      if (win.isDestroyed()) return;
      const { width, height } = win.getContentBounds();
      toolbarView.setBounds({ x: 0, y: 0, width, height: BAR });
      entry.view.setBounds({ x: 0, y: BAR, width, height: Math.max(0, height - BAR) });
    };
    layout();
    win.on('resize', layout);
    toolbarView.webContents.on('did-finish-load', () => pushDetachedToolbarState(entry.tabId));
    win.on('closed', () => {
      const current = detachedWindows.get(entry.tabId);
      if (current === rec) detachedWindows.delete(entry.tabId);
      if (standaloneTabId === entry.tabId && !rec.handingOff) standaloneTabId = null;
      if (!toolbarView.webContents.isDestroyed()) {
        try { toolbarView.webContents.close(); } catch {}
      }
      if (!rec.handingOff) {
        closeTab(entry);
      }
    });
    void toolbarView.webContents.loadFile(join(here, 'browser', 'toolbar.html'));
    if (smoke && isWin) {
      win.setIgnoreMouseEvents?.(true);
      win.showInactive?.();
    } else if (!smoke) {
      win.show();
      win.focus();
    }
    emitState(true);
    return rec;
  }

  /**
   * Standalone non-topic built-in browser window (opened from non-topic pages like Settings/Kanban).
   * Registered with topicId: null so it is strictly invisible to all Agents until explicitly moved into a topic.
   */
  function openStandaloneView(address) {
    const targetUrl = normalizeUserUrl(address);
    if (!targetUrl) return null;
    const existingEntry = standaloneTabId != null ? entries.get(standaloneTabId) : null;
    const existingRec = existingEntry ? detachedWindows.get(existingEntry.tabId) : null;
    if (existingEntry && existingRec && !existingRec.window.isDestroyed() && !existingEntry.wc.isDestroyed()) {
      existingEntry.lastHumanInputAt = Date.now();
      void existingEntry.wc.loadURL(targetUrl).catch(() => {});
      if (!smoke) {
        existingRec.window.show();
        existingRec.window.focus();
      }
      emitState();
      return { ok: true, tabId: existingEntry.tabId, mode: 'window' };
    }
    const entry = createTab({ url: targetUrl, topicId: null, origin: 'human', mode: 'window' });
    standaloneTabId = entry.tabId;
    attachEntryToDetachedWindow(entry);
    return { ok: true, tabId: entry.tabId, mode: 'window' };
  }

  function popOutTab(tabId) {
    const entry = entries.get(Number(tabId));
    if (!entry || entry.wc.isDestroyed()) return { ok: false, error: 'Unknown tab' };
    if (entry.popupWin) {
      if (entry.popupWin.isDestroyed()) return { ok: false, error: 'Popup closed' };
      markHumanInteraction(entry.tabId);
      if (!smoke) {
        entry.popupWin.show?.();
        entry.popupWin.focus?.();
      }
      emitState(true);
      return { ok: true, tabId: entry.tabId, mode: 'popup', visible: Boolean(entry.popupWin.isVisible?.() ?? !smoke) };
    }
    if (!entry.view) return { ok: false, error: 'Unknown tab' };
    dockOpSeq++;
    markHumanInteraction(entry.tabId);
    attachEntryToDetachedWindow(entry);
    pushDetachedToolbarState(entry.tabId);
    return { ok: true, tabId: entry.tabId, mode: 'window' };
  }

  function dockBackTab(tabId, targetTopicId) {
    const entry = entries.get(Number(tabId));
    if (!entry?.view || entry.wc.isDestroyed()) return { ok: false, error: 'Unknown tab' };
    const nextTopic = typeof targetTopicId === 'string' && targetTopicId ? targetTopicId : null;
    if (!entry.topicId && nextTopic) {
      entry.topicId = nextTopic;
      if (!entry.ephemeral) entry.adoptedByHuman = true;
      if (bridge?.hasAutoAttachForTopic?.(entry.topicId)) {
        void attachTab(entry).catch(() => {});
      }
    }
    if (!entry.topicId) return { ok: false, error: 'No target topic' };
    closeDetachedWindowOnly(entry.tabId);
    parkEntry(entry);
    flushState();
    onFocusTopicTab?.({ topicId: entry.topicId, tabId: entry.tabId });
    return { ok: true, tabId: entry.tabId, topicId: entry.topicId, mode: 'parked' };
  }

  function openTab({ url = 'about:blank', topicId = null } = {}) {
    const targetUrl = normalizeUserUrl(url);
    if (!targetUrl) return { ok: false, error: 'Blocked or invalid URL' };
    const normalizedTopic = typeof topicId === 'string' && topicId ? topicId : null;
    if (!normalizedTopic) return openStandaloneView(targetUrl);
    const entry = createTab({ url: targetUrl, topicId: normalizedTopic, origin: 'human', mode: 'parked' });
    if (bridge?.hasAutoAttachForTopic?.(normalizedTopic)) {
      void attachTab(entry).catch(() => {});
    }
    return { ok: true, tabId: entry.tabId, topicId: normalizedTopic, mode: 'parked' };
  }

  function navigateTab(tabId, rawUrl) {
    const entry = entries.get(Number(tabId));
    if (!entry || entry.wc.isDestroyed()) return { ok: false, error: 'Unknown tab' };
    const targetUrl = normalizeUserUrl(rawUrl);
    if (!targetUrl) return { ok: false, error: 'Blocked or invalid URL' };
    markHumanInteraction(entry.tabId);
    void entry.wc.loadURL(targetUrl).catch(() => {});
    return { ok: true, tabId: entry.tabId, url: targetUrl };
  }

  function goBackTab(tabId) {
    const entry = entries.get(Number(tabId));
    if (!entry || entry.wc.isDestroyed()) return { ok: false };
    markHumanInteraction(entry.tabId);
    entry.wc.navigationHistory?.goBack?.();
    return { ok: true };
  }

  function goForwardTab(tabId) {
    const entry = entries.get(Number(tabId));
    if (!entry || entry.wc.isDestroyed()) return { ok: false };
    markHumanInteraction(entry.tabId);
    entry.wc.navigationHistory?.goForward?.();
    return { ok: true };
  }

  function reloadTab(tabId) {
    const entry = entries.get(Number(tabId));
    if (!entry || entry.wc.isDestroyed()) return { ok: false };
    markHumanInteraction(entry.tabId);
    if (entry.wc.isLoading?.()) entry.wc.stop?.();
    else entry.wc.reload?.();
    return { ok: true };
  }

  function openInNormalTab(tabId) {
    const entry = entries.get(Number(tabId));
    if (!entry || entry.wc.isDestroyed()) return { ok: false, error: 'Unknown tab' };
    const currentUrl = safeUrl(entry.wc);
    const url = isWebUrl(currentUrl) ? currentUrl : 'about:blank';
    const created = createTab({ url, topicId: entry.topicId ?? null, origin: 'human', mode: 'parked' });
    if (created.topicId && bridge?.hasAutoAttachForTopic?.(created.topicId)) {
      void attachTab(created).catch(() => {});
    }
    return { ok: true, tabId: created.tabId, topicId: created.topicId, mode: 'parked' };
  }

  function toggleDevTools(tabId) {
    const entry = entries.get(Number(tabId));
    if (!entry || entry.wc.isDestroyed()) return { ok: false };
    if (entry.wc.isDevToolsOpened?.()) {
      entry.wc.closeDevTools?.();
      entry.devToolsOpen = false;
    } else {
      entry.wc.openDevTools?.({ mode: 'detach' });
      entry.devToolsOpen = true;
    }
    pushDetachedToolbarState(entry.tabId);
    emitState(true);
    return { ok: true, open: entry.devToolsOpen };
  }

  function openTabExternal(tabId) {
    const entry = entries.get(Number(tabId));
    if (!entry || entry.wc.isDestroyed()) return { ok: false };
    const url = safeUrl(entry.wc);
    if (!isWebUrl(url)) return { ok: false };
    void shell.openExternal(url);
    return { ok: true };
  }

  function dockTab(tabId, hostWindow, bounds) {
    const entry = entries.get(Number(tabId));
    if (!entry?.view || entry.wc.isDestroyed() || !hostWindow || hostWindow.isDestroyed()) {
      return { ok: false, error: 'Cannot dock tab' };
    }
    if (!entry.topicId) {
      return { ok: false, error: 'Cannot dock non-topic tab without adopting into a topic' };
    }
    if (entry.mode === 'window') {
      return { ok: false, error: 'Tab is popped out in a standalone window' };
    }
    const clamped = normalizeBounds(bounds, hostWindow);
    if (!clamped) return { ok: false, error: 'Invalid bounds' };
    dockOpSeq++;
    if (dockedTabId != null && dockedTabId !== entry.tabId) {
      const prev = entries.get(dockedTabId);
      if (prev && prev.mode === 'docked') parkEntry(prev);
    }
    if (entry.containerWindow !== hostWindow) {
      removeFromContainer(entry);
      hostWindow.contentView.addChildView(entry.view);
      entry.containerWindow = hostWindow;
    }
    entry.view.setBounds(clamped);
    const changed = entry.mode !== 'docked' || dockedTabId !== entry.tabId;
    entry.mode = 'docked';
    dockedTabId = entry.tabId;
    dockedBounds = clamped;
    if (changed) emitState(true);
    return { ok: true, tabId: entry.tabId, bounds: clamped };
  }

  function setDockedBounds(tabId, hostWindow, bounds) {
    const entry = entries.get(Number(tabId));
    if (!entry?.view || entry.wc.isDestroyed() || !hostWindow || hostWindow.isDestroyed()) {
      return { ok: false };
    }
    if (dockedTabId !== entry.tabId || entry.containerWindow !== hostWindow || entry.mode !== 'docked') {
      return dockTab(entry.tabId, hostWindow, bounds);
    }
    const clamped = normalizeBounds(bounds, hostWindow);
    if (!clamped) return { ok: false };
    if (
      dockedBounds
      && dockedBounds.x === clamped.x
      && dockedBounds.y === clamped.y
      && dockedBounds.width === clamped.width
      && dockedBounds.height === clamped.height
    ) {
      return { ok: true, tabId: entry.tabId, bounds: clamped };
    }
    entry.view.setBounds(clamped);
    dockedBounds = clamped;
    return { ok: true, tabId: entry.tabId, bounds: clamped };
  }

  function parkDockedTab(tabId = null) {
    dockOpSeq++;
    const targetId = tabId != null ? Number(tabId) : dockedTabId;
    if (targetId == null) return { ok: true, parked: false };
    const entry = entries.get(targetId);
    if (!entry || entry.mode !== 'docked') return { ok: true, parked: false };
    parkEntry(entry);
    emitState(true);
    return { ok: true, parked: true, tabId: targetId };
  }

  async function freezeDockedTab(tabId = null) {
    const targetId = tabId != null ? Number(tabId) : dockedTabId;
    const target = targetId != null ? entries.get(targetId) : null;
    if (!target || target.mode !== 'docked' || target.wc.isDestroyed()) {
      return { ok: true, image: null };
    }
    const mySeq = ++dockOpSeq;
    let image = null;
    try {
      if (typeof target.wc.capturePage === 'function') {
        const img = await Promise.race([
          target.wc.capturePage(),
          new Promise((resolve) => setTimeout(() => resolve(null), 250)),
        ]);
        if (img && (typeof img.isEmpty !== 'function' || !img.isEmpty())) {
          const dataUrl = img.toDataURL?.();
          if (typeof dataUrl === 'string' && dataUrl.startsWith('data:image/')) image = dataUrl;
        }
      }
    } catch {
      image = null;
    }
    if (dockOpSeq !== mySeq) {
      return { ok: true, tabId: target.tabId, image: null, superseded: true };
    }
    if (!target.wc.isDestroyed() && target.mode === 'docked') {
      parkEntry(target);
      emitState(true);
    }
    return { ok: true, tabId: target.tabId, image };
  }

  function recordAgentActivity(entry, { activate = false } = {}) {
    if (!entry || !entry.topicId || entry.wc.isDestroyed()) return;
    const prevActive = activeAgentTabs.get(entry.topicId);
    entry.lastAgentActivityAt = nextAgentActivityTs();
    if (activate) activeAgentTabs.set(entry.topicId, entry.tabId);
    const activeChanged = activate && prevActive !== entry.tabId;
    emitState(activeChanged);
  }

  function setActiveConsoleTopic(topicId) {
    const next = typeof topicId === 'string' && topicId ? topicId : null;
    if (next === activeConsoleTopicId) return { ok: true, topicId: next };
    activeConsoleTopicId = next;
    refreshAllDetachedToolbars();
    return { ok: true, topicId: next };
  }

  function handleToolbarCommand(sender, command, value) {
    let targetTabId = null;
    for (const [tabId, rec] of detachedWindows.entries()) {
      if (rec.toolbar === sender) {
        targetTabId = tabId;
        break;
      }
    }
    if (targetTabId == null) return;
    const entry = entries.get(targetTabId);
    if (!entry || entry.wc.isDestroyed()) return;
    if (command === 'back') goBackTab(targetTabId);
    else if (command === 'forward') goForwardTab(targetTabId);
    else if (command === 'reload') reloadTab(targetTabId);
    else if (command === 'go') navigateTab(targetTabId, value);
    else if (command === 'external') openTabExternal(targetTabId);
    else if (command === 'devtools') toggleDevTools(targetTabId);
    else if (command === 'dock') dockBackTab(targetTabId, entry.topicId || activeConsoleTopicId);
  }

  function getStandaloneRefs() {
    const entry = standaloneTabId != null ? entries.get(standaloneTabId) : null;
    const rec = entry ? detachedWindows.get(entry.tabId) : null;
    return { window: rec?.window ?? null, page: entry?.wc ?? null, toolbar: rec?.toolbar ?? null };
  }

  function markHumanInteraction(tabId) {
    const entry = entries.get(Number(tabId));
    if (!entry) return false;
    entry.lastHumanInputAt = Date.now();
    const wasAdopted = entry.adoptedByHuman;
    if (!entry.ephemeral) entry.adoptedByHuman = true;
    if (entry.adoptedByHuman !== wasAdopted) emitState();
    return true;
  }

  function attachViewToHostWindow(tabId, hostWindow, bounds = { x: 0, y: 0, width: 1280, height: 800 }, mode = 'docked') {
    if (mode === 'docked') return dockTab(tabId, hostWindow, bounds).ok;
    const entry = entries.get(Number(tabId));
    if (!entry?.view || !hostWindow || hostWindow.isDestroyed()) return false;
    removeFromContainer(entry);
    hostWindow.contentView.addChildView(entry.view);
    entry.containerWindow = hostWindow;
    entry.view.setBounds(bounds);
    entry.mode = mode;
    emitState(true);
    return true;
  }

  function parkTab(tabId) {
    const entry = entries.get(Number(tabId));
    if (!entry?.view) return false;
    parkEntry(entry);
    emitState(true);
    return true;
  }

  function dispose() {
    if (stateTimer) {
      clearTimeout(stateTimer);
      stateTimer = null;
    }
    stateImmediatePending = false;
    for (const ctxId of [...ephemerals.keys()]) disposeSingleEphemeral(ctxId);
    for (const tabId of [...detachedWindows.keys()]) closeDetachedWindowOnly(tabId);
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
    detachTopicDebuggers,
    createTab,
    closeTab,
    closeAgentTabsForTopic,
    activateTab(entry) {
      if (entry?.topicId) recordAgentActivity(entry, { activate: true });
    },
    recordAgentActivity,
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
    setActiveAgentTab(topicId, tabId) {
      if (tabId == null) activeAgentTabs.delete(topicId);
      else activeAgentTabs.set(topicId, tabId);
      emitState(true);
    },
    getActiveAgentTab(topicId) {
      return activeAgentTabs.get(topicId) ?? null;
    },
    getStateSnapshot,
    setActiveConsoleTopic,
    openStandaloneView,
    openTab,
    navigateTab,
    goBackTab,
    goForwardTab,
    reloadTab,
    popOutTab,
    dockBackTab,
    openInNormalTab,
    toggleDevTools,
    openTabExternal,
    dockTab,
    setDockedBounds,
    parkDockedTab,
    freezeDockedTab,
    handleToolbarCommand,
    getStandaloneRefs,
    markHumanInteraction,
    attachViewToHostWindow,
    parkTab,
    getEntry(tabId) { return entries.get(Number(tabId)) ?? null; },
    dispose,
  };
}
