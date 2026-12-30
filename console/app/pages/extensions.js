/* The extensions page: plugins, the catalog and plugin jobs. */
'use strict';
/* 能力扩展: every plugin of the host, the built-in ones included, grouped by the kind each one says it is. */
/* 能力扩展 / Skill / MCP: one page for the three, a list on the left and what the chosen one is on the right. Which of the three it shows comes from the route. */
const HL_EXT_CATALOG_PAGE = 20;
function hlExtItems() {
  const sep = tc('hl.common.sepList');
  return HLP.plugins.filter(function (p) { return !p.core; }).map(function (p) {
    const on = (HLP.hooks || []).filter(function (h) { return h.by.some(function (x) { return x.plugin === p.name; }); });
    const source = p.source?.kind === 'local-directory' ? tc('hl.ext.srcLocalDir', p.source.path) :
      p.source?.kind === 'npm' ? tc('hl.ext.srcNpm', p.source.package) : p.source ? tc('hl.ext.srcArchive', p.source.filename) : '';
    const overrideNote = p.overrides === 'builtin' ? tc('hl.ext.overrideBuiltin') : '';
    const bundledUpdateNote = p.overrideStale ? tc('hl.ext.bundledUpdate') : '';
    const overrideWarningNote = p.overrideWarning ? tc('hl.ext.overrideFallback', p.overrideWarning) : '';
    return { key: 'p:' + p.name, name: p.name, package: p.source?.kind === 'npm' ? p.source.package : '', icon: p.icon || '', category: p.group || (p.external ? tc('hl.ext.grpExternal') : ''), group: p.external ? tc('hl.ext.grpExternal') : p.group || tc('hl.ext.grpOther'), title: p.title || p.name, sub: p.about || (p.provides.length ? tc('hl.ext.provides', p.provides.join(sep)) : ''), on: !!p.enabled, foundation: p.foundation, canToggle: !p.foundation, switchLabel: tc('hl.common.enabled'),
      tone: p.state === 'failed' ? 'danger' : p.state === 'starting' ? 'warn' : '', state: p.state === 'failed' ? tc('hl.ext.stFailed') : p.state === 'starting' ? tc('hl.ext.stStarting') : p.state === 'stopped' && (p.enabled || p.foundation) ? tc('hl.ext.stStopped') : '',
      external: p.external, canUpdate: p.source?.kind === 'local-directory', canCheckUpdate: p.source?.kind === 'npm',
      canReload: p.external && p.state === 'started',
      overrideNote: [overrideNote, bundledUpdateNote, overrideWarningNote].filter(Boolean).join(' · '), removeLabel: tc(overrideNote ? 'hl.ext.restoreBuiltin' : 'hl.common.uninstall'),
      hasConfig: p.hasConfig, updatedAt: p.updatedAt, installInfo: [overrideNote, bundledUpdateNote, overrideWarningNote, p.version && tc('hl.ext.version', p.version), source].filter(Boolean).join(' · '),
      about: p.about || '', error: p.state === 'failed' ? p.error : '', note: [p.name, p.provides.length ? tc('hl.ext.provides', p.provides.join(sep)) : ''].filter(Boolean).join(' · '),
      parts: !on.length ? [] : [{ title: tc('hl.ext.secHooks'), rows: on.map(function (h) { const x = h.by.find(function (y) { return y.plugin === p.name; }); return { key: h.name, title: h.title, sub: (x.title || tc('hl.common.noDesc')) + (x.when ? ' — ' + x.when : '') }; }) }] };
  });
}
function hlExtCatalogEntries(installedByPkg, installedById) {
  const report = HLP.pluginCatalog;
  const sources = report?.sources || [];
  const seen = new Set();
  const entries = [];
  const byId = new Map();
  const byPkg = new Map();
  const failed = [];
  sources.forEach(function (src) {
    if (src.error) failed.push(src);
    (src.plugins || []).forEach(function (p) {
      if (!p || !p.package || seen.has(p.package)) return;
      seen.add(p.package);
      const id = typeof p.id === 'string' ? p.id.trim() : '';
      const installedPlugin = installedByPkg.get(p.package) || (id && installedById ? installedById.get(id) : null) || null;
      const title = p.name || id || p.package;
      const sub = p.description || '';
      const iconUrl = typeof p.icon === 'string' && p.icon.trim() ? p.icon.trim() : '';
      const entry = {
        key: 'c:' + p.package,
        pickKey: installedPlugin ? installedPlugin.key : 'c:' + p.package,
        id: id,
        package: p.package,
        name: p.name || '',
        title: title,
        sub: sub,
        description: p.description || '',
        icon: iconUrl,
        glyph: iconUrl || 'puzzle',
        source: src.address,
        installed: !!installedPlugin,
        install: !installedPlugin,
        installedPlugin: installedPlugin,
      };
      entries.push(entry);
      if (id && !byId.has(id)) byId.set(id, entry);
      if (!byPkg.has(p.package)) byPkg.set(p.package, entry);
    });
  });
  entries.sort(function (a, b) { return Number(a.installed) - Number(b.installed); });
  return { report: report, sources: sources, failed: failed, entries: entries, byId: byId, byPkg: byPkg };
}
VM.hlExt = function () {
  const q = HU.extQ.plugins.trim().toLowerCase(), all = hlExtItems(), want = HU.extSel.plugins;
  const installedByPkg = new Map(), installedById = new Map();
  all.forEach(function (x) {
    if (x.package) installedByPkg.set(x.package, x);
    if (x.name) installedById.set(x.name, x);
  });
  const catalog = hlExtCatalogEntries(installedByPkg, installedById);
  let installedSel = all.find(function (x) { return x.key === want; }) || all.find(function (x) { return want && want.startsWith('p:') && x.name === want.slice(2); }) || null;
  let catalogSel = null;
  if (!installedSel && want && want.startsWith('c:')) {
    const pkg = want.slice(2);
    const matchedCatalog = catalog.entries.find(function (x) { return x.package === pkg; }) || null;
    installedSel = installedByPkg.get(pkg) || matchedCatalog?.installedPlugin || null;
    if (!installedSel) catalogSel = matchedCatalog;
  }
  const activeKey = installedSel ? installedSel.key : catalogSel ? catalogSel.key : '';

  const installedGlyph = function (x) {
    const catalogIcon = (x.package && catalog.byPkg.get(x.package)?.icon) || catalog.byId.get(x.name)?.icon || '';
    return x.icon || catalogIcon || 'puzzle';
  };
  const matches = all.filter(function (x) {
    return q ? (x.title + ' ' + x.sub + ' ' + x.name + ' ' + x.package + ' ' + x.category + ' ' + x.group).toLowerCase().includes(q) : !x.foundation || x.overrideNote;
  });
  const installedItems = matches.slice().sort(function (a, b) { return Number(!a.external) - Number(!b.external); }).map(function (x) {
    return Object.assign({}, x, { cur: x.key === activeKey, glyph: installedGlyph(x) });
  });

  // Installed plugins are listed above; the recommendations only offer what is not installed yet.
  const catalogMatches = catalog.entries.filter(function (x) {
    return !x.installed && (!q || (x.title + ' ' + x.id + ' ' + x.package + ' ' + x.description + ' ' + x.source).toLowerCase().includes(q));
  });
  const limit = Math.max(HL_EXT_CATALOG_PAGE, Number(HU.extCatalogLimit) || HL_EXT_CATALOG_PAGE);
  const catalogItems = catalogMatches.slice(0, limit).map(function (x) {
    return Object.assign({}, x, { cur: x.pickKey === activeKey });
  });
  const catalogMore = catalogMatches.length > catalogItems.length;
  const catalogPending = !!HLP.pluginCatalogPending;
  const catalogInitialLoading = catalogPending && !catalog.report;
  const allSourcesFailed = !catalog.report?.error && catalog.sources.length > 0 && catalog.failed.length === catalog.sources.length && catalog.entries.length === 0;
  const catalogError = catalog.report?.error || (allSourcesFailed ? catalog.failed.map(function (s) { return s.address + '：' + s.error; }).join('；') : '');
  const catalogPartial = !catalogError && catalog.failed.length > 0 ? tc('hl.ext.catalogPartial', catalog.failed.length) : '';
  const catalogEmpty = !catalog.report || catalog.sources.length === 0 ? tc('hl.ext.noCatalog') : q ? tc('hl.ext.catalogNoMatch') : catalog.entries.length ? tc('hl.ext.catalogAllInstalled') : tc('hl.ext.emptyCatalog');
  const hasInstalled = matches.length > 0;
  const showCatalog = catalogInitialLoading || !!catalogError || catalogMatches.length > 0 || !q;
  const showCatalogList = !catalogInitialLoading && !catalogError && (catalogMatches.length > 0 || !q);

  let sel = null;
  if (installedSel) {
    const group = hlConfigGroup('plugin:' + installedSel.name);
    const page = PLUG_INDEX.get(installedSel.name)?.configAddress;
    const manifest = hlRegistrationGroup(group, 'manifest');
    const hosted = hlRegistrationGroup(group, 'runtime');
    const catalogMatch = catalog.byId.get(installedSel.name) || null;
    const switchNpmPackage = installedSel.external && !installedSel.package && catalogMatch ? catalogMatch.package : '';
    sel = Object.assign({}, installedSel, {
      glyph: installedGlyph(installedSel),
      isCatalog: false,
      canInstallCatalog: false,
      canSwitchToNpm: !!switchNpmPackage,
      switchNpmPackage: switchNpmPackage,
      catalogMeta: [],
      configGroup: manifest,
      configAddress: page || (hosted ? 'system/' + encodeURIComponent(installedSel.name) : ''),
      parts: (installedSel.parts || []).map(function (p, i) {
        return {
          title: p.title,
          listId: 'hl-ext-part-' + i,
          rows: p.rows.map(function (r) { return Object.assign({ sub: '', state: '', act: '', go: '', mcp: '', tool: '' }, r); }),
          hasRows: p.rows.length > 0,
          empty: p.rows.length ? '' : p.empty || '',
          actLabel: '', actBusy: false, actName: '',
        };
      }),
    });
  } else if (catalogSel) {
    sel = {
      key: catalogSel.key,
      name: catalogSel.package,
      package: catalogSel.package,
      title: catalogSel.title,
      category: '',
      glyph: catalogSel.glyph,
      sub: '',
      installInfo: tc('hl.ext.catalogSource', catalogSel.source),
      about: catalogSel.description || '',
      error: '',
      note: '',
      external: false,
      canToggle: false,
      canUpdate: false,
      canCheckUpdate: false,
      canReload: false,
      configGroup: null,
      configAddress: '',
      parts: [],
      isCatalog: true,
      canInstallCatalog: true,
      canSwitchToNpm: false,
      switchNpmPackage: '',
      catalogMeta: [
        { k: tc('hl.ext.npmPackage'), v: catalogSel.package, copy: true, mono: true },
        { k: tc('hl.ext.catalogFrom'), v: catalogSel.source, mono: true },
        { k: tc('hl.ext.catalogInstallVia'), v: 'npm Registry (@latest)' },
      ],
    };
  }

  return {
    title: tc('hl.ext.pluginsTitle'),
    help: tc('hl.ext.pluginsHelp'),
    canInstall: true,
    q: HU.extQ.plugins,
    installedItems: installedItems,
    installedCount: installedItems.length,
    hasInstalled: hasInstalled,
    showCatalog: showCatalog,
    showCatalogList: showCatalogList,
    catalogPending: catalogPending,
    catalogInitialLoading: catalogInitialLoading,
    catalogError: catalogError,
    catalogPartial: catalogPartial,
    catalogEmpty: catalogEmpty,
    catalogItems: catalogItems,
    catalogCount: catalog.report && !catalogError ? catalogMatches.length : null,
    catalogMore: catalogMore,
    none: !hasInstalled && !showCatalog,
    jobs: hlPluginJobItems(),
    picked: !!sel,
    sel: sel,
  };
};
PAGES.plugins = function () { return pdlView('page.ext'); };
A.hlConfigGo = function (d) { if (d.address) return hlOpen(d.address); };
INPUTS.hlExtQ = function (e) { HU.extQ.plugins = e.target.value; HU.extCatalogLimit = HL_EXT_CATALOG_PAGE; render(true); };
A.hlExtPick = function (d) {
  const key = d.k || '';
  HU.extSel.plugins = key;
  history.replaceState(null, '', key.startsWith('p:') ? '#plugins/' + encodeURIComponent(key.slice(2)) : '#plugins');
  render(true);
  d.after?.();
};
A.hlExtBack = function () {
  HU.extSel.plugins = '';
  history.replaceState(null, '', '#plugins');
  render(true);
};
A.hlExtCatalogMore = function () {
  HU.extCatalogLimit = Math.max(HL_EXT_CATALOG_PAGE, Number(HU.extCatalogLimit) || HL_EXT_CATALOG_PAGE) + HL_EXT_CATALOG_PAGE;
  render(true);
};
A.hlExtCatalogRefresh = function () {
  HU.extCatalogLimit = HL_EXT_CATALOG_PAGE;
  return hlReload('pluginCatalog').catch(hlFail);
};

function hlPluginInstall(send) {
  const finish = function (detail) {
    if (S.route === 'plugins') {
      A.hlExtPick({ k: 'p:' + detail.name });
      return hlReload('settings');
    }
  };
  return send(false).then(finish, function (error) {
    if (error.status !== 409) throw error;
    dialog({ title: tc('hl.ext.overwriteTitle'), text: h(error.message), ok: tc('hl.ext.overwriteOk'), danger: false, on: function () {
      return send(true).then(finish);
    } });
  });
}
A.hlPluginDirectory = function () {
  hlDirPick(tc('hl.ext.installDirTitle'), function (path) {
    return hlPluginInstall(function (replace) {
      return hlFetch('POST', '/api/plugins/install', { source: { kind: 'local-directory', path: path }, replace: replace });
    });
  });
};
A.hlPluginArchive = function () {
  return hlPickFileSources({ title: tc('hl.ext.installArchiveTitle'), accept: '.tgz,.tar.gz' }).then(function (picked) {
    const source = picked[0];
    if (!source) return;
    return hlPluginInstall(function (replace) {
      if (source.path) return hlFetch('POST', '/api/plugins/install', { source: { kind: 'local-archive', path: source.path }, replace: replace });
      const query = new URLSearchParams({ filename: source.file.name });
      if (replace) query.set('replace', '1');
      return hlRequest('POST', webApiPath('/api/plugins/install/archive', null, query), { headers: { 'content-type': 'application/octet-stream' }, body: source.file });
    });
  }).catch(hlFail);
};
A.hlPluginNpm = function () {
  dialog({ title: tc('hl.ext.installNpmTitle'), ok: tc('hl.ext.installNpmOk'), danger: false,
    fields: [{ id: 'hl-plugin-package', label: tc('hl.ext.npmPackage'), placeholder: '@hostlet-plugins/travel', mono: true, req: true }],
    on: function () {
      const data = val('hl-plugin-package').trim();
      if (!data) throw new Error(tc('hl.ext.npmRequired'));
      return hlInstallNpm(data);
    },
  });
};
/* npm installs and upgrades are accepted at once and run on the host; the plugins page follows them. Jobs shown are the
   ones this console saw running, until they are dismissed. */
const HL_PLUGIN_JOBS = { live: new Set(), dismissed: new Set() };
/* The jobs as pushed. A job this console saw running that a fresh list (after a reconnect) no longer has is gone from
   the host (it restarted): it stays shown as lost until dismissed. */
function hlPluginJobsHeld(items, change) {
  const listed = new Set(items.map(function (job) { return job.id; }));
  const lost = change.op === 'replace' ? (HLP.pluginJobs || []).filter(function (job) {
    return !listed.has(job.id) && (job.status === 'running' || job.status === 'lost') && HL_PLUGIN_JOBS.live.has(job.id);
  }).map(function (job) { return Object.assign({}, job, { status: 'lost' }); }) : (HLP.pluginJobs || []).filter(function (job) {
    return job.status === 'lost' && !listed.has(job.id);
  });
  HLP.pluginJobs = items.concat(lost).sort(function (a, b) { return b.startedAt - a.startedAt; });
  items.forEach(function (job) { if (job.status === 'running') HL_PLUGIN_JOBS.live.add(job.id); });
  if (S.route === 'plugins') hlDrawSoon();
}
function hlPluginJobItems() {
  return (HLP.pluginJobs || []).filter(function (job) {
    return HL_PLUGIN_JOBS.live.has(job.id) && !HL_PLUGIN_JOBS.dismissed.has(job.id);
  }).map(function (job) {
    const target = job.package + (job.version ? '@' + job.version : '');
    return {
      id: job.id, name: job.name || '', package: job.package,
      busy: job.status === 'running',
      tone: job.status === 'done' ? 'ok' : job.status === 'failed' ? 'danger' : job.status === 'lost' ? 'warn' : 'info',
      strong: target + ' · ',
      text: job.status === 'running' ? tc({ resolve: 'hl.ext.jobResolve', download: 'hl.ext.jobDownload', install: 'hl.ext.jobInstall' }[job.phase])
        : job.status === 'done' ? tc('hl.ext.jobDone', job.name || '')
        : job.status === 'lost' ? tc('hl.ext.jobLost')
        : job.error ? job.error.message : '',
      canOpen: job.status === 'done' && !!job.name,
      canReplace: job.status === 'failed' && job.error?.status === 409 && !job.replace,
      canDismiss: job.status !== 'running',
    };
  });
}
function hlPluginJobAccepted(job) {
  HL_PLUGIN_JOBS.live.add(job.id);   /* Started here: shown even when it ended before the reply came back. */
  if (!(HLP.pluginJobs || []).some(function (one) { return one.id === job.id; })) HLP.pluginJobs = [job].concat(HLP.pluginJobs || []);
  else HLP_VER.touch('pluginJobs');
  render(true);
}
function hlInstallNpm(name) {
  const send = function (replace) {
    return hlFetch('POST', '/api/plugins/install', { source: { kind: 'npm', package: name }, replace: replace }).then(hlPluginJobAccepted);
  };
  return send(false).catch(function (error) {
    if (error.status !== 409 || error.data?.running) throw error;   /* Busy with this package: nothing to overwrite yet. */
    dialog({ title: tc('hl.ext.overwriteTitle'), text: h(error.message), ok: tc('hl.ext.overwriteOk'), danger: false, on: function () { return send(true); } });
  });
}
A.hlPluginJobOpen = function (d) {
  HL_PLUGIN_JOBS.dismissed.add(d.id);
  HLP_VER.touch('pluginJobs');
  return A.hlExtPick({ k: 'p:' + d.name });
};
A.hlPluginJobReplace = function (d) {
  HL_PLUGIN_JOBS.dismissed.add(d.id);
  HLP_VER.touch('pluginJobs');
  return hlFetch('POST', '/api/plugins/install', { source: { kind: 'npm', package: d.package }, replace: true }).then(hlPluginJobAccepted, hlFail);
};
A.hlPluginJobDismiss = function (d) {
  HL_PLUGIN_JOBS.dismissed.add(d.id);
  HLP_VER.touch('pluginJobs');
  render(true);
};
A.hlCatalogInstall = function (d) {
  dialog({ title: tc('hl.ext.installNpmTitle'), text: h(d.package + '@latest'), ok: tc('hl.ext.installNpmOk'), danger: false,
    on: function () { return hlInstallNpm(d.package); },
  });
};
A.hlPluginSwitchToNpm = function (d) {
  return hlInstallNpm(d.package).catch(hlFail);
};
A.hlPluginCheckUpdate = function (d) {
  const path = webApiPath('/api/plugins/:name/update', { name: d.name });
  return hlFetch('GET', path).then(function (check) {
    if (S.route !== 'plugins' || HU.extSel.plugins !== 'p:' + d.name) return;
    const next = check.available;
    if (check.message) return toast(check.message);
    if (!next) return toast(tc('hl.ext.upToDate', check.installed));
    dialog({ title: tc('hl.ext.upgradeTitle'), text: h(tc('hl.ext.upgradeText', next.package, check.installed, next.version)),
      ok: tc('hl.ext.upgradeOk'), danger: false, on: function () {
        return hlFetch('POST', path, { version: next.version, integrity: next.integrity }).then(hlPluginJobAccepted);
      },
    });
  }).catch(hlFail);
};
A.hlPluginUpdate = function (d) {
  return hlFetch('POST', webApiPath('/api/plugins/:name/update', { name: d.name })).then(function () { return hlReload('settings'); }).catch(hlFail);
};
A.hlPluginReload = function (d) { return hlFetch('POST', webApiPath('/api/plugins/:name/reload', { name: d.name })).catch(hlFail); };
A.hlPluginUninstall = function (d) {
  const plugin = HLP.plugins.find(function (p) { return p.name === d.name; });
  if (!plugin) return;
  const restore = plugin.overrides === 'builtin';
  const ask = function (saved) {
    dialog({ title: tc(restore ? 'hl.ext.restoreBuiltinTitle' : 'hl.ext.uninstallTitle', plugin.title || plugin.name),
      text: restore ? tc('hl.ext.restoreBuiltinText') : tc('hl.ext.uninstallText', saved),
      fields: restore ? [] : [{ id: 'hl-plugin-purge', check: tc('hl.ext.uninstallPurge', saved) }],
      ok: tc(restore ? 'hl.ext.restoreBuiltin' : 'hl.common.uninstall'), danger: !restore, on: function () {
        const purge = !restore && document.getElementById('hl-plugin-purge').checked;
        return hlFetch('DELETE', webApiPath('/api/plugins/:name', { name: d.name }, purge ? { purgeData: true } : undefined)).then(function () {
          cfReset('plugin:' + d.name);
          if (restore) return hlReload('settings');
          if (HU.extSel.plugins === 'p:' + d.name) {
            HU.extSel.plugins = '';
            if (S.route === 'plugins') history.replaceState(null, '', '#plugins');
          }
          render(true);
        });
      } });
  };
  if (restore) return ask();
  return hlFetch('GET', webApiPath('/api/plugins/:name/data', { name: d.name })).then(function (saved) { ask(FORMATS.bytes(saved.bytes)); }).catch(hlFail);
};
A.hlExtToggle = function (d, el) { return A.hlPluginToggle({ name: d.k.slice(2) }, el); };
