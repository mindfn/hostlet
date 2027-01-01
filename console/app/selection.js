/* A visible selection belongs to one message or workbench object. Its range is local to that object. */
'use strict';
const HL_SELECTION_POP = 'hl.selectionQuote';
const HL_SELECTION_MAIN = '[data-key="hl-stage-view"]';
const HL_SELECTION_PANEL = '.panel-body[data-lc^="panel/"]';
const HL_SELECTION_ITEM = '[data-quote-target], [data-row-key]';
const HL_SELECTION_DOCUMENT = '.vw-md, .vw-code';
const HL_SELECTION_TEXT = '[data-quotable], .vw-md, .vw-code, .msg-body';
const HL_SELECTION_MESSAGE = '.stream-message[data-mid]';
const HL_SELECTION_BODY = '.msg-body:not(.typing), .vw-md';

function hlSelectionVisible(element) {
  return element && !element.closest('[inert], [hidden]') && element.getClientRects().length;
}
function hlSelectionSelector(root, block) {
  const path = [];
  for (let node = block; node !== root; node = node.parentElement) {
    const siblings = Array.from(node.parentElement.children).filter(function (child) { return child.localName === node.localName; });
    path.unshift(CSS.escape(node.localName) + ':nth-of-type(' + (siblings.indexOf(node) + 1) + ')');
  }
  return path.length ? ':scope > ' + path.join(' > ') : undefined;
}
/* A fingerprint keeps an old offset from silently landing on a different occurrence after an edit. */
function hlSelectionFingerprint(text) {
  let hash = 2166136261;
  for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 16777619);
  return (hash >>> 0).toString(36);
}
function hlSelectionContent(root) {
  if (!root.matches(HL_SELECTION_MESSAGE)) return root.textContent;
  return Array.from(root.querySelectorAll(HL_SELECTION_BODY)).map(function (block) { return block.textContent; }).join('\n');
}
function hlSelectionOffsets(text, locator, fingerprint) {
  const range = locator.range;
  if (fingerprint !== undefined) {
    const usable = Number.isInteger(range?.start) && Number.isInteger(range?.end)
      && range.start >= 0 && range.end > range.start && range.end <= text.length;
    if (usable && (range.fingerprint === fingerprint || range.signature === text.length + '-' + fingerprint)) return [range.start, range.end];
    /* A diagram or formula may finish drawing elsewhere after the quote was made, changing the block's whole text
       while the words before it stay put. Keep the offsets only when the same words are still there. */
    if (usable && !range.repeated && typeof locator.text === 'string' && text.slice(range.start, range.end) === locator.text) return [range.start, range.end];
    return null;
  }
  const context = textAnchorContext(locator);
  return range?.repeated && !context ? null : textAnchorOffsets(text, locator.text, context);
}
function hlSelectionTextRange(root, offsets) {
  const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT), range = document.createRange();
  let offset = 0, from = null;
  for (let node = walk.nextNode(); node; node = walk.nextNode()) {
    const end = offset + node.length;
    if (!from && offsets[0] < end) from = [node, offsets[0] - offset];
    if (from && offsets[1] <= end) {
      range.setStart(...from);
      range.setEnd(node, offsets[1] - offset);
      return range;
    }
    offset = end;
  }
  return null;
}
function hlSelectionBlock(root, selector) {
  if (!selector) return root;
  // Selectors can arrive in a link or a plugin's source. Resolve them only inside the named object.
  let options;
  try { options = Array.from(root.querySelectorAll(selector)).filter(hlSelectionVisible); }
  catch (error) { if (error.name !== 'SyntaxError') throw error; return null; }
  return options.length === 1 ? options[0] : null;
}
function hlSelectionRange(root, locator) {
  if (!hlSelectionVisible(root) || !locator?.text) return null;
  if (!locator.range && !locator.selector && !root.matches(HL_SELECTION_DOCUMENT)) return null;
  const block = hlSelectionBlock(root, locator.selector);
  const exact = block && hlSelectionOffsets(block.textContent, locator, hlSelectionFingerprint(hlSelectionContent(root)));
  const offsets = exact || hlSelectionOffsets(root.textContent, locator);
  const range = offsets && hlSelectionTextRange(exact ? block : root, offsets);
  if (!range || (root.matches(HL_SELECTION_MESSAGE) && !range.startContainer.parentElement.closest(HL_SELECTION_BODY))) return null;
  return range;
}
function hlLandSelection(root, locator) {
  if (!hlSelectionVisible(root)) return false;
  if (!locator?.text) {
    const block = hlSelectionBlock(root, locator?.selector);
    if (!block) return false;
    block.scrollIntoView({ block: 'center' });
    return true;
  }
  const range = hlSelectionRange(root, locator), rect = range?.getClientRects()[0];
  if (!rect) return false;
  CSS.highlights?.set('hl-source', new Highlight(range));
  const spot = spotAt('source', range.startContainer.parentElement, rect);
  spot?.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
  return true;
}

function hlDocumentMode(root) { return root?.matches('.vw-md') ? 'rendered' : root ? 'source' : undefined; }

function hlSelectionObject(element, topic) {
  const message = element.closest(HL_SELECTION_MESSAGE);
  if (message) {
    const block = element.closest(HL_SELECTION_BODY);
    if (!block || block.closest('.lr, .typing') || !message.contains(block) || !topic.messages.some(function (m) { return m.id === message.dataset.mid; })) return null;
    return { root: message, block: block, label: tc('hl.selection.msgLabel'), surface: 'message', target: message.dataset.mid };
  }
  const documentBody = element.closest(HL_SELECTION_DOCUMENT);
  const mounted = documentBody && hlDocumentAt(documentBody);
  if (mounted) return {
    root: documentBody, block: documentBody, label: mounted.title, resource: mounted.resource,
    mode: mounted.hasModes ? hlDocumentMode(documentBody) : undefined
  };
  const stage = element.closest(HL_SELECTION_MAIN + ', ' + HL_SELECTION_PANEL);
  if (!stage) return null;
  const panel = stage.dataset.lc, view = panel ? panel.slice('panel/'.length) : hlEffectiveMain(topic.id);
  if (view === HL_CONVERSATION.id) return null;
  const nearest = element.closest(HL_SELECTION_ITEM);
  const item = stage.contains(nearest) ? nearest : null;
  const text = element.closest(HL_SELECTION_TEXT);
  const root = item || stage;
  const block = text && root.contains(text) ? text : root;
  const label = element.closest('[data-quotable]')?.dataset.quotable
    || item?.querySelector('.lr-title, h1, h2, h3')?.textContent || hlMainViewLabel(view, topic.id);
  return { root: root, block: block, label: label, surface: view,
    target: item?.dataset.quoteTarget || item?.dataset.rowKey || view,
    detail: item?.hasAttribute('data-quote-target') || undefined };
}
function hlReadSelection() {
  const topic = HL.topic, record = topic && hlTopic(topic.id), selection = document.getSelection?.();
  if (S.route !== 'chat' || !record || hlCant(topic.id, 'channel.send') || !selection?.rangeCount || selection.isCollapsed) return null;
  const range = selection.getRangeAt(0);
  const elementOf = function (node) { return node.nodeType === 1 ? node : node.parentElement; };
  const element = elementOf(range.startContainer);
  if (!hlSelectionVisible(element) || element.closest('input, textarea, [contenteditable="true"]')) return null;
  const object = hlSelectionObject(element, topic);
  const excerpt = selection.toString().trim().slice(0, 600);
  if (!object || !excerpt) return null;
  let block = object.block;
  if (!block.contains(range.endContainer)) {
    if (hlSelectionObject(elementOf(range.endContainer), topic)?.root !== object.root) return null;
    block = elementOf(range.commonAncestorContainer);
  }
  const before = document.createRange(), raw = range.toString();
  before.selectNodeContents(block);
  before.setEnd(range.startContainer, range.startOffset);
  const start = before.toString().length + raw.length - raw.trimStart().length;
  const content = hlSelectionContent(object.root);
  const compact = content.replace(/\s/g, ''), needle = excerpt.replace(/\s/g, '');
  const repeated = compact.indexOf(needle) !== compact.lastIndexOf(needle);
  const locator = { text: excerpt, selector: hlSelectionSelector(object.root, block), view: object.mode, range: {
    start: start, end: start + raw.trim().length, fingerprint: hlSelectionFingerprint(content),
    repeated: repeated || undefined, detail: object.detail
  } };
  return { block: block, rect: range.getBoundingClientRect(), canAnnotate: !!object.resource, ref: {
    topicId: topic.id, kind: 'selection', label: object.label, excerpt: excerpt,
    source: object.resource ? { resource: object.resource, locator: locator } : { surface: object.surface, target: object.target, locator: locator }
  } };
}

function hlSelectionSource(value) {
  let source;
  const validResource = typeof value?.resource === 'string' && (
    typeof hlParseResourceLink === 'function' ? !!hlParseResourceLink(value.resource) : /^(?:res:|[a-z][a-z0-9]*:[a-z0-9]+\/)(topic|ref|work)\//.test(value.resource)
  );
  if (validResource) source = { resource: value.resource };
  else if (typeof value?.surface === 'string' && value.surface && typeof value.target === 'string' && value.target) {
    source = { surface: value.surface, target: value.target };
  } else return null;
  if (value.locator && typeof value.locator === 'object' && !Array.isArray(value.locator)) source.locator = value.locator;
  return source;
}
function hlSelectionAddress(topicId, source) {
  const mid = source.surface === 'message' && /^msg_[\w-]+$/.test(source.target) ? source.target : '';
  const encoded = encodeURIComponent(JSON.stringify(source)).replace(/[!'()*]/g, function (c) { return '%' + c.charCodeAt(0).toString(16); });
  return '#' + webAddress(topicId, mid) + '?source=' + encoded;
}
function hlSelectionFromAddress(value) {
  try { return hlSelectionSource(JSON.parse(decodeURIComponent(value))); }
  catch (error) { if (error.name !== 'SyntaxError' && error.name !== 'URIError') throw error; return null; }
}
function hlSelectionLocation(locator) {
  const location = [];
  if (Number.isInteger(locator?.page) && locator.page > 0) location.push(tc('hl.selection.page', locator.page));
  if (Number.isFinite(locator?.time) && locator.time >= 0) location.push(tc('hl.selection.sec', locator.time));
  return location.join(' · ');
}
function hlSelectionUnavailable(source, reason) {
  dialog({ kind: 'hlSelectionSource', args: { excerpt: source.locator?.text, warning: reason } });
}
function hlWorkbenchSourceRegion(view) {
  const selector = hlEffectiveMain() === view ? HL_SELECTION_MAIN
    : '.panel-body[data-lc="' + CSS.escape(navTabKey('panel', view)) + '"]';
  return Array.from(document.querySelectorAll(selector)).find(hlSelectionVisible);
}
function hlWorkbenchSourceItem(stage, key, target) {
  const items = stage.querySelectorAll('[' + key + '="' + CSS.escape(target) + '"]');
  return items.length === 1 ? items[0] : null;
}
function hlWorkbenchSourceRoot(stage, source) {
  if (!stage) return null;
  if (source.locator?.range?.detail) return hlWorkbenchSourceItem(stage, 'data-quote-target', source.target);
  return hlWorkbenchSourceItem(stage, 'data-row-key', source.target) || (source.surface === source.target ? stage : null);
}
function hlShowWorkbenchDetail(stage, target) {
  const row = stage && hlWorkbenchSourceItem(stage, 'data-row-key', target);
  const control = row?.querySelector(':scope > .lr-head[data-act="topicSet"], :scope > .lr-head[data-act="plugSet"]');
  if (!control) return false;
  const args = actionArgs(control);
  if (args.v !== target) return false;
  A[control.dataset.act](args);
  return true;
}
function hlOpenWorkbenchSource(topicId, source, unavailable, after) {
  const view = source.surface;
  let showDetail = !!source.locator?.range?.detail;
  const land = function () {
    const stage = hlWorkbenchSourceRegion(view);
    let root = hlWorkbenchSourceRoot(stage, source);
    if (!root && showDetail && hlShowWorkbenchDetail(stage, source.target)) {
      showDetail = false;
      root = hlWorkbenchSourceRoot(hlWorkbenchSourceRegion(view), source);
    }
    if (!root || !hlLandSelection(root, source.locator)) return false;
    after?.();
    return true;
  };
  if (land()) return;
  if (hlEffectiveMain() === view) {
    if (S.panelWide) { S.panelWide = false; render(true); }
  } else if (hlPanelViewAllowed(view)) ENGINE_PARTS.openTab('panel', view);
  else if (hlMainViewAllowed(view)) hlMainOpen(HL.topic?.id, view, { remember: false });
  else return unavailable(tc('hl.selection.noWorkbench'));
  if (land()) return;
  // A reopened file or plugin view may still be fetching the content for this tab.
  const current = function () { return HL.topic?.id === topicId && S.route === 'chat' && hlViewShown(view); };
  const observer = new MutationObserver(function () {
    if (!current() || land()) finish();
  });
  const timer = setTimeout(function () {
    finish();
    if (current()) unavailable(tc('hl.selection.noSelection'));
  }, 1800);
  const finish = function () { clearTimeout(timer); observer.disconnect(); };
  observer.observe(document.getElementById('app'), {
    childList: true, characterData: true, subtree: true,
    attributeFilter: ['data-quote-target', 'data-row-key', 'data-lc', 'hidden', 'inert']
  });
  if (showDetail) hlPluginSelect(view, { topicId, source })?.then(function () {
    if (current() && land()) finish();
  }, hlFail);
  return finish;
}
let hlCancelWorkbenchSource;
let hlSelectionSourceTurn = 0;
function hlOpenSelectionSource(topicId, source, opts = {}) {
  const opening = ++hlSelectionSourceTurn;
  hlCancelWorkbenchSource?.();
  hlResourceProvider()?.cancelPreviewLocation?.();
  const unavailable = opts.unavailable || function (reason) { hlSelectionUnavailable(source, reason); };
  if (source.surface === 'message') {
    if (!/^msg_[\w-]+$/.test(source.target)) return unavailable(tc('hl.selection.noMessage'));
    return A.hlTopic({ id: topicId, mid: source.target, messageUnavailable: function () { unavailable(tc('hl.selection.noMessage')); },
      afterMessage: function (root) {
        if (hlLandSelection(root, source.locator)) opts.after?.();
        else unavailable(tc('hl.selection.noSelection'));
      } });
  }
  const show = function () {
    if (opening !== hlSelectionSourceTurn) return;
    if (source.resource || source.path) {
      const current = function (id = topicId) {
        return opening === hlSelectionSourceTurn && HL.topic?.id === id && S.route === 'chat';
      };
      const failed = function (error) {
        if (current()) unavailable(error?.message || String(error));
      };
      const kindSpec = typeof hlResourceKindFor === 'function' ? hlResourceKindFor(source.resource) : null;
      if (kindSpec?.plugin) {
        if (hlDocumentFor({ topicId, source })?.go(source.locator)) { opts.after?.(); return; }
        const invokeOpener = function () {
          if (!current()) return;
          const live = hlResourceKindFor(source.resource);
          if (live?.open) {
            return Promise.resolve(live.open(topicId, source, {
              after: opts.after && function () { if (current()) opts.after(); },
              unavailable: function (reason) { if (current()) unavailable(reason); },
            })).catch(failed);
          }
          const provider = hlResourceProvider();
          if (!provider?.resolveResource) return unavailable(tc('hl.selection.noWorkbench'));
          return provider.resolveResource(topicId, source).then(function ({ title, open }) {
            if (!current()) return;
            hlWorkbenchShow(open.url, title, open.frame, open.initialUrl, true);
            opts.after?.();
          }, failed);
        };
        if (kindSpec.open) return invokeOpener();
        return Promise.resolve(typeof pdlPluginNeed === 'function' ? pdlPluginNeed(kindSpec.plugin) : null).then(invokeOpener, failed);
      }
      const provider = hlResourceProvider();
      if (!provider?.resolveResource) return unavailable(tc('hl.selection.noWorkbench'));
      return provider.resolveResource(topicId, source, opts.sourceTopicId, opts).then(function (view) {
        if (!current()) return;
        const resource = source.resource ?? view.resource, target = view.topicId ?? topicId;
        const present = function () {
          if (!current(target)) return;
          if (view.ephemeral && view.preview && provider.openLocalPreview) {
            return provider.openLocalPreview(view, { ...opts, unavailable, current: function () { return current(target); } });
          }
          const { title, open } = view;
          if (view.reveal) return provider.openResourceFile({ resource, locator: source.locator }, open,
            { ...opts, unavailable, current: function () { return current(target); } });
          const frame = hlDocumentFrameFor(target, resource);
          if (frame) {
            if (source.locator) frame.contentWindow.postMessage({
              channel: 'hostlet-frame/v1', type: 'document.goto', resource, locator: source.locator,
            }, location.origin);
          } else hlWorkbenchShow(open.url, title, open.frame, open.initialUrl, true);
          opts.after?.();
        };
        return target === topicId ? present() : A.hlTopic({ id: target, after: present });
      }).catch(failed);
    }
    hlCancelWorkbenchSource = hlOpenWorkbenchSource(topicId, source, unavailable, opts.after);
  };
  if (HL.topic?.id === topicId && S.route === 'chat') return show();
  return A.hlTopic({ id: topicId, after: show });
}

function hlObserveSelection(ref) {
  const provider = hlResourceProvider();
  if (!provider?.observe) return Promise.resolve();
  return provider.observe(ref.topicId, { event: 'select', ...ref.source });
}

let hlSelectionTimer, hlSelectionLast, hlSelecting = false;
function hlSelectionClose() {
  if (!HU.selectionQuote) return;
  HU.selectionQuote = null;
  popRefresh(HL_SELECTION_POP);
}
function hlSelectionTake() {
  const ref = HU.selectionQuote;
  hlSelectionClose();
  hlSelectionLast = null;
  hlResourceProvider()?.clearExternalSelection?.();
  document.getSelection()?.removeAllRanges();
  return ref;
}
function hlSelectionSync() {
  if (hlSelecting) return;
  const selected = hlReadSelection() || hlResourceProvider()?.readExternalSelection?.();
  if (!selected) { hlSelectionLast = null; return hlSelectionClose(); }
  const ref = selected.ref, key = JSON.stringify([ref.topicId, ref.source, selected.external && selected.rect]);
  const canAnnotate = selected.canAnnotate && !!hlDocumentFor(ref)?.has('annotate');
  if (key === hlSelectionLast) {
    if (HU.selectionQuote && HU.selectionQuote.canAnnotate !== canAnnotate) {
      HU.selectionQuote.canAnnotate = canAnnotate;
      popRefresh(HL_SELECTION_POP);
    }
    return;
  }
  hlSelectionLast = key;
  spotOpen('selection', selected.block, selected.rect, function (spot) {
    popAnchor(HL_SELECTION_POP, spot);
    HU.selectionQuote = { ...ref, canAnnotate: canAnnotate };
    popRefresh(HL_SELECTION_POP);
  });
  if (!selected.external) hlObserveSelection(ref).catch(hlFail);
}
function hlSelectionSchedule() {
  clearTimeout(hlSelectionTimer);
  hlSelectionTimer = setTimeout(hlSelectionSync, 100);
}
function hlSelectionStart() {
  VM.hlSelectionQuote = function () { return HU.selectionQuote; };
  A.hlSelectionQuoteClose = hlSelectionClose;
  A.hlSelectionAsk = function () {
    const ref = hlSelectionTake();
    if (ref) A.composeQuote(ref);
  };
  A.hlSelectionAnnotate = function () {
    const selection = HU.selectionQuote;
    if (!selection?.canAnnotate) return;
    const tools = hlDocumentFor(selection);
    if (!tools?.has('annotate')) return;
    const ref = hlSelectionTake();
    tools.run('annotate', { locator: ref.source.locator, excerpt: ref.excerpt });
  };
  /* 读选区要问当前页，页面布局随主题包读入，boot 阶段才有 */
  onStart('boot', function () {
    document.addEventListener('selectionchange', hlSelectionSchedule);
    document.addEventListener('pointerdown', function (event) {
      if (event.target.closest('[data-pop="' + HL_SELECTION_POP + '"] button')) event.preventDefault();
      else if (event.button === 0) { hlSelecting = true; hlResourceProvider()?.clearExternalSelection?.(); }
    });
    const end = function () { hlSelecting = false; hlSelectionSchedule(); };
    document.addEventListener('pointerup', end);
    document.addEventListener('pointercancel', end);
  });
  NAV_RESET.push(function (options) {
    HU.selectionQuote = null;
    if (options.popupsOnly) return;
    clearTimeout(hlSelectionTimer);
    hlCancelWorkbenchSource?.();
    globalThis.CSS?.highlights?.delete('hl-source');
  });
}
hlSelectionStart();
