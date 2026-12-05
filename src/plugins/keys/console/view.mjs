export default function (ui) {
  ui.registerMemberCredentials(() => ui.request('GET', '/api/keys'));
  const t = ui.t;
  const models = {}, actions = {}, inputs = {}, changes = {};
  const dashboard = () => ui.vm('plugin:ops/dashboard');
  const membersSig = () => JSON.stringify(ui.members().map((m) => [m.id, m.adapter, m.key, m.enabled]));
  let panel, pageShown = false, keysLoading = true, keysError = '';
  let localAccounts = [], localRead = 0, listedMembers = membersSig();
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
        if (previous.get(id) !== group.key && (previous.has(id) || group.configured)) ui.quotas.clear(id);
      }
    }
    localAccounts = rows;
    return true;
  }

  async function refreshLocalAccounts() {
    if (!showingAccounts() || !(await readLocalAccounts())) return;
    if (!ui.signal.aborted && showingAccounts()) {
      hlReadKeysQuotas();
      ui.render();
    }
  }

  async function readKeys() {
    await Promise.all([hlKeysRead(ui.request), readLocalAccounts()]);
    if (showingAccounts() && !ui.signal.aborted) hlReadKeysQuotas();
    ui.render();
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
    if (panel === 'quota' || panel === 'usage') return readBurn(panel, true);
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
  const adapters = ui.quotas.adapters();
  return localAccounts.map(function (group) {
    const adapter = adapters?.find(function (item) { return item.name === group.adapter; });
    const members = group.members.map(ui.member).filter(function (m) {
      return m && !m.key && m.adapter === group.adapter;
    });
    return { ...group, adapterName: group.adapter, adapter, members, rep: members.find(function (m) { return m.id === group.rep; }) };
  }).filter(function (group) { return group.members.length > 0; });
}
function hlKeyQuotaRep(keyId) {
  const adapters = ui.quotas.adapters() || [];
  const users = ui.members().filter(function (m) {
    return m.key === keyId && adapters.find(function (a) { return a.name === m.adapter; })?.capabilities.quota;
  });
  return users.find(function (m) { return m.enabled; }) || users[0] || null;
}
function hlReadKeyQuotas(force) {
  const reqs = [];
  const adapters = ui.quotas.adapters();
  ui.quotas.keys().forEach(function (k) {
    const rep = k.adapter ? (k.loggedIn && adapters?.find(function (a) { return a.name === k.adapter; })?.capabilities.quota ? k : null) : hlKeyQuotaRep(k.id);
    if (rep) {
      const p = ui.quotas.read(rep, force);
      if (p) reqs.push(p);
    }
  });
  return reqs;
}
function hlReadKeysQuotas(force) {
  const reqs = [];
  hlLocalAccountGroups().forEach(function (g) {
    if (g.adapter?.capabilities?.quota && g.rep) {
      const p = ui.quotas.read(g.rep, force);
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
  const groups = ui.quotas.groups(ui.quotas.windows(member));
  return { groups: groups, loading: !groups.length && ui.quotas.loading(member) };
}
function hlKeysRead(request = ui.request) {
  return Promise.all([request('GET', '/api/keys'), request('GET', '/api/keys/tiers'), ui.quotas.readAdapters()]).then(function ([keys, tiers]) {
    ui.quotas.setKeys(keys);
    ui.quotas.setTiers(tiers || {});
  });
}
function hlKeysView({ prefix = 'hl', readOnly = false } = {}) {
  const adapters = ui.quotas.adapters();
  const adaptersLoaded = Array.isArray(adapters);
  const sep = ui.tc('hl.common.sepList');
  const allKeys = ui.quotas.keys();
  const allMembers = ui.members();
  const allTiers = ui.quotas.tiers();
  const managed = allKeys.filter(function (key) { return key.adapter; }).map(function (account) {
    return { key: account.id, adapterName: account.adapter, adapter: adapters?.find(function (a) { return a.name === account.adapter; }),
      members: allMembers.filter(function (m) { return m.key === account.id; }), rep: account.loggedIn ? account : null, account: account };
  });
  const accounts = managed.concat(hlLocalAccountGroups()).map(function (g) {
    const a = g.adapter, account = g.account, rep = g.rep;
    const client = a?.title || g.adapterName;
    const hasQuota = !!a?.capabilities?.quota && !!rep;
    const usage = g.members.length ? t('usedBy', g.members.map(function (m) { return m.name; }).join(sep)) : t('notUsed');
    const clientState = !a ? '' : !a.capabilities?.detect ? ui.tc('hl.members.clientRegistered') :
      a.detected?.installed ? [ui.tc('hl.members.clientDetected'), a.detected.version || a.detected.note].filter(Boolean).join(' · ') :
      [ui.tc('hl.members.clientMissing'), a.detected?.note].filter(Boolean).join(' · ');
    const isToken = account?.authMode === 'token';
    const tokenCap = a?.capabilities?.accountToken;
    const tier = allTiers[g.key] || account?.tier || '';
    const kv = [{ k: t('kvClient'), v: [client, clientState].filter(Boolean).join(' · ') }];
    if (tier) kv.push({ k: t('setTier'), v: tier });
    if (isToken) kv.push({ k: t('authMode'), v: tokenCap?.label || t('authToken') });
    if (account) kv.push({ k: t('accountDir'), v: account.dir, copy: true });
    kv.push({ k: t('kvMembers'), v: g.members.map(function (m) {
      return m.name + ' (@' + m.handle + ')' + (m.enabled ? '' : ui.tc('hl.members.disabledTag'));
    }).join(sep) || t('notUsed') });
    if (g.customCmd) kv.push({ k: t('kvCommand'), v: g.customCmd });
    const quotas = hasQuota ? hlKeyQuotaDetails(rep) : null;
    const canManage = !readOnly && !!account && ui.isLocalConsole();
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
        a?.detected?.installed === false ? ui.tc('hl.members.clientMissing') : '', g.customCmd, usage,
        g.members.length && g.members.every(function (m) { return !m.enabled; }) ? ui.tc('hl.common.disabled') : ''].filter(Boolean).join(' · '),
      supportsQuota: hasQuota, quota: hasQuota ? ui.quotas.memberQuota(rep) : null, quotaRefreshing: hasQuota && ui.quotas.loading(rep),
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
  const keys = allKeys.filter(function (k) { return k.protocol; }).map(function (k) {
    const users = allMembers.filter(function (m) { return m.key === k.id; });
    const quotaRep = hlKeyQuotaRep(k.id);
    const quotas = quotaRep ? hlKeyQuotaDetails(quotaRep) : null;
    return {
      id: k.id,
      name: k.name,
      sub: k.protocol + ' · ' + (k.endpoint || t('defaultEndpoint')) + ' · ' + (users.length ? t('usedBy', users.map(function (m) { return m.name; }).join(sep)) : t('notUsed')),
      quota: quotas ? hlKeyQuotaRings(quotaRep, quotas.groups) : null,
      quotas: quotas, client: quotaRep?.adapter,
      quotaRefreshing: !!quotaRep && ui.quotas.loading(quotaRep),
    };
  }).filter(function (key) { return !readOnly || key.quotas; });
  return {
    accounts: accounts,
    accountListId: prefix + '-accounts',
    keyListId: prefix + '-keys',
    manageKeys: !readOnly,
    showKeys: !readOnly || keys.length > 0,
    canAddAccount: !readOnly && ui.isLocalConsole() && adapters?.some(function (a) { return a.capabilities.account; }),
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
  const item = ui.quotas.keys().find(function (k) { return k.id === key; });
  if (item) {
    if (item.adapter) return item.loggedIn && ui.quotas.adapters()?.find(function (a) { return a.name === item.adapter; })?.capabilities.quota ? item : null;
    return hlKeyQuotaRep(item.id);
  }
  const local = hlLocalAccountGroups().find(function (g) { return g.key === key; });
  return local?.adapter?.capabilities?.quota ? local.rep : null;
}
actions.hlKeyQuotaRefresh = function (d) {
  const rep = hlKeyQuotaTarget(d?.key);
  if (!rep) return;
  const req = ui.quotas.read(rep, true);
  ui.render();
  return req;
};
function hlAccountRefresh(id) {
  ui.quotas.clear(id);
  ui.members().forEach(function (m) { if (m.key === id) ui.quotas.clear(m.id); });
  return ui.shown('keys') ? readKeys() : Promise.resolve(ui.quotas.refreshVisible());
}
async function hlAccountTerminal(account) {
  const terminal = await ui.request('POST', '/api/keys/' + account.id + '/login', {});
  const title = t('loginTitle', account.name);
  const command = { path: terminal.path, title: title, onExit: async function (frame) {
    if (frame.code !== 0 || frame.signal) return;
    const keys = await ui.request('GET', '/api/keys');
    if (ui.dialogState()?.commandTerminal !== command || !keys.some(function (k) { return k.id === account.id && k.loggedIn; })) return;
    ui.quotas.setKeys(keys);
    ui.closeDialog();
    ui.toast(t('loginSaved', account.name));
  } };
  ui.dialog({ title: title, layout: 'viewport', text: account.dir && t('loginDir', account.dir),
    commandTerminal: command, body: { type: 'view', id: 'ws.terminal' } });
}
function hlAccountAddFields(clients, adapterName, mode, values) {
  const selected = clients.find(function (a) { return a.name === adapterName; }) || clients[0];
  const tokenCap = selected?.capabilities?.accountToken;
  const authMode = tokenCap && mode === 'token' ? 'token' : 'login';
  const fields = [
    { id: 'hl-account-name', label: ui.tc('hl.common.name'), value: values.name || '', req: true },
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
  const form = ui.dialogState();
  if (!form?.accountAdd) return;
  ui.syncDialog();
  const values = {
    name: ui.dialogField('hl-account-name')?.value || '',
    token: ui.dialogField('hl-account-token')?.value || '',
    dir: ui.dialogField('hl-account-dir')?.value || form.accountAdd.draft.dir
  };
  const next = hlAccountAddFields(form.accountAdd.clients, adapterName, mode, values);
  form.accountAdd.adapter = adapterName;
  form.accountAdd.mode = next.authMode;
  form.fields = next.fields;
  form.ok = next.authMode === 'token' ? ui.tc('hl.common.save') : t('login');
  ui.render();
}
changes.hlAccountAddClient = function (e) { hlAccountAddSync(e.target.value, 'login'); };
changes.hlAccountAddMode = function (e) { hlAccountAddSync(ui.dialogState()?.accountAdd?.adapter, e.target.value); };
actions.hlAccountAdd = async function () {
  const previous = ui.dialogState(), route = ui.route().route;
  const draft = await ui.request('POST', '/api/keys/accounts/draft', {}).catch(ui.fail);
  if (!draft || ui.dialogState() !== previous || ui.route().route !== route) return;
  const clients = (ui.quotas.adapters() || []).filter(function (a) { return a.capabilities.account; });
  const initial = hlAccountAddFields(clients, clients[0].name, 'login', { dir: draft.dir });
  const state = { draft: draft, clients: clients, adapter: clients[0].name, mode: initial.authMode };
  ui.dialog({ title: t('addAccount'), ok: initial.authMode === 'token' ? ui.tc('hl.common.save') : t('login'),
    accountAdd: state, fields: initial.fields, on: function () {
      const name = ui.val('hl-account-name'), adapter = ui.val('hl-account-client'), dir = ui.val('hl-account-dir');
      const mode = state.mode === 'token' ? 'token' : 'login';
      const token = mode === 'token' ? ui.val('hl-account-token') : '';
      if (!name || !dir || (mode === 'token' && !token)) return false;
      const body = { id: draft.id, name: name, adapter: adapter, dir: dir };
      if (mode === 'token') {
        body.authMode = 'token';
        body.token = token;
      }
      return (async function () {
        const account = await ui.request('POST', '/api/keys/accounts', body);
        await readKeys();
        if (mode === 'token') ui.toast(t('tokenSaved', account.name));
        else await hlAccountTerminal(account).catch(ui.fail);
      })();
    } });
};
actions.hlAccountToken = function (d) {
  const account = ui.quotas.keys().find(function (k) { return k.id === d.id; });
  const tokenCap = ui.quotas.adapters()?.find(function (a) { return a.name === account?.adapter; })?.capabilities?.accountToken;
  if (!account || !tokenCap) return;
  ui.dialog({ title: t('tokenTitle', account.name), ok: ui.tc('hl.common.save'), fields: [
    { id: 'hl-account-token', label: t('tokenLabel'), value: '', req: true,
      placeholder: tokenCap.placeholder || '', help: tokenCap.help || '' }
  ], on: function () {
    const token = ui.val('hl-account-token');
    if (!token) return false;
    return (async function () {
      await ui.request('POST', '/api/keys/' + account.id + '/token', { token: token });
      await readKeys();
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
actions.hlAccountLogin = function (d) { return hlAccountTerminal(ui.quotas.keys().find(function (k) { return k.id === d.id; })).catch(ui.fail); };
actions.hlAccountLogout = function (d) {
  const account = ui.quotas.keys().find(function (k) { return k.id === d.id; });
  const isToken = account?.authMode === 'token';
  ui.dialog({ title: t(isToken ? 'tokenClearTitle' : 'logoutTitle', account.name),
    text: t(isToken ? 'tokenClearText' : 'logoutText'),
    ok: t(isToken ? 'tokenClear' : 'logout'), danger: true,
    on: function () { return ui.request('POST', '/api/keys/' + account.id + '/logout', {}); } });
};
actions.hlAccountTier = function (d) {
  if (!d?.key) return;
  const current = ui.quotas.tiers()[d.key] || '';
  ui.dialog({ title: t('tierTitle', d.title || d.key), ok: ui.tc('hl.common.save'), fields: [
    { id: 'hl-account-tier', label: t('setTier'), value: current, help: t('tierHelp') }
  ], on: function () {
    const tier = ui.val('hl-account-tier');
    return (async function () {
      const result = await ui.request('POST', '/api/keys/tiers', { key: d.key, tier: tier });
      const next = { ...ui.quotas.tiers() };
      if (result.tier) next[d.key] = result.tier;
      else delete next[d.key];
      ui.quotas.setTiers(next);
      ui.toast(t(result.tier ? 'tierSaved' : 'tierCleared'));
      ui.render();
    })();
  } });
};

actions.hlKeyEdit = function (d) {
  const cur = d.id ? ui.quotas.keys().find(function (k) { return k.id === d.id; }) : null;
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
        ui.members().forEach(function (member) { if (member.key === key.id) ui.quotas.clear(member.id); });
        return readKeys();
      }));
    } });
};
actions.hlKeyTry = function (d) {
  const k = ui.quotas.keys().find(function (x) { return x.id === d.id; }), size = function (n) { const u = n % 1024 === 0 ? 1024 : 1000; return n >= u * u ? +(n / (u * u)).toFixed(1) + 'M' : Math.round(n / u) + 'K'; };
  ui.request('GET', '/api/keys/' + d.id + '/models').then(function (r) {
    const lines = r.models.map(function (m) { return m.id + (m.name ? ' (' + m.name + ')' : '') + (m.contextWindow ? t('modelCtx', size(m.contextWindow)) : '') + (m.maxOutput ? t('modelOut', size(m.maxOutput)) : ''); });
    ui.dialog({ kind: 'hlText', title: t('tryTitle', k.name, r.models.length), wide: true, args: { text: lines.join('\n') || t('tryEmpty') } });
  }, ui.fail);
};
actions.hlKeyRemove = function (d) {
  const k = ui.quotas.keys().find(function (x) { return x.id === d.id; });
  const text = k.adapter ? t('delAccount', k.dir) : t('delText');
  ui.dialog({ title: t('delTitle', k.name), text: text, ok: ui.tc('hl.common.delete'),
    on: function () { return ui.save(ui.request('DELETE', '/api/keys/' + d.id).then(function () { return readKeys(); })); } });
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

  return {
    update() {
      const active = dashboard()?.tab;
      const keysPage = ui.shown('keys');
      const curMembers = membersSig();
      const membersChanged = listedMembers !== curMembers;
      listedMembers = curMembers;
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
        const next = { ...ui.quotas.tiers() };
        if (d?.tier) next[d.key] = d.tier;
        else if (d?.key) delete next[d.key];
        ui.quotas.setTiers(next);
        ui.render();
        void refreshBurn();
      }
    },
    actions, inputs, changes, models,
  };
}
