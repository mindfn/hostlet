import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { plainFetch, testHost } from './helpers.ts';

const html = readFileSync(new URL('../src/plugins/works/web/view.html', import.meta.url), 'utf8');
const loadingCode = html.slice(html.indexOf('const LOADING_DELAY_MS ='), html.indexOf('\nasync function showSpreadsheet('));
const pptxCode = html.slice(html.indexOf('let disposePptx;'), html.indexOf('\nlet mediaReady,'));
const locatorCode = html.slice(html.indexOf('function rangeContainer('), html.indexOf('\n/* A selection is recorded once'));

type Listener = (event?: unknown) => void;

interface MockNode {
  tag: string;
  nodeType: number;
  className: string;
  hidden: boolean;
  open: boolean;
  isConnected: boolean;
  parentElement: MockNode | null;
  children: MockNode[];
  listeners: Map<string, Set<Listener>>;
  attributes: Map<string, string>;
  style: Record<string, string>;
  height: number;
  width: number;
  readonly widthWrites: number;
  textContent: string;
  readonly textWrites: number;
  append(...nodes: MockNode[]): void;
  contains(node: unknown): boolean;
  closest(selector: string): MockNode | null;
  setAttribute(name: string, value: string): void;
  removeAttribute(name: string): void;
  hasAttribute(name: string): boolean;
  addEventListener(name: string, fn: Listener): void;
  removeEventListener(name: string, fn: Listener): void;
  dispatch(name: string): void;
}

function makeNode(tag: string): MockNode {
  let text = '';
  let textWrites = 0;
  let width = 0;
  let widthWrites = 0;
  const node: MockNode = {
    tag,
    nodeType: 1,
    className: '',
    hidden: false,
    open: false,
    isConnected: true,
    parentElement: null,
    children: [],
    listeners: new Map(),
    attributes: new Map(),
    style: {},
    height: 0,
    get width() { return width; },
    set width(value: number) { width = value; widthWrites++; },
    get widthWrites() { return widthWrites; },
    get textContent() { return text; },
    set textContent(value: string) { text = value; textWrites++; },
    get textWrites() { return textWrites; },
    append(...nodes: MockNode[]) {
      for (const child of nodes) {
        child.parentElement = node;
        node.children.push(child);
      }
    },
    contains(target: unknown): boolean {
      if (target === node) return true;
      return node.children.some((child) => child.contains(target));
    },
    closest(selector: string): MockNode | null {
      for (let cur: MockNode | null = node; cur; cur = cur.parentElement) {
        if (selector === cur.tag || (selector.startsWith('.') && cur.className.split(/\s+/).includes(selector.slice(1)))) return cur;
      }
      return null;
    },
    setAttribute(name: string, value: string) { node.attributes.set(name, value); },
    removeAttribute(name: string) { node.attributes.delete(name); },
    hasAttribute(name: string) { return node.attributes.has(name); },
    addEventListener(name: string, fn: Listener) {
      let group = node.listeners.get(name);
      if (!group) { group = new Set(); node.listeners.set(name, group); }
      group.add(fn);
    },
    removeEventListener(name: string, fn: Listener) {
      node.listeners.get(name)?.delete(fn);
    },
    dispatch(name: string) {
      for (const fn of [...(node.listeners.get(name) ?? [])]) fn();
    },
  };
  return node;
}

function makeZip(files: Record<string, string | Buffer>) {
  const crcTable = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let j = 0; j < 8; j++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    crcTable[i] = c >>> 0;
  }
  const crc32 = (buf: Buffer) => {
    let c = 0xffffffff;
    for (const b of buf) c = crcTable[(c ^ b) & 0xff]! ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const nameBuf = Buffer.from(name, 'utf8');
    const data = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    locals.push(local, nameBuf, data);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuf);
    offset += local.length + nameBuf.length + data.length;
  }
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(Object.keys(files).length, 8);
  eocd.writeUInt16LE(Object.keys(files).length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, eocd]);
}

function makeOffCanvasPptx() {
  return makeZip({
    '[Content_Types].xml': `<?xml version="1.0" encoding="UTF-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>
  <Override PartName="/ppt/slideMasters/slideMaster1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml"/>
  <Override PartName="/ppt/slideLayouts/slideLayout1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml"/>
  <Override PartName="/ppt/slides/slide1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>
</Types>`,
    '_rels/.rels': `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/>
</Relationships>`,
    'ppt/presentation.xml': `<?xml version="1.0" encoding="UTF-8"?>
<p:presentation xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst>
  <p:sldIdLst><p:sldId id="256" r:id="rId2"/></p:sldIdLst>
  <p:sldSz cx="12192000" cy="6858000"/>
  <p:notesSz cx="6858000" cy="9144000"/>
</p:presentation>`,
    'ppt/_rels/presentation.xml.rels': `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="slideMasters/slideMaster1.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/>
</Relationships>`,
    'ppt/slideMasters/slideMaster1.xml': `<?xml version="1.0" encoding="UTF-8"?>
<p:sldMaster xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:cSld>
    <p:spTree>
      <p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>
      <p:grpSpPr/>
      <p:sp>
        <p:nvSpPr><p:cNvPr id="2" name="PaletteRight"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>
        <p:spPr><a:xfrm><a:off x="12800000" y="500000"/><a:ext cx="1800000" cy="400000"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr>
        <p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr lang="en-US" sz="1200"/><a:t>PANTONE 186C OFF-CANVAS</a:t></a:r></a:p></p:txBody>
      </p:sp>
      <p:sp>
        <p:nvSpPr><p:cNvPr id="3" name="PaletteLeft"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>
        <p:spPr><a:xfrm><a:off x="-2500000" y="500000"/><a:ext cx="1800000" cy="400000"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr>
        <p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr lang="en-US" sz="1200"/><a:t>LEFT MARGIN SWATCH</a:t></a:r></a:p></p:txBody>
      </p:sp>
    </p:spTree>
  </p:cSld>
  <p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/>
  <p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst>
</p:sldMaster>`,
    'ppt/slideMasters/_rels/slideMaster1.xml.rels': `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>
</Relationships>`,
    'ppt/slideLayouts/slideLayout1.xml': `<?xml version="1.0" encoding="UTF-8"?>
<p:sldLayout xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" type="blank">
  <p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/></p:spTree></p:cSld>
</p:sldLayout>`,
    'ppt/slideLayouts/_rels/slideLayout1.xml.rels': `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="../slideMasters/slideMaster1.xml"/>
</Relationships>`,
    'ppt/slides/slide1.xml': `<?xml version="1.0" encoding="UTF-8"?>
<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:cSld>
    <p:spTree>
      <p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>
      <p:grpSpPr/>
      <p:sp>
        <p:nvSpPr><p:cNvPr id="2" name="Title"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>
        <p:spPr><a:xfrm><a:off x="500000" y="500000"/><a:ext cx="6000000" cy="1000000"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr>
        <p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr lang="en-US" sz="2400"/><a:t>Visible Slide Heading</a:t></a:r></a:p></p:txBody>
      </p:sp>
      <p:sp>
        <p:nvSpPr><p:cNvPr id="3" name="TallBody"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>
        <p:spPr><a:xfrm><a:off x="500000" y="5400000"/><a:ext cx="6000000" cy="1200000"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr>
        <p:txBody>
          <a:bodyPr/>
          <a:lstStyle/>
          <a:p><a:r><a:rPr lang="en-US" sz="2800"/><a:t>Line 1 inside slide</a:t></a:r></a:p>
          <a:p><a:r><a:rPr lang="en-US" sz="2800"/><a:t>Line 2 inside slide</a:t></a:r></a:p>
          <a:p><a:r><a:rPr lang="en-US" sz="2800"/><a:t>Line 3 inside slide</a:t></a:r></a:p>
          <a:p><a:r><a:rPr lang="en-US" sz="2800"/><a:t>Line 4 near bottom</a:t></a:r></a:p>
          <a:p><a:r><a:rPr lang="en-US" sz="2800"/><a:t>Line 5 crossing bottom</a:t></a:r></a:p>
          <a:p><a:r><a:rPr lang="en-US" sz="2800"/><a:t>Line 6 below bottom</a:t></a:r></a:p>
          <a:p><a:r><a:rPr lang="en-US" sz="2800"/><a:t>Overflow Body Tail</a:t></a:r></a:p>
        </p:txBody>
      </p:sp>
    </p:spTree>
  </p:cSld>
</p:sld>`,
    'ppt/slides/_rels/slide1.xml.rels': `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>
</Relationships>`,
  });
}

function createHarness(options: { fetch?: (...args: unknown[]) => Promise<unknown> } = {}) {
  const children: MockNode[] = [];
  const notice = makeNode('span');
  const loadingNodes = {
    box: Object.assign(makeNode('div'), { hidden: true }),
    text: makeNode('div'),
    detail: makeNode('div'),
    bar: makeNode('div'),
    fill: makeNode('span'),
  };
  const pagehide = new Set<Listener>();
  const observers: { callback: () => void; disconnected: boolean }[] = [];
  let toolsUpdates = 0;
  let quotePositions = 0;
  let selectionCleared = 0;
  let selectedAnchor: MockNode | null = null;
  let goPage: ((n: number) => Promise<void>) | undefined;
  const stage = Object.assign(makeNode('div'), {
    clientWidth: 800,
    append(...nodes: MockNode[]) {
      for (const node of nodes) {
        node.parentElement = stage;
        children.push(node);
      }
    },
  });
  const byId: Record<string, MockNode> = {
    notice,
    'viewer-loading': loadingNodes.box,
    'viewer-loading-text': loadingNodes.text,
    'viewer-loading-detail': loadingNodes.detail,
    'viewer-loading-bar': loadingNodes.bar,
    'viewer-loading-fill': loadingNodes.fill,
  };
  const ctx: Record<string, unknown> = {
    stage,
    anchorRoot: stage,
    devicePixelRatio: 1,
    setTimeout,
    clearTimeout,
    TextDecoder,
    Blob,
    Uint8Array,
    $: (id: string) => byId[id] ?? makeNode('span'),
    document: { createElement: (tag: string) => makeNode(tag) },
    documentTools: { update() { toolsUpdates++; } },
    positionQuote: () => { quotePositions++; },
    getSelection: () => ({
      get rangeCount() { return selectedAnchor ? 1 : 0; },
      get anchorNode() { return selectedAnchor; },
      removeAllRanges() { selectedAnchor = null; selectionCleared++; },
    }),
    fetch: options.fetch ?? (async () => new Response(new Uint8Array(8), { status: 200 })),
    pager: async (_count: number, show: (n: number) => Promise<void>) => {
      goPage = show;
      await show(1);
    },
    ResizeObserver: class {
      callback: () => void;
      disconnected = false;
      constructor(callback: () => void) {
        this.callback = callback;
        observers.push(this);
      }
      observe() {}
      disconnect() { this.disconnected = true; }
    },
    window: {
      addEventListener(name: string, fn: Listener) { if (name === 'pagehide') pagehide.add(fn); },
      removeEventListener(name: string, fn: Listener) { if (name === 'pagehide') pagehide.delete(fn); },
    },
  };
  runInNewContext(loadingCode + '\n' + pptxCode, ctx);
  return {
    ctx,
    loadingNodes,
    startLoading: ctx.startLoading as (delay?: number) => {
      phase(label: string, keepDetail?: boolean): void;
      bytes(loaded: number, total: number): void;
      done(): void;
    },
    withLoading: ctx.withLoading as <T>(fn: (loading: unknown) => Promise<T>, delay?: number) => Promise<T>,
    readContent: ctx.readContent as (url: string, as: string, loading?: unknown) => Promise<unknown>,
    loadPptxOpen: ctx.loadPptxOpen as (load?: () => Promise<unknown>) => Promise<unknown>,
    showPptx: ctx.showPptx as (content: string, loading: unknown, open?: unknown) => Promise<void>,
    pptxSlideText: ctx.pptxSlideText as (deck: unknown, index: number) => string,
    children,
    notice,
    pagehide,
    observers,
    stage,
    get anchorRoot() { return ctx.anchorRoot as MockNode; },
    get toolsUpdates() { return toolsUpdates; },
    get quotePositions() { return quotePositions; },
    get selectionCleared() { return selectionCleared; },
    setSelectedAnchor(node: MockNode | null) { selectedAnchor = node; },
    get goPage() { return goPage!; },
  };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

test('PPTX viewer collapses slide text by default, redraws async images cleanly, and cleans up on pagehide/reload', async () => {
  const harness = createHarness();
  const renders: number[] = [];
  const textLayerCalls: unknown[] = [];
  const assetListeners = new Set<() => void>();
  let unsubscribed = 0;
  let destroyed = 0;
  const deck = {
    slideCount: 4,
    slideSize: { width: 960, height: 540 },
    async render(index: number) {
      renders.push(index);
      return { complete: index !== 0 };
    },
    text(index: number) {
      return `PANTONE 186C\nSlide ${index + 1}`;
    },
    textLayer(index: number, opts: unknown) {
      textLayerCalls.push([index, opts]);
      return index === 2 ? [] : [{ text: `Slide ${index + 1}` }];
    },
    onAssetsReady(cb: () => void) {
      assetListeners.add(cb);
      return () => {
        if (assetListeners.delete(cb)) unsubscribed++;
      };
    },
    destroy() { destroyed++; },
  };

  await harness.showPptx('/deck.pptx', harness.startLoading(0), async () => deck);
  const [canvas, details] = harness.children as [MockNode, MockNode];
  assert.equal(details.tag, 'details');
  assert.equal(details.className, 'slide-text');
  assert.equal(details.open, false, 'slide text starts collapsed by default');
  assert.equal(details.hidden, false, 'toggle is shown when the slide has text');
  const [summary, notes] = details.children as [MockNode, MockNode];
  assert.equal(summary.tag, 'summary');
  assert.equal(notes.tag, 'pre');
  assert.equal(harness.anchorRoot, notes, 'text anchors bind to notes without shifting offsets for summary');
  assert.equal(harness.notice.textContent, '', 'header notice stays clean without redundant bottom-text hint');
  assert.deepEqual(renders, [0]);
  assert.equal(notes.textContent, 'Slide 1');
  assert.doesNotMatch(notes.textContent, /PANTONE/);
  assert.deepEqual(JSON.parse(JSON.stringify(textLayerCalls)), [[0, { width: 960, height: 1620, dpr: 1, fit: 'contain' }]]);
  assert.equal(canvas.widthWrites, 1);
  assert.equal(notes.textWrites, 1);

  // When async image decode finishes, the current slide redraws once without resetting canvas.width, notes DOM or fold state.
  for (const cb of [...assetListeners]) cb();
  await flush();
  assert.deepEqual(renders, [0, 0]);
  assert.equal(canvas.widthWrites, 1);
  assert.equal(notes.textWrites, 1);
  assert.equal(details.open, false);

  // Opening the text drawer persists across slide navigation, hides on text-free slides, and clears selection on collapse.
  details.open = true;
  details.dispatch('toggle');
  const updatesAfterOpen = harness.toolsUpdates;
  await harness.goPage(2);
  assert.deepEqual(renders, [0, 0, 1]);
  assert.equal(notes.textContent, 'Slide 2');
  assert.equal(details.open, true);
  assert.equal(details.hidden, false);
  for (const cb of [...assetListeners]) { cb(); cb(); }
  await flush();
  assert.deepEqual(renders, [0, 0, 1, 1]);

  await harness.goPage(3);
  assert.equal(notes.textContent, '');
  assert.equal(details.hidden, true, 'slides without extracted text hide the toggle');
  assert.equal(details.open, true);

  await harness.goPage(4);
  assert.equal(notes.textContent, 'Slide 4');
  assert.equal(details.hidden, false);
  assert.equal(details.open, true);

  harness.setSelectedAnchor(notes);
  details.open = false;
  details.dispatch('toggle');
  assert.equal(harness.selectionCleared, 1, 'collapsing clears selection inside the hidden text block');
  assert.ok(harness.toolsUpdates > updatesAfterOpen);
  assert.ok(harness.quotePositions >= 2);

  // Persisted pagehide (bfcache) keeps the deck alive; non-persisted pagehide disposes everything.
  for (const fn of [...harness.pagehide]) fn({ persisted: true });
  assert.equal(destroyed, 0);
  assert.equal(unsubscribed, 0);
  assert.equal(harness.observers[0]!.disconnected, false);
  assert.equal(harness.anchorRoot, notes);

  for (const fn of [...harness.pagehide]) fn({ persisted: false });
  assert.equal(destroyed, 1);
  assert.equal(unsubscribed, 1);
  assert.equal(harness.observers[0]!.disconnected, true);
  assert.equal(harness.pagehide.size, 0);
  assert.equal(details.listeners.get('toggle')?.size ?? 0, 0);
  assert.equal(harness.anchorRoot, harness.stage, 'dispose restores anchorRoot to stage');

  // Stale callbacks after dispose never render again.
  harness.observers[0]!.callback();
  await flush();
  assert.deepEqual(renders, [0, 0, 1, 1, 2, 3]);

  // Opening a new deck disposes the previous one cleanly (in-place reload path).
  let secondDestroyed = 0;
  let secondUnsub = 0;
  const second = {
    slideCount: 1,
    slideSize: { width: 960, height: 540 },
    async render() { return { complete: true }; },
    text: () => 'Only',
    textLayer: () => [{ text: 'Only' }],
    onAssetsReady: () => () => { secondUnsub++; },
    destroy: () => { secondDestroyed++; },
  };
  await harness.showPptx('/deck.pptx', harness.startLoading(0), async () => second);
  await harness.showPptx('/deck.pptx', harness.startLoading(0), async () => ({
    ...second,
    onAssetsReady: () => () => {},
    destroy: () => {},
  }));
  assert.equal(secondDestroyed, 1);
  assert.equal(secondUnsub, 1);
});

test('restoreLocator expands collapsed details for text annotations and leaves page-only jumps collapsed', async () => {
  const outer = makeNode('details');
  const inner = makeNode('details');
  const pre = makeNode('pre');
  pre.textContent = 'Slide 2 Heading';
  inner.append(pre);
  outer.append(inner);
  const textNode = { nodeType: 3, parentElement: pre };
  let currentPage = 1;
  let toolsUpdates = 0;
  const scrolls: unknown[] = [];
  const highlights: unknown[] = [];
  const stage = Object.assign(makeNode('div'), {
    clientHeight: 600,
    getBoundingClientRect: () => ({ top: 0, left: 0, right: 800, bottom: 600 }),
    scrollBy(opts: unknown) { scrolls.push(opts); },
  });
  const ctx: Record<string, unknown> = {
    Node: { ELEMENT_NODE: 1 },
    stage,
    anchorRoot: pre,
    fileEditor: null,
    showSource: null,
    pdfLayer: null,
    waitForPdfLayer: null,
    activeLocator: null,
    goPage: async (page: number) => { currentPage = page; },
    seek: async () => true,
    matchesPage: (locator: { page?: number }) => !Number.isInteger(locator.page) || currentPage === locator.page,
    locationLabel: () => '',
    $: () => makeNode('div'),
    documentTools: { update() { toolsUpdates++; } },
    highlight: (_name: string, ranges: unknown[]) => { highlights.push(ranges.length); },
    rangeFor: (_root: unknown, locator: { text?: string }) => {
      if (!locator.text || !pre.textContent.includes(locator.text)) return null;
      return {
        startContainer: textNode,
        getBoundingClientRect: () => (outer.open && inner.open
          ? { top: 420, left: 20, right: 200, bottom: 440, width: 180, height: 20 }
          : { top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0 }),
      };
    },
  };
  runInNewContext(locatorCode, ctx);
  const restoreLocator = ctx.restoreLocator as (locator: Record<string, unknown>) => Promise<boolean>;

  // Page-only locator switches page without opening collapsed slide text.
  assert.equal(await restoreLocator({ page: 2 }), true);
  assert.equal(currentPage, 2);
  assert.equal(outer.open, false);
  assert.equal(inner.open, false);
  assert.equal(toolsUpdates, 0);
  assert.deepEqual(scrolls, []);

  // Text locator opens ancestor <details> before measuring geometry and scrolling.
  assert.equal(await restoreLocator({ page: 2, text: 'Slide 2 Heading' }), true);
  assert.equal(outer.open, true);
  assert.equal(inner.open, true);
  assert.equal(toolsUpdates, 1);
  assert.deepEqual(highlights, [0, 1]);
  assert.deepEqual(JSON.parse(JSON.stringify(scrolls)), [{ top: 220, left: 0 }]);
});

test('pptxSlideText excludes left/right off-canvas master boxes while keeping vertically overflowed body text', async () => {
  class StubOffscreenContext {
    font = '';
    measureText(text: string) {
      return { width: text.length * 8, actualBoundingBoxAscent: 10, actualBoundingBoxDescent: 3, fontBoundingBoxAscent: 10, fontBoundingBoxDescent: 3 };
    }
    save() {} restore() {} translate() {} rotate() {} scale() {}
    beginPath() {} closePath() {} moveTo() {} lineTo() {} bezierCurveTo() {} quadraticCurveTo() {} arc() {} rect() {}
    fill() {} stroke() {} clip() {} fillRect() {} strokeRect() {} clearRect() {} fillText() {} strokeText() {}
    drawImage() {} setLineDash() {}
    createLinearGradient() { return { addColorStop() {} }; }
    createRadialGradient() { return { addColorStop() {} }; }
  }
  const prevCtx = (globalThis as Record<string, unknown>).OffscreenCanvasRenderingContext2D;
  const prevCanvas = (globalThis as Record<string, unknown>).OffscreenCanvas;
  (globalThis as Record<string, unknown>).OffscreenCanvasRenderingContext2D = StubOffscreenContext;
  (globalThis as Record<string, unknown>).OffscreenCanvas = class {
    width: number;
    height: number;
    constructor(width: number, height: number) { this.width = width; this.height = height; }
    getContext() { return new StubOffscreenContext(); }
  };
  try {
    const { Presentation } = await import('pptx-wasm');
    const wasmBuf = readFileSync(new URL('../node_modules/pptx-wasm/dist/pptx_bg.wasm', import.meta.url));
    const wasm = wasmBuf.buffer.slice(wasmBuf.byteOffset, wasmBuf.byteOffset + wasmBuf.byteLength);
    const deck = await Presentation.open(makeOffCanvasPptx(), { wasm, useEmbeddedFonts: false });
    try {
      // Raw deck.text() includes both left/right off-canvas master boxes and vertically overflowed body text.
      assert.match(deck.text(0), /PANTONE 186C/);
      assert.match(deck.text(0), /LEFT MARGIN/);
      assert.match(deck.text(0), /Overflow Body Tail/);
      // Exact slide height culling would drop the vertically overflowed body line.
      const { width, height } = deck.slideSize;
      const strict = deck.textLayer(0, { width, height, dpr: 1, fit: 'contain' }).map((run) => run.text).join('\n');
      assert.doesNotMatch(strict, /Overflow Body Tail/);
      // pptxSlideText keeps the overflowed body line while still culling left/right off-canvas master text.
      const harness = createHarness();
      const extracted = harness.pptxSlideText(deck, 0);
      assert.match(extracted, /Visible Slide Heading/);
      assert.match(extracted, /Overflow Body Tail/);
      assert.doesNotMatch(extracted, /PANTONE 186C/);
      assert.doesNotMatch(extracted, /LEFT MARGIN/);
    } finally {
      deck.destroy();
    }
  } finally {
    if (prevCtx === undefined) delete (globalThis as Record<string, unknown>).OffscreenCanvasRenderingContext2D;
    else (globalThis as Record<string, unknown>).OffscreenCanvasRenderingContext2D = prevCtx;
    if (prevCanvas === undefined) delete (globalThis as Record<string, unknown>).OffscreenCanvas;
    else (globalThis as Record<string, unknown>).OffscreenCanvas = prevCanvas;
  }
});

test('viewer loading indicator stays hidden on fast loads, tracks streaming bytes, and clears on error', async () => {
  const snapshots: Array<{ hidden: boolean; text: string; detail: string; width: string; indet: boolean }> = [];
  const fetchGate = Promise.withResolvers<void>();
  let streamController!: ReadableStreamDefaultController<Uint8Array>;
  let fetchMode: 'stream' | 'gzip' | 'fail' = 'stream';
  const harness = createHarness({
    fetch: async () => {
      if (fetchMode === 'stream') {
        await fetchGate.promise;
        const body = new ReadableStream<Uint8Array>({ start(controller) { streamController = controller; } });
        return new Response(body, { status: 200, headers: { 'content-length': '1048576' } });
      }
      if (fetchMode === 'fail') return new Response(null, { status: 502 });
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(2048));
          controller.close();
        },
      });
      return new Response(body, { status: 200, headers: { 'content-length': '4', 'content-encoding': 'gzip' } });
    },
  });
  const snap = () => ({
    hidden: harness.loadingNodes.box.hidden,
    text: harness.loadingNodes.text.textContent,
    detail: harness.loadingNodes.detail.textContent,
    width: harness.loadingNodes.fill.style.width ?? '',
    indet: harness.loadingNodes.bar.hasAttribute('data-indeterminate'),
  });

  // Fast completion within the reveal delay never unhides the indicator, and done() invalidates stale updates.
  let staleHandle!: ReturnType<typeof harness.startLoading>;
  await harness.withLoading(async (loading) => {
    staleHandle = loading as ReturnType<typeof harness.startLoading>;
    assert.equal(harness.loadingNodes.box.hidden, true);
  }, 50);
  staleHandle.phase('stale');
  staleHandle.bytes(512, 1024);
  await new Promise((r) => setTimeout(r, 70));
  assert.equal(harness.loadingNodes.box.hidden, true);
  assert.notEqual(harness.loadingNodes.text.textContent, 'stale');

  // Slow streamed download shows indeterminate state during TTFB, determinate byte progress on chunks, and hides on done.
  await harness.withLoading(async (loading) => {
    const promise = harness.readContent('/big.pptx', 'arrayBuffer', loading);
    await new Promise((r) => setTimeout(r, 35));
    snapshots.push(snap());
    fetchGate.resolve();
    await flush();
    snapshots.push(snap());
    streamController.enqueue(new Uint8Array(262144));
    await flush();
    snapshots.push(snap());
    streamController.enqueue(new Uint8Array(786432));
    await flush();
    snapshots.push(snap());
    streamController.close();
    const buf = await promise as ArrayBuffer;
    assert.equal(buf.byteLength, 1048576);
  }, 15);
  assert.equal(snapshots[0]!.hidden, false);
  assert.equal(snapshots[0]!.text, '正在加载…');
  assert.equal(snapshots[0]!.indet, true);
  assert.equal(snapshots[1]!.text, '正在下载…');
  assert.equal(snapshots[1]!.detail, '0 B / 1.0 MB · 0%');
  assert.equal(snapshots[1]!.width, '0%');
  assert.equal(snapshots[1]!.indet, false);
  assert.equal(snapshots[2]!.text, '正在下载…');
  assert.equal(snapshots[2]!.detail, '256 KB / 1.0 MB · 25%');
  assert.equal(snapshots[2]!.width, '25%');
  assert.equal(snapshots[2]!.indet, false);
  assert.equal(snapshots[3]!.detail, '1.0 MB / 1.0 MB · 100%');
  assert.equal(snapshots[3]!.width, '100%');
  assert.equal(harness.loadingNodes.box.hidden, true, 'loading card hides after completion');

  // Content-encoded stream ignores compressed Content-Length so received bytes never exceed 100%.
  fetchMode = 'gzip';
  let gzipDetail = '';
  let gzipIndet = false;
  await harness.withLoading(async (loading) => {
    await harness.readContent('/doc.md', 'text', loading);
    gzipDetail = harness.loadingNodes.detail.textContent;
    gzipIndet = harness.loadingNodes.bar.hasAttribute('data-indeterminate');
  }, 0);
  assert.equal(gzipDetail, '已接收 2.0 KB');
  assert.equal(gzipIndet, true);
  assert.equal(harness.loadingNodes.box.hidden, true);

  // HTTP failures propagate while still hiding the loading card.
  fetchMode = 'fail';
  await assert.rejects(
    () => harness.withLoading((loading) => harness.readContent('/missing.pptx', 'arrayBuffer', loading), 0),
    /读取文件失败（502）/,
  );
  assert.equal(harness.loadingNodes.box.hidden, true);
});

test('showPptx starts pptx-wasm initialization concurrently with content download', async () => {
  const events: string[] = [];
  const contentGate = Promise.withResolvers<Uint8Array>();
  const wasmGate = Promise.withResolvers<void>();
  const harness = createHarness({
    fetch: async () => {
      events.push('fetch:start');
      const body = new ReadableStream<Uint8Array>({
        async start(controller) {
          controller.enqueue(await contentGate.promise);
          events.push('fetch:done');
          controller.close();
        },
      });
      return new Response(body, { status: 200, headers: { 'content-length': '16' } });
    },
  });

  // loadPptxOpen awaits initWasm before returning Presentation.open.
  const openFn = async () => ({
    slideCount: 1,
    slideSize: { width: 960, height: 540 },
    async render() { return { complete: true }; },
    text: () => 'Hi',
    textLayer: () => [{ text: 'Hi' }],
    onAssetsReady: () => () => {},
    destroy: () => {},
  });
  let initCalled = 0;
  const resolvedOpen = await harness.loadPptxOpen(async () => ({
    Presentation: { open: openFn },
    async initWasm() { initCalled++; },
  }));
  assert.equal(initCalled, 1);
  assert.equal(resolvedOpen, openFn);

  // Override loadPptxOpen in the VM context to verify showPptx kicks off WASM init before fetch settles.
  harness.ctx.loadPptxOpen = async () => {
    events.push('wasm:start');
    await wasmGate.promise;
    events.push('wasm:done');
    return openFn;
  };
  const running = harness.withLoading((loading) => harness.showPptx('/big.pptx', loading), 0);
  await flush();
  assert.deepEqual(events, ['wasm:start', 'fetch:start'], 'both WASM init and content fetch start before either completes');
  wasmGate.resolve();
  await flush();
  assert.deepEqual(events, ['wasm:start', 'fetch:start', 'wasm:done'], 'WASM finishes without waiting for content download');
  contentGate.resolve(new Uint8Array(16));
  await running;
  assert.deepEqual(events, ['wasm:start', 'fetch:start', 'wasm:done', 'fetch:done']);
});

test('sendFile emits weak ETag, answers 304 on If-None-Match, invalidates on edit, and preserves 206 Range', async (t) => {
  const h = await testHost();
  t.after(() => h.close());
  const topic = h.topics.create({ title: 'Cache Check' });
  const dir = join(realpathSync(topic.dir), 'artifacts');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'sample.bin');
  writeFileSync(file, 'hello-world-v1');
  const contentUrl = `${h.host.url}/api/topics/${topic.id}/works/content?resource=${encodeURIComponent(`res:topic/${topic.id}/artifacts/sample.bin`)}`;

  // Static viewer assets (/works/view.html and /works/lib/pptx-wasm/pptx_bg.wasm) return ETag + 304.
  for (const path of ['/works/view.html', '/works/lib/pptx-wasm/pptx_bg.wasm']) {
    const first = await plainFetch(h.host.url + path);
    assert.equal(first.status, 200, path);
    const etag = first.headers.get('etag');
    assert.match(etag ?? '', /^W\/"[0-9a-f]+-[0-9a-f]+"$/, path);
    assert.equal(first.headers.get('cache-control'), 'private, no-cache');
    assert.ok((await first.arrayBuffer()).byteLength > 0);

    const cached = await plainFetch(h.host.url + path, { headers: { 'if-none-match': etag! } });
    assert.equal(cached.status, 304, path);
    assert.equal(cached.headers.get('etag'), etag);
    assert.equal((await cached.arrayBuffer()).byteLength, 0);
  }

  // /works/content returns ETag + 304, accepts strong/list If-None-Match, preserves 206 Range, and invalidates on write.
  const first = await plainFetch(contentUrl);
  assert.equal(first.status, 200);
  const etag1 = first.headers.get('etag');
  assert.match(etag1 ?? '', /^W\/"[0-9a-f]+-[0-9a-f]+"$/);
  assert.equal(await first.text(), 'hello-world-v1');

  const hit = await plainFetch(contentUrl, { headers: { 'if-none-match': `"other", ${etag1!.replace(/^W\//, '')}` } });
  assert.equal(hit.status, 304);
  assert.equal(await hit.text(), '');

  const partial = await plainFetch(contentUrl, { headers: { range: 'bytes=0-4', 'if-none-match': etag1! } });
  assert.equal(partial.status, 206);
  assert.equal(await partial.text(), 'hello');

  writeFileSync(file, 'hello-world-v2-updated');
  const updated = await plainFetch(contentUrl, { headers: { 'if-none-match': etag1! } });
  assert.equal(updated.status, 200);
  const etag2 = updated.headers.get('etag');
  assert.ok(etag2 && etag2 !== etag1);
  assert.equal(await updated.text(), 'hello-world-v2-updated');
});

test('viewer header enlarges touch targets and clears iframe top seam under pointer: coarse', () => {
  const coarse = html.slice(html.indexOf('@media (pointer: coarse)'));
  assert.match(coarse, /header\s*\{\s*padding:\s*16px 12px 10px;\s*\}/);
  assert.match(coarse, /header :is\(button, select\)\s*\{[^}]*min-height:\s*44px;[^}]*min-width:\s*44px;[^}]*touch-action:\s*manipulation;/);
  assert.match(coarse, /#file-actions summary\s*\{[^}]*width:\s*44px;[^}]*height:\s*44px;[^}]*touch-action:\s*manipulation;/);
  assert.match(coarse, /#viewer-loading\s*\{\s*inset:\s*71px 0 0;\s*\}/);
});
