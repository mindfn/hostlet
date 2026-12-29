/* A topic's page: main stage, side panel, search, the composer's model, the news bar; opening and paging. */
'use strict';
/* ── per-topic PDL presentation: main stage, side panel, decoupled stream & composer ── */
const HL_STATIC = Object.freeze({ ok: true });
let HL_DRAWN_STAGE = null, HL_STAGE_TRANSITION = null, HL_PENDING_FOCUS = null;
const HL_REDUCED_MOTION = matchMedia('(prefers-reduced-motion: reduce)');
/* While a cold destination is loading the current composer and address still belong to the old topic. */
function hlTopicLoading(job) {
  hlDrawSoon();
  const root = document.documentElement;
  if (!root) return;
  const motion = function () { return !HL_REDUCED_MOTION.matches && !motionOff(); };
  const timer = setTimeout(function () {
    root.setAttribute('data-topic-loading', motion() ? 'fade' : 'still');
  }, 140);
  job.finish = function (opened) {
    clearTimeout(timer);
    const faded = root.getAttribute('data-topic-loading') === 'fade';
    root.removeAttribute('data-topic-loading');
    if (!opened) hlDrawSoon();
    else if (faded && motion()) {
      root.setAttribute('data-topic-enter', '');
      setTimeout(function () { root.removeAttribute('data-topic-enter'); }, 110);
    }
  };
}
VM.hlStatic = function () { return HL_STATIC; };
function hlMainViewAllowed(k, id) { return !!hlView(k, 'main', id); }
function hlMainViewLabel(k, id = HL.topic?.id) {
  const view = VIEW_ENTRIES.get(k);
  return view?.mainTitle?.(id) || pdlText(view?.title || k);
}
function hlPanelViewAllowed(k, id) { return !!hlView(k, 'panel', id); }
/* The main window is made of tabs too: every workbench entry is one. What differs is which one is open here and what
   the topic declares as its default; the open one lasts for this visit, the default comes from the topic's PDL view. */
function hlRawDeclaredMain(id = HL.topic?.id) {
  return hlTopicViewSpec(id)?.main || HL_CONVERSATION.id;
}
function hlDeclaredMain(id = HL.topic?.id) {
  const declared = hlTopicViewSpec(id)?.main;
  return declared && hlMainViewAllowed(declared, id) ? declared : HL_CONVERSATION.id;
}
function hlMainState(id = HL.topic?.id) {
  const declared = hlDeclaredMain(id), conversation = HL_CONVERSATION.id;
  let st = HU.mainTabs[id];
  if (!st) st = HU.mainTabs[id] = { tabs: [declared], open: declared, declared: declared, picked: false };
  /* A declared default that arrives later (plugin load, view.json, a member writing one) is entered while the person
     is still on the default conversation; what they opened themselves is not taken away. */
  if (st.declared !== declared) {
    st.declared = declared;
    if (!st.picked && !hlConversationPinned(id) && st.open === conversation && st.tabs.length === 1) {
      st.tabs = [declared]; st.open = declared;
      VIEW_ENTRIES.get(declared).enterMain?.();
    }
  }
  st.tabs = st.tabs.filter(function (v) { return hlMainViewAllowed(v, id); });
  if (!st.tabs.length) st.tabs.push(conversation);
  if (!st.tabs.includes(st.open)) st.open = st.tabs[0];
  return st;
}
function hlPersistentMain(k) {
  const view = VIEW_ENTRIES.get(k);
  return !!view && !view.temporary;
}
function hlMainCustom(tabs, active, declared) {
  if (!Array.isArray(tabs) || !tabs.length) return false;
  return tabs.length > 1 || tabs[0] !== declared || active !== declared;
}
function hlMainShown(id = HL.topic?.id) {
  const st = id ? hlMainState(id) : null;
  if (!st) return { main: null, mainTabs: null };
  const tabs = st.tabs.filter(function (k) { return hlPersistentMain(k) && !st.transient?.has(k); });
  const open = tabs.includes(st.open) ? st.open : tabs[0] || null;
  return { main: open, mainTabs: tabs };
}
function hlMainHasLocalOverride(id = HL.topic?.id) {
  if (!id) return false;
  const declared = hlRawDeclaredMain(id);
  const st = HU.mainTabs[id];
  if (st && st.picked) {
    const shown = hlMainShown(id);
    if (hlMainCustom(shown.mainTabs, shown.main, declared)) return true;
  }
  const profile = hlPanelVisit?.topic?.id === id ? hlPanelVisit.profile : hlPanelProfiles().find(function (p) { return p.id === id; });
  return !!profile && hlMainCustom(profile.mainTabs, profile.main, declared);
}
/* Restore saved browser main tabs when present, otherwise start from the topic's declared default. */
function hlMainApplyProfile(id, profile) {
  const declared = hlDeclaredMain(id);
  const savedTabs = Array.isArray(profile?.mainTabs)
    ? profile.mainTabs.filter(function (k, i, arr) { return typeof k === 'string' && k && arr.indexOf(k) === i; })
    : [];
  const allowed = savedTabs.filter(function (k) { return hlMainViewAllowed(k, id); });
  const pending = savedTabs.filter(function (k) { return !hlMainViewAllowed(k, id); });
  if (allowed.length) {
    const open = allowed.includes(profile.main) ? profile.main : allowed[0];
    HU.mainTabs[id] = { tabs: allowed, open: open, declared: declared, picked: true };
  } else {
    delete HU.mainTabs[id];
    hlMainState(id);
  }
  return pending;
}
function hlMainReset(id = HL.topic?.id, profile = null) {
  if (!id) return [];
  HU.mainTabs = {};
  return hlMainApplyProfile(id, profile);
}
/* What sits beside a main view: a side conversation only stays while the main view is not the conversation. */
function hlMainPanel(id, prev, next, replaced) {
  const cur = S.panel, conversation = HL_CONVERSATION.id;
  const visit = hlPanelVisit?.topic === HL.topic ? hlPanelVisit : null;
  if (DRAWER_MEDIA.matches) {
    // Selecting a main view must leave it visible, even when it came from the drawer.
    const other = navTabCur('panel') === next && hlPanelViewAllowed(prev, id) ? prev : hlPanelFallback(next, id);
    rtEnsure('panel', other);
    rtShow('panel', other, false);
    S.ws.pop = null;
  } else if (next === conversation) {
    if (cur !== conversation) return;
    if (replaced && hlPanelViewAllowed(prev, id)) {
      S.panel = prev;
    } else {
      const saved = visit?.profile;
      const previous = visit?.beforeMain !== undefined ? visit.beforeMain : saved?.open && saved.active;
      S.panel = previous && previous !== next && hlPanelViewAllowed(previous, id) ? previous : null;
      if (!S.panel) S.panelWide = false;
    }
  } else {
    if (prev === conversation && visit) visit.beforeMain = cur;
    S.panel = cur === next && hlPanelViewAllowed(prev, id) ? prev : conversation;
  }
}
/* Open in the main window: an already open tab is shown, a new one is added. Saved per-topic in this browser, never writes topic.view. */
function hlMainOpen(id, next, opts) {
  const view = id && hlView(next, 'main', id);
  if (!view) return;
  const st = hlMainState(id), prev = st.open;
  if (opts?.remember !== false) st.transient?.delete(next);
  if (prev !== next) {
    const entering = !st.tabs.includes(next);
    if (entering) {
      st.tabs.push(next);
      if (opts?.remember === false) (st.transient ||= new Set()).add(next);
    }
    st.open = next; st.picked = true;
    hlMainPanel(id, prev, next, false);
    if (opts?.remember === false) hlPanelSyncShown();
    if (entering) view.enterMain?.();
  }
  const context = prev !== next && view.select ? hlVisibleDocument('main') : undefined;
  render(true);
  view.select?.(context);
}
function hlEffectiveMain(topicId) {
  const id = topicId || (HL.topic && HL.topic.id);
  if (!id) return HL_CONVERSATION.id;
  return id === HL.topic?.id ? hlMainState(id).open : hlDeclaredMain(id);
}
ENGINE_PARTS.deferRender = function (keep, skipTransition) {
  const topic = S.route === 'chat' ? HL.topic : null;
  const main = topic && hlEffectiveMain(topic.id), shown = HL_DRAWN_STAGE;
  if (!skipTransition && keep && topic && shown?.topic === topic && shown.main !== main && document.visibilityState === 'visible' &&
      document.startViewTransition && !HL_REDUCED_MOTION.matches && !motionOff()) {
    if (!HL_STAGE_TRANSITION) {
      const transition = document.startViewTransition(function () {
        if (HL_STAGE_TRANSITION !== transition) return;
        HL_STAGE_TRANSITION = null;
        render(keep, true);
        hlFlushPendingFocus();
      });
      HL_STAGE_TRANSITION = transition;
      // Snapshot capture can be skipped, for example when the tab stops being visible.
      transition.ready.catch(function () {});
      transition.finished.catch(function (error) { hlReport('script', error); });
    }
    return true;
  }
  if (HL_STAGE_TRANSITION) {
    HL_STAGE_TRANSITION.skipTransition();
    HL_STAGE_TRANSITION = null;
  }
  if (shown?.topic !== topic || shown?.main !== main || shown?.follow) HL_DRAWN_STAGE = topic ? { topic: topic, main: main } : null;
  return false;
};
function hlMainViewOptions(id) {
  return hlViewMenu('main', id).map(function (v) { return [v.id, hlMainViewLabel(v.id, id)]; });
}
function hlConversationPinned(id) {
  if (!id || HL.topic?.id !== id || S.route !== 'chat') return false;
  return !!HL.topic.addressMid || (HL_JUMP?.topic === HL.topic && HL_JUMP.off == null);
}
function hlShowConversation(id) {
  const st = hlMainState(id);
  if (st.open === HL_CONVERSATION.id) {
    st.picked = true;
    if (S.panelWide) S.panelWide = false;
    if (DRAWER_MEDIA.matches && S.panel) { S.panel = null; S.ws.pop = null; }
    return;
  }
  if (DRAWER_MEDIA.matches) hlMainOpen(id, HL_CONVERSATION.id, { remember: false });
  else ENGINE_PARTS.openTab('panel', HL_CONVERSATION.id);
}
function hlRevealComposer(id) {
  if (!id) return;
  const place = typeof hlStreamPlace === 'function' ? hlStreamPlace(id) : 'main';
  if (!place || (place === 'main' && (S.panelWide || (DRAWER_MEDIA.matches && !!S.panel)))) hlShowConversation(id);
}
function hlFlushPendingFocus() {
  const id = HL_PENDING_FOCUS;
  if (!id || HL_STAGE_TRANSITION) return;
  HL_PENDING_FOCUS = null;
  if (hlIsTopicPage()) focusField(id);
}
function hlFocusComposer() {
  if (HL_STAGE_TRANSITION) { HL_PENDING_FOCUS = HL_COMPOSE_INPUT; return; }
  HL_PENDING_FOCUS = null;
  focusField(HL_COMPOSE_INPUT);
}
onRender(hlFlushPendingFocus);
function hlRevealStream(topicId, mid, openReply) {
  const id = topicId || (HL.topic && HL.topic.id); if (!id) return;
  if (!HL.topic || HL.topic.id !== id || S.route !== 'chat') return A.hlTopic({ id: id, mid: mid, openReply: !!openReply });
  hlShowConversation(id);
  if (mid) {
    hlJumpToMessage(HL.topic, mid);
    if (openReply) hlOpenReply(mid);
  }
}
A.hlMainPick = function (d) { hlMainOpen(HL.topic?.id, d && d.v); };
/* Switching the main window is a tab switch, not a new default: the visit remembers it, the topic does not. */
A.hlMainTab = function (d) { hlMainOpen(HL.topic?.id, d && d.k); };
A.hlMainClose = function (d) {
  const id = HL.topic && HL.topic.id, st = id && hlMainState(id), k = d && d.k;
  if (!st || st.tabs.length <= 1 || !st.tabs.includes(k)) return;
  const at = st.tabs.indexOf(k), was = st.open;
  st.tabs.splice(at, 1);
  st.transient?.delete(k);
  if (was === k) { st.open = st.tabs[Math.min(at, st.tabs.length - 1)]; hlMainPanel(id, was, st.open, false); }
  render(true);
};
/* What the "+" opens: every entry that can sit in the main window, in the same style as the workbench launcher. */
VM.hlMainLauncher = function () {
  if (S.route !== 'chat' || !HL.topic) return null;
  const current = hlEffectiveMain();
  return { picker: { label: tc('hl.main.openInMain'), items: hlMainViewOptions().map(function ([id, label]) {
    return { label: label, act: 'hlMainOpen', args: { k: id }, current: current === id, why: hlViewCant(id) };
  }) } };
};
A.hlMainOpen = function (d) { S.mainPop = false; hlMainOpen(HL.topic?.id, d && d.k); };
A.hlMainMenu = function () { S.mainPop = !S.mainPop; render(true); };
/* Putting a workbench tab in the main window: a new tab or the current one replaced. Persisted per topic in this browser;
   the topic's topic.view / view.json default is never overwritten. */
A.hlMainPlace = function (d) {
  const id = HL.topic && HL.topic.id, k = d && d.k;
  if (!id || !hlMainViewAllowed(k, id)) return;
  dialog({ title: tc('hl.main.placeTitle'), help: tc('hl.main.placeHelp'), acts: [
    [tc('hl.main.placeAdd'), { primary: true, act: 'hlMainPlaceDo', data: argAttrs({ topic: id, k: k, mode: 'add' }) }],
    [tc('hl.main.placeReplace'), { act: 'hlMainPlaceDo', data: argAttrs({ topic: id, k: k, mode: 'replace' }) }]
  ] });
};
A.hlMainPlaceDo = function (d) {
  const id = HL.topic && HL.topic.id, k = d && d.k;
  S.dialog = null;
  const view = id && hlView(k, 'main', id);
  if (!view || d.topic && d.topic !== id) { render(true); return; }
  if (d.mode !== 'replace') { hlMainOpen(id, k); return; }
  const st = hlMainState(id), was = st.open, entering = !st.tabs.includes(k);
  st.transient?.delete(k);
  if (!entering) st.tabs.splice(st.tabs.indexOf(k), 1);
  const at = Math.max(0, st.tabs.indexOf(was));
  st.tabs[at] = k; st.open = k; st.picked = true;
  hlMainPanel(id, was, k, true);
  if (entering) view.enterMain?.();
  const context = was !== k && view.select ? hlVisibleDocument('main') : undefined;
  render(true);
  view.select?.(context);
};
A.hlDismissViewNotice = function (d) {
  HU.hiddenViewNotices[d.id] = d.view;
  render(true);
};
A.hlViewReset = function () {
  const id = HL.topic && HL.topic.id; if (!id) return;
  const topic = hlTopic(id);
  const resetMain = function () {
    hlPanelClearMainProfile(id);
    if (HL.topic?.id === id) {
      hlPanelVisit = null;
      if (HL_DRAWN_STAGE?.topic === HL.topic) HL_DRAWN_STAGE.follow = true;
      hlPanelApplyTopic(id);
    }
    toast(tc('hl.chat.viewReset')); render(true);
  };
  if (hlMainHasLocalOverride(id)) {
    resetMain();
    return;
  }
  if (!topic || topic.archivedAt != null || !topic.view?.main) return;
  hlPatch(id, { view: null }).then(function () {
    const latest = hlTopic(id);
    if (latest) latest.view = null;
    resetMain();
  }, hlFail);
};

function hlMsgMatchesMember(m, id) {
  if (id === HL_CHAT_TO_ME) return m.to?.includes(HL.owner.id);
  return m.from?.kind === 'member' && m.from.id === id;
}

function hlChatFindLine(text) { return (text || '').replace(/\s+/gu, ' ').trim(); }
function* hlChatFindText(m) {
  yield m.content;
  for (const part of m.parts || []) {
    if (part.type === 'text') yield part.text;
    if (part.type === 'excerpt') {
      yield part.text;
      yield part.title;
      yield part.author;
      yield part.url;
    }
    if (typeof hlPartSearchText === 'function') {
      for (const text of hlPartSearchText(part)) yield text;
    }
  }
  for (const path of m.attachments || []) yield hlFileName(path);
}
/* The message search reads the generic label search's state: a query and conditions, with a default "current topic". */
function hlChatLabelState() { return labelSearchValue('chat'); }
function hlChatLabelCond(type) { const st = hlChatLabelState(); const hit = (st.conds || []).find(function (c) { return c.type === type; }); return hit ? hit.id : ''; }
function hlChatSearchScope() { return hlChatLabelCond('scope') || 'all'; }
function hlChatFindLocalHit(topicId, m, pattern) {
  const member = hlChatLabelCond('member');
  if (member && !hlMsgMatchesMember(m, member)) return;
  let preview = '', excerpt;
  for (const text of hlChatFindText(m)) {
    const line = hlChatFindLine(text);
    if (!line) continue;
    if (!preview) preview = line;
    if (!pattern) break;
    const found = pattern.exec(line);
    if (!found) continue;
    const start = found.index, end = start + found[0].length;
    const head = Math.max(0, start - 48), tail = end + 96;
    excerpt = { before: (head ? '…' : '') + line.slice(head, start), match: found[0],
      after: line.slice(end, tail) + (tail < line.length ? '…' : '') };
    break;
  }
  if (!excerpt) {
    if (pattern) {
      if (m.from.kind !== 'member') return;
      const author = hlIdentity(m.from.id);
      if (!pattern.test(hlChatFindLine(author?.name || m.from.id)) && !(author && pattern.test('@' + author.handle))) return;
    }
    excerpt = { before: '', match: '', after: preview.length > 150 ? preview.slice(0, 150) + '…' : preview };
  }
  return { id: m.id, topicId: topicId, from: m.from, createdAt: m.createdAt, excerpt: excerpt };
}

/* The finder keeps its own results. The stream can show the original context at the same time. */
let HL_CHAT_FIND = null;
function hlChatFindKey() {
  if (!S.chatSearchOpen || S.route !== 'chat' || !HL.topic) return '';
  const st = hlChatLabelState(), q = hlChatFindLine(st.q), id = hlChatLabelCond('member'), scope = hlChatSearchScope();
  if (!q && !id) return '';
  const query = new URLSearchParams();
  if (scope === 'topic') query.set('topicId', HL.topic.id);
  else if (scope === 'subtree') { query.set('topicId', HL.topic.id); query.set('scope', 'subtree'); }
  if (q) query.set('q', q);
  if (id === HL_CHAT_TO_ME) query.set('toMe', 'true');
  else if (id) query.set('author', id);
  return query.toString();
}
function hlChatFindCancel() {
  if (!HL_CHAT_FIND) return;
  clearTimeout(HL_CHAT_FIND.timer);
  HL_CHAT_FIND.controller.abort();
  HL_CHAT_FIND = null;
  HL_CHAT.touch('find');
}
function hlChatFindCurrent(job) { return HL_CHAT_FIND === job && job.key === hlChatFindKey(); }
async function hlChatFindRead(job) {
  if (!hlChatFindCurrent(job)) return;
  const query = new URLSearchParams(job.key), last = job.hits.at(-1);
  if (last) {
    query.set('beforeAt', last.createdAt);
    query.set('beforeId', last.id);
  }
  job.loading = true;
  job.failed = false;
  HL_CHAT.touch('find');
  try {
    const page = await hlFetch('GET', '/api/messages/search?' + query, undefined, job.controller.signal);
    if (!hlChatFindCurrent(job)) return;
    job.hits = job.hits.concat(page.hits);
    job.more = page.more;
  } catch (_error) {
    if (!hlChatFindCurrent(job)) return;
    job.failed = true;
  }
  job.loading = false;
  HL_CHAT.touch('find');
  render(true);
}
onRender(function () {
  const key = hlChatFindKey();
  if (key === (HL_CHAT_FIND?.key || '')) return;
  hlChatFindCancel();
  if (!key) return;
  const q = new URLSearchParams(key).get('q');
  const pattern = q ? new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'iu') : undefined;
  const job = HL_CHAT_FIND = { key: key, pattern: pattern, controller: new AbortController(), hits: [], settled: new Map(),
    loading: true, more: false, failed: false };
  HL_CHAT.touch('find');
  job.timer = setTimeout(function () { hlChatFindRead(job); }, 160);
});
/* Live replies acquire their history position at message.appended. Keep the hit even if the search page was read before that. */
function hlChatFindSettled(m) {
  const job = HL_CHAT_FIND;
  if (hlChatSearchScope() !== 'topic' || !job || !hlChatFindCurrent(job)) return;
  const hit = hlChatFindLocalHit(m.topicId, m, job.pattern);
  if (hit) { job.settled.set(hit.id, hit); HL_CHAT.touch('find'); }
}
function hlChatFindModel() {
  HL_CHAT.get('find');
  const key = hlChatFindKey();
  if (!key) return null;
  const job = HL_CHAT_FIND?.key === key ? HL_CHAT_FIND : null;
  const history = job?.hits || [];
  const byId = new Map(history.map(function (hit) { return [hit.id, hit]; }));
  if (job && hlChatSearchScope() === 'topic') {
    const add = function (hit) { if (hit && !byId.has(hit.id)) byId.set(hit.id, hit); };
    job.settled.forEach(add);
    for (const turn of Object.values(HL.topic.live)) {
      if (!byId.has(turn.messageId)) add(hlChatFindLocalHit(HL.topic.id, hlLiveMessage(turn), job.pattern));
    }
  }
  const ordered = byId.size === history.length ? history : Array.from(byId.values()).sort(function (a, b) {
    return b.createdAt - a.createdAt || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);
  });
  /* Hits from subtopics or other topics may not be in the navigation cache yet; hlTopicRef fetches them and repaints. */
  const hits = ordered.filter(function (hit) {
    HL_DELETED_VER.get(hit.id);
    return !HL_DELETED.has(hit.id) && hlTopicRef(hit.topicId);
  });
  return { hits: hits, loading: !job || job.loading, more: job?.more, failed: job?.failed };
}
function hlLiveMessage(turn, byId) {
  let visibility = turn.visibility;
  if (visibility === undefined && byId) {
    const ref = (turn.replyTo && byId.get(turn.replyTo)) || (turn.thread && byId.get(turn.thread));
    if (typeof hlMsgRestricted === 'function' ? hlMsgRestricted(ref) : (ref?.visibility === 'local' || Array.isArray(ref?.visibility))) {
      visibility = ref.visibility;
    }
  }
  return { id: turn.messageId, turnId: turn.turnId, seq: turn.seq, from: { kind: 'member', id: turn.memberId }, createdAt: turn.startedAt, status: 'processing', content: '', parts: turn.parts,
    ...(visibility !== undefined ? { visibility } : {}),
    replyTo: turn.replyTo, thread: turn.thread, replyToDeleted: turn.replyToDeleted, threadDeleted: turn.threadDeleted };
}
function hlChatAllEntries(t) {
  const live = Object.values(t.live).sort(function (a, b) {
    return hlCompareActivity(hlLiveActivity(t, a), hlLiveActivity(t, b)) || (a.startedAt - b.startedAt);
  });
  const saved = new Set(t.messages.map(function (m) { return m.id; }));
  const savedById = new Map(t.messages.map(function (m) { return [m.id, m]; }));
  const all = t.messages.map(function (m) {
    const turn = t.live[m.id];
    return { m: turn ? { ...m, status: 'processing', turnId: turn.turnId } : m, turn: turn || null };
  });
  const timeline = (t.chatView || 'floors') === 'timeline';
  for (const turn of live) {
    if (saved.has(turn.messageId) || (timeline && turn.seq != null && t.before != null && turn.seq < t.before)) continue;
    const at = turn.seq == null ? -1 : all.findIndex(function (x) { return x.m.seq > turn.seq || x.m.seq == null; });
    all.splice(at < 0 ? all.length : at, 0, { m: hlLiveMessage(turn, savedById), turn: turn });
  }
  return { live: live, all: all };
}

VM.hlTopicShell = function () {
  const t = HL.topic, topic = t && hlTopic(t.id);
  const main = hlEffectiveMain(t?.id);
  const declared = hlTopicViewSpec(t?.id), wanted = declared?.main;
  const unavailable = wanted && !hlMainViewAllowed(wanted, t?.id) && HU.hiddenViewNotices[t?.id] !== wanted;
  const archived = !!(topic && topic.archivedAt != null);
  const declaredView = VIEW_ENTRIES.get(wanted);
  const viewProblem = [declaredView, VIEW_ENTRIES.get(main), VIEW_ENTRIES.get(declared?.panel)]
    .find(function (view) { return view?.problem; })?.problem(t?.id, archived);
  return {
    topicId: t ? t.id : '',
    main: main,
    mainViewId: VIEW_ENTRIES.get(main).view,
    unavailableView: unavailable && !declaredView?.problem ? wanted : '',
    viewProblem: viewProblem,
    archived: archived,
    archivePath: archived ? hlTopicPath(t.id).map(function (x) { return x.title; }).join(' › ') : '',
    mainIsConversation: main === HL_CONVERSATION.id,
    panelClosed: !!t && !navTabOpen('panel'),
  };
};
VM.hlTopicHead = function () {
  HL_CHAT.get('head');
  const t = HL.topic, topic = t && hlTopic(t.id);
  const navHidden = hlNavHidden();
  if (!topic) return { navHidden: navHidden, showHeader: navHidden || VIEWPORT.drawer };
  const tabs = hlMainState(t.id), archived = topic.archivedAt != null;
  const hasLocalMain = hlMainHasLocalOverride(t.id), hasCustomView = !!topic.view?.main;
  return {
    navHidden: navHidden, showHeader: true, hasTopic: true, panelClosed: !navTabOpen('panel'),
    id: topic.id, title: topic.title, titleEditKey: 'topic-head:' + topic.id, archived: archived, canArchive: topic.archivedAt === null, renameOff: !!hlCant(topic.id, 'topics.update'),
    pluginIcons: hlTopicIndicators(HL_NAV.state.own(hlNavPath(topic.id))).icons,
    pinned: topic.pinned, pinLabel: topic.pinned ? tc('hl.nav.unpin') : tc('hl.nav.pin'),
    searchOpen: S.chatSearchOpen, hasChildren: hlNavChild(topic.id),
    main: tabs.open, showTitle: tabs.tabs.length === 1, showMainTabs: tabs.tabs.length > 1, mainPopOpen: !!S.mainPop,
    mainTabs: tabs.tabs.map(function (k) { return { k: k, label: hlMainViewLabel(k, t.id), on: k === tabs.open }; }),
    hasCustomView: hasCustomView,
    canResetView: hasLocalMain || (!archived && hasCustomView),
    resetViewLabel: hasLocalMain && hasCustomView ? tc('hl.head.resetTopicView')
      : hlTopicLocal(t.id)?.snapshot.exists ? tc('hl.head.followTopicView') : tc('hl.head.resetChatView'),
    chatView: t.chatView || 'floors',
    canSelectMessages: !t.selection && !t.gone && !!hlStreamPlace(t.id) && !!t.messages?.some((m) => hlSelectableMessage(t, m)),
    timelineView: (t.chatView || 'floors') === 'timeline',
    chatViewLabel: tc((t.chatView || 'floors') === 'timeline' ? 'hl.head.viewFloors' : 'hl.head.viewTimeline')
  };
};
VM.hlStream = function () {
  HL_CHAT.get('stream');
  const t = HL.topic, topic = t && hlTopic(t.id);
  const welcome = function () {
    const h = new Date().getHours();
    const greet = tc(h < 5 ? 'hl.chat.greetLate' : h < 11 ? 'hl.chat.greetMorning' : h < 13 ? 'hl.chat.greetNoon' : h < 18 ? 'hl.chat.greetAfternoon' : 'hl.chat.greetEvening', HL.owner.name || tc('hl.common.you'));
    const available = hlRecipients(t?.id);
    const channelOnly = topic?.routing?.mode === 'fix' && topic.routing.target === 'topic';
    const id = channelOnly ? '' : ((topic && hlFixedMember(topic)) || hlDefaultMemberId());
    const recipient = channelOnly ? null : (id ? available.find(function (m) { return m.id === id; }) : available.length === 1 ? available[0] : null);
    const parent = !t && HU.newParent ? hlTopic(HU.newParent) : null;
    const intro = parent && HU.newFrom ? tc('hl.chat.introPromote', HU.newFrom.head, parent.title)
      : parent ? tc('hl.chat.introSubtopic', parent.title)
      : recipient ? tc('hl.chat.introWith', recipient.name) : tc('hl.chat.introPlain');
    return { greet: greet, intro: intro, available: available };
  };
  if (!t || !topic) {
    const { greet, intro } = welcome();
    const needMember = hlNeedsMember();
    return { none: true, hasTopic: false, id: '', items: [], empty: true, more: false, earlier: null, channel: false, archived: false, needMember: needMember, fresh: !needMember, greet: greet, intro: tc('hl.chat.introTopicHint', intro), post: true, filtering: false };
  }
  const archived = topic.archivedAt != null;
  const plan = hlStreamPlanCurrent(t, false);
  const { all } = plan;
  const selected = hlSelectedMessages(t);
  const topicId = topic.id;
  const showWelcome = !archived && !all.length;
  const { greet, intro, available } = showWelcome ? welcome() : { greet: '', intro: '', available: [] };
  /* The stream keeps every floor together; a member is a search condition, not a filter on the conversation. */
  const held = hlGone(t), more = t.more && !held;
  const items = pdlKeyedList(held ? [] : plan.keys, function (mid) { return hlStreamReadItem(topicId, mid); }, { initialKey: t.reading?.mid });
  return {
    none: false, hasTopic: true, id: topicId, items: items, empty: !items.length, more: more,
    earlier: more ? { act: 'hlEarlier', loading: !!t.earlierLoading, label: tc('hl.chat.loadEarlier'), loadingLabel: tc('hl.common.loadingShort') } : null,
    channel: true, archived: archived,
    selection: t.selection && !held ? { count: tc('hl.select.count', selected.length), empty: !selected.length, writable: hlHostsWork(topic) } : null,
    needMember: false, held: held, fresh: showWelcome && !held && available.length > 0, greet: greet, intro: intro,
    post: true, filtering: false
  };
};
VM.hlSearch = function () {
  if (!S.chatSearchOpen || S.route !== 'chat' || !HL.topic) return null;
  HL_RUN_VER.get('participants');
  HL_CHAT.get('live');
  HL_CHAT.get('find');
  const t = HL.topic;
  const members = [
    { id: HL_CHAT_TO_ME, label: tc('hl.chat.mentionsToMe'), icon: 'at', sub: tc('hl.chat.mentionsToMeSub') },
    { id: HL.owner.id, label: HL.owner.name, who: HL.owner.id },
  ].concat(hlTopicParticipants(t).filter(function (m) { return m.id !== HL.owner.id; })
    .map(function (m) { return { id: m.id, label: m.title, who: m.id, sub: m.doing }; }));
  const scope = hlChatSearchScope(), results = hlChatFindModel();
  const hits = results?.hits.map(function (hit) {
    const excerpt = hit.excerpt, text = excerpt.before + excerpt.match + excerpt.after;
    return { id: hit.id, topicId: hit.topicId,
      before: text ? hlStripMentionMarks(excerpt.before) : tc('hl.chat.findNoText'),
      match: hlStripMentionMarks(excerpt.match), after: hlStripMentionMarks(excerpt.after),
      sub: [who(hlFrom(hit.from), 'text'), hlMsgTime(hit.createdAt), scope !== 'topic' ? hlTopic(hit.topicId)?.title : ''].filter(Boolean).join(' · ')
    };
  });
  return { searchBar: {
    labelSearch: { key: 'chat', inputId: 'hl-chat-search', placeholder: tc('hl.chat.searchMsgPh'), scopes: ['topic', 'subtree', 'all'],
      types: [{ id: 'member', label: tc('hl.chat.addMember'), icon: 'users', values: members }] },
    scope: scope, results: results && { ...results, hits: hits },
    labels: { results: tc('hl.chat.findResults'), loading: tc('hl.common.loadingShort'), empty: tc('hl.chat.findEmpty'),
      failed: tc('hl.chat.findFailed'), retry: tc('hl.chat.findRetry'), more: tc('hl.chat.findMore') },
    hitAction: 'hlChatFindGo', moreAction: 'hlChatFindMore'
  } };
};
/* The floor the composer is on: its head says what it is about, and the pill says how many replies it has. */
function hlComposerFloor(t, at) {
  const head = t.messages.find(function (m) { return m.id === at.thread; }) || t.draftTargets?.[at.thread];
  const saved = t.messages.filter(function (m) { return m.thread === at.thread && m.thread !== m.id; });
  const count = hlFloorReplyCount(t.messages.find(function (m) { return m.id === at.thread; }), saved).count +
    Object.values(t.live || {}).filter(function (turn) { return turn.thread === at.thread && turn.seq == null; }).length;
  return { thread: at.thread, mid: at.mid || at.thread, count: count, head: head ? hlLine(head.gist || head.content, 18) : tc('hl.chat.newsDeletedFloor') };
}
VM.hlComposer = function () {
  HL_CHAT.get('composer');
  const t = HL.topic, topic = t && hlTopic(t.id);
  const name = function (id) { return hlIdentity(id)?.name || id; };
  if (!t || !topic) {
    const parent = HU.newParent ? hlTopic(HU.newParent) : null;
    return Object.assign(hlComposerModel({
      key: 'composer', inputId: HL_COMPOSE_INPUT, label: tc('hl.composer.label'), inputAct: 'hlCompose', sendAct: 'send',
      on: { enter: 'send' }, lanes: true, text: HU.newText, sending: HU.newSending,
      placeholder: parent && HU.newFrom ? tc('hl.composer.placeholderPromote', HU.newFrom.head)
        : parent ? tc('hl.composer.placeholderUnder', parent.title) : tc('hl.composer.placeholder')
    }), { compose: !hlNeedsMember(), dockKey: 'hl-dock-full', running: false, showJump: false,
      runners: [], notices: hlNewsItems(null) });
  }
  const archived = topic.archivedAt != null;
  const declared = hlTopicViewSpec(t.id);
  const noComposer = declared && declared.composer === false;
  const live = Object.keys(t.live).map(function (k) { return t.live[k]; }).sort(function (a, b) { return a.startedAt - b.startedAt; });
  const quoted = !archived && HU.quote && (t.messages.find(function (m) { return m.id === HU.quote; }) || t.draftTargets?.[HU.quote]);
  const floor = !archived && HU.floor && HU.floor.thread ? hlComposerFloor(t, HU.floor) : null;
  const refs = archived ? [] : hlComposeRefs(t.id);
  const cant = hlCant(t.id, 'channel.send');
  const routeHint = !archived && !noComposer && typeof hlComposerRoutingState === 'function' ? hlComposerRoutingState(t, HU.floor, HU.quote) : null;
  if (typeof hlComposerHintRemember === 'function') hlComposerHintRemember(routeHint?.sig || '');
  return Object.assign(hlComposerModel({
    key: 'composer', draft: t, inputId: HL_COMPOSE_INPUT, label: tc('hl.composer.label'), inputAct: 'hlCompose', sendAct: 'send',
    sending: t.draft?.sending || HU.newSending, cant: cant,
    on: { enter: 'send' }, lanes: true, running: live.length > 0, refs: refs,
    hasReferences: !!quoted || !!refs.length || !!floor, hasQuote: !!quoted,
    quoteLabel: quoted ? tc('hl.composer.quotePrefix', quoted.from.kind === 'member' ? name(quoted.from.id) : who(hlFrom(quoted.from), 'text'), hlLine(quoted.gist || quoted.content, 40)) : '',
    hasFloor: !!floor, floorLabel: floor ? tc('hl.composer.floorRef', floor.head, floor.count) : '',
    placeholder: floor ? tc('hl.composer.floorPh', floor.head) : tc('hl.composer.placeholder'),
    routeHint: routeHint
  }), { compose: !archived && !noComposer, dockKey: 'hl-dock-full',
    showJump: !t.gone && !archived && (t.messages.length > 0 || live.length > 0),
    runners: hlRunners(live, name), notices: hlNewsItems(t) });
};
/* Combined projection kept for navigation/trajectory tests that inspect the whole chat state at once. */
VM.hlChat = function () {
  return Object.assign({}, VM.hlTopicShell(), VM.hlTopicHead(), VM.hlStream(), VM.hlComposer(), VM.hlTraj());
};
HU.newsDismissed = new Set();
function hlAttentionPlain(text, n) { return hlLine(String(text || '').replace(/^(?:@\S+\s*)+/, '').replace(/[*`_#>]|\[([^\]]*)\]\([^)]*\)/g, '$1'), n); }
function hlNewsItems(t) {
  const pending = hlAttentionItems().filter(function (item) { return !HU.newsDismissed.has(item.key); });
  const here = pending.filter(function (item) { return item.topicId === t?.id; });
  return (here.length ? here : pending).map(function (x) {
    const topicTitle = hlTopic(x.topicId)?.title || '';
    const label = x.newsLabel || '';
    const brief = hlAttentionPlain(x.newsBody, 36);
    return {
      tone: x.tone || 'info',
      text: (topicTitle ? tc('hl.chat.newsTopicPrefix', hlLine(topicTitle, 14)) : '') + label + (brief ? tc('hl.common.colon') + brief : ''),
      tip: [topicTitle, label, hlAttentionPlain(x.newsBody, 120)].filter(Boolean).join(' · '),
      act: 'hlAttentionGo', args: { a: x.go, topic: x.topicId, mid: x.readMessageId || '' },
      dismiss: 'hlNewsDismiss', dismissArgs: { k: x.key },
    };
  });
}
A.hlNewsDismiss = function (d) { if (d && d.k) { HU.newsDismissed.add(d.k); HL_ATTENTION_VER.touch('dismiss'); render(true); } };
PAGES.chat = function () { return pdlView('page.topic'); };
PAGES.home = function () { return pdlView('page.topic'); };

/* Opening a topic shows what it is; its channel is one switch away, and saying something goes there. */
A.hlTopic = function (d) {
  const from = HL.topic?.id, navInteraction = HL_NAV_INTERACTION;
  hlComposerPickerClose();
  if (HL_JUMP?.off == null || d.mid || HL_JUMP.topic.id !== d.id) hlCancelMessageJump();
  return hlSelectTopic(d.id, function (topic, switched) {
    const show = function () {
      if (d.mid) {
        hlShowConversation(topic.id);
        hlJumpToMessage(topic, d.mid, { instant: switched, unavailable: d.messageUnavailable, after: function (element) {
          d.afterMessage?.(element);
          if (d.openReply) hlOpenReply(d.mid);
          d.after?.();
        } });
      } else {
        hlClearMessageAddress();
        d.after?.();
      }
    };
    if (switched) {
      HL_NAV.expand = null;
      hlRevealTopic(d.id);
      if (hlTopicLocateFollow() && from !== d.id && navInteraction === HL_NAV_INTERACTION && !hlTopicFiltering()) {
        hlQueueTopicLocate(d.id, 'follow');
      }
      go('chat', { p: d.id, keep: true, after: show });
      return;
    }
    // Staying in this topic skips both the navigation reset and the new workbench visit.
    if (DRAWER_MEDIA.matches && (S.navOpen || S.panel)) {
      S.navOpen = false;
      if (S.panel) A.hlPanel();
      else render(true);
    }
    if (hlTopic(d.id)?.archivedAt != null && !S.folds[HL_TOPIC_FOLD]?.[HL_ARCHIVE_NODE]) {
      hlRevealTopic(d.id);
      render(true);
    }
    show();
  });
};
/* One more page of older messages in front of the ones already read; the promise says whether there are still more. */
function hlEarlier(t = HL.topic) {
  if (!t || !t.more) return Promise.resolve(false);
  if (t.earlierPromise) return t.earlierPromise;
  const before = t.before, view = t.chatView || 'floors';
  t.earlierLoading = true;
  const req = hlFetch('GET', '/api/topics/' + encodeURIComponent(t.id) + '/messages?view=' + view + '&before=' + before + '&summary=true').then(function (page) {
    if (t.earlierPromise !== req || t.before !== before || (t.chatView || 'floors') !== view) return t.more;
    hlSyncChanged(t);
    const byId = new Map(hlVisibleMessages(page).map(function (m) { return [m.id, m]; }));
    t.messages.forEach(function (m) { byId.set(m.id, m); });
    t.messages = Array.from(byId.values()).sort(function (a, b) { return a.seq - b.seq; });
    t.before = hlPageCursor(page, view) ?? before;
    t.more = page.length >= 50;
    hlStreamMarkDirty();
    if (typeof HL_RUN_VER !== 'undefined') HL_RUN_VER.touch('trace');
    return t.more;
  }).finally(function () {
    if (t.earlierPromise === req) {
      t.earlierPromise = null;
      t.earlierLoading = false;
    }
  });
  t.earlierPromise = req;
  return req;
}
A.hlChatViewToggle = function () {
  const t = HL.topic;
  if (!t) return;
  const next = (t.chatView || 'floors') === 'timeline' ? 'floors' : 'timeline';
  const sc = typeof streamRoot === 'function' ? streamRoot() : null;
  const prevAnchor = sc && typeof streamReadingPosition === 'function' ? streamReadingPosition(sc) : null;
  HL_TOPIC_CACHE.delete(t.id);
  t.resync?.controller.abort();
  delete t.resync;
  store.set(hlChatViewStoreKey(t.id), next);
  t.chatView = next;
  t.floorReads = new Set();
  t.earlierPromise = null;
  t.earlierLoading = false;
  t.viewSwitch?.controller.abort();
  const req = t.viewSwitch = { mode: next, controller: new AbortController() };
  return hlFetch('GET', '/api/topics/' + encodeURIComponent(t.id) + '/messages?view=' + next + '&summary=true', undefined, req.controller.signal).then(function (page) {
    if (HL.topic !== t || t.viewSwitch !== req) return;
    t.messages = hlVisibleMessages(page);
    t.before = hlPageCursor(page, next);
    t.more = page.length >= 50;
    if (next === 'floors') {
      Object.values(t.live || {}).forEach(function (turn) { if (turn.thread && turn.thread !== turn.messageId && !turn.threadDeleted) hlEnsureFloor(t, turn.thread); });
    }
    if (typeof hlStreamMarkDirty === 'function') hlStreamMarkDirty();
    render(true);
    if (prevAnchor === null) {
      if (typeof streamScrollTo === 'function') streamScrollTo(null);
    } else if (prevAnchor?.mid) {
      if (hlMessageIn(t, prevAnchor.mid)) {
        const target = hlVisibleRestoreTarget(t, prevAnchor.mid, prevAnchor.off);
        if (target && typeof streamScrollTo === 'function') streamScrollTo(target);
      } else {
        hlJumpToMessage(t, prevAnchor.mid, { instant: true, off: prevAnchor.off });
      }
    }
  }, function (e) {
    if (HL.topic === t && t.viewSwitch === req && !req.controller.signal.aborted) hlFail(e);
  }).finally(function () {
    if (t.viewSwitch === req) delete t.viewSwitch;
  });
};
function hlEarlierLoad(done) {
  const t = HL.topic;
  if (!t || !t.more) return false;
  if (t.earlierPromise) {
    if (done) t.earlierPromise.finally(done);
    return true;
  }
  const req = hlEarlier(t);
  render(true);
  req.then(function () {
    if (HL.topic === t) render(true);
  }, function (e) {
    if (HL.topic === t) { render(true); hlFail(e); }
  }).finally(function () { if (done) done(); });
  return true;
}
A.hlEarlier = function () { hlEarlierLoad(); };
if (typeof STREAM_OLDER !== 'undefined') STREAM_OLDER.load = hlEarlierLoad;
function hlEarlierReady(el) {
  if (!el || !el.isConnected || !el.hasAttribute('data-auto') || el._busy || !el.checkVisibility?.()) return false;
  if (HL.topic?.earlierPromise) return false;
  const sc = el.closest?.('.scroll');
  if (sc && sc.querySelector('[data-units-held]')) return false;
  return true;
}
function hlEarlierRun(el) {
  if (!hlEarlierReady(el)) return;
  el._busy = true;
  el._earlierRead = true;
  if (hlEarlierLoad(function () { el._busy = false; }) === false) {
    el._busy = false;
    el._earlierRead = false;
  }
}
if (typeof nearView === 'function') {
  nearView('.hl-earlier', function (el, near) {
    if (!near) { el._earlierRead = false; return; }
    if (el._earlierRead) return;
    hlEarlierRun(el);
  });
}
/* 已经在附近还在往上翻：接着读更早的一页（附近的通知只在进出附近时来一次，读完还停在附近就靠这里）。
   往上翻 = 滚轮往上（滚到顶时没有滚动事件），或者消息流往上滚了（触摸拖动、惯性、回弹、键盘）。手机上没有滚轮，只认滚轮时读完一页还停在顶上就再也不读了。
   只认往上：读完后引擎补偿位置是往下挪，不会连着触发 */
function hlEarlierNudge(sc) {
  const el = sc && sc.querySelector('.hl-earlier');
  if (el && el.__near) hlEarlierRun(el);
}
document.addEventListener('wheel', function (e) {
  if (e.deltaY < 0) hlEarlierNudge(e.target?.closest?.('#stream'));
}, { passive: true });
const HL_STREAM_TOP = new WeakMap();
document.addEventListener('scroll', function (e) {
  const sc = e.target;
  if (sc?.id !== 'stream') return;
  const was = HL_STREAM_TOP.get(sc), st = sc.scrollTop;
  HL_STREAM_TOP.set(sc, st);
  if (was != null && st < was) hlEarlierNudge(sc);
}, { capture: true, passive: true });
function hlSelectableMessage(topic, message) {
  return message.seq != null && message.status !== 'processing' && !topic.live?.[message.id];
}
function hlSelectedMessages(topic) {
  return topic?.selection ? topic.messages.filter((m) => topic.selection.ids.has(m.id) && hlSelectableMessage(topic, m)) : [];
}
A.hlSelectMessages = function () {
  if (!HL.topic) return;
  HL.topic.selection = { ids: new Set(), anchor: '' };
  hlStreamMarkDirty(); render(true);
};
A.hlSelectDone = function () {
  if (!HL.topic?.selection) return;
  delete HL.topic.selection;
  hlStreamMarkDirty(); render(true);
};
A.streamPick = function (d, _el, event) {
  const t = HL.topic, selection = t?.selection;
  if (!selection) return;
  const keys = hlStreamPlanCurrent(t, false).entries.filter((entry) => entry.kind === 'msg' && hlSelectableMessage(t, entry.x.m))
    .map((entry) => entry.mid);
  const at = keys.indexOf(d.mid), anchor = event?.shiftKey ? keys.indexOf(selection.anchor) : -1;
  if (at < 0) return;
  const range = anchor < 0 ? [d.mid] : keys.slice(Math.min(at, anchor), Math.max(at, anchor) + 1);
  const add = !selection.ids.has(d.mid);
  for (const id of range) { if (add) selection.ids.add(id); else selection.ids.delete(id); }
  if (anchor < 0) selection.anchor = d.mid;
  hlStreamMarkDirty(); render(true);
};
