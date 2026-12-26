import { execFileSync } from 'node:child_process';
import { chmodSync, closeSync, constants, futimesSync, openSync, readFileSync, renameSync as fsRenameSync, rmSync as fsRmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { rm as fsRm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { canonicalPath } from './paths.ts';

const WINDOWS_RETRY_DELAYS_MS = [10, 20, 40, 80, 150, 250, 400, 500];
const RETRYABLE_RENAME_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);
const RETRYABLE_REMOVE_CODES = new Set([...RETRYABLE_RENAME_CODES, 'ENOTEMPTY']);

/** Serialize async commits touching the same canonical file(s) so retries cannot interleave. */
export function createFileLock(platform: NodeJS.Platform = process.platform) {
  const tails = new Map<string, Promise<void>>();
  return async function withFileLock<T>(files: string | readonly string[], task: () => Promise<T>): Promise<T> {
    const keys = [...new Set((typeof files === 'string' ? [files] : files).map((file) => {
      const canonical = canonicalPath(file, { platform });
      return platform === 'win32' ? canonical.replace(/[\\/]+/g, '\\').toLowerCase() : canonical;
    }))].sort();
    const waits = keys.map((key) => {
      const prior = tails.get(key) ?? Promise.resolve();
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const tail = prior.then(() => gate);
      tails.set(key, tail);
      return { key, prior, tail, release };
    });
    try {
      for (const wait of waits) await wait.prior;
      return await task();
    } finally {
      for (const wait of waits.reverse()) {
        wait.release();
        if (tails.get(wait.key) === wait.tail) tails.delete(wait.key);
      }
    }
  };
}

interface RetryTiming {
  platform?: NodeJS.Platform;
  delays?: readonly number[];
}

interface AsyncRetryTiming extends RetryTiming {
  sleep?: (ms: number) => Promise<void>;
}

interface SyncRetryTiming extends RetryTiming {
  sleep?: (ms: number) => void;
}

export interface ReplaceFileOptions extends AsyncRetryTiming {
  rename?: (from: string, to: string) => void;
}

export interface RenamePathOptions extends AsyncRetryTiming {
  rename?: (from: string, to: string) => void;
  /** Re-verify caller preconditions synchronously before every attempt; throwing stops retries. */
  prepare?: () => void;
}

export interface RemovePathOptions extends AsyncRetryTiming {
  recursive?: boolean;
  force?: boolean;
  remove?: (path: string, options: { recursive: boolean; force: boolean }) => Promise<void>;
  /** Re-verify caller preconditions before every attempt; async checks are awaited; throwing or rejecting stops retries. */
  prepare?: () => void | Promise<void>;
}

export interface RenamePathSyncOptions extends SyncRetryTiming {
  rename?: (from: string, to: string) => void;
}

export interface RemovePathSyncOptions extends SyncRetryTiming {
  recursive?: boolean;
  force?: boolean;
  remove?: (path: string, options: { recursive: boolean; force: boolean }) => void;
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const defaultSleepSync = (ms: number) => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };
const retryDelays = (platform: NodeJS.Platform | undefined, delays: readonly number[] | undefined) =>
  (platform ?? process.platform) === 'win32' ? (delays ?? WINDOWS_RETRY_DELAYS_MS) : [];
const retryable = (error: unknown, codes: ReadonlySet<string>) => {
  const code = (error as NodeJS.ErrnoException).code;
  return !!code && codes.has(code);
};

async function retryAsync<T>(attempt: () => T | Promise<T>, prepare: (() => void | Promise<void>) | undefined,
  options: AsyncRetryTiming, codes: ReadonlySet<string>): Promise<T> {
  const delays = retryDelays(options.platform, options.delays);
  const sleep = options.sleep ?? defaultSleep;
  for (let index = 0; ; index++) {
    const pending = prepare?.();
    if (pending) await pending;
    try {
      return await attempt();
    } catch (error) {
      if (!retryable(error, codes) || index >= delays.length) throw error;
      await sleep(delays[index]!);
    }
  }
}

function retrySync<T>(attempt: () => T, options: SyncRetryTiming, codes: ReadonlySet<string>): T {
  const delays = retryDelays(options.platform, options.delays);
  const sleep = options.sleep ?? defaultSleepSync;
  for (let index = 0; ; index++) {
    try {
      return attempt();
    } catch (error) {
      if (!retryable(error, codes) || index >= delays.length) throw error;
      sleep(delays[index]!);
    }
  }
}

/**
 * Atomically replace `target` with `source`, re-running `prepare()` before every attempt.
 * On Windows, transient readers (in-process async reads, search indexers, AV) can reject
 * rename-over-existing with EPERM/EACCES/EBUSY until their handle closes; backing off
 * asynchronously lets the event loop drain and re-verifying preserves 409 conflict semantics.
 */
export async function replaceFile<T>(
  source: string,
  target: string,
  prepare: () => T,
  options: ReplaceFileOptions = {},
): Promise<T> {
  const rename = options.rename ?? fsRenameSync;
  let result!: T;
  return retryAsync(() => {
    rename(source, target);
    return result;
  }, () => { result = prepare(); }, options, RETRYABLE_RENAME_CODES);
}

/**
 * Rename a file or directory. On Windows, transient sharing violations from external readers
 * (Defender, indexers) are retried with async backoff so the event loop can drain; other
 * platforms fail immediately. `prepare` runs before every attempt and its errors are not retried.
 * Each attempt renames synchronously right after `prepare`, so the precondition check and commit
 * cannot interleave with other work on the event loop.
 */
export async function renamePath(from: string, to: string, options: RenamePathOptions = {}): Promise<void> {
  const rename = options.rename ?? fsRenameSync;
  await retryAsync(() => rename(from, to), options.prepare, options, RETRYABLE_RENAME_CODES);
}

/**
 * Remove a file or directory with the same transient-lock retry policy as `renamePath`.
 * `prepare` re-verifies preconditions before each attempt and may await async scans; a throw or rejection stops retries.
 */
export async function removePath(path: string, options: RemovePathOptions = {}): Promise<void> {
  const flags = { recursive: options.recursive ?? false, force: options.force ?? false };
  const remove = options.remove ?? ((target, rmOptions) => fsRm(target, rmOptions));
  await retryAsync(() => remove(path, flags), options.prepare, options, RETRYABLE_REMOVE_CODES);
}

/** Synchronous `renamePath` for callers whose existing contract or atomic section cannot yield. */
export function renamePathSync(from: string, to: string, options: RenamePathSyncOptions = {}): void {
  const rename = options.rename ?? fsRenameSync;
  retrySync(() => rename(from, to), options, RETRYABLE_RENAME_CODES);
}

/** Synchronous `removePath` for callers whose existing contract or atomic section cannot yield. */
export function removePathSync(path: string, options: RemovePathSyncOptions = {}): void {
  const flags = { recursive: options.recursive ?? false, force: options.force ?? false };
  const remove = options.remove ?? ((target, rmOptions) => fsRmSync(target, rmOptions));
  retrySync(() => remove(path, flags), options, RETRYABLE_REMOVE_CODES);
}

let cachedWindowsSid: string | undefined;
const windowsSystemTool = (name: string) => join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', name);

function windowsUserSid(): string {
  if (cachedWindowsSid) return cachedWindowsSid;
  const output = execFileSync(windowsSystemTool('whoami.exe'), ['/user', '/fo', 'csv', '/nh'], {
    stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, encoding: 'utf8', timeout: 5_000,
  });
  const sid = /S-\d(?:-\d+)+/.exec(output)?.[0];
  if (!sid) throw new Error('无法确定当前 Windows 用户的 SID');
  cachedWindowsSid = sid;
  return cachedWindowsSid;
}

function runIcacls(path: string, ...args: string[]): string {
  return execFileSync(windowsSystemTool('icacls.exe'), [path, ...args], {
    stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, encoding: 'utf8', timeout: 10_000,
  });
}

function verifyPrivateAcl(path: string, stage: string, sid: string): void {
  const aclFile = join(stage, `.private-acl-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  try {
    runIcacls(path, '/save', aclFile);
    const bytes = readFileSync(aclFile);
    // `icacls /save` writes UTF-16LE on Windows, and some versions omit the BOM.
    // Detect the embedded NULs instead of relying on the optional BOM.
    const text = bytes.includes(0) ? bytes.toString('utf16le') : bytes.toString('utf8');
    const descriptor = text.match(/D:P(?:AI)?((?:\([^\r\n()]*\))+)/)?.[1];
    const aces = descriptor ? [...descriptor.matchAll(/\(([^)]*)\)/g)].map((match) => match[1]) : [];
    const [type, , rights, , , principal] = aces[0]?.split(';') ?? [];
    const principalMatches = principal === sid || (principal === 'LA' && sid.endsWith('-500'));
    if (aces.length !== 1 || type !== 'A' || rights !== 'FA' || !principalMatches) {
      const savedDescriptor = text.split(/\r?\n/).find((line) => line.includes('D:'))?.trim() ?? '(missing)';
      throw new Error(`Windows 私密文件 ACL 不是当前用户独占 FullControl: ${savedDescriptor}`);
    }
  } finally {
    try { fsRmSync(aclFile, { force: true }); } catch { /* preserve the ACL verification error */ }
  }
}

function runFileSecurity(script: string, env: NodeJS.ProcessEnv): string {
  const powershell = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return execFileSync(powershell, [
    '-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand',
    Buffer.from(script, 'utf16le').toString('base64'),
  ], {
    env: { ...process.env, ...env },
    // Include PowerShell engine startup, which can dominate under process contention.
    stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, timeout: 30_000, encoding: 'utf8',
  }).trim();
}

/** Reserve empty files with an exclusive DACL before the caller writes private bytes on Windows. */
export function preparePrivateFiles(paths: readonly string[], stage = paths[0] ? dirname(paths[0]) : ''): void {
  if (process.platform !== 'win32' || !paths.length) return;
  if (!stage || paths.some((path) => dirname(path) !== stage)) throw new Error('私密文件必须位于同一个暂存目录');
  const sid = windowsUserSid();
  // Make the temporary directory private once. Files inherit this ACL while they are created,
  // then receive a protected file DACL before the caller writes any bytes.
  runIcacls(stage, '/reset');
  runIcacls(stage, '/inheritance:r', '/grant:r', `*${sid}:(OI)(CI)F`);
  const created: string[] = [];
  try {
    for (const path of paths) {
      writeFileSync(path, '', { flag: 'wx', mode: 0o600 });
      created.push(path);
    }
    for (const path of paths) {
      runIcacls(path, '/inheritance:r', '/grant:r', `*${sid}:F`);
      verifyPrivateAcl(path, stage, sid);
    }
  } catch (error) {
    for (const path of created.reverse()) {
      try { fsRmSync(path, { force: true }); } catch { /* preserve the original ACL error */ }
    }
    throw error;
  }
}

const WINDOWS_DIRECTORY_ACCESS = `
$ErrorActionPreference = 'Stop'
$path = $env:HOSTLET_PRIVATE_DIRECTORY
$sections = [System.Security.AccessControl.AccessControlSections]::Access
function Set-DirectoryAccess([string]$sddl) {
  $security = [System.Security.AccessControl.DirectorySecurity]::new()
  $security.SetSecurityDescriptorSddlForm($sddl, $sections)
  [System.IO.Directory]::SetAccessControl($path, $security)
}
if ($env:HOSTLET_RESTORE_DACL) {
  Set-DirectoryAccess $env:HOSTLET_RESTORE_DACL
  return
}
$original = [System.IO.Directory]::GetAccessControl($path, $sections).GetSecurityDescriptorSddlForm($sections)
$user = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
try {
  Set-DirectoryAccess "D:P(A;OICI;FA;;;$user)"
  $actual = [System.IO.Directory]::GetAccessControl($path, $sections)
  $rules = @($actual.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier]))
  if (-not $actual.AreAccessRulesProtected -or $rules.Length -ne 1 -or
      $rules[0].IdentityReference.Value -ne $user -or $rules[0].IsInherited -or
      $rules[0].AccessControlType -ne [System.Security.AccessControl.AccessControlType]::Allow -or
      $rules[0].FileSystemRights -ne [System.Security.AccessControl.FileSystemRights]::FullControl -or
      $rules[0].InheritanceFlags -ne [System.Security.AccessControl.InheritanceFlags]'ContainerInherit, ObjectInherit' -or
      $rules[0].PropagationFlags -ne [System.Security.AccessControl.PropagationFlags]::None) {
    throw 'The filesystem did not apply the private directory ACL.'
  }
} catch {
  Set-DirectoryAccess $original
  throw
}
$original
`;

/** Restrict an empty directory before initialization. Restore its prior permissions on rollback. */
export function protectPrivateDirectory(path: string): () => void {
  if (process.platform !== 'win32') {
    const mode = statSync(path).mode & 0o7777;
    chmodSync(path, 0o700);
    return () => chmodSync(path, mode);
  }
  const env = { HOSTLET_PRIVATE_DIRECTORY: path, HOSTLET_RESTORE_DACL: '' };
  const original = runFileSecurity(WINDOWS_DIRECTORY_ACCESS, env);
  return () => { runFileSecurity(WINDOWS_DIRECTORY_ACCESS, { ...env, HOSTLET_RESTORE_DACL: original }); };
}

/** Open with O_NOFOLLOW where the OS supports it. */
export function openNoFollow(path: string, flags: number, mode?: number): number {
  return openSync(path, flags | (constants.O_NOFOLLOW ?? 0), mode);
}

/** Refresh the timestamps on the same file descriptor after a successful read. */
export function readAndTouchFile<T>(path: string, used: Date, read: (fd: number) => T): T {
  // O_RDWR grants FILE_WRITE_ATTRIBUTES on Windows for futimesSync.
  const fd = openNoFollow(path, constants.O_RDWR);
  try {
    const value = read(fd);
    futimesSync(fd, used, used);
    return value;
  } finally {
    closeSync(fd);
  }
}

/** Stage a new file with the original POSIX mode even under a different umask. */
export function writeExclusiveFile(path: string, bytes: Uint8Array, mode: number): void {
  writeFileSync(path, bytes, { flag: 'wx', mode });
  if (process.platform !== 'win32') chmodSync(path, mode);
}

export function linkDirectory(source: string, target: string): void {
  symlinkSync(source, target, process.platform === 'win32' ? 'junction' : 'dir');
}
