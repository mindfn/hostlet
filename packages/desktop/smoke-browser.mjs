// End-to-end Electron smoke checks for the desktop built-in browser pool and CDP bridge.
// Runs inside `HOSTLET_DESKTOP_SMOKE=1` on both macOS and Windows CI runners.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PERSIST_BROWSER_PARTITION } from './cdp-policy.mjs';

function openClient(socketPath) {
  return new Promise((resolve, reject) => {
    const sock = connect(socketPath);
    let buf = '';
    const pending = new Map();
    const events = [];
    const waiters = [];
    let authResolve;
    let authReject;
    let nextId = 1;

    sock.setEncoding('utf8');
    sock.on('data', (chunk) => {
      buf += chunk;
      let idx;
      while ((idx = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        if (msg.type === 'auth_ok' && authResolve) {
          const r = authResolve;
          authResolve = authReject = null;
          r(msg);
          continue;
        }
        if (msg.type === 'auth_error' && authReject) {
          const r = authReject;
          authResolve = authReject = null;
          r(new Error(msg.error || 'auth_error'));
          continue;
        }
        if (msg.id != null && pending.has(msg.id)) {
          const { res, rej } = pending.get(msg.id);
          pending.delete(msg.id);
          if (msg.error) rej(new Error(typeof msg.error === 'string' ? msg.error : msg.error.message));
          else res(msg.result);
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
        auth(payload, timeoutMs = 15_000) {
          return new Promise((res, rej) => {
            const timer = setTimeout(() => {
              authResolve = authReject = null;
              rej(new Error('Timed out waiting for bridge auth'));
            }, timeoutMs);
            authResolve = (v) => { clearTimeout(timer); res(v); };
            authReject = (e) => { clearTimeout(timer); rej(e); };
            sock.write(`${JSON.stringify({ type: 'auth', ...payload })}\n`);
          });
        },
        cdp(method, params = {}, sessionId, timeoutMs = 20_000) {
          return new Promise((res, rej) => {
            const id = nextId++;
            const timer = setTimeout(() => {
              if (!pending.delete(id)) return;
              rej(new Error(`Timed out waiting for CDP ${method}`));
            }, timeoutMs);
            pending.set(id, {
              res: (v) => { clearTimeout(timer); res(v); },
              rej: (e) => { clearTimeout(timer); rej(e); },
            });
            sock.write(`${JSON.stringify({ id, ...(sessionId ? { sessionId } : {}), method, params })}\n`);
          });
        },
        control(op, args = {}, timeoutMs = 15_000) {
          return new Promise((res, rej) => {
            const id = nextId++;
            const timer = setTimeout(() => {
              if (!pending.delete(id)) return;
              rej(new Error(`Timed out waiting for control ${op}`));
            }, timeoutMs);
            pending.set(id, {
              res: (v) => { clearTimeout(timer); res(v); },
              rej: (e) => { clearTimeout(timer); rej(e); },
            });
            sock.write(`${JSON.stringify({ control: true, id, op, args })}\n`);
          });
        },
        waitEvent(pred, timeoutMs = 15_000) {
          const hit = events.find(pred);
          if (hit) return Promise.resolve(hit);
          return new Promise((res, rej) => {
            const timer = setTimeout(() => rej(new Error('Timed out waiting for bridge event')), timeoutMs);
            waiters.push({ pred, res, timer });
          });
        },
        events,
        close() {
          return new Promise((res) => {
            if (sock.destroyed) return res();
            sock.once('close', res);
            sock.destroy();
          });
        },
      });
    });
  });
}

async function expectReject(promise, pattern) {
  try {
    await promise;
    return false;
  } catch (error) {
    return pattern.test(String(error?.message ?? error));
  }
}

export async function smokeBrowserBridge({ BaseWindow, bridge, pool, key, session, downloadTelemetry }) {
  const mark = (step) => console.error(`[desktop:smoke-browser] ${step}`);
  mark('start');
  const scratch = mkdtempSync(join(tmpdir(), 'hl-desktop-browser-smoke-'));
  const topicADir = join(scratch, 'topic-a');
  const outsideFile = join(scratch, 'secret.txt');
  mkdirSync(topicADir, { recursive: true });
  const uploadOkFile = join(topicADir, 'allowed.txt');
  writeFileSync(uploadOkFile, 'allowed-payload');
  writeFileSync(outsideFile, 'outside-secret');

  const testServer = createServer((req, res) => {
    if (req.url === '/download') {
      res.writeHead(200, {
        'content-type': 'application/octet-stream',
        'content-disposition': 'attachment; filename="report.txt"',
      });
      res.end('agent-download-body');
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><html><head><title>Smoke Page</title></head><body>
      <button id="btn" style="width:120px;height:40px" onclick="window.__clicked=(window.__clicked||0)+1">Click</button>
      <input id="file" type="file" />
      <a id="dl" href="/download">Download</a>
    </body></html>`);
  });
  await new Promise((resolve) => testServer.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${testServer.address().port}`;

  const out = {};
  const clients = [];
  try {
    // 1. No --remote-debugging-port on Electron process.
    const allArgs = [...process.execArgv, ...process.argv];
    out.noRemoteDebuggingPort = !allArgs.some((a) => a.includes('remote-debugging-port'));

    // 2. Wrong key and missing topicId are refused.
    const badKey = await openClient(bridge.socketPath);
    clients.push(badKey);
    out.badKeyRejected = await expectReject(badKey.auth({ key: 'wrong-key-value', role: 'cdp', topicId: 'top_a' }), /Forbidden/i);
    await badKey.close();

    const noTopic = await openClient(bridge.socketPath);
    clients.push(noTopic);
    out.missingTopicRejected = await expectReject(noTopic.auth({ key, role: 'cdp' }), /topicId/i);
    await noTopic.close();

    // 3. Seed sentinel cookies into defaultSession and persist:browser to verify strict partition isolation.
    await session.defaultSession.cookies.set({ url: `${baseUrl}/`, name: 'console_sentinel', value: 'TOP_SECRET_DEFAULT' });
    await session.fromPartition(PERSIST_BROWSER_PARTITION).cookies.set({ url: `${baseUrl}/`, name: 'browser_sentinel', value: 'PERSIST_OK' });

    // 4. Authenticated Topic A & Topic B connections.
    const clientA = await openClient(bridge.socketPath);
    clients.push(clientA);
    await clientA.auth({ key, role: 'cdp', topicId: 'top_a' });
    await clientA.cdp('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true });

    const clientB = await openClient(bridge.socketPath);
    clients.push(clientB);
    await clientB.auth({ key, role: 'cdp', topicId: 'top_b' });
    await clientB.cdp('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true });

    // 5. Target.getTargets & unregistered commands denied; Storage.getCookies never leaks defaultSession.
    out.rootGetTargetsDenied = await expectReject(clientA.cdp('Target.getTargets'), /Disallowed root CDP command/);
    const cookiesRes = await clientA.cdp('Storage.getCookies');
    const cookieNames = (cookiesRes.cookies ?? []).map((c) => c.name);
    out.cookiesIsolated = cookieNames.includes('browser_sentinel') && !cookieNames.includes('console_sentinel');

    // 6. Create parked tab in Topic A, verify Topic B cannot see/close it, nor see standalone non-topic window.
    mark('create-tab');
    const created = await clientA.cdp('Target.createTarget', { url: `${baseUrl}/` });
    const attached = await clientA.waitEvent((e) => e.method === 'Target.attachedToTarget' && e.params?.targetInfo?.targetId === created.targetId);
    const sidA = attached.params.sessionId;
    await clientA.cdp('Page.enable', {}, sidA);
    await clientA.cdp('Runtime.enable', {}, sidA);
    await clientA.cdp('DOM.enable', {}, sidA);

    // Wait for page DOM ready.
    for (let i = 0; i < 60; i++) {
      const ready = await clientA.cdp('Runtime.evaluate', { expression: 'document.readyState === "complete" && !!document.getElementById("btn")', returnByValue: true }, sidA);
      if (ready?.result?.value === true) break;
      await new Promise((r) => setTimeout(r, 100));
    }

    const tabsA = await clientA.control('listTabs');
    const tabsB = await clientB.control('listTabs');
    out.topicIsolation = tabsA.length === 1 && tabsB.length === 0
      && await expectReject(clientB.cdp('Target.getTargetInfo', { targetId: created.targetId }), /Unknown targetId/);

    // 7. Tab allowlist & URL scheme defense.
    out.tabUnregisteredDenied = await expectReject(clientA.cdp('Page.notInAllowlist', {}, sidA), /Disallowed tab CDP command/);
    out.tabGetTargetsDenied = await expectReject(clientA.cdp('Target.getTargets', {}, sidA), /Disallowed tab CDP command/);
    out.blockedHostletNav = await expectReject(clientA.cdp('Page.navigate', { url: 'hostlet://app/' }, sidA), /Blocked URL scheme/);
    out.blockedFileNav = await expectReject(clientA.cdp('Page.navigate', { url: 'file:///etc/hosts' }, sidA), /Blocked URL scheme/);

    // 8. Parked tab click & screenshot work while hidden.
    mark('parked-click-and-shot');
    const rectRes = await clientA.cdp('Runtime.evaluate', {
      expression: '(() => { const r = document.getElementById("btn").getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()',
      returnByValue: true,
    }, sidA);
    const { x, y } = rectRes.result.value;
    await clientA.cdp('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 }, sidA);
    await clientA.cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 }, sidA);
    const clickedRes = await clientA.cdp('Runtime.evaluate', { expression: 'window.__clicked || 0', returnByValue: true }, sidA);
    const shot = await clientA.cdp('Page.captureScreenshot', { format: 'png' }, sidA);
    out.parkedClickAndShot = clickedRes?.result?.value === 1 && typeof shot?.data === 'string' && shot.data.length > 200;

    // 9. File upload roots guard (no lease -> rejected; outside roots -> rejected; inside roots -> accepted).
    const doc = await clientA.cdp('DOM.getDocument', { depth: -1 }, sidA);
    const inputNode = await clientA.cdp('Runtime.evaluate', { expression: 'document.getElementById("file")' }, sidA);
    const described = await clientA.cdp('DOM.requestNode', { objectId: inputNode.result.objectId }, sidA);
    const nodeId = described.nodeId || doc.root.nodeId;
    out.uploadWithoutLeaseRejected = await expectReject(
      clientA.cdp('DOM.setFileInputFiles', { nodeId, files: [uploadOkFile] }, sidA),
      /active call lease/i,
    );
    await clientA.control('call.begin', { callId: 'smoke-call-1', tabId: tabsA[0].tabId, roots: [topicADir] });
    out.uploadOutsideRootsRejected = await expectReject(
      clientA.cdp('DOM.setFileInputFiles', { nodeId, files: [outsideFile] }, sidA),
      /outside authorized topic roots/i,
    );
    await clientA.cdp('DOM.setFileInputFiles', { nodeId, files: [uploadOkFile] }, sidA);
    const fileCount = await clientA.cdp('Runtime.evaluate', { expression: 'document.getElementById("file").files.length', returnByValue: true }, sidA);
    out.uploadInsideRootsAllowed = fileCount?.result?.value === 1;

    // 10. Causal download attribution:
    mark('downloads');
    //   10a) Timer-driven background download during an active lease (no user gesture, no Page.navigate) -> MUST NOT auto-save (`unattributed-download`).
    const beforeTimerLen = downloadTelemetry.length;
    await clientA.cdp('Runtime.evaluate', { expression: 'setTimeout(() => document.getElementById("dl").click(), 10); true' }, sidA);
    for (let i = 0; i < 40; i++) {
      if (downloadTelemetry.length > beforeTimerLen) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    const timerRecord = downloadTelemetry.slice(beforeTimerLen).find((t) => t.action === 'user-confirmation');
    out.timerDownloadNotAutoSaved = !!timerRecord && timerRecord.reason === 'unattributed-download';

    //   10b) Causal Agent user-gesture action under active lease -> auto-saved in <topicADir>/tmp/browser.
    const beforeDlLen = downloadTelemetry.length;
    await clientA.cdp('Runtime.evaluate', { expression: 'document.getElementById("dl").click(); true', userGesture: true }, sidA);
    for (let i = 0; i < 60; i++) {
      const done = clientA.events.find((e) => e.method === 'Browser.downloadProgress' && e.params?.state === 'completed');
      if (done) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    const savedRecord = downloadTelemetry.slice(beforeDlLen).find((t) => t.action === 'agent-saved');
    out.agentDownloadSaved = !!savedRecord && existsSync(savedRecord.savePath)
      && readFileSync(savedRecord.savePath, 'utf8') === 'agent-download-body';

    //   10c) Download with no active lease -> user confirmation (`no-active-call`).
    await clientA.control('call.end', { callId: 'smoke-call-1' });
    const beforeUnattributed = downloadTelemetry.length;
    await clientA.cdp('Runtime.evaluate', { expression: 'document.getElementById("dl").click(); true', userGesture: true }, sidA);
    for (let i = 0; i < 40; i++) {
      if (downloadTelemetry.length > beforeUnattributed) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    const unattr = downloadTelemetry.slice(beforeUnattributed).find((t) => t.action === 'user-confirmation');
    out.unattributedDownloadNotAutoSaved = !!unattr && unattr.reason === 'no-active-call';

    // 11. Real mouse input (`before-mouse-event`) vs CDP input, human-contention download fallback,
    // ephemeral non-adoptability, and auto-reap preservation.
    mark('mouse-and-reap');
    const isWin = process.platform === 'win32';
    const hostWin = new BaseWindow({
      width: 800,
      height: 600,
      show: false,
      ...(isWin ? { x: 0, y: 0, frame: false, skipTaskbar: true, focusable: false, opacity: 0 } : {}),
    });
    if (isWin) {
      hostWin.setIgnoreMouseEvents?.(true);
      hostWin.showInactive?.();
    }
    try {
      const persistTabId = tabsA[0].tabId;
      pool.attachViewToHostWindow(persistTabId, hostWin, { x: 0, y: 0, width: 800, height: 600 }, 'docked');
      // CDP mouse click on a docked tab must NOT mark adoptedByHuman or lastHumanInputAt.
      await clientA.cdp('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 }, sidA);
      await clientA.cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 }, sidA);
      const afterCdpClick = (await clientA.control('listTabs')).find((t) => t.tabId === persistTabId);
      const cdpDidNotAdopt = afterCdpClick?.adoptedByHuman === false;

      // Start an active Agent lease, then send a REAL Electron mouseDown to trigger `before-mouse-event`.
      await clientA.control('call.begin', { callId: 'smoke-contention', tabId: persistTabId, roots: [topicADir] });
      await new Promise((r) => setTimeout(r, 20));
      const persistEntry = pool.getEntry(persistTabId);
      persistEntry.wc.sendInputEvent({ type: 'mouseDown', x: Math.round(x), y: Math.round(y), button: 'left', clickCount: 1 });
      persistEntry.wc.sendInputEvent({ type: 'mouseUp', x: Math.round(x), y: Math.round(y), button: 'left', clickCount: 1 });
      await new Promise((r) => setTimeout(r, 100));
      const afterMouseClick = (await clientA.control('listTabs')).find((t) => t.tabId === persistTabId);
      const mouseAdopted = afterMouseClick?.adoptedByHuman === true;

      // Trigger download during active lease after real human mouse input -> MUST hit human-contention (user confirmation, not auto-saved).
      const beforeContentionLen = downloadTelemetry.length;
      await clientA.cdp('Runtime.evaluate', { expression: 'document.getElementById("dl").click(); true', userGesture: true }, sidA);
      for (let i = 0; i < 40; i++) {
        if (downloadTelemetry.length > beforeContentionLen) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      const contentionRecord = downloadTelemetry.slice(beforeContentionLen).find((t) => t.action === 'user-confirmation');
      await clientA.control('call.end', { callId: 'smoke-contention' });
      out.mouseAdoptionAndContention = cdpDidNotAdopt && mouseAdopted
        && !!contentionRecord && contentionRecord.reason === 'human-contention';

      // Create an ephemeral tab, attach it to hostWin, send real mouseDown -> MUST stay adoptedByHuman === false.
      const eph = await clientA.cdp('Target.createBrowserContext');
      const ephTab = await clientA.cdp('Target.createTarget', { url: 'about:blank', browserContextId: eph.browserContextId });
      const tabsWithEph = await clientA.control('listTabs');
      const ephTabMeta = tabsWithEph.find((t) => t.targetId === ephTab.targetId);
      if (ephTabMeta) {
        pool.attachViewToHostWindow(ephTabMeta.tabId, hostWin, { x: 0, y: 0, width: 800, height: 600 }, 'docked');
        const ephEntry = pool.getEntry(ephTabMeta.tabId);
        ephEntry.wc.sendInputEvent({ type: 'mouseDown', x: 10, y: 10, button: 'left', clickCount: 1 });
        ephEntry.wc.sendInputEvent({ type: 'mouseUp', x: 10, y: 10, button: 'left', clickCount: 1 });
        await new Promise((r) => setTimeout(r, 100));
      }
      const tabsAfterEphClick = await clientA.control('listTabs');
      const ephAfterClick = tabsAfterEphClick.find((t) => t.targetId === ephTab.targetId);
      out.ephemeralNonAdoptable = !!ephAfterClick && ephAfterClick.adoptedByHuman === false;

      // Return persist tab to parkWindow before closing temporary hostWin so its WebContents stays alive.
      pool.parkTab(persistTabId);
      if (ephTabMeta) pool.parkTab(ephTabMeta.tabId);
    } finally {
      if (!hostWin.isDestroyed()) hostWin.destroy();
    }

    // Create an unadopted Agent tab alongside the mouse-adopted persistent tab, disconnect, and verify reap behavior.
    const unadopted = await clientA.cdp('Target.createTarget', { url: 'about:blank' });
    await clientA.close();
    await new Promise((r) => setTimeout(r, 200));
    const clientA2 = await openClient(bridge.socketPath);
    clients.push(clientA2);
    await clientA2.auth({ key, role: 'cdp', topicId: 'top_a' });
    const ctxAfterDisconnect = await clientA2.cdp('Target.getBrowserContexts');
    const tabsAfterDisconnect = await clientA2.control('listTabs');
    const closeAgentRes = await clientA2.control('closeAgentTabs');
    const tabsAfterReap = await clientA2.control('listTabs');
    out.disconnectAndReapSafe = ctxAfterDisconnect.browserContextIds.length === 0
      && tabsAfterDisconnect.some((t) => t.tabId === tabsA[0].tabId)
      && tabsAfterDisconnect.some((t) => t.targetId === unadopted.targetId)
      && closeAgentRes.kept === 1 && closeAgentRes.closed === 1
      && tabsAfterReap.length === 1 && tabsAfterReap[0].tabId === tabsA[0].tabId;

    // Clean up adopted test tab explicitly.
    await clientA2.cdp('Target.closeTarget', { targetId: created.targetId });
    await clientA2.close();
    await clientB.close();

    out.ok = Object.values(out).every((v) => v === true);
    mark(`done ok=${out.ok}`);
    return out;
  } finally {
    for (const c of clients) {
      try { await c.close(); } catch {}
    }
    testServer.closeAllConnections?.();
    await new Promise((resolve) => testServer.close(resolve));
    rmSync(scratch, { recursive: true, force: true });
  }
}
