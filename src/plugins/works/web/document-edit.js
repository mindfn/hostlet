import { bindEditableDocxDom, buildEditableDocxBuffer, mountEditableSheet, sha256Hex } from './office-edit.js';

const $ = (id) => document.getElementById(id);

async function json(url, options) {
  const response = await fetch(url, options);
  const data = await response.json();
  if (!response.ok) throw new Error(data.error, { cause: response.status });
  return data;
}

export function documentEdit({ topic, resource, view, words, windowWithDrafts, onMode, refreshReading, office }) {
  const drafts = documentDraftStore(windowWithDrafts);
  let store = drafts.forDocument(topic, resource);
  const editUrl = (extra) => webApiPath('/api/topics/:id/files/edit', { id: topic }, {
    resource, ...(extra?.sheet !== undefined ? { sheet: extra.sheet } : {}),
  });
  const get = (extra) => json(editUrl(extra), { cache: 'no-store' });
  const stage = $('stage'), status = $('file-status'), statusText = $('file-status-text'), statusSave = $('file-status-save');
  const menu = $('file-actions'), editor = $('file-editor');
  const commands = { reload: $('file-reload'), reveal: $('file-reveal'), save: $('file-save'), discard: $('file-discard') };
  const launch = $('file-launch');
  // Only the person at this machine's console has the desktop the default app would open on.
  const local = (() => { try { return !!window.top.webLocalConsole?.(); } catch { return false; } })();

  let editing = false, busy = false, saving = false, writable = view.capabilities.editable, model = null, conflict = false;
  let officeSession = null, activeFormat = null, activeSheetModel = null;
  const sheetCache = new Map();
  let statusKey, statusDetail, statusExtraKey;
  let modeToken = 0;

  const t = (key, detail) => detail === undefined ? words[key] : words[key].replace('{0}', () => detail);

  function translate(next) {
    words = next;
    $('document-modes').setAttribute('aria-label', t('mode'));
    $('file-read-mode').textContent = t('read');
    $('file-edit-mode').textContent = t('edit');
    $('file-more').title = t('more');
    $('file-more').setAttribute('aria-label', t('more'));
    const reveal = navigator.platform.startsWith('Mac') ? 'revealMac' : 'revealOther';
    for (const [name, button] of Object.entries(commands)) button.textContent = t(name === 'reveal' ? reveal : name);
    statusSave.textContent = t('save');
    launch.title = t('launch');
    launch.setAttribute('aria-label', t('launch'));
    editor.querySelector('textarea')?.setAttribute('aria-label', t('sourceText'));
    officeSession?.translate?.();
    report(statusKey, statusDetail, statusExtraKey);
  }

  function sync() {
    const draft = store.read();
    const canSave = writable && editing && !!draft && !conflict;
    $('document-modes').hidden = !writable;
    launch.hidden = !local || !view.launch;
    $('file-read-mode').setAttribute('aria-pressed', String(!editing));
    $('file-read-mode').disabled = saving;
    $('file-edit-mode').setAttribute('aria-pressed', String(editing));
    $('file-edit-mode').disabled = busy;
    commands.save.hidden = !writable || !editing;
    commands.save.disabled = busy || !canSave;
    statusSave.hidden = !canSave;
    statusSave.disabled = busy;
    commands.reload.disabled = busy;
    commands.discard.hidden = !draft;
    commands.discard.disabled = busy;
  }

  function report(key, detail, extraKey) {
    statusKey = key;
    statusDetail = detail;
    statusExtraKey = extraKey;
    const primary = key ? t(key, detail) : '';
    const extra = extraKey ? t(extraKey) : '';
    const text = primary && extra ? `${primary} · ${extra}` : primary || extra;
    statusText.textContent = text;
    status.hidden = !text;
  }

  function reportDraft(retained) {
    if (conflict) return report('conflict');
    const draft = store.read();
    const formulaExtra = editing && activeFormat === 'xlsx' && activeSheetModel?.hasFormulas ? 'sheetFormulaNote' : undefined;
    if (!draft) {
      if (!editing) return report();
      if (activeFormat === 'docx') return report(officeSession?.bound === 0 ? 'docxNoEditable' : 'docxEditHint');
      if (activeFormat === 'xlsx') {
        if (activeSheetModel?.protected) return report('sheetProtected');
        return report('sheetEditHint', undefined, formulaExtra);
      }
      return report();
    }
    report((retained ?? store.persisted()) ? 'unsaved' : 'inMemory', undefined, formulaExtra);
  }

  function teardownOffice(restoreRead) {
    if (officeSession) {
      officeSession.dispose();
      officeSession = null;
    }
    const prevFormat = activeFormat;
    activeFormat = null;
    activeSheetModel = null;
    if (!restoreRead) return;
    if (prevFormat === 'docx') return office?.restoreDocxRead?.();
    if (prevFormat === 'xlsx') office?.restoreSheetRead?.();
  }

  function mode(on, inPlace = false) {
    let restoring;
    if (!on && editing) {
      officeSession?.commitActive?.();
      restoring = teardownOffice(true);
    }
    editing = on;
    editor.hidden = !on || inPlace;
    stage.hidden = on && !inPlace;
    $('document-tools').hidden = on;
    onMode();
    sync();
    if (!on) reportDraft();
    return restoring;
  }

  function keep() {
    let pending = false;
    if (model.format === 'text') pending = model.text !== model.original;
    else pending = Object.keys(model.edits).length > 0;
    const retained = store.write(pending ? structuredClone(model) : null);
    reportDraft(retained);
    sync();
  }

  function drawText() {
    const input = document.createElement('textarea');
    input.setAttribute('aria-label', t('sourceText'));
    input.spellcheck = false;
    input.value = model.text;
    input.addEventListener('input', () => { model.text = input.value; keep(); });
    editor.replaceChildren(input);
    input.focus();
  }

  function mountSheet(sheetModel) {
    if (officeSession) {
      officeSession.dispose();
      officeSession = null;
    }
    activeSheetModel = sheetModel;
    if (conflict) return;
    officeSession = mountEditableSheet(stage, sheetModel, model.edits, {
      t,
      onChange: keep,
      onFormulaBlocked: () => report('sheetFormulaForbidden'),
      onSaveShortcut: () => { void save(); },
    });
  }

  async function edit() {
    if (!writable || busy || editing) return;
    const token = ++modeToken;
    busy = true;
    sync();
    try {
      const sheetIndex = view.open.renderer === 'xlsx' ? (office?.activeSheetIndex?.() ?? 0) : undefined;
      const current = await get(sheetIndex === undefined ? undefined : { sheet: sheetIndex });
      if (token !== modeToken || !writable) return;
      const saved = store.read();
      conflict = !!saved && saved.revision !== current.revision;

      if (current.format === 'text') {
        activeFormat = 'text';
        if (saved && saved.format === 'text') model = structuredClone(saved);
        else {
          const text = current.text.replace(/\r\n?/g, '\n');
          model = { format: 'text', revision: current.revision, original: text, text };
        }
        mode(true, false);
        drawText();
        reportDraft();
        return;
      }

      if (current.format === 'docx') {
        activeFormat = 'docx';
        model = (saved && saved.format === 'docx' && !conflict)
          ? structuredClone(saved)
          : { format: 'docx', revision: current.revision, edits: {} };
        if (conflict) {
          mode(true, true);
          reportDraft();
          return;
        }
        let origBuf = await office.getDocxBuffer(false);
        if (!origBuf || await sha256Hex(origBuf) !== current.revision) {
          origBuf = await office.getDocxBuffer(true);
        }
        if (token !== modeToken || !writable) return;
        if (!origBuf || await sha256Hex(origBuf) !== current.revision) {
          throw new Error(t('docxVersionMismatch'));
        }
        const { buffer, markerPrefix } = await buildEditableDocxBuffer(origBuf, current);
        if (token !== modeToken || !writable) return;
        await office.renderDocxBuffer(buffer);
        if (token !== modeToken || !writable) return;
        mode(true, true);
        officeSession = bindEditableDocxDom(stage, current, markerPrefix, model.edits, { onChange: keep });
        reportDraft();
        return;
      }

      if (current.format === 'xlsx') {
        if ((office?.activeSheetIndex?.() ?? sheetIndex) !== current.sheet.index) return;
        activeFormat = 'xlsx';
        sheetCache.clear();
        sheetCache.set(`${current.revision}:${current.sheet.index}`, current.sheet);
        model = (saved && saved.format === 'xlsx' && !conflict)
          ? structuredClone(saved)
          : { format: 'xlsx', revision: current.revision, edits: {} };
        mode(true, true);
        mountSheet(current.sheet);
        reportDraft();
      }
    } catch (error) {
      if (token === modeToken) {
        teardownOffice(false);
        report('editError', error.message);
      }
    } finally {
      if (token === modeToken) {
        busy = false;
        sync();
      }
    }
  }

  async function onSheetChanged(sheetIndex) {
    const token = ++modeToken;
    if (!editing || activeFormat !== 'xlsx' || !model) {
      if (busy) { busy = false; sync(); }
      return;
    }
    if (officeSession) {
      officeSession.dispose();
      officeSession = null;
    }
    if (conflict) {
      busy = false;
      sync();
      return;
    }
    const cacheKey = `${model.revision}:${sheetIndex}`;
    const cached = sheetCache.get(cacheKey);
    if (cached) {
      busy = false;
      if ((office?.activeSheetIndex?.() ?? sheetIndex) === cached.index) {
        mountSheet(cached);
        reportDraft();
      }
      sync();
      return;
    }
    busy = true;
    sync();
    try {
      const current = await get({ sheet: sheetIndex });
      if (token !== modeToken || !editing || activeFormat !== 'xlsx') return;
      if ((office?.activeSheetIndex?.() ?? sheetIndex) !== sheetIndex || current.sheet.index !== sheetIndex) return;
      if (current.revision !== model.revision) {
        conflict = true;
        reportDraft();
        return;
      }
      sheetCache.set(cacheKey, current.sheet);
      mountSheet(current.sheet);
      reportDraft();
    } catch (error) {
      if (token === modeToken) report('editError', error.message);
    } finally {
      if (token === modeToken) {
        busy = false;
        sync();
      }
    }
  }

  async function save() {
    if (activeFormat === 'xlsx' && officeSession?.sheetIndex != null) {
      const activeIdx = office?.activeSheetIndex?.();
      if (activeIdx !== undefined && activeIdx !== officeSession.sheetIndex) return;
    }
    if (officeSession?.commitActive && !officeSession.commitActive()) return;
    const draft = store.read();
    if (!editing || !draft || busy || conflict) return;
    let payload;
    if (draft.format === 'text') {
      payload = { text: draft.text };
    } else if (draft.format === 'docx') {
      payload = { segments: Object.entries(draft.edits).map(([index, text]) => ({ index: Number(index), text })) };
    } else if (draft.format === 'xlsx') {
      payload = {
        cells: Object.entries(draft.edits).map(([key, value]) => {
          const sep = key.indexOf(':');
          return { sheet: Number(key.slice(0, sep)), ref: key.slice(sep + 1), value };
        }),
      };
    } else {
      return;
    }
    busy = true;
    saving = true;
    editor.inert = true;
    if (activeFormat !== 'text') stage.inert = true;
    sync();
    try {
      await json(webApiPath('/api/topics/:id/files/edit', { id: topic }), {
        method: 'PUT', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ resource, revision: draft.revision, ...payload }),
      });
      // Another view can have edited the same draft while the save was in flight.
      if (store.read() === draft) store.write(null);
      location.reload();
    } catch (error) {
      conflict = error.cause === 409;
      if (conflict) reportDraft();
      else report('saveError', error.message);
    } finally {
      saving = false;
      busy = false;
      editor.inert = false;
      stage.inert = false;
      sync();
    }
  }

  async function reload() {
    if (busy) return;
    menu.open = false;
    // A standalone viewer holds a draft larger than its session storage in memory.
    if (windowWithDrafts !== window || !store.read() || store.persisted()) {
      location.reload();
      return;
    }
    busy = true;
    mode(false);
    try {
      await refreshReading();
      report('inMemory');
    } catch (error) { report('reloadError', error.message); }
    finally { busy = false; sync(); }
  }

  menu.hidden = false;
  commands.reveal.hidden = !view.reveal;
  $('file-read-mode').onclick = () => { if (saving) return; ++modeToken; busy = false; mode(false); };
  $('file-edit-mode').onclick = edit;
  commands.reload.onclick = reload;
  commands.reveal.onclick = () => {
    menu.open = false;
    return json(webApiPath('/api/topics/:id/reveal', { id: topic }), {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ resource }),
    }).catch((error) => report('revealError', error.message));
  };
  commands.save.onclick = () => { menu.open = false; return save(); };
  statusSave.onclick = () => save();
  launch.onclick = () => {
    launch.disabled = true;
    return json(webApiPath('/api/topics/:id/open', { id: topic }), {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ resource }),
    }).then(() => reportDraft()).catch((error) => {
      if (error.cause === 415) report('launchUnsupported');
      else report('launchError', error.message);
    }).finally(() => { launch.disabled = false; });
  };
  commands.discard.onclick = () => {
    menu.open = false;
    if (saving || !confirm(t('confirmDiscard'))) return;
    ++modeToken;
    busy = false;
    store.write(null);
    conflict = false;
    model = null;
    sheetCache.clear();
    mode(false);
    report();
  };
  document.addEventListener('pointerdown', (event) => { if (!menu.contains(event.target)) menu.open = false; });
  menu.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || !menu.open) return;
    menu.open = false;
    menu.querySelector('summary').focus();
  });
  document.addEventListener('keydown', (event) => {
    if (!editing || !(event.metaKey || event.ctrlKey) || event.altKey || event.key.toLowerCase() !== 's') return;
    event.preventDefault();
    void save();
  });
  window.addEventListener('storage', (event) => {
    if (event.key !== store.key || editing) return;
    reportDraft();
    sync();
  });
  translate(words);
  reportDraft();
  sync();
  return {
    get active() { return editing; },
    translate,
    read() { if (editing && !saving) { ++modeToken; busy = false; return mode(false); } },
    beforeSheetChange() { return officeSession?.commitActive ? officeSession.commitActive() : true; },
    onSheetChanged(index) { return onSheetChanged(index); },
    updateAvailability(archived, current = view) {
      view = current;
      writable = view.capabilities.editable && !archived;
      if (!writable && editing && !saving) { ++modeToken; busy = false; mode(false); }
      sync();
    },
    followInMemory(next) {
      const destination = drafts.forDocument(topic, next);
      if (!destination.read() || destination.persisted()) return false;
      resource = next;
      store = destination;
      reportDraft(false);
      sync();
      return true;
    },
    changed() {
      if (editing) {
        if (!busy) report('updated');
        return;
      }
      void reload();
    },
  };
}
