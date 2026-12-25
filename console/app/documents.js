/* Host adapter for document tools in Reading and the workbench file browser. */
'use strict';
const HL_DOCUMENT_MOUNTS = new Map(), HL_DOCUMENT_FRAMES = new WeakMap();
let hlMountDocumentTools, hlDocumentRunAddress;
import('/app/document-tools.mjs').then(function (module) {
  hlMountDocumentTools = module.mountDocumentTools;
  hlDocumentRunAddress = module.documentRunAddress;
  hlDrawSoon();
});

function hlDocumentTarget(el) {
  const path = el.dataset.documentTools;
  return hlResourceProvider()?.documentTarget?.(path) || undefined;
}
function hlDocumentKey(topicId, resource) { return topicId + ':' + resource; }
function hlVisibleDocument(place) {
  const preferred = place === 'panel' ? HL_SELECTION_PANEL : HL_SELECTION_MAIN;
  const contexts = [];
  HL_DOCUMENT_MOUNTS.forEach(function (mount, el) {
    if (hlSelectionVisible(el) && mount.viewTopicId === HL.topic?.id) contexts.push({ el: el, context: mount.context });
  });
  document.querySelectorAll('iframe[data-frame-on-message]').forEach(function (frame) {
    const context = HL_DOCUMENT_FRAMES.get(frame);
    if (context?.url === frame.src && hlFrameVisible(frame)) contexts.push({ el: frame, context: context });
  });
  return (contexts.find(function (one) { return one.el.closest(preferred); }) || contexts[0])?.context;
}
function hlDocumentRoot(el) {
  const area = el.closest('[data-view]') || el.parentElement;
  return Array.from(area.querySelectorAll(HL_SELECTION_DOCUMENT)).find(hlSelectionVisible);
}
function hlDocumentAt(body) {
  return Array.from(HL_DOCUMENT_MOUNTS).find(function ([el, mount]) {
    return !mount.page && mount.context.topicId === HL.topic?.id && hlSelectionVisible(el) && hlDocumentRoot(el) === body;
  })?.[1].context;
}
function hlDocumentFor({ topicId, sourceTopicId, source }) {
  const key = hlDocumentKey(sourceTopicId ?? topicId, source.resource), preview = source.locator?.view === 'preview';
  const previewSelection = preview ? hlResourceProvider()?.activePreviewPage?.() : undefined;
  return Array.from(HL_DOCUMENT_MOUNTS).find(function ([el, mount]) {
    return mount.key === key && !!mount.page === preview && hlSelectionVisible(el) &&
      (!preview || mount.page === previewSelection);
  })?.[1].tools;
}
function hlDocumentFrameFor(topicId, resource) {
  return Array.from(document.querySelectorAll('iframe[data-frame-on-message]')).find(function (frame) {
    const context = HL_DOCUMENT_FRAMES.get(frame);
    return context?.topicId === topicId && context.resource === resource && context.url === frame.src && hlFrameVisible(frame);
  });
}
function hlDocumentListen(event, handler, signal) {
  HL_EVENTS.addEventListener(event, function (e) {
    handler(e.data ? JSON.parse(e.data) : {});
  }, { signal: signal });
}
function hlDocumentSync() {
  const topic = S.route === 'chat' && HL.topic;
  if (topic) {
    document.querySelectorAll('[data-document-tools], [data-document-frame]').forEach(function (el) {
      if (!hlSelectionVisible(el)) return;
      const frame = el.dataset.documentFrame;
      const previewBinding = frame ? hlResourceProvider()?.previewDocument?.(frame) : undefined;
      const page = previewBinding?.page;
      const found = frame ? previewBinding?.context : hlDocumentTarget(el);
      const context = found && !hlCant(found.topicId, 'annotations.list') ? found : undefined;
      const key = context && hlDocumentKey(context.topicId, context.resource);
      let mount = HL_DOCUMENT_MOUNTS.get(el);
      if (mount && (mount.key !== key || mount.page !== page)) {
        mount.tools.dispose(); HL_DOCUMENT_MOUNTS.delete(el); mount = null;
      }
      if (!context || !hlMountDocumentTools) return;
      if (!mount) {
        const placement = previewBinding ? previewBinding.placement : {
          root: function () { return hlDocumentRoot(el); },
          range: function (locator) {
            const body = hlDocumentRoot(el);
            if (locator.view && locator.view !== hlDocumentMode(body)) return null;
            return hlSelectionRange(body, locator);
          },
          go: function (locator) {
            hlResourceProvider()?.restoreDocumentMode?.(context.path, locator);
            return hlLandSelection(hlDocumentRoot(el), locator);
          },
        };
        const tools = hlMountDocumentTools(el, {
          ...context, ...placement,
          language: function () { return S.lang; },
          member: function (id) { return hlIdentity(id) || null; },
          listen: hlDocumentListen,
          readOnly: function () { return hlTopic(context.topicId)?.archivedAt != null; },
          can: function (op) { return !hlCant(context.topicId, op); },
          afar: webAway(context.topicId) ? context.topicId : undefined,
          openRun: function (turn) { hlOpen(hlDocumentRunAddress(context.topicId, turn)); },
          location: hlSelectionLocation,
          changed: hlSelectionSchedule
        });
        mount = { key: key, context: context, tools: tools, page: page, viewTopicId: topic.id };
        HL_DOCUMENT_MOUNTS.set(el, mount);
      }
      mount.tools.sync(hlDocumentPlugins);
      mount.tools.update();
    });
  }
  HL_DOCUMENT_MOUNTS.forEach(function (mount, el) {
    if (!el.isConnected || mount.viewTopicId !== topic?.id || !hlSelectionVisible(el)) {
      mount.tools.dispose(); HL_DOCUMENT_MOUNTS.delete(el);
    }
  });
}
onRender(hlDocumentSync);
