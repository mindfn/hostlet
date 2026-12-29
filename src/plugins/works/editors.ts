import { HttpError } from 'hostlet/sdk';
import type { FileEditor } from 'hostlet/sdk';

function textOf(bytes: Buffer): string {
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    if (!text.includes('\0')) return text;
  } catch {
    // Decoding an arbitrary existing file is the format boundary.
  }
  throw new HttpError(415, '只能编辑 UTF-8 文本');
}

export const textEditor: FileEditor = {
  read: (bytes) => ({ format: 'text', text: textOf(bytes) }),
  apply(bytes, { text }) {
    const original = textOf(bytes);
    if (text === original.replace(/\r\n?/g, '\n')) return bytes;
    const breaks = original.match(/\r\n|\r|\n/g);
    const eol = breaks?.[0];
    if (eol && eol !== '\n' && breaks.every((part) => part === eol)) text = text.replace(/\r\n?|\n/g, eol);
    const bom = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? '\uFEFF' : '';
    return Buffer.from(bom + text);
  },
};
