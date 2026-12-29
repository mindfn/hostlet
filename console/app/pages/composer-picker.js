/* Who works in a topic, the composer's @ and # picker, drafts as they are saved, and the runners on its edge. */
'use strict';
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
/* Who is offered in a topic, by the rule the host delivers by (`admittedTo`). A plugin member registered for some topics
   is in those alone. A topic can say who works in it; one that names nobody offers everyone, except a topic living on
   another host, where nobody of this host works unless named. */
function hlWorksHere(tid) {
  const topic = hlTopic(tid), only = topic?.members;
  return function (m) {
    if (m.topics) return !!tid && m.topics.includes(tid);
    return only?.length ? only.includes(m.id) : !webAway(topic?.id ?? '');
  };
}
function hlRecipients(tid) {
  if (!tid || !HL_RECIPIENTS.ready(tid)) return HL.members.filter(hlWorksHere(tid)).filter(function (m) { return m.canReceive === true; });
  return HL_RECIPIENTS.list(tid).filter(function (m) { return m.kind !== 'person' && m.canReceive === true; })
    .map(function (m) { return m.kind === 'external' ? m : hlMember(m.id); }).filter(Boolean);
}
function hlMentionAllMembers(topic, available) {
  HL_RUN_VER.get('participants');
  HL_CHAT.get('stream');
  HL_CHAT.get('live');
  const seen = new Set(), participants = new Set();
  topic.messages.forEach(function (m) {
    if (m.from.kind === 'member') seen.add(m.from.id);
    m.to.forEach(function (id) { seen.add(id); });
  });
  if (Array.isArray(topic.participants)) {
    topic.participants.forEach(function (p) { if (hlIdentity(p.memberId)) participants.add(p.memberId); });
  } else {
    topic.messages.forEach(function (m) { if (m.from.kind === 'member') participants.add(m.from.id); });
    Object.values(topic.live).forEach(function (turn) { participants.add(turn.memberId); });
  }
  return available.filter(function (member) { return participants.has(member.id) || (!member.adapter && seen.has(member.id)); });
}
function hlMentionItems(q) {
  q = q.toLowerCase();
  const topic = HL.topic;
  const lockedVis = typeof hlComposerLockedVisibility === 'function' ? hlComposerLockedVisibility(topic, HU.floor, HU.quote) : null;
  const available = hlRecipients(topic?.id).filter(function (m) {
    return !!m.handle && (typeof hlVisibilityAllowsMember === 'function' ? hlVisibilityAllowsMember(lockedVis, m) : true);
  });
  // A plugin member can opt out of the owner's @ suggestions; a typed line-leading @ still reaches it.
  const items = available.filter(function (m) { return m.suggest !== false && (m.handle.toLowerCase().startsWith(q) || m.name.toLowerCase().includes(q)); });
  if (hlMentionSyntax && topic && !webAway(topic.id) && 'all'.startsWith(q)) {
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
    const parent = m.parentId && hlIdentity(m.parentId);
    return { ...row, who: m.id, title: m.name, handle: '@' + m.handle, model: parent ? parent.name : hlMemberModel(m) };
  });
  if (topic) return { label: tc('hl.chat.popPickTopic'), heading: heading, items: items, empty: empty };
  return { label: tc('hl.chat.popPickMember'), items: items };
};
A.hlChatSearchToggle = function () {
  if (S.chatSearchOpen) return popClose('hl.search');
  const cant = HL.topic && hlCant(HL.topic.id, 'messages.search');
  if (cant) return toast(cant);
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
  return hlOpen(webAddress(d.tid, d.mid));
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
  const text = targets.map(function (id) { return hlMentionText(hlIdentity(id)); }).join('');
  hlInsert(p.input, text, p.start);
}
A.hlComposerPick = function (d) {
  const p = HU.pop;
  if (!hlIsComposerPicker(p)) return;
  const item = hlComposerCandidates(p).items.find(function (m) { return m.id === d.id; });
  if (item) hlComposerPick(p, p.kind === 'topic' ? hlTopic(item.id) : item);
};
A.hlMentionAdd = function (d) {
  const m = hlRecipients(HL.topic?.id).find(function (item) { return item.id === d.id; });
  const lockedVis = typeof hlComposerLockedVisibility === 'function' ? hlComposerLockedVisibility(HL.topic, HU.floor, HU.quote) : null;
  if (m?.handle && (typeof hlVisibilityAllowsMember !== 'function' || hlVisibilityAllowsMember(lockedVis, m))) {
    hlInsert(HL_COMPOSE_INPUT, hlMentionText(m), null);
  }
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
    const draft = await hlFetch('GET', '/api/topics/' + encodeURIComponent(topic.id) + '/draft');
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
  if (!hasContent) { if (idx >= 0) { HL.drafts.splice(idx, 1); HL_VER.touch('drafts'); } return; }
  const entry = { topicId: topicId, replyTo: rid, quote: qid, refs: list, revision: revision, text: text, updatedAt: Date.now() };
  if (idx >= 0) HL.drafts[idx] = entry; else HL.drafts.unshift(entry);
  HL_VER.touch('drafts');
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
    const saved = await hlFetch('PUT', '/api/topics/' + encodeURIComponent(topic.id) + '/draft', {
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
/* Every topic's draft as the host keeps it (pushed as they change), merged into HL.drafts with what this page is still
   editing, sending or clearing. A read takes note of what was being written as it started, so the list it brings
   cannot undo an edit made meanwhile. Whoever lists the drafts (the inbox) loads it and listens after this. */
let hlDraftReadSeq = 0, hlDraftReadSnap = null;
const HL_DRAFTS = hlResource('drafts', {
  key: function (d) { return d.topicId; },
  resident: true,
  read: function () {
    const seq = ++hlDraftReadSeq, snap = hlDraftSnapshot();
    return hlFetch('GET', '/api/drafts').then(function (list) {
      if (seq === hlDraftReadSeq) hlDraftReadSnap = snap;
      return list;
    });
  },
});
HL_DRAFTS.on(function (items, change) {
  let snap = null;
  if (change?.op === 'replace') { snap = hlDraftReadSnap; hlDraftReadSnap = null; }
  hlDraftReconcile(items, snap);
});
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
    await hlFetch('DELETE', '/api/topics/' + encodeURIComponent(topicId) + '/draft');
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
A.hlStopOne = function (d) { const t = HL.topic; if (t) hlFetch('POST', '/api/topics/' + encodeURIComponent(t.id) + '/stop', { memberId: d.id }).catch(hlFail); };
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

