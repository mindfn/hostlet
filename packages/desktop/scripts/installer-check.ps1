# Checks the Windows installer around data a user keeps in the program folder (Settings can move the data folder or
# the topics folder there): upgrade and uninstall remove only the program's own files, a reinstall in the same place
# is allowed, an unrelated folder with files in it is refused, the default data folder is the one hostlet uses from a
# terminal and is taken with what it holds, and a refused install (a conflicting /DATADIR, or an
# install whose uninstaller predates the file list) changes nothing. Runs as the current user on a throwaway machine.
#   pwsh scripts/installer-check.ps1 dist\Hostlet-<version>-x64.exe
param([Parameter(Mandatory)][string]$Installer)
$ErrorActionPreference = 'Stop'
$prog = Join-Path $env:LOCALAPPDATA 'Programs\Hostlet'
$work = Join-Path ([IO.Path]::GetTempPath()) ('hostlet-installer-' + [Guid]::NewGuid().ToString('N').Substring(0, 8))
New-Item -ItemType Directory $work | Out-Null
# As a double click starts it. PowerShell 7 hands its own module path down, with which the installer's check for running
# processes (Windows PowerShell) fails and falls back to looking for Hostlet.exe by name.
$env:PSModulePath = [Environment]::GetEnvironmentVariable('PSModulePath', 'Machine')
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
  # The uninstaller copies itself out and returns; the copy removes the files, its own exe last.
  for ($i = 0; $i -lt 180 -and (Test-Path (Join-Path $prog 'Uninstall Hostlet.exe')); $i++) { Start-Sleep 1 }
  Start-Sleep 3
}
$entryKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall'
function Entry { (Get-ChildItem $entryKey | Where-Object { $_.GetValue('DisplayName') -like 'Hostlet*' } | ForEach-Object { $_.GetValue('UninstallString') }) -join '|' }
function Untouched($entry) { $entry -and (Entry) -eq $entry -and (Test-Path (Join-Path $prog 'Uninstall Hostlet.exe')) -and (Test-Path (Join-Path $prog 'Hostlet.exe')) -and (Kept) }
$topic = Join-Path $prog 'topics\top_kept\topic.json'
$library = Join-Path $prog 'data\hostlet.db'
function Keep { New-Item -ItemType Directory -Force (Split-Path $topic), (Split-Path $library) | Out-Null; Set-Content $topic 'kept topic'; Set-Content $library 'kept library' }
function Kept { (Test-Path $topic) -and (Test-Path $library) -and (Get-Content $topic) -eq 'kept topic' -and (Get-Content $library) -eq 'kept library' }

$shared = Join-Path $env:USERPROFILE '.hostlet'
$note = Join-Path $shared 'from-a-terminal.txt'
New-Item -ItemType Directory -Force $shared | Out-Null
Set-Content $note 'kept'
Check 'an install that names no data folder' ((Install @('/S')) -eq 0)
Check 'records the one hostlet uses from a terminal' ((Get-ItemProperty 'HKCU:\Software\Hostlet').DataDir -eq $shared)
Uninstall
Check 'and leaves what it holds' ((Get-Content $note) -eq 'kept')
Remove-Item $note
Remove-Item 'HKCU:\Software\Hostlet' -Recurse

$chosen = Join-Path $work 'data'
New-Item -ItemType Directory -Force $chosen | Out-Null
$preexisting = Join-Path $chosen 'from-before-install.txt'
Set-Content $preexisting 'keep'
$reserved = Join-Path $work 'reserved'
New-Item -ItemType Directory -Force (Join-Path $reserved 'plugins') | Out-Null
Check 'first install rejects a Hostlet-managed name' ((Install @('/S', "/DATADIR=$reserved")) -eq 2)
Check 'reserved-name refusal leaves no program install' (-not (Test-Path (Join-Path $prog 'Hostlet.exe')))
Check 'first install accepts a non-empty data folder' ((Install @('/S', "/DATADIR=$chosen")) -eq 0)
Check 'first install keeps pre-existing data' ((Get-Content $preexisting) -eq 'keep')
Check 'program file list written' (Test-Path (Join-Path $prog 'resources\program-files.txt'))
Check 'program folder recorded' ((Get-ItemProperty 'HKCU:\Software\Hostlet').ProgramDir -eq $prog)

Keep
# What builds up to v0.1.0-alpha.9 left behind.
$copies = Join-Path $env:LOCALAPPDATA 'hostlet-desktop-updater'
Check 'no copy of the installer is kept' (-not (Test-Path $copies))
New-Item -ItemType Directory $copies | Out-Null
Set-Content (Join-Path $copies 'installer.exe') 'an earlier installer'
# Just one process: electron-builder's own check misses it (scripts/dist.mjs).
$running = Start-Process (Join-Path $prog 'resources\node\node.exe') -ArgumentList '-e', 'setInterval(()=>{},1000)' -PassThru -WindowStyle Hidden
Check 'upgrade' ((Install @('/S')) -eq 0)
Check 'upgrade stops what runs from the program folder' ($running.WaitForExit(1000))
Check 'upgrade removes the copy an earlier build kept' (-not (Test-Path $copies))
Check 'upgrade keeps topics and library in the program folder' (Kept)
Check 'upgrade leaves the program in place' (Test-Path (Join-Path $prog 'Hostlet.exe'))

$entry = Entry
Check 'a different /DATADIR for the recorded install is refused' ((Install @('/S', "/DATADIR=$work\elsewhere")) -eq 2)
Check 'that refusal changes nothing' (Untouched $entry)

# End-to-end check of the desktop updater Windows PowerShell helper against this real NSIS installer:
# (1) armed silent upgrade succeeds, keeps data, and launches upgraded app;
# (2) pre-uninstall refusal (/DATADIR mismatch, exit 2 + Hostlet-install-error.txt) reports installer-refused with oldIntact=true;
# (3) missing pending.json aborts as not-armed without running the installer.
$updaterHelperWork = Join-Path $work 'updater-helper'
New-Item -ItemType Directory -Force $updaterHelperWork | Out-Null
$helperScript = Join-Path $updaterHelperWork 'apply.ps1'
$updaterModule = (Resolve-Path (Join-Path $PSScriptRoot '..\updater.mjs')).Path
node -e "import(process.argv[1]).then((m) => process.stdout.write(m.buildWindowsHelperScript()))" ([Uri]$updaterModule).AbsoluteUri | Set-Content -LiteralPath $helperScript -Encoding UTF8
$installerSha = (Get-FileHash -LiteralPath $Installer -Algorithm SHA256).Hash.ToLowerInvariant()

$helperPending = Join-Path $updaterHelperWork 'pending.json'
$helperStarted = Join-Path $updaterHelperWork 'helper-started.json'
$helperReport = Join-Path $updaterHelperWork 'helper-report.json'
$helperLog = Join-Path $updaterHelperWork 'apply.log'
$helperLaunched = Join-Path $updaterHelperWork 'launched.txt'
$helperJob = Join-Path $updaterHelperWork 'job.json'
@{ taskId = 'upd_1111222233334444'; stage = 'armed' } | ConvertTo-Json | Set-Content -LiteralPath $helperPending -Encoding UTF8
@{
  taskId = 'upd_1111222233334444'
  targetVersion = '0.1.0-alpha.11'
  desktopPid = 0
  hostPid = 0
  pendingFile = $helperPending
  startedFile = $helperStarted
  reportFile = $helperReport
  logFile = $helperLog
  packagePath = $Installer
  expectedSha256 = $installerSha
  programDir = $prog
  recoveryPath = (Join-Path $updaterHelperWork 'RECOVERY.txt')
  waitExitSec = 10
  bootObserveSec = 1
  headless = $true
  launchCommand = "Set-Content -LiteralPath '$helperLaunched' -Value 'launched'; Remove-Item -LiteralPath '$helperPending' -Force -ErrorAction SilentlyContinue"
} | ConvertTo-Json | Set-Content -LiteralPath $helperJob -Encoding UTF8
$hp = Start-Process -FilePath 'powershell.exe' -ArgumentList @('-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', $helperScript, '-JobFile', $helperJob) -PassThru -WindowStyle Hidden
if (-not $hp.WaitForExit(300000)) { $hp.Kill($true); throw 'updater helper silent upgrade did not finish' }
$hrep = Get-Content -LiteralPath $helperReport -Raw | ConvertFrom-Json
Check 'updater helper silent upgrade writes started marker' (Test-Path -LiteralPath $helperStarted)
Check 'updater helper silent upgrade reports launched' ($hrep.outcome -eq 'launched')
Check 'updater helper silent upgrade launches upgraded app' ((Test-Path -LiteralPath $helperLaunched) -and (Get-Content -LiteralPath $helperLaunched) -eq 'launched')
Check 'updater helper silent upgrade keeps data in program folder' (Kept)

$refusePending = Join-Path $updaterHelperWork 'pending-refuse.json'
$refuseReport = Join-Path $updaterHelperWork 'report-refuse.json'
$refuseOldRelaunched = Join-Path $updaterHelperWork 'old-relaunched.txt'
$refuseJob = Join-Path $updaterHelperWork 'job-refuse.json'
@{ taskId = 'upd_5555666677778888'; stage = 'armed' } | ConvertTo-Json | Set-Content -LiteralPath $refusePending -Encoding UTF8
@{
  taskId = 'upd_5555666677778888'
  targetVersion = '0.1.0-alpha.11'
  desktopPid = 0
  hostPid = 0
  pendingFile = $refusePending
  startedFile = (Join-Path $updaterHelperWork 'started-refuse.json')
  reportFile = $refuseReport
  logFile = $helperLog
  packagePath = $Installer
  expectedSha256 = $installerSha
  programDir = $prog
  recoveryPath = (Join-Path $updaterHelperWork 'RECOVERY.txt')
  waitExitSec = 10
  bootObserveSec = 1
  headless = $true
  installerArgs = @('/S', "/DATADIR=$work\elsewhere")
  relaunchOldCommand = "Set-Content -LiteralPath '$refuseOldRelaunched' -Value 'old'"
} | ConvertTo-Json | Set-Content -LiteralPath $refuseJob -Encoding UTF8
$hrp = Start-Process -FilePath 'powershell.exe' -ArgumentList @('-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', $helperScript, '-JobFile', $refuseJob) -PassThru -WindowStyle Hidden
if (-not $hrp.WaitForExit(300000)) { $hrp.Kill($true); throw 'updater helper refusal check did not finish' }
for ($i = 0; $i -lt 100 -and -not (Test-Path -LiteralPath $refuseOldRelaunched); $i++) { Start-Sleep -Milliseconds 100 }
$rrep = Get-Content -LiteralPath $refuseReport -Raw | ConvertFrom-Json
Check 'updater helper classifies pre-uninstall refusal with oldIntact=true' ($rrep.outcome -eq 'installer-refused' -and $rrep.oldIntact -eq $true)
Check 'updater helper relaunches intact old app on pre-uninstall refusal' (Test-Path -LiteralPath $refuseOldRelaunched)
Check 'updater helper refusal leaves existing install untouched' (Untouched $entry)

$notArmedReport = Join-Path $updaterHelperWork 'report-not-armed.json'
$notArmedJob = Join-Path $updaterHelperWork 'job-not-armed.json'
@{
  taskId = 'upd_9999aaaabbbbcccc'
  targetVersion = '0.1.0-alpha.11'
  desktopPid = 0
  hostPid = 0
  pendingFile = (Join-Path $updaterHelperWork 'missing-pending.json')
  startedFile = (Join-Path $updaterHelperWork 'started-not-armed.json')
  reportFile = $notArmedReport
  logFile = $helperLog
  packagePath = $Installer
  expectedSha256 = $installerSha
  programDir = $prog
  recoveryPath = (Join-Path $updaterHelperWork 'RECOVERY.txt')
  waitExitSec = 10
  bootObserveSec = 1
  headless = $true
} | ConvertTo-Json | Set-Content -LiteralPath $notArmedJob -Encoding UTF8
$hnap = Start-Process -FilePath 'powershell.exe' -ArgumentList @('-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', $helperScript, '-JobFile', $notArmedJob) -PassThru -WindowStyle Hidden
if (-not $hnap.WaitForExit(60000)) { $hnap.Kill($true); throw 'updater helper not-armed check did not finish' }
$narep = Get-Content -LiteralPath $notArmedReport -Raw | ConvertFrom-Json
Check 'updater helper aborts as not-armed when pending.json is absent' ($narep.outcome -eq 'not-armed' -and $narep.oldIntact -eq $true)

# An install from before the file list: its uninstaller, which an upgrade runs first, deletes the folder whole.
$list = Join-Path $prog 'resources\program-files.txt'
Rename-Item $list 'program-files.txt.aside'
$empty = Join-Path $work 'empty'
Check 'upgrading an install without the file list is refused' ((Install @('/S')) -eq 2)
Check 'so is installing it elsewhere' ((Install @('/S', "/D=$empty")) -eq 2)
Check 'those refusals change nothing' ((Untouched $entry) -and -not (Test-Path (Join-Path $empty 'Hostlet.exe')))
Rename-Item "$list.aside" 'program-files.txt'

Uninstall
Check 'uninstall removes the program' (-not (Test-Path (Join-Path $prog 'Hostlet.exe')))
Check 'uninstall keeps topics and library' (Kept)
$left = Get-ChildItem $prog -Recurse -File | Where-Object { $_.FullName -ne $topic -and $_.FullName -ne $library }
Check "uninstall leaves no program files ($(($left | ForEach-Object Name) -join ', '))" (-not $left)

# A folder of the program that is still there cannot be moved into place whole: the installer copies into it.
$own = Join-Path $prog 'resources\mine\notes.txt'
New-Item -ItemType Directory (Split-Path $own) | Out-Null
Set-Content $own 'kept note'
Check 'reinstall over the kept data' ((Install @('/S')) -eq 0)
Check 'reinstall keeps topics and library' (Kept)
Check 'reinstall keeps a file in resources' ((Get-Content $own) -eq 'kept note')
$missing = Get-Content (Join-Path $prog 'resources\program-files.txt') -Encoding Unicode | Where-Object { $_ -and -not $_.StartsWith('dir:') -and -not (Test-Path -LiteralPath (Join-Path $prog $_)) }
Check "reinstall puts the program back ($(@($missing).Count) missing)" (-not $missing)

$other = Join-Path $work 'other'
New-Item -ItemType Directory $other | Out-Null
Set-Content (Join-Path $other 'notes.txt') 'not hostlet'
Check 'an unrelated folder with files is refused' ((Install @('/S', "/D=$other")) -eq 2)
Check 'its files are kept' (Test-Path (Join-Path $other 'notes.txt'))

Uninstall
Remove-Item $work -Recurse -Force -ErrorAction SilentlyContinue
if ($failed) { throw "$failed installer check(s) failed" }
