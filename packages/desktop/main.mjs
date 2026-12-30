// The Hostlet desktop shell. It starts the host on a local socket (no TCP port: no browser can reach it), shows the
// console from hostlet://app through that socket, and opens external links in its own browser window when the owner
// chose the built-in browser. Only Electron's standard APIs; nothing of the host is imported here.
import { app, BaseWindow, BrowserWindow, clipboard, dialog, ipcMain, Menu, nativeImage, protocol, session, shell, Tray, WebContentsView } from 'electron';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { request } from 'node:http';
import { connect } from 'node:net';
import { homedir, userInfo } from 'node:os';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { createBrowserPool, limitSessionPermissions } from './browser-pool.mjs';
import { createCdpBridge } from './cdp-bridge.mjs';
import { CONSOLE_PERMISSIONS, isHostPage, isWebUrl, resolveBrowserSocketPath } from './cdp-policy.mjs';
import { tcpListeners } from './listening.mjs';
import { readPasteImage } from './paste-image.mjs';
import { createDesktopUpdater, resolveUpdaterSocketPath, UPDATER_KEY_HEADER } from './updater.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ORIGIN = 'hostlet://app';
const SMOKE = process.env.HOSTLET_DESKTOP_SMOKE === '1';
/** The host's package: installed next to the app when packaged (as `npm i hostlet` lays it out), the repository from source. */
const HOSTLET_ROOT = process.env.HOSTLET_ROOT ?? (app.isPackaged ? join(process.resourcesPath, 'hostlet', 'node_modules', 'hostlet') : join(HERE, '..', '..'));
/** Node 24 for the host: the one packaged with the app, or the one that ran `npm start`. */
const NODE = process.env.HOSTLET_NODE
  ?? (app.isPackaged ? join(process.resourcesPath, 'node', process.platform === 'win32' ? 'node.exe' : join('bin', 'node')) : process.env.npm_node_execpath ?? 'node');

protocol.registerSchemesAsPrivileged([
  { scheme: 'hostlet', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } },
]);

// A smoke run (CI, review) keeps everything in a throwaway place and never shows a window.
if (SMOKE && process.env.HOSTLET_DESKTOP_DATA) app.setPath('userData', process.env.HOSTLET_DESKTOP_DATA);
if (!app.requestSingleInstanceLock()) app.quit();

let socket = '';
/** A new key each start: every request to the host over its socket carries it (required on Windows, see below). */
const KEY = randomBytes(32).toString('base64url');
/** Separate 32B key for the private desktop built-in browser bridge (least privilege from the host socket key). */
const BROWSER_KEY = randomBytes(32).toString('base64url');
/** Separate 32B key for the private desktop updater bridge (isolated from both host and browser keys). */
const UPDATER_KEY = randomBytes(32).toString('base64url');
const WINDOWS = process.platform === 'win32';
const LAUNCH_ENV_HOME = process.env.HOSTLET_HOME?.trim() || null;
const LAUNCH_ENV_TOPICS = process.env.HOSTLET_TOPICS_DIR?.trim() || null;
let host;
let quitting = false;
let upgradeStopMonitor = null;
let activeBootstrapHome = null;
let mainWindow;
let browserPool;
let browserBridge;
let updaterBridge;
let startupWindow;
let hostReady = false;
/** In a smoke run: every forwarded request with the Origin it carried and the host's answer. */
const forwarded = [];
const downloadTelemetry = [];
let tray;

/** One private directory for the socket (the host refuses anything else). A socket left there by a run that did not
 * stop is cleared only when nothing answers on it; one that answers is a host still running, and stays. */
async function prepareSocket() {
  // Windows: a named pipe with a name nobody can guess. Node cannot close a pipe to other machines or set its access,
  // so the host also requires the key, which only this process and what it starts know.
  if (WINDOWS) return `\\\\.\\pipe\\hostlet-${randomBytes(16).toString('hex')}`;
  const dir = join(app.getPath('userData'), 'run');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const path = join(dir, 'host.sock');
  if (existsSync(path)) {
    if (!statSync(path).isSocket()) throw new Error(`${path} is not a socket; move it away and start again`);
    if (await answers(path)) throw new Error(`a hostlet is still running on ${path}`);
    rmSync(path, { force: true });
  }
  return path;
}

function answers(path) {
  return new Promise((resolve) => {
    const probe = connect(path);
    probe.once('connect', () => { probe.destroy(); resolve(true); });
    probe.once('error', () => resolve(false));
  });
}

/** The data folder the Windows installer recorded (HKCU\Software\Hostlet\DataDir), if any. */
function installedDataDir() {
  if (!WINDOWS) return Promise.resolve(undefined);
  // Do not block Electron's main thread on PowerShell. The first 32-bit PowerShell launch can take several seconds.
  const script = "[Console]::OutputEncoding = [Text.Encoding]::UTF8; (Get-ItemProperty -Path 'HKCU:\\Software\\Hostlet' -Name DataDir -ErrorAction Stop).DataDir";
  return new Promise((resolve) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', windowsHide: true, maxBuffer: 1024 * 1024 }, (error, stdout) => {
      resolve(error ? undefined : stdout.trim() || undefined);
    });
  });
}

/**
 * The data folder when HOSTLET_HOME does not name one: what the Windows installer recorded, else ~/.hostlet, the one
 * hostlet uses from a terminal. The shell's own folder stays in use where it already exists (the default up to
 * v0.1.0-alpha.8; it also points to data moved in Settings), and for a run from source or a smoke run.
 */
function dataDir(recorded) {
  const own = join(app.getPath('userData'), 'home');
  return recorded ?? (!app.isPackaged || SMOKE || existsSync(own) ? own : join(homedir(), '.hostlet'));
}

/** Variables a shell sets for itself, not for the programs it runs. */
const SHELL_OWN = new Set(['SHLVL', 'PWD', 'OLDPWD', '_']);

/**
 * The environment a new terminal would give: the user's login shell's (macOS, Linux). Opened from Finder or the Dock, an
 * app has launchd's environment, whose PATH is /usr/bin:/bin:/usr/sbin:/sbin, without what the shell profile adds
 * (Homebrew, ~/.local/bin, npm globals, version managers): the host would find none of the members' clients, and start
 * them without the proxy or keys set there. So the host, and everything it starts or looks for, runs with this
 * environment, as when hostlet runs from a terminal. HOSTLET_* variables stay the app's own: the profile's are for the
 * command line (a HOSTLET_HOME there would take the desktop off the folder it already uses). Windows apps get the user's
 * environment already. Resolves to {} when the shell cannot tell (not there, too slow, nothing parsable): the app's own then.
 */
function loginShellEnv() {
  if (WINDOWS) return Promise.resolve({});
  const shell = process.env.SHELL || userInfo().shell || '/bin/sh';
  const mark = randomBytes(12).toString('hex');
  // Node prints the environment between two marks (taken out of it first), so whatever the profile prints is skipped.
  const print = 'const m = process.env.HOSTLET_SHELL_MARK; delete process.env.HOSTLET_SHELL_MARK; delete process.env.HOSTLET_SHELL_NODE;'
    + ' process.stdout.write(m + JSON.stringify(process.env) + m)';
  return new Promise((resolve) => {
    let out = '';
    let settled = false;
    const done = (env, why) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (why) console.error(`[desktop] the login shell (${shell}) gave no environment (${why}); the host runs with the app's own`);
      resolve(env);
    };
    // Interactive as well as login: zsh users mostly set PATH in .zshrc, which only an interactive shell reads. Its own
    // session (detached), with no terminal and no input, so that a profile cannot wait on either.
    const child = spawn(shell, ['-i', '-l', '-c', `"$HOSTLET_SHELL_NODE" -e '${print}'`], {
      env: { ...process.env, HOSTLET_SHELL_NODE: NODE, HOSTLET_SHELL_MARK: mark }, stdio: ['ignore', 'pipe', 'ignore'], detached: true,
    });
    const timer = setTimeout(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch {} done({}, 'no answer in 10 s'); }, 10_000);
    child.stdout.setEncoding('utf8').on('data', (chunk) => { out += chunk; });
    child.once('error', (error) => done({}, error.message));
    child.once('close', () => {
      const parts = out.split(mark);
      let found;
      try { found = parts.length === 3 ? JSON.parse(parts[1]) : undefined; } catch {}
      if (!found) return done({}, 'nothing parsable');
      done(Object.fromEntries(Object.entries(found).filter(([name]) => !name.startsWith('HOSTLET_') && !SHELL_OWN.has(name))));
    });
  });
}

function startHost(shellEnv, recordedDataDir, pendingBoot = null) {
  if (quitting) return;
  hostReady = false;
  const env = {
    ...process.env,
    ...shellEnv,
    HOSTLET_LISTEN: socket,
    HOSTLET_LISTEN_KEY: KEY,
    HOSTLET_DESKTOP_BROWSER: browserBridge.socketPath,
    HOSTLET_DESKTOP_BROWSER_KEY: BROWSER_KEY,
    ...(updaterBridge ? {
      HOSTLET_DESKTOP_UPDATER: updaterBridge.socketPath,
      HOSTLET_DESKTOP_UPDATER_KEY: UPDATER_KEY,
    } : {}),
  };
  if (pendingBoot) {
    if (pendingBoot.launchEnvHome) env.HOSTLET_HOME = pendingBoot.launchEnvHome;
    else delete env.HOSTLET_HOME;
    if (pendingBoot.launchEnvTopics) env.HOSTLET_TOPICS_DIR = pendingBoot.launchEnvTopics;
    else delete env.HOSTLET_TOPICS_DIR;
    if (pendingBoot.expectedHomeDir) env.HOSTLET_DESKTOP_EXPECT_HOME = pendingBoot.expectedHomeDir;
    if (pendingBoot.expectedTopicsDir) env.HOSTLET_DESKTOP_EXPECT_TOPICS = pendingBoot.expectedTopicsDir;
  }
  // The folder is passed as --home, not HOSTLET_HOME: the host treats an environment home as fixed, while a --home one
  // can be moved in Settings -> Storage (the host then records the new place in that folder's .env and migrates). An
  // explicit HOSTLET_HOME still wins.
  const bootstrapHome = env.HOSTLET_HOME ? null : (pendingBoot?.launchBootstrapHome || dataDir(recordedDataDir));
  activeBootstrapHome = bootstrapHome;
  const home = bootstrapHome ? ['--home', bootstrapHome] : [];
  delete env.HOSTLET_HOST;
  delete env.HOSTLET_PORT;
  delete env.ELECTRON_RUN_AS_NODE;
  // bin/hostlet.js keeps the host running and starts it again when it asks to be (`host.restart`).
  // windowsHide: node.exe is a console program; started from this GUI app, Windows would give it a visible console
  // window. Hidden, the host and the members' clients it starts share that hidden console.
  host = spawn(NODE, [join(HOSTLET_ROOT, 'bin', 'hostlet.js'), ...home], { env, stdio: ['ignore', 'inherit', 'pipe'], windowsHide: true });
  // The end of what it prints as errors, shown when it stops by itself: there it says why it could not start, such as
  // another hostlet (in a terminal, say) using the data folder.
  let said = '';
  host.stderr.setEncoding('utf8').on('data', (chunk) => {
    process.stderr.write(chunk);
    said = (said + chunk).slice(-1000);
  });
  const heard = new Promise((resolve) => host.stderr.once('close', resolve));
  // A process that never started emits no exit: forget it, so that quitting does not wait for one.
  host.once('error', (error) => {
    if (!host?.pid) host = undefined;
    fail(`Could not start hostlet with ${NODE}: ${error.message}`);
  });
  host.once('exit', async (code, signal) => {
    host = undefined;
    hostReady = false;
    // Something the host started may still hold its stderr open.
    await Promise.race([heard, new Promise((resolve) => setTimeout(resolve, 1000))]);
    if (upgradeStopMonitor) {
      const monitor = upgradeStopMonitor;
      upgradeStopMonitor = null;
      monitor.onExit(code, signal);
      return;
    }
    if (!quitting) fail(`hostlet stopped (${signal ?? `exit code ${code}`}).\n\n${said}`.trim());
  });
}

let failed = false;
function fail(text) {
  if (failed) return;
  failed = true;
  closeStartup();
  if (updaterBridge) {
    const stage = String(text).includes('HOSTLET_HOME_MISMATCH') ? 'home-dir-mismatch' : 'boot-not-ready';
    updaterBridge.settleBootFailure(stage, text);
  }
  console.error(`[desktop] ${text}`);
  if (SMOKE) { process.exitCode = 1; return void app.quit(); }
  dialog.showErrorBox('Hostlet', text);
  app.quit();
}

/** True once the socket answers, false when the host stopped first (its exit is reported where it is started). The first
 * start of a home can take a while (database, plugins). */
async function untilListening(timeoutMs = 120_000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (!host) return false;
    if (await answers(socket)) return true;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error('hostlet did not start in time');
}

/** hostlet://app/<path> → the same request to the host over its socket, answered as a stream (server-sent events too). */
async function forward(req) {
  const url = new URL(req.url);
  if (url.host !== 'app') return new Response('not found', { status: 404 });
  const headers = Object.fromEntries(req.headers);
  headers.host = 'app';
  headers['x-hostlet-key'] = KEY;
  // A request to a custom scheme carries no Origin, whoever sent it: a page in a preview frame could post to the host
  // as if it were the console. Electron says which origin issued it; the host keeps taking changes only from its own.
  delete headers.origin;
  if (req.initiatorOrigin) headers.origin = req.initiatorOrigin;
  const body = req.body && req.method !== 'GET' && req.method !== 'HEAD' ? Readable.fromWeb(req.body) : undefined;
  return new Promise((resolve) => {
    // A connection per request (agent: false): a pooled keep-alive connection the host has already closed fails the
    // next request with EPIPE, seen on Windows named pipes. A local socket costs next to nothing to open.
    const out = request({ socketPath: socket, agent: false, method: req.method, path: url.pathname + url.search, headers }, (res) => {
      const answer = new Headers();
      for (const [name, value] of Object.entries(res.headers)) {
        for (const one of Array.isArray(value) ? value : [value]) if (one !== undefined) answer.append(name, one);
      }
      if (SMOKE) forwarded.push({ method: req.method, path: url.pathname, origin: headers.origin ?? null, status: res.statusCode });
      const empty = req.method === 'HEAD' || res.statusCode === 204 || res.statusCode === 304;
      resolve(new Response(empty ? null : Readable.toWeb(res), { status: res.statusCode, statusText: res.statusMessage, headers: answer }));
    });
    out.once('error', (error) => {
      if (SMOKE) forwarded.push({ method: req.method, path: url.pathname, origin: headers.origin ?? null, status: 502, error: error.message });
      // A network error, as a browser sees a host that is not there. The console's event stream tries again after one,
      // and would stay closed for good after an HTTP error, such as when it reconnects while the host restarts.
      resolve(Response.error());
    });
    if (body) body.pipe(out);
    else out.end();
  });
}

/** Strict top-frame check for desktop built-in browser control IPC (RFC v3 §2.1 #4). */
function isMainConsoleFrame(senderFrame) {
  if (!mainWindow || mainWindow.isDestroyed() || !senderFrame) return false;
  if (senderFrame !== mainWindow.webContents.mainFrame) return false;
  if (!isHostPage(senderFrame.url)) return false;
  try { return new URL(senderFrame.url).pathname === '/'; }
  catch { return false; }
}

/** Register desktop built-in browser control IPC exclusively on mainWindow's top console frame. */
function wireMainBrowserIpc(win) {
  const handle = (channel, fn) => {
    win.webContents.ipc.handle(channel, async (event, payload) => {
      if (!isMainConsoleFrame(event.senderFrame)) return { ok: false, error: 'Unauthorized frame' };
      return await fn(payload ?? {});
    });
  };
  const isWindowVisible = () => SMOKE || (!!win && !win.isDestroyed() && win.isVisible() && !win.isMinimized());
  handle('desktop:browser:get-state', () => ({ ...(browserPool?.getStateSnapshot() ?? { revision: 0, dockedTabId: null, activeAgentTabs: {}, tabs: [] }), windowVisible: isWindowVisible() }));
  handle('desktop:browser:open', (opts) => browserPool?.openTab(opts) ?? { ok: false });
  handle('desktop:browser:navigate', ({ tabId, url }) => browserPool?.navigateTab(tabId, url) ?? { ok: false });
  handle('desktop:browser:back', ({ tabId }) => browserPool?.goBackTab(tabId) ?? { ok: false });
  handle('desktop:browser:forward', ({ tabId }) => browserPool?.goForwardTab(tabId) ?? { ok: false });
  handle('desktop:browser:reload', ({ tabId }) => browserPool?.reloadTab(tabId) ?? { ok: false });
  handle('desktop:browser:close', ({ tabId }) => {
    const entry = browserPool?.getEntry(tabId);
    if (!entry) return { ok: false };
    browserPool.closeTab(entry);
    return { ok: true };
  });
  handle('desktop:browser:dock', ({ tabId, bounds }) => {
    if (!isWindowVisible()) return { ok: false, hidden: true };
    return browserPool?.dockTab(tabId, win, bounds) ?? { ok: false };
  });
  handle('desktop:browser:set-bounds', ({ tabId, bounds }) => {
    if (!isWindowVisible()) return { ok: false, hidden: true };
    return browserPool?.setDockedBounds(tabId, win, bounds) ?? { ok: false };
  });
  handle('desktop:browser:park', ({ tabId }) => browserPool?.parkDockedTab(tabId ?? null) ?? { ok: true });
  handle('desktop:browser:freeze', ({ tabId }) => browserPool?.freezeDockedTab(tabId ?? null) ?? { ok: true, image: null });
  handle('desktop:browser:pop-out', ({ tabId }) => browserPool?.popOutTab(tabId) ?? { ok: false });
  handle('desktop:browser:dock-back', ({ tabId, topicId }) => browserPool?.dockBackTab(tabId, topicId) ?? { ok: false });
  handle('desktop:browser:open-normal', ({ tabId }) => browserPool?.openInNormalTab(tabId) ?? { ok: false });
  handle('desktop:browser:devtools', ({ tabId }) => browserPool?.toggleDevTools(tabId) ?? { ok: false });
  handle('desktop:browser:external', ({ tabId }) => browserPool?.openTabExternal(tabId) ?? { ok: false });
  handle('desktop:browser:active-topic', ({ topicId }) => browserPool?.setActiveConsoleTopic(topicId) ?? { ok: true });
}

/** Pages of the host stay in its windows; anything else leaves through the system browser. */
function guard(contents) {
  // Registered only on console windows. A preview, a subframe or a background window cannot read a paste
  // or control the built-in browser.
  contents.ipc.handle('desktop:paste-image', async ({ senderFrame }) => {
    if (!senderFrame || senderFrame !== contents.mainFrame || !isHostPage(senderFrame.url)
        || new URL(senderFrame.url).pathname !== '/' || !contents.isFocused()) return null;
    try { return await readPasteImage(clipboard); }
    catch { return null; }
  });
  contents.on('will-navigate', (event, address) => {
    if (isHostPage(address)) return;
    event.preventDefault();
    if (isWebUrl(address)) void shell.openExternal(address);
  });
  contents.setWindowOpenHandler(({ url }) => {
    if (isHostPage(url)) return { action: 'allow', overrideBrowserWindowOptions: { webPreferences: consolePreferences() } };
    if (isWebUrl(url)) void shell.openExternal(url);
    return { action: 'deny' };
  });
}

function consolePreferences() {
  return { preload: join(HERE, 'preload.cjs'), contextIsolation: true, sandbox: true, nodeIntegration: false };
}

function openConsole() {
  if (!hostReady) {
    startupWindow?.show();
    startupWindow?.focus();
    return;
  }
  closeStartup();
  if (mainWindow) { mainWindow.show(); mainWindow.focus(); return; }
  mainWindow = new BrowserWindow({ width: 1440, height: 920, show: !SMOKE, title: 'Hostlet', webPreferences: consolePreferences() });
  guard(mainWindow.webContents);
  wireMainBrowserIpc(mainWindow);
  mainWindow.webContents.on('did-create-window', (child) => guard(child.webContents));
  mainWindow.webContents.on('did-start-navigation', (_event, _url, isInPlace, isMainFrame) => {
    if (isMainFrame && !isInPlace) browserPool?.parkDockedTab();
  });
  // Keep docked views parked in hidden parkWindow whenever mainWindow hides/minimizes so background Agents
  // retain active Viz rendering (35ms click/screenshot) without stealing OS focus.
  mainWindow.on('hide', () => { browserPool?.parkDockedTab(); });
  mainWindow.on('minimize', () => { browserPool?.parkDockedTab(); });
  const pushSnapshotToMain = () => {
    if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed() && browserPool) {
      const windowVisible = SMOKE || (mainWindow.isVisible() && !mainWindow.isMinimized());
      mainWindow.webContents.send('desktop:browser:state', { ...browserPool.getStateSnapshot(), windowVisible });
    }
  };
  mainWindow.on('show', pushSnapshotToMain);
  mainWindow.on('restore', pushSnapshotToMain);
  // Closing the window keeps the host running; quitting from the tray or the menu stops it.
  mainWindow.on('close', (event) => {
    if (quitting) return;
    event.preventDefault();
    browserPool?.parkDockedTab();
    mainWindow.hide();
  });
  mainWindow.on('closed', () => {
    browserPool?.parkDockedTab();
    mainWindow = undefined;
  });
  void mainWindow.loadURL(`${ORIGIN}/`);
}

ipcMain.on('browser:command', (event, command, value) => {
  browserPool?.handleToolbarCommand(event.sender, command, value);
});

/**
 * Ask the host to restart. The console opens its restart dialog for a request of the owner's: when to go, and what is
 * still running. The host tries its code before it accepts one; what went wrong then is shown here.
 */
function requestRestart() {
  if (!hostReady) {
    startupWindow?.show();
    startupWindow?.focus();
    return;
  }
  openConsole();
  const refused = (why) => {
    console.error(`[desktop] the host did not take the restart: ${why}`);
    if (!SMOKE) dialog.showErrorBox('Hostlet', why);
  };
  const body = '{}';
  const req = request({
    socketPath: socket, agent: false, method: 'POST', path: '/api/host/restart',
    headers: { host: 'app', origin: ORIGIN, 'x-hostlet-key': KEY, 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
  }, async (res) => {
    let text = '';
    try { for await (const chunk of res.setEncoding('utf8')) text += chunk; } catch (error) { text ||= error.message; }
    if (res.statusCode < 400) return;
    try { text = JSON.parse(text).error ?? text; } catch {}
    refused(String(text));
  });
  req.once('error', (error) => refused(error.message));
  req.end(body);
}

function makeTray() {
  const icon = nativeImage.createFromPath(join(HOSTLET_ROOT, 'console', 'apple-touch-icon.png')).resize({ width: 16, height: 16 });
  const zh = app.getLocale().startsWith('zh');
  tray = new Tray(icon);
  tray.setToolTip('Hostlet');
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: zh ? '打开' : 'Open', click: openConsole },
    { label: zh ? '重启' : 'Restart', click: requestRestart },
    { type: 'separator' },
    { label: zh ? '退出' : 'Quit', click: () => app.quit() },
  ]));
  tray.on('click', openConsole);
}

function closeStartup() {
  if (!startupWindow) return;
  const window = startupWindow;
  startupWindow = undefined;
  if (!window.isDestroyed()) window.close();
}

/** Show immediate feedback while login-shell discovery and the first host start run in the background. */
function openStartup() {
  if (SMOKE || startupWindow) return;
  const zh = app.getLocale().startsWith('zh');
  startupWindow = new BrowserWindow({
    width: 380, height: 160, resizable: false, minimizable: false, maximizable: false, show: true, title: 'Hostlet',
    webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false },
  });
  startupWindow.on('closed', () => { startupWindow = undefined; });
  const heading = zh ? 'Hostlet 正在启动' : 'Hostlet is starting';
  const detail = zh ? '正在准备宿主环境，请稍候…' : 'Preparing the host environment…';
  const html = `<!doctype html><meta charset="utf-8"><style>body{font:14px -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;margin:32px;color:#333}h2{font-size:20px;font-weight:500;margin:0 0 14px}p{margin:0;color:#666}</style><h2>${heading}</h2><p>${detail}</p>`;
  void startupWindow.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
}

/**
 * Graceful host stop exclusively for desktop upgrades: reuses the normal stop signal / socket stop route,
 * NEVER sends SIGKILL or taskkill on timeout, and ignores late exits after timeout cancellation.
 */
function requestHostStopForUpgrade() {
  const running = host;
  if (!running) {
    return { promise: Promise.resolve({ clean: true, code: 0, signal: null }), cancel: () => {} };
  }
  let cancelled = false;
  let answered = false;
  let retryTimer;
  let resolveExit;
  const promise = new Promise((resolve) => { resolveExit = resolve; });
  const monitor = {
    onExit(code, signal) {
      clearTimeout(retryTimer);
      retryTimer = undefined;
      if (cancelled) return;
      resolveExit({ clean: code === 0 && signal === null, code, signal });
    },
  };
  upgradeStopMonitor = monitor;
  if (WINDOWS) {
    const body = '{}';
    let retry;
    const sendStop = () => {
      if (answered || cancelled) return;
      const req = request({
        socketPath: socket, agent: false, method: 'POST', path: '/api/host/stop',
        headers: { host: 'app', origin: ORIGIN, 'x-hostlet-key': KEY, 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
      }, (res) => {
        res.resume();
        if ((res.statusCode ?? 500) < 400) { answered = true; clearTimeout(retryTimer); retryTimer = undefined; }
        else retry();
      });
      req.once('error', retry);
      req.end(body);
    };
    retry = () => {
      if (answered || cancelled || retryTimer) return;
      retryTimer = setTimeout(() => { retryTimer = undefined; sendStop(); }, 100);
    };
    sendStop();
  } else {
    running.kill('SIGTERM');
  }
  return {
    promise,
    cancel() {
      cancelled = true;
      clearTimeout(retryTimer);
      retryTimer = undefined;
      if (upgradeStopMonitor === monitor) upgradeStopMonitor = null;
    },
  };
}

/** Stop the host before leaving; bin/hostlet.js passes the signal on and the host stops its members cleanly. */
app.on('before-quit', (event) => {
  if (quitting && !host) return;
  quitting = true;
  void browserBridge?.close().catch(() => {});
  void updaterBridge?.close().catch(() => {});
  browserPool?.dispose();
  if (!host) return;
  event.preventDefault();
  const running = host;
  let forced = false;
  const forceStop = () => {
    if (forced) return;
    forced = true;
    // Windows has no signal a Node process can catch. If graceful stop did not answer in time, end the whole tree.
    if (WINDOWS) {
      try { execFileSync('taskkill', ['/pid', String(running.pid), '/T', '/F'], { stdio: 'ignore' }); }
      catch { try { running.kill(); } catch {} }
    } else {
      try { running.kill('SIGKILL'); } catch {}
    }
  };
  const force = setTimeout(forceStop, 15_000);
  let retryTimer;
  running.once('exit', () => { clearTimeout(force); clearTimeout(retryTimer); app.quit(); });
  if (WINDOWS) {
    const body = '{}';
    let answered = false;
    let retry;
    const sendStop = () => {
      if (answered || forced) return;
      const req = request({
        socketPath: socket, agent: false, method: 'POST', path: '/api/host/stop',
        headers: { host: 'app', origin: ORIGIN, 'x-hostlet-key': KEY, 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
      }, (res) => {
        res.resume();
        if ((res.statusCode ?? 500) < 400) { answered = true; clearTimeout(retryTimer); retryTimer = undefined; }
        else retry();
      });
      req.once('error', retry);
      req.end(body);
    };
    retry = () => {
      if (answered || forced) return;
      if (retryTimer) return;
      retryTimer = setTimeout(() => { retryTimer = undefined; sendStop(); }, 100);
    };
    sendStop();
  } else running.kill('SIGTERM');
});
// A smoke run reports through its exit code, once the host is gone.
app.on('will-quit', () => { if (SMOKE) app.exit(process.exitCode ?? 0); });
app.on('second-instance', openConsole);
app.on('activate', openConsole);
app.on('window-all-closed', () => { /* stays in the tray */ });

/** Wait until check() is true, looking every `every` ms; past timeoutMs, fail with what did not happen. */
async function until(check, timeoutMs, what, every = 500) {
  for (const end = Date.now() + timeoutMs; !(await check());) {
    if (Date.now() > end) throw new Error(what);
    await new Promise((resolve) => setTimeout(resolve, every));
  }
}

async function smoke() {
  // Load the console hidden and check from the page: reads, an owner change, the event stream and the bridge work
  // through the socket; a page of another origin in a frame cannot change the host; the built-in browser opens.
  const { createServer } = await import('node:http');
  // A page of another origin posts a JSON body to the host the classic way (a text/plain form that reaches it).
  const other = createServer((_req, res) => res.writeHead(200, { 'content-type': 'text/html' }).end(`<form method="POST" action="${ORIGIN}/api/topics" enctype="text/plain">`
    + `<input name='{"title":"from another origin","x":"' value='"}'></form>`));
  await new Promise((resolve) => other.listen(0, '127.0.0.1', resolve));
  const otherUrl = `http://127.0.0.1:${other.address().port}/`;
  await new Promise((resolve) => mainWindow.webContents.once('did-finish-load', resolve));
  // On a slow machine (an emulated VM) the console reloads itself once while its first screen comes in: wait until the
  // page is complete with the console's scripts run, and fail plainly if it never is.
  const consoleReady = () => mainWindow.webContents.executeJavaScript("document.readyState === 'complete' && typeof webLocalConsole === 'function'").catch(() => false);
  await until(consoleReady, 120_000, 'the console did not finish loading');
  const result = await mainWindow.webContents.executeJavaScript(`(async () => {
    const json = { 'content-type': 'application/json' };
    const about = await fetch('/api/openapi.json').then((r) => r.status);
    const change = await fetch('/api/console/browser', { method: 'PUT', headers: json, body: JSON.stringify({ browser: 'builtin' }) }).then((r) => r.status);
    const open = await fetch('/api/console/browser/open', { method: 'POST', headers: json, body: JSON.stringify({ url: 'https://example.com/' }) }).then((r) => r.json());
    const events = await new Promise((resolve) => { const s = new EventSource('/api/events'); s.onopen = () => { s.close(); resolve('open'); }; s.onerror = () => { s.close(); resolve('error'); }; });
    // Which members' clients the host finds (the version line it read, or false), as the console's member setup shows.
    const adapters = await fetch('/api/adapters').then((r) => r.json());
    const clients = Object.fromEntries(adapters.map((one) => [one.name, one.detected?.installed ? one.detected.version ?? true : false]));
    const hasLegacyOpenView = typeof window.hostletDesktop.openView !== 'undefined';
    await window.hostletDesktop.browser.open({ url: ${JSON.stringify(otherUrl)}, topicId: null });
    return { title: document.title, bridge: typeof window.hostletDesktop, hasLegacyOpenView, local: webLocalConsole(), about, change, open, events, clients,
    };
  })()`);
  // Keep bridge credentials strictly in the main process: fetch parsed host responses from the renderer
  // and inspect every decoded string/key here (so JSON-escaped Windows named pipes are checked accurately).
  const hostApiSnapshots = await mainWindow.webContents.executeJavaScript(`Promise.all([
    fetch('/api/host/status').then((r) => r.json()),
    fetch('/api/host/paths').then((r) => r.json()),
    fetch('/api/host/update').then((r) => r.json()),
  ])`);
  const containsSecret = (value, needle) => {
    if (typeof value === 'string') return value.includes(needle);
    if (Array.isArray(value)) return value.some((item) => containsSecret(item, needle));
    if (value && typeof value === 'object') {
      return Object.entries(value).some(([k, v]) => k.includes(needle) || containsSecret(v, needle));
    }
    return false;
  };
  result.browserKeyLeaked = containsSecret(hostApiSnapshots, BROWSER_KEY);
  result.browserSocketLeaked = containsSecret(hostApiSnapshots, browserBridge.socketPath);
  result.updaterKeyLeaked = containsSecret(hostApiSnapshots, UPDATER_KEY);
  result.updaterSocketLeaked = updaterBridge ? containsSecret(hostApiSnapshots, updaterBridge.socketPath) : false;
  result.updaterBridge = await (async () => {
    if (!updaterBridge) return { ok: false, error: 'missing' };
    const call = (method, path, headers = {}, body) => new Promise((resolveCall, rejectCall) => {
      const payload = body === undefined ? undefined : JSON.stringify(body);
      const req = request({
        socketPath: updaterBridge.socketPath, agent: false, method, path,
        headers: { ...(payload ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {}), ...headers },
      }, async (res) => {
        let text = '';
        for await (const chunk of res.setEncoding('utf8')) text += chunk;
        resolveCall({ status: res.statusCode, body: JSON.parse(text) });
      });
      req.once('error', rejectCall);
      if (payload) req.end(payload); else req.end();
    });
    const noKey = await call('GET', '/info');
    const info = await call('GET', '/info', { [UPDATER_KEY_HEADER]: UPDATER_KEY });
    const badApply = await call('POST', '/apply', { [UPDATER_KEY_HEADER]: UPDATER_KEY }, {
      taskId: 'upd_0123456789abcdef', version: '9.9.9', assetName: 'bad.bin', expectedSha256: '0'.repeat(64), expectedHomeDir: app.getPath('userData'),
    });
    return { ok: noKey.status === 403 && info.status === 200 && badApply.status === 400, noKey: noKey.status, info: info.status, badApply: badApply.status };
  })();
  // The page of another origin goes in a frame of the console. The console may still replace its page once (see
  // above), which drops the frame: put it in again until it is there and loaded.
  const otherOrigin = new URL(otherUrl).origin;
  const findFrame = () => mainWindow.webContents.mainFrame.frames.find((one) => one.origin === otherOrigin);
  await until(async () => {
    if (findFrame()) return findFrame().executeJavaScript('document.readyState === "complete" && !!document.forms[0]').catch(() => false);
    await mainWindow.webContents.executeJavaScript(`document.body.appendChild(Object.assign(document.createElement('iframe'), { src: ${JSON.stringify(otherUrl)} })); true`).catch(() => false);
    return false;
  }, 60_000, 'the page of another origin did not load in a frame');
  const frame = findFrame();
  const framePermission = await frame.executeJavaScript('Notification.permission');
  // Submitted as if the person clicked in that frame, so that it surely reaches the host; then wait for the host's answer.
  await frame.executeJavaScript('document.forms[0].submit()', true);
  const crossOriginPost = () => forwarded.some((one) => one.path === '/api/topics' && one.method === 'POST' && one.origin === otherOrigin);
  await until(async () => crossOriginPost(), 30_000, 'the post from another origin never reached the host');
  // Permissions: the console's own page may notify; a frame of another origin and a site in the built-in browser may not.
  const { window: browserWindow, page: browserPage, toolbar: browserBar } = browserPool.getStandaloneRefs();
  result.permissions = {
    console: await mainWindow.webContents.executeJavaScript('Notification.permission'),
    frame: framePermission,
    site: await browserPage?.executeJavaScript(`navigator.permissions.query({ name: 'geolocation' }).then((p) => p.state)`),
  };
  result.crossOriginCreated = await mainWindow.webContents.executeJavaScript(
    `fetch('/api/topics').then((r) => r.text()).then((text) => text.includes('from another origin'))`);
  await new Promise((resolve) => setTimeout(resolve, 1000));
  result.builtinBrowser = browserPage?.getURL() ?? null;
  // Only hostlet://app is forwarded.
  result.otherHost = (await forward(new Request('hostlet://other/api/openapi.json'))).status;
  // Built-in browser pool & private CDP bridge security gate (runs while standalone window is open to check non-topic isolation).
  const { smokeBrowserBridge } = await import('./smoke-browser.mjs');
  result.browserBridge = await smokeBrowserBridge({ BaseWindow, bridge: browserBridge, pool: browserPool, key: BROWSER_KEY, session, downloadTelemetry });
  // Closing the built-in browser destroys its pages.
  const pages = [browserPage, browserBar];
  browserWindow?.close();
  await new Promise((resolve) => setTimeout(resolve, 300));
  result.browserPagesDestroyed = pages.every((one) => one?.isDestroyed());
  // Step 3 real Electron workbench lifecycle: open topic tab -> dock -> freeze (real PNG capture) -> popOut -> dockBack (same WebContentsView) -> DevTools -> close.
  const step3Open = await mainWindow.webContents.executeJavaScript(`window.hostletDesktop.browser.open({ url: ${JSON.stringify(otherUrl)}, topicId: 'top_smoke' })`);
  const step3Entry = step3Open?.tabId != null ? browserPool.getEntry(step3Open.tabId) : null;
  const step3OrigView = step3Entry?.view ?? null;
  const step3Dock = step3Open?.tabId != null
    ? await mainWindow.webContents.executeJavaScript(`window.hostletDesktop.browser.dock({ tabId: ${Number(step3Open.tabId)}, bounds: { x: 100, y: 80, width: 640, height: 480 } })`)
    : null;
  await new Promise((resolve) => setTimeout(resolve, 250));
  const step3Freeze = step3Open?.tabId != null
    ? await mainWindow.webContents.executeJavaScript(`window.hostletDesktop.browser.freeze({ tabId: ${Number(step3Open.tabId)} })`)
    : null;
  const step3PopOut = step3Open?.tabId != null
    ? await mainWindow.webContents.executeJavaScript(`window.hostletDesktop.browser.popOut({ tabId: ${Number(step3Open.tabId)} })`)
    : null;
  const step3DockBack = step3Open?.tabId != null
    ? await mainWindow.webContents.executeJavaScript(`window.hostletDesktop.browser.dockBack({ tabId: ${Number(step3Open.tabId)}, topicId: 'top_smoke' })`)
    : null;
  const step3AliveSameView = !!step3Entry && step3Entry.view === step3OrigView && !step3Entry.wc.isDestroyed();
  if (step3Open?.tabId != null) {
    await mainWindow.webContents.executeJavaScript(`window.hostletDesktop.browser.close({ tabId: ${Number(step3Open.tabId)} })`);
  }
  result.desktopEmbed = {
    opened: !!step3Open?.ok,
    docked: !!step3Dock?.ok,
    frozenParked: !!step3Freeze?.ok && step3Entry?.mode !== 'docked',
    freezeImageCaptured: typeof step3Freeze?.image === 'string' && step3Freeze.image.startsWith('data:image/png;base64,'),
    poppedOut: !!step3PopOut?.ok,
    dockedBackSameView: !!step3DockBack?.ok && step3AliveSameView,
    closedCleanly: !!step3Entry?.wc?.isDestroyed(),
  };
  // The post from the other origin reached the host with that origin, and the host refused it.
  result.crossOrigin = forwarded.filter((one) => one.path === '/api/topics' && one.method === 'POST');
  // The host (bin/hostlet.js and the host it keeps) listens on no TCP port.
  const run = (command, args) => { try { return execFileSync(command, args, { encoding: 'utf8' }).trim(); } catch { return ''; } };
  const powershell = (script) => run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script]);
  const children = WINDOWS
    // (Only node: Windows also gives a console child its own conhost.exe.)
    ? powershell(`(Get-CimInstance Win32_Process -Filter "ParentProcessId=${host.pid} AND Name='node.exe'").ProcessId`)
    : run('pgrep', ['-P', String(host.pid)]);
  const pids = [String(host.pid), ...children.split(/\r?\n/).map((one) => one.trim()).filter(Boolean)];
  result.hostProcesses = pids.length;
  const exec = (command, commandArgs) => execFileSync(command, commandArgs, { encoding: 'utf8' });
  const listeners = (list) => { try { return tcpListeners(list, { exec }); } catch (error) { return { error: String(error.message ?? error) }; } };
  // The query sees a listener that is known to be there (this process's test page), so "none" for the host is real.
  result.shellListening = listeners([process.pid]);
  result.tcpListening = listeners(pids);
  // The host refuses a request over its socket without the key.
  result.withoutKey = await new Promise((resolve) => {
    const req = request({ socketPath: socket, agent: false, path: '/', headers: { host: 'app' } }, (res) => { res.resume(); resolve(res.statusCode); });
    req.once('error', (error) => resolve(`error ${error.code ?? error.message}`));
    req.end();
  });
  other.closeAllConnections?.();
  await new Promise((resolve) => other.close(resolve));
  // With the smoke test page closed, the Electron shell itself listens on no TCP port either.
  result.shellAfterCloseListening = listeners([process.pid]);
  // Restart from the tray menu: the console opens its restart dialog. After "now" there, the host goes and comes back by
  // itself, and an event stream the console opens while it is away connects once it is back.
  requestRestart();
  await until(() => mainWindow.webContents.executeJavaScript(`!!document.querySelector('[data-pop="restart.waiting"]')`), 60_000, 'the console did not open its restart dialog');
  await mainWindow.webContents.executeJavaScript(`fetch('/api/host/restart/choose', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"choice":"now"}' }).then(() => {}, () => {})`);
  await until(async () => !(await answers(socket)), 120_000, 'the host did not go for a restart', 20);
  const reconnected = mainWindow.webContents.executeJavaScript(`new Promise((resolve) => {
    const s = new EventSource('/api/events'); s.onopen = () => { s.close(); resolve('open'); };
    s.onerror = () => { if (s.readyState === EventSource.CLOSED) resolve('closed'); };
  })`);
  await until(() => answers(socket), 120_000, 'the host did not come back from a restart');
  result.eventsAfterRestart = await reconnected;
  console.log(`[desktop] smoke ${JSON.stringify(result)}`);
  const ok = result.about === 200 && result.change === 200 && result.open?.open === 'builtin' && result.events === 'open'
    && result.bridge === 'object' && result.hasLegacyOpenView === false && result.local === true && result.crossOriginCreated === false
    && result.crossOrigin.length === 1 && result.crossOrigin[0].origin === new URL(otherUrl).origin && result.crossOrigin[0].status === 403 && result.builtinBrowser === otherUrl && result.permissions.console === 'granted' && result.permissions.site !== 'granted' && result.permissions.frame !== 'granted'
    && result.otherHost === 404 && result.browserBridge?.ok === true && result.browserPagesDestroyed === true
    && result.desktopEmbed?.opened === true && result.desktopEmbed?.docked === true && result.desktopEmbed?.frozenParked === true
    && result.desktopEmbed?.poppedOut === true && result.desktopEmbed?.dockedBackSameView === true && result.desktopEmbed?.closedCleanly === true
    && result.hostProcesses === 2 && result.withoutKey === 403
    && result.browserKeyLeaked === false && result.browserSocketLeaked === false
    && result.updaterKeyLeaked === false && result.updaterSocketLeaked === false
    && result.updaterBridge?.ok === true
    && result.eventsAfterRestart === 'open'
    && Array.isArray(result.shellListening) && result.shellListening.some((one) => one.endsWith(`:${new URL(otherUrl).port}`))
    && Array.isArray(result.shellAfterCloseListening) && result.shellAfterCloseListening.length === 0
    && Array.isArray(result.tcpListening) && result.tcpListening.length === 0
    // scripts/smoke.mjs starts the app the way Finder does (bare PATH) with a stand-in codex only its login shell's
    // profile puts on PATH: the host has to find it there.
    && (!process.env.HOSTLET_DESKTOP_SMOKE_CODEX || result.clients.codex === process.env.HOSTLET_DESKTOP_SMOKE_CODEX);
  process.exitCode = ok ? 0 : 1;
  app.quit();
}

app.whenReady().then(async () => {
  if (SMOKE && process.platform === 'darwin') app.dock?.hide();
  // Windows and Linux: no File/Edit/View/Window bar over the console (editing keys still work in text fields).
  // macOS keeps its menu, which carries the standard shortcuts.
  if (process.platform !== 'darwin') Menu.setApplicationMenu(null);
  if (!SMOKE) { makeTray(); openStartup(); }
  const shellEnv = loginShellEnv();
  const recordedDataDir = installedDataDir();
  try { socket = await prepareSocket(); }
  catch (error) { return fail(error.message); }
  protocol.handle('hostlet', forward);
  limitSessionPermissions(session.defaultSession, CONSOLE_PERMISSIONS, { fromHost: true, isHostPage });
  browserPool = createBrowserPool({
    BaseWindow,
    WebContentsView,
    session,
    shell,
    here: HERE,
    smoke: SMOKE,
    zh: app.getLocale().startsWith('zh'),
    onDownloadTelemetry: (entry) => { if (SMOKE) downloadTelemetry.push(entry); },
    onStateChange: (snapshot) => {
      if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed()) {
        const windowVisible = SMOKE || (mainWindow.isVisible() && !mainWindow.isMinimized());
        mainWindow.webContents.send('desktop:browser:state', { ...snapshot, windowVisible });
      }
    },
    onFocusTopicTab: (payload) => {
      if (!SMOKE) openConsole();
      if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed()) {
        mainWindow.webContents.send('desktop:browser:focus', payload);
      }
    },
  });
  try {
    browserBridge = createCdpBridge({
      pool: browserPool,
      key: BROWSER_KEY,
      socketPath: resolveBrowserSocketPath(app.getPath('userData')),
    });
    await browserBridge.start();
  } catch (error) {
    return fail(error.message);
  }
  let pendingBoot = null;
  if (app.isPackaged || SMOKE) {
    try {
      const hostPkgVersion = JSON.parse(readFileSync(join(HOSTLET_ROOT, 'package.json'), 'utf8')).version;
      const appVersion = app.isPackaged ? app.getVersion() : hostPkgVersion;
      updaterBridge = createDesktopUpdater({
        userDataDir: app.getPath('userData'),
        socketPath: resolveUpdaterSocketPath(app.getPath('userData')),
        key: UPDATER_KEY,
        appVersion,
        isPackaged: app.isPackaged,
        execPath: process.execPath,
        launchEnvHome: LAUNCH_ENV_HOME,
        launchEnvTopics: LAUNCH_ENV_TOPICS,
        getLaunchBootstrapHome: () => activeBootstrapHome,
        openPath: (filePath) => shell.openPath(filePath),
        requestHostStop: requestHostStopForUpgrade,
        exitForUpgrade: () => {
          quitting = true;
          void browserBridge?.close().catch(() => {});
          void updaterBridge?.close().catch(() => {});
          browserPool?.dispose();
          app.exit(0);
        },
        onUpgradeFailed: (record) => {
          if (!SMOKE && record?.error) {
            dialog.showErrorBox('Hostlet', `${record.error}${record.recoveryPath ? `\n\n${record.recoveryPath}` : ''}`);
          }
          if (!host) {
            quitting = true;
            void browserBridge?.close().catch(() => {});
            void updaterBridge?.close().catch(() => {});
            browserPool?.dispose();
            app.quit();
          }
        },
        helperHeadless: SMOKE,
        getHostPid: () => host?.pid,
      });
      await updaterBridge.start();
      pendingBoot = updaterBridge.reconcileOnBoot().pendingBoot;
    } catch (error) {
      return fail(error.message);
    }
  }
  const [environment, recorded] = await Promise.all([shellEnv, recordedDataDir]);
  startHost(environment, recorded, pendingBoot);
  try { if (!await untilListening()) return; }
  catch (error) { return fail(error.message); }
  hostReady = true;
  openConsole();
  if (SMOKE) await smoke().catch((error) => { console.error(`[desktop] smoke failed: ${error.stack}`); process.exitCode = 1; app.quit(); });
});
