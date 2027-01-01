/* The settings pages that read what they show; members and clients. */
'use strict';
/* ── other pages: each reads what it shows when it opens, and again after one of its actions ── */
const HLP_VER = pdlKeyed('hlp');
const HLP = hlReactiveObj({}, HLP_VER, {
  adapters: { init: null },
  instances: { init: [] },
  config: { init: null },
  plugins: { init: [] },
  hostPaths: { init: null },
  hooks: { init: [] },
  approvalOps: { init: null },
  hostAbout: { init: null },
  storage: { init: null },
  pluginCatalog: { init: null },
  pluginCatalogPending: { init: false },
  pluginCatalogRequest: { init: null },
  pluginJobs: { init: [] },
  dirPickBusy: { init: '' },
  move: { init: null },
});
STATE_ROOTS.hl = function () { return HU; };
/* The clients the host supports (with the latest probe of each), the host's directories, the injection points and
   the npm install jobs: each pushed in its query's shape and read when a page first needs it. */
const HL_ADAPTERS = hlResource('adapters', {
  key: function (a) { return a.name; },
  resident: true,
  read: function (_scope, opts) { return hlFetch('GET', webApiPath('/api/adapters', null, opts?.fresh ? { fresh: true } : undefined)); },
});
HL_ADAPTERS.on(function (items) { HLP.adapters = items; hlDrawSoon(); });
/* Asking again probes the clients again (after a login or install finished). */
function hlAdaptersRead(probe) {
  return (probe ? HL_ADAPTERS.refresh() : HL_ADAPTERS.load()).then(function () { return HLP.adapters; });
}
const HL_HOST_PATHS = hlResource('host.paths', {
  key: function () { return 'paths'; }, resident: true,
  read: function () { return hlFetch('GET', '/api/host/paths').then(function (paths) { return [paths]; }); },
});
HL_HOST_PATHS.on(function (items) { HLP.hostPaths = items[0] || null; hlDrawSoon(); });
const HL_HOOKS = hlResource('hooks', { key: function (point) { return point.name; }, resident: true, read: function () { return hlFetch('GET', '/api/hooks'); } });
HL_HOOKS.on(function (items) { HLP.hooks = items; hlDrawSoon(); });
const HL_PLUGIN_JOB_LIST = hlResource('plugin.jobs', { resident: true, read: function () { return hlFetch('GET', '/api/plugin-jobs'); } });
HL_PLUGIN_JOB_LIST.on(function (items, change) { return hlPluginJobsHeld(items, change); });   /* defined with the plugins page */
function hlReload(what) {
  const reads = {
    members: function () { return Promise.all([hlAdaptersRead(), hlConfigRefresh()]); },
    instances: hlBusy,
    settings: function () { return Promise.all([hlConfigRefresh(), HL_PLUGIN_LIST.load()]); },
    about: function () {
      return hlFetch('GET', '/api/console/about').then(function (info) { HLP.hostAbout = info; }, function (error) {
        HLP.hostAbout = null;
        hlFail(error);
      });
    },
    system: function () {
      return Promise.all([
        hlConfigRefresh(),
        hlFetch('GET', '/api/host/status'),
        HL_HOST_PATHS.load()
      ]).then(function (r) {
        HLP.storage = r[1];
      });
    },
    hooks: function () { return HL_HOOKS.load(); },
    pluginJobs: function () { return HL_PLUGIN_JOB_LIST.load(); },
    pluginCatalog: function () {
      HLP.pluginCatalogPending = true;
      render(true);
      const request = HLP.pluginCatalogRequest = hlFetch('GET', '/api/plugin-catalog');
      return request.then(function (sources) {
        if (HLP.pluginCatalogRequest !== request) return;
        HLP.pluginCatalogPending = false;
        HLP.pluginCatalog = { sources: Array.isArray(sources) ? sources : [] };
      }, function (error) {
        if (HLP.pluginCatalogRequest !== request) return;
        HLP.pluginCatalogPending = false;
        HLP.pluginCatalog = { sources: [], error: error.message };
      });
    }
  };
  return reads[what]().then(function () { render(true); });
}
PAGES.member = function () { return pdlView('page.members'); };
['members', 'plugins', 'theme', 'system', 'about'].forEach(function (route) { PAGES[route] = function () { return pdlView('page.' + route); }; });
PDL_PAGES.system = Object.assign(PDL_PAGES.system || {}, { routeItem: true });
/* Reading starts after a page renders at its entry; view models stay pure and draw what is held. */
const HL_PAGE_SEEN = {};
function hlReadPageOnce(what) {
  const key = S.route + ':' + NAV.seq;
  if (HL_PAGE_SEEN[what] === key) return;
  HL_PAGE_SEEN[what] = key;
  hlReload(what).catch(hlFail);
}
function hlSyncPageReads() {
  if (!HL.ready) return;
  hlFirstSync();
  if (S.route === 'members') {
    hlReadPageOnce('members');
    hlReadPageOnce('instances');
  } else if (S.route === 'member') {
    const id = navArg('p');
    const identity = id && hlIdentity(id), member = hlHasMemberSettings(identity) ? identity : null;
    if (member && member !== HL.owner) {
      hlReadPageOnce('members');
      hlReadPageOnce('instances');
    }
  } else if (S.route === 'plugins') {
    hlReadPageOnce('settings');
    hlReadPageOnce('hooks');
    hlReadPageOnce('pluginCatalog');
    hlReadPageOnce('pluginJobs');
  } else if (S.route === 'about') {
    hlReadPageOnce('about');
  } else if (S.route === 'system') {
    hlReadPageOnce('system');
  }
}
onRender(hlSyncPageReads);
BADGES.hlPanelChat = function () {
  if (!HL.topic || hlStreamVisible(HL.topic.id)) return 0;
  const tid = HL.topic.id;
  if (typeof HL_NAV_ROW !== 'undefined') HL_NAV_ROW.get(tid);
  const n = hlAttentionItems().filter(function (item) { return item.topicId === tid; }).length;
  return n || (hlNavUnread(tid));
};
/** The member a topic is fixed to by its routing, when it is fixed to a member rather than its channel. */
function hlFixedMember(topic) { const r = topic && topic.routing; return r && r.mode === 'fix' && r.target !== 'topic' ? r.target : ''; }
function hlTopicHasExternal(topicId) {
  return !!topicId && HL_RECIPIENTS.ready(topicId) && HL_RECIPIENTS.list(topicId).some(function (m) { return m.kind === 'external'; });
}
function hlTopicHasLocalScope(topicId) {
  return !!topicId && (hlTopicHasExternal(topicId) || hlTopic(topicId)?.visibility === 'local');
}
/* An external participant of the topic, or one whose historical profile the host resolves: the same lookup as their
   name and avatar. A profile still being read is not external yet; the page redraws once it arrives. */
function hlIsExternalMember(id, topicId) {
  if (!id || id === HL.owner.id || hlMember(id)) return false;
  return hlExternal(id, topicId)?.kind === 'external';
}
function hlMsgRestricted(m) {
  const v = m?.visibility;
  return v === 'local' || Array.isArray(v);
}
function hlMsgListScopeLabel(vis, topicId) {
  if (!Array.isArray(vis)) return '';
  const sep = tc('hl.common.sepList');
  const names = [];
  const seen = new Set();
  for (const id of vis) {
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const who = hlIdentity(id, topicId);
    names.push(who === HL.owner ? (who.name || tc('hl.common.you')) : (who?.name || tc('hl.common.removedMember')));
  }
  if (!names.length) return tc('hl.msg.restrictedScope');
  return names.length <= 3
    ? tc('hl.msg.onlyVisibleTo', names.join(sep))
    : tc('hl.msg.onlyVisibleToCount', names.slice(0, 2).join(sep), names.length);
}
function hlMsgVisibilityTag(m, topicId) {
  const v = m?.visibility;
  if (v === 'local') return hlTopicHasLocalScope(topicId) ? tc('hl.msg.localOnly') : '';
  if (Array.isArray(v)) return hlMsgListScopeLabel(v, topicId);
  return '';
}
function hlVisibilityAllowsMember(vis, member) {
  if (!vis || vis === 'all') return true;
  if (vis === 'local') return !!member && (member === HL.owner || !!hlMember(member.id));
  return Array.isArray(vis) ? vis.includes(member?.id) : true;
}
/** Mirror of core's handoffRecipient for owner-initiated forwards into a destination topic. */
function hlForwardDefaultTargets(topicId) {
  const dest = hlTopic(topicId);
  if (!dest) return [];
  const avail = hlRecipients(topicId);
  const ok = function (id) { return !!id && avail.some(function (m) { return m.id === id; }); };
  if (dest.routing?.mode === 'fix') {
    const fixed = hlFixedMember(dest);
    return ok(fixed) ? [fixed] : [];
  }
  const def = hlDefaultMemberId();
  if (ok(def)) return [def];
  if (!def && avail.length === 1) return [avail[0].id];
  return [];
}
function hlDefaultMemberId() { return hlConfigField('settings', 'a2a.defaultMember')?.value || ''; }
function hlDefaultMember() {
  const chosen = hlMember(hlDefaultMemberId());
  return chosen?.canReceive ? chosen : null;
}
const HL_MEMBER_ORDER = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
function hlCompareMemberSettings(a, b) {
  return HL_MEMBER_ORDER.compare(a.adapter, b.adapter)
    || HL_MEMBER_ORDER.compare(hlMemberModel(a), hlMemberModel(b))
    || HL_MEMBER_ORDER.compare(a.name, b.name)
    || HL_MEMBER_ORDER.compare(a.handle, b.handle);
}
function hlFormatIdle(ts) {
  ts = fmtTs(ts);
  if (!isFinite(ts)) return '';
  const s = Math.max(0, Math.round((ioNow() - ts) / 1000));
  return tc('hl.members.idle', s < 90 ? tc('hl.members.sec', s) : s < 5400 ? tc('hl.members.min', Math.round(s / 60)) : tc('hl.members.hour', Math.round(s / 3600)));
}
if (typeof FORMATS !== 'undefined') FORMATS.hlIdle = hlFormatIdle;
if (typeof TICK_TEXT !== 'undefined' && typeof TICK_SLOW !== 'undefined') {
  TICK_TEXT.hlIdle = function (node) { return hlFormatIdle(Number(node.dataset.ts)); };
  TICK_SLOW.add('hlIdle');
}
/** Deterministic 1v1 topic id for a local agent member. Rule is permanent once deployed. */
function hlMemberChatTopicId(memberId) {
  const id = String(memberId ?? '');
  const match = /^mem_([1-9a-z][0-9a-z]*)$/.exec(id);
  if (match) return 'top_dm' + match[1];
  const bytes = new TextEncoder().encode(id);
  let hex = '';
  for (let i = 0; i < bytes.length; i++) hex += bytes[i].toString(16).padStart(2, '0');
  return 'top_dm0' + hex;
}
function hlCanDirectChat(member) {
  return !!member && member.kind === 'agent' && !!member.enabled;
}
const HL_MEMBER_CHAT_PENDING = new Map();
let hlMemberChatSeq = 0;
async function hlEnsureMemberChatTopic(member) {
  const id = hlMemberChatTopicId(member.id);
  const unarchive = function (topic) {
    if (!topic || topic.archivedAt == null) return Promise.resolve(topic);
    return hlFetch('POST', webApiPath('/api/topics/:id/unarchive', { id }), {});
  };
  let existing = null;
  try {
    existing = await hlFetch('GET', webApiPath('/api/topics/:id', { id }));
  } catch (error) {
    if (error?.status !== 404) throw error;
  }
  if (existing) return unarchive(existing);
  try {
    return await hlFetch('POST', '/api/topics', {
      id: id, title: member.name, members: [member.id], routing: { mode: 'fix', target: member.id },
    });
  } catch (error) {
    if (error?.status !== 409) throw error;
  }
  try {
    const restored = await hlFetch('POST', webApiPath('/api/trash/:id/restore', { id }), {});
    return await unarchive(restored?.topic || restored);
  } catch (error) {
    if (error?.status !== 404 && error?.status !== 409) throw error;
  }
  return unarchive(await hlFetch('GET', webApiPath('/api/topics/:id', { id })));
}
A.hlMemberChat = function (d) {
  const member = hlMember(d?.id);
  if (!hlCanDirectChat(member)) return;
  const id = hlMemberChatTopicId(member.id);
  const seq = ++hlMemberChatSeq;
  if (typeof hlCancelTopicOpen === 'function') hlCancelTopicOpen();
  const openSeq = typeof HL_TOPIC_OPEN_SEQ === 'number' ? HL_TOPIC_OPEN_SEQ : 0;
  const navSeq = typeof NAV !== 'undefined' ? NAV.seq : 0;
  const stillActive = function () {
    return seq === hlMemberChatSeq
      && (typeof HL_TOPIC_OPEN_SEQ !== 'number' || HL_TOPIC_OPEN_SEQ === openSeq)
      && (typeof NAV === 'undefined' || NAV.seq === navSeq);
  };
  let pending = HL_MEMBER_CHAT_PENDING.get(id);
  if (!pending) {
    pending = hlEnsureMemberChatTopic(member).finally(function () {
      if (HL_MEMBER_CHAT_PENDING.get(id) === pending) HL_MEMBER_CHAT_PENDING.delete(id);
    });
    HL_MEMBER_CHAT_PENDING.set(id, pending);
  }
  return pending.then(function (topic) {
    if (!topic?.id) return topic;
    if (typeof hlRememberTopic === 'function') hlRememberTopic(topic);
    if (!stillActive()) return topic;
    if (typeof hlOpen === 'function') hlOpen('chat-' + topic.id);
    else if (typeof A.hlTopic === 'function') A.hlTopic({ id: topic.id });
    return topic;
  }, function (error) {
    if (stillActive()) hlFail(error);
  });
};
VM.hlMembers = function () {
  const id = S.route === 'member' && navArg('p');
  const identity = id && hlIdentity(id), member = hlHasMemberSettings(identity) ? identity : null;
  const ownerDetail = member === HL.owner;
  const list = id ? 'hl-member-' + id : 'hl-members';
  if (member?.adapter && !Object.hasOwn(S.folds, FOLD_ROW + list)) S.folds[FOLD_ROW + list] = id;
  const members = id ? (member && !ownerDetail ? [member] : []) : HL.members.filter(hlHasMemberSettings).sort(hlCompareMemberSettings);
  const me = id ? (ownerDetail ? member : null) : HL.owner;
  const adapters = HLP.adapters || [], on = hlRecipients(), def = hlDefaultMember();
  return {
    title: id ? member?.name || tc('hl.members.detailTitle') : tc('hl.pdl.s103'),
    help: id ? '' : tc('hl.pdl.s171'),
    list: list, listing: !id, ownerDetail: ownerDetail,
    empty: id ? tc(identity ? 'hl.boot.linkCannotOpen' : 'hl.members.removed') : tc('hl.pdl.s208'),
    me: me ? [{ id: me.id, name: me.name, sub: ownerDetail ? '@' + me.handle : tc('hl.members.meSub', me.handle) }] : [],
    many: !id && on.length > 1, onOpts: on.map(function (m) { return m.id; }), defaultMember: def ? def.id : '',
    members: members.map(function (m) {
      const a = adapters.find(function (x) { return x.name === m.adapter; });
      const instances = HLP.instances.filter(function (i) { return i.memberId === m.id; }).map(function (i) {
        const topic = hlTopicRef(i.topicId), title = topic ? topic.title : tc('hl.members.deletedTopic');
        return { key: i.topicId + ':' + i.memberId, topicId: i.topicId, memberId: i.memberId, title: title,
          busy: i.busy, lastUsedAt: i.lastUsedAt, state: i.busy ? tc('hl.members.busy') : hlFormatIdle(i.lastUsedAt),
          go: topic ? webAddress(i.topicId) : '', goLabel: tc('hl.members.openTopic', title),
          stopLabel: tc('hl.members.stopInstance', m.name, title) };
      });
      const active = instances.filter(function (i) { return i.busy; }).length;
      return { id: m.id, name: m.name, isDefault: !!def && def.id === m.id && on.length > 1,
        canChat: hlCanDirectChat(m),
        instanceCounts: tc('hl.members.instanceCounts', active, instances.length - active),
        sub: ['@' + m.handle, a ? a.title : m.adapter, hlMemberModel(m)].filter(Boolean).join(' · ') + (m.enabled ? '' : tc('hl.members.disabledTag')),
        on: m.enabled, instances: instances };
    })
  };
};
/* Adding a client starts a member draft from its template with the next free @ name. */
function hlQuickMember(adapter) {
  const template = adapter.memberTemplate || {}, base = template.name || adapter.title.split('（')[0];
  const identities = HL.members.concat(HL.owner);
  let number = 1, handle = adapter.name;
  while (identities.some(function (m) { return m.handle === handle; })) {
    number++;
    handle = adapter.name + number;
  }
  return { name: number === 1 ? base : base + ' ' + number, handle: handle, adapter: adapter.name, options: pdlClone(template.options || {}),
    color: template.color, icon: adapter.icon };
}
function hlClientIdentity(a) {
  return { name: a.icon ? a.title : (a.memberTemplate?.name || a.title), avatarPath: a.icon, color: a.memberTemplate?.color };
}
VM.hlClients = function () {
  return { empty: tc(HLP.adapters ? 'hl.members.noClients' : 'hl.pdl.s147'), clients: (HLP.adapters || []).map(function (a) {
    const missing = a.capabilities.detect && !a.detected.installed;
    return {
      name: a.name,
      title: a.title,
      identity: hlClientIdentity(a),
      meta: a.detected.version || a.detected.note || (missing ? tc('hl.members.clientMissing') : ''),
    };
  }) };
};
CHANGES.hlDefault = function (e) { hlFetch('PUT', '/api/config', { scope: 'settings', updates: { 'a2a.defaultMember': e.target.value } }).then(function () { return hlReload('members'); }).catch(hlFail); };
function hlAvatarLinks(id, removable) {
  const links = [{ label: tc('hl.members.pickImage'), act: 'hlAvatarPick', args: { id: id } }];
  if (removable) links.push({ label: tc('hl.members.removeAvatar'), act: 'hlAvatarClear', args: { id: id } });
  return links;
}
function hlAvatarField(id, lead) {
  return { id: id, label: tc('hl.members.avatarLabel'), revision: 0,
    avatar: { lead: lead, label: tc('hl.members.pickAvatar'), accept: 'image/*', change: 'hlAvatarPhoto' },
    links: hlAvatarLinks(id, !!lead.avatarPath) };
}
function hlAvatarPng(photo) {
  if (photo.reading || photo.problem) throw new Error(photo.problem || tc('hl.members.avatarReading'));
  return photo.png;
}
A.hlOwnerEdit = function () {
  const photo = hlAvatarField('hl-o-photo', { name: HL.owner.name, avatarPath: HL.owner.avatarPath });
  dialog({ title: tc('hl.common.me'), ok: tc('hl.common.save'), danger: false, fields: [photo,
    { id: 'hl-o-name', label: tc('hl.common.name'), value: HL.owner.name, req: true, help: tc('hl.members.ownerNameHelp') },
    { id: 'hl-o-handle', label: tc('hl.common.handle'), value: HL.owner.handle, req: true, help: tc('hl.members.ownerHandleHelp') }],
    on: function () {
      const png = hlAvatarPng(photo);
      const name = val('hl-o-name'), handle = val('hl-o-handle');
      if (!name || !handle) return false;
      return hlFetch('PUT', '/api/owner', { name: name, handle: handle, avatarPng: png }).then(hlSetOwner);
    } });
};
async function hlAvatarRead(field, file) {
  const revision = ++field.revision;
  const src = URL.createObjectURL(file);
  field.reading = true; field.problem = ''; field.foot = tc('hl.members.imageReading');
  S.dialog.error = ''; render(true);
  try {
    const img = new Image();
    img.src = src;
    await img.decode();
    if (dlgFieldById(field.id) !== field || field.revision !== revision) return;
    const side = Math.min(img.naturalWidth, img.naturalHeight), canvas = document.createElement('canvas');
    canvas.width = canvas.height = Math.min(256, side);
    const ctx = canvas.getContext('2d');
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(img, (img.naturalWidth - side) / 2, (img.naturalHeight - side) / 2, side, side, 0, 0, canvas.width, canvas.height);
    const preview = canvas.toDataURL('image/png');
    field.png = preview.slice('data:image/png;base64,'.length);
    field.avatar.lead.avatarPath = preview;
    field.foot = ''; field.links = hlAvatarLinks(field.id, true);
  } catch {
    if (dlgFieldById(field.id) !== field || field.revision !== revision) return;
    field.problem = tc('hl.members.imageReadErr');
    field.foot = field.problem; field.links = hlAvatarLinks(field.id, true);
  } finally {
    URL.revokeObjectURL(src);
    if (dlgFieldById(field.id) === field && field.revision === revision) {
      field.reading = false; render(true);
    }
  }
}
A.hlAvatarPick = function (d) { document.getElementById(d.id).click(); };
CHANGES.hlAvatarPhoto = function (e) {
  const file = e.target.files[0];
  if (file) hlAvatarRead(dlgFieldById(e.target.id), file);
};
A.hlAvatarClear = function (d) {
  const field = dlgFieldById(d.id);
  field.revision++;
  field.reading = false; field.problem = ''; field.foot = ''; field.png = null;
  field.avatar.lead.avatarPath = undefined; field.links = hlAvatarLinks(d.id, false);
  S.dialog.error = ''; render(true);
};
A.hlClientsRefresh = function () { return hlAdaptersRead(true).then(function () { render(true); }, hlFail); };
A.hlClients = function () { dialog({ kind: 'hlClients' }); return A.hlClientsRefresh(); };

/* The empty home owns this selection for one visit. Member and adapter collections remain authoritative. */
let hlFirst = null;
function hlNeedsMember() {
  HLP_VER.get('first');
  return !!(hlFirst?.saving || hlFirst?.saved.size) || !HL.members.some(function (m) { return m.adapter || m.canReceive; });
}
function hlFirstChanged() { HLP_VER.touch('first'); hlDrawSoon(); }
function hlFirstClients() {
  return (HLP.adapters || []).filter(function (a) { return a.capabilities.detect && !a.capabilities.requiresCommand; });
}
// The installer knows which platforms it supports. Its status call never installs anything.
async function hlFirstInstall(state, row) {
  const field = hlConfigField('plugin:' + row.adapter.plugin, 'clientSetup');
  if (!field?.available) return;
  const step = field.actions?.find(function (action) { return action.id === 'install'; });
  if (!step?.call || step.call.ask?.length || field.statusCall?.ask?.length) return;
  try {
    const status = field.statusCall && await hlFetch('POST', field.statusCall.path, {});
    if (status && status.step !== 'install' && status.step !== 'progress') return;
    if (hlFirst !== state || state.rows.get(row.adapter.name) !== row) return;
    row.install = step.call.path;
    hlFirstChanged();
  } catch { /* No confirmed installation action for this platform. */ }
}
function hlFirstSync() {
  if (!hlIsTopicPage() || HL.topic || !hlNeedsMember()) {
    hlFirst = null;
    return;
  }
  if (!hlFirst) {
    hlFirst = { rows: new Map(), saved: new Set() };
    HL_HOST_PATHS.load().catch(hlFail);
    void hlFirstRead(false);
  } else if (!hlFirst.reading && hlFirst.source !== HLP.adapters) {
    hlFirstRows(hlFirst, false);
  }
}
async function hlFirstRead(fresh) {
  const state = hlFirst;
  if (!state || state.reading || state.saving) return;
  state.reading = true;
  state.error = '';
  hlFirstChanged();
  try {
    await hlAdaptersRead(fresh);
    if (hlFirst === state) hlFirstRows(state, fresh);
  } catch (error) {
    state.error = error.message;
  } finally {
    state.reading = false;
    hlFirstChanged();
  }
}
function hlFirstRows(state, fresh) {
  const before = state.rows;
  state.source = HLP.adapters;
  state.rows = new Map();
  const check = [];
  for (const a of hlFirstClients()) {
    const prior = before.get(a.name);
    const row = !fresh && prior?.adapter === a ? prior : { adapter: a, choice: prior?.choice, loggedIn: null };
    state.rows.set(a.name, row);
    if (row === prior || state.saved.has(a.name) || !webLocalConsole()) continue;
    if (!a.detected.installed) {
      if (hlResultView('terminal')) void hlFirstInstall(state, row);
      continue;
    }
    if (!a.capabilities.localLogin) continue;
    row.loggedIn = undefined;
    check.push(row);
  }
  hlFirstChanged();
  if (check.length) void hlLoadMemberCredentialsProvider().then(function () {
    for (const row of check) void hlFirstStatus(state, row);
  });
}
async function hlFirstStatus(state, row, afterLogin) {
  const name = row.adapter.name;
  if (state !== hlFirst || state.rows.get(name) !== row) return;
  try {
    const result = await ENGINE_PARTS.memberCredentials?.checkLocalLogin?.(name);
    row.loggedIn = result?.loggedIn ?? null;
  } catch {
    row.loggedIn = null;
  }
  if (state !== hlFirst || state.rows.get(name) !== row) return;
  if (row.loggedIn === false || (afterLogin && row.loggedIn === true)) delete row.choice;
  hlFirstChanged();
}
function hlFirstSelectable(row) {
  return row.adapter.detected.installed && (row.loggedIn === true || row.loggedIn === null);
}
function hlFirstChecked(row) {
  return hlFirstSelectable(row) && (row.choice ?? row.loggedIn === true);
}
VM.hlFirstMembers = function () {
  HLP_VER.get('first');
  const state = hlFirst, busy = !!(state?.reading || state?.saving || state?.opening);
  const local = webLocalConsole(), terminal = local && hlResultView('terminal');
  const clients = Array.from(state?.rows.values() || [], function (row) {
    const a = row.adapter, saved = state.saved.has(a.name), installed = a.detected.installed;
    const ready = row.loggedIn === true, pending = row.loggedIn === undefined;
    const toggle = !saved && hlFirstSelectable(row);
    const action = terminal && !saved && !pending && !ready &&
      (installed ? a.capabilities.localLogin && ENGINE_PARTS.memberCredentials?.openLocalLogin : row.install);
    const name = ready && !saved ? hlQuickMember(a).name : '';
    const meta = saved ? tc('hl.members.added') : !installed ? tc('hl.members.notFound')
      : pending ? tc('hl.pdl.s147') : ready ? tc(VIEWPORT.drawer && name === a.title ? 'hl.members.signedInShort' : 'hl.members.signedIn', name)
      : tc(row.loggedIn === false ? 'hl.members.signInNeeded' : 'hl.members.signInUnknown');
    return { name: a.name, title: a.title, identity: hlClientIdentity(a), meta: meta,
      toggle: toggle, on: toggle && hlFirstChecked(row), busy: busy,
      action: action ? tc(installed ? 'hl.members.signIn' : 'hl.ext.installMenu') : '' };
  });
  const path = HLP.hostPaths?.home;
  const shown = VIEWPORT.drawer ? path?.replace(/^.+([\\/][^\\/]+)$/, '…$1') : path;
  const selected = clients.some(function (c) { return c.on; });
  return { clients: clients, busy: busy, narrow: VIEWPORT.drawer, error: state?.error,
    empty: tc(!state || state.reading ? 'hl.pdl.s147' : 'hl.members.noClients'),
    path: path ? tc('hl.members.dataLocation', shown) : '', fullPath: path, remote: !local,
    start: tc(state?.saving ? 'hl.members.adding' : !state?.saved.size ? 'hl.members.start' : selected ? 'common.retry' : 'hl.common.continue'),
    disabled: busy || !(state?.saved.size || selected) };
};
A.hlFirstRefresh = function () { return hlFirstRead(true); };
A.hlFirstToggle = function (d) {
  const row = hlFirst?.rows.get(d.name);
  if (!row || hlFirst.saving || hlFirst.reading || hlFirst.saved.has(d.name) || !hlFirstSelectable(row)) return;
  row.choice = !hlFirstChecked(row);
  hlFirstChanged();
};
A.hlFirstSetup = async function (d) {
  const state = hlFirst, row = state?.rows.get(d.name);
  if (!row || state.opening || state.reading || state.saving || !webLocalConsole() || !hlResultView('terminal')) return;
  const a = row.adapter, install = !a.detected.installed;
  if (install ? !row.install : !ENGINE_PARTS.memberCredentials?.openLocalLogin) return;
  state.opening = true;
  state.error = '';
  hlFirstChanged();
  try {
    const result = install ? await hlFetch('POST', row.install, {})
      : { render: 'terminal', data: await ENGINE_PARTS.memberCredentials.openLocalLogin(a.name) };
    if (state !== hlFirst) return;
    const command = hlOpenResult(result.render, result.data, result.data?.title || tc('hl.members.loginTitle', a.title), async function (frame) {
      if (state !== hlFirst) return;
      const current = state.rows.get(a.name);
      if (!current) return;
      if (install) {
        if (!current.adapter.detected.installed) await hlFirstRead(true);
      } else await hlFirstStatus(state, current, true);
      const updated = state.rows.get(a.name);
      const success = install ? updated?.adapter.detected.installed : updated?.loggedIn;
      if (success && frame.code === 0 && !frame.signal && S.dialog?.result === command) { S.dialog = null; render(true); }
    });
    if (!command) state.error = result.label || tc('hl.members.noTerminal');
  } catch (error) {
    state.error = error.message;
  } finally {
    state.opening = false;
    hlFirstChanged();
  }
};
A.hlFirstStart = async function () {
  const state = hlFirst;
  if (!state || state.saving || state.reading || state.opening) return;
  const picked = Array.from(state.rows.values()).filter(function (row) {
    return !state.saved.has(row.adapter.name) && hlFirstChecked(row);
  });
  if (!picked.length && !state.saved.size) return;
  // A slow check finishing after Start must not add a client to a subsequent retry.
  for (const row of state.rows.values()) {
    if (row.loggedIn === undefined) row.choice = false;
  }
  state.saving = true;
  state.error = '';
  hlFirstChanged();
  try {
    const failed = [];
    await Promise.all(picked.map(async function (row) {
      const a = row.adapter;
      try {
        // SSE may have already confirmed an earlier request whose response was lost.
        if (!HL.members.some(function (m) { return m.adapter === a.name; })) await hlMemberSave(hlQuickMember(a));
        state.saved.add(a.name);
      } catch (error) {
        failed.push(a.title + ' · ' + error.message);
      }
    }));
    if (state !== hlFirst) return;
    if (failed.length) { state.error = failed.join('\n'); return; }
    // A slow event stream can deliver the first member after the HTTP reply.
    if (!HL.members.some(function (m) { return state.saved.has(m.adapter); })) await HL_MEMBERS.refresh();
    if (state !== hlFirst) return;
    hlFirst = null;
    HLP_VER.touch('first');
    render(true);
    hlFocusComposer();
  } catch (error) {
    state.error = error.message;
  } finally {
    state.saving = false;
    hlFirstChanged();
  }
};
