import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { array, object } from '../src/core/ops.ts';
import { baselineFile, breaksFile, contractBreaks, currentContract, inputBreaks, packageVersion, type Contract, type ReleasedContract } from './contract.ts';

const read = <T>(file: string): T => JSON.parse(readFileSync(file, 'utf8')) as T;

test('plugins and pages written for the last release still work: every break is registered with its reason', async (t) => {
  const baseline = read<ReleasedContract>(baselineFile);
  assert.equal(baseline.release, packageVersion(),
    'the version was raised: run `node --conditions=source scripts/contract-baseline.ts` in the release commit');
  const registered = read<Record<string, string>>(breaksFile);
  const found = contractBreaks(baseline, await currentContract());
  assert.deepEqual(found.filter((one) => !registered[one]?.trim()), [],
    `these break what ${baseline.release} offered: keep them working, or register each with its reason in tests/fixtures/contract-breaks.json`);
  assert.deepEqual(Object.keys(registered).filter((one) => !found.includes(one)), [], 'registered breaks that are none');
  t.diagnostic(`${Object.keys(baseline.ops).length} operations held to ${baseline.release}: how they are called and their inputs, not their results`);
});

test('the contract comparison reports what stops working and lets additions through', () => {
  const text = { type: 'string' } as const;
  const was = object({ id: text, mode: { type: 'string', enum: ['a', 'b'] }, count: { type: 'integer', maximum: 9 }, list: array(object({ to: text })) }, ['id']);
  const now = (change: object, required = ['id']) => ({ ...was, required, properties: { ...was.properties, ...change } });
  assert.deepEqual(inputBreaks(was, now({
    more: text, mode: { type: 'string', enum: ['a', 'b', 'c'], description: 'other words' }, count: { type: ['number', 'null'], maximum: 10 }, id: { type: ['string', 'null'] },
  }, [])), []);
  assert.deepEqual(inputBreaks(was, object({ id: text, mode: was.properties.mode, count: was.properties.count })), ['list removed']);
  assert.deepEqual(inputBreaks(was, now({ more: text }, ['id', 'more', 'mode'])), ['more now required', 'mode now required']);
  assert.deepEqual(inputBreaks(was, now({ mode: { type: 'string', enum: ['a'] } })), ['mode values narrowed']);
  assert.deepEqual(inputBreaks(was, now({ id: { type: 'integer' }, count: { type: 'integer', maximum: 5 } })), ['id type narrowed', 'count maximum lowered']);
  assert.deepEqual(inputBreaks(was, now({ id: { ...text, minLength: 1 }, list: array(object({ to: { ...text, pattern: '^x' } })) })),
    ['id minLength raised', 'list[].to pattern changed']);
  assert.deepEqual(inputBreaks(was, now({ list: array(object({})) })), ['list[].to removed']);
  assert.deepEqual(inputBreaks({ ...text, member: true }, text), ['input member changed'], 'a handle is no longer taken');
  assert.deepEqual(inputBreaks({ type: 'object' }, { type: 'object', additionalProperties: false }), ['input other fields narrowed']);
  assert.deepEqual(inputBreaks(was, { ...was, anyOf: [{ required: ['mode'] }] }), ['input alternatives narrowed']);

  const contract: Contract = {
    exports: { sdk: ['make', 'type Made'] }, members: { Ctx: ['on'], 'service cards': ['pending'] },
    ops: { 'cards.list': { http: ['GET', '/api/cards'], input: object({}) }, 'cards.drop': { input: object({}) } },
  };
  assert.deepEqual(contractBreaks(contract, {
    exports: { sdk: ['Made', 'extra', 'make'] }, members: { Ctx: ['get', 'on'], 'service cards': ['pending'] }, ops: { ...contract.ops, 'cards.more': { input: object({}) } },
  }), []);
  assert.deepEqual(contractBreaks(contract, { exports: { sdk: ['type make'] }, members: { Ctx: [] }, ops: { 'cards.list': { http: ['POST', '/api/cards'], input: object({}) } } }), [
    'sdk: make removed', 'sdk: type Made removed', 'Ctx: on removed', 'service cards removed', 'cards.list: http changed', 'cards.drop removed',
  ]);
});
