/* Markdown links and resource kinds, read marking, and how a message is drawn. */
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
        referenceLabelsRefresh(function (addr) { return mdResourceKind(addr) === name; }, true);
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
  return HL_RESOURCE_KINDS.get(mdResourceKind(resource)) || null;
}
MD_REF.link = function (href) {
  const page = webPageLink(href);
  if (page) return { href: page, ...MD_REF.anchor(page) };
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
  const name = path.slice(root.length).split('/')[0];
  return /^top_[\w-]+$/.test(name) ? name : HL.topics.values().find(function (topic) { return topic.dir === root + name; })?.id;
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
  return hlFetch('POST', webApiPath('/api/topics/:id/read', { id: topicId }), { messageId: mid }).catch(hlFail);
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
/* Keep pre-open floor replies surfaced by an active turn visible for the rest of this visit once that turn ends. */
function hlKeepTurnFloorTriggers(t, turn, message) {
  if (!t || !turn) return;
  const rawHead = (message && message.thread && message.thread !== message.id ? message.thread : null)
    || (turn.thread && turn.thread !== turn.messageId ? turn.thread : null);
  if (!rawHead || t.openFloors?.has(rawHead) || t.closedFloors?.has(rawHead)) return;
  const ids = [];
  const replyTo = turn.replyTo || message?.replyTo;
  if (replyTo && replyTo !== rawHead) ids.push(replyTo);
  for (const id of (turn.read || [])) if (id && id !== rawHead) ids.push(id);
  if (!ids.length) return;
  const byId = new Map((t.messages || []).map(function (m) { return [m.id, m]; }));
  for (const id of ids) {
    const m = byId.get(id);
    if (!m || m.thread !== rawHead || m.id === rawHead) continue;
    const revealed = t.revealedFloors ??= new Map();
    let set = revealed.get(rawHead);
    if (!set) { set = new Set(); revealed.set(rawHead, set); }
    set.add(id);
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
    hlFetch('POST', webApiPath('/api/topics/:id/read', { id: topicId }), { messageId: sendIds }).then(function () {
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
  const members = hlIdentities().filter(function (m) { return m.handle; }).sort(function (a, b) { return b.handle.length - a.handle.length; });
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
const HL_TOPIC_LINK_RE = /\[([^\[\]\n\u2063]+)\]\((?:#chat-)?((?:[a-z][a-z0-9]*:[a-z0-9]+\/topic\/)?top_[\w-]+)\)\u2063/g;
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
  return '[' + hlTopicSafeTitle(title, id) + '](' + (webAway(id) ? '' : '#') + webAddress(id) + ')';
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
function hlTrustedLocalFileSender(from, topicId = HL.topic?.id) {
  if (!from || (typeof webAway === 'function' && webAway(topicId ?? ''))) return false;
  if (from.kind === 'system') return true;
  if (from.kind !== 'member') return false;
  if (from.id === HL.owner.id) return true;
  const member = hlMember(from.id);
  return !!member && (member.kind === 'person' || member.kind === 'agent');
}
function hlMdFrom(text, from, links, topicId = HL.topic?.id) {
  const html = mdHtml(hlStripMentionMarks(text), links, hlTrustedLocalFileSender(from, topicId) ? undefined : { localFiles: false });
  if (!hlMentionSyntax || hlFromPerson(from)) return html;
  let handles;
  return mdPassiveMentions(html, function (line) {
    handles ??= hlIdentities().map(hlMentionCandidate);
    return hlMentionSyntax.leadingMentionEnd(line, handles);
  });
}
/* What a finished message says does not change: its markdown is worked out once for as long as the topic stays open (kept by the part, or the message, that holds the text). */
let HL_MD = new WeakMap(), HL_PERSON_MD = new WeakMap(), HL_UNTRUSTED_MD = new WeakMap(), HL_PERSON_UNTRUSTED_MD = new WeakMap();
function hlMdInvalidate() {
  HL_MD = new WeakMap();
  HL_PERSON_MD = new WeakMap();
  HL_UNTRUSTED_MD = new WeakMap();
  HL_PERSON_UNTRUSTED_MD = new WeakMap();
}
function hlMdCache(from, topicId = HL.topic?.id) {
  const trusted = hlTrustedLocalFileSender(from, topicId);
  if (hlFromPerson(from)) return trusted ? HL_PERSON_MD : HL_PERSON_UNTRUSTED_MD;
  return trusted ? HL_MD : HL_UNTRUSTED_MD;
}
function hlMdKept(part, from) {
  const cache = hlMdCache(from);
  let html = cache.get(part); if (html === undefined) cache.set(part, html = hlMdFrom(part.text, from));
  return html;
}
/* Only filenames in the attachment list can supply a mark. */
const HL_PIC = /\.(png|jpe?g|gif|webp|svg|avif|bmp)$/i;
const HL_COMPOSE_INPUT = 'hl-input';
function hlFileName(path) { return path.split('/').pop(); }
function hlFileUrl(path, topicId = HL.topic.id) { return webApiPath('/api/topics/:id/attachments/:name', { id: topicId, name: hlFileName(path) }); }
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
  /* The other end may be out of reach from here (a topic that stays on its own host): it is named, and leads nowhere. */
  const link = { dir: ref.dir, title: ref.title, act: ref.address ? 'hlGo' : '', args: { a: ref.address } };
  if (!ref.address) return { ...link, icon: ref.dir === 'in' ? 'relayIn' : 'relayOut', sub: '', summary: '', tip: ref.title };
  if (ref.dir === 'in') {
    const inFloor = ref.address.startsWith(webAddress(HL.topic.id) + '/');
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
/* A tool call's icon by what the client says it does (its kind, ACP's ToolKind); one without a kind (older messages,
   MCP tools) gets the plain one. */
const HL_TOOL_ICONS = { execute: 'terminal', edit: 'pen', delete: 'pen', move: 'pen', read: 'file', search: 'globe', fetch: 'globe', think: 'spark' };
function hlStep(p, key) {
  if (p.type === 'thinking') return { key: key, kind: 'think', icon: 'spark', title: tc('hl.msg.think'), sub: hlLine(p.text, 110), text: p.text, trimmed: !!p.trimmed };
  const tone = p.status === 'failed' ? 'danger' : '', icon = p.agent ? 'robot' : HL_TOOL_ICONS[p.kind] || 'wrench';
  return { key: key, kind: 'tool', icon: icon, title: (p.agent ? tc('hl.msg.subagentPrefix') : '') + p.name, sub: hlLine(p.input, 110), state: p.status === 'running' ? tc('hl.common.running') : p.status === 'failed' ? tc('hl.common.failed') : '', tone: tone, running: p.status === 'running', input: p.input || '', output: p.output || '', trimmed: !!p.trimmed };
}
function hlReadReceipt(m) {
  return m?.status === 'completed' && m.turnId && !m.content && !m.parts?.length && !m.attachments?.length;
}
/* A reply as a post: what the member said. How it got there (what it was given, thinking, tools) is the trajectory's to show.
   x.inFloor: it is kept under a message of the main line, and is drawn set in from it. */
function hlItem(x, working, archived, adjacent, savedById) {
  const m = x.m, live = x.turn;
  const member = m.from.kind === 'member' && hlMember(m.from.id);
  const identity = member || (m.from.kind === 'member' && hlIdentity(m.from.id, HL.topic?.id));
  const turn = live || HL.topic.turns[m.turnId || m.id];
  const model = hlTurnModel(turn) || (!live ? hlTurnModel(m) : '');
  const requestedModel = turn?.modelMismatch || m.modelMismatch;
  const modelWarning = model && !live && requestedModel ? tc('hl.msg.actualModel', requestedModel, model) : '';
  const restrictedTag = typeof hlMsgVisibilityTag === 'function'
    ? hlMsgVisibilityTag(m, HL.topic?.id)
    : (m?.visibility === 'local' && typeof hlTopicHasLocalScope === 'function' && hlTopicHasLocalScope(HL.topic?.id) ? tc('hl.msg.localOnly') : '');
  const restricted = !!restrictedTag;
  if (x.retried && !HL.topic.expandedRetries.has(m.id)) {
    const result = tc(m.terminal?.status === 'canceled' ? 'hl.common.canceled' : 'hl.msg.unfinished');
    const reason = m.terminal?.reason;
    return { mid: m.id, kind: 'retried', inFloor: x.inFloor, restricted: restricted, restrictedTag: restrictedTag, modelWarning, foot: model, summary: tc('hl.msg.retriedSummary', member?.name || m.from.id, result, reason ? tc('hl.common.colon') + hlLine(reason, 64) : '') };
  }
  const parts = live ? live.parts : m.parts || [], u = turn && turn.usage, segs = [], trace = [];
  let hidden = live ? 0 : m.steps?.count || 0;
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
    segs: segs, inFloor: x.inFloor, restricted: restricted, restrictedTag: restrictedTag, text: m.content || '', running: !!live, memberId: m.from.id,
    localFiles: hlTrustedLocalFileSender(m.from, HL.topic?.id),
    actx: {
      mid: m.id, archived: archived, running: !!live, memberId: m.from.id,
      canReply: !live && !archived && hlTopicViewSpec(HL.topic?.id)?.composer !== false && m.from.kind === 'member' && (m.from.id === HL.owner.id || !!identity?.canReceive || identity?.kind === 'external' || (m.parts || []).some(function (part) { return !!part.answerTo; })),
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
    canRetry: !!terminal && !archived && !hlCant(HL.topic?.id, 'a2a.retry') && !!member?.enabled && !x.retried && !queued && !!m.turnId,
    turnId: turnId,
    expandedRetry: !!x.retried,
    permissions: permissions,
    modelWarning: modelWarning,
    foot: foot.join(' · '), steps: turnId ? steps : '', usage: usage.join(' · '),
    delivery: !live && m.to && m.to.length ? hlDeliveryOf(HL.topic, m, working).items : null
  };
}
/* What a saved message asks of each recipient now, and whether it waits for the person. Both views draw marks from
   this one judgement. The order is that of the host's facts: not yet handed over, being handled, last attempt failed
   or canceled, then the receipt of the reply that read it. Only a running turn can still be working on one. */
function hlDeliveryOf(t, m, working) {
  const unread = (t?.unread || []).filter(function (u) { return u.messageId === m.id; });
  const stalled = (t?.stalled || []).filter(function (u) { return u.messageId === m.id; });
  const items = (m.to || []).map(function (id) {
    const who = { kind: 'member', id: id }, waiting = unread.find(function (u) { return u.memberId === id; });
    if (waiting) return { who: who, state: waiting.deferred ? 'deferred' : 'pending' };
    const active = working?.get(id);
    if (active) return { who: who, state: 'working', live: 'streaming', open: { act: 'msgJump', args: { mid: active } } };
    const stuck = stalled.find(function (u) { return u.memberId === id; });
    if (stuck?.error) return { who: who, state: 'failed', live: '', detail: stuck.error, retry: { act: 'hlRetryDelivery', args: { id: m.topicId || t.id, mid: m.id } } };
    if (stuck) return { who: who, state: stuck.state, live: '', ...(stuck.replyId ? { open: { act: 'msgJump', args: { mid: stuck.replyId } } } : {}) };
    const receipt = m.readBy?.[id];
    /* Who has read what is only known where the conversation is kept. */
    if (!receipt) return { who: who, state: webAway(m.topicId) ? 'delivered' : 'read' };
    return { who: who, state: receipt.state, live: '', open: { act: 'msgJump', args: { mid: receipt.replyId } } };
  });
  const needsOwner = unread.some(function (u) { return u.memberId === HL.owner.id; })
    || (typeof hlPartNeedsOwner === 'function' && hlPartNeedsOwner(m));
  return { items: items, needsOwner: needsOwner };
}
A.hlRetryDelivery = function (d) {
  return hlFetch('POST', webApiPath('/api/topics/:id/messages/:mid/retry', { id: d.id, mid: d.mid }), {}).catch(hlFail);
};
