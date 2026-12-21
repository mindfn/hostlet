import { lstat } from 'node:fs/promises';
import { isAbsolute, join, posix, relative, sep } from 'node:path';
import { errorText, log, measureEntry, measureTree, removePath } from 'hostlet/sdk';
import type { AccountStorageItem, ClientAccount, ClientAccountStorage } from 'hostlet/sdk';

/** The OS cache every client run with HOME in the account directory writes on macOS. */
const OS_CACHE: ClientAccountStorage = { path: 'Library/Caches', kind: 'cache' };
const KINDS = new Set<string>(['cache', 'log', 'sessions']);

const within = (parent: string, child: string) => child === parent || child.startsWith(parent + '/');

/**
 * The paths an account directory may offer: the OS cache and what the client declares, kept to plain relative paths
 * that neither hold nor sit inside its credentials or another offered path. `sessions` only when allowed.
 */
function declared(dir: string, client: ClientAccount | undefined, sessions: boolean): ClientAccountStorage[] {
  const credentials: string[] = [];
  for (const method of client?.methods ?? []) {
    const file = method.credentialFile?.(dir);
    if (!file) continue;
    const rel = relative(dir, file);
    if (rel && !isAbsolute(rel) && !rel.startsWith('..')) credentials.push(rel.split(sep).join('/'));
  }
  const out: ClientAccountStorage[] = [];
  for (const item of [OS_CACHE, ...(client?.storage?.(dir) ?? [])]) {
    if (!KINDS.has(item.kind) || (item.kind === 'sessions' && !sessions)) continue;
    if (typeof item.path !== 'string' || !item.path || item.path.includes('\\') || posix.isAbsolute(item.path)) continue;
    const path = posix.normalize(item.path).replace(/\/+$/, '');
    if (!path || path === '.' || path === '..' || path.startsWith('../')) continue;
    if (credentials.some((credential) => within(path, credential) || within(credential, path))) continue;
    if (out.some((other) => within(other.path, path) || within(path, other.path))) continue;
    out.push({ path, kind: item.kind });
  }
  return out;
}

/** True when the account directory and every folder leading to the item are real directories, never links. */
async function plainParents(dir: string, path: string) {
  let current = dir;
  for (const part of ['', ...path.split('/').slice(0, -1)]) {
    current = part ? join(current, part) : current;
    try {
      const info = await lstat(current);
      if (!info.isDirectory()) return false;
    } catch {
      return false;
    }
  }
  return true;
}

async function measureItems(dir: string, offered: ClientAccountStorage[], signal?: AbortSignal): Promise<AccountStorageItem[]> {
  const results = await Promise.all(offered.map(async ({ path, kind }) => {
    signal?.throwIfAborted();
    if (!await plainParents(dir, path)) return;
    const measured = await measureEntry(join(dir, ...path.split('/')), signal);
    // Unreadable entries still count toward total usage via `rest`, but are never offered as cleanable units.
    if (!measured?.files || measured.unreadable) return;
    return { path, kind, isDir: measured.isDir, files: measured.files, bytes: measured.bytes, modifiedAt: measured.newest, version: measured.version };
  }));
  return results.filter((item): item is AccountStorageItem => item !== undefined);
}

/** The whole directory and the items it offers now; undefined when the directory is not a real directory. */
export async function accountUsage(dir: string, client: ClientAccount | undefined, sessions: boolean, signal?: AbortSignal) {
  signal?.throwIfAborted();
  let info;
  try { info = await lstat(dir); }
  catch { return; }
  if (!info.isDirectory()) return;
  const items = await measureItems(dir, declared(dir, client, sessions), signal);
  const rest = await measureTree(
    dir,
    info.mtimeMs,
    new Set(items.map((item) => join(dir, ...item.path.split('/')))),
    undefined,
    { ...(signal ? { signal } : {}), statDirs: false },
  );
  return {
    files: rest.files + items.reduce((sum, item) => sum + item.files, 0),
    bytes: rest.bytes + items.reduce((sum, item) => sum + item.bytes, 0),
    items,
  };
}

/**
 * Measure the wanted items again and remove them only if each is still offered at the version the owner confirmed.
 * Undefined when anything changed: nothing is removed then.
 */
export async function cleanAccount(
  dir: string,
  client: ClientAccount | undefined,
  sessions: boolean,
  wanted: readonly { path: string; version: string }[],
  options?: {
    signal?: AbortSignal;
    onPlan?: (plan: { units: number; files: number; bytes: number }) => void;
    onProgress?: (step: { outcome: 'removed' | 'failed'; path: string; item: AccountStorageItem }) => void;
  },
) {
  if (options?.signal?.aborted) return { removed: [], failed: 0, cancelled: true };
  const offered = declared(dir, client, sessions).filter((item) => wanted.some((one) => one.path === item.path));
  if (offered.length !== new Set(wanted.map((one) => one.path)).size) return;
  const current = await measureItems(dir, offered);
  if (options?.signal?.aborted) return { removed: [], failed: 0, cancelled: true };
  const byPath = new Map(current.map((item) => [item.path, item]));
  if (wanted.some((one) => byPath.get(one.path)?.version !== one.version)) return;
  options?.onPlan?.({
    units: current.length,
    files: current.reduce((sum, item) => sum + item.files, 0),
    bytes: current.reduce((sum, item) => sum + item.bytes, 0),
  });
  const removed: AccountStorageItem[] = [];
  let failed = 0;
  let cancelled = false;
  for (const item of current) {
    if (options?.signal?.aborted) {
      cancelled = true;
      break;
    }
    const file = join(dir, ...item.path.split('/'));
    try {
      await removePath(file, {
        recursive: item.isDir, force: item.isDir,
        prepare: async () => {
          if ((await measureEntry(file))?.version !== item.version) throw new Error('account storage changed');
        },
      });
      removed.push(item);
      options?.onProgress?.({ outcome: 'removed', path: item.path, item });
    } catch (error) {
      failed += 1;
      log('keys', `清理账号目录失败：${file}`, errorText(error));
      options?.onProgress?.({ outcome: 'failed', path: item.path, item });
    }
  }
  return cancelled ? { removed, failed, cancelled: true } : { removed, failed };
}
