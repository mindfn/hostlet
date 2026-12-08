export default function (ui) {
  let hooks = null;
  let startInput = null;
  let stage = 0;
  let visible = false;
  let reading = null;
  const personaReads = new WeakMap();

  function refresh() {
    if (ui.signal.aborted || !ui.shown('rules')) return;
    const hadHooks = !!hooks;
    hooks = null;
    const next = Promise.all([
      ui.request('GET', '/api/hooks'),
      ui.request('GET', '/api/instances/start-input'),
    ]);
    const done = next.then(function (r) {
      if (reading !== done || ui.signal.aborted) return;
      hooks = r[0];
      startInput = r[1];
      ui.render();
    }, function (error) {
      if (reading === done && !ui.signal.aborted) ui.fail(error);
    }).finally(function () {
      if (reading === done) reading = null;
    });
    reading = done;
    if (hadHooks) ui.drawSoon();
    return done;
  }

  function rules() {
    if (!hooks) return { flow: [], stage: null };
    const points = hooks;
    const cur = points[stage] || points[0];
    const groups = [];
    const byPlugin = cur?.name === 'session.init' ? (startInput?.byPlugin || null) : null;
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
            key: cur.name + ':' + x.plugin,
            i: i,
            title: x.title || ui.t('hookNoDesc'),
            sub: [x.when || '', sizeNote].filter(Boolean).join(' · '),
            source: x.pluginTitle,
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
        if (visible) ui.render();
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
        ui.render();
      },
      hookAction(d) {
        const p = hooks?.[stage] || hooks?.[0];
        const x = p && p.by[+d.i];
        return ui.config.runAction(x && (x.actions || [])[0], refresh, ui.dialog);
      },
    },
    update() {
      const shown = ui.shown('rules');
      if (visible === shown) return;
      visible = shown;
      if (shown) return refresh();
      reading = null;
      hooks = null;
      startInput = null;
    },
    events: {
      'plugin.changed': refresh,
    },
  };
}
