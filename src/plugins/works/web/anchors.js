// Offsets count text in the rendered view (within one PDF page), independently of its DOM node layout.
function signature(text) {
  let hash = 2166136261;
  for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 16777619);
  return text.length + '-' + (hash >>> 0).toString(36);
}

function textOffset(root, node, offset) {
  const prefix = document.createRange();
  prefix.selectNodeContents(root);
  prefix.setEnd(node, offset);
  return prefix.toString().length;
}

export function captureRange(root, range) {
  if (!root?.contains(range.startContainer) || !root.contains(range.endContainer)) return;
  const start = textOffset(root, range.startContainer, range.startOffset);
  const selected = range.toString(), exact = selected.slice(0, 500);
  return {
    start, end: start + selected.length, exact, signature: signature(root.textContent),
    ...(root.textContent.indexOf(exact) !== root.textContent.lastIndexOf(exact) ? { repeated: true } : {}),
    ...(selected.length > exact.length ? { selectedSignature: signature(selected) } : {}),
  };
}

function rangeAt(root, start, end) {
  const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const range = document.createRange();
  let offset = 0, started = false, node;
  while ((node = walk.nextNode())) {
    const next = offset + node.length;
    if (!started && start < next) {
      range.setStart(node, start - offset);
      started = true;
    }
    if (started && end <= next) {
      range.setEnd(node, end - offset);
      return range;
    }
    offset = next;
  }
  return null;
}

// A reading position keeps a point in the rendered text without saving the text itself.
export function readingPoint(root, node, offset) {
  if (node?.nodeType !== Node.TEXT_NODE || !root.contains(node)) return;
  const range = document.createRange();
  range.setStart(node, offset);
  const rect = range.getBoundingClientRect();
  if (rect.height) return { position: textOffset(root, node, offset), signature: signature(root.textContent), top: rect.top };
}

export function readingRange(root, point) {
  if (!Number.isInteger(point?.position) || point.position < 0 || point.signature !== signature(root.textContent)) return null;
  return rangeAt(root, point.position, point.position);
}

export function rangeFor(root, locator) {
  if (!root) return null;
  const text = root.textContent, saved = locator.range;
  const exact = typeof saved?.exact === 'string' && saved.exact ? saved.exact : locator.text;
  if (typeof exact !== 'string' || !exact) return null;
  const validRange = Number.isInteger(saved?.start) && Number.isInteger(saved.end) && saved.start >= 0 &&
    saved.end >= saved.start + exact.length;
  const size = validRange ? saved.end - saved.start : exact.length;
  const fingerprint = saved?.signature || (saved?.fingerprint && text.length + '-' + saved.fingerprint);
  if (validRange && saved.end <= text.length && fingerprint === signature(text) && text.startsWith(exact, saved.start)) {
    return rangeAt(root, saved.start, saved.end);
  }
  const context = textAnchorContext(locator);
  if (context) {
    const offsets = textAnchorOffsets(text, locator.text, context);
    return offsets ? rangeAt(root, ...offsets) : null;
  }
  if (saved?.repeated) return null;
  let found = -1;
  for (let start = text.indexOf(exact); start >= 0; start = text.indexOf(exact, start + 1)) {
    if (size > exact.length && (start + size > text.length || saved.selectedSignature !== signature(text.slice(start, start + size)))) continue;
    if (found >= 0) return null;
    found = start;
  }
  return found >= 0 ? rangeAt(root, found, found + size) : null;
}

export function locatorFromParam(value) {
  if (!value) return null;
  try {
    const locator = JSON.parse(value);
    return locator && typeof locator === 'object' && !Array.isArray(locator) ? locator : null;
  } catch {
    return null;
  }
}
