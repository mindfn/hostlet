export default function (ui) {
  const models = {}, actions = {}, inputs = {}, changes = {};
  const tr = ui.t;
  /* 日程: manage calendar events, timed tasks and see the selected day's finished runs. */
  const HLS = { mode: ui.store.get('schedMode', 'month'), anchor: Date.now(), day: '', days: {}, marks: [], highlights: [], shown: null, tasks: [], seen: '' };
  function hlSchedYmd(d) { return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); }
  function hlSchedDate(ymd) { const p = ymd.split('-'); return new Date(+p[0], +p[1] - 1, +p[2], 12); }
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
  const scopedRead = function (path) { return function (scope) { return ui.request('GET', path + '?' + scope); }; };
  const taskList = ui.resource('schedule.tasks', { scoped: true, read: scopedRead('/api/schedule/tasks') });
  const daysList = ui.resource('schedule.days', { scoped: true, key: function (d) { return d.date; }, read: scopedRead('/api/schedule/days') });
  const dayList = ui.resource('schedule.day', { scoped: true, key: function (d) { return d.date; }, read: function (scope) { return ui.request('GET', '/api/schedule/day?' + scope).then(function (day) { return [day]; }); } });
  const HLS_SCOPES = { tasks: null, days: null, day: null };
  const pageHolds = function (which) { return function (scope) { return ui.shown('schedule') && HLS_SCOPES[which] === scope; }; };
  daysList.hold(pageHolds('days'));
  dayList.hold(pageHolds('day'));
  taskList.hold(function (scope) { return (ui.shown('schedule') && HLS_SCOPES.tasks === scope) || (ui.shown('run') && scope === upcomingScope()); });
  /* What the page shows, from what is held for the queries it shows now. */
  function hlSchedApply() {
    if (HLS_SCOPES.tasks === null) return;   /* the page has not been shown yet */
    HLS.tasks = taskList.list(HLS_SCOPES.tasks); HLS.days = {}; HLS.marks = []; HLS.highlights = []; HLS.shown = dayList.list(HLS_SCOPES.day)[0] || null;
    daysList.list(HLS_SCOPES.days).forEach(function (d) {
      HLS.days[d.date] = d;
      const at = hlSchedDate(d.date).getTime();
      for (let i = d.tasks; i > 0; i--) HLS.marks.push({ at: at });
      if (d.events > 0) HLS.highlights.push({ at: at, count: d.events, span: d.span || 'single' });
    });
    ui.render();
  }
  [taskList, daysList, dayList].forEach(function (list) {
    list.on(function (_items, _change, scope) {
      if (ui.signal.aborted) return;
      if (scope === HLS_SCOPES.tasks || scope === HLS_SCOPES.days || scope === HLS_SCOPES.day) hlSchedApply();
      if (list === taskList && scope === upcomingScope()) showUpcoming();
    });
  });
  /* The page now shows other queries (another month, day or search): hold those, showing them once read. */
  function hlSchedRead() {
    const span = hlSchedSpan(), day = HLS.day || (HLS.day = hlSchedYmd(new Date()));
    const only = hlSchedParams();
    HLS_SCOPES.tasks = hlSchedScopeOf(only);
    HLS_SCOPES.days = hlSchedScopeOf(Object.assign({ from: hlSchedYmd(span[0]), to: hlSchedYmd(span[1]) }, only));
    HLS_SCOPES.day = hlSchedScopeOf(Object.assign({ date: day }, only));
    const want = [taskList.load(HLS_SCOPES.tasks), daysList.load(HLS_SCOPES.days), dayList.load(HLS_SCOPES.day)];
    hlSchedApply();
    return Promise.all(want).then(hlSchedApply);
  }
  const wd = (n) => tr('wd' + n);
  const taskOpLabel = (task) => task.op || (task.steps?.length ? tr('stepsLabel', task.steps.length, task.steps.map((s) => s.as).join(', ')) : '');
  const taskTitle = (task) => task.about || taskOpLabel(task);
  const taskTopic = (task) => task.topicId ? ui.topicRef(task.topicId)?.title || tr('deletedTopic') : '';
  const goes = (item) => {
    const go = item.open || item.ref || (item.topicId && ui.topicRef(item.topicId) ? 'chat-' + item.topicId : '');
    return { go, canGo: !!go, goLabel: go && tr('goAddress', go) };
  };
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
    const today = hlSchedYmd(new Date()), day = HLS.day || today, d = hlSchedDate(day), a = new Date(HLS.anchor), span = hlSchedSpan();
    const ls = ui.search.value('schedule', { defaultScope: false });
    const runs = HLS.shown?.date === day ? HLS.shown.ran : [], narrowed = !!(hlSchedScope() !== 'all' || (ls.q || '').trim());
    const dayEvents = HLS.shown?.date === day ? (HLS.shown.events || []) : [];
    const formatArgs = (args) => args && typeof args === 'object' && (Array.isArray(args) ? args.length : Object.keys(args).length) ? JSON.stringify(args, null, 2) : '';
    const events = dayEvents.map(function (ev) {
      const state = !ev.remind ? tr('evtNoRemind')
        : ev.remindState === 'failed' ? tr('evtRemindFailed')
        : ev.remindState === 'sent' ? tr('evtRemindSent')
        : tr('evtRemindAt', hlSchedWhen(ev.remind.at));
      return {
        id: ev.id, rowKey: 'evt:' + ev.id, isEvent: true, isTask: false,
        title: ev.title, event: ev, on: false, running: false,
        bad: ev.remindState === 'failed', error: ev.remind?.error || '',
        state: state,
        sub: [tr('evtTag'), ev.spanText, ev.note, taskTopic(ev), ev.source].filter(Boolean).join(' · '),
        ...goes(ev),
      };
    });
    const items = runs.map(function (r) {
      const dueStr = (hlSchedYmd(new Date(r.due)) === day ? '' : hlSchedYmd(new Date(r.due)) + ' ') + ui.formatHm(r.due);
      const goInfo = goes(r);
      const topicName = taskTopic(r);
      const opLabel = taskOpLabel(r);
      const stepsSummary = r.stepsResult?.length
        ? r.stepsResult.map((s) => `${s.as}(${s.op}): ${s.ok ? tr('stepOk') : (s.error || tr('outfailed'))}`).join(' → ')
        : '';
      const kv = [
        r.about ? { k: tr('kvAbout'), v: r.about } : null,
        { k: tr('kvOp'), v: opLabel },
        stepsSummary ? { k: tr('kvSteps'), v: stepsSummary } : null,
        topicName ? { k: tr('kvTopic'), v: topicName } : null,
        { k: tr('kvTime'), v: hlSchedWhen(r.at) },
        r.late ? { k: tr('kvDue'), v: hlSchedWhen(r.due) } : null,
        { k: tr('kvTrigger'), v: tr(r.manual ? 'triggerManual' : 'triggerAuto') },
        { k: tr('kvStatus'), v: tr('out' + r.outcome) },
        r.notified !== undefined ? { k: tr('kvNotify'), v: tr(r.notified ? 'notifySent' : 'notifySilent') } : null,
        r.error ? { k: tr('kvError'), v: r.error } : null,
        goInfo.go ? { k: tr('kvGo'), v: goInfo.go } : null,
      ].filter(Boolean);
      return { id: r.id, at: r.at, key: r.id, title: ui.formatHm(r.at) + '　' + taskTitle(r), bad: r.outcome === 'failed',
        state: tr('out' + r.outcome),
        sub: [r.error, r.notified === true ? tr('notifySent') : r.notified === false ? tr('notifySilent') : '', topicName, r.about && opLabel, r.manual ? tr('manualRun') : '', r.late ? tr('lateRun', dueStr) : '', r.missed ? tr('missedRuns', r.missed) : ''].filter(Boolean).join(' · '),
        kv: kv, argsText: formatArgs(r.steps?.length ? r.steps : r.args), ...goInfo };
    }).sort(function (x, y) { return x.at - y.at; });
    const dayHead = tr('dayTitle', d.getMonth() + 1, d.getDate(), wd(d.getDay())) + (day === today ? tr('todayTag') : '');
    const taskRows = HLS.tasks.map(function (t) {
      const running = !!t.running;
      const error = !running && !t.enabled && t.last?.error;
      const state = running ? tr('outrunning')
        : t.enabled ? tr('waitingNext', hlSchedWhen(t.next))
        : t.last ? tr('disabledLast', hlSchedWhen(t.last.at), tr('out' + t.last.outcome))
        : tr('disabled');
      return { id: t.id, rowKey: 'task:' + t.id, isEvent: false, isTask: true,
        title: taskTitle(t), on: t.enabled, task: t,
        running: running, bad: !!error, error: error,
        state: state,
        sub: [error, t.about && taskOpLabel(t), t.notifySummary ? tr('notifyWhen', t.notifySummary) : '', t.when.kind === 'once' ? tr('once') : t.rule, taskTopic(t)].filter(Boolean).join(' · '),
        ...goes(t) };
    });
    return {
      title: HLS.mode === 'week' ? tr('weekSpan', span[0].getMonth() + 1, span[0].getDate(), span[1].getMonth() + 1, span[1].getDate()) : tr('monthTitle', a.getFullYear(), a.getMonth() + 1),
      mode: HLS.mode, modes: [{ v: 'week', label: tr('modeWeek') }, { v: 'month', label: tr('modeMonth') }],
      search: { key: 'schedule', inputId: 'hl-sched-q', placeholder: tr('s04'), types: [], defaultScope: false },
      calendar: { anchor: HLS.anchor, value: d.getTime(), today: Date.now(), mode: HLS.mode, marks: HLS.marks, highlights: HLS.highlights, act: ui.key('hlSchedDay'), args: {} },
      dayTitle: dayHead + tr('dayRunsSuffix'),
      items: items, hasItems: items.length > 0,
      none: !items.length, noneText: tr(narrowed ? 'noneFiltered' : 'noneFinished'),
      tasks: [...events, ...taskRows],
      tasksEmpty: narrowed ? tr('tasksEmptyFiltered') : tr('tasksEmptyAll')
    };
  };
  function hlSchedWhen(at) { const d = new Date(at), today = hlSchedYmd(new Date()) === hlSchedYmd(d); return today ? tr('whenToday', ui.formatHm(at)) : tr('whenDate', d.getMonth() + 1, d.getDate(), ui.formatHm(at)); }
  changes.hlSchedMode = function (e) { const v = e.target.value; HLS.mode = v; ui.store.set('schedMode', v); if (HLS.day) HLS.anchor = hlSchedDate(HLS.day).getTime(); hlSchedRead().catch(ui.fail); ui.render(); };
  /* A day is chosen: its list is read. A day of the month before or after, chosen on the month's page, turns the page to it. */
  actions.hlSchedDay = function (d) { const at = new Date(+d.v); HLS.day = hlSchedYmd(at); if (at.getMonth() !== new Date(HLS.anchor).getMonth() || HLS.mode === 'week') HLS.anchor = at.getTime(); hlSchedRead().catch(ui.fail); ui.render(); };
  /* The page before or after (a month or a week), or back to today. */
  actions.hlSchedMove = function (d) {
    const a = new Date(HLS.anchor), by = +d.v;
    if (!by) { HLS.anchor = Date.now(); HLS.day = hlSchedYmd(new Date()); }
    else HLS.anchor = (HLS.mode === 'week' ? new Date(a.getFullYear(), a.getMonth(), a.getDate() + 7 * by, 12) : new Date(a.getFullYear(), a.getMonth() + by, 1, 12)).getTime();
    hlSchedRead().catch(ui.fail); ui.render();
  };
  actions.hlSchedToggle = function ({ id }, control) {
    // The shared switch sets its checked state before invoking the action.
    const enabled = control.getAttribute('aria-checked') === 'true';
    return ui.request('PATCH', '/api/schedule/tasks/' + id, { enabled }).catch(ui.fail);
  };
  actions.hlSchedRun = function (d) { ui.request('POST', '/api/schedule/tasks/' + d.id + '/run').catch(ui.fail); };
  actions.hlSchedRemove = function (d) {
    const t = HLS.tasks.find(function (x) { return x.id === d.id; }); if (!t) return;
    ui.dialog({ title: tr('dlgDelTitle'), text: tr('dlgDelText', taskTitle(t)), ok: tr('delete'), on: function () { return ui.save(ui.request('DELETE', '/api/schedule/tasks/' + t.id)); } });
  };
  actions.hlSchedRunRemove = function (d) {
    const r = (HLS.shown?.ran || []).find(function (x) { return x.id === d.id; }); if (!r) return;
    ui.dialog({ title: tr('dlgDelRunTitle'), text: tr('dlgDelRunText', taskTitle(r)), ok: tr('delete'), on: function () { return ui.save(ui.request('DELETE', '/api/schedule/runs/' + r.id)); } });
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
    const topics = ui.topicCatalog().filter((t) => t.archivedAt == null).map((t) => [t.id, ui.topicPath(t.id).map((x) => x.title).join(' › ')]);
    topics.sort((a, b) => a[1].localeCompare(b[1]));
    return topics;
  }
  function tagPane(fields, pane) {
    return pane ? fields.map(function (f) { return Object.assign({ pane: pane }, f); }) : fields;
  }
  function buildTaskSpec({ cur, carry = {}, topics, pane }) {
    const w = cur?.when;
    const held = function (id, fallback) { return carry[id] !== undefined ? carry[id] : fallback; };
    const kind = held('hl-sch-kind', !w ? 'once' : w.kind === 'daily' ? (w.days ? 'weekly' : 'daily') : w.kind);
    const execMode = held('hl-sch-exec', cur?.steps?.length ? 'steps' : 'single');
    const opFields = execMode === 'steps'
      ? [{ id: 'hl-sch-steps', label: tr('fldSteps'), value: held('hl-sch-steps', JSON.stringify(cur?.steps ?? [], null, 2)), area: true, mono: true, rows: 5, req: true, help: tr('helpSteps') }]
      : [
        { id: 'hl-sch-op', label: tr('fldOp'), value: held('hl-sch-op', cur?.op || ''), req: true },
        { id: 'hl-sch-args', label: tr('fldArgs'), value: held('hl-sch-args', JSON.stringify(cur?.args ?? {}, null, 2)), area: true, mono: true, rows: 4 },
      ];
    const bindings = cur?.key ? [] : [
      { id: 'hl-sch-exec', label: tr('fldExecMode'), options: [['single', tr('execSingle')], ['steps', tr('execSteps')]], value: execMode },
      ...opFields,
      { id: 'hl-sch-notify', label: tr('fldNotify'), value: held('hl-sch-notify', cur?.notify ? JSON.stringify(cur.notify, null, 2) : ''), area: true, mono: true, rows: 3, help: tr('helpNotify') },
      { id: 'hl-sch-about', label: tr('fldAbout'), value: held('hl-sch-about', cur?.about || '') },
      { id: 'hl-sch-ref', label: tr('fldRef'), value: held('hl-sch-ref', cur?.ref || '') },
      { id: 'hl-sch-topic', label: tr('fldTopic'), value: held('hl-sch-topic', cur ? cur.topicId || '' : ui.topic()?.id || ''), options: [['', tr('global')], ...topics] },
    ];
    /* A new one-off: on the day chosen on the calendar when that is still to come, else an hour from now. */
    const at = w && w.kind === 'once' ? hlSchedLocal(w.at) : HLS.day && HLS.day > hlSchedYmd(new Date()) ? HLS.day + 'T09:00' : hlSchedLocal(Date.now() + 3600000);
    const hours = w && w.kind === 'every' && w.minutes % 60 === 0;
    const when = kind === 'once' ? [{ id: 'hl-sch-at', label: tr('fldTime'), type: 'datetime-local', value: held('hl-sch-at', at), req: true }]
      : kind === 'every' ? [{ id: 'hl-sch-n', label: tr('fldEvery'), type: 'number', min: 1, value: held('hl-sch-n', w && w.kind === 'every' ? String(hours ? w.minutes / 60 : w.minutes) : '60'), req: true }, { id: 'hl-sch-unit', label: tr('fldUnit'), options: [['1', tr('unitMin')], ['60', tr('unitHour')]], value: held('hl-sch-unit', hours ? '60' : '1'), help: tr(cur ? 'helpEveryEdit' : 'helpEveryNew') }]
        : (kind === 'weekly' ? [1, 2, 3, 4, 5, 6, 0].map(function (n) { return { id: 'hl-sch-d' + n, check: tr('checkWeekday', wd(n)), checked: held('hl-sch-d' + n, !!(w && w.days && w.days.indexOf(n) >= 0)) }; }) : [])
          .concat([{ id: 'hl-sch-time', label: tr('fldAtTime'), type: 'time', value: held('hl-sch-time', w && w.kind === 'daily' ? w.time : '09:00'), req: true, help: tr('helpTz') }]);
    return {
      when: when,
      fields: tagPane([...bindings, { id: 'hl-sch-kind', label: tr('fldWhen'), options: schedKinds(), value: kind }, ...when], pane),
      submit: function () {
        const stop = function (why) { throw new Error(why); };
        let rule, same = false;   /* a rule that was not touched is not sent: the task keeps the time it is due next */
        if (kind === 'once') { const v = ui.val('hl-sch-at'), t = Date.parse(v); if (!t) return false; rule = { kind: 'once', at: t }; same = !!w && w.kind === 'once' && hlSchedLocal(w.at) === v; }
        else if (kind === 'every') { const n = Number(ui.val('hl-sch-n')) * Number(ui.val('hl-sch-unit')); if (!(n >= 1)) return stop(tr('errInterval')); rule = { kind: 'every', minutes: n }; same = !!w && w.kind === 'every' && w.minutes === n; }
        else {
          const days = [0, 1, 2, 3, 4, 5, 6].filter(function (n) { const el = document.getElementById('hl-sch-d' + n); return el && el.checked; });
          if (kind === 'weekly' && !days.length) return stop(tr('errWeekdays'));
          rule = Object.assign({ kind: 'daily', time: ui.val('hl-sch-time') }, kind === 'weekly' && days.length < 7 ? { days: days } : {});
          same = !!w && w.kind === 'daily' && w.time === rule.time && JSON.stringify(w.days || null) === JSON.stringify(rule.days || null);
        }
        const body = same ? {} : { when: rule };
        if (!cur?.key) {
          if (execMode === 'steps') {
            let steps;
            try { steps = JSON.parse(ui.val('hl-sch-steps') || '[]'); }
            catch { return stop(tr('errSteps')); }
            if (!Array.isArray(steps) || !steps.length) return stop(tr('errSteps'));
            body.steps = steps;
          } else {
            const op = ui.val('hl-sch-op');
            if (!op) return stop(tr('errOp'));
            let args;
            try { args = JSON.parse(ui.val('hl-sch-args') || '{}'); }
            catch { return stop(tr('errArgs')); }
            if (!args || typeof args !== 'object' || Array.isArray(args)) return stop(tr('errArgs'));
            Object.assign(body, { op, args });
          }
          const notifyRaw = ui.val('hl-sch-notify').trim();
          if (notifyRaw) {
            let notify;
            try { notify = JSON.parse(notifyRaw); }
            catch { return stop(tr('errNotify')); }
            if (!notify || typeof notify !== 'object' || Array.isArray(notify)) return stop(tr('errNotify'));
            body.notify = notify;
          } else if (cur?.notify) {
            body.notify = null;
          }
          Object.assign(body, { about: ui.val('hl-sch-about'), ref: ui.val('hl-sch-ref'), topicId: ui.val('hl-sch-topic') || null });
        }
        return ui.save((cur ? ui.request('PATCH', '/api/schedule/tasks/' + cur.id, body) : ui.request('POST', '/api/schedule/tasks', body)).then(function () { HLS.dialog = null; }));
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
      submit: function () {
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
        return ui.save((cur ? ui.request('PATCH', '/api/schedule/events/' + cur.id, body) : ui.request('POST', '/api/schedule/events', body)).then(function () { HLS.dialog = null; }));
      },
    };
  }
  function syncWeekdayChecks(when) {
    setTimeout(function () {
      when.forEach(function (f) { const el = f.check && document.getElementById(f.id); if (el) el.checked = !!f.checked; });
    }, 0);
  }
  function hlSchedCreateDialog({ pane = 'event', carry = {} } = {}) {
    if (!ui.hasTopicCatalog()) return ui.readTopicCatalog().then(() => hlSchedCreateDialog({ pane, carry }), ui.fail);
    const topics = activeTopics();
    const evSpec = buildEventSpec({ carry, topics, pane: 'event' });
    const taskSpec = buildTaskSpec({ carry, topics, pane: 'task' });
    const panes = { cur: pane, items: [{ v: 'event', label: tr('paneEvent') }, { v: 'task', label: tr('paneTask') }] };
    HLS.dialog = { kind: 'create' };
    ui.dialog({
      title: tr('dlgNewTitle'), ok: tr('create'), danger: false, wide: true,
      panes: panes,
      fields: [...evSpec.fields, ...taskSpec.fields],
      on: function () { return panes.cur === 'task' ? taskSpec.submit() : evSpec.submit(); },
    });
    if (pane === 'task') syncWeekdayChecks(taskSpec.when);
  }
  function hlSchedForm({ task: cur, carry = {} }) {
    if (!cur) return hlSchedCreateDialog({ pane: 'task', carry });
    if (!ui.hasTopicCatalog()) return ui.readTopicCatalog().then(() => hlSchedForm({ task: cur, carry }), ui.fail);
    const spec = buildTaskSpec({ cur, carry, topics: activeTopics() });
    HLS.dialog = { kind: 'task', task: cur };
    ui.dialog({
      title: tr('dlgEditTitle'), ok: tr('save'), danger: false, wide: true,
      text: cur?.key ? taskTitle(cur) : '',
      fields: spec.fields,
      on: spec.submit,
    });
    syncWeekdayChecks(spec.when);
  }
  function hlSchedEventForm({ event: cur, carry = {} }) {
    if (!cur) return hlSchedCreateDialog({ pane: 'event', carry });
    if (!ui.hasTopicCatalog()) return ui.readTopicCatalog().then(() => hlSchedEventForm({ event: cur, carry }), ui.fail);
    const spec = buildEventSpec({ cur, carry, topics: activeTopics() });
    HLS.dialog = { kind: 'event', event: cur };
    ui.dialog({
      title: tr('dlgEvtEditTitle'), ok: tr('save'), danger: false, wide: true,
      fields: spec.fields,
      on: spec.submit,
    });
  }
  function collectDialogCarry() {
    const carry = {};
    (ui.dialogState()?.fields || []).forEach(function (f) {
      if (!f.id) return;
      const el = document.getElementById(f.id);
      if (el) carry[f.id] = el.type === 'checkbox' ? el.checked : el.value;
      else if (f.check) carry[f.id] = !!f.checked;
      else if (f.value !== undefined) carry[f.id] = f.value;
    });
    return carry;
  }
  actions.hlSchedNew = function () { hlSchedCreateDialog({}); };
  actions.hlSchedEdit = hlSchedForm;
  actions.hlSchedEventNew = function () { hlSchedCreateDialog({ pane: 'event' }); };
  actions.hlSchedEventEdit = hlSchedEventForm;
  actions.hlSchedEventRemove = function (d) {
    const ev = (HLS.shown?.events || []).find(function (x) { return x.id === d.id; }); if (!ev) return;
    ui.dialog({ title: tr('dlgEvtDelTitle'), text: tr('dlgEvtDelText', ev.title), ok: tr('delete'), on: function () { return ui.save(ui.request('DELETE', '/api/schedule/events/' + ev.id)); } });
  };
  document.addEventListener('change', function (e) {
    const id = e.target?.id;
    const dlg = ui.dialogState();
    if (!dlg || !HLS.dialog) return;
    if (id !== 'hl-sch-kind' && id !== 'hl-sch-exec' && id !== 'hl-evt-mode' && id !== 'hl-evt-remind') return;
    const carry = collectDialogCarry();
    if (HLS.dialog.kind === 'create') hlSchedCreateDialog({ pane: dlg.panes?.cur || 'event', carry });
    else if (HLS.dialog.kind === 'task') hlSchedForm({ task: HLS.dialog.task, carry });
    else if (HLS.dialog.kind === 'event') hlSchedEventForm({ event: HLS.dialog.event, carry });
  }, { signal: ui.signal });


  /* The run pane beside a topic lists that topic's enabled tasks, from the task list pushed for that topic. */
  let runTopicId = '', runTasks = [];
  function upcomingScope() { return runTopicId ? hlSchedScopeOf({ topic: runTopicId }) : null; }
  function showUpcoming() {
    const topicId = runTopicId;
    runTasks = topicId ? taskList.list(upcomingScope()).filter(function (task) { return task.topicId === topicId && task.enabled; }) : [];
    ui.render();
  }
  function updateUpcoming() {
    const topicId = ui.shown('run') ? (ui.topic()?.id || '') : '';
    if (topicId === runTopicId) return;
    runTopicId = topicId;
    runTasks = [];
    if (topicId) taskList.load(upcomingScope()).then(function () { if (!ui.signal.aborted && runTopicId === topicId) showUpcoming(); }, function () {});
  }
  function update() {
    updateUpcoming();
    /* Start reads after the page or pane is visible. A model may also be sampled while it is being replaced. */
    const curRoute = ui.route();
    const seen = ui.shown('schedule') ? curRoute.route + ':' + curRoute.navSeq + ':' + JSON.stringify(hlSchedParams()) : '';
    if (seen === HLS.seen) return;
    HLS.seen = seen;
    if (seen) hlSchedRead().catch(ui.fail);
  }
  models.hlScheduleRun = function () {
    const curId = ui.topic()?.id || '';
    const tasks = (runTopicId && runTopicId === curId ? runTasks : []).map(function (task) {
      return { id: task.id, title: taskTitle(task),
        sub: [task.about && taskOpLabel(task), task.when.kind === 'once' ? '' : task.rule, tr('nextAt', hlSchedWhen(task.next))].filter(Boolean).join(' · '),
        ...goes(task) };
    });
    return { tasks: tasks, hasTasks: !!tasks.length };
  };
  return {
    models, actions, changes, inputs, update,
    dispose() {}
  };
}
