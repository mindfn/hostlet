/* The execution panel: what runs in a topic now and the turns that ended. */
'use strict';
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
  return at ? webAddress(topic.id, at) : '';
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
  HL_RUN_VER.get('participants');
  HL_RUN_VER.get('turns');
  const rawMembers = t.participants || [];
  const memberKeys = rawMembers.map(function (p) { return 'm:' + p.memberId; });
  const members = pdlKeyedList(memberKeys, function (key) {
    HL_RUN_MEMBER_ROW.get(key);
    const p = t.participants?.find(function (x) { return 'm:' + x.memberId === key; });
    return p ? hlRunMember(t, p, new Map(t.messages.map(function (m) { return [m.id, m]; })), hlTopic(t.id)?.archivedAt != null) : null;
  });
  const participantsMessage = t.participants === undefined ? tc('hl.run.loadingParticipants') : t.participants === null ? tc('hl.run.failedParticipants') : members.length ? '' : tc('hl.run.noParticipants');
  const sessionKey = HU.runSessionTopic === t.id && HU.runSessionKey && HU.runSessionKey.indexOf('sess:') === 0 ? HU.runSessionKey : '';
  if (sessionKey) HL_RUN_VER.get('trace');
  const parts = sessionKey ? hlSessParts(sessionKey) : null;
  const session = parts ? hlSessInfo(parts.memberId, parts.sessionKey) : null;
  const sess = session ? hlSessModel(sessionKey) : null;
  return { membersId: hlRunMembersId(t), members: members, participantsMessage: participantsMessage,
    sessionKey: sessionKey, sessionPane: !!sess, sessionTitle: session ? session.title : '',
    trajMid: sessionKey, trajFocus: session ? session.title : '',
    traj: sess ? sess.traj : [], trajNone: sess ? sess.trajNone : true, trajEmpty: sess ? sess.trajEmpty : '',
    trajDetail: sess ? sess.trajDetail : { none: true, kv: [], go: '' }, hasTrajDetail: !!(sess && !sess.trajDetail.none) };
};
A.hlSeal = function (d) {
  const t = HL.topic, m = hlMember(d.id); if (!t || !m) return;
  return hlFetch('POST', '/api/topics/' + encodeURIComponent(t.id) + '/seal', { memberId: m.id }).then(function () {
    toast(tc('hl.chat.sealed', m.name));
    render(true);
  }, hlFail);
};
