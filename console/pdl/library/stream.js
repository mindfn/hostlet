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
function streamRowIsMine(n) {
  if (!n || n.nodeType !== 1) return false;
  if (n.querySelector && n.querySelector('.user-msg')) return true;
  const mid = n.dataset?.mid;
  return !!(mid && typeof ENGINE_PARTS !== 'undefined' && typeof ENGINE_PARTS.streamIsMine === 'function' && ENGINE_PARTS.streamIsMine(mid));
}
function streamFloorMap(nodes) {
  const map = new Map();
  const lookup = typeof ENGINE_PARTS !== 'undefined' && typeof ENGINE_PARTS.streamFloorOf === 'function' ? ENGINE_PARTS.streamFloorOf : null;
  let cur = null;
  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i];
    if (!n || n.nodeType !== 1) continue;
    const k = streamNodeKey(n);
    if (!k) continue;
    if (lookup) {
      const fid = lookup(k);
      if (fid) map.set(k, fid);
    } else {
      if (!n.hasAttribute('data-nested')) cur = k;
      map.set(k, cur || k);
    }
  }
  return map;
}
/* 楼层因新回复或活跃回合重排时，在 start 阶段（任何兄弟节点原地 patchEl 改高度与 placeKids 挪位之前）按楼的身份与旧视口几何选稳阅读锚点：
   - 仅当“楼与楼之间”相对顺序变化时生效；同一底楼内并行回复先后落盘换序、或时间线视图不触发脱离追底；
   1) 已有旧楼越过当前底楼插队跳到最底且非机主自己发消息时，松开 stick-end 追底、稳住当前底楼；
   2) 非贴底时，若视口横跨被重排拆开的多个连续楼块，按重排前视口内可见跨度（同等优先未后移楼块）选锚点。 */
function streamReorderAnchor(live, next, old) {
  const sc = live && live.closest && live.closest('#stream');
  if (!sc || !sc.isConnected || sc.closest('.layer-covered') || (JUMP_WAIT && JUMP_WAIT.stream === sc)) return null;
  const prevAnchor = ANCHOR.get(sc);
  const wasBottom = sc.classList.contains('stick-end')
    && (prevAnchor ? (!!prevAnchor.bottom && scrollAtBottom(sc)) : scrollAtBottom(sc));
  const liveIdx = new Map();
  let idx = 0;
  for (let c = live.firstElementChild; c; c = c.nextElementSibling) liveIdx.set(c, idx++);
  const nextKids = Array.prototype.slice.call(next.childNodes);
  const floorByKey = streamFloorMap(nextKids);
  if (!floorByKey.size) return null;
  const kept = [];
  for (let i = 0; i < nextKids.length; i++) {
    const n = nextKids[i];
    const k = streamNodeKey(n), o = k ? old.get(k) : null;
    if (!o || !liveIdx.has(o)) continue;
    const fid = floorByKey.get(k);
    if (!fid) continue;
    kept.push({ el: o, fid: fid, oldIdx: liveIdx.get(o), planIdx: i });
  }
  if (kept.length < 2) return null;
  const floorOldPos = new Map(), floorNewOrder = [], floorNewSeen = new Set(), floorRows = new Map();
  for (let i = 0; i < kept.length; i++) {
    const item = kept[i];
    const prevPos = floorOldPos.get(item.fid);
    if (prevPos === undefined || item.oldIdx < prevPos) floorOldPos.set(item.fid, item.oldIdx);
    if (!floorNewSeen.has(item.fid)) {
      floorNewSeen.add(item.fid);
      floorNewOrder.push(item.fid);
    }
    let rows = floorRows.get(item.fid);
    if (!rows) { rows = []; floorRows.set(item.fid, rows); }
    rows.push(item);
  }
  if (floorNewOrder.length < 2) return null;
  let floorsOrdered = true;
  for (let i = 1; i < floorNewOrder.length; i++) {
    if (floorOldPos.get(floorNewOrder[i]) < floorOldPos.get(floorNewOrder[i - 1])) { floorsOrdered = false; break; }
  }
  if (floorsOrdered) return null;
  const floorsByOld = floorNewOrder.slice().sort(function (a, b) { return floorOldPos.get(a) - floorOldPos.get(b); });
  const floorOldRank = new Map();
  floorsByOld.forEach(function (fid, rank) { floorOldRank.set(fid, rank); });
  const blocks = [];
  let maxRankSeen = -1;
  for (let i = 0; i < floorNewOrder.length; i++) {
    const fid = floorNewOrder[i], rank = floorOldRank.get(fid);
    const prevRank = i > 0 ? floorOldRank.get(floorNewOrder[i - 1]) : -2;
    if (i === 0 || rank !== prevRank + 1) {
      blocks.push({ items: floorRows.get(fid).slice(), movedDown: rank < maxRankSeen });
    } else {
      blocks[blocks.length - 1].items.push.apply(blocks[blocks.length - 1].items, floorRows.get(fid));
    }
    if (rank > maxRankSeen) maxRankSeen = rank;
  }
  const lastBlock = blocks[blocks.length - 1];
  if (wasBottom) {
    if (!lastBlock.movedDown) return null;
    let firstLastPlanIdx = Infinity;
    for (let i = 0; i < lastBlock.items.length; i++) {
      if (lastBlock.items[i].planIdx < firstLastPlanIdx) firstLastPlanIdx = lastBlock.items[i].planIdx;
    }
    for (let i = firstLastPlanIdx; i < nextKids.length; i++) {
      const n = nextKids[i], k = streamNodeKey(n);
      if (n && n.nodeType === 1 && !(k && old.has(k)) && streamRowIsMine(n)) return null;
    }
  }
  const sr = sc.getBoundingClientRect();
  if (!sr.height) return null;
  let best = null;
  for (let b = 0; b < blocks.length; b++) {
    const blk = blocks[b];
    let top = Infinity, bot = -Infinity;
    const visRows = [], visAny = [];
    for (let j = 0; j < blk.items.length; j++) {
      const el = blk.items[j].el;
      const q = el.getBoundingClientRect();
      if (!q.height || q.bottom <= sr.top || q.top >= sr.bottom) continue;
      if (q.top < top) top = q.top;
      if (q.bottom > bot) bot = q.bottom;
      const vis = Math.min(q.bottom, sr.bottom) - Math.max(q.top, sr.top);
      const full = q.top >= sr.top - 0.5 && q.bottom <= sr.bottom + 0.5;
      const row = { el: el, y: q.top - sr.top, vis: vis, full: full };
      if (streamRowId(el)) visRows.push(row);
      else if (nodeId(el)) visAny.push(row);
    }
    const rows = visRows.length ? visRows : visAny;
    if (!rows.length) continue;
    const span = Math.max(0, Math.min(bot, sr.bottom) - Math.max(top, sr.top));
    if (!span) continue;
    const cand = { span: span, rows: rows, stationary: !blk.movedDown };
    if (!best) { best = cand; continue; }
    if (wasBottom) {
      if (cand.stationary !== best.stationary) { if (cand.stationary) best = cand; }
      else if (cand.span > best.span) best = cand;
    } else if (cand.span > best.span + 1 || (Math.abs(cand.span - best.span) <= 1 && cand.stationary && !best.stationary)) {
      best = cand;
    }
  }
  if (!best) return null;
  let pick = best.rows.findIndex(function (x) { return x.full; });
  if (pick < 0) {
    pick = 0;
    for (let i = 1; i < best.rows.length; i++) {
      if (best.rows[i].vis > best.rows[pick].vis) pick = i;
    }
  }
  const orderedRows = [best.rows[pick]].concat(best.rows.filter(function (_, i) { return i !== pick; }));
  const refs = orderedRows.map(function (x) {
    const ref = anchorRef(sc, x.el);
    ref.y = x.y;
    return ref;
  });
  anchorOverride(sc, { st: sc.scrollTop, y: refs[0].y, refs: refs });
  return { sc: sc, wasBottom: wasBottom };
}
function streamReorderAfter(state) {
  if (!state?.wasBottom || !state.sc?.isConnected) return;
  /* 重排后整条消息流仍不足一屏（无滚动条）时保留 stick-end，避免短对话永久失去追底。 */
  if (scrollMax(state.sc) <= 1.5) anchorOverride(state.sc, { bottom: true, st: state.sc.scrollTop });
}
OWN.stream = pdlUnitsOwn(streamNodeKey, {
  start: function (live, next, old) {
    return { hadTyping: old.has('typing') || Array.prototype.some.call(live.children, function (c) { return c.dataset.mid === 'typing'; }),
      had: Array.prototype.some.call(next.children, function (n) { const k = streamNodeKey(n); return k && n.dataset.mid !== 'typing' && old.has(k); }),
      reorder: streamReorderAnchor(live, next, old) };
  },
  kept: function (o) { if (o.classList.contains('arrive')) o.classList.remove('arrive'); },
  added: function (n, o, c) { if (!o && c.had && !pdlUnitsFilling() && (n.dataset.mid === 'typing' || !c.hadTyping)) n.classList.add('arrive'); },
  afterPlace: function (live, plan, c) { if (c.reorder) streamReorderAfter(c.reorder); }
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
