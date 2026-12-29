import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { cpSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = new URL('../', import.meta.url);
const source = fileURLToPath(new URL('src/', root));
const dist = fileURLToPath(new URL('dist/', root));
const { dependencies, bundleDependencies } = JSON.parse(readFileSync(new URL('package.json', root), 'utf8'));
const packageDirs = bundleDependencies.map((name) => dependencies[name])
  .filter((path) => path?.startsWith('file:packages/')).map((path) => path.slice('file:'.length));
const tsc = createRequire(import.meta.url).resolve('typescript/bin/tsc');

// A single compile checks the library against the same SDK types as the host.
const stage = mkdtempSync(fileURLToPath(new URL('.hostlet-build-', root)));
try {
  execFileSync(process.execPath, [tsc, '-p', 'tsconfig.build.json', '--outDir', stage], { cwd: root, stdio: 'inherit' });
  rmSync(dist, { recursive: true, force: true });
  renameSync(join(stage, 'src'), dist);
  for (const path of packageDirs) {
    const output = fileURLToPath(new URL(path + '/dist', root));
    rmSync(output, { recursive: true, force: true });
    renameSync(join(stage, path, 'src'), output);
  }
} finally {
  rmSync(stage, { recursive: true, force: true });
}
cpSync(source, dist, { recursive: true, filter: (path) => !path.endsWith('.ts') });
execFileSync(process.execPath, ['scripts/gen-sdk.mjs'], { cwd: root, stdio: 'inherit' });
// Issue one identity per finished build, shared by every installation of this tarball.
writeFileSync(join(dist, 'build-id'), `build-${randomBytes(16).toString('hex')}\n`);
