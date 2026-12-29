const asset = new URL('./cards.mjs', import.meta.url);
asset.search = new URL(import.meta.url).search;
const { apiFor, annotationPopup, button, cardsView, editor, element, iconButton, markSeen, useStyles, watchList, words } = await import(asset.href);

export async function resolveReference({ topicId, id }) {
  const card = await apiFor(topicId).read(id);
  if (card) return { resource: card.resource, locator: card.locator, available: card.available };
}

const painted = new Map();
function paint(container, ranges) {
  if (!CSS.highlights) return;
  if (ranges.length) painted.set(container, ranges);
  else painted.delete(container);
  const all = [...painted.values()].flat();
  if (all.length) CSS.highlights.set('annotation-anchors', new Highlight(...all));
  else CSS.highlights.delete('annotation-anchors');
}

export function mount(container, adapter) {
  const { topicId, resource, signal, readOnly, root, range, go, position, link, openRun, anchors: external, can = () => true, afar } = adapter;
  const locale = adapter.language(), t = words(locale), api = apiFor(topicId, signal);
  const style = useStyles(signal);
  container.className = 'annotation-ui annotation-window';
  const toggle = button(t.title, () => open(true), 'annotation-launcher');
  toggle.hidden = true;
  container.append(toggle);
  const shelf = annotationPopup(container, { t, signal, dismiss: () => { open(false); toggle.focus({ preventScroll: true }); } });
  const inline = annotationPopup(container, { t, signal, dismiss: closeInline, cls: 'annotation-inline' });
  const create = element('div', 'annotation-create'), list = element('div', 'annotation-list');
  const message = element('p', 'annotation-hint', t.loading);
  message.setAttribute('role', 'status');
  const toolbar = element('div', 'annotation-controls');
  const writeNote = iconButton('plus', t.addNote, () => begin());
  toolbar.append(writeNote);
  const createHere = position && button(t.atPosition, () => {
    const locator = position();
    if (locator) begin({ locator });
  });
  if (createHere) toolbar.append(createHere);
  shelf.scroll.append(toolbar, create, message, list);
  const inlineList = element('div', 'annotation-list');
  inline.scroll.append(inlineList);
  let rows = [], anchors = [], focused, shelfAnchor, openingId = adapter.reference, styled = false;

  function open(active) {
    if (active) {
      closeInline();
      if (!shelf.panel.matches(':popover-open')) {
        shelfAnchor = toggle.getBoundingClientRect();
        shelf.frame.show(shelfAnchor);
        shelf.panel.focus({ preventScroll: true });
      }
    } else shelf.frame.hide();
    toggle.hidden = active;
    toggle.setAttribute('aria-expanded', String(active));
  }
  function markVisible() {
    if (!shelf.panel.matches(':popover-open')) return;
    const { top, bottom } = shelf.scroll.getBoundingClientRect();
    for (const [i, node] of [...list.children].entries()) {
      const box = node.getBoundingClientRect();
      if (box.bottom > top && box.top < bottom) markSeen(rows[i]);
    }
  }
  function update() {
    found.refresh();
    compact.refresh();
    const fixed = readOnly() || !can('annotations.create');
    toolbar.hidden = fixed;
    if (createHere) createHere.hidden = fixed || !position();
    if (fixed) create.replaceChildren();
    const candidates = rows.filter((card) => card.available && card.locator);
    const body = root?.();
    if (external) external.set(candidates.map(({ id, locator }) => ({ id, locator })));
    else {
      anchors = body ? candidates.flatMap(({ id, locator }) => {
        const mark = range(locator);
        return mark ? [{ id, range: mark }] : [];
      }) : [];
      paint(container, anchors.map((anchor) => anchor.range));
    }
    if (focused) {
      const cards = rows.filter((card) => focused.ids.has(card.id));
      if ((!external && !body) || !cards.length) closeInline();
      else {
        compact.show(cards);
        placeInline();
        if (focused) cards.forEach(markSeen);
      }
    }
  }

  function closeInline() {
    if (!focused) return;
    focused = undefined;
    inline.frame.hide();
  }
  function placeInline() {
    if (!focused || (inline.panel.matches(':popover-open') && inline.frame.adjusted)) return;
    const rect = focused.rect();
    const { clientWidth: width, clientHeight: height } = document.documentElement;
    if (!rect || rect.bottom <= 0 || rect.top >= height || rect.right <= 0 || rect.left >= width) {
      closeInline();
      return;
    }
    inline.frame.show(rect, 'start');
  }
  function activate(ids, rect) {
    const cards = rows.filter(({ id }) => ids.includes(id));
    if (!cards.length) return closeInline();
    open(false);
    focused = { ids: new Set(ids), rect };
    compact.show(cards);
    if (inline.frame.adjusted) inline.frame.hide();
    placeInline();
    if (focused) {
      cards.forEach(markSeen);
      inline.panel.focus({ preventScroll: true });
    }
  }
  function clickWord(event) {
    if (event.composedPath().includes(container)) return;
    const body = root?.();
    const hit = event.detail > 0 && !event.defaultPrevented && body?.contains(event.target) &&
      !event.target.closest('a, button, input, textarea, select, summary, [contenteditable], [role="button"], [data-act]') &&
      window.getSelection().isCollapsed;
    if (!hit) { closeInline(); return; }
    const matches = [];
    for (const anchor of anchors) {
      const segment = [...anchor.range.getClientRects()].findIndex((rect) =>
        event.clientX >= rect.left && event.clientX < rect.right && event.clientY >= rect.top && event.clientY < rect.bottom);
      if (segment >= 0) matches.push({ id: anchor.id, segment });
    }
    if (!matches.length) { closeInline(); return; }
    const first = matches[0];
    activate(matches.map(({ id }) => id), () => {
      const card = rows.find(({ id }) => id === first.id);
      const rects = card && range(card.locator)?.getClientRects();
      return rects?.[first.segment] ?? rects?.[0];
    });
  }
  function begin({ locator, excerpt } = {}) {
    if (!styled || readOnly() || !can('annotations.create')) return false;
    open(true);
    const text = locator && (excerpt || locator.text || adapter.location(locator));
    const sourceLine = text && element('blockquote', '', text);
    const kind = locator && can('annotations.decide') ? element('select', 'annotation-kind') : undefined;
    const composer = editor(t, locator ? t.body : t.noteBody, async (body) => {
      const card = await api.create(resource, locator, excerpt, body, kind?.value);
      markSeen(card);
      create.replaceChildren();
      openingId = card.id;
      await reload();
    }, () => create.replaceChildren());
    if (kind) {
      kind.setAttribute('aria-label', t.kind);
      kind.append(new Option(t.comment, 'comment'), new Option(t.review, 'review'));
      composer.form.prepend(kind);
    }
    create.replaceChildren(...[sourceLine, composer.form].filter(Boolean));
    composer.area.focus();
    return true;
  }

  const options = {
    t, api, locale, link, openRun, can, location: adapter.location, member: adapter.member, updated: () => reload(),
    jump(card) {
      if (card.locator) return go(card.locator);
      open(false);
      return true;
    },
  };
  const found = cardsView(list, options);
  const compact = cardsView(inlineList, { ...options, compact: true });
  external?.listen('activate', (ids) => activate(ids, external.rect), signal);
  external?.listen('move', placeInline, signal);
  document.addEventListener('click', clickWord, { signal });
  document.addEventListener('scroll', (event) => {
    if (focused && !inline.panel.contains(event.target)) placeInline();
  }, { signal, capture: true, passive: true });
  shelf.scroll.addEventListener('scroll', markVisible, { signal, passive: true });
  const resizes = new ResizeObserver(() => {
    placeInline();
    if (shelfAnchor) shelf.frame.place(shelfAnchor);
    markVisible();
  });
  resizes.observe(inline.panel);
  resizes.observe(shelf.panel);
  window.addEventListener('resize', placeInline, { signal });
  const reload = watchList(api, {
    topicId, scope: afar, filters: () => ({ resource }), signal, listen: adapter.listen,
    apply(data) {
      if (!styled) return;
      rows = data;
      toggle.textContent = t.title + (rows.length ? ' ' + rows.length : '');
      message.textContent = rows.length ? '' : t.empty;
      found.show(rows);
      update();
      if (openingId) {
        const card = rows.find((card) => card.id === openingId);
        if (card) { open(true); found.reveal(card.id); markSeen(card); }
        openingId = undefined;
      }
      markVisible();
    },
    error(error) { message.textContent = error.message; },
  });
  style.then(() => {
    if (signal.aborted) return;
    styled = true;
    open(false);
    reload();
  });
  /** Open one card by id (a link to it, while this document is already open). */
  function reveal(id) {
    const card = rows.find((one) => one.id === id);
    if (card) { open(true); found.reveal(card.id); markSeen(card); return true; }
    openingId = id;
    reload();
    return true;
  }
  return {
    actions: { annotate: begin, reveal }, update,
    dispose() { closeInline(); resizes.disconnect(); if (external) external.set([]); else paint(container, []); },
  };
}
