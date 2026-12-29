// Private-socket / named-pipe NDJSON server for the Hostlet desktop built-in browser bridge.
// Enforces constant-time 32B key auth, per-connection topicId binding, per-call file-root leases,
// exact per-method / per-event allowlists, partition-scoped cookie routing and fail-closed download policy.
import { timingSafeEqual } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, rmSync, statSync } from 'node:fs';
import { connect, createServer } from 'node:net';
import { dirname } from 'node:path';
import {
  cdpCookieToElectron,
  CONTROL_OP_ALLOWLIST,
  electronCookieToCdp,
  isAllowedChildTarget,
  ROOT_EVENT_ALLOWLIST,
  TAB_EVENT_ALLOWLIST,
  validateRootCommand,
  validateTabCommand,
} from './cdp-policy.mjs';

const MAX_LINE_BYTES = 64 * 1024 * 1024;
const AUTH_TIMEOUT_MS = 5_000;
const DEFAULT_CALL_LEASE_TTL_MS = 6 * 60_000;

function keyMatches(candidate, expected) {
  if (typeof candidate !== 'string' || typeof expected !== 'string') return false;
  const a = Buffer.from(candidate, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length || b.length === 0) return false;
  return timingSafeEqual(a, b);
}

function socketAnswers(path) {
  return new Promise((resolve) => {
    const probe = connect(path);
    probe.once('connect', () => { probe.destroy(); resolve(true); });
    probe.once('error', () => resolve(false));
  });
}

async function prepareEndpoint(socketPath, platform) {
  if (platform === 'win32') return;
  const dir = dirname(socketPath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  let st = null;
  try { st = lstatSync(socketPath); } catch (error) { if (error?.code !== 'ENOENT') throw error; }
  if (st) {
    if (!st.isSocket()) {
      throw new Error(`${socketPath} exists and is not a socket`);
    }
    if (await socketAnswers(socketPath)) {
      throw new Error(`another desktop browser bridge is still listening on ${socketPath}`);
    }
    rmSync(socketPath, { force: true });
  }
}

export function createCdpBridge({
  pool,
  key,
  socketPath,
  platform = process.platform,
  callLeaseTtlMs = DEFAULT_CALL_LEASE_TTL_MS,
  onDownloadTelemetry,
} = {}) {
  if (!pool) throw new Error('createCdpBridge requires pool');
  if (typeof key !== 'string' || key.length < 16) throw new Error('createCdpBridge requires a strong key');
  if (typeof socketPath !== 'string' || !socketPath) throw new Error('createCdpBridge requires socketPath');

  let server = null;
  let ownsSocketPath = false;
  let ownedSocketIno = null;
  let nextConnId = 1;
  const connections = new Map(); // connId -> state (owns state.callLeases)
  /** Per-topic download deny flags set via Browser/Page.setDownloadBehavior */
  const downloadDeniedTopics = new Set();

  function send(state, payload) {
    if (!state || state.closed || state.socket.destroyed) return;
    state.socket.write(`${JSON.stringify(payload)}\n`);
  }

  function revokeLeaseOnConn(state, callId) {
    const lease = state?.callLeases?.get(callId);
    if (!lease) return false;
    clearTimeout(lease.timer);
    state.callLeases.delete(callId);
    return true;
  }

  function revokeAllLeasesOnConn(state) {
    if (!state?.callLeases) return;
    for (const callId of [...state.callLeases.keys()]) revokeLeaseOnConn(state, callId);
  }

  function matchingLeasesOnConn(state, tabId = null) {
    if (!state?.topicId || !state.callLeases) return [];
    const own = [];
    for (const lease of state.callLeases.values()) {
      if (lease.topicId !== state.topicId) continue;
      if (tabId != null && lease.tabId != null && lease.tabId !== tabId) continue;
      own.push(lease);
    }
    return own;
  }

  /** File operations on a CDP connection may ONLY use a single unambiguous lease owned by that same connection. */
  function getActiveRootsForCommand(state, entry = null) {
    const own = matchingLeasesOnConn(state, entry?.tabId ?? null);
    if (own.length !== 1) return null;
    return own[0].roots;
  }

  /**
   * Step 1 fail-closed download policy: Electron's `will-download` does not link a download item
   * to a specific CDP command, so ordinary page-triggered downloads always stay on OS save
   * confirmation instead of auto-writing into a topic directory (unless explicitly denied).
   */
  function evaluateDownloadPolicy(entry) {
    if (entry?.topicId && downloadDeniedTopics.has(entry.topicId)) {
      return { action: 'deny', reason: 'download-denied' };
    }
    return { action: 'user-confirmation', reason: 'no-reliable-attribution' };
  }

  function sendAttachedToConn(state, entry) {
    if (!state || state.closed || state.role !== 'cdp' || !state.autoAttach) return;
    if (!entry?.sessionId || !entry.targetInfo || entry.topicId !== state.topicId) return;
    if (state.attachedSessions.has(entry.sessionId)) return;
    state.attachedSessions.add(entry.sessionId);
    send(state, {
      method: 'Target.attachedToTarget',
      params: {
        sessionId: entry.sessionId,
        targetInfo: { ...entry.targetInfo, attached: true },
        waitingForDebugger: false,
      },
    });
  }

  function broadcastRootEvent(topicId, method, params) {
    if (!topicId || !ROOT_EVENT_ALLOWLIST.has(method)) return;
    for (const state of connections.values()) {
      if (state.role !== 'cdp' || state.topicId !== topicId) continue;
      if (method === 'Target.detachedFromTarget') {
        if (!state.autoAttach) continue;
        if (params?.sessionId) state.attachedSessions.delete(params.sessionId);
      }
      send(state, { method, params });
    }
  }

  function onTabAttached(entry) {
    if (!entry?.topicId || !entry.sessionId || !entry.targetInfo) return;
    for (const state of connections.values()) {
      sendAttachedToConn(state, entry);
    }
  }

  function hasAutoAttachForTopic(topicId) {
    if (!topicId) return false;
    for (const state of connections.values()) {
      if (
        !state.closed
        && state.role === 'cdp'
        && state.topicId === topicId
        && (state.autoAttach || state.autoAttachWanted || state.pendingAttachCount > 0)
      ) {
        return true;
      }
    }
    return false;
  }

  function onTabDetached(entry, sessionId, targetId) {
    if (!entry?.topicId || !sessionId) return;
    broadcastRootEvent(entry.topicId, 'Target.detachedFromTarget', {
      sessionId,
      targetId,
    });
  }

  function onTabEvent(entry, method, params, childSessionId) {
    if (!entry?.topicId || !entry.sessionId) return;
    if (!TAB_EVENT_ALLOWLIST.has(method)) return;
    if (childSessionId && !entry.childSessions?.has(childSessionId)) return;

    if (method === 'Target.attachedToTarget') {
      const childSid = params?.sessionId;
      const info = params?.targetInfo;
      if (typeof childSid !== 'string' || !isAllowedChildTarget(info)) return;
      entry.childSessions?.set(childSid, {
        targetId: info.targetId ?? null,
        type: info.type,
        url: info.url ?? '',
      });
    } else if (method === 'Target.detachedFromTarget') {
      const childSid = params?.sessionId;
      if (typeof childSid !== 'string' || !entry.childSessions?.has(childSid)) return;
      entry.childSessions.delete(childSid);
    } else if (method === 'Target.didCommitProvisionalTarget') {
      const prev = params?.oldTargetId;
      const next = params?.newTargetId;
      if (prev && next && entry.childSessions) {
        for (const meta of entry.childSessions.values()) {
          if (meta.targetId === prev) meta.targetId = next;
        }
      }
    }

    const sid = childSessionId || entry.sessionId;
    for (const state of connections.values()) {
      if (state.role !== 'cdp' || !state.autoAttach || state.topicId !== entry.topicId) continue;
      send(state, { sessionId: sid, method, params });
    }
  }

  async function handleRootCommand(state, method, params = {}) {
    const activeRoots = getActiveRootsForCommand(state, null);
    const check = validateRootCommand(method, params, { activeRoots });
    if (!check.ok) throw new Error(check.error);

    switch (method) {
      case 'Browser.getVersion':
        return await pool.getVersion();

      case 'Browser.setDownloadBehavior': {
        if (params.behavior === 'deny') downloadDeniedTopics.add(state.topicId);
        else downloadDeniedTopics.delete(state.topicId);
        return {};
      }

      case 'Target.setDiscoverTargets':
        return {};

      case 'Target.setAutoAttach': {
        const enable = !!params.autoAttach;
        if (enable) {
          const gen = state.autoAttachGen;
          state.autoAttachWanted = true;
          if (!state.autoAttach) {
            try {
              const existing = pool.listTabsForTopic(state.topicId);
              for (const entry of existing) {
                if (state.closed || state.autoAttachGen !== gen) return {};
                await pool.attachTab(entry);
              }
              if (state.closed || state.autoAttachGen !== gen) return {};
              state.autoAttach = true;
              for (const entry of pool.listTabsForTopic(state.topicId)) {
                sendAttachedToConn(state, entry);
              }
            } catch (error) {
              if (state.closed || state.autoAttachGen !== gen) return {};
              state.autoAttachWanted = false;
              if (!hasAutoAttachForTopic(state.topicId)) pool.detachTopicDebuggers?.(state.topicId);
              throw error;
            }
          }
        } else {
          state.autoAttachGen++;
          state.autoAttachWanted = false;
          state.autoAttach = false;
          state.attachedSessions.clear();
          if (!hasAutoAttachForTopic(state.topicId)) pool.detachTopicDebuggers?.(state.topicId);
        }
        return {};
      }

      case 'Target.getBrowserContexts':
        return { browserContextIds: pool.listEphemeralContexts(state.topicId) };

      case 'Target.createBrowserContext': {
        const { browserContextId } = await pool.createEphemeralContext(state.topicId, state.id);
        return { browserContextId };
      }

      case 'Target.disposeBrowserContext': {
        const ctxId = params.browserContextId;
        if (typeof ctxId !== 'string' || !ctxId) throw new Error('browserContextId is required');
        const disposed = await pool.disposeEphemeralContext(ctxId, state.topicId);
        if (!disposed) throw new Error(`Unknown browserContextId for topic: ${ctxId}`);
        return {};
      }

      case 'Target.createTarget': {
        const url = typeof params.url === 'string' && params.url.trim() ? params.url : 'about:blank';
        const browserContextId = params.browserContextId ?? null;
        if (browserContextId) {
          // Verify ephemeral context belongs to this session's bound topicId.
          pool.resolvePartitionForContext(browserContextId, state.topicId);
        }
        const entry = await pool.createTab({
          url,
          topicId: state.topicId,
          browserContextId,
          origin: 'agent',
          mode: 'parked',
        });
        if (pool.recordAgentActivity) pool.recordAgentActivity(entry, { activate: true });
        else await pool.activateTab?.(entry);
        state.pendingAttachCount++;
        try {
          await pool.attachTab(entry);
        } finally {
          state.pendingAttachCount = Math.max(0, state.pendingAttachCount - 1);
        }
        return { targetId: entry.targetInfo.targetId };
      }

      case 'Target.closeTarget': {
        const entry = pool.getTabByTargetIdForTopic(params.targetId, state.topicId);
        if (!entry) return { success: false };
        await pool.closeTab(entry);
        return { success: true };
      }

      case 'Target.activateTarget': {
        const entry = pool.getTabByTargetIdForTopic(params.targetId, state.topicId);
        if (!entry) throw new Error(`Unknown targetId for topic: ${String(params.targetId)}`);
        await pool.activateTab(entry);
        return {};
      }

      case 'Target.getTargetInfo': {
        if (params.targetId === undefined) {
          return {
            targetInfo: {
              targetId: 'browser',
              type: 'browser',
              title: '',
              url: '',
              attached: true,
              canAccessOpener: false,
            },
          };
        }
        const entry = pool.getTabByTargetIdForTopic(params.targetId, state.topicId);
        if (!entry) throw new Error(`Unknown targetId for topic: ${String(params.targetId)}`);
        return { targetInfo: entry.targetInfo };
      }

      case 'Storage.getCookies': {
        const partition = pool.resolvePartitionForContext(params.browserContextId ?? null, state.topicId);
        const raw = await pool.getCookies(partition);
        return { cookies: raw.map(electronCookieToCdp) };
      }

      case 'Storage.setCookies': {
        const partition = pool.resolvePartitionForContext(params.browserContextId ?? null, state.topicId);
        const converted = params.cookies.map(cdpCookieToElectron);
        await pool.setCookies(partition, converted);
        return {};
      }

      case 'Storage.clearCookies': {
        const partition = pool.resolvePartitionForContext(params.browserContextId ?? null, state.topicId);
        await pool.clearCookies(partition);
        return {};
      }

      default:
        throw new Error(`Disallowed root CDP command: ${method}`);
    }
  }

  async function handleTabCommand(state, sessionId, method, params = {}) {
    const found = pool.getTabBySessionIdForTopic(sessionId, state.topicId);
    if (!found) throw new Error(`Unknown sessionId for topic: ${String(sessionId)}`);
    const { entry, childSessionId } = found;
    const activeRoots = getActiveRootsForCommand(state, entry);
    const check = validateTabCommand(method, params, {
      activeRoots,
      isMainTabSession: !childSessionId,
      isRegisteredChildSession: (sid) => !!entry.childSessions?.has(sid),
    });
    if (!check.ok) throw new Error(check.error);

    const forwardedParams = check.sanitizedParams ?? params;

    if (method === 'Target.getTargetInfo') {
      if (!childSessionId) return { targetInfo: entry.targetInfo };
      const meta = entry.childSessions.get(childSessionId);
      return {
        targetInfo: {
          targetId: meta?.targetId ?? childSessionId,
          type: meta?.type ?? 'iframe',
          title: '',
          url: meta?.url ?? '',
          attached: true,
        },
      };
    }

    if (method === 'Page.setDownloadBehavior') {
      if (forwardedParams.behavior === 'deny') downloadDeniedTopics.add(state.topicId);
      else downloadDeniedTopics.delete(state.topicId);
      return {};
    }

    if (method === 'Page.close' && !childSessionId) {
      await pool.closeTab(entry);
      return {};
    }

    // Ensure Page.getFrameTree's reply flushes to the CDP client before Runtime.enable emits
    // Runtime.executionContextCreated (Playwright attaches its Runtime listener inside getFrameTree.then).
    if (method === 'Runtime.enable' && state.frameTreePending?.has(sessionId)) {
      await state.frameTreePending.get(sessionId);
    }

    if (method === 'Page.bringToFront' && !childSessionId) {
      if (pool.recordAgentActivity) pool.recordAgentActivity(entry, { activate: true });
      else await pool.activateTab?.(entry);
      return {};
    }

    if (method === 'Page.navigate' || method === 'Page.reload' || method.startsWith('Input.') || method === 'Runtime.evaluate' || method === 'Page.captureScreenshot') {
      pool.recordAgentActivity?.(entry, { activate: method === 'Page.navigate' });
    }

    return await pool.sendTabCommand(entry, method, forwardedParams, childSessionId);
  }

  async function handleControlOp(state, op, args = {}) {
    if (typeof op !== 'string' || !CONTROL_OP_ALLOWLIST.has(op)) {
      throw new Error(`Disallowed control op: ${String(op)}`);
    }
    // Topic-bound CDP connections can NEVER override their bound topicId.
    const topicId = state.role === 'cdp' ? state.topicId : (typeof args.topicId === 'string' && args.topicId ? args.topicId : null);

    switch (op) {
      case 'ping':
        return { ok: true, role: state.role, topicId: state.topicId };

      case 'call.begin': {
        if (state.role !== 'cdp' || !state.topicId) {
          throw new Error('call.begin is only allowed on a topic-bound CDP connection');
        }
        const callId = typeof args.callId === 'string' && args.callId ? args.callId : null;
        if (!callId) throw new Error('call.begin requires callId');
        if (!Array.isArray(args.roots) || args.roots.length === 0 || !args.roots.every((r) => typeof r === 'string' && r)) {
          throw new Error('call.begin requires non-empty roots array');
        }
        const tabId = args.tabId != null ? args.tabId : null;
        revokeLeaseOnConn(state, callId);
        const lease = {
          callId,
          topicId: state.topicId,
          tabId,
          roots: [...args.roots],
          connId: state.id,
          startedAt: Date.now(),
          timer: setTimeout(() => revokeLeaseOnConn(state, callId), callLeaseTtlMs),
        };
        lease.timer.unref?.();
        state.callLeases.set(callId, lease);
        return { ok: true, callId, topicId: state.topicId };
      }

      case 'call.end': {
        if (state.role !== 'cdp' || !state.topicId) {
          throw new Error('call.end is only allowed on a topic-bound CDP connection');
        }
        const callId = typeof args.callId === 'string' ? args.callId : '';
        return { ok: revokeLeaseOnConn(state, callId) };
      }

      case 'listTabs': {
        if (!topicId) throw new Error('listTabs requires topicId');
        return pool.listTabsForTopic(topicId).map((entry) => ({
          tabId: entry.tabId,
          targetId: entry.targetInfo?.targetId ?? null,
          sessionId: entry.sessionId ?? null,
          topicId: entry.topicId,
          origin: entry.origin,
          adoptedByHuman: !!entry.adoptedByHuman,
          ephemeral: !!entry.ephemeral,
          browserContextId: entry.browserContextId ?? null,
          mode: entry.mode,
          url: entry.getUrl ? entry.getUrl() : (entry.wc && !entry.wc.isDestroyed() ? entry.wc.getURL() : ''),
          title: entry.getTitle ? entry.getTitle() : (entry.wc && !entry.wc.isDestroyed() ? entry.wc.getTitle() : ''),
        }));
      }

      case 'closeAgentTabs': {
        if (!topicId) throw new Error('closeAgentTabs requires topicId');
        return await pool.closeAgentTabsForTopic(topicId);
      }

      case 'disposeEphemerals': {
        if (!topicId) throw new Error('disposeEphemerals requires topicId');
        const count = await pool.disposeEphemeralsForTopic(topicId);
        return { disposed: count };
      }

      case 'setActiveTab': {
        if (!topicId) throw new Error('setActiveTab requires topicId');
        pool.setActiveAgentTab?.(topicId, args.tabId ?? null);
        return { ok: true };
      }

      default:
        throw new Error(`Disallowed control op: ${op}`);
    }
  }

  function handleMessage(state, msg) {
    if (!msg || typeof msg !== 'object') {
      state.socket.destroy();
      return;
    }

    if (!state.authed) {
      clearTimeout(state.authTimer);
      if (msg.type !== 'auth' || !keyMatches(msg.key, key)) {
        send(state, { type: 'auth_error', error: 'Forbidden' });
        state.socket.end();
        return;
      }
      if (msg.role === 'cdp') {
        if (typeof msg.topicId !== 'string' || !msg.topicId.trim()) {
          send(state, { type: 'auth_error', error: 'CDP connection requires non-empty topicId' });
          state.socket.end();
          return;
        }
        state.authed = true;
        state.role = 'cdp';
        state.topicId = msg.topicId.trim();
        send(state, { type: 'auth_ok', role: 'cdp', topicId: state.topicId });
        return;
      }
      if (msg.role === 'control') {
        state.authed = true;
        state.role = 'control';
        state.topicId = null;
        send(state, { type: 'auth_ok', role: 'control' });
        return;
      }
      send(state, { type: 'auth_error', error: 'Unsupported role' });
      state.socket.end();
      return;
    }

    if (state.role === 'control' || msg.control === true) {
      const id = msg.id;
      void handleControlOp(state, msg.op, msg.args)
        .then((result) => send(state, { ...(msg.control ? { control: true } : {}), id, result }))
        .catch((error) => send(state, {
          ...(msg.control ? { control: true } : {}),
          id,
          error: error instanceof Error ? error.message : String(error),
        }));
      return;
    }

    // Authenticated topic-bound CDP JSON-RPC command
    const { id, sessionId, method, params } = msg;
    let resolveFrameTree = null;
    let frameTreePromise = null;
    if (sessionId && method === 'Page.getFrameTree') {
      frameTreePromise = new Promise((resolve) => { resolveFrameTree = resolve; });
      state.frameTreePending.set(sessionId, frameTreePromise);
    }
    const clearFrameTree = () => {
      if (!resolveFrameTree) return;
      const done = resolveFrameTree;
      resolveFrameTree = null;
      if (state.frameTreePending.get(sessionId) === frameTreePromise) {
        state.frameTreePending.delete(sessionId);
      }
      done();
    };
    const run = sessionId
      ? handleTabCommand(state, sessionId, method, params)
      : handleRootCommand(state, method, params);
    void run
      .then((result) => {
        send(state, { id, ...(sessionId ? { sessionId } : {}), result: result ?? {} });
        clearFrameTree();
      })
      .catch((error) => {
        send(state, {
          id,
          ...(sessionId ? { sessionId } : {}),
          error: { code: -32000, message: error instanceof Error ? error.message : String(error) },
        });
        clearFrameTree();
      });
  }

  async function start() {
    if (server) return { socketPath };
    await prepareEndpoint(socketPath, platform);
    server = createServer((sock) => {
      const state = {
        id: nextConnId++,
        socket: sock,
        authed: false,
        role: null,
        topicId: null,
        autoAttach: false,
        autoAttachWanted: false,
        autoAttachGen: 0,
        pendingAttachCount: 0,
        attachedSessions: new Set(),
        callLeases: new Map(),
        frameTreePending: new Map(),
        closed: false,
        buf: '',
        authTimer: setTimeout(() => {
          if (!state.authed && !sock.destroyed) sock.destroy();
        }, AUTH_TIMEOUT_MS),
      };
      state.authTimer.unref?.();
      connections.set(state.id, state);

      sock.setEncoding('utf8');
      sock.on('data', (chunk) => {
        state.buf += chunk;
        if (Buffer.byteLength(state.buf, 'utf8') > MAX_LINE_BYTES) {
          sock.destroy();
          return;
        }
        let idx;
        while ((idx = state.buf.indexOf('\n')) !== -1) {
          const line = state.buf.slice(0, idx).trim();
          state.buf = state.buf.slice(idx + 1);
          if (!line) continue;
          let msg;
          try {
            msg = JSON.parse(line);
          } catch {
            sock.destroy();
            return;
          }
          handleMessage(state, msg);
        }
      });

      const cleanup = () => {
        if (state.closed) return;
        state.closed = true;
        state.autoAttachGen++;
        state.autoAttachWanted = false;
        state.autoAttach = false;
        state.pendingAttachCount = 0;
        clearTimeout(state.authTimer);
        state.frameTreePending.clear();
        connections.delete(state.id);
        revokeAllLeasesOnConn(state);
        void Promise.resolve(pool.disposeEphemeralsByOwner?.(state.id)).catch(() => {});
        if (state.role === 'cdp' && state.topicId && !hasAutoAttachForTopic(state.topicId)) {
          pool.detachTopicDebuggers?.(state.topicId);
        }
      };
      sock.once('end', () => {
        cleanup();
        if (!sock.destroyed) sock.end();
      });
      sock.once('close', cleanup);
      sock.once('error', cleanup);
    });

    await new Promise((resolve, reject) => {
      server.once('error', (err) => {
        server = null;
        reject(err);
      });
      server.listen(socketPath, () => {
        ownsSocketPath = true;
        if (platform !== 'win32') {
          try { chmodSync(socketPath, 0o600); } catch {}
          try { ownedSocketIno = statSync(socketPath).ino; } catch { ownedSocketIno = null; }
        }
        resolve();
      });
    });

    return { socketPath };
  }

  async function close() {
    const shouldUnlink = ownsSocketPath;
    const expectedIno = ownedSocketIno;
    ownsSocketPath = false;
    ownedSocketIno = null;
    for (const state of [...connections.values()]) {
      state.closed = true;
      clearTimeout(state.authTimer);
      revokeAllLeasesOnConn(state);
      try { state.socket.destroy(); } catch {}
    }
    connections.clear();
    if (server) {
      const s = server;
      server = null;
      await new Promise((resolve) => s.close(() => resolve()));
    }
    if (platform !== 'win32' && shouldUnlink && expectedIno != null) {
      try {
        const st = lstatSync(socketPath);
        if (st.isSocket() && st.ino === expectedIno) {
          rmSync(socketPath, { force: true });
        }
      } catch {}
    }
  }

  const bridge = {
    socketPath,
    start,
    close,
    onTabEvent,
    onTabAttached,
    onTabDetached,
    hasAutoAttachForTopic,
    evaluateDownloadPolicy,
    recordDownloadTelemetry(info) {
      onDownloadTelemetry?.(info);
    },
  };
  pool.setBridge?.(bridge);
  return bridge;
}
