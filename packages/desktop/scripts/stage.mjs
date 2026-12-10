// Stages what the packaged app carries next to the shell: the hostlet npm package with its production dependencies
// (resources/hostlet) and Node 24 for each architecture (resources/node). Usage:
//   node scripts/stage.mjs [hostlet.tgz]     a tarball from `npm pack` of the repository (packed here when omitted)
// The Node version is pinned below and every download is checked against the release's SHASUMS256.txt.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const NODE_VERSION = process.env.HOSTLET_DESKTOP_NODE_VERSION ?? 'v24.15.0';
const ARCHES = (process.env.HOSTLET_DESKTOP_ARCHES ?? 'arm64,x64').split(',');
const here = fileURLToPath(new URL('..', import.meta.url));
const repo = resolve(here, '..', '..');
const stage = join(here, 'stage');
const run = (command, args, cwd) => execFileSync(command, args, { cwd, stdio: 'inherit' });

rmSync(stage, { recursive: true, force: true });
mkdirSync(stage, { recursive: true });

// hostlet: exactly what `npm i -g hostlet` installs, from the same tarball.
let tarball = process.argv[2] && resolve(process.argv[2]);
if (!tarball) {
  run('npm', ['pack', '--pack-destination', stage], repo);
  tarball = join(stage, readdirSync(stage).find((name) => /^hostlet-.*\.tgz$/.test(name)));
}
// Installed as a dependency of an empty directory, like `npm i -g hostlet` does: bundled packages stay as packed.
// One install per architecture: some optional dependencies are native (node-pty, pdf.js's canvas).
let unpacked;
for (const arch of ARCHES) {
  const installed = join(stage, `hostlet-darwin-${arch}`);
  mkdirSync(installed);
  writeFileSync(join(installed, 'package.json'), '{ "private": true }\n');
  run('npm', ['install', tarball, '--omit=dev', '--os=darwin', `--cpu=${arch}`, '--no-audit', '--no-fund', '--no-package-lock',
    '--registry=https://registry.npmjs.org'], installed);
  unpacked = join(installed, 'node_modules', 'hostlet');
}
const { version } = JSON.parse(readFileSync(join(unpacked, 'package.json'), 'utf8'));

// Node 24 for each architecture: only the binary and its licence.
const downloads = join(stage, 'downloads');
mkdirSync(downloads);
const base = `https://nodejs.org/dist/${NODE_VERSION}`;
const sums = await (await fetch(`${base}/SHASUMS256.txt`)).text();
for (const arch of ARCHES) {
  const name = `node-${NODE_VERSION}-darwin-${arch}.tar.gz`;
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
  run('tar', ['-xzf', archive, '-C', extracted, '--strip-components=1']);
  const target = join(stage, `node-darwin-${arch}`);
  mkdirSync(join(target, 'bin'), { recursive: true });
  cpSync(join(extracted, 'bin', 'node'), join(target, 'bin', 'node'));
  cpSync(join(extracted, 'LICENSE'), join(target, 'LICENSE'));
}
rmSync(downloads, { recursive: true, force: true });
if (!existsSync(join(unpacked, 'bin', 'hostlet.js'))) throw new Error('the staged package has no bin/hostlet.js');
writeFileSync(join(stage, 'version'), version);
console.log(`staged hostlet ${version} with Node ${NODE_VERSION} for ${ARCHES.join(', ')}`);
