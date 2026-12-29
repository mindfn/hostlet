/* Topic actions: export, forward, move, sub-topics, archive and delete. */
'use strict';
/* Exports use saved message text and addresses, independent of how the conversation is grouped. */
function hlExportMessages(topic, messages, format) {
  const title = hlTopic(topic.id).title;
  const rows = messages.slice().sort((a, b) => a.createdAt - b.createdAt || a.seq - b.seq).map(function (m) {
    const receipts = (m.parts || []).filter((p) => p.type === 'reference' && p.dir === 'out')
      .map((p) => p.summary ? p.title + ' · ' + p.summary : p.title);
    return { by: who(hlFrom(m.from), 'text'), time: new Date(m.createdAt).toLocaleString(),
      text: hlStripMentionMarks([m.content || m.gist, ...receipts].filter(Boolean).join('\n\n')),
      url: location.origin + '/#' + webAddress(topic.id, m.id),
      files: (m.attachments || []).map((path) => [hlFileName(path), location.origin + hlFileUrl(path, topic.id)]) };
  });
  const source = tc('hl.select.source');
  if (format === 'html') {
    const link = (label, url) => '<a href="' + h(url) + '">' + h(label) + '</a>';
    return '<!doctype html>\n<html lang="' + h(S.lang || 'zh-CN') + '"><meta charset="utf-8"><title>' + h(title) + '</title><main><h1>' + h(title) + '</h1>\n'
      + rows.map((row) => '<article><h2>' + h(row.by + ' · ' + row.time) + '</h2><p>' + link(source, row.url) + '</p>'
        + renderMarkdownText(row.text) + (row.files.length ? '<ul>' + row.files.map(([name, url]) => '<li>' + link(name, url) + '</li>').join('') + '</ul>' : '') + '</article>').join('\n')
      + '\n</main></html>\n';
  }
  const escape = (text) => text.replace(/\s+/g, ' ').replace(/[\\`*_<>[\]]/g, '\\$&');
  const link = (label, url) => '[' + escape(label) + '](<' + url + '>)';
  return ['# ' + escape(title), ...rows.map((row) => ['## ' + escape(row.by + ' · ' + row.time), link(source, row.url), row.text,
    row.files.map(([name, url]) => '- ' + link(name, url)).join('\n')].filter(Boolean).join('\n\n'))].join('\n\n') + '\n';
}
A.hlExport = function () {
  const t = HL.topic;
  if (!hlSelectedMessages(t).length) return;
  const topic = hlTopic(t.id);
  const extra = hlExportDestinations(topic);
  const destinations = [['download', tc('common.download')]].concat(extra.map(function (d) { return [d.id, d.label]; }));
  dialog({ title: tc('hl.select.export'), ok: tc('hl.pdl.s085'), fields: [
    { id: 'hl-export-format', label: tc('hl.select.format'), options: [['md', 'Markdown'], ['html', 'HTML']], value: 'md' },
    { id: 'hl-export-destination', label: tc('hl.select.destination'), options: destinations, value: 'download' }
  ], on: function () {
    const messages = hlSelectedMessages(t);
    if (!messages.length) return false;
    const format = val('hl-export-format'), content = hlExportMessages(t, messages, format);
    const name = 'messages-' + new Date().toISOString().replace(/[:.]/g, '-') + '.' + format;
    const picked = val('hl-export-destination');
    const custom = extra.find(function (d) { return d.id === picked; });
    if (custom) return custom.write({ topicId: t.id, name: name, content: content, format: format });
    PLATFORM.download(name, content, format === 'html' ? 'text/html' : 'text/markdown');
    render(true);
  } });
};
function hlForwardKeep() {
  const f = HU.forward; if (!f) return f;
  if (document.getElementById('hl-forward-note')) f.note = val('hl-forward-note', true);
  return f;
}
VM.hlForward = function () {
  const f = HU.forward;
  if (!f) return { topics: [], targetTopic: '', pool: [], targets: [], routingHint: '', note: '' };
  const topics = [['', tc('hl.overview.pickTopic')]].concat(f.choices || []);
  const targetTopic = f.targetTopic || '';
  const dest = targetTopic ? hlTopic(targetTopic) : null;
  const pool = dest ? hlRecipients(dest.id).map(function (m) { return m.id; }) : [];
  const targets = (f.targets || []).filter(function (id) { return pool.indexOf(id) >= 0; });
  let routingHint = '';
  if (dest) {
    if (dest.routing?.mode === 'fix' && dest.routing.target === 'topic') {
      routingHint = tc('hl.select.routingTopicHint');
    } else if (dest.routing?.mode === 'fix') {
      const fixed = hlFixedMember(dest);
      routingHint = fixed && pool.indexOf(fixed) >= 0
        ? tc('hl.select.routingFixHint', hlIdentity(fixed)?.name || fixed)
        : tc('hl.select.routingUnavailableHint');
    } else {
      const def = hlForwardDefaultTargets(dest.id)[0];
      routingHint = def
        ? tc('hl.select.routingDefaultHint', hlIdentity(def)?.name || def)
        : tc('hl.select.routingPickHint');
    }
  }
  return { topics: topics, targetTopic: targetTopic, pool: pool, targets: targets, routingHint: routingHint, note: f.note || '' };
};
CHANGES.hlForwardTopic = function (e) {
  const f = hlForwardKeep(); if (!f) return;
  f.targetTopic = e.target.value || '';
  const dest = f.targetTopic;
  f.targets = [];
  if (dest && !HL_RECIPIENTS.ready(dest)) {
    const initial = f.targets;
    HL_RECIPIENTS.load(dest).then(function () {
      if (HU.forward !== f || f.targetTopic !== dest || f.targets !== initial || f.targets.length) return;
      f.targets = hlForwardDefaultTargets(dest);
      render(true);
    }, hlFail);
  } else if (dest) f.targets = hlForwardDefaultTargets(dest);
  if (S.dialog) S.dialog.error = '';
  render(true);
};
A.hlForwardTarget = function (d) {
  const f = hlForwardKeep(); if (!f || !d.id) return;
  const i = f.targets.indexOf(d.id);
  if (i >= 0) f.targets.splice(i, 1); else f.targets.push(d.id);
  if (S.dialog) S.dialog.error = '';
  render(true);
};
A.hlForwardMessages = async function () {
  const t = HL.topic, selection = t?.selection;
  const ids = hlSelectedMessages(t).map((m) => m.id);
  if (!ids.length) return;
  const topics = await hlTopicCatalogRead().catch(hlFail);
  if (!topics || HL.topic !== t || t.selection !== selection) return;
  const choices = topics.filter((topic) => topic.id !== t.id && hlHostsWork(topic))
    .map((topic) => [topic.id, hlTopicPath(topic.id).map((part) => part.title).join(' › ')]);
  if (!choices.length) return toast(tc('hl.select.noTarget'));
  HU.forward = { fromTopic: t.id, ids: ids, selection: selection, choices: choices, targetTopic: '', targets: [], note: '' };
  dialog({ kind: 'hlForward', ok: tc('hl.select.send'), danger: false, on: function () {
    const f = hlForwardKeep();
    const id = f?.targetTopic || val('hl-forward-topic');
    if (!id) { dlgError(tc('hl.select.needTopic')); return false; }
    const pool = new Set(hlRecipients(id).map(function (m) { return m.id; }));
    const targets = (f?.targets || []).filter(function (x) { return pool.has(x); });
    if (!targets.length) { dlgError(tc('hl.select.needRecipient')); return false; }
    const note = f ? f.note : val('hl-forward-note', true);
    return hlFetch('POST', '/api/topics/' + encodeURIComponent(id) + '/relay', { fromTopic: t.id, messageIds: ids, content: note, targets: targets }).then(function () {
      HU.forward = null;
      toast(tc('hl.select.sent', ids.length));
      if (HL.topic === t && t.selection === selection) A.hlSelectDone();
    });
  } });
};
function hlPatch(id, body) { return hlFetch('PATCH', '/api/topics/' + encodeURIComponent(id), body); }
/* Topic actions come from the page head (the open topic) or from a row's menu in the side list (that row's topic). */
function hlTid(d) { return (d && d.id) || (HL.topic && HL.topic.id); }
/* A sub-topic of any topic, from its menu: it is made under that topic and the way down to it opens in the side tree. */
/* A sub-topic is made the same way as any other: say what it is; the parent is filled in. */
A.hlSubNew = function (d) {
  const id = hlTid(d), parent = hlTopic(id); if (!parent) return;
  hlDraftFlush(); hlComposerPickerClose();
  hlNewCreated = null;
  HL.topic = null; S.thread = null; S.panel = null; S.ws.pop = null; S.panelWide = false; HU.floor = null; HU.quote = ''; HU.composeLocal = false;
  HU.newParent = id; HU.newFrom = null;
  hlTopicFolds()[hlTopicKey(id)] = true; hlTopicFoldsSave();
  go('chat', { keep: true }); render(true); focusField(HL_COMPOSE_INPUT);
};
/* A floor that grew into work of its own becomes a subtopic of this topic, started the same way: say what it is. */
A.hlPromote = function (d) {
  const t = HL.topic, head = t && t.messages.find(function (m) { return m.id === d.mid; });
  if (!head) return;
  const from = { topic: t.id, thread: head.id, head: hlLine(head.content, 18) };
  A.hlSubNew({ id: t.id });
  HU.newFrom = from; render(true);
};
/* Pick one destination for the entire selection. */
A.hlMove = function () {
  const t = HL.topic, ids = hlSelectedMessages(t).map((m) => m.id);
  if (!ids.length) return;
  HLP.move = { topic: t.id, ids: ids };
  dialog({ kind: 'hlMove', title: tc('hl.move.title', ids.length) });
};
VM.hlMove = function () {
  const t = HL.topic, p = HLP.move;
  if (!p || t?.id !== p.topic) return { rows: [] };
  HL_CHAT.get('stream');
  const ids = new Set(p.ids), selected = t.messages.filter((m) => ids.has(m.id));
  const latest = new Map(), count = new Map();
  t.messages.forEach(function (x) {
    const at = x.thread || x.id;
    latest.set(at, Math.max(latest.get(at) || 0, x.seq || 0));
    if (x.thread) count.set(x.thread, (count.get(x.thread) || 0) + 1);
  });
  const hasHead = selected.some((m) => count.has(m.id));
  const heads = hasHead ? [] : t.messages.filter(function (x) {
    return !x.thread && x.seq != null && !ids.has(x.id) && selected.some((m) => m.thread !== x.id);
  }).sort(function (a, b) { return latest.get(b.id) - latest.get(a.id); });
  const rows = heads.map(function (x) {
    HL_STREAM_ROW.get(x.id);
    const replies = count.get(x.id);
    return { id: x.id, title: hlLine(x.gist || x.content, 60) || tc('hl.common.system'),
      sub: [who(hlFrom(x.from), 'text'), hlMsgTime(x.createdAt), replies ? tc('hl.move.replies', replies) : ''].filter(Boolean).join(' · ') };
  });
  if (selected.some((m) => m.thread)) rows.unshift({ id: '', title: tc('hl.move.main'), sub: tc('hl.move.mainSub') });
  return { rows: rows, more: t.more, loading: !!t.earlierLoading };
};
A.hlMoveTo = function (d) {
  const t = HL.topic, p = HLP.move, popup = S.dialog;
  if (!p || t?.id !== p.topic || p.pending) return;
  const [id, ...ids] = p.ids;
  p.pending = true;
  return hlFetch('POST', '/api/messages/' + id + '/move', { replyTo: d.thread || null, ids }).then(function (moved) {
    if (HL.topic !== t) return;
    moved.forEach((message) => hlUpdateMessage(t, message));
    hlSyncChanged(t); hlStreamMarkDirty();
    if (S.dialog !== popup) return;
    S.dialog = null;
    A.hlSelectDone();
    A.msgJump({ mid: id });
  }, function (error) {
    if (S.dialog === popup) dlgError(error.message);
  }).finally(() => { p.pending = false; });
};
A.hlTopicTitleSave = function (d) {
  const id = hlTid(d), v = String(d && d.v || '').trim();
  if (!id || !v) return;
  return hlPatch(id, { title: v });
};
A.hlRename = function (d) {
  const id = hlTid(d), topic = hlTopic(id);
  if (!topic || hlCant(id, 'topics.update')) return;
  const rowKey = (hlTopicFiltering() ? 'topic-hit:' : 'topic:') + id;
  if (inlineEditOpen(rowKey)) return;
  if (HL.topic?.id === id) inlineEditOpen('topic-head:' + id);
};
A.hlPin = function (d) { const id = hlTid(d); hlPatch(id, { pinned: !hlTopic(id).pinned }).catch(hlFail); };
/* Archiving and deleting ask nothing: both are undone from the archive and the trash. */
A.hlArchive = function (d) { return hlFetch('POST', '/api/topics/' + encodeURIComponent(hlTid(d)) + '/archive').catch(hlFail); };
A.hlUnarchive = function (d) { return hlFetch('POST', '/api/topics/' + encodeURIComponent(hlTid(d)) + '/unarchive').catch(hlFail); };
A.hlDelete = function (d) {
  const id = hlTid(d);
  const inSubtree = function (which) { return hlTopicPath(which).some(function (topic) { return topic.id === id; }); };
  const open = HL.topic?.id;
  const selected = open && inSubtree(open);
  return hlFetch('DELETE', '/api/topics/' + encodeURIComponent(id)).then(function () {
    if (!selected || HL.topic?.id !== open) return;
    HL.topic = null; S.thread = null; S.panel = null; S.ws.pop = null; S.panelWide = false; HU.floor = null; HU.quote = ''; HU.composeLocal = false;
    return hlNavQuery({ view: 'recent' }).then(function (data) {
      if (HL_TOPIC_OPEN || HL.topic || (S.thread && S.thread !== open)) return;
      const next = data.pages[0].items[0];
      if (next) { hlNavRemember([...data.ancestors, next]); return A.hlTopic({ id: next.topic.id }); }
      go('chat', { keep: true });
    });
  }).catch(hlFail);
};
