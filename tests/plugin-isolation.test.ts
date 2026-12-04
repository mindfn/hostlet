import assert from 'node:assert/strict';
import { globSync, readFileSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';

function importSource(node: ts.Node): ts.Expression | undefined {
  if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) return node.moduleSpecifier;
  if (ts.isExternalModuleReference(node)) return node.expression;
  if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) return node.argument.literal;
  if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
      (ts.isIdentifier(node.expression) && node.expression.text === 'require'))) return node.arguments[0];
}

function literalPath(node: ts.Expression): string | undefined {
  if (ts.isStringLiteralLike(node)) return node.text;
  if (ts.isPropertyAccessExpression(node) && node.name.text === 'href' && ts.isNewExpression(node.expression)) {
    const { expression, arguments: args } = node.expression;
    const [path, base] = args ?? [];
    if (ts.isIdentifier(expression) && expression.text === 'URL' && path && ts.isStringLiteralLike(path) &&
        base?.getText() === 'import.meta.url') return path.text;
  }
}

function sourcePath(file: string, specifier: string): string | undefined {
  if (specifier.startsWith('file:')) return fileURLToPath(specifier);
  if (isAbsolute(specifier)) return resolve(specifier);
  if (specifier.startsWith('./') || specifier.startsWith('../')) return fileURLToPath(new URL(specifier, pathToFileURL(file)));
}

test('built-in plugin imports stay outside host internals and other built-in packages', () => {
  const source = fileURLToPath(new URL('../src/', import.meta.url));
  const plugins = join(source, 'plugins');
  const { installed } = JSON.parse(readFileSync(join(plugins, 'builtin.json'), 'utf8')) as {
    installed: { id: string; source: { path: string } }[];
  };
  const packages = installed.map(({ id, source }) => ({ id, dir: resolve(plugins, source.path) }));
  const violations: string[] = [];
  for (const current of packages) {
    const files = globSync('**/*.{ts,tsx,js,jsx,mts,cts,mjs,cjs}', { cwd: current.dir, exclude: ['**/node_modules/**'] });
    for (const path of files) {
      const file = join(current.dir, path);
      const code = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
      const visit = (node: ts.Node) => {
        const expression = importSource(node);
        const specifier = expression && literalPath(expression);
        const target = specifier && sourcePath(file, specifier);
        if (target) {
          const [area] = relative(source, target).split(sep);
          const other = packages.find(({ dir }) => dir !== current.dir && (target === dir || target.startsWith(dir + sep)));
          if (area === 'core' || area === 'runtime' || other) {
            const line = code.getLineAndCharacterOfPosition(node.getStart(code)).line + 1;
            violations.push(`${relative(source, file)}:${line} imports ${specifier}`);
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(code);
    }
  }
  assert.deepEqual(violations, []);
});
