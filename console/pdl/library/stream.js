/* 边界：一个含义一个组件、不为接口定制、不按位置推导样式 */
/* 消息流：按单元逐步画出、刻度与刻度的键盘 */
'use strict';
/* 消息导航的键盘（组件库）：焦点在一格刻度上时，上下、Home / End、翻页在刻度之间移动焦点（同一个 keyStep） */
KEY_FNS.push(function (e) {
  const t = e.target; if (!t || !t.classList || !t.classList.contains('stream-tick')) return false;
  const ticks = Array.from(document.querySelectorAll('button.stream-tick')), k = keyStep(e, ticks.indexOf(t), ticks.length, { page: true });
  if (k == null) return false; e.preventDefault(); ticks[k].focus(); return true;
});
/* 触屏上消息按真实尺寸排过才跳过排版（组件库）：stream.css 让屏幕外的消息跳过排版，跳过时用它上一次排出来的高度（contain-intrinsic-size: auto）。
   新进树的消息、内容在原地变了的消息（重画只改了几个字、多了一行……跳过时浏览器不重排）带 data-measure 不跳过，
   尺寸观察报出高度时浏览器已记下这个高度，下一帧去掉。复用回来的节点（重画时换回原节点也会再进一次树）已经排过，不再标。
   只在触屏上这样做：触屏的惯性滚动是异步的（iOS），Safari 只在消息到了滚动区边上才排版，180px 占位或改之前的高度在滚动途中才换成真的，
   每次都要补一下位置，而脚本一写位置惯性就停、还会被晚到的位置报告盖掉（见 core.js ANCHOR_SELF），画面一顿一跳。
   鼠标和触控板的滚动在绘制前就补好了、看不出来，不为它多排一遍（打开长对话、往上翻一页各多几十毫秒） */
const STREAM_ROW = '.stream-inner .stream-list > .stream-message[data-mid^="msg_"]';
const STREAM_MEASURED = new WeakSet();
const STREAM_MEASURE = typeof ResizeObserver === 'function' && typeof matchMedia === 'function' && matchMedia('(any-pointer: coarse)').matches ? new ResizeObserver(function (es) {
  es.forEach(function (e) {
    const el = e.target;
    if (!e.contentRect.height) return;
    STREAM_MEASURE.unobserve(el);
    STREAM_MEASURED.add(el);
    requestAnimationFrame(function () { el.removeAttribute('data-measure'); });
  });
}) : null;
function streamUnmeasure(el) { STREAM_MEASURE.unobserve(el); }
function streamMeasure(el) {
  if (el.hasAttribute('data-measure')) return;
  el.setAttribute('data-measure', '');
  STREAM_MEASURE.observe(el);
  treeDispose(el, streamUnmeasure);
}
if (STREAM_MEASURE) {
  const changed = new MutationObserver(function (ms) {
    ms.forEach(function (m) {
      if (m.attributeName === 'data-measure') return;
      const t = m.target.nodeType === 1 ? m.target : m.target.parentElement, row = t && t.closest(STREAM_ROW);
      if (row && STREAM_MEASURED.has(row)) streamMeasure(row);
    });
  });
  treeMatch('.stream-inner .stream-list', function (list) { changed.observe(list, { subtree: true, childList: true, characterData: true, attributes: true }); });
  treeMatch(STREAM_ROW, function (el) {
    if (!STREAM_MEASURED.has(el)) streamMeasure(el);
  });
}
/* A newly mounted stream can still be all 180px placeholders. Lay out only the first
   viewport around the target before asking the engine to place the anchor. */
function streamMeasureViewport(s, at) {
  if (STREAM_MEASURE || !s) return;
  const row = at ? streamMessage(s, at.mid) : s.querySelector('[data-stream]')?.lastElementChild;
  if (!row) return;
  const measured = [];
  let first = row;
  for (let i = 0; i < 5 && first.previousElementSibling; i++) first = first.previousElementSibling;
  for (let n = first; n && measured.length < 12; n = n.nextElementSibling) {
    n.setAttribute('data-measure', '');
    measured.push(n);
  }
  pdlAfterPaint(function () { measured.forEach(function (n) { n.removeAttribute('data-measure'); }); });
}
/* 本地更新记版本时：排版标记是进树后写上的，不算内容 */
LOCAL_NORM.push(function (root) {
  if (root.removeAttribute) root.removeAttribute('data-measure');
  root.querySelectorAll('[data-measure]').forEach(function (el) { el.removeAttribute('data-measure'); });
});
/* 消息导航的当前位置（组件库）：消息在消息流的视口里时，导航里对应的那一格带 data-vis（高亮）。由视口观察驱动，不在滚动事件里逐帧量；
   观察器跟着消息流走：消息流、消息、刻度进了文档时由引擎的进树通知（treeMatch）接上。只改刻度上的一个属性，不重画 */
const TICK_VIS = new Set(), TICK_IO = { io: null, root: null, inter: new Set(), read: new Set(), onScroll: null, ro: null };
const STREAM_READ_THRESHOLDS = [0, 0.02, 0.05, 0.1, 0.15, 0.25, 0.35, 0.5];
function streamJumpSync(s) {
  if (!s || !s.isConnected) return;
  const host = s.closest && (s.closest('[data-view="page.topic"]') || s.closest('.panel-body') || s.closest('.chat'));
  if (!host) return;
  const far = (s.scrollHeight - s.clientHeight - s.scrollTop) >= 240;
  host.toggleAttribute('data-stream-far', far);
}
function streamEntryReadable(e) {
  if (!e.isIntersecting || !e.target.isConnected) return false;
  const h = e.boundingClientRect?.height || 0;
  const rh = e.rootBounds?.height || TICK_IO.root?.clientHeight || 0;
  const ih = e.intersectionRect?.height || 0;
  if (!h || !rh || !ih) return false;
  return ih >= Math.min(h, rh) * 0.5 - 1;
}
function streamReadableMids() {
  const out = new Set();
  TICK_IO.read.forEach(function (m) {
    if (!m.isConnected) return;
    const mid = m.dataset.mid;
    if (mid && mid !== 'typing') out.add(mid);
  });
  return out;
}
function streamNotifyReadable() {
  if (typeof ENGINE_PARTS !== 'undefined' && typeof ENGINE_PARTS.onStreamReadable === 'function') {
    ENGINE_PARTS.onStreamReadable(streamReadableMids(), TICK_IO.root);
  }
}
if (typeof ENGINE_PARTS !== 'undefined') ENGINE_PARTS.streamReadable = streamReadableMids;
function tickVisMark(mid) {
  const on = Array.from(TICK_IO.inter).some(function (m) { return m.isConnected && m.dataset.mid === mid; });
  if (on) TICK_VIS.add(mid); else TICK_VIS.delete(mid);
  document.querySelectorAll('.stream-tick[data-mid="' + CSS.escape(mid) + '"]').forEach(function (t) { t.toggleAttribute('data-vis', on); });
}
function tickVisStop(s) {
  if (TICK_IO.root !== s) return;
  if (TICK_IO.onScroll && s.removeEventListener) s.removeEventListener('scroll', TICK_IO.onScroll);
  TICK_IO.ro?.disconnect();
  TICK_IO.io.disconnect();
  TICK_IO.root = TICK_IO.io = TICK_IO.onScroll = TICK_IO.ro = null;
  TICK_IO.inter.clear();
  const hadRead = TICK_IO.read.size > 0;
  TICK_IO.read.clear();
  TICK_VIS.clear();
  if (hadRead) streamNotifyReadable();
}
function tickVisRoot(s) {
  if (!s || TICK_IO.root === s) return;
  if (TICK_IO.root) tickVisStop(TICK_IO.root);
  TICK_IO.root = s;
  TICK_IO.onScroll = function () { streamJumpSync(s); };
  if (s.addEventListener) s.addEventListener('scroll', TICK_IO.onScroll, { passive: true });
  if (typeof ResizeObserver === 'function') {
    TICK_IO.ro = new ResizeObserver(function () { streamJumpSync(s); });
    TICK_IO.ro.observe(s);
  }
  streamJumpSync(s);
  TICK_IO.io = new IntersectionObserver(function (es, io) {
    if (TICK_IO.io !== io) return;
    const mids = {};
    let readChanged = false;
    es.forEach(function (e) {
      if (e.isIntersecting && e.target.isConnected) TICK_IO.inter.add(e.target); else TICK_IO.inter.delete(e.target);
      const readable = streamEntryReadable(e);
      if (readable ? !TICK_IO.read.has(e.target) : TICK_IO.read.has(e.target)) {
        if (readable) TICK_IO.read.add(e.target); else TICK_IO.read.delete(e.target);
        readChanged = true;
      }
      mids[e.target.dataset.mid] = 1;
    });
    Object.keys(mids).forEach(tickVisMark);
    if (readChanged) streamNotifyReadable();
  }, { root: s, threshold: STREAM_READ_THRESHOLDS });
  treeDispose(s, tickVisStop);
}
/* 重画之后按记下的可见消息重新标刻度：可见性只改这一个属性、不写进 HTML——写进去的话，切一个工作台标签让消息流变窄一格，
   视口里的消息就换了，下一次画出来的刻度 HTML 和上一次不同，整块主区跟着重画，滚一下就冒滚动条 */
PAINT_SYNC.push(function () {
  document.querySelectorAll('.stream-tick[data-mid]').forEach(function (t) { t.toggleAttribute('data-vis', TICK_VIS.has(t.dataset.mid)); });
  if (TICK_IO.root) queueMicrotask(function () { streamJumpSync(TICK_IO.root); });
});
treeMatch('#stream', tickVisRoot);
function tickVisUnwatch(m) {
  TICK_IO.io?.unobserve(m);
  if (TICK_IO.inter.delete(m)) tickVisMark(m.dataset.mid);
  if (TICK_IO.read.delete(m)) streamNotifyReadable();
}
treeMatch('#stream [data-stream] > .stream-message[data-mid]', function (m) {
  tickVisRoot(m.closest('#stream'));
  TICK_IO.io.observe(m);
  treeDispose(m, tickVisUnwatch);
});
/* 视图引擎经组件库画的入口（PV_DRAW，见 engine/pdl-view.js） */
/* 同一条回复在流式输出和落定时沿用消息编号，保持 DOM 位置。 */
function streamUnitKey(it) { return it && it.mid != null ? String(it.mid) : null; }
function streamNodeKey(n) { return n.nodeType === 1 ? n.dataset.run || n.dataset.mid || null : null; }
OWN.stream = pdlUnitsOwn(streamNodeKey, {
  start: function (live, next, old) {
    return { hadTyping: old.has('typing') || Array.prototype.some.call(live.children, function (c) { return c.dataset.mid === 'typing'; }),
      had: Array.prototype.some.call(next.children, function (n) { const k = streamNodeKey(n); return k && n.dataset.mid !== 'typing' && old.has(k); }) };
  },
  kept: function (o) { if (o.classList.contains('arrive')) o.classList.remove('arrive'); },
  added: function (n, o, c) { if (!o && c.had && !pdlUnitsFilling() && (n.dataset.mid === 'typing' || !c.hadTyping)) n.classList.add('arrive'); }
});
/* 消息导航：一格一个单元，按消息 id */
OWN.ticks = pdlUnitsOwn(function (n) { return n.nodeType === 1 ? n.dataset.mid || null : null; });
Object.assign(PV.units, { stream: 1, ticks: 1 });

PDL_COMPONENTS.hlEarlier = function (p) {
  if (!p) return '';
  const loadLabel = p.label;
  return '<div class="hl-earlier"' + (p.loading || p.manual ? '' : ' data-auto="1"') + '>' +
    (p.loading
      ? '<span class="hl-earlier-loading" role="status">' + loadingGlyph('wait') + '<span>' + h(p.loadingLabel) + '</span></span>'
      : '<button type="button" class="hl-earlier-btn"' + actAttrs(p.act) + ' aria-label="' + h(loadLabel) + '" data-tip="' + h(loadLabel) + '">' + loadingGlyph('wait') + '</button>') +
    '</div>';
};

/* 触屏点消息区或标题栏空白处时收起输入栏软键盘；点到链接、按钮或选区时不收起。 */
onStart('boot', function () {
  let tap;
  document.addEventListener('touchstart', function (e) {
    tap = null;
    if (e.touches.length !== 1) return;
    const active = document.activeElement;
    if (!active || !active.closest || !active.closest('.composer')) return;
    const target = e.target;
    if (!target || !target.closest || !target.closest('.stream, .chat-head')) return;
    if (target.closest('a, button, input, textarea, select, [contenteditable], label, summary')) return;
    const point = e.touches[0];
    tap = { x: point.clientX, y: point.clientY };
  }, { passive: true });
  document.addEventListener('touchcancel', function () { tap = null; }, { passive: true });
  document.addEventListener('touchend', function (e) {
    const start = tap;
    tap = null;
    if (!start || e.touches.length || window.getSelection()?.isCollapsed === false) return;
    const end = e.changedTouches[0];
    if (Math.hypot(end.clientX - start.x, end.clientY - start.y) > 10) return;
    const active = document.activeElement;
    if (active && active.closest && active.closest('.composer') && typeof active.blur === 'function') active.blur();
  }, { passive: true });
});
