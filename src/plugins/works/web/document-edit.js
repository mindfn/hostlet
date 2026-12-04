const $ = (id) => document.getElementById(id);

async function json(url, options) {
  const response = await fetch(url, options);
  const data = await response.json();
  if (!response.ok) throw new Error(data.error, { cause: response.status });
  return data;
}

export function documentEdit({ topic, resource, view, words, windowWithDrafts, onMode, refreshReading }) {
  const drafts = documentDraftStore(windowWithDrafts);
  let store = drafts.forDocument(topic, resource);
  const base = '/api/topics/' + encodeURIComponent(topic);
  const endpoint = base + '/files/edit';
  const get = () => json(endpoint + '?' + new URLSearchParams({ resource }), { cache: 'no-store' });
  const status = $('file-status'), menu = $('file-actions'), editor = $('file-editor');
  const commands = { reload: $('file-reload'), reveal: $('file-reveal'), save: $('file-save'), discard: $('file-discard') };
  let editing = false, busy = false, writable = view.capabilities.editable, model, conflict = false;
  let statusKey, statusDetail;
  const t = (key, detail) => detail === undefined ? words[key] : words[key].replace('{0}', () => detail);

  function labelParagraph(line, index) {
    const label = t(line.classList.contains('word-table-text') ? 'tableParagraph' : 'bodyParagraph', index + 1);
    line.querySelectorAll('[contenteditable]').forEach((input) => input.setAttribute('aria-label', label));
  }
  function translate(next) {
    words = next;
    $('document-modes').setAttribute('aria-label', t('mode'));
    $('file-read-mode').textContent = t('read');
    $('file-edit-mode').textContent = t('edit');
    $('file-more').title = t('more');
    $('file-more').setAttribute('aria-label', t('more'));
    const reveal = navigator.platform.startsWith('Mac') ? 'revealMac' : 'revealOther';
    for (const [name, button] of Object.entries(commands)) button.textContent = t(name === 'reveal' ? reveal : name);
    editor.querySelector('textarea')?.setAttribute('aria-label', t('sourceText'));
    const hint = editor.querySelector('.word-edit-hint');
    if (hint) hint.textContent = t('wordHint');
    editor.querySelectorAll('p').forEach(labelParagraph);
    report(statusKey, statusDetail);
  }

  function sync() {
    const draft = store.read();
    $('document-modes').hidden = !writable;
    $('file-read-mode').setAttribute('aria-pressed', String(!editing));
    $('file-edit-mode').setAttribute('aria-pressed', String(editing));
    $('file-edit-mode').disabled = busy;
    commands.save.hidden = !writable || !editing;
    commands.save.disabled = busy || !draft || conflict;
    commands.reload.disabled = busy;
    commands.discard.hidden = !draft;
    commands.discard.disabled = busy;
  }
  function report(key, detail) {
    statusKey = key;
    statusDetail = detail;
    status.textContent = key ? t(key, detail) : '';
    status.hidden = !key;
  }
  function reportDraft(retained) {
    if (conflict) return report('conflict');
    if (!store.read()) return report();
    report((retained ?? store.persisted()) ? 'unsaved' : 'inMemory');
  }
  function mode(on) {
    editing = on;
    editor.hidden = !on;
    $('stage').hidden = on;
    $('document-tools').hidden = on;
    onMode();
    sync();
  }
  function keep() {
    const pending = model.format === 'text' ? model.text !== model.original :
      model.paragraphs.some((p) => p.runs.some((run) => run.text !== run.original));
    const retained = store.write(pending ? structuredClone(model) : null);
    reportDraft(retained);
    sync();
  }
  function draw() {
    editor.replaceChildren();
    if (model.format === 'text') {
      const input = document.createElement('textarea');
      input.setAttribute('aria-label', t('sourceText'));
      input.spellcheck = false;
      input.value = model.text;
      input.addEventListener('input', () => { model.text = input.value; keep(); });
      editor.append(input);
      input.focus();
      return;
    }
    const hint = document.createElement('div');
    hint.className = 'word-edit-hint';
    hint.textContent = t('wordHint');
    editor.append(hint);
    for (const [index, paragraph] of model.paragraphs.entries()) {
      const line = document.createElement('p');
      line.className = paragraph.table ? 'word-table-text' : 'word-text';
      for (const run of paragraph.runs) {
        const input = document.createElement('span');
        input.contentEditable = 'plaintext-only';
        input.setAttribute('role', 'textbox');
        input.textContent = run.text;
        input.addEventListener('beforeinput', (event) => {
          if (event.inputType === 'insertParagraph' || event.inputType === 'insertLineBreak') event.preventDefault();
        });
        input.addEventListener('input', () => {
          run.text = input.innerText.replace(/[\r\n\t]/g, ' ');
          keep();
        });
        line.append(input);
      }
      editor.append(line);
      labelParagraph(line, index);
    }
    editor.querySelector('[contenteditable]')?.focus();
  }
  async function edit() {
    if (!writable || busy || editing) return;
    busy = true;
    sync();
    try {
      const current = await get(), saved = store.read();
      conflict = !!saved && saved.revision !== current.revision;
      if (saved) model = structuredClone(saved);
      else if (current.format === 'text') {
        const text = current.text.replace(/\r\n?/g, '\n');
        model = { ...current, original: text, text };
      } else {
        model = current;
        for (const paragraph of model.paragraphs) for (const run of paragraph.runs) run.original = run.text;
      }
      if (!writable) return;
      mode(true);
      draw();
      reportDraft();
    } catch (error) { report('editError', error.message); }
    finally { busy = false; sync(); }
  }
  async function save() {
    const draft = store.read();
    if (!editing || !draft || busy || conflict) return;
    const changes = draft.format === 'text' ? { text: draft.text } : { runs: draft.paragraphs.flatMap((paragraph) =>
      paragraph.runs.filter((run) => run.text !== run.original).map(({ index, text }) => ({ index, text }))) };
    busy = true;
    editor.inert = true;
    sync();
    try {
      await json(endpoint, {
        method: 'PUT', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ resource, revision: draft.revision, ...changes }),
      });
      // Another view can have edited the same draft while the save was in flight.
      if (store.read() === draft) store.write(null);
      location.reload();
    } catch (error) {
      conflict = error.cause === 409;
      if (conflict) reportDraft();
      else report('saveError', error.message);
    } finally {
      busy = false;
      editor.inert = false;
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
  $('file-read-mode').onclick = () => mode(false);
  $('file-edit-mode').onclick = edit;
  commands.reload.onclick = reload;
  commands.reveal.onclick = () => {
    menu.open = false;
    return json(base + '/reveal', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ resource }),
    }).catch((error) => report('revealError', error.message));
  };
  commands.save.onclick = () => { menu.open = false; return save(); };
  commands.discard.onclick = () => {
    menu.open = false;
    if (!confirm(t('confirmDiscard'))) return;
    store.write(null);
    conflict = false;
    mode(false);
    report();
  };
  document.addEventListener('pointerdown', (event) => { if (!menu.contains(event.target)) menu.open = false; });
  menu.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || !menu.open) return;
    menu.open = false;
    menu.querySelector('summary').focus();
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
    read() { if (editing) mode(false); },
    updateAvailability(archived, current = view) {
      view = current;
      writable = view.capabilities.editable && !archived;
      if (!writable && editing) mode(false);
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
