/* Adding and editing members. */
'use strict';
A.hlMemberAdd = function (d) {
  const adapter = (HLP.adapters || []).find(function (a) { return a.name === d.name; });
  if (!adapter) return;
  return hlMemberOpenForm(hlQuickMember(adapter), { creating: true, adapterTitle: adapter.title });
};
/* Create a member from template + form changes, stripping read-only host fields. */
function hlMemberSave(m, more) {
  const { kind, canReceive, envKeys, icon, ...profile } = m;
  return hlFetch('POST', '/api/members', Object.assign(profile, more));
}
function hlOptionEqual(a, b) {
  if (a === b) return true;
  return JSON.stringify(a) === JSON.stringify(b);
}
A.hlMemberToggle = function (d) {
  const m = hlMember(d.id);
  if (m) hlFetch('POST', '/api/members', { id: m.id, enabled: !m.enabled }).catch(hlFail);
};
A.hlMemberRemove = function (d) { const m = hlMember(d.id); dialog({ title: tc('hl.members.removeTitle', m.name), text: tc('hl.members.removeText'), ok: tc('hl.common.remove'), on: function () { return hlFetch('DELETE', webApiPath('/api/members/:id', { id: d.id })); } }); };
/* A member edit stays in the same dialog while the adapter refreshes its declarations. */
function hlMemberFieldValue(f) { return f.value; }
function hlMemberAdapter(edit, adapterName) {
  return (edit.clients || HLP.adapters || []).find(function (a) { return a.name === adapterName; }) || null;
}
function hlMemberCapabilities(edit, adapterName) {
  return hlMemberAdapter(edit, adapterName)?.capabilities || null;
}
function hlMemberTemplateOptions(edit, adapterName) {
  const options = hlMemberAdapter(edit, adapterName)?.memberTemplate?.options;
  return options && typeof options === 'object' ? pdlClone(options) : {};
}
function hlMemberBaseOptions(edit, adapterName, keyId) {
  const m = edit.member;
  const base = adapterName === m.adapter ? pdlClone(m.options || {}) : hlMemberTemplateOptions(edit, adapterName);
  if (keyId !== (m.key || '')) delete base.contextWindow;
  return base;
}
function hlMemberProvisionalOptions(capabilities, keyId, savedOptions) {
  const fields = [];
  const command = capabilities?.command || '';
  if (command || capabilities?.requiresCommand || savedOptions?.command !== undefined) {
    fields.push({
      key: 'command', label: tc('hl.members.commandLabel'), kind: 'string', default: command,
      ...(capabilities?.requiresCommand ? { required: true } : {}),
    });
  }
  if (command || capabilities?.requiresCommand || keyId || savedOptions?.model !== undefined || capabilities?.account) {
    fields.push({
      key: 'model', label: tc('hl.members.modelLabel'), kind: 'string', default: '',
      placeholder: tc('hl.members.modelPlaceholder'),
      ...(!capabilities?.requiresCommand ? { suggestions: [] } : {}),
    });
  }
  fields.push({ key: 'env', label: tc('hl.members.envLabel'), kind: 'map' });
  return fields;
}
function hlMemberConfigDetail(edit, options, savedOptions, savedEnv) {
  const scope = 'member-edit:' + edit.editId + ':' + edit.adapter;
  const busy = !!edit.reading;
  const sameAdapter = !edit.creating && edit.adapter === edit.member.adapter;
  edit.rawFields = options;
  const fields = options.map(function (field) {
    const key = field.key || field.id;
    const isEnv = key === 'env';
    const envPending = isEnv && sameAdapter && !edit.envLoaded;
    const saved = isEnv ? (savedEnv || {}) : (savedOptions || {})[key];
    const isModel = key === 'model' || Array.isArray(field.suggestions);
    const error = field.error
      || (isModel && !busy && edit.optionsError ? edit.optionsError : undefined)
      || (isEnv && sameAdapter && edit.envError ? edit.envError : undefined);
    return Object.assign({}, field, {
      key: key,
      value: saved !== undefined ? saved : field.default,
      ...(envPending ? { readonly: true } : {}),
      ...(error !== undefined ? { error: error } : {}),
      refreshAction: field.refreshAction || (error || isModel ? 'hlMemberRefresh' : ''),
      refreshBusy: isModel && busy,
      refreshTip: isModel && busy ? tc('hl.members.askingModels') : '',
    });
  });
  return { scope: scope, stateKey: scope, fields: fields, commitMode: 'external' };
}
function hlMemberPopupAlive(popup) {
  const edit = popup?.memberEdit;
  if (!edit || edit.closed || popup.signal?.aborted) return false;
  return S.dialog === popup || !!edit.submitting;
}
function hlMemberRenderPopup(popup) {
  if (S.dialog === popup) render(true);
}
function hlMemberBuildFields(popup) {
  const edit = popup.memberEdit, m = edit.member;
  dlgSync();
  const current = new Map((popup.fields || []).filter(function (f) { return f.id; }).map(function (f) { return [f.id, f]; }));
  const clients = edit.clients || HLP.adapters || [];
  const capabilities = hlMemberCapabilities(edit, edit.adapter);
  const protocols = capabilities?.keys || [];
  const hasCredentials = !!(protocols.length || capabilities?.account || edit.key);
  const allKeys = edit.allKeys || [];
  const keys = allKeys.filter(function (k) { return protocols.includes(k.protocol) || (capabilities?.account && k.adapter === edit.adapter); });
  edit.apiKey = keys.some(function (k) { return k.id === edit.key && k.protocol; });
  const adapterOptions = clients.length ? clients.map(function (a) { return [a.name, a.title]; }) : [[edit.adapter, edit.adapter]];
  if (edit.adapter && !adapterOptions.some(function (o) { return o[0] === edit.adapter; })) adapterOptions.push([edit.adapter, edit.adapter]);
  const client = { id: 'hl-m-adapter', label: tc('hl.members.clientLabel'), value: edit.adapter, original: m.adapter,
    options: adapterOptions, change: 'hlMemberClient', help: tc('hl.members.clientHelp') };
  const key = { id: 'hl-m-key', label: tc('hl.members.keyLabel'), value: edit.key, original: m.key || '',
    options: [['', tc('hl.members.keyNone')]].concat(keys.map(function (k) { return [k.id, k.adapter ? k.name : tc('hl.members.keyOption', k.name, k.protocol)]; })),
    change: 'hlMemberKey', help: capabilities?.account ? tc('hl.keys.memberHelp') : keys.length ? tc('hl.members.keyHelpHas') : tc('hl.members.keyHelpNone', protocols.join(tc('hl.common.sepList'))) };
  if (edit.key && !keys.some(function (k) { return k.id === edit.key; })) {
    key.options.push([edit.key, edit.allKeys ? tc('hl.members.keyMissing') : tc('common.loading')]);
  }
  const hasModelField = (edit.configDetail?.fields || []).some(function (f) { return f.key === 'model' || Array.isArray(f.suggestions); });
  if (edit.adapterChanged) {
    client.foot = tc('hl.members.adapterChanged', edit.adapterChanged);
    client.footTone = 'danger';
  } else if (edit.optionsError && !edit.reading && !hasModelField) {
    const where = hasCredentials ? key : client;
    where.foot = edit.optionsError;
    where.footTone = 'danger';
    where.links = [{ label: tc('hl.common.refresh'), act: 'hlMemberRefresh' }];
  }
  const persona = current.get('hl-m-persona');
  const nextFields = ['hl-m-name', 'hl-m-handle', 'hl-m-photo', 'hl-m-color'].map(function (id) { return current.get(id); })
    .concat(client, hasCredentials ? [key] : [], [{ block: { type: 'component', use: 'configForm', props: '$.memberConfigForm' } }], persona ? [persona] : []);
  if (clients.length) current.get('hl-m-photo').avatar.lead.icon = clients.find(function (a) { return a.name === edit.adapter; })?.icon;   /* shown until a picture is chosen */
  popup.fields.splice(0, popup.fields.length, ...nextFields);
}
async function hlMemberEditSave(popup) {
  const edit = popup.memberEdit;
  edit.submitting = true;
  try {
    if (edit.detailPromise) await edit.detailPromise.catch(function () {});
    if (edit.metaPromise) await edit.metaPromise.catch(function () {});
    const member = edit.member;
    if (!edit.creating) {
      const liveMember = hlMember(member.id);
      const changedAdapter = edit.adapterChanged || (liveMember && liveMember.adapter && liveMember.adapter !== member.adapter ? liveMember.adapter : '');
      if (changedAdapter) {
        throw new Error(tc('hl.members.adapterChanged', changedAdapter));
      }
    }
    const fields = new Map(popup.fields.map(function (f) { return [f.id, f]; }));
    const name = fields.get('hl-m-name').value.trim(), handle = fields.get('hl-m-handle').value.trim();
    if (!name || !handle) return false;
    const photo = hlAvatarPng(fields.get('hl-m-photo')), color = fields.get('hl-m-color');
    const persona = fields.get('hl-m-persona');
    const promptValue = persona ? persona.value : '';
    const promptOriginal = persona ? persona.original : '';
    const promptChanged = !!persona && promptValue !== promptOriginal && (promptValue.trim() !== '' || promptOriginal.trim() !== '');
    const key = fields.get('hl-m-key')?.value ?? edit.key;
    const values = edit.configDetail ? cfValues(edit.configDetail) : {};
    const configFields = edit.configDetail?.fields || [];
    const hasEnvField = configFields.some(function (f) { return f.key === 'env'; });
    const formEnv = values.env && typeof values.env === 'object' ? values.env : undefined;
    delete values.env;
    const isApiKey = edit.allKeys ? edit.allKeys.some(function (k) { return k.id === key && k.protocol; }) : edit.apiKey;
    const capabilities = hlMemberCapabilities(edit, edit.adapter);

    if (edit.creating || edit.adapter !== member.adapter) {
      const next = hlMemberBaseOptions(edit, edit.adapter, key);
      configFields.forEach(function (field) {
        if (field.key === 'env') return; // This control writes member.env separately from the adapter's options.
        if (field.readonly || field.kind === 'operation') { delete next[field.key]; return; }
        const value = values[field.key];
        if (field.kind === 'secret') {
          if (value !== '' && value != null) next[field.key] = value;
          else delete next[field.key];
          return;
        }
        if (field.required && (value === '' || value == null || (typeof value === 'string' && !value.trim()))) {
          throw new Error(tc('pcf.fill', field.label || field.key));
        }
        if (field.key === 'contextWindow' && value !== '' && value != null && (!Number.isSafeInteger(Number(value)) || Number(value) <= 0)) throw new Error(tc('hl.members.invalidWindow'));
        if (value === '' || value == null || String(value) === String(field.default ?? '')) delete next[field.key]; else next[field.key] = value;
      });
      if (isApiKey && !String(next.model ?? '').trim()) throw new Error(tc('hl.members.errNeedModel'));
      if (capabilities?.requiresCommand && !String(next.command ?? '').trim()) {
        throw new Error(tc('pcf.fill', tc('hl.members.commandLabel')));
      }
      if (edit.creating) {
        const changes = { name: name, handle: handle, avatarPng: photo };
        if (color.value !== color.original) changes.color = { primary: color.value };
        else if (member.color) changes.color = member.color;
        if (promptValue.trim()) changes.prompt = promptValue;
        const env = hasEnvField ? formEnv : undefined;
        await hlMemberSave(member, Object.assign(changes, { adapter: edit.adapter, options: next, key: key, env: env }));
        toast(tc('hl.members.addedToast', name));
      } else {
        const patch = { id: member.id, adapter: edit.adapter, options: next };
        if (name !== member.name) patch.name = name;
        if (handle !== member.handle) patch.handle = handle;
        if (photo !== undefined) patch.avatarPng = photo;
        if (color.value !== color.original) patch.color = { primary: color.value };
        if (key !== (member.key || '')) patch.key = key || null;
        if (promptChanged) patch.prompt = promptValue.trim() ? promptValue : null;
        patch.env = hasEnvField && formEnv && Object.keys(formEnv).length ? formEnv : null;
        await hlFetch('POST', '/api/members', patch);
      }
    } else {
      const patch = { id: member.id };
      if (name !== member.name) patch.name = name;
      if (handle !== member.handle) patch.handle = handle;
      if (photo !== undefined) patch.avatarPng = photo;
      if (color.value !== color.original) patch.color = { primary: color.value };
      if (key !== (member.key || '')) patch.key = key || null;
      if (promptChanged) patch.prompt = promptValue.trim() ? promptValue : null;

      const baseOptions = member.options && typeof member.options === 'object' ? member.options : {};
      const optionsPatch = {};
      const keyChanged = key !== (member.key || '');
      let contextWindowUpdated = false;
      configFields.forEach(function (field) {
        if (field.key === 'env') return;
        if (field.readonly || field.kind === 'operation') return;
        const value = values[field.key];
        if (field.kind === 'secret') {
          if (value !== '' && value != null) optionsPatch[field.key] = value;
          return;
        }
        if (field.required && (value === '' || value == null || (typeof value === 'string' && !value.trim()))) {
          throw new Error(tc('pcf.fill', field.label || field.key));
        }
        if (field.key === 'contextWindow' && value !== '' && value != null && (!Number.isSafeInteger(Number(value)) || Number(value) <= 0)) throw new Error(tc('hl.members.invalidWindow'));
        const cleared = value === '' || value == null || String(value) === String(field.default ?? '');
        const had = Object.hasOwn(baseOptions, field.key);
        if (had && hlOptionEqual(value, baseOptions[field.key])) {
          if (field.key === 'contextWindow' && !cleared) contextWindowUpdated = true;
          return;
        }
        if (field.key === 'contextWindow' && !cleared) contextWindowUpdated = true;
        if (cleared) {
          if (had) optionsPatch[field.key] = null;
        } else {
          optionsPatch[field.key] = value;
        }
      });
      if (keyChanged && Object.hasOwn(baseOptions, 'contextWindow') && !contextWindowUpdated) {
        optionsPatch.contextWindow = null;
      }
      const effectiveModel = Object.hasOwn(optionsPatch, 'model') ? (optionsPatch.model ?? '') : (baseOptions.model ?? '');
      const effectiveCommand = Object.hasOwn(optionsPatch, 'command') ? (optionsPatch.command ?? '') : (baseOptions.command ?? '');
      if (isApiKey && !String(effectiveModel).trim()) throw new Error(tc('hl.members.errNeedModel'));
      if (capabilities?.requiresCommand && !String(effectiveCommand).trim()) {
        throw new Error(tc('pcf.fill', tc('hl.members.commandLabel')));
      }
      if (Object.keys(optionsPatch).length) patch.options = optionsPatch;

      if (hasEnvField && edit.envLoaded && !edit.envError) {
        const baseEnv = member.env && typeof member.env === 'object' ? member.env : {};
        const nextEnv = formEnv || {};
        const envPatch = {};
        for (const [k, v] of Object.entries(nextEnv)) {
          if (!Object.hasOwn(baseEnv, k) || baseEnv[k] !== v) envPatch[k] = v;
        }
        for (const k of Object.keys(baseEnv)) {
          if (!Object.hasOwn(nextEnv, k)) envPatch[k] = null;
        }
        if (Object.keys(envPatch).length) patch.env = envPatch;
      }

      if (Object.keys(patch).length > 1) {
        await hlFetch('POST', '/api/members', patch);
      }
    }
    edit.closed = true;
    if (typeof cfResetPrefix === 'function') cfResetPrefix('member-edit:' + edit.editId + ':');
  } finally {
    edit.submitting = false;
  }
}
FORMS.hlMemberEdit = dialogSubmit;
formDraft('hlMemberEdit', {
  dirty: function () {
    const edit = S.dialog?.memberEdit;
    return S.dialog?.form === 'hlMemberEdit' && (S.dialog.fields.some(function (f) {
      if (f.block) return false;
      return f.avatar ? f.png !== undefined || f.reading || !!f.problem : !f.option?.readOnly && hlMemberFieldValue(f) !== f.original;
    }) || !!(edit?.configDetail && cfDirty(edit.configDetail.stateKey)));
  },
  drop: function () {
    const edit = S.dialog?.memberEdit;
    if (edit) edit.closed = true;
    const editId = edit?.editId;
    if (editId && typeof cfResetPrefix === 'function') cfResetPrefix('member-edit:' + editId + ':');
  }
});
function hlMemberOpenForm(m, opts) {
  const creating = !!opts?.creating;
  const editId = creating ? 'new' : m.id;
  if (typeof cfResetPrefix === 'function') cfResetPrefix('member-edit:' + editId + ':');
  const savedColor = typeof m.color === 'string' ? m.color : m.color?.primary;
  const rawTint = hlWho(m).tint;
  const tint = rawTint >= 1 ? rawTint : (HL.members.length % 6) + 1;
  const original = /^#[\da-f]{6}$/i.test(savedColor || '') ? savedColor.toLowerCase() :
    (typeof getComputedStyle === 'function' && typeof document !== 'undefined' && document.documentElement
      ? getComputedStyle(document.documentElement).getPropertyValue('--name-' + tint).trim()
      : '');
  const photo = hlAvatarField('hl-m-photo', { name: m.name, avatarPath: m.avatarPath === m.icon ? undefined : m.avatarPath, icon: m.icon, fixedColor: original });   /* the client's mark is not a picture to remove */
  const snapshot = pdlClone(m);
  const envLoaded = creating || (snapshot.env && typeof snapshot.env === 'object');
  const edit = {
    creating: creating, editId: editId,
    member: snapshot, adapter: snapshot.adapter, key: snapshot.key || '', apiKey: false,
    reading: null, submitting: false, closed: false, optionsLoaded: false, optionsError: '',
    envLoaded: !!envLoaded, envError: '', adapterChanged: '', detailPromise: null, rawFields: null,
    lastOptions: null, lastOptionsScope: '',
    clients: HLP.adapters || null, allKeys: null, keysReading: null,
    metaPromise: null, configDetail: null,
  };
  const originalPrompt = m.prompt || '';
  const popup = {
    title: creating ? tc('hl.members.addTitle', opts?.adapterTitle || m.adapter) : tc('hl.members.editTitle', m.name),
    ok: tc('hl.common.save'), form: 'hlMemberEdit', wide: true,
    text: creating ? tc('hl.members.addText') : tc('hl.members.editText'),
    body: '',
    fields: [
      { id: 'hl-m-name', label: tc('hl.common.name'), value: m.name, original: m.name, req: true },
      { id: 'hl-m-handle', label: tc('hl.common.handle'), value: m.handle, original: m.handle, req: true },
      photo,
      { id: 'hl-m-color', label: tc('hl.members.colorLabel'), value: original, original: original,
        control: { type: 'color', id: '@id', value: '@value', label: '@label', slots: 'name', input: 'hlMemberColor' } },
      { id: 'hl-m-persona', label: tc('hl.members.personaLabel'), value: originalPrompt, original: originalPrompt,
        area: true, rows: 5, help: tc('hl.members.personaHelp') }
    ],
    memberEdit: edit,
    on: function () { return hlMemberEditSave(popup); }
  };
  Object.defineProperty(popup, 'memberConfigForm', { get: function () { return edit.configDetail ? cfModel(edit.configDetail) : null; }, configurable: true });
  dialog(popup);
  const optionsPromise = hlMemberReadOptions(popup, snapshot.adapter, snapshot.key || '');
  edit.metaPromise = hlMemberEnsureMeta(popup);
  edit.detailPromise = creating ? null : hlMemberReadDetail(popup);
  return Promise.all([edit.metaPromise, optionsPromise, edit.detailPromise]);
}
async function hlMemberReadDetail(popup) {
  const edit = popup.memberEdit;
  try {
    const detail = await hlFetch('GET', webApiPath('/api/members/:id', { id: edit.member.id }));
    if (!hlMemberPopupAlive(popup)) return;
    if (detail && typeof detail === 'object' && detail.id) {
      if (detail.adapter && detail.adapter !== edit.member.adapter) {
        edit.adapterChanged = detail.adapter;
        edit.envLoaded = false;
        edit.envError = tc('hl.members.adapterChanged', detail.adapter);
        if (edit.adapter === edit.member.adapter && edit.rawFields) {
          const savedOptions = hlMemberBaseOptions(edit, edit.adapter, edit.key);
          edit.configDetail = hlMemberConfigDetail(edit, edit.rawFields, savedOptions, {});
        }
        hlMemberBuildFields(popup);
        hlMemberRenderPopup(popup);
        return;
      }
      /* Keep the dialog's opening snapshot for form fields so untouched controls never overwrite concurrent edits;
         hydrate only the on-demand owner env templates from GET /api/members/:id. */
      edit.member.env = detail.env && typeof detail.env === 'object' ? pdlClone(detail.env) : undefined;
      edit.envLoaded = true;
      edit.envError = '';
      if (edit.adapter === edit.member.adapter && edit.rawFields) {
        const savedOptions = hlMemberBaseOptions(edit, edit.adapter, edit.key);
        const savedEnv = edit.member.env || {};
        edit.configDetail = hlMemberConfigDetail(edit, edit.rawFields, savedOptions, savedEnv);
        hlMemberBuildFields(popup);
        hlMemberRenderPopup(popup);
      }
    } else if (!edit.member.envKeys?.length) {
      edit.envLoaded = true;
      edit.envError = '';
      if (edit.adapter === edit.member.adapter && edit.rawFields) {
        const savedOptions = hlMemberBaseOptions(edit, edit.adapter, edit.key);
        edit.configDetail = hlMemberConfigDetail(edit, edit.rawFields, savedOptions, edit.member.env || {});
        hlMemberBuildFields(popup);
        hlMemberRenderPopup(popup);
      }
    }
  } catch (error) {
    if (!hlMemberPopupAlive(popup)) return;
    if (!edit.envLoaded) {
      edit.envError = tc('hl.members.optionsFail', error.message);
      if (edit.adapter === edit.member.adapter && edit.rawFields) {
        const savedOptions = hlMemberBaseOptions(edit, edit.adapter, edit.key);
        edit.configDetail = hlMemberConfigDetail(edit, edit.rawFields, savedOptions, {});
        hlMemberBuildFields(popup);
        hlMemberRenderPopup(popup);
      }
    }
  }
}
A.hlMemberEdit = function (d) {
  const m = hlMember(d.id);
  if (!hlHasMemberSettings(m)) return;
  return hlMemberOpenForm(m, { creating: false });
};
INPUTS.hlMemberColor = function (e) {
  dlgFieldById(e.target.id).value = e.target.value;
  dlgFieldById('hl-m-photo').avatar.lead.fixedColor = e.target.value;
};
function hlLoadMemberCredentialsProvider() {
  const providers = PDL_PLUGINS.filter(function (pk) { return PDL_PLUGIN_FRAGS[pk]?.provides?.includes('memberCredentials'); });
  return Promise.allSettled(providers.map(function (pk) { return pdlPluginNeed(pk); }));
}
async function hlMemberCredentialsRead() {
  await hlLoadMemberCredentialsProvider();
  return ENGINE_PARTS.memberCredentials ? ENGINE_PARTS.memberCredentials.list().catch(function () { return []; }) : [];
}
async function hlMemberEnsureMeta(popup) {
  const edit = popup.memberEdit;
  try {
    if (!edit.clients) {
      edit.clients = HLP.adapters || await hlAdaptersRead();
      if (!hlMemberPopupAlive(popup)) return;
      if (!edit.optionsLoaded && edit.reading && !edit.lastOptions) {
        const capabilities = hlMemberCapabilities(edit, edit.adapter);
        const savedOptions = hlMemberBaseOptions(edit, edit.adapter, edit.key);
        const savedEnv = edit.adapter === edit.member.adapter ? edit.member.env : {};
        edit.configDetail = hlMemberConfigDetail(edit, hlMemberProvisionalOptions(capabilities, edit.key, savedOptions), savedOptions, savedEnv);
      }
      hlMemberBuildFields(popup);
      hlMemberRenderPopup(popup);
    }
    const capabilities = hlMemberCapabilities(edit, edit.adapter);
    const hasCredentials = !!(capabilities?.keys?.length || capabilities?.account || edit.key);
    if (hasCredentials && edit.allKeys === null) {
      edit.keysReading ??= hlMemberCredentialsRead();
      const allKeys = await edit.keysReading;
      if (!hlMemberPopupAlive(popup)) return;
      edit.allKeys = allKeys;
      hlMemberBuildFields(popup);
      hlMemberRenderPopup(popup);
    }
  } catch (error) {
    if (hlMemberPopupAlive(popup)) { popup.error = tc('hl.members.optionsFail', error.message); hlMemberRenderPopup(popup); }
  }
}
async function hlMemberReadOptions(popup, using, keyId, fresh) {
  const edit = popup.memberEdit, m = edit.member, request = {};
  const changedAdapter = using !== edit.adapter;
  const changedKey = keyId !== edit.key;
  const capabilities = hlMemberCapabilities(edit, using);
  const savedOptions = hlMemberBaseOptions(edit, using, keyId);
  const stateKey = 'member-edit:' + edit.editId + ':' + using;
  const state = typeof CF_STATES !== 'undefined' ? CF_STATES.get(stateKey) : null;
  const optionsScope = using + '\0' + keyId;
  if (changedAdapter || changedKey) {
    edit.lastOptions = null;
    edit.lastOptionsScope = '';
    edit.optionsLoaded = false;
  }
  if (!changedAdapter && changedKey && state) {
    delete state.draft.contextWindow;
    delete state.errors.contextWindow;
  }
  edit.adapter = using;
  edit.key = keyId;
  edit.reading = request;
  edit.optionsError = '';
  popup.error = '';

  const savedEnv = using === m.adapter ? m.env : {};

  const reusable = edit.lastOptionsScope === optionsScope ? edit.lastOptions : null;
  const pendingOptions = reusable
    ? reusable.map(function (f) { const { error, ...rest } = f; return rest; })
    : hlMemberProvisionalOptions(capabilities, keyId, savedOptions);

  edit.configDetail = hlMemberConfigDetail(edit, pendingOptions, savedOptions, savedEnv);
  hlMemberBuildFields(popup);
  hlMemberRenderPopup(popup);

  const query = new URLSearchParams();
  if (keyId) query.set('key', keyId);
  if (fresh) query.set('fresh', '1');
  const path = webApiPath('/api/adapters/:adapter/options', { adapter: using }, query);
  const result = await hlFetch('GET', path).then(
    function (options) { return { options: options }; },
    function (error) { return { error: error.message }; }
  );
  if (!hlMemberPopupAlive(popup) || edit.reading !== request) return;

  edit.reading = null;
  const caps = hlMemberCapabilities(edit, using);
  const finalSavedOptions = hlMemberBaseOptions(edit, using, keyId);
  const finalSavedEnv = using === edit.member.adapter ? edit.member.env : {};
  if (result.options) {
    edit.lastOptions = result.options;
    edit.lastOptionsScope = optionsScope;
    edit.optionsLoaded = true;
    edit.optionsError = '';
    edit.configDetail = hlMemberConfigDetail(edit, result.options, finalSavedOptions, finalSavedEnv);
  } else {
    edit.optionsError = tc('hl.members.optionsFail', result.error);
    const fallback = edit.lastOptionsScope === optionsScope && edit.lastOptions
      ? edit.lastOptions
      : hlMemberProvisionalOptions(caps, keyId, finalSavedOptions);
    if ((caps?.command || caps?.requiresCommand) && !fallback.some(function (f) { return f.key === 'command'; })) {
      fallback.unshift({
        key: 'command', label: tc('hl.members.commandLabel'), kind: 'string', default: caps.command || '',
        ...(caps?.requiresCommand ? { required: true } : {}),
      });
    }
    edit.configDetail = hlMemberConfigDetail(edit, fallback, finalSavedOptions, finalSavedEnv);
  }
  hlMemberBuildFields(popup);
  hlMemberRenderPopup(popup);
}
CHANGES.hlMemberClient = function (e) {
  const popup = S.dialog;
  const optionsPromise = hlMemberReadOptions(popup, e.target.value, '');
  popup.memberEdit.metaPromise = hlMemberEnsureMeta(popup);
  return Promise.all([popup.memberEdit.metaPromise, optionsPromise]);
};
CHANGES.hlMemberKey = function (e) { return hlMemberReadOptions(S.dialog, S.dialog.memberEdit.adapter, e.target.value); };
A.hlMemberRefresh = function () {
  const edit = S.dialog?.memberEdit;
  if (!edit || edit.reading) return;
  return hlMemberReadOptions(S.dialog, edit.adapter, edit.key, true);
};
