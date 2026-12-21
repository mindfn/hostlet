import assert from 'node:assert/strict';
import { mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { testHost } from './helpers.ts';

test('concurrent files.rename to the same name keeps both files and rejects the loser with 409', async (test) => {
  const t = await testHost();
  test.after(() => t.close());
  const topic = t.topics.create({ title: 'Renames' });
  const dir = join(realpathSync(topic.dir), 'artifacts');
  mkdirSync(dir, { recursive: true });
  for (const name of ['a.md', 'b.md']) writeFileSync(join(dir, name), name);
  const changes: { kind?: string }[] = [];
  t.watchPush('resource.changed', (change) => changes.push(change as { kind?: string }));
  const entry = t.host.runtime.get('entry');
  const rename = (path: string) => entry.invoke('files.rename', { id: topic.id, path: join(dir, path), name: 'z.md' }, {});
  const results = await Promise.allSettled([rename('a.md'), rename('b.md')]);
  const rejected = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected');
  assert.equal(rejected.length, 1);
  assert.equal((rejected[0]!.reason as { status?: number }).status, 409);
  const files = readdirSync(dir).map((name) => [name, readFileSync(join(dir, name), 'utf8')] as const).sort();
  assert.equal(files.length, 2);
  const kept = files.find(([name]) => name !== 'z.md');
  assert.ok(kept && (kept[0] === 'a.md' || kept[0] === 'b.md'));
  assert.deepEqual([kept[1], files.find(([name]) => name === 'z.md')![1]].sort(), ['a.md', 'b.md']);
  assert.deepEqual(changes.filter((change) => change.kind === 'moved').length, 1);
});
