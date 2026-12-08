export default function (ui) {
  const models = {}, actions = {};
  const t = ui.t;
  const state = { topicId: '', items: null, dirty: true, seq: 0 };

  function load(topicId) {
    if (!topicId) return;
    if (state.topicId !== topicId) state.items = null;
    state.topicId = topicId;
    state.dirty = false;
    const seq = ++state.seq;
    ui.request('GET', '/api/topics/' + encodeURIComponent(topicId) + '/works').then(function (items) {
      if (seq !== state.seq || ui.topic()?.id !== topicId) return;
      state.items = items;
      ui.render();
    }, ui.fail);
  }

  function markDirty() {
    state.dirty = true;
    const id = ui.topic()?.id;
    if (id && ui.shown('overview')) load(id);
  }

  models.hlWorksOverview = function () {
    const current = ui.topic();
    const topic = current && ui.topicById(current.id);
    if (!topic) return {};
    if (state.topicId !== topic.id || (state.dirty && ui.shown('overview'))) {
      load(topic.id);
    }
    if (!state.items) return {};
    const searchKey = 'works-overview-' + topic.id;
    const query = ui.search.value(searchKey, { defaultScope: false }).q.trim().toLowerCase();
    const items = query ? state.items.filter(w => [w.title, w.path, w.url].some(value => value?.toLowerCase().includes(query))) : state.items;
    const archived = topic.archivedAt != null;
    const mapRow = function (w) {
      const sub = [w.sub, w.retention?.protected && ui.tc('hl.files.retained')].filter(Boolean).join(' · ');
      return { id: w.id, title: w.title, sub, canRemove: !w.from && !archived,
        canRetain: !!w.retention && !archived, retainLabel: ui.tc(w.retention?.retained ? 'hl.files.unretain' : 'hl.files.retain') };
    };
    function section(name, works) {
      const id = searchKey + '-' + name;
      return { id, title: t(name), count: works.length, rows: works.map(mapRow),
        foldKey: query ? id + '-results' : id, open: !!query && works.length > 0 };
    }
    const own = items.filter(w => !w.from);
    const shared = items.filter(w => w.from);
    const artifacts = rows => rows.filter(w => w.current).sort((a, b) => Number(b.pinned) - Number(a.pinned));
    return {
      query, hasItems: state.items.length > 0, noMatches: !!query && !items.length,
      search: { key: searchKey, scope: false, placeholder: t('search') },
      sections: [section('works', artifacts(own)), section('sharedWorks', artifacts(shared)),
        section('materials', own.filter(w => !w.current)), section('shared', shared.filter(w => !w.current))],
    };
  };

  actions.hlWorkOpen = function (d) {
    const item = Array.isArray(state.items) && state.items.find(function (w) { return w.id === d.id; });
    const o = item && item.open;
    if (!o || !o.url) return;
    if (o.frame) return ui.openWorkbench(o.url, item.title, o.frame);
    if (/^(https?:\/\/|\/p\/)/i.test(o.url)) return ui.openWebLink(o.url);
    return ui.go(o.url);
  };

  actions.hlWorkRemove = function (d) {
    const topicId = ui.topic()?.id;
    if (!topicId || !d.id) return;
    return ui.request('DELETE', '/api/topics/' + encodeURIComponent(topicId) + '/works/' + encodeURIComponent(d.id))
      .then(function () { load(topicId); }, ui.fail);
  };

  actions.hlWorkRetain = function (d) {
    const topicId = ui.topic()?.id;
    const item = state.topicId === topicId && state.items?.find((work) => work.id === d.id);
    if (!item?.retention) return;
    return ui.request('PUT', '/api/topics/' + encodeURIComponent(topicId) + '/files/retention',
      { resource: item.resource, on: !item.retention.retained }).catch(ui.fail);
  };

  return {
    models, actions,
    events: {
      'resource.changed': markDirty,
      'works.viewers': markDirty,
      'topic.updated': markDirty,
    },
    update() {
      const id = ui.topic()?.id || '';
      if (id && ui.shown('overview') && (state.topicId !== id || state.dirty)) load(id);
    },
  };
}
