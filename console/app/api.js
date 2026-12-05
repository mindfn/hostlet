/* Data layer: reads over fetch, pushes over server-sent events. Everything the pages show is in HL. */
'use strict';
const HL = { topics: new Map(), trash: [], members: [], adapters: [], mentions: [], owner: { id: 'owner', kind: 'person', name: '', handle: 'me', enabled: true }, busy: {}, drafts: [], notices: [], mutedNotices: [], topic: null, ready: false };
/* What is open on screen (popups): kept where the engine watches, so opening and closing draws only what changed. */
const HU = pdlTrack({ pop: null, inbox: false, rulesStage: 0, extQ: { plugins: '' }, extSel: { plugins: '' }, extCatalogLimit: 20, reply: null, quote: '', composeRefs: {}, topicQ: '', topicTag: '', newText: localStorage.getItem('hostlet.newDraft') || '', newSending: false, newParent: '', newFrom: null, mainTabs: {}, runSessionKey: '', runSessionTopic: '', hiddenViewNotices: {} }, 'HU');
/* What a person sees fail here (a request refused, a script error) is told to the host, which writes it to its log:
   a member asked to look into it reads the same thing, and can call the same route again. */
function hlReport(kind, message) { try { fetch('/api/console/report', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ kind: kind, message: String(message).slice(0, 600), where: location.hash || '#' }) }).catch(function () {}); } catch (e) { /* telling the host must never be what breaks the page */ } }
ENGINE_PARTS.report = hlReport;
/* Keyed row stores for execution panel and inbox (strictly follow tracked-source invariant). */
const HL_RUN_MEMBER_ROW = pdlKeyed('hlRunMember');
const HL_RUN_JOB_ROW = pdlKeyed('hlRunJob');
const HL_RUN_MEMBER_SNAP = new Map(), HL_RUN_JOB_SNAP = new Map();
function hlRunTouchMember(memberId) { if (memberId) HL_RUN_MEMBER_ROW.touch('m:' + memberId); }
function hlRunTouchAll() { HL_RUN_MEMBER_ROW.touchAll(); HL_RUN_JOB_ROW.touchAll(); }
function hlRunSyncParticipants(participants) {
  const seen = new Set();
  for (const p of (participants || [])) {
    const k = 'm:' + p.memberId, j = JSON.stringify(p);
    seen.add(k);
    if (HL_RUN_MEMBER_SNAP.get(k) !== j) {
      HL_RUN_MEMBER_SNAP.set(k, j);
      HL_RUN_MEMBER_ROW.touch(k);
    }
  }
  for (const k of Array.from(HL_RUN_MEMBER_SNAP.keys())) {
    if (!seen.has(k)) { HL_RUN_MEMBER_SNAP.delete(k); HL_RUN_MEMBER_ROW.touch(k); }
  }
}
function hlRunSyncJobs(jobs) {
  const seen = new Set();
  for (const job of (jobs || [])) {
    const k = String(job.id), j = JSON.stringify(job);
    seen.add(k);
    if (HL_RUN_JOB_SNAP.get(k) !== j) {
      HL_RUN_JOB_SNAP.set(k, j);
      HL_RUN_JOB_ROW.touch(k);
    }
  }
  for (const k of Array.from(HL_RUN_JOB_SNAP.keys())) {
    if (!seen.has(k)) { HL_RUN_JOB_SNAP.delete(k); HL_RUN_JOB_ROW.touch(k); }
  }
}
const HL_INBOX_ROW = pdlKeyed('hlInboxRow');
const HL_INBOX_EDIT = pdlKeyed('hlInboxEdit');
const HL_INBOX_SENDING = pdlKeyed('hlInboxSending');
const HL_INBOX_SNAP = new Map();
function hlInboxTouchAll() { HL_INBOX_ROW.touchAll(); }
const HL_STREAM_ROW = pdlKeyed('hlStreamRow');
let HL_STREAM_FAST = false, HL_STREAM_DIRTY = false, HL_MEMBERS_VER = 0, HL_OWNER_VER = 0;
function hlStreamMarkDirty() { HL_STREAM_DIRTY = true; HL_STREAM_FAST = false; }
function hlStreamTouch(mid) { if (mid) HL_STREAM_ROW.touch(mid); }
function hlStreamTouchFast(mid) {
  if (mid) HL_STREAM_ROW.touch(mid);
  if (!HL_STREAM_DIRTY) HL_STREAM_FAST = true;
}
function hlStreamTouchAll() {
  hlStreamMarkDirty();
  HL_STREAM_ROW.touchAll();
}
function hlDraftHasContent(d) {
  return !!(d && typeof d !== 'string' && (String(d.text || '').trim() || (Array.isArray(d.refs) && d.refs.length)));
}
function hlInboxSync() {
  const seen = new Set();
  const put = function (k, entry, extra) {
    seen.add(k);
    const snap = JSON.stringify(extra !== undefined ? [entry, extra] : entry);
    if (HL_INBOX_SNAP.get(k) !== snap) {
      HL_INBOX_SNAP.set(k, snap);
      if (!HL_INBOX_ROW.set(k, entry)) HL_INBOX_ROW.touch(k);
    }
  };
  for (const m of (HL.cards || [])) {
    const c = typeof hlCardOf === 'function' ? hlCardOf(m) : null;
    if (!c) continue;
    const ck = typeof hlCardKey === 'function' ? hlCardKey(m.id, c.ask) : m.id;
    put('c:' + ck, m, typeof HLC !== 'undefined' ? [HLC.draft[ck], !!HLC.busy[ck]] : undefined);
  }
  for (const m of (HL.mentions || [])) put('m:' + m.messageId, m);
  for (const d of (HL.drafts || [])) {
    if (!hlDraftHasContent(d)) continue;
    const cachedAttachments = hlReadCachedAttachments(d.topicId).map(function (file) {
      return { path: file.path };
    });
    put('d:' + d.topicId, { ...d, cachedAttachments: cachedAttachments });
  }
  for (const n of (HL.notices || [])) put('n:' + n.id, n);
  for (const k of Array.from(HL_INBOX_SNAP.keys())) {
    if (!seen.has(k)) { HL_INBOX_SNAP.delete(k); HL_INBOX_ROW.delete(k); }
  }
}
function hlFetch(method, path, body, signal) {
  return hlRequest(method, path, { headers: body ? { 'content-type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined, signal: signal });
}
let hlFilePickerOpen = false;
async function hlPickFileSources({ title, accept = '', multiple = false } = {}, signal) {
  if (hlFilePickerOpen || signal?.aborted) return [];
  const address = location.hash;
  hlFilePickerOpen = true;
  try {
    const sources = webLocalConsole()
      ? await hlFetch('POST', '/api/console/files/pick', { title, accept, multiple })
      : (await PLATFORM.selectFiles({ accept, multiple })).map(function (file) { return { file }; });
    return location.hash === address && !signal?.aborted ? sources : [];
  } finally {
    hlFilePickerOpen = false;
  }
}
function hlRequest(method, path, request) {
  return span('http.client', { method: method }, function (traceparent) {
    if (traceparent && new URL(path, location.origin).origin === location.origin) {
      request = { ...request, headers: new Headers(request.headers) };
      request.headers.set('traceparent', traceparent);
    }
    return fetch(path, { ...request, method })
      .then(function (res) {
        return res.json().catch(function () { return {}; }).then(function (data) { if (!res.ok) { const msg = data.i18n && typeof tcText === 'function' ? tcText(data.i18n, data.error || res.statusText) : (data.error || res.statusText); hlReport('request', method + ' ' + path + ' → ' + res.status + ' ' + (data.error || res.statusText)); throw Object.assign(new Error(msg), { status: res.status, i18n: data.i18n }); } return data; }); },
        function (e) { if (!request.signal?.aborted) hlReport('request', method + ' ' + path + ' → ' + tc('hl.common.networkFail', (e && e.message) || e)); throw e; });
  });
}
window.addEventListener('error', function (e) { hlReport('script', (e.message || '') + (e.filename ? ' @ ' + e.filename.replace(location.origin, '') + ':' + e.lineno : '')); });
window.addEventListener('unhandledrejection', function (e) { const r = e.reason; hlReport('script', 'unhandled: ' + ((r && (r.stack || r.message)) || r)); });
function hlFail(error) { toast(error && error.i18n && typeof tcText === 'function' ? tcText(error.i18n, error.message) : String((error && error.message) || error)); }
function hlMember(id) { return HL.members.find(function (m) { return m.id === id; }); }
function hlSetOwner(owner) {
  if (HL.owner.handle !== owner.handle || HL.owner.name !== owner.name || HL.owner.avatarPath !== owner.avatarPath) {
    HL_OWNER_VER++;
    hlMdInvalidate();
    if (typeof HL_NAV_ROW !== 'undefined') HL_NAV_ROW.touchAll();
    hlInboxTouchAll();
    hlStreamTouchAll();
  }
  Object.assign(HL.owner, { avatarPath: undefined }, owner);
}
function hlTopic(id) { return HL.topics.get(id); }
function hlRememberTopic(topic) {
  const prev = HL.topics.get(topic.id);
  const oldParent = prev?.parentId;
  if (topic.deletedAt != null) HL.topics.delete(topic.id);
  else HL.topics.set(topic.id, topic);
  const changed = !prev || prev.title !== topic.title || prev.pinned !== topic.pinned || prev.archivedAt !== topic.archivedAt
    || prev.parentId !== topic.parentId || prev.lastActiveAt !== topic.lastActiveAt || prev.deletedAt !== topic.deletedAt;
  if (changed) {
    if (typeof hlNavTouchPath === 'function') {
      hlNavTouchPath(topic.id);
      if (oldParent && oldParent !== topic.parentId) hlNavTouchPath(oldParent);
    }
  }
}
/* A response issued before a deletion can still be in flight when the push arrives. */
const HL_DELETED = new Set();
function hlMarkDeletedRefs(m) {
  if (HL_DELETED.has(m.replyTo)) m.replyToDeleted = true;
  if (HL_DELETED.has(m.thread)) m.threadDeleted = true;
  return m;
}
function hlVisibleMessages(items) { return items.filter(function (m) { return !HL_DELETED.has(m.id); }).map(hlMarkDeletedRefs); }
function hlVisibleUnread(items) { return items.filter(function (m) { return !HL_DELETED.has(m.messageId); }); }
function hlQueuedRetries(items, live) {
  return Object.fromEntries((items || []).filter(function (item) {
    return !HL_DELETED.has(item.replyId) && !live[item.replyId];
  }).map(function (item) { return [item.replyId, item]; }));
}
function hlUpdateMessage(t, m) {
  if (HL_DELETED.has(m.id)) return false;
  const at = t.messages.findIndex(function (was) { return was.id === m.id; });
  const current = t.live[m.id]?.turnId || t.messages[at]?.turnId;
  if (current && current !== m.turnId) return false;
  hlMarkDeletedRefs(m);
  if (at >= 0) t.messages[at] = m;
  else {
    const loadedFloor = (t.chatView || 'floors') === 'floors' && m.thread && t.messages.some(function (was) { return was.id === m.thread || was.thread === m.thread; });
    if (m.seq == null || (t.before != null && m.seq < t.before && !loadedFloor)) return false;
    const next = t.messages.findIndex(function (was) { return was.seq > m.seq; });
    t.messages.splice(next < 0 ? t.messages.length : next, 0, m);
  }
  if (typeof hlChatFindSettled === 'function') hlChatFindSettled(m);
  return true;
}
function hlMsgRemoved(d) {
  if (HL_DELETED.has(d.id)) return;
  HL_DELETED.add(d.id);
  const t = HL.topic;
  if (t && t.id === d.topicId) {
    hlSyncChanged(t);
    hlStreamMarkDirty();
    t.messages = hlVisibleMessages(t.messages);
    delete t.live[d.id];
    delete t.queuedRetries?.[d.id];
    Object.values(t.live).forEach(hlMarkDeletedRefs);
    t.unread = hlVisibleUnread(t.unread);
    let targetCleared = false;
    if (HU.quote === d.id) { HU.quote = ''; targetCleared = true; }
    if (HU.floor && (HU.floor.mid === d.id || HU.floor.thread === d.id)) { HU.floor = null; targetCleared = true; }
    if (targetCleared && typeof hlSyncDraftTarget === 'function') hlSyncDraftTarget(t);
    if (typeof hlTrajForgetMid === 'function') hlTrajForgetMid(d.id);
    else { if (HU.trajFocus === d.id) { HU.trajFocus = ''; HU.trajPick = ''; } }
    t.run?.jobs.forEach(function (job) { if (job.messageId === d.id) { hlRunJobMessage(job); HL_RUN_JOB_ROW.touch(job.id); } });
  }
  HL.cards = hlVisibleMessages(HL.cards);
  delete HLC.draft[d.id];
  delete HLC.busy[d.id];
  HL.mentions = hlVisibleUnread(HL.mentions);
  hlInboxSync();
}
function hlRunner(byTopic, topicId, memberId, running) {
  const ids = byTopic[topicId] || [];
  if (running) {
    if (!ids.includes(memberId)) byTopic[topicId] = ids.concat(memberId).sort();
  } else {
    const rest = ids.filter(function (id) { return id !== memberId; });
    if (rest.length) byTopic[topicId] = rest; else delete byTopic[topicId];
  }
}
/* The instance list is read whole when it changes. A slower snapshot must not overwrite newer turn events. */
let HL_BUSY_N = 0, HL_TURN_N = 0;
function hlBusy() {
  const n = ++HL_BUSY_N, turn = HL_TURN_N;
  return hlFetch('GET', '/api/instances').then(function (list) {
    if (n !== HL_BUSY_N) return;
    HLP.instances = list;
    if (turn !== HL_TURN_N) return;
    const busy = {};
    list.forEach(function (i) { if (i.busy) hlRunner(busy, i.topicId, i.memberId, true); });
    HL.busy = busy;
  });
}
const HL_TRASH_KEEP = 'topics.trashKeepDays';
function hlConfigGroup(scope) { return HLP.config?.groups?.find(function (group) { return group.scope === scope; }) || null; }
function hlRegistrationGroup(group, registration) {
  if (!group) return null;
  const fields = group.fields.filter(function (field) { return field.registration === registration; });
  const runtime = registration === 'runtime';
  const steps = runtime ? [] : group.steps;
  if (!fields.some(function (field) { return !field.hidden; }) && !steps?.length) return null;
  return Object.assign({}, group, { fields: fields, steps: steps, variants: runtime ? undefined : group.variants,
    stateKey: runtime ? group.scope + ':runtime' : group.scope });
}
function hlConfigField(scope, key) { return hlConfigGroup(scope)?.fields?.find(function (field) { return field.key === key; }) || null; }
function hlConfigApply(config) {
  HLP.config = config;
  if (typeof CF_STATES !== 'undefined') {
    CF_STATES.forEach(function (state, scope) {
      const group = hlConfigGroup(state.detail?.scope || scope);
      if (!group) return;
      Object.keys(state.draft || {}).forEach(function (key) {
        const field = group.fields.find(function (one) { return one.key === key; });
        if (!field) return;
        const current = field.kind === 'secret' ? (field.hasValue ? '1' : '') : field.value == null ? '' : typeof field.value === 'object' ? JSON.stringify(field.value) : String(field.value);
        if (String(state.draft[key] ?? '') === current) delete state.draft[key];
      });
      if (state.mapRows && typeof pcfMapParse === 'function') {
        state.mapRows.forEach(function (rows, key) {
          const field = group.fields.find(function (one) { return one.key === key && one.kind === 'map'; });
          if (!field) return;
          const base = pcfMapParse(field.value == null ? '{}' : typeof field.value === 'object' ? JSON.stringify(field.value) : String(field.value));
          if (rows.length === base.length && rows.every(function (r, i) { return String(r.k ?? '') === base[i].k && String(r.v ?? '') === base[i].v; })) {
            state.mapRows.delete(key);
          }
        });
      }
    });
  }
}
function hlConfigRefresh() {
  return hlFetch('GET', '/api/config').then(function (config) { hlConfigApply(config); return config; });
}
let HL_APPROVAL_OPS_READ = 0;
function hlApprovalOpsRead() {
  const read = ++HL_APPROVAL_OPS_READ;
  return hlFetch('GET', '/api/approvals/ops').then(function (data) {
    if (read !== HL_APPROVAL_OPS_READ) return;
    HLP.approvalOps = data;
    hlDrawSoon();
    return data;
  }, function (error) {
    if (read === HL_APPROVAL_OPS_READ && error && error.status !== 404) hlFail(error);
  });
}
function hlTrashDays() { return hlConfigField('settings', HL_TRASH_KEEP)?.value; }
let HL_TRASH_READ = 0;
function hlTrashRead() {
  // Static console files can be refreshed before the host has restarted with its new routes.
  if (hlTrashDays() === undefined) return;
  const read = ++HL_TRASH_READ;
  return hlFetch('GET', '/api/trash').then(function (rows) {
    if (read !== HL_TRASH_READ) return;
    HL.trash = rows;
    hlDrawSoon();
  }, function (error) { if (read === HL_TRASH_READ) hlFail(error); });
}
function hlApplyLang(lang) {
  const next = lang === 'en' ? 'en' : 'zh';
  const changed = S.lang !== next;
  S.lang = next;
  if (typeof document !== 'undefined' && document.documentElement) document.documentElement.lang = next === 'en' ? 'en' : 'zh-CN';
  if (changed) {
    if (typeof hlMdInvalidate === 'function') hlMdInvalidate();
    if (typeof renderForget === 'function') renderForget();
  }
  return changed;
}
function hlSyncLang(config) {
  const entry = config?.entries?.find(function (e) { return e.key === 'host.lang'; });
  return entry ? hlApplyLang(entry.value) : false;
}
function hlApplyI18n(data) {
  if (!data) return;
  if (data.packs && typeof defineI18n === 'function') {
    Object.keys(data.packs).forEach(function (l) { defineI18n(l, data.packs[l]); });
  }
  if (data.lang) hlApplyLang(data.lang);
}
function hlLoadShared() {
  return Promise.all([hlNavStart(), hlFetch('GET', '/api/members'), hlFetch('GET', '/api/config'), hlFetch('GET', '/api/owner'), hlFetch('GET', '/api/drafts'), hlFetch('GET', '/api/notices'), hlFetch('GET', '/api/notices/muted'), hlFetch('GET', '/api/i18n').catch(function () { return null; }), hlBusy(), hlPluginIndexStart()])
    .then(function ([, members, config, owner, drafts, notices, mutedNotices, i18nData]) { Object.assign(HL, { members, drafts, notices, mutedNotices, ready: true }); hlSetOwner(owner); hlConfigApply(config); hlApplyI18n(i18nData); hlSyncLang(config); hlInboxSync(); return hlTrashRead(); });
}
/* What a topic's page shows beyond its channel: its description, what it uses, and the directories that can be looked at. */
function hlTopicViewAvailability(id) {
  const main = hlEffectiveMain(id);
  const views = hlViewEntries('panel', id).map(function (view) { return view.id; });
  return JSON.stringify([main, hlTopicViewSpec(id)?.panel, views]);
}
function hlAboutRead(id) {
  const topic = HL.topic, none = function () { return []; };
  if (topic?.id !== id) return Promise.resolve();
  const reading = topic.aboutReading = {};
  return Promise.all([hlFetch('GET', '/api/topics/' + id + '/about'), hlFetch('GET', '/api/topics/' + id + '/caps'), hlFetch('GET', '/api/topics/' + id + '/roots').catch(none)])
    .then(function (r) {
      if (HL.topic !== topic || topic.aboutReading !== reading) return;
      const views = hlTopicViewAvailability(id);
      HL.about = { id: id, about: r[0], caps: r[1], roots: r[2] };
      if (S.route === 'chat' && views !== hlTopicViewAvailability(id)) hlPanelApplyTopic(id);
      render(true);
    }, function () {});
}
function hlParticipantsRead(topic) {
  const reading = topic.participantsReading = {};
  return hlFetch('GET', '/api/topics/' + topic.id + '/participants').catch(function () { return null; }).then(function (participants) {
    if (HL.topic !== topic || topic.participantsReading !== reading) return;
    delete topic.participantsReading;
    topic.participants = participants;
    hlRunSyncParticipants(participants);
    render(true);
  });
}
function hlRunJobActive(job) { return job.status === 'starting' || job.status === 'running'; }
function hlRunJobMessage(job) {
  if (job.messageDeleted || HL_DELETED.has(job.messageId)) {
    job.messageDeleted = true;
    delete job.address;
  }
  return job;
}
/* The topic status snapshot covers unopened and empty topics. Only active topics need job details outside Execution. */
function hlRunRefreshJobs(change) {
  const topic = HL.topic;
  if (topic && S.route === 'chat' && (hlViewShown('run') || change?.status || topic.run?.liveByMessage?.size ||
      HL_NAV.state.own(hlNavPath(topic.id)).runningJobs)) return hlRunReadJobs();
}
/* Only fetch history the user has opened. One extra finished job tells the shared list tail whether it can advance. */
const HL_RUN_JOB_PAGE = 20;
function hlRunReadJobs(more, target) {
  const topic = HL.topic;
  if (!topic || S.route !== 'chat') return;
  const history = hlViewShown('run'), run = topic.run ??= { jobs: [] }, previous = run.reading;
  if (!history && (more || target)) return;
  if (target && previous?.history) {
    previous.target = target;
    return previous.done;
  }
  if (more && (!run.before || previous)) return previous?.done;
  const pages = more ? run.pages + 1 : Math.max(1, run.pages || 0, previous?.pages || 0);
  const reading = run.reading = { history: history, pages: history ? pages : 0, target: history && (target || previous?.target) };
  if (more) render(true);
  const path = '/api/jobs?topic=' + encodeURIComponent(topic.id) + (history ? '&history=true&limit=' + (HL_RUN_JOB_PAGE + 1) : '');
  const current = () => HL.topic === topic && S.route === 'chat' && hlViewShown('run') === history;
  reading.done = (async function () {
    const jobs = new Map((more ? run.jobs : []).map(function (row) { return [row.id, row]; }));
    let before = more ? run.before : null, count = more ? run.pages : 0;
    try {
      do {
        const rows = await hlFetch('GET', path + (before ? '&before=' + encodeURIComponent(before) : ''));
        if (!current()) return;
        if (run.reading !== reading) return run.reading?.done;
        let finished = 0, last = null;
        for (const row of rows) {
          if (row.topicId !== topic.id || (!history && !hlRunJobActive(row))) continue;
          if (!hlRunJobActive(row)) {
            if (++finished > HL_RUN_JOB_PAGE) break;
            last = row.id;
          }
          jobs.set(row.id, hlRunJobMessage(row));
        }
        before = finished > HL_RUN_JOB_PAGE ? last : null;
        count++;
      } while (before && (count < reading.pages || (reading.target && !jobs.has(reading.target))));
      run.jobs = [...jobs.values()].map(hlRunJobMessage);
      if (history) {
        run.pages = count;
        run.before = before;
      }
    } catch (error) {
      if (!current() || run.reading !== reading) return;
      if (!more && !count && (history || error.status === 404)) {
        run.jobs = [];
        run.pages = 0;
        run.before = null;
      }
    } finally {
      if (run.reading === reading) {
        delete run.reading;
        if (current()) {
          run.liveByMessage = new Map(run.jobs.filter((job) => hlRunJobActive(job) && job.messageId)
            .map((job) => [job.messageId, job]));
          hlStreamMarkDirty();
          hlRunSyncJobs(run.jobs);
          render(true);
        }
      }
    }
  })();
  return reading.done;
}
function hlRunMembersId(topic) { return 'hl-run-members-' + topic.id; }
function hlRunSessionKey(id) { return id == null ? 'unknown' : 'session:' + id; }
function hlRunSessionFoldKey(topic, memberId, key) { return hlRunMembersId(topic) + '-' + memberId + '-' + encodeURIComponent(key); }
function hlTurnSessionPath(topic, memberId, sessionId) {
  const filter = sessionId == null ? '&withoutSession=true' : '&sessionId=' + encodeURIComponent(sessionId);
  return '/api/topics/' + topic.id + '/turns?memberId=' + encodeURIComponent(memberId) + filter + '&limit=50&summary=true';
}
function hlRunSessionOpen(topic, participant, key) {
  return S.folds[hlRunSessionFoldKey(topic, participant.memberId, key)] ?? (!!participant.sessionId && key === hlRunSessionKey(participant.sessionId));
}
function hlTurnId(turn) { return turn?.id || turn?.turnId || turn?.replyId || turn?.messageId; }
function hlTurnRecords(topic) {
  const records = { ...topic.runTurns, ...topic.traceTurns };
  for (const [id, turn] of Object.entries(topic.turns)) records[id] = { ...records[id], ...turn };
  return records;
}
function hlRunTurnsBySession(topic, participant) {
  const id = participant.memberId, current = participant.sessionId || null, groups = new Map();
  function add(sessionId, turn) {
    if (!groups.has(sessionId)) groups.set(sessionId, []);
    groups.get(sessionId).push(turn);
  }
  const records = hlTurnRecords(topic);
  for (const turn of Object.values(records)) {
    if (turn.memberId !== id || (turn.endedAt == null && hlTurnId(topic.live[turn.replyId]) === hlTurnId(turn))) continue;
    add(turn.sessionId || (turn.status === 'running' ? current : null), turn);
  }
  for (const turn of Object.values(topic.live)) {
    const record = records[hlTurnId(turn)];
    if (turn.memberId !== id || record?.endedAt != null) continue;
    add(turn.sessionId || record?.sessionId || current, turn);
  }
  return groups;
}
function hlRunSessionTurnsRead(topic, memberId, session, known) {
  const count = session.turnCount;
  if (known >= count) return;
  const id = session.sessionId, key = hlRunSessionFoldKey(topic, memberId, hlRunSessionKey(id));
  const reads = topic.runTurnReads ??= new Map();
  const previous = reads.get(key);
  if (previous?.count === count && (previous.state !== 'failed' || previous.expansion === topic.runExpansion)) {
    /* A reopened row may already be using the request in flight. */
    previous.expansion = topic.runExpansion;
    return;
  }
  const reading = { count: count, expansion: topic.runExpansion, state: 'loading' };
  reads.set(key, reading);
  return hlFetch('GET', hlTurnSessionPath(topic, memberId, id)).catch(function () { return null; }).then(function (turns) {
    if (HL.topic !== topic || reads.get(key) !== reading) return;
    reading.state = turns ? 'loaded' : 'failed';
    /* Pushes may have already delivered a newer state for one of these turns. */
    const ended = new Set(Object.values(topic.turns).filter(function (turn) { return turn.endedAt != null; }).map(function (turn) { return turn.id; }));
    turns?.forEach(function (turn) {
      if (turn.endedAt == null && ended.has(turn.id)) return;   /* a silent turn may have ended on a different reply */
      (topic.runTurns ??= {})[hlTurnId(turn)] = turn;
    });
    hlRunTouchMember(memberId);
    render(true);
  });
}
function hlTraceRead(topic, key) {
  const reads = topic.traceReads ??= new Map();
  if (reads.has(key)) return;
  const reading = {}, session = hlSessParts(key);
  reads.set(key, reading);
  const path = hlTurnSessionPath(topic, session.memberId, hlSessId(session.sessionKey));
  return hlFetch('GET', path + '&detail=true').then(function (turns) {
    if (HL.topic !== topic || reads.get(key) !== reading) return;
    const records = topic.traceTurns ??= {};
    for (const turn of turns) {
      if (turn.endedAt == null && topic.turns[turn.id]?.endedAt != null) continue;
      records[turn.id] = turn;
    }
    render(true);
  }, function (error) {
    if (reads.get(key) !== reading) return;
    reads.delete(key);
    if (HL.topic === topic) hlFail(error);
  });
}
function hlTurnInputRead(topic, turn) {
  if (!turn?.inputPreview || turn.inputText !== undefined) return;
  const reads = topic.turnInputs ??= new Map(), id = hlTurnId(turn);
  if (reads.has(id)) return;
  const read = {};
  reads.set(id, read);
  return hlFetch('GET', '/api/topics/' + topic.id + '/turns/' + encodeURIComponent(id) + '/input').then(function (result) {
    read.text = result.inputText;
    if (HL.topic === topic && reads.get(id) === read) { hlStreamMarkDirty(); hlDrawSoon(); }
  }, function (error) {
    read.failed = true;
    if (HL.topic === topic && reads.get(id) === read) { hlStreamMarkDirty(); hlFail(error); hlDrawSoon(); }
  });
}
function hlRetryPartsRead(topic, message) {
  const reads = topic.retryPartsReads ??= new WeakMap();
  if (reads.has(message)) return;
  const read = {};
  reads.set(message, read);
  return hlFetch('GET', '/api/topics/' + topic.id + '/messages/' + encodeURIComponent(message.id)).then(function (full) {
    if (HL.topic !== topic || HL_DELETED.has(message.id) || !topic.messages.includes(message)) return;
    hlUpdateMessage(topic, full);
    hlStreamMarkDirty();
    hlDrawSoon();
  }, function (error) {
    read.failed = true;
    if (HL.topic === topic && topic.messages.includes(message)) { hlStreamMarkDirty(); hlFail(error); hlDrawSoon(); }
  });
}
const HL_RUN_QUOTAS = new Map();
const HL_RUN_QUOTA_AGE = 30000;
function hlRunQuotaFingerprint(member) { return JSON.stringify([member.id, member.adapter, member.key, member.options, member.env, member.loggedIn]); }
function hlRunQuotaAllowed(member) {
  return member && (!('loggedIn' in member) || member.loggedIn === true) && HLP.adapters?.find(function (a) { return a.name === member.adapter; })?.capabilities.quota;
}
function hlRunQuotaRead(member, force) {
  if (!hlRunQuotaAllowed(member)) return;
  const fingerprint = hlRunQuotaFingerprint(member), previous = HL_RUN_QUOTAS.get(member.id);
  const same = previous?.fingerprint === fingerprint;
  if (same && (previous.until === Infinity || (!force && previous.until > Date.now()))) return;
  const entry = { fingerprint: fingerprint, until: Infinity, windows: same ? previous.windows : [] };
  HL_RUN_QUOTAS.set(member.id, entry);
  hlRunTouchMember(member.id);
  hlDrawSoon();
  const account = 'loggedIn' in member;
  const path = '/api/adapters/' + encodeURIComponent(member.adapter) + '/quota?' + (account ? 'key=' : 'member=') + encodeURIComponent(member.id);
  return hlFetch('GET', path).catch(function () { return []; }).then(function (windows) {
    const current = account ? HLP.keys.find(function (item) { return item.id === member.id; }) : hlMember(member.id);
    if (HL_RUN_QUOTAS.get(member.id) !== entry) return;
    if (!current || hlRunQuotaFingerprint(current) !== fingerprint) { HL_RUN_QUOTAS.delete(member.id); return; }
    entry.windows = windows;
    entry.until = Date.now() + HL_RUN_QUOTA_AGE;
    hlRunTouchMember(member.id);
    hlDrawSoon();
  });
}
function hlRunQuotaWindows(member) {
  if (!hlRunQuotaAllowed(member)) return [];
  const entry = HL_RUN_QUOTAS.get(member.id);
  return entry?.fingerprint === hlRunQuotaFingerprint(member) ? entry.windows : [];
}
function hlRunQuotaLoading(member) {
  if (!hlRunQuotaAllowed(member)) return false;
  const entry = HL_RUN_QUOTAS.get(member.id);
  return entry?.fingerprint === hlRunQuotaFingerprint(member) && entry.until === Infinity;
}
function hlMembersShown() { return S.route === 'members' || S.route === 'member'; }
function hlQuotaListShown() { return hlMembersShown(); }
const HL_VISIBLE_MEMBER_QUOTAS = new WeakSet();
function hlReadMemberQuota(el) {
  const member = hlMember(el.dataset.memberQuota);
  if (member && HLP.adapters?.find(function (a) { return a.name === member.adapter; })?.capabilities.quota) hlRunQuotaRead(member);
}
nearView('[data-member-quota]', function (el, visible) {
  if (visible) {
    HL_VISIBLE_MEMBER_QUOTAS.add(el);
    if (hlQuotaListShown()) hlReadMemberQuota(el);
  } else HL_VISIBLE_MEMBER_QUOTAS.delete(el);
}, 0);
function hlRefreshVisibleMemberQuotas() {
  if (!hlQuotaListShown()) return;
  document.querySelectorAll('[data-member-quota]').forEach(function (el) {
    if (HL_VISIBLE_MEMBER_QUOTAS.has(el)) hlReadMemberQuota(el);
  });
}
/* The workbench and its member rows use the ordinary tab and fold state. A redraw alone never starts another read. */
let HL_RUN_VIEW = null, HL_RUN_HISTORY = false;
function hlRunViewChanged() {
  const topic = S.route === 'chat' ? HL.topic : null, history = !!topic && hlViewShown('run');
  const newlyShown = topic !== HL_RUN_VIEW || history !== HL_RUN_HISTORY;
  if (newlyShown) {
    HL_RUN_VIEW = topic;
    HL_RUN_HISTORY = history;
    if (topic) {
      hlRunRefreshJobs();
      if (history && !HLP.adapters) hlAdaptersRead().then(hlDrawSoon, function () {});
    }
  }
  if (!history) return;
  const list = hlRunMembersId(topic), key = S.folds[FOLD_ROW + list];
  if (topic.runExpansion?.key !== key) topic.runExpansion = { key: key };
  const expanded = topic.participants?.find(function (p) { return rowOpen(list, 'm:' + p.memberId); });
  if (!expanded) return;
  const groups = hlRunTurnsBySession(topic, expanded);
  for (const session of expanded.sessions) {
    if (hlRunSessionOpen(topic, expanded, hlRunSessionKey(session.sessionId))) {
      hlRunSessionTurnsRead(topic, expanded.memberId, session, groups.get(session.sessionId)?.length || 0);
    }
  }
  const member = !expanded.removed && hlMember(expanded.memberId);
  const fingerprint = hlRunQuotaAllowed(member) ? hlRunQuotaFingerprint(member) : null;
  if (newlyShown || topic.runExpansion.quota !== fingerprint) {
    topic.runExpansion.quota = fingerprint;
    if (fingerprint) hlRunQuotaRead(member);
  }
}
onRender(hlRunViewChanged);
function hlStreamPlace(id) {
  if (!id || HL.topic?.id !== id || S.route !== 'chat') return '';
  if (hlEffectiveMain(id) === HL_CONVERSATION.id) return 'main';
  return S.panel && ENGINE_PARTS.tabVisible('panel').includes(HL_CONVERSATION.id) ? 'panel' : '';
}
function hlStreamVisible(id) { return document.visibilityState === 'visible' && !!hlStreamPlace(id); }
function hlViewedTopic() { return HL.topic && hlStreamVisible(HL.topic.id) ? HL.topic.id : undefined; }
const HL_READS = new Map();
function hlReadViewed() {
  const id = hlViewedTopic();
  if (!id || !hlNavUnread(id)) return;
  const pending = HL_READS.get(id);
  if (pending) { pending.again = true; return; }
  const reading = { again: false };
  HL_READS.set(id, reading);
  hlFetch('POST', '/api/topics/' + id + '/read', { messageId: null }).then(function () {
    HL_READS.delete(id);
    if (reading.again && id === hlViewedTopic()) hlReadViewed();
  }, function (error) { HL_READS.delete(id); hlFail(error); });
}
let HL_VIEWED;
function hlViewChanged() {
  const id = hlViewedTopic();
  if (id === HL_VIEWED) return;
  HL_VIEWED = id;
  if (id) hlReadViewed();
}
onRender(hlViewChanged);
const hlDraftWrites = new Map();
/* A draft save and a send for the same topic use each other's acknowledged revision. */
function hlDraftWrite(topicId, write) {
  const pending = (hlDraftWrites.get(topicId) || Promise.resolve()).then(write, write);
  hlDraftWrites.set(topicId, pending);
  const release = function () { if (hlDraftWrites.get(topicId) === pending) hlDraftWrites.delete(topicId); };
  pending.then(release, release);
  return pending;
}
function hlReadCachedAttachments(id) { return JSON.parse(localStorage.getItem('hostlet.attach.' + id) || '[]'); }
function hlAttachKeep(id, files) {
  const key = 'hostlet.attach.' + id;
  if (files.length) localStorage.setItem(key, JSON.stringify(files));
  else localStorage.removeItem(key);
}
/* A draft save can reach the host before its receipt. Retain its files through reads of earlier revisions. */
function hlStageDraftAttachments(id, files, pendingRevision) {
  if (!files.length) return;
  const cached = new Map(hlReadCachedAttachments(id).map(function (file) { return [file.path, file]; }));
  for (const file of files) {
    if ((cached.get(file.path)?.pendingRevision ?? 0) < pendingRevision) {
      cached.set(file.path, { ...file, pendingRevision: pendingRevision });
    }
  }
  hlAttachKeep(id, Array.from(cached.values()));
}
function hlRestoreDraftAttachments(id, draft) {
  const files = hlReadCachedAttachments(id);
  if (!files.length) return files;
  const attached = hlAttachmentsInText(files, draft.text);
  const referenced = new Set(attached);
  const retained = files.filter(function (file) {
    return referenced.has(file) || (file.pendingRevision ?? 0) > draft.revision;
  });
  if (retained.length !== files.length) hlAttachKeep(id, retained);
  return attached;
}
function hlChatViewStoreKey(id) { return 'chatView:' + id; }
function hlChatViewMode(id) { return id && store.get(hlChatViewStoreKey(id), 'floors') === 'timeline' ? 'timeline' : 'floors'; }
function hlFloorKeyOf(m) { return m.thread && m.thread !== m.id ? m.thread : m.id; }
function hlFloorSeqBounds(messages) {
  const byFloor = new Map();
  for (const m of messages || []) {
    if (m.seq == null) continue;
    const key = hlFloorKeyOf(m), cur = byFloor.get(key);
    if (cur == null || m.seq > cur) byFloor.set(key, m.seq);
  }
  let min = Infinity, max = -Infinity;
  for (const seq of byFloor.values()) {
    if (seq < min) min = seq;
    if (seq > max) max = seq;
  }
  return { min: Number.isFinite(min) ? min : undefined, max: Number.isFinite(max) ? max : undefined, byFloor: byFloor };
}
function hlPageCursor(messages, mode) {
  return mode === 'floors' ? hlFloorSeqBounds(messages).min : messages?.[0]?.seq;
}
function hlEnsureFloor(t, thread) {
  if (!t || !thread || (t.chatView || 'floors') !== 'floors') return;
  if (t.messages.some(function (m) { return m.id === thread; })) return;
  const reads = t.floorReads ??= new Set();
  if (reads.has(thread)) return;
  reads.add(thread);
  hlFetch('GET', '/api/topics/' + t.id + '/messages?thread=' + encodeURIComponent(thread) + '&summary=true').then(function (page) {
    if (HL.topic !== t || (t.chatView || 'floors') !== 'floors') return;
    if (!page.length) return;
    const byId = new Map(hlVisibleMessages(page).map(function (m) { return [m.id, m]; }));
    t.messages.forEach(function (m) { byId.set(m.id, m); });
    t.messages = Array.from(byId.values()).sort(function (a, b) { return a.seq - b.seq; });
    if (typeof hlStreamMarkDirty === 'function') hlStreamMarkDirty();
    hlDrawSoon();
  }, function () {
    reads.delete(thread);
  });
}
function hlEnsureDraftTarget(t, mid, kind) {
  if (!t || !mid || t.draftTargets?.[mid]) return;
  hlFetch('GET', '/api/topics/' + t.id + '/messages/' + encodeURIComponent(mid)).then(function (msg) {
    if (HL.topic !== t || !msg) return;
    (t.draftTargets ||= {})[msg.id] = msg;
    if (kind === 'reply' && HU.floor?.mid === mid) {
      const thread = msg.thread && msg.thread !== msg.id ? msg.thread : msg.id;
      HU.floor = { thread: thread, mid: msg.id };
      if (!t.messages.some(function (m) { return m.id === thread; })) {
        if (thread !== msg.id) hlEnsureDraftTarget(t, thread, 'head');
        hlEnsureFloor(t, thread);
      }
    }
    hlDrawSoon();
  }, function () {});
}
/* Recent execution summaries can follow the first conversation frame. */
function hlQueueRecentTurns(topic) {
  const read = bindSpan(function () {
    if (HL.topic !== topic) return;
    hlFetch('GET', '/api/topics/' + topic.id + '/turns?summary=true').then(function (recent) {
      if (HL.topic !== topic || !recent.length) return;
      const historical = Object.fromEntries(recent.map(function (turn) { return [hlTurnId(turn), turn]; }));
      // Pushes or a reconnect can already have a newer record for a turn.
      topic.turns = Object.assign(historical, topic.turns);
      for (const [mid, live] of Object.entries(topic.live)) {
        if (topic.turns[hlTurnId(live)]?.endedAt != null) delete topic.live[mid];
      }
      hlRunTouchAll();
      hlStreamMarkDirty();
      if (S.route === 'chat') hlDrawSoon();
    }, function (error) {
      if (HL.topic === topic && S.route === 'chat') hlFail(error);
    });
  });
  if (document.visibilityState !== 'visible') queueMicrotask(read);
  else requestAnimationFrame(function () { setTimeout(read, 0); });
}
function hlOpenTopic(id, signal) {
  const chatView = hlChatViewMode(id);
  const view = hlTopicLocalRead(id, signal).catch(function () { return { exists: false, canUndo: false }; });
  const record = hlNavEnsure(id, signal);
  if (typeof hlDraftFlushTopic === 'function') hlDraftFlushTopic(id);
  const readChannel = function () {
    return Promise.all(['messages?view=' + chatView + '&summary=true', 'state', 'draft'].map(function (name) {
      return hlFetch('GET', '/api/topics/' + id + '/' + name, undefined, signal);
    }));
  };
  const pendingWrite = hlDraftWrites.get(id);
  const channel = pendingWrite ? pendingWrite.then(bindSpan(readChannel), bindSpan(readChannel)) : readChannel();
  return Promise.all([channel, view, record])
    .then(bindSpan(function ([r, localView]) {
      if (signal?.aborted) return null;
      const live = {}, rawDraft = r[2] || { revision: 0, text: '', replyTo: null, quote: null, refs: [] }, messages = hlVisibleMessages(r[0]);
      const refs = Array.isArray(rawDraft.refs) ? rawDraft.refs.slice() : [];
      const draft = { revision: rawDraft.revision ?? 0, text: rawDraft.text || '', replyTo: rawDraft.replyTo || null, quote: rawDraft.quote || null, refs: refs };
      const topicRefs = new Map();
      const text = typeof hlHydrateTopicMarks === 'function' ? hlHydrateTopicMarks(draft.text, { topicRefs: topicRefs }) : draft.text;
      const finished = new Set(messages.filter(function (m) { return m.status !== 'processing'; }).map(function (m) { return m.turnId; }).filter(Boolean));
      r[1].live.forEach(function (t) { if (!finished.has(t.turnId) && !HL_DELETED.has(t.messageId)) live[t.messageId] = hlMarkDeletedRefs(t); });
      hlPanelRemember();
      hlDraftFlush();
      const targetReply = draft.replyTo;
      const targetQuote = !targetReply && draft.quote ? draft.quote : '';
      let floor = null;
      if (targetReply) {
        const msg = messages.find(function (m) { return m.id === targetReply; });
        const thread = msg && msg.thread && msg.thread !== msg.id ? msg.thread : targetReply;
        floor = { thread: thread, mid: targetReply };
      }
      HU.floor = floor;
      HU.quote = targetQuote;
      if (refs.length) HU.composeRefs[id] = refs;
      else delete HU.composeRefs[id];
      HU.trajFocus = '';
      HU.trajPick = '';
      HU.trajPickOf = {};
      HU.trajTarget = {};
      HU.runSessionKey = '';
      HU.runSessionTopic = '';
      S.thread = id;
      const topic = HL.topic = { id: id, chatView: chatView, messages: messages, live: live, unread: hlVisibleUnread(r[1].unread), queuedRetries: hlQueuedRetries(r[1].queuedRetries, live), turns: {}, draft: draft, draftTargets: {}, text: text, topicRefs: topicRefs, attach: hlRestoreDraftAttachments(id, draft), before: hlPageCursor(r[0], chatView), more: r[0].length >= 50,
        openFloors: new Set(), closedFloors: new Set(), revealedFloors: new Map(),
        foldSeq: messages.reduce(function (n, m) { return Math.max(n, m.seq || 0); }, 0), expandedRetries: new Set(), floorReads: new Set() };
      if (floor && !messages.some(function (m) { return m.id === floor.mid; })) hlEnsureDraftTarget(HL.topic, floor.mid, 'reply');
      else if (floor && !messages.some(function (m) { return m.id === floor.thread; })) hlEnsureFloor(HL.topic, floor.thread);
      else if (targetQuote && !messages.some(function (m) { return m.id === targetQuote; })) hlEnsureDraftTarget(HL.topic, targetQuote, 'quote');
      Object.values(live).forEach(function (turn) { if (turn.thread && turn.thread !== turn.messageId && !turn.threadDeleted) hlEnsureFloor(HL.topic, turn.thread); });
      hlTopicLocalPrepare(HL.topic, localView);
      hlFilesFor();
      hlAboutRead(id);
      hlRunTouchAll();
      hlStreamMarkDirty();
      hlParticipantsRead(HL.topic);
      hlPanelApplyTopic(id);
      hlQueueRecentTurns(topic);
      return topic;
    }));
}
function hlSyncChanged(t) { if (t?.resync) t.resync.changed = true; }
/* The host returns one snapshot of the loaded range and the turns. Keep the same starting
   sequence until the snapshot arrives, even when a newer connection receives an append first. */
async function hlResyncTopic() {
  const t = HL.topic;
  if (!t || S.route !== 'chat') return;
  const view = t.chatView || 'floors';
  const from = Math.min(t.resync?.from ?? Infinity, t.before ?? hlPageCursor(t.messages, view) ?? 1);
  t.resync?.controller.abort();
  const controller = new AbortController(), { signal } = controller;
  const read = t.resync = { from, controller, changed: false };
  const current = function () { return HL.topic === t && S.route === 'chat' && t.resync === read; };
  try {
    const state = await hlFetch('GET', '/api/topics/' + t.id + '/state?from=' + from + '&view=' + view + '&summary=true', undefined, signal);
    if (!current()) return;
    if (read.changed) return hlResyncTopic();

    const newer = t.messages.filter(function (m) { return m.seq > state.through; });
    const live = {};
    state.live.forEach(function (turn) {
      if (HL_DELETED.has(turn.messageId)) return;
      const seen = t.live[turn.messageId];
      if (seen?.turnId === turn.turnId) {
        seen.parts.forEach(function (part, i) {
          if (hlNewerStreamPart(part, turn.parts[i])) turn.parts[i] = part;
        });
        turn.model ||= seen.model;
      }
      live[turn.messageId] = hlMarkDeletedRefs(turn);
    });
    if (view === 'floors') {
      const byFloor = hlFloorSeqBounds(t.messages).byFloor;
      const older = t.messages.filter(function (m) { return (byFloor.get(hlFloorKeyOf(m)) ?? m.seq) < from; });
      const byId = new Map();
      older.forEach(function (m) { byId.set(m.id, m); });
      state.messages.forEach(function (m) { byId.set(m.id, m); });
      newer.forEach(function (m) { byId.set(m.id, m); });
      t.messages = hlVisibleMessages(Array.from(byId.values())).sort(function (a, b) { return a.seq - b.seq; });
    } else {
      const older = t.messages.filter(function (m) { return m.seq < from; });
      t.messages = hlVisibleMessages(older.concat(state.messages, newer));
    }
    t.live = live;
    Object.values(live).forEach(function (turn) { if (turn.thread && turn.thread !== turn.messageId && !turn.threadDeleted) hlEnsureFloor(t, turn.thread); });
    t.unread = hlVisibleUnread(state.unread);
    t.queuedRetries = hlQueuedRetries(state.queuedRetries, live);
    t.turns = Object.fromEntries(state.turns.map(function (turn) { return [hlTurnId(turn), turn]; }));
    for (const records of [t.runTurns, t.traceTurns]) {
      for (const [id, turn] of Object.entries(records || {})) {
        if (turn.endedAt == null && hlTurnId(live[turn.replyId]) !== id) delete records[id];
      }
    }
    // Keep already loaded steps on screen while an open execution view refreshes.
    t.runTurnReads?.clear();
    t.traceReads?.clear();
    if (HU.runSessionTopic === t.id && HU.runSessionKey && hlViewShown('run')) hlTraceRead(t, HU.runSessionKey);
    t.before = Math.min(t.before ?? from, from);
    t.more = from > 1 && t.more;
    hlRunTouchAll();
    hlStreamMarkDirty();
    hlParticipantsRead(t);
    hlDrawSoon();
  } catch (error) {
    if (current()) hlFail(error);
  } finally {
    if (t.resync === read) delete t.resync;
  }
}
function hlNewerStreamPart(part, before) {
  if (!before) return true;
  if (part.type !== before.type) return false;
  if (part.type === 'text' || part.type === 'thinking') return part.text.length > before.text.length && part.text.startsWith(before.text);
  if (part.type === 'tool') return part.id === before.id && part.status !== 'running' && before.status === 'running';
  return part.type === 'card' && part.ask === before.ask && part.rev > before.rev;
}
/* Repeated picks share the read; a different destination takes its place. The topic on screen stays editable while it loads. */
let HL_TOPIC_OPEN = null;
function hlCancelTopicOpen() {
  const pending = HL_TOPIC_OPEN;
  HL_TOPIC_OPEN = null;
  if (pending) pending.controller.abort();
}
NAV_RESET.push(function (o) { if (!o.popupsOnly) hlCancelTopicOpen(); });
/* Load the older pages leading back to a selected message. */
async function hlReadMessageRange(id, from, before, signal, view) {
  const size = 200, history = [], mode = view || 'floors';
  const path = '/api/topics/' + id + '/messages?view=' + mode + '&before=' + before + '&limit=' + size + '&summary=true';
  while (from < before) {
    const page = await hlFetch('GET', path + '&from=' + from, undefined, signal);
    if (signal.aborted) return;
    history.push(...page);
    if (page.length < size) break;
    const max = mode === 'floors' ? hlFloorSeqBounds(page).max : page.at(-1)?.seq;
    if (max == null || max < from) break;
    from = max + 1;
  }
  return history;
}
function hlMergeMessageRange(t, history, from) {
  const byId = new Map(hlVisibleMessages(history).map(function (m) { return [m.id, m]; }));
  t.messages.forEach(function (m) { byId.set(m.id, m); });   /* A push or an earlier-page read may already have newer data. */
  t.messages = Array.from(byId.values()).sort(function (a, b) { return a.seq - b.seq; });
  if (t.before == null || from < t.before) {
    t.more = from > 1 && (t.before == null || t.more);
    t.before = from;
  }
  hlStreamMarkDirty();
}
function hlSelectTopic(id, show) {
  if (HL_TOPIC_OPEN?.id === id) {
    HL_TOPIC_OPEN.show = show;
    return HL_TOPIC_OPEN.promise;
  }
  hlCancelTopicOpen();
  if (HL.topic?.id === id && S.route === 'chat') {
    show(HL.topic, false);
    return Promise.resolve(HL.topic);
  }
  const job = HL_TOPIC_OPEN = { id: id, show: show, controller: new AbortController() };
  const load = () => hlOpenTopic(id, job.controller.signal).then(bindSpan(function (topic) {
    if (HL_TOPIC_OPEN !== job) return null;
    HL_TOPIC_OPEN = null;
    job.show(topic, true);
    return topic;
  }), function (e) {
    if (HL_TOPIC_OPEN === job) { hlCancelTopicOpen(); hlFail(e); }
    return null;
  });
  if (!ENGINE_PARTS.spans && !ENGINE_PARTS.measurements?.['topic.open']) {
    job.promise = load();
    return job.promise;
  }
  const attributes = { topicId: id };
  if (ACT_CLICK_AT != null) attributes.inputWaitMs = Math.max(0, performance.now() - ACT_CLICK_AT);
  else if (!HL.topic) attributes.initial = true;
  // The diagnostic span waits for presentation. The navigation promise still resolves after opening.
  span('topic.open', attributes, () => {
    job.promise = load();
    return job.promise.then(bindSpan(async function (topic) {
      if (topic) attributes.paint = await hlFirstTopicFrame(topic);
      else attributes.outcome = 'canceled';
    }));
  }).catch(reportError);
  return job.promise;
}
/* The engine's facade: the app owns the requests, and components exchange events with it in this page. */
const hlIo = new Map();
function hlIoOn(name, fn) {
  if (!hlIo.has(name)) hlIo.set(name, new Set());
  const listeners = hlIo.get(name);
  listeners.add(fn);
  return function () { listeners.delete(fn); };
}
const api = { get: function () { return {}; }, post: function () { return {}; }, on: hlIoOn, send: function (name, data) { hlIo.get(name)?.forEach(function (fn) { fn(data); }); }, file: function (p) { return p; }, act: function () { return null; }, now: function () { return Date.now(); }, status: function () { return ''; } };
ioConnect(api);
/* A push changes what is known; the page is drawn again once for all that arrived before the next frame. A member that
   streams sends a dozen a second, several members several dozen: drawn one by one they keep the page busy with nothing
   new to show, and a click waits behind them. A page that is not being shown gets no frames, so a timer draws it. */
let HL_DRAW = null;
function hlDrawSoon() {
  if (HL_DRAW) return;
  const draw = bindSpan(function () { if (HL_DRAW !== draw) return; HL_DRAW = null; clearTimeout(timer); render(true); }), timer = setTimeout(draw, 200);
  HL_DRAW = draw; requestAnimationFrame(draw);
}
/* The event stream is the page's only long-lived connection. A page the browser keeps for going back stays alive in
   the back-forward cache with its stream open, so a few visits in the same tab hold every connection the browser gives
   one host and the next page cannot read anything. Close it when this page is put away; open it again when the same
   page comes back, and the host can release what the old subscription held. */
/* Deliver each named push once to its subscribers so the receive span measures the whole dispatch.
   Keep native EventTarget semantics for listener exceptions and removal during dispatch. */
function hlPushStream(url) {
  const source = new EventSource(url), listeners = new Map();
  return {
    addEventListener(name, fn) {
      let group = listeners.get(name);
      if (!group) {
        group = new Set();
        listeners.set(name, group);
        source.addEventListener(name, e => span('sse.receive', { event: name }, () => {
          for (const listener of [...group]) {
            if (!group.has(listener)) continue;
            try { listener(e); } catch (error) { reportError(error); }
          }
        }));
      }
      group.add(fn);
    },
    removeEventListener(name, fn) { listeners.get(name)?.delete(fn); },
    close() { source.close(); },
  };
}
let HL_EVENTS = null;
function hlConnect() {
  if (HL_EVENTS) return;
  let noticeRead = 0, membersRead = 0, stateRead = 0;
  /* A handler that returns false says nothing on this page can have changed (a stream in a topic that is not the open one): no redraw. */
  const es = HL_EVENTS = hlPushStream('/api/events'), on = function (name, fn) { es.addEventListener(name, function (e) { if (fn(JSON.parse(e.data)) !== false) hlDrawSoon(); }); };
  referenceLabelsListen(es);
  hlNavListen(es);
  es.addEventListener('open', function () {
    if (HL.cards.length || HL.mentions.length) {
      HL.cards = [];
      HL.mentions = [];
      hlInboxSync();
      hlDrawSoon();
    }
  });
  es.addEventListener('open', hlResyncTopic);   /* a reconnect replaces what was last seen with the host's live state */
  on('cards.changed', function (list) { hlCardsSet(list); });
  on('inbox.changed', function (messages) {
    HL.mentions = hlVisibleUnread(messages || []);
    hlInboxSync();
  });
  const readNotices = function () {
    const read = ++noticeRead;
    Promise.all([hlFetch('GET', '/api/notices'), hlFetch('GET', '/api/notices/muted')]).then(function ([notices, mutedNotices]) {
      if (read !== noticeRead) return;
      HL.notices = notices;
      HL.mutedNotices = mutedNotices;
      hlInboxSync();
      hlDrawSoon();
    }, function () { /* The stream will refresh the inbox when it reconnects. */ });
    return false;
  };
  es.addEventListener('open', readNotices);
  hlPluginListen(es);
  hlTopicViewListen(es);
  let trashRefresh;
  const trashChanged = function () {
    clearTimeout(trashRefresh);
    trashRefresh = setTimeout(hlTrashRead, 40);
  };
  es.addEventListener('open', trashChanged);
  on('topic.updated', function (d) {
    const previous = hlTopic(d.topic.id);
    if (d.trashChanged || d.topic.deletedAt !== null) trashChanged();
    const here = HL.topic?.id === d.topic.id && d.topic.deletedAt === null;
    const id = HL.topic?.id;
    const path = id && ((HL.about?.id === id && HL.about.about?.path) || hlTopicPath(id));
    const upstream = !here && path && path.some(function (topic) { return topic.id === d.topic.id; })
      && (d.capsChanged?.length || previous?.parentId !== d.topic.parentId);
    const views = (here || upstream) && S.route === 'chat' ? hlTopicViewAvailability(id) : null;
    if (previous || here || upstream || HL_TOPIC_CATALOG || hlNavAcceptTopic(d.topic, d.tree)) hlRememberTopic(d.topic);
    hlNavTopicPatched(d.topic, d.tree);
    if (here) {
      hlStreamMarkDirty();
      if (previous?.archivedAt !== d.topic.archivedAt) {
        hlRunTouchAll();
        if (d.topic.archivedAt != null) {
          HU.floor = null;
          HU.quote = '';
          hlComposerPickerClose();
        } else hlRevealTopic(d.topic.id);
      }
      hlParticipantsRead(HL.topic);
    }
    if (views !== null && views !== hlTopicViewAvailability(id)) hlPanelApplyTopic(id);
    if (here || upstream) hlAboutRead(id);
  });
  on('topic.purged', function (d) {
    const gone = new Set(d.topicIds);
    for (const id of gone) {
      delete HU.composeRefs[id];
      hlAttachKeep(id, []);
    }
    HL.drafts = HL.drafts.filter(function (draft) { return !gone.has(draft.topicId); });
    HL.cards = HL.cards.filter(function (card) { return !gone.has(card.topicId); });
    hlInboxSync();
    trashChanged();
  });
  /* A plugin asks for an address to be shown beside the topic it belongs to (a work a member opened): shown when that topic is the one open. */
  on('console.open', function (d) {
    if (HL.topic && HL.topic.id === d.topicId && S.route === 'chat') hlWorkbenchShow(d.url, d.title, d.frame, d.initialUrl);
    return false;
  });
  on('resource.changed', function (change) {
    if (change.kind === 'moved') documentDraftStore(window).move(change);
    return hlFileTreeChanged(change);
  });
  on('works.viewers', function () {
    if (HL.topic && S.route === 'chat') {
      HLF.files = {};
      HLF.dirs = {};
      hlAboutRead(HL.topic.id);
      hlDrawSoon();
    }
    return false;
  });
  on('notices.changed', readNotices);
  on('drafts.changed', function () { hlFetch('GET', '/api/drafts').then(function (d) { HL.drafts = d; hlInboxSync(); hlDrawSoon(); }, function () {}); return false; });
  on('members.changed', function (d) {
    if (d.removed) HL_RUN_QUOTAS.delete(d.id);
    const reading = ++membersRead;
    hlFetch('GET', '/api/members').then(function (m) {
      if (reading !== membersRead) return;
      HL.members = m;
      HL_MEMBERS_VER++;
      if (typeof HL_NAV_ROW !== 'undefined') HL_NAV_ROW.touchAll();
      hlRunTouchAll();
      hlInboxTouchAll();
      hlStreamTouchAll();
      if (HL.topic) hlParticipantsRead(HL.topic);
      hlMdInvalidate();
      hlRefreshVisibleMemberQuotas();
      render(true);
    });
  });
  on('turn.started', function (d) {
    const t = HL.topic?.id === d.turn.topicId ? HL.topic : null;
    const active = t?.live[d.turn.messageId];
    if (t?.turns[hlTurnId(d.turn)]?.endedAt != null || (active && (active.turnId === d.turn.turnId || active.startedAt > d.turn.startedAt))) return false;
    HL_TURN_N++;
    hlRunner(HL.busy, d.turn.topicId, d.turn.memberId, true);
    if (t) {
      hlSyncChanged(t);
      t.live[d.turn.messageId] = d.turn;
      delete t.queuedRetries?.[d.turn.messageId];
      if (d.turn.thread && d.turn.thread !== d.turn.messageId && !d.turn.threadDeleted) hlEnsureFloor(t, d.turn.thread);
      hlRunTouchMember(d.turn.memberId);
      hlStreamMarkDirty();
      hlParticipantsRead(t);
    }
  });
  on('config.changed', function (d) {
    Promise.all([hlConfigRefresh(), hlFetch('GET', '/api/owner'), d.scope === 'env' && HLP.hostPaths ? hlFetch('GET', '/api/host/paths') : null]).then(function (r) {
      hlSetOwner(r[1]); if (r[2]) HLP.hostPaths = r[2]; hlSyncLang(r[0]);
      if (d.scope === 'settings' && (!d.key || d.key === 'chat.floorFoldAt' || d.key === 'chat.floorTail')) hlStreamMarkDirty();
      render(true);
      if (HL.topic) hlParticipantsRead(HL.topic);
      if (d.scope === 'settings' && (!d.key || d.key === HL_TRASH_KEEP)) trashChanged();
      if (d.scope === 'settings' && (!d.key || d.key === 'approval.rules') && (S.route === 'approvals' || S.dialog?.kind === 'hlApprovalRule' || HLP.approvalOps)) hlApprovalOpsRead();
    });
  });
  on('plugin.changed', function () {
    hlConfigRefresh().then(hlDrawSoon, hlFail);
    if (S.route === 'members' || S.route === 'member' || S.dialog?.kind === 'hlClients') {
      hlAdaptersRead(true).then(hlDrawSoon, hlFail);
    }
    if (S.route === 'approvals' || S.dialog?.kind === 'hlApprovalRule' || HLP.approvalOps) hlApprovalOpsRead();
    if (HL.topic) hlParticipantsRead(HL.topic);
    return false;
  });
  on('background.changed', function (d) { if (HL.topic?.id === d.topicId) hlRunRefreshJobs(d); return false; });
  on('instances.changed', function () {
    hlBusy().then(function () { render(true); });
    if (HL.topic) hlParticipantsRead(HL.topic);
  });
  on('turn.model', function (d) {
    const turn = HL.topic?.id === d.topicId && HL.topic.live[d.messageId]; if (!turn || turn.turnId !== d.turnId) return false;
    turn.model = d.model;
    hlRunTouchMember(turn.memberId);
    hlStreamTouchFast(d.messageId);
  });
  on('turn.stream', function (d) {
    const t = HL.topic?.id === d.topicId ? HL.topic : null, turn = t?.live[d.messageId];
    if (!turn || turn.turnId !== d.turnId) return false;
    const part = turn.parts[d.index];
    const offset = d.offset ?? part?.text?.length;
    if (d.index > turn.parts.length || (!d.part && (part?.text === undefined || part.text.length < offset))) {
      if (t.resync) hlSyncChanged(t);
      else void hlResyncTopic();
      return false;
    }
    if (d.part) {
      if (!part || !hlNewerStreamPart(part, d.part)) turn.parts[d.index] = d.part;
    } else {
      part.text += d.delta.slice(part.text.length - offset);
    }
    if (typeof hlViewShown === 'function' && hlViewShown('run')) hlRunTouchMember(turn.memberId);
    if (d.part?.type === 'card') { hlStreamMarkDirty(); hlStreamTouch(d.messageId); }
    else hlStreamTouchFast(d.messageId);
  });
  on('turn.ended', function (d) {
    HL_TURN_N++;
    const t = HL.topic?.id === d.turn.topicId ? HL.topic : null;
    const id = d.turn.replyId, tid = hlTurnId(d.turn), mid = d.discardedReplyId || id;
    const active = t?.live[mid];
    if (!t || !Object.values(t.live).some(function (turn) { return turn.memberId === d.turn.memberId && turn.turnId !== tid; })) {
      hlRunner(HL.busy, d.turn.topicId, d.turn.memberId, false);
    }
    if (t) {
      hlSyncChanged(t);
      if (d.message) hlUpdateMessage(t, d.message);
      if (hlTurnId(active) === tid) delete t.live[mid];
      if (d.discardedReplyId) {
        if (HU.trajFocus === d.discardedReplyId) HU.trajFocus = id;
        if (typeof hlTrajRetarget === 'function') hlTrajRetarget(d.discardedReplyId, id);
      }
      if (t.turns[tid]) t.turns[tid] = d.turn;
      else t.turns = { [tid]: d.turn, ...t.turns };
      hlRunTouchMember(d.turn.memberId);
      hlStreamMarkDirty();
      hlParticipantsRead(t);
    }
  });
  on('message.appended', function (d) {
    const m = d.message, t = HL.topic?.id === m.topicId ? HL.topic : null;
    if (HL_DELETED.has(m.id)) return false;
    const active = t?.live[m.id];
    if (active && active.turnId !== m.turnId) return false;
    if (t) {
      if (active) {
        hlChatFindSettled(m);
        delete t.live[m.id];
        hlSyncChanged(t);
      }
      if (!t.messages.some(function (x) { return x.id === m.id; })) t.messages.push(m);
      hlStreamMarkDirty();
      if (m.thread && m.thread !== m.id && !m.threadDeleted) hlEnsureFloor(t, m.thread);
    }
    const card = hlCardPut(m);
    return !!t || card;
  });
  /* A permission card may begin to wait in a live reply, before the message has a position in the channel. */
  on('message.changed', function (d) {
    const m = d.message, t = HL.topic?.id === m.topicId ? HL.topic : null;
    const current = t?.live[m.id]?.turnId || t?.messages.find(function (was) { return was.id === m.id; })?.turnId;
    if (current && current !== m.turnId) return false;
    const card = hlCardPut(m);
    const updated = t && m.status !== 'processing' ? hlUpdateMessage(t, m) : false;
    if (updated && m.thread && !m.threadDeleted) hlEnsureFloor(t, m.thread);
    if (updated || card) { hlSyncChanged(t); hlStreamMarkDirty(); }
    return card || updated;
  });
  on('message.deleted', hlMsgRemoved);
  /* Who has not read what yet; and what each turn that runs has read so far (a message taken in mid-turn is read by that turn). */
  on('channel.updated', function (d) {
    const t = HL.topic;
    if (t?.id === d.topicId) {
      hlParticipantsRead(t);
      const read = ++stateRead;
      hlFetch('GET', '/api/topics/' + d.topicId + '/state').then(function (s) {
        if (HL.topic !== t || read !== stateRead) return;
        t.unread = hlVisibleUnread(s.unread);
        t.queuedRetries = hlQueuedRetries(s.queuedRetries, t.live);
        s.live.forEach(function (turn) {
          const live = t.live[turn.messageId];
          if (live && live.turnId === turn.turnId) live.read = turn.read;
        });
        hlStreamMarkDirty();
        render(true);
      });
    }
  });
}

function hlListen() {
  document.addEventListener('visibilitychange', function () {
    hlViewChanged();
    if (document.visibilityState === 'visible') hlDrawSoon();
  });
  setInterval(function () {
    if (document.visibilityState === 'visible' && S.space === 'workspace') hlDrawSoon();
  }, 60_000);
  window.addEventListener('pagehide', function () {
    HL_EVENTS?.close();
    HL_EVENTS = null;
  });
  window.addEventListener('pageshow', hlConnect);
  hlConnect();
}
