/* The approvals page and its rules. */
'use strict';
/* The approval table (ops members may call, and the problems of the current exceptions), one row pushed in the
   query's shape; read when the approvals page first needs it. */
const HL_APPROVAL_OPS = hlResource('approvals.ops', {
  key: function () { return 'ops'; }, resident: true,
  read: function () { return hlFetch('GET', '/api/approvals/ops').then(function (data) { return [data]; }); },
});
HL_APPROVAL_OPS.on(function (items) { HLP.approvalOps = items[0] || null; hlDrawSoon(); });
function hlApprovalOpsRead() {
  return HL_APPROVAL_OPS.load().then(function () { return HLP.approvalOps; }, function (error) {
    if (error && error.status !== 404) hlFail(error);
  });
}
PAGES.approvals = function () {
  if (!HLP.approvalOps) hlApprovalOpsRead();
  return pdlView('page.approvals');
};
const HL_TIER_RANK = { owner: 0, sign: 1, free: 2 };
function hlApprovalRules() {
  const value = hlConfigField('settings', 'approval.rules')?.value;
  return Array.isArray(value) ? value : [];
}
function hlApprovalTierLabel(tier) {
  return tier === 'owner' ? tc('hl.system.approvalTierOwner') : tier === 'sign' ? tc('hl.system.approvalTierSign') : tc('hl.system.approvalTierFree');
}
function hlApprovalTierTone(tier) {
  return tier === 'owner' ? 'warn' : tier === 'sign' ? 'info' : 'ok';
}
function hlApprovalOpsList() {
  const ops = (HLP.approvalOps && Array.isArray(HLP.approvalOps.ops) ? HLP.approvalOps.ops : []).slice();
  return ops.sort(function (a, b) {
    const da = a.defaultTier === 'free' ? 1 : 0, db = b.defaultTier === 'free' ? 1 : 0;
    return da - db || a.name.localeCompare(b.name);
  });
}
function hlApprovalOpInfo(name) {
  return hlApprovalOpsList().find(function (one) { return one.name === name; }) || null;
}
function hlApprovalDefaultTier(info) {
  if (!info) return 'free';
  if (info.defaultTier === 'free') return 'owner';
  if (info.maxTier === 'free') return 'free';
  if (info.maxTier === 'sign' && info.canSign) return 'sign';
  return 'owner';
}
function hlApprovalTierWhy(info, tier) {
  if (!info || tier === 'owner') return '';
  if (HL_TIER_RANK[tier] > HL_TIER_RANK[info.maxTier]) return tc('hl.system.approvalCannotLoosen', hlApprovalTierLabel(info.maxTier));
  if (tier === 'sign' && !info.canSign) return tc('hl.system.approvalNoSubjects');
  return '';
}
function hlApprovalRuleSaveAll(next) {
  return hlFetch('PUT', '/api/config', { scope: 'settings', updates: { 'approval.rules': next } })
    .then(function () {});   /* the settings and the approval table are pushed right after */
}
function hlApprovalHasScopeLabel(rule) {
  // The host stores whole-operation card labels in Chinese, regardless of the console language.
  return rule?.card && !rule.key && rule.label === i18nFormat(I18N.hl.zh.system.approvalAllCalls, [rule.op]);
}
VM.hlApprovals = function () {
  const rules = hlApprovalRules();
  const problems = HLP.approvalOps && Array.isArray(HLP.approvalOps.problems) ? HLP.approvalOps.problems : [];
  const opsByName = new Map(hlApprovalOpsList().map(function (one) { return [one.name, one]; }));
  const rows = rules.map(function (rule, i) {
    const tier = rule.tier || 'free';
    const info = opsByName.get(rule.op);
    const problem = problems[i] || '';
    const label = hlApprovalHasScopeLabel(rule) ? tc('hl.system.approvalAllCalls', rule.op) : rule.label;
    const bits = [];
    if (label) bits.push(label);
    else if (rule.key) bits.push(rule.key);
    else if (info && info.about) bits.push(hlLine(info.about, 64));
    if (tier === 'sign') {
      if (rule.members != null) bits.push(tc('hl.system.approvalSignSummary', rule.members));
      if (rule.wait != null) bits.push(tc('hl.system.approvalWaitSummary', rule.wait));
    }
    if (rule.card) bits.push(tc('hl.system.approvalFromCard'));
    const sub = bits.join(' · ');
    return {
      id: String(i), i: i, title: rule.op || '',
      tierLabel: hlApprovalTierLabel(tier), tierTone: hlApprovalTierTone(tier),
      problem: problem, problemBadge: problem ? tc('hl.system.approvalInactive') : '',
      sub: sub, summaryTip: [info && info.about, rule.key, label, problem].filter(Boolean).join('\n'),
    };
  });
  rows.sort(function (a, b) {
    return a.title.localeCompare(b.title) || a.i - b.i;
  });
  return { rows: rows, hasRules: rows.length > 0 };
};
function hlApprovalRuleKeep() {
  const s = HU.approvalRule;
  if (!s) return s;
  if (document.getElementById('hl-ar-op')) s.op = val('hl-ar-op');
  if (document.getElementById('hl-ar-tier')) s.tier = val('hl-ar-tier') || s.tier;
  if (document.getElementById('hl-ar-key')) s.key = val('hl-ar-key');
  if (document.getElementById('hl-ar-members')) s.members = val('hl-ar-members');
  if (document.getElementById('hl-ar-wait')) s.wait = val('hl-ar-wait');
  if (document.getElementById('hl-ar-label')) s.label = val('hl-ar-label');
  return s;
}
VM.hlApprovalRule = function () {
  const s = HU.approvalRule;
  if (!s) return { ops: [], tiers: [] };
  const listed = hlApprovalOpsList();
  const info = listed.find(function (one) { return one.name === s.op; }) || null;
  const ops = (listed.length ? [] : [{ v: '', label: tc('hl.system.approvalOpPlaceholder') }]).concat(listed.map(function (one) {
    return { v: one.name, label: one.name, sub: hlLine(one.about, 44) };
  }));
  if (s.op && !info) ops.unshift({ v: s.op, label: s.op, sub: tc('hl.system.approvalOpMissing') });
  const tiers = ['free', 'sign', 'owner'].map(function (t) {
    const why = hlApprovalTierWhy(info, t);
    return { v: t, label: hlApprovalTierLabel(t), why: why, sub: why };
  });
  const showKey = !!(info && info.hasGrant) || !!String(s.key || '').trim();
  const showSign = s.tier === 'sign';
  const problems = HLP.approvalOps && Array.isArray(HLP.approvalOps.problems) ? HLP.approvalOps.problems : [];
  const saved = hlApprovalRules()[s.index];
  const serverProblem = saved && saved.op === s.op && (saved.tier || 'free') === s.tier ? problems[s.index] : '';
  return {
    op: s.op || '', ops: ops,
    tier: s.tier || 'free', tiers: tiers,
    showKey: showKey, key: s.key || '', keyFormat: info?.grantKey ? tc('hl.system.approvalKeyFormat', info.grantKey) : '',
    showSign: showSign, members: s.members || '', membersPlaceholder: tc('hl.system.approvalMembersPlaceholder', info ? info.minSignMembers : 2),
    wait: s.wait || '', waitPlaceholder: tc('hl.system.approvalWaitPlaceholder', info ? info.minSignWait : 0),
    label: s.label, showNote: s.showNote,
    card: s.card, at: s.at && (hlMsgTime(Date.parse(s.at) || s.at) || s.at), hasMeta: !!(s.card || s.at),
    problem: serverProblem || (s.op && !info ? tc('hl.system.approvalOpMissing') : ''),
  };
};
function hlApprovalRuleModal(index) {
  const open = function () {
    const rules = hlApprovalRules();
    const existing = index != null ? rules[index] : null;
    if (index != null && !existing) return;
    const listed = hlApprovalOpsList();
    const defaultOp = existing ? existing.op : (listed.find(function (one) { return one.defaultTier !== 'free' && one.maxTier === 'free' && !one.hasGrant; }) || listed[0])?.name || '';
    const defaultInfo = hlApprovalOpInfo(defaultOp);
    const autoLabel = hlApprovalHasScopeLabel(existing);
    const note = autoLabel ? '' : existing?.label || '';
    HU.approvalRule = {
      index: index != null ? index : null,
      op: defaultOp,
      tier: existing ? (existing.tier || 'free') : hlApprovalDefaultTier(defaultInfo),
      key: existing && existing.key != null ? String(existing.key) : '',
      members: existing && existing.members != null ? String(existing.members) : '',
      wait: existing && existing.wait != null ? String(existing.wait) : '',
      label: note, showNote: !!note,
      card: existing && existing.card ? String(existing.card) : '',
      at: existing && existing.at ? String(existing.at) : '',
    };
    dialog({
      kind: 'hlApprovalRule',
      title: index != null ? tc('hl.system.approvalRuleEditTitle') : tc('hl.system.approvalRuleAddTitle'),
      ok: index != null ? tc('hl.common.save') : tc('hl.system.approvalRuleAdd'),
      danger: false,
      on: function () {
        const s = hlApprovalRuleKeep();
        const op = String(s.op || '').trim();
        if (!op) throw new Error(tc('hl.system.approvalOpRequired'));
        const tier = s.tier || 'free';
        const info = hlApprovalOpInfo(op);
        const tierWhy = hlApprovalTierWhy(info, tier);
        if (tierWhy) throw new Error(tierWhy);
        const key = String(s.key || '').trim();
        if (tier === 'free' && info) {
          if (info.hasGrant && !key) throw new Error(tc('hl.system.approvalKeyRequired'));
          if (info.hasGrant && info.grantKey && !new RegExp(info.grantKey).test(key)) throw new Error(tc('hl.system.approvalKeyInvalid'));
          if (!info.hasGrant && key) throw new Error(tc('hl.system.approvalKeyForbidden'));
        }
        let members;
        let wait;
        if (tier === 'sign') {
          const minM = info ? info.minSignMembers : 1;
          const minW = info ? info.minSignWait : 0;
          const rawM = String(s.members || '').trim();
          if (rawM !== '') {
            const n = Number(rawM);
            if (!Number.isInteger(n) || n < minM) throw new Error(tc('hl.system.approvalMembersInvalid', minM));
            members = n;
          }
          const rawW = String(s.wait || '').trim();
          if (rawW !== '') {
            const n = Number(rawW);
            if (!Number.isInteger(n) || n < minW) throw new Error(tc('hl.system.approvalWaitInvalid', minW));
            wait = n;
          }
        }
        const entry = { op: op, tier: tier };
        if (key) entry.key = key;
        if (members !== undefined) entry.members = members;
        if (wait !== undefined) entry.wait = wait;
        const label = String(s.label || '').trim();
        if (label) entry.label = label;
        else if (autoLabel && op === existing.op && !key) entry.label = existing.label;
        if (s.card) entry.card = s.card;
        if (s.at) entry.at = s.at;
        const next = hlApprovalRules().slice();
        if (s.index != null && s.index >= 0 && s.index < next.length) next[s.index] = entry;
        else next.push(entry);
        return hlApprovalRuleSaveAll(next);
      },
    });
  };
  if (!HLP.approvalOps) return Promise.resolve(hlApprovalOpsRead()).then(open, open);
  open();
}
A.hlApprovalRuleAdd = function () { return hlApprovalRuleModal(null); };
A.hlApprovalRuleOpen = function (d) { return hlApprovalRuleModal(Number(d.i)); };
A.hlApprovalRuleNote = function () {
  hlApprovalRuleKeep().showNote = true;
  render(true);
  focusField('hl-ar-label');
};
A.hlApprovalRuleDelete = function (d) {
  const i = Number(d.i), rules = hlApprovalRules(), rule = rules[i];
  if (!rule) return;
  dialog({
    title: tc('hl.system.approvalRuleDeleteTitle'),
    text: tc('hl.system.approvalRuleDeleteText', rule.op, hlApprovalTierLabel(rule.tier || 'free')),
    ok: tc('hl.common.delete'), danger: true,
    on: function () {
      const next = hlApprovalRules().filter(function (_one, idx) { return idx !== i; });
      return hlApprovalRuleSaveAll(next);
    },
  });
};
CHANGES.hlApprovalRuleOp = function (e) {
  const s = hlApprovalRuleKeep(); if (!s) return;
  s.op = e.target.value;
  const info = hlApprovalOpInfo(s.op);
  if (info && (hlApprovalTierWhy(info, s.tier) || (s.index == null && s.tier === info.defaultTier))) {
    s.tier = hlApprovalDefaultTier(info);
  }
  if (info && !info.hasGrant) s.key = '';
  if (S.dialog) S.dialog.error = '';
  render(true);
};
CHANGES.hlApprovalRuleTier = function (e) {
  const s = hlApprovalRuleKeep(); if (!s) return;
  s.tier = e.target.value;
  if (S.dialog) S.dialog.error = '';
  render(true);
};
