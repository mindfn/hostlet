/* Data layer: reads over fetch, pushes over server-sent events. Everything the pages show is in HL. */
'use strict';
const HL_VER = pdlKeyed('hl');
const HL_TOPIC_VER = pdlKeyed('hlTopic');
const HL_VIEW_CAPS = pdlKeyed('hlViewCaps');
const HL_CHAT = pdlKeyed('hlChat');
const HL_LIVE = pdlKeyed('hlLive');
const HL_RUN_VER = pdlKeyed('hlRun');
const HL_DELETED_VER = pdlKeyed('hlDeleted');
const HL_ATTENTION_VER = pdlKeyed('hlAttention');
const HL_TOPIC_LOCAL_VER = pdlKeyed('hlTopicLocal');
function hlReactiveObj(target, ver, specs) {
  Object.keys(specs).forEach(function (prop) {
    const cfg = specs[prop], key = cfg.key || prop, store = cfg.ver || ver;
    let val = cfg.init;
    Object.defineProperty(target, prop, {
      enumerable: true,
      configurable: true,
      get: function () { store.get(key); return val; },
      set: function (next) {
        if (Object.is(val, next)) return;
        val = next;
        store.touch(key);
      },
    });
  });
  return target;
}
// The active topic counts towards the five. This map is never a resource holder or a subscription.
const HL_TOPIC_CACHE = new Map();
let HL_TOPIC_RAW = null;
const HL = hlReactiveObj({ topics: new Map() }, HL_VER, {
  trash: { init: [] },
  members: { init: [] },
  adapters: { init: [] },
  owner: { init: { id: 'owner', kind: 'person', name: '', handle: 'me', enabled: true } },
  drafts: { init: [] },
  ready: { init: false },
});
Object.defineProperty(HL, 'topic', {
  enumerable: true,
  configurable: true,
  get: function () { HL_CHAT.get('topic'); return HL_TOPIC_RAW; },
  set: function (next) {
    if (Object.is(HL_TOPIC_RAW, next)) return;
    if (HL_TOPIC_RAW?.visit) hlLeaveTopic(HL_TOPIC_RAW);
    HL_TOPIC_RAW = next;
    HL_CHAT.touch('topic');
  },
});
function hlTopicRaw() { return HL_TOPIC_RAW; }
/* What is open on screen (popups): kept where the engine watches, so opening and closing draws only what changed. */
const HU = pdlTrack({ pop: null, extQ: { plugins: '' }, extSel: { plugins: '' }, extCatalogLimit: 20, reply: null, quote: '', composeRefs: {}, composeLocal: false, forward: null, topicQ: '', newText: localStorage.getItem('hostlet.newDraft') || '', newSending: false, newParent: '', newFrom: null, mainTabs: {}, runSessionKey: '', runSessionTopic: '', hiddenViewNotices: {} }, 'HU');
/* What a person sees fail here (a request refused, a script error) is told to the host, which writes it to its log:
   a member asked to look into it reads the same thing, and can call the same route again. */
/* Which browser the page runs in, for the host's log: the brand and major version, and the system. */
function hlClientLabel() {
  const ua = navigator.userAgent || '', data = navigator.userAgentData;
  const brand = data?.brands?.find(function (b) { return !/not.?a.?brand|chromium/i.test(b.brand); });
  const named = brand ? brand.brand + ' ' + brand.version
    : (/Electron\/(\d+)/.exec(ua) && 'Electron ' + RegExp.$1) || (/Firefox\/(\d+)/.exec(ua) && 'Firefox ' + RegExp.$1)
      || (/Edg\/(\d+)/.exec(ua) && 'Edge ' + RegExp.$1) || (/Chrome\/(\d+)/.exec(ua) && 'Chrome ' + RegExp.$1)
      || (/Version\/(\d+)[^ ]* (Mobile\/\S+ )?Safari/.exec(ua) && 'Safari ' + RegExp.$1) || 'unknown';
  const system = data?.platform || (/iPhone|iPad/.test(ua) ? 'iOS' : /Mac OS X/.test(ua) ? 'macOS' : /Windows/.test(ua) ? 'Windows' : /Android/.test(ua) ? 'Android' : /Linux/.test(ua) ? 'Linux' : '');
  return [named, system].filter(Boolean).join(' · ');
}
function hlReport(kind, message) { try { fetch('/api/console/report', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ kind: kind, message: String(message).slice(0, 600), where: location.hash || '#', client: hlClientLabel() }) }).catch(function () {}); } catch (e) { /* telling the host must never be what breaks the page */ } }
ENGINE_PARTS.report = hlReport;
/* Keyed row stores for execution rows (strictly follow tracked-source invariant). */
const HL_RUN_MEMBER_ROW = pdlKeyed('hlRunMember');
const HL_RUN_MEMBER_SNAP = new Map();
function hlRunTouchMember(memberId) { if (memberId) HL_RUN_MEMBER_ROW.touch('m:' + memberId); }
function hlRunTouchAll() { HL_RUN_MEMBER_ROW.touchAll(); }
function hlRunSyncParticipants(participants) {
  const seen = new Set();
  for (const p of (participants || [])) {
    const k = 'm:' + p.memberId, j = JSON.stringify(p);
    seen.add(k);
    if (HL_RUN_MEMBER_SNAP.get(k) !== j) {
      HL_RUN_MEMBER_SNAP.set(k, j);
      HL_RUN_MEMBER_ROW.touch(k);
    }
  }
  for (const k of Array.from(HL_RUN_MEMBER_SNAP.keys())) {
    if (!seen.has(k)) { HL_RUN_MEMBER_SNAP.delete(k); HL_RUN_MEMBER_ROW.touch(k); }
  }
}
const HL_STREAM_ROW = pdlKeyed('hlStreamRow');
const HL_LIVE_ACTIVITY_MS = 30000;
let HL_STREAM_FAST = false, HL_STREAM_DIRTY = false, HL_MEMBERS_VER = 0, HL_OWNER_VER = 0, HL_LIVE_ACTIVITY_RANK = 0;
function hlLatestSavedSeq(t) {
  let max = 0;
  for (const m of (t?.messages || [])) {
    if (m.seq != null && m.seq > max) max = m.seq;
  }
  for (const turn of Object.values(t?.live || {})) {
    if (turn._actSeq != null && turn._actSeq > max) max = turn._actSeq;
  }
  return max;
}
function hlSeqAtTime(t, at) {
  let max = 0;
  const hasAt = typeof at === 'number' && isFinite(at);
  for (const m of (t?.messages || [])) {
    if (m.seq == null) continue;
    if (!hasAt || m.createdAt == null || m.createdAt <= at) {
      if (m.seq > max) max = m.seq;
    }
  }
  return max;
}
/* Live activity tuple (seq, liveAt, rank): saved messages carry liveAt=0; running turns carry liveAt>=1 and
   advance their activity anchor only on start or after HL_LIVE_ACTIVITY_MS without adding any timer. */
function hlLiveActivity(t, turn) {
  const seq = turn._actSeq != null ? turn._actSeq : hlSeqAtTime(t, turn.startedAt);
  const at = turn._actAt != null ? turn._actAt : (turn.startedAt ?? 0);
  return { seq: seq, liveAt: at > 0 ? at : 1, rank: turn._actRank || 0 };
}
function hlCompareActivity(a, b) {
  return (a.seq - b.seq) || (a.liveAt - b.liveAt) || ((a.rank || 0) - (b.rank || 0));
}
function hlLiveStampActivity(t, turn, now) {
  const ts = typeof now === 'number' ? now : Date.now();
  turn._actSeq = hlLatestSavedSeq(t);
  turn._actAt = ts;
  turn._actRank = ++HL_LIVE_ACTIVITY_RANK;
}
function hlLiveTouchActivity(t, turn, now) {
  if (!t || !turn) return false;
  const ts = typeof now === 'number' ? now : Date.now();
  const baseAt = turn._actAt != null ? turn._actAt : Math.min(ts, turn.startedAt ?? ts);
  if (ts - baseAt < HL_LIVE_ACTIVITY_MS) return false;
  const prev = hlLiveActivity(t, turn);
  const latestSeq = hlLatestSavedSeq(t);
  let moved = latestSeq > prev.seq;
  if (!moved) {
    for (const other of Object.values(t.live || {})) {
      if (other === turn || other.messageId === turn.messageId) continue;
      if (hlCompareActivity(hlLiveActivity(t, other), prev) >= 0) { moved = true; break; }
    }
  }
  turn._actSeq = Math.max(prev.seq, latestSeq);
  turn._actAt = ts;
  turn._actRank = ++HL_LIVE_ACTIVITY_RANK;
  return moved;
}
function hlSameValue(a, b) {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!hlSameValue(a[i], b[i])) return false;
    return true;
  }
  const ka = Object.keys(a), kb = Object.keys(b);
  if (ka.length !== kb.length) return false;
  for (const k of ka) {
    if (!Object.prototype.hasOwnProperty.call(b, k) || !hlSameValue(a[k], b[k])) return false;
  }
  return true;
}
function hlIsSimpleStreamPart(p) {
  return !!p && (p.type === 'text' || p.type === 'thinking' || p.type === 'tool');
}
function hlHasStructuredPartChange(prev, next) {
  const a = prev || [], b = next || [], n = Math.max(a.length, b.length);
  for (let i = 0; i < n; i++) {
    if (hlSameValue(a[i], b[i])) continue;
    if (!hlIsSimpleStreamPart(a[i]) || !hlIsSimpleStreamPart(b[i])) return true;
  }
  return false;
}
function hlStreamMarkDirty() { HL_STREAM_DIRTY = true; HL_STREAM_FAST = false; }
function hlStreamTouch(mid) { if (mid) HL_STREAM_ROW.touch(mid); }
function hlStreamTouchFast(mid) {
  if (mid) HL_STREAM_ROW.touch(mid);
  if (!HL_STREAM_DIRTY) HL_STREAM_FAST = true;
}
function hlStreamTouchAll() {
  hlStreamMarkDirty();
  HL_STREAM_ROW.touchAll();
}
function hlDraftHasContent(d) {
  return !!(d && typeof d !== 'string' && (String(d.text || '').trim() || (Array.isArray(d.refs) && d.refs.length)));
}
function hlFetch(method, path, body, signal) {
  const request = { headers: body ? { 'content-type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined, signal: signal };
  const gate = method === 'GET' ? hlSubscribe() : null;
  return gate ? gate.then(function () { return hlRequest(method, path, request); }) : hlRequest(method, path, request);
}
/* What this page takes, said to the host (PUT /api/events/subscription) so that the rest of its pushes stop reaching
   it: the events it listens to (HL_EVENTS.names, and the resources it holds) and the topics it looks at (the topic
   open or being opened, the topics of the lists it holds: a scoped resource held or in its grace period, a plugin read
   it shows). The stream opens with what it takes then in its address (hlConnect); it is said again when the events
   listened to change, before every read and after every render. A read waits until a changed set has been said, so
   what is pushed after it is read reaches the page; what was pushed before it the read brings. */
let hlSubClient = '', hlSubSaid = '', hlSubOpened = '', hlSubGate = null, hlSubOpening = '', hlSubSoon = false;
/* The topic a pushed scope belongs to, as the host works it out (scopeTopic in src/core/push.ts). */
function hlScopeTopic(scope) {
  scope = String(scope ?? '');
  const params = new URLSearchParams(scope), named = scope.includes('=') ? ['topicId', 'id', 'topic'].map(function (key) { return params.get(key) ?? ''; }) : [scope];
  return named.find(function (id) { return id.startsWith('top_') || webAway(id) === id && id; }) ?? '';
}
function hlSubscriptionWanted() {
  const topics = new Set(), events = new Set(HL_EVENTS.names());
  if (HL.topic?.id) topics.add(HL.topic.id);
  if (hlSubOpening) topics.add(hlSubOpening);
  if (S.dialog?.kind === 'hlTopicSet' && HU.topicSet?.id) topics.add(HU.topicSet.id);
  HL_RESOURCES.forEach(function (resource) { if (resource.watching(topics)) events.add(resource.name); });
  if (typeof plugWatchedTopics === 'function') plugWatchedTopics(topics);
  return { topics: [...topics].sort(), events: [...events].sort() };
}
function hlSubscribe() {
  if (!hlSubClient) return hlSubGate;
  const want = hlSubscriptionWanted(), said = JSON.stringify(want);
  if (said === hlSubSaid) return hlSubGate;
  hlSubSaid = said;
  const gate = new Promise(function (resolve) { resolve(hlFetch('PUT', '/api/events/subscription', { client: hlSubClient, topics: want.topics, events: want.events })); })
    .catch(function () { if (hlSubSaid === said) hlSubSaid = ''; })   /* said again with the next read or render */
    .then(function () { if (hlSubGate === gate) hlSubGate = null; });
  hlSubGate = gate;
  return gate;
}
/* An event listened to first or no more, or a held list that lapsed: said once for all that changed in this task. */
function hlSubscribeSoon() {
  if (hlSubSoon) return;
  hlSubSoon = true;
  queueMicrotask(function () { hlSubSoon = false; hlSubscribe(); });
}
const HL_EVENTS = hlPushStream(hlSubscribeSoon);
onRender(function () { hlSubscribe(); });
let hlLocalFilePickerOpen = false;
let hlBrowserFilePickerSeq = 0;
async function hlPickFileSources({ title, accept = '', multiple = false, bytes = false } = {}, signal) {
  if (signal?.aborted) return [];
  const address = location.hash;
  if (!bytes && webLocalConsole()) {
    if (hlLocalFilePickerOpen) return [];
    hlLocalFilePickerOpen = true;
    try {
      const sources = await hlFetch('POST', '/api/console/files/pick', { title, accept, multiple });
      return location.hash === address && !signal?.aborted ? sources : [];
    } finally {
      hlLocalFilePickerOpen = false;
    }
  }
  const seq = ++hlBrowserFilePickerSeq;
  const files = await PLATFORM.selectFiles({ accept, multiple, signal });
  return seq === hlBrowserFilePickerSeq && location.hash === address && !signal?.aborted
    ? files.map(function (file) { return { file }; })
    : [];
}
function hlRequest(method, path, request) {
  return span('http.client', { method: method }, function (traceparent) {
    if (traceparent && new URL(path, location.origin).origin === location.origin) {
      request = { ...request, headers: new Headers(request.headers) };
      request.headers.set('traceparent', traceparent);
    }
    return fetch(path, { ...request, method })
      .then(function (res) {
        // A 200 can still lose its body in transit. Let the caller handle the failed read.
        if (res.ok) return res.status === 204 ? {} : res.json();
        return res.json().catch(function () { return {}; }).then(function (data) {
          if (res.status === 401 && data.redirect === '/') {
            location.replace('/');
            throw Object.assign(new Error(data.error), { status: 401 });
          }
          const msg = data.i18n && typeof tcText === 'function' ? tcText(data.i18n, data.error || res.statusText) : (data.error || res.statusText);
          hlReport('request', method + ' ' + path + ' → ' + res.status + ' ' + (data.error || res.statusText));
          throw Object.assign(new Error(msg), { status: res.status, i18n: data.i18n, data: data });
        });
      },
        function (e) { if (!request.signal?.aborted) hlReport('request', method + ' ' + path + ' → ' + tc('hl.common.networkFail', (e && e.message) || e)); throw e; });
  });
}
window.addEventListener('error', function (e) { hlReport('script', (e.message || '') + (e.filename ? ' @ ' + e.filename.replace(location.origin, '') + ':' + e.lineno : '')); });
window.addEventListener('unhandledrejection', function (e) { const r = e.reason; hlReport('script', 'unhandled: ' + ((r && (r.stack || r.message)) || r)); });
function hlFail(error) { toast(error && error.i18n && typeof tcText === 'function' ? tcText(error.i18n, error.message) : String((error && error.message) || error)); }
function hlMember(id) { return HL.members.find(function (m) { return m.id === id; }); }
function hlSetOwner(owner) {
  if (HL.owner.handle !== owner.handle || HL.owner.name !== owner.name || HL.owner.avatarPath !== owner.avatarPath) {
    HL_OWNER_VER++;
    hlMdInvalidate();
    if (typeof HL_NAV_ROW !== 'undefined') HL_NAV_ROW.touchAll();
    hlStreamTouchAll();
  }
  Object.assign(HL.owner, { avatarPath: undefined }, owner);
  HL_VER.touch('owner');
}
function hlTopic(id) {
  if (!id) return undefined;
  HL_TOPIC_VER.get(id);
  return HL.topics.get(id);
}
function hlTopicMetaChanged(prev, next) {
  if (!prev) return true;
  if (prev.deletedAt !== next.deletedAt || prev.title !== next.title || prev.pinned !== next.pinned
      || prev.archivedAt !== next.archivedAt || prev.parentId !== next.parentId
      || JSON.stringify(prev.routing) !== JSON.stringify(next.routing) || prev.visibility !== next.visibility
      || prev.dir !== next.dir || prev.path !== next.path
      || prev.plugin !== next.plugin || prev.system !== next.system) return true;
  return JSON.stringify(prev.caps) !== JSON.stringify(next.caps)
    || JSON.stringify(prev.view) !== JSON.stringify(next.view)
    || JSON.stringify(prev.tags) !== JSON.stringify(next.tags)
    || JSON.stringify(prev.refs) !== JSON.stringify(next.refs)
    || JSON.stringify(prev.members) !== JSON.stringify(next.members);
}
/* Whether this host's own work can be put in a topic (offered as a place to file, move or forward something to). */
function hlHostsWork(topic) { return topic.archivedAt == null && !webAway(topic.id); }
function hlRememberTopic(topic) {
  const prev = HL.topics.get(topic.id);
  const oldParent = prev?.parentId;
  if (topic.deletedAt != null || prev?.archivedAt !== topic.archivedAt) HL_TOPIC_CACHE.delete(topic.id);
  if (topic.deletedAt != null) HL.topics.delete(topic.id);
  else HL.topics.set(topic.id, topic);
  if (hlTopicMetaChanged(prev, topic)) HL_TOPIC_VER.touch(topic.id);
  if (!prev || topic.deletedAt != null) HL_TOPIC_VER.touchStruct();
  const changed = !prev || prev.title !== topic.title || prev.order !== topic.order || prev.archivedAt !== topic.archivedAt
    || prev.parentId !== topic.parentId || prev.lastActiveAt !== topic.lastActiveAt || prev.deletedAt !== topic.deletedAt;
  if (changed) {
    if (typeof hlNavTouchPath === 'function') {
      hlNavTouchPath(topic.id);
      if (oldParent && oldParent !== topic.parentId) hlNavTouchPath(oldParent);
    }
  }
}
/* A response issued before a deletion can still be in flight when the push arrives. */
const HL_DELETED = new Set();
function hlMarkDeletedRefs(m) {
  if (HL_DELETED.has(m.replyTo)) m.replyToDeleted = true;
  if (HL_DELETED.has(m.thread)) m.threadDeleted = true;
  return m;
}
function hlVisibleMessages(items) { return items.filter(function (m) { return !HL_DELETED.has(m.id); }).map(hlMarkDeletedRefs); }
function hlVisibleUnread(items) { return items.filter(function (m) { return !HL_DELETED.has(m.messageId); }); }
/* A stalled item goes with its message; once the failed reply is deleted it has nowhere to open. */
function hlVisibleStalled(items) {
  return hlVisibleUnread(items || []).map(function (item) {
    if (!item.replyId || !HL_DELETED.has(item.replyId)) return item;
    const { replyId, ...kept } = item;
    return kept;
  });
}
function hlQueuedRetries(items, live) {
  return Object.fromEntries((items || []).filter(function (item) {
    return !HL_DELETED.has(item.replyId) && !live[item.replyId];
  }).map(function (item) { return [item.replyId, item]; }));
}
function hlUpdateMessage(t, m) {
  if (HL_DELETED.has(m.id)) return false;
  const at = t.messages.findIndex(function (was) { return was.id === m.id; });
  const current = t.live[m.id]?.turnId || t.messages[at]?.turnId;
  if (current && current !== m.turnId) return false;
  hlMarkDeletedRefs(m);
  if (at >= 0) {
    if (typeof hlPartAcceptUpdate === 'function' && !hlPartAcceptUpdate(t.messages[at], m)) return false;
    t.messages[at] = m;
  }
  else {
    const loadedFloor = (t.chatView || 'floors') === 'floors' && m.thread && t.messages.some(function (was) { return was.id === m.thread || was.thread === m.thread; });
    if (m.seq == null || (t.before != null && m.seq < t.before && !loadedFloor)) return false;
    const next = t.messages.findIndex(function (was) { return was.seq > m.seq; });
    t.messages.splice(next < 0 ? t.messages.length : next, 0, m);
  }
  if (typeof hlChatFindSettled === 'function') hlChatFindSettled(m);
  return true;
}
function hlMsgRemoved(d) {
  if (HL_DELETED.has(d.id)) return;
  HL_DELETED.add(d.id);
  HL_DELETED_VER.touch(d.id);
  const here = HL.topic?.id === d.topicId;
  const t = here ? HL.topic : HL_TOPIC_CACHE.get(d.topicId);
  if (t) {
    hlSyncChanged(t);
    const droppedLive = t.live[d.id];
    t.messages = hlVisibleMessages(t.messages);
    if (droppedLive && typeof hlKeepTurnFloorTriggers === 'function') hlKeepTurnFloorTriggers(t, droppedLive);
    delete t.live[d.id];
    delete t.queuedRetries?.[d.id];
    Object.values(t.live).forEach(hlMarkDeletedRefs);
    t.unread = hlVisibleUnread(t.unread);
    t.stalled = hlVisibleStalled(t.stalled);
    if (t.reading?.mid === d.id) t.reading = null;
  }
  if (here) {
    hlStreamMarkDirty();
    hlRunTouchAll();
    HL_RUN_VER.touch('turns');
    HL_RUN_VER.touch('trace');
    let targetCleared = false;
    if (HU.quote === d.id) { HU.quote = ''; HU.composeLocal = false; targetCleared = true; }
    if (HU.floor && (HU.floor.mid === d.id || HU.floor.thread === d.id)) { HU.floor = null; HU.composeLocal = false; targetCleared = true; }
    if (targetCleared) {
      if (typeof hlDropDeletedDraftTarget === 'function') hlDropDeletedDraftTarget(t, d.id);
      else if (typeof hlSyncDraftTarget === 'function') hlSyncDraftTarget(t);
    }
    if (typeof hlTrajForgetMid === 'function') hlTrajForgetMid(d.id);
    else { if (HU.trajFocus === d.id) { HU.trajFocus = ''; HU.trajPick = ''; } }
  } else if (typeof hlDropDeletedDraftTarget === 'function' && hlDraftWrites.has(d.topicId)) {
    hlDropDeletedDraftTarget(d.topicId, d.id);
  }
}
/* A resource: one kind of data the host serves (see Push.collection / Push.scoped), cached on this page by key and
   kept in step from pushes. A push carries items in the query's own shape, so nothing is fetched again; only a
   reconnect, which may have missed changes, reads what is held once more. Every part of the page shares one cache per
   resource name, and combines resources by id for what it shows.
   spec: `read(scope)` the query; `key(item)` (default `item.id`); `readIds(ids, scope)` a query by ids, which enables
   `ensure`; `scoped` when the query is asked within a scope (a topic); `byTopic: false` when what is pushed of it also
   comes without the page looking at that topic (see ScopedSpec); `resident` for data the shell always shows.
   Anything else is kept while some holder says it is in use (a view that is shown) or it was asked for lately; once
   neither holds for a while, the next push or reconnect drops it instead of keeping it in step. */
const HL_RESOURCES = new Map();
const HL_RESOURCE_GRACE_MS = 30000;
/* How many resources are telling their listeners of a change. What a listener reads then (of any resource) only looks
   at what is held: it does not hold it longer, bring back one let go, or start a read. A view that reads several lists
   on every change would otherwise keep all of them held, and pushed to a page that no longer shows them. What the
   page draws meanwhile (a listener that renders) is asked for as usual. */
let HL_RESOURCE_TELLING = 0;
function hlResourceAsked() { return !HL_RESOURCE_TELLING || (typeof RENDER_ACTIVE !== 'undefined' && RENDER_ACTIVE); }
/* `owner` is the plugin that defines it ('' for the console itself). Only its owner may define it again while active;
   once the owning plugin stops and releases it, another plugin may claim and define the same resource name. */
function hlResource(name, spec, owner = '') {
  const known = HL_RESOURCES.get(name);
  if (known) {
    if (spec) {
      if (known.owner !== null && known.owner !== owner) {
        throw new Error('resource ' + name + ' is defined by ' + (known.owner ? 'plugin ' + known.owner : 'the console'));
      }
      const switched = known.owner !== owner;
      known.owner = owner;
      known.define(spec, switched);
    }
    return known;
  }
  if (!spec) throw new Error('unknown resource: ' + name);
  let def = spec;
  const ver = pdlKeyed('res:' + name);
  const keyOf = function (item) { return def.key ? def.key(item) : item.id; };
  const states = new Map(), listeners = new Set(), holders = new Set();
  const resourceAbort = new AbortController();
  const scopeOf = function (scope) { return def.scoped ? String(scope ?? '') : ''; };
  const notify = function (state, change, prevItems) {
    ver.touch(scopeOf(state.scope));
    HL_RESOURCE_TELLING++;
    try {
      listeners.forEach(function (fn) {
        try { fn(state.items, change, state.scope, prevItems); } catch (error) { console.error(error); }
      });
    } finally { HL_RESOURCE_TELLING--; }
  };
  const index = function (state) { state.byKey = new Map(state.items.map(function (item) { return [keyOf(item), item]; })); };
  /* A state that was read whole takes every pushed item; one filled only by ids (ensure) keeps in step what it holds
     or asked for, and is not filled with the rest of the host's rows. */
  const apply = function (state, change) {
    if (change.op === 'replace') {
      state.items = (change.items || []).slice();
      state.missing.clear();
    } else if (change.op === 'remove') {
      const gone = new Set(change.ids || []);
      state.items = state.items.filter(function (item) { return !gone.has(keyOf(item)); });
    } else if (change.op === 'upsert') {
      const next = new Map();
      (change.items || []).forEach(function (item) {
        const k = keyOf(item);
        if (state.ready || state.byKey.has(k) || state.missing.has(k) || state.pending.has(k)) next.set(k, item);
      });
      if (!next.size) return false;
      state.items = state.items.map(function (item) { const k = keyOf(item), n = next.get(k); if (n) next.delete(k); return n || item; });
      next.forEach(function (item) { state.items.push(item); });
      (change.items || []).forEach(function (item) { state.missing.delete(keyOf(item)); });
    } else return false;
    index(state);
    return true;
  };
  const stateFor = function (scope, create) {
    const k = scopeOf(scope);
    let state = states.get(k);
    if (!state && create) {
      state = { scope: def.scoped ? k : undefined, items: [], byKey: new Map(), ready: false, reading: 0, inFlight: null, queued: [], missing: new Set(), asking: null, pending: new Map(), byIds: 0, heldAt: Date.now() };
      states.set(k, state);
    }
    return state;
  };
  /* Still worth keeping in step: resident, held by something shown, or asked for within the grace period. */
  const alive = function (k, state) {
    if (def.resident) return true;
    const now = Date.now();
    let held = false;
    holders.forEach(function (inUse) { try { if (!held && inUse(state.scope)) held = true; } catch (_) {} });
    if (held) state.heldAt = now;
    if (now - state.heldAt < HL_RESOURCE_GRACE_MS) return true;
    states.delete(k);
    ver.touch(k);
    hlSubscribeSoon();   /* the page may take it no more */
    return false;
  };
  /* Pushes that arrive while a read is on its way are kept and replayed on top of the snapshot it returns, so a read
     never wipes out a change pushed meanwhile. A read overtaken by a later one (or by the plugin that defines the
     resource being loaded again) writes nothing. */
  const read = function (state, fresh) {
    const mine = ++state.reading;
    state.queued = [];
    const settle = function () { if (mine === state.reading) { state.inFlight = null; state.queued = []; } };
    state.inFlight = new Promise(function (resolve) { resolve(def.read(state.scope, { fresh: !!fresh })); }).then(function (list) {
      if (mine !== state.reading || states.get(scopeOf(state.scope)) !== state) return settle();
      const prevItems = state.items;
      state.items = Array.isArray(list) ? list.slice() : [];
      state.missing.clear();
      state.ready = true;
      index(state);
      state.queued.forEach(function (change) { apply(state, change); });
      settle();
      notify(state, { op: 'replace', items: state.items, scope: state.scope }, prevItems);
    }, function (error) { settle(); throw error; });   /* a failed read keeps what the page holds; the next reconnect reads again */
    return state.inFlight;
  };
  /* What a state filled only by ids holds is asked for again by those ids (after a reconnect, or on request). */
  const reread = function (state) {
    const mine = ++state.byIds;
    const ids = [...state.byKey.keys()];
    state.missing.clear();
    if (!ids.length) return Promise.resolve();
    return Promise.resolve(def.readIds(ids, state.scope)).then(function (found) {
      if (mine !== state.byIds || states.get(scopeOf(state.scope)) !== state) return;
      const prevItems = state.items;
      state.items = Array.isArray(found) ? found.slice() : [];
      index(state);
      ids.forEach(function (id) { if (!state.byKey.has(id)) state.missing.add(id); });
      notify(state, { op: 'replace', items: state.items, scope: state.scope }, prevItems);
    });
  };
  const load = function (scope) {
    const state = stateFor(scope, true);
    state.heldAt = Date.now();
    if (!def.read) return Promise.resolve();
    if (state.ready && !state.inFlight) return Promise.resolve();
    return state.inFlight || read(state);
  };
  /* Asked for without waiting: starts the first read when there is a query for the whole list. */
  const touch = function (scope) {
    const state = stateFor(scope, true);
    state.heldAt = Date.now();
    if (def.read && !state.reading) load(scope).catch(function () {});
    return state;
  };
  /* Its pushes are taken while the page holds some of it (watching), not because it listens to them. */
  HL_EVENTS.listen(name, function (change) {
    if (!change) return;
    if (change.op === 'stale') return again(change.topic);
    const state = stateFor(change.scope, false);
    if (!state || !alive(scopeOf(change.scope), state)) return;   /* nobody on this page holds that list */
    if (state.inFlight) state.queued.push(change);
    if (!state.ready && def.read && state.reading) return;   /* the read on its way brings it */
    const prevItems = state.items;
    if (apply(state, change)) notify(state, change, prevItems);
  }, { counted: false, signal: resourceAbort.signal });
  /* What was read is read again: pushes were missed meanwhile. All of it, or only what is of one topic. */
  const again = function (topic) {
    states.forEach(function (state, k) {
      if ((topic && !(def.scoped && hlScopeTopic(state.scope) === topic)) || !alive(k, state)) return;
      if (def.read && state.reading) read(state).catch(function () {});
      else if (def.readIds && state.byKey.size) reread(state).catch(function () {});
    });
  };
  HL_EVENTS.listen('push.connected', function () { again(); }, { signal: resourceAbort.signal });
  const disposeIfUnused = function () {
    if (resource.owner !== null || listeners.size || holders.size) return;
    if (HL_RESOURCES.get(name) !== resource) return;
    HL_RESOURCES.delete(name);
    resourceAbort.abort();
    const hadStates = states.size > 0;
    states.clear();
    if (hadStates) hlSubscribeSoon();
  };
  const resource = {
    name: name,
    owner: owner,
    /* A plugin loaded again (or a replacement owner taking over): reads still on their way were asked by the old one
       and are asked again; a new owner also refreshes already-loaded states. */
    define: function (next, switched) {
      def = next;
      states.forEach(function (state) {
        if ((state.inFlight || (switched && (state.ready || state.reading))) && def.read) read(state).catch(function () {});
      });
    },
    release: function (who) {
      if (resource.owner !== who) return;
      resource.owner = null;
      disposeIfUnused();
    },
    /* What is held for the scope (empty until the first read returns; asking starts that read). */
    list: function (scope) { ver.get(scopeOf(scope)); return (hlResourceAsked() ? touch(scope) : stateFor(scope, false))?.items || []; },
    peek: function (scope) { return stateFor(scope, false)?.items || []; },
    ready: function (scope) { ver.get(scopeOf(scope)); return !!stateFor(scope, false)?.ready; },
    load: load,
    again: again,
    /* Read again on request (a reload the person asked for, or after a failed read). */
    refresh: function (scope) {
      const state = stateFor(scope, true);
      state.heldAt = Date.now();
      return def.read ? read(state, true) : reread(state);
    },
    get: function (id, scope) {
      ver.get(scopeOf(scope));
      const state = hlResourceAsked() ? touch(scope) : stateFor(scope, false);
      return id == null || !state ? undefined : state.byKey.get(id);
    },
    /* Fetch the ids not held yet in one query by ids (asked together within a tick). An id on its way is not asked
       again; one the query does not return is remembered as missing until a push or a fresh read brings it. */
    ensure: function (ids, scope) {
      if (!def.readIds) return Promise.reject(new Error('resource ' + name + ' has no query by ids'));
      const state = stateFor(scope, true);
      state.heldAt = Date.now();
      const asked = [], want = [];
      (ids || []).forEach(function (id) {
        if (id == null || state.byKey.has(id) || state.missing.has(id)) return;
        if (state.pending.has(id)) asked.push(state.pending.get(id));
        else if (state.asking?.ids.has(id)) asked.push(state.asking.promise);
        else want.push(id);
      });
      if (want.length && !state.asking) {
        const asking = state.asking = { ids: new Set(), promise: null };
        asking.promise = Promise.resolve().then(function () {
          state.asking = null;
          const batch = [...asking.ids];
          const request = Promise.resolve(def.readIds(batch, state.scope)).then(function (found) {
            if (states.get(scopeOf(state.scope)) !== state) return;
            const items = (Array.isArray(found) ? found : []).filter(function (item) { return state.pending.get(keyOf(item)) === request; });
            const got = new Set(items.map(keyOf));
            batch.forEach(function (id) { if (!got.has(id) && state.pending.get(id) === request && !state.byKey.has(id)) state.missing.add(id); });
            const fresh = items.filter(function (item) { return !state.byKey.has(keyOf(item)); });
            if (fresh.length) {
              fresh.forEach(function (item) { state.items.push(item); });
              index(state);
              notify(state, { op: 'upsert', items: fresh, scope: state.scope });
            }
          }).finally(function () {
            batch.forEach(function (id) { if (state.pending.get(id) === request) state.pending.delete(id); });
          });
          batch.forEach(function (id) { state.pending.set(id, request); });
          return request;
        });
      }
      if (want.length) {
        want.forEach(function (id) { state.asking.ids.add(id); });
        asked.push(state.asking.promise);
      }
      return Promise.all(asked).then(function () {});
    },
    /* fn(items, change, scope) after every change to what is held, the first read included. What is already held
       when it starts listening (a plugin loaded again) comes to it as a replace at once. Returns off(). */
    on: function (fn) {
      listeners.add(fn);
      states.forEach(function (state) {
        if (state.ready || state.items.length) try { fn(state.items, { op: 'replace', items: state.items, scope: state.scope }, state.scope); } catch (error) { console.error(error); }
      });
      return function () {
        listeners.delete(fn);
        disposeIfUnused();
      };
    },
    /* Whether the page still holds some of it (held, or in its grace period); adds the topics of the scopes held. */
    watching: function (topics) {
      let any = false;
      states.forEach(function (state, k) {
        if (!alive(k, state)) return;
        any = true;
        const topic = def.scoped && def.byTopic !== false ? hlScopeTopic(state.scope) : '';
        if (topic) topics.add(topic);
      });
      return any;
    },
    /* `inUse(scope)` says whether something on the page still shows that scope. Returns release(). */
    hold: function (inUse) {
      holders.add(inUse);
      return function () {
        holders.delete(inUse);
        disposeIfUnused();
      };
    },
  };
  HL_RESOURCES.set(name, resource);
  return resource;
}
/* A new connection takes what its address said until the page says otherwise; the open topic is read again once that
   is said, replacing what was last seen with the host's live state. */
HL_EVENTS.listen('push.connected', function (connected) {
  HL_TOPIC_CACHE.clear();
  hlSubClient = connected?.id || '';
  hlSubSaid = hlSubOpened;
  hlSubGate = null;
  hlSubscribe();
  void hlResyncTopic();
});
/* The host's instances, keyed by topic and member. The member pages redraw when any instance changed. Who is at work
   in a topic is its participants (pushed on their own) and the side column's running status, not an instance. */
const HL_INSTANCES = hlResource('instances', {
  read: function () { return hlFetch('GET', '/api/instances'); },
  key: function (i) { return i.topicId + ':' + i.memberId; },
  resident: true,
});
HL_INSTANCES.on(function (list) {
  const instancesChanged = JSON.stringify(HLP.instances || []) !== JSON.stringify(list);
  HLP.instances = list;
  if (instancesChanged && (S.route === 'members' || S.route === 'member')) hlDrawSoon();
});
function hlBusy() { return HL_INSTANCES.load(); }
/* The members, pushed as a collection in the shape GET /api/members returns. Everything that shows a member (names,
   avatars, the side column, the open topic) is drawn again when one changes. */
const HL_MEMBERS = hlResource('members', { read: function () { return hlFetch('GET', '/api/members'); }, resident: true });
HL_MEMBERS.on(function (list, change) {
  HL.members = list;
  if (change.op === 'replace' && !HL.ready) return;   /* the first read: the page is drawn once everything shared is in */
  hlIdentitiesChanged();
});
function hlIdentitiesChanged() {
  HL_MEMBERS_VER++;
  if (typeof HL_NAV_ROW !== 'undefined') HL_NAV_ROW.touchAll();
  hlRunTouchAll();
  hlStreamTouchAll();
  hlMdInvalidate();
  hlDrawSoon();
}
const HL_RECIPIENTS = hlResource('members.participants', {
  scoped: true, read: function (id) { return hlFetch('GET', webApiPath('/api/topics/:id/recipients', { id })); },
});
HL_RECIPIENTS.hold(function (id) { return HL.topic?.id === id; });
HL_RECIPIENTS.on(function (rows, change, id, before) {
  if (hlSameValue(rows, before || [])) return;
  hlIdentitiesChanged();
});
// Only resolve IDs actually displayed. The shared resource coalesces a render's lookups and remembers misses.
const HL_EXTERNAL = hlResource('members.external', {
  readIds: async function (ids) {
    const rows = [];
    for (let i = 0; i < ids.length; i += 100) {
      rows.push(...await hlFetch('POST', '/api/members/resolve', { ids: ids.slice(i, i + 100) }));
    }
    return rows;
  },
});
HL_EXTERNAL.on(hlIdentitiesChanged);
HL_EVENTS.listen('participants.changed', function () {
  HL_EXTERNAL.refresh().then(hlIdentitiesChanged, hlFail);
});
function hlExternal(id, topicId) {
  if (!id) return;
  topicId ??= S.dialog?.kind === 'hlForward' ? HU.forward?.targetTopic : S.dialog?.kind === 'hlTopicSet' ? HU.topicSet?.id : HL.topic?.id;
  const active = topicId && HL_RECIPIENTS.ready(topicId) && HL_RECIPIENTS.get(id, topicId);
  if (active?.kind === 'external') return active;
  if (!id.includes(':')) return;
  const found = HL_EXTERNAL.get(id);
  if (!found) HL_EXTERNAL.ensure([id]).catch(hlFail);
  return found;
}
const HL_TRASH_KEEP = 'topics.trashKeepDays';
function hlConfigGroup(scope) { return HLP.config?.groups?.find(function (group) { return group.scope === scope; }) || null; }
function hlRegistrationGroup(group, registration) {
  if (!group) return null;
  const fields = group.fields.filter(function (field) { return field.registration === registration; });
  const runtime = registration === 'runtime';
  const steps = runtime ? [] : group.steps;
  if (!fields.some(function (field) { return !field.hidden; }) && !steps?.length) return null;
  return Object.assign({}, group, { fields: fields, steps: steps, variants: runtime ? undefined : group.variants,
    stateKey: runtime ? group.scope + ':runtime' : group.scope });
}
function hlConfigField(scope, key) { return hlConfigGroup(scope)?.fields?.find(function (field) { return field.key === key; }) || null; }
function hlConfigApply(config) {
  HLP.config = config;
  if (typeof CF_STATES !== 'undefined') {
    CF_STATES.forEach(function (state, scope) {
      const group = hlConfigGroup(state.detail?.scope || scope);
      if (!group) return;
      Object.keys(state.draft || {}).forEach(function (key) {
        const field = group.fields.find(function (one) { return one.key === key; });
        if (!field) return;
        const current = field.kind === 'secret' ? (field.hasValue ? '1' : '') : field.value == null ? '' : typeof field.value === 'object' ? JSON.stringify(field.value) : String(field.value);
        if (String(state.draft[key] ?? '') === current) delete state.draft[key];
      });
      if (state.mapRows && typeof pcfMapParse === 'function') {
        state.mapRows.forEach(function (rows, key) {
          const field = group.fields.find(function (one) { return one.key === key && one.kind === 'map'; });
          if (!field) return;
          const base = pcfMapParse(field.value == null ? '{}' : typeof field.value === 'object' ? JSON.stringify(field.value) : String(field.value));
          if (rows.length === base.length && rows.every(function (r, i) { return String(r.k ?? '') === base[i].k && String(r.v ?? '') === base[i].v; })) {
            state.mapRows.delete(key);
          }
        });
      }
    });
  }
}
/* The settings: groups keyed by scope and the public start-up environment, each pushed as a collection in the shape
   GET /api/config returns. A save shows its value at once; the push that follows is what the host stored. */
const HL_CONFIG_GROUPS = hlResource('config', {
  read: function () { return hlFetch('GET', '/api/config').then(function (config) { return config.groups; }); },
  key: function (group) { return group.scope; }, resident: true,
});
const HL_CONFIG_ENV = hlResource('config.env', {
  read: function () { return hlFetch('GET', '/api/config').then(function (config) { return [{ id: 'env', values: config.env }]; }); },
  resident: true,
});
function hlConfigHeld() {
  return { groups: HL_CONFIG_GROUPS.list(), env: HL_CONFIG_ENV.list()[0]?.values || {} };
}
[HL_CONFIG_GROUPS, HL_CONFIG_ENV].forEach(function (resource) {
  resource.on(function (items, change) {
    if (!HL_CONFIG_GROUPS.ready() || !HL_CONFIG_ENV.ready()) return;
    hlConfigApply(hlConfigHeld());
    if (change.op === 'replace' && !HL.ready) return;
    hlSyncLang(HLP.config);
    hlConfigChanged(change);
  });
});
/* What follows a settings change beyond the settings pages themselves (the chat's fold limits). */
function hlConfigChanged(change) {
  const scopes = change.op === 'remove' ? change.ids : (change.items || []).map(function (group) { return group.scope; });
  if (scopes.includes('settings')) hlStreamMarkDirty();
  render(true);
}
/* The settings as held (read once; pushes keep them in step). */
function hlConfigRefresh() {
  return Promise.all([HL_CONFIG_GROUPS.load(), HL_CONFIG_ENV.load()]).then(function () {
    hlConfigApply(hlConfigHeld());
    return HLP.config;
  });
}
function hlTrashDays() { return hlConfigField('settings', HL_TRASH_KEEP)?.value; }
/* The trash, pushed as a collection in the shape GET /api/trash returns. */
const HL_TRASH = hlResource('trash', { read: function () { return hlFetch('GET', '/api/trash'); }, resident: true });
HL_TRASH.on(function (rows) {
  HL.trash = rows;
  hlDrawSoon();
});
function hlTrashRead() {
  // Static console files can be refreshed before the host has restarted with its new routes.
  if (hlTrashDays() === undefined) return;
  return HL_TRASH.load().catch(hlFail);
}
function hlApplyLang(lang) {
  const next = lang === 'en' ? 'en' : 'zh';
  const changed = S.lang !== next;
  S.lang = next;
  if (typeof document !== 'undefined' && document.documentElement) document.documentElement.lang = next === 'en' ? 'en' : 'zh-CN';
  if (changed) {
    if (typeof hlMdInvalidate === 'function') hlMdInvalidate();
    if (typeof renderForget === 'function') renderForget();
  }
  return changed;
}
function hlSyncLang(config) {
  const entry = config?.entries?.find(function (e) { return e.key === 'host.lang'; });
  return entry ? hlApplyLang(entry.value) : false;
}
function hlApplyI18n(data) {
  if (!data) return;
  if (data.packs && typeof defineI18n === 'function') {
    Object.keys(data.packs).forEach(function (l) { defineI18n(l, data.packs[l]); });
  }
  if (data.lang) hlApplyLang(data.lang);
}
/* The owner, one row pushed in the shape GET /api/owner returns. */
const HL_OWNER = hlResource('owner', {
  key: function () { return 'owner'; }, resident: true,
  read: function () { return hlFetch('GET', '/api/owner').then(function (owner) { return [owner]; }); },
});
HL_OWNER.on(function (items) {
  if (!items[0]) return;
  hlSetOwner(items[0]);
  if (HL.ready) render(true);
});
function hlLoadShared() {
  return Promise.all([hlNavStart(), HL_MEMBERS.load(), hlConfigRefresh(), HL_OWNER.load(), hlFetch('GET', '/api/i18n').catch(function () { return null; }), hlBusy(), hlPluginIndexStart()])
    .then(function ([, , config, , i18nData]) { Object.assign(HL, { members: HL_MEMBERS.list(), ready: true }); hlApplyI18n(i18nData); hlSyncLang(config); return hlTrashRead(); });
}
/* What a topic's page shows beyond its channel: its description, what it uses, and the directories that can be looked at. */
function hlTopicViewAvailability(id) {
  const main = hlEffectiveMain(id);
  const mainViews = hlViewEntries('main', id).map(function (view) { return view.id; });
  const views = hlViewEntries('panel', id).map(function (view) { return view.id; });
  return JSON.stringify([main, hlTopicViewSpec(id)?.panel, mainViews, views]);
}
/* What the open topic shows beyond itself: its overview and its capabilities, each pushed per topic in the query's
   shape and held while that topic is the one open. */
const HL_TOPIC_ABOUT = hlResource('topic.about', {
  scoped: true, key: function (about) { return about.topic.id; },
  read: function (id) { return hlFetch('GET', webApiPath('/api/topics/:id/about', { id })).then(function (about) { return [about]; }); },
});
const HL_TOPIC_CAPS = hlResource('topic.caps', {
  scoped: true, read: function (id) { return hlFetch('GET', webApiPath('/api/topics/:id/caps', { id })); },
});
/* What can be done on a topic when that is not everything: it is archived, or it lives on another host. */
const HL_TOPIC_OPS = hlResource('topic.ops', {
  scoped: true, byTopic: false, key: function () { return 'ops'; },
  read: function (id) { return hlFetch('GET', webApiPath('/api/topics/:id/ops', { id })).then(function (now) { return [now]; }); },
});
/* The tree says of each topic of another host what can be done there, so that is kept in step on every page. It is sent
   without the page looking at the topic (`byTopic`), which would bring all that is said in it as well. */
HL_TOPIC_OPS.hold(function (id) { return HL.topic?.id === id || !!webAway(id) && HL.topics.has(id); });
/* What could be done on a topic of another host when last heard of. Once more can be (its host is reachable again, or
   opens more of it), what the page shows of it is read again, as after a break of its own connection: of what could not
   be read, no change was told either. */
const HL_TOPIC_COULD = new Map();
/* What is on screen of such a topic stays this long, so that a short break of the connection does not make it flicker. */
const HL_GONE_AFTER_MS = 10000;
HL_TOPIC_OPS.on(function (items, change, id) {
  const t = HL.topic?.id === id ? HL.topic : null, now = items[0], could = HL_TOPIC_COULD.get(id);
  if (now?.ops && webAway(id)) HL_TOPIC_COULD.set(id, now.ops);
  if (now?.ops && !now.ops.includes('channel.messages')) {
    if (t) t.going ??= setTimeout(function () {
      t.gone = true;
      if (HL.topic !== t) return;
      // The timeout changes the open topic without changing its messages or its operation list.
      HL_CHAT.touch('topic');
      hlStreamMarkDirty();
      render(true);
    }, HL_GONE_AFTER_MS);
  } else if (now && t) {
    clearTimeout(t.going); t.going = undefined;
    if (t.gone) { t.gone = false; HL_CHAT.touch('topic'); }
    if (could && !could.includes('channel.messages') && !t.held) void hlResyncTopic();
  }
  if (could && now?.ops?.some(function (op) { return !could.includes(op); })) {
    HL_RESOURCES.forEach(function (resource) { if (resource !== HL_TOPIC_OPS) resource.again(id); });
    plugAgain(id);
  }
  hlFillHeld();
  if (t) { hlStreamMarkDirty(); hlRunTouchAll(); hlReadViewed(); }
  render(true);
});
/* A topic on screen that was opened without its messages is opened again once they can be read, unless another is on its
   way: that one takes its place. */
function hlFillHeld() {
  const t = HL.topic;
  if (hlHeldBack(t) && !HL_TOPIC_OPEN) hlSelectTopic(t.id, function () { render(true); });
}
function hlHeldBack(topic) { return !!topic?.held && !hlCant(topic.id, 'channel.messages'); }
/* Why the conversation of the open topic is not shown; '' while it is. Whatever the reason, it reads the same. */
function hlGone(t) {
  const why = hlCant(t.id, 'channel.messages');
  if (!why || !t.gone && (t.messages?.length || Object.keys(t.live ?? {}).length)) return '';
  return hlTopicOps(hlTopic(t.id)) ? tc('hl.cant.unreachable') : why;
}
/* What is held of that for a topic; nothing when all can be done there. */
function hlTopicOps(topic) { return topic && (webAway(topic.id) || topic.archivedAt != null) ? HL_TOPIC_OPS.list(topic.id)[0] : undefined; }
/* Why an operation cannot be done on a topic now; '' when it can. The one place the console decides this. Until the
   answer is here the operation is held back, so that nothing is offered and then taken away. Registered as a read, so
   that whatever was drawn from an answer is drawn again when the answer changes. */
function hlCant(id, op) {
    const topic = hlTopic(id);
    /* The topic itself is in the tree of this host, whatever can be done in it. */
    if (!topic || op === 'topics.get' || (!webAway(id) && topic.archivedAt == null)) return '';
    const now = hlTopicOps(topic);
    if (now && (!now.ops || now.ops.includes(op))) return '';
    if (!webAway(id)) return tc('hl.cant.archived');
    return tc(!now ? 'hl.cant.asking' : now.reachable ? 'hl.cant.closed' : 'hl.cant.unreachable');
}
/* Declared as `guard: [name, operation]` on a menu item, a button or an entry: about the open topic (a message, a view), or
   about the topic the row or the menu is of. */
PDL_GUARDS.hereOp = function (row, op) { return hlCant(HL.topic?.id, op); };
PDL_GUARDS.topicOp = function (row, op) { return hlCant(row.id, op); };
function hlTopicAbout(id) {
  if (!id || !HL_TOPIC_ABOUT.ready(id)) return null;
  return HL_TOPIC_ABOUT.list(id)[0] || null;
}
function hlTopicCaps(id) {
  if (!id || !HL_TOPIC_CAPS.ready(id)) return null;
  return HL_TOPIC_CAPS.list(id);
}
function hlCapUses(topicId, caps, cap, fallback) {
  if (!cap) return true;
  const path = hlTopicPath(topicId).reverse();
  const setting = path.find(function (t) { return Object.hasOwn(t.caps || {}, cap); });
  return setting ? setting.caps[cap] : (caps || []).find(function (c) { return c.id === cap; })?.on ?? fallback;
}
function hlTopicViewCaps(id) {
  if (!id) return [];
  HL_VIEW_CAPS.get(id);
  return HL_TOPIC_CAPS.peek(id);
}
function hlCapViewsSig(id, caps) {
  if (!id || typeof VIEW_ENTRIES === 'undefined') return '';
  const out = [];
  VIEW_ENTRIES.forEach(function (view, viewId) {
    if (!view.cap && !view.pluginCap) return;
    out.push(viewId + ':' + (hlCapUses(id, caps, view.pluginCap, true) && hlCapUses(id, caps, view.cap, false) ? 1 : 0));
  });
  return out.join(',');
}
HL_TOPIC_ABOUT.hold(function (id) { return HL.topic?.id === id; });
HL_TOPIC_CAPS.hold(function (id) { return HL.topic?.id === id; });
HL_TOPIC_ABOUT.on(function (items, change, id) {
  if (HL.topic?.id === id) hlDrawSoon();
});
HL_TOPIC_CAPS.on(function (items, change, id, prevItems) {
  if (hlCapViewsSig(id, prevItems || []) !== hlCapViewsSig(id, items || [])) {
    HL_VIEW_CAPS.touch(id);
    if (S.route === 'chat' && HL.topic?.id === id) hlPanelApplyTopic(id);
  }
  if (HL.topic?.id === id) hlDrawSoon();
});
function hlAboutRead(id) {
  if (HL.topic?.id !== id) return Promise.resolve();
  return Promise.all([HL_TOPIC_ABOUT.load(id), HL_TOPIC_CAPS.load(id)]).then(function () {}, function () {});
}
function hlParticipantsReadSoon(topic) {
  if (!topic || HL.topic !== topic) return;
  if (topic.participantsReading) { topic.participantsDirty = true; return; }
  clearTimeout(topic.participantsTimer);
  topic.participantsTimer = setTimeout(function () {
    topic.participantsTimer = null;
    if (HL.topic === topic) hlParticipantsRead(topic);
  }, 80);
}
function hlParticipantsRead(topic) {
  if (!topic || HL.topic !== topic) return Promise.resolve();
  clearTimeout(topic.participantsTimer);
  topic.participantsTimer = null;
  topic.participantsDirty = false;
  const reading = topic.participantsReading = {};
  return hlFetch('GET', webApiPath('/api/topics/:id/participants', { id: topic.id }))
    .catch(function () { return null; })
    .then(function (participants) {
      if (HL.topic !== topic || topic.participantsReading !== reading) return;
      delete topic.participantsReading;
      /* A push came while this read was on its way: which is newer is unknown, so keep the push and read again. */
      if (reading.overtaken) { topic.participantsDirty = false; hlParticipantsReadSoon(topic); return; }
      hlParticipantsApply(topic, participants);
      if (topic.participantsDirty && HL.topic === topic) {
        topic.participantsDirty = false;
        hlParticipantsReadSoon(topic);
      }
    });
}
function hlParticipantsApply(topic, participants) {
  const first = topic.participants === undefined;
  const sig = JSON.stringify(participants);
  const changed = first || topic.participantsSig !== sig;
  topic.participants = participants;
  topic.participantsSig = sig;
  if (changed) {
    hlRunSyncParticipants(participants);
    HL_RUN_VER.touch('participants');
    hlDrawSoon();
  }
}
/* The host pushes the open topic's whole participant list (in the query's shape) when its sessions change. It is
   applied at once; a read still on its way may be older or newer, so its result is set aside and read once more. */
HL_EVENTS.listen('participants', function (change) {
  const topic = HL.topic;
  if (!topic || !change || change.scope !== topic.id || change.op !== 'replace') return;
  if (topic.participantsReading) topic.participantsReading.overtaken = true;
  hlParticipantsApply(topic, change.items || []);
});
/* Who has not read what yet, the replies queued to retry, and what each running turn has read so far: the parts of
   the channel state the host pushes for a topic as they move, in that query's shape. The open topic takes them in
   place and redraws only when something changed. */
function hlChannelPush(name, apply) {
  HL_EVENTS.listen(name, function (change) {
    const t = HL.topic;
    if (!t || !change || change.scope !== t.id || change.op !== 'replace') return;
    if (apply(t, change.items || [])) { hlSyncChanged(t); hlStreamMarkDirty(); hlDrawSoon(); }
  });
}
hlChannelPush('channel.unread', function (t, items) {
  const next = hlVisibleUnread(items);
  if (JSON.stringify(next) === JSON.stringify(t.unread || [])) return false;
  if (typeof hlKeepReadFloorReplies === 'function') hlKeepReadFloorReplies(t, t.unread, next);
  t.unread = next;
  HL_CHAT.touch('unread');
  if (typeof hlViewportReadSync === 'function') hlViewportReadSync();
  return true;
});
/* Addressed messages whose last attempt failed or was canceled: not waiting for delivery, waiting for a retry. */
hlChannelPush('channel.stalled', function (t, items) {
  const next = hlVisibleStalled(items);
  if (JSON.stringify(next) === JSON.stringify(t.stalled || [])) return false;
  t.stalled = next;
  return true;
});
hlChannelPush('channel.retries', function (t, items) {
  const next = hlQueuedRetries(items, t.live);
  if (JSON.stringify(next) === JSON.stringify(t.queuedRetries || {})) return false;
  t.queuedRetries = next;
  return true;
});
hlChannelPush('channel.live', function (t, items) {
  let changed = false;
  items.forEach(function (cursor) {
    const live = t.live?.[hlLiveKey(cursor)];
    if (!live || live.turnId !== cursor.turnId) return;
    ['delivered', 'read', 'unclaimed'].forEach(function (field) {
      if (JSON.stringify(live[field]) === JSON.stringify(cursor[field])) return;
      live[field] = cursor[field];
      changed = true;
    });
  });
  if (changed && ((typeof hlViewShown === 'function' && hlViewShown('run')) || HU.trajFocus)) HL_RUN_VER.touch('trace');
  return changed;
});
HL_EVENTS.listen('channel.recent', function (change) {
  const t = HL.topic;
  if (!t || !change || change.scope !== t.id || change.op !== 'replace') return;
  const next = Array.isArray(change.items) ? change.items : [];
  if (hlSameValue(t.recentContacts, next)) return;
  t.recentContacts = next;
  hlSyncChanged(t);
  hlDrawSoon();
});
function hlRunMembersId(topic) { return 'hl-run-members-' + topic.id; }
function hlRunSessionKey(id) { return id == null ? 'unknown' : 'session:' + id; }
function hlRunSessionFoldKey(topic, memberId, key) { return hlRunMembersId(topic) + '-' + memberId + '-' + encodeURIComponent(key); }
function hlTurnSessionPath(topic, memberId, sessionId, extra) {
  return webApiPath('/api/topics/:id/turns', { id: topic.id }, {
    memberId,
    ...(sessionId == null ? { withoutSession: true } : { sessionId }),
    limit: 50,
    summary: true,
    ...(extra || {}),
  });
}
function hlRunSessionOpen(topic, participant, key) {
  return S.folds[hlRunSessionFoldKey(topic, participant.memberId, key)] ?? (!!participant.sessionId && key === hlRunSessionKey(participant.sessionId));
}
function hlTurnId(turn) { return turn?.id || turn?.turnId || turn?.replyId || turn?.messageId; }
function hlLiveKey(turn) { return turn?.messageId || turn?.replyId || turn?.turnId || turn?.id || ''; }
function hlTurnRecords(topic) {
  const records = { ...topic.runTurns, ...topic.traceTurns };
  for (const [id, turn] of Object.entries(topic.turns)) records[id] = { ...records[id], ...turn };
  return records;
}
function hlRunTurnsBySession(topic, participant) {
  const id = participant.memberId, current = participant.sessionId || null, groups = new Map();
  function add(sessionId, turn) {
    if (!groups.has(sessionId)) groups.set(sessionId, []);
    groups.get(sessionId).push(turn);
  }
  const records = hlTurnRecords(topic);
  for (const turn of Object.values(records)) {
    if (turn.memberId !== id || (turn.endedAt == null && hlTurnId(topic.live[hlLiveKey(turn)]) === hlTurnId(turn))) continue;
    add(turn.sessionId || (turn.status === 'running' ? current : null), turn);
  }
  for (const turn of Object.values(topic.live)) {
    const record = records[hlTurnId(turn)];
    if (turn.memberId !== id || record?.endedAt != null) continue;
    add(turn.sessionId || record?.sessionId || current, turn);
  }
  return groups;
}
function hlRunSessionTurnsRead(topic, memberId, session, known) {
  const count = session.turnCount;
  if (known >= count) return;
  const id = session.sessionId, key = hlRunSessionFoldKey(topic, memberId, hlRunSessionKey(id));
  const reads = topic.runTurnReads ??= new Map();
  const previous = reads.get(key);
  if (previous?.count === count && (previous.state !== 'failed' || previous.expansion === topic.runExpansion)) {
    /* A reopened row may already be using the request in flight. */
    previous.expansion = topic.runExpansion;
    return;
  }
  const reading = { count: count, expansion: topic.runExpansion, state: 'loading' };
  reads.set(key, reading);
  return hlFetch('GET', hlTurnSessionPath(topic, memberId, id)).catch(function () { return null; }).then(function (turns) {
    if (HL.topic !== topic || reads.get(key) !== reading) return;
    reading.state = turns ? 'loaded' : 'failed';
    /* Pushes may have already delivered a newer state for one of these turns. */
    const ended = new Set(Object.values(topic.turns).filter(function (turn) { return turn.endedAt != null; }).map(function (turn) { return turn.id; }));
    turns?.forEach(function (turn) {
      if (turn.endedAt == null && ended.has(turn.id)) return;   /* a silent turn may have ended on a different reply */
      (topic.runTurns ??= {})[hlTurnId(turn)] = turn;
    });
    hlRunTouchMember(memberId);
    HL_RUN_VER.touch('turns');
    render(true);
  });
}
/* A session's steps, newest 50 turns first, each step cut to its start (the host's brief read); `earlier` reads the
   50 before the oldest one held. A page shorter than 50 says there is nothing earlier. */
const HL_TRACE_PAGE = 50;
function hlTraceKeep(topic, turns) {
  const records = topic.traceTurns ??= {};
  for (const turn of turns) {
    if (turn.endedAt == null && topic.turns[turn.id]?.endedAt != null) continue;
    if (records[turn.id]?.full && turn.endedAt === records[turn.id].endedAt) continue;   /* the whole turn is already held */
    records[turn.id] = turn;
  }
}
function hlTraceRead(topic, key, earlier) {
  const reads = topic.traceReads ??= new Map();
  const known = reads.get(key);
  if (known && (!earlier || known.reading)) return known.reading || known.done;
  const session = hlSessParts(key);
  const before = earlier ? known?.oldest : '';
  if (earlier && (!known || !known.more || !before)) return Promise.resolve();
  const path = hlTurnSessionPath(topic, session.memberId, hlSessId(session.sessionKey), { detail: true, ...(before ? { before } : {}) });
  const read = known || { oldest: '', more: false, reading: null, done: Promise.resolve() };
  const reading = read.reading = hlFetch('GET', path).then(function (turns) {
    if (HL.topic !== topic || reads.get(key) !== read || read.reading !== reading) return;
    read.reading = null;
    read.done = reading;
    hlTraceKeep(topic, turns);
    if (turns.length) read.oldest = turns[turns.length - 1].id;
    read.more = turns.length >= HL_TRACE_PAGE;
    HL_RUN_VER.touch('trace');
    render(true);
  }, function (error) {
    if (reads.get(key) !== read) return;
    read.reading = null;
    if (!earlier) reads.delete(key);
    HL_RUN_VER.touch('trace');
    if (HL.topic === topic) { hlFail(error); render(true); }
  });
  reads.set(key, read);
  HL_RUN_VER.touch('trace');
  return reading;
}
function hlTraceMore(topic, key) {
  const read = topic?.traceReads?.get(key);
  return read ? { more: !!read.more && !!read.oldest, busy: !!read.reading } : { more: false, busy: false };
}
/* A step cut short in the list: its turn is read whole once, and replaces the brief one. */
function hlTraceFull(topic, turnId) {
  const reads = topic.traceFullReads ??= new Map();
  if (!turnId || reads.has(turnId)) return reads.get(turnId);
  const reading = hlFetch('GET', webApiPath('/api/topics/:id/turns', { id: topic.id }, { detail: true, turnId })).then(function (turns) {
    if (HL.topic !== topic || reads.get(turnId) !== reading) return;
    const turn = turns[0];
    if (turn) {
      const records = topic.traceTurns ??= {};
      records[turn.id] = Object.assign({}, records[turn.id], turn, { full: true });
    }
    HL_RUN_VER.touch('trace');
    render(true);
  }, function (error) {
    if (reads.get(turnId) !== reading) return;
    reads.delete(turnId);
    if (HL.topic === topic) hlFail(error);
  });
  reads.set(turnId, reading);
  return reading;
}
function hlRetryPartsRead(topic, message) {
  const reads = topic.retryPartsReads ??= new WeakMap();
  if (reads.has(message)) return;
  const read = {};
  reads.set(message, read);
  return hlFetch('GET', webApiPath('/api/topics/:id/messages/:mid', { id: topic.id, mid: message.id })).then(function (full) {
    if (topic.retryPartsReads !== reads || HL.topic !== topic || HL_DELETED.has(message.id) || !topic.messages.includes(message)) return;
    hlUpdateMessage(topic, full);
    hlStreamMarkDirty();
    hlDrawSoon();
  }, function (error) {
    read.failed = true;
    if (HL.topic === topic && topic.retryPartsReads === reads && topic.messages.includes(message)) { hlStreamMarkDirty(); hlFail(error); hlDrawSoon(); }
  });
}
/* The workbench and its member rows use the ordinary tab and fold state. A redraw alone never starts another read. */
function hlRunViewChanged() {
  const topic = S.route === 'chat' ? HL.topic : null;
  if (!topic || !hlViewShown('run')) return;
  const list = hlRunMembersId(topic), key = S.folds[FOLD_ROW + list];
  if (topic.runExpansion?.key !== key) topic.runExpansion = { key: key };
  const expanded = topic.participants?.find(function (p) { return rowOpen(list, 'm:' + p.memberId); });
  if (!expanded) return;
  const groups = hlRunTurnsBySession(topic, expanded);
  for (const session of expanded.sessions) {
    if (hlRunSessionOpen(topic, expanded, hlRunSessionKey(session.sessionId))) {
      hlRunSessionTurnsRead(topic, expanded.memberId, session, groups.get(session.sessionId)?.length || 0);
    }
  }
}
onRender(hlRunViewChanged);
function hlStreamPlace(id) {
  if (!id || HL.topic?.id !== id || S.route !== 'chat') return '';
  if (hlEffectiveMain(id) === HL_CONVERSATION.id) return 'main';
  return S.panel && ENGINE_PARTS.tabVisible('panel').includes(HL_CONVERSATION.id) ? 'panel' : '';
}
function hlStreamVisible(id) {
  HL_VER.get('visible');
  return document.visibilityState === 'visible' && !!hlStreamPlace(id);
}
function hlViewedTopic() { return HL.topic && hlStreamVisible(HL.topic.id) ? HL.topic.id : undefined; }
const HL_READS = new Map();
function hlReadViewed() {
  const id = hlViewedTopic();
  if (!id || !hlNavUnread(id) || hlCant(id, 'channel.read')) return;
  const pending = HL_READS.get(id);
  if (pending) { pending.again = true; return; }
  const reading = { again: false };
  HL_READS.set(id, reading);
  hlFetch('POST', webApiPath('/api/topics/:id/read', { id }), { messageId: null }).then(function () {
    HL_READS.delete(id);
    if (reading.again && id === hlViewedTopic()) hlReadViewed();
  }, function (error) { HL_READS.delete(id); hlFail(error); });
}
let HL_VIEWED;
function hlViewChanged() {
  const id = hlViewedTopic();
  if (id === HL_VIEWED) return;
  HL_VIEWED = id;
  if (id) hlReadViewed();
}
onRender(hlViewChanged);
const hlDraftWrites = new Map();
const hlDraftWriteSeq = new Map();
/* A draft save and a send for the same topic use each other's acknowledged revision. */
function hlDraftWrite(topicId, write) {
  if (HL.topic?.id !== topicId) HL_TOPIC_CACHE.delete(topicId);
  hlDraftWriteSeq.set(topicId, (hlDraftWriteSeq.get(topicId) || 0) + 1);
  const pending = (hlDraftWrites.get(topicId) || Promise.resolve()).then(write, write);
  hlDraftWrites.set(topicId, pending);
  const release = function () { if (hlDraftWrites.get(topicId) === pending) hlDraftWrites.delete(topicId); };
  pending.then(release, release);
  return pending;
}
function hlReadCachedAttachments(id) { return JSON.parse(localStorage.getItem('hostlet.attach.' + id) || '[]'); }
function hlAttachKeep(id, files) {
  const key = 'hostlet.attach.' + id;
  if (files.length) localStorage.setItem(key, JSON.stringify(files));
  else localStorage.removeItem(key);
}
/* A draft save can reach the host before its receipt. Retain its files through reads of earlier revisions. */
function hlStageDraftAttachments(id, files, pendingRevision) {
  if (!files.length) return;
  const cached = new Map(hlReadCachedAttachments(id).map(function (file) { return [file.path, file]; }));
  for (const file of files) {
    if ((cached.get(file.path)?.pendingRevision ?? 0) < pendingRevision) {
      cached.set(file.path, { ...file, pendingRevision: pendingRevision });
    }
  }
  hlAttachKeep(id, Array.from(cached.values()));
}
function hlRestoreDraftAttachments(id, draft) {
  const files = hlReadCachedAttachments(id);
  if (!files.length) return files;
  const attached = hlAttachmentsInText(files, draft.text);
  const referenced = new Set(attached);
  const retained = files.filter(function (file) {
    return referenced.has(file) || (file.pendingRevision ?? 0) > draft.revision;
  });
  if (retained.length !== files.length) hlAttachKeep(id, retained);
  return attached;
}
function hlChatViewStoreKey(id) { return 'chatView:' + id; }
function hlChatViewMode(id) { return id && store.get(hlChatViewStoreKey(id), 'floors') === 'timeline' ? 'timeline' : 'floors'; }
function hlFloorKeyOf(m) { return m.thread && m.thread !== m.id ? m.thread : m.id; }
function hlFloorSeqBounds(messages) {
  const byFloor = new Map();
  for (const m of messages || []) {
    if (m.seq == null) continue;
    const key = hlFloorKeyOf(m), cur = byFloor.get(key);
    if (cur == null || m.seq > cur) byFloor.set(key, m.seq);
  }
  let min = Infinity, max = -Infinity;
  for (const seq of byFloor.values()) {
    if (seq < min) min = seq;
    if (seq > max) max = seq;
  }
  return { min: Number.isFinite(min) ? min : undefined, max: Number.isFinite(max) ? max : undefined, byFloor: byFloor };
}
function hlPageCursor(messages, mode) {
  return mode === 'floors' ? hlFloorSeqBounds(messages).min : messages?.[0]?.seq;
}
function hlEnsureFloor(t, thread) {
  if (!t || !thread || (t.chatView || 'floors') !== 'floors') return;
  if (t.messages.some(function (m) { return m.id === thread; })) return;
  const reads = t.floorReads ??= new Set();
  if (reads.has(thread)) return;
  reads.add(thread);
  Promise.all([
    hlFetch('GET', webApiPath('/api/topics/:id/messages', { id: t.id }, { thread, limit: 1, summary: true })),
    hlFetch('GET', webApiPath('/api/topics/:id/messages', { id: t.id }, { thread, before: Number.MAX_SAFE_INTEGER, limit: 20, summary: true })),
  ]).then(function (pages) {
    const page = pages.flat();
    if (HL.topic !== t || t.floorReads !== reads || (t.chatView || 'floors') !== 'floors') return;
    if (!page.length) return;
    hlSyncChanged(t);
    const byId = new Map(hlVisibleMessages(page).map(function (m) { return [m.id, m]; }));
    t.messages.forEach(function (m) { byId.set(m.id, m); });
    t.messages = Array.from(byId.values()).sort(function (a, b) { return a.seq - b.seq; });
    if (typeof hlStreamMarkDirty === 'function') hlStreamMarkDirty();
    hlDrawSoon();
  }, function () {
    reads.delete(thread);
  });
}
function hlEnsureDraftTarget(t, mid, kind) {
  if (!t || !mid || t.draftTargets?.[mid]) return;
  const draft = t.draft;
  hlFetch('GET', webApiPath('/api/topics/:id/messages/:mid', { id: t.id, mid })).then(function (msg) {
    if (HL.topic !== t || t.draft !== draft || !msg || HL_DELETED.has(mid)) return;
    (t.draftTargets ||= {})[msg.id] = msg;
    if (kind === 'reply' && HU.floor?.mid === mid) {
      const thread = msg.thread && msg.thread !== msg.id ? msg.thread : msg.id;
      HU.floor = { thread: thread, mid: msg.id };
      if (!t.messages.some(function (m) { return m.id === thread; })) {
        if (thread !== msg.id) hlEnsureDraftTarget(t, thread, 'head');
        hlEnsureFloor(t, thread);
      }
    }
    hlDrawSoon();
  }, function () {});
}
/* Reusing a channel must not revive the last visit's requests, selection or explicit address. */
function hlLeaveTopic(t) {
  t.visit.abort();
  t.resync?.controller.abort();
  delete t.resync;
  clearTimeout(t.participantsTimer);
  delete t.participantsReading;
  t.runTurnReads?.clear();
  t.traceReads?.clear();
  t.traceFullReads?.clear();
  delete t.traceTurns;
  if (t.runTurns) t.runTurns = {};
  delete t.retryPartsReads;
  delete t.floorPaging;
  delete t.earlierPromise;
  t.earlierLoading = false;
  delete t.addressMid;
  delete t.selection;
  if (hlDraftBusy(t.id) || t.viewSwitch) HL_TOPIC_CACHE.delete(t.id);
}
function hlTouchTurnRows(topic, changed) {
  for (const m of topic.messages) {
    if (changed.has(m.turnId || m.id)) hlStreamTouch(m.id);
  }
}
function hlQueueTopicDetails(topic, warm) {
  const signal = topic.visit.signal;
  const read = bindSpan(function () {
    if (signal.aborted || HL.topic !== topic) return;
    hlAboutRead(topic.id);
    // A range snapshot already includes recent turns and refreshes the participants.
    if (warm) {
      void hlResyncTopic();
      // Empty drafts (including a reply target without text) have no row in the pushed list.
      if (!hlDraftHasContent(topic.draft)) hlRefreshEmptyDraft(topic, signal);
      return;
    }
    if (topic.participants === undefined && !topic.participantsReading) hlParticipantsRead(topic);
    const turns = topic.turns;
    hlFetch('GET', webApiPath('/api/topics/:id/turns', { id: topic.id }, { summary: true }), undefined, signal).then(function (recent) {
      if (signal.aborted || HL.topic !== topic || topic.turns !== turns) return;
      const changed = new Set();
      for (const turn of recent) {
        const id = hlTurnId(turn);
        if (turns[id]) continue;  // A newer push wins.
        turns[id] = turn;
        changed.add(id);
        hlRunTouchMember(turn.memberId);
      }
      if (!changed.size) return;
      hlTouchTurnRows(topic, changed);
      for (const [mid, live] of Object.entries(topic.live)) {
        if (turns[hlTurnId(live)]?.endedAt != null) {
          delete topic.live[mid];
          hlStreamMarkDirty();  // Removing a live row changes floor order.
        }
      }
      HL_RUN_VER.touch('turns');
      if (S.route === 'chat') hlDrawSoon();
    }, function (error) {
      if (!signal.aborted && HL.topic === topic && S.route === 'chat') hlFail(error);
    });
  });
  if (document.visibilityState !== 'visible') queueMicrotask(read);
  else pdlAfterPaint(read);
}

async function hlRefreshEmptyDraft(t, signal) {
  const slot = t.draft, seq = hlDraftWriteSeq.get(t.id);
  if (slot.edit || hlDraftBusy(t.id)) return;
  try {
    const raw = await hlFetch('GET', webApiPath('/api/topics/:id/draft', { id: t.id }), undefined, signal);
    if (signal.aborted || HL.topic !== t || t.draft !== slot || slot.edit || hlDraftBusy(t.id) || hlDraftWriteSeq.get(t.id) !== seq) return;
    if (!raw || raw.revision <= slot.revision) return;
    hlInstallDraft(t, raw);
    hlDrawSoon();
  } catch (error) {
    if (!signal.aborted && HL.topic === t) hlFail(error);
  }
}
function hlInstallDraft(t, raw) {
  const { id, messages } = t;
  const refs = Array.isArray(raw?.refs) ? raw.refs.slice() : [];
  const replyTo = raw?.replyTo && !HL_DELETED.has(raw.replyTo) ? raw.replyTo : null;
  const quote = !replyTo && raw?.quote && !HL_DELETED.has(raw.quote) ? raw.quote : null;
  const draft = t.draft = { revision: raw?.revision ?? 0, text: raw?.text || '', replyTo, quote, refs };
  t.draftTargets = {};
  t.topicRefs = new Map();
  t.text = typeof hlHydrateTopicMarks === 'function' ? hlHydrateTopicMarks(draft.text, t) : draft.text;
  t.attach = hlRestoreDraftAttachments(id, draft);
  const target = replyTo && messages.find(function (m) { return m.id === replyTo; });
  HU.floor = replyTo ? { thread: target?.thread || replyTo, mid: replyTo } : null;
  HU.quote = quote || '';
  if (refs.length) HU.composeRefs[id] = refs;
  else delete HU.composeRefs[id];
  if (replyTo && !target) hlEnsureDraftTarget(t, replyTo, 'reply');
  else if (target?.thread && target.thread !== replyTo) hlEnsureFloor(t, target.thread);
  else if (quote && !messages.some(function (m) { return m.id === quote; })) hlEnsureDraftTarget(t, quote, 'quote');
}
function hlActivateTopic(t, draft, localView) {
  hlPanelRemember();
  hlDraftFlush();
  HU.trajFocus = '';
  HU.trajPick = '';
  HU.trajPickOf = {};
  HU.trajTarget = {};
  HU.trajBack = {};
  HU.runSessionKey = '';
  HU.runSessionTopic = '';
  HU.composeLocal = false;
  S.thread = t.id;
  HL.topic = t;
  HL_RECIPIENTS.load(t.id).catch(hlFail);
  const warm = HL_TOPIC_CACHE.get(t.id) === t;
  t.visit = new AbortController();
  t.floorReads = new Set();
  hlInstallDraft(t, draft);
  for (const turn of Object.values(t.live)) {
    if (turn.thread && turn.thread !== turn.messageId && !turn.threadDeleted) hlEnsureFloor(t, turn.thread);
  }
  if (!warm) hlTopicLocalPrepare(t, localView);
  if (typeof hlTopicVisitReset === 'function') hlTopicVisitReset();
  hlRunTouchAll();
  hlStreamMarkDirty();
  hlPanelApplyTopic(t.id);
  HL_TOPIC_CACHE.delete(t.id);
  HL_TOPIC_CACHE.set(t.id, t);
  if (HL_TOPIC_CACHE.size > 5) HL_TOPIC_CACHE.delete(HL_TOPIC_CACHE.keys().next().value);
  hlQueueTopicDetails(t, warm);
  return t;
}
function hlDraftBusy(id) {
  return hlDraftWrites.has(id) || (typeof hlDraftHasPendingSave === 'function' && hlDraftHasPendingSave(id))
    || (typeof hlTopicSending === 'function' && hlTopicSending(id));
}
function hlCachedTopic(id, mode) {
  const t = HL_TOPIC_CACHE.get(id);
  if (!t || t === HL.topic || !hlTopic(id) || t.chatView !== mode || hlDraftBusy(id)) return;
  const listed = typeof HL_DRAFTS !== 'undefined' && HL_DRAFTS.ready();
  const entry = listed && HL.drafts.find(function (d) { return d.topicId === id; });
  // Clearing a draft removes the list entry, including its revision. Get a fresh revision before editing it.
  if (entry ? entry.pending || entry.revision == null || entry.revision < t.draft.revision
            : hlDraftHasContent(t.draft) || t.draft.replyTo || t.draft.quote) return;
  return { topic: t, draft: entry || t.draft };
}
function hlOpenTopic(id, signal) {
  const chatView = hlChatViewMode(id);
  if (HL_TOPIC_CACHE.has(id) && HL.topic?.id !== id) {
    // Let a second pick in this task cancel the first before committing either the channel or the draft.
    return Promise.resolve().then(bindSpan(function () {
      if (signal?.aborted) return null;
      const hit = hlCachedTopic(id, chatView);
      if (hit) return hlActivateTopic(hit.topic, hit.draft);
      HL_TOPIC_CACHE.delete(id);
      return hlReadTopic(id, chatView, signal);
    }));
  }
  return hlReadTopic(id, chatView, signal);
}
function hlReadTopic(id, chatView, signal) {
  if (signal && HL_TOPIC_OPEN?.controller.signal === signal && typeof hlTopicLoading === 'function') hlTopicLoading(HL_TOPIC_OPEN);
  hlSubOpening = id;
  const opened = function () { if (hlSubOpening === id) hlSubOpening = ''; };
  signal?.addEventListener('abort', opened);
  const view = hlTopicLocalRead(id, signal).catch(function () { return { exists: false, canUndo: false }; });
  const record = hlNavEnsure(id, signal);
  const draftDirty = function (seq) {
    return (hlDraftWriteSeq.get(id) || 0) !== seq
      || hlDraftWrites.has(id) || (typeof hlDraftHasPendingSave === 'function' && hlDraftHasPendingSave(id));
  };
  const drainDraft = bindSpan(function (next) {
    if (signal?.aborted) return Promise.resolve(null);
    if (typeof hlDraftFlushTopic === 'function') hlDraftFlushTopic(id);
    const pendingWrite = hlDraftWrites.get(id);
    if (pendingWrite) {
      const again = bindSpan(function () { return drainDraft(next); });
      return pendingWrite.then(again, again);
    }
    return next();
  });
  const readChannel = bindSpan(function () {
    if (signal?.aborted) return Promise.resolve(null);
    const writeSeq = hlDraftWriteSeq.get(id) || 0;
    const parts = [
      hlFetch('GET', webApiPath('/api/topics/:id/messages', { id }, { view: chatView, summary: true }), undefined, signal),
      hlFetch('GET', webApiPath('/api/topics/:id/state', { id }), undefined, signal),
      hlFetch('GET', webApiPath('/api/topics/:id/draft', { id }), undefined, signal),
    ];
    return Promise.all(parts).then(function (res) {
      return { res: res, writeSeq: writeSeq };
    }, bindSpan(async function (error) {
      /* A topic whose host does not let it be read now still opens, with no messages and the reason. */
      await record;
      if (!webAway(id)) throw error;
      await HL_TOPIC_OPS.refresh(id);
      if (!hlCant(id, 'channel.messages')) throw error;
      return { res: [[], { live: [], unread: [], queuedRetries: [] }, await parts[2]], writeSeq: writeSeq, held: true };
    }));
  });
  const channel = drainDraft(readChannel);
  return Promise.all([channel, view, record])
    .then(bindSpan(function ([loaded, localView]) {
      const installWhenClean = bindSpan(function (current) {
        if (signal?.aborted || !current) return null;
        if (draftDirty(current.writeSeq)) return drainDraft(readChannel).then(installWhenClean);
        const r = current.res;
        const live = {}, messages = hlVisibleMessages(r[0]);
        const finished = new Set(messages.filter(function (m) { return m.status !== 'processing'; }).map(function (m) { return m.turnId; }).filter(Boolean));
        r[1].live.forEach(function (t) {
          const key = hlLiveKey(t);
          if (key && !finished.has(t.turnId) && (!t.messageId || !HL_DELETED.has(t.messageId))) live[key] = hlMarkDeletedRefs(t);
        });
        const topic = { id, held: !!current.held, chatView, messages, live, unread: hlVisibleUnread(r[1].unread), stalled: hlVisibleStalled(r[1].stalled),
          queuedRetries: hlQueuedRetries(r[1].queuedRetries, live),
          recentContacts: Array.isArray(r[1].recentContacts) ? r[1].recentContacts : null,
          turns: {}, before: hlPageCursor(r[0], chatView), more: r[0].length >= 50,
          openFloors: new Set(), closedFloors: new Set(), revealedFloors: new Map(),
          foldSeq: messages.reduce(function (n, m) { return Math.max(n, m.seq || 0); }, 0), expandedRetries: new Set() };
        return hlActivateTopic(topic, r[2], localView);
      });
      return installWhenClean(loaded);
    })).finally(function () {
      if (!signal?.aborted) opened();
      signal?.removeEventListener('abort', opened);
    });
}
/* A floors snapshot includes the head and only the last 20 messages. Recheck just the older
   reply windows that this page actually loaded. An absent reply may have been deleted while away. */
async function hlRecheckFloorPages(t, state, from, signal) {
  const bounds = hlFloorSeqBounds(t.messages).byFloor;
  const gaps = new Map(), seen = new Set();
  for (const m of state.messages) {
    const key = hlFloorKeyOf(m);
    seen.add(key);
    if (m.floorEarlier) gaps.set(key, m.seq);
  }
  const windows = new Map();
  for (const m of t.messages) {
    const key = hlFloorKeyOf(m);
    if (bounds.get(key) < from || m.seq > state.through || (seen.has(key) && (m.id === key || !(m.seq < gaps.get(key))))) continue;
    // If a floor's newest reply disappeared, it may have fallen below the snapshot's cursor.
    if (!seen.has(key) && m.seq >= from) continue;
    let rows = windows.get(key);
    if (!rows) windows.set(key, rows = []);
    rows.push(m);
  }
  for (const [key, rows] of windows) {
    // Don't bridge an unloaded gap or change the boundary flags of adjacent pages.
    for (let i = 0; i < rows.length;) {
      let end = i + 1;
      while (end < rows.length && end - i < 200 && !(rows[end].floorEarlier > end)) end++;
      const batch = rows.slice(i, end);
      i = end;
      const path = webApiPath('/api/topics/:id/messages', { id: t.id }, {
        thread: key, from: batch[0].seq, before: batch.at(-1).seq + 1, limit: batch.length, summary: true,
      });
      const page = await hlFetch('GET', path, undefined, signal);
      if (signal.aborted) return;
      state.messages.push(...page);
    }
  }
}
function hlSyncChanged(t) { if (t?.resync) t.resync.changed = true; }
/* The host returns one snapshot of the loaded range and the turns. Keep the same starting
   sequence until the snapshot arrives, even when a newer connection receives an append first. */
async function hlResyncTopic() {
  const t = HL.topic;
  if (!t || S.route !== 'chat') return;
  const view = t.chatView || 'floors';
  const from = Math.min(t.resync?.from ?? Infinity, t.before ?? hlPageCursor(t.messages, view) ?? 1);
  t.resync?.controller.abort();
  const controller = new AbortController(), { signal } = controller;
  const read = t.resync = { from, controller, changed: false };
  const current = function () { return HL.topic === t && S.route === 'chat' && t.resync === read; };
  try {
    const state = await hlFetch('GET', webApiPath('/api/topics/:id/state', { id: t.id }, { from, view, summary: true }), undefined, signal);
    if (!current()) return;
    if (view === 'floors' && !read.changed) await hlRecheckFloorPages(t, state, from, signal);
    if (!current()) return;
    if (read.changed) return hlResyncTopic();

    const previous = new Map(t.messages.map(function (m) { return [m.id, m]; }));
    const newer = t.messages.filter(function (m) { return m.seq > state.through; });
    const live = {};
    state.live.forEach(function (turn) {
      const key = hlLiveKey(turn);
      if (!key || (turn.messageId && HL_DELETED.has(turn.messageId))) return;
      const seen = t.live[key];
      if (seen?.turnId === turn.turnId) {
        seen.parts.forEach(function (part, i) {
          if (hlNewerStreamPart(part, turn.parts[i])) turn.parts[i] = part;
        });
        turn.model ||= seen.model;
        if (seen._actSeq != null) turn._actSeq = seen._actSeq;
        if (seen._actAt != null) turn._actAt = seen._actAt;
        if (seen._actRank != null) turn._actRank = seen._actRank;
      }
      live[key] = hlMarkDeletedRefs(turn);
    });
    let messages;
    if (view === 'floors') {
      const byFloor = hlFloorSeqBounds(t.messages).byFloor;
      const older = t.messages.filter(function (m) { return (byFloor.get(hlFloorKeyOf(m)) ?? m.seq) < from; });
      const byId = new Map();
      older.forEach(function (m) { byId.set(m.id, m); });
      state.messages.forEach(function (m) { byId.set(m.id, m); });
      newer.forEach(function (m) { byId.set(m.id, m); });
      messages = hlVisibleMessages(Array.from(byId.values())).sort(function (a, b) { return a.seq - b.seq; });
    } else {
      const older = t.messages.filter(function (m) { return m.seq < from; });
      messages = hlVisibleMessages(older.concat(state.messages, newer));
    }
    // Equal summaries retain both WeakMap keys (the message and each of its Markdown parts).
    let gapsChanged = false;
    messages = messages.map(function (m) {
      const old = previous.get(m.id);
      // floorEarlier belongs to the page boundary. A different page split is not a new message.
      if (old && old.floorEarlier !== m.floorEarlier) {
        gapsChanged = true;
        if (m.floorEarlier == null) delete old.floorEarlier;
        else old.floorEarlier = m.floorEarlier;
      }
      return hlSameValue(old, m) ? old : m;
    });
    const turns = Object.fromEntries(state.turns.map(function (turn) {
      const id = hlTurnId(turn), old = t.turns[id];
      return [id, hlSameValue(old, turn) ? old : turn];
    }));
    const nextUnread = hlVisibleUnread(state.unread), stalled = hlVisibleStalled(state.stalled);
    const queued = hlQueuedRetries(state.queuedRetries, live);
    const nextRecent = Array.isArray(state.recentContacts) ? state.recentContacts : t.recentContacts;
    const recentChanged = !hlSameValue(t.recentContacts, nextRecent);
    const same = !gapsChanged && messages.length === t.messages.length && messages.every(function (m, i) { return m === t.messages[i]; });
    const sameChannel = same && hlSameValue(t.live, live) && hlSameValue(t.unread, nextUnread) &&
      hlSameValue(t.stalled, stalled) && hlSameValue(t.queuedRetries, queued);
    const changed = new Set([...Object.keys(t.turns), ...Object.keys(turns)]);
    for (const id of changed) if (t.turns[id] === turns[id]) changed.delete(id);
    if (sameChannel && !changed.size && !t.traceReads?.size && !t.runTurnReads?.size) {
      if (recentChanged) {
        t.recentContacts = nextRecent;
        hlDrawSoon();
      }
      hlParticipantsRead(t);
      return;
    }
    const prevLive = t.live;
    t.messages = messages;
    t.live = live;
    if (typeof hlKeepTurnFloorTriggers === 'function' && prevLive) {
      for (const [mid, prev] of Object.entries(prevLive)) {
        if (!live[mid] || live[mid].turnId !== prev.turnId) hlKeepTurnFloorTriggers(t, prev);
      }
    }
    t.recentContacts = nextRecent;
    Object.values(live).forEach(function (turn) { if (turn.thread && turn.thread !== turn.messageId && !turn.threadDeleted) hlEnsureFloor(t, turn.thread); });
    if (typeof hlKeepReadFloorReplies === 'function') hlKeepReadFloorReplies(t, t.unread, nextUnread);
    t.unread = nextUnread;
    t.stalled = stalled;
    if (typeof hlViewportReadSync === 'function') hlViewportReadSync();
    t.queuedRetries = queued;
    t.turns = turns;
    for (const records of [t.runTurns, t.traceTurns]) {
      for (const [id, turn] of Object.entries(records || {})) {
        if (turn.endedAt == null && hlTurnId(live[hlLiveKey(turn)]) !== id) delete records[id];
      }
    }
    // Keep already loaded steps on screen while an open execution view refreshes.
    t.runTurnReads?.clear();
    t.traceReads?.clear();
    if (HU.runSessionTopic === t.id && HU.runSessionKey && hlViewShown('run')) hlTraceRead(t, HU.runSessionKey);
    t.before = Math.min(t.before ?? from, from);
    t.more = from > 1 && t.more;
    hlRunTouchAll();
    HL_RUN_VER.touch('turns');
    HL_RUN_VER.touch('trace');
    if (sameChannel) hlTouchTurnRows(t, changed);
    else {
      HL_CHAT.touch('unread');
      hlStreamMarkDirty();
    }
    hlParticipantsRead(t);
    hlDrawSoon();
  } catch (error) {
    if (current()) hlFail(error);
  } finally {
    if (t.resync === read) delete t.resync;
  }
}
function hlNewerStreamPart(part, before) {
  if (!before) return true;
  if (part.type !== before.type) return false;
  if (part.type === 'text' || part.type === 'thinking') return part.text.length > before.text.length && part.text.startsWith(before.text);
  if (part.type === 'tool') return part.id === before.id && part.status !== 'running' && before.status === 'running';
  return typeof part.rev === 'number' && typeof before.rev === 'number' && part.ask === before.ask && part.rev > before.rev;
}
/* Repeated picks share the read; a different destination takes its place. The topic on screen stays editable while it loads. */
let HL_TOPIC_OPEN = null;
let HL_TOPIC_OPEN_SEQ = 0;
function hlCancelTopicOpen() {
  HL_TOPIC_OPEN_SEQ++;
  const pending = HL_TOPIC_OPEN;
  HL_TOPIC_OPEN = null;
  if (pending) {
    pending.controller.abort();
    pending.finish?.(false);
  }
}
NAV_RESET.push(function (o) { if (!o.popupsOnly) hlCancelTopicOpen(); });
/* Load the older pages leading back to a selected message. */
async function hlReadMessageRange(id, from, before, signal, view) {
  const size = 200, history = [], mode = view || 'floors';
  while (from < before) {
    const page = await hlFetch('GET', webApiPath('/api/topics/:id/messages', { id }, { view: mode, before, limit: size, summary: true, from }), undefined, signal);
    if (signal.aborted) return;
    history.push(...page);
    if (page.length < size) break;
    const max = mode === 'floors' ? hlFloorSeqBounds(page).max : page.at(-1)?.seq;
    if (max == null || max < from) break;
    from = max + 1;
  }
  return history;
}
function hlMergeMessageRange(t, history, from) {
  hlSyncChanged(t);
  const byId = new Map(hlVisibleMessages(history).map(function (m) { return [m.id, m]; }));
  t.messages.forEach(function (m) { byId.set(m.id, m); });   /* A push or an earlier-page read may already have newer data. */
  t.messages = Array.from(byId.values()).sort(function (a, b) { return a.seq - b.seq; });
  if (t.before == null || from < t.before) {
    t.more = from > 1 && (t.before == null || t.more);
    t.before = from;
  }
  hlStreamMarkDirty();
}
function hlSelectTopic(id, show) {
  if (HL_TOPIC_OPEN?.id === id) {
    HL_TOPIC_OPEN.show = show;
    return HL_TOPIC_OPEN.promise;
  }
  hlCancelTopicOpen();
  if (HL.topic?.id === id && S.route === 'chat' && !hlHeldBack(HL.topic)) {
    show(HL.topic, false);
    return Promise.resolve(HL.topic);
  }
  const job = HL_TOPIC_OPEN = { id: id, show: show, controller: new AbortController() };
  const load = () => hlOpenTopic(id, job.controller.signal).then(bindSpan(function (topic) {
    if (HL_TOPIC_OPEN !== job) return null;
    HL_TOPIC_OPEN = null;
    job.finish?.(true);
    job.show(topic, true);
    hlFillHeld();   /* Its host may have come back while it was opening without it. */
    return topic;
  }), function (e) {
    if (HL_TOPIC_OPEN === job) { hlCancelTopicOpen(); hlFail(e); }
    return null;
  });
  if (!ENGINE_PARTS.spans && !ENGINE_PARTS.measurements?.['topic.open']) {
    job.promise = load();
    return job.promise;
  }
  const attributes = { topicId: id };
  if (ACT_CLICK_AT != null) attributes.inputWaitMs = Math.max(0, performance.now() - ACT_CLICK_AT);
  else if (!HL.topic) attributes.initial = true;
  // The diagnostic span waits for presentation. The navigation promise still resolves after opening.
  span('topic.open', attributes, () => {
    job.promise = load();
    return job.promise.then(bindSpan(async function (topic) {
      if (topic) attributes.paint = await hlFirstTopicFrame(topic);
      else attributes.outcome = 'canceled';
    }));
  }).catch(reportError);
  return job.promise;
}
/* The engine's facade: the app owns the requests, and components exchange events with it in this page. */
const hlIo = new Map();
function hlIoOn(name, fn) {
  if (!hlIo.has(name)) hlIo.set(name, new Set());
  const listeners = hlIo.get(name);
  listeners.add(fn);
  return function () { listeners.delete(fn); };
}
const api = { get: function () { return {}; }, post: function () { return {}; }, on: hlIoOn, send: function (name, data) { hlIo.get(name)?.forEach(function (fn) { fn(data); }); }, file: function (p) { return p; }, act: function () { return null; }, now: function () { return Date.now(); }, status: function () { return ''; } };
ioConnect(api);
/* A push changes what is known; the page is drawn again once for all that arrived before the next frame. A member that
   streams sends a dozen a second, several members several dozen: drawn one by one they keep the page busy with nothing
   new to show, and a click waits behind them. A page that is not being shown gets no frames, so a timer draws it. */
let HL_DRAW = null;
function hlDrawSoon() {
  if (HL_DRAW) return;
  const draw = bindSpan(function () { if (HL_DRAW !== draw) return; HL_DRAW = null; clearTimeout(timer); render(true); }), timer = setTimeout(draw, 200);
  HL_DRAW = draw; requestAnimationFrame(draw);
}
/* The event stream is the page's only long-lived connection. A page the browser keeps for going back stays alive in
   the back-forward cache with its stream open, so a few visits in the same tab hold every connection the browser gives
   one host and the next page cannot read anything. Close it when this page is put away; open it again when the same
   page comes back, and the host can release what the old subscription held. */
/* The page's one push stream. Its listeners stay as it closes and opens again: `open(url)` and `close()` change only
   the EventSource under it. Each named push is delivered once to its listeners so the receive span measures the whole
   dispatch, with native EventTarget semantics for listener exceptions and removal during dispatch; `{ signal }`
   removes a listener when it aborts. `names()` are the pushes listened to, which the page takes (hlSubscribe), and
   `changed` is called when one is listened to first or no more. A listener added with `{ counted: false }` does not
   make the page take its push (a resource takes its own while it is held), and neither do the stream's own events. */
function hlPushStream(changed) {
  const own = new Set(['open', 'error', 'message', 'push.connected']), listeners = new Map(), counts = new Map();
  let source = null, connected = false;
  const dispatch = function (name, e) {
    const group = listeners.get(name);
    if (!group?.size) return;
    span('sse.receive', { event: name }, function () {
      for (const listener of [...group.keys()]) {
        if (!group.has(listener)) continue;
        try { listener(e); } catch (error) { reportError(error); }
      }
    });
  };
  const bind = function (name) { source?.addEventListener(name, function (e) { dispatch(name, e); }); };
  const count = function (name, by) {
    if (own.has(name)) return;
    const was = counts.get(name) || 0, now = was + by;
    if (now) counts.set(name, now); else counts.delete(name);
    if (!was !== !now) changed?.();
  };
  const stream = {
    addEventListener: function (name, fn, options) {
      const signal = options?.signal;
      if (signal?.aborted) return;
      let group = listeners.get(name);
      if (!group) {
        group = new Map();
        listeners.set(name, group);
        bind(name);
      }
      if (group.has(fn)) return;
      const counted = options?.counted !== false;
      group.set(fn, counted);
      if (counted) count(name, 1);
      signal?.addEventListener('abort', function () { stream.removeEventListener(name, fn); }, { once: true });
    },
    removeEventListener: function (name, fn) {
      const group = listeners.get(name);
      if (!group?.has(fn)) return;
      const counted = group.get(fn);
      group.delete(fn);
      if (counted) count(name, -1);
    },
    /* fn(payload) for each push of that name. */
    listen: function (name, fn, options) {
      stream.addEventListener(name, function (e) { fn(e.data !== undefined ? JSON.parse(e.data) : undefined); }, options);
    },
    names: function () { return [...counts.keys()].sort(); },
    /* Whether a stream is open (or opening), and whether it has opened. */
    active: function () { return !!source; },
    connected: function () { return connected; },
    open: function (url) {
      source?.close?.();
      connected = false;
      const mine = source = new EventSource(url);
      mine.addEventListener('open', function () { if (source === mine) connected = true; });
      listeners.forEach(function (_, name) { bind(name); });
    },
    close: function () {
      source?.close?.();
      source = null;
      connected = false;
    },
    dispatch: dispatch,
  };
  return stream;
}
/* The page's handlers go on its stream once; each connection opens with what the page takes in its address, so what
   it listens to reaches it from the start. */
let hlPushHandled = false;
function hlConnect() {
  if (HL_EVENTS.active()) return;
  if (!hlPushHandled) {
    hlPushHandled = true;
    hlPushHandlers(HL_EVENTS);
  }
  const want = hlSubscriptionWanted();
  hlSubClient = '';
  hlSubOpened = JSON.stringify(want);
  HL_EVENTS.open(webApiPath('/api/events', null, { events: want.events.join(','), topics: want.topics.join(',') }));
}
function hlPushHandlers(es) {
  /* A handler that returns false says nothing on this page can have changed (a stream in a topic that is not the open one): no redraw. */
  const on = function (name, fn) { es.listen(name, function (data) { if (fn(data) !== false) hlDrawSoon(); }); };
  es.addEventListener('error', function () {
    HL_TOPIC_CACHE.clear();
    // EventSource hides HTTP status. Check the session even if this page is otherwise idle.
    if (es.active() && navigator.onLine) hlFetch('GET', '/api/console/about').catch(function () {});
  });
  referenceLabelsListen(es);
  hlNavListen(es);
  hlTopicViewListen(es);
  /* The saved theme document and the installed packs come pushed as they change: what was saved is taken as is, and a
     pack installed again (or removed) under the one this page runs makes it load again. */
  es.addEventListener('console.themes', function (e) {
    if (typeof THEME_DOCS === 'undefined' || !THEME_DOCS) return;
    const change = JSON.parse(e.data);
    const view = change.op === 'remove' ? null : (change.items || [])[0];
    if (view && view.themes) pdlThemesRefresh(view.themes);
  });
  es.addEventListener('console.theme_packs', function (e) {
    if (typeof THEME_PACKS === 'undefined' || !THEME_PACKS) return;
    const change = JSON.parse(e.data);
    let list = PACK_LIST.slice(), changed;
    if (change.op === 'replace') list = change.items || [];
    else if (change.op === 'upsert') {
      (change.items || []).forEach(function (pack) {
        const at = list.findIndex(function (p) { return p.id === pack.id; });
        if (at >= 0) list[at] = pack; else list.push(pack);
      });
      changed = (change.items || [])[0]?.id;
    } else if (change.op === 'remove') {
      list = list.filter(function (p) { return (change.ids || []).indexOf(p.id) < 0; });
      changed = (change.ids || [])[0];
    }
    pdlPacksRefresh(list, changed);
  });
  /* Topics are pushed as rows in the shape GET /api/topics/:id returns; how the tree moved follows a row's change on
     its own (counts, which parents have children, the pages it leaves or joins). */
  const topicChanged = function (topic) {
    const previous = hlTopic(topic.id);
    const here = HL.topic?.id === topic.id && topic.deletedAt === null;
    const id = HL.topic?.id;
    const path = id && (HL_TOPIC_ABOUT.peek(id)[0]?.path || hlTopicPath(id));
    const upstream = !here && path && path.some(function (t) { return t.id === topic.id; })
      && (previous?.parentId !== topic.parentId || JSON.stringify(previous?.caps) !== JSON.stringify(topic.caps));
    const views = (here || upstream) && S.route === 'chat' ? hlTopicViewAvailability(id) : null;
    if (previous || here || upstream || HL_TOPIC_CATALOG || hlNavAcceptTopic(topic)) hlRememberTopic(topic);
    hlNavTopicPatched(topic);
    if (S.dialog?.kind === 'hlTopicSet' && HU.topicSet?.id === topic.id) hlTsOptionsRead(HU.topicSet);
    if (here) {
      hlStreamMarkDirty();
      if (previous?.archivedAt !== topic.archivedAt) {
        hlRunTouchAll();
        if (topic.archivedAt != null) {
          HU.floor = null;
          HU.quote = '';
          hlComposerPickerClose();
        } else hlRevealTopic(topic.id);
      }
    }
    if (views !== null && views !== hlTopicViewAvailability(id)) hlPanelApplyTopic(id);
  };
  on('topics', function (change) {
    if (change.op === 'upsert') {
      change.items.forEach(topicChanged);
      return;
    }
    if (change.op !== 'remove') return false;
    const gone = new Set(change.ids);
    for (const id of gone) {
      HL_TOPIC_CACHE.delete(id);
      if (HL_TOPIC_OPEN?.id === id) hlCancelTopicOpen();
      HL.topics.delete(id);
      HL_TOPIC_COULD.delete(id);
      HL_TOPIC_VER.touch(id);
      HL_TOPIC_VER.touchStruct();
      delete HU.composeRefs[id];
      hlAttachKeep(id, []);
    }
    HL.drafts = HL.drafts.filter(function (draft) { return !gone.has(draft.topicId); });
  });
  on('topics.tree', hlNavTreePatched);
  /* A plugin asks for an address to be shown beside the topic it belongs to (a work a member opened): shown when that topic is the one open. */
  on('console.open', function (d) {
    if (HL.topic?.id !== d.topicId || S.route !== 'chat') return false;
    if (d.source) hlOpenSelectionSource(d.topicId, d.source, { dispatched: true });
    else hlWorkbenchShow(d.url, d.title, d.frame, d.initialUrl);
    return false;
  });
  on('turn.started', function (d) {
    const t = HL.topic?.id === d.turn.topicId ? HL.topic : null;
    const key = hlLiveKey(d.turn);
    const active = key ? t?.live[key] : null;
    if (!key || t?.turns[hlTurnId(d.turn)]?.endedAt != null || (active && (active.turnId === d.turn.turnId || active.startedAt > d.turn.startedAt))) return false;
    if (!t) return false;
    hlSyncChanged(t);
    hlLiveStampActivity(t, d.turn, Date.now());
    t.live[key] = d.turn;
    if (d.turn.messageId) delete t.queuedRetries?.[d.turn.messageId];
    if (d.turn.thread && d.turn.thread !== d.turn.messageId && !d.turn.threadDeleted) hlEnsureFloor(t, d.turn.thread);
    hlRunTouchMember(d.turn.memberId);
    HL_RUN_VER.touch('turns');
    HL_RUN_VER.touch('trace');
    hlStreamMarkDirty();
  });
  on('turn.model', function (d) {
    const t = HL.topic?.id === d.topicId ? HL.topic : null, key = hlLiveKey(d), turn = key ? t?.live[key] : null;
    if (!turn || turn.turnId !== d.turnId || turn.model === d.model) return false;
    turn.model = d.model;
    const moved = hlLiveTouchActivity(t, turn, Date.now());
    hlRunTouchMember(turn.memberId);
    if ((typeof hlViewShown === 'function' && hlViewShown('run')) || HU.trajFocus) HL_RUN_VER.touch('trace');
    if (d.messageId) {
      if (moved) { hlStreamMarkDirty(); hlStreamTouch(d.messageId); }
      else hlStreamTouchFast(d.messageId);
    } else if (moved) hlStreamMarkDirty();
  });
  on('turn.stream', function (d) {
    const t = HL.topic?.id === d.topicId ? HL.topic : null, key = hlLiveKey(d), turn = key ? t?.live[key] : null;
    if (!turn || turn.turnId !== d.turnId) return false;
    const part = turn.parts[d.index];
    const offset = d.offset ?? part?.text?.length;
    if (d.index > turn.parts.length || (!d.part && (part?.text === undefined || part.text.length < offset))) {
      if (t.resync) hlSyncChanged(t);
      else void hlResyncTopic();
      return false;
    }
    let changed = false;
    if (d.part) {
      if (!part || !hlNewerStreamPart(part, d.part)) {
        changed = !part || !hlSameValue(part, d.part);
        if (changed) turn.parts[d.index] = d.part;
      }
    } else {
      const added = d.delta.slice(part.text.length - offset);
      if (added) { part.text += added; changed = true; }
    }
    if (!changed) return false;
    const moved = hlLiveTouchActivity(t, turn, Date.now());
    if (typeof hlViewShown === 'function' && hlViewShown('run')) { hlRunTouchMember(turn.memberId); HL_RUN_VER.touch('trace'); }
    else if (HU.trajFocus) HL_RUN_VER.touch('trace');
    if (d.messageId) {
      if (moved || (d.part && !hlIsSimpleStreamPart(d.part))) { hlStreamMarkDirty(); hlStreamTouch(d.messageId); }
      else hlStreamTouchFast(d.messageId);
    } else if (moved) hlStreamMarkDirty();
  });
  on('turn.ended', function (d) {
    const t = HL.topic?.id === d.turn.topicId ? HL.topic : null;
    const id = d.turn.replyId, tid = hlTurnId(d.turn), mid = d.discardedReplyId || id || tid;
    const active = mid ? t?.live[mid] : null;
    if (!t) return false;
    hlSyncChanged(t);
    if (d.message) hlUpdateMessage(t, d.message);
    if (hlTurnId(active) === tid) {
      if (typeof hlKeepTurnFloorTriggers === 'function') hlKeepTurnFloorTriggers(t, active, d.message);
      delete t.live[mid];
    }
    if (d.discardedReplyId) {
      if (HU.trajFocus === d.discardedReplyId) HU.trajFocus = id;
      if (typeof hlTrajRetarget === 'function') hlTrajRetarget(d.discardedReplyId, id);
    }
    if (t.turns[tid]) t.turns[tid] = d.turn;
    else t.turns = { [tid]: d.turn, ...t.turns };
    hlRunTouchMember(d.turn.memberId);
    HL_RUN_VER.touch('turns');
    HL_RUN_VER.touch('trace');
    hlStreamMarkDirty();
  });
  on('message.appended', function (d) {
    const m = d.message, t = HL.topic?.id === m.topicId ? HL.topic : null;
    if (HL_DELETED.has(m.id)) return false;
    const activity = typeof hlNavTopicActivity === 'function' ? hlNavTopicActivity(m.topicId, m.createdAt) : false;
    const active = t?.live[m.id];
    if (active && active.turnId !== m.turnId) return activity;
    if (t) {
      if (active) {
        if (typeof hlKeepTurnFloorTriggers === 'function') hlKeepTurnFloorTriggers(t, active, m);
        hlChatFindSettled(m);
        delete t.live[m.id];
        hlSyncChanged(t);
      }
      if (!t.messages.some(function (x) { return x.id === m.id; })) t.messages.push(m);
      hlStreamMarkDirty();
      HL_RUN_VER.touch('trace');
      if (active?.memberId) hlRunTouchMember(active.memberId);
      if (m.from?.kind === 'member' && m.from.id !== 'owner') hlRunTouchMember(m.from.id);
      if (m.thread && m.thread !== m.id && !m.threadDeleted) hlEnsureFloor(t, m.thread);
    }
    return !!t || activity;
  });
  /* A structured part may update inside a live reply before the message has a position in the channel. */
  on('message.changed', function (d) {
    const m = d.message, t = HL.topic?.id === m.topicId ? HL.topic : null;
    const current = t?.live[m.id]?.turnId || t?.messages.find(function (was) { return was.id === m.id; })?.turnId;
    if (current && current !== m.turnId) return false;
    if (m.status === 'processing' || m.seq === null) {
      const turn = t?.live[m.id];
      if (turn && turn.turnId === m.turnId) {
        if (hlSameValue(turn.parts, m.parts)) return false;
        const structural = hlHasStructuredPartChange(turn.parts, m.parts);
        turn.parts = m.parts;
        const moved = hlLiveTouchActivity(t, turn, Date.now());
        hlSyncChanged(t);
        hlRunTouchMember(turn.memberId);
        HL_RUN_VER.touch('trace');
        if (moved || structural) { hlStreamMarkDirty(); hlStreamTouch(m.id); }
        else hlStreamTouchFast(m.id);
        return true;
      }
      return false;
    }
    const updated = t ? hlUpdateMessage(t, m) : false;
    if (updated && m.thread && !m.threadDeleted) hlEnsureFloor(t, m.thread);
    if (updated) {
      hlSyncChanged(t);
      hlStreamMarkDirty();
      HL_RUN_VER.touch('trace');
      if (m.from?.kind === 'member' && m.from.id !== 'owner') hlRunTouchMember(m.from.id);
    }
    return updated;
  });
  on('message.deleted', hlMsgRemoved);
  /* Each affected source gets its whole visible receipt map, even if the reply is off-page. */
  on('message.reads', function (d) {
    const t = HL.topic;
    if (t?.id !== d.topicId) return false;
    hlSyncChanged(t);
    let changed = false;
    for (const m of t.messages) {
      const next = d.receipts[m.id];
      if (!next || hlSameValue(m.readBy || {}, next)) continue;
      if (Object.keys(next).length) m.readBy = next;
      else delete m.readBy;
      changed = true;
    }
    if (changed) hlStreamMarkDirty();
    return changed;
  });
}

function hlListen() {
  let resume;
  function disconnect() {
    clearTimeout(resume);
    HL_EVENTS.close();
  }
  function reconnect() {
    if (document.visibilityState === 'hidden') return;
    disconnect();
    // pageshow, visibilitychange and online may arrive together. The new stream's open handler resyncs once.
    resume = setTimeout(hlConnect, 50);
  }
  document.addEventListener('visibilitychange', function () {
    HL_VER.touch('visible');
    hlViewChanged();
    if (document.visibilityState === 'visible') {
      if (typeof tickSync === 'function') tickSync(true);
      hlDrawSoon();
      reconnect();
    }
  });
  window.addEventListener('pagehide', disconnect);
  window.addEventListener('pageshow', function (event) { if (event.persisted || !HL_EVENTS.active()) reconnect(); });
  window.addEventListener('online', reconnect);
  hlConnect();
}
