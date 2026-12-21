import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import semver from 'semver';
import { PLUGIN_ARCHIVE_LIMIT } from '../archive.ts';
import { HttpError } from '../entry.ts';
import { startChild } from '../spawn.ts';

export interface NpmRelease {
  package: string;
  version: string;
  integrity: string;
}

const packageName = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;

export function isNpmPackage(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 214 && packageName.test(value);
}

export function isNpmVersion(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 128) return false;
  const parsed = semver.parse(value);
  return !!parsed && (parsed.version + (parsed.build.length ? '+' + parsed.build.join('.') : '')) === value;
}

export function newerNpmVersion(candidate: string, installed: string): boolean {
  return semver.gt(candidate, installed);
}

export function sha512Integrity(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  return value.split(/\s+/).find((part) => /^sha512-[A-Za-z0-9+/]{86}==$/.test(part));
}

export interface NpmCommandOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
}

async function npm(args: string[], options?: NpmCommandOptions): Promise<string> {
  if (options?.signal?.aborted) throw new HttpError(504, 'npm 请求已取消');
  const timeoutMs = options?.timeoutMs ?? 30_000;
  const fetchTimeout = Math.max(1_000, Math.min(20_000, Math.floor(timeoutMs * 0.8)));
  let output = '';
  let problem: HttpError | undefined;
  const child = startChild('npm', [
    '--loglevel=error', '--prefer-online', '--fetch-retries=0', `--fetch-timeout=${fetchTimeout}`, ...args,
  ], {
    cwd: process.cwd(),
    onLine(line) {
      if (problem) return;
      if (output.length + line.length > 64 * 1024) {
        problem = new HttpError(502, 'npm 返回的数据太多');
        child.kill(true);
      } else {
        output += line + '\n';
      }
    },
  });
  const onAbort = () => {
    if (problem) return;
    problem = new HttpError(504, 'npm 请求已取消');
    child.kill(true);
  };
  options?.signal?.addEventListener('abort', onAbort, { once: true });
  const timer = setTimeout(() => {
    if (problem) return;
    problem = new HttpError(504, '等待 npm Registry 超时');
    child.kill(true);
  }, timeoutMs);
  timer.unref?.();
  try {
    const result = await child.exited;
    if (problem) throw problem;
    if (result.code !== 0) throw new HttpError(502, 'npm 请求失败。请检查 npm 命令、Registry 设置及包名');
    return output;
  } finally {
    clearTimeout(timer);
    options?.signal?.removeEventListener('abort', onAbort);
  }
}

/** Let npm resolve config, scoped registries, credentials, and mirrors. Only exact names and versions reach the CLI. */
export async function npmRelease(name: string, version?: string, options?: NpmCommandOptions): Promise<NpmRelease> {
  if (!isNpmPackage(name) || (version !== undefined && !isNpmVersion(version))) {
    throw new HttpError(400, '请提供 npm 包名和精确版本');
  }
  const payload = await npm(['view', '--json', `${name}@${version ?? 'latest'}`, 'name', 'version', 'dist.integrity'], options);
  let data: unknown;
  try { data = JSON.parse(payload); } catch { throw new HttpError(502, 'npm 返回的版本信息无效'); }
  if (!data || typeof data !== 'object' || !('name' in data) || data.name !== name || !('version' in data) ||
      !isNpmVersion(data.version) || (version && data.version !== version)) {
    throw new HttpError(502, 'npm 返回的包名或版本不匹配');
  }
  const integrity = sha512Integrity('dist.integrity' in data ? data['dist.integrity'] : undefined);
  if (!integrity) throw new HttpError(502, 'npm 版本缺少 SHA-512 完整性记录');
  return { package: name, version: data.version, integrity };
}

export async function npmArchive(release: NpmRelease, dir: string): Promise<Buffer> {
  await npm(['pack', '--ignore-scripts', '--json', '--pack-destination', dir, `${release.package}@${release.version}`]);
  const files = readdirSync(dir);
  if (files.length !== 1 || !files[0]!.endsWith('.tgz')) throw new HttpError(502, 'npm 没有返回一个插件离线包');
  const file = join(dir, files[0]!);
  const info = lstatSync(file);
  if (!info.isFile()) throw new HttpError(502, 'npm 插件离线包无效');
  if (info.size > PLUGIN_ARCHIVE_LIMIT) throw new HttpError(413, '插件离线包太大');
  const archive = readFileSync(file);
  if (`sha512-${createHash('sha512').update(archive).digest('base64')}` !== release.integrity) {
    throw new HttpError(400, 'npm 插件包 SHA-512 校验失败');
  }
  return archive;
}
