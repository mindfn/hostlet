import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import fsPromises from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { test } from 'node:test';
import { topicPathResource } from '../src/core/resource.ts';
import { testDirectory } from './helpers.ts';

// A repository can appear while cleanup measures its target in the worker pool. Each case creates one right when the
// post-walk checkout guard runs on the target, then checks nothing is removed. The lstat is intercepted once per case.
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'user.name=t', '-c', 'user.email=t@t', ...args],
  { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const native = fsPromises.lstat;
let during: { path: string; run: () => void } | undefined;
(fsPromises as { lstat: unknown }).lstat = async (path: string, ...rest: unknown[]) => {
  if (during?.path === path) {
    const { run } = during;
    during = undefined;
    run();
  }
  return (native as (...args: unknown[]) => unknown)(path, ...rest);
};
syncBuiltinESMExports();
const { cleanupCandidates, removeVerifiedTarget } = await import('../src/plugins/works/retention.ts');

const topicAt = (dir: string) => ({ id: 'top_fixture', dir, deletedAt: null, archivedAt: null }) as Parameters<typeof cleanupCandidates>[0];
const policy = (retained: string[] = []) => ({ zones: ['tmp'] as const, activeTmp: false, mounted: [], marks: { pinned: [], retained } });

test('a worktree made at the target while it is measured for removal is kept', async () => {
  const root = realpathSync(testDirectory('git-timing-self-'));
  const repo = join(root, 'repo');
  mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  writeFileSync(join(repo, 'a.txt'), 'a');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'a');
  const topic = topicAt(join(root, 'topic'));
  const target = join(topic.dir, 'tmp/empty');
  mkdirSync(target, { recursive: true });
  const [listed] = await cleanupCandidates(topic, policy());
  assert.equal(listed?.file, target);
  // Compare Git's own listing before and after rather than a path spelling (Git for Windows writes `/`).
  let registered = '';
  during = { path: join(target, '.git'), run: () => {
    git(repo, 'worktree', 'add', '-qb', 'late', target);
    git(repo, 'worktree', 'lock', target);
    writeFileSync(join(target, 'a.txt'), 'draft');
    registered = git(repo, 'worktree', 'list', '--porcelain');
  } };
  assert.equal(await removeVerifiedTarget(topic, listed!, policy()), undefined);
  assert.notEqual(registered, '');
  assert.equal(git(repo, 'worktree', 'list', '--porcelain'), registered);
  assert.equal(readFileSync(join(target, 'a.txt'), 'utf8'), 'draft');
  git(repo, 'worktree', 'unlock', target);
});

test('a target whose parent becomes a repository while it is measured for removal is kept', async () => {
  const root = realpathSync(testDirectory('git-timing-parent-'));
  const topic = topicAt(join(root, 'topic'));
  const parent = join(topic.dir, 'tmp/parent'), target = join(parent, 'target'), file = join(target, 'tracked.txt');
  mkdirSync(target, { recursive: true });
  writeFileSync(join(parent, 'keep.txt'), 'kept sibling');
  writeFileSync(file, 'original');
  const retain = policy([topicPathResource(topic.id, 'tmp/parent/keep.txt')]);
  const [listed] = await cleanupCandidates(topic, retain);
  assert.equal(listed?.file, target);
  during = { path: join(target, '.git'), run: () => {
    git(parent, 'init', '-q', '-b', 'main');
    git(parent, 'add', 'target/tracked.txt');
    git(parent, 'commit', '-qm', 'tracked');
    writeFileSync(file, 'draft');
  } };
  assert.equal(await removeVerifiedTarget(topic, listed!, retain), undefined);
  assert.ok(existsSync(join(parent, '.git')));
  assert.equal(readFileSync(file, 'utf8'), 'draft');
});
