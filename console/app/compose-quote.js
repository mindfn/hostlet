/* Quote a workbench item or a selection in the current topic's composer. */
'use strict';
/* A standalone viewer hands its quote to the console in the same browser tab. */
function hlTakeViewerQuote() {
  try {
    const key = 'hostlet.viewerQuote', value = sessionStorage.getItem(key);
    if (!value) return;
    sessionStorage.removeItem(key);
    const ref = JSON.parse(value);
    if (ref && location.hash === '#' + webAddress(ref.topicId)) return function () { A.composeQuote(ref); };
  } catch (error) {
    console.debug('Viewer quote could not be read:', error.name);
  }
}
function hlComposeRefs(id) { return HU.composeRefs[id] || []; }
function hlDropComposeRefs(topicId, ids) {
  const kept = hlComposeRefs(topicId).filter(function (ref) { return !ids.includes(ref.id); });
  if (kept.length) HU.composeRefs[topicId] = kept;
  else delete HU.composeRefs[topicId];
}
function hlQuoteUrl(value) {
  const url = value && URL.parse(value, location.origin);
  return url && /^https?:$/.test(url.protocol) ? url.href : undefined;
}
function hlComposeBody(text, refs) {
  /* Quoted handles are literal text. Only the words typed by the sender can call a member. */
  const literal = function (value) {
    return hlStripMentionMarks(value).replace(/(`[^`\n]*`)|(?<![\w`])@[a-z0-9_][\w.-]*/gi, function (match, code) { return code || '`' + match + '`'; });
  };
  const headers = refs.map(function (ref) {
    const url = ref.href?.replace(/[()@]/g, function (c) { return '%' + c.charCodeAt(0).toString(16); });
    const position = hlSelectionLocation(ref.source?.locator);
    const caption = literal(ref.label) + (position ? ' · ' + position : '') + (url ? ' · [' + tc('hl.selection.source') + '](' + url + ')' : '');
    const lines = ref.excerpt ? literal(ref.excerpt).split(/\r?\n/) : [];
    return [caption, ...lines]
      .map(function (line) { return line ? '> ' + line : '>'; }).join('\n');
  });
  return headers.concat(text || []).join('\n\n');
}
A.composeQuote = function (d) {
  const id = HL.topic?.id, topic = id && hlTopic(id);
  if (!topic || (d.topicId && d.topicId !== id) || hlCant(id, 'channel.send') || S.route !== 'chat'
      || (typeof hlComposerSending === 'function' && hlComposerSending(HL.topic))
      || !['item', 'selection', 'work', 'file'].includes(d.kind)) return;
  const label = typeof d.label === 'string' && d.label.trim().replace(/\s+/g, ' ').slice(0, 160);
  if (!label) return;
  const excerpt = typeof d.excerpt === 'string' ? d.excerpt.trim().slice(0, 600) : '';
  const url = hlQuoteUrl(d.source?.url);
  let source = hlSelectionSource(d.source);
  if (!source) {
    const resource = hlResourceProvider()?.parseViewerUrl?.(url)?.resource;
    if (resource) {
      const { page, time } = d.source;
      const locator = {};
      if (Number.isInteger(page) && page > 0) locator.page = page;
      if (Number.isFinite(time) && time >= 0) locator.time = time;
      if (excerpt) locator.text = excerpt;
      source = { resource: resource, locator: locator };
    }
  }
  const sourceTopicId = d.sourceTopicId || id;
  const href = source && source.surface !== 'frame' ? hlSelectionAddress(sourceTopicId, source) : url;
  HU.composeRefs[id] = hlComposeRefs(id).concat({ id: PLATFORM.uuid(), kind: d.kind, label: label, excerpt: excerpt, source: source, href: href });
  if (!HU.floor && !HU.quote && d.kind === 'selection' && sourceTopicId === id && source?.surface === 'message') {
    hlSetReplyTarget(source.target);
  }
  if (typeof hlDraftSchedule === 'function') hlDraftSchedule(HL.topic, HL.topic.text, { immediate: true });
  if (typeof hlRevealComposer === 'function') hlRevealComposer(id);
  render(true);
  if (typeof hlFocusComposer === 'function') hlFocusComposer();
  else focusField(HL_COMPOSE_INPUT);
};
A.hlOpenComposeRef = function (d) {
  const ref = HL.topic && hlComposeRefs(HL.topic.id).find(function (item) { return item.id === d.id; });
  if (!ref) return;
  if (ref.href) return ref.href.startsWith('#') ? hlOpen(ref.href) : A.openUrl({ url: ref.href });
  dialog({ kind: 'hlSelectionSource', args: { excerpt: ref.excerpt } });
};
A.hlRemoveComposeRef = function (d) {
  if (!HL.topic || (typeof hlComposerSending === 'function' && hlComposerSending(HL.topic))) return;
  hlDropComposeRefs(HL.topic.id, [d.id]);
  if (typeof hlDraftSchedule === 'function') hlDraftSchedule(HL.topic, HL.topic.text, { immediate: true });
  render(true);
};

/* The frame library binds the message to its mounted source window. */
const hlFrameObservations = new WeakMap();
function hlFrameVisible(frame) {
  return frame.isConnected && !frame.closest('[inert], [hidden]') && frame.getClientRects().length &&
    getComputedStyle(frame).visibility === 'visible';
}
function hlFrameObserve(message, frame, origin, topicId) {
  const url = URL.parse(frame.src), opaque = origin === 'null';
  if ((!opaque && url?.origin !== origin) || typeof message.event !== 'string') return;
  const target = url?.href || frame.dataset.frameKey;
  if (!target) return;
  const input = { surface: 'frame', target: target, event: message.event };
  if (!opaque) Object.assign(input, { locator: message.locator, payload: message.payload });
  const send = function () {
    if (S.route !== 'chat' || HL.topic?.id !== topicId || !hlFrameVisible(frame) || URL.parse(frame.src)?.href !== url?.href) return;
    const provider = hlResourceProvider();
    if (!provider?.observe) return;
    provider.observe(topicId, input).catch(function (error) {
      console.debug('Frame observation rejected:', error.message);
    });
  };
  if (message.event !== 'cursor' && message.event !== 'select') return send();
  let pending = hlFrameObservations.get(frame);
  if (!pending) hlFrameObservations.set(frame, pending = {});
  clearTimeout(pending[message.event]);
  pending[message.event] = setTimeout(send, 150);
}
A.hlFrameMessage = A.pluginFrameMessage = function (message, frame, event) {
  if (message?.channel !== 'hostlet-frame/v1' || !HL.topic || S.route !== 'chat') return;
  if (message.type === 'document.source' && event.origin === location.origin && URL.parse(frame.src)?.origin === location.origin) {
    const source = hlSelectionSource({ resource: message.resource });
    if (source?.resource) HL_DOCUMENT_FRAMES.set(frame, { topicId: message.topicId, resource: source.resource, url: frame.src });
    return;
  }
  if (message.topicId && message.topicId !== HL.topic.id) return;
  if (!hlFrameVisible(frame)) return;
  if (message.type === 'document.observe') return hlFrameObserve(message, frame, event.origin, HL.topic.id);
  if (event.origin !== location.origin || URL.parse(frame.src)?.origin !== location.origin) return;
  if (message.type === 'compose.quote' && message.ref) {
    A.composeQuote(Object.assign({}, message.ref, { source: Object.assign({}, message.ref.source, { url: frame.src }) }));
  } else if (message.type === 'nav.link' && typeof message.href === 'string' && /^https?:\/\//i.test(message.href)) {
    hlOpenWebLink(message.href);
  } else if (message.type === 'nav.open') {
    if (typeof message.href === 'string' && message.href.startsWith('#')) hlOpen(message.href);
    else if (typeof message.href === 'string' && /^https?:\/\//i.test(message.href)) hlOpenWebLink(message.href);
    else if (typeof message.file === 'string') A.fileOpen({ v: message.file }, frame);
    else if (message.args) A.openTopic(message.args);
  }
};
