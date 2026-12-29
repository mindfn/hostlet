export default function (ui) {
  const asset = new URL('/annotations/ui/cards.mjs', location.origin);
  asset.searchParams.set('revision', ui.revision);
  const sdk = import(asset.href);
  const searchKey = (topicId) => 'annotations:' + topicId;
  /* What is written in a topic on another host is kept there: it is shown beside that topic, and with nothing of this host. */
  const isAway = (topicId) => !!ui.away(topicId ?? '');
  const searchOf = (topicId) => ui.search.value(searchKey(topicId), isAway(topicId) ? { defaultScope: false } : undefined);
  const scopeOf = (topicId) => isAway(topicId) ? 'topic' : ui.search.value(searchKey(topicId)).conds.find((cond) => cond.type === 'scope')?.id ?? 'all';
  const knownValues = { artifact: new Map(), member: new Map() };
  let current, library, opening;

  sdk.then((loaded) => {
    if (ui.signal.aborted) return;
    library = loaded;
    library.useStyles(ui.signal);
    ui.render('workbench');
  }).catch(ui.fail);

  window.addEventListener('annotation-seen', () => {
    if (current) ui.render('workbench');
  }, { signal: ui.signal });
  window.addEventListener('storage', (event) => {
    if (current && event.key?.startsWith('pdl:annotation-seen:')) ui.render('workbench');
  }, { signal: ui.signal });

  function update() {
    const topicId = ui.shown('annotations') && ui.topic()?.id;
    if (current && current.topicId !== topicId) {
      current.controller.abort();
      current = undefined;
    }
    if (!topicId || !library) return;
    if (ui.cant(topicId, 'annotations.list')) {
      current?.controller.abort();
      current = undefined;
      return;
    }
    const scope = scopeOf(topicId);
    if (!current) {
      const controller = new AbortController(), { signal } = controller;
      const state = { topicId, controller };
      state.reload = library.watchList(library.apiFor(topicId, signal), {
        topicId, scope: isAway(topicId) ? topicId : undefined, filters: () => ({ scope: state.scope }), lineageIds: () => ui.topicPath(topicId).map((t) => t.id),
        signal, listen: ui.documents.listen,
        apply(cards) {
          state.cards = cards;
          state.error = undefined;
          state.values = choices(ui, cards);
          for (const type of ['artifact', 'member']) {
            for (const value of state.values[type]) knownValues[type].set(value.id, value);
          }
          ui.render('workbench');
        },
        error(error) {
          state.cards = undefined;
          state.error = error.message;
          ui.render('workbench');
        },
      });
      current = state;
    }
    if (current.scope !== scope) {
      current.scope = scope;
      current.cards = undefined;
      current.error = undefined;
      current.reload();
    }
  }

  async function select(_view, document) {
    const request = opening = {};
    if (!document) return;
    const topicId = ui.topic()?.id;
    if (!topicId) return;
    const search = searchOf(topicId);
    const selected = () => search.conds.find((cond) => cond.type === 'artifact');
    const before = selected();
    try {
      const { apiFor } = await sdk;
      const artifact = await apiFor(document.topicId, ui.signal).document(document.resource);
      if (!artifact || opening !== request || ui.topic()?.id !== topicId || !ui.shown('annotations') || selected() !== before) return;
      knownValues.artifact.set(artifact.id, artifact);
      search.conds = search.conds.filter((cond) => cond.type !== 'artifact').concat({ type: 'artifact', id: artifact.id });
      ui.render('workbench');
    } catch (error) { ui.fail(error); }
  }

  const cardAt = (id) => current?.cards?.find((card) => card.id === id);
  function jump(card) {
    return ui.documents.openSource(card.topicId, { resource: card.resource, locator: card.locator });
  }

  function details(card, trigger) {
    const state = current;
    state.detail?.();
    const controller = new AbortController(), { signal } = controller;
    const { apiFor, annotationPopup, cardsView, element, markSeen, words } = library;
    const locale = ui.lang(), t = words(locale), api = apiFor(card.topicId, signal), afar = isAway(card.topicId) ? card.topicId : undefined;
    const host = element('div', 'annotation-ui');
    document.body.append(host);
    function close(restoreFocus = false) {
      controller.abort();
      host.remove();
      state.detail = undefined;
      if (restoreFocus) {
        const row = trigger?.isConnected ? trigger
          : document.querySelector('[data-view="ws.annotations"] [data-row-key="' + CSS.escape(card.id) + '"] .lr-head');
        row?.focus({ preventScroll: true });
      }
    }
    state.detail = close;
    state.controller.signal.addEventListener('abort', () => close(), { once: true, signal });
    const { frame, panel, scroll } = annotationPopup(host, { t, signal, dismiss: () => close(true), cls: 'annotation-detail' });
    const content = element('div'), error = element('p', 'annotation-error');
    error.setAttribute('role', 'status');
    scroll.append(content, error);
    const anchor = trigger?.getBoundingClientRect();
    const view = cardsView(content, {
      t, api, locale, can: (op) => !ui.cant(card.topicId, op), location: ui.documents.location, member: ui.identity, updated: reload,
      jump(record) { close(); return jump(record); },
      openRun: (turn) => ui.go(ui.documents.runAddress(card.topicId, turn)),
      link: (record) => '/works/view.html?' + new URLSearchParams({
        topic: record.topicId, resource: record.resource, annotation: record.id,
      }),
    });
    function show(record) {
      view.show([record]);
      markSeen(record);
      if (anchor) frame.place(anchor);
    }
    let requests = 0;
    async function reload() {
      const request = ++requests;
      try {
        const record = await api.read(card.id);
        if (signal.aborted || request !== requests) return;
        if (!record) { close(); return; }
        error.textContent = '';
        show(record);
      } catch (reason) {
        if (!signal.aborted && request === requests) error.textContent = reason.message;
      }
    }
    show(card);
    /* A member or the owner renamed, or something allowed or no longer, while the card is open: draw it again. */
    const renamed = ['members', 'owner', 'topic.ops'].map((name) => ui.resource(name).on(() => view.refresh()));
    signal.addEventListener('abort', () => renamed.forEach((off) => off()), { once: true });
    frame.show(anchor);
    panel.focus({ preventScroll: true });
    ui.documents.listen('annotations', (change) => {
      if (change?.op === 'stale' && change.topic === afar) void reload();
      if (!change || afar || change.op === 'stale') return;
      if (change.op === 'remove') {
        if ((change.ids || []).includes(card.id)) close();
        return;
      }
      if (change.op === 'upsert') {
        const updated = (change.items || []).find((item) => item?.id === card.id);
        if (updated) { error.textContent = ''; show(updated); }
        return;
      }
      if (change.op === 'replace') {
        const updated = (change.items || []).find((item) => item?.id === card.id);
        if (updated) { error.textContent = ''; show(updated); }
        else close();
      }
    }, signal);
    ui.documents.listen('open', reload, signal);
  }

  return {
    models: {
      workbench() {
        const currentTopic = ui.topic();
        if (!library || !currentTopic) return null;
        const topicId = currentTopic.id, key = searchKey(topicId), t = library.words(ui.lang());
        const { q, conds } = searchOf(topicId);
        const selected = new Map(conds.map(({ type, id }) => [type, id]));
        const state = current?.topicId === topicId ? current : undefined;
        const matchesScope = state?.scope === scopeOf(topicId);
        const values = (type) => {
          const items = matchesScope ? state.values?.[type] ?? [] : [];
          const id = selected.get(type);
          if (!id || items.some((item) => item.id === id)) return items;
          const value = knownValues[type].get(id);
          return value ? items.concat(value) : items;
        };
        const search = { key, placeholder: t.search, ...(isAway(topicId) ? { scope: false } : {}), types: [
          { id: 'artifact', label: t.artifact, icon: 'file', values: values('artifact') },
          { id: 'member', label: t.member, icon: 'users', values: values('member') },
        ] };
        const cards = matchesScope ? state.cards : undefined;
        const needle = q.trim().toLowerCase();
        const artifact = selected.get('artifact'), member = selected.get('member');
        const items = (cards ?? []).filter((card) =>
          (!artifact || artifact === card.resource) &&
          (!member || card.entries.some((entry) => entry.by === member)) &&
          (!needle || card.excerpt.toLowerCase().includes(needle) || card.entries.some((entry) => entry.body.toLowerCase().includes(needle))));
        const hint = (matchesScope && state.error) || (!cards ? t.loading : needle || artifact || member ? t.noMatches : t.empty);
        return { search, results: items.length ? groups(ui, key, items, t, ui.key, library.hasUpdate)
          : '<p class="annotation-hint" role="status">' + ui.escapeHtml(hint) + '</p>' };
      },
    },
    actions: {
      edit({ id }, trigger) {
        const card = cardAt(id);
        if (card) details(card, trigger);
      },
      jump({ id }) {
        const card = cardAt(id);
        if (!card?.available) return;
        current.detail?.();
        return jump(card);
      },
      async remove({ id }, el) {
        const card = cardAt(id), state = current;
        if (!card || card.readOnly) return;
        el.disabled = true;
        try {
          await library.apiFor(card.topicId, state.controller.signal).remove(id);
          if (state === current) await state.reload();
        } catch (error) {
          if (!state.controller.signal.aborted) ui.fail(error);
        } finally { el.disabled = false; }
      },
    },
    select, update,
    dispose() { current?.controller.abort(); },
  };
}

function choices(ui, cards) {
  const artifact = new Map(), member = new Map();
  for (const card of cards) {
    if (!artifact.has(card.resource)) {
      artifact.set(card.resource, { id: card.resource, label: card.title, sub: ui.topicById(card.topicId)?.title });
    }
    for (const entry of card.entries) member.set(entry.by, { id: entry.by, label: ui.memberLabel(entry.by), who: entry.by });
  }
  return { artifact: [...artifact.values()], member: [...member.values()] };
}

function groups(ui, key, cards, t, action, hasUpdate) {
  const byTopic = new Map();
  for (const card of cards) {
    if (!byTopic.has(card.topicId)) byTopic.set(card.topicId, []);
    byTopic.get(card.topicId).push(row(ui, card, t, action, hasUpdate(card)));
  }
  return '<div class="annotation-groups vw-scroll scroll">' + [...byTopic].map(([id, rows]) => {
    const path = ui.topicPath(id).map(({ title }) => title);
    return '<section data-annotation-topic="' + ui.escapeHtml(id) + '">' + ui.html.section(path.at(-1) || id, '', { tip: path.join(' › ') }) +
      ui.html.list(key + ':' + id, rows, { cls: 'annotation-summary' }) + '</section>';
  }).join('') + '</div>';
}

function row(ui, card, t, action, updated) {
  const esc = ui.escapeHtml;
  const data = ui.html.argAttrs({ id: card.id }), latest = card.entries.at(-1).body;
  const excerpt = card.locator ? card.excerpt : t.note;
  const dot = updated ? '<span class="annotation-update" role="img" aria-label="' + esc(t.changed) + '" data-tip="' + esc(t.changed) + '"></span>' : '';
  return {
    key: card.id, layout: 'line', title: dot + esc(card.title), act: action('edit'), data,
    inline: '<span class="annotation-excerpt" data-tip="' + esc(excerpt) + '">' + esc(excerpt) +
      '</span><span class="annotation-preview" data-tip="' + esc(latest) + '">' + esc(latest) + '</span>',
    acts: [
      { icon: 'edit', label: t.edit, act: action('edit'), data },
      { icon: 'jump', label: t.origin, act: action('jump'), data, why: card.available ? undefined : t.unavailable },
      !card.readOnly && !ui.cant(card.topicId, 'annotations.remove') && { icon: 'delete', label: t.remove, act: action('remove'), data },
    ],
  };
}
