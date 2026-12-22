/* View models (what a page shows) and actions (what a click does). */
'use strict';
function hlFrom(from) {
  return from.kind === 'system' ? { kind: 'system', service: from.id, name: tc('hl.common.system') } : from;
}
function hlFromPerson(from) { return from.kind === 'member' && hlIdentity(from.id)?.kind === 'person'; }
const HL_MENTION_MARK = '\u2063';
function hlStripMentionMarks(text) { return text.replaceAll(HL_MENTION_MARK, ''); }
function hlLine(text, n) { const s = hlStripMentionMarks(String(text || '')).trim().split('\n')[0]; return s.length > n ? s.slice(0, n) + '…' : s; }
function hlK(n) { return n == null ? '—' : n >= 1e6 ? (n / 1e6).toFixed(2) + 'M' : n >= 10000 ? (n / 1000).toFixed(1) + 'K' : String(n); }
function hlUsage(u) {
  if (!u) return null;
  const input = u.inputTokens ?? null;
  const hit = u.cachedReadTokens != null && input > 0 ? Math.round(100 * u.cachedReadTokens / input) : null;
  return { input, output: u.outputTokens, hit };
}
function hlTook(ms) { const s = Math.round(ms / 1000); return s < 60 ? tc('hl.msg.tookSec', s) : tc('hl.msg.tookMinSec', Math.floor(s / 60), s % 60); }
function hlMsgTime(ms) {
  if (ms == null) return '';
  const d = new Date(ms);
  if (!isFinite(d.getTime())) return '';
  const p = function (n) { return String(n).padStart(2, '0'); };
  const mdhm = p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
  return d.getFullYear() === new Date().getFullYear() ? mdhm : d.getFullYear() + '-' + mdhm;
}
S.chatSearchOpen = false;
HU.trajFocus = '';
HU.trajPick = '';
HU.trajPickOf = {};
HU.trajTarget = {};
HU.trajBack = {};
const HL_CHAT_TO_ME = '@me';
/* Fragment links in every Markdown surface use the same in-app navigation as the sidebar. */
MD_REF.anchor = function (href) {
  const a = href.slice(1);
  return { act: 'hlGo', args: { a: a }, tip: a.includes('?source=') ? tc('hl.msg.jumpSourceTip') : '' };
};
/* Bare navigation anchors auto-link #chat-<topic>[/<msg>][?<k>=<v>], #member-<id>, and registered #<route>[/<id>]. */
MD_REF.bareAnchor = function (href) {
  return mdBareAnchorAllowed(
    href,
    function (route) { return route !== 'chat' && route !== 'home' && route !== 'member' && !!PAGES[route]; },
    function (route) { return !!(PLUG_ROUTES.get(route)?.item || PDL_PAGES[route]?.routeItem || route === 'plugins' || route === 'member'); },
  );
};
/* Canonical resource URIs (res:<kind>/<owner>/<path>) build from built-ins + plugin fragments/openers. */
let HL_RESOURCE_KINDS = mdBuildResourceKinds({}, function () { return HL.topic?.id || ''; });
function hlSyncResourceKinds() {
  const prev = HL_RESOURCE_KINDS;
  const kinds = mdBuildResourceKinds(typeof hlDocumentPlugins === 'object' ? hlDocumentPlugins : {}, function () { return HL.topic?.id || ''; });
  if (typeof HL_RESOURCE_OPENERS !== 'undefined') {
    HL_RESOURCE_OPENERS.forEach(function (byPlugin, name) {
      const existing = kinds.get(name);
      if (existing) {
        const matched = existing.plugin ? byPlugin.get(existing.plugin) : null;
        if (matched) existing.open = matched.open;
        return;
      }
      const first = byPlugin.values().next().value;
      if (!first) return;
      const ownerMode = first.owner === 'active' ? 'active' : 'topic';
      const labelMode = first.label === 'address' ? 'address' : 'path';
      kinds.set(name, {
        plugin: first.plugin,
        owner: ownerMode,
        lineSuffix: !!first.lineSuffix,
        singleSegment: !!first.singleSegment,
        labelMode: labelMode,
        open: first.open,
        topicId: function (owner) { return ownerMode === 'active' ? (HL.topic?.id || '') : owner; },
        label: function (path, line) { return labelMode === 'address' ? '' : path + line; },
      });
    });
  }
  HL_RESOURCE_KINDS = kinds;
  let changed = false;
  const names = new Set([...prev.keys(), ...kinds.keys()]);
  names.forEach(function (name) {
    const before = prev.get(name), after = kinds.get(name);
    if (before?.plugin !== after?.plugin || before?.owner !== after?.owner || before?.labelMode !== after?.labelMode
        || before?.singleSegment !== after?.singleSegment || before?.lineSuffix !== after?.lineSuffix) {
      changed = true;
      if (typeof referenceLabelsRefresh === 'function') {
        referenceLabelsRefresh(function (addr) { return addr.startsWith('res:' + name + '/'); }, true);
      }
    }
  });
  if (changed) {
    if (typeof hlMdInvalidate === 'function') hlMdInvalidate();
    if (typeof HL_PLUGIN_MSG_EPOCH !== 'undefined') HL_PLUGIN_MSG_EPOCH++;
    if (typeof hlStreamMarkDirty === 'function') hlStreamMarkDirty();
  }
}
function hlParseResourceLink(href) {
  return mdParseResourceUri(href, HL_RESOURCE_KINDS);
}
function hlResourceKindFor(resource) {
  const match = /^res:([a-z][a-z0-9_-]*)\//.exec(String(resource || ''));
  return match ? HL_RESOURCE_KINDS.get(match[1]) || null : null;
}
MD_REF.link = function (href) {
  const parsed = hlParseResourceLink(href);
  if (!parsed) return null;
  const topicId = parsed.plugin ? parsed.topicId : HL.topic?.id || parsed.topicId;
  if (topicId) {
    const addr = hlSelectionAddress(topicId, { resource: parsed.resource });
    return { href: addr, act: 'hlGo', args: { a: addr.slice(1) }, tip: parsed.path || parsed.resource, label: parsed.label };
  }
  return { act: 'hlResourceOpen', args: { resource: parsed.resource }, tip: parsed.path || parsed.resource, label: parsed.label };
};
A.hlResourceOpen = function (d) {
  if (!d.resource) return;
  if (!HL.topic?.id) { toast(tc('hl.selection.noTopic')); return; }
  hlOpenSelectionSource(HL.topic.id, { resource: d.resource });
};
function hlTopicIdAtPath(path) {
  const dir = hlTopic(HL.topic?.id)?.dir || HL.topics.values().next().value?.dir;
  if (!dir) return;
  const root = dir.slice(0, dir.lastIndexOf('/') + 1);
  if (!path.startsWith(root)) return;
  const id = path.slice(root.length).split('/')[0];
  return /^top_[\w-]+$/.test(id) ? id : undefined;
}
/* The one resolver Markdown asks: a local absolute path inside a topic or referenced directory is a file. */
MD_REF.resolve = function (value, target) {
  if (!target || target.k !== 'file') return null;
  const path = String(target.v).replace(/:\d+(?:-\d+)?$/, '');
  if (path[0] !== '/') return null;
  return hlResourceProvider()?.canOpenPath?.(path) ? { file: { v: path } } : null;
};
A.hlGo = function (d) { return hlOpen(d.a, function () { ioSend('address.opened'); }); };
function hlReadMessage(topicId, mid) {
  if (!topicId || !mid) return Promise.resolve(false);
  return hlFetch('POST', '/api/topics/' + topicId + '/read', { messageId: mid }).catch(hlFail);
}
/* Keep owner-unread floor replies visible for the rest of this visit once marked read so reading never collapses a floor under the viewport. */
function hlKeepReadFloorReplies(t, prevUnread, nextUnread) {
  if (!t || !prevUnread?.length) return;
  const remaining = new Set();
  for (const u of (nextUnread || [])) {
    if (u.memberId === HL.owner.id) remaining.add(u.messageId);
  }
  const byId = new Map((t.messages || []).map(function (m) { return [m.id, m]; }));
  for (const u of prevUnread) {
    if (u.memberId !== HL.owner.id || remaining.has(u.messageId)) continue;
    const m = byId.get(u.messageId);
    if (!m) continue;
    const floorHead = m.thread && m.thread !== m.id ? m.thread : null;
    if (!floorHead || t.openFloors?.has(floorHead) || t.closedFloors?.has(floorHead)) continue;
    const revealed = t.revealedFloors ??= new Map();
    let set = revealed.get(floorHead);
    if (!set) { set = new Set(); revealed.set(floorHead, set); }
    set.add(m.id);
  }
}
/* Viewport dwell-to-read: when the owner views ordinary addressed messages in the active stream, mark them read via
   channel.read without ever touching pending interactive cards (which require explicit handling). */
const HL_VIEWPORT_READ_DWELL_MS = 800;
const HL_VIEWPORT_READ_BATCH_MS = 50;
const HL_VIEWPORT_WHEEL_GRACE_MS = 3000;
const HL_VIEWPORT_TIMERS = new Map();
const HL_VIEWPORT_INFLIGHT = new Map();
const HL_VIEWPORT_BATCH = new Map();
let HL_VIEWPORT_BATCH_TIMER = null;
let HL_VIEWPORT_WHEEL_UNTIL = 0;
let HL_VIEWPORT_WHEEL_TIMER = null;
function hlViewportReadCancelAll() {
  for (const timer of HL_VIEWPORT_TIMERS.values()) clearTimeout(timer);
  HL_VIEWPORT_TIMERS.clear();
}
function hlViewportReadActive(t) {
  if (!t || typeof hlStreamVisible !== 'function' || !hlStreamVisible(t.id)) return false;
  if (HL_JUMP?.topic === t || HL_READING_STREAM?.restoring) return false;
  const focused = typeof document.hasFocus === 'function' ? document.hasFocus() : true;
  return focused || Date.now() < HL_VIEWPORT_WHEEL_UNTIL;
}
function hlViewportReadMids() {
  return typeof ENGINE_PARTS !== 'undefined' && typeof ENGINE_PARTS.streamReadable === 'function'
    ? ENGINE_PARTS.streamReadable() : null;
}
function hlViewportReadCandidate(t, mid) {
  if (!t || !mid || !t.unread?.some(function (u) { return u.memberId === HL.owner.id && u.messageId === mid; })) return false;
  const m = t.messages?.find(function (x) { return x.id === mid; }) || t.live?.[mid];
  if (!m) return false;
  if (typeof hlPartNeedsOwner === 'function' && hlPartNeedsOwner(m)) return false;
  return true;
}
function hlViewportReadFlush() {
  HL_VIEWPORT_BATCH_TIMER = null;
  for (const [topicId, set] of Array.from(HL_VIEWPORT_BATCH.entries())) {
    HL_VIEWPORT_BATCH.delete(topicId);
    const ids = Array.from(set);
    if (!ids.length) continue;
    let inflight = HL_VIEWPORT_INFLIGHT.get(topicId);
    if (!inflight) { inflight = new Set(); HL_VIEWPORT_INFLIGHT.set(topicId, inflight); }
    const sendIds = ids.filter(function (id) { return !inflight.has(id); });
    if (!sendIds.length) continue;
    sendIds.forEach(function (id) { inflight.add(id); });
    const release = function () {
      sendIds.forEach(function (id) { inflight.delete(id); });
      if (!inflight.size) HL_VIEWPORT_INFLIGHT.delete(topicId);
    };
    hlFetch('POST', '/api/topics/' + topicId + '/read', { messageId: sendIds }).then(function () {
      release();
      hlViewportReadSync();
    }, function () {
      release();
    });
  }
}
function hlViewportReadQueue(topicId, mid) {
  let set = HL_VIEWPORT_BATCH.get(topicId);
  if (!set) { set = new Set(); HL_VIEWPORT_BATCH.set(topicId, set); }
  set.add(mid);
  if (!HL_VIEWPORT_BATCH_TIMER) HL_VIEWPORT_BATCH_TIMER = setTimeout(hlViewportReadFlush, HL_VIEWPORT_READ_BATCH_MS);
}
function hlViewportReadSync() {
  const t = HL.topic;
  if (!hlViewportReadActive(t)) { hlViewportReadCancelAll(); return; }
  const readable = hlViewportReadMids();
  if (!readable?.size || !t.unread?.length) { hlViewportReadCancelAll(); return; }
  const inflight = HL_VIEWPORT_INFLIGHT.get(t.id);
  const wanted = new Set();
  for (const u of t.unread) {
    if (u.memberId !== HL.owner.id) continue;
    const mid = u.messageId;
    if (!readable.has(mid) || inflight?.has(mid)) continue;
    if (!hlViewportReadCandidate(t, mid)) continue;
    wanted.add(t.id + '\0' + mid);
  }
  for (const [key, timer] of Array.from(HL_VIEWPORT_TIMERS.entries())) {
    if (!wanted.has(key)) { clearTimeout(timer); HL_VIEWPORT_TIMERS.delete(key); }
  }
  for (const key of wanted) {
    if (HL_VIEWPORT_TIMERS.has(key)) continue;
    const sep = key.indexOf('\0'), topicId = key.slice(0, sep), mid = key.slice(sep + 1);
    const timer = setTimeout(function () {
      HL_VIEWPORT_TIMERS.delete(key);
      const cur = HL.topic;
      if (!cur || cur.id !== topicId || !hlViewportReadActive(cur)) return;
      if (!hlViewportReadMids()?.has(mid) || !hlViewportReadCandidate(cur, mid)) return;
      hlViewportReadQueue(topicId, mid);
    }, HL_VIEWPORT_READ_DWELL_MS);
    HL_VIEWPORT_TIMERS.set(key, timer);
  }
}
if (typeof ENGINE_PARTS !== 'undefined') ENGINE_PARTS.onStreamReadable = function () { hlViewportReadSync(); };
if (typeof window !== 'undefined' && window.addEventListener) {
  window.addEventListener('blur', hlViewportReadCancelAll);
  window.addEventListener('focus', hlViewportReadSync);
}
if (typeof document !== 'undefined' && document.addEventListener) {
  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState !== 'visible') hlViewportReadCancelAll();
    else hlViewportReadSync();
  });
  document.addEventListener('wheel', function (e) {
    if (!e.target?.closest?.('#stream')) return;
    HL_VIEWPORT_WHEEL_UNTIL = Date.now() + HL_VIEWPORT_WHEEL_GRACE_MS;
    if (HL_VIEWPORT_WHEEL_TIMER) clearTimeout(HL_VIEWPORT_WHEEL_TIMER);
    HL_VIEWPORT_WHEEL_TIMER = setTimeout(function () {
      HL_VIEWPORT_WHEEL_TIMER = null;
      hlViewportReadSync();
    }, HL_VIEWPORT_WHEEL_GRACE_MS);
    hlViewportReadSync();
  }, { capture: true, passive: true });
}
onRender(hlViewportReadSync);
A.hlAttentionGo = function (d) {
  return hlOpen(d.a, function () {
    if (d.mid) hlReadMessage(d.topic, d.mid);
    ioSend('address.opened');
  });
};
/* Match the whole marked handle so that a short member name never owns the start of a longer one. */
function hlMentionMarks(text) {
  if (!text.includes(HL_MENTION_MARK)) return [];
  const members = HL.members.slice().sort(function (a, b) { return b.handle.length - a.handle.length; });
  const marks = [];
  for (let start = text.indexOf('@'); start >= 0; start = text.indexOf('@', start + 1)) {
    if (/[a-z0-9_]/i.test(text.charAt(start - 1))) continue;
    const member = members.find(function (m) {
      const end = start + 1 + m.handle.length;
      return text[end] === HL_MENTION_MARK && text.slice(start + 1, end).toLowerCase() === m.handle.toLowerCase();
    });
    if (member) {
      const end = start + member.handle.length + 2;
      marks.push({ kind: 'mention', member: member, start: start, end: end });
      start = end - 1;
    }
  }
  return marks;
}
/* Picked # topic references stay concise in the textarea and expand to Markdown links in drafts and sent messages. */
const HL_TOPIC_LINK_RE = /\[([^\[\]\n\u2063]+)\]\(#chat-(top_[\w-]+)\)\u2063/g;
const hlNewTopicRefs = new Map();
function hlDraftTopicRefs(draft) {
  if (!draft) return hlNewTopicRefs;
  return draft.topicRefs ||= new Map();
}
function hlTopicSafeTitle(title, id) {
  // Match the host's addressLink so brackets in titles stay inside the link label.
  const clean = String(title || '').replaceAll(HL_MENTION_MARK, '').replaceAll('[', '［').replaceAll(']', '］').replace(/\s+/g, ' ').trim();
  return clean || id;
}
function hlTopicDisplayTitle(title, id) {
  const clean = String(title || '').replaceAll(HL_MENTION_MARK, '').replace(/\s+/g, ' ').trim();
  return clean || id;
}
function hlTopicLinkText(title, id) {
  return '[' + hlTopicSafeTitle(title, id) + '](#chat-' + id + ')';
}
function hlTopicRefLabel(refs, topic, currentText) {
  const id = topic.id;
  const display = hlTopicDisplayTitle(topic.title, id);
  const entry = { id: id, title: hlTopicSafeTitle(topic.title, id) };
  const canUse = function (label) {
    const existing = refs.get(label);
    if (!existing || existing.id === id) return true;
    return currentText != null && !currentText.includes('#' + HL_MENTION_MARK + label + HL_MENTION_MARK);
  };
  if (canUse(display)) { refs.set(display, entry); return display; }
  const parts = hlTopicPath(id).map(function (t) { return hlTopicDisplayTitle(t.title, t.id); });
  for (let n = 2; n <= parts.length; n++) {
    const candidate = parts.slice(-n).join(' › ');
    if (canUse(candidate)) { refs.set(candidate, entry); return candidate; }
  }
  const fallback = display + ' (' + id.slice(0, 10) + ')';
  const label = canUse(fallback) ? fallback : display + ' (' + id + ')';
  refs.set(label, entry);
  return label;
}
function hlTopicMarks(draft, text) {
  const prefix = '#' + HL_MENTION_MARK;
  if (!text || !text.includes(prefix)) return [];
  const refs = hlDraftTopicRefs(draft);
  if (!refs.size) return [];
  const marks = [];
  for (let start = text.indexOf(prefix); start >= 0; start = text.indexOf(prefix, start + 1)) {
    const close = text.indexOf(HL_MENTION_MARK, start + 2);
    if (close < 0) break;
    const label = text.slice(start + 2, close);
    const topic = refs.get(label);
    if (topic) {
      marks.push({ kind: 'topic', label: label, topic: topic, start: start, end: close + 1 });
      start = close;
    }
  }
  return marks;
}
function hlSerializeTopicMarks(text, draft, keepMark) {
  const value = String(text || '');
  const marks = hlTopicMarks(draft, value);
  if (!marks.length) return value;
  const suffix = keepMark ? HL_MENTION_MARK : '';
  let from = 0, out = '';
  for (const m of marks) {
    out += value.slice(from, m.start) + hlTopicLinkText(m.topic.title, m.topic.id) + suffix;
    from = m.end;
  }
  return out + value.slice(from);
}
function hlHydrateTopicMarks(stored, draft) {
  const value = String(stored || '');
  if (!value.includes(HL_MENTION_MARK)) return value;
  const refs = hlDraftTopicRefs(draft);
  return value.replace(HL_TOPIC_LINK_RE, function (_, title, id) {
    const known = hlTopic(id);
    const label = hlTopicRefLabel(refs, { id: id, title: known?.title || title }, null);
    return '#' + HL_MENTION_MARK + label + HL_MENTION_MARK;
  });
}
if (HU.newText) HU.newText = hlHydrateTopicMarks(HU.newText, null);

/* A picked directory travels with the draft text, just like its other inline marks. */
const HL_DIRECTORY_PREFIX = HL_MENTION_MARK + '📁 ' + HL_MENTION_MARK + '[';
function hlDirectoryText(path) {
  return HL_DIRECTORY_PREFIX + path.replace(/[%\r\n\u2063]/g, encodeURIComponent) + ']' + HL_MENTION_MARK;
}
function hlDirectoryMarks(text) {
  if (!text.includes(HL_DIRECTORY_PREFIX)) return [];
  return Array.from(text.matchAll(/\u2063📁 \u2063\[([^\u2063]+)\]\u2063/g), function (match) {
    const path = match[1].replace(/%(?:25|0D|0A|E2%81%A3)/g, decodeURIComponent);
    return { kind: 'directory', path: path, start: match.index, end: match.index + match[0].length };
  });
}
function hlTakeDirectories(text) {
  const paths = new Set();
  let from = 0, content = '';
  for (const mark of hlDirectoryMarks(text)) {
    paths.add(mark.path);
    content += text.slice(from, mark.start);
    from = mark.end + (text[mark.end] === ' ' ? 1 : 0);
  }
  return { content: content + text.slice(from), directories: Array.from(paths) };
}
function hlMentionCandidate(member) { return { memberId: member.id, handle: member.handle }; }
function hlMdFrom(text, from, links) {
  const html = mdHtml(hlStripMentionMarks(text), links);
  if (!hlMentionSyntax || hlFromPerson(from)) return html;
  let handles;
  return mdPassiveMentions(html, function (line) {
    handles ??= hlIdentities().map(hlMentionCandidate);
    return hlMentionSyntax.leadingMentionEnd(line, handles);
  });
}
/* What a finished message says does not change: its markdown is worked out once for as long as the topic stays open (kept by the part, or the message, that holds the text). */
let HL_MD = new WeakMap(), HL_PERSON_MD = new WeakMap();
function hlMdInvalidate() { HL_MD = new WeakMap(); HL_PERSON_MD = new WeakMap(); }
function hlMdCache(from) { return hlFromPerson(from) ? HL_PERSON_MD : HL_MD; }
function hlMdKept(part, from) {
  const cache = hlMdCache(from);
  let html = cache.get(part); if (html === undefined) cache.set(part, html = hlMdFrom(part.text, from));
  return html;
}
/* Only filenames in the attachment list can supply a mark. */
const HL_PIC = /\.(png|jpe?g|gif|webp|svg|avif|bmp)$/i;
const HL_COMPOSE_INPUT = 'hl-input';
function hlFileName(path) { return path.split('/').pop(); }
function hlFileUrl(path, topicId = HL.topic.id) { return '/api/topics/' + topicId + '/attachments/' + encodeURIComponent(hlFileName(path)); }
function hlFileMark(name) { return '[' + name + ']'; }
function hlFileMarks(files) {
  if (!files.length) return null;
  const byMark = new Map(files.map(function (path, i) { return [hlFileMark(hlFileName(path)), i]; }));
  const exact = Array.from(byMark.keys()).sort(function (a, b) { return b.length - a.length; })
    .map(function (mark) { return mark.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); });
  return { pattern: exact.join('|'), byMark: byMark };
}
function hlAttachmentSpans(files, text) {
  const marks = hlFileMarks(files), spans = [];
  if (!marks) return spans;
  for (const match of text.matchAll(new RegExp(marks.pattern, 'g'))) {
    spans.push({ kind: 'attachment', index: marks.byMark.get(match[0]), start: match.index, end: match.index + match[0].length });
  }
  return spans;
}
function hlAttachmentsInText(files, text) {
  const directories = hlDirectoryMarks(text);
  const spans = hlAttachmentSpans(files.map(function (file) { return file.path; }), text)
    .filter(function (file) { return !directories.some(function (dir) { return dir.start < file.end && file.start < dir.end; }); });
  const referenced = new Set(spans.map(function (span) { return span.index; }));
  return files.filter(function (_, index) { return referenced.has(index); });
}
function hlAttachmentRow(draft, input) {
  if (!draft.attach.length) return null;
  return { input: input, items: draft.attach.map(function (a) {
    return { path: a.path, name: a.name, size: hlSize(a.size), thumb: HL_PIC.test(a.path) ? hlFileUrl(a.path) : '' };
  }) };
}
function hlRelay(ref) {
  if (!ref) return null;
  const link = { dir: ref.dir, title: ref.title, act: 'hlGo', args: { a: ref.address } };
  if (ref.dir === 'in') {
    const inFloor = ref.address.startsWith('chat-' + HL.topic.id + '/');
    return { ...link, icon: 'relayIn', tip: tc(inFloor ? 'hl.chat.cardFromFloor' : 'hl.msg.relayInTip', ref.title) };
  }
  const who = ref.recipients?.join(tc('hl.common.sepList'));
  const summary = (ref.summary || '').trim();
  return { ...link, icon: 'relayOut', sub: who ? '· ' + who : '', summary: summary,
    tip: [who ? tc('hl.msg.relayOutToWho', ref.title, who) : tc('hl.msg.relayOutTo', ref.title), summary, tc('hl.msg.relayOutHint')].filter(Boolean).join('\n') };
}
function hlTurnModel(turn) {
  const raw = turn?.model || turn?.usage?.model || '';
  return raw ? String(raw).replace(/^hostlet\//, '') : '';
}
function hlMemberModel(member) { return String(member.options?.model ?? '').trim(); }
function hlMdMsg(m) {
  const cache = hlMdCache(m.from);
  let html = cache.get(m); if (html !== undefined) return html;
  const files = m.attachments || [], marks = hlFileMarks(files);
  html = hlMdFrom(m.content, m.from, marks && { pattern: marks.pattern, resolve: function (mark) {
    const path = files[marks.byMark.get(mark)];
    return { text: hlFileName(path), act: 'hlFileShow', args: { path: path } };
  } });
  cache.set(m, html); return html;
}
/* The pictures given with a message, small, after what it says; a click shows one large. */
function hlThumbs(files) {
  const pictures = files.filter(function (path) { return HL_PIC.test(path); }).map(function (path) {
    return { name: hlFileName(path), src: hlFileUrl(path), act: 'hlFileShow', args: { path: path } };
  });
  return pictures.length ? pictures : null;
}
/* A picture opens large in a window over the page; any other file opens in the workbench. */
A.hlFileShow = function (d) {
  if (!HL_PIC.test(d.path)) {
    const provider = hlResourceProvider();
    if (provider?.openFile) return provider.openFile({ p: '0:' + d.path, refresh: true });
    return A.openUrl({ url: new URL(hlFileUrl(d.path), location.origin).href });
  }
  dialog({ kind: 'hlMedia',
    args: { name: hlFileName(d.path), media: { id: 'att:' + d.path, kind: 'image', src: hlFileUrl(d.path), label: hlFileName(d.path), marks: [], zoom: true } } });
};
function hlStep(p, key) {
  if (p.type === 'thinking') return { key: key, kind: 'think', icon: 'spark', title: tc('hl.msg.think'), sub: hlLine(p.text, 110), text: p.text, trimmed: !!p.trimmed };
  const tone = p.status === 'failed' ? 'danger' : '', icon = p.agent ? 'robot' : p.name === 'shell' ? 'terminal' : p.name === 'edit' ? 'pen' : /search|fetch/i.test(p.name) ? 'globe' : 'wrench';
  return { key: key, kind: 'tool', icon: icon, title: (p.agent ? tc('hl.msg.subagentPrefix') : '') + p.name, sub: hlLine(p.input, 110), state: p.status === 'running' ? tc('hl.common.running') : p.status === 'failed' ? tc('hl.common.failed') : '', tone: tone, running: p.status === 'running', input: p.input || '', output: p.output || '', trimmed: !!p.trimmed };
}
function hlReceived(topic, turn, key) {
  const input = turn?.inputText ?? turn?.inputPreview;
  if (!input) return null;
  const read = topic.turnInputs?.get(hlTurnId(turn));
  return { key: key, kind: 'context', icon: 'inbox', title: tc('hl.msg.received'),
    sub: hlLine(input.replace(/^\[topic 里的新消息\]\s*/, ''), 110),
    text: turn.inputText ?? read?.text ?? tc(read?.failed ? 'hl.common.failed' : 'hl.common.loading') };
}
function hlReadReceipt(m) {
  return m?.status === 'completed' && m.turnId && !m.content && !m.parts?.length && !m.attachments?.length;
}
/* A reply as a post: what the member said. How it got there (what it was given, thinking, tools) is the trajectory's to show.
   x.inFloor: it is kept under a message of the main line, and is drawn set in from it. */
function hlItem(x, working, archived, adjacent, savedById) {
  const m = x.m, live = x.turn;
  const member = m.from.kind === 'member' && hlMember(m.from.id);
  const turn = live || HL.topic.turns[m.turnId || m.id];
  const model = hlTurnModel(turn) || (!live ? hlTurnModel(m) : '');
  const requestedModel = turn?.modelMismatch || m.modelMismatch;
  const modelWarning = model && !live && requestedModel ? tc('hl.msg.actualModel', requestedModel, model) : '';
  if (x.retried && !HL.topic.expandedRetries.has(m.id)) {
    const result = tc(m.terminal?.status === 'canceled' ? 'hl.common.canceled' : 'hl.msg.unfinished');
    const reason = m.terminal?.reason;
    return { mid: m.id, kind: 'retried', inFloor: x.inFloor, modelWarning, foot: model, summary: tc('hl.msg.retriedSummary', member?.name || m.from.id, result, reason ? tc('hl.common.colon') + hlLine(reason, 64) : '') };
  }
  const parts = live ? live.parts : m.parts || [], u = turn && turn.usage, segs = [], trace = [];
  let hidden = live ? 0 : m.steps?.count || 0;
  const received = x.retried && hlReceived(HL.topic, turn, m.id + ':in');
  if (received) trace.push(received);
  parts.forEach(function (p, i) {
    if (p.type === 'text') { if (p.text.trim()) segs.push({ key: m.id + ':' + segs.length, html: live ? hlMdFrom(p.text, m.from) : hlMdKept(p, m.from) }); }
    else if (p.type === 'reference' && p.dir === 'out') { segs.push({ key: m.id + ':r' + i, via: hlRelay(p) }); }
    else if (p.type === 'excerpt') { segs.push({ key: m.id + ':excerpt' + i, excerpt: p }); }
    else if (p.type === 'thinking' || p.type === 'tool') {
      hidden++;
      if (x.retried) trace.push(hlStep(p, m.id + ':p' + i));
    }
  });
  const card = !live && typeof hlPartPrimary === 'function' ? hlPartPrimary(m) : null;
  const via = hlRelay(parts.find(function (p) { return p.type === 'reference' && p.dir === 'in'; }));
  const renderedContent = Boolean(!segs.some(function (s) { return s.html || s.via; }) && !card && !m.terminal && m.content?.trim());
  if (renderedContent) {
    segs.unshift({ key: m.id + ':c', html: live ? hlMdFrom(m.content, m.from) : hlMdMsg(m) });
  }
  const permissions = typeof hlPartInlines === 'function' ? hlPartInlines(m, parts, renderedContent) : [];
  /* What this turn read (a turn that runs says so far; one that ended left the list on its reply). The message it answers
     says so on the quote; the others are capsules on the author's row, each going to the message. */
  const readIds = (live ? live.read : m.read) || [];
  const byId = savedById ? function (id) { return savedById.get(id); } : function (id) { return HL.topic.messages.find(function (q) { return q.id === id; }); };
  const waitingFor = live ? [] : HL.topic.unread.filter(function (u) { return u.messageId === m.id; });
  const said = segs.some(function (s) { return s.html || s.via || s.excerpt; });
  const terminal = !live && m.terminal, reason = terminal?.reason;
  const receipt = !live && hlReadReceipt(m);
  const request = HL.topic.queuedRetries?.[m.id];
  const queued = terminal && request && request.turnId === m.turnId;
  const waitingOnMid = queued && request.waitingOnTurnId
    ? Object.values(HL.topic.live).find(function (turn) { return turn.turnId === request.waitingOnTurnId; })?.messageId : undefined;
  const note = live ? '' : terminal ? tc('hl.common.' + terminal.status) + (reason ? tc('hl.common.colon') + reason : '') : m.note || '';
  /* At work: one line says so, with what it is doing now. The steps themselves are in the trajectory. */
  const activeParts = live ? parts.slice(live.priorParts || 0) : [], last = activeParts.at(-1);
  const now = activeParts.findLast(function (p) { return p.type === 'tool' && p.status === 'running'; });
  if (live && (!said || !last || now || last.type === 'thinking')) segs.push({
    key: m.id + ':w', status: { signal: now ? 'spin' : 'wait',
      text: now ? tc('hl.msg.usingTool', hlLine(now.name, 160)) : tc(last?.type === 'thinking' ? 'hl.msg.thinking' : 'hl.msg.preparing') }
  });
  else if (!said && !card && !permissions.length && !via && !note && !(m.attachments && m.attachments.length) && m.from.id !== 'owner') {
    segs.push({ key: m.id + ':e', status: { text: tc(receipt ? 'hl.msg.noText' : 'hl.msg.noOutput') } });
  }
  if (x.retried && m.steps && !live) {
    const read = HL.topic.retryPartsReads?.get(m);
    segs.push({ key: m.id + ':steps', status: { text: tc(read?.failed ? 'hl.common.failed' : 'hl.common.loading') } });
  }
  if (trace.length) segs.push({ key: m.id + ':trace', list: 'hl-retry-trace-' + m.id, trace: [{ items: trace }] });
  const from = hlFrom(m.from), foot = [];
  if (model) foot.push(model);
  if (turn && turn.endedAt && turn.startedAt) foot.push(tc('hl.msg.took', hlTook(turn.endedAt - turn.startedAt)));
  const turnId = live?.turnId || m.turnId;
  const steps = hidden || receipt ? tc('hl.msg.steps', hidden) : '';
  if (steps && !turnId) foot.push(steps);
  const usage = [];
  if (u) {
    const us = hlUsage(u);
    if (us.input != null) usage.push(tc('hl.msg.inputTokens', hlK(us.input)) + (us.hit != null ? tc('hl.msg.cacheHit', us.hit) : ''));
    if (us.output != null) usage.push(tc('hl.msg.outputTokens', hlK(us.output)));
    if (u.contextSize && u.contextUsed != null) usage.push(tc('hl.msg.contextPct', Math.round(100 * u.contextUsed / u.contextSize)));
  }
  return {
    mid: m.id, kind: live ? 'typing' : 'peer', card: card, from: from, who: from, time: hlMsgTime(m.createdAt), via: via,
    segs: segs, inFloor: x.inFloor, text: m.content || '', running: !!live, memberId: m.from.id,
    actx: {
      mid: m.id, archived: archived, running: !!live, memberId: m.from.id,
      canReply: !live && !archived && hlTopicViewSpec(HL.topic?.id)?.composer !== false && m.from.kind === 'member' && (m.from.id === HL.owner.id || !!member?.canReceive || (m.parts || []).some(function (part) { return !!part.answerTo; })),
      canStop: !!live && !archived && m.from.kind === 'member' && m.from.id !== HL.owner.id,
    },
    thumbs: hlThumbs(m.attachments || []), files: (function (fs) { return fs.length ? fs : null; })((m.attachments || []).filter(function (path) { return !HL_PIC.test(path); }).map(function (path) { return { name: hlFileName(path), path: path }; })),
    quote: (function () {
      if (!m.replyTo) return null;
      // A non-threadable notice links to its source even directly beside it or beneath the floor head.
      const source = m.threadable === false;
      if (!source && ((adjacent && (x.inFloor || m.thread || m.from.id !== HL.owner.id)) || (x.inFloor && m.replyTo === m.thread))) return null;
      if (m.replyToDeleted) return source ? null : { text: tc('hl.msg.deletedQuote'), state: '' };
      const q = byId(m.replyTo);
      return q ? { mid: q.id, from: hlFrom(q.from), text: hlLine(q.gist || q.content, 60), state: readIds.indexOf(q.id) >= 0 ? 'read' : '' } : { mid: m.replyTo, text: tc(source ? 'hl.msg.sourceMessage' : 'hl.msg.earlierQuote'), state: '' };
    })(),
    recv: m.from.kind === 'member' && m.from.id !== 'owner' ? readIds.filter(function (id) { return id !== m.replyTo; }).map(byId).filter(Boolean).map(function (q) { return { who: hlFrom(q.from), state: 'read', mid: q.id, excerpt: hlLine(q.gist || q.content, 60), time: hlMsgTime(q.createdAt) }; }) : null,
    note: queued ? tc('hl.msg.retryQueued', note) : note,
    noteTone: queued ? 'info' : 'warn',
    waitingOnMid: waitingOnMid,
    canRetry: !!terminal && !archived && !!member?.enabled && !x.retried && !queued && !!m.turnId,
    turnId: turnId,
    expandedRetry: !!x.retried,
    permissions: permissions,
    modelWarning: modelWarning,
    foot: foot.join(' · '), steps: turnId ? steps : '', usage: usage.join(' · '),
    /* Saved receipts travel with their source. Only a running turn can still be working on one. */
    delivery: !live && m.to && m.to.length ? m.to.map(function (id) {
      const who = { kind: 'member', id: id }, waiting = waitingFor.find(function (u) { return u.memberId === id; });
      if (waiting) return { who: who, state: waiting.deferred ? 'deferred' : 'pending' };
      const active = working?.get(id), receipt = m.readBy?.[id];
      if (!active && !receipt) return { who: who, state: 'read' };
      return { who: who, state: active ? 'working' : receipt.state, live: active ? 'streaming' : '',
        open: { act: 'msgJump', args: { mid: active || receipt.replyId } } };
    }) : null
  };
}
/* The trajectory of a topic: what its agents did, turn by turn, in the order it happened — what the turn was given,
   then its thinking, tool calls and words, one record each, numbered through the topic. What a person or a notice
   said is what some turn was given. The list fills the view until a record is picked. Coming from 执行, the list
   is scoped to one turn. */
function hlTurnOutput(turn, live, m) {
  if (live) return { parts: live.parts.slice(live.priorParts || 0) };
  if (turn?.trace) return turn.trace;
  // The summary omits the trace. The chat row only supplies output for its current attempt.
  return m && (!m.turnId || !turn?.id || turn.id === m.turnId) ? m : { parts: [] };
}
function hlTrajectory(all, filter, scope, pickKey, sessionId, locateTurn, currentSessionId, backKey) {
  const t = HL.topic, name = function (f) { return f.kind !== 'member' ? f.id : f.id === 'owner' ? HL.owner.name : (hlMember(f.id) || {}).name || f.id; };
  const records = hlTurnRecords(t), byReply = new Map(all.map(function (x) { return [x.m.id, x]; })), represented = new Set(), replies = new Set();
  const entries = [];
  for (const turn of Object.values(records)) {
    if (HL_DELETED.has(turn.replyId)) continue;
    const x = byReply.get(turn.replyId), id = hlTurnId(turn);
    const live = turn.endedAt == null && (x?.turn && hlTurnId(x.turn) === id ? x.turn : turn.live);
    // A turn whose reply row predates stored empty replies has an anchor instead; it is listed by its own ID.
    const m = x?.m || turn.reply || (turn.trace || turn.anchor !== undefined ? {
      id: turn.replyId, from: { kind: 'member', id: turn.memberId }, createdAt: turn.startedAt,
    } : null);
    if (!m) continue;
    represented.add(id);
    replies.add(turn.replyId);
    entries.push({ m: m, live: live, turn: turn, id: id });
  }
  for (const x of all) {
    const id = hlTurnId(x.turn) || x.m.turnId;
    if (id ? represented.has(id) : replies.has(x.m.id)) continue;
    entries.push({ m: x.m, live: x.turn, turn: records[id || x.m.id] || x.turn, id: id || x.m.id });
  }
  entries.sort(function (a, b) { return (a.turn?.startedAt ?? a.m.createdAt) - (b.turn?.startedAt ?? b.m.createdAt); });
  let n = 0;
  const rec = function (r) { n++; return Object.assign({ state: '', tone: '', input: '', output: '', text: '' }, r, { title: n + ' · ' + r.title }); };
  const groups = entries.filter(function (x) { return x.m.from.kind === 'member' && x.m.from.id !== 'owner'; }).map(function (x) {
    const { m, live, turn, id } = x, output = hlTurnOutput(turn, live, m), parts = output.parts || [], items = [];
    if (sessionId !== undefined) {
      const got = turn && turn.sessionId ? turn.sessionId : live && !live.sessionId && currentSessionId ? currentSessionId : null;
      const want = sessionId == null || sessionId === '' ? null : sessionId;
      if (got !== want) return null;
    }
    const received = hlReceived(t, turn, id + ':in');
    if (received) items.push(rec(received));
    const fallbackToContent = Boolean(output.content?.trim() && !parts.some(function (p) { return p.type === 'text'; }));
    parts.forEach(function (p, i) {
      if (p.type === 'text') { if (p.text.trim()) items.push(rec({ key: id + ':p' + i, kind: 'say', icon: 'chat', title: tc('hl.msg.said'), sub: hlLine(p.text, 110), text: p.text, trimmed: !!p.trimmed })); }
      else if (p.type === 'reference' && p.dir === 'out') {
        const text = (p.summary || '').trim() || p.title;
        items.push(rec({ key: id + ':p' + i, kind: 'say', icon: 'relayOut', title: p.title, sub: hlLine(text, 110), text: text }));
      }
      else if (p.type === 'thinking' || p.type === 'tool') items.push(rec(hlStep(p, id + ':p' + i)));
      else {
        const extra = typeof hlPartTrajectory === 'function' ? hlPartTrajectory(m, p, id + ':p' + i, fallbackToContent && i === 0) : null;
        if (extra) items.push(rec(extra));
      }
    });
    if (fallbackToContent) {
      items.push(rec({ key: id + ':c', kind: 'say', icon: 'chat', title: tc('hl.msg.said'), sub: hlLine(output.content, 110), text: output.content }));
    }
    const u = (turn && turn.usage) || {}, us = hlUsage(u), took = turn && turn.endedAt ? hlTook(turn.endedAt - turn.startedAt) : '';
    const status = turn?.status || m.status, reason = turn ? turn.error : m.terminal?.reason;
    const stateKey = live || status === 'running' ? 'hl.common.running' : status === 'failed' ? 'hl.common.failed' : status === 'canceled' ? 'hl.common.canceled' : 'hl.common.done';
    const state = tc(stateKey);
    const by = [], readIds = (live ? live.read : output.read) || (m.replyTo ? [m.replyTo] : []);
    let byOwner = false;
    readIds.forEach(function (id) {
      const q = t.messages.find(function (y) { return y.id === id; }), w = q ? name(q.from) : '';
      if (q && q.from?.kind === 'member' && q.from.id === HL.owner.id) byOwner = true;
      if (w && by.indexOf(w) < 0) by.push(w);
    });
    const from = hlFrom(m.from), model = hlTurnModel(live || turn) || (!live ? hlTurnModel(m) : '');
    const started = turn?.startedAt ?? m.createdAt;
    const meta = [model, hlMsgTime(started), took ? tc('hl.msg.took', took) : '', stateKey === 'hl.common.done' ? '' : state].filter(Boolean).join(' · ');
    return { id: id, cur: id === locateTurn, mid: m.id, go: hlTurnAddress(t, turn, m.id), memberId: m.from.id, byOwner: byOwner, toOwner: m.to?.includes(HL.owner.id), who: from, meta: meta, title: [name(m.from), meta].filter(Boolean).join(' · '), keep: true, items: items,
      about: [[tc('hl.msg.kvMember'), name(m.from)], [tc('hl.msg.kvModel'), model], [tc('hl.msg.kvBy'), by.join(tc('hl.common.sepList'))], [tc('hl.msg.kvStart'), hlMsgTime(started)], [tc('hl.msg.kvTook'), took], [tc('hl.msg.kvState'), state + (reason ? tc('hl.common.colon') + reason : '')],
        [tc('hl.msg.kvUsage'), [us.input != null ? tc('hl.msg.inputTokens', hlK(us.input)) : '', us.hit != null ? tc('hl.msg.cacheHitShort', us.hit) : '', us.output != null ? tc('hl.msg.outputTokens', hlK(us.output)) : ''].filter(Boolean).join(' · ')],
        [tc('hl.msg.kvContext'), u.contextSize && u.contextUsed != null ? tc('hl.msg.contextDetail', Math.round(100 * u.contextUsed / u.contextSize), hlK(u.contextUsed), hlK(u.contextSize)) : '']] };
  }).filter(Boolean);
  const memberId = filter?.memberId || '', q = (filter?.q || '').trim().toLowerCase();
  /* A reply may still be in an older page. Keep the chosen scope while the list is empty. */
  let shown = scope ? groups.filter(function (g) { return g.mid === scope; }) : groups;
  if (memberId) {
    shown = shown.filter(function (g) {
      if (memberId === HL_CHAT_TO_ME) return g.toOwner;
      return memberId === HL.owner.id ? g.byOwner : g.memberId === memberId;
    });
  }
  if (q) {
    const has = function (s) { return s && String(s).toLowerCase().indexOf(q) >= 0; };
    shown = shown.map(function (g) {
      if (has(g.title)) return g;
      const matched = g.items.filter(function (it) { return has(it.title) || has(it.sub) || has(it.text) || has(it.input) || has(it.output); });
      return matched.length ? Object.assign({}, g, { items: matched }) : null;
    }).filter(Boolean);
  }
  let of = null, pick = null;
  if (pickKey) {
    for (const group of shown) {
      pick = group.items.find(function (item) { return item.key === pickKey; });
      if (pick) { of = group; break; }
    }
    if (pick) pick.cur = true;
  } else if (backKey) {
    /* Back from a step's detail: that step is the list's current row, so the list's page reaches it and it is found. */
    for (const group of shown) {
      const back = group.items.find(function (item) { return item.key === backKey; });
      if (back) { back.cur = true; break; }
    }
  }
  const detail = !pick ? { none: true, kv: [], go: '' } : { none: false, title: pick.title, kv: of.about.filter(function (x) { return x[1]; }).map(function (x) { return { k: x[0], v: x[1] }; }),
    /* A step cut short in the list shows its start until its turn has been read whole (hlTraceFull). */
    md: pick.kind === 'say' || pick.kind === 'think' ? pick.text + (pick.trimmed ? '…' : '') : '', pre: pick.kind === 'say' || pick.kind === 'think' || pick.kind === 'tool' ? '' : pick.text,
    input: pick.input + (pick.trimmed && pick.kind === 'tool' && pick.input ? '…' : ''), output: pick.trimmed && pick.kind === 'tool' ? tc('hl.common.loading') : pick.output,
    go: of.go };
  const focus = scope ? (shown.length ? tc('hl.msg.trajFocusTitle', shown[0].title) : tc('hl.msg.trajFocusEmpty')) : '';
  const stepCount = shown.reduce(function (sum, g) { return sum + g.items.length; }, 0);
  return { groups: shown, focus: focus, none: !scope && !shown.length, stepCount: stepCount, detail: detail };
}
/* Each open turn has its own pick: two trajectory tabs can sit side by side and show different records. */
function hlTrajPickOf() { return HU.trajPickOf || (HU.trajPickOf = {}); }
function hlTrajMid(d) { return d && d.mid != null && d.mid !== '' ? d.mid : (HU.trajFocus || ''); }
function hlInputTurn(key) { return key?.endsWith(':in') ? key.slice(0, -3) : ''; }
function hlOpenTurnInput(topic, id) {
  if (!topic || !id) return;
  if (topic.turnInputs?.get(id)?.failed) topic.turnInputs.delete(id);
  hlTurnInputRead(topic, hlTurnRecords(topic)[id]);
}
A.hlTrajPick = function (d) {
  const key = hlTrajMid(d), of = hlTrajPickOf();
  of[key] = of[key] === d.k ? '' : d.k;
  hlTrajBackOf()[key] = '';
  if (HU.trajTarget) HU.trajTarget[key] = '';
  if (key === (HU.trajFocus || '')) HU.trajPick = of[key];
  hlOpenTurnInput(HL.topic, hlInputTurn(of[key]));
  hlOpenTurnFull(HL.topic, of[key]);
  render(true);
};
/* The list holds each turn's steps cut short: the picked step's turn is read whole. */
function hlOpenTurnFull(topic, step) {
  const at = step ? step.lastIndexOf(':p') : -1;
  if (!topic || at < 0) return;
  const id = step.slice(0, at), record = topic.traceTurns?.[id];
  if (record && !record.full && record.trace?.parts.some(function (p) { return p.trimmed; })) hlTraceFull(topic, id);
}
A.hlTrajEarlier = function (d) {
  const t = HL.topic, key = hlTrajMid(d);
  if (!t || key.indexOf('sess:') !== 0) return;
  hlTraceRead(t, key, true);
  render(true);
};
onRender(function () {
  const topic = HL.topic;
  if (!topic || S.route !== 'chat') return;
  if (!hlStreamPlace(topic.id)) return;
  for (const mid of topic.expandedRetries || []) {
    const message = topic.messages.find(function (item) { return item.id === mid; });
    if (message?.steps && !topic.live[mid]) hlRetryPartsRead(topic, message);
    const turn = topic.turns[message?.turnId || mid];
    if (turn?.inputPreview && rowOpen('hl-retry-trace-' + mid, mid + ':in')) hlTurnInputRead(topic, turn);
  }
});
/* The step whose detail was last closed, per open list: the list comes back to it. */
function hlTrajBackOf() { return HU.trajBack || (HU.trajBack = {}); }
A.hlTrajClose = function (d) {
  const key = hlTrajMid(d), of = hlTrajPickOf(), step = of[key] || '';
  of[key] = '';
  hlTrajBackOf()[key] = step;
  if (HU.trajTarget) HU.trajTarget[key] = '';
  if (key === (HU.trajFocus || '')) HU.trajPick = '';
  render(true);
  if (step) requestAnimationFrame(function () {
    if (hlTrajBackOf()[key] === step && !hlTrajPickOf()[key]) locateNode('row-key', step, { ring: false });
  });
};
function hlTrajModel(mid) {
  const t = HL.topic, raw = mid || '', pick = hlTrajPickOf()[raw] || '';
  if (!t) return { trajMid: raw, traj: [], trajFocus: '', trajNone: true, trajDetail: { none: true, kv: [], go: '' }, trajEmpty: tc('hl.chat.trajEmpty') };
  const traj = hlTrajectory(hlChatAllEntries(t).all, {}, raw, pick, undefined, undefined, undefined, hlTrajBackOf()[raw] || '');
  /* A chosen step that is no longer there is not chosen: when it comes back it starts unselected. */
  if (pick && traj.detail.none) { hlTrajPickOf()[raw] = ''; if (HU.trajFocus === raw) HU.trajPick = ''; }
  return { trajMid: raw, traj: traj.groups, trajFocus: traj.focus, trajNone: traj.none, trajDetail: traj.detail, trajEmpty: tc('hl.chat.trajEmpty') };
}
function hlSessKey(memberId, sessionKey) { return 'sess:' + encodeURIComponent(memberId) + ':' + encodeURIComponent(sessionKey); }
function hlSessParts(key) {
  const rest = key.slice(5), at = rest.indexOf(':');
  return { memberId: decodeURIComponent(rest.slice(0, at)), sessionKey: decodeURIComponent(rest.slice(at + 1)) };
}
function hlSessId(sessionKey) { return sessionKey === 'unknown' ? null : sessionKey.replace(/^session:/, ''); }
function hlSessInfo(memberId, sessionKey) {
  const t = HL.topic, member = hlMember(memberId), name = member ? member.name : memberId;
  const p = t && t.participants ? t.participants.find(function (x) { return x.memberId === memberId; }) : null;
  const sessionId = hlSessId(sessionKey);
  const session = p && p.sessions ? p.sessions.find(function (s) { return (s.sessionId == null ? null : s.sessionId) === sessionId; }) : null;
  let number = null;
  if (p && sessionId != null) {
    const numbered = p.sessions.filter(function (s) { return s.sessionId != null; }).sort(function (a, b) {
      return ((a.firstAt ?? Infinity) - (b.firstAt ?? Infinity)) || a.sessionId.localeCompare(b.sessionId);
    });
    number = numbered.findIndex(function (s) { return s.sessionId === sessionId; }) + 1;
  }
  const label = session ? hlSessionTitle(session, number || null) : tc('hl.run.sessUnknown');
  let from = session ? session.firstAt : null;
  if (from == null && t) {
    const all = Object.assign({}, t.turns, t.runTurns, t.traceTurns);
    Object.values(all).forEach(function (turn) { if (!turn || (turn.sessionId || null) !== sessionId) return; if (from == null || turn.startedAt < from) from = turn.startedAt; });
  }
  const date = from == null || !hlMsgTime(from) ? '' : hlMsgTime(from) + ':' + String(new Date(from).getSeconds()).padStart(2, '0');
  return { memberId: memberId, sessionId: sessionId, name: name, label: label, date: date, title: [name, label, date].filter(Boolean).join(' · ') || tc('hl.pdl.s202') };
}
function hlSessModel(key) {
  const t = HL.topic, p = hlSessParts(key), info = hlSessInfo(p.memberId, p.sessionKey);
  const pick = hlTrajPickOf()[key] || '', target = (HU.trajTarget && HU.trajTarget[key]) || '';
  if (!t) return { trajMid: key, traj: [], trajFocus: info.title, trajNone: true, trajDetail: { none: true, kv: [], go: '' }, trajEmpty: tc('hl.chat.trajEmpty') };
  const participant = t.participants ? t.participants.find(function (x) { return x.memberId === p.memberId; }) : null;
  const traj = hlTrajectory(hlChatAllEntries(t).all, { memberId: p.memberId }, '', pick, info.sessionId, target, participant ? participant.sessionId : null, hlTrajBackOf()[key] || '');
  if (pick && traj.detail.none) hlTrajPickOf()[key] = '';
  // Keep the selection while the selected turn is still known; its steps may not have arrived yet.
  if (target && !traj.groups.some(function (g) { return g.id === target; }) && !hlTurnRecords(t)[target]) HU.trajTarget[key] = '';
  const earlier = hlTraceMore(t, key);
  return { trajMid: key, traj: traj.groups, trajFocus: info.title, trajNone: traj.none, trajDetail: traj.detail, trajEmpty: tc('hl.chat.trajEmpty'),
    trajEarlier: earlier.more, trajEarlierBusy: earlier.busy };
}
/* The combined projection for tests and tools: a session tab, or the legacy per-turn view. */
VM.hlTraj = function () {
  const k = HU.trajFocus || '';
  return k.indexOf('sess:') === 0 ? hlSessModel(k) : hlTrajModel(k);
};
function hlSessionOfTurn(t, mid, turn) {
  const message = t.messages.find(function (m) { return m.id === mid; });
  const memberId = turn && turn.memberId || message && message.from && message.from.id;
  if (!memberId) return null;
  const p = t.participants ? t.participants.find(function (x) { return x.memberId === memberId; }) : null;
  let sessionId = turn && turn.sessionId != null ? turn.sessionId : null;
  if (sessionId == null && (turn?.endedAt == null) && p?.sessionId) sessionId = p.sessionId;
  return { memberId: memberId, sessionKey: hlRunSessionKey(sessionId) };
}
function hlTrajForgetMid(mid) {
  const of = hlTrajPickOf(), tg = HU.trajTarget || {}, ids = new Set([mid]);
  for (const turn of Object.values(hlTurnRecords(HL.topic))) if (turn.replyId === mid) ids.add(hlTurnId(turn));
  Object.keys(of).forEach(function (k) { if (ids.has(String(of[k]).split(':')[0])) of[k] = ''; });
  Object.keys(tg).forEach(function (k) { if (ids.has(tg[k])) tg[k] = ''; });
  if (HU.trajFocus === mid) { HU.trajFocus = ''; HU.trajPick = ''; }
  else if (HU.trajFocus) HU.trajPick = of[HU.trajFocus] || '';
}
function hlTrajRetarget(from, to) {
  const of = hlTrajPickOf(), tg = HU.trajTarget || {};
  if (!from || !to || from === to) return;
  Object.keys(of).forEach(function (k) { if (String(of[k]).indexOf(from + ':') === 0) of[k] = to + String(of[k]).slice(from.length); });
  Object.keys(tg).forEach(function (k) { if (tg[k] === from) tg[k] = to; });
  if (HU.trajFocus === from) HU.trajFocus = to;
  if (HU.trajFocus) HU.trajPick = of[HU.trajFocus] || '';
}
/* The execution view itself opens the session and the record: no session tab is made. If it is not on screen
   (a message points at a turn), show it in the main window when it is already there, otherwise in the workbench. */
function hlRunShow() {
  if (!HL.topic) return;
  if (hlViewOpen(HL_EXECUTION.id)) return;
  ENGINE_PARTS.openTab('panel', HL_EXECUTION.id);
}
A.hlRunSessionOpen = function (d) {
  if (!d || !d.m || !d.s) return;
  const key = hlSessKey(d.m, d.s);
  HU.runSessionKey = key; HU.runSessionTopic = HL.topic.id;
  HU.trajFocus = key; HU.trajPick = '';
  if (HU.trajTarget) HU.trajTarget[key] = '';
  hlTrajPickOf()[key] = '';
  hlTraceRead(HL.topic, key);
  hlRunShow();
  render(true);
};
A.hlRunSessionClose = function () {
  const key = HU.runSessionKey;
  HU.runSessionKey = ''; HU.runSessionTopic = '';
  if (HU.trajFocus === key) { HU.trajFocus = ''; HU.trajPick = ''; }
  render(true);
};
A.hlRunTurnOpen = async function (d) {
  const t = HL.topic, mid = d && d.mid;
  if (!t || !mid) return;
  const message = t.messages.find(function (m) { return m.id === mid; });
  const live = t.live[mid], records = hlTurnRecords(t);
  const tid = d.turnId || hlTurnId(live) || message?.turnId
    || hlTurnId(Object.values(records).find(function (turn) { return turn.replyId === mid; })) || mid;
  const turn = records[tid] || (hlTurnId(live) === tid ? live : null);
  // The message page can reach further back than both the recent turns and the session's last 50.
  if (d.turnId && !d.s && !live && !turn?.trace && !t.turns[tid]) return hlOpenTurnAddress(t, encodeURIComponent(tid));
  const s = d.m && d.s ? { memberId: d.m, sessionKey: d.s } : hlSessionOfTurn(t, mid, turn);
  if (!s) return;
  const key = hlSessKey(s.memberId, s.sessionKey);
  HU.runSessionKey = key; HU.runSessionTopic = t.id;
  HU.trajFocus = key; HU.trajPick = '';
  (HU.trajTarget || (HU.trajTarget = {}))[key] = tid;
  hlTrajPickOf()[key] = '';
  hlTrajBackOf()[key] = '';
  const trace = hlTraceRead(t, key);
  hlRunShow();
  const selected = function () { return HL.topic === t && HU.runSessionKey === key && (HU.trajTarget || {})[key] === tid; };
  const needsReply = function () {
    const record = hlTurnRecords(t)[tid];
    // A turn with an anchor has no reply row to page back to.
    return t.more && !record?.trace && !record?.reply && record?.anchor === undefined && !HL_DELETED.has(mid) && !t.live[mid]
      && !t.messages.some(function (m) { return m.id === mid; });
  };
  try {
    while (selected() && needsReply()) await hlEarlier(t);
  } catch (e) {
    if (selected()) hlFail(e);
    return;
  }
  if (!selected()) return;
  render(true);
  // Session steps can move the heading past the initial page. Locate once, after that paint.
  await trace;
  if (!selected()) return;
  if (d.step) { A.hlTrajPick({ mid: key, k: tid + ':' + d.step }); return; }
  requestAnimationFrame(function () {
    if (selected()) locateNode('list-current', 'hl-traj', { at: 'start', ring: false });
  });
};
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
/* A tree row is keyed by its path from the top (ids joined by "/"; an archived topic sits directly under the archive node).
   Open state is kept per path: collapsing a row forgets every path beneath it, and a moved branch has new paths that
   were never opened. No topic metadata is needed to apply either rule. */
function hlTreeKey(parentKey, id) { return parentKey ? parentKey + '/' + id : id; }
function hlTreeId(key) { return key.slice(key.lastIndexOf('/') + 1); }
function hlTopicKey(id) {
  const ids = hlTopicPath(id).map(function (t) { return t.id; });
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
  return { q: HU.topicQ, filtering: hlTopicFiltering(), locateDisabled: !hlCurrentNavTopic() };
};
HU.navCollapsed = store.get('navCollapsed', null);
/* Only the desktop column has a collapse preference. The drawer lives in S.navOpen. */
function hlNavCanHide() { return !DRAWER_MEDIA.matches && (S.route === 'chat' || S.route === 'home'); }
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
  return HL_NAV.total <= 1 && !HL_NAV.archiveCount && !HL.trash.length;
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
  const pluginDots = typeof hlTopicIndicatorDots === 'function' ? hlTopicIndicatorDots(own) : [];
  const unreadCount = own.unread || 0;
  const archived = t.archivedAt != null;
  /* Flat results show the whole path. A branch row already has its ancestors on screen. */
  const above = !isTree || archived ? path.slice(0, -1).map(function (id) { return HL_TOPIC_LABEL.title(id); }).filter(Boolean).join(' › ') : '';
  key ??= t.id;
  const item = { id: t.id, path: key, name: t.title, title: t.title, editKey: (isTree ? 'topic:' : 'topic-hit:') + t.id, sub: above || (archived ? tc('hl.nav.root') : ''), dir: hlNavChild(t.id),
    selectAct: 'hlTopic', runners: runners, pluginDots: pluginDots, archived: archived, canArchive: t.archivedAt === null, on: on,
    pinned: !archived && !!t.pinned, pinLabel: t.pinned ? tc('hl.nav.unpin') : tc('hl.nav.pin'), reminder: own.cards ? tc('hl.nav.hasCards') : '',
    unreadCount: unreadCount, mentionHandle: own.mentions ? '@' + HL.owner.handle : '',
    unreadTip: unreadCount ? tc('hl.nav.unreadTip', unreadCount) : '', draft: !on && !!own.drafts, time: t.lastActiveAt };
  if (isTree && item.dir && !treeFoldIsOpen('hl-tree', key)) {
    item.collapsedTip = hlCollapsedTopicTip(HL_NAV.state.totals(path, 'tree', true), tc('hl.nav.subtopic'), path, false);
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
  const filtering = hlTopicFiltering(), page = HL_NAV.pages.get('');
  const showTree = !filtering && !!(HL_NAV.archiveCount || page?.next || page?.failed ||
    page?.ids.some(hlTopic) || hlNavSelectedExtras().has(''));
  const search = HL_NAV.search;
  const items = filtering && search?.key === hlNavSearchKey() ? search.ids.map(hlTopic).filter(Boolean).map(function (t) { return hlNavTopicRow(t, false); }) : [];
  return { filtering: filtering, hits: items.length ? [{ key: 'hits', title: '', items: items }] : [],
    searchLoading: filtering && !!search?.loading, searchMore: filtering && !!search?.next,
    noHits: filtering && !!search && !search.loading && !search.failed && !items.length, tree: hlNavTreeBranch,
    showTree: showTree, empty: HL.ready && !HL_NAV.total };
};
INPUTS.hlTopicQ = function (e) { HU.topicQ = e.target.value; hlNavSearch(); render(true); };
/* A floor holds together under its head. A long one keeps its head and its newest replies in view; the replies
   between them are a run of omitted replies. A reply that waits for the person (unread, a pending card, a turn still
   working) is never hidden. How long is long and how many stay are settings.
   Folding is decided by what was there when the topic was opened (t.foldSeq): a reply that comes while the person
   is looking only adds to the floor, and never folds away what they were reading. */
const HL_FLOOR_EXPAND_STEP = 10;
function hlFloorFoldAt() { return hlConfigField('settings', 'chat.floorFoldAt')?.value ?? 3; }
function hlFloorTail() { return hlConfigField('settings', 'chat.floorTail')?.value ?? 2; }
function hlFloorFresh(t, x) { return !!x.turn || (x.m.seq != null && t.foldSeq != null && x.m.seq > t.foldSeq); }
function hlFloorLiveTriggers(replies) {
  const ids = new Set();
  for (const x of replies) {
    if (!x.turn) continue;
    const replyTo = x.turn.replyTo || x.m.replyTo;
    if (replyTo) ids.add(replyTo);
    for (const id of (x.turn.read || [])) ids.add(id);
  }
  return ids;
}
function hlFloorTailIndices(replies) {
  const keep = new Set();
  let left = hlFloorTail();
  for (let i = replies.length - 1; i >= 0 && left > 0; i--) {
    if (replies[i].turn) continue;
    keep.add(i);
    left--;
  }
  return keep;
}
function hlFloorNeedsOwner(t, x) {
  if (t.unread.some(function (u) { return u.messageId === x.m.id && u.memberId === HL.owner.id; })) return true;
  return typeof hlPartNeedsOwner === 'function' && hlPartNeedsOwner(x.m);
}
function hlFloorMustShow(t, x, liveTriggers) {
  return !!x.turn || hlFloorNeedsOwner(t, x) || !!(liveTriggers && liveTriggers.has(x.m.id));
}
function hlFloorCanFold(t, replies) {
  const tail = hlFloorTailIndices(replies), triggers = hlFloorLiveTriggers(replies);
  for (let i = 0; i < replies.length; i++) {
    if (!tail.has(i) && !hlFloorMustShow(t, replies[i], triggers)) return true;
  }
  return false;
}
/* Folded unless the person opened it, or closed it themselves; by default only what was already long on opening. */
function hlFloorFolded(t, mid, replies) {
  if (t.openFloors.has(mid)) return false;
  if (t.closedFloors?.has(mid)) return hlFloorCanFold(t, replies);
  return hlFloorCanFold(t, replies) && replies.filter(function (x) { return !hlFloorFresh(t, x); }).length >= hlFloorFoldAt();
}
function hlFloorBaseKeepSet(t, mid, replies) {
  const keep = hlFloorTailIndices(replies);
  const triggers = hlFloorLiveTriggers(replies);
  const manual = t.closedFloors?.has(mid);
  replies.forEach(function (x, i) {
    if (hlFloorMustShow(t, x, triggers) || (!manual && hlFloorFresh(t, x))) keep.add(i);
  });
  return keep;
}
function hlFloorKeepSet(t, mid, replies) {
  const keep = hlFloorBaseKeepSet(t, mid, replies);
  const revealed = t.revealedFloors?.get(mid);
  if (revealed?.size) replies.forEach(function (x, i) { if (revealed.has(x.m.id)) keep.add(i); });
  return keep;
}
function hlFloorHasExtraReveal(t, mid, replies) {
  const revealed = t.revealedFloors?.get(mid);
  if (!revealed?.size) return false;
  const base = hlFloorBaseKeepSet(t, mid, replies);
  return replies.some(function (x, i) { return !base.has(i) && revealed.has(x.m.id); });
}
function hlFloorOmit(mid, count, run, start, end) {
  return { kind: 'floor', mid: 'floor:omit:' + mid + ':' + run,
    // Earlier replies open above; what the person is reading below stays where it is.
    floorSummary: { toggle: { act: 'hlFloorExpandRun', args: { mid: mid, start: start, end: end }, anchor: 'next', text: tc('hl.chat.floorOmit', count) } } };
}
/* A floor drawn open shows every reply. Folded, it says what it leaves out and keeps the newest saved ones — and anything
   that is waiting for the person, still working, triggering a live reply, or revealed in this visit — before and after each omitted run. */
function hlFloorPlanEntries(t, mid, replies, filtering, open) {
  if (open || filtering) return replies.map(function (x) { return { kind: 'msg', mid: x.m.id, x: x }; });
  const keep = hlFloorKeepSet(t, mid, replies), out = [];
  if (!keep.size) return out;
  let hidden = 0, runStart = 0, run = 0;
  replies.forEach(function (x, i) {
    if (!keep.has(i)) { if (!hidden) runStart = i; hidden++; return; }
    if (hidden) { out.push({ kind: 'omit', mid: 'floor:omit:' + mid + ':' + run, floorMid: mid, count: hidden, start: runStart, end: i, run: run++ }); hidden = 0; }
    out.push({ kind: 'msg', mid: x.m.id, x: x });
  });
  if (hidden) out.push({ kind: 'omit', mid: 'floor:omit:' + mid + ':' + run, floorMid: mid, count: hidden, start: runStart, end: replies.length, run: run });
  return out;
}
/* A retry borrows its predecessor's place on the same line or floor. The channel itself keeps its order. */
function hlRetryOrder(all, byId) {
  const retries = new Map(), moved = new Set(), ordered = [];
  for (const x of all) {
    const previous = byId.get(x.m.retryOf);
    if (!previous || (previous.m.thread || '') !== (x.m.thread || '')) continue;
    previous.retried = true;
    retries.set(previous.m.id, x);
    moved.add(x.m.id);
  }
  for (const x of all) {
    if (moved.has(x.m.id)) continue;
    for (let next = x; next; next = retries.get(next.m.id)) ordered.push(next);
  }
  return ordered;
}
/* Inside a floor, saved replies keep seq order while unsaved live replies follow the same activity tuple.
   Retry chains stay glued behind their predecessor in the same floor. */
function hlReplyActivity(t, x) {
  if (x.m.seq != null) return { seq: x.m.seq, liveAt: 0, rank: 0 };
  if (x.turn) return hlLiveActivity(t, x.turn);
  return { seq: Infinity, liveAt: x.m.createdAt ?? 0, rank: 0 };
}
function hlOrderFloorReplies(t, replies) {
  if (replies.length < 2) return replies;
  const sorted = replies.map(function (x, index) { return { x: x, activity: hlReplyActivity(t, x), index: index }; })
    .sort(function (a, b) { return hlCompareActivity(a.activity, b.activity) || (a.index - b.index); })
    .map(function (item) { return item.x; });
  return hlRetryOrder(sorted, new Map(sorted.map(function (x) { return [x.m.id, x]; })));
}
/* A floor moves when a saved reply gets a sequence number, or when a running turn starts or refreshes past its activity window. */
function hlEntryActivity(x, replies, t) {
  let best = null;
  const take = function (candidate) {
    if (!best || hlCompareActivity(candidate, best) > 0) best = candidate;
  };
  const inspect = function (entry) {
    if (entry.m.seq != null) take({ seq: entry.m.seq, liveAt: 0, rank: 0 });
    if (entry.turn) take(hlLiveActivity(t, entry.turn));
  };
  inspect(x);
  if (replies) for (const reply of replies) inspect(reply);
  if (best) return best;
  if (replies || (x.m.thread && x.m.thread !== x.m.id)) return { seq: 0, liveAt: 0, rank: 0 };
  return { seq: Infinity, liveAt: x.m.createdAt ?? 0, rank: 0 };
}
/* Structural stream plan without computing per-row Markdown/HTML (hlItem runs lazily only for dirty rows).
   Floors stay under their heads and sort by their latest saved message; timeline mode renders messages flat by seq. */
function hlChatStreamPlan(t, all, live, archived, filtering) {
  const byId = new Map(all.map(function (x) { return [x.m.id, x]; })), floors = new Map();
  const savedById = new Map(t.messages.map(function (m) { return [m.id, m]; }));
  const ordered = hlRetryOrder(all, byId);
  const mode = t.chatView || 'floors';
  /* A message read by a reply on another floor: it has no floor of its own, so the reply says where it was answered. */
  const answered = new Set(), liveReaders = new Map(), working = new Map();
  for (const x of all) {
    const m = x.m;
    if (m.from.kind !== 'member' || m.from.id === 'owner') continue;
    if (m.replyTo) answered.add(m.replyTo);
    if (m.thread && m.thread !== m.id) answered.add(m.thread);
    if (x.turn) for (const id of x.turn.read || []) liveReaders.set(id, x);
  }
  /* The cross-floor label needs the loaded reply and its thread. The avatar needs only its ID. */
  const viaReader = function (m) {
    if (answered.has(m.id)) return null;
    let reader = liveReaders.get(m.id);
    if (!reader && m.readBy) for (const receipt of Object.values(m.readBy)) {
      const x = byId.get(receipt.replyId);
      if (x && x.m.from.id !== 'owner' && (!reader || x.m.seq > reader.m.seq)) reader = x;
    }
    return reader?.m.thread && reader.m.thread !== m.id ? reader : null;
  };
  for (const turn of live) for (const mid of turn.unclaimed || []) {
    if (!working.has(mid)) working.set(mid, new Map());
    working.get(mid).set(turn.memberId, turn.messageId);
  }
  const entries = [], byMid = new Map(), keys = [];
  const pushEntry = function (e) { entries.push(e); byMid.set(e.mid, e); keys.push(e.mid); };
  const canCompose = hlTopicViewSpec(t.id)?.composer !== false;
  /* A message others reply under heads a floor, and a floor can become a subtopic. */
  const heads = new Set();
  for (const x of ordered) if (x.m.thread && x.m.thread !== x.m.id) heads.add(x.m.thread);
  if (mode === 'timeline') {
    let mainLast = null;
    for (const x of ordered) {
      x.inFloor = false;
      x.adjacent = mainLast === x.m.replyTo;
      mainLast = x.m.id;
      pushEntry({ kind: 'msg', mid: x.m.id, x: x, viaReader: viaReader(x.m), head: heads.has(x.m.id) });
    }
    return { topic: t, all: all, live: live, archived: archived, canCompose: canCompose, byId: byId, savedById: savedById, working: working, entries: entries, byMid: byMid, keys: keys };
  }
  for (const x of ordered) {
    const m = x.m;
    x.inFloor = m.thread !== m.id && (byId.has(m.thread) || m.threadDeleted);
    if (!x.inFloor) continue;
    if (!floors.has(m.thread)) floors.set(m.thread, []);
    floors.get(m.thread).push(x);
  }
  floors.forEach(function (list, mid) { floors.set(mid, hlOrderFloorReplies(t, list)); });
  const units = [];
  for (const x of ordered) {
    const mid = x.inFloor ? x.m.thread : x.m.id, replies = floors.get(mid);
    if (x.inFloor && (byId.has(mid) || replies[0] !== x)) continue;
    const activity = hlEntryActivity(x, replies, t);
    units.push({ x: x, mid: mid, replies: replies, activity: activity, index: units.length });
  }
  units.sort(function (a, b) { return hlCompareActivity(a.activity, b.activity) || (a.index - b.index); });
  /* The message drawn just before each one in rendered order: a quote is a jump only when it is not that neighbour. */
  let mainLast = null;
  for (const u of units) {
    if (!u.x.inFloor) u.x.adjacent = mainLast === u.x.m.replyTo;
    let floorLast = u.x.inFloor ? u.mid : u.x.m.id;
    if (u.replies) {
      for (const r of u.replies) {
        r.adjacent = floorLast === r.m.replyTo;
        floorLast = r.m.id;
      }
    }
    mainLast = floorLast;
  }
  for (const u of units) {
    const x = u.x, mid = u.mid, replies = u.replies;
    const entry = x.inFloor
      ? { kind: 'deleted-head', mid: 'deleted-head:' + mid, floorMid: mid }
      : { kind: 'msg', mid: mid, x: x, viaReader: viaReader(x.m), head: heads.has(mid) };
    pushEntry(entry);
    if (!replies) continue;
    const long = hlFloorCanFold(t, replies), open = filtering || !long || !hlFloorFolded(t, mid, replies);
    // A page's first row tells how much earlier history is visible. Account for a pinned head and overlapping jumps.
    let prior = 0, missing = 0;
    const gaps = new Map();
    for (const r of replies) {
      if (r.m.seq == null) continue;
      const pinned = !x.inFloor && x.m.seq < r.m.seq ? 1 : 0;
      const gap = (r.m.floorEarlier || 0) - pinned - prior;
      if (gap > 0) {
        gaps.set(r.m.id, gap);
        missing += gap;
        prior += gap;
      }
      prior++;
    }
    const count = tc('hl.chat.replyCount', replies.length + missing);
    const headOpen = open || hlFloorHasExtraReveal(t, mid, replies);
    if (x.inFloor) {
      entry.floorSummary = {
        text: tc('hl.chat.deletedFloor'),
        toggle: long && !filtering ? { act: 'hlFloorToggle', args: { mid: mid }, open: headOpen,
          text: tc(headOpen ? 'hl.chat.floorCollapse' : 'hl.chat.floorExpand', count) } : null
      };
    } else {
      const alert = replies.some(function (reply) { return hlFloorNeedsOwner(t, reply); });
      if (long || alert) entry.floor = { label: tc(headOpen ? 'hl.chat.floorCollapse' : 'hl.chat.floorExpand', count), open: headOpen, toggle: long && !filtering, alert: alert };
    }
    for (const replyEntry of hlFloorPlanEntries(t, mid, replies, filtering, open)) {
      const gap = gaps.get(replyEntry.mid);
      if (gap && open && !filtering) pushEntry({ kind: 'earlier', mid: 'floor:earlier:' + replyEntry.mid,
        floorMid: mid, anchor: replyEntry.mid, before: replyEntry.x.m.seq, count: gap });
      pushEntry(replyEntry);
    }
  }
  return { topic: t, all: all, live: live, archived: archived, canCompose: canCompose, byId: byId, savedById: savedById, working: working, entries: entries, byMid: byMid, keys: keys };
}
function hlStreamBuildEntry(plan, entry) {
  if (entry.kind === 'earlier') return { kind: 'floor', mid: entry.mid, floorSummary: { toggle: {
    act: 'hlFloorEarlier', args: { mid: entry.floorMid, anchor: entry.anchor, before: entry.before },
    text: tc('hl.chat.loadEarlier') + ' · ' + tc('hl.chat.replyCount', entry.count)
  } } };
  if (entry.kind === 'omit') return hlFloorOmit(entry.floorMid, entry.count, entry.run, entry.start, entry.end);
  if (entry.kind === 'deleted-head') {
    const out = { kind: 'floor', mid: entry.mid };
    if (entry.floorSummary) out.floorSummary = entry.floorSummary;
    return out;
  }
  const item = hlItem(entry.x, plan.working.get(entry.mid), plan.archived, entry.x.adjacent, plan.savedById);
  if (!item.via && entry.viaReader) {
    const reader = entry.viaReader;
    const head = plan.byId.get(reader.m.thread)?.m;
    const excerpt = head ? hlLine(head.gist || head.content, 16) : tc('hl.chat.newsDeletedFloor');
    const who = hlIdentity(reader.m.from.id)?.name || reader.m.from.id;
    item.via = {
      icon: 'relayOut',
      dir: 'floor',
      title: excerpt,
      sub: '· ' + (reader.turn ? tc('hl.chat.unifiedSubRunning', who) : who),
      act: 'msgJump',
      args: { mid: reader.m.id },
      tip: tc(reader.turn ? 'hl.chat.unifiedRunning' : 'hl.chat.unifiedDone', who, excerpt)
    };
  }
  if (entry.floor) item.floor = entry.floor;
  if (entry.head && item.actx) item.actx.canPromote = !plan.archived && plan.canCompose;
  if (plan.topic.selection && hlSelectableMessage(plan.topic, entry.x.m)) {
    item.picking = true;
    item.picked = plan.topic.selection.ids.has(entry.mid);
  }
  return item;
}
/* Floors stay under their heads. A deleted head is drawn where its first visible reply would be. */
function hlChatItems(t, all, live, name, archived, filtering) {
  const plan = hlChatStreamPlan(t, all, live, archived, filtering);
  return plan.entries.map(function (entry) { return hlStreamBuildEntry(plan, entry); });
}
let HL_OBJ_SEQ = 0;
const HL_OBJ_IDS = new WeakMap();
function hlObjId(o) {
  if (!o || typeof o !== 'object') return 0;
  let id = HL_OBJ_IDS.get(o);
  if (!id) { id = ++HL_OBJ_SEQ; HL_OBJ_IDS.set(o, id); }
  return id;
}
let HL_STREAM_PLAN = null, HL_STREAM_USE_PLAN = null, HL_STREAM_FP_TOPIC = null;
const HL_STREAM_FP = new Map();
function hlStreamEntryFp(t, plan, entry, unreadByMid, working, liveByTurnId) {
  if (entry.kind === 'earlier') return 'earlier|' + S.lang + '|' + entry.count + '|' + entry.before;
  if (entry.kind === 'omit') return 'om|' + S.lang + '|' + entry.count + '|' + entry.floorMid + '|' + entry.start + '|' + entry.end;
  if (entry.kind === 'deleted-head') {
    const tg = entry.floorSummary?.toggle;
    return 'dh|' + S.lang + '|' + (tg ? tg.open + '|' + tg.text : '');
  }
  const x = entry.x, m = x.m, live = x.turn;
  const turn = live || t.turns[m.turnId || m.id];
  const waitingFor = live ? '' : (unreadByMid.get(m.id) || '');
  const active = working.get(m.id);
  const qMsg = m.replyTo ? plan.savedById.get(m.replyTo) : null;
  const readIds = (live ? live.read : m.read) || [];
  const recvSig = m.from.kind === 'member' && m.from.id !== 'owner' && readIds.length
    ? readIds.map(function (id) { const q = plan.savedById.get(id); return q ? hlObjId(q) + ':' + (q.content?.length || 0) : ''; }).join(',') : '';
  const queued = t.queuedRetries?.[m.id];
  const waitingOnMid = queued?.waitingOnTurnId ? (liveByTurnId.get(queued.waitingOnTurnId) || '') : '';
  const retryRead = x.retried ? t.retryPartsReads?.get(m) : null;
  const inputRead = x.retried ? t.turnInputs?.get(hlTurnId(turn)) : null;
  const retrySig = x.retried ? [t.expandedRetries.has(m.id), hlObjId(retryRead), !!retryRead?.failed, hlObjId(inputRead), inputRead?.text?.length || 0, !!inputRead?.failed].join('|') : '';
  const floorSig = entry.floor ? [entry.floor.open, entry.floor.toggle, entry.floor.alert, entry.floor.label].join('|') : '';
  const viaSig = entry.viaReader ? [hlObjId(entry.viaReader.m), !!entry.viaReader.turn, entry.viaReader.m.thread || '', hlObjId(plan.byId.get(entry.viaReader.m.thread)?.m)].join('|') : '';
  const liveSig = live ? [hlObjId(live), live.model || '', live.priorParts || 0, (live.read || []).join(','), live.parts.map(function (p) {
    return p.type + ':' + (p.text?.length || 0) + ':' + (p.status || '') + ':' + (p.rev || '') + ':' + (p.state || '');
  }).join(';')].join('|') : '';
  return [
    t.id, plan.archived, plan.canCompose, S.lang, HL_MEMBERS_VER, HL_OWNER_VER,
    hlObjId(m), m.status || '', m.turnId || '', !!m.replyToDeleted, !!m.threadDeleted,
    typeof hlMsgPluginVer === 'function' ? hlMsgPluginVer(t.id, m.id) : 0,
    m.content?.length || 0, m.parts?.length || 0, m.note || '', m.terminal?.status || '', m.terminal?.reason || '',
    m.model || '', m.modelMismatch || '',
    hlObjId(turn), turn?.endedAt || 0, turn?.model || '', turn?.modelMismatch || '', turn?.usage?.outputTokens || 0,
    !!x.inFloor, !!x.adjacent, !!x.retried, hlObjId(queued), waitingOnMid,
    waitingFor, hlObjId(m.readBy), active ? Array.from(active).join() : '', hlObjId(qMsg), qMsg?.content?.length || 0, recvSig, retrySig, floorSig, viaSig, liveSig, !!entry.head,
    !!t.selection, t.selection?.ids.has(m.id)
  ].join('\u0001');
}
function hlStreamBuildPlan(t) {
  const topic = hlTopic(t.id);
  const archived = !!(topic && topic.archivedAt != null);
  const { live, all } = hlChatAllEntries(t);
  return hlChatStreamPlan(t, all, live, archived, false);
}
function hlStreamSync(t) {
  if (!t || !hlTopic(t.id)) {
    HL_STREAM_PLAN = null;
    HL_STREAM_USE_PLAN = null;
    if (HL_STREAM_FP.size) { HL_STREAM_FP.clear(); HL_STREAM_FP_TOPIC = null; }
    return;
  }
  const plan = HL_STREAM_PLAN = HL_STREAM_USE_PLAN = hlStreamBuildPlan(t);
  if (HL_STREAM_FP_TOPIC !== t.id) {
    HL_STREAM_FP.clear();
    HL_STREAM_FP_TOPIC = t.id;
  }
  const unreadByMid = new Map();
  for (const u of (t.unread || [])) {
    const prev = unreadByMid.get(u.messageId);
    const tok = u.memberId + ':' + (u.deferred ? 1 : 0);
    unreadByMid.set(u.messageId, prev ? prev + ',' + tok : tok);
  }
  const liveByTurnId = new Map();
  for (const lt of plan.live) liveByTurnId.set(lt.turnId, lt.messageId);
  const seen = new Set();
  for (const entry of plan.entries) {
    seen.add(entry.mid);
    const fp = hlStreamEntryFp(t, plan, entry, unreadByMid, plan.working, liveByTurnId);
    if (HL_STREAM_FP.get(entry.mid) !== fp) {
      HL_STREAM_FP.set(entry.mid, fp);
      HL_STREAM_ROW.touch(entry.mid);
    }
  }
  for (const mid of Array.from(HL_STREAM_FP.keys())) {
    if (!seen.has(mid)) { HL_STREAM_FP.delete(mid); HL_STREAM_ROW.touch(mid); }
  }
}
function hlStreamPlanCurrent(t, fresh) {
  if (!fresh && HL_STREAM_USE_PLAN && HL_STREAM_USE_PLAN.topic === t) return HL_STREAM_USE_PLAN;
  return hlStreamBuildPlan(t);
}
function hlStreamReadItem(topicId, mid) {
  HL_STREAM_ROW.get(mid);
  const t = HL.topic;
  if (!t || t.id !== topicId) return null;
  const fresh = typeof VM_REDO !== 'undefined' && VM_REDO;
  const plan = hlStreamPlanCurrent(t, fresh);
  const entry = plan.byMid.get(mid);
  return entry ? hlStreamBuildEntry(plan, entry) : null;
}
beforeRender(function () {
  if (HL_STREAM_FAST && !HL_STREAM_DIRTY && HL.topic && HL_STREAM_PLAN && HL_STREAM_PLAN.topic === HL.topic) {
    HL_STREAM_FAST = false;
    HL_STREAM_USE_PLAN = HL_STREAM_PLAN;
    return;
  }
  HL_STREAM_FAST = false;
  HL_STREAM_DIRTY = false;
  hlStreamSync(HL.topic);
});
onRender(function () { HL_STREAM_USE_PLAN = null; });
function hlFloorReplies(t, mid) {
  const { all } = hlChatAllEntries(t);
  const byId = new Map(all.map(function (x) { return [x.m.id, x]; }));
  return hlOrderFloorReplies(t, all.filter(function (x) {
    const m = x.m;
    return m.thread === mid && m.thread !== m.id && (byId.has(mid) || m.threadDeleted);
  }));
}
function hlSetFloorOpen(t, mid, open) {
  t.revealedFloors?.delete(mid);
  if (open) { t.openFloors.add(mid); t.closedFloors?.delete(mid); }
  else { t.openFloors.delete(mid); t.closedFloors?.add(mid); }
}
function hlRevealFloorIndices(t, mid, replies, indices) {
  t.revealedFloors ??= new Map();
  let set = t.revealedFloors.get(mid);
  if (!set) { set = new Set(); t.revealedFloors.set(mid, set); }
  for (const i of indices) if (replies[i]) set.add(replies[i].m.id);
  if (hlFloorKeepSet(t, mid, replies).size >= replies.length) {
    t.openFloors.add(mid);
    t.revealedFloors.delete(mid);
    t.closedFloors?.delete(mid);
  }
}
function hlRevealFloorWindow(t, mid, targetMid) {
  const replies = hlFloorReplies(t, mid);
  const idx = replies.findIndex(function (x) { return x.m.id === targetMid; });
  if (idx < 0) return hlSetFloorOpen(t, mid, true);
  if (!hlFloorFolded(t, mid, replies)) return;
  const count = Math.max(1, hlFloorTail()), indices = [];
  for (let i = idx; i < Math.min(replies.length, idx + count); i++) indices.push(i);
  for (let cur = targetMid; ;) {
    const nextIdx = replies.findIndex(function (x) { return x.m.retryOf === cur; });
    if (nextIdx < 0) break;
    indices.push(nextIdx);
    cur = replies[nextIdx].m.id;
  }
  hlRevealFloorIndices(t, mid, replies, indices);
}
A.hlFloorEarlier = async function (d) {
  const t = HL.topic;
  if (!t || (t.chatView || 'floors') !== 'floors') return;
  const pending = t.floorPaging ??= new Set();
  if (pending.has(d.anchor)) return;
  pending.add(d.anchor);
  try {
    const page = await hlFetch('GET', '/api/topics/' + t.id + '/messages?thread=' + encodeURIComponent(d.anchor) +
      '&before=' + d.before + '&limit=20&summary=true');
    if (HL.topic !== t || (t.chatView || 'floors') !== 'floors') return;
    hlMergeMessageRange(t, page, t.before ?? 1);
    hlSetFloorOpen(t, d.mid, true);
    render(true);
  } finally { pending.delete(d.anchor); }
};
A.hlFloorToggle = function (d) {
  const t = HL.topic, mid = d.mid;
  const replies = hlFloorReplies(t, mid);
  if (!hlFloorCanFold(t, replies)) return;
  const folded = hlFloorFolded(t, mid, replies);
  if (!folded || hlFloorHasExtraReveal(t, mid, replies)) {
    hlSetFloorOpen(t, mid, false);
  } else {
    const keep = hlFloorKeepSet(t, mid, replies), hidden = [];
    for (let i = 0; i < replies.length; i++) if (!keep.has(i)) hidden.push(i);
    hlRevealFloorIndices(t, mid, replies, hidden.slice(-HL_FLOOR_EXPAND_STEP));
  }
  hlStreamMarkDirty();
  render(true);
};
A.hlFloorExpandRun = function (d) {
  const t = HL.topic, mid = d.mid;
  const replies = hlFloorReplies(t, mid);
  if (!hlFloorFolded(t, mid, replies)) return;
  const start = Math.max(0, Number(d.start) || 0), end = Math.min(replies.length, Number(d.end) || replies.length);
  if (start >= end) return;
  const keep = hlFloorKeepSet(t, mid, replies), hidden = [];
  for (let i = start; i < end; i++) if (!keep.has(i)) hidden.push(i);
  if (!hidden.length) return;
  const slice = hidden.length <= HL_FLOOR_EXPAND_STEP ? hidden
    : start === 0 ? hidden.slice(-HL_FLOOR_EXPAND_STEP) : hidden.slice(0, HL_FLOOR_EXPAND_STEP);
  hlRevealFloorIndices(t, mid, replies, slice);
  hlStreamMarkDirty();
  render(true);
};
/* A floor with something for the person says so; jump directly to the first item waiting for them without exploding long floors. */
A.hlFloorOpen = function (d) {
  const t = HL.topic, mid = d.mid;
  const replies = hlFloorReplies(t, mid);
  const firstNeed = replies.find(function (x) { return hlFloorNeedsOwner(t, x); });
  if (firstNeed) return hlJumpToMessage(t, firstNeed.m.id);
  A.hlFloorToggle(d);
};
A.hlRetry = function (d) {
  const t = HL.topic;
  if (!t || !d.turnId) return;
  const retrying = t.retrying ??= new Set();
  if (retrying.has(d.mid)) return;
  retrying.add(d.mid);
  return hlFetch('POST', '/api/topics/' + t.id + '/turns/' + d.mid + '/retry', { turnId: d.turnId })
    .then(function ({ queued }) {
      if (!queued || HL.topic !== t || t.live[d.mid]) return;
      const m = t.messages.find(function (message) { return message.id === d.mid; });
      if (!m?.terminal || m.turnId !== queued.turnId) return;
      const waiting = t.queuedRetries ??= {};
      if (waiting[d.mid]?.turnId === queued.turnId) return;
      waiting[d.mid] = queued;
      hlSyncChanged(t);
      hlStreamMarkDirty();
      render(true);
    })
    .catch(hlFail).finally(function () { retrying.delete(d.mid); });
};
A.hlRetryToggle = function (d) {
  const topic = HL.topic, expanded = topic.expandedRetries;
  if (expanded.has(d.mid)) expanded.delete(d.mid);
  else {
    const message = topic.messages.find(function (item) { return item.id === d.mid; });
    if (message && topic.retryPartsReads?.get(message)?.failed) topic.retryPartsReads.delete(message);
    if (topic.turnInputs?.get(message?.turnId)?.failed) topic.turnInputs.delete(message.turnId);
    expanded.add(d.mid);
  }
  hlStreamMarkDirty();
  render(true);
};
/* ── per-topic PDL presentation: main stage, side panel, decoupled stream & composer ── */
const HL_STATIC = Object.freeze({ ok: true });
let HL_DRAWN_STAGE = null, HL_STAGE_TRANSITION = null;
const HL_REDUCED_MOTION = matchMedia('(prefers-reduced-motion: reduce)');
VM.hlStatic = function () { return HL_STATIC; };
function hlMainViewAllowed(k, id) { return !!hlView(k, 'main', id); }
function hlMainViewLabel(k, id = HL.topic?.id) {
  const view = VIEW_ENTRIES.get(k);
  return view?.mainTitle?.(id) || pdlText(view?.title || k);
}
function hlPanelViewAllowed(k, id) { return !!hlView(k, 'panel', id); }
/* The main window is made of tabs too: every workbench entry is one. What differs is which one is open here and what
   the topic declares as its default; the open one lasts for this visit, the default comes from the topic's PDL view. */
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
/* Back to the topic's default: entering or returning to a topic starts from what it declares, not from last visit. */
function hlMainReset(id = HL.topic?.id) {
  if (!id) return;
  HU.mainTabs = {};
  hlMainState(id);
}
/* What sits beside a main view: a side conversation only stays while the main view is not the conversation. */
function hlMainPanel(id, prev, next) {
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
    const saved = visit?.profile;
    const previous = visit?.beforeMain !== undefined ? visit.beforeMain : saved?.open && saved.active;
    S.panel = previous && previous !== next && hlPanelViewAllowed(previous, id) ? previous : null;
    if (!S.panel) S.panelWide = false;
  } else {
    if (prev === conversation && visit) visit.beforeMain = cur;
    S.panel = cur === next && hlPanelViewAllowed(prev, id) ? prev : conversation;
  }
  if (visit) visit.shown = hlPanelShown();
}
/* Open in the main window: an already open tab is shown, a new one is added. Never writes the topic default. */
function hlMainOpen(id, next) {
  const view = id && hlView(next, 'main', id);
  if (!view) return;
  const st = hlMainState(id), prev = st.open;
  if (prev !== next) {
    const entering = !st.tabs.includes(next);
    if (entering) st.tabs.push(next);
    st.open = next; st.picked = true;
    hlMainPanel(id, prev, next);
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
  return hlViewEntries('main', id).map(function (v) { return [v.id, hlMainViewLabel(v.id, id)]; });
}
function hlConversationPinned(id) {
  if (!id || HL.topic?.id !== id || S.route !== 'chat') return false;
  return !!HL.topic.addressMid || (HL_JUMP?.topic === HL.topic && HL_JUMP.off == null);
}
function hlShowConversation(id) {
  const st = hlMainState(id);
  if (st.open === HL_CONVERSATION.id) { st.picked = true; return; }
  if (DRAWER_MEDIA.matches) hlMainOpen(id, HL_CONVERSATION.id);
  else ENGINE_PARTS.openTab('panel', HL_CONVERSATION.id);
}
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
  if (was === k) { st.open = st.tabs[Math.min(at, st.tabs.length - 1)]; hlMainPanel(id, was, st.open); }
  render(true);
};
/* What the "+" opens: every entry that can sit in the main window, in the same style as the workbench launcher. */
VM.hlMainLauncher = function () {
  if (S.route !== 'chat' || !HL.topic) return null;
  const current = hlEffectiveMain();
  return { picker: { label: tc('hl.main.openInMain'), items: hlMainViewOptions().map(function ([id, label]) {
    return { label: label, act: 'hlMainOpen', args: { k: id }, current: current === id };
  }) } };
};
A.hlMainOpen = function (d) { S.mainPop = false; hlMainOpen(HL.topic?.id, d && d.k); };
A.hlMainMenu = function () { S.mainPop = !S.mainPop; render(true); };
/* Putting a workbench tab in the main window: a new tab or the current one replaced. Both only change this visit;
   the topic's view.json is never written (the same rule as the removed "save as default"). */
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
  if (!entering) st.tabs.splice(st.tabs.indexOf(k), 1);
  const at = Math.max(0, st.tabs.indexOf(was));
  st.tabs[at] = k; st.open = k; st.picked = true;
  hlMainPanel(id, was, k);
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
  hlPatch(id, { view: null }).then(function () {
    const topic = hlTopic(id);
    if (topic) topic.view = null;
    HU.mainTabs[id] = { tabs: [HL_CONVERSATION.id], open: HL_CONVERSATION.id, declared: HL_CONVERSATION.id, picked: true };
    if (HL.topic?.id === id) {
      if (HL_DRAWN_STAGE?.topic === HL.topic) HL_DRAWN_STAGE.follow = true;
      hlPanelApplyTopic(id);
    }
    toast(tc('hl.chat.viewReset')); render(true);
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
  job.timer = setTimeout(function () { hlChatFindRead(job); }, 160);
});
/* Live replies acquire their history position at message.appended. Keep the hit even if the search page was read before that. */
function hlChatFindSettled(m) {
  const job = HL_CHAT_FIND;
  if (hlChatSearchScope() !== 'topic' || !job || !hlChatFindCurrent(job)) return;
  const hit = hlChatFindLocalHit(m.topicId, m, job.pattern);
  if (hit) job.settled.set(hit.id, hit);
}
function hlChatFindModel() {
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
  const hits = ordered.filter(function (hit) { return !HL_DELETED.has(hit.id) && hlTopicRef(hit.topicId); });
  return { hits: hits, loading: !job || job.loading, more: job?.more, failed: job?.failed };
}
function hlLiveMessage(turn) {
  return { id: turn.messageId, turnId: turn.turnId, seq: turn.seq, from: { kind: 'member', id: turn.memberId }, createdAt: turn.startedAt, status: 'processing', content: '', parts: turn.parts,
    replyTo: turn.replyTo, thread: turn.thread, replyToDeleted: turn.replyToDeleted, threadDeleted: turn.threadDeleted };
}
function hlChatAllEntries(t) {
  const live = Object.values(t.live).sort(function (a, b) {
    return hlCompareActivity(hlLiveActivity(t, a), hlLiveActivity(t, b)) || (a.startedAt - b.startedAt);
  });
  const saved = new Set(t.messages.map(function (m) { return m.id; }));
  const all = t.messages.map(function (m) {
    const turn = t.live[m.id];
    return { m: turn ? { ...m, status: 'processing', turnId: turn.turnId } : m, turn: turn || null };
  });
  const timeline = (t.chatView || 'floors') === 'timeline';
  for (const turn of live) {
    if (saved.has(turn.messageId) || (timeline && turn.seq != null && t.before != null && turn.seq < t.before)) continue;
    const at = turn.seq == null ? -1 : all.findIndex(function (x) { return x.m.seq > turn.seq || x.m.seq == null; });
    all.splice(at < 0 ? all.length : at, 0, { m: hlLiveMessage(turn), turn: turn });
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
    panelClosed: !!t && !S.panel,
  };
};
VM.hlTopicHead = function () {
  const t = HL.topic, topic = t && hlTopic(t.id);
  const navHidden = hlNavHidden();
  if (!topic) return { navHidden: navHidden, showHeader: navHidden || DRAWER_MEDIA.matches };
  const tabs = hlMainState(t.id), archived = topic.archivedAt != null;
  return {
    navHidden: navHidden, showHeader: true, hasTopic: true, panelClosed: !S.panel,
    id: topic.id, title: topic.title, titleEditKey: 'topic-head:' + topic.id, archived: archived, canArchive: topic.archivedAt === null,
    pinned: topic.pinned, pinLabel: topic.pinned ? tc('hl.nav.unpin') : tc('hl.nav.pin'),
    searchOpen: S.chatSearchOpen, hasChildren: hlNavChild(topic.id),
    main: tabs.open, showTitle: tabs.tabs.length === 1, showMainTabs: tabs.tabs.length > 1, mainPopOpen: !!S.mainPop,
    mainTabs: tabs.tabs.map(function (k) { return { k: k, label: hlMainViewLabel(k, t.id), on: k === tabs.open }; }),
    hasCustomView: !!topic.view?.main,
    resetViewLabel: hlTopicLocal(t.id)?.snapshot.exists ? tc('hl.head.followTopicView') : tc('hl.head.resetChatView'),
    chatView: t.chatView || 'floors',
    canSelectMessages: !t.selection && !!hlStreamPlace(t.id) && !!t.messages?.some((m) => hlSelectableMessage(t, m)),
    timelineView: (t.chatView || 'floors') === 'timeline',
    chatViewLabel: tc((t.chatView || 'floors') === 'timeline' ? 'hl.head.viewFloors' : 'hl.head.viewTimeline')
  };
};
VM.hlStream = function () {
  const t = HL.topic, topic = t && hlTopic(t.id);
  const greet = (function () { const h = new Date().getHours(); return tc(h < 5 ? 'hl.chat.greetLate' : h < 11 ? 'hl.chat.greetMorning' : h < 13 ? 'hl.chat.greetNoon' : h < 18 ? 'hl.chat.greetAfternoon' : 'hl.chat.greetEvening', HL.owner.name || tc('hl.common.you')); })();
  const available = hlRecipients(t?.id);
  const id = topic?.defaultMember || hlDefaultMemberId();
  const recipient = id ? available.find(function (m) { return m.id === id; }) : available.length === 1 ? available[0] : null;
  const parent = !t && HU.newParent ? hlTopic(HU.newParent) : null;
  const intro = parent && HU.newFrom ? tc('hl.chat.introPromote', HU.newFrom.head, parent.title)
    : parent ? tc('hl.chat.introSubtopic', parent.title)
    : recipient ? tc('hl.chat.introWith', recipient.name) : tc('hl.chat.introPlain');
  if (!t || !topic) {
    const hasMembers = HL.members.some(function (m) { return m.adapter || m.canReceive; });
    return { none: true, hasTopic: false, id: '', items: [], empty: true, more: false, earlier: null, channel: false, archived: false, needMember: !hasMembers, fresh: hasMembers, greet: greet, intro: tc('hl.chat.introTopicHint', intro), post: true, filtering: false };
  }
  const archived = topic.archivedAt != null;
  const plan = hlStreamPlanCurrent(t, false);
  const { all } = plan;
  const selected = hlSelectedMessages(t);
  const topicId = topic.id;
  /* The stream keeps every floor together; a member is a search condition, not a filter on the conversation. */
  const items = pdlKeyedList(plan.keys, function (mid) { return hlStreamReadItem(topicId, mid); });
  return {
    none: false, hasTopic: true, id: topicId, items: items, empty: !plan.keys.length, more: t.more,
    earlier: t.more ? { act: 'hlEarlier', loading: !!t.earlierLoading, label: tc('hl.chat.loadEarlier'), loadingLabel: tc('hl.common.loadingShort') } : null,
    channel: true, archived: archived,
    selection: t.selection ? { count: tc('hl.select.count', selected.length), empty: !selected.length, writable: !archived } : null,
    needMember: false, fresh: !archived && !all.length && available.length > 0, greet: greet, intro: intro,
    post: true, filtering: false
  };
};
VM.hlSearch = function () {
  if (!S.chatSearchOpen || S.route !== 'chat' || !HL.topic) return null;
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
  const count = t.messages.filter(function (m) { return m.thread === at.thread && m.thread !== m.id; }).length +
    Object.values(t.live || {}).filter(function (turn) { return turn.thread === at.thread && turn.seq == null; }).length;
  return { thread: at.thread, mid: at.mid || at.thread, count: count, head: head ? hlLine(head.gist || head.content, 18) : tc('hl.chat.newsDeletedFloor') };
}
VM.hlComposer = function () {
  const t = HL.topic, topic = t && hlTopic(t.id);
  const name = function (id) { return hlIdentity(id)?.name || id; };
  if (!t || !topic) {
    const parent = HU.newParent ? hlTopic(HU.newParent) : null;
    return Object.assign(hlComposerModel({
      key: 'composer', inputId: HL_COMPOSE_INPUT, label: tc('hl.composer.label'), inputAct: 'hlCompose', sendAct: 'send',
      on: { enter: 'send' }, lanes: true, text: HU.newText, sending: HU.newSending,
      placeholder: parent && HU.newFrom ? tc('hl.composer.placeholderPromote', HU.newFrom.head)
        : parent ? tc('hl.composer.placeholderUnder', parent.title) : tc('hl.composer.placeholder')
    }), { compose: HL.members.length > 0, dockKey: 'hl-dock-full', running: false, showJump: false,
      runners: [], notices: hlNewsItems(null) });
  }
  const archived = topic.archivedAt != null;
  const declared = hlTopicViewSpec(t.id);
  const noComposer = declared && declared.composer === false;
  const live = Object.keys(t.live).map(function (k) { return t.live[k]; }).sort(function (a, b) { return a.startedAt - b.startedAt; });
  const quoted = !archived && HU.quote && (t.messages.find(function (m) { return m.id === HU.quote; }) || t.draftTargets?.[HU.quote]);
  const floor = !archived && HU.floor && HU.floor.thread ? hlComposerFloor(t, HU.floor) : null;
  const inOtherView = hlEffectiveMain(t.id) !== HL_CONVERSATION.id;
  const refs = archived ? [] : hlComposeRefs(t.id);
  const compact = inOtherView && !String(t.text || '').trim() && !(t.attach && t.attach.length) && !quoted && !refs.length && !floor;
  return Object.assign(hlComposerModel({
    key: 'composer', draft: t, inputId: HL_COMPOSE_INPUT, label: tc('hl.composer.label'), inputAct: 'hlCompose', sendAct: 'send',
    sending: t.draft?.sending || HU.newSending,
    on: { enter: 'send' }, lanes: true, running: live.length > 0, refs: refs,
    hasReferences: !!quoted || !!refs.length || !!floor, hasQuote: !!quoted,
    quoteLabel: quoted ? tc('hl.composer.quotePrefix', quoted.from.kind === 'member' ? name(quoted.from.id) : who(hlFrom(quoted.from), 'text'), hlLine(quoted.gist || quoted.content, 40)) : '',
    hasFloor: !!floor, floorLabel: floor ? tc('hl.composer.floorRef', floor.head, floor.count) : '',
    placeholder: floor ? tc('hl.composer.floorPh', floor.head) : inOtherView ? tc('hl.composer.placeholderOther') : tc('hl.composer.placeholder')
  }), { compose: !archived && !noComposer, dockKey: compact ? 'hl-dock-compact' : 'hl-dock-full',
    showJump: !inOtherView && !archived && (t.messages.length > 0 || live.length > 0),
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
A.hlNewsDismiss = function (d) { if (d && d.k) { HU.newsDismissed.add(d.k); render(true); } };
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
      go('chat', { p: d.id, after: show });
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
  const req = hlFetch('GET', '/api/topics/' + t.id + '/messages?view=' + view + '&before=' + before + '&summary=true').then(function (page) {
    if (t.before !== before || (t.chatView || 'floors') !== view) return t.more;
    const byId = new Map(hlVisibleMessages(page).map(function (m) { return [m.id, m]; }));
    t.messages.forEach(function (m) { byId.set(m.id, m); });
    t.messages = Array.from(byId.values()).sort(function (a, b) { return a.seq - b.seq; });
    t.before = hlPageCursor(page, view) ?? before;
    t.more = page.length >= 50;
    hlStreamMarkDirty();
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
  store.set(hlChatViewStoreKey(t.id), next);
  t.chatView = next;
  t.floorReads = new Set();
  t.earlierPromise = null;
  t.earlierLoading = false;
  t.viewSwitch?.controller.abort();
  const req = t.viewSwitch = { mode: next, controller: new AbortController() };
  return hlFetch('GET', '/api/topics/' + t.id + '/messages?view=' + next + '&summary=true', undefined, req.controller.signal).then(function (page) {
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
/* Exports use saved message text and addresses, independent of how the conversation is grouped. */
function hlExportMessages(topic, messages, format) {
  const title = hlTopic(topic.id).title;
  const rows = messages.slice().sort((a, b) => a.createdAt - b.createdAt || a.seq - b.seq).map(function (m) {
    const receipts = (m.parts || []).filter((p) => p.type === 'reference' && p.dir === 'out')
      .map((p) => p.summary ? p.title + ' · ' + p.summary : p.title);
    return { by: who(hlFrom(m.from), 'text'), time: new Date(m.createdAt).toLocaleString(),
      text: hlStripMentionMarks([m.content || m.gist, ...receipts].filter(Boolean).join('\n\n')),
      url: location.origin + '/#chat-' + topic.id + '/' + m.id,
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
A.hlForwardMessages = async function () {
  const t = HL.topic, selection = t?.selection;
  const ids = hlSelectedMessages(t).map((m) => m.id);
  if (!ids.length) return;
  const topics = await hlTopicCatalogRead().catch(hlFail);
  if (!topics || HL.topic !== t || t.selection !== selection) return;
  const choices = topics.filter((topic) => topic.id !== t.id && topic.archivedAt == null)
    .map((topic) => [topic.id, hlTopicPath(topic.id).map((part) => part.title).join(' › ')]);
  if (!choices.length) return toast(tc('hl.select.noTarget'));
  dialog({ title: tc('hl.select.forward'), ok: tc('hl.select.send'), fields: [
    { id: 'hl-forward-topic', label: tc('hl.overview.refTopic'), options: [['', tc('hl.overview.pickTopic')], ...choices], req: true },
    { id: 'hl-forward-note', label: tc('hl.select.note'), area: true, placeholder: tc('hl.select.mentionHint'), rows: 3 }
  ], on: function () {
    const id = val('hl-forward-topic');
    if (!id) return false;
    return hlFetch('POST', '/api/topics/' + id + '/relay', { fromTopic: t.id, messageIds: ids, content: val('hl-forward-note') }).then(function () {
      toast(tc('hl.select.sent', ids.length));
      if (HL.topic === t && t.selection === selection) A.hlSelectDone();
    });
  } });
};
function hlPatch(id, body) { return hlFetch('PATCH', '/api/topics/' + id, body); }
/* Topic actions come from the page head (the open topic) or from a row's menu in the side list (that row's topic). */
function hlTid(d) { return (d && d.id) || (HL.topic && HL.topic.id); }
/* A sub-topic of any topic, from its menu: it is made under that topic and the way down to it opens in the side tree. */
/* A sub-topic is made the same way as any other: say what it is; the parent is filled in. */
A.hlSubNew = function (d) {
  const id = hlTid(d), parent = hlTopic(id); if (!parent) return;
  hlDraftFlush(); hlComposerPickerClose();
  hlNewCreated = null;
  HL.topic = null; S.thread = null; S.panel = null; S.ws.pop = null; S.panelWide = false; HU.floor = null; HU.quote = '';
  HU.newParent = id; HU.newFrom = null;
  hlTopicFolds()[hlTopicKey(id)] = true; hlTopicFoldsSave();
  go('chat', {}); render(true); focusField(HL_COMPOSE_INPUT);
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
  if (!topic || topic.archivedAt != null) return;
  const rowKey = (hlTopicFiltering() ? 'topic-hit:' : 'topic:') + id;
  if (inlineEditOpen(rowKey)) return;
  if (HL.topic?.id === id) inlineEditOpen('topic-head:' + id);
};
A.hlPin = function (d) { const id = hlTid(d); hlPatch(id, { pinned: !hlTopic(id).pinned }).catch(hlFail); };
/* Archiving and deleting ask nothing: both are undone from the archive and the trash. */
A.hlArchive = function (d) { return hlFetch('POST', '/api/topics/' + hlTid(d) + '/archive').catch(hlFail); };
A.hlUnarchive = function (d) { return hlFetch('POST', '/api/topics/' + hlTid(d) + '/unarchive').catch(hlFail); };
A.hlDelete = function (d) {
  const id = hlTid(d);
  const inSubtree = function (which) { return hlTopicPath(which).some(function (topic) { return topic.id === id; }); };
  const open = HL.topic?.id;
  const selected = open && inSubtree(open);
  return hlFetch('DELETE', '/api/topics/' + id).then(function () {
    if (!selected || HL.topic?.id !== open) return;
    HL.topic = null; S.thread = null; S.panel = null; S.ws.pop = null; S.panelWide = false; HU.floor = null; HU.quote = '';
    return hlNavQuery({ view: 'recent' }).then(function (data) {
      if (HL_TOPIC_OPEN || HL.topic || (S.thread && S.thread !== open)) return;
      const next = data.pages[0].items[0];
      if (next) { hlNavRemember([...data.ancestors, next]); return A.hlTopic({ id: next.topic.id }); }
      go('chat', {});
    });
  }).catch(hlFail);
};
PAGES.trash = function () { return pdlView('page.trash'); };
PAGES.approvals = function () {
  if (!HLP.approvalOps) hlApprovalOpsRead();
  return pdlView('page.approvals');
};
const HL_TIER_RANK = { owner: 0, sign: 1, free: 2 };
function hlApprovalRules() {
  const value = hlConfigField('settings', 'approval.rules')?.value;
  return Array.isArray(value) ? value : [];
}
function hlApprovalTierLabel(tier) {
  return tier === 'owner' ? tc('hl.system.approvalTierOwner') : tier === 'sign' ? tc('hl.system.approvalTierSign') : tc('hl.system.approvalTierFree');
}
function hlApprovalTierTone(tier) {
  return tier === 'owner' ? 'warn' : tier === 'sign' ? 'info' : 'ok';
}
function hlApprovalOpsList() {
  const ops = (HLP.approvalOps && Array.isArray(HLP.approvalOps.ops) ? HLP.approvalOps.ops : []).slice();
  return ops.sort(function (a, b) {
    const da = a.defaultTier === 'free' ? 1 : 0, db = b.defaultTier === 'free' ? 1 : 0;
    return da - db || a.name.localeCompare(b.name);
  });
}
function hlApprovalOpInfo(name) {
  return hlApprovalOpsList().find(function (one) { return one.name === name; }) || null;
}
function hlApprovalDefaultTier(info) {
  if (!info) return 'free';
  if (info.defaultTier === 'free') return 'owner';
  if (info.maxTier === 'free') return 'free';
  if (info.maxTier === 'sign' && info.canSign) return 'sign';
  return 'owner';
}
function hlApprovalTierWhy(info, tier) {
  if (!info || tier === 'owner') return '';
  if (HL_TIER_RANK[tier] > HL_TIER_RANK[info.maxTier]) return tc('hl.system.approvalCannotLoosen', hlApprovalTierLabel(info.maxTier));
  if (tier === 'sign' && !info.canSign) return tc('hl.system.approvalNoSubjects');
  return '';
}
function hlApprovalRuleSaveAll(next) {
  return hlFetch('PUT', '/api/config', { scope: 'settings', updates: { 'approval.rules': next } })
    .then(function () {});   /* the settings and the approval table are pushed right after */
}
function hlApprovalHasScopeLabel(rule) {
  // The host stores whole-operation card labels in Chinese, regardless of the console language.
  return rule?.card && !rule.key && rule.label === i18nFormat(I18N.hl.zh.system.approvalAllCalls, [rule.op]);
}
VM.hlApprovals = function () {
  const rules = hlApprovalRules();
  const problems = HLP.approvalOps && Array.isArray(HLP.approvalOps.problems) ? HLP.approvalOps.problems : [];
  const opsByName = new Map(hlApprovalOpsList().map(function (one) { return [one.name, one]; }));
  const rows = rules.map(function (rule, i) {
    const tier = rule.tier || 'free';
    const info = opsByName.get(rule.op);
    const problem = problems[i] || '';
    const label = hlApprovalHasScopeLabel(rule) ? tc('hl.system.approvalAllCalls', rule.op) : rule.label;
    const bits = [];
    if (label) bits.push(label);
    else if (info && info.about) bits.push(hlLine(info.about, 48));
    if (rule.key) bits.push(rule.key);
    if (tier === 'sign') {
      if (rule.members != null) bits.push(tc('hl.system.approvalSignSummary', rule.members));
      if (rule.wait != null) bits.push(tc('hl.system.approvalWaitSummary', rule.wait));
    }
    if (rule.card) bits.push(tc('hl.system.approvalFromCard'));
    const summary = bits.join(' · ');
    return {
      id: String(i), i: i, title: rule.op || '',
      tierLabel: hlApprovalTierLabel(tier), tierTone: hlApprovalTierTone(tier),
      problem: problem, problemBadge: tc('hl.system.approvalInactive'),
      summary: summary, summaryTip: [info && info.about, rule.key, label, problem].filter(Boolean).join('\n'),
    };
  });
  return { rows: rows };
};
function hlApprovalRuleKeep() {
  const s = HU.approvalRule;
  if (!s) return s;
  if (document.getElementById('hl-ar-op')) s.op = val('hl-ar-op');
  if (document.getElementById('hl-ar-tier')) s.tier = val('hl-ar-tier') || s.tier;
  if (document.getElementById('hl-ar-key')) s.key = val('hl-ar-key');
  if (document.getElementById('hl-ar-members')) s.members = val('hl-ar-members');
  if (document.getElementById('hl-ar-wait')) s.wait = val('hl-ar-wait');
  if (document.getElementById('hl-ar-label')) s.label = val('hl-ar-label');
  return s;
}
VM.hlApprovalRule = function () {
  const s = HU.approvalRule;
  if (!s) return { ops: [], tiers: [] };
  const listed = hlApprovalOpsList();
  const info = listed.find(function (one) { return one.name === s.op; }) || null;
  const ops = (listed.length ? [] : [{ v: '', label: tc('hl.system.approvalOpPlaceholder') }]).concat(listed.map(function (one) {
    return { v: one.name, label: one.name, sub: hlLine(one.about, 44) };
  }));
  if (s.op && !info) ops.unshift({ v: s.op, label: s.op, sub: tc('hl.system.approvalOpMissing') });
  const tiers = ['free', 'sign', 'owner'].map(function (t) {
    const why = hlApprovalTierWhy(info, t);
    return { v: t, label: hlApprovalTierLabel(t), why: why, sub: why };
  });
  const showKey = !!(info && info.hasGrant) || !!String(s.key || '').trim();
  const showSign = s.tier === 'sign';
  const problems = HLP.approvalOps && Array.isArray(HLP.approvalOps.problems) ? HLP.approvalOps.problems : [];
  const saved = hlApprovalRules()[s.index];
  const serverProblem = saved && saved.op === s.op && (saved.tier || 'free') === s.tier ? problems[s.index] : '';
  return {
    op: s.op || '', ops: ops,
    tier: s.tier || 'free', tiers: tiers,
    showKey: showKey, key: s.key || '', keyFormat: info?.grantKey ? tc('hl.system.approvalKeyFormat', info.grantKey) : '',
    showSign: showSign, members: s.members || '', membersPlaceholder: tc('hl.system.approvalMembersPlaceholder', info ? info.minSignMembers : 2),
    wait: s.wait || '', waitPlaceholder: tc('hl.system.approvalWaitPlaceholder', info ? info.minSignWait : 0),
    label: s.label, showNote: s.showNote,
    card: s.card, at: s.at && (hlMsgTime(Date.parse(s.at) || s.at) || s.at), hasMeta: !!(s.card || s.at),
    problem: serverProblem || (s.op && !info ? tc('hl.system.approvalOpMissing') : ''),
  };
};
function hlApprovalRuleModal(index) {
  const open = function () {
    const rules = hlApprovalRules();
    const existing = index != null ? rules[index] : null;
    if (index != null && !existing) return;
    const listed = hlApprovalOpsList();
    const defaultOp = existing ? existing.op : (listed.find(function (one) { return one.defaultTier !== 'free' && one.maxTier === 'free' && !one.hasGrant; }) || listed[0])?.name || '';
    const defaultInfo = hlApprovalOpInfo(defaultOp);
    const autoLabel = hlApprovalHasScopeLabel(existing);
    const note = autoLabel ? '' : existing?.label || '';
    HU.approvalRule = {
      index: index != null ? index : null,
      op: defaultOp,
      tier: existing ? (existing.tier || 'free') : hlApprovalDefaultTier(defaultInfo),
      key: existing && existing.key != null ? String(existing.key) : '',
      members: existing && existing.members != null ? String(existing.members) : '',
      wait: existing && existing.wait != null ? String(existing.wait) : '',
      label: note, showNote: !!note,
      card: existing && existing.card ? String(existing.card) : '',
      at: existing && existing.at ? String(existing.at) : '',
    };
    dialog({
      kind: 'hlApprovalRule',
      title: index != null ? tc('hl.system.approvalRuleEditTitle') : tc('hl.system.approvalRuleAddTitle'),
      ok: index != null ? tc('hl.common.save') : tc('hl.system.approvalRuleAdd'),
      danger: false,
      on: function () {
        const s = hlApprovalRuleKeep();
        const op = String(s.op || '').trim();
        if (!op) throw new Error(tc('hl.system.approvalOpRequired'));
        const tier = s.tier || 'free';
        const info = hlApprovalOpInfo(op);
        const tierWhy = hlApprovalTierWhy(info, tier);
        if (tierWhy) throw new Error(tierWhy);
        const key = String(s.key || '').trim();
        if (tier === 'free' && info) {
          if (info.hasGrant && !key) throw new Error(tc('hl.system.approvalKeyRequired'));
          if (info.hasGrant && info.grantKey && !new RegExp(info.grantKey).test(key)) throw new Error(tc('hl.system.approvalKeyInvalid'));
          if (!info.hasGrant && key) throw new Error(tc('hl.system.approvalKeyForbidden'));
        }
        let members;
        let wait;
        if (tier === 'sign') {
          const minM = info ? info.minSignMembers : 1;
          const minW = info ? info.minSignWait : 0;
          const rawM = String(s.members || '').trim();
          if (rawM !== '') {
            const n = Number(rawM);
            if (!Number.isInteger(n) || n < minM) throw new Error(tc('hl.system.approvalMembersInvalid', minM));
            members = n;
          }
          const rawW = String(s.wait || '').trim();
          if (rawW !== '') {
            const n = Number(rawW);
            if (!Number.isInteger(n) || n < minW) throw new Error(tc('hl.system.approvalWaitInvalid', minW));
            wait = n;
          }
        }
        const entry = { op: op, tier: tier };
        if (key) entry.key = key;
        if (members !== undefined) entry.members = members;
        if (wait !== undefined) entry.wait = wait;
        const label = String(s.label || '').trim();
        if (label) entry.label = label;
        else if (autoLabel && op === existing.op && !key) entry.label = existing.label;
        if (s.card) entry.card = s.card;
        if (s.at) entry.at = s.at;
        const next = hlApprovalRules().slice();
        if (s.index != null && s.index >= 0 && s.index < next.length) next[s.index] = entry;
        else next.push(entry);
        return hlApprovalRuleSaveAll(next);
      },
    });
  };
  if (!HLP.approvalOps) return Promise.resolve(hlApprovalOpsRead()).then(open, open);
  open();
}
A.hlApprovalRuleAdd = function () { return hlApprovalRuleModal(null); };
A.hlApprovalRuleOpen = function (d) { return hlApprovalRuleModal(Number(d.i)); };
A.hlApprovalRuleNote = function () {
  hlApprovalRuleKeep().showNote = true;
  render(true);
  focusField('hl-ar-label');
};
A.hlApprovalRuleDelete = function (d) {
  const i = Number(d.i), rules = hlApprovalRules(), rule = rules[i];
  if (!rule) return;
  dialog({
    title: tc('hl.system.approvalRuleDeleteTitle'),
    text: tc('hl.system.approvalRuleDeleteText', rule.op, hlApprovalTierLabel(rule.tier || 'free')),
    ok: tc('hl.common.delete'), danger: true,
    on: function () {
      const next = hlApprovalRules().filter(function (_one, idx) { return idx !== i; });
      return hlApprovalRuleSaveAll(next);
    },
  });
};
CHANGES.hlApprovalRuleOp = function (e) {
  const s = hlApprovalRuleKeep(); if (!s) return;
  s.op = e.target.value;
  const info = hlApprovalOpInfo(s.op);
  if (info && (hlApprovalTierWhy(info, s.tier) || (s.index == null && s.tier === info.defaultTier))) {
    s.tier = hlApprovalDefaultTier(info);
  }
  if (info && !info.hasGrant) s.key = '';
  if (S.dialog) S.dialog.error = '';
  render(true);
};
CHANGES.hlApprovalRuleTier = function (e) {
  const s = hlApprovalRuleKeep(); if (!s) return;
  s.tier = e.target.value;
  if (S.dialog) S.dialog.error = '';
  render(true);
};
VM.hlTrash = function () {
  const days = hlTrashDays(), now = Date.now();
  const q = labelSearchValue('trash', { defaultScope: false }).q.trim().toLowerCase();
  const items = HL.trash.filter(function (item) {
    if (!q) return item.id === item.batchRoot;
    return item.title.toLowerCase().includes(q) || item.originalPath.toLowerCase().includes(q);
  });
  const rows = items.map(function (item) {
    const remaining = item.expiresAt === null ? '' : Math.ceil((item.expiresAt - now) / 86_400_000);
    const retention = remaining === '' ? tc('hl.trash.manualClean') : remaining > 0 ? tc('hl.trash.daysLeft', remaining) : tc('hl.trash.expiringSoon');
    const detail = [item.originalPath, item.underCount ? tc('hl.trash.underCount', item.underCount) : '',
      tc('hl.trash.deletedAt', hlMsgTime(item.deletedAt)), retention].filter(Boolean).join(' · ');
    return { id: item.id, title: item.title, detail: detail, excerpt: hlLine(item.summary, 160) };
  });
  return {
    rows: rows, empty: HL.trash.length === 0,
    retention: days > 0 ? tc('hl.trash.retentionDays', days) : tc('hl.trash.retentionManual'),
  };
};
function hlTrashItem(id) { return HL.trash.find(function (item) { return item.id === id; }); }
A.hlTrashPreview = function (d) {
  return hlFetch('GET', '/api/trash/' + d.id + '/preview').then(function (item) {
    if (S.route !== 'trash') return;
    item.messages.forEach(function (message) { message.byline = message.who + ' · ' + hlMsgTime(message.createdAt); });
    dialog({ kind: 'hlTrashPreview', title: item.title, args: item });
  }, hlFail);
};
A.hlTrashRestore = function (d) {
  return hlFetch('POST', '/api/trash/' + d.id + '/restore').then(function (result) {
    toast(result.movedToRoot ? tc('hl.trash.restoredRoot', result.reason) : tc('hl.trash.restored', result.topic.title));
  }, hlFail);
};
A.hlTrashPurge = function (d) {
  const item = hlTrashItem(d.id);
  if (!item) return;
  dialog({ title: tc('hl.trash.purgeTitle', item.title), text: tc('hl.trash.purgeText'),
    ok: tc('hl.trash.purgeOk'), danger: true, on: function () { return hlFetch('DELETE', '/api/trash/' + d.id); } });
};
A.hlTrashEmpty = function () {
  dialog({ title: tc('hl.trash.emptyTitle'), text: tc('hl.trash.emptyText', HL.trash.length),
    ok: tc('hl.trash.emptyOk'), danger: true, on: function () { return hlFetch('POST', '/api/trash/empty'); } });
};
A.hlSeal = function (d) {
  const t = HL.topic, m = hlMember(d.id); if (!t || !m) return;
  return hlFetch('POST', '/api/topics/' + t.id + '/seal', { memberId: m.id }).then(function () {
    toast(tc('hl.chat.sealed', m.name));
    render(true);
  }, hlFail);
};
/* Open the composer for a new topic. */
let hlNewCreated = null;
A.hlNew = function () { hlDraftFlush(); hlComposerPickerClose(); hlNewCreated = null; HU.newParent = ''; HU.newFrom = null; HL.topic = null; S.thread = null; S.panel = null; S.ws.pop = null; S.panelWide = false; HU.floor = null; HU.quote = ''; go('chat', {}); render(true); focusField(HL_COMPOSE_INPUT); };
A.send = function () {
  const t = HL.topic;
  if (HU.newSending || (t && hlTopic(t.id)?.archivedAt != null)) return;
  if (!t) {
    const raw = (document.getElementById(HL_COMPOSE_INPUT)?.value ?? HU.newText).trim();
    if (!raw) return;
    return hlStartComposerTopic(raw, function (topic) { return hlComposerSend(topic, null, '', [], topic.text); }, HU.newFrom);
  }
  return hlComposerSend(t, HU.floor, HU.quote, hlComposeRefs(t.id));
};
/* The request owns the lock, including synchronous setup and the whole async write. */
function hlWithSendLock(state, key, start) {
  const job = (async function () {
    try {
      state[key] = true;
      return await start();
    } finally {
      state[key] = false;
      render(true);
    }
  })();
  render(true);
  return job;
}
/* Sending and the first upload both need a real topic. Keep its ID through a failed open or relay. */
function hlStartComposerTopic(raw, ready, from) {
  if (HU.newSending) return;
  hlComposerPickerClose(HL_COMPOSE_INPUT);
  const { content, directories } = hlTakeDirectories(raw);
  const parentId = HU.newParent, topicRefs = new Map(hlNewTopicRefs);
  return hlWithSendLock(HU, 'newSending', async function () {
    let made = hlNewCreated;
    if (!made) {
      const topic = await hlFetch('POST', '/api/topics', { ...(parentId ? { parentId } : {}), ...(directories.length ? { refs: directories } : {}) });
      made = hlNewCreated = { id: topic.id, relayed: false };
    } else if (directories.length) {
      await hlSaveDraftDirectories(made.id, directories);
    }
    if (from && content.trim() && !made.relayed) {
      await hlFetch('POST', '/api/topics/' + made.id + '/relay', {
        fromTopic: from.topic, fromThread: from.thread, content: hlSerializeTopicMarks(content.trim(), null, false),
      });
      made.relayed = true;
    }
    await hlOpenTopic(made.id);
    const t = HL.topic;
    if (!made.relayed) {
      t.topicRefs = topicRefs;
      if (content) { t.text = content; hlDraftSchedule(t, content); }
    }
    hlNewCreated = null;
    HU.newParent = ''; HU.newFrom = null; HU.newText = '';
    hlNewTopicRefs.clear(); localStorage.removeItem('hostlet.newDraft');
    go('chat', { p: made.id });
    if (!made.relayed) return ready(t);
  }).catch(hlFail);
}
/* The composer's one button stops every turn that runs in this topic. */
A.stop = function () { const t = HL.topic; if (t) hlFetch('POST', '/api/topics/' + t.id + '/stop').catch(hlFail); };
/* There is one composer and one draft per channel. Selecting a reply or quote only sets the delivery target. */
function hlIsComposer(id) { return id === HL_COMPOSE_INPUT; }
function hlComposerDraft() { return HL.topic; }
const hlSendingTopics = new Map();
function hlTopicSending(topicId) {
  return !!(topicId && (hlSendingTopics.get(topicId) || 0) > 0);
}
function hlMarkTopicSending(topicId, on) {
  if (!topicId) return;
  const next = (hlSendingTopics.get(topicId) || 0) + (on ? 1 : -1);
  if (next > 0) hlSendingTopics.set(topicId, next);
  else hlSendingTopics.delete(topicId);
}
function hlComposerSending(topic) {
  return !!(topic ? (topic.draft?.sending || hlTopicSending(topic.id)) : HU.newSending);
}
function hlComposerSyncInput() {
  const el = document.getElementById(HL_COMPOSE_INPUT), draft = hlComposerDraft();
  if (el && draft) {
    const text = draft.text || '';
    if (el.value !== text) el.value = text;
    hlPaintDraftMarks(el);
  }
}
function hlComposerLoad() {
  hlComposerSyncInput();
  focusField(HL_COMPOSE_INPUT);
}
/* One model and one send for the composer, whether it sends to the main line, a quote, or a floor. */
function hlComposerModel(o) {
  const draft = o.draft || null, text = draft ? draft.text || '' : o.text || '';
  const hasDraft = !!(String(text).trim() || (draft && draft.attach && draft.attach.length) || (o.refs || []).length);
  return {
    composerKey: o.key || '', inputId: o.inputId, inputLabel: o.label, inputAct: o.inputAct, sendAct: o.sendAct,
    on: o.on, lanes: !!o.lanes, running: !!o.running,
    /* The button turns into stop only while a turn runs and there is nothing to send. */
    stop: !!o.running && !hasDraft && !o.sending,
    hasReferences: !!o.hasReferences, composeRefs: o.refs || [],
    hasQuote: !!o.hasQuote, quoteLabel: o.quoteLabel || '',
    hasFloor: !!o.hasFloor, floorLabel: o.floorLabel || '',
    attach: draft ? hlAttachmentRow(draft, o.inputId) : (o.attach || null),
    placeholder: tc('hl.composer.topicHint', o.placeholder),
    input: { value: text, sending: !!o.sending, disabled: !!o.sending },
    value: text, sending: !!o.sending
  };
}
async function hlSaveDraftDirectories(topicId, directories) {
  const path = '/api/topics/' + topicId;
  const read = function () { return hlFetch('GET', path); };
  let topic = await read();
  for (const directory of directories) {
    const has = function (record) { return record.refs.some(function (ref) { return ref.path === directory; }); };
    if (has(topic)) continue;
    try {
      topic = await hlFetch('POST', path + '/refs', { path: directory });
    } catch (error) {
      /* A second page can add the same directory between the read and the write. */
      topic = await read();
      if (!has(topic)) throw error;
    }
  }
}
async function hlSendDraftPayload(topicId, body, revision, directories) {
  if (directories.length) await hlSaveDraftDirectories(topicId, directories);
  const path = '/api/topics/' + topicId;
  if (body.content || body.attachments?.length) return hlFetch('POST', path + '/messages', { ...body, draftRevision: revision });
  if (revision === undefined) return {};
  const draft = await hlFetch('PUT', path + '/draft', { revision: revision });
  return draft.conflict ? {} : { draft: draft };
}
function hlDraftAttachmentPaths(attachments, text) {
  return hlAttachmentsInText(attachments || [], text || '').map(function (file) { return file.path; });
}
function hlDraftMatchesSource(d, source, refs, attachments) {
  if (!d) return false;
  if ((d.text || '') !== (source.text || '')) return false;
  if ((d.replyTo || null) !== (source.replyTo || null)) return false;
  if ((d.quote || null) !== (source.quote || null)) return false;
  if (JSON.stringify(d.refs || []) !== JSON.stringify(refs)) return false;
  if (attachments !== undefined
    && JSON.stringify(hlDraftAttachmentPaths(attachments, d.text)) !== JSON.stringify(hlDraftAttachmentPaths(source.attachments, source.text))) {
    return false;
  }
  return true;
}
/* Send one already snapshotted draft through the same serialized revision transaction as the composer. */
async function hlSendDraftSnapshot(topicId, source, text, edited) {
  if (!source) return false;
  const raw = String(text ?? source.text ?? '').trim();
  const picked = hlTakeDirectories(raw);
  const refs = source.refs || [];
  if (!raw && !refs.length) return false;
  const t = HL.topic?.id === topicId ? HL.topic : null, slot = t && hlDraftSlot(t);
  const sameSlot = !!slot && (slot.revision ?? 0) === source.revision && hlDraftMatchesSource(slot, source, refs, t.attach);
  const localEntry = HL.drafts.find(function (d) { return typeof d !== 'string' && d.topicId === topicId; }) || null;
  const sameEntry = !sameSlot && !edited && localEntry && localEntry.revision === source.revision
    && hlDraftMatchesSource(localEntry, source, refs, hlReadCachedAttachments(topicId))
    ? localEntry : null;
  const trackSending = Boolean(sameSlot || sameEntry);
  if (trackSending && (slot?.sending || hlTopicSending(topicId))) return false;
  const scheduled = trackSending && hlCancelDraftSave(topicId);
  if (sameSlot) slot.sending = true;
  if (trackSending) hlMarkTopicSending(topicId, true);
  const body = { content: hlComposeBody(picked.content.trim(), refs) };
  const files = hlAttachmentsInText(source.attachments, raw);
  if (files.length) body.attachments = files.map(function (file) { return file.path; });
  if (source.replyTo) body.replyTo = source.replyTo;
  else if (source.quote) body.quote = source.quote;
  const editBeforeQueue = slot?.edit;
  try {
    return hlDraftWrite(topicId, async function () {
      try {
        const edit = slot?.edit;
        const currentTopic = HL.topic?.id === topicId ? HL.topic : null;
        const currentSlot = currentTopic && hlDraftSlot(currentTopic);
        const currentEntry = HL.drafts.find(function (d) { return typeof d !== 'string' && d.topicId === topicId; }) || null;
        const currentSameSlot = Boolean(sameSlot && hlDraftMatchesSource(slot, source, refs, t.attach)
          && (!currentEntry || (currentEntry.revision === (slot.revision ?? 0) && hlDraftMatchesSource(currentEntry, source, refs))));
        const currentSameEntry = Boolean(sameEntry && currentEntry === sameEntry
          && hlDraftMatchesSource(sameEntry, source, refs, hlReadCachedAttachments(topicId)));
        if (!edited && !currentSameSlot && !currentSameEntry) {
          const activeTopic = currentTopic || t;
          const activeSlot = currentSlot || slot;
          const activeMatches = Boolean(activeSlot && (activeSlot.revision ?? 0) === source.revision
            && hlDraftMatchesSource(activeSlot, source, refs, activeTopic.attach)
            && (!currentEntry || (currentEntry.revision === (activeSlot.revision ?? 0) && hlDraftMatchesSource(currentEntry, source, refs))));
          const entryMatches = Boolean(currentEntry && currentEntry.revision === source.revision
            && hlDraftMatchesSource(currentEntry, source, refs, hlReadCachedAttachments(topicId)));
          if (!(activeSlot ? activeMatches : entryMatches)) {
            if (scheduled) {
              if (slot && slot.edit === edit && edit === editBeforeQueue) await hlDraftSchedule(t, t.text, { inQueue: true });
              else if (!slot) scheduled();
            }
            if (typeof toast === 'function') toast(tc('hl.composer.draftUpdated'));
            render(true);
            return false;
          }
        }
        let sent, revision;
        try {
          if (currentSameSlot && !edited) revision = await hlDraftRevision(t, slot);
          else if (currentSameEntry) revision = sameEntry.revision;
          else revision = source.revision;
          sent = await hlSendDraftPayload(topicId, body, revision, picked.directories);
        } catch (error) {
          if (currentSameSlot && hlClearDeletedDraftTarget(t, slot, null)) await hlDraftSchedule(t, t.text, { inQueue: true });
          else if (scheduled) {
            if (slot && slot.edit === edit && edit === editBeforeQueue) await hlDraftSchedule(t, t.text, { inQueue: true });
            else if (!slot) scheduled();
          }
          throw error;
        }
        const sameRevision = slot && (slot.revision ?? 0) === (revision ?? 0);
        if (sent.draft) {
          hlRestoreDraftAttachments(topicId, sent.draft);
          if (sameRevision) {
            slot.revision = sent.draft.revision;
            if (slot.edit === edit) {
              slot.replyTo = null;
              slot.quote = null;
              slot.refs = [];
            }
          }
          if (!slot || slot.edit === edit) hlDraftUpsertLocal(topicId, '', sent.draft.revision, null, null, []);
          if (!slot || (currentSameSlot && sameRevision && slot.edit === edit)) {
            hlDropComposeRefs(topicId, refs.map(function (ref) { return ref.id; }));
          }
        } else if (currentSameSlot && sameRevision) {
          delete slot.revision;
        }
        if (currentSameSlot && sameRevision && slot.edit === edit) {
          slot.text = '';
          t.text = '';
          t.attach = [];
          t.topicRefs?.clear();
          if (HL.topic === t) {
            HU.floor = null;
            HU.quote = '';
            hlComposerSyncInput();
          }
        }
        return true;
      } finally {
        if (sameSlot) slot.sending = false;
        if (trackSending) hlMarkTopicSending(topicId, false);
      }
    });
  } catch (error) {
    if (sameSlot) slot.sending = false;
    if (trackSending) hlMarkTopicSending(topicId, false);
    throw error;
  }
}
function hlClearDeletedDraftTarget(t, slot, floor) {
  let cleared = false;
  if (slot.replyTo && (HL_DELETED.has(slot.replyTo) || (floor?.thread && HL_DELETED.has(floor.thread)))) {
    slot.replyTo = null;
    if (HL.topic === t && HU.floor && (HL_DELETED.has(HU.floor.mid) || HL_DELETED.has(HU.floor.thread))) HU.floor = null;
    cleared = true;
  }
  if (slot.quote && HL_DELETED.has(slot.quote)) {
    slot.quote = null;
    if (HL.topic === t && HU.quote && HL_DELETED.has(HU.quote)) HU.quote = '';
    cleared = true;
  }
  if (HL.topic === t) {
    const nextReply = HU.floor ? (HU.floor.mid || HU.floor.thread || null) : null;
    const nextQuote = !nextReply && HU.quote ? HU.quote : null;
    if ((slot.replyTo || null) !== nextReply || (slot.quote || null) !== nextQuote) cleared = true;
  }
  return cleared;
}
function hlComposerSend(t, floor, quote, refs, source) {
  const slot = hlDraftSlot(t);
  if (slot.sending) return;
  const checkRaw = source ?? document.getElementById(HL_COMPOSE_INPUT)?.value ?? t.text ?? '';
  const checkPicked = hlTakeDirectories(checkRaw);
  const checkContent = hlSerializeTopicMarks(checkPicked.content.trim(), t, false);
  const checkFiles = (t.attach || []).map(function (a) { return a.path; });
  if (!checkContent && !checkFiles.length && !(refs || []).length && !checkPicked.directories.length) return;
  hlComposerPickerClose(HL_COMPOSE_INPUT);
  const editBeforeQueue = slot.edit, scheduled = hlCancelDraftSave(t.id);
  let shouldLoad = false;
  return hlWithSendLock(slot, 'sending', () => {
    hlMarkTopicSending(t.id, true);
    try {
      return hlDraftWrite(t.id, async function () {
        try {
          const active = HL.topic === t;
          const sendFloor = active ? HU.floor : (slot.replyTo ? { thread: floor?.thread || slot.replyTo, mid: slot.replyTo } : null);
          const sendQuote = !sendFloor ? (active ? HU.quote : (slot.quote || '')) : '';
          const sendRefs = (active ? hlComposeRefs(t.id) : (slot.refs || refs || [])).slice();
          const raw = source ?? (active ? document.getElementById(HL_COMPOSE_INPUT)?.value : undefined) ?? t.text ?? '';
          const picked = hlTakeDirectories(raw);
          const content = hlSerializeTopicMarks(picked.content.trim(), t, false);
          const files = (t.attach || []).map(function (a) { return a.path; });
          if (!content && !files.length && !sendRefs.length && !picked.directories.length) return;
          const body = { content: hlComposeBody(content, sendRefs) };
          if (files.length) body.attachments = files;
          if (sendFloor) body.replyTo = sendFloor.mid || sendFloor.thread;
          else if (sendQuote) body.quote = sendQuote;
          const edit = slot.edit;
          let sent;
          try {
            const revision = await hlDraftRevision(t, slot);
            sent = await hlSendDraftPayload(t.id, body, revision, picked.directories);
          } catch (error) {
            if (hlClearDeletedDraftTarget(t, slot, sendFloor)) await hlDraftSchedule(t, t.text, { inQueue: true });
            else if (scheduled && slot.edit === edit && edit === editBeforeQueue) await hlDraftSchedule(t, t.text, { inQueue: true });
            if (HL.topic === t) shouldLoad = true;
            hlFail(error);
            return;
          }
          if (sent.draft) {
            slot.revision = sent.draft.revision;
            if (slot.edit === edit) {
              slot.replyTo = null;
              slot.quote = null;
              slot.refs = [];
            }
          } else delete slot.revision;
          if (slot.edit === edit) {
            hlDropComposeRefs(t.id, sendRefs.map(function (ref) { return ref.id; }));
            slot.text = t.text = '';
            t.attach = [];
            t.topicRefs?.clear();
            if (sent.draft) {
              hlRestoreDraftAttachments(t.id, sent.draft);
              hlDraftUpsertLocal(t.id, '', sent.draft.revision, null, null, []);
            }
            if (HL.topic === t) {
              if (sendFloor && (HU.floor?.mid || HU.floor?.thread) === body.replyTo) HU.floor = null;
              else if (sendQuote && HU.quote === sendQuote) HU.quote = '';
              hlComposerLoad();
              shouldLoad = true;
            }
          }
          if (HL.topic === t && hlEffectiveMain(t.id) !== HL_CONVERSATION.id) hlRevealStream(t.id);
        } finally {
          slot.sending = false;
          hlMarkTopicSending(t.id, false);
        }
      });
    } catch (error) {
      hlMarkTopicSending(t.id, false);
      throw error;
    }
  }).finally(function () {
    if (shouldLoad && HL.topic === t) hlComposerLoad();
  });
}
function hlSaveComposerText(input, text) {
  const draft = hlComposerDraft();
  if (hlComposerSending(draft)) return;
  if (draft) {
    draft.text = text;
    hlDraftSchedule(draft, text);
  } else if (input === HL_COMPOSE_INPUT) {
    HU.newText = text;
    localStorage.setItem('hostlet.newDraft', hlSerializeTopicMarks(text, null, true));
  }
}
function hlAddDraftAttachment(topicOrId, input, attachment) {
  const topicId = typeof topicOrId === 'string' ? topicOrId : topicOrId?.id;
  if (!topicId) return;
  const live = HL.topic?.id === topicId ? HL.topic : null;
  if (live && !hlComposerSending(live) && !hlDraftWrites.has(topicId)) {
    live.attach.push(attachment);
    hlStageDraftAttachments(topicId, [attachment], (hlDraftSlot(live).revision ?? 0) + 1);
    hlInsert(input, hlFileMark(attachment.name) + ' ', null);
    return;
  }
  hlDraftFlushTopic(topicId);
  return hlDraftWrite(topicId, async function () {
    if (hlTopicSending(topicId)) {
      hlAddDraftAttachment(topicId, input, attachment);
      return;
    }
    const active = HL.topic?.id === topicId ? HL.topic : null;
    if (active) {
      active.attach.push(attachment);
      hlStageDraftAttachments(topicId, [attachment], (hlDraftSlot(active).revision ?? 0) + 1);
      hlInsert(input, hlFileMark(attachment.name) + ' ', null);
      return;
    }
    const mark = hlFileMark(attachment.name) + ' ';
    for (let attempt = 0; attempt < 3; attempt++) {
      if (hlTopicSending(topicId)) {
        hlAddDraftAttachment(topicId, input, attachment);
        return;
      }
      const latest = await hlFetch('GET', '/api/topics/' + topicId + '/draft');
      if (hlTopicSending(topicId)) {
        hlAddDraftAttachment(topicId, input, attachment);
        return;
      }
      const revision = latest?.revision ?? 0;
      const nextText = (latest?.text || '') + mark;
      const replyTo = latest?.replyTo && !HL_DELETED.has(latest.replyTo) ? latest.replyTo : null;
      const quote = !replyTo && latest?.quote && !HL_DELETED.has(latest.quote) ? latest.quote : null;
      const refs = Array.isArray(latest?.refs) ? latest.refs.slice() : [];
      hlStageDraftAttachments(topicId, [attachment], revision + 1);
      const saved = await hlFetch('PUT', '/api/topics/' + topicId + '/draft', {
        revision: revision, text: nextText, replyTo: replyTo, quote: quote, refs: refs,
      });
      if (!saved?.conflict) {
        hlDraftUpsertLocal(topicId, nextText, saved.revision, saved.replyTo ?? replyTo, saved.quote ?? quote, Array.isArray(saved.refs) ? saved.refs : refs);
        render(true);
        return;
      }
    }
  }).catch(hlFail);
}
async function hlStoreDraftFile(topicId, source) {
  const path = '/api/topics/' + topicId + '/attachments';
  const original = source.url || source.path;
  if (original) {
    try {
      return await hlFetch('POST', path + '/reference', { source: original });
    } catch (error) {
      if (!source.file || ![403, 404].includes(error.status)) throw error;
    }
  }
  const file = source.file, name = file.name || 'pasted';
  /* A pasted file can stand for one the browser may not read (an image copied in WeChat lives in that app's own
     folder): read it first, so that says what happened instead of a failed upload. */
  let bytes;
  try { bytes = await file.arrayBuffer(); }
  catch (error) {
    hlReport('file', 'read ' + name + ' → ' + ((error && error.name) || '') + ' ' + ((error && error.message) || error));
    throw new Error(tc('hl.common.fileUnreadable', name));
  }
  return hlRequest('POST', path + '?name=' + encodeURIComponent(name),
    { headers: { 'content-type': 'application/octet-stream' }, body: bytes });
}
function hlAddComposerFiles(input, sources) {
  if (!sources.length || hlComposerSending(HL.topic)) return;
  const put = function (t) {
    const topicId = t.id;
    return Promise.all(sources.map(function (source) {
      return hlStoreDraftFile(topicId, source).then(function (attachment) {
        return hlAddDraftAttachment(topicId, input, attachment);
      });
    })).catch(hlFail);
  };
  if (HL.topic) return put(HL.topic);
  const text = document.getElementById(input)?.value ?? HU.newText;
  return hlStartComposerTopic(text, put);
}
A.hlAttach = async function (d) {
  const draft = hlComposerDraft(), parent = HU.newParent, from = HU.newFrom;
  if (hlComposerSending(draft)) return;
  try {
    const sources = await hlPickFileSources({ title: tc('hl.pdl.s163'), multiple: true });
    if (hlComposerDraft() !== draft || hlComposerSending(draft) || (!draft && (HU.newParent !== parent || HU.newFrom !== from))) return;
    return hlAddComposerFiles(d.input, sources);
  } catch (error) { hlFail(error); }
};
/* Browser File objects normally expose bytes. A native file path is used only when the actual transfer carries one. */
function hlTransferredFileSources(transfer, trusted) {
  const local = trusted && webLocalConsole();
  return Array.from(transfer.files, function (file) {
    return { file: file, ...(local && typeof file.path === 'string' && file.path ? { path: file.path } : {}) };
  });
}
A.hlComposerDir = function (d) {
  const draft = hlComposerDraft(), parent = HU.newParent, from = HU.newFrom;
  if (hlComposerSending(draft)) return;
  return hlDirPick(tc('hl.composer.pickDir'), function (path) {
    const el = document.getElementById(d.input);
    if (!el || el.disabled || hlComposerDraft() !== draft || hlComposerSending(draft)) return;
    if (!draft && (HU.newParent !== parent || HU.newFrom !== from)) return;
    if (hlDirectoryMarks(el.value).some(function (mark) { return mark.path === path; })) {
      focusField(d.input);
      return;
    }
    hlInsert(d.input, hlDirectoryText(path) + ' ', null);
  });
};
/* The same ranges drive the mirror, selection and editing. An attachment mark belongs to a file in the draft. */
function hlDraftMarks(draft, text) {
  const refs = hlTopicMarks(draft, text).concat(hlDirectoryMarks(text));
  const mentions = hlMentionMarks(text)
    .filter(function (mark) { return !refs.some(function (ref) { return ref.start < mark.end && mark.start < ref.end; }); });
  const combined = refs.concat(mentions);
  const attachments = hlAttachmentSpans((draft?.attach || []).map(function (a) { return a.path; }), text)
    .filter(function (file) { return !combined.some(function (mark) { return mark.start < file.end && file.start < mark.end; }); });
  return combined.concat(attachments).sort(function (a, b) { return a.start - b.start; });
}
/* Remove references to dropped files. Text just inserted into the selection is kept literally. */
function hlRemoveAttachments(draft, el, removed, text, caret, insertedFrom = caret) {
  if (hlComposerSending(draft)) return;
  const files = draft.attach.map(function (a) { return a.path; });
  let from = 0, nextCaret = caret, result = '';
  for (const mark of hlDraftMarks(draft, text)) {
    if (mark.kind !== 'attachment' || !removed.has(mark.index) || (insertedFrom < caret && mark.start < caret && insertedFrom < mark.end)) continue;
    const end = mark.end + (text[mark.end] === ' ' ? 1 : 0);
    if (caret != null && mark.start < caret) nextCaret -= Math.min(end, caret) - mark.start;
    result += text.slice(from, mark.start);
    from = end;
  }
  draft.attach = draft.attach.filter(function (_, i) { return !removed.has(i); });
  draft.text = result + text.slice(from);
  el.value = draft.text;
  if (caret != null) el.setSelectionRange(nextCaret, nextCaret);
  hlComposerPickerClose(el.id);
  const topic = HL.topic;
  const removedPaths = new Set(Array.from(removed, function (index) { return files[index]; }));
  const cached = hlReadCachedAttachments(topic.id);
  hlAttachKeep(topic.id, cached.filter(function (file) { return !removedPaths.has(file.path); }));
  hlDraftSchedule(topic, draft.text);
  render(true);
}
A.hlAttachDrop = function (d) {
  const el = document.getElementById(d.input), draft = hlComposerDraft(d.input);
  const i = draft.attach.findIndex(function (a) { return a.path === d.path; }); if (i < 0) return;
  hlRemoveAttachments(draft, el, new Set([i]), el.value, null);
};
/* A click lands after the mark. A selection that ends inside one includes it whole when cut or replaced. */
function hlDraftMarkSelection(el) {
  const start = el.selectionStart, end = el.selectionEnd, marks = hlDraftMarks(hlComposerDraft(el.id), el.value);
  const first = marks.find(function (m) { return m.start < start && start < m.end; });
  const last = start === end ? first : marks.find(function (m) { return m.start < end && end < m.end; });
  const from = first ? (start === end ? first.end : first.start) : start;
  if (first || last) el.setSelectionRange(from, last ? last.end : end, el.selectionDirection);
  return marks;
}
function hlComposerSelection(e) {
  const el = e.target;
  if (!hlIsComposer(el.id)) return;
  hlDraftMarkSelection(el);
  hlComposerPickerCheckCaret(el);
}
document.addEventListener('click', hlComposerSelection);
document.addEventListener('select', hlComposerSelection);
function hlSelectedAttachments(marks, from, to) {
  return new Set(marks.filter(function (m) { return from < to && m.kind === 'attachment' && m.start < to && from < m.end; })
    .map(function (m) { return m.index; }));
}
function hlReplaceComposerRange(el, from, to, insert, removed) {
  const draft = hlComposerDraft(el.id), text = el.value;
  const next = text.slice(0, from) + insert + text.slice(to), caret = from + insert.length;
  if (removed.size) return hlRemoveAttachments(draft, el, removed, next, caret, from);
  el.value = next;
  el.setSelectionRange(caret, caret);
  hlSaveComposerText(el.id, next);
  hlPaintDraftMarks(el);
  hlComposerPickerClose(el.id);
}
function hlComposerCopy(e) {
  const el = e.target;
  if (!hlIsComposer(el.id)) return;
  if (e.type === 'cut' && hlComposerSending(hlComposerDraft(el.id))) { e.preventDefault(); return; }
  const marks = hlDraftMarkSelection(el);
  const start = el.selectionStart, end = el.selectionEnd, text = el.value.slice(start, end);
  if (!e.clipboardData) return;
  const removed = e.type === 'cut' ? hlSelectedAttachments(marks, start, end) : null;
  if (!text.includes(HL_MENTION_MARK) && !removed?.size) return;
  e.preventDefault();
  e.clipboardData.setData('text/plain', hlStripMentionMarks(text));
  if (removed) hlReplaceComposerRange(el, start, end, '', removed);
}
document.addEventListener('copy', hlComposerCopy);
document.addEventListener('cut', hlComposerCopy);
function hlReplaceDraftSelection(e, text, marks, stripMentionMarks) {
  const el = e.target, from = el.selectionStart, to = el.selectionEnd;
  const removed = hlSelectedAttachments(marks, from, to);
  if (!stripMentionMarks && !removed.size) return;
  e.preventDefault();
  hlReplaceComposerRange(el, from, to, stripMentionMarks ? hlStripMentionMarks(text) : text, removed);
}
function hlComposerBeforeInput(e) {
  const el = e.target;
  if (!hlIsComposer(el.id) || e.isComposing) return;
  if (hlComposerSending(hlComposerDraft(el.id))) { if (e.cancelable) e.preventDefault(); return; }
  if (e.inputType.startsWith('insert')) {
    const marks = hlDraftMarkSelection(el), text = e.inputType === 'insertLineBreak' ? '\n' : e.data;
    if (e.cancelable && text != null) hlReplaceDraftSelection(e, text, marks);
    return;
  }
  const backward = e.inputType === 'deleteContentBackward';
  if ((!backward && e.inputType !== 'deleteContentForward') || !e.cancelable) return;
  const text = el.value, start = el.selectionStart, end = el.selectionEnd;
  const marks = hlDraftMarks(hlComposerDraft(el.id), text);
  let from = start, to = end, hitMark = false;
  for (const m of marks) {
    const after = m.end + (text[m.end] === ' ' ? 1 : 0);
    const hit = start !== end ? m.start < end && start < m.end
      : backward ? m.start < start && start <= after : m.start <= start && start < m.end;
    if (hit) { hitMark = true; from = Math.min(from, m.start); to = Math.max(to, after); }
  }
  if (!hitMark) return;
  e.preventDefault();
  hlReplaceComposerRange(el, from, to, '', hlSelectedAttachments(marks, from, to));
}
document.addEventListener('beforeinput', hlComposerBeforeInput);
document.addEventListener('compositionstart', function (e) {
  const el = e.target;
  if (!hlIsComposer(el.id)) return;
  const marks = hlDraftMarkSelection(el), from = el.selectionStart;
  const removed = hlSelectedAttachments(marks, from, el.selectionEnd);
  if (!removed.size) return;
  const draft = hlComposerDraft(), before = el.value;
  /* Wait for the native composition to commit before changing the textarea. */
  el.addEventListener('compositionend', function () {
    if (hlComposerDraft() === draft && el.value !== before) hlRemoveAttachments(draft, el, removed, el.value, el.selectionEnd, from);
  }, { once: true });
});
// Offer navigation to the candidate list before moving across draft marks.
KEY_FNS.push(hlComposerPickerKey);
KEY_FNS.push(function (e) {
  const el = e.target, left = e.key === 'ArrowLeft';
  if (!hlIsComposer(el.id) || e.isComposing || e.metaKey || e.ctrlKey || e.altKey || (!left && e.key !== 'ArrowRight')) return false;
  hlComposerPickerClose(el.id);
  const start = el.selectionStart, end = el.selectionEnd, backward = el.selectionDirection === 'backward';
  if (start !== end && !e.shiftKey) return false;
  const caret = backward ? start : end, anchor = backward ? end : start;
  const mark = hlDraftMarks(hlComposerDraft(el.id), el.value).find(function (m) {
    return left ? m.start < caret && caret <= m.end : m.start <= caret && caret < m.end;
  });
  if (!mark) return false;
  e.preventDefault();
  const next = left ? mark.start : mark.end;
  if (e.shiftKey) el.setSelectionRange(Math.min(anchor, next), Math.max(anchor, next), next < anchor ? 'backward' : 'forward');
  else el.setSelectionRange(next, next);
  return true;
});

/* The mirror paints draft marks and the temporary tail. The textarea keeps only the editable draft. */
function hlPaintDraftMarks(el) {
  const marks = hlDraftMarks(hlComposerDraft(el.id), el.value).map(function (mark) {
    return mark.kind === 'mention' ? { ...mark, color: whoInfo(mark.member.id).color } : mark;
  });
  paintDraftMirror(el, marks, hlPluginDraftPreview(el.id));
}
function hlPaintActiveDraft() {
  const el = document.getElementById(HL_COMPOSE_INPUT); if (el) hlPaintDraftMarks(el);
}
onRender(hlPaintActiveDraft);
treeMatch('#' + HL_COMPOSE_INPUT, function (el) { const mirror = draftMirror(el); if (mirror) draftMirrorSize(el, mirror); }, true);
document.addEventListener('scroll', function (e) {
  const el = e.target; if (!hlIsComposer(el.id)) return;
  const mirror = draftMirror(el); if (mirror) draftMirrorScroll(el, mirror);
}, true);
function hlComposerPaste(e) {
  const el = e.target, clip = e.clipboardData;
  if (!hlIsComposer(el.id) || !clip) return;
  if (hlComposerSending(hlComposerDraft(el.id))) { e.preventDefault(); return; }
  if (clip.files.length) { e.preventDefault(); hlAddComposerFiles(el.id, hlTransferredFileSources(clip, e.isTrusted)); return; }
  const text = clip.getData('text/plain');
  if (text) hlReplaceDraftSelection(e, text, hlDraftMarkSelection(el), text.includes(HL_MENTION_MARK));
}
document.addEventListener('paste', hlComposerPaste);
document.addEventListener('dragover', function (e) { if (S.route === 'chat' && e.dataTransfer && [].indexOf.call(e.dataTransfer.types, 'Files') >= 0) e.preventDefault(); });
document.addEventListener('drop', function (e) {
  if (S.route !== 'chat' || !e.dataTransfer || !e.dataTransfer.files.length) return;
  e.preventDefault();
  if (hlComposerSending(HL.topic)) return;
  hlAddComposerFiles(HL_COMPOSE_INPUT, hlTransferredFileSources(e.dataTransfer, e.isTrusted));
});
/* Two ways to answer a message. Both edit the same channel draft and only update its delivery target. */
function hlSyncDraftTarget(t) {
  if (!t || hlComposerSending(t)) return;
  const slot = hlDraftSlot(t);
  const nextReply = HU.floor ? (HU.floor.mid || HU.floor.thread || null) : null;
  const nextQuote = !nextReply && HU.quote ? HU.quote : null;
  if ((slot.replyTo || null) === nextReply && (slot.quote || null) === nextQuote) return;
  const refs = HL.topic === t ? hlComposeRefs(t.id) : (slot.refs || []);
  if (!t.text && !refs.length && !slot.replyTo && !slot.quote) return;
  hlDraftSchedule(t, t.text, { immediate: true });
}
function hlDropDeletedDraftTarget(topicOrId) {
  const topic = topicOrId && typeof topicOrId === 'object' ? topicOrId : null;
  const topicId = topic ? topic.id : topicOrId;
  if (!topicId) return;
  const initialSlot = topic && hlDraftSlot(topic);
  const initialEdit = initialSlot?.edit;
  const clearedReply = initialSlot?.replyTo || null;
  const clearedQuote = initialSlot?.quote || null;
  if (topic && !hlComposerSending(topic) && !hlDraftWrites.has(topicId)) {
    hlSyncDraftTarget(topic);
    return;
  }
  return hlDraftWrite(topicId, async function () {
    const active = HL.topic?.id === topicId ? HL.topic : null;
    if (active) {
      const slot = hlDraftSlot(active);
      if (hlClearDeletedDraftTarget(active, slot, null)) {
        await hlDraftSchedule(active, active.text, { inQueue: true });
      }
      return;
    }
    if (initialSlot && !initialSlot.replyTo && !initialSlot.quote) return;
    for (let attempt = 0; attempt < 3; attempt++) {
      const latest = await hlFetch('GET', '/api/topics/' + topicId + '/draft');
      const hasReply = Boolean(latest?.replyTo && (HL_DELETED.has(latest.replyTo) || (clearedReply && latest.replyTo === clearedReply)));
      const hasQuote = Boolean(!latest?.replyTo && latest?.quote && (HL_DELETED.has(latest.quote) || (clearedQuote && latest.quote === clearedQuote)));
      if (!hasReply && !hasQuote) return;
      const revision = latest?.revision ?? 0;
      const text = latest?.text || '';
      const replyTo = hasReply ? null : (latest?.replyTo || null);
      const quote = hasQuote ? null : (!replyTo && latest?.quote ? latest.quote : null);
      const refs = Array.isArray(latest?.refs) ? latest.refs.slice() : [];
      const saved = await hlFetch('PUT', '/api/topics/' + topicId + '/draft', {
        revision: revision, text: text, replyTo: replyTo, quote: quote, refs: refs,
      });
      if (!saved?.conflict) {
        if (initialSlot && (initialSlot.revision ?? 0) <= saved.revision) {
          initialSlot.revision = saved.revision;
          if (initialSlot.edit === initialEdit) {
            initialSlot.replyTo = saved.replyTo ?? null;
            initialSlot.quote = saved.quote ?? null;
            initialSlot.refs = Array.isArray(saved.refs) ? saved.refs.slice() : refs;
          }
        }
        hlDraftUpsertLocal(topicId, text, saved.revision, saved.replyTo ?? replyTo, saved.quote ?? quote, Array.isArray(saved.refs) ? saved.refs : refs);
        render(true);
        return;
      }
    }
  }).catch(function () {});
}
function hlSetReplyTarget(mid) {
  const t = HL.topic, m = t && t.messages.find(function (x) { return x.id === mid; });
  if (!t || !m || hlComposerSending(t) || hlTopicViewSpec(t.id)?.composer === false) return;
  hlComposerPickerClose();
  HU.quote = '';
  HU.floor = { thread: hlFloorKeyOf(m), mid: mid };
  return t;
}
function hlOpenReply(mid) {
  const t = hlSetReplyTarget(mid);
  if (!t) return;
  hlSyncDraftTarget(t);
  render(true);
  focusField(HL_COMPOSE_INPUT);
}
A.hlReply = function (d) { hlOpenReply(d.mid); };
A.hlFloorClear = function () {
  if (hlComposerSending(HL.topic)) return;
  HU.floor = null;
  hlComposerPickerClose();
  hlSyncDraftTarget(HL.topic);
  render(true);
  focusField(HL_COMPOSE_INPUT);
};
A.hlQuote = function (d) {
  if (hlComposerSending(HL.topic)) return;
  hlComposerPickerClose();
  HU.floor = null;
  HU.quote = d.mid;
  hlSyncDraftTarget(HL.topic);
  render(true);
  focusField(HL_COMPOSE_INPUT);
};
A.hlQuoteClear = function () {
  if (hlComposerSending(HL.topic)) return;
  HU.quote = '';
  hlSyncDraftTarget(HL.topic);
  render(true);
  focusField(HL_COMPOSE_INPUT);
};
A.hlCopy = function (d) {
  const t = HL.topic, m = t && t.messages.find(function (x) { return x.id === d.mid; });
  const live = !m && t && t.live[d.mid];
  const text = m ? hlStripMentionMarks(m.content) : live ? (live.parts || []).filter(function (p) { return p.type === 'text'; }).map(function (p) { return p.text.trim(); }).filter(Boolean).join('\n\n') : '';
  copyText(text);
};
A.streamLatest = function () { streamScrollTo(null); };
A.hlCopyId = function (d, el) { copyText(d.mid, el); };
A.hlMsgDelete = function (d) {
  const t = HL.topic, m = t?.messages.find(function (x) { return x.id === d.mid; }) || (typeof hlPartFindMessage === 'function' ? hlPartFindMessage(d.mid) : null);
  if (!m) return;
  let text = tc('hl.msg.delBase');
  if (t?.id === m.topicId && t.messages.concat(Object.values(t.live)).some(function (x) { return x.thread === m.id; })) text += (S.lang === 'en' ? ' ' : '') + tc('hl.msg.delKeepFloor');
  const warn = typeof hlPartDeleteWarning === 'function' ? hlPartDeleteWarning(m) : '';
  if (warn) text += (S.lang === 'en' ? ' ' : '') + warn;
  dialog({ title: tc('hl.msg.delConfirmTitle'), text: text, ok: tc('hl.common.delete'), danger: true, on: function () {
    return hlFetch('DELETE', '/api/messages/' + m.id).then(hlMsgRemoved);
  } });
};
let HL_JUMP_TOKEN = 0, HL_JUMP = null;
function hlCancelMessageJump() {
  HL_JUMP_TOKEN++;
  HL_JUMP?.controller.abort();
  HL_JUMP = null;
  cancelMessageScroll();
}
NAV_RESET.push(function (o) { if (!o.popupsOnly && HL_JUMP?.off == null) hlCancelMessageJump(); });
function hlJumpCurrent(job) { return job.token === HL_JUMP_TOKEN && HL.topic === job.topic && S.route === 'chat'; }
function hlClearMessageAddress() {
  if (!HL.topic?.addressMid) return;
  delete HL.topic.addressMid;
  navHash();
}
function hlMessageIn(t, mid) { return t.messages.find(function (m) { return m.id === mid; }) || t.live[mid]; }
function hlJumpUnavailable(job, status) {
  HL_JUMP = null;
  if (job.unavailable) { job.unavailable(); return; }
  const deleted = status ? status === 'deleted' : HL_DELETED.has(job.mid);
  toast(tc(deleted ? 'hl.msg.toastDeleted' : 'hl.msg.toastMissing'));
  hlViewportReadSync();
}
onRender(function () {
  const job = HL_JUMP;
  if (!job?.ready) return;
  job.ready = false;
  /* Let the render finish restoring the stream's previous position before taking it to the target. */
  Promise.resolve().then(function () {
    if (!hlJumpCurrent(job)) return;
    if (job.off == null) {
      job.topic.addressMid = job.mid;
      navHash();
    }
    scrollToMessage(job.mid, function (found, element) {
      if (!hlJumpCurrent(job)) return;
      if (found) {
        HL_JUMP = null;
        job.after?.(element);
        hlViewportReadSync();
      }
      else {
        if (job.off == null) hlClearMessageAddress();
        hlJumpUnavailable(job);
        hlViewportReadSync();
      }
    }, 0, { instant: job.instant, off: job.off });
  });
});
/* Reading-position restore must never re-open a floor folded by config; land on its visible head instead. */
function hlVisibleRestoreTarget(t, mid, off) {
  const plan = hlStreamBuildPlan(t);
  if (plan.byMid.has(mid)) return { mid: mid, off: off };
  const message = hlMessageIn(t, mid);
  const floorHead = (t.chatView || 'floors') === 'floors' && message?.thread && message.thread !== message.id ? message.thread : null;
  if (!floorHead) return null;
  if (plan.byMid.has(floorHead)) return { mid: floorHead, off: 0 };
  if (plan.byMid.has('deleted-head:' + floorHead)) return { mid: 'deleted-head:' + floorHead, off: 0 };
  return null;
}
/* Fixed addresses and in-channel jumps share the same history and floor handling. */
async function hlJumpToMessage(t, mid, opts) {
  hlCancelMessageJump();
  if (opts?.off == null) {
    hlClearMessageAddress();
    if (HL_READING_STREAM?.topic === t) HL_READING_STREAM.restoring = false;
  }
  const job = HL_JUMP = { token: HL_JUMP_TOKEN, topic: t, mid: mid, instant: opts?.instant, off: opts?.off, after: opts?.after, unavailable: opts?.unavailable, controller: new AbortController() };
  const signal = job.controller.signal;
  try {
    const view = t.chatView || 'floors';
    const path = '/api/topics/' + t.id, locate = function () { return hlFetch('GET', path + '/messages/' + encodeURIComponent(mid) + '/locate', undefined, signal); };
    let message = hlMessageIn(t, mid);
    if (!message || (view === 'floors' && message.thread && !message.threadDeleted && !hlMessageIn(t, message.thread))) {
      let loc = await locate();
      if (!hlJumpCurrent(job)) return;
      if (loc.status === 'live' && !hlMessageIn(t, mid)) {
        const state = await hlFetch('GET', path + '/state', undefined, signal);
        if (!hlJumpCurrent(job)) return;
        const live = state.live.find(function (turn) { return turn.messageId === mid; });
        if (!hlMessageIn(t, mid) && !HL_DELETED.has(mid)) {
          if (live) t.live[mid] = hlMarkDeletedRefs(live);
          else {
            /* The reply may have ended between the location lookup and the live snapshot. */
            loc = await locate();
            if (!hlJumpCurrent(job)) return;
          }
        }
      }
      if (loc.status === 'deleted' || loc.status === 'missing') return hlJumpUnavailable(job, loc.status);
      const seq = view === 'floors' ? (loc.floorSeq ?? loc.seq ?? loc.threadSeq) : loc.seq;
      if (seq != null) {
        const from = Math.max(1, seq - 5);
        /* A loaded head needs only the targeted reply page. Keep the main list cursor intact. */
        if (view !== 'floors' || !loc.thread || !hlMessageIn(t, loc.thread)) {
          const before = Math.max(t.before ?? 0, seq + 1);
          const history = await hlReadMessageRange(t.id, from, before, signal, view);
          if (!hlJumpCurrent(job)) return;
          hlMergeMessageRange(t, history, from);
        }
        if (view === 'floors' && !hlMessageIn(t, mid) && loc.seq != null) {
          const page = await hlFetch('GET', path + '/messages?thread=' + encodeURIComponent(mid) + '&limit=20&summary=true', undefined, signal);
          if (!hlJumpCurrent(job)) return;
          hlMergeMessageRange(t, page, t.before ?? from);
        }
      }
      message = hlMessageIn(t, mid);
    }
    if (!message) return hlJumpUnavailable(job);
    const floorHead = view === 'floors' && message.thread && message.thread !== message.id ? message.thread : null;
    if (job.off == null) {
      if (floorHead) { hlRevealFloorWindow(t, floorHead, mid); hlStreamMarkDirty(); }
      const retriesTarget = function (m) { return m.retryOf === mid; };
      if (t.messages.some(retriesTarget) || Object.values(t.live).some(retriesTarget)) t.expandedRetries.add(mid);
      if (S.panelWide) S.panelWide = false;
    } else {
      const target = hlVisibleRestoreTarget(t, mid, job.off);
      if (!target) return hlJumpUnavailable(job);
      job.mid = target.mid;
      job.off = target.off;
    }
    job.ready = true;
    render(true);
  } catch (e) {
    if (hlJumpCurrent(job)) {
      if (job.off != null) hlJumpUnavailable(job);
      else { HL_JUMP = null; hlFail(e); hlViewportReadSync(); }
    }
  }
}
/* A rendered stream keeps its owner until the next paint, even while another topic is loading. */
let HL_READING_STREAM;
function hlFirstTopicFrame(topic) {
  const unavailable = () => document.visibilityState !== 'visible' ? 'hidden'
    : HL.topic !== topic || !hlStreamPlace(topic.id) ? 'unshown' : '';
  const mounted = () => HL_READING_STREAM?.topic === topic && HL_READING_STREAM.el.isConnected;
  const skipped = unavailable();
  if (skipped) return skipped;
  return span('browser.paint', {}, () => new Promise(function (resolve) {
    let frame, task;
    const timeout = setTimeout(() => done('timeout'), 3000);
    function done(outcome) {
      cancelAnimationFrame(frame);
      clearTimeout(task);
      clearTimeout(timeout);
      resolve(outcome);
    }
    function wait() {
      const skipped = unavailable();
      if (skipped) return done(skipped);
      if (!mounted()) { frame = requestAnimationFrame(wait); return; }
      // A task queued from rAF runs after the browser has had a chance to paint this conversation.
      task = setTimeout(function () {
        const skipped = unavailable();
        if (skipped) done(skipped);
        else if (mounted()) done('frame');
        else frame = requestAnimationFrame(wait);
      }, 0);
    }
    frame = requestAnimationFrame(wait);
  }));
}
function hlReadingStreamKey(id) { return 'reading-message:' + id; }
function hlSaveReadingStream() {
  const visit = HL_READING_STREAM;
  if (!visit || visit.restoring || HL_JUMP?.topic === visit.topic || !visit.el.clientHeight) return;
  const at = streamReadingPosition(visit.el);
  if (at !== undefined) store.set(hlReadingStreamKey(visit.topic.id), at);
}
beforeRender(function () {
  const visit = HL_READING_STREAM;
  if (!visit || (visit.topic === HL.topic && visit.place === hlStreamPlace(visit.topic.id))) return;
  hlSaveReadingStream();
  if (HL_JUMP?.off != null && HL_JUMP.topic === visit.topic) hlCancelMessageJump();
});
onRender(function () {
  const topic = HL.topic, place = hlStreamPlace(topic?.id), el = place && streamRoot();
  if (!el?.clientHeight) { HL_READING_STREAM = null; return; }
  if (HL_READING_STREAM?.topic === topic && HL_READING_STREAM.place === place) { HL_READING_STREAM.el = el; return; }
  const visit = HL_READING_STREAM = { topic: topic, place: place, el: el, restoring: true };
  queueMicrotask(function () {
    if (!visit.restoring || HL_READING_STREAM !== visit || HL.topic !== topic) return;
    /* The explicit destination is set by the navigation callback after its first paint. */
    if (HL_JUMP?.topic === topic || topic.addressMid) { visit.restoring = false; hlViewportReadSync(); return; }
    const at = store.get(hlReadingStreamKey(topic.id), null);
    const latest = function () { streamScrollTo(null); visit.restoring = false; hlViewportReadSync(); };
    if (!at?.mid || !Number.isFinite(at.off)) return latest();
    hlJumpToMessage(topic, at.mid, { off: at.off, after: function () { visit.restoring = false; hlViewportReadSync(); }, unavailable: latest });
  });
});
function hlCancelReadingRestore(e) {
  const visit = HL_READING_STREAM;
  if (!visit?.restoring) return;
  if (e.type === 'keydown') {
    if (typeof isScrollKey === 'function' ? !isScrollKey(e) : true) return;
  } else if (e.target !== visit.el && !visit.el?.contains?.(e.target)) {
    return;
  }
  visit.restoring = false;
  if (HL_JUMP?.off != null && HL_JUMP.topic === visit.topic) hlCancelMessageJump();
  hlViewportReadSync();
}
['wheel', 'touchstart', 'pointerdown', 'keydown'].forEach(function (type) {
  document.addEventListener(type, hlCancelReadingRestore, { capture: true, passive: true });
});
document.addEventListener('scrollend', function (e) { if (e.target === HL_READING_STREAM?.el) hlSaveReadingStream(); }, true);
window.addEventListener('pagehide', hlSaveReadingStream);
A.msgJump = function (d) {
  const t = HL.topic, id = d.t || t?.id;
  if (!id || !d.mid) return;
  if (id !== t?.id || S.route !== 'chat') return hlOpen('#chat-' + id + '/' + d.mid);
  hlCancelTopicOpen();
  return hlJumpToMessage(t, d.mid);
};
/* Beside the channel: the overview renders the topic's own description; plugin sections register via PDL inserts. */
function hlTopicLinkRow(ref, canRemove) {
  return {
    id: ref.topicId, title: ref.path, go: 'chat-' + ref.topicId,
    sub: [ref.note, (ref.summary || '').split(/\r?\n/)[0]].filter(Boolean).join('　· '),
    state: ref.archivedAt != null ? tc('hl.overview.archived') : '',
    canRemove: !!canRemove,
  };
}
VM.hlOverview = function () {
  const topic = HL.topic && hlTopic(HL.topic.id);
  if (!topic) return { tagChips: [], summary: '', summaryEmpty: '', canEdit: false, canEditSummary: false, editingSummary: false, summaryDraft: '', summarySaving: false, parentRows: [], hasParent: false, dirRows: [], refRows: [], hasRefs: false, refsEmpty: '', backrefRows: [], hasBackrefs: false, maintainerMd: '' };
  const about = HL.about && HL.about.id === topic.id ? HL.about.about : null;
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
  return {
    maintainerMd: maintainerMd,
    archived: archived, canEdit: !archived,
    canEditSummary: !archived && !summaryEdit,
    editingSummary: !!summaryEdit,
    summaryDraft: summaryEdit ? summaryEdit.text : summary,
    summarySaving: !!summaryEdit?.saving,
    tagChips: topic.tags.map(function (g) { return { id: g, label: g, tag: g }; }),
    summary: summary, summaryEmpty: about && !summary ? tc('hl.overview.summaryEmpty') : '',
    parentRows: parentRows, hasParent: parentRows.length > 0,
    dirRows: dirRows,
    refRows: refRows, hasRefs: refRows.length > 0, refsEmpty: !refRows.length ? tc('hl.overview.refsEmpty') : '',
    backrefRows: backrefRows, hasBackrefs: backrefRows.length > 0,
  };
};
/* Capabilities for the topic currently edited in topic settings (or the open topic). */
function hlTopicSetCaps(id) {
  if (!id) return [];
  if (HU.topicSet && HU.topicSet.id === id && Array.isArray(HU.topicSet.caps)) return HU.topicSet.caps;
  if (HL.about && HL.about.id === id && Array.isArray(HL.about.caps)) return HL.about.caps;
  return [];
}
function hlTopicSetCapsRead(id) {
  if (!id) return Promise.resolve([]);
  return hlFetch('GET', '/api/topics/' + id + '/caps').then(function (caps) {
    const list = Array.isArray(caps) ? caps : [];
    if (HU.topicSet && HU.topicSet.id === id) HU.topicSet.caps = list;
    if (HL.about && HL.about.id === id) HL.about.caps = list;
    render(true);
    return list;
  }, hlFail);
}
/* 扩展能力: what the topic is set to use, one group at a time — plugin config panels register via PDL inserts. */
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
  const rank = function (g) { return /skill/i.test(g.title) ? 0 : /mcp/i.test(g.title) ? 1 : 2; };   /* skills and MCP servers first: they are what is switched most */
  capGroups.sort(function (a, b) { return rank(a) - rank(b); });
  const tabs = capGroups.map(function (g) { return { v: 'g:' + g.title, label: g.title }; });
  const tab = tabs.some(function (x) { return x.v === HU.capTab; }) ? HU.capTab : (tabs[0] || {}).v || '';
  const shown = capGroups.filter(function (g) { return 'g:' + g.title === tab; });
  const resetIds = shown.flatMap(function (g) { return g.items.filter(function (it) { return it.reset; }).map(function (it) { return it.id; }); });
  return { tabs: tabs, tab: tab, capGroups: shown, resetIds: resetIds };
};
/* 扩展能力 lives in the topic's settings now: a tab of the same dialog. */
A.hlCaps = function () { const id = HL.topic && HL.topic.id; if (!id) return; return A.hlTopicSet({ id: id, tab: 'caps' }); };
/* 主题的设置: what the topic is, in one place — its name, where it sits, its tags, who works in it (nobody chosen: anyone)
   and who it falls to when something is said there for nobody by name. Saved together. */
VM.hlTopicSet = function () {
  const s = HU.topicSet, t = s && hlTopic(s.id); if (!t) return { parents: [], pool: [], members: [], defaults: [], tabs: [], hasTabs: false, basic: true, capResetDisabled: true, capResetTip: '' };
  const caps = VM.hlTopicConfig(s.id);
  const basic = s.tab !== 'caps' || !caps.tabs.length;
  const tabs = caps.tabs.length ? [{ v: 'basic', label: tc('hl.head.settingsBasic') }].concat(caps.tabs) : [];
  const parents = [['', tc('hl.chat.parentRoot')]].concat(hlTopicCatalog().filter(function (x) { return x.archivedAt == null && x.id !== t.id && hlTopicPath(x.id).every(function (a) { return a.id !== t.id; }); }).map(function (x) { return [x.id, hlTopicPath(x.id).map(function (a) { return a.title; }).join(' › ')]; }));
  const pool = hlRecipients().map(function (m) { return m.id; });
  return { title: s.title ?? t.title, parents: parents, parentId: s.parentId ?? (t.parentId || ''), tags: s.tags ?? t.tags.join(' '), pool: pool, members: s.members,
    defaults: s.members.length ? pool.filter(function (id) { return s.members.indexOf(id) >= 0; }) : pool, defaultMember: s.defaultMember,
    tabs: tabs, hasTabs: tabs.length > 0, tab: basic ? 'basic' : caps.tab, basic: basic, capGroups: basic ? [] : caps.capGroups,
    capResetDisabled: basic || !caps.resetIds.length,
    capResetTip: caps.resetIds.length ? tc('hl.chat.capResetTip', caps.resetIds.length) : tc('hl.chat.capResetEmpty') };
};
/* Typed fields outlive a switch to another tab: what the inputs hold is kept before they leave the page. */
function hlTsKeep() {
  const s = HU.topicSet; if (!s || !document.getElementById('hl-ts-title')) return s;
  s.title = val('hl-ts-title'); s.parentId = val('hl-ts-parent'); s.tags = val('hl-ts-tags'); s.defaultMember = val('hl-ts-default');
  return s;
}
A.hlTopicSet = function (d) {
  const id = hlTid(d), t = hlTopic(id); if (!t) return;
  if (!HL_TOPIC_CATALOG) {
    const open = HL.topic;
    return hlTopicCatalogRead().then(function () { if (HL.topic === open) return A.hlTopicSet({ id: id, tab: d && d.tab }); }, hlFail);
  }
  const cachedCaps = HL.about && HL.about.id === id && Array.isArray(HL.about.caps) ? HL.about.caps : null;
  HU.topicSet = { id: id, tab: d && d.tab === 'caps' ? 'caps' : 'basic', title: t.title, parentId: t.parentId || '', tags: t.tags.join(' '),
    members: (t.members || []).slice(), defaultMember: t.defaultMember || '', caps: cachedCaps };
  dialog({ kind: 'hlTopicSet', ok: tc('hl.common.save'), danger: false, on: function () {
    const s = hlTsKeep(), title = s.title.trim(), who = s.defaultMember;
    if (!title) { s.tab = 'basic'; render(true); return false; }
    return hlPatch(id, { title: title, parentId: s.parentId || 'root', tags: s.tags.split(/[\s,，、#]+/).filter(Boolean), members: s.members,
      defaultMember: !s.members.length || s.members.indexOf(who) >= 0 ? who : '' });
  } });
  if (!cachedCaps) hlTopicSetCapsRead(id);
};
A.hlTsTab = function (d) { const s = hlTsKeep(); if (!s) return; if (d.v === 'basic') s.tab = 'basic'; else { s.tab = 'caps'; HU.capTab = d.v; } render(true); };
A.hlTsMember = function (d) { const s = hlTsKeep(); if (!s) return; const i = s.members.indexOf(d.id); if (i >= 0) s.members.splice(i, 1); else s.members.push(d.id); render(true); };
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
function hlPanelShown() {
  const ts = navTabs('panel'), cur = navTabCur('panel');
  const tabs = ts.list.filter(function (t) { return hlPersistentPanel(t.k); }).map(function (t) { return t.k; });
  const pair = ts.split;
  const split = pair && pair.left !== pair.right ? { left: pair.left, right: pair.right } : null;
  return { tabs: tabs, active: cur, open: !!ts.open, width: S.ws.width, wide: !!S.panelWide, split: split };
}
function hlPanelNormalizeSaved(saved, fallback) {
  const home = rtHome('panel');
  const kept = function (k) { return k === home || saved.tabs.includes(k); };
  const active = kept(saved.active) ? saved.active : fallback;
  const pair = saved.split;
  const split = pair && pair.left !== pair.right && kept(pair.left) && kept(pair.right) &&
    (active === pair.left || active === pair.right) ? { left: pair.left, right: pair.right } : null;
  return { id: saved.id, tabs: saved.tabs.slice(), active: active, open: !!saved.open, width: saved.width, wide: !!saved.wide, split: split };
}
function hlPanelSaveProfile(saved) {
  const profiles = hlPanelProfiles().filter(function (p) { return p.id !== saved.id; });
  profiles.push(saved);
  store.set(HL_PANEL_PROFILES, profiles.slice(-HL_PANEL_LIMIT));
  hlPanelVisit.profile = hlPanelVisit.saved = saved;
  hlPanelVisit.pending = [];
}
function hlPanelRemember() {
  if (S.route !== 'chat' || !HL.topic || hlPanelVisit?.topic !== HL.topic || !hlPanelVisit.shown) return;
  const visit = hlPanelVisit, prev = visit.shown, now = hlPanelShown();
  if (JSON.stringify(now) === JSON.stringify(prev)) return;
  const tabsChanged = JSON.stringify(now.tabs) !== JSON.stringify(prev.tabs);
  const activeChanged = now.active !== prev.active;
  const openChanged = now.open !== prev.open;
  const widthChanged = now.width !== prev.width;
  const wideChanged = now.wide !== prev.wide;
  const splitChanged = JSON.stringify(now.split) !== JSON.stringify(prev.split);
  if (visit.carry && (activeChanged || openChanged || splitChanged)) visit.carry = null;
  const next = Object.assign({}, visit.saved, { tabs: visit.saved.tabs.slice() });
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
  const fallback = hlPanelFallback(hlEffectiveMain());
  const normalized = hlPanelNormalizeSaved(next, fallback);
  visit.shown = now;
  const base = visit.profile ? hlPanelNormalizeSaved(visit.profile, fallback) : visit.saved;
  if (JSON.stringify(normalized) !== JSON.stringify(base)) hlPanelSaveProfile(normalized);
}
onRender(hlPanelRemember);
window.addEventListener('pagehide', hlPanelRemember);
function hlPanelApplyTopic(id) {
  if (!HL.topic || HL.topic.id !== id) return;
  const fresh = hlPanelVisit?.topic !== HL.topic;
  if (fresh) {
    const prevTs = navTabs('panel'), prevCur = navTabCur('panel');
    const carry = hlPanelVisit?.topic && prevTs.open && hlPanelIsPinned(prevCur) ? prevCur : null;
    hlMainReset(id);
    const profile = hlPanelProfiles().find(function (p) { return p.id === id; }) || null;
    hlPanelVisit = { topic: HL.topic, profile: profile, saved: null, shown: null, pending: [], carry: carry };
    const mounted = carry && carry !== hlEffectiveMain(id) && hlPersistentPanel(carry) && hlPanelViewAllowed(carry, id) ? carry : null;
    rtReset('panel', mounted);
    S.ws.pop = null; S.wsQ = '';
    S.ws.width = Number.isFinite(profile?.width) && profile.width > 0 ? profile.width : null;
    S.panelWide = profile?.wide === true;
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
      width: profile.width, wide: !!profile.wide, split: profile.split ? { left: profile.split.left, right: profile.split.right } : null };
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
  if (S.panel && (S.panel === main || !hlPanelViewAllowed(S.panel, id))) {
    if (visit) hlPanelApplyTopic(id);
    else S.panel = hlPanelFallback(main, id);
  } else if (visit?.pending.some(function (k) {
    return k !== main && hlPersistentPanel(k) && hlPanelViewAllowed(k, id);
  })) {
    // A choice made while the plugin was loading takes precedence over the old selection.
    hlPanelRemember();
    if (visit.pending.length) hlPanelApplyTopic(id);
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
  const summary = HL.about?.id === id ? (HL.about.about?.summary || '') : '';
  HU.overviewSummaryEdit = { topicId: id, text: summary, saving: false };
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
A.hlOverviewSaveSummary = function () {
  const edit = HU.overviewSummaryEdit, id = HL.topic?.id;
  if (!edit || !id || edit.topicId !== id || edit.saving) return;
  const el = document.getElementById('hl-ov-summary');
  const text = el ? el.value : edit.text;
  edit.text = text;
  edit.saving = true;
  render(true);
  return hlFetch('PUT', '/api/topics/' + id + '/summary', { text: text }).then(function (r) {
    if (HU.overviewSummaryEdit === edit) HU.overviewSummaryEdit = null;
    return hlAboutRead(id).then(function () { if (r && r.warning) toast(r.warning, null, 'warn'); });
  }, function (err) {
    if (HU.overviewSummaryEdit === edit) edit.saving = false;
    render(true);
    hlFail(err);
  });
};
KEY_FNS.push(function (e) {
  if (e.target && e.target.id === 'hl-ov-summary' && (e.metaKey || e.ctrlKey) && e.key === 'Enter' && !e.isComposing) {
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
    return hlFetch('POST', '/api/topics/' + id + '/refs', { path: path }).then(function () { return hlAboutRead(id); }, hlFail);
  });
};
A.hlOverviewRemoveDir = function (d) {
  const id = HL.topic?.id; if (!id || !d.path) return;
  hlFetch('POST', '/api/topics/' + id + '/refs/remove', { path: d.path }).then(function () { return hlAboutRead(id); }, hlFail);
};
A.hlOverviewAddRef = async function () {
  const id = HL.topic?.id; if (!id) return;
  const candidates = await hlTopicCatalogRead();
  if (HL.topic?.id !== id) return;
  const linked = new Set((HL.about?.id === id ? HL.about.about?.topicRefs || [] : []).map(function (r) { return r.topicId; }));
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
      return hlFetch('POST', '/api/topics/' + id + '/refs', { topicId: topicId, ...(note ? { note: note } : {}) }).then(function () { return hlAboutRead(id); });
    },
  });
};
A.hlOverviewRemoveRef = function (d) {
  const id = HL.topic?.id; if (!id || !d.id) return;
  hlFetch('POST', '/api/topics/' + id + '/refs/remove', { topicId: d.id }).then(function () { return hlAboutRead(id); }, hlFail);
};
/* What a topic uses: its own word, or (taken back) whatever the topic above or the default says. */
function hlCapTargetId() { return S.dialog?.kind === 'hlTopicSet' && HU.topicSet?.id ? HU.topicSet.id : HL.topic?.id; }
function hlCapRefresh(id) {
  return id === HL.topic?.id
    ? hlAboutRead(id).then(function () { if (HU.topicSet && HU.topicSet.id === id && HL.about && HL.about.id === id) HU.topicSet.caps = HL.about.caps; render(true); })
    : hlTopicSetCapsRead(id);
}
function hlCapToggle(cap) {
  const id = hlCapTargetId(); if (!id) return;
  const c = hlTopicSetCaps(id).find(function (x) { return x.id === cap; });
  if (c && !c.blockedByPlugin) {
    return hlFetch('PUT', '/api/topics/' + id + '/caps', { id: c.id, on: !c.on }).then(function () { return hlCapRefresh(id); }, hlFail);
  }
}
A.hlCapToggle = function (d) { return hlCapToggle(d.id); };
A.hlCapReset = function () {
  const id = hlCapTargetId(); if (!id) return;
  const ids = VM.hlTopicConfig(id).resetIds;
  if (!ids.length) return;
  return hlFetch('PUT', '/api/topics/' + id + '/caps', { ids: ids, on: null }).then(function () { return hlCapRefresh(id); }, hlFail);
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
/* 执行: what is running for this topic now and the turns that have ended; plugin sections insert into execution.sections. */
const HL_RUN_TONES = { starting: 'info', running: 'run', completed: 'ok', failed: 'danger', canceled: 'warn' };
const HL_RUN_MEMBER_STATE_KEYS = { running: 'hl.run.mRunning', idle: 'hl.run.mIdle', ended: 'hl.run.mEnded', sealed: 'hl.run.mSealed' };
function hlContextGauge(usage, mark) {
  const used = usage?.contextUsed, size = usage?.contextSize;
  const pct = size && used != null ? Math.round(100 * used / size) : null;
  const at = mark?.at > 0 ? mark.at : null;
  const note = at && mark?.note ? mark.note : '';
  const near = pct != null && at != null && pct >= at - 10;
  const tip = pct == null ? '' : tc('hl.run.contextTip', pct, used.toLocaleString(), size.toLocaleString(), note);
  return {
    near: near, pct: pct == null ? '' : pct + '%', note: note,
    badge: pct == null ? null : { num: pct, at: at, tip: tip, aria: tip },
  };
}
/* A turn opens at its reply. A turn that ended before replies were always stored opens at what it read. */
function hlTurnAddress(topic, turn, mid) {
  const at = turn && turn.anchor !== undefined ? turn.anchor : mid;
  return at ? 'chat-' + topic.id + '/' + at : '';
}
function hlRunTurn(topic, turn, message) {
  const mid = turn.replyId || turn.messageId, status = turn.status || 'running';
  message ||= turn.reply;
  const output = hlTurnOutput(turn, turn.messageId ? turn : null, message), parts = output.parts || [];
  const tools = parts.filter(function (part) { return part.type === 'tool'; }), steps = turn.preview?.steps ?? output.steps;
  const text = turn.preview?.content || output.content || parts.filter(function (part) { return part.type === 'text'; }).map(function (part) { return part.text; }).join(' ');
  const title = hlLine(text, 60) || (status === 'running' ? tc('hl.run.replying')
    : hlReadReceipt(message) ? tc('hl.msg.noText') : message ? tc('hl.msg.noOutput') : tc('hl.run.turnAt', hlMsgTime(turn.startedAt)));
  return {
    key: hlTurnId(turn), turnId: hlTurnId(turn), mid: mid, go: hlTurnAddress(topic, turn, mid), title: title, who: turn.memberId, tone: HL_RUN_TONES[status],
    tools: (steps?.tools ?? tools.length) || '', failed: (steps?.failed ?? tools.filter(function (part) { return part.status === 'failed'; }).length) || '',
    took: turn.endedAt != null ? hlTook(turn.endedAt - turn.startedAt) : tc('hl.run.startedAt', hm(turn.startedAt)),
  };
}
const HL_RUN_SESSION_LABEL_KEYS = { current: 'hl.run.sessCurrent', previous: 'hl.run.sessPrevious', unknown: 'hl.run.sessUnknown' };
const HL_RUN_SESSION_REASON_KEYS = {
  sealed: 'hl.run.sessReasonSealed', threshold: 'hl.run.sessReasonThreshold', session: 'hl.run.sessReasonSession', prompt: 'hl.run.sessReasonPrompt', gone: 'hl.run.sessReasonGone',
  adopted: 'hl.run.sessReasonAdopted', adapter: 'hl.run.sessReasonAdapter', account: 'hl.run.sessReasonAccount', expired: 'hl.run.sessReasonExpired',
};
function hlSessionTitle(session, number) {
  const sealed = session.kind === 'previous' && (session.reason === 'sealed' || session.reason === 'threshold' || session.reason === 'session');
  const full = session.kind === 'previous' && sealed ? 'hl.run.sessSealed' : HL_RUN_SESSION_LABEL_KEYS[session.kind] || 'hl.run.sessUnknown';
  if (number == null) return tc(full);
  const short = session.kind === 'current' ? 'hl.run.sessCurShort' : sealed ? 'hl.run.sessSealedShort' : 'hl.run.sessPrevShort';
  return tc('hl.run.sessNumbered', number, tc(short));
}
function hlRunTurnsMessage(count, known, read) {
  if (!count) return tc('hl.run.sessNoTurns');
  if (known < count && read?.state === 'failed') return tc('hl.run.sessLoadFail');
  if (known) return '';
  return tc(read?.state === 'loaded' ? 'hl.run.sessNoneShown' : 'hl.run.sessLoading');
}
function hlRunSession(topic, participant, session, number, records, messages) {
  const id = session.sessionId, key = hlRunSessionKey(id);
  const foldKey = hlRunSessionFoldKey(topic, participant.memberId, key);
  const turns = records.slice().sort(function (a, b) { return b.startedAt - a.startedAt; }).slice(0, 50)
    .map(function (turn) { return Object.assign(hlRunTurn(topic, turn, messages.get(turn.replyId)), { memberId: participant.memberId, sessionKey: key }); });
  const from = session.firstAt, to = session.lastAt;
  const fromText = from == null ? '' : hlMsgTime(from), toText = to == null ? '' : hlMsgTime(to);
  const time = !fromText ? '' : fromText + (toText && toText !== fromText ? ' – ' + toText : '');
  const title = hlSessionTitle(session, number);
  const kv = [];
  if (session.kind === 'unknown') kv.push({ k: tc('hl.run.kvNote'), v: tc('hl.run.sessUnknownNote') });
  if (session.kind === 'previous' && session.reason && HL_RUN_SESSION_REASON_KEYS[session.reason]) {
    kv.push({ k: tc('hl.run.kvEndReason'), v: tc(HL_RUN_SESSION_REASON_KEYS[session.reason]) });
  }
  if (time) kv.push({ k: tc('hl.run.kvTime'), v: time });
  return {
    memberId: participant.memberId, sessionKey: key, sessionId: id || '',
    copyLabel: id ? tc('hl.run.copySessionId', id) : '',
    foldKey: foldKey, open: hlRunSessionOpen(topic, participant, key),
    title: title, sub: id == null ? tc('hl.run.sessNoIdSub') : '', count: tc('hl.run.turnCount', session.turnCount), kv: kv,
    empty: hlRunTurnsMessage(session.turnCount, records.length, topic.runTurnReads?.get(foldKey)),
    turnsId: foldKey + '-turns', turns: turns,
  };
}
A.hlRunSessionToggle = function (d) {
  const topic = HL.topic, participant = topic?.participants?.find(function (p) { return p.memberId === d.m; });
  if (!participant) return;
  const key = hlRunSessionFoldKey(topic, d.m, d.s), open = hlRunSessionOpen(topic, participant, d.s);
  S.folds[key] = !open;
  if (!open && topic.runTurnReads?.get(key)?.state === 'failed') topic.runTurnReads.delete(key);
  hlRunTouchMember(d.m);
  render(true);
};
function hlParticipantDoing(p) {
  const member = hlMember(p.memberId);
  return [
    tc(HL_RUN_MEMBER_STATE_KEYS[p.state]),
    !member ? tc('hl.run.pRemoved') : !member.enabled ? tc('hl.common.disabled') : !p.eligible ? tc('hl.run.pNotEligible') : '',
    p.adopted ? tc('hl.run.pAdopted') : '',
  ].filter(Boolean).join(' · ');
}
/* Participants in a topic: shares the exact participant snapshot used by the execution panel when loaded. */
function hlTopicParticipants(t) {
  if (!t) return [];
  if (Array.isArray(t.participants) && t.participants.length) {
    return t.participants.map(function (p) {
      const m = hlMember(p.memberId);
      return {
        id: p.memberId, title: m?.name || p.memberId, handle: m ? '@' + m.handle : '',
        doing: hlParticipantDoing(p), live: p.state === 'running',
      };
    });
  }
  return hlPeople(t.id).map(function (m) {
    const st = hlMemberState(t.id, m);
    return { id: m.id, title: m.name, handle: '@' + m.handle, doing: st.doing, live: st.live };
  });
}
function hlRunMember(topic, p, messages, archived) {
  const id = p.memberId, member = hlMember(id), u = p.state === 'sealed' ? {} : p.usage || {}, us = hlUsage(u), gauge = hlContextGauge(u, p.contextMark);
  const running = p.state === 'running', canAct = !archived && !!member?.enabled;
  const groups = hlRunTurnsBySession(topic, p);
  const numbered = p.sessions.filter(function (s) { return s.sessionId != null; }).sort(function (a, b) {
    return ((a.firstAt ?? Infinity) - (b.firstAt ?? Infinity)) || a.sessionId.localeCompare(b.sessionId);
  });
  const numbers = new Map(numbered.map(function (s, i) { return [s.sessionId, i + 1]; }));
  const sessions = p.sessions.map(function (s) {
    return hlRunSession(topic, p, s, numbers.get(s.sessionId), groups.get(s.sessionId) || [], messages);
  });
  const doing = hlParticipantDoing(p);
  return {
    key: 'm:' + id, id: id, removed: !member, who: id, title: member?.name || id, handle: member ? '@' + member.handle : '',
    live: running, doing: doing, gauge: gauge.badge, pct: gauge.pct,
    sessions: sessions,
    canStop: canAct && running, canSeal: canAct && p.eligible && (running || p.state === 'idle' || !!p.sessionId),
    kv: [
      { id: 'usage', k: tc('hl.msg.kvUsage'), v: [us.input != null ? tc('hl.msg.inputTokens', hlK(us.input)) : '',
        us.hit != null ? tc('hl.msg.cacheHitShort', us.hit) : '',
        us.output != null ? tc('hl.msg.outputTokens', hlK(us.output)) : ''].filter(Boolean).join(' · ') },
      { id: 'context', k: tc('hl.msg.kvContext'), v: gauge.pct ? u.contextUsed.toLocaleString() + ' / ' + u.contextSize.toLocaleString() + gauge.note : '' },
      { id: 'session', k: tc('hl.run.kvCurSession'), v: p.state === 'sealed' ? tc('hl.run.sessSealedShort') : '' },
      { id: 'turns', k: tc('hl.run.kvTurns'), v: tc('hl.run.turnCount', p.turnCount) },
    ],
  };
}
VM.hlRun = function () {
  const t = HL.topic;
  if (!t) return { members: [], participantsMessage: tc('hl.run.openTopicFirst') };
  const rawMembers = t.participants || [];
  const memberKeys = rawMembers.map(function (p) { return 'm:' + p.memberId; });
  const members = pdlKeyedList(memberKeys, function (key) {
    HL_RUN_MEMBER_ROW.get(key);
    const p = t.participants?.find(function (x) { return 'm:' + x.memberId === key; });
    return p ? hlRunMember(t, p, new Map(t.messages.map(function (m) { return [m.id, m]; })), hlTopic(t.id)?.archivedAt != null) : null;
  });
  const participantsMessage = t.participants === undefined ? tc('hl.run.loadingParticipants') : t.participants === null ? tc('hl.run.failedParticipants') : members.length ? '' : tc('hl.run.noParticipants');
  const sessionKey = HU.runSessionTopic === t.id && HU.runSessionKey && HU.runSessionKey.indexOf('sess:') === 0 ? HU.runSessionKey : '';
  const parts = sessionKey ? hlSessParts(sessionKey) : null;
  const session = parts ? hlSessInfo(parts.memberId, parts.sessionKey) : null;
  const sess = session ? hlSessModel(sessionKey) : null;
  return { membersId: hlRunMembersId(t), members: members, participantsMessage: participantsMessage,
    sessionKey: sessionKey, sessionPane: !!sess, sessionTitle: session ? session.title : '',
    trajMid: sessionKey, trajFocus: session ? session.title : '',
    traj: sess ? sess.traj : [], trajNone: sess ? sess.trajNone : true, trajEmpty: sess ? sess.trajEmpty : '',
    trajDetail: sess ? sess.trajDetail : { none: true, kv: [], go: '' }, hasTrajDetail: !!(sess && !sess.trajDetail.none) };
};
/* What a member is doing in a topic, and how full its context is. One place decides the words. */
function hlMemberState(tid, m) {
  const t = HL.topic && HL.topic.id === tid ? HL.topic : null, live = t ? Object.keys(t.live).map(function (k) { return t.live[k]; }).filter(function (x) { return x.memberId === m.id; })[0] : null;
  const waiting = hlAttentionItems().find(function (item) { return item.topicId === tid && item.memberWaiting?.memberId === m.id; })?.memberWaiting || null;
  const unreadCount = t ? t.unread.filter(function (u) { return u.memberId === m.id; }).length : 0;
  const inst = HLP.instances.find(function (i) { return i.topicId === tid && i.memberId === m.id; });
  let last = null; if (t) Object.keys(t.turns).forEach(function (k) { const x = t.turns[k]; if (x.memberId === m.id && x.usage && x.usage.contextSize && (!last || x.startedAt > last.startedAt)) last = x; });
  const gauge = hlContextGauge(last?.usage);
  const doing = !m.enabled ? tc('hl.common.disabled') : waiting ? waiting.text : live ? (function () { const tool = live.parts.filter(function (p) { return p.type === 'tool' && p.status === 'running'; }).pop(); return tool ? tc('hl.msg.usingTool', tool.name) : tc('hl.run.replying'); })() : unreadCount ? tc('hl.run.unreadCount', unreadCount) : inst ? tc('hl.run.mIdle') : t && t.messages.some(function (x) { return x.from.kind === 'member' && x.from.id === m.id; }) ? tc('hl.run.idleResume') : tc('hl.run.notCalledYet');
  return { doing: doing, live: !!live, tone: waiting ? 'warn' : live ? 'run' : '', busy: !!(live || waiting), context: gauge.pct ? tc('hl.run.contextBrief', gauge.pct, gauge.note) : '', near: gauge.near, pct: gauge.pct, last: last, session: inst ? inst.sessionId : '' };
}
/* The members that matter in a topic: the ones that have spoken or are at work in it; in a topic nobody has spoken in yet, everyone who could. */
function hlPeople(tid) {
  const t = HL.topic && HL.topic.id === tid ? HL.topic : null, seen = {};
  if (t) { t.messages.forEach(function (m) { if (m.from.kind === 'member') seen[m.from.id] = 1; }); Object.keys(t.live).forEach(function (k) { seen[t.live[k].memberId] = 1; }); }
  const clients = HL.members.filter(function (m) { return m.adapter; });
  const here = clients.filter(function (m) { return seen[m.id]; });
  return here.length ? here : clients.filter(hlWorksHere(tid)).filter(function (m) { return m.enabled; });
}
/* A topic can say who works in it: then only they are offered there. A topic that names nobody offers everyone. */
function hlWorksHere(tid) { const only = (hlTopic(tid) || {}).members; return function (m) { return !only || !only.length || only.indexOf(m.id) >= 0; }; }
function hlRecipients(tid) {
  return HL.members.filter(hlWorksHere(tid)).filter(function (m) { return m.canReceive; });
}
function hlMentionAllMembers(topic, available) {
  const seen = new Set(), participants = new Set();
  topic.messages.forEach(function (m) {
    if (m.from.kind === 'member') seen.add(m.from.id);
    m.to.forEach(function (id) { seen.add(id); });
  });
  if (Array.isArray(topic.participants)) {
    topic.participants.forEach(function (p) { if (hlMember(p.memberId)) participants.add(p.memberId); });
  } else {
    topic.messages.forEach(function (m) { if (m.from.kind === 'member') participants.add(m.from.id); });
    Object.values(topic.live).forEach(function (turn) { participants.add(turn.memberId); });
  }
  return available.filter(function (member) { return participants.has(member.id) || (!member.adapter && seen.has(member.id)); });
}
function hlMentionItems(q) {
  q = q.toLowerCase();
  const topic = HL.topic;
  const available = hlRecipients(topic?.id);
  // A plugin member can opt out of the owner's @ suggestions; a typed line-leading @ still reaches it.
  const items = available.filter(function (m) { return m.suggest !== false && (m.handle.toLowerCase().startsWith(q) || m.name.toLowerCase().includes(q)); });
  if (hlMentionSyntax && topic && 'all'.startsWith(q)) {
    const group = hlMentionAllMembers(topic, available);
    if (group.length >= 2) items.push({ id: '@all', handle: 'all', name: tc('hl.chat.mentionAllName'), group: group });
  }
  return items;
}
function hlComposerCandidates(p) {
  return p.kind === 'topic' ? VM.hlTopicPicker({ q: p.q, parent: p.parent }) : { items: hlMentionItems(p.q) };
}
VM.hlPop = function () {
  const p = HU.pop;
  if (!p) return { items: [] };
  const { items: choices, heading, empty } = hlComposerCandidates(p);
  const topic = p.kind === 'topic';
  const items = choices.map(function (m, i) {
    const row = { id: m.id, sel: i === p.i, act: 'hlComposerPick' };
    if (topic) return { ...row, ...m };
    if (m.group) return { ...row, icon: 'users', title: m.name, handle: '@all', sub: tc('hl.chat.mentionAllSub', m.group.length) };
    return { ...row, who: m.id, title: m.name, handle: '@' + m.handle, model: hlMemberModel(m) };
  });
  if (topic) return { label: tc('hl.chat.popPickTopic'), heading: heading, items: items, empty: empty };
  return { label: tc('hl.chat.popPickMember'), items: items };
};
A.hlChatSearchToggle = function () {
  if (S.chatSearchOpen) return popClose('hl.search');
  S.chatSearchOpen = true;
  if (HL.topic && HL.topic.participants === undefined) hlParticipantsRead(HL.topic);
  render(true);
  focusField('hl-chat-search');
};
A.hlChatSearchClose = function () {
  hlChatFindCancel();
  S.chatSearchOpen = false;
  labelSearchClear('chat');
  render(true);
};
A.hlChatFindGo = function (d) {
  if (!hlChatFindModel()?.hits.some(function (hit) { return hit.id === d.mid && hit.topicId === d.tid; })) return;
  return hlOpen('#chat-' + d.tid + '/' + d.mid);
};
A.hlChatFindMore = function () {
  const job = HL_CHAT_FIND;
  if (!job || !hlChatFindCurrent(job) || job.loading || !(job.more || job.failed)) return;
  hlChatFindRead(job);
  render(true);
};
A.hlPopClose = function () { HU.pop = null; popRefresh('hl.pop'); };
function hlIsComposerPicker(p) { return p?.kind === 'mention' || p?.kind === 'topic'; }
function hlComposerPickerClose(input) {
  const p = HU.pop;
  if (!hlIsComposerPicker(p) || (input && input !== p.input)) return false;
  hlPopPress = 0;
  A.hlPopClose();
  return true;
}
/* An attachment or a candidate goes at the caret. Picking replaces the @… or #… being typed. */
function hlInsert(input, text, from) {
  const draft = hlComposerDraft(input), el = document.getElementById(input);
  if (hlComposerSending(draft)) return;
  if (el && from == null) hlDraftMarkSelection(el);
  const v = el ? el.value : draft ? draft.text : HU.newText, caret = el && el.selectionStart != null ? el.selectionStart : v.length, start = from == null ? caret : from;
  if (text.includes(HL_MENTION_MARK) && /[a-z0-9_]/i.test(v.charAt(start - 1))) text = ' ' + text;
  const next = v.slice(0, start) + text + v.slice(caret);
  hlSaveComposerText(input, next);
  hlComposerPickerClose(input);
  render(true);
  const again = document.getElementById(input);
  if (again) {
    if (again.value !== next) {
      again.value = next;
      hlPaintDraftMarks(again);
    }
    focusField(input, start + text.length);
  }
}
function hlCheckComposerPicker(ta, e) {
  const pos = ta.selectionStart;
  if (e.isComposing || e.inputType === 'insertFromPaste' || pos !== ta.selectionEnd) return hlComposerPickerClose(ta.id);
  const before = ta.value.slice(0, pos);
  // A matching # query comes after any bare @ (including full-width ＠ from Chinese IMEs) in the same run of text.
  const m = /(?<![\w#\\])(#)([^\s@#＠\u2063]*)$/.exec(before) || /(?<![\w@＠])([@＠])([^\s@＠\u2063]*)$/.exec(before);
  if (!m) return hlComposerPickerClose(ta.id);
  const [, trigger, q] = m;
  if (trigger === '#' && m.index === before.lastIndexOf('\n') + 1 && ta.value[m.index + 1] === ' ') return hlComposerPickerClose(ta.id);
  const kind = trigger === '#' ? 'topic' : 'mention';
  if (kind === 'mention') {
    const topic = HL.topic;
    const loading = topic && 'all'.startsWith(q.toLowerCase()) && !Array.isArray(topic.participants);
    if (loading && !topic.participantsReading) hlParticipantsRead(topic);
    if (!hlMentionItems(q).length && !loading) return hlComposerPickerClose(ta.id);
  }
  spotOpen('caret', ta.parentElement, caretRect(ta), function (spot) {
    popAnchor('hl.pop', spot);
    HU.pop = { kind: kind, trigger: trigger, input: ta.id, q: q, start: m.index, parent: '', i: 0 };
    popRefresh('hl.pop');
  });
}
function hlMentionText(member) { return '@' + member.handle + HL_MENTION_MARK + ' '; }
function hlTopicMarkText(topic, draft, currentText) {
  return '#' + HL_MENTION_MARK + hlTopicRefLabel(hlDraftTopicRefs(draft), topic, currentText) + HL_MENTION_MARK + ' ';
}
function hlComposerPickerAt(el, p) {
  const end = p.start + p.q.length + 1;
  const trigger = p.trigger || (p.kind === 'topic' ? '#' : '@');
  return el.selectionStart === end && el.selectionEnd === end && el.value.slice(p.start, end) === trigger + p.q;
}
function hlComposerPick(p, item) {
  const el = document.getElementById(p.input);
  if (!el || !hlComposerPickerAt(el, p)) return;
  if (p.kind === 'topic') return hlInsert(p.input, hlTopicMarkText(item, hlComposerDraft(p.input), el.value), p.start);
  if (!item.group) return hlInsert(p.input, hlMentionText(item), p.start);
  const { targets } = hlMentionSyntax.mentions.parse('@all', item.group.map(hlMentionCandidate));
  const text = targets.map(function (id) { return hlMentionText(hlMember(id)); }).join('');
  hlInsert(p.input, text, p.start);
}
A.hlComposerPick = function (d) {
  const p = HU.pop;
  if (!hlIsComposerPicker(p)) return;
  const item = hlComposerCandidates(p).items.find(function (m) { return m.id === d.id; });
  if (item) hlComposerPick(p, p.kind === 'topic' ? hlTopic(item.id) : item);
};
A.hlMentionAdd = function (d) {
  const m = hlMember(d.id);
  if (m?.canReceive && hlWorksHere(HL.topic?.id)(m)) hlInsert(HL_COMPOSE_INPUT, hlMentionText(m), null);
};
function hlComposerPickerKey(e) {
  const p = HU.pop;
  if (!hlIsComposerPicker(p) || e.target.id !== p.input || e.isComposing || e.shiftKey) return false;
  if (!['Enter', 'Tab', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(e.key)) return false;
  const { items, up } = hlComposerCandidates(p);
  const topic = p.kind === 'topic';
  const item = items[p.i];
  if (item && (e.key === 'Enter' || (!topic && e.key === 'Tab'))) {
    e.preventDefault();
    hlComposerPick(p, topic ? hlTopic(item.id) : item);
    return true;
  }
  const next = keyStep(e, p.i, items.length, { wrap: true, flip: true });
  if (next != null) p.i = next;
  else if (topic && !p.q && !e.metaKey && !e.ctrlKey && !e.altKey) {
    if (e.key === 'ArrowRight' && item?.chev) {
      p.parent = item.id;
      p.i = 0;
    } else if (e.key === 'ArrowLeft' && up !== null) {
      const previous = p.parent;
      p.parent = up;
      p.i = Math.max(0, hlComposerCandidates(p).items.findIndex(function (t) { return t.id === previous; }));
    } else return false;
  } else return false;
  e.preventDefault();
  popRefresh('hl.pop');
  return true;
}
function hlComposerPickerCheckCaret(el) {
  const p = HU.pop;
  if (hlIsComposerPicker(p) && el?.id === p.input && !hlComposerPickerAt(el, p)) hlComposerPickerClose();
}
document.addEventListener('selectionchange', function () {
  hlComposerPickerCheckCaret(document.activeElement);
});
let hlPopPress = 0;
document.addEventListener('pointerdown', function (e) {
  if (e.target?.closest?.('[data-pop="hl.pop"]')) hlPopPress = Date.now();
}, true);
document.addEventListener('focusout', function (e) {
  if (!hlIsComposer(e.target.id) || RENDERING) return;
  if (e.relatedTarget?.closest?.('[data-pop="hl.pop"]')) return;
  if (hlPopPress && Date.now() - hlPopPress < 400) return;
  hlComposerPickerClose();
});
document.addEventListener('compositionend', function (e) {
  if (hlIsComposer(e.target.id)) hlCheckComposerPicker(e.target, e);
});
/* Typing: save the draft a moment later and open any candidates at the caret. */
const hlDraftSaves = new Map();
function hlDraftSlot(topic) {
  return topic.draft ||= { text: '', replyTo: null, quote: null, refs: [] };
}
async function hlDraftRevision(topic, slot) {
  if (slot.revision === undefined) {
    const draft = await hlFetch('GET', '/api/topics/' + topic.id + '/draft');
    // The normal read also returns the revision of an empty draft.
    // An editor without a revision can start from an empty slot.
    if (!draft.text && !(draft.refs && draft.refs.length)) slot.revision = draft.revision;
  }
  return slot.revision;
}
function hlDraftUpsertLocal(topicId, text, revision, replyTo, quote, refs) {
  const rid = replyTo || null, qid = quote || null, list = Array.isArray(refs) ? refs : [];
  const hasContent = Boolean(String(text || '').trim() || list.length);
  const idx = HL.drafts.findIndex(function (d) { return typeof d !== 'string' && d.topicId === topicId; });
  if (idx >= 0 && HL.drafts[idx].revision > revision) return;
  if (!hasContent) { if (idx >= 0) HL.drafts.splice(idx, 1); return; }
  const entry = { topicId: topicId, replyTo: rid, quote: qid, refs: list, revision: revision, text: text, updatedAt: Date.now() };
  if (idx >= 0) HL.drafts[idx] = entry; else HL.drafts.unshift(entry);
  return entry;
}
function hlCancelDraftSave(topicId) {
  const job = hlDraftSaves.get(topicId);
  if (!job) return;
  clearTimeout(job.timer);
  hlDraftSaves.delete(topicId);
  return job.save;
}
function hlDraftSchedule(topic, text, opts) {
  if (!topic) return;
  const stored = hlSerializeTopicMarks(text, topic, true);
  const slot = hlDraftSlot(topic);
  const active = HL.topic === topic;
  const replyTo = active ? (HU.floor ? (HU.floor.mid || HU.floor.thread || null) : null) : (slot.replyTo || null);
  const quote = active ? (!replyTo && HU.quote ? HU.quote : null) : (!replyTo ? (slot.quote || null) : null);
  const refs = active ? hlComposeRefs(topic.id).slice() : (slot.refs || []).slice();
  slot.text = stored;
  slot.replyTo = replyTo;
  slot.quote = quote;
  slot.refs = refs;
  const edit = slot.edit = (slot.edit || 0) + 1;
  const entry = hlDraftUpsertLocal(topic.id, stored, slot.revision ?? 0, replyTo, quote, refs);
  if (entry) entry.pending = true;
  hlCancelDraftSave(topic.id);
  const write = async function () {
    if (slot.edit !== edit) return;
    const revision = await hlDraftRevision(topic, slot);
    if (revision === undefined || slot.edit !== edit) return;
    if (topic.attach?.length) {
      hlStageDraftAttachments(topic.id, hlAttachmentsInText(topic.attach, stored), revision + 1);
    }
    const saved = await hlFetch('PUT', '/api/topics/' + topic.id + '/draft', {
      revision: revision, text: stored, replyTo: replyTo, quote: quote, refs: refs,
    });
    if (saved.conflict) return;
    slot.revision = saved.revision;
    if (slot.edit === edit) {
      slot.replyTo = saved.replyTo ?? null;
      slot.quote = saved.quote ?? null;
      slot.refs = Array.isArray(saved.refs) ? saved.refs.slice() : refs;
    }
    if (entry && entry.revision < saved.revision) entry.revision = saved.revision;
    const currentEntry = HL.drafts.find(function (d) { return typeof d !== 'string' && d.topicId === topic.id; });
    if (currentEntry && currentEntry.pending && currentEntry.revision < saved.revision) {
      currentEntry.revision = saved.revision;
    }
  };
  const run = function () {
    return (opts?.inQueue ? write() : hlDraftWrite(topic.id, write))
      .finally(function () { if (entry) delete entry.pending; })
      .catch(function () {});
  };
  if (opts?.inQueue) return run();
  const save = function () {
    hlCancelDraftSave(topic.id);
    return run();
  };
  if (opts?.immediate) return save();
  hlDraftSaves.set(topic.id, { save: save, timer: setTimeout(save, 600) });
}
function hlDraftHasPendingSave(topicId) {
  return hlDraftSaves.has(topicId);
}
function hlDraftFlushTopic(topicId) {
  hlDraftSaves.get(topicId)?.save();
}
function hlDraftFlush() {
  for (const { save } of hlDraftSaves.values()) save();
}
function hlDraftEntries() {
  return HL.drafts.filter(hlDraftHasContent).map(function (draft) {
    return Object.assign({}, draft, { cachedAttachments: hlReadCachedAttachments(draft.topicId).map(function (file) { return { path: file.path }; }) });
  });
}
let HL_DRAFT_ENTRIES_READ = 0;
function hlDraftSnapshot() {
  return {
    before: new Map(HL.drafts.map(function (d) { return [d.topicId, [d, d.revision]]; })),
    writing: new Set([...hlDraftWrites.keys(), ...hlDraftSaves.keys()]),
  };
}
function hlDraftReconcile(drafts, snap) {
  const local = new Map(HL.drafts.map(function (d) { return [d.topicId, d]; }));
  const byTopic = new Map((drafts || []).map(function (d) { return [d.topicId, d]; }));
  const writing = new Set(snap ? snap.writing : []);
  for (const id of hlDraftWrites.keys()) writing.add(id);
  for (const id of hlDraftSaves.keys()) writing.add(id);
  // A server snapshot or push must not overwrite a local edit, send, clear, or higher revision.
  for (const id of new Set([...(snap ? snap.before.keys() : []), ...local.keys(), ...writing])) {
    const old = snap?.before.get(id), d = local.get(id), server = byTopic.get(id);
    const localMoved = snap ? (old?.[0] !== d || old?.[1] !== d?.revision) : false;
    const localNewer = !!(d && server && d.revision > server.revision);
    if (!writing.has(id) && !d?.pending && !localMoved && !localNewer) continue;
    if (d) byTopic.set(id, d); else byTopic.delete(id);
  }
  HL.drafts = Array.from(byTopic.values()).sort(function (a, b) { return (b.updatedAt || 0) - (a.updatedAt || 0); });
  return HL.drafts;
}
function hlRefreshDraftEntries(signal) {
  const read = ++HL_DRAFT_ENTRIES_READ;
  const snap = hlDraftSnapshot();
  return hlFetch('GET', '/api/drafts', undefined, signal).then(function (drafts) {
    if (read !== HL_DRAFT_ENTRIES_READ || signal.aborted) return;
    hlDraftReconcile(drafts, snap);
  });
}
function hlDraftClearNow(topicId) {
  const wasSending = hlTopicSending(topicId);
  const initialTopic = !wasSending && HL.topic?.id === topicId ? HL.topic : null;
  const initialSlot = initialTopic && hlDraftSlot(initialTopic);
  const initialEdit = initialSlot?.edit;
  if (!wasSending) {
    hlCancelDraftSave(topicId);
    hlDraftUpsertLocal(topicId, '', Infinity, null, null, []);
    hlAttachKeep(topicId, []);
    delete HU.composeRefs[topicId];
  }
  return hlDraftWrite(topicId, async function () {
    const t = wasSending ? (HL.topic?.id === topicId ? HL.topic : null) : initialTopic;
    const slot = wasSending ? (t && hlDraftSlot(t)) : initialSlot;
    const edit = wasSending ? slot?.edit : initialEdit;
    if (wasSending) hlCancelDraftSave(topicId);
    await hlFetch('DELETE', '/api/topics/' + topicId + '/draft');
    if (slot) delete slot.revision;
    if (!slot || slot.edit === edit) {
      hlDraftUpsertLocal(topicId, '', Infinity, null, null, []);
      hlAttachKeep(topicId, []);
      delete HU.composeRefs[topicId];
      if (slot) {
        slot.text = '';
        slot.replyTo = null;
        slot.quote = null;
        slot.refs = [];
        t.text = '';
        t.attach = [];
        t.topicRefs?.clear();
        if (HL.topic === t) { HU.floor = null; HU.quote = ''; hlComposerSyncInput(); }
      }
    }
    render(true);
  }).catch(hlFail);
}
/* On the composer's top edge, at its left: the members at work in this topic, and nobody else — with no turn running
   there is nothing there. Each avatar pulses with the one on its reply. A capsule opens to say what the member is
   doing; it goes to the reply being written, names the member in the composer, stops its turn. */
function hlRunners(live, name) {
  return live.map(function (turn) {
    const tool = turn.parts.filter(function (p) { return p.type === 'tool' && p.status === 'running'; }).pop(), last = turn.parts[turn.parts.length - 1];
    const state = tool ? tc('hl.composer.usingTool', tool.name) : last && last.type === 'thinking' ? tc('hl.composer.thinking') : tc('hl.composer.replying'), who = name(turn.memberId);
    return { who: turn.memberId, mid: turn.messageId, state: state, tip: who + ' ' + state, atLabel: '@ ' + who, stopLabel: tc('hl.composer.stopWho', who) };
  });
}
A.hlStopOne = function (d) { const t = HL.topic; if (t) hlFetch('POST', '/api/topics/' + t.id + '/stop', { memberId: d.id }).catch(hlFail); };
function hlComposerTyped(e) {
  const ta = e.target, draft = hlComposerDraft();
  if (hlComposerSending(draft)) {
    ta.value = draft ? (draft.text || '') : HU.newText;
    hlPaintDraftMarks(ta);
    return;
  }
  hlSaveComposerText(ta.id, ta.value);
  hlPaintDraftMarks(ta);
  hlCheckComposerPicker(ta, e);
}
INPUTS.hlCompose = hlComposerTyped;

/* ── other pages: each reads what it shows when it opens, and again after one of its actions ── */
const HLP = { adapters: null, instances: [], config: null, plugins: [] };
STATE_ROOTS.hl = function () { return HU; };
/* The clients the host supports (with the latest probe of each), the host's directories, the injection points and
   the npm install jobs: each pushed in its query's shape and read when a page first needs it. */
const HL_ADAPTERS = hlResource('adapters', { key: function (a) { return a.name; }, resident: true, read: function () { return hlFetch('GET', '/api/adapters'); } });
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
HL_PLUGIN_JOB_LIST.on(hlPluginJobsHeld);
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
        HL_HOST_PATHS.load(),
        hlFetch('GET', '/api/host/storage/clean')
      ]).then(function (r) {
        HLP.storage = r[1];
        const fetched = r[3] && r[3].job ? r[3].job : null;
        if (fetched && (!HLP.storageClean || HLP.storageClean.id !== fetched.id || hlStorageCleanActive(HLP.storageClean))) {
          HLP.storageClean = fetched;
        } else if (!fetched) {
          HLP.storageClean = null;
        }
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
/* Reading starts when a page is opened from its entry; drawing happens with what is there. */
const HL_SEEN = {};
function hlEnsure(what) { if (HL_SEEN[what] === S.route + ':' + NAV.seq) return; HL_SEEN[what] = S.route + ':' + NAV.seq; setTimeout(function () { hlReload(what).catch(hlFail); }, 0); }
BADGES.hlPanelChat = function () {
  if (!HL.topic || hlStreamVisible(HL.topic.id)) return 0;
  const tid = HL.topic.id;
  const n = hlAttentionItems().filter(function (item) { return item.topicId === tid; }).length;
  return n || (hlNavUnread(tid));
};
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
VM.hlMembers = function () {
  const id = S.route === 'member' && navArg('p');
  const identity = id && hlIdentity(id), member = hlHasMemberSettings(identity) ? identity : null;
  const ownerDetail = member === HL.owner;
  if (!id || (member && !ownerDetail)) {
    hlEnsure('members');
    hlEnsure('instances');
  }
  const list = id ? 'hl-member-' + id : 'hl-members';
  if (member?.adapter && !Object.hasOwn(S.folds, FOLD_ROW + list)) S.folds[FOLD_ROW + list] = id;
  const members = id ? (member && !ownerDetail ? [member] : []) : HL.members.filter(hlHasMemberSettings).sort(hlCompareMemberSettings);
  const me = id ? (ownerDetail ? member : null) : HL.owner;
  const adapters = HLP.adapters || [], on = hlRecipients(), def = hlDefaultMember();
  const ago = function (ms) { const s = Math.round((Date.now() - ms) / 1000); return s < 90 ? tc('hl.members.sec', s) : s < 5400 ? tc('hl.members.min', Math.round(s / 60)) : tc('hl.members.hour', Math.round(s / 3600)); };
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
          busy: i.busy, state: i.busy ? tc('hl.members.busy') : tc('hl.members.idle', ago(i.lastUsedAt)),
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
    color: template.color, avatarPath: template.avatarPath };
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
/* 能力扩展: every plugin of the host, the built-in ones included, grouped by the kind each one says it is. */
/* 能力扩展 / Skill / MCP: one page for the three, a list on the left and what the chosen one is on the right. Which of the three it shows comes from the route. */
const HL_EXT_CATALOG_PAGE = 20;
function hlExtItems() {
  const sep = tc('hl.common.sepList');
  return HLP.plugins.filter(function (p) { return !p.core; }).map(function (p) {
    const on = (HLP.hooks || []).filter(function (h) { return h.by.some(function (x) { return x.plugin === p.name; }); });
    const source = p.source?.kind === 'local-directory' ? tc('hl.ext.srcLocalDir', p.source.path) :
      p.source?.kind === 'npm' ? tc('hl.ext.srcNpm', p.source.package) : p.source ? tc('hl.ext.srcArchive', p.source.filename) : '';
    const overrideNote = p.overrides === 'builtin' ? tc('hl.ext.overrideBuiltin') : '';
    return { key: 'p:' + p.name, name: p.name, package: p.source?.kind === 'npm' ? p.source.package : '', icon: p.icon || '', category: p.group || (p.external ? tc('hl.ext.grpExternal') : ''), group: p.external ? tc('hl.ext.grpExternal') : p.group || tc('hl.ext.grpOther'), title: p.title || p.name, sub: p.about || (p.provides.length ? tc('hl.ext.provides', p.provides.join(sep)) : ''), on: !!p.enabled, foundation: p.foundation, canToggle: !p.foundation, switchLabel: tc('hl.common.enabled'),
      tone: p.state === 'failed' ? 'danger' : p.state === 'starting' ? 'warn' : '', state: p.state === 'failed' ? tc('hl.ext.stFailed') : p.state === 'starting' ? tc('hl.ext.stStarting') : p.state === 'stopped' && (p.enabled || p.foundation) ? tc('hl.ext.stStopped') : '',
      external: p.external, canUpdate: p.source?.kind === 'local-directory', canCheckUpdate: p.source?.kind === 'npm',
      canReload: p.external && p.state === 'started',
      overrideNote: overrideNote, removeLabel: tc(overrideNote ? 'hl.ext.restoreBuiltin' : 'hl.common.uninstall'),
      hasConfig: p.hasConfig, updatedAt: p.updatedAt, installInfo: [overrideNote, p.version && tc('hl.ext.version', p.version), source].filter(Boolean).join(' · '),
      about: p.about || '', error: p.state === 'failed' ? p.error : '', note: [p.name, p.provides.length ? tc('hl.ext.provides', p.provides.join(sep)) : ''].filter(Boolean).join(' · '),
      parts: !on.length ? [] : [{ title: tc('hl.ext.secHooks'), rows: on.map(function (h) { const x = h.by.find(function (y) { return y.plugin === p.name; }); return { key: h.name, title: h.title, sub: (x.title || tc('hl.common.noDesc')) + (x.when ? ' — ' + x.when : '') }; }) }] };
  });
}
function hlExtCatalogEntries(installedByPkg, installedById) {
  const report = HLP.pluginCatalog;
  const sources = report?.sources || [];
  const seen = new Set();
  const entries = [];
  const byId = new Map();
  const byPkg = new Map();
  const failed = [];
  sources.forEach(function (src) {
    if (src.error) failed.push(src);
    (src.plugins || []).forEach(function (p) {
      if (!p || !p.package || seen.has(p.package)) return;
      seen.add(p.package);
      const id = typeof p.id === 'string' ? p.id.trim() : '';
      const installedPlugin = installedByPkg.get(p.package) || (id && installedById ? installedById.get(id) : null) || null;
      const title = p.name || id || p.package;
      const sub = p.description || '';
      const iconUrl = typeof p.icon === 'string' && p.icon.trim() ? p.icon.trim() : '';
      const entry = {
        key: 'c:' + p.package,
        pickKey: installedPlugin ? installedPlugin.key : 'c:' + p.package,
        id: id,
        package: p.package,
        name: p.name || '',
        title: title,
        sub: sub,
        description: p.description || '',
        icon: iconUrl,
        glyph: iconUrl || 'puzzle',
        source: src.address,
        installed: !!installedPlugin,
        install: !installedPlugin,
        installedPlugin: installedPlugin,
      };
      entries.push(entry);
      if (id && !byId.has(id)) byId.set(id, entry);
      if (!byPkg.has(p.package)) byPkg.set(p.package, entry);
    });
  });
  entries.sort(function (a, b) { return Number(a.installed) - Number(b.installed); });
  return { report: report, sources: sources, failed: failed, entries: entries, byId: byId, byPkg: byPkg };
}
VM.hlExt = function () {
  hlEnsure('settings'); hlEnsure('hooks'); hlEnsure('pluginCatalog'); hlEnsure('pluginJobs');
  const q = HU.extQ.plugins.trim().toLowerCase(), all = hlExtItems(), want = HU.extSel.plugins;
  const installedByPkg = new Map(), installedById = new Map();
  all.forEach(function (x) {
    if (x.package) installedByPkg.set(x.package, x);
    if (x.name) installedById.set(x.name, x);
  });
  const catalog = hlExtCatalogEntries(installedByPkg, installedById);
  let installedSel = all.find(function (x) { return x.key === want; }) || all.find(function (x) { return want && want.startsWith('p:') && x.name === want.slice(2); }) || null;
  let catalogSel = null;
  if (!installedSel && want && want.startsWith('c:')) {
    const pkg = want.slice(2);
    const matchedCatalog = catalog.entries.find(function (x) { return x.package === pkg; }) || null;
    installedSel = installedByPkg.get(pkg) || matchedCatalog?.installedPlugin || null;
    if (!installedSel) catalogSel = matchedCatalog;
  }
  const activeKey = installedSel ? installedSel.key : catalogSel ? catalogSel.key : '';

  const installedGlyph = function (x) {
    const catalogIcon = (x.package && catalog.byPkg.get(x.package)?.icon) || catalog.byId.get(x.name)?.icon || '';
    return x.icon || catalogIcon || 'puzzle';
  };
  const matches = all.filter(function (x) {
    return q ? (x.title + ' ' + x.sub + ' ' + x.name + ' ' + x.package + ' ' + x.category + ' ' + x.group).toLowerCase().includes(q) : !x.foundation || x.overrideNote;
  });
  const installedItems = matches.slice().sort(function (a, b) { return Number(!a.external) - Number(!b.external); }).map(function (x) {
    return Object.assign({}, x, { cur: x.key === activeKey, glyph: installedGlyph(x) });
  });

  // Installed plugins are listed above; the recommendations only offer what is not installed yet.
  const catalogMatches = catalog.entries.filter(function (x) {
    return !x.installed && (!q || (x.title + ' ' + x.id + ' ' + x.package + ' ' + x.description + ' ' + x.source).toLowerCase().includes(q));
  });
  const limit = Math.max(HL_EXT_CATALOG_PAGE, Number(HU.extCatalogLimit) || HL_EXT_CATALOG_PAGE);
  const catalogItems = catalogMatches.slice(0, limit).map(function (x) {
    return Object.assign({}, x, { cur: x.pickKey === activeKey });
  });
  const catalogMore = catalogMatches.length > catalogItems.length;
  const catalogPending = !!HLP.pluginCatalogPending;
  const catalogInitialLoading = catalogPending && !catalog.report;
  const allSourcesFailed = !catalog.report?.error && catalog.sources.length > 0 && catalog.failed.length === catalog.sources.length && catalog.entries.length === 0;
  const catalogError = catalog.report?.error || (allSourcesFailed ? catalog.failed.map(function (s) { return s.address + '：' + s.error; }).join('；') : '');
  const catalogPartial = !catalogError && catalog.failed.length > 0 ? tc('hl.ext.catalogPartial', catalog.failed.length) : '';
  const catalogEmpty = !catalog.report || catalog.sources.length === 0 ? tc('hl.ext.noCatalog') : q ? tc('hl.ext.catalogNoMatch') : catalog.entries.length ? tc('hl.ext.catalogAllInstalled') : tc('hl.ext.emptyCatalog');
  const hasInstalled = matches.length > 0;
  const showCatalog = catalogInitialLoading || !!catalogError || catalogMatches.length > 0 || !q;
  const showCatalogList = !catalogInitialLoading && !catalogError && (catalogMatches.length > 0 || !q);

  let sel = null;
  if (installedSel) {
    const group = hlConfigGroup('plugin:' + installedSel.name);
    const page = PLUG_INDEX.get(installedSel.name)?.configAddress;
    const manifest = hlRegistrationGroup(group, 'manifest');
    const hosted = hlRegistrationGroup(group, 'runtime');
    const catalogMatch = catalog.byId.get(installedSel.name) || null;
    const switchNpmPackage = installedSel.external && !installedSel.package && catalogMatch ? catalogMatch.package : '';
    sel = Object.assign({}, installedSel, {
      glyph: installedGlyph(installedSel),
      isCatalog: false,
      canInstallCatalog: false,
      canSwitchToNpm: !!switchNpmPackage,
      switchNpmPackage: switchNpmPackage,
      catalogMeta: [],
      configGroup: manifest,
      configAddress: page || (hosted ? 'system/' + encodeURIComponent(installedSel.name) : ''),
      parts: (installedSel.parts || []).map(function (p, i) {
        return {
          title: p.title,
          listId: 'hl-ext-part-' + i,
          rows: p.rows.map(function (r) { return Object.assign({ sub: '', state: '', act: '', go: '', mcp: '', tool: '' }, r); }),
          hasRows: p.rows.length > 0,
          empty: p.rows.length ? '' : p.empty || '',
          actLabel: '', actBusy: false, actName: '',
        };
      }),
    });
  } else if (catalogSel) {
    sel = {
      key: catalogSel.key,
      name: catalogSel.package,
      package: catalogSel.package,
      title: catalogSel.title,
      category: '',
      glyph: catalogSel.glyph,
      sub: '',
      installInfo: tc('hl.ext.catalogSource', catalogSel.source),
      about: catalogSel.description || '',
      error: '',
      note: '',
      external: false,
      canToggle: false,
      canUpdate: false,
      canCheckUpdate: false,
      canReload: false,
      configGroup: null,
      configAddress: '',
      parts: [],
      isCatalog: true,
      canInstallCatalog: true,
      canSwitchToNpm: false,
      switchNpmPackage: '',
      catalogMeta: [
        { k: tc('hl.ext.npmPackage'), v: catalogSel.package, copy: true, mono: true },
        { k: tc('hl.ext.catalogFrom'), v: catalogSel.source, mono: true },
        { k: tc('hl.ext.catalogInstallVia'), v: 'npm Registry (@latest)' },
      ],
    };
  }

  return {
    title: tc('hl.ext.pluginsTitle'),
    help: tc('hl.ext.pluginsHelp'),
    canInstall: true,
    q: HU.extQ.plugins,
    installedItems: installedItems,
    installedCount: installedItems.length,
    hasInstalled: hasInstalled,
    showCatalog: showCatalog,
    showCatalogList: showCatalogList,
    catalogPending: catalogPending,
    catalogInitialLoading: catalogInitialLoading,
    catalogError: catalogError,
    catalogPartial: catalogPartial,
    catalogEmpty: catalogEmpty,
    catalogItems: catalogItems,
    catalogCount: catalog.report && !catalogError ? catalogMatches.length : null,
    catalogMore: catalogMore,
    none: !hasInstalled && !showCatalog,
    jobs: hlPluginJobItems(),
    picked: !!sel,
    sel: sel,
  };
};
PAGES.plugins = function () { return pdlView('page.ext'); };
A.hlConfigGo = function (d) { if (d.address) return hlOpen(d.address); };
INPUTS.hlExtQ = function (e) { HU.extQ.plugins = e.target.value; HU.extCatalogLimit = HL_EXT_CATALOG_PAGE; render(true); };
A.hlExtPick = function (d) {
  const key = d.k || '';
  HU.extSel.plugins = key;
  history.replaceState(null, '', key.startsWith('p:') ? '#plugins/' + encodeURIComponent(key.slice(2)) : '#plugins');
  render(true);
  d.after?.();
};
A.hlExtBack = function () {
  HU.extSel.plugins = '';
  history.replaceState(null, '', '#plugins');
  render(true);
};
A.hlExtCatalogMore = function () {
  HU.extCatalogLimit = Math.max(HL_EXT_CATALOG_PAGE, Number(HU.extCatalogLimit) || HL_EXT_CATALOG_PAGE) + HL_EXT_CATALOG_PAGE;
  render(true);
};
A.hlExtCatalogRefresh = function () {
  HU.extCatalogLimit = HL_EXT_CATALOG_PAGE;
  return hlReload('pluginCatalog').catch(hlFail);
};

function hlPluginPath(name) { return '/api/plugins/' + encodeURIComponent(name); }
function hlPluginInstall(send) {
  const finish = function (detail) {
    if (S.route === 'plugins') {
      A.hlExtPick({ k: 'p:' + detail.name });
      return hlReload('settings');
    }
  };
  return send(false).then(finish, function (error) {
    if (error.status !== 409) throw error;
    dialog({ title: tc('hl.ext.overwriteTitle'), text: h(error.message), ok: tc('hl.ext.overwriteOk'), danger: false, on: function () {
      return send(true).then(finish);
    } });
  });
}
A.hlPluginDirectory = function () {
  hlDirPick(tc('hl.ext.installDirTitle'), function (path) {
    return hlPluginInstall(function (replace) {
      return hlFetch('POST', '/api/plugins/install', { source: { kind: 'local-directory', path: path }, replace: replace });
    });
  });
};
A.hlPluginArchive = function () {
  return hlPickFileSources({ title: tc('hl.ext.installArchiveTitle'), accept: '.tgz,.tar.gz' }).then(function (picked) {
    const source = picked[0];
    if (!source) return;
    return hlPluginInstall(function (replace) {
      if (source.path) return hlFetch('POST', '/api/plugins/install', { source: { kind: 'local-archive', path: source.path }, replace: replace });
      const query = new URLSearchParams({ filename: source.file.name });
      if (replace) query.set('replace', '1');
      return hlRequest('POST', '/api/plugins/install/archive?' + query, { headers: { 'content-type': 'application/octet-stream' }, body: source.file });
    });
  }).catch(hlFail);
};
A.hlPluginNpm = function () {
  dialog({ title: tc('hl.ext.installNpmTitle'), ok: tc('hl.ext.installNpmOk'), danger: false,
    fields: [{ id: 'hl-plugin-package', label: tc('hl.ext.npmPackage'), placeholder: '@hostlet-plugins/travel', mono: true, req: true }],
    on: function () {
      const data = val('hl-plugin-package').trim();
      if (!data) throw new Error(tc('hl.ext.npmRequired'));
      return hlInstallNpm(data);
    },
  });
};
/* npm installs and upgrades are accepted at once and run on the host; the plugins page follows them. Jobs shown are the
   ones this console saw running, until they are dismissed. */
const HL_PLUGIN_JOBS = { live: new Set(), dismissed: new Set() };
/* The jobs as pushed. A job this console saw running that a fresh list (after a reconnect) no longer has is gone from
   the host (it restarted): it stays shown as lost until dismissed. */
function hlPluginJobsHeld(items, change) {
  const listed = new Set(items.map(function (job) { return job.id; }));
  const lost = change.op === 'replace' ? (HLP.pluginJobs || []).filter(function (job) {
    return !listed.has(job.id) && (job.status === 'running' || job.status === 'lost') && HL_PLUGIN_JOBS.live.has(job.id);
  }).map(function (job) { return Object.assign({}, job, { status: 'lost' }); }) : (HLP.pluginJobs || []).filter(function (job) {
    return job.status === 'lost' && !listed.has(job.id);
  });
  HLP.pluginJobs = items.concat(lost).sort(function (a, b) { return b.startedAt - a.startedAt; });
  items.forEach(function (job) { if (job.status === 'running') HL_PLUGIN_JOBS.live.add(job.id); });
  if (S.route === 'plugins') hlDrawSoon();
}
function hlPluginJobItems() {
  return (HLP.pluginJobs || []).filter(function (job) {
    return HL_PLUGIN_JOBS.live.has(job.id) && !HL_PLUGIN_JOBS.dismissed.has(job.id);
  }).map(function (job) {
    const target = job.package + (job.version ? '@' + job.version : '');
    return {
      id: job.id, name: job.name || '', package: job.package,
      busy: job.status === 'running',
      tone: job.status === 'done' ? 'ok' : job.status === 'failed' ? 'danger' : job.status === 'lost' ? 'warn' : 'info',
      strong: target + ' · ',
      text: job.status === 'running' ? tc({ resolve: 'hl.ext.jobResolve', download: 'hl.ext.jobDownload', install: 'hl.ext.jobInstall' }[job.phase])
        : job.status === 'done' ? tc('hl.ext.jobDone', job.name || '')
        : job.status === 'lost' ? tc('hl.ext.jobLost')
        : job.error ? job.error.message : '',
      canOpen: job.status === 'done' && !!job.name,
      canReplace: job.status === 'failed' && job.error?.status === 409 && !job.replace,
      canDismiss: job.status !== 'running',
    };
  });
}
function hlPluginJobAccepted(job) {
  HL_PLUGIN_JOBS.live.add(job.id);   /* Started here: shown even when it ended before the reply came back. */
  if (!(HLP.pluginJobs || []).some(function (one) { return one.id === job.id; })) HLP.pluginJobs = [job].concat(HLP.pluginJobs || []);
  render(true);
}
function hlInstallNpm(name) {
  const send = function (replace) {
    return hlFetch('POST', '/api/plugins/install', { source: { kind: 'npm', package: name }, replace: replace }).then(hlPluginJobAccepted);
  };
  return send(false).catch(function (error) {
    if (error.status !== 409 || error.data?.running) throw error;   /* Busy with this package: nothing to overwrite yet. */
    dialog({ title: tc('hl.ext.overwriteTitle'), text: h(error.message), ok: tc('hl.ext.overwriteOk'), danger: false, on: function () { return send(true); } });
  });
}
A.hlPluginJobOpen = function (d) {
  HL_PLUGIN_JOBS.dismissed.add(d.id);
  return A.hlExtPick({ k: 'p:' + d.name });
};
A.hlPluginJobReplace = function (d) {
  HL_PLUGIN_JOBS.dismissed.add(d.id);
  return hlFetch('POST', '/api/plugins/install', { source: { kind: 'npm', package: d.package }, replace: true }).then(hlPluginJobAccepted, hlFail);
};
A.hlPluginJobDismiss = function (d) {
  HL_PLUGIN_JOBS.dismissed.add(d.id);
  render(true);
};
A.hlCatalogInstall = function (d) {
  dialog({ title: tc('hl.ext.installNpmTitle'), text: h(d.package + '@latest'), ok: tc('hl.ext.installNpmOk'), danger: false,
    on: function () { return hlInstallNpm(d.package); },
  });
};
A.hlPluginSwitchToNpm = function (d) {
  return hlInstallNpm(d.package).catch(hlFail);
};
A.hlPluginCheckUpdate = function (d) {
  const path = hlPluginPath(d.name) + '/update';
  return hlFetch('GET', path).then(function (check) {
    if (S.route !== 'plugins' || HU.extSel.plugins !== 'p:' + d.name) return;
    const next = check.available;
    if (!next) return toast(tc('hl.ext.upToDate', check.installed));
    dialog({ title: tc('hl.ext.upgradeTitle'), text: h(tc('hl.ext.upgradeText', next.package, check.installed, next.version)),
      ok: tc('hl.ext.upgradeOk'), danger: false, on: function () {
        return hlFetch('POST', path, { version: next.version, integrity: next.integrity }).then(hlPluginJobAccepted);
      },
    });
  }).catch(hlFail);
};
A.hlPluginUpdate = function (d) {
  return hlFetch('POST', hlPluginPath(d.name) + '/update').then(function () { return hlReload('settings'); }).catch(hlFail);
};
A.hlPluginReload = function (d) { return hlFetch('POST', hlPluginPath(d.name) + '/reload').catch(hlFail); };
A.hlPluginUninstall = function (d) {
  const plugin = HLP.plugins.find(function (p) { return p.name === d.name; });
  if (!plugin) return;
  const restore = plugin.overrides === 'builtin';
  dialog({ title: tc(restore ? 'hl.ext.restoreBuiltinTitle' : 'hl.ext.uninstallTitle', plugin.title || plugin.name),
    text: tc(restore ? 'hl.ext.restoreBuiltinText' : 'hl.ext.uninstallText'),
    fields: restore ? [] : [{ id: 'hl-plugin-purge', check: tc('hl.ext.uninstallPurge') }],
    ok: tc(restore ? 'hl.ext.restoreBuiltin' : 'hl.common.uninstall'), danger: !restore, on: function () {
      const purge = !restore && document.getElementById('hl-plugin-purge').checked;
      return hlFetch('DELETE', hlPluginPath(d.name) + (purge ? '?purgeData=true' : '')).then(function () {
        cfReset('plugin:' + d.name);
        if (restore) return hlReload('settings');
        if (HU.extSel.plugins === 'p:' + d.name) {
          HU.extSel.plugins = '';
          if (S.route === 'plugins') history.replaceState(null, '', '#plugins');
        }
        render(true);
      });
    } });
};
A.hlExtToggle = function (d, el) { return A.hlPluginToggle({ name: d.k.slice(2) }, el); };
VM.hlHostAbout = function () {
  hlEnsure('about');
  const info = HLP.hostAbout;
  return { version: info ? [info.version, info.commit].filter(Boolean).join(' · ') : tc(info === null ? 'hl.about.unavailable' : 'common.loading') };
};
/* 系统配置: the settings that take effect at once, and the ones that need a restart. */
VM.hlSystem = function () {
  hlEnsure('system');
  const storage = HLP.storage;
  const dirRow = function (target, label, help, envName) {
    if (!storage) return null;
    const locations = HLP.hostPaths;
    const activePath = (locations && locations[target]) || storage.paths[target];
    const configured = (locations && locations.configured) || {};
    const path = configured[target] || activePath;
    const locked = target === 'home' ? configured.homeLocked : configured.topicsLocked;
    const pending = path && activePath && path !== activePath ? tc('hl.system.restartPending') : '';
    const cancelLabel = tc('hl.system.cancelDirMove', label);
    const disabled = !!locked || HLP.dirPickBusy === target;
    const pickLabel = tc('hl.system.pickDir', label);
    const pickTip = locked ? tc('hl.system.pickDirLocked', envName) : pickLabel;
    return { dir: true, target: target, label: label, help: help, path: path, pending: pending, cancelLabel: cancelLabel, pickLabel: pickLabel, pickTip: pickTip, disabled: disabled, busy: HLP.dirPickBusy === target };
  };
  const directoryRows = storage ? [
    dirRow('home', tc('hl.system.home'), tc('hl.system.homeHelp'), 'HOSTLET_HOME'),
    dirRow('topics', tc('hl.system.topicsDir'), tc('hl.system.topicsHelp'), 'HOSTLET_TOPICS_DIR')
  ].filter(Boolean) : [];
  const pluginGroup = function (group) {
    const id = group.scope.replace(/^plugin:/, ''), plugin = (HLP.plugins || []).find(function (one) { return one.name === id; }) || {};
    return Object.assign({}, group, { id: id, title: group.title || plugin.title || id, description: group.description || plugin.description || '',
      state: plugin.error || '', open: navArg('p') === id });
  };
  const pluginGroups = (HLP.config?.groups || []).filter(function (group) { return group.scope.startsWith('plugin:'); })
    .map(function (group) { return hlRegistrationGroup(group, 'runtime'); }).filter(Boolean);
  const target = navArg('p');
  if (target) setTimeout(function () {
    if (S.route !== 'system' || navArg('p') !== target) return;
    const group = hlConfigGroup('plugin:' + target);
    if (!hlRegistrationGroup(group, 'runtime') && hlRegistrationGroup(group, 'manifest')) return hlOpen('plugins/' + encodeURIComponent(target));
    const node = Array.from(document.querySelectorAll('[data-config-scope]')).find(function (el) { return el.dataset.configScope === group?.scope; });
    node?.scrollIntoView?.({ block: 'start', behavior: 'smooth' });
  }, 0);
  return {
    lang: S.lang || 'zh',
    langOptions: [['zh', tc('hl.system.langZh')], ['en', tc('hl.system.langEn')]],
    hostedConfigGroups: pluginGroups.map(pluginGroup),
    storageRows: directoryRows,
    storageCleanRows: hlStorageCleanRows(),
    storageBehavior: storage ? tc('hl.system.storageBehavior', storage.retention.orphanTempHours, storage.retention.logRotateBytes / 1048576) : '',
    env: HLP.config ? Object.keys(HLP.config.env).map(function (k) { return { key: k, title: k, value: HLP.config.env[k] }; }) : []
  };
};
A.hlLangSet = function (d) {
  const next = d && d.v === 'en' ? 'en' : 'zh';
  hlApplyLang(next);
  render(true);
  return hlFetch('PUT', '/api/config', { scope: 'settings', updates: { 'host.lang': next } }).then(function () { return hlReload('system'); }, hlFail);
};
CHANGES.hlLangPick = function (e) { A.hlLangSet({ v: e.target.value }); };
A.hlDirectoryPick = function (d) {
  const target = d && d.target;
  if (!target || !HLP.storage || HLP.dirPickBusy) return;
  const label = target === 'topics' ? tc('hl.system.topicsDir') : tc('hl.system.home');
  const current = (HLP.hostPaths && HLP.hostPaths.configured && HLP.hostPaths.configured[target]) || HLP.storage.paths[target] || '';
  const save = function (picked) {
    if (!picked || picked === current) return;
    return hlFetch('PUT', '/api/host/paths', { target: target, path: picked }).then(function (updated) {
      toast(tc(updated && updated.restartRequired ? 'hl.system.dirSavedRestart' : 'hl.system.dirMoveCancelled', label));
      return hlReload('system');
    });
  };
  const title = tc('hl.system.pickDir', label);
  if (!webLocalConsole()) return hlDirPick(title, save);
  HLP.dirPickBusy = target;
  render(true);
  return hlFetch('POST', '/api/console/directory/pick', { title: title, initial: current }).then(function (res) {
    return save(res && res.path);
  }, hlFail).finally(function () {
    HLP.dirPickBusy = '';
    render(true);
  });
};
A.hlDirectoryCancel = function (d) {
  const target = d && d.target;
  if (!target || !HLP.storage || HLP.dirPickBusy) return;
  const label = target === 'topics' ? tc('hl.system.topicsDir') : tc('hl.system.home');
  const active = (HLP.hostPaths && HLP.hostPaths[target]) || HLP.storage.paths[target];
  if (!active) return;
  HLP.dirPickBusy = target;
  render(true);
  return hlFetch('PUT', '/api/host/paths', { target: target, path: active }).then(function () {
    toast(tc('hl.system.dirMoveCancelled', label));
    return hlReload('system');
  }, hlFail).finally(function () {
    HLP.dirPickBusy = '';
    render(true);
  });
};
/* 存储空间: overview counts Hostlet against the disk and lists host-kept kinds; topic data opens the folded topic tree
   showing only reclaimable space (no artifacts), filtered by 图片 / 富媒体 / 文件, with per-topic inspection and Keep
   whitelisting. Every clean action opens a dedicated modal confirmation dialog with native busy progress. */
const HL_STORAGE_CATS = [['image', 'storageCatImage'], ['media', 'storageCatMedia'], ['file', 'storageCatFile']];
const HL_STORAGE_KINDS = ['tmp', 'cache', 'logs'];
const HL_STORAGE_ZONE_KEYS = { tmp: 'storageZoneTmp', attachments: 'storageZoneAttachments', other: 'storageZoneOther' };
function hlStorageSize(bytes) { return bytes < 1024 ? hlSize(bytes) : FORMATS.bytes(bytes); }
function hlStorageState() {
  return HLP.storageUi || (HLP.storageUi = { view: 'overview', topicId: '', cats: ['image', 'media', 'file'], picked: new Set(), itemUnchecked: new Set(),
    backupPicked: new Set(), accountPicked: null, accountSeen: null, confirm: null, whitelistDirty: false });
}
const HL_STORAGE_SCAN_STALE_MS = 10 * 60_000;
function hlStorageDialogOpen() {
  return !!(S.dialog && (S.dialog.kind === 'hlStorage' || S.dialog.kind === 'hlStorageConfirm'));
}
function hlStorageScanRank(scan) {
  if (!scan) return -1;
  if (scan.status === 'done') return 4;
  if (scan.status === 'cancelled' || scan.status === 'failed') return 3;
  return scan.status === 'scanning' ? 1 : 0;
}
function hlStorageScanAhead(prev, next) {
  if (!prev || !next || prev.id !== next.id) return false;
  const pr = hlStorageScanRank(prev), nr = hlStorageScanRank(next);
  if (pr !== nr) return pr > nr;
  if (!!prev.areasDone !== !!next.areasDone) return !!prev.areasDone;
  if (prev.topicsDone !== next.topicsDone) return prev.topicsDone > next.topicsDone;
  if (prev.accountsDone !== next.accountsDone) return prev.accountsDone > next.accountsDone;
  return !!prev.accountsComplete && !next.accountsComplete;
}
function hlStorageScanApply(items, fromResource) {
  const list = Array.isArray(items) ? items : [];
  let summary = null;
  const accounts = [], topics = [];
  list.forEach(function (item) {
    if (!item) return;
    if (item.kind === 'summary') summary = item;
    else if (item.kind === 'account' && item.account) accounts.push(item.account);
    else if (item.kind === 'topic' && item.topic) topics.push(item.topic);
  });
  if (!summary) {
    if (fromResource) {
      HLP.storageReport = null;
      HLP.storageScanning = false;
      HLP.storageScanCancelBusy = false;
      if (hlStorageDialogOpen()) hlDrawSoon();
    }
    return null;
  }
  const prevScan = HLP.storageReport && HLP.storageReport.scan;
  if (!fromResource && hlStorageScanAhead(prevScan, summary.scan)) return HLP.storageReport;
  accounts.sort(function (a, b) { return b.bytes - a.bytes || a.name.localeCompare(b.name); });
  topics.sort(function (a, b) { return b.reclaimable.bytes - a.reclaimable.bytes || b.usage.bytes - a.usage.bytes || a.id.localeCompare(b.id); });
  const report = {
    checkedAt: summary.scan.checkedAt,
    scan: summary.scan,
    disks: summary.disks || [],
    usage: summary.usage || { files: 0, bytes: 0 },
    categories: summary.categories,
    areas: summary.areas || [],
    accounts: accounts,
    topics: topics
  };
  HLP.storageReport = report;
  HLP.storageScanning = summary.scan.status === 'scanning';
  if (!HLP.storageScanning) HLP.storageScanCancelBusy = false;
  if (summary.scan.status === 'done' && HLP.storageUi) {
    const ui = HLP.storageUi, ids = new Set(hlStorageTopics(report).rows.map(function (row) { return row.id; }));
    ui.picked.forEach(function (id) { if (!ids.has(id)) ui.picked.delete(id); });
    if (ui.view === 'topic' && !ids.has(ui.topicId)) { ui.view = 'topics'; ui.topicId = ''; }
    const names = new Set(((report.categories.backups && report.categories.backups.items) || []).map(function (item) { return item.name; }));
    ui.backupPicked.forEach(function (name) { if (!names.has(name)) ui.backupPicked.delete(name); });
    if (ui.accountPicked) {
      const keys = new Set();
      accounts.forEach(function (account) { account.items.forEach(function (item) { keys.add(hlStorageAccountKey(account, item)); }); });
      ui.accountPicked.forEach(function (key) { if (!keys.has(key)) ui.accountPicked.delete(key); });
      if (ui.accountSeen) ui.accountSeen.forEach(function (key) { if (!keys.has(key)) ui.accountSeen.delete(key); });
    }
  }
  if (hlStorageDialogOpen()) hlDrawSoon();
  return report;
}
const HL_STORAGE_SCAN = hlResource('storage.scan', {
  key: function (item) { return item.key; },
  read: function () { return hlFetch('GET', '/api/host/storage/scan'); }
});
HL_STORAGE_SCAN.hold(hlStorageDialogOpen);
HL_STORAGE_SCAN.on(function (items) { hlStorageScanApply(items, true); });
/* Backups are rollback points: none is ticked until the owner ticks it. */
function hlStorageBackups(report, ui) {
  const items = (report.categories.backups && report.categories.backups.items) || [];
  const picked = items.filter(function (item) { return ui.backupPicked.has(item.name); });
  return { items: items, picked: picked, bytes: picked.reduce(function (n, item) { return n + item.bytes; }, 0) };
}
/* Account items, keyed by account and path. Cache and logs start ticked, session history does not. */
const HL_STORAGE_ACCOUNT_KINDS = { cache: 'storageAccCache', log: 'storageAccLog', sessions: 'storageAccSessions' };
const HL_STORAGE_ACCOUNT_ORDER = ['cache', 'log', 'sessions'];
function hlStorageAccountKey(account, item) { return account.accountId + '\n' + item.path; }
function hlStorageAccounts(report, ui) {
  const accounts = report.accounts || [], all = [];
  accounts.forEach(function (account) {
    account.items.forEach(function (item) { all.push({ key: hlStorageAccountKey(account, item), account: account, item: item }); });
  });
  if (!ui.accountPicked) ui.accountPicked = new Set();
  if (!ui.accountSeen) ui.accountSeen = new Set();
  all.forEach(function (x) {
    if (ui.accountSeen.has(x.key)) return;
    ui.accountSeen.add(x.key);
    if (x.item.kind !== 'sessions') ui.accountPicked.add(x.key);
  });
  const picked = all.filter(function (x) { return ui.accountPicked.has(x.key); });
  return { accounts: accounts, all: all, picked: picked, bytes: picked.reduce(function (n, x) { return n + x.item.bytes; }, 0) };
}
/* The topics that can be cleaned (not archived, not in the trash), and the tree they make. */
function hlStorageTopics(report) {
  const rows = report.topics.filter(function (row) { return !row.deleted && !row.archived; });
  const ids = new Set(rows.map(function (row) { return row.id; })), kids = new Map();
  rows.forEach(function (row) {
    const parent = ids.has(row.parentId) ? row.parentId : '';
    if (!kids.has(parent)) kids.set(parent, []);
    kids.get(parent).push(row);
  });
  kids.forEach(function (list) { list.sort(function (a, b) { return b.reclaimable.bytes - a.reclaimable.bytes || b.usage.bytes - a.usage.bytes; }); });
  const below = function (id) { return (kids.get(id) || []).flatMap(function (row) { return [row.id].concat(below(row.id)); }); };
  return { rows: rows, kids: kids, below: below };
}
function hlStorageTopicAmount(row, ui) {
  const total = { units: 0, files: 0, bytes: 0 };
  ui.cats.forEach(function (cat) {
    const c = row.categories && row.categories[cat];
    if (!c) return;
    total.units += c.units || 0;
    total.files += c.files || 0;
    total.bytes += c.bytes || 0;
  });
  return total;
}
function hlStorageSelection(report, ui) {
  const total = { topics: 0, units: 0, files: 0, bytes: 0, sets: [] };
  hlStorageTopics(report).rows.forEach(function (row) {
    if (!ui.picked.has(row.id)) return;
    const amount = hlStorageTopicAmount(row, ui);
    total.topics++;
    total.units += amount.units;
    total.files += amount.files;
    total.bytes += amount.bytes;
    ui.cats.forEach(function (cat) {
      const set = row.categories && row.categories[cat];
      if (set && set.revision) total.sets.push({ topicId: row.id, category: cat, revision: set.revision });
    });
  });
  return total;
}
function hlStorageTopicItems(row, ui) {
  return (row && row.items || []).filter(function (item) { return ui.cats.includes(item.category); });
}
function hlStorageWhitelistData(data) {
  return {
    system: Array.isArray(data && data.system) ? data.system : [],
    entries: Array.isArray(data && data.entries) ? data.entries : []
  };
}
function hlStorageWhitelistLoad() {
  HLP.storageWhitelistLoading = true;
  render(true);
  return hlFetch('GET', '/api/host/storage/whitelist').then(function (data) {
    HLP.storageWhitelistLoading = false;
    HLP.storageWhitelist = hlStorageWhitelistData(data);
    render(true);
    return HLP.storageWhitelist;
  }, function (error) {
    HLP.storageWhitelistLoading = false;
    render(true);
    hlFail(error);
  });
}
function hlStorageWhitelistSave(entries) {
  if (HLP.storageWhitelistBusy) return false;
  HLP.storageWhitelistBusy = true;
  render(true);
  return hlFetch('PUT', '/api/host/storage/whitelist', { entries: entries }).then(function (data) {
    HLP.storageWhitelist = hlStorageWhitelistData(data);
    HLP.storageWhitelistBusy = false;
    hlStorageState().whitelistDirty = true;
    render(true);
    return true;
  }, function (error) {
    HLP.storageWhitelistBusy = false;
    render(true);
    hlFail(error);
    return false;
  });
}
function hlStorageCatChips(ui) {
  return HL_STORAGE_CATS.map(function (c) {
    return { cat: c[0], label: tc('hl.system.' + c[1]), on: ui.cats.includes(c[0]) };
  });
}
function hlStorageShare(part, whole) {
  const pct = part / whole * 100;
  return pct < 0.01 ? '<0.01%' : (pct < 1 ? pct.toFixed(2) : Math.round(pct)) + '%';
}
if (typeof onTreeFold === 'function') onTreeFold('hl-storage-tree', function () { hlDrawSoon(); });
function hlStorageScanPercent(scan) {
  if (!scan) return 0;
  if (scan.status === 'done') return 100;
  const areasPct = scan.areasDone ? 5 : 0;
  if (scan.topicsTotal > 0) {
    const topicsPct = Math.round((Math.min(scan.topicsDone, scan.topicsTotal) / scan.topicsTotal) * 85);
    const accPct = scan.accountsComplete ? 10 : Math.min(8, scan.accountsDone * 2);
    return Math.min(99, areasPct + topicsPct + accPct);
  }
  return Math.min(99, (scan.areasDone ? 50 : 0) + (scan.accountsComplete ? 49 : 0));
}
function hlStorageScanRows(report) {
  const scan = report && report.scan;
  if (!scan || scan.status === 'done') return [];
  const pct = hlStorageScanPercent(scan);
  const used = hlStorageSize(report.usage ? report.usage.bytes : 0);
  const sub = tc('hl.system.storageScanProgressSub', scan.topicsDone, scan.topicsTotal, scan.accountsDone, used);
  if (scan.status === 'scanning') {
    const busy = !!HLP.storageScanCancelBusy;
    return [{
      key: scan.id,
      title: tc('hl.system.storageScanRunning', pct),
      sub: sub,
      pct: pct,
      dotTone: 'run',
      barTone: 'info',
      rowTone: 'run',
      act: 'hlStorageScanCancel',
      actLabel: tc(busy ? 'hl.system.storageScanStopping' : 'hl.system.storageScanStop'),
      danger: true,
      busy: busy
    }];
  }
  if (scan.status === 'cancelled') {
    return [{
      key: scan.id,
      title: tc('hl.system.storageScanCancelledTitle'),
      sub: sub,
      pct: pct,
      dotTone: 'warn',
      barTone: 'warn',
      rowTone: '',
      act: 'hlStorageRefresh',
      actLabel: tc('hl.system.storageScanRetry'),
      danger: false,
      busy: false
    }];
  }
  return [{
    key: scan.id,
    title: tc('hl.system.storageScanFailedTitle'),
    sub: (scan.error && scan.error.message) || sub,
    pct: pct,
    dotTone: 'danger',
    barTone: 'danger',
    rowTone: '',
    act: 'hlStorageRefresh',
    actLabel: tc('hl.system.storageScanRetry'),
    danger: false,
    busy: false
  }];
}
function hlStorageCleanActive(job) {
  return !!(job && (job.status === 'running' || job.status === 'cancelling'));
}
function hlStorageCleanNotes(job) {
  const notes = [];
  if (job.skippedTopics > 0) notes.push(tc('hl.system.storageCleanDoneSkippedTopics', job.skippedTopics));
  if (job.skipped > 0) notes.push(tc('hl.system.storageCleanDoneSkippedItems', job.skipped));
  if (job.failed > 0) notes.push(tc('hl.system.storageCleanDoneFailedItems', job.failed));
  return notes;
}
function hlStorageCleanRows(onlyActive) {
  const job = HLP.storageClean;
  if (!job) return [];
  const active = hlStorageCleanActive(job);
  if (onlyActive && !active) return [];
  if (!active && HLP.storageCleanDismissed === job.id) return [];
  const pct = Math.max(0, Math.min(100, Number(job.percent) || 0));
  const doneBytes = hlStorageSize(job.done ? job.done.bytes : 0);
  const doneFiles = job.done ? job.done.files : 0;
  const remBytes = hlStorageSize(job.remaining ? job.remaining.bytes : 0);
  const remFiles = job.remaining ? job.remaining.files : 0;
  const notes = hlStorageCleanNotes(job);
  let title = '', sub = '', dotTone = 'run', barTone = 'info', rowTone = 'run';
  let act = 'hlStorageCleanCancel', actLabel = tc('hl.system.storageCleanStop'), danger = true, busy = false;
  if (job.status === 'running') {
    title = job.phase === 'verifying' && pct === 0
      ? tc('hl.system.storageCleanVerifying')
      : tc('hl.system.storageCleanRunning', pct);
    sub = tc('hl.system.storageCleanProgressSub', doneBytes, doneFiles, remBytes, remFiles);
    if (job.current) sub = tc('hl.system.storageCleanProgressCurrent', sub, job.current);
    busy = !!HLP.storageCancelBusy;
    if (busy) actLabel = tc('hl.system.storageCleanStopping');
  } else if (job.status === 'cancelling') {
    title = tc('hl.system.storageCleanCancelling', pct);
    sub = tc('hl.system.storageCleanProgressSub', doneBytes, doneFiles, remBytes, remFiles);
    if (job.current) sub = tc('hl.system.storageCleanProgressCurrent', sub, job.current);
    barTone = 'warn';
    actLabel = tc('hl.system.storageCleanStopping');
    busy = true;
  } else if (job.status === 'done') {
    title = tc('hl.system.storageCleanDoneTitle');
    sub = [tc('hl.system.storageCleanDoneSub', doneFiles, doneBytes)].concat(notes).join(' · ');
    dotTone = 'ok';
    barTone = 'ok';
    rowTone = 'done';
    act = 'hlStorageCleanDismiss';
    actLabel = tc('hl.system.storageCleanDismiss');
    danger = false;
  } else if (job.status === 'cancelled') {
    title = tc('hl.system.storageCleanCancelledTitle');
    sub = [tc('hl.system.storageCleanCancelledSub', doneFiles, doneBytes, remFiles, remBytes)].concat(notes).join(' · ');
    dotTone = 'warn';
    barTone = 'warn';
    rowTone = '';
    act = 'hlStorageCleanDismiss';
    actLabel = tc('hl.system.storageCleanDismiss');
    danger = false;
  } else {
    title = tc('hl.system.storageCleanFailedTitle');
    sub = job.error && job.error.status === 409 ? tc('hl.system.storageChanged') : (job.error && job.error.message) || '';
    dotTone = job.error && job.error.status === 409 ? 'warn' : 'danger';
    barTone = dotTone;
    rowTone = '';
    act = 'hlStorageCleanDismiss';
    actLabel = tc('hl.system.storageCleanDismiss');
    danger = false;
  }
  return [{
    key: job.id, title: title, sub: sub, pct: pct,
    dotTone: dotTone, barTone: barTone, rowTone: rowTone,
    act: act, actLabel: actLabel, danger: danger, busy: busy
  }];
}
function hlStorageCleanUpdated(job) {
  if (!job) return false;
  const prev = HLP.storageClean;
  if (prev && prev.id === job.id && !hlStorageCleanActive(prev) && hlStorageCleanActive(job)) return false;
  const wasActive = hlStorageCleanActive(prev) && prev.id === job.id;
  const nowActive = hlStorageCleanActive(job);
  HLP.storageClean = job;
  if (nowActive) {
    HLP.storageCleanDismissed = '';
    if (job.status === 'cancelling') HLP.storageCancelBusy = false;
  } else {
    HLP.storageCancelBusy = false;
    const shouldToast = HLP.storageCleanToasted !== job.id && (wasActive || HLP.storageCleanStartedId === job.id);
    if (shouldToast) {
      HLP.storageCleanToasted = job.id;
      const doneFiles = job.done ? job.done.files : 0;
      const doneBytes = hlStorageSize(job.done ? job.done.bytes : 0);
      const notes = hlStorageCleanNotes(job);
      if (job.status === 'done') {
        toast([tc('hl.system.storageDone', doneFiles, doneBytes)].concat(notes).join(' · '));
      } else if (job.status === 'cancelled') {
        const remFiles = job.remaining ? job.remaining.files : 0;
        const remBytes = hlStorageSize(job.remaining ? job.remaining.bytes : 0);
        toast(tc('hl.system.storageCleanCancelledSub', doneFiles, doneBytes, remFiles, remBytes));
      } else if (job.error && job.error.status === 409) {
        toast(tc('hl.system.storageChanged'));
      } else if (job.error && job.error.message) {
        toast(job.error.message);
      }
      HLP.storageReport = null;
      if (S.dialog && S.dialog.kind === 'hlStorage') A.hlStorageScan(true);
    }
  }
  return S.route === 'system' || hlStorageDialogOpen();
}
VM.hlStorage = function () {
  const report = HLP.storageReport, ui = hlStorageState();
  const cleanRows = hlStorageCleanRows(true);
  const scanRows = hlStorageScanRows(report);
  const cleanBusy = hlStorageCleanActive(HLP.storageClean) || !!HLP.storageBusy;
  if (ui.view === 'whitelist') {
    const wl = HLP.storageWhitelist;
    const busy = !!HLP.storageWhitelistBusy;
    const customRows = (wl ? wl.entries : []).map(function (entry) {
      return {
        key: 'custom:' + entry,
        name: entry,
        entry: entry,
        sub: tc('hl.system.storageWhitelistCustom'),
        removable: true,
        busy: busy
      };
    });
    const systemRows = (wl ? wl.system : []).map(function (item) {
      const owner = item.owner === 'core'
        ? tc('hl.system.storageWhitelistCore')
        : (item.ownerTitle || item.owner);
      return {
        key: 'system:' + item.name,
        name: item.name,
        sub: item.about ? owner + ' · ' + item.about : owner,
        removable: false,
        busy: false
      };
    });
    return {
      subPage: true,
      storageCleanRows: cleanRows,
      storageScanRows: [],
      subTitle: tc('hl.system.storageWhitelist'),
      loading: !wl && !!HLP.storageWhitelistLoading,
      whitelistPage: !!wl,
      whitelistBusy: busy,
      whitelistRows: customRows.concat(systemRows)
    };
  }
  const scan = report && report.scan;
  const scanning = !!(scan && scan.status === 'scanning');
  if (!report || (scan && !scan.areasDone && scanning)) {
    return { loading: true, storageCleanRows: cleanRows, storageScanRows: scanRows };
  }
  if (scan && !scan.areasDone) {
    return { loading: false, storageCleanRows: cleanRows, storageScanRows: scanRows };
  }
  const c = report.categories;
  if (ui.view === 'overview') {
    const disk = report.disks[0], area = function (path) { return report.areas.find(function (a) { return a.path === path; }) || { files: 0, bytes: 0 }; };
    const row = function (key, title, sub, size, act, label, idle) {
      return { key: key, title: tc('hl.system.' + title), sub: sub, size: hlStorageSize(size), act: act || '', actLabel: label ? tc('hl.system.' + label) : '',
        primary: act === 'hlStorageAskKind', idle: !!idle };
    };
    const kinds = HL_STORAGE_KINDS.map(function (k) {
      const can = c.cache.kinds[k] || { files: 0, bytes: 0 };
      const name = 'storageKind' + k[0].toUpperCase() + k.slice(1);
      return row(k, name, tc('hl.system.' + name + 'Sub', hlStorageSize(can.bytes)), area(k).bytes, 'hlStorageAskKind', 'storageClean', !can.revision || cleanBusy);
    });
    const topicsCan = c.topics.reclaimable;
    const topicsSub = scanning
      ? tc('hl.system.storageTopicsScanningSub', scan.topicsDone, scan.topicsTotal, hlStorageSize(topicsCan.bytes))
      : tc('hl.system.storageTopicsSub', hlStorageSize(topicsCan.bytes));
    const accountsSub = scanning && !scan.accountsComplete
      ? tc('hl.system.storageAccountsScanningSub', scan.accountsDone, hlStorageSize(c.accounts.reclaimable.bytes - c.accounts.sessions.bytes))
      : tc('hl.system.storageAccountsSub', hlStorageSize(c.accounts.reclaimable.bytes - c.accounts.sessions.bytes), hlStorageSize(c.accounts.sessions.bytes));
    const checkedAtText = scan && scan.status === 'done' && scan.checkedAt
      ? tc('hl.system.storageCheckedAt', FORMATS.at(scan.checkedAt))
      : '';
    return {
      overview: true,
      storageCleanRows: cleanRows,
      storageScanRows: scanRows,
      checkedAtText: checkedAtText,
      stats: [{ l: tc('hl.system.storageUsed'), v: hlStorageSize(report.usage.bytes), tone: 'ok' }].concat(disk ? [
        { l: tc('hl.system.storageDiskShare'), v: hlStorageShare(disk.hostlet, disk.total) },
        { l: tc('hl.system.storageDiskFree'), v: hlStorageSize(disk.free) }] : []),
      /* Each disk counts only the Hostlet bytes stored on it (the topics folder may live on another disk). */
      disks: report.disks.map(function (one) {
        const used = one.total - one.free;
        return { key: one.key, title: tc(one.key === 'topics' ? 'hl.system.storageDiskTopics' : 'hl.system.storageDisk'),
          sub: tc('hl.system.storageDiskSub', hlStorageSize(one.hostlet), hlStorageSize(Math.max(0, used - one.hostlet)), hlStorageSize(one.free)),
          pct: Math.round(used / one.total * 100), tone: used / one.total > 0.9 ? 'danger' : used / one.total > 0.8 ? 'warn' : '' };
      }),
      categories: kinds.concat([
        row('topics', 'storageTopics', topicsSub, c.topics.bytes, 'hlStorageManage', 'storageManage', scanning && !(report.topics && report.topics.length)),
        row('backups', 'storageBackups', tc('hl.system.storageBackupsSub', (c.backups.items || []).length), c.backups.bytes, 'hlStorageManageBackups', 'storageManage', !(c.backups.items || []).length),
        row('accounts', 'storageAccounts', accountsSub, c.accounts.bytes, 'hlStorageManageAccounts', 'storageManage', !(report.accounts || []).length),
        row('plugins', 'storagePlugins', tc('hl.system.storagePluginsSub'), c.plugins.bytes),
        row('database', 'storageDatabase', tc('hl.system.storageDatabaseSub'), c.database.bytes),
        row('other', 'storageOther', tc('hl.system.storageOtherSub'), c.other.bytes)
      ]),
      refreshBusy: !!HLP.storageScanning || !!HLP.storageScanStarting,
      bar: false
    };
  }
  if (ui.view === 'backups') {
    const backups = hlStorageBackups(report, ui);
    return {
      subPage: true,
      storageCleanRows: cleanRows,
      storageScanRows: scanRows,
      subTitle: tc('hl.system.storageBackups'),
      backupsEmpty: !backups.items.length,
      backupsList: backups.items.length > 0,
      backups: backups.items.map(function (item) {
        return { key: item.name, name: item.name, size: hlStorageSize(item.bytes), on: ui.backupPicked.has(item.name),
          sub: tc('hl.system.storageBackupSub', FORMATS.datetime(item.modifiedAt), item.files) };
      }),
      bar: true,
      allOn: backups.items.length > 0 && backups.picked.length === backups.items.length,
      barText: tc('hl.system.storageBackupSelected', backups.picked.length, hlStorageSize(backups.bytes)),
      cleanLabel: tc('hl.system.storageCleanTopic'),
      cleanOff: !backups.picked.length || cleanBusy,
      cleanAct: 'hlStorageAskBackups'
    };
  }
  if (ui.view === 'accounts') {
    const chosen = hlStorageAccounts(report, ui);
    return {
      subPage: true,
      storageCleanRows: cleanRows,
      storageScanRows: scanRows,
      subTitle: tc('hl.system.storageAccounts'),
      accountsEmpty: !chosen.accounts.length,
      accountsList: chosen.accounts.length > 0,
      /* One group per account: what it holds, then its items by kind (cache, logs, session history). */
      accountGroups: chosen.accounts.map(function (account) {
        const state = account.busy ? tc('hl.system.storageAccBusy') : account.sessionsKept ? tc('hl.system.storageAccKept') : '';
        const items = account.items.slice().sort(function (a, b) {
          return HL_STORAGE_ACCOUNT_ORDER.indexOf(a.kind) - HL_STORAGE_ACCOUNT_ORDER.indexOf(b.kind) || a.path.localeCompare(b.path);
        });
        return {
          key: account.accountId, keep: true,
          title: [account.name, account.adapterTitle, hlStorageSize(account.bytes)].concat(state ? [state] : []).join(' · '),
          items: items.map(function (item) {
            const key = hlStorageAccountKey(account, item);
            const sub = tc('hl.system.storageAccItemSub', item.path, item.files);
            return { key: key, name: tc('hl.system.' + HL_STORAGE_ACCOUNT_KINDS[item.kind]), size: hlStorageSize(item.bytes), on: ui.accountPicked.has(key),
              sub: item.kind === 'sessions' ? tc('hl.system.storageAccSessionsNote') + ' · ' + sub : sub };
          })
        };
      }),
      bar: true,
      allOn: chosen.all.length > 0 && chosen.picked.length === chosen.all.length,
      barText: tc('hl.system.storageAccSelected', chosen.picked.length, hlStorageSize(chosen.bytes)),
      cleanLabel: tc('hl.system.storageCleanTopic'),
      cleanOff: !chosen.picked.length || cleanBusy,
      cleanAct: 'hlStorageAskAccounts'
    };
  }
  const tree = hlStorageTopics(report);
  if (ui.view === 'topic') {
    const topic = tree.rows.find(function (r) { return r.id === ui.topicId; });
    if (!topic) {
      ui.view = 'topics';
      ui.topicId = '';
    } else {
      const filtered = hlStorageTopicItems(topic, ui);
      const pickedItems = filtered.filter(function (item) { return !ui.itemUnchecked.has(item.resource); });
      const pickedBytes = pickedItems.reduce(function (n, item) { return n + item.bytes; }, 0);
      return {
        detail: true,
        storageCleanRows: cleanRows,
        storageScanRows: scanRows,
        detailEmpty: !filtered.length,
        detailItems: filtered.length > 0,
        topicTitle: topic.title,
        cats: hlStorageCatChips(ui),
        items: filtered.map(function (item) {
          const zoneLabel = tc('hl.system.' + (HL_STORAGE_ZONE_KEYS[item.zone] || 'storageZoneOther'));
          const sub = item.isDir
            ? tc('hl.system.storageDirSub', zoneLabel, item.files, item.path)
            : tc('hl.system.storageFileSub', zoneLabel, tc('hl.system.' + (HL_STORAGE_CATS.find(function (x) { return x[0] === item.category; }) || ['', 'storageCatFile'])[1]), item.path);
          return {
            resource: item.resource,
            name: item.name,
            sub: sub,
            size: hlStorageSize(item.bytes),
            on: !ui.itemUnchecked.has(item.resource)
          };
        }),
        bar: true,
        allOn: filtered.length > 0 && pickedItems.length === filtered.length,
        barText: tc('hl.system.storageTopicSummary', pickedItems.length, filtered.length, hlStorageSize(pickedBytes)),
        cleanLabel: tc('hl.system.storageCleanTopic'),
        cleanOff: !pickedItems.length || cleanBusy,
        cleanAct: 'hlStorageAskTopic'
      };
    }
  }
  const sum = function (row) {
    return (tree.kids.get(row.id) || []).reduce(function (n, child) { return n + sum(child); }, hlStorageTopicAmount(row, ui).bytes);
  };
  const node = function (row) {
    const amount = hlStorageTopicAmount(row, ui), has = tree.kids.has(row.id), subtree = sum(row);
    return {
      path: row.id,
      name: row.title,
      dir: has,
      on: ui.picked.has(row.id),
      size: hlStorageSize(has ? subtree : amount.bytes),
      hasItems: (row.items && row.items.length > 0),
      summary: tc(has ? 'hl.system.storageNodeTree' : 'hl.system.storageNode', hlStorageSize(amount.bytes), hlStorageSize(subtree))
    };
  };
  const nodes = function (path) { return { items: (tree.kids.get(path || '') || []).map(node) }; };
  const chosen = hlStorageSelection(report, ui);
  return {
    manage: true,
    storageCleanRows: cleanRows,
    storageScanRows: scanRows,
    manageEmpty: !tree.rows.length,
    manageTree: tree.rows.length > 0,
    tree: nodes,
    cats: hlStorageCatChips(ui),
    bar: true,
    allOn: tree.rows.length > 0 && tree.rows.every(function (row) { return ui.picked.has(row.id); }),
    barText: tc('hl.system.storageSelected', chosen.topics, hlStorageSize(chosen.bytes)),
    cleanLabel: tc('hl.system.storageClean'),
    cleanOff: !chosen.units || cleanBusy,
    cleanAct: 'hlStorageAskTopics'
  };
};
VM.hlStorageConfirm = function () {
  const ui = hlStorageState(), confirm = ui.confirm || {};
  return {
    text: confirm.text || '',
    busy: !!HLP.storageBusy,
    confirmLabel: tc(HLP.storageBusy ? 'hl.system.storageCleaning' : 'hl.system.storageConfirm')
  };
};
A.hlStorageScan = function (refresh) {
  const force = refresh === true;
  HLP.storageScanStarting = true;
  if (force) HLP.storageScanning = true;
  render(true);
  const start = function () {
    return hlFetch('POST', '/api/host/storage/scan', force ? { refresh: true } : {}).then(function (items) {
      HLP.storageScanStarting = false;
      hlStorageScanApply(items, false);
      render(true);
    });
  };
  return HL_STORAGE_SCAN.refresh().then(function () {
    const scan = HLP.storageReport && HLP.storageReport.scan;
    const fresh = !force && scan && scan.status === 'done' && !scan.stale && (Date.now() - scan.checkedAt <= HL_STORAGE_SCAN_STALE_MS);
    if (fresh || (!force && scan && scan.status === 'scanning')) {
      HLP.storageScanStarting = false;
      render(true);
      return;
    }
    return start();
  }).catch(function (error) {
    HLP.storageScanStarting = false;
    HLP.storageScanning = false;
    render(true);
    hlFail(error);
  });
};
A.hlStorageRefresh = function () { return A.hlStorageScan(true); };
A.hlStorageScanCancel = function () {
  if (!HLP.storageScanning || HLP.storageScanCancelBusy) return;
  HLP.storageScanCancelBusy = true;
  render(true);
  return hlFetch('POST', '/api/host/storage/scan/cancel').then(function (items) {
    hlStorageScanApply(items, false);
  }, hlFail).finally(function () {
    HLP.storageScanCancelBusy = false;
    render(true);
  });
};
/* Opening the dialog subscribes to the progressive storage.scan collection and reuses a fresh snapshot or starts scanning. */
A.hlStorageOpen = function () {
  HLP.storageUi = null;
  HLP.storageWhitelist = null;
  dialog({ kind: 'hlStorage' });
  return A.hlStorageScan(false);
};
A.hlStorageManage = function () { const ui = hlStorageState(); ui.view = 'topics'; ui.topicId = ''; render(true); };
A.hlStorageManageBackups = function () { const ui = hlStorageState(); ui.view = 'backups'; ui.topicId = ''; render(true); };
A.hlStorageManageAccounts = function () { const ui = hlStorageState(); ui.view = 'accounts'; ui.topicId = ''; render(true); };
A.hlStorageWhitelist = function () {
  const ui = hlStorageState(); ui.view = 'whitelist'; ui.topicId = '';
  return hlStorageWhitelistLoad();
};
A.hlStorageWhitelistAdd = function (d) {
  const entry = String(d && d.v != null ? d.v : '').trim();
  if (!entry || !HLP.storageWhitelist) return false;
  const cur = HLP.storageWhitelist.entries, sys = HLP.storageWhitelist.system;
  if (cur.indexOf(entry) >= 0 || sys.some(function (item) { return item.name === entry; })) return true;
  return hlStorageWhitelistSave(cur.concat([entry]));
};
A.hlStorageWhitelistRemove = function (d) {
  const entry = d && d.entry;
  if (!entry || !HLP.storageWhitelist) return;
  const cur = HLP.storageWhitelist.entries;
  if (cur.indexOf(entry) < 0) return;
  return hlStorageWhitelistSave(cur.filter(function (one) { return one !== entry; }));
};
A.hlStorageBackupTick = function (d) {
  const ui = hlStorageState();
  if (!d.name) return;
  if (ui.backupPicked.has(d.name)) ui.backupPicked.delete(d.name);
  else ui.backupPicked.add(d.name);
  render(true);
};
A.hlStorageAccountTick = function (d) {
  const ui = hlStorageState(), report = HLP.storageReport;
  if (!report || !d.key) return;
  hlStorageAccounts(report, ui);
  if (ui.accountPicked.has(d.key)) ui.accountPicked.delete(d.key);
  else ui.accountPicked.add(d.key);
  render(true);
};
A.hlStorageInspect = function (d) { const ui = hlStorageState(); ui.view = 'topic'; ui.topicId = d.id || ''; ui.itemUnchecked = new Set(); render(true); };
A.hlStorageBack = function () {
  const ui = hlStorageState();
  if (ui.view === 'topic') { ui.view = 'topics'; ui.topicId = ''; render(true); }
  else if (ui.view === 'whitelist') {
    ui.view = 'overview'; ui.topicId = '';
    const dirty = !!ui.whitelistDirty; ui.whitelistDirty = false;
    render(true);
    if (dirty) A.hlStorageScan(true);
  }
  else { ui.view = 'overview'; ui.topicId = ''; render(true); }
};
A.hlStorageCat = function (d) {
  const ui = hlStorageState(), on = ui.cats.includes(d.cat);
  ui.cats = on ? ui.cats.filter(function (cat) { return cat !== d.cat; }) : ui.cats.concat(d.cat);
  render(true);
};
/* A box on a topic takes its subtopics with it, on or off. */
A.hlStorageTick = function (d) {
  const ui = hlStorageState(), report = HLP.storageReport;
  if (!report) return;
  const on = !ui.picked.has(d.id);
  [d.id].concat(hlStorageTopics(report).below(d.id)).forEach(function (id) { if (on) ui.picked.add(id); else ui.picked.delete(id); });
  render(true);
};
A.hlStorageItemTick = function (d) {
  const ui = hlStorageState();
  if (!d.resource) return;
  if (ui.itemUnchecked.has(d.resource)) ui.itemUnchecked.delete(d.resource);
  else ui.itemUnchecked.add(d.resource);
  render(true);
};
A.hlStorageTickAll = function () {
  const ui = hlStorageState(), report = HLP.storageReport;
  if (!report) return;
  if (ui.view === 'backups') {
    const backups = hlStorageBackups(report, ui), every = backups.items.length > 0 && backups.picked.length === backups.items.length;
    backups.items.forEach(function (item) { if (every) ui.backupPicked.delete(item.name); else ui.backupPicked.add(item.name); });
    render(true);
    return;
  }
  if (ui.view === 'accounts') {
    const chosen = hlStorageAccounts(report, ui), every = chosen.all.length > 0 && chosen.picked.length === chosen.all.length;
    chosen.all.forEach(function (x) { if (every) ui.accountPicked.delete(x.key); else ui.accountPicked.add(x.key); });
    render(true);
    return;
  }
  if (ui.view === 'topic') {
    const topic = hlStorageTopics(report).rows.find(function (r) { return r.id === ui.topicId; });
    const filtered = hlStorageTopicItems(topic, ui);
    const all = filtered.length > 0 && filtered.every(function (item) { return !ui.itemUnchecked.has(item.resource); });
    filtered.forEach(function (item) { if (all) ui.itemUnchecked.add(item.resource); else ui.itemUnchecked.delete(item.resource); });
    render(true);
    return;
  }
  const rows = hlStorageTopics(report).rows;
  const all = rows.length > 0 && rows.every(function (row) { return ui.picked.has(row.id); });
  rows.forEach(function (row) { if (all) ui.picked.delete(row.id); else ui.picked.add(row.id); });
  render(true);
};
A.hlStorageAskKind = function (d) {
  const ui = hlStorageState(), report = HLP.storageReport;
  if (!report || HLP.storageBusy || hlStorageCleanActive(HLP.storageClean)) return;
  const kind = d.key, info = report.categories.cache.kinds[kind];
  if (!info || !info.revision) return;
  const label = tc('hl.system.storageKind' + kind[0].toUpperCase() + kind.slice(1));
  ui.confirm = {
    mode: 'kind',
    body: { area: kind, revision: info.revision },
    text: tc('hl.system.storageConfirmKind', label, hlStorageSize(info.bytes))
  };
  dialog({ kind: 'hlStorageConfirm' });
};
A.hlStorageAskTopics = function () {
  const ui = hlStorageState(), report = HLP.storageReport;
  if (!report || HLP.storageBusy || hlStorageCleanActive(HLP.storageClean)) return;
  const chosen = hlStorageSelection(report, ui);
  if (!chosen.sets.length) return;
  ui.confirm = {
    mode: 'topics',
    body: { topics: chosen.sets },
    text: tc('hl.system.storageConfirmTopics', chosen.topics, hlStorageSize(chosen.bytes), chosen.files)
  };
  dialog({ kind: 'hlStorageConfirm' });
};
A.hlStorageAskTopic = function () {
  const ui = hlStorageState(), report = HLP.storageReport;
  if (!report || HLP.storageBusy || hlStorageCleanActive(HLP.storageClean)) return;
  const topic = hlStorageTopics(report).rows.find(function (r) { return r.id === ui.topicId; });
  if (!topic) return;
  const pickedItems = hlStorageTopicItems(topic, ui).filter(function (item) { return !ui.itemUnchecked.has(item.resource); });
  if (!pickedItems.length) return;
  const totalBytes = pickedItems.reduce(function (n, item) { return n + item.bytes; }, 0);
  ui.confirm = {
    mode: 'topic',
    body: {
      topicId: topic.id,
      items: pickedItems.map(function (item) { return { resource: item.resource, version: item.version }; })
    },
    text: tc('hl.system.storageConfirmTopic', topic.title, hlStorageSize(totalBytes), pickedItems.length)
  };
  dialog({ kind: 'hlStorageConfirm' });
};
A.hlStorageAskBackups = function () {
  const ui = hlStorageState(), report = HLP.storageReport;
  if (!report || HLP.storageBusy || hlStorageCleanActive(HLP.storageClean)) return;
  const backups = hlStorageBackups(report, ui);
  if (!backups.picked.length) return;
  ui.confirm = {
    mode: 'backups',
    body: { backups: backups.picked.map(function (item) { return { name: item.name, version: item.version }; }) },
    text: tc('hl.system.storageConfirmBackups', backups.picked.length, hlStorageSize(backups.bytes))
  };
  dialog({ kind: 'hlStorageConfirm' });
};
A.hlStorageAskAccounts = function () {
  const ui = hlStorageState(), report = HLP.storageReport;
  if (!report || HLP.storageBusy || hlStorageCleanActive(HLP.storageClean)) return;
  const chosen = hlStorageAccounts(report, ui);
  if (!chosen.picked.length) return;
  const byAccount = new Map();
  chosen.picked.forEach(function (x) {
    if (!byAccount.has(x.account.accountId)) byAccount.set(x.account.accountId, []);
    byAccount.get(x.account.accountId).push({ path: x.item.path, version: x.item.version });
  });
  ui.confirm = {
    mode: 'accounts',
    body: { accounts: Array.from(byAccount, function (entry) { return { accountId: entry[0], items: entry[1] }; }) },
    text: tc('hl.system.storageConfirmAccounts', byAccount.size, chosen.picked.length, hlStorageSize(chosen.bytes))
  };
  dialog({ kind: 'hlStorageConfirm' });
};
A.hlStorageConfirmCancel = function () {
  if (HLP.storageBusy) return;
  hlStorageState().confirm = null;
  dialog({ kind: 'hlStorage' });
};
A.hlStorageConfirmRun = function () {
  const ui = hlStorageState(), confirm = ui.confirm;
  if (!confirm || !confirm.body || HLP.storageBusy || hlStorageCleanActive(HLP.storageClean)) return;
  HLP.storageBusy = true;
  render(true);
  return hlFetch('POST', '/api/host/storage/clean', confirm.body).then(function (job) {
    HLP.storageCleanStartedId = job.id;
    if (!HLP.storageClean || HLP.storageClean.id !== job.id || hlStorageCleanActive(HLP.storageClean)) {
      HLP.storageClean = job;
    }
    HLP.storageCleanDismissed = '';
    if (confirm.mode === 'topics') ui.picked.clear();
    if (confirm.mode === 'topic') ui.itemUnchecked.clear();
    if (confirm.mode === 'backups') ui.backupPicked.clear();
    if (confirm.mode === 'accounts') { ui.accountPicked = null; ui.accountSeen = null; }
    ui.confirm = null;
    HLP.storageReport = null;
    S.dialog = null;
    if (hlStorageCleanActive(HLP.storageClean)) toast(tc('hl.system.storageCleanStarted'));
  }, function (error) {
    if (error && error.status === 409) {
      toast(tc('hl.system.storageCleanBusy'));
      return;
    }
    hlFail(error);
  }).finally(function () {
    HLP.storageBusy = false;
    render(true);
  });
};
A.hlStorageCleanCancel = function () {
  if (!hlStorageCleanActive(HLP.storageClean) || HLP.storageCancelBusy) return;
  HLP.storageCancelBusy = true;
  render(true);
  return hlFetch('POST', '/api/host/storage/clean/cancel').then(function (res) {
    const job = res && res.job;
    if (job && (!HLP.storageClean || HLP.storageClean.id !== job.id || hlStorageCleanActive(HLP.storageClean))) {
      HLP.storageClean = job;
    }
  }, hlFail).finally(function () {
    HLP.storageCancelBusy = false;
    render(true);
  });
};
A.hlStorageCleanDismiss = function () {
  if (HLP.storageClean) HLP.storageCleanDismissed = HLP.storageClean.id;
  render(true);
};
A.hlMemberAdd = function (d) {
  const adapter = (HLP.adapters || []).find(function (a) { return a.name === d.name; });
  if (!adapter) return;
  return hlMemberOpenForm(hlQuickMember(adapter), { creating: true, adapterTitle: adapter.title });
};
/* Create a member from template + form changes, stripping read-only host fields. */
function hlMemberSave(m, more) {
  const { kind, canReceive, envKeys, quota, ...profile } = m;
  return hlFetch('POST', '/api/members', Object.assign(profile, more));
}
function hlOptionEqual(a, b) {
  if (a === b) return true;
  return JSON.stringify(a) === JSON.stringify(b);
}
A.hlMemberToggle = function (d) {
  const m = hlMember(d.id);
  if (m) hlFetch('POST', '/api/members', { id: m.id, enabled: !m.enabled }).catch(hlFail);
};
A.hlMemberRemove = function (d) { const m = hlMember(d.id); dialog({ title: tc('hl.members.removeTitle', m.name), text: tc('hl.members.removeText'), ok: tc('hl.common.remove'), on: function () { return hlFetch('DELETE', '/api/members/' + d.id); } }); };
/* A member edit stays in the same dialog while the adapter refreshes its declarations. */
function hlMemberFieldValue(f) { return f.value; }
function hlMemberAdapter(edit, adapterName) {
  return (edit.clients || HLP.adapters || []).find(function (a) { return a.name === adapterName; }) || null;
}
function hlMemberCapabilities(edit, adapterName) {
  return hlMemberAdapter(edit, adapterName)?.capabilities || null;
}
function hlMemberTemplateOptions(edit, adapterName) {
  const options = hlMemberAdapter(edit, adapterName)?.memberTemplate?.options;
  return options && typeof options === 'object' ? pdlClone(options) : {};
}
function hlMemberBaseOptions(edit, adapterName, keyId) {
  const m = edit.member;
  const base = adapterName === m.adapter ? pdlClone(m.options || {}) : hlMemberTemplateOptions(edit, adapterName);
  if (keyId !== (m.key || '')) delete base.contextWindow;
  return base;
}
function hlMemberProvisionalOptions(capabilities, keyId, savedOptions) {
  const fields = [];
  const command = capabilities?.command || '';
  if (command || capabilities?.requiresCommand || savedOptions?.command !== undefined) {
    fields.push({
      key: 'command', label: tc('hl.members.commandLabel'), kind: 'string', default: command,
      ...(capabilities?.requiresCommand ? { required: true } : {}),
    });
  }
  if (command || capabilities?.requiresCommand || keyId || savedOptions?.model !== undefined || capabilities?.account) {
    fields.push({
      key: 'model', label: tc('hl.members.modelLabel'), kind: 'string', default: '',
      placeholder: tc('hl.members.modelPlaceholder'),
      ...(!capabilities?.requiresCommand ? { suggestions: [] } : {}),
    });
  }
  fields.push({ key: 'env', label: tc('hl.members.envLabel'), kind: 'map' });
  return fields;
}
function hlMemberConfigDetail(edit, options, savedOptions, savedEnv) {
  const scope = 'member-edit:' + edit.editId + ':' + edit.adapter;
  const busy = !!edit.reading;
  const sameAdapter = !edit.creating && edit.adapter === edit.member.adapter;
  edit.rawFields = options;
  const fields = options.map(function (field) {
    const key = field.key || field.id;
    const isEnv = key === 'env';
    const envPending = isEnv && sameAdapter && !edit.envLoaded;
    const saved = isEnv ? (savedEnv || {}) : (savedOptions || {})[key];
    const isModel = key === 'model' || Array.isArray(field.suggestions);
    const error = field.error
      || (isModel && !busy && edit.optionsError ? edit.optionsError : undefined)
      || (isEnv && sameAdapter && edit.envError ? edit.envError : undefined);
    return Object.assign({}, field, {
      key: key,
      value: saved !== undefined ? saved : field.default,
      ...(envPending ? { readonly: true } : {}),
      ...(error !== undefined ? { error: error } : {}),
      refreshAction: field.refreshAction || (error || isModel ? 'hlMemberRefresh' : ''),
      refreshBusy: isModel && busy,
      refreshTip: isModel && busy ? tc('hl.members.askingModels') : '',
    });
  });
  return { scope: scope, stateKey: scope, fields: fields, commitMode: 'external' };
}
function hlMemberPopupAlive(popup) {
  const edit = popup?.memberEdit;
  if (!edit || edit.closed || popup.signal?.aborted) return false;
  return S.dialog === popup || !!edit.submitting;
}
function hlMemberRenderPopup(popup) {
  if (S.dialog === popup) render(true);
}
function hlMemberBuildFields(popup) {
  const edit = popup.memberEdit, m = edit.member;
  dlgSync();
  const current = new Map((popup.baseFields || []).filter(function (f) { return f.id; }).map(function (f) { return [f.id, f]; }));
  const clients = edit.clients || HLP.adapters || [];
  const capabilities = hlMemberCapabilities(edit, edit.adapter);
  const protocols = capabilities?.keys || [];
  const hasCredentials = !!(protocols.length || capabilities?.account || edit.key);
  const allKeys = edit.allKeys || [];
  const keys = allKeys.filter(function (k) { return protocols.includes(k.protocol) || (capabilities?.account && k.adapter === edit.adapter); });
  edit.apiKey = keys.some(function (k) { return k.id === edit.key && k.protocol; });
  const adapterOptions = clients.length ? clients.map(function (a) { return [a.name, a.title]; }) : [[edit.adapter, edit.adapter]];
  if (edit.adapter && !adapterOptions.some(function (o) { return o[0] === edit.adapter; })) adapterOptions.push([edit.adapter, edit.adapter]);
  const client = { id: 'hl-m-adapter', label: tc('hl.members.clientLabel'), value: edit.adapter, original: m.adapter,
    options: adapterOptions, change: 'hlMemberClient', help: tc('hl.members.clientHelp') };
  const key = { id: 'hl-m-key', label: tc('hl.members.keyLabel'), value: edit.key, original: m.key || '',
    options: [['', tc('hl.members.keyNone')]].concat(keys.map(function (k) { return [k.id, k.adapter ? k.name : tc('hl.members.keyOption', k.name, k.protocol)]; })),
    change: 'hlMemberKey', help: capabilities?.account ? tc('hl.keys.memberHelp') : keys.length ? tc('hl.members.keyHelpHas') : tc('hl.members.keyHelpNone', protocols.join(tc('hl.common.sepList'))) };
  if (edit.key && !keys.some(function (k) { return k.id === edit.key; })) {
    key.options.push([edit.key, edit.allKeys ? tc('hl.members.keyMissing') : tc('common.loading')]);
  }
  const hasModelField = (edit.configDetail?.fields || []).some(function (f) { return f.key === 'model' || Array.isArray(f.suggestions); });
  if (edit.adapterChanged) {
    client.foot = tc('hl.members.adapterChanged', edit.adapterChanged);
    client.footTone = 'danger';
  } else if (edit.optionsError && !edit.reading && !hasModelField) {
    const where = hasCredentials ? key : client;
    where.foot = edit.optionsError;
    where.footTone = 'danger';
    where.links = [{ label: tc('hl.common.refresh'), act: 'hlMemberRefresh' }];
  }
  const base = ['hl-m-name', 'hl-m-handle', 'hl-m-photo', 'hl-m-color'].map(function (id) { return current.get(id); })
    .concat(client, hasCredentials ? [key] : [], [{ block: { type: 'component', use: 'configForm', props: '$.memberConfigForm' } }]);
  popup.baseFields.splice(0, popup.baseFields.length, ...base);
}
async function hlMemberEditSave(popup) {
  const edit = popup.memberEdit;
  edit.submitting = true;
  try {
    if (edit.detailPromise) await edit.detailPromise.catch(function () {});
    if (edit.metaPromise) await edit.metaPromise.catch(function () {});
    const member = edit.member;
    if (!edit.creating) {
      const liveMember = hlMember(member.id);
      const changedAdapter = edit.adapterChanged || (liveMember && liveMember.adapter && liveMember.adapter !== member.adapter ? liveMember.adapter : '');
      if (changedAdapter) {
        throw new Error(tc('hl.members.adapterChanged', changedAdapter));
      }
    }
    const fields = new Map(popup.fields.map(function (f) { return [f.id, f]; }));
    const name = fields.get('hl-m-name').value.trim(), handle = fields.get('hl-m-handle').value.trim();
    if (!name || !handle) return false;
    const photo = hlAvatarPng(fields.get('hl-m-photo')), color = fields.get('hl-m-color');
    const key = fields.get('hl-m-key')?.value ?? edit.key;
    const values = edit.configDetail ? cfValues(edit.configDetail) : {};
    const configFields = edit.configDetail?.fields || [];
    const hasEnvField = configFields.some(function (f) { return f.key === 'env'; });
    const formEnv = values.env && typeof values.env === 'object' ? values.env : undefined;
    delete values.env;
    const isApiKey = edit.allKeys ? edit.allKeys.some(function (k) { return k.id === key && k.protocol; }) : edit.apiKey;
    const capabilities = hlMemberCapabilities(edit, edit.adapter);

    if (edit.creating || edit.adapter !== member.adapter) {
      const next = hlMemberBaseOptions(edit, edit.adapter, key);
      configFields.forEach(function (field) {
        if (field.key === 'env') return; // This control writes member.env separately from the adapter's options.
        if (field.readonly || field.kind === 'operation' || field.visibility === 'private') { delete next[field.key]; return; }
        const value = values[field.key];
        if (field.kind === 'secret') {
          if (value !== '' && value != null) next[field.key] = value;
          else delete next[field.key];
          return;
        }
        if (field.required && (value === '' || value == null || (typeof value === 'string' && !value.trim()))) {
          throw new Error(tc('pcf.fill', field.label || field.key));
        }
        if (field.key === 'contextWindow' && value !== '' && value != null && (!Number.isSafeInteger(Number(value)) || Number(value) <= 0)) throw new Error(tc('hl.members.invalidWindow'));
        if (value === '' || value == null || String(value) === String(field.default ?? '')) delete next[field.key]; else next[field.key] = value;
      });
      if (isApiKey && !String(next.model ?? '').trim()) throw new Error(tc('hl.members.errNeedModel'));
      if (capabilities?.requiresCommand && !String(next.command ?? '').trim()) {
        throw new Error(tc('pcf.fill', tc('hl.members.commandLabel')));
      }
      if (edit.creating) {
        const changes = { name: name, handle: handle, avatarPng: photo };
        if (color.value !== color.original) changes.color = { primary: color.value };
        else if (member.color) changes.color = member.color;
        const env = hasEnvField ? formEnv : undefined;
        await hlMemberSave(member, Object.assign(changes, { adapter: edit.adapter, options: next, key: key, env: env }));
        toast(tc('hl.members.addedToast', name));
      } else {
        const patch = { id: member.id, adapter: edit.adapter, options: next };
        if (name !== member.name) patch.name = name;
        if (handle !== member.handle) patch.handle = handle;
        if (photo !== undefined) patch.avatarPng = photo;
        if (color.value !== color.original) patch.color = { primary: color.value };
        if (key !== (member.key || '')) patch.key = key || null;
        patch.env = hasEnvField && formEnv && Object.keys(formEnv).length ? formEnv : null;
        await hlFetch('POST', '/api/members', patch);
      }
    } else {
      const patch = { id: member.id };
      if (name !== member.name) patch.name = name;
      if (handle !== member.handle) patch.handle = handle;
      if (photo !== undefined) patch.avatarPng = photo;
      if (color.value !== color.original) patch.color = { primary: color.value };
      if (key !== (member.key || '')) patch.key = key || null;

      const baseOptions = member.options && typeof member.options === 'object' ? member.options : {};
      const optionsPatch = {};
      const keyChanged = key !== (member.key || '');
      let contextWindowUpdated = false;
      configFields.forEach(function (field) {
        if (field.key === 'env') return;
        if (field.readonly || field.kind === 'operation' || field.visibility === 'private') return;
        const value = values[field.key];
        if (field.kind === 'secret') {
          if (value !== '' && value != null) optionsPatch[field.key] = value;
          return;
        }
        if (field.required && (value === '' || value == null || (typeof value === 'string' && !value.trim()))) {
          throw new Error(tc('pcf.fill', field.label || field.key));
        }
        if (field.key === 'contextWindow' && value !== '' && value != null && (!Number.isSafeInteger(Number(value)) || Number(value) <= 0)) throw new Error(tc('hl.members.invalidWindow'));
        const cleared = value === '' || value == null || String(value) === String(field.default ?? '');
        const had = Object.hasOwn(baseOptions, field.key);
        if (had && hlOptionEqual(value, baseOptions[field.key])) {
          if (field.key === 'contextWindow' && !cleared) contextWindowUpdated = true;
          return;
        }
        if (field.key === 'contextWindow' && !cleared) contextWindowUpdated = true;
        if (cleared) {
          if (had) optionsPatch[field.key] = null;
        } else {
          optionsPatch[field.key] = value;
        }
      });
      if (keyChanged && Object.hasOwn(baseOptions, 'contextWindow') && !contextWindowUpdated) {
        optionsPatch.contextWindow = null;
      }
      const effectiveModel = Object.hasOwn(optionsPatch, 'model') ? (optionsPatch.model ?? '') : (baseOptions.model ?? '');
      const effectiveCommand = Object.hasOwn(optionsPatch, 'command') ? (optionsPatch.command ?? '') : (baseOptions.command ?? '');
      if (isApiKey && !String(effectiveModel).trim()) throw new Error(tc('hl.members.errNeedModel'));
      if (capabilities?.requiresCommand && !String(effectiveCommand).trim()) {
        throw new Error(tc('pcf.fill', tc('hl.members.commandLabel')));
      }
      if (Object.keys(optionsPatch).length) patch.options = optionsPatch;

      if (hasEnvField && edit.envLoaded && !edit.envError) {
        const baseEnv = member.env && typeof member.env === 'object' ? member.env : {};
        const nextEnv = formEnv || {};
        const envPatch = {};
        for (const [k, v] of Object.entries(nextEnv)) {
          if (!Object.hasOwn(baseEnv, k) || baseEnv[k] !== v) envPatch[k] = v;
        }
        for (const k of Object.keys(baseEnv)) {
          if (!Object.hasOwn(nextEnv, k)) envPatch[k] = null;
        }
        if (Object.keys(envPatch).length) patch.env = envPatch;
      }

      if (Object.keys(patch).length > 1) {
        await hlFetch('POST', '/api/members', patch);
      }
    }
    for (const field of popup.fields) {
      if (field.save && field.value !== field.original) {
        if (!popup.fields.includes(field)) continue;
        const value = field.value;
        await field.save(value);
        field.original = value;
      }
    }
    edit.closed = true;
    if (typeof cfResetPrefix === 'function') cfResetPrefix('member-edit:' + edit.editId + ':');
  } finally {
    edit.submitting = false;
  }
}
FORMS.hlMemberEdit = dialogSubmit;
formDraft('hlMemberEdit', {
  dirty: function () {
    const edit = S.dialog?.memberEdit;
    return S.dialog?.form === 'hlMemberEdit' && (S.dialog.fields.some(function (f) {
      if (f.block) return false;
      return f.avatar ? f.png !== undefined || f.reading || !!f.problem : !f.option?.readOnly && hlMemberFieldValue(f) !== f.original;
    }) || !!(edit?.configDetail && cfDirty(edit.configDetail.stateKey)));
  },
  drop: function () {
    const edit = S.dialog?.memberEdit;
    if (edit) edit.closed = true;
    const editId = edit?.editId;
    if (editId && typeof cfResetPrefix === 'function') cfResetPrefix('member-edit:' + editId + ':');
  }
});
function hlMemberOpenForm(m, opts) {
  const creating = !!opts?.creating;
  const editId = creating ? 'new' : m.id;
  if (typeof cfResetPrefix === 'function') cfResetPrefix('member-edit:' + editId + ':');
  const savedColor = typeof m.color === 'string' ? m.color : m.color?.primary;
  const rawTint = hlWho(m).tint;
  const tint = rawTint >= 1 ? rawTint : (HL.members.length % 6) + 1;
  const original = /^#[\da-f]{6}$/i.test(savedColor || '') ? savedColor.toLowerCase() :
    (typeof getComputedStyle === 'function' && typeof document !== 'undefined' && document.documentElement
      ? getComputedStyle(document.documentElement).getPropertyValue('--name-' + tint).trim()
      : '');
  const photo = hlAvatarField('hl-m-photo', { name: m.name, avatarPath: m.avatarPath, fixedColor: original });
  const snapshot = pdlClone(m);
  const envLoaded = creating || (snapshot.env && typeof snapshot.env === 'object');
  const edit = {
    creating: creating, editId: editId,
    member: snapshot, adapter: snapshot.adapter, key: snapshot.key || '', apiKey: false,
    reading: null, submitting: false, closed: false, optionsLoaded: false, optionsError: '',
    envLoaded: !!envLoaded, envError: '', adapterChanged: '', detailPromise: null, rawFields: null,
    lastOptions: null, lastOptionsScope: '',
    clients: HLP.adapters || null, allKeys: null, keysReading: null,
    metaPromise: null, configDetail: null,
  };
  const popup = {
    title: creating ? tc('hl.members.addTitle', opts?.adapterTitle || m.adapter) : tc('hl.members.editTitle', m.name),
    ok: tc('hl.common.save'), form: 'hlMemberEdit', wide: true,
    text: creating ? tc('hl.members.addText') : tc('hl.members.editText'),
    body: '',
    baseFields: [
      { id: 'hl-m-name', label: tc('hl.common.name'), value: m.name, original: m.name, req: true },
      { id: 'hl-m-handle', label: tc('hl.common.handle'), value: m.handle, original: m.handle, req: true },
      photo,
      { id: 'hl-m-color', label: tc('hl.members.colorLabel'), value: original, original: original,
        control: { type: 'color', id: '@id', value: '@value', label: '@label', slots: 'name', input: 'hlMemberColor' } }
    ],
    memberEdit: edit,
    on: function () { return hlMemberEditSave(popup); }
  };
  const fieldContext = { member: m };
  Object.defineProperty(popup, 'fields', {
    get: function () {
      if (creating) return this.baseFields;
      const sources = pdlSlotDef('member.edit.fields')?.from || [];
      return this.baseFields.concat(sources.flatMap(function (source) {
        if (!source.vm || source.hidden) return [];
        if (source.plugin) pdlPluginNeed(source.plugin);
        return vmRead(source.vm, fieldContext) || [];
      }));
    },
    configurable: true,
  });
  Object.defineProperty(popup, 'memberConfigForm', { get: function () { return edit.configDetail ? cfModel(edit.configDetail) : null; }, configurable: true });
  dialog(popup);
  const optionsPromise = hlMemberReadOptions(popup, snapshot.adapter, snapshot.key || '');
  edit.metaPromise = hlMemberEnsureMeta(popup);
  edit.detailPromise = creating ? null : hlMemberReadDetail(popup);
  return Promise.all([edit.metaPromise, optionsPromise, edit.detailPromise]);
}
async function hlMemberReadDetail(popup) {
  const edit = popup.memberEdit;
  try {
    const detail = await hlFetch('GET', '/api/members/' + encodeURIComponent(edit.member.id));
    if (!hlMemberPopupAlive(popup)) return;
    if (detail && typeof detail === 'object' && detail.id) {
      if (detail.adapter && detail.adapter !== edit.member.adapter) {
        edit.adapterChanged = detail.adapter;
        edit.envLoaded = false;
        edit.envError = tc('hl.members.adapterChanged', detail.adapter);
        if (edit.adapter === edit.member.adapter && edit.rawFields) {
          const savedOptions = hlMemberBaseOptions(edit, edit.adapter, edit.key);
          edit.configDetail = hlMemberConfigDetail(edit, edit.rawFields, savedOptions, {});
        }
        hlMemberBuildFields(popup);
        hlMemberRenderPopup(popup);
        return;
      }
      /* Keep the dialog's opening snapshot for form fields so untouched controls never overwrite concurrent edits;
         hydrate only the on-demand owner env templates from GET /api/members/:id. */
      edit.member.env = detail.env && typeof detail.env === 'object' ? pdlClone(detail.env) : undefined;
      edit.envLoaded = true;
      edit.envError = '';
      if (edit.adapter === edit.member.adapter && edit.rawFields) {
        const savedOptions = hlMemberBaseOptions(edit, edit.adapter, edit.key);
        const savedEnv = edit.member.env || {};
        edit.configDetail = hlMemberConfigDetail(edit, edit.rawFields, savedOptions, savedEnv);
        hlMemberBuildFields(popup);
        hlMemberRenderPopup(popup);
      }
    } else if (!edit.member.envKeys?.length) {
      edit.envLoaded = true;
      edit.envError = '';
      if (edit.adapter === edit.member.adapter && edit.rawFields) {
        const savedOptions = hlMemberBaseOptions(edit, edit.adapter, edit.key);
        edit.configDetail = hlMemberConfigDetail(edit, edit.rawFields, savedOptions, edit.member.env || {});
        hlMemberBuildFields(popup);
        hlMemberRenderPopup(popup);
      }
    }
  } catch (error) {
    if (!hlMemberPopupAlive(popup)) return;
    if (!edit.envLoaded) {
      edit.envError = tc('hl.members.optionsFail', error.message);
      if (edit.adapter === edit.member.adapter && edit.rawFields) {
        const savedOptions = hlMemberBaseOptions(edit, edit.adapter, edit.key);
        edit.configDetail = hlMemberConfigDetail(edit, edit.rawFields, savedOptions, {});
        hlMemberBuildFields(popup);
        hlMemberRenderPopup(popup);
      }
    }
  }
}
A.hlMemberEdit = function (d) {
  const m = hlMember(d.id);
  if (!hlHasMemberSettings(m)) return;
  return hlMemberOpenForm(m, { creating: false });
};
INPUTS.hlMemberColor = function (e) {
  dlgFieldById(e.target.id).value = e.target.value;
  dlgFieldById('hl-m-photo').avatar.lead.fixedColor = e.target.value;
};
async function hlMemberCredentialsRead() {
  const providers = PDL_PLUGINS.filter(function (pk) { return PDL_PLUGIN_FRAGS[pk]?.provides?.includes('memberCredentials'); });
  await Promise.allSettled(providers.map(function (pk) { return pdlPluginNeed(pk); }));
  return ENGINE_PARTS.memberCredentials ? ENGINE_PARTS.memberCredentials().catch(function () { return []; }) : [];
}
async function hlMemberEnsureMeta(popup) {
  const edit = popup.memberEdit;
  try {
    if (!edit.clients) {
      edit.clients = HLP.adapters || await hlAdaptersRead();
      if (!hlMemberPopupAlive(popup)) return;
      if (!edit.optionsLoaded && edit.reading && !edit.lastOptions) {
        const capabilities = hlMemberCapabilities(edit, edit.adapter);
        const savedOptions = hlMemberBaseOptions(edit, edit.adapter, edit.key);
        const savedEnv = edit.adapter === edit.member.adapter ? edit.member.env : {};
        edit.configDetail = hlMemberConfigDetail(edit, hlMemberProvisionalOptions(capabilities, edit.key, savedOptions), savedOptions, savedEnv);
      }
      hlMemberBuildFields(popup);
      hlMemberRenderPopup(popup);
    }
    const capabilities = hlMemberCapabilities(edit, edit.adapter);
    const hasCredentials = !!(capabilities?.keys?.length || capabilities?.account || edit.key);
    if (hasCredentials && edit.allKeys === null) {
      edit.keysReading ??= hlMemberCredentialsRead();
      const allKeys = await edit.keysReading;
      if (!hlMemberPopupAlive(popup)) return;
      edit.allKeys = allKeys;
      hlMemberBuildFields(popup);
      hlMemberRenderPopup(popup);
    }
  } catch (error) {
    if (hlMemberPopupAlive(popup)) { popup.error = tc('hl.members.optionsFail', error.message); hlMemberRenderPopup(popup); }
  }
}
async function hlMemberReadOptions(popup, using, keyId, fresh) {
  const edit = popup.memberEdit, m = edit.member, request = {};
  const changedAdapter = using !== edit.adapter;
  const changedKey = keyId !== edit.key;
  const capabilities = hlMemberCapabilities(edit, using);
  const savedOptions = hlMemberBaseOptions(edit, using, keyId);
  const stateKey = 'member-edit:' + edit.editId + ':' + using;
  const state = typeof CF_STATES !== 'undefined' ? CF_STATES.get(stateKey) : null;
  const optionsScope = using + '\0' + keyId;
  if (changedAdapter || changedKey) {
    edit.lastOptions = null;
    edit.lastOptionsScope = '';
    edit.optionsLoaded = false;
  }
  if (!changedAdapter && changedKey && state) {
    delete state.draft.contextWindow;
    delete state.errors.contextWindow;
  }
  edit.adapter = using;
  edit.key = keyId;
  edit.reading = request;
  edit.optionsError = '';
  popup.error = '';

  const savedEnv = using === m.adapter ? m.env : {};

  const reusable = edit.lastOptionsScope === optionsScope ? edit.lastOptions : null;
  const pendingOptions = reusable
    ? reusable.map(function (f) { const { error, ...rest } = f; return rest; })
    : hlMemberProvisionalOptions(capabilities, keyId, savedOptions);

  edit.configDetail = hlMemberConfigDetail(edit, pendingOptions, savedOptions, savedEnv);
  hlMemberBuildFields(popup);
  hlMemberRenderPopup(popup);

  const query = new URLSearchParams();
  if (keyId) query.set('key', keyId);
  if (fresh) query.set('fresh', '1');
  const path = '/api/adapters/' + encodeURIComponent(using) + '/options' + (query.size ? '?' + query : '');
  const result = await hlFetch('GET', path).then(
    function (options) { return { options: options }; },
    function (error) { return { error: error.message }; }
  );
  if (!hlMemberPopupAlive(popup) || edit.reading !== request) return;

  edit.reading = null;
  const caps = hlMemberCapabilities(edit, using);
  const finalSavedOptions = hlMemberBaseOptions(edit, using, keyId);
  const finalSavedEnv = using === edit.member.adapter ? edit.member.env : {};
  if (result.options) {
    edit.lastOptions = result.options;
    edit.lastOptionsScope = optionsScope;
    edit.optionsLoaded = true;
    edit.optionsError = '';
    edit.configDetail = hlMemberConfigDetail(edit, result.options, finalSavedOptions, finalSavedEnv);
  } else {
    edit.optionsError = tc('hl.members.optionsFail', result.error);
    const fallback = edit.lastOptionsScope === optionsScope && edit.lastOptions
      ? edit.lastOptions
      : hlMemberProvisionalOptions(caps, keyId, finalSavedOptions);
    if ((caps?.command || caps?.requiresCommand) && !fallback.some(function (f) { return f.key === 'command'; })) {
      fallback.unshift({
        key: 'command', label: tc('hl.members.commandLabel'), kind: 'string', default: caps.command || '',
        ...(caps?.requiresCommand ? { required: true } : {}),
      });
    }
    edit.configDetail = hlMemberConfigDetail(edit, fallback, finalSavedOptions, finalSavedEnv);
  }
  hlMemberBuildFields(popup);
  hlMemberRenderPopup(popup);
}
CHANGES.hlMemberClient = function (e) {
  const popup = S.dialog;
  const optionsPromise = hlMemberReadOptions(popup, e.target.value, '');
  popup.memberEdit.metaPromise = hlMemberEnsureMeta(popup);
  return Promise.all([popup.memberEdit.metaPromise, optionsPromise]);
};
CHANGES.hlMemberKey = function (e) { return hlMemberReadOptions(S.dialog, S.dialog.memberEdit.adapter, e.target.value); };
A.hlMemberRefresh = function () {
  const edit = S.dialog?.memberEdit;
  if (!edit || edit.reading) return;
  return hlMemberReadOptions(S.dialog, edit.adapter, edit.key, true);
};
/* 外观: appearance on this device, all of it through what the engine already keeps (the theme in use, light or dark, the background, sizes).
   The built-in theme colors share the layout and assets. Editing a preset creates a custom theme in this browser. */
function hlPalette(id) { return BUILTIN_PALETTES.find(function (b) { return b.id === id; }) || {}; }
VM.hlTheme = function () {
  const mode = S.tweaks.theme || 'system', t = pdlThemes(), st = S.style, pal = S.pdlPalette;
  const row = function (x, custom) {
    return { id: x.id, name: pdlRoName(x), editKey: custom ? 'theme:' + x.id : '', sub: custom ? tc('hl.theme.customSub', pdlText(hlPalette(x.palette).name)) : tc('hl.theme.sysSub'), custom: custom, pack: false, active: t.active === x.id,
      accent: ((((x.full || {}).tokens || {})[x.palette] || {}).light || {}).accent || hlPalette(x.palette).accent || '' };
  };
  const palettes = PDL_SYS_THEMES.map(function (x) { return row(x, false); });
  const packs = pdlThemePacks().map(function (p) {
    return { id: p.id, packId: p.theme, name: p.name, editKey: '', sub: tc('hl.theme.packSub', p.src || '1'), custom: false, pack: !p.builtin, active: t.active === p.id, accent: '' };
  });
  const customs = t.customs.map(function (c) { return row(c, true); });
  const themeGroups = [{ key: 'palettes', items: palettes }];
  if (packs.length) themeGroups.push({ key: 'packs', title: tc('hl.theme.themePacks'), items: packs });
  themeGroups.push({ key: 'customs', title: tc('hl.theme.customThemes'), items: customs });
  return { modes: ['system', 'light', 'dark'].map(function (v) { return { v: v, active: mode === v, thumb: (v === 'dark' ? [] : [{ palette: pal, mode: 'light' }]).concat(v === 'light' ? [] : [{ palette: pal, mode: 'dark' }]) }; }),
    themes: palettes.concat(packs, customs), themeGroups: themeGroups,
    style: Object.assign({}, st, { motion: st.motion || 'system' }), density: S.tweaks.compact ? 'compact' : 'comfort' };
};
A.hlThemeMode = function (d) { S.tweaks.theme = d.v; store.set('tweaks', S.tweaks); themeSync(); render(true); };
A.themeFlip = function () { const dark = S.tweaks.theme === 'dark' || (S.tweaks.theme === 'system' && matchMedia('(prefers-color-scheme: dark)').matches); A.hlThemeMode({ v: dark ? 'light' : 'dark' }); };
A.hlThemeStyle = function (d) { const p = {}; p[d.k] = d.v; styleSet(p); };
CHANGES.stylePick = function (e) { const p = {}; p[e.target.dataset.k] = e.target.value; styleSet(p); };
CHANGES.densityPick = function (e) { S.tweaks.compact = e.target.value === 'compact'; store.set('tweaks', S.tweaks); render(true); };
matchMedia('(prefers-reduced-motion: reduce)').addEventListener('change', function () { applyStyle(); });
/* Back to how the theme came: sizes, motion and corners are part of the theme in use. It can be taken back. */
RESETS.style = {
  get: function () { return (S.pdlDoc && S.pdlDoc.full.style) || {}; },
  set: function (v) { if (JSON.stringify(v) === JSON.stringify(RESETS.style.get())) return; pdlDocEdit(function (full) { full.style = v; }); applyStyle(); },
  def: function () { return {}; }, text: function () { return tc('hl.theme.styleReset'); }
};
/* Export & import: custom themes export as .hostlet-theme.json; installed packs export as .zip; import accepts both .json and .zip. */
A.hlThemeExport = function (d) { return A.pdlThemeExport(d); };
A.hlThemeImport = function () {
  PLATFORM.pickFile('.json,.zip,application/json,application/zip', function (file) {
    if (/\.zip$/i.test(file.name)) {
      THEME_PACKS.install(file).then(function (r) {
        if (r.custom) {
          const why = pdlThemePackWhy(r.custom);
          if (why) { toast(why); return; }
          const c = pdlThemeAdd(r.custom); toast(tc('hl.theme.imported', c.name)); render(true);
          return;
        }
        return THEME_PACKS.list().then(function (list) {
          pdlPacksRefresh(list, r.id);
          toast(tc('hl.theme.packInstalled', (r.pack && r.pack.name) || r.id));
        });
      }).catch(function (err) { toast((err && err.message) || tc('hl.theme.notThemeFile')); });
      return;
    }
    file.text().then(function (text) {
      let pack = null; try { pack = JSON.parse(text); } catch (e) { /* said below */ }
      const why = pack ? pdlThemePackWhy(pack) : tc('hl.theme.notThemeFile');
      if (why) { toast(why); return; }
      const c = pdlThemeAdd(pack); toast(tc('hl.theme.imported', c.name)); render(true);
    });
  });
};
/* The window's background: none, the one the theme brings, or a picture of one's own. One's own pictures are kept in
   this browser (the platform's asset store), not on the host: how the console looks is this device's. Only the one in
   use is read when the page starts. */
const BG_LIMIT = 20, BG_FILE_LIMIT = 20 * 1024 * 1024;
const BG_SAID_KEYS = { unsupportedImage: 'hl.theme.bgUnsupported', limit: 'hl.theme.bgLimit', tooLarge: 'hl.theme.bgTooLarge', saveFailed: 'hl.theme.bgSaveFail', readFailed: 'hl.theme.bgReadFail' };
S.bgError = '';
VM.themeBg = function () {
  const b = S.bg;
  return { home: b.home || 'none', homeTr: 100 - b.homeTr, on: !!b.home && b.home !== 'none', full: b.images.length >= BG_LIMIT, feedback: BG_SAID_KEYS[S.bgError] ? tc(BG_SAID_KEYS[S.bgError], BG_LIMIT) : S.bgError,
    options: [{ v: 'none', label: tc('hl.theme.bgNone') }, { v: PDL_LAYOUT.background.image, label: tc('hl.theme.bgBuiltin') }].concat(b.images.map(function (x) { return { v: x.id, label: FORMATS.stem(x.name), remove: { act: 'bgRemove', args: { id: x.id }, label: tc('hl.common.delete') } }; })) };
};
function bgShown() { renderForget(); render(true); }   /* the pages kept under the one in front were drawn with the old background */
function bgRead(id) {
  if (!S.bg.images.some(function (x) { return x.id === id; }) || ASSET_LAYERS.user[id]) return Promise.resolve();
  return PLATFORM.assets.get(id).then(function (a) { if (!a) throw new Error(); ASSET_LAYERS.user[id] = a; }).catch(function () { S.bgError = 'readFailed'; });
}
onStart('late', function () { return bgRead(S.bg.home); });
CHANGES.bgPick = function (e) { S.bgError = ''; bgSet({ home: e.target.value }); bgRead(e.target.value).then(bgShown); };
/* The veil follows the handle while it is dragged; what it is left at is kept. */
INPUTS.bgOp = function (e) { BG_LIVE = { homeTr: 100 - +e.target.value }; liveVar('--veil-g', bgState().g + '%'); ctGridSync(); };
document.addEventListener('change', function (e) { if (!BG_LIVE || e.target.dataset.input !== 'bgOp') return; const p = BG_LIVE; BG_LIVE = null; bgSet(p); bgShown(); });
function bgReadImage(file) {
  return new Promise(function (resolve, reject) {
    const src = URL.createObjectURL(file), image = new Image();
    image.onload = function () { resolve({ type: 'image', mime: file.type, name: file.name, src: src }); };
    image.onerror = function () { URL.revokeObjectURL(src); reject(new Error('unsupportedImage')); };
    image.src = src;
  });
}
async function bgAdd(files) {
  S.bgError = S.bg.images.length + files.length > BG_LIMIT ? 'limit' : files.some(function (f) { return f.size > BG_FILE_LIMIT; }) ? 'tooLarge' : '';
  if (S.bgError) { render(true); return; }
  try {
    const images = await Promise.all(files.map(bgReadImage)), added = [];
    for (const image of images) {
      const id = 'user.' + PLATFORM.uuid();
      ASSET_LAYERS.user[id] = await PLATFORM.assets.put(id, image); URL.revokeObjectURL(image.src);
      added.push({ id: id, name: image.name });
    }
    bgSet({ home: added[0].id, images: S.bg.images.concat(added) });
  } catch (error) { S.bgError = BG_SAID_KEYS[error.message] ? error.message : 'saveFailed'; }
  bgShown();
}
A.bgUpload = function () { PLATFORM.pickFiles('image/*', bgAdd); };
A.bgRemove = async function (d) {
  S.bgError = '';
  try { await PLATFORM.assets.remove(d.id); delete ASSET_LAYERS.user[d.id]; const b = S.bg; bgSet({ home: b.home === d.id ? 'none' : b.home, images: b.images.filter(function (x) { return x.id !== d.id; }) }); }
  catch (error) { S.bgError = 'saveFailed'; }
  bgShown();
};
A.hlInstanceStop = function (d) {
  const scope = d.all ? {} : { topicId: d.topic, memberId: d.member };
  hlFetch('POST', '/api/instances/stop', { scope: scope, force: false }).then(function (busy) {
    hlReload('instances').catch(hlFail);
    if (busy.length) dialog({ title: tc('hl.members.busyStopTitle', busy.length), text: tc('hl.members.busyStopText'), ok: tc('hl.members.busyStopOk'), on: function () {
      return hlFetch('POST', '/api/instances/stop', { scope: scope, force: true });
    } });
  }, hlFail);
};
A.hlPluginToggle = function (d, el) {
  const p = HLP.plugins.find(function (x) { return x.name === d.name; });
  if (!p || p.core || p.foundation) return;
  const off = !p.enabled;
  const send = function (confirm, plan) {
    const body = { action: off ? 'enable' : 'disable' };
    if (confirm) body.confirm = true;
    if (plan) body.plan = plan;
    return hlFetch('POST', hlPluginPath(p.name) + '/switch', body);
  };
  const restore = function () { if (el) el.setAttribute('aria-checked', off ? 'false' : 'true'); };
  const askSwitch = function (error) {
    const plan = error.data && error.data.plan;
    dialog({
      title: tc(off ? 'hl.ext.enablePluginTitle' : 'hl.ext.disablePluginTitle', p.title || p.name),
      text: h(error.message),
      ok: tc('hl.common.continue'),
      danger: false,
      on: function () {
        return send(true, plan).catch(function (err) {
          restore();
          if (err.status === 409) {
            askSwitch(err);
            return;
          }
          throw err;
        });
      },
    });
  };
  const run = function () {
    return send(false).catch(function (error) {
      restore();
      if (error.status !== 409) throw error;
      askSwitch(error);
    });
  };
  /* The switch flips itself when pressed; while the question is open nothing has changed yet, so it is put back until the answer is yes. */
  if (!off && p.caution) {
    restore();
    dialog({ title: tc('hl.ext.disablePluginTitle', p.title || p.name), text: p.caution, ok: tc('hl.common.close'), on: function () { return run(); } });
  } else {
    run().catch(hlFail);
  }
};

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
    return hlViewEntries('panel').map(function (v) { return v.id; }).filter(function (k) { return k !== main && k !== home; });
  },
  content: function (f, a) { return hlResourceProvider()?.panelContent?.(f, a) || f; },
  chromeVM: function () { return { width: S.ws.width, launcherOpen: S.ws.pop === 'launcher', wide: !!S.panelWide }; },
  files: function () { return []; },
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
A.fileOpen = function (d, el) {
  if (!HL.topic || !d.v) return;
  return hlResourceProvider()?.openPath?.(d.v, el);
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
