/* dashboard-view.mjs */
const dashboardView = (() => {
return function (ui) {
  const activeTopic = () => ui.shown('ops.topic') ? (ui.route().topicId || '') : '';
  const selectedTab = { global: 'usage', topic: 'usage' };

  return {
    models: {
      dashboard() {
        const global = ui.shown('ops');
        const topicId = activeTopic();
        if (!global && !topicId) return null;
        const tab = selectedTab[global ? 'global' : 'topic'];
        return {
          topicId, tab, key: topicId || 'global',
          panels: { [tab]: true },
        };
      },
    },
    actions: {
      tab({ v }) {
        selectedTab[ui.shown('ops') ? 'global' : 'topic'] = v;
        ui.render('dashboard');
      },
    },
  };
}

})();
/* end dashboard-view.mjs */

/* usage-view.mjs */
const usageView = (() => {
return function (ui) {
  const globalSearch = ui.key('filters'), topicSearch = ui.key('topicFilters');
  const drillDimensions = ['client', 'model', 'member', 'topic'];
  const dimensions = [...drillDimensions, 'day'];
  const params = { client: 'client', model: 'model', member: 'memberId', topic: 'topicId', day: 'day' };
  const icons = { client: 'terminal', model: 'robot', member: 'users', topic: 'hash', day: 'clock' };
  const relativeTopic = ({ type, id }) => type === 'topic' && (id === 'topic' || id === 'subtree');
  const periods = ['today', 'last7', 'last30', 'custom'];
  const fields = ['inputTokens', 'outputTokens', 'cachedReadTokens', 'cachedWriteTokens', 'cacheHitRate'];
  const chartLimit = 7;
  const dashboard = () => (ui.shown('ops') || ui.shown('ops.topic')) ? ui.vm('plugin:ops/dashboard') : null;
  const searchKey = context => context?.topicId ? topicSearch : globalSearch;
  const state = key => ui.search.value(key, { defaultScope: false });
  let groupBy = 'client', period = 'last7', range = { period }, draft = { from: '', to: '' };
  let active, result, error = '', loading = true, request = 0, lastQuery = '', filterTopic = '';

  const label = (dimension, option) => option.label || (dimension === 'member'
    ? ui.identity(option.id)?.name || ui.t('deletedMember') : ui.t(dimension === 'client' ? 'unknownClient' : 'unknownModel'));
  const validDates = () => Boolean(draft.from && draft.to && draft.from <= draft.to);
  /* Usage is read when the page opens, when a filter changes, or on an explicit reload; host activity never redraws it. */
  function read(force = false) {
    if (!active) return;
    const query = new URLSearchParams({ groupBy, ...range });
    for (const cond of state(searchKey(active)).conds) {
      if (relativeTopic(cond)) {
        query.set('scopeTopicId', active.topicId);
        query.set('scope', cond.id);
      } else query.set(params[cond.type], cond.id);
    }
    const queryString = query.toString();
    if (!force && queryString === lastQuery) { ui.render('summary'); return; }
    lastQuery = queryString;
    const reading = ++request;
    loading = true;
    error = '';
    ui.render('summary');
    void ui.request('GET', ui.apiPath('/api/ops/usage', null, query)).then(data => {
      if (reading !== request || ui.signal.aborted) return;
      result = data;
    }, failure => {
      if (reading !== request || ui.signal.aborted) return;
      error = failure.message;
    }).finally(() => {
      if (reading !== request || ui.signal.aborted) return;
      loading = false;
      ui.render('summary');
    });
  }

  return {
    update() {
      const context = dashboard();
      if (context?.topicId && context.topicId !== filterTopic) {
        filterTopic = context.topicId;
        const relative = state(topicSearch).conds.find(relativeTopic);
        ui.search.clear(topicSearch);
        if (relative) state(topicSearch).conds.push(relative);
      }
      const next = context?.tab === 'usage' ? context : null;
      if (next?.key === active?.key) return;
      const opened = !active;
      active = next;
      if (!active) { request++; return; }
      if (opened) result = undefined;
      /* Another topic asking for the same report keeps the one on screen, or the read already under way. */
      read(opened || Boolean(error));
    },
    changes: {
      group(event) {
        groupBy = event.target.value;
        read();
      },
      period(event) {
        period = event.target.value;
        if (period === 'custom') {
          const selected = result?.range;
          draft = { from: selected?.from ?? '', to: selected?.to ?? '' };
          ui.render('summary');
          return;
        }
        range = { period };
        read();
      },
      from(event) { draft.from = event.target.value; ui.render('summary'); },
      to(event) { draft.to = event.target.value; ui.render('summary'); },
    },
    actions: {
      reload() { read(true); },
      filters() { read(); },
      apply() {
        if (!validDates()) return;
        range = { ...draft };
        read();
      },
      drill({ dimension, id }) {
        const next = drillDimensions[drillDimensions.indexOf(dimension) + 1];
        if (dimension !== 'day' && next) groupBy = next;
        ui.search.pick({ key: searchKey(active), type: dimension, id });
      },
      back({ level }) {
        groupBy = drillDimensions[level + 1];
        const filters = state(searchKey(active));
        filters.conds = filters.conds.filter(({ type }) => type === 'day' || drillDimensions.indexOf(type) <= level);
        read();
      },
    },
    models: {
      summary() {
        const context = dashboard(), key = searchKey(context);
        const current = context?.key === active?.key;
        const data = current ? result : undefined;
        const busy = loading || !current, failure = current ? error : '';
        const { conds, q } = state(key);
        const term = q.trim().toLocaleLowerCase();
        const relativeTopics = context?.topicId ? [
          { id: 'topic', label: ui.t('currentTopic') }, { id: 'subtree', label: ui.t('currentSubtree') },
        ] : [];
        const options = data?.choices ?? {};
        const optionFor = (dimension, id) => {
          const found = options[dimension]?.find(option => option.id === id);
          if (found) return found;
          if (dimension === 'topic') return relativeTopics.find(option => option.id === id) ?? { id, label: ui.topicById(id)?.title ?? id };
          return { id, label: dimension === 'member' ? '' : id };
        };
        const opts = values => values.map(value => ({ v: value, label: ui.t(value) }));
        const choices = dimensions.map(dimension => {
          const type = { id: dimension, label: ui.t(dimension), icon: icons[dimension] };
          const selected = conds.find(cond => cond.type === dimension);
          if (dimension === 'topic') {
            const values = options.topic ?? [];
            const missing = selected && !relativeTopic(selected) && !values.some(option => option.id === selected.id);
            return { ...type, picker: 'hlTopicPicker', shortcuts: relativeTopics,
              values: missing ? [optionFor(dimension, selected.id), ...values] : values };
          }
          const choice = option => ({ id: option.id, label: label(dimension, option),
            ...(dimension === 'member' && { who: option.id }),
          });
          const values = (options[dimension] ?? []).map(choice)
            .filter(option => option.id === selected?.id || option.label.toLocaleLowerCase().includes(term));
          if (selected && !values.some(value => value.id === selected.id)) values.unshift(choice(optionFor(dimension, selected.id)));
          return { ...type, values };
        });
        const path = [{ label: ui.t('all'), act: ui.key('back'), args: { level: -1 } }];
        drillDimensions.forEach((dimension, level) => {
          const selected = conds.find(cond => cond.type === dimension);
          if (selected) path.push({ label: label(dimension, optionFor(dimension, selected.id)), act: ui.key('back'), args: { level } });
        });
        const selected = data?.range;
        const rangeLabel = selected ? ui.t('range', selected.from, selected.to, selected.timeZone) : '';
        const rows = busy || failure ? [] : data?.groups ?? [];
        const format = new Intl.NumberFormat(ui.lang());
        const percentage = new Intl.NumberFormat(ui.lang(), { style: 'percent', maximumFractionDigits: 2 });
        const cellText = value => value == null ? '—' : format.format(value);
        const row = (data, name, open) => ({
          label: name, open,
          cells: [{ text: cellText(data.turns) }, { text: cellText(data.coverage.any) }, ...fields.map(field => ({
            text: field === 'cacheHitRate' && data[field] != null ? percentage.format(data[field]) : cellText(data[field]),
            tip: ui.t('reported', format.format(data.coverage[field]), format.format(data.turns)),
          }))],
        });
        const table = rows.length ? {
          label: ui.t('title'),
          columns: [{ label: ui.t(groupBy) }, ...['attempts', 'reportedAny', ...fields].map(field => ({ label: ui.t(field), numeric: true }))],
          rows: [
            row(data.total, ui.t('total')),
            ...rows.map(data => row(data, label(groupBy, data), {
              act: ui.key('drill'), args: { dimension: groupBy, id: data.id },
            })),
          ],
        } : null;
        const withInput = rows.filter(data => data.inputTokens != null);
        const bars = withInput.sort((a, b) => b.inputTokens - a.inputTokens).slice(0, chartLimit);
        if (groupBy === 'day') bars.sort((a, b) => a.id.localeCompare(b.id));
        const chartLabel = withInput.length > chartLimit ? ui.t('chartTop', chartLimit) : ui.t('chart');
        const chart = bars.length ? { label: chartLabel, items: bars.map(data => {
          const name = label(groupBy, data);
          return {
            label: groupBy === 'day' ? name.slice(5) : name,
            value: data.inputTokens, tip: ui.t('inputTip', name, cellText(data.inputTokens)),
          };
        }) } : null;
        return {
          groupBy, period, periods: opts(periods), dimensions: opts(dimensions), custom: period === 'custom', ...draft,
          cannotApply: !validDates(), invalid: period === 'custom' && Boolean(draft.from && draft.to && draft.from > draft.to),
          search: { key, scope: false, defaultScope: false, types: choices, change: ui.key('filters'), placeholder: ui.t('search') },
          path, filteredPath: path.length > 1, rangeLabel, loading: busy, error: failure,
          empty: Boolean(data && !busy && !failure && !rows.length),
          table, chart, chartLabel,
        };
      },
    },
    dispose() { ui.search.clear(globalSearch); ui.search.clear(topicSearch); },
  };
}

})();
/* end usage-view.mjs */

/* metrics-view.mjs */
const metricsView = (() => {
const windows = ['100', '1000', '1h', '2d'];
const kinds = ['http', 'topic', 'page', 'container', 'frame'];

async function getMetrics(url, signal) {
  const res = await fetch(url, { signal });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  return res.json();
}

function capture(ui) {
  let queue = [], lost = 0, sending = false, recording = true;
  let timer, frameObserver;
  function schedule() {
    if (!timer && !sending && !ui.signal.aborted) timer = setTimeout(upload, queue.length >= 256 ? 0 : 1000);
  }
  function add(kind, key, at, ms, redrawn) {
    if (queue.length < 2048) queue.push({ kind, key, at, ms, redrawn });
    else lost++;
    schedule();
  }
  async function upload() {
    timer = undefined;
    if (sending || !queue.length || ui.signal.aborted) return;
    sending = true;
    const samples = queue.splice(0, 256), dropped = lost;
    lost = 0;
    try {
      const res = await fetch('/api/ops/metrics', { method: 'POST', signal: ui.signal,
        headers: { 'content-type': 'application/json' }, body: JSON.stringify({ samples, dropped }) });
      if (!res.ok) throw new Error('HTTP ' + res.status);
    } catch (error) {
      if (!ui.signal.aborted) { lost += dropped + samples.length; console.warn('metrics upload', error); }
    } finally {
      sending = false;
      if (queue.length) schedule();
    }
  }
  const measure = kind => (attrs, run) => {
    const start = performance.now();
    try { return run(); } finally {
      const key = kind === 'page' ? attrs.route : attrs.route + ' / ' + attrs.container;
      add(kind, key || 'home', Date.now(), performance.now() - start, kind === 'container' || attrs.redrawn);
    }
  };
  const releaseMeasurements = ui.registerMeasurements({
    'pdl.render': measure('page'),
    'pdl.container': measure('container'),
    'topic.open'(attrs, run) {
      const started = performance.now() - (attrs.inputWaitMs ?? 0);
      return run().then(value => {
        if (recording && !attrs.initial && attrs.paint === 'frame') {
          const end = performance.now();
          add('topic', 'topic.open', performance.timeOrigin + end, end - started, false);
        }
        return value;
      });
    },
  });
  const types = globalThis.PerformanceObserver?.supportedEntryTypes ?? [];
  const frameType = ['long-animation-frame', 'longtask'].find(type => types.includes(type));
  if (frameType) {
    frameObserver = new PerformanceObserver(list => {
      for (const e of list.getEntries()) add('frame', e.entryType, performance.timeOrigin + e.startTime + e.duration, e.duration, false);
    });
    frameObserver.observe({ type: frameType });
  }
  return () => { recording = false; releaseMeasurements(); clearTimeout(timer); frameObserver?.disconnect(); queue = []; };
}

return function (ui, collection) {
  const t = ui.t;
  let dispose, active = false, kind = 'http', window = '100', data, failure = '', request = 0, selected = '', presentation;
  function applyCapture() {
    const on = Boolean(collection?.current.metrics);
    if (on && !dispose) dispose = capture(ui);
    if (!on && dispose) { dispose(); dispose = undefined; }
  }
  const unsubscribe = collection?.subscribe(applyCapture) ?? (() => {});
  applyCapture();
  const shown = () => (ui.shown('ops') || ui.shown('ops.topic')) && ui.vm('plugin:ops/dashboard')?.tab === 'performance';
  async function read() {
    const revision = ++request;
    data = presentation = undefined; failure = ''; selected = '';
    ui.render('recent');
    try {
      const result = await getMetrics(ui.apiPath('/api/ops/metrics', null, { kind, window }), ui.signal);
      if (revision === request && !ui.signal.aborted) data = result;
    } catch (error) {
      if (revision === request && !ui.signal.aborted) failure = error.message;
    } finally { if (revision === request && !ui.signal.aborted) ui.render('recent'); }
  }

  function model() {
    const lang = ui.lang(), canInspect = ui.hasAction('plugin:ops/traceInspect');
    if (presentation && presentation.data === data && presentation.selected === selected &&
      presentation.lang === lang && presentation.canInspect === canInspect) return presentation.vm;
    const options = values => values.map(v => ({ v, label: t('metrics.' + v) }));
    const vm = { kind, window, kinds: options(kinds), windows: options(windows), loading: !data && !failure, failure };
    if (!active || !data) return vm;
    const fmt = new Intl.NumberFormat(lang, { maximumFractionDigits: 2 });
    const ms = value => fmt.format(value) + ' ms';
    const clock = new Intl.DateTimeFormat(lang, { month: 'numeric', day: 'numeric', hour: '2-digit',
      minute: '2-digit', second: '2-digit', fractionalSecondDigits: 3, hourCycle: 'h23' });
    const interval = (a, b) => clock.formatRange(a, b);
    const draws = kind === 'page' || kind === 'container';
    const columns = [kind + 'Column', 'n', ...(draws ? ['draws'] : []), 'P95', 'P99', 'reference', 'coverage'];
    const name = g => kind === 'topic' && g.key === 'topic.open' ? t('metrics.topicOpen')
      : kind === 'http' ? g.key + ' · ' + t('metrics.' + g.workload) : g.key;
    const groupId = g => g.key + '|' + g.workload;
    const pick = data.groups.find(g => groupId(g) === selected) ?? data.groups[0];
    const p = (value, n, min) => ({ text: ms(value) + (n < min ? ' *' : ''), tip: n < min ? t('metrics.small') : '' });
    const comparison = r => r.high == null ? t('metrics.fewRef', r.count) : t('metrics.band', ms(r.low), ms(r.high), r.count);
    vm.status = data.collecting ? '' : t('metrics.off');
    vm.empty = !data.count ? t(data.collecting ? 'metrics.noData' : 'metrics.noHistory') : '';
    vm.limit = data.capped ? t('metrics.capped') : '';
    vm.lost = data.dropped ? t('metrics.lost', data.dropped) : '';
    if (!pick) return vm;
    vm.table = { label: t('metrics.' + kind), columns: columns.map(label => ({ label: label[0] === 'P' ? label : t('metrics.' + label),
      numeric: ['n', 'draws', 'P95', 'P99'].includes(label) })),
      rows: data.groups.map(g => ({ label: name(g), open: { act: ui.key('choose'), args: { id: groupId(g) } },
        cells: [{ text: String(g.count) }, ...(draws ? [{ text: String(g.redraws) }] : []),
          p(g.p95, g.count, 20), p(g.p99, g.count, 100), { text: comparison(g.reference) },
          { text: g.last - g.first < 1000 ? ms(g.last - g.first) : ui.formatDuration((g.last - g.first) / 1000),
            tip: interval(g.first, g.last) }] })) };
    vm.slowTitle = t('metrics.slowTitle', name(pick));
    vm.samples = { label: vm.slowTitle,
      columns: ['sample', 'at', 'duration', ...(kind === 'http' ? ['status'] : [])].map(k => ({ label: t('metrics.' + k), numeric: k === 'duration' })),
      rows: pick.slow.map(s => ({ label: '#' + s.id, cells: [{ text: clock.format(s.at) }, { text: ms(s.ms) },
        ...(kind === 'http' ? [{ text: String(s.status) }] : [])],
        ...(s.trace && canInspect ? { open: { act: 'plugin:ops/traceInspect', args: { trace: s.trace } } } : {}) })) };
    presentation = { data, selected, lang, canInspect, vm };
    return vm;
  }
  return {
    models: { recent: model },
    actions: { refresh: read, choose({ id }) { selected = id; ui.render('recent'); } },
    changes: {
      kind(e) { kind = e.target.value; return read(); },
      window(e) { window = e.target.value; return read(); },
    },
    update() {
      const next = shown();
      if (active === next) return;
      active = next;
      if (active) void read();
      else { request++; data = presentation = undefined; }
    },
    dispose() { unsubscribe(); dispose?.(); },
  };
}

})();
/* end metrics-view.mjs */

/* trace-view.mjs */
const traceView = (() => {
const now = () => performance.timeOrigin + performance.now();
function randomId(length) {
  return Array.from(crypto.getRandomValues(new Uint8Array(length)), n => n.toString(16).padStart(2, '0')).join('');
}
function makeSpan(name, attributes, parent, start = now()) {
  return { name, attributes, start, duration: 0, traceId: parent?.traceId ?? randomId(16), spanId: randomId(8),
    ...(parent && { parentSpanId: parent.spanId }) };
}

function capture(ui) {
  let active, sending = false;
  const queue = [], seconds = new Map(), openings = [], observers = [];
  function enqueue(s) {
    if (ui.signal.aborted) return;
    if (queue.length === 1024) queue.shift();
    queue.push(s);
  }
  function bucket(at) {
    const sec = Math.floor(at / 1000) * 1000;
    if (!seconds.has(sec)) seconds.set(sec, { pushes: 0, redraws: 0, longFrames: 0, longestFrameMs: 0 });
    return seconds.get(sec);
  }
  function finish(s, end = now()) {
    s.duration = Math.max(0, end - s.start);
    if (s.name === 'pdl.render' && s.attributes.redrawn) bucket(s.start).redraws++;
    if (s.name === 'sse.receive' && !['open', 'error'].includes(s.attributes.event)) bucket(s.start).pushes++;
    enqueue(s);
  }
  function scope(parent, run) {
    const before = active;
    active = parent;
    try { return run(); } finally { active = before; }
  }
  const releaseSpans = ui.registerSpans({
    bind(fn) {
      const parent = active;
      return parent ? function (...args) { return scope(parent, () => fn.apply(this, args)); } : fn;
    },
    span(name, attributes, run) {
      if (active === null) return run();
      const open = name === 'topic.open';
      const s = makeSpan(name, attributes, active, open ? now() - (attributes.inputWaitMs ?? 0) : undefined);
      if (open) {
        if (openings.length === 32) openings.shift();
        openings.push(s);
      }
      const header = '00-' + s.traceId + '-' + s.spanId + '-01';
      function ended(value) { finish(s); return value; }
      function failed(error) { s.failed = true; finish(s); throw error; }
      try {
        const value = scope(s, () => run(header));
        return value && typeof value.then === 'function' ? value.then(ended, failed) : ended(value);
      } catch (error) { return failed(error); }
    },
  });

  function observe(type, buffered, handle) {
    if (!globalThis.PerformanceObserver?.supportedEntryTypes.includes(type)) return;
    const observer = new PerformanceObserver(list => { for (const e of list.getEntries()) handle(e); });
    observer.observe({ type, buffered });
    observers.push(observer);
  }
  if (!ui.isBooting()) {
    observe('navigation', true, e => {
      const s = makeSpan('browser.navigation', { responseStartMs: e.responseStart, domInteractiveMs: e.domInteractive }, undefined, performance.timeOrigin + e.startTime);
      finish(s, s.start + e.duration);
    });
  }
  const frameType = globalThis.PerformanceObserver?.supportedEntryTypes.includes('long-animation-frame') ? 'long-animation-frame' : 'longtask';
  observe(frameType, false, e => {
    const start = performance.timeOrigin + e.startTime;
    const parent = openings.findLast(s => s.start <= start + e.duration && (!s.duration || s.start + s.duration >= start));
    const slowest = e.scripts?.reduce((a, b) => a.duration >= b.duration ? a : b, { duration: 0 });
    const attrs = { observer: frameType };
    if (slowest?.sourceFunctionName) attrs.function = slowest.sourceFunctionName.slice(0, 200);
    const s = makeSpan('browser.long_frame', attrs, parent, start);
    finish(s, start + e.duration);
    const sec = bucket(start);
    sec.longFrames++;
    sec.longestFrameMs = Math.max(sec.longestFrameMs, e.duration);
  });
  async function upload() {
    for (const [start, attrs] of seconds) {
      if (start + 1000 > now()) continue;
      seconds.delete(start);
      const s = makeSpan('browser.activity', attrs, undefined, start);
      finish(s, start + 1000);
    }
    if (sending || !queue.length) return;
    sending = true;
    try {
      while (queue.length && !ui.signal.aborted) {
        const spans = queue.splice(0, 64);
        const res = await fetch('/api/ops/traces', { method: 'POST', signal: ui.signal,
          headers: { 'content-type': 'application/json' }, body: JSON.stringify({ spans }) });
        if (!res.ok) throw new Error('HTTP ' + res.status);
      }
    } catch (error) {
      if (!ui.signal.aborted) console.warn('trace upload', error);
    } finally { sending = false; }
  }
  const timer = setInterval(upload, 500);
  return {
    // Reading or drawing the diagnostic page should not start another trace of its read.
    read: path => scope(null, () => ui.request('GET', path)),
    dispose() {
      releaseSpans();
      clearInterval(timer);
      observers.forEach(o => o.disconnect());
      queue.length = 0;
    },
  };
}

const ms = n => (n < 10 ? n.toFixed(1) : Math.round(n)) + ' ms';
function spanLabel(s, t) {
  const a = s.attributes;
  switch (s.name) {
    case 'http.server': return a.method + ' ' + a.route;
    case 'http.client': return a.method + ' · ' + t('trace.fetch');
    case 'entry.invoke': return a.operation;
    case 'event.dispatch': case 'hook.dispatch': return (a.event || a.hook) + ' · ' + a.plugin;
    case 'sse.receive': return 'SSE · ' + a.event;
    case 'topic.open': return t('trace.topic') + ' · ' + a.topicId;
    case 'sqlite.transaction': case 'sqlite.read': return 'SQLite · ' + (a.query || a.database);
    case 'browser.activity': return t('trace.perSecond', a.pushes, a.redraws, a.longFrames);
    case 'browser.long_frame': return t('trace.longFrame') + (a.function ? ' · ' + a.function : '');
    case 'route.change': return t('trace.route') + ' · ' + a.route;
    case 'pdl.container': return a.route + ' · ' + a.container;
    case 'pdl.render': case 'browser.paint': case 'browser.navigation': case 'turn.run': case 'turn.first_text':
      return t('trace.' + s.name.replace('.', '_'));
    default: return s.name;
  }
}

function waterfall(spans, t) {
  if (!spans.length) return [];
  const start = spans[0].start, byId = new Map(spans.map(s => [s.spanId, s]));
  const end = Math.max(start + 0.01, ...spans.map(s => s.start + s.duration));
  const children = Map.groupBy(spans, s => s.parentSpanId);
  const roots = spans.filter(s => !byId.has(s.parentSpanId));
  // Roots first, then any incomplete or cyclic group supplied at the ingest boundary.
  const stack = [...roots, ...spans].reverse().map(s => ({ s, depth: 0 }));
  const seen = new Set(), rows = [];
  while (stack.length) {
    const { s, depth } = stack.pop();
    if (seen.has(s.spanId)) continue;
    seen.add(s.spanId);
    const nested = children.get(s.spanId) || [];
    for (let i = nested.length - 1; i >= 0; i--) stack.push({ s: nested[i], depth: depth + 1 });
    const server = s.name === 'http.client' && nested.find(child => child.name === 'http.server');
    const offset = s.start - start;
    rows.push({
      label: server ? t('trace.fetch') + ' · ' + server.attributes.method + ' ' + server.attributes.route : spanLabel(s, t),
      depth, offset: offset / (end - start), width: s.duration / (end - start), value: ms(s.duration),
      failed: s.failed || Number(s.attributes.status) >= 500,
      detail: [s.source + ' · +' + ms(offset), s.name, ...Object.entries(s.attributes).map(([k, v]) => k + '=' + v)].join(' · '),
    });
  }
  return rows;
}

const recordKey = s => s.root ? s.traceId + '/' + s.root : s.traceId;

return function (ui, collection) {
  const inactive = { read: path => ui.request('GET', path), dispose() {} };
  let sampler = inactive, capturing = false;
  function applyCapture() {
    const on = Boolean(collection?.current.trace);
    if (on && !capturing) { capturing = true; sampler = capture(ui); }
    if (!on && capturing) { sampler.dispose(); sampler = inactive; capturing = false; }
  }
  const unsubscribe = collection?.subscribe(applyCapture) ?? (() => {});
  applyCapture();
  const t = ui.t;
  const shown = () => (ui.shown('ops') || ui.shown('ops.topic')) && ui.vm('plugin:ops/dashboard')?.tab === 'performance';
  let active = false, kind = 'request', list, selected = '', rows = [], revision = 0, missingSample = false;
  const current = n => n === revision && !ui.signal.aborted;
  async function show(pick, n) {
    const spans = pick ? await sampler.read(ui.apiPath('/api/ops/traces/:id', { id: pick.traceId }, pick.root ? { root: pick.root } : undefined)) : [];
    if (!current(n)) return;
    selected = pick ? recordKey(pick) : '';
    rows = waterfall(spans, t);
    ui.render('page');
  }
  async function read(id, n) {
    missingSample = false;
    const next = await sampler.read(ui.apiPath('/api/ops/traces', null, { kind }));
    if (!current(n)) return;
    list = next;
    return show(next.find(s => recordKey(s) === id) ?? next[0], n);
  }
  function load(run) {
    const n = ++revision;
    void run(n).catch(error => {
      if (!current(n)) return;
      list ??= [];
      ui.render('page');
      ui.fail(error);
    });
  }
  const refresh = id => load(n => read(id, n));
  return {
    models: { page() {
      const records = active && shown() ? list : undefined;
      return {
        kind, kinds: ['topic', 'request', 'browser', 'all'].map(v => ({ v, label: t('trace.' + v) })),
        selected: records ? selected : '', traces: (records ?? []).map(s => ({ v: recordKey(s), label: new Date(s.start).toLocaleTimeString() + ' · ' + spanLabel(s, t) + ' · ' + ms(s.duration) })),
        loading: !records, hasTraces: Boolean(records?.length), emptyText: t(missingSample ? 'trace.expiredSample' : 'trace.empty'),
        traceVisible: Boolean(collection?.current.trace || records?.length),
        chart: { items: records ? rows : [], label: t('trace.title') },
      };
    } },
    changes: {
      kind(event) { kind = event.target.value; refresh(''); },
      trace(event) { load(n => show(list.find(s => recordKey(s) === event.target.value), n)); },
    },
    actions: {
      refresh() { refresh(selected); },
      inspect({ trace }) {
        const [traceId, root] = trace.split('/');
        kind = 'request';
        load(async n => {
          const spans = await sampler.read(ui.apiPath('/api/ops/traces/:id', { id: traceId }, root ? { root } : undefined));
          if (!current(n)) return;
          const server = spans.find(s => s.name === 'http.server');
          missingSample = !server;
          const first = spans.find(s => s.spanId === root) ?? server;
          list = server ? [{ ...server, root, start: first.start, duration: first.duration }] : [];
          selected = server ? trace : '';
          rows = waterfall(spans, t);
          ui.render('page');
          requestAnimationFrame(() => Array.from(document.querySelectorAll('[data-view="trace.waterfall"] .section-head'))
            .find(el => !el.closest('.layer-covered') && el.getClientRects().length)?.scrollIntoView({ block: 'start' }));
        });
      },
    },
    update() {
      const next = shown();
      if (next === active) return;
      active = next;
      list = undefined;
      selected = '';
      rows = [];
      if (active) refresh('');
      else revision++;
    },
    dispose() { unsubscribe(); sampler.dispose(); },
  };
}

})();
/* end trace-view.mjs */


function collectionBus() {
  const listeners = new Set();
  return {
    current: { metrics: false, trace: false, otlpEndpoint: '' },
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    set(next) {
      this.current = { metrics: next.metrics === true, trace: next.trace === true, otlpEndpoint: next.otlpEndpoint || '' };
      for (const fn of listeners) fn();
    },
  };
}

function restartView(ui) {
  let status = null, seen = false, lastHasDetail = false, lastHolding = false, lastDetailSig = '', lastOwnerAsk, requesting = false;
  const waiting = () => status?.waiting || null;
  const detail = () => waiting()?.detail || null;
  const local = (value) => value?.labelI18n && ui.tText ? ui.tText(value.labelI18n, value.label) : value?.label;
  /* The host sends what the restart waits on as data; the list is worded here, in this page's language and time. */
  const lt = (key, args) => ({ key: 'host.notice.restart.' + key, ...(args ? { args } : {}) });
  const join = (parts, sep) => ({ join: parts.filter(Boolean), sep });
  const ref = (topicId, memberId) => (ui.member(memberId)?.name || memberId) + ' · ' + (ui.away(topicId) ? '' : '#') + ui.topicAddress(topicId);
  const clock = (ms) => new Date(ms).toLocaleTimeString(ui.lang() === 'en' ? 'en-US' : 'zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
  const waitingText = (w) => {
    const at = w.next === null ? '' : clock(w.next);
    const heading = w.phase === 'holding' ? (at ? lt('holding', { at }) : lt('held')) : lt(w.phase);
    const askers = w.askers.map(function ({ topicId, memberId, note }) {
      if (topicId && memberId) return '- ' + ref(topicId, memberId);
      return join(['- ', note ? lt('askerPersonNote', { note: note.replace(/\s+/g, ' ') }) : lt('askerPerson')]);
    });
    const now = Date.now();
    const on = w.on.map(function (item) {
      if (item.text !== undefined) return '- ' + item.text;
      const minutes = Math.floor((now - item.startedAt) / 60_000);
      return join([
        '- ' + ref(item.topicId, item.memberId),
        minutes > 0 ? lt('turnAge', { minutes }) : lt('turnShort'),
        item.long && lt('turnLong'),
        item.noAppend && lt('turnNoAppend'),
        w.phase === 'stalled' && lt('turnOverdue'),
      ], ' · ');
    });
    const text = join([
      heading,
      (w.phase === 'pending' || w.phase === 'idle') && at && lt('automaticAt', { at }),
      lt('sectionAsk', { items: join(askers, '\n') }),
      on.length && lt('sectionWait', { count: on.length, items: join(on, '\n') }),
      w.asked.length && lt('sectionAsked', { items: w.asked.map(function ({ topicId, memberId }) { return '- ' + ref(topicId, memberId); }).join('\n') }),
      w.problem && '```\n' + w.problem + '\n```',
    ], '\n\n');
    return ui.tText(text, '');
  };
  const keyOf = (action) => JSON.stringify([action.method, action.path, action.body]);

  function applyStatus(current, closeOnEmpty) {
    status = current;
    const nextWaiting = status?.waiting || null;
    const nextDetail = nextWaiting?.detail || null;
    const nextHasDetail = Boolean(nextDetail);
    const nextHolding = Boolean(nextWaiting?.holding);
    // The list is worded here from these fields, so a change in any of them redraws an open list.
    const nextDetailSig = nextDetail ? JSON.stringify([nextWaiting.phase, nextWaiting.next, nextWaiting.askers, nextWaiting.on,
      nextWaiting.asked, nextWaiting.problem, nextDetail]) : '';
    if (closeOnEmpty && !nextHasDetail) ui.closePop('restart.waiting');
    // Asked for by a person (settings, the desktop's tray): show the choices and the progress at once. One that was
    // already waiting when this page came is reached from the composer.
    const ownerAsk = Math.max(0, ...(nextWaiting?.askers || []).filter((one) => !one.memberId).map((one) => one.askedAt));
    if (nextHasDetail && ownerAsk > (lastOwnerAsk ?? ownerAsk)) ui.popOpen('restart.waiting');
    lastOwnerAsk = Math.max(lastOwnerAsk ?? 0, ownerAsk);
    const scopes = [];
    if (nextHasDetail !== lastHasDetail) scopes.push('composer');
    if (nextHolding !== lastHolding) scopes.push('delivery');
    if (nextDetailSig !== lastDetailSig && (nextHasDetail !== lastHasDetail || ui.popIsOpen?.('restart.waiting'))) {
      scopes.push('waiting');
    }
    lastHasDetail = nextHasDetail;
    lastHolding = nextHolding;
    lastDetailSig = nextDetailSig;
    if (scopes.length) ui.render(scopes);
  }

  ui.request('GET', '/api/host/restart').then(function (current) {
    if (seen) return;
    applyStatus(current, false);
  }).catch(ui.fail);

  const ownerId = () => ui.owner()?.id;
  const deliveryPending = () => {
    const t = ui.topic(), meta = t && ui.topicById(t.id), state = waiting();
    if (!t || !meta || meta.archivedAt != null || !state?.holding || t.liveCount) return false;
    return (t.unread || []).some(function (item) {
      if (item.from?.kind !== 'member' || item.from.id !== ownerId()) return false;
      const recipient = ui.member(item.memberId);
      return recipient?.canReceive === true && ui.topicWorksHere(t.id, recipient);
    });
  };
  const confirmText = (text) => ({
    parts: String(text || '').split('\n').flatMap(function (line, index) {
      return index ? [{ br: true }, { lit: line }] : [{ lit: line }];
    }),
  });

  return {
    models: {
      request(input) {
        return { ready: true, restartBusy: requesting, restartDisabled: requesting || !!input?.busy };
      },
      composer() {
        return detail() ? { waiting: true } : null;
      },
      delivery() {
        return deliveryPending() ? { show: true } : null;
      },
      waiting() {
        const current = detail();
        if (!current) return null;
        return {
          text: waitingText(waiting()),
          actions: (current.actions || []).map(function (action) {
            return { key: keyOf(action), label: local(action), danger: !!action.danger };
          }),
        };
      },
    },
    actions: {
      request() {
        if (requesting) return;
        requesting = true;
        ui.render('request');
        return ui.request('POST', '/api/host/restart', {}).catch(ui.fail).finally(function () {
          requesting = false;
          ui.render('request');
        });
      },
      act(d) {
        const getAction = function () { return detail()?.actions?.find(function (action) { return keyOf(action) === d.key; }); };
        const action = getAction();
        if (!action) return;
        const run = function () {
          return ui.request(action.method, action.path, action.body).then(function (result) {
            if (typeof result?.feedback === 'string') ui.toast(result.feedback);
          });
        };
        if (!action.confirm) return run().catch(ui.fail);
        const confirm = action.confirm;
        const title = confirm.titleI18n && ui.tText ? ui.tText(confirm.titleI18n, confirm.title) : confirm.title;
        const text = confirm.textI18n && ui.tText ? ui.tText(confirm.textI18n, confirm.text) : confirm.text;
        const ok = confirm.okI18n && ui.tText ? ui.tText(confirm.okI18n, confirm.ok || action.label) : (confirm.ok || local(action));
        ui.dialog({
          title, text: confirmText(text), ok, danger: action.danger,
          on() {
            if (JSON.stringify(getAction()) !== JSON.stringify(action)) return ui.toast(ui.t('noticeUpdated'));
            return run();
          },
        });
      },
    },
    events: {
      restart(change) {
        if (change?.op !== 'replace' || !change.items?.[0]) return;
        seen = true;
        applyStatus(change.items[0], true);
      },
    },
  };
}

function hostUpdateView(ui) {
  let state = null;
  let seen = false;
  let busyAction = false;
  /** Task IDs accepted by THIS tab's POST /api/host/update/download (HTTP 200). */
  const acceptedDownloadTaskIds = new Set();
  let promptedTaskId = '';

  const formatBytes = (bytes) => {
    if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
    if (bytes >= 1024 * 1024) return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
    if (bytes >= 1024) return (bytes / 1024).toFixed(0) + ' KB';
    return String(bytes) + ' B';
  };
  const linesToParts = (text) => ({
    parts: String(text || '').split('\n').flatMap(function (line, index) {
      return index ? [{ br: true }, { lit: line }] : [{ lit: line }];
    }),
  });
  const formatTime = (ms) => {
    if (!ms) return '';
    try { return new Date(ms).toLocaleString(ui.lang() === 'en' ? 'en-US' : 'zh-CN'); }
    catch { return ''; }
  };

  async function openApplyConfirm(expectedTaskId) {
    if (!ui.isLocalConsole()) return;
    let latest = state;
    try {
      latest = await ui.request('GET', '/api/host/update');
      if (!seen) {
        state = latest;
        ui.render('hostUpdate');
      }
    } catch {}
    const ready = latest?.ready;
    if (!ready) return;
    if (expectedTaskId && ready.taskId !== expectedTaskId) return;
    const isOpenDmg = ready.installMode === 'macos-open-dmg';
    const isDataInApp = ready.installMode === 'macos-data-in-app';
    const busyCount = Number(latest?.busyCount || 0);
    const recovery = ready.recoveryPath || '';
    const title = ui.t(
      isDataInApp ? 'update.confirmDataInAppTitle' : isOpenDmg ? 'update.confirmOpenTitle' : 'update.confirmTitle',
      ready.version,
    );
    const ok = ui.t(isDataInApp ? 'update.confirmDataInAppOk' : isOpenDmg ? 'update.confirmOpenOk' : 'update.confirmOk');
    const text = isDataInApp
      ? ui.t('update.confirmDataInAppText', recovery)
      : isOpenDmg
        ? ui.t('update.confirmOpenText', recovery)
        : busyCount > 0
          ? ui.t('update.confirmBusy', busyCount, ready.version, recovery)
          : ui.t('update.confirmIdle', ready.version, recovery);
    ui.dialog({
      title,
      text: linesToParts(text),
      ok,
      danger: !isOpenDmg && !isDataInApp && busyCount > 0,
      on() {
        return ui.request('POST', '/api/host/update/apply', {
          taskId: ready.taskId,
          version: ready.version,
          assetName: ready.assetName,
          sha256: ready.sha256,
          confirm: true,
        }).then(function (result) {
          if (typeof result?.feedback === 'string') ui.toast(result.feedback);
        });
      },
    });
  }

  function maybePromptReady(next) {
    const readyId = next?.phase === 'ready' ? next.ready?.taskId : '';
    if (!ui.isLocalConsole() || !readyId || readyId === promptedTaskId || !acceptedDownloadTaskIds.has(readyId)) {
      return;
    }
    acceptedDownloadTaskIds.delete(readyId);
    promptedTaskId = readyId;
    void openApplyConfirm(readyId);
  }

  function applyState(next) {
    if (!next || typeof next !== 'object') return;
    state = next;
    ui.render('hostUpdate');
    maybePromptReady(next);
  }

  function acceptDownloadTask(result) {
    const taskId = typeof result?.taskId === 'string' ? result.taskId : '';
    if (!taskId) return;
    acceptedDownloadTaskIds.add(taskId);
    maybePromptReady(state);
  }

  function onNoticeAction(detail) {
    if (!detail || detail.method !== 'POST' || detail.path !== '/api/host/update/download') return;
    acceptDownloadTask(detail.result);
  }
  const offNoticeAction = typeof ui.io === 'function' ? ui.io('notice.action', onNoticeAction) : null;

  ui.request('GET', '/api/host/update').then(function (current) {
    if (seen) return;
    applyState(current);
  }).catch(function () {});

  return {
    models: {
      hostUpdate() {
        const s = state;
        const local = ui.isLocalConsole();
        if (!s) {
          return {
            modeLabel: '—',
            statusText: ui.t('update.idle'),
            checkedText: '',
            progressRows: [],
            commandRows: [],
            note: '',
            checking: false,
            checkDisabled: !local,
            actionDisabled: !local,
            showCheck: local,
            showDownload: false,
            showApply: false,
            showRestart: false,
            applyLabel: ui.t('update.apply'),
            releaseUrl: '',
          };
        }
        const modeLabel = s.mode === 'desktop'
          ? ui.t('update.modeDesktop')
          : s.mode === 'npm'
            ? ui.t('update.modeNpm')
            : ui.t('update.modeSource');
        const targetVersion = s.ready?.version || s.available?.version || '';
        let statusText = ui.t('update.idle');
        if (s.phase === 'checking') statusText = ui.t('update.checking');
        else if (s.phase === 'up-to-date') statusText = ui.t('update.upToDate', s.currentVersion);
        else if (s.phase === 'available') statusText = ui.t('update.available', s.currentVersion, targetVersion);
        else if (s.phase === 'downloading') statusText = ui.t('update.downloading', targetVersion);
        else if (s.phase === 'verifying') statusText = ui.t('update.verifying');
        else if (s.phase === 'ready') {
          statusText = ui.t(
            s.ready?.installMode === 'macos-data-in-app'
              ? 'update.readyDataInApp'
              : s.ready?.installMode === 'macos-open-dmg'
                ? 'update.readyOpenDmg'
                : 'update.readyReplace',
            targetVersion,
          );
        } else if (s.phase === 'installing') statusText = ui.t('update.installing', targetVersion);
        else if (s.phase === 'unsupported') statusText = ui.t('update.unsupported');
        else if (s.phase === 'error') statusText = ui.t('update.error', s.error || '');

        const progressRows = [];
        if ((s.phase === 'downloading' || s.phase === 'verifying') && s.progress) {
          const total = Math.max(0, Number(s.progress.total || 0));
          const downloaded = Math.max(0, Number(s.progress.downloaded || 0));
          const pct = total > 0 ? Math.min(100, Math.round((downloaded / total) * 100)) : 0;
          progressRows.push({
            key: 'host-update-progress',
            title: s.phase === 'verifying'
              ? ui.t('update.verifyingTitle', targetVersion)
              : ui.t('update.progressTitle', targetVersion, pct),
            sub: total > 0 ? ui.t('update.progressSub', formatBytes(downloaded), formatBytes(total)) : formatBytes(downloaded),
            pct,
            tone: 'plain',
            canCancel: local && s.phase === 'downloading',
            actLabel: ui.t('update.cancel'),
            busy: busyAction,
          });
        }

        const commandRows = [];
        if (s.mode === 'npm' && s.available?.manualCommand) {
          commandRows.push({
            k: ui.t('update.commandLabel'),
            v: s.available.manualCommand,
            copy: true,
            mono: true,
          });
        }

        const notes = [];
        if (!local && s.mode !== 'source') notes.push(ui.t('update.remoteHint'));
        if (s.mode === 'desktop' && (s.installMode === 'macos-data-in-app' || s.ready?.installMode === 'macos-data-in-app')) {
          notes.push(ui.t('update.dataInAppHint'));
        }
        if (s.mode === 'desktop' && s.phase === 'available' && s.available && !s.available.canDownload) {
          notes.push(ui.t('update.noAssetHint'));
        }
        if (s.mode === 'npm' && s.phase === 'available' && s.available?.manualCommand) {
          notes.push(ui.t('update.npmHint'));
        }
        if (s.error && s.phase !== 'error') notes.push(s.error);
        if (s.lastResult) {
          if (s.lastResult.status === 'succeeded') {
            notes.push(ui.t('update.lastSucceeded', s.lastResult.version));
          } else {
            notes.push(ui.t('update.lastFailed', s.lastResult.version, s.lastResult.stage || 'failed', s.lastResult.error || ''));
            if (s.lastResult.recoveryPath) notes.push(ui.t('update.lastRecovery', s.lastResult.recoveryPath));
          }
        }

        const checking = s.phase === 'checking';
        const inFlight = checking || s.phase === 'downloading' || s.phase === 'verifying' || s.phase === 'installing';
        const isOpenDmg = s.ready?.installMode === 'macos-open-dmg';
        const isDataInApp = s.ready?.installMode === 'macos-data-in-app';
        return {
          modeLabel,
          statusText,
          checkedText: formatTime(s.checkedAt),
          progressRows,
          commandRows,
          note: notes.filter(Boolean).join('\n'),
          checking,
          checkDisabled: !local || busyAction || inFlight,
          actionDisabled: !local || busyAction || s.phase === 'installing',
          showCheck: local && s.phase !== 'downloading' && s.phase !== 'verifying' && s.phase !== 'installing',
          showDownload: local && s.mode === 'desktop' && (s.phase === 'available' || (s.phase === 'error' && !!s.available?.canDownload)) && !!s.available?.canDownload,
          showApply: local && s.phase === 'ready' && !!s.ready,
          showRestart: local && s.mode === 'npm' && s.phase === 'available',
          applyLabel: ui.t(isDataInApp ? 'update.saveGuide' : isOpenDmg ? 'update.openDmg' : 'update.apply'),
          releaseUrl: s.available?.releaseUrl || '',
        };
      },
    },
    actions: {
      updateCheck() {
        if (busyAction || !ui.isLocalConsole()) return;
        busyAction = true;
        ui.render('hostUpdate');
        return ui.request('POST', '/api/host/update/check', {}).catch(ui.fail).finally(function () {
          busyAction = false;
          ui.render('hostUpdate');
        });
      },
      updateDownload() {
        if (busyAction || !ui.isLocalConsole()) return;
        busyAction = true;
        ui.render('hostUpdate');
        return ui.request('POST', '/api/host/update/download', {}).then(function (next) {
          if (typeof next?.feedback === 'string') ui.toast(next.feedback);
          acceptDownloadTask(next);
        }, ui.fail).finally(function () {
          busyAction = false;
          ui.render('hostUpdate');
        });
      },
      updateCancel() {
        if (busyAction || !ui.isLocalConsole()) return;
        busyAction = true;
        acceptedDownloadTaskIds.clear();
        ui.render('hostUpdate');
        return ui.request('POST', '/api/host/update/cancel', {}).catch(ui.fail).finally(function () {
          busyAction = false;
          ui.render('hostUpdate');
        });
      },
      updateApply() {
        return openApplyConfirm();
      },
    },
    events: {
      'host.update'(change) {
        if (change?.op !== 'replace' || !change.items?.[0]) return;
        seen = true;
        applyState(change.items[0]);
      },
    },
    dispose() {
      acceptedDownloadTaskIds.clear();
      if (typeof offNoticeAction === 'function') offNoticeAction();
    },
  };
}

export default function (ui) {
  const restart = restartView(ui);
  const hostUpdate = hostUpdateView(ui);
  const collection = collectionBus();
  const dashboard = dashboardView(ui), usage = usageView(ui), metrics = metricsView(ui, collection), trace = traceView(ui, collection);
  let loaded = false, collected = '';
  /* What ops collects is its own settings group, taken from the console's pushed settings: a change to it reads the
     metrics and traces it now collects. */
  const settings = ui.resource('config');
  settings.on(function (groups) {
    const group = groups.find(function (one) { return one.scope === 'plugin:ops'; });
    if (!group) return;
    const fields = Object.fromEntries((group.fields || []).map(field => [field.key, field.value]));
    const next = JSON.stringify(fields);
    if (next === collected) return;
    const before = loaded;
    collected = next;
    loaded = true;
    collection.set(fields);
    ui.render(['recent', 'page']);
    if (before) { actions.metricsRefresh(); actions.traceRefresh(); }
  });
  settings.load().catch(error => { if (!ui.signal.aborted) ui.fail(error); });

  const actions = {
    ...restart.actions,
    ...hostUpdate.actions,
    ...dashboard.actions,
    ...usage.actions,
    choose: metrics.actions.choose,
    metricsRefresh: metrics.actions.refresh,
    traceRefresh: trace.actions.refresh,
    traceInspect: trace.actions.inspect,
  };
  return {
    models: {
      ...restart.models,
      ...hostUpdate.models,
      dashboard: dashboard.models.dashboard,
      summary: usage.models.summary,
      recent: metrics.models.recent,
      page: trace.models.page,
    },
    actions,
    changes: {
      ...usage.changes,
      metricsKind: metrics.changes.kind,
      metricsWindow: metrics.changes.window,
      traceKind: trace.changes.kind,
      tracePick: trace.changes.trace,
    },
    events: Object.assign({}, usage.events, restart.events, hostUpdate.events),
    update() {
      dashboard.update?.();
      usage.update?.();
      metrics.update?.();
      trace.update?.();
    },
    dispose() {
      hostUpdate.dispose?.();
      dashboard.dispose?.();
      usage.dispose?.();
      metrics.dispose?.();
      trace.dispose?.();
    },
  };
}
