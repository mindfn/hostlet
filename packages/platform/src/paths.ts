import { win32 } from 'node:path';

export function isNativeFileName(name: string, { rejectDeviceNames = false, platform = process.platform } = {}): boolean {
  if (/[/\0]/.test(name)) return false;
  if (platform !== 'win32') return true;
  if (/[<>:"\\|?*\x00-\x1f]|[. ]$/.test(name)) return false;
  return !rejectDeviceNames || !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name);
}

const trimTrailingSlash = (path: string) => path === '/' || /^[a-z]:\/$/.test(path) ? path : path.replace(/\/+$/, '');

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
