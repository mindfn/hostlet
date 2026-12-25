export default function (ui) {
  const t = ui.t;
  const endpoint = (op) => '/api/plugins/signals/' + op;
  const signals = (id) => '/api/topics/' + encodeURIComponent(id) + '/signals';
  const stateFor = (topicId) => ui.pluginState(topicId);
  const name = (id) => ui.members().find((member) => member.id === id)?.name ?? id;
  const candidates = (topicId) => ui.members().filter((member) => member.enabled && member.kind === 'agent' && (!topicId || ui.topicWorksHere(topicId, member)));
  const topicOptions = (except) => ui.topicCatalog().filter((topic) => topic.id !== except && topic.archivedAt == null)
    .map((topic) => [topic.id, ui.topicPath(topic.id).map((step) => step.title).join(' › ')]);

  const notesPath = (topicId) => '/api/topics/' + encodeURIComponent(topicId) + '/annotations';
  let noteTarget, noteRead;

  function updateNotes() {
    const target = ui.shown('signals.inbox') && noteTarget;
    if (noteRead?.resource === target?.resource) return;
    noteRead?.controller.abort();
    noteRead = undefined;
    if (!target) return;
    const controller = new AbortController(), { signal } = controller;
    const read = noteRead = { ...target, controller };
    const query = new URLSearchParams({ topicId: read.topicId, resource: read.resource });
    let latest = 0, ready = false, inFlight = false, queued = [];
    const matchesNote = (card) => !!card && card.topicId === read.topicId && card.resource === read.resource
      && card.kind === 'comment' && !card.locator;
    const sortNotes = (cards) => cards.slice().sort((a, b) => (b.entries?.[0]?.at ?? 0) - (a.entries?.[0]?.at ?? 0));
    const applyNoteChange = (cards, change) => {
      if (!change) return null;
      if (change.op === 'replace') return sortNotes((change.items || []).filter(matchesNote));
      if (change.op === 'remove') {
        const gone = new Set(change.ids || []);
        if (!gone.size) return null;
        const next = cards.filter((card) => !gone.has(card.id));
        return next.length === cards.length ? null : next;
      }
      if (change.op === 'upsert') {
        const items = change.items || [];
        if (!items.length) return null;
        const byId = new Map(cards.map((card) => [card.id, card]));
        let touched = false;
        for (const card of items) {
          if (!card?.id) continue;
          if (matchesNote(card)) { byId.set(card.id, card); touched = true; }
          else if (byId.delete(card.id)) touched = true;
        }
        return touched ? sortNotes([...byId.values()]) : null;
      }
      return null;
    };
    async function reload() {
      const request = ++latest;
      inFlight = true;
      queued = [];
      let result;
      try {
        const { cards } = await ui.request('GET', '/api/annotations?' + query, undefined, signal);
        let next = cards.filter((card) => card.kind === 'comment' && !card.locator);
        for (const change of queued) {
          const applied = applyNoteChange(next, change);
          if (applied) next = applied;
        }
        result = { cards: next, error: undefined };
      } catch (error) {
        result = { error: error.message };
      }
      if (request === latest) { inFlight = false; queued = []; }
      if (signal.aborted || request !== latest) return;
      if (!result.error) ready = true;
      Object.assign(read, result);
      ui.render('workbench');
    }
    ui.documents.listen('annotations', (change) => {
      if (inFlight) queued.push(change);
      if (!ready) return;
      const next = applyNoteChange(read.cards || [], change);
      if (next) {
        read.cards = next;
        read.error = undefined;
        ui.render('workbench');
      }
    }, signal);
    ui.documents.listen('open', reload, signal);
    reload();
  }

  function notesFor(item, inboxId) {
    const notesOn = ui.pluginEnabled('annotations');
    noteTarget = notesOn && item.resource ? { topicId: inboxId, resource: item.resource } : undefined;
    const read = noteTarget && noteRead?.resource === noteTarget.resource ? noteRead : undefined;
    const notes = (read?.cards ?? []).map((card) => {
      const entry = card.entries[0];
      return { id: card.id, entryId: entry.id, text: entry.body, stamp: entry.editedAt ?? entry.at,
        editable: item.editable && !card.readOnly };
    });
    const notesHint = read?.error || (noteTarget && !read?.cards ? t('loadingNotes') : t('noNotes'));
    return { notesOn, notes, notesHint };
  }

  function pick(topicId, id) {
    Object.assign(stateFor(topicId), { selected: id, full: undefined, tab: 'items' });
  }

  function groupItems(items, topicId, inboxId) {
    const day = new Date();
    const today = day.setHours(0, 0, 0, 0);
    const yesterday = day.setDate(day.getDate() - 1);
    const groups = ['today', 'yesterday', 'earlier'].map((key) => ({ title: t(key), items: [] }));
    for (const item of items) {
      const group = item.at >= today ? 0 : item.at >= yesterday ? 1 : 2;
      const topicLabel = item.itemTopicId === inboxId ? t('global') : item.itemTopicId !== topicId ? item.itemTopicTitle : undefined;
      groups[group].items.push({ ...item, topicLabel });
    }
    return groups;
  }

  /** The publisher's own file is archived when the owner first asks to open it, never by a refresh. */
  function originalFor({ original, archiving, originalError, editable }) {
    const state = archiving ? 'archiving' : original ? 'archived' : originalError ? 'failed' : 'none';
    return {
      originalState: state, archiving,
      originalSum: original && 'SHA-256 ' + original.sha256.slice(0, 12),
      originalProblem: state === 'failed' ? originalError : null,
      canOpenOriginal: !!original || editable,
    };
  }

  function itemDetail(item, inboxId, state) {
    const media = item.media;
    const full = state.full?.item === item.id && state.full.doc;
    const reading = state.reading?.item === item.id;
    const pool = candidates(inboxId);
    return {
      ...item,
      topicLabel: item.itemTopicId === inboxId ? t('global') : item.itemTopicTitle,
      canRead: !!item.doc || item.editable, reading,
      newTopicLabel: t(item.itemTopicId === inboxId ? 'newTopic' : 'newChild'),
      dismissed: item.state === 'dismissed',
      reader: full ? ui.fileModel('0:' + full, inboxId) : null,
      player: media && media.kind !== 'pdf' ? { id: item.id, kind: media.kind, src: media.url, label: item.title } : null,
      ...originalFor(item),
      summaryLabel: item.digestBy ? name(item.digestBy) : t('noMember'),
      summaryOptions: pool,
      canSummarize: item.editable && pool.length > 0,
      // The request and the turn that answered it are links: what a member is asked to do is in the channel.
      summaryPendingLabel: item.summaryPending
        && '[' + t('summaryPending', name(item.summaryPending)) + '](#chat-' + inboxId + '/' + item.summaryRequest + ')',
      summaryAuthor: item.aiSummary && name(item.aiSummary.by),
      summaryRun: item.aiSummary?.turnId && '[' + t('summaryRun') + '](#chat-' + inboxId + '?turn=' + encodeURIComponent(item.aiSummary.turnId) + ')',
      ...notesFor(item, inboxId),
    };
  }

  function searchProps(key, showSources, scope, sources) {
    return {
      key,
      inputId: showSources ? 'signals-search-sources' : 'signals-search-items',
      placeholder: t(showSources ? 'searchSources' : 'searchItems'),
      types: showSources ? [] : [
        { id: 'source', label: t('filterSource'), icon: 'inbox', values: sources.map((source) => ({
          id: source.id, label: source.name, sub: scope === 'topic' ? undefined : source.topicTitle,
        })) },
        { id: 'state', label: t('filterState'), icon: 'filter', values: [
          { id: 'new', label: t('stateNew') }, { id: 'marked', label: t('stateMarked') }, { id: 'dismissed', label: t('stateDismissed') },
        ] },
      ],
    };
  }

  function editSource(inboxId, source, group) {
    if (!ui.hasTopicCatalog()) return ui.readTopicCatalog().then(() => editSource(inboxId, source, group), ui.fail);
    const moving = !!source;
    ui.dialog({
      title: t(moving ? 'moveSource' : 'addSource'), ok: ui.tc(moving ? 'common.save' : 'common.add'),
      fields: [
        ...(moving ? [] : [
          { id: 'signals-source-url', label: t('feedUrl'), req: true },
          { id: 'signals-source-name', label: t('feedName') },
        ]),
        { id: 'signals-source-topic', label: t('sourceTopic'), value: group === inboxId ? '' : group,
          options: [['', t('global')], ...topicOptions(inboxId)] },
      ],
      on: () => {
        const target = ui.val('signals-source-topic');
        return ui.save(moving
          ? ui.request('PATCH', endpoint('sources/' + encodeURIComponent(source)), { topicId: target })
          : ui.request('POST', signals(target || inboxId) + '/sources', { url: ui.val('signals-source-url'), name: ui.val('signals-source-name') }));
      },
    });
  }

  return {
    select(view, context) {
      const { source, topicId } = context ?? {};
      if (source?.surface === view && source.locator?.range?.detail) {
        pick(topicId, source.target);
        ui.render('workbench');
      }
    },
    update: updateNotes,
    dispose() { noteRead?.controller.abort(); },
    models: {
      workbench() {
        const topicId = ui.topic().id;
        const state = stateFor(topicId);
        const tab = state.tab || 'items', showSources = tab === 'sources';
        const key = `signals:${topicId}:${tab}`;
        const allTopics = ui.topicViewSpec(topicId)?.args?.defaultScope === 'all';
        const { q, conds } = ui.search.value(key, { defaultScope: allTopics ? false : 'topic' });
        const conditions = Object.fromEntries(conds.map(({ type, id }) => [type, id]));
        const scope = conditions.scope ?? 'all';
        Object.assign(state, {
          scope, q: q.trim(), filter: showSources ? 'all' : conditions.state ?? 'all',
          source: showSources ? undefined : conditions.source, manage: showSources || undefined,
        });
        const { inbox, load, pending } = ui.pluginData({ inbox: 'inbox' });
        const item = inbox?.detail[0], inboxId = inbox?.inboxId;
        const sources = inbox?.sourceOptions ?? [];
        const management = showSources ? inbox?.management : undefined;
        const detail = !showSources && item && item.id === state.selected ? itemDetail(item, inboxId, state) : null;
        if (!detail) noteTarget = undefined;
        return {
          load, pending, tab, showSources, allTopics, inboxId, editable: inbox?.editable,
          detailOpen: !showSources && !!state.selected,
          detailMissing: !showSources && !!state.selected && !item && (load === 'error' || inbox?.selected === state.selected),
          hasSources: sources.some((source) => (allTopics || source.topicId === topicId) && source.editable),
          search: searchProps(key, showSources, scope, sources),
          groups: showSources ? [] : groupItems(inbox?.items ?? [], topicId, inboxId),
          sourceGroups: (inbox?.sourceGroups ?? []).map((group) => ({
            ...group,
            title: group.global ? t('global') : group.title,
            memberLabel: group.digestBy ? name(group.digestBy) : t('inheritMember'),
            editable: group.editable && !group.global,
          })),
          detail,
          trail: [{ label: t('items'), act: ui.key('closeItem') }, { label: detail?.title }],
          management: management && {
            ...management,
            schedule: { task: management.task, label: t('schedule'), empty: t('scheduleMissing') },
            memberLabel: management.defaultMember ? name(management.defaultMember) : t('noMember'),
          },
        };
      },
    },
    actions: {
      selectItem({ id }) {
        pick(ui.topic().id, id);
        ui.render('workbench');
      },
      closeItem() {
        pick(ui.topic().id, undefined);
        ui.render('workbench');
      },
      async readItem({ item, topicId, refresh = false }) {
        const here = ui.topic().id, state = stateFor(here);
        const request = { item };
        state.reading = request;
        ui.render('workbench');
        try {
          const { doc, topicId: owner } = await ui.request('POST', endpoint('read'), { id: topicId, item, mode: refresh ? 'refresh' : 'expand' });
          if (ui.topic()?.id !== here || state.selected !== item || state.tab !== 'items' || state.reading !== request) return;
          if (owner === here) {
            state.full = { item, doc };
            if (refresh) ui.readFile('0:' + doc, true);
          } else {
            // Document annotations and quotes use the topic that owns the saved file.
            await ui.openTopic(owner, { after() {
              pick(owner, item);
              stateFor(owner).full = { item, doc };
              ui.openMainView(owner, 'signals.inbox');
            } });
          }
        } catch (error) { ui.fail(error); }
        finally {
          if (state.reading === request) delete state.reading;
          ui.render('workbench');
        }
      },
      async openOriginal({ item, topicId }) {
        const here = ui.topic().id;
        try {
          const { resource } = await ui.request('POST', endpoint('archive'), { id: topicId, item });
          // The download can outlast the reader's interest: open it only where it was asked for.
          if (ui.topic()?.id === here && stateFor(here).selected === item) return ui.documents.openSource(here, { resource });
        } catch (error) { ui.fail(error); }
      },
      async directDiscuss({ item, topicId }) {
        try {
          const result = await ui.request('POST', endpoint('direct-discuss'), { id: topicId, item });
          return ui.openTopic(result.topicId, { after() {
            ui.openMainView(result.topicId, 'chat');
            ui.composeQuote({ ...result.reference, topicId: result.topicId });
          } });
        } catch (error) { ui.fail(error); }
      },
      linkTopic({ item, topicId, inboxId }) {
        const show = () => ui.dialog({ title: t('linkTopic'), ok: t('linkTopic'),
          fields: [{ id: 'signals-link-topic', label: t('targetTopic'), req: true, options: [['', t('targetTopic')], ...topicOptions(inboxId)] }],
          on: () => {
            const target = ui.val('signals-link-topic');
            return target ? ui.save(ui.pluginWrite('link', { id: topicId, item, topicId: target })) : false;
          },
        });
        return ui.hasTopicCatalog() ? show() : ui.readTopicCatalog().then(show, ui.fail);
      },
      setMember({ member, topicId }) {
        const members = candidates(topicId).map((row) => row.id);
        const label = t('topicMember');
        ui.dialog({ title: label, ok: ui.tc('common.save'), fields: [{ id: 'signals-member', label, value: member || '',
          members, none: t('inheritMember') }],
          on: () => {
            const value = ui.val('signals-member');
            return ui.save(ui.request('POST', signals(topicId) + '/digest', { member: value }));
          },
        });
      },
      summarize({ item, topicId, member }) {
        return ui.pluginWrite('summarize', { id: topicId, item, member }).catch(ui.fail);
      },
      editNote({ item, topicId, inboxId, resource, note, entryId, text }) {
        async function save(body) {
          const path = notesPath(inboxId);
          if (note) return ui.request('PATCH', path + '/' + encodeURIComponent(note) + '/entries/' + encodeURIComponent(entryId), { body });
          const address = resource ?? (await ui.request('POST', endpoint('read'), { id: topicId, item, mode: 'preview' })).resource;
          return ui.request('POST', path, { resource: address, body, kind: 'comment' });
        }
        ui.dialog({ title: t(note ? 'editNote' : 'addNote'), ok: ui.tc('common.save'),
          fields: [{ id: 'signals-note-text', label: t('notes'), area: true, rows: 6, req: true, value: text || '' }],
          on: () => {
            const value = ui.val('signals-note-text');
            return value.trim() ? ui.save(save(value)) : false;
          },
        });
      },
      removeNote({ inboxId, note }) {
        return ui.request('DELETE', notesPath(inboxId) + '/' + encodeURIComponent(note)).catch(ui.fail);
      },
      refresh({ allTopics }) {
        return ui.request('POST', endpoint('refresh'), allTopics ? {} : { id: ui.topic().id }).catch(ui.fail);
      },
      addSource({ inboxId }) { editSource(inboxId, undefined, inboxId); },
      moveSource({ inboxId, id, topicId }) { editSource(inboxId, id, topicId); },
      removeSource({ id, topicId }) {
        return ui.request('DELETE', signals(topicId) + '/sources/' + encodeURIComponent(id)).catch(ui.fail);
      },
    },
  };
}
