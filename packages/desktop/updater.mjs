// Pure-Node desktop shell updater: private keyed socket/pipe control server, exclusive package staging,
// no-force-kill upgrade shutdown coordination, single-writer task settlement, and detached OS helpers
// (macOS hdiutil+ditto+two-step mv / read-only open-dmg fallback; Windows NSIS /S silent upgrade).
// Kept free of Electron imports so every recovery path runs in cross-platform unit & integration tests.
import { spawn } from 'node:child_process';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  accessSync, chmodSync, closeSync, constants, createReadStream, existsSync, lstatSync,
  mkdirSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync,
  unlinkSync, writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path';

export const UPDATER_KEY_HEADER = 'x-hostlet-updater-key';
export const MAX_UNIX_SOCKET_BYTES = 100;
const MAX_BODY_BYTES = 64 * 1024;
const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const TASK_ID_RE = /^upd_[a-f0-9]{16,32}$/;
const SHA256_RE = /^[a-f0-9]{64}$/;

function keyMatches(candidate, expected) {
  if (typeof candidate !== 'string' || typeof expected !== 'string') return false;
  const a = Buffer.from(candidate, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length || b.length === 0) return false;
  return timingSafeEqual(a, b);
}

export function isSafeVersion(version) {
  return typeof version === 'string' && version.length <= 128 && SEMVER_RE.test(version);
}

export function isSafeTaskId(taskId) {
  return typeof taskId === 'string' && TASK_ID_RE.test(taskId);
}

export function isSafeSha256(hex) {
  return typeof hex === 'string' && SHA256_RE.test(hex);
}

export function expectedDesktopAssetName(version, platform = process.platform, arch = process.arch) {
  if (!isSafeVersion(version)) return null;
  if (platform === 'darwin' && (arch === 'arm64' || arch === 'x64')) return `Hostlet-${version}-${arch}.dmg`;
  if (platform === 'win32' && arch === 'x64') return `Hostlet-${version}-x64.exe`;
  return null;
}

export function resolveUpdaterSocketPath(userDataDir, { platform = process.platform, tmpDir = tmpdir() } = {}) {
  if (platform === 'win32') return `\\\\.\\pipe\\hostlet-updater-${randomBytes(16).toString('hex')}`;
  const preferred = posix.join(userDataDir, 'run', 'updater.sock');
  if (Buffer.byteLength(preferred, 'utf8') < MAX_UNIX_SOCKET_BYTES) return preferred;
  const digest = createHash('sha256').update(userDataDir).digest('hex').slice(0, 12);
  const inTmp = posix.join(tmpDir, `hostlet-upd-${digest}`, 'u.sock');
  if (Buffer.byteLength(inTmp, 'utf8') < MAX_UNIX_SOCKET_BYTES) return inTmp;
  return posix.join('/tmp', `hl-u-${digest}`, 'u.sock');
}

export function resolveMacAppPath(execPath) {
  if (typeof execPath !== 'string' || !execPath) return null;
  const candidate = resolve(execPath, '..', '..', '..');
  if (!candidate.endsWith('.app')) return null;
  if (!existsSync(join(candidate, 'Contents', 'Info.plist'))) return null;
  return candidate;
}

export function physicalPath(targetPath) {
  const resolved = resolve(targetPath);
  if (existsSync(resolved) || dirname(resolved) === resolved) {
    try { return realpathSync.native(resolved); }
    catch { return resolved; }
  }
  return join(physicalPath(dirname(resolved)), basename(resolved));
}

function normalizeForCompare(targetPath, platform = process.platform) {
  const resolved = physicalPath(targetPath).replace(/[\\/]+$/, '') || targetPath;
  return platform === 'darwin' || platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export function samePath(a, b, platform = process.platform) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a.trim() || !b.trim()) return false;
  return normalizeForCompare(a, platform) === normalizeForCompare(b, platform);
}

function isWithinNormalized(parent, child) {
  if (parent === child) return true;
  const rel = relative(parent, child);
  return rel !== '' && rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel);
}

export function pathsOverlap(a, b, platform = process.platform) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a.trim() || !b.trim()) return false;
  const lexA = resolve(a), lexB = resolve(b);
  const fold = (p) => (platform === 'darwin' || platform === 'win32' ? p.toLowerCase() : p);
  if (isWithinNormalized(fold(lexA), fold(lexB)) || isWithinNormalized(fold(lexB), fold(lexA))) return true;
  const physA = normalizeForCompare(a, platform);
  const physB = normalizeForCompare(b, platform);
  return isWithinNormalized(physA, physB) || isWithinNormalized(physB, physA);
}

export function sha256File(filePath) {
  return new Promise((resolveHash, rejectHash) => {
    const hash = createHash('sha256');
    const stream = createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.once('error', rejectHash);
    stream.once('end', () => resolveHash(hash.digest('hex')));
  });
}

function readJsonSafe(filePath, fallback = null) {
  if (!existsSync(filePath)) return fallback;
  try { return JSON.parse(readFileSync(filePath, 'utf8')); }
  catch { return fallback; }
}

function writeJsonAtomic(filePath, data) {
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
  const temp = `${filePath}.tmp.${process.pid}.${randomBytes(6).toString('hex')}`;
  writeFileSync(temp, `${JSON.stringify(data, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  renameSync(temp, filePath);
}

function writeTextAtomic(filePath, text) {
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
  const temp = `${filePath}.tmp.${process.pid}.${randomBytes(6).toString('hex')}`;
  writeFileSync(temp, text, { encoding: 'utf8', mode: 0o600 });
  renameSync(temp, filePath);
}

/** Check whether a macOS `.app` bundle can be safely replaced in place without touching protected data dirs. */
export function inspectMacReplaceTarget(appPath, protectedDirs = [], { liveProbe = false } = {}) {
  if (!appPath || !appPath.endsWith('.app')) return { ok: false, reason: 'invalid-app-path' };
  if (appPath.includes('/AppTranslocation/')) return { ok: false, reason: 'app-translocation' };
  let st;
  try { st = lstatSync(appPath); }
  catch { return { ok: false, reason: 'missing-app' }; }
  if (!st.isDirectory() || st.isSymbolicLink()) return { ok: false, reason: 'not-directory' };
  for (const dir of protectedDirs) {
    if (dir && pathsOverlap(appPath, dir, 'darwin')) return { ok: false, reason: 'data-inside-app' };
  }
  const parent = dirname(appPath);
  try {
    accessSync(parent, constants.W_OK);
    accessSync(appPath, constants.W_OK);
  } catch {
    return { ok: false, reason: 'not-writable' };
  }
  if (liveProbe) {
    const probe = join(parent, `.hostlet-update-probe-${process.pid}-${randomBytes(6).toString('hex')}`);
    try {
      const fd = openSync(probe, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
      closeSync(fd);
      unlinkSync(probe);
    } catch {
      return { ok: false, reason: 'probe-failed' };
    }
  }
  return { ok: true };
}

function shQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

/** Build the self-contained POSIX /bin/sh macOS upgrade helper (no Xcode CLT / python3 / app-bundle deps). */
export function buildMacHelperScript(job) {
  const lines = [
    '#!/bin/sh',
    'set -u',
    `TASK_ID=${shQuote(job.taskId)}`,
    `TARGET_VERSION=${shQuote(job.targetVersion)}`,
    `DESKTOP_PID=${shQuote(String(job.desktopPid))}`,
    `HOST_PID=${shQuote(job.hostPid ? String(job.hostPid) : '')}`,
    `PENDING_FILE=${shQuote(job.pendingFile)}`,
    `STARTED_FILE=${shQuote(job.startedFile)}`,
    `REPORT_FILE=${shQuote(job.reportFile)}`,
    `LOG_FILE=${shQuote(job.logFile)}`,
    `PKG_PATH=${shQuote(job.packagePath)}`,
    `EXPECTED_SHA=${shQuote(job.expectedSha256)}`,
    `APP_PATH=${shQuote(job.appPath)}`,
    `BACKUP_PATH=${shQuote(job.backupPath)}`,
    `STAGE_PATH=${shQuote(job.stagePath)}`,
    `MOUNT_DIR=${shQuote(job.mountDir)}`,
    `WAIT_EXIT_SEC=${shQuote(String(job.waitExitSec ?? 30))}`,
    `BOOT_OBSERVE_SEC=${shQuote(String(job.bootObserveSec ?? 30))}`,
    `LAUNCH_ENV_HOME=${shQuote(job.launchEnvHome ?? '')}`,
    `LAUNCH_ENV_TOPICS=${shQuote(job.launchEnvTopics ?? '')}`,
    `LAUNCH_CMD=${shQuote(job.launchCommand ?? '')}`,
    `RELAUNCH_OLD_CMD=${shQuote(job.relaunchOldCommand ?? '')}`,
    `SIMULATE_FAIL_STAGE=${shQuote(job.simulateFailStage ?? '')}`,
    `STARTUP_DELAY_MS=${shQuote(String(job.startupDelayMs ?? 0))}`,
    '',
    'log() { printf "%s %s\\n" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$1" >> "$LOG_FILE"; }',
    'json_str() { printf "%s" "$1" | tr "\\r\\n\\t" "   " | sed \'s/\\\\/\\\\\\\\/g; s/"/\\\\"/g\'; }',
    'write_atomic() {',
    '  dst="$1"; body="$2"; tmp="${dst}.tmp.$$"',
    '  printf "%s\\n" "$body" > "$tmp" && mv "$tmp" "$dst"',
    '}',
    'write_report() {',
    '  outcome="$1"; intact="$2"; code="$3"; err="$4"',
    '  now_ms="$(($(date +%s) * 1000))"',
    '  esc_err="$(json_str "$err")"',
    '  write_atomic "$REPORT_FILE" "{\\"taskId\\":\\"$TASK_ID\\",\\"outcome\\":\\"$outcome\\",\\"oldIntact\\":$intact,\\"exitCode\\":$code,\\"error\\":\\"$esc_err\\",\\"at\\":$now_ms}"',
    '}',
    'MOUNTED=0',
    'cleanup() {',
    '  if [ "$MOUNTED" = "1" ]; then',
    '    /usr/bin/hdiutil detach "$MOUNT_DIR" -quiet 2>>"$LOG_FILE" || /usr/bin/hdiutil detach "$MOUNT_DIR" -force -quiet 2>>"$LOG_FILE" || true',
    '  fi',
    '  rmdir "$MOUNT_DIR" 2>/dev/null || true',
    '}',
    'trap cleanup EXIT',
    'relaunch_app() {',
    '  target="$1"; override="$2"',
    '  if [ -n "$override" ]; then',
    '    /bin/sh -c "$override" "$target" >>"$LOG_FILE" 2>&1 &',
    '    LAUNCHED_PID=$!',
    '    return 0',
    '  fi',
    '  if [ -n "$LAUNCH_ENV_HOME" ] && [ -n "$LAUNCH_ENV_TOPICS" ]; then',
    '    /usr/bin/open -n -W --env "HOSTLET_HOME=$LAUNCH_ENV_HOME" --env "HOSTLET_TOPICS_DIR=$LAUNCH_ENV_TOPICS" "$target" >>"$LOG_FILE" 2>&1 &',
    '  elif [ -n "$LAUNCH_ENV_HOME" ]; then',
    '    /usr/bin/open -n -W --env "HOSTLET_HOME=$LAUNCH_ENV_HOME" "$target" >>"$LOG_FILE" 2>&1 &',
    '  elif [ -n "$LAUNCH_ENV_TOPICS" ]; then',
    '    /usr/bin/open -n -W --env "HOSTLET_TOPICS_DIR=$LAUNCH_ENV_TOPICS" "$target" >>"$LOG_FILE" 2>&1 &',
    '  else',
    '    /usr/bin/open -n -W "$target" >>"$LOG_FILE" 2>&1 &',
    '  fi',
    '  LAUNCHED_PID=$!',
    '}',
    'if [ "$STARTUP_DELAY_MS" -gt 0 ] 2>/dev/null; then',
    '  sleep_sec="$(awk "BEGIN { printf \\"%.3f\\", $STARTUP_DELAY_MS / 1000 }")"',
    '  sleep "$sleep_sec"',
    'fi',
    'now_ms="$(($(date +%s) * 1000))"',
    'write_atomic "$STARTED_FILE" "{\\"taskId\\":\\"$TASK_ID\\",\\"pid\\":$$,\\"at\\":$now_ms}"',
    'log "helper started pid=$$ task=$TASK_ID target=$TARGET_VERSION"',
    '',
    '# Wait for desktop shell (and host if given) to exit.',
    'ticks=$((WAIT_EXIT_SEC * 10))',
    'i=0',
    'while [ "$i" -lt "$ticks" ]; do',
    '  alive=0',
    '  if [ -n "$DESKTOP_PID" ] && kill -0 "$DESKTOP_PID" 2>/dev/null; then alive=1; fi',
    '  if [ -n "$HOST_PID" ] && kill -0 "$HOST_PID" 2>/dev/null; then alive=1; fi',
    '  if [ "$alive" = "0" ]; then break; fi',
    '  sleep 0.1',
    '  i=$((i + 1))',
    'done',
    'if [ "$i" -ge "$ticks" ]; then',
    '  log "timeout waiting for old process exit"',
    '  write_report "wait-exit-timeout" true 1 "Previous Hostlet process did not exit in time"',
    '  exit 1',
    'fi',
    '',
    '# Confirm pending.json is still armed for this exact taskId before touching anything.',
    'if [ ! -f "$PENDING_FILE" ]; then',
    '  log "pending.json missing; aborting without modifying app"',
    '  write_report "not-armed" true 0 "Upgrade task was cancelled before installation"',
    '  exit 0',
    'fi',
    'P_TASK="$(/usr/bin/plutil -extract taskId raw "$PENDING_FILE" 2>/dev/null || true)"',
    'P_STAGE="$(/usr/bin/plutil -extract stage raw "$PENDING_FILE" 2>/dev/null || true)"',
    'if [ "$P_TASK" != "$TASK_ID" ] || [ "$P_STAGE" != "armed" ]; then',
    '  log "pending.json not armed (task=$P_TASK stage=$P_STAGE); aborting"',
    '  write_report "not-armed" true 0 "Upgrade task is no longer armed"',
    '  exit 0',
    'fi',
    '',
    '# Re-verify SHA-256 of the exact package file right before mounting.',
    'ACTUAL_SHA="$(/usr/bin/shasum -a 256 "$PKG_PATH" 2>>"$LOG_FILE" | awk \'{print $1}\')"',
    'if [ "$ACTUAL_SHA" != "$EXPECTED_SHA" ]; then',
    '  log "sha256 mismatch actual=$ACTUAL_SHA expected=$EXPECTED_SHA"',
    '  write_report "hash-mismatch" true 1 "Installer SHA-256 check failed before mount"',
    '  relaunch_app "$APP_PATH" "$RELAUNCH_OLD_CMD"',
    '  exit 1',
    'fi',
    '',
    'mkdir -p "$MOUNT_DIR"',
    'if ! /usr/bin/hdiutil attach -nobrowse -readonly -mountpoint "$MOUNT_DIR" "$PKG_PATH" >>"$LOG_FILE" 2>&1; then',
    '  log "hdiutil attach failed"',
    '  write_report "mount-failed" true 1 "Could not mount verified disk image"',
    '  relaunch_app "$APP_PATH" "$RELAUNCH_OLD_CMD"',
    '  exit 1',
    'fi',
    'MOUNTED=1',
    'SRC_APP="$MOUNT_DIR/Hostlet.app"',
    'if [ ! -d "$SRC_APP" ] || [ -L "$SRC_APP" ] || [ ! -f "$SRC_APP/Contents/Info.plist" ]; then',
    '  log "mounted image missing valid Hostlet.app"',
    '  write_report "invalid-image" true 1 "Mounted disk image does not contain a valid Hostlet.app"',
    '  relaunch_app "$APP_PATH" "$RELAUNCH_OLD_CMD"',
    '  exit 1',
    'fi',
    '',
    'rm -rf "$STAGE_PATH" "$BACKUP_PATH"',
    'if ! /usr/bin/ditto "$SRC_APP" "$STAGE_PATH" >>"$LOG_FILE" 2>&1; then',
    '  rm -rf "$STAGE_PATH"',
    '  log "ditto copy failed"',
    '  write_report "stage-failed" true 1 "Could not stage new Hostlet.app"',
    '  relaunch_app "$APP_PATH" "$RELAUNCH_OLD_CMD"',
    '  exit 1',
    'fi',
    '/usr/bin/xattr -dr com.apple.quarantine "$STAGE_PATH" 2>/dev/null || true',
    '',
    'if ! mv "$APP_PATH" "$BACKUP_PATH" >>"$LOG_FILE" 2>&1; then',
    '  rm -rf "$STAGE_PATH"',
    '  log "first rename failed"',
    '  write_report "swap-pre-failed" true 1 "Could not move existing Hostlet.app aside"',
    '  relaunch_app "$APP_PATH" "$RELAUNCH_OLD_CMD"',
    '  exit 1',
    'fi',
    'if [ "$SIMULATE_FAIL_STAGE" = "mid-swap-crash" ]; then',
    '  log "simulated hard interruption after moving existing app to backup"',
    '  exit 99',
    'fi',
    'SWAP_OK=0',
    'if [ "$SIMULATE_FAIL_STAGE" != "second-mv" ] && mv "$STAGE_PATH" "$APP_PATH" >>"$LOG_FILE" 2>&1; then',
    '  SWAP_OK=1',
    'fi',
    'if [ "$SWAP_OK" != "1" ]; then',
    '  log "second rename failed; attempting rollback"',
    '  if [ "$SIMULATE_FAIL_STAGE" != "rollback-fail" ] && mv "$BACKUP_PATH" "$APP_PATH" >>"$LOG_FILE" 2>&1 && [ -f "$APP_PATH/Contents/Info.plist" ]; then',
    '    rm -rf "$STAGE_PATH"',
    '    log "rollback succeeded"',
    '    write_report "swap-rollback" true 1 "Could not place new Hostlet.app; previous version was restored"',
    '    relaunch_app "$APP_PATH" "$RELAUNCH_OLD_CMD"',
    '    exit 1',
    '  else',
    '    log "rollback failed; backup and stage preserved"',
    '    write_report "swap-failed" false 1 "Replacement failed and rollback did not complete; follow RECOVERY.txt"',
    '    exit 1',
    '  fi',
    'fi',
    '',
    '/usr/bin/hdiutil detach "$MOUNT_DIR" -quiet 2>>"$LOG_FILE" || /usr/bin/hdiutil detach "$MOUNT_DIR" -force -quiet 2>>"$LOG_FILE" || true',
    'MOUNTED=0',
    'write_report "launched" false 0 ""',
    'log "app replaced; launching new version"',
    'relaunch_app "$APP_PATH" "$LAUNCH_CMD"',
    '',
    '# Observe newly launched process without ever modifying pending.json or last-result.json.',
    'obs_ticks=$((BOOT_OBSERVE_SEC * 10))',
    'j=0',
    'while [ "$j" -lt "$obs_ticks" ]; do',
    '  if [ ! -f "$PENDING_FILE" ]; then',
    '    log "pending.json settled by new app"',
    '    exit 0',
    '  fi',
    '  CUR_TASK="$(/usr/bin/plutil -extract taskId raw "$PENDING_FILE" 2>/dev/null || true)"',
    '  if [ "$CUR_TASK" != "$TASK_ID" ]; then',
    '    log "pending.json changed to another task"',
    '    exit 0',
    '  fi',
    '  if ! kill -0 "$LAUNCHED_PID" 2>/dev/null; then',
    '    wait "$LAUNCHED_PID"; lcode=$?',
    '    if [ ! -f "$PENDING_FILE" ]; then exit 0; fi',
    '    log "new app exited before confirming readiness code=$lcode"',
    '    write_report "boot-exited-early" false "$lcode" "New Hostlet exited before reaching host.started"',
    '    exit 1',
    '  fi',
    '  sleep 0.1',
    '  j=$((j + 1))',
    'done',
    'if [ -f "$PENDING_FILE" ]; then',
    '  CUR_TASK="$(/usr/bin/plutil -extract taskId raw "$PENDING_FILE" 2>/dev/null || true)"',
    '  if [ "$CUR_TASK" = "$TASK_ID" ]; then',
    '    log "boot observation window elapsed while new app still starting"',
    '    write_report "boot-wait-timeout" false 0 "New Hostlet did not confirm readiness within observation window"',
    '  fi',
    'fi',
    'exit 0',
  ];
  return `${lines.join('\n')}\n`;
}

/** Build the self-contained Windows PowerShell upgrade helper (runs outside $INSTDIR via system powershell.exe). */
export function buildWindowsHelperScript() {
  return `param([Parameter(Mandatory)][string]$JobFile)
$ErrorActionPreference = 'Stop'
$job = Get-Content -LiteralPath $JobFile -Raw -Encoding UTF8 | ConvertFrom-Json

function Write-AtomicJson([string]$Path, $Obj) {
  $dir = Split-Path -Parent $Path
  if ($dir -and -not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
  $tmp = "$Path.tmp.$PID.$([Guid]::NewGuid().ToString('N').Substring(0,8))"
  $json = ($Obj | ConvertTo-Json -Depth 6 -Compress)
  [IO.File]::WriteAllText($tmp, $json + "\`n", [Text.UTF8Encoding]::new($false))
  Move-Item -LiteralPath $tmp -Destination $Path -Force
}

function Write-Log([string]$Msg) {
  $line = "$([DateTime]::UtcNow.ToString('o')) $Msg\`n"
  [IO.File]::AppendAllText($job.logFile, $line, [Text.UTF8Encoding]::new($false))
}

function Write-Report([string]$Outcome, [bool]$OldIntact, [int]$ExitCode, [string]$Err) {
  Write-AtomicJson $job.reportFile @{
    taskId = $job.taskId
    outcome = $Outcome
    oldIntact = $OldIntact
    exitCode = $ExitCode
    error = $Err
    at = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
  }
}

function Apply-LaunchEnv {
  if ($null -ne $job.launchEnvHome -and "$($job.launchEnvHome)" -ne '') {
    $env:HOSTLET_HOME = "$($job.launchEnvHome)"
  } else {
    Remove-Item Env:HOSTLET_HOME -ErrorAction SilentlyContinue
  }
  if ($null -ne $job.launchEnvTopics -and "$($job.launchEnvTopics)" -ne '') {
    $env:HOSTLET_TOPICS_DIR = "$($job.launchEnvTopics)"
  } else {
    Remove-Item Env:HOSTLET_TOPICS_DIR -ErrorAction SilentlyContinue
  }
}

function Launch-App([string]$ExePath, [string]$OverrideCmd) {
  Apply-LaunchEnv
  if ($OverrideCmd) {
    return Start-Process -FilePath 'powershell.exe' -ArgumentList @('-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', $OverrideCmd) -PassThru -WindowStyle Hidden
  }
  return Start-Process -FilePath $ExePath -PassThru
}

if ($job.startupDelayMs -and [int]$job.startupDelayMs -gt 0) {
  Start-Sleep -Milliseconds ([int]$job.startupDelayMs)
}

Write-AtomicJson $job.startedFile @{
  taskId = $job.taskId
  pid = $PID
  at = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
}
Write-Log "helper started pid=$PID task=$($job.taskId) target=$($job.targetVersion)"

# Wait for desktop shell (and host if given) to exit.
$waitSec = if ($job.waitExitSec) { [int]$job.waitExitSec } else { 30 }
$deadline = [DateTime]::UtcNow.AddSeconds($waitSec)
while ([DateTime]::UtcNow -lt $deadline) {
  $alive = $false
  foreach ($wpid in @($job.desktopPid, $job.hostPid)) {
    if ($wpid -and [int]$wpid -gt 0) {
      if (Get-Process -Id ([int]$wpid) -ErrorAction SilentlyContinue) { $alive = $true }
    }
  }
  if (-not $alive) { break }
  Start-Sleep -Milliseconds 100
}
if ([DateTime]::UtcNow -ge $deadline) {
  Write-Log 'timeout waiting for previous process exit'
  Write-Report 'wait-exit-timeout' $true 1 'Previous Hostlet process did not exit in time'
  exit 1
}

# Confirm pending.json is still armed for this exact taskId before modifying anything.
if (-not (Test-Path -LiteralPath $job.pendingFile)) {
  Write-Log 'pending.json missing; aborting'
  Write-Report 'not-armed' $true 0 'Upgrade task was cancelled before installation'
  exit 0
}
$pending = Get-Content -LiteralPath $job.pendingFile -Raw -Encoding UTF8 | ConvertFrom-Json
if ($pending.taskId -ne $job.taskId -or $pending.stage -ne 'armed') {
  Write-Log "pending.json not armed (task=$($pending.taskId) stage=$($pending.stage)); aborting"
  Write-Report 'not-armed' $true 0 'Upgrade task is no longer armed'
  exit 0
}

function Get-Sha256Hex([string]$Path) {
  $sha = [System.Security.Cryptography.SHA256]::Create()
  $stream = [System.IO.File]::OpenRead($Path)
  try {
    $bytes = $sha.ComputeHash($stream)
    return ([BitConverter]::ToString($bytes) -replace '-', '').ToLowerInvariant()
  } finally {
    $stream.Dispose()
    $sha.Dispose()
  }
}

# Re-verify SHA-256 of the exact installer file right before execution (zero PowerShell module dependency).
$actualSha = Get-Sha256Hex $job.packagePath
if ($actualSha -ne "$($job.expectedSha256)".ToLowerInvariant()) {
  Write-Log "sha256 mismatch actual=$actualSha expected=$($job.expectedSha256)"
  Write-Report 'hash-mismatch' $true 1 'Installer SHA-256 check failed before execution'
  $oldExe = Join-Path $job.programDir 'Hostlet.exe'
  if (Test-Path -LiteralPath $oldExe) { Launch-App $oldExe $job.relaunchOldCommand | Out-Null }
  exit 1
}

$refusalFile = Join-Path $env:TEMP 'Hostlet-install-error.txt'
if (Test-Path -LiteralPath $refusalFile) { Remove-Item -LiteralPath $refusalFile -Force -ErrorAction SilentlyContinue }

$installerArgs = if ($job.installerArgs) { @($job.installerArgs) } else { @('/S') }
Write-Log "running installer $($job.packagePath) $($installerArgs -join ' ')"
$instProc = Start-Process -FilePath $job.packagePath -ArgumentList $installerArgs -Wait -PassThru
$exitCode = [int]$instProc.ExitCode
Write-Log "installer finished exitCode=$exitCode"

if ($exitCode -ne 0) {
  $refusalText = ''
  if (Test-Path -LiteralPath $refusalFile) {
    $refusalText = (Get-Content -LiteralPath $refusalFile -Raw -ErrorAction SilentlyContinue)
    if ($null -eq $refusalText) { $refusalText = '' }
    $refusalText = $refusalText.Trim()
  }
  # Strict pre-uninstall refusal: ONLY installer.nsh customInit exit code 2 with fresh Hostlet-install-error.txt.
  if ($exitCode -eq 2 -and $refusalText.Length -gt 0) {
    Write-Report 'installer-refused' $true $exitCode $refusalText
    $oldExe = Join-Path $job.programDir 'Hostlet.exe'
    if (Test-Path -LiteralPath $oldExe) { Launch-App $oldExe $job.relaunchOldCommand | Out-Null }
    exit 1
  }
  Write-Report 'install-partial' $false $exitCode "Installer exited with code $exitCode. Verified package kept at $($job.packagePath)."
  if (-not $job.headless) {
    try { Start-Process -FilePath 'explorer.exe' -ArgumentList "/select,\`"$($job.packagePath)\`"" | Out-Null } catch {}
    try {
      Add-Type -AssemblyName PresentationFramework -ErrorAction SilentlyContinue
      [System.Windows.MessageBox]::Show(
        "Hostlet upgrade did not complete (exit code $exitCode). Your data directory is intact. The verified installer was kept at:\`n$($job.packagePath)\`n\`nSee recovery guide:\`n$($job.recoveryPath)",
        'Hostlet Update'
      ) | Out-Null
    } catch {}
  }
  exit 1
}

$targetProg = $job.programDir
try {
  $regProg = (Get-ItemProperty -Path 'HKCU:\\Software\\Hostlet' -Name ProgramDir -ErrorAction Stop).ProgramDir
  if ($regProg -and $regProg.Trim()) { $targetProg = $regProg.Trim() }
} catch {}
$newExe = Join-Path $targetProg 'Hostlet.exe'
if (-not $job.launchCommand -and -not (Test-Path -LiteralPath $newExe)) {
  Write-Report 'launch-failed' $false 1 "Upgraded Hostlet.exe not found at $newExe"
  exit 1
}

Write-Report 'launched' $false 0 ''
Write-Log "launching upgraded app $newExe"
$launched = Launch-App $newExe $job.launchCommand

$obsSec = if ($job.bootObserveSec) { [int]$job.bootObserveSec } else { 30 }
$obsDeadline = [DateTime]::UtcNow.AddSeconds($obsSec)
while ([DateTime]::UtcNow -lt $obsDeadline) {
  if (-not (Test-Path -LiteralPath $job.pendingFile)) { exit 0 }
  try {
    $cur = Get-Content -LiteralPath $job.pendingFile -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($cur.taskId -ne $job.taskId) { exit 0 }
  } catch { exit 0 }
  if ($launched -and $launched.HasExited) {
    if (-not (Test-Path -LiteralPath $job.pendingFile)) { exit 0 }
    Write-Report 'boot-exited-early' $false ([int]$launched.ExitCode) 'New Hostlet exited before reaching host.started'
    exit 1
  }
  Start-Sleep -Milliseconds 100
}
if (Test-Path -LiteralPath $job.pendingFile) {
  try {
    $cur = Get-Content -LiteralPath $job.pendingFile -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($cur.taskId -eq $job.taskId) {
      Write-Report 'boot-wait-timeout' $false 0 'New Hostlet did not confirm readiness within observation window'
    }
  } catch {}
}
exit 0
`;
}

function socketAnswers(path) {
  return new Promise((resolveAnswer) => {
    const probe = connect(path);
    probe.once('connect', () => { probe.destroy(); resolveAnswer(true); });
    probe.once('error', () => resolveAnswer(false));
  });
}

async function prepareEndpoint(socketPath, platform) {
  if (platform === 'win32') return;
  const dir = dirname(socketPath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  let st = null;
  try { st = lstatSync(socketPath); } catch (error) { if (error?.code !== 'ENOENT') throw error; }
  if (st) {
    if (!st.isSocket()) throw new Error(`${socketPath} exists and is not a socket`);
    if (await socketAnswers(socketPath)) throw new Error(`another desktop updater bridge is still listening on ${socketPath}`);
    rmSync(socketPath, { force: true });
  }
}

function readJsonBody(req) {
  return new Promise((resolveBody, rejectBody) => {
    let total = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        req.destroy();
        rejectBody(Object.assign(new Error('Request body too large'), { status: 413 }));
        return;
      }
      chunks.push(chunk);
    });
    req.once('error', rejectBody);
    req.once('end', () => {
      const text = Buffer.concat(chunks).toString('utf8').trim();
      if (!text) return resolveBody({});
      try { resolveBody(JSON.parse(text)); }
      catch { rejectBody(Object.assign(new Error('Invalid JSON body'), { status: 400 })); }
    });
  });
}

function formatRecoveryGuide({ taskId, fromVersion, targetVersion, platform, packagePath, appPath, backupPath, stagePath, dataInApp = false, note }) {
  const lines = [
    'Hostlet Update Recovery Guide',
    '=============================',
    `Task ID: ${taskId}`,
    `Version: ${fromVersion} -> ${targetVersion}`,
    `Verified installer: ${packagePath}`,
  ];
  if (platform === 'darwin') {
    if (appPath) lines.push(`Application path: ${appPath}`);
    if (dataInApp) {
      lines.push(
        '',
        'WARNING: Your Hostlet data or topics folder overlaps the current Hostlet.app bundle.',
        'DO NOT overwrite or drag-replace Hostlet.app before moving your data out!',
        '1. Open Hostlet -> Settings -> System / Storage and move your data and topics folders outside Hostlet.app.',
        `2. After confirming your data is safely outside Hostlet.app, quit Hostlet, open the verified disk image above (${packagePath}), and replace Hostlet.app.`,
      );
    } else {
      if (backupPath) lines.push(`Previous app backup (same folder): ${backupPath}`);
      if (stagePath) lines.push(`Staged new app (if interrupted): ${stagePath}`);
      lines.push(
        '',
        'If Hostlet cannot open after an interrupted upgrade:',
        '1. Your user data (~/.hostlet or configured data folder) is untouched.',
        '2. Either rename the previous backup folder back to Hostlet.app, OR',
        `   open the verified disk image above (${packagePath}) and drag Hostlet.app into Applications.`,
      );
    }
  } else if (platform === 'win32') {
    lines.push(
      '',
      'If Hostlet cannot open after an interrupted upgrade:',
      '1. Your user data folder is untouched.',
      `2. Double-click the verified installer above (${packagePath}) to finish installing Hostlet.`,
    );
  }
  if (note) lines.push('', `Status note: ${note}`);
  return `${lines.join('\n')}\n`;
}

export function createDesktopUpdater({
  userDataDir,
  socketPath,
  key,
  platform = process.platform,
  arch = process.arch,
  appVersion,
  isPackaged = false,
  execPath = process.execPath,
  appPath: explicitAppPath,
  programDir: explicitProgramDir,
  launchEnvHome = null,
  launchEnvTopics = null,
  getLaunchBootstrapHome = () => null,
  openPath = async () => 'openPath not configured',
  requestHostStop,
  exitForUpgrade = () => {},
  onUpgradeFailed = () => {},
  stopTimeoutMs = 15_000,
  helperStartTimeoutMs = 2_500,
  helperWaitExitSec = 30,
  helperBootObserveSec = 30,
  helperHeadless = false,
  helperOverrides,
  spawnHelper: customSpawnHelper,
  desktopPid = process.pid,
  getHostPid = () => undefined,
} = {}) {
  if (!userDataDir) throw new Error('createDesktopUpdater requires userDataDir');
  if (!socketPath) throw new Error('createDesktopUpdater requires socketPath');
  if (typeof key !== 'string' || key.length < 16) throw new Error('createDesktopUpdater requires a strong key');
  if (!isSafeVersion(appVersion)) throw new Error(`createDesktopUpdater requires valid appVersion, got ${appVersion}`);

  const updaterRoot = join(userDataDir, 'updater');
  const incomingDir = join(updaterRoot, 'incoming');
  const jobsDir = join(updaterRoot, 'jobs');
  const pendingFile = join(updaterRoot, 'pending.json');
  const lastResultFile = join(updaterRoot, 'last-result.json');
  const recoveryPath = join(updaterRoot, 'RECOVERY.txt');

  mkdirSync(incomingDir, { recursive: true, mode: 0o700 });
  mkdirSync(jobsDir, { recursive: true, mode: 0o700 });

  const appPath = platform === 'darwin' ? (explicitAppPath ?? resolveMacAppPath(execPath)) : null;
  const programDir = explicitProgramDir ?? dirname(execPath);

  let server = null;
  let ownsSocketPath = false;
  let activeUpgrade = null; // { taskId, state: 'stopping' | 'launching' | 'cancelled' | 'settled' }

  const readPending = () => readJsonSafe(pendingFile, null);
  const readLastResult = () => readJsonSafe(lastResultFile, null);
  const readHelperReport = (taskId) => isSafeTaskId(taskId) ? readJsonSafe(join(jobsDir, taskId, 'helper-report.json'), null) : null;

  function detectInstallMode(protectedDirs = [], opts = {}) {
    if (!isPackaged) return 'none';
    if (platform === 'win32' && arch === 'x64') return 'nsis';
    if (platform === 'darwin' && (arch === 'arm64' || arch === 'x64')) {
      const check = inspectMacReplaceTarget(appPath, protectedDirs, opts);
      if (check.ok) return 'macos-replace';
      return check.reason === 'data-inside-app' ? 'macos-data-in-app' : 'macos-open-dmg';
    }
    return 'none';
  }

  function safeRemoveMacBackup(pending, protectedDirs) {
    if (platform !== 'darwin' || !pending?.backupPath || !pending?.appPath || !isSafeTaskId(pending.taskId)) return;
    const expectedName = `.Hostlet.backup-${pending.taskId}.app`;
    const expectedParent = dirname(pending.appPath);
    if (basename(pending.backupPath) !== expectedName || !samePath(dirname(pending.backupPath), expectedParent, 'darwin')) return;
    let st;
    try { st = lstatSync(pending.backupPath); } catch { return; }
    if (!st.isDirectory() || st.isSymbolicLink()) return;
    for (const dir of protectedDirs) {
      if (dir && pathsOverlap(pending.backupPath, dir, 'darwin')) return;
    }
    rmSync(pending.backupPath, { recursive: true, force: true });
  }

  function cleanIncoming() {
    try {
      for (const name of readdirSync(incomingDir)) {
        rmSync(join(incomingDir, name), { recursive: true, force: true });
      }
    } catch {}
  }

  /**
   * Single-writer terminal settlement for `taskId`.
   * Idempotent: once `last-result.json` records `taskId`, subsequent calls never overwrite it.
   */
  function settlePending(taskId, finalResult) {
    if (!isSafeTaskId(taskId)) return { settled: false, alreadySettled: false, result: readLastResult() };
    const existing = readLastResult();
    if (existing?.taskId === taskId) {
      if (readPending()?.taskId === taskId) rmSync(pendingFile, { force: true });
      return { settled: false, alreadySettled: true, result: existing };
    }
    const pending = readPending();
    if (!pending || pending.taskId !== taskId) {
      return { settled: false, alreadySettled: false, result: existing };
    }
    const record = {
      taskId,
      status: finalResult.status === 'succeeded' ? 'succeeded' : 'failed',
      fromVersion: pending.fromVersion,
      version: pending.targetVersion,
      ...(finalResult.stage ? { stage: finalResult.stage } : {}),
      ...(finalResult.oldIntact !== undefined ? { oldIntact: Boolean(finalResult.oldIntact) } : {}),
      ...(finalResult.error ? { error: String(finalResult.error) } : {}),
      ...(finalResult.status !== 'succeeded' && pending.packagePath ? { packagePath: pending.packagePath } : {}),
      ...(finalResult.status !== 'succeeded' ? { recoveryPath } : {}),
      at: Date.now(),
    };
    writeJsonAtomic(lastResultFile, record);
    rmSync(pendingFile, { force: true });
    if (record.status === 'succeeded') {
      safeRemoveMacBackup(pending, [pending.expectedHomeDir, pending.expectedTopicsDir, userDataDir]);
      rmSync(join(jobsDir, taskId), { recursive: true, force: true });
      cleanIncoming();
      rmSync(recoveryPath, { force: true });
    } else {
      writeTextAtomic(recoveryPath, formatRecoveryGuide({
        taskId,
        fromVersion: pending.fromVersion,
        targetVersion: pending.targetVersion,
        platform,
        packagePath: pending.packagePath,
        appPath: pending.appPath,
        backupPath: pending.backupPath,
        stagePath: pending.stagePath,
        note: `${record.stage ?? 'failed'}${record.error ? `: ${record.error}` : ''}`,
      }));
    }
    return { settled: true, alreadySettled: false, result: record };
  }

  /**
   * Reconcile any in-flight `pending.json` on startup BEFORE spawning the host (before `migrate(home)` runs).
   * Returns `{ pendingBoot }` when the running app matches `pending.targetVersion` and awaits `host.started`.
   */
  function reconcileOnBoot() {
    const pending = readPending();
    if (!pending || !isSafeTaskId(pending.taskId)) return { pendingBoot: null, settled: null };
    const report = readHelperReport(pending.taskId);
    const preLaunchFailures = new Set([
      'wait-exit-timeout', 'not-armed', 'hash-mismatch', 'mount-failed', 'invalid-image',
      'stage-failed', 'swap-pre-failed', 'swap-rollback', 'swap-failed',
      'installer-refused', 'install-partial', 'launch-failed',
    ]);
    if (report && preLaunchFailures.has(report.outcome)) {
      const settled = settlePending(pending.taskId, {
        status: 'failed',
        stage: report.outcome,
        oldIntact: report.oldIntact === true,
        error: report.error || `Update failed at stage ${report.outcome}`,
      });
      return { pendingBoot: null, settled: settled.result };
    }
    if (appVersion !== pending.targetVersion) {
      const stage = report?.outcome === 'boot-exited-early' || report?.outcome === 'boot-wait-timeout'
        ? 'boot-not-ready'
        : (report?.outcome ?? 'version-unchanged');
      const settled = settlePending(pending.taskId, {
        status: 'failed',
        stage,
        oldIntact: report?.oldIntact !== false,
        error: report?.error || `Expected Hostlet ${pending.targetVersion} after upgrade, but started ${appVersion}.`,
      });
      return { pendingBoot: null, settled: settled.result };
    }
    return { pendingBoot: pending, settled: null };
  }

  function settleBootFailure(stage, error) {
    const pending = readPending();
    if (!pending || !isSafeTaskId(pending.taskId)) return null;
    return settlePending(pending.taskId, {
      status: 'failed',
      stage,
      oldIntact: false,
      error: String(error || stage),
    }).result;
  }

  function confirmBoot({ version, homeDir, topicsDir }) {
    const pending = readPending();
    if (!pending || !isSafeTaskId(pending.taskId)) {
      return { ok: true, settled: false, lastResult: readLastResult() };
    }
    const existing = readLastResult();
    if (existing?.taskId === pending.taskId) {
      rmSync(pendingFile, { force: true });
      return { ok: true, settled: false, alreadySettled: true, lastResult: existing };
    }
    if (version !== pending.targetVersion) {
      const res = settlePending(pending.taskId, {
        status: 'failed',
        stage: 'version-unchanged',
        oldIntact: true,
        error: `Expected version ${pending.targetVersion}, running ${version}.`,
      });
      return { ok: true, settled: res.settled, lastResult: res.result };
    }
    const homeMatches = samePath(homeDir, pending.expectedHomeDir, platform);
    const topicsMatches = !pending.expectedTopicsDir || samePath(topicsDir, pending.expectedTopicsDir, platform);
    if (!homeMatches || !topicsMatches) {
      const res = settlePending(pending.taskId, {
        status: 'failed',
        stage: 'home-dir-mismatch',
        oldIntact: false,
        error: `Data directory mismatch after upgrade (expected home=${pending.expectedHomeDir}, topics=${pending.expectedTopicsDir}; actual home=${homeDir}, topics=${topicsDir}).`,
      });
      return { ok: true, settled: res.settled, lastResult: res.result };
    }
    const res = settlePending(pending.taskId, { status: 'succeeded' });
    return { ok: true, settled: res.settled, lastResult: res.result };
  }

  function prepareHelperFiles(pending) {
    const jobDir = join(jobsDir, pending.taskId);
    const startedFile = join(jobDir, 'helper-started.json');
    const reportFile = join(jobDir, 'helper-report.json');
    const logFile = join(jobDir, 'apply.log');
    const runnerDir = pathsOverlap(jobDir, platform === 'darwin' ? (pending.appPath ?? '') : pending.programDir, platform)
      ? join(tmpdir(), `hostlet-upd-${pending.taskId}`)
      : jobDir;
    mkdirSync(runnerDir, { recursive: true, mode: 0o700 });
    const job = {
      taskId: pending.taskId,
      targetVersion: pending.targetVersion,
      desktopPid,
      hostPid: getHostPid() ?? 0,
      pendingFile,
      startedFile,
      reportFile,
      logFile,
      packagePath: pending.packagePath,
      expectedSha256: pending.expectedSha256,
      appPath: pending.appPath,
      backupPath: pending.backupPath,
      stagePath: pending.stagePath,
      programDir: pending.programDir,
      recoveryPath,
      mountDir: join(runnerDir, 'mnt'),
      waitExitSec: helperWaitExitSec,
      bootObserveSec: helperBootObserveSec,
      launchEnvHome: pending.launchEnvHome,
      launchEnvTopics: pending.launchEnvTopics,
      headless: helperHeadless,
      ...(helperOverrides ?? {}),
    };
    if (platform === 'darwin') {
      const scriptPath = join(runnerDir, 'apply.sh');
      writeFileSync(scriptPath, buildMacHelperScript(job), { encoding: 'utf8', mode: 0o700 });
      return { command: '/bin/sh', args: [scriptPath], startedFile, job };
    }
    const scriptPath = join(runnerDir, 'apply.ps1');
    const jobFile = join(runnerDir, 'job.json');
    writeFileSync(scriptPath, buildWindowsHelperScript(), { encoding: 'utf8' });
    writeJsonAtomic(jobFile, job);
    const ps = join(process.env.WINDIR ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    return {
      command: existsSync(ps) ? ps : 'powershell.exe',
      args: ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass', '-File', scriptPath, '-JobFile', jobFile],
      startedFile,
      job,
    };
  }

  function launchAndVerifyHelper(pending) {
    const spec = prepareHelperFiles(pending);
    return new Promise((resolveLaunch) => {
      let child;
      let spawned = false;
      let settled = false;
      let pollTimer;
      let deadlineTimer;

      const finish = (outcome) => {
        if (settled) return;
        settled = true;
        clearInterval(pollTimer);
        clearTimeout(deadlineTimer);
        resolveLaunch(outcome);
      };

      try {
        const spawnEnv = platform === 'win32'
          ? Object.fromEntries(Object.entries(process.env).filter(([k]) => k.toLowerCase() !== 'psmodulepath'))
          : process.env;
        child = customSpawnHelper
          ? customSpawnHelper(spec)
          : spawn(spec.command, spec.args, { detached: true, stdio: 'ignore', cwd: tmpdir(), windowsHide: true, env: spawnEnv });
      } catch (error) {
        return finish({ ok: false, error: `Failed to spawn upgrade helper: ${error.message}` });
      }
      child.once('error', (error) => {
        finish({ ok: false, error: `Upgrade helper spawn error: ${error.message}` });
      });
      child.once('spawn', () => {
        spawned = true;
      });
      child.once('exit', (code, signal) => {
        finish({ ok: false, exitCode: code ?? 1, error: `Upgrade helper exited immediately (${signal ?? `code ${code}`})` });
      });

      const checkStarted = () => {
        if (!spawned) return;
        const marker = readJsonSafe(spec.startedFile, null);
        if (marker && marker.taskId === pending.taskId) {
          finish({ ok: true, child });
        }
      };
      pollTimer = setInterval(checkStarted, 30);
      pollTimer.unref?.();
      deadlineTimer = setTimeout(() => {
        finish({ ok: false, error: `Upgrade helper did not confirm startup within ${helperStartTimeoutMs} ms` });
      }, helperStartTimeoutMs);
      deadlineTimer.unref?.();
    });
  }

  async function runUpgradeShutdown(pending) {
    const taskId = pending.taskId;
    const state = { taskId, phase: 'stopping' };
    activeUpgrade = state;

    if (typeof requestHostStop !== 'function') {
      activeUpgrade = null;
      const res = settlePending(taskId, { status: 'failed', stage: 'stop-failed', oldIntact: true, error: 'Host stop controller unavailable' });
      onUpgradeFailed(res.result);
      return;
    }

    const stopHandle = requestHostStop();
    let timedOut = false;
    let stopTimer;
    const outcome = await new Promise((resolveStop) => {
      stopTimer = setTimeout(() => {
        timedOut = true;
        state.phase = 'cancelled';
        if (activeUpgrade === state) activeUpgrade = null;
        try { stopHandle.cancel?.(); } catch {}
        resolveStop({ timedOut: true });
      }, stopTimeoutMs);
      stopTimer.unref?.();

      Promise.resolve(stopHandle.promise).then(
        (result) => {
          clearTimeout(stopTimer);
          if (timedOut || state.phase !== 'stopping') return;
          resolveStop({ timedOut: false, ...result });
        },
        (error) => {
          clearTimeout(stopTimer);
          if (timedOut || state.phase !== 'stopping') return;
          resolveStop({ timedOut: false, clean: false, code: 1, signal: null, error: error?.message });
        },
      );
    });

    if (outcome.timedOut) {
      settlePending(taskId, {
        status: 'failed',
        stage: 'stop-timeout',
        oldIntact: true,
        error: '宿主在停机时限内未退出，已取消本次升级，未强杀运行中的宿主。',
      });
      return;
    }

    if (!outcome.clean) {
      state.phase = 'settled';
      if (activeUpgrade === state) activeUpgrade = null;
      const res = settlePending(taskId, {
        status: 'failed',
        stage: 'stop-failed',
        oldIntact: true,
        error: outcome.error || `宿主未正常退出（${outcome.signal ?? `code ${outcome.code}`}），已取消本次升级。`,
      });
      onUpgradeFailed(res.result);
      return;
    }

    // Host exited cleanly; advance pending.json to 'launching' and start helper.
    state.phase = 'launching';
    const launchingPending = { ...pending, stage: 'launching' };
    writeJsonAtomic(pendingFile, launchingPending);

    const launched = await launchAndVerifyHelper(launchingPending);
    if (!launched.ok) {
      state.phase = 'settled';
      if (activeUpgrade === state) activeUpgrade = null;
      const res = settlePending(taskId, {
        status: 'failed',
        stage: 'helper-launch',
        oldIntact: true,
        error: launched.error || '未能启动升级程序。',
      });
      onUpgradeFailed(res.result);
      return;
    }

    // Helper confirmed startup and is waiting for our exit: arm pending.json and exit Electron cleanly.
    state.phase = 'settled';
    if (activeUpgrade === state) activeUpgrade = null;
    writeJsonAtomic(pendingFile, { ...launchingPending, stage: 'armed', armedAt: Date.now() });
    launched.child?.unref?.();
    exitForUpgrade();
  }

  async function handleApply(body) {
    if (!isPackaged) return { status: 400, body: { error: 'Updates can only be applied to a packaged desktop app.' } };
    if (activeUpgrade) return { status: 409, body: { error: 'An upgrade is already in progress.' } };

    const { taskId, version, assetName, expectedSha256, expectedHomeDir, expectedTopicsDir } = body ?? {};
    if (!isSafeTaskId(taskId)) return { status: 400, body: { error: 'Invalid taskId.' } };
    if (!isSafeVersion(version)) return { status: 400, body: { error: 'Invalid target version.' } };
    const expectedAsset = expectedDesktopAssetName(version, platform, arch);
    if (!expectedAsset || assetName !== expectedAsset) return { status: 400, body: { error: 'Unexpected installer asset name.' } };
    if (!isSafeSha256(expectedSha256)) return { status: 400, body: { error: 'Invalid expectedSha256.' } };
    if (typeof expectedHomeDir !== 'string' || !isAbsolute(expectedHomeDir)) return { status: 400, body: { error: 'Invalid expectedHomeDir.' } };
    if (expectedTopicsDir !== undefined && (typeof expectedTopicsDir !== 'string' || !isAbsolute(expectedTopicsDir))) {
      return { status: 400, body: { error: 'Invalid expectedTopicsDir.' } };
    }

    const sourcePath = join(incomingDir, assetName);
    let st;
    try { st = lstatSync(sourcePath); }
    catch { return { status: 404, body: { error: 'Downloaded installer not found in incoming directory.' } }; }
    if (!st.isFile() || st.isSymbolicLink()) {
      return { status: 400, body: { error: 'Installer must be a regular file.' } };
    }

    // Move atomically into exclusive per-task directory BEFORE hashing so the verified file cannot be swapped via incomingDir.
    const jobDir = join(jobsDir, taskId);
    if (existsSync(jobDir)) return { status: 409, body: { error: 'Upgrade task directory already exists.' } };
    mkdirSync(jobDir, { recursive: true, mode: 0o700 });
    const jobPackagePath = join(jobDir, assetName);
    try {
      renameSync(sourcePath, jobPackagePath);
    } catch (error) {
      rmSync(jobDir, { recursive: true, force: true });
      return { status: 500, body: { error: `Failed to stage installer: ${error.message}` } };
    }

    let actualSha;
    try { actualSha = await sha256File(jobPackagePath); }
    catch (error) {
      rmSync(jobDir, { recursive: true, force: true });
      return { status: 500, body: { error: `Failed to hash installer: ${error.message}` } };
    }
    if (actualSha !== expectedSha256) {
      rmSync(jobDir, { recursive: true, force: true });
      return { status: 400, body: { error: 'Installer SHA-256 verification failed.' } };
    }

    const protectedDirs = [expectedHomeDir, expectedTopicsDir, userDataDir].filter(Boolean);
    const installMode = detectInstallMode(protectedDirs, { liveProbe: true });
    if (installMode === 'none') {
      rmSync(jobDir, { recursive: true, force: true });
      return { status: 400, body: { error: 'Desktop self-update is not supported on this platform.' } };
    }

    // macOS data-inside-app guard: keep verified image safely, NEVER overwrite or prompt drag-replace over user data.
    if (installMode === 'macos-data-in-app') {
      writeTextAtomic(recoveryPath, formatRecoveryGuide({
        taskId,
        fromVersion: appVersion,
        targetVersion: version,
        platform,
        packagePath: jobPackagePath,
        appPath,
        dataInApp: true,
        note: 'User data or topics folder overlaps Hostlet.app. Move data outside Hostlet.app first before replacing the app.',
      }));
      return {
        status: 200,
        body: { ok: true, mode: 'data-in-app', packagePath: jobPackagePath, recoveryPath },
      };
    }

    // macOS read-only / App Translocation / unwritable fallback: never prompt for elevation or kill host.
    if (installMode === 'macos-open-dmg') {
      writeTextAtomic(recoveryPath, formatRecoveryGuide({
        taskId,
        fromVersion: appVersion,
        targetVersion: version,
        platform,
        packagePath: jobPackagePath,
        appPath,
        note: 'Automatic replacement unavailable for current app location; open the verified .dmg manually.',
      }));
      const openErr = await openPath(jobPackagePath);
      if (typeof openErr === 'string' && openErr.trim()) {
        return {
          status: 200,
          body: { ok: true, mode: 'open-dmg-failed', error: openErr.trim(), packagePath: jobPackagePath, recoveryPath },
        };
      }
      return {
        status: 200,
        body: { ok: true, mode: 'open-dmg', opened: jobPackagePath, recoveryPath },
      };
    }

    const parent = appPath ? dirname(appPath) : null;
    const backupPath = parent ? join(parent, `.Hostlet.backup-${taskId}.app`) : null;
    const stagePath = parent ? join(parent, `.Hostlet.staging-${taskId}.app`) : null;
    const pending = {
      taskId,
      stage: 'stopping',
      fromVersion: appVersion,
      targetVersion: version,
      assetName,
      expectedSha256,
      expectedHomeDir,
      expectedTopicsDir: expectedTopicsDir ?? join(expectedHomeDir, 'topics'),
      launchEnvHome,
      launchEnvTopics,
      launchBootstrapHome: getLaunchBootstrapHome(),
      appPath,
      programDir,
      packagePath: jobPackagePath,
      backupPath,
      stagePath,
      recoveryPath,
      startedAt: Date.now(),
    };
    writeJsonAtomic(pendingFile, pending);
    writeTextAtomic(recoveryPath, formatRecoveryGuide({
      taskId,
      fromVersion: appVersion,
      targetVersion: version,
      platform,
      packagePath: jobPackagePath,
      appPath,
      backupPath,
      stagePath,
    }));

    setImmediate(() => { void runUpgradeShutdown(pending); });
    return { status: 200, body: { ok: true, mode: 'restarting', recoveryPath } };
  }

  function getInfo(query) {
    const extraDirs = [];
    const qHome = query?.get?.('home');
    const qTopics = query?.get?.('topics');
    if (qHome && isAbsolute(qHome)) extraDirs.push(qHome);
    if (qTopics && isAbsolute(qTopics)) extraDirs.push(qTopics);
    return {
      platform,
      arch,
      appVersion,
      isPackaged,
      installMode: detectInstallMode([userDataDir, ...extraDirs]),
      appPath,
      programDir,
      incomingDir,
      recoveryPath,
      activeTaskId: activeUpgrade?.taskId ?? null,
      pending: readPending(),
      lastResult: readLastResult(),
    };
  }

  async function start() {
    if (server) return;
    await prepareEndpoint(socketPath, platform);
    server = createServer(async (req, res) => {
      const send = (status, payload) => {
        res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', connection: 'close' });
        res.end(JSON.stringify(payload));
      };
      if (!keyMatches(req.headers[UPDATER_KEY_HEADER], key)) {
        return send(403, { error: 'Unauthorized updater request' });
      }
      const parsedUrl = URL.parse(req.url ?? '/', 'http://localhost');
      const pathname = parsedUrl?.pathname;
      try {
        if (req.method === 'GET' && pathname === '/info') {
          return send(200, getInfo(parsedUrl?.searchParams));
        }
        if (req.method === 'POST' && pathname === '/apply') {
          const body = await readJsonBody(req);
          const result = await handleApply(body);
          return send(result.status, result.body);
        }
        if (req.method === 'POST' && pathname === '/confirm-boot') {
          const body = await readJsonBody(req);
          return send(200, confirmBoot(body ?? {}));
        }
        return send(404, { error: 'Not found' });
      } catch (error) {
        const status = typeof error?.status === 'number' ? error.status : 500;
        return send(status, { error: error?.message ?? 'Internal updater error' });
      }
    });
    await new Promise((resolveListen, rejectListen) => {
      server.once('error', rejectListen);
      server.listen(socketPath, resolveListen);
    });
    if (platform !== 'win32') {
      chmodSync(socketPath, 0o600);
      ownsSocketPath = true;
    }
  }

  async function close() {
    if (!server) return;
    const closing = server;
    server = null;
    closing.closeAllConnections?.();
    await new Promise((resolveClose) => closing.close(() => resolveClose()));
    if (ownsSocketPath) {
      ownsSocketPath = false;
      try { rmSync(socketPath, { force: true }); } catch {}
    }
  }

  return {
    socketPath,
    updaterRoot,
    incomingDir,
    jobsDir,
    pendingFile,
    lastResultFile,
    recoveryPath,
    start,
    close,
    getInfo,
    reconcileOnBoot,
    settlePending,
    settleBootFailure,
    confirmBoot,
    isUpgradeInProgress: () => Boolean(activeUpgrade),
  };
}
