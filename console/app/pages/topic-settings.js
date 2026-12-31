/* A topic's overview and settings: description, capabilities, tags, source choices, panel profiles. */
'use strict';
/* Beside the channel: the overview renders the topic's own description; plugin sections register via PDL inserts. */
function hlTopicLinkRow(ref, canRemove) {
  return {
    id: ref.topicId, title: ref.path, go: webAddress(ref.topicId),
    sub: [ref.note, (ref.summary || '').split(/\r?\n/)[0]].filter(Boolean).join('　· '),
    state: ref.archivedAt != null ? tc('hl.overview.archived') : '',
    canRemove: !!canRemove,
  };
}
VM.hlOverview = function () {
  const topic = HL.topic && hlTopic(HL.topic.id);
  if (!topic) return { tagChips: [], summary: '', summaryEmpty: '', canEdit: false, canEditSummary: false, editingSummary: false, summaryDraft: '', summarySaving: false, summaryConflict: false, summaryConflictText: '', summaryConflictEmpty: '', parentRows: [], hasParent: false, dirRows: [], refRows: [], hasRefs: false, refsEmpty: '', backrefRows: [], hasBackrefs: false, maintainerMd: '' };
  const gone = hlGone(HL.topic), about = !gone && hlTopicAbout(topic.id);
  const archived = topic.archivedAt != null;
  const summary = about ? (about.summary || '') : '';
  const above = about?.above || [];
  const parent = above.length ? above[above.length - 1] : null;
  const parentRows = parent ? [hlTopicLinkRow({
    topicId: parent.id, path: above.map(function (a) { return a.title; }).join(' › '),
    summary: parent.summary, archivedAt: parent.archivedAt,
  }, false)] : [];
  const ownDirs = new Set((about?.topic?.refs || []).map(function (r) { return r.path; }).filter(Boolean));
  const dirRows = [{ id: 'dir', title: tc('hl.overview.topicDir'), path: '', canEdit: false }].concat((about?.refs || []).map(function (r) {
    const own = ownDirs.has(r.path);
    const note = [r.note, !own && tc('hl.overview.inheritedDir')].filter(Boolean).join('　· ');
    return { id: r.refId, title: note ? r.path + '（' + note + '）' : r.path, path: r.path, canEdit: !archived && own };
  }));
  const refRows = (about?.topicRefs || []).map(function (ref) { return hlTopicLinkRow(ref, !archived); });
  const backrefRows = (about?.referencedBy || []).map(function (ref) { return hlTopicLinkRow(ref, false); });
  const plugin = topic.plugin ? (HLP.plugins || []).find(function (p) { return p.name === topic.plugin; }) : null;
  const maintainerMd = topic.plugin
    ? '[' + tc('hl.overview.maintainer', plugin?.title || plugin?.name || topic.plugin) + '](#plugins/' + topic.plugin + ')'
    : topic.system ? tc('hl.overview.maintainerHost') : '';
  const summaryEdit = !archived && HU.overviewSummaryEdit?.topicId === topic.id ? HU.overviewSummaryEdit : null;
  const summaryConflict = summaryEdit?.conflict || null;
  return {
    maintainerMd: maintainerMd,
    archived: archived, canEdit: !archived,
    canEditSummary: !archived && !!about && !summaryEdit,
    editingSummary: !!summaryEdit,
    summaryDraft: summaryEdit ? summaryEdit.text : summary,
    summarySaving: !!summaryEdit?.saving,
    summaryConflict: !!summaryConflict,
    summaryConflictText: summaryConflict ? summaryConflict.summary : '',
    summaryConflictEmpty: summaryConflict && !summaryConflict.summary ? tc('hl.overview.summaryEmpty') : '',
    tagChips: topic.tags.map(function (g) { return { id: g, label: g, tag: g }; }),
    summary: summary, summaryEmpty: gone || (about && !summary ? tc('hl.overview.summaryEmpty') : ''),
    parentRows: parentRows, hasParent: parentRows.length > 0,
    dirRows: dirRows,
    refRows: refRows, hasRefs: refRows.length > 0, refsEmpty: !refRows.length ? tc('hl.overview.refsEmpty') : '',
    backrefRows: backrefRows, hasBackrefs: backrefRows.length > 0,
  };
};
/* Capabilities for the topic currently edited in topic settings (or the open topic). */
function hlTopicSetCaps(id) {
  if (!id) return [];
  if (id === HL.topic?.id) {
    const caps = hlTopicCaps(id);
    if (caps) return caps;
  }
  if (HU.topicSet && HU.topicSet.id === id && Array.isArray(HU.topicSet.caps)) return HU.topicSet.caps;
  return [];
}
function hlTopicSetCapsRead(id) {
  if (!id) return Promise.resolve([]);
  return hlFetch('GET', webApiPath('/api/topics/:id/caps', { id })).then(function (caps) {
    const list = Array.isArray(caps) ? caps : [];
    if (HU.topicSet && HU.topicSet.id === id) HU.topicSet.caps = list;
    render(true);
    return list;
  }, hlFail);
}
/* 扩展能力: what the topic is set to use, one group at a time, in the order the host lists them (topic.caps hook order)
   — plugin config panels register via PDL inserts. */
VM.hlTopicConfig = function (topicId) {
  const id = topicId || HU.topicSet?.id || HL.topic?.id;
  const caps = hlTopicSetCaps(id);
  const capGroups = [];
  caps.forEach(function (c) {
    const plugin = c.id.startsWith('plugin:'), group = plugin ? tc('hl.chat.capPlugins') : c.group;
    let g = capGroups.find(function (x) { return x.title === group; });
    if (!g) capGroups.push(g = { title: group, listId: 'hl-caps-' + capGroups.length, items: [] });
    const own = c.own !== null;
    const status = c.blockedByPlugin ? tc('hl.chat.capPluginOff') : own ? tc('hl.chat.capOwn') : plugin ? tc('hl.chat.capInherited') : '';
    g.items.push({ id: c.id, title: c.title, sub: [c.about, status].filter(Boolean).join(' · '),
      on: c.on, reset: own && !c.blockedByPlugin, blocked: !!c.blockedByPlugin });
  });
  const tabs = capGroups.map(function (g) { return { v: 'g:' + g.title, label: g.title }; });
  const tab = tabs.some(function (x) { return x.v === HU.capTab; }) ? HU.capTab : (tabs[0] || {}).v || '';
  const shown = capGroups.filter(function (g) { return 'g:' + g.title === tab; });
  const resetIds = shown.flatMap(function (g) { return g.items.filter(function (it) { return it.reset; }).map(function (it) { return it.id; }); });
  return { tabs: tabs, tab: tab, capGroups: shown, resetIds: resetIds };
};
/* 扩展能力 lives in the topic's settings now: a tab of the same dialog. */
A.hlCaps = function () { const id = HL.topic && HL.topic.id; if (!id) return; return A.hlTopicSet({ id: id, tab: 'caps' }); };
/* 主题的设置: what the topic is, in one place — its name, where it sits, its tags, who works in it (nobody chosen: anyone),
   its routing policy (recent vs fixed target/channel), and default visibility when external members are present. Saved together. */
function hlTsTargetFits(topicId, who, memberList) {
  if (!who) return false;
  if (who === 'topic') return true;
  const m = hlMember(who);
  if (!m) return hlFixedMember(hlTopic(topicId)) === who || hlRecipients(topicId).some(function (p) { return p.id === who; });
  if (!m?.canReceive) return false;
  return m.topics ? m.topics.includes(topicId) : !memberList.length || memberList.includes(who);
}
function hlTsDraft(s) {
  const id = s.id, t = hlTopic(id);
  const patch = { title: s.title.trim(), parentId: s.parentId || 'root', tags: s.tags.split(/[\s,，、#]+/).filter(Boolean), members: s.members.slice() };
  if (hlCant(id, 'topics.update')) return { parentId: patch.parentId, tags: patch.tags };
  const curRouting = t.routing?.mode === 'fix' ? { mode: 'fix', target: t.routing.target } : { mode: 'recent' };
  const nextRouting = s.routingMode === 'fix' && hlTsTargetFits(id, s.routingTarget, s.members)
    ? { mode: 'fix', target: s.routingTarget }
    : { mode: 'recent' };
  if (JSON.stringify(nextRouting) !== JSON.stringify(curRouting)) patch.routing = nextRouting;
  const curVis = t.visibility === 'local' ? 'local' : 'all';
  const nextVis = s.visibility === 'local' ? 'local' : 'all';
  if (nextVis !== curVis) patch.visibility = nextVis;
  return patch;
}
/* The dialog can edit another topic from the sidebar. Its own draft and request generation
   identify the result, even if that same topic has since been reopened. */
function hlTsOptionsRead(s, reload) {
  if (!s || S.dialog?.kind !== 'hlTopicSet' || HU.topicSet !== s || !hlTopic(s.id)) return;
  const request = ++s.request;
  const current = function () { return s === HU.topicSet && s.request === request && S.dialog?.kind === 'hlTopicSet'; };
  const draft = hlTsDraft(s);
  return Promise.resolve(hlSubscribe()).then(function () {
    if (current()) return hlFetch('POST', webApiPath('/api/topics/:id/options', { id: s.id }), draft);
  }).then(function (groups) {
    if (!current()) return;
    const next = groups.map(function (group) {
      const key = 'topic-edit:' + s.id + ':' + group.plugin;
      return Object.assign({}, group, { scope: key, stateKey: key, commitMode: 'external', strictChoices: true });
    });
    // Keep conflicts until an explicit reload, even if the group disappears across several previews.
    if (reload) {
      s.conflicts.forEach(cfReset);
      S.dialog.error = '';
    }
    const conflicts = reload ? [] : s.conflicts.slice();
    s.groups.forEach(function (old) {
      const group = next.find(function (one) { return one.plugin === old.plugin; });
      if (group && group.version === old.version) return cfRetainFields(group);
      if (cfDirty(old.stateKey)) conflicts.push(old.stateKey);
      else cfReset(old.stateKey);
    });
    hlTsKeep();
    s.conflicts = conflicts;
    s.groups = next.filter(function (group) { return !conflicts.includes(group.stateKey); });
    s.optionsError = '';
    render(true);
  }).catch(function (error) {
    if (!current()) return;
    s.optionsError = error.message;
    hlFail(error);
  });
}
A.hlTsReload = function () {
  const s = hlTsKeep();
  if (!s) return;
  return hlTsOptionsRead(s, true);
};
// A push can repaint the dialog before blur. Keep raw text locally and resolve choices on change.
INPUTS.hlTsBasic = hlTsKeep;
CHANGES.hlTsBasic = function () { return hlTsOptionsRead(hlTsKeep()); };
CHANGES.hlTsParent = function (e) {
  const s = hlTsKeep();
  if (!s) return;
  s.parentId = e.target.value;
  return hlTsOptionsRead(s);
};
onStart('boot', function () {
  HL_PLUGIN_LIST.on(function () { if (S.dialog?.kind === 'hlTopicSet') hlTsOptionsRead(HU.topicSet); });
});
VM.hlTopicSet = function () {
  const s = HU.topicSet, t = s && hlTopic(s.id);
  if (!t) return { topicId: '', open: false, parents: [], pool: [], members: [], defaults: [], routingMode: 'recent', routingFix: false, routingTarget: '', routingMember: '', routingModes: [], hasExternal: false, visibility: 'all', visibilityModes: [], tabs: [], hasTabs: false, basic: true, capResetDisabled: true, capResetTip: '' };
  const caps = VM.hlTopicConfig(s.id);
  const basic = s.tab !== 'caps' || !caps.tabs.length;
  const tabs = caps.tabs.length ? [{ v: 'basic', label: tc('hl.head.settingsBasic') }].concat(caps.tabs) : [];
  const parents = [['', tc('hl.chat.parentRoot')]].concat(hlTopicCatalog().filter(function (x) { return x.archivedAt == null && x.id !== t.id && hlTopicPath(x.id).every(function (a) { return a.id !== t.id; }); }).map(function (x) { return [x.id, hlTopicPath(x.id).map(function (a) { return a.title; }).join(' › ')]; }));
  const pool = hlRecipients().map(function (m) { return m.id; });
  // A plugin member registered for this topic is in it whatever the list says: nothing to choose there, but it can be fixed.
  const registered = hlRecipients(t.id).filter(function (m) { return m.topics || m.kind === 'external'; }).map(function (m) { return m.id; });
  const defaults = (s.members.length ? pool.filter(function (id) { return s.members.indexOf(id) >= 0; }) : pool).concat(registered);
  // Preserve an offline fixed URI when saving unrelated settings.
  const fixed = hlFixedMember(t);
  if (fixed && !hlMember(fixed) && !defaults.includes(fixed)) defaults.push(fixed);
  const routingMode = s.routingMode === 'fix' ? 'fix' : 'recent';
  const routingFix = routingMode === 'fix';
  const routingTarget = routingFix ? (s.routingTarget === 'topic' || defaults.indexOf(s.routingTarget) >= 0 ? s.routingTarget : 'topic') : '';
  const routingMember = routingFix && routingTarget !== 'topic' ? routingTarget : '';
  const hasExternal = hlTopicHasExternal(t.id) || t.visibility === 'local';
  const visibility = s.visibility === 'local' ? 'local' : 'all';
  return {
    fixed: hlCant(t.id, 'topics.update'), id: t.id, topicId: t.id, open: S.dialog?.kind === 'hlTopicSet',
    optionGroups: (s.groups || []).map(function (group) {
      return { title: group.title, form: Object.assign(cfModel(group), { inline: true }) };
    }),
    optionsChanged: !!s.conflicts?.length,
    title: s.title ?? t.title, parents: parents, parentId: s.parentId ?? (t.parentId || ''), tags: s.tags ?? t.tags.join(' '),
    pool: pool, members: s.members, defaults: defaults,
    routingMode: routingMode, routingFix: routingFix, routingTarget: routingTarget, routingMember: routingMember,
    routingModes: [
      { v: 'recent', label: tc('hl.topicSet.routingRecent') },
      { v: 'fix', label: tc('hl.topicSet.routingFix') },
    ],
    hasExternal: hasExternal,
    visibility: visibility,
    visibilityModes: [
      { v: 'all', label: tc('hl.topicSet.visibilityAll') },
      { v: 'local', label: tc('hl.topicSet.visibilityLocal') },
    ],
    tabs: tabs, hasTabs: tabs.length > 0, tab: basic ? 'basic' : caps.tab, basic: basic, capGroups: basic ? [] : caps.capGroups,
    capResetDisabled: basic || !caps.resetIds.length,
    capResetTip: caps.resetIds.length ? tc('hl.chat.capResetTip', caps.resetIds.length) : tc('hl.chat.capResetEmpty')
  };
};
/* Typed fields outlive a switch to another tab: what the inputs hold is kept before they leave the page. */
function hlTsKeep() {
  const s = HU.topicSet; if (!s || !document.getElementById('hl-ts-title')) return s;
  s.title = val('hl-ts-title', true); s.parentId = val('hl-ts-parent'); s.tags = val('hl-ts-tags', true);
  if (s.routingMode === 'fix' && document.getElementById('hl-ts-target')) s.routingTarget = val('hl-ts-target') || 'topic';
  return s;
}
// Tabs and option previews change the mounted controls. Compare only the user's draft
// with its opening values, leaving each external form to track its own fields.
function hlTsBasicValues(s) {
  return JSON.stringify([s.title, s.parentId, s.tags, s.members, s.routingMode === 'fix' ? s.routingTarget : null, s.visibility]);
}
function hlTsResetForms() {
  for (const group of HU.topicSet?.groups || []) cfReset(group.stateKey);
  for (const key of HU.topicSet?.conflicts || []) cfReset(key);
}
FORMS.hlTopicSet = dialogSubmit;
formDraft('hlTopicSet', {
  dirty: function () {
    const s = HU.topicSet;
    return S.dialog?.form === 'hlTopicSet' && !!s && (hlTsBasicValues(s) !== s.original || s.conflicts.length > 0 ||
      s.groups.some(function (group) { return cfDirty(group.stateKey); }));
  },
  drop: function () {
    hlTsResetForms();
    HU.topicSet = null;
  }
});
A.hlTopicSet = function (d) {
  const id = hlTid(d), t = hlTopic(id); if (!t) return;
  if (!HL_TOPIC_CATALOG) {
    const open = HL.topic;
    return hlTopicCatalogRead().then(function () { if (HL.topic === open) return A.hlTopicSet({ id: id, tab: d && d.tab }); }, hlFail);
  }
  HL_RECIPIENTS.load(id).catch(hlFail);
  const isOpen = id === HL.topic?.id;
  const cachedCaps = isOpen ? hlTopicCaps(id) : null;
  const members = (t.members || []).slice();
  const initialFix = t.routing?.mode === 'fix' && hlTsTargetFits(id, t.routing.target, members);
  hlTsResetForms();
  HU.topicSet = {
    groups: [], request: 0, conflicts: [],
    id: id, tab: d && d.tab === 'caps' ? 'caps' : 'basic', title: t.title, parentId: t.parentId || '', tags: t.tags.join(' '),
    members: members,
    routingMode: initialFix ? 'fix' : 'recent',
    routingTarget: initialFix ? t.routing.target : '',
    visibility: t.visibility === 'local' ? 'local' : 'all',
    caps: cachedCaps
  };
  HU.topicSet.original = hlTsBasicValues(HU.topicSet);
  dialog({ kind: 'hlTopicSet', form: 'hlTopicSet', ok: tc('hl.common.save'), danger: false, on: function () {
    const s = hlTsKeep(), title = s.title.trim();
    if (!title) { s.tab = 'basic'; render(true); return false; }
    const patch = hlTsDraft(s);
    if (s.conflicts.length) {
      s.tab = 'basic';
      throw new Error(tc('hl.topicSet.changed'));
    }
    s.groups.forEach(function (group) {
      const updates = cfChanges(group);
      if (!Object.keys(updates).length) return;
      if (s.optionsError) throw new Error(s.optionsError);
      (patch.options ||= {})[group.plugin] = updates;
      (patch.optionVersions ||= {})[group.plugin] = group.version;
    });
    return Promise.resolve(hlPatch(id, patch)).catch(function (error) {
      if (error.status === 409) hlTsOptionsRead(s);
      throw error;
    });
  } });
  hlTsOptionsRead(HU.topicSet);
  if (isOpen) { if (!cachedCaps) HL_TOPIC_CAPS.load(id).catch(hlFail); }
  else hlTopicSetCapsRead(id);
};
A.hlTsTab = function (d) { const s = hlTsKeep(); if (!s) return; if (d.v === 'basic') s.tab = 'basic'; else { s.tab = 'caps'; HU.capTab = d.v; } render(true); };
A.hlTsMember = function (d) {
  const s = hlTsKeep(); if (!s) return;
  const i = s.members.indexOf(d.id);
  if (i >= 0) s.members.splice(i, 1); else s.members.push(d.id);
  if (s.routingMode === 'fix' && s.routingTarget && s.routingTarget !== 'topic' && !hlTsTargetFits(s.id, s.routingTarget, s.members)) {
    s.routingMode = 'recent';
    s.routingTarget = '';
  }
  hlTsOptionsRead(s);
  render(true);
};
A.hlTsRoutingMode = function (d) {
  const s = hlTsKeep(); if (!s) return;
  s.routingMode = d.v === 'fix' ? 'fix' : 'recent';
  if (s.routingMode === 'fix' && (!s.routingTarget || !hlTsTargetFits(s.id, s.routingTarget, s.members))) s.routingTarget = 'topic';
  hlTsOptionsRead(s);
  render(true);
};
CHANGES.hlTsRoutingTarget = function (e) {
  const s = HU.topicSet; if (!s) return;
  s.routingTarget = e.target.value || 'topic';
  hlTsOptionsRead(s);
};
A.hlTsVisibility = function (d) {
  const s = hlTsKeep(); if (!s) return;
  s.visibility = d.v === 'local' ? 'local' : 'all';
  hlTsOptionsRead(s);
  render(true);
};
/* A topic's source choices, as the plugin pushes them per topic (`spec.resource`, one view a topic). */
function hlSourceChoiceView(ui, spec) {
  const models = {}, actions = {};
  const state = { topicId: '' };
  const views = ui.resource(spec.resource, {
    scoped: true, key: function () { return 'view'; },
    read: function (topicId) { return ui.request('GET', spec.readPath(topicId)).then(function (data) { return [data]; }); },
  });
  views.hold(function (topicId) { return dialogOpen() && targetId() === topicId; });
  views.on(function (_items, _change, topicId) { if (topicId === targetId() && dialogOpen()) render(true); });

  function targetId() {
    return S.dialog?.kind === 'hlTopicSet' ? HU.topicSet?.id || '' : '';
  }

  function dialogOpen() {
    return S.dialog?.kind === 'hlTopicSet' && !!targetId() && HU.topicSet?.tab === 'caps';
  }

  function onOwnTab() {
    const id = targetId(), cfg = VM.hlTopicConfig(id);
    if (!spec.capPrefix) return true;
    const caps = hlTopicSetCaps(id);
    const cap = caps.find(function (c) { return typeof c.id === 'string' && c.id.startsWith(spec.capPrefix); });
    if (cap && cfg.tabs.some(function (tab) { return tab.v === 'g:' + cap.group; })) return cfg.tab === 'g:' + cap.group;
    return true;
  }

  function load(topicId) {
    if (!topicId || state.topicId === topicId) return;
    state.topicId = topicId;
    views.load(topicId).catch(ui.fail);
  }

  function normalized() {
    const id = targetId();
    const out = spec.normalize(id && views.ready(id) ? views.list(id)[0] : null) || {};
    return { warning: out.warning || '', items: Array.isArray(out.items) ? out.items : [] };
  }

  function optionsFor(item) {
    const choices = (spec.availableChoices(item) || []).filter(function (choice) { return choice !== item.choice; });
    if (item.choice) choices.push(null);
    return choices;
  }

  function choiceLabel(choice) {
    return choice === 'keep-local' ? tc('sourceChoice.keepLocal') : choice === 'use-upstream' ? tc('sourceChoice.useUpstream') : tc('sourceChoice.clearChoice');
  }

  models[spec.model] = function () {
    const id = targetId(), topic = id && hlTopic(id);
    if (!topic || !dialogOpen()) return { panel: null };
    load(topic.id);
    const data = normalized();
    if ((!data.items.length && !data.warning) || !onOwnTab()) return { panel: null };
    const archived = topic.archivedAt != null;
    const rows = data.items.map(function (item) {
      const id = spec.itemId(item), opts = archived ? [] : optionsFor(item);
      return {
        id: id,
        title: item.name,
        sub: item.text || '',
        state: spec.stateOf(item),
        open: { act: ui.key(spec.openAction), args: { id: id } },
        actions: opts.map(function (choice, i) {
          return { label: choiceLabel(choice), act: ui.key(spec.pickAction), args: { id: id, i: i } };
        }),
      };
    });
    return { panel: { id: spec.listId, title: ui.t(spec.titleKey || 'title'), warning: data.warning, rows: rows } };
  };

  actions[spec.openAction] = function (d) {
    const data = normalized();
    const item = data.items.find(function (x) { return spec.itemId(x) === d.id; });
    if (!item) return;
    ui.dialog({
      title: item.name,
      text: h(item.text || '').replace(/\n/g, '<br>'),
      ok: tc('common.gotIt'),
      ack: true,
      danger: false,
    });
  };

  actions[spec.pickAction] = function (d) {
    const topicId = targetId(), data = normalized(), topic = topicId && hlTopic(topicId);
    const item = data.items.find(function (x) { return spec.itemId(x) === d.id; });
    if (!topicId || !item || !topic || topic.archivedAt != null) return;
    const choice = optionsFor(item)[+d.i];
    if (choice === undefined) return;
    return ui.request('POST', spec.pickPath(topicId), spec.pickBody(item, choice)).catch(ui.fail);   /* the choice comes back pushed */
  };

  return {
    models: models,
    actions: actions,
    update() {
      if (dialogOpen()) load(targetId());
      else state.topicId = '';
    },
  };
}
/* Profiles are ordered from least to most recently modified. Untouched defaults take no slot. */
const HL_PANEL_PROFILES = 'topic-workbenches';
const HL_PANEL_PINNED = 'panel-pinned-tabs';
const HL_PANEL_LIMIT = 100;
let hlPanelVisit = null;
function hlPanelProfiles() {
  const saved = store.get(HL_PANEL_PROFILES, []);
  return Array.isArray(saved) ? saved.filter(function (p) {
    return p && typeof p.id === 'string' && Array.isArray(p.tabs) && typeof p.open === 'boolean';
  }).slice(-HL_PANEL_LIMIT) : [];
}
function hlPanelPinnedRead() {
  const saved = store.get(HL_PANEL_PINNED, []);
  if (!Array.isArray(saved)) return [];
  const out = [];
  saved.forEach(function (k) { if (typeof k === 'string' && k && !out.includes(k)) out.push(k); });
  return out;
}
S.panelPinned = hlPanelPinnedRead();
function hlPanelPinned() { return Array.isArray(S.panelPinned) ? S.panelPinned : (S.panelPinned = hlPanelPinnedRead()); }
function hlPanelSavePinned(list) {
  const next = [];
  list.forEach(function (k) { if (typeof k === 'string' && k && !next.includes(k)) next.push(k); });
  S.panelPinned = next;
  store.set(HL_PANEL_PINNED, next);
  return next;
}
function hlPanelIsPinned(k) { return typeof k === 'string' && hlPanelPinned().includes(k); }
function hlPanelTogglePin(k) {
  if (!hlPersistentPanel(k) || k === rtHome('panel')) return;
  const cur = hlPanelPinned();
  if (cur.includes(k)) {
    hlPanelSavePinned(cur.filter(function (x) { return x !== k; }));
    if (hlPanelVisit?.carry === k) hlPanelVisit.carry = null;
    if (hlPanelVisit?.saved && rtHas('panel', k) && !hlPanelVisit.saved.tabs.includes(k)) {
      const next = Object.assign({}, hlPanelVisit.saved, { tabs: hlPanelVisit.saved.tabs.slice() });
      next.tabs.unshift(k);
      if (navTabCur('panel') === k) {
        next.active = k;
        if (!DRAWER_MEDIA.matches) next.open = !!navTabs('panel').open;
      }
      hlPanelSaveProfile(hlPanelNormalizeSaved(next, hlPanelFallback(hlEffectiveMain())));
    }
    if (hlPanelVisit) hlPanelVisit.shown = hlPanelShown();
  } else {
    const next = hlPanelSavePinned(cur.concat([k]));
    const strip = rtTabs('panel'), i = strip.findIndex(function (t) { return t.k === k; });
    if (i >= 0) {
      const item = strip.splice(i, 1)[0];
      let at = 0;
      while (at < strip.length && next.includes(strip[at].k)) at++;
      strip.splice(at, 0, item);
    }
    if (hlPanelVisit) hlPanelVisit.shown = hlPanelShown();
  }
  render(true);
}
function hlPanelUnpin(k) {
  const cur = hlPanelPinned();
  if (!cur.includes(k)) return;
  hlPanelSavePinned(cur.filter(function (x) { return x !== k; }));
  const visit = hlPanelVisit?.topic === HL.topic ? hlPanelVisit : null;
  if (!visit) return;
  const wasCarried = visit.carry === k;
  if (wasCarried) visit.carry = null;
  if (visit.saved && !visit.saved.tabs.includes(k)) {
    const targetActive = rtHas('panel', visit.saved.active) ? visit.saved.active : hlPanelFallback(hlEffectiveMain());
    const targetOpen = wasCarried && !DRAWER_MEDIA.matches ? visit.saved.open : !!navTabs('panel').open;
    rtShow('panel', targetActive, targetOpen);
    const pair = visit.saved.split;
    navTabs('panel').split = pair && pair.left !== pair.right && [pair.left, pair.right].every(function (x) { return rtHas('panel', x); }) &&
      (targetActive === pair.left || targetActive === pair.right) ? { left: pair.left, right: pair.right } : null;
    visit.shown = hlPanelShown();
  }
}
function hlPanelOrderPinned(keys) {
  const cur = hlPanelPinned();
  if (cur.length < 2) return;
  const present = keys.filter(function (k) { return cur.includes(k); });
  if (present.length < 2) return;
  let i = 0;
  const next = cur.map(function (k) { return present.includes(k) ? present[i++] : k; });
  if (next.some(function (k, j) { return k !== cur[j]; })) hlPanelSavePinned(next);
}
function hlPanelOnOrder(allKeys, movedKeys) {
  hlPanelOrderPinned(allKeys);
  const visit = hlPanelVisit?.topic === HL.topic ? hlPanelVisit : null;
  if (!visit?.saved) return;
  const pinned = hlPanelPinned();
  const moved = (movedKeys || allKeys).filter(function (k) { return !pinned.includes(k); });
  if (moved.length < 2) return;
  const next = Object.assign({}, visit.saved, { tabs: visit.saved.tabs.slice() });
  const subset = next.tabs.filter(function (k) { return moved.includes(k); });
  if (subset.length < 2) return;
  const ordered = subset.slice().sort(function (a, b) { return allKeys.indexOf(a) - allKeys.indexOf(b); });
  let i = 0;
  next.tabs = next.tabs.map(function (k) { return moved.includes(k) ? ordered[i++] : k; });
  if (JSON.stringify(next.tabs) !== JSON.stringify(visit.saved.tabs)) {
    hlPanelSaveProfile(hlPanelNormalizeSaved(next, hlPanelFallback(hlEffectiveMain())));
  }
  visit.shown = hlPanelShown();
}
function hlDefaultPanelTabs(id, main) {
  return hlViewEntries('panel', id).filter(function (view) { return view.defaultPanelTab && view.id !== main; })
    .map(function (view) { return view.id; });
}
function hlPanelFallback(main, id = HL.topic?.id) {
  const spec = hlTopicViewSpec(id);
  const preferred = spec?.panel || hlView(main, 'main', id)?.defaultPanel;
  if ((!spec?.main || hlMainViewAllowed(spec.main, id)) && preferred !== main && hlPanelViewAllowed(preferred, id)) return preferred;
  return main === rtHome('panel') ? HL_CONVERSATION.id : rtHome('panel');
}
function hlPersistentPanel(k) {
  const view = VIEW_ENTRIES.get(k);
  return !!view && !view.temporary && view.rememberPanel !== false;
}
function hlPanelSyncShown() {
  if (hlPanelVisit?.topic === HL.topic) hlPanelVisit.shown = hlPanelShown();
}
function hlPanelClearMainProfile(id) {
  const profiles = hlPanelProfiles();
  let changed = false;
  const next = profiles.map(function (p) {
    if (p.id !== id || (p.main === undefined && p.mainTabs === undefined)) return p;
    changed = true;
    const copy = Object.assign({}, p);
    delete copy.main;
    delete copy.mainTabs;
    return copy;
  });
  if (changed) store.set(HL_PANEL_PROFILES, next);
}
function hlPanelShown() {
  const ts = navTabs('panel'), cur = navTabCur('panel');
  const tabs = ts.list.filter(function (t) { return hlPersistentPanel(t.k); }).map(function (t) { return t.k; });
  const pair = ts.split;
  const split = pair && pair.left !== pair.right ? { left: pair.left, right: pair.right } : null;
  const main = hlMainShown(HL.topic?.id);
  return { tabs: tabs, active: cur, open: !!ts.open, width: S.ws.width, wide: !!S.panelWide, split: split,
    main: main.main, mainTabs: main.mainTabs };
}
function hlPanelNormalizeSaved(saved, fallback, id = saved.id) {
  const home = rtHome('panel');
  const rawDeclared = hlRawDeclaredMain(id);
  const rawMainTabs = Array.isArray(saved.mainTabs)
    ? saved.mainTabs.filter(function (k, i, arr) { return typeof k === 'string' && k && arr.indexOf(k) === i; })
    : [];
  const mainActive = rawMainTabs.includes(saved.main) ? saved.main : rawMainTabs[0] || null;
  const customMain = hlMainCustom(rawMainTabs, mainActive, rawDeclared);
  const effectiveMain = customMain ? mainActive : hlDeclaredMain(id);
  const kept = function (k) { return k !== effectiveMain && (k === home || saved.tabs.includes(k)); };
  const active = kept(saved.active) ? saved.active : fallback;
  const pair = saved.split;
  const split = pair && pair.left !== pair.right && kept(pair.left) && kept(pair.right) &&
    (active === pair.left || active === pair.right) ? { left: pair.left, right: pair.right } : null;
  const out = { id: saved.id, tabs: saved.tabs.slice(), active: active, open: !!saved.open, width: saved.width, wide: !!saved.wide, split: split };
  if (customMain) {
    out.main = mainActive;
    out.mainTabs = rawMainTabs;
  }
  return out;
}
function hlPanelSaveProfile(saved, opts) {
  const profiles = hlPanelProfiles().filter(function (p) { return p.id !== saved.id; });
  profiles.push(saved);
  store.set(HL_PANEL_PROFILES, profiles.slice(-HL_PANEL_LIMIT));
  hlPanelVisit.profile = hlPanelVisit.saved = saved;
  if (opts?.panelChanged !== false) hlPanelVisit.pending = [];
  if (opts?.mainChanged) hlPanelVisit.pendingMain = [];
}
function hlPanelRemember() {
  if (S.route !== 'chat' || !HL.topic || hlPanelVisit?.topic !== HL.topic || !hlPanelVisit.shown) return;
  const id = HL.topic.id, visit = hlPanelVisit, prev = visit.shown, now = hlPanelShown();
  if (JSON.stringify(now) === JSON.stringify(prev)) return;
  const tabsChanged = JSON.stringify(now.tabs) !== JSON.stringify(prev.tabs);
  const activeChanged = now.active !== prev.active;
  const openChanged = now.open !== prev.open;
  const widthChanged = now.width !== prev.width;
  const wideChanged = now.wide !== prev.wide;
  const splitChanged = JSON.stringify(now.split) !== JSON.stringify(prev.split);
  const mainTabsChanged = JSON.stringify(now.mainTabs) !== JSON.stringify(prev.mainTabs);
  const mainChanged = mainTabsChanged || now.main !== prev.main;
  const panelChanged = tabsChanged || activeChanged || openChanged || splitChanged;
  if (visit.carry && (activeChanged || openChanged || splitChanged)) visit.carry = null;
  const next = Object.assign({}, visit.saved, {
    tabs: visit.saved.tabs.slice(),
    ...(Array.isArray(visit.saved.mainTabs) ? { mainTabs: visit.saved.mainTabs.slice() } : {}),
  });
  const home = rtHome('panel');
  if (tabsChanged) {
    const removed = prev.tabs.filter(function (k) { return !now.tabs.includes(k); });
    const added = now.tabs.filter(function (k) { return !prev.tabs.includes(k); });
    next.tabs = next.tabs.filter(function (k) { return !removed.includes(k); });
    added.forEach(function (k) { if (!next.tabs.includes(k)) next.tabs.push(k); });
  }
  const owned = function (k) { return k === home || next.tabs.includes(k); };
  const selected = activeChanged && owned(now.active);
  if (selected) next.active = now.active;
  if (!DRAWER_MEDIA.matches && (openChanged || (selected && now.open))) next.open = now.open;
  if (widthChanged) next.width = now.width;
  if (wideChanged) next.wide = now.wide;
  if (splitChanged) next.split = now.split;
  if (mainChanged) {
    next.mainTabs = Array.isArray(now.mainTabs) ? now.mainTabs.slice() : [];
    next.main = now.main;
  }
  const fallback = hlPanelFallback(hlEffectiveMain(id), id);
  const normalized = hlPanelNormalizeSaved(next, fallback, id);
  visit.shown = now;
  const base = visit.profile ? hlPanelNormalizeSaved(visit.profile, fallback, id) : hlPanelNormalizeSaved(visit.saved, fallback, id);
  if (JSON.stringify(normalized) !== JSON.stringify(base)) hlPanelSaveProfile(normalized, { panelChanged: panelChanged, mainChanged: mainChanged });
}
onRender(hlPanelRemember);
onStart('boot', function () { window.addEventListener('pagehide', hlPanelRemember); });
function hlPanelApplyTopic(id) {
  if (!HL.topic || HL.topic.id !== id) return;
  const fresh = hlPanelVisit?.topic !== HL.topic;
  if (fresh) {
    const prevTs = navTabs('panel'), prevCur = navTabCur('panel');
    const carry = hlPanelVisit?.topic && prevTs.open && hlPanelIsPinned(prevCur) ? prevCur : null;
    const profile = hlPanelProfiles().find(function (p) { return p.id === id; }) || null;
    const pendingMain = hlMainReset(id, profile);
    hlPanelVisit = { topic: HL.topic, profile: profile, saved: null, shown: null, pending: [], pendingMain: pendingMain, carry: carry };
    const mounted = carry && carry !== hlEffectiveMain(id) && hlPersistentPanel(carry) && hlPanelViewAllowed(carry, id) ? carry : null;
    rtReset('panel', mounted);
    S.ws.pop = null; S.wsQ = '';
    S.ws.width = Number.isFinite(profile?.width) && profile.width > 0 ? profile.width : null;
    S.panelWide = profile?.wide === true;
  } else if (hlPanelVisit.profile?.mainTabs?.length && !(DRAWER_MEDIA.matches && hlConversationPinned(id))) {
    const mainLost = hlPanelVisit.shown?.mainTabs?.some(function (k) { return !hlMainViewAllowed(k, id); });
    if (mainLost || hlPanelVisit.pendingMain?.some(function (k) { return hlMainViewAllowed(k, id); })) {
      hlPanelVisit.pendingMain = hlMainApplyProfile(id, hlPanelVisit.profile);
    }
  }
  const visit = hlPanelVisit, profile = visit.profile, spec = hlTopicViewSpec(id), main = hlEffectiveMain(id);
  const available = function (k) { return typeof k === 'string' && k !== main && hlPanelViewAllowed(k, id); };
  const allowed = function (k) { return hlPersistentPanel(k) && available(k); };
  const fallback = hlPanelFallback(main, id);
  const pinnedAll = hlPanelPinned(), pinned = pinnedAll.filter(allowed);
  const pendingPinned = pinnedAll.filter(function (k) { return typeof k === 'string' && k !== main && !allowed(k); });
  pinned.forEach(function (k) { rtEnsure('panel', k); });
  const carryActive = visit.carry && pinned.includes(visit.carry) ? visit.carry : null;
  // rtReset starts each drawer closed. Late view registration keeps the user's current choice.
  const open = DRAWER_MEDIA.matches ? navTabs('panel').open : !!carryActive || (profile?.open ?? true);
  const keepChat = !fresh && hlConversationPinned(id) && hlStreamPlace(id) === 'panel' && available(HL_CONVERSATION.id);
  if (profile) {
    const tabs = profile.tabs.filter(allowed);
    tabs.forEach(function (k) { rtEnsure('panel', k); });
    const desiredOrder = pinned.concat(tabs.filter(function (k) { return !pinned.includes(k); }));
    if (!fresh && visit.pending.length) {
      // A plugin or topic capability can become available after the channel is loaded.
      const strip = rtTabs('panel');
      strip.sort(function (a, b) {
        const ia = desiredOrder.indexOf(a.k), ib = desiredOrder.indexOf(b.k);
        return (ia < 0 ? 1e9 : ia) - (ib < 0 ? 1e9 : ib);
      });
    }
    visit.pending = pendingPinned.concat(profile.tabs.filter(function (k) {
      return typeof k === 'string' && k !== main && !allowed(k) && !pendingPinned.includes(k);
    }));
    const active = keepChat ? HL_CONVERSATION.id : carryActive || (available(profile.active) && (profile.active === rtHome('panel') || tabs.includes(profile.active) || pinned.includes(profile.active))
      ? profile.active : fallback);
    rtEnsure('panel', active);
    rtShow('panel', active, keepChat ? true : open);
    const pair = profile.split;
    navTabs('panel').split = pair && pair.left !== pair.right && [pair.left, pair.right].every(function (k) {
      return available(k) && (k === rtHome('panel') || tabs.includes(k) || pinned.includes(k));
    }) && (active === pair.left || active === pair.right) ? { left: pair.left, right: pair.right } : null;
    visit.saved = { id: profile.id, tabs: profile.tabs.slice(), active: profile.active, open: profile.open,
      width: profile.width, wide: !!profile.wide, split: profile.split ? { left: profile.split.left, right: profile.split.right } : null,
      ...(Array.isArray(profile.mainTabs) && profile.mainTabs.length ? { main: profile.main, mainTabs: profile.mainTabs.slice() } : {}) };
  } else {
    const supported = !spec?.main || hlMainViewAllowed(spec.main, id);
    const ownDefaults = [];
    if (supported) {
      hlDefaultPanelTabs(id, main).forEach(function (k) { if (!ownDefaults.includes(k)) ownDefaults.push(k); rtEnsure('panel', k); });
      if (Array.isArray(spec?.tabs)) spec.tabs.filter(available).forEach(function (k) { if (!ownDefaults.includes(k)) ownDefaults.push(k); rtEnsure('panel', k); });
    }
    if (!fresh && visit.pending.length && pinned.length) {
      const strip = rtTabs('panel');
      strip.sort(function (a, b) {
        const ia = pinned.indexOf(a.k), ib = pinned.indexOf(b.k);
        return (ia < 0 ? 1e9 : ia) - (ib < 0 ? 1e9 : ib);
      });
    }
    visit.pending = pendingPinned;
    rtEnsure('panel', fallback);
    if (keepChat) rtEnsure('panel', HL_CONVERSATION.id);
    if (fallback !== rtHome('panel') && hlPersistentPanel(fallback) && !ownDefaults.includes(fallback)) ownDefaults.push(fallback);
    rtShow('panel', keepChat ? HL_CONVERSATION.id : carryActive || fallback, keepChat ? true : open);
    visit.saved = { id: id, tabs: ownDefaults, active: fallback, open: true, width: null, wide: false, split: null };
  }
  visit.shown = hlPanelShown();
}
function hlPanelReconcile() {
  if (S.route !== 'chat' || !HL.topic) return;
  const id = HL.topic.id, main = hlEffectiveMain(id);
  const visit = hlPanelVisit?.topic === HL.topic ? hlPanelVisit : null;
  const mainLost = visit?.shown?.mainTabs?.some(function (k) { return !hlMainViewAllowed(k, id); });
  const beside = S.panel && navTabs('panel').split;
  const halfLost = beside && [beside.left, beside.right].some(function (k) { return k && !hlPanelViewAllowed(k, id); });
  if (mainLost || halfLost || (S.panel && (S.panel === main || !hlPanelViewAllowed(S.panel, id)))) {
    if (visit) hlPanelApplyTopic(id);
    else S.panel = hlPanelFallback(main, id);
  } else if (visit?.pending.some(function (k) {
    return k !== main && hlPersistentPanel(k) && hlPanelViewAllowed(k, id);
  }) || visit?.pendingMain?.some(function (k) {
    return hlMainViewAllowed(k, id);
  })) {
    // A choice made while the plugin was loading takes precedence over the old selection.
    hlPanelRemember();
    if (visit.pending.length || visit.pendingMain.length) hlPanelApplyTopic(id);
  }
}
beforeRender(hlPanelReconcile);
/* `after` re-reads whatever the action may have changed: the open topic's metadata unless the caller says otherwise. */
function hlCall(call, more, after) {
  const bodyless = call.method === 'GET' || call.method === 'DELETE';
  return hlFetch(call.method, call.path, bodyless ? undefined : Object.assign({}, call.body || {}, more || {})).then(after || function () { return HL.topic ? hlAboutRead(HL.topic.id) : null; });
}
function hlRunAction(a, after, show = dialog, save = function (p) { return p; }) {
  if (!a) return;
  if (!a.ask || !a.ask.length) { hlCall(a.call, null, after).catch(hlFail); return; }
  /* One thing asked for, and it is a directory: it is chosen by looking. */
  if (a.ask.length === 1 && a.ask[0].dir) { hlDirPick(a.label, function (path) { const vals = {}; vals[a.ask[0].id] = path; hlCall(a.call, vals, after).catch(hlFail); }); return; }
  show({ title: a.label, ok: a.label.length <= 4 ? a.label : tc('hl.common.ok'), danger: !!a.danger,
    fields: a.ask.map(function (f) { return { id: 'hl-sa-' + f.id, label: f.label, value: f.value || '', area: !!f.area, rows: f.area ? 12 : undefined, req: !!f.req, options: f.options, help: f.help }; }),
    on: function () {
      const vals = {}; let missing = false;
      a.ask.forEach(function (f) {
        const value = val('hl-sa-' + f.id, !!f.area);
        vals[f.id] = f.area ? areaValue(value, f.value) : value;
        if (f.req && !String(vals[f.id]).trim()) missing = true;
      });
      return missing ? false : save(hlCall(a.call, vals, after));
    } });
}
A.hlOverviewOpenFiles = function () { return hlResourceProvider()?.openBrowser?.(); };
A.hlOverviewEditSummary = function () {
  const id = HL.topic?.id, topic = id && hlTopic(id);
  if (!id || !topic || topic.archivedAt != null) return;
  const about = hlTopicAbout(id);
  if (!about) return;
  HU.overviewSummaryEdit = {
    topicId: id,
    text: about.summary,
    expectedVersion: about.summaryVersion,
    saving: false,
    conflict: null,
  };
  render(true);
  focusField('hl-ov-summary');
};
INPUTS.hlOverviewSummary = function (e) {
  if (HU.overviewSummaryEdit && HL.topic?.id === HU.overviewSummaryEdit.topicId) HU.overviewSummaryEdit.text = e.target.value;
};
A.hlOverviewCancelSummary = function () {
  if (!HU.overviewSummaryEdit) return;
  HU.overviewSummaryEdit = null;
  render(true);
};
function hlOverviewCommitSummary(expectedVersion) {
  const edit = HU.overviewSummaryEdit, id = HL.topic?.id;
  if (!edit || !id || edit.topicId !== id || edit.saving) return;
  const el = document.getElementById('hl-ov-summary');
  const text = el ? el.value : edit.text;
  edit.text = text;
  edit.saving = true;
  render(true);
  const body = expectedVersion !== undefined ? { text: text, expectedVersion: expectedVersion } : { text: text };
  return hlFetch('PUT', webApiPath('/api/topics/:id/summary', { id }), body).then(function (r) {
    if (HU.overviewSummaryEdit === edit) HU.overviewSummaryEdit = null;
    return hlAboutRead(id).then(function () { if (r && r.warning) toast(r.warning, null, 'warn'); });
  }, function (err) {
    if (HU.overviewSummaryEdit === edit) {
      edit.saving = false;
      if (err && err.status === 409 && typeof err.data?.summaryVersion === 'string') {
        edit.conflict = {
          summary: typeof err.data.summary === 'string' ? err.data.summary : '',
          summaryVersion: err.data.summaryVersion,
        };
        hlAboutRead(id);
      }
    }
    render(true);
    hlFail(err);
  });
}
A.hlOverviewSaveSummary = function () {
  const edit = HU.overviewSummaryEdit;
  return edit ? hlOverviewCommitSummary(edit.expectedVersion) : undefined;
};
A.hlOverviewReloadSummary = function () {
  const edit = HU.overviewSummaryEdit, id = HL.topic?.id;
  if (!edit || !id || edit.topicId !== id || edit.saving || !edit.conflict) return;
  edit.text = edit.conflict.summary;
  edit.expectedVersion = edit.conflict.summaryVersion;
  edit.conflict = null;
  render(true);
  focusField('hl-ov-summary');
};
A.hlOverviewOverwriteSummary = function () {
  const edit = HU.overviewSummaryEdit;
  if (!edit || !edit.conflict) return;
  const latest = edit.conflict.summaryVersion;
  edit.expectedVersion = latest;
  return hlOverviewCommitSummary(latest);
};
KEY_FNS.push(function (e) {
  if (e.target && e.target.id === 'hl-ov-summary' && (e.metaKey || e.ctrlKey) && e.key === 'Enter' && !e.isComposing && !HU.overviewSummaryEdit?.conflict) {
    e.preventDefault();
    A.hlOverviewSaveSummary();
    return true;
  }
  return false;
});
A.hlOverviewAddDir = function () {
  const id = HL.topic?.id; if (!id) return;
  return hlDirPick(tc('hl.overview.addDir'), function (path) {
    if (HL.topic?.id !== id) return;
    return hlFetch('POST', webApiPath('/api/topics/:id/refs', { id }), { path: path }).then(function () { return hlAboutRead(id); }, hlFail);
  });
};
A.hlOverviewRemoveDir = function (d) {
  const id = HL.topic?.id; if (!id || !d.path) return;
  hlFetch('POST', webApiPath('/api/topics/:id/refs/remove', { id }), { path: d.path }).then(function () { return hlAboutRead(id); }, hlFail);
};
A.hlOverviewAddRef = async function () {
  const id = HL.topic?.id; if (!id) return;
  const candidates = await hlTopicCatalogRead();
  if (HL.topic?.id !== id) return;
  const linked = new Set((hlTopicAbout(id)?.topicRefs || []).map(function (r) { return r.topicId; }));
  const options = [['', tc('hl.overview.pickTopic')]].concat(candidates
    .filter(function (t) { return t.id !== id && !linked.has(t.id); })
    .map(function (t) {
      const path = hlTopicPath(t.id).map(function (p) { return p.title; }).join(' › ');
      return [t.id, path + (t.archivedAt != null ? '（' + tc('hl.overview.archived') + '）' : '')];
    }));
  dialog({
    title: tc('hl.overview.addRef'), ok: tc('hl.common.ok'), danger: false,
    fields: [
      { id: 'hl-ov-ref-topic', label: tc('hl.overview.refTopic'), req: true, options: options },
      { id: 'hl-ov-ref-note', label: tc('hl.overview.refNote') },
    ],
    on: function () {
      const topicId = val('hl-ov-ref-topic'); if (!topicId) return false;
      const note = val('hl-ov-ref-note');
      return hlFetch('POST', webApiPath('/api/topics/:id/refs', { id }), { topicId: topicId, ...(note ? { note: note } : {}) }).then(function () { return hlAboutRead(id); });
    },
  });
};
A.hlOverviewRemoveRef = function (d) {
  const id = HL.topic?.id; if (!id || !d.id) return;
  hlFetch('POST', webApiPath('/api/topics/:id/refs/remove', { id }), { topicId: d.id }).then(function () { return hlAboutRead(id); }, hlFail);
};
/* What a topic uses: its own word, or (taken back) whatever the topic above or the default says. */
function hlCapTargetId() { return S.dialog?.kind === 'hlTopicSet' && HU.topicSet?.id ? HU.topicSet.id : HL.topic?.id; }
function hlCapRefresh(id) {
  return id === HL.topic?.id ? HL_TOPIC_CAPS.refresh(id).catch(hlFail) : hlTopicSetCapsRead(id);
}
function hlCapToggle(cap) {
  const id = hlCapTargetId(); if (!id) return;
  const c = hlTopicSetCaps(id).find(function (x) { return x.id === cap; });
  if (c && !c.blockedByPlugin) {
    return hlFetch('PUT', webApiPath('/api/topics/:id/caps', { id }), { id: c.id, on: !c.on }).then(function () { return hlCapRefresh(id); }, hlFail);
  }
}
A.hlCapToggle = function (d) { return hlCapToggle(d.id); };
A.hlCapReset = function () {
  const id = hlCapTargetId(); if (!id) return;
  const ids = VM.hlTopicConfig(id).resetIds;
  if (!ids.length) return;
  return hlFetch('PUT', webApiPath('/api/topics/:id/caps', { id }), { ids: ids, on: null }).then(function () { return hlCapRefresh(id); }, hlFail);
};
A.hlTagAdd = function (d) {
  const id = HL.topic?.id; if (!id) return false;
  const raw = d && d.v != null ? String(d.v) : val('hl-tag-in');
  const add = raw.split(/[\s,，、#]+/).filter(Boolean);
  if (!add.length) return false;
  const cur = hlTopic(id)?.tags || [];
  const next = cur.concat(add.filter(function (x) { return cur.indexOf(x) < 0; }));
  if (next.length === cur.length) return true;
  return hlPatch(id, { tags: next }).then(function () { return true; }, function (err) { hlFail(err); return false; });
};
A.hlTagRemove = function (d) { const id = HL.topic.id; hlPatch(id, { tags: hlTopic(id).tags.filter(function (x) { return x !== d.tag; }) }).catch(hlFail); };
let hlNativeDirOpen = false;
async function hlDirPick(title, on) {
  const address = location.hash;
  const accept = function (path) {
    if (path && location.hash === address) return on(path);
  };
  if (!webLocalConsole()) {
    // A remote browser's file dialog opens on a different machine.
    dialog({ title: title, ok: tc('hl.common.ok'),
      fields: [{ id: 'hl-host-dir', label: tc('hl.common.hostDirPath'), req: true }],
      on: function () {
        const path = val('hl-host-dir');
        if (!path) return false;
        const resolve = hlResourceProvider()?.resolveDirectory;
        return resolve ? resolve(path).then(function (resolved) { return accept(resolved); }) : accept(path);
      } });
    return;
  }
  if (hlNativeDirOpen) return;
  hlNativeDirOpen = true;
  try {
    const picked = await hlFetch('POST', '/api/console/directory/pick', { title: title });
    return await accept(picked.path);
  } catch (error) {
    hlFail(error);
  } finally {
    hlNativeDirOpen = false;
  }
}
