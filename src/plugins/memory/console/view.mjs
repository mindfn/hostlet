export default function (ui) {
  const models = {}, actions = {}, inputs = {}, changes = {}, state = {};
  const t = ui.t;
  const kindKeys = [['topic', 'kindTopic'], ['message', 'kindMessage'], ['note', 'kindNote'], ['page', 'kindPage'], ['file', 'kindFile']];
  const modeOf = () => state.mode ?? state.status?.modes[0]?.id;
  const settingsShown = (toggle) => toggle && !toggle.on && !toggle.busy;
  let dismissEngineDialog;
  function engineDialog(spec) {
    dismissEngineDialog?.();
    dismissEngineDialog = ui.dialog(spec);
  }

  function bookmarkNotice(status) {
    if (!status || ui.route().route !== 'memory' || !location.search) return;
    const key = [...new URLSearchParams(location.search).keys()].find((name) => /^memory-[a-z0-9][a-z0-9_-]*$/.test(name));
    if (!key) return;
    const id = key.slice('memory-'.length);
    if (id === status.engineId) return;
    const candidate = status.engines.find((engine) => engine.id === id);
    return candidate ? t('bookmarkSelect', candidate.title) : t('bookmarkUnavailable', id);
  }

  /* 记忆：语料和笔记共用；引擎自己描述状态、详情和操作。 */
  models.hlMemory = function () {
    const m = state.status, f = state.found, e = m?.engine, selected = m?.engines.find(function (x) { return x.id === m.engineId; });
    const unavailable = m?.unavailableEngineId;
    const busy = !!state.busy || m?.sync.state === 'syncing';
    const buttons = (group) => (e?.[group] || []).map(function (a, i) {
      return { type: 'button', label: a.label, icon: a.icon, iconOnly: !!a.icon, danger: a.danger, disabled: busy,
        act: ui.key('hlMemoryAct'), args: { engine: m.engineId, group: group, i: i } };
    });
    const toggle = e?.toggle, canConfigure = !!(settingsShown(toggle) && e.configure);
    const toggleControls = toggle && [
      { type: 'switch', label: toggle.label, value: toggle.on, disabled: busy || toggle.busy,
        act: ui.key('hlMemoryToggle'), args: { engine: m.engineId } },
      ...(canConfigure ? [{ type: 'button', label: e.configure.label, icon: 'gear', iconOnly: true, disabled: busy,
        act: ui.key('hlMemoryConfigure'), args: { engine: m.engineId } }] : []),
      ...(settingsShown(toggle) ? buttons('whenDisabled') : []),
    ];
    const counts = m?.counts, states = { syncing: t('syncSyncing'), ready: t('syncReady'), error: t('syncError') };
    const countsText = counts && [
      t('cntTopic', counts.topic), t('cntMessage', counts.message), t('cntNote', counts.note),
      t('cntPage', counts.page), t('cntFile', counts.file)
    ].join(' · ');
    const hits = f?.hits.filter(function (x) { return !ui.isMessageDeleted(x.id) && (!x.topicId || ui.topicRef(x.topicId)); }).map(function (x) {
      return { key: x.id, title: x.title || ui.line(x.text, 120), text: x.text,
        sub: [x.path, x.who === x.where.file ? '' : x.who, ui.formatTime(x.createdAt), x.where.label].filter(Boolean).join(' · '),
        score: x.score == null ? '' : Math.round(x.score * 100) + '%',
        url: x.where.url === '#memory' ? '' : x.where.url, file: x.where.file || '' };
    });
    const notes = m?.notes.filter(function (x) { return !x.topicId || ui.topicRef(x.topicId); }).map(function (x) {
      return { key: x.id, title: x.title || ui.line(x.text, 120), text: x.text, editable: !x.archived,
        sub: [x.path || t('global'), x.who, 'v' + x.version, x.state === 'retired' ? t('retired') : '', ui.formatTime(x.updatedAt)].filter(Boolean).join(' · ') };
    });
    const engines = (unavailable ? [['', t('unavailable', unavailable)]] : []).concat(m?.engines.map(function (x) { return [x.id, x.title]; }) || []);
    const engineGroup = ui.config.group('plugin:memory'), engineField = ui.config.field('plugin:memory', 'engine');
    const engineForm = m?.engines.length > 1 && engineField ? ui.config.model(Object.assign({}, engineGroup, {
      stateKey: 'plugin:memory:engine',
      fields: [Object.assign({}, engineField, { kind: 'select', readonly: busy, options: engines.map(function (one) { return { value: one[0], label: one[1] }; }) })],
    })) : null;
    const engineRows = [
      ...(toggle ? [{ key: 'toggle', label: toggle.label, ctls: toggleControls }] : []),
      ...(e?.rows || []).map(function (row) { return Object.assign({ key: 'row:' + row.label }, row); }),
    ];
    const syncedAt = m && (ui.formatTime(m.sync.syncedAt) || '—');
    const rebuiltAt = m && (ui.formatTime(m.sync.rebuiltAt) || '—');
    return {
      loaded: !!m, engineId: unavailable ? '' : selected?.id || '', activeEngine: m?.engineId,
      chooseEngine: m?.engines.length > 1, singleEngine: m?.engines.length === 1, engineForm: engineForm,
      saveFallback: unavailable && m?.engines.length === 1, bookmarkNotice: bookmarkNotice(m), enginePanel: m?.panel,
      engines: engines,
      counts: countsText, sync: m ? states[m.sync.state] : t('loading'), syncTone: m?.sync.state === 'error' ? 'danger' : m?.sync.state === 'syncing' ? 'warn' : '',
      fallback: unavailable && t('fallback', unavailable, selected.title),
      syncedAt: syncedAt, rebuiltAt: rebuiltAt,
      syncError: m?.sync.error, busy: busy,
      engineTitle: selected?.title, engineAbout: selected?.about, manageUrl: selected?.manageUrl, state: e?.label, tone: e?.tone,
      engineRows: engineRows.length ? engineRows : null, actions: buttons('actions'),
      error: e?.error, log: e?.log?.join('\n'), logCount: e?.log?.length, logLast: e?.log?.at(-1), logKey: 'memory-log-' + m?.engineId,
      mode: modeOf(), hasModes: m?.modes.length > 1,
      modes: m?.modes.map(function (x) { return { v: x.id, label: x.label, sub: x.about }; }) || [],
      search: {
        key: 'memory', inputId: 'hl-mem-q', placeholder: t('s12'), scope: false, defaultScope: false,
        types: [
          { id: 'kind', label: t('s24'), icon: 'tag', multiple: true,
            values: kindKeys.map(function ([id, key]) { return { id: id, label: t(key) }; }) },
          { id: 'since', label: t('s15'), icon: 'clock', date: true,
            values: [
              { id: 'today', label: t('labelSearch.today'), days: 0 },
              { id: 'yesterday', label: t('labelSearch.yesterday'), days: 1, untilDays: 1 },
              { id: 'week', label: t('labelSearch.week'), days: 6 },
              { id: 'month', label: t('labelSearch.month'), days: 29 },
            ] },
        ],
        enter: ui.key('hlMemorySearch'), change: ui.key('hlMemorySearch'),
      },
      q: state.q || '', searched: !!f, by: f && t(f.partial ? 'searchPartial' : 'searchStats', f.by, f.total, hits.length), hits: hits || [], notes: notes || []
    };
  };

  function hlMemoryIndex(method, path, body) {
    state.busy = true; ui.render();
    return ui.request(method, path, body).then(function () {
      state.refresh = true;
      return readMemory();
    }).catch(ui.fail).finally(function () { state.busy = false; ui.render(); });
  }
  actions.hlMemorySaveEngine = function (d) { return hlMemoryIndex('POST', '/api/memory/engine', { id: d.engine }); };
  actions.hlMemoryRebuild = function (d) { return hlMemoryIndex('POST', '/api/memory/rebuild', { engineId: d.engine }); };
  actions.hlMemoryManage = function () {
    const m = state.status, a = m?.engines.find(function (x) { return x.id === m.engineId; });
    if (a?.manageUrl) window.open(a.manageUrl, '_blank', 'noopener');
  };
  function runEngineAction(action) {
    if (action.ask?.length) return ui.config.runAction(action, readMemory, engineDialog);
    const call = action.call;
    const run = () => ui.request(call.method, call.path, call.body).then(readMemory);
    if (action.danger) return engineDialog({ title: t('confirmSuffix', action.label), ok: action.label, danger: true, on: run });
    return run().catch(ui.fail);
  }
  actions.hlMemoryAct = function (d) {
    const m = state.status;
    if (m?.engineId !== d.engine || (d.group === 'whenDisabled' && !settingsShown(m.engine?.toggle))) return;
    const action = m.engine?.[d.group]?.[+d.i];
    if (action) return runEngineAction(action);
  };
  actions.hlMemoryToggle = function (d) {
    const m = state.status, toggle = m?.engineId === d.engine && m.engine?.toggle;
    if (!toggle || toggle.busy) return;
    const action = toggle.on ? toggle.disable : toggle.enable;
    return action === 'configure' ? actions.hlMemoryConfigure(d) : runEngineAction(action);
  };
  actions.hlMemoryConfigure = function (d) {
    const m = state.status;
    if (m?.engineId !== d.engine || !settingsShown(m.engine?.toggle) || !m.engine.configure) return;
    const configure = m.engine.configure;
    return ui.request('GET', configure.previewPath).then(function (preview) {
      if (!ui.shown('memory') || state.status.engineId !== d.engine || !settingsShown(state.status.engine?.toggle)) return;
      const env = preview.environment;
      const tools = [env.uv ? 'uv' : '', env.python3 ? 'python3' : ''].filter(Boolean).join(ui.lang() === 'en' ? ', ' : '、');
      const selected = preview.models.find(function (option) { return option.current; });
      const items = preview.models.map(function (option) {
        return { v: option.id, title: option.id + (option.recommended ? t('recommended') : '') + (option.current ? t('current') : ''),
          sub: [option.about, t('modelSpec', option.sizeGB, option.dimensions, option.contextTokens),
            t('modelReq', option.memoryGB, option.diskGB), option.hint].join(' · ') };
      });
      items.push({ v: 'custom', title: t('customModel'), sub: preview.customHint });
      const environment = [
        ({ darwin: 'macOS', win32: 'Windows', linux: 'Linux' })[env.os] || env.os, env.arch,
        t('envRam', env.memoryGB), t('envDisk', env.diskGB), tools || t('needPython'),
      ].join(' · ');
      ui.config.modelInstallDialog(engineDialog, { id: 'hl-mem-model', title: configure.title || configure.label,
        ok: configure.submitLabel || t('save'), environment, items, selected: selected?.id || 'custom',
        custom: { id: 'hl-mem-custom-model', value: selected ? '' : preview.model, placeholder: t('customPlaceholder') },
        missing: t('errModelId'), install: chosen => ui.request('POST', configure.applyPath, { model: chosen, install: true }).then(readMemory)
      });
    }).catch(ui.fail);
  };
  function hlMemoryFind(q) {
    state.submitted = q;
    if (!q) { state.search = null; state.found = null; ui.render(); return Promise.resolve(); }
    const params = new URLSearchParams({ q: q });
    if (state.mode) params.set('mode', state.mode);
    const ls = ui.search.value('memory', { defaultScope: false }), conds = ls.conds || [];
    const kinds = conds.filter(function (c) { return c.type === 'kind'; }).map(function (c) { return c.id; });
    const since = conds.find(function (c) { return c.type === 'since'; }) || {};
    if (kinds.length) params.set('kinds', kinds.join(','));
    if (since.since) params.set('since', since.since);
    if (since.until) params.set('until', since.until);
    const request = state.search = ui.request('GET', '/api/memory/search?' + params);
    return request.then(function (r) {
      if (state.search === request) { state.found = r; ui.render(); }
    }, function (error) {
      if (state.search === request) throw error;
    });
  }
  changes.hlMemoryMode = function (e) {
    const id = e.target.value;
    state.mode = id === state.status.modes[0]?.id ? undefined : id;
    if (state.submitted) return hlMemoryFind(state.submitted).catch(ui.fail);
    ui.render();
  };
  actions.hlMemorySearch = function () {
    if (state.busy || state.status?.sync.state !== 'ready') return;
    const ls = ui.search.value('memory', { defaultScope: false });
    state.q = (ls.q || '').trim();
    return hlMemoryFind(state.q).catch(ui.fail);
  };
  actions.hlMemoryGo = function (d) {
    if (ui.route().panelWide) ui.setPanelWide(false);
    return ui.go(d.url, d.file ? function () { ui.openFile('0:' + d.file); } : undefined);
  };
  actions.hlMemoryNote = function (d = {}) {
    const note = d.id && state.status?.notes.find(function (x) { return x.id === d.id; });
    const topic = ui.route().route === 'chat' && ui.topicById(ui.topic()?.id);
    const fields = [
      { id: 'hl-mem-title', label: t('noteTitle'), value: note?.title || '' },
      { id: 'hl-mem-note', label: t('noteContent'), value: note?.text || '', area: true, rows: 5, req: true },
      { id: 'hl-mem-tags', label: t('noteTags'), value: note?.tags.join(', ') || '', placeholder: t('noteTagsPh') }
    ];
    if (note) fields.push({ id: 'hl-mem-state', label: t('noteState'), value: note.state, options: [['active', t('noteActive')], ['retired', t('retired')]] });
    else if (topic && topic.archivedAt == null) fields.push({ id: 'hl-mem-scope', label: t('noteScope'), value: '', options: [['', t('global')], [topic.id, topic.title]] });
    ui.dialog({ title: note ? t('noteEdit') : t('noteNew'), ok: note ? t('save') : t('noteSaveNew'), fields: fields, on: function () {
      const text = ui.val('hl-mem-note');
      if (!text) return false;
      const body = { text: text, title: ui.val('hl-mem-title'), tags: ui.val('hl-mem-tags').split(/[，,]/).map(function (s) { return s.trim(); }).filter(Boolean) };
      if (note) { body.state = ui.val('hl-mem-state'); body.baseVersion = note.version; }
      else if (ui.val('hl-mem-scope')) body.topicId = ui.val('hl-mem-scope');
      return ui.request(note ? 'PATCH' : 'POST', '/api/memory/notes' + (note ? '/' + encodeURIComponent(note.id) : ''), body).then(function (r) {
        return readMemory().then(function () {
          if (r.conflict) throw new Error(t('noteConflict', r.note.version));
        });
      });
    } });
  };
  actions.hlMemoryForget = function (d) {
    ui.dialog({ title: t('noteDeleteTitle'), text: t('noteDeleteText'), ok: t('delete'), danger: true, on: function () {
      return ui.request('DELETE', '/api/memory/notes/' + encodeURIComponent(d.id)).then(function () { return readMemory(); });
    } });
  };

  let visible = false, statusRead = 0;
  function readMemory() {
    const read = ++statusRead;
    return ui.request('GET', '/api/memory').then(function (value) {
      if (read !== statusRead) return;
      const previous = state.status, oldMode = modeOf();
      state.status = value;
      if (previous?.engineId !== value.engineId || value.sync.state === 'error') {
        dismissEngineDialog?.();
        dismissEngineDialog = undefined;
      }
      if (value.sync.state === 'ready' && state.mode && !value.modes.some((entry) => entry.id === state.mode)) state.mode = undefined;
      ui.render();
      if (value.sync.state !== 'ready') return;
      const refresh = state.refresh || previous?.engineId !== value.engineId || oldMode !== modeOf()
        || previous?.sync.syncedAt !== value.sync.syncedAt;
      state.refresh = false;
      if (refresh && state.submitted) return hlMemoryFind(state.submitted);
    });
  }
  function changed(event) {
    if (event?.indexed) state.refresh = true;
    if (ui.shown('memory')) return readMemory().catch(ui.fail);
  }
  return {
    models, actions, inputs, changes,
    events: { 'memory.changed': changed },
    update() {
      const shown = ui.shown('memory');
      if (shown && !visible) changed();
      visible = shown;
    }
  };
}
