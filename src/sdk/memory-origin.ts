import { address } from '../core/address.ts';
import { parseResource, topicPathResource } from '../core/resource.ts';
import type { ResourceRef } from '../core/resource.ts';
import type { MemoryOrigin, MemoryRange, MemoryWhere, NoteSource } from './contracts.ts';

export const MEMORY_ARTIFACT_MAX_DEPTH = 3;
export const MEMORY_SKIPPED_ARTIFACT_DIRS = new Set(['__pycache__', 'node_modules']);
export const isMemoryDocumentFile = (name: string) => !name.startsWith('.') && /^[^/\\]+\.(md|txt)$/i.test(name);
export const isMemoryArtifactDir = (name: string) => !!name && !name.startsWith('.') && !/[/\\]/.test(name) && !MEMORY_SKIPPED_ARTIFACT_DIRS.has(name);
export function isMemoryArtifact(path: string): boolean {
  if (!path.startsWith('artifacts/')) return false;
  const parts = path.slice('artifacts/'.length).split('/');
  if (parts.length > MEMORY_ARTIFACT_MAX_DEPTH + 1) return false;
  const file = parts.pop()!;
  return isMemoryDocumentFile(file) && parts.every(isMemoryArtifactDir);
}

/** Only the corpus assigns document IDs. An unqualified path can match several topics. */
export function memoryDocumentKey(query: string): { id: string } | { path: string } | undefined {
  if (/^top_[\w-]+$/.test(query)) return { id: 'topic:' + query };
  if (/^(msg|note)_[\w-]+$/.test(query) || /^(topic|page|file):/.test(query)) return { id: query };
  if (query.startsWith('res:')) {
    const ref = parseResource(query);
    if (ref?.kind !== 'topic') return;
    const id = resourceId(ref.topicId, ref.path);
    return id ? { id } : undefined;
  }
  const path = query.replace(/^\.\//, '');
  if (isMemoryArtifact(path)) return { path };
}

export const memoryFileId = (topicId: string, path: string) => 'file:' + topicId + ':' + path;
export const memorySummaryId = (topicId: string) => 'page:' + topicId + ':summary';

function resourceId(topicId: string, path: string) {
  if (path === 'summary.md') return memorySummaryId(topicId);
  return isMemoryArtifact(path) ? memoryFileId(topicId, path) : undefined;
}

function resourceUrl(topicId: string, resource: ResourceRef, heading?: string) {
  const source = { resource, ...(heading ? { locator: { text: heading } } : {}) };
  const encoded = encodeURIComponent(JSON.stringify(source)).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16));
  return '#' + address.topic(topicId) + '?source=' + encoded;
}

export function originOf({ topicId, messageId, doc }: NoteSource, rowAddresses?: Record<string, string>): MemoryOrigin {
  if (!topicId) return { topicId, url: '#memory' };
  if (messageId) return { topicId, messageId, url: '#' + address.message(topicId, messageId) };
  if (doc) {
    const resource = topicPathResource(topicId, doc);
    return { topicId, doc, resource, url: resourceUrl(topicId, resource) };
  }
  return { topicId, url: '#' + address.topic(topicId), ...(rowAddresses ? { rowAddresses } : {}) };
}

export function resolveSource({ topicId, messageId, doc }: NoteSource) {
  if (!topicId || (messageId !== undefined && doc !== undefined)) return;
  if (messageId && /^msg_[\w-]+$/.test(messageId)) {
    return { id: messageId, origin: originOf({ topicId, messageId }) };
  }
  if (!doc) return;
  // A pasted result label may carry a section and its original line interval.
  const part = /^(.*?)(?: §(.+?))? L(\d+)(?:[–-]L?(\d+))?$/.exec(doc);
  let path = part?.[1] ?? doc;
  if (path.startsWith('res:')) {
    const ref = parseResource(path);
    if (ref?.kind !== 'topic' || ref.topicId !== topicId) return;
    path = ref.path;
  }
  const id = resourceId(topicId, path);
  if (!id) return;
  const origin = originOf({ topicId, doc: path });
  if (part) {
    const line = Number(part[3]), endLine = Number(part[4] ?? part[3]);
    if (!Number.isSafeInteger(line) || !Number.isSafeInteger(endLine) || line < 1 || endLine < line) return;
    origin.range = { line, endLine, heading: part[2] };
    if (part[2]) origin.url = resourceUrl(topicId, origin.resource!, part[2]);
  }
  return { id, origin };
}

export function whereOf(origin: MemoryOrigin, range: MemoryRange | undefined = origin.range, query?: string): MemoryWhere {
  const { topicId, messageId, doc, rowAddresses, resource, url } = origin;
  if (query && rowAddresses && Object.hasOwn(rowAddresses, query)) return { url: '#' + rowAddresses[query], label: query };
  if (resource && topicId && doc) {
    const label = doc + (range ? (range.heading ? ' §' + range.heading : '') +
      ' L' + range.line + (range.endLine !== range.line ? '–L' + range.endLine : '') : '');
    return { topicId, resource, url: range?.heading && range.heading !== origin.range?.heading ? resourceUrl(topicId, resource, range.heading) : url, label, file: doc, ...range };
  }
  return { url, label: url, ...(topicId ? { topicId } : {}), ...(messageId ? { messageId } : {}) };
}
