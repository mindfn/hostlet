import { lstatSync, readdirSync, realpathSync, statSync } from 'node:fs';
import type { Dirent, Stats } from 'node:fs';
import { join } from 'node:path';
import { topicResource } from 'hostlet/sdk';
import type { FileBasis, ResourceRef, Topic } from 'hostlet/sdk';
import { relativeFile } from './resource.ts';

export type FileVersion = [mtime: number, size: number];
export interface FileAuthor {
  by: string;
  basis: FileBasis;
}
export interface FileAttribution {
  version: FileVersion;
  created?: FileAuthor;
  updated?: FileAuthor;
}

export const fileVersion = (stat: Stats): FileVersion => [stat.mtimeMs, stat.size];
export const sameVersion = (a: FileVersion | undefined, b: FileVersion) => a?.[0] === b[0] && a[1] === b[1];

export interface LocalFile {
  path: string;
  version: FileVersion;
  identity?: string;
}

/** Compare the identity of regular files across turn snapshots, including after a rename. */
export const localFile = (path: string, stat: Stats): LocalFile => ({
  path, version: fileVersion(stat),
  identity: stat.nlink === 1 ? `${stat.dev}:${stat.ino}:${stat.birthtimeMs}` : undefined,
});

/** Both the work listing and turn snapshots walk only this topic's visible files. */
export function localFiles(topic: Topic, linkFiles = false): Map<ResourceRef, LocalFile> {
  const root = join(topic.dir, 'artifacts');
  const files = new Map<ResourceRef, LocalFile>();
  if (!lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) return files;
  const realRoot = realpathSync.native(root);
  const walk = (dir: string) => {
    if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return;
    let entries: Dirent[];
    try { entries = readdirSync(dir, { withFileTypes: true }); }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') return; // a CLI may remove a directory while it is being scanned
      throw error;
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(path);
        continue;
      }
      if (!entry.isFile() && !(linkFiles && entry.isSymbolicLink())) continue;
      const stat = linkFiles ? statSync(path, { throwIfNoEntry: false }) : lstatSync(path, { throwIfNoEntry: false });
      if (!stat?.isFile()) continue;
      const rel = entry.isSymbolicLink() ? relativeFile(realRoot, realpathSync.native(path)) : relativeFile(root, path);
      if (rel && rel.split('/').every((part) => !part.startsWith('.'))) {
        files.set(topicResource(topic.id, rel), localFile(join(root, rel), stat));
      }
    }
  };
  walk(root);
  return files;
}
