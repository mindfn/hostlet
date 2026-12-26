import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RESERVED_HOME_ENTRIES } from '../src/core/home.ts';

test('the Windows installer rejects exactly the reserved home names', () => {
  const installer = readFileSync(new URL('../packages/desktop/build/installer.nsh', import.meta.url), 'utf8');
  const names = [...installer.matchAll(/StrCmp \$R5 "([^"]+)" hostletReservedHomeNameFound/g)].map((match) => match[1]);
  assert.deepEqual([...new Set(names)].sort(), [...RESERVED_HOME_ENTRIES].sort());
});
