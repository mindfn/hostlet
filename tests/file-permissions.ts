import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { statSync } from 'node:fs';

export function assertPrivateFile(path: string): void {
  if (process.platform !== 'win32') {
    assert.equal(statSync(path).mode & 0o777, 0o600, path);
    return;
  }
  const result = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `
$ErrorActionPreference = 'Stop'
$sections = [System.Security.AccessControl.AccessControlSections]::Access
$acl = [System.IO.File]::GetAccessControl($env:HOSTLET_TEST_PRIVATE_FILE, $sections)
[pscustomobject]@{
  user = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
  protected = $acl.AreAccessRulesProtected
  rules = @($acl.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier]) | ForEach-Object {
    [pscustomobject]@{
      sid = $_.IdentityReference.Value
      type = [string]$_.AccessControlType
      rights = [string]$_.FileSystemRights
      inherited = $_.IsInherited
    }
  })
} | ConvertTo-Json -Compress
`], {
    env: { ...process.env, HOSTLET_TEST_PRIVATE_FILE: path },
    encoding: 'utf8', windowsHide: true, timeout: 10_000,
  });
  const acl = JSON.parse(result);
  assert.equal(acl.protected, true, path);
  assert.deepEqual(acl.rules, [{ sid: acl.user, type: 'Allow', rights: 'FullControl', inherited: false }], path);
}
