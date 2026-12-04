import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { gunzip } from 'node:zlib';
import { isNativeFileName } from '#platform';
import { HttpError } from './entry.ts';

export const PLUGIN_ARCHIVE_LIMIT = 50 * 1024 * 1024;
const EXTRACTED_LIMIT = 256 * 1024 * 1024;
const BLOCK = 512;
const unzip = promisify(gunzip);

type Invalid = (message: string) => HttpError;

export function archivePath(name: string, invalid: Invalid): string[] {
  const parts = name.split('/').filter((part) => part && part !== '.');
  if (name.startsWith('/') || /[\\\p{Cc}]/u.test(name) ||
    parts.some((part) => part === '..' || /^[A-Za-z]:/.test(part) || !isNativeFileName(part, { rejectDeviceNames: true }))) {
    throw invalid(`路径越界或无效：${name}`);
  }
  return parts;
}

export const archiveMetadata = (parts: string[]) => parts[0] === '__MACOSX' || parts.at(-1)?.startsWith('._');

export function stripArchiveRoot<T extends { parts: string[]; directory: boolean }>(entries: T[]): T[] {
  const root = entries[0]?.parts[0];
  if (!entries.every(({ parts, directory }) => parts[0] === root && (directory || parts.length > 1))) return entries;
  return entries.filter(({ parts }) => parts.length > 1).map((entry) => ({ ...entry, parts: entry.parts.slice(1) }));
}

const text = (buffer: Buffer, start: number, end: number) => buffer.toString('utf8', start, end).split('\0', 1)[0]!;
function octal(buffer: Buffer, start: number, end: number, invalid: Invalid): number {
  const value = text(buffer, start, end).trim();
  if (!/^[0-7]+$/.test(value)) throw invalid('tar 数值字段无效');
  return parseInt(value, 8);
}

interface TarEntry {
  parts: string[];
  directory: boolean;
  mode: number;
  bytes: Buffer;
}

function paxPath(data: Buffer): string | undefined {
  for (let offset = 0; offset < data.length;) {
    const space = data.indexOf(32, offset);
    if (space <= offset) break;
    const len = parseInt(data.toString('ascii', offset, space), 10);
    if (!Number.isFinite(len) || len <= space - offset + 1 || offset + len > data.length) break;
    const record = data.toString('utf8', space + 1, offset + len - 1);
    offset += len;
    if (record.startsWith('path=')) return record.slice(5);
  }
  return undefined;
}

function tarEntries(tar: Buffer, invalid: Invalid, maxEntries: number): TarEntry[] {
  const entries: TarEntry[] = [];
  let nextPath: string | undefined;
  let count = 0;
  for (let offset = 0; offset + BLOCK <= tar.length;) {
    const header = tar.subarray(offset, offset + BLOCK);
    if (header.every((byte) => byte === 0)) return entries;
    const checksum = header.reduce((sum, byte, i) => sum + (i >= 148 && i < 156 ? 32 : byte), 0);
    if (checksum !== octal(header, 148, 156, invalid)) throw invalid('tar 文件头校验失败');

    const kind = header[156];
    const size = octal(header, 124, 136, invalid);
    const start = offset + BLOCK;
    offset = start + Math.ceil(size / BLOCK) * BLOCK;
    if (offset > tar.length) throw invalid('tar 文件长度无效');
    const body = tar.subarray(start, start + size);

    // PAX ('x'/'g') and GNU LongName ('L') headers are emitted by macOS bsdtar, GNU tar and npm pack.
    if (kind === 103) continue;
    if (kind === 120) {
      nextPath = paxPath(body) ?? nextPath;
      continue;
    }
    if (kind === 76) {
      nextPath = body.toString('utf8').replace(/\0.*$/s, '');
      continue;
    }

    if (++count > maxEntries) throw new HttpError(413, `tar 最多包含 ${maxEntries} 个条目`);
    const directory = kind === 53; // '5' is a directory; '0' or NUL is a regular file.
    if (!directory && kind !== 48 && kind !== 0) throw invalid('tar 只支持普通文件和目录，不能包含链接或特殊文件');
    const prefix = header.toString('ascii', 257, 263) === 'ustar\0' ? text(header, 345, 500) : '';
    const filename = text(header, 0, 100);
    const override = nextPath;
    nextPath = undefined;
    const names = override !== undefined ? [override] : [prefix, filename];
    const parts = names.flatMap((name) => archivePath(name, invalid));
    if ((!override && !filename) || (!directory && !parts.length)) throw invalid('tar 路径为空');
    if (directory && size !== 0) throw invalid('tar 文件长度无效');
    if (parts.length && !archiveMetadata(parts)) entries.push({ parts, directory, mode: 0o644 | (octal(header, 100, 108, invalid) & 0o111), bytes: body });
  }
  throw invalid('tar 文件不完整');
}

interface TarOptions {
  label: string;
  maxOutput: number;
  maxEntries?: number;
  skip?: (parts: string[]) => boolean;
}

/** Extract a gzip-compressed ustar archive into an empty staging directory. */
export async function extractTarGz(archive: Buffer, dir: string, { label, maxOutput, maxEntries = Infinity, skip }: TarOptions): Promise<void> {
  const invalid = (message: string) => new HttpError(400, `${label}：${message}`);
  let tar: Buffer;
  try {
    tar = await unzip(archive, { maxOutputLength: maxOutput });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ERR_BUFFER_TOO_LARGE') throw new HttpError(413, `${label}解压后最多 ${maxOutput / 1024 / 1024} MiB`);
    throw invalid('无法解压 gzip 文件');
  }
  const entries = stripArchiveRoot(tarEntries(tar, invalid, maxEntries));
  try {
    for (const entry of entries) {
      if (skip?.(entry.parts)) continue;
      const path = join(dir, ...entry.parts);
      if (entry.directory) mkdirSync(path, { recursive: true });
      else {
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, entry.bytes, { mode: entry.mode, flag: 'wx' });
      }
    }
  } catch (error) {
    if (['EEXIST', 'EISDIR', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) throw invalid('tar 中有重复或冲突的文件路径');
    throw error;
  }
}

export function extractPluginArchive(archive: Buffer, dir: string): Promise<void> {
  return extractTarGz(archive, dir, {
    label: '插件离线包',
    maxOutput: EXTRACTED_LIMIT,
    skip: (parts) => parts.length === 1 && parts[0]!.toLowerCase() === 'settings.json',
  });
}
