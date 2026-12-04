/* The console and the document viewer share the same lookup for generated link labels. */
'use strict';
const REFERENCE_LABEL_SELECTOR = '[data-reference-label]';
const REFERENCE_LABEL_CACHE = new Map(), REFERENCE_LABEL_NODES = new WeakMap();
let referenceLabelQueue = [];
let referenceLabelFallback = () => '…';

function referenceLabelTarget(href, text) {
  let fragment = href;
  if (!href.startsWith('#')) {
    const url = URL.parse(href);
    if (!url || url.origin !== location.origin || url.pathname !== '/' || url.search) return '';
    fragment = url.hash;
  }
  const match = /^#([\w-]+\/([^/?#\s]+))(?:\?source=[\w.%~-]+)?$/.exec(fragment);
  const label = text.trim().replace(/^`([^`]+)`$/, '$1');
  return match && (label === match[2] || label === fragment || label === href) ? match[1] : '';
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
  on('topic.updated', ({ topic, trashChanged }) => {
    if (!trashChanged) return;
    const chats = new Set(trashChanged.map((id) => 'chat-' + id));
    referenceLabelsRefresh((href) => chats.has(href.split('/', 1)[0]), topic.deletedAt !== null);
  });
  let connected = false;
  stream.addEventListener('open', () => {
    if (connected) referenceLabelsRefresh(() => true);
    connected = true;
  });
}
