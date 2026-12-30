import { accessSync, closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, writeSync } from 'node:fs';
import { basename, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openNoFollow, removePathSync } from '#platform';
import { apiPath } from './address.ts';
import { fileMime, HttpError } from './entry.ts';
import type { TurnAttachment } from './types.ts';

export interface SavedAttachment {
  path: string;
  name: string;
  size: number;
}

export interface AttachmentLocation {
  file?: string;
  url: string;
}

export const MAX_ATTACHMENT_BYTES = 100 * 1024 * 1024;
const ATTACHMENT_RECORDS = '.attachment-refs';
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const files = 'attachments';

function entry(path: string) { return lstatSync(path, { throwIfNoEntry: false }); }

function nameOf(path: string): string | undefined {
  const name = basename(path);
  if (path === 'attachments/' + name && name && name !== '.' && name !== '..' && !/[\\\0]/.test(name)) return name;
}

function attachmentName(rawName: string): string {
  const cleaned = basename(String(rawName ?? '').replace(/\\/g, '/')).replace(/[\u0000-\u001f]/g, '');
  return !cleaned.trim() || cleaned === '.' || cleaned === '..' ? 'file' : cleaned;
}

function byName(dir: string, folder: string, name: string): string | undefined {
  const parent = join(dir, folder);
  if (!entry(parent)?.isDirectory()) return;
  const path = join(parent, name);
  if (entry(path)?.isFile()) return path;
}

function originalOf(dir: string, name: string): string | undefined {
  const record = byName(dir, ATTACHMENT_RECORDS, name);
  if (!record) return;
  const original: unknown = JSON.parse(readFileSync(record, 'utf8'));
  if (typeof original === 'string' && isAbsolute(original)) return original;
}

const unavailable = (error: unknown) => ['ENOENT', 'ENOTDIR', 'ELOOP', 'EACCES', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '');

function originalStat(file: string) {
  try {
    const stat = entry(file);
    // Keep the choice bound to one canonical path, even if a parent or the last component is replaced by a symlink.
    if (!stat?.isFile() || realpathSync.native(file) !== file) return;
    accessSync(file, constants.R_OK);
    return stat;
  } catch (error) {
    if (unavailable(error)) return;
    throw error;
  }
}

export function attachmentLocation(topicId: string, dir: string, path: string): AttachmentLocation | undefined {
  const name = nameOf(path);
  if (!name) return;
  const original = originalOf(dir, name);
  const file = original ? (originalStat(original) && original) : byName(dir, files, name);
  return { file, url: apiPath('/api/topics/:id/attachments/:name', { id: topicId, name }) };
}

export function attachmentInputPath(dir: string, path: string): string {
  const name = nameOf(path);
  const original = name && originalOf(dir, name);
  if (!original) return join(dir, path);
  return originalStat(original) ? original : '原件不可用';
}

const pngHeader = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const jpegHeader = Buffer.from([0xff, 0xd8, 0xff]);

function imageMime(fd: number): string | undefined {
  const bytes = Buffer.alloc(12);
  const head = bytes.subarray(0, readSync(fd, bytes));
  if (head.subarray(0, 8).equals(pngHeader)) return 'image/png';
  if (head.subarray(0, 3).equals(jpegHeader)) return 'image/jpeg';
  const tag = head.toString('latin1');
  if (tag.startsWith('GIF87a') || tag.startsWith('GIF89a')) return 'image/gif';
  if (tag.startsWith('RIFF') && tag.slice(8, 12) === 'WEBP') return 'image/webp';
}

/** Resolve delivered attachments using the same original as the prompt's path text. */
export function turnAttachments(dir: string, paths: readonly string[]): TurnAttachment[] {
  const attachments: TurnAttachment[] = [];
  for (const path of new Set(paths)) {
    const name = nameOf(path);
    if (!name) continue;
    try {
      const file = attachmentInputPath(dir, path);
      if (!isAbsolute(file) || (file === join(dir, path) && !byName(dir, files, name))) continue;
      const fd = openNoFollow(file, constants.O_RDONLY | constants.O_NONBLOCK);
      try {
        const stat = fstatSync(fd);
        if (!stat.isFile()) continue;
        const image = stat.size <= MAX_IMAGE_BYTES ? imageMime(fd) : undefined;
        attachments.push({ kind: image ? 'image' : 'file', path: file, name, mimeType: image ?? fileMime(name), size: stat.size });
      } finally {
        closeSync(fd);
      }
    } catch (error) {
      if (!unavailable(error)) throw error;
    }
  }
  return attachments;
}

/** Create a unique file exclusively, also reserving names already used by the other attachment source. */
export function writeExclusiveFile(
  dir: string, name: string, data: Uint8Array,
  write: (fd: number, data: Uint8Array, offset: number, length: number) => number = writeSync,
  reservedDir?: string,
): string {
  const dot = name.lastIndexOf('.');
  const [stem, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ''];
  let fd: number;
  let file = name;
  let target = join(dir, file);
  for (let n = 1; ; n++) {
    file = n === 1 ? name : stem + ' (' + n + ')' + ext;
    target = join(dir, file);
    if (entry(target) || (reservedDir && entry(join(reservedDir, file)))) continue;
    try {
      fd = openSync(target, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o666);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue;
      throw error;
    }
  }
  try {
    let offset = 0;
    while (offset < data.byteLength) {
      offset += write(fd, data, offset, data.byteLength - offset);
    }
  } catch (error) {
    try { closeSync(fd); } catch {}
    removePathSync(target, { force: true });
    throw error;
  }
  closeSync(fd);
  return file;
}

function storeAttachment(topicDir: string, name: string, size: number, content: Uint8Array, original: boolean): SavedAttachment {
  const root = realpathSync.native(topicDir);
  const destination = join(root, original ? ATTACHMENT_RECORDS : files);
  const other = join(root, original ? files : ATTACHMENT_RECORDS);
  const found = entry(destination);
  if (found && !found.isDirectory()) throw new HttpError(400, '主题附件目录无效');
  if (!found) mkdirSync(destination);
  const alias = writeExclusiveFile(destination, attachmentName(name), content, undefined, entry(other)?.isDirectory() ? other : undefined);
  return { path: 'attachments/' + alias, name: alias, size };
}

export function saveAttachment(topicDir: string, name: string, data: Uint8Array): SavedAttachment {
  if (!(data instanceof Uint8Array)) throw new HttpError(400, '附件需要是二进制内容');
  if (data.byteLength > MAX_ATTACHMENT_BYTES) throw new HttpError(413, '太大了：一次最多 100 MB');
  return storeAttachment(topicDir, name, data.byteLength, data, false);
}

export function referenceAttachment(topicDir: string, source: string): SavedAttachment {
  let selected: string;
  try {
    selected = source.startsWith('file:') ? fileURLToPath(source) : source;
  } catch {
    throw new HttpError(400, '请选择本机文件');
  }
  if (!isAbsolute(selected) || selected.includes('\0')) throw new HttpError(400, '请选择本机文件');
  let original: string;
  try {
    original = realpathSync.native(selected);
  } catch {
    throw new HttpError(404, '原件已移动或不可读');
  }
  const stat = originalStat(original);
  if (!stat) throw new HttpError(404, '原件已移动或不可读');
  return storeAttachment(topicDir, basename(original), stat.size, Buffer.from(JSON.stringify(original)), true);
}
