function sortCards(cards) {
  return cards.slice().sort((a, b) => (b.entries?.[0]?.at ?? 0) - (a.entries?.[0]?.at ?? 0));
}

export function applyAnnotationChange(rows, change, matches) {
  if (!change) return null;
  if (change.op === 'replace') return sortCards((change.items || []).filter(matches));
  if (change.op === 'remove') {
    const gone = new Set(change.ids || []);
    if (!gone.size) return null;
    const next = rows.filter((card) => !gone.has(card.id));
    return next.length === rows.length ? null : next;
  }
  if (change.op === 'upsert') {
    const items = change.items || [];
    if (!items.length) return null;
    const byId = new Map(rows.map((card) => [card.id, card]));
    let touched = false;
    for (const card of items) {
      if (!card?.id) continue;
      if (matches(card)) {
        byId.set(card.id, card);
        touched = true;
      } else if (byId.delete(card.id)) {
        touched = true;
      }
    }
    return touched ? sortCards([...byId.values()]) : null;
  }
  return null;
}

export function watchList(api, options) {
  const { filters, apply, error, signal, listen, lineageIds, scope: from } = options;
  let latest = 0, rows = [], ready = false, inFlight = false, queued = [], filterKey = '';
  const matches = (card) => {
    const query = filters();
    if (!query) return false;
    if (query.resource !== undefined && card.resource !== query.resource) return false;
    const scope = query.scope ?? 'topic';
    if (scope === 'topic') return card.topicId === options.topicId;
    if (scope === 'lineage') return (lineageIds?.() ?? [options.topicId]).includes(card.topicId);
    return true;
  };
  const reload = async () => {
    const request = ++latest, query = filters(), nextKey = JSON.stringify(query ?? null);
    if (nextKey !== filterKey) { filterKey = nextKey; ready = false; rows = []; }
    inFlight = true;
    queued = [];
    try {
      const fetched = query ? await api.list(query) : [];
      if (signal.aborted || request !== latest) return;
      rows = Array.isArray(fetched) ? fetched.slice() : [];
      for (const change of queued) {
        const next = applyAnnotationChange(rows, change, matches);
        if (next) rows = next;
      }
      inFlight = false;
      queued = [];
      ready = true;
      apply(rows);
    } catch (reason) {
      if (request === latest) { inFlight = false; queued = []; }
      if (!signal.aborted && request === latest) error(reason);
    }
  };
  listen('annotations', (change) => {
    /* Of those kept on another host it is only told that something changed. Those of this host come as they are, and are not theirs. */
    if (change?.op === 'stale' && change.topic === from && (ready || inFlight)) void reload();
    if (from || change?.op === 'stale') return;
    if (inFlight) queued.push(change);
    if (!ready) return;
    const next = applyAnnotationChange(rows, change, matches);
    if (next) {
      rows = next;
      apply(rows);
    }
  }, signal);
  listen('open', reload, signal);
  return reload;
}
