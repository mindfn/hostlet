/* The conversation stream: floors, folding and the stream plan. */
'use strict';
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
function hlFloorTailIndices(replies, t, manual) {
  const keep = new Set();
  let left = hlFloorTail();
  for (let i = replies.length - 1; i >= 0 && left > 0; i--) {
    if (replies[i].turn) continue;
    if (!manual && t && hlFloorFresh(t, replies[i])) continue;
    keep.add(i);
    left--;
  }
  return keep;
}
function hlFloorNeedsOwner(t, x) { return hlDeliveryOf(t, x.m).needsOwner; }
/* A receipt brought back from a child topic is the visible result of that handoff. Keep it with
   the floor even when the surrounding replies are folded, so returning work cannot disappear. */
function hlFloorIsIncomingReceipt(t, x) {
  return !!x.m.parts?.some(function (part) {
    return part.type === 'reference' && part.dir === 'in'
      && typeof part.address === 'string' && !part.address.startsWith('chat-' + t.id + '/');
  });
}
function hlFloorMustShow(t, x, liveTriggers) {
  return !!x.turn || hlFloorNeedsOwner(t, x) || hlFloorIsIncomingReceipt(t, x) || !!(liveTriggers && liveTriggers.has(x.m.id));
}
function hlFloorCanFold(t, replies) {
  const tail = hlFloorTailIndices(replies, t, true), triggers = hlFloorLiveTriggers(replies);
  for (let i = 0; i < replies.length; i++) {
    if (!tail.has(i) && !hlFloorMustShow(t, replies[i], triggers)) return true;
  }
  return false;
}
/* Folded unless the person opened it, or closed it themselves; by default only what was already long on opening. */
function hlFloorFolded(t, mid, replies) {
  if (t.openFloors.has(mid)) return false;
  if (t.closedFloors?.has(mid)) return hlFloorCanFold(t, replies);
  return hlFloorCanFold(t, replies)
    && replies.filter(function (x) { return !hlFloorFresh(t, x); }).length >= hlFloorFoldAt()
    && hlFloorBaseKeepSet(t, mid, replies).size < replies.length;
}
function hlFloorBaseKeepSet(t, mid, replies) {
  const manual = !!t.closedFloors?.has(mid);
  const keep = hlFloorTailIndices(replies, t, manual);
  const triggers = hlFloorLiveTriggers(replies);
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
/* How many replies a floor has: those here, and the earlier ones the host counted on a page's first row (floorEarlier)
   without sending them. A head pinned to the page is not one of them, and overlapping jumps are counted once. The
   floor head and the composer pill both say this. Only the floors view's pages carry floorEarlier. */
function hlFloorReplyCount(head, replies) {
  let prior = 0, missing = 0;
  const gaps = new Map();
  for (const r of replies) {
    if (r.seq == null) continue;
    const pinned = head && head.seq < r.seq ? 1 : 0;
    const gap = (r.floorEarlier || 0) - pinned - prior;
    if (gap > 0) {
      gaps.set(r.id, gap);
      missing += gap;
      prior += gap;
    }
    prior++;
  }
  return { count: replies.length + missing, gaps: gaps };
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
    return { view: mode, topic: t, all: all, live: live, archived: archived, canCompose: canCompose, byId: byId, savedById: savedById, working: working, entries: entries, byMid: byMid, keys: keys };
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
    const counted = hlFloorReplyCount(x.inFloor ? null : x.m, replies.map(function (r) { return r.m; }));
    const gaps = counted.gaps, count = tc('hl.chat.replyCount', counted.count);
    const headOpen = open || hlFloorHasExtraReveal(t, mid, replies);
    if (x.inFloor) {
      entry.floorSummary = {
        text: tc('hl.chat.deletedFloor'),
        toggle: long && !filtering ? { act: 'hlFloorToggle', args: { mid: mid }, open: headOpen,
          text: tc(headOpen ? 'hl.chat.floorCollapse' : 'hl.chat.floorExpand', count) } : null
      };
    } else {
      // Each reply for the person carries its own mark; only a floor long enough to fold also points to the first one from its head.
      const alert = long && replies.some(function (reply) { return hlFloorNeedsOwner(t, reply); });
      if (long) entry.floor = { label: tc(headOpen ? 'hl.chat.floorCollapse' : 'hl.chat.floorExpand', count), open: headOpen, toggle: !filtering, alert: alert };
    }
    for (const replyEntry of hlFloorPlanEntries(t, mid, replies, filtering, open)) {
      const gap = gaps.get(replyEntry.mid);
      if (gap && open && !filtering) pushEntry({ kind: 'earlier', mid: 'floor:earlier:' + replyEntry.mid,
        floorMid: mid, anchor: replyEntry.mid, before: replyEntry.x.m.seq, count: gap });
      pushEntry(replyEntry);
    }
  }
  return { view: mode, topic: t, all: all, live: live, archived: archived, canCompose: canCompose, byId: byId, savedById: savedById, working: working, entries: entries, byMid: byMid, keys: keys };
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
  // The same mark in both views: a message that waits for the person says so on its own row.
  if (!entry.x.turn && hlFloorNeedsOwner(plan.topic, entry.x)) item.needsYou = true;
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
function hlLivePartFp(p) {
  if (!p || typeof p !== 'object') return String(p ?? '');
  return hlObjId(p) + ':' + p.type + ':' + (p.text?.length || 0) + ':' + (p.status || '') + ':' + (p.rev || '') + ':' + (p.state || '');
}
function hlLiveMsgFp(m) {
  return Object.keys(m).sort().map(function (k) {
    const v = m[k];
    if (k === 'parts') return k + '=' + (Array.isArray(v) ? v.map(hlLivePartFp).join(';') : '');
    if (k === 'from') return k + '=' + (v ? (v.kind || '') + ':' + (v.id || '') : '');
    if (v && typeof v === 'object') return k + '=' + hlObjId(v);
    return k + '=' + (v ?? '');
  }).join('|');
}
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
  const retrySig = x.retried ? [t.expandedRetries.has(m.id), hlObjId(retryRead), !!retryRead?.failed].join('|') : '';
  const floorSig = entry.floor ? [entry.floor.open, entry.floor.toggle, entry.floor.alert, entry.floor.label].join('|') : '';
  const viaThread = entry.viaReader ? plan.byId.get(entry.viaReader.m.thread) : null;
  const viaSig = entry.viaReader ? [
    entry.viaReader.turn ? hlObjId(entry.viaReader.turn) : hlObjId(entry.viaReader.m),
    !!entry.viaReader.turn,
    entry.viaReader.m.thread || '',
    viaThread ? (viaThread.turn ? hlObjId(viaThread.turn) : hlObjId(viaThread.m)) : 0,
  ].join('|') : '';
  const liveSig = live ? [
    hlObjId(live), live.model || '', live.priorParts || 0, (live.read || []).join(','),
    (live.parts || []).map(hlLivePartFp).join(';'),
    hlLiveMsgFp(m),
  ].join('|') : '';
  return [
    t.id, plan.archived, plan.canCompose, S.lang, HL_MEMBERS_VER, HL_OWNER_VER,
    live ? hlObjId(plan.savedById.get(m.id)) : hlObjId(m), m.status || '', m.turnId || '', !!m.replyToDeleted, !!m.threadDeleted,
    typeof hlMsgPluginVer === 'function' ? hlMsgPluginVer(t.id, m.id) : 0,
    m.content?.length || 0, m.parts?.length || 0, m.note || '', m.terminal?.status || '', m.terminal?.reason || '',
    typeof hlMsgVisibilityTag === 'function' ? hlMsgVisibilityTag(m, t.id) : (Array.isArray(m.visibility) ? 'v:' + m.visibility.join(',') : (m.visibility || '')),
    m.model || '', m.modelMismatch || '',
    hlObjId(turn), turn?.endedAt || 0, turn?.model || '', turn?.modelMismatch || '', turn?.usage?.outputTokens || 0,
    !!x.inFloor, !!x.adjacent, !!x.retried, hlObjId(queued), waitingOnMid,
    waitingFor, hlObjId(m.readBy), active ? Array.from(active).join() : '', hlObjId(qMsg), qMsg?.content?.length || 0, recvSig, retrySig, floorSig, viaSig, liveSig, !!entry.head,
    !!t.selection, t.selection?.ids.has(m.id), hlObjId(hlTopicOps(hlTopic(t.id)))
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
  for (const u of (t.unread || []).concat(t.stalled || [])) {
    const prev = unreadByMid.get(u.messageId);
    const tok = u.memberId + ':' + (u.state || (u.deferred ? 1 : 0)) + ':' + (u.replyId || '');
    unreadByMid.set(u.messageId, prev ? prev + ',' + tok : tok);
  }
  const liveByTurnId = new Map();
  for (const lt of plan.live) if (lt.messageId) liveByTurnId.set(lt.turnId, lt.messageId);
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
  const fresh = typeof UNITS_VERIFYING !== 'undefined' && UNITS_VERIFYING;
  const plan = hlStreamPlanCurrent(t, fresh);
  const entry = plan.byMid.get(mid);
  return entry ? hlStreamBuildEntry(plan, entry) : null;
}
let HL_STREAM_STRUCT_SIG = null, HL_HEAD_SIG = null, HL_CHAT_VIEW_SIG = null, HL_UNREAD_SIG = null, HL_COMPOSER_SIG = null, HL_COMPOSER_TEXT_SIG = null;
const HL_LIVE_TURNS = new Map(), HL_LIVE_MEMBERS = new Set();
function hlLiveRunnerSig(t) {
  const live = t && t.live;
  if (!live) return '';
  const keys = Object.keys(live);
  if (!keys.length) return '';
  keys.sort(function (a, b) { return (live[a].startedAt - live[b].startedAt) || (a < b ? -1 : a > b ? 1 : 0); });
  return keys.map(function (k) {
    const turn = live[k], parts = turn.parts || [];
    let tool = '';
    for (let i = parts.length - 1; i >= 0; i--) {
      if (parts[i].type === 'tool' && parts[i].status === 'running') { tool = 'T:' + parts[i].name; break; }
    }
    const last = parts[parts.length - 1];
    const kind = tool || (last && last.type === 'thinking' ? 'H' : 'R');
    return k + '|' + turn.memberId + '|' + kind;
  }).join(';');
}
function hlChatMetaSync(t) {
  const id = t ? t.id : '';
  const view = t ? (t.chatView || 'floors') : '';
  const msgLen = t?.messages?.length || 0;
  const hasSelectable = !!(t?.messages?.some(function (m) { return typeof hlSelectableMessage === 'function' ? hlSelectableMessage(t, m) : m.seq != null && m.status !== 'processing' && !t.live?.[m.id]; }));
  const hasChildren = id && typeof hlNavChild === 'function' && hlNavChild(id) ? 1 : 0;
  const headSig = id + '\0' + view + '\0' + (t?.selection ? 1 : 0) + '\0' + (hasSelectable ? 1 : 0) + '\0' + hasChildren;
  if (headSig !== HL_HEAD_SIG) { HL_HEAD_SIG = headSig; HL_CHAT.touch('head'); }
  const viewSig = id + '\0' + view;
  if (viewSig !== HL_CHAT_VIEW_SIG) { HL_CHAT_VIEW_SIG = viewSig; HL_CHAT.touch('chatView'); }
  const unread = t?.unread;
  const unreadSig = id + '\0' + (unread?.length ? unread.map(function (u) { return u.messageId + ':' + u.memberId + ':' + (u.deferred ? 1 : 0); }).join(',') : '');
  if (unreadSig !== HL_UNREAD_SIG) { HL_UNREAD_SIG = unreadSig; HL_CHAT.touch('unread'); }
  const nextTurns = new Map(), nextMembers = new Set();
  if (t?.live) {
    for (const [mid, turn] of Object.entries(t.live)) {
      nextTurns.set(mid, turn.memberId);
      if (turn.memberId) nextMembers.add(turn.memberId);
    }
  }
  let liveChanged = nextTurns.size !== HL_LIVE_TURNS.size;
  for (const [mid, mId] of nextTurns) {
    if (HL_LIVE_TURNS.get(mid) !== mId) { HL_LIVE.touch('t:' + mid); liveChanged = true; }
  }
  for (const [mid] of HL_LIVE_TURNS) {
    if (!nextTurns.has(mid)) { HL_LIVE.touch('t:' + mid); liveChanged = true; }
  }
  for (const mId of nextMembers) {
    if (!HL_LIVE_MEMBERS.has(mId)) HL_LIVE.touch('m:' + mId);
  }
  for (const mId of HL_LIVE_MEMBERS) {
    if (!nextMembers.has(mId)) HL_LIVE.touch('m:' + mId);
  }
  if (liveChanged) {
    HL_LIVE_TURNS.clear(); nextTurns.forEach(function (v, k) { HL_LIVE_TURNS.set(k, v); });
    HL_LIVE_MEMBERS.clear(); nextMembers.forEach(function (v) { HL_LIVE_MEMBERS.add(v); });
    HL_CHAT.touch('live');
  }
  const qid = HU.quote || '';
  const qMsg = t && qid ? (t.messages.find(function (m) { return m.id === qid; }) || t.draftTargets?.[qid]) : null;
  const quoteSig = qid ? (qMsg ? hlObjId(qMsg) + ':' + (qMsg.gist || qMsg.content || '') + ':' + (qMsg.from?.kind || '') + ':' + (qMsg.from?.id || '') : '0') : '';
  const floor = t && HU.floor?.thread && typeof hlComposerFloor === 'function' ? hlComposerFloor(t, HU.floor) : null;
  const floorSig = floor ? floor.thread + '|' + floor.count + '|' + floor.head : '';
  const attachSig = t?.attach?.length ? t.attach.map(function (a) { return (a.path || '') + ':' + (a.name || '') + ':' + (a.size || 0); }).join('\x1f') : '';
  const runnerSig = hlLiveRunnerSig(t);
  const routeHintSig = typeof hlComposerRoutingState === 'function' ? (hlComposerRoutingState(t, HU.floor, HU.quote)?.sig || '') : '';
  const compSig = id + '\0' + (t?.draft?.sending ? 1 : 0) + '\0' + (typeof hlTopicSending === 'function' && hlTopicSending(id) ? 1 : 0)
    + '\0' + attachSig + '\0' + quoteSig + '\0' + floorSig + '\0' + routeHintSig
    + '\0' + (String(t?.text || '').trim() ? 1 : 0) + '\0' + (msgLen > 0 ? 1 : 0) + '\0' + runnerSig;
  if (compSig !== HL_COMPOSER_SIG) { HL_COMPOSER_SIG = compSig; HL_CHAT.touch('composer'); }
  const textSig = id + '\0' + (t?.text || '');
  if (textSig !== HL_COMPOSER_TEXT_SIG) { HL_COMPOSER_TEXT_SIG = textSig; HL_CHAT.touch('composerText'); }
  const plan = HL_STREAM_USE_PLAN;
  const selCount = t?.selection ? (typeof hlSelectedMessages === 'function' ? hlSelectedMessages(t).length : t.selection.ids.size) : -1;
  const structSig = id + '\0' + (plan ? plan.keys.join('\0') : '') + '\0' + msgLen + '\0' + (t?.more ? 1 : 0) + '\0' + (t?.earlierLoading ? 1 : 0)
    + '\0' + selCount + '\0' + view;
  if (structSig !== HL_STREAM_STRUCT_SIG) { HL_STREAM_STRUCT_SIG = structSig; HL_CHAT.touch('stream'); }
}
beforeRender(function () {
  const t = typeof hlTopicRaw === 'function' ? hlTopicRaw() : HL.topic;
  if (HL_STREAM_FAST && !HL_STREAM_DIRTY && t && HL_STREAM_PLAN && HL_STREAM_PLAN.topic === t) {
    HL_STREAM_FAST = false;
    HL_STREAM_USE_PLAN = HL_STREAM_PLAN;
    hlChatMetaSync(t);
    return;
  }
  HL_STREAM_FAST = false;
  HL_STREAM_DIRTY = false;
  hlStreamSync(t);
  hlChatMetaSync(t);
});
onRender(function () { HL_STREAM_USE_PLAN = null; });
if (typeof ENGINE_PARTS !== 'undefined') {
  ENGINE_PARTS.streamIsMine = function (mid) {
    const t = typeof hlTopicRaw === 'function' ? hlTopicRaw() : HL.topic;
    if (!t || !mid) return false;
    const m = t.messages?.find(function (x) { return x.id === mid; });
    return !!(m && m.from?.kind === 'member' && m.from.id === HL.owner?.id);
  };
  ENGINE_PARTS.streamFloorOf = function (key) {
    const plan = HL_STREAM_USE_PLAN || HL_STREAM_PLAN;
    if (!plan || plan.view === 'timeline' || !key) return null;
    const entry = plan.byMid?.get(key);
    if (!entry) return null;
    return entry.floorMid || (entry.x?.inFloor ? entry.x.m.thread : entry.mid);
  };
}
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
    const page = await hlFetch('GET', webApiPath('/api/topics/:id/messages', { id: t.id }, { thread: d.anchor, before: d.before, limit: 20, summary: true }));
    if (HL.topic !== t || t.floorPaging !== pending || (t.chatView || 'floors') !== 'floors') return;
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
  return hlFetch('POST', webApiPath('/api/topics/:id/turns/:mid/retry', { id: t.id, mid: d.mid }), { turnId: d.turnId })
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
    expanded.add(d.mid);
  }
  hlStreamMarkDirty();
  render(true);
};
