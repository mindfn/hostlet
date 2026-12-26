import { existsSync, realpathSync } from 'node:fs';
import { posix, win32 } from 'node:path';

export function isNativeFileName(name: string, { rejectDeviceNames = false, platform = process.platform } = {}): boolean {
  if (/[/\0]/.test(name)) return false;
  if (platform !== 'win32') return true;
  if (/[<>:"\\|?*\x00-\x1f]|[. ]$/.test(name)) return false;
  return !rejectDeviceNames || !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name);
}

const trimTrailingSlash = (path: string) => path === '/' || /^[a-z]:\/$/.test(path) ? path : path.replace(/\/+$/, '');

export interface CanonicalPathOptions {
  base?: string;
  platform?: NodeJS.Platform;
}

/**
 * Make a path safe for comparisons and process-local lock keys. Existing junctions and symlinks are followed
 * through the deepest existing ancestor, while a not-yet-created tail stays attached. This is a lexical,
 * process-local canonical form, not a cross-process locking primitive.
 */
export function canonicalPath(path: string, { base = process.cwd(), platform = process.platform }: CanonicalPathOptions = {}): string {
  const pathApi = platform === 'win32' ? win32 : posix;
  const absolute = pathApi.resolve(base, path);
  if (platform !== process.platform) return comparablePath(absolute, { base, platform });
  let existing = absolute;
  const tail: string[] = [];
  while (!existsSync(existing)) {
    const parent = pathApi.dirname(existing);
    if (parent === existing) return comparablePath(absolute, { base, platform });
    tail.unshift(pathApi.basename(existing));
    existing = parent;
  }
  try {
    const physical = realpathSync.native(existing);
    return comparablePath(tail.length ? pathApi.join(physical, ...tail) : physical, { base, platform });
  } catch {
    return comparablePath(absolute, { base, platform });
  }
}

/**
 * A path as a command line writes it, in the one spelling that lets two be compared: `/` separators, none repeated and
 * none trailing except on a root. A relative path stays relative. On Windows letters are lowercase and a path from the
 * root gets its drive, the one of `base` or the one written as a single leading `/` and `/`-separated folder
 * (`/c/Users`); elsewhere an escaped space is a space.
 */
export function comparablePath(path: string, { base = process.cwd(), platform = process.platform } = {}): string {
  if (platform !== 'win32') return trimTrailingSlash(path.replaceAll('\\ ', ' ').replace(/[\\/]+/g, '/'));
  const written = path.replace(/[\\/]+/g, '/').toLowerCase();
  if (!written.startsWith('/')) return trimTrailingSlash(written);
  const target = /^\/([a-z])(?=\/)/i.test(path) ? written.replace(/^\/([a-z])(?=\/)/, '$1:') : written;
  return trimTrailingSlash(win32.resolve(base, target).replaceAll('\\', '/').toLowerCase());
}
