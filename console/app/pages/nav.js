/* The side list: search and the topic tree. */
'use strict';
/* The side list: search and the topic tree, with drag-and-drop ordering and reparenting. */
const HL_TOPIC_FOLD = FOLD_TREE + 'hl-tree';
const HL_TOPIC_FOLD_STORE = 'topicFolds';
function hlTopicLocateFollow() { return hlConfigField('settings', 'topics.locateFollow')?.value ?? true; }
function hlTopicFoldsLoad() {
  const saved = store.get(HL_TOPIC_FOLD_STORE, null);
  if (!saved || typeof saved !== 'object' || Array.isArray(saved)) return {};
  const out = {};
  Object.keys(saved).forEach(function (k) { if (saved[k]) out[k] = true; });
  return out;
}
function hlTopicFoldsSave() {
  const cur = S.folds[HL_TOPIC_FOLD], out = {};
  if (cur && typeof cur === 'object') {
    Object.keys(cur).forEach(function (k) {
      if (cur[k]) out[k] = true;
    });
  }
  store.set(HL_TOPIC_FOLD_STORE, out);
}
S.folds[HL_TOPIC_FOLD] = hlTopicFoldsLoad();
if (typeof onTreeFold === 'function') onTreeFold('hl-tree', function (_, id, opening) {
  if (!opening) { HL_NAV.expand = null; hlTopicFoldsForget(id); }
  if (typeof hlNavTouch === 'function') hlNavTouch(hlTreeId(id));
  hlTopicFoldsSave();
  hlDrawSoon();
});
function hlTopicFolds() { return foldTreeEnsure('hl-tree'); }
/* A tree row is keyed by its path from the top (ids joined by "/"; an archived topic sits directly under the archive node).
   Open state is kept per path: collapsing a row forgets every path beneath it, and a moved branch has new paths that
   were never opened. No topic metadata is needed to apply either rule. */
function hlTreeKey(parentKey, id) { return parentKey ? parentKey + '/' + id : id; }
function hlTreeId(key) { return key.slice(key.lastIndexOf('/') + 1); }
function hlTopicKey(id) {
  const ids = hlTopicPath(id).map(function (t) { return t.id; });
  // The archive lists archived topics flat, each with its own ancestry shown beside it; what is under one follows it.
  const at = hlTopicPath(id).findLastIndex(function (t) { return t.archivedAt != null; });
  return at < 0 ? ids.join('/') : [HL_ARCHIVE_NODE].concat(ids.slice(at)).join('/');
}
function hlTopicFoldsForget(key) {
  const open = hlTopicFolds(), prefix = key + '/';
  Object.keys(open).forEach(function (k) { if (k.startsWith(prefix)) delete open[k]; });
}
function hlRevealTopic(id) {
  const key = hlTopicKey(id), open = hlTopicFolds(), parts = key.split('/');
  let changed = false;
  for (let i = 1; i < parts.length; i++) {
    const k = parts.slice(0, i).join('/');
    if (!open[k]) { open[k] = true; changed = true; }
  }
  if (changed) hlTopicFoldsSave();
}
function hlTopicFiltering() { return !!HU.topicQ.trim(); }
function hlCurrentNavTopic() { return S.route === 'chat' && HL.topic ? hlTopic(HL.topic.id) : null; }
VM.hlNavTop = function () {
  const rawTopic = typeof hlTopicRaw === 'function' ? hlTopicRaw() : HL.topic;
  const hasNavTopic = !!(S.route === 'chat' && rawTopic && HL.topics.has(rawTopic.id));
  if (typeof HL_CHAT !== 'undefined') HL_CHAT.get('hasNavTopic');
  return { q: HU.topicQ, filtering: hlTopicFiltering(), locateDisabled: !hasNavTopic, hasTreeUnread: HL_NAV_VER.get('hasTreeUnread') };
};
HU.navCollapsed = store.get('navCollapsed', null);
/* Only the desktop column has a collapse preference. The drawer lives in S.navOpen. */
function hlIsTopicPage() { return S.route === 'chat' || S.route === 'home'; }
function hlNavCanHide() { return !VIEWPORT.drawer && hlIsTopicPage(); }
function hlDrawerLayoutChanged() {
  if (!DRAWER_MEDIA.matches) S.navOpen = false;
  const visit = hlPanelVisit;
  if (HL.topic && visit?.topic === HL.topic) {
    // The overlay lasts only for this visit. Restore the desktop layout when the columns fit again.
    navTabs('panel').open = !DRAWER_MEDIA.matches && (!!visit.carry || visit.saved.open);
    S.ws.pop = null;
    visit.shown = hlPanelShown();
  }
  render(true);
}
DRAWER_MEDIA.addEventListener('change', hlDrawerLayoutChanged);
function hlNavHidden() {
  if (!hlNavCanHide()) return false;
  if (HU.navCollapsed === true) return true;
  if (HU.navCollapsed === false) return false;
  HL_NAV_VER.get('meta');
  if (HL_NAV.archiveCount || HL.trash.length) return false;
  if (HL_NAV.total <= 1) return true;
  // A system topic can have children even before the owner has created a topic.
  if (HL.topic || !hlNeedsMember()) return false;
  HL_NAV_BRANCH.get('');
  const root = HL_NAV.pages.get('');
  return !!root?.loaded && !root.next && root.ids.every(function (id) { return hlTopic(id)?.system; });
}
function hlNavCollapseOnce() {
  if (!hlNavCanHide() || HU.navCollapsed === true) return;
  HU.navCollapsed = true; store.set('navCollapsed', true);
}
A.hlNavShow = function () {
  if (DRAWER_MEDIA.matches) S.navOpen = true;
  else { HU.navCollapsed = false; store.set('navCollapsed', false); }
  render(true);
};
A.hlNavCollapse = function () {
  if (DRAWER_MEDIA.matches) S.navOpen = false;
  else hlNavCollapseOnce();
  render(true);
};
VM.hlTrashNav = function () {
  return { hasTrash: HL.trash.length > 0 || S.route === 'trash', trashCount: String(HL.trash.length), hidden: hlNavHidden() };
};
A.hlTopicFoldAll = function (d) {
  if (hlTopicFiltering() && !d.id) return;
  if (d.v === 'expand') {
    HU.topicQ = '';
    hlNavSearch();
    if (d.id) {
      hlRevealTopic(d.id);
      hlTopicFolds()[hlTopicKey(d.id)] = true;
    }
    HL_NAV.expand = { root: d.id };
  } else {
    HL_NAV.expand = null;
    S.folds[HL_TOPIC_FOLD] = {};
  }
  hlTopicFoldsSave();
  if (d.id && hlNavHidden()) A.hlNavShow();
  else render(true);
};
A.hlClearUnread = function (d) {
  return hlFetch('POST', '/api/topics/read', { scope: d.scope, id: d.id }).catch(hlFail);
};
A.hlTopicExpand = function (d) { return A.hlTopicFoldAll({ v: 'expand', id: hlTid(d) }); };
let HL_NAV_LOCATE = null, HL_NAV_SHOWN = false, HL_NAV_ARMED = false;
let HL_NAV_INTERACTION = 0;
function hlQueueTopicLocate(id, kind) {
  HL_NAV_LOCATE = { id: id, kind: kind, until: kind === 'manual' ? 0 : Date.now() + 15000 };
}
A.hlTopicLocate = function () {
  const t = hlCurrentNavTopic();
  if (!t) return;
  HU.topicQ = '';
  hlNavSearch();
  hlRevealTopic(t.id);
  hlQueueTopicLocate(t.id, 'manual');
  render(true);
};
onRender(function () {
  /* The topic list starts at the top whenever it is drawn again, as after settings or a reload.
     Bring the current topic into view once its row appears, without touching folds or filters. */
  const shown = !!document.getElementById('hl-nav-scroll');
  if (shown !== HL_NAV_SHOWN) HL_NAV_ARMED = shown;
  HL_NAV_SHOWN = shown;
  const current = HL_NAV_ARMED && hlCurrentNavTopic();
  if (current) {
    HL_NAV_ARMED = false;
    if (!HL_NAV_LOCATE && !hlTopicFiltering()) hlQueueTopicLocate(current.id, 'shown');
  }
  const want = HL_NAV_LOCATE;
  if (!want) return;
  /* Scroll just the sidebar, after render restores the scroll positions. */
  Promise.resolve().then(function () {
    if (HL_NAV_LOCATE !== want) return;
    if (hlCurrentNavTopic()?.id !== want.id || hlTopicFiltering() || (want.kind === 'follow' && !hlTopicLocateFollow()) || (want.until && want.until < Date.now())) { HL_NAV_LOCATE = null; return; }
    const nav = document.getElementById('hl-nav-scroll');
    const row = nav?.querySelector('.lr-tree .lr-head[data-act="hlTopic"][data-id="' + CSS.escape(want.id) + '"]');
    if (!row) return;
    /* Rows loading above can push the current one down again, so automatic locating keeps watching briefly. */
    const passive = want.kind !== 'manual';
    if (!passive) HL_NAV_LOCATE = null;
    else if (!want.seen) { want.seen = true; want.until = Math.min(want.until, Date.now() + 2000); }
    const viewport = nav.getBoundingClientRect(), target = row.getBoundingClientRect();
    if (passive) {
      if (target.top < viewport.top || target.bottom > viewport.bottom) nav.scrollTop += target.top - viewport.top - (viewport.height - target.height) / 2;
    } else if (target.bottom > viewport.bottom) nav.scrollTop += target.bottom - viewport.bottom;
    else if (target.top < viewport.top) nav.scrollTop -= viewport.top - target.top;
  });
});
/* Once the person moves the list, automatic locating yields even if the topic is still loading. */
['wheel', 'touchstart', 'pointerdown', 'keydown'].forEach(function (type) {
  document.addEventListener(type, function (e) {
    if (!e.target.closest?.('#hl-nav-scroll')) return;
    HL_NAV_INTERACTION++;
    if (HL_NAV_LOCATE && HL_NAV_LOCATE.kind !== 'manual') HL_NAV_LOCATE = null;
  }, { capture: true, passive: true });
});
function hlTopicItemCounts(items, keyOf) {
  const seen = new Set(), counts = new Map();
  for (const item of items) {
    const key = keyOf(item);
    if (seen.has(key)) continue;
    seen.add(key);
    counts.set(item.topicId, (counts.get(item.topicId) || 0) + 1);
  }
  return counts;
}
function hlCollapsedTopicTip(state, label, path, archive) {
  if (!state) return '';
  const runs = state.running ? HL_NAV.state.running(path, archive ? 'archive' : 'tree', !archive, 12) : [];
  const shown = runs.map(function (run) {
    const titles = run.path.slice(archive ? 0 : path.length).map(function (id) { return HL_TOPIC_LABEL.title(id) || id; });
    const names = run.members.map(hlMember).filter(Boolean).map(function (member) { return member.name; });
    return tc('hl.chat.collapsedRunItem', titles.join(' › '), names.join(tc('hl.common.sepList')));
  });
  const more = state.running - runs.reduce(function (sum, run) { return sum + run.members.length; }, 0);
  if (more > 0) shown.push(tc('hl.nav.otherRunners', more));
  const running = shown.length ? tc('hl.chat.collapsedRun', label, shown.join(tc('hl.common.sepList'))) : '';
  const pending = [state.unread > 0 && tc('hl.chat.collapsedUnread', state.unread), state.cards > 0 && tc('hl.chat.collapsedCards', state.cards),
    state.mentions > 0 && tc('hl.chat.collapsedMentions', state.mentions)].filter(Boolean);
  if (typeof hlTopicIndicatorTips === 'function') pending.push(...hlTopicIndicatorTips(state));
  return [running, pending.length ? tc('hl.chat.collapsedPending', label, pending.join(' · ')) : ''].filter(Boolean).join(' · ');
}
function hlNavTopicRow(t, isTree, key) {
  if (typeof HL_NAV_ROW !== 'undefined') HL_NAV_ROW.get(t.id);
  const path = hlNavPath(t.id), own = HL_NAV.state.own(path);
  const on = typeof HL_NAV_CUR_ID === 'string' ? HL_NAV_CUR_ID === t.id : S.route === 'chat' && HL.topic?.id === t.id;
  const runners = (own.running || []).map(hlMember).filter(Boolean).map(function (m) { return { id: m.id, tip: tc('hl.chat.runnerTip', m.name) }; });
  const pluginDots = typeof hlTopicIndicatorDots === 'function' ? hlTopicIndicatorDots(own) : [];
  const unreadCount = own.unread || 0;
  const archived = t.archivedAt != null;
  /* Flat results show the whole path. A branch row already has its ancestors on screen. */
  const above = !isTree || archived ? path.slice(0, -1).map(function (id) { return HL_TOPIC_LABEL.title(id); }).filter(Boolean).join(' › ') : '';
  key ??= t.id;
  const item = { id: t.id, path: key, name: t.title, title: t.title, editKey: (isTree ? 'topic:' : 'topic-hit:') + t.id, sub: above || (archived ? tc('hl.nav.root') : ''), dir: hlNavChild(t.id),
    selectAct: 'hlTopic', runners: runners, pluginDots: pluginDots, archived: archived, canArchive: t.archivedAt === null, on: on,
    reminder: own.cards ? tc('hl.nav.hasCards') : '',
    unreadCount: unreadCount, mentionHandle: own.mentions ? '@' + HL.owner.handle : '',
    unreadTip: unreadCount ? tc('hl.nav.unreadTip', unreadCount) : '', draft: !on && !!own.drafts, time: t.lastActiveAt };
  item.canClearUnread = !archived && unreadCount > 0;
  if (!archived && item.dir) {
    const descendants = HL_NAV.state.totals(path, 'tree', true);
    item.canClearSubtree = descendants.unread > 0;
    if (isTree && !treeFoldIsOpen('hl-tree', key)) {
      item.collapsedTip = hlCollapsedTopicTip(descendants, tc('hl.nav.subtopic'), path, false);
    }
  }
  return item;
}
function hlNavTreeRow(parentKey, id) {
  HL_NAV_ROW.get(id);
  const parent = hlTreeId(parentKey);
  if (id.startsWith('@more:')) {
    const label = tc(HL_NAV.pages.get(parent)?.failed ? 'hl.nav.retry' : 'list.loadMore');
    return { path: '@more:' + parentKey, parent: parent, name: label, title: label, virtual: true, selectAct: 'hlNavMore' };
  }
  if (id === HL_ARCHIVE_NODE) {
    const archive = { path: HL_ARCHIVE_NODE, name: tc('hl.nav.archive'), dir: true, virtual: true, icon: 'archive',
      archiveCount: HL_NAV.archiveCount };
    if (!treeFoldIsOpen('hl-tree', HL_ARCHIVE_NODE)) {
      archive.collapsedTip = hlCollapsedTopicTip(HL_NAV.state.totals([], 'archive'), tc('hl.nav.archivedTopic'), [], true);
    }
    return archive;
  }
  const t = hlTopic(id), key = hlTreeKey(parentKey, id);
  return t ? hlNavTopicRow(t, true, key) : { id: id, path: key, name: id, title: id, dir: false };
}
function hlNavTreeBranch(parentKey) {
  const parent = hlTreeId(parentKey);
  HL_NAV_BRANCH.get(parent);
  const page = HL_NAV.pages.get(parent);
  if (parent && (!page?.loaded || page.stale) && !page?.failed) return { pending: true, items: [] };
  const keys = hlNavRows(parent).map(function (topic) { return topic.id; });
  if (page?.failed || page?.next) keys.push('@more:' + parent);
  if (!parent && HL_NAV.archiveCount) keys.push(HL_ARCHIVE_NODE);
  return { items: pdlKeyedList(keys, function (id) { return hlNavTreeRow(parentKey, id); }) };
}
VM.hlNav = function () {
  const filtering = hlTopicFiltering();
  const rootPage = HL_NAV.pages.get('');
  const showTree = !filtering && !!(HL_NAV.archiveCount || rootPage?.next || rootPage?.failed ||
    rootPage?.ids.some(function (id) { return HL.topics.has(id); }) || HL_NAV_EXTRAS.has(''));
  HL_NAV_VER.get('showTree');
  if (filtering) HL_NAV_VER.get('search');
  const search = HL_NAV.search;
  const items = filtering && search?.key === hlNavSearchKey() ? search.ids.map(hlTopic).filter(Boolean).map(function (t) { return hlNavTopicRow(t, false); }) : [];
  HL_NAV_VER.get('meta');
  return { filtering: filtering, hits: items.length ? [{ key: 'hits', title: '', items: items }] : [],
    searchLoading: filtering && !!search?.loading, searchMore: filtering && !!search?.next,
    noHits: filtering && !!search && !search.loading && !search.failed && !items.length, tree: hlNavTreeBranch,
    showTree: showTree, empty: HL.ready && !HL_NAV.total };
};
INPUTS.hlTopicQ = function (e) { HU.topicQ = e.target.value; hlNavSearch(); render(true); };

/* Topic tree drag-and-drop: same-level sibling reordering & cross-level reparenting (placed at end of target level).
   Uses EDGE_DRAG with hold/distance on desktop and long-press on touch, un-FLIPped layout hit-testing, and FLIP motion. */
let HL_TREE_DRAG = null;
function hlTreeDocTop(el) {
  let y = 0;
  for (let cur = el; cur; cur = cur.offsetParent) {
    y += cur.offsetTop + (cur !== el ? cur.clientTop : 0);
  }
  return y;
}
function hlTreeLayoutY(el, scroller, scrollerRect, scrollerDocTop) {
  const top = scrollerRect.top + (hlTreeDocTop(el) - scrollerDocTop) - scroller.scrollTop;
  const height = el.offsetHeight;
  return { top: top, bottom: top + height, height: height };
}
function hlTreeUnit(row) {
  return row && row.parentElement?.classList.contains('lr-node') ? row.parentElement : row;
}
function hlTreeRowId(row) {
  return row?.querySelector(':scope > .lr-head[data-act="hlTopic"][data-id]')?.dataset.id || '';
}
function hlTreeRowDepth(row) {
  return Number(row?.style.getPropertyValue('--d')) || 0;
}
function hlTreeFlip(treeEl, mutate, skip) {
  const animate = dragMotion();
  const rows = animate ? Array.from(treeEl.querySelectorAll('.lr')).filter(function (r) {
    return (!skip || !skip.contains(r)) && r.offsetHeight > 0;
  }) : [];
  const before = rows.map(function (r) { return r.getBoundingClientRect().top; });
  rows.forEach(function (r) { FLIP_RUNS.get(r)?.cancel(); });
  mutate();
  if (!animate) return;
  rows.forEach(function (r, i) {
    if (!r.isConnected) return;
    const dy = before[i] - r.getBoundingClientRect().top;
    if (Math.abs(dy) >= 0.5) {
      FLIP_RUNS.set(r, r.animate([{ transform: 'translateY(' + dy + 'px)' }, { transform: 'none' }], { duration: ms('--dur-fast'), easing: 'ease-out' }));
    }
  });
}
function hlTreeMaxDepth() {
  return hlConfigField('settings', 'topics.maxDepth')?.value || 5;
}
function hlTreeFindRow(treeEl, id) {
  const head = treeEl?.querySelector('.lr-head[data-act="hlTopic"][data-id="' + CSS.escape(id) + '"]');
  return head ? head.closest('.lr[data-layout="tree"]') : null;
}
function hlTreeRootTailRef(treeEl, skipUnit) {
  let lastUnit = null, lastId = '';
  for (const child of Array.from(treeEl.children)) {
    if (child === skipUnit || child.classList.contains('tree-drag-slot')) continue;
    const row = child.classList.contains('lr-node') ? child.querySelector(':scope > .lr') : child.classList.contains('lr') ? child : null;
    if (!row) continue;
    const id = hlTreeRowId(row), topic = id && hlTopic(id);
    if (!topic || topic.archivedAt != null || topic.deletedAt != null) break;
    lastUnit = child;
    lastId = id;
  }
  return { lastUnit: lastUnit, lastId: lastId, refNode: lastUnit ? lastUnit.nextElementSibling : treeEl.firstElementChild };
}
function hlTreeDirectChildUnits(container, skipUnit, slot) {
  const out = [];
  for (const child of Array.from(container.children)) {
    if (child === skipUnit || child === slot) continue;
    const row = child.classList.contains('lr-node') ? child.querySelector(':scope > .lr') : child.classList.contains('lr') ? child : null;
    if (!row) continue;
    const id = hlTreeRowId(row), topic = id && hlTopic(id);
    if (!topic || topic.archivedAt != null || topic.deletedAt != null) continue;
    out.push({ unit: child, row: row, id: id });
  }
  return out;
}
function hlTreeReconcileParent(parentId) {
  if (HL_TREE_DRAG) return;
  const treeEl = document.querySelector('#hl-nav-scroll .lr-tree[data-tree="hl-tree"]');
  if (!treeEl) return;
  let container = null;
  if (!parentId) container = treeEl;
  else {
    const pRow = hlTreeFindRow(treeEl, parentId), pUnit = pRow && hlTreeUnit(pRow);
    container = pUnit?.querySelector(':scope > .lr-kids') || null;
  }
  if (!container) return;
  const confirmedIds = hlNavRows(parentId).map(function (t) { return t.id; });
  const unitById = new Map();
  let tailRef = null;
  for (const child of Array.from(container.children)) {
    const row = child.classList.contains('lr-node') ? child.querySelector(':scope > .lr') : child.classList.contains('lr') ? child : null;
    const id = row ? hlTreeRowId(row) : '';
    const topic = id && hlTopic(id);
    if (!topic || topic.archivedAt != null || topic.deletedAt != null) {
      if (!tailRef) tailRef = child;
      continue;
    }
    unitById.set(id, child);
  }
  const ordered = confirmedIds.map(function (id) { return unitById.get(id); }).filter(Boolean);
  if (!ordered.length) return;
  const current = Array.from(container.children).filter(function (c) { return ordered.includes(c); });
  let needsFix = false;
  for (let i = 0; i < ordered.length; i++) if (current[i] !== ordered[i]) { needsFix = true; break; }
  if (!needsFix) return;
  hlTreeFlip(treeEl, function () {
    for (const unit of ordered) container.insertBefore(unit, tailRef);
  });
}
onRender(function () {
  const d = HL_TREE_DRAG;
  if (!d) return;
  const treeEl = document.querySelector('#hl-nav-scroll .lr-tree[data-tree="hl-tree"]');
  if (!treeEl) return;
  d.treeEl = treeEl;
  const freshRow = hlTreeFindRow(treeEl, d.dragId);
  if (freshRow) {
    d.rowEl = freshRow;
    d.nodeEl = hlTreeUnit(freshRow);
    d.nodeEl.classList.add('tree-drag-source');
  }
  d.syncTargetDom?.();
});
EDGE_DRAG.push({
  find: function (t) {
    if (!t || !t.closest || S.editLayout || hlTopicFiltering()) return null;
    if (t.closest('.tw, button, input, textarea, select, a, .lr-acts, [data-editing="true"]')) return null;
    const row = t.closest('#hl-nav-scroll .lr-tree[data-tree="hl-tree"] .lr[data-layout="tree"]');
    if (!row || row.dataset.editing === 'true') return null;
    if (row.closest('.lr-node[data-node-key="node:' + HL_ARCHIVE_NODE + '"]')) return null;
    const id = hlTreeRowId(row), topic = id && hlTopic(id);
    if (!topic || topic.archivedAt != null || topic.deletedAt != null) return null;
    return { el: row, whole: true, distance: 6, hold: 200, holdTouch: 350, touchSlop: 8, cursor: false };
  },
  start: function (row, e0) {
    const scroller = document.getElementById('hl-nav-scroll');
    const treeEl = row.closest('.lr-tree[data-tree="hl-tree"]');
    const dragId = hlTreeRowId(row), topic = dragId && hlTopic(dragId);
    if (!scroller || !treeEl || !topic || topic.archivedAt != null) return null;
    const origParent = topic.parentId || '';
    const origDepth = hlTreeRowDepth(row);
    const head = row.querySelector(':scope > .lr-head');
    if (!head) return null;
    const headRect = head.getBoundingClientRect();
    const grabOffsetY = Math.max(0, Math.min(headRect.height, e0.clientY - headRect.top));
    const nodeEl = hlTreeUnit(row);
    const origContainer = nodeEl.parentElement;
    const origSibs = hlTreeDirectChildUnits(origContainer, null, null);
    const origIdx = origSibs.findIndex(function (x) { return x.id === dragId; });
    const origPrevId = origIdx > 0 ? origSibs[origIdx - 1].id : '';
    const origNextId = origIdx >= 0 && origIdx + 1 < origSibs.length ? origSibs[origIdx + 1].id : '';

    const slot = document.createElement('div');
    slot.className = 'tree-drag-slot';
    slot.style.setProperty('--drag-h', headRect.height + 'px');
    slot.style.setProperty('--d', String(origDepth));

    const ghost = document.createElement('div');
    ghost.className = 'lr tree-drag-ghost';
    ghost.dataset.layout = 'tree';
    ghost.style.setProperty('--d', String(origDepth));
    ghost.style.left = headRect.left + 'px';
    ghost.style.top = headRect.top + 'px';
    ghost.style.width = headRect.width + 'px';
    const clonedHead = head.cloneNode(true);
    clonedHead.removeAttribute('data-act');
    clonedHead.removeAttribute('tabindex');
    ghost.appendChild(clonedHead);
    document.body.appendChild(ghost);

    nodeEl.classList.add('tree-drag-source');
    origContainer.insertBefore(slot, nodeEl);

    let target = { mode: 'gap', parentId: origParent, depth: origDepth, anchor: null, container: origContainer, refNode: nodeEl, noop: true };
    let overHead = null, insideLock = null, expandTimer = 0, expandPath = '', scrollRaf = 0, lastEvent = e0;

    function clearOver() {
      if (overHead) { overHead.classList.remove('pdl-over'); overHead = null; }
    }
    function clearExpand() {
      if (expandTimer) { clearTimeout(expandTimer); expandTimer = 0; expandPath = ''; }
    }
    function clearScroll() {
      if (scrollRaf) { cancelAnimationFrame(scrollRaf); scrollRaf = 0; }
    }
    function isDescendant(candidateId) {
      return candidateId === dragId || hlTopicPath(candidateId).some(function (t) { return t.id === dragId; });
    }
    function sameTarget(a, b) {
      if (!a && !b) return true;
      if (!a || !b || a.mode !== b.mode || a.parentId !== b.parentId || a.depth !== b.depth) return false;
      if (a.mode === 'inside') return a.targetId === b.targetId;
      return a.anchor?.beforeId === b.anchor?.beforeId && a.anchor?.afterId === b.anchor?.afterId && !!a.noop === !!b.noop;
    }
    function isSameLevelNoop(parentId, anchor) {
      if (parentId !== origParent) return false;
      if (!anchor) return true;
      if (anchor.beforeId && anchor.beforeId === origNextId) return true;
      if (anchor.afterId && anchor.afterId === origPrevId) return true;
      return false;
    }
    function resolvePlacement(t) {
      if (!t || t.mode !== 'gap') return null;
      const curTree = state.treeEl;
      if (t.noop) {
        const curNode = state.nodeEl;
        return curNode && curNode.parentElement ? { container: curNode.parentElement, refNode: curNode } : null;
      }
      if (t.anchor?.beforeId) {
        const r = hlTreeFindRow(curTree, t.anchor.beforeId), u = r && hlTreeUnit(r);
        return u && u.parentElement ? { container: u.parentElement, refNode: u } : null;
      }
      if (t.anchor?.afterId) {
        const r = hlTreeFindRow(curTree, t.anchor.afterId), u = r && hlTreeUnit(r);
        if (u && u.parentElement) {
          let ref = u.nextElementSibling;
          while (ref === state.nodeEl || ref === slot) ref = ref.nextElementSibling;
          return { container: u.parentElement, refNode: ref };
        }
      }
      if (t.parentId === '') {
        const tail = hlTreeRootTailRef(curTree, state.nodeEl);
        return { container: curTree, refNode: tail.refNode };
      }
      return null;
    }
    function applyTarget(next) {
      if (sameTarget(target, next)) return;
      target = next;
      clearOver();
      if (!next) {
        insideLock = null;
        clearExpand();
        ghost.style.setProperty('--d', String(origDepth));
        if (slot.isConnected) hlTreeFlip(state.treeEl, function () { slot.remove(); }, state.nodeEl);
        return;
      }
      ghost.style.setProperty('--d', String(next.depth));
      if (next.mode === 'inside') {
        insideLock = next.band ? {
          targetId: next.targetId,
          top: next.band.top,
          bottom: next.band.bottom,
          scrollTop: next.band.scrollTop,
          wasOpen: next.band.wasOpen,
        } : null;
        if (slot.isConnected) hlTreeFlip(state.treeEl, function () { slot.remove(); }, state.nodeEl);
        const r = hlTreeFindRow(state.treeEl, next.targetId);
        const hEl = r?.querySelector(':scope > .lr-head');
        if (hEl) { hEl.classList.add('pdl-over'); overHead = hEl; }
        const u = r && hlTreeUnit(r);
        const path = (u?.dataset.nodeKey?.startsWith('node:') ? u.dataset.nodeKey.slice(5) : '') || hlTopicKey(next.targetId);
        const collapsed = u?.classList.contains('lr-node') && u.dataset.open !== 'true';
        if (collapsed && path) {
          if (expandPath !== path) {
            clearExpand();
            expandPath = path;
            expandTimer = setTimeout(function () {
              expandTimer = 0; expandPath = '';
              if (HL_TREE_DRAG !== state) return;
              if (!treeFoldIsOpen('hl-tree', path)) {
                insideLock = null;
                foldTree({ l: 'hl-tree', p: path }, u.querySelector(':scope > .lr > .lr-head > .tw') || r);
                if (lastEvent) updateAt(lastEvent);
              }
            }, 500);
          }
        } else clearExpand();
        return;
      }
      insideLock = null;
      clearExpand();
      const place = resolvePlacement(next);
      slot.style.setProperty('--d', String(next.depth));
      if (place && (slot.parentElement !== place.container || slot.nextElementSibling !== place.refNode)) {
        hlTreeFlip(state.treeEl, function () {
          place.container.insertBefore(slot, place.refNode);
        }, state.nodeEl);
      }
    }
    function syncTargetDom() {
      if (!target) return;
      if (target.mode === 'inside') {
        clearOver();
        const r = hlTreeFindRow(state.treeEl, target.targetId);
        const hEl = r?.querySelector(':scope > .lr-head');
        if (hEl) { hEl.classList.add('pdl-over'); overHead = hEl; }
      } else {
        const place = resolvePlacement(target);
        slot.style.setProperty('--d', String(target.depth));
        if (place && (slot.parentElement !== place.container || slot.nextElementSibling !== place.refNode)) {
          place.container.insertBefore(slot, place.refNode);
        }
      }
    }
    function hitTarget(e) {
      const navRect = scroller.getBoundingClientRect();
      if (e.clientX < navRect.left - 48 || e.clientX > navRect.right + 48 || e.clientY < navRect.top - 48 || e.clientY > navRect.bottom + 48) {
        return null;
      }
      const curTree = state.treeEl;
      const scrollerDocTop = hlTreeDocTop(scroller);
      const y = e.clientY;
      // Lock current gap target while pointer stays inside the open slot (+/- 4px hysteresis).
      if (target?.mode === 'gap' && slot.isConnected) {
        const sb = hlTreeLayoutY(slot, scroller, navRect, scrollerDocTop);
        if (y >= sb.top - 4 && y <= sb.bottom + 4) return target;
      }
      // Keep an active inside-parent target stable across slot collapse until the list scrolls,
      // the parent expands/collapses, or the pointer actively leaves its hit band.
      if (target?.mode === 'inside' && insideLock && insideLock.targetId === target.targetId) {
        const lockRow = hlTreeFindRow(curTree, insideLock.targetId);
        const lockUnit = lockRow && hlTreeUnit(lockRow);
        const lockOpen = !!(lockUnit?.classList.contains('lr-node') && lockUnit.dataset.open === 'true');
        if (!lockRow || Math.abs(scroller.scrollTop - insideLock.scrollTop) >= 1 || lockOpen !== insideLock.wasOpen) {
          insideLock = null;
        } else if (y >= insideLock.top && y <= insideLock.bottom) {
          return target;
        } else {
          insideLock = null;
        }
      }
      const candidates = [];
      for (const r of Array.from(curTree.querySelectorAll('.lr[data-layout="tree"]'))) {
        if (state.nodeEl && state.nodeEl.contains(r)) continue;
        if (r.closest('.lr-node[data-node-key="node:' + HL_ARCHIVE_NODE + '"]')) continue;
        const id = hlTreeRowId(r), t = id && hlTopic(id);
        if (!t || t.archivedAt != null || t.deletedAt != null || isDescendant(id)) continue;
        const hEl = r.querySelector(':scope > .lr-head');
        if (!hEl || hEl.offsetHeight <= 0) continue;
        const box = hlTreeLayoutY(hEl, scroller, navRect, scrollerDocTop);
        candidates.push({ row: r, id: id, topic: t, box: box });
      }
      if (!candidates.length) return null;
      const first = candidates[0];
      if (y < first.box.top) {
        const pid = first.topic.parentId || '', d = hlTreeRowDepth(first.row), anc = { beforeId: first.id };
        return { mode: 'gap', parentId: pid, depth: d, anchor: anc, noop: isSameLevelNoop(pid, anc) };
      }
      const last = candidates[candidates.length - 1];
      if (y > last.box.bottom) {
        const tail = hlTreeRootTailRef(curTree, state.nodeEl);
        const anc = tail.lastId ? { afterId: tail.lastId } : null;
        return { mode: 'gap', parentId: '', depth: 0, anchor: anc, noop: isSameLevelNoop('', anc) };
      }
      // Find row directly under pointer (or nearest row whose box bounds y).
      let hit = candidates.find(function (c) { return y >= c.box.top && y <= c.box.bottom; });
      if (!hit) {
        for (let i = 0; i < candidates.length; i++) {
          if (candidates[i].box.top > y) {
            const prev = candidates[i - 1], next = candidates[i];
            hit = Math.abs(y - prev.box.bottom) <= Math.abs(next.box.top - y) ? prev : next;
            break;
          }
        }
      }
      if (!hit) return null;
      const u = hlTreeUnit(hit.row);
      const isOpen = u.classList.contains('lr-node') && u.dataset.open === 'true';
      const yId = hit.id, yParent = hit.topic.parentId || '', yDepth = hlTreeRowDepth(hit.row);
      const rel = (y - hit.box.top) / Math.max(1, hit.box.height);
      const prevMode = target && (target.targetId === yId || target.anchor?.beforeId === yId || target.anchor?.afterId === yId) ? target.mode : null;
      const topCut = prevMode === 'inside' ? 0.22 : 0.28;
      const botCut = prevMode === 'inside' ? 0.78 : 0.72;
      if (rel < topCut) {
        const anc = { beforeId: yId };
        return { mode: 'gap', parentId: yParent, depth: yDepth, anchor: anc, noop: isSameLevelNoop(yParent, anc) };
      }
      if (!isOpen && rel > botCut) {
        const anc = { afterId: yId };
        return { mode: 'gap', parentId: yParent, depth: yDepth, anchor: anc, noop: isSameLevelNoop(yParent, anc) };
      }
      // Middle band (or lower band of an expanded parent): drop INSIDE yId.
      if (yId === origParent || yDepth + 1 >= hlTreeMaxDepth()) return null;
      return {
        mode: 'inside',
        parentId: yId,
        targetId: yId,
        depth: yDepth + 1,
        band: {
          top: hit.box.top + hit.box.height * 0.22,
          bottom: hit.box.bottom - (isOpen ? 0 : hit.box.height * 0.22),
          scrollTop: scroller.scrollTop,
          wasOpen: isOpen,
        },
      };
    }
    function updateAt(e) {
      lastEvent = e;
      const navRect = scroller.getBoundingClientRect();
      const top = Math.max(navRect.top - 12, Math.min(navRect.bottom - headRect.height + 12, e.clientY - grabOffsetY));
      ghost.style.top = top + 'px';
      applyTarget(hitTarget(e));
      // Edge auto-scroll within 36px of top/bottom of sidebar scroll viewport.
      const edge = 36;
      const speed = e.clientY < navRect.top + edge ? -Math.ceil((navRect.top + edge - e.clientY) / 4)
        : e.clientY > navRect.bottom - edge ? Math.ceil((e.clientY - (navRect.bottom - edge)) / 4) : 0;
      if (speed && !scrollRaf) {
        const step = function () {
          if (HL_TREE_DRAG !== state) { scrollRaf = 0; return; }
          const r = scroller.getBoundingClientRect();
          const dy = lastEvent.clientY < r.top + edge ? -Math.ceil((r.top + edge - lastEvent.clientY) / 4)
            : lastEvent.clientY > r.bottom - edge ? Math.ceil((lastEvent.clientY - (r.bottom - edge)) / 4) : 0;
          if (!dy) { scrollRaf = 0; return; }
          const beforeTop = scroller.scrollTop;
          scroller.scrollTop += dy;
          if (scroller.scrollTop !== beforeTop) applyTarget(hitTarget(lastEvent));
          scrollRaf = requestAnimationFrame(step);
        };
        scrollRaf = requestAnimationFrame(step);
      } else if (!speed) clearScroll();
    }
    function settleGhost(destTop, destDepth, fadeOut, durationMs) {
      if (!dragMotion()) { ghost.remove(); return; }
      const fromTop = parseFloat(ghost.style.top) || headRect.top;
      ghost.style.setProperty('--d', String(destDepth));
      const anim = ghost.animate([
        { transform: 'translateY(0px) scale(1.01)', opacity: 0.96 },
        { transform: 'translateY(' + (destTop - fromTop) + 'px) scale(' + (fadeOut ? 0.96 : 1) + ')', opacity: fadeOut ? 0 : 0.98 }
      ], { duration: durationMs, easing: 'cubic-bezier(0.2, 0.8, 0.2, 1)' });
      anim.finished.then(function () { ghost.remove(); }, function () { ghost.remove(); });
    }
    function crossLevelLanding(destParentId, destDepth) {
      const navRect = scroller.getBoundingClientRect();
      const scrollerDocTop = hlTreeDocTop(scroller);
      const page = HL_NAV.pages.get(destParentId);
      const hasMore = !!page?.next;
      if (destParentId === '') {
        if (!hasMore) {
          const tail = hlTreeRootTailRef(state.treeEl, state.nodeEl);
          if (tail.lastUnit) {
            const b = hlTreeLayoutY(tail.lastUnit, scroller, navRect, scrollerDocTop);
            return { top: Math.min(navRect.bottom - headRect.height, b.bottom), depth: 0, fade: b.bottom > navRect.bottom };
          }
        }
        return { top: navRect.bottom - headRect.height, depth: 0, fade: true };
      }
      const pRow = hlTreeFindRow(state.treeEl, destParentId), pUnit = pRow && hlTreeUnit(pRow);
      if (pUnit && pUnit.classList.contains('lr-node') && pUnit.dataset.open === 'true' && !hasMore) {
        const kids = pUnit.querySelector(':scope > .lr-kids');
        const boxEl = kids && kids.offsetHeight > 0 ? kids : pUnit;
        const b = hlTreeLayoutY(boxEl, scroller, navRect, scrollerDocTop);
        return { top: Math.min(navRect.bottom - headRect.height, b.bottom), depth: destDepth, fade: b.bottom > navRect.bottom };
      }
      const headEl = pRow?.querySelector(':scope > .lr-head');
      const b = headEl ? hlTreeLayoutY(headEl, scroller, navRect, scrollerDocTop) : null;
      return { top: b ? b.top : navRect.bottom - headRect.height, depth: destDepth, fade: true };
    }
    const state = HL_TREE_DRAG = { dragId: dragId, treeEl: treeEl, rowEl: row, nodeEl: nodeEl, syncTargetDom: syncTargetDom };
    return {
      move: updateAt,
      end: function (e, moved) {
        if (HL_TREE_DRAG === state) HL_TREE_DRAG = null;
        clearExpand();
        clearScroll();
        clearOver();
        const finalTarget = moved ? target : null;
        const curNode = state.nodeEl;
        if (!finalTarget || finalTarget.noop) {
          if (slot.isConnected) hlTreeFlip(state.treeEl, function () { slot.remove(); curNode?.classList.remove('tree-drag-source'); }, curNode);
          else curNode?.classList.remove('tree-drag-source');
          const backRect = curNode?.querySelector(':scope > .lr-head, :scope > .lr > .lr-head')?.getBoundingClientRect();
          settleGhost(backRect ? backRect.top : headRect.top, origDepth, true, ms('--dur-fast'));
          return;
        }
        const isSameLevel = finalTarget.mode === 'gap' && finalTarget.parentId === origParent;
        if (isSameLevel) {
          const patch = finalTarget.anchor?.beforeId ? { beforeId: finalTarget.anchor.beforeId }
            : finalTarget.anchor?.afterId ? { afterId: finalTarget.anchor.afterId } : null;
          if (!patch) {
            if (slot.isConnected) slot.remove();
            curNode?.classList.remove('tree-drag-source');
            ghost.remove();
            return;
          }
          const landTop = slot.isConnected ? slot.getBoundingClientRect().top : headRect.top;
          if (slot.isConnected && curNode) {
            slot.parentElement.insertBefore(curNode, slot);
            slot.remove();
          }
          curNode?.classList.remove('tree-drag-source');
          settleGhost(landTop, origDepth, false, ms('--dur-fast'));
          hlPatch(dragId, patch).catch(function (err) {
            hlTreeReconcileParent(origParent);
            hlFail(err);
            render(true);
          });
          return;
        }
        // Cross-level reparent: close the temporary gap so pushed siblings FLIP back up while ghost glides to target level's end.
        if (slot.isConnected) hlTreeFlip(state.treeEl, function () { slot.remove(); }, curNode);
        const land = crossLevelLanding(finalTarget.parentId, finalTarget.depth);
        settleGhost(land.top, land.depth, land.fade, ms('--dur-med'));
        hlPatch(dragId, { parentId: finalTarget.parentId || null }).catch(function (err) {
          hlFail(err);
          render(true);
        }).finally(function () {
          curNode?.classList.remove('tree-drag-source');
        });
      }
    };
  }
});
