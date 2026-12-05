export default function (ui) {
  const t = ui.t;
  const source = ui.sourceChoices({
    model: 'hlMcpSources',
    openAction: 'hlMcpOpen',
    pickAction: 'hlMcpPick',
    listId: 'hl-sec-mcp-sources',
    capPrefix: 'mcp:',
    events: ['mcp.changed', 'topic.updated'],
    readPath(topicId) { return '/api/topics/' + encodeURIComponent(topicId) + '/mcp/sources'; },
    pickPath(topicId) { return '/api/topics/' + encodeURIComponent(topicId) + '/mcp/conflict'; },
    normalize(raw) {
      return { warning: raw && raw.warning || '', items: raw && Array.isArray(raw.sources) ? raw.sources : [] };
    },
    itemId(item) { return item.name; },
    stateOf(item) { return item.state || ''; },
    availableChoices(item) { return item.local && item.upstream ? ['keep-local', 'use-upstream'] : []; },
    pickBody(item, choice) {
      const body = { name: item.name, choice: choice };
      if (choice === 'keep-local' && item.upstreamVersion) body.upstreamVersion = item.upstreamVersion;
      return body;
    },
  });

  const state = { data: null, probing: '', q: '', sel: '', reading: null, visible: false };
  function readMcp() {
    if (state.reading) return state.reading;
    state.reading = ui.request('GET', '/api/mcp').then(function (r) {
      state.data = r;
      ui.render();
      return r;
    }).finally(function () { state.reading = null; });
    return state.reading;
  }
  function schemaType(p) {
    if (!p || typeof p !== 'object') return 'any';
    if (Array.isArray(p.enum)) return (p.type ? p.type + ' · ' : '') + p.enum.map(function (v) { return JSON.stringify(v); }).join(' | ');
    if (p.type === 'array') return 'array<' + (p.items ? schemaType(p.items) : 'any') + '>';
    return Array.isArray(p.type) ? p.type.join(' | ') : (p.type || 'any');
  }
  function toolParams(schema) {
    const props = schema && typeof schema === 'object' && schema.properties && typeof schema.properties === 'object' ? schema.properties : {};
    const req = new Set(Array.isArray(schema && schema.required) ? schema.required : []);
    return Object.keys(props).map(function (name) {
      const p = props[name] || {};
      return { name: name, title: name, sub: [schemaType(p), p.description || ''].filter(Boolean).join(' · '), state: t(req.has(name) ? 'paramReq' : 'paramOpt') };
    });
  }
  function toolCount(schema) {
    if (!schema || typeof schema !== 'object' || !schema.properties || typeof schema.properties !== 'object') return '';
    const n = Object.keys(schema.properties).length;
    return n ? t('paramCount', n) : t('paramNone');
  }
  function items() {
    const sep = ui.tc('hl.common.sepList');
    const m = state.data || { host: [], external: [] };
    return m.external.map(function (s) {
      const names = s.env || s.headers || [], busy = state.probing === s.name;
      return { key: 'm:' + s.name, name: s.name, group: t('mcpGroupUser'), title: s.name, sub: s.description || ui.tc('hl.common.noDescPlain'), on: s.enabled, canToggle: true, editable: true, switchLabel: t('defaultNewTopic'),
        parts: [
          { title: t('secConn'), rows: [
            { key: 'name', title: t('fldName'), sub: s.name }, { key: 'kind', title: t('fldTransport'), sub: s.url ? 'HTTP' : 'STDIO' },
            s.url ? { key: 'url', title: t('fldUrl'), sub: s.url } : { key: 'cmd', title: t('fldCmd'), sub: s.target },
            { key: 'env', title: t(s.url ? 'fldHeaders' : 'fldEnv'), sub: names.length ? names.join(sep) : ui.tc('hl.common.noneWord') },
            { key: 'about', title: t('fldAbout'), sub: s.description || ui.tc('hl.common.noneWord') }] },
          { title: t('secTools'), action: { label: t(busy ? 'probing' : 'probe'), busy: busy, name: s.name }, empty: t(busy ? 'probeEmptyBusy' : s.tools ? 'probeEmptyNone' : 'probeEmptyIdle'),
            rows: (s.tools || []).map(function (tool) { return { key: 't:' + tool.name, title: tool.name, sub: tool.description, state: toolCount(tool.inputSchema), act: ui.key('hlMcpTool'), mcp: 'm:' + s.name, tool: tool.name }; }) },
          { title: t('secWho'), rows: [{ key: 'default', title: t('whoDefault'), state: ui.tc(s.enabled ? 'hl.common.enabled' : 'hl.common.disabledOpt') }]
            .concat((s.topics || []).map(function (topic) { return { key: 'topic:' + topic.id, title: topic.title, sub: t('whoTopicSub'), state: ui.tc(topic.on ? 'hl.common.enabled' : 'hl.common.disabledOpt'), go: 'chat-' + topic.id }; })) }] };
    }).concat(m.host.map(function (s) {
      const busy = state.probing === s.server, sources = s.sources || [];
      const singlePlugin = sources.length === 1 && sources[0].plugin ? sources[0] : null;
      const srcRow = singlePlugin
        ? { key: 'src', title: t('fldSource'), sub: t('srcSinglePlugin', singlePlugin.title, singlePlugin.plugin), go: 'plugins/' + singlePlugin.plugin }
        : { key: 'src', title: t('fldSource'), sub: sources.map(function (x) { return x.plugin ? t('srcPluginItem', x.title, x.plugin) : x.title; }).join(sep) || t('srcBuiltIn') };
      return { key: 'h:' + s.server, name: s.server, group: t('mcpGroupHost'), title: s.server, sub: s.tools.map(function (tool) { return tool.name; }).join(sep),
        parts: [
          { title: t('secConn'), rows: [
            { key: 'name', title: t('fldName'), sub: s.server },
            { key: 'kind', title: t('fldTransport'), sub: t('transportBuiltIn') },
            { key: 'url', title: t('fldUrl'), sub: s.url || ('/mcp/' + s.server) },
            { key: 'auth', title: t('fldAuth'), sub: t('authBuiltIn') },
            srcRow] },
          { title: t('secTools'), action: { label: t(busy ? 'probing' : 'probe'), busy: busy, name: s.server },
            rows: s.tools.map(function (tool) {
              const st = [sources.length > 1 && tool.source ? tool.source.title : '', toolCount(tool.inputSchema)].filter(Boolean).join(' · ');
              return { key: 't:' + tool.name, title: tool.name, sub: tool.description, state: st, act: ui.key('hlMcpTool'), mcp: 'h:' + s.server, tool: tool.name };
            }) },
          { title: t('secWho'), rows: [{ key: 'default', title: t('whoDefault'), state: ui.tc('hl.common.enabled') }]
            .concat((s.topics || []).map(function (topic) { return { key: 'topic:' + topic.id, title: topic.title, sub: t('whoTopicSub'), state: ui.tc(topic.on ? 'hl.common.enabled' : 'hl.common.disabledOpt'), go: 'chat-' + topic.id }; })) }] };
    }));
  }
  function page() {
    const q = state.q.trim().toLowerCase(), all = items(), sel = all.find(function (x) { return x.key === state.sel; }) || null, groups = [];
    all.filter(function (x) { return !q || (x.title + ' ' + x.sub + ' ' + x.name).toLowerCase().indexOf(q) >= 0; }).forEach(function (x) {
      let g = groups.find(function (y) { return y.title === x.group; });
      if (!g) groups.push(g = { title: x.group, items: [] });
      g.items.push(Object.assign({}, x, { cur: x === sel }));
    });
    const extGrp = t('mcpGroupUser'), coreGrp = t('mcpGroupHost');
    groups.sort(function (a, b) { return (b.title === extGrp) - (a.title === extGrp) || (a.title === coreGrp) - (b.title === coreGrp); });
    return { title: t('mcpTitle'), help: t('mcpHelp'), canAdd: true, q: state.q, groups: groups, none: !groups.length, picked: !!sel,
      sel: sel ? Object.assign({}, sel, { parts: (sel.parts || []).map(function (p, i) {
        return { title: p.title, listId: 'hl-mcp-part-' + i, rows: p.rows.map(function (r) { return Object.assign({ sub: '', state: '', act: '', go: '', mcp: '', tool: '' }, r); }), hasRows: p.rows.length > 0,
          empty: p.rows.length ? '' : p.empty || '', actLabel: p.action ? p.action.label : '', actBusy: !!(p.action && p.action.busy), actName: p.action ? p.action.name : '' };
      }) }) : null };
  }
  function pick(d) {
    state.sel = d.k;
    history.replaceState(null, '', '#mcp/' + encodeURIComponent(d.k.slice(2)));
    ui.render();
    d.after?.();
  }

  const actions = {
    hlMcpRow(d) {
      if (d.t) return actions.hlMcpTool(d);
      if (d.a) return ui.go(d.a);
    },
    hlMcpPagePick: pick,
    hlMcpRowToggle(d) {
      const s = (state.data?.external || []).find(function (x) { return x.name === d.k.slice(2); });
      if (!s) return;
      return ui.request('POST', '/api/mcp', { name: s.name, toggle: !s.enabled }).catch(ui.fail);
    },
    hlMcpEdit(d) {
      const cur = d.name ? state.data.external.find(function (s) { return s.name === d.name; }) : null, names = cur ? (cur.env || cur.headers || []) : [];
      ui.dialog({ title: cur ? t('editTitle', cur.name) : t('addTitle'), ok: ui.tc('hl.common.save'), danger: false,
        fields: [
          { id: 'hl-mcp-name', label: ui.tc('hl.common.name'), value: cur ? cur.name : '', req: true, placeholder: 'docs', help: t('nameHelp') },
          { id: 'hl-mcp-target', label: t('targetLabel'), value: cur ? cur.target : '', req: true, placeholder: t('targetPh'), help: t('targetHelp') },
          { id: 'hl-mcp-about', label: t('fldAbout'), value: cur ? (cur.description || '') : '', placeholder: t('aboutPh') },
          { id: 'hl-mcp-env', label: t('envLabel'), area: true, rows: 3, value: '', placeholder: names.length ? t('envKeepPh', names.join(ui.tc('hl.common.sepList'))) : t('envNewPh'), help: t('envHelp') }],
        on: function () {
          const name = ui.val('hl-mcp-name'), target = ui.val('hl-mcp-target'), env = ui.val('hl-mcp-env', true); if (!name || !target) return false;
          const body = { name: name, target: target, description: ui.val('hl-mcp-about') }; if (env.trim() || !cur) body.env = env;
          return ui.save(ui.request('POST', '/api/mcp', body));
        } });
    },
    hlMcpProbe(d) {
      state.probing = d.name; ui.render();
      ui.request('POST', '/api/mcp/' + encodeURIComponent(d.name) + '/probe').then(function (r) { ui.toast(t('probeOk', r.tools.length)); }, ui.fail).then(function () { state.probing = ''; return readMcp(); });
    },
    hlMcpTool(d) {
      const m = state.data || { host: [], external: [] }, isHost = d.k && d.k.indexOf('h:') === 0, serverName = (d.k || '').slice(2);
      const server = isHost ? m.host.find(function (x) { return x.server === serverName; }) : m.external.find(function (x) { return x.name === serverName; });
      const tool = server && (server.tools || []).find(function (x) { return x.name === d.t; });
      if (!tool) return;
      const params = toolParams(tool.inputSchema);
      const meta = isHost
        ? [t('metaHost', serverName), tool.source ? t('metaSource', tool.source.plugin ? t('metaSourcePlugin', tool.source.title, tool.source.plugin) : tool.source.title) : ''].filter(Boolean).join(' · ')
        : t('metaExt', serverName);
      ui.dialog({
        kind: 'hlMcpTool', title: serverName + ' · ' + tool.name, wide: true,
        args: {
          description: tool.description || ui.tc('hl.common.noDesc'),
          meta: meta,
          params: params,
          hasParams: params.length > 0,
          noParams: params.length === 0,
          schemaText: tool.inputSchema ? JSON.stringify(tool.inputSchema, null, 2) : t('noSchema')
        }
      });
    },
    hlMcpRemove(d) {
      ui.dialog({ title: t('delTitle', d.name), text: t('delText'), ok: ui.tc('hl.common.delete'), on: function () { return ui.save(ui.request('DELETE', '/api/mcp/' + d.name)); } });
    }
  };
  const inputs = {
    hlMcpQ(e) { state.q = e.target.value; ui.render(); }
  };

  const sourceEvents = source.events || {};
  function changed(d) {
    d = d || {};
    sourceEvents['mcp.changed']?.(d);
    if (ui.shown?.('mcp')) readMcp().catch(ui.fail);
    const id = ui.topic()?.id;
    if (id && (!d.topicId || ui.topicPath(id).some(function (topic) { return topic.id === d.topicId; }))) {
      if (d.kind !== 'overridden' || id !== d.topicId) ui.refreshTopicAbout(id);
    }
  }
  return {
    models: Object.assign({}, source.models, { page: page }),
    actions: Object.assign({}, source.actions, actions),
    inputs: inputs,
    events: Object.assign({}, sourceEvents, { 'mcp.changed': changed }),
    update() {
      source.update?.();
      const shown = ui.shown?.('mcp');
      if (shown && (!state.visible || !state.data)) readMcp().catch(ui.fail);
      state.visible = shown;
    },
    select(id, context) {
      if (id !== 'mcp' || !context?.item) return;
      const name = context.item;
      const choose = function () {
        if (context.live && !context.live()) return;
        const target = items().find(function (row) { return row.key === 'm:' + name; }) || items().find(function (row) { return row.name === name; });
        if (target) pick({ k: target.key, after: context.after });
        else ui.toast(ui.tc('hl.boot.linkCannotOpen'));
      };
      if (state.data) choose();
      else readMcp().then(choose, ui.fail);
    }
  };
}
