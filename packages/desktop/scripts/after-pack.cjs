// electron-builder leaves node_modules out of extraResources, so the staged host is copied here, before signing:
// stage/hostlet-<platform>-<arch> → resources/hostlet and stage/node-<platform>-<arch> → resources/node.
// On Windows it then lists every file of the program (resources/program-files.txt): the uninstaller, which an upgrade
// also runs, removes only those, so data a user moved into the program folder is never deleted with it.
const { cpSync, existsSync, readdirSync, writeFileSync } = require('node:fs');
const { join, relative, sep } = require('node:path');
const { Arch } = require('electron-builder');

exports.default = async function afterPack(context) {
  const arch = Arch[context.arch];
  const platform = context.electronPlatformName;
  const stage = join(__dirname, '..', 'stage');
  const resources = platform === 'darwin'
    ? join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`, 'Contents', 'Resources')
    : join(context.appOutDir, 'resources');
  for (const [from, to] of [[`hostlet-${platform}-${arch}`, 'hostlet'], [`node-${platform}-${arch}`, 'node']]) {
    const source = join(stage, from);
    if (!existsSync(source)) throw new Error(`${source} is missing: run \`npm run stage\` (or \`npm run stage:win\`) first`);
    cpSync(source, join(resources, to), { recursive: true, verbatimSymlinks: true });
  }
  if (platform === 'win32') writeProgramFiles(context.appOutDir, join(resources, 'program-files.txt'));
};

/** Files relative to the program folder, then "dir:" lines deepest first, Windows separators, UTF-16LE. */
function writeProgramFiles(root, list) {
  const files = [];
  const dirs = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(path);
        dirs.push(path);
      } else {
        files.push(path);
      }
    }
  };
  walk(root);
  const win = (path) => relative(root, path).split(sep).join('\\');
  dirs.sort((a, b) => b.split(sep).length - a.split(sep).length);
  const lines = [...files.map(win), ...dirs.map((dir) => `dir:${win(dir)}`)];
  writeFileSync(list, Buffer.from(lines.join('\r\n') + '\r\n', 'utf16le'));
}
