/* A topic's trajectory: what its agents did, turn by turn. */
'use strict';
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
function hlReceived(topic, turn, live, key, byMsgId) {
  const delivered = (live?.delivered ?? turn?.trace?.delivered) || [];
  const read = (live?.read ?? turn?.trace?.read) || [];
  const deferred = (!live && turn?.trace?.deferred) || [];
  const ids = [], seen = new Set();
  for (const list of [delivered, read, deferred]) {
    for (const mid of list) {
      if (!mid || seen.has(mid)) continue;
      seen.add(mid);
      ids.push(mid);
    }
  }
  if (!ids.length) return null;
  const readSet = new Set(read), deferredSet = new Set(deferred);
  const running = !!live || turn?.status === 'running';
  const firstMsg = byMsgId ? byMsgId.get(ids[0]) : (topic?.messages || []).find(function (m) { return m.id === ids[0]; });
  let sub = '';
  if (firstMsg) {
    const who = firstMsg.from?.kind !== 'member' ? firstMsg.from?.id
      : firstMsg.from.id === 'owner' ? HL.owner.name : (hlMember(firstMsg.from.id) || {}).name || firstMsg.from.id;
    const body = hlLine(firstMsg.gist || firstMsg.content || '', 80);
    const head = [who, body].filter(Boolean).join(tc('hl.common.colon'));
    sub = ids.length > 1 ? tc('hl.msg.receivedSummaryMore', head, ids.length) : head;
  } else {
    const parts = [ids.length === 1 ? tc('hl.msg.receivedCountOne') : tc('hl.msg.receivedCount', ids.length)];
    if (deferredSet.size) parts.push(tc('hl.msg.receivedDeferredCount', deferredSet.size));
    const unsettled = ids.filter(function (mid) { return !readSet.has(mid) && !deferredSet.has(mid); }).length;
    if (!running && unsettled && readSet.size) parts.push(tc('hl.msg.receivedReadCount', readSet.size));
    sub = parts.join(' · ');
  }
  const lines = ids.map(function (mid) {
    const tag = running ? tc('hl.msg.receivedRunning')
      : deferredSet.has(mid) ? tc('hl.msg.receivedDeferred')
      : readSet.has(mid) ? tc('hl.msg.receivedRead')
      : tc('hl.msg.receivedUnsettled');
    return '- #chat-' + topic.id + '/' + mid + ' · ' + tag;
  });
  return { key: key, kind: 'context', icon: 'inbox', title: tc('hl.msg.received'), sub: sub, text: lines.join('\n') };
}
function hlTrajectory(all, filter, scope, pickKey, sessionId, locateTurn, currentSessionId, backKey) {
  const t = HL.topic, name = function (f) { return f.kind !== 'member' ? f.id : f.id === 'owner' ? HL.owner.name : (hlMember(f.id) || {}).name || f.id; };
  const records = hlTurnRecords(t), byReply = new Map(all.map(function (x) { return [x.m.id, x]; })), byMsgId = new Map((t.messages || []).map(function (m) { return [m.id, m]; })), represented = new Set(), replies = new Set();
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
    const received = hlReceived(t, turn, live, id + ':in', byMsgId);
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
      const q = byMsgId.get(id), w = q ? name(q.from) : '';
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
    md: pick.kind === 'say' || pick.kind === 'think' || pick.kind === 'context' ? pick.text + (pick.trimmed ? '…' : '') : '', pre: pick.kind === 'say' || pick.kind === 'think' || pick.kind === 'context' || pick.kind === 'tool' ? '' : pick.text,
    input: pick.input + (pick.trimmed && pick.kind === 'tool' && pick.input ? '…' : ''), output: pick.trimmed && pick.kind === 'tool' ? tc('hl.common.loading') : pick.output,
    go: of.go };
  const focus = scope ? (shown.length ? tc('hl.msg.trajFocusTitle', shown[0].title) : tc('hl.msg.trajFocusEmpty')) : '';
  const stepCount = shown.reduce(function (sum, g) { return sum + g.items.length; }, 0);
  return { groups: shown, focus: focus, none: !scope && !shown.length, stepCount: stepCount, detail: detail };
}
/* Each open turn has its own pick: two trajectory tabs can sit side by side and show different records. */
function hlTrajPickOf() { return HU.trajPickOf || (HU.trajPickOf = {}); }
function hlTrajMid(d) { return d && d.mid != null && d.mid !== '' ? d.mid : (HU.trajFocus || ''); }
A.hlTrajPick = function (d) {
  const key = hlTrajMid(d), of = hlTrajPickOf();
  of[key] = of[key] === d.k ? '' : d.k;
  hlTrajBackOf()[key] = '';
  if (HU.trajTarget) HU.trajTarget[key] = '';
  if (key === (HU.trajFocus || '')) HU.trajPick = of[key];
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
  HL_RUN_VER.get('turns');
  HL_RUN_VER.get('trace');
  HL_CHAT.get('stream');
  HL_CHAT.get('live');
  const k = HU.trajFocus || '';
  if (k.indexOf('sess:') === 0) HL_RUN_VER.get('participants');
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
