// Electron 45 exposes ClipboardItems, not readImage(). On macOS a file URL alongside
// a bitmap can hide image/png from Chromium while the native TIFF is still present.
import { execFile } from 'node:child_process';

const maxBytes = 100 * 1024 * 1024;
const tiffTypes = [
  'electron application/osclipboard;format="NeXT TIFF v4.0 pasteboard type"',
  'electron application/osclipboard;format="public.tiff"',
];

// Use AppKit's decoder for TIFF. Only the image goes through the pipes, never a filename or script argument.
const convert = `
ObjC.import('AppKit');
const input = $.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile;
const rep = $.NSBitmapImageRep.imageRepWithData(input);
if (!rep || !rep.pixelsWide || !rep.pixelsHigh || rep.pixelsWide * rep.pixelsHigh > 40000000) throw Error('Invalid image');
const png = rep.representationUsingTypeProperties($.NSPNGFileType, $({}));
$.NSFileHandle.fileHandleWithStandardOutput.writeData(png);
`;
function tiffToPng(bytes) {
  return new Promise((resolve, reject) => {
    const child = execFile('/usr/bin/osascript', ['-l', 'JavaScript', '-e', convert],
      { encoding: 'buffer', timeout: 5000, maxBuffer: maxBytes }, (error, out) => {
        if (error) reject(error);
        else resolve(out.buffer.slice(out.byteOffset, out.byteOffset + out.byteLength));
      });
    child.stdin.on('error', reject);
    child.stdin.end(new Uint8Array(bytes));
  });
}

export async function readPasteImage(clipboard) {
  const items = await clipboard.read();
  const types = ['image/png', 'image/jpeg'];
  if (process.platform === 'darwin') types.push(...tiffTypes);
  for (const type of types) {
    const item = items.find(candidate => candidate.types.includes(type));
    if (!item) continue;
    const blob = await item.getType(type);
    if (!blob.size || blob.size > maxBytes) continue;
    const bytes = await blob.arrayBuffer();
    const header = Buffer.from(bytes).subarray(0, 8).toString('hex');
    if (type === 'image/png' && header === '89504e470d0a1a0a') return { type, bytes };
    if (type === 'image/jpeg' && header.startsWith('ffd8ff')) return { type, bytes };
    if (tiffTypes.includes(type) && /^(49492a00|4d4d002a)/.test(header)) {
      return { type: 'image/png', bytes: await tiffToPng(bytes) };
    }
  }
  return null;
}
