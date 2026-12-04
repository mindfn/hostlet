import { closeSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import JSZip from 'jszip';
import {
  archiveMetadata, archivePath, array, extractTarGz, HttpError, object, stripArchiveRoot,
} from 'hostlet/sdk';

export const INSTALL_BODY_LIMIT = 15 * 1024 * 1024;
const DOWNLOAD_LIMIT = 10 * 1024 * 1024;
const CONTENT_LIMIT = 32 * 1024 * 1024;
const ENTRY_LIMIT = 500;
const invalid = (message: string) => new HttpError(400, message);
const tooLarge = () => new HttpError(413, 'Skill 内容最多 32 MiB');
const tooMany = () => new HttpError(413, `Skill 最多包含 ${ENTRY_LIMIT} 个条目`);
const string = { type: 'string' } as const;
const encoding = { ...string, enum: ['utf8', 'base64'] };
const payload = { content: string, encoding };

interface FileData {
  content: string;
  encoding?: 'utf8' | 'base64';
}

export interface InstallSource {
  kind: 'directory' | 'url' | 'upload';
  path?: string;
  url?: string;
  filename?: string;
  content?: string;
  encoding?: FileData['encoding'];
  files?: (FileData & { path: string })[];
}

export const installSource = object({
  kind: { ...string, enum: ['directory', 'url', 'upload'] },
  path: { ...string, description: 'directory 来源的本地绝对路径' },
  url: { ...string, description: 'url 来源的 HTTP、HTTPS 或 file:// 链接' },
  filename: { ...string, description: 'upload 来源的 Markdown 或离线包文件名' },
  ...payload,
  files: array(object({ path: string, ...payload }, ['path', 'content'])),
}, ['kind']);

function decoder({ content, encoding }: FileData): Buffer {
  if (encoding !== 'base64') return Buffer.from(content, 'utf8');
  const bytes = Buffer.from(content, 'base64');
  const canonical = bytes.toString('base64');
  if (content !== canonical && content !== canonical.replace(/=+$/, '')) throw invalid('Skill 文件的 base64 内容无效');
  return bytes;
}

function budget() {
  let entries = 0;
  let bytes = 0;
  return {
    entry() { if (++entries > ENTRY_LIMIT) throw tooMany(); },
    add(size: number) { bytes += size; if (bytes > CONTENT_LIMIT) throw tooLarge(); },
  };
}

function openFile(path: string, mode: number): number {
  try {
    mkdirSync(dirname(path), { recursive: true });
    return openSync(path, 'wx', mode);
  } catch (error) {
    if (['EEXIST', 'EISDIR', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) {
      throw invalid('Skill 中有重复或冲突的文件路径');
    }
    throw error;
  }
}

function writeFile(path: string, content: Buffer, mode = 0o644): void {
  const fd = openFile(path, mode);
  try { writeFileSync(fd, content); }
  finally { closeSync(fd); }
}

function copyDirectory(from: string, to: string): void {
  const limit = budget();
  function copy(dir: string, target: string) {
    for (const { name } of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, name);
      const dest = join(target, name);
      const info = lstatSync(path);
      limit.entry();
      if (info.isDirectory()) {
        mkdirSync(dest);
        copy(path, dest);
      } else if (info.isFile()) {
        limit.add(info.size);
        writeFile(dest, readFileSync(path), 0o644 | (info.mode & 0o111));
      } else throw invalid(`Skill 目录只支持普通文件和目录：${path}`);
    }
  }
  copy(from, to);
}

// JSZip normalizes paths before exposing entries. Check the stored paths and count first,
// including directory entries and duplicates that would be collapsed by normalization.
function zipEntryCount(bytes: Buffer): number {
  const malformed = () => invalid('Skill ZIP 目录结构无效');
  const end = bytes.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (end < 0 || end + 22 > bytes.length || end + 22 + bytes.readUInt16LE(end + 20) !== bytes.length) throw malformed();
  const count = bytes.readUInt16LE(end + 10);
  if (count > ENTRY_LIMIT) throw tooMany();
  let offset = bytes.readUInt32LE(end + 16);
  const start = offset;
  if (bytes.readUInt32LE(end + 4) !== 0 || bytes.readUInt16LE(end + 8) !== count ||
    start + bytes.readUInt32LE(end + 12) !== end) throw malformed();

  for (let i = 0; i < count; i++) {
    if (offset + 46 > end || bytes.readUInt32LE(offset) !== 0x02014b50) throw malformed();
    const nameSize = bytes.readUInt16LE(offset + 28);
    const next = offset + 46 + nameSize + bytes.readUInt16LE(offset + 30) + bytes.readUInt16LE(offset + 32);
    if (next > end) throw malformed();
    const name = bytes.subarray(offset + 46, offset + 46 + nameSize);
    archivePath(name.toString('utf8'), invalid);
    const local = bytes.readUInt32LE(offset + 42);
    if (local + 30 + nameSize > start || bytes.readUInt32LE(local) !== 0x04034b50 ||
      bytes.readUInt16LE(local + 26) !== nameSize || !name.equals(bytes.subarray(local + 30, local + 30 + nameSize))) throw malformed();
    offset = next;
  }
  if (offset !== end) throw malformed();
  return count;
}

async function extractZip(bytes: Buffer, dir: string): Promise<void> {
  const count = zipEntryCount(bytes);
  const zip = await JSZip.loadAsync(bytes).catch(() => { throw invalid('无法读取 Skill ZIP 文件'); });
  const files = Object.values(zip.files);
  if (files.length !== count) throw invalid('Skill ZIP 中有重复或冲突的文件路径');
  const entries = files.map((file) => {
    const parts = archivePath(file.unsafeOriginalName ?? file.name, invalid);
    const mode = Number(file.unixPermissions);
    const type = mode & 0o170000;
    if (type && type !== (file.dir ? 0o040000 : 0o100000)) throw invalid('Skill ZIP 只支持普通文件和目录，不能包含链接或特殊文件');
    if (!file.dir && !parts.length) throw invalid('Skill ZIP 文件路径为空');
    return { file, directory: file.dir, parts, mode };
  }).filter(({ parts }) => parts.length && !archiveMetadata(parts));

  const limit = budget();
  for (const { file, parts, directory, mode } of stripArchiveRoot(entries)) {
    const target = join(dir, ...parts);
    if (directory) {
      mkdirSync(target, { recursive: true });
      continue;
    }
    const fd = openFile(target, 0o644 | (mode & 0o111));
    try {
      for await (const chunk of new Readable().wrap(file.nodeStream('nodebuffer'))) {
        limit.add(chunk.length);
        writeFileSync(fd, chunk);
      }
    } finally {
      closeSync(fd);
    }
  }
}

function format(path: string): 'zip' | 'tar' | 'markdown' | undefined {
  if (/\.zip$/i.test(path)) return 'zip';
  if (/\.(?:tgz|tar\.gz)$/i.test(path)) return 'tar';
  if (/\.md$/i.test(path)) return 'markdown';
}

async function unpack(dir: string, bytes: Buffer, type: ReturnType<typeof format>): Promise<void> {
  if (bytes.length > CONTENT_LIMIT) throw tooLarge();
  if (type === 'markdown') writeFile(join(dir, 'SKILL.md'), bytes);
  else if (type === 'zip') await extractZip(bytes, dir);
  else if (type === 'tar') await extractTarGz(bytes, dir, { label: 'Skill 离线包', maxOutput: CONTENT_LIMIT, maxEntries: ENTRY_LIMIT });
  else throw invalid('请选择 Markdown、.tgz、.tar.gz 或 .zip 文件');
}

async function download(url: URL, dir: string): Promise<void> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(15_000) });
    if (!res.ok || Number(res.headers.get('content-length')) > DOWNLOAD_LIMIT) {
      await res.body?.cancel();
      if (!res.ok) throw invalid(`下载 Skill 失败（HTTP ${res.status}）`);
      throw new HttpError(413, '下载的 Skill 最多 10 MiB');
    }
    const parts: Buffer[] = [];
    let size = 0;
    for await (const chunk of res.body ?? []) {
      size += chunk.byteLength;
      if (size > DOWNLOAD_LIMIT) throw new HttpError(413, '下载的 Skill 最多 10 MiB');
      parts.push(Buffer.from(chunk));
    }
    const contentType = res.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase();
    const type = format(new URL(res.url).pathname) ?? format(url.pathname)
      ?? (contentType === 'text/markdown' || contentType === 'text/plain' ? 'markdown' : undefined);
    await unpack(dir, Buffer.concat(parts, size), type);
  } catch (error) {
    if (error instanceof HttpError) throw error;
    if (error instanceof Error && ['TimeoutError', 'AbortError'].includes(error.name)) throw invalid('下载 Skill 超时（15 秒）');
    throw invalid(`无法下载或读取 Skill：${(error as Error).message}`);
  }
}

/** Copy one input into the empty staging directory. */
export async function stageSkill(source: InstallSource, dir: string): Promise<void> {
  if (source.kind === 'directory') {
    if (!source.path || !isAbsolute(source.path)) throw invalid('请选择本地 Skill 目录（绝对路径）');
    const path = resolve(source.path);
    if (!lstatSync(path, { throwIfNoEntry: false })?.isDirectory()) throw invalid('请选择实际存在的 Skill 目录');
    copyDirectory(path, dir);
    return;
  }

  if (source.kind === 'url') {
    const url = URL.parse(source.url ?? '');
    if (url?.protocol === 'http:' || url?.protocol === 'https:') return download(url, dir);
    if (url?.protocol !== 'file:') throw invalid('Skill 链接须使用 HTTP、HTTPS 或 file://');
    let path: string;
    try { path = resolve(fileURLToPath(url)); }
    catch { throw invalid('file:// 链接须指向本机上的文件或目录'); }
    const info = lstatSync(path, { throwIfNoEntry: false });
    if (info?.isDirectory()) copyDirectory(path, dir);
    else if (info?.isFile()) {
      if (info.size > CONTENT_LIMIT) throw tooLarge();
      await unpack(dir, readFileSync(path), format(path));
    } else throw invalid('file:// 链接须指向普通文件或实际目录');
    return;
  }

  if (source.files) {
    if (!source.files.length || source.filename !== undefined || source.content !== undefined || source.encoding !== undefined) {
      throw invalid('请上传一份文件或一组文件');
    }
    const limit = budget();
    for (const file of source.files) {
      limit.entry();
      const path = archivePath(file.path, invalid);
      if (!path.length) throw invalid('Skill 文件路径为空');
      const content = decoder(file);
      limit.add(content.length);
      writeFile(join(dir, ...path), content);
    }
    return;
  }
  const { filename, content } = source;
  if (!filename || basename(filename) !== filename || content === undefined) throw invalid('上传 Skill 时要提供文件名和内容');
  const type = format(filename);
  if ((type === 'tar' || type === 'zip') && source.encoding !== 'base64') throw invalid('Skill 离线包须以 base64 上传');
  await unpack(dir, decoder({ content, encoding: source.encoding }), type);
}
