import assert from 'node:assert/strict';
import { test } from 'node:test';
import { hostletSatisfies } from '../src/core/plugins/compatibility.ts';
import { npmReleaseCompatible } from '../src/core/plugins/npm.ts';

test('Hostlet compatibility rejects empty or malformed host versions', () => {
  assert.equal(hostletSatisfies('>=0.1.0-alpha.9', '0.1.0-alpha.9'), true);
  assert.equal(hostletSatisfies('>=0.1.0-alpha.9', ''), false);
  assert.equal(hostletSatisfies('>=0.1.0-alpha.9', undefined), false);
  assert.equal(hostletSatisfies('not a range', '0.1.0-alpha.9'), false);
});

test('legacy releases remain readable while declared ranges are checked', () => {
  const legacy = { package: 'fixture', version: '1.0.0', integrity: 'sha512-x' };
  const declared = { ...legacy, hostlet: '>=0.1.0-alpha.10' };
  assert.equal(npmReleaseCompatible(legacy, undefined), true);
  assert.equal(npmReleaseCompatible(declared, '0.1.0-alpha.9'), false);
  assert.equal(npmReleaseCompatible(declared, '0.1.0-alpha.10'), true);
});
