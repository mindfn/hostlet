import { existsSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';

import { apiPath, canonicalPath, encodedPath, HttpError, parseResource, refResource, topicPathResource } from 'hostlet/sdk';
import type { DirRef, ResourceRef, Topic } from 'hostlet/sdk';

export const TOPIC_ROOT = '0';
export interface FileRoot { root: string; name: string; dir: string }

export function topicFileRoots(topic: Topic, refs: DirRef[]): FileRoot[] {
  return [
    { root: TOPIC_ROOT, name: '主题目录', dir: realpathSync.native(topic.dir) },
    ...refs.filter((ref) => existsSync(ref.path) && statSync(ref.path, { throwIfNoEntry: false })?.isDirectory())
      .map((ref) => ({ root: ref.refId, name: ref.note || ref.path, dir: realpathSync.native(ref.path) })),
  ];
}

export function relativeFile(dir: string, file: string): string | undefined {
  const path = relative(dir, file);
  return path === '..' || path.startsWith('..' + sep) || isAbsolute(path) ? undefined : path.split(sep).join('/');
}

/** File-tree mutations and document editing use the same canonical writable area. */
export function projectWriteAccess(roots: FileRoot[], homeDir: string, path: string, directory: boolean) {
  const files = join(roots[0]!.dir, 'artifacts');
  if ((relativeFile(homeDir, path) !== undefined && relativeFile(files, path) === undefined) ||
      path.split(sep).some((name) => name === '.git' || name === '.DS_Store')) {
    return { canMkdir: false, canEdit: false };
  }
  const protectsRoot = path === files || roots.some((root) => relativeFile(path, root.dir) !== undefined);
  return { canMkdir: directory, canEdit: !protectsRoot };
}

/** Locate a real file consistently even when directory references overlap or change order. */
export function locateFile(roots: FileRoot[], file: string) {
  let match: { root: FileRoot; path: string } | undefined;
  for (const root of roots) {
    const path = relativeFile(root.dir, file);
    if (path === undefined) continue;
    if (root.root === TOPIC_ROOT && (path === 'artifacts' || path.startsWith('artifacts/'))) return { root, path };
    if (!match || root.dir.length > match.root.dir.length ||
      (root.dir.length === match.root.dir.length && root.root < match.root.root)) match = { root, path };
  }
  return match;
}

export function fileResource(topicId: string, root: FileRoot, path: string): ResourceRef {
  return root.root === TOPIC_ROOT ? topicPathResource(topicId, path) : refResource(root.root, path);
}

export function resourceFile(topicId: string, roots: FileRoot[], resource: string) {
  const location = parseResource(resource);
  if (location?.kind === 'ref') {
    const root = roots.find((root) => root.root === location.refId);
    if (root) return { root, path: location.path, boundary: root.dir };
  }
  if (location?.kind === 'topic' && location.topicId === topicId) {
    const root = roots[0]!;
    const boundary = location.path.startsWith('artifacts/') ? join(root.dir, 'artifacts') : root.dir;
    return { root, path: location.path, boundary };
  }
}

export const previewFile = (topicId: string, root: FileRoot, path: string) =>
  `${apiPath('/p/:topicId/:root', { topicId, root: root.root })}/${encodedPath(path)}`;

/** Both the requested path and the resolved file must stay in the root. */
export function insideFileRoot(dir: string, path: string): string {
  const canonicalRoot = canonicalPath(dir);
  const check = (file: string) => {
    if (relativeFile(canonicalRoot, canonicalPath(file)) === undefined) throw new HttpError(400, '只能看这个目录里面的文件');
  };
  const target = resolve(dir, path || '.');
  check(target);
  if (!existsSync(target)) throw new HttpError(404, `没有这个文件：${path}`);
  const real = realpathSync.native(target);
  check(real);
  return real;
}
