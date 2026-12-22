// A top-layer window for DOM-rendered views, including standalone viewers. In the console it takes its place in the
// engine's one top-layer order (ENGINE_PARTS.topWindow): popups opened after it go above it, and Escape closes whichever
// opened last. A standalone viewer has no engine and keeps its own stack.
const stack = [];
const engine = typeof ENGINE_PARTS !== 'undefined' ? ENGINE_PARTS.topWindow : undefined;
const pad = 8;
const clamp = (value, min, max) => Math.min(Math.max(value, min), Math.max(min, max));

export function floatingWindow(frame, heading, { signal, dismiss }) {
  frame.setAttribute('popover', 'manual');
  frame.setAttribute('role', 'dialog');
  frame.tabIndex = -1;
  frame.classList.add('floating-window');
  heading.classList.add('floating-window-handle');
  const corners = ['nw', 'ne', 'sw', 'se'].map((corner) => {
    const grip = document.createElement('span');
    grip.className = 'floating-window-grip';
    grip.dataset.corner = corner;
    grip.setAttribute('aria-hidden', 'true');
    frame.append(grip);
    return grip;
  });
  const viewport = () => ({ width: document.documentElement.clientWidth, height: document.documentElement.clientHeight });
  const rect = () => frame.getBoundingClientRect();
  const restoreWidth = frame.style.width;
  let drag, adjusted = false, leave;

  function position(left, top, width = rect().width, height = rect().height) {
    const view = viewport();
    frame.style.left = clamp(left, pad, view.width - width - pad) + 'px';
    frame.style.top = clamp(top, pad, view.height - height - pad) + 'px';
  }
  function place(anchor, align) {
    if (adjusted || !frame.matches(':popover-open')) return;
    const { width, height } = rect(), view = viewport();
    const below = anchor.bottom + 6;
    const top = below + height <= view.height - pad || view.height - below > anchor.top
      ? below : anchor.top - height - 6;
    position(align === 'start' ? anchor.left : anchor.right - width, top, width, height);
  }
  function hide() {
    const at = stack.indexOf(frame);
    if (at >= 0) stack.splice(at, 1);
    if (frame.matches(':popover-open')) frame.hidePopover();
    leave?.();
    leave = undefined;
    drag = undefined;
  }
  function show(anchor, align) {
    if (!frame.matches(':popover-open')) {
      adjusted = false;
      frame.style.width = restoreWidth;
      frame.style.height = '';
      frame.style.maxHeight = '';
      frame.showPopover();
      if (engine) leave = engine.open(frame, dismiss);
      else stack.push(frame);
    }
    if (anchor) place(anchor, align);
    else if (!adjusted) {
      const view = viewport(), { width, height } = rect();
      position((view.width - width) / 2, (view.height - height) / 3, width, height);
    }
  }
  for (const target of [heading, ...corners]) target.addEventListener('pointerdown', (event) => {
    if (event.button !== 0 || event.target.closest('button, a, input, select, textarea')) return;
    drag = { id: event.pointerId, x: event.clientX, y: event.clientY, box: rect(), corner: target.dataset.corner };
    target.setPointerCapture(event.pointerId);
    event.preventDefault();
  }, { signal });
  frame.addEventListener('pointermove', (event) => {
    if (drag?.id !== event.pointerId) return;
    const { box, corner, x, y } = drag, dx = event.clientX - x, dy = event.clientY - y;
    if (!adjusted && !dx && !dy) return;
    adjusted = true;
    if (!corner) {
      position(box.left + dx, box.top + dy, box.width, box.height);
      return;
    }
    const view = viewport(), west = corner.endsWith('w'), north = corner.startsWith('n');
    const minWidth = Math.min(224, box.width), minHeight = Math.min(112, box.height);
    const left = west ? clamp(box.left + dx, pad, box.right - minWidth) : box.left;
    const top = north ? clamp(box.top + dy, pad, box.bottom - minHeight) : box.top;
    const right = west ? box.right : clamp(box.right + dx, box.left + minWidth, view.width - pad);
    const bottom = north ? box.bottom : clamp(box.bottom + dy, box.top + minHeight, view.height - pad);
    frame.style.width = right - left + 'px';
    frame.style.height = bottom - top + 'px';
    frame.style.maxHeight = 'calc(100dvh - 16px)';
    position(left, top, right - left, bottom - top);
  }, { signal });
  frame.addEventListener('lostpointercapture', () => { drag = undefined; }, { signal });
  if (!engine) document.addEventListener('keydown', (event) => {
    if (stack.at(-1) !== frame || event.key !== 'Escape' || event.isComposing) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    dismiss();
  }, { signal, capture: true });
  window.addEventListener('resize', () => {
    if (frame.matches(':popover-open') && adjusted) {
      const box = rect();
      position(box.left, box.top, box.width, box.height);
    }
  }, { signal });
  signal.addEventListener('abort', hide, { once: true });
  return { show, hide, place, get adjusted() { return adjusted; } };
}
