import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { testDirectory } from './helpers.ts';

const repo = fileURLToPath(new URL('..', import.meta.url));
const fixture = fileURLToPath(new URL('./fixtures/restart-receipts.mjs', import.meta.url));
const npmCli = process.env.npm_execpath ?? join(dirname(process.execPath), process.platform === 'win32'
  ? 'node_modules/npm/bin/npm-cli.js'
  : '../lib/node_modules/npm/bin/npm-cli.js');
const run = (command: string, args: string[], cwd?: string) => execFileSync(command, args, {
  cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, HOSTLET_PORT: '0', HOSTLET_LOG: 'silent' },
});

function deps(target: string, bundled: string) {
  const modules = join(target, 'node_modules');
  mkdirSync(modules, { recursive: true });
  for (const name of readdirSync(join(repo, 'node_modules'))) {
    if (name === '@hostlet' || name.startsWith('.') || existsSync(join(modules, name))) continue;
    symlinkSync(join(repo, 'node_modules', name), join(modules, name), 'junction');
  }
  mkdirSync(join(modules, '@hostlet'), { recursive: true });
  for (const name of ['adapter-kit', 'platform']) {
    if (!existsSync(join(modules, '@hostlet', name))) symlinkSync(join(bundled, name), join(modules, '@hostlet', name), 'junction');
  }
}

test('restart receipts preserve boot identity and report only actionable core changes', { timeout: 90_000 }, () => {
  const stage = testDirectory('restart-receipts-');
  const source = join(stage, 'source');
  const candidate = run('git', ['rev-parse', 'HEAD'], repo).trim();
  run('git', ['clone', '--quiet', '--local', '--no-checkout', repo, source]);
  run('git', ['-C', source, 'checkout', '--quiet', '--detach', candidate]);
  assert.equal(run('git', ['-C', source, 'rev-parse', 'HEAD']).trim(), candidate);
  deps(source, join(source, 'packages'));
  const scenario = (name: string, root = source, conditions = true, home = name + '-home') => {
    run(process.execPath, [...(conditions ? ['--conditions=source'] : []), fixture, name, root, join(stage, home)]);
  };
  scenario('queue');

  run(process.execPath, [npmCli, 'run', 'build'], source);
  const archive = run(process.execPath, [npmCli, 'pack', '--ignore-scripts', '--offline', '--silent', '--pack-destination', stage], source).trim().split('\n').at(-1)!;
  const consumer = join(stage, 'consumer');
  const prefix = join(consumer, 'node_modules', 'hostlet');
  mkdirSync(prefix, { recursive: true });
  writeFileSync(join(consumer, '.gitignore'), 'node_modules/\n');
  run('git', ['-C', consumer, 'init', '-q']);
  run('git', ['-C', consumer, 'add', '.gitignore']);
  run('git', ['-C', consumer, '-c', 'user.name=Consumer fixture', '-c', 'user.email=consumer@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'Set up the consumer project']);
  run('tar', ['-xzf', join(stage, archive), '--strip-components', '1', '-C', prefix]);
  deps(prefix, join(source, 'packages'));
  const packageFile = join(prefix, 'package.json');
  const original = readFileSync(packageFile);
  scenario('install', prefix, false);
  writeFileSync(packageFile, original);
  scenario('install-seed', prefix, false, 'install-previous');
  scenario('install-return', prefix, false, 'install-previous');
  scenario('docs-dirty');
  scenario('docs');
  scenario('missing-export');
  run(process.execPath, ['--conditions=source', 'src/main.ts', '--home', join(stage, 'fresh-home'), '--check'], source);
});
