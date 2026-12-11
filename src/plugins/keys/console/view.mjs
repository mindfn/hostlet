export default function (ui) {
  ui.registerMemberCredentials(() => ui.request('GET', '/api/keys'));
  const t = ui.t;
  const models = {}, actions = {}, inputs = {}, changes = {};
  const membersSig = () => JSON.stringify(ui.members().map((m) => [m.id, m.adapter, m.key, m.options, m.env, m.enabled]));
  let accountsActive = false, burnView = '', memberSurfaceActive = false, keysLoading = true, keysError = '';
  let localAccounts = [], localRead = 0, listedMembers = membersSig();
  let range = '24h', historyAccount = '', historyWindow = '';
  let burn = null, burnLoading = true, burnError = '', sampling = false, sampleMessage = '', burnRequest = 0;

  let adapterRows = null, keys = [], tiers = null, adaptersRead = null, adaptersReadGen = -1, adaptersGen = 0, adaptersFailed = false;
  function loadAdapters() {
    if (adapterRows) return Promise.resolve(adapterRows);
    if (!adaptersRead || adaptersReadGen !== adaptersGen) {
      const gen = adaptersGen;
      adaptersReadGen = gen;
      adaptersRead = ui.request('GET', '/api/adapters').then(function (value) {
        if (gen === adaptersGen) {
          adapterRows = value;
          adaptersFailed = false;
        }
        return value;
      }, function (error) {
        if (gen === adaptersGen) adaptersFailed = true;
        throw error;
      }).finally(function () {
        if (adaptersReadGen === gen) adaptersRead = null;
      });
    }
    return adaptersRead;
  }
  function invalidateAdapters() {
    adapterRows = null;
    adaptersFailed = false;
    adaptersGen++;
  }

  const quotaStore = ui.keyed('quota'), wanted = new Map(), pending = new Map(), observed = new Map();
  let running = 0, observer = null;
  function quotaFingerprint(rep) { return JSON.stringify([rep.adapter, rep.key, rep.options, rep.env, rep.loggedIn]); }
  function adapterOf(rep) { return (adapterRows || []).find(function (a) { return a.name === rep?.adapter; }); }
  function accountMethodsOf(a) { return (a && a.methods) || []; }
  function quotaAllowed(rep) { return !!rep && (!('loggedIn' in rep) || !!rep.loggedIn) && (rep.quotaCapable ?? !!adapterOf(rep)?.capabilities?.quota); }

  const statusStore = ui.keyed('credentialStatus'), statusJobs = new Map(), statusQueue = [], actionErrors = new Map();
  let statusRunning = 0;
  function removeQueuedStatus(job) {
    const at = statusQueue.indexOf(job);
    if (at >= 0) statusQueue.splice(at, 1);
  }
  function cancelCredentialStatus(id, clear) {
    const job = statusJobs.get(id);
    if (job) {
      removeQueuedStatus(job);
      job.controller.abort();
      job.resolve(null);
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
    ui.drawSoon();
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
  function readCredentialStatusAt(id, signal) { return ui.request('GET', '/api/keys/' + encodeURIComponent(id) + '/status', undefined, signal); }
  async function readCredentialStatus(job) {
    const id = job.id, controller = job.controller, timeout = AbortSignal.timeout(15_000);
    try {
      const result = await readCredentialStatusAt(id, AbortSignal.any([controller.signal, timeout]));
      const current = statusJobs.get(id) === job && !controller.signal.aborted && !timeout.aborted;
      if (current) {
        statusStore.set(id, Object.assign({ ready: true }, result));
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
      ui.drawSoon();
      pumpCredentialStatuses();
    }
  }
  function startCredentialStatuses() {
    const valid = new Set(keys.filter(function (k) { return k.adapter || apiKeyHasAgent(k.id); }).map(function (k) { return k.id; }));
    Array.from(statusJobs.keys()).forEach(function (id) { if (!valid.has(id)) cancelCredentialStatus(id, true); });
    statusStore.keys().forEach(function (id) { if (!valid.has(id)) statusStore.delete(id); });
    keys.forEach(function (k) { if (k.adapter || apiKeyHasAgent(k.id)) void requestCredentialStatus(k.id, false); });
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
    ui.render();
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
  function enqueueQuota(rep, force) {
    if (!rep || !quotaAllowed(rep)) return Promise.resolve([]);
    const fingerprint = quotaFingerprint(rep), old = pending.get(rep.id);
    if (old) {
      if (!force || old.force) return old.promise;
      cancelJob(old);
    }
    const controller = new AbortController();
    const job = { rep: rep, fingerprint: fingerprint, force: !!force, controller: controller, started: false, done: false };
    job.promise = new Promise(function (resolve) { job.resolve = resolve; });
    pending.set(rep.id, job);
    setQuotaEntry(rep, fingerprint, { pending: true });
    ui.drawSoon();
    pumpQuota();
    return job.promise;
  }
  async function readQuotaJob(job) {
    const rep = job.rep;
    try {
      const path = '/api/adapters/' + encodeURIComponent(rep.adapter) + '/quota/state?' + ('loggedIn' in rep ? 'key=' : 'member=') + encodeURIComponent(rep.id) + (job.force ? '&fresh=true' : '');
      const snapshot = await ui.request('GET', path, undefined, job.controller.signal);
      const target = wanted.get(rep.id);
      if (!job.changed && pending.get(rep.id) === job && target?.fingerprint === job.fingerprint && quotaFingerprint(rep) === job.fingerprint) {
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
        if (job.changed && wanted.has(rep.id)) enqueueQuota(rep, false);
      }
      running--;
      ui.drawSoon();
      pumpQuota();
    }
  }
  function quotaChanged(data) {
    wanted.forEach(function (target, id) {
      if (data?.name && data.name !== target.rep.adapter) return;
      const known = quotaState(target.rep);
      if (data?.id && known?.id && data.id !== known.id) return;
      const job = pending.get(id);
      if (job) job.changed = job.started;
      else enqueueQuota(target.rep, false);
    });
  }
  function clearQuota(id) { quotaStore.delete(id); wanted.delete(id); cancelJob(pending.get(id)); }
  function clearPending(id) {
    const entry = quotaStore.peek(id);
    if (entry?.pending) quotaStore.set(id, Object.assign({}, entry, { pending: false }));
  }
  function quotaTargetAdd(map, rep) { if (rep && quotaAllowed(rep)) map.set(rep.id, { rep: rep, fingerprint: quotaFingerprint(rep) }); }
  function quotaElementVisible(note) {
    if (document.visibilityState === 'hidden') return false;
    return Array.from(document.querySelectorAll('[data-note="' + note + '"]')).some(function (el) { return el.getClientRects().length > 0; });
  }
  function quotaPanelShown() { return quotaElementVisible('keys-quota-panel'); }
  function quotaHistoryShown() { return quotaElementVisible('keys-quota-history'); }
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
    hlLocalAccountGroups().forEach(function (group) { quotaTargetAdd(map, group.rep); });
    keys.forEach(function (k) {
      quotaTargetAdd(map, k.adapter ? managedQuotaRep(k) : apiKeyQuotaRep(k.id));
    });
  }
  function syncQuotaTargets(explicitId) {
    if (ui.signal.aborted) return;
    const memberDemand = memberSurfaceShown() && document.querySelectorAll('[data-quota-member]').length > 0;
    const next = new Map();
    accountQuotaTargets(next);
    scanMemberTargets(next, explicitId);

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
      if (job) return;
      if (id !== explicitId && (!before || before.fingerprint !== target.fingerprint || !entry || entry.fingerprint !== target.fingerprint)) enqueueQuota(target.rep, false);
    });
    if (!adapterRows && !adaptersFailed && memberDemand) {
      void loadAdapters().then(function () { if (!ui.signal.aborted) syncQuotaTargets(); }, function () {});
    }
  }
  function refreshQuota(rep) {
    if (!rep) return Promise.resolve([]);
    syncQuotaTargets(rep.id);
    const target = wanted.get(rep.id);
    if (target?.fingerprint === quotaFingerprint(rep)) return enqueueQuota(rep, true);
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
  const quotaText = ui.reads('quotaText', { remaining: hlResetIn });
  function hlRunQuotaGroups(windows, updatedAt, errorNote) {
    if (!windows || !windows.length) return [];
    const groups = [], byName = new Map();
    windows.forEach(function (w) {
      const raw = String(w.label || '').trim(), parts = raw.split(' · ');
      const group = parts.length > 1 ? parts[0] : '', name = parts.length > 1 ? parts.slice(1).join(' · ') : raw;
      const pct = w.usedPercent != null ? Math.min(100, Math.max(0, Math.round(w.usedPercent))) : null;
      const resetIn = quotaText.remaining(w.resetsAt);
      const observedAt = w.cachedAt ?? updatedAt;
      const tip = [raw, pct != null ? t('usedPercent', pct) : '', w.resetsAt != null ? t('windowResetsAt', ui.formatTime(w.resetsAt)) : '', observedAt != null ? t('quotaCachedAt', ui.formatTime(observedAt)) : '', errorNote].filter(Boolean).join(' · ');
      const item = { label: raw, group: group, name: name, usedPercent: pct, resetsAt: w.resetsAt, resetIn: resetIn, tip: tip, gauge: { num: pct, tip: tip, aria: tip } };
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
    const emptyTip = errorNote || t(loading ? 'quotaLoading' : state?.updatedAt == null ? 'quotaUnsampled' : 'quotaUnavailable');
    return { groups: groups, loading: !groups.length && loading, label: t('quotaLabel'), emptyTip: emptyTip, resetLabel: t('resetLabel'), memberId: memberId };
  }
  function quotaRings(rep, memberId, placeholder) {
    const details = quotaDetails(rep, memberId);
    const rings = details.groups.flatMap(function (group) { return group.items.map(function (item) { return item.gauge; }); });
    if (!rings.length && !placeholder) return null;
    return { id: rep.id, memberId: memberId || null, rings: rings.length ? rings : [{ num: null, tip: details.emptyTip, aria: details.emptyTip }] };
  }


  const showingAccounts = () => document.visibilityState !== 'hidden' && (ui.shown('keys') || quotaPanelShown());

  async function readLocalAccounts() {
    const reading = ++localRead;
    const rows = await ui.request('GET', '/api/keys/accounts/local');
    if (ui.signal.aborted || reading !== localRead) return;
    const previous = new Map(localAccounts.flatMap(group => group.members.map(id => [id, group.key])));
    for (const group of rows) {
      for (const id of group.members) {
        if (previous.get(id) !== group.key && (previous.has(id) || group.configured)) clearQuota(id);
      }
    }
    localAccounts = rows;
    return true;
  }

  async function refreshLocalAccounts() {
    if (!showingAccounts() || !(await readLocalAccounts())) return;
    if (!ui.signal.aborted && showingAccounts()) {
      syncQuotaTargets();
      ui.render();
    }
  }

  async function readStaticKeys() {
    const rows = await ui.request('GET', '/api/keys');
    if (ui.signal.aborted) return;
    keys = rows;
    startCredentialStatuses();
    if (showingAccounts()) syncQuotaTargets();
    ui.render();
  }
  async function readTiers() {
    const rows = await ui.request('GET', '/api/keys/tiers');
    if (ui.signal.aborted) return;
    tiers = rows || {};
    ui.render();
  }
  async function readKeys() {
    void readTiers().catch(function () {});
    void readLocalAccounts().then(function (changed) {
      if (changed && showingAccounts() && !ui.signal.aborted) {
        syncQuotaTargets();
        ui.render();
      }
    }).catch(function () {});
    await readStaticKeys();
  }

  async function readBurn(tab, quiet = false) {
    const reading = ++burnRequest;
    const query = new URLSearchParams({ includeUsage: 'false' });
    if (tab === 'usage') {
      query.set('range', range);
      query.set('includePoints', 'true');
    }
    burnError = '';
    if (!quiet) {
      burnLoading = true;
      ui.render();
    }
    try {
      const result = await ui.request('GET', '/api/keys/quotas/burn?' + query);
      if (reading !== burnRequest || ui.signal.aborted) return;
      burn = result;
      if (tab === 'usage' && !historyAccount) {
        const firstPlottable = result.accounts.find(account => Object.values(account.windows)
          .some(window => window.points?.some(point => point.usedPercent != null)));
        if (firstPlottable) historyAccount = firstPlottable.key;
      }
    } catch (failure) {
      if (reading === burnRequest && !ui.signal.aborted) burnError = failure.message;
    } finally {
      if (reading === burnRequest && !ui.signal.aborted) {
        burnLoading = false;
        ui.render();
      }
    }
  }

  function refreshBurn() {
    if (burnView) return readBurn(burnView, true);
  }

  async function readQuotaAccounts() {
    keysLoading = true;
    keysError = '';
    ui.render();
    try {
      await readKeys();
    } catch (failure) {
      if (!ui.signal.aborted) keysError = failure.message;
    } finally {
      if (!ui.signal.aborted) {
        keysLoading = false;
        ui.render();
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
    return { ...group, adapterName: group.adapter, members, rep: repMember ? Object.assign({}, repMember, { quotaCapable: group.quota }) : null };
  }).filter(function (group) { return group.members.length > 0; });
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
    kv.push({ k: t('kvMembers'), v: g.members.map(function (m) {
      return m.name + ' (@' + m.handle + ')' + (m.enabled ? '' : ui.tc('hl.members.disabledTag'));
    }).join(sep) || t('notUsed') });
    if (g.customCmd) kv.push({ k: t('kvCommand'), v: g.customCmd });
    const quotas = hasQuota ? hlKeyQuotaDetails(rep) : null;
    const canManage = !readOnly && !!account && ui.isLocalConsole();
    const stateKey = isToken ? (status?.loggedIn ? 'tokenConfigured' : 'tokenMissing') : (status?.loggedIn ? 'signedIn' : 'signedOut');
    const stateText = statusPending ? t('statusChecking') : statusError ? '' : account ? t(stateKey) : '';
    const quotaFailure = rep ? quotaState(rep)?.failure?.message || '' : '';
    const unavailable = account ? rowError(account.id) : rowError(g.key);
    const note = unavailable || (statusError ? t('rowUnavailable', statusError) :
      quotaFailure || (account && status?.quota === false ? t('noQuota') : localGroup && g.quota === false ? t('noQuota') : ''));
    return {
      key: g.key, id: account?.id, title: account ? account.name : client,
      identity: { name: client, avatarPath: account?.icon || g.icon, color: account?.color || g.color },
      sub: [account ? client : t(g.configured ? 'configuredAccount' : 'localAccount'),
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
      remove: canManage && !g.members.length,
      canEditTier: !readOnly,
    };
  });
  const keyItems = allKeys.filter(function (k) { return k.protocol; }).map(function (k) {
    const users = allMembers.filter(function (m) { return m.key === k.id; });
    const status = credentialStatus(k.id);
    const quotaRep = hlKeyQuotaRep(k.id);
    const quotas = quotaRep ? hlKeyQuotaDetails(quotaRep) : null;
    const failure = rowError(k.id) || (status?.error ? t('rowUnavailable', status.error) : quotaRep ? quotaState(quotaRep)?.failure?.message || '' : '');
    return {
      id: k.id,
      name: k.name,
      sub: k.protocol + ' · ' + (k.endpoint || t('defaultEndpoint')) + ' · ' + (users.length ? t('usedBy', users.map(function (m) { return m.name; }).join(sep)) : t('notUsed')),
      quota: quotas ? hlKeyQuotaRings(quotaRep, quotas.groups) : null,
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
    canAddAccount: !readOnly && ui.isLocalConsole(),
    keys: keyItems,
  };
}
function hlBurnRateText(value) {
  if (value == null) return '—';
  if (value === 0) return '0%/h';
  return (Math.abs(value) < 10 ? value.toFixed(1) : String(Math.round(value))).replace(/\.0$/, '') + '%/h';
}
function hlBurnDuration(ms) {
  if (ms == null || !Number.isFinite(ms)) return '—';
  if (ms <= 0) return t('depleted');
  if (ms < 60_000) return t('lessThanMinute');
  if (ms < 3_600_000) return t('minutesOnly', Math.max(1, Math.round(ms / 60_000)));
  const hours = ms / 3_600_000;
  if (hours < 48) return t('hoursOnly', String(Math.round(hours * 10) / 10).replace(/\.0$/, ''));
  let days = Math.floor(hours / 24);
  let rest = Math.round(hours - days * 24);
  if (rest === 24) { days += 1; rest = 0; }
  return rest === 0 ? t('daysOnly', days) : t('daysHours', days, rest);
}
function hlBurnTime(at) {
  return at == null ? '' : new Date(at).toLocaleString(ui.lang());
}
function hlBurnDepletionText(w) {
  if (w.predictionStatus === 'depleted') return t('depleted');
  if (w.predictionStatus === 'predicted' && w.hoursToDeplete != null) {
    const text = hlBurnDuration(w.hoursToDeplete * 3_600_000);
    return w.beforeReset === true ? t('depleteBeforeReset', text) : text;
  }
  if (w.predictionStatus === 'no_consumption') return t('noConsumption');
  if (w.predictionStatus === 'awaiting_sample') return t('awaitingSample');
  return t('insufficientSamples');
}
function hlBurnSource(account) {
  const client = account.adapterTitle || account.adapter;
  if (!client) return t('sourceUnknown');
  const source = account.local ? 'sourceLocal' : account.apiKey ? 'sourceApiKey' : 'sourceManaged';
  return client + ' · ' + t(source);
}
function hlBurnAccountTitle(account) {
  return account.name + (account.tier ? ' (' + account.tier + ')' : '');
}
function hlBurnRow(account, label, w) {
  const normalized = w.rateBasis === 'h1' ? w.h1.normalizedRatePerHour : w.rateBasis === 'h24' ? w.h24.normalizedRatePerHour : null;
  const depletionTip = w.depletesAt ? t('depletesAt', hlBurnTime(w.depletesAt)) + (w.beforeReset === true ? '\n' + t('beforeResetTip') : '') : '';
  return {
    label: hlBurnAccountTitle(account) + ' · ' + label,
    cells: [
      { text: hlBurnSource(account) },
      { text: w.currentPercent == null ? '—' : Math.round(w.currentPercent) + '%', tip: w.lastSampleAt ? t('sampledAt', hlBurnTime(w.lastSampleAt)) : '' },
      { text: hlBurnRateText(w.h1.ratePerHour), tip: t('rateTip', w.h1.samples, Math.round(w.h1.elapsedMs / 60000)) },
      { text: hlBurnRateText(w.h24.ratePerHour), tip: t('rateTip', w.h24.samples, Math.round(w.h24.elapsedMs / 60000)) },
      { text: account.multiplier == null ? '—' : hlBurnRateText(normalized), tip: t('normalizedTip', hlBurnRateText(w.h1.normalizedRatePerHour), hlBurnRateText(w.h24.normalizedRatePerHour)) },
      { text: hlBurnDepletionText(w), tip: depletionTip },
      { text: w.resetInMs != null ? hlBurnDuration(w.resetInMs) : '—', tip: w.resetsAt ? t('resetsAt', hlBurnTime(w.resetsAt)) : '' },
      { text: String(w.sampleCount), tip: t('samplesTip', w.sampleCount, w.lastSampleAt ? hlBurnTime(w.lastSampleAt) : '—') },
    ],
  };
}

function hlBurnChart(account, windowLabel, now, range) {
  const span = range === '24h' ? 86_400_000 : range === '7d' ? 7 * 86_400_000 : 14 * 86_400_000;
  const windows = windowLabel ? [[windowLabel, account.windows[windowLabel]]] : Object.entries(account.windows);
  return {
    label: hlBurnAccountTitle(account) + ' · ' + hlBurnSource(account),
    min: 0,
    max: 100,
    xMin: now - span,
    xMax: now,
    xLabels: range === '24h'
      ? [t('range24Start'), t('range24Mid'), t('rangeNow')]
      : range === '7d'
        ? [t('range7Start'), t('range7Mid'), t('rangeNow')]
        : [t('range14Start'), t('range14Mid'), t('rangeNow')],
    empty: t('chartEmpty'),
    series: windows.map(function ([label, w]) {
      let pendingReset = false;
      const points = [];
      for (const point of w.points || []) {
        if (point.reset) pendingReset = true;
        if (point.usedPercent == null) continue;
        const reset = pendingReset;
        pendingReset = false;
        points.push({
          x: point.at,
          y: point.usedPercent,
          reset,
          tip: label + ' · ' + Math.round(point.usedPercent) + '% · ' + hlBurnTime(point.at) + (reset ? ' · ' + t('resetMark') : ''),
        });
      }
      return { name: label, points };
    }).filter(function (series) { return series.points.length > 0; }),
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
  ui.render();
  return req;
};
function hlAccountRefresh(id) {
  clearQuota(id);
  ui.members().forEach(function (m) { if (m.key === id) clearQuota(m.id); });
  if (!showingAccounts() || !id) return Promise.resolve(syncQuotaTargets());
  return requestCredentialStatus(id, true).then(function () { syncQuotaTargets(); });
}
async function hlAccountTerminal(account) {
  const terminal = await ui.request('POST', '/api/keys/' + account.id + '/login', {});
  const title = t('loginTitle', account.name);
  const command = { path: terminal.path, title: title, onExit: async function (frame) {
    if (frame.code !== 0 || frame.signal || ui.dialogState()?.commandTerminal !== command) return;
    // Verifying a finished login belongs to the terminal, not the visibility-scoped row queue.
    const status = await readCredentialStatusAt(account.id, AbortSignal.timeout(15_000)).catch(function () { return null; });
    if (!status?.loggedIn || ui.signal.aborted || ui.dialogState()?.commandTerminal !== command) return;
    ui.closeDialog();
    ui.toast(t('loginSaved', account.name));
    // A concurrent login-change push may already be refreshing this row.
    if (!statusJobs.has(account.id)) void hlAccountRefresh(account.id).catch(ui.fail);
  } };
  ui.dialog({ title: title, layout: 'viewport', text: account.dir && t('loginDir', account.dir),
    commandTerminal: command, body: { type: 'view', id: 'ws.terminal' } });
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
  ui.render();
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
  const [draft, clients] = await Promise.all([
    ui.request('POST', '/api/keys/accounts/draft', {}),
    ui.request('GET', '/api/keys/accounts/clients'),
  ]).catch(function (error) { ui.fail(error); return []; });
  if (!draft || !clients || ui.dialogState() !== previous || ui.route().route !== route) return;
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
        await readKeys();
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
      const done = await rowAction(account.id, async function () {
        await ui.request('POST', '/api/keys/' + account.id + '/token', { token: token });
        await requestCredentialStatus(account.id, true);
        return true;
      });
      if (done) ui.toast(t('tokenSaved', account.name));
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
  const isToken = !!credentialStatusPeek(account?.id)?.token;
  ui.dialog({ title: t(isToken ? 'tokenClearTitle' : 'logoutTitle', account.name),
    text: t(isToken ? 'tokenClearText' : 'logoutText'),
    ok: t(isToken ? 'tokenClear' : 'logout'), danger: true,
    on: function () {
      return rowAction(account.id, async function () {
        await ui.request('POST', '/api/keys/' + account.id + '/logout', {});
        await requestCredentialStatus(account.id, true);
      });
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
      const next = { ...tiers };
      if (result.tier) next[d.key] = result.tier;
      else delete next[d.key];
      tiers = next;
      ui.toast(t(result.tier ? 'tierSaved' : 'tierCleared'));
      ui.render();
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
      return ui.save(ui.request('POST', '/api/keys', body).then(function (key) {
        ui.members().forEach(function (member) { if (member.key === key.id) clearQuota(member.id); });
        return readKeys();
      }));
    } });
};
actions.hlKeyTry = function (d) {
  const k = keys.find(function (x) { return x.id === d.id; }), size = function (n) { const u = n % 1024 === 0 ? 1024 : 1000; return n >= u * u ? +(n / (u * u)).toFixed(1) + 'M' : Math.round(n / u) + 'K'; };
  return rowAction(d?.id, async function () {
    const r = await ui.request('GET', '/api/keys/' + d.id + '/models');
    const lines = r.models.map(function (m) { return m.id + (m.name ? ' (' + m.name + ')' : '') + (m.contextWindow ? t('modelCtx', size(m.contextWindow)) : '') + (m.maxOutput ? t('modelOut', size(m.maxOutput)) : ''); });
    ui.dialog({ kind: 'hlText', title: t('tryTitle', k.name, r.models.length), wide: true, args: { text: lines.join('\n') || t('tryEmpty') } });
  });
};
actions.hlKeyRemove = function (d) {
  const k = keys.find(function (x) { return x.id === d.id; });
  const text = k.adapter ? t('delAccount', k.dir) : t('delText');
  ui.dialog({ title: t('delTitle', k.name), text: text, ok: ui.tc('hl.common.delete'),
    on: function () {
      return rowAction(d.id, async function () {
        await ui.request('DELETE', '/api/keys/' + d.id);
        await readKeys();
      });
    } });
};

  models.page = function () { return { ...hlKeysView(), keysLoading, keysError }; };
  models.quotas = function () {
    const topicId = ui.shown('ops.topic') ? ui.topic()?.id : '';
    const base = !keysLoading && !keysError ? hlKeysView({ prefix: topicId ? 'ops-' + topicId : 'ops', readOnly: true }) : null;
    const data = !burnLoading && !burnError ? burn : null;
    const rows = (data?.accounts || []).flatMap(account =>
      Object.entries(account.windows).map(([label, window]) => hlBurnRow(account, label, window)));
    const schedule = data?.schedule;
    const meta = !data ? '' : !schedule ? t('scheduleMissing') : !schedule.enabled ? t('scheduleDisabled') : '';
    return {
      ...base,
      keysLoading,
      keysError,
      burnLoading,
      sampling,
      sampleMessage,
      meta,
      burnError,
      empty: Boolean(data && !rows.length),
      rateTable: rows.length ? {
        label: t('tableLabel'),
        compact: true,
        columns: [
          { label: t('colAccount') }, { label: t('colSource') }, { label: t('colCurrent'), numeric: true }, { label: t('colH1'), numeric: true },
          { label: t('colH24'), numeric: true }, { label: t('colNormalized'), numeric: true }, { label: t('colDeplete') },
          { label: t('colReset') }, { label: t('colSamples'), numeric: true },
        ],
        rows,
      } : null,
    };
  };
  models.history = function () {
    const accounts = (burn?.accounts || []).filter(account => Object.keys(account.windows).length);
    const account = accounts.find(account => account.key === historyAccount) || accounts[0];
    const windows = Object.keys(account?.windows || {});
    const window = windows.includes(historyWindow) ? historyWindow : '';
    const ready = !burnLoading && !burnError;
    return {
      account: account?.key,
      accountOptions: accounts.map(account => ({ v: account.key, label: hlBurnAccountTitle(account), sub: hlBurnSource(account) })),
      source: account && hlBurnSource(account),
      noAccount: !account,
      window, windowOptions: [['', t('allWindows')], ...windows.map(label => [label, label])],
      range, rangeOptions: [['24h', t('range24')], ['7d', t('range7')], ['14d', t('range14')]],
      burnLoading,
      burnError,
      chart: account && ready && hlBurnChart(account, window, burn.now, burn.range),
      empty: !account && ready,
    };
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
  actions.readQuotas = () => readBurn('quota');
  actions.readHistory = () => readBurn('usage');
  actions.sampleNow = async function () {
    if (sampling) return;
    sampling = true;
    sampleMessage = '';
    ui.render();
    try {
      const result = await ui.request('POST', '/api/keys/quotas/sample', {});
      sampleMessage = result.errors?.length
        ? t('samplePartial', result.sampledAccounts, result.writtenSamples, result.errors.length)
        : t('sampleDone', result.sampledAccounts, result.writtenSamples);
      await refreshBurn();
    } catch (failure) {
      sampleMessage = failure.message;
    } finally {
      if (!ui.signal.aborted) {
        sampling = false;
        ui.render();
      }
    }
  };
  changes.range = function (event) {
    range = event.target.value;
    return readBurn('usage');
  };
  changes.historyAccount = function (event) {
    historyAccount = event.target.value;
    historyWindow = '';
    ui.render();
  };
  changes.historyWindow = function (event) {
    historyWindow = event.target.value;
    ui.render();
  };

  if (typeof IntersectionObserver === 'function') {
    observer = new IntersectionObserver(function (entries) {
      entries.forEach(function (entry) { if (observed.has(entry.target)) observed.set(entry.target, !!entry.isIntersecting); });
      syncQuotaTargets();
    });
  }
  document.addEventListener('visibilitychange', function () {
    update();
    if (document.visibilityState !== 'hidden') ui.render();
  }, { signal: ui.signal });

  function update() {
    const curMembers = membersSig();
    const membersChanged = listedMembers !== curMembers;
    listedMembers = curMembers;
    const accountsOpen = showingAccounts();
    const nextBurn = quotaHistoryShown() ? 'usage' : quotaPanelShown() ? 'quota' : '';
    const opening = accountsOpen && !accountsActive;
    const burnChanged = burnView !== nextBurn;
    const memberOpen = memberSurfaceShown();
    if ((opening || (memberOpen && !memberSurfaceActive)) && adaptersFailed) adaptersFailed = false;
    accountsActive = accountsOpen;
    burnView = nextBurn;
    memberSurfaceActive = memberOpen;
    if (!accountsOpen) cancelAllCredentialStatuses(true);
    if (opening) void readQuotaAccounts().catch(ui.fail);
    else if (membersChanged && accountsOpen) {
      void refreshLocalAccounts().catch(ui.fail);
      keys.forEach(function (k) { if (k.protocol) {
        if (apiKeyHasAgent(k.id)) void requestCredentialStatus(k.id, true);
        else cancelCredentialStatus(k.id, true);
      } });
    }
    if (burnChanged) {
      if (burnView) void readBurn(burnView);
      else burnRequest++;
    }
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
      'members.quota_changed': quotaChanged,
      'push.connected': () => quotaChanged(),
      'config.changed': () => void refreshLocalAccounts().catch(ui.fail),
      'plugin.changed': function () {
        invalidateAdapters();
        cancelAllCredentialStatuses(true);
        if (showingAccounts()) void readKeys().catch(ui.fail);
        else syncQuotaTargets();
      },
      'keys.login_changed': function (d) {
        void hlAccountRefresh(d?.id).catch(ui.fail);
      },
      'keys.quota_changed': refreshBurn,
      'keys.tiers_changed': function (d) {
        const next = { ...tiers };
        if (d?.tier) next[d.key] = d.tier;
        else if (d?.key) delete next[d.key];
        tiers = next;
        ui.render();
        void refreshBurn();
      }
    },
    actions, inputs, changes, models,
  };
}
