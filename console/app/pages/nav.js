/* The side list: search and the topic tree. */
'use strict';
/* The side list: search and the topic tree, with pins sorted among siblings. */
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
/* A tree row is keyed by its path from the top (ids joined by "/", each written so that it has none itself; an archived topic sits directly under the archive node).
   Open state is kept per path: collapsing a row forgets every path beneath it, and a moved branch has new paths that
   were never opened. No topic metadata is needed to apply either rule. */
function hlTreeKey(parentKey, id) { return (parentKey ? parentKey + '/' : '') + encodeURIComponent(id); }
function hlTreeId(key) { return decodeURIComponent(key.slice(key.lastIndexOf('/') + 1)); }
function hlTopicKey(id) {
  const ids = hlTopicPath(id).map(function (t) { return encodeURIComponent(t.id); });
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
  const marks = hlTopicIndicators(own);
  const unreadCount = own.unread || 0;
  const archived = t.archivedAt != null;
  /* Flat results show the whole path. A branch row already has its ancestors on screen. */
  const above = !isTree || archived ? path.slice(0, -1).map(function (id) { return HL_TOPIC_LABEL.title(id); }).filter(Boolean).join(' › ') : '';
  key ??= t.id;
  const item = { id: t.id, path: key, name: t.title, title: t.title, editKey: (isTree ? 'topic:' : 'topic-hit:') + t.id, sub: above || (archived ? tc('hl.nav.root') : ''), dir: hlNavChild(t.id),
    selectAct: 'hlTopic', runners: runners, pluginDots: marks.dots, pluginIcons: marks.icons, archived: archived, renameOff: archived || !!hlCant(t.id, 'topics.update'), canArchive: t.archivedAt === null, on: on,
    pinned: !archived && !!t.pinned, pinLabel: t.pinned ? tc('hl.nav.unpin') : tc('hl.nav.pin'), reminder: own.cards ? tc('hl.nav.hasCards') : '',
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
