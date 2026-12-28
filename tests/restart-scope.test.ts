import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { restartAlternatives } from '../src/plugins/ops/scope.ts';
import { testDirectory } from './helpers.ts';

test('restart scope uses the actual package roots and both committed and working-tree differences', () => {
  const root = testDirectory('restart-scope-');
  const git = (...args: string[]) => execFileSync('git', [
    '-C', root, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...args,
  ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  const write = (path: string, content = 'change') => {
    const file = join(root, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
  };
  const commit = (message: string) => { git('add', '.'); git('commit', '-qm', message); };
  git('init', '-q');
  write('src/plugins/builtin.json', JSON.stringify({ installed: [
    { id: 'demo', source: { kind: 'builtin', path: './different-directory' } },
    { id: 'core-builtin', source: { kind: 'builtin', path: './core-builtin' } },
  ] }));
  write('src/plugins/different-directory/sub/leaf.ts', 'old plugin');
  write('src/core/shared.ts', 'old core');
  commit('startup');
  const boot = git('rev-parse', 'HEAD').trim();
  const reloadable = new Set(['demo']);
  const advice = () => restartAlternatives(root, boot, reloadable);
  assert.deepEqual(advice(), { plugins: [], refreshConsole: false, changed: false });
  assert.equal(restartAlternatives(root, 'unavailable-revision', reloadable), undefined);

  write('docs/usage.md');
  write('tests/example.test.ts');
  write('scripts/bench-console.mjs');
  write('scripts/build.mjs');
  write('site/index.html');
  write('site/app.js');
  write('.github/workflows/ci.yml');
  write('.github/pull_request_template.md');
  write('README.md');
  write('README.zh-CN.md');
  write('AGENTS.md');
  write('CONTRIBUTING.md');
  write('SECURITY.md');
  write('LICENSE');
  assert.deepEqual(advice(), { plugins: [], refreshConsole: false, changed: true });
  commit('non-runtime scripts, site, workflows, docs, and tests');
  assert.deepEqual(advice(), { plugins: [], refreshConsole: false, changed: true });

  write('src/sdk/contracts.ts', 'export interface DemoCard { live?: boolean; }\n');
  assert.deepEqual(advice(), { plugins: [], refreshConsole: false, changed: true });
  write('src/plugins/different-directory/sub/leaf.ts', 'updated plugin');
  assert.deepEqual(advice(), { plugins: ['demo'], refreshConsole: false, changed: true });
  commit('pure type contracts and plugin');
  assert.deepEqual(advice(), { plugins: ['demo'], refreshConsole: false, changed: true });

  write('console/app/view.js');
  write('scripts/extra-bench.mjs');
  assert.deepEqual(advice(), { plugins: ['demo'], refreshConsole: true, changed: true });
  write('src/plugins/different-directory/sub/leaf.ts', 'new plugin');
  commit('frontend, plugin, and benchmark script');
  assert.deepEqual(advice(), { plugins: ['demo'], refreshConsole: true, changed: true });

  for (const path of [
    'src/main.ts', 'src/core/pending.ts', 'src/runtime/pending.ts', 'src/sdk/pending.ts',
    'bin/hostlet.js', 'bin/hostlet-mcp.js',
    'packages/shared/pending.ts', 'packages/platform/src/pending.ts', 'packages/desktop/README.md',
    'package.json', 'package-lock.json', 'tsconfig.json',
    'console/sdk-browser/pending.mjs', 'src/plugins/core-builtin/pending.ts', 'src/plugins/unknown/pending.ts',
    'src/plugins/different-directory-sibling/pending.ts', 'src/plugins/lib/pending.ts',
    'scripts-extra/tool.mjs', 'site-extra/index.html', '.github-extra/ci.yml',
    'src/scripts/helper.ts', 'src/core/README.md', 'LICENSE.ts', 'src/LICENSE',
  ]) {
    write(path);
    assert.equal(advice(), undefined, path);
    unlinkSync(join(root, path));
  }
  write('src/plugins/builtin.json');
  assert.equal(advice(), undefined, 'changing the startup catalogue requires a restart');
  git('restore', 'src/plugins/builtin.json');
  git('mv', 'src/core/shared.ts', 'scripts/moved.ts');
  assert.equal(advice(), undefined, 'moving a core file into scripts still touches its former location');
  git('mv', 'scripts/moved.ts', 'src/core/shared.ts');
  git('mv', 'src/core/shared.ts', 'src/plugins/different-directory/moved.ts');
  assert.equal(advice(), undefined, 'moving a core file still touches its former location');
});

test('src/sdk/contracts.ts emits no runtime code so scope.ts can exempt it from host restarts', () => {
  const file = fileURLToPath(new URL('../src/sdk/contracts.ts', import.meta.url));
  const source = readFileSync(file, 'utf8');
  const { outputText, diagnostics = [] } = ts.transpileModule(source, {
    fileName: file,
    reportDiagnostics: true,
    compilerOptions: {
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ESNext,
      removeComments: true,
    },
  });
  assert.deepEqual(diagnostics, []);
  const statements = ts.createSourceFile('contracts.js', outputText, ts.ScriptTarget.ESNext, true).statements;
  const runtime = statements.filter((node) => !(
    ts.isExportDeclaration(node)
    && !node.moduleSpecifier
    && node.exportClause
    && ts.isNamedExports(node.exportClause)
    && node.exportClause.elements.length === 0
  ));
  assert.deepEqual(runtime.map((node) => node.getText()), [],
    'src/sdk/contracts.ts must remain type-only with zero runtime exports or side-effectful imports');
});
