import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
// @ts-expect-error The desktop shell is plain JavaScript without types.
import { readPasteImage } from '../packages/desktop/paste-image.mjs';

test('desktop image access is limited to one fresh trusted paste in the focused composer', () => {
  const listeners = new Map<string, (event?: object) => void>();
  const listen = (type: string, handler: (event?: object) => void) => listeners.set(type, handler);
  const calls: unknown[][] = [];
  let now = 20, focused = true;
  let bridge!: { pasteImage: (time: number) => unknown };
  const preload = readFileSync(new URL('../packages/desktop/preload.cjs', import.meta.url), 'utf8');
  runInNewContext(preload, {
    window: { addEventListener: listen }, navigator: { clipboard: { addEventListener: listen } },
    document: { hasFocus: () => focused }, performance: { now: () => now },
    require: () => ({
      contextBridge: { exposeInMainWorld: (_key: string, api: typeof bridge) => { bridge = api; } },
      ipcRenderer: { invoke: (...args: unknown[]) => calls.push(args) },
    }),
  });
  const file = { type: '' };
  const data = { files: [file], items: [], types: ['Files'], getData: () => '' };
  const paste = (overrides = {}) => listeners.get('paste')!({
    target: { id: 'hl-input' }, timeStamp: 20, isTrusted: true, clipboardData: data, ...overrides,
  });
  const read = () => bridge.pasteImage(20);
  assert.equal(read(), null);
  for (const overrides of [
    { isTrusted: false }, { target: { id: 'search' } }, { target: { id: 'hl-input', disabled: true } },
    { clipboardData: { ...data, files: [file, file] } },
    { clipboardData: { ...data, files: [{ type: 'text/plain' }] } },
    { clipboardData: { ...data, files: [], types: ['text/plain', 'image/png'], getData: () => 'text' } },
  ]) {
    paste(overrides);
    assert.equal(read(), null);
  }
  for (const event of ['copy', 'cut', 'blur', 'clipboardchange']) {
    paste();
    listeners.get(event)!();
    assert.equal(read(), null);
  }
  paste();
  focused = false;
  assert.equal(read(), null);
  focused = true;
  now = 1021;
  assert.equal(read(), null);
  now = 20;
  paste();
  assert.equal(bridge.pasteImage(19), null);
  read();
  assert.equal(read(), null);
  assert.deepEqual(calls, [['desktop:paste-image']]);
});

test('the desktop reader only takes image bytes, preferring PNG and skipping empty or oversized payloads', async () => {
  const png = Buffer.from('89504e470d0a1a0a', 'hex');
  const jpeg = Buffer.from('ffd8ffe0', 'hex');
  const formats = new Map<string, Blob>([
    ['text/uri-list', new Blob(['file:///private/photo'])],
    ['image/jpeg', new Blob([jpeg])], ['image/png', new Blob([png])],
  ]);
  const read = () => readPasteImage({ read: async () => [{
    types: [...formats.keys()],
    getType: async (type: string) => {
      assert.ok(type.startsWith('image/'));
      return formats.get(type);
    },
  }] });
  const image = await read();
  assert.equal(image.type, 'image/png');
  assert.deepEqual(Buffer.from(image.bytes), png);
  formats.set('image/png', new Blob([]));
  assert.equal((await read()).type, 'image/jpeg');
  formats.set('image/jpeg', new Blob(['not an image']));
  formats.set('image/png', { size: 100 * 1024 * 1024 + 1 } as Blob);
  assert.equal(await read(), null);
});

test('macOS converts a native TIFF alongside a file URL without reading the file', { skip: process.platform !== 'darwin' }, async () => {
  // One uncompressed grayscale pixel. Each TIFF directory entry is tag, type, count and value.
  const tiff = Buffer.alloc(123);
  tiff.write('II');
  tiff.writeUInt16LE(42, 2);
  tiff.writeUInt32LE(8, 4);
  const tags = [[256, 1], [257, 1], [258, 8], [259, 1], [262, 1], [273, 122], [277, 1], [278, 1], [279, 1]];
  tiff.writeUInt16LE(tags.length, 8);
  tags.forEach(([tag, value], i) => {
    const offset = 10 + 12 * i;
    tiff.writeUInt16LE(tag, offset);
    tiff.writeUInt16LE(tag === 273 ? 4 : 3, offset + 2);
    tiff.writeUInt32LE(1, offset + 4);
    tiff.writeUInt32LE(value, offset + 8);
  });
  const format = 'electron application/osclipboard;format="NeXT TIFF v4.0 pasteboard type"';
  const image = await readPasteImage({ read: async () => [{
    types: ['text/uri-list', format],
    getType: async (type: string) => { assert.equal(type, format); return new Blob([tiff]); },
  }] });
  const png = Buffer.from(image.bytes);
  assert.equal(image.type, 'image/png');
  assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [1, 1]);
});
