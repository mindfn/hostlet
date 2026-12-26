/* Storage dialog and the system page's storage section: progressive scan (`storage.scan`), background cleanup
   (`storage.clean`) and the topic-root whitelist. Everything here talks to the storage plugin's own routes. */
export default function (ui) {
  const t = ui.t;
  /* The plugin's views; drawing touches only them. */
  const VIEWS = ['section', 'dialog', 'confirm'];
  const draw = function () { ui.render(VIEWS); };
  const drawSoon = function () { ui.drawSoon(VIEWS); };

  const CATS = [['image', 'catImage'], ['media', 'catMedia'], ['file', 'catFile']];
  const KINDS = ['tmp', 'cache', 'logs'];
  const ZONE_KEYS = { tmp: 'zoneTmp', attachments: 'zoneAttachments', other: 'zoneOther' };
  const ACCOUNT_KINDS = { cache: 'accCache', log: 'accLog', sessions: 'accSessions' };
  const ACCOUNT_ORDER = ['cache', 'log', 'sessions'];
  const SCAN_STALE_MS = 10 * 60_000;

  /* Bytes as the rest of the console writes them: B below 1 KiB, then KB / MB / GB with one decimal. */
  function size(n) {
    if (n < 1024) return n + ' B';
    const r = function (d) { return Math.round(n / d * 10) / 10; };
    return n >= 1073741824 ? ui.tc('format.gb', r(1073741824)) : n >= 1048576 ? ui.tc('format.mb', r(1048576)) : ui.tc('format.kb', r(1024));
  }

  const state = {
    report: null, scanning: false, scanStarting: false, scanCancelBusy: false,
    clean: null, cleanDismissed: '', cleanToasted: '', cleanStartedId: '', cancelBusy: false, busy: false,
    whitelist: null, whitelistLoading: false, whitelistBusy: false,
    view: null,
  };
  function view() {
    return state.view || (state.view = { view: 'overview', topicId: '', cats: ['image', 'media', 'file'], picked: new Set(), itemUnchecked: new Set(),
      backupPicked: new Set(), accountPicked: null, accountSeen: null, confirm: null, whitelistDirty: false });
  }
  function dialogOpen() {
    const d = ui.dialogState();
    return !!(d && (d.kind === 'hlStorage' || d.kind === 'hlStorageConfirm'));
  }

  /* ── progressive scan ─────────────────────────────────────────────────── */
  function scanRank(scan) {
    if (!scan) return -1;
    if (scan.status === 'done') return 4;
    if (scan.status === 'cancelled' || scan.status === 'failed') return 3;
    return scan.status === 'scanning' ? 1 : 0;
  }
  /* A reply that arrives after pushes already moved the same scan further is older news. */
  function scanAhead(prev, next) {
    if (!prev || !next || prev.id !== next.id) return false;
    const pr = scanRank(prev), nr = scanRank(next);
    if (pr !== nr) return pr > nr;
    if (!!prev.areasDone !== !!next.areasDone) return !!prev.areasDone;
    if (prev.topicsDone !== next.topicsDone) return prev.topicsDone > next.topicsDone;
    if (prev.accountsDone !== next.accountsDone) return prev.accountsDone > next.accountsDone;
    return !!prev.accountsComplete && !next.accountsComplete;
  }
  function scanApply(items, fromResource) {
    const list = Array.isArray(items) ? items : [];
    let summary = null;
    const accounts = [], topics = [];
    list.forEach(function (item) {
      if (!item) return;
      if (item.kind === 'summary') summary = item;
      else if (item.kind === 'account' && item.account) accounts.push(item.account);
      else if (item.kind === 'topic' && item.topic) topics.push(item.topic);
    });
    if (!summary) {
      if (fromResource) {
        state.report = null;
        state.scanning = false;
        state.scanCancelBusy = false;
        if (dialogOpen()) drawSoon();
      }
      return null;
    }
    const prevScan = state.report && state.report.scan;
    if (!fromResource && scanAhead(prevScan, summary.scan)) return state.report;
    accounts.sort(function (a, b) { return b.bytes - a.bytes || a.name.localeCompare(b.name); });
    topics.sort(function (a, b) { return b.reclaimable.bytes - a.reclaimable.bytes || b.usage.bytes - a.usage.bytes || a.id.localeCompare(b.id); });
    const report = {
      checkedAt: summary.scan.checkedAt,
      scan: summary.scan,
      disks: summary.disks || [],
      usage: summary.usage || { files: 0, bytes: 0 },
      categories: summary.categories,
      areas: summary.areas || [],
      accounts: accounts,
      topics: topics
    };
    state.report = report;
    state.scanning = summary.scan.status === 'scanning';
    if (!state.scanning) state.scanCancelBusy = false;
    if (summary.scan.status === 'done' && state.view) {
      const v = state.view, ids = new Set(topicTree(report).rows.map(function (row) { return row.id; }));
      v.picked.forEach(function (id) { if (!ids.has(id)) v.picked.delete(id); });
      if (v.view === 'topic' && !ids.has(v.topicId)) { v.view = 'topics'; v.topicId = ''; }
      const names = new Set(((report.categories.backups && report.categories.backups.items) || []).map(function (item) { return item.name; }));
      v.backupPicked.forEach(function (name) { if (!names.has(name)) v.backupPicked.delete(name); });
      if (v.accountPicked) {
        const keys = new Set();
        accounts.forEach(function (account) { account.items.forEach(function (item) { keys.add(accountKey(account, item)); }); });
        v.accountPicked.forEach(function (key) { if (!keys.has(key)) v.accountPicked.delete(key); });
        if (v.accountSeen) v.accountSeen.forEach(function (key) { if (!keys.has(key)) v.accountSeen.delete(key); });
      }
    }
    if (dialogOpen()) drawSoon();
    return report;
  }
  /* The scan collection is pushed only to pages that show it: held while the dialog is open. */
  const scanList = ui.resource('storage.scan', {
    key: function (item) { return item.key; },
    read: function () { return ui.request('GET', '/api/host/storage/scan'); }
  });
  scanList.hold(dialogOpen);
  scanList.on(function (items) { scanApply(items, true); });

  /* ── background cleanup ───────────────────────────────────────────────── */
  function cleanActive(job) {
    return !!(job && (job.status === 'running' || job.status === 'cancelling'));
  }
  function cleanNotes(job) {
    const notes = [];
    if (job.skippedTopics > 0) notes.push(t('cleanDoneSkippedTopics', job.skippedTopics));
    if (job.skipped > 0) notes.push(t('cleanDoneSkippedItems', job.skipped));
    if (job.failed > 0) notes.push(t('cleanDoneFailedItems', job.failed));
    return notes;
  }
  function cleanUpdated(job) {
    /* No job on the host (it restarted, or never cleaned): a row left from before goes. */
    if (!job) {
      if (!state.clean) return;
      state.clean = null;
      state.cancelBusy = false;
      draw();
      return;
    }
    const prev = state.clean;
    if (prev && prev.id === job.id && !cleanActive(prev) && cleanActive(job)) return;
    const wasActive = cleanActive(prev) && prev.id === job.id;
    const nowActive = cleanActive(job);
    state.clean = job;
    if (nowActive) {
      state.cleanDismissed = '';
      if (job.status === 'cancelling') state.cancelBusy = false;
    } else {
      state.cancelBusy = false;
      /* Only a job seen running on this page, or started from it, announces its end; a finished one read cold does not. */
      if (state.cleanToasted !== job.id && (wasActive || state.cleanStartedId === job.id)) {
        state.cleanToasted = job.id;
        const doneFiles = job.done ? job.done.files : 0;
        const doneBytes = size(job.done ? job.done.bytes : 0);
        const notes = cleanNotes(job);
        if (job.status === 'done') {
          ui.toast([t('done', doneFiles, doneBytes)].concat(notes).join(' · '));
        } else if (job.status === 'cancelled') {
          const remFiles = job.remaining ? job.remaining.files : 0;
          const remBytes = size(job.remaining ? job.remaining.bytes : 0);
          ui.toast(t('cleanCancelledSub', doneFiles, doneBytes, remFiles, remBytes));
        } else if (job.error && job.error.status === 409) {
          ui.toast(t('changed'));
        } else if (job.error && job.error.message) {
          ui.toast(job.error.message);
        }
        state.report = null;
        const d = ui.dialogState();
        if (d && d.kind === 'hlStorage') actions.scan(true);
      }
    }
    draw();
  }
  /* The cleaning job, a one-row collection: kept for the whole page once read, so a job started here still reports
     its end after the person moves elsewhere. */
  const cleanList = ui.resource('storage.clean', {
    resident: true,
    read: function () { return ui.request('GET', '/api/host/storage/clean').then(function (res) { return res && res.job ? [res.job] : []; }); }
  });
  cleanList.on(function (items) { cleanUpdated(Array.isArray(items) ? items[0] : null); });
  function cleanRows(onlyActive) {
    cleanList.list();
    const job = state.clean;
    if (!job) return [];
    const active = cleanActive(job);
    if (onlyActive && !active) return [];
    if (!active && state.cleanDismissed === job.id) return [];
    const pct = Math.max(0, Math.min(100, Number(job.percent) || 0));
    const doneBytes = size(job.done ? job.done.bytes : 0);
    const doneFiles = job.done ? job.done.files : 0;
    const remBytes = size(job.remaining ? job.remaining.bytes : 0);
    const remFiles = job.remaining ? job.remaining.files : 0;
    const notes = cleanNotes(job);
    let title = '', sub = '', dotTone = 'run', barTone = 'info', rowTone = 'run';
    let act = 'cleanCancel', actLabel = t('cleanStop'), danger = true, busy = false;
    if (job.status === 'running') {
      title = job.phase === 'verifying' && pct === 0 ? t('cleanVerifying') : t('cleanRunning', pct);
      sub = t('cleanProgressSub', doneBytes, doneFiles, remBytes, remFiles);
      if (job.current) sub = t('cleanProgressCurrent', sub, job.current);
      busy = state.cancelBusy;
      if (busy) actLabel = t('cleanStopping');
    } else if (job.status === 'cancelling') {
      title = t('cleanCancelling', pct);
      sub = t('cleanProgressSub', doneBytes, doneFiles, remBytes, remFiles);
      if (job.current) sub = t('cleanProgressCurrent', sub, job.current);
      barTone = 'warn';
      actLabel = t('cleanStopping');
      busy = true;
    } else if (job.status === 'done') {
      title = t('cleanDoneTitle');
      sub = [t('cleanDoneSub', doneFiles, doneBytes)].concat(notes).join(' · ');
      dotTone = 'ok'; barTone = 'ok'; rowTone = 'done';
      act = 'cleanDismiss'; actLabel = t('cleanDismiss'); danger = false;
    } else if (job.status === 'cancelled') {
      title = t('cleanCancelledTitle');
      sub = [t('cleanCancelledSub', doneFiles, doneBytes, remFiles, remBytes)].concat(notes).join(' · ');
      dotTone = 'warn'; barTone = 'warn'; rowTone = '';
      act = 'cleanDismiss'; actLabel = t('cleanDismiss'); danger = false;
    } else {
      const changed = !!(job.error && job.error.status === 409);
      title = t('cleanFailedTitle');
      sub = changed ? t('changed') : (job.error && job.error.message) || '';
      dotTone = changed ? 'warn' : 'danger'; barTone = dotTone; rowTone = '';
      act = 'cleanDismiss'; actLabel = t('cleanDismiss'); danger = false;
    }
    return [{ key: job.id, title: title, sub: sub, pct: pct, dotTone: dotTone, barTone: barTone, rowTone: rowTone,
      act: act, actLabel: actLabel, danger: danger, busy: busy }];
  }

  /* ── what the report holds ────────────────────────────────────────────── */
  /* Backups are rollback points: none is ticked until the owner ticks it. */
  function backupsOf(report, v) {
    const items = (report.categories.backups && report.categories.backups.items) || [];
    const picked = items.filter(function (item) { return v.backupPicked.has(item.name); });
    return { items: items, picked: picked, bytes: picked.reduce(function (n, item) { return n + item.bytes; }, 0) };
  }
  /* Account items, keyed by account and path. Cache and logs start ticked, session history does not. */
  function accountKey(account, item) { return account.accountId + '\n' + item.path; }
  function accountsOf(report, v) {
    const accounts = report.accounts || [], all = [];
    accounts.forEach(function (account) {
      account.items.forEach(function (item) { all.push({ key: accountKey(account, item), account: account, item: item }); });
    });
    if (!v.accountPicked) v.accountPicked = new Set();
    if (!v.accountSeen) v.accountSeen = new Set();
    all.forEach(function (x) {
      if (v.accountSeen.has(x.key)) return;
      v.accountSeen.add(x.key);
      if (x.item.kind !== 'sessions') v.accountPicked.add(x.key);
    });
    const picked = all.filter(function (x) { return v.accountPicked.has(x.key); });
    return { accounts: accounts, all: all, picked: picked, bytes: picked.reduce(function (n, x) { return n + x.item.bytes; }, 0) };
  }
  /* The topics that can be cleaned (not archived, not in the trash), and the tree they make. */
  function topicTree(report) {
    const rows = report.topics.filter(function (row) { return !row.deleted && !row.archived; });
    const ids = new Set(rows.map(function (row) { return row.id; })), kids = new Map();
    rows.forEach(function (row) {
      const parent = ids.has(row.parentId) ? row.parentId : '';
      if (!kids.has(parent)) kids.set(parent, []);
      kids.get(parent).push(row);
    });
    kids.forEach(function (list) { list.sort(function (a, b) { return b.reclaimable.bytes - a.reclaimable.bytes || b.usage.bytes - a.usage.bytes; }); });
    const below = function (id) { return (kids.get(id) || []).flatMap(function (row) { return [row.id].concat(below(row.id)); }); };
    return { rows: rows, kids: kids, below: below };
  }
  function topicAmount(row, v) {
    const total = { units: 0, files: 0, bytes: 0 };
    v.cats.forEach(function (cat) {
      const c = row.categories && row.categories[cat];
      if (!c) return;
      total.units += c.units || 0;
      total.files += c.files || 0;
      total.bytes += c.bytes || 0;
    });
    return total;
  }
  function selection(report, v) {
    const total = { topics: 0, units: 0, files: 0, bytes: 0, sets: [] };
    topicTree(report).rows.forEach(function (row) {
      if (!v.picked.has(row.id)) return;
      const amount = topicAmount(row, v);
      total.topics++;
      total.units += amount.units;
      total.files += amount.files;
      total.bytes += amount.bytes;
      v.cats.forEach(function (cat) {
        const set = row.categories && row.categories[cat];
        if (set && set.revision) total.sets.push({ topicId: row.id, category: cat, revision: set.revision });
      });
    });
    return total;
  }
  function topicItems(row, v) {
    return (row && row.items || []).filter(function (item) { return v.cats.includes(item.category); });
  }
  function catChips(v) {
    return CATS.map(function (c) { return { cat: c[0], label: t(c[1]), on: v.cats.includes(c[0]) }; });
  }
  function share(part, whole) {
    const pct = part / whole * 100;
    return pct < 0.01 ? '<0.01%' : (pct < 1 ? pct.toFixed(2) : Math.round(pct)) + '%';
  }
  ui.tree.onFold('hl-storage-tree', drawSoon);
  function scanPercent(scan) {
    if (!scan) return 0;
    if (scan.status === 'done') return 100;
    const areasPct = scan.areasDone ? 5 : 0;
    if (scan.topicsTotal > 0) {
      const topicsPct = Math.round((Math.min(scan.topicsDone, scan.topicsTotal) / scan.topicsTotal) * 85);
      const accPct = scan.accountsComplete ? 10 : Math.min(8, scan.accountsDone * 2);
      return Math.min(99, areasPct + topicsPct + accPct);
    }
    return Math.min(99, (scan.areasDone ? 50 : 0) + (scan.accountsComplete ? 49 : 0));
  }
  function scanRows(report) {
    const scan = report && report.scan;
    if (!scan || scan.status === 'done') return [];
    const pct = scanPercent(scan);
    const sub = t('scanProgressSub', scan.topicsDone, scan.topicsTotal, scan.accountsDone, size(report.usage ? report.usage.bytes : 0));
    if (scan.status === 'scanning') {
      const busy = state.scanCancelBusy;
      return [{ key: scan.id, title: t('scanRunning', pct), sub: sub, pct: pct, dotTone: 'run', barTone: 'info', rowTone: 'run',
        act: 'scanCancel', actLabel: t(busy ? 'scanStopping' : 'scanStop'), danger: true, busy: busy }];
    }
    if (scan.status === 'cancelled') {
      return [{ key: scan.id, title: t('scanCancelledTitle'), sub: sub, pct: pct, dotTone: 'warn', barTone: 'warn', rowTone: '',
        act: 'refresh', actLabel: t('scanRetry'), danger: false, busy: false }];
    }
    return [{ key: scan.id, title: t('scanFailedTitle'), sub: (scan.error && scan.error.message) || sub, pct: pct, dotTone: 'danger', barTone: 'danger', rowTone: '',
      act: 'refresh', actLabel: t('scanRetry'), danger: false, busy: false }];
  }

  /* ── whitelist ────────────────────────────────────────────────────────── */
  function whitelistData(data) {
    return {
      system: Array.isArray(data && data.system) ? data.system : [],
      entries: Array.isArray(data && data.entries) ? data.entries : []
    };
  }
  function whitelistLoad() {
    state.whitelistLoading = true;
    draw();
    return ui.request('GET', '/api/host/storage/whitelist').then(function (data) {
      state.whitelistLoading = false;
      state.whitelist = whitelistData(data);
      draw();
      return state.whitelist;
    }, function (error) {
      state.whitelistLoading = false;
      draw();
      ui.fail(error);
    });
  }
  function whitelistSave(entries) {
    if (state.whitelistBusy) return false;
    state.whitelistBusy = true;
    draw();
    return ui.request('PUT', '/api/host/storage/whitelist', { entries: entries }).then(function (data) {
      state.whitelist = whitelistData(data);
      state.whitelistBusy = false;
      view().whitelistDirty = true;
      draw();
      return true;
    }, function (error) {
      state.whitelistBusy = false;
      draw();
      ui.fail(error);
      return false;
    });
  }

  /* ── models ───────────────────────────────────────────────────────────── */
  function dialogModel() {
    const report = state.report, v = view();
    const cleaning = cleanRows(true);
    const scanning = scanRows(report);
    const cleanBusy = cleanActive(state.clean) || state.busy;
    if (v.view === 'whitelist') {
      const wl = state.whitelist;
      const busy = state.whitelistBusy;
      const customRows = (wl ? wl.entries : []).map(function (entry) {
        return { key: 'custom:' + entry, name: entry, entry: entry, sub: t('whitelistCustom'), removable: true, busy: busy };
      });
      const systemRows = (wl ? wl.system : []).map(function (item) {
        const owner = item.owner === 'core' ? t('whitelistCore') : (item.ownerTitle || item.owner);
        return { key: 'system:' + item.name, name: item.name, sub: item.about ? owner + ' · ' + item.about : owner, removable: false, busy: false };
      });
      return {
        subPage: true,
        cleanRows: cleaning,
        scanRows: [],
        subTitle: t('whitelist'),
        loading: !wl && state.whitelistLoading,
        whitelistPage: !!wl,
        whitelistBusy: busy,
        whitelistRows: customRows.concat(systemRows)
      };
    }
    const scan = report && report.scan;
    const isScanning = !!(scan && scan.status === 'scanning');
    if (!report || (scan && !scan.areasDone && isScanning)) return { loading: true, cleanRows: cleaning, scanRows: scanning };
    if (scan && !scan.areasDone) return { loading: false, cleanRows: cleaning, scanRows: scanning };
    const c = report.categories;
    if (v.view === 'overview') {
      const disk = report.disks[0], area = function (path) { return report.areas.find(function (a) { return a.path === path; }) || { files: 0, bytes: 0 }; };
      const row = function (key, title, sub, bytes, act, label, idle) {
        return { key: key, title: t(title), sub: sub, size: size(bytes), act: act || '', actLabel: label ? t(label) : '', primary: act === 'askKind', idle: !!idle };
      };
      const kinds = KINDS.map(function (k) {
        const can = c.cache.kinds[k] || { files: 0, bytes: 0 };
        const name = 'kind' + k[0].toUpperCase() + k.slice(1);
        return row(k, name, t(name + 'Sub', size(can.bytes)), area(k).bytes, 'askKind', 'clean', !can.revision || cleanBusy);
      });
      const topicsCan = c.topics.reclaimable;
      const topicsSub = isScanning
        ? t('topicsScanningSub', scan.topicsDone, scan.topicsTotal, size(topicsCan.bytes))
        : t('topicsSub', size(topicsCan.bytes));
      const accountsSub = isScanning && !scan.accountsComplete
        ? t('accountsScanningSub', scan.accountsDone, size(c.accounts.reclaimable.bytes - c.accounts.sessions.bytes))
        : t('accountsSub', size(c.accounts.reclaimable.bytes - c.accounts.sessions.bytes), size(c.accounts.sessions.bytes));
      return {
        overview: true,
        cleanRows: cleaning,
        scanRows: scanning,
        checkedAt: scan && scan.status === 'done' && scan.checkedAt ? scan.checkedAt : 0,
        stats: [{ l: t('used'), v: size(report.usage.bytes), tone: 'ok' }].concat(disk ? [
          { l: t('diskShare'), v: share(disk.hostlet, disk.total) },
          { l: t('diskFree'), v: size(disk.free) }] : []),
        /* Each disk counts only the Hostlet bytes stored on it (the topics folder may live on another disk). */
        disks: report.disks.map(function (one) {
          const used = one.total - one.free;
          return { key: one.key, title: t(one.key === 'topics' ? 'diskTopics' : 'disk'),
            sub: t('diskSub', size(one.hostlet), size(Math.max(0, used - one.hostlet)), size(one.free)),
            pct: Math.round(used / one.total * 100), tone: used / one.total > 0.9 ? 'danger' : used / one.total > 0.8 ? 'warn' : '' };
        }),
        categories: kinds.concat([
          row('topics', 'topics', topicsSub, c.topics.bytes, 'manage', 'manage', isScanning && !(report.topics && report.topics.length)),
          row('backups', 'backups', t('backupsSub', (c.backups.items || []).length), c.backups.bytes, 'manageBackups', 'manage', !(c.backups.items || []).length),
          row('accounts', 'accounts', accountsSub, c.accounts.bytes, 'manageAccounts', 'manage', !(report.accounts || []).length),
          row('plugins', 'plugins', t('pluginsSub'), c.plugins.bytes),
          row('database', 'database', c.database.legacy ? t('databaseLegacySub', size(c.database.legacy)) : t('databaseSub'), c.database.bytes),
          row('other', 'other', t('otherSub'), c.other.bytes)
        ]),
        refreshBusy: state.scanning || state.scanStarting,
        bar: false
      };
    }
    if (v.view === 'backups') {
      const backups = backupsOf(report, v);
      return {
        subPage: true,
        cleanRows: cleaning,
        scanRows: scanning,
        subTitle: t('backups'),
        backupsEmpty: !backups.items.length,
        backupsList: backups.items.length > 0,
        backups: backups.items.map(function (item) {
          return { key: item.name, name: item.name, size: size(item.bytes), on: v.backupPicked.has(item.name), modifiedAt: item.modifiedAt, files: item.files };
        }),
        bar: true,
        allOn: backups.items.length > 0 && backups.picked.length === backups.items.length,
        barText: t('backupSelected', backups.picked.length, size(backups.bytes)),
        cleanLabel: t('cleanTopic'),
        cleanOff: !backups.picked.length || cleanBusy,
        cleanAct: 'askBackups'
      };
    }
    if (v.view === 'accounts') {
      const chosen = accountsOf(report, v);
      return {
        subPage: true,
        cleanRows: cleaning,
        scanRows: scanning,
        subTitle: t('accounts'),
        accountsEmpty: !chosen.accounts.length,
        accountsList: chosen.accounts.length > 0,
        /* One group per account: what it holds, then its items by kind (cache, logs, session history). */
        accountGroups: chosen.accounts.map(function (account) {
          const note = account.busy ? t('accBusy') : account.sessionsKept ? t('accKept') : '';
          const items = account.items.slice().sort(function (a, b) {
            return ACCOUNT_ORDER.indexOf(a.kind) - ACCOUNT_ORDER.indexOf(b.kind) || a.path.localeCompare(b.path);
          });
          return {
            key: account.accountId, keep: true,
            title: [account.name, account.adapterTitle, size(account.bytes)].concat(note ? [note] : []).join(' · '),
            items: items.map(function (item) {
              const key = accountKey(account, item);
              const sub = t('accItemSub', item.path, item.files);
              return { key: key, name: t(ACCOUNT_KINDS[item.kind]), size: size(item.bytes), on: v.accountPicked.has(key),
                sub: item.kind === 'sessions' ? t('accSessionsNote') + ' · ' + sub : sub };
            })
          };
        }),
        bar: true,
        allOn: chosen.all.length > 0 && chosen.picked.length === chosen.all.length,
        barText: t('accSelected', chosen.picked.length, size(chosen.bytes)),
        cleanLabel: t('cleanTopic'),
        cleanOff: !chosen.picked.length || cleanBusy,
        cleanAct: 'askAccounts'
      };
    }
    const tree = topicTree(report);
    if (v.view === 'topic') {
      const topic = tree.rows.find(function (r) { return r.id === v.topicId; });
      if (!topic) {
        v.view = 'topics';
        v.topicId = '';
      } else {
        const filtered = topicItems(topic, v);
        const pickedItems = filtered.filter(function (item) { return !v.itemUnchecked.has(item.resource); });
        const pickedBytes = pickedItems.reduce(function (n, item) { return n + item.bytes; }, 0);
        return {
          detail: true,
          cleanRows: cleaning,
          scanRows: scanning,
          detailEmpty: !filtered.length,
          detailItems: filtered.length > 0,
          topicTitle: topic.title,
          cats: catChips(v),
          items: filtered.map(function (item) {
            const zoneLabel = t(ZONE_KEYS[item.zone] || 'zoneOther');
            const sub = item.isDir
              ? t('dirSub', zoneLabel, item.files, item.path)
              : t('fileSub', zoneLabel, t((CATS.find(function (x) { return x[0] === item.category; }) || ['', 'catFile'])[1]), item.path);
            return { resource: item.resource, name: item.name, sub: sub, size: size(item.bytes), on: !v.itemUnchecked.has(item.resource) };
          }),
          bar: true,
          allOn: filtered.length > 0 && pickedItems.length === filtered.length,
          barText: t('topicSummary', pickedItems.length, filtered.length, size(pickedBytes)),
          cleanLabel: t('cleanTopic'),
          cleanOff: !pickedItems.length || cleanBusy,
          cleanAct: 'askTopic'
        };
      }
    }
    const sum = function (row) {
      return (tree.kids.get(row.id) || []).reduce(function (n, child) { return n + sum(child); }, topicAmount(row, v).bytes);
    };
    const node = function (row) {
      const amount = topicAmount(row, v), has = tree.kids.has(row.id), subtree = sum(row);
      return {
        path: row.id,
        name: row.title,
        dir: has,
        on: v.picked.has(row.id),
        size: size(has ? subtree : amount.bytes),
        hasItems: (row.items && row.items.length > 0),
        summary: t(has ? 'nodeTree' : 'node', size(amount.bytes), size(subtree))
      };
    };
    const nodes = function (path) { return { items: (tree.kids.get(path || '') || []).map(node) }; };
    const chosen = selection(report, v);
    return {
      manage: true,
      cleanRows: cleaning,
      scanRows: scanning,
      manageEmpty: !tree.rows.length,
      manageTree: tree.rows.length > 0,
      tree: nodes,
      cats: catChips(v),
      bar: true,
      allOn: tree.rows.length > 0 && tree.rows.every(function (row) { return v.picked.has(row.id); }),
      barText: t('selected', chosen.topics, size(chosen.bytes)),
      cleanLabel: t('clean'),
      cleanOff: !chosen.units || cleanBusy,
      cleanAct: 'askTopics'
    };
  }

  /* ── actions ──────────────────────────────────────────────────────────── */
  function confirmAsk(confirm) {
    view().confirm = confirm;
    ui.dialog({ kind: 'hlStorageConfirm' });
  }
  function canAsk() {
    return !!state.report && !state.busy && !cleanActive(state.clean);
  }
  const actions = {
    /* Opening the dialog holds the scan collection and reuses a fresh snapshot or starts scanning. */
    open() {
      state.view = null;
      state.whitelist = null;
      ui.dialog({ kind: 'hlStorage' });
      return actions.scan(false);
    },
    scan(refresh) {
      const force = refresh === true;
      state.scanStarting = true;
      if (force) state.scanning = true;
      draw();
      const start = function () {
        return ui.request('POST', '/api/host/storage/scan', force ? { refresh: true } : {}).then(function (items) {
          state.scanStarting = false;
          scanApply(items, false);
          draw();
        });
      };
      return scanList.refresh().then(function () {
        const scan = state.report && state.report.scan;
        const fresh = !force && scan && scan.status === 'done' && !scan.stale && (Date.now() - scan.checkedAt <= SCAN_STALE_MS);
        if (fresh || (!force && scan && scan.status === 'scanning')) {
          state.scanStarting = false;
          draw();
          return;
        }
        return start();
      }).catch(function (error) {
        state.scanStarting = false;
        state.scanning = false;
        draw();
        ui.fail(error);
      });
    },
    refresh() { return actions.scan(true); },
    scanCancel() {
      if (!state.scanning || state.scanCancelBusy) return;
      state.scanCancelBusy = true;
      draw();
      return ui.request('POST', '/api/host/storage/scan/cancel').then(function (items) {
        scanApply(items, false);
      }, ui.fail).finally(function () {
        state.scanCancelBusy = false;
        draw();
      });
    },
    manage() { const v = view(); v.view = 'topics'; v.topicId = ''; draw(); },
    manageBackups() { const v = view(); v.view = 'backups'; v.topicId = ''; draw(); },
    manageAccounts() { const v = view(); v.view = 'accounts'; v.topicId = ''; draw(); },
    whitelist() {
      const v = view(); v.view = 'whitelist'; v.topicId = '';
      return whitelistLoad();
    },
    whitelistAdd(d) {
      const entry = String(d && d.v != null ? d.v : '').trim();
      if (!entry || !state.whitelist) return false;
      const cur = state.whitelist.entries, sys = state.whitelist.system;
      if (cur.indexOf(entry) >= 0 || sys.some(function (item) { return item.name === entry; })) return true;
      return whitelistSave(cur.concat([entry]));
    },
    whitelistRemove(d) {
      const entry = d && d.entry;
      if (!entry || !state.whitelist) return;
      const cur = state.whitelist.entries;
      if (cur.indexOf(entry) < 0) return;
      return whitelistSave(cur.filter(function (one) { return one !== entry; }));
    },
    backupTick(d) {
      const v = view();
      if (!d.name) return;
      if (v.backupPicked.has(d.name)) v.backupPicked.delete(d.name);
      else v.backupPicked.add(d.name);
      draw();
    },
    accountTick(d) {
      const v = view(), report = state.report;
      if (!report || !d.key) return;
      accountsOf(report, v);
      if (v.accountPicked.has(d.key)) v.accountPicked.delete(d.key);
      else v.accountPicked.add(d.key);
      draw();
    },
    inspect(d) { const v = view(); v.view = 'topic'; v.topicId = d.id || ''; v.itemUnchecked = new Set(); draw(); },
    back() {
      const v = view();
      if (v.view === 'topic') { v.view = 'topics'; v.topicId = ''; draw(); return; }
      if (v.view === 'whitelist') {
        v.view = 'overview'; v.topicId = '';
        const dirty = v.whitelistDirty; v.whitelistDirty = false;
        draw();
        if (dirty) actions.scan(true);
        return;
      }
      v.view = 'overview'; v.topicId = ''; draw();
    },
    cat(d) {
      const v = view(), on = v.cats.includes(d.cat);
      v.cats = on ? v.cats.filter(function (cat) { return cat !== d.cat; }) : v.cats.concat(d.cat);
      draw();
    },
    /* A box on a topic takes its subtopics with it, on or off. */
    tick(d) {
      const v = view(), report = state.report;
      if (!report) return;
      const on = !v.picked.has(d.id);
      [d.id].concat(topicTree(report).below(d.id)).forEach(function (id) { if (on) v.picked.add(id); else v.picked.delete(id); });
      draw();
    },
    itemTick(d) {
      const v = view();
      if (!d.resource) return;
      if (v.itemUnchecked.has(d.resource)) v.itemUnchecked.delete(d.resource);
      else v.itemUnchecked.add(d.resource);
      draw();
    },
    tickAll() {
      const v = view(), report = state.report;
      if (!report) return;
      if (v.view === 'backups') {
        const backups = backupsOf(report, v), every = backups.items.length > 0 && backups.picked.length === backups.items.length;
        backups.items.forEach(function (item) { if (every) v.backupPicked.delete(item.name); else v.backupPicked.add(item.name); });
      } else if (v.view === 'accounts') {
        const chosen = accountsOf(report, v), every = chosen.all.length > 0 && chosen.picked.length === chosen.all.length;
        chosen.all.forEach(function (x) { if (every) v.accountPicked.delete(x.key); else v.accountPicked.add(x.key); });
      } else if (v.view === 'topic') {
        const topic = topicTree(report).rows.find(function (r) { return r.id === v.topicId; });
        const filtered = topicItems(topic, v);
        const all = filtered.length > 0 && filtered.every(function (item) { return !v.itemUnchecked.has(item.resource); });
        filtered.forEach(function (item) { if (all) v.itemUnchecked.add(item.resource); else v.itemUnchecked.delete(item.resource); });
      } else {
        const rows = topicTree(report).rows;
        const all = rows.length > 0 && rows.every(function (row) { return v.picked.has(row.id); });
        rows.forEach(function (row) { if (all) v.picked.delete(row.id); else v.picked.add(row.id); });
      }
      draw();
    },
    askKind(d) {
      if (!canAsk()) return;
      const kind = d.key, info = state.report.categories.cache.kinds[kind];
      if (!info || !info.revision) return;
      const label = t('kind' + kind[0].toUpperCase() + kind.slice(1));
      confirmAsk({ mode: 'kind', body: { area: kind, revision: info.revision }, text: t('confirmKind', label, size(info.bytes)) });
    },
    askTopics() {
      if (!canAsk()) return;
      const chosen = selection(state.report, view());
      if (!chosen.sets.length) return;
      confirmAsk({ mode: 'topics', body: { topics: chosen.sets }, text: t('confirmTopics', chosen.topics, size(chosen.bytes), chosen.files) });
    },
    askTopic() {
      if (!canAsk()) return;
      const v = view(), topic = topicTree(state.report).rows.find(function (r) { return r.id === v.topicId; });
      if (!topic) return;
      const pickedItems = topicItems(topic, v).filter(function (item) { return !v.itemUnchecked.has(item.resource); });
      if (!pickedItems.length) return;
      const totalBytes = pickedItems.reduce(function (n, item) { return n + item.bytes; }, 0);
      confirmAsk({
        mode: 'topic',
        body: { topicId: topic.id, items: pickedItems.map(function (item) { return { resource: item.resource, version: item.version }; }) },
        text: t('confirmTopic', topic.title, size(totalBytes), pickedItems.length)
      });
    },
    askBackups() {
      if (!canAsk()) return;
      const backups = backupsOf(state.report, view());
      if (!backups.picked.length) return;
      confirmAsk({
        mode: 'backups',
        body: { backups: backups.picked.map(function (item) { return { name: item.name, version: item.version }; }) },
        text: t('confirmBackups', backups.picked.length, size(backups.bytes))
      });
    },
    askAccounts() {
      if (!canAsk()) return;
      const chosen = accountsOf(state.report, view());
      if (!chosen.picked.length) return;
      const byAccount = new Map();
      chosen.picked.forEach(function (x) {
        if (!byAccount.has(x.account.accountId)) byAccount.set(x.account.accountId, []);
        byAccount.get(x.account.accountId).push({ path: x.item.path, version: x.item.version });
      });
      confirmAsk({
        mode: 'accounts',
        body: { accounts: Array.from(byAccount, function (entry) { return { accountId: entry[0], items: entry[1] }; }) },
        text: t('confirmAccounts', byAccount.size, chosen.picked.length, size(chosen.bytes))
      });
    },
    confirmCancel() {
      if (state.busy) return;
      view().confirm = null;
      ui.dialog({ kind: 'hlStorage' });
    },
    confirmRun() {
      const v = view(), confirm = v.confirm;
      if (!confirm || !confirm.body || state.busy || cleanActive(state.clean)) return;
      state.busy = true;
      draw();
      return ui.request('POST', '/api/host/storage/clean', confirm.body).then(function (job) {
        state.cleanStartedId = job.id;
        if (!state.clean || state.clean.id !== job.id || cleanActive(state.clean)) state.clean = job;
        state.cleanDismissed = '';
        if (confirm.mode === 'topics') v.picked.clear();
        if (confirm.mode === 'topic') v.itemUnchecked.clear();
        if (confirm.mode === 'backups') v.backupPicked.clear();
        if (confirm.mode === 'accounts') { v.accountPicked = null; v.accountSeen = null; }
        v.confirm = null;
        state.report = null;
        ui.closeDialog();
        if (cleanActive(state.clean)) ui.toast(t('cleanStarted'));
      }, function (error) {
        if (error && error.status === 409) {
          ui.toast(t('cleanBusy'));
          return;
        }
        ui.fail(error);
      }).finally(function () {
        state.busy = false;
        draw();
      });
    },
    cleanCancel() {
      if (!cleanActive(state.clean) || state.cancelBusy) return;
      state.cancelBusy = true;
      draw();
      return ui.request('POST', '/api/host/storage/clean/cancel').then(function (res) {
        const job = res && res.job;
        if (job && (!state.clean || state.clean.id !== job.id || cleanActive(state.clean))) state.clean = job;
      }, ui.fail).finally(function () {
        state.cancelBusy = false;
        draw();
      });
    },
    cleanDismiss() {
      if (state.clean) state.cleanDismissed = state.clean.id;
      draw();
    }
  };

  return {
    models: {
      /* The system page's storage section: the entry, and the cleaning job (running or just ended). */
      section() { return { cleanRows: cleanRows(false) }; },
      dialog: dialogModel,
      confirm() {
        const confirm = view().confirm || {};
        return { text: confirm.text || '', busy: state.busy, confirmLabel: t(state.busy ? 'cleaning' : 'confirm') };
      }
    },
    actions: actions
  };
}
