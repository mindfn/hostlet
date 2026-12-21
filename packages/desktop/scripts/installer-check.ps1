# Checks the Windows installer around data a user keeps in the program folder (Settings can move the data folder or
# the topics folder there): upgrade and uninstall remove only the program's own files, a reinstall in the same place
# is allowed, and an unrelated folder with files in it is refused. Runs as the current user on a throwaway machine.
#   pwsh scripts/installer-check.ps1 dist\Hostlet-<version>-x64.exe
param([Parameter(Mandatory)][string]$Installer)
$ErrorActionPreference = 'Stop'
$prog = Join-Path $env:LOCALAPPDATA 'Programs\Hostlet'
$work = Join-Path ([IO.Path]::GetTempPath()) ('hostlet-installer-' + [Guid]::NewGuid().ToString('N').Substring(0, 8))
New-Item -ItemType Directory $work | Out-Null
$failed = 0
function Check($what, $ok) { if ($ok) { "ok   $what" } else { "FAIL $what"; $script:failed++ } }
function Install([string[]]$a) {
  $p = Start-Process $Installer -ArgumentList $a -PassThru
  if (-not $p.WaitForExit(300000)) { $p.Kill($true); throw "installer did not finish: $a" }
  $p.ExitCode
}
function Uninstall {
  $p = Start-Process (Join-Path $prog 'Uninstall Hostlet.exe') -ArgumentList '/S', '/currentuser' -PassThru
  $p.WaitForExit(300000) | Out-Null
  # The uninstaller copies itself out and returns; the copy removes the files.
  for ($i = 0; $i -lt 120 -and (Test-Path (Join-Path $prog 'Hostlet.exe')); $i++) { Start-Sleep 1 }
  Start-Sleep 3
}
$topic = Join-Path $prog 'topics\top_kept\topic.json'
$library = Join-Path $prog 'data\hostlet.db'
function Keep { New-Item -ItemType Directory -Force (Split-Path $topic), (Split-Path $library) | Out-Null; Set-Content $topic 'kept topic'; Set-Content $library 'kept library' }
function Kept { (Test-Path $topic) -and (Test-Path $library) -and (Get-Content $topic) -eq 'kept topic' -and (Get-Content $library) -eq 'kept library' }

Check 'first install' ((Install @('/S', "/DATADIR=$work\data")) -eq 0)
Check 'program file list written' (Test-Path (Join-Path $prog 'resources\program-files.txt'))
Check 'program folder recorded' ((Get-ItemProperty 'HKCU:\Software\Hostlet').ProgramDir -eq $prog)

Keep
Check 'upgrade' ((Install @('/S')) -eq 0)
Check 'upgrade keeps topics and library in the program folder' (Kept)
Check 'upgrade leaves the program in place' (Test-Path (Join-Path $prog 'Hostlet.exe'))

Uninstall
Check 'uninstall removes the program' (-not (Test-Path (Join-Path $prog 'Hostlet.exe')))
Check 'uninstall keeps topics and library' (Kept)
$left = Get-ChildItem $prog -Recurse -File | Where-Object { $_.FullName -ne $topic -and $_.FullName -ne $library }
Check "uninstall leaves no program files ($(($left | ForEach-Object Name) -join ', '))" (-not $left)

Check 'reinstall over the kept data' ((Install @('/S')) -eq 0)
Check 'reinstall keeps topics and library' (Kept)
Check 'reinstall puts the program back' (Test-Path (Join-Path $prog 'Hostlet.exe'))

$other = Join-Path $work 'other'
New-Item -ItemType Directory $other | Out-Null
Set-Content (Join-Path $other 'notes.txt') 'not hostlet'
Check 'an unrelated folder with files is refused' ((Install @('/S', "/D=$other")) -eq 2)
Check 'its files are kept' (Test-Path (Join-Path $other 'notes.txt'))

Uninstall
Remove-Item $work -Recurse -Force -ErrorAction SilentlyContinue
if ($failed) { throw "$failed installer check(s) failed" }
