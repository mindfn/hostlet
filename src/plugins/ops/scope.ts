import { posix } from 'node:path';
import { runCommandSync } from 'hostlet/sdk';

const builtinDir = 'src/plugins';
/** Pure type-declaration files that emit no runtime code and never require a host restart. */
const typeOnlyFiles = new Set(['src/sdk/contracts.ts']);
/** Top-level directories never loaded by a source-mode host at runtime. */
const nonRuntimeDirs = ['tests/', 'docs/', 'scripts/', 'site/', '.github/'];
/** Root documentation files without a .md suffix that the running host never loads. */
const nonRuntimeFiles = new Set(['LICENSE']);
const isNonRuntime = (path: string) =>
  typeOnlyFiles.has(path)
  || nonRuntimeFiles.has(path)
  || nonRuntimeDirs.some((prefix) => path.startsWith(prefix))
  || (!path.includes('/') && path.endsWith('.md'));
type Builtin = { id: string; source: { kind: string; path: string } };

/** Give the narrower ways to apply a change, when the checkout establishes that the running host can stay up. */
export function restartAlternatives(
  root: string, bootCommit: string, reloadable: ReadonlySet<string>,
): { plugins: string[]; refreshConsole: boolean; changed: boolean } | undefined {
  const git = (...args: string[]) => runCommandSync('git', ['-C', root, ...args], {
    cwd: root, timeout: 10_000,
  }).stdout;
  let paths: string[];
  let builtins: Builtin[] = [];
  try {
    const tracked = git('diff', '--name-only', '--no-renames', '--ignore-submodules=none', '-z', bootCommit, '--');
    const untracked = git('ls-files', '--others', '--exclude-standard', '-z');
    paths = (tracked + untracked).split('\0').filter(Boolean);
    if (paths.some((path) => path.startsWith(builtinDir + '/'))) {
      const index = JSON.parse(git('show', `${bootCommit}:${builtinDir}/builtin.json`)) as { installed: Builtin[] };
      builtins = index.installed;
    }
  } catch {
    // A Git baseline that cannot be read does not establish that a restart is unnecessary.
    return;
  }
  const packages = builtins
    .filter(({ source }) => source?.kind === 'builtin' && typeof source.path === 'string' && !posix.isAbsolute(source.path))
    .map(({ id, source }) => ({ id, prefix: posix.join(builtinDir, source.path) + '/' }))
    .filter(({ prefix }) => prefix.startsWith(builtinDir + '/') && prefix !== builtinDir + '/');
  const plugins = new Set<string>();
  let refreshConsole = false;
  for (const path of paths) {
    if (isNonRuntime(path)) continue;
    // The browser SDK also has modules imported by the host, so it is shared code.
    if (path.startsWith('console/') && !path.startsWith('console/sdk-browser/')) {
      refreshConsole = true;
      continue;
    }
    const owners = packages.filter(({ prefix }) => path.startsWith(prefix));
    if (owners.length !== 1 || !reloadable.has(owners[0].id)) return;
    plugins.add(owners[0].id);
  }
  return { plugins: [...plugins].sort(), refreshConsole, changed: paths.length > 0 };
}
