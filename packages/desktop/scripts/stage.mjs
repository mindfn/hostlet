// Stages what the packaged app carries next to the shell: the hostlet npm package with its production dependencies
// (resources/hostlet) and Node 24 (resources/node), for each architecture of one system. Usage:
//   node scripts/stage.mjs [--win] [hostlet.tgz]
// macOS (default): arm64 and x64. Windows (--win): x64. The tarball comes from `npm pack` of the repository (packed
// here when omitted). The Node version is pinned below and every download is checked against its SHASUMS256.txt.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const args = process.argv.slice(2);
const windows = args.includes('--win');
const platform = windows ? 'win32' : 'darwin';
const NODE_VERSION = process.env.HOSTLET_DESKTOP_NODE_VERSION ?? 'v24.15.0';
const ARCHES = (process.env.HOSTLET_DESKTOP_ARCHES ?? (windows ? 'x64' : 'arm64,x64')).split(',');
const here = fileURLToPath(new URL('..', import.meta.url));
const repo = resolve(here, '..', '..');
const stage = join(here, 'stage');
// npm runs as the npm that runs this script (npm_execpath, its JavaScript entry) on this Node, never through a shell, so
// paths with spaces stay one argument; on Windows tar is the system's bsdtar (it also reads zip).
const npmCli = process.env.npm_execpath;
if (!npmCli || !/\.c?js$/.test(npmCli)) throw new Error('run this through npm (npm run stage / npm run stage:win)');
const run = (command, commandArgs, cwd) => command === 'npm'
  ? execFileSync(process.execPath, [npmCli, ...commandArgs], { cwd, stdio: 'inherit' })
  : execFileSync(command, commandArgs, { cwd, stdio: 'inherit' });
const tar = process.platform === 'win32' ? join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe') : 'tar';

rmSync(stage, { recursive: true, force: true });
mkdirSync(stage, { recursive: true });

// hostlet: exactly what `npm i -g hostlet` installs, from the same tarball.
let tarball = args.find((one) => !one.startsWith('--'));
tarball &&= resolve(tarball);
if (!tarball) {
  run('npm', ['pack', '--pack-destination', stage], repo);
  tarball = join(stage, readdirSync(stage).find((name) => /^hostlet-.*\.tgz$/.test(name)));
}
// Installed as a dependency of an empty directory, like `npm i -g hostlet` does: bundled packages stay as packed.
// One install per architecture: some optional dependencies are native (node-pty, pdf.js's canvas).
let unpacked;
for (const arch of ARCHES) {
  const installed = join(stage, `hostlet-${platform}-${arch}`);
  mkdirSync(installed);
  writeFileSync(join(installed, 'package.json'), '{ "private": true }\n');
  run('npm', ['install', tarball, '--omit=dev', `--os=${platform}`, `--cpu=${arch}`, '--no-audit', '--no-fund', '--no-package-lock',
    '--registry=https://registry.npmjs.org'], installed);
  dropUnused(join(installed, 'node_modules'), `${platform}-${arch}`);
  if (platform === process.platform && arch === process.arch) openTerminal(join(installed, 'node_modules', 'node-pty'));
  unpacked = join(installed, 'node_modules', 'hostlet');
}

/** Leaves out what hostlet never loads. Every file here is one more to unpack at install:
 * - pdf.js: its canvas for Node (the console draws PDFs in the page), its builds for older browsers, minified copies.
 * - node-pty: the builds for other systems, its sources, and the copies of conpty next to the one its Windows build loads.
 * - xterm's sources, type declarations (hostlet's own stay: plugin authors read them), debug symbols and source maps. */
function dropUnused(modules, system) {
  const drop = (...path) => rmSync(join(modules, ...path), { recursive: true, force: true });
  drop('@napi-rs');
  for (const name of ['legacy', 'types', 'image_decoders']) drop('pdfjs-dist', name);
  const prebuilds = join(modules, 'node-pty', 'prebuilds');
  if (!existsSync(join(prebuilds, system))) throw new Error(`node-pty has no build for ${system}`);
  for (const name of readdirSync(prebuilds)) if (name !== system) drop('node-pty', 'prebuilds', name);
  for (const name of ['build', 'src', 'third_party', 'scripts', 'typings']) drop('node-pty', name);
  drop('node-addon-api');
  drop('@xterm', 'xterm', 'src');
  for (const name of readdirSync(modules, { recursive: true })) {
    const types = /\.d\.[cm]?ts$/.test(name) && !name.startsWith(`hostlet${sep}`);
    const minified = name.startsWith(join('pdfjs-dist', 'build')) && name.endsWith('.min.mjs');
    if (types || minified || /\.(map|pdb)$/.test(name)) drop(name);
  }
}

/** node-pty finds its native files by path: open a terminal with what is left of it, on the system it was staged for. */
function openTerminal(nodePty) {
  const said = execFileSync(process.execPath, ['-e', `
    const [shell, args] = process.platform === 'win32' ? ['cmd.exe', ['/c', 'echo staged']] : ['/bin/sh', ['-c', 'echo staged']];
    const terminal = require(process.argv[1]).spawn(shell, args, {});
    terminal.onData((data) => process.stdout.write(data));
    terminal.onExit(({ exitCode }) => setTimeout(() => process.exit(exitCode), 200));
  `, nodePty], { encoding: 'utf8', timeout: 60_000 });
  if (!said.includes('staged')) throw new Error(`the staged node-pty opened no terminal: ${JSON.stringify(said)}`);
}
const { version } = JSON.parse(readFileSync(join(unpacked, 'package.json'), 'utf8'));

// Node 24 for each architecture: only the binary and its licence.
const downloads = join(stage, 'downloads');
mkdirSync(downloads);
const base = `https://nodejs.org/dist/${NODE_VERSION}`;
const sums = await (await fetch(`${base}/SHASUMS256.txt`)).text();
for (const arch of ARCHES) {
  const name = windows ? `node-${NODE_VERSION}-win-${arch}.zip` : `node-${NODE_VERSION}-darwin-${arch}.tar.gz`;
  const expected = sums.split('\n').find((line) => line.endsWith(`  ${name}`))?.split(' ')[0];
  if (!expected) throw new Error(`${name} is not in ${base}/SHASUMS256.txt`);
  const response = await fetch(`${base}/${name}`);
  if (!response.ok) throw new Error(`${base}/${name}: HTTP ${response.status}`);
  const data = Buffer.from(await response.arrayBuffer());
  const actual = createHash('sha256').update(data).digest('hex');
  if (actual !== expected) throw new Error(`${name}: sha256 ${actual}, expected ${expected}`);
  const archive = join(downloads, name);
  writeFileSync(archive, data);
  const extracted = mkdtempSync(join(downloads, 'x-'));
  run(tar, ['-xf', archive, '-C', extracted, '--strip-components=1']);
  const target = join(stage, `node-${platform}-${arch}`);
  const binary = windows ? 'node.exe' : join('bin', 'node');
  mkdirSync(join(target, windows ? '' : 'bin'), { recursive: true });
  cpSync(join(extracted, binary), join(target, binary));
  cpSync(join(extracted, 'LICENSE'), join(target, 'LICENSE'));
}
rmSync(downloads, { recursive: true, force: true });
if (!existsSync(join(unpacked, 'bin', 'hostlet.js'))) throw new Error('the staged package has no bin/hostlet.js');
writeFileSync(join(stage, 'version'), version);
console.log(`staged hostlet ${version} with Node ${NODE_VERSION} for ${platform} ${ARCHES.join(', ')}`);
