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
        if (!job.pushed) job.label = Object.hasOwn(labels, job.address) ? labels[job.address] : undefined;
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

/* The host pushes the label of an address it answered for again when what it names changes (renamed, deleted, moved
   to or out of the trash): the rows for the addresses this page shows are painted as they come. Only a reconnect
   asks for them again. */
function referenceLabelsListen(stream) {
  stream.addEventListener('address.labels', (event) => {
    const change = JSON.parse(event.data);
    if (change.op !== 'upsert') return;
    const changed = new Map();
    for (const row of change.items || []) {
      const job = REFERENCE_LABEL_CACHE.get(row.address);
      if (!job) continue;
      job.pushed = true;
      job.label = row.label ?? undefined;
      changed.set(row.address, job);
    }
    if (!changed.size) return;
    for (const node of document.querySelectorAll(REFERENCE_LABEL_SELECTOR)) {
      const job = changed.get(node.dataset.referenceLabel);
      if (job) referenceLabelPaint(node, job.label || referenceLabelFallback());
    }
  });
  let connected = false;
  stream.addEventListener('open', () => {
    if (connected) referenceLabelsRefresh(() => true);
    connected = true;
  });
}
