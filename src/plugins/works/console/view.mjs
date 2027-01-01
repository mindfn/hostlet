export default function (ui) {
  const models = {}, actions = {};
  const t = ui.t;
  const FILES_VIEW_ID = 'files', PREVIEW_VIEW_ID = 'preview';
  const PREVIEW_CHANNEL = 'hostlet-frame/v1';
  const fileVer = ui.keyed('file'), previewVer = ui.keyed('preview');

  /* ── Works overview ── */
  /* The overview of the topic shown, as the host pushes it per topic (what it holds and what its ancestors and the
     topics it refers to share): read once while it is shown, then kept in step. */
  const overview = ui.resource('works', {
    scoped: true,
    key: function (w) { return w.id; },
    read: function (id) { return ui.request('GET', ui.apiPath('/api/topics/:id/works', { id })); },
  });
  overview.hold(function (id) { return id === ui.topic()?.id && ui.shown('overview'); });
  overview.on(function (_items, _change, id) { if (id === ui.topic()?.id) ui.render('hlWorksOverview'); });
  function overviewItems(id) {
    if (!id || ui.away(id) && ui.cant(id, 'works.list')) return null;
    const items = overview.list(id);
    return overview.ready(id) ? items : null;
  }

  models.hlWorksOverview = function () {
    const current = ui.topic();
    const topic = current && ui.topicById(current.id);
    const all = topic && overviewItems(topic.id);
    if (!all) return {};
    const searchKey = 'works-overview-' + topic.id;
    const query = ui.search.value(searchKey, { defaultScope: false }).q.trim().toLowerCase();
    const items = query ? all.filter(w => [w.title, w.path, w.url].some(value => value?.toLowerCase().includes(query))) : all;
    const canRemove = !ui.cant(topic.id, 'works.remove'), canRetain = !ui.cant(topic.id, 'files.retain');
    /* A row's subtitle, composed here: the work's own detail, where it is shared from and who made it (topics and
       members named as they are now), when, and whether it is retained. */
    const name = function (id, basis) {
      const shown = (id && ui.identity(id)?.name) || id || t('unknownAuthor');   /* members and the owner */
      return basis === 'turn' ? t('byTurn', shown) : shown;
    };
    const mapRow = function (w) {
      const authors = w.kind === 'file'
        ? [t('createdBy', name(w.by, w.byBasis)), t('updatedBy', name(w.updatedBy, w.updatedByBasis)), w.registeredBy && t('registeredBy', name(w.registeredBy))]
        : [w.by && name(w.by)];
      const from = w.from && t(w.from.via === 'ancestor' ? 'fromAncestor' : 'fromRef', ui.topicById(w.from.topicId)?.title || w.from.topicId);
      const sub = [w.detail, from, w.from?.note, ...authors, w.at && new Date(w.at).toLocaleString(), w.retention?.protected && ui.tc('hl.files.retained')]
        .filter(Boolean).join('　· ');
      return {
        id: w.id, title: w.title, sub, canRemove: !w.from && canRemove,
        canRetain: !!w.retention && canRetain, retainLabel: ui.tc(w.retention?.retained ? 'hl.files.unretain' : 'hl.files.retain'),
      };
    };
    function section(name, works) {
      const id = searchKey + '-' + name;
      return {
        id, title: t(name), count: works.length, rows: works.map(mapRow),
        foldKey: query ? id + '-results' : id, open: !!query && works.length > 0,
      };
    }
    const own = items.filter(w => !w.from);
    const shared = items.filter(w => w.from);
    const artifacts = rows => rows.filter(w => w.current).sort((a, b) => Number(b.pinned) - Number(a.pinned));
    return {
      query, hasItems: all.length > 0, noMatches: !!query && !items.length,
      search: { key: searchKey, scope: false, placeholder: t('search') },
      sections: [
        section('works', artifacts(own)),
        section('sharedWorks', artifacts(shared)),
        section('materials', own.filter(w => !w.current)),
        section('shared', shared.filter(w => !w.current)),
      ],
    };
  };

  actions.hlWorkOpen = function (d) {
    const item = overviewItems(ui.topic()?.id)?.find(function (w) { return w.id === d.id; });
    const o = item && item.open;
    if (!o || !o.url) return;
    if (item.kind === 'file') return actions.hlFileOpen({ p: item.resource });
    if (o.frame) return ui.openWorkbench(o.url, item.title, o.frame);
    if (/^(https?:\/\/|\/p\/)/i.test(o.url)) return ui.openWebLink(o.url);
    return ui.go(o.url);
  };

  actions.hlWorkRemove = function (d) {
    const topicId = ui.topic()?.id;
    if (!topicId || !d.id) return;
    return ui.request('DELETE', ui.apiPath('/api/topics/:id/works/:workId', { id: topicId, workId: d.id }))
      .catch(ui.fail);   /* the overview comes pushed without it */
  };

  actions.hlWorkRetain = function (d) {
    const topicId = ui.topic()?.id;
    const item = overviewItems(topicId)?.find((work) => work.id === d.id);
    if (!item?.retention) return;
    return ui.request('PUT', ui.apiPath('/api/topics/:id/files/retention', { id: topicId }),
      { resource: item.resource, on: !item.retention.retained }).catch(ui.fail);
  };

  /* ── Preview frame bridge (former preview-tools.js) ── */
  const previewPages = new Map();
  let previewSelection, pendingPreview, previewLocationSerial = 0;

  function previewFrame(key) {
    return document.querySelector('iframe[data-frame-key="' + CSS.escape(key) + '"]');
  }
  function previewSlot(key) {
    return document.querySelector('[data-document-frame="' + CSS.escape(key) + '"]');
  }
  function previewCurrentPage(page) {
    const { frame } = page;
    return previewPages.get(frame) === page && frame.src === page.src && ui.frameVisible(frame) &&
      ui.topic()?.id === page.topicId && ui.route().route === 'chat';
  }
  function previewRect(frame, rect) {
    if (!rect || ![rect.left, rect.top, rect.right, rect.bottom].every(Number.isFinite)) return null;
    const box = frame.getBoundingClientRect();
    const left = Math.max(0, rect.left), top = Math.max(0, rect.top);
    const right = Math.min(frame.clientWidth, rect.right), bottom = Math.min(frame.clientHeight, rect.bottom);
    if (right <= left || bottom <= top) return null;
    return new DOMRect(box.left + frame.clientLeft + left, box.top + frame.clientTop + top, right - left, bottom - top);
  }
  function previewPost(page, type, fields) { page.port.postMessage({ channel: PREVIEW_CHANNEL, type, ...fields }); }
  function previewReadSelection() {
    const page = previewSelection;
    const topic = ui.topic();
    if (!topic || topic.archived || !page?.selection || !previewCurrentPage(page) || !page.source) return null;
    const { text, prefix, suffix, rect: box } = page.selection, rect = previewRect(page.frame, box);
    if (!rect) return null;
    const { resource, title } = page.source;
    return {
      block: page.frame.parentElement, rect, external: true, canAnnotate: true,
      ref: {
        topicId: topic.id, kind: 'selection', label: title, excerpt: text,
        source: { resource, locator: { view: 'preview', text, prefix, suffix } },
      },
    };
  }
  function previewClearSelection() {
    if (!previewSelection) return;
    previewPost(previewSelection, 'preview.clearSelection');
    previewSelection.selection = null;
    previewSelection = undefined;
    ui.scheduleSelection();
  }
  function previewReadPayload(page, selection) {
    if (!selection || typeof selection.text !== 'string' || !previewRect(page.frame, selection.rect)) return null;
    const text = selection.text.trim().slice(0, 600);
    if (!text) return null;
    return {
      text,
      prefix: typeof selection.prefix === 'string' ? selection.prefix.slice(-48) : undefined,
      suffix: typeof selection.suffix === 'string' ? selection.suffix.slice(0, 48) : undefined,
      rect: selection.rect,
    };
  }
  function previewDetach(frame) {
    const page = previewPages.get(frame);
    if (!page) return;
    if (previewSelection === page) { previewSelection = undefined; ui.scheduleSelection(); }
    page.locating?.finish(false);
    page.port.close();
    previewPages.delete(frame);
  }
  function previewConnect(frame) {
    previewDetach(frame);
    if (!ui.parseFileMount(frame.src)) { ui.syncDocuments(); return; }
    const { port1, port2 } = new MessageChannel();
    const page = { frame, src: frame.src, topicId: ui.topic()?.id, port: port1, anchors: new EventTarget(), serial: 0 };
    previewPages.set(frame, page);
    port1.onmessage = ({ data }) => previewReceive(page, data);
    frame.contentWindow.postMessage({ channel: PREVIEW_CHANNEL, type: 'preview.connect' }, '*', [port2]);
    ui.syncDocuments();
  }
  async function previewReceive(page, data) {
    if (data?.channel !== PREVIEW_CHANNEL || previewPages.get(page.frame) !== page) return;
    if (data.type === 'preview.ready' && !page.source && typeof data.ticket === 'string' && data.ticket.length <= 8192 && typeof data.href === 'string') {
      const mounted = ui.parseFileMount(data.href);
      if (!mounted) return;
      try {
        const source = await ui.request('GET', ui.apiPath('/api/topics/:id/preview-source', { id: mounted.topicId }, { ticket: data.ticket }));
        if (previewPages.get(page.frame) !== page || page.source || source.path !== mounted.url.pathname) return;
        page.source = { ...source, url: mounted.url.href };
        ui.syncDocuments();
        if (pendingPreview?.key === page.frame.dataset.frameKey) {
          const pending = takePendingPreview();
          const found = pending.resource === source.resource && await previewGoto(page, pending.locator);
          if (previewCurrentPage(page)) pending.finish(found);
        }
      } catch (error) { console.debug('Preview source was not accepted:', error.message); }
      return;
    }
    if (!page.source || !previewCurrentPage(page)) return;
    if (data.type === 'preview.selection') {
      page.selection = previewReadPayload(page, data.selection);
      if (page.selection) previewSelection = page;
      else if (previewSelection === page) previewSelection = undefined;
      ui.scheduleSelection();
    } else if (data.type === 'preview.anchorClick' && Array.isArray(data.ids)) {
      page.anchorRect = data.rect;
      page.anchors.dispatchEvent(new CustomEvent('activate', { detail: data.ids }));
    } else if (data.type === 'preview.anchorPosition') {
      page.anchorRect = data.rect;
      page.anchors.dispatchEvent(new Event('move'));
    } else if (data.type === 'preview.located' && page.locating?.id === data.id) {
      page.locating.finish(data.found === true);
    }
  }
  function previewGoto(page, locator) {
    if (!previewCurrentPage(page)) return false;
    page.locating?.finish(false);
    const id = ++page.serial;
    return new Promise((resolve) => {
      const timer = setTimeout(() => finish(false), 1800);
      const finish = (found) => { clearTimeout(timer); page.locating = undefined; resolve(found); };
      page.locating = { id, finish };
      previewPost(page, 'preview.goto', { id, locator });
    });
  }
  function takePendingPreview() {
    const pending = pendingPreview;
    if (pending) {
      clearTimeout(pending.timer);
      pendingPreview = undefined;
    }
    return pending;
  }
  function cancelPreviewLocation() {
    previewLocationSerial++;
    takePendingPreview();
  }
  function openPreviewLocation(topicId, source, key, { after, unavailable, current }, page = previewPages.get(previewFrame(key))) {
    const serial = previewLocationSerial;
    const finish = (found) => {
      if (serial !== previewLocationSerial || !current()) return;
      if (found) after?.();
      else if (source.locator?.text) return ui.documents.openSource(topicId, { ...source, locator: { ...source.locator, view: 'source' } }, { after, unavailable });
      else unavailable(ui.tc('hl.selection.noSelection'));
    };
    if (page?.source) return Promise.resolve(page.source.resource === source.resource && previewGoto(page, source.locator)).then(finish);
    const timer = setTimeout(() => { takePendingPreview(); finish(false); }, 5000);
    pendingPreview = { key, timer, finish, resource: source.resource, locator: source.locator };
  }
  function previewAdapter(page) {
    const { resource } = page.source;
    return {
      anchors: {
        set(items) {
          const anchors = items.filter(({ locator }) => (locator.view === 'preview' || (!locator.view && !locator.range)) && typeof locator.text === 'string' && locator.text.trim());
          const key = JSON.stringify(anchors);
          if (key === page.paintKey) return;
          page.paintKey = key;
          previewPost(page, 'preview.anchors', { anchors });
        },
        rect: () => previewCurrentPage(page) && previewRect(page.frame, page.anchorRect),
        listen: (event, handler, signal) => page.anchors.addEventListener(event, (e) => handler(e.detail), { signal }),
      },
      go(locator) {
        return ui.documents.openSource(page.topicId, { resource, locator });
      },
    };
  }

  document.addEventListener('load', ({ target }) => {
    if (target.matches?.('iframe[data-frame-key]') && previewSlot(target.dataset.frameKey)) previewConnect(target);
  }, { capture: true, signal: ui.signal });

  /* ── File tree, file reader & web preview state ── */
  function previewState() { return { addresses: [], at: -1, version: 0 }; }
  function lastFileKey(id) { return 'reading-file:' + id; }

  const filesState = {
    topic: null, roots: [],
    dirs: {}, dirReads: {}, files: {}, fileVer: {}, problem: '', mode: {}, locations: {},
    preview: previewState(), filesPick: '', filesBack: [], filesResume: '', filesCleared: false, filesAutoDir: '',
    filesLast: '', compare: '', compareBack: [], side: 'left', link: false, linkOffset: {}, linkViewers: {}, linkReady: {}, linkMuted: null, linkDeclined: false,
  };

  function resetTopic(topicId) {
    cancelPreviewLocation();
    filesState.topic = topicId || null;
    filesState.roots = [];
    filesState.dirs = {};
    filesState.dirReads = {};
    filesState.files = {};
    filesState.fileVer = {};
    filesState.problem = '';
    filesState.mode = {};
    filesState.locations = {};
    filesState.preview = previewState();
    filesState.filesPick = '';
    filesState.filesBack = [];
    filesState.filesLast = '';
    closeCompare();
    filesState.filesCleared = false;
    filesState.filesAutoDir = '';
    ui.tree.reset('hl-files');
    filesState.filesResume = topicId ? ui.store.get(lastFileKey(topicId), '') : '';
  }

  function ensureTopic() {
    const current = ui.topic();
    if (!current || filesState.topic === current.id) return current;
    resetTopic(current.id);
    return current;
  }

  /* The roots of the topic in Files and the folders it lists, as the host pushes them (`works.roots` per topic,
     `works.files` per folder, scoped by the query as queryScope keys it): each read once, then kept in step. */
  const roots = ui.resource('works.roots', {
    scoped: true,
    key: function (r) { return r.root; },
    read: function (id) { return ui.request('GET', ui.apiPath('/api/topics/:id/roots', { id })); },
  });
  roots.hold(function (id) { return id === filesState.topic; });
  roots.on(function (list, _change, id) {
    if (id !== filesState.topic) return;
    const gone = filesState.roots.map(function (r) { return r.root; }).filter(function (root) { return !list.some(function (r) { return r.root === root; }); });
    filesState.roots = list.slice();
    if (Array.isArray(filesState.dirs[''])) filesState.dirs[''] = rootRows(list);
    /* What could not be read may be there now. What was open of a root that is gone goes with it. */
    for (const key of Object.keys(filesState.dirs)) if (filesState.dirs[key] === 'failed') delete filesState.dirs[key];
    if (gone.length) followFiles(function (key) { return gone.includes(rootIn(key)) ? '' : undefined; });
    if (gone.includes(rootIn(filesState.filesAutoDir))) filesState.filesAutoDir = '';
    ui.render('hlFiles');
  });
  function rootRows(list) { return list.map(function (r) { return { ...r, path: r.root + ':', fullPath: r.dir, dir: true }; }); }
  function folderScope(id, dir) {
    const { root, path } = parseKey(dir), query = new URLSearchParams();
    if (path) query.set('dir', path);
    query.set('id', id);
    query.set('root', root);
    return query.toString();
  }
  function folderOf(scope) {
    const query = new URLSearchParams(scope);
    return { id: query.get('id') || '', key: (query.get('root') || '0') + ':' + (query.get('dir') || '') };
  }
  const folders = ui.resource('works.files', {
    scoped: true,
    key: function (e) { return e.path; },
    read: function (scope) {
      const query = new URLSearchParams(scope), id = query.get('id') || '';
      const params = new URLSearchParams({ root: query.get('root') || '0', dir: query.get('dir') || '' });
      return ui.request('GET', ui.apiPath('/api/topics/:id/files', { id }, params));
    },
  });
  folders.hold(function (scope) {
    const at = folderOf(scope);
    return at.id === filesState.topic && at.key in filesState.dirs;
  });
  /* A folder listing pushed for one shown: taken as it is. An open file whose viewer changed (what the listing says
     a viewer can do with it) is read again; nothing else is. */
  folders.on(function (list, _change, scope) {
    const at = folderOf(scope), dirs = filesState.dirs;
    if (at.id !== filesState.topic || !(at.key in dirs) || filesState.dirReads[at.key]) return;
    const before = Array.isArray(dirs[at.key]) ? dirs[at.key] : [];
    dirs[at.key] = folderRows(at.key, list);
    for (const entry of dirs[at.key]) {
      const was = before.find(function (e) { return e.path === entry.path; });
      if (was && filesState.files[entry.path] && JSON.stringify(was.capabilities) !== JSON.stringify(entry.capabilities)) fileRead(entry.path, true);
    }
    ui.render('hlFiles');
  });
  function folderRows(dir, list) {
    const { root } = parseKey(dir);
    return list.map(function (e) { return { ...e, path: root + ':' + e.path }; });
  }

  function fetchRoots(topicId) {
    if (!topicId || ui.away(topicId) && ui.cant(topicId, 'files.roots')) return Promise.resolve([]);
    if (filesState.topic !== topicId) resetTopic(topicId);
    return roots.load(topicId).then(function () {
      const list = roots.list(topicId);
      if (filesState.topic === topicId) filesState.roots = list.slice();
      return list;
    });
  }

  /* `<root>:<path>`: the root is 0, or the id of a directory, which may have a colon of its own. */
  function isLocalPreviewKey(key) { return typeof key === 'string' && key.startsWith('local:'); }
  function parseKey(key) {
    if (isLocalPreviewKey(key)) return { root: '', path: filesState.files[key]?.path || key };
    const i = key.startsWith('0:') ? 1 : key.indexOf(':', key.indexOf('ref_'));
    return { root: key.slice(0, i), path: key.slice(i + 1) };
  }
  /* The root a place in Files is under, by its key in the tree or by its address. An attachment or local preview is under none. */
  function rootIn(key) {
    if (isLocalPreviewKey(key)) return undefined;
    if (!isAddress(key)) return parseKey(key).root;
    const [, at, kind, id, path] = /^(res:|[^/]+\/)([^/]+)\/([^/]+)\/(.*)/.exec(key), owner = at === 'res:' ? id : at + kind + '/' + id;
    return kind === 'ref' ? owner : owner === filesState.topic && path.startsWith('artifacts/') ? '0' : undefined;
  }
  function isAddress(key) { return !isLocalPreviewKey(key) && !!ui.readAddress(key).resource; }
  function localPreviewFileState(view) {
    return {
      path: view.path, title: view.title, preview: view.preview, ephemeral: true, readOnly: true,
      size: view.size, modifiedAt: view.modifiedAt, url: view.url, capabilities: view.capabilities,
      renderer: view.open?.renderer, viewer: view.open?.url, kind: 'viewer',
    };
  }
  function fileParams(key) { return isAddress(key) ? { resource: key } : parseKey(key); }
  function treeParent(key) {
    const { root, path } = parseKey(key);
    return path ? root + ':' + path.slice(0, Math.max(0, path.lastIndexOf('/'))) : '';
  }

  function dirRead(dir, quiet, force) {
    const current = ensureTopic();
    if (!current || (!force && (filesState.dirs[dir] || filesState.dirReads[dir]))) return;
    const dirs = filesState.dirs, dirReads = filesState.dirReads;
    const scope = dir === '' ? '' : folderScope(current.id, dir);
    /* Nothing is pushed for a folder on another host, so it is read each time it is unfolded. */
    const afresh = force || !!ui.away(current.id ?? '');
    const read = dir === ''
      ? fetchRoots(current.id).then(rootRows)
      : (afresh ? folders.refresh(scope) : folders.load(scope)).then(function () { return folderRows(dir, folders.list(scope)); });
    dirReads[dir] = read;
    if (!Array.isArray(dirs[dir])) dirs[dir] = read;
    const isCurrent = function () { return filesState.dirs === dirs && dirReads[dir] === read; };
    read.then(function (list) {
      if (!isCurrent()) return;
      delete dirReads[dir];
      dirs[dir] = list;
      filesState.problem = '';
      const loaded = ui.tree.loaded('hl-files');
      if (loaded) loaded[dir] = true;
      ui.render('hlFiles');
    }, function (e) {
      if (!isCurrent()) return;
      delete dirReads[dir];
      if (!Array.isArray(dirs[dir])) dirs[dir] = 'failed';
      if (!dir) filesState.problem = String(e.message || e);
      else if (quiet) { const folds = ui.tree.folds('hl-files'); if (folds) delete folds[dir]; }
      else ui.fail(e);
      ui.render('hlFiles');
    });
  }

  ui.tree.onFold('hl-files', function (_open, path, isOpen) {
    if (isOpen && filesState.dirs[path] !== 'failed') return;
    delete filesState.dirs[path];
    delete filesState.dirReads[path];
    const loaded = ui.tree.loaded('hl-files');
    if (loaded) delete loaded[path];
  });

  function filesTargetDir(id = ui.topic()?.id) {
    const raw = ui.topicViewSpec(id)?.args?.dir, clean = typeof raw === 'string' ? raw.trim().replace(/\/+$/, '') : '';
    const wanted = !clean ? '0:artifacts' : clean.includes(':') ? clean : '0:' + clean.replace(/^\/+/, '');
    /* A topic on another host may show the directories it refers to and nothing of its own, which is known once its roots are. */
    if (!roots.ready(id)) return ui.away(id ?? '') ? '' : wanted;
    const list = roots.list(id), root = parseKey(wanted).root;
    return list.some(function (r) { return r.root === root; }) ? wanted : list.length ? list[0].root + ':' : '';
  }
  function filesAncestors(dir) {
    const { root, path } = parseKey(dir), out = [root + ':'];
    if (!path) return out;
    let cur = '';
    for (const seg of path.split('/').filter(Boolean)) {
      cur = cur ? cur + '/' + seg : seg;
      out.push(root + ':' + cur);
    }
    return out;
  }
  function setFilesPick(path) {
    filesState.filesPick = path;
    filesState.filesResume = '';
    if (filesState.topic) ui.store.set(lastFileKey(filesState.topic), isLocalPreviewKey(path) ? '' : path);
  }

  function fileKey(path) {
    const id = 'file:' + path;
    ui.registerTempView({
      id, view: 'ws.file', requireOp: 'files.read', title: filesState.files[path]?.title || (filesState.files[path]?.path || parseKey(path).path).split(/[\\/]/).pop(), icon: 'file',
      data: function () { return ui.vm(ui.key('hlFile'), path, filesState.topic); },
    });
    return id;
  }

  function fileRead(p, force) {
    const current = ensureTopic();
    if (!current) return;
    const cached = filesState.files[p];
    if (cached && !force) return cached.reading || Promise.resolve(cached);
    if (force) filesState.fileVer[p] = (filesState.fileVer[p] || 0) + 1;
    const files = filesState.files, ver = filesState.fileVer[p];
    const request = isLocalPreviewKey(p)
      ? ui.request('GET', ui.apiPath('/api/topics/:id/files/local-preview/:token', { id: current.id, token: p.slice(6) }))
        .then(localPreviewFileState)
      : ui.request('GET', ui.apiPath('/api/topics/:id/file', { id: current.id }, fileParams(p)));
    const reading = request
      .catch(function (e) { return { problem: String(e.message || e) }; })
      .then(function (f) {
        if (filesState.files !== files || filesState.fileVer[p] !== ver) return;
        files[p] = f;
        fileVer.touch(p);
        ui.render([]);
        return f;
      });
    files[p] = { ...(cached || { loading: true }), reading };
    return reading;
  }

  function fileFrameKey(p, topic) { return 'file:' + topic + ':' + p + ':' + (filesState.fileVer[p] || 0); }
  function revealLabel(dir) {
    if (navigator.platform.startsWith('Mac')) return dir ? t('revealDirMac') : ui.tc('hl.files.revealMac');
    return ui.tc('hl.files.revealOther');
  }

  function fileModel(p, topic, canGoBack = false, slot) {
    if (!p || topic !== ensureTopic()?.id) return null;
    fileVer.get(p);
    fileRead(p, false);
    const f = filesState.files[p], path = f.path || parseKey(p).path, mode = filesState.mode[p] || 'render';
    const localPreview = isLocalPreviewKey(p) || !!f.ephemeral;
    const html = !localPreview && f.renderer === 'html', frameKey = fileFrameKey(p, topic);
    /* A page is shown in place only from its source; the viewer shows it without. */
    const viewer = filesState.locations[p] || (localPreview ? f.viewer : ((!html || ui.cant(topic, 'files.preview_source')) && f.viewer));
    const preview = html && !viewer && mode === 'render' ? f.url : '';
    const text = !preview && !viewer && f.kind === 'text', image = !viewer && f.kind === 'image';
    const showMd = text && !!f.text && f.renderer === 'markdown' && mode === 'render';
    return {
      path, key: p, canGoBack, toolbar: canGoBack || !viewer || !!slot,
      side: slot?.side || 'left', canClose: !!slot, canLink: slot?.canLink, linkLabel: ui.tc(filesState.link ? 'hl.files.linkOff' : 'hl.files.linkOn'),
      canReveal: !localPreview && !ui.cant(topic, 'files.reveal'), revealLabel: revealLabel(false),
      problem: f.problem || (!viewer && f.kind === 'binary' ? ui.tc('hl.files.binaryNotice', ui.formatSize(f.size)) : f.loading ? ui.tc('hl.common.loading') : ''),
      text: showMd ? f.text : f.text || '', mode, canPreview: html && !viewer, preview,
      previewTools: { frame: frameKey }, viewer, frameKey, canDocumentTools: text && f.capabilities?.annotatable,
      showMd, showText: text && !showMd,
      image, imageData: image ? { src: f.url + '?t=' + Math.round(f.modifiedAt), alt: p } : null,
      truncated: text && !!f.truncated,
    };
  }

  models.hlFiles = function () {
    const current = ensureTopic();
    if (!current) return { problem: ui.tc('hl.run.openTopicFirst') };
    const topic = ui.topicById(current.id);
    dirRead('');
    const open = ui.tree.ensureFolds('hl-files');
    const resume = filesState.filesResume, byAddress = isAddress(resume), known = roots.ready(current.id);
    const under = byAddress && !ui.away(topic?.id ?? '') ? undefined : rootIn(resume);
    if (resume && known && under !== undefined && !roots.list(current.id).some(function (r) { return r.root === under; })) setFilesPick('');
    else if (resume && ui.away(topic?.id ?? '') && !known) { /* it is not known yet whether that is still open */ }
    else if (byAddress) setFilesPick(resume);
    else if (resume) {
      const dir = treeParent(resume);
      filesAncestors(dir).forEach(function (key) { open[key] = true; dirRead(key, true); });
      const entries = filesState.dirs[dir];
      if (Array.isArray(entries)) setFilesPick(entries.some(function (e) { return !e.dir && e.path === resume; }) ? resume : '');
      else if (entries === 'failed') setFilesPick('');
    }
    if (ui.effectiveMain(current.id) === FILES_VIEW_ID) {
      const target = filesTargetDir(current.id);
      if (filesState.filesAutoDir !== target) {
        filesState.filesAutoDir = target;
        if (target) filesAncestors(target).forEach(function (dir) { open[dir] = true; dirRead(dir, true); });
      }
      const entries = filesState.dirs[target];
      if (Array.isArray(entries) && !filesState.filesPick && !filesState.filesResume && !filesState.filesCleared) {
        const first = entries.find(function (e) { return !e.dir; });
        if (first) setFilesPick(first.path);
      }
    }
    Object.keys(open).forEach(function (d) { if (open[d]) dirRead(d); });
    const may = function (op) { return !!topic && !ui.cant(topic.id, op); };
    const canRetain = may('files.retain'), canEdit = may('files.rename'), canMkdir = may('files.mkdir');
    const canReveal = may('files.reveal'), canLocate = may('files.locate');
    const tree = {};
    for (const [directory, entries] of Object.entries(filesState.dirs)) {
      if (!Array.isArray(entries)) continue;
      tree[directory] = entries.map(function (e) {
        const icon = e.dir ? 'folder' : /\.(png|jpe?g|gif|webp|svg)$/i.test(e.name) ? 'image' : /\.(md|txt)$/i.test(e.name) ? 'file' : 'code';
        const retention = e.retention;
        const detail = [e.dir ? '' : ui.formatSize(e.size), retention?.protected && ui.tc('hl.files.retained')].filter(Boolean).join(' · ');
        return {
          name: e.name, path: e.path, editKey: 'file:' + e.path, selectStem: !e.dir, dir: e.dir, icon, size: detail,
          canReveal, canLocate, revealLabel: revealLabel(!!e.dir),
          canRetain: canRetain && !!retention, retainLabel: ui.tc(retention?.retained ? 'hl.files.unretain' : 'hl.files.retain'),
          cur: !e.dir && [filesState.filesPick, filesState.compare].some(function (pick) { return pick && (e.path === pick || e.resource === pick); }),
          canCompare: !e.dir, canEdit: canEdit && e.canEdit, canMkdir: canMkdir && e.canMkdir,
        };
      });
    }
    return {
      problem: filesState.problem, tree,
      picked: !!filesState.filesPick, comparing: !!filesState.compare,
      ...filePanes(),
    };
  };

  models.hlFile = function (p, topic) {
    return p != null && ui.hasView('file:' + p) ? fileModel(p, topic) : null;
  };

  /* Files shows one document, or two side by side. Opening replaces the side last used.
     The two sides always hold different originals, and a right side never stands without a left one. */
  function filePanes() {
    const topic = filesState.topic;
    if (!filesState.compare) return { file: fileModel(filesState.filesPick, topic, backTarget('left') >= 0) };
    if (filesState.link && filesState.link.join() !== sideFrameKeys().join()) stopLink();
    const canLink = linkAspects().length > 0;
    if (canLink) autoLink();
    return {
      file: fileModel(filesState.filesPick, topic, backTarget('left') >= 0, { side: 'left', canLink }),
      compare: fileModel(filesState.compare, topic, backTarget('right') >= 0, { side: 'right' }),
    };
  }
  /* A tree path and a resource address can name the same original. */
  function originalOf(key) {
    if (!key || isAddress(key) || isLocalPreviewKey(key)) return key;
    const listed = filesState.dirs[treeParent(key)];
    return filesState.files[key]?.resource || (Array.isArray(listed) && listed.find(function (e) { return e.path === key; })?.resource) || key;
  }
  function sameOriginal(a, b) { return !!a && !!b && originalOf(a) === originalOf(b); }
  /* Each side keeps its browsing order. Going back lands on the latest entry the other side is not showing. */
  function backTarget(side) {
    const { pick, back } = slotOf(side), other = slotOf(side === 'right' ? 'left' : 'right').pick;
    for (let i = back.length - 1; i >= 0; i--) if (!sameOriginal(back[i], other) && !sameOriginal(back[i], pick)) return i;
    return -1;
  }
  function slotOf(side) {
    return side === 'right' ? { pick: filesState.compare, back: filesState.compareBack } : { pick: filesState.filesPick, back: filesState.filesBack };
  }
  /* Ending a link gives back the sound it took, on the page it muted, wherever that page is now shown. */
  function stopLink() {
    const muted = filesState.link && filesState.linkMuted;
    if (muted) frameOf(muted.frame)?.contentWindow?.postMessage({ channel: 'hostlet-frame/v1', type: 'link.control', resource: muted.resource, muted: false }, location.origin);
    filesState.link = false;
    filesState.linkMuted = null;
    linkAsk++;
  }
  function closeCompare() {
    filesState.compare = '';
    filesState.compareBack = [];
    filesState.side = 'left';
    filesState.linkDeclined = false;
    stopLink();
  }
  function showOn(side, p, back) {
    if (side === 'right') {
      filesState.compare = p;
      filesState.compareBack = back;
    } else {
      filesState.filesBack = back;
      setFilesPick(p);
    }
    filesState.side = side;
    filesState.linkDeclined = false;
    settleSides();
  }
  function settleSides() {
    if (!filesState.compare) return;
    if (!filesState.filesPick) {
      const { compare, compareBack } = filesState;
      closeCompare();
      showOn('left', compare, compareBack);
    } else if (sameOriginal(filesState.filesPick, filesState.compare)) closeCompare();
  }

  function pickFile(p, follow, side = filesState.compare ? filesState.side : 'left') {
    const { pick, back } = slotOf(side), other = slotOf(side === 'right' ? 'left' : 'right').pick;
    if (sameOriginal(p, other)) filesState.side = side === 'right' ? 'left' : 'right';
    else if (p !== pick) {
      stopLink();
      showOn(side, p, follow && pick ? back.concat(pick) : follow ? back : []);
    }
    filesState.filesCleared = false;
    ui.render('hlFiles');
  }

  let fileOpenTurn = 0;
  actions.hlTopicSet = function () { return ui.openTopicSettings(); };
  actions.hlFileOpen = async function ({ p, here, refresh, initialUrl, rendered, current }) {
    const topic = ensureTopic();
    if (!p || !topic) return;
    const opening = ++fileOpenTurn;
    cancelPreviewLocation();
    if (here) {
      delete filesState.locations[p];
      fileVer.touch(p);
      pickFile(p, false);
      return;
    }
    if (ui.viewOpen(FILES_VIEW_ID)) p = [filesState.filesPick, filesState.compare].find(function (shown) { return sameOriginal(shown, p); }) || p;
    const file = await fileRead(p, !!refresh);
    if (!file || opening !== fileOpenTurn || ui.topic()?.id !== topic.id || ui.route().route !== 'chat' || current?.() === false) return;
    if (rendered) filesState.mode[p] = 'render';
    if (initialUrl) filesState.locations[p] = initialUrl;
    else delete filesState.locations[p];
    fileVer.touch(p);
    if (ui.viewOpen(FILES_VIEW_ID)) pickFile(p, true);
    else ui.panel.openTab(fileKey(p));
    return file;
  };
  actions.hlFileBack = function (d) {
    fileOpenTurn++;
    cancelPreviewLocation();
    const side = d?.side === 'right' ? 'right' : 'left', at = backTarget(side), back = slotOf(side).back;
    if (at < 0) return;
    stopLink();
    showOn(side, back[at], back.slice(0, at));
    ui.render('hlFiles');
  };
  actions.hlFileCompareClose = function (d) {
    fileOpenTurn++;
    if (d.side === 'left') setFilesPick('');
    else closeCompare();
    settleSides();
    ui.render('hlFiles');
  };
  /* Two viewers of the same kind link what both declare. Linking starts by itself once both pages are ready,
     from where both actually are, asked fresh from each viewer. A side the user unlinked stays unlinked
     until either side shows another file. A reloaded viewer ends the link; a new one starts from both new pages. */
  let linkAsk = 0, linkAsked = '';
  const linkReports = new Map();
  function linkKind(p) {
    const f = filesState.files[p];
    return f?.capabilities?.link?.length ? String(f.viewer || '').split('?')[0] + '#' + (f.renderer || '') : '';
  }
  function linkAspects() {
    const left = filesState.filesPick, right = filesState.compare, kind = linkKind(left);
    if (!right || !kind || kind !== linkKind(right)) return [];
    const theirs = filesState.files[right].capabilities.link;
    return filesState.files[left].capabilities.link.filter(function (aspect) { return theirs.includes(aspect); });
  }
  function autoLink() {
    const frames = sideFrameKeys(), ready = filesState.linkReady;
    if (filesState.link || filesState.linkDeclined || ready.left?.frame !== frames[0] || ready.right?.frame !== frames[1]) return;
    const pair = ready.left.viewer + ' ' + ready.right.viewer;
    if (linkAsked === pair) return;
    linkAsked = pair;
    startLink();
  }
  function startLink() {
    const ask = ++linkAsk, frames = sideFrameKeys();
    const report = function (side) {
      return new Promise(function (resolve) {
        linkReports.set(side, resolve);
        linkControl(side, { report: ask });
      });
    };
    return Promise.all([report('left'), report('right')]).then(function ([left, right]) {
      const aspects = linkAspects();
      if (ask !== linkAsk || frames.join() !== sideFrameKeys().join() || !aspects.length) return;
      filesState.linkOffset = { time: right.time - left.time, scroll: right.scroll - left.scroll, page: right.page - left.page };
      filesState.linkViewers = { left: left.viewer, right: right.viewer };
      filesState.link = frames;
      if (aspects.includes('playback')) {
        filesState.linkMuted = { frame: frames[1], resource: filesState.files[filesState.compare].resource };
        linkControl('right', { muted: true });
      }
      ui.render('hlFiles');
    });
  }
  actions.hlFileLink = function () {
    filesState.linkDeclined = !!filesState.link;
    if (!filesState.link) return startLink();
    stopLink();
    ui.render('hlFiles');
  };
  /* Beside the file being read, or the one just closed when Files is too narrow to show the tree beside it. */
  function openCompare(p) {
    const left = filesState.filesPick || filesState.filesLast;
    if (!left || sameOriginal(left, p)) return pickFile(left || p, false, 'left');
    /* Already on the right beside the same left: nothing changes, so a link stays. */
    if (left === filesState.filesPick && sameOriginal(filesState.compare, p)) {
      filesState.side = 'right';
      ui.render('hlFiles');
      return;
    }
    fileOpenTurn++;
    cancelPreviewLocation();
    stopLink();
    if (left !== filesState.filesPick) showOn('left', left, []);
    showOn('right', p, []);
    fileRead(p, false);
    ui.render('hlFiles');
  }

  /* Which side is in use: the side of the element or frame just used, or of the viewer that sent a link. */
  function sideFrameKeys() {
    return ['left', 'right'].map(function (side) { return fileFrameKey(slotOf(side).pick, filesState.topic); });
  }
  function sideFrame(side) {
    const pick = slotOf(side).pick;
    return pick && frameOf(fileFrameKey(pick, filesState.topic));
  }
  function frameOf(key) {
    return document.querySelector('iframe[data-frame-key="' + CSS.escape(key) + '"]');
  }
  function sideOfWindow(source) {
    return ['left', 'right'].find(function (side) { return sideFrame(side)?.contentWindow === source; });
  }
  function useSide(element) {
    const section = filesState.compare && element?.closest?.('.vw-split-compare > section');
    if (section) filesState.side = section.previousElementSibling ? 'right' : 'left';
    return !!section;
  }
  document.addEventListener('pointerdown', function (event) {
    if (!useSide(event.target)) useSide(document.activeElement);
  }, { capture: true, signal: ui.signal });
  window.addEventListener('blur', function () {
    setTimeout(function () { useSide(document.activeElement); });
  }, { signal: ui.signal });

  function linkControl(side, command) {
    const resource = filesState.files[slotOf(side).pick]?.resource;
    sideFrame(side)?.contentWindow?.postMessage({ channel: 'hostlet-frame/v1', type: 'link.control', resource, ...command }, location.origin);
  }
  const follow = {
    playback: function (data, offset) {
      return ['play', 'pause', 'goto'].includes(data.event) && { event: data.event, time: Math.max(0, data.time + offset.time) };
    },
    scroll: function (data, offset) {
      return data.event === 'scroll' && { scroll: Math.min(1, Math.max(0, data.scroll + offset.scroll)) };
    },
    page: function (data, offset) {
      return data.event === 'page' && { page: Math.max(1, data.page + offset.page) };
    },
  };
  window.addEventListener('message', function (event) {
    const data = event.data;
    if (event.origin !== location.origin || data?.channel !== 'hostlet-frame/v1') return;
    const side = sideOfWindow(event.source);
    if (!side) return;
    if (data.type === 'nav.open' && filesState.compare) filesState.side = side;
    if (data.type !== 'link.changed') return;
    if (data.event === 'report') {
      if (data.report === linkAsk) linkReports.get(side)?.(data);
      return;
    }
    if (data.event === 'ready') {
      filesState.linkReady[side] = { frame: fileFrameKey(slotOf(side).pick, filesState.topic), viewer: data.viewer };
      if (filesState.compare) ui.render('hlFiles');
    }
    if (!filesState.link) return;
    /* A reloaded viewer is a new page: it no longer follows, and is no longer muted. */
    if (data.viewer !== filesState.linkViewers[side]) { stopLink(); ui.render('hlFiles'); return; }
    const other = side === 'left' ? 'right' : 'left', sign = side === 'left' ? 1 : -1, offset = filesState.linkOffset;
    const signed = { time: sign * offset.time, scroll: sign * offset.scroll, page: sign * offset.page };
    for (const aspect of linkAspects()) {
      const command = follow[aspect]?.(data, signed);
      if (command) linkControl(other, command);
    }
  }, { signal: ui.signal });

  actions.hlFilePickClose = function () {
    fileOpenTurn++;
    cancelPreviewLocation();
    filesState.filesBack = [];
    filesState.filesLast = filesState.filesPick;
    closeCompare();
    setFilesPick('');
    filesState.filesCleared = true;
    ui.render('hlFiles');
  };
  actions.hlFileMode = function (d) { cancelPreviewLocation(); filesState.mode[d.p] = d.v; fileVer.touch(d.p); ui.render([]); };
  actions.hlFileReload = function (d) { fileRead(d.p, true); };
  actions.hlFileReveal = function (d) {
    const current = ui.topic();
    if (current) return ui.request('POST', ui.apiPath('/api/topics/:id/reveal', { id: current.id }), fileParams(d.p)).catch(ui.fail);
  };
  actions.hlFileTreeAction = function (d, el) {
    const current = ensureTopic(), list = filesState.dirs[treeParent(d.k)];
    const row = Array.isArray(list) && list.find(function (one) { return one.path === d.k; });
    if (!current || !row) return;
    if (d.op === 'copy') return ui.copyText(row.fullPath, el);
    if (d.op === 'reveal') return actions.hlFileReveal({ p: row.path });
    if (d.op === 'compare') return openCompare(row.path);
    const target = { root: parseKey(row.path).root, path: row.fullPath };
    if (d.op === 'retain') {
      return ui.request('PUT', ui.apiPath('/api/topics/:id/files/retention', { id: current.id }), { resource: row.resource, on: !row.retention.retained }).catch(ui.fail);
    }
    if (d.op === 'remove') {
      ui.dialog({
        title: ui.tc(row.dir ? 'hl.files.deleteFolder' : 'hl.files.deleteFile'),
        text: ui.escapeHtml(ui.tc(row.dir ? 'hl.files.deleteFolderText' : 'hl.files.deleteFileText', row.fullPath)),
        ok: ui.tc('common.delete'), danger: true, alert: true, focus: 'cancel',
        on: function () { return ui.save(ui.request('DELETE', ui.apiPath('/api/topics/:id/files', { id: current.id }, target))); },
      });
      return;
    }
    if (d.op === 'rename') {
      ui.inlineEditOpen('file:' + row.path);
      return;
    }
    if (d.op !== 'mkdir') return;
    const label = ui.tc('hl.files.newFolder'), field = 'hl-file-tree-name';
    ui.dialog({
      title: label, ok: label, danger: false,
      fields: [{ id: field, label: ui.tc('hl.files.name'), value: '', req: true }],
      on: function () {
        const name = ui.val(field, true);
        if (!name.trim()) { ui.dialogError(ui.tc('hl.files.nameRequired')); return false; }
        return ui.save(ui.request('POST', ui.apiPath('/api/topics/:id/files/mkdir', { id: current.id }), { ...target, name }).then(function () {
          const folds = ui.tree.folds('hl-files');
          if (filesState.topic === current.id && folds) folds[row.path] = true;
        }));
      },
    });
  };
  actions.hlFileRenameSave = function (d) {
    const current = ensureTopic(), list = filesState.dirs[treeParent(d.k)];
    const row = Array.isArray(list) && list.find(function (one) { return one.path === d.k; });
    const name = String(d && d.v || '').trim();
    if (!current || !row || !name) return;
    const target = { root: parseKey(row.path).root, path: row.fullPath };
    return ui.request('POST', ui.apiPath('/api/topics/:id/files/rename', { id: current.id }), { ...target, name });
  };

  function treeKey(root, path) {
    const sep = root.dir.startsWith('/') ? '/' : '\\', prefix = root.dir.endsWith(sep) ? root.dir : root.dir + sep;
    if (path === root.dir) return root.root + ':';
    if (path.startsWith(prefix)) return root.root + ':' + path.slice(prefix.length).split(sep).join('/');
  }

  function fileTreeChanged(change) {
    const current = ui.topic();
    if (!change?.entry || !current || ui.route().route !== 'chat') return false;
    if (filesState.topic !== current.id) return false;
    const dirs = filesState.dirs;
    const roots = filesState.roots.length
      ? filesState.roots
      : Array.isArray(dirs['']) ? dirs[''].map(function (r) { return { root: r.root, dir: r.fullPath }; }) : [];
    const { path, nextPath } = change.entry;
    const changed = roots.flatMap(function (root) {
      const key = treeKey(root, path);
      return key ? [{ key, next: nextPath && treeKey(root, nextPath) }] : [];
    });
    const affected = function (key) {
      return changed.find(function (entry) { return key === entry.key || key.startsWith(entry.key + '/'); });
    };
    const relocate = function (key) {
      if (change.kind !== 'moved' && change.kind !== 'deleted') return;
      if (key === change.resource || key.startsWith(change.resource + '/')) {
        return change.nextResource ? change.nextResource + key.slice(change.resource.length) : '';
      }
      const match = affected(key);
      if (match) return match.next ? match.next + key.slice(match.key.length) : '';
    };
    if (!changed.length && !Object.keys(filesState.files).some((key) => relocate(key) !== undefined)) return false;
    followFiles(relocate);
    if (change.kind === 'moved' || change.kind === 'deleted') ui.render('hlFiles');
    else ui.drawSoon('hlFiles');
    return true;
  }
  /* Everything shown of a place that moved follows it, and what went away is closed. `relocate` gives the new key,
     '' for one that is gone, and nothing for one that is not concerned. */
  function followFiles(relocate) {
    const dirs = filesState.dirs, open = ui.tree.folds('hl-files') || {}, loaded = ui.tree.loaded('hl-files') || {};
    /* The listings come pushed; only those of a folder that moved or went away are dropped (an open one is read at
       its new place). */
    for (const key of Object.keys(dirs)) {
      if (relocate(key) !== undefined) {
        delete dirs[key];
        delete filesState.dirReads[key];
        delete loaded[key];
      }
    }
    for (const key of Object.keys(open)) {
      const next = relocate(key);
      if (next === undefined) continue;
      delete open[key];
      if (next) open[next] = true;
    }
    for (const key of Object.keys(filesState.files)) {
      const next = relocate(key);
      if (next === undefined) continue;
      delete filesState.files[key];
      filesState.fileVer[key] = (filesState.fileVer[key] || 0) + 1;
      if (next && filesState.mode[key]) filesState.mode[next] = filesState.mode[key];
      delete filesState.mode[key];
      delete filesState.locations[key];
      fileVer.touch(key);
      if (next) fileVer.touch(next);
    }
    filesState.filesBack = filesState.filesBack.map((key) => relocate(key) ?? key).filter(Boolean);
    filesState.compareBack = filesState.compareBack.map((key) => relocate(key) ?? key).filter(Boolean);
    filesState.filesLast = filesState.filesLast && (relocate(filesState.filesLast) ?? filesState.filesLast);
    const nextCompare = filesState.compare && relocate(filesState.compare);
    if (nextCompare) filesState.compare = nextCompare;
    else if (nextCompare === '') closeCompare();
    const nextPick = relocate(filesState.filesResume || filesState.filesPick);
    if (nextPick !== undefined) {
      if (filesState.filesResume) {
        filesState.filesResume = nextPick;
        ui.store.set(lastFileKey(filesState.topic), nextPick);
      } else setFilesPick(nextPick);
    }
    settleSides();
    const panelOpen = ui.panel.isOpen();
    for (const tab of ui.panel.tabs().filter(function (k) { return k.startsWith('file:'); })) {
      const next = relocate(tab.slice(5));
      if (next === undefined) continue;
      if (next) {
        const key = fileKey(next);
        ui.panel.ensureTab(key);
        if (ui.panel.active() === tab) ui.panel.showTab(key);
      }
      ui.panel.closeTab(tab);
      ui.deleteView(tab);
    }
    ui.panel.setOpen(panelOpen);

  }

  function openMountedFile({ topicId, resource }) {
    return ui.documents.openSource(topicId, { resource });
  }

  function openMarkdownPath(raw, _el, opts) {
    const current = ui.topic();
    if (!current || !raw) return;
    const rawStr = String(raw).trim();
    const mounted = ui.parseFileMount(rawStr);
    if (mounted) return opts?.allowLocalFiles === false ? undefined : openMountedFile(mounted);
    const hadFileScheme = /^file:/i.test(rawStr);
    let p = rawStr.replace(/^file:/i, '').replace(/^\/\/localhost\//i, '/').replace(/^\/{2,}/, '/').replace(/(?:#L\d+(?:-L?\d+)?|:\d+(?:-\d+)?)$/, '');
    try { p = decodeURIComponent(p); } catch (_) {}
    if (!p) return;
    if (hadFileScheme || p.startsWith('/') || p.startsWith('\\') || /^~[\\/]/.test(p) || /^[A-Za-z]:[\\/]/.test(p)) {
      if (ui.away(current.id) || !opts?.allowLocalFiles) return;
      return ui.documents.openSource(current.id, { path: p }, { allowLocalPreview: true });
    }
    return actions.hlFileOpen({ p: '0:' + p.replace(/^\.\//, '') });
  }

  function openLocalPreview(view, opts) {
    const topic = ensureTopic();
    if (!topic || !view?.preview) return;
    fileOpenTurn++;
    cancelPreviewLocation();
    const key = 'local:' + view.preview;
    filesState.files[key] = localPreviewFileState(view);
    delete filesState.locations[key];
    fileVer.touch(key);
    if (opts?.current?.() === false) return;
    if (ui.viewOpen(FILES_VIEW_ID)) pickFile(key, true);
    else ui.panel.openTab(fileKey(key));
    opts?.after?.();
    return filesState.files[key];
  }

  async function openResourceFile(source, open, opts) {
    const p = source.resource, rendered = !!open.previewUrl;
    if (rendered) {
      const page = Array.from(previewPages.values()).find((page) => page.source?.resource === p && previewCurrentPage(page));
      if (page) return openPreviewLocation(page.topicId, source, page.frame.dataset.frameKey, opts, page);
    }
    let initialUrl = rendered ? undefined : open.initialUrl;
    if (!rendered && opts.dispatched && (initialUrl || open.renderer !== 'html' && open.frame)) {
      initialUrl = (initialUrl || open.url) + '#dispatched-open';
    }
    const file = await actions.hlFileOpen({ p, initialUrl, rendered, current: opts.current });
    if (!file) return;
    if (file.problem) return opts.unavailable(file.problem);
    if (rendered) return openPreviewLocation(filesState.topic, source, fileFrameKey(p, filesState.topic), opts);
    opts.after?.();
  }

  /* ── Web preview tabs (non-desktop iframe + desktop native WebContentsView) ── */
  const desktopBrowserVer = ui.keyed('desktopBrowser');
  function desktopBrowserApi() {
    const api = typeof ui.desktopBrowser === 'function' ? ui.desktopBrowser() : null;
    return api && typeof api.getState === 'function' ? api : null;
  }

  let desktopSnapshot = { revision: 0, dockedTabId: null, activeAgentTabs: {}, tabs: [] };
  const selectedTabByTopic = new Map();
  const humanPinnedByTopic = new Map();
  const lastSeenAgentActByTopic = new Map();
  let pendingDesktopFocus = null;
  let unsubDesktopState = null;
  let unsubDesktopFocus = null;

  function desktopTabsForTopic(topicId) {
    if (!topicId || !Array.isArray(desktopSnapshot.tabs)) return [];
    return desktopSnapshot.tabs.filter(function (tab) { return tab.topicId === topicId; });
  }

  function desktopMaxAgentActivity(topicTabs) {
    let max = 0;
    for (const tab of topicTabs) {
      if ((tab.lastAgentActivityAt || 0) > max) max = tab.lastAgentActivityAt;
    }
    return max;
  }

  function resolveDesktopSelection(topicId, topicTabs) {
    const activeAgentTabId = desktopSnapshot.activeAgentTabs?.[topicId] ?? null;
    const hasTab = function (id) { return id != null && topicTabs.some(function (t) { return t.tabId === id; }); };
    let selectedId = selectedTabByTopic.get(topicId) ?? null;
    if (selectedId != null && !hasTab(selectedId)) {
      selectedId = null;
      selectedTabByTopic.delete(topicId);
      humanPinnedByTopic.delete(topicId);
    }
    if (!humanPinnedByTopic.get(topicId) && hasTab(activeAgentTabId)) {
      selectedId = activeAgentTabId;
      selectedTabByTopic.set(topicId, selectedId);
    } else if (selectedId == null && topicTabs.length > 0) {
      selectedId = topicTabs[topicTabs.length - 1].tabId;
      selectedTabByTopic.set(topicId, selectedId);
    }
    return { selectedId, activeAgentTabId };
  }

  function hasDesktopBrowserActivity(topicId) {
    if (!desktopBrowserApi() || !topicId) return false;
    if (ui.topic()?.id === topicId && ui.viewOpen(PREVIEW_VIEW_ID)) return false;
    const topicTabs = desktopTabsForTopic(topicId);
    if (!topicTabs.length) return false;
    const maxAct = desktopMaxAgentActivity(topicTabs);
    if (maxAct <= 0) return false;
    const seen = lastSeenAgentActByTopic.get(topicId) || 0;
    return maxAct > seen;
  }

  function desktopTabLabel(tab) {
    if (tab.title && tab.title !== 'about:blank') return tab.title;
    if (tab.url && tab.url !== 'about:blank') {
      const parsed = URL.parse(tab.url);
      if (parsed) return parsed.host + (parsed.pathname && parsed.pathname !== '/' ? parsed.pathname : '');
      return tab.url;
    }
    return ui.tc('hl.preview.newTab');
  }

  function flushPendingDesktopFocus() {
    const focus = pendingDesktopFocus;
    if (!focus) return false;
    if (ui.route().route !== 'chat' || ui.topic()?.id !== focus.topicId) return false;
    if (!desktopTabsForTopic(focus.topicId).some(function (t) { return t.tabId === focus.tabId; })) return false;
    pendingDesktopFocus = null;
    pinHumanSelection(focus.topicId, focus.tabId);
    previewVer.touch(PREVIEW_VIEW_ID);
    desktopBrowserVer.touch('state');
    if (ui.viewOpen(PREVIEW_VIEW_ID)) ui.render([]);
    else ui.panel.openTab(PREVIEW_VIEW_ID, { from: null });
    return true;
  }

  function applyDesktopSnapshot(snapshot) {
    if (!snapshot || typeof snapshot !== 'object') return;
    desktopSnapshot = {
      revision: Number(snapshot.revision) || 0,
      dockedTabId: snapshot.dockedTabId ?? null,
      activeAgentTabs: snapshot.activeAgentTabs && typeof snapshot.activeAgentTabs === 'object' ? snapshot.activeAgentTabs : {},
      tabs: Array.isArray(snapshot.tabs) ? snapshot.tabs : [],
    };
    if (flushPendingDesktopFocus()) return;
    const topicId = ui.topic()?.id;
    if (topicId) {
      const topicTabs = desktopTabsForTopic(topicId);
      /* Always reconcile selection without stealing panel focus; unpinned topics track activeAgentTabId so reopening preview lands on it immediately. */
      resolveDesktopSelection(topicId, topicTabs);
      if (ui.route().route === 'chat' && ui.viewOpen(PREVIEW_VIEW_ID)) {
        const maxAct = desktopMaxAgentActivity(topicTabs);
        if (maxAct > (lastSeenAgentActByTopic.get(topicId) || 0)) lastSeenAgentActByTopic.set(topicId, maxAct);
      }
    }
    previewVer.touch(PREVIEW_VIEW_ID);
    desktopBrowserVer.touch('state');
    ui.render([]);
  }

  function pinHumanSelection(topicId, tabId) {
    pendingDesktopFocus = null;
    const activeAgentTabId = desktopSnapshot.activeAgentTabs?.[topicId] ?? null;
    selectedTabByTopic.set(topicId, tabId);
    /* Selecting any tab other than the currently active Agent tab (including before any Agent activity exists) pins focus. */
    humanPinnedByTopic.set(topicId, activeAgentTabId == null || activeAgentTabId !== tabId);
  }

  function applyDesktopFocus({ topicId, tabId }) {
    if (!topicId || tabId == null) return;
    pendingDesktopFocus = { topicId, tabId: Number(tabId) };
    if (flushPendingDesktopFocus()) return;
    if (ui.route().route !== 'chat' || ui.topic()?.id !== topicId) {
      ui.openTopic(topicId, { after: flushPendingDesktopFocus });
    }
  }

  function syncDesktopActiveTopic(topicId) {
    const api = desktopBrowserApi();
    if (api && typeof api.setActiveTopic === 'function') {
      void Promise.resolve(api.setActiveTopic({ topicId: topicId || null })).catch(function () {});
    }
  }

  function initDesktopBrowser() {
    const api = desktopBrowserApi();
    if (!api) return;
    if (typeof ui.setViewBadge === 'function') {
      ui.setViewBadge(PREVIEW_VIEW_ID, function () {
        desktopBrowserVer.get('state');
        return hasDesktopBrowserActivity(ui.topic()?.id);
      });
    }
    if (typeof api.onState === 'function') {
      unsubDesktopState = api.onState(applyDesktopSnapshot);
    }
    if (typeof api.onFocusRequest === 'function') {
      unsubDesktopFocus = api.onFocusRequest(applyDesktopFocus);
    }
    syncDesktopActiveTopic(ui.topic()?.id || null);
    void Promise.resolve(api.getState()).then(applyDesktopSnapshot, function () {});
  }

  function openDesktopTopicUrl(url, { replaceBlank = true, topicId } = {}) {
    const api = desktopBrowserApi();
    const targetTopicId = topicId !== undefined ? topicId : ensureTopic()?.id;
    if (!api || !targetTopicId || !url) return false;
    const stillOnTopic = function () { return ui.route().route === 'chat' && ui.topic()?.id === targetTopicId; };
    const topicTabs = desktopTabsForTopic(targetTopicId);
    const { selectedId } = resolveDesktopSelection(targetTopicId, topicTabs);
    const selectedTab = topicTabs.find(function (t) { return t.tabId === selectedId; });
    const canReuseBlank = replaceBlank && selectedTab && selectedTab.origin === 'human' && !selectedTab.ephemeral
      && selectedTab.mode !== 'window' && selectedTab.mode !== 'popup' && (!selectedTab.url || selectedTab.url === 'about:blank');

    if (canReuseBlank) {
      pinHumanSelection(targetTopicId, selectedTab.tabId);
      void Promise.resolve(api.navigate({ tabId: selectedTab.tabId, url })).catch(ui.fail);
      if (stillOnTopic()) {
        if (ui.viewOpen(PREVIEW_VIEW_ID)) ui.render([]);
        else ui.panel.openTab(PREVIEW_VIEW_ID, { from: null });
      }
      return true;
    }

    void Promise.resolve(api.open({ url, topicId: targetTopicId })).then(function (res) {
      if (!res?.ok || res.tabId == null) return;
      pinHumanSelection(targetTopicId, res.tabId);
      previewVer.touch(PREVIEW_VIEW_ID);
      desktopBrowserVer.touch('state');
      if (stillOnTopic()) {
        if (ui.viewOpen(PREVIEW_VIEW_ID)) ui.render([]);
        else ui.panel.openTab(PREVIEW_VIEW_ID, { from: null });
      }
    }, ui.fail);
    return true;
  }

  function previewTab(key) { return key === PREVIEW_VIEW_ID ? filesState.preview : ui.getView(key)?.preview; }
  function previewCurrent() {
    const tab = ui.route().tab;
    return tab && ui.getView(tab)?.preview ? tab : PREVIEW_VIEW_ID;
  }
  function previewFrameKey(key, tab) { return key + ':' + filesState.topic + ':' + tab.version; }

  models.hlBrowserCapsule = function () {
    desktopBrowserVer.get('state');
    const topicId = ui.topic()?.id;
    if (!hasDesktopBrowserActivity(topicId)) return { items: [] };
    return {
      items: [{
        key: 'desktop-browser:' + topicId,
        who: { kind: 'system', service: 'browser', name: t('browserName'), icon: 'globe' },
        live: 'streaming',
        label: t('browserActive'),
        tip: t('browserActiveTip'),
      }],
    };
  };

  models.hlPreview = function (key = PREVIEW_VIEW_ID) {
    const current = ensureTopic();
    previewVer.get(key);
    const api = desktopBrowserApi();
    if (api && key === PREVIEW_VIEW_ID) {
      desktopBrowserVer.get('state');
      const topicId = current?.id || null;
      const topicTabs = desktopTabsForTopic(topicId);
      const { selectedId, activeAgentTabId } = resolveDesktopSelection(topicId, topicTabs);
      const active = topicTabs.find(function (tab) { return tab.tabId === selectedId; }) || null;
      if (topicId && ui.viewOpen(PREVIEW_VIEW_ID)) {
        const maxAct = desktopMaxAgentActivity(topicTabs);
        if (maxAct > (lastSeenAgentActByTopic.get(topicId) || 0)) lastSeenAgentActByTopic.set(topicId, maxAct);
      }
      const isPoppedOut = !!active && active.mode === 'window';
      const isPopup = !!active && active.mode === 'popup';
      const pendingPopup = !isPopup
        ? (topicTabs.find(function (tab) { return tab.mode === 'popup' && !tab.popupVisible && tab.popupOf === active?.tabId; })
          || topicTabs.find(function (tab) { return tab.mode === 'popup' && !tab.popupVisible; })
          || null)
        : null;
      const desktopTabs = topicTabs.map(function (tab) {
        const label = desktopTabLabel(tab);
        const isSelected = !!active && tab.tabId === active.tabId;
        const agentDot = tab.tabId === activeAgentTabId && !isSelected && (tab.lastAgentActivityAt || 0) > 0;
        const tipParts = [label, tab.url && tab.url !== label ? tab.url : ''];
        if (tab.ephemeral) tipParts.push(t('ephemeralNotice'));
        if (tab.mode === 'popup') tipParts.push(t('openPopup'));
        return {
          tabId: tab.tabId,
          label,
          tip: tipParts.filter(Boolean).join(' · '),
          selected: isSelected,
          ephemeral: !!tab.ephemeral,
          poppedOut: tab.mode === 'window',
          isPopup: tab.mode === 'popup',
          agentDot,
        };
      });
      return {
        key,
        desktop: true,
        showDesktopTabs: desktopTabs.length > 0,
        desktopTabs,
        activeTabId: active ? active.tabId : null,
        inputId: 'hl-preview-url',
        input: active && active.url !== 'about:blank' ? active.url : '',
        src: '',
        title: active ? desktopTabLabel(active) : ui.tc('hl.pdl.s233'),
        noBack: !active || !active.canGoBack,
        noForward: !active || !active.canGoForward,
        empty: !active,
        isEphemeral: !!active?.ephemeral,
        isPoppedOut,
        isPopup,
        hasPendingPopup: !!pendingPopup,
        pendingPopupTabId: pendingPopup ? pendingPopup.tabId : null,
        canPopOut: !!active && !isPoppedOut && !isPopup,
        canDevTools: !!active,
        devToolsOpen: !!active?.devToolsOpen,
        nativeViewport: active && !isPoppedOut && !isPopup ? {
          tabId: active.tabId,
          key: 'desktop:' + topicId + ':' + active.tabId,
          title: desktopTabLabel(active),
        } : null,
        frameKey: '',
      };
    }

    const tab = previewTab(key);
    if (!tab) return null;
    const page = tab.addresses[tab.at], frameKey = previewFrameKey(key, tab);
    return {
      key,
      desktop: false,
      showDesktopTabs: false,
      inputId: key === PREVIEW_VIEW_ID ? 'hl-preview-url' : 'hl-' + key.replace(':', '-') + '-url',
      input: page?.input || '', src: page?.src || '', title: page?.input || ui.tc('hl.pdl.s233'),
      noBack: tab.at <= 0, noForward: tab.at >= tab.addresses.length - 1, empty: !page,
      frameKey,
    };
  };

  /** An http(s) address typed with or without its scheme (`github.com/x`), or nothing. */
  function webAddress(value) {
    const url = URL.parse(/^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? value : 'https://' + value);
    return url && /^https?:$/.test(url.protocol) && url.hostname.includes('.') && !/\s/.test(value) ? url.href : '';
  }

  function previewShow(input, key) {
    const current = ensureTopic(), value = String(input || '').trim();
    if (!current || !value) return;
    if (desktopBrowserApi()) {
      const target = ui.parsePreviewAddress(value)?.href || webAddress(value);
      if (!target) return ui.toast(ui.tc('hl.preview.invalidAddress'));
      return openDesktopTopicUrl(target);
    }
    key ??= previewCurrent();
    const tab = previewTab(key), src = ui.parsePreviewAddress(value)?.href;
    if (!src) {
      // A site that is not a local dev server cannot be framed here: open it the way any web link opens (the chosen
      // external browser; the desktop shell's built-in browser when that is the choice).
      const web = webAddress(value);
      return web ? ui.openUrl(web) : ui.toast(ui.tc('hl.preview.invalidAddress'));
    }
    fileOpenTurn++;
    if (tab.addresses[tab.at]?.src !== src) {
      tab.addresses.splice(tab.at + 1, Infinity, { input: value, src });
      tab.at++;
    }
    tab.version++;
    previewVer.touch(key);
    if (ui.viewOpen(key)) ui.render([]);
    else ui.panel.openTab(key, { from: null });
    return previewFrameKey(key, tab);
  }

  let previewId = 0;
  actions.hlPreviewNew = function () {
    const current = ensureTopic();
    const api = desktopBrowserApi();
    if (api && current) {
      const topicId = current.id;
      return void Promise.resolve(api.open({ url: 'about:blank', topicId })).then(function (res) {
        if (!res?.ok || res.tabId == null) return;
        pinHumanSelection(topicId, res.tabId);
        previewVer.touch(PREVIEW_VIEW_ID);
        desktopBrowserVer.touch('state');
        if (ui.route().route === 'chat' && ui.topic()?.id === topicId) {
          if (ui.viewOpen(PREVIEW_VIEW_ID)) {
            ui.render([]);
            requestAnimationFrame(function () { ui.focusField('hl-preview-url'); });
          } else {
            ui.panel.openTab(PREVIEW_VIEW_ID, {
              from: null,
              after: function () { requestAnimationFrame(function () { ui.focusField('hl-preview-url'); }); },
            });
          }
        }
      }, ui.fail);
    }
    const key = 'preview:' + ++previewId;
    const preview = previewState();
    ui.registerTempView({
      id: key, view: 'ws.preview', title: 't:hl.preview.newTab', icon: 'globe', preview,
      panelTitle: function () { return preview.addresses[preview.at]?.input; },
      data: function () { return ui.vm(ui.key('hlPreview'), key); },
    });
    ui.panel.openTab(key, {
      from: null,
      after: function () { requestAnimationFrame(function () { ui.focusField('hl-' + key.replace(':', '-') + '-url'); }); },
    });
  };
  actions.hlPreviewSelectTab = function (d) {
    const current = ensureTopic();
    if (!current || d?.tabId == null) return;
    pinHumanSelection(current.id, Number(d.tabId));
    previewVer.touch(PREVIEW_VIEW_ID);
    desktopBrowserVer.touch('state');
    ui.render([]);
  };
  actions.hlPreviewCloseTab = function (d) {
    const api = desktopBrowserApi();
    if (!api || d?.tabId == null) return;
    void Promise.resolve(api.close({ tabId: Number(d.tabId) })).catch(ui.fail);
  };
  actions.hlPreviewPopOut = function (d) {
    const api = desktopBrowserApi();
    if (!api || d?.tabId == null) return;
    void Promise.resolve(api.popOut({ tabId: Number(d.tabId) })).catch(ui.fail);
  };
  actions.hlPreviewDockBack = function (d) {
    const api = desktopBrowserApi();
    const current = ensureTopic();
    if (!api || d?.tabId == null) return;
    void Promise.resolve(api.dockBack({ tabId: Number(d.tabId), topicId: current?.id || null })).catch(ui.fail);
  };
  actions.hlPreviewOpenNormal = function (d) {
    const api = desktopBrowserApi();
    const current = ensureTopic();
    if (!api || !current || d?.tabId == null) return;
    const topicId = current.id;
    void Promise.resolve(api.openInNormalTab({ tabId: Number(d.tabId) })).then(function (res) {
      if (!res?.ok || res.tabId == null) return;
      pinHumanSelection(topicId, res.tabId);
      previewVer.touch(PREVIEW_VIEW_ID);
      desktopBrowserVer.touch('state');
      ui.render([]);
    }, ui.fail);
  };
  actions.hlPreviewDevTools = function (d) {
    const api = desktopBrowserApi();
    if (!api || d?.tabId == null) return;
    void Promise.resolve(api.toggleDevTools({ tabId: Number(d.tabId) })).catch(ui.fail);
  };
  actions.hlPreviewSpectate = function () {
    const current = ensureTopic();
    if (!current) return;
    pendingDesktopFocus = null;
    const topicId = current.id;
    const topicTabs = desktopTabsForTopic(topicId);
    const activeAgentTabId = desktopSnapshot.activeAgentTabs?.[topicId] ?? null;
    humanPinnedByTopic.set(topicId, false);
    if (activeAgentTabId != null && topicTabs.some(function (t) { return t.tabId === activeAgentTabId; })) {
      selectedTabByTopic.set(topicId, activeAgentTabId);
    }
    const maxAct = desktopMaxAgentActivity(topicTabs);
    if (maxAct > 0) lastSeenAgentActByTopic.set(topicId, maxAct);
    previewVer.touch(PREVIEW_VIEW_ID);
    desktopBrowserVer.touch('state');
    if (ui.viewOpen(PREVIEW_VIEW_ID)) ui.render([]);
    else ui.panel.openTab(PREVIEW_VIEW_ID, { from: null });
  };
  actions.hlPreviewGo = function (d, el) {
    const raw = String(el?.value || '').trim();
    const mounted = ui.parseFileMount(raw);
    if (mounted) return openMountedFile(mounted);
    const api = desktopBrowserApi();
    const current = ensureTopic();
    if (api && current && (!d?.key || d.key === PREVIEW_VIEW_ID)) {
      const target = ui.parsePreviewAddress(raw)?.href || webAddress(raw);
      if (!target) return ui.toast(ui.tc('hl.preview.invalidAddress'));
      const topicTabs = desktopTabsForTopic(current.id);
      const { selectedId } = resolveDesktopSelection(current.id, topicTabs);
      const active = topicTabs.find(function (tab) { return tab.tabId === selectedId; });
      if (active && active.mode !== 'window') {
        return void Promise.resolve(api.navigate({ tabId: active.tabId, url: target })).catch(ui.fail);
      }
      return openDesktopTopicUrl(target, { replaceBlank: false });
    }
    return previewShow(raw, d.key);
  };
  actions.hlPreviewHistory = function (d) {
    const api = desktopBrowserApi();
    const current = ensureTopic();
    if (api && current && (!d?.key || d.key === PREVIEW_VIEW_ID)) {
      const topicTabs = desktopTabsForTopic(current.id);
      const { selectedId } = resolveDesktopSelection(current.id, topicTabs);
      if (selectedId == null) return;
      return void Promise.resolve(d.step < 0 ? api.back({ tabId: selectedId }) : api.forward({ tabId: selectedId })).catch(ui.fail);
    }
    const tab = previewTab(d.key), next = tab.at + d.step;
    if (!tab.addresses[next]) return;
    tab.at = next;
    tab.version++;
    previewVer.touch(d.key);
    ui.render([]);
  };
  actions.hlPreviewReload = function (d) {
    const api = desktopBrowserApi();
    const current = ensureTopic();
    if (api && current && (!d?.key || d.key === PREVIEW_VIEW_ID)) {
      const topicTabs = desktopTabsForTopic(current.id);
      const { selectedId } = resolveDesktopSelection(current.id, topicTabs);
      if (selectedId == null) return;
      return void Promise.resolve(api.reload({ tabId: selectedId })).catch(ui.fail);
    }
    previewTab(d.key).version++;
    previewVer.touch(d.key);
    ui.render([]);
  };
  actions.hlPreviewExternal = function (d) {
    const api = desktopBrowserApi();
    const current = ensureTopic();
    if (api && current && (!d?.key || d.key === PREVIEW_VIEW_ID)) {
      const topicTabs = desktopTabsForTopic(current.id);
      const { selectedId } = resolveDesktopSelection(current.id, topicTabs);
      if (selectedId == null) return;
      return void Promise.resolve(api.openExternal({ tabId: selectedId })).catch(ui.fail);
    }
    const tab = previewTab(d.key);
    return ui.openUrl(new URL(tab.addresses[tab.at].src, location.origin).href);
  };
  actions.hlPreviewQuote = function (d) {
    const api = desktopBrowserApi();
    const current = ensureTopic();
    if (api && current && (!d?.key || d.key === PREVIEW_VIEW_ID)) {
      const topicTabs = desktopTabsForTopic(current.id);
      const { selectedId } = resolveDesktopSelection(current.id, topicTabs);
      const active = topicTabs.find(function (tab) { return tab.tabId === selectedId; });
      if (!active?.url || active.url === 'about:blank') return;
      ui.composeQuote({ kind: 'item', label: active.title || active.url, source: { url: active.url } });
      return;
    }
    const tab = previewTab(d.key), address = tab?.addresses[tab.at]?.src;
    if (!address) return;
    ui.composeQuote({ kind: 'item', label: address, source: { url: address } });
  };

  function canOpenPath(path) {
    if (ui.topicIdAtPath(path)) return true;
    const current = ui.topic();
    const dirs = [];
    if (current) {
      if (filesState.topic === current.id) {
        for (const r of filesState.roots) if (r?.dir) dirs.push(r.dir);
      }
      for (const anc of ui.topicPath(current.id)) {
        for (const ref of anc?.refs || []) if (ref?.path) dirs.push(ref.path);
      }
    }
    for (const topic of ui.topics()) if (topic?.dir) dirs.push(topic.dir);
    return dirs.some(function (dir) { return path === dir || path.startsWith(dir + '/'); });
  }

  /* ── Register generic console hooks ── */
  ui.registerExportDestination({
    id: 'work',
    label: ui.tc('hl.select.saveWork'),
    available: function (topic) { return !!topic && !ui.cant(topic.id, 'works.write'); },
    write: function ({ topicId, name, content }) {
      return ui.request('POST', ui.apiPath('/api/topics/:id/works/write', { id: topicId }), { path: name, content })
        .then(function () { ui.toast(ui.tc('hl.select.saved', name)); });
    },
  });

  ui.registerResourceProvider({
    resetTopic,
    resolveResource: function (topicId, { resource, path, locator }, sourceTopicId = topicId, opts) {
      const allowLocalPreview = !!opts?.allowLocalPreview && !ui.away(topicId);
      const localPreview = function () {
        return ui.request('POST', ui.apiPath('/api/topics/:id/files/local-preview', { id: topicId }), {
          path, ...(locator ? { locator: JSON.stringify(locator) } : {}),
        });
      };
      const hasKnownRoots = filesState.roots.length > 0 || ui.topics().some(function (t) { return !!t?.dir; });
      if (path !== undefined && allowLocalPreview && (path.startsWith('~/') || /^[A-Za-z]:[\\/]/.test(path) || (hasKnownRoots && !canOpenPath(path)))) {
        return localPreview();
      }
      const params = new URLSearchParams(path !== undefined ? { path } : { resource, sourceTopicId });
      if (locator) params.set('locator', JSON.stringify(locator));
      return ui.request('GET', ui.apiPath('/api/topics/:id/works/resource', { id: topicId }, params)).catch(function (error) {
        if (path !== undefined && error?.status === 404 && allowLocalPreview) return localPreview();
        throw error;
      });
    },
    parseViewerUrl: function (href) {
      const url = href && URL.parse(href, location.origin);
      if (url?.origin !== location.origin || url.pathname !== '/works/view.html') return null;
      const resource = url.searchParams.get('resource');
      return resource ? { resource, topicId: url.searchParams.get('topic') || undefined } : null;
    },
    observe: function (topicId, payload) {
      if (ui.cant(topicId, 'works.observe')) return Promise.resolve();
      return ui.request('POST', ui.apiPath('/api/topics/:id/works/events', { id: topicId }), payload);
    },
    openBrowser: function () {
      if (ui.viewVisible(FILES_VIEW_ID, 'panel')) ui.panel.openTab(FILES_VIEW_ID);
    },
    openFile: actions.hlFileOpen,
    openResourceFile,
    openLocalPreview,
    openPath: openMarkdownPath,
    panelContent: function (f, a) { return f === 'file' && a && a.p ? fileKey(a.p) : null; },
    fileModel,
    readFile: fileRead,
    openPreview: previewShow,
    openBuiltinUrl: function (url, topicId) { return openDesktopTopicUrl(url, { topicId }); },
    cancelPreviewLocation,
    readExternalSelection: previewReadSelection,
    clearExternalSelection: previewClearSelection,
    activePreviewPage: function () { return previewSelection; },
    previewDocument: function (frameKey) {
      const page = previewPages.get(previewFrame(frameKey));
      return page?.source ? { page, context: { ...page.source, topicId: page.topicId }, placement: previewAdapter(page) } : undefined;
    },
    documentTarget: function (path) {
      const current = ui.topic();
      const file = filesState.files[path];
      if (!current || !file?.resource || !file.capabilities?.annotatable) return undefined;
      return {
        topicId: current.id, resource: file.resource, path,
        title: file.path.split('/').pop(), hasModes: file.renderer === 'markdown' || file.renderer === 'html',
      };
    },
    restoreDocumentMode: function (path, locator) {
      if (locator?.view !== 'rendered' && locator?.view !== 'source') return;
      ensureTopic();
      const mode = locator.view === 'source' ? 'source' : 'render';
      if ((filesState.mode[path] || 'render') !== mode) actions.hlFileMode({ p: path, v: mode });
    },
    canOpenPath,
    resolveDirectory: function (path) {
      return ui.request('GET', ui.apiPath('/api/fs/dirs', null, { path })).then(function (dir) { return dir.path; });
    },
  });

  function refreshCurrentRoots() {
    const id = ui.topic()?.id;
    if (!id) return;
    ensureTopic();
    fetchRoots(id).then(function () { ui.render('hlFiles'); }, function () {});
  }

  ui.onTopicChange(function (nextId) {
    syncDesktopActiveTopic(nextId || null);
    if (nextId) {
      ensureTopic();
      fetchRoots(nextId).then(function () { ui.render('hlFiles'); }, function () {});
      flushPendingDesktopFocus();
    } else {
      resetTopic(null);
    }
  });
  initDesktopBrowser();
  refreshCurrentRoots();

  return {
    models,
    actions,
    events: {
      /* The fact that a resource was made, changed, moved or removed: drafts, the selection, folds and open tabs
         follow a move. What lists show comes pushed. */
      'resource.changed': function (change) {
        if (change?.kind === 'moved') ui.moveDocumentDrafts(change);
        fileTreeChanged(change);
      },
    },
    update() {
      for (const frame of previewPages.keys()) if (!frame.isConnected) previewDetach(frame);
    },
    dispose() {
      cancelPreviewLocation();
      if (unsubDesktopState) { try { unsubDesktopState(); } catch (_) {} unsubDesktopState = null; }
      if (unsubDesktopFocus) { try { unsubDesktopFocus(); } catch (_) {} unsubDesktopFocus = null; }
      syncDesktopActiveTopic(null);
      for (const frame of Array.from(previewPages.keys())) previewDetach(frame);
    },
  };
}
