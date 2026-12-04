import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { writeDocuments } from '../src/core/documents.ts';
import { openHome } from '../src/core/home.ts';
import { assertPrivateFile } from './file-permissions.ts';
import { testDirectory } from './helpers.ts';

test('a failed document batch restores the previous secret with private permissions', () => {
  const home = openHome(['--home', testDirectory('private documents [测试]-')]);
  const secret = home.path('secrets', 'fixture.json');
  const previous = '{"token":"previous"}';
  writeFileSync(secret, previous, { mode: 0o644 });
  const blocked = home.path('file');
  writeFileSync(blocked, '');

  assert.throws(() => writeDocuments(home, [
    { path: secret, value: { token: 'next' }, mode: 0o600 },
    { path: join(blocked, 'settings.json'), value: {} },
  ]));
  assert.equal(readFileSync(secret, 'utf8'), previous);
  assertPrivateFile(secret);
});
