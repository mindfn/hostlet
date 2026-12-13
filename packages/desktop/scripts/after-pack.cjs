// electron-builder leaves node_modules out of extraResources, so the staged host is copied here, before signing:
// stage/hostlet-<platform>-<arch> → resources/hostlet and stage/node-<platform>-<arch> → resources/node.
const { cpSync, existsSync } = require('node:fs');
const { join } = require('node:path');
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
};
