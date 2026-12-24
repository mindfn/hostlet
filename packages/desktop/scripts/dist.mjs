// Builds the installers from what `npm run stage` staged, with the staged hostlet's version:
//   node scripts/dist.mjs          macOS disk images (arm64, x64)
//   node scripts/dist.mjs --win    Windows installer (x64)
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = fileURLToPath(new URL('..', import.meta.url));
const version = readFileSync(join(here, 'stage', 'version'), 'utf8').trim();
const windows = process.argv.includes('--win');
const target = windows ? ['--win', 'nsis', '--x64'] : ['--mac', 'dmg', '--arm64', '--x64'];
// electron-builder's own JavaScript entry on this Node: no shell, so every argument keeps its boundaries.
const builder = join(here, 'node_modules', 'electron-builder', 'cli.js');
if (windows) fixInstaller();
execFileSync(process.execPath, [builder, ...target, `-c.extraMetadata.version=${version}`], { cwd: here, stdio: 'inherit' });
if (!windows) recompress();

/** electron-builder has no option for these, so its NSIS template is changed here, and the build stops when the template is
 * no longer the one this was written for.
 * - It unpacks to a temporary folder, then copies everything to the program folder. Moving takes no time on the same disk.
 *   What cannot be moved (a folder that is still there with the user's files in it, another disk) is copied as before.
 * - It leaves the whole installer in %LOCALAPPDATA%\hostlet-desktop-updater for differential updates, which Hostlet does
 *   not have, and the uninstaller does not remove it.
 * - It counts the processes running from the program folder in a way that gives nothing for exactly one in Windows
 *   PowerShell. One left running then keeps its old file through an upgrade, without a word. */
function fixInstaller() {
  const include = join(here, 'node_modules', 'app-builder-lib', 'templates', 'nsis', 'include');
  change(join(include, 'extractAppPackage.nsh'), `  # Retry counter
  StrCpy $R1 0
`, `  FindFirst $R2 $R3 "$PLUGINSDIR\\7z-out\\*"
  MoveExtract7za:
    StrCmp $R3 "" MovedExtract7za
    StrCmp $R3 "." +3
    StrCmp $R3 ".." +2
    Rename "$PLUGINSDIR\\7z-out\\$R3" "$OUTDIR\\$R3"
    FindNext $R2 $R3
    Goto MoveExtract7za
  MovedExtract7za:
  FindClose $R2
  # Empty, so it can be removed: everything is in place.
  ClearErrors
  RMDir "$PLUGINSDIR\\7z-out"
  IfErrors 0 DoneExtract7za

  # Retry counter
  StrCpy $R1 0
`);
  change(join(include, 'allowOnlyOneInstallerInstance.nsh'), '-C "if ((Get-CimInstance', '-C "if (@(Get-CimInstance');
  change(join(include, 'installer.nsh'), `      !insertmacro copyFile "$EXEPATH" "$LOCALAPPDATA\\\${APP_INSTALLER_STORE_FILE}"
`, '      # (no copy of the installer is kept)\n');
}

function change(file, from, to) {
  const text = readFileSync(file, 'utf8');
  if (text.includes(to)) return;
  if (text.split(from).length !== 2) throw new Error(`${file} has changed: check what scripts/dist.mjs does to it`);
  writeFileSync(file, text.replace(from, () => to));
}

/** The images again in LZMA, which electron-builder does not offer: about a quarter smaller, a few seconds more to open. */
function recompress() {
  const dist = join(here, 'dist');
  for (const name of readdirSync(dist).filter((one) => one.endsWith('.dmg'))) {
    const image = join(dist, name);
    const smaller = join(dist, `${name}.lzma.dmg`);
    rmSync(smaller, { force: true });
    execFileSync('hdiutil', ['convert', image, '-quiet', '-format', 'ULMO', '-o', smaller], { stdio: 'inherit' });
    renameSync(smaller, image);
  }
}
