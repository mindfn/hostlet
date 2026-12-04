/* Cards: a message that asks me something and is answered on the thing itself (a choice, an approval). The same card
   is drawn in its topic and in the inbox, from the same message; what I pick or write before I confirm is kept here,
   by the message's id, so it is the same draft in both places. Permission cards belong to a running reply and go
   straight back to the adapter when answered. */
'use strict';
HL.cards = [];   /* the cards that wait for my answer, in any topic */
const HLC = { draft: {}, busy: {}, follow: {} };
function hlCardOf(m) { const p = m && m.parts && m.parts[0]; return p && p.type === 'card' ? p : null; }
function hlCardKey(mid, ask) { return ask === undefined ? mid : mid + ':' + ask; }
function hlCardMsg(mid) { return HL.cards.find(function (m) { return m.id === mid; }) || (HL.topic && HL.topic.messages.find(function (m) { return m.id === mid; })) || null; }
function hlCardsSet(list) {
  for (const old of HL.cards) {
    const c = hlCardOf(old);
    if (c?.items?.some((item) => item.inputs?.length) && !list?.some((m) => m.id === old.id && hlCardOf(m)?.rev === c.rev)) cfResetPrefix('card-input:' + old.id + ':');
  }
  HL.cards = hlVisibleMessages(list || []);
  if (typeof hlInboxSync === 'function') hlInboxSync();
}
/* The inbox projects each waiting part of a source message under the same id and, in a reply, the ask id. */
function hlCardProject(m, c) {
  const key = hlCardKey(m.id, c.ask);
  const previous = HL.cards.find(function (one) { return one.id === m.id; });
  if (c.items?.some((item) => item.inputs?.length) && (c.state !== 'pending' || (previous && hlCardOf(previous).rev !== c.rev))) cfResetPrefix('card-input:' + m.id + ':');
  HL.cards = HL.cards.filter(function (x) { return hlCardKey(x.id, hlCardOf(x).ask) !== key; });
  const waitingForOwner = (c.to || m.to).includes('owner') && (c.ask !== undefined || m.to.includes('owner'));
  if (c.state === 'pending' && waitingForOwner) {
    HL.cards.push({ ...m, to: c.to || m.to, parts: [c] });
    HL.cards.sort(function (a, b) { return a.createdAt - b.createdAt; });
  } else {
    delete HLC.draft[key]; delete HLC.busy[key];
  }
  if (typeof hlInboxSync === 'function') hlInboxSync();
  if (typeof hlStreamMarkDirty === 'function') hlStreamMarkDirty();
}
/* Each step owns its form. The channel and the inbox use the same in-memory draft for this revision. */
function hlCardForm(mid, rev, item) {
  return { scope: 'card-input:' + mid + ':' + rev + ':' + item.id, commitMode: 'external',
    fields: item.inputs.map(function (field, index) {
      return { key: String(index), kind: field.format === 'key-value-lines' ? 'map' : field.secret ? 'secret' : 'string',
        label: field.label, description: field.description, required: field.required };
    }) };
}
/* Use complete processing snapshots only from the ordered event stream. The HTTP result can arrive
   after later stream parts, just as an approval's result can arrive before the answer response. */
function hlCardPut(m) {
  if (HL_DELETED.has(m.id)) return false;
  const t = HL.topic?.id === m.topicId ? HL.topic : null;
  if (m.status === 'processing' || m.seq === null) {
    const turn = t?.live[m.id];
    if (turn && turn.turnId === m.turnId) {
      turn.parts = m.parts;
      if (typeof hlStreamMarkDirty === 'function') hlStreamMarkDirty();
    }
    const asks = new Map(m.parts.filter(function (p) { return p.type === 'card' && p.ask !== undefined; }).map(function (p) { return [p.ask, p]; }));
    if (!asks.size) return !!turn;
    asks.forEach(function (ask) { hlCardProject(m, ask); });
    return true;
  }
  const c = hlCardOf(m);
  if (!c || c.ask !== undefined) return false;
  const at = t ? t.messages.findIndex(function (x) { return x.id === m.id; }) : -1;
  if (at >= 0) {
    const was = t.messages[at];
    if (hlCardOf(was)?.rev > c.rev) return false;
    t.messages[at] = Object.assign({}, was, m);
  }
  hlCardProject(m, c);
  hlCardFollow(m.id, c.outcome);
  return true;
}
function hlCardTitle(c) {
  const raw = c.i18n ? tcText(c.i18n.title, c.title) : c.title;
  if (!c.by) return raw;
  const who = c.by === 'owner' ? HL.owner.name : (hlMember(c.by) || {}).name || c.by;
  return tc('hl.card.askedBy', who, raw);
}
/* What a card's template is given. The kind's first word says how it is answered; the whole kind says how it is drawn
   (a plugin may draw `approval.<name>` its own way; where nothing does, it is drawn as `approval`). */
function hlCardQuorum(c) {
  const q = c?.quorum, pending = c?.state === 'pending', rawSigns = c?.signs || [];
  const approvedCount = rawSigns.filter(function (one) { return one.approved; }).length;
  const signedBy = new Set(rawSigns.map(function (one) { return one.by; }));
  const waiters = pending && q && q.openedAt !== undefined && !q.blocked
    ? (q.who || []).filter(function (id) { return !signedBy.has(id); })
    : [];
  const waiting = waiters.length > 0;
  const list = S.lang === 'en' ? ', ' : '、';
  const waitKey = q && q.need > 1 ? 'hl.card.waitSignersProgress' : 'hl.card.waitSigners';
  const nameOf = function (id) { return id === 'owner' ? HL.owner.name : (hlMember(id) || {}).name || id; };
  return {
    waiting: waiting, waiters: waiters, approvedCount: approvedCount, need: q ? q.need : 0,
    single: waiting && q.need <= 1, multi: waiting && q.need > 1,
    text: waiting ? tc(waitKey, waiters.map(nameOf).join(list), approvedCount, q.need) : ''
  };
}
function hlCard(m, c = hlCardOf(m)) {
  if (!c) return null;
  const permission = c.ask !== undefined, key = hlCardKey(m.id, c.ask);
  const approval = c.kind.split('.')[0] === 'approval', pending = c.state === 'pending';
  const to = c.to || m.to || [];
  const mine = pending && (!permission || m.status === 'processing') && to.includes('owner'), a = c.answer, d = HLC.draft[key] || { picked: [], text: '' };
  const name = function (id) { return id === 'owner' ? HL.owner.name : id === 'auto' && permission ? tc('hl.card.auto') : (hlMember(id) || {}).name || id; }, md = function (text) { return text ? mdHtml(text) : ''; };
  const picked = a ? a.picked || [] : d.picked;
  const title = hlCardTitle(c);
  const body = c.i18n ? tcText(c.i18n.body, c.body) : c.body;
  const options = c.i18n?.options ? (c.options || []).map(function (o) {
    return { ...o, label: tcText(c.i18n.options[o.id], o.label) };
  }) : (c.options || []);
  const hasOptions = approval && options.length > 0;
  const items = (c.items || []).filter(function (item) { return item.option === undefined || item.option === picked[0]; });
  const exec = c.outcome || (items.length === 1 ? items[0].result : null);
  const pic = function (o) {
    if (!o.image) return null;
    const src = '/api/cards/' + m.id + '/image/' + encodeURIComponent(o.id), name = o.image.split('/').pop();
    return [{ name: name, src: src, act: 'plugin:cards/pic', args: { src: src, name: name } }];
  };
  const colon = S.lang === 'en' ? ': ' : '：';
  const kinds = permission ? c.data.kinds : {};
  const option = permission && a ? options.find(function (o) { return o.id === picked[0]; }) : null;
  const approvedOption = approval && a && options.find(function (o) { return o.id === picked[0]; });
  const decision = !a ? '' : approval ? (a.approved ? 'approved' : 'rejected')
    : kinds[option?.id]?.startsWith('allow') ? 'approved' : kinds[option?.id]?.startsWith('reject') ? 'rejected' : '';
  const responseText = permission || (approval && !hasOptions) ? '' : a?.text || '';
  const note = permission ? option?.label : responseText ? '' : a?.text;
  let said = '';
  if (a && a.via === 'quorum') {
    said = tc(a.approved ? 'hl.card.quorumApproved' : 'hl.card.quorumRejected');
  } else if (a && decision) {
    said = name(a.by) + tc('hl.card.' + decision) + (approvedOption ? ' · ' + approvedOption.label : '') + (a.remember && c.remember ? ' · ' + c.remember : '') + (note ? colon + note : '');
  } else if (a) {
    const labels = (a.picked || []).map(function (id) {
      const label = options.find(function (x) { return x.id === id; })?.label ?? id;
      return S.lang === 'en' ? '"' + label + '"' : '「' + label + '」';
    }).join(S.lang === 'en' ? ', ' : '、');
    said = name(a.by) + (labels ? tc('hl.card.picked') + labels : tc('hl.card.answered'));
  }
  const canWrite = mine && (approval || c.other !== false);
  const q = c.quorum, list = S.lang === 'en' ? ', ' : '、';
  const signs = (c.signs || []).map(function (one) {
    const values = Object.entries(one.values || {}).map(function (pair) { return pair.join('='); }).join(list);
    return { key: m.id + ':sign:' + one.by, text: name(one.by) + tc(one.approved ? 'hl.card.signYes' : 'hl.card.signNo') + colon + one.text + (values ? ' (' + values + ')' : ''), tone: one.approved ? 'ok' : 'danger' };
  });
  const qw = hlCardQuorum(c);
  const quorumWaiting = qw.waiting;
  const quorumNote = !q || quorumWaiting ? '' : tc('hl.card.quorum', qw.approvedCount, q.need)
    + (pending && q.blocked ? colon + q.blocked : '');
  return {
    mid: m.id, key: key, ask: c.ask, kind: c.kind, rev: c.rev, title: title, body: md(body), pending: pending, mine: mine, busy: !!HLC.busy[key],
    multi: !!c.multi, cur: picked[0] || '', group: 'card-' + m.id,
    options: options.map(function (o) {
      const on = picked.indexOf(o.id) >= 0;
      return {
        id: o.id, label: o.label, primary: permission && kinds[o.id]?.startsWith('allow'),
        one: [{ v: o.id, label: o.label, on: on }], detail: md(o.detail), pic: pic(o)
      };
    }),
    items: items.map(function (it, i) {
      return {
        key: m.id + ':' + it.id, n: i + 1, title: !it.title ? '' : items.length === 1 ? it.title : (i + 1) + '. ' + it.title,
        detail: md(it.detail),
        fields: (it.fields || []).map(function (field) { return { label: field.label, value: field.value, warn: field.tone === 'warn' }; })
          .concat(!pending && it.inputs ? it.inputs.map(function (field) {
            return { label: field.label, value: tc(a?.filled?.[it.id]?.includes(field.path) ? 'hl.card.inputFilled' : 'hl.card.inputEmpty') };
          }) : []),
        form: mine && it.inputs?.length ? cfModel(hlCardForm(m.id, c.rev, it)) : null,
        code: it.code ? {
          ...it.code, key: 'card-code:' + [key, it.id].map(encodeURIComponent).join(':').replaceAll('.', '%2E')
        } : null
      };
    }),
    results: items.length > 1 ? items.flatMap(function (it, i) {
      const r = it.result;
      return r || (hasOptions && c.outcome) ? [{
        key: m.id + ':res:' + it.id,
        text: (i + 1) + '. ' + it.title + ' — ' + tc(!r ? 'hl.card.notRun' : r.ok ? 'hl.card.ok' : 'hl.card.fail') + (r?.text ? colon + r.text : ''),
        tone: !r ? 'info' : r.ok ? 'ok' : 'danger'
      }] : [];
    }) : [],
    canWrite: canWrite, text: d.text, responseText: responseText,
    inputId: 'hl-card-' + m.id, ph: approval ? tc('hl.card.phApproval') : (c.options || []).length ? tc('hl.card.phChoice') : tc('hl.card.phReply'),
    canSend: mine && !approval && !permission, permission: mine && permission,
    approve: quorumWaiting ? tc('hl.card.directApprove') : c.approve || tc('hl.card.approve'),
    reject: quorumWaiting ? tc('hl.card.directReject') : c.reject || tc('hl.card.reject'),
    approvePrimary: !quorumWaiting,
    remember: approval && !hasOptions ? c.remember || '' : '', approval: mine && approval,
    approveDisabled: !!HLC.busy[key] || (hasOptions && !picked.length),
    waiting: pending && !mine && !quorumWaiting ? tc('hl.card.waiting', to.filter(function (id) { return (hlMember(id) || {}).kind !== 'agent'; }).map(name).join(list)) : '',
    status: a ? decision || 'closed' : c.state === 'closed' ? 'withdrawn' : '', said: a ? said : c.state === 'closed' ? tc('hl.card.closedNoAnswer') + (c.note ? colon + c.note : '') : '',
    signs: signs, quorumNote: quorumNote,
    quorumWaitSingle: qw.single, quorumWaitMulti: qw.multi,
    quorumWaiters: qw.waiters, quorumSigned: qw.approvedCount, quorumNeed: qw.need, quorumWaitText: qw.text,
    outcome: exec ? tc(exec.unconfirmed ? 'hl.card.execUnconfirmed' : exec.ok ? 'hl.card.execOk' : 'hl.card.execFail') + (exec.text ? colon + exec.text : '') : '',
    outcomeTone: exec ? (exec.unconfirmed ? 'warn' : exec.ok ? 'ok' : 'danger') : ''
  };
}
/* Both the POST and the final update must arrive on this page. Either can arrive first. */
function hlCardFollow(mid, outcome) {
  const follow = HLC.follow[mid];
  if (!follow) return;
  if (outcome) follow.outcome = outcome;
  if (!follow.accepted || !follow.outcome) return;
  delete HLC.follow[mid];
  if (follow.outcome.ok && follow.at === location.hash) A.hlGo({ a: follow.open });
}
function hlCardAnswer(mid, c, answer) {
  if (!c) return;
  const key = hlCardKey(mid, c.ask); if (HLC.busy[key]) return;
  const open = answer.approved && c.options?.find(function (o) { return o.id === answer.picked?.[0]; })?.open;
  if (open) HLC.follow[mid] = { open: open, at: location.hash };
  HLC.busy[key] = true; if (typeof hlInboxSync === 'function') hlInboxSync(); if (typeof hlStreamMarkDirty === 'function') hlStreamMarkDirty(); render(true);
  return hlFetch('POST', '/api/cards/' + mid + '/answer', Object.assign({ rev: c.rev, ask: c.ask }, answer)).then(function (now) {
    const follow = HLC.follow[mid];
    if (follow) follow.accepted = true;
    if (c.ask === undefined) hlCardPut(now);
    hlCardFollow(mid);
    render(true);
  }, function (error) {
    delete HLC.follow[mid];
    delete HLC.busy[key]; if (typeof hlInboxSync === 'function') hlInboxSync(); if (typeof hlStreamMarkDirty === 'function') hlStreamMarkDirty(); hlFail(error);
    render(true);
  });
}
