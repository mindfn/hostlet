export default function (ui) {
  let hooks = null;
  let promptMetrics = null;
  let stage = 0;
  let visible = false;
  const personaReads = new WeakMap();
  /* The injection points and latest prompt metrics, each pushed in its query's shape; kept while the rules tab
     shows them. */
  const hookList = ui.resource('hooks');   /* the shell's resident list of injection points */
  const metricsList = ui.resource('prompt.metrics', {
    key: () => 'metrics', read: () => ui.request('GET', '/api/prompts/metrics').then((row) => [row]),
  });
  for (const list of [hookList, metricsList]) list.hold(() => visible);
  hookList.on((items) => { hooks = items.slice().sort((a, b) => a.order - b.order); if (visible) ui.render('rules'); });
  metricsList.on((items) => { promptMetrics = items[0] ?? null; if (visible) ui.render('rules'); });
  function load() {
    return Promise.all([hookList.load(), metricsList.load()]).catch(ui.fail);
  }
  function refreshHooks() {
    if (ui.signal.aborted) return;
    return hookList.refresh().catch(ui.fail);
  }

  function rules() {
    if (!hooks) return { flow: [], stage: null };
    const points = hooks;
    const cur = points[stage] || points[0];
    const groups = [];
    const byPlugin = (cur && promptMetrics?.phases?.[cur.name]?.byPlugin) || null;
    points.forEach(function (p, i) {
      let g = groups.find(function (x) { return x.title === p.group; });
      if (!g) groups.push(g = { icon: 'chat', title: p.group, items: [{ nodes: [] }] });
      g.items[0].nodes.push({ i: i, label: p.title, tip: p.about, count: p.by.length || '', state: p === cur ? 'on' : '' });
    });
    return {
      flow: groups,
      stage: cur ? {
        name: cur.title,
        help: cur.about ? cur.about + ' (' + cur.name + ')' : cur.name,
        list: 'hooks:' + cur.name,
        empty: !cur.by.length,
        groups: [{ items: cur.by.map(function (x, i) {
          const action = x.actions?.[0];
          const measured = byPlugin && byPlugin[x.plugin];
          const sizeNote = measured ? ui.t('hookSize', measured.chars) : '';
          return {
            key: cur.name + ':' + x.plugin + ':' + i,
            i: i,
            title: x.title || ui.t('hookNoDesc'),
            sub: [x.when || '', sizeNote].filter(Boolean).join(' · '),
            source: x.pluginTitle,
            content: x.content || '',
            actionLabel: action?.label,
            actionIcon: action?.icon,
          };
        }) }],
      } : null,
    };
  }

  function personaFields(context) {
    if (!context?.member?.id || ui.signal.aborted) return [];
    let fields = personaReads.get(context);
    if (!fields) {
      fields = [];
      personaReads.set(context, fields);
      const form = ui.dialogState();
      ui.request('GET', '/api/prompts/persona?member=' + encodeURIComponent(context.member.id)).then(function (persona) {
        if (ui.signal.aborted || !persona) return;
        const visible = !!form && ui.dialogState() === form;
        if (visible) ui.syncDialog();
        fields.push({
          id: 'hl-m-persona',
          label: ui.t('personaLabel'),
          area: true,
          rows: 5,
          value: persona.text,
          original: persona.text,
          help: ui.t('personaHelp', persona.file),
          save: function (value) {
            return ui.request('PUT', '/api/prompts/file', { edit: 'persona', member: context.member.id, text: value });
          },
        });
        if (visible) ui.render('personaFields');
      }, function (error) {
        if (!!form && ui.dialogState() === form && !ui.signal.aborted) ui.fail(error);
      });
    }
    return fields;
  }

  return {
    models: {
      rules: rules,
      personaFields: personaFields,
    },
    actions: {
      stage(d) {
        stage = +d.i;
        ui.render('rules');
      },
      hookAction(d) {
        const p = hooks?.[stage] || hooks?.[0];
        const x = p && p.by[+d.i];
        return ui.config.runAction(x && (x.actions || [])[0], refreshHooks, ui.dialog);
      },
    },
    update() {
      const shown = ui.shown('rules');
      if (visible === shown) return;
      visible = shown;
      if (shown) return load();
    },
  };
}
