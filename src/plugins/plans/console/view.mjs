// Pure dependency text operations are also used by the plans service.
/* A plan as a text names it, linked or not. The ID of one kept on another host is its address already. */
export function planAddress(id) { return (id.includes(':') ? '' : '#plans/') + id; }
const planNamed = (here) => {
  const there = '([a-z][a-z0-9]{0,15}:[a-z0-9]+/topic/\\w+/plans/plan_[a-z0-9]+)';
  return new RegExp(`\\[[^\\[\\]\\r\\n]+\\]\\((?:#plans/(plan_[a-z0-9]+)|${there})\\)|(?<![\\w/-])(?:${here}(plan_[a-z0-9]+)|${there})(?![\\w/-])`, 'g');
};
const planReference = planNamed('#plans/'), planMention = planNamed('(?:#plans/)?');
const planOf = (match) => match.slice(1).find(Boolean);

const idsIn = (text, pattern) => [...new Set([...text.matchAll(pattern)].map(planOf))];

export function planRefs(text) { return idsIn(text, planReference); }
export function planMentions(text) { return idsIn(text, planMention); }

export function withPrerequisites(text, ids) {
  const selected = new Set(ids), missing = new Set(ids);
  const lines = text.split(/(\r\n?|\n)/);
  let kept = '';
  for (let i = 0; i < lines.length; i += 2) {
    const line = lines[i];
    const edited = line.replace(planReference, function (match, ...groups) {
      const id = planOf([match, ...groups.slice(0, 4)]);
      if (!selected.has(id)) return '';
      missing.delete(id);
      return match;
    });
    if (line !== edited && !edited.trim()) continue;
    kept += edited + (lines[i + 1] ?? '');
  }
  return [kept.trim(), ...[...missing].map(planAddress)].filter(Boolean).join('\n');
}

export default function (ui) {
  const models = {}, actions = {}, inputs = {}, changes = {};
  const t = ui.t;
  /* What the topics have put off, on its own page or beside a conversation. */
  const HL_PLANS = { items: null, section: 'items', state: 'later', groupBy: 'status', lineage: false, seen: '', dirty: true, jump: null };
  const HL_PLAN_LIST = 'hl-plans';
  const HL_OVERVIEW_LIST = 'hl-sec-plans';
  const HL_OVERVIEW = { topicId: '', items: null, dirty: true, seq: 0, timer: null, inflight: null };
  /* What has been closed is not on the board: it is read a page at a time, under the filter in use, newest first.
     `opened` is one opened by its address that the pages read then did not hold: it stays on top of them. */
  const HL_CLOSED = { query: null, shown: null, items: [], opened: null, total: null, next: null, reading: null, stale: true, timer: null, detail: null };
  const HL_CLOSED_PAGE = 20;
  const HL_LINEAGE = { items: null, stale: true, reading: false };
  const HL_PLAN_ROW = ui.keyed('hlPlansRow');
  const HL_OVERVIEW_ROW = ui.keyed('hlPlansOverviewRow');
  const HL_PLAN_FULL = new Map();
  const HL_PLAN_FULL_REV = new Map();
  const HL_PLAN_FULL_INFLIGHT = new Map();
  const HL_PLAN_FULL_FAILED = new Map();
  const HL_PLAN_REV = new Map();
  let HL_PLAN_EPOCH = 0;
  const rowSigs = new WeakMap();
  const planMemberEnabled = function (id) { return id === 'owner' ? true : ui.member(id)?.enabled !== false; };
  function planRev(id) { return HL_PLAN_EPOCH + ':' + (HL_PLAN_REV.get(id) || 0); }
  function hlPlanFullFresh(id) {
    return HL_PLAN_FULL.has(id) && HL_PLAN_FULL_REV.get(id) === planRev(id);
  }
  function hlPlanResolved(p) { return p && p.summary && hlPlanFullFresh(p.id) ? HL_PLAN_FULL.get(p.id) : p; }
  function rowSigMap(store) {
    let map = rowSigs.get(store);
    if (!map) { map = new Map(); rowSigs.set(store, map); }
    return map;
  }
  function syncOneRow(store, p) {
    const val = hlPlanResolved(p);
    const sigs = rowSigMap(store);
    const sig = JSON.stringify(val);
    if (sigs.get(val.id) !== sig) {
      sigs.set(val.id, sig);
      store.set(val.id, val);
    }
  }
  function deleteRow(store, id) {
    rowSigMap(store).delete(id);
    store.delete(id);
  }
  function syncRows(store, items) {
    const seen = new Set();
    const sigs = rowSigMap(store);
    for (const p of (items || [])) {
      seen.add(p.id);
      syncOneRow(store, p);
    }
    for (const id of store.keys()) {
      if (!seen.has(id)) {
        sigs.delete(id);
        store.delete(id);
      }
    }
  }
  const HL_PLAN_STATE_KEYS = { later: 'stLater', doing: 'stDoing', done: 'stDone', dropped: 'stDropped' };
  const HL_PLAN_FILTER_KEYS = [['later', 'fltPlanned'], ['doing', 'fltDoing'], ['closed', 'fltClosed']];
  const HL_PLAN_STEP_KEYS = { noted: 'stepNoted', started: 'stepStarted', done: 'stepDone', dropped: 'stepDropped', reopened: 'stepReopened', suspended: 'stepSuspended', resumed: 'stepResumed', waiting: 'stepWaiting', continued: 'stepContinued', reminded: 'stepReminded', checked: 'stepChecked', acceptanceAsked: 'stepAcceptanceAsked', mentioned: 'stepMentioned', sourceCorrected: 'stepSourceCorrected' };
  /* The closed plans at hand in the order they are listed, less any that is open again. */
  function hlClosedPlans() {
    const listed = new Set((HL_PLANS.items || []).map(function (p) { return p.id; }));
    return (HL_CLOSED.opened ? [HL_CLOSED.opened] : []).concat(HL_CLOSED.items).filter(function (p) {
      return !listed.has(p.id) && listed.add(p.id);
    });
  }
  function syncBoardRows() { syncRows(HL_PLAN_ROW, (HL_PLANS.items || []).concat(hlClosedPlans())); }
  function hlBoardPlan(id) {
    const is = function (p) { return p.id === id; };
    return hlPlanResolved(HL_PLANS.items?.find(is) || hlClosedPlans().find(is));
  }
  /* The overview's own read is the fresher one while the whole list waits to be read again. */
  function hlPlan(id) {
    const board = hlBoardPlan(id), overview = HL_OVERVIEW.items?.find(function (p) { return p.id === id; });
    return hlPlansFresh() ? board || hlPlanResolved(overview) : hlPlanResolved(overview) || board;
  }
  function hlPlanTabOf(state) { return state === 'later' ? 'later' : state === 'doing' ? 'doing' : 'closed'; }
  function hlPlanHandler(p) {
    if (p.state !== 'doing') return '';
    if (p.waiting && p.waiting.check) return '';
    if (p.handler) return p.handler;
    if (p.waiting?.on === 'owner' && p.waiting.accept !== true) return p.assignee || '';
    return p.waiting?.on || p.assignee || '';
  }
  function hlPlanLaterBucket(p) {
    if (p.laterBucket) return p.laterBucket;
    if (p.ready || p.due) return 'ready';
    if (p.trigger || p.dependencies || p.when) return 'conditions';
    return 'parked';
  }
  function hlPlanDoingBucket(p) {
    if (hlPlanHandler(p) === 'owner') return 'owner';
    if (p.activity?.kind === 'blocked' || p.activity?.kind === 'stalled' || (p.escalation?.level >= 2)) return 'stuck';
    if (p.activity?.kind === 'advancing') return 'running';
    if (p.waiting && p.waiting.check) return 'external';
    return 'member';
  }
  function canIntervene(p) { return hlPlanHandler(p) === 'owner' || p.activity?.kind === 'stalled' || p.activity?.kind === 'blocked' || (p.escalation?.level >= 2); }
  function hlPlanState(p, state) {
    if (state === 'attention') return p.ready || p.due || canIntervene(p);
    return state === 'closed' ? !openState(p.state) : p.state === state;
  }
  function hlPlanPath(id) { return ui.topicPath(id).map(function (tp) { return tp.title; }).join(' › '); }
  /* Sources arrive as data (who said what, which document where): the page names their members and topics. */
  function hlPlanDocLabel(doc) {
    return (doc.topicId ? (ui.topicTitle(doc.topicId) ?? doc.topicId) + ' › ' + doc.path : doc.resource)
      + (doc.section ? '「' + doc.section + '」' : '') + (doc.unavailable ? t('documentUnavailable') : '');
  }
  function hlPlanMessageLabel(p) {
    const source = p.messageSource;
    if (source) return t('messageExcerpt', source.from.kind === 'member' ? hlPlanName(source.from.id) : source.from.id, source.excerpt);
    return p.from.message ? t('sourceMessageDeleted') : '';
  }
  function hlPlanSourceText(p) { return [hlPlanMessageLabel(p), p.documentSource ? hlPlanDocLabel(p.documentSource) : ''].filter(Boolean).join('　'); }
  function hlPlanSearch(p, q) { return !q || [p.title, hlPlanSourceText(p), hlPlanPath(p.topicId)].some(function (s) { return s.toLowerCase().includes(q); }); }
  function hlPlanScope(ls, topic) {
    const scope = ls.conds.find(function (c) { return c.type === 'scope'; })?.id || 'all';
    if (scope === 'all') return { limited: false, includes: function () { return true; } };
    const ids = new Set(topic ? (scope === 'topic' ? [topic.id] : ui.topicPath(topic.id).map(function (t) { return t.id; })) : []);
    return { limited: true, includes: function (p) { return ids.has(p.topicId) || ids.has(p.at); } };
  }

  /* The board fetches the open plans once on initial load (and on reconnect); host pushes merge incremental rows in place. */
  let HL_PLANS_TIMER = null, HL_PLANS_READ = 0, HL_PLANS_STALE = true, HL_PLANS_INFLIGHT = null;
  function hlPlansFresh() { return Array.isArray(HL_PLANS.items) && !HL_PLANS_STALE; }
  function comparePlans(a, b) {
    return Number(!!b.pinned) - Number(!!a.pinned) || ((a.trail?.[0]?.at || 0) - (b.trail?.[0]?.at || 0));
  }
  function matchesOverview(p, topicId) {
    return !!topicId && p.state === 'doing' && (p.topicId === topicId || p.at === topicId);
  }
  /* What another host keeps of a topic is told of by itself, as all there is of that topic. */
  function changeCovers(change, topicId) { return (change.scope || '') === ui.away(topicId); }
  function applyBoardChange(change) {
    if (!change || !Array.isArray(HL_PLANS.items)) return false;
    if (change.op === 'replace') {
      HL_PLANS.items = HL_PLANS.items.filter(function (p) { return !changeCovers(change, p.topicId); }).concat(change.items || []);
      syncBoardRows();
      return true;
    }
    if (change.op === 'remove') {
      const gone = new Set(change.ids || []);
      if (!gone.size) return false;
      const before = HL_PLANS.items.length;
      HL_PLANS.items = HL_PLANS.items.filter(function (item) { return !gone.has(item.id); });
      for (const id of gone) deleteRow(HL_PLAN_ROW, id);
      return HL_PLANS.items.length !== before;
    }
    if (change.op === 'upsert') {
      const incoming = change.items || [];
      if (!incoming.length) return false;
      const next = new Map(incoming.map(function (item) { return [item.id, item]; }));
      HL_PLANS.items = HL_PLANS.items.map(function (item) {
        const updated = next.get(item.id);
        if (updated) next.delete(item.id);
        return updated || item;
      });
      for (const item of next.values()) HL_PLANS.items.push(item);
      for (const item of incoming) syncOneRow(HL_PLAN_ROW, item);
      return true;
    }
    return false;
  }
  function applyOverviewChange(change) {
    const topicId = HL_OVERVIEW.topicId;
    if (!change || !topicId || !Array.isArray(HL_OVERVIEW.items) || !changeCovers(change, topicId)) return false;
    if (change.op === 'replace') {
      HL_OVERVIEW.items = (change.items || []).filter(function (p) { return matchesOverview(p, topicId); }).sort(comparePlans);
      syncRows(HL_OVERVIEW_ROW, HL_OVERVIEW.items);
      return true;
    }
    if (change.op === 'remove') {
      const gone = new Set(change.ids || []);
      if (!gone.size) return false;
      const before = HL_OVERVIEW.items.length;
      HL_OVERVIEW.items = HL_OVERVIEW.items.filter(function (item) { return !gone.has(item.id); });
      for (const id of gone) deleteRow(HL_OVERVIEW_ROW, id);
      return HL_OVERVIEW.items.length !== before;
    }
    if (change.op === 'upsert') {
      const incoming = change.items || [];
      if (!incoming.length) return false;
      let changed = false;
      const byId = new Map(HL_OVERVIEW.items.map(function (item) { return [item.id, item]; }));
      for (const item of incoming) {
        if (matchesOverview(item, topicId)) {
          byId.set(item.id, item);
          syncOneRow(HL_OVERVIEW_ROW, item);
          changed = true;
        } else if (byId.delete(item.id)) {
          deleteRow(HL_OVERVIEW_ROW, item.id);
          changed = true;
        }
      }
      if (changed) HL_OVERVIEW.items = [...byId.values()].sort(comparePlans);
      return changed;
    }
    return false;
  }
  function invalidatePlanDetail(change) {
    if (!change) return;
    if (change.op === 'replace') {
      HL_PLAN_EPOCH++;
      HL_PLAN_REV.clear();
      HL_PLAN_FULL.clear();
      HL_PLAN_FULL_REV.clear();
      HL_PLAN_FULL_FAILED.clear();
      return;
    }
    const ids = change.op === 'remove'
      ? (change.ids || [])
      : change.op === 'upsert'
        ? (change.items || []).map(function (item) { return item.id; })
        : [];
    for (const id of ids) {
      HL_PLAN_REV.set(id, (HL_PLAN_REV.get(id) || 0) + 1);
      HL_PLAN_FULL.delete(id);
      HL_PLAN_FULL_REV.delete(id);
      HL_PLAN_FULL_FAILED.delete(id);
    }
  }
  /* The topics of other hosts whose plans can be read now. */
  function hlPlansAway() {
    return ui.topicCatalog().filter(function (tp) { return ui.away(tp.id) && !ui.cant(tp.id, 'plans.list'); }).map(function (tp) { return tp.id; });
  }
  function hlPlansWhole() { return hlPlansFresh() && HL_PLANS.away === hlPlansAway().join(); }
  function hlPlansRead() {
    if (HL_PLANS_INFLIGHT && !HL_PLANS_INFLIGHT.stale) return HL_PLANS_INFLIGHT.promise;
    const away = hlPlansAway();
    HL_PLANS.away = away.join();
    const read = ++HL_PLANS_READ;
    const queued = [];
    const inflight = { read: read, stale: false, queued: queued, promise: null };
    HL_PLANS_INFLIGHT = inflight;
    const promise = Promise.all([ui.request('GET', ui.apiPath('/api/plans', null, { summary: true }))].concat(away.map(function (id) {
      return ui.request('GET', ui.apiPath('/api/plans', null, { summary: true, topic: id })).catch(function () { return []; });
    }))).then(function (lists) {
      if (HL_PLANS_INFLIGHT === inflight) HL_PLANS_INFLIGHT = null;
      if (read !== HL_PLANS_READ) return HL_PLANS.items;
      HL_PLANS.items = lists.flat();
      for (const change of queued) applyBoardChange(change);
      HL_PLANS_STALE = false;
      HL_PLANS.dirty = false;
      syncBoardRows();
      return HL_PLANS.items;
    }, function (error) {
      if (HL_PLANS_INFLIGHT === inflight) HL_PLANS_INFLIGHT = null;
      throw error;
    });
    inflight.promise = promise;
    return promise;
  }
  /* The filter the closed plans are read under: the server answers it over all of them, not over the pages at hand. */
  function hlClosedQuery(q, scope, topic) {
    const params = new URLSearchParams();
    if (scope !== 'all' && topic) params.set('topic', topic.id);
    if (scope !== 'all' && scope !== 'topic' && topic) params.set('lineage', 'true');
    if (q) params.set('q', q);
    return params.toString();
  }
  /* Whether a next page can be read now: a place to read on from belongs to the filter it was read under. */
  function hlClosedMore() { return !!HL_CLOSED.next && !HL_CLOSED.reading && HL_CLOSED.shown === HL_CLOSED.query; }
  /* The next page, or again from the first: then as many rows as were there, so a list scrolled down stays as long. */
  function hlClosedRead(more) {
    if (more && !hlClosedMore()) return;
    const query = HL_CLOSED.query, reading = HL_CLOSED.reading = {};
    const known = more ? HL_CLOSED.items : [], again = !more && HL_CLOSED.shown === query ? HL_CLOSED.items.length : 0;
    if (!more) HL_CLOSED.stale = false;
    const read = function (items, before) {
      const limit = Math.min(100, Math.max(HL_CLOSED_PAGE, again - items.length));
      const params = new URLSearchParams({ limit: String(limit) });
      for (const [k, v] of new URLSearchParams(query)) params.append(k, v);
      if (before) params.set('before', before);
      return ui.request('GET', ui.apiPath('/api/plans/history', null, params)).then(function (page) {
        if (HL_CLOSED.reading !== reading) return;
        const have = new Set(items.map(function (p) { return p.id; }));
        const all = items.concat(page.items.filter(function (p) { return !have.has(p.id); }));
        if (page.nextCursor && all.length < again) return read(all, page.nextCursor);
        Object.assign(HL_CLOSED, { items: all, total: page.total, next: page.nextCursor || null, shown: query, reading: null });
        if (!more) hlOpenedRead();
        syncBoardRows();
        ui.render('hlPlans');
      });
    };
    read(known, more ? HL_CLOSED.next : null).catch(function (error) {
      if (HL_CLOSED.reading !== reading) return;
      HL_CLOSED.reading = null;
      ui.render('hlPlans');
      ui.fail(error);
    });
  }
  /* The one opened by its address is read again with the pages: from them when they hold it by now, else by its id. */
  function hlOpenedRead() {
    const opened = HL_CLOSED.opened;
    if (!opened) return;
    const put = function (plan) {
      if (HL_CLOSED.opened !== opened) return;
      HL_CLOSED.opened = plan && !openState(plan.state) ? plan : null;
      syncBoardRows();
      ui.render('hlPlans');
    };
    const held = HL_CLOSED.items.find(function (p) { return p.id === opened.id; });
    if (held) { HL_CLOSED.opened = held; return; }
    ui.request('GET', ui.apiPath('/api/plans/:id', { id: opened.id })).then(put, function (error) {
      if (error?.status === 404) put(null);
      else ui.fail(error);
    });
  }
  function hlClosedQueue(delay) {
    clearTimeout(HL_CLOSED.timer);
    HL_CLOSED.timer = setTimeout(function () {
      HL_CLOSED.timer = null;
      if (ui.shown('plans')) hlClosedRead(false);
    }, delay);
  }
  /* Nothing says when a closed plan changes, only when a plan leaves the open ones or comes among them. */
  function hlClosedChanged() {
    HL_CLOSED.stale = true;
    if (HL_CLOSED.query !== null && ui.shown('plans')) hlClosedQueue(0);
  }
  function hlLineageRead() {
    if (HL_LINEAGE.reading) return;
    HL_LINEAGE.reading = true;
    HL_LINEAGE.stale = false;
    ui.request('GET', '/api/plans/lineage').then(function (items) {
      HL_LINEAGE.items = items;
    }, ui.fail).then(function () {
      HL_LINEAGE.reading = false;
      ui.render('hlPlans');
    });
  }
  /* A change to a plan by its reader. One that ends closed is pushed only if it was open, so the closed ones are read again. */
  function hlPlanPatch(id, body) {
    return ui.request('PATCH', ui.apiPath('/api/plans/:id', { id }), body).then(function (updated) {
      invalidatePlanDetail({ op: 'upsert', items: [{ id: id }] });
      if (!openState(updated.state)) hlClosedChanged();
      return updated;
    });
  }
  function hlPlanEnsureFull(id, { render = false, again = false } = {}) {
    const current = hlBoardPlan(id) || hlPlan(id);
    if (!current) return Promise.resolve(null);
    if (!current.summary && !again) return Promise.resolve(current);
    if (hlPlanFullFresh(id) && !again) return Promise.resolve(HL_PLAN_FULL.get(id));
    const rev = planRev(id);
    const inflight = HL_PLAN_FULL_INFLIGHT.get(id);
    if (inflight && inflight.rev === rev) return inflight.promise;
    const promise = ui.request('GET', ui.apiPath('/api/plans/:id', { id })).then(function (full) {
      if (HL_PLAN_FULL_INFLIGHT.get(id)?.promise === promise) HL_PLAN_FULL_INFLIGHT.delete(id);
      if (planRev(id) === rev) {
        HL_PLAN_FULL.set(id, full);
        HL_PLAN_FULL_REV.set(id, rev);
        HL_PLAN_FULL_FAILED.delete(id);
        if (HL_PLAN_ROW.peek(id)) syncOneRow(HL_PLAN_ROW, full);
        if (HL_OVERVIEW_ROW.peek(id)) syncOneRow(HL_OVERVIEW_ROW, full);
        if (render) ui.render(['hlPlans', 'hlPlansOverview']);
      } else if (render && (ui.rowOpen(HL_PLAN_LIST, id) || ui.rowOpen(HL_OVERVIEW_LIST, id))) {
        return hlPlanEnsureFull(id, { render: true });
      }
      return full;
    }, function (error) {
      if (HL_PLAN_FULL_INFLIGHT.get(id)?.promise === promise) HL_PLAN_FULL_INFLIGHT.delete(id);
      HL_PLAN_FULL_FAILED.set(id, rev);
      throw error;
    });
    HL_PLAN_FULL_INFLIGHT.set(id, { rev: rev, promise: promise });
    return promise;
  }
  function scheduleJumpScroll(jump) {
    if (!jump || typeof requestAnimationFrame !== 'function') return;
    requestAnimationFrame(function () {
      if (!ui.shown('plans')) return;
      if (jump.id !== 'attention') {
        const el = document.querySelector('[data-l="' + HL_PLAN_LIST + '"][data-k="' + CSS.escape(jump.id) + '"]');
        if (!el) return;
        el.scrollIntoView({ block: 'center' });
      }
      jump.after?.();
    });
  }
  /* The open plans as they are now, for the editor outside the board. */
  function hlPlansEnsureAll() {
    if (hlPlansWhole()) return Promise.resolve(HL_PLANS.items);
    return hlPlansRead().then(function () {
      ui.render('hlPlans');
      return hlPlansFresh() ? HL_PLANS.items : null;
    });
  }
  function hlPlansQueue(delay) {
    if (HL_PLANS_TIMER !== null) {
      if (delay) return;
      clearTimeout(HL_PLANS_TIMER);
    }
    HL_PLANS_TIMER = setTimeout(function () {
      HL_PLANS_TIMER = null;
      if (!ui.shown('plans')) return;
      HL_PLANS.dirty = false;
      hlPlansRead().then(function () {
        if (!hlPlansFresh()) return;
        const jump = hlPlansReveal();
        ui.render('hlPlans');
        scheduleJumpScroll(jump);
      }, ui.fail);
    }, delay);
  }
  function hlOverviewQueue(topicId, delay) {
    if (HL_OVERVIEW.timer !== null) {
      if (delay && HL_OVERVIEW.topicId === topicId) return;
      clearTimeout(HL_OVERVIEW.timer);
    }
    HL_OVERVIEW.topicId = topicId;
    HL_OVERVIEW.timer = setTimeout(function () {
      HL_OVERVIEW.timer = null;
      if (!topicId || ui.topic()?.id !== topicId || !ui.shown('overview')) return;
      HL_OVERVIEW.dirty = false;
      const seq = ++HL_OVERVIEW.seq;
      const inflight = { seq: seq, topicId: topicId, queued: [] };
      HL_OVERVIEW.inflight = inflight;
      ui.request('GET', ui.apiPath('/api/plans', null, { topic: topicId, state: 'doing' })).then(function (items) {
        if (HL_OVERVIEW.inflight === inflight) HL_OVERVIEW.inflight = null;
        if (seq !== HL_OVERVIEW.seq || ui.topic()?.id !== topicId) return;
        HL_OVERVIEW.items = Array.isArray(items) ? items.slice() : [];
        for (const change of inflight.queued) applyOverviewChange(change);
        syncRows(HL_OVERVIEW_ROW, HL_OVERVIEW.items);
        ui.render('hlPlansOverview');
      }, function (error) {
        if (HL_OVERVIEW.inflight === inflight) HL_OVERVIEW.inflight = null;
        ui.fail(error);
      });
    }, delay);
  }
  /* Of a topic kept elsewhere it is only told that something changed. What there is of it by now is read, and taken like any change. */
  const HL_PLANS_AGAIN = new Map();
  function hlPlansAgain(topicId) {
    if (!HL_PLANS_READ && !(HL_OVERVIEW.seq && HL_OVERVIEW.topicId === topicId)) return;
    const mine = (HL_PLANS_AGAIN.get(topicId) || 0) + 1;
    HL_PLANS_AGAIN.set(topicId, mine);
    ui.request('GET', ui.apiPath('/api/plans', null, { closed: true, summary: true, topic: topicId })).then(function (items) {
      if (HL_PLANS_AGAIN.get(topicId) === mine) hlPlansPush({ op: 'replace', scope: topicId, items: items });
    }, function () {});   /* no longer open, which the page is told of, or away for now: it is read again with the rest */
  }
  function hlPlansPush(change) {
    if (!change) return;
    if (change.op === 'stale') return hlPlansAgain(change.topic);
    invalidatePlanDetail(change);
    if (HL_PLANS_INFLIGHT) HL_PLANS_INFLIGHT.queued.push(change);
    /* A plan that was not among the open ones is new, or was closed until now, on a page read or not: a row does not
       say which. A whole list may stand for one that was closed: the first change after nobody listened comes that way. */
    const known = new Set((HL_PLANS.items || []).map(function (p) { return p.id; }));
    const moved = change.op !== 'upsert' || change.items.some(function (p) { return !known.has(p.id); });
    const boardTouched = applyBoardChange(change);
    if (HL_OVERVIEW.inflight) HL_OVERVIEW.inflight.queued.push(change);
    const overviewTouched = applyOverviewChange(change);
    HL_LINEAGE.stale = true;
    if (moved) {
      if (change.op === 'upsert' && change.items.some(function (p) { return p.id === HL_CLOSED.opened?.id; })) HL_CLOSED.opened = null;
      hlClosedChanged();
    }
    const overviewPrereqRows = ui.shown('overview')
      ? (HL_OVERVIEW.items || []).filter(function (p) { return p.prerequisites?.length && ui.rowOpen(HL_OVERVIEW_LIST, p.id); })
      : [];
    for (const p of overviewPrereqRows) HL_OVERVIEW_ROW.touch(p.id);
    const scopes = [boardTouched && ui.shown('plans') && 'hlPlans', overviewTouched && ui.shown('overview') && 'hlPlansOverview'].filter(Boolean);
    if (scopes.length || overviewPrereqRows.length > 0) ui.render(scopes);
  }
  function hlPlansReconnected() {
    if (HL_PLANS_READ > 0) {
      HL_PLANS_STALE = true;
      HL_PLANS.dirty = true;
      if (HL_PLANS_INFLIGHT) HL_PLANS_INFLIGHT.stale = true;
      HL_PLAN_EPOCH++;
      HL_PLAN_REV.clear();
      HL_PLAN_FULL.clear();
      HL_PLAN_FULL_REV.clear();
      HL_PLAN_FULL_FAILED.clear();
      HL_LINEAGE.stale = true;
      hlClosedChanged();
      if (ui.shown('plans')) hlPlansQueue(0);
    }
    if (HL_OVERVIEW.seq > 0) {
      HL_OVERVIEW.dirty = true;
      HL_OVERVIEW.inflight = null;
      if (HL_OVERVIEW.topicId && ui.topic()?.id === HL_OVERVIEW.topicId && ui.shown('overview')) {
        hlOverviewQueue(HL_OVERVIEW.topicId, 0);
      }
    }
  }
  function hlPlansReveal() {
    const jump = HL_PLANS.jump;
    HL_PLANS.jump = null;
    if (!jump) return;
    HL_PLANS.section = 'items';
    HL_PLANS.lineage = false;
    const { id } = jump;
    const ls = ui.search.value('plans', { defaultScope: false });
    if (id === 'attention') {
      if (HL_PLANS.state !== 'attention') HL_PLAN_ROW.touchAll();
      HL_PLANS.state = 'attention';
      ls.q = '';
      ls.conds = [];
      return jump;
    }
    const plan = hlPlan(id);
    const curRoute = ui.route();
    if (!plan) { hlPlanFind(jump); return; }
    const targetTab = hlPlanTabOf(plan.state);
    if (!hlPlanState(plan, HL_PLANS.state)) { HL_PLANS.state = targetTab; HL_PLAN_ROW.touchAll(); }
    if (!hlPlanSearch(plan, (ls.q || '').trim().toLowerCase())) { ls.q = ''; ls.conds = []; if (HL_PLANS.state !== targetTab) HL_PLAN_ROW.touchAll(); HL_PLANS.state = targetTab; }
    if (!hlPlanScope(ls, curRoute.route === 'chat' && ui.topic()).includes(plan)) {
      ls.conds = ls.conds.filter(function (c) { return c.type !== 'scope'; });
    }
    ui.openRow(HL_PLAN_LIST, id);   // 列表总把打开着的行画进当前页
    return jump;
  }

  /* A plan the board does not hold, as an address leads to one closed long ago: read by its id, then shown. */
  let HL_FINDING = null;
  function hlPlanFind(jump) {
    if (HL_FINDING?.id === jump.id) { Object.assign(HL_FINDING, jump); return; }   /* the page and its address both ask */
    const seen = ui.route().navSeq, finding = HL_FINDING = { ...jump };
    const current = function () {
      if (HL_FINDING !== finding) return false;
      HL_FINDING = null;
      return ui.route().navSeq === seen && !HL_PLANS.jump;
    };
    ui.request('GET', ui.apiPath('/api/plans/:id', { id: jump.id })).then(function (plan) {
      if (!current()) return;
      if (openState(plan.state)) applyBoardChange({ op: 'upsert', items: [plan] });
      else { HL_CLOSED.opened = plan; HL_CLOSED.detail = plan.id; syncBoardRows(); }
      HL_PLANS.jump = finding;
      const found = hlPlansReveal();
      ui.render('hlPlans');
      scheduleJumpScroll(found);
    }, function (error) {
      if (!current()) return;
      if (error?.status !== 404) { ui.fail(error); return; }
      ui.toast(t('notFound'));
      if (ui.route().route === 'plans') ui.open('plans', { address: true });
    });
  }

  /* The topics are ordered as in the side tree, by creation within each level. */
  function hlPlanTopics() {
    const children = new Map(), ordered = [];
    ui.topicCatalog().slice().sort(function (a, b) { return a.createdAt - b.createdAt; }).forEach(function (tp) {
      const parent = tp.parentId || '';
      if (!children.has(parent)) children.set(parent, []);
      children.get(parent).push(tp);
    });
    function walk(parent) {
      (children.get(parent) || []).forEach(function (tp) { ordered.push(tp); walk(tp.id); });
    }
    walk('');
    return ordered;
  }
  function hlPlanName(id) { return id === 'owner' ? ui.owner()?.name : (ui.member(id) || {}).name || id; }
  function hlPlanTime(at) { return ui.formatTime(at); }
  /* The plans a text mentions by their present titles, which its row carries; `needed` for a list of prerequisites, where
     one that is gone is said to be. */
  function hlPlanReason(why, p, needed) {
    if (!why) return null;
    const parts = [];
    let at = 0;
    for (const match of why.matchAll(needed ? planReference : planMention)) {
      const id = planOf(match);
      const target = p.linked?.find(function (one) { return one.id === id; });
      if (!target && !needed) continue;
      parts.push({ lit: why.slice(at, match.index) });
      at = match.index + match[0].length;
      if (!target) { parts.push({ lit: id + ' · ' + t('missingPrerequisite') }); continue; }
      const title = { lit: target.title };
      parts.push({ control: {
        type: 'button', link: true, label: title, tip: title, act: 'hlGo', args: { a: planAddress(target.id) }
      } });
      if (needed) parts.push({ lit: ' (' + t(HL_PLAN_STATE_KEYS[target.state]) + ')' });
    }
    parts.push({ lit: why.slice(at) });
    return { parts: parts, sep: '' };
  }

  const openState = function (state) { return state === 'later' || state === 'doing'; };
  const progressSteps = new Set(['noted', 'started', 'done', 'dropped', 'reopened']);
  const activityLabels = { advancing: 'advancing', waiting: 'waiting', stalled: 'stalled', blocked: 'blocked' };
  const activityDetails = { turn: 'workTurn', unread: 'workUnread', background: 'workJob', retry: 'workRetry',
    busy: 'workBusy', silent: 'workSilent', unstarted: 'workUnstarted', failure: 'workFailed', unavailable: 'workUnavailable' };
  function hlPlanAttention(p, workDetail, workSummary) {
    const facts = [];
    if (p.due) facts.push(t('attentionScheduledAt', hlPlanTime(Date.parse(p.when))));
    if (workDetail) facts.push(workDetail);
    const destination = p.dispatch?.mode === 'existing' && ui.topicTitle(p.dispatch.topic);
    if ((p.ready || p.due) && destination) facts.push(t('attentionDestination', destination));
    return { summary: p.due ? t('attentionDue') : p.ready ? t('attentionReady') : workSummary, facts: facts };
  }
  /* Whom a plan can be given to, as the host sees it. */
  function takesWork(member) { return (member.kind === 'external' || member.kind === 'agent' && member.enabled) && member.canReceive; }
  function followUpMembers(topicId) {
    const topic = ui.topicById(topicId);
    if (!topic || topic.archivedAt != null) return [];
    return ui.recipients(topicId).filter(function (member) {
      return takesWork(member);
    }).map(function (member) { return member.id; });
  }
  function hlPlanRefText(p) {
    const label = String(p.title || p.id).replace(/\[/g, '［').replace(/\]/g, '］').replace(/\s+/g, ' ').trim() || p.id;
    return '[' + label + '](' + planAddress(p.id) + ')';
  }
  function hlPlanGoMeta(p) {
    if (p.state === 'doing' && p.jump?.kind === 'acceptance' && p.jump.url) {
      return { direct: true, icon: 'tasks', label: t('goAcceptance'), addr: p.jump.url };
    }
    if ((p.state === 'doing' || p.state === 'later') && p.jump?.kind === 'card' && p.jump.url) {
      return { direct: true, icon: 'jump', label: t('goCard'), addr: p.jump.url };
    }
    const workTopicId = p.state === 'later' ? '' : (p.at && ui.topicById(p.at) ? p.at : '');
    const targetTopicId = workTopicId || p.topicId;
    const floorKind = p.state !== 'later' && (p.jump?.kind === 'current' || p.jump?.kind === 'handoff' || p.jump?.kind === 'receipt' || p.jump?.kind === 'acceptance' || p.jump?.kind === 'card');
    const floorOk = !!(targetTopicId && floorKind && p.jump?.url && p.jump.url.startsWith(ui.topicAddress(targetTopicId) + '/'));
    return {
      direct: false,
      icon: 'chat',
      label: workTopicId ? t('discussWork') : t('discussHome'),
      addr: floorOk ? p.jump.url : targetTopicId ? ui.topicAddress(targetTopicId) : '',
    };
  }
  function hlPlanPrefillComposer(p) {
    const input = document.getElementById('hl-input');
    if (!input || input.disabled || input.readOnly) return;
    const ref = hlPlanRefText(p);
    const token = planAddress(p.id);
    const cur = String(input.value || '');
    if (!cur.includes(token)) {
      const prefix = cur && !/[\s\n]$/.test(cur) ? cur + ' ' : cur;
      input.value = prefix + ref + ' ';
      if (typeof input.setSelectionRange === 'function') {
        const end = input.value.length;
        input.setSelectionRange(end, end);
      }
      input.dispatchEvent(new Event('input', { bubbles: true }));
    }
    ui.focusField('hl-input');
    if (typeof input.setSelectionRange === 'function') {
      const end = input.value.length;
      input.setSelectionRange(end, end);
    }
  }
  /* Why a plan kept on another host cannot be changed from here; '' when it can. */
  function hlPlanFixed(p) { return ui.away(p.topicId) && ui.cant(p.topicId, 'plans.set'); }
  function hlPlanRow(p, listId = HL_PLAN_LIST, attentionMode = HL_PLANS.state === 'attention') {
    const open = ui.rowOpen(listId, p.id), closed = !openState(p.state), fixed = !!hlPlanFixed(p);
    if (closed && !open && HL_CLOSED.detail === p.id) HL_CLOSED.detail = null;
    if (closed && open && HL_CLOSED.detail !== p.id) {   /* nothing is pushed for it: read each time it is opened */
      HL_CLOSED.detail = p.id;
      hlPlanEnsureFull(p.id, { render: true, again: true }).catch(ui.fail);
    } else if (open && p.summary) {
      if (hlPlanFullFresh(p.id)) p = HL_PLAN_FULL.get(p.id);
      else if (HL_PLAN_FULL_FAILED.get(p.id) !== planRev(p.id)) hlPlanEnsureFull(p.id, { render: true }).catch(ui.fail);
    }
    const progress = p.trail.filter(function (step) { return progressSteps.has(step.what); });
    const latest = progress.at(-1), place = ui.topicTitle(p.at);
    const source = p.messageSource?.url || p.documentSource?.url, corrected = p.trail.some(function (step) { return step.what === 'sourceCorrected'; });
    const sub = [p.pinned ? hlPlanPath(p.topicId) : '', hlPlanSourceText(p)];
    const reason = p.activity && activityDetails[p.activity.reason];
    const stalled = p.activity?.kind === 'stalled' && ['idle', 'unstarted'].includes(p.activity.reason);
    const handler = hlPlanHandler(p);
    const externalCheck = p.waiting?.check || null;
    const ownerMidWait = !!(p.waiting && !externalCheck && p.waiting.on === 'owner' && handler !== 'owner');
    const handlerName = handler
      ? (!planMemberEnabled(handler) ? t('memberDisabled', hlPlanName(handler)) : hlPlanName(handler)) : '';
    const waitingWho = p.waiting && !externalCheck
      ? (!planMemberEnabled(p.waiting.on) ? t('memberDisabled', hlPlanName(p.waiting.on)) : hlPlanName(p.waiting.on)) : '';
    const waitingWhy = p.waiting
      ? [p.waiting.why, p.waiting.until ? t('waitUntil', hlPlanTime(p.waiting.until)) : ''].filter(Boolean).join(' · ') : '';
    const externalLabel = externalCheck ? (externalCheck.label || externalCheck.op) : '';
    const externalAction = externalCheck ? t(externalCheck.onMet === 'wake' ? 'externalOnMetWake' : 'externalOnMetDone') : '';
    const declared = externalCheck
      ? t('externalWaiting', externalLabel, [waitingWhy, externalAction].filter(Boolean).join(' · '))
      : ownerMidWait
        ? (handlerName ? t('handlerWaitingOwner', handlerName, waitingWhy) : t('waitingOwner', waitingWhy))
        : p.waiting ? t('handlerWaiting', waitingWho, waitingWhy) : '';
    const escalated = p.escalation && p.escalation.level >= 2 ? t('escalatedBadge') : '';
    const detail = [declared || p.activity?.detail || (reason && t(reason)), declared && p.activity?.reason === 'busy' ? t('workBusy') : '', escalated].filter(Boolean).join(' · ');
    const activity = p.activity && t(
      p.activity.reason === 'external'
        ? (p.activity.kind === 'stalled' ? 'stalled' : 'waitingExternal')
        : p.activity.reason === 'declared'
          ? (p.activity.kind === 'stalled' ? 'stalled' : 'waiting')
          : activityLabels[p.activity.kind]
    );
    const workSummary = stalled ? t('attentionIdle') : declared || activity;
    const attention = attentionMode ? hlPlanAttention(p, declared ? '' : detail, workSummary) : null;
    const conditions = [p.ready && !attention && t('dependencyReady'), p.due && !attention && t('due'), activity].filter(Boolean).join(' · ');
    const held = p.autoHold;
    const holdText = held ? t('autoHold', [held.member ? t('autoHold_' + held.reason, hlPlanName(held.member)) : t('autoHoldNoMember'),
      held.until ? t('autoHoldNext', hlPlanTime(held.until)) : ''].filter(Boolean).join(' · ')) : '';
    if (attention) {
      sub.unshift(attention.summary);
      if (holdText) attention.facts.unshift(holdText);
    } else if (holdText) sub.unshift(holdText);
    if (p.state === 'doing') {
      if (!attention && (detail || stalled)) sub.unshift([stalled && t('attentionIdle'), detail].filter(Boolean).join(' · '));
      if (handler && !declared) sub.unshift(t('handler', !planMemberEnabled(handler) ? t('memberDisabled', hlPlanName(handler)) : hlPlanName(handler)));
      if (p.assignee && p.assignee !== handler) sub.push(t('followUp', hlPlanName(p.assignee)));
      if (place) sub.push(t('doingIn', place));
      if (p.lastWorkAt) sub.push(t('lastProgress', hlPlanTime(p.lastWorkAt)));
    } else if (p.state === 'done' || p.state === 'dropped') {
      sub.unshift(hlPlanReason(latest.why, p));
      sub.push(t(HL_PLAN_STATE_KEYS[p.state]) + ' ' + hlPlanTime(latest.at));
    }
    const facts = attention?.facts.concat(declared || []) ?? [stalled && t('attentionIdle'), detail].filter(Boolean);
    if (open && externalCheck?.url) {
      facts.push({ control: { type: 'button', link: true, label: { lit: externalLabel }, tip: { lit: externalCheck.url }, act: ui.key('hlPlanOpenExternal'), args: { url: externalCheck.url } } });
    }
    if (open && p.dependencies) facts.unshift({ parts: [t('dependencies'), hlPlanReason(p.dependencies, p, true)], sep: ' · ' });
    function record(step) {
      const go = step.what === 'noted' && !corrected ? source : step.where;
      const action = step.what === 'reminded' && !step.where ? 'stepReminderFailed' : HL_PLAN_STEP_KEYS[step.what];
      const text = [hlPlanTime(step.at), hlPlanName(step.by), t(action), step.what === 'started' && go ? ui.topicTitle(ui.readAddress(go).topicId) : '', step.assignee && t('followUp', hlPlanName(step.assignee))].filter(Boolean).join(' · ');
      const why = step.waitingCheck
        ? t('workExternalDeclared', step.waitingCheck, step.why)
        : step.waitingOn ? t('workDeclared', hlPlanName(step.waitingOn), step.why) : step.why;
      return { parts: [text, hlPlanReason(why, p)].filter(Boolean), go: go, hasGo: !!go };
    }
    const mentions = open ? p.trail.filter(function (step) { return step.what === 'mentioned'; }).map(record) : [];
    const mentionPrefix = listId === HL_PLAN_LIST ? 'plan' : listId;
    const nav = hlPlanGoMeta(p);
    return {
      id: p.id, title: p.title, state: t(HL_PLAN_STATE_KEYS[p.state]), sub: sub.filter(Boolean), conditions: conditions,
      running: p.activity?.kind === 'advancing',
      go: nav.addr, goIcon: nav.icon, goLabel: nav.label, open: open,
      dropped: p.state === 'dropped', canEdit: !fixed, canDone: !fixed && openState(p.state), canDefer: !fixed && p.state === 'doing',
      /* Where it can be edited, that is where it is read. */
      description: open && fixed ? p.description : '',
      attention: !!attention, facts: facts,
      trail: open ? p.trail.filter(function (step) { return step.what in HL_PLAN_STEP_KEYS && step.what !== 'mentioned'; }).map(record) : [],
      mentions: mentions, mentionKey: mentionPrefix + '-mentions-' + p.id, mentionLabel: t('mentionCount', mentions.length), hasMentions: !!mentions.length,
      acceptance: open ? (p.acceptance || []).map(function (item) {
        const checked = item.checked && [hlPlanName(item.checked.by), hlPlanTime(item.checked.at), item.checked.host, item.checked.commit, item.checked.plugin, item.checked.note].filter(Boolean).join(' · ');
        return {
          id: item.id, title: [item.entry, item.action, item.result].join(' → '),
          sub: [t('acceptBy_' + item.by), t('acceptState_' + (item.effective || item.state)), item.effective && item.effective !== item.state && t('acceptElsewhere'), item.target && t('acceptTarget', item.target), checked, (item.evidence || []).length ? t('acceptEvidence', item.evidence.length) : ''].filter(Boolean).join(' · '),
        };
      }) : [],
      hasAcceptance: open && !!(p.acceptance || []).length, acceptanceLabel: t('acceptanceCount', (p.acceptance || []).filter(function (item) { return (item.effective || item.state) === 'passed'; }).length, (p.acceptance || []).length)
    };
  }

  const planTones = { later: 'idle', doing: 'info', done: 'ok', dropped: 'warn' };

  function hlPlanLineage(plans, matches, highlight) {
    const columnGap = 184, rowGap = 56, laneGap = 12;
    const byId = new Map(plans.map(p => [p.id, p]));
    const parents = new Map(plans.map(p => [p.id, p.prerequisites.filter(id => byId.has(id))]));
    const children = new Map(plans.map(p => [p.id, []]));
    for (const [id, refs] of parents) for (const ref of refs) children.get(ref).push(id);
    const selected = new Set(matches.map(p => p.id)), placed = new Set();
    const nodes = [], edges = [];
    let width = 0, height = 12, cycle = false;
    for (const id of selected) {
      if (placed.has(id) || !(parents.get(id).length || children.get(id).length)) continue;
      const component = [id];
      placed.add(id);
      for (const key of component) {
        for (const near of [...parents.get(key), ...children.get(key)]) {
          if (placed.has(near)) continue;
          placed.add(near);
          component.push(near);
        }
      }
      const pending = new Map(component.map(key => [key, parents.get(key).length]));
      const depth = new Map(), ready = component.filter(key => pending.get(key) === 0);
      let maxDepth = 0;
      for (const key of ready) {
        const nextDepth = (depth.get(key) ?? 0) + 1;
        maxDepth = Math.max(maxDepth, nextDepth - 1);
        for (const child of children.get(key)) {
          depth.set(child, Math.max(depth.get(child) ?? 0, nextDepth));
          pending.set(child, pending.get(child) - 1);
          if (pending.get(child) === 0) ready.push(child);
        }
      }
      if (ready.length < component.length) cycle = true;
      const columns = new Map(), ranks = new Map();
      for (const key of component) {
        const rank = pending.get(key) === 0 ? (depth.get(key) ?? 0) : maxDepth + 1;
        ranks.set(key, rank);
        if (!columns.has(rank)) columns.set(rank, []);
        columns.get(rank).push(key);
      }
      const links = component.flatMap(key => parents.get(key).filter(parent => parent !== key).map(parent => ({ from: parent, to: key })));
      const above = links.filter(({ from, to }) => ranks.get(to) - ranks.get(from) > 1).length * laneGap;
      const rows = Math.max(...[...columns.values()].map(keys => keys.length));
      const points = new Map();
      for (const [column, keys] of columns) {
        width = Math.max(width, 166 + column * columnGap);
        keys.forEach(function (key, row) {
          const p = byId.get(key), x = 80 + column * columnGap, y = height + above + 22 + (row + (rows - keys.length) / 2) * rowGap;
          points.set(key, { x, y });
          nodes.push({
            id: key, x, y, text: p.title, tip: [p.title, t(HL_PLAN_STATE_KEYS[p.state]), hlPlanPath(p.topicId)].join(' · '),
            tone: planTones[p.state], on: highlight && selected.has(key), dim: highlight && !selected.has(key),
            act: ui.key('hlPlanOpenNode'), args: { id: key },
          });
        });
      }
      let lane = height + 8;
      for (const { from, to } of links) {
        const a = points.get(from), b = points.get(to);
        if (b.x - a.x > columnGap) {
          // Go through the gaps beside the columns and above the component, clear of every card.
          const out = a.x + 92, into = b.x - 88;
          edges.push({ from: [a.x + 76, a.y], to: [b.x - 71, b.y], via: [[out, a.y], [out, lane], [into, lane], [into, b.y]], arrow: true });
          lane += laneGap;
          continue;
        }
        if (a.x === b.x && Math.abs(b.y - a.y) > rowGap) {
          const side = a.x + 92;
          width = Math.max(width, side + 8);
          edges.push({ from: [a.x + 76, a.y], to: [b.x + 77, b.y], via: [[side, a.y], [side, b.y]], arrow: true, dash: '4 3' });
          continue;
        }
        const direction = Math.sign(b.y - a.y);
        const horizontal = a.x !== b.x;
        edges.push({
          from: horizontal ? [a.x + 76, a.y] : [a.x, a.y + direction * 18],
          to: horizontal ? [b.x - 71, b.y] : [b.x, b.y - direction * 19],
          arrow: true, dash: a.x === b.x ? '4 3' : undefined,
        });
      }
      height += above + rows * rowGap + 12;
    }
    return {
      label: t('lineageView'), nodes, edges, view: [0, 0, width, height], scroll: true, cycle,
      legend: nodes.length ? { items: Object.entries(planTones).map(([state, tone]) => ({ tone, label: t(HL_PLAN_STATE_KEYS[state]) })) } : undefined,
      empty: HL_LINEAGE.items === null ? t('loading') : t('lineageEmpty'),
    };
  }

  function hlPlanStatusGroups(visible, tabState) {
    const specs = tabState === 'later'
      ? [['ready', 'grpReady'], ['conditions', 'grpConditions'], ['parked', 'grpParked']]
      : tabState === 'doing'
        ? [['owner', 'grpOwnerWait'], ['stuck', 'grpStuck'], ['running', 'grpRunning'], ['member', 'grpMemberWait'], ['external', 'grpExternalWait']]
        : [['owner', 'grpOwnerWait'], ['stuck', 'grpStuck'], ['ready', 'grpReady'], ['member', 'grpMemberWait'], ['external', 'grpExternalWait']];
    const buckets = new Map(specs.map(function ([k, labelKey]) { return [k, { key: 'st:' + k, title: t(labelKey), ids: [] }]; }));
    for (const plan of visible) {
      let k;
      if (tabState === 'later') k = hlPlanLaterBucket(plan);
      else if (tabState === 'doing') k = hlPlanDoingBucket(plan);
      else k = plan.state === 'later' ? 'ready' : hlPlanDoingBucket(plan);
      const bucket = buckets.get(k) || buckets.values().next().value;
      if (bucket) bucket.ids.push(plan.id);
    }
    return [...buckets.values()].filter(function (g) { return g.ids.length > 0; });
  }

  function hlPlanTopicGroups(visible) {
    const groups = new Map(), pinned = { key: 'pinned', title: t('pinned'), ids: [] };
    for (const plan of visible) {
      if (plan.pinned) { pinned.ids.push(plan.id); continue; }
      const id = plan.topicId;
      if (!groups.has(id)) groups.set(id, { key: id, title: hlPlanPath(id), ids: [], act: 'hlGo', args: { a: ui.topicAddress(id) } });
      groups.get(id).ids.push(plan.id);
    }
    const ordered = hlPlanTopics().map(function (topic) { return groups.get(topic.id); }).filter(Boolean);
    if (pinned.ids.length) ordered.unshift(pinned);
    return ordered;
  }
  function hlPlanDocumentGroups(plans, visible) {
    const keyOf = function (plan) {
      const doc = plan.from.doc;
      return doc ? JSON.stringify([doc.resource, doc.section || '']) : 'unlinked';
    };
    const open = new Map(), groups = new Map();
    for (const plan of plans) {
      if (!openState(plan.state)) continue;
      const key = keyOf(plan);
      open.set(key, (open.get(key) || 0) + 1);
    }
    for (const plan of visible) {
      const key = keyOf(plan);
      if (!groups.has(key)) {
        const doc = plan.documentSource;
        groups.set(key, {
          key: key, title: doc ? hlPlanDocLabel(doc) : t('groupNoDocument'), count: t('groupOpenCount', open.get(key) || 0), ids: [],
          ...(doc?.url ? { act: 'hlGo', args: { a: doc.url } } : {})
        });
      }
      groups.get(key).ids.push(plan.id);
    }
    return [...groups.values()].sort(function (a, b) {
      return Number(a.key === 'unlinked') - Number(b.key === 'unlinked') || a.title.localeCompare(b.title);
    });
  }

  /* Every plan that needs another or is needed, closed ones too; an open one as the board has it. */
  function hlLineagePlans() {
    if (HL_LINEAGE.stale) hlLineageRead();
    const open = new Map((HL_PLANS.items || []).map(function (p) { return [p.id, p]; }));
    return (HL_LINEAGE.items || []).map(function (p) { return open.get(p.id) || p; });
  }

  models.hlPlans = function () {
    const curRoute = ui.route();
    const topic = curRoute.route === 'chat' && ui.topic(), ls = ui.search.value('plans', { defaultScope: false });
    const detail = curRoute.route === 'plans' ? curRoute.param : null;
    const seen = curRoute.route + ':' + curRoute.navSeq + ':' + (topic ? topic.id : '') + ':' + (detail || '');
    const moved = HL_PLANS.seen !== seen;
    if (moved) {
      HL_PLANS.seen = seen;
      if (curRoute.route === 'plans' && HL_PLANS.jump?.id !== detail) HL_PLANS.jump = detail ? { id: detail } : null;
    }
    const needRead = (!hlPlansWhole() || HL_PLANS.dirty) && (!HL_PLANS_INFLIGHT || HL_PLANS_INFLIGHT.stale);
    if (needRead && (moved || HL_PLANS_TIMER === null)) {
      hlPlansQueue(0);
    } else if (!needRead && HL_PLANS.jump) {
      const jump = hlPlansReveal();
      scheduleJumpScroll(jump);
    }
    const q = (ls.q || '').trim().toLowerCase();
    const scope = hlPlanScope(ls, topic);
    const sections = {
      sections: [{ v: 'items', label: t('sectionItems') }, { v: 'settings', label: t('sectionSettings') }],
      section: HL_PLANS.section, itemsShown: HL_PLANS.section === 'items', settingsShown: HL_PLANS.section === 'settings'
    };
    // Navigation reveals its item even when the settings view was selected.
    if (sections.settingsShown && !HL_PLANS.jump) return sections;
    const scopeId = ls.conds.find(function (c) { return c.type === 'scope'; })?.id || 'all';
    const closedQuery = hlClosedQuery(q, scopeId, topic);
    if (HL_CLOSED.query !== closedQuery) {
      const typing = HL_CLOSED.query !== null;
      HL_CLOSED.query = closedQuery;
      HL_CLOSED.stale = true;
      hlClosedQueue(typing ? 250 : 0);
    } else if (HL_CLOSED.timer === null && (HL_CLOSED.stale || (moved && !HL_CLOSED.reading && HL_CLOSED.shown !== closedQuery))) {
      hlClosedQueue(0);   /* changed since, or a read that failed: coming back to the page tries again */
    }
    const matches = function (p) { return ui.topicRef(p.topicId) && scope.includes(p) && hlPlanSearch(p, q); };
    const plans = (HL_PLANS.items || []).filter(matches);
    const lineage = HL_PLANS.lineage ? hlLineagePlans().filter(function (p) { return ui.topicRef(p.topicId); }) : null;
    const visible = (lineage ? lineage.filter(matches) : HL_PLANS.state === 'closed' ? hlClosedPlans().filter(matches) : plans)
      .filter(function (p) { return hlPlanState(p, HL_PLANS.state); });
    const byDocument = HL_PLANS.groupBy === 'document';
    const byStatus = HL_PLANS.groupBy === 'status';
    const closed = HL_PLANS.state === 'closed';
    const readPlanRow = function (id) {
      const p = HL_PLAN_ROW.get(id) || hlPlan(id);
      return p ? hlPlanRow(p) : null;
    };
    const ordered = HL_PLANS.lineage || closed ? [] : visible.slice().sort(function (a, b) {
      const pin = (byDocument || byStatus) ? Number(!!b.pinned) - Number(!!a.pinned) : 0;
      return pin || a.trail[0].at - b.trail[0].at;
    });
    const filterKey = [HL_PLANS.state, HL_PLANS.groupBy, q, scopeId, scope.limited && topic ? topic.id : ''].join('\0');
    const rawGroups = byStatus
      ? hlPlanStatusGroups(ordered, HL_PLANS.state)
      : byDocument
        ? hlPlanDocumentGroups(plans, ordered)
        : hlPlanTopicGroups(ordered);
    const groups = rawGroups.map(function ({ ids, ...group }) {
      return { ...group, count: group.count != null ? group.count : ids.length, items: ui.keyedList(ids, readPlanRow) };
    });
    const counts = { later: 0, doing: 0, closed: HL_CLOSED.shown === closedQuery ? HL_CLOSED.total : null };
    for (const p of plans) counts[p.state]++;
    const groupByOptions = [['status', t('groupByStatus')], ['topic', t('groupByTopic')], ['document', t('groupByDocument')]];
    return {
      ...sections,
      search: { key: 'plans', inputId: 'hl-plans-q', placeholder: t('s05'), types: [], defaultScope: false },
      state: HL_PLANS.state, groups, filterKey,
      attention: HL_PLANS.state === 'attention', groupBy: HL_PLANS.groupBy, groupByOptions: groupByOptions,
      list: !HL_PLANS.lineage && !closed, historyList: !HL_PLANS.lineage && closed,
      /* One list in the order it is read, so the next page goes on below: in groups its rows would land among those above. */
      history: ui.keyedList(closed && !HL_PLANS.lineage ? visible.map(function (p) { return p.id; }) : [], readPlanRow),
      more: { is: hlClosedMore(), busy: !!HL_CLOSED.reading, remaining: HL_CLOSED.total - HL_CLOSED.items.length },
      switchView: t(HL_PLANS.lineage ? 'listView' : 'lineageView'),
      graph: HL_PLANS.lineage ? hlPlanLineage(lineage, visible, true) : null,
      filters: HL_PLAN_FILTER_KEYS.map(function (f) { return { v: f[0], label: t(f[1]), count: counts[f[0]] }; }),
      empty: (closed ? HL_CLOSED.shown === null : HL_PLANS.items === null) ? t('loading') : closed || HL_PLANS.items.length ? t('emptyFiltered') : t('emptyAll')
    };
  };
  models.hlPlansOverview = function () {
    const current = ui.topic();
    const topic = current && ui.topicById(current.id);
    /* A topic of another host may not show its plans, or no longer. They are read afresh once it does. */
    if (!topic || ui.cant(topic.id, 'plans.list')) { HL_OVERVIEW.topicId = ''; return { visible: false, items: [] }; }
    if (HL_OVERVIEW.topicId !== topic.id || (HL_OVERVIEW.dirty && HL_OVERVIEW.timer === null && !HL_OVERVIEW.inflight && ui.shown('overview'))) {
      if (HL_OVERVIEW.topicId !== topic.id) {
        HL_OVERVIEW.items = null;
        HL_OVERVIEW.inflight = null;
        syncRows(HL_OVERVIEW_ROW, []);
      }
      hlOverviewQueue(topic.id, 0);
    }
    const list = HL_OVERVIEW.topicId === topic.id && Array.isArray(HL_OVERVIEW.items) ? HL_OVERVIEW.items : [];
    const ids = list.map(function (p) { return p.id; });
    const readOverviewRow = function (id) {
      const p = HL_OVERVIEW_ROW.get(id) || HL_OVERVIEW.items?.find(function (item) { return item.id === id; });
      return p ? hlPlanRow(p, HL_OVERVIEW_LIST, false) : null;
    };
    return {
      visible: ids.length > 0,
      items: ui.keyedList(ids, readOverviewRow),
    };
  };
  actions.hlPlansSection = function ({ v }) { HL_PLANS.section = v; ui.render('hlPlans'); };
  changes.hlPlansGroupBy = function (e) { HL_PLANS.groupBy = e.target.value; ui.render('hlPlans'); };
  actions.hlPlansState = function (d) { if (HL_PLANS.state !== d.v) HL_PLAN_ROW.touchAll(); HL_PLANS.state = d.v; ui.render('hlPlans'); };
  actions.hlPlansMore = function () { hlClosedRead(true); ui.render('hlPlans'); };
  actions.hlPlansToggleView = function () { HL_PLANS.lineage = !HL_PLANS.lineage; HL_LINEAGE.stale = true; ui.render('hlPlans'); };
  actions.hlPlanOpenNode = function ({ id }) {
    const curRoute = ui.route();
    if (curRoute.route === 'plans' && curRoute.param === id) {
      HL_PLANS.jump = { id };
      if (hlPlansFresh() && !HL_PLANS.dirty) {
        const jump = hlPlansReveal();
        ui.render('hlPlans');
        scheduleJumpScroll(jump);
      } else {
        hlPlansQueue(0);
      }
      return;
    }
    ui.go(planAddress(id));
  };

  const textFields = ['description', 'trigger'];
  function hlPlanLocalTime(when) {
    const at = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(when) ? Date.parse(when) : NaN;
    if (!Number.isFinite(at)) return '';
    const offset = new Date(at).getTimezoneOffset() * 60000;
    return new Date(at - offset).toISOString().slice(0, 16);
  }
  function hlPlanSourceFields(plan) {
    const first = plan.trail[0], fields = [
      { label: t('recordedBy'), text: hlPlanName(plan.createdBy || first.by) },
      { label: t('recordedAt'), text: hlPlanTime(first.at) }
    ];
    const source = plan.messageSource;
    if (source) fields.push({
      label: t('source'), text: hlPlanMessageLabel(plan), ref: source.url,
      control: source.url ? { type: 'button', link: true, label: '@text', act: ui.key('hlPlanSource'), args: { a: '@ref' } } : { type: 'text', text: '@text' }
    });
    const message = ui.readAddress(plan.from.message).mid;
    if (message) fields.push({
      label: t('sourceMessageId'), value: message,
      control: { type: 'copy', value: '@value', label: t('copySourceMessageId'), fieldLabel: '@label', field: true, mono: true }
    });
    const doc = plan.documentSource;
    if (doc) fields.push({
      label: t('documentSource'), text: hlPlanDocLabel(doc), ref: doc.url,
      control: doc.url ? { type: 'button', link: true, label: '@text', act: ui.key('hlPlanSource'), args: { a: '@ref' } } : { type: 'text', text: '@text' }
    });
    return fields;
  }
  function hlPlanDispatchTarget(mode, target) {
    const existing = mode === 'existing';
    const topics = hlPlanTopics().filter(ui.hostsWork);
    const options = [['', t(existing ? 'pickTopic' : 'planHome')]].concat(topics.map(function (topic) { return [topic.id, hlPlanPath(topic.id)]; }));
    if (target && !options.some(function ([id]) { return id === target; })) options.push([target, ui.topicById(target)?.title || target]);
    return { id: 'plan-dispatch-target', label: t(existing ? 'dispatchTopic' : 'dispatchParent'), options: options, value: target, change: ui.key('hlPlanDispatch'), req: existing };
  }
  function hlPlanDispatchMember(mode, target, member) {
    const members = (mode === 'new' ? ui.members() : ui.recipients(target)).filter(function (m) {
      return takesWork(m);
    }).map(function (m) { return m.id; });
    return { id: 'plan-dispatch-member', label: t('dispatchMember'), members, none: t('topicRouting'), value: member, change: ui.key('hlPlanDispatch') };
  }
  changes.hlPlanDispatch = function (e) {
    ui.syncDialog();
    if (e.target.id === 'plan-dispatch-member') return;
    const fields = ui.dialogState().fields;
    const modeIndex = fields.findIndex(function (field) { return field.id === 'plan-dispatch-mode'; });
    const targetIndex = fields.findIndex(function (field) { return field.id === 'plan-dispatch-target'; });
    const mode = ui.val('plan-dispatch-mode');
    if (mode === 'none') {
      if (targetIndex >= 0) fields.splice(targetIndex, 2);
      ui.render([]);
      return;
    }
    const destination = e.target.id === 'plan-dispatch-mode' ? '' : ui.val('plan-dispatch-target');
    const member = hlPlanDispatchMember(mode, destination, targetIndex >= 0 ? ui.val('plan-dispatch-member') : '');
    if (!member.members.includes(member.value)) member.value = '';
    const nextFields = [hlPlanDispatchTarget(mode, destination), member];
    if (targetIndex >= 0) fields.splice(targetIndex, 2, ...nextFields);
    else fields.splice(modeIndex + 1, 0, ...nextFields);
    ui.render([]);
  };
  actions.hlPlanSource = function (data) {
    ui.closePop('dialog');
    ui.go(data.a);
  };
  function hlPlanAssignee(topic, assignee, retain) {
    const members = followUpMembers(topic);
    if (retain && assignee && !members.includes(assignee)) members.push(assignee);
    const value = members.includes(assignee) ? assignee : '';
    return { id: 'plan-assignee', label: t('assignee'), members, none: value ? undefined : t('pickMember'), value };
  }
  changes.hlPlanWork = function () {
    ui.syncDialog();
    const fields = ui.dialogState().fields, at = fields.findIndex(function (f) { return f.id === 'plan-assignee'; });
    fields[at] = hlPlanAssignee(ui.val('plan-work'), ui.val('plan-assignee'), false);
    ui.render([]);
  };
  actions.hlPlanGo = function ({ id }) {
    const plan = hlPlan(id);
    if (!plan) { ui.toast(t('notFound')); return; }
    const nav = hlPlanGoMeta(plan);
    if (!nav.addr) return;
    if (nav.direct) { ui.go(nav.addr); return; }
    ui.go(nav.addr, function () { hlPlanPrefillComposer(plan); });
  };
  actions.hlPlanDone = function ({ id }) {
    const plan = hlPlan(id);
    if (!plan) { ui.toast(t('notFound')); return; }
    const openChecks = (plan.acceptance || []).filter(function (item) {
      return (item.effective || item.state) !== 'passed';
    }).length;
    ui.dialog({
      title: t('doneTitle', plan.title),
      ...(openChecks ? { text: t('doneUnmetHelp', openChecks) } : {}),
      ok: t('markDone'),
      fields: [{ id: 'plan-done-why', label: t('doneNote'), area: true }],
      on: function () {
        const why = ui.val('plan-done-why');
        return hlPlanPatch(id, { state: 'done', ...(why ? { why: why } : {}) });
      }
    });
  };
  actions.hlPlanDefer = function ({ id }) {
    const plan = hlPlan(id);
    if (!plan) { ui.toast(t('notFound')); return; }
    ui.dialog({
      title: t('deferTitle', plan.title), ok: t('defer'),
      fields: [
        { id: 'plan-defer-reason', label: t('deferReason'), area: true, req: true },
        { id: 'plan-defer-when', label: t('deferWhen'), type: 'datetime-local', value: '', foot: t('deferWhenHint') }
      ],
      on: function () {
        const why = ui.val('plan-defer-reason');
        if (!why) throw new Error(t('deferReasonRequired'));
        const when = ui.val('plan-defer-when');
        return hlPlanPatch(id, {
          state: 'later',
          why: why,
          ...(when ? { when: new Date(when).toISOString() } : { dispatch: null }),
        });
      }
    });
  };
  const switchField = (key, value) => ({ id: 'plan-' + key, label: t(key), type: 'switch', value: !!value });
  function hlPlanPrerequisites(plan) {
    /* What can still hold a plan back: the open ones, and what it already names. */
    const available = HL_PLANS.items.filter(function (p) {
      return p.id !== plan.id && ui.topicRef(p.topicId) && ui.away(p.topicId) === ui.away(plan.topicId);
    }).map(function (p) { return { v: p.id, label: p.title, sub: [hlPlanPath(p.topicId), t(HL_PLAN_STATE_KEYS[p.state])].join(' · ') }; });
    const open = new Set(available.map(p => p.v));
    for (const p of plan.linked || []) {
      if (plan.prerequisites.includes(p.id) && !open.has(p.id)) available.push({ v: p.id, label: p.title, sub: t(HL_PLAN_STATE_KEYS[p.state]) });
    }
    const label = t('prerequisites');
    const gone = plan.prerequisites.filter(id => !available.some(p => p.v === id));
    return {
      id: 'plan-prerequisites', label, available, gone,
      control: {
        type: 'select', multi: true, id: '@id', label: '@label', options: '@choices', value: '@selected',
        act: ui.key('hlPlanTogglePrerequisite'),
      },
    };
  }
  function hlPlanSyncPrerequisites(picker, text) {
    picker.selected = planRefs(text);
    const known = new Set(picker.available.map(p => p.v));
    picker.choices = picker.available.concat(picker.selected.filter(id => !known.has(id)).map(id => ({ v: id, label: id, sub: picker.gone.includes(id) ? t('missingPrerequisite') : '' })));
  }
  inputs.hlPlanDependencies = function () {
    ui.syncDialog();
    hlPlanSyncPrerequisites(ui.dialogField('plan-prerequisites'), ui.dialogField('plan-dependencies').value);
    ui.render([]);
  };
  actions.hlPlanTogglePrerequisite = function ({ v }) {
    ui.syncDialog();
    const draft = ui.dialogField('plan-dependencies'), references = planRefs(draft.value);
    const selected = references.includes(v) ? references.filter(id => id !== v) : references.concat(v);
    const text = withPrerequisites(draft.value, selected);
    const input = document.getElementById(draft.id);
    draft.original = text;
    input.value = text;
    input.dispatchEvent(new Event('input', { bubbles: true }));
  };
  changes.hlPlanEditState = function () {
    const fields = ui.dialogState().fields;
    ui.syncDialog();
    for (const id of ['plan-why', 'plan-where']) {
      fields.find(function (f) { return f.id === id; }).value = '';
      document.getElementById(id).value = '';
    }
    ui.render([]);
  };
  actions.hlPlanEdit = function ({ id }) {
    const start = ui.route();
    const from = { route: start.route, nav: start.navSeq, topic: ui.topic()?.id };
    const stillHere = function () {
      const now = ui.route();
      return now.route === from.route && now.navSeq === from.nav && ui.topic()?.id === from.topic;
    };
    const finish = function () {
      if (!stillHere()) return;
      if (!hlPlansFresh()) { ui.toast(t('stillRefreshing')); return; }
      const base = hlBoardPlan(id);
      if (!base) { ui.toast(t('notFound')); return; }
      if (base.summary && !hlPlanFullFresh(id)) {
        return hlPlanEnsureFull(id).then(function () {
          if (!stillHere()) return;
          if (!hlPlansFresh()) { ui.toast(t('stillRefreshing')); return; }
          openPlanEditor(id);
        }, ui.fail);
      }
      openPlanEditor(id);
    };
    if (!hlPlansWhole()) {
      // Opened from the overview: read the list first, then open only if the reader is still where it asked.
      return hlPlansEnsureAll().then(function (items) {
        if (!stillHere()) return;
        // Still changing after every read: say so rather than open an editor on an outdated plan.
        if (!items || !hlPlansFresh()) { ui.toast(t('stillRefreshing')); return; }
        return finish();
      }, ui.fail);
    }
    return finish();
  };
  function openPlanEditor(id) {
    // A current whole list is the answer: a plan it does not hold is gone, whatever an older read still shows.
    const plan = hlPlansFresh() ? hlBoardPlan(id) : hlPlan(id);
    if (!plan) { ui.toast(t('notFound')); return; }
    const when = hlPlanLocalTime(plan.when);
    const doc = plan.from.doc;
    const hadDispatch = !!plan.dispatch;
    const dispatchMode = hadDispatch ? plan.dispatch.mode : 'none';
    const destination = hadDispatch ? (plan.dispatch.topic || plan.dispatch.parent || '') : '';
    const decision = plan.trail.findLast(function (step) {
      return step.what === (plan.state === 'later' ? 'reopened' : plan.state === 'doing' ? 'started' : plan.state);
    });
    const initialWhy = decision?.why || '', initialWhere = ui.readAddress(decision?.where).mid || '';
    /* A plan stays on its host, and of another host no more than its topic is known here. */
    const away = ui.away(plan.topicId);
    const options = hlPlanTopics().filter(function (topic) { return ui.away(topic.id) === away; }).map(function (topic) { return [topic.id, hlPlanPath(topic.id)]; });
    const work = [['', t('pickTopic')]].concat(options.filter(function ([id]) { return ui.topicById(id).archivedAt == null || id === plan.at; }));
    const dispatchMember = hadDispatch ? hlPlanDispatchMember(dispatchMode, destination, plan.dispatch.member || '') : null;
    if (dispatchMember && plan.dispatch.member && !dispatchMember.members.includes(plan.dispatch.member)) dispatchMember.members.push(plan.dispatch.member);
    const prerequisites = hlPlanPrerequisites(plan);
    const dependencyDraft = { id: 'plan-dependencies', label: t('dependencies'), value: plan.dependencies || '',
      control: { type: 'input', id: '@id', label: '@label', value: '@value', rows: 3, input: ui.key('hlPlanDependencies') } };
    hlPlanSyncPrerequisites(prerequisites, dependencyDraft.value);
    const handler = hlPlanHandler(plan);
    const fields = [
      { id: 'plan-title', label: t('fieldTitle'), req: true, value: plan.title },
      ...hlPlanSourceFields(plan),
      { id: 'plan-source-resource', label: t('documentResource'), placeholder: 'res:topic/…/artifacts/…', value: doc?.resource || '' },
      { id: 'plan-source-section', label: t('documentSection'), value: doc?.section || '' },
      ...textFields.map(function (key) {
        return { id: 'plan-' + key, label: t(key), area: key === 'description', placeholder: key === 'description' ? t('descriptionHint') : '', value: plan[key] || '' };
      }),
      dependencyDraft,
      prerequisites,
      { id: 'plan-when', label: t('when'), type: 'datetime-local', value: when, foot: !when && plan.when ? t('previousWhen', plan.when) : '' },
      !away && { id: 'plan-dispatch-mode', label: t('dispatchMode'), options: [['none', t('dispatchNone')], ['new', t('dispatchNew')], ['existing', t('dispatchExisting')]], value: dispatchMode, change: ui.key('hlPlanDispatch') },
      ...(hadDispatch ? [hlPlanDispatchTarget(dispatchMode, destination), dispatchMember] : []),
      { id: 'plan-state', label: t('state'), change: ui.key('hlPlanEditState'), options: Object.entries(HL_PLAN_STATE_KEYS).map(function ([v, key]) { return [v, t(key)]; }), value: plan.state },
      ...(plan.state === 'doing' ? [
        ...(handler && handler !== plan.assignee ? [{ label: t('currentHandler'), text: hlPlanName(handler) }] : []),
        ...(plan.waiting?.check ? [
          {
            label: t('externalCondition'),
            text: [plan.waiting.check.label || plan.waiting.check.op, plan.waiting.why, t(plan.waiting.check.onMet === 'wake' ? 'externalOnMetWake' : 'externalOnMetDone')].filter(Boolean).join(' · '),
            ...(plan.waiting.check.url ? {
              url: plan.waiting.check.url,
              control: { type: 'button', link: true, label: '@text', act: ui.key('hlPlanOpenExternal'), args: { url: '@url' } }
            } : {})
          },
          switchField('clearWait', false)
        ] : []),
        { id: 'plan-work', label: t('workTopic'), options: work, value: plan.at || '', change: ui.key('hlPlanWork') },
        hlPlanAssignee(plan.at, plan.assignee, true)
      ] : []),
      { id: 'plan-home', label: t('homeTopic'), options: options, value: plan.topicId },
      { id: 'plan-why', label: t('reason'), value: initialWhy },
      { id: 'plan-where', label: t('receipt'), value: initialWhere },
      switchField('pinned', plan.pinned)
    ].filter(Boolean);
    ui.dialog({ title: t('edit'), ok: t('save'), fields: fields, on: function () {
      const body = {}, title = ui.val('plan-title'), state = ui.val('plan-state'), at = ui.val('plan-work'), home = ui.val('plan-home'), why = ui.val('plan-why');
      if (!title) throw new Error(t('needTitle'));
      if (state === 'doing' && plan.state === 'doing' && !at) throw new Error(t('needWork'));
      if (state === 'dropped' && state !== plan.state && !why) throw new Error(t('needReason'));
      if (at !== (plan.at || '') && state !== 'doing' && at) throw new Error(t('workOnlyDoing'));
      if (title !== plan.title) body.title = title;
      if (state !== plan.state) body.state = state;
      if (state === 'doing' && at && at !== plan.at) body.at = at;
      const assignee = ui.val('plan-assignee');
      if (plan.state === 'doing' && state === 'doing' && assignee && (assignee !== plan.assignee || body.at)) body.member = assignee;
      if (home !== plan.topicId) body.topic = home;
      const date = ui.val('plan-when');
      const resource = ui.val('plan-source-resource'), section = ui.val('plan-source-section');
      if (section && !resource) throw new Error(t('needDocumentResource'));
      if (resource !== (doc?.resource || '') || section !== (doc?.section || '')) {
        body.doc = resource ? { resource: resource, ...(section ? { section: section } : {}) } : null;
      }
      if (date !== when) body.when = date ? new Date(date).toISOString() : '';
      const mode = ui.val('plan-dispatch-mode');
      const starting = state === 'doing' && plan.state !== 'doing';
      if (away) {
        if (starting) body.at = plan.topicId;
      } else if (mode === 'none') {
        if (starting) body.dispatch = { mode: 'new' };
        else if (hadDispatch) body.dispatch = null;
      } else {
        const target = ui.val('plan-dispatch-target'), memberId = ui.val('plan-dispatch-member');
        if (starting || mode !== dispatchMode || target !== destination || memberId !== (plan.dispatch?.member || '')) {
          if (mode === 'existing' && !target) throw new Error(t('needDispatchTopic'));
          body.dispatch = { mode: mode, ...(target ? { [mode === 'existing' ? 'topic' : 'parent']: target } : {}), ...(memberId ? { member: memberId } : {}) };
        }
      }
      for (const key of textFields) {
        const value = ui.val('plan-' + key);
        const original = plan[key] || '';
        if (value !== (key === 'description' ? original.replace(/\r\n?/g, '\n') : original)) body[key] = value;
      }
      if (dependencyDraft.value !== (plan.dependencies || '')) body.dependencies = dependencyDraft.value;
      const pinnedOn = fields.find(function (f) { return f.id === 'plan-pinned'; })?.value === true;
      if (pinnedOn !== !!plan.pinned) body.pinned = pinnedOn;
      const clearWaitOn = fields.find(function (f) { return f.id === 'plan-clearWait'; })?.value === true;
      if (clearWaitOn && plan.waiting?.check && state === 'doing') body.waiting = null;
      if (why && (why !== initialWhy || state !== plan.state)) { body.why = why; body.state = state; }
      const where = ui.val('plan-where');
      if (where && (where !== initialWhere || state !== plan.state)) { body.where = where; body.state = state; }
      if (Object.keys(body).length) {
        return hlPlanPatch(id, body);
      }
      ui.render('hlPlans');
    } });
  };
  actions.hlPlanOpenExternal = function ({ url }) {
    if (typeof url === 'string' && /^https?:\/\//i.test(url)) window.open(url, '_blank', 'noopener,noreferrer');
  };
  actions.hlPlanDrop = function ({ id }) {
    ui.dialog({ title: t('dlgDropTitle', hlPlan(id).title), text: t('dropHelp'), ok: t('drop'), danger: true,
      fields: [{ id: 'plan-drop-why', label: t('fieldWhy'), area: true, req: true }],
      on: function () {
        const why = ui.val('plan-drop-why');
        if (!why) throw new Error(t('needReason'));
        return hlPlanPatch(id, { state: 'dropped', why: why });
      } });
  };

  return {
    models, actions, inputs, changes,
    /* An item address beside a conversation asks the workbench panel to reveal that plan. */
    select(id, context) {
      const item = context && context.item;
      if (!item) return;
      HL_PLANS.jump = { id: item, after: context.after };
      if (hlPlansFresh() && !HL_PLANS.dirty) {
        if (ui.shown('plans')) {
          const jump = hlPlansReveal();
          ui.render('hlPlans');
          scheduleJumpScroll(jump);
        }
        return;
      }
      HL_PLANS.dirty = true;
      if (ui.shown('plans')) hlPlansQueue(0);
    },
    update() {
      const id = ui.topic()?.id || '';
      if (id && ui.shown('overview') && !ui.cant(id, 'plans.list') && (HL_OVERVIEW.topicId !== id || (HL_OVERVIEW.dirty && HL_OVERVIEW.timer === null))) {
        if (HL_OVERVIEW.topicId !== id) {
          HL_OVERVIEW.items = null;
          HL_OVERVIEW.inflight = null;
          syncRows(HL_OVERVIEW_ROW, []);
        }
        hlOverviewQueue(id, 0);
      }
    },
    events: {
      plans: hlPlansPush,
      'push.connected': hlPlansReconnected,
    },
    dispose() {
      clearTimeout(HL_PLANS_TIMER);
      clearTimeout(HL_CLOSED.timer);
      clearTimeout(HL_OVERVIEW.timer);
    }
  };
}
