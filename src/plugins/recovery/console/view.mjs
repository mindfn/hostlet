// Browser half of unified Recovery (`ops.recovery` compact card + `page.recovery` 3-tab settings page).
// Subscribes to `recovery`, `recovery.policies`, and `recovery.runs` push collections via `ui.resource`,
// and reuses shared `keys` and `adapters` resources for human-readable labels without exposing secrets.
export default function (ui) {
  const t = ui.t;

  let tab = 'policies';
  let opsShown = false;
  let pageShown = false;

  let outageStatus = null;
  let outageError = '';
  let outageReq = 0;

  let policiesDoc = null;
  let policiesError = '';
  let runsList = [];
  let runsLoaded = false;

  let keyList = null;
  let adapterList = null;

  const isPageShown = () => !!ui.shown('recovery');
  const outageActive = () => opsShown || (isPageShown() && tab === 'network');

  const recovery = ui.resource('recovery', {
    key: () => 'status',
    read() {
      const reading = ++outageReq;
      return ui.request('GET', '/api/recovery').then(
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
      return ui.request('GET', '/api/recovery/policies').then(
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

  const runsRes = ui.resource('recovery.runs', {
    key: (row) => row.id,
    read() {
      return ui.request('GET', '/api/recovery/runs').then((result) => Array.isArray(result?.runs) ? result.runs : []);
    },
  });
  runsRes.hold(() => isPageShown());
  runsRes.on((items) => {
    runsList = Array.isArray(items) ? items : [];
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

  /** Who "notify" reaches: the owner by name, not the generic word. */
  const ownerName = () => ui.owner()?.name || t('ownerFallback');

  const keyInfo = (keyId) => {
    const row = keysMap().get(keyId);
    if (!row) return null;
    const isAccount = 'adapter' in row && !!row.adapter;
    const kindLabel = isAccount
      ? t('managedAccount', row.adapterTitle || nameOfAdapter(row.adapter))
      : row.protocol ? t('apiKeyProtocol', row.protocol) : t('apiKeyGeneric');
    return { row, isAccount, name: row.name || keyId, kindLabel };
  };

  const keyLabel = (keyId) => keyInfo(keyId)?.name || keyId;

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

  const isNetworkUnreachableWhen = (when) =>
    when && typeof when === 'object' && Object.keys(when).length === 2 && when.path === 'issue.networkUnreachable' && when.equals === true;

  const isQuotaFullWhen = (when) =>
    when && typeof when === 'object' && Object.keys(when).length === 2 && when.path === 'issue.quotaFull' && when.equals === true;

  const isAnyFailureWhen = (when) =>
    when && typeof when === 'object' && Object.keys(when).length === 2 && when.path === 'issue.topicId' && when.exists === true;

  const describeWhen = (when) => {
    if (isNetworkUnreachableWhen(when)) return t('summaryNetworkUnreachable');
    if (isQuotaFullWhen(when)) return t('summaryQuotaFull');
    if (isAnyFailureWhen(when)) return t('summaryAnyFailure');
    try { return JSON.stringify(when); } catch { return ''; }
  };

  const describeAction = (action) => {
    if (!action) return '';
    if (action.kind === 'wait_network_retry') return t('actionWaitNetworkRetry');
    if (action.kind === 'switch_credential') return action.retry ? t('actionSwitchRetry') : t('actionSwitch');
    if (action.kind === 'handoff') return t('actionHandoff');
    if (action.kind === 'retry') return t('actionRetry');
    if (action.kind === 'notify') return t('actionNotify', ownerName());
    return String(action.kind || '');
  };

  const describeScope = (guard = {}) => {
    const parts = [];
    if (guard.adapters?.length) parts.push(t('summaryAdapters', guard.adapters.map(nameOfAdapter).join('、')));
    if (guard.memberIds?.length) parts.push(t('summaryMembers', guard.memberIds.map(nameOfMember).join('、')));
    if (guard.topicIds?.length) parts.push(t('summaryTopics', guard.topicIds.length));
    return parts.length ? parts.join(' · ') : t('summaryScopeAll');
  };

  const describeActionDetail = (actions = []) => {
    const parts = [];
    const sw = actions.find((a) => a?.kind === 'switch_credential');
    if (sw) parts.push(sw.keyIds?.length ? t('summaryKeysPicked', sw.keyIds.map(keyLabel).join('、')) : t('summaryKeysAll'));
    const ho = actions.find((a) => a?.kind === 'handoff');
    if (ho) parts.push(ho.targetMemberIds?.length ? t('summaryHandoffTargetsPicked', ho.targetMemberIds.map(nameOfMember).join('、')) : t('summaryHandoffTargetsAll'));
    const wn = actions.find((a) => a?.kind === 'wait_network_retry');
    if (wn) {
      const mins = typeof wn.maxWaitMinutes === 'number' ? wn.maxWaitMinutes : 360;
      parts.push(mins === 0 ? t('summaryMaxWaitUnlimited') : t('summaryMaxWait', formatCooldown(mins * 60)));
    }
    return parts.join(' · ');
  };

  const policyDisplayName = (policy) => {
    if (policy?.name) return policy.name;
    const actionsText = (policy?.actions ?? []).map(describeAction).join(' → ');
    return `${describeScope(policy?.guard)} · ${describeWhen(policy?.when)} → ${actionsText}`;
  };

  const post = async (path, body, okText) => {
    try {
      const result = await ui.request('POST', path, body);
      ui.toast(okText || result?.outcome || t('done'));
      return result;
    } catch (error) {
      ui.fail(error);
      throw error;
    }
  };

  const currentBundle = async () => {
    if (policiesDoc) return policiesDoc;
    const fresh = await ui.request('GET', '/api/recovery/policies');
    policiesDoc = fresh;
    return fresh;
  };

  const saveBundle = async (policies) => {
    const cur = await currentBundle();
    const base = typeof cur?.digest === 'string' ? cur.digest : '-';
    const res = await post('/api/recovery/policies', { policies, base }, t('saved'));
    if (res && typeof res.digest === 'string') {
      policiesDoc = { policies, approved: true, digest: res.digest };
      if (isPageShown()) ui.render('page');
    }
    return res;
  };

  const newPolicyId = (existing) => {
    const taken = new Set((existing ?? []).map((p) => p.id));
    for (let i = 0; i < 16; i++) {
      const candidate = `pol_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
      if (!taken.has(candidate)) return candidate;
    }
    return `pol_${Date.now().toString(36)}`;
  };

  const allKeyOptions = () => {
    const opts = [];
    for (const [id] of keysMap()) {
      const info = keyInfo(id);
      const label = [info?.name || id, info?.kindLabel].filter(Boolean).join(' · ');
      opts.push({ v: id, label });
    }
    return opts;
  };

  const openPolicyDialog = async (existing) => {
    const cur = await currentBundle();
    ensureKeys();
    ensureAdapters();
    if (keyList && !keyList.ready()) await keyList.load().catch(() => {});
    if (adapterList && !adapterList.ready()) await adapterList.load().catch(() => {});
    const isEdit = !!existing;
    const adapterOpts = [...adaptersMap().values()].map((a) => ({ v: a.name, label: a.title || a.name }));
    const agentIds = ui.members().filter((m) => m.kind === 'agent').map((m) => m.id);
    const topicOpts = (ui.topicCatalog?.() ?? []).filter((tp) => tp.archivedAt == null && tp.deletedAt == null).map((tp) => ({ v: tp.id, label: tp.title || tp.id }));
    const keyOpts = allKeyOptions();

    const existingPrimary = existing?.actions?.[0];
    const initialPrimary = existingPrimary?.kind === 'wait_network_retry' ? 'wait_network_retry'
      : existingPrimary?.kind === 'switch_credential'
        ? (existingPrimary.retry ? 'switch_retry' : 'switch')
      : existingPrimary?.kind === 'handoff' ? 'handoff'
      : existingPrimary?.kind === 'retry' ? 'retry'
      : existingPrimary?.kind === 'notify' ? 'notify'
      : 'switch_retry';
    const initialFallback = existing ? existing.actions.some((a, i) => i > 0 && a.kind === 'notify') : true;
    const initialCond = !existing ? 'quotaFull'
      : isNetworkUnreachableWhen(existing.when) ? 'networkUnreachable'
      : isQuotaFullWhen(existing.when) ? 'quotaFull'
      : isAnyFailureWhen(existing.when) ? 'anyFailure' : 'custom';

    const nameField = { id: 'rec-p-name', label: t('policyName'), value: existing?.name ?? '', help: t('policyNameHelp') };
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
    const scopeAll = () => !adaptersField.value.length && !membersField.value.length && !topicsField.value.length;
    const topicsField = {
      id: 'rec-p-topics', label: t('scopeTopics'),
      options: topicOpts, value: [...(existing?.guard?.topicIds ?? [])],
      /* Enabled non-outage policies must narrow at least one scope (readPolicy rejects otherwise): say so while editing. */
      get foot() { return enabledField.value && actionField.value !== 'wait_network_retry' && scopeAll() ? t('scopeNeedOne') : ''; },
      footTone: 'warn',
      control: {
        type: 'select', multi: true, id: 'rec-p-topics', from: '$.options', value: '$.value',
        none: t('scopeTopicsNone'), act: 'plugin:recovery/dlgToggleTopic', label: t('scopeTopics'),
      },
    };
    const condOptions = [
      ['networkUnreachable', t('condNetworkUnreachable')],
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
        ['wait_network_retry', t('actWaitNetworkRetry')],
        ['switch_retry', t('actSwitchRetry')],
        ['switch', t('actSwitch')],
        ['retry', t('actRetry')],
        ['handoff', t('actHandoff')],
        ['notify', t('actNotify', ownerName())],
      ],
      change: 'plugin:recovery/dlgActionChanged',
    };
    const isSwitchAction = (pick) => pick === 'switch_retry' || pick === 'switch';
    const keysField = {
      id: 'rec-p-keys', label: t('policyKeys'), help: t('policyKeysHelp'),
      options: keyOpts, value: [...(existingPrimary?.kind === 'switch_credential' ? (existingPrimary.keyIds ?? []) : [])],
      control: {
        type: 'select', multi: true, id: 'rec-p-keys', from: '$.options', value: '$.value',
        none: t('policyKeysNone'), act: 'plugin:recovery/dlgToggleKey', label: t('policyKeys'),
      },
    };
    const handoffTargetsField = {
      id: 'rec-p-handoff-targets', label: t('handoffTargets'), help: t('handoffTargetsHelp'),
      pool: agentIds, value: [...(existingPrimary?.kind === 'handoff' ? (existingPrimary.targetMemberIds ?? []) : [])],
      control: {
        type: 'select', variant: 'member', multi: true, id: 'rec-p-handoff-targets', from: '$.pool', value: '$.value',
        none: t('handoffTargetsNone'), act: 'plugin:recovery/dlgToggleHandoffTarget', label: t('handoffTargets'),
      },
    };
    const maxWaitField = {
      id: 'rec-p-max-wait', label: t('maxWaitMinutes'), help: t('maxWaitMinutesHelp'),
      type: 'number', min: 0,
      value: String(existingPrimary?.kind === 'wait_network_retry' ? (existingPrimary.maxWaitMinutes ?? 360) : 360),
    };
    const fallbackField = { id: 'rec-p-fallback', label: t('fallbackNotify', ownerName()), type: 'switch', value: initialFallback };
    const maxField = { id: 'rec-p-max', label: t('maxAttempts'), type: 'number', min: 1, value: String(existing?.guard?.maxAttemptsPerReply ?? 1) };
    const cooldownField = { id: 'rec-p-cooldown', label: t('cooldown'), type: 'number', min: 1, value: String(existing?.guard?.cooldownSeconds ?? 3600) };
    const dryRunField = { id: 'rec-p-dryrun', label: t('dryRunMode'), type: 'switch', value: existing ? !!existing.dryRun : true };
    const enabledField = { id: 'rec-p-enabled', label: t('enabled'), type: 'switch', value: existing ? !!existing.enabled : true };

    ui.dialog({
      title: isEdit ? t('editPolicy') : t('addPolicy'),
      wide: true,
      ok: t('save'),
      /* Rows follow the primary action: credentials for switch, target members for handoff, max wait for network wait.
         Hidden rows keep their values, so switching back restores what was picked. */
      get fields() {
        const pick = actionField.value;
        return [
          nameField, adaptersField, membersField, topicsField, condField, actionField,
          ...(isSwitchAction(pick) ? [keysField] : []),
          ...(pick === 'handoff' ? [handoffTargetsField] : []),
          ...(pick === 'wait_network_retry' ? [maxWaitField] : []),
          ...(pick !== 'notify' && pick !== 'wait_network_retry' ? [fallbackField] : []),
          maxField,
          ...(pick !== 'wait_network_retry' ? [cooldownField] : []),
          dryRunField, enabledField,
        ];
      },
      on: () => {
        const id = isEdit ? existing.id : newPolicyId(cur.policies);
        const name = (ui.val('rec-p-name') || '').trim();
        const adapters = adaptersField.value.filter(Boolean);
        const memberIds = membersField.value.filter(Boolean);
        const topicIds = topicsField.value.filter(Boolean);
        const enabled = !!enabledField.value;
        const actionPick = actionField.value || initialPrimary;
        if (enabled && actionPick !== 'wait_network_retry' && !adapters.length && !memberIds.length && !topicIds.length) {
          throw new Error(t('scopeNeedOne'));
        }

        const condPick = condField.value || initialCond;
        const when = condPick === 'networkUnreachable'
          ? { path: 'issue.networkUnreachable', equals: true }
          : condPick === 'quotaFull'
            ? { path: 'issue.quotaFull', equals: true }
            : condPick === 'anyFailure'
              ? { path: 'issue.topicId', exists: true }
              : existing.when;

        const keyIds = keysField.value.filter(Boolean);
        const targetMemberIds = handoffTargetsField.value.filter(Boolean);
        const preserveSwitchModel = existingPrimary?.kind === 'switch_credential' && existingPrimary.model
          ? { model: existingPrimary.model } : {};
        const preserveHandoff = existingPrimary?.kind === 'handoff'
          ? {
              ...(existingPrimary.sameAdapter ? { sameAdapter: true } : {}),
              ...(existingPrimary.preferMemberIds ? { preferMemberIds: existingPrimary.preferMemberIds } : {}),
              ...(existingPrimary.excludeFamilies ? { excludeFamilies: existingPrimary.excludeFamilies } : {}),
            }
          : {};
        const actions = [];
        if (actionPick === 'wait_network_retry') {
          const rawWait = ui.val('rec-p-max-wait');
          const parsedWait = rawWait === '' || rawWait === undefined || rawWait === null ? Number(maxWaitField.value) : Number(rawWait);
          const maxWaitMinutes = Number.isFinite(parsedWait) ? Math.max(0, Math.floor(parsedWait)) : 360;
          actions.push({ kind: 'wait_network_retry', maxWaitMinutes });
        } else if (actionPick === 'switch_retry') actions.push({ kind: 'switch_credential', ...preserveSwitchModel, ...(keyIds.length ? { keyIds } : {}), retry: true });
        else if (actionPick === 'switch') actions.push({ kind: 'switch_credential', ...preserveSwitchModel, ...(keyIds.length ? { keyIds } : {}) });
        else if (actionPick === 'retry') actions.push({ kind: 'retry' });
        else if (actionPick === 'handoff') actions.push({ kind: 'handoff', ...preserveHandoff, ...(targetMemberIds.length ? { targetMemberIds } : {}) });
        else actions.push({ kind: 'notify' });
        if (isEdit && actionPick === initialPrimary && existing.actions.length > 1) {
          for (const extra of existing.actions.slice(1)) {
            if (extra.kind !== 'notify') actions.push(extra);
          }
        }
        if (actionPick !== 'notify' && actionPick !== 'wait_network_retry' && fallbackField.value) actions.push({ kind: 'notify' });

        const maxAttemptsPerReply = Math.max(1, Math.floor(Number(ui.val('rec-p-max')) || 1));
        const cooldownSeconds = actionPick === 'wait_network_retry'
          ? (existing?.guard?.cooldownSeconds ?? 60)
          : Math.max(1, Math.floor(Number(ui.val('rec-p-cooldown')) || 60));
        const nextPolicy = {
          id,
          ...(name ? { name } : {}),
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
        return saveBundle(nextPolicies);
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
    models: {
      status() {
        const vm = outageViewModel();
        if (vm.loading || vm.error) return { error: vm.error, loading: vm.loading };
        return { status: vm.status, hasItems: vm.hasItems, items: vm.items };
      },
      page() {
        ensureKeys();
        ensureAdapters();
        if (tab === 'network' && !recovery.ready()) void recovery.load().catch(() => {});
        if (!policiesRes.ready()) void policiesRes.load().catch(() => {});
        if (!runsRes.ready()) void runsRes.load().catch(() => {});
        const ovm = outageViewModel();
        const policiesLoading = !policiesDoc && !policiesError;
        const runsLoading = !runsLoaded;
        const policiesRaw = policiesDoc?.policies ?? [];
        const unapproved = !policiesLoading && policiesDoc?.approved === false;
        const policyById = new Map(policiesRaw.map((p) => [p.id, p]));

        const policies = policiesRaw.map((p, index) => {
          const statusText = !p.enabled ? t('statusDisabled') : p.dryRun ? t('statusDryRun') : t('statusLive');
          const statusTone = !p.enabled ? '' : p.dryRun ? 'warn' : 'ok';
          const actionsText = (p.actions ?? []).map(describeAction).join(' → ');
          const summary = `${describeScope(p.guard)} · ${describeWhen(p.when)} → ${actionsText}`;
          const detail = describeActionDetail(p.actions);
          const waitOnly = (p.actions ?? []).length > 0 && (p.actions ?? []).every((a) => a?.kind === 'wait_network_retry');
          return {
            id: p.id,
            title: `#${index + 1} · ${p.name || summary}`,
            sub: p.name ? [summary, detail].filter(Boolean).join(' · ') : detail,
            meta: waitOnly
              ? t('summaryGuardNoCooldown', p.guard?.maxAttemptsPerReply ?? 1)
              : t('summaryGuard', p.guard?.maxAttemptsPerReply ?? 2, formatCooldown(p.guard?.cooldownSeconds ?? 60)),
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

        const runs = [...runsList].sort((a, b) => (b.at ?? 0) - (a.at ?? 0)).map((r, idx) => {
          const isSave = r.kind === 'policy_save' || r.memberId === '-';
          const targetDisplay = r.target
            ? (r.action === 'handoff' ? nameOfMember(r.target) : keyLabel(r.target))
            : '';
          const policyName = r.policyId ? (policyById.get(r.policyId)?.name || r.policyId) : '';
          const title = isSave
            ? t('runOwnerSaved')
            : [nameOfMember(r.memberId), policyName || r.action || r.kind].filter(Boolean).join(' · ');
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
          policiesTab: tab === 'policies',
          networkTab: tab === 'network',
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
          runs,
          hasRuns: runs.length > 0,
        };
      },
    },
    changes: {
      dlgCondChanged() {
        const actionEl = ui.dialogField('rec-p-action');
        if (!actionEl) return;
        ui.syncDialog();
        const cond = ui.val('rec-p-cond');
        actionEl.value = cond === 'networkUnreachable' ? 'wait_network_retry'
          : cond === 'anyFailure' ? 'handoff'
          : 'switch_retry';
        ui.render();
      },
      dlgActionChanged() {
        ui.syncDialog();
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
          if (tab === 'network') void recovery.load().catch(() => {});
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
          const res = await ui.request('POST', '/api/recovery/probe', {});
          ui.toast(res?.reachable ? t('probeReachable') : t('probeUnreachable'));
          void recovery.refresh().catch(() => {});
        } catch (error) {
          ui.fail(error);
        }
      },
      async retryAllNow() {
        try {
          await ui.request('POST', '/api/recovery/retry-all', {});
          ui.toast(t('retryDispatched'));
          void recovery.refresh().catch(() => {});
        } catch (error) {
          ui.fail(error);
        }
      },
      async cancelWait() {
        try {
          await ui.request('POST', '/api/recovery/cancel', {});
          ui.toast(t('waitCanceled'));
          void recovery.refresh().catch(() => {});
        } catch (error) {
          ui.fail(error);
        }
      },
      openRun({ address }) {
        if (address) ui.go(address);
      },
      async deleteRun({ id }) {
        if (!id) return;
        try {
          await ui.request('DELETE', ui.apiPath('/api/recovery/runs/:id', { id }));
          runsList = runsList.filter((r) => r.id !== id);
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
              await ui.request('DELETE', '/api/recovery/runs');
              runsList = [];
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
          await saveBundle(next);
        } catch (error) {
          ui.fail(error);
        }
      },
      async toggleDryRun({ id }) {
        const cur = await currentBundle();
        const found = (cur.policies ?? []).find((p) => p.id === id);
        if (!found) return;
        const goingLive = !!found.dryRun;
        const label = policyDisplayName(found);
        ui.dialog({
          title: goingLive ? t('switchToLiveTitle', label) : t('switchToDryRunTitle', label),
          text: goingLive ? t('switchToLiveText') : t('switchToDryRunText'),
          ok: goingLive ? t('switchToLive') : t('switchToDryRun'),
          danger: goingLive,
          on: () => {
            const next = (cur.policies ?? []).map((p) => p.id === id ? { ...p, dryRun: !p.dryRun } : p);
            return saveBundle(next);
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
          await saveBundle(list);
        } catch (error) {
          ui.fail(error);
        }
      },
      async deletePolicy({ id }) {
        const cur = await currentBundle();
        const found = (cur.policies ?? []).find((p) => p.id === id);
        ui.dialog({
          title: t('deletePolicy'),
          text: t('deletePolicyConfirm', policyDisplayName(found ?? { id })),
          ok: t('delete'),
          danger: true,
          on: () => saveBundle((cur.policies ?? []).filter((p) => p.id !== id)),
        });
      },
      dlgToggleAdapter({ v }) { toggleListField('rec-p-adapters', v); },
      dlgToggleMember({ id }) { toggleListField('rec-p-members', id); },
      dlgToggleTopic({ v }) { toggleListField('rec-p-topics', v); },
      dlgToggleKey({ v }) { toggleListField('rec-p-keys', v); },
      dlgToggleHandoffTarget({ id }) { toggleListField('rec-p-handoff-targets', id); },
    },
  };
}
