// Exercise a real npm global prefix from an unrelated, empty working directory.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const prefix = resolve(process.argv[2]);
const withoutPty = process.argv[3] === '--without-pty';
const windows = process.platform === 'win32';
const bin = windows ? prefix : join(prefix, 'bin');
const pkg = join(windows ? prefix : join(prefix, 'lib'), 'node_modules', 'hostlet');
const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
assert.ok(!existsSync(join(pkg, 'src')));
assert.ok(existsSync(join(pkg, 'dist/sdk/client.d.ts')));
assert.ok(existsSync(join(pkg, 'node_modules/@hostlet/adapter-kit/dist/index.js')));
assert.ok(existsSync(join(pkg, 'node_modules/@hostlet/platform/dist/index.js')));

const cwd = mkdtempSync(join(tmpdir(), 'hostlet install '));
const binding = join(pkg, 'node_modules/node-pty');
const heldBinding = join(pkg, 'node_modules', `.node-pty-check-${process.pid}`);
let movedBinding = false;
const inherited = Object.fromEntries(Object.entries(process.env).filter(([name]) => name.toUpperCase() !== 'PATH'));
const env = { ...inherited, PATH: [bin, process.env.PATH].filter(Boolean).join(delimiter), HOSTLET_HOME: join(cwd, 'data'),
  HOSTLET_TOPICS_DIR: join(cwd, 'topics'), HOSTLET_PORT: '0', HOSTLET_HOST: '127.0.0.1', HOSTLET_LOG: 'info' };
const cli = (arg) => execFileSync(windows ? 'cmd.exe' : join(bin, 'hostlet'),
  windows ? ['/d', '/c', 'hostlet.cmd', arg] : [arg], { cwd, env, encoding: 'utf8', timeout: 60_000 });
let keeper, stopped, output = '';
async function until(read, what) {
  const end = Date.now() + 60_000;
  while (Date.now() < end && keeper.exitCode === null && keeper.signalCode === null) {
    const result = await read();
    if (result) return result;
    await delay(100);
  }
  throw new Error(`Missing ${what}\n${output}`);
}
try {
  // Global npm installs can retain optional packages even with --omit=optional.
  if (withoutPty && existsSync(binding)) {
    renameSync(binding, heldBinding);
    movedBinding = true;
  }
  assert.equal(cli('--version').trim(), version);
  cli('--check');
  assert.match(cli('doctor'), /check passed/);

  // The installed runtime must work without access to Git or the checkout's toolchain.
  const noTools = join(cwd, 'empty-path');
  mkdirSync(noTools);
  keeper = spawn(process.execPath, [join(pkg, 'bin/hostlet.js')], {
    cwd, env: { ...env, PATH: windows ? join(process.env.SystemRoot, 'System32') : noTools },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  stopped = once(keeper, 'exit');
  for (const stream of [keeper.stdout, keeper.stderr]) stream.on('data', (chunk) => { output += chunk; });
  const address = (start) => until(() => [...output.matchAll(/hostlet is running at (http:\/\/127\.0\.0\.1:\d+)/g)][start]?.[1], 'host startup');
  const url = await address(0);
  assert.equal((await fetch(url)).status, 200);
  const build = (await (await fetch(url + '/api/plugins/plans')).json()).code;
  assert.match(build, /^build-[a-f0-9]{32}$/);
  const post = (path, input) => fetch(url + path, { method: 'POST',
    headers: { origin: url, 'content-type': 'application/json' }, body: JSON.stringify(input) });
  const topics = await post('/api/topics', { title: 'Installed package' });
  assert.equal(topics.status, 200);
  const topic = await topics.json();
  const terminal = await post(`/api/topics/${topic.id}/terminal/open`, {});
  const terminalResult = await terminal.text();
  assert.equal(terminal.status, withoutPty ? 503 : 200, terminalResult);
  if (withoutPty) assert.match(terminalResult, /node-pty/);

  const note = 'package restart smoke';
  const restart = await post('/api/host/restart', { note });
  assert.equal(restart.status, 200, await restart.text());
  const choose = await post('/api/host/restart/choose', { choice: 'now' });
  assert.equal(choose.status, 200, await choose.text());
  const next = await address(1);
  assert.equal((await (await fetch(next + '/api/plugins/plans')).json()).code, build);
  assert.match(output, /\[keeper\] the host asked to be started again/);
  const receipt = await until(async () => {
    const notices = await (await fetch(next + '/api/notices')).json();
    return notices.find((item) => item.text.includes(note));
  }, 'restart receipt');
  assert.ok(receipt.text.includes(`核心提交：运行中 ${version}；磁盘 ${version}；重启未排队。`), receipt.text);
  assert.ok((await (await fetch(next + '/api/topics')).json()).some((item) => item.id === topic.id));
  console.log(`Hostlet ${version}: installed CLI, browser, terminal (${terminal.status}), restart and version receipt passed.`);
} finally {
  if (keeper && keeper.exitCode === null && keeper.signalCode === null) {
    if (windows) execFileSync('taskkill', ['/pid', String(keeper.pid), '/t', '/f'], { stdio: 'ignore' });
    else keeper.kill('SIGTERM');
    await stopped;
  }
  if (movedBinding) renameSync(heldBinding, binding);
  rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
