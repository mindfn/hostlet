// Builds the installers from what `npm run stage` staged, with the staged hostlet's version:
//   node scripts/dist.mjs          macOS disk images (arm64, x64)
//   node scripts/dist.mjs --win    Windows installer (x64)
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = fileURLToPath(new URL('..', import.meta.url));
const version = readFileSync(join(here, 'stage', 'version'), 'utf8').trim();
const target = process.argv.includes('--win') ? ['--win', 'nsis', '--x64'] : ['--mac', 'dmg', '--arm64', '--x64'];
// electron-builder's own JavaScript entry on this Node: no shell, so every argument keeps its boundaries.
const builder = join(here, 'node_modules', 'electron-builder', 'cli.js');
execFileSync(process.execPath, [builder, ...target, `-c.extraMetadata.version=${version}`], { cwd: here, stdio: 'inherit' });
