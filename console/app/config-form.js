/* The single schema-driven configuration form model. */
'use strict';

const CF_STATES = new Map();
const CF_TRACK = typeof pdlTrack === 'function' ? pdlTrack({ rev: 0 }, 'CF') : { rev: 0 };
let CF_INFLIGHT = 0;
function cfTouch() { CF_TRACK.rev++; }
function pcfSavingKeys(state) {
  if (!state.savingKeys) state.savingKeys = new Set();
  return state.savingKeys;
}
function pcfSaving(state, key) {
  if (!state) return false;
  if (key !== undefined) return !!state.savingKeys?.has(key);
  return !!(state.savingKeys?.size || state.saving);
}
function pcfAnySaving() {
  if (CF_INFLIGHT > 0) return true;
  for (const state of CF_STATES.values()) {
    if (pcfSaving(state)) return true;
  }
  return false;
}
function cfBeforeUnload(e) {
  if (!pcfAnySaving()) return;
  e.preventDefault();
  e.returnValue = '';
}
if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener('beforeunload', cfBeforeUnload);
}
const pcfText = function (value) { return value == null ? '' : Array.isArray(value) ? JSON.stringify(value) : String(value); };
const pcfId = function (name, key) { return 'pcf-' + name + '-' + key.replaceAll('#', '-'); };

function pcfEffective(field, draft) {
  return ((field.readonly ? undefined : draft[field.key]) ?? field.currentValue) || pcfText(field.default);
}
function pcfFields(state) {
  const fields = state.detail.configFields, variants = state.detail.configurationVariants;
  const values = Object.fromEntries(fields.map(function (field) { return [field.key, pcfEffective(field, state.draft) || undefined]; }));
  const active = variants && oneOfKeys(fields.map(function (field) { return field.key; }), variants, values);
  return fields.filter(function (field) { return !field.hidden && (!active || active[field.key]); });
}
function pcfRequired(field, valueOf) {
  if (!field.requiredWhen) return !!field.required;
  const actual = valueOf(field.requiredWhen.key);
  return actual !== '' && actual != null && [field.requiredWhen.value].flat().some(function (value) { return String(value) === String(actual); });
}
function pcfTopRequired(state, field) {
  if (field.requiredWhen) {
    const ref = state.fields.get(field.requiredWhen.key);
    if (!ref) return !!field.requiredNow;
    if (ref.kind === 'secret' && ref.currentValue && !Object.hasOwn(state.draft, ref.key)) return !!field.requiredNow;
  }
  return pcfRequired(field, function (key) {
    const ref = state.fields.get(key);
    return ref ? pcfEffective(ref, state.draft) : undefined;
  });
}
function pcfUpdates(state) {
  return Object.fromEntries(pcfFields(state).flatMap(function (field) {
    if (field.readonly || (field.managedBy && !field.managedCall) || field.kind === 'operation') return [];
    if (field.kind === 'map') {
      if (!pcfMapDirty(state, field)) return [];
      return [[field.key, JSON.stringify(pcfMapAssemble(state.mapRows.get(field.key)))]];
    }
    const value = state.draft[field.key];
    return value !== undefined && value !== pcfEffective(field, {}) ? [[field.key, value || null]] : [];
  }));
}
function pcfDirty(name) {
  const state = CF_STATES.get(name);
  return !!state && Object.keys(pcfUpdates(state)).length > 0;
}
function pcfReset(name) { if (CF_STATES.delete(name)) cfTouch(); }
// A new external schema can arrive before the form renders again. Retire only removed fields.
function cfRetainFields(group) {
  const state = CF_STATES.get(group.stateKey);
  if (!state) return;
  const keys = new Set(group.fields.map(function (field) { return field.key; }));
  for (const key of state.fields.keys()) {
    if (keys.has(key)) continue;
    delete state.draft[key];
    state.mapRows.delete(key);
  }
  for (const path of Object.keys(state.errors)) {
    if (!keys.has(path.split('#')[0])) delete state.errors[path];
  }
}
function pcfResetPrefix(prefix) {
  let dropped = false;
  CF_STATES.forEach(function (_state, key) { if (key.startsWith(prefix)) { CF_STATES.delete(key); dropped = true; } });
  if (dropped) cfTouch();
}
formDraft('cf', {
  dirty: function () {
    return Array.from(document.querySelectorAll('form[data-form="cf"]')).some(function (form) { return pcfDirty(form.dataset.p || form.dataset.scope); });
  },
  drop: function () {
    CF_STATES.forEach(function (state, key) {
      if (!pcfSaving(state)) {
        CF_STATES.delete(key);
        return;
      }
      Object.keys(state.draft || {}).forEach(function (fieldKey) {
        if (!pcfSaving(state, fieldKey)) delete state.draft[fieldKey];
      });
      if (state.mapRows) {
        Array.from(state.mapRows.keys()).forEach(function (fieldKey) {
          if (!pcfSaving(state, fieldKey)) state.mapRows.delete(fieldKey);
        });
      }
      Object.keys(state.errors || {}).forEach(function (errKey) {
        if (!pcfSaving(state, errKey.split('#')[0])) delete state.errors[errKey];
      });
    });
    cfTouch();
  }
});

function pcfRows(state, field) {
  return JSON.parse(pcfEffective(field, state.draft) || '[]');
}
function pcfCell(row, field) {
  return Object.hasOwn(row, field.key) ? row[field.key] : field.default;
}
function pcfControl(row, raw, field, mapItems) {
  return Object.assign(row, {
    value: field.kind === 'boolean' ? raw === 'true' : raw,
    options: field.options || [],
    suggestions: field.suggestions || [],
    presets: field.presets || [],
    unit: field.unit,
    items: field.kind === 'list' ? JSON.parse(raw || '[]') : field.kind === 'map' ? (mapItems || pcfMapParse(raw)) : undefined
  });
}
function pcfRow(state, field, key, raw, req) {
  const mapItems = field.kind === 'map' && state.fields.get(key) === field
    ? pcfMapRows(state, key).map(function (r) { return { k: r.k, v: r.v, show: !!r.show }; })
    : undefined;
  return pcfControl({ key: key, id: pcfId(state.detail.name, key), kind: field.kind, label: field.label,
    desc: field.description, req: req, readonly: !!field.readonly, saving: pcfSaving(state, key), err: state.errors[key] || field.error,
    refreshAction: field.refreshAction, refreshBusy: !!field.refreshBusy, refreshLabel: field.refreshLabel, refreshTip: field.refreshTip,
    hasSuggestions: Array.isArray(field.suggestions), placeholder: field.placeholder || pcfText(field.inherited) }, raw, field, mapItems);
}
function cfText(value) { return pcfText(value); }
function cfValue(field, raw) {
  if (raw === '' || raw == null) return raw;
  if (field.kind === 'boolean') return raw === true || raw === 'true';
  if (field.kind === 'number') return Number(raw);
  if (['list', 'map', 'records'].includes(field.kind)) {
    try { return JSON.parse(raw); } catch { return field.kind === 'map' ? {} : []; }
  }
  return raw;
}
function cfValues(detail) {
  const name = detail.stateKey || detail.scope || detail.name;
  let state = CF_STATES.get(name);
  if (!state || state.input !== detail) {
    pcfModel(detail);
    state = CF_STATES.get(name);
  }
  const out = {};
  if (!state) return out;
  (detail.fields || detail.configFields).forEach(function (field) {
    if (field.kind === 'operation') return;
    if (field.kind === 'map') {
      const rows = pcfMapRows(state, field.key);
      const err = pcfMapValidate(rows, field.label || field.key);
      if (err) {
        state.errors[field.key] = err;
        throw new Error(err);
      }
      delete state.errors[field.key];
      out[field.key] = pcfMapAssemble(rows);
      return;
    }
    out[field.key] = cfValue(field, pcfGet(state, field.key));
  });
  return out;
}
/* External forms only submit changed keys. In particular an untouched placeholder is not a new value. */
function cfChanges(detail) {
  const state = CF_STATES.get(detail.stateKey);
  if (!state) return {};
  const changes = pcfUpdates(state);
  if (!Object.keys(changes).length) return {};
  const values = cfValues(detail);
  return Object.fromEntries(Object.keys(changes).map(function (key) {
    return [key, changes[key] === null ? null : values[key]];
  }));
}
function cfMembers() {
  return hlRecipients().filter(function (m) { return m.enabled !== false; }).map(function (m) { return m.id; });
}
function cfNormalize(input) {
  if (!input) return input;
  if (input.configFields) {
    input.scope = input.scope || input.name;
    return input;
  }
  const group = input.fields ? input : (typeof hlConfigGroup === 'function' ? hlConfigGroup(input.scope) : null);
  if (!group) return { name: input.scope || '', scope: input.scope || '', steps: [], configFields: [] };
  const fields = (input.fields || group.fields || []).map(function (field) {
    const raw = field.value == null ? '' : typeof field.value === 'object' ? JSON.stringify(field.value) : String(field.value);
    return Object.assign({}, field, {
      currentValue: field.kind === 'secret' ? (field.hasValue ? '1' : '') : raw,
      options: field.kind === 'member' ? cfMembers() : (field.options || []),
      presets: field.recordPresets || field.presets || [],
    });
  });
  return {
    name: input.stateKey || group.scope, scope: group.scope, title: input.title || group.title,
    steps: input.steps || group.steps || [], configurationVariants: input.variants || group.variants,
    configFields: fields, commitMode: input.commitMode,
  };
}
function cfInstantField(field) {
  if (field.hidden || (field.managedBy && !field.managedCall) || field.readonly || field.requiredWhen) return false;
  return ['boolean', 'select', 'member'].includes(field.kind) || (field.kind === 'number' && !!field.unit && Array.isArray(field.presets) && !!field.presets.length);
}
function cfFormMode(detail) {
  if (detail.commitMode === 'external') return 'external';
  const fields = detail.configFields.filter(function (field) { return !field.hidden && (!field.managedBy || field.managedCall); });
  const simple = !detail.steps.length && !detail.configurationVariants && fields.length && fields.every(cfInstantField) && !detail.configFields.some(function (field) { return field.requiredWhen; });
  return simple ? 'instant' : 'batch';
}
function cfLimitOptions(state, row, field) {
  if (field.kind !== 'select') return;
  const options = (field.options || []).slice();
  const rules = state.detail.configFields.flatMap(function (other) {
    if (other.key === field.key) return [];
    const value = pcfEffective(other, state.draft);
    const choice = (other.suggestions || other.options || []).find(function (one) { return String(one.value) === value; });
    return choice?.allowedValues && Object.hasOwn(choice.allowedValues, field.key) ? [choice.allowedValues[field.key]] : [];
  });
  if (!rules.length) {
    if (row.value !== '' && !options.some(function (one) { return one.value === row.value; })) options.unshift({
      value: row.value, label: row.value, why: state.input.strictChoices ? (field.error || tc('hl.topicSet.unavailable')) : undefined
    });
    row.options = options;
    return;
  }
  const fallback = pcfText(field.default);
  row.options = options.filter(function (one) {
    return one.value === '' || one.value === fallback || rules.every(function (values) { return values.includes(one.value); });
  });
  if (row.options.some(function (one) { return one.value === row.value; })) return;
  row.value = (row.options.find(function (one) { return one.value === fallback; }) || row.options[0] || { value: '' }).value;
  pcfSet(state, field.key, row.value);
}
function cfFillReadonly(state) {
  const filled = Object.create(null);
  state.detail.configFields.forEach(function (source) {
    const value = pcfEffective(source, state.draft);
    const choice = (source.suggestions || source.options || []).find(function (one) { return String(one.value) === value; });
    if (!choice?.fill) return;
    Object.keys(choice.fill).forEach(function (key) {
      if (state.fields.get(key)?.readonly) filled[key] = String(choice.fill[key]);
    });
  });
  state.fillDraft = filled;
}
function pcfModel(input) {
  void CF_TRACK.rev;
  const detail = cfNormalize(input);
  const name = detail.name;
  let state = CF_STATES.get(name);
  if (!state) {
    state = { draft: Object.create(null), mapRows: new Map(), errors: {}, operations: new Map(), savingKeys: new Set(), nextRowId: 1 };
    CF_STATES.set(name, state);
  }
  if (!state.mapRows) state.mapRows = new Map();
  if (!state.savingKeys) state.savingKeys = new Set();
  if (!state.nextRowId) state.nextRowId = 1;
  state.input = input;
  state.detail = detail;
  state.fields = new Map(detail.configFields.map(function (field) { return [field.key, field]; }));
  cfFillReadonly(state);
  const visible = pcfFields(state);
  const modeField = visible.find(function (field) {
    return field.kind === 'select' && field.options.some(function (option) {
      return detail.steps.some(function (step) { return step.mode === option.value; });
    });
  });
  const mode = modeField ? pcfEffective(modeField, state.draft) : '';
  const steps = detail.steps.filter(function (step) { return !step.mode || step.mode === mode; });
  const rows = visible.map(function (field) {
    if (field.kind === 'operation') {
      return { key: field.key, label: field.label, desc: field.description, kind: field.kind, operation: pcfOperation(state, field) };
    }
    const key = field.key, isSecret = field.kind === 'secret';
    const managed = !!field.managedBy;
    const draft = managed && !field.managedCall ? undefined : field.readonly ? state.fillDraft[key] : state.draft[key];
    const raw = draft ?? (isSecret ? '' : pcfEffective(field, state.draft));
    const row = pcfRow(state, field, key, raw, pcfTopRequired(state, field));
    if (managed) row.readonly = !field.managedCall;
    row.currentValue = draft === '' ? null : field.currentValue;
    row.defaultValue = pcfText(field.default);
    row.canClear = isSecret && !row.req && !!row.currentValue;
    if (field.kind === 'records') {
      row.presets = field.presets || [];
      row.items = pcfRows(state, field).map(function (record, i) {
        const valueOf = function (sub) {
          const sf = field.recordFields.find(function (f) { return f.key === sub; });
          return sf ? pcfCell(record, sf) : undefined;
        };
        return { i: i, name: record.name || record.id, rows: field.recordFields.filter(function (sub) { return !sub.hidden; }).map(function (sub) {
          const rawSub = pcfText(valueOf(sub.key));
          const item = pcfRow(state, sub, key + '#' + i + '#' + sub.key, sub.kind === 'number' && sub.unit === 'percent' ? cfPercentDisplay(rawSub) : rawSub, pcfRequired(sub, valueOf));
          const defText = sub.kind === 'number' && sub.unit === 'percent' ? cfPercentDisplay(pcfText(sub.default)) : pcfText(sub.default);
          return Object.assign(item, { schemaKey: sub.key, record: true, readonly: row.readonly, placeholder: defText || tc('pcf.unset') });
        }) };
      });
    }
    return row;
  });
  const commitMode = cfFormMode(detail);
  rows.forEach(function (row) {
    const field = state.fields.get(row.key) || {};
    cfLimitOptions(state, row, field);
    row.instant = commitMode === 'instant' && cfInstantField(field);
    if (row.kind === 'number' && row.unit === 'percent' && !(row.instant && Array.isArray(row.presets) && row.presets.length)) {
      row.value = cfPercentDisplay(row.value);
      row.currentValue = cfPercentDisplay(row.currentValue);
      row.defaultValue = cfPercentDisplay(row.defaultValue);
      row.placeholder = cfPercentDisplay(row.placeholder);
    }
  });
  return { p: name, scope: detail.scope, title: detail.title, mode: commitMode, compact: commitMode === 'instant', external: commitMode === 'external', installed: true, steps: steps, rows: rows, fieldCount: detail.configFields.length, dirty: Object.keys(pcfUpdates(state)).length > 0, saving: pcfSaving(state) };
}

function pcfSet(state, key, value) {
  state.draft[key] = value;
  delete state.errors[key];
}
function pcfPut(state, path, value) {
  const [key, index, sub] = path.split('#');
  if (sub === undefined) return pcfSet(state, key, value);
  const field = state.fields.get(key), rows = pcfRows(state, field), row = rows[Number(index)];
  const kind = field.recordFields.find(function (f) { return f.key === sub; }).kind;
  if (value === '') delete row[sub];
  else row[sub] = kind === 'list' ? JSON.parse(value) : kind === 'boolean' ? value === 'true' : kind === 'number' ? Number(value) : value;
  pcfSet(state, key, JSON.stringify(rows));
  delete state.errors[path];
}
function pcfGet(state, path) {
  const [key, index, sub] = path.split('#'), field = state.fields.get(key);
  if (sub === undefined) {
    if (field?.kind === 'map' && state.mapRows?.has(key)) return JSON.stringify(pcfMapAssemble(state.mapRows.get(key)));
    return pcfEffective(field, state.draft);
  }
  const sf = field.recordFields.find(function (f) { return f.key === sub; });
  return pcfText(pcfCell(pcfRows(state, field)[Number(index)], sf));
}
function pcfReadonly(state, path) {
  const key = path.split('#')[0], field = state.fields.get(key);
  return field.readonly || (field.managedBy && !field.managedCall) || field.kind === 'operation' || pcfSaving(state, key);
}
function pcfListChange(path, name, edit, redraw) {
  const state = CF_STATES.get(name);
  if (pcfReadonly(state, path)) return;
  const items = JSON.parse(pcfGet(state, path) || '[]');
  edit(items);
  pcfPut(state, path, JSON.stringify(items));
  if (redraw) { cfTouch(); render(true); }
  markDirty();
}

function pcfMapParse(raw) {
  try {
    const obj = JSON.parse(raw || '{}');
    return obj && typeof obj === 'object' && !Array.isArray(obj)
      ? Object.entries(obj).map(function (pair) { return { k: pair[0], v: pair[1] == null ? '' : String(pair[1]), show: false }; })
      : [];
  } catch { return []; }
}
function pcfMapRows(state, key) {
  if (state.mapRows && state.mapRows.has(key)) return state.mapRows.get(key);
  const field = state.fields.get(key);
  return pcfMapParse(field ? pcfEffective(field, state.draft) : '{}');
}
function pcfMapRowsMut(state, key) {
  if (!state.mapRows) state.mapRows = new Map();
  if (!state.nextRowId) state.nextRowId = 1;
  if (!state.mapRows.has(key)) {
    state.mapRows.set(key, pcfMapRows(state, key).map(function (r) {
      return { id: state.nextRowId++, k: r.k, v: r.v, show: !!r.show };
    }));
  }
  return state.mapRows.get(key);
}
function pcfMapDirty(state, field) {
  if (!state.mapRows || !state.mapRows.has(field.key)) return false;
  const rows = state.mapRows.get(field.key), base = pcfMapParse(pcfEffective(field, {}));
  if (rows.length !== base.length) return true;
  for (let i = 0; i < rows.length; i++) {
    if (String(rows[i].k ?? '') !== base[i].k || String(rows[i].v ?? '') !== base[i].v) return true;
  }
  return false;
}
function pcfMapValidate(rows, label) {
  const seen = new Set();
  for (const row of rows) {
    const k = String(row.k ?? '').trim();
    if (!k) return tc('pcf.mapEmptyKey', label);
    if (seen.has(k)) return tc('pcf.mapDupKey', label, k);
    seen.add(k);
  }
  return '';
}
function pcfMapAssemble(rows) {
  const out = {};
  for (const row of rows) {
    const k = String(row.k ?? '').trim();
    if (k) out[k] = String(row.v ?? '');
  }
  return out;
}
function cfPercentDisplay(value) {
  if (value === '' || value == null) return '';
  const n = Number(value);
  return Number.isFinite(n) ? String(Number((n * 100).toFixed(6))) : String(value);
}
function cfPercentStore(value) {
  if (value === '' || value == null) return '';
  const n = Number(value);
  return Number.isFinite(n) ? String(Number((n / 100).toFixed(8))) : String(value);
}
function cfInstantReady(state) { return !!(state && state.detail && cfFormMode(state.detail) === 'instant'); }
function pcfCallManaged(field, value) {
  const call = field.managedCall;
  return hlFetch(call.method, call.path, { [call.key]: call.inputType === 'list' ? JSON.parse(value) : value });
}
/* Shows saved values at once, in the settings held for the page and in the form's own group. */
function cfCommitLocal(state, updates) {
  const held = typeof hlConfigGroup === 'function' ? hlConfigGroup(state.detail.scope) : null;
  Object.keys(updates).forEach(function (key) {
    const raw = updates[key];
    const text = pcfText(raw);
    const stateField = state.fields.get(key);
    if (stateField) {
      stateField.currentValue = stateField.kind === 'secret' ? (text ? '1' : '') : text;
    }
    const fieldsOf = function (group) { return group?.fields?.find(function (one) { return one.key === key; }); };
    const groupFields = [...new Set([fieldsOf(held), fieldsOf(state.detail)].filter(Boolean))];
    const field = groupFields[0] || stateField;
    if (!field) return;
    const entry = field.kind === 'secret'
      ? { value: '', hasValue: Boolean(text) }
      : text === ''
        ? { value: field.default !== undefined ? field.default : null, hasValue: false }
        : { value: cfValue(field, text), hasValue: true };
    groupFields.forEach(function (one) {
      one.value = entry.value && typeof entry.value === 'object' ? JSON.parse(JSON.stringify(entry.value)) : entry.value;
      one.hasValue = entry.hasValue;
    });
  });
}
/* A saved value is shown at once; the host pushes the stored settings right after. */
async function cfRefreshAfterSave(state, committed) {
  cfCommitLocal(state, committed);
}
async function pcfSaveManaged(name, key) {
  const state = CF_STATES.get(name), field = state && state.fields.get(key);
  if (!state || !field?.managedCall || pcfSaving(state, key) || !Object.hasOwn(state.draft, key)) return;
  const submitted = pcfText(state.draft[key]);
  const savingKeys = pcfSavingKeys(state);
  savingKeys.add(key);
  state.saving = true;
  delete state.errors[key];
  CF_INFLIGHT++;
  cfTouch();
  render(true);
  try {
    await pcfCallManaged(field, submitted);
    await cfRefreshAfterSave(state, { [key]: submitted });
    if (pcfText(state.draft[key]) === submitted) delete state.draft[key];
  } catch (err) {
    if (pcfText(state.draft[key]) === submitted) delete state.draft[key];
    throw err;
  } finally {
    CF_INFLIGHT = Math.max(0, CF_INFLIGHT - 1);
    savingKeys.delete(key);
    state.saving = savingKeys.size > 0;
    cfTouch();
    render(true);
  }
}
async function pcfSaveInstant(name, key) {
  const state = CF_STATES.get(name), field = state && state.fields.get(key);
  if (!state || !field || pcfSaving(state, key) || !Object.hasOwn(state.draft, key)) return;
  const submitted = pcfText(state.draft[key]);
  if (pcfTopRequired(state, field) && !submitted.trim()) {
    state.errors[key] = tc('pcf.fill', field.label || key);
    cfTouch();
    render(true);
    focusField(pcfId(name, key));
    return;
  }
  if (submitted === pcfEffective(field, {})) {
    delete state.draft[key];
    cfTouch();
    render(true);
    return;
  }
  const savingKeys = pcfSavingKeys(state);
  savingKeys.add(key);
  state.saving = true;
  delete state.errors[key];
  CF_INFLIGHT++;
  cfTouch();
  render(true);
  try {
    await hlFetch('PUT', '/api/config', { scope: state.detail.scope, updates: { [key]: submitted || null } });
    await cfRefreshAfterSave(state, { [key]: submitted || null });
    if (pcfText(state.draft[key]) === submitted) delete state.draft[key];
  } catch (err) {
    if (pcfText(state.draft[key]) === submitted) delete state.draft[key];
    throw err;
  } finally {
    CF_INFLIGHT = Math.max(0, CF_INFLIGHT - 1);
    savingKeys.delete(key);
    state.saving = savingKeys.size > 0;
    cfTouch();
    render(true);
  }
}
function cfSaveInstant(name, key) {
  const state = CF_STATES.get(name), field = state && state.fields.get(key);
  if (!state || !field || !cfInstantReady(state) || !cfInstantField(field) || !Object.hasOwn(state.draft, key)) return;
  if (state.draft[key] === '__custom__') return;
  if (field.managedCall) return pcfSaveManaged(name, key).catch(hlFail);
  return pcfSaveInstant(name, key).catch(hlFail);
}
INPUTS.pcfIn = INPUTS.pcfRecIn = function (e) {
  const t = e.target, state = CF_STATES.get(t.dataset.p);
  if (pcfReadonly(state, t.dataset.k)) return;
  const wasDirty = pcfDirty(t.dataset.p);
  const parts = t.dataset.k.split('#');
  const topField = state.fields.get(parts[0]);
  const activeField = parts[2] === undefined ? topField : topField?.recordFields?.find(function (f) { return f.key === parts[2]; });
  const stored = t.tagName !== 'SELECT' && activeField?.kind === 'number' && activeField.unit === 'percent' ? cfPercentStore(t.value) : t.value;
  pcfPut(state, t.dataset.k, stored);
  const field = state.fields.get(t.dataset.k), choice = field && (field.suggestions || field.options || []).find(function (one) { return String(one.value) === t.value; });
  if (choice && choice.fill) Object.keys(choice.fill).forEach(function (key) {
    const target = state.fields.get(key);
    if (!target || Object.hasOwn(state.draft, key)) return;
    const current = pcfEffective(target, state.draft);
    if (target.readonly) state.fillDraft[key] = String(choice.fill[key]);
    else if (!current || current === pcfText(target.default)) pcfSet(state, key, String(choice.fill[key]));
  });
  t.removeAttribute('aria-invalid');
  markDirty();
  if (cfFormMode(state.detail) === 'batch' && pcfDirty(t.dataset.p) !== wasDirty) { cfTouch(); render(true); }
};
CHANGES.pcfSel = CHANGES.pcfRecSel = function (e) {
  const args = actionArgs(e.target);
  if (e.target.value === '__custom__') {
    cfTouch();
    A.cfCustom({ p: args.p, k: args.k });
    return;
  }
  INPUTS.pcfIn(e);
  cfSaveInstant(args.p, args.k);
  cfTouch();
  render(true);
};
INPUTS.pcfListIn = function (e) {
  const t = e.target, m = /^(.*)\|(.*):(\d+)(?::([kv]))?$/.exec(t.dataset.draft);
  if (!m) return;
  const name = m[1], path = m[2], index = Number(m[3]), part = m[4], state = CF_STATES.get(name), field = state && state.fields.get(path);
  if (!field || pcfReadonly(state, path)) return;
  if (field.kind === 'map') {
    const wasDirty = pcfDirty(name);
    const rows = pcfMapRowsMut(state, path);
    if (!rows[index]) rows[index] = { id: state.nextRowId++, k: '', v: '', show: false };
    if (part === 'k') rows[index].k = t.value;
    else rows[index].v = t.value;
    delete state.errors[path];
    markDirty();
    if (cfFormMode(state.detail) === 'batch' && pcfDirty(name) !== wasDirty) { cfTouch(); render(true); }
    return;
  }
  const wasDirty = pcfDirty(name);
  pcfListChange(path, name, function (items) { items[index] = t.value; });
  if (cfFormMode(state.detail) === 'batch' && pcfDirty(name) !== wasDirty) { cfTouch(); render(true); }
};
A.pcfOp = function (d) {
  if (d.f) return pcfOperationClick(d);
  if (d.op === 'add' || d.op === 'del' || (!d.op && d.l && d.i !== undefined)) {
    const splitAt = d.l ? d.l.lastIndexOf('|') : -1;
    const name = splitAt >= 0 ? d.l.slice(0, splitAt) : '';
    const path = splitAt >= 0 ? d.l.slice(splitAt + 1) : '';
    const state0 = CF_STATES.get(name), field0 = state0 && state0.fields.get(path);
    if (field0?.kind === 'map') {
      if (pcfReadonly(state0, path)) return;
      const rows = pcfMapRowsMut(state0, path);
      if (d.op === 'add') rows.push({ id: state0.nextRowId++, k: '', v: '', show: false });
      else if (d.op === 'del') rows.splice(Number(d.i), 1);
      else if (rows[Number(d.i)]) rows[Number(d.i)].show = !rows[Number(d.i)].show;
      delete state0.errors[path];
      markDirty();
      cfTouch();
      render(true);
      return;
    }
    if (d.op === 'add' || d.op === 'del') {
      return pcfListChange(path, name, function (items) { if (d.op === 'add') items.push(''); else items.splice(Number(d.i), 1); }, true);
    }
    return;
  }
  const state = CF_STATES.get(d.p);
  if (d.k && pcfReadonly(state, d.k)) return;
  if (d.op === 'bool' || d.op === 'recBool') { pcfPut(state, d.k, pcfGet(state, d.k) === 'true' ? 'false' : 'true'); cfSaveInstant(d.p, d.k); }
  if (d.op === 'clear') pcfSet(state, d.k, '');
  if (d.op === 'recAdd' || d.op === 'recDel') {
    const field = state.fields.get(d.k), rows = pcfRows(state, field);
    if (d.op === 'recAdd') rows.push(field.presets?.find(function (preset) { return preset.id === d.preset; })?.value || {});
    else rows.splice(Number(d.i), 1);
    pcfSet(state, d.k, JSON.stringify(rows));
  }
  if (d.op === 'discard' && !pcfSaving(state)) pcfReset(d.p);
  cfTouch();
  render(true);
};

async function pcfSave(name) {
  const state = CF_STATES.get(name);
  if (state.saving) return;
  const updates = pcfUpdates(state), form = pcfModel(state.detail);
  const rows = form.rows.flatMap(function (row) {
    return row.kind === 'records' ? [row].concat(row.items.flatMap(function (item) { return item.rows; })) : [row];
  });
  state.errors = {};
  for (const row of rows) {
    if (row.kind === 'operation') continue;
    if (row.kind === 'map') {
      const mapRows = pcfMapRows(state, row.key);
      const mapErr = pcfMapValidate(mapRows, row.label || row.key);
      if (mapErr) { state.errors[row.key] = mapErr; continue; }
      if (row.req && !mapRows.length) state.errors[row.key] = tc('pcf.fill', row.label || row.key);
      continue;
    }
    const value = pcfGet(state, row.key);
    if (row.req && (!value.trim() || (Array.isArray(row.items) && !row.items.length))) {
      state.errors[row.key] = tc('pcf.fill', row.label || row.key);
    }
  }
  const first = Object.keys(state.errors)[0];
  if (first) {
    cfTouch();
    render(true);
    focusField(pcfId(name, first));
    return;
  }
  if (!Object.keys(updates).length) return;
  const submitted = { ...updates }, submittedKeys = Object.keys(submitted), managed = {}, patch = {}, mapSnapshots = {};
  const savingKeys = pcfSavingKeys(state);
  submittedKeys.forEach(function (key) {
    savingKeys.add(key);
    const value = submitted[key];
    if (state.fields.get(key)?.kind === 'map' && state.mapRows?.has(key)) {
      mapSnapshots[key] = JSON.stringify(state.mapRows.get(key));
    }
    if (state.fields.get(key).managedCall) managed[key] = value;
    else patch[key] = value;
  });
  state.saving = true;
  CF_INFLIGHT++;
  cfTouch();
  render(true);
  const savedKeys = [];
  try {
    if (Object.keys(patch).length) {
      await hlFetch('PUT', '/api/config', { scope: state.detail.scope, updates: patch });
      savedKeys.push(...Object.keys(patch));
    }
    for (const key of Object.keys(managed)) {
      const val = pcfText(managed[key]);
      await pcfCallManaged(state.fields.get(key), val);
      savedKeys.push(key);
    }
  } finally {
    if (savedKeys.length) {
      const committed = Object.fromEntries(savedKeys.map(function (key) {
        return [key, Object.hasOwn(patch, key) ? patch[key] : managed[key]];
      }));
      await cfRefreshAfterSave(state, committed);
      for (const key of savedKeys) {
        if (Object.hasOwn(patch, key)) {
          if (pcfText(state.draft[key]) === pcfText(patch[key])) delete state.draft[key];
          if (Object.hasOwn(mapSnapshots, key) && JSON.stringify(state.mapRows?.get(key)) === mapSnapshots[key]) state.mapRows.delete(key);
        } else if (pcfText(state.draft[key]) === pcfText(managed[key])) {
          delete state.draft[key];
        }
      }
    }
    CF_INFLIGHT = Math.max(0, CF_INFLIGHT - 1);
    submittedKeys.forEach(function (key) { savingKeys.delete(key); });
    state.saving = savingKeys.size > 0;
    cfTouch();
    render(true);
  }
}
function pcfOperationActive(state, op) {
  const name = state.detail.name;
  return CF_STATES.get(name) === state && op.field.available;
}
function pcfOperationStep(op, id = op.step) {
  return op.field.actions.find(function (step) { return step.id === id; });
}
function pcfOperationAbort(op) {
  const request = op.request;
  op.request = undefined;
  request?.controller.abort();
}
function pcfOperation(state, field) {
  let op = state.operations.get(field.key);
  if (!op) {
    op = { step: field.actions[0].id };
    state.operations.set(field.key, op);
  }
  op.field = field;
  const step = pcfOperationStep(op) || field.actions[0];
  if (op.step !== step.id) {
    op.step = step.id;
    op.polling = false;
  }
  const signature = JSON.stringify([!!field.available, field.statusCall?.path, field.actions.map(function (action) { return action.id; })]);
  // An action can make the plugin briefly unavailable while its response is still in flight.
  if (op.signature !== signature && (!op.request || op.request.status)) {
    op.signature = signature;
    clearTimeout(op.timer);
    pcfOperationAbort(op);
    if (field.statusCall && pcfOperationActive(state, op)) {
      op.polling = false;
      op.error = op.label = op.image = op.text = undefined;
      pcfOperationRequest(state, op, null, field.statusCall);
    } else pcfOperationSchedule(state, op);
  }
  const icon = step.resultRender === 'img' ? 'grid'
    : (step.resultRender && typeof hlResultView === 'function' ? hlResultView(step.resultRender)?.icon || '' : '');
  return { p: state.detail.name, f: field.key, step: step, icon: icon, available: field.available,
    busy: !!op.request, polling: op.polling, err: op.error, label: op.label, image: op.image, text: op.text,
    seconds: op.polling ? Math.max(0, Math.ceil((op.deadline - Date.now()) / 1000)) : 0 };
}
function pcfOperationResult(state, op, from, result) {
  const link = result.state === 'done' ? from?.next : result.state === 'error' ? from?.rollback : undefined;
  const to = pcfOperationStep(op, result.step || link || op.step);
  if (!to) throw new Error(tc('pcf.operationUnavailable'));
  const kind = result.render || from?.resultRender;
  if (kind === 'img' && /^(?:data:image\/(?:png|jpeg|gif|webp);base64,|https:\/\/)/i.test(result.data?.url || '')) op.image = result.data.url;
  if (kind === 'text') op.text = result.data;
  /* Any other kind is shown by the view a running plugin declares for it (its pdl `results`), in a dialog that hands
     the view the result; when the view says it is done, the field's status is read again. */
  if (kind && kind !== 'img' && kind !== 'text' && result.data && typeof hlOpenResult === 'function') {
    hlOpenResult(kind, result.data, result.data.title || from?.label || op.field.label || '', function () {
      if (pcfOperationActive(state, op) && op.field.statusCall && !op.request) {
        pcfOperationRequest(state, op, null, op.field.statusCall);
      }
    });
  }
  if (result.label !== undefined) op.label = result.label;
  if (result.saved) {
    for (const key of op.field.target) {
      delete state.draft[key];
      delete state.errors[key];
    }
    for (const other of state.operations.values()) {
      if (other !== op && other.field?.statusCall && !other.request && pcfOperationActive(state, other)) {
        pcfOperationRequest(state, other, null, other.field.statusCall);
      }
    }
  }
  const polling = to.render === 'polling' && result.state !== 'error' &&
    (!from || to.id !== from.id || result.state === 'pending');
  if (polling && (!from || to.id !== op.step || !op.polling)) {
    op.deadline = Math.min(Date.now() + to.timeout * 1000, result.expiresAt ?? Infinity);
  }
  op.pollAfter = result.pollAfter ?? op.pollAfter ?? 1000;
  op.step = to.id;
  op.polling = polling;
  op.error = result.state === 'error' ? result.label || tc('pcf.operationUnavailable') : '';
  if (!polling && kind !== 'img') op.image = undefined;
}
function pcfOperationExpired(state, op, step) {
  pcfOperationResult(state, op, step, { state: 'error', label: tc('pcf.operationExpired') });
  cfTouch();
  render(true);
}
function pcfOperationSchedule(state, op) {
  if (!op.polling || !pcfOperationActive(state, op)) return;
  const wait = Math.min(op.pollAfter, op.deadline - Date.now());
  op.timer = setTimeout(function () {
    if (!pcfOperationActive(state, op)) return;
    const step = pcfOperationStep(op);
    if (Date.now() >= op.deadline) return pcfOperationExpired(state, op, step);
    pcfOperationRequest(state, op, step, step.call);
  }, Math.max(0, wait));
}
async function pcfOperationRequest(state, op, step, call, body = {}) {
  if (op.request || !pcfOperationActive(state, op)) return;
  clearTimeout(op.timer);
  if (step?.render === 'button') {
    op.error = op.label = op.text = op.image = undefined;
    op.pollAfter = undefined;
  }
  const controller = new AbortController();
  const request = { controller: controller, status: !step };
  op.request = request;
  const limit = step?.render === 'polling' ? setTimeout(function () { controller.abort(); }, Math.max(0, op.deadline - Date.now())) : undefined;
  const isCurrent = function () { return op.request === request && CF_STATES.get(state.detail.name) === state; };
  try {
    if (request.status) {
      // Reserve the request during projection and start it after that render returns.
      await Promise.resolve();
      if (!isCurrent() || !op.field.available) return;
    } else {
      cfTouch();
      render(true);
    }
    const result = await hlFetch('POST', call.path, body, controller.signal);
    if (isCurrent()) pcfOperationResult(state, op, step, result);
  } catch (error) {
    if (isCurrent()) {
      if (controller.signal.aborted) pcfOperationExpired(state, op, step);
      else pcfOperationResult(state, op, step, { state: 'error', label: error.message });
    }
  } finally {
    clearTimeout(limit);
    if (op.request === request) {
      op.request = undefined;
      pcfOperationSchedule(state, op);
      if (CF_STATES.get(state.detail.name) === state) { cfTouch(); render(true); }
    }
  }
}
function pcfOperationClick(d) {
  const state = CF_STATES.get(d.p), op = state?.operations.get(d.f);
  if (!op || !pcfOperationActive(state, op)) return;
  const current = pcfOperationStep(op);
  const cancel = current.cancel === d.a;
  if (op.request && !(cancel && op.polling)) return;
  if (!cancel && current.id !== d.a) return;
  const step = cancel ? pcfOperationStep(op, d.a) : current;
  if (step.render !== 'button') return;
  const call = step.call;
  if (!call.ask.length) {
    if (cancel) {
      pcfOperationAbort(op);
      op.polling = false;
    }
    return pcfOperationRequest(state, op, step, call);
  }
  const needsTopics = call.ask.some(function (ask) { return ask.topic && !ask.options; });
  if (needsTopics && !HL_TOPIC_CATALOG) {
    return hlTopicCatalogRead().then(function () {
      if (pcfOperationActive(state, op) && !S.dialog) return pcfOperationClick(d);
    }, function (error) {
      if (pcfOperationActive(state, op)) hlFail(error);
    });
  }
  const topics = needsTopics ? hlTopicCatalog().filter(hlHostsWork) : [];
  const fields = call.ask.map(function (ask) {
    const id = pcfId(d.p, d.f) + '-arg-' + ask.key, req = ask.required !== false;
    const choices = ask.options ?? (ask.topic ? topics.map(function (topic) {
      return { value: topic.id, label: hlTopicPath(topic.id).map(function (part) { return part.title; }).join(' › ') };
    }) : undefined);
    const selected = ask.topic && req ? choices?.findIndex(function (choice) { return choice.value === HL.topic?.id; }) : -1;
    // The empty control value means no selection. A schema choice can itself be an empty string.
    const options = choices && [['', tc(req ? 'pcf.choose' : 'common.none')]].concat(choices.map(function (choice, i) {
      return [String(i), choice.label];
    }));
    return { id: id, key: ask.key, label: ask.label, req: req, choices: choices, options: options,
      value: selected >= 0 ? String(selected) : '' };
  });
  dialog({ title: step.label, ok: tc('hl.common.ok'), danger: false, fields: fields,
    on: function () {
      const values = fields.map(function (field) { return val(field.id); });
      if (values.some(function (value, i) { return !value && fields[i].req; })) return false;
      if (pcfOperationActive(state, op) && !op.request) {
        const body = Object.fromEntries(fields.flatMap(function (field, i) {
          const value = values[i];
          return value ? [[field.key, field.choices ? field.choices[Number(value)].value : value]] : [];
        }));
        return pcfOperationRequest(state, op, step, call, body);
      }
    } });
}

A.cfCustom = function (d) {
  const state = CF_STATES.get(d.p), field = state && state.fields.get(d.k);
  if (!state || !field || pcfReadonly(state, d.k)) return;
  const current = pcfGet(state, d.k);
  const shown = field.unit === 'percent' ? cfPercentDisplay(current) : current;
  inlineEditOpen({
    key: 'cf-custom:' + d.p + ':' + d.k,
    value: shown == null ? '' : String(shown),
    inputType: 'number',
    label: field.label || field.key,
    act: 'cfCustomSave',
    args: { p: d.p, k: d.k },
    alwaysSave: true
  });
};
A.cfCustomSave = function (d) {
  const state = CF_STATES.get(d.p), field = state && state.fields.get(d.k);
  if (!state || !field || pcfReadonly(state, d.k)) return;
  const v = String(d && d.v || '').trim();
  if (v === '') return;
  pcfPut(state, d.k, field.unit === 'percent' ? cfPercentStore(v) : v);
  return field.managedCall ? pcfSaveManaged(d.p, d.k) : pcfSaveInstant(d.p, d.k);
};
/* Unified config registry aliases. */
const cfModel = pcfModel, cfDirty = pcfDirty, cfReset = pcfReset, cfResetPrefix = pcfResetPrefix;
INPUTS.cfIn = INPUTS.pcfIn; INPUTS.cfRecIn = INPUTS.pcfRecIn; INPUTS.cfListIn = INPUTS.pcfListIn;
CHANGES.cfSel = CHANGES.pcfSel; CHANGES.cfRecSel = CHANGES.pcfRecSel;
A.cfOp = A.pcfOp;
FORMS.cf = function (form) { return pcfSave(form.dataset.p || form.dataset.scope).catch(hlFail); };
VM.hlConfigGroupView = function (input) {
  const data = input || {};
  let group = data.fields ? data : hlConfigGroup(data.scope);
  if (!data.fields && group?.scope.startsWith('plugin:')) group = hlRegistrationGroup(group, data.registration || 'manifest');
  if (!group) return null;
  if (!data.section) return { form: cfModel(Object.assign({}, group, data)) };
  const fields = group.fields.filter(function (field) { return field.section === data.section; });
  return fields.length ? { form: cfModel(Object.assign({}, group, { stateKey: group.scope + ':' + data.section, fields: fields })) } : null;
};
