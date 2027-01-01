import { closeSync, openSync, readSync } from 'node:fs';
import { extname } from 'node:path';
import { fileMime } from 'hostlet/sdk';
import type {
  Locator, OpenTarget, ResolvedResource, ResourceRef, ResourceView, ViewerCapabilities, ViewerRegistration,
} from 'hostlet/sdk';
import { textEditor, wordEditor, xlsxEditor } from './editors.ts';

export const TEXT_LIMIT = 400_000;
const BINARY_PROBE_LIMIT = 8192;
export function readText(file: string, limit = TEXT_LIMIT): Buffer {
  const fd = openSync(file, 'r');
  const buffer = Buffer.allocUnsafe(limit);
  try { return buffer.subarray(0, readSync(fd, buffer)); }
  finally { closeSync(fd); }
}

function readTextFd(fd: number, limit = TEXT_LIMIT): Buffer {
  const buffer = Buffer.allocUnsafe(limit);
  return buffer.subarray(0, readSync(fd, buffer, 0, limit, 0));
}

const viewerUrl = (topicId: string, resource: ResourceRef, locator?: Locator) =>
  '/works/view.html?' + new URLSearchParams({ topic: topicId, resource, ...(locator ? { locator: JSON.stringify(locator) } : {}) });

function builtin(renderer: string, inline?: OpenTarget['inline']): ViewerRegistration['open'] {
  return ({ resource }, { topicId, locator }) => ({
    url: viewerUrl(topicId, resource), frame: true, renderer, inline,
    ...(locator ? { initialUrl: viewerUrl(topicId, resource, locator) } : {}),
  });
}

const opening = { actions: ['open'] };
const selecting = { annotatable: true, actions: ['open', 'goto', 'select'] };
const reading = { ...selecting, link: ['scroll'] };
const media = { annotatable: true, actions: ['open', 'goto', 'play', 'pause'], link: ['playback'] };
const text = builtin('text', 'text');
const html = builtin('html', 'text');
const officeFormats = [
  { id: 'word', match: { exts: ['docx'] }, capabilities: reading, editor: wordEditor, open: builtin('docx') },
  { id: 'presentation', match: { exts: ['pptx'] }, capabilities: { ...selecting, link: ['page'] }, open: builtin('pptx') },
  { id: 'excel', match: { exts: ['xlsx'] }, capabilities: reading, editor: xlsxEditor, open: builtin('xlsx') },
];
export function isOfficePath(path: string): boolean {
  const ext = extname(path).slice(1).toLowerCase();
  return officeFormats.some(({ match }) => match.exts.includes(ext));
}
const formats: ViewerRegistration[] = [
  { id: 'image', match: { mime: ['image/*'] }, capabilities: opening, open: builtin('image', 'image') },
  { id: 'markdown', match: { exts: ['md', 'markdown'] }, capabilities: reading, editor: textEditor, open: builtin('markdown', 'text') },
  { id: 'html', match: { exts: ['html', 'htm'] }, capabilities: selecting, open: (r, ctx) => {
    const { locator } = ctx;
    const target = html(r, ctx);
    const renderedLocation = locator?.view === 'preview' || !locator?.view && locator?.text?.trim() && !locator.range;
    return renderedLocation && r.url?.startsWith('/p/') ? { ...target, previewUrl: r.url } : target;
  } },
  { id: 'text', match: { exts: ['txt', 'json'] }, capabilities: reading, editor: textEditor, open: text },
  { id: 'pdf', match: { exts: ['pdf'] }, capabilities: reading, open: builtin('pdf') },
  { id: 'audio', match: { exts: ['mp3', 'wav', 'm4a', 'ogg'] }, capabilities: media, open: builtin('audio') },
  { id: 'video', match: { exts: ['mp4', 'webm', 'mov'] }, capabilities: media, open: builtin('video') },
  ...officeFormats,
  { id: 'csv', match: { exts: ['csv'] }, capabilities: reading, open: builtin('csv') },
  { id: 'tsv', match: { exts: ['tsv'] }, capabilities: reading, open: builtin('tsv') },
  { id: 'commit', match: { kinds: ['commit'] }, capabilities: reading, open: builtin('commit') },
  { id: 'note', match: { kinds: ['note'] }, capabilities: reading, open: builtin('note') },
  { id: 'link', match: { kinds: ['link'] }, capabilities: opening, open: (r) => ({ url: r.url! }) },
];
const binary = builtin('binary', 'binary');
const fallbackText: ViewerRegistration = { id: 'text', match: {}, capabilities: reading, editor: textEditor, open: text };
const fallbackBinary: ViewerRegistration = { id: 'binary', match: {}, capabilities: opening, open: binary };

export const BUILTIN_VIEWERS: readonly ViewerRegistration[] = formats;

export function viewers(registered: () => readonly ViewerRegistration[]) {
  const match = (kind: ResolvedResource['kind'], path?: string) => {
    const ext = path && extname(path).slice(1).toLowerCase();
    const mime = path && fileMime(path).split(';', 1)[0];
    let best: ViewerRegistration | undefined;
    for (const candidate of registered()) {
      const { kinds, exts, mime: types } = candidate.match;
      if (kinds && !kinds.includes(kind)) continue;
      if (exts && (!ext || !exts.includes(ext))) continue;
      if (types && (!mime || !types.some((type) => mime === type || (type.endsWith('/*') && mime.startsWith(type.slice(0, -1)))))) continue;
      if (!best || (candidate.priority ?? 0) > (best.priority ?? 0)) best = candidate;
    }
    return best;
  };
  const choose = (r: ResolvedResource) => match(r.kind, r.path) ??
    (readText(r.path!, BINARY_PROBE_LIMIT).includes(0) ? fallbackBinary : fallbackText);

  return {
    match,
    editor: (r: ResolvedResource) => choose(r).editor,
    /* Both fallback viewers open the same viewer URL in a frame, so listings do not need to sniff file bytes. */
    openTarget(r: ResolvedResource, ctx: { topicId: string; locator?: Locator }): OpenTarget {
      return (match(r.kind, r.path) ?? fallbackText).open(r, ctx);
    },
    open(r: ResolvedResource, ctx: { topicId: string; locator?: Locator; canEdit?: boolean }): ResourceView {
      const viewer = choose(r);
      return {
        resource: r.resource, title: r.title, content: r.content, url: r.url, text: r.text,
        reveal: r.kind === 'file',
        launch: r.kind === 'file' && !!r.path && isOfficePath(r.path),
        capabilities: { ...viewer.capabilities, editable: !!(ctx.canEdit && (viewer.editor || viewer.capabilities.editable)) },
        open: viewer.open(r, ctx),
      };
    },
  };
}

const builtinRegistry = viewers(() => BUILTIN_VIEWERS);

export function matchBuiltinFileViewer(path: string, fd?: number): { renderer: string; link?: ViewerCapabilities['link'] } {
  const matched = builtinRegistry.match('file', path);
  const viewer = matched ?? ((fd !== undefined ? readTextFd(fd, BINARY_PROBE_LIMIT) : readText(path, BINARY_PROBE_LIMIT)).includes(0) ? fallbackBinary : fallbackText);
  const open = viewer.open(
    { resource: 'res:topic/local/file', kind: 'file', path, title: '', content: '' },
    { topicId: 'local' },
  );
  return {
    renderer: open.renderer ?? 'text',
    ...(viewer.capabilities.link ? { link: viewer.capabilities.link } : {}),
  };
}
