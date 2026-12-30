/* 边界：引擎只放机制与时机，不认任何具体名字、不为单个位置打补丁 */
/* 行级（按 key）响应式单元引擎：作用域隔离、未变行 keptStub 复用、Tier 1 就地行补丁与一致性校验模式 */
'use strict';

const ROW_UNITS = new Map();
// A row patch can be discarded in favor of a view redraw. Publish its nested row caches only on commit.
let plannedContainers = null;
function saveUnitContainer(id, container) {
  if (plannedContainers) plannedContainers.set(id, container);
  else if (container) ROW_UNITS.set(id, container);
  else ROW_UNITS.delete(id);
}
const UNIT_STACK = [];
const UNITS_FIRST = 12;
const UNITS_HELD = pdlKeyed('unitsHeld');
const UNITS_HELD_MAP = new Map();
let UNITS_FILLING = false;
let UNITS_SEEN = null;
let UNITS_KEPT = null;
let UNITS_VERIFY = false;
const UNITS_VERIFY_LOG = [];
const UNITS_STATS = { rowDraws: 0, rowKept: 0, rowPatches: 0, containerDraws: 0, renderLocal: 0, renderAll: 0, verifyMismatches: 0 };

function pdlUnitsFilling() { return UNITS_FILLING; }

function unitsHeldKeys(id, keys, wasUnits, first, initialKey) {
  UNITS_HELD.get(id);
  const held = UNITS_HELD_MAP.get(id);
  if (held) {
    const keySet = new Set(keys);
    held.keys.forEach(function (k) { if (!keySet.has(k)) held.keys.delete(k); });
    let lead = 0;
    while (lead < keys.length && held.keys.has(keys[lead])) lead++;
    if (held.keys.size && (held.pivot ? keySet.has(held.pivot) : lead === held.keys.size && lead < keys.length)) return held.keys;
    UNITS_HELD_MAP.delete(id);
  }
  if (UNITS_FILLING) return null;
  let lead = 0;
  while (lead < keys.length && !(wasUnits && wasUnits.has(keys[lead]))) lead++;
  const n = Math.min(lead, keys.length - first);
  if (n <= first) return null;
  // On a return visit, mount a bounded window around the reading position first.
  // unitsFill consumes the end of the set, so stage the nearest neighbours last.
  const index = initialKey && lead === keys.length ? keys.indexOf(initialKey) : -1;
  const entry = { keys: new Set(), batch: first };
  if (index >= 0 && index < n) {
    const start = Math.max(0, index - Math.floor(first / 3));
    entry.pivot = initialKey;
    for (let a = 0, b = keys.length - 1; a < start || b >= start + first;) {
      if (start - a > b - (start + first) + 1) entry.keys.add(keys[a++]);
      else entry.keys.add(keys[b--]);
    }
  } else entry.keys = new Set(keys.slice(0, n));
  UNITS_HELD_MAP.set(id, entry);
  if (typeof settleHold === 'function' && typeof requestAnimationFrame === 'function') {
    settleHold(new Promise(function (done) { unitsFill(id, entry, done); }));
  }
  return entry.keys;
}

function unitsFill(id, entry, done) {
  pdlAfterPaint(function () {
    const held = UNITS_HELD_MAP.get(id);
    if (held !== entry) { done(); return; }
    const keys = Array.from(held.keys);
    held.batch *= 2;
    keys.slice(Math.max(0, keys.length - held.batch)).forEach(function (k) { held.keys.delete(k); });
    if (!held.keys.size) UNITS_HELD_MAP.delete(id);
    UNITS_HELD.touch(id);
    UNITS_FILLING = true;
    try { render(true); } finally { UNITS_FILLING = false; }
    if (UNITS_HELD_MAP.get(id) === entry) unitsFill(id, entry, done); else done();
  });
}

function pdlUnitsFillAll() {
  if (!UNITS_HELD_MAP.size) return false;
  Array.from(UNITS_HELD_MAP.keys()).forEach(function (id) {
    UNITS_HELD_MAP.delete(id);
    UNITS_HELD.touch(id);
  });
  UNITS_FILLING = true;
  try { render(true); } finally { UNITS_FILLING = false; }
  return true;
}
if (typeof ENGINE_PARTS !== 'undefined') ENGINE_PARTS.unitsAll = pdlUnitsFillAll;

function unitNodeVer(n) { return typeof stripAnchorAttr === 'function' ? stripAnchorAttr(n.outerHTML) : n.outerHTML.replace(/ data-aname="[^"]*"/g, ''); }

function pdlUnitsStats(reset) {
  const snap = Object.assign({}, UNITS_STATS);
  if (reset) {
    Object.keys(UNITS_STATS).forEach(function (k) { UNITS_STATS[k] = 0; });
  }
  return snap;
}
function unitsStatInc(k) { UNITS_STATS[k] = (UNITS_STATS[k] || 0) + 1; }

function pdlUnitsVerify(on) {
  UNITS_VERIFY = !!on;
  if (UNITS_VERIFY) UNITS_VERIFY_LOG.length = 0;
  return UNITS_VERIFY;
}
function pdlUnitsVerifyLog(clear) {
  const copy = UNITS_VERIFY_LOG.slice();
  if (clear) UNITS_VERIFY_LOG.length = 0;
  return copy;
}

/* A block can occur under multiple layers or nested in another repeated block. */
function pdlUnitScope(kind, id) {
  return JSON.stringify([PV.region, PV.tabKey, NAV_CTX?.l.id, PV.viewId, PV.path, UNIT_STACK.at(-1), kind, id]);
}

const VOID_TAGS = { area: 1, base: 1, br: 1, col: 1, embed: 1, hr: 1, img: 1, input: 1, link: 1, meta: 1, param: 1, source: 1, track: 1, wbr: 1 };

/* 判定 HTML 字符串是否恰好只有一个顶层元素，并在其起始标签注入 data-uk 属性（不依赖 DOM 解析） */
function tagUnitRoot(html, unitKey) {
  if (typeof html !== 'string') return { html: '', singleRoot: false };
  const s = html.trim();
  if (!s || s[0] !== '<' || s[1] === '!' || s[1] === '/') return { html: html, singleRoot: false };
  const openMatch = /^<([a-zA-Z][a-zA-Z0-9-]*)/.exec(s);
  if (!openMatch) return { html: html, singleRoot: false };
  const rootTag = openMatch[1].toLowerCase();
  const len = s.length;
  let i = openMatch[0].length, quote = '', firstEnd = -1, selfClose = false;
  while (i < len) {
    const ch = s[i];
    if (quote) { if (ch === quote) quote = ''; i++; continue; }
    if (ch === '"' || ch === "'") { quote = ch; i++; continue; }
    if (ch === '>') { selfClose = s[i - 1] === '/'; firstEnd = i; break; }
    i++;
  }
  if (firstEnd < 0) return { html: html, singleRoot: false };
  if (selfClose || VOID_TAGS[rootTag]) {
    if (firstEnd !== len - 1) return { html: html, singleRoot: false };
  } else {
    let depth = 1;
    i = firstEnd + 1;
    while (i < len && depth > 0) {
      const lt = s.indexOf('<', i);
      if (lt < 0) return { html: html, singleRoot: false };
      if (s.startsWith('<!--', lt)) {
        const end = s.indexOf('-->', lt + 4);
        if (end < 0) return { html: html, singleRoot: false };
        i = end + 3;
        continue;
      }
      const closing = s[lt + 1] === '/';
      const tm = /^<\/?([a-zA-Z][a-zA-Z0-9-]*)/.exec(s.slice(lt));
      if (!tm) { i = lt + 1; continue; }
      const tag = tm[1].toLowerCase();
      let j = lt + tm[0].length, q = '', sc = false;
      while (j < len) {
        const c = s[j];
        if (q) { if (c === q) q = ''; j++; continue; }
        if (c === '"' || c === "'") { q = c; j++; continue; }
        if (c === '>') { sc = s[j - 1] === '/'; break; }
        j++;
      }
      if (j >= len) return { html: html, singleRoot: false };
      if (tag === rootTag) {
        if (closing) depth--;
        else if (!sc && !VOID_TAGS[tag]) depth++;
      }
      i = j + 1;
    }
    if (depth !== 0 || i !== len) return { html: html, singleRoot: false };
  }
  const head = s.slice(0, firstEnd + 1);
  if (/ data-uk="/.test(head)) return { html: s, singleRoot: false };   /* 根已经属于内部的单元 */
  return { html: s.slice(0, openMatch[0].length) + ' data-uk="' + h(unitKey) + '"' + s.slice(openMatch[0].length), singleRoot: true };
}

/* 组件提供键函数，缺键或重键时由容器重算。 */
function pdlUnitKeys(items, keyOf) {
  const source = pdlKeyedListInfo(items);
  if (source) {
    const seen = new Set();
    for (const k of source.keys) {
      if (!k || seen.has(k)) return null;
      seen.add(k);
    }
    return source.keys;
  }
  if (!Array.isArray(items) || !keyOf) return null;
  const out = [], seen = new Set();
  for (let i = 0; i < items.length; i++) {
    const raw = keyOf(items[i], i);
    if (raw == null || raw === '') return null;
    const k = String(raw);
    if (seen.has(k)) return null;
    seen.add(k);
    out.push(k);
  }
  return out;
}

function unitRootProxy(root, rootReads, seenRoot) {
  if (!root || typeof root !== 'object') return root;
  return new Proxy(root, {
    get: function (t, k) {
      if (typeof k === 'string' && !seenRoot[k]) {
        seenRoot[k] = 1;
        rootReads.push([k, pdlJson(t[k])]);
      }
      return t[k];
    }
  });
}

function drawUnitIsolated(container, rowKey, rawItem, isKeyedList, root, parentUnit, index) {
  const unitKey = container.id + '|' + rowKey;
  const rowReads = new Set(), rowOwn = new Set();
  const rootReads = [], seenRoot = Object.create(null);
  const rootProxy = unitRootProxy(root, rootReads, seenRoot);
  const prevOwn = READ_OWN;
  READ_SCOPES.push(rowReads);
  READ_OWN = rowOwn;
  UNIT_STACK.push(unitKey);
  let item, res;
  try {
    item = isKeyedList ? container.readItem(rowKey) : rawItem;
    res = container.draw(item, rootProxy, rowKey, index);
  } finally {
    UNIT_STACK.pop();
    READ_SCOPES.pop();
    READ_OWN = prevOwn;
  }
  /* 只把行依赖传给外层的失效检查。该行持有自己的订阅。 */
  rowReads.forEach(function (r) {
    for (let i = 0; i < READ_SCOPES.length; i++) READ_SCOPES[i].add(r);
  });
  const rawHtml = res && typeof res === 'object' ? (res.html || '') : (res || '');
  const meta = res && typeof res === 'object' ? res.meta : null;
  const tagged = container.cacheOnly ? { html: rawHtml, singleRoot: false } : tagUnitRoot(rawHtml, unitKey);
  UNITS_STATS.rowDraws++;
  return {
    containerId: container.id,
    unitKey: unitKey,
    key: rowKey,
    index: index,
    parentUnit: parentUnit,
    item: item,
    itemJson: pdlJson(item),
    reads: rowReads,
    own: rowOwn,
    rootReads: rootReads,
    version: container.version?.(rowKey),
    html: tagged.html,
    singleRoot: tagged.singleRoot,
    reusable: res?.reusable !== false,
    meta: meta,
    gen: RENDER_GEN
  };
}

/* 统一行级单元渲染入口：
   spec = { id, items, keyOf?, draw(item, rootProxy, key) => string | { html, meta }, root, onRowPatch?, cacheOnly? }
   返回 { html, keyed, units, metas } */
function pdlUnits(spec) {
  const id = spec.id, items = spec.items, root = spec.root;
  const source = pdlKeyedListInfo(items);
  const keys = UNIT_STACK.includes(null) ? null : pdlUnitKeys(items, spec.keyOf);
  UNITS_STATS.containerDraws++;
  if (!keys) {
    saveUnitContainer(id, null);
    const arr = Array.isArray(items) ? items : [];
    const metas = [];
    UNIT_STACK.push(null);   /* 外层整块重算时，里面的单元也没有稳定的作用域 */
    try {
      const parts = arr.map(function (it, i) {
        const res = spec.draw(it, root, String(i), i);
        if (res && typeof res === 'object') { metas.push(res.meta); return res.html || ''; }
        metas.push(null);
        return res || '';
      });
      return { html: parts.join(''), parts: parts, keyed: false, units: null, metas: metas };
    } finally { UNIT_STACK.pop(); }
  }
  if (UNITS_SEEN) UNITS_SEEN.add(id);
  const prev = plannedContainers?.has(id) ? plannedContainers.get(id) : ROW_UNITS.get(id);
  const wasUnits = prev ? prev.units : null;
  const parentUnit = UNIT_STACK.length ? UNIT_STACK[UNIT_STACK.length - 1] : null;
  const container = {
    id: id,
    ownerView: CT_UP.length ? CT_UP[CT_UP.length - 1] : null,
    ownerPop: POP_CUR,
    up: CT_UP.slice(),
    ctx: captureRenderContext(),
    root: root,
    readItem: source?.read || null,
    draw: spec.draw,
    version: spec.version,
    cacheOnly: !!spec.cacheOnly,
    onRowPatch: spec.onRowPatch || null,
    units: new Map(),
    order: keys,
    gen: RENDER_GEN
  };
  const rootNow = Object.create(null);
  const rootSame = function (r) {
    if (!(r[0] in rootNow)) rootNow[r[0]] = pdlJson(root && typeof root === 'object' ? root[r[0]] : undefined);
    return rootNow[r[0]] === r[1];
  };
  const metas = [];
  const parts = [];
  const held = spec.progressive ? unitsHeldKeys(id, keys, wasUnits, typeof spec.progressive === 'number' ? spec.progressive : UNITS_FIRST, source?.initialKey) : null;
  let heldAt = false;
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    if (held && held.has(key)) {
      if (!heldAt) {
        heldAt = true;
        parts.push(spec.heldHtml ? spec.heldHtml() : '<div class="units-held" data-units-held>' + (typeof PV_DRAW !== 'undefined' && PV_DRAW.state ? PV_DRAW.state('loading', { count: 3 }) : '') + '</div>');
      }
      metas.push(null);
      continue;
    }
    const u = wasUnits ? wasUnits.get(key) : null;
    const rawItem = source ? null : items[i];
    const sameItem = source ? true : (u && u.itemJson != null && u.itemJson === pdlJson(rawItem));
    if (u && !u.dirty && RENDER_CHANGED && u.gen === RENDER_GEN && (u.singleRoot || container.cacheOnly) && u.reusable && sameItem && u.version === spec.version?.(key) &&
        (!spec.indexed || u.index === i) && !readsHit(u.reads, RENDER_CHANGED) && u.rootReads.every(rootSame)) {
      /* 未变行：mine = false，绝不冒泡到外层容器 READ_OWN */
      readsReplay(u.reads);
      if (UNITS_KEPT) UNITS_KEPT.add(u.unitKey);
      u.parentUnit = parentUnit;
      container.units.set(key, u);
      metas.push(u.meta);
      UNITS_STATS.rowKept++;
      parts.push(u.singleRoot ? keptStub('uk:' + u.unitKey, u.html) : u.html);
      continue;
    }
    const next = drawUnitIsolated(container, key, rawItem, !!source, root, parentUnit, i);
    metas.push(next.meta);
    parts.push(next.html);
    next.html = keptExpand(next.html);
    container.units.set(key, next);
  }
  saveUnitContainer(id, container);
  return { html: parts.join(''), parts: parts, keyed: true, units: container, metas: metas };
}

/* 通用自管子项容器协调器（组件库传入 nodeKey 与可选 hook） */
function pdlUnitsOwn(nodeKey, hook) {
  return function (live, next) {
    const old = new Map(), loose = [];
    Array.prototype.forEach.call(live.childNodes, function (c) { const k = nodeKey(c); if (k) old.set(k, c); else loose.push(c); });
    const ctx = hook && hook.start ? hook.start(live, next, old) : null;
    let li = 0;
    const plan = Array.prototype.map.call(next.childNodes, function (n) {
      const k = nodeKey(n), o = k ? old.get(k) : null;
      if (n.nodeType === 1 && n.hasAttribute('data-kept')) {
        if (o) { if (hook && hook.kept) hook.kept(o); return o; }
        return n;
      }
      if (!k) { const c = loose[li++]; if (c && c.isEqualNode(n)) return c; }
      if (n.nodeType === 1) {
        const v = unitNodeVer(n);
        if (o && (NODE_HTML.get(o) === v || patchEl(o, n))) { NODE_HTML.set(o, v); if (hook && hook.kept) hook.kept(o); return o; }
        NODE_HTML.set(n, v);
        if (hook && hook.added) hook.added(n, o, ctx);
      }
      return n;
    });
    placeKids(live, plan);
    if (hook && hook.afterPlace) hook.afterPlace(live, plan, ctx);
  };
}

function unitOwnerVisible(container) {
  if (container.ownerPop) {
    return !!document.querySelector(POP_SEL + '[data-pop="' + CSS.escape(container.ownerPop) + '"]');
  }
  if (container.ownerView && (CT_PIECE[container.ownerView]?.localRoot || container.ownerView.indexOf('view:') === 0)) {
    const els = Array.prototype.filter.call(document.querySelectorAll('[data-pv="' + CSS.escape(container.ownerView) + '"]'), function (e) { return !e.closest('.layer-covered'); });
    return els.length > 0;
  }
  return true;
}

/* Tier 1 规划：找出仅行单元 own 命中的行，在隔离作用域重算并校验单根与形状相容性；不相容则升格至宿主视图/弹窗 Tier 2 */
function unitsPlanRows(changed, hitViewSet, hitPopSet, exactViews) {
  const patches = [], upgradeViews = new Set(), upgradePops = new Set();
  let fallback = false;
  const candidates = [];
  const hitUnitKeys = new Set();
  ROW_UNITS.forEach(function (container) {
    if (container.ownerPop && hitPopSet.has(container.ownerPop)) return;
    if (container.ownerView && hitViewSet.has(container.ownerView)) return;
    if (!exactViews && container.up.some(function (u) { return hitViewSet.has(u); })) return;
    container.units.forEach(function (u) {
      if (readsHit(u.own, changed)) {
        candidates.push({ container: container, unit: u });
        hitUnitKeys.add(u.unitKey);
      } else if (u.reads.size > u.own.size && readsHit(u.reads, changed)) {
        /* The child patches its own DOM. The parent's saved full HTML still needs refreshing on its next draw. */
        u.dirty = true;
      }
    });
  });
  const upgrade = function (container) {
    if (container.ownerPop) {
      upgradePops.add(container.ownerPop);
      if (container.ownerView && CT_PIECE[container.ownerView]) CT_PIECE[container.ownerView].sig = null;
    } else if (container.ownerView) {
      upgradeViews.add(container.ownerView);
      if (CT_PIECE[container.ownerView]) CT_PIECE[container.ownerView].sig = null;
    } else fallback = true;
  };
  for (let i = 0; i < candidates.length; i++) {
    const container = candidates[i].container, u = candidates[i].unit;
    if (u.parentUnit && hitUnitKeys.has(u.parentUnit)) continue;
    if (container.ownerPop && upgradePops.has(container.ownerPop)) continue;
    if (container.ownerView && upgradeViews.has(container.ownerView)) continue;
    const els = Array.prototype.filter.call(document.querySelectorAll('[data-uk="' + CSS.escape(u.unitKey) + '"]'), function (e) { return !e.closest('.layer-covered'); });
    if (els.length === 0) {
      u.dirty = true;
      if (unitOwnerVisible(container)) {
        container.up.forEach(function (key) { if (CT_PIECE[key]) CT_PIECE[key].sig = null; });
        upgrade(container);
      } else {
        if (container.ownerView && CT_PIECE[container.ownerView]) CT_PIECE[container.ownerView].sig = null;
        container.up.forEach(function (key) { if (CT_PIECE[key] && key !== container.ownerView) CT_PIECE[key].stale = true; });
      }
      continue;
    }
    if (els.length !== 1 || !u.singleRoot || !u.reusable) {
      upgrade(container);
      continue;
    }
    let nextUnit;
    const nested = new Map(), previous = plannedContainers;
    plannedContainers = nested;
    try {
      nextUnit = withRenderContext(container.ctx, function () {
        return drawUnitIsolated(container, u.key, u.item, !!container.readItem, container.root, u.parentUnit, u.index);
      });
    } catch (error) {
      /* The owning view reports a bad view model or template through its existing error boundary. */
      upgrade(container);
      continue;
    } finally {
      plannedContainers = previous;
    }
    const shapeChanged = (u.meta && u.meta.shape) !== (nextUnit.meta && nextUnit.meta.shape);
    if (!nextUnit.singleRoot || !nextUnit.reusable || shapeChanged) {
      upgrade(container);
      continue;
    }
    patches.push({ container: container, unit: u, nextUnit: nextUnit, el: els[0], nested: nested });
  }
  return {
    fallback: fallback,
    patches: patches.filter(function (p) {
      if (p.container.ownerPop && upgradePops.has(p.container.ownerPop)) return false;
      if (p.container.ownerView && upgradeViews.has(p.container.ownerView)) return false;
      return true;
    }),
    upgradeViews: Array.from(upgradeViews),
    upgradePops: Array.from(upgradePops)
  };
}

/* Tier 1 提交：仅就地补丁命中行，合并 reads 并标所属 ctLeaf 及 up 链缓存 HTML 过期（活 DOM 已最新） */
function renderRows(patches) {
  for (let i = 0; i < patches.length; i++) {
    const p = patches[i], container = p.container, u = p.unit, nextUnit = p.nextUnit, el = p.el;
    if (!el || el.isConnected === false) continue;
    p.nested.forEach(function (entry, id) { saveUnitContainer(id, entry); });
    const html = nextUnit.html;
    nextUnit.html = keptExpand(html);
    container.units.set(u.key, nextUnit);
    piecesStale(container.up, nextUnit.reads);
    if (tickless(nextUnit.html) === tickless(u.html)) continue;
    const tpl = document.createElement('template');
    tpl.innerHTML = html;
    const node = tpl.content.firstElementChild;
    const parentEl = el.parentElement;
    const ver = node && typeof node.outerHTML === 'string' ? unitNodeVer(node) : null;
    const patched = !!(node && patchEl(el, node));
    if (!patched) el.replaceWith(tpl.content);
    if (typeof segInvalidate === 'function') segInvalidate(patched ? el : parentEl);
    if (ver && typeof NODE_HTML !== 'undefined') NODE_HTML.set(patched ? el : node, ver);
    if (container.onRowPatch) container.onRowPatch(parentEl, container, nextUnit, u.meta);
    if (container.ownerPop) SHELL.ov = null;
    /* 外行的 HTML 快照含内部的节点。下一次使用它时须重建这份快照。 */
    if (container.ctx.units.length) {
      ROW_UNITS.forEach(function (outer) {
        outer.units.forEach(function (row) { if (container.ctx.units.includes(row.unitKey)) row.dirty = true; });
      });
    }
    UNITS_STATS.rowPatches++;
  }
}

function unitsBegin() { UNITS_SEEN = new Set(); UNITS_KEPT = new Set(); }
function unitsKeptAncestor(ctx) { return ctx.units.some(function (key) { return UNITS_KEPT?.has(key); }); }
function unitsPrune(owners) {
  if (!UNITS_SEEN) return;
  ROW_UNITS.forEach(function (container, id) {
    if (UNITS_SEEN.has(id) || unitsKeptAncestor(container.ctx)) return;
    if (owners && !container.up.some(function (u) { return owners.has(u); })) return;
    if (container.ownerView && CT_CACHED && (CT_CACHED.has(container.ownerView) || container.up.some(function (u) { return CT_CACHED.has(u); }))) return;
    ROW_UNITS.delete(id);
    UNITS_HELD_MAP.delete(id);
  });
  UNITS_SEEN = null;
  UNITS_KEPT = null;
}
function unitsPrunePop(popKey) {
  ROW_UNITS.forEach(function (container, id) {
    if (container.ownerPop === popKey) {
      ROW_UNITS.delete(id);
      UNITS_HELD_MAP.delete(id);
    }
  });
}
function unitsLiveReads(add) {
  ROW_UNITS.forEach(function (container) {
    container.units.forEach(function (u) { add(u.own); });
  });
}

function firstDiffField(a, b) {
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return '(value)';
  const keys = new Set(Object.keys(a).concat(Object.keys(b)));
  for (const k of keys) {
    if (pdlJson(a[k]) !== pdlJson(b[k])) return k;
  }
  return '(json)';
}

let UNITS_VERIFYING = false;
/* 校验模式：测试与 e2e 开启；每轮渲染后对已挂载的 pdlKeyedList 行重跑 readItem 并比对缓存，不一致立即上报 */
function pdlUnitsVerifyRun() {
  if (!UNITS_VERIFY && !(typeof window !== 'undefined' && window.__pdlVerifyRows)) return;
  const mounted = new Set(Array.from(document.querySelectorAll('[data-uk], [data-units-container]'), function (el) {
    return el.closest('.layer-covered') ? null : el.dataset.uk ?? el.dataset.unitsContainer;
  }));
  const savedScopes = READ_SCOPES.splice(0, READ_SCOPES.length);
  const savedOwn = READ_OWN, savedVerifying = UNITS_VERIFYING;
  READ_OWN = null;
  UNITS_VERIFYING = true;
  try {
    ROW_UNITS.forEach(function (container) {
      if (!container.readItem) return;
      withRenderContext(container.ctx, function () { container.units.forEach(function (u) {
        if (!mounted.has(container.cacheOnly ? container.id : u.unitKey)) return;
        const fresh = container.readItem(u.key);
        const freshJson = pdlJson(fresh);
        if (freshJson !== u.itemJson) {
          const cached = u.itemJson === undefined ? undefined : JSON.parse(u.itemJson);
          const field = firstDiffField(cached, fresh);
          const entry = { container: container.id, key: u.key, field: field,
            cached: cached && typeof cached === 'object' ? cached[field] : cached,
            fresh: fresh && typeof fresh === 'object' ? fresh[field] : fresh };
          UNITS_VERIFY_LOG.push(entry);
          UNITS_STATS.verifyMismatches++;
          const msg = container.id + ' [' + u.key + '] ' + field + ' mismatch';
          if (ENGINE_PARTS.report) ENGINE_PARTS.report('pdl-row-verify', msg);
          console.error('[pdl-row-verify]', msg, entry);
        }
      }); });
    });
  } finally {
    READ_SCOPES.push.apply(READ_SCOPES, savedScopes);
    READ_OWN = savedOwn;
    UNITS_VERIFYING = savedVerifying;
  }
}
