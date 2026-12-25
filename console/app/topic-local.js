/* The topic supplies a PDL document, data and local UI state. The shell owns the page and composer. */
'use strict';

function hlTopicViewSpec(topicId) {
  const id = topicId || (HL.topic && HL.topic.id), topic = id && hlTopic(id);
  const snapshot = hlTopicLocal(id)?.snapshot;
  return (topic && topic.view) || (snapshot?.exists ? { main: HL_TOPIC_LOCAL, panel: snapshot.spec?.panel || HL_CONVERSATION.id, ...(snapshot.spec?.composer === false ? { composer: false } : {}) } : null);
}
function hlTopicLocalProblem(id, archived) {
  const local = hlTopicLocal(id);
  if (!local) return null;
  const text = local.error || (!local.snapshot.exists ? tc('hl.chat.noViewJson') : '');
  if (!text) return null;
  const actions = [];
  if (local.snapshot.exists && hlResourceProvider()?.openFile) actions.push({ type: 'button', label: tc('hl.pdl.s106'), act: 'hlTopicViewFile' });
  if (!archived && local.snapshot.canUndo) actions.push({ type: 'button', label: tc('hl.pdl.s055'), act: 'hlTopicViewUndo' });
  return { text: text, actions: actions };
}
const HL_TOPIC_STATE = new Map();
const HL_TOPIC_PRIVATE_BLOCKS = new Set(['app', 'chatpage', 'stream', 'threads', 'pop', 'dialog', 'form', 'send', 'upload', 'slot', 'typed', 'view', 'reply', 'avatar', 'more']);
const HL_TOPIC_PRIVATE_KEYS = new Set(['vm', 'sources', 'plugin', 'html', 'raw', 'form', 'menu', 'htmlId', 'ref', 'post', 'reload', '__proto__', 'prototype', 'constructor']);
const HL_TOPIC_DISPATCHERS = new Set(['open', 'close', 'dialog', 'plugin', 'plugSet']);
const HL_TOPIC_COMPONENTS = new Set(['bars', 'graph', 'diff', 'log', 'longText', 'bulletList']);
const HL_TOPIC_FRAME_PATH = /^artifacts\/(?:[^/.\\:\x00-\x1f][^/\\:\x00-\x1f]*\/)*[^/.\\:\x00-\x1f][^/\\:\x00-\x1f]*$/;
const HL_TOPIC_KEYS = /^[\w.-]+$/;
const HL_TOPIC_EVENT_NAMES = new Set(PDL_ACT_KEYS.concat(['itemAct', 'okAct', 'fileAct', 'cancel', 'close', 'retry']));
const HL_TOPIC_BLOCKED_TAGS = new Set(['script', 'style', 'base', 'object', 'embed', 'link', 'meta', 'form', 'template', 'foreignobject', 'animate', 'animatetransform', 'set']);
const HL_TOPIC_UI_ACTS = new Set(['fold', 'listMore', 'listQ']);
const localObject = function (x) { return x !== null && typeof x === 'object' && !Array.isArray(x); };

function hlTopicLocal(id = HL.topic?.id) {
  if (id && typeof HL_TOPIC_LOCAL_VER !== 'undefined') HL_TOPIC_LOCAL_VER.get(id);
  return id && HL.topic?.id === id ? HL.topic.localView : null;
}
function hlTopicLocalTitle(id) { return hlTopicLocal(id)?.snapshot.spec?.title || tc('hl.topicLocal.title'); }
function hlTopicLocalReady(id) { return !!hlTopicLocal(id)?.view; }
function hlTopicLocalRead(id, signal, history = false) {
  return hlFetch('GET', '/api/topics/' + encodeURIComponent(id) + '/view' + (history ? '?history=true' : ''), undefined, signal);
}

function topicViewPublic(act) {
  return PLUGIN_PUBLIC.acts.includes(act) && !HL_TOPIC_DISPATCHERS.has(act);
}
function topicViewComponent(name) {
  if (HL_TOPIC_COMPONENTS.has(name)) return '';
  const match = /^plugin:([\w.-]+)\/[\w.-]+$/.exec(name);
  if (!match) throw new Error(tc('hl.topicLocal.badComponent', String(name)));
  return match[1];
}

function topicViewProperties(node, schema, name) {
  for (const [key, value] of Object.entries(node)) {
    if (key === 'type') continue;
    if (HL_TOPIC_PRIVATE_KEYS.has(key)) throw new Error(tc('hl.topicLocal.forbidKey', key));
    const rule = Object.hasOwn(schema, key) ? schema[key] : Object.hasOwn(PDL_SCHEMA._node, key) ? PDL_SCHEMA._node[key] : undefined;
    if (!rule) throw new Error(tc('hl.topicLocal.noProp', name, key));
    if (Array.isArray(rule) && !rule.includes(String(value)) &&
        !(rule.includes('$') && (typeof value === 'object' || /^[@$]/.test(String(value))))) {
      throw new Error(tc('hl.topicLocal.badPropVal', name, key));
    }
  }
  const roles = PDL_ROLES[name];
  if (roles && node.variant !== undefined && !roles.includes(node.variant)) throw new Error(tc('hl.topicLocal.badRole', name));
}
function topicViewBlock(node) {
  if (!localObject(node) || typeof node.type !== 'string' || node.type.startsWith('_') ||
      !Object.hasOwn(PDL_SCHEMA, node.type) || HL_TOPIC_PRIVATE_BLOCKS.has(node.type)) {
    throw new Error(tc('hl.topicLocal.badBlock', String(node?.type)));
  }
  topicViewProperties(node, PDL_SCHEMA[node.type], node.type);
}

function topicViewCompile(id, spec) {
  if (!localObject(spec) || !Array.isArray(spec.blocks) ||
      (spec.rows !== undefined && !localObject(spec.rows)) ||
      (spec.state !== undefined && !localObject(spec.state)) ||
      (spec.title !== undefined && typeof spec.title !== 'string') ||
      (spec.panel !== undefined && typeof spec.panel !== 'string') ||
      (spec.composer !== undefined && typeof spec.composer !== 'boolean')) throw new Error(tc('hl.topicLocal.badSpec'));
  const unknown = Object.keys(spec).find(function (key) { return !['version', 'title', 'panel', 'composer', 'data', 'state', 'rows', 'blocks'].includes(key); });
  if (unknown) throw new Error(tc('hl.topicLocal.forbidKey', unknown));
  const rejects = pdlPluginRejects({ blocks: spec.blocks, rows: spec.rows });
  if (rejects.length) throw new Error(tc('hl.topicLocal.forbidSlotKey', rejects[0].slot, rejects[0].key));
  const prefix = 'topic:' + id + '/', rows = new Map(), components = new Map(), frames = new Set();
  const rowName = function (key) {
    if (!HL_TOPIC_KEYS.test(key)) throw new Error(tc('hl.topicLocal.badRowName'));
    return prefix + key;
  };
  Object.entries(spec.rows || {}).forEach(function ([key, row]) {
    if (!localObject(row) || !PDL_SCHEMA._row.layout.includes(row.layout)) throw new Error(tc('hl.topicLocal.badRowLayout', key));
    topicViewProperties(row, PDL_SCHEMA._row, tc('hl.topicLocal.rowLabel', key));
    rows.set(rowName(key), compile(row, false));
  });

  function compile(node, resolveRows = true) {
    if (Array.isArray(node)) return node.map(function (child) { return compile(child, resolveRows); });
    if (!localObject(node)) return node;
    if (Object.hasOwn(node, 'type')) topicViewBlock(node);
    const out = {};
    for (const [key, value] of Object.entries(node)) {
      if (HL_TOPIC_PRIVATE_KEYS.has(key)) throw new Error(tc('hl.topicLocal.forbidKey', key));
      if (HL_TOPIC_EVENT_NAMES.has(key) && typeof value === 'string' && value && !topicViewPublic(value)) {
        throw new Error(tc('hl.topicLocal.forbidAct', value));
      }
      if (key === 'args' && localObject(value) && Object.keys(value).some(function (k) { return !HL_TOPIC_KEYS.test(k) || HL_TOPIC_PRIVATE_KEYS.has(k); })) {
        throw new Error(tc('hl.topicLocal.badArgName'));
      }
      if (key === 'use') components.set(value, topicViewComponent(value));
      if (key === 'row' && typeof value === 'string') {
        const row = resolveRows && rows.get(rowName(value));
        if (!row) throw new Error(tc('hl.topicLocal.missingRow', value));
        out.row = row;
      } else if ((key === 'id' || key === 'key') && typeof node.type === 'string') {
        if (typeof value !== 'string' || !HL_TOPIC_KEYS.test(value)) throw new Error(tc('hl.topicLocal.fixedId', node.type));
        out[key] = prefix + value;
      } else out[key] = compile(value, resolveRows);
    }
    if (node.type === 'frame') {
      if (typeof node.src !== 'string' || !HL_TOPIC_FRAME_PATH.test(node.src) || node.on || node.message) {
        throw new Error(tc('hl.topicLocal.frameFilesOnly'));
      }
      out.src = '/api/topics/' + encodeURIComponent(id) + '/view/files/' + encodeURIComponent(node.src);
      frames.add(out.src);
    }
    return out;
  }

  // Resolve row references here. They never enter the global PDL_ROWS table.
  const blocks = spec.blocks.map(function (block) { topicViewBlock(block); return compile(block); });
  return { blocks: blocks, frames: frames, components: components, prefix: prefix };
}

function topicViewCheckHTML(html, compiled) {
  // Validate the generated fragment while it is still inert. In particular, JSON bindings can also supply controls.
  const template = document.createElement('template');
  template.innerHTML = html;
  // A diagram or formula drawn earlier comes back as finished markup with its own ids and styles. Like a message body,
  // it is drawn by the platform after mounting; keep its source here so reopening the same view sees the same inert text.
  template.content.querySelectorAll('.md-rich[data-done]').forEach(function (el) {
    const src = el.getAttribute('data-src') || '', inline = el.hasAttribute('data-inline');
    el.removeAttribute('data-done');
    el.innerHTML = mdRichSource(src, inline);
  });
  for (const el of template.content.querySelectorAll('*')) {
    const tag = el.localName.toLowerCase();
    if (HL_TOPIC_BLOCKED_TAGS.has(tag)) throw new Error(tc('hl.topicLocal.forbidTag', tag));
    if (el.id && !el.id.startsWith(compiled.prefix)) throw new Error(tc('hl.topicLocal.needLocalId'));
    if (tag === 'iframe') {
      if (!compiled.frames.has(el.getAttribute('src')) || el.hasAttribute('srcdoc')) throw new Error(tc('hl.topicLocal.frameOutOfScope'));
      el.setAttribute('sandbox', 'allow-scripts allow-forms');
    }
    for (const { name, value } of el.attributes) {
      if (/^on|^data-(?:form|frame-on-message|hover|entry|order-act)$/.test(name)) throw new Error(tc('hl.topicLocal.forbidTag', name));
      if (['href', 'xlink:href', 'src'].includes(name) && !/^(?:https?:|\/(?!\/)|#|data:image\/(?:png|jpe?g|gif|webp);)/i.test(value)) {
        throw new Error(tc('hl.topicLocal.badResourceUrl'));
      }
      if (name === 'style' && /url\s*\(|expression\s*\(|@import/i.test(value)) throw new Error(tc('hl.topicLocal.noStyleUrl'));
      if (/^data-(?:act|on-.+|go|input|change)$/.test(name) && value && !topicViewPublic(value) && !HL_TOPIC_UI_ACTS.has(value)) {
        throw new Error(tc('hl.topicLocal.forbidHtmlAct', value));
      }
    }
  }
  return template.innerHTML;
}

function hlTopicLocalBuild(record, topic, compiled = record.compiled) {
  if (!compiled) return;
  const previous = { component: PV.component, block: PV.block, region: PV.region, ctTitle: PV.ctTitle, tabKey: PV.tabKey, viewId: PV.viewId, path: PV.path };
  const root = { data: record.snapshot.data || {}, state: Object.assign(Object.create(null), record.snapshot.spec.state, HL_TOPIC_STATE.get(topic.id)) };
  PV.region = S.panel === HL_TOPIC_LOCAL ? 'panel' : '';
  PV.tabKey = PV.viewId = HL_TOPIC_LOCAL;
  PV.path = compiled.prefix;
  PV.ctTitle = hlTopicLocalTitle(topic.id);
  PV.block = topicViewBlock;
  PV.component = function (name) {
    const pk = topicViewComponent(name);
    if (pk && (!compiled.components.has(name) || !plugOn(pk))) throw new Error(tc('hl.topicLocal.noAvailComp', name));
    return PDL_COMPONENTS[name];
  };
  try { return { html: topicViewCheckHTML(pvBlocks(compiled.blocks, root, root), compiled) }; }
  finally { Object.assign(PV, previous); }
}

function hlTopicLocalError(record, topic, error) {
  record.view = null;
  record.error = error;
  if (typeof HL_TOPIC_LOCAL_VER !== 'undefined') HL_TOPIC_LOCAL_VER.touch(topic.id);
  const key = record.snapshot.revision + ':' + error;
  if (record.reported !== key) {
    record.reported = key;
    hlReport('topic.view', topic.id + ' ' + error);
  }
}
function hlTopicLocalPrepare(topic, snapshot) {
  const previous = topic.localView;
  const record = topic.localView = { snapshot: snapshot, reported: previous?.reported, verified: previous?.verified };
  if (typeof HL_TOPIC_LOCAL_VER !== 'undefined') HL_TOPIC_LOCAL_VER.touch(topic.id);
  if (snapshot.error) {
    hlTopicLocalError(record, topic, snapshot.error.file + ' · ' + snapshot.error.message);
    return;
  }
  if (!snapshot.exists) return;
  try { record.compiled = topicViewCompile(topic.id, snapshot.spec); }
  catch (error) { hlTopicLocalError(record, topic, error.message); }
  hlTopicLocalComponents(topic);
}
function hlTopicLocalComponents(topic) {
  const record = topic?.localView;
  if (!record?.compiled) return;
  const needed = Array.from(record.compiled.components.values()).filter(Boolean);
  const signature = needed.map(function (pk) { return [PLUG_INDEX.get(pk)?.revision, PDL_PLUGIN_FRAGS[pk]?.loaded]; });
  const folds = Object.entries(S.folds).filter(function ([id]) { return id.includes(record.compiled.prefix); });
  const inPanel = S.panel === HL_TOPIC_LOCAL;
  const key = JSON.stringify([signature, inPanel, VIEWPORT.narrow, inPanel && regionNarrow('panel'), S.lang, folds, PANE_LAYOUT_REVISION]);
  if (key === record.key) return;
  record.key = key;
  const missing = Array.from(record.compiled.components).find(function ([name, pk]) { return !PDL_COMPONENTS[name] && (!pk || !PLUG_INDEX.has(pk) || PDL_PLUGIN_FRAGS[pk]?.loaded || hlPluginRejected(pk)); });
  try {
    if (missing) throw new Error(tc('hl.topicLocal.missingComp', missing[0]));
    for (const pk of needed) {
      if (!PLUG_INDEX.has(pk) || !plugOn(pk) || hlPluginRejected(pk)) throw new Error(tc('hl.topicLocal.compPluginOff', pk));
      if (!PDL_PLUGIN_FRAGS[pk]?.loaded) {
        pdlPluginNeed(pk)?.then(function () {
          if (HL.topic !== topic || topic.localView !== record) return;
          record.key = undefined;
          hlTopicLocalReconcile(topic, hlEffectiveMain(topic.id), hlTopicLocalReady(topic.id));
        });
        return;
      }
    }
    record.view = hlTopicLocalBuild(record, topic);
    record.error = '';
    record.verified = record.snapshot.viewRevision;
    if (typeof HL_TOPIC_LOCAL_VER !== 'undefined') HL_TOPIC_LOCAL_VER.touch(topic.id);
  } catch (error) { hlTopicLocalError(record, topic, error.message); }
  return true;
}
function hlTopicLocalReconcile(topic, main, available) {
  hlTopicLocalComponents(topic);
  if (main !== hlEffectiveMain(topic.id) || available !== hlTopicLocalReady(topic.id)) hlPanelApplyTopic(topic.id);
  render(true);
}
function hlTopicLocalApply(topic, snapshot) {
  if (HL.topic !== topic || topic.localView?.snapshot.revision === snapshot.revision &&
      topic.localView?.snapshot.canUndo === snapshot.canUndo) return;
  const main = hlEffectiveMain(topic.id), available = hlTopicLocalReady(topic.id), panel = hlTopicViewSpec(topic.id)?.panel;
  hlTopicLocalPrepare(topic, snapshot);
  if (panel !== hlTopicViewSpec(topic.id)?.panel) hlPanelApplyTopic(topic.id);
  hlTopicLocalReconcile(topic, main, available);
}

VM.hlTopicLocal = function () { return hlTopicLocal()?.view; };
A.topicSet = function (d) {
  const topic = HL.topic, record = hlTopicLocal();
  if (!record?.view || S.route !== 'chat' || typeof d.k !== 'string' || !HL_TOPIC_KEYS.test(d.k)) return;
  let state = HL_TOPIC_STATE.get(topic.id);
  if (!state) HL_TOPIC_STATE.set(topic.id, state = Object.create(null));
  state[d.k] = d.v;
  try { record.view = hlTopicLocalBuild(record, topic); if (typeof HL_TOPIC_LOCAL_VER !== 'undefined') HL_TOPIC_LOCAL_VER.touch(topic.id); }
  catch (error) { hlTopicLocalError(record, topic, error.message); hlPanelApplyTopic(topic.id); }
  render(true);
};
A.hlTopicViewFile = function () { if (hlTopicLocal()?.snapshot.exists) hlResourceProvider()?.openFile?.({ p: '0:view.json' }); };
A.hlTopicViewUndo = async function () {
  const topic = HL.topic, record = hlTopicLocal();
  if (!record?.snapshot.canUndo || hlTopic(topic.id)?.archivedAt != null) return;
  try {
    const past = await hlTopicLocalRead(topic.id, undefined, true);
    // Only the browser can validate PDL. Skip snapshots made by intermediate edits with invalid declarations.
    const candidate = past.history?.find(function (snap) { return snap.revision === record.verified; }) || past.history?.find(function (snap) {
      try { topicViewCompile(topic.id, snap.spec); return true; }
      catch { return false; }
    });
    if (!candidate) return toast(tc('hl.topicLocal.noValidHistory'));
    if (HL.topic !== topic) return;
    const result = await hlFetch('POST', '/api/topics/' + encodeURIComponent(topic.id) + '/view/undo',
      { revision: candidate.revision, expect: past.viewRevision });
    if (result.error) throw new Error(result.error.file + ' · ' + result.error.message);
    hlTopicLocalApply(topic, result);
  } catch (error) { hlFail(error); }
};

/* Follow one topic on the existing event connection. Serial requests keep rapid navigation ordered. */
let hlTopicViewClient = '', hlTopicViewFollowing = null, hlTopicViewWatch = Promise.resolve(), hlTopicViewGeneration = 0;
function hlTopicViewFollow() {
  if (!hlTopicViewClient) return;
  const topic = S.route === 'chat' && HL.topic && hlTopic(HL.topic.id) ? HL.topic : null;
  const id = topic?.id || null, client = hlTopicViewClient;
  if (id === hlTopicViewFollowing) return;
  hlTopicViewFollowing = id;
  hlTopicViewWatch = hlTopicViewWatch.then(function () {
    if (client !== hlTopicViewClient || id !== hlTopicViewFollowing) return;
    const generation = ++hlTopicViewGeneration;
    return hlFetch('PUT', '/api/console/view/watch', { client: client, topicId: id }).then(function (result) {
      if (result.snapshot && generation === hlTopicViewGeneration && client === hlTopicViewClient && id === hlTopicViewFollowing) hlTopicLocalApply(topic, result.snapshot);
    }, function () { if (client === hlTopicViewClient && id === hlTopicViewFollowing) hlTopicViewFollowing = undefined; });
  });
}
function hlTopicViewListen(es) {
  es.addEventListener('push.connected', function (e) {
    hlTopicViewClient = JSON.parse(e.data).id;
    hlTopicViewFollowing = undefined;
    hlTopicViewFollow();
  });
  es.addEventListener('error', function () { hlTopicViewClient = ''; });
  /* The followed topic's view comes pushed whole when its files change; a watch reply still on its way is older. */
  es.addEventListener('topic.view', function (e) {
    const change = JSON.parse(e.data), topic = HL.topic, snapshot = change.items?.[0];
    if (change.op !== 'replace' || !snapshot || S.route !== 'chat' || topic?.id !== change.scope) return;
    ++hlTopicViewGeneration;
    if (topic.localView?.snapshot.revision !== snapshot.revision) hlTopicLocalApply(topic, snapshot);
  });
}
onRender(function () {
  hlTopicViewFollow();
  if (S.route !== 'chat' || !HL.topic) return;
  const topic = HL.topic, main = hlEffectiveMain(topic.id), available = hlTopicLocalReady(topic.id);
  const changed = hlTopicLocalComponents(topic);
  if (main !== hlEffectiveMain(topic.id) || available !== hlTopicLocalReady(topic.id)) {
    hlPanelApplyTopic(topic.id);
  }
  if (changed) hlDrawSoon();
});
