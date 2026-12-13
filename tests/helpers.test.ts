import assert from 'node:assert/strict';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { testDirectory, testHost } from './helpers.ts';

test('testHost.close(true) releases SQLite WAL files and hands home off across FIFO t.after hooks', async (t) => {
  const home = testDirectory('helpers-close-');

  await t.test('restarted host keeps its home while earlier t.after(() => first.close()) runs first', async (sub) => {
    const first = await testHost(home);
    sub.after(() => first.close());
    first.topics.create({ title: 'keep across restart' });
    await first.close(true);

    assert.deepEqual(readdirSync(home).filter((name) => name.startsWith('hostlet.db')), ['hostlet.db']);

    const second = await testHost(home);
    sub.after(() => {
      assert.equal(existsSync(join(home, 'hostlet.db')), true);
      assert.equal(second.topics.list().some(({ title }) => title === 'keep across restart'), true);
    });
    sub.after(() => second.close());
  });

  assert.equal(existsSync(home), false);
});
