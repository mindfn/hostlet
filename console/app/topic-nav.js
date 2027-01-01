/* Topic metadata comes in pages. Conversation status arrives separately, addressed by path. */
'use strict';
const HL_ARCHIVE_NODE = '__archived__';
const HL_NAV_ROW = pdlKeyed('hlNavRow');
const HL_NAV_BRANCH = pdlKeyed('hlNavBranch');
const HL_NAV_VER = pdlKeyed('hlNav');
const HL_TOPIC_CATALOG_VER = pdlKeyed('hlTopicCatalog');
const HL_TOPIC_LABEL = { title: function (id) { return hlTopicRef(id)?.title; } };
let HL_NAV_EXTRAS = new Map();
let HL_NAV_CUR_ID = '';
function hlNavTouch(id) { if (id) HL_NAV_ROW.touch(id); }
function hlNavTouchPath(id) {
  if (!id) return;
  HL_NAV_ROW.touch(id);
  const path = hlTopicPath(id);
  for (const t of path) HL_NAV_ROW.touch(t.id);
  if (path.at(-1)?.archivedAt != null) HL_NAV_ROW.touch(HL_ARCHIVE_NODE);
}
function hlNavSyncSelected() {
  const rawTopic = typeof hlTopicRaw === 'function' ? hlTopicRaw() : HL.topic;
  const sel = (typeof HL_TOPIC_OPEN !== 'undefined' && HL_TOPIC_OPEN?.id) || (S.route === 'chat' && rawTopic ? rawTopic.id : '');
  if (sel !== HL_NAV_CUR_ID) {
    hlNavTouch(HL_NAV_CUR_ID);
    hlNavTouch(sel);
    HL_NAV_CUR_ID = sel;
  }
  const hasNavTopic = !!(S.route === 'chat' && rawTopic && HL.topics.has(rawTopic.id));
  if (typeof HL_CHAT !== 'undefined') HL_CHAT.set('hasNavTopic', hasNavTopic);
  const extras = hlNavSelectedExtras();
  for (const [parent, id] of HL_NAV_EXTRAS) if (extras.get(parent) !== id) HL_NAV_BRANCH.touch(parent);
  for (const [parent, id] of extras) if (HL_NAV_EXTRAS.get(parent) !== id) HL_NAV_BRANCH.touch(parent);
  HL_NAV_EXTRAS = extras;
  const rootPage = HL_NAV.pages.get('');
  const showTree = !!(HL_NAV.archiveCount || rootPage?.next || rootPage?.failed ||
    rootPage?.ids.some(function (id) { return HL.topics.has(id); }) || extras.has(''));
  HL_NAV_VER.set('showTree', showTree);
}
beforeRender(hlNavSyncSelected);
const HL_NAV = { pages: new Map(), children: new Map(), total: 0, archiveCount: 0, treeVersion: -1, epoch: '',
  requests: new Set(), state: hlTopicStatusIndex(), stateSeq: -1, pendingState: null, search: null, expand: null };
const HL_NAV_BATCH = 64;
const HL_NAV_EXPAND_LIMIT = 1000;

function hlTopicPath(id, find = hlTopic) {
  const path = [];
  for (let t = find(id); t && !path.includes(t); t = t.parentId ? find(t.parentId) : null) path.unshift(t);
  return path;
}
function hlNavChild(id) { return HL_NAV.children.get(id) === true; }
function hlNavPath(id) { return hlTopicPath(id).map(function (t) { return t.id; }); }
function hlNavUnread(id) { return HL_NAV.state.own(hlNavPath(id)).unread || 0; }
function hlNavRemember(rows) {
  for (const { topic, hasChildren } of rows) {
    hlRememberTopic(topic);
    const prev = HL_NAV.children.get(topic.id);
    HL_NAV.children.set(topic.id, hasChildren);
    if (prev !== hasChildren) hlNavTouch(topic.id);
  }
}
const hlNavQuery = (query, signal) => hlFetch('POST', '/api/topics/navigation', query, signal);

function hlNavPageAt(parent) {
  let page = HL_NAV.pages.get(parent);
  if (!page) {
    page = { parent: parent, ids: [], loaded: false, version: -1, next: null };
    HL_NAV.pages.set(parent, page);
  }
  return page;
}
function hlNavOrder(t, view) {
  return { at: view === 'tree' ? (t.order ?? t.createdAt) : -t.lastActiveAt, id: t.id };
}
function hlNavCompare(a, b) { return (a.at - b.at) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0); }
function hlNavSetPageIds(page, ids) {
  if (page.ids.length !== ids.length || ids.some(function (id, i) { return page.ids[i] !== id; })) {
    page.ids = ids;
    HL_NAV_BRANCH.touch(page.parent);
  }
}
function hlNavFailed(page, failed) {
  if (!!page.failed === failed) return;
  page.failed = failed;
  if (!page.next || !page.loaded || page.stale) HL_NAV_BRANCH.touch(page.parent);
  hlNavTouch('@more:' + page.parent);
}
function hlNavArchiveChanged(previous) {
  if (previous === HL_NAV.archiveCount) return;
  HL_NAV_VER.touch('meta');
  hlNavTouch(HL_ARCHIVE_NODE);
  if (Boolean(previous) !== Boolean(HL_NAV.archiveCount)) HL_NAV_BRANCH.touch('');
}
function hlNavRead(pages, more = false, view = 'tree') {
  const controller = new AbortController();
  const job = { controller: controller, pages: pages };
  for (const page of pages) {
    page.request = job;
    hlNavFailed(page, false);
  }
  HL_NAV.requests.add(job);
  const query = { view: view, parents: pages.map(function (p) { return { id: p.parent, ...(more && p.next ? { cursor: p.next } : {}) }; }) };
  return hlNavQuery(query, controller.signal).then(function (data) {
    if (controller.signal.aborted || (HL_NAV.epoch && data.epoch !== HL_NAV.epoch)) return;
    if (data.treeVersion < HL_NAV.treeVersion) return;  /* A newer structural event already arrived. */
    if (!HL_NAV.epoch && data.epoch) {
      // The initial navigation read precedes SSE. Use it as the first tree baseline.
      HL_NAV.epoch = data.epoch;
      HL_NAV.treeVersion = data.treeVersion;
    }
    hlNavRemember(data.ancestors);
    for (const item of data.pages) {
      const page = HL_NAV.pages.get(item.parent);
      if (page?.request !== job) continue;
      hlNavRemember(item.items);
      const ids = item.items.map(function (row) { return row.topic.id; });
      hlNavSetPageIds(page, more ? [...new Set(page.ids.concat(ids))] : ids);
      if (!page.loaded || page.stale || !!page.next !== !!item.next) HL_NAV_BRANCH.touch(page.parent);
      page.next = item.next;
      if (more) {
        if (page.baseVersion == null) page.baseVersion = page.version;
      } else {
        page.baseVersion = data.treeVersion;
      }
      page.version = data.treeVersion;
      page.loaded = true;
      page.stale = false;
    }
    if (data.total !== undefined) {
      const prevArch = HL_NAV.archiveCount, prevTotal = HL_NAV.total;
      HL_NAV.total = data.total;
      HL_NAV.archiveCount = data.archiveCount;
      HL_NAV.countsVersion = data.treeVersion;
      if (prevTotal !== HL_NAV.total) HL_NAV_VER.touch('meta');
      hlNavArchiveChanged(prevArch);
    }
  }, function (error) {
    if (controller.signal.aborted) return;
    for (const page of pages) if (page.request === job) hlNavFailed(page, true);
    throw error;
  }).finally(function () {
    HL_NAV.requests.delete(job);
    for (const page of pages) if (page.request === job) page.request = null;
    if (HL.ready && !controller.signal.aborted) hlDrawSoon();
  });
}
function hlNavReloadParent(parent, minVersion, wantCount) {
  const page = HL_NAV.pages.get(parent);
  if (!page) return Promise.resolve();
  const prevJob = page.request;
  page.request = null;
  if (prevJob && prevJob.pages.length === 1) prevJob.controller.abort();
  const controller = new AbortController();
  const job = { controller: controller, pages: [page] };
  page.request = job;
  page.stale = true;
  hlNavFailed(page, false);
  HL_NAV.requests.add(job);
  const targetCount = Math.max(80, wantCount || page.ids.length);
  return (async function () {
    for (let attempt = 0; attempt < 5; attempt++) {
      const needVersion = Math.max(minVersion, HL_NAV.treeVersion);
      let cursor = null, next = null, version = needVersion, batchVersion = -1, retry = false;
      const seen = new Set(), collected = [];
      while (true) {
        const data = await hlNavQuery({ view: 'tree', parents: [{ id: parent, ...(cursor ? { cursor: cursor } : {}) }] }, controller.signal);
        if (controller.signal.aborted || page.request !== job || (HL_NAV.epoch && data.epoch !== HL_NAV.epoch)) return;
        if (data.treeVersion < HL_NAV.treeVersion || data.treeVersion < needVersion) { retry = true; break; }
        if (batchVersion >= 0 && data.treeVersion !== batchVersion) { retry = true; break; }
        batchVersion = data.treeVersion;
        version = data.treeVersion;
        hlNavRemember(data.ancestors);
        const item = data.pages[0];
        if (!item) break;
        hlNavRemember(item.items);
        for (const row of item.items) {
          if (seen.has(row.topic.id)) continue;
          seen.add(row.topic.id);
          collected.push(row.topic.id);
        }
        next = item.next;
        if (!next || collected.length >= targetCount) break;
        cursor = next;
      }
      if (retry) continue;
      if (controller.signal.aborted || page.request !== job) return;
      if (version < HL_NAV.treeVersion) continue;
      hlNavSetPageIds(page, collected);
      if (!page.loaded || page.stale || !!page.next !== !!next) HL_NAV_BRANCH.touch(parent);
      page.next = next;
      page.version = version;
      page.baseVersion = version;
      page.loaded = true;
      page.stale = false;
      return;
    }
    page.stale = true;
    HL_NAV_BRANCH.touch(parent);
  })().catch(function (error) {
    if (controller.signal.aborted || page.request !== job) return;
    page.stale = true;
    hlNavFailed(page, true);
    hlFail(error);
  }).finally(function () {
    HL_NAV.requests.delete(job);
    if (page.request === job) page.request = null;
    if (HL.ready && !controller.signal.aborted) hlDrawSoon();
  });
}
function hlNavStart() { return hlNavRead([hlNavPageAt('')]); }

function hlNavLookup(ids, signal) {
  const revision = HL_NAV.treeVersion;
  return hlNavQuery({ view: 'lookup', ids: ids }, signal).then(function (data) {
    if (signal?.aborted) return;
    if (data.treeVersion < HL_NAV.treeVersion && revision !== HL_NAV.treeVersion) return hlNavLookup(ids, signal);
    hlNavRemember(data.items);
    return data.items;
  });
}
function hlNavEnsure(id, signal) {
  const topic = hlTopic(id);
  const path = topic && hlTopicPath(id);
  if (path && !path[0].parentId) return Promise.resolve(topic);
  return hlNavLookup([id], signal).then(function () {
    if (signal?.aborted) return;
    const record = hlTopic(id);
    if (!record) throw new Error(tc('hl.boot.topicMissing'));
    return record;
  });
}

const HL_TOPIC_MISSING = new Set();
const HL_TOPIC_PENDING_REFS = new Set();
function hlTopicRef(id) {
  const topic = id && hlTopic(id);
  if (topic || !id || HL_TOPIC_MISSING.has(id) || HL_TOPIC_PENDING_REFS.has(id)) return topic;
  if (!HL_TOPIC_PENDING_REFS.size) queueMicrotask(function () {
    const ids = [...HL_TOPIC_PENDING_REFS];
    const groups = [];
    for (let at = 0; at < ids.length; at += 80) groups.push(ids.slice(at, at + 80));
    Promise.all(groups.map(function (g) { return hlNavLookup(g); })).then(function () {
      for (const id of ids) if (!hlTopic(id)) HL_TOPIC_MISSING.add(id);
      hlDrawSoon();
    }, hlFail).finally(function () {
      for (const id of ids) HL_TOPIC_PENDING_REFS.delete(id);
      /* An id requested while this batch was off the page can retry on the next paint. */
      const waiting = [...HL_TOPIC_PENDING_REFS];
      HL_TOPIC_PENDING_REFS.clear();
      for (const id of waiting) hlTopicRef(id);
    });
  });
  HL_TOPIC_PENDING_REFS.add(id);
  return topic;
}

let HL_TOPIC_CATALOG = null, HL_TOPIC_CATALOG_READ = null;
function hlTopicCatalogRead() {
  if (HL_TOPIC_CATALOG) return Promise.resolve(hlTopicCatalog());
  if (HL_TOPIC_CATALOG_READ) return HL_TOPIC_CATALOG_READ;
  HL_TOPIC_CATALOG_VER.touch('loading');
  return HL_TOPIC_CATALOG_READ = hlFetch('GET', '/api/topics').then(function (rows) {
    HL_TOPIC_CATALOG = new Set(rows.map(function (topic) { return topic.id; }));
    for (const topic of rows) if (!hlTopic(topic.id)) hlRememberTopic(topic);
    HL_TOPIC_CATALOG_VER.touch('list');
    return hlTopicCatalog();
  }).finally(function () { HL_TOPIC_CATALOG_READ = null; HL_TOPIC_CATALOG_VER.touch('loading'); });
}
function hlTopicCatalog() {
  HL_TOPIC_CATALOG_VER.get('list');
  if (!HL_TOPIC_CATALOG) {
    HL_TOPIC_CATALOG_VER.get('loading');
    if (!HL_TOPIC_CATALOG_READ && HL.ready) hlTopicCatalogRead().then(hlDrawSoon, hlFail);
    return [];
  }
  return [...HL_TOPIC_CATALOG].map(hlTopic).filter(Boolean);
}
VM.hlTopicPicker = function ({ q, parent, values = [] }) {
  const topics = hlTopicCatalog().filter(function (topic) { return topic.archivedAt == null; });
  const query = q.trim().toLowerCase();
  const current = !query && topics.find(function (topic) { return topic.id === parent; });
  const level = current?.id || '';
  const branches = !query && new Set(topics.map(function (topic) { return topic.parentId; }));
  const matches = function (title) { return title.toLowerCase().includes(query); };
  const items = topics.filter(function (topic) {
    return query ? matches(topic.title) : (topic.parentId || '') === level;
  }).sort(function (a, b) {
    return hlNavCompare(hlNavOrder(a, 'tree'), hlNavOrder(b, 'tree'));
  }).map(function (topic) {
    return { id: topic.id, title: query ? hlTopicPath(topic.id).map(function (t) { return t.title; }).join(' › ') : topic.title,
      chev: !!(branches && branches.has(topic.id)) };
  });
  if (!level && HL_TOPIC_CATALOG && values.length) {
    const live = new Set(topics.map(function (topic) { return topic.id; }));
    for (const value of values) if (!live.has(value.id) && matches(value.label)) items.push({ id: value.id, title: value.label });
  }
  return { items: items, heading: current ? current.title : '', up: current ? current.parentId || '' : null,
    empty: tc(HL_TOPIC_CATALOG_READ ? 'hl.common.loadingShort' : 'hl.chat.popNoTopics') };
};
/* Whether a topic not held yet belongs in a page the side column has loaded (within the part it has read). */
function hlNavAcceptTopic(topic) {
  if (topic.deletedAt !== null) return false;
  const archived = topic.archivedAt !== null;
  const page = HL_NAV.pages.get(archived ? HL_ARCHIVE_NODE : topic.parentId || '');
  return page?.loaded && (!page.next || hlNavCompare(hlNavOrder(topic, archived ? 'archive' : 'tree'), page.next) <= 0);
}
function hlNavTopicActivity(topicId, at) {
  const topic = hlTopic(topicId);
  if (!topic || !(at > topic.lastActiveAt)) return false;
  hlRememberTopic({ ...topic, lastActiveAt: at });
  const archive = HL_NAV.pages.get(HL_ARCHIVE_NODE);
  const page = topic.archivedAt != null ? archive : HL_NAV.pages.get(topic.parentId || '');
  if (page?.loaded && page.ids.includes(topicId)) {
    const view = page === archive ? 'archive' : 'tree';
    const ids = page.ids.slice().sort(function (a, b) { return hlNavCompare(hlNavOrder(hlTopic(a), view), hlNavOrder(hlTopic(b), view)); });
    hlNavSetPageIds(page, ids);
  }
  if (HL_NAV.search?.ids.includes(topicId)) {
    HL_NAV.search.ids = HL_NAV.search.ids.slice().sort(function (a, b) { return hlNavCompare(hlNavOrder(hlTopic(a), 'search'), hlNavOrder(hlTopic(b), 'search')); });
    HL_NAV_VER.touch('search');
  }
  return true;
}
/* A topic row pushed: the catalog of known topics follows it. */
function hlNavTopicPatched(topic) {
  HL_TOPIC_MISSING.delete(topic.id);
  if (HL_TOPIC_CATALOG) {
    if (topic.deletedAt === null) HL_TOPIC_CATALOG.add(topic.id); else HL_TOPIC_CATALOG.delete(topic.id);
    HL_TOPIC_CATALOG_VER.touch('list');
  }
}
/* How the tree moved with a topic's change (pushed after its row): counts, which parents have children, and the
   loaded pages it leaves or joins. */
function hlNavTreePatched(tree) {
  const state = HL_NAV;
  if (tree.version <= state.treeVersion) return;
  state.treeVersion = tree.version;
  if (tree.version > (state.countsVersion ?? -1)) {
    const prevArch = state.archiveCount, prevTotal = state.total;
    state.total += tree.totalDelta;
    state.archiveCount += tree.archiveDelta;
    if (prevTotal !== state.total) HL_NAV_VER.touch('meta');
    hlNavArchiveChanged(prevArch);
  }
  const id = tree.topicId, topic = hlTopic(id);
  if (topic) {
    const prev = state.children.get(id);
    state.children.set(id, tree.hasChildren);
    if (prev !== tree.hasChildren) hlNavTouch(id);
  } else state.children.delete(id);
  for (const { id: parentId, hasChildren } of tree.parents) if (hlTopic(parentId)) {
    const prev = state.children.get(parentId);
    state.children.set(parentId, hasChildren);
    if (prev !== hasChildren) hlNavTouch(parentId);
  }
  const reorderedParent = tree.reorderedParent;
  const current = !!topic && topic.deletedAt === null && (topic.archivedAt === null ? topic.parentId || '' : HL_ARCHIVE_NODE);
  const update = new Set([tree.oldParent || '', current, HL_ARCHIVE_NODE]);
  for (const parent of update) {
    const page = state.pages.get(parent);
    if (!page || page.stale || page.version >= tree.version) continue;
    if (reorderedParent !== undefined && parent === reorderedParent) continue;
    const wasInPage = page.ids.includes(id);
    const ids = page.ids.filter(function (one) { return one !== id; });
    const view = parent === HL_ARCHIVE_NODE ? 'archive' : 'tree';
    if (current === parent && hlNavAcceptTopic(topic)) {
      ids.push(id);
      ids.sort(function (a, b) { return hlNavCompare(hlNavOrder(hlTopic(a), view), hlNavOrder(hlTopic(b), view)); });
    } else if (wasInPage && current === parent && view === 'tree' && page.next) {
      const wantCount = Math.max(80, page.ids.length);
      page.next = null;
      page.stale = true;
      hlNavReloadParent(parent, tree.version, wantCount);
      continue;
    }
    hlNavSetPageIds(page, ids);
  }
  if (reorderedParent !== undefined) {
    const page = state.pages.get(reorderedParent);
    const chainVersion = page ? (page.baseVersion ?? page.version) : Infinity;
    if (page && chainVersion < tree.version) {
      const wantCount = Math.max(80, page.ids.length);
      if (!page.next && page.loaded && !page.stale) {
        const ids = page.ids.filter(function (one) { return one !== id; });
        if (current === reorderedParent && topic) ids.push(id);
        ids.sort(function (a, b) { return hlNavCompare(hlNavOrder(hlTopic(a), 'tree'), hlNavOrder(hlTopic(b), 'tree')); });
        hlNavSetPageIds(page, ids);
      }
      page.next = null;
      page.stale = true;
      hlNavReloadParent(reorderedParent, tree.version, wantCount);
    }
  }
  if (hlTopicFiltering()) hlNavSearch();
  const selected = HL.topic?.id;
  if (selected && topic && tree.oldParent !== topic.parentId && topic.deletedAt === null &&
      hlTopicPath(selected).some((one) => one.id === id)) {
    hlNavEnsure(selected).then(function () {
      if (HL.topic?.id === selected) { hlRevealTopic(selected); hlDrawSoon(); }
    }, hlFail);
  }
}

function hlNavListen(es) {
  function statusApplied() {
    HL_NAV_VER.set('hasTreeUnread', HL_NAV.state.totals([], 'tree').unread > 0);
    hlReadViewed();
    hlDrawSoon();
  }
  es.addEventListener('topic.status_ready', function (event) {
    const ready = JSON.parse(event.data);
    const newHost = !!HL_NAV.epoch && ready.epoch !== HL_NAV.epoch;
    const treeVersion = ready.treeVersion ?? -1;
    const missedTree = newHost || treeVersion !== HL_NAV.treeVersion;
    if (newHost) HL_NAV.countsVersion = -1;
    HL_NAV.epoch = ready.epoch;
    HL_NAV.treeVersion = treeVersion;
    const loading = HL_NAV.pendingState = { ready: ready, updates: [] };
    for (const page of HL_NAV.pages.values()) hlNavFailed(page, false);
    if (missedTree) {
      // Even a response with a newer version cannot continue a cursor from before a missed change.
      for (const job of HL_NAV.requests) {
        job.controller.abort();
        for (const page of job.pages) if (page.request === job) page.request = null;
      }
      HL_NAV.requests.clear();
      for (const page of HL_NAV.pages.values()) if (page.loaded) page.stale = true;
      HL_TOPIC_CATALOG = null;
      HL_TOPIC_CATALOG_VER.touch('list');
      HL_TOPIC_MISSING.clear();
      if (HL.topic) hlNavLookup([HL.topic.id]).then(hlDrawSoon, hlFail);
      if (hlTopicFiltering()) hlNavSearch();
    }
    hlDrawSoon();
    /* Updates wait for the snapshot. A failed read retries so the index does not stay frozen until the next reconnect. */
    const load = (delay) => hlFetch('GET', '/api/topics/status').then(function (snapshot) {
      if (HL_NAV.pendingState !== loading || snapshot.epoch !== ready.epoch) return;
      const fresh = hlTopicStatusIndex();
      fresh.apply(snapshot.operations);
      let seq = snapshot.seq;
      for (const update of loading.updates) if (update.seq > seq) {
        fresh.apply(update.operations);
        seq = update.seq;
      }
      HL_NAV.state = fresh;
      HL_NAV.stateSeq = seq;
      HL_NAV.pendingState = null;
      HL_NAV_ROW.touchAll();
      statusApplied();
    }, function (error) {
      if (HL_NAV.pendingState !== loading) return;
      hlFail(error);
      setTimeout(function () { if (HL_NAV.pendingState === loading) load(Math.min(delay * 2, 30000)); }, delay);
    });
    load(1000);
  });
  es.addEventListener('topic.status_changed', function (event) {
    const update = JSON.parse(event.data);
    if (update.epoch !== HL_NAV.epoch) return;
    if (HL_NAV.pendingState) { HL_NAV.pendingState.updates.push(update); return; }
    if (update.seq <= HL_NAV.stateSeq) return;
    const affected = HL_NAV.state.apply(update.operations);
    HL_NAV.stateSeq = update.seq;
    affected.ids.forEach(hlNavTouch);
    if (affected.archive) hlNavTouch(HL_ARCHIVE_NODE);
    statusApplied();
  });
}

function hlNavSelectedExtras() {
  const rawTopic = typeof hlTopicRaw === 'function' ? hlTopicRaw() : HL.topic;
  const path = hlTopicPath(rawTopic?.id, function (id) { return HL.topics.get(id); }), selected = path.at(-1);
  const result = new Map();
  if (!selected) return result;
  for (const topic of selected.archivedAt != null ? [selected] : path) {
    const parent = selected.archivedAt != null ? HL_ARCHIVE_NODE : topic.parentId || '';
    if (!HL_NAV.pages.get(parent)?.ids.includes(topic.id)) result.set(parent, topic.id);
  }
  return result;
}
function hlNavRows(parent, extras = HL_NAV_EXTRAS) {
  const lookup = function (id) { return HL.topics.get(id); };
  const page = HL_NAV.pages.get(parent), rows = (page?.ids || []).map(lookup).filter(Boolean);
  const extra = lookup(extras.get(parent));
  const archived = parent === HL_ARCHIVE_NODE;
  if (extra) {
    const view = archived ? 'archive' : 'tree';
    rows.push(extra);
    rows.sort(function (a, b) { return hlNavCompare(hlNavOrder(a, view), hlNavOrder(b, view)); });
  }
  return rows;
}
function hlNavFollow() {
  if (!HL.ready || S.space !== 'workspace' || hlTopicFiltering()) return;
  /* Opening the drawer renders the shell, so the same onRender pass resumes pending branches. */
  if (DRAWER_MEDIA.matches ? !S.navOpen : hlNavHidden()) return;
  const expand = HL_NAV.expand;
  if (expand && HL_NAV.requests.size) return;
  const open = hlTopicFolds(), needed = new Map(), demanded = new Set(), extras = hlNavSelectedExtras();
  const remembered = new Map();
  if (!expand) for (const key of Object.keys(open)) {
    if (!open[key]) continue;
    const parentKey = key.slice(0, Math.max(0, key.lastIndexOf('/')));
    const children = remembered.get(parentKey) ?? [];
    children.push(key);
    remembered.set(parentKey, children);
  }
  const demand = function (page, depth, more) {
    if (page.request || page.failed || demanded.has(page)) return;
    demanded.add(page);
    const level = expand ? depth : 0;
    const batch = needed.get(level) ?? [];
    batch.push({ page: page, more: more });
    needed.set(level, batch);
  };
  let count = 0, foldsChanged = false;
  const visit = function (parentKey, depth, inside) {
    const parent = hlTreeId(parentKey), page = hlNavPageAt(parent);
    if (!page.loaded || page.stale) {
      demand(page, depth, false);
      if (expand) return;
      if (!page.loaded && parent && parent !== HL_ARCHIVE_NODE) {
        // An open path saved by the tree can be read before its cold parent's page comes back.
        for (const key of remembered.get(parentKey) ?? []) visit(key, depth + 1, false);
        return;
      }
    }
    for (const topic of hlNavRows(parent, extras)) {
      const key = hlTreeKey(parentKey, topic.id);
      const scope = inside || expand?.root === topic.id;
      if (scope) count++;
      if (!hlNavChild(topic.id)) continue;
      if (expand && scope && count < HL_NAV_EXPAND_LIMIT && !open[key]) {
        open[key] = true;
        foldsChanged = true;
      }
      if (open[key]) visit(key, depth + 1, scope);
    }
    if (expand && inside && count < HL_NAV_EXPAND_LIMIT && page.next) demand(page, depth, true);
  };
  visit('', 0, !!expand && !expand.root);
  if (HL_NAV.archiveCount && open[HL_ARCHIVE_NODE]) visit(HL_ARCHIVE_NODE, 1, false);
  if (foldsChanged) { hlTopicFoldsSave(); hlDrawSoon(); }
  const layer = Math.min(...needed.keys());
  const pages = needed.get(layer);
  if (!pages?.length) { HL_NAV.expand = null; return; }
  const tree = pages.filter(function ({ page, more }) { return page.parent !== HL_ARCHIVE_NODE && more === pages[0].more; })
    .slice(0, HL_NAV_BATCH).map(function ({ page }) { return page; });
  const archive = pages.find(function ({ page }) { return page.parent === HL_ARCHIVE_NODE; });
  if (tree.length) hlNavRead(tree, pages[0].more).catch(hlFail);
  if (archive && (!expand || !tree.length)) hlNavRead([archive.page], archive.more, 'archive').catch(hlFail);
}
onRender(hlNavFollow);

function hlNavSearchKey() { return HU.topicQ.trim().toLowerCase(); }
let HL_NAV_SEARCH_TIMER;
function hlNavSearch(more) {
  clearTimeout(HL_NAV_SEARCH_TIMER);
  const previous = HL_NAV.search;
  previous?.controller.abort();
  if (!hlTopicFiltering()) { HL_NAV.search = null; HL_NAV_VER.touch('search'); return; }
  const key = hlNavSearchKey();
  if (more && (previous?.key !== key || !previous.next)) return;
  const search = HL_NAV.search = { key: key, ids: more ? previous.ids : [], next: more ? previous.next : null,
    loading: true, controller: new AbortController() };
  HL_NAV_VER.touch('search');
  const read = function () {
    hlNavQuery({ view: 'search', q: key, ...(search.next ? { cursor: search.next } : {}) }, search.controller.signal)
      .then(function (data) {
        if (HL_NAV.search !== search) return;
        if (data.treeVersion < HL_NAV.treeVersion) { hlNavSearch(more); return; }
        const page = data.pages[0];
        hlNavRemember([...data.ancestors, ...page.items]);
        search.ids = [...new Set(search.ids.concat(page.items.map(function (node) { return node.topic.id; })))];
        search.next = page.next;
        HL_NAV_VER.touch('search');
      }, function (error) {
        if (!search.controller.signal.aborted) { search.failed = true; HL_NAV_VER.touch('search'); hlFail(error); }
      }).finally(function () {
        if (HL_NAV.search !== search) return;
        search.loading = false;
        HL_NAV_VER.touch('search');
        hlDrawSoon();
      });
  };
  if (more) read(); else HL_NAV_SEARCH_TIMER = setTimeout(read, 120);
}
A.hlNavMore = function (d) {
  if (d.parent === 'search') { hlNavSearch(true); return; }
  const page = HL_NAV.pages.get(d.parent);
  if (page?.request || (!page?.next && !page?.failed)) return;
  return hlNavRead([page], page.loaded && !page.stale && !!page.next, d.parent === HL_ARCHIVE_NODE ? 'archive' : 'tree').catch(hlFail);
};
