// Pure-JS SHA-256 fallback for non-secure HTTP LAN contexts where crypto.subtle is unavailable.
const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function sha256Fallback(bytes) {
  const len = bytes.length;
  const total = Math.ceil((len + 9) / 64) * 64;
  const padded = new Uint8Array(total);
  padded.set(bytes);
  padded[len] = 0x80;
  const view = new DataView(padded.buffer);
  const bitLen = len * 8;
  view.setUint32(total - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(total - 4, bitLen >>> 0, false);

  let h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a;
  let h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19;
  const w = new Uint32Array(64);
  for (let off = 0; off < total; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(off + i * 4, false);
    for (let i = 16; i < 64; i++) {
      const s0 = ((w[i - 15] >>> 7) | (w[i - 15] << 25)) ^ ((w[i - 15] >>> 18) | (w[i - 15] << 14)) ^ (w[i - 15] >>> 3);
      const s1 = ((w[i - 2] >>> 17) | (w[i - 2] << 15)) ^ ((w[i - 2] >>> 19) | (w[i - 2] << 13)) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const t1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + t1) >>> 0; d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0;
  }
  return [h0, h1, h2, h3, h4, h5, h6, h7].map((n) => n.toString(16).padStart(8, '0')).join('');
}

export async function sha256Hex(buffer) {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  if (globalThis.crypto?.subtle?.digest) {
    const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
    return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
  }
  return sha256Fallback(bytes);
}

// ---------- DOCX in-place editing ----------

function uniquePrefix(xml) {
  for (let attempt = 0; attempt < 8; attempt++) {
    const token = '__hl_s_' + Math.random().toString(36).slice(2, 10) + '_';
    if (!xml.includes(token)) return token;
  }
  return '__hl_s_' + Date.now().toString(36) + '_';
}

function nextBookmarkId(xml) {
  let max = 900000;
  for (const m of xml.matchAll(/bookmarkStart\b[^>]*\bid=["'](\d+)["']/g)) {
    const n = Number(m[1]);
    if (n >= max) max = n + 1;
  }
  return max;
}

export async function buildEditableDocxBuffer(origBuffer, model, JSZipCtor = globalThis.JSZip) {
  const zip = await JSZipCtor.loadAsync(origBuffer);
  const entry = zip.file(model.part);
  if (!entry) throw new Error('missing Word main part');
  const xml = await entry.async('string');
  const markerPrefix = uniquePrefix(xml);
  let bmId = nextBookmarkId(xml);
  const edits = [];

  for (let i = 0; i < model.marks.length; i++) {
    const mark = model.marks[i];
    if (mark.kind === 'split-part') continue;
    const pfx = mark.prefix ?? 'w:';
    const bm = (idx) => `<${pfx}bookmarkStart ${pfx}id="${bmId++}" ${pfx}name="${markerPrefix}${idx}"/>`;

    if (mark.kind === 'empty-p') {
      const rpr = mark.rpr ? xml.slice(mark.rpr[0], mark.rpr[1]) : '';
      const run = bm(i) + `<${pfx}r>${rpr}<${pfx}t/></${pfx}r>`;
      if (mark.empty) {
        const tag = xml.slice(mark.start, mark.end);
        const q = /^<([^\s/>]+)/.exec(tag)[1];
        edits.push([mark.start, mark.end, tag.replace(/\s*\/>$/, '>') + run + '</' + q + '>']);
      } else {
        edits.push([mark.end, mark.end, run]);
      }
    } else if (mark.kind === 'split') {
      const rpr = mark.rpr ? xml.slice(mark.rpr[0], mark.rpr[1]) : '';
      let replacement = '';
      for (const piece of mark.items) {
        if (piece.kind === 'br') {
          replacement += `<${pfx}r>${xml.slice(piece.start, piece.end)}</${pfx}r>`;
        } else {
          replacement += bm(piece.index) + `<${pfx}r>${rpr}${xml.slice(piece.start, piece.end)}</${pfx}r>`;
        }
      }
      edits.push([mark.rStart, mark.rEnd, replacement]);
    } else {
      edits.push([mark.rStart, mark.rStart, bm(i)]);
      if (mark.drops) {
        for (let j = 0; j < mark.drops.length; j += 2) edits.push([mark.drops[j], mark.drops[j + 1], '']);
      }
    }
  }

  edits.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let out = '', cursor = 0;
  for (const [start, end, insert] of edits) {
    if (start < cursor) throw new Error('overlapping preview splice');
    out += xml.slice(cursor, start) + insert;
    cursor = end;
  }
  zip.file(model.part, out + xml.slice(cursor), { createFolders: false });
  const buffer = await zip.generateAsync({ type: 'arraybuffer', compression: 'STORE' });
  return { buffer, markerPrefix };
}

export function bindEditableDocxDom(stage, model, markerPrefix, edits, { onChange }) {
  const candidates = [];
  const failedParagraphs = new Set();
  const markersToRemove = [];

  for (const seg of model.segments) {
    const mark = model.marks[seg.index];
    const id = markerPrefix + seg.index;
    const found = stage.querySelectorAll(`[id="${CSS.escape(id)}"]`);
    if (found.length !== 1) {
      for (const m of found) {
        const p = m.closest('p');
        if (p) failedParagraphs.add(p);
        markersToRemove.push(m);
      }
      continue;
    }
    const marker = found[0];
    markersToRemove.push(marker);
    const parent = marker.parentElement;
    const target = marker.nextElementSibling;
    const expectedText = mark.kind === 'empty-p' ? '' : mark.firstText;
    if (!parent || parent.tagName !== 'P' || !target || target.tagName !== 'SPAN' ||
        target.parentElement !== parent || target.textContent !== expectedText) {
      if (parent?.tagName === 'P') failedParagraphs.add(parent);
      continue;
    }
    candidates.push({ seg, parent, target });
  }

  for (const marker of markersToRemove) marker.remove();

  const boundElements = [];
  const cleanups = [];
  const editableByParagraph = new Map();

  for (const { seg, parent, target } of candidates) {
    if (failedParagraphs.has(parent)) {
      const el = (target.childElementCount === 1 &&
        (target.firstElementChild.tagName === 'SUP' || target.firstElementChild.tagName === 'SUB'))
        ? target.firstElementChild : target;
      el.textContent = seg.text;
      continue;
    }
    const el = (target.childElementCount === 1 &&
      (target.firstElementChild.tagName === 'SUP' || target.firstElementChild.tagName === 'SUB'))
      ? target.firstElementChild : target;

    const currentText = Object.hasOwn(edits, seg.index) ? edits[seg.index] : seg.text;
    el.textContent = currentText;
    el.contentEditable = 'plaintext-only';
    el.setAttribute('role', 'textbox');
    el.dataset.segIndex = String(seg.index);
    el.classList.add('hl-docx-seg');
    el.classList.toggle('hl-docx-dirty', currentText !== seg.text);

    let composing = false;
    const syncText = () => {
      const next = el.textContent.replace(/[\r\n\t]+/g, ' ');
      if (next === seg.text) delete edits[seg.index];
      else edits[seg.index] = next;
      el.classList.toggle('hl-docx-dirty', next !== seg.text);
      onChange();
    };
    const onBeforeInput = (event) => {
      if (event.inputType === 'insertParagraph' || event.inputType === 'insertLineBreak') {
        event.preventDefault();
      }
    };
    const onPaste = (event) => {
      const plain = event.clipboardData?.getData('text/plain');
      if (plain === undefined) return;
      event.preventDefault();
      const sanitized = plain.replace(/[\r\n\t]+/g, ' ');
      if (typeof document.execCommand === 'function') {
        document.execCommand('insertText', false, sanitized);
      } else {
        const sel = getSelection();
        if (sel?.rangeCount) {
          const range = sel.getRangeAt(0);
          range.deleteContents();
          const node = document.createTextNode(sanitized);
          range.insertNode(node);
          range.setStartAfter(node);
          range.collapse(true);
          sel.removeAllRanges();
          sel.addRange(range);
          syncText();
        }
      }
    };
    const onCompStart = () => { composing = true; };
    const onCompEnd = () => { composing = false; syncText(); };
    const onInput = () => { if (!composing) syncText(); };

    el.addEventListener('beforeinput', onBeforeInput);
    el.addEventListener('paste', onPaste);
    el.addEventListener('compositionstart', onCompStart);
    el.addEventListener('compositionend', onCompEnd);
    el.addEventListener('input', onInput);

    cleanups.push(() => {
      el.removeEventListener('beforeinput', onBeforeInput);
      el.removeEventListener('paste', onPaste);
      el.removeEventListener('compositionstart', onCompStart);
      el.removeEventListener('compositionend', onCompEnd);
      el.removeEventListener('input', onInput);
      el.removeAttribute('contenteditable');
      el.removeAttribute('role');
      delete el.dataset.segIndex;
      el.classList.remove('hl-docx-seg', 'hl-docx-dirty');
    });
    boundElements.push(el);
    const list = editableByParagraph.get(parent) ?? [];
    list.push(el);
    editableByParagraph.set(parent, list);
  }

  // Clicking an empty paragraph with one editable empty span focuses it cleanly; suppress link jumps while editing.
  const onStageClick = (event) => {
    const link = event.target.closest?.('a');
    if (link && stage.contains(link)) {
      event.preventDefault();
      return;
    }
    if (event.target.closest?.('.hl-docx-seg')) return;
    const p = event.target.closest?.('p');
    const spans = p && editableByParagraph.get(p);
    if (spans?.length === 1 && !spans[0].textContent) spans[0].focus();
  };
  stage.addEventListener('click', onStageClick);
  stage.classList.add('docx-editing');

  return {
    bound: boundElements.length,
    total: model.segments.length,
    dispose() {
      stage.removeEventListener('click', onStageClick);
      stage.classList.remove('docx-editing');
      for (const fn of cleanups) fn();
    },
  };
}

// ---------- XLSX in-place editing ----------

const LOCK_WORD_KEY = {
  formula: 'lockFormula',
  merged: 'lockMerged',
  date: 'lockDate',
  richText: 'lockRichText',
  error: 'lockError',
  complex: 'lockComplex',
  protected: 'lockProtected',
};

function parseRef(ref) {
  const m = /^([A-Z]{1,3})([1-9]\d{0,6})$/.exec(ref);
  if (!m) return null;
  let col = 0;
  for (let i = 0; i < m[1].length; i++) col = col * 26 + (m[1].charCodeAt(i) - 64);
  return { row: Number(m[2]), col };
}

function parseRangeList(refs) {
  const ranges = [];
  for (const text of refs ?? []) {
    const parts = text.split(':');
    const a = parseRef(parts[0]);
    const b = parts[1] ? parseRef(parts[1]) : a;
    if (a && b) {
      ranges.push({ r1: Math.min(a.row, b.row), c1: Math.min(a.col, b.col), r2: Math.max(a.row, b.row), c2: Math.max(a.col, b.col) });
    }
  }
  return ranges;
}

function inRanges(ranges, row, col) {
  for (const r of ranges) {
    if (row >= r.r1 && row <= r.r2 && col >= r.c1 && col <= r.c2) return true;
  }
  return false;
}

export function formatSheetValue(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'boolean') return value ? 'TRUE' : 'FALSE';
  return String(value);
}

// Smallest positive normalized IEEE-754 binary64 (matches Excel's normalized minimum).
// Smaller non-zero decimals underflow to 0 or lose precision as subnormals, so keep them as exact text.
const MIN_NORMAL_NUMBER = 2.2250738585072014e-308;

/**
 * Infer XLSX value type from edited text:
 * - Reject '='-prefixed formula strings (interactive convention).
 * - Empty string -> null (clear cell).
 * - Existing text cells and '@' text-formatted cells keep string type.
 * - Existing boolean cells accept TRUE/FALSE as boolean.
 * - Strict finite decimal numbers (no leading zeros, <= 15 significant digits, no subnormal/zero underflow) become number.
 */
export function parseXlsxInputValue(raw, { origValue, textFormat }) {
  if (raw.startsWith('=')) return { error: 'formula' };
  if (raw === '') return { value: null };
  if (typeof origValue === 'string' || textFormat) return { value: raw };
  const trimmed = raw.trim();
  if (typeof origValue === 'boolean' && /^(?:true|false)$/i.test(trimmed)) {
    return { value: trimmed.toLowerCase() === 'true' };
  }
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(trimmed)) {
    const sig = trimmed.replace(/^-/, '').replace('.', '').replace(/^0+/, '');
    if (sig.length === 0) return { value: 0 };
    const num = Number(trimmed);
    if (sig.length <= 15 && Number.isFinite(num) && Math.abs(num) >= MIN_NORMAL_NUMBER) return { value: num };
  }
  return { value: raw };
}

export function mountEditableSheet(stage, sheetModel, edits, { t, onChange, onFormulaBlocked, onSaveShortcut }) {
  const table = stage.querySelector('table.sheet');
  if (!table || (table.dataset.sheetIndex !== undefined && Number(table.dataset.sheetIndex) !== sheetModel.index)) {
    return { sheetIndex: null, commitActive: () => true, translate: () => {}, dispose: () => {} };
  }
  const sheetIndex = sheetModel.index;
  const mergeRanges = parseRangeList(sheetModel.merges);
  const formulaRanges = parseRangeList(sheetModel.formulaRanges);
  const textFormatSet = new Set(sheetModel.textFormatRefs ?? []);
  const rawValues = sheetModel.rawValues ?? {};
  const lockedMap = sheetModel.locked ?? {};
  const editKey = (ref) => `${sheetIndex}:${ref}`;

  const cellMap = new Map(); // "row:col" -> td
  const cells = table.querySelectorAll('tbody td[data-ref]');
  let active = null; // { td, input, ref, prevDisplay, prevIsNum }

  function applyLockTitle(td) {
    const reason = td.dataset.lock;
    if (reason && LOCK_WORD_KEY[reason]) td.title = t(LOCK_WORD_KEY[reason]);
  }

  function renderCell(td, ref) {
    const key = editKey(ref);
    const hasDraft = Object.hasOwn(edits, key);
    const val = hasDraft ? edits[key] : (Object.hasOwn(rawValues, ref) ? rawValues[ref] : null);
    td.textContent = formatSheetValue(val);
    td.classList.toggle('number', typeof val === 'number');
    td.classList.toggle('cell-dirty', hasDraft);
  }

  for (const td of cells) {
    const ref = td.dataset.ref;
    const row = Number(td.dataset.row);
    const col = Number(td.dataset.col);
    cellMap.set(`${row}:${col}`, td);

    let lock = null;
    if (sheetModel.protected) lock = 'protected';
    else if (inRanges(mergeRanges, row, col)) lock = 'merged';
    else if (inRanges(formulaRanges, row, col)) lock = 'formula';
    else if (lockedMap[ref]) lock = lockedMap[ref];

    if (lock) {
      td.dataset.lock = lock;
      td.setAttribute('aria-readonly', 'true');
      applyLockTitle(td);
    } else {
      td.dataset.editable = '1';
      td.tabIndex = 0;
      renderCell(td, ref);
    }
  }

  function moveFocus(fromTd, dRow, dCol) {
    let row = Number(fromTd.dataset.row) + dRow;
    let col = Number(fromTd.dataset.col) + dCol;
    while (row >= 1 && col >= 1) {
      const next = cellMap.get(`${row}:${col}`);
      if (!next) return;
      if (next.dataset.editable === '1') { next.focus(); return; }
      row += dRow;
      col += dCol;
    }
  }

  function commitValue(td, ref, nextVal) {
    if (!table.isConnected || (table.dataset.sheetIndex !== undefined && Number(table.dataset.sheetIndex) !== sheetIndex)) return;
    const orig = Object.hasOwn(rawValues, ref) ? rawValues[ref] : null;
    const key = editKey(ref);
    if (nextVal === orig && (nextVal === null || typeof nextVal === typeof orig)) {
      delete edits[key];
    } else {
      edits[key] = nextVal;
    }
    renderCell(td, ref);
    onChange();
  }

  function closeActive(commit, move) {
    if (!active) return true;
    const { td, input, ref } = active;
    if (commit) {
      const orig = Object.hasOwn(rawValues, ref) ? rawValues[ref] : null;
      const parsed = parseXlsxInputValue(input.value, { origValue: orig, textFormat: textFormatSet.has(ref) });
      if (parsed.error === 'formula') {
        onFormulaBlocked();
        input.focus();
        return false;
      }
      active = null;
      td.classList.remove('cell-active');
      commitValue(td, ref, parsed.value);
    } else {
      active = null;
      td.classList.remove('cell-active');
      renderCell(td, ref);
    }
    if (move) moveFocus(td, move[0], move[1]);
    else td.focus();
    return true;
  }

  function openCell(td) {
    if (td.dataset.editable !== '1') return;
    if (active?.td === td) return;
    if (active && !closeActive(true)) return;

    const ref = td.dataset.ref;
    const key = editKey(ref);
    const currentVal = Object.hasOwn(edits, key) ? edits[key] : (Object.hasOwn(rawValues, ref) ? rawValues[ref] : null);
    const text = formatSheetValue(currentVal);

    const input = document.createElement('textarea');
    input.className = 'cell-input';
    input.rows = Math.max(1, text.split('\n').length);
    input.value = text;
    input.setAttribute('aria-label', ref);
    td.classList.add('cell-active');
    td.replaceChildren(input);
    active = { td, input, ref };
    input.focus();
    input.select();

    input.addEventListener('keydown', (event) => {
      if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === 's') {
        event.preventDefault();
        if (closeActive(true)) onSaveShortcut();
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        closeActive(false);
        return;
      }
      if (event.key === 'Enter' && !event.altKey && !event.isComposing) {
        event.preventDefault();
        closeActive(true, [event.shiftKey ? -1 : 1, 0]);
        return;
      }
      if (event.key === 'Tab') {
        event.preventDefault();
        closeActive(true, [0, event.shiftKey ? -1 : 1]);
      }
    });
    input.addEventListener('blur', () => {
      if (active?.input === input) closeActive(true);
    });
  }

  const onDblClick = (event) => {
    const td = event.target.closest?.('td[data-editable="1"]');
    if (td && table.contains(td)) openCell(td);
  };
  const onKeyDown = (event) => {
    if (active) return;
    const td = event.target.closest?.('td[data-editable="1"]');
    if (!td || !table.contains(td)) return;
    if (event.key === 'Enter' || event.key === 'F2') {
      event.preventDefault();
      openCell(td);
    } else if (event.key === 'Backspace' || event.key === 'Delete') {
      event.preventDefault();
      commitValue(td, td.dataset.ref, null);
    } else if (event.key === 'ArrowDown') { event.preventDefault(); moveFocus(td, 1, 0); }
    else if (event.key === 'ArrowUp') { event.preventDefault(); moveFocus(td, -1, 0); }
    else if (event.key === 'ArrowRight') { event.preventDefault(); moveFocus(td, 0, 1); }
    else if (event.key === 'ArrowLeft') { event.preventDefault(); moveFocus(td, 0, -1); }
  };

  table.classList.add('sheet-editing');
  table.addEventListener('dblclick', onDblClick);
  table.addEventListener('keydown', onKeyDown);

  return {
    sheetIndex,
    commitActive: () => closeActive(true),
    translate() {
      for (const td of cells) applyLockTitle(td);
    },
    dispose() {
      if (active) {
        const { td, ref } = active;
        active = null;
        td.classList.remove('cell-active');
        renderCell(td, ref);
      }
      table.classList.remove('sheet-editing');
      table.removeEventListener('dblclick', onDblClick);
      table.removeEventListener('keydown', onKeyDown);
      for (const td of cells) {
        delete td.dataset.lock;
        delete td.dataset.editable;
        td.removeAttribute('aria-readonly');
        td.removeAttribute('tabindex');
        td.removeAttribute('title');
        td.classList.remove('cell-dirty', 'cell-active');
      }
    },
  };
}
