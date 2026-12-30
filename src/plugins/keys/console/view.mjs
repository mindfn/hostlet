export default function (ui) {
  /* The keys domain as the host pushes it: the registered credentials, the owner's tier notes and the local logins,
     each kept in step while the keys page or a quota panel shows them. */
  const keyList = ui.resource('keys', { read: () => ui.request('GET', '/api/keys') });
  const tierList = ui.resource('keys.tiers', { key: (row) => row.key, read: () => ui.request('GET', '/api/keys/tiers') });
  const localList = ui.resource('keys.local_accounts', { key: (group) => group.key, read: () => ui.request('GET', '/api/keys/accounts/local') });
  [keyList, tierList, localList].forEach(function (list) { list.hold(function () { return showingAccounts(); }); });
  ui.registerMemberCredentials({
    list: () => keyList.load().then(() => keyList.list()),
    checkLocalLogin: (name) => ui.request('POST', ui.apiPath('/api/adapters/:name/login/status', { name }), {}, AbortSignal.timeout(15000)),
    openLocalLogin: (name) => ui.request('POST', ui.apiPath('/api/adapters/:name/login', { name }), {}),
  });
  const t = ui.t;
  const models = {}, actions = {}, inputs = {}, changes = {};
  const membersSig = () => JSON.stringify(ui.members().map((m) => [m.id, m.adapter, m.key, m.options, m.env, m.enabled]));
  let accountsActive = false, memberSurfaceActive = false, keysLoading = true, keysError = '';
  let localAccounts = [], listedMembers = membersSig();

  let adapterRows = null, keys = [], tiers = null, adaptersFailed = false;
  /* The clients the host supports: the console's shared resource, pushed when they change. */
  const adapterList = ui.resource('adapters');
  adapterList.on(function (items) {
    if (!adapterList.ready()) return;
    const known = !!adapterRows;
    adapterRows = items;
    adaptersFailed = false;
    if (known) syncQuotaTargets();
  });
  function loadAdapters() {
    return adapterList.load().then(function () {
      adapterRows = adapterList.list();
      adaptersFailed = false;
      return adapterRows;
    }, function (error) {
      adaptersFailed = true;
      throw error;
    });
  }

  const quotaStore = ui.keyed('quota'), wanted = new Map(), pending = new Map(), observed = new Map();
  let running = 0, observer = null;
  function quotaFingerprint(rep) { return JSON.stringify([rep.adapter, rep.key, rep.options, rep.env, rep.loggedIn]); }
  function adapterOf(rep) {
    const rows = adapterList.ready() ? adapterList.list() : (adapterRows || []);
    return rows.find(function (a) { return a.name === rep?.adapter; });
  }
  function accountMethodsOf(a) { return (a && a.methods) || []; }
  function quotaAllowed(rep) { return !!rep && (!('loggedIn' in rep) || !!rep.loggedIn) && (rep.quotaCapable ?? !!adapterOf(rep)?.capabilities?.quota); }

  const statusStore = ui.keyed('credentialStatus'), statusJobs = new Map(), statusQueue = [], actionErrors = new Map();
  let statusRunning = 0;
  function removeQueuedStatus(job) {
    const at = statusQueue.indexOf(job);
    if (at >= 0) statusQueue.splice(at, 1);
  }
  /* A status row (asked for or pushed) as the row shows it: a client that cannot tell is that row's error. */
  function statusEntry(row) {
    const { id: _id, ...rest } = row;
    return rest.error ? { error: rest.error } : Object.assign({ ready: true }, rest);
  }
  function cancelCredentialStatus(id, clear, value) {
    const job = statusJobs.get(id);
    if (job) {
      removeQueuedStatus(job);
      job.controller.abort();
      job.resolve(value ?? null);
      statusJobs.delete(id);
    }
    if (clear) statusStore.delete(id);
  }
  function cancelAllCredentialStatuses(clear) {
    Array.from(statusJobs.keys()).forEach(function (id) { cancelCredentialStatus(id, false); });
    statusQueue.splice(0).forEach(function (job) { job.controller.abort(); });
    if (clear) statusStore.clear();
  }
  function requestCredentialStatus(id, force) {
    if (!id || ui.signal.aborted || !showingAccounts()) return Promise.resolve(null);
    if (force) {
      cancelCredentialStatus(id, true);
      syncQuotaTargets();
    } else {
      const existing = statusJobs.get(id);
      if (existing) return existing.promise;
      if (statusStore.peek(id)) return Promise.resolve(statusStore.peek(id));
    }
    const controller = new AbortController();
    const job = { id: id, controller: controller };
    job.promise = new Promise(function (resolve) { job.resolve = resolve; });
    statusJobs.set(id, job);
    statusQueue.push(job);
    statusStore.set(id, { pending: true });
    ui.drawSoon([]);
    pumpCredentialStatuses();
    return job.promise;
  }
  function pumpCredentialStatuses() {
    if (ui.signal.aborted) return;
    while (statusRunning < 2 && statusQueue.length) {
      const job = statusQueue.shift();
      if (statusJobs.get(job.id) !== job) continue;
      statusRunning++;
      void readCredentialStatus(job);
    }
  }
  function readCredentialStatusAt(id, signal) { return ui.request('GET', ui.apiPath('/api/keys/:id/status', { id }), undefined, signal); }
  async function readCredentialStatus(job) {
    const id = job.id, controller = job.controller, timeout = AbortSignal.timeout(15_000);
    try {
      const result = await readCredentialStatusAt(id, AbortSignal.any([controller.signal, timeout]));
      const current = statusJobs.get(id) === job && !controller.signal.aborted && !timeout.aborted;
      if (current) {
        statusStore.set(id, statusEntry(result));
        syncQuotaTargets();
      }
      job.resolve(current ? result : null);
    } catch (error) {
      if (statusJobs.get(id) === job && !controller.signal.aborted) {
        statusStore.set(id, { error: timeout.aborted ? t('statusTimeout') : error.message });
      }
      job.resolve(null);
    } finally {
      if (statusJobs.get(id) === job) statusJobs.delete(id);
      statusRunning--;
      ui.drawSoon([]);
      pumpCredentialStatuses();
    }
  }
  function startCredentialStatuses() {
    const valid = new Set(keys.filter(function (k) { return k.adapter || apiKeyHasAgent(k.id); }).map(function (k) { return k.id; }));
    Array.from(statusJobs.keys()).forEach(function (id) { if (!valid.has(id)) cancelCredentialStatus(id, true); });
    statusStore.keys().forEach(function (id) { if (!valid.has(id)) statusStore.delete(id); });
    keys.forEach(function (k) { if (k.adapter || apiKeyHasAgent(k.id)) void requestCredentialStatus(k.id, false); });
  }
  /* The host pushes the statuses consoles asked for when a login, the clients loaded or a key's users change: a row
     shown here takes it at once (a read still on its way is dropped); one not shown is not taken. */
  function statusPushed(change) {
    let changed = false;
    if (change?.op === 'remove') {
      (change.ids || []).forEach(function (id) {
        if (!statusStore.peek(id) && !statusJobs.has(id)) return;
        cancelCredentialStatus(id, true);
        changed = true;
      });
    } else {
      (change?.items || []).forEach(function (row) {
        const hadJob = statusJobs.has(row.id);
        const prev = statusStore.peek(row.id);
        if (!prev && !hadJob) return;
        const next = statusEntry(row);
        if (!hadJob && prev && JSON.stringify(prev) === JSON.stringify(next)) return;
        cancelCredentialStatus(row.id, false, row);
        statusStore.set(row.id, next);
        changed = true;
      });
    }
    if (!changed) return;
    syncQuotaTargets();
    ui.drawSoon([]);
  }
  function credentialStatus(id) { return statusStore.get(id); }
  function credentialStatusPeek(id) { return statusStore.peek(id); }
  function managedQuotaRep(account) {
    const status = credentialStatusPeek(account?.id);
    return status?.loggedIn ? Object.assign({}, account, { loggedIn: true, quotaCapable: status.quota }) : null;
  }
  function apiKeyQuotaRep(keyId) {
    const memberId = credentialStatusPeek(keyId)?.quotaMember;
    const member = ui.member(memberId || '');
    return member ? Object.assign({}, member, { quotaCapable: true }) : null;
  }
  function apiKeyHasAgent(keyId) {
    return ui.members().some(function (member) { return member.kind === 'agent' && member.key === keyId; });
  }
  function rowError(id) { return actionErrors.get(id) || ''; }
  function setRowError(id, message) {
    if (!id) return;
    if (message) actionErrors.set(id, message);
    else actionErrors.delete(id);
    ui.render(['page', 'quotas']);
  }
  async function rowAction(id, work) {
    setRowError(id, '');
    try {
      return await work();
    } catch (error) {
      setRowError(id, error.message);
      return null;
    }
  }
  function quotaState(rep) {
    if (!rep) return null;
    const entry = quotaStore.get(rep.id);
    return entry && entry.fingerprint === quotaFingerprint(rep) ? entry : null;
  }
  function quotaLoading(rep) {
    const entry = quotaState(rep);
    return !!(entry?.pending || entry?.refreshing);
  }
  function setQuotaEntry(rep, fingerprint, patch) {
    const previous = quotaStore.peek(rep.id);
    const base = previous?.fingerprint === fingerprint ? previous : { fingerprint: fingerprint, windows: [], pending: false };
    quotaStore.set(rep.id, Object.assign({}, base, patch));
  }
  function settleJob(job, value) { if (!job.done) { job.done = true; job.resolve(value || []); } }
  function cancelJob(job) {
    if (!job || job.done) return;
    if (pending.get(job.rep.id) === job) pending.delete(job.rep.id);
    job.controller.abort();
    settleJob(job, []);
  }
  function pumpQuota() {
    if (ui.signal.aborted) return;
    while (running < 2) {
      const waiting = Array.from(pending.values()).filter(function (x) { return !x.started; });
      const job = waiting.find(function (x) { return x.force; }) || waiting[0];
      if (!job) return;
      job.started = true;
      running++;
      void readQuotaJob(job);
    }
  }
  function enqueueQuota(rep, { force = false, warm = false } = {}) {
    if (!rep || !quotaAllowed(rep)) return Promise.resolve([]);
    const fingerprint = quotaFingerprint(rep), old = pending.get(rep.id);
    if (old) {
      if (!force || old.force) return old.promise;
      cancelJob(old);
    }
    const controller = new AbortController();
    const job = { rep: rep, fingerprint: fingerprint, force: force, warm: warm, controller: controller, started: false, done: false };
    job.promise = new Promise(function (resolve) { job.resolve = resolve; });
    pending.set(rep.id, job);
    setQuotaEntry(rep, fingerprint, { pending: true });
    ui.drawSoon([]);
    pumpQuota();
    return job.promise;
  }
  async function readQuotaJob(job) {
    const rep = job.rep;
    try {
      const params = { adapter: rep.adapter };
      const query = rep.localDefault ? undefined : ('loggedIn' in rep ? { key: rep.id } : { member: rep.id });
      const stateQuery = job.force ? { ...(query || {}), fresh: true } : query;
      const request = (path) => ui.request('GET', path, undefined, job.controller.signal);
      let snapshot = await request(ui.apiPath('/api/adapters/:adapter/quota/state', params, stateQuery));
      // Hold the queue slot while the cold probe runs. Ordinary quota reads share the existing
      // flight and backoff. A successful empty snapshot is still an answer.
      const cold = !snapshot.windows.length && snapshot.updatedAt == null && !snapshot.failure && !snapshot.refreshing;
      if (cold && job.warm && wanted.get(rep.id)?.warm && !job.done && !job.changed) {
        await request(ui.apiPath('/api/adapters/:adapter/quota', params, query)).catch(() => {});
        snapshot = await request(ui.apiPath('/api/adapters/:adapter/quota/state', params, stateQuery));
      }
      const target = wanted.get(rep.id);
      const held = quotaStore.peek(rep.id);
      const older = held?.fingerprint === job.fingerprint && held.updatedAt != null && snapshot.updatedAt != null && snapshot.updatedAt < held.updatedAt;   /* a push already showed newer */
      if (!older && !job.changed && pending.get(rep.id) === job && target?.fingerprint === job.fingerprint && quotaFingerprint(rep) === job.fingerprint) {
        setQuotaEntry(rep, job.fingerprint, { id: snapshot.id, windows: snapshot.windows, updatedAt: snapshot.updatedAt, failure: snapshot.failure, refreshing: snapshot.refreshing, pending: false });
      }
      settleJob(job, snapshot.windows);
    } catch (error) {
      if (!job.changed && pending.get(rep.id) === job && !job.controller.signal.aborted) {
        setQuotaEntry(rep, job.fingerprint, { refreshing: false, failure: { message: error.message } });
      }
      settleJob(job, []);
    } finally {
      if (pending.get(rep.id) === job) {
        pending.delete(rep.id);
        const entry = quotaStore.peek(rep.id);
        if (entry) quotaStore.set(rep.id, Object.assign({}, entry, { pending: false }));
        const target = wanted.get(rep.id);
        if (job.changed && target) enqueueQuota(target.rep, { warm: job.warm && target.warm });
      }
      running--;
      ui.drawSoon([]);
      pumpQuota();
    }
  }
  /* Read again everything shown (after a reconnect, which may have missed pushes). */
  function quotaChanged() { wanted.forEach(function (target) { rereadQuota(target.rep); }); }
  /* A read already sent may answer from before the change: it is sent again once it returns. */
  function rereadQuota(rep) {
    const job = pending.get(rep.id);
    if (job) job.changed = job.started;
    else enqueueQuota(rep);
  }
  /* The host pushes each account's quota state in the shape the state query returns: a probe starting or settling
     is shown as it comes; a result it dropped (a credential or provider changed) is asked for again; an account it
     has nothing for and nothing is shown for needs no read. */
  function quotaPushed(change) {
    const rows = change?.op === 'upsert' || change?.op === 'replace' ? change.items : [];
    const gone = new Set(change?.op === 'remove' ? change.ids : []);
    let dirty = false;
    wanted.forEach(function (target) {
      const known = quotaState(target.rep);
      if (!known?.id) return;
      const row = rows.find(function (one) { return one.id === known.id; });
      if (row) {
        if (row.updatedAt != null && known.updatedAt != null && row.updatedAt < known.updatedAt) return;
        const next = { windows: row.windows, updatedAt: row.updatedAt, failure: row.failure, refreshing: row.refreshing };
        const same = known.updatedAt === next.updatedAt
          && known.refreshing === next.refreshing
          && JSON.stringify(known.windows) === JSON.stringify(next.windows)
          && JSON.stringify(known.failure ?? null) === JSON.stringify(next.failure ?? null);
        if (same) return;
        setQuotaEntry(target.rep, known.fingerprint, next);
        dirty = true;
      } else if (gone.has(known.id) || (change?.op === 'replace' && (known.updatedAt != null || known.refreshing))) {
        rereadQuota(target.rep);   /* what is shown is no longer held by the host */
      }
    });
    if (dirty) ui.drawSoon([]);
  }
  function clearQuota(id) { quotaStore.delete(id); wanted.delete(id); cancelJob(pending.get(id)); }
  function clearPending(id) {
    const entry = quotaStore.peek(id);
    if (entry?.pending) quotaStore.set(id, Object.assign({}, entry, { pending: false }));
  }
  function quotaTargetAdd(map, rep, warm = false) {
    if (rep && quotaAllowed(rep)) map.set(rep.id, { rep: rep, fingerprint: quotaFingerprint(rep), warm: warm });
  }
  function quotaElementVisible(note) {
    if (document.visibilityState === 'hidden') return false;
    return Array.from(document.querySelectorAll('[data-note="' + note + '"]')).some(function (el) { return el.getClientRects().length > 0; });
  }
  function quotaPanelShown() { return quotaElementVisible('keys-quota-panel'); }
  function memberSurfaceShown() { return document.visibilityState !== 'hidden' && (ui.shown('members') || ui.shown('member') || ui.shown('run')); }
  function scanMemberTargets(map, explicitId) {
    const live = new Set();
    if (!memberSurfaceShown() || document.visibilityState === 'hidden') {
      observed.forEach(function (_v, el) { observer?.unobserve(el); });
      observed.clear();
      return;
    }
    Array.from(document.querySelectorAll('[data-quota-member]')).forEach(function (el) {
      live.add(el);
      if (!observed.has(el)) { observed.set(el, false); observer?.observe(el); }
      const id = el.getAttribute('data-quota-member');
      if (id === explicitId && el.getClientRects().length) observed.set(el, true);
      if (!observed.get(el) || !el.getClientRects().length) return;
      quotaTargetAdd(map, ui.member(id));
    });
    Array.from(observed.keys()).forEach(function (el) { if (!live.has(el)) { observer?.unobserve(el); observed.delete(el); } });
  }
  function accountQuotaTargets(map) {
    if (!showingAccounts()) return;
    hlLocalAccountGroups().forEach(function (group) { quotaTargetAdd(map, group.rep, true); });
    keys.forEach(function (k) {
      quotaTargetAdd(map, k.adapter ? managedQuotaRep(k) : apiKeyQuotaRep(k.id), true);
    });
  }
  function syncQuotaTargets(explicitId) {
    if (ui.signal.aborted) return;
    const memberDemand = memberSurfaceShown() && document.querySelectorAll('[data-quota-member]').length > 0;
    const next = new Map();
    scanMemberTargets(next, explicitId);
    accountQuotaTargets(next);

    Array.from(wanted.keys()).forEach(function (id) {
      const target = next.get(id), job = pending.get(id);
      if (!target || (job && job.fingerprint !== target.fingerprint)) {
        cancelJob(job);
        clearPending(id);
      }
      if (!target) wanted.delete(id);
    });

    next.forEach(function (target, id) {
      const before = wanted.get(id);
      wanted.set(id, target);
      const entry = quotaStore.peek(id), job = pending.get(id);
      const openingAccount = target.warm && !before?.warm;
      if (job) {
        if (openingAccount && !job.force) job.warm = true;
        return;
      }
      if (id !== explicitId && (!before || before.fingerprint !== target.fingerprint || !entry || entry.fingerprint !== target.fingerprint || openingAccount)) {
        enqueueQuota(target.rep, { warm: target.warm });
      }
    });
    if (!adapterRows && !adaptersFailed && memberDemand) {
      void loadAdapters().then(function () { if (!ui.signal.aborted) syncQuotaTargets(); }, function () {});
    }
  }
  function refreshQuota(rep) {
    if (!rep) return Promise.resolve([]);
    syncQuotaTargets(rep.id);
    const target = wanted.get(rep.id);
    if (target?.fingerprint === quotaFingerprint(rep)) return enqueueQuota(rep, { force: true });
    return Promise.resolve([]);
  }

  function hlResetIn(ms, now) {
    if (ms == null) return '';
    const diff = ms - (now == null ? Date.now() : now);
    if (diff <= 0) return t('resetSoon');
    const mins = Math.ceil(diff / 60000), days = Math.floor(mins / 1440), hours = Math.floor((mins % 1440) / 60), rem = mins % 60;
    if (days > 0) return hours ? t('durDaysHours', days, hours) : t('durDays', days);
    if (hours > 0) return rem ? t('durHoursMins', hours, rem) : t('durHours', hours);
    return t('durMins', mins);
  }
  const quotaResetTick = ui.key('quotaReset');
  ui.registerTick('quotaReset', function (node) {
    const ts = Number(node.dataset.ts);
    return Number.isFinite(ts) ? hlResetIn(ts) : '';
  }, { slow: true });
  function hlRunQuotaGroups(windows, updatedAt, errorNote) {
    if (!windows || !windows.length) return [];
    const groups = [], byName = new Map();
    windows.forEach(function (w) {
      const raw = String(w.label || '').trim(), parts = raw.split(' · ');
      const group = parts.length > 1 ? parts[0] : '', name = parts.length > 1 ? parts.slice(1).join(' · ') : raw;
      const pct = w.usedPercent != null ? Math.min(100, Math.max(0, Math.round(w.usedPercent))) : null;
      const resetIn = hlResetIn(w.resetsAt);
      const resetTick = w.resetsAt != null ? { kind: quotaResetTick, ts: w.resetsAt } : null;
      const observedAt = w.cachedAt ?? updatedAt;
      const tip = [raw, pct != null ? t('usedPercent', pct) : '', w.resetsAt != null ? t('windowResetsAt', ui.formatTime(w.resetsAt)) : '', observedAt != null ? t('quotaCachedAt', ui.formatTime(observedAt)) : '', errorNote].filter(Boolean).join(' · ');
      const item = { label: raw, group: group, name: name, usedPercent: pct, resetsAt: w.resetsAt, resetIn: resetIn, resetTick: resetTick, tip: tip, gauge: { num: pct, tip: tip, aria: tip } };
      let entry = byName.get(group);
      if (!entry) { entry = { title: group, items: [] }; byName.set(group, entry); groups.push(entry); }
      entry.items.push(item);
    });
    return groups;
  }
  function quotaDetails(rep, memberId) {
    const state = quotaState(rep), loading = quotaLoading(rep);
    const failure = state?.failure;
    const errorNote = failure && [failure.message, failure.retryAt > Date.now() ? t('quotaRetryAt', ui.formatTime(failure.retryAt)) : ''].filter(Boolean).join(' · ');
    const groups = hlRunQuotaGroups(state?.windows, state?.updatedAt, errorNote);
    const emptyTip = errorNote || t(loading ? 'quotaLoading' : state?.updatedAt == null ? 'quotaNoSnapshot' : 'quotaUnavailable');
    return { groups: groups, loading: !groups.length && loading, label: t('quotaLabel'), emptyTip: emptyTip, resetLabel: t('resetLabel'), memberId: memberId };
  }
  function quotaRings(rep, memberId, placeholder) {
    const details = quotaDetails(rep, memberId);
    const rings = details.groups.flatMap(function (group) { return group.items.map(function (item) { return item.gauge; }); });
    if (!rings.length && !placeholder) return null;
    return { id: rep.id, memberId: memberId || null, rings: rings.length ? rings : [{ num: null, tip: details.emptyTip, aria: details.emptyTip }] };
  }


  const showingAccounts = () => document.visibilityState !== 'hidden' && (ui.shown('keys') || quotaPanelShown());

  /* A member that moves to another local login no longer shows the old login's quota. */
  localList.on(function (rows) {
    const previous = new Map(localAccounts.flatMap(group => group.members.map(id => [id, group.key])));
    for (const group of rows) {
      for (const id of group.members) {
        if (previous.get(id) !== group.key && (previous.has(id) || group.configured)) clearQuota(id);
      }
    }
    localAccounts = rows;
    if (!ui.signal.aborted && showingAccounts()) syncQuotaTargets();
    ui.render(['page', 'quotas']);
  });
  keyList.on(function (rows) {
    keys = rows;
    if (!keyList.ready()) return;
    startCredentialStatuses();
    if (showingAccounts()) syncQuotaTargets();
    ui.render(['page', 'quotas']);
  });
  tierList.on(function (rows) {
    if (!tierList.ready()) return;
    tiers = Object.fromEntries(rows.map(function (row) { return [row.key, row.tier]; }));
    ui.render(['page', 'quotas']);
  });
  function readKeys() {
    void tierList.load().catch(function () {});
    void localList.load().catch(function () {});
    return keyList.load();
  }

  async function readQuotaAccounts() {
    keysLoading = true;
    keysError = '';
    ui.render(['page', 'quotas']);
    try {
      await readKeys();
      /* Opening again: the list is still held, the statuses (dropped while nothing showed them) are asked for. */
      if (!ui.signal.aborted && showingAccounts()) {
        startCredentialStatuses();
        syncQuotaTargets();
      }
    } catch (failure) {
      if (!ui.signal.aborted) keysError = failure.message;
    } finally {
      if (!ui.signal.aborted) {
        keysLoading = false;
        ui.render(['page', 'quotas']);
      }
    }
  }

function hlProtocols() { return [['openai', t('protoOpenai')], ['openai-responses', t('protoResponses')], ['anthropic', 'Anthropic'], ['gemini', 'Gemini']]; }
function hlLocalAccountGroups() {
  return localAccounts.map(function (group) {
    const members = group.members.map(ui.member).filter(function (m) {
      return m && !m.key && m.adapter === group.adapter;
    });
    const repMember = members.find(function (m) { return m.id === group.rep; });
    const own = !group.customCmd && !group.configured;   /* 客户端自己的本机默认登录：没有成员在用时按适配器默认登录取额度 */
    const rep = repMember ? Object.assign({}, repMember, { quotaCapable: group.quota })
      : own ? { id: 'local:' + group.adapter, adapter: group.adapter, quotaCapable: group.quota, localDefault: true } : null;
    return { ...group, adapterName: group.adapter, members, rep: rep };
  }).filter(function (group) { return group.members.length > 0 || (!group.customCmd && !group.configured); });
}
function hlKeyQuotaRep(keyId) {
  return apiKeyQuotaRep(keyId);
}
function hlKeyQuotaRings(member) {
  return quotaRings(member, null, false);
}
function hlKeyQuotaDetails(member) {
  return quotaDetails(member, null);
}
function hlKeysRead() {
  return readKeys();
}
function hlKeysView({ prefix = 'hl', readOnly = false } = {}) {
  const sep = ui.tc('hl.common.sepList');
  const allKeys = keys;
  const allMembers = ui.members();
  const allTiers = tiers;
  const managed = allKeys.filter(function (key) { return key.adapter; }).map(function (account) {
    const status = credentialStatus(account.id);
    const rep = status?.loggedIn ? Object.assign({}, account, { loggedIn: true, quotaCapable: status.quota }) : null;
    return { key: account.id, adapterName: account.adapter, members: allMembers.filter(function (m) { return m.key === account.id; }),
      rep: rep, account: account, status: status };
  });
  const accounts = managed.concat(hlLocalAccountGroups()).map(function (g) {
    const account = g.account, rep = g.rep, status = g.status;
    const localGroup = !account;
    const client = account ? (account.adapterTitle || account.adapter) : (g.adapterTitle || g.adapterName);
    const statusPending = !!account && (!status || status.pending);
    const statusError = account ? status?.error || '' : '';
    const isToken = !!status?.token;
    const hasQuota = !!rep && quotaAllowed(rep);
    const usage = g.members.length ? t('usedBy', g.members.map(function (m) { return m.name; }).join(sep)) : t('notUsed');
    const tier = allTiers ? (allTiers[g.key] || '') : (account?.tier || '');
    const kv = [{ k: t('kvClient'), v: client }];
    if (tier) kv.push({ k: t('setTier'), v: tier });
    if (account?.methodName) kv.push({ k: t('authMode'), v: account.methodName });
    if (account) kv.push({ k: t('accountDir'), v: account.dir, copy: true });
    if (account?.proxy) kv.push({ k: t('kvProxy'), v: proxyLabel(account.proxy) });
    kv.push({ k: t('kvMembers'), v: g.members.map(function (m) {
      return m.name + ' (@' + m.handle + ')' + (m.enabled ? '' : ui.tc('hl.members.disabledTag'));
    }).join(sep) || t('notUsed') });
    if (g.customCmd) kv.push({ k: t('kvCommand'), v: g.customCmd });
    const quotas = hasQuota ? hlKeyQuotaDetails(rep) : null;
    const canManage = !readOnly && !!account;
    const stateKey = isToken ? (status?.loggedIn ? 'tokenConfigured' : 'tokenMissing') : (status?.loggedIn ? 'signedIn' : 'signedOut');
    const stateText = statusPending ? t('statusChecking') : statusError ? '' : account ? t(stateKey) : '';
    const quotaFailure = rep ? quotaState(rep)?.failure?.message || '' : '';
    const unavailable = account ? rowError(account.id) : rowError(g.key);
    const note = unavailable || (statusError ? t('rowUnavailable', statusError) :
      (hasQuota ? '' : quotaFailure) || (account && status?.quota === false ? t('noQuota') : localGroup && g.quota === false ? t('noQuota') : ''));   /* 有额度圆环时读取失败只画「—」，原因与重试时间在圆环的悬停提示里 */
    return {
      key: g.key, id: account?.id, title: account ? account.name : client,
      identity: { name: client, avatarPath: account?.icon || g.icon, color: account?.color || g.color },
      sub: [account ? client : t(g.configured || g.customCmd ? 'configuredAccount' : 'localAccount'),
        account?.methodName || '',
        isToken ? t('authToken') : '',
        tier,
        stateText,
        g.customCmd, usage,
        g.members.length && g.members.every(function (m) { return !m.enabled; }) ? ui.tc('hl.common.disabled') : ''].filter(Boolean).join(' · '),
      supportsQuota: hasQuota, quota: hasQuota ? quotaRings(rep, null, true) : null, quotaRefreshing: hasQuota && quotaLoading(rep),
      quotaNote: note,
      quotas: quotas, kv: kv,
      login: canManage && !statusPending && !statusError && !isToken && !!status?.canLogin && !status?.loggedIn,
      setToken: canManage && !statusPending && !statusError && isToken && !!status?.token && !status?.loggedIn,
      updateToken: canManage && !statusPending && !statusError && isToken && !!status?.token && !!status?.loggedIn,
      logout: canManage && !statusPending && !statusError && !isToken && !!status?.loggedIn,
      clearToken: canManage && !statusPending && !statusError && isToken && !!status?.loggedIn,
      remove: canManage,
      canEditTier: !readOnly,
      canEditProxy: canManage,
    };
  });
  const keyItems = allKeys.filter(function (k) { return k.protocol; }).map(function (k) {
    const users = allMembers.filter(function (m) { return m.key === k.id; });
    const status = credentialStatus(k.id);
    const quotaRep = hlKeyQuotaRep(k.id);
    const quotas = quotaRep ? hlKeyQuotaDetails(quotaRep) : null;
    const rings = quotas ? hlKeyQuotaRings(quotaRep, quotas.groups) : null;
    const failure = rowError(k.id) || (status?.error ? t('rowUnavailable', status.error) : quotaRep && !rings ? quotaState(quotaRep)?.failure?.message || '' : '');
    return {
      id: k.id,
      name: k.name,
      sub: k.protocol + ' · ' + (k.endpoint || t('defaultEndpoint')) + (k.proxy ? ' · ' + t('kvProxy') + ' ' + proxyLabel(k.proxy) : '') + ' · ' + (users.length ? t('usedBy', users.map(function (m) { return m.name; }).join(sep)) : t('notUsed')),
      quota: rings,
      quotas: quotas, client: quotaRep?.adapter,
      quotaRefreshing: !!quotaRep && quotaLoading(quotaRep),
      quotaNote: failure,
    };
  }).filter(function (key) { return !readOnly || key.quotas; });
  return {
    accounts: accounts,
    accountListId: prefix + '-accounts',
    keyListId: prefix + '-keys',
    manageKeys: !readOnly,
    showKeys: !readOnly || keyItems.length > 0,
    canAddAccount: !readOnly,
    keys: keyItems,
  };
}
function hlKeyQuotaTarget(key) {
  if (!key) return null;
  const item = keys.find(function (k) { return k.id === key; });
  if (item) {
    if (item.adapter) return managedQuotaRep(item);
    return hlKeyQuotaRep(item.id);
  }
  const local = hlLocalAccountGroups().find(function (g) { return g.key === key; });
  return quotaAllowed(local?.rep) ? local.rep : null;
}
actions.hlKeyQuotaRefresh = function (d) {
  const rep = hlKeyQuotaTarget(d?.key);
  if (!rep) return;
  const req = refreshQuota(rep);
  ui.render([]);
  return req;
};
async function hlAccountTerminal(account) {
  const terminal = await ui.request('POST', ui.apiPath('/api/keys/:id/login', { id: account.id }), {});
  const title = t('loginTitle', account.name);
  const command = ui.openResult('terminal', { path: terminal.path, note: account.dir ? t('loginDir', account.dir) : '' }, title, async function (frame) {
    if (frame.code !== 0 || frame.signal || ui.dialogState()?.result !== command) return;
    // Verifying a finished login belongs to the terminal, not the visibility-scoped row queue.
    // The row itself takes the status the host pushes once the login ends.
    const status = await readCredentialStatusAt(account.id, AbortSignal.timeout(15_000)).catch(function () { return null; });
    if (!status?.loggedIn || ui.signal.aborted || ui.dialogState()?.result !== command) return;
    ui.closeDialog();
    ui.toast(t('loginSaved', account.name));
  });
}
function hlAccountAddFields(clients, adapterName, methodId, values) {
  const selected = clients.find(function (a) { return a.name === adapterName; }) || clients[0];
  const methods = accountMethodsOf(selected);
  const method = (methodId && methods.find(function (m) { return m.id === methodId; })) || methods[0] || null;
  const defaultName = method ? (selected.title + ' · ' + method.name) : '';
  const fields = [
    { id: 'hl-account-name', label: ui.tc('hl.common.name'), value: values.name || defaultName, req: true },
    { id: 'hl-account-client', label: t('kvClient'), value: selected.name,
      options: clients.map(function (a) { return [a.name, a.title]; }), change: ui.key('hlAccountAddClient') }
  ];
  if (methods.length > 1) {
    fields.push({ id: 'hl-account-method', label: t('authMode'), value: method ? method.id : '',
      options: methods.map(function (m) { return [m.id, m.name]; }), change: ui.key('hlAccountAddMethod') });
  }
  const tokenCap = method && method.token;
  if (tokenCap) {
    fields.push({ id: 'hl-account-token', label: t('tokenLabel'), value: values.token || '', req: true,
      placeholder: tokenCap.placeholder || '', help: tokenCap.help || '' });
  }
  fields.push({ id: 'hl-account-dir', label: t('accountDir'), value: values.dir || '', req: true,
    foot: t('accountDirHelp'), links: [{ label: t('chooseDir'), act: ui.key('hlAccountPickDir') }] });
  return { fields: fields, method: method, defaultName: defaultName };
}
function hlAccountAddSync(adapterName, methodId) {
  const form = ui.dialogState();
  if (!form?.accountAdd) return;
  ui.syncDialog();
  const values = {
    name: ui.dialogField('hl-account-name')?.value || '',
    token: ui.dialogField('hl-account-token')?.value || '',
    dir: ui.dialogField('hl-account-dir')?.value || form.accountAdd.draft.dir
  };
  const autoName = !values.name || values.name === (form.accountAdd.nameDefault || '');
  const next = hlAccountAddFields(form.accountAdd.clients, adapterName, methodId,
    { name: autoName ? '' : values.name, token: values.token, dir: values.dir });
  form.accountAdd.adapter = adapterName;
  form.accountAdd.method = next.method ? next.method.id : '';
  form.accountAdd.nameDefault = next.defaultName;
  form.fields = next.fields;
  form.ok = next.method && next.method.token ? ui.tc('hl.common.save') : t('login');
  ui.render([]);
  // The engine keeps an untouched text input's value across a field refresh; when the name is still the default,
  // write the new default straight into the input so the browser shows the client/method that will be saved.
  if (autoName) {
    const input = typeof document !== 'undefined' ? document.getElementById('hl-account-name') : null;
    if (input) input.value = next.defaultName;
  }
}
changes.hlAccountAddClient = function (e) { hlAccountAddSync(e.target.value, ''); };
changes.hlAccountAddMethod = function (e) { hlAccountAddSync(ui.dialogState()?.accountAdd?.adapter, e.target.value); };
actions.hlAccountAdd = async function () {
  const previous = ui.dialogState(), route = ui.route().route;
  const [draft, adapters] = await Promise.all([
    ui.request('POST', '/api/keys/accounts/draft', {}),
    adapterList.refresh().then(function () {
      adapterRows = adapterList.list();
      adaptersFailed = false;
      return adapterRows;
    }),
  ]).catch(function (error) { ui.fail(error); return []; });
  if (!draft || !adapters || ui.dialogState() !== previous || ui.route().route !== route) return;
  const clients = adapters
    .filter(function (a) { return a.detected?.installed && a.capabilities?.account && a.capabilities.accountMethods?.length; })
    .map(function (a) { return { name: a.name, title: a.title || a.name, methods: a.capabilities.accountMethods }; });
  if (!clients.length) {
    ui.toast(t('noAccountClients'));
    return;
  }
  const initial = hlAccountAddFields(clients, clients[0].name, '', { dir: draft.dir });
  const state = { draft: draft, clients: clients, adapter: clients[0].name, method: initial.method ? initial.method.id : '', nameDefault: initial.defaultName };
  ui.dialog({ title: t('addAccount'), ok: initial.method && initial.method.token ? ui.tc('hl.common.save') : t('login'),
    accountAdd: state, fields: initial.fields, on: function () {
      const name = ui.val('hl-account-name'), adapter = ui.val('hl-account-client'), dir = ui.val('hl-account-dir');
      const methods = accountMethodsOf(state.clients.find(function (a) { return a.name === adapter; }));
      const methodId = state.method || (methods[0] && methods[0].id);
      const method = methods.find(function (m) { return m.id === methodId; });
      const token = method && method.token ? ui.val('hl-account-token') : '';
      if (!name || !dir || (method && method.token && !token)) return false;
      const body = { id: draft.id, name: name, adapter: adapter, dir: dir };
      if (method) body.method = method.id;
      if (token) body.token = token;
      return (async function () {
        const account = await ui.request('POST', '/api/keys/accounts', body);
        if (method && method.token) ui.toast(t('tokenSaved', account.name));
        else await hlAccountTerminal(account).catch(ui.fail);
      })();
    } });
};
actions.hlAccountToken = function (d) {
  const account = keys.find(function (k) { return k.id === d.id; });
  const tokenCap = credentialStatusPeek(account?.id)?.token;
  if (!account || !tokenCap) return;
  ui.dialog({ title: t('tokenTitle', account.name), ok: ui.tc('hl.common.save'), fields: [
    { id: 'hl-account-token', label: t('tokenLabel'), value: '', req: true,
      placeholder: tokenCap.placeholder || '', help: tokenCap.help || '' }
  ], on: function () {
    const token = ui.val('hl-account-token');
    if (!token) return false;
    return (async function () {
      await ui.request('POST', ui.apiPath('/api/keys/:id/token', { id: account.id }), { token: token });
      setRowError(account.id, '');
      ui.toast(t('tokenSaved', account.name));
    })();
  } });
};
actions.hlAccountPickDir = async function () {
  const form = ui.dialogState(), field = ui.dialogField('hl-account-dir');
  if (!field) return;
  const picked = await ui.request('POST', '/api/console/directory/pick', { title: t('chooseDir'), initial: ui.val(field.id) }).catch(ui.fail);
  if (!picked?.path || ui.dialogState() !== form) return;
  field.value = picked.path;
  document.getElementById(field.id).value = picked.path;
};
actions.hlAccountLogin = function (d) {
  return rowAction(d?.id, function () {
    const account = keys.find(function (k) { return k.id === d.id; });
    if (!account) throw new Error(t('clientUnavailable'));
    return hlAccountTerminal(account);
  });
};
actions.hlAccountLogout = function (d) {
  const account = keys.find(function (k) { return k.id === d.id; });
  if (!account) return;
  const isToken = !!credentialStatusPeek(account?.id)?.token;
  ui.dialog({ title: t(isToken ? 'tokenClearTitle' : 'logoutTitle', account.name),
    text: t(isToken ? 'tokenClearText' : 'logoutText'),
    ok: t(isToken ? 'tokenClear' : 'logout'), danger: true,
    on: async function () {
      const result = await ui.request('POST', ui.apiPath('/api/keys/:id/logout', { id: account.id }), {});
      setRowError(account.id, '');
      if (result?.warning) ui.toast(result.warning);
    } });
};
function proxyLabel(proxy) { return proxy === 'direct' ? t('proxyDirect') : proxy; }
actions.hlKeyProxy = function (d) {
  const item = d?.id && keys.find(function (k) { return k.id === d.id; });
  if (!item) return;
  const saved = item.proxy || '';
  ui.dialog({ title: t('proxyTitle', item.name), ok: ui.tc('hl.common.save'), text: t('proxyText'), fields: [
    { id: 'hl-key-proxy-mode', label: t('proxyMode'), value: !saved ? 'follow' : saved === 'direct' ? 'direct' : 'custom',
      options: [['follow', t('proxyFollow')], ['direct', t('proxyDirect')], ['custom', t('proxyCustom')]] },
    { id: 'hl-key-proxy-url', label: t('proxyUrl'), value: saved === 'direct' ? '' : saved, placeholder: 'http://127.0.0.1:7890', help: t('proxyUrlHelp') }
  ], on: function () {
    const mode = ui.val('hl-key-proxy-mode'), url = ui.val('hl-key-proxy-url');
    if (mode === 'custom' && !url) { ui.toast(t('proxyUrlMissing')); return false; }
    const proxy = mode === 'follow' ? null : mode === 'direct' ? 'direct' : url;
    return (async function () {
      await ui.request('POST', ui.apiPath('/api/keys/:id/proxy', { id: item.id }), { proxy: proxy });
      ui.toast(t('proxySaved'));
    })();
  } });
};
actions.hlAccountTier = function (d) {
  if (!d?.key) return;
  const current = tiers ? (tiers[d.key] || '') : (keys.find(function (key) { return key.id === d.key; })?.tier || '');
  ui.dialog({ title: t('tierTitle', d.title || d.key), ok: ui.tc('hl.common.save'), fields: [
    { id: 'hl-account-tier', label: t('setTier'), value: current, help: t('tierHelp') }
  ], on: function () {
    const tier = ui.val('hl-account-tier');
    return (async function () {
      const result = await ui.request('POST', '/api/keys/tiers', { key: d.key, tier: tier });
      ui.toast(t(result.tier ? 'tierSaved' : 'tierCleared'));
    })();
  } });
};

actions.hlKeyEdit = function (d) {
  const cur = d.id ? keys.find(function (k) { return k.id === d.id; }) : null;
  ui.dialog({ title: cur ? t('editTitle', cur.name) : t('addTitle'), ok: ui.tc('hl.common.save'), danger: false, text: t('formText'),
    fields: [
      { id: 'hl-key-name', label: ui.tc('hl.common.name'), value: cur ? cur.name : '', req: true, placeholder: t('namePh') },
      { id: 'hl-key-protocol', label: t('protoLabel'), options: hlProtocols(), value: cur ? cur.protocol : 'openai' },
      { id: 'hl-key-endpoint', label: t('endpointLabel'), value: cur ? (cur.endpoint || '') : '', placeholder: 'https://example.com/v1', help: t('endpointHelp') },
      { id: 'hl-key-secret', label: 'API key', value: '', req: !cur, placeholder: cur ? t('secretKeepPh') : 'sk-…', help: t('secretHelp') }],
    on: function () {
      const name = ui.val('hl-key-name'), secret = ui.val('hl-key-secret'); if (!name || (!cur && !secret)) return false;
      const body = { name: name, protocol: ui.val('hl-key-protocol'), endpoint: ui.val('hl-key-endpoint') }; if (cur) body.id = cur.id; if (secret) body.apiKey = secret;
      return ui.save(ui.request('POST', '/api/keys', body));
    } });
};
actions.hlKeyTry = function (d) {
  const k = keys.find(function (x) { return x.id === d.id; }), size = function (n) { const u = n % 1024 === 0 ? 1024 : 1000; return n >= u * u ? +(n / (u * u)).toFixed(1) + 'M' : Math.round(n / u) + 'K'; };
  return rowAction(d?.id, async function () {
    const r = await ui.request('GET', ui.apiPath('/api/keys/:id/models', { id: d.id }));
    const lines = r.models.map(function (m) { return m.id + (m.name ? ' (' + m.name + ')' : '') + (m.contextWindow ? t('modelCtx', size(m.contextWindow)) : '') + (m.maxOutput ? t('modelOut', size(m.maxOutput)) : ''); });
    ui.dialog({ kind: 'hlText', title: t('tryTitle', k.name, r.models.length), wide: true, args: { text: lines.join('\n') || t('tryEmpty') } });
  });
};
actions.hlKeyRemove = function (d) {
  const k = keys.find(function (x) { return x.id === d.id; });
  if (!k) return;
  const sep = ui.tc('hl.common.sepList');
  const using = ui.members().filter(function (m) { return m.key === d.id; });
  const baseText = k.adapter ? t('delAccount', k.dir) : t('delText');
  const text = using.length
    ? baseText + '\n' + t('delInUse', using.map(function (m) { return m.name + (m.enabled ? '' : ui.tc('hl.members.disabledTag')); }).join(sep))
    : baseText;
  ui.dialog({ title: t('delTitle', k.name), text: text, ok: ui.tc('hl.common.delete'), danger: true,
    on: async function () {
      const result = await ui.request('DELETE', ui.apiPath('/api/keys/:id', { id: d.id }));
      setRowError(d.id, '');
      clearQuota(d.id);
      if (result?.warning) ui.toast(result.warning);
    } });
};

  models.page = function () { return { ...hlKeysView(), keysLoading, keysError }; };
  models.quotas = function () {
    const topicId = ui.shown('ops.topic') ? ui.topic()?.id : '';
    const base = !keysLoading && !keysError ? hlKeysView({ prefix: topicId ? 'ops-' + topicId : 'ops', readOnly: true }) : null;
    return { ...base, keysLoading, keysError };
  };
  models.memberQuota = function (input) {
    const member = ui.member(input && input.id);
    if (!member || input.removed) return {};
    const canRefresh = quotaAllowed(member), refreshing = quotaLoading(member);
    const quota = quotaDetails(member, member.id);
    if (canRefresh) {
      quota.action = {
        icon: 'refresh',
        label: t('refreshQuota'),
        act: 'plugin:keys/refreshMemberQuota',
        args: { id: member.id },
        busy: refreshing,
      };
    }
    return { rings: quotaRings(member, member.id, true), quota: quota, canRefresh: canRefresh, quotaRefreshing: refreshing };
  };
  actions.refreshMemberQuota = function (d) {
    return refreshQuota(ui.member(d && d.id));
  };
  actions.readQuotaAccounts = readQuotaAccounts;
  if (typeof IntersectionObserver === 'function') {
    observer = new IntersectionObserver(function (entries) {
      entries.forEach(function (entry) { if (observed.has(entry.target)) observed.set(entry.target, !!entry.isIntersecting); });
      syncQuotaTargets();
    });
  }
  document.addEventListener('visibilitychange', function () {
    update();
  }, { signal: ui.signal });

  function update() {
    const curMembers = membersSig();
    const membersChanged = listedMembers !== curMembers;
    listedMembers = curMembers;
    const accountsOpen = showingAccounts();
    const opening = accountsOpen && !accountsActive;
    const memberOpen = memberSurfaceShown();
    if ((opening || (memberOpen && !memberSurfaceActive)) && adaptersFailed) adaptersFailed = false;
    accountsActive = accountsOpen;
    memberSurfaceActive = memberOpen;
    if (!accountsOpen) cancelAllCredentialStatuses(true);
    if (opening) void readQuotaAccounts().catch(ui.fail);
    else if (membersChanged && accountsOpen && keyList.ready()) startCredentialStatuses();   /* a key an agent now uses shows its status */
    syncQuotaTargets();
  }

  return {
    update: update,
    dispose() {
      observer?.disconnect();
      observed.clear();
      Array.from(pending.values()).forEach(cancelJob);
      cancelAllCredentialStatuses(true);
    },
    events: {
      'keys.quota': quotaPushed,
      'keys.status': statusPushed,
      /* A reconnect may have missed pushes: what is shown is asked for again. */
      'push.connected': function () {
        quotaChanged();
        if (showingAccounts()) statusStore.keys().forEach(function (id) { void requestCredentialStatus(id, true); });
      },
    },
    actions, inputs, changes, models,
  };
}
