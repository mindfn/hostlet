// `npm run smoke`: open the shell from source hidden and check it end to end (exit code 0 when everything works).
// Sets the environment here rather than in package.json, whose scripts run under cmd.exe on Windows.
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const here = fileURLToPath(new URL('..', import.meta.url));
const electron = createRequire(import.meta.url)('electron');
const result = spawnSync(electron, ['.'], { cwd: here, stdio: 'inherit', env: { ...process.env, HOSTLET_DESKTOP_SMOKE: '1' } });
if (result.error) throw result.error;
process.exit(result.status ?? 1);
