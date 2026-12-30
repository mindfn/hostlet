export default function (ui) {
  const models = {}, actions = {}, inputs = {}, changes = {};
  const tr = ui.t;
  /* 日程: manage calendar events, timed tasks and see the selected day's finished runs. */
  function hlSchedYmd(d) { return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); }
  function hlSchedDate(ymd) { const p = ymd.split('-'); return new Date(+p[0], +p[1] - 1, +p[2], 12); }
  const HLS = {
    mode: ui.store.get('schedMode', 'month'),
    anchor: hlSchedDate(hlSchedYmd(new Date())).getTime(),
    day: '',
    days: {},
    daysRaw: null,
    marks: [],
    highlights: [],
    shown: null,
    shownRaw: null,
    tasks: [],
    tasksRaw: null,
    runIds: [],
    taskRowKeys: [],
    onlyTaskRowKeys: [],
    seen: '',
  };
  const RUN_ROW = ui.keyed('schedRun');
  const TASK_ROW = ui.keyed('schedTask');
  const SCHED_DAY = ui.keyed('schedDay');
  const runSigs = new Map(), taskRowSigs = new Map();
  function syncDay() {
    const today = hlSchedYmd(new Date());
    const day = HLS.day || today;
    if (SCHED_DAY.peek('today') !== today) SCHED_DAY.set('today', today);
    if (SCHED_DAY.peek('day') !== day) SCHED_DAY.set('day', day);
  }
  syncDay();
  ui.beforeRender?.(syncDay);
  function syncKeyedRows(store, sigs, entries) {
    const seen = new Set();
    let changed = false;
    for (const [key, value] of entries) {
      seen.add(key);
      const sig = JSON.stringify(value);
      if (sigs.get(key) !== sig) {
        sigs.set(key, sig);
        store.set(key, value);
        changed = true;
      }
    }
    for (const key of Array.from(sigs.keys())) {
      if (!seen.has(key)) {
        sigs.delete(key);
        store.delete(key);
        changed = true;
      }
    }
    return changed;
  }
  /* The days the calendar shows: the week, or the six weeks around the month, from a Monday on. */
  function hlSchedSpan() {
    const a = new Date(HLS.anchor), first = new Date(a.getFullYear(), a.getMonth(), HLS.mode === 'week' ? a.getDate() : 1, 12);
    first.setDate(first.getDate() - (first.getDay() + 6) % 7);
    return [first, new Date(first.getFullYear(), first.getMonth(), first.getDate() + (HLS.mode === 'week' ? 6 : 41), 12)];
  }
  /* The schedule as the host pushes it, per query: the task list, the days in view and the chosen day. A query is
     scoped by its parameters in a fixed order (the host keys it the same way). */
  function hlSchedScopeOf(params) {
    const out = new URLSearchParams();
    Object.keys(params).sort().forEach(function (key) { if (params[key] !== undefined && params[key] !== '') out.set(key, String(params[key])); });
    return out.toString();
  }
  const scopedRead = function (path) { return function (scope) { return ui.request('GET', ui.apiPath(path, null, new URLSearchParams(scope))); }; };
  const taskList = ui.resource('schedule.tasks', { scoped: true, read: scopedRead('/api/schedule/tasks') });
  const daysList = ui.resource('schedule.days', { scoped: true, key: function (d) { return d.date; }, read: scopedRead('/api/schedule/days') });
  const dayList = ui.resource('schedule.day', { scoped: true, key: function (d) { return d.date; }, read: function (scope) { return ui.request('GET', ui.apiPath('/api/schedule/day', null, new URLSearchParams(scope))).then(function (day) { return [day]; }); } });
  /* Of each, the query of this host first, and one for every topic on another host that is shown beside it. */
  const HLS_SCOPES = { tasks: [], days: [], day: [] };
  const pageHolds = function (which) { return function (scope) { return ui.shown('schedule') && HLS_SCOPES[which].includes(scope); }; };
  daysList.hold(pageHolds('days'));
  dayList.hold(pageHolds('day'));
  taskList.hold(function (scope) { return pageHolds('tasks')(scope) || (ui.shown('run') && scope === upcomingScope()); });
  /* What is held for them, one list of each; it stays the same object until something in it changes. */
  function hlSchedHeld(list, which) { return HLS_SCOPES[which].map(function (scope) { return list.list(scope); }); }
  function hlSchedSame(now, before) {
    return now.length === before?.length && now.every(function (one, i) { return one === before[i] || (!one.length && !before[i].length); });
  }
  /* What the page shows, from what is held for the queries it shows now. */
  function hlSchedApply(forceRender) {
    if (!HLS_SCOPES.tasks.length) return;   /* the page has not been shown yet */
    syncDay();
    const nextTasks = hlSchedHeld(taskList, 'tasks'), nextDays = hlSchedHeld(daysList, 'days'), nextShown = hlSchedHeld(dayList, 'day');
    const tasksChanged = !hlSchedSame(nextTasks, HLS.tasksRaw);
    const daysChanged = !hlSchedSame(nextDays, HLS.daysRaw);
    const shownChanged = !hlSchedSame(nextShown, HLS.shownRaw);
    let structChanged = !!forceRender || daysChanged;
    const sameKeys = (a, b) => a.length === b.length && a.every((key, i) => key === b[i]);
    if (tasksChanged) {
      HLS.tasksRaw = nextTasks;
      HLS.tasks = nextTasks.flat().sort(function (a, b) { return a.next - b.next; });
    }
    if (daysChanged) {
      HLS.daysRaw = nextDays;
      HLS.days = {}; HLS.marks = []; HLS.highlights = [];
      nextDays.flat().forEach(function (d) {
        const before = HLS.days[d.date];
        HLS.days[d.date] = before ? Object.assign({}, before, { tasks: before.tasks + d.tasks, events: (before.events || 0) + (d.events || 0), span: before.span || d.span }) : d;
      });
      Object.values(HLS.days).forEach(function (d) {
        const at = hlSchedDate(d.date).getTime();
        for (let i = d.tasks; i > 0; i--) HLS.marks.push({ at: at });
        if (d.events > 0) HLS.highlights.push({ at: at, count: d.events, span: d.span || 'single' });
      });
    }
    if (shownChanged) {
      const prevDate = HLS.shown?.date;
      HLS.shownRaw = nextShown;
      const shown = nextShown.flat();
      HLS.shown = shown.length ? { date: shown[0].date, events: shown.flatMap(function (d) { return d.events || []; }), ran: shown.flatMap(function (d) { return d.ran; }) } : null;
      const sortedRuns = (HLS.shown?.ran || []).slice().sort(function (x, y) { return x.at - y.at; });
      const nextRunIds = sortedRuns.map(function (r) { return r.id; });
      if (prevDate !== HLS.shown?.date || !sameKeys(HLS.runIds, nextRunIds)) structChanged = true;
      HLS.runIds = nextRunIds;
      syncKeyedRows(RUN_ROW, runSigs, sortedRuns.map(function (r) { return [r.id, r]; }));
    }
    if (tasksChanged || shownChanged) {
      const dayEvents = HLS.shown?.events || [];
      const eventEntries = dayEvents.map(function (ev) { return ['evt:' + ev.id, { kind: 'event', data: ev }]; });
      const taskEntries = HLS.tasks.map(function (t) { return ['task:' + t.id, { kind: 'task', data: t }]; });
      const nextOnlyTaskRowKeys = taskEntries.map(function (e) { return e[0]; });
      const nextTaskRowKeys = [...eventEntries.map(function (e) { return e[0]; }), ...nextOnlyTaskRowKeys];
      if (!sameKeys(HLS.onlyTaskRowKeys, nextOnlyTaskRowKeys) || !sameKeys(HLS.taskRowKeys, nextTaskRowKeys)) structChanged = true;
      HLS.onlyTaskRowKeys = nextOnlyTaskRowKeys;
      HLS.taskRowKeys = nextTaskRowKeys;
      syncKeyedRows(TASK_ROW, taskRowSigs, [...eventEntries, ...taskEntries]);
    }
    if ((tasksChanged || daysChanged || shownChanged || forceRender) && ui.shown('schedule')) ui.render(structChanged ? 'hlSchedule' : []);
  }
  [taskList, daysList, dayList].forEach(function (list) {
    list.on(function (_items, _change, scope) {
      if (ui.signal.aborted) return;
      if (Object.values(HLS_SCOPES).some(function (scopes) { return scopes.includes(scope); })) hlSchedApply();
      if (list === taskList && scope === upcomingScope()) showUpcoming();
    });
  });
  /* The page now shows other queries (another month, day or search): hold those, showing them once read. */
  function hlSchedRead(forceRender) {
    const span = hlSchedSpan(), day = HLS.day || (HLS.day = hlSchedYmd(new Date()));
    const asks = hlSchedAsks(), scopes = function (about) { return asks.map(function (only) { return hlSchedScopeOf(Object.assign({}, about, only)); }); };
    HLS_SCOPES.tasks = scopes({});
    HLS_SCOPES.days = scopes({ from: hlSchedYmd(span[0]), to: hlSchedYmd(span[1]) });
    HLS_SCOPES.day = scopes({ date: day });
    /* Another host that does not answer takes nothing from what this one shows. */
    const load = function (list, which) { return HLS_SCOPES[which].map(function (scope, i) { const read = list.load(scope); return i ? read.catch(function () {}) : read; }); };
    const want = [].concat(load(taskList, 'tasks'), load(daysList, 'days'), load(dayList, 'day'));
    hlSchedApply(forceRender);
    return Promise.all(want).then(function () { hlSchedApply(); });
  }
  /* All there is comes from this host, and from each topic on another one that lets its own be seen now. */
  function hlSchedAsks() {
    const only = hlSchedParams();
    return only.topic ? [only] : [only].concat(ui.topicCatalog().filter(function (topic) { return ui.away(topic.id) && !ui.cant(topic.id, 'schedule.tasks'); })
      .map(function (topic) { return { topic: topic.id, q: only.q }; }));
  }
  /* Whether this is not open for something of a topic on another host. */
  function hlSchedFixed(item, op) { return !!ui.away(item.topicId || '') && !!ui.cant(item.topicId, op); }
  const wd = (n) => tr('wd' + n);
  const taskOpLabel = (task) => task.op || (task.steps?.length ? tr('stepsLabel', task.steps.length, task.steps.map((s) => s.as).join(', ')) : '');
  const taskTitle = (task) => task.title || taskOpLabel(task);
  const topicTitleOf = (id) => (ui.topicTitle ? ui.topicTitle(id) : ui.topicRef(id)?.title);
  const topicMeta = (item) => {
    const rawTitle = item.topicId ? topicTitleOf(item.topicId) : undefined;
    const topicName = item.topicId ? (rawTitle || tr('deletedTopic')) : '';
    const go = item.open || item.ref || (item.topicId && rawTitle !== undefined ? ui.topicAddress(item.topicId) : '');
    return { topicName, go, canGo: !!go, goLabel: go && tr('goAddress', go) };
  };
  const formatArgs = (args) => args && typeof args === 'object' && (Array.isArray(args) ? args.length : Object.keys(args).length) ? JSON.stringify(args, null, 2) : '';
  function readRunRow(id) {
    const r = RUN_ROW.get(id);
    if (!r) return null;
    const today = SCHED_DAY.get('today') || hlSchedYmd(new Date());
    const day = SCHED_DAY.get('day') || today;
    const { topicName, go, canGo, goLabel } = topicMeta(r);
    const opLabel = taskOpLabel(r);
    const dueStr = r.late ? (hlSchedYmd(new Date(r.due)) === day ? '' : hlSchedYmd(new Date(r.due)) + ' ') + ui.formatHm(r.due) : '';
    const stepsSummary = r.stepsResult?.length
      ? r.stepsResult.map((s) => `${s.as}(${s.op}): ${s.ok ? tr('stepOk') : (s.error || tr('outfailed'))}`).join(' → ')
      : '';
    const kv = [
      r.title ? { k: tr('kvAbout'), v: r.title } : null,
      { k: tr('kvOp'), v: opLabel },
      stepsSummary ? { k: tr('kvSteps'), v: stepsSummary } : null,
      topicName ? { k: tr('kvTopic'), v: topicName } : null,
      { k: tr('kvTime'), v: hlSchedWhen(r.at, today) },
      r.late ? { k: tr('kvDue'), v: hlSchedWhen(r.due, today) } : null,
      { k: tr('kvTrigger'), v: tr(r.manual ? 'triggerManual' : 'triggerAuto') },
      { k: tr('kvStatus'), v: tr('out' + r.outcome) },
      r.notified !== undefined ? { k: tr('kvNotify'), v: tr(r.notified ? 'notifySent' : 'notifySilent') } : null,
      r.error ? { k: tr('kvError'), v: r.error } : null,
      go ? { k: tr('kvGo'), v: go } : null,
    ].filter(Boolean);
    return {
      id: r.id, at: r.at, key: r.id, canRemove: !hlSchedFixed(r, 'schedule.run_remove'), title: ui.formatHm(r.at) + '　' + taskTitle(r), bad: r.outcome === 'failed',
      state: tr('out' + r.outcome),
      sub: [r.error, r.notified === true ? tr('notifySent') : r.notified === false ? tr('notifySilent') : '', topicName, r.title && opLabel, r.manual ? tr('manualRun') : '', r.late ? tr('lateRun', dueStr) : '', r.missed ? tr('missedRuns', r.missed) : ''].filter(Boolean).join(' · '),
      kv: kv, argsText: formatArgs(r.steps?.length ? r.steps : r.args), go, canGo, goLabel,
    };
  }
  function readTaskRow(rowKey) {
    const entry = TASK_ROW.get(rowKey);
    if (!entry) return null;
    const today = SCHED_DAY.get('today') || hlSchedYmd(new Date());
    if (entry.kind === 'event') {
      const ev = entry.data;
      const { topicName, go, canGo, goLabel } = topicMeta(ev);
      const state = !ev.remind ? tr('evtNoRemind')
        : ev.remindState === 'failed' ? tr('evtRemindFailed')
        : ev.remindState === 'sent' ? tr('evtRemindSent')
        : tr('evtRemindAt', hlSchedWhen(ev.remind.at, today));
      return {
        id: ev.id, rowKey: 'evt:' + ev.id, canEvent: !hlSchedFixed(ev, 'schedule.event_update'), canTask: false,
        title: ev.title, event: ev, on: false, running: false,
        bad: ev.remindState === 'failed', error: ev.remind?.error || '',
        state: state,
        sub: [tr('evtTag'), ev.spanText, ev.note, topicName, ev.source].filter(Boolean).join(' · '),
        go, canGo, goLabel,
      };
    }
    const t = entry.data;
    const { topicName, go, canGo, goLabel } = topicMeta(t);
    const running = !!t.running;
    const error = !running && !t.enabled && t.last?.error;
    const state = running ? tr('outrunning')
      : t.enabled ? tr('waitingNext', hlSchedWhen(t.next, today))
      : t.last ? tr('disabledLast', hlSchedWhen(t.last.at, today), tr('out' + t.last.outcome))
      : tr('disabled');
    return {
      id: t.id, rowKey: 'task:' + t.id, canEvent: false, canTask: !hlSchedFixed(t, 'schedule.update'),
      title: taskTitle(t), on: t.enabled, task: t,
      running: running, bad: !!error, error: error,
      state: state,
      sub: [error, t.title && taskOpLabel(t), t.notifySummary ? tr('notifyWhen', t.notifySummary) : '', t.when.kind === 'once' ? tr('once') : t.rule, topicName].filter(Boolean).join(' · '),
      go, canGo, goLabel,
    };
  }
  actions.hlSchedOpen = function ({ address }) {
    return /^https?:/i.test(address) ? ui.openUrl(address) : ui.go(address);
  };
  /* Narrowing what is shown: by words and by the topic scope chosen in the label search. The host does the
     narrowing, for the lists and the calendar's numbers alike. */
  function hlSchedScope() {
    const ls = ui.search.value('schedule', { defaultScope: false });
    return ((ls.conds || []).find(function (c) { return c.type === 'scope'; }) || {}).id || 'all';
  }
  function hlSchedParams() {
    const ls = ui.search.value('schedule', { defaultScope: false }), q = (ls.q || '').trim(), scope = hlSchedScope();
    const curRoute = ui.route();
    const topic = scope !== 'all' && curRoute.route === 'chat' && curRoute.topicId ? curRoute.topicId : '';
    return topic ? { topic: topic, scope: scope, q: q } : { q: q };
  }
  models.hlSchedule = function () {
    const today = SCHED_DAY.get('today') || hlSchedYmd(new Date()), todayMs = hlSchedDate(today).getTime();
    const day = HLS.day || today, d = hlSchedDate(day), a = new Date(HLS.anchor), span = hlSchedSpan();
    const ls = ui.search.value('schedule', { defaultScope: false });
    const narrowed = !!(hlSchedScope() !== 'all' || (ls.q || '').trim());
    const shownMatches = HLS.shown?.date === day;
    const runIds = shownMatches ? HLS.runIds : [];
    const taskKeys = shownMatches ? HLS.taskRowKeys : HLS.onlyTaskRowKeys;
    const dayHead = tr('dayTitle', d.getMonth() + 1, d.getDate(), wd(d.getDay())) + (day === today ? tr('todayTag') : '');
    return {
      title: HLS.mode === 'week' ? tr('weekSpan', span[0].getMonth() + 1, span[0].getDate(), span[1].getMonth() + 1, span[1].getDate()) : tr('monthTitle', a.getFullYear(), a.getMonth() + 1),
      mode: HLS.mode, modes: [{ v: 'week', label: tr('modeWeek') }, { v: 'month', label: tr('modeMonth') }],
      search: { key: 'schedule', inputId: 'hl-sched-q', placeholder: tr('s04'), types: [], defaultScope: false },
      calendar: { anchor: HLS.anchor, value: d.getTime(), today: todayMs, mode: HLS.mode, marks: HLS.marks, highlights: HLS.highlights, act: ui.key('hlSchedDay'), args: {} },
      dayKey: day + '\0' + HLS_SCOPES.day,
      dayTitle: dayHead + tr('dayRunsSuffix'),
      items: ui.keyedList(runIds, readRunRow), hasItems: runIds.length > 0,
      none: !runIds.length, noneText: tr(narrowed ? 'noneFiltered' : 'noneFinished'),
      tasks: ui.keyedList(taskKeys, readTaskRow),
      tasksEmpty: narrowed ? tr('tasksEmptyFiltered') : tr('tasksEmptyAll'),
    };
  };
  function hlSchedWhen(at, todayYmd) { const d = new Date(at), today = (todayYmd || hlSchedYmd(new Date())) === hlSchedYmd(d); return today ? tr('whenToday', ui.formatHm(at)) : tr('whenDate', d.getMonth() + 1, d.getDate(), ui.formatHm(at)); }
  changes.hlSchedMode = function (e) { const v = e.target.value; HLS.mode = v; ui.store.set('schedMode', v); if (HLS.day) HLS.anchor = hlSchedDate(HLS.day).getTime(); hlSchedRead(true).catch(ui.fail); };
  /* A day is chosen: its list is read. A day of the month before or after, chosen on the month's page, turns the page to it. */
  actions.hlSchedDay = function (d) { const at = new Date(+d.v); HLS.day = hlSchedYmd(at); if (at.getMonth() !== new Date(HLS.anchor).getMonth() || HLS.mode === 'week') HLS.anchor = at.getTime(); hlSchedRead(true).catch(ui.fail); };
  /* The page before or after (a month or a week), or back to today. */
  actions.hlSchedMove = function (d) {
    const a = new Date(HLS.anchor), by = +d.v;
    if (!by) { const today = hlSchedYmd(new Date()); HLS.anchor = hlSchedDate(today).getTime(); HLS.day = today; }
    else HLS.anchor = (HLS.mode === 'week' ? new Date(a.getFullYear(), a.getMonth(), a.getDate() + 7 * by, 12) : new Date(a.getFullYear(), a.getMonth() + by, 1, 12)).getTime();
    hlSchedRead(true).catch(ui.fail);
  };
  actions.hlSchedToggle = function ({ id }, control) {
    // The shared switch sets its checked state before invoking the action.
    const enabled = control.getAttribute('aria-checked') === 'true';
    return ui.request('PATCH', ui.apiPath('/api/schedule/tasks/:id', { id }), { enabled }).catch(ui.fail);
  };
  actions.hlSchedRun = function (d) { ui.request('POST', ui.apiPath('/api/schedule/tasks/:id/run', { id: d.id })).catch(ui.fail); };
  actions.hlSchedRemove = function (d) {
    const t = HLS.tasks.find(function (x) { return x.id === d.id; }); if (!t) return;
    ui.dialog({ title: tr('dlgDelTitle'), text: tr('dlgDelText', taskTitle(t)), ok: tr('delete'), on: function () { return ui.save(ui.request('DELETE', ui.apiPath('/api/schedule/tasks/:id', { id: t.id }))); } });
  };
  actions.hlSchedRunRemove = function (d) {
    const r = (HLS.shown?.ran || []).find(function (x) { return x.id === d.id; }); if (!r) return;
    ui.dialog({ title: tr('dlgDelRunTitle'), text: tr('dlgDelRunText', taskTitle(r)), ok: tr('delete'), on: function () { return ui.save(ui.request('DELETE', ui.apiPath('/api/schedule/runs/:id', { id: r.id }))); } });
  };
  const schedKinds = () => [['once', tr('once')], ['every', tr('kindEvery')], ['daily', tr('kindDaily')], ['weekly', tr('kindWeekly')]];
  function hlSchedLocal(at) { const d = new Date(at), pad = (n) => String(n).padStart(2, '0'); return hlSchedYmd(d) + 'T' + pad(d.getHours()) + ':' + pad(d.getMinutes()); }
  const remindPresets = () => [
    ['none', tr('evtRemindNone')],
    ['0', tr('evtRemindStart')],
    ['15', tr('evtRemind15m')],
    ['60', tr('evtRemind1h')],
    ['1440', tr('evtRemind1d')],
    ['custom', tr('evtRemindCustom')],
  ];
  function eventRemindKey(cur) {
    if (!cur?.remind) return 'none';
    const b = cur.remind.beforeMinutes;
    if (b === 0 || b === 15 || b === 60 || b === 1440) return String(b);
    return 'custom';
  }
  function activeTopics() {
    const topics = ui.topicCatalog().filter((t) => ui.hostsWork(t) || (ui.away(t.id) && !ui.cant(t.id, 'schedule.create'))).map((t) => [t.id, ui.topicPath(t.id).map((x) => x.title).join(' › ')]);
    topics.sort((a, b) => a[1].localeCompare(b[1]));
    return topics;
  }
  function tagPane(fields, pane) {
    return pane ? fields.map(function (f) { return Object.assign({ pane: pane }, f); }) : fields;
  }
  /* A task that only sends its content to its own topic: shown as plain content and recipients, not as an operation. */
  const MESSAGE_ARGS = ['id', 'content', 'targets', 'fromThread'];
  const isMessage = (task) => task?.op === 'schedule.remind' && !!task.topicId && task.args?.id === task.topicId
    && Object.keys(task.args).every((name) => MESSAGE_ARGS.includes(name));
  const jsonText = (value) => JSON.stringify(value, null, 2);
  /* What the task form holds beside its plain inputs: the recipients, the weekdays, and the operations and the condition,
     each a piece of JSON shown as a chip that opens its editor. */
  function taskDraft(cur) {
    const ops = !cur || isMessage(cur) ? [] : cur.steps?.length ? cur.steps : [{ op: cur.op, args: cur.args ?? {} }];
    return {
      targets: [...((isMessage(cur) ? cur.args.targets : cur?.notify?.targets) || [])],
      days: [1, 2, 3, 4, 5, 6, 0].map((n) => ({ v: n, label: tr('weekdayName', wd(n)), active: !!cur?.when.days?.includes(n) })),
      ops: ops.map((value) => ({ text: jsonText(value) })),
      cond: cur?.notify?.when ? [{ text: jsonText(cur.notify.when) }] : [],
    };
  }
  const ENTRY = {
    ops: { max: 5, label: 'fldOps', help: 'helpOps', add: 'addOp', blank: { op: '', args: {} } },
    cond: { max: 1, label: 'fldCond', help: 'helpCond', add: 'addCond', blank: { path: '', truthy: true } },
  };
  const entryId = (kind, i) => 'hl-sch-' + kind + '-' + i;
  function entryLabel(kind, text) {
    let value;
    try { value = JSON.parse(text); } catch { return ui.line(text, 60) || tr('entryBlank'); }
    if (kind === 'ops') return [value?.as, value?.op || tr('entryBlank')].filter(Boolean).join(' · ');
    return JSON.stringify(value);
  }
  /* The entries of one kind as chips with a plus to add one, then the editors of those that are open. */
  function entryFields(kind, draft) {
    const spec = ENTRY[kind], list = draft[kind], waits = kind === 'cond' && !draft.ops.length;
    return [{
      label: tr(spec.label), help: tr(spec.help), waits, full: list.length >= spec.max,
      entries: list.map((entry, i) => ({ i, kind, label: entry.open ? tr('entryOpen') : entryLabel(kind, entry.text) })),
      control: { type: 'box', variant: 'inline', blocks: [
        { type: 'each', from: '@entries', blocks: [
          { type: 'chip', label: '@label', ellip: true, tip: tr('entryEdit'), act: ui.key('hlSchedEntryOpen'), args: { kind: '@kind', i: '@i' },
            x: { act: ui.key('hlSchedEntryRemove'), args: { kind: '@kind', i: '@i' }, label: tr('entryRemove') } },
        ] },
        { type: 'button', when: '!@full', icon: 'plus', iconOnly: true, label: tr(spec.add), disabled: '@waits', tip: waits ? tr('condWaits') : undefined,
          act: ui.key('hlSchedEntryAdd'), args: { kind } },
      ] },
    }, ...list.flatMap((entry, i) => entry.open
      ? [{ id: entryId(kind, i), entry, aria: tr(spec.label), value: entry.text, area: true, mono: true, rows: 4 }] : [])];
  }
  /* The text to send. An operation can do without one: until there is something to send it is a plus like the entries. */
  function textField(draft, value) {
    const ops = draft.ops.length > 0;
    if (value) draft.textOpen = true;   /* once it held something the field stays, so emptying it is kept */
    const head = { label: tr('fldContent'), help: tr(ops ? 'helpContentOp' : 'helpContent') };
    if (ops && !draft.textOpen && !draft.cond.length && !draft.targets.length) {
      return { ...head, control: { type: 'button', icon: 'plus', iconOnly: true, label: tr('addContent'), act: ui.key('hlSchedTextOpen') } };
    }
    return { ...head, id: 'hl-sch-content', value, req: !ops, area: true, rows: 3 };
  }
  function buildTaskSpec({ cur, draft, carry = {}, topics, pane }) {
    const w = cur?.when;
    const held = function (id, fallback) { return carry[id] !== undefined ? carry[id] : fallback; };
    const kind = held('hl-sch-kind', !w ? 'once' : w.kind === 'daily' ? (w.days ? 'weekly' : 'daily') : w.kind);
    const topic = held('hl-sch-topic', cur ? cur.topicId || '' : ui.topic()?.id || '');
    /* The owner can always be reached; members when the topic admits them. */
    const pool = [ui.owner(), ...ui.members().filter((m) => m.canReceive && ui.topicWorksHere(topic, m))].map((m) => m.id);
    /* An operation has its own optional note right below it on create and edit alike; a plain reminder only shows a title field if it already had one. */
    const about = draft.ops.length || cur?.about
      ? [{ id: 'hl-sch-about', label: tr(draft.ops.length ? 'fldOpAbout' : 'fldTitle'), help: tr('helpAbout'), value: held('hl-sch-about', cur?.about || '') }]
      : [];
    const bindings = cur?.key ? [] : [
      textField(draft, held('hl-sch-content', (isMessage(cur) ? cur.args.content : cur?.notify?.content) || '')),
      ...(draft.ops.length ? [] : about),
      ...entryFields('ops', draft),
      ...(draft.ops.length ? about : []),
      ...entryFields('cond', draft),
      { id: 'hl-sch-targets', label: tr('fldTargets'), help: tr('helpTargets'), pool, picked: draft.targets,
        control: { type: 'select', variant: 'member', multi: true, id: '@id', label: '@label', from: '@pool', value: '@picked', act: ui.key('hlSchedTarget') } },
      { id: 'hl-sch-ref', label: tr('fldRef'), value: held('hl-sch-ref', cur?.ref || '') },
      { id: 'hl-sch-topic', label: tr('fldTopic'), value: topic, options: [['', tr('global')], ...topics] },
    ];
    /* A new one-off: on the day chosen on the calendar when that is still to come, else an hour from now. */
    const at = w && w.kind === 'once' ? hlSchedLocal(w.at) : HLS.day && HLS.day > hlSchedYmd(new Date()) ? HLS.day + 'T09:00' : hlSchedLocal(Date.now() + 3600000);
    const hours = w && w.kind === 'every' && w.minutes % 60 === 0;
    const when = kind === 'once' ? [{ id: 'hl-sch-at', label: tr('fldTime'), type: 'datetime-local', value: held('hl-sch-at', at), req: true }]
      : kind === 'every' ? [{ id: 'hl-sch-n', label: tr('fldEvery'), type: 'number', min: 1, value: held('hl-sch-n', w && w.kind === 'every' ? String(hours ? w.minutes / 60 : w.minutes) : '60'), req: true }, { id: 'hl-sch-unit', label: tr('fldUnit'), options: [['1', tr('unitMin')], ['60', tr('unitHour')]], value: held('hl-sch-unit', hours ? '60' : '1'), help: tr(cur ? 'helpEveryEdit' : 'helpEveryNew') }]
        : (kind === 'weekly' ? [{ label: tr('fldWeekdays'), req: true, days: draft.days, control: { type: 'seg', options: '@days', label: '@label', act: ui.key('hlSchedWeekday') } }] : [])
          .concat([{ id: 'hl-sch-time', label: tr('fldAtTime'), type: 'time', value: held('hl-sch-time', w && w.kind === 'daily' ? w.time : '09:00'), req: true, help: tr('helpTz') }]);
    const fields = tagPane([...bindings, { id: 'hl-sch-kind', label: tr('fldWhen'), options: schedKinds(), value: kind }, ...when], pane);
    const stop = function (why) { throw new Error(why); };
    const readEntries = function (name, error) {
      fields.forEach(function (f) { if (f.entry) f.entry.text = f.value; });
      return draft[name].map(function (entry) {
        let value;
        try { value = JSON.parse(entry.text); } catch { return stop(tr(error)); }
        return value && typeof value === 'object' && !Array.isArray(value) ? value : stop(tr(error));
      });
    };
    /* At its time a task runs its operations, checks the condition on what they returned, then sends the content to the
       recipients. Without operations sending the content is the operation itself (schedule.remind). */
    const readBinding = function () {
      const content = ui.val('hl-sch-content'), topicId = ui.val('hl-sch-topic') || null;
      const targets = draft.targets.filter((id) => pool.includes(id));
      const ops = readEntries('ops', 'errOps'), [when] = readEntries('cond', 'errCond');
      if (ops.some((one) => typeof one.op !== 'string' || !one.op.trim())) return stop(tr('errOp'));
      if (when && !ops.length) return stop(tr('condWaits'));
      if (!ops.length && !content) return stop(tr('errContent'));
      const sends = !ops.length || !!(content || targets.length || when);
      if (sends && !topicId) return stop(tr('errSendTopic'));
      const message = Object.assign(content ? { content } : {}, targets.length ? { targets } : {});
      const aboutVal = about.length ? ui.val('hl-sch-about') : undefined;
      const body = { ref: ui.val('hl-sch-ref'), topicId, ...(cur?.about || aboutVal ? { about: aboutVal } : {}) };
      /* Where a message links back to belongs to the topic it was set up in. */
      const kept = (from) => from?.fromThread && cur.topicId === topicId ? { fromThread: from.fromThread } : {};
      if (!ops.length) Object.assign(body, { op: 'schedule.remind', args: { id: topicId, ...message, ...(isMessage(cur) ? kept(cur.args) : {}) } });
      else if (ops.length === 1 && !ops[0].as) Object.assign(body, { op: ops[0].op, args: ops[0].args ?? {} });
      else body.steps = ops.map((one, i) => ({ ...one, as: one.as || 'step' + (i + 1) }));
      if (ops.length && sends) body.notify = { ...(when ? { when } : {}), ...message, ...kept(cur?.notify), ...(cur?.notify?.includeResult === false ? { includeResult: false } : {}) };
      else if (cur?.notify) body.notify = null;
      return body;
    };
    return {
      fields,
      on: function () {
        let rule, same = false;   /* a rule that was not touched is not sent: the task keeps the time it is due next */
        if (kind === 'once') { const v = ui.val('hl-sch-at'), t = Date.parse(v); if (!t) return false; rule = { kind: 'once', at: t }; same = !!w && w.kind === 'once' && hlSchedLocal(w.at) === v; }
        else if (kind === 'every') { const n = Number(ui.val('hl-sch-n')) * Number(ui.val('hl-sch-unit')); if (!(n >= 1)) return stop(tr('errInterval')); rule = { kind: 'every', minutes: n }; same = !!w && w.kind === 'every' && w.minutes === n; }
        else {
          const days = draft.days.filter((d) => d.active).map((d) => d.v).sort();
          if (kind === 'weekly' && !days.length) return stop(tr('errWeekdays'));
          rule = Object.assign({ kind: 'daily', time: ui.val('hl-sch-time') }, kind === 'weekly' && days.length < 7 ? { days: days } : {});
          same = !!w && w.kind === 'daily' && w.time === rule.time && JSON.stringify(w.days || null) === JSON.stringify(rule.days || null);
        }
        const body = Object.assign(same ? {} : { when: rule }, cur?.key ? {} : readBinding());
        return ui.save((cur ? ui.request('PATCH', ui.apiPath('/api/schedule/tasks/:id', { id: cur.id }), body) : ui.request('POST', '/api/schedule/tasks', body)).then(function () { HLS.dialog = null; }));
      },
    };
  }
  function buildEventSpec({ cur, carry = {}, topics, pane }) {
    const held = function (id, fallback) { return carry[id] !== undefined ? carry[id] : fallback; };
    const mode = held('hl-evt-mode', cur ? (cur.allDay ? 'allDay' : 'timed') : 'allDay');
    const chosenDay = HLS.day || hlSchedYmd(new Date());
    const initRemind = eventRemindKey(cur);
    const remind = held('hl-evt-remind', initRemind);
    const timeFields = mode === 'allDay'
      ? [
        { id: 'hl-evt-start-date', label: tr('fldStartDate'), type: 'date', value: held('hl-evt-start-date', cur?.allDay ? cur.startDate : chosenDay), req: true },
        { id: 'hl-evt-end-date', label: tr('fldEndDate'), type: 'date', value: held('hl-evt-end-date', cur?.allDay ? cur.endDate : chosenDay), req: true },
      ]
      : [
        { id: 'hl-evt-start', label: tr('fldStartTime'), type: 'datetime-local', value: held('hl-evt-start', cur && !cur.allDay ? hlSchedLocal(cur.start) : chosenDay + 'T09:00'), req: true },
        { id: 'hl-evt-end', label: tr('fldEndTime'), type: 'datetime-local', value: held('hl-evt-end', cur && !cur.allDay ? hlSchedLocal(cur.end) : chosenDay + 'T10:00'), req: true },
      ];
    const remindFields = remind === 'custom'
      ? [{ id: 'hl-evt-remind-at', label: tr('fldEvtRemindAt'), type: 'datetime-local', value: held('hl-evt-remind-at', cur?.remind ? hlSchedLocal(cur.remind.at) : chosenDay + 'T09:00'), req: true }]
      : [];
    return {
      fields: tagPane([
        { id: 'hl-evt-title', label: tr('fldEvtTitle'), value: held('hl-evt-title', cur?.title || ''), req: true },
        { id: 'hl-evt-mode', label: tr('fldEvtMode'), options: [['allDay', tr('evtModeAllDay')], ['timed', tr('evtModeTimed')]], value: mode },
        ...timeFields,
        { id: 'hl-evt-remind', label: tr('fldEvtRemind'), options: remindPresets(), value: remind },
        ...remindFields,
        { id: 'hl-evt-topic', label: tr('fldTopic'), value: held('hl-evt-topic', cur ? cur.topicId || '' : ui.topic()?.id || ''), options: [['', tr('global')], ...topics] },
        { id: 'hl-evt-ref', label: tr('fldRef'), value: held('hl-evt-ref', cur?.ref || '') },
        { id: 'hl-evt-note', label: tr('fldEvtNote'), value: held('hl-evt-note', cur?.note || ''), area: true, rows: 3 },
      ], pane),
      on: function () {
        const stop = function (why) { throw new Error(why); };
        const title = ui.val('hl-evt-title').trim();
        if (!title) return stop(tr('errEvtTitle'));
        const body = {
          title,
          topicId: ui.val('hl-evt-topic') || null,
          ref: ui.val('hl-evt-ref').trim(),
          note: ui.val('hl-evt-note').trim(),
        };
        if (mode === 'allDay') {
          const startDate = ui.val('hl-evt-start-date'), endDate = ui.val('hl-evt-end-date') || startDate;
          if (!startDate || !endDate || endDate < startDate) return stop(tr('errEvtDates'));
          Object.assign(body, { allDay: true, startDate, endDate });
        } else {
          const start = Date.parse(ui.val('hl-evt-start')), end = Date.parse(ui.val('hl-evt-end'));
          if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return stop(tr('errEvtTimes'));
          Object.assign(body, { allDay: false, start, end });
        }
        const remindVal = ui.val('hl-evt-remind');
        const keepExistingRemind = cur && remindVal === initRemind && (remindVal !== 'custom' || hlSchedLocal(cur.remind.at) === ui.val('hl-evt-remind-at'));
        if (!keepExistingRemind) {
          if (remindVal === 'none') {
            if (cur?.remind) body.remind = null;
          } else if (remindVal === 'custom') {
            const at = Date.parse(ui.val('hl-evt-remind-at'));
            if (!Number.isFinite(at)) return stop(tr('errEvtRemindAt'));
            body.remind = { at };
          } else {
            body.remind = { beforeMinutes: Number(remindVal) };
          }
        }
        return ui.save((cur ? ui.request('PATCH', ui.apiPath('/api/schedule/events/:id', { id: cur.id }), body) : ui.request('POST', '/api/schedule/events', body)).then(function () { HLS.dialog = null; }));
      },
    };
  }
  /* The open form: `build(carry)` gives its fields and what confirming does, from the values typed so far. */
  function openForm(head, build, draft) {
    if (!ui.hasTopicCatalog()) return ui.readTopicCatalog().then(() => openForm(head, build, draft), ui.fail);
    HLS.dialog = { build, draft };
    ui.dialog({ ok: tr('save'), danger: false, wide: true, ...head, ...build({}) });
  }
  function redrawForm() {
    const open = ui.dialogState();
    if (!open || !HLS.dialog) return;
    ui.syncDialog();
    const carry = {};
    open.fields.forEach(function (f) {
      if (f.entry) f.entry.text = f.value;
      else if (f.id && !f.control) carry[f.id] = f.value;
    });
    Object.assign(open, HLS.dialog.build(carry));
    ui.render([]);
  }
  function hlSchedCreateDialog(pane) {
    const draft = taskDraft(), panes = { cur: pane, items: [{ v: 'event', label: tr('paneEvent') }, { v: 'task', label: tr('paneTask') }] };
    return openForm({ title: tr('dlgNewTitle'), ok: tr('create'), panes }, function (carry) {
      const topics = activeTopics(), event = buildEventSpec({ carry, topics, pane: 'event' }), task = buildTaskSpec({ draft, carry, topics, pane: 'task' });
      return { fields: [...event.fields, ...task.fields], on: function () { return (panes.cur === 'task' ? task : event).on(); } };
    }, draft);
  }
  function hlSchedForm({ task: cur }) {
    if (!cur) return hlSchedCreateDialog('task');
    const draft = taskDraft(cur);
    return openForm({ title: tr('dlgEditTitle'), text: cur.key ? taskTitle(cur) : '' }, function (carry) { return buildTaskSpec({ cur, draft, carry, topics: activeTopics() }); }, draft);
  }
  function hlSchedEventForm({ event: cur }) {
    if (!cur) return hlSchedCreateDialog('event');
    return openForm({ title: tr('dlgEvtEditTitle') }, function (carry) { return buildEventSpec({ cur, carry, topics: activeTopics() }); });
  }
  /* The form's own controls work on the draft of the form that is open; the fields draw from it. */
  const draftOf = function () { return HLS.dialog?.draft; };
  actions.hlSchedTarget = function ({ id }) {
    const targets = draftOf().targets, at = targets.indexOf(id);
    if (at < 0) targets.push(id); else targets.splice(at, 1);
    redrawForm();
  };
  actions.hlSchedWeekday = function ({ v }) {
    const day = draftOf().days.find((d) => d.v === Number(v));
    day.active = !day.active;
    redrawForm();
  };
  actions.hlSchedTextOpen = function () { draftOf().textOpen = true; redrawForm(); ui.focusField('hl-sch-content'); };
  actions.hlSchedEntryOpen = function ({ kind, i }) {
    const entry = draftOf()[kind][i];
    entry.open = !entry.open;
    redrawForm();
    if (entry.open) ui.focusField(entryId(kind, i));
  };
  actions.hlSchedEntryAdd = function ({ kind }) {
    const list = draftOf()[kind];
    actions.hlSchedEntryOpen({ kind, i: list.push({ text: jsonText(ENTRY[kind].blank) }) - 1 });
  };
  actions.hlSchedEntryRemove = function ({ kind, i }) { draftOf()[kind].splice(Number(i), 1); redrawForm(); };
  actions.hlSchedNew = function () { hlSchedCreateDialog('event'); };
  actions.hlSchedEdit = hlSchedForm;
  actions.hlSchedEventNew = function () { hlSchedCreateDialog('event'); };
  actions.hlSchedEventEdit = hlSchedEventForm;
  actions.hlSchedEventRemove = function (d) {
    const ev = (HLS.shown?.events || []).find(function (x) { return x.id === d.id; }); if (!ev) return;
    ui.dialog({ title: tr('dlgEvtDelTitle'), text: tr('dlgEvtDelText', ev.title), ok: tr('delete'), on: function () { return ui.save(ui.request('DELETE', ui.apiPath('/api/schedule/events/:id', { id: ev.id }))); } });
  };
  const REDRAWS = ['hl-sch-kind', 'hl-sch-topic', 'hl-evt-mode', 'hl-evt-remind'];
  document.addEventListener('change', function (e) { if (REDRAWS.includes(e.target?.id)) redrawForm(); }, { signal: ui.signal });


  /* The run pane beside a topic lists that topic's enabled tasks, from the task list pushed for that topic. */
  let runTopicId = '', runTasks = [];
  function upcomingScope() { return runTopicId ? hlSchedScopeOf({ topic: runTopicId }) : null; }
  function showUpcoming() {
    const topicId = runTopicId;
    runTasks = topicId ? taskList.list(upcomingScope()).filter(function (task) { return task.topicId === topicId && task.enabled; }) : [];
    if (ui.shown('run')) ui.render('hlScheduleRun');
  }
  function updateUpcoming() {
    const open = ui.shown('run') ? (ui.topic()?.id || '') : '', topicId = open && !(ui.away(open) && ui.cant(open, 'schedule.tasks')) ? open : '';
    if (topicId === runTopicId) return;
    runTopicId = topicId;
    runTasks = [];
    if (topicId) taskList.load(upcomingScope()).then(function () { if (!ui.signal.aborted && runTopicId === topicId) showUpcoming(); }, function () {});
  }
  function update() {
    updateUpcoming();
    /* Start reads after the page or pane is visible. A model may also be sampled while it is being replaced. */
    const seen = ui.shown('schedule') ? JSON.stringify(hlSchedAsks()) : '';
    if (seen === HLS.seen) return;
    HLS.seen = seen;
    if (seen) hlSchedRead().catch(ui.fail);
  }
  models.hlScheduleRun = function () {
    const curId = ui.topic()?.id || '';
    const today = SCHED_DAY.get('today') || hlSchedYmd(new Date());
    const tasks = (runTopicId && runTopicId === curId ? runTasks : []).map(function (task) {
      const { go, canGo, goLabel } = topicMeta(task);
      return { id: task.id, title: taskTitle(task),
        sub: [task.title && taskOpLabel(task), task.when.kind === 'once' ? '' : task.rule, tr('nextAt', hlSchedWhen(task.next, today))].filter(Boolean).join(' · '),
        go, canGo, goLabel };
    });
    return { tasks: tasks, hasTasks: !!tasks.length };
  };
  return {
    models, actions, changes, inputs, update,
    dispose() {}
  };
}
