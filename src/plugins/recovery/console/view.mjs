// Browser half of unified Recovery (`ops.recovery` compact card + `page.recovery` settings page).
// Subscribes to `recovery`, `recovery.policies`, and `recovery.runs` push collections via `ui.resource`,
// and reuses shared `keys` and `adapters` resources for human-readable labels without exposing secrets.
export default function (ui) {
  const t = ui.t;
  const api = (path) => '/api/recovery' + (path ? '/' + path : '');

  let tab = 'outage';
  let opsShown = false;
  let pageShown = false;

  let outageStatus = null;
  let outageError = '';
  let outageReq = 0;

  let policiesDoc = null;
  let policiesError = '';
  const RUNS_PAGE_SIZE = 20;
  let runsHead = [];
  let runsOlder = [];
  let runsDeleted = new Set();
  let runsLoaded = false;
  let runsMore = false;
  let runsRemaining = 0;
  let runsNextCursor = '';
  let runsLoadingMore = false;

  let keyList = null;
  let adapterList = null;
  const keyStatuses = new Map();

  const isPageShown = () => !!ui.shown('recovery');
  const outageActive = () => opsShown || (isPageShown() && tab === 'outage');

  const recovery = ui.resource('recovery', {
    key: () => 'status',
    read() {
      const reading = ++outageReq;
      return ui.request('GET', api('')).then(
        (result) => [result],
        (failure) => {
          if (reading === outageReq && !ui.signal.aborted) {
            outageError = failure.message;
            if (opsShown) ui.render('status');
            if (pageShown) ui.render('page');
          }
          throw failure;
        },
      );
    },
  });
  recovery.hold(() => outageActive());
  recovery.on((items) => {
    outageStatus = items[0] ?? null;
    outageError = '';
    if (opsShown) ui.render('status');
    if (isPageShown()) ui.render('page');
  });

  const policiesRes = ui.resource('recovery.policies', {
    key: () => 'bundle',
    read() {
      return ui.request('GET', api('policies')).then(
        (result) => [result],
        (failure) => {
          if (!ui.signal.aborted) {
            policiesError = failure.message;
            if (isPageShown()) ui.render('page');
          }
          throw failure;
        },
      );
    },
  });
  policiesRes.hold(() => isPageShown());
  policiesRes.on((items) => {
    policiesDoc = items[0] ?? null;
    policiesError = '';
    if (isPageShown()) ui.render('page');
  });

  const mergedRuns = () => {
    const byId = new Map();
    for (const row of runsOlder) {
      if (row?.id && !runsDeleted.has(row.id)) byId.set(row.id, row);
    }
    for (const row of runsHead) {
      if (row?.id && !runsDeleted.has(row.id)) byId.set(row.id, row);
    }
    return [...byId.values()].sort((a, b) => (b.at ?? 0) - (a.at ?? 0));
  };

  const runsRes = ui.resource('recovery.runs', {
    key: (row) => row.id,
    read() {
      return ui.request('GET', api('runs?limit=' + RUNS_PAGE_SIZE)).then((result) => {
        const list = Array.isArray(result?.runs) ? result.runs : [];
        runsOlder = [];
        runsDeleted = new Set();
        runsMore = !!result?.hasMore;
        runsRemaining = Number(result?.remaining ?? 0);
        const tail = list[list.length - 1];
        runsNextCursor = typeof result?.nextCursor === 'string' ? result.nextCursor : (tail?.id ? `${tail.at ?? 0}:${tail.id}` : '');
        runsLoadingMore = false;
        return list;
      });
    },
  });
  runsRes.hold(() => isPageShown());
  runsRes.on((items) => {
    runsHead = Array.isArray(items) ? items : [];
    runsLoaded = true;
    if (isPageShown()) ui.render('page');
  });

  const ensureKeys = () => {
    if (!keyList) {
      try {
        keyList = ui.resource('keys');
        keyList.hold(() => isPageShown());
        keyList.on(() => { if (isPageShown()) ui.render('page'); });
      } catch { return null; }
    }
    if (!keyList.ready()) void keyList.load().catch(() => {});
    return keyList;
  };

  const ensureAdapters = () => {
    if (!adapterList) {
      try {
        adapterList = ui.resource('adapters');
        adapterList.hold(() => isPageShown());
        adapterList.on(() => { if (isPageShown()) ui.render('page'); });
      } catch { return null; }
    }
    if (!adapterList.ready()) void adapterList.load().catch(() => {});
    return adapterList;
  };

  const keysMap = () => {
    const res = ensureKeys();
    const list = res?.ready() ? res.list() : [];
    return new Map(list.map((item) => [item.id, item]));
  };

  const adaptersMap = () => {
    const res = ensureAdapters();
    const list = res?.ready() ? res.list() : [];
    return new Map(list.map((item) => [item.name, item]));
  };

  const nameOfMember = (id) => {
    if (!id) return '';
    if (id === '-') return t('runOwnerSaved');
    return ui.member(id)?.name ?? id;
  };

  const nameOfAdapter = (name) => adaptersMap().get(name)?.title || name;

  const keyInfo = (keyId) => {
    const row = keysMap().get(keyId);
    if (!row) return null;
    const isAccount = 'adapter' in row && !!row.adapter;
    const kindLabel = isAccount
      ? t('managedAccount', row.adapterTitle || nameOfAdapter(row.adapter))
      : row.protocol ? t('apiKeyProtocol', row.protocol) : t('grantBadgeApiKey');
    const st = keyStatuses.get(keyId);
    const loginText = isAccount && typeof st?.loggedIn === 'boolean'
      ? (st.loggedIn ? t('loggedIn') : t('loggedOut'))
      : '';
    return { row, isAccount, name: row.name || keyId, kindLabel, loginText };
  };

  const keyLabel = (keyId) => keyInfo(keyId)?.name || keyId;

  const currentAccountDisplay = (member) => {
    if (!member?.key) return t('defaultLogin');
    const info = keyInfo(member.key);
    if (!info) return member.key;
    return [info.name, info.kindLabel].filter(Boolean).join('（') + (info.kindLabel ? '）' : '');
  };

  const topicTitleOf = (topicId) => {
    if (!topicId) return '';
    const found = ui.topicById?.(topicId) || (ui.topicCatalog?.() ?? []).find((one) => one.id === topicId);
    return found?.title || topicId;
  };

  const formatCooldown = (sec) => {
    if (sec >= 3600 && sec % 3600 === 0) return t('hour', sec / 3600);
    if (sec >= 60 && sec % 60 === 0) return t('min', sec / 60);
    return t('sec', sec);
  };

  const formatTime = (ms) => {
    if (!ms) return '—';
    const d = new Date(ms);
    const pad = (n) => String(n).padStart(2, '0');
    return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  };

  const isQuotaFullWhen = (when) =>
    when && typeof when === 'object' && Object.keys(when).length === 2 && when.path === 'issue.quotaFull' && when.equals === true;

  const isAnyFailureWhen = (when) =>
    when && typeof when === 'object' && Object.keys(when).length === 2 && when.path === 'issue.topicId' && when.exists === true;

  const describeWhen = (when) => {
    if (isQuotaFullWhen(when)) return t('summaryQuotaFull');
    if (isAnyFailureWhen(when)) return t('summaryAnyFailure');
    try { return JSON.stringify(when); } catch { return ''; }
  };

  const describeAction = (action) => {
    if (!action) return '';
    if (action.kind === 'switch_credential') return action.retry ? t('actionSwitchRetry') : t('actionSwitch');
    if (action.kind === 'handoff') return t('actionHandoff');
    if (action.kind === 'retry') return t('actionRetry');
    if (action.kind === 'notify') return t('actionNotify');
    return String(action.kind || '');
  };

  const describeScope = (guard = {}) => {
    const parts = [];
    if (guard.adapters?.length) parts.push(t('summaryAdapters', guard.adapters.map(nameOfAdapter).join('、')));
    if (guard.memberIds?.length) parts.push(t('summaryMembers', guard.memberIds.map(nameOfMember).join('、')));
    if (guard.topicIds?.length) parts.push(t('summaryTopics', guard.topicIds.length));
    return parts.length ? parts.join(' · ') : t('summaryScopeAll');
  };

  const isUsableGrant = (grant, keys) => {
    if (keys.size === 0) return true;
    const info = keyInfo(grant.keyId);
    if (!info) return false;
    if (info.isAccount && !grant.isolationVerified) return false;
    return true;
  };

  const policyHasUsableGrant = (policy, grants, keys) => {
    const switchActions = (policy.actions ?? []).filter((a) => a?.kind === 'switch_credential');
    if (!switchActions.length) return true;
    const guard = policy.guard ?? {};
    const scopedMembers = ui.members().filter((m) => {
      if (m.kind !== 'agent' || !m.adapter) return false;
      if (guard.memberIds?.length && !guard.memberIds.includes(m.id)) return false;
      if (guard.adapters?.length && !guard.adapters.includes(m.adapter)) return false;
      return true;
    });
    const scopedIds = scopedMembers.length
      ? new Set(scopedMembers.map((m) => m.id))
      : guard.memberIds?.length ? new Set(guard.memberIds) : null;
    return grants.some((g) => {
      if (scopedIds && !scopedIds.has(g.memberId)) return false;
      if (!isUsableGrant(g, keys)) return false;
      return switchActions.some((act) => !act.keyId || act.keyId === g.keyId);
    });
  };

  const post = async (path, body, okText) => {
    try {
      const result = await ui.request('POST', api(path), body);
      ui.toast(okText || result?.outcome || t('done'));
      return result;
    } catch (error) {
      ui.fail(error);
      throw error;
    }
  };

  const currentBundle = async () => {
    if (policiesDoc) return policiesDoc;
    const fresh = await ui.request('GET', api('policies'));
    policiesDoc = fresh;
    return fresh;
  };

  const saveBundle = async (policies, grants) => {
    const cur = await currentBundle();
    const base = typeof cur?.digest === 'string' ? cur.digest : '-';
    const res = await post('policies', { policies, grants, base }, t('saved'));
    if (res && typeof res.digest === 'string') {
      policiesDoc = { policies, grants, approved: true, digest: res.digest };
      if (isPageShown()) ui.render('page');
    }
    return res;
  };

  // Manual global credential switch dialog (from Credential Grants tab).
  const openSwitchDialog = async (memberId, preferredKeyId) => {
    ensureKeys();
    ensureAdapters();
    if (keyList && !keyList.ready()) await keyList.load().catch(() => {});
    const member = ui.member(memberId);
    let found;
    try {
      found = await ui.request('POST', api('candidates'), { memberId });
    } catch (error) {
      ui.fail(error);
      return;
    }
    const items = (found.credentials ?? []).map((one) => {
      const info = keyInfo(one.keyId);
      const display = info?.name || one.keyId;
      const sub = [info?.kindLabel, info?.loginText, one.reason, info ? '' : one.keyId].filter(Boolean).join(' · ');
      return { v: one.keyId, title: t('switchTo', display), sub };
    });
    const title = t('switchTitle', nameOfMember(memberId));
    if (!items.length) {
      ui.dialog({ title, text: t('emptyCandidates') });
      return;
    }
    const curPick = preferredKeyId && items.some((one) => one.v === preferredKeyId) ? preferredKeyId : items[0].v;
    const pickField = { id: 'recovery-switch-pick', opts: { items, cur: curPick } };
    ui.dialog({
      title,
      ok: t('confirm'),
      text: t('switchWarn', currentAccountDisplay(member)),
      fields: [pickField],
      on: () => {
        const keyId = pickField.opts.cur;
        if (!keyId) return;
        return post('switch-credential', { memberId, keyId });
      },
    });
  };

  const openPolicyDialog = async (existing) => {
    const cur = await currentBundle();
    ensureAdapters();
    const isEdit = !!existing;
    const adapterOpts = [...adaptersMap().values()].map((a) => ({ v: a.name, label: a.title || a.name }));
    const agentIds = ui.members().filter((m) => m.kind === 'agent').map((m) => m.id);
    const topicOpts = (ui.topicCatalog?.() ?? []).filter((tp) => tp.archivedAt == null && tp.deletedAt == null).map((tp) => ({ v: tp.id, label: tp.title || tp.id }));

    const existingPrimary = existing?.actions?.[0];
    const initialPrimary = existingPrimary?.kind === 'switch_credential'
      ? (existingPrimary.retry ? 'switch_retry' : 'switch')
      : existingPrimary?.kind === 'handoff' ? 'handoff'
      : existingPrimary?.kind === 'notify' ? 'notify'
      : 'switch_retry';
    const initialFallback = existing ? existing.actions.some((a, i) => i > 0 && a.kind === 'notify') : true;
    const initialCond = !existing || isQuotaFullWhen(existing.when)
      ? 'quotaFull'
      : isAnyFailureWhen(existing.when) ? 'anyFailure' : 'custom';

    const idField = { id: 'rec-p-id', label: t('policyId'), value: existing?.id ?? '', help: t('policyIdHelp'), mono: true, req: true, disabled: isEdit };
    const adaptersField = {
      id: 'rec-p-adapters', label: t('scopeAdapters'),
      options: adapterOpts, value: [...(existing?.guard?.adapters ?? [])],
      control: {
        type: 'select', multi: true, id: 'rec-p-adapters', from: '$.options', value: '$.value',
        none: t('scopeAdaptersNone'), act: 'plugin:recovery/dlgToggleAdapter', label: t('scopeAdapters'),
      },
    };
    const membersField = {
      id: 'rec-p-members', label: t('scopeMembers'),
      pool: agentIds, value: [...(existing?.guard?.memberIds ?? [])],
      control: {
        type: 'select', variant: 'member', multi: true, id: 'rec-p-members', from: '$.pool', value: '$.value',
        none: t('scopeMembersNone'), act: 'plugin:recovery/dlgToggleMember', label: t('scopeMembers'),
      },
    };
    const topicsField = {
      id: 'rec-p-topics', label: t('scopeTopics'),
      options: topicOpts, value: [...(existing?.guard?.topicIds ?? [])],
      control: {
        type: 'select', multi: true, id: 'rec-p-topics', from: '$.options', value: '$.value',
        none: t('scopeTopicsNone'), act: 'plugin:recovery/dlgToggleTopic', label: t('scopeTopics'),
      },
    };
    const condOptions = [
      ['quotaFull', t('condQuotaFull')],
      ['anyFailure', t('condAnyFailure')],
      ...(initialCond === 'custom' ? [['custom', t('condCustom', describeWhen(existing.when))]] : []),
    ];
    const condField = {
      id: 'rec-p-cond', label: t('condition'), value: initialCond, options: condOptions,
      change: isEdit ? undefined : 'plugin:recovery/dlgCondChanged',
    };
    const actionField = {
      id: 'rec-p-action', label: t('primaryAction'), value: initialPrimary,
      options: [
        ['switch_retry', t('actSwitchRetry')],
        ['switch', t('actSwitch')],
        ['handoff', t('actHandoff')],
        ['notify', t('actNotify')],
      ],
    };
    const fallbackField = { id: 'rec-p-fallback', label: t('fallbackNotify'), type: 'switch', value: initialFallback };
    const maxField = { id: 'rec-p-max', label: t('maxAttempts'), type: 'number', min: 1, value: String(existing?.guard?.maxAttemptsPerReply ?? 1) };
    const cooldownField = { id: 'rec-p-cooldown', label: t('cooldown'), type: 'number', min: 1, value: String(existing?.guard?.cooldownSeconds ?? 3600) };
    const dryRunField = { id: 'rec-p-dryrun', label: t('dryRunMode'), type: 'switch', value: existing ? !!existing.dryRun : true };
    const enabledField = { id: 'rec-p-enabled', label: t('enabled'), type: 'switch', value: existing ? !!existing.enabled : true };

    ui.dialog({
      title: isEdit ? t('editPolicy') : t('addPolicy'),
      wide: true,
      ok: t('save'),
      fields: [idField, adaptersField, membersField, topicsField, condField, actionField, fallbackField, maxField, cooldownField, dryRunField, enabledField],
      on: () => {
        const id = isEdit ? existing.id : ui.val('rec-p-id');
        if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(id)) throw new Error(t('policyIdInvalid'));
        if (!isEdit && (cur.policies ?? []).some((p) => p.id === id)) throw new Error(t('policyIdDup'));
        const adapters = adaptersField.value.filter(Boolean);
        const memberIds = membersField.value.filter(Boolean);
        const topicIds = topicsField.value.filter(Boolean);
        const enabled = !!enabledField.value;
        if (enabled && !adapters.length && !memberIds.length && !topicIds.length) throw new Error(t('scopeNeedOne'));

        const condPick = ui.val('rec-p-cond') || initialCond;
        const when = condPick === 'quotaFull'
          ? { path: 'issue.quotaFull', equals: true }
          : condPick === 'anyFailure'
            ? { path: 'issue.topicId', exists: true }
            : existing.when;

        const actionPick = ui.val('rec-p-action') || initialPrimary;
        const preserveSwitch = existingPrimary?.kind === 'switch_credential'
          ? { ...(existingPrimary.keyId ? { keyId: existingPrimary.keyId } : {}), ...(existingPrimary.model ? { model: existingPrimary.model } : {}) }
          : {};
        const preserveHandoff = existingPrimary?.kind === 'handoff'
          ? {
              ...(existingPrimary.sameAdapter ? { sameAdapter: true } : {}),
              ...(existingPrimary.preferMemberIds ? { preferMemberIds: existingPrimary.preferMemberIds } : {}),
              ...(existingPrimary.excludeFamilies ? { excludeFamilies: existingPrimary.excludeFamilies } : {}),
            }
          : {};
        const actions = [];
        if (actionPick === 'switch_retry') actions.push({ kind: 'switch_credential', ...preserveSwitch, retry: true });
        else if (actionPick === 'switch') actions.push({ kind: 'switch_credential', ...preserveSwitch });
        else if (actionPick === 'handoff') actions.push({ kind: 'handoff', ...preserveHandoff });
        else actions.push({ kind: 'notify' });
        if (isEdit && actionPick === initialPrimary && existing.actions.length > 1) {
          for (const extra of existing.actions.slice(1)) {
            if (extra.kind !== 'notify') actions.push(extra);
          }
        }
        if (actionPick !== 'notify' && fallbackField.value) actions.push({ kind: 'notify' });

        const maxAttemptsPerReply = Math.max(1, Math.floor(Number(ui.val('rec-p-max')) || 1));
        const cooldownSeconds = Math.max(1, Math.floor(Number(ui.val('rec-p-cooldown')) || 60));
        const nextPolicy = {
          id,
          enabled,
          dryRun: !!dryRunField.value,
          when,
          actions,
          guard: {
            ...(memberIds.length ? { memberIds } : {}),
            ...(adapters.length ? { adapters } : {}),
            ...(topicIds.length ? { topicIds } : {}),
            maxAttemptsPerReply,
            cooldownSeconds,
          },
        };
        const nextPolicies = isEdit
          ? (cur.policies ?? []).map((p) => p.id === existing.id ? nextPolicy : p)
          : [...(cur.policies ?? []), nextPolicy];
        return saveBundle(nextPolicies, cur.grants ?? []);
      },
    });
  };

  const compatibleKeyOptions = (memberId, existingGrants) => {
    const member = ui.member(memberId);
    if (!member?.adapter) return [];
    const adapter = adaptersMap().get(member.adapter);
    const protocols = new Set(adapter?.protocols ?? adapter?.capabilities?.keys?.protocols ?? []);
    const existing = new Set((existingGrants ?? []).filter((g) => g.memberId === memberId).map((g) => g.keyId));
    const opts = [];
    for (const [id, row] of keysMap()) {
      if (existing.has(id)) continue;
      const isAccount = 'adapter' in row && !!row.adapter;
      if (isAccount) {
        if (row.adapter !== member.adapter) continue;
      } else {
        if (!row.protocol || (protocols.size > 0 && !protocols.has(row.protocol))) continue;
      }
      const info = keyInfo(id);
      const label = [info?.name || id, info?.kindLabel, info?.loginText].filter(Boolean).join(' · ');
      opts.push([id, label]);
    }
    return opts;
  };

  const openGrantDialog = async () => {
    const cur = await currentBundle();
    ensureKeys();
    ensureAdapters();
    if (keyList && !keyList.ready()) await keyList.load().catch(() => {});
    if (adapterList && !adapterList.ready()) await adapterList.load().catch(() => {});

    const agents = ui.members().filter((m) => m.kind === 'agent' && m.adapter);
    if (!agents.length) {
      ui.dialog({ title: t('addGrant'), text: t('emptyMembers') });
      return;
    }
    const firstMember = agents[0];
    const initialKeys = compatibleKeyOptions(firstMember.id, cur.grants);

    const memberField = {
      id: 'rec-g-member', label: t('grantMember'), value: firstMember.id,
      options: agents.map((m) => [m.id, `${m.name}（${nameOfAdapter(m.adapter)}）`]),
      change: 'plugin:recovery/dlgGrantMemberChanged',
    };
    const keyField = {
      id: 'rec-g-key', label: t('grantKey'), value: initialKeys[0]?.[0] ?? '',
      options: initialKeys.length ? initialKeys : [['', t('grantKeyNone')]],
      change: 'plugin:recovery/dlgGrantKeyChanged',
    };
    const workloadField = {
      id: 'rec-g-workload', label: t('grantWorkload'), req: true,
      value: t('grantWorkloadDefault', firstMember.name),
    };
    const providerField = { id: 'rec-g-provider', label: t('grantProviderPermitted'), type: 'switch', value: false };
    const firstInfo = initialKeys[0] ? keyInfo(initialKeys[0][0]) : null;
    const isolationField = {
      id: 'rec-g-iso', label: t('grantIsolationVerified'), type: 'switch',
      value: false, disabled: !firstInfo?.isAccount,
    };

    ui.dialog({
      title: t('addGrant'),
      wide: true,
      ok: t('save'),
      fields: [memberField, keyField, workloadField, providerField, isolationField],
      on: () => {
        const memberId = ui.val('rec-g-member');
        const keyId = ui.val('rec-g-key');
        const workload = ui.val('rec-g-workload');
        if (!keyId) throw new Error(t('grantKeyNone'));
        if (!workload) throw new Error(t('grantWorkload'));
        if (!providerField.value) throw new Error(t('grantProviderRequired'));
        const info = keyInfo(keyId);
        const grant = {
          memberId,
          keyId,
          workload,
          providerPermitted: true,
          ...(info?.isAccount && isolationField.value ? { isolationVerified: true } : {}),
        };
        return saveBundle(cur.policies ?? [], [...(cur.grants ?? []), grant]);
      },
    });
  };

  const toggleListField = (fieldId, value) => {
    if (!value) return;
    ui.syncDialog();
    const field = ui.dialogField(fieldId);
    if (!field || !Array.isArray(field.value)) return;
    const idx = field.value.indexOf(value);
    if (idx >= 0) field.value.splice(idx, 1);
    else field.value.push(value);
    ui.render();
  };

  const outageViewModel = () => {
    if (!outageStatus || outageError) return { error: outageError, loading: !outageError, status: null, hasItems: false, items: [], outage: false };
    const time = (at) => at == null ? '—' : new Date(at).toLocaleString(ui.lang());
    const waiting = Array.isArray(outageStatus.items) ? outageStatus.items : [];
    return {
      error: '',
      loading: false,
      outage: !!outageStatus.outage,
      status: [
        { k: t('network'), v: t(outageStatus.outage ? 'outage' : 'ready'), tone: outageStatus.outage ? 'warn' : '' },
        { k: t('pending'), v: String(waiting.length) },
        { k: t('last'), v: time(outageStatus.lastProbeAt) },
        { k: t('next'), v: time(outageStatus.nextProbeAt) },
      ],
      hasItems: waiting.length > 0,
      items: waiting.map((item) => ({
        id: item.replyId,
        topic: ui.topicById(item.topicId)?.title ?? item.topicId,
        sub: [ui.member(item.memberId)?.name ?? item.memberId, time(item.failedAt), item.reason].filter(Boolean).join(' · '),
        address: 'chat-' + item.topicId + '/' + item.replyId,
      })),
    };
  };

  const readOutage = () => recovery.refresh().catch(() => {});

  return {
    update() {
      const nextOps = (ui.shown('ops') || ui.shown('ops.topic')) && ui.vm('plugin:ops/dashboard')?.tab === 'performance';
      const nextPage = isPageShown();
      const wasOutage = outageActive();
      const wasPage = pageShown;
      opsShown = nextOps;
      pageShown = nextPage;
      if (outageActive() && !wasOutage) void recovery.load().catch(() => {});
      if (pageShown && !wasPage) {
        ensureKeys();
        ensureAdapters();
        void policiesRes.load().catch(() => {});
        void runsRes.load().catch(() => {});
      }
    },
    events: {
      'keys.status': function (change) {
        if (change?.op === 'replace' && Array.isArray(change.items)) {
          keyStatuses.clear();
          for (const item of change.items) if (item?.id) keyStatuses.set(item.id, item);
        } else if (change?.op === 'upsert' && Array.isArray(change.items)) {
          for (const item of change.items) if (item?.id) keyStatuses.set(item.id, item);
        } else if (change?.op === 'remove' && Array.isArray(change.ids)) {
          for (const id of change.ids) keyStatuses.delete(id);
        }
        if (isPageShown()) ui.render('page');
      },
    },
    models: {
      status() {
        const vm = outageViewModel();
        if (vm.loading || vm.error) return { error: vm.error, loading: vm.loading };
        return { status: vm.status, hasItems: vm.hasItems, items: vm.items };
      },
      page() {
        ensureKeys();
        ensureAdapters();
        if (tab === 'outage' && !recovery.ready()) void recovery.load().catch(() => {});
        if (!policiesRes.ready()) void policiesRes.load().catch(() => {});
        if (!runsRes.ready()) void runsRes.load().catch(() => {});
        const ovm = outageViewModel();
        const policiesLoading = !policiesDoc && !policiesError;
        const runsLoading = !runsLoaded;
        const policiesRaw = policiesDoc?.policies ?? [];
        const grantsRaw = policiesDoc?.grants ?? [];
        const unapproved = !policiesLoading && policiesDoc?.approved === false;
        const keys = keysMap();

        const policies = policiesRaw.map((p, index) => {
          const statusText = !p.enabled ? t('statusDisabled') : p.dryRun ? t('statusDryRun') : t('statusLive');
          const statusTone = !p.enabled ? '' : p.dryRun ? 'warn' : 'ok';
          const actionsText = (p.actions ?? []).map(describeAction).join(' → ');
          const usable = policyHasUsableGrant(p, grantsRaw, keys);
          return {
            id: p.id,
            title: `#${index + 1} · ${p.id}`,
            sub: `${describeScope(p.guard)} · ${describeWhen(p.when)} → ${actionsText}`,
            meta: t('summaryGuard', p.guard?.maxAttemptsPerReply ?? 2, formatCooldown(p.guard?.cooldownSeconds ?? 60)),
            grantWarn: !usable ? t('noUsableGrant') : '',
            tone: p.enabled ? '' : 'past',
            enabled: !!p.enabled,
            statusText,
            statusTone,
            dryRunIcon: p.dryRun ? 'play' : 'pause',
            dryRunLabel: p.dryRun ? t('switchToLive') : t('switchToDryRun'),
            canUp: index > 0,
            canDown: index < policiesRaw.length - 1,
          };
        });

        const grants = grantsRaw.map((g) => {
          const member = ui.member(g.memberId);
          const info = keyInfo(g.keyId);
          const missing = keys.size > 0 && !info;
          const inUse = member?.key === g.keyId;
          const badge = missing ? t('grantBadgeMissing')
            : info?.isAccount ? (g.isolationVerified ? t('grantBadgeVerified') : t('grantBadgeUnverified'))
            : '';
          const statusText = missing ? t('grantStatusMissing')
            : inUse ? t('grantStatusInUse')
            : info?.isAccount && !g.isolationVerified ? t('grantStatusWarn')
            : t('grantStatusOk');
          const statusTone = missing ? 'danger'
            : inUse ? 'info'
            : (info?.isAccount && !g.isolationVerified ? 'warn' : 'ok');
          const canSwitch = !inUse && !missing && (!info?.isAccount || !!g.isolationVerified) && member?.enabled !== false;
          const curName = member?.key ? keyLabel(member.key) : t('defaultLogin');
          return {
            key: g.memberId + '|' + g.keyId,
            memberId: g.memberId,
            keyId: g.keyId,
            title: `${nameOfMember(g.memberId)} → ${info?.name || g.keyId}`,
            sub: [
              t('currentKey', curName),
              info?.kindLabel,
              info?.loginText,
              badge,
            ].filter(Boolean).join(' · '),
            meta: g.workload,
            statusText,
            statusTone,
            canSwitch,
          };
        });

        const runs = mergedRuns().map((r, idx) => {
          const isSave = r.kind === 'policy_save' || r.memberId === '-';
          const targetDisplay = r.target
            ? (r.action === 'handoff' ? nameOfMember(r.target) : keyLabel(r.target))
            : '';
          const title = isSave
            ? t('runOwnerSaved')
            : [nameOfMember(r.memberId), r.policyId || r.action || r.kind].filter(Boolean).join(' · ');
          const outcomeText = r.target && targetDisplay && r.outcome?.includes(r.target)
            ? r.outcome.replaceAll(r.target, targetDisplay)
            : [r.outcome, targetDisplay ? '→ ' + targetDisplay : ''].filter(Boolean).join(' ');
          const topicName = r.topicId ? topicTitleOf(r.topicId) : '';
          const kindText = r.kind === 'policy_save' ? t('runKindSave')
            : r.dryRun || r.kind === 'dryrun' ? t('runKindDryRun')
            : r.kind === 'error' ? t('runKindError')
            : r.kind === 'limit' ? t('runKindLimit')
            : t('runKindLive');
          const kindTone = r.kind === 'error' ? 'danger'
            : (r.dryRun || r.kind === 'dryrun' || r.kind === 'limit') ? 'warn'
            : r.kind === 'policy_save' ? 'info' : 'ok';
          const address = r.topicId ? (r.replyId ? `chat-${r.topicId}/${r.replyId}` : `chat-${r.topicId}`) : '';
          return {
            id: r.id || '',
            key: r.id || `${r.at}-${idx}`,
            title,
            sub: outcomeText,
            meta: topicName,
            kindText,
            kindTone,
            time: formatTime(r.at),
            address,
          };
        });

        return {
          tab,
          outageTab: tab === 'outage',
          policiesTab: tab === 'policies',
          grantsTab: tab === 'grants',
          runsTab: tab === 'runs',
          outageLoading: ovm.loading,
          outageError: ovm.error,
          outageRows: ovm.status,
          outageHasItems: ovm.hasItems,
          outageItems: ovm.items,
          canCancelOutage: ovm.outage || ovm.hasItems,
          policiesLoading,
          runsLoading,
          unapproved,
          policies,
          grants,
          runs,
          hasRuns: runs.length > 0,
          runsMore,
          runsLoadingMore,
          runsRemaining,
        };
      },
    },
    changes: {
      dlgCondChanged() {
        const cond = ui.val('rec-p-cond');
        const actionEl = ui.dialogField('rec-p-action');
        if (!actionEl) return;
        ui.syncDialog();
        actionEl.value = cond === 'anyFailure' ? 'handoff' : 'switch_retry';
        ui.render();
      },
      dlgGrantMemberChanged() {
        ui.syncDialog();
        const memberId = ui.val('rec-g-member');
        const member = ui.member(memberId);
        const keyField = ui.dialogField('rec-g-key');
        const workloadField = ui.dialogField('rec-g-workload');
        const isoField = ui.dialogField('rec-g-iso');
        const opts = compatibleKeyOptions(memberId, policiesDoc?.grants ?? []);
        if (keyField) {
          keyField.options = opts.length ? opts : [['', t('grantKeyNone')]];
          keyField.value = opts[0]?.[0] ?? '';
        }
        if (workloadField && member) workloadField.value = t('grantWorkloadDefault', member.name);
        if (isoField) {
          const info = opts[0] ? keyInfo(opts[0][0]) : null;
          isoField.disabled = !info?.isAccount;
          if (!info?.isAccount) isoField.value = false;
        }
        ui.render();
      },
      dlgGrantKeyChanged() {
        ui.syncDialog();
        const keyId = ui.val('rec-g-key');
        const isoField = ui.dialogField('rec-g-iso');
        if (!isoField) return;
        const info = keyId ? keyInfo(keyId) : null;
        isoField.disabled = !info?.isAccount;
        if (!info?.isAccount) isoField.value = false;
        ui.render();
      },
    },
    actions: {
      reload: readOutage,
      openPage() {
        ui.open('recovery');
      },
      tab({ v }) {
        if (v && v !== tab) {
          tab = v;
          if (tab === 'outage') void recovery.load().catch(() => {});
          ui.render('page');
        }
      },
      async refresh() {
        try {
          if (keyList) void keyList.refresh().catch(() => {});
          if (adapterList) void adapterList.refresh().catch(() => {});
          await Promise.all([
            recovery.refresh().catch(() => {}),
            policiesRes.refresh().catch(() => {}),
            runsRes.refresh().catch(() => {}),
          ]);
        } catch (error) {
          ui.fail(error);
        }
      },
      async probeNow() {
        try {
          const res = await ui.request('POST', api('probe'), {});
          ui.toast(res?.reachable ? t('probeReachable') : t('probeUnreachable'));
          void recovery.refresh().catch(() => {});
        } catch (error) {
          ui.fail(error);
        }
      },
      async retryAllNow() {
        try {
          await ui.request('POST', api('retry-all'), {});
          ui.toast(t('retryDispatched'));
          void recovery.refresh().catch(() => {});
        } catch (error) {
          ui.fail(error);
        }
      },
      async cancelWait() {
        try {
          await ui.request('POST', api('cancel'), {});
          ui.toast(t('waitCanceled'));
          void recovery.refresh().catch(() => {});
        } catch (error) {
          ui.fail(error);
        }
      },
      openRun({ address }) {
        if (address) ui.go(address);
      },
      async moreRuns() {
        if (runsLoadingMore || !runsMore) return;
        const all = mergedRuns();
        const lastRow = all[all.length - 1];
        const cursor = runsNextCursor || (lastRow?.id ? `${lastRow.at ?? 0}:${lastRow.id}` : '');
        if (!cursor) {
          runsMore = false;
          runsRemaining = 0;
          if (isPageShown()) ui.render('page');
          return;
        }
        runsLoadingMore = true;
        if (isPageShown()) ui.render('page');
        try {
          const result = await ui.request('GET', api('runs?limit=' + RUNS_PAGE_SIZE + '&before=' + encodeURIComponent(cursor)));
          const page = Array.isArray(result?.runs) ? result.runs : [];
          if (page.length > 0) runsOlder = [...runsOlder, ...page];
          runsMore = !!result?.hasMore && page.length > 0;
          runsRemaining = Number(result?.remaining ?? 0);
          const tail = page[page.length - 1];
          runsNextCursor = typeof result?.nextCursor === 'string' ? result.nextCursor : (tail?.id ? `${tail.at ?? 0}:${tail.id}` : '');
        } catch (error) {
          ui.fail(error);
        } finally {
          runsLoadingMore = false;
          if (isPageShown()) ui.render('page');
        }
      },
      async deleteRun({ id }) {
        if (!id) return;
        try {
          await ui.request('DELETE', api('runs/' + encodeURIComponent(id)));
          runsDeleted.add(id);
          runsHead = runsHead.filter((r) => r.id !== id);
          runsOlder = runsOlder.filter((r) => r.id !== id);
          ui.toast(t('runDeleted'));
          if (isPageShown()) ui.render('page');
        } catch (error) {
          ui.fail(error);
        }
      },
      clearRuns() {
        ui.dialog({
          title: t('clearRuns'),
          text: t('clearRunsConfirm'),
          ok: t('clearRuns'),
          danger: true,
          on: async () => {
            try {
              await ui.request('DELETE', api('runs'));
              runsHead = [];
              runsOlder = [];
              runsDeleted = new Set();
              runsMore = false;
              runsRemaining = 0;
              runsNextCursor = '';
              ui.toast(t('runsCleared'));
              if (isPageShown()) ui.render('page');
              void runsRes.refresh().catch(() => {});
            } catch (error) {
              ui.fail(error);
              throw error;
            }
          },
        });
      },
      switchFor({ memberId, keyId }) {
        if (memberId) void openSwitchDialog(memberId, keyId).catch(ui.fail);
      },
      addPolicy() {
        void openPolicyDialog(null).catch(ui.fail);
      },
      async editPolicy({ id }) {
        const cur = await currentBundle();
        const found = (cur.policies ?? []).find((p) => p.id === id);
        if (found) void openPolicyDialog(found).catch(ui.fail);
      },
      async togglePolicy({ id }) {
        try {
          const cur = await currentBundle();
          const next = (cur.policies ?? []).map((p) => p.id === id ? { ...p, enabled: !p.enabled } : p);
          await saveBundle(next, cur.grants ?? []);
        } catch (error) {
          ui.fail(error);
        }
      },
      async toggleDryRun({ id }) {
        const cur = await currentBundle();
        const found = (cur.policies ?? []).find((p) => p.id === id);
        if (!found) return;
        const goingLive = !!found.dryRun;
        ui.dialog({
          title: goingLive ? t('switchToLiveTitle', found.id) : t('switchToDryRunTitle', found.id),
          text: goingLive ? t('switchToLiveText') : t('switchToDryRunText'),
          ok: goingLive ? t('switchToLive') : t('switchToDryRun'),
          danger: goingLive,
          on: () => {
            const next = (cur.policies ?? []).map((p) => p.id === id ? { ...p, dryRun: !p.dryRun } : p);
            return saveBundle(next, cur.grants ?? []);
          },
        });
      },
      async movePolicy({ id, dir }) {
        try {
          const cur = await currentBundle();
          const list = [...(cur.policies ?? [])];
          const idx = list.findIndex((p) => p.id === id);
          const nextIdx = idx + Number(dir);
          if (idx < 0 || nextIdx < 0 || nextIdx >= list.length) return;
          const [item] = list.splice(idx, 1);
          list.splice(nextIdx, 0, item);
          await saveBundle(list, cur.grants ?? []);
        } catch (error) {
          ui.fail(error);
        }
      },
      async deletePolicy({ id }) {
        const cur = await currentBundle();
        ui.dialog({
          title: t('deletePolicy'),
          text: t('deletePolicyConfirm', id),
          ok: t('delete'),
          danger: true,
          on: () => saveBundle((cur.policies ?? []).filter((p) => p.id !== id), cur.grants ?? []),
        });
      },
      addGrant() {
        void openGrantDialog().catch(ui.fail);
      },
      async deleteGrant({ memberId, keyId }) {
        const cur = await currentBundle();
        ui.dialog({
          title: t('revokeGrant'),
          text: t('revokeGrantConfirm', nameOfMember(memberId), keyLabel(keyId)),
          ok: t('revokeGrant'),
          danger: true,
          on: () => saveBundle(
            cur.policies ?? [],
            (cur.grants ?? []).filter((g) => !(g.memberId === memberId && g.keyId === keyId)),
          ),
        });
      },
      dlgToggleAdapter({ v }) { toggleListField('rec-p-adapters', v); },
      dlgToggleMember({ id }) { toggleListField('rec-p-members', id); },
      dlgToggleTopic({ v }) { toggleListField('rec-p-topics', v); },
    },
  };
}
