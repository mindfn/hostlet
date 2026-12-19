/* The console and the document viewer share the same lookup for generated link labels. */
'use strict';
const REFERENCE_LABEL_SELECTOR = '[data-reference-label]';
const REFERENCE_LABEL_CACHE = new Map(), REFERENCE_LABEL_NODES = new WeakMap();
let referenceLabelQueue = [];
let referenceLabelFallback = () => '…';
let referenceLabelResourceLookup = (kind) => (kind === 'work' ? { labelMode: 'address', singleSegment: true, lineSuffix: false } : null);

function referenceLabelTarget(href, text) {
  const label = text.trim().replace(/^`([^`]+)`$/, '$1');
  const canonicalAddressResource = (raw) => {
    const match = /^res:([a-z][a-z0-9_-]*)\/([\w-]+)\/(.+)$/.exec(raw);
    if (!match) return null;
    const spec = referenceLabelResourceLookup(match[1]);
    if (!spec || spec.labelMode !== 'address') return null;
    const tail = spec.lineSuffix ? match[3].replace(/(?:#L\d+(?:-L?\d+)?|:\d+(?:-\d+)?)$/, '') : match[3];
    const parts = tail.split('/');
    if (!parts.length || (spec.singleSegment && parts.length !== 1)) return null;
    let decoded;
    try {
      decoded = parts.map(decodeURIComponent);
      if (decoded.some((part) => !part || /[/\\\0]/.test(part) || part === '.' || part === '..')) return null;
    } catch { return null; }
    return {
      canonical: ['res:' + match[1], match[2]].concat(decoded.map(encodeURIComponent)).join('/'),
      path: decoded.join('/'),
      rawPath: tail,
    };
  };
  if (href.startsWith('res:')) {
    const parsed = canonicalAddressResource(href);
    if (!parsed) return '';
    return label === parsed.rawPath || label === parsed.path || label === href || label === parsed.canonical ? parsed.canonical : '';
  }
  let fragment = href;
  if (!href.startsWith('#')) {
    const url = URL.parse(href);
    if (!url || url.origin !== location.origin || url.pathname !== '/' || url.search) return '';
    fragment = url.hash;
  }
  const item = /^#([\w-]+\/([^/?#\s]+))(?:\?source=[\w.%~-]+)?$/.exec(fragment);
  if (item) return label === item[2] || label === item[1] || label === fragment || label === href ? item[1] : '';
  const member = /^#(member-([^/?#\s]+))(?:\?edit)?$/.exec(fragment);
  if (member) return label === member[2] || label === member[1] || label === fragment || label === href ? member[1] : '';
  const topic = /^#(chat-([^/?#\s]+))(?:\?source=([\w.%~-]+))?$/.exec(fragment);
  if (!topic || !(label === topic[2] || label === topic[1] || label === fragment || label === href)) return '';
  if (topic[3]) {
    try {
      const parsed = JSON.parse(decodeURIComponent(topic[3]));
      const resAddr = typeof parsed?.resource === 'string' && parsed.resource.startsWith('res:') ? canonicalAddressResource(parsed.resource)?.canonical || '' : '';
      if (resAddr) return resAddr;
    } catch {}
  }
  return topic[1];
}

function referenceLabelFlush() {
  const queued = referenceLabelQueue;
  referenceLabelQueue = [];
  for (let from = 0; from < queued.length; from += 100) {
    const batch = queued.slice(from, from + 100);
    fetch('/api/console/reference-labels', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ addresses: batch.map((job) => job.address) }),
    }).then((response) => {
      if (!response.ok) throw new Error('HTTP ' + response.status);
      return response.json();
    }).catch((error) => {
      console.debug('Could not read reference labels:', error.message);
      return {};
    }).then((labels) => {
      for (const job of batch) {
        job.label = Object.hasOwn(labels, job.address) ? labels[job.address] : undefined;
        job.resolve();
      }
    });
  }
}

function referenceLabelLookup(address) {
  let job = REFERENCE_LABEL_CACHE.get(address);
  if (!job) {
    const { promise, resolve } = Promise.withResolvers();
    job = { address, promise, resolve };
    REFERENCE_LABEL_CACHE.set(address, job);
    referenceLabelQueue.push(job);
    if (referenceLabelQueue.length === 1) queueMicrotask(referenceLabelFlush);
  }
  return job;
}

function referenceLabelPaint(node, text) {
  if (node.textContent !== text) node.textContent = text;
}

function referenceLabelMount(node) {
  const address = node.dataset.referenceLabel;
  const job = referenceLabelLookup(address);
  const previous = REFERENCE_LABEL_NODES.get(node);
  // Keep an existing label visible while its address is refreshed.
  if (previous?.address !== address || Object.hasOwn(job, 'label')) {
    referenceLabelPaint(node, job.label || referenceLabelFallback());
  }
  if (previous === job) return job.promise;
  REFERENCE_LABEL_NODES.set(node, job);
  return job.promise.then(() => {
    if (REFERENCE_LABEL_CACHE.get(address) === job && node.dataset.referenceLabel === address) {
      referenceLabelPaint(node, job.label || referenceLabelFallback());
    }
  });
}

function referenceLabelsIn(root) {
  return Promise.all(Array.from(root.querySelectorAll(REFERENCE_LABEL_SELECTOR), referenceLabelMount));
}

function referenceLabelsRefresh(matches, clear = false) {
  const changed = new Set();
  for (const address of REFERENCE_LABEL_CACHE.keys()) {
    if (!matches(address)) continue;
    REFERENCE_LABEL_CACHE.delete(address);
    changed.add(address);
  }
  if (!changed.size) return;
  for (const node of document.querySelectorAll(REFERENCE_LABEL_SELECTOR)) {
    if (!changed.has(node.dataset.referenceLabel)) continue;
    if (clear) referenceLabelPaint(node, referenceLabelFallback());
    referenceLabelMount(node);
  }
}

function referenceLabelsListen(stream) {
  const on = (name, fn) => stream.addEventListener(name, (event) => fn(JSON.parse(event.data)));
  const message = (record, clear) => {
    const address = 'chat-' + record.topicId + '/' + record.id;
    referenceLabelsRefresh((href) => href === address, clear);
  };
  on('message.appended', (data) => message(data.message));
  on('message.changed', (data) => message(data.message));
  on('message.deleted', (data) => message(data, true));
  on('address.changed', ({ addresses }) => {
    const changed = new Set(addresses || []);
    if (changed.size) referenceLabelsRefresh((href) => changed.has(href));
  });
  on('members', (change) => {
    const ids = new Set(change.op === 'remove' ? change.ids : change.op === 'upsert' ? change.items.map((member) => member.id) : []);
    referenceLabelsRefresh((href) => {
      const member = /^member[-/]([^/?]+)/.exec(href);
      return !!member && (change.op === 'replace' || ids.has(member[1]));
    });
  });
  /* A topic renamed or moved to or out of the trash: the labels of addresses in it are read again; a topic now in the
     trash shows no stale label meanwhile. */
  const titled = new Map();   /* per topic pushed: the title and trash state its labels were last read for */
  on('topics', (change) => {
    const rows = (change.op === 'upsert' ? change.items : []).filter((topic) => {
      const shape = JSON.stringify([topic.title, topic.deletedAt]);
      if (titled.get(topic.id) === shape) return false;   /* a touch or another field: the labels stand */
      titled.set(topic.id, shape);
      return true;
    });
    if (change.op === 'remove') change.ids.forEach((id) => titled.delete(id));
    const ids = new Set(change.op === 'remove' ? change.ids : rows.map((topic) => topic.id));
    const deleted = new Set(change.op === 'remove' ? change.ids : rows.filter((topic) => topic.deletedAt !== null).map((topic) => topic.id));
    if (!ids.size) return;
    const topicOf = (href) => /^chat-([^/?]+)/.exec(href)?.[1] ?? /^res:[a-z][a-z0-9_-]*\/([^/?]+)\//.exec(href)?.[1];
    if (deleted.size) referenceLabelsRefresh((href) => deleted.has(topicOf(href)), true);
    referenceLabelsRefresh((href) => ids.has(topicOf(href)) && !deleted.has(topicOf(href)));
  });
  let connected = false;
  stream.addEventListener('open', () => {
    if (connected) referenceLabelsRefresh(() => true);
    connected = true;
  });
}
