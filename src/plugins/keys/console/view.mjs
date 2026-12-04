export default function (ui) {
  ui.registerMemberCredentials(() => ui.request('GET', '/api/keys'));
  const t = ui.t;
  const models = {}, actions = {}, inputs = {}, changes = {};
  const dashboard = () => vmRead('plugin:ops/dashboard');
  let panel, pageShown = false, keysLoading = true, keysError = '';
  let localAccounts = [], localRead = 0, listedMembers = HL.members;
  let range = '24h', historyAccount = '', historyWindow = '';
  let burn = null, burnLoading = true, burnError = '', sampling = false, sampleMessage = '', burnRequest = 0;

  const showingAccounts = () => panel === 'quota' || ui.shown('keys');

  async function readLocalAccounts() {
    const reading = ++localRead;
    const rows = await ui.request('GET', '/api/keys/accounts/local');
    if (ui.signal.aborted || reading !== localRead) return;
    const previous = new Map(localAccounts.flatMap(group => group.members.map(id => [id, group.key])));
    for (const group of rows) {
      for (const id of group.members) {
        if (previous.get(id) !== group.key && (previous.has(id) || group.configured)) HL_RUN_QUOTAS.delete(id);
      }
    }
    localAccounts = rows;
    return true;
  }

  async function refreshLocalAccounts() {
    if (!showingAccounts() || !(await readLocalAccounts())) return;
    if (!ui.signal.aborted && showingAccounts()) {
      hlReadKeysQuotas();
      render(true);
    }
  }

  async function readKeys() {
    await Promise.all([hlKeysRead(ui.request), readLocalAccounts()]);
    if (showingAccounts() && !ui.signal.aborted) hlReadKeysQuotas();
    render(true);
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
      render(true);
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
        render(true);
      }
    }
  }

  function refreshBurn() {
    if (panel === 'quota' || panel === 'usage') return readBurn(panel, true);
  }

  async function readQuotaAccounts() {
    keysLoading = true;
    keysError = '';
    render(true);
    try {
      await readKeys();
    } catch (failure) {
      if (!ui.signal.aborted) keysError = failure.message;
    } finally {
      if (!ui.signal.aborted) {
        keysLoading = false;
        render(true);
      }
    }
  }

function hlProtocols() { return [['openai', t('protoOpenai')], ['openai-responses', t('protoResponses')], ['anthropic', 'Anthropic'], ['gemini', 'Gemini']]; }
function hlLocalAccountGroups() {
  return localAccounts.map(function (group) {
    const adapter = HLP.adapters?.find(function (item) { return item.name === group.adapter; });
    const members = group.members.map(hlMember).filter(function (m) {
      return m && !m.key && m.adapter === group.adapter;
    });
    return { ...group, adapterName: group.adapter, adapter, members, rep: members.find(function (m) { return m.id === group.rep; }) };
  }).filter(function (group) { return group.members.length > 0; });
}
function hlKeyQuotaRep(keyId) {
  const adapters = HLP.adapters || [];
  const users = (HL.members || []).filter(function (m) {
    return m.key === keyId && adapters.find(function (a) { return a.name === m.adapter; })?.capabilities.quota;
  });
  return users.find(function (m) { return m.enabled; }) || users[0] || null;
}
function hlReadKeyQuotas(force) {
  const reqs = [];
  (HLP.keys || []).forEach(function (k) {
    const rep = k.adapter ? (k.loggedIn && HLP.adapters?.find(function (a) { return a.name === k.adapter; })?.capabilities.quota ? k : null) : hlKeyQuotaRep(k.id);
    if (rep) {
      const p = hlRunQuotaRead(rep, force);
      if (p) reqs.push(p);
    }
  });
  return reqs;
}
function hlReadKeysQuotas(force) {
  const reqs = [];
  hlLocalAccountGroups().forEach(function (g) {
    if (g.adapter?.capabilities?.quota && g.rep) {
      const p = hlRunQuotaRead(g.rep, force);
      if (p) reqs.push(p);
    }
  });
  return reqs.concat(hlReadKeyQuotas(force));
}
function hlKeyQuotaRings(member, groups) {
  const rings = groups.flatMap(function (group) {
    return group.items.map(function (item) { return item.gauge; });
  });
  return rings.length ? { id: member.id, rings: rings } : null;
}
function hlKeyQuotaDetails(member) {
  const groups = hlRunQuotaGroups(hlRunQuotaWindows(member));
  return { groups: groups, loading: !groups.length && hlRunQuotaLoading(member) };
}
function hlKeysRead(request = hlFetch) {
  return Promise.all([request('GET', '/api/keys'), request('GET', '/api/keys/tiers'), hlAdaptersRead()]).then(function ([keys, tiers]) {
    HLP.keys = keys;
    HLP.tiers = tiers || {};
  });
}
function hlKeysView({ prefix = 'hl', readOnly = false } = {}) {
  const adaptersLoaded = Array.isArray(HLP.adapters);
  const sep = tc('hl.common.sepList');
  const managed = (HLP.keys || []).filter(function (key) { return key.adapter; }).map(function (account) {
    return { key: account.id, adapterName: account.adapter, adapter: HLP.adapters?.find(function (a) { return a.name === account.adapter; }),
      members: HL.members.filter(function (m) { return m.key === account.id; }), rep: account.loggedIn ? account : null, account: account };
  });
  const accounts = managed.concat(hlLocalAccountGroups()).map(function (g) {
    const a = g.adapter, account = g.account, rep = g.rep;
    const client = a?.title || g.adapterName;
    const hasQuota = !!a?.capabilities?.quota && !!rep;
    const usage = g.members.length ? t('usedBy', g.members.map(function (m) { return m.name; }).join(sep)) : t('notUsed');
    const clientState = !a ? '' : !a.capabilities?.detect ? tc('hl.members.clientRegistered') :
      a.detected?.installed ? [tc('hl.members.clientDetected'), a.detected.version || a.detected.note].filter(Boolean).join(' · ') :
      [tc('hl.members.clientMissing'), a.detected?.note].filter(Boolean).join(' · ');
    const isToken = account?.authMode === 'token';
    const tokenCap = a?.capabilities?.accountToken;
    const tier = (HLP.tiers || {})[g.key] || account?.tier || '';
    const kv = [{ k: t('kvClient'), v: [client, clientState].filter(Boolean).join(' · ') }];
    if (tier) kv.push({ k: t('setTier'), v: tier });
    if (isToken) kv.push({ k: t('authMode'), v: tokenCap?.label || t('authToken') });
    if (account) kv.push({ k: t('accountDir'), v: account.dir, copy: true });
    kv.push({ k: t('kvMembers'), v: g.members.map(function (m) {
      return m.name + ' (@' + m.handle + ')' + (m.enabled ? '' : tc('hl.members.disabledTag'));
    }).join(sep) || t('notUsed') });
    if (g.customCmd) kv.push({ k: t('kvCommand'), v: g.customCmd });
    const quotas = hasQuota ? hlKeyQuotaDetails(rep) : null;
    const canManage = !readOnly && !!account && webLocalConsole();
    const stateKey = isToken
      ? (account.loggedIn === null ? 'clientUnavailable' : account.loggedIn ? 'tokenConfigured' : 'tokenMissing')
      : (account?.loggedIn === null ? 'clientUnavailable' : account?.loggedIn ? 'signedIn' : 'signedOut');
    return {
      key: g.key, id: account?.id, title: account ? account.name : client,
      identity: { name: client, avatarPath: a?.icon, color: a?.memberTemplate?.color },
      sub: [account ? client : t(g.configured ? 'configuredAccount' : 'localAccount'),
        isToken ? t('authToken') : '',
        tier,
        account ? t(stateKey) : '',
        a?.detected?.installed === false ? tc('hl.members.clientMissing') : '', g.customCmd, usage,
        g.members.length && g.members.every(function (m) { return !m.enabled; }) ? tc('hl.common.disabled') : ''].filter(Boolean).join(' · '),
      supportsQuota: hasQuota, quota: hasQuota ? hlMemberQuota(rep) : null, quotaRefreshing: hasQuota && hlRunQuotaLoading(rep),
      quotaNote: adaptersLoaded && !a?.capabilities?.quota ? t('noQuota') : '',
      quotas: quotas, kv: kv,
      login: canManage && !isToken && !!a?.capabilities.account && !account.loggedIn,
      setToken: canManage && isToken && !!tokenCap && !account.loggedIn,
      updateToken: canManage && isToken && !!tokenCap && !!account.loggedIn,
      logout: canManage && !isToken && !!account.loggedIn,
      clearToken: canManage && isToken && !!account.loggedIn,
      remove: canManage && !g.members.length,
      canEditTier: !readOnly,
    };
  });
  const keys = (HLP.keys || []).filter(function (k) { return k.protocol; }).map(function (k) {
    const users = HL.members.filter(function (m) { return m.key === k.id; });
    const quotaRep = hlKeyQuotaRep(k.id);
    const quotas = quotaRep ? hlKeyQuotaDetails(quotaRep) : null;
    return {
      id: k.id,
      name: k.name,
      sub: k.protocol + ' · ' + (k.endpoint || t('defaultEndpoint')) + ' · ' + (users.length ? t('usedBy', users.map(function (m) { return m.name; }).join(sep)) : t('notUsed')),
      quota: quotas ? hlKeyQuotaRings(quotaRep, quotas.groups) : null,
      quotas: quotas, client: quotaRep?.adapter,
      quotaRefreshing: !!quotaRep && hlRunQuotaLoading(quotaRep),
    };
  }).filter(function (key) { return !readOnly || key.quotas; });
  return {
    accounts: accounts,
    accountListId: prefix + '-accounts',
    keyListId: prefix + '-keys',
    manageKeys: !readOnly,
    showKeys: !readOnly || keys.length > 0,
    canAddAccount: !readOnly && webLocalConsole() && HLP.adapters?.some(function (a) { return a.capabilities.account; }),
    keys: keys,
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
  const item = (HLP.keys || []).find(function (k) { return k.id === key; });
  if (item) {
    if (item.adapter) return item.loggedIn && HLP.adapters?.find(function (a) { return a.name === item.adapter; })?.capabilities.quota ? item : null;
    return hlKeyQuotaRep(item.id);
  }
  const local = hlLocalAccountGroups().find(function (g) { return g.key === key; });
  return local?.adapter?.capabilities?.quota ? local.rep : null;
}
actions.hlKeyQuotaRefresh = function (d) {
  const rep = hlKeyQuotaTarget(d?.key);
  if (!rep) return;
  const req = hlRunQuotaRead(rep, true);
  render(true);
  return req;
};
function hlAccountRefresh(id) {
  HL_RUN_QUOTAS.delete(id);
  HL.members.forEach(function (m) { if (m.key === id) HL_RUN_QUOTAS.delete(m.id); });
  return ui.shown('keys') ? readKeys() : Promise.resolve(hlRefreshVisibleMemberQuotas());
}
async function hlAccountTerminal(account) {
  const terminal = await ui.request('POST', '/api/keys/' + account.id + '/login', {});
  const title = t('loginTitle', account.name);
  const command = { path: terminal.path, title: title, onExit: async function (frame) {
    if (frame.code !== 0 || frame.signal) return;
    const keys = await ui.request('GET', '/api/keys');
    if (S.dialog?.commandTerminal !== command || !keys.some(function (k) { return k.id === account.id && k.loggedIn; })) return;
    HLP.keys = keys;
    S.dialog = null;
    toast(t('loginSaved', account.name));
  } };
  ui.dialog({ title: title, layout: 'viewport', text: account.dir && t('loginDir', account.dir),
    commandTerminal: command, body: { type: 'view', id: 'ws.terminal' } });
}
function hlAccountAddFields(clients, adapterName, mode, values) {
  const selected = clients.find(function (a) { return a.name === adapterName; }) || clients[0];
  const tokenCap = selected?.capabilities?.accountToken;
  const authMode = tokenCap && mode === 'token' ? 'token' : 'login';
  const fields = [
    { id: 'hl-account-name', label: tc('hl.common.name'), value: values.name || '', req: true },
    { id: 'hl-account-client', label: t('kvClient'), value: selected.name,
      options: clients.map(function (a) { return [a.name, a.title]; }), change: ui.key('hlAccountAddClient') }
  ];
  if (tokenCap) {
    fields.push({ id: 'hl-account-mode', label: t('authMode'), value: authMode,
      options: [['login', t('authLogin')], ['token', tokenCap.label]], change: ui.key('hlAccountAddMode') });
    if (authMode === 'token') {
      fields.push({ id: 'hl-account-token', label: t('tokenLabel'), value: values.token || '', req: true,
        placeholder: tokenCap.placeholder || '', help: tokenCap.help || '' });
    }
  }
  fields.push({ id: 'hl-account-dir', label: t('accountDir'), value: values.dir || '', req: true,
    foot: t('accountDirHelp'), links: [{ label: t('chooseDir'), act: ui.key('hlAccountPickDir') }] });
  return { fields: fields, authMode: authMode };
}
function hlAccountAddSync(adapterName, mode) {
  const form = S.dialog;
  if (!form?.accountAdd) return;
  dlgSync();
  const values = {
    name: dlgFieldById('hl-account-name')?.value || '',
    token: dlgFieldById('hl-account-token')?.value || '',
    dir: dlgFieldById('hl-account-dir')?.value || form.accountAdd.draft.dir
  };
  const next = hlAccountAddFields(form.accountAdd.clients, adapterName, mode, values);
  form.accountAdd.adapter = adapterName;
  form.accountAdd.mode = next.authMode;
  form.fields = next.fields;
  form.ok = next.authMode === 'token' ? tc('hl.common.save') : t('login');
  render(true);
}
changes.hlAccountAddClient = function (e) { hlAccountAddSync(e.target.value, 'login'); };
changes.hlAccountAddMode = function (e) { hlAccountAddSync(S.dialog?.accountAdd?.adapter, e.target.value); };
actions.hlAccountAdd = async function () {
  const previous = S.dialog, route = S.route;
  const draft = await ui.request('POST', '/api/keys/accounts/draft', {}).catch(hlFail);
  if (!draft || S.dialog !== previous || S.route !== route) return;
  const clients = HLP.adapters.filter(function (a) { return a.capabilities.account; });
  const initial = hlAccountAddFields(clients, clients[0].name, 'login', { dir: draft.dir });
  const state = { draft: draft, clients: clients, adapter: clients[0].name, mode: initial.authMode };
  ui.dialog({ title: t('addAccount'), ok: initial.authMode === 'token' ? tc('hl.common.save') : t('login'),
    accountAdd: state, fields: initial.fields, on: function () {
      const name = val('hl-account-name'), adapter = val('hl-account-client'), dir = val('hl-account-dir');
      const mode = state.mode === 'token' ? 'token' : 'login';
      const token = mode === 'token' ? val('hl-account-token') : '';
      if (!name || !dir || (mode === 'token' && !token)) return false;
      const body = { id: draft.id, name: name, adapter: adapter, dir: dir };
      if (mode === 'token') {
        body.authMode = 'token';
        body.token = token;
      }
      return (async function () {
        const account = await ui.request('POST', '/api/keys/accounts', body);
        await readKeys();
        if (mode === 'token') toast(t('tokenSaved', account.name));
        else await hlAccountTerminal(account).catch(hlFail);
      })();
    } });
};
actions.hlAccountToken = function (d) {
  const account = HLP.keys.find(function (k) { return k.id === d.id; });
  const tokenCap = HLP.adapters?.find(function (a) { return a.name === account?.adapter; })?.capabilities?.accountToken;
  if (!account || !tokenCap) return;
  ui.dialog({ title: t('tokenTitle', account.name), ok: tc('hl.common.save'), fields: [
    { id: 'hl-account-token', label: t('tokenLabel'), value: '', req: true,
      placeholder: tokenCap.placeholder || '', help: tokenCap.help || '' }
  ], on: function () {
    const token = val('hl-account-token');
    if (!token) return false;
    return (async function () {
      await ui.request('POST', '/api/keys/' + account.id + '/token', { token: token });
      await readKeys();
      toast(t('tokenSaved', account.name));
    })();
  } });
};
actions.hlAccountPickDir = async function () {
  const form = S.dialog, field = dlgFieldById('hl-account-dir');
  if (!field) return;
  const picked = await ui.request('POST', '/api/console/directory/pick', { title: t('chooseDir'), initial: val(field.id) }).catch(hlFail);
  if (!picked?.path || S.dialog !== form) return;
  field.value = picked.path;
  document.getElementById(field.id).value = picked.path;
};
actions.hlAccountLogin = function (d) { return hlAccountTerminal(HLP.keys.find(function (k) { return k.id === d.id; })).catch(hlFail); };
actions.hlAccountLogout = function (d) {
  const account = HLP.keys.find(function (k) { return k.id === d.id; });
  const isToken = account?.authMode === 'token';
  ui.dialog({ title: t(isToken ? 'tokenClearTitle' : 'logoutTitle', account.name),
    text: t(isToken ? 'tokenClearText' : 'logoutText'),
    ok: t(isToken ? 'tokenClear' : 'logout'), danger: true,
    on: function () { return ui.request('POST', '/api/keys/' + account.id + '/logout', {}); } });
};
actions.hlAccountTier = function (d) {
  if (!d?.key) return;
  const current = (HLP.tiers || {})[d.key] || '';
  ui.dialog({ title: t('tierTitle', d.title || d.key), ok: tc('hl.common.save'), fields: [
    { id: 'hl-account-tier', label: t('setTier'), value: current, help: t('tierHelp') }
  ], on: function () {
    const tier = val('hl-account-tier');
    return (async function () {
      const result = await ui.request('POST', '/api/keys/tiers', { key: d.key, tier: tier });
      HLP.tiers = { ...(HLP.tiers || {}) };
      if (result.tier) HLP.tiers[d.key] = result.tier;
      else delete HLP.tiers[d.key];
      toast(t(result.tier ? 'tierSaved' : 'tierCleared'));
      render(true);
    })();
  } });
};

actions.hlKeyEdit = function (d) {
  const cur = d.id ? HLP.keys.find(function (k) { return k.id === d.id; }) : null;
  ui.dialog({ title: cur ? t('editTitle', cur.name) : t('addTitle'), ok: tc('hl.common.save'), danger: false, text: t('formText'),
    fields: [
      { id: 'hl-key-name', label: tc('hl.common.name'), value: cur ? cur.name : '', req: true, placeholder: t('namePh') },
      { id: 'hl-key-protocol', label: t('protoLabel'), options: hlProtocols(), value: cur ? cur.protocol : 'openai' },
      { id: 'hl-key-endpoint', label: t('endpointLabel'), value: cur ? (cur.endpoint || '') : '', placeholder: 'https://example.com/v1', help: t('endpointHelp') },
      { id: 'hl-key-secret', label: 'API key', value: '', req: !cur, placeholder: cur ? t('secretKeepPh') : 'sk-…', help: t('secretHelp') }],
    on: function () {
      const name = val('hl-key-name'), secret = val('hl-key-secret'); if (!name || (!cur && !secret)) return false;
      const body = { name: name, protocol: val('hl-key-protocol'), endpoint: val('hl-key-endpoint') }; if (cur) body.id = cur.id; if (secret) body.apiKey = secret;
      return hlSave(ui.request('POST', '/api/keys', body).then(function (key) {
        HL.members.forEach(function (member) { if (member.key === key.id) HL_RUN_QUOTAS.delete(member.id); });
        return readKeys();
      }));
    } });
};
actions.hlKeyTry = function (d) {
  const k = HLP.keys.find(function (x) { return x.id === d.id; }), size = function (n) { const u = n % 1024 === 0 ? 1024 : 1000; return n >= u * u ? +(n / (u * u)).toFixed(1) + 'M' : Math.round(n / u) + 'K'; };
  ui.request('GET', '/api/keys/' + d.id + '/models').then(function (r) {
    const lines = r.models.map(function (m) { return m.id + (m.name ? ' (' + m.name + ')' : '') + (m.contextWindow ? t('modelCtx', size(m.contextWindow)) : '') + (m.maxOutput ? t('modelOut', size(m.maxOutput)) : ''); });
    ui.dialog({ kind: 'hlText', title: t('tryTitle', k.name, r.models.length), wide: true, args: { text: lines.join('\n') || t('tryEmpty') } });
  }, hlFail);
};
actions.hlKeyRemove = function (d) {
  const k = HLP.keys.find(function (x) { return x.id === d.id; });
  const text = k.adapter ? t('delAccount', k.dir) : t('delText');
  ui.dialog({ title: t('delTitle', k.name), text: text, ok: tc('hl.common.delete'),
    on: function () { return hlSave(ui.request('DELETE', '/api/keys/' + d.id).then(function () { return readKeys(); })); } });
};

  models.page = function () { return hlKeysView(); };
  models.quotas = function () {
    const topicId = dashboard()?.topicId;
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
  actions.readQuotaAccounts = readQuotaAccounts;
  actions.readQuotas = () => readBurn('quota');
  actions.readHistory = () => readBurn('usage');
  actions.sampleNow = async function () {
    if (sampling) return;
    sampling = true;
    sampleMessage = '';
    render(true);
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
        render(true);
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
    render(true);
  };
  changes.historyWindow = function (event) {
    historyWindow = event.target.value;
    render(true);
  };

  return {
    update() {
      const active = dashboard()?.tab;
      const keysPage = ui.shown('keys');
      const membersChanged = listedMembers !== HL.members;
      listedMembers = HL.members;
      const openingAccounts = (active === 'quota' && active !== panel) || (keysPage && !pageShown);
      if (active !== panel) {
        panel = active;
        if (panel === 'quota') void readQuotaAccounts();
        if (panel === 'quota' || panel === 'usage') void readBurn(panel);
        else burnRequest++;
      }
      if (keysPage !== pageShown) {
        pageShown = keysPage;
        if (keysPage) void readKeys().catch(ui.fail);
      }
      if (membersChanged && !openingAccounts) void refreshLocalAccounts().catch(ui.fail);
    },
    events: {
      'config.changed': () => void refreshLocalAccounts().catch(ui.fail),
      'keys.login_changed': function (d) {
        void hlAccountRefresh(d?.id).catch(ui.fail);
      },
      'keys.quota_changed': refreshBurn,
      'keys.tiers_changed': function (d) {
        HLP.tiers = { ...(HLP.tiers || {}) };
        if (d?.tier) HLP.tiers[d.key] = d.tier;
        else if (d?.key) delete HLP.tiers[d.key];
        render(true);
        void refreshBurn();
      }
    },
    actions, inputs, changes, models,
  };
}
