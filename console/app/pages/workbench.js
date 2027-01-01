/* The workbench beside a conversation: files, embedded views and web preview. */
'use strict';
/* ── the workbench beside a conversation: files, embedded views, and web preview ── */
S.ws = { width: null, pop: null };
S.wsQ = '';
INPUTS.wsQ = liveInput('wsQ', 'ws-q', 'wsQ');
Object.defineProperty(S, 'panel', { configurable: true, get: function () { return navTabs('panel').open ? navTabCur('panel') : null; }, set: function (v) { if (v == null) { navTabs('panel').open = false; return; } rtEnsure('panel', v); rtShow('panel', v); } });
function hlWsWidth() { const de = document.documentElement; if (S.ws.width) de.style.setProperty('--ws-w', S.ws.width + 'px'); else de.style.removeProperty('--ws-w'); }
rtBind('panel', {
  visible: function () { void S.thread; return S.route === 'chat' && !!HL.topic; },
  exists: function (k) { return hlPanelViewAllowed(k) && k !== hlEffectiveMain(); },
  shown: function (k) { return hlEffectiveMain() === k; },
  cant: function (k) { return hlViewCant(k); },
  acts: function (k) {
    return hlMainViewAllowed(k) ? { type: 'button', iconOnly: true, size: 'xs', icon: 'panelLeft', label: tc('hl.main.putMain'),
      act: 'hlMainPlace', args: { k: k } } : null;
  },
  canPin: function (k) { return k !== rtHome('panel') && hlPersistentPanel(k); },
  pinned: hlPanelIsPinned,
  onPin: hlPanelTogglePin,
  onClose: hlPanelUnpin,
  onOrder: hlPanelOnOrder,
  onReveal: function (k) {
    const view = hlView(k, 'panel');
    if (!view?.select) return;
    view.select(hlVisibleDocument('panel'));
  },
  view: function (k) {
    const entry = hlView(k, 'panel');
    const view = entry?.panelView || entry?.view;
    if (!view) return '';
    return entry.data ? pdlViewOf(view, entry.data()) : pdlView(view);
  },
  title: function (k) {
    const view = VIEW_ENTRIES.get(k);
    return view?.panelTitle?.(HL.topic?.id) || pdlText(view?.title || k);
  },
  icon: function (k) { return VIEW_ENTRIES.get(k)?.icon || 'file'; },
  badge: function (k) { return VIEW_ENTRIES.get(k)?.badge?.(); },
  menu: function () {
    const main = hlEffectiveMain(), home = rtHome('panel');
    return hlViewMenu('panel').map(function (v) { return v.id; }).filter(function (k) { return k !== main && k !== home; });
  },
  content: function (f, a) { return hlResourceProvider()?.panelContent?.(f, a) || f; },
  chromeVM: function () { return { width: S.ws.width, launcherOpen: S.ws.pop === 'launcher', wide: !!S.panelWide }; },
  before: hlWsWidth,
  afterSwitch: hlViewChanged
});
RESIZERS.panel = {
  get min() { return 280; }, max: function () { return document.querySelector('.split').getBoundingClientRect().width - 360; },
  width: function () { return document.querySelector('.panel.ws').getBoundingClientRect().width; },
  /* A drag writes the width it is showing into the state too, so a redraw that the layout switch triggers mid-drag keeps it. */
  preview: function (w) { S.ws.width = w; document.documentElement.style.setProperty('--ws-w', w + 'px'); },
  commit: function (w) { S.ws.width = w; render(true); },
  reset: function () { S.ws.width = null; render(true); }
};
/* The workbench is put away with the × on its own bar and brought back with the handle on the conversation's right edge: to what was shown last. */
A.hlPanel = function () {
  if (S.panel) { S.panel = null; S.ws.pop = null; render(true); return; }
  if (!HL.topic) return;
  const k = navTabCur('panel'), main = hlEffectiveMain();
  ENGINE_PARTS.openTab('panel', k && k !== main && hlPanelViewAllowed(k) ? k : hlPanelFallback(main));
};
/* The + on the workbench's bar opens the menu of what can be shown there; a line of it, or of the strip on the conversation's edge while the workbench is away, opens that. */
A.wsPop = function (d) { S.ws.pop = S.ws.pop === d.v ? null : d.v; render(true); if (S.ws.pop === 'launcher') focusField('ws-q'); };
A.wsTool = function (d) {
  S.ws.pop = null;
  ENGINE_PARTS.openTab('panel', d.k);
};
function hlSize(n) { return n < 1024 ? n + ' B' : n < 1048576 ? Math.round(n / 1024) + ' K' : (n / 1048576).toFixed(1) + ' M'; }
let hlVisitTopic = '';
function hlTopicVisitReset() {
  const t = HL.topic;
  if (!t || hlVisitTopic === t.id) return t;
  hlVisitTopic = t.id;
  HU.runSessionKey = ''; HU.runSessionTopic = '';
  VIEW_ENTRIES.forEach(function (view) { if (view.temporary) VIEW_ENTRIES.delete(view.id); });
  HU.trajFocus = ''; HU.trajPick = ''; HU.trajPickOf = {}; HU.trajTarget = {}; HU.trajBack = {};
  hlResourceProvider()?.resetTopic?.(t.id);
  return t;
}
function hlOpenPreview(input, key) {
  const provider = hlResourceProvider();
  if (!provider?.openPreview) return false;
  provider.openPreview(input, key);
  return true;
}
function webBuiltinTopic() {
  return S.route === 'chat' && HL.topic?.id ? HL.topic.id : null;
}
function webOpenBuiltin(url, topicId) {
  const targetTopic = topicId !== undefined ? topicId : webBuiltinTopic();
  if (!targetTopic) return false;
  const provider = hlResourceProvider();
  if (!provider?.openBuiltinUrl) return false;
  return provider.openBuiltinUrl(url, targetTopic);
}
function hlTrustedFileElement(el) {
  const topicId = HL.topic?.id;
  if (!topicId || (typeof webAway === 'function' && webAway(topicId))) return false;
  if (!el || typeof el.closest !== 'function') return true;
  if (el.closest('.msg-excerpt')) return false;
  const msgEl = el.closest('.stream-message[data-mid]');
  if (!msgEl) return true;
  const mid = msgEl.dataset.mid;
  if (mid === 'typing' && msgEl.dataset.run) {
    const live = Object.values(HL.topic.live || {}).find(function (turn) { return turn.messageId === msgEl.dataset.run; });
    return live ? hlTrustedLocalFileSender({ kind: 'member', id: live.memberId }, topicId) : false;
  }
  const m = (HL.topic.messages || []).find(function (one) { return one.id === mid; });
  return m ? hlTrustedLocalFileSender(m.from, topicId) : false;
}
A.fileOpen = function (d, el) {
  if (!HL.topic || !d.v) return;
  return hlResourceProvider()?.openPath?.(d.v, el, { allowLocalPreview: hlTrustedFileElement(el) });
};
function hlWorkbenchShow(url, title, frame, initialUrl, navigate) {
  if (!frame) return hlOpenWebLink(url);
  const k = 'frame:' + url;
  const src = !navigate && initialUrl && rtHas('panel', k) ? VIEW_ENTRIES.get(k)?.src || url : initialUrl || url;
  registerView({ id: k, view: 'ws.frame', title: title || url, icon: 'file', temporary: true, src: src,
    data: function () { return { src: src, title: title || url }; } });
  ENGINE_PARTS.openTab('panel', k, { from: null });
}
function hlOpenWebLink(input, event) {
  const url = new URL(input, location.origin);
  const target = webLinkTarget(url);
  const provider = hlResourceProvider();
  const file = target === 'host' && provider?.parseViewerUrl?.(url.href);
  if (file && HL.topic && S.route === 'chat') {
    event?.preventDefault();
    return hlOpenSelectionSource(HL.topic.id, { resource: file.resource }, { sourceTopicId: file.topicId });
  }
  if (event && target === 'host') return;
  event?.preventDefault();
  if (target === 'file') return provider?.openPath?.(url.pathname);
  if (target === 'preview' && hlOpenPreview(url.href)) return;
  if (target === 'host' && url.pathname === '/' && url.hash && hlOpen(url.hash)) return;
  return A.openUrl({ url: url.href });
}
document.addEventListener('click', function (e) {
  const link = e.target.closest('a.md-ext');
  if (!link || e.defaultPrevented || e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey || !HL.topic || S.route !== 'chat') return;
  hlOpenWebLink(link.href, e);
});


/* A pane keeps its own scroll when another pane opens, closes, or the view is drawn for a new width. The key names the
   pane's own place (region + layer + title), so a different session or document starts at its own top. */
const HL_PANE_SCROLL = new Map();
beforeRender(function () {
  if (S.route !== 'chat') return;
  document.querySelectorAll('.vw-pane-scroll[data-pane]').forEach(function (el) {
    HL_PANE_SCROLL.set((HL.topic?.id || '') + '|' + el.dataset.pane, el.scrollTop);
  });
});
onRender(function () {
  if (S.route !== 'chat') return;
  document.querySelectorAll('.vw-pane-scroll[data-pane]').forEach(function (el) {
    const at = HL_PANE_SCROLL.get((HL.topic?.id || '') + '|' + el.dataset.pane);
    if (at) el.scrollTop = at;
  });
});
