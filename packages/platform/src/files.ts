import { execFileSync } from 'node:child_process';
import { chmodSync, closeSync, constants, futimesSync, openSync, renameSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const WINDOWS_REPLACE_DELAYS_MS = [10, 20, 40, 80, 150, 250, 400, 500];
const RETRYABLE_RENAME_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);

/** Serialize async commits touching the same canonical file so retries cannot interleave. */
export function createFileLock(platform: NodeJS.Platform = process.platform) {
  const tails = new Map<string, Promise<void>>();
  return async function withFileLock<T>(file: string, task: () => Promise<T>): Promise<T> {
    const key = platform === 'win32' ? file.toLowerCase() : file;
    const prior = tails.get(key) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const tail = prior.then(() => gate);
    tails.set(key, tail);
    await prior;
    try {
      return await task();
    } finally {
      release();
      if (tails.get(key) === tail) tails.delete(key);
    }
  };
}

export interface ReplaceFileOptions {
  platform?: NodeJS.Platform;
  rename?: (from: string, to: string) => void;
  sleep?: (ms: number) => Promise<void>;
  delays?: readonly number[];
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
  const platform = options.platform ?? process.platform;
  const rename = options.rename ?? renameSync;
  const sleep = options.sleep ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const delays = platform === 'win32' ? (options.delays ?? WINDOWS_REPLACE_DELAYS_MS) : [];
  for (let attempt = 0; ; attempt++) {
    const result = prepare();
    try {
      rename(source, target);
      return result;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (!code || !RETRYABLE_RENAME_CODES.has(code) || attempt >= delays.length) throw error;
      await sleep(delays[attempt]!);
    }
  }
}

const WINDOWS_CREATE_PRIVATE_FILES = `
$ErrorActionPreference = 'Stop'
$user = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
$security = [System.Security.AccessControl.FileSecurity]::new()
$sections = [System.Security.AccessControl.AccessControlSections]::Access
$security.SetSecurityDescriptorSddlForm("D:P(A;;FA;;;$($user.Value))", $sections)
foreach ($path in $env:HOSTLET_PRIVATE_DOCUMENTS.Split([char]10)) {
  $file = [System.IO.FileStream]::new($path, [System.IO.FileMode]::CreateNew,
    [System.Security.AccessControl.FileSystemRights]::Write,
    [System.IO.FileShare]::None, 4096, [System.IO.FileOptions]::None, $security)
  $file.Dispose()
  $actual = [System.IO.File]::GetAccessControl($path, $sections)
  $rules = @($actual.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier]))
  if (-not $actual.AreAccessRulesProtected -or $rules.Length -ne 1 -or
      $rules[0].IdentityReference.Value -ne $user.Value -or $rules[0].IsInherited -or
      $rules[0].AccessControlType -ne [System.Security.AccessControl.AccessControlType]::Allow -or
      $rules[0].FileSystemRights -ne [System.Security.AccessControl.FileSystemRights]::FullControl) {
    throw 'The filesystem did not apply the private file ACL.'
  }
}
`;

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
export function preparePrivateFiles(paths: readonly string[]): void {
  if (process.platform !== 'win32' || !paths.length) return;
  // Windows paths cannot contain a line feed. Splitting them needs no PowerShell module.
  runFileSecurity(WINDOWS_CREATE_PRIVATE_FILES, { HOSTLET_PRIVATE_DOCUMENTS: paths.join('\n') });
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
