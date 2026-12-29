import childProcess from 'node:child_process';
import type { ExecFileOptions } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, globSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, posix, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface Browser {
  id: string;
  label: string;
  target: string;
}

const APPLE_CATALOGUE = [
  "ObjC.import('AppKit');",
  'function run(args) {',
  '  const workspace = $.NSWorkspace.sharedWorkspace;',
  "  const url = $.NSURL.URLWithString('https://example.invalid/');",
  '  const handlers = workspace.URLsForApplicationsToOpenURL(url);',
  '  const html = workspace.URLsForApplicationsToOpenURL($.NSURL.fileURLWithPath(args[0]));',
  '  const htmlApps = [];',
  '  for (let i = 0; i < html.count; i++) htmlApps.push(html.objectAtIndex(i).path.js);',
  '  const browsers = [];',
  '  for (let i = 0; i < handlers.count; i++) {',
  '    const app = handlers.objectAtIndex(i);',
  '    if (!htmlApps.includes(app.path.js)) continue;',
  '    const id = $.NSBundle.bundleWithURL(app).bundleIdentifier.js;',
  '    const name = $.NSFileManager.defaultManager.displayNameAtPath(app.path).js;',
  "    if (id && name) browsers.push({ id, label: name.replace(/\\.app$/, ''), target: id });",
  '  }',
  '  return JSON.stringify(browsers);',
  '}',
].join('\n');

const WINDOWS_CATALOGUE = [
  "$ErrorActionPreference = 'Stop'",
  '[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)',
  '$browsers = @(foreach ($hive in @("HKCU:", "HKLM:")) {',
  '  $programs = Get-Item "$hive\\Software\\RegisteredApplications" -ErrorAction SilentlyContinue',
  '  if (!$programs) { continue }',
  '  foreach ($id in $programs.GetValueNames()) {',
  '    $path = $programs.GetValue($id)',
  '    $types = Get-Item "$hive\\$path\\URLAssociations" -ErrorAction SilentlyContinue',
  '    if (!$types -or !$types.GetValue("http") -or !$types.GetValue("https")) { continue }',
  '    $prog = $types.GetValue("https")',
  '    $open = Get-Item "Registry::HKEY_CLASSES_ROOT\\$prog\\shell\\open\\command" -ErrorAction SilentlyContinue',
  '    if (!$open) { continue }',
  '    $command = $open.GetValue("")',
  '    if ($command -match \'^"([^"]+\\.exe)"|^(.+?\\.exe)(?:\\s|$)\') {',
  '      $target = if ($Matches[1]) { $Matches[1] } else { $Matches[2] }',
  '      if (Test-Path -LiteralPath $target -PathType Leaf) {',
  '        $label = (Get-Item "$hive\\$path").GetValue("ApplicationName")',
  '        if (!$label -or $label.StartsWith("@")) { $label = $id }',
  '        @{ id = $id; label = $label; target = $target }',
  '      }',
  '    }',
  '  }',
  '})',
  'ConvertTo-Json -Compress -InputObject $browsers',
].join('\n');

const APPLE_PICK_FOLDER = [
  'on run argv',
  '  set promptText to item 1 of argv',
  '  set startPath to item 2 of argv',
  '  try',
  '    if startPath is not "" then',
  '      set chosen to choose folder with prompt promptText default location (POSIX file startPath)',
  '    else',
  '      set chosen to choose folder with prompt promptText',
  '    end if',
  '    return POSIX path of chosen',
  '  on error number -128',
  '    return ""',
  '  end try',
  'end run',
].join('\n');

// Hidden powershell.exe has no visible window, so an unowned dialog opens behind the browser and appears hung.
// An unshown TopMost Form keeps ownership in-process without compiling C# or disabling another process's window.
const windowsPicker = (dialogClass: string, configure: readonly string[], onOk: string) => [
  "$ErrorActionPreference = 'Stop'",
  '[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)',
  'Add-Type -AssemblyName System.Windows.Forms',
  '$owner = New-Object System.Windows.Forms.Form -Property @{ TopMost = $true }',
  `$dialog = New-Object System.Windows.Forms.${dialogClass}`,
  'try {',
  ...configure.map((line) => `  ${line}`),
  `  if ($dialog.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK) { ${onOk} }`,
  '} finally {',
  '  $dialog.Dispose()',
  '  $owner.Dispose()',
  '}',
].join('\n');

const WINDOWS_PICK_FOLDER = windowsPicker('FolderBrowserDialog', [
  'if ($env:HOSTLET_PICK_TITLE) { $dialog.Description = $env:HOSTLET_PICK_TITLE }',
  'if ($env:HOSTLET_PICK_INITIAL -and (Test-Path -LiteralPath $env:HOSTLET_PICK_INITIAL -PathType Container)) { $dialog.SelectedPath = $env:HOSTLET_PICK_INITIAL }',
], '[Console]::Write($dialog.SelectedPath)');

const APPLE_PICK_FILES = `
function run(argv) {
  const app = Application.currentApplication();
  app.includeStandardAdditions = true;
  const [title, multiple, ...extensions] = argv;
  const options = { withPrompt: title, multipleSelectionsAllowed: multiple === 'true' };
  if (extensions.length) options.ofType = extensions;
  try {
    const picked = app.chooseFile(options);
    return JSON.stringify([].concat(picked).map(file => file.toString()));
  } catch (error) {
    if (error.errorNumber === -128) return '[]';
    throw error;
  }
}`;

const WINDOWS_PICK_FILES = windowsPicker('OpenFileDialog', [
  '$dialog.Title = $env:HOSTLET_PICK_TITLE',
  "$dialog.Multiselect = $env:HOSTLET_PICK_MULTIPLE -eq 'true'",
  'if ($env:HOSTLET_PICK_FILTER) { $dialog.Filter = $env:HOSTLET_PICK_FILTER }',
], 'ConvertTo-Json -Compress -InputObject @($dialog.FileNames)');

const ps = (command: string, sta = false) =>
  ['-NoLogo', '-NoProfile', '-NonInteractive', ...(sta ? ['-STA'] : []), '-Command', command];

function run(command: string, args: string[], options: ExecFileOptions = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    childProcess.execFile(command, args, { windowsHide: true, ...options, encoding: 'utf8' },
      (error, stdout) => error ? reject(error) : resolve(stdout));
  });
}

async function desktopHandlers(type: string): Promise<Set<string>> {
  const output = await run('gio', ['mime', type], { env: { ...process.env, LC_ALL: 'C' } });
  return new Set([...output.matchAll(/^[\t ]+(\S+\.desktop)$/gm)].map((match) => match[1]!));
}

async function linuxBrowsers(): Promise<Browser[]> {
  const [https, html] = await Promise.all([desktopHandlers('x-scheme-handler/https'), desktopHandlers('text/html')]);
  const dirs = [
    process.env.XDG_DATA_HOME || join(homedir(), '.local/share'),
    ...(process.env.XDG_DATA_DIRS || '/usr/local/share:/usr/share').split(':'),
  ];
  const browsers: Browser[] = [];
  for (const dir of dirs) {
    const applications = join(dir, 'applications');
    if (!existsSync(applications)) continue;
    for (const file of globSync('**/*.desktop', { cwd: applications })) {
      const id = file.replaceAll('/', '-');
      if (!https.has(id) || !html.has(id)) continue;
      https.delete(id); // The user's registration takes precedence over a system copy.
      const target = join(applications, file);
      const entry = readFileSync(target, 'utf8').split(/^\[/m).find((section) => section.startsWith('Desktop Entry]')) ?? '';
      const label = /^Name=(.+)$/m.exec(entry)?.[1]?.trim();
      if (label && !/^(Hidden|NoDisplay)=true$/m.test(entry)) browsers.push({ id, label, target });
    }
  }
  return browsers;
}

export async function listBrowsers(htmlPath: string, platform = process.platform): Promise<Browser[]> {
  if (platform === 'darwin') {
    return JSON.parse(await run('/usr/bin/osascript', ['-l', 'JavaScript', '-e', APPLE_CATALOGUE, htmlPath]));
  }
  if (platform === 'win32') return JSON.parse(await run('powershell.exe', ps(WINDOWS_CATALOGUE)));
  if (platform === 'linux') return linuxBrowsers();
  return [];
}

export async function openBrowser(url: URL, target?: string, platform = process.platform): Promise<void> {
  if (platform === 'darwin') {
    await run('/usr/bin/open', [...(target !== undefined ? ['-b', target] : []), url.href]);
  } else if (platform === 'win32') {
    const command = target !== undefined
      ? 'Start-Process -FilePath $env:HOSTLET_BROWSER_APP -ArgumentList $env:HOSTLET_BROWSER_URL -ErrorAction Stop'
      : 'Start-Process -FilePath $env:HOSTLET_BROWSER_URL -ErrorAction Stop';
    await run('powershell.exe', ps(command), { env: { ...process.env, HOSTLET_BROWSER_APP: target, HOSTLET_BROWSER_URL: url.href } });
  } else if (target !== undefined) {
    await run('gio', ['launch', target, url.href]);
  } else {
    // Some xdg-open delegates wait until the browser exits.
    const opener = childProcess.spawn('xdg-open', [url.href], { detached: true, stdio: 'ignore' });
    await once(opener, 'spawn');
    opener.unref();
  }
}

async function linuxDialog(zenityArgs: string[], kdeArgs: string[]): Promise<{ output: string; kde: boolean } | null> {
  try {
    return { output: await run('zenity', zenityArgs), kde: false };
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (Number(code) === 1) return null;
    if (code !== 'ENOENT') throw error;
  }
  try {
    return { output: await run('kdialog', kdeArgs), kde: true };
  } catch (error) {
    if (Number((error as NodeJS.ErrnoException).code) === 1) return null;
    throw error;
  }
}

function existingDirectory(candidate?: string): string {
  const trimmed = candidate?.trim();
  if (!trimmed) return '';
  try {
    let full = resolve(trimmed);
    while (!statSync(full, { throwIfNoEntry: false })?.isDirectory()) {
      const parent = dirname(full);
      if (parent === full) return '';
      full = parent;
    }
    return full;
  } catch {
    return '';
  }
}

export async function pickDirectory(title: string, candidate?: string, platform = process.platform): Promise<string | null> {
  const initial = existingDirectory(candidate);
  if (platform === 'darwin') {
    const out = (await run('/usr/bin/osascript', ['-e', APPLE_PICK_FOLDER, '--', title, initial])).trim();
    return out ? resolve(out) : null;
  }
  if (platform === 'win32') {
    const out = (await run('powershell.exe', ps(WINDOWS_PICK_FOLDER, true), {
      env: { ...process.env, HOSTLET_PICK_TITLE: title, HOSTLET_PICK_INITIAL: initial },
    })).trim();
    return out ? resolve(out) : null;
  }
  if (platform === 'linux') {
    const reply = await linuxDialog(
      ['--file-selection', '--directory', `--title=${title}`, ...(initial ? [`--filename=${initial}/`] : [])],
      ['--getexistingdirectory', initial || '.', '--title', title],
    );
    const path = reply?.output.trim();
    return path ? resolve(path) : null;
  }
  throw new Error(`unsupported platform: ${platform}`);
}

export async function pickFiles(title: string, multiple: boolean, accept: string, platform = process.platform): Promise<string[]> {
  const extensions = accept.split(',').map((value) => value.trim()).filter((value) => /^\.[\w.-]+$/.test(value));
  const patterns = extensions.map((ext) => '*' + ext);
  if (platform === 'darwin') {
    const types = extensions.map((ext) => ext.slice(ext.lastIndexOf('.') + 1));
    const out = await run('/usr/bin/osascript', ['-l', 'JavaScript', '-e', APPLE_PICK_FILES, '--', title, String(multiple), ...new Set(types)]);
    return JSON.parse(out);
  }
  if (platform === 'win32') {
    const filter = patterns.join(';');
    const out = await run('powershell.exe', ps(WINDOWS_PICK_FILES, true), { env: { ...process.env, HOSTLET_PICK_TITLE: title,
      HOSTLET_PICK_MULTIPLE: String(multiple), HOSTLET_PICK_FILTER: filter ? `${filter}|${filter}` : '' } });
    return out.trim() ? JSON.parse(out) : [];
  }
  if (platform === 'linux') {
    // Paths may contain any printable separator, including a newline.
    const separator = randomUUID(), filter = patterns.join(' ');
    const reply = await linuxDialog(
      ['--file-selection', `--title=${title}`, ...(multiple ? ['--multiple', `--separator=${separator}`] : []), ...(filter ? [`--file-filter=${filter}`] : [])],
      ['--getopenurl', '.', filter, '--title', title, ...(multiple ? ['--multiple', '--separate-output'] : [])],
    );
    if (!reply?.output.trim()) return [];
    const output = reply.output.replace(/\n$/, '');
    return reply.kde ? output.split('\n').map((url) => fileURLToPath(url)) : output.split(separator);
  }
  throw new Error(`unsupported platform: ${platform}`);
}

/** `itself` opens the target with its default handler (a folder in the file manager, a file in its default app); otherwise the file manager shows it in its folder. */
export function revealCommand(platform: NodeJS.Platform, target: string, itself: boolean): { command: string; args: string[]; options?: ExecFileOptions } {
  if (platform === 'darwin') return { command: 'open', args: itself ? [target] : ['-R', target] };
  if (platform === 'win32') {
    // Explorer parses /select separately from the quoted native path.
    return { command: 'explorer.exe', args: [itself ? `"${target}"` : `/select,"${target}"`], options: { windowsVerbatimArguments: true } };
  }
  return { command: 'xdg-open', args: [itself ? target : posix.dirname(target)] };
}

export async function revealFile(target: string, itself: boolean): Promise<void> {
  const { command, args, options } = revealCommand(process.platform, target, itself);
  await new Promise<void>((resolve, reject) => {
    childProcess.execFile(command, args, options, (error) => {
      if (error && (command !== 'explorer.exe' || error.code !== 1)) reject(error);
      else resolve();
    });
  });
}
