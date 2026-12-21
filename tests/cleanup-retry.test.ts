import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import fsPromises from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { test } from 'node:test';
import { topicPathResource } from '../src/core/resource.ts';
import { fileVersion } from '../src/sdk/index.ts';
import { removeVerifiedTarget } from '../src/plugins/works/retention.ts';
import { testDirectory } from './helpers.ts';

test('cleanup keeps an attachment that changed while a Windows removal retry waited', async () => {
  const root = realpathSync(testDirectory('cleanup-retry-'));
  const topic = { id: 'top_fixture', dir: join(root, 'topic'), deletedAt: null, archivedAt: null } as Parameters<typeof removeVerifiedTarget>[0];
  const dir = join(topic.dir, 'attachments');
  mkdirSync(dir, { recursive: true });
  const path = join(dir, 'draft.txt');
  writeFileSync(path, 'old');
  const target = { resource: topicPathResource(topic.id, 'attachments/draft.txt'), version: fileVersion(statSync(path)) };
  const policy = { activeTmp: false, mounted: [], marks: { pinned: [] } };
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  const original = { rm: fsPromises.rm, unlink: fsPromises.unlink };
  let attempts = 0;
  const once = <T>(method: T): T => (async (p: unknown, ...args: unknown[]) => {
    if (String(p) === path && ++attempts === 1) {
      setTimeout(() => writeFileSync(path, 'new content'), 0);
      throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    }
    return (method as unknown as (path: unknown, ...args: unknown[]) => Promise<unknown>)(p, ...args);
  }) as T;
  try {
    Object.assign(fsPromises, { rm: once(original.rm), unlink: once(original.unlink) });
    syncBuiltinESMExports();
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    assert.equal(await removeVerifiedTarget(topic, target, policy), undefined);
  } finally {
    Object.defineProperty(process, 'platform', platform!);
    Object.assign(fsPromises, original);
    syncBuiltinESMExports();
  }
  await new Promise((resolve) => setTimeout(resolve, 15));
  assert.equal(attempts, 1);
  assert.ok(existsSync(path));
  assert.equal(readFileSync(path, 'utf8'), 'new content');
});
