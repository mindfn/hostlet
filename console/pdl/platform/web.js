/* 平台适配 · 网页：平台的能力（剪贴板、下载、选文件、通知、窗口、主题包 YAML 的读写）由这一层接到引擎的平台口上（engine/platform.js 的 platformProvide）。
   安装包（桌面）只换这一层。网页里能力条件 app.desktop 决定是否出现桌面版的部分（系统配置里的“桌面更新”一节）。 */
'use strict';
WHEN['app.desktop'] = function () { return true; };
/* 用户素材独立保存，个人外观偏好只保存素材 id；完整图片不进入 CSS 变量或 localStorage。 */
let assetDb;
function webAssetDb() {
  if (!assetDb) assetDb = new Promise(function (resolve, reject) {
    const r = indexedDB.open('pdl-assets');
    r.onupgradeneeded = function () { r.result.createObjectStore('assets'); };
    r.onsuccess = function () { resolve(r.result); };
    r.onerror = function () { reject(r.error); };
  }).catch(function (error) { assetDb = null; throw error; });
  return assetDb;
}
function webAssetRecord(db, id, value) {
  return new Promise(function (resolve, reject) {
    const tx = db.transaction('assets', value === undefined ? 'readonly' : 'readwrite'), st = tx.objectStore('assets');
    const r = value === undefined ? st.get(id) : st.put(value, id);
    tx.oncomplete = function () { resolve(r.result); };
    tx.onabort = tx.onerror = function () { reject(tx.error); };
  });
}
async function webAsset(id, value) { return webAssetRecord(await webAssetDb(), id, value); }
const WEB_ASSETS = {};
async function webAssetGet(id) {
  if (WEB_ASSETS[id]) return WEB_ASSETS[id];
  const stored = await webAsset(id);
  if (!stored) return;
  const data = typeof stored.src === 'string' ? await fetch(stored.src).then(function (r) { return r.blob(); }) : stored.src;   /* 存 Blob；data URL 先转成 Blob——完整图片不能进 CSS 变量 */
  return WEB_ASSETS[id] = Object.assign({}, stored, { src: URL.createObjectURL(data) });
}
async function webAssetPut(id, value) {
  const data = await fetch(value.src).then(function (r) { return r.blob(); });
  await webAsset(id, Object.assign({}, value, { src: data }));   /* 直接存 Blob（不转 base64：小三分之一，读的时候也不用再解码） */
  if (WEB_ASSETS[id]) URL.revokeObjectURL(WEB_ASSETS[id].src);
  return WEB_ASSETS[id] = Object.assign({}, value, { src: URL.createObjectURL(data) });
}
async function webAssetRemove(id) {
  const db = await webAssetDb();
  await new Promise(function (resolve, reject) { const tx = db.transaction('assets', 'readwrite'); tx.objectStore('assets').delete(id); tx.oncomplete = resolve; tx.onabort = tx.onerror = function () { reject(tx.error); }; });
  if (WEB_ASSETS[id]) URL.revokeObjectURL(WEB_ASSETS[id].src);
  delete WEB_ASSETS[id];
}
let webFilePicker = null;
window.addEventListener('click', function (e) {
  if (webFilePicker && e.target === webFilePicker.input) e.stopImmediatePropagation();
}, true);
function webSelectFiles({ accept, multiple = false, signal } = {}) {
  if (signal?.aborted) return Promise.resolve([]);
  if (webFilePicker) webFilePicker.finish([]);
  return new Promise(function (resolve, reject) {
    const input = document.createElement('input');
    input.type = 'file';
    input.multiple = !!multiple;
    if (accept) input.accept = accept;
    input.tabIndex = -1;
    input.setAttribute('aria-hidden', 'true');
    Object.assign(input.style, {
      position: 'fixed', top: '0', left: '0', width: '1px', height: '1px',
      opacity: '0', pointerEvents: 'none', margin: '0', padding: '0', border: '0', overflow: 'hidden',
    });
    let settled = false;
    const onChange = function (e) { e.stopPropagation(); finish(Array.from(input.files || [])); };
    const onCancel = function (e) { e.stopPropagation(); finish([]); };
    const onAbort = function () { finish([]); };
    const cleanup = function () {
      if (webFilePicker && webFilePicker.input === input) webFilePicker = null;
      input.removeEventListener('change', onChange);
      input.removeEventListener('cancel', onCancel);
      if (signal) signal.removeEventListener('abort', onAbort);
      input.remove();
    };
    const finish = function (files) {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(files);
    };
    const fail = function (error) {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };
    webFilePicker = { input: input, finish: finish };
    input.addEventListener('change', onChange, { once: true });
    input.addEventListener('cancel', onCancel, { once: true });
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    try {
      (document.body || document.documentElement).appendChild(input);
      input.click();
    } catch (error) {
      fail(error);
    }
  });
}
/* Use the system bitmap only for the paste that just failed to provide a readable file.
   Do not read on copy, on an ordinary paste, or after the user has moved to another operation. */
let webPaste = null;
function webEndPaste() { webPaste = null; }
window.addEventListener('paste', function (e) {
  webPaste = e.isTrusted ? { time: e.timeStamp, used: false } : null;
}, true);
for (const type of ['copy', 'cut', 'blur']) window.addEventListener(type, webEndPaste);
navigator.clipboard?.addEventListener?.('clipboardchange', webEndPaste);
async function webPasteImage(time) {
  const desktop = webDesktop();
  if (desktop?.pasteImage) return desktop.pasteImage(time);
  const paste = webPaste;
  if (!paste || paste.used || time !== paste.time || performance.now() - time > 1000 || !document.hasFocus()) return;
  paste.used = true;
  if (!navigator.clipboard?.read) return;
  const items = await navigator.clipboard.read();
  for (const type of ['image/png', 'image/jpeg']) {
    const item = items.find(function (it) { return it.types.includes(type); });
    if (!item) continue;
    const bytes = await (await item.getType(type)).arrayBuffer();
    if (paste === webPaste && document.hasFocus() && bytes.byteLength) return { type, bytes };
  }
}
platformProvide({
  pasteImage: webPasteImage,
  richRender: function (kind, src, inline) { return import('/pdl/platform/rich-markdown.mjs').then(({ renderRichMarkdown }) => renderRichMarkdown(kind, src, inline)); },
  assets: { get: webAssetGet, put: webAssetPut, remove: webAssetRemove },
  clipboard: function (text) { try { navigator.clipboard.writeText(text); } catch (e) { /* 剪贴板不可用时忽略 */ } },
  /* PNG 图片（base64）写进剪贴板：内容来自插件面板，这里校验一次（PNG、不超过 8 MB） */
  clipboardImage: function (base64) {
    const bytes = /^[A-Za-z0-9+/]*={0,2}$/.test(base64 || '') ? Uint8Array.from(atob(base64), function (c) { return c.charCodeAt(0); }) : new Uint8Array(0);
    if (bytes.length > 8000000 || ![137, 80, 78, 71, 13, 10, 26, 10].every(function (v, i) { return bytes[i] === v; })) return Promise.reject(new Error(tc('platform.clipboardImage.invalid')));
    return navigator.clipboard.write([new ClipboardItem({ 'image/png': new Blob([bytes], { type: 'image/png' }) })]);
  },
  download: function (name, text, type) { try { const a = document.createElement('a'); a.href = typeof text === 'object' ? text.url : URL.createObjectURL(new Blob([text], { type: type || 'text/plain' })); a.download = name; document.body.appendChild(a); a.click(); a.remove(); } catch (e) { /* 下载不可用时忽略 */ } },
  selectFiles: webSelectFiles,
  pickFiles: function (accept, fn) { return webSelectFiles({ accept, multiple: true }).then(function (files) { if (files.length) return fn(files); }); },
  pickFile: function (accept, fn) { return webSelectFiles({ accept }).then(function (files) { if (files.length) return fn(files[0]); }); },
  notify: function (title, body) { try { if (typeof Notification !== 'undefined' && Notification.permission === 'granted') new Notification(title, { body: body }); } catch (e) { /* 通知不可用时忽略 */ } },
  /* 用 HTTP 局域网地址打开时没有 crypto.randomUUID（只在安全来源里有）：用随机字节拼一个 v4 */
  uuid: function () {
    if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();
    const b = crypto.getRandomValues(new Uint8Array(16));
    b[6] = (b[6] & 0x0f) | 0x40; b[8] = (b[8] & 0x3f) | 0x80;
    const x = Array.from(b, function (n) { return n.toString(16).padStart(2, '0'); }).join('');
    return x.slice(0, 8) + '-' + x.slice(8, 12) + '-' + x.slice(12, 16) + '-' + x.slice(16, 20) + '-' + x.slice(20);
  },
  window: function () { /* 网页里没有窗口控制 */ }
});

/* Mobile keyboards shrink the visual viewport (and in iOS standalone PWA also innerHeight); track baseline height per orientation, avoid redundant root writes, and reserve clearance when iOS shows a floating accessory bar without shrinking the viewport (e.g. external Bluetooth keyboard). */
if (window.visualViewport) {
  const viewport = window.visualViewport;
  const ACCESSORY_BAR_HEIGHT = '68px';
  const ACCESSORY_DELAY_MS = 350;
  let baseWidth = 0, baseHeight = 0, lastH = '', lastT = '', lastB = '';
  let accessoryTimer = 0, accessoryBar = false, wasShrunk = false;
  function setVar(style, name, value, prev) {
    if (value === prev) return prev;
    if (value) style.setProperty(name, value);
    else style.removeProperty(name);
    return value;
  }
  function isEditable(el) {
    if (!el) return false;
    if (el.isContentEditable) return true;
    const tag = el.tagName;
    return tag === 'TEXTAREA' || (tag === 'INPUT' && !/^(button|checkbox|file|hidden|image|radio|range|reset|submit)$/i.test(el.type || ''));
  }
  function isAppleTouch() {
    const nav = typeof navigator !== 'undefined' ? navigator : null;
    const ua = (nav && nav.userAgent) || '';
    return /iPhone|iPad|iPod/i.test(ua) || (/Macintosh/i.test(ua) && ((nav && nav.maxTouchPoints) || 0) > 1);
  }
  function clearAccessory() {
    if (accessoryTimer) { clearTimeout(accessoryTimer); accessoryTimer = 0; }
    accessoryBar = false;
  }
  function fitViewport() {
    const style = document.documentElement.style;
    if (viewport.scale !== 1 || !window.matchMedia('(pointer: coarse)').matches) {
      clearAccessory();
      wasShrunk = false;
      baseWidth = baseHeight = 0;
      lastH = setVar(style, '--visual-height', '', lastH);
      lastT = setVar(style, '--visual-top', '', lastT);
      lastB = setVar(style, '--safe-bottom', '', lastB);
      return;
    }
    const width = Math.round(viewport.width);
    if (Math.abs(width - baseWidth) > 20) { baseWidth = width; baseHeight = 0; }
    baseHeight = Math.max(baseHeight, window.innerHeight, viewport.height);
    lastH = setVar(style, '--visual-height', viewport.height + 'px', lastH);
    lastT = setVar(style, '--visual-top', viewport.offsetTop + 'px', lastT);
    const shrink = baseHeight - viewport.height;
    const focused = isEditable(document.activeElement);
    const viewportShrunk = shrink > 120 || (shrink > 40 && focused);
    if (viewportShrunk) {
      wasShrunk = true;
      clearAccessory();
      lastB = setVar(style, '--safe-bottom', '0px', lastB);
    } else {
      if (wasShrunk) {
        wasShrunk = false;
        if (focused) scheduleAccessory();
      }
      if (accessoryBar && focused) {
        lastB = setVar(style, '--safe-bottom', ACCESSORY_BAR_HEIGHT, lastB);
      } else {
        accessoryBar = false;
        lastB = setVar(style, '--safe-bottom', '', lastB);
      }
    }
  }
  function scheduleAccessory() {
    clearAccessory();
    if (viewport.scale !== 1 || !window.matchMedia('(pointer: coarse)').matches || !isAppleTouch()) return;
    accessoryTimer = setTimeout(function () {
      accessoryTimer = 0;
      if (viewport.scale !== 1 || !window.matchMedia('(pointer: coarse)').matches) return;
      if (isEditable(document.activeElement) && baseHeight - viewport.height <= 40) {
        accessoryBar = true;
        fitViewport();
      }
    }, ACCESSORY_DELAY_MS);
  }
  viewport.addEventListener('resize', fitViewport);
  viewport.addEventListener('scroll', fitViewport);
  window.addEventListener('resize', fitViewport);
  if (document.addEventListener) {
    document.addEventListener('focusin', function (e) {
      if (isEditable(e && e.target)) scheduleAccessory();
    });
    document.addEventListener('focusout', function () {
      clearAccessory();
      fitViewport();
    });
  }
  fitViewport();
}
