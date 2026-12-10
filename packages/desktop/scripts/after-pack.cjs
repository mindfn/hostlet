// electron-builder leaves node_modules out of extraResources, so the staged host is copied here, before signing:
// stage/hostlet-darwin-<arch> → Resources/hostlet and stage/node-darwin-<arch> → Resources/node.
const { cpSync, existsSync } = require('node:fs');
const { join } = require('node:path');
const { Arch } = require('electron-builder');

exports.default = async function afterPack(context) {
  const arch = Arch[context.arch];
  const stage = join(__dirname, '..', 'stage');
  const resources = join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`, 'Contents', 'Resources');
  for (const [from, to] of [[`hostlet-darwin-${arch}`, 'hostlet'], [`node-darwin-${arch}`, 'node']]) {
    const source = join(stage, from);
    if (!existsSync(source)) throw new Error(`${source} is missing: run \`npm run stage\` first`);
    cpSync(source, join(resources, to), { recursive: true, verbatimSymlinks: true });
  }
};
