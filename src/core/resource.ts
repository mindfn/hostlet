import { sep } from 'node:path';
import { HttpError } from './entry.ts';

export type ResourceRef = `res:topic/${string}/${string}` | `res:ref/${string}/${string}` | `res:work/${string}/${string}`;
export type ResourceChange = { topicId: string; resource: ResourceRef; entry?: { path: string; nextPath?: string } } &
  ({ kind: 'created' | 'updated' | 'deleted' | 'retention' } | { kind: 'moved'; nextResource: ResourceRef });

declare module '../runtime/runtime.ts' {
  interface Events {
    /** A file, folder or registered work of a topic was made, changed, moved or removed, whoever did it. */
    'resource.changed': ResourceChange;
  }
}
export type ResourceLocation =
  | { kind: 'topic'; topicId: string; path: string }
  | { kind: 'ref'; refId: string; path: string }
  | { kind: 'work'; topicId: string; workId: string };

export const encodedPath = (path: string) => path.split('/').map(encodeURIComponent).join('/');
export const topicPathResource = (topicId: string, path: string): ResourceRef => `res:topic/${topicId}/${encodedPath(path)}`;
/** A topic's formal outputs live in `artifacts/`; storage cleanup never scans it. */
export const topicResource = (topicId: string, path: string): ResourceRef => topicPathResource(topicId, 'artifacts/' + path);
export const inTopicArtifacts = (topicId: string, resource: ResourceRef) => resource.startsWith(`res:topic/${topicId}/artifacts/`);
export const refResource = (refId: string, path: string): ResourceRef => `res:ref/${refId}/${encodedPath(path)}`;
export const workResource = (topicId: string, workId: string): ResourceRef => `res:work/${topicId}/${encodeURIComponent(workId)}`;

export const resourceWithin = (resource: string, parent: ResourceRef) =>
  resource === parent || resource.startsWith(parent.endsWith('/') ? parent : parent + '/');

/** Decode canonical resource addresses, rejecting ambiguous paths before any file lookup. */
export function parseResource(resource: string): ResourceLocation | undefined {
  const [prefix, owner, ...rest] = resource.split('/');
  if (!owner || !/^[\w-]+$/.test(owner)) return;
  if (!rest.length || (prefix === 'res:work' && rest.length !== 1)) return;
  let parts: string[];
  try {
    parts = rest.map(decodeURIComponent);
    if (parts.some((part, i) => encodeURIComponent(part) !== rest[i] || part.includes('/') || part.includes('\0') ||
      (sep === '\\' && part.includes('\\')) || part === '.' || part === '..' || (!part && parts.length !== 1))) return;
  } catch { return; } // malformed encoding in a supplied address
  const path = parts.join('/');
  if (prefix === 'res:topic' && path) return { kind: 'topic', topicId: owner, path };
  if (prefix === 'res:ref') return { kind: 'ref', refId: owner, path };
  if (prefix === 'res:work' && path) return { kind: 'work', topicId: owner, workId: path };
}

export interface Locator extends Record<string, unknown> {
  page?: number;
  time?: number;
  text?: string;
  prefix?: string;
  suffix?: string;
  view?: 'preview' | 'source' | 'rendered';
}

export const resourceField = { type: 'string', description: '资源的规范地址（res:…）' } as const;
export const locatorField = { type: 'object', properties: {
  page: { type: 'integer' }, time: { type: 'number' }, text: { type: 'string' },
  prefix: { type: 'string', description: '紧邻所选文字之前的上下文' },
  suffix: { type: 'string', description: '紧邻所选文字之后的上下文' },
  view: { type: 'string', enum: ['preview', 'source', 'rendered'], description: '定位所在视图：HTML 预览为 preview，源码为 source，渲染后的 Markdown 为 rendered' },
  selector: { type: 'string' }, jsonPath: { type: 'string' },
} } as const;

export function validateLocator(locator?: Locator): void {
  if (locator?.page !== undefined && locator.page < 1) throw new HttpError(400, 'locator.page 从 1 开始');
  if (locator?.time !== undefined && locator.time < 0) throw new HttpError(400, 'locator.time 从 0 开始');
}
