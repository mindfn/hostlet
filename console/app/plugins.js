/* The console runs the PDL fragments of enabled plugins. State and requests stay with their topic. */
'use strict';
const PLUG_HOST = {
  currentTopic: 'hlPluginTopic', topics: 'hlPluginTopics', subtopics: 'hlPluginSubtopics',
  members: 'hlPluginMembers', composer: 'hlPluginComposer'
};
const PLUGIN_PUBLIC = {
  acts: ['openTopic', 'openMessage', 'openTab', 'composeQuote', 'insert', 'toast', 'copy', 'openUrl', 'open', 'close', 'dialog', 'plugin', 'plugSet', 'hlGo', 'topicSet', 'pluginFrameMessage'],
  data: Object.keys(PLUG_HOST)
};
ENGINE_PARTS.pluginPublic = PLUGIN_PUBLIC;
S.plug = pdlTrack(Object.create(null), 'S.plug');

const PLUG_INDEX = new Map(), PLUG_ROUTES = new Map(), PLUG_CACHE = new Map(), PLUG_PENDING = new Map();
const PLUG_READ_VER = pdlKeyed('plugRead'), PLUG_PEND_VER = pdlKeyed('plugPend');
ENGINE_PARTS.pluginRoute = function (route) { return PLUG_ROUTES.get(route); };
let plugBootIndex, plugIndexStarted = false, plugReads = new Set(), plugProjected = new Set();
/* A plugin being reloaded withdraws its fragment before the new one arrives. The page that showed it stays
   ({ plugin, f }: the owner and the focused layer's frame) until it is back, or the plugin is gone, failed or disabled. */
let plugRouteWait = null;
const PLUG_EVENTS = new Map();
const HL_RESOURCE_OPENERS = new Map();
let hlDocumentPlugins = {};

/* Every plugin with its state, and each enabled plugin's console index: both pushed as collections in their
   queries' shape. The page applies them together once both are held. */
const HL_PLUGIN_LIST = hlResource('plugins', { key: function (p) { return p.name; }, resident: true, read: function () { return hlFetch('GET', '/api/plugins'); } });
const HL_PDL_INDEX = hlResource('console.pdl', { key: function (row) { return row.plugin; }, resident: true, read: function () { return hlFetch('GET', '/api/console/pdl'); } });
function hlPluginIndexHeld() {
  const index = {};
  HL_PDL_INDEX.list().forEach(function (row) {
    const frag = Object.assign({}, row);
    delete frag.plugin;
    index[row.plugin] = frag;
  });
  return [HL_PLUGIN_LIST.list(), index];
}
function hlPluginIndexRead() {
  return Promise.all([HL_PLUGIN_LIST.load(), HL_PDL_INDEX.load()]).then(hlPluginIndexHeld);
}
[HL_PLUGIN_LIST, HL_PDL_INDEX].forEach(function (resource) {
  resource.on(function () {
    if (plugIndexStarted && HL_PLUGIN_LIST.ready() && HL_PDL_INDEX.ready()) hlPluginIndexApply(...hlPluginIndexHeld());
  });
});
function hlPluginIndexStart() {
  return hlPluginIndexRead().then(function (snapshot) { plugBootIndex = snapshot; }, hlFail);
}
onStart('pdl', function () {
  const snapshot = plugBootIndex;
  plugBootIndex = null;
  plugIndexStarted = true;
  if (snapshot) return hlPluginIndexApply(...snapshot);
});
function hlPluginRejected(pk) {
  return (PDL_SLOT_REJECTS[pk] || []).some(function (r) { return r.reason !== 'host'; });
}
function hlPluginClosePanel(id) {
  const wasOpen = navTabs('panel').open;
  rtClose('panel', id);
  navTabs('panel').open = wasOpen;
}
function hlPluginRemove(pk, keepPanelIds) {
  const registration = PLUG_INDEX.get(pk);
  PLUG_INDEX.delete(pk);
  registration.dispose?.();
  pdlUnregister(pk);
  HL_PLUGIN_MSG_EPOCH++;
  if (typeof hlStreamMarkDirty === 'function') hlStreamMarkDirty();
  VIEW_ENTRIES.forEach(function (view, id) {
    if (view.plugin !== pk) return;
    VIEW_ENTRIES.delete(id);
    if (view.places.includes('panel') && !(keepPanelIds === true || keepPanelIds?.has?.(id))) hlPluginClosePanel(id);
  });
  registration.routes.forEach(function (route) { PLUG_ROUTES.delete(route); delete PAGES[route]; });
  PLUG_CACHE.forEach(function (read, key) {
    if (read.plugin === pk) {
      read.controller?.abort();
      PLUG_CACHE.delete(key);
      PLUG_READ_VER.touch(key);
    }
  });
}
function hlPluginIndexApply(plugins, index) {
  const starting = [], replacedPanel = [];
  hlDocumentPlugins = index;
  if (typeof hlSyncResourceKinds === 'function') hlSyncResourceKinds();
  const main = HL.topic && hlEffectiveMain(), route = S.route;
  const routeOwner = route && PLUG_ROUTES.get(route.split('/')[0])?.plugin;
  const panel = HL.topic && hlTopicViewSpec()?.panel, panelWasAvailable = panel && hlPanelViewAllowed(panel);
  const defaults = HL.topic && hlDefaultPanelTabs(HL.topic.id, main).join('\n');
  HLP.plugins = plugins;
  S.plugins = Object.fromEntries(plugins.map(function (p) {
    return [p.name, { installed: true, on: p.state === 'started' || Object.hasOwn(index, p.name) }];
  }));
  const pluginIconOf = function (pk) {
    return (HLP.plugins || []).find(function (p) { return p.name === pk; })?.icon || '';
  };
  const nextPanelViews = new Set();
  Object.values(index).forEach(function (frag) {
    (frag.topicViews || []).forEach(function (view) {
      if (viewPlacesOf(view).includes('panel')) nextPanelViews.add(view.id);
    });
  });
  PLUG_INDEX.forEach(function (registration, pk) {
    if (index[pk]?.revision === registration.revision && pluginIconOf(pk) === registration.icon) return;
    const keepPanels = new Set();
    VIEW_ENTRIES.forEach(function (view, id) {
      if (view.plugin === pk && view.places.includes('panel') && (index[pk] || nextPanelViews.has(id))) {
        keepPanels.add(id);
        if (rtHas('panel', id)) replacedPanel.push(id);
      }
    });
    hlPluginRemove(pk, keepPanels);
  });
  Object.entries(index).forEach(function ([pk, frag]) {
    if (PLUG_INDEX.has(pk)) return;
    const conflict = Object.keys(frag.views || {}).find(function (id) { return Object.hasOwn(PDL_VIEWS, id); })
      || Object.keys(frag.rows || {}).find(function (id) { return Object.hasOwn(PDL_ROWS, id); })
      || (frag.topicViews || []).find(function (v) { return VIEW_ENTRIES.has(v.id); })?.id;
    if (conflict) { hlReport('pdl', tc('hl.plugins.conflict', pk, conflict)); return; }
    const pluginIcon = pluginIconOf(pk);
    const registration = { revision: frag.revision, icon: pluginIcon, routes: [] };
    PLUG_INDEX.set(pk, registration);
    const tools = rtCfg('panel').tools;
    const viewIcon = function (v) {
      return (v.icon && frag.icons?.[v.icon] ? 'plugin:' + pk + '/' + v.icon : v.icon) || pluginIcon || 'file';
    };
    const routes = new Set(Object.values(frag.views || {}).map(function (view) { return view.route; }).filter(Boolean));
    const entries = (frag.topicViews || []).filter(function (v) { return tools && viewPlacesOf(v).includes('panel'); }).map(function (v) {
      const page = [v.page, v.id].find(function (route) { return routes.has(route); });
      const open = page ? { page: page, node: v.id } : { node: v.id };
      return { id: 'panel.' + v.id, anchor: tools, at: 'inside', node: { title: v.title, icon: viewIcon(v), open: open } };
    });
    const contribution = entries.length ? Object.assign({}, frag, { inserts: (frag.inserts || []).concat(entries) }) : frag;
    pdlRegister(contribution, pk, S.plugins[pk]);
    if (!PDL_PLUGIN_FRAGS[pk]) return;
    const replacement = pdlReplaceConflict(pk);
    if (replacement) {
      hlPluginRemove(pk);
      hlReport('pdl', tc('hl.plugins.replaceConflict', pk, replacement.by, replacement.type));
      return;
    }
    if (frag.eager) starting.push(pdlPluginNeed(pk));
    Object.entries(frag.views || {}).forEach(function ([id, view]) {
      if (!view.route || PAGES[view.route]) return;
      /* An item route is also the plugin's name in an address: #<route>/<item> must name the plugin it needs. */
      if (view.item && view.route !== pk) { hlReport('pdl', tc('hl.plugins.itemRouteName', pk, view.route)); return; }
      PLUG_ROUTES.set(view.route, { plugin: pk, space: view.space || 'workspace', item: !!view.item, panel: view.panel || '' });
      PAGES[view.route] = function () { return pdlView(id); };
      registration.routes.push(view.route);
      if (view.configPage && view.space === 'settings' && !view.item) registration.configAddress = view.route;
    });
    (frag.topicViews || []).forEach(function (view) {
      const target = view.view || view.id;
      if (PDL_VIEWS[target]?.plugin !== pk) return;
      registerView({
        ...view, view: target, plugin: pk, icon: viewIcon(view), entry: true,
        ...(view.collapseNavOnMain ? { enterMain: function () { hlNavCollapseOnce(); } } : {}),
        available: function (topicId) { return hlPluginViewAvailable(pk, view, topicId); },
        select: function (context) { return hlPluginSelect(view.id, context); }
      });
    });
  });
  replacedPanel.forEach(function (id) {
    const view = VIEW_ENTRIES.get(id);
    if (!view || !view.places.includes('panel')) hlPluginClosePanel(id);
  });
  if (HL.topic && route === 'chat' && (main !== hlEffectiveMain() || (panel && panelWasAvailable !== hlPanelViewAllowed(panel))
      || defaults !== hlDefaultPanelTabs(HL.topic.id, main).join('\n'))) hlPanelApplyTopic(HL.topic.id);
  const routeBase = route?.split('/')[0], knownRoute = route && (PAGES[route] || PDL_PAGES[routeBase]?.routeItem || PLUG_ROUTES.get(routeBase)?.item);
  const reloading = function (pk) {
    return !index[pk] && plugins.some(function (p) { return p.name === pk && p.enabled && p.state !== 'failed'; });
  };
  const focused = function () { return navTopRaw(navFocusC(navTopRaw))?.f; };
  if (route && !knownRoute) {
    if (routeOwner && reloading(routeOwner)) plugRouteWait = { plugin: routeOwner, f: focused() };
    else go(startRoute(), { address: true });
  } else if (plugRouteWait) {
    const wait = plugRouteWait;
    if (S.route || focused() !== wait.f) plugRouteWait = null;   /* Back on its page, or the person has moved on. */
    else if (!reloading(wait.plugin)) { plugRouteWait = null; go(startRoute(), { address: true }); }
  }
  render(true);
  if (starting.length) return Promise.all(starting);
}
ENGINE_PARTS.pluginLoad = function (pk) {
  const registration = PLUG_INDEX.get(pk);
  return hlFetch('GET', webApiPath('/api/console/pdl/:plugin', { plugin: pk })).catch(function (error) {
    if (PLUG_INDEX.get(pk) === registration) {
      hlPluginRemove(pk);
      hlFail(error);
      if (HL.topic && S.route === 'chat') hlPanelApplyTopic(HL.topic.id);
      render(true);
    }
    return {};
  });
};
function hlPluginViewAvailable(plugin, view, topicId) {
  if (!plugOn(plugin) || hlPluginRejected(plugin)) return false;
  if (view.localPage && !webLocalConsole()) return false;
  if (view.activeTopic && (!hlTopic(topicId) || hlTopic(topicId).archivedAt != null)) return false;
  if (!view.cap && !view.pluginCap) return true;
  const caps = hlTopicViewCaps(topicId);
  return hlCapUses(topicId, caps, view.pluginCap, true) && hlCapUses(topicId, caps, view.cap, false);
}

function hlViewShown(id) {
  return S.route === id || (S.route === 'chat' && !!HL.topic &&
    (hlEffectiveMain() === id || (!!S.panel && ENGINE_PARTS.tabVisible('panel').includes(id))));
}
function hlPluginRouteSelect(route, context) {
  const pluginRoute = PLUG_ROUTES.get(route), registration = pluginRoute && PLUG_INDEX.get(pluginRoute.plugin);
  if (!registration) return;
  const nav = NAV.seq, live = function () { return NAV.seq === nav && S.route === route; };
  const selectContext = Object.assign({}, context, { live: live });
  return pdlPluginNeed(pluginRoute.plugin)?.then(function () {
    if (!live()) return;
    if (PLUG_INDEX.get(pluginRoute.plugin) === registration) registration.ui?.select?.(route, selectContext);
  });
}
function hlPluginSelect(id, context) {
  const view = VIEW_ENTRIES.get(id);
  if (!view?.plugin) return;
  const registration = PLUG_INDEX.get(view.plugin), topic = HL.topic;
  return pdlPluginNeed(view.plugin)?.then(function () {
    if (PLUG_INDEX.get(view.plugin) === registration && HL.topic === topic && hlViewShown(id)) registration.ui?.select?.(id, context);
  });
}
/* Per-plugin reactive version stores, message-level invalidation, topic queries, and topic tree indicators. */
const HL_MSG_PLUGIN_VER = new Map();
const HL_PLUGIN_TOPIC_WATCHERS = new Set();
const HL_TOPIC_QUERIES = new Map();
const HL_TOPIC_QUERY_RESERVED = new Set(['source', 'turn', 'preview', 'tab']);
const HL_TOPIC_INDICATORS = new Map();
const HL_INBOX_SOURCES = new Set();
const HL_INBOX_LISTENERS = new Set();
const HL_MESSAGE_PARTS = new Map();
let HL_RESOURCE_PROVIDER = null;
const HL_EXPORT_DESTINATIONS = new Map();
let hlPluginLastTopicId = '';
let HL_PLUGIN_MSG_EPOCH = 0;
function hlResourceProvider() {
  return HL_RESOURCE_PROVIDER && plugOn(HL_RESOURCE_PROVIDER.plugin) ? HL_RESOURCE_PROVIDER.provider : null;
}
function hlExportDestinations(topic) {
  const out = [];
  HL_EXPORT_DESTINATIONS.forEach(function (entry) {
    if (!plugOn(entry.plugin)) return;
    if (!entry.dest.available || entry.dest.available(topic)) out.push(entry.dest);
  });
  return out;
}
/* The view a running plugin declares for showing an operation result of some kind (its pdl `results`), and how.
   `localPage`: it only opens in the local console. */
function hlResultView(kind) {
  for (const pk of Object.keys(PDL_PLUGIN_FRAGS)) {
    const shows = plugOn(pk) && PDL_PLUGIN_FRAGS[pk].results?.[kind];
    if (shows && typeof shows.view === 'string') {
      return Object.assign({ view: shows.view, layout: shows.layout },
        typeof shows.icon === 'string' && shows.icon ? { icon: shows.icon } : {}, shows.localPage === true ? { localPage: true } : {});
    }
  }
  return null;
}
/* Show a result of some kind in a dialog of the view declared for it. `data.note` is said above it; the view calls
   `onExit` once what it shows is over. What was shown is returned (the dialog's `result`), or null when it cannot be. */
function hlOpenResult(kind, data, title, onExit) {
  const shows = hlResultView(kind);
  if (!shows || !data || (shows.localPage && !webLocalConsole())) return null;
  const shown = { kind: kind, data: data, title: title || data.title || '', onExit: onExit };
  dialog({ title: shown.title, layout: shows.layout, text: data.note || '', result: shown, body: { type: 'view', id: shows.view } });
  return shown;
}
function hlInboxSources() {
  return [...HL_INBOX_SOURCES].filter(entry => plugOn(entry.plugin)).map(entry => entry.source).sort((a, b) => a.order - b.order);
}
function hlInboxProjection(attentionOnly) {
  const groups = hlInboxSources().filter(source => !attentionOnly || source.attention).map(source => ({ source, items: source.items() }));
  const covered = new Set(groups.filter(g => g.source.attention).flatMap(g => g.items.filter(x => !x.readMessageId).map(x => x.messageId)));
  return groups.map(g => g.source.attention ? { ...g, items: g.items.filter(x => !x.readMessageId || !covered.has(x.readMessageId)) } : g);
}
function hlInboxNotify(sourceId, opts) {
  const o = opts || {};
  if (o.attention && typeof HL_ATTENTION_VER !== 'undefined') HL_ATTENTION_VER.touchAll();
  HL_INBOX_LISTENERS.forEach(function (entry) {
    if (entry.signal.aborted) return;
    try { entry.fn(sourceId, o); } catch (e) { console.error(e); }
  });
}
function hlAttentionItems() {
  if (typeof HL_ATTENTION_VER !== 'undefined') HL_ATTENTION_VER.get('any');
  return hlInboxProjection(true).flatMap(g => g.items);
}
function hlInboxSections() {
  return hlInboxProjection(false).map(({ source, items }) => ({ id: source.id, title: source.title(), project: source.project, items }));
}
function hlPartHandler(type) {
  const entry = type ? HL_MESSAGE_PARTS.get(type) : null;
  return entry && plugOn(entry.plugin) ? entry.handler : null;
}
function hlPartPrimary(message) {
  const part = message?.parts?.[0];
  return part ? (hlPartHandler(part.type)?.primary?.(message, part) || null) : null;
}
const HL_BUILTIN_PART_TYPES = new Set(['text', 'thinking', 'tool', 'reference', 'excerpt']);
function hlPartFallbackSaid(part) {
  if (typeof part.summary === 'string' && part.summary) return part.summary;
  if (part.answer) {
    const who = part.answer.by === 'owner' ? HL.owner.name : (hlMember(part.answer.by)?.name || part.answer.by || '');
    const picked = (part.answer.picked || []).map(function (id) {
      return (part.options || []).find(function (o) { return o.id === id; })?.label || id;
    }).filter(Boolean).join(tc('hl.common.sepList'));
    const detail = [picked, part.answer.text].filter(Boolean).join(tc('hl.common.colon'));
    return [who, detail].filter(Boolean).join(tc('hl.common.colon'));
  }
  return part.note || '';
}
function hlPartFallbackDetail(part) {
  const colon = tc('hl.common.colon');
  const lines = [];
  if (part.title) lines.push(part.title);
  if (part.body) lines.push(part.body);
  if (typeof part.text === 'string' && part.text && part.text !== part.title) lines.push(part.text);
  for (const item of part.items || []) {
    if (item.title) lines.push(item.title);
    for (const field of item.fields || []) {
      if (field.label || field.value) lines.push([field.label, field.value].filter(Boolean).join(colon));
    }
    if (item.code?.text) lines.push(item.code.text);
  }
  const said = hlPartFallbackSaid(part);
  if (said) lines.push(said);
  return lines.join('\n');
}
function hlPartInlines(message, parts, skipPrimaryFallback) {
  if (!Array.isArray(parts) || !parts.length) return [];
  const out = [];
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (!part || !part.type) continue;
    const handler = hlPartHandler(part.type);
    if (handler?.inline) {
      const model = handler.inline(message, part);
      if (model) out.push(model);
    } else if (!handler && !HL_BUILTIN_PART_TYPES.has(part.type) && !(skipPrimaryFallback && i === 0) && part.answer?.by !== 'auto' && (part.title || part.text)) {
      out.push({ kind: part.kind || part.type, title: part.title || part.text, said: hlPartFallbackSaid(part) });
    }
  }
  return out;
}
function hlPartTrajectory(message, part, key, skipPrimaryFallback) {
  if (!part || !part.type) return null;
  const handler = hlPartHandler(part.type);
  if (handler?.trajectory) return handler.trajectory(message, part, key) || null;
  if (!handler && !HL_BUILTIN_PART_TYPES.has(part.type) && !skipPrimaryFallback && (part.title || part.text)) {
    const said = hlPartFallbackSaid(part);
    return { key: key, kind: 'part', icon: 'info', title: part.title || part.text, sub: hlLine(said, 110), state: '', text: hlPartFallbackDetail(part) };
  }
  return null;
}
function hlPartNeedsOwner(message) {
  return (message?.parts || []).some(function (part) {
    return !!hlPartHandler(part?.type)?.needsOwner?.(message, part);
  });
}
function hlPartDeleteWarning(message) {
  for (const part of message?.parts || []) {
    const warn = hlPartHandler(part?.type)?.deleteWarning?.(message, part);
    if (warn) return warn;
  }
  return '';
}
function hlPartSearchText(part) {
  if (!part || !part.type) return [];
  const handler = hlPartHandler(part.type);
  if (handler?.searchText) return handler.searchText(part) || [];
  return [];
}
function hlPartAcceptUpdate(was, next) {
  const types = new Set();
  for (const p of was?.parts || []) if (p?.type) types.add(p.type);
  for (const p of next?.parts || []) if (p?.type) types.add(p.type);
  for (const type of types) {
    const handler = hlPartHandler(type);
    if (handler?.acceptUpdate && handler.acceptUpdate(was, next) === false) return false;
  }
  return true;
}
function hlPartFindMessage(mid) {
  if (!mid) return null;
  for (const entry of HL_MESSAGE_PARTS.values()) {
    if (!plugOn(entry.plugin)) continue;
    const found = entry.handler?.findMessage?.(mid);
    if (found) return found;
  }
  return null;
}
function hlTopicQueryHandler(param) {
  const entry = HL_TOPIC_QUERIES.get(param);
  return entry && plugOn(entry.plugin) ? entry.handler : null;
}
/* What plugins show behind a topic's title. A dot says that something goes on in it, and a folded branch sums these up.
   An icon says what kind of topic it is, which is only about that one. */
function hlTopicIndicators(own) {
  const shown = { dots: [], icons: [] };
  if (!own) return shown;
  HL_TOPIC_INDICATORS.forEach(function (spec, kind) {
    if (!plugOn(spec.plugin)) return;
    const count = own[kind];
    if (!(count > 0)) return;
    const tip = typeof spec.tip === 'function' ? spec.tip(count) : String(spec.tip || '');
    if (spec.icon) shown.icons.push({ icon: spec.icon, tip: tip });
    else shown.dots.push({ dot: spec.dot || 'run', tip: tip });
  });
  return shown;
}
function hlTopicIndicatorTips(state) {
  if (!state || !HL_TOPIC_INDICATORS.size) return [];
  const tips = [];
  HL_TOPIC_INDICATORS.forEach(function (spec, kind) {
    if (spec.icon || !plugOn(spec.plugin)) return;
    const count = state[kind];
    if (count > 0) {
      const text = typeof spec.tip === 'function' ? spec.tip(count) : String(spec.tip || '');
      if (text) tips.push(text);
    }
  });
  return tips;
}
function hlMsgPluginVer(topicId, mid) {
  return HL_PLUGIN_MSG_EPOCH + ':' + (HL_MSG_PLUGIN_VER.get(String(topicId || '') + '\u0000' + String(mid || '')) || 0);
}
function hlTouchMsgPlugin(topicId, mid) {
  if (!topicId || !mid) return;
  const k = String(topicId) + '\u0000' + String(mid);
  HL_MSG_PLUGIN_VER.set(k, (HL_MSG_PLUGIN_VER.get(k) || 0) + 1);
  if (HL.topic && HL.topic.id === topicId && typeof hlStreamMarkDirty === 'function') hlStreamMarkDirty();
}
function hlPluginTopicSnapshot() {
  const t = HL.topic;
  if (!t) return null;
  if (typeof READ_SCOPES !== 'undefined' && READ_SCOPES.length) {
    const id = t.id;
    return {
      get id() { return id; },
      get title() { return hlTopic(id)?.title || ''; },
      get archived() { return hlTopic(id)?.archivedAt != null; },
      get archivedAt() { return hlTopic(id)?.archivedAt ?? null; },
      get dir() { return hlTopic(id)?.dir || ''; },
      get path() { return hlTopic(id)?.path || ''; },
      get refs() { const info = hlTopic(id); return info?.refs ? info.refs.slice() : []; },
      get tags() { const info = hlTopic(id); return info?.tags ? info.tags.slice() : []; },
      get parentId() { return hlTopic(id)?.parentId ?? null; },
      get chatView() { HL_CHAT.get('chatView'); return t.chatView || ''; },
      get liveCount() { HL_CHAT.get('live'); return Object.keys(t.live || {}).length; },
      get unread() { HL_CHAT.get('unread'); return Array.isArray(t.unread) ? t.unread.slice() : []; },
    };
  }
  const info = hlTopic(t.id);
  return {
    id: t.id,
    title: info?.title || '',
    archived: info?.archivedAt != null,
    archivedAt: info?.archivedAt ?? null,
    dir: info?.dir || '',
    path: info?.path || '',
    refs: info?.refs ? info.refs.slice() : [],
    tags: info?.tags ? info.tags.slice() : [],
    parentId: info?.parentId ?? null,
    chatView: t.chatView || '',
    liveCount: Object.keys(t.live || {}).length,
    unread: Array.isArray(t.unread) ? t.unread.slice() : [],
  };
}
/* An enabled plug-in's companion module is trusted code, like its host entry point. It owns its bindings and their lifetime. */
function hlPluginBind(pk, registration, module) {
  const controller = new AbortController(), unbind = [], key = function (name) { return 'plugin:' + pk + '/' + name; };
  let ownDialog;
  const request = function (method, path, body, signal) {
    const sig = signal ? AbortSignal.any([controller.signal, signal]) : controller.signal;
    return hlFetch(method, path, body, sig);
  };
  const ns = PDL_PLUGIN_FRAGS[pk]?.ns || pk;
  const t = function (k) {
    const rest = Array.prototype.slice.call(arguments, 1);
    const pack = I18N[ns];
    const hit = pack && (i18nLeaf(pack[i18nLang()] || {}, k) ?? i18nLeaf(pack.zh || {}, k));
    return tc.apply(null, [hit != null ? ns + '.' + k : k].concat(rest));
  };
  const pluginVer = pdlKeyed('plugin:' + pk);
  const condVer = pdlKeyed('pluginCond:' + pk);
  const condFns = new Map(), condSnap = new Map();
  const syncConditions = function (only) {
    if (only) {
      if (condFns.has(only)) {
        let next = false;
        try { next = !!condFns.get(only)(); } catch (_) {}
        condSnap.set(only, next);
        condVer.touch(only);
      }
      return;
    }
    condFns.forEach(function (fn, id) {
      let next = false;
      try { next = !!fn(); } catch (_) {}
      if (!condSnap.has(id) || condSnap.get(id) !== next) {
        condSnap.set(id, next);
        condVer.touch(id);
      }
    });
  };
  const touchScope = function (scope) {
    if (scope === undefined) {
      pluginVer.touchAll();
      syncConditions();
      return;
    }
    if (Array.isArray(scope)) {
      for (const s of scope) if (s && typeof s === 'string') { pluginVer.touch(s); syncConditions(s); }
      return;
    }
    if (scope && typeof scope === 'string') { pluginVer.touch(scope); syncConditions(scope); }
  };
  /* A resource shared by the whole page (see hlResource). Ownership, listeners and holds are released when the
     plugin stops, so a replacement plugin in the same capability group can define the same name. `hold(viewId)` keeps
     it while that view is shown; a function `hold(scope => …)` says so itself. */
  const resource = function (name, spec) {
    const shared = hlResource(name, spec, pk);
    const track = function (off) {
      if (controller.signal.aborted) { off(); return off; }
      controller.signal.addEventListener('abort', off, { once: true });
      return off;
    };
    if (spec) track(function () { shared.release(pk); });
    const none = function () {};
    return Object.assign(Object.create(shared), {
      on: function (fn) { return controller.signal.aborted ? none : track(shared.on(fn)); },
      hold: function (inUse) {
        if (controller.signal.aborted) return none;
        const test = typeof inUse === 'function' ? inUse : function () { return hlViewShown(inUse); };
        return track(shared.hold(test));
      },
    });
  };
  const uiApi = {
    key: key, revision: registration.revision, signal: controller.signal, request: request, shown: hlViewShown, io: hlIoOn, resource: resource,
    emit: function (name, data) { if (!controller.signal.aborted && typeof ioSend === 'function') ioSend(name, data); },
    t: t, tText: tcText, tc: function () { return tc.apply(null, arguments); }, lang: function () { return S.lang; },
    render: function (scope) {
      if (controller.signal.aborted) return;
      touchScope(scope);
      render(true);
    },
    drawSoon: function (scope) {
      if (controller.signal.aborted) return;
      touchScope(scope);
      if (typeof hlDrawSoon === 'function') hlDrawSoon(); else render(true);
    },
    touchMessage: function (topicId, mid, draw) {
      if (controller.signal.aborted) return;
      hlTouchMsgPlugin(topicId, mid);
      if (draw !== false) {
        if (typeof hlDrawSoon === 'function') hlDrawSoon(); else render(true);
      }
    },
    toast: function (message, opts) { if (!controller.signal.aborted && typeof toast === 'function') toast(message, opts); },
    val: function (id, raw) { return typeof val === 'function' ? val(id, raw) : ''; },
    dialogState: function () { return S.dialog || null; },
    closeDialog: function () { if (S.dialog) { S.dialog = null; render(true); } },
    syncDialog: function () { if (typeof dlgSync === 'function') dlgSync(); },
    dialogField: function (id) { return typeof dlgFieldById === 'function' ? dlgFieldById(id) : null; },
    popOpen: function (id) { if (!controller.signal.aborted && id) { S.popOn[id] = true; render(true); } },
    popIsOpen: function (id) { return !!(id && S.popOn?.[id]); },
    closePop: function (id, force) {
      if (typeof popClose === 'function') popClose(id, force);
      else if (id && S.popOn) delete S.popOn[id];
    },
    clearPop: function (id) { if (id && S.popOn) delete S.popOn[id]; },
    openMenu: function (items, anchorEl) {
      if (controller.signal.aborted) return;
      S.menu = { items: items };
      if (typeof menuAnchor === 'function') menuAnchor(anchorEl);
      render(true);
    },
    escapeHtml: function (s) { return typeof h === 'function' ? h(s) : String(s ?? ''); },
    markdown: function (text) { return text && typeof mdHtml === 'function' ? mdHtml(text) : ''; },
    actionArgs: function (el) { return typeof actionArgs === 'function' ? actionArgs(el) : {}; },
    eventsConnected: function () { return HL_EVENTS.connected(); },
    readMessage: function (topicId, mid) { if (!controller.signal.aborted) return hlReadMessage(topicId, mid); },
    deleteMessage: function (mid) { if (!controller.signal.aborted) return A.hlMsgDelete({ mid: mid }); },
    inboxSections: hlInboxSections,
    beforeRender: function (fn) {
      beforeRender(fn);
      unbind.push(function () {
        const at = RENDER_BEFORE.indexOf(fn);
        if (at >= 0) RENDER_BEFORE.splice(at, 1);
      });
    },
    /* The composer's drafts of every topic: listed with what this page is still editing, sent or cleared as the
       composer would. Listen to the `drafts` resource to hear when they change. */
    drafts: {
      entries: function () { return hlDraftEntries(); },
      send: function (topicId, source, text, edited) { return hlSendDraftSnapshot(topicId, source, text, edited); },
      clear: function (topicId) { return hlDraftClearNow(topicId); },
    },
    attachmentsInText: function (files, text) { return hlAttachmentsInText(files, text); },
    topicMessage: function (mid) { return (HL.topic?.messages && HL.topic.messages.find(function (m) { return m.id === mid; })) || null; },
    updateTopicMessage: function (msg, shouldAccept) {
      const t = HL.topic;
      if (!t || !Array.isArray(t.messages) || !msg || t.id !== msg.topicId) return false;
      const at = t.messages.findIndex(function (x) { return x.id === msg.id; });
      if (at < 0) return false;
      const was = t.messages[at];
      if (typeof shouldAccept === 'function' && !shouldAccept(was, msg)) return false;
      t.messages[at] = Object.assign({}, was, msg);
      if (typeof hlStreamMarkDirty === 'function') hlStreamMarkDirty();
      if (typeof hlStreamTouch === 'function') hlStreamTouch(msg.id);
      return true;
    },
    formatTime: function (at) { return typeof hlMsgTime === 'function' ? hlMsgTime(at) : new Date(at).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' }); },
    formatHm: function (at) { return typeof hm === 'function' ? hm(at) : ''; },
    formatDuration: function (sec) { return typeof durText === 'function' ? durText(sec) : String(sec ?? ''); },
    line: function (text, max) { return typeof hlLine === 'function' ? hlLine(text, max) : String(text ?? ''); },
    store: {
      get: function (k, fallback) { return typeof store !== 'undefined' && store?.get ? store.get(k, fallback) : fallback; },
      set: function (k, value) { if (typeof store !== 'undefined' && store?.set) store.set(k, value); },
    },
    search: {
      value: function (searchKey, opts) { return typeof labelSearchValue === 'function' ? labelSearchValue(searchKey, opts) : { q: '', conds: [] }; },
      clear: function (searchKey) { if (typeof labelSearchClear === 'function') labelSearchClear(searchKey); },
      pick: function (args) { if (typeof A.labelSearchPick === 'function') A.labelSearchPick(args); },
    },
    rowOpen: function (listId, rowKey) { return typeof rowOpen === 'function' && rowOpen(listId, rowKey); },
    openRow: function (listId, rowKey) { if (typeof FOLD_ROW === 'string') S.folds[FOLD_ROW + listId] = rowKey; },
    vm: function (name) { return typeof vmRead === 'function' ? vmRead.apply(null, arguments) : undefined; },
    hasAction: function (name) { return typeof A[name] === 'function'; },
    pluginState: function (topicId) { return (S.plug[pk] ||= Object.create(null))[topicId] ||= Object.create(null); },
    /* The plugin's declared reads. `input` is what their `@name` parameters are taken from: each value is read and kept by itself. */
    pluginData: function (spec, input) { return typeof VM.plugin === 'function' ? VM.plugin(pk, spec, input) : {}; },
    pluginWrite: function (op, body) { return plugWrite(pk, op, body); },
    pluginEnabled: function (name) { return typeof plugOn === 'function' && plugOn(name); },
    isLocalConsole: function () { return typeof webLocalConsole === 'function' && webLocalConsole(); },
    resultView: function (kind) { return hlResultView(kind); },
    openResult: function (kind, data, title, onExit) {
      if (controller.signal.aborted) return null;
      const shown = hlOpenResult(kind, data, title, onExit);
      if (shown) ownDialog = S.dialog;
      return shown;
    },
    isBooting: function () { return typeof START_BOOT !== 'undefined' && !!START_BOOT; },
    topic: hlPluginTopicSnapshot,
    topicById: function (id) { return id ? (hlTopic(id) || null) : null; },
    topics: function () {
      if (typeof HL_TOPIC_VER !== 'undefined') HL_TOPIC_VER.struct();
      return HL.topics instanceof Map ? Array.from(HL.topics.keys(), function (id) { return hlTopic(id); }).filter(Boolean) : Array.isArray(HL.topics) ? HL.topics.slice() : [];
    },
    topicPath: function (id) { return typeof hlTopicPath === 'function' ? hlTopicPath(id) : []; },
    topicRef: function (id) { return typeof hlTopicRef === 'function' ? hlTopicRef(id) : null; },
    topicTitle: function (id) { return typeof HL_TOPIC_LABEL !== 'undefined' && HL_TOPIC_LABEL?.title ? HL_TOPIC_LABEL.title(id) : undefined; },
    topicCatalog: function () { return typeof hlTopicCatalog === 'function' ? hlTopicCatalog() : []; },
    hasTopicCatalog: function () { return typeof HL_TOPIC_CATALOG !== 'undefined' && !!HL_TOPIC_CATALOG; },
    readTopicCatalog: function () { return typeof hlTopicCatalogRead === 'function' ? hlTopicCatalogRead() : Promise.resolve(); },
    topicViewSpec: function (topicId) { return typeof hlTopicViewSpec === 'function' ? hlTopicViewSpec(topicId) : null; },
    /* Why an operation cannot be done on a topic now ('' when it can), and whether this host's own work can be put in it. */
    cant: hlCant,
    hostsWork: hlHostsWork,
    away: webAway,
    /* The address of a topic or of a message in it, what any address leads to, and how same-origin API paths are built. */
    topicAddress: webAddress,
    readAddress: webReadAddress,
    apiPath: webApiPath,
    recipients: function (id) { return hlRecipients(id); },
    topicWorksHere: function (topicId, member) { return typeof hlWorksHere === 'function' ? hlWorksHere(topicId)(member) : true; },
    member: function (id) { return id ? (hlMember(id) || null) : null; },
    members: function () { return Array.isArray(HL.members) ? HL.members.slice() : []; },
    identity: function (id) { return typeof hlIdentity === 'function' ? hlIdentity(id) : null; },
    memberLabel: function (id) { return typeof memberLabel === 'function' ? memberLabel(id) : String(id ?? ''); },
    owner: function () { return HL.owner || null; },
    route: function () {
      if (typeof READ_SCOPES !== 'undefined' && READ_SCOPES.length) {
        return {
          get route() { return S.route; },
          get tab() { return S.panel || null; },
          get topicId() { return plugTopicId() || null; },
          get param() { return S.param ?? null; },
          get navSeq() { return typeof NAV !== 'undefined' ? NAV.seq : 0; },
          get panelWide() { return !!S.panelWide; },
        };
      }
      return {
        route: S.route, tab: S.panel || null, topicId: plugTopicId() || null,
        param: S.param ?? null, navSeq: typeof NAV !== 'undefined' ? NAV.seq : 0, panelWide: !!S.panelWide,
      };
    },
    setPanelWide: function (on) { S.panelWide = !!on; },
    go: function (address, after) {
      if (controller.signal.aborted) return;
      if (after) { if (typeof hlOpen === 'function') return hlOpen(address, after); }
      else if (typeof A.hlGo === 'function') return A.hlGo({ a: address });
      else if (typeof hlOpen === 'function') return hlOpen(address);
    },
    open: function (page, args) { if (!controller.signal.aborted) go(page, args || {}); },
    openTopic: function (id, opts) { if (!controller.signal.aborted && typeof A.hlTopic === 'function') return A.hlTopic(Object.assign({ id: id }, opts)); },
    openMainView: function (topicId, viewId) { if (!controller.signal.aborted && typeof hlMainOpen === 'function') return hlMainOpen(topicId, viewId, { remember: false }); },
    effectiveMain: function (topicId) { return typeof hlEffectiveMain === 'function' ? hlEffectiveMain(topicId) : ''; },
    viewVisible: function (id, region, topicId) { return typeof hlView === 'function' && hlView(id, region, topicId); },
    openWorkbench: function (url, title, frame) { if (!controller.signal.aborted && typeof hlWorkbenchShow === 'function') return hlWorkbenchShow(url, title, frame); },
    openWebLink: function (url) { if (!controller.signal.aborted && typeof hlOpenWebLink === 'function') return hlOpenWebLink(url); },
    parseFileMount: webFileMount,
    parsePreviewAddress: webPreviewAddress,
    desktopBrowser: function () { return typeof webDesktop === 'function' ? (webDesktop()?.browser || null) : null; },
    openUrl: function (url) { if (!controller.signal.aborted && typeof A.openUrl === 'function') return A.openUrl({ url: url }); },
    openFile: function (path, opts) { if (!controller.signal.aborted) return hlResourceProvider()?.openFile?.(Object.assign({ p: path }, opts)); },
    fileModel: function (path, topicId) { return hlResourceProvider()?.fileModel?.(path, topicId) || null; },
    readFile: function (path, force) { if (!controller.signal.aborted) return hlResourceProvider()?.readFile?.(path, force); },
    registerTempView: function (spec) { if (controller.signal.aborted) return null; return registerView(Object.assign({}, spec, { plugin: pk, temporary: true })); },
    setViewBadge: function (id, fn) {
      if (controller.signal.aborted) return;
      const v = VIEW_ENTRIES.get(id);
      if (!v || v.plugin !== pk) return;
      v.badge = typeof fn === 'function' ? fn : undefined;
      if (typeof VIEW_ENTRIES_VER !== 'undefined') VIEW_ENTRIES_VER.touch(id);
      unbind.push(function () {
        if (VIEW_ENTRIES.get(id) === v && v.badge === fn) v.badge = undefined;
      });
    },
    hasView: function (id) { return VIEW_ENTRIES.has(id); },
    getView: function (id) { return VIEW_ENTRIES.get(id) || null; },
    deleteView: function (id) { const v = VIEW_ENTRIES.get(id); if (v && v.plugin === pk) VIEW_ENTRIES.delete(id); },
    viewOpen: function (id) { return typeof hlViewOpen === 'function' && hlViewOpen(id); },
    panel: {
      openTab: function (id, opts) { if (!controller.signal.aborted && typeof ENGINE_PARTS.openTab === 'function') ENGINE_PARTS.openTab('panel', id, opts); },
      closeTab: function (id) { if (!controller.signal.aborted && typeof rtClose === 'function') rtClose('panel', id); },
      ensureTab: function (id) { if (!controller.signal.aborted && typeof rtEnsure === 'function') rtEnsure('panel', id); },
      showTab: function (id) { if (!controller.signal.aborted && typeof rtShow === 'function') rtShow('panel', id); },
      tabs: function () { return typeof rtKeys === 'function' ? rtKeys('panel') : []; },
      active: function () { return typeof navTabCur === 'function' ? navTabCur('panel') : null; },
      isOpen: function () { return typeof navTabs === 'function' && !!navTabs('panel').open; },
      setOpen: function (open) { if (!controller.signal.aborted && typeof navTabs === 'function') navTabs('panel').open = !!open; },
    },
    tree: {
      onFold: function (treeId, fn) {
        if (controller.signal.aborted || typeof onTreeFold !== 'function') return function () {};
        const off = onTreeFold(treeId, fn);
        unbind.push(off);
        return off;
      },
      folds: function (treeId) { return (S.folds ||= {})['tree:' + treeId] || null; },
      ensureFolds: function (treeId) { return typeof foldTreeEnsure === 'function' ? foldTreeEnsure(treeId) : ((S.folds ||= {})['tree:' + treeId] ||= {}); },
      loaded: function (treeId) { return (S.treeLoaded ||= {})[treeId] || null; },
      reset: function (treeId) { (S.folds ||= {})['tree:' + treeId] = {}; (S.treeLoaded ||= {})[treeId] = {}; },
    },
    inlineEditOpen: function (editKey) { if (!controller.signal.aborted && typeof inlineEditOpen === 'function') inlineEditOpen(editKey); },
    copyText: function (text, el) { if (!controller.signal.aborted && typeof copyText === 'function') return copyText(text, el); },
    focusField: function (id) { if (!controller.signal.aborted && typeof focusField === 'function') focusField(id); },
    openTopicSettings: function (args) { if (!controller.signal.aborted && typeof A.hlTopicSet === 'function') return A.hlTopicSet(args || {}); },
    formatSize: function (n) { return typeof hlSize === 'function' ? hlSize(n) : String(n ?? ''); },
    topicIdAtPath: function (path) { return typeof hlTopicIdAtPath === 'function' ? hlTopicIdAtPath(path) : undefined; },
    frameVisible: function (frame) { return typeof hlFrameVisible === 'function' && hlFrameVisible(frame); },
    syncDocuments: function () { if (!controller.signal.aborted && typeof hlDocumentSync === 'function') hlDocumentSync(); },
    scheduleSelection: function () { if (!controller.signal.aborted && typeof hlSelectionSchedule === 'function') hlSelectionSchedule(); },
    moveDocumentDrafts: function (change) { if (typeof documentDraftStore === 'function') documentDraftStore(window).move(change); },
    dialogError: function (message) { if (!controller.signal.aborted && typeof dlgError === 'function') dlgError(message); },
    composeQuote: function (ref) { if (!controller.signal.aborted && typeof A.composeQuote === 'function') return A.composeQuote(ref); },
    pickDirectory: function (title, cb) { if (!controller.signal.aborted && typeof hlDirPick === 'function') return hlDirPick(title, cb); },
    icon: function (name, size) { return icon(name, size); },
    keyed: function (name) { return pdlKeyed('plugin:' + pk + ':' + String(name || 'item')); },
    keyedList: function (keys, read) { return pdlKeyedList(keys, read); },
    took: function (ms) { return typeof hlTook === 'function' ? hlTook(ms) : String(ms ?? ''); },
    topicStatus: function (topicId) {
      if (!topicId || typeof HL_NAV === 'undefined' || !HL_NAV?.state || typeof hlNavPath !== 'function') return {};
      if (typeof HL_NAV_ROW !== 'undefined') HL_NAV_ROW.get(topicId);
      return Object.assign({}, HL_NAV.state.own(hlNavPath(topicId)));
    },
    isMessageDeleted: function (mid) {
      if (mid && typeof HL_DELETED_VER !== 'undefined') HL_DELETED_VER.get(mid);
      return !!(mid && typeof HL_DELETED !== 'undefined' && HL_DELETED.has(mid));
    },
    registerTick: function (kind, fn, opts) {
      if (controller.signal.aborted || typeof kind !== 'string' || !kind || typeof fn !== 'function') return function () {};
      const name = key(kind);
      if (typeof TICK_TEXT !== 'undefined') TICK_TEXT[name] = fn;
      if (opts?.slow && typeof TICK_SLOW !== 'undefined') TICK_SLOW.add(name);
      const release = function () {
        if (typeof TICK_TEXT !== 'undefined' && TICK_TEXT[name] === fn) delete TICK_TEXT[name];
        if (typeof TICK_SLOW !== 'undefined') TICK_SLOW.delete(name);
      };
      unbind.push(release);
      return release;
    },
    openExecution: function () {
      if (controller.signal.aborted) return;
      if (typeof HU !== 'undefined' && HU.runSessionKey) { HU.runSessionKey = ''; HU.runSessionTopic = ''; }
      if (typeof hlRunShow === 'function') hlRunShow();
    },
    highlightRow: function (viewId, rowKey) {
      if (controller.signal.aborted || !viewId || !rowKey) return false;
      if (typeof hlWorkbenchSourceRegion !== 'function' || typeof hlWorkbenchSourceItem !== 'function') return false;
      const region = hlWorkbenchSourceRegion(viewId);
      const row = region && hlWorkbenchSourceItem(region, 'data-row-key', rowKey);
      if (!row) return false;
      row.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
      row.classList.remove('is-hi');
      void row.offsetWidth;
      row.classList.add('is-hi');
      return true;
    },
    config: {
      group: function (scope) { return typeof hlConfigGroup === 'function' ? hlConfigGroup(scope) : null; },
      field: function (scope, fieldKey) { return typeof hlConfigField === 'function' ? hlConfigField(scope, fieldKey) : null; },
      refresh: function () { return typeof hlConfigRefresh === 'function' ? hlConfigRefresh() : null; },
      model: function (spec) { return typeof cfModel === 'function' ? cfModel(spec) : null; },
      values: function (form) { return typeof cfValues === 'function' ? cfValues(form) : {}; },
      resetPrefix: function (prefix) { if (typeof cfResetPrefix === 'function') cfResetPrefix(prefix); },
      runAction: function (action, after, show) { return typeof hlRunAction === 'function' ? hlRunAction(action, after, show, uiApi.save) : undefined; },
      modelInstallDialog: function (show, spec) { return typeof modelInstallDialog === 'function' ? modelInstallDialog(show, spec) : undefined; },
    },
    documents: {
      listen: function (event, fn, sig) {
        if (typeof hlDocumentListen !== 'function') return;
        const combined = sig ? AbortSignal.any([controller.signal, sig]) : controller.signal;
        return hlDocumentListen(event, fn, combined);
      },
      openSource: function (topicId, source, opts) {
        if (typeof hlOpenSelectionSource !== 'function') return;
        const local = source.resource && S.route === 'chat' && !hlResourceKindFor(source.resource)?.plugin;
        return hlOpenSelectionSource(local && HL.topic ? HL.topic.id : topicId, source, { ...opts, sourceTopicId: topicId });
      },
      location: function (locator) { return typeof hlSelectionLocation === 'function' ? hlSelectionLocation(locator) : ''; },
      runAddress: function (topicId, turn) { return typeof hlDocumentRunAddress === 'function' ? hlDocumentRunAddress(topicId, turn) : ''; },
    },
    html: {
      section: function (title, actions, opts) { return typeof lrSection === 'function' ? lrSection(title, actions, opts) : ''; },
      list: function (id, rows, opts) { return typeof lrList === 'function' ? lrList(id, rows, opts) : ''; },
      argAttrs: function (args) { return typeof argAttrs === 'function' ? argAttrs(args) : ''; },
    },
    registerTerminal: function (impl) {
      if (controller.signal.aborted) return function () {};
      const before = PLATFORM.terminal;
      PLATFORM.terminal = impl;
      let released = false;
      const release = function () {
        if (released) return;
        released = true;
        if (PLATFORM.terminal === impl) PLATFORM.terminal = before;
      };
      unbind.push(release);
      return release;
    },
    registerTopicQuery: function (param, handler) {
      if (controller.signal.aborted) return function () {};
      if (typeof param !== 'string' || !/^[a-zA-Z][\w-]*$/.test(param) || HL_TOPIC_QUERY_RESERVED.has(param)) {
        throw new Error('Reserved or invalid topic query param: ' + param);
      }
      if (HL_TOPIC_QUERIES.has(param)) throw new Error('Topic query param already registered: ' + param);
      if (typeof handler !== 'function') throw new Error('Topic query handler must be a function');
      const entry = { plugin: pk, handler: handler };
      HL_TOPIC_QUERIES.set(param, entry);
      const release = function () { if (HL_TOPIC_QUERIES.get(param) === entry) HL_TOPIC_QUERIES.delete(param); };
      unbind.push(release);
      return release;
    },
    registerTopicIndicator: function (kind, spec) {
      if (controller.signal.aborted) return function () {};
      if (typeof kind !== 'string' || !kind) throw new Error('Topic indicator kind is required');
      if (HL_TOPIC_INDICATORS.has(kind)) throw new Error('Topic indicator already registered: ' + kind);
      const entry = { plugin: pk, icon: spec?.icon, dot: spec?.dot, tip: spec?.tip };
      HL_TOPIC_INDICATORS.set(kind, entry);
      if (typeof HL_NAV_ROW !== 'undefined') HL_NAV_ROW.touchAll();
      render(true);
      const release = function () {
        if (HL_TOPIC_INDICATORS.get(kind) === entry) {
          HL_TOPIC_INDICATORS.delete(kind);
          if (typeof HL_NAV_ROW !== 'undefined') HL_NAV_ROW.touchAll();
          render(true);
        }
      };
      unbind.push(release);
      return release;
    },
    /* 弹窗确定时要等的事：原样交回，由引擎 dialogSubmit 留着弹窗、确定按钮转着等，成功就关、失败显示原因；插件已经卸下的不再等 */
    save: function (promise) {
      if (controller.signal.aborted) {
        if (promise && typeof promise.catch === 'function') promise.catch(function () {});
        return false;
      }
      return promise && typeof promise.then === 'function' ? promise : false;
    },
    onTopicChange: function (fn) {
      if (typeof fn !== 'function' || controller.signal.aborted) return function () {};
      const entry = { fn: fn, signal: controller.signal };
      HL_PLUGIN_TOPIC_WATCHERS.add(entry);
      const release = function () { HL_PLUGIN_TOPIC_WATCHERS.delete(entry); };
      unbind.push(release);
      return release;
    },
    pickFileSources: function (options) { return hlPickFileSources(options, controller.signal); },
    refreshDraftPreview: hlPaintActiveDraft,
    addDraftAttachment(input, attachment) {
      const topic = hlComposerDraft();
      if (topic && hlIsComposer(input)) hlAddDraftAttachment(topic, input, attachment);
    },
    registerSpans(provider) {
      if (ENGINE_PARTS.spans) throw new Error('A span provider is already registered');
      ENGINE_PARTS.spans = provider;
      const release = function () { if (ENGINE_PARTS.spans === provider) delete ENGINE_PARTS.spans; };
      unbind.push(release);
      return release;
    },
    registerMeasurements(observers) {
      if (ENGINE_PARTS.measurements) throw new Error('A measurement provider is already registered');
      ENGINE_PARTS.measurements = observers;
      const release = function () { if (ENGINE_PARTS.measurements === observers) delete ENGINE_PARTS.measurements; };
      unbind.push(release);
      return release;
    },
    registerMemberCredentials(provider) {
      if (ENGINE_PARTS.memberCredentials) throw new Error('A member credentials provider is already registered');
      ENGINE_PARTS.memberCredentials = provider;
      unbind.push(() => { delete ENGINE_PARTS.memberCredentials; });
    },
    onInboxSourceChange: function (fn) {
      if (typeof fn !== 'function' || controller.signal.aborted) return function () {};
      const entry = { fn: fn, signal: controller.signal };
      HL_INBOX_LISTENERS.add(entry);
      const release = function () { HL_INBOX_LISTENERS.delete(entry); };
      unbind.push(release);
      return release;
    },
    registerInboxSource: function (source) {
      if (controller.signal.aborted) return Object.assign(function () {}, { touch: function () {} });
      if (!source?.id || !Number.isFinite(source.order) || typeof source.title !== 'function' || typeof source.items !== 'function' || typeof source.project !== 'function') {
        throw new Error('Inbox source must provide id, order, title(), items() and project()');
      }
      const entry = { plugin: pk, source: source };
      HL_INBOX_SOURCES.add(entry);
      hlInboxNotify(source.id, { attention: !!source.attention });
      if (typeof hlStreamMarkDirty === 'function') hlStreamMarkDirty();
      const release = function () {
        if (!HL_INBOX_SOURCES.delete(entry)) return;
        hlInboxNotify(source.id, { attention: !!source.attention });
        if (typeof hlStreamMarkDirty === 'function') hlStreamMarkDirty();
      };
      release.touch = function (opts) {
        if (controller.signal.aborted || !HL_INBOX_SOURCES.has(entry)) return;
        hlInboxNotify(source.id, Object.assign({ attention: !!source.attention }, opts || {}));
      };
      unbind.push(release);
      return release;
    },
    registerMessagePart: function (type, handler) {
      if (controller.signal.aborted) return function () {};
      if (typeof type !== 'string' || !type) throw new Error('Message part type is required');
      if (HL_MESSAGE_PARTS.has(type)) throw new Error('Message part handler already registered: ' + type);
      if (!handler || typeof handler !== 'object') throw new Error('Message part handler must be an object');
      const entry = { plugin: pk, handler: handler };
      HL_MESSAGE_PARTS.set(type, entry);
      HL_PLUGIN_MSG_EPOCH++;
      if (typeof hlStreamMarkDirty === 'function') hlStreamMarkDirty();
      const release = function () {
        if (HL_MESSAGE_PARTS.get(type) !== entry) return;
        HL_MESSAGE_PARTS.delete(type);
        HL_PLUGIN_MSG_EPOCH++;
        if (typeof hlStreamMarkDirty === 'function') hlStreamMarkDirty();
      };
      unbind.push(release);
      return release;
    },
    registerResourceProvider: function (provider) {
      if (controller.signal.aborted) return function () {};
      if (HL_RESOURCE_PROVIDER) throw new Error('A resource provider is already registered');
      if (!provider || typeof provider !== 'object') throw new Error('Resource provider must be an object');
      const entry = { plugin: pk, provider: provider };
      HL_RESOURCE_PROVIDER = entry;
      if (typeof hlDocumentSync === 'function') hlDocumentSync();
      if (typeof hlSelectionSchedule === 'function') hlSelectionSchedule();
      const release = function () {
        if (HL_RESOURCE_PROVIDER !== entry) return;
        HL_RESOURCE_PROVIDER = null;
        if (typeof hlDocumentSync === 'function') hlDocumentSync();
        if (typeof hlSelectionSchedule === 'function') hlSelectionSchedule();
      };
      unbind.push(release);
      return release;
    },
    registerResourceKind: function (kind, spec) {
      if (controller.signal.aborted) return function () {};
      if (typeof kind !== 'string' || !/^[a-z][a-z0-9_-]*$/.test(kind)) {
        throw new Error('Resource kind must be a lowercase identifier');
      }
      if (Object.hasOwn(MD_BUILTIN_RESOURCE_KINDS, kind)) {
        throw new Error('Cannot override built-in resource kind: ' + kind);
      }
      if (!spec || typeof spec.open !== 'function') {
        throw new Error('Resource kind registration must provide open()');
      }
      let byPlugin = HL_RESOURCE_OPENERS.get(kind);
      if (byPlugin?.has(pk)) throw new Error('Resource kind already registered by plugin: ' + kind);
      const entry = {
        plugin: pk,
        owner: spec.owner === 'active' ? 'active' : 'topic',
        lineSuffix: !!spec.lineSuffix,
        singleSegment: !!spec.singleSegment,
        label: spec.label === 'address' ? 'address' : 'path',
        open: spec.open,
      };
      if (!byPlugin) { byPlugin = new Map(); HL_RESOURCE_OPENERS.set(kind, byPlugin); }
      byPlugin.set(pk, entry);
      if (typeof hlSyncResourceKinds === 'function') hlSyncResourceKinds();
      HL_PLUGIN_MSG_EPOCH++;
      if (typeof hlStreamMarkDirty === 'function') hlStreamMarkDirty();
      const release = function () {
        const current = HL_RESOURCE_OPENERS.get(kind);
        if (current?.get(pk) !== entry) return;
        current.delete(pk);
        if (!current.size) HL_RESOURCE_OPENERS.delete(kind);
        if (typeof hlSyncResourceKinds === 'function') hlSyncResourceKinds();
        HL_PLUGIN_MSG_EPOCH++;
        if (typeof hlStreamMarkDirty === 'function') hlStreamMarkDirty();
      };
      unbind.push(release);
      return release;
    },
    registerExportDestination: function (dest) {
      if (controller.signal.aborted) return function () {};
      if (!dest || typeof dest.id !== 'string' || !dest.id || typeof dest.write !== 'function') {
        throw new Error('Export destination must provide id and write()');
      }
      if (HL_EXPORT_DESTINATIONS.has(dest.id)) throw new Error('Export destination already registered: ' + dest.id);
      const entry = { plugin: pk, dest: dest };
      HL_EXPORT_DESTINATIONS.set(dest.id, entry);
      const release = function () { if (HL_EXPORT_DESTINATIONS.get(dest.id) === entry) HL_EXPORT_DESTINATIONS.delete(dest.id); };
      unbind.push(release);
      return release;
    },
    fail: function (error) { if (!controller.signal.aborted) hlFail(error); },
    dialog: function (spec) {
      if (controller.signal.aborted) return;
      const lifetime = new AbortController(), openedSpec = Object.defineProperties({}, Object.getOwnPropertyDescriptors(spec));
      openedSpec.signal = AbortSignal.any([controller.signal, lifetime.signal]);
      dialog(openedSpec);
      const opened = ownDialog = S.dialog;
      return function dismiss() {
        lifetime.abort();
        if (S.dialog === opened) { S.dialog = null; render(true); }
      };
    }
  };
  uiApi.sourceChoices = function (spec) { return hlSourceChoiceView(uiApi, spec); };
  const ui = module.default(uiApi);
  registration.ui = ui;
  HL_PLUGIN_MSG_EPOCH++;
  if (typeof hlStreamMarkDirty === 'function') hlStreamMarkDirty();
  Object.entries(ui.models || {}).forEach(function ([id, fn]) {
    const name = key(id);
    VM[name] = function () {
      pluginVer.get(id);
      return fn.apply(this, arguments);
    };
    unbind.push(function () { delete VM[name]; });
  });
  Object.entries(ui.conditions || {}).forEach(function ([id, fn]) {
    const name = key(id);
    condFns.set(id, fn);
    WHEN[name] = function () {
      condVer.get(id);
      const val = !!fn.apply(this, arguments);
      condSnap.set(id, val);
      return val;
    };
    unbind.push(function () { condFns.delete(id); condSnap.delete(id); delete WHEN[name]; });
  });
  [[A, ui.actions], [INPUTS, ui.inputs], [CHANGES, ui.changes]].forEach(function ([target, bindings]) {
    Object.entries(bindings || {}).forEach(function ([id, fn]) {
      const name = key(id);
      target[name] = fn;
      unbind.push(function () { delete target[name]; });
    });
  });
  registration.events = Object.entries(ui.events || {}).map(function ([event, fn]) {
    const listener = function (e) { fn(e.data !== undefined ? JSON.parse(e.data) : undefined); };
    HL_EVENTS.addEventListener(event, listener);
    return [event, listener];
  });
  registration.dispose = function () {
    controller.abort();
    for (const [event, listener] of registration.events) HL_EVENTS.removeEventListener(event, listener);
    ui.dispose?.();
    unbind.forEach(function (release) { release(); });
    if (ownDialog && S.dialog === ownDialog) S.dialog = null;
  };
  return ui;
}
async function hlMountPlugin(pk, source) {
  const registration = PLUG_INDEX.get(pk);
  const url = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
  const module = await import(url).finally(function () { URL.revokeObjectURL(url); });
  if (PLUG_INDEX.get(pk) === registration) hlPluginBind(pk, registration, module);
}
ENGINE_PARTS.pluginMount = hlMountPlugin;
onRender(function () {
  const nextTopicId = plugTopicId();
  if (nextTopicId !== hlPluginLastTopicId) {
    const prevTopicId = hlPluginLastTopicId;
    hlPluginLastTopicId = nextTopicId;
    HL_PLUGIN_TOPIC_WATCHERS.forEach(function (entry) {
      if (!entry.signal.aborted) {
        try { entry.fn(nextTopicId || null, prevTopicId || null); } catch (e) { console.error(e); }
      }
    });
  }
  PLUG_INDEX.forEach(function (registration) { registration.ui?.update?.(); });
});

function hlPluginDraftPreview(input) {
  for (const registration of PLUG_INDEX.values()) {
    const text = registration.ui?.draftPreview?.(input);
    if (typeof text === 'string' && text) return text;
  }
  return '';
}

function plugTopicId() { return S.route === 'chat' ? HL.topic?.id || '' : ''; }
function plugState(pk, topicId) { return S.plug[pk]?.[topicId] || {}; }
function plugField(object, field) {
  return field.split('.').reduce(function (value, key) { return value != null && Object.hasOwn(Object(value), key) ? value[key] : undefined; }, object);
}
function plugHost(source, input) {
  const [name, ...path] = source.split('.');
  const root = Object.hasOwn(PLUG_HOST, name) && vmRead(PLUG_HOST[name]);
  return path.reduce(function (value, key) {
    const field = key[0] === '@' ? plugField(input, key.slice(1)) : key;
    return value != null && field != null && Object.hasOwn(Object(value), field) ? value[field] : undefined;
  }, root);
}
function plugValue(v, state, input) {
  if (typeof v !== 'string') return v;
  if (v === 'host.origin') return location.origin;
  if (v.startsWith('host:')) return plugHost(v.slice(5), input);
  if (v.startsWith('state.')) return plugField(state, v.slice(6));
  if (v[0] === '@') return plugField(input, v.slice(1));
  return v;
}
function plugParams(bindings, state, input) {
  return Object.fromEntries(Object.entries(bindings || {}).map(function ([key, v]) {
    return [key, plugValue(v, state, input)];
  }).filter(function ([, v]) { return v != null; }));
}
function plugCall(pk, request, query, body, signal) {
  if (!/^[\w.-]+(?:\/[\w.-]+)*$/.test(request.path) || request.path.split('/').some(function (part) { return part === '.' || part === '..'; })
      || ['switch', 'reload'].includes(request.path)) {
    return Promise.reject(new Error(tc('hl.plugins.relativePath')));
  }
  const path = webApiPath(['/api/plugins/:plugin', request.path].join('/'), { plugin: pk }, query);
  return hlFetch(request.method || 'GET', path, body, signal);
}

/* Keep old data on screen while changing parameters. Unchanged rows keep their references. */
function plugMerge(was, value) {
  if (was === value || !was || !value || typeof was !== 'object' || typeof value !== 'object') return value;
  if (Array.isArray(was) !== Array.isArray(value)) return value;
  const prior = Array.isArray(was) ? new Map(was.filter(function (row) { return row?.id != null; }).map(function (row) { return [row.id, row]; })) : null;
  const next = prior ? value.map(function (row, i) { return plugMerge(row?.id == null ? was[i] : prior.get(row.id), row); })
    : Object.fromEntries(Object.entries(value).map(function ([k, v]) { return [k, plugMerge(was[k], v)]; }));
  const keys = Object.keys(next);
  return keys.length === Object.keys(was).length && keys.every(function (k) { return Object.hasOwn(was, k) && was[k] === next[k]; }) ? was : next;
}
/* Auto-wrap plugin source arrays with unique row.id into pdlKeyed + pdlKeyedList (zero code for plugin authors). */
function plugKeyedArray(read, path, arr) {
  if (!Array.isArray(arr) || !arr.length) return arr;
  const ids = [], seen = new Set();
  for (let i = 0; i < arr.length; i++) {
    const row = arr[i];
    if (!row || typeof row !== 'object' || row.id == null || row.id === '') return arr;
    const id = String(row.id);
    if (seen.has(id)) return arr;
    seen.add(id);
    ids.push(id);
  }
  const stores = read.stores || (read.stores = new Map());
  let store = stores.get(path);
  if (!store) {
    store = pdlKeyed('plug:' + (read.key || read.plugin) + ':' + path);
    stores.set(path, store);
  }
  for (let i = 0; i < arr.length; i++) store.set(ids[i], arr[i]);
  store.keys().forEach(function (k) { if (!seen.has(k)) store.delete(k); });
  return pdlKeyedList(ids, function (id) { return store.get(id); });
}
function plugWrapValue(read, value) {
  if (Array.isArray(value)) return plugKeyedArray(read, '$', value);
  if (value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
    let wrapped = null;
    for (const [k, v] of Object.entries(value)) {
      if (Array.isArray(v)) {
        const w = plugKeyedArray(read, k, v);
        if (w !== v) {
          if (!wrapped) wrapped = Object.assign({}, value);
          wrapped[k] = w;
        }
      }
    }
    return wrapped || value;
  }
  return value;
}
/* A request marked `pushed: "<event>"` is a view the plugin pushes per query (a scoped collection whose one row is
   the view, scoped by the query as queryScope keys it): read once, then kept in step from the push. Only a reconnect,
   or a change on another host, reads it again. `invalidateOn` instead reads again on each named event. */
function plugReadEvents(request) {
  return request.pushed ? [request.pushed, 'push.connected'] : request.invalidateOn ?? [];
}
function plugScope(query) {
  const params = new URLSearchParams();
  Object.keys(query || {}).sort().forEach(function (k) { if (query[k] != null && query[k] !== '') params.set(k, String(query[k])); });
  return params.toString();
}
function plugSet(read, value) {
  const hadValue = read.value !== undefined;
  const prevSig = hadValue ? pdlJson(read.wrapped !== undefined ? read.wrapped : read.value) : null;
  read.value = plugMerge(read.value, value);
  read.wrapped = plugWrapValue(read, read.value);
  const nextSig = pdlJson(read.wrapped !== undefined ? read.wrapped : read.value);
  if (!hadValue || prevSig !== nextSig) PLUG_READ_VER.touch(read.key);
}
function plugRead(read) {
  read.controller?.abort();
  const controller = read.controller = new AbortController();
  read.sent = JSON.stringify(read.query);
  read.dirty = false;
  const wasError = !!read.error;
  read.error = false;
  if (wasError) PLUG_READ_VER.touch(read.key);
  return plugCall(read.plugin, read.request, read.query, undefined, controller.signal).then(function (value) {
    if (!controller.signal.aborted) plugSet(read, value);
  }, function () {
    if (!controller.signal.aborted) {
      read.error = true;
      PLUG_READ_VER.touch(read.key);
    }
  }).then(function () { if (!controller.signal.aborted) { read.controller = null; render(true); } });
}
/* The view as pushed for the query this read shows; a read still on its way is older and dropped. Of a topic kept on
   another host only its change is told, and what is shown of it, or of every topic, is read again. */
function plugPushed(read, change) {
  if (change?.op === 'stale') {
    const topic = hlScopeTopic(plugScope(read.query)) || read.topicId;
    if (topic && topic !== change.topic) return false;
    return read.dirty = true;
  }
  if (change?.op !== 'replace' || change.scope !== plugScope(read.query) || read.sent !== JSON.stringify(read.query)) return false;
  read.controller?.abort();
  read.controller = null;
  const wasError = !!read.error;
  read.error = false;
  if (wasError) PLUG_READ_VER.touch(read.key);
  plugSet(read, change.items?.[0]);
  return true;
}
/* What the plugin reads this page shows have of a topic on another host is read again with the next render. */
function plugAgain(topic) {
  plugProjected.forEach(function (key) {
    const read = PLUG_CACHE.get(key);
    if (read) plugPushed(read, { op: 'stale', topic: topic });
  });
}
/* The topics of the plugin reads this page shows: the topic a read belongs to, and the one its query names (the
   scope its pushed view comes under). Said to the host with the rest of what the page looks at (hlSubscribe). */
function plugWatchedTopics(topics) {
  PLUG_CACHE.forEach(function (read) {
    if (read.topicId) topics.add(read.topicId);
    const named = read.query ? hlScopeTopic(plugScope(read.query)) : '';
    if (named) topics.add(named);
  });
}
function plugInvalidate(event, data) {
  const topicId = data.topicId || data.topic?.id || data.turn?.topicId || data.message?.topicId;
  let changed = false;
  plugProjected.forEach(function (key) {
    const read = PLUG_CACHE.get(key);
    if (read?.request.pushed) {
      if (event === 'push.connected') { read.dirty = true; changed = true; }
      else if (event === read.request.pushed && plugPushed(read, data)) changed = true;
      return;
    }
    if (read?.events.includes(event) && (!topicId || !read.topicId || read.topicId === topicId)) {
      read.dirty = true;
      changed = true;
    }
  });
  if (changed) hlDrawSoon();
}
beforeRender(function () { plugReads = pdlReadSet(); });
/* The reads shown listen to their events before they are read, so the read waits until the page takes them. */
onRender(function () {
  const current = new Set(), events = new Set();
  plugReads.forEach(function (key) {
    const read = PLUG_CACHE.get(key);
    if (!read) return;
    current.add(key);
    read.events.forEach(function (event) { events.add(event); });
  });
  PLUG_EVENTS.forEach(function (listener, event) {
    if (events.has(event)) return;
    HL_EVENTS.removeEventListener(event, listener);
    PLUG_EVENTS.delete(event);
  });
  events.forEach(function (event) {
    if (PLUG_EVENTS.has(event)) return;
    const listener = function (e) { plugInvalidate(event, JSON.parse(e.data)); };
    HL_EVENTS.addEventListener(event, listener);
    PLUG_EVENTS.set(event, listener);
  });
  current.forEach(function (key) {
    const read = PLUG_CACHE.get(key);
    if (!plugProjected.has(key) || read.dirty || read.sent !== JSON.stringify(read.query)) plugRead(read);
  });
  PLUG_CACHE.forEach(function (read, key) {
    if (current.has(key)) return;
    read.controller?.abort();
    PLUG_CACHE.delete(key);
  });
  plugProjected = current;
});

VM.hlPluginTopic = function () { return hlTopic(plugTopicId()) || null; };
VM.hlPluginTopics = hlTopicCatalog;
VM.hlPluginMembers = function () { return hlIdentities().map(function (m) { return { ...hlWho(m), canReceive: m.canReceive === true }; }); };
VM.hlPluginComposer = function () { HL_CHAT.get('composerText'); return { text: HL.topic?.text || HU.newText }; };
VM.hlPluginSubtopics = function () {
  const id = plugTopicId(), children = hlTopicAbout(id)?.children || [];
  return Object.fromEntries(children.map(function (child) {
    if (typeof HL_NAV_ROW !== 'undefined') HL_NAV_ROW.get(child.id);
    const t = hlTopicRef(child.id), path = hlNavPath(child.id), own = HL_NAV.state.own(path);
    return [child.id, { id: child.id, title: child.title, alive: true, busy: !!own.running?.length,
      asks: own.cards || 0, mentions: own.mentions || 0, lastActiveAt: t?.lastActiveAt }];
  }));
};
VM.plugin = function (pk, sources, input) {
  const entries = Object.entries(sources);
  const hasReq = entries.some(function (pair) { return !pair[1].startsWith('host:') && !pair[1].startsWith('vm:'); });
  const hasMainView = Array.from(VIEW_ENTRIES.values()).some(function (v) { return v.plugin === pk && v.places?.includes('main'); });
  let resolvedTopic = false, topicId = '', resolvedState = false, state;
  const getTopicId = function () {
    if (!resolvedTopic) { resolvedTopic = true; topicId = plugTopicId(); }
    return topicId;
  };
  const getState = function () {
    if (!resolvedState) { resolvedState = true; state = plugState(pk, getTopicId()); }
    return state;
  };
  if (hasMainView) {
    const tid = getTopicId(), spec = hlTopicViewSpec(tid);
    if (tid && spec?.args && VIEW_ENTRIES.get(spec.main)?.plugin === pk) input = Object.assign({}, spec.args, input);
  }
  const out = { input: input, load: '' };
  if (hasReq) {
    const tid = getTopicId(), pendKey = JSON.stringify([pk, tid]);
    out.state = getState();
    PLUG_PEND_VER.get(pendKey);
    out.pending = PLUG_PENDING.has(pendKey);
  } else {
    Object.defineProperty(out, 'state', { enumerable: true, get: getState });
    Object.defineProperty(out, 'pending', {
      enumerable: true,
      get: function () {
        const pendKey = JSON.stringify([pk, getTopicId()]);
        PLUG_PEND_VER.get(pendKey);
        return PLUG_PENDING.has(pendKey);
      },
    });
  }
  entries.forEach(function ([source, name]) {
    if (name.startsWith('host:')) { out[source] = plugHost(name.slice(5), input); return; }
    if (name.startsWith('vm:')) { out[source] = vmRead('plugin:' + pk + '/' + name.slice(3), input); return; }
    const tid = getTopicId(), st = getState();
    const request = PDL_PLUGIN_REQ[pk]?.[name];
    if (!request || (request.method && request.method !== 'GET')) { out.load = 'error'; return; }
    const args = Object.values(request.query || {}).filter(function (v) { return typeof v === 'string' && v[0] === '@'; });
    const key = JSON.stringify([pk, tid, name, args.map(function (v) { return plugValue(v, st, input); })]);
    /* Plugin reads only invalidate on the events they declare; an omitted list never refetches on chat activity. */
    if (!PLUG_CACHE.has(key)) PLUG_CACHE.set(key, { key: key, plugin: pk, topicId: tid, request: request, events: plugReadEvents(request) });
    const read = PLUG_CACHE.get(key);
    read.query = plugParams(request.query, st, input);
    plugReads.add(key);
    PLUG_READ_VER.get(key);
    out[source] = read.wrapped !== undefined ? read.wrapped : read.value;
    if (read.error) out.load = 'error';
    else if (read.value === undefined && !out.load) out.load = 'loading';
  });
  return out;
};

async function plugWrite(pk, name, input) {
  const topicId = plugTopicId(), route = S.route, state = plugState(pk, topicId);
  const request = PDL_PLUGIN_REQ[pk]?.[name], registration = PLUG_INDEX.get(pk);
  if (!request || !plugOn(pk)) return;
  const key = JSON.stringify([pk, topicId]);
  if (PLUG_PENDING.has(key)) return;
  PLUG_PENDING.set(key, true);
  PLUG_PEND_VER.touch(key);
  render(true);
  try {
    const method = request.method || 'GET', hasBody = method !== 'GET' && method !== 'DELETE';
    const result = await plugCall(pk, request, plugParams(request.query, state, input), hasBody ? (request.body ? plugParams(request.body, state, input) : input) : undefined);
    if (PLUG_INDEX.get(pk) !== registration) return;
    /* What a write changed comes back as pushes to pushed views; the others are read again. */
    if (method !== 'GET') PLUG_CACHE.forEach(function (read) { if (read.plugin === pk && read.topicId === topicId && !read.request.pushed) read.dirty = true; });
    if (result.error) throw new Error(result.error);
    if (result.message) toast(result.message);
    for (const action of result.acts || [result]) {
      if (topicId !== plugTopicId() || route !== S.route) break;
      if (PLUGIN_PUBLIC.acts.includes(action.act)) await actFn(action.act)(action.args || {});
    }
  } finally {
    PLUG_PENDING.delete(key);
    PLUG_PEND_VER.touch(key);
    render(true);
  }
}
A.plugin = function ({ plugin, request, ...input }) { return plugWrite(plugin, request, input).catch(hlFail); };
A.plugSet = function (d) {
  if (!plugOn(d.plugin) || typeof d.k !== 'string') return;
  const plugin = S.plug[d.plugin] ||= Object.create(null), topicId = plugTopicId();
  const state = plugin[topicId] ||= Object.create(null);
  state[d.k] = d.v;
  render(true);
};
CHANGES.plugSet = INPUTS.plugSet = function (e) { A.plugSet(Object.assign(actionArgs(e.target), { v: e.target.value })); };
CHANGES.plugin = function (e) { return A.plugin(Object.assign(actionArgs(e.target), { v: e.target.value })); };

A.openTopic = function (d) {
  if (typeof d.id !== 'string' || !/^[\w-]+$/.test(d.id) && webAway(d.id) !== d.id) return;
  return hlOpen(webAddress(d.id, d.mid));
};
A.openMessage = A.openTopic;
A.openTab = function (d) {
  if (HL.topic && hlPanelViewAllowed(d.id) && d.id !== hlEffectiveMain()) ENGINE_PARTS.openTab('panel', d.id);
};
A.openUrl = function (d) {
  const url = URL.parse(d.url);
  if (url && /^https?:$/.test(url.protocol)) return webOpenExternal(url).catch(hlFail);
};
