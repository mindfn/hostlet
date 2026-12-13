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
const builder = join(here, 'node_modules', '.bin', process.platform === 'win32' ? 'electron-builder.cmd' : 'electron-builder');
execFileSync(builder, [...target, `-c.extraMetadata.version=${version}`], { cwd: here, stdio: 'inherit', shell: process.platform === 'win32' });
