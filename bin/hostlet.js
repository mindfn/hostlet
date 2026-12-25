#!/usr/bin/env node
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

// Starts the host and starts it again when it asks to be (it ends with this code after `POST /api/host/restart`).
// Nothing of the host is imported here, so this file keeps working whatever state the host's code is in.
const AGAIN = 75;
const NODE = 24;
if (Number(process.versions.node.split('.')[0]) < NODE) {
  console.error(`hostlet needs Node.js ${NODE} or newer; this is ${process.version}. Install it from https://nodejs.org (or with nvm / fnm), then run again.\nhostlet 需要 Node.js ${NODE} 或更新版本，当前是 ${process.version}。请先升级（https://nodejs.org，或用 nvm / fnm），再启动。`);
  process.exit(1);
}
const source = fileURLToPath(new URL('../src/main.ts', import.meta.url));
const installed = fileURLToPath(import.meta.url).split(sep).includes('node_modules');
const main = !installed && existsSync(source) ? source : fileURLToPath(new URL('../dist/main.js', import.meta.url));
const nodeOptions = main === source ? ['--conditions=source'] : [];
const args = process.argv.slice(2);
const usage = 'Usage: hostlet [--home <dir>] [--check] | hostlet doctor | hostlet --version';
if (args.length === 1 && args[0] === '--version') {
  console.log(JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version);
  process.exit(0);
}
if (args.length === 1 && args[0] === '--help') {
  console.log(usage);
  process.exit(0);
}
if (args.length === 1 && args[0] === 'doctor') {
  const home = mkdtempSync(join(tmpdir(), 'hostlet-doctor-'));
  try {
    const probe = spawnSync(process.execPath, [...nodeOptions, main, '--home', home, '--check'], {
      stdio: 'inherit', env: { ...process.env, HOSTLET_HOST: '127.0.0.1', HOSTLET_PORT: '0', HOSTLET_LISTEN: '', HOSTLET_TOPICS_DIR: '' },
    });
    if (probe.error) throw probe.error;
    process.exitCode = probe.status ?? 1;
    if (process.exitCode === 0) console.log('Hostlet startup check passed.');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
  process.exit(process.exitCode);
}

let hasHome = false, checkOnly = false;
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--check' && !checkOnly) { checkOnly = true; continue; }
  if (args[i] === '--home' && !hasHome && args[i + 1]?.trim() && !args[i + 1].startsWith('--')) { hasHome = true; i++; continue; }
  console.error(usage);
  process.exit(1);
}
let host;
const start = () => {
  host = spawn(process.execPath, [...nodeOptions, main, ...args], { stdio: 'inherit', env: { ...process.env, HOSTLET_SUPERVISED: '1' } });
  host.on('exit', (code, signal) => {
    if (code !== AGAIN) process.exit(code ?? (signal ? 1 : 0));
    console.log(`${new Date().toISOString()} [keeper] the host asked to be started again`);
    start();
  });
};
// Windows has no signal to pass on: kill() would end the host at once, and its console hands Ctrl+C to the host as well.
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => { if (process.platform !== 'win32') host.kill(signal); });
start();
