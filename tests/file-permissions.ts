import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { statSync } from 'node:fs';

type WindowsAccess = {
  user: string;
  protected: boolean;
  rules: { sid: string; type: string; rights: string; inherited: boolean; inheritance: number; propagation: number }[];
  sddl: string;
};

function readWindowsAccess(path: string, directory: boolean): WindowsAccess {
  const result = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `
$ErrorActionPreference = 'Stop'
$sections = [System.Security.AccessControl.AccessControlSections]::Access
if ($env:HOSTLET_TEST_IS_DIRECTORY -eq '1') {
  $acl = [System.IO.Directory]::GetAccessControl($env:HOSTLET_TEST_PRIVATE_FILE, $sections)
} else {
  $acl = [System.IO.File]::GetAccessControl($env:HOSTLET_TEST_PRIVATE_FILE, $sections)
}
[pscustomobject]@{
  user = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
  sddl = $acl.GetSecurityDescriptorSddlForm($sections)
  protected = $acl.AreAccessRulesProtected
  rules = @($acl.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier]) | ForEach-Object {
    [pscustomobject]@{
      sid = $_.IdentityReference.Value
      type = [string]$_.AccessControlType
      rights = [string]$_.FileSystemRights
      inherited = $_.IsInherited
      inheritance = [int]$_.InheritanceFlags
      propagation = [int]$_.PropagationFlags
    }
  })
} | ConvertTo-Json -Compress
`], {
    env: { ...process.env, HOSTLET_TEST_PRIVATE_FILE: path, HOSTLET_TEST_IS_DIRECTORY: directory ? '1' : '0' },
    encoding: 'utf8', windowsHide: true, timeout: 10_000,
  });
  return JSON.parse(result) as WindowsAccess;
}

function assertPrivateAccess(path: string, directory: boolean): void {
  const acl = readWindowsAccess(path, directory);
  assert.equal(acl.protected, true, path);
  assert.deepEqual(acl.rules, [{
    sid: acl.user, type: 'Allow', rights: 'FullControl', inherited: false,
    inheritance: directory ? 3 : 0, propagation: 0,
  }], path);
}

export function assertPrivateFile(path: string): void {
  if (process.platform !== 'win32') {
    assert.equal(statSync(path).mode & 0o777, 0o600, path);
    return;
  }
  assertPrivateAccess(path, false);
}

// The first Windows ACL write can set SE_DACL_AUTO_INHERITED. Seed a distinct explicit
// rule before taking the snapshot, so restoring only the parent's rules cannot pass.
export function setCustomDirectoryAccess(path: string): void {
  execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `
$ErrorActionPreference = 'Stop'
$path = $env:HOSTLET_TEST_PRIVATE_FILE
$user = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
$acl = [System.IO.Directory]::GetAccessControl($path, [System.Security.AccessControl.AccessControlSections]::Access)
$acl.AddAccessRule([System.Security.AccessControl.FileSystemAccessRule]::new($user,
  [System.Security.AccessControl.FileSystemRights]::ReadAttributes, [System.Security.AccessControl.AccessControlType]::Allow))
[System.IO.Directory]::SetAccessControl($path, $acl)
`], {
    env: { ...process.env, HOSTLET_TEST_PRIVATE_FILE: path }, windowsHide: true, timeout: 10_000,
  });
}

export function directoryPermissions(path: string): string | number {
  if (process.platform !== 'win32') return statSync(path).mode & 0o777;
  const result = readWindowsAccess(path, true).sddl;
  assert.ok(result.startsWith('D:'), path);
  return result;
}

export function assertPrivateDirectory(path: string): void {
  if (process.platform !== 'win32') {
    assert.equal(statSync(path).mode & 0o777, 0o700, path);
    return;
  }
  assertPrivateAccess(path, true);
}
