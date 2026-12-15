import { isStrongToken, tokenize } from 'hostlet/sdk';
import type { MemoryDoc } from 'hostlet/sdk';

export { isStrongToken, tokenize };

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
