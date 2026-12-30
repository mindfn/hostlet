export default function (ui) {
  const actions = {}, changes = {}, state = { tab: 'overview' };
  const t = ui.t;
  const kindKeys = [['topic', 'kindTopic'], ['message', 'kindMessage'], ['note', 'kindNote'], ['page', 'kindPage'], ['file', 'kindFile']];
  const edgeKeys = { parent: 'edgeParent', topic_ref: 'edgeTopicRef', thread: 'edgeThread', chat_link: 'edgeChatLink' };
  const tabKeys = [['overview', 'tabOverview'], ['search', 'tabSearch'], ['notes', 'tabNotes'], ['inspect', 'tabInspect']];
  const modeOf = () => state.mode ?? state.status?.modes[0]?.id;

  function view() {
    const m = state.status, f = state.found, e = m?.engine;
    const busy = !!state.busy || m?.sync.state === 'syncing';
    const counts = m?.counts, states = { syncing: t('syncSyncing'), ready: t('syncReady'), error: t('syncError') };
    const countsTotal = counts && (counts.topic + counts.message + counts.note + counts.page + counts.file);
    const countsText = counts && t('cntTotal', countsTotal, [
      t('cntTopic', counts.topic), t('cntMessage', counts.message), t('cntNote', counts.note),
      t('cntPage', counts.page), t('cntFile', counts.file),
    ].join(' · '));
    const hits = f?.hits.filter((x) => !ui.isMessageDeleted(x.id) && (!x.topicId || ui.topicRef(x.topicId))).map((x) => ({
      key: x.id, title: x.title || ui.line(x.text, 120), text: x.text,
      sub: [x.path, x.who === x.where.file ? '' : x.who, x.state === 'retired' ? t('retired') : '', ui.formatTime(x.createdAt), x.where.label].filter(Boolean).join(' · '),
      score: x.score == null ? '' : Math.round(x.score * 100) + '%',
      url: x.where.url === '#memory' ? '' : x.where.url,
    }));
    /* A note names its topic only by id: where it sits and whether it is archived come from the topics. */
    const notes = (state.notes || []).filter((x) => !x.topicId || ui.topicRef(x.topicId)).map((x) => {
      const path = x.topicId ? ui.topicPath(x.topicId) : [];
      const place = path.map((topic) => topic.title).join(' › ') || (x.topicId ? ui.topicTitle(x.topicId) : '');
      return {
        key: x.id, title: x.title || ui.line(x.text, 120), text: x.text, editable: path.at(-1)?.archivedAt == null,
        sub: [place || t('global'), x.who, 'v' + x.version, x.state === 'retired' ? t('retired') : '', ui.formatTime(x.updatedAt)].filter(Boolean).join(' · '),
      };
    });
    const engineRows = (e?.rows || []).map((row) => Object.assign({ key: 'row:' + row.label }, row));
    const degradedKeys = { broad: 'degradedBroad', busy: 'degradedBusy', connection: 'degradedConnection', author: 'degradedAuthor' };
    const byLabel = f && (f.degraded ? t('byDegraded', f.by, degradedKeys[f.degraded] ? t(degradedKeys[f.degraded]) : f.degraded) : f.by);
    const ins = state.inspectData;
    const inspectMetrics = ins ? [
      { key: 'm:docs', label: t('inspectDocs'), value: String(ins.documents) },
      { key: 'm:passages', label: t('inspectPassages'), value: String(ins.passages) },
      { key: 'm:entities', label: t('inspectEntityCount'), value: String(ins.entities) },
      { key: 'm:edges', label: t('inspectEdgeTotal'), value: String(ins.edges.total) },
      { key: 'm:size', label: t('inspectSize'), value: (ins.indexBytes / 1024).toFixed(0) + ' KB' },
    ] : null;
    const inspectEdges = ins ? Object.entries(ins.edges.byKind).map(([kind, value]) => ({
      key: 'e:' + kind, label: edgeKeys[kind] ? t(edgeKeys[kind]) : kind, value: String(value),
    })) : null;
    const iq = ins?.query;
    const inspectTrace = iq ? [
      { key: 't:tokens', label: t('inspectTokens'), value: iq.tokens.join(', ') || '—' },
      { key: 't:entities', label: t('inspectEntities'), value: iq.entities.map((ent) => `${ent.term} (${ent.documents})`).join(' · ') || '—' },
      { key: 't:seeds', label: t('inspectSeeds'), value: String(iq.seedIds.length) },
      ...(iq.broad ? [{ key: 't:broad', label: t('inspectBroad'), value: 'true' }] : []),
    ] : null;
    const inspectRows = iq ? [
      ...iq.edges.map((edge, i) => ({
        key: 'edge:' + i + ':' + edge.id,
        title: edge.id,
        sub: t('traceEdge', edgeKeys[edge.kind] ? t(edgeKeys[edge.kind]) : edge.kind) + ' · ' + edge.seedId + ' → ' + edge.target,
        score: Math.round(edge.score * 100) + '%',
      })),
      ...iq.bridges.map((b, i) => ({
        key: 'bridge:' + i + ':' + b.id,
        title: b.id,
        sub: t('traceBridge', b.term) + ' · ' + b.seedId + ' (' + b.documents + ')',
        score: Math.round(b.score * 100) + '%',
      })),
    ] : [];

    return {
      tab: state.tab,
      tabs: tabKeys.map(([v, key]) => ({ v, label: t(key) })),
      showOverview: state.tab === 'overview',
      showSearch: state.tab === 'search',
      showNotes: state.tab === 'notes',
      showInspect: state.tab === 'inspect',
      loaded: !!m,
      counts: countsText,
      sync: m ? states[m.sync.state] : t('loading'),
      syncTone: m?.sync.state === 'error' ? 'danger' : m?.sync.state === 'syncing' ? 'warn' : '',
      syncedAt: m && (ui.formatTime(m.sync.syncedAt) || '—'),
      rebuiltAt: m && (ui.formatTime(m.sync.rebuiltAt) || '—'),
      syncError: m?.sync.error,
      busy,
      engineTitle: m?.title,
      engineAbout: m?.about,
      engineState: e?.label,
      engineTone: e?.tone,
      engineRows: engineRows.length ? engineRows : null,
      mode: modeOf(),
      hasModes: (m?.modes.length || 0) > 1,
      modes: m?.modes.map((x) => ({ v: x.id, label: x.label, sub: x.about })) || [],
      search: {
        key: 'memory', inputId: 'hl-mem-q', placeholder: t('searchPlaceholder'), scope: false, defaultScope: false,
        types: [
          { id: 'kind', label: t('kindLabel'), icon: 'tag', multiple: true,
            values: kindKeys.map(([id, key]) => ({ id, label: t(key) })) },
          { id: 'since', label: t('sinceLabel'), icon: 'clock', date: true,
            values: [
              { id: 'today', label: t('labelSearch.today'), days: 0 },
              { id: 'yesterday', label: t('labelSearch.yesterday'), days: 1, untilDays: 1 },
              { id: 'week', label: t('labelSearch.week'), days: 6 },
              { id: 'month', label: t('labelSearch.month'), days: 29 },
            ] },
        ],
        enter: ui.key('search'), change: ui.key('search'),
      },
      searched: !!f,
      by: f && t(f.partial ? 'searchPartial' : 'searchStats', byLabel, f.total, hits.length),
      hits: hits || [],
      notes,
      inspectSearch: {
        key: 'fts-inspect', placeholder: t('inspectPlaceholder'), scope: false, defaultScope: false, types: [],
        enter: ui.key('inspect'), change: ui.key('inspect'),
      },
      inspectLoading: !!state.inspectLoading,
      inspectError: state.inspectError,
      inspectMetrics,
      inspectEdges,
      inspectTrace,
      inspectRows,
    };
  }

  let visible = false, inspectRead = 0;

  /* The engine's status and the notes, owned by the active memory plugin and released when it unloads. */
  const memoryList = ui.resource('memory', {
    key: () => 'status',
    read: () => ui.request('GET', '/api/memory').then((status) => [status]),
  });
  memoryList.hold('memory');
  memoryList.on((items) => {
      const value = items[0];
      if (!value) return;
      const oldMode = modeOf();
      state.status = value;
      if (value.sync.state === 'ready' && state.mode && !value.modes.some((entry) => entry.id === state.mode)) state.mode = undefined;
      if (ui.shown('memory')) ui.render('view');
      if (value.sync.state !== 'ready') return;
      const refresh = state.refresh || oldMode !== modeOf();
      state.refresh = false;
      if (refresh && state.submitted) void find(state.submitted).catch(ui.fail);
  });

  const noteList = ui.resource('notes', {
    read: () => ui.request('GET', ui.apiPath('/api/notes', null, { scope: 'all' })),
  });
  noteList.hold('memory');
  noteList.on((items) => {
    state.notes = items.slice().sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
    if (ui.shown('memory')) ui.render('view');
  });

  function readInspect(q) {
    const read = ++inspectRead;
    state.inspectLoading = true;
    state.inspectError = undefined;
    ui.render('view');
    return ui.request('GET', ui.apiPath('/api/memory/engines/fts-tree/inspect', null, q ? { q } : undefined)).then((data) => {
      if (read !== inspectRead) return;
      state.inspectData = data;
      state.inspectLoading = false;
      ui.render('view');
    }, (error) => {
      if (read !== inspectRead) return;
      state.inspectError = error.message;
      state.inspectLoading = false;
      ui.render('view');
    });
  }

  function find(q) {
    state.submitted = q;
    if (!q) { state.search = null; state.found = null; ui.render('view'); return Promise.resolve(); }
    const params = new URLSearchParams({ q });
    if (state.mode) params.set('mode', state.mode);
    const ls = ui.search.value('memory', { defaultScope: false }), conds = ls.conds || [];
    const kinds = conds.filter((c) => c.type === 'kind').map((c) => c.id);
    const since = conds.find((c) => c.type === 'since') || {};
    if (kinds.length) params.set('kinds', kinds.join(','));
    if (since.since) params.set('since', since.since);
    if (since.until) params.set('until', since.until);
    const request = state.search = ui.request('GET', ui.apiPath('/api/memory/search', null, params));
    return request.then((r) => {
      if (state.search === request) { state.found = r; ui.render('view'); }
    }, (error) => {
      if (state.search === request) throw error;
    });
  }

  actions.tab = ({ v }) => {
    if (!tabKeys.some(([id]) => id === v)) return;
    state.tab = v;
    ui.render('view');
    if (v === 'notes') return noteList.load().catch(ui.fail);
    if (v === 'inspect') {
      const q = (ui.search.value('fts-inspect', { defaultScope: false }).q || '').trim();
      return readInspect(q);
    }
  };

  actions.rebuild = () => {
    state.busy = true; ui.render('view');
    return ui.request('POST', '/api/memory/rebuild').then(() => {
      state.refresh = true;
      const followups = [];
      if (state.tab === 'inspect') {
        const q = (ui.search.value('fts-inspect', { defaultScope: false }).q || '').trim();
        followups.push(readInspect(q));
      }
      if (state.submitted) {
        state.refresh = false;
        followups.push(find(state.submitted));
      }
      return Promise.all(followups);
    }).catch(ui.fail).finally(() => { state.busy = false; ui.render('view'); });
  };

  changes.mode = (e) => {
    const id = e.target.value;
    state.mode = id === state.status?.modes[0]?.id ? undefined : id;
    if (state.submitted) return find(state.submitted).catch(ui.fail);
    ui.render('view');
  };

  actions.search = () => {
    if (state.busy || state.status?.sync.state !== 'ready') return;
    const ls = ui.search.value('memory', { defaultScope: false });
    state.q = (ls.q || '').trim();
    return find(state.q).catch(ui.fail);
  };

  actions.inspect = () => {
    const q = (ui.search.value('fts-inspect', { defaultScope: false }).q || '').trim();
    return readInspect(q);
  };

  actions.go = (d) => {
    if (ui.route().panelWide) ui.setPanelWide(false);
    return ui.go(d.url);
  };

  actions.note = (d = {}) => {
    const note = d.id && (state.notes || []).find((x) => x.id === d.id);
    const topic = ui.route().route === 'chat' && ui.topicById(ui.topic()?.id);
    const fields = [
      { id: 'hl-mem-title', label: t('noteTitle'), value: note?.title || '' },
      { id: 'hl-mem-note', label: t('noteContent'), value: note?.text || '', area: true, rows: 5, req: true },
      { id: 'hl-mem-tags', label: t('noteTags'), value: note?.tags.join(', ') || '', placeholder: t('noteTagsPh') },
    ];
    if (note) fields.push({ id: 'hl-mem-state', label: t('noteState'), value: note.state, options: [['active', t('noteActive')], ['retired', t('retired')]] });
    else if (topic && ui.hostsWork(topic)) fields.push({ id: 'hl-mem-scope', label: t('noteScope'), value: '', options: [['', t('global')], [topic.id, topic.title]] });
    ui.dialog({
      title: note ? t('noteEdit') : t('noteNew'), ok: note ? t('save') : t('noteSaveNew'), fields,
      on() {
        const text = ui.val('hl-mem-note');
        if (!text) return false;
        const body = { text, title: ui.val('hl-mem-title'), tags: ui.val('hl-mem-tags').split(/[，,]/).map((s) => s.trim()).filter(Boolean) };
        if (note) { body.state = ui.val('hl-mem-state'); body.baseVersion = note.version; }
        else if (ui.val('hl-mem-scope')) body.topicId = ui.val('hl-mem-scope');
        const path = note ? ui.apiPath('/api/notes/:id', { id: note.id }) : '/api/notes';
        return ui.request(note ? 'PATCH' : 'POST', path, body).then((r) => {
          if (r.conflict) {
            throw new Error(t('noteConflict', r.note.version));   /* the stored note is pushed */
          }
        });
      },
    });
  };

  actions.forget = (d) => {
    ui.dialog({
      title: t('noteDeleteTitle'), text: t('noteDeleteText'), ok: t('delete'), danger: true,
      on: () => ui.request('DELETE', ui.apiPath('/api/notes/:id', { id: d.id })),
    });
  };

  return {
    models: { view }, actions, changes,
    dispose() {
      ui.search.clear('fts-inspect');
    },
    update() {
      const shown = ui.shown('memory');
      if (shown && !visible) {
        void memoryList.load().catch(ui.fail);
        if (state.tab === 'notes') void noteList.load().catch(ui.fail);
      }
      visible = shown;
    },
  };
}
