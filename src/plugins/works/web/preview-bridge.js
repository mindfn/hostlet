/* Runs inside the opaque document. Only this document's selection and geometry cross the port. */
function connectPreview(ticket) {
  if (parent === window) return;
  const channel = 'hostlet-frame/v1';
  const controls = 'a, button, input, textarea, select, summary, [contenteditable], [role="button"]';
  let port, marks = [], anchors = [], focused, selecting = false;
  let layoutFrame, selectionFrame, previousSelection;
  const post = (type, data) => port?.postMessage({ channel, type, ...data });
  const box = (rect) => rect?.width && rect.height ? rect.toJSON() : null;

  function content() {
    let text = '';
    const nodes = [], walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, {
      acceptNode: (node) => node.length && !node.parentElement.closest('script, style, template, noscript, textarea, select, [hidden]')
        ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT,
    });
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      nodes.push({ node, start: text.length });
      text += node.data;
    }
    return { text, nodes };
  }
  function find({ text, nodes }, locator) {
    const offsets = textAnchorOffsets(text, locator.text, textAnchorContext(locator));
    if (!offsets) return;
    const [start, end] = offsets;
    const from = nodes.find((item) => item.start + item.node.length > start);
    const to = nodes.find((item) => item.start + item.node.length >= end);
    const range = document.createRange();
    range.setStart(from.node, start - from.start);
    range.setEnd(to.node, end - to.start);
    return range;
  }
  function markPosition() {
    if (!focused) return;
    const rects = marks.find((mark) => mark.id === focused.id)?.range.getClientRects();
    post('preview.anchorPosition', { rect: box(rects?.[focused.segment] || rects?.[0]) });
  }
  function paint() {
    const doc = anchors.length ? content() : null;
    marks = anchors.flatMap(({ id, locator }) => {
      const range = find(doc, locator);
      return range ? [{ id, range }] : [];
    });
    if (marks.length) CSS.highlights?.set('annotation-anchors', new Highlight(...marks.map(({ range }) => range)));
    else CSS.highlights?.delete('annotation-anchors');
    markPosition();
  }
  function publishSelection() {
    selectionFrame = undefined;
    if (!port || selecting) return;
    const selection = getSelection();
    let data = null;
    if (selection?.rangeCount && !selection.isCollapsed) {
      const range = selection.getRangeAt(0), startElement = range.startContainer.parentElement;
      const rect = box(range.getBoundingClientRect());
      if (rect && document.body.contains(range.commonAncestorContainer) && !startElement?.closest('[contenteditable], textarea, input')) {
        const { text, nodes } = content();
        const selected = nodes.filter(({ node }) => range.intersectsNode(node));
        if (selected.length) {
          const first = selected[0], last = selected.at(-1);
          const from = first.start + (first.node === range.startContainer ? range.startOffset : 0);
          const to = last.start + (last.node === range.endContainer ? range.endOffset : last.node.length);
          const raw = text.slice(from, to), quote = raw.trim().slice(0, 600);
          const start = from + raw.length - raw.trimStart().length, end = start + quote.length;
          if (quote) data = { text: quote, prefix: text.slice(Math.max(0, start - 48), start), suffix: text.slice(end, end + 48), rect };
        }
      }
    }
    const key = JSON.stringify(data);
    if (key === previousSelection) return;
    previousSelection = key;
    post('preview.selection', { selection: data });
  }
  const selectionChanged = () => { selectionFrame ??= requestAnimationFrame(publishSelection); };
  const moved = () => {
    layoutFrame ??= requestAnimationFrame(() => {
      layoutFrame = undefined;
      markPosition();
      selectionChanged();
    });
  };

  function locate(locator) {
    CSS.highlights?.delete('preview-location');
    const range = find(content(), locator);
    const rect = range?.getBoundingClientRect();
    if (!box(rect)) return false;
    CSS.highlights?.set('preview-location', new Highlight(range));
    const element = range.startContainer.parentElement;
    element.scrollIntoView({ block: 'center', inline: 'nearest', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth' });
    return true;
  }
  const style = document.createElement('style');
  style.textContent = `::highlight(annotation-anchors) { background: #ac810519; text-decoration: underline dotted #a2742499; }
    ::highlight(preview-location) { background: #e4b950aa; }`;
  document.head.append(style);
  const observer = new MutationObserver(() => { if (anchors.length) paint(); });
  observer.observe(document.body, { childList: true, subtree: true, characterData: true });
  document.addEventListener('selectionchange', selectionChanged);
  document.addEventListener('pointerdown', (event) => {
    if (event.button !== 0) return;
    selecting = true;
    CSS.highlights?.delete('preview-location');
  }, true);
  const release = () => { selecting = false; selectionChanged(); };
  document.addEventListener('pointerup', release, true);
  document.addEventListener('pointercancel', release, true);
  window.addEventListener('blur', release);
  window.addEventListener('resize', moved);
  document.addEventListener('scroll', moved, { capture: true, passive: true });
  document.addEventListener('click', (event) => {
    if (!port || !event.isTrusted) return;
    const matches = [];
    if (!event.defaultPrevented && event.detail > 0 && !event.target.closest(controls) && getSelection().isCollapsed) {
      for (const { id, range } of marks) {
        const rects = [...range.getClientRects()];
        const segment = rects.findIndex(({ left, top, right, bottom }) =>
          event.clientX >= left && event.clientX < right && event.clientY >= top && event.clientY < bottom);
        if (segment >= 0) matches.push({ id, segment, rect: rects[segment] });
      }
    }
    const first = matches[0];
    focused = first;
    post('preview.anchorClick', { ids: matches.map(({ id }) => id), rect: box(first?.rect) });
  });
  window.addEventListener('message', (event) => {
    if (event.source !== parent || event.origin !== location.origin || event.data?.channel !== channel ||
        event.data.type !== 'preview.connect' || !event.ports[0]) return;
    port?.close();
    port = event.ports[0];
    port.onmessage = ({ data }) => {
      if (data?.channel !== channel) return;
      if (data.type === 'preview.anchors') { anchors = data.anchors; paint(); }
      else if (data.type === 'preview.goto') post('preview.located', { id: data.id, found: locate(data.locator) });
      else if (data.type === 'preview.clearSelection') getSelection()?.removeAllRanges();
    };
    previousSelection = undefined;
    post('preview.ready', { ticket, href: location.href });
    selectionChanged();
  });
}
