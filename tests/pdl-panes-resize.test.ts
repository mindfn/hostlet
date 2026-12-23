import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { createContext, Script } from 'node:vm';

const scripts = [
  'engine/i18n', 'engine/core', 'engine/proj', 'engine/frame', 'engine/units',
  'engine/pdl-view', 'engine/pdl', 'engine/tree', 'library/registry',
  'library/icons', 'library/buttons', 'library/feedback', 'library/page',
  'library/identity', 'library/shell', 'library/rows', 'library/blocks',
].map((path) => new Script(readFileSync(new URL('../console/pdl/' + path + '.js', import.meta.url), 'utf8'), { filename: path + '.js' }));

const theme = JSON.parse(readFileSync(new URL('../console/theme/theme.json', import.meta.url), 'utf8'));

function createPanesHarness() {
  const storage = new Map<string, string>();
  const docListeners = new Map<string, Array<(e: any) => void>>();
  const winListeners = new Map<string, Array<(e: any) => void>>();
  const bodyClasses = new Set<string>();
  const selectors = new Map<string, any>();

  const context = createContext({
    console: { error() {}, log() {} },
    setTimeout,
    clearTimeout,
    requestAnimationFrame: (fn: () => void) => { fn(); return 1; },
    localStorage: {
      getItem: (k: string) => storage.has(k) ? storage.get(k)! : null,
      setItem: (k: string, v: string) => { storage.set(k, String(v)); },
      removeItem: (k: string) => { storage.delete(k); },
    },
    CSS: { escape: (s: string) => String(s).replace(/["\\]/g, '\\$&') },
    getComputedStyle: () => ({
      columnGap: '24px',
      getPropertyValue: (prop: string) => prop === '--sp-l' ? '16px' : prop === '--dbl-click' ? '280ms' : '',
    }),
    window: {
      addEventListener(type: string, fn: (e: any) => void) {
        if (!winListeners.has(type)) winListeners.set(type, []);
        winListeners.get(type)!.push(fn);
      },
    },
    MutationObserver: class { observe() {} },
    ResizeObserver: class { observe() {} unobserve() {} },
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    document: {
      documentElement: {},
      body: {
        classList: {
          add: (c: string) => bodyClasses.add(c),
          remove: (c: string) => bodyClasses.delete(c),
          contains: (c: string) => bodyClasses.has(c),
        },
      },
      addEventListener(type: string, fn: (e: any) => void) {
        if (!docListeners.has(type)) docListeners.set(type, []);
        docListeners.get(type)!.push(fn);
      },
      getElementById: () => null,
      querySelector: (sel: string) => selectors.get(sel) ?? null,
      querySelectorAll: () => [],
    },
  });

  for (const script of scripts) script.runInContext(context);
  const run = (source: string) => new Script(source).runInContext(context);
  run(`
    defineI18n('zh', ${JSON.stringify(theme.i18n.zh)});
    defineI18n('en', ${JSON.stringify(theme.i18n.en)});
  `);

  const emitDoc = (type: string, ev: any) => {
    for (const fn of docListeners.get(type) ?? []) fn(ev);
  };
  const emitWin = (type: string, ev: any) => {
    for (const fn of winListeners.get(type) ?? []) fn(ev);
  };

  return { run, storage, bodyClasses, selectors, emitDoc, emitWin };
}

function makeMockPaneTree(tracks: Array<{ min: number; max?: number | null; fill?: boolean }>, prefKey: string, width: number, gap = 24) {
  const handles: any[] = [];
  const el: any = {
    isConnected: true,
    style: { gridTemplateColumns: '' },
    dataset: {
      paneTracks: JSON.stringify(tracks),
      panePref: prefKey,
    },
    classList: {
      stacked: false,
      contains(c: string) { return c === 'vw-panes-stack' && this.stacked; },
    },
    closest(sel: string) { return sel === '[data-pane-tracks]' ? el : null; },
    getBoundingClientRect: () => ({ width }),
    querySelectorAll: (sel: string) => sel.includes('data-resize="pane"') ? handles : [],
  };
  for (let i = 0; i < tracks.length - 1; i++) {
    const attrs = new Map<string, string>();
    const handle: any = {
      isConnected: true,
      parentNode: el,
      focused: 0,
      dataset: {
        resize: 'pane',
        side: 'end',
        resizeKey: prefKey + '|' + i,
        paneIndex: String(i),
      },
      attrs,
      closest(sel: string) {
        if (sel === '[data-resize]') return handle;
        if (sel === '[data-pane-tracks]') return el;
        return null;
      },
      setPointerCapture() {},
      setAttribute(k: string, v: string) { attrs.set(k, String(v)); },
      removeAttribute(k: string) { attrs.delete(k); },
      hasAttribute(k: string) { return attrs.has(k); },
      getAttribute(k: string) { return attrs.get(k) ?? null; },
      focus() { handle.focused++; },
    };
    handles.push(handle);
  }
  return { el, handles, room: { width, gap } };
}

test('panes renders resize handles only in side-by-side multi-pane mode with gap midpoint positioning', () => {
  const { run } = createPanesHarness();
  const two = run(`PDL_BLOCKS.panes({ panes: [
    { key: 'tree', title: '目录', min: 220, max: 300, blocks: [{ type: 'text', text: 't' }] },
    { key: 'file', title: '正文', min: 520, back: { act: 'close' }, blocks: [{ type: 'text', text: 'f' }] }
  ] }, {}, { viewport: { width: 1320, gap: 24 } })`) as string;
  assert.match(two, /grid-template-columns:300px 996px/);
  assert.equal((two.match(/data-resize="pane"/g) ?? []).length, 1);
  assert.match(two, /data-pane-index="0"/);
  assert.match(two, /style="grid-column:1\/2"/);
  assert.match(two, /aria-valuenow="300" aria-valuemin="220" aria-valuemax="776"/);
  assert.match(two, /aria-label="调整目录与正文分栏宽度"/);
  assert.match(two, /data-tip="拖动调整栏宽，双击或按 Home 恢复默认"/);

  const three = run(`PDL_BLOCKS.panes({ panes: [
    { key: 'run', title: '成员', min: 280, max: 360, blocks: [{ type: 'text', text: 'a' }] },
    { key: 'session', title: '会话', min: 320, max: 420, blocks: [{ type: 'text', text: 'b' }] },
    { key: 'turn', title: '轨迹', min: 400, blocks: [{ type: 'text', text: 'c' }] }
  ] }, {}, { viewport: { width: 1304, gap: 24 } })`) as string;
  assert.equal((three.match(/data-resize="pane"/g) ?? []).length, 2);
  assert.match(three, /data-pane-index="0" style="grid-column:1\/2"/);
  assert.match(three, /data-pane-index="1" style="grid-column:2\/3"/);

  const single = run(`PDL_BLOCKS.panes({ panes: [
    { key: 'tree', title: '目录', min: 220, max: 300, blocks: [{ type: 'text', text: 't' }] }
  ] }, {}, { viewport: { width: 1320, gap: 24 } })`) as string;
  assert.equal((single.match(/data-resize="pane"/g) ?? []).length, 0);

  const stacked = run(`PDL_BLOCKS.panes({ panes: [
    { key: 'tree', title: '目录', min: 220, max: 300, blocks: [{ type: 'text', text: 't' }] },
    { key: 'file', title: '正文', min: 520, back: { act: 'close' }, blocks: [{ type: 'text', text: 'f' }] }
  ] }, {}, { viewport: { width: 700, gap: 24 } })`) as string;
  assert.match(stacked, /vw-panes-stack/);
  assert.equal((stacked.match(/data-resize="pane"/g) ?? []).length, 0);
});

test('RESIZERS passes handle node, highlights only active handle, breaks auto max, clamps on resize, and resets via double-click or Home', () => {
  const { run, storage, bodyClasses, selectors, emitDoc, emitWin } = createPanesHarness();
  const { el, handles, room } = makeMockPaneTree(
    [{ min: 220, max: 300, fill: false }, { min: 520, max: null, fill: false }],
    'main|ws.files|1:panes|tree,file',
    1320,
    24,
  );
  const otherHandle = makeMockPaneTree(
    [{ min: 200, max: null, fill: false }, { min: 200, max: null, fill: false }],
    'main|other|0:panes|a,b',
    800,
    24,
  ).handles[0];
  (run('globalThis') as any).__el = el;
  (run('globalThis') as any).__room = room;
  run('PANE_ROOMS.set(__el, __room); paneApplyRoom(__el, __room);');
  assert.equal(el.style.gridTemplateColumns, '300px 996px');

  // Drag right +180px: breaks 300px auto max to 480px; body.resizing engages on pointerdown (blocks iframes before first move), data-resizing only on active handle once moving
  emitDoc('pointerdown', { button: 0, isPrimary: true, pointerId: 1, clientX: 312, target: handles[0], preventDefault() {} });
  assert.equal(bodyClasses.has('resizing'), true);
  assert.equal(handles[0].hasAttribute('data-resizing'), false);
  emitDoc('pointermove', { pointerId: 1, clientX: 492 });
  assert.equal(el.style.gridTemplateColumns, '480px 816px');
  assert.equal(handles[0].hasAttribute('data-resizing'), true);
  assert.equal(otherHandle.hasAttribute('data-resizing'), false);
  assert.equal(bodyClasses.has('resizing'), true);
  assert.equal(handles[0].getAttribute('aria-valuenow'), '480');
  // Not persisted to store until commit (pointerup)
  assert.equal(storage.has('pdl:paneWidths'), false);

  // Drag past max bound (available 1296 - doc min 520 = 776) clamps cleanly at 776 / 520
  emitDoc('pointermove', { pointerId: 1, clientX: 900 });
  assert.equal(el.style.gridTemplateColumns, '776px 520px');
  // Pull back to 480 and release
  emitDoc('pointermove', { pointerId: 1, clientX: 492 });
  emitDoc('pointerup', { pointerId: 1 });
  assert.equal(handles[0].hasAttribute('data-resizing'), false);
  assert.equal(bodyClasses.has('resizing'), false);
  assert.deepEqual(JSON.parse(storage.get('pdl:paneWidths')!)['main|ws.files|1:panes|tree,file'], [480, 816]);

  // Container shrinks to 1000 (available 976): clamps proportionally without losing stored 480
  run('PANE_ROOMS.set(__el, { width: 1000, gap: 24 }); paneApplyRoom(__el, { width: 1000, gap: 24 });');
  const shrunk = el.style.gridTemplateColumns.split(' ').map((s: string) => parseFloat(s));
  assert.ok(shrunk[0] >= 220 && shrunk[1] >= 520);
  assert.ok(Math.abs(shrunk[0] + shrunk[1] - 976) < 0.05);
  assert.ok(shrunk[0] > 300, 'shrunk manual width stays above auto max when room allows');

  // Container shrinks below min sum (700 < 220 + 520 + 24): triggers stack transition, keeps preference
  const needsSwitch = run('paneApplyRoom(__el, { width: 700, gap: 24 })');
  assert.equal(needsSwitch, true);
  assert.deepEqual(JSON.parse(storage.get('pdl:paneWidths')!)['main|ws.files|1:panes|tree,file'], [480, 816]);

  // Container widens to 1524 (available 1500): tree stays 480 and unbounded file absorbs +204
  run('PANE_ROOMS.set(__el, { width: 1524, gap: 24 }); paneApplyRoom(__el, { width: 1524, gap: 24 });');
  assert.equal(el.style.gridTemplateColumns, '480px 1020px');

  // Restore 1320 and test keyboard ArrowRight + focus recovery when handle is replaced
  run('PANE_ROOMS.set(__el, __room); paneApplyRoom(__el, __room);');
  const replacement = { ...handles[0], focused: 0, focus() { replacement.focused++; } };
  selectors.set('[data-resize="pane"][data-resize-key="main|ws.files|1:panes|tree,file|0"]', replacement);
  handles[0].isConnected = false;
  emitDoc('keydown', { key: 'ArrowRight', target: handles[0], preventDefault() {} });
  assert.equal(el.style.gridTemplateColumns, '496px 800px');
  assert.equal(replacement.focused, 1, 'focus recovers to matching multi-instance handle key');
  handles[0].isConnected = true;

  // pointercancel reverts live drag without modifying stored widths
  emitDoc('pointerdown', { button: 0, isPrimary: true, pointerId: 2, clientX: 496, target: handles[0], preventDefault() {} });
  emitDoc('pointermove', { pointerId: 2, clientX: 600 });
  assert.equal(el.style.gridTemplateColumns, '600px 696px');
  emitWin('blur', {});
  assert.equal(el.style.gridTemplateColumns, '496px 800px');
  assert.equal(bodyClasses.has('resizing'), false);
  assert.deepEqual(JSON.parse(storage.get('pdl:paneWidths')!)['main|ws.files|1:panes|tree,file'], [496, 800]);

  // Single click on handle A followed quickly by click on handle B must NOT reset
  emitDoc('pointerdown', { button: 0, isPrimary: true, pointerId: 3, clientX: 100, target: handles[0], preventDefault() {} });
  emitDoc('pointerup', { pointerId: 3 });
  emitDoc('pointerdown', { button: 0, isPrimary: true, pointerId: 4, clientX: 100, target: otherHandle, preventDefault() {} });
  emitDoc('pointerup', { pointerId: 4 });
  assert.equal(el.style.gridTemplateColumns, '496px 800px');

  // Double-click on same handle resets to auto layout and clears store
  emitDoc('pointerdown', { button: 0, isPrimary: true, pointerId: 5, clientX: 100, target: handles[0], preventDefault() {} });
  emitDoc('pointerup', { pointerId: 5 });
  emitDoc('pointerdown', { button: 0, isPrimary: true, pointerId: 6, clientX: 100, target: handles[0], preventDefault() {} });
  emitDoc('pointerup', { pointerId: 6 });
  assert.equal(el.style.gridTemplateColumns, '300px 996px');
  assert.deepEqual(JSON.parse(storage.get('pdl:paneWidths')!), {});

  // Drag again and reset via Home key
  emitDoc('keydown', { key: 'ArrowRight', target: handles[0], preventDefault() {} });
  assert.equal(el.style.gridTemplateColumns, '316px 980px');
  emitDoc('keydown', { key: 'Home', target: handles[0], preventDefault() {} });
  assert.equal(el.style.gridTemplateColumns, '300px 996px');
  assert.deepEqual(JSON.parse(storage.get('pdl:paneWidths')!), {});
});

test('3-pane resizing adjusts only the adjacent pair and store trims beyond PANE_PREF_MAX', () => {
  const { run, storage, emitDoc } = createPanesHarness();
  const tracks = [
    { min: 280, max: 360, fill: false },
    { min: 320, max: 420, fill: false },
    { min: 400, max: null, fill: false },
  ];
  const { el, handles, room } = makeMockPaneTree(tracks, 'main|ws.run|0:panes|run,session,turn', 1304, 24);
  (run('globalThis') as any).__el = el;
  (run('globalThis') as any).__room = room;
  run('PANE_ROOMS.set(__el, __room); paneApplyRoom(__el, __room);');
  const initial = el.style.gridTemplateColumns.split(' ').map((s: string) => parseFloat(s));
  assert.equal(initial.length, 3);
  assert.ok(Math.abs(initial[0] + initial[1] + initial[2] - 1256) < 0.05);

  // Drag handle 0 right by +60px: pane 0 grows, pane 1 shrinks, pane 2 stays identical
  emitDoc('pointerdown', { button: 0, isPrimary: true, pointerId: 10, clientX: 360, target: handles[0], preventDefault() {} });
  emitDoc('pointermove', { pointerId: 10, clientX: 420 });
  emitDoc('pointerup', { pointerId: 10 });
  const after0 = el.style.gridTemplateColumns.split(' ').map((s: string) => parseFloat(s));
  assert.equal(Math.round(after0[0] - initial[0]), 60);
  assert.equal(Math.round(after0[1] - initial[1]), -60);
  assert.ok(Math.abs(after0[2] - initial[2]) < 0.05);

  // Drag handle 1 right by +80px: pane 0 stays identical, pane 1 grows, pane 2 shrinks
  emitDoc('pointerdown', { button: 0, isPrimary: true, pointerId: 11, clientX: 700, target: handles[1], preventDefault() {} });
  emitDoc('pointermove', { pointerId: 11, clientX: 780 });
  emitDoc('pointerup', { pointerId: 11 });
  const after1 = el.style.gridTemplateColumns.split(' ').map((s: string) => parseFloat(s));
  assert.ok(Math.abs(after1[0] - after0[0]) < 0.05);
  assert.equal(Math.round(after1[1] - after0[1]), 80);
  assert.equal(Math.round(after1[2] - after0[2]), -80);

  // Store LRU cap at PANE_PREF_MAX (48)
  run(`
    for (let i = 0; i < 60; i++) panePrefSet('k' + i, [300 + i, 500]);
  `);
  const saved = JSON.parse(storage.get('pdl:paneWidths')!);
  const keys = Object.keys(saved);
  assert.equal(keys.length, 48);
  assert.equal(keys[0], 'k12');
  assert.equal(keys[keys.length - 1], 'k59');
});

test('resize handle CSS highlights only active handle, covers iframes during a drag without changing them, and keeps pane handles on narrow viewports', () => {
  const composerCss = readFileSync(new URL('../console/pdl/library/css/composer-top.css', import.meta.url), 'utf8');
  const blocksCss = readFileSync(new URL('../console/pdl/library/css/blocks.css', import.meta.url), 'utf8');
  assert.match(composerCss, /\.resize-handle\[data-resizing\]::after/);
  assert.doesNotMatch(composerCss, /body\.resizing\s+\.resize-handle::after/);
  // A drag keeps its events with a cover over the page; an iframe resized while it has pointer-events: none stops
  // wheel-scrolling in Chrome until the page reloads, so only top-layer iframes (above any cover, never resized by a handle) step aside.
  assert.match(composerCss, /body\.resizing::after\s*\{[^}]*position:\s*fixed;[^}]*inset:\s*0;[^}]*z-index:\s*var\(--z-drag\);/);
  assert.doesNotMatch(composerCss, /body\.resizing\s+iframe\s*\{/);
  assert.match(composerCss, /body\.resizing\s+:popover-open\s+iframe\s*\{\s*pointer-events:\s*none;\s*\}/);
  assert.match(composerCss, /@media \(max-width: 960px\)\s*\{\s*\.resize-handle:not\(\[data-resize="pane"\]\)\s*\{\s*display:\s*none;\s*\}\s*\}/);
  assert.match(blocksCss, /\.vw-panes\s*\{[^}]*position:\s*relative;[^}]*grid-template-rows:\s*minmax\(0,\s*1fr\);/);
  assert.match(blocksCss, /\.vw-panes\s*>\s*\.resize-handle\[data-resize="pane"\]\s*\{[^}]*grid-row:\s*1\s*\/\s*2;[^}]*right:\s*calc\(var\(--g-gap\)\s*\/\s*-2\s*-\s*var\(--sp-s\)\s*\/\s*2\);/);
});
