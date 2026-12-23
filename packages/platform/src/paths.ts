import { win32 } from 'node:path';

export function isNativeFileName(name: string, { rejectDeviceNames = false, platform = process.platform } = {}): boolean {
  if (/[/\0]/.test(name)) return false;
  if (platform !== 'win32') return true;
  if (/[<>:"\\|?*\x00-\x1f]|[. ]$/.test(name)) return false;
  return !rejectDeviceNames || !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name);
}

/**
 * A path as a command line writes it, in the one spelling that lets two be compared: `/` separators, none repeated. A
 * relative path stays relative. On Windows letters are lowercase and a path from the root gets its drive, the one of
 * `base` or the one Git's tools write as the first folder (`/c/Users`); elsewhere an escaped space is a space.
 */
export function comparablePath(path: string, { base = process.cwd(), platform = process.platform } = {}): string {
  if (platform !== 'win32') return path.replaceAll('\\ ', ' ').replace(/[\\/]+/g, '/');
  const written = path.replace(/[\\/]+/g, '/').toLowerCase();
  if (!written.startsWith('/')) return written;
  return win32.resolve(base, written.replace(/^\/([a-z])(?=\/)/, '$1:')).replaceAll('\\', '/').toLowerCase();
}
