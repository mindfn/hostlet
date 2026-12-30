/* Cards console plugin: owns pending card projection, in-memory drafts, answer requests, and card view models. */

function cardOf(msg) {
  const part = msg && msg.parts && msg.parts[0];
  return part && part.type === 'card' ? part : null;
}

function cardKey(mid, ask) {
  return ask === undefined ? mid : mid + ':' + ask;
}

function isApprovalKind(kind) {
  return typeof kind === 'string' && kind.split('.')[0] === 'approval';
}

/* Approved, with a step still running that the owner opens in the view its plugin declares. */
function isLive(c) {
  return !!c && c.state === 'answered' && !!c.live && !c.outcome && c.answer?.approved === true;
}

function waitsForOwner(c) {
  return !!c && (c.state === 'pending' || isLive(c));
}

function cardForm(mid, rev, item) {
  return {
    scope: 'card-input:' + mid + ':' + rev + ':' + item.id,
    commitMode: 'external',
    fields: item.inputs.map((field, index) => ({
      key: String(index),
      kind: field.options?.length ? 'select' : field.format === 'key-value-lines' ? 'map' : field.secret ? 'secret' : 'string',
      ...(field.options?.length ? { options: field.options } : {}),
      label: field.label,
      description: field.description,
      required: field.required,
    })),
  };
}

export default function (ui) {
  let pendingCards = [];
  let cardsSource = null;
  const drafts = Object.create(null);
  const busy = Object.create(null);
  const follow = Object.create(null);
  /* Cards approved on this page, by where the page was: a step that starts running there is opened once. */
  const autoOpen = Object.create(null);
  const maxRev = new Map();
  let hydrated = false;

  const ownerId = () => ui.owner()?.id || 'owner';
  const ownerName = () => ui.owner()?.name || ownerId();
  const listSep = () => (ui.lang() === 'en' ? ', ' : '、');
  const colonSep = () => (ui.lang() === 'en' ? ': ' : '：');
  const plain = (text, max) => ui.line(String(text || '').replace(/^(?:@\S+\s*)+/, '').replace(/[*`_#>]|\[([^\]]*)\]\([^)]*\)/g, '$1'), max);

  function draftOf(key) {
    return drafts[key] || (drafts[key] = { picked: [], text: '' });
  }

  function findMsg(mid) {
    return pendingCards.find((m) => m.id === mid) || ui.topicMessage(mid) || null;
  }

  function nameOf(id, permission = false) {
    if (id === 'owner' || id === ownerId()) return ownerName();
    if (id === 'auto' && permission) return ui.t('auto');
    return ui.member(id)?.name || id;
  }

  function cardTitle(m, c) {
    const raw = c.i18n ? ui.tText(c.i18n.title, c.title) : c.title;
    const to = c.to || [];
    const byMember = c.by ? ui.member(c.by) : null;
    if (!c.by || c.by === 'owner' || c.by === ownerId() || c.by === m.from?.id || to.includes(c.by) || (byMember && byMember.kind !== 'agent')) return raw;
    return ui.t('askedBy', nameOf(c.by), raw);
  }

  function cardQuorum(c) {
    const q = c?.quorum;
    const pending = c?.state === 'pending';
    const rawSigns = c?.signs || [];
    const approvedCount = rawSigns.filter((one) => one.approved).length;
    const signedBy = new Set(rawSigns.map((one) => one.by));
    const waiters = pending && q && q.openedAt !== undefined && !q.blocked
      ? (q.who || []).filter((id) => !signedBy.has(id))
      : [];
    const waiting = waiters.length > 0;
    const waitKey = q && q.need > 1 ? 'waitSignersProgress' : 'waitSigners';
    return {
      waiting,
      waiters,
      approvedCount,
      need: q ? q.need : 0,
      single: waiting && q.need <= 1,
      multi: waiting && q.need > 1,
      text: waiting ? ui.t(waitKey, waiters.map((id) => nameOf(id)).join(listSep()), approvedCount, q.need) : '',
    };
  }

  function buildCard(m, c = cardOf(m)) {
    if (!c) return null;
    const permission = c.ask !== undefined;
    const key = cardKey(m.id, c.ask);
    const approval = isApprovalKind(c.kind);
    const pending = c.state === 'pending';
    const to = c.to || [];
    const owner = ownerId();
    /* A card of a conversation on another host is answered there. A permission asked for by a turn that runs here is not one. */
    const mine = pending && to.includes(owner) && (permission ? m.status === 'processing' : !ui.away(m.topicId ?? ''));
    const a = c.answer;
    const d = drafts[key] || { picked: [], text: '' };
    const picked = a ? a.picked || [] : d.picked;
    const title = cardTitle(m, c);
    const body = c.i18n ? ui.tText(c.i18n.body, c.body) : c.body;
    const options = c.i18n?.options
      ? (c.options || []).map((o) => ({ ...o, label: ui.tText(c.i18n.options[o.id], o.label) }))
      : (c.options || []);
    const hasOptions = approval && options.length > 0;
    const items = (c.items || []).filter((item) => item.option === undefined || item.option === picked[0]);
    const exec = c.outcome || (items.length === 1 ? items[0].result : null);
    const pic = (o) => {
      if (!o.image) return null;
      const src = ui.apiPath('/api/cards/:id/image/:optionId', { id: m.id, optionId: o.id });
      const name = o.image.split('/').pop();
      return [{ name, src, act: ui.key('pic'), args: { src, name } }];
    };
    const colon = colonSep();
    const list = listSep();
    const kinds = permission ? (c.data?.kinds || {}) : {};
    const option = permission && a ? options.find((o) => o.id === picked[0]) : null;
    const approvedOption = approval && a && options.find((o) => o.id === picked[0]);
    const decision = !a ? '' : approval ? (a.approved ? 'approved' : 'rejected')
      : kinds[option?.id]?.startsWith('allow') ? 'approved' : kinds[option?.id]?.startsWith('reject') ? 'rejected' : '';
    const responseText = permission || (approval && !hasOptions) ? '' : a?.text || '';
    const note = permission ? option?.label : responseText ? '' : a?.text;
    let said = '';
    if (a && a.via === 'quorum') {
      said = ui.t(a.approved ? 'quorumApproved' : 'quorumRejected');
    } else if (a && a.via === 'consent' && approval) {
      said = ui.t(a.approved ? 'consentApproved' : 'consentRejected', nameOf(a.by), a.relayedBy ? nameOf(a.relayedBy) : '')
        + (a.approved && approvedOption ? ' · ' + approvedOption.label : '');
    } else if (a && decision) {
      const decisionText = ui.t(decision === 'approved' ? 'approved' : 'rejected');
      said = nameOf(a.by, permission) + decisionText
        + (approvedOption ? ' · ' + approvedOption.label : '')
        + (a.remember && c.remember ? ' · ' + c.remember : '')
        + (note ? colon + note : '');
    } else if (a) {
      const labels = (a.picked || []).map((id) => {
        const label = options.find((x) => x.id === id)?.label ?? id;
        return ui.lang() === 'en' ? '"' + label + '"' : '「' + label + '」';
      }).join(list);
      said = nameOf(a.by, permission) + (labels ? ui.t('picked') + labels : ui.t('answered'))
        + (a.via === 'consent' ? ui.t('consentRelayed', a.relayedBy ? nameOf(a.relayedBy) : '') : '');
    }
    const canWrite = mine && (approval || c.other !== false);
    const q = c.quorum;
    const signs = (c.signs || []).map((one) => {
      const values = Object.entries(one.values || {}).map((pair) => pair.join('=')).join(list);
      return {
        key: m.id + ':sign:' + one.by,
        text: nameOf(one.by) + ui.t(one.approved ? 'signYes' : 'signNo') + colon + one.text + (values ? ' (' + values + ')' : ''),
        tone: one.approved ? 'ok' : 'danger',
      };
    });
    const qw = cardQuorum(c);
    const quorumWaiting = qw.waiting;
    const quorumNote = !q || quorumWaiting ? '' : ui.t('quorum', qw.approvedCount, q.need)
      + (pending && q.blocked ? colon + q.blocked : '');
    const live = approval && isLive(c) ? c.live : null;
    const liveView = live ? ui.resultView(live.render) : null;
    const liveHere = !!liveView && (!liveView.localPage || ui.isLocalConsole());
    const liveNote = live ? [typeof live.data?.note === 'string' ? live.data.note : '', liveView && !liveHere ? ui.t('liveLocalOnly') : '']
      .filter(Boolean).join(' · ') || ui.t('liveRunning') : '';
    return {
      mid: m.id,
      key,
      ask: c.ask,
      kind: c.kind,
      rev: c.rev,
      title,
      body: ui.markdown(body),
      pending,
      mine,
      busy: !!busy[key],
      multi: !!c.multi,
      cur: picked[0] || '',
      group: 'card-' + m.id,
      options: options.map((o) => {
        const on = picked.indexOf(o.id) >= 0;
        return {
          id: o.id,
          label: o.label,
          primary: permission && kinds[o.id]?.startsWith('allow'),
          one: [{ v: o.id, label: o.label, on }],
          detail: ui.markdown(o.detail),
          pic: pic(o),
        };
      }),
      items: items.map((it, i) => ({
        key: m.id + ':' + it.id,
        n: i + 1,
        title: !it.title ? '' : items.length === 1 ? it.title : (i + 1) + '. ' + it.title,
        detail: ui.markdown(it.detail),
        fields: (it.fields || []).map((field) => ({ label: field.label, value: field.value, warn: field.tone === 'warn' }))
          .concat(!pending && it.inputs ? it.inputs.map((field) => ({
            label: field.label,
            value: ui.t(a?.filled?.[it.id]?.includes(field.path) ? 'inputFilled' : 'inputEmpty'),
          })) : []),
        form: mine && it.inputs?.length ? ui.config.model(cardForm(m.id, c.rev, it)) : null,
        code: it.code ? {
          ...it.code,
          key: 'card-code:' + [key, it.id].map(encodeURIComponent).join(':').replaceAll('.', '%2E'),
        } : null,
      })),
      results: items.length > 1 && items.some((it) => it.result) ? items.flatMap((it, i) => {
        const r = it.result;
        return r || (hasOptions && c.outcome) ? [{
          key: m.id + ':res:' + it.id,
          text: (i + 1) + '. ' + it.title + ' — ' + ui.t(!r ? 'notRun' : r.ok ? 'ok' : 'fail') + (r?.text ? colon + r.text : ''),
          tone: !r ? 'info' : r.ok ? 'ok' : 'danger',
        }] : [];
      }) : [],
      canWrite,
      text: d.text,
      responseText,
      inputId: 'hl-card-' + m.id,
      ph: approval ? ui.t('phApproval') : (c.options || []).length ? ui.t('phChoice') : ui.t('phReply'),
      canSend: mine && !approval && !permission,
      permission: mine && permission,
      approve: quorumWaiting ? ui.t('directApprove') : c.approve || ui.t('approve'),
      reject: quorumWaiting ? ui.t('directReject') : c.reject || ui.t('reject'),
      approvePrimary: !quorumWaiting,
      remember: approval && !hasOptions ? c.remember || '' : '',
      approval: mine && approval,
      approveDisabled: !!busy[key] || (hasOptions && !picked.length),
      waiting: pending && !mine && !quorumWaiting
        ? ui.t('waiting', to.map((id) => nameOf(id)).join(list))
        : '',
      status: a ? decision || 'closed' : c.state === 'closed' ? 'withdrawn' : '',
      said: a ? said : c.state === 'closed' ? ui.t('closedNoAnswer') + (c.note ? colon + c.note : '') : '',
      signs,
      quorumNote,
      quorumWaitSingle: qw.single,
      quorumWaitMulti: qw.multi,
      quorumWaiters: qw.waiters,
      quorumSigned: qw.approvedCount,
      quorumNeed: qw.need,
      quorumWaitText: qw.text,
      outcome: exec ? ui.t(exec.unconfirmed ? 'execUnconfirmed' : exec.ok ? 'execOk' : 'execFail') + (exec.text ? colon + exec.text : '') : '',
      outcomeTone: exec ? (exec.unconfirmed ? 'warn' : exec.ok ? 'ok' : 'danger') : '',
      live: !!live,
      liveNote,
      liveCanOpen: liveHere,
      liveIcon: liveView?.icon || '',
    };
  }

  function openLive(m, c) {
    return ui.openResult(c.live.render, c.live.data, c.live.data?.title || cardTitle(m, c));
  }

  /*
   * Seen from any path a card comes by (the owner's cards, a message change): open it once if this page's approval
   * was taken. The running step can come before the answer's reply; it waits for it, as follow does.
   */
  function checkLive(m, c) {
    const entry = autoOpen[m.id];
    if (!entry || !c || c.ask !== undefined) return;
    if (c.state === 'closed' || c.outcome || c.answer?.approved === false) { delete autoOpen[m.id]; return; }
    if (!isLive(c)) return;
    if (!entry.accepted) { entry.seen = [m, c]; return; }
    delete autoOpen[m.id];
    if (entry.at === location.hash && ui.isLocalConsole() && !ui.dialogState()) openLive(m, c);
  }

  function liveCardPart(msg, ask) {
    if (!msg?.parts) return null;
    if (ask === undefined) return cardOf(msg);
    return msg.parts.findLast((p) => p.type === 'card' && p.ask === ask) || null;
  }

  function isStaleCard(m, c) {
    const key = cardKey(m.id, c.ask);
    const seenRev = maxRev.get(key);
    if (seenRev !== undefined && seenRev > c.rev) return true;
    const existing = ui.topicMessage(m.id);
    const existingCard = liveCardPart(existing, c.ask);
    if (existingCard) {
      if (existingCard.rev > c.rev) return true;
      if (existingCard.rev === c.rev && existingCard.state !== 'pending' && c.state === 'pending') return true;
    }
    return false;
  }

  function setPendingCards(list) {
    const incoming = [];
    for (const m of list || []) {
      if (!m || ui.isMessageDeleted(m.id)) continue;
      const c = cardOf(m);
      if (!waitsForOwner(c) || isStaleCard(m, c)) continue;
      incoming.push(m);
    }
    const incomingKeys = new Set(incoming.map((m) => cardKey(m.id, cardOf(m)?.ask)));
    for (const old of pendingCards) {
      const c = cardOf(old);
      const key = cardKey(old.id, c?.ask);
      if (!incomingKeys.has(key)) {
        delete drafts[key];
        delete busy[key];
      }
      if (c?.items?.some((item) => item.inputs?.length) && !incoming.some((m) => m.id === old.id && cardOf(m)?.rev === c.rev)) {
        ui.config.resetPrefix('card-input:' + old.id + ':');
      }
    }
    const changed = JSON.stringify(pendingCards) !== JSON.stringify(incoming);
    const affected = changed ? pendingCards.concat(incoming) : [];
    pendingCards = incoming;
    for (const m of pendingCards) {
      const c = cardOf(m);
      if (c) maxRev.set(cardKey(m.id, c.ask), Math.max(maxRev.get(cardKey(m.id, c.ask)) ?? -1, c.rev));
      checkLive(m, c);
    }
    if (changed) {
      const touched = new Set();
      for (const m of affected) {
        if (!m?.topicId || touched.has(m.id)) continue;
        touched.add(m.id);
        ui.touchMessage(m.topicId, m.id, false);
      }
      cardsSource?.touch({ attention: true });
      ui.drawSoon([]);
    }
  }

  function hydratePendingCards(list) {
    let changed = false;
    for (const m of list || []) {
      if (!m || ui.isMessageDeleted(m.id)) continue;
      const c = cardOf(m);
      if (!waitsForOwner(c) || isStaleCard(m, c)) continue;
      const key = cardKey(m.id, c.ask);
      const current = pendingCards.find((one) => cardKey(one.id, cardOf(one)?.ask) === key);
      if (current && cardOf(current)?.rev >= c.rev) continue;
      maxRev.set(key, Math.max(maxRev.get(key) ?? -1, c.rev));
      projectCard(m, c);
      checkLive(m, c);
      changed = true;
    }
    if (changed) {
      cardsSource?.touch({ attention: true });
      ui.drawSoon([]);
    }
  }

  function projectCard(m, c) {
    const key = cardKey(m.id, c.ask);
    const previous = pendingCards.find((one) => one.id === m.id);
    if (c.items?.some((item) => item.inputs?.length) && (c.state !== 'pending' || (previous && cardOf(previous)?.rev !== c.rev))) {
      ui.config.resetPrefix('card-input:' + m.id + ':');
    }
    pendingCards = pendingCards.filter((x) => cardKey(x.id, cardOf(x)?.ask) !== key);
    const owner = ownerId();
    /* One of a conversation on another host is answered there, so it does not wait here. */
    const waitingForOwner = (c.to || []).includes(owner) && (c.ask !== undefined || (m.to || []).includes(owner) && !ui.away(m.topicId ?? ''));
    if (c.state === 'pending' && waitingForOwner) {
      pendingCards.push({ ...m, to: c.to || [], parts: [c] });
      pendingCards.sort((a, b) => a.createdAt - b.createdAt);
    } else {
      delete drafts[key];
      delete busy[key];
    }
    if (m.topicId) ui.touchMessage(m.topicId, m.id, false);
  }

  /* Both the POST and the final update must arrive on this page. Either can arrive first. */
  function checkFollow(mid, outcome) {
    const entry = follow[mid];
    if (!entry) return;
    if (outcome) entry.outcome = outcome;
    if (!entry.accepted || !entry.outcome) return;
    delete follow[mid];
    if (entry.outcome.ok && entry.at === location.hash) ui.go(entry.open);
  }

  function putCard(m, updateTopic = false) {
    if (!m || ui.isMessageDeleted(m.id)) return false;
    if (m.status === 'processing' || m.seq === null) {
      const asks = new Map((m.parts || []).filter((p) => p.type === 'card' && p.ask !== undefined).map((p) => [p.ask, p]));
      if (!asks.size) return false;
      asks.forEach((ask) => {
        const key = cardKey(m.id, ask.ask);
        const seen = maxRev.get(key);
        if (seen !== undefined && seen > ask.rev) return;
        maxRev.set(key, ask.rev);
        projectCard(m, ask);
      });
      cardsSource?.touch({ attention: true });
      ui.drawSoon([]);
      return true;
    }
    const c = cardOf(m);
    if (!c || c.ask !== undefined) return false;
    const key = cardKey(m.id);
    const existing = ui.topicMessage(m.id);
    const existingRev = existing ? cardOf(existing)?.rev : undefined;
    const seenRev = maxRev.get(key);
    if ((existingRev !== undefined && existingRev > c.rev) || (seenRev !== undefined && seenRev > c.rev)) return false;
    maxRev.set(key, c.rev);
    if (updateTopic) {
      ui.updateTopicMessage(m, (was, next) => !(cardOf(was)?.rev > cardOf(next)?.rev));
    }
    projectCard(m, c);
    checkFollow(m.id, c.outcome);
    checkLive(m, c);
    cardsSource?.touch({ attention: true });
    ui.drawSoon([]);
    return true;
  }

  function answerCard(mid, c, answer) {
    if (!c) return;
    const key = cardKey(mid, c.ask);
    if (busy[key]) return;
    const open = answer.approved && c.options?.find((o) => o.id === answer.picked?.[0])?.open;
    if (open) follow[mid] = { open, at: location.hash };
    if (answer.approved && c.ask === undefined && ui.isLocalConsole()) autoOpen[mid] = { at: location.hash };
    const topicId = findMsg(mid)?.topicId || ui.topic()?.id || '';
    busy[key] = true;
    if (topicId) ui.touchMessage(topicId, mid, false);
    cardsSource?.touch({ attention: false });
    ui.render([]);
    return ui.request('POST', ui.apiPath('/api/cards/:id/answer', { id: mid }), Object.assign({ rev: c.rev, ask: c.ask }, answer)).then((now) => {
      const entry = follow[mid];
      if (entry) entry.accepted = true;
      const running = autoOpen[mid];
      if (running) running.accepted = true;
      if (c.ask === undefined) putCard(now, true);
      if (running?.seen) checkLive(...running.seen);
      checkFollow(mid);
      cardsSource?.touch({ attention: false });
      ui.render([]);
    }, (error) => {
      delete follow[mid];
      delete autoOpen[mid];
      delete busy[key];
      if (topicId) ui.touchMessage(topicId, mid, false);
      cardsSource?.touch({ attention: false });
      ui.fail(error);
      ui.render([]);
    });
  }

  function removeMessage(mid) {
    if (!mid) return;
    let changed = false;
    const beforeLen = pendingCards.length;
    pendingCards = pendingCards.filter((m) => m.id !== mid);
    if (pendingCards.length !== beforeLen) changed = true;
    const prefix = mid + ':';
    for (const k of Object.keys(drafts)) {
      if (k === mid || k.startsWith(prefix)) { delete drafts[k]; changed = true; }
    }
    for (const k of Object.keys(busy)) {
      if (k === mid || k.startsWith(prefix)) { delete busy[k]; changed = true; }
    }
    if (follow[mid]) delete follow[mid];
    delete autoOpen[mid];
    for (const k of Array.from(maxRev.keys())) {
      if (k === mid || k.startsWith(prefix)) maxRev.delete(k);
    }
    ui.config.resetPrefix('card-input:' + mid + ':');
    if (changed) {
      cardsSource?.touch({ attention: true });
      ui.drawSoon([]);
    }
  }

  cardsSource = ui.registerInboxSource({
    id: 'cards',
    title: function () { return ui.t('inboxTitle'); },
    order: 10,
    attention: true,
    project(x) {
      return {
        key: x.key, who: x.who, icon: x.who ? '' : x.icon,
        title: x.title, sub: [x.sub, ui.topicTitle(x.topicId), x.createdAt ? ui.formatHm(Number(x.createdAt)) : ''].filter(Boolean).join(' · '),
        card: x.card, topicId: x.topicId, go: x.go, goLabel: x.goLabel, deleteMid: x.deleteMid,
      };
    },
    items() {
      const out = [];
      for (const m of pendingCards) {
        const c = cardOf(m);
        if (!c) continue;
        const ck = cardKey(m.id, c.ask);
        const model = buildCard(m, c);
        const sender = m.from?.kind === 'member' ? ui.member(m.from.id) : null;
        const whoName = m.from?.kind === 'member'
          ? (ui.identity(m.from.id)?.name || m.from.id)
          : m.from?.kind === 'system' ? ui.tc('hl.common.system') : (m.from?.id || '');
        const approval = isApprovalKind(c.kind);
        const inboxWaiting = model.live ? model.liveNote : c.ask !== undefined
          ? ui.t('waitConfirm')
          : model.quorumWaitText || ui.t(approval ? 'waitApprove' : 'waitPick');
        const newsWaiting = model.live ? model.liveNote
          : model.quorumWaitText || ui.t(c.ask !== undefined ? 'newsAskPerm' : approval ? 'newsAskApprove' : 'newsAskChoice');
        const memberWaiting = c.ask !== undefined && m.from?.kind === 'member'
          ? { memberId: m.from.id, text: ui.t('waitingConfirm', c.title) }
          : null;
        out.push({
          key: 'c:' + ck,
          id: m.id,
          topicId: m.topicId,
          messageId: m.id,
          from: m.from,
          createdAt: m.createdAt,
          go: ui.topicAddress(m.topicId, m.id),
          goLabel: ui.t('goCard'),
          deleteMid: c.ask === undefined ? m.id : '',
          tone: 'warn',
          who: sender ? sender.id : '',
          icon: sender ? '' : 'info',
          title: (sender ? sender.name : (m.from?.id || '')) + ' · ' + plain(model.title, 48),
          sub: inboxWaiting,
          newsLabel: whoName + ' ' + newsWaiting,
          newsBody: model.title,
          card: model,
          memberWaiting,
          sig: [ui.lang(), m, drafts[ck], !!busy[ck]],
        });
      }
      return out;
    },
  });

  ui.registerMessagePart('card', {
    primary(message, part) {
      return part.ask === undefined ? buildCard(message, part) : null;
    },
    inline(message, part) {
      return part.ask !== undefined && part.answer?.by !== 'auto' ? buildCard(message, part) : null;
    },
    trajectory(message, part, key) {
      if (part.ask === undefined) return null;
      const c = buildCard(message, part);
      const detail = c.items[0];
      const colon = ui.tc('hl.common.colon');
      const facts = (detail?.fields || []).map((field) => field.label + colon + field.value);
      const text = [c.title, ...facts, detail?.code?.text, c.said].filter(Boolean).join('\n');
      return {
        key,
        kind: 'permission',
        icon: 'lock',
        title: ui.t('permConfirm'),
        sub: ui.line(c.title, 110),
        state: ui.t(c.pending ? 'permWaiting' : part.state === 'closed' ? 'closedNoAnswer' : 'permAnswered'),
        text,
      };
    },
    needsOwner(message, part) {
      return waitsForOwner(part) && (part.to || []).includes(ownerId()) && (part.ask !== undefined || (message.to || []).includes(ownerId()));
    },
    deleteWarning(_message, part) {
      if (part.ask !== undefined) return '';
      return part.state === 'pending' ? ui.t('delPendingCard') : isLive(part) ? ui.t('delLiveCard') : '';
    },
    searchText(part) {
      const out = [];
      if (part.title) out.push(part.title);
      if (part.body) out.push(part.body);
      for (const option of part.options || []) {
        if (option.label) out.push(option.label);
        if (option.detail) out.push(option.detail);
      }
      return out;
    },
    acceptUpdate(was, next) {
      const oldCard = cardOf(was);
      const newCard = cardOf(next);
      if (oldCard && newCard && oldCard.ask === undefined && newCard.ask === undefined && oldCard.rev > newCard.rev) return false;
      return true;
    },
    findMessage(mid) {
      return pendingCards.find((m) => m.id === mid) || null;
    },
  });

  function readCardText(card, triggerEl, choice) {
    if (triggerEl && triggerEl.tagName === 'TEXTAREA') return String(triggerEl.value || '').trim();
    const local = triggerEl?.closest?.('.vw-card, .box')?.querySelector?.('textarea');
    if (local) return String(local.value || '').trim();
    if (choice.touched) return String(choice.text || '').trim();
    const el = typeof document !== 'undefined' ? document.getElementById('hl-card-' + card) : null;
    return String(el?.value || choice.text || '').trim();
  }

  function mirrorCardText(card, value, sourceEl) {
    if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return;
    const escapedCard = card.replace(/["\\]/g, '\\$&');
    const sel = 'textarea[data-input="' + ui.key('type') + '"][data-card="' + escapedCard + '"]';
    for (const ta of document.querySelectorAll(sel)) {
      if (ta !== sourceEl && ta.value !== value) ta.value = value;
    }
  }

  /* Hydrate once only when hot-reloaded or enabled after the SSE stream is already open. */
  if (ui.eventsConnected()) {
    ui.request('GET', '/api/cards').then((list) => {
      if (!hydrated && !ui.signal.aborted) hydratePendingCards(list);
    }, () => {});
  }

  return {
    actions: {
      pick({ card, v }) {
        const msg = findMsg(card);
        const source = cardOf(msg);
        if (!source || source.state !== 'pending') return;
        const choice = draftOf(card);
        const selected = choice.picked.includes(v);
        if (source.multi) {
          choice.picked = selected ? choice.picked.filter((id) => id !== v) : [...choice.picked, v];
        } else {
          choice.picked = selected ? [] : [v];
        }
        if (msg?.topicId) ui.touchMessage(msg.topicId, card, false);
        cardsSource?.touch({ attention: false });
        ui.render([]);
      },
      send({ card }, triggerEl) {
        const source = cardOf(findMsg(card));
        if (!source || isApprovalKind(source.kind)) return;
        const choice = draftOf(card);
        const text = readCardText(card, triggerEl, choice);
        if (!choice.picked.length && !text) {
          ui.toast(ui.t('emptyAnswer'));
          return;
        }
        return answerCard(card, source, { picked: choice.picked, ...(text ? { text } : {}) });
      },
      approve({ card, yes, remember, rev }, triggerEl) {
        const choice = draftOf(card);
        const text = readCardText(card, triggerEl, choice);
        const source = cardOf(findMsg(card));
        const approved = yes === true || yes === 'true';
        const picked = approved && source?.options ? choice.picked : undefined;
        const always = approved && (remember === true || remember === 'true');
        if (!source || (rev !== undefined && source.rev !== Number(rev))) {
          ui.toast(ui.t('changed'));
          return;
        }
        const inputs = {};
        if (approved) {
          try {
            for (const item of source.items || []) {
              if (!item.inputs?.length || item.option !== picked?.[0]) continue;
              const fields = ui.config.values(cardForm(card, source.rev, item));
              const values = {};
              item.inputs.forEach((field, index) => {
                const raw = fields[String(index)];
                const value = field.format === 'key-value-lines'
                  ? Object.entries(raw || {}).map(([k, v]) => k + '=' + v).join('\n')
                  : raw;
                if (value?.trim()) values[field.path] = value;
                else if (field.required) throw new Error(ui.t('inputRequired', field.label));
              });
              inputs[item.id] = values;
            }
          } catch (error) {
            ui.fail(error);
            return;
          }
        }
        return answerCard(card, source, {
          approved,
          ...(Object.keys(inputs).length ? { inputs } : {}),
          ...(always ? { remember: true } : {}),
          ...(picked ? { picked } : {}),
          ...(text ? { text } : {}),
        });
      },
      permission(d) {
        return answerCard(d.card, d, { picked: [d.option] });
      },
      openLive({ card }) {
        const m = findMsg(card);
        const c = cardOf(m);
        if (isLive(c)) openLive(m, c);
      },
      pic(d) {
        ui.dialog({
          kind: 'hlMedia',
          args: { name: d.name, media: { id: 'card:' + d.src, kind: 'image', src: d.src, label: d.name, marks: [], zoom: true } },
        });
      },
    },
    inputs: {
      type(e) {
        const target = e?.target;
        const card = ui.actionArgs(target).card;
        if (!card) return;
        const value = target.value;
        const choice = draftOf(card);
        choice.text = value;
        choice.touched = true;
        mirrorCardText(card, value, target);
        const topicId = findMsg(card)?.topicId || ui.topic()?.id || '';
        if (topicId) ui.touchMessage(topicId, card, false);
      },
    },
    events: {
      open() {
        hydrated = false;
        maxRev.clear();
      },
      cards(change) {
        if (change?.op !== 'replace') return;
        hydrated = true;
        setPendingCards(change.items);
      },
      'message.appended'(d) {
        if (d?.message) putCard(d.message);
      },
      'message.changed'(d) {
        if (d?.message) putCard(d.message);
      },
      'message.deleted'(d) {
        if (d?.id) removeMessage(d.id);
      },
      topics(change) {
        const gone = new Set(change?.op === 'remove' ? change.ids : []);
        if (!gone.size) return;
        const removed = pendingCards.filter((m) => gone.has(m.topicId));
        if (!removed.length) return;
        for (const m of removed) removeMessage(m.id);
      },
    },
    dispose() {
      for (const m of pendingCards) ui.config.resetPrefix('card-input:' + m.id + ':');
      pendingCards = [];
      maxRev.clear();
      for (const k of Object.keys(drafts)) delete drafts[k];
      for (const k of Object.keys(busy)) delete busy[k];
      for (const k of Object.keys(follow)) delete follow[k];
      for (const k of Object.keys(autoOpen)) delete autoOpen[k];
    },
  };
}
