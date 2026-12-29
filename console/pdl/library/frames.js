/* 边界：一个含义一个组件、不为接口定制、不按位置推导样式 */
/* 插件框：iframe 的消息、生命周期、尺寸 */
'use strict';
/* 插件框：谁提供的在框的提示里，不写成框里的一句话 */
function frame(plugin, what, tall) { const d = WHO_DATA.plugins()[plugin] || { name: plugin, icon: 'robot' };   /* 没装的插件不在身份里：名字回退到 id */ return '<div class="frame' + (tall ? ' tall' : '') + '" data-tip="' + h(tc('frame.embeddedBy', d.name)) + '">' + icon(d.icon, 28) + '<b>' + h(what) + ('</b><span class="mono faint">plugin://') + plugin + '/' + (tall ? 'app' : 'settings') + '</span></div>'; }

/* 一次性发送：应用经引擎的既有登记点找指定的框；不保存消息，不在进树、重画或加载后重放。 */
ENGINE_PARTS.framePost = function (key, data) {
  const el = Array.from(document.querySelectorAll('iframe[data-frame-key]')).find(function (frame) { return frame.dataset.frameKey === key && !frame.closest('[inert]'); });
  if (!el) return false;
  el.contentWindow.postMessage(data, '*'); return true;
};

/* 独立 HTML 内容的通用数据绑定：属性变化只发消息，不重载 iframe。
   消息含义由内容与应用约定，组件不认识页面或业务阶段。 */
function frameMessage(el) {
  const value = el.getAttribute('data-frame-message');
  if (el._frameMessage === value) return;
  el.contentWindow.postMessage(JSON.parse(value), '*'); el._frameMessage = value;
}
function frameMessages() { document.querySelectorAll('iframe[data-frame-message]').forEach(frameMessage); }
onRender(frameMessages);
/* 框看不看得见（pdl-frame-lifecycle）：画完、页面显隐变化、框说 ready 时告诉有名字的框；没变不重发 */
function frameLifecycles(force) {
  document.querySelectorAll('iframe[data-frame-key]').forEach(function (f) {
    const v = !document.hidden && f.isConnected && !f.closest('[inert]');   /* 被盖住的层是 inert */
    if (!force && f._frameVisible === v) return;
    f._frameVisible = v; if (f.contentWindow) f.contentWindow.postMessage({ type: 'pdl-frame-lifecycle', visible: v }, '*');
  });
}
function frameVisibility() { frameLifecycles(false); }
onRender(frameVisibility);
document.addEventListener('visibilitychange', frameVisibility);
window.addEventListener('message', function (e) { if (e.data && e.data.type === 'pdl-frame-ready') frameLifecycles(true); });
/* 只认消息来自哪个框；消息协议与可信 origin 均交给应用动作。 */
window.addEventListener('message', function (e) {
  const el = Array.from(document.querySelectorAll('iframe[data-frame-on-message]')).find(function (frame) { return frame.contentWindow === e.source; });
  if (!el) return;
  const fn = actFn(el.dataset.frameOnMessage); if (fn) fn(e.data, el, e);
});
document.addEventListener('load', function (e) {
  if (e.target.matches && e.target.matches('iframe[data-frame-message]')) { e.target._frameMessage = null; frameMessage(e.target); }
}, true);

/* 沙箱只回报内容尺寸；父页按 source 找到自己的 iframe，不接受其他窗口的尺寸。 */
function frameSizeScript() {
  const report = function () {
    const body = document.body; let bottom = 0, seen = false;
    const include = function (rect) { if (rect.width > 0 || rect.height > 0) { seen = true; bottom = Math.max(bottom, rect.bottom + window.scrollY); } };
    body.querySelectorAll('*').forEach(function (el) { Array.from(el.getClientRects()).forEach(include); });
    const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT); let node;
    while ((node = walker.nextNode())) { if (!node.textContent.trim()) continue; const range = document.createRange(); range.selectNodeContents(node); Array.from(range.getClientRects()).forEach(include); range.detach(); }
    if (!seen) return;   /* 内容还没排版（层刚露出来）：不报，免得先报一个只有边距的高度再长回去 */
    /* 内容的后缘 + body / html 自己的下内边距、边框、外边距；只量内容不量盒子，所以 height:100% 的视口底不算进来，量出的高度也不随框当前的高度变 */
    [body, document.documentElement].forEach(function (el) { const style = getComputedStyle(el); ['paddingBottom', 'borderBottomWidth', 'marginBottom'].forEach(function (key) { bottom += Math.max(0, parseFloat(style[key]) || 0); }); });
    parent.postMessage({ type: 'pdl-frame-size', height: Math.max(1, Math.ceil(bottom)) }, '*');
  };
  const start = function () { const observer = new ResizeObserver(report); observer.observe(document.body); document.body.querySelectorAll('*').forEach(function (el) { observer.observe(el); }); window.addEventListener('load', report); report(); };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, { once: true }); else start();
}
const FRAME_SIZE_PENDING = new Set(), FRAME_SIZE_HEIGHTS = new Map();
function frameSizeHold(el) {
  const src = el.getAttribute('srcdoc');
  if (el._frameSrc !== src) {
    if (el._frameSizeDone) el._frameSizeDone();
    el._frameSrc = src; el._frameSized = false; el._frameHeight = FRAME_SIZE_HEIGHTS.has(src) ? FRAME_SIZE_HEIGHTS.get(src) + 'px' : el._frameHeight; el._frameSizeDone = null;
  }
  if (el._frameHeight && el.style.height !== el._frameHeight) el.style.height = el._frameHeight;   /* 量过的高度进树时直接设上，不写进画出来的标记：重画时标记不变，节点和高度都留着 */
  if (el._frameSized || el._frameSizeDone || !el.offsetWidth) return;   /* 藏着的框（被切走的层里）不等：它报来的高度不算数，露出来时再量 */
  FRAME_SIZE_PENDING.add(el);
  /* 静止前等它报一次高度；框在报之前被切走（报来时不占位）、被移除（onRender 里释放），或者等满两个慢动效的时长，也算等完，不会一直卡着 */
  settleHold(new Promise(function (resolve) {
    const done = function () { if (el._frameSizeDone !== done) return; el._frameSizeDone = null; FRAME_SIZE_PENDING.delete(el); resolve(); };
    el._frameSizeDone = done; setTimeout(done, 2 * ms('--dur-slow'));
  }));
}
treeMatch('iframe[data-frame-size]', frameSizeHold);
window.addEventListener('message', function (e) {
  if (!e.data || e.data.type !== 'pdl-frame-size' || !Number.isFinite(e.data.height) || e.data.height < 1) return;   /* 量到 0 = 框里还没排版（框被收起时发出的），不是内容的高度 */
  const el = Array.from(document.querySelectorAll('iframe[data-frame-size]')).find(function (frame) { return frame.contentWindow === e.source; });
  if (!el) return;
  if (!el.offsetWidth) { if (el._frameSizeDone) el._frameSizeDone(); return; }   /* 框此刻不在页面上占位：高度不算数，但这次等待算结束 */
  const measured = Math.max(1, e.data.height), height = measured + 'px';
  FRAME_SIZE_HEIGHTS.set(el.getAttribute('srcdoc'), measured);
  if (el.style.height !== height) { el.style.height = height; settleHold(Promise.resolve()); }
  el._frameHeight = height; el._frameSized = true;
  if (el._frameSizeDone) { el._frameSizeDone(); el._frameSizeDone = null; FRAME_SIZE_PENDING.delete(el); }
});
/* HTML 作品请求跳转（pdl:html-widget-navigation，v 1）：只认两种去处——OpenStreetMap 上的一个地点、
   本机 127.0.0.1 上的页面（避开宿主自己的端口）；认得的交给动作 widgetNav 去开（去哪开是应用的事），其余不理 */
const WIDGET_NAV_RESERVED = [3001, 3002, 3003, 3004, 6397, 6398, 6399, 18888, 19999, 9876, 9877, 9878, 9879, 9880, 9881];
function widgetNavTarget(value) {
  if (typeof value !== 'string' || value.length > 2048 || /[\s\\]/.test(value)) return null;
  let url; try { url = new URL(value, location.origin); } catch (e) { return null; }
  if (url.username || url.password || url.hash) return null;
  const q = Array.from(url.searchParams), port = Number(url.port);
  if (url.origin === 'https://www.openstreetmap.org' && /^\/(way|node|relation)\/\d+$/.test(url.pathname) && !q.length) return { kind: 'map', url: url.href };
  if (url.protocol === 'http:' && url.hostname === '127.0.0.1' && url.pathname === '/' && port >= 1024 && port <= 65535 && WIDGET_NAV_RESERVED.indexOf(port) < 0 &&
    (!q.length || (q.length === 1 && q[0][0] === 'asset' && /^[a-f0-9]{64}$/.test(q[0][1])))) return { kind: 'local', url: url.href };
  return null;
}
window.addEventListener('message', function (e) {
  if (!e.data || e.data.type !== 'pdl:html-widget-navigation' || e.data.v !== 1 || e.origin !== 'null') return;
  const el = Array.from(document.querySelectorAll('iframe.vw-widget[srcdoc]')).find(function (frame) { return frame.contentWindow === e.source; });
  const to = el && widgetNavTarget(e.data.href), open = to && actFn('widgetNav'); if (!open) return;
  open(to);
  e.source.postMessage({ type: 'pdl:html-widget-navigation-ready', v: 1 }, '*');
});
function frameSizePrune() {
  document.querySelectorAll('iframe[data-frame-size]').forEach(function (el) { frameSizeHold(el); if (el._frameHeight) el.style.height = el._frameHeight; });
  FRAME_SIZE_PENDING.forEach(function (el) { if (!el.isConnected) { el._frameSizeDone(); el._frameSizeDone = null; FRAME_SIZE_PENDING.delete(el); } });
}
onRender(frameSizePrune);
LOCAL_NORM.push(function (root) {
  (root.matches('iframe[data-frame-size]') ? [root] : Array.from(root.querySelectorAll('iframe[data-frame-size]'))).forEach(function (el) { el.style.removeProperty('height'); if (!el.getAttribute('style')) el.removeAttribute('style'); });
});

PDL_COMPONENTS.documentTools = function (target) {
  const frame = target?.frame, key = h(frame ?? target);
  return '<div data-island="document-tools:' + key + '" ' + (frame ? 'data-document-frame' : 'data-document-tools') + '="' + key + '"></div>';
};

/* 原生桌面视口槽位（桌面壳 WebContentsView）：
   严格绑定 PDL 视图的可见、尺寸、销毁与弹层生命周期（dock / setBounds / 17ms capturePage 冻结帧 / park）。
   采图失败或为空时自动退回纯色占位（var(--bg-group)），绝不让原生视图遮挡模态窗或菜单。 */
PDL_COMPONENTS.nativeViewport = function (p) {
  if (!p || p.tabId == null) return '';
  const tabId = Number(p.tabId);
  if (!Number.isFinite(tabId)) return '';
  const key = h(String(p.key || ('nv:' + tabId)));
  const label = p.title ? ' aria-label="' + h(String(p.title)) + '"' : '';
  return '<div class="vw-widget tall vw-native-slot" data-island="native-viewport:' + key + '" data-native-viewport="' + h(String(tabId)) + '" data-native-key="' + key + '" role="region"' + label + '></div>';
};

(function () {
  function desktopBrowser() {
    if (typeof window === 'undefined' || window.top !== window) return null;
    const d = window.hostletDesktop;
    return d && typeof d === 'object' && d.browser && typeof d.browser.dock === 'function' ? d.browser : null;
  }

  const nativeState = {
    el: null,
    tabId: null,
    mode: 'idle', /* 'idle' | 'live' | 'frozen' */
    boundsKey: '',
    seq: 0,
    ro: null,
    wired: false,
    shellDockedTabId: null,
  };

  function overlayActive() {
    if (document.documentElement?.hasAttribute?.('data-pops')) return true;
    if (typeof S !== 'undefined' && Array.isArray(S.popOrder) && S.popOrder.length > 0) return true;
    const scrim = document.getElementById?.('scrim');
    if (scrim?.classList?.contains?.('on')) return true;
    if (typeof document.querySelector === 'function') {
      try { if (document.querySelector(':popover-open')) return true; } catch (_) {}
      if (document.querySelector('.resize-handle[data-resizing]')) return true;
    }
    return false;
  }

  function findVisibleSlot() {
    if (document.hidden || typeof document.querySelectorAll !== 'function') return null;
    const slots = document.querySelectorAll('[data-native-viewport]');
    for (let i = 0; i < slots.length; i++) {
      const el = slots[i];
      if (!el.isConnected || el.closest?.('[inert], .layer-covered')) continue;
      const rect = el.getBoundingClientRect?.();
      if (!rect || rect.width < 2 || rect.height < 2) continue;
      const tabId = Number(el.dataset.nativeViewport);
      if (!Number.isFinite(tabId)) continue;
      return {
        el,
        tabId,
        bounds: {
          x: Math.max(0, Math.round(rect.left)),
          y: Math.max(0, Math.round(rect.top)),
          width: Math.max(0, Math.round(rect.width)),
          height: Math.max(0, Math.round(rect.height)),
        },
      };
    }
    return null;
  }

  function clearFreezeImage(el) {
    if (!el || typeof el.querySelector !== 'function') return;
    const img = el.querySelector('img.vw-native-freeze');
    if (img) img.remove();
    el.removeAttribute?.('data-frozen');
  }

  function setFreezeImage(el, dataUrl) {
    if (!el || !el.isConnected) return;
    el.setAttribute?.('data-frozen', 'true');
    if (typeof dataUrl === 'string' && dataUrl.startsWith('data:image/') && typeof document.createElement === 'function') {
      let img = el.querySelector?.('img.vw-native-freeze');
      if (!img) {
        img = document.createElement('img');
        img.className = 'vw-native-freeze';
        img.alt = '';
        img.draggable = false;
        el.appendChild(img);
      }
      if (img.src !== dataUrl) img.src = dataUrl;
    } else {
      const img = el.querySelector?.('img.vw-native-freeze');
      if (img) img.remove();
    }
  }

  function observeSlot(el) {
    if (nativeState.el === el) return;
    if (nativeState.el) clearFreezeImage(nativeState.el);
    if (nativeState.ro) { try { nativeState.ro.disconnect(); } catch (_) {} nativeState.ro = null; }
    nativeState.el = el;
    if (el && typeof ResizeObserver === 'function') {
      const ro = new ResizeObserver(function () { nativeViewportSync(false); });
      if (typeof ro?.observe === 'function') {
        nativeState.ro = ro;
        ro.observe(el);
      }
    }
  }

  function ensureDesktopListeners(api) {
    if (nativeState.wired) return;
    nativeState.wired = true;
    if (typeof api.onState === 'function') {
      api.onState(function (snapshot) {
        const nextDocked = snapshot && snapshot.dockedTabId != null ? Number(snapshot.dockedTabId) : null;
        nativeState.shellDockedTabId = nextDocked;
        if (snapshot && snapshot.windowVisible === false) {
          if (nativeState.mode === 'live') {
            nativeState.mode = 'idle';
            nativeState.boundsKey = '';
          }
          return;
        }
        const tabInfo = Array.isArray(snapshot?.tabs)
          ? snapshot.tabs.find(function (t) { return Number(t.tabId) === nativeState.tabId; })
          : null;
        if (nativeState.el && nativeState.tabId != null && tabInfo && tabInfo.mode === 'parked' && nextDocked !== nativeState.tabId && !overlayActive()) {
          nativeState.mode = 'idle';
          nativeState.boundsKey = '';
          queueMicrotask(function () { nativeViewportSync(true); });
        }
      });
    }
    if (typeof MutationObserver === 'function' && document.documentElement) {
      const rootObs = new MutationObserver(function () { nativeViewportSync(false); });
      if (typeof rootObs?.observe === 'function') rootObs.observe(document.documentElement, { attributes: true, attributeFilter: ['data-pops'] });
      let scrimEl = null;
      let scrimObs = null;
      const watchScrim = function () {
        const next = document.getElementById?.('scrim') || null;
        if (next === scrimEl) return;
        if (scrimObs) { try { scrimObs.disconnect(); } catch (_) {} scrimObs = null; }
        scrimEl = next;
        if (scrimEl) {
          const obs = new MutationObserver(function () { nativeViewportSync(false); });
          if (typeof obs?.observe === 'function') {
            scrimObs = obs;
            scrimObs.observe(scrimEl, { attributes: true, attributeFilter: ['class'] });
          }
        }
      };
      watchScrim();
      onRender(watchScrim);
    }
    if (typeof document !== 'undefined' && document.addEventListener) {
      document.addEventListener('pointerdown', function (e) {
        if (e.target?.closest?.('[data-resize]')) queueMicrotask(function () { nativeViewportSync(false); });
      }, true);
      /* Native Popover API (e.g. lifted capsules via showPopover/hidePopover) does not mutate data-pops or re-render the page.
         Both beforetoggle and toggle are non-bubbling, so listen in capture phase on document. */
      document.addEventListener('beforetoggle', function () {
        queueMicrotask(function () { nativeViewportSync(false); });
      }, true);
      document.addEventListener('toggle', function () {
        nativeViewportSync(false);
      }, true);
    }
    if (typeof window !== 'undefined' && window.addEventListener) {
      const afterResize = function () { queueMicrotask(function () { nativeViewportSync(false); }); };
      window.addEventListener('pointerup', afterResize, true);
      window.addEventListener('pointercancel', afterResize, true);
    }
  }

  function nativeViewportSync(force) {
    const api = desktopBrowser();
    if (!api) return;
    ensureDesktopListeners(api);

    const found = findVisibleSlot();
    if (!found) {
      if (nativeState.tabId != null || nativeState.mode !== 'idle') {
        const prevTab = nativeState.tabId;
        nativeState.seq++;
        nativeState.mode = 'idle';
        nativeState.tabId = null;
        nativeState.boundsKey = '';
        observeSlot(null);
        void Promise.resolve(api.park({ tabId: prevTab })).catch(function () {});
      }
      return;
    }

    const { el, tabId, bounds } = found;
    observeSlot(el);
    const key = bounds.x + ',' + bounds.y + ',' + bounds.width + ',' + bounds.height;
    const obscured = overlayActive();

    if (obscured) {
      if (nativeState.mode === 'frozen' && nativeState.tabId === tabId) return;
      const seq = ++nativeState.seq;
      const prevMode = nativeState.mode;
      const prevTab = nativeState.tabId;
      nativeState.mode = 'frozen';
      nativeState.tabId = tabId;
      nativeState.boundsKey = '';
      if (prevMode === 'live' && prevTab === tabId && typeof api.freeze === 'function') {
        setFreezeImage(el, null);
        void Promise.resolve(api.freeze({ tabId })).then(function (res) {
          if (nativeState.seq !== seq || nativeState.mode !== 'frozen' || nativeState.el !== el) return;
          setFreezeImage(el, res?.image || null);
        }, function () {
          if (nativeState.seq === seq && nativeState.mode === 'frozen' && nativeState.el === el) setFreezeImage(el, null);
        });
      } else {
        setFreezeImage(el, null);
        void Promise.resolve(api.park({ tabId: prevTab ?? tabId })).catch(function () {});
      }
      return;
    }

    /* Live mode: clear any freeze frame and dock or update bounds. */
    clearFreezeImage(el);
    const needDock = force || nativeState.mode !== 'live' || nativeState.tabId !== tabId || nativeState.shellDockedTabId !== tabId;
    if (needDock) {
      const seq = ++nativeState.seq;
      nativeState.mode = 'live';
      nativeState.tabId = tabId;
      nativeState.boundsKey = key;
      void Promise.resolve(api.dock({ tabId, bounds })).then(function (res) {
        if (nativeState.seq !== seq) return;
        if (res?.ok) nativeState.shellDockedTabId = tabId;
      }, function () {});
      return;
    }
    if (nativeState.boundsKey !== key) {
      nativeState.boundsKey = key;
      void Promise.resolve(api.setBounds({ tabId, bounds })).catch(function () {});
    }
  }

  onRender(function () { nativeViewportSync(false); });
  if (typeof document !== 'undefined' && document.addEventListener) {
    document.addEventListener('visibilitychange', function () { nativeViewportSync(true); });
  }
  if (typeof window !== 'undefined' && window.addEventListener) {
    window.addEventListener('resize', function () { nativeViewportSync(false); });
    window.addEventListener('focus', function () { nativeViewportSync(true); });
    window.addEventListener('pagehide', function () {
      const api = desktopBrowser();
      if (api && nativeState.tabId != null) void Promise.resolve(api.park({ tabId: nativeState.tabId })).catch(function () {});
    });
  }
  ENGINE_PARTS.nativeViewportSync = nativeViewportSync;
})();
