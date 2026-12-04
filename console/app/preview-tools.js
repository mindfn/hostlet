/* The preview frame owns its DOM. The console supplies its verified resource and the usual document tools. */
'use strict';
const HL_PREVIEW_PAGES = new Map(), HL_PREVIEW_CHANNEL = 'hostlet-frame/v1';
let hlPreviewSelection, hlPendingPreview;

function hlPreviewMount(value) {
  const url = URL.parse(value, location.origin);
  const route = url?.origin === location.origin && /^\/p\/([^/]+)\/[^/]+\//.exec(url.pathname);
  return route ? { url, topicId: route[1] } : null;
}
function hlPreviewFrame(key) {
  return document.querySelector('iframe[data-frame-key="' + CSS.escape(key) + '"]');
}
function hlPreviewSlot(key) {
  return document.querySelector('[data-document-frame="' + CSS.escape(key) + '"]');
}
function hlPreviewCurrentPage(page) {
  const { frame } = page;
  return HL_PREVIEW_PAGES.get(frame) === page && frame.src === page.src && hlFrameVisible(frame) && S.route === 'chat';
}
function hlPreviewRect(frame, rect) {
  if (!rect || ![rect.left, rect.top, rect.right, rect.bottom].every(Number.isFinite)) return null;
  const box = frame.getBoundingClientRect();
  const left = Math.max(0, rect.left), top = Math.max(0, rect.top);
  const right = Math.min(frame.clientWidth, rect.right), bottom = Math.min(frame.clientHeight, rect.bottom);
  if (right <= left || bottom <= top) return null;
  return new DOMRect(box.left + frame.clientLeft + left, box.top + frame.clientTop + top, right - left, bottom - top);
}

function hlPreviewPost(page, type, fields) { page.port.postMessage({ channel: HL_PREVIEW_CHANNEL, type, ...fields }); }
function hlPreviewReadSelection() {
  const page = hlPreviewSelection;
  if (!HL.topic || !page?.selection || !hlPreviewCurrentPage(page) || !page.source || hlTopic(HL.topic.id)?.archivedAt != null) return null;
  const { text, prefix, suffix, rect: box } = page.selection, rect = hlPreviewRect(page.frame, box);
  if (!rect) return null;
  const { topicId, resource, title } = page.source;
  return { block: page.frame.parentElement, rect, external: true, canAnnotate: hlTopic(topicId)?.archivedAt == null, ref: {
    topicId: HL.topic.id, sourceTopicId: topicId, kind: 'selection', label: title, excerpt: text,
    source: { resource, locator: { view: 'preview', text, prefix, suffix } }
  } };
}
function hlPreviewClearSelection() {
  if (!hlPreviewSelection) return;
  hlPreviewPost(hlPreviewSelection, 'preview.clearSelection');
  hlPreviewSelection.selection = null;
  hlPreviewSelection = undefined;
  hlSelectionSchedule();
}
function hlPreviewReadPayload(page, selection) {
  if (!selection || typeof selection.text !== 'string' || !hlPreviewRect(page.frame, selection.rect)) return null;
  const text = selection.text.trim().slice(0, 600);
  if (!text) return null;
  return { text, prefix: typeof selection.prefix === 'string' ? selection.prefix.slice(-48) : undefined,
    suffix: typeof selection.suffix === 'string' ? selection.suffix.slice(0, 48) : undefined, rect: selection.rect };
}

function hlPreviewDetach(frame) {
  const page = HL_PREVIEW_PAGES.get(frame);
  if (!page) return;
  if (hlPreviewSelection === page) { hlPreviewSelection = undefined; hlSelectionSchedule(); }
  page.locating?.finish(false);
  page.port.close();
  HL_PREVIEW_PAGES.delete(frame);
}
function hlPreviewConnect(frame) {
  hlPreviewDetach(frame);
  if (!hlPreviewMount(frame.src)) { hlDocumentSync(); return; }
  const { port1, port2 } = new MessageChannel();
  const page = { frame, src: frame.src, port: port1, anchors: new EventTarget(), serial: 0 };
  HL_PREVIEW_PAGES.set(frame, page);
  port1.onmessage = ({ data }) => hlPreviewReceive(page, data);
  frame.contentWindow.postMessage({ channel: HL_PREVIEW_CHANNEL, type: 'preview.connect' }, '*', [port2]);
  hlDocumentSync();
}

async function hlPreviewReceive(page, data) {
  if (data?.channel !== HL_PREVIEW_CHANNEL || HL_PREVIEW_PAGES.get(page.frame) !== page) return;
  if (data.type === 'preview.ready' && !page.source && typeof data.ticket === 'string' && data.ticket.length <= 8192 && typeof data.href === 'string') {
    const mounted = hlPreviewMount(data.href);
    if (!mounted) return;
    try {
      const source = await hlFetch('GET', '/api/topics/' + encodeURIComponent(mounted.topicId) + '/preview-source?ticket=' + encodeURIComponent(data.ticket));
      if (HL_PREVIEW_PAGES.get(page.frame) !== page || page.source || source.path !== mounted.url.pathname) return;
      page.source = { ...source, url: mounted.url.href };
      hlDocumentSync();
      if (hlPendingPreview?.key === page.frame.dataset.frameKey) {
        const pending = hlPendingPreview;
        hlCancelPreviewLocation();
        pending.finish(pending.resource === source.resource && await hlPreviewGoto(page, pending.locator));
      }
    } catch (error) { console.debug('Preview source was not accepted:', error.message); }
    return;
  }
  if (!page.source || !hlPreviewCurrentPage(page)) return;
  if (data.type === 'preview.selection') {
    page.selection = hlPreviewReadPayload(page, data.selection);
    if (page.selection) hlPreviewSelection = page;
    else if (hlPreviewSelection === page) hlPreviewSelection = undefined;
    hlSelectionSchedule();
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

function hlPreviewFor(topicId, resource) {
  return Array.from(HL_PREVIEW_PAGES.values()).find((page) => page.source?.topicId === topicId &&
    page.source.resource === resource && hlPreviewCurrentPage(page));
}
function hlPreviewGoto(page, locator) {
  if (!hlPreviewCurrentPage(page)) return false;
  page.locating?.finish(false);
  const id = ++page.serial;
  return new Promise((resolve) => {
    const timer = setTimeout(() => finish(false), 1800);
    const finish = (found) => { clearTimeout(timer); page.locating = undefined; resolve(found); };
    page.locating = { id, finish };
    hlPreviewPost(page, 'preview.goto', { id, locator });
  });
}
function hlCancelPreviewLocation() {
  if (!hlPendingPreview) return;
  clearTimeout(hlPendingPreview.timer);
  hlPendingPreview = undefined;
}
function hlOpenPreviewLocation(topicId, source, url, done, unavailable) {
  const finish = (found) => {
    if (HL.topic?.id !== topicId || S.route !== 'chat') return;
    if (found) done?.();
    else unavailable(tc('hl.selection.noSelection'));
  };
  const current = hlPreviewFor(topicId, source.resource);
  if (current) return Promise.resolve(hlPreviewGoto(current, source.locator)).then(finish);
  const key = hlPreviewShow(url);
  if (!key) return finish(false);
  const timer = setTimeout(() => { hlCancelPreviewLocation(); finish(false); }, 5000);
  hlPendingPreview = { key, timer, finish, resource: source.resource, locator: source.locator };
}

function hlPreviewAdapter(page) {
  const { topicId, resource } = page.source;
  return {
    anchors: {
      set(items) {
        const anchors = items.filter(({ locator }) => locator.view === 'preview');
        const key = JSON.stringify(anchors);
        if (key === page.paintKey) return;
        page.paintKey = key;
        hlPreviewPost(page, 'preview.anchors', { anchors });
      },
      rect: () => hlPreviewCurrentPage(page) && hlPreviewRect(page.frame, page.anchorRect),
      listen: (event, handler, signal) => page.anchors.addEventListener(event, (e) => handler(e.detail), { signal }),
    },
    go(locator) {
      if (locator.view === 'preview') return hlPreviewGoto(page, locator);
      hlOpenSelectionSource(topicId, { resource, locator });
      return true;
    },
  };
}

document.addEventListener('load', ({ target }) => {
  if (target.matches?.('iframe[data-frame-key]') && hlPreviewSlot(target.dataset.frameKey)) hlPreviewConnect(target);
}, true);
onRender(() => {
  for (const frame of HL_PREVIEW_PAGES.keys()) if (!frame.isConnected) hlPreviewDetach(frame);
});
