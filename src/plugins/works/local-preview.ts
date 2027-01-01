import { randomBytes } from 'node:crypto';
import { closeSync, constants, createReadStream, fstatSync, openSync, readSync, realpathSync } from 'node:fs';
import type { Stats } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { homedir } from 'node:os';
import { basename, isAbsolute, join } from 'node:path';
import { apiPath, fileMime, HANDLED, HttpError, sandboxUserContent } from 'hostlet/sdk';
import type { ViewerCapabilities } from 'hostlet/sdk';

export const LOCAL_PREVIEW_MAX_ENTRIES = 128;
export const LOCAL_PREVIEW_TTL_MS = 30 * 60 * 1000;
export const LOCAL_PREVIEW_TEXT_LIMIT = 2 * 1024 * 1024;
export const LOCAL_PREVIEW_OFFICE_LIMIT = 50 * 1024 * 1024;

const TOKEN_PATTERN = /^[A-Za-z0-9_-]{16,128}$/;
const OPEN_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

export interface LocalPreviewEntry {
  token: string;
  topicId: string;
  path: string;
  title: string;
  createdAt: number;
  accessedAt: number;
}

export interface LocalPreviewView {
  preview: string;
  ephemeral: true;
  readOnly: true;
  path: string;
  title: string;
  size: number;
  modifiedAt: number;
  content: string;
  url: string;
  reveal: false;
  launch: false;
  capabilities: {
    editable: false;
    annotatable: false;
    link?: ViewerCapabilities['link'];
  };
  open: {
    url: string;
    frame: true;
    renderer: string;
  };
}

/** Expand leading ~/ (and Windows /C:/ file URL leftovers) and require an absolute path. */
export function normalizeLocalPath(raw: string): string {
  if (!raw || raw.includes('\0')) throw new HttpError(400, '请填写有效的文件路径');
  let expanded = raw;
  if (process.platform === 'win32') {
    if (/^~[\\/]/.test(raw)) expanded = join(homedir(), raw.slice(2));
    else if (/^\/[A-Za-z]:[\\/]/.test(raw)) expanded = raw.slice(1);
  } else if (raw.startsWith('~/')) {
    // Let realpath resolve symlinks before interpreting any following "..".
    expanded = homedir() + raw.slice(1);
  }
  if (!isAbsolute(expanded)) throw new HttpError(400, '请填写文件的完整路径');
  return expanded;
}

function classifyFsError(error: unknown): HttpError {
  const code = (error as NodeJS.ErrnoException)?.code;
  if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'ELOOP') return new HttpError(404, '找不到这份文件');
  if (code === 'EACCES' || code === 'EPERM') return new HttpError(403, '没有权限读取这个文件');
  if (code === 'EISDIR') return new HttpError(400, '这是一个文件夹，不能直接预览');
  if (code === 'EOPNOTSUPP' || code === 'ENXIO') return new HttpError(400, '仅支持只读预览普通文件');
  return new HttpError(400, '无法读取这个文件');
}

/** Open and verify a readable regular file on a single fd so subsequent metadata checks and reads bind to the same inode. */
export function openRegularLocalFile(path: string, expectedReal?: string): { real: string; stat: Stats; fd: number } {
  let real: string;
  try {
    real = realpathSync.native(path);
  } catch (error) {
    throw classifyFsError(error);
  }
  if (expectedReal !== undefined && real !== expectedReal) {
    throw new HttpError(404, '原文件位置已变化，请重新打开');
  }
  let fd: number;
  try {
    fd = openSync(real, OPEN_FLAGS);
  } catch (error) {
    if (expectedReal !== undefined && (error as NodeJS.ErrnoException)?.code === 'ELOOP') {
      throw new HttpError(404, '原文件位置已变化，请重新打开');
    }
    throw classifyFsError(error);
  }
  try {
    const stat = fstatSync(fd);
    if (stat.isDirectory()) throw new HttpError(400, '这是一个文件夹，不能直接预览');
    if (!stat.isFile()) throw new HttpError(400, '仅支持只读预览普通文件');
    return { real, stat, fd };
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

/** Drop a trailing incomplete UTF-8 multi-byte sequence when slicing a file at a byte limit. */
export function trimIncompleteUtf8(buffer: Buffer): Buffer {
  if (!buffer.length) return buffer;
  let i = buffer.length - 1;
  while (i >= 0 && (buffer[i]! & 0xc0) === 0x80) i--;
  if (i < 0) return buffer.subarray(0, 0);
  const lead = buffer[i]!;
  let expected = 1;
  if ((lead & 0xe0) === 0xc0) expected = 2;
  else if ((lead & 0xf0) === 0xe0) expected = 3;
  else if ((lead & 0xf8) === 0xf0) expected = 4;
  return buffer.length - i < expected ? buffer.subarray(0, i) : buffer;
}

export interface LocalPreviewStoreOptions {
  maxEntries?: number;
  ttlMs?: number;
  now?: () => number;
}

/** Bounded in-memory registry for ephemeral owner-only read-only previews; never persisted to disk. */
export function createLocalPreviewStore(options: LocalPreviewStoreOptions = {}) {
  const maxEntries = options.maxEntries ?? LOCAL_PREVIEW_MAX_ENTRIES;
  const ttlMs = options.ttlMs ?? LOCAL_PREVIEW_TTL_MS;
  const now = options.now ?? (() => Date.now());
  const byToken = new Map<string, LocalPreviewEntry>();
  const byTarget = new Map<string, string>();
  const targetKey = (topicId: string, realPath: string) => `${topicId}\0${realPath}`;

  const remove = (entry: LocalPreviewEntry) => {
    byToken.delete(entry.token);
    const key = targetKey(entry.topicId, entry.path);
    if (byTarget.get(key) === entry.token) byTarget.delete(key);
  };

  const prune = (ts: number) => {
    for (const entry of byToken.values()) {
      if (ts - entry.accessedAt > ttlMs) remove(entry);
    }
  };

  const touch = (entry: LocalPreviewEntry, ts: number) => {
    entry.accessedAt = ts;
    byToken.delete(entry.token);
    byToken.set(entry.token, entry);
  };

  return {
    mint(topicId: string, realPath: string): LocalPreviewEntry {
      const ts = now();
      prune(ts);
      const key = targetKey(topicId, realPath);
      const existingToken = byTarget.get(key);
      const existing = existingToken ? byToken.get(existingToken) : undefined;
      if (existing) {
        touch(existing, ts);
        return existing;
      }
      while (byToken.size >= maxEntries) {
        const oldest = byToken.values().next().value;
        if (!oldest) break;
        remove(oldest);
      }
      const token = randomBytes(24).toString('base64url');
      const entry: LocalPreviewEntry = {
        token, topicId, path: realPath, title: basename(realPath), createdAt: ts, accessedAt: ts,
      };
      byToken.set(token, entry);
      byTarget.set(key, token);
      return entry;
    },
    open(topicId: string, token: string): { entry: LocalPreviewEntry; stat: Stats; fd: number } {
      if (!TOKEN_PATTERN.test(token)) throw new HttpError(404, '临时预览已失效或不存在，请从原消息重新点击打开');
      const ts = now();
      const entry = byToken.get(token);
      if (!entry || entry.topicId !== topicId) {
        throw new HttpError(404, '临时预览已失效或不存在，请从原消息重新点击打开');
      }
      if (ts - entry.accessedAt > ttlMs) {
        remove(entry);
        throw new HttpError(404, '临时预览已过期，请从原消息重新点击打开');
      }
      const { stat, fd } = openRegularLocalFile(entry.path, entry.path);
      touch(entry, ts);
      return { entry, stat, fd };
    },
    dropTopic(topicId: string): void {
      for (const entry of [...byToken.values()]) {
        if (entry.topicId === topicId) remove(entry);
      }
    },
    clear(): void {
      byToken.clear();
      byTarget.clear();
    },
    get size(): number {
      return byToken.size;
    },
  };
}

export function buildLocalPreviewView(
  entry: LocalPreviewEntry,
  stat: Stats,
  viewer: { renderer: string; link?: ViewerCapabilities['link'] },
): LocalPreviewView {
  const content = apiPath('/api/topics/:id/files/local-preview/:token/content', { id: entry.topicId, token: entry.token });
  const url = apiPath('/api/topics/:id/files/local-preview/:token/content', { id: entry.topicId, token: entry.token }, { render: true });
  const viewerUrl = '/works/view.html?' + new URLSearchParams({ topic: entry.topicId, preview: entry.token });
  return {
    preview: entry.token,
    ephemeral: true,
    readOnly: true,
    path: entry.path,
    title: entry.title,
    size: stat.size,
    modifiedAt: stat.mtimeMs,
    content,
    url,
    reveal: false,
    launch: false,
    capabilities: {
      editable: false,
      annotatable: false,
      ...(viewer.link ? { link: viewer.link } : {}),
    },
    open: {
      url: viewerUrl,
      frame: true,
      renderer: viewer.renderer,
    },
  };
}

function contentDisposition(filename: string): string {
  const fallback = filename.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_') || 'file';
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}

/** Stream an already-verified fd with sandbox CSP, no-store headers, bounded text preview, or byte ranges; always closes fd. */
export function sendEphemeralFile(
  res: ServerResponse,
  file: string,
  stat: Stats,
  fd: number,
  raw: IncomingMessage,
  options: { previewText?: boolean; renderHtml?: boolean; download?: boolean; textLimit?: number } = {},
): typeof HANDLED {
  let ownedFd: number | undefined = fd;
  const closeOwned = () => {
    if (ownedFd === undefined) return;
    const toClose = ownedFd;
    ownedFd = undefined;
    try { closeSync(toClose); } catch { /* ignore already-closed fd */ }
  };
  try {
    sandboxUserContent(res);
    const cacheControl = 'private, no-store';
    const size = stat.size;
    if (options.previewText) {
      const limit = options.textLimit ?? LOCAL_PREVIEW_TEXT_LIMIT;
      const readLimit = Math.min(size, limit);
      const buffer = Buffer.allocUnsafe(readLimit);
      let readBytes = 0;
      while (readBytes < readLimit) {
        const n = readSync(fd, buffer, readBytes, readLimit - readBytes, readBytes);
        if (n <= 0) break;
        readBytes += n;
      }
      closeOwned();
      const truncated = size > limit;
      const body = truncated ? trimIncompleteUtf8(buffer.subarray(0, readBytes)) : buffer.subarray(0, readBytes);
      res.writeHead(200, {
        'content-type': 'text/plain; charset=utf-8',
        'cache-control': cacheControl,
        'content-length': body.length,
        ...(truncated ? {
          'x-hostlet-truncated': 'true',
          'x-hostlet-total-bytes': String(size),
          'x-hostlet-preview-bytes': String(body.length),
        } : {}),
      });
      res.end(raw.method === 'HEAD' ? undefined : body);
      return HANDLED;
    }

    const mime = !options.download && !options.renderHtml && fileMime(file).startsWith('text/html')
      ? 'text/plain; charset=utf-8'
      : fileMime(file);
    const headers: Record<string, string | number> = {
      'content-type': mime,
      'cache-control': cacheControl,
      'accept-ranges': 'bytes',
      ...(options.download ? { 'content-disposition': contentDisposition(basename(file)) } : {}),
    };
    const range = /^bytes=(\d+)-(\d*)$/i.exec(raw.headers.range ?? '');
    const start = Number(range?.[1] ?? 0);
    const end = Math.min(range?.[2] ? Number(range[2]) : size - 1, size - 1);
    if (range && (start > end || start >= size)) {
      closeOwned();
      res.writeHead(416, { ...headers, 'content-range': `bytes */${size}`, 'content-length': 0 }).end();
      return HANDLED;
    }
    res.writeHead(range ? 206 : 200, {
      ...headers,
      'content-length': size === 0 ? 0 : end - start + 1,
      ...(range ? { 'content-range': `bytes ${start}-${end}/${size}` } : {}),
    });
    if (raw.method === 'HEAD' || size === 0) {
      closeOwned();
      res.end();
      return HANDLED;
    }
    const stream = createReadStream('', { fd, autoClose: true, start, end });
    ownedFd = undefined;
    res.once('close', () => stream.destroy());
    stream.on('error', (error) => res.destroy(error)).pipe(res);
    return HANDLED;
  } catch (error) {
    closeOwned();
    throw error;
  }
}
