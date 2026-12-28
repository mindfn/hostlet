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
  read: function (_scope, opts) { return hlFetch('GET', opts?.fresh ? '/api/adapters?fresh=true' : '/api/adapters'); },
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
          go: topic ? 'chat-' + i.topicId : '', goLabel: tc('hl.members.openTopic', title),
          stopLabel: tc('hl.members.stopInstance', m.name, title) };
      });
      const active = instances.filter(function (i) { return i.busy; }).length;
      return { id: m.id, name: m.name, isDefault: !!def && def.id === m.id && on.length > 1,
        instanceCounts: tc('hl.members.instanceCounts', active, instances.length - active),
        sub: ['@' + m.handle, a ? a.title : m.adapter, hlMemberModel(m)].filter(Boolean).join(' · ') + (m.enabled ? '' : tc('hl.members.disabledTag')),
        on: m.enabled, instances: instances };
    })
  };
};
/* Adding a client starts a member draft from its template with the next free @ name. */
function hlQuickMember(adapter) {
  const template = adapter.memberTemplate || {}, base = template.name || adapter.title.split('（')[0];
  const identities = hlIdentities();
  let number = 1, handle = adapter.name;
  while (identities.some(function (m) { return m.handle === handle; })) {
    number++;
    handle = adapter.name + number;
  }
  return { name: number === 1 ? base : base + ' ' + number, handle: handle, adapter: adapter.name, options: pdlClone(template.options || {}),
    color: template.color, icon: adapter.icon };
}
VM.hlClients = function () {
  return { empty: tc(HLP.adapters ? 'hl.members.noClients' : 'hl.pdl.s147'), clients: (HLP.adapters || []).map(function (a) {
    const missing = a.capabilities.detect && !a.detected.installed;
    return {
      name: a.name,
      title: a.title,
      identity: { name: a.icon ? a.title : (a.memberTemplate?.name || a.title), avatarPath: a.icon, color: a.memberTemplate?.color },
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
