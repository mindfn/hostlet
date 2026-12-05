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
const HL_CHAT_TO_ME = '@me';
/* Fragment links in every Markdown surface use the same in-app navigation as the sidebar. */
MD_REF.anchor = function (href) {
  const a = href.slice(1);
  return { act: 'hlGo', args: { a: a }, tip: a.includes('?source=') ? tc('hl.msg.jumpSourceTip') : '' };
};
/* Canonical resource links (res:topic/..., res:ref/..., res:work/...) open in the workbench viewer via selection source navigation. */
function hlParseResourceLink(href) {
  const raw = /^res:(?:topic|ref)\//.test(href) ? href.replace(/(?:#L\d+(?:-L?\d+)?|:\d+(?:-\d+)?)$/, '') : href;
  const parts = raw.split('/'), kind = parts[0], owner = parts[1], rest = parts.slice(2);
  if (kind !== 'res:topic' && kind !== 'res:ref' && kind !== 'res:work') return null;
  if (!owner || !/^[\w-]+$/.test(owner) || !rest.length || (kind === 'res:work' && rest.length !== 1)) return null;
  let decoded;
  try {
    decoded = rest.map(decodeURIComponent);
    if (decoded.some(function (part) { return !part || /[/\\\0]/.test(part) || part === '.' || part === '..'; })) return null;
  } catch (e) { return null; }
  const resource = [kind, owner].concat(decoded.map(encodeURIComponent)).join('/');
  return {
    kind: kind.slice(4),
    topicId: kind === 'res:ref' ? (HL.topic?.id || '') : owner,
    path: decoded.join('/'),
    resource: resource,
  };
}
MD_REF.link = function (href) {
  const parsed = hlParseResourceLink(href);
  if (!parsed) return null;
  if (parsed.topicId) {
    const addr = hlSelectionAddress(parsed.topicId, { resource: parsed.resource });
    return { href: addr, act: 'hlGo', args: { a: addr.slice(1) }, tip: parsed.path || parsed.resource };
  }
  return { act: 'hlResourceOpen', args: { resource: parsed.resource }, tip: parsed.path || parsed.resource };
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
  const roots = (HL.about?.id === HL.topic?.id ? HL.about.roots || [] : []).map(function (r) { return r.dir; })
    .concat([...HL.topics.values()].map(function (t) { return t.dir; })).filter(Boolean);
  return hlTopicIdAtPath(path) || roots.some(function (dir) { return path === dir || path.startsWith(dir + '/'); })
    ? { file: { v: path } } : null;
};
A.hlGo = function (d) {
  hlOpen(d.a, HU.inbox ? function () { HU.inbox = false; render(true); } : undefined);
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
  if (!HL_PIC.test(d.path)) return A.hlFileOpen({ p: '0:' + d.path, refresh: true });
  dialog({ kind: 'hlMedia',
    args: { name: hlFileName(d.path), media: { id: 'att:' + d.path, kind: 'image', src: hlFileUrl(d.path), label: hlFileName(d.path), marks: [], zoom: true } } });
};
function hlStep(p, key) {
  if (p.type === 'thinking') return { key: key, kind: 'think', icon: 'spark', title: tc('hl.msg.think'), sub: hlLine(p.text, 110), text: p.text };
  const tone = p.status === 'failed' ? 'danger' : '', icon = p.agent ? 'robot' : p.name === 'shell' ? 'terminal' : p.name === 'edit' ? 'pen' : /search|fetch/i.test(p.name) ? 'globe' : 'wrench';
  return { key: key, kind: 'tool', icon: icon, title: (p.agent ? tc('hl.msg.subagentPrefix') : '') + p.name, sub: hlLine(p.input, 110), state: p.status === 'running' ? tc('hl.common.running') : p.status === 'failed' ? tc('hl.common.failed') : '', tone: tone, running: p.status === 'running', input: p.input || '', output: p.output || '' };
}
function hlReceived(topic, turn, key) {
  const input = turn?.inputText ?? turn?.inputPreview;
  if (!input) return null;
  const read = topic.turnInputs?.get(hlTurnId(turn));
  return { key: key, kind: 'context', icon: 'inbox', title: tc('hl.msg.received'),
    sub: hlLine(input.replace(/^\[topic 里的新消息\]\s*/, ''), 110),
    text: turn.inputText ?? read?.text ?? tc(read?.failed ? 'hl.common.failed' : 'hl.common.loading') };
}
/* Who read a message, and in which turn: a turn that runs says what it has read so far; one that ended left the list on its reply. */
function hlReadBy(t, live) {
  const by = new Map(), put = function (mid, r) {
    if (!by.has(mid)) by.set(mid, new Map());
    by.get(mid).set(r.memberId, r);
  };
  t.messages.forEach(function (m) {
    if (m.from.kind !== 'member' || t.live[m.id] || m.status === 'processing') return;
    (m.read || []).forEach(function (mid) { put(mid, { memberId: m.from.id, reply: m.id, state: m.status === 'failed' ? 'failed' : m.status === 'canceled' ? 'canceled' : 'answered' }); });
  });
  live.forEach(function (turn) { (turn.read || []).forEach(function (mid) { put(mid, { memberId: turn.memberId, reply: turn.messageId, state: 'working' }); }); });
  return by;
}
/* A reply as a post: what the member said. How it got there (what it was given, thinking, tools) is the trajectory's to show.
   x.inFloor: it is kept under a message of the main line, and is drawn set in from it. */
function hlItem(x, readBy, archived, adjacent, savedById) {
  const m = x.m, live = x.turn;
  const member = m.from.kind === 'member' && hlMember(m.from.id);
  const turn = live || HL.topic.turns[m.turnId || m.id];
  const model = hlTurnModel(turn) || (!live ? hlTurnModel(m) : '');
  const modelWarning = model && !live && (turn?.modelMismatch || m.modelMismatch) ? tc('hl.msg.actualModel', model) : '';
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
  const card = !live && hlCardOf(m)?.ask === undefined ? hlCard(m) : null;
  const via = hlRelay(parts.find(function (p) { return p.type === 'reference' && p.dir === 'in'; }));
  if (!segs.some(function (s) { return s.html || s.via; }) && !card && !m.terminal && m.content?.trim()) {
    segs.unshift({ key: m.id + ':c', html: live ? hlMdFrom(m.content, m.from) : hlMdMsg(m) });
  }
  const permissions = parts.filter(function (p) { return p.type === 'card' && p.ask !== undefined && p.answer?.by !== 'auto'; }).map(function (p) { return hlCard(m, p); });
  /* What this turn read (a turn that runs says so far; one that ended left the list on its reply). The message it answers
     says so on the quote; the others are capsules on the author's row, each going to the message. */
  const readIds = (live ? live.read : m.read) || [];
  const byId = savedById ? function (id) { return savedById.get(id); } : function (id) { return HL.topic.messages.find(function (q) { return q.id === id; }); };
  const waitingFor = live ? [] : HL.topic.unread.filter(function (u) { return u.messageId === m.id; });
  const said = segs.some(function (s) { return s.html || s.via || s.excerpt; });
  const terminal = !live && m.terminal, reason = terminal?.reason;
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
    segs.push({ key: m.id + ':e', status: { text: tc('hl.msg.noOutput') } });
  }
  if (x.retried && m.steps && !live) {
    const read = HL.topic.retryPartsReads?.get(m);
    segs.push({ key: m.id + ':steps', status: { text: tc(read?.failed ? 'hl.common.failed' : 'hl.common.loading') } });
  }
  if (trace.length) segs.push({ key: m.id + ':trace', list: 'hl-retry-trace-' + m.id, trace: [{ items: trace }] });
  const job = HL.topic.run?.liveByMessage?.get(m.id);
  if (job) segs.push({ key: m.id + ':running', status: { signal: 'spin', text: hlRunJobState(job), since: job.startedAt } });
  const from = hlFrom(m.from), foot = [];
  if (model) foot.push(model);
  if (turn && turn.endedAt && turn.startedAt) foot.push(tc('hl.msg.took', hlTook(turn.endedAt - turn.startedAt)));
  if (hidden) foot.push(tc('hl.msg.steps', hidden));
  if (u) {
    const us = hlUsage(u);
    if (us.input != null) foot.push(tc('hl.msg.inputTokens', hlK(us.input)) + (us.hit != null ? tc('hl.msg.cacheHit', us.hit) : ''));
    if (us.output != null) foot.push(tc('hl.msg.outputTokens', hlK(us.output)));
    if (u.contextSize && u.contextUsed != null) foot.push(tc('hl.msg.contextPct', Math.round(100 * u.contextUsed / u.contextSize)));
  }
  return {
    mid: m.id, kind: live ? 'typing' : 'peer', card: card, from: from, who: from, time: hlMsgTime(m.createdAt), via: via,
    segs: segs, inFloor: x.inFloor, text: m.content || '', running: !!live, memberId: m.from.id,
    actx: {
      mid: m.id, archived: archived, running: !!live, memberId: m.from.id,
      canReply: !live && !archived && hlTopicViewSpec(HL.topic?.id)?.composer !== false && m.from.kind === 'member' && (m.from.id === HL.owner.id || !!member?.canReceive),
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
    turnId: m.turnId,
    expandedRetry: !!x.retried,
    permissions: permissions,
    modelWarning: modelWarning,
    foot: foot.join(' · '),
    /* Who it was for: the small capsules under the message. Each follows the turn that read it — not read yet, being
       worked on (the avatar pulses as it does on the reply), answered, failed, canceled — and goes to that turn's reply.
       Read outside any turn (or before turns said what they read): read, and nowhere to go. */
    delivery: !live && m.to && m.to.length ? m.to.map(function (id) {
      const who = { kind: 'member', id: id }, r = readBy.get(m.id)?.get(id);
      const waiting = waitingFor.find(function (u) { return u.memberId === id; });
      if (waiting) return { who: who, state: waiting.deferred ? 'deferred' : 'pending' };
      return r ? { who: who, state: r.state, live: r.state === 'working' ? 'streaming' : '', open: { act: 'msgJump', args: { mid: r.reply } } } : { who: who, state: 'read' };
    }) : null
  };
}
/* The trajectory of a topic: what its agents did, turn by turn, in the order it happened — what the turn was given,
   then its thinking, tool calls and words, one record each, numbered through the topic. What a person or a notice
   said is what some turn was given. The list fills the view until a record is picked. Coming from 执行, the list
   is scoped to one turn. */
function hlTurnOutput(turn, live, m) {
  if (live) return { parts: live.parts.slice(live.priorParts || 0) };
  if (turn?.silent || turn?.trace) return turn.silent || turn.trace;
  // The summary omits the trace. The chat row only supplies output for its current attempt.
  return m && (!m.turnId || !turn?.id || turn.id === m.turnId) ? m : { parts: [] };
}
function hlTrajectory(all, filter, scope, pickKey, sessionId, locateTurn, currentSessionId) {
  const t = HL.topic, name = function (f) { return f.kind !== 'member' ? f.id : f.id === 'owner' ? HL.owner.name : (hlMember(f.id) || {}).name || f.id; };
  const records = hlTurnRecords(t), byReply = new Map(all.map(function (x) { return [x.m.id, x]; })), represented = new Set(), replies = new Set();
  const entries = [];
  for (const turn of Object.values(records)) {
    if (HL_DELETED.has(turn.replyId)) continue;
    const x = byReply.get(turn.replyId), id = hlTurnId(turn);
    const live = turn.endedAt == null && (x?.turn && hlTurnId(x.turn) === id ? x.turn : turn.live);
    const m = x?.m || turn.reply || (turn.silent || turn.trace ? {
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
  let key = pickKey;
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
    parts.forEach(function (p, i) {
      if (p.type === 'text') { if (p.text.trim()) items.push(rec({ key: id + ':p' + i, kind: 'say', icon: 'chat', title: tc('hl.msg.said'), sub: hlLine(p.text, 110), text: p.text })); }
      else if (p.type === 'reference' && p.dir === 'out') {
        const text = (p.summary || '').trim() || p.title;
        items.push(rec({ key: id + ':p' + i, kind: 'say', icon: 'relayOut', title: p.title, sub: hlLine(text, 110), text: text }));
      }
      else if (p.type === 'thinking' || p.type === 'tool') items.push(rec(hlStep(p, id + ':p' + i)));
      else if (p.type === 'card' && p.ask !== undefined) {
        const c = hlCard(m, p), detail = c.items[0];
        const facts = (detail?.fields || []).map(function (field) { return field.label + tc('hl.common.colon') + field.value; });
        const text = [c.title, ...facts, detail?.code?.text, c.said].filter(Boolean).join('\n');
        items.push(rec({ key: id + ':p' + i, kind: 'permission', icon: 'lock', title: tc('hl.msg.permConfirm'), sub: hlLine(c.title, 110), state: tc(c.pending ? 'hl.msg.permWaiting' : p.state === 'closed' ? 'hl.card.closedNoAnswer' : 'hl.msg.permAnswered'), text: text }));
      }
    });
    if (output.content?.trim() && !parts.some(function (p) { return p.type === 'text'; })) {
      items.push(rec({ key: id + ':c', kind: 'say', icon: 'chat', title: tc('hl.msg.said'), sub: hlLine(output.content, 110), text: output.content }));
    }
    const u = (turn && turn.usage) || {}, us = hlUsage(u), took = turn && turn.endedAt ? hlTook(turn.endedAt - turn.startedAt) : '';
    const status = turn?.status || m.status, reason = turn ? turn.error : m.terminal?.reason;
    const stateKey = live || status === 'running' ? 'hl.common.running' : turn?.silent ? 'hl.msg.silentEnd' : status === 'failed' ? 'hl.common.failed' : status === 'canceled' ? 'hl.common.canceled' : 'hl.common.done';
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
    return { id: id, mid: m.id, silent: !!turn?.silent, memberId: m.from.id, byOwner: byOwner, toOwner: m.to?.includes(HL.owner.id), who: from, meta: meta, title: [name(m.from), meta].filter(Boolean).join(' · '), keep: true, items: items,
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
  /* Coming from a turn, the session opens located at that turn: its first record is chosen. */
  if (!key && locateTurn) {
    const target = shown.find(function (g) { return g.id === locateTurn; });
    if (target && target.items.length) key = target.items[0].key;
  }
  let of = null, pick = null;
  if (key) {
    for (const group of shown) {
      pick = group.items.find(function (item) { return item.key === key; });
      if (pick) { of = group; break; }
    }
    if (pick) pick.cur = true;
  }
  const detail = !pick ? { none: true, kv: [], go: '' } : { none: false, title: pick.title, kv: of.about.filter(function (x) { return x[1]; }).map(function (x) { return { k: x[0], v: x[1] }; }),
    md: pick.kind === 'say' || pick.kind === 'think' ? pick.text : '', pre: pick.kind === 'context' || pick.kind === 'permission' ? pick.text : '', input: pick.input, output: pick.output,
    go: !of.silent && of.mid ? 'chat-' + t.id + '/' + of.mid : '' };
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
  if (HU.trajTarget) HU.trajTarget[key] = '';
  if (key === (HU.trajFocus || '')) HU.trajPick = of[key];
  hlOpenTurnInput(HL.topic, hlInputTurn(of[key]));
  render(true);
};
onRender(function () {
  const topic = HL.topic;
  if (!topic || S.route !== 'chat') return;
  if (hlViewShown(HL_EXECUTION.id) && HU.runSessionTopic === topic.id && HU.runSessionKey) {
    const key = HU.runSessionKey, id = HU.trajTarget?.[key];
    if (id) hlTurnInputRead(topic, hlTurnRecords(topic)[id]);
  }
  if (!hlStreamPlace(topic.id)) return;
  for (const mid of topic.expandedRetries || []) {
    const message = topic.messages.find(function (item) { return item.id === mid; });
    if (message?.steps && !topic.live[mid]) hlRetryPartsRead(topic, message);
    const turn = topic.turns[message?.turnId || mid];
    if (turn?.inputPreview && rowOpen('hl-retry-trace-' + mid, mid + ':in')) hlTurnInputRead(topic, turn);
  }
});
A.hlTrajClose = function (d) {
  const key = hlTrajMid(d), of = hlTrajPickOf();
  of[key] = '';
  if (HU.trajTarget) HU.trajTarget[key] = '';
  if (key === (HU.trajFocus || '')) HU.trajPick = '';
  render(true);
};
function hlTrajModel(mid) {
  const t = HL.topic, raw = mid || '', pick = hlTrajPickOf()[raw] || '';
  if (!t) return { trajMid: raw, traj: [], trajFocus: '', trajNone: true, trajDetail: { none: true, kv: [], go: '' }, trajEmpty: tc('hl.chat.trajEmpty') };
  const traj = hlTrajectory(hlChatAllEntries(t).all, {}, raw, pick);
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
  const traj = hlTrajectory(hlChatAllEntries(t).all, { memberId: p.memberId }, '', pick, info.sessionId, target, participant ? participant.sessionId : null);
  if (pick && traj.detail.none) hlTrajPickOf()[key] = '';
  if (target && !traj.groups.some(function (g) { return g.id === target; })) HU.trajTarget[key] = '';
  return { trajMid: key, traj: traj.groups, trajFocus: info.title, trajNone: traj.none, trajDetail: traj.detail, trajEmpty: tc('hl.chat.trajEmpty') };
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
  const s = d.m && d.s ? { memberId: d.m, sessionKey: d.s } : hlSessionOfTurn(t, mid, turn);
  if (!s) return;
  const key = hlSessKey(s.memberId, s.sessionKey);
  HU.runSessionKey = key; HU.runSessionTopic = t.id;
  HU.trajFocus = key; HU.trajPick = '';
  (HU.trajTarget || (HU.trajTarget = {}))[key] = tid;
  hlTrajPickOf()[key] = '';
  hlTraceRead(t, key);
  hlRunShow();
  const selected = function () { return HL.topic === t && HU.runSessionKey === key && (HU.trajTarget || {})[key] === tid; };
  const needsReply = function () {
    const record = hlTurnRecords(t)[tid];
    return t.more && !record?.silent && !record?.trace && !record?.reply && !HL_DELETED.has(mid) && !t.live[mid]
      && !t.messages.some(function (m) { return m.id === mid; });
  };
  if (!needsReply()) { render(true); return; }
  try {
    while (selected() && needsReply()) await hlEarlier(t);
  } catch (e) {
    if (selected()) hlFail(e);
    return;
  }
  if (selected()) render(true);
};
/* The side list: search and the topic tree, with pins sorted among siblings. */
const HL_TOPIC_FOLD = FOLD_TREE + 'hl-tree';
const HL_TOPIC_FOLD_STORE = 'topicFolds';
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
  if (!opening) HL_NAV.expand = null;
  if (typeof hlNavTouch === 'function') hlNavTouch(id);
  hlTopicFoldsSave();
  hlDrawSoon();
});
function hlTopicFolds() { return foldTreeEnsure('hl-tree'); }
function hlRevealTopic(id) {
  const path = hlTopicPath(id), open = hlTopicFolds();
  let changed = false;
  if (path.at(-1)?.archivedAt != null) { if (!open[HL_ARCHIVE_NODE]) { open[HL_ARCHIVE_NODE] = true; changed = true; } }
  else path.slice(0, -1).forEach(function (t) { if (!open[t.id]) { open[t.id] = true; changed = true; } });
  if (changed) hlTopicFoldsSave();
}
function hlTopicFiltering() { return !!(HU.topicQ.trim() || HU.topicTag); }
function hlCurrentNavTopic() { return S.route === 'chat' && HL.topic ? hlTopic(HL.topic.id) : null; }
VM.hlNavTop = function () {
  return { q: HU.topicQ, tagLabel: HU.topicTag ? '#' + HU.topicTag : '', filtering: hlTopicFiltering(), locateDisabled: !hlCurrentNavTopic() };
};
HU.navCollapsed = store.get('navCollapsed', null);
const HL_NAV_DRAWER = matchMedia('(max-width: 960px)');
function hlNavCanHide() { return S.route === 'chat' || S.route === 'home'; }
HL_NAV_DRAWER.addEventListener('change', function () {
  const closed = !HL_NAV_DRAWER.matches && S.navOpen;
  if (closed) S.navOpen = false;
  if (closed || (!HL.topic && hlNavCanHide())) render(true);
});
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
  HU.navCollapsed = false; store.set('navCollapsed', false);
  render(true);
};
/* The left column is put away by the person or a one-shot view switch, using one persisted state. */
A.hlNavCollapse = function () {
  if (!hlNavCanHide() || HU.navCollapsed === true) return;
  hlNavCollapseOnce();
  render(true);
};
VM.hlTrashNav = function () {
  return { hasTrash: HL.trash.length > 0 || S.route === 'trash', trashCount: String(HL.trash.length), hidden: hlNavHidden() };
};
A.hlTopicFoldAll = function (d) {
  if (hlTopicFiltering() && !d.id) return;
  if (d.v === 'expand') {
    HU.topicQ = HU.topicTag = '';
    hlNavSearch();
    if (d.id) {
      hlRevealTopic(d.id);
      hlTopicFolds()[d.id] = true;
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
A.hlTopicLocate = function () {
  const t = hlCurrentNavTopic();
  if (!t) return;
  HU.topicQ = HU.topicTag = '';
  hlNavSearch();
  if (HU.pop?.kind === 'tags') HU.pop = null;
  hlRevealTopic(t.id);
  HL_NAV_LOCATE = { id: t.id };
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
    if (!HL_NAV_LOCATE && !hlTopicFiltering()) HL_NAV_LOCATE = { id: current.id, until: Date.now() + 15000, passive: true };
  }
  const want = HL_NAV_LOCATE;
  if (!want) return;
  /* Scroll just the sidebar, after render restores the scroll positions. */
  Promise.resolve().then(function () {
    if (HL_NAV_LOCATE !== want) return;
    if (hlCurrentNavTopic()?.id !== want.id || hlTopicFiltering() || (want.until && want.until < Date.now())) { HL_NAV_LOCATE = null; return; }
    const nav = document.getElementById('hl-nav-scroll');
    const row = nav?.querySelector('.lr-tree .lr-head[data-act="hlTopic"][data-id="' + CSS.escape(want.id) + '"]');
    if (!row) return;
    /* Rows loading above can push the current one down again, so a return keeps watching briefly after the row appears. */
    if (!want.passive) HL_NAV_LOCATE = null;
    else if (!want.seen) { want.seen = true; want.until = Math.min(want.until, Date.now() + 2000); }
    const viewport = nav.getBoundingClientRect(), target = row.getBoundingClientRect();
    if (want.passive) {
      if (target.top < viewport.top || target.bottom > viewport.bottom) nav.scrollTop += target.top - viewport.top - (viewport.height - target.height) / 2;
    } else if (target.bottom > viewport.bottom) nav.scrollTop += target.bottom - viewport.bottom;
    else if (target.top < viewport.top) nav.scrollTop -= viewport.top - target.top;
  });
});
/* Once the person moves the list, a pending return scroll no longer applies. */
['wheel', 'touchstart', 'pointerdown', 'keydown'].forEach(function (type) {
  document.addEventListener(type, function (e) {
    if (HL_NAV_LOCATE?.passive && e.target.closest?.('#hl-nav-scroll')) HL_NAV_LOCATE = null;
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
  if (state.runningJobs > 0) pending.push(tc('hl.chat.runningJobs', state.runningJobs));
  return [running, pending.length ? tc('hl.chat.collapsedPending', label, pending.join(' · ')) : ''].filter(Boolean).join(' · ');
}
function hlNavTopicRow(t, isTree) {
  const path = hlNavPath(t.id), own = HL_NAV.state.own(path);
  const on = S.route === 'chat' && HL.topic?.id === t.id;
  const runners = (own.running || []).map(hlMember).filter(Boolean).map(function (m) { return { id: m.id, tip: tc('hl.chat.runnerTip', m.name) }; });
  const unreadCount = own.unread || 0;
  const archived = t.archivedAt != null;
  /* Flat results show the whole path. A branch row already has its ancestors on screen. */
  const above = !isTree || archived ? path.slice(0, -1).map(function (id) { return HL_TOPIC_LABEL.title(id); }).filter(Boolean).join(' › ') : '';
  const item = { id: t.id, path: t.id, name: t.title, title: t.title, editKey: (isTree ? 'topic:' : 'topic-hit:') + t.id, sub: above || (archived ? tc('hl.nav.root') : ''), dir: hlNavChild(t.id),
    selectAct: 'hlTopic', runners: runners, jobTip: own.runningJobs ? tc('hl.chat.runningJobs', own.runningJobs) : '', archived: archived, canArchive: t.archivedAt === null, on: on,
    pinned: !archived && !!t.pinned, pinLabel: t.pinned ? tc('hl.nav.unpin') : tc('hl.nav.pin'), reminder: own.cards ? tc('hl.nav.hasCards') : '',
    unreadCount: unreadCount, mentionHandle: own.mentions ? '@' + HL.owner.handle : '',
    unreadTip: unreadCount ? tc('hl.nav.unreadTip', unreadCount) : '', draft: !on && !!own.drafts, time: t.lastActiveAt };
  if (isTree && item.dir && !treeFoldIsOpen('hl-tree', t.id)) {
    item.collapsedTip = hlCollapsedTopicTip(HL_NAV.state.totals(path, 'tree', true), tc('hl.nav.subtopic'), path, false);
  }
  return item;
}
function hlNavTreeRow(parent, id) {
  HL_NAV_ROW.get(id);
  if (id.startsWith('@more:')) {
    const label = tc(HL_NAV.pages.get(parent)?.failed ? 'hl.nav.retry' : 'list.loadMore');
    return { path: '@more:' + parent, parent: parent, name: label, title: label, virtual: true, selectAct: 'hlNavMore' };
  }
  if (id === HL_ARCHIVE_NODE) {
    const archive = { path: HL_ARCHIVE_NODE, name: tc('hl.nav.archive'), dir: true, virtual: true, icon: 'archive',
      archiveCount: HL_NAV.archiveCount };
    if (!treeFoldIsOpen('hl-tree', HL_ARCHIVE_NODE)) {
      archive.collapsedTip = hlCollapsedTopicTip(HL_NAV.state.totals([], 'archive'), tc('hl.nav.archivedTopic'), [], true);
    }
    return archive;
  }
  const t = hlTopic(id);
  return t ? hlNavTopicRow(t, true) : { id: id, path: id, name: id, title: id, dir: false };
}
function hlNavTreeBranch(parent) {
  HL_NAV_BRANCH.get(parent);
  const page = HL_NAV.pages.get(parent);
  if (parent && (!page?.loaded || page.stale) && !page?.failed) return { pending: true, items: [] };
  const keys = hlNavRows(parent).map(function (topic) { return topic.id; });
  if (page?.failed || page?.next) keys.push('@more:' + parent);
  if (!parent && HL_NAV.archiveCount) keys.push(HL_ARCHIVE_NODE);
  return { items: pdlKeyedList(keys, function (id) { return hlNavTreeRow(parent, id); }) };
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
A.hlTopicTag = function (d) {
  HU.topicTag = d.tag;
  if (HU.pop?.kind === 'tags') HU.pop = null;
  hlNavSearch();
  render(true);
};
function hlOpenTopicTags(el) {
  if (el.id !== 'hl-topic-q' || HU.pop?.kind === 'tags') return;
  hlNavTags().then(function (tags) {
    if (!tags.length || document.activeElement !== el || HU.pop?.kind === 'tags') return;
    if (HU.pop) A.hlPopClose();
    HU.pop = { kind: 'tags', tags: tags };
    const from = ACT_FROM;
    ACT_FROM = el;
    try { popRefresh('hl.pop'); } finally { ACT_FROM = from; }
  }, hlFail);
}
/* Keep a dismissed dropdown closed when a redraw restores search focus. */
let hlRestoringTopicSearch = false;
beforeRender(function () { hlRestoringTopicSearch = document.activeElement?.id === 'hl-topic-q'; });
onRender(function () { hlRestoringTopicSearch = false; });
document.addEventListener('focusin', function (e) { if (!hlRestoringTopicSearch) hlOpenTopicTags(e.target); });
document.addEventListener('click', function (e) { hlOpenTopicTags(e.target); });
/* A floor holds together under its head. A long one keeps its head and its newest replies in view; the replies
   between them are a run of omitted replies. A reply that waits for the person (unread, a pending card, a turn still
   working) is never hidden. How long is long and how many stay are settings.
   Folding is decided by what was there when the topic was opened (t.foldSeq): a reply that comes while the person
   is looking only adds to the floor, and never folds away what they were reading. */
const HL_FLOOR_EXPAND_STEP = 10;
function hlFloorFoldAt() { return hlConfigField('settings', 'chat.floorFoldAt')?.value ?? 1; }
function hlFloorTail() { return hlConfigField('settings', 'chat.floorTail')?.value ?? 0; }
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
  return (x.m.parts || []).some(function (p) {
    return p.type === 'card' && p.state === 'pending' && (p.to || x.m.to || []).includes(HL.owner.id);
  });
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
    floorSummary: { toggle: { act: 'hlFloorExpandRun', args: { mid: mid, start: start, end: end }, text: tc('hl.chat.floorOmit', count) } } };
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
/* A floor moves when a reply gets a sequence number. With no visible saved messages it sorts before saved history. */
function hlEntryActivity(x, replies) {
  let seq = x.m.seq;
  if (replies) {
    seq ??= 0;
    for (const reply of replies) seq = Math.max(seq, reply.m.seq ?? 0);
  }
  if (seq != null || (x.m.thread && x.m.thread !== x.m.id)) return { live: 0, order: seq ?? 0 };
  return { live: 1, order: x.turn?.startedAt ?? x.m.createdAt ?? 0 };
}
function hlCompareActivity(a, b) { return (a.live - b.live) || (a.order - b.order); }
/* Structural stream plan without computing per-row Markdown/HTML (hlItem runs lazily only for dirty rows).
   Floors stay under their heads and sort by their latest saved message; timeline mode renders messages flat by seq. */
function hlChatStreamPlan(t, all, live, archived, filtering) {
  const byId = new Map(all.map(function (x) { return [x.m.id, x]; })), floors = new Map();
  const savedById = new Map(t.messages.map(function (m) { return [m.id, m]; }));
  const ordered = hlRetryOrder(all, byId);
  const mode = t.chatView || 'floors';
  /* A message read by a reply on another floor: it has no floor of its own, so the reply says where it was answered. */
  const answered = new Set(), readIn = new Map();
  for (const x of all) {
    const m = x.m;
    if (m.from.kind !== 'member' || m.from.id === 'owner') continue;
    ((x.turn ? x.turn.read : m.read) || []).forEach(function (id) { if (id !== m.replyTo) readIn.set(id, x); });
    if (m.replyTo) answered.add(m.replyTo);
    if (m.thread && m.thread !== m.id) answered.add(m.thread);
  }
  const readBy = hlReadBy(t, live), entries = [], byMid = new Map(), keys = [];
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
      const mid = x.m.id, reader = readIn.get(mid);
      const viaReader = reader && !answered.has(mid) && reader.m.thread && reader.m.thread !== mid ? reader : null;
      pushEntry({ kind: 'msg', mid: mid, x: x, viaReader: viaReader, head: heads.has(mid) });
    }
    return { topic: t, all: all, live: live, archived: archived, canCompose: canCompose, byId: byId, savedById: savedById, readBy: readBy, entries: entries, byMid: byMid, keys: keys };
  }
  for (const x of ordered) {
    const m = x.m;
    x.inFloor = m.thread !== m.id && (byId.has(m.thread) || m.threadDeleted);
    if (!x.inFloor) continue;
    if (!floors.has(m.thread)) floors.set(m.thread, []);
    floors.get(m.thread).push(x);
  }
  const units = [];
  for (const x of ordered) {
    const mid = x.inFloor ? x.m.thread : x.m.id, replies = floors.get(mid);
    if (x.inFloor && (byId.has(mid) || replies[0] !== x)) continue;
    const activity = hlEntryActivity(x, replies);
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
    const reader = !x.inFloor ? readIn.get(mid) : null;
    const viaReader = reader && !answered.has(mid) && reader.m.thread && reader.m.thread !== mid ? reader : null;
    const entry = x.inFloor
      ? { kind: 'deleted-head', mid: 'deleted-head:' + mid, floorMid: mid }
      : { kind: 'msg', mid: mid, x: x, viaReader: viaReader, head: heads.has(mid) };
    pushEntry(entry);
    if (!replies) continue;
    const long = hlFloorCanFold(t, replies), open = filtering || !long || !hlFloorFolded(t, mid, replies), count = tc('hl.chat.replyCount', replies.length);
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
    for (const replyEntry of hlFloorPlanEntries(t, mid, replies, filtering, open)) pushEntry(replyEntry);
  }
  return { topic: t, all: all, live: live, archived: archived, canCompose: canCompose, byId: byId, savedById: savedById, readBy: readBy, entries: entries, byMid: byMid, keys: keys };
}
function hlStreamBuildEntry(plan, entry) {
  if (entry.kind === 'omit') return hlFloorOmit(entry.floorMid, entry.count, entry.run, entry.start, entry.end);
  if (entry.kind === 'deleted-head') {
    const out = { kind: 'floor', mid: entry.mid };
    if (entry.floorSummary) out.floorSummary = entry.floorSummary;
    return out;
  }
  const item = hlItem(entry.x, plan.readBy, plan.archived, entry.x.adjacent, plan.savedById);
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
const HL_STREAM_FP = new Map(), HL_STREAM_CARD_SNAP = new Map();
function hlStreamSyncCards() {
  if (typeof HLC === 'undefined') return;
  const seen = new Set();
  for (const k of Object.keys(HLC.draft)) {
    seen.add(k);
    const snap = JSON.stringify([HLC.draft[k], !!HLC.busy[k]]);
    if (HL_STREAM_CARD_SNAP.get(k) !== snap) {
      HL_STREAM_CARD_SNAP.set(k, snap);
      HL_STREAM_ROW.touch(k.split(':')[0]);
    }
  }
  for (const k of Object.keys(HLC.busy)) {
    if (seen.has(k)) continue;
    seen.add(k);
    const snap = JSON.stringify([undefined, !!HLC.busy[k]]);
    if (HL_STREAM_CARD_SNAP.get(k) !== snap) {
      HL_STREAM_CARD_SNAP.set(k, snap);
      HL_STREAM_ROW.touch(k.split(':')[0]);
    }
  }
  for (const k of Array.from(HL_STREAM_CARD_SNAP.keys())) {
    if (!seen.has(k)) {
      HL_STREAM_CARD_SNAP.delete(k);
      HL_STREAM_ROW.touch(k.split(':')[0]);
    }
  }
}
function hlStreamEntryFp(t, plan, entry, unreadByMid, readBySig, liveByTurnId) {
  if (entry.kind === 'omit') return 'om|' + S.lang + '|' + entry.count + '|' + entry.floorMid + '|' + entry.start + '|' + entry.end;
  if (entry.kind === 'deleted-head') {
    const tg = entry.floorSummary?.toggle;
    return 'dh|' + S.lang + '|' + (tg ? tg.open + '|' + tg.text : '');
  }
  const x = entry.x, m = x.m, live = x.turn;
  const turn = live || t.turns[m.turnId || m.id];
  const waitingFor = live ? '' : (unreadByMid.get(m.id) || '');
  const rb = !live && m.to?.length ? (readBySig.get(m.id) || '') : '';
  const qMsg = m.replyTo ? plan.savedById.get(m.replyTo) : null;
  const readIds = (live ? live.read : m.read) || [];
  const recvSig = m.from.kind === 'member' && m.from.id !== 'owner' && readIds.length
    ? readIds.map(function (id) { const q = plan.savedById.get(id); return q ? hlObjId(q) + ':' + (q.content?.length || 0) : ''; }).join(',') : '';
  const c = !live ? hlCardOf(m) : null;
  const ck = c && typeof hlCardKey === 'function' ? hlCardKey(m.id, c.ask) : m.id;
  const cardSig = c ? [c.rev, c.state, JSON.stringify(typeof HLC !== 'undefined' ? HLC.draft[ck] : null), !!(typeof HLC !== 'undefined' && HLC.busy[ck])].join('|') : '';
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
  const job = t.run?.liveByMessage?.get(m.id);
  return [
    t.id, plan.archived, plan.canCompose, S.lang, HL_MEMBERS_VER, HL_OWNER_VER,
    hlObjId(m), m.status || '', m.turnId || '', !!m.replyToDeleted, !!m.threadDeleted, job?.startedAt, job?.status, job?.readyAt,
    typeof hlMsgPluginVer === 'function' ? hlMsgPluginVer(t.id, m.id) : 0,
    m.content?.length || 0, m.parts?.length || 0, m.note || '', m.terminal?.status || '', m.terminal?.reason || '',
    m.model || '', m.modelMismatch || '',
    hlObjId(turn), turn?.endedAt || 0, turn?.model || '', turn?.modelMismatch || '', turn?.usage?.outputTokens || 0,
    !!x.inFloor, !!x.adjacent, !!x.retried, hlObjId(queued), waitingOnMid,
    waitingFor, rb, hlObjId(qMsg), qMsg?.content?.length || 0, recvSig, cardSig, retrySig, floorSig, viaSig, liveSig, !!entry.head,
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
  const readBySig = new Map();
  plan.readBy.forEach(function (map, mid) {
    const parts = [];
    map.forEach(function (r, memberId) { parts.push(memberId + ':' + r.reply + ':' + r.state); });
    readBySig.set(mid, parts.join(','));
  });
  const liveByTurnId = new Map();
  for (const lt of plan.live) liveByTurnId.set(lt.turnId, lt.messageId);
  const seen = new Set();
  for (const entry of plan.entries) {
    seen.add(entry.mid);
    const fp = hlStreamEntryFp(t, plan, entry, unreadByMid, readBySig, liveByTurnId);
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
  hlStreamSyncCards();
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
  return hlRetryOrder(all, byId).filter(function (x) {
    const m = x.m;
    return m.thread === mid && m.thread !== m.id && (byId.has(mid) || m.threadDeleted);
  });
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
    if (!st.picked && st.open === conversation && st.tabs.length === 1) {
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
  delete HU.mainTabs[id];
  hlMainState(id);
}
/* What sits beside a main view: a side conversation only stays while the main view is not the conversation. */
function hlMainPanel(id, prev, next) {
  const cur = S.panel, conversation = HL_CONVERSATION.id;
  const visit = hlPanelVisit?.topic === HL.topic ? hlPanelVisit : null;
  if (next === conversation) {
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
  return id ? hlMainState(id).open : HL_CONVERSATION.id;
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
function hlRevealStream(topicId, mid, openReply) {
  const id = topicId || (HL.topic && HL.topic.id); if (!id) return;
  if (!HL.topic || HL.topic.id !== id || S.route !== 'chat') return A.hlTopic({ id: id, mid: mid, openReply: !!openReply });
  if (hlEffectiveMain(id) !== HL_CONVERSATION.id) ENGINE_PARTS.openTab('panel', HL_CONVERSATION.id);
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
    if (part.type === 'card') {
      yield part.title;
      yield part.body;
      for (const option of part.options || []) { yield option.label; yield option.detail; }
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
  else if (scope === 'lineage') { query.set('topicId', HL.topic.id); query.set('scope', 'lineage'); }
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
  const hits = ordered.filter(function (hit) { return !HL_DELETED.has(hit.id) && hlTopic(hit.topicId); });
  return { hits: hits, loading: !job || job.loading, more: job?.more, failed: job?.failed };
}
function hlLiveMessage(turn) {
  return { id: turn.messageId, turnId: turn.turnId, seq: turn.seq, from: { kind: 'member', id: turn.memberId }, createdAt: turn.startedAt, status: 'processing', content: '', parts: turn.parts,
    replyTo: turn.replyTo, thread: turn.thread, replyToDeleted: turn.replyToDeleted, threadDeleted: turn.threadDeleted };
}
function hlChatAllEntries(t) {
  const live = Object.values(t.live).sort(function (a, b) { return a.startedAt - b.startedAt; });
  const saved = new Set(t.messages.map(function (m) { return m.id; }));
  const all = t.messages.map(function (m) {
    const turn = t.live[m.id];
    return { m: turn ? { ...m, status: 'processing', turnId: turn.turnId } : m, turn: turn || null };
  });
  for (const turn of live) {
    if (saved.has(turn.messageId) || (turn.seq != null && t.before != null && turn.seq < t.before)) continue;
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
    panelClosed: !S.panel,
  };
};
VM.hlTopicHead = function () {
  const t = HL.topic, topic = t && hlTopic(t.id);
  const navHidden = hlNavHidden();
  if (!topic) return { navHidden: navHidden, showHeader: navHidden || HL_NAV_DRAWER.matches };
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
    labelSearch: { key: 'chat', inputId: 'hl-chat-search', placeholder: tc('hl.chat.searchMsgPh'),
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
      runners: [], notices: hlNewsItems(null, name) });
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
    runners: hlRunners(live, name), jobRunners: [...(t.run?.liveByMessage?.values() || [])]
      .sort((a, b) => a.startedAt - b.startedAt).map((job) => {
        const summary = (job.note?.trim() || job.command).replace(/\s+/g, ' ');
        const phase = job.status === 'starting' || job.readyAt != null ? hlRunJobState(job) : '';
        const label = phase ? phase + ' · ' + summary : summary;
        return { mid: job.messageId, label: label, dot: job.status === 'starting' ? 'info' : 'run', tip: tc(job.messageDeleted ? 'hl.chat.jobInExecution' : 'hl.chat.jumpJob', label),
          address: job.messageDeleted ? 'chat-' + t.id + '?job=' + encodeURIComponent(job.id) : undefined };
      }), notices: hlNewsItems(t, name) });
};
/* Combined projection kept for navigation/trajectory tests that inspect the whole chat state at once. */
VM.hlChat = function () {
  return Object.assign({}, VM.hlTopicShell(), VM.hlTopicHead(), VM.hlStream(), VM.hlComposer(), VM.hlTraj());
};
HU.newsDismissed = new Set();
function hlInboxPlain(text, n) { return hlLine(String(text || '').replace(/^(?:@\S+\s*)+/, '').replace(/[*`_#>]|\[([^\]]*)\]\([^)]*\)/g, '$1'), n); }
function hlNewsItems(t, name) {
  const pending = hlInboxAttention().filter(function (item) { return !HU.newsDismissed.has(item.key); });
  const here = pending.filter(function (item) { return item.topicId === t?.id; });
  return (here.length ? here : pending).map(function (x) {
    const card = x.card && hlCardOf(x.card);
    const topicTitle = hlTopic(x.topicId)?.title || '';
    const who = x.from.kind === 'member' ? name(x.from.id) : x.from.kind === 'system' ? tc('hl.common.system') : x.from.id;
    const quorumWait = card ? hlCardQuorum(card).text : '';
    const label = card ? who + ' ' + (quorumWait || tc(card.ask !== undefined ? 'hl.chat.newsAskPerm' : card.kind.split('.')[0] === 'approval' ? 'hl.chat.newsAskApprove' : 'hl.chat.newsAskChoice'))
      : x.mentioned ? tc('hl.chat.newsMentionWho', who) : who;
    const body = card ? hlCardTitle(card) : x.excerpt || x.content;
    const brief = hlInboxPlain(body, 36);
    return {
      tone: card ? 'warn' : 'info',
      text: (topicTitle ? tc('hl.chat.newsTopicPrefix', hlLine(topicTitle, 14)) : '') + label + (brief ? tc('hl.common.colon') + brief : ''),
      tip: [topicTitle, label, hlInboxPlain(body, 120)].filter(Boolean).join(' · '),
      act: 'hlInboxGo', args: { a: x.go, topic: x.topicId, mid: card ? '' : x.messageId },
      dismiss: 'hlNewsDropInbox', dismissArgs: { k: x.key },
    };
  });
}
A.hlNewsDropInbox = function (d) { if (d && d.k) { HU.newsDismissed.add(d.k); render(true); } };
PAGES.chat = function () { return pdlView('page.topic'); };
PAGES.home = function () { return pdlView('page.topic'); };

/* Opening a topic shows what it is; its channel is one switch away, and saying something goes there. */
A.hlTopic = function (d) {
  hlComposerPickerClose();
  if (HL_JUMP?.off == null || d.mid || HL_JUMP.topic.id !== d.id) hlCancelMessageJump();
  return hlSelectTopic(d.id, function (topic, switched) {
    const show = function () {
      if (d.mid) {
        if (hlEffectiveMain(topic.id) !== HL_CONVERSATION.id) ENGINE_PARTS.openTab('panel', HL_CONVERSATION.id);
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
      go('chat', { p: d.id, after: show });
      return;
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
if (typeof nearView === 'function') {
  nearView('.hl-earlier[data-auto]', function (el, near) {
    if (!near || el._busy || !el.checkVisibility?.()) return;
    el._busy = true;
    if (hlEarlierLoad(function () { el._busy = false; }) === false) el._busy = false;
  });
}
document.addEventListener('wheel', function (e) {
  if (e.deltaY >= 0) return;
  const sc = e.target?.closest?.('#stream');
  const el = sc && sc.querySelector('.hl-earlier[data-auto]');
  if (el && el.__near && !el._busy && !HL.topic?.earlierPromise) {
    el._busy = true;
    if (hlEarlierLoad(function () { el._busy = false; }) === false) el._busy = false;
  }
}, { passive: true });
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
  const destinations = [['download', tc('common.download')]];
  if (hlTopic(t.id).archivedAt == null) destinations.push(['work', tc('hl.select.saveWork')]);
  dialog({ title: tc('hl.select.export'), ok: tc('hl.pdl.s085'), fields: [
    { id: 'hl-export-format', label: tc('hl.select.format'), options: [['md', 'Markdown'], ['html', 'HTML']], value: 'md' },
    { id: 'hl-export-destination', label: tc('hl.select.destination'), options: destinations, value: 'download' }
  ], on: function () {
    const messages = hlSelectedMessages(t);
    if (!messages.length) return false;
    const format = val('hl-export-format'), content = hlExportMessages(t, messages, format);
    const name = 'messages-' + new Date().toISOString().replace(/[:.]/g, '-') + '.' + format;
    if (val('hl-export-destination') === 'work') {
      return hlFetch('POST', '/api/topics/' + t.id + '/works/write', { path: name, content }).then(() => toast(tc('hl.select.saved', name)));
    }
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
/* What a dialog's button does while the host decides: the dialog stays open until the change is accepted, and shows the reason when it is not. */
function hlSave(promise) { promise.then(function () { S.dialog = null; render(true); }, function (e) { dlgError(String((e && e.message) || e)); }); return false; }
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
  hlTopicFolds()[id] = true; hlTopicFoldsSave();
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
  return hlFetch('POST', '/api/messages/' + id + '/move', { thread: d.thread || null, ids }).then(function (moved) {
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
  if (!HLP.approvalOps && !HL_APPROVAL_OPS_READ) hlApprovalOpsRead();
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
    .then(function () { return Promise.all([hlConfigRefresh(), hlApprovalOpsRead()]); });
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
        return hlSave(hlApprovalRuleSaveAll(next));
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
      return hlSave(hlApprovalRuleSaveAll(next));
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
    ok: tc('hl.trash.purgeOk'), danger: true, on: function () { return hlSave(hlFetch('DELETE', '/api/trash/' + d.id)); } });
};
A.hlTrashEmpty = function () {
  dialog({ title: tc('hl.trash.emptyTitle'), text: tc('hl.trash.emptyText', HL.trash.length),
    ok: tc('hl.trash.emptyOk'), danger: true, on: function () { return hlSave(hlFetch('POST', '/api/trash/empty')); } });
};
A.hlSeal = function (d) {
  const t = HL.topic, m = hlMember(d.id); if (!t || !m) return;
  return hlFetch('POST', '/api/topics/' + t.id + '/seal', { memberId: m.id }).then(function (res) {
    toast(tc(res && res.mode === 'silent' ? 'hl.chat.sealedSilent' : 'hl.chat.sealRequested', m.name));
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
function hlComposerSyncInput() {
  const el = document.getElementById(HL_COMPOSE_INPUT), draft = hlComposerDraft();
  if (el && draft) { el.value = draft.text || ''; hlPaintDraftMarks(el); }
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
    stop: !!o.running && !hasDraft,
    hasReferences: !!o.hasReferences, composeRefs: o.refs || [],
    hasQuote: !!o.hasQuote, quoteLabel: o.quoteLabel || '',
    hasFloor: !!o.hasFloor, floorLabel: o.floorLabel || '',
    attach: draft ? hlAttachmentRow(draft, o.inputId) : (o.attach || null),
    placeholder: tc('hl.composer.topicHint', o.placeholder),
    input: { value: text, sending: !!o.sending, disabled: !draft && !!o.sending },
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
function hlComposerSend(t, floor, quote, refs, source) {
  const slot = hlDraftSlot(t);
  if (slot.sending) return;
  const el = document.getElementById(HL_COMPOSE_INPUT);
  const raw = source ?? el?.value ?? t.text ?? '';
  const picked = hlTakeDirectories(raw);
  const content = hlSerializeTopicMarks(picked.content.trim(), t, false);
  const files = (t.attach || []).map(function (a) { return a.path; });
  if (!content && !files.length && !refs.length && !picked.directories.length) return;
  const body = { content: hlComposeBody(content, refs) };
  if (files.length) body.attachments = files;
  if (floor) body.replyTo = floor.mid || floor.thread;
  else if (quote) body.quote = quote;
  hlComposerPickerClose(HL_COMPOSE_INPUT);
  const edit = slot.edit, scheduled = hlCancelDraftSave(t.id);
  return hlWithSendLock(slot, 'sending', () => hlDraftWrite(t.id, async function () {
    let sent;
    try {
      const revision = await hlDraftRevision(t, slot);
      sent = await hlSendDraftPayload(t.id, body, revision, picked.directories);
    } catch (error) {
      if (scheduled && slot.edit === edit) scheduled();
      hlFail(error);
      return;
    }
    if (sent.draft) {
      slot.revision = sent.draft.revision;
      slot.replyTo = null;
      slot.quote = null;
      slot.refs = [];
    } else delete slot.revision;
    hlDropComposeRefs(t.id, refs.map(function (ref) { return ref.id; }));
    if (slot.edit === edit) {
      slot.text = t.text = '';
      t.attach = [];
      t.topicRefs?.clear();
      if (sent.draft) {
        hlRestoreDraftAttachments(t.id, sent.draft);
        hlDraftUpsertLocal(t.id, '', sent.draft.revision, null, null, []);
      }
      if (HL.topic === t) {
        if (floor && (HU.floor?.mid || HU.floor?.thread) === body.replyTo) HU.floor = null;
        else if (quote && HU.quote === quote) HU.quote = '';
        hlComposerLoad();
      }
    }
    if (HL.topic === t && hlEffectiveMain(t.id) !== HL_CONVERSATION.id) hlRevealStream(t.id);
  }));
}
function hlSaveComposerText(input, text) {
  const draft = hlComposerDraft();
  if (draft) {
    draft.text = text;
    hlDraftSchedule(draft, text);
  } else if (input === HL_COMPOSE_INPUT) {
    HU.newText = text;
    localStorage.setItem('hostlet.newDraft', hlSerializeTopicMarks(text, null, true));
  }
}
function hlAddDraftAttachment(topic, input, attachment) {
  topic.attach.push(attachment);
  hlStageDraftAttachments(topic.id, [attachment], (hlDraftSlot(topic).revision ?? 0) + 1);
  const mark = hlFileMark(attachment.name) + ' ';
  if (HL.topic === topic) hlInsert(input, mark, null);
  else {
    topic.text += mark;
    hlDraftSchedule(topic, topic.text);
  }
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
  const file = source.file;
  return hlRequest('POST', path + '?name=' + encodeURIComponent(file.name || 'pasted'),
    { headers: { 'content-type': 'application/octet-stream' }, body: file });
}
function hlAddComposerFiles(input, sources) {
  if (!sources.length) return;
  const put = function (t) {
    return Promise.all(sources.map(function (source) {
      return hlStoreDraftFile(t.id, source).then(function (attachment) { hlAddDraftAttachment(t, input, attachment); });
    })).catch(hlFail);
  };
  if (HL.topic) return put(HL.topic);
  const text = document.getElementById(input)?.value ?? HU.newText;
  return hlStartComposerTopic(text, put);
}
A.hlAttach = async function (d) {
  const draft = hlComposerDraft(), parent = HU.newParent, from = HU.newFrom;
  try {
    const sources = await hlPickFileSources({ title: tc('hl.pdl.s163'), multiple: true });
    if (hlComposerDraft() !== draft || (!draft && (HU.newParent !== parent || HU.newFrom !== from))) return;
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
  return hlDirPick(tc('hl.composer.pickDir'), function (path) {
    const el = document.getElementById(d.input);
    if (!el || el.disabled || hlComposerDraft() !== draft) return;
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
  if (clip.files.length) { e.preventDefault(); hlAddComposerFiles(el.id, hlTransferredFileSources(clip, e.isTrusted)); return; }
  const text = clip.getData('text/plain');
  if (text) hlReplaceDraftSelection(e, text, hlDraftMarkSelection(el), text.includes(HL_MENTION_MARK));
}
document.addEventListener('paste', hlComposerPaste);
document.addEventListener('dragover', function (e) { if (S.route === 'chat' && e.dataTransfer && [].indexOf.call(e.dataTransfer.types, 'Files') >= 0) e.preventDefault(); });
document.addEventListener('drop', function (e) {
  if (S.route !== 'chat' || !e.dataTransfer || !e.dataTransfer.files.length) return;
  e.preventDefault();
  hlAddComposerFiles(HL_COMPOSE_INPUT, hlTransferredFileSources(e.dataTransfer, e.isTrusted));
});
/* Two ways to answer a message. Both edit the same channel draft and only update its delivery target. */
function hlSyncDraftTarget(t) {
  if (!t) return;
  const slot = hlDraftSlot(t);
  const nextReply = HU.floor ? (HU.floor.mid || HU.floor.thread || null) : null;
  const nextQuote = !nextReply && HU.quote ? HU.quote : null;
  if ((slot.replyTo || null) === nextReply && (slot.quote || null) === nextQuote) return;
  const refs = HL.topic === t ? hlComposeRefs(t.id) : (slot.refs || []);
  if (!t.text && !refs.length && !slot.replyTo && !slot.quote) return;
  hlDraftSchedule(t, t.text, { immediate: true });
}
function hlOpenReply(mid) {
  const t = HL.topic, m = t && t.messages.find(function (x) { return x.id === mid; });
  if (!t || !m || hlTopicViewSpec(t.id)?.composer === false) return;
  hlComposerPickerClose();
  HU.quote = '';
  const thread = m.thread && m.thread !== m.id ? m.thread : mid;
  HU.floor = { thread: thread, mid: mid };
  hlSyncDraftTarget(t);
  render(true);
  focusField(HL_COMPOSE_INPUT);
}
A.hlReply = function (d) { hlOpenReply(d.mid); };
A.hlFloorClear = function () {
  HU.floor = null;
  hlComposerPickerClose();
  hlSyncDraftTarget(HL.topic);
  render(true);
  focusField(HL_COMPOSE_INPUT);
};
A.hlQuote = function (d) {
  hlComposerPickerClose();
  HU.floor = null;
  HU.quote = d.mid;
  hlSyncDraftTarget(HL.topic);
  render(true);
  focusField(HL_COMPOSE_INPUT);
};
A.hlQuoteClear = function () {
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
  const t = HL.topic, m = t?.messages.find(function (x) { return x.id === d.mid; }) || hlCardMsg(d.mid);
  if (!m) return;
  let text = tc('hl.msg.delBase');
  if (t?.id === m.topicId && t.messages.concat(Object.values(t.live)).some(function (x) { return x.thread === m.id; })) text += (S.lang === 'en' ? ' ' : '') + tc('hl.msg.delKeepFloor');
  if (hlCardOf(m)?.state === 'pending') text += (S.lang === 'en' ? ' ' : '') + tc('hl.msg.delPendingCard');
  dialog({ title: tc('hl.msg.delConfirmTitle'), text: text, ok: tc('hl.common.delete'), danger: true, on: function () {
    return hlSave(hlFetch('DELETE', '/api/messages/' + m.id).then(hlMsgRemoved));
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
      }
      else {
        if (job.off == null) hlClearMessageAddress();
        hlJumpUnavailable(job);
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
        const end = view === 'floors' ? seq : (hlMessageIn(t, mid) ? seq : loc.seq ?? seq);
        const before = Math.max(t.before ?? 0, end + 1);
        const history = await hlReadMessageRange(t.id, from, before, signal, view);
        if (!hlJumpCurrent(job)) return;
        hlMergeMessageRange(t, history, from);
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
      else { HL_JUMP = null; hlFail(e); }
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
    if (HL_READING_STREAM !== visit || HL.topic !== topic) return;
    /* The explicit destination is set by the navigation callback after its first paint. */
    if (HL_JUMP?.topic === topic || topic.addressMid) { visit.restoring = false; return; }
    const at = store.get(hlReadingStreamKey(topic.id), null);
    const latest = function () { streamScrollTo(null); visit.restoring = false; };
    if (!at?.mid || !Number.isFinite(at.off)) return latest();
    hlJumpToMessage(topic, at.mid, { off: at.off, after: function () { visit.restoring = false; }, unavailable: latest });
  });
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
  return { tabs: tabs, tab: tab, capGroups: capGroups.filter(function (g) { return 'g:' + g.title === tab; }) };
};
/* 扩展能力 lives in the topic's settings now: a tab of the same dialog. */
A.hlCaps = function () { const id = HL.topic && HL.topic.id; if (!id) return; return A.hlTopicSet({ id: id, tab: 'caps' }); };
/* 主题的设置: what the topic is, in one place — its name, where it sits, its tags, who works in it (nobody chosen: anyone)
   and who it falls to when something is said there for nobody by name. Saved together. */
VM.hlTopicSet = function () {
  const s = HU.topicSet, t = s && hlTopic(s.id); if (!t) return { parents: [], pool: [], members: [], defaults: [], tabs: [], hasTabs: false, basic: true };
  const caps = VM.hlTopicConfig(s.id);
  const basic = s.tab !== 'caps' || !caps.tabs.length;
  const tabs = caps.tabs.length ? [{ v: 'basic', label: tc('hl.head.settingsBasic') }].concat(caps.tabs) : [];
  const parents = [['', tc('hl.chat.parentRoot')]].concat(hlTopicCatalog().filter(function (x) { return x.archivedAt == null && x.id !== t.id && hlTopicPath(x.id).every(function (a) { return a.id !== t.id; }); }).map(function (x) { return [x.id, hlTopicPath(x.id).map(function (a) { return a.title; }).join(' › ')]; }));
  const pool = hlRecipients().map(function (m) { return m.id; });
  return { title: s.title ?? t.title, parents: parents, parentId: s.parentId ?? (t.parentId || ''), tags: s.tags ?? t.tags.join(' '), pool: pool, members: s.members,
    defaults: s.members.length ? pool.filter(function (id) { return s.members.indexOf(id) >= 0; }) : pool, defaultMember: s.defaultMember,
    tabs: tabs, hasTabs: tabs.length > 0, tab: basic ? 'basic' : caps.tab, basic: basic, capGroups: basic ? [] : caps.capGroups };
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
    return hlSave(hlPatch(id, { title: title, parentId: s.parentId || 'root', tags: s.tags.split(/[\s,，、#]+/).filter(Boolean), members: s.members,
      defaultMember: !s.members.length || s.members.indexOf(who) >= 0 ? who : '' }));
  } });
  if (!cachedCaps) hlTopicSetCapsRead(id);
};
A.hlTsTab = function (d) { const s = hlTsKeep(); if (!s) return; if (d.v === 'basic') s.tab = 'basic'; else { s.tab = 'caps'; HU.capTab = d.v; } render(true); };
A.hlTsMember = function (d) { const s = hlTsKeep(); if (!s) return; const i = s.members.indexOf(d.id); if (i >= 0) s.members.splice(i, 1); else s.members.push(d.id); render(true); };
function hlSourceChoiceView(ui, spec) {
  const models = {}, actions = {};
  const state = { topicId: '', data: null, dirty: true, seq: 0 };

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
    if (!topicId) return;
    state.topicId = topicId;
    state.dirty = false;
    const seq = ++state.seq;
    ui.request('GET', spec.readPath(topicId)).then(function (data) {
      if (seq !== state.seq || targetId() !== topicId) return;
      state.data = data;
      render(true);
    }, ui.fail);
  }

  function markDirty() {
    state.dirty = true;
    if (dialogOpen()) load(targetId());
  }

  function normalized() {
    const out = spec.normalize(state.topicId === targetId() ? state.data : null) || {};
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
    if (state.topicId !== topic.id || state.dirty) {
      if (state.topicId !== topic.id) state.data = null;
      load(topic.id);
    }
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
    return ui.request('POST', spec.pickPath(topicId), spec.pickBody(item, choice)).then(function () { load(topicId); }, ui.fail);
  };

  const events = {};
  (spec.events || []).forEach(function (event) { events[event] = markDirty; });
  return {
    models: models,
    actions: actions,
    events: events,
    update() {
      const id = targetId();
      if (dialogOpen() && (state.topicId !== id || state.dirty)) load(id);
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
      if (navTabCur('panel') === k) { next.active = k; next.open = !!navTabs('panel').open; }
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
    const targetOpen = wasCarried ? visit.saved.open : !!navTabs('panel').open;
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
  if (activeChanged && owned(now.active)) {
    next.active = now.active;
    if (now.open) next.open = true;
  }
  if (openChanged) next.open = now.open;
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
    rtReset('panel');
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
    const active = carryActive || (available(profile.active) && (profile.active === rtHome('panel') || tabs.includes(profile.active) || pinned.includes(profile.active))
      ? profile.active : fallback);
    const open = carryActive ? true : profile.open;
    rtEnsure('panel', active);
    rtShow('panel', active, open);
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
    if (fallback !== rtHome('panel') && hlPersistentPanel(fallback) && !ownDefaults.includes(fallback)) ownDefaults.push(fallback);
    S.panel = carryActive || fallback;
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
function hlRunAction(a, after, show = dialog) {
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
      return missing ? false : hlSave(hlCall(a.call, vals, after));
    } });
}
A.hlOverviewOpenFiles = function () { return ENGINE_PARTS.openTab('panel', HL_FILES.id); };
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
      return hlSave(hlFetch('POST', '/api/topics/' + id + '/refs', { topicId: topicId, ...(note ? { note: note } : {}) }).then(function () { return hlAboutRead(id); }));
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
function hlCapSet(cap, reset) {
  const id = hlCapTargetId(); if (!id) return;
  const c = hlTopicSetCaps(id).find(function (x) { return x.id === cap; });
  if (c && !c.blockedByPlugin) {
    return hlFetch('PUT', '/api/topics/' + id + '/caps', { id: c.id, on: reset ? null : !c.on }).then(function () { return hlCapRefresh(id); }, hlFail);
  }
}
A.hlCapToggle = function (d) { return hlCapSet(d.id, false); };
A.hlCapReset = function (d) { return hlCapSet(d.id, true); };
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
        return hlFetch('GET', '/api/fs/dirs?path=' + encodeURIComponent(path)).then(function (dir) { return accept(dir.path); });
      } });
    return;
  }
  if (hlNativeDirOpen) return;
  hlNativeDirOpen = true;
  try {
    const picked = await hlFetch('POST', '/api/console/directory/pick', { title: title });
    return accept(picked.path);
  } catch (error) {
    hlFail(error);
  } finally {
    hlNativeDirOpen = false;
  }
}
/* 执行: what is running for this topic now, what runs in the background for it, and the turns that have ended. */
const HL_RUN_TONES = { starting: 'info', running: 'run', completed: 'ok', failed: 'danger', canceled: 'warn' };
const HL_RUN_MEMBER_STATE_KEYS = { running: 'hl.run.mRunning', idle: 'hl.run.mIdle', ended: 'hl.run.mEnded', sealed: 'hl.run.mSealed' };
const HL_RUN_JOB_STATE_KEYS = { starting: 'hl.run.jStarting', running: 'hl.run.jRunning', completed: 'hl.run.jCompleted', failed: 'hl.run.jFailed', canceled: 'hl.run.jCanceled' };
function hlRunJobState(job) {
  if (job.status === 'running' && job.readyAt != null) return tc('hl.run.jReady');
  if (job.status === 'canceled' && job.stopped) return tc('hl.common.stopped');
  return tc(HL_RUN_JOB_STATE_KEYS[job.status]);
}
function hlResetIn(ms, now) {
  if (ms == null) return '';
  const diff = ms - (now == null ? Date.now() : now);
  if (diff <= 0) return tc('hl.run.resetSoon');
  const mins = Math.ceil(diff / 60000);
  const days = Math.floor(mins / 1440);
  const hours = Math.floor((mins % 1440) / 60);
  const rem = mins % 60;
  if (days > 0) return hours ? tc('hl.run.durDaysHours', days, hours) : tc('hl.run.durDays', days);
  if (hours > 0) return rem ? tc('hl.run.durHoursMins', hours, rem) : tc('hl.run.durHours', hours);
  return tc('hl.run.durMins', mins);
}
const HL_QUOTA_TEXT = pdlReads('hlQuotaText', { remaining: hlResetIn });
function hlRunQuotaGroups(windows) {
  if (!windows || !windows.length) return [];
  const groups = [], byName = new Map();
  windows.forEach(function (w) {
    const raw = String(w.label || '').trim();
    const parts = raw.split(' · ');
    const group = parts.length > 1 ? parts[0] : '';
    const name = parts.length > 1 ? parts.slice(1).join(' · ') : raw;
    const pct = w.usedPercent != null ? Math.min(100, Math.max(0, Math.round(w.usedPercent))) : null;
    const resetIn = HL_QUOTA_TEXT.remaining(w.resetsAt);
    const tip = [raw, pct != null ? tc('hl.run.usedPct', pct) : '', w.resetsAt != null ? tc('hl.run.resetsAt', hlMsgTime(w.resetsAt)) : ''].filter(Boolean).join(' · ');
    const item = {
      label: raw, group: group, name: name, usedPercent: pct, resetsAt: w.resetsAt, resetIn: resetIn, tip: tip,
      gauge: { num: pct, tip: tip, aria: tip },
    };
    let entry = byName.get(group);
    if (!entry) { entry = { title: group, items: [] }; byName.set(group, entry); groups.push(entry); }
    entry.items.push(item);
  });
  return groups;
}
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
function hlRunTurn(topic, turn, message) {
  const mid = turn.replyId || turn.messageId, status = turn.status || 'running';
  message ||= turn.reply;
  const output = hlTurnOutput(turn, turn.messageId ? turn : null, message), parts = output.parts || [];
  const tools = parts.filter(function (part) { return part.type === 'tool'; }), steps = turn.preview?.steps ?? output.steps;
  const text = turn.preview?.content || output.content || parts.filter(function (part) { return part.type === 'text'; }).map(function (part) { return part.text; }).join(' ');
  const silent = turn.silent || turn.preview?.silent;
  const title = silent ? tc('hl.msg.silentEnd') : hlLine(text, 60) || (status === 'running' ? tc('hl.run.replying') : message ? tc('hl.msg.noOutput') : tc('hl.run.turnAt', hlMsgTime(turn.startedAt)));
  return {
    key: hlTurnId(turn), turnId: hlTurnId(turn), mid: mid, go: mid && !silent ? 'chat-' + topic.id + '/' + mid : '', title: title, who: turn.memberId, tone: HL_RUN_TONES[status],
    tools: (steps?.tools ?? tools.length) || '', failed: (steps?.failed ?? tools.filter(function (part) { return part.status === 'failed'; }).length) || '',
    took: turn.endedAt != null ? hlTook(turn.endedAt - turn.startedAt) : tc('hl.run.startedAt', hm(turn.startedAt)),
  };
}
const HL_RUN_SESSION_LABEL_KEYS = { current: 'hl.run.sessCurrent', previous: 'hl.run.sessPrevious', unknown: 'hl.run.sessUnknown' };
const HL_RUN_SESSION_REASON_KEYS = {
  sealed: 'hl.run.sessReasonSealed', prompt: 'hl.run.sessReasonPrompt', gone: 'hl.run.sessReasonGone',
  adopted: 'hl.run.sessReasonAdopted', adapter: 'hl.run.sessReasonAdapter', account: 'hl.run.sessReasonAccount', expired: 'hl.run.sessReasonExpired',
};
function hlSessionTitle(session, number) {
  const sealed = session.kind === 'previous' && session.reason === 'sealed';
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
  return [
    tc(HL_RUN_MEMBER_STATE_KEYS[p.state]),
    p.removed ? tc('hl.run.pRemoved') : !p.enabled ? tc('hl.common.disabled') : !p.eligible ? tc('hl.run.pNotEligible') : '',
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
  const running = p.state === 'running', canAct = !archived && p.enabled && !p.removed;
  const groups = hlRunTurnsBySession(topic, p);
  const numbered = p.sessions.filter(function (s) { return s.sessionId != null; }).sort(function (a, b) {
    return ((a.firstAt ?? Infinity) - (b.firstAt ?? Infinity)) || a.sessionId.localeCompare(b.sessionId);
  });
  const numbers = new Map(numbered.map(function (s, i) { return [s.sessionId, i + 1]; }));
  const sessions = p.sessions.map(function (s) {
    return hlRunSession(topic, p, s, numbers.get(s.sessionId), groups.get(s.sessionId) || [], messages);
  });
  const doing = hlParticipantDoing(p);
  const quota = p.removed ? [] : hlRunQuotaWindows(member);
  const quotaGroups = hlRunQuotaGroups(quota);
  const quotaRefreshing = !p.removed && hlRunQuotaLoading(member);
  const quotas = p.removed ? null : { groups: quotaGroups, loading: !quotaGroups.length && quotaRefreshing };
  return {
    key: 'm:' + id, id: id, who: id, title: member?.name || id, handle: member ? '@' + member.handle : '',
    live: running, doing: doing, gauge: gauge.badge, pct: gauge.pct,
    quotas: quotas, hasQuotas: !p.removed, sessions: sessions,
    canRefreshQuota: !p.removed && !!hlRunQuotaAllowed(member), quotaRefreshing: quotaRefreshing,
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
  if (!t) return { members: [], jobs: [], participantsMessage: tc('hl.run.openTopicFirst') };
  const rawMembers = t.participants || [];
  const memberKeys = rawMembers.map(function (p) { return 'm:' + p.memberId; });
  const members = pdlKeyedList(memberKeys, function (key) {
    HL_RUN_MEMBER_ROW.get(key);
    const p = t.participants?.find(function (x) { return 'm:' + x.memberId === key; });
    return p ? hlRunMember(t, p, new Map(t.messages.map(function (m) { return [m.id, m]; })), hlTopic(t.id)?.archivedAt != null) : null;
  });
  const participantsMessage = t.participants === undefined ? tc('hl.run.loadingParticipants') : t.participants === null ? tc('hl.run.failedParticipants') : members.length ? '' : tc('hl.run.noParticipants');
  const name = function (id) { return hlMember(id)?.name || id; };
  const rawJobs = t.run?.jobs || [];
  const jobKeys = rawJobs.map(function (j) { return String(j.id); });
  const jobs = pdlKeyedList(jobKeys, function (id) {
    HL_RUN_JOB_ROW.get(id);
    const j = t.run?.jobs.find(function (x) { return String(x.id) === id; });
    if (!j) return null;
    const running = hlRunJobActive(j);
    const details = [
      name(j.memberId), hlRunJobState(j), j.readyAt != null ? tc('hl.run.readyIn', hlTook(j.readyAt - j.startedAt)) : '',
      running && j.runningFor ? tc('hl.run.runningFor', j.runningFor) : '',
      j.durationMs != null ? tc('hl.msg.took', hlTook(j.durationMs)) : '', j.code != null ? tc('hl.run.exitCode', j.code) : '',
      j.signal ? tc('hl.run.signal', j.signal) : '', j.error, j.note, j.messageDeleted ? tc('hl.run.doneMsgDeleted') : '',
    ];
    const go = !j.messageDeleted && (!running || j.messageId) && j.address || '';
    return { id: j.id, who: j.memberId, title: j.command, sub: details.filter(Boolean).join(' · '), tone: HL_RUN_TONES[j.status],
      canStop: running && hlTopic(t.id)?.archivedAt == null, go: go, openAct: go ? 'hlGo' : '' };
  });
  const sessionKey = HU.runSessionTopic === t.id && HU.runSessionKey && HU.runSessionKey.indexOf('sess:') === 0 ? HU.runSessionKey : '';
  const parts = sessionKey ? hlSessParts(sessionKey) : null;
  const session = parts ? hlSessInfo(parts.memberId, parts.sessionKey) : null;
  const sess = session ? hlSessModel(sessionKey) : null;
  return { membersId: hlRunMembersId(t), members: members, participantsMessage: participantsMessage, jobs: jobs, hasJobs: jobs.length > 0,
    moreJobs: !!t.run?.before, loadingJobs: !!t.run?.reading,
    sessionKey: sessionKey, sessionPane: !!sess, sessionTitle: session ? session.title : '',
    trajMid: sessionKey, trajFocus: session ? session.title : '',
    traj: sess ? sess.traj : [], trajNone: sess ? sess.trajNone : true, trajEmpty: sess ? sess.trajEmpty : '',
    trajDetail: sess ? sess.trajDetail : { none: true, kv: [], go: '' }, hasTrajDetail: !!(sess && !sess.trajDetail.none) };
};
A.hlRunQuotaRefresh = function (d) { return hlRunQuotaRead(hlMember(d.id), true); };
A.hlRunMoreJobs = function () { return hlRunReadJobs(true); };
A.hlRunStopJob = function (d) { return hlFetch('POST', '/api/jobs/' + encodeURIComponent(d.id) + '/stop').catch(hlFail); };
/* What a member is doing in a topic, and how full its context is. One place decides the words. */
function hlMemberState(tid, m) {
  const t = HL.topic && HL.topic.id === tid ? HL.topic : null, live = t ? Object.keys(t.live).map(function (k) { return t.live[k]; }).filter(function (x) { return x.memberId === m.id; })[0] : null;
  const ask = hlCardOf(HL.cards.find(function (a) { return a.topicId === tid && a.from.kind === 'member' && a.from.id === m.id && hlCardOf(a).ask !== undefined; }));
  const unreadCount = t ? t.unread.filter(function (u) { return u.memberId === m.id; }).length : 0;
  const inst = HLP.instances.find(function (i) { return i.topicId === tid && i.memberId === m.id; });
  let last = null; if (t) Object.keys(t.turns).forEach(function (k) { const x = t.turns[k]; if (x.memberId === m.id && x.usage && x.usage.contextSize && (!last || x.startedAt > last.startedAt)) last = x; });
  const gauge = hlContextGauge(last?.usage);
  const doing = !m.enabled ? tc('hl.common.disabled') : ask ? tc('hl.run.waitingConfirm', ask.title) : live ? (function () { const tool = live.parts.filter(function (p) { return p.type === 'tool' && p.status === 'running'; }).pop(); return tool ? tc('hl.msg.usingTool', tool.name) : tc('hl.run.replying'); })() : unreadCount ? tc('hl.run.unreadCount', unreadCount) : inst ? tc('hl.run.mIdle') : t && t.messages.some(function (x) { return x.from.kind === 'member' && x.from.id === m.id; }) ? tc('hl.run.idleResume') : tc('hl.run.notCalledYet');
  return { doing: doing, live: !!live, tone: ask ? 'warn' : live ? 'run' : '', busy: !!(live || ask), context: gauge.pct ? tc('hl.run.contextBrief', gauge.pct, gauge.note) : '', near: gauge.near, pct: gauge.pct, last: last, session: inst ? inst.sessionId : '' };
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
    topic.participants.forEach(function (p) { if (!p.removed) participants.add(p.memberId); });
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
function hlTopicPickerItems(topics, q, parent) {
  const query = q.toLowerCase();
  return topics.filter(function (topic) {
    return query ? topic.title.toLowerCase().includes(query) : (topic.parentId || '') === parent;
  }).sort(function (a, b) { return hlNavCompare(hlNavOrder(a, 'tree'), hlNavOrder(b, 'tree')); });
}
function hlComposerCandidates(p) {
  if (p.kind === 'mention') return { topics: null, items: hlMentionItems(p.q) };
  const topics = hlTopicCatalog().filter(function (topic) { return topic.archivedAt == null; });
  return { topics: topics, items: hlTopicPickerItems(topics, p.q, p.parent) };
}
VM.hlPop = function () {
  const p = HU.pop;
  if (p && p.kind === 'tags') return {
    tags: true, label: tc('hl.chat.popTagsLabel'), items: p.tags.map(function (tag) { return { tag: tag, title: '#' + tag, cur: HU.topicTag === tag }; })
  };
  if (!p) return { items: [] };
  const { topics, items: choices } = hlComposerCandidates(p);
  const branches = topics && !p.q ? new Set(topics.map(function (topic) { return topic.parentId; })) : null;
  const items = choices.map(function (m, i) {
    const row = { id: m.id, sel: i === p.i, act: 'hlComposerPick' };
    if (topics) return { ...row, title: p.q ? hlTopicPath(m.id).map(function (t) { return t.title; }).join(' › ') : m.title, chev: !!branches?.has(m.id) };
    if (m.group) return { ...row, icon: 'users', title: m.name, handle: '@all', sub: tc('hl.chat.mentionAllSub', m.group.length) };
    return { ...row, who: m.id, title: m.name, handle: '@' + m.handle, model: hlMemberModel(m) };
  });
  if (topics) return { label: tc('hl.chat.popPickTopic'), heading: hlTopic(p.parent)?.title, items: items,
    empty: tc(HL_TOPIC_CATALOG_READ ? 'hl.common.loadingShort' : 'hl.chat.popNoTopics') };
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
  A.hlPopClose();
  return true;
}
/* An attachment or a candidate goes at the caret. Picking replaces the @… or #… being typed. */
function hlInsert(input, text, from) {
  const draft = hlComposerDraft(input), el = document.getElementById(input);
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
  // A matching # query comes after any bare @ in the same run of text.
  const m = /(?<![\w#\\])(#)([^\s@#\u2063]*)$/.exec(before) || /(?<![\w@])(@)([^\s@\u2063]*)$/.exec(before);
  if (!m) return hlComposerPickerClose(ta.id);
  const [, trigger, q] = m;
  if (trigger === '#' && m.index === before.lastIndexOf('\n') + 1 && ta.value[m.index + 1] === ' ') return hlComposerPickerClose(ta.id);
  const kind = trigger === '@' ? 'mention' : 'topic';
  if (kind === 'mention') {
    const topic = HL.topic;
    const loading = topic && 'all'.startsWith(q.toLowerCase()) && !Array.isArray(topic.participants);
    if (loading && !topic.participantsReading) hlParticipantsRead(topic);
    if (!hlMentionItems(q).length && !loading) return hlComposerPickerClose(ta.id);
  }
  spotOpen('caret', ta.parentElement, caretRect(ta), function (spot) {
    popAnchor('hl.pop', spot);
    HU.pop = { kind: kind, input: ta.id, q: q, start: m.index, parent: '', i: 0 };
    popRefresh('hl.pop');
  });
}
function hlMentionText(member) { return '@' + member.handle + HL_MENTION_MARK + ' '; }
function hlTopicMarkText(topic, draft, currentText) {
  return '#' + HL_MENTION_MARK + hlTopicRefLabel(hlDraftTopicRefs(draft), topic, currentText) + HL_MENTION_MARK + ' ';
}
function hlComposerPickerAt(el, p) {
  const end = p.start + p.q.length + 1;
  const trigger = p.kind === 'topic' ? '#' : '@';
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
  if (item) hlComposerPick(p, item);
};
A.hlMentionAdd = function (d) {
  const m = hlMember(d.id);
  if (m?.canReceive && hlWorksHere(HL.topic?.id)(m)) hlInsert(HL_COMPOSE_INPUT, hlMentionText(m), null);
};
function hlComposerPickerKey(e) {
  const p = HU.pop;
  if (!hlIsComposerPicker(p) || e.target.id !== p.input || e.isComposing || e.shiftKey) return false;
  if (!['Enter', 'Tab', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(e.key)) return false;
  const { topics, items } = hlComposerCandidates(p);
  const item = items[p.i];
  if (item && (e.key === 'Enter' || (!topics && e.key === 'Tab'))) {
    e.preventDefault();
    hlComposerPick(p, item);
    return true;
  }
  const next = keyStep(e, p.i, items.length, { wrap: true, flip: true });
  if (next != null) p.i = next;
  else if (topics && !p.q && !e.metaKey && !e.ctrlKey && !e.altKey) {
    if (e.key === 'ArrowRight' && item && topics.some(function (t) { return t.parentId === item.id; })) {
      p.parent = item.id;
      p.i = 0;
    } else if (e.key === 'ArrowLeft' && p.parent) {
      const previous = p.parent;
      p.parent = hlTopic(previous)?.parentId || '';
      p.i = Math.max(0, hlTopicPickerItems(topics, '', p.parent).findIndex(function (t) { return t.id === previous; }));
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
document.addEventListener('focusout', function (e) {
  if (hlIsComposer(e.target.id) && !RENDERING && !e.relatedTarget?.closest('[data-pop="hl.pop"]')) hlComposerPickerClose();
});
document.addEventListener('compositionend', function (e) {
  if (e.data && hlIsComposer(e.target.id)) hlCheckComposerPicker(e.target, e);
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
  hlCancelDraftSave(topic.id);
  const save = function () {
    hlCancelDraftSave(topic.id);
    return hlDraftWrite(topic.id, async function () {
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
      slot.replyTo = saved.replyTo ?? null;
      slot.quote = saved.quote ?? null;
      slot.refs = Array.isArray(saved.refs) ? saved.refs.slice() : refs;
      if (entry) entry.revision = saved.revision;
    }).catch(function () {});
  };
  if (opts?.immediate) {
    save();
    return;
  }
  hlDraftSaves.set(topic.id, { save: save, timer: setTimeout(save, 600) });
}
function hlDraftFlushTopic(topicId) {
  hlDraftSaves.get(topicId)?.save();
}
function hlDraftFlush() {
  for (const { save } of hlDraftSaves.values()) save();
}
function hlDraftClearNow(topicId) {
  hlCancelDraftSave(topicId);
  hlDraftUpsertLocal(topicId, '', Infinity, null, null, []);
  hlAttachKeep(topicId, []);
  delete HU.composeRefs[topicId];
  const t = HL.topic?.id === topicId ? HL.topic : null, slot = t && hlDraftSlot(t), edit = slot?.edit;
  return hlDraftWrite(topicId, async function () {
    await hlFetch('DELETE', '/api/topics/' + topicId + '/draft');
    if (slot) {
      delete slot.revision;
      if (slot.edit === edit) {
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
  const ta = e.target;
  hlSaveComposerText(ta.id, ta.value);
  hlPaintDraftMarks(ta);
  hlCheckComposerPicker(ta, e);
}
INPUTS.hlCompose = hlComposerTyped;

/* ── the inbox: a floating window of expandable notice / action / choice / draft cards, actionable right in place ── */
/* What is addressed to me and unread, without the cards that wait for my answer: those are listed once, as cards. */
function hlMentions() { return HL.mentions.filter(function (x) { return !HL.cards.some(function (c) { return c.id === x.messageId; }); }); }
/* The inbox and composer use the same identities, including the request id of a live permission card. */
function hlInboxAttention() {
  const waiting = HL.cards.map(function (m) {
    const { topicId, from, createdAt, id } = m;
    const key = 'c:' + hlCardKey(id, hlCardOf(m).ask);
    return { key: key, topicId: topicId, messageId: id, from: from, createdAt: createdAt, card: m, go: 'chat-' + topicId + '/' + id };
  });
  return waiting.concat(hlMentions().map(function (m) {
    return { ...m, key: 'm:' + m.messageId, go: 'chat-' + m.topicId + '/' + m.messageId };
  }));
}
beforeRender(function () { if (HU.inbox) hlInboxSync(); });
/* Keep the version shown by the card together with its delivery target, quoted refs, and referenced attachments. */
function hlInboxDraftSource(draft) {
  if (!draft) return;
  const attachments = hlAttachmentsInText(draft.cachedAttachments || [], draft.text);
  return {
    text: draft.text,
    revision: draft.revision,
    replyTo: draft.replyTo || null,
    quote: draft.quote || null,
    refs: Array.isArray(draft.refs) ? draft.refs.slice() : [],
    attachments: attachments,
  };
}
function hlInboxDraftSourceAt(el, key) {
  if (el?.dataset.draftSource) return JSON.parse(el.dataset.draftSource);
  return hlInboxDraftSource(HL_INBOX_ROW.peek(key));
}
VM.hlInbox = function () {
  const sub = function (what, topicId, at) { return [what, HL_TOPIC_LABEL.title(topicId), at ? hm(Number(at)) : ''].filter(Boolean).join(' · '); };
  const sysLabel = typeof tc === 'function' && tc('host.system') !== 'host.system' ? tc('host.system') : tc('hl.common.system');
  const attention = hlInboxAttention();
  const cardByKey = new Map(), mentionByKey = new Map(), draftByKey = new Map(), noticeByKey = new Map();
  const cardKeys = [], mentionKeys = [], draftKeys = [], noticeKeys = [];
  for (const x of attention) {
    if (x.card) { cardKeys.push(x.key); cardByKey.set(x.key, x); }
    else { mentionKeys.push(x.key); mentionByKey.set(x.key, x); }
  }
  const rawDrafts = HL.drafts.filter(hlDraftHasContent);
  for (const d of rawDrafts) {
    const key = 'd:' + d.topicId;
    draftKeys.push(key);
    draftByKey.set(key, d);
  }
  const rawNotices = HL.notices;
  for (const n of rawNotices) {
    const key = 'n:' + n.id;
    noticeKeys.push(key);
    noticeByKey.set(key, n);
  }
  const cards = pdlKeyedList(cardKeys, function (key) {
    const raw = HL_INBOX_ROW.get(key);
    const x = cardByKey.get(key);
    const msg = raw || x?.card;
    if (!msg) return null;
    const m = msg.from.kind === 'member' ? hlMember(msg.from.id) : null, c = hlCard(msg);
    const waiting = c.ask !== undefined ? tc('hl.inbox.waitConfirm') : c.quorumWaitText || (c.kind.split('.')[0] === 'approval' ? tc('hl.inbox.waitApprove') : tc('hl.inbox.waitPick'));
    return { key: key, who: m ? m.id : '', icon: m ? '' : 'info', title: (m ? m.name : msg.from.id) + ' · ' + hlInboxPlain(c.title, 48), sub: sub(waiting, msg.topicId, msg.createdAt), card: c, topicId: msg.topicId,
      go: 'chat-' + msg.topicId + '/' + msg.id, goLabel: tc('hl.inbox.goCard'), deleteMid: c.ask === undefined ? msg.id : '' };
  });
  const mentions = pdlKeyedList(mentionKeys, function (key) {
    const raw = HL_INBOX_ROW.get(key);
    const x = raw || mentionByKey.get(key);
    if (!x) return null;
    const m = x.from.kind === 'member' ? hlMember(x.from.id) : null;
    const val = HL_INBOX_EDIT.get(key)?.text ?? '';
    const sending = !!HL_INBOX_SENDING.get(key);
    return { key: key, cardKind: 'mention', who: m ? m.id : '', icon: m ? '' : 'info', title: (m ? m.name : x.from.kind === 'system' ? sysLabel : x.from.id) + ' · ' + hlInboxPlain(x.excerpt, 48), sub: sub(m ? tc('hl.inbox.forYou') : tc('hl.inbox.notice'), x.topicId, x.createdAt), full: x.content, topicId: x.topicId, replyTo: x.messageId, seen: true,
      hasInput: true, canReply: true, inputId: 'hl-inb-' + key, inputLabel: tc('hl.inbox.replyInline'), inputPh: tc('hl.inbox.replyPh', m ? ' ' + m.name : ''), inputVal: val, sending: sending,
      go: 'chat-' + x.topicId + '/' + x.messageId, goLabel: tc('hl.inbox.goMessage'), goMid: x.messageId };
  });
  const drafts = pdlKeyedList(draftKeys, function (key) {
    const raw = HL_INBOX_ROW.get(key);
    const d = raw || draftByKey.get(key);
    if (!d) return null;
    const t = hlTopicRef(d.topicId);
    const editing = HL_INBOX_EDIT.get(key);
    const source = editing?.source || (rowOpen('hl-inbox', key) ? hlInboxDraftSource(d) : null);
    const val = editing?.text ?? d.text;
    const sending = !!HL_INBOX_SENDING.get(key);
    const where = d.replyTo ? tc('hl.inbox.floorDraft') : tc('hl.inbox.mainDraft');
    const shown = source || d;
    const preview = shown.text || shown.refs?.[0]?.label || '';
    const targetMid = d.replyTo || d.quote || '';
    return { key: key, cardKind: 'draft', who: '', icon: 'edit', title: (t ? t.title : d.topicId) + ' · ' + hlInboxPlain(preview, 40), sub: sub(where, d.topicId, d.updatedAt), topicId: d.topicId, replyTo: d.replyTo || '',
      hasInput: true, isDraft: true, inputId: 'hl-inb-' + key, inputLabel: tc('hl.inbox.editDraft'), inputPh: tc('hl.inbox.editDraftPh'), inputVal: val, draftSource: source, sending: sending,
      go: targetMid ? 'chat-' + d.topicId + '/' + targetMid : 'chat-' + d.topicId, goLabel: tc('hl.inbox.continueEdit'), goReply: d.replyTo || '' };
  });
  const notices = pdlKeyedList(noticeKeys, function (key) {
    const raw = HL_INBOX_ROW.get(key);
    const n = raw || noticeByKey.get(key);
    if (!n) return null;
    const m = n.from.kind === 'member' ? hlMember(n.from.id) : null;
    const text = n.i18n && typeof tcText === 'function' ? tcText(n.i18n, n.text) : n.text;
    return { key: key, id: n.id, who: m ? m.id : '', icon: m ? '' : 'info', title: (m ? m.name : n.from.kind === 'system' ? sysLabel : n.from.id) + ' · ' + hlInboxPlain(text, 48), sub: [tc('hl.inbox.notice'), hm(n.at)].join(' · '), html: mdHtml(text), clear: true,
      canMute: !!n.key, canMuteCategory: !!n.muteCategory,
      actions: n.actions?.map(function (action, i) { return { label: action.labelI18n && typeof tcText === 'function' ? tcText(action.labelI18n, action.label) : action.label, danger: action.danger, noticeId: n.id, i: i }; }),
      go: n.open || '', goLabel: tc('hl.inbox.goNotice'), goNotice: !n.actions?.length ? n.id : '', goAt: n.at };
  });
  const muted = (HL.mutedNotices || []).map(function (rule) {
    const m = rule.from.kind === 'member' ? hlMember(rule.from.id) : null;
    const fromLabel = m ? m.name : rule.from.kind === 'system' ? sysLabel : rule.from.id;
    const text = rule.i18n && typeof tcText === 'function' ? tcText(rule.i18n, rule.label) : rule.label;
    const scopeLabel = rule.scope === 'category' ? tc('hl.inbox.mutedScopeCategory') : tc('hl.inbox.mutedScopeItem');
    return { key: 'm:' + rule.id, id: rule.id, who: m ? m.id : '', icon: m ? '' : 'mute',
      title: fromLabel + (text ? ' · ' + hlInboxPlain(text, 44) : ''),
      sub: [scopeLabel, rule.key, hm(rule.at)].filter(Boolean).join(' · ') };
  });
  return { title: tc('hl.pdl.s119'), none: !cards.length && !mentions.length && !drafts.length && !notices.length, hasUnread: mentions.length > 0,
    manyNotices: notices.length > 1, hasFooter: mentions.length > 0 || notices.length > 1,
    hasMuted: muted.length > 0, mutedCount: muted.length, muted: muted,
    groups: [{ key: 'cards', title: tc('hl.inbox.groupConfirm'), items: cards }, { key: 'mentions', title: tc('hl.inbox.groupMentions'), items: mentions }, { key: 'drafts', title: tc('hl.inbox.groupDrafts'), items: drafts }, { key: 'notices', title: tc('hl.inbox.groupNotices'), items: notices }] };
};
INPUTS.hlInboxType = function (e) {
  const { key, kind } = e.target?.dataset || {};
  if (!key) return;
  const source = HL_INBOX_EDIT.peek(key)?.source || (kind === 'draft' ? hlInboxDraftSourceAt(e.target, key) : undefined);
  if (kind === 'draft' && !source) return;
  HL_INBOX_EDIT.set(key, { text: e.target.value, source: source });
};
A.hlInboxSubmit = function (d) {
  if (d.kind === 'draft') return A.hlInboxDraftSend(d);
  return A.hlInboxReplySend(d);
};
A.hlInboxReplySend = function (d) {
  const key = d.key, topicId = d.topic, replyTo = d.replyto || '';
  const el = document.getElementById('hl-inb-' + key);
  const content = String((el ? el.value : HL_INBOX_EDIT.peek(key)?.text) || '').trim();
  if (!content || HL_INBOX_SENDING.peek(key)) return;
  HL_INBOX_SENDING.set(key, true); render(true);
  const body = { content: content }; if (replyTo) body.replyTo = replyTo;
  hlFetch('POST', '/api/topics/' + topicId + '/messages', body).then(function () {
    HL_INBOX_EDIT.delete(key);
  }).catch(hlFail).then(function () {
    HL_INBOX_SENDING.delete(key); render(true);
  });
};
A.hlInboxDraftSend = function (d) {
  const key = d.key, topicId = d.topic;
  const editing = HL_INBOX_EDIT.peek(key);
  const source = editing?.source || hlInboxDraftSourceAt(document.getElementById('hl-inb-' + key), key);
  const raw = (editing?.text ?? source?.text ?? '').trim();
  const picked = hlTakeDirectories(raw);
  const refs = source?.refs || [];
  if (!source || (!raw && !refs.length) || HL_INBOX_SENDING.peek(key)) return;
  const t = HL.topic?.id === topicId ? HL.topic : null, slot = t && hlDraftSlot(t);
  const sameDraft = !!slot
    && slot.text === source.text
    && (slot.revision ?? 0) === source.revision
    && (slot.replyTo || null) === (source.replyTo || null)
    && (slot.quote || null) === (source.quote || null)
    && JSON.stringify(slot.refs || []) === JSON.stringify(refs);
  if (sameDraft && slot.sending) return;
  const edit = slot?.edit, scheduled = sameDraft && hlCancelDraftSave(topicId);
  if (sameDraft) slot.sending = true;
  HL_INBOX_SENDING.set(key, true); render(true);
  const body = { content: hlComposeBody(picked.content.trim(), refs) };
  const files = hlAttachmentsInText(source.attachments, raw);
  if (files.length) body.attachments = files.map(function (file) { return file.path; });
  if (source.replyTo) body.replyTo = source.replyTo;
  else if (source.quote) body.quote = source.quote;
  return hlDraftWrite(topicId, async function () {
    let sent, revision;
    try {
      revision = sameDraft && !editing ? await hlDraftRevision(t, slot) : source.revision;
      sent = await hlSendDraftPayload(topicId, body, revision, picked.directories);
    } catch (error) {
      if (scheduled && slot.edit === edit) scheduled();
      hlFail(error);
      return;
    }
    HL_INBOX_EDIT.delete(key);
    const sameRevision = slot && (slot.revision ?? 0) === (revision ?? 0);
    if (sent.draft) {
      hlRestoreDraftAttachments(topicId, sent.draft);
      if (sameRevision) {
        slot.revision = sent.draft.revision;
        slot.replyTo = null;
        slot.quote = null;
        slot.refs = [];
      }
      if (!slot || slot.edit === edit) hlDraftUpsertLocal(topicId, '', sent.draft.revision, null, null, []);
      if (!slot || (sameDraft && sameRevision && slot.edit === edit)) {
        hlDropComposeRefs(topicId, refs.map(function (ref) { return ref.id; }));
      }
    } else if (sameDraft && sameRevision) {
      delete slot.revision;
    }
    if (sameDraft && sameRevision && slot.edit === edit) {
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
  }).finally(function () {
    if (sameDraft) slot.sending = false;
    HL_INBOX_SENDING.delete(key); render(true);
  });
};
A.hlInboxDraftClear = function (d) {
  const key = d.key, topicId = d.topic;
  HL_INBOX_EDIT.delete(key);
  if (HL.topic && HL.topic.id === topicId) {
    HL.topic.text = '';
    HL.topic.attach = [];
    HL.topic.topicRefs?.clear();
    HU.floor = null;
    HU.quote = '';
    hlComposerSyncInput();
  }
  hlDraftClearNow(topicId);
};
A.hlInbox = function (d, el) { if (HU.inbox === true) { HU.inbox = false; render(true); return; } popAnchor('hl.inbox', el); HU.inbox = true; render(true); };
/* Only the opened message or informational notice is consumed. Both surfaces take this same path. */
A.hlInboxGo = function (d) {
  if (/^https?:\/\//.test(d.a)) return void window.open(d.a, '_blank', 'noopener');
  const after = function () {
    if (HU.inbox) { HU.inbox = false; render(true); }
    if (d.mid) A.hlInboxSeen(d);
    if (d.notice) hlFetch('DELETE', '/api/notices/' + d.notice + '?at=' + d.at).catch(hlFail);
  };
  if (d.reply) {
    const chat = /^chat-([^/]+)(?:\/(.+))?$/.exec(String(d.a || '').replace(/^#/, ''));
    if (chat) return A.hlTopic({ id: chat[1], mid: chat[2] || d.reply, openReply: true, after: after });
  }
  return hlOpen(d.a, after);
};
A.hlNoticeAct = function (d) {
  const getAction = function () {
    const notice = HL.notices.find(function (n) { return n.id === d.id; });
    return notice?.actions?.[d.i];
  };
  const action = getAction();
  if (!action) return;
  if (action.open) {
    if (hlOpen(action.open)) { HU.inbox = false; render(true); }
    return;
  }
  const run = function (values) {
    return hlFetch(action.method, action.path, Object.assign({}, action.body, values)).then(function (result) {
      if (typeof result?.feedback === 'string') toast(result.feedback);
    }).catch(hlFail);
  };
  if (!action.confirm) return run();
  const confirm = action.confirm;
  const cTitle = confirm.titleI18n && typeof tcText === 'function' ? tcText(confirm.titleI18n, confirm.title) : confirm.title;
  const cText = confirm.textI18n && typeof tcText === 'function' ? tcText(confirm.textI18n, confirm.text) : confirm.text;
  const cOk = confirm.okI18n && typeof tcText === 'function' ? tcText(confirm.okI18n, confirm.ok || action.label) : (confirm.ok || (action.labelI18n && typeof tcText === 'function' ? tcText(action.labelI18n, action.label) : action.label));
  const fields = (confirm.fields || []).map(function (field, index) {
    const id = 'notice-field-' + index;
    const label = field.labelI18n && typeof tcText === 'function' ? tcText(field.labelI18n, field.label) : field.label;
    if (field.options) return { id: id, label: label, options: field.options.map(function (option) { return { v: option.value, label: option.label }; }), value: field.options[0]?.value };
    return { id: id, check: label };
  });
  dialog({ title: cTitle, text: { parts: cText.split('\n').flatMap(function (line, index) { return index ? [{ br: true }, { lit: line }] : [{ lit: line }]; }) },
    ok: cOk, danger: action.danger, fields: fields.length ? fields : undefined, on: function () {
      if (JSON.stringify(getAction()) !== JSON.stringify(action)) return toast(tc('hl.inbox.noticeUpdated'));
      const values = {};
      (confirm.fields || []).forEach(function (field, index) {
        values[field.name] = field.check ? ticked('notice-field-' + index) : val('notice-field-' + index);
      });
      return run(values);
    }
  });
};
A.hlNoticeClear = function (d) { hlFetch('DELETE', d.id ? '/api/notices/' + d.id : '/api/notices').catch(hlFail); };
A.hlNoticeMute = function (d) {
  return hlFetch('POST', '/api/notices/' + d.id + '/mute', d.scope ? { scope: d.scope } : {}).then(function (rule) {
    toast(rule?.scope === 'category' ? tc('hl.inbox.mutedCategoryDone') : tc('hl.inbox.mutedItemDone'));
  }).catch(hlFail);
};
A.hlNoticeUnmute = function (d) {
  return hlFetch('DELETE', '/api/notices/muted/' + d.id).then(function () {
    toast(tc('hl.inbox.unmutedDone'));
  }).catch(hlFail);
};
/* One host operation consumes what the inbox lists now; anything that arrives next still waits. */
A.hlInboxReadAll = function () {
  return hlFetch('POST', '/api/inbox/read').then(function (result) {
    if (result && result.read) toast(tc('hl.inbox.readAllDone', result.read));
  }).catch(hlFail);
};
/* The inbox gathers what waits for me; from an entry I go to that message in its topic. */
A.hlInboxSeen = function (d) { return hlFetch('POST', '/api/topics/' + d.topic + '/read', { messageId: d.mid }).catch(hlFail); };

/* ── other pages: each reads what it shows when it opens, and again after one of its actions ── */
const HLP = { adapters: null, instances: [], config: null, plugins: [] };
STATE_ROOTS.hl = function () { return HU; };
let HL_ADAPTERS_READ;
function hlAdaptersRead(afterChange) {
  if (afterChange && HL_ADAPTERS_READ) {
    const readCurrent = function () { return hlAdaptersRead(); };
    return HL_ADAPTERS_READ.then(readCurrent, readCurrent);
  }
  return HL_ADAPTERS_READ ??= hlFetch('GET', '/api/adapters').then(function (adapters) {
    HLP.adapters = adapters;
    HL_RUN_MEMBER_ROW.touchAll();
    hlRefreshVisibleMemberQuotas();
    return adapters;
  }).finally(function () { HL_ADAPTERS_READ = null; });
}
function hlReload(what) {
  const reads = {
    members: function () { return Promise.all([hlAdaptersRead(), hlFetch('GET', '/api/config')]).then(function (r) { hlConfigApply(r[1]); }); },
    instances: hlBusy,
    settings: function () { return Promise.all([hlFetch('GET', '/api/config'), hlFetch('GET', '/api/plugins')]).then(function (r) { hlConfigApply(r[0]); HLP.plugins = r[1]; }); },
    about: function () {
      return hlFetch('GET', '/api/console/about').then(function (info) { HLP.hostAbout = info; }, function (error) {
        HLP.hostAbout = null;
        hlFail(error);
      });
    },
    system: function () {
      return Promise.all([hlFetch('GET', '/api/config'), hlFetch('GET', '/api/host/status'), hlFetch('GET', '/api/host/paths')]).then(function (r) {
        hlConfigApply(r[0]); HLP.storage = r[1]; HLP.hostPaths = r[2];
      });
    },
    hooks: function () {
      return Promise.all([hlFetch('GET', '/api/hooks'), hlFetch('GET', '/api/instances/start-input')]).then(function (r) {
        HLP.hooks = r[0];
        HLP.startInput = r[1];
      });
    },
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
['members', 'rules', 'plugins', 'theme', 'system', 'about'].forEach(function (route) { PAGES[route] = function () { return pdlView('page.' + route); }; });
PDL_PAGES.system = Object.assign(PDL_PAGES.system || {}, { routeItem: true });
/* Reading starts when a page is opened from its entry; drawing happens with what is there. */
const HL_SEEN = {};
function hlEnsure(what) { if (HL_SEEN[what] === S.route + ':' + NAV.seq) return; HL_SEEN[what] = S.route + ':' + NAV.seq; setTimeout(function () { hlReload(what).catch(hlFail); }, 0); }
BADGES.hlAsks = function () { return HL.cards.length + hlMentions().length + HL.notices.length + HL.drafts.filter(hlDraftHasContent).length; };
BADGES.hlPanelChat = function () {
  if (!HL.topic || hlStreamVisible(HL.topic.id)) return 0;
  const tid = HL.topic.id;
  const n = HL.cards.filter(function (c) { return c.topicId === tid; }).length + hlMentions().filter(function (m) { return m.topicId === tid; }).length;
  return n || (hlNavUnread(tid));
};
function hlDefaultMemberId() { return hlConfigField('settings', 'a2a.defaultMember')?.value || ''; }
function hlDefaultMember() {
  const chosen = hlMember(hlDefaultMemberId());
  return chosen?.canReceive ? chosen : null;
}
function hlMemberQuota(member) {
  const rings = hlRunQuotaGroups(hlRunQuotaWindows(member)).flatMap(function (group) {
    return group.items.map(function (item) { return item.gauge; });
  });
  if (!rings.length) {
    const tip = tc(hlRunQuotaLoading(member) ? 'hl.run.quotaLoading' : 'hl.run.quotaUnavailable');
    rings.push({ num: null, tip: tip, aria: tip });
  }
  return { id: member.id, rings: rings };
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
        on: m.enabled, instances: instances, quota: hlMemberQuota(m) };
    })
  };
};
/* A client's preview and its Add button use the same defaults and the same next free @ name. */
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
    const has = HL.members.filter(function (m) { return m.adapter === a.name; }).length;
    const state = !a.capabilities.detect ? 'clientRegistered' : a.detected.installed ? 'clientDetected' : 'clientMissing';
    const draft = hlQuickMember(a);
    return { name: a.name, title: a.title, identity: { name: draft.name, avatarPath: draft.avatarPath },
      memberLabel: draft.name + ' · @' + draft.handle, tone: a.detected.installed ? 'ok' : 'off', state: tc('hl.members.' + state),
      sub: [a.detected.version || a.detected.note, has && tc('hl.members.clientUsedBy', has),
        tc(a.capabilities.append ? 'hl.members.clientAppendYes' : 'hl.members.clientAppendNo'),
        a.capabilities.keys.length ? tc('hl.members.clientKeysYes', a.capabilities.keys.join(tc('hl.common.sepList'))) : tc('hl.members.clientKeysNo')].filter(Boolean).join(' · ') };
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
A.hlClientsRefresh = function () { return hlAdaptersRead().then(function () { render(true); }, hlFail); };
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
    return { key: 'p:' + p.name, name: p.name, package: p.source?.kind === 'npm' ? p.source.package : '', icon: p.icon || '', category: p.group || (p.external ? tc('hl.ext.grpExternal') : ''), group: p.external ? tc('hl.ext.grpExternal') : p.group || tc('hl.ext.grpOther'), title: p.title || p.name, sub: p.about || (p.provides.length ? tc('hl.ext.provides', p.provides.join(sep)) : ''), on: p.state !== 'stopped', foundation: p.foundation, canToggle: !p.foundation, switchLabel: tc('hl.common.enabled'),
      tone: p.state === 'failed' ? 'danger' : p.state === 'waiting' ? 'warn' : '', state: p.state === 'failed' ? tc('hl.ext.stFailed') : p.state === 'waiting' ? tc('hl.ext.stWaiting', p.waitingFor.join(sep)) : p.state === 'stopped' ? tc('hl.ext.stStopped') : '',
      external: p.external, canUpdate: p.source?.kind === 'local-directory', canCheckUpdate: p.source?.kind === 'npm',
      canReload: p.external && p.state === 'started',
      overrideNote: overrideNote, removeLabel: tc(overrideNote ? 'hl.ext.restoreBuiltin' : 'hl.common.uninstall'),
      hasConfig: p.hasConfig, updatedAt: p.updatedAt, installInfo: [overrideNote, p.version && tc('hl.ext.version', p.version), source].filter(Boolean).join(' · '),
      about: p.about || '', error: p.state === 'failed' ? p.error : '', note: [p.name, p.needs.length ? tc('hl.ext.needs', p.needs.join(sep)) : '', p.provides.length ? tc('hl.ext.provides', p.provides.join(sep)) : ''].filter(Boolean).join(' · '),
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
  hlEnsure('settings'); hlEnsure('hooks'); hlEnsure('pluginCatalog');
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
      configAddress: hosted ? 'system/' + encodeURIComponent(installedSel.name) : '',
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
      return hlSave(send(true).then(finish));
    } });
  }).catch(hlFail);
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
function hlInstallNpm(name) {
  return hlPluginInstall(function (replace) {
    return hlFetch('POST', '/api/plugins/install', { source: { kind: 'npm', package: name }, replace: replace });
  });
}
A.hlCatalogInstall = function (d) {
  dialog({ title: tc('hl.ext.installNpmTitle'), text: h(d.package + '@latest'), ok: tc('hl.ext.installNpmOk'), danger: false,
    on: function () { return hlInstallNpm(d.package); },
  });
};
A.hlPluginSwitchToNpm = function (d) {
  return hlInstallNpm(d.package);
};
A.hlPluginCheckUpdate = function (d) {
  const path = hlPluginPath(d.name) + '/update';
  return hlFetch('GET', path).then(function (check) {
    if (S.route !== 'plugins' || HU.extSel.plugins !== 'p:' + d.name) return;
    const next = check.available;
    if (!next) return toast(tc('hl.ext.upToDate', check.installed));
    dialog({ title: tc('hl.ext.upgradeTitle'), text: h(tc('hl.ext.upgradeText', next.package, check.installed, next.version)),
      ok: tc('hl.ext.upgradeOk'), danger: false, on: function () {
        return hlFetch('POST', path, { version: next.version, integrity: next.integrity }).then(function () { return hlReload('settings'); });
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
      return hlSave(hlFetch('DELETE', hlPluginPath(d.name) + (purge ? '?purgeData=true' : '')).then(function () {
        cfReset('plugin:' + d.name);
        if (restore) return hlReload('settings');
        if (HU.extSel.plugins === 'p:' + d.name) {
          HU.extSel.plugins = '';
          if (S.route === 'plugins') history.replaceState(null, '', '#plugins');
        }
        render(true);
      }));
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
  const local = webLocalConsole();
  const dirRow = function (target, label, help, envName) {
    if (!storage) return null;
    const locations = HLP.hostPaths;
    const activePath = (locations && locations[target]) || storage.paths[target];
    const configured = (locations && locations.configured) || {};
    const path = configured[target] || activePath;
    const locked = target === 'home' ? configured.homeLocked : configured.topicsLocked;
    const pending = path && activePath && path !== activePath ? tc('hl.system.restartPending') : '';
    const cancelLabel = tc('hl.system.cancelDirMove', label);
    const disabled = !local || !!locked || HLP.dirPickBusy === target;
    const pickLabel = tc('hl.system.pickDir', label);
    const pickTip = locked ? tc('hl.system.pickDirLocked', envName) : !local ? tc('hl.system.pickDirLocalOnly') : pickLabel;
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
  HLP.dirPickBusy = target;
  render(true);
  return hlFetch('POST', '/api/console/directory/pick', { title: tc('hl.system.pickDir', label), initial: current }).then(function (res) {
    const picked = res && res.path;
    if (!picked || picked === current) return;
    return hlFetch('PUT', '/api/host/paths', { target: target, path: picked }).then(function (updated) {
      toast(tc(updated && updated.restartRequired ? 'hl.system.dirSavedRestart' : 'hl.system.dirMoveCancelled', label));
      return hlReload('system');
    });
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
    backupPicked: new Set(), accountPicked: null, confirm: null });
}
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
  if (!ui.accountPicked) ui.accountPicked = new Set(all.filter(function (x) { return x.item.kind !== 'sessions'; }).map(function (x) { return x.key; }));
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
if (typeof onRender === 'function') onRender(function () {
  if (HLP.storageScanAbort && (!S.dialog || (S.dialog.kind !== 'hlStorage' && S.dialog.kind !== 'hlStorageConfirm'))) {
    HLP.storageScanAbort.abort();
    HLP.storageScanAbort = null;
  }
});
VM.hlStorage = function () {
  const report = HLP.storageReport, ui = hlStorageState();
  if (!report) return { loading: true };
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
      return row(k, name, tc('hl.system.' + name + 'Sub', hlStorageSize(can.bytes)), area(k).bytes, 'hlStorageAskKind', 'storageClean', !can.revision || !!HLP.storageBusy);
    });
    const topicsCan = c.topics.reclaimable;
    return {
      overview: true,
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
        row('topics', 'storageTopics', tc('hl.system.storageTopicsSub', hlStorageSize(topicsCan.bytes)), c.topics.bytes, 'hlStorageManage', 'storageManage'),
        row('backups', 'storageBackups', tc('hl.system.storageBackupsSub', (c.backups.items || []).length), c.backups.bytes, 'hlStorageManageBackups', 'storageManage', !(c.backups.items || []).length),
        row('accounts', 'storageAccounts', tc('hl.system.storageAccountsSub', hlStorageSize(c.accounts.reclaimable.bytes - c.accounts.sessions.bytes), hlStorageSize(c.accounts.sessions.bytes)),
          c.accounts.bytes, 'hlStorageManageAccounts', 'storageManage', !(report.accounts || []).length),
        row('plugins', 'storagePlugins', tc('hl.system.storagePluginsSub'), c.plugins.bytes),
        row('database', 'storageDatabase', tc('hl.system.storageDatabaseSub'), c.database.bytes),
        row('other', 'storageOther', tc('hl.system.storageOtherSub'), c.other.bytes)
      ]),
      bar: false
    };
  }
  if (ui.view === 'backups') {
    const backups = hlStorageBackups(report, ui);
    return {
      subPage: true,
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
      cleanOff: !backups.picked.length || !!HLP.storageBusy,
      cleanAct: 'hlStorageAskBackups'
    };
  }
  if (ui.view === 'accounts') {
    const chosen = hlStorageAccounts(report, ui);
    return {
      subPage: true,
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
      cleanOff: !chosen.picked.length || !!HLP.storageBusy,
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
        cleanOff: !pickedItems.length || !!HLP.storageBusy,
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
    manageEmpty: !tree.rows.length,
    manageTree: tree.rows.length > 0,
    tree: nodes,
    cats: hlStorageCatChips(ui),
    bar: true,
    allOn: tree.rows.length > 0 && tree.rows.every(function (row) { return ui.picked.has(row.id); }),
    barText: tc('hl.system.storageSelected', chosen.topics, hlStorageSize(chosen.bytes)),
    cleanLabel: tc('hl.system.storageClean'),
    cleanOff: !chosen.units || !!HLP.storageBusy,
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
A.hlStorageScan = function () {
  if (HLP.storageScanAbort) HLP.storageScanAbort.abort();
  const ac = typeof AbortController === 'function' ? new AbortController() : null;
  HLP.storageScanAbort = ac;
  return hlFetch('GET', '/api/host/storage', undefined, ac ? ac.signal : undefined).then(function (report) {
    if (ac && HLP.storageScanAbort !== ac) return;
    HLP.storageScanAbort = null;
    HLP.storageReport = report;
    const ui = hlStorageState(), ids = new Set(hlStorageTopics(report).rows.map(function (row) { return row.id; }));
    ui.picked.forEach(function (id) { if (!ids.has(id)) ui.picked.delete(id); });
    if (ui.view === 'topic' && !ids.has(ui.topicId)) { ui.view = 'topics'; ui.topicId = ''; }
    const names = new Set(((report.categories.backups && report.categories.backups.items) || []).map(function (item) { return item.name; }));
    ui.backupPicked.forEach(function (name) { if (!names.has(name)) ui.backupPicked.delete(name); });
    if (ui.accountPicked) {
      const keys = new Set();
      (report.accounts || []).forEach(function (account) { account.items.forEach(function (item) { keys.add(hlStorageAccountKey(account, item)); }); });
      ui.accountPicked.forEach(function (key) { if (!keys.has(key)) ui.accountPicked.delete(key); });
    }
    render(true);
  }, function (error) {
    if (ac && HLP.storageScanAbort === ac) HLP.storageScanAbort = null;
    if ((ac && ac.signal.aborted) || (error && error.name === 'AbortError')) return;
    hlFail(error);
  });
};
/* Opening the dialog and scanning are one step: the dialog shows the unified PDL loading skeleton as it runs. */
A.hlStorageOpen = function () {
  HLP.storageReport = null;
  HLP.storageUi = null;
  dialog({ kind: 'hlStorage' });
  return A.hlStorageScan();
};
A.hlStorageManage = function () { const ui = hlStorageState(); ui.view = 'topics'; ui.topicId = ''; render(true); };
A.hlStorageManageBackups = function () { const ui = hlStorageState(); ui.view = 'backups'; ui.topicId = ''; render(true); };
A.hlStorageManageAccounts = function () { const ui = hlStorageState(); ui.view = 'accounts'; ui.topicId = ''; render(true); };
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
  if (ui.view === 'topic') { ui.view = 'topics'; ui.topicId = ''; }
  else { ui.view = 'overview'; ui.topicId = ''; }
  render(true);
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
  if (!report || HLP.storageBusy) return;
  const kind = d.key, info = report.categories.cache.kinds[kind];
  if (!info || !info.revision) return;
  const label = tc('hl.system.storageKind' + kind[0].toUpperCase() + kind.slice(1));
  ui.confirm = {
    mode: 'kind',
    body: { area: kind, revision: info.revision },
    expectedBytes: info.bytes,
    text: tc('hl.system.storageConfirmKind', label, hlStorageSize(info.bytes))
  };
  dialog({ kind: 'hlStorageConfirm' });
};
A.hlStorageAskTopics = function () {
  const ui = hlStorageState(), report = HLP.storageReport;
  if (!report || HLP.storageBusy) return;
  const chosen = hlStorageSelection(report, ui);
  if (!chosen.sets.length) return;
  ui.confirm = {
    mode: 'topics',
    body: { topics: chosen.sets },
    expectedBytes: chosen.bytes,
    text: tc('hl.system.storageConfirmTopics', chosen.topics, hlStorageSize(chosen.bytes), chosen.files)
  };
  dialog({ kind: 'hlStorageConfirm' });
};
A.hlStorageAskTopic = function () {
  const ui = hlStorageState(), report = HLP.storageReport;
  if (!report || HLP.storageBusy) return;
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
    expectedBytes: totalBytes,
    text: tc('hl.system.storageConfirmTopic', topic.title, hlStorageSize(totalBytes), pickedItems.length)
  };
  dialog({ kind: 'hlStorageConfirm' });
};
A.hlStorageAskBackups = function () {
  const ui = hlStorageState(), report = HLP.storageReport;
  if (!report || HLP.storageBusy) return;
  const backups = hlStorageBackups(report, ui);
  if (!backups.picked.length) return;
  ui.confirm = {
    mode: 'backups',
    body: { backups: backups.picked.map(function (item) { return { name: item.name, version: item.version }; }) },
    expectedBytes: backups.bytes,
    text: tc('hl.system.storageConfirmBackups', backups.picked.length, hlStorageSize(backups.bytes))
  };
  dialog({ kind: 'hlStorageConfirm' });
};
/* The host cleans one account per request; the picked items go account by account. */
A.hlStorageAskAccounts = function () {
  const ui = hlStorageState(), report = HLP.storageReport;
  if (!report || HLP.storageBusy) return;
  const chosen = hlStorageAccounts(report, ui);
  if (!chosen.picked.length) return;
  const byAccount = new Map();
  chosen.picked.forEach(function (x) {
    if (!byAccount.has(x.account.accountId)) byAccount.set(x.account.accountId, []);
    byAccount.get(x.account.accountId).push({ path: x.item.path, version: x.item.version });
  });
  ui.confirm = {
    mode: 'accounts',
    bodies: Array.from(byAccount, function (entry) { return { accountId: entry[0], accountItems: entry[1] }; }),
    expectedBytes: chosen.bytes,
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
  if (!confirm || !(confirm.body || confirm.bodies) || HLP.storageBusy) return;
  HLP.storageBusy = true;
  render(true);
  const total = { removed: 0, files: 0, bytes: 0, failed: 0 };
  const run = confirm.bodies ? confirm.bodies.reduce(function (chain, body) {
    return chain.then(function () {
      return hlFetch('POST', '/api/host/storage/clean', body).then(function (one) {
        ['removed', 'files', 'bytes', 'failed'].forEach(function (k) { total[k] += one[k] || 0; });
      });
    });
  }, Promise.resolve()).then(function () { return total; }) : hlFetch('POST', '/api/host/storage/clean', confirm.body);
  return run.then(function (result) {
    const count = result.files != null ? result.files : result.removed;
    const freed = hlStorageSize(result.bytes != null ? result.bytes : confirm.expectedBytes);
    toast(result.failed ? tc('hl.system.storagePartial', result.removed, result.failed)
      : result.skippedTopics ? tc('hl.system.storageDoneSkipped', count, freed, result.skippedTopics)
      : tc('hl.system.storageDone', count, freed));
    if (confirm.mode === 'topics') ui.picked.clear();
    if (confirm.mode === 'topic') ui.itemUnchecked.clear();
    if (confirm.mode === 'backups') ui.backupPicked.clear();
    if (confirm.mode === 'accounts') ui.accountPicked = null;
  }, function (error) {
    /* The set changed after the scan: nothing was removed. Scan again and let the owner confirm what is there now. */
    if (error && error.status === 409) { toast(tc('hl.system.storageChanged')); return; }
    hlFail(error);
  }).finally(function () {
    HLP.storageBusy = false;
    ui.confirm = null;
    HLP.storageReport = null;
    if (S.dialog && S.dialog.kind === 'hlStorageConfirm') {
      dialog({ kind: 'hlStorage' });
      return A.hlStorageScan();
    }
  });
};
A.hlMemberAdd = function (d) {
  const adapter = (HLP.adapters || []).find(function (a) { return a.name === d.name; });
  if (!adapter) return;
  return hlMemberOpenForm(hlQuickMember(adapter), { creating: true, adapterTitle: adapter.title });
};
/* A member is saved whole, with what changed: all of it but its kind, which is the host's to say. */
function hlMemberSave(m, more) {
  const { kind, canReceive, ...profile } = m;
  return hlFetch('POST', '/api/members', Object.assign(profile, more));
}
A.hlMemberToggle = function (d) { const m = hlMember(d.id); hlMemberSave(m, { enabled: !m.enabled }).catch(hlFail); };
A.hlMemberRemove = function (d) { const m = hlMember(d.id); dialog({ title: tc('hl.members.removeTitle', m.name), text: tc('hl.members.removeText'), ok: tc('hl.common.remove'), on: function () { return hlSave(hlFetch('DELETE', '/api/members/' + d.id)); } }); };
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
  const fields = options.map(function (field) {
    const key = field.key || field.id;
    const saved = key === 'env' ? (savedEnv || {}) : (savedOptions || {})[key];
    const isModel = key === 'model' || Array.isArray(field.suggestions);
    const error = field.error || (isModel && !busy && edit.optionsError ? edit.optionsError : undefined);
    return Object.assign({}, field, {
      key: key,
      value: saved !== undefined ? saved : field.default,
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
  const current = new Map((popup.fields || []).filter(function (f) { return f.id; }).map(function (f) { return [f.id, f]; }));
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
  if (edit.optionsError && !edit.reading && !hasModelField) {
    const where = hasCredentials ? key : client;
    where.foot = edit.optionsError;
    where.footTone = 'danger';
    where.links = [{ label: tc('hl.common.refresh'), act: 'hlMemberRefresh' }];
  }
  popup.fields = ['hl-m-name', 'hl-m-handle', 'hl-m-photo', 'hl-m-color'].map(function (id) { return current.get(id); })
    .concat(client, hasCredentials ? [key] : [], [{ block: { type: 'component', use: 'configForm', props: '$.memberConfigForm' } }]);
  if (edit.persona) {
    popup.fields.push(current.get('hl-m-persona') || { id: 'hl-m-persona', label: tc('hl.members.personaLabel'), area: true, rows: 5,
      value: edit.persona.text, original: edit.persona.text, help: tc('hl.members.personaHelp', edit.persona.file) });
  }
}
async function hlMemberEditSave(popup) {
  const edit = popup.memberEdit, member = edit.member;
  edit.submitting = true;
  try {
    if (edit.metaPromise) await edit.metaPromise.catch(function () {});
    const fields = new Map(popup.fields.map(function (f) { return [f.id, f]; }));
    const name = fields.get('hl-m-name').value.trim(), handle = fields.get('hl-m-handle').value.trim();
    if (!name || !handle) return false;
    const photo = hlAvatarPng(fields.get('hl-m-photo')), color = fields.get('hl-m-color');
    const changes = { name: name, handle: handle, avatarPng: photo };
    if (color.value !== color.original) changes.color = { primary: color.value };
    else if (edit.creating && member.color) changes.color = member.color;
    const key = fields.get('hl-m-key')?.value ?? edit.key, persona = fields.get('hl-m-persona');
    const next = hlMemberBaseOptions(edit, edit.adapter, key);
    const values = edit.configDetail ? cfValues(edit.configDetail) : {};
    const hasEnvField = (edit.configDetail?.fields || []).some(function (f) { return f.key === 'env'; });
    const env = hasEnvField
      ? (values.env && typeof values.env === 'object' ? values.env : undefined)
      : (edit.adapter === member.adapter ? member.env : undefined);
    delete values.env;
    (edit.configDetail?.fields || []).forEach(function (field) {
      if (field.key === 'env') return; // This control writes member.env separately from the adapter's options.
      if (field.readonly || field.kind === 'operation') { delete next[field.key]; return; }
      const value = values[field.key];
      if (field.required && (value === '' || value == null || (typeof value === 'string' && !value.trim()))) {
        throw new Error(tc('pcf.fill', field.label || field.key));
      }
      if (field.key === 'contextWindow' && value !== '' && value != null && (!Number.isSafeInteger(Number(value)) || Number(value) <= 0)) throw new Error(tc('hl.members.invalidWindow'));
      if (value === '' || value == null || String(value) === String(field.default ?? '')) delete next[field.key]; else next[field.key] = value;
    });
    const isApiKey = edit.allKeys ? edit.allKeys.some(function (k) { return k.id === key && k.protocol; }) : edit.apiKey;
    if (isApiKey && !String(next.model ?? '').trim()) throw new Error(tc('hl.members.errNeedModel'));
    const capabilities = hlMemberCapabilities(edit, edit.adapter);
    if (capabilities?.requiresCommand && !String(next.command ?? '').trim()) {
      throw new Error(tc('pcf.fill', tc('hl.members.commandLabel')));
    }
    await hlMemberSave(member, Object.assign(changes, { adapter: edit.adapter, options: next, key: key, env: env }));
    if (edit.creating) toast(tc('hl.members.addedToast', name));
    if (!edit.creating && persona && persona.value !== persona.original) await hlFetch('PUT', '/api/prompts/file', { edit: 'persona', member: member.id, text: persona.value });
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
  const edit = {
    creating: creating, editId: editId,
    member: m, adapter: m.adapter, key: m.key || '', apiKey: false,
    reading: null, submitting: false, closed: false, optionsLoaded: false, optionsError: '',
    lastOptions: null, lastOptionsScope: '',
    clients: HLP.adapters || null, allKeys: null, keysReading: null, persona: null,
    metaPromise: null, configDetail: null,
  };
  const popup = {
    title: creating ? tc('hl.members.addTitle', opts?.adapterTitle || m.adapter) : tc('hl.members.editTitle', m.name),
    ok: tc('hl.common.save'), form: 'hlMemberEdit', wide: true,
    text: creating ? tc('hl.members.addText') : tc('hl.members.editText'),
    body: '',
    fields: [
      { id: 'hl-m-name', label: tc('hl.common.name'), value: m.name, original: m.name, req: true },
      { id: 'hl-m-handle', label: tc('hl.common.handle'), value: m.handle, original: m.handle, req: true },
      photo,
      { id: 'hl-m-color', label: tc('hl.members.colorLabel'), value: original, original: original,
        control: { type: 'color', id: '@id', value: '@value', label: '@label', slots: 'name', input: 'hlMemberColor' } }
    ],
    memberEdit: edit,
    on: function () { return hlMemberEditSave(popup); }
  };
  Object.defineProperty(popup, 'memberConfigForm', { get: function () { return edit.configDetail ? cfModel(edit.configDetail) : null; }, configurable: true });
  dialog(popup);
  const optionsPromise = hlMemberReadOptions(popup, m.adapter, m.key || '');
  edit.metaPromise = hlMemberEnsureMeta(popup);
  const tasks = [edit.metaPromise, optionsPromise];
  if (!creating) tasks.push(hlMemberReadPersona(popup));
  return Promise.all(tasks);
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
  const edit = popup.memberEdit, m = edit.member;
  try {
    if (!edit.clients) {
      edit.clients = HLP.adapters || await hlAdaptersRead();
      if (!hlMemberPopupAlive(popup)) return;
      if (!edit.optionsLoaded && edit.reading && !edit.lastOptions) {
        const capabilities = hlMemberCapabilities(edit, edit.adapter);
        const savedOptions = hlMemberBaseOptions(edit, edit.adapter, edit.key);
        const savedEnv = edit.adapter === m.adapter ? m.env : {};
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
async function hlMemberReadPersona(popup) {
  const edit = popup.memberEdit;
  const persona = await hlFetch('GET', '/api/prompts/persona?member=' + encodeURIComponent(edit.member.id)).catch(function () { return null; });
  if (!hlMemberPopupAlive(popup) || !persona) return;
  edit.persona = persona;
  hlMemberBuildFields(popup);
  hlMemberRenderPopup(popup);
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
  if (result.options) {
    edit.lastOptions = result.options;
    edit.lastOptionsScope = optionsScope;
    edit.optionsLoaded = true;
    edit.optionsError = '';
    edit.configDetail = hlMemberConfigDetail(edit, result.options, finalSavedOptions, savedEnv);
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
    edit.configDetail = hlMemberConfigDetail(edit, fallback, finalSavedOptions, savedEnv);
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
    return { id: x.id, name: pdlRoName(x), editKey: custom ? 'theme:' + x.id : '', sub: custom ? tc('hl.theme.customSub', pdlText(hlPalette(x.palette).name)) : tc('hl.theme.sysSub'), custom: custom, active: t.active === x.id,
      accent: ((((x.full || {}).tokens || {})[x.palette] || {}).light || {}).accent || hlPalette(x.palette).accent || '' };
  };
  const palettes = PDL_SYS_THEMES.map(function (x) { return row(x, false); });
  const customs = t.customs.map(function (c) { return row(c, true); });
  return { modes: ['system', 'light', 'dark'].map(function (v) { return { v: v, active: mode === v, thumb: (v === 'dark' ? [] : [{ palette: pal, mode: 'light' }]).concat(v === 'light' ? [] : [{ palette: pal, mode: 'dark' }]) }; }),
    themes: palettes.concat(customs), themeGroups: [{ key: 'palettes', items: palettes }, { key: 'customs', title: tc('hl.theme.customThemes'), items: customs }],
    style: Object.assign({}, st, { motion: st.motion || 'system' }), density: S.tweaks.compact ? 'compact' : 'comfort' };
};
A.hlThemeMode = function (d) { S.tweaks.theme = d.v; store.set('tweaks', S.tweaks); applyTheme(); applyThemeVals(); render(true); };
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
/* A theme goes out as one JSON file and comes back in from one: there is no theme store on the host. */
A.hlThemeExport = function (d) { const pack = pdlThemePack(d.id); PLATFORM.download(pack.name + '.hostlet-theme.json', JSON.stringify(pack, null, 1), 'application/json'); };
A.hlThemeImport = function () {
  PLATFORM.pickFile('.json,application/json', function (file) {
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
/* Hook 注入: the points of a session's life, and at each one which plugin adds what, on what condition. The same for every member. */
function hlHooksRead() {
  return Promise.all([hlFetch('GET', '/api/hooks'), hlFetch('GET', '/api/instances/start-input')]).then(function (r) {
    HLP.hooks = r[0];
    HLP.startInput = r[1];
    render(true);
  }, hlFail);
}
VM.hlRules = function () {
  if (!HLP.hooks) { if (!HLP.hooksAsked) { HLP.hooksAsked = true; hlHooksRead(); } return { flow: [], stage: null }; }
  const points = HLP.hooks, cur = points[HU.rulesStage] || points[0], groups = [];
  const byPlugin = cur?.name === 'session.init' ? (HLP.startInput?.byPlugin || null) : null;
  points.forEach(function (p, i) { let g = groups.find(function (x) { return x.title === p.group; }); if (!g) groups.push(g = { icon: g ? '' : 'chat', title: p.group, items: [{ nodes: [] }] }); g.items[0].nodes.push({ i: i, label: p.title, tip: p.about, count: p.by.length || '', state: p === cur ? 'on' : '' }); });
  return {
    flow: groups,
    stage: cur ? { name: cur.title, help: cur.about ? cur.about + ' (' + cur.name + ')' : cur.name, list: 'hooks:' + cur.name, empty: !cur.by.length,
      groups: [{ items: cur.by.map(function (x, i) {
        const action = x.actions?.[0];
        const measured = byPlugin && byPlugin[x.plugin];
        const sizeNote = measured ? tc('hl.ext.hookSize', measured.chars) : '';
        return {
          key: cur.name + ':' + x.plugin, i: i, title: x.title || tc('hl.ext.hookNoDesc'),
          sub: [x.when || '', sizeNote].filter(Boolean).join(' · '), source: x.pluginTitle, actionLabel: action?.label, actionIcon: action?.icon,
        };
      }) }] } : null
  };
};
A.hlRulesStage = function (d) { HU.rulesStage = +d.i; render(true); };
A.hlHookAct = function (d) { const p = HLP.hooks[HU.rulesStage] || HLP.hooks[0], x = p && p.by[+d.i]; hlRunAction(x && (x.actions || [])[0], hlHooksRead); };
A.hlInstanceStop = function (d) {
  const scope = d.all ? {} : { topicId: d.topic, memberId: d.member };
  hlFetch('POST', '/api/instances/stop', { scope: scope, force: false }).then(function (busy) {
    hlReload('instances').catch(hlFail);
    if (busy.length) dialog({ title: tc('hl.members.busyStopTitle', busy.length), text: tc('hl.members.busyStopText'), ok: tc('hl.members.busyStopOk'), on: function () {
      return hlSave(hlFetch('POST', '/api/instances/stop', { scope: scope, force: true }));
    } });
  }, hlFail);
};
A.hlPluginToggle = function (d, el) {
  const p = HLP.plugins.find(function (x) { return x.name === d.name; });
  if (!p || p.core || p.foundation) return;
  const off = p.state === 'stopped';
  const run = function () { return hlFetch('POST', '/api/plugins/' + p.name + '/switch', { action: off ? 'enable' : 'disable' }); };
  /* The switch flips itself when pressed; while the question is open nothing has changed yet, so it is put back until the answer is yes. */
  if (!off && p.caution && el) el.setAttribute('aria-checked', 'true');
  if (!off && p.caution) dialog({ title: tc('hl.ext.disablePluginTitle', p.title || p.name), text: p.caution, ok: tc('hl.common.close'), on: function () { return hlSave(run()); } }); else run().catch(hlFail);
};

/* ── the workbench beside a conversation: files, embedded views, and web preview ── */
S.ws = { width: null, pop: null };
S.wsQ = '';
INPUTS.wsQ = liveInput('wsQ', 'ws-q', 'wsQ');
Object.defineProperty(S, 'panel', { configurable: true, get: function () { return navTabs('panel').open ? navTabCur('panel') : null; }, set: function (v) { if (v == null) { navTabs('panel').open = false; return; } rtEnsure('panel', v); rtShow('panel', v); } });
function hlFileKey(path) {
  const id = 'file:' + path;
  registerView({ id: id, view: 'ws.file', title: path.slice(path.indexOf(':') + 1).split('/').pop(), icon: 'file', temporary: true,
    data: function () { return VM.hlFile(path, HLF.topic); } });
  return id;
}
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
  content: function (f, a) { return f === 'file' && a && a.p ? hlFileKey(a.p) : f; },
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
/* File contents and open directories belong to the current visit. Only the last pick is kept on this browser. */
const HLF = { topic: null, dirs: {}, files: {}, fileVer: {}, problem: '', mode: {}, preview: hlPreviewState(), filesPick: '', filesResume: '', filesCleared: false, filesAutoDir: '' };
function hlLastFileKey(id) { return 'reading-file:' + id; }
function hlFilesFor() {
  const t = HL.topic; if (!t || HLF.topic === t.id) return t;
  HLF.topic = t.id; HLF.dirs = {}; HLF.files = {}; HLF.fileVer = {}; HLF.problem = ''; HLF.mode = {}; HLF.preview = hlPreviewState(); HLF.filesPick = ''; HLF.filesCleared = false; HLF.filesAutoDir = ''; S.folds['tree:hl-files'] = {}; S.treeLoaded['hl-files'] = {};
  HLF.filesResume = store.get(hlLastFileKey(t.id), '');
  HU.runSessionKey = ''; HU.runSessionTopic = '';
  VIEW_ENTRIES.forEach(function (view) { if (view.temporary) VIEW_ENTRIES.delete(view.id); });
  HU.trajFocus = ''; HU.trajPick = ''; HU.trajPickOf = {}; HU.trajTarget = {};
  return t;
}
/* A key names a place in one of the topic's roots: "<root id>:<path inside it>". The empty key lists the roots themselves. */
function hlAt(key) { const i = key.indexOf(':'); return { root: key.slice(0, i), path: key.slice(i + 1) }; }
function hlTreeParent(key) {
  const { root, path } = hlAt(key);
  return path ? root + ':' + path.slice(0, Math.max(0, path.lastIndexOf('/'))) : '';
}
function hlDirRead(dir, quiet) {
  const t = hlFilesFor(); if (!t || HLF.dirs[dir]) return;
  const { root, path } = hlAt(dir), dirs = HLF.dirs;
  const read = dir === '' ? hlFetch('GET', '/api/topics/' + t.id + '/roots').then(function (roots) { return roots.map(function (r) { return { ...r, path: r.root + ':', fullPath: r.dir, dir: true }; }); })
    : hlFetch('GET', '/api/topics/' + t.id + '/files?' + new URLSearchParams({ root: root, dir: path })).then(function (list) { return list.map(function (e) { return { ...e, path: root + ':' + e.path }; }); });
  dirs[dir] = read;
  const current = function () { return HLF.dirs === dirs && dirs[dir] === read; };
  read.then(function (list) { if (!current()) return; dirs[dir] = list; HLF.problem = ''; S.treeLoaded['hl-files'][dir] = true; render(true); },
    function (e) {
      if (!current()) return;
      dirs[dir] = 'failed';
      if (!dir) HLF.problem = String(e.message || e);
      else if (quiet) { if (S.folds['tree:hl-files']) delete S.folds['tree:hl-files'][dir]; }
      else hlFail(e);
      render(true);
    });   /* a failed read is not tried again until refresh */
}
/* Folding a directory away forgets what it showed; expanding reads it again, which is the refresh. */
if (typeof onTreeFold === 'function') onTreeFold('hl-files', function (open, path, isOpen) {
  if (isOpen) return;
  delete HLF.dirs[path];
  if (S.treeLoaded['hl-files']) delete S.treeLoaded['hl-files'][path];
});
function hlSize(n) { return n < 1024 ? n + ' B' : n < 1048576 ? Math.round(n / 1024) + ' K' : (n / 1048576).toFixed(1) + ' M'; }
function hlFilesTargetDir(id = HL.topic?.id) {
  const raw = hlTopicViewSpec(id)?.args?.dir;
  if (typeof raw !== 'string' || !raw.trim()) return '0:artifacts';
  const clean = raw.trim().replace(/\/+$/, '');
  return clean.includes(':') ? clean : '0:' + clean.replace(/^\/+/, '');
}
function hlFilesAncestors(dir) {
  const { root, path } = hlAt(dir), out = [root + ':'];
  if (!path) return out;
  let cur = '';
  for (const seg of path.split('/').filter(Boolean)) {
    cur = cur ? cur + '/' + seg : seg;
    out.push(root + ':' + cur);
  }
  return out;
}
function hlSetFilesPick(path) {
  HLF.filesPick = path;
  HLF.filesResume = '';
  store.set(hlLastFileKey(HLF.topic), path);
}
VM.hlFiles = function () {
  const t = hlFilesFor(); if (!t) return { problem: tc('hl.run.openTopicFirst') };
  const topic = hlTopic(t.id); hlDirRead('');
  const open = foldTreeEnsure('hl-files');
  const resume = HLF.filesResume;
  if (resume) {
    const dir = hlTreeParent(resume);
    hlFilesAncestors(dir).forEach(function (key) { open[key] = true; hlDirRead(key, true); });
    const entries = HLF.dirs[dir];
    if (Array.isArray(entries)) hlSetFilesPick(entries.some(function (e) { return !e.dir && e.path === resume; }) ? resume : '');
    else if (entries === 'failed') hlSetFilesPick('');
  }
  if (hlEffectiveMain(t.id) === HL_FILES.id) {
    const target = hlFilesTargetDir(t.id);
    if (HLF.filesAutoDir !== target) {
      HLF.filesAutoDir = target;
      hlFilesAncestors(target).forEach(function (dir) { open[dir] = true; hlDirRead(dir, true); });
    }
    const entries = HLF.dirs[target];
    if (Array.isArray(entries) && !HLF.filesPick && !HLF.filesResume && !HLF.filesCleared) {
      const first = entries.find(function (e) { return !e.dir; });
      if (first) hlSetFilesPick(first.path);
    }
  }
  Object.keys(open).forEach(function (d) { if (open[d]) hlDirRead(d); });
  const writable = topic?.archivedAt === null;
  const tree = {};
  for (const [directory, entries] of Object.entries(HLF.dirs)) {
    if (!Array.isArray(entries)) continue;
    tree[directory] = entries.map(function (e) {
      const icon = e.dir ? 'folder' : /\.(png|jpe?g|gif|webp|svg)$/i.test(e.name) ? 'image' : /\.(md|txt)$/i.test(e.name) ? 'file' : 'code';
      const retention = e.retention;
      const detail = [e.dir ? '' : hlSize(e.size), retention?.protected && tc('hl.files.retained')].filter(Boolean).join(' · ');
      return { name: e.name, path: e.path, editKey: 'file:' + e.path, selectStem: !e.dir, dir: e.dir, icon: icon, size: detail,
        canRetain: writable && !!retention, retainLabel: tc(retention?.retained ? 'hl.files.unretain' : 'hl.files.retain'),
        cur: !e.dir && e.path === HLF.filesPick,
        hasActions: true, canEdit: writable && e.canEdit, canMkdir: writable && e.canMkdir };
    });
  }
  return { problem: HLF.problem, tree: tree,
    picked: !!HLF.filesPick,
    file: hlFileModel(HLF.filesPick, HLF.topic) };
};
A.hlFileTreeAction = function (d, el) {
  const topic = hlFilesFor(), list = HLF.dirs[hlTreeParent(d.k)];
  const row = Array.isArray(list) && list.find(function (one) { return one.path === d.k; });
  if (!row) return;
  if (d.op === 'copy') return copyText(row.fullPath, el);
  const base = '/api/topics/' + topic.id + '/files', target = { root: hlAt(row.path).root, path: row.fullPath };
  if (d.op === 'retain') {
    return hlSave(hlFetch('PUT', base + '/retention', { resource: row.resource, on: !row.retention.retained }));
  }
  if (d.op === 'remove') {
    dialog({ title: tc(row.dir ? 'hl.files.deleteFolder' : 'hl.files.deleteFile'),
      text: h(tc(row.dir ? 'hl.files.deleteFolderText' : 'hl.files.deleteFileText', row.fullPath)),
      ok: tc('common.delete'), danger: true, alert: true, focus: 'cancel',
      on: function () { return hlSave(hlFetch('DELETE', base + '?' + new URLSearchParams(target))); } });
    return;
  }
  if (d.op === 'rename') {
    inlineEditOpen('file:' + row.path);
    return;
  }
  if (d.op !== 'mkdir') return;
  const label = tc('hl.files.newFolder'), field = 'hl-file-tree-name';
  dialog({ title: label, ok: label, danger: false,
    fields: [{ id: field, label: tc('hl.files.name'), value: '', req: true }], on: function () {
      const name = val(field, true);
      if (!name.trim()) { dlgError(tc('hl.files.nameRequired')); return false; }
      return hlSave(hlFetch('POST', base + '/mkdir', { ...target, name: name }).then(function () {
        if (HLF.topic === topic.id) S.folds['tree:hl-files'][row.path] = true;
      }));
    } });
};
A.hlFileRenameSave = function (d) {
  const topic = hlFilesFor(), list = HLF.dirs[hlTreeParent(d.k)];
  const row = Array.isArray(list) && list.find(function (one) { return one.path === d.k; });
  const name = String(d && d.v || '').trim();
  if (!topic || !row || !name) return;
  const base = '/api/topics/' + topic.id + '/files', target = { root: hlAt(row.path).root, path: row.fullPath };
  return hlFetch('POST', base + '/rename', { ...target, name: name });
};
/* Resource events carry the actual entry so two roots that show the same folder can both refresh. */
function hlTreeKey(root, path) {
  const sep = root.dir.startsWith('/') ? '/' : '\\', prefix = root.dir.endsWith(sep) ? root.dir : root.dir + sep;
  if (path === root.dir) return root.root + ':';
  if (path.startsWith(prefix)) return root.root + ':' + path.slice(prefix.length).split(sep).join('/');
}
function hlFileTreeChanged(change) {
  const topic = HL.topic;
  if (!change.entry || !topic || S.route !== 'chat') return false;
  hlAboutRead(topic.id);
  if (HLF.topic !== topic.id) return false;
  const dirs = HLF.dirs, open = S.folds['tree:hl-files'], loaded = S.treeLoaded['hl-files'];
  const roots = HL.about?.id === topic.id ? HL.about.roots : Array.isArray(dirs['']) ? dirs[''].map(function (r) { return { root: r.root, dir: r.fullPath }; }) : [];
  const { path, nextPath } = change.entry;
  const changed = roots.flatMap(function (root) {
    const key = hlTreeKey(root, path);
    return key ? [{ key: key, next: nextPath && hlTreeKey(root, nextPath) }] : [];
  });
  if (!changed.length) return false;
  const parents = new Set(changed.map(function (move) { return hlTreeParent(move.key); }));
  const affected = function (key) {
    return changed.find(function (entry) { return key === entry.key || key.startsWith(entry.key + '/'); });
  };
  const relocate = function (key) {
    if (change.kind !== 'moved' && change.kind !== 'deleted') return;
    const match = affected(key);
    if (match) return match.next ? match.next + key.slice(match.key.length) : '';
  };
  for (const key of Object.keys(dirs)) {
    if (parents.has(key) || relocate(key) !== undefined || (change.kind === 'retention' && affected(key))) {
      delete dirs[key]; delete loaded[key];
    }
  }
  for (const key of Object.keys(open)) {
    const next = relocate(key);
    if (next === undefined) continue;
    delete open[key];
    if (next) open[next] = true;
  }
  for (const key of Object.keys(HLF.files)) {
    const next = relocate(key);
    if (next === undefined) continue;
    delete HLF.files[key];
    HLF.fileVer[key] = (HLF.fileVer[key] || 0) + 1;
    if (next && HLF.mode[key]) HLF.mode[next] = HLF.mode[key];
    delete HLF.mode[key];
  }
  const nextPick = relocate(HLF.filesResume || HLF.filesPick);
  if (nextPick !== undefined) {
    if (HLF.filesResume) {
      HLF.filesResume = nextPick;
      store.set(hlLastFileKey(topic.id), nextPick);
    } else hlSetFilesPick(nextPick);
  }
  const panelOpen = navTabs('panel').open;
  for (const tab of rtKeys('panel').filter(function (k) { return k.startsWith('file:'); })) {
    const next = relocate(tab.slice(5));
    if (next === undefined) continue;
    if (next) {
      const key = hlFileKey(next);
      rtEnsure('panel', key);
      if (navTabCur('panel') === tab) rtShow('panel', key);
    }
    rtClose('panel', tab);
    VIEW_ENTRIES.delete(tab);
  }
  navTabs('panel').open = panelOpen;
  return true;
}
function hlFileRead(p, force) {
  const t = hlFilesFor(); if (!t) return;
  const cached = HLF.files[p];
  if (cached && !force) return cached.reading || Promise.resolve(cached);
  if (force) HLF.fileVer[p] = (HLF.fileVer[p] || 0) + 1;
  const files = HLF.files, ver = HLF.fileVer[p];
  const reading = hlFetch('GET', '/api/topics/' + t.id + '/file?' + new URLSearchParams(hlAt(p))).catch(function (e) { return { problem: String(e.message || e) }; }).then(function (f) {
    if (HLF.files !== files || HLF.fileVer[p] !== ver) return;
    files[p] = f; render(true);
    return f;
  });
  files[p] = { ...(cached || { loading: true }), reading: reading };
  return reading;
}
function hlFileModel(p, topic) {
  if (!p || topic !== hlFilesFor()?.id) return null;
  hlFileRead(p, false);
  const f = HLF.files[p], path = hlAt(p).path, mode = HLF.mode[p] || 'render', rendered = mode === 'render';
  const md = f.renderer === 'markdown', frameKey = 'file:' + topic + ':' + p + ':' + (HLF.fileVer[p] || 0);
  const preview = rendered && f.preview ? { src: f.preview, frameKey: frameKey, title: path, documentTools: { frame: frameKey } } : null;
  const text = !preview && !f.viewer && f.kind === 'text', image = !f.viewer && f.kind === 'image';
  return { path: path, key: p, revealLabel: tc(navigator.platform.startsWith('Mac') ? 'hl.files.revealMac' : 'hl.files.revealOther'),
    problem: f.problem || (!f.viewer && f.kind === 'binary' ? tc('hl.files.binaryNotice', hlSize(f.size)) : f.loading ? tc('hl.common.loading') : ''),
    text: f.text || '', mode: mode, canPreview: !!f.preview, preview: preview,
    viewer: f.viewer, frameKey: frameKey, canDocumentTools: text && f.capabilities?.annotatable,
    showMd: text && md && rendered, showText: text && !(md && rendered), image, imageData: image ? { src: f.url + '?t=' + Math.round(f.modifiedAt), alt: p } : null, truncated: text && !!f.truncated };
}
VM.hlFile = function (p, topic) {
  // The renderer compares the previous tab's model once more when a file tab is removed or renamed.
  return p != null && VIEW_ENTRIES.has('file:' + p) ? hlFileModel(p, topic) : null;
};
function hlPickFile(p) {
  hlSetFilesPick(p); HLF.filesCleared = false; render(true);
}
/* The Files pane hosts its own reader. Elsewhere, the viewer declaration decides if the target is a webpage. */
let hlFileOpenTurn = 0;
A.hlFileOpen = function (d, el) {
  const p = d && d.p, t = hlFilesFor(); if (!p || !t) return;
  const opening = ++hlFileOpenTurn;
  if (d.here || el?.closest('[data-view="ws.files"]')) { hlPickFile(p); return; }
  return hlFileRead(p, !!d.refresh).then(function (file) {
    if (!file || opening !== hlFileOpenTurn || HL.topic !== t || S.route !== 'chat') return;
    if (file.preview) return hlPreviewShow(file.preview);
    if (hlViewOpen(HL_FILES.id)) return hlPickFile(p);
    ENGINE_PARTS.openTab('panel', hlFileKey(p));
  });
};
A.hlFilePickClose = function () { hlSetFilesPick(''); HLF.filesCleared = true; render(true); };
/* Resolve a project file in the topic that owns it, using that topic’s ordinary file viewer. */
function hlOpenAbsoluteFile(p, el) {
  const ownerId = hlTopicIdAtPath(p) || [...HL.topics.values()].find(function (topic) { return p.startsWith(topic.dir + '/'); })?.id || HL.topic.id;
  const locate = function () {
    return hlFetch('GET', '/api/topics/' + ownerId + '/locate?path=' + encodeURIComponent(p)).then(function (at) {
      if (HL.topic?.id === ownerId && S.route === 'chat') return A.hlFileOpen({ p: at.root + ':' + at.path }, el?.isConnected ? el : null);
    }, hlFail);
  };
  return ownerId === HL.topic.id ? locate() : A.hlTopic({ id: ownerId, after: locate });
}
/* Markdown file links (`file:///…`, `/abs/path:12`, or relative paths) open in the workbench file viewer. */
A.fileOpen = function (d, el) {
  const t = HL.topic; if (!t || !d.v) return;
  if (d.v.startsWith('/p/')) return hlPreviewShow(d.v);
  let p = String(d.v).trim().replace(/^file:/i, '').replace(/^\/\/localhost\//i, '/').replace(/^\/{2,}/, '/').replace(/(?:#L\d+(?:-L?\d+)?|:\d+(?:-\d+)?)$/, '');
  try { p = decodeURIComponent(p); } catch (_) {}
  if (!p) return;
  if (p.startsWith('/')) return hlOpenAbsoluteFile(p, el);
  return A.hlFileOpen({ p: '0:' + p.replace(/^\.\//, '') }, el);
};
A.hlFileMode = function (d) { HLF.mode[d.p] = d.v; render(true); };
A.hlFileReload = function (d) { hlFileRead(d.p, true); };
A.hlFileReveal = function (d) {
  const t = HL.topic;
  if (t) return hlFetch('POST', '/api/topics/' + t.id + '/reveal', hlAt(d.p)).catch(hlFail);
};
function hlWorkbenchShow(url, title, frame, initialUrl, navigate) {
  if (!frame) return hlPreviewShow(url);
  const k = 'frame:' + url;
  const src = !navigate && initialUrl && rtHas('panel', k) ? VIEW_ENTRIES.get(k)?.src || url : initialUrl || url;
  registerView({ id: k, view: 'ws.frame', title: title || url, icon: 'file', temporary: true, src: src,
    data: function () { return { src: src, title: title || url }; } });
  ENGINE_PARTS.openTab('panel', k, { from: null });
}
/* Web previews share a view with the file reader. A navigable preview uses the regular workbench tabs. */
function hlPreviewState() { return { addresses: [], at: -1, version: 0 }; }
function hlPreviewTab(key) { return key === HL_PREVIEW.id ? HLF.preview : VIEW_ENTRIES.get(key)?.preview; }
function hlPreviewCurrent() { return VIEW_ENTRIES.get(S.panel)?.preview ? S.panel : HL_PREVIEW.id; }
function hlPreviewFrameKey(key, tab) { return key + ':' + HLF.topic + ':' + tab.version; }
VM.hlPreview = function (key = HL_PREVIEW.id) {
  hlFilesFor();
  const tab = hlPreviewTab(key);
  if (!tab) return null;
  const page = tab.addresses[tab.at], frameKey = hlPreviewFrameKey(key, tab);
  return { key: key, navigation: true, inputId: key === HL_PREVIEW.id ? 'hl-preview-url' : 'hl-' + key.replace(':', '-') + '-url',
    input: page?.input || '', src: page?.src || '', title: page?.input || tc('hl.pdl.s233'),
    noBack: tab.at <= 0, noForward: tab.at >= tab.addresses.length - 1, empty: !page,
    frameKey: frameKey, documentTools: { frame: frameKey } };
};
function hlPreviewAddress(input, topic) {
  const address = /^(?:localhost|127\.0\.0\.1|\[::1\]):\d+(?:[/?#]|$)/i.test(input) ? 'http://' + input : input;
  if (/^[a-z][a-z0-9+.-]*:/i.test(address)) {
    const parsed = URL.parse(address);
    if (parsed && /^https?:$/.test(parsed.protocol)) return parsed.href;
    return '';
  }
  const root = (HL.about?.id === topic && HL.about.roots[1]?.root) || '0';
  const prefix = input.startsWith('/p/') ? '/p/' : '/p/' + topic + '/' + root + '/';
  const pathname = prefix === '/p/' ? input : prefix + input.replace(/^\.?\//, '');
  const mount = new URL(pathname, location.origin);
  return mount.pathname.startsWith(prefix) ? mount.pathname + mount.search + mount.hash : '';
}
function hlPreviewShow(input, key) {
  const t = hlFilesFor(), value = String(input || '').trim();
  if (!t || !value) return;
  key ??= hlPreviewCurrent();
  const tab = hlPreviewTab(key), src = hlPreviewAddress(value, t.id);
  if (!src) return toast(tc('hl.preview.invalidAddress'));
  hlFileOpenTurn++;
  if (tab.addresses[tab.at]?.src !== src) {
    tab.addresses.splice(tab.at + 1, Infinity, { input: value, src: src });
    tab.at++;
  }
  tab.version++;
  if (hlViewOpen(key)) render(true);
  else ENGINE_PARTS.openTab('panel', key, { from: null });
  return hlPreviewFrameKey(key, tab);
}
let hlPreviewId = 0;
A.hlPreviewNew = function () {
  hlFilesFor();
  const key = 'preview:' + ++hlPreviewId;
  const preview = hlPreviewState();
  registerView({ id: key, view: HL_PREVIEW.view, title: 't:hl.preview.newTab', icon: HL_PREVIEW.icon, temporary: true, preview: preview,
    panelTitle: function () { return preview.addresses[preview.at]?.input; },
    data: function () { return VM.hlPreview(key); } });
  ENGINE_PARTS.openTab('panel', key, { from: null, after: function () {
    requestAnimationFrame(function () { focusField('hl-' + key.replace(':', '-') + '-url'); });
  } });
};
A.hlPreviewGo = function (d, el) { hlPreviewShow(el.value, d.key); };
A.hlPreviewHistory = function (d) {
  const tab = hlPreviewTab(d.key), next = tab.at + d.step;
  if (!tab.addresses[next]) return;
  tab.at = next; tab.version++; render(true);
};
A.hlPreviewReload = function (d) { hlPreviewTab(d.key).version++; render(true); };
A.hlPreviewExternal = function (d) {
  const tab = hlPreviewTab(d.key);
  return A.openUrl({ url: new URL(tab.addresses[tab.at].src, location.origin).href });
};
A.hlPreviewQuote = function (d) {
  const tab = hlPreviewTab(d.key), address = tab?.addresses[tab.at]?.src;
  if (!address) return;
  const page = HL_PREVIEW_PAGES.get(hlPreviewFrame(hlPreviewFrameKey(d.key, tab)));
  const url = page?.source?.url || new URL(address, location.origin).href;
  A.composeQuote({ kind: 'item', label: url, source: { url } });
};
function hlOpenWebLink(input) {
  const url = new URL(input, location.origin);
  const target = webLinkTarget(url);
  if (target === 'preview') return hlPreviewShow(url.href);
  if (target === 'host' && url.pathname === '/' && url.hash && hlOpen(url.hash)) return;
  return A.openUrl({ url: url.href });
}
document.addEventListener('click', function (e) {
  const link = e.target.closest('a.md-ext');
  if (!link || e.defaultPrevented || e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey || !HL.topic || S.route !== 'chat') return;
  const url = new URL(link.href);
  if (webLinkTarget(url) === 'host') return;
  e.preventDefault();
  hlOpenWebLink(url);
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
