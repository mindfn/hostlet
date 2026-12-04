import JSZip from 'jszip';
import { Parser } from 'saxen';
import { HttpError } from 'hostlet/sdk';
import type { FileEditor, WordParagraph } from 'hostlet/sdk';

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
  apply(bytes, { text, runs }) {
    if (text === undefined || runs !== undefined) throw new HttpError(400, '需要完整的源文本');
    const original = textOf(bytes);
    if (text === original.replace(/\r\n?/g, '\n')) return bytes;
    const breaks = original.match(/\r\n|\r|\n/g);
    const eol = breaks?.[0];
    if (eol && eol !== '\n' && breaks.every((part) => part === eol)) text = text.replace(/\r\n?|\n/g, eol);
    const bom = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? '\uFEFF' : '';
    return Buffer.from(bom + text);
  },
};

const WORD = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const STRICT_WORD = 'http://purl.oclc.org/ooxml/wordprocessingml/main';
type Span = { start: number; end: number; text: string; replacement: (value: string) => string };
const xmlText = (value: string) => value.replace(/[&<>]/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[char]!);

function wordBody(xml: string) {
  const offsets = [0, ...Array.from(xml.matchAll(/\r\n|\r|\n/g), (line) => line.index + line[0].length)];
  const position = ({ line, column }: { line: number; column: number }) => offsets[line]! + column;
  const parser = new Parser();
  parser.ns({ [WORD]: 'w', [STRICT_WORD]: 'w' });
  const paragraphs: WordParagraph[] = [], spans: Span[] = [];
  const stack: { paragraph: WordParagraph; tag: string; start: number }[] = [];
  let inBody = false, tableCells = 0;
  let run: { start: number; tag: string; text: string } | undefined;
  const add = (span: Span) => {
    const paragraph = stack.at(-1)!.paragraph;
    paragraph.runs.push({ index: spans.length, text: span.text });
    spans.push(span);
  };
  const preserveSpace = (tag: string) => {
    const space = /\sxml:space\s*=\s*(["'])[^"']*\1/.exec(tag);
    return space ? tag.replace(space[0], ' xml:space="preserve"') : tag.slice(0, -1) + ' xml:space="preserve">';
  };
  const qualified = (tag: string) => /^<([^\s/>]+)/.exec(tag)![1]!;
  parser.on('openTag', (name, _attrs, _decode, _empty, context) => {
    if (name === 'w:body') inBody = true;
    if (!inBody) return;
    if (name === 'w:tc') tableCells++;
    if (name === 'w:p') {
      const at = context();
      const paragraph = { table: tableCells > 0, runs: [] };
      paragraphs.push(paragraph);
      stack.push({ paragraph, tag: at.data, start: position(at) });
    }
    if (name === 'w:t' && stack.length) {
      const at = context();
      run = { start: position(at), tag: at.data, text: '' };
    }
  });
  parser.on('text', (text, decode) => { if (run) run.text += decode(text); });
  parser.on('cdata', (text) => { if (run) run.text += text; });
  parser.on('closeTag', (name, _decode, empty, context) => {
    if (!inBody) return;
    if (name === 'w:t' && run) {
      const { start, tag, text } = run;
      const end = empty ? start + tag.length : position(context());
      const open = empty ? tag.replace(/\s*\/>$/, '>') : tag;
      add({ start, end, text, replacement: (value) =>
        (/^\s|\s$/.test(value) ? preserveSpace(open) : open) + xmlText(value) + (empty ? '</' + qualified(tag) + '>' : '') });
      run = undefined;
    }
    if (name === 'w:p') {
      const { paragraph, tag, start } = stack.at(-1)!;
      if (!paragraph.runs.length) {
        const end = empty ? start + tag.length : position(context());
        const prefix = qualified(tag).slice(0, -1);
        add({ start: empty ? start : end, end, text: '', replacement: (value) => {
          const textRun = `<${prefix}r><${prefix}t xml:space="preserve">${xmlText(value)}</${prefix}t></${prefix}r>`;
          return empty ? tag.replace(/\s*\/>$/, '>') + textRun + '</' + qualified(tag) + '>' : textRun;
        } });
      }
      stack.pop();
    }
    if (name === 'w:tc') tableCells--;
    if (name === 'w:body') inBody = false;
  });
  parser.parse(xml);
  return { paragraphs, spans };
}

async function wordFile(bytes: Buffer) {
  try {
    const zip = await JSZip.loadAsync(bytes);
    const types = await zip.file('[Content_Types].xml')?.async('string');
    if (!types) throw new Error('missing content types');
    let part: string | undefined;
    const parser = new Parser();
    parser.ns({ 'http://schemas.openxmlformats.org/package/2006/content-types': 'ct' });
    parser.on('openTag', (name, attributes, decode) => {
      if (name !== 'ct:Override') return;
      const { ContentType, PartName } = attributes();
      if (ContentType === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml' && PartName) {
        part = decode(PartName).replace(/^\//, '');
      }
    });
    parser.parse(types);
    const xml = part && await zip.file(part)?.async('string');
    if (!part || !xml) throw new Error('missing Word main part');
    const body = wordBody(xml);
    if (!body.paragraphs.length) throw new Error('missing Word paragraphs');
    return { zip, part, xml, ...body };
  } catch {
    throw new HttpError(415, '无法编辑这个 DOCX 的正文');
  }
}

export const wordEditor: FileEditor = {
  async read(bytes) {
    return { format: 'docx', paragraphs: (await wordFile(bytes)).paragraphs };
  },
  async apply(bytes, { text, runs }) {
    if (text !== undefined || runs === undefined) throw new HttpError(400, '需要 DOCX 正文改动');
    const { zip, part, xml, spans } = await wordFile(bytes);
    const changes = new Map<Span, string>();
    for (const { index, text } of runs) {
      const span = spans[index];
      if (!span || changes.has(span) || /[\u0000-\u001F\uFFFE\uFFFF]/u.test(text) || /[\uD800-\uDFFF]/u.test(text)) {
        throw new HttpError(400, 'DOCX 正文片段或文字无效');
      }
      if (text !== span.text) changes.set(span, text);
    }
    if (!changes.size) return bytes;
    let content = '', cursor = 0;
    for (const [span, value] of [...changes].sort(([a], [b]) => a.start - b.start)) {
      content += xml.slice(cursor, span.start) + span.replacement(value);
      cursor = span.end;
    }
    zip.file(part, content + xml.slice(cursor), { createFolders: false });
    return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
  },
};
