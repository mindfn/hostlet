import { readingPoint, readingRange } from './anchors.js';

const storageKey = ({ resource, mode }) => 'pdl:reading-document:' + JSON.stringify([resource, mode ?? '']);

function read(key) {
  try { return JSON.parse(localStorage.getItem(key)); } catch { return null; }
}

function write(key, at) {
  try { localStorage.setItem(key, JSON.stringify(at)); } catch { /* Storage may be disabled. */ }
}

function visiblePoint(root, viewport) {
  const content = root.getBoundingClientRect();
  const x = (Math.max(content.left, viewport.left) + Math.min(content.right, viewport.right)) / 2;
  const y = Math.max(content.top, viewport.top) + 1;
  const caret = document.caretPositionFromPoint?.(x, y);
  if (caret) {
    const point = readingPoint(root, caret.offsetNode, caret.offset);
    if (point && point.top < viewport.bottom) return point;
  }
  // A separator or a paragraph margin can occupy the top of the viewport.
  for (const block of root.children) {
    const rect = block.getBoundingClientRect();
    if (rect.bottom <= viewport.top || rect.top >= viewport.bottom) continue;
    const text = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
    let node = text.nextNode();
    while (node && !node.textContent.trim()) node = text.nextNode();
    const point = readingPoint(root, node, 0);
    if (point && point.top >= viewport.top && point.top < viewport.bottom) return point;
  }
}

export function keepReadingPosition(scroll, source, resume) {
  const initial = source();
  const saved = resume && read(storageKey(initial));
  if (Number.isFinite(saved?.top)) {
    const range = readingRange(initial.root, saved.point), rect = range?.getBoundingClientRect();
    scroll.scrollTop = rect?.height && Number.isFinite(saved.off)
      ? rect.top - scroll.getBoundingClientRect().top + scroll.scrollTop - saved.off : saved.top;
  }

  let lastTop = scroll.scrollTop, pending, timer;
  const save = (capture = true) => {
    clearTimeout(timer);
    if (!pending) return;
    const { key, top } = pending;
    pending = undefined;
    const at = { top };
    const current = source();
    if (capture && top > 0 && scroll.clientHeight && storageKey(current) === key) {
      const viewport = scroll.getBoundingClientRect();
      const point = visiblePoint(current.root, viewport);
      if (point) {
        const { top: line, ...anchor } = point;
        at.point = anchor;
        at.off = line - viewport.top;
      }
    }
    write(key, at);
  };
  const take = () => {
    const top = scroll.scrollTop;
    if (top === lastTop || !scroll.clientHeight) return;
    lastTop = top;
    pending = { key: storageKey(source()), top };
    clearTimeout(timer);
    timer = setTimeout(save, 120);
  };
  scroll.addEventListener('scroll', take, { passive: true });
  scroll.addEventListener('scrollend', () => save());
  // Detaching an iframe can reflow it before pagehide. Flush the last scroll without measuring again.
  window.addEventListener('pagehide', () => save(false));
}
