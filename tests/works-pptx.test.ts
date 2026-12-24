import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const html = readFileSync(new URL('../src/plugins/works/web/view.html', import.meta.url), 'utf8');
const pptxCode = html.slice(html.indexOf('let disposePptx;'), html.indexOf('\nlet mediaReady,'));

type Listener = (event?: unknown) => void;

function makeNode(tag: string) {
  let text = '';
  let textWrites = 0;
  let width = 0;
  let widthWrites = 0;
  return {
    tag,
    isConnected: true,
    style: {} as Record<string, string>,
    height: 0,
    get width() { return width; },
    set width(value: number) { width = value; widthWrites++; },
    get widthWrites() { return widthWrites; },
    get textContent() { return text; },
    set textContent(value: string) { text = value; textWrites++; },
    get textWrites() { return textWrites; },
  };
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

function createHarness() {
  const children: ReturnType<typeof makeNode>[] = [];
  const notice = makeNode('span');
  const pagehide = new Set<Listener>();
  const observers: { callback: () => void; disconnected: boolean }[] = [];
  let toolsUpdates = 0;
  let goPage: ((n: number) => Promise<void>) | undefined;
  const stage = {
    clientWidth: 800,
    append(node: ReturnType<typeof makeNode>) { children.push(node); },
  };
  const ctx: Record<string, unknown> = {
    stage,
    devicePixelRatio: 1,
    $: (id: string) => (id === 'notice' ? notice : makeNode('span')),
    document: { createElement: (tag: string) => makeNode(tag) },
    documentTools: { update() { toolsUpdates++; } },
    fetch: async () => ({ ok: true, status: 200, arrayBuffer: async () => new ArrayBuffer(8) }),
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
  runInNewContext(pptxCode, ctx);
  return {
    showPptx: ctx.showPptx as (content: string, open: () => Promise<unknown>) => Promise<void>,
    pptxSlideText: ctx.pptxSlideText as (deck: unknown, index: number) => string,
    children,
    notice,
    pagehide,
    observers,
    stage,
    get toolsUpdates() { return toolsUpdates; },
    get goPage() { return goPage!; },
  };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

test('PPTX viewer redraws once when async images finish, preserves text/canvas, and cleans up on pagehide/reload', async () => {
  const harness = createHarness();
  const renders: number[] = [];
  const textLayerCalls: unknown[] = [];
  const assetListeners = new Set<() => void>();
  let unsubscribed = 0;
  let destroyed = 0;
  const deck = {
    slideCount: 3,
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
      return [{ text: `Slide ${index + 1}` }];
    },
    onAssetsReady(cb: () => void) {
      assetListeners.add(cb);
      return () => {
        if (assetListeners.delete(cb)) unsubscribed++;
      };
    },
    destroy() { destroyed++; },
  };

  await harness.showPptx('/deck.pptx', async () => deck);
  const [canvas, notes] = harness.children as [ReturnType<typeof makeNode>, ReturnType<typeof makeNode>];
  assert.deepEqual(renders, [0]);
  assert.equal(notes.textContent, 'Slide 1');
  assert.doesNotMatch(notes.textContent, /PANTONE/);
  assert.deepEqual(JSON.parse(JSON.stringify(textLayerCalls)), [[0, { width: 960, height: 1620, dpr: 1, fit: 'contain' }]]);
  assert.equal(canvas.widthWrites, 1);
  assert.equal(notes.textWrites, 1);

  // When async image decode finishes, the current slide redraws once without resetting canvas.width or notes DOM.
  for (const cb of [...assetListeners]) cb();
  await flush();
  assert.deepEqual(renders, [0, 0]);
  assert.equal(canvas.widthWrites, 1);
  assert.equal(notes.textWrites, 1);

  // Multiple notifications before the next draw coalesce into a single repaint on the current page.
  await harness.goPage(2);
  assert.deepEqual(renders, [0, 0, 1]);
  assert.equal(notes.textContent, 'Slide 2');
  for (const cb of [...assetListeners]) { cb(); cb(); }
  await flush();
  assert.deepEqual(renders, [0, 0, 1, 1]);

  // Persisted pagehide (bfcache) keeps the deck alive; non-persisted pagehide disposes everything.
  for (const fn of [...harness.pagehide]) fn({ persisted: true });
  assert.equal(destroyed, 0);
  assert.equal(unsubscribed, 0);
  assert.equal(harness.observers[0]!.disconnected, false);

  for (const fn of [...harness.pagehide]) fn({ persisted: false });
  assert.equal(destroyed, 1);
  assert.equal(unsubscribed, 1);
  assert.equal(harness.observers[0]!.disconnected, true);
  assert.equal(harness.pagehide.size, 0);

  // Stale callbacks after dispose never render again.
  harness.observers[0]!.callback();
  await flush();
  assert.deepEqual(renders, [0, 0, 1, 1]);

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
  await harness.showPptx('/deck.pptx', async () => second);
  await harness.showPptx('/deck.pptx', async () => ({
    ...second,
    onAssetsReady: () => () => {},
    destroy: () => {},
  }));
  assert.equal(secondDestroyed, 1);
  assert.equal(secondUnsub, 1);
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
