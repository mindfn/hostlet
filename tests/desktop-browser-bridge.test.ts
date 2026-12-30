import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
// @ts-expect-error The desktop shell is plain JavaScript without types.
import { createBrowserPool } from '../packages/desktop/browser-pool.mjs';
// @ts-expect-error The desktop shell is plain JavaScript without types.
import { createCdpBridge } from '../packages/desktop/cdp-bridge.mjs';
import {
  canonicalPath,
  cdpCookieToElectron,
  CONTROL_OP_ALLOWLIST,
  electronCookieToCdp,
  insideCanonicalRoot,
  insideFileRoot,
  isAllowedChildTarget,
  isAllowedPageUrl,
  isAllowedSubresourceUrl,
  MAX_UNIX_SOCKET_BYTES,
  PERSIST_BROWSER_PARTITION,
  resolveBrowserSocketPath,
  ROOT_COMMAND_ALLOWLIST,
  ROOT_EVENT_ALLOWLIST,
  TAB_COMMAND_ALLOWLIST,
  TAB_EVENT_ALLOWLIST,
  validatePathsInRoots,
  validateRootCommand,
  validateTabCommand,
// @ts-expect-error The desktop shell is plain JavaScript without types.
} from '../packages/desktop/cdp-policy.mjs';

interface BridgeClient {
  auth: (payload: Record<string, unknown>) => Promise<Record<string, unknown>>;
  cdp: (method: string, params?: Record<string, unknown>, sessionId?: string) => Promise<Record<string, unknown>>;
  control: (op: string, args?: Record<string, unknown>, rawControlConn?: boolean) => Promise<unknown>;
  events: Array<Record<string, unknown>>;
  waitEvent: (pred: (ev: Record<string, unknown>) => boolean, timeoutMs?: number) => Promise<Record<string, unknown>>;
  close: () => Promise<void>;
}

function connectBridge(socketPath: string): Promise<BridgeClient> {
  return new Promise((resolve, reject) => {
    const sock = connect(socketPath);
    let buf = '';
    let nextId = 1;
    const pending = new Map<number, { res: (v: unknown) => void; rej: (e: Error) => void }>();
    const events: Array<Record<string, unknown>> = [];
    const waiters: Array<{ pred: (ev: Record<string, unknown>) => boolean; res: (ev: Record<string, unknown>) => void; timer: NodeJS.Timeout }> = [];
    let authResolve: ((v: Record<string, unknown>) => void) | null = null;
    let authReject: ((e: Error) => void) | null = null;

    sock.setEncoding('utf8');
    sock.on('data', (chunk) => {
      buf += chunk;
      let idx: number;
      while ((idx = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        const msg = JSON.parse(line) as Record<string, unknown>;
        if (msg.type === 'auth_ok' && authResolve) {
          const r = authResolve;
          authResolve = authReject = null;
          r(msg);
          continue;
        }
        if (msg.type === 'auth_error' && authReject) {
          const r = authReject;
          authResolve = authReject = null;
          r(new Error(String(msg.error ?? 'auth_error')));
          continue;
        }
        if (typeof msg.id === 'number' && pending.has(msg.id)) {
          const entry = pending.get(msg.id)!;
          pending.delete(msg.id);
          if (msg.error) {
            const errMsg = typeof msg.error === 'string'
              ? msg.error
              : String((msg.error as { message?: unknown }).message ?? msg.error);
            entry.rej(new Error(errMsg));
          } else {
            entry.res(msg.result);
          }
          continue;
        }
        events.push(msg);
        for (let i = waiters.length - 1; i >= 0; i--) {
          if (waiters[i].pred(msg)) {
            const w = waiters.splice(i, 1)[0];
            clearTimeout(w.timer);
            w.res(msg);
          }
        }
      }
    });
    sock.once('close', () => {
      for (const [, p] of pending) p.rej(new Error('Bridge client socket closed'));
      pending.clear();
    });
    sock.once('error', (err) => {
      if (authReject) {
        const r = authReject;
        authResolve = authReject = null;
        r(err);
      }
      reject(err);
    });
    sock.once('connect', () => {
      resolve({
        auth(payload) {
          return new Promise((res, rej) => {
            authResolve = res;
            authReject = rej;
            sock.write(`${JSON.stringify({ type: 'auth', ...payload })}\n`);
          });
        },
        cdp(method, params = {}, sessionId) {
          return new Promise((res, rej) => {
            const id = nextId++;
            pending.set(id, { res: (v) => res(v as Record<string, unknown>), rej });
            sock.write(`${JSON.stringify({ id, ...(sessionId ? { sessionId } : {}), method, params })}\n`);
          });
        },
        control(op, args = {}, rawControlConn = false) {
          return new Promise((res, rej) => {
            const id = nextId++;
            pending.set(id, { res, rej });
            sock.write(`${JSON.stringify({ ...(rawControlConn ? {} : { control: true }), id, op, args })}\n`);
          });
        },
        events,
        waitEvent(pred, timeoutMs = 5_000) {
          const existing = events.find(pred);
          if (existing) return Promise.resolve(existing);
          return new Promise((res, rej) => {
            const timer = setTimeout(() => rej(new Error('Timed out waiting for event')), timeoutMs);
            waiters.push({ pred, res, timer });
          });
        },
        close() {
          return new Promise((res) => {
            if (sock.destroyed) return res();
            sock.once('close', () => res());
            sock.destroy();
          });
        },
      });
    });
  });
}

interface MockTabEntry {
  tabId: number;
  topicId: string | null;
  origin: 'agent' | 'human';
  adoptedByHuman: boolean;
  ephemeral: boolean;
  partition: string;
  browserContextId: string | null;
  mode: string;
  url: string;
  title: string;
  targetInfo: { targetId: string; type: string; title: string; url: string; browserContextId?: string } | null;
  sessionId: string | null;
  childSessions: Map<string, { targetId: string | null; type: string; url: string }>;
  lastHumanInputAt: number;
  getUrl: () => string;
  getTitle: () => string;
}

function makeMockPool() {
  let bridge: ReturnType<typeof createCdpBridge> | null = null;
  let nextTabId = 1;
  let nextSessionId = 1;
  let nextCtxId = 1;
  const tabs = new Map<number, MockTabEntry>();
  const ephemerals = new Map<string, { partition: string; topicId: string; ownerId: number }>();
  const cookiesByPartition = new Map<string, Array<Record<string, unknown>>>([
    [PERSIST_BROWSER_PARTITION, []],
  ]);
  const sentTabCommands: Array<{ tabId: number; method: string; params: Record<string, unknown>; childSessionId?: string }> = [];

  const addTab = ({ url = 'https://example.com/', topicId = null as string | null, origin = 'agent' as 'agent' | 'human', browserContextId = null as string | null, mode = 'parked' }): MockTabEntry => {
    const tabId = nextTabId++;
    const ephemeral = !!browserContextId;
    const partition = ephemeral ? browserContextId! : PERSIST_BROWSER_PARTITION;
    const entry: MockTabEntry = {
      tabId,
      topicId,
      origin,
      adoptedByHuman: !ephemeral && origin === 'human',
      ephemeral,
      partition,
      browserContextId,
      mode,
      url,
      title: `Tab ${tabId}`,
      targetInfo: null,
      sessionId: null,
      childSessions: new Map(),
      lastHumanInputAt: 0,
      getUrl() { return entry.url; },
      getTitle() { return entry.title; },
    };
    tabs.set(tabId, entry);
    return entry;
  };

  const closeTab = async (entry: MockTabEntry) => {
    const sid = entry.sessionId;
    const tid = entry.targetInfo?.targetId ?? null;
    entry.sessionId = null;
    entry.childSessions.clear();
    tabs.delete(entry.tabId);
    if (sid) bridge?.onTabDetached(entry, sid, tid);
  };

  const disposeEphemeralContext = (ctxId: string, topicId: string) => {
    const ctx = ephemerals.get(ctxId);
    if (!ctx || ctx.topicId !== topicId) return false;
    ephemerals.delete(ctxId);
    cookiesByPartition.delete(ctxId);
    for (const entry of [...tabs.values()]) {
      if (entry.browserContextId === ctxId) void closeTab(entry);
    }
    return true;
  };

  const disposeEphemeralsForTopic = (topicId: string) => {
    let count = 0;
    for (const [ctxId, ctx] of [...ephemerals.entries()]) {
      if (ctx.topicId === topicId && disposeEphemeralContext(ctxId, topicId)) count++;
    }
    return count;
  };

  const pool = {
    tabs,
    ephemerals,
    cookiesByPartition,
    sentTabCommands,
    setBridge(next: ReturnType<typeof createCdpBridge>) { bridge = next; },
    getVersion() {
      return { protocolVersion: '1.3', product: 'Chrome/134.0.0.0', revision: 'test', userAgent: 'MockUA', jsVersion: '13.0' };
    },
    addTab,
    listTabsForTopic(topicId: string) {
      return [...tabs.values()].filter((t) => t.topicId === topicId);
    },
    getTabByTargetIdForTopic(targetId: string, topicId: string) {
      return [...tabs.values()].find((t) => t.topicId === topicId && t.targetInfo?.targetId === targetId) ?? null;
    },
    getTabBySessionIdForTopic(sessionId: string, topicId: string) {
      for (const entry of tabs.values()) {
        if (entry.topicId !== topicId) continue;
        if (entry.sessionId === sessionId) return { entry, childSessionId: undefined };
        if (entry.childSessions.has(sessionId)) return { entry, childSessionId: sessionId };
      }
      return null;
    },
    async attachTab(entry: MockTabEntry) {
      if (entry.sessionId && entry.targetInfo) return entry;
      entry.targetInfo = {
        targetId: `tgt-${entry.tabId}`,
        type: 'page',
        title: entry.title,
        url: entry.url,
        ...(entry.browserContextId ? { browserContextId: entry.browserContextId } : {}),
      };
      entry.sessionId = `hl-tab-${nextSessionId++}`;
      bridge?.onTabAttached(entry);
      return entry;
    },
    async createTab(opts: { url: string; topicId: string; browserContextId: string | null; origin: 'agent'; mode: string }) {
      return addTab(opts);
    },
    closeTab,
    async closeAgentTabsForTopic(topicId: string) {
      let closed = 0;
      let kept = 0;
      for (const entry of [...tabs.values()]) {
        if (entry.topicId !== topicId) continue;
        if (entry.ephemeral || (entry.origin === 'agent' && !entry.adoptedByHuman)) {
          await closeTab(entry);
          closed++;
        } else {
          kept++;
        }
      }
      const disposedEphemerals = disposeEphemeralsForTopic(topicId);
      return { closed, kept, disposedEphemerals };
    },
    async activateTab() {},
    async createEphemeralContext(topicId: string, ownerId: number) {
      const id = `ephemeral-${nextCtxId++}`;
      ephemerals.set(id, { partition: id, topicId, ownerId });
      cookiesByPartition.set(id, []);
      return { browserContextId: id };
    },
    disposeEphemeralContext,
    disposeEphemeralsForTopic,
    disposeEphemeralsByOwner(ownerId: number) {
      let count = 0;
      for (const [ctxId, ctx] of [...ephemerals.entries()]) {
        if (ctx.ownerId === ownerId && disposeEphemeralContext(ctxId, ctx.topicId)) count++;
      }
      return count;
    },
    listEphemeralContexts(topicId: string) {
      return [...ephemerals.entries()].filter(([, c]) => c.topicId === topicId).map(([id]) => id);
    },
    resolvePartitionForContext(browserContextId: string | null, topicId: string) {
      if (!browserContextId) return PERSIST_BROWSER_PARTITION;
      const ctx = ephemerals.get(browserContextId);
      if (!ctx || ctx.topicId !== topicId) throw new Error(`Unknown browserContextId: ${browserContextId}`);
      return ctx.partition;
    },
    async getCookies(partition: string) {
      return cookiesByPartition.get(partition) ?? [];
    },
    async setCookies(partition: string, cookies: Array<Record<string, unknown>>) {
      const list = cookiesByPartition.get(partition) ?? [];
      for (const c of cookies) list.push(c);
      cookiesByPartition.set(partition, list);
    },
    async clearCookies(partition: string) {
      cookiesByPartition.set(partition, []);
    },
    async sendTabCommand(entry: MockTabEntry, method: string, params: Record<string, unknown>, childSessionId?: string) {
      sentTabCommands.push({ tabId: entry.tabId, method, params, childSessionId });
      return { forwarded: method, childSessionId: childSessionId ?? null };
    },
  };
  return pool;
}

test('desktop packaging includes browser bridge modules and adds zero runtime dependencies', () => {
  const pkg = JSON.parse(readFileSync(new URL('../packages/desktop/package.json', import.meta.url), 'utf8'));
  assert.equal(pkg.dependencies, undefined);
  for (const required of ['main.mjs', 'browser-pool.mjs', 'cdp-bridge.mjs', 'cdp-policy.mjs', 'smoke-browser.mjs']) {
    assert.ok(pkg.build.files.includes(required), `packages/desktop/package.json build.files missing ${required}`);
  }
});

test('browser socket path handles POSIX 104B limit (including multibyte UTF-8) and Windows named pipes', () => {
  assert.equal(
    resolveBrowserSocketPath('/tmp/hl-short', { platform: 'darwin', tmp: '/tmp' }),
    '/tmp/hl-short/run/browser.sock',
  );
  // Long ASCII path triggers short 0700 fallback under tmpdir.
  const longAscii = `/Users/lang/Library/Application Support/${'very-long-folder-name-'.repeat(4)}hostlet`;
  const asciiFallback = resolveBrowserSocketPath(longAscii, { platform: 'darwin', tmp: '/tmp' });
  assert.match(asciiFallback, /^\/tmp\/hl-[0-9a-f]{8}\/b\.sock$/);
  assert.ok(Buffer.byteLength(asciiFallback, 'utf8') < MAX_UNIX_SOCKET_BYTES);

  // Multibyte CJK path whose JS .length < 100 but UTF-8 byteLength >= 100 also triggers fallback!
  const cjkPath = `/Users/lang/${'桌面数据目录'.repeat(5)}`;
  assert.ok(cjkPath.length < 60);
  assert.ok(Buffer.byteLength(`${cjkPath}/run/browser.sock`, 'utf8') >= MAX_UNIX_SOCKET_BYTES);
  const cjkFallback = resolveBrowserSocketPath(cjkPath, { platform: 'darwin', tmp: '/tmp' });
  assert.match(cjkFallback, /^\/tmp\/hl-[0-9a-f]{8}\/b\.sock$/);

  // Windows named pipe with 32 hex chars.
  const pipe = resolveBrowserSocketPath('C:\\Users\\demo\\AppData\\Roaming\\Hostlet', {
    platform: 'win32',
    randomHex: '0123456789abcdef0123456789abcdef',
  });
  assert.equal(pipe, '\\\\.\\pipe\\hostlet-browser-0123456789abcdef0123456789abcdef');
  assert.throws(() => resolveBrowserSocketPath('C:\\x', { platform: 'win32', randomHex: 'too-short' }));
});

test('all CDP command and event allowlists are exact names with zero wildcards and deny unsafe methods', () => {
  for (const list of [ROOT_COMMAND_ALLOWLIST, TAB_COMMAND_ALLOWLIST, ROOT_EVENT_ALLOWLIST, TAB_EVENT_ALLOWLIST, CONTROL_OP_ALLOWLIST]) {
    assert.ok(list.size > 0);
    for (const entry of list) {
      assert.equal(typeof entry, 'string');
      assert.ok(!entry.includes('*'), `Wildcard entry forbidden in allowlist: ${entry}`);
    }
  }

  for (const dangerousRoot of [
    'Target.getTargets', 'Target.attachToTarget', 'Target.attachToBrowserTarget', 'Target.exposeDevToolsProtocol',
    'Browser.grantPermissions', 'Browser.resetPermissions', 'Browser.setWindowBounds', 'Security.setIgnoreCertificateErrors',
    'SystemInfo.getInfo', 'FileSystem.getDirectory', 'Page.navigate',
  ]) {
    assert.equal(validateRootCommand(dangerousRoot, {}).ok, false, `root should reject ${dangerousRoot}`);
  }

  for (const dangerousTab of [
    'Target.getTargets', 'Target.attachToTarget', 'Target.attachToBrowserTarget', 'Target.createTarget',
    'Target.setDiscoverTargets', 'Target.exposeDevToolsProtocol', 'Browser.getVersion', 'Browser.grantPermissions',
    'SystemInfo.getInfo', 'FileSystem.getDirectory', 'Storage.getCookies', 'Storage.setCookies', 'Storage.clearCookies',
    'Network.getCookies', 'Network.setCookie', 'Security.setIgnoreCertificateErrors', 'Page.futureUnknownMethod',
  ]) {
    assert.equal(validateTabCommand(dangerousTab, {}).ok, false, `tab should reject ${dangerousTab}`);
  }

  // URL, child target and cookie scheme boundaries.
  assert.equal(isAllowedPageUrl('https://example.com/a'), true);
  assert.equal(isAllowedPageUrl('http://localhost:3000/'), true);
  assert.equal(isAllowedPageUrl('about:blank'), true);
  for (const badUrl of ['hostlet://app/', 'file:///etc/passwd', 'chrome://settings', 'devtools://devtools', 'javascript:alert(1)', 'data:text/html,hi']) {
    assert.equal(isAllowedPageUrl(badUrl), false, `page url should reject ${badUrl}`);
    assert.equal(validateTabCommand('Page.navigate', { url: badUrl }).ok, false);
    assert.equal(validateRootCommand('Target.createTarget', { url: badUrl }).ok, false);
  }
  assert.equal(isAllowedSubresourceUrl('data:image/png;base64,AA=='), true);
  assert.equal(isAllowedSubresourceUrl('hostlet://app/api/topics'), false);
  assert.equal(isAllowedSubresourceUrl('file:///etc/passwd'), false);
  assert.equal(validateTabCommand('Fetch.continueRequest', { requestId: '1', url: 'hostlet://app/' }).ok, false);
  assert.equal(validateTabCommand('Target.setAutoAttach', { autoAttach: true, flatten: false }).ok, false);
  assert.equal(validateTabCommand('Target.setAutoAttach', { autoAttach: true, flatten: true }).ok, true);

  assert.equal(isAllowedChildTarget({ type: 'iframe', url: 'https://sub.example.com/' }), true);
  assert.equal(isAllowedChildTarget({ type: 'iframe', url: 'about:srcdoc' }), true);
  assert.equal(isAllowedChildTarget({ type: 'page', url: 'https://example.com/' }), false);
  assert.equal(isAllowedChildTarget({ type: 'iframe', url: 'hostlet://app/' }), false);
  assert.equal(isAllowedChildTarget({ type: 'worker', url: 'file:///tmp/x.js' }), false);

  assert.throws(() => cdpCookieToElectron({ name: 'a', value: 'b', url: 'hostlet://app/' }));
  assert.throws(() => cdpCookieToElectron({ name: 'a', value: 'b', url: 'file:///etc/passwd' }));
  const converted = cdpCookieToElectron({ name: 'sid', value: 'v1', domain: 'example.com', secure: true, sameSite: 'Lax' });
  assert.equal(converted.url, 'https://example.com/');
  assert.equal(electronCookieToCdp({ name: 'sid', value: 'v1', domain: 'example.com', path: '/', secure: true, httpOnly: true, session: true, sameSite: 'lax' }).sameSite, 'Lax');
});

test('file root containment blocks traversal, symlink escapes and respects mounted volume case sensitivity', (suite) => {
  const scratch = mkdtempSync(join(tmpdir(), 'hl-browser-roots-'));
  suite.after(() => rmSync(scratch, { recursive: true, force: true }));

  const topicDir = join(scratch, 'topic');
  const outsideDir = join(scratch, 'outside');
  mkdirSync(topicDir, { recursive: true });
  mkdirSync(outsideDir, { recursive: true });

  const insideFile = join(topicDir, 'ok.txt');
  const dotdotName = join(topicDir, '..literal');
  const outsideFile = join(outsideDir, 'secret.txt');
  writeFileSync(insideFile, 'ok');
  writeFileSync(dotdotName, 'literal-ok');
  writeFileSync(outsideFile, 'secret');

  assert.equal(validatePathsInRoots([insideFile], null).ok, false);
  assert.equal(validatePathsInRoots([insideFile], []).ok, false);
  assert.equal(validatePathsInRoots([insideFile], [topicDir]).ok, true);
  assert.equal(validatePathsInRoots([dotdotName], [topicDir]).ok, true);
  assert.equal(insideFileRoot(dotdotName, topicDir), true);
  assert.equal(validatePathsInRoots([outsideFile], [topicDir]).ok, false);
  assert.equal(validatePathsInRoots([join(topicDir, '..', 'outside', 'secret.txt')], [topicDir]).ok, false);
  assert.equal(validatePathsInRoots([`${insideFile}\0.png`], [topicDir]).ok, false);

  // Exact separator-based canonical comparison NEVER folds case (works identically on Windows, macOS & Linux).
  assert.equal(insideCanonicalRoot('C:\\casetopic\\secret.txt', 'C:\\CaseTopic', '\\'), false);
  assert.equal(insideCanonicalRoot('C:\\CaseTopic\\ok.txt', 'C:\\CaseTopic', '\\'), true);
  assert.equal(insideCanonicalRoot('C:\\CaseTopicEvil\\ok.txt', 'C:\\CaseTopic', '\\'), false);
  assert.equal(insideCanonicalRoot('D:\\CaseTopic\\ok.txt', 'C:\\CaseTopic', '\\'), false);
  assert.equal(insideCanonicalRoot('/vol/casetopic/secret.txt', '/vol/CaseTopic', '/'), false);
  assert.equal(insideCanonicalRoot('/vol/CaseTopic/ok.txt', '/vol/CaseTopic', '/'), true);

  // Real created directories match the actual mounted volume's case-sensitivity semantics.
  const realUpperDir = join(scratch, 'RealCaseDir');
  const realLowerDir = join(scratch, 'realcasedir');
  mkdirSync(realUpperDir, { recursive: true });
  const upperFile = join(realUpperDir, 'ok.txt');
  writeFileSync(upperFile, 'upper');
  if (existsSync(realLowerDir)) {
    // Case-insensitive volume (e.g. default APFS / NTFS): realpathSync.native resolves both to the same dir.
    assert.equal(insideFileRoot(join(realLowerDir, 'ok.txt'), realUpperDir), true);
    assert.equal(canonicalPath(join(realLowerDir, 'ok.txt')), canonicalPath(upperFile));
  } else {
    // Case-sensitive volume (e.g. Linux ext4 / case-sensitive APFS or NTFS): two distinct directories stay isolated!
    mkdirSync(realLowerDir, { recursive: true });
    const lowerSecret = join(realLowerDir, 'secret.txt');
    writeFileSync(lowerSecret, 'lower');
    assert.equal(insideFileRoot(lowerSecret, realUpperDir), false);
    assert.equal(validatePathsInRoots([lowerSecret], [realUpperDir]).ok, false);
  }

  const canonicalInside = canonicalPath(insideFile);
  const uploadCheck = validateTabCommand('DOM.setFileInputFiles', {
    nodeId: 1,
    files: [join(topicDir, '.', 'ok.txt')],
  }, { activeRoots: [topicDir] });
  assert.equal(uploadCheck.ok, true);
  assert.deepEqual(uploadCheck.sanitizedParams?.files, [canonicalInside]);

  // Symlink inside topicDir pointing outside MUST be rejected (skip on Windows if unprivileged symlink fails).
  const linkPath = join(topicDir, 'escape-link.txt');
  let symlinkCreated = false;
  try {
    symlinkSync(outsideFile, linkPath);
    symlinkCreated = true;
  } catch { /* Windows without symlink privilege */ }
  if (symlinkCreated) {
    assert.equal(validatePathsInRoots([linkPath], [topicDir]).ok, false);
  }
});

test('cdp-bridge enforces key auth, dual-topic isolation, exact event filtering, call leases, fail-closed downloads and cleanup', async (suite) => {
  const scratch = mkdtempSync(join(tmpdir(), 'hl-cdp-bridge-'));
  suite.after(() => rmSync(scratch, { recursive: true, force: true }));
  const topicADir = join(scratch, 'topic-a');
  const outsideFile = join(scratch, 'outside.txt');
  mkdirSync(topicADir, { recursive: true });
  const allowedFile = join(topicADir, 'upload.txt');
  writeFileSync(allowedFile, 'hello');
  writeFileSync(outsideFile, 'nope');

  const key = randomBytes(32).toString('base64url');
  const socketPath = resolveBrowserSocketPath(scratch);
  const pool = makeMockPool();
  const bridge = createCdpBridge({ pool, key, socketPath });
  await bridge.start();
  suite.after(() => bridge.close());

  // Pre-seed a non-topic standalone human window (topicId: null) and an existing Topic A tab.
  const nonTopicHuman = pool.addTab({ url: 'https://private.example/', topicId: null, origin: 'human', mode: 'window' });
  const tabA = pool.addTab({ url: 'https://a.example/', topicId: 'top_a', origin: 'agent', mode: 'parked' });
  const tabB = pool.addTab({ url: 'https://b.example/', topicId: 'top_b', origin: 'agent', mode: 'parked' });

  // 1. Auth failures: bad key, missing topicId, bad role.
  const bad = await connectBridge(socketPath);
  await assert.rejects(() => bad.auth({ key: 'wrong', role: 'cdp', topicId: 'top_a' }), /Forbidden/);
  await bad.close();

  const missingTopic = await connectBridge(socketPath);
  await assert.rejects(() => missingTopic.auth({ key, role: 'cdp' }), /topicId/);
  await missingTopic.close();

  // 2. Concurrent Topic A and Topic B connections.
  const clientA = await connectBridge(socketPath);
  const clientB = await connectBridge(socketPath);
  suite.after(async () => { await clientA.close(); await clientB.close(); });
  await clientA.auth({ key, role: 'cdp', topicId: 'top_a' });
  await clientB.auth({ key, role: 'cdp', topicId: 'top_b' });

  await clientA.cdp('Target.setAutoAttach', { autoAttach: true, flatten: true });
  await clientB.cdp('Target.setAutoAttach', { autoAttach: true, flatten: true });

  const attachedA = await clientA.waitEvent((e) => e.method === 'Target.attachedToTarget');
  const attachedB = await clientB.waitEvent((e) => e.method === 'Target.attachedToTarget');
  const sidA = String((attachedA.params as { sessionId: string }).sessionId);
  const sidB = String((attachedB.params as { sessionId: string }).sessionId);

  // Zero duplicate attachedToTarget events; Topic A never sees Topic B or nonTopicHuman.
  assert.equal(clientA.events.filter((e) => e.method === 'Target.attachedToTarget').length, 1);
  assert.equal(clientB.events.filter((e) => e.method === 'Target.attachedToTarget').length, 1);
  assert.equal(nonTopicHuman.sessionId, null);

  const listA = await clientA.control('listTabs') as Array<{ tabId: number }>;
  const listB = await clientB.control('listTabs') as Array<{ tabId: number }>;
  assert.deepEqual(listA.map((t) => t.tabId), [tabA.tabId]);
  assert.deepEqual(listB.map((t) => t.tabId), [tabB.tabId]);

  // Root Target.getTargetInfo without targetId returns synthetic browser targetInfo (used by Playwright connectOverCDP),
  // while cross-topic target/session access is denied.
  const rootInfo = await clientA.cdp('Target.getTargetInfo') as { targetInfo: { type: string } };
  assert.equal(rootInfo.targetInfo.type, 'browser');
  await assert.rejects(() => clientA.cdp('Target.getTargetInfo', { targetId: tabB.targetInfo!.targetId }), /Unknown targetId/);
  await assert.rejects(() => clientA.cdp('Runtime.evaluate', { expression: '1+1' }, sidB), /Unknown sessionId/);
  const crossClose = await clientA.cdp('Target.closeTarget', { targetId: tabB.targetInfo!.targetId });
  assert.equal(crossClose.success, false);
  assert.ok(pool.tabs.has(tabB.tabId));

  // 3. Exact event allowlist & child target filtering.
  const beforeA = clientA.events.length;
  bridge.onTabEvent(tabA, 'Page.unregisteredFutureEvent', { secret: 1 });
  bridge.onTabEvent(tabA, 'Target.attachedToTarget', {
    sessionId: 'evil-child',
    targetInfo: { targetId: 'console-tgt', type: 'page', url: 'hostlet://app/' },
  });
  bridge.onTabEvent(tabA, 'Target.attachedToTarget', {
    sessionId: 'evil-iframe',
    targetInfo: { targetId: 'file-tgt', type: 'iframe', url: 'file:///etc/passwd' },
  });
  bridge.onTabEvent(tabA, 'Target.attachedToTarget', {
    sessionId: 'good-iframe',
    targetInfo: { targetId: 'oopif-1', type: 'iframe', url: 'https://embed.example/frame' },
  });
  const childAttached = await clientA.waitEvent((e) => e.method === 'Target.attachedToTarget' && e.sessionId === sidA);
  assert.equal((childAttached.params as { sessionId: string }).sessionId, 'good-iframe');
  assert.equal(tabA.childSessions.has('evil-child'), false);
  assert.equal(tabA.childSessions.has('evil-iframe'), false);
  assert.equal(tabA.childSessions.has('good-iframe'), true);
  // Topic B receives ZERO events from Topic A!
  assert.equal(clientB.events.some((e) => e.sessionId === sidA || e.sessionId === 'good-iframe'), false);
  // Only the single allowed child event was forwarded to Topic A.
  assert.equal(clientA.events.slice(beforeA).length, 1);

  // Allowed OOPIF child session enforces the exact same tab allowlist!
  await clientA.cdp('Runtime.evaluate', { expression: '1+1' }, 'good-iframe');
  await assert.rejects(() => clientA.cdp('Target.getTargets', {}, 'good-iframe'), /Disallowed tab CDP command/);

  // 4. Call lease (`call.begin` / `call.end`) is strictly scoped to its owning connection & forwards canonicalized paths.
  await assert.rejects(() => clientA.cdp('DOM.setFileInputFiles', { nodeId: 1, files: [allowedFile] }, sidA), /active call lease/i);
  await assert.rejects(() => clientA.cdp('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: topicADir }), /active call lease/i);

  // Even if clientA passes topicId: 'top_b' in args, bridge forces its bound topicId ('top_a').
  const leaseRes = await clientA.control('call.begin', { callId: 'c1', topicId: 'top_b', tabId: tabA.tabId, roots: [topicADir] }) as { topicId: string };
  assert.equal(leaseRes.topicId, 'top_a');

  // A second concurrent CDP connection on the SAME topic (`top_a`) must NOT borrow, overwrite or end clientA's lease!
  const clientAOther = await connectBridge(socketPath);
  suite.after(() => clientAOther.close());
  await clientAOther.auth({ key, role: 'cdp', topicId: 'top_a' });
  await assert.rejects(
    () => clientAOther.cdp('DOM.setFileInputFiles', { nodeId: 1, files: [allowedFile] }, sidA),
    /active call lease/i,
  );
  await assert.rejects(
    () => clientAOther.cdp('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: topicADir }),
    /active call lease/i,
  );
  // clientAOther ending the same callId ('c1') must NOT touch clientA's lease.
  assert.deepEqual(await clientAOther.control('call.end', { callId: 'c1' }), { ok: false });

  // clientAOther starting a lease with the SAME callId ('c1') creates its own isolated lease without touching clientA's.
  await clientAOther.control('call.begin', { callId: 'c1', tabId: tabA.tabId, roots: [topicADir] });
  await clientAOther.cdp('DOM.setFileInputFiles', { nodeId: 1, files: [allowedFile] }, sidA);
  assert.deepEqual(await clientAOther.control('call.end', { callId: 'c1' }), { ok: true });
  // After clientAOther ends its own 'c1', clientAOther loses access while clientA's 'c1' is STILL intact!
  await assert.rejects(
    () => clientAOther.cdp('DOM.setFileInputFiles', { nodeId: 1, files: [allowedFile] }, sidA),
    /active call lease/i,
  );

  await assert.rejects(() => clientA.cdp('DOM.setFileInputFiles', { nodeId: 1, files: [outsideFile] }, sidA), /outside authorized topic roots/i);
  const unnormalizedInside = join(topicADir, '..', 'topic-a', 'upload.txt');
  const cmdsBefore = pool.sentTabCommands.length;
  await clientA.cdp('DOM.setFileInputFiles', { nodeId: 1, files: [unnormalizedInside] }, sidA);
  const forwardedUpload = pool.sentTabCommands.slice(cmdsBefore).find((c) => c.method === 'DOM.setFileInputFiles');
  assert.ok(forwardedUpload);
  assert.deepEqual(forwardedUpload.params.files, [canonicalPath(allowedFile)]);
  await clientA.cdp('Page.setDownloadBehavior', { behavior: 'allow', downloadPath: topicADir }, sidA);

  // 5. Fail-closed download policy: ordinary page downloads NEVER auto-save into topic dir (even under an active lease);
  // explicit `deny` cancels them, and `default` returns to user confirmation.
  assert.deepEqual(bridge.evaluateDownloadPolicy(nonTopicHuman), { action: 'user-confirmation', reason: 'no-reliable-attribution' });
  assert.deepEqual(bridge.evaluateDownloadPolicy(tabA), { action: 'user-confirmation', reason: 'no-reliable-attribution' });
  await clientA.cdp('Browser.setDownloadBehavior', { behavior: 'deny' });
  assert.deepEqual(bridge.evaluateDownloadPolicy(tabA), { action: 'deny', reason: 'download-denied' });
  await clientA.cdp('Browser.setDownloadBehavior', { behavior: 'default' });
  assert.deepEqual(bridge.evaluateDownloadPolicy(tabA), { action: 'user-confirmation', reason: 'no-reliable-attribution' });

  await clientA.control('call.end', { callId: 'c1' });
  // Once clientA's lease ends, file upload on clientA is rejected again.
  await assert.rejects(() => clientA.cdp('DOM.setFileInputFiles', { nodeId: 1, files: [allowedFile] }, sidA), /active call lease/i);
  await clientAOther.close();

  // 6. Partition-scoped cookies + ephemeral contexts scoped per topic and auto-disposed on disconnect while adopted tab survives.
  const ephA = await clientA.cdp('Target.createBrowserContext') as { browserContextId: string };
  assert.deepEqual((await clientB.cdp('Target.getBrowserContexts')).browserContextIds, []);
  await assert.rejects(() => clientB.cdp('Storage.getCookies', { browserContextId: ephA.browserContextId }), /Unknown browserContextId/);
  await assert.rejects(() => clientB.cdp('Target.disposeBrowserContext', { browserContextId: ephA.browserContextId }), /Unknown browserContextId/);

  await clientA.cdp('Storage.setCookies', {
    browserContextId: ephA.browserContextId,
    cookies: [{ name: 'eph_tok', value: '123', url: 'https://a.example/' }],
  });
  const persistCookies = await clientA.cdp('Storage.getCookies') as { cookies: Array<{ name: string }> };
  const ephCookies = await clientA.cdp('Storage.getCookies', { browserContextId: ephA.browserContextId }) as { cookies: Array<{ name: string }> };
  assert.equal(persistCookies.cookies.some((c) => c.name === 'eph_tok'), false);
  assert.equal(ephCookies.cookies.some((c) => c.name === 'eph_tok'), true);

  // Mark tabA adopted by human, start a lease & ephemeral tab on clientA, then disconnect clientA.
  tabA.adoptedByHuman = true;
  await clientA.cdp('Target.createTarget', { url: 'https://a.example/eph', browserContextId: ephA.browserContextId });
  await clientA.control('call.begin', { callId: 'c-drop', tabId: tabA.tabId, roots: [topicADir] });
  await clientA.close();
  await new Promise((r) => setTimeout(r, 80));

  assert.equal(pool.listEphemeralContexts('top_a').length, 0);
  assert.ok(pool.tabs.has(tabA.tabId), 'adopted human tab must survive disconnect');

  // Control connection closeAgentTabs preserves adopted tabA while closing unadopted tabB.
  const ctrl = await connectBridge(socketPath);
  suite.after(() => ctrl.close());
  await ctrl.auth({ key, role: 'control' });
  const reapA = await ctrl.control('closeAgentTabs', { topicId: 'top_a' }, true) as { closed: number; kept: number };
  const reapB = await ctrl.control('closeAgentTabs', { topicId: 'top_b' }, true) as { closed: number; kept: number };
  assert.deepEqual({ closed: reapA.closed, kept: reapA.kept }, { closed: 0, kept: 1 });
  assert.deepEqual({ closed: reapB.closed, kept: reapB.kept }, { closed: 1, kept: 0 });
  assert.ok(pool.tabs.has(tabA.tabId));
  assert.equal(pool.tabs.has(tabB.tabId), false);
});

test('cdp-bridge never unlinks an endpoint it failed to acquire (existing file or live socket)', { skip: process.platform === 'win32' }, async (suite) => {
  const scratch = mkdtempSync(join(tmpdir(), 'hl-cdp-own-'));
  suite.after(() => rmSync(scratch, { recursive: true, force: true }));
  const key = randomBytes(32).toString('base64url');

  // 1. Existing regular file at socketPath: start() must fail and close() must NOT delete the file!
  const filePath = join(scratch, 'run', 'browser.sock');
  mkdirSync(join(scratch, 'run'), { recursive: true });
  writeFileSync(filePath, 'do-not-delete');
  const bridgeOnFile = createCdpBridge({ pool: makeMockPool(), key, socketPath: filePath });
  await assert.rejects(() => bridgeOnFile.start(), /not a socket/i);
  await bridgeOnFile.close();
  assert.equal(existsSync(filePath), true);
  assert.equal(readFileSync(filePath, 'utf8'), 'do-not-delete');

  // 2. Existing live socket owned by bridge1: bridge2.start() must fail and bridge2.close() must leave bridge1 intact!
  const livePath = join(scratch, 'live', 'browser.sock');
  const bridge1 = createCdpBridge({ pool: makeMockPool(), key, socketPath: livePath });
  await bridge1.start();
  suite.after(() => bridge1.close());

  const bridge2 = createCdpBridge({ pool: makeMockPool(), key, socketPath: livePath });
  await assert.rejects(() => bridge2.start(), /still listening/i);
  await bridge2.close();
  assert.equal(existsSync(livePath), true);

  // bridge1 still accepts authenticated connections!
  const client = await connectBridge(livePath);
  suite.after(() => client.close());
  const ok = await client.auth({ key, role: 'control' });
  assert.equal(ok.type, 'auth_ok');
});

test('browser-pool tracks real before-mouse-event adoption, protects adopted tabs on reap, and never auto-writes page downloads into topic dir', async (suite) => {
  const scratch = mkdtempSync(join(tmpdir(), 'hl-pool-mouse-'));
  suite.after(() => rmSync(scratch, { recursive: true, force: true }));
  const topicDir = join(scratch, 'topic');
  mkdirSync(topicDir, { recursive: true });

  // Minimal Electron doubles verifying browser-pool.mjs real event wiring without a GUI.
  class FakeBaseWindow extends EventEmitter {
    destroyed = false;
    children = new Set<unknown>();
    contentView = {
      addChildView: (v: unknown) => { this.children.add(v); },
      removeChildView: (v: unknown) => { this.children.delete(v); },
    };
    isDestroyed() { return this.destroyed; }
    destroy() { this.destroyed = true; this.emit('closed'); }
    close() { this.destroy(); }
    getContentBounds() { return { x: 0, y: 0, width: 800, height: 600 }; }
  }

  class FakeWebContents extends EventEmitter {
    destroyed = false;
    url = 'about:blank';
    attached = false;
    debugger = Object.assign(new EventEmitter(), {
      isAttached: () => this.attached,
      attach: () => { this.attached = true; },
      detach: () => { this.attached = false; },
      sendCommand: async (method: string, params: Record<string, unknown> = {}) => {
        if (method === 'Target.getTargetInfo') return { targetInfo: { targetId: `t-${Math.random().toString(36).slice(2)}`, url: this.url, title: 'T' } };
        if (method === 'Input.dispatchMouseEvent' && params.type === 'mousePressed') {
          // Simulate Chromium emitting before-mouse-event synchronously at the CDP coordinates.
          this.emit('before-mouse-event', {}, { type: 'mouseDown', x: params.x, y: params.y });
          if (params.x === 77) {
            // Simulate an OVERLAPPING real human mouseDown at different coordinates while CDP dispatch is still in flight!
            this.emit('before-mouse-event', {}, { type: 'mouseDown', x: 250, y: 180 });
          }
        }
        return {};
      },
    });
    isDestroyed() { return this.destroyed; }
    getURL() { return this.url; }
    getTitle() { return 'T'; }
    setWindowOpenHandler() {}
    async loadURL(u: string) { this.url = u; }
    close() { this.destroyed = true; this.emit('destroyed'); }
  }

  class FakeWebContentsView {
    webContents = new FakeWebContents();
    setBounds() {}
  }

  const sessions = new Map<string, EventEmitter>();
  const fakeSession = {
    fromPartition(partition: string) {
      let s = sessions.get(partition);
      if (!s) {
        const created = Object.assign(new EventEmitter(), {
          setPermissionRequestHandler() {},
          setPermissionCheckHandler() {},
          setDevicePermissionHandler() {},
          webRequest: { onBeforeRequest() {} },
          getUserAgent: () => 'FakeElectron',
          cookies: { get: async () => [], set: async () => {} },
          clearStorageData: async () => {},
          clearCache: async () => {},
        });
        sessions.set(partition, created);
        s = created;
      }
      return s;
    },
  };

  const telemetry: Array<Record<string, unknown>> = [];
  const pool = createBrowserPool({
    BaseWindow: FakeBaseWindow,
    WebContentsView: FakeWebContentsView,
    session: fakeSession,
    shell: { openExternal() {} },
    here: scratch,
    smoke: false,
    onDownloadTelemetry: (t: Record<string, unknown>) => telemetry.push(t),
  });
  const key = randomBytes(32).toString('base64url');
  const socketPath = resolveBrowserSocketPath(scratch);
  const bridge = createCdpBridge({ pool, key, socketPath });
  await bridge.start();
  suite.after(async () => { await bridge.close(); pool.dispose(); });

  const client = await connectBridge(socketPath);
  suite.after(() => client.close());
  await client.auth({ key, role: 'cdp', topicId: 'top_m' });
  await client.cdp('Target.setAutoAttach', { autoAttach: true, flatten: true });

  const hostWin = new FakeBaseWindow();
  const created1 = await client.cdp('Target.createTarget', { url: 'https://a.example/' });
  const created2 = await client.cdp('Target.createTarget', { url: 'https://b.example/' });
  const listed = await client.control('listTabs') as Array<{ tabId: number; targetId: string; sessionId: string; adoptedByHuman: boolean }>;
  const meta1 = listed.find((t) => t.targetId === created1.targetId)!;
  const meta2 = listed.find((t) => t.targetId === created2.targetId)!;
  const entry1 = pool.getEntry(meta1.tabId);
  pool.attachViewToHostWindow(meta1.tabId, hostWin);

  // 1. Single CDP mouse click on visible tab matches its exact token and must NOT adopt it.
  await client.cdp('Input.dispatchMouseEvent', { type: 'mousePressed', x: 10, y: 10, button: 'left' }, meta1.sessionId);
  assert.equal(entry1.adoptedByHuman, false);
  assert.equal(entry1.lastHumanInputAt, 0);

  // 2. Active lease + timer OR user-gesture download: NEVER calls setSavePath (stays on OS confirmation, never writes to topicDir)!
  await client.control('call.begin', { callId: 'dl-1', tabId: meta1.tabId, roots: [topicDir] });
  const persistSess = sessions.get(PERSIST_BROWSER_PARTITION)!;
  const makeDownloadItem = (name: string, hasUserGesture: boolean) => {
    const state = { savedTo: null as string | null, canceled: false };
    const item = Object.assign(new EventEmitter(), {
      getFilename: () => name,
      getURL: () => `https://a.example/${name}`,
      getURLChain: () => [`https://a.example/${name}`],
      hasUserGesture: () => hasUserGesture,
      getTotalBytes: () => 5,
      getReceivedBytes: () => 5,
      setSavePath: (p: string) => { state.savedTo = p; },
      cancel: () => { state.canceled = true; },
    });
    return { item, state };
  };

  const dTimer = makeDownloadItem('timer.txt', false);
  persistSess.emit('will-download', {}, dTimer.item, entry1.wc);
  assert.equal(dTimer.state.savedTo, null);
  assert.equal(dTimer.state.canceled, false);
  assert.equal(telemetry.at(-1)?.action, 'user-confirmation');
  assert.equal(telemetry.at(-1)?.reason, 'no-reliable-attribution');

  await client.cdp('Input.dispatchMouseEvent', { type: 'mousePressed', x: 10, y: 10, button: 'left' }, meta1.sessionId);
  const dGesture = makeDownloadItem('clicked.txt', true);
  persistSess.emit('will-download', {}, dGesture.item, entry1.wc);
  assert.equal(dGesture.state.savedTo, null);
  assert.equal(dGesture.state.canceled, false);
  assert.equal(telemetry.at(-1)?.action, 'user-confirmation');
  assert.equal(telemetry.at(-1)?.reason, 'no-reliable-attribution');
  assert.equal(existsSync(join(topicDir, 'tmp', 'browser')), false);

  // Explicit Browser.setDownloadBehavior(deny) cancels downloads on that topic.
  await client.cdp('Browser.setDownloadBehavior', { behavior: 'deny' });
  const dDenied = makeDownloadItem('blocked.txt', true);
  persistSess.emit('will-download', {}, dDenied.item, entry1.wc);
  assert.equal(dDenied.state.savedTo, null);
  assert.equal(dDenied.state.canceled, true);
  assert.equal(telemetry.at(-1)?.action, 'denied');
  await client.cdp('Browser.setDownloadBehavior', { behavior: 'default' });
  await client.control('call.end', { callId: 'dl-1' });

  // 3. Overlapping real human mouseDown DURING an in-flight CDP mousePressed (x=77 triggers second mouseDown at 250,180)
  //    MUST NOT be swallowed: it adopts the tab immediately!
  await client.cdp('Input.dispatchMouseEvent', { type: 'mousePressed', x: 77, y: 10, button: 'left' }, meta1.sessionId);
  assert.equal(entry1.adoptedByHuman, true);
  assert.ok(entry1.lastHumanInputAt > 0);

  // 4. Real mouseDown on an ephemeral tab must NOT adopt it.
  const eph = await client.cdp('Target.createBrowserContext') as { browserContextId: string };
  const ephCreated = await client.cdp('Target.createTarget', { url: 'about:blank', browserContextId: eph.browserContextId });
  const ephMeta = (await client.control('listTabs') as Array<{ tabId: number; targetId: string }>).find((t) => t.targetId === ephCreated.targetId)!;
  const ephEntry = pool.getEntry(ephMeta.tabId);
  pool.attachViewToHostWindow(ephMeta.tabId, hostWin);
  ephEntry.wc.emit('before-mouse-event', {}, { type: 'mouseDown' });
  assert.equal(ephEntry.adoptedByHuman, false);

  // 5. Auto-reap (closeAgentTabs) keeps mouse-adopted meta1, closes unadopted meta2 and ephemeral tab.
  const reaped = await client.control('closeAgentTabs') as { closed: number; kept: number; disposedEphemerals: number };
  assert.equal(reaped.kept, 1);
  assert.equal(reaped.closed, 2);
  assert.equal(reaped.disposedEphemerals, 1);
  assert.ok(pool.getEntry(meta1.tabId));
  assert.equal(pool.getEntry(meta2.tabId), null);
  assert.equal(pool.getEntry(ephMeta.tabId), null);
});

test('cdp-bridge detaches debuggers when last topic client leaves so reconnecting workers get fresh CDP domains without closing tabs', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'hl-bridge-reconnect-'));
  const key = randomBytes(32).toString('base64url');
  const socketPath = resolveBrowserSocketPath(dir);
  let attachCount = 0;

  class FakeBaseWindow extends EventEmitter {
    destroyed = false;
    contentView = { addChildView() {}, removeChildView() {} };
    isDestroyed() { return this.destroyed; }
    close() { this.destroyed = true; this.emit('closed'); }
    destroy() { this.destroyed = true; this.emit('closed'); }
  }
  class FakeDebugger extends EventEmitter {
    attached = false;
    attach() { this.attached = true; attachCount++; }
    detach() { this.attached = false; this.emit('detach'); }
    isAttached() { return this.attached; }
    async sendCommand(method: string) {
      if (method === 'Target.getTargetInfo') {
        return { targetInfo: { targetId: 'T-reconn', type: 'page', title: 'R', url: 'https://reconn.example/', browserContextId: 'persist-ctx' } };
      }
      return {};
    }
  }
  class FakeWebContents extends EventEmitter {
    debugger = new FakeDebugger();
    destroyed = false;
    url = 'about:blank';
    isDestroyed() { return this.destroyed; }
    getURL() { return this.url; }
    getTitle() { return 'R'; }
    setWindowOpenHandler() {}
    async loadURL(u: string) { this.url = u; }
    close() { this.destroyed = true; this.emit('destroyed'); }
  }
  class FakeWebContentsView {
    webContents = new FakeWebContents();
    setBounds() {}
  }
  const fakeSession = {
    fromPartition() {
      return Object.assign(new EventEmitter(), {
        setPermissionRequestHandler() {},
        setPermissionCheckHandler() {},
        setDevicePermissionHandler() {},
        webRequest: { onBeforeRequest() {} },
        getUserAgent: () => 'FakeElectron',
        cookies: { get: async () => [], set: async () => {} },
        clearStorageData: async () => {},
        clearCache: async () => {},
      });
    },
  };

  const pool = createBrowserPool({
    BaseWindow: FakeBaseWindow,
    WebContentsView: FakeWebContentsView,
    session: fakeSession,
    shell: { openExternal() {} },
    here: dir,
    smoke: true,
  });
  const bridge = createCdpBridge({ pool, key, socketPath });
  await bridge.start();
  t.after(async () => {
    await bridge.close();
    pool.dispose();
    rmSync(dir, { recursive: true, force: true });
  });

  // 1. First client connects to top_R and creates a tab.
  const first = await connectBridge(socketPath);
  await first.auth({ key, role: 'cdp', topicId: 'top_R' });
  await first.cdp('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
  const created = await first.cdp('Target.createTarget', { url: 'https://reconn.example/' });
  const tabs = await first.control('listTabs') as Array<{ tabId: number; targetId: string; sessionId: string }>;
  const tabMeta = tabs.find((one) => one.targetId === created.targetId)!;
  const entry = pool.getEntry(tabMeta.tabId);
  assert.equal(entry.wc.debugger.isAttached(), true);
  assert.equal(attachCount, 1);

  // 2. While a second client is attached to the same topic, closing the first keeps debugger attached.
  const second = await connectBridge(socketPath);
  await second.auth({ key, role: 'cdp', topicId: 'top_R' });
  await second.cdp('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
  first.close();
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(entry.wc.debugger.isAttached(), true);
  assert.ok(pool.getEntry(tabMeta.tabId));

  // 3. Closing the last client detaches wc.debugger while preserving the tab.
  second.close();
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(entry.wc.debugger.isAttached(), false, 'debugger detached once last topic client disconnected');
  assert.ok(pool.getEntry(tabMeta.tabId), 'tab itself is preserved after debugger detach');

  // 4. Fresh reconnecting worker re-attaches cleanly with a fresh debugger session, and
  //    Runtime.enable waits until an in-flight Page.getFrameTree reply has been sent.
  const reconnected = await connectBridge(socketPath);
  t.after(() => reconnected.close());
  await reconnected.auth({ key, role: 'cdp', topicId: 'top_R' });
  await reconnected.cdp('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
  const tabs2 = await reconnected.control('listTabs') as Array<{ tabId: number; targetId: string; sessionId: string }>;
  const tabMeta2 = tabs2.find((one) => one.tabId === tabMeta.tabId)!;
  assert.ok(tabMeta2.sessionId && tabMeta2.sessionId !== tabMeta.sessionId);
  assert.equal(entry.wc.debugger.isAttached(), true);
  assert.equal(attachCount, 2);

  const order: string[] = [];
  const origCmd = entry.wc.debugger.sendCommand.bind(entry.wc.debugger);
  entry.wc.debugger.sendCommand = async (method: string) => {
    if (method === 'Page.getFrameTree') {
      await new Promise((r) => setTimeout(r, 25));
      order.push('getFrameTree:done');
      return { frameTree: { frame: { id: 'F1', url: 'https://reconn.example/' } } };
    }
    if (method === 'Runtime.enable') {
      order.push('runtimeEnable:start');
      return {};
    }
    return await origCmd(method);
  };
  await Promise.all([
    reconnected.cdp('Page.getFrameTree', {}, tabMeta2.sessionId),
    reconnected.cdp('Runtime.enable', {}, tabMeta2.sessionId),
  ]);
  assert.deepEqual(order, ['getFrameTree:done', 'runtimeEnable:start']);
});

test('browser-pool coalesces concurrent attachTab calls and cancels stale in-flight attach on disconnect before reconnect', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'hl-bridge-attach-race-'));
  const key = randomBytes(32).toString('base64url');
  const socketPath = resolveBrowserSocketPath(dir);
  let attachCalls = 0;
  let getTargetInfoGate: (() => void) | null = null;
  let getTargetInfoEntered: (() => void) | null = null;

  class FakeBaseWindow extends EventEmitter {
    destroyed = false;
    contentView = { addChildView() {}, removeChildView() {} };
    isDestroyed() { return this.destroyed; }
    close() { this.destroyed = true; this.emit('closed'); }
    destroy() { this.destroyed = true; this.emit('closed'); }
  }
  class FakeDebugger extends EventEmitter {
    attached = false;
    attach() { this.attached = true; attachCalls++; }
    detach() { this.attached = false; this.emit('detach'); }
    isAttached() { return this.attached; }
    async sendCommand(method: string) {
      if (method === 'Target.getTargetInfo') {
        if (getTargetInfoGate) {
          getTargetInfoEntered?.();
          await new Promise<void>((resolve) => {
            const release = getTargetInfoGate!;
            getTargetInfoGate = null;
            void release;
            (this as unknown as { _releaseGate?: () => void })._releaseGate = resolve;
          });
        }
        return { targetInfo: { targetId: 'T-race', type: 'page', title: 'Race', url: 'https://race.example/', browserContextId: 'persist-ctx' } };
      }
      return {};
    }
  }
  class FakeWebContents extends EventEmitter {
    debugger = new FakeDebugger();
    destroyed = false;
    url = 'about:blank';
    isDestroyed() { return this.destroyed; }
    getURL() { return this.url; }
    getTitle() { return 'Race'; }
    setWindowOpenHandler() {}
    async loadURL(u: string) { this.url = u; }
    close() { this.destroyed = true; this.emit('destroyed'); }
  }
  class FakeWebContentsView {
    webContents = new FakeWebContents();
    setBounds() {}
  }
  const fakeSession = {
    fromPartition() {
      return Object.assign(new EventEmitter(), {
        setPermissionRequestHandler() {},
        setPermissionCheckHandler() {},
        setDevicePermissionHandler() {},
        webRequest: { onBeforeRequest() {} },
        getUserAgent: () => 'FakeElectron',
        cookies: { get: async () => [], set: async () => {} },
        clearStorageData: async () => {},
        clearCache: async () => {},
      });
    },
  };

  const pool = createBrowserPool({
    BaseWindow: FakeBaseWindow,
    WebContentsView: FakeWebContentsView,
    session: fakeSession,
    shell: { openExternal() {} },
    here: dir,
    smoke: true,
  });
  const bridge = createCdpBridge({ pool, key, socketPath });
  await bridge.start();
  t.after(async () => {
    await bridge.close();
    pool.dispose();
    rmSync(dir, { recursive: true, force: true });
  });

  // 1. Create a tab without attaching yet, then issue two parallel Target.setAutoAttach(true) calls
  //    while Target.getTargetInfo is held open: both MUST coalesce into ONE attach & ONE sessionId!
  const entry = pool.createTab({ url: 'https://race.example/', topicId: 'top_race', origin: 'agent', mode: 'parked' });
  const c1 = await connectBridge(socketPath);
  const c2 = await connectBridge(socketPath);
  t.after(() => { c1.close(); c2.close(); });
  await Promise.all([
    c1.auth({ key, role: 'cdp', topicId: 'top_race' }),
    c2.auth({ key, role: 'cdp', topicId: 'top_race' }),
  ]);

  let releaseTargetInfo!: () => void;
  const entered = new Promise<void>((resolve) => { getTargetInfoEntered = resolve; });
  getTargetInfoGate = () => {};
  const auto1 = c1.cdp('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
  const auto2 = c2.cdp('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
  await entered;
  releaseTargetInfo = (entry.wc.debugger as unknown as { _releaseGate: () => void })._releaseGate;
  releaseTargetInfo();
  await Promise.all([auto1, auto2]);

  assert.equal(attachCalls, 1, 'parallel attachTab must attach debugger only once');
  const attached1 = c1.events.filter((e: Record<string, unknown>) => e.method === 'Target.attachedToTarget');
  const attached2 = c2.events.filter((e: Record<string, unknown>) => e.method === 'Target.attachedToTarget');
  assert.equal(attached1.length, 1, `c1 should receive exactly one attachedToTarget: ${JSON.stringify(attached1)}`);
  assert.equal(attached2.length, 1, `c2 should receive exactly one attachedToTarget: ${JSON.stringify(attached2)}`);
  const sid1 = (attached1[0]!.params as { sessionId: string }).sessionId;
  const sid2 = (attached2[0]!.params as { sessionId: string }).sessionId;
  assert.equal(sid1, sid2, 'both clients must receive the exact same sessionId');
  // Both clients can route commands using that single sessionId!
  await c1.cdp('Page.enable', {}, sid1);
  await c2.cdp('Page.enable', {}, sid2);

  // Cleanly detach by closing both clients.
  c1.close();
  c2.close();
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(entry.wc.debugger.isAttached(), false);
  assert.equal(entry.sessionId, null);

  // 2. Disconnect WHILE attachTab is still in flight (awaiting Target.getTargetInfo), then reconnect:
  //    the stale attach must not publish a zombie sessionId, and the reconnecting client must attach cleanly!
  const c3 = await connectBridge(socketPath);
  await c3.auth({ key, role: 'cdp', topicId: 'top_race' });
  const enteredMid = new Promise<void>((resolve) => { getTargetInfoEntered = resolve; });
  getTargetInfoGate = () => {};
  const inFlightAuto = c3.cdp('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }).catch(() => {});
  await enteredMid;
  const releaseStale = (entry.wc.debugger as unknown as { _releaseGate: () => void })._releaseGate;
  // Disconnect c3 BEFORE Target.getTargetInfo returns!
  c3.close();
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(entry.wc.debugger.isAttached(), false);
  // Now resolve the stale Target.getTargetInfo promise.
  releaseStale();
  await inFlightAuto;
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(entry.sessionId, null, 'stale mid-disconnect attach must not publish a sessionId');

  // Reconnect with c4: must attach cleanly with a single valid, routable sessionId!
  const c4 = await connectBridge(socketPath);
  await c4.auth({ key, role: 'cdp', topicId: 'top_race' });
  await c4.cdp('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
  const attached4 = c4.events.filter((e: Record<string, unknown>) => e.method === 'Target.attachedToTarget');
  assert.equal(attached4.length, 1);
  const sid4 = (attached4[0]!.params as { sessionId: string }).sessionId;
  assert.equal(sid4, entry.sessionId);
  await c4.cdp('Page.enable', {}, sid4);
  c4.close();
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(entry.wc.debugger.isAttached(), false);

  // 3. Overlapping reconnect + old disconnect while BOTH connections are waiting on the SAME in-flight
  //    attachTab (before either reaches state.autoAttach = true): closing the older connection must NOT
  //    detach the topic debugger or abort the surviving connection with "Tab detached during attach"!
  const cOld = await connectBridge(socketPath);
  const cNew = await connectBridge(socketPath);
  t.after(() => { cOld.close(); cNew.close(); });
  await Promise.all([
    cOld.auth({ key, role: 'cdp', topicId: 'top_race' }),
    cNew.auth({ key, role: 'cdp', topicId: 'top_race' }),
  ]);
  const enteredOverlap = new Promise<void>((resolve) => { getTargetInfoEntered = resolve; });
  getTargetInfoGate = () => {};
  const oldAuto = cOld.cdp('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }).catch(() => {});
  const newAuto = cNew.cdp('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
  await enteredOverlap;
  // Let both requests settle onto the shared in-flight attachTab before disconnecting cOld.
  await new Promise((r) => setTimeout(r, 20));
  const releaseOverlap = (entry.wc.debugger as unknown as { _releaseGate: () => void })._releaseGate;
  cOld.close();
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(entry.wc.debugger.isAttached(), true, 'surviving pending-attach client must prevent topic detach');
  releaseOverlap();
  await Promise.all([oldAuto, newAuto]);

  const attachedNew = cNew.events.filter((e: Record<string, unknown>) => e.method === 'Target.attachedToTarget');
  assert.equal(attachedNew.length, 1, `surviving client should receive one attachedToTarget: ${JSON.stringify(attachedNew)}`);
  const sidNew = (attachedNew[0]!.params as { sessionId: string }).sessionId;
  assert.equal(sidNew, entry.sessionId);
  await cNew.cdp('Page.enable', {}, sidNew);

  // Closing the surviving client finally detaches the topic debugger cleanly.
  cNew.close();
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(entry.wc.debugger.isAttached(), false);
  assert.equal(entry.sessionId, null);
});

test('browser-pool Step 3 lifecycle: dock/freeze/fallback, lossless popOut/dockBack, standalone adopt into topic, ephemeral normal copy, and safe state snapshots', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'hl-bridge-step3-'));
  const key = randomBytes(32).toString('base64url');
  const socketPath = resolveBrowserSocketPath(dir);

  const openedExternal: string[] = [];
  const snapshots: Array<Record<string, unknown>> = [];
  const focusRequests: Array<{ topicId: string; tabId: number }> = [];
  const orderLog: string[] = [];
  const beforeRequestHandlers: Array<(details: Record<string, unknown>, cb: (res: { cancel?: boolean }) => void) => void> = [];
  let failCapture = false;
  let captureGate: (() => void) | null = null;
  let captureEntered: (() => void) | null = null;

  class FakeBaseWindow extends EventEmitter {
    destroyed = false;
    shown = false;
    bounds = { x: 0, y: 0, width: 1200, height: 800 };
    children = new Set<unknown>();
    contentView = {
      addChildView: (v: unknown) => { this.children.add(v); },
      removeChildView: (v: unknown) => { this.children.delete(v); },
    };
    isDestroyed() { return this.destroyed; }
    show() { this.shown = true; }
    focus() {}
    close() { if (!this.destroyed) { this.destroyed = true; this.emit('closed'); } }
    destroy() { this.close(); }
    getContentBounds() { return this.bounds; }
  }

  class FakeWebContents extends EventEmitter {
    destroyed = false;
    url = 'about:blank';
    title = '';
    loading = false;
    devTools = false;
    attached = false;
    sent: Array<{ ch: string; payload: unknown }> = [];
    history: string[] = [];
    histAt = -1;
    navigationHistory = {
      canGoBack: () => this.histAt > 0,
      canGoForward: () => this.histAt >= 0 && this.histAt < this.history.length - 1,
      goBack: () => { if (this.histAt > 0) { this.histAt--; this.url = this.history[this.histAt]!; this.emit('did-navigate'); } },
      goForward: () => { if (this.histAt < this.history.length - 1) { this.histAt++; this.url = this.history[this.histAt]!; this.emit('did-navigate'); } },
    };
    debugger = Object.assign(new EventEmitter(), {
      isAttached: () => this.attached,
      attach: () => { this.attached = true; },
      detach: () => { this.attached = false; this.emit('detach'); },
      sendCommand: async (method: string) => {
        if (method === 'Target.getTargetInfo') return { targetInfo: { targetId: `t-${Math.random().toString(36).slice(2)}`, url: this.url, title: this.title || 'T' } };
        return {};
      },
    });
    windowOpenHandler: ((details: { url: string }) => { action: string; overrideBrowserWindowOptions?: Record<string, unknown> }) | null = null;
    isDestroyed() { return this.destroyed; }
    isLoading() { return this.loading; }
    getURL() { return this.url; }
    getTitle() { return this.title; }
    setWindowOpenHandler(fn: (details: { url: string }) => { action: string; overrideBrowserWindowOptions?: Record<string, unknown> }) { this.windowOpenHandler = fn; }
    async loadURL(u: string) {
      this.url = u;
      this.title = `Title(${u})`;
      this.history = this.history.slice(0, this.histAt + 1).concat([u]);
      this.histAt = this.history.length - 1;
      this.emit('did-navigate');
    }
    async loadFile() { this.emit('did-finish-load'); }
    reload() { this.emit('did-stop-loading'); }
    stop() { this.loading = false; this.emit('did-stop-loading'); }
    send(ch: string, payload: unknown) { this.sent.push({ ch, payload }); }
    isDevToolsOpened() { return this.devTools; }
    getType() { return 'window'; }
    openDevTools() { this.devTools = true; this.emit('devtools-opened'); }
    closeDevTools() { this.devTools = false; this.emit('devtools-closed'); }
    async capturePage() {
      if (captureGate) {
        captureEntered?.();
        await new Promise<void>((resolve) => {
          captureGate = resolve;
        });
      }
      if (failCapture) throw new Error('UnknownVizError');
      return { isEmpty: () => false, toDataURL: () => 'data:image/png;base64,ZmFrZQ==' };
    }
    close() { if (!this.destroyed) { this.destroyed = true; this.emit('destroyed'); } }
  }

  class FakeWebContentsView {
    webContents = new FakeWebContents();
    lastBounds: Record<string, number> | null = null;
    setBounds(b: Record<string, number>) { this.lastBounds = b; }
  }

  const fakeSession = {
    fromPartition() {
      return Object.assign(new EventEmitter(), {
        setPermissionRequestHandler() {},
        setPermissionCheckHandler() {},
        setDevicePermissionHandler() {},
        webRequest: {
          onBeforeRequest(fn: (details: Record<string, unknown>, cb: (res: { cancel?: boolean }) => void) => void) {
            beforeRequestHandlers.push(fn);
          },
        },
        getUserAgent: () => 'FakeElectron',
        cookies: { get: async () => [], set: async () => {} },
        clearStorageData: async () => {},
        clearCache: async () => {},
      });
    },
  };

  const pool = createBrowserPool({
    BaseWindow: FakeBaseWindow,
    WebContentsView: FakeWebContentsView,
    session: fakeSession,
    shell: { openExternal: (u: string) => openedExternal.push(u) },
    here: dir,
    smoke: true,
    zh: true,
    onStateChange: (s: Record<string, unknown>) => {
      snapshots.push(s);
      orderLog.push(`state:${String((s as { revision?: number }).revision ?? '')}`);
    },
    onFocusTopicTab: (f: { topicId: string; tabId: number }) => {
      focusRequests.push(f);
      orderLog.push(`focus:${f.topicId}:${f.tabId}`);
    },
  });
  const bridge = createCdpBridge({ pool, key, socketPath });
  await bridge.start();
  t.after(async () => {
    await bridge.close();
    pool.dispose();
    rmSync(dir, { recursive: true, force: true });
  });

  const mainWin = new FakeBaseWindow();
  const cdp = await connectBridge(socketPath);
  t.after(() => cdp.close());
  await cdp.auth({ key, role: 'cdp', topicId: 'top_s3' });
  await cdp.cdp('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });

  // 1. Agent creates a tab -> CDP auto-attaches; snapshot contains safe fields only (no sessionId/targetId/partition).
  const created = await cdp.cdp('Target.createTarget', { url: 'https://agent.example/login' });
  const snap1 = pool.getStateSnapshot();
  assert.equal(snap1.tabs.length, 1);
  const agentTab = snap1.tabs[0]!;
  assert.equal(agentTab.topicId, 'top_s3');
  assert.equal(agentTab.origin, 'agent');
  assert.equal(agentTab.adoptedByHuman, false);
  assert.equal(agentTab.activeAgent, true);
  assert.equal('sessionId' in agentTab, false);
  assert.equal('targetId' in agentTab, false);
  assert.equal('partition' in agentTab, false);

  const entry = pool.getEntry(agentTab.tabId)!;
  const origView = entry.view;
  const origSessionId = entry.sessionId;
  assert.ok(origSessionId);

  // 2. Dock clamps bounds to mainWindow and sets mode='docked'; freeze captures PNG then parks; failed capture still parks.
  const docked = pool.dockTab(agentTab.tabId, mainWin, { x: 400, y: 100, width: 2000, height: 900 });
  assert.equal(docked.ok, true);
  assert.deepEqual(docked.bounds, { x: 400, y: 100, width: 800, height: 700 });
  assert.equal(mainWin.children.has(origView), true);
  assert.equal(entry.mode, 'docked');

  const frozenOk = await pool.freezeDockedTab(agentTab.tabId);
  assert.equal(frozenOk.image, 'data:image/png;base64,ZmFrZQ==');
  assert.equal(entry.mode, 'parked');
  assert.equal(mainWin.children.has(origView), false);

  pool.dockTab(agentTab.tabId, mainWin, { x: 100, y: 50, width: 600, height: 500 });
  failCapture = true;
  const frozenFallback = await pool.freezeDockedTab(agentTab.tabId);
  assert.equal(frozenFallback.image, null, 'capture failure falls back to solid placeholder');
  assert.equal(entry.mode, 'parked', 'capture failure must still park native view so overlays are never occluded');
  failCapture = false;

  // 2b. Rapid overlay open/close race: dockTab arriving BEFORE capturePage() finishes MUST supersede freeze
  //     so the stale freeze completion never parks the restored tab!
  pool.dockTab(agentTab.tabId, mainWin, { x: 100, y: 50, width: 600, height: 500 });
  const enteredCapture = new Promise<void>((resolve) => { captureEntered = resolve; });
  captureGate = () => {};
  const inFlightFreeze = pool.freezeDockedTab(agentTab.tabId);
  await enteredCapture;
  const releaseCapture = captureGate!;
  captureGate = null;
  // Overlay closes before capturePage() finishes -> re-dock immediately!
  const redocked = pool.dockTab(agentTab.tabId, mainWin, { x: 100, y: 50, width: 600, height: 500 });
  assert.equal(redocked.ok, true);
  releaseCapture();
  const freezeRes = await inFlightFreeze;
  assert.equal(freezeRes.superseded, true);
  assert.equal(entry.mode, 'docked', 'stale freeze must never park a tab restored by a newer dockTab');
  assert.equal(mainWin.children.has(origView), true);

  // 3. Lossless popOut -> dockBack preserves EXACT SAME WebContentsView, WebContents, and CDP sessionId!
  const popped = pool.popOutTab(agentTab.tabId);
  assert.equal(popped.ok, true);
  assert.equal(entry.mode, 'window');
  assert.equal(entry.adoptedByHuman, true, 'popping out a persist:browser tab adopts it');
  assert.equal(entry.view, origView);
  assert.equal(entry.sessionId, origSessionId);
  assert.equal(pool.dockTab(agentTab.tabId, mainWin, { x: 100, y: 50, width: 600, height: 500 }).ok, false, 'dockTab must not steal an explicitly popped-out window');
  await cdp.cdp('Page.enable', {}, origSessionId); // CDP stays alive while popped out!

  const dockedBack = pool.dockBackTab(agentTab.tabId);
  assert.equal(dockedBack.ok, true);
  assert.equal(entry.wc.isDestroyed(), false, 'dockBack must NOT destroy the tab when closing detached window');
  assert.equal(entry.view, origView);
  assert.equal(entry.sessionId, origSessionId);
  assert.equal(focusRequests.at(-1)?.tabId, agentTab.tabId);
  assert.equal(focusRequests.at(-1)?.topicId, 'top_s3');
  await cdp.cdp('Page.enable', {}, origSessionId); // CDP still alive after docking back!

  // 4. Navigation, DevTools toggle, external open.
  pool.navigateTab(agentTab.tabId, 'https://agent.example/dashboard');
  assert.equal(entry.wc.navigationHistory.canGoBack(), true);
  pool.goBackTab(agentTab.tabId);
  assert.equal(entry.wc.getURL(), 'https://agent.example/login');
  pool.goForwardTab(agentTab.tabId);
  assert.equal(entry.wc.getURL(), 'https://agent.example/dashboard');
  const dtOn = pool.toggleDevTools(agentTab.tabId);
  assert.equal(dtOn.open, true);
  // 4b. Session webRequest must allow Electron's internal remote/devtools frontend (devtools://devtools/ & devtools://theme/)
  //     while strictly blocking registered page tabs, unregistered window WebContents, WebContents-less requests, and chrome/file/hostlet!
  assert.ok(beforeRequestHandlers.length >= 1);
  const checkBeforeRequest = (details: Record<string, unknown>): boolean => {
    let allowed = false;
    beforeRequestHandlers[0]!(details, (res) => { allowed = !res.cancel; });
    return allowed;
  };
  const fakeRemoteDtWc = { getType: () => 'remote' };
  const fakeWindowWc = { getType: () => 'window' };
  assert.equal(checkBeforeRequest({ url: 'devtools://devtools/bundled/devtools_app.html', webContents: fakeRemoteDtWc }), true, 'remote DevTools frontend must load bundled DevTools UI');
  assert.equal(checkBeforeRequest({ url: 'devtools://theme/colors.css?sets=ui,chrome', webContents: fakeRemoteDtWc }), true, 'remote DevTools frontend must load theme CSS');
  assert.equal(checkBeforeRequest({ url: 'devtools://devtools/bundled/devtools_app.html', webContents: entry.wc }), false, 'registered page tab must NEVER load devtools://');
  assert.equal(checkBeforeRequest({ url: 'devtools://devtools/bundled/devtools_app.html', webContents: fakeWindowWc }), false, 'window WebContents must NEVER load devtools://');
  assert.equal(checkBeforeRequest({ url: 'devtools://devtools/bundled/devtools_app.html', webContents: undefined }), false, 'WebContents-less request (e.g. ServiceWorker) must NEVER load devtools://');
  assert.equal(checkBeforeRequest({ url: 'chrome://settings', webContents: fakeRemoteDtWc }), false, 'remote DevTools frontend still cannot load chrome://');
  assert.equal(checkBeforeRequest({ url: 'file:///etc/passwd', webContents: fakeRemoteDtWc }), false, 'remote DevTools frontend still cannot load file://');
  assert.equal(checkBeforeRequest({ url: 'hostlet://app/', webContents: fakeRemoteDtWc }), false, 'remote DevTools frontend still cannot load hostlet://');
  const dtOff = pool.toggleDevTools(agentTab.tabId);
  assert.equal(dtOff.open, false);
  pool.openTabExternal(agentTab.tabId);
  assert.deepEqual(openedExternal, ['https://agent.example/dashboard']);

  // 5. Ephemeral tab stays non-adoptable even on popOut, and openInNormalTab creates a persistent human tab.
  const eph = await cdp.cdp('Target.createBrowserContext') as { browserContextId: string };
  const ephCreated = await cdp.cdp('Target.createTarget', { url: 'https://incognito.example/secret', browserContextId: eph.browserContextId });
  const ephMeta = (await cdp.control('listTabs') as Array<{ tabId: number; targetId: string }>).find((x) => x.targetId === ephCreated.targetId)!;
  const ephEntry = pool.getEntry(ephMeta.tabId)!;
  pool.popOutTab(ephMeta.tabId);
  assert.equal(ephEntry.adoptedByHuman, false, 'ephemeral tab must NEVER become adoptedByHuman');
  const normalCopy = pool.openInNormalTab(ephMeta.tabId);
  assert.equal(normalCopy.ok, true);
  const normalEntry = pool.getEntry(normalCopy.tabId)!;
  assert.equal(normalEntry.ephemeral, false);
  assert.equal(normalEntry.adoptedByHuman, true);
  assert.equal(normalEntry.topicId, 'top_s3');
  assert.equal(normalEntry.wc.getURL(), 'https://incognito.example/secret');

  // 6. Standalone non-topic window (topicId: null) is invisible to Agent until user clicks toolbar "Move to topic".
  pool.setActiveConsoleTopic('top_s3');
  const sa = pool.openTab({ url: 'https://standalone.example/oauth', topicId: null });
  assert.equal(sa.ok, true);
  const saRefs = pool.getStandaloneRefs();
  assert.ok(saRefs.window && saRefs.toolbar && saRefs.page);
  const saEntry = pool.getEntry(sa.tabId)!;
  assert.equal(saEntry.topicId, null);
  assert.equal(pool.dockTab(sa.tabId, mainWin, { x: 0, y: 0, width: 400, height: 300 }).ok, false, 'non-topic tab cannot be docked without explicit topic adoption');
  assert.equal(pool.listTabsForTopic('top_s3').some((e: { tabId: number }) => e.tabId === sa.tabId), false);
  // Click toolbar "dock" button (sender-verified): moves standalone window into active topic top_s3 and attaches CDP!
  orderLog.length = 0;
  snapshots.length = 0;
  pool.handleToolbarCommand(saRefs.toolbar, 'dock');
  // State snapshot (already carrying topicId: 'top_s3') MUST be emitted synchronously BEFORE onFocusTopicTab fires!
  const focusIdx = orderLog.indexOf(`focus:top_s3:${sa.tabId}`);
  assert.ok(focusIdx >= 1, `expected synchronous state emit before focus, got ${JSON.stringify(orderLog)}`);
  assert.match(orderLog[focusIdx - 1]!, /^state:/);
  const preFocusSnap = snapshots[focusIdx - 1] as { tabs?: Array<{ tabId: number; topicId: string | null }> };
  assert.equal(preFocusSnap.tabs?.find((x) => x.tabId === sa.tabId)?.topicId, 'top_s3', 'state snapshot emitted before focus must already assign topicId');
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(saEntry.topicId, 'top_s3');
  assert.equal(saEntry.wc.isDestroyed(), false);
  assert.equal(pool.listTabsForTopic('top_s3').some((e: { tabId: number }) => e.tabId === sa.tabId), true);
  assert.equal(focusRequests.at(-1)?.tabId, sa.tabId);
  assert.ok(cdp.events.some((e: Record<string, unknown>) => e.method === 'Target.attachedToTarget' && (e.params as { sessionId?: string })?.sessionId === saEntry.sessionId));
  assert.ok(created.targetId);

  // 7. Agent Target.createTarget (no URL) & Page.bringToFront both update activeAgentTabs & strictly increase lastAgentActivityAt.
  const blankCreated = await cdp.cdp('Target.createTarget', {});
  const blankEntry = pool.getTabByTargetIdForTopic(blankCreated.targetId, 'top_s3')!;
  assert.ok(blankEntry, 'blank Target.createTarget must create and attach tab');
  assert.equal(pool.getActiveAgentTab('top_s3'), blankEntry.tabId, 'blank Target.createTarget must activate new tab');
  assert.equal(pool.getStateSnapshot().activeAgentTabs['top_s3'], blankEntry.tabId);
  const blankActTs = blankEntry.lastAgentActivityAt;
  assert.ok(blankActTs > 0);
  // Switch back to agentTab via Playwright browser_tabs(select) -> Page.bringToFront!
  const btfRes = await cdp.cdp('Page.bringToFront', {}, origSessionId);
  assert.deepEqual(btfRes, {});
  assert.equal(pool.getActiveAgentTab('top_s3'), agentTab.tabId, 'Page.bringToFront must activate target tab');
  assert.equal(pool.getStateSnapshot().activeAgentTabs['top_s3'], agentTab.tabId);
  assert.ok(entry.lastAgentActivityAt > blankActTs, 'activity timestamp must strictly increase');
});

test('Step 3 background login popup stays hidden on creation, appears in snapshot, and opens original window with opener/CDP intact', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'hl-step3-popup-'));
  const socketPath = process.platform === 'win32'
    ? `\\\\.\\pipe\\hostlet-browser-s3pop-${randomBytes(8).toString('hex')}`
    : join(dir, 'browser.sock');
  const key = randomBytes(32).toString('hex');
  const snapshots: Array<Record<string, unknown>> = [];

  class PopupAwareWindow extends EventEmitter {
    destroyed = false;
    visible: boolean;
    shownCount = 0;
    focusedCount = 0;
    children = new Set<unknown>();
    contentView = {
      addChildView: (v: unknown) => this.children.add(v),
      removeChildView: (v: unknown) => this.children.delete(v),
    };
    webContents?: PopupAwareWebContents;
    constructor(opts: { show?: boolean } = {}) {
      super();
      this.visible = opts.show !== false;
    }
    isDestroyed() { return this.destroyed; }
    isVisible() { return this.visible && !this.destroyed; }
    show() { this.visible = true; this.shownCount++; this.emit('show'); }
    focus() { this.focusedCount++; }
    close() { if (!this.destroyed) { this.destroyed = true; this.emit('closed'); } }
    destroy() { this.close(); }
    getContentBounds() { return { width: 1280, height: 800 }; }
  }

  class PopupAwareWebContents extends EventEmitter {
    destroyed = false;
    url = 'about:blank';
    title = '';
    attached = false;
    windowOpenHandler: ((details: { url: string }) => { action: string; overrideBrowserWindowOptions?: Record<string, unknown> }) | null = null;
    navigationHistory = { canGoBack: () => false, canGoForward: () => false, goBack() {}, goForward() {} };
    debugger = Object.assign(new EventEmitter(), {
      isAttached: () => this.attached,
      attach: () => { this.attached = true; },
      detach: () => { this.attached = false; this.emit('detach'); },
      sendCommand: async (method: string) => method === 'Target.getTargetInfo'
        ? { targetInfo: { targetId: `pt-${Math.random().toString(36).slice(2)}`, url: this.url, title: this.title } }
        : {},
    });
    isDestroyed() { return this.destroyed; }
    isLoading() { return false; }
    getURL() { return this.url; }
    getTitle() { return this.title; }
    setWindowOpenHandler(fn: (details: { url: string }) => { action: string; overrideBrowserWindowOptions?: Record<string, unknown> }) { this.windowOpenHandler = fn; }
    async loadURL(u: string) { this.url = u; this.title = `T(${u})`; this.emit('did-navigate'); }
    async loadFile() {}
    close() { if (!this.destroyed) { this.destroyed = true; this.emit('destroyed'); } }
  }

  class PopupAwareView {
    webContents = new PopupAwareWebContents();
    setBounds() {}
  }

  const fakeSession = {
    fromPartition() {
      return Object.assign(new EventEmitter(), {
        setPermissionRequestHandler() {},
        setPermissionCheckHandler() {},
        setDevicePermissionHandler() {},
        webRequest: { onBeforeRequest() {} },
        getUserAgent: () => 'FakeElectron',
        cookies: { get: async () => [], set: async () => {} },
        clearStorageData: async () => {},
        clearCache: async () => {},
      });
    },
  };

  // smoke: false so we verify real background show: false vs explicit show/focus behavior!
  const pool = createBrowserPool({
    BaseWindow: PopupAwareWindow,
    WebContentsView: PopupAwareView,
    session: fakeSession,
    shell: { openExternal() {} },
    here: dir,
    smoke: false,
    zh: true,
    onStateChange: (s: Record<string, unknown>) => snapshots.push(s),
  });
  const bridge = createCdpBridge({ pool, key, socketPath });
  await bridge.start();
  t.after(async () => {
    await bridge.close();
    pool.dispose();
    rmSync(dir, { recursive: true, force: true });
  });

  const cdp = await connectBridge(socketPath);
  t.after(() => cdp.close());
  await cdp.auth({ key, role: 'cdp', topicId: 'top_oauth' });
  await cdp.cdp('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });

  const parentRes = await cdp.cdp('Target.createTarget', { url: 'https://app.example/signin' });
  const parentEntry = pool.getTabByTargetIdForTopic(parentRes.targetId, 'top_oauth')!;
  assert.equal(parentEntry.mode, 'parked');
  const openDecision = parentEntry.wc.windowOpenHandler!({ url: 'https://idp.example/oauth/authorize' });
  assert.equal(openDecision.action, 'allow');
  assert.equal(openDecision.overrideBrowserWindowOptions?.show, false, 'background popup from parked page must NOT steal focus on creation');

  const popupWin = new PopupAwareWindow({ show: Boolean(openDecision.overrideBrowserWindowOptions?.show) });
  const popupWc = new PopupAwareWebContents();
  popupWc.url = 'https://idp.example/oauth/authorize';
  popupWc.title = 'Sign in with IdP';
  popupWin.webContents = popupWc;
  parentEntry.wc.emit('did-create-window', popupWin);
  await new Promise((r) => setTimeout(r, 20));

  // Popup stays hidden on creation, yet IS present in getStateSnapshot() for same-topic human owner!
  assert.equal(popupWin.isVisible(), false);
  assert.equal(popupWin.shownCount, 0);
  const snapBefore = pool.getStateSnapshot();
  const popupTab = snapBefore.tabs.find((x: { mode: string }) => x.mode === 'popup');
  assert.ok(popupTab, 'hidden background popup must appear in workbench state snapshot');
  assert.equal(popupTab.topicId, 'top_oauth');
  assert.equal(popupTab.isPopup, true);
  assert.equal(popupTab.popupOf, parentEntry.tabId);
  assert.equal(popupTab.popupVisible, false);
  assert.equal(popupTab.url, 'https://idp.example/oauth/authorize');
  assert.ok(popupTab.lastAgentActivityAt > 0, 'Agent popup updates activity timestamp so badge/capsule notifies owner');

  const popupEntry = pool.getEntry(popupTab.tabId)!;
  const popupSessionId = popupEntry.sessionId;
  assert.ok(popupSessionId, 'popup auto-attached to topic CDP');
  assert.equal(pool.dockTab(popupTab.tabId, new PopupAwareWindow(), { x: 0, y: 0, width: 400, height: 300 }).ok, false, 'BrowserWindow popup cannot be docked');

  // Human explicitly opens the original popup window -> preserves exact popupWin, wc, opener & CDP!
  const opened = pool.popOutTab(popupTab.tabId);
  assert.equal(opened.ok, true);
  assert.equal(opened.mode, 'popup');
  assert.equal(opened.visible, true);
  assert.equal(popupWin.isVisible(), true);
  assert.equal(popupWin.shownCount, 1);
  assert.equal(popupWin.focusedCount, 1);
  assert.equal(popupEntry.popupWin, popupWin);
  assert.equal(popupEntry.wc, popupWc);
  assert.equal(popupEntry.sessionId, popupSessionId);
  assert.equal(popupEntry.adoptedByHuman, true);
  await cdp.cdp('Page.enable', {}, popupSessionId);
  const snapAfter = pool.getStateSnapshot();
  assert.equal(snapAfter.tabs.find((x: { tabId: number }) => x.tabId === popupTab.tabId)?.popupVisible, true);
});
