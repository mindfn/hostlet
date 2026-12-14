import type { MemoryDoc } from 'hostlet/sdk';

const segmenter = new Intl.Segmenter('zh-CN', { granularity: 'word' });
const stopwords = new Set((
  'a an and are as at be by for from how i in is it me of on or that the this to was were what with you ' +
  '的 了 与 和 及 在 把 为 是 有 用 请 我 你 它 这 那 这个 那个 什么 怎么 如何 是否 可以'
).split(' '));
const identifiers = /(?:[\w.-]+\/)+[^\s/\x60<>"#?[\]()]+\.(?:md|txt)(?![\p{L}\p{N}_.-])|[a-z0-9]+(?:[._-][a-z0-9]+)+/giu;

function words(text: string): string[] {
  const result: string[] = [];
  for (const word of segmenter.segment(text)) {
    if (word.isWordLike && !stopwords.has(word.segment)) result.push(word.segment);
  }
  return result;
}

export function tokenize(text: string, expandIdentifiers = false): string[] {
  text = text.normalize('NFC').toLowerCase();
  const tokens: string[] = [];
  const aliases: string[] = [];
  let start = 0;
  for (const match of text.matchAll(identifiers)) {
    for (const word of words(text.slice(start, match.index))) tokens.push(word);
    tokens.push(match[0]);
    if (expandIdentifiers) {
      for (const alias of words(match[0].replace(/[._/-]/g, ' '))) aliases.push(alias);
    }
    start = match.index + match[0].length;
  }
  return tokens.concat(words(text.slice(start)), aliases);
}

export function isStrongToken(token: string): boolean {
  if (/^(?:F|ADR|LL|KD|TD|AC|HW)-?\d+[a-zA-Z]?$/i.test(token)) return true;
  if (/^(?:top|msg|plan|note)_[\w-]+$/i.test(token)) return true;
  if (/^Phase[A-Z]$/i.test(token)) return true;
  if (/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(token)) return true;
  return token.length >= 4;
}

export function entitiesOf(doc: MemoryDoc): string[] {
  const names = [...doc.tags];
  if (doc.kind === 'topic' || doc.kind === 'file') names.push(doc.title);
  if (doc.kind === 'message' || doc.kind === 'note') names.push(doc.who);
  for (const match of doc.text.matchAll(/(?<!\x60)\x60([\p{L}\p{N}_][\p{L}\p{N}._/-]*)\x60(?!\x60)/gu)) {
    names.push(match[1]!);
  }
  const entities = names.filter((name) => name.length <= 100).map((name) => tokenize(name).join(' '));
  return [...new Set(entities.filter((name) => /\p{L}/u.test(name) && (name.length >= 3 || /^\p{Script=Han}{2}$/u.test(name))))];
}

export type Passage = { heading: string; line: number; endLine: number; body: string };

export function passagesOf(doc: MemoryDoc): Passage[] {
  const lines = doc.text.split(/\r?\n/);
  const passages: Passage[] = [];
  let start = 0;
  let heading = '';
  function append(end: number) {
    while (end > start && !lines[end - 1]!.trim()) end--;
    if (end > start) passages.push({ heading, line: start + 1, endLine: end, body: lines.slice(start, end).join('\n') });
  }

  if (doc.kind === 'file' && /\.md$/i.test(doc.origin.doc ?? '')) {
    let fence = '';
    for (const [i, line] of lines.entries()) {
      const marker = line.match(/^ {0,3}(\x60{3,}|~{3,})(.*)$/);
      if (fence) {
        if (marker && marker[1]![0] === fence[0] && marker[1]!.length >= fence.length && !marker[2]!.trim()) fence = '';
        continue;
      }
      if (marker) {
        fence = marker[1]!;
        continue;
      }
      const title = line.match(/^ {0,3}#{1,3}[ \t]+(.+?)[ \t]*$/)?.[1];
      if (!title) continue;
      append(i);
      start = i;
      heading = title.replace(/[ \t]+#+$/, '');
    }
  }
  append(lines.length);
  if (!passages.length) passages.push({ heading: '', line: 1, endLine: 1, body: '' });
  return passages;
}

export function sentences(text: string): string[] {
  return text.split(/[。！？!?；;\n]+|\.(?=\s|$)/);
}

export function excerptNear(text: string, tokens: string[]): string {
  if (text.length <= 300) return text;
  const lower = text.toLowerCase();
  const at = tokens.map((token) => lower.indexOf(token)).find((i) => i >= 0) ?? 0;
  if (at < 230) return text;
  let start = at - 65;
  if (/[\uDC00-\uDFFF]/.test(text.charAt(start))) start--;
  return '…' + text.slice(start);
}
