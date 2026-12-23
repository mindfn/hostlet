// `npm run smoke`: open the shell from source hidden and check it end to end (exit code 0 when everything works).
// `node scripts/smoke.mjs <app executable>` checks a packaged app the same way (CI).
// Sets the environment here rather than in package.json, whose scripts run under cmd.exe on Windows.
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = fileURLToPath(new URL('..', import.meta.url));
const packaged = process.argv[2];
const [command, args] = packaged ? [packaged, []] : [createRequire(import.meta.url)('electron'), ['.']];
let env = { ...process.env, HOSTLET_DESKTOP_SMOKE: '1' };
let scratch;
if (process.platform !== 'win32' && existsSync('/bin/zsh')) {
  // Opened from Finder or the Dock, the app gets launchd's bare environment, not the terminal's. Start it that way, with
  // a stand-in codex that only the login shell's profile (.zshrc, which also prints) puts on PATH: the host must find it.
  scratch = mkdtempSync(join(tmpdir(), 'hostlet-smoke-shell-'));
  const bin = join(scratch, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'codex'), "#!/bin/sh\necho 'codex-cli 0.0.0-smoke'\n");
  chmodSync(join(bin, 'codex'), 0o755);
  writeFileSync(join(scratch, '.zshrc'), `echo 'what a profile prints'\npath=('${bin}' $path)\n`);
  const kept = ['HOME', 'USER', 'LOGNAME', 'TMPDIR', 'LANG', 'DISPLAY', 'WAYLAND_DISPLAY', 'XDG_RUNTIME_DIR'];
  env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([name]) => kept.includes(name) || name.startsWith('HOSTLET_'))),
    PATH: '/usr/bin:/bin:/usr/sbin:/sbin', SHELL: '/bin/zsh', ZDOTDIR: scratch,
    HOSTLET_DESKTOP_SMOKE: '1', HOSTLET_DESKTOP_SMOKE_CODEX: 'codex-cli 0.0.0-smoke',
    // From source the host runs on the Node running this script (the bare environment has no npm_node_execpath).
    ...(packaged ? {} : { HOSTLET_NODE: process.env.HOSTLET_NODE ?? process.execPath }),
  };
}
const result = spawnSync(command, args, { cwd: here, stdio: 'inherit', env });
if (scratch) rmSync(scratch, { recursive: true, force: true });
if (result.error) throw result.error;
process.exit(result.status ?? 1);
