import { stripVTControlCharacters } from 'node:util';
import type { InstanceEvent, Part } from './types.ts';

export function cleanExternalText(text: string): string {
  return stripVTControlCharacters(text).replace(/\r\n?|[\u2028\u2029]/gu, '\n')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\p{Bidi_Control}\u200B\u2063\u206A-\u206F\uFEFF]/gu, '');
}

export function shorten(text: string, limit: number): string {
  const points = [...text.slice(0, limit * 2 + 1)];
  return points.length <= limit ? text : points.slice(0, limit - 1).join('') + '…';
}

function fitBytes(text: string, limit: number): string {
  const bytes = Buffer.from(text);
  if (bytes.length <= limit) return text;
  const ellipsis = '…';
  let end = limit - Buffer.byteLength(ellipsis);
  if (end < 0) return '';
  while ((bytes[end]! & 0xc0) === 0x80) end--;
  return bytes.toString('utf8', 0, end) + ellipsis;
}

function excerptLabel(text: string | undefined): string {
  return typeof text === 'string' ? shorten(cleanExternalText(text).replace(/\s+/gu, ' ').trim(), 160) : '';
}

function excerptUrl(value: string | undefined): string | undefined {
  const limit = 2048;
  if (typeof value !== 'string' || value.length > limit) return;
  const url = URL.parse(value);
  if (url && (url.protocol === 'https:' || url.protocol === 'http:') &&
      !url.username && !url.password && url.href.length <= limit && cleanExternalText(value) === value) return url.href;
}

/** Normalize external text before storing or projecting it. Keep the rest of the message in order. */
export function cleanIncomingParts(parts: Part[], external: boolean): Part[] {
  let remaining = 2500, excerpts = 0;
  return parts.flatMap((part): Part[] => {
    if (part.type !== 'excerpt') {
      return [external && part.type === 'text' ? { ...part, text: cleanExternalText(part.text) } : part];
    }
    if (!remaining || excerpts >= 10 || typeof part.text !== 'string') return [];
    const text = fitBytes(shorten(cleanExternalText(part.text).trim(), 500), remaining);
    if (!text) return [];
    remaining -= Buffer.byteLength(text);
    excerpts++;
    const title = excerptLabel(part.title), author = excerptLabel(part.author), url = excerptUrl(part.url);
    return [{ type: 'excerpt', text, ...(title && { title }), ...(author && { author }), ...(url && { url }) }];
  });
}

export const EXCERPT_MARK = '[external excerpt]';
/** All text-only readers write each excerpt as a single line of JSON after the ordinary body. */
export function withExcerpts(message: { parts: Part[] }, body: string): string {
  const quotes = message.parts.flatMap((part) => part.type === 'excerpt'
    ? [EXCERPT_MARK + ' ' + JSON.stringify({ title: part.title, author: part.author, url: part.url, text: part.text })]
    : []);
  return quotes.length ? [body, ...quotes].join('\n') : body;
}

/**
 * Put one event of a turn into the parts of its reply, in the order things arrived. Returns which part changed
 * and, when text only grew, by what; nothing for events that are not content.
 */
export function foldEvent(parts: Part[], event: InstanceEvent, startText = false): { index: number; delta?: string } | undefined {
  switch (event.type) {
    case 'text':
    case 'thinking': {
      if (!event.delta) return undefined;
      const last = parts.at(-1);
      if (!startText && last?.type === event.type) {
        last.text += event.delta;
        return { index: parts.length - 1, delta: event.delta };
      }
      // Keep the whitespace inside a piece, without starting one for whitespace alone.
      const text = event.delta.replace(/^\s+/, '');
      if (!text) return undefined;
      parts.push({ type: event.type, text });
      return { index: parts.length - 1 };
    }
    case 'tool': {
      let index = parts.findIndex((p) => p.type === 'tool' && p.id === event.id);
      if (index < 0) index = parts.push({ type: 'tool', id: event.id, name: event.name ?? 'tool', status: 'running' }) - 1;
      const part = parts[index] as Extract<Part, { type: 'tool' }>;
      if (event.name) part.name = event.name;
      if (event.agent) part.agent = true;
      if (event.kind) part.kind = event.kind;
      if (event.input !== undefined) part.input = event.input;
      if (event.output !== undefined) part.output = event.output;
      if (event.phase === 'end') part.status = event.failed ? 'failed' : 'done';
      return { index };
    }
    default:
      return undefined;
  }
}

/** What a reply says: its text pieces, without the thinking and the tool calls between them. */
export const textOf = (parts: readonly Part[]) => parts.flatMap((p) => p.type === 'text' ? [p.text.trim()] : []).filter(Boolean).join('\n\n');

export type StepSummary = { count: number; tools: number; failed: number };

/** Execution-only parts (tool calls and thinking) that live in turn traces rather than the dialogue channel. */
export const isStepPart = (part: Part): boolean => part.type === 'tool' || part.type === 'thinking';

/** Keep only dialogue and structured parts persisted on channel messages. */
export const dialogueParts = (parts: readonly Part[]): Part[] => parts.filter((part) => !isStepPart(part));

export function normalizeSteps(steps?: StepSummary): StepSummary | undefined {
  if (!steps || steps.count <= 0) return undefined;
  return { count: steps.count, tools: steps.tools, failed: steps.failed };
}

export function addStepSummary(a?: StepSummary, b?: StepSummary): StepSummary | undefined {
  const count = (a?.count ?? 0) + (b?.count ?? 0);
  if (count <= 0) return undefined;
  return { count, tools: (a?.tools ?? 0) + (b?.tools ?? 0), failed: (a?.failed ?? 0) + (b?.failed ?? 0) };
}

/** A history row needs a count, while the execution view can read the original steps. */
export function stepSummary(parts: readonly Part[]): StepSummary {
  let count = 0, tools = 0, failed = 0;
  for (const part of parts) {
    if (part.type === 'thinking') count++;
    if (part.type === 'tool') {
      count++;
      tools++;
      if (part.status === 'failed') failed++;
    }
  }
  return { count, tools, failed };
}
