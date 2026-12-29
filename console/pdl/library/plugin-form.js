/* 边界：一个含义一个组件、不为接口定制、不按位置推导样式 */
/* 统一配置表单 */
'use strict';

/* ───────── 统一配置表单：统一配置注册表的投影（PluginManagerConfigField[]）画成一张表单 ─────────
   props（config-form.js 的 pcfModel 整理好）：{ p 表单实例, installed, steps: [{ text / code }], rows: [字段行], fieldCount, testable }
   字段行：{ key, id, kind, label, req, readonly, desc（清单的字段说明，原样画在字段下面）, err, value / items / operation }；组件按 kind 画对应的控件。
   操作 op.mode：seq（按钮 → 进行中 → 轮询〔二维码、剩余秒数〕→ 结果 / 已连接 + 断开）、live（限时授权：状态 + 一个按钮）、rows（列表按钮 + 行，每行自己的动作）。
   都是组件库的控件（field、sel、sw、kvEditor、btn、status、notice、lrow）；点了什么由 data-act（pcf*）+ 实例 / 字段 / 动作给出 */
/* 动作的结果：标签是一行状态；文本结果（网址、要粘贴的消息）是可复制的值 */
function pcfFb(fb) {   /* 文本结果是表单里的一个只读框（和输入框同一个样子，按内容长高）+ 框尾的复制 */
  if (!fb) return '';
  const copy = fb.copy ? '<span class="combo"><textarea class="input' + (/\s/.test(fb.copy) ? '' : ' mono') + '" readonly data-grow rows="1" aria-label="' + h(fb.label || tc('common.copy')) + '">' + h(fb.copy) + '</textarea>' +
    btn(tc('common.copy'), { iconOnly: true, sm: true, icon: 'copy', act: 'copy', data: argAttrs({ v: fb.copy, msg: tc('control.copied', fb.label || tc('common.copy')) }) }) + '</span>' : '';
  return (fb.label ? status('ok', fb.label) : '') + copy;
}
function pcfData(p, k) { return argAttrs({ p: p, k: k }); }
function pcfOpHtml(o) {
  const A = function (a, extra) { return actAttrs('cfOp', Object.assign({ p: o.p, f: o.f, a: a }, extra || {})); };
  const action = function (id) { return o.actions.find(function (a) { return a.id === id; }); };
  const err = o.err ? status('danger', o.err) : '';
  if (o.mode === 'rows') {
    const list = action(o.listId), buttons = o.actions.filter(function (a) { return a.render === 'button' && a.id !== o.listId; });
    /* 自动看的状态没有常驻的刷新：读失败或自动查看到点了才有“重新检查”（提示里说为什么停了） */
    const refresh = o.refresh ? btn(o.refreshAuto ? tc('pcf.recheck') : list.label, { sm: true, data: A(list.id) + (o.paused ? ' data-tip="' + h(tc('pcf.observePaused')) + '"' : ''), icon: 'refresh' }) : '';
    const bar = refresh || buttons.length ? '<div class="pcf-acts">' + refresh + buttons.map(function (b) { return btn(b.label, { sm: true, data: A(b.id) }); }).join('') + '</div>' : '';
    const rs = o.rows.map(function (r) {
      const actions = (r.actions || []).map(function (ra) { const d = o.rowActions.find(function (a) { return a.id === ra.action; }); return d ? { id: d.id, label: ra.label || d.label } : null; }).filter(Boolean);
      return { sm: !r.detail && !r.fb, title: h(r.label), sub: (r.detail ? h(r.detail) : '') + pcfFb(r.fb), meta: r.err ? status('danger', r.err) : '',
        cols: actions.length ? [{ w: 'ctl', v: actions.map(function (a) { return btn(a.label, { sm: true, data: A(a.id, { r: r.key }) }); }).join('') }] : [] };
    });
    const rows = rs.length ? '<div class="group lr-list lined"' + lrCols(rs) + '>' + rs.map(lrow).join('') + '</div>' : '';
    return '<div class="pcf-op">' + bar + err + pcfFb(o.fb) + (o.awaiting ? '<span class="muted">' + h(tc('pcf.awaiting', list.label)) + '</span>' : '') + (o.loaded && !o.rows.length ? '<span class="muted">' + h(o.emptyText || tc('pcf.noRows')) + '</span>' : '') + rows + '</div>';
  }
  if (o.mode === 'live') { const current = action(o.status && o.status.armed ? o.revokeId : o.armId); return '<div class="pcf-op">' + status(o.status && o.status.armed ? 'ok' : 'info', !o.status ? tc('pcf.checking') : o.status.armed ? tc('pcf.armedLeft', o.status.label, o.status.seconds) : o.status.label) + err + '<div class="pcf-acts">' + btn(current.label, { sm: true, data: A(current.id), disabled: o.busy || !o.status }) + '</div></div>'; }
  if (!o.available) return o.err ? '<div class="pcf-op">' + err + '</div>' : status('info', tc('pcf.operationUnavailable'));
  const current = o.step;
  const feedback = o.polling ? (o.label || current.label) + ' · ' + tc('pcf.left', o.seconds) :
    o.busy ? tc('pcf.ui.pending', current.label) : o.label;
  const run = current.render === 'button' ? btn(current.label, { sm: true, data: A(current.id), disabled: o.busy, icon: o.icon || (current.resultRender === 'img' ? 'grid' : '') }) : '';
  const cancel = current.cancel ? btn(tc('common.cancel'), { sm: true, data: A(current.cancel), disabled: o.busy && !o.polling }) : '';
  return '<div class="pcf-op">' + err +
    (run || cancel ? '<div class="pcf-acts">' + run + cancel + '</div>' : '') +
    (o.image ? '<img class="pcf-qr" src="' + h(o.image) + '" alt="' + h(o.label || current.label) + '">' : '') +
    (feedback && !o.err ? status(o.polling || o.busy ? 'info' : 'ok', feedback) : '') +
    (o.text ? pcfFb({ copy: o.text }) : '') + '</div>';
}
function pcfPresetLabel(unit, value) {
  const n = Number(value);
  if (unit === 'percent') return String(Number((n * 100).toFixed(2))) + '%';
  const suffix = { seconds: 's', minutes: 'min', days: 'd', count: '', items: '', levels: '' }[unit] || '';
  return String(value) + (suffix ? ' ' + suffix : '');
}
function pcfCombo(r) {
  if (r.record || r.readonly) return false;
  if (['operation', 'select', 'member', 'thread', 'boolean', 'list', 'map', 'records'].indexOf(r.kind) >= 0) return false;
  return (Array.isArray(r.suggestions) && r.suggestions.length > 0) || !!(r.hasSuggestions && r.refreshAction);
}
function pcfCtl(r, p) {
  const d = pcfData(p, r.key), label = r.label ? pv(r.label, r, r) : tc('pcf.fieldLabel', r.schemaKey || r.key);
  const disabled = !!r.readonly || !!r.saving;
  if (r.kind === 'operation') return pcfOpHtml(r.operation);
  if (r.instant && r.kind === 'number' && Array.isArray(r.presets) && r.presets.length) {
    const customKey = 'cf-custom:' + p + ':' + r.key;
    const editSt = typeof inlineEditState === 'function' ? inlineEditState(customKey) : null;
    if (editSt) {
      const unitSuffix = r.unit === 'percent' ? '%' : ({ seconds: 's', minutes: 'min', days: 'd' }[r.unit] || '');
      return '<span class="inline-edit-wrap">' + inlineEditInput({ state: editSt, cls: 'inline-edit-num', label: label }) + (unitSuffix ? '<span class="vw-meta">' + h(unitSuffix) + '</span>' : '') + '</span>';
    }
    const options = r.presets.map(function (x) { return { v: String(x), label: pcfPresetLabel(r.unit, x) }; });
    const match = r.value === '' ? null : r.presets.find(function (x) { return String(x) === String(r.value) || (Number.isFinite(Number(r.value)) && Number(x) === Number(r.value)); });
    const selected = match !== undefined && match !== null ? String(match) : String(r.value);
    if (match === undefined && r.value !== '') options.unshift({ v: selected, label: pcfPresetLabel(r.unit, r.value) });
    options.push({ v: '__custom__', label: tc('pcf.custom') });
    return sel(r.id, options, selected, { change: 'cfSel', data: d, invalid: !!r.err, label: label, disabled: disabled });
  }
  if (r.kind === 'select') {
    const options = r.options.map(function (x) { return { v: x.value, label: pv(x.label, x, x), why: x.why }; });
    const needChoose = r.value === '' && !options.some(function (x) { return x.v === ''; });
    return sel(r.id, needChoose ? [{ v: '', label: tc('pcf.choose') }].concat(options) : options, r.value, { change: r.record ? 'cfRecSel' : 'cfSel', data: d, invalid: !!r.err, label: label, disabled: disabled });
  }
  if (r.kind === 'member') return memberPick({ id: r.id, pool: r.options, value: r.value, multi: r.multiple, none: r.multiple ? '' : tc('pcf.choose'), change: 'cfSel', data: d, label: label, act: 'cfOp', args: { op: 'pick', p: p, k: r.key }, disabled: disabled });
  if (r.kind === 'thread') return sel(r.id, (r.multiple ? [] : [{ v: '', label: tc('pcf.choose') }]).concat(r.options.map(function (x) { return { v: x.value, label: x.label }; })), r.value, { change: 'cfSel', data: d, label: label, multi: r.multiple, act: 'cfOp', args: { op: 'pick', p: p, k: r.key }, key: 'id', none: r.multiple ? '' : tc('pcf.choose'), disabled: disabled });   /* 多选的 none 是「没选代表什么」，这里没选就是没选：只留「添加」 */
  if (r.kind === 'boolean') return sw(r.value, 'cfOp', d + ' data-op="' + (r.record ? 'recBool' : 'bool') + '"', label, disabled);
  if (r.kind === 'list') return kvEditor({ key: p + '|' + r.key, rows: r.items.map(function (v) { return { v: v }; }), single: true, ro: disabled, input: 'cfListIn', del: 'cfOp', add: tc('pcf.addItem') });
  if (r.kind === 'map') return kvEditor({ key: p + '|' + r.key, rows: r.items || [], single: false, ro: disabled, input: 'cfListIn', del: 'cfOp', eye: 'cfOp', add: tc('pcf.addItem') });
  if (r.kind === 'records') return pcfRecordsHtml(r, p);
  const type = { secret: 'password', number: 'number', url: 'url' }[r.kind] || 'text';
  const readonly = disabled || (r.defaultClient && (r.schemaKey === 'id' || r.schemaKey === 'name'));
  const suggestions = !r.record && Array.isArray(r.suggestions) && r.suggestions.length ? r.suggestions : [];
  const emptySuggestion = suggestions.find(function (one) { return one.value === ''; });
  const ph = r.record ? r.placeholder
    : r.kind === 'secret' ? (r.currentValue ? tc('pcf.secretSet') : tc('pcf.unset'))
    : emptySuggestion ? pv(emptySuggestion.label, emptySuggestion, emptySuggestion)
    : r.hasSuggestions ? (r.placeholder || r.defaultValue || tc('pcf.unset'))
    : r.currentValue || r.defaultValue || r.placeholder || tc('pcf.unset');
  const inp = '<input class="input" id="' + h(r.id) + '" type="' + type + '" value="' + h(r.value) + '" placeholder="' + h(ph) + '"' + (readonly ? ' readonly' : ' data-input="' + (r.record ? 'cfRecIn' : 'cfIn') + '"') + d + (r.err ? ' aria-invalid="true"' : '') + ' autocomplete="off">';
  if (pcfCombo(r)) {
    if (suggestions.length) {
      COMBO[r.id] = suggestions.map(function (one) {
        const text = pv(one.label, one, one);
        return { v: one.value, label: text, sub: one.value && one.value !== text ? one.value : '' };
      });
    } else {
      delete COMBO[r.id];
    }
    const picker = suggestions.length
      ? btn(label, { iconOnly: true, sm: true, icon: 'updown', act: 'comboOpen', data: ' data-for="' + h(r.id) + '" aria-haspopup="menu"' })
      : btn(label, { iconOnly: true, sm: true, icon: 'updown', why: r.refreshBusy ? (r.refreshTip || tc('common.loading')) : tc('common.none') });
    const reload = r.refreshAction
      ? btn(r.refreshLabel || tc('common.refresh'), { iconOnly: true, sm: true, icon: 'refresh', act: r.refreshAction, busy: !!r.refreshBusy, tip: r.refreshBusy ? (r.refreshTip || tc('common.loading')) : (r.refreshLabel || tc('common.refresh')) })
      : '';
    return '<span class="combo">' + inp + picker + reload + '</span>';
  }
  return inp;
}
function pcfRecordsHtml(r, p) {
  const sub = function (x) { return field({ label: x.label ? pv(x.label, x, x) : tc('pcf.fieldLabel', x.schemaKey), id: x.kind === 'list' || x.kind === 'boolean' ? '' : x.id, req: x.req, help: x.desc, control: pcfCtl(x, p), foot: x.err ? status('danger', x.err) : '' }); };
  if (r.readonly && !r.items.length) return '<span class="muted">' + h(tc('common.none')) + '</span>';
  const canEditRows = !r.readonly && r.configurationMode !== 'single';
  return '<div class="pcf-recs">' + r.items.map(function (it) {
    const check = it.checked;
    return '<div class="group pcf-rec"><div class="pcf-rec-h"><b>' + h(it.name || tc('pcf.recordN', it.i + 1)) + '</b>' + (check ? status(check.error ? 'danger' : check.ok ? 'ok' : 'warn', check.error || check.message) : '') + '<span class="grow"></span>' + (r.checkable ? btn(tc('pcf.checkRecord'), { sm: true, act: 'cfOp', data: argAttrs({ op: 'recCheck', p: p, k: r.key, i: it.i }) }) : '') + (canEditRows ? btn(tc('kv.deleteRow'), { iconOnly: true, icon: 'delete', sm: true, act: 'cfOp', data: argAttrs({ op: 'recDel', p: p, k: r.key, i: it.i }) }) : '') + '</div>' + it.rows.map(sub).join('') + '</div>';
  }).join('') + (canEditRows ? '<div class="pcf-acts">' + btn(tc('common.add'), { sm: true, icon: 'plus', act: 'cfOp', data: argAttrs({ op: 'recAdd', p: p, k: r.key }) }) +
    r.presets.map(function (pr) { return btn(pv(pr.label, pr, pr), { sm: true, act: 'cfOp', data: argAttrs({ op: 'recAdd', p: p, k: r.key, preset: pr.id }) }); }).join('') + '</div>' : '') + '</div>';
}
function configForm(p) {
  if (!p) return '';
  if (!p.installed) {
    const empty = emptyState(tc('common.status.notInstalled'));
    return PV.inGroup ? empty : group([empty]);
  }
  if (p.compact) {
    const compactRows = p.rows.map(function (r) {
      const label = r.label ? pv(r.label, r, r) : tc('pcf.fieldLabel', r.key);
      const state = r.saving ? status('info', tc('common.saving')) : r.err ? status('danger', r.err) : '';
      return srow(label, state + pcfCtl(r, p.p), { help: r.desc || '' });
    }).join('');
    if (PV.inGroup) return compactRows;
    return '<div class="group pcf compact" data-config-scope="' + h(p.scope || p.p) + '">' + compactRows + '</div>';
  }
  const rows = p.steps.map(function (s, i) { return field({ label: tc('pcf.step', i + 1), text: s.code ? tc('pcf.ui.step', s.code) : s.text }); })
    .concat(p.rows.map(function (r) {
      const current = (r.options || []).find(function (o) { return o.value === r.value; }), hint = current && current.hint;
      const refresh = r.refreshAction && !pcfCombo(r) ? btn(r.refreshLabel || tc('common.refresh'), { link: true, act: r.refreshAction, busy: !!r.refreshBusy }) : '';
      const foot = (r.saving ? status('info', tc('common.saving')) : '') + (r.err ? status('danger', r.err) : '') + (hint ? '<span>' + h(hint) + '</span>' : '') +
        (r.canClear ? btn(tc('pcf.clear'), { link: true, act: 'cfOp', data: argAttrs({ op: 'clear', p: p.p, k: r.key }) }) : '') + refresh;
      return field({ label: r.label ? pv(r.label, r, r) : tc('pcf.fieldLabel', r.key), id: ['operation', 'list', 'boolean', 'records'].indexOf(r.kind) >= 0 ? '' : r.id, req: r.req, help: r.desc, control: pcfCtl(r, p.p), foot: foot });
    }));
  if (!rows.length) {
    if (!p.fieldCount && !p.testable) {
      const empty = emptyState(tc('pcf.none'));
      return PV.inGroup ? empty : group([empty]);
    }
    return '';
  }
  if (p.external) {
    return PV.inGroup || p.inline ? rows.join('') : '<div class="group pcf" data-config-scope="' + h(p.scope || p.p) + '">' + rows.join('') + '</div>';
  }
  const body = '<div class="group pcf">' + rows.join('') + '</div>';
  const bar = p.dirty || p.saving ? '<div class="pcf-savebar">' + btn(tc('common.cancel'), { act: 'cfOp', data: argAttrs({ op: 'discard', p: p.p }), disabled: !!p.saving }) + btn(p.saving ? tc('common.saving') : tc('common.save'), { submit: true, primary: true, busy: !!p.saving, disabled: !!p.saving }) + '</div>' : '';
  return '<form data-form="cf" data-scope="' + h(p.scope || p.p) + '" data-p="' + h(p.p) + '" data-config-scope="' + h(p.scope || p.p) + '">' + body + bar + '</form>';
}
/* 统一配置表单。PCF 样式类名保留，是因为它已经表达“配置字段卡片”这一种视觉角色。 */
PDL_COMPONENTS.configForm = configForm;
PDL_COMPONENTS.configForm.catalog = { g: 'structure', vm: 'pcfCatalog', props: ['$.kinds', '$.variants', '$.qr', '$.rows', '$.live'] };   /* 每种字段、分支切换、扫码流程、行结果、限时授权 */
