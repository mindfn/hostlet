import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  check, conditionSchema, describeCondition, evaluateCondition,
  parseConditionPath, readCondition, readConditionPath,
  type Condition,
} from 'hostlet/sdk';

test('parseConditionPath and readConditionPath support nested dots, bracket indices, and .length safely', () => {
  assert.deepEqual(parseConditionPath('json.a.b.c.length'), ['json', 'a', 'b', 'c', 'length']);
  assert.deepEqual(parseConditionPath('json.items[0].status'), ['json', 'items', 0, 'status']);
  assert.deepEqual(parseConditionPath('matrix[0][1]'), ['matrix', 0, 1]);
  assert.deepEqual(parseConditionPath('[0].id'), [0, 'id']);
  assert.deepEqual(parseConditionPath('  json.items.0.name  '), ['json', 'items', '0', 'name']);

  for (const bad of [
    '',
    '   ',
    '.a',
    'a.',
    'a..b',
    'a.[0]',
    'a[]',
    'a[-1]',
    'a[foo]',
    'a[0',
    'a0]',
    'a[0]b',
    '__proto__.polluted',
    'json.__proto__',
    'json.constructor',
    'json.prototype.x',
    'a'.repeat(201),
  ]) {
    assert.throws(() => parseConditionPath(bad), `refused path: ${JSON.stringify(bad)}`);
  }

  const sample = {
    json: {
      a: { b: { c: [10, 20, 30] } },
      items: [
        { id: 'd1', status: 'open', tags: ['urgent', 'review'] },
        { id: 'd2', status: 'closed', tags: [] },
      ],
      title: 'hello',
      errors: { auth: 'expired', net: 'timeout' },
      explicitLength: { length: 42, extra: true },
      matrix: [['x', 'y']],
    },
  };

  assert.equal(readConditionPath(sample, 'json.a.b.c.length'), 3);
  assert.equal(readConditionPath(sample, 'json.items[0].status'), 'open');
  assert.equal(readConditionPath(sample, 'json.items.1.status'), 'closed');
  assert.equal(readConditionPath(sample, 'json.items[0].tags[1]'), 'review');
  assert.equal(readConditionPath(sample, 'json.matrix[0][1]'), 'y');
  assert.equal(readConditionPath(sample, 'json.title.length'), 5);
  assert.equal(readConditionPath(sample, 'json.errors.length'), 2, 'plain object .length returns own key count');
  assert.equal(readConditionPath(sample, 'json.explicitLength.length'), 42, 'own length property takes precedence');
  assert.equal(readConditionPath(sample, 'json.items[9].status'), undefined);
  assert.equal(readConditionPath(sample, 'json.title[0]'), undefined, 'bracket index only indexes arrays');
  assert.equal(readConditionPath(sample, 'toString'), undefined, 'prototype properties are never exposed');
  assert.equal(readConditionPath([{ id: 'root-0' }], '[0].id'), 'root-0');
});

test('readCondition validates leaf, all/any/not nesting, unknown keys, depth, and node limits', () => {
  assert.deepEqual(readCondition({ path: ' json.a.b.c.length ', gt: 0 }), {
    path: 'json.a.b.c.length',
    gt: 0,
  });
  const nested: Condition = readCondition({
    any: [
      { path: 'isError', equals: true },
      {
        all: [
          { path: 'json.items[0].status', equals: 'open' },
          { not: { path: 'json.muted', equals: true } },
        ],
      },
    ],
  });
  assert.equal(
    describeCondition(nested),
    'isError === true 或 (json.items[0].status === "open" 且 非 (json.muted === true))',
  );

  // Acyclic schema serializes cleanly and validates top-level structure.
  assert.ok(JSON.stringify(conditionSchema).length > 0);
  assert.equal(check(conditionSchema, nested), undefined);
  assert.notEqual(check(conditionSchema, { path: 'a', bogus: 1 }), undefined);

  for (const bad of [
    {},
    { path: '' },
    { path: 'json.items[-1]' },
    { path: '__proto__' },
    { gt: Number.NaN },
    { lte: Number.POSITIVE_INFINITY },
    { exists: 'yes' },
    { matches: '[bad' },
    { matches: 'a'.repeat(257) },
    { matches: '(a+)+' },
    { matches: '([a-z]+)*' },
    { matches: '(a{1,5}){2,}' },
    { all: [] },
    { any: [] },
    { all: [{ path: 'a' }], any: [{ path: 'b' }] },
    { all: [{ path: 'a' }], not: { path: 'b' } },
    { not: { path: 'a' }, path: 'b' },
    { all: [{ path: 'a', extraKey: true }] },
    { not: { not: { not: { not: { path: 'a' } } } } }, // depth 4 > MAX_DEPTH (3)
    { all: Array.from({ length: 17 }, (_, i) => ({ path: `k${i}` })) }, // > MAX_GROUP_CLAUSES
  ]) {
    assert.throws(() => readCondition(bad), `refused condition: ${JSON.stringify(bad)}`);
  }

  // Exceeding MAX_NODES (32) across nested groups is also refused.
  const tooManyNodes = {
    any: [
      { all: Array.from({ length: 16 }, (_, i) => ({ path: `a${i}` })) },
      { all: Array.from({ length: 16 }, (_, i) => ({ path: `b${i}` })) },
    ],
  };
  assert.throws(() => readCondition(tooManyNodes), /总数不能超过/);
});

test('evaluateCondition handles exists, truthy, comparisons, contains, matches, and all/any/not logic', () => {
  const payload = {
    ok: true,
    isError: false,
    text: 'Found 2 unread comments on PR-42',
    json: {
      unreadCount: 2,
      zero: 0,
      emptyStr: '   ',
      emptyArr: [],
      emptyObj: {},
      muted: false,
      nil: null,
      items: [
        { id: 1, status: 'open', labels: ['bug', 'p1'] },
        { id: 2, status: 'done', labels: ['docs'] },
      ],
      errors: { rateLimit: true },
    },
  };

  assert.equal(evaluateCondition(payload, { path: 'json.zero', exists: true }), true);
  assert.equal(evaluateCondition(payload, { path: 'json.missing', exists: true }), false);
  assert.equal(evaluateCondition(payload, { path: 'json.missing', exists: false }), true);
  assert.equal(evaluateCondition(payload, { path: 'json.zero' }), false);
  assert.equal(evaluateCondition(payload, { path: 'json.emptyStr' }), false);
  assert.equal(evaluateCondition(payload, { path: 'json.emptyArr' }), false);
  assert.equal(evaluateCondition(payload, { path: 'json.emptyObj' }), false);
  assert.equal(evaluateCondition(payload, { path: 'json.errors.length', gt: 0 }), true);
  assert.equal(evaluateCondition(payload, { path: 'json.items.length', gte: 2, lt: 5 }), true);
  assert.equal(evaluateCondition(payload, { path: 'json.items[0].status', equals: 'open' }), true);
  assert.equal(evaluateCondition(payload, { path: 'json.items[0].labels', contains: 'p1' }), true);
  assert.equal(evaluateCondition(payload, { path: 'json.items[0].labels', contains: 'p0' }), false);
  assert.equal(evaluateCondition(payload, { path: 'text', contains: 'PR-42' }), true);
  assert.equal(evaluateCondition(payload, { path: 'text', matches: 'PR-\\d+' }), true);
  assert.equal(evaluateCondition({ text: 'errwarnerr' }, { path: 'text', matches: '^(?:err|warn)+$' }), true);
  assert.equal(evaluateCondition({ text: `${'a'.repeat(4096)}NEEDLE` }, { path: 'text', matches: 'NEEDLE' }), false, 'matches only inspects the bounded prefix');
  assert.equal(evaluateCondition({ text: `${'a'.repeat(4000)}NEEDLE` }, { path: 'text', matches: 'NEEDLE' }), true);
  assert.equal(evaluateCondition(payload, { path: 'json.nil', equals: null }), true);
  assert.equal(evaluateCondition(payload, { path: 'json.muted', notEquals: true }), true);
  assert.equal(evaluateCondition(payload, { not: { path: 'isError', equals: true } }), true);
  assert.equal(evaluateCondition(payload, { not: { path: 'ok', equals: true } }), false);
  assert.equal(evaluateCondition(payload, {
    all: [
      { path: 'json.items.length', gt: 0 },
      { path: 'json.items[0].status', equals: 'open' },
      { not: { path: 'json.muted', equals: true } },
    ],
  }), true);
  assert.equal(evaluateCondition(payload, {
    all: [
      { path: 'json.items.length', gt: 0 },
      { not: { path: 'json.items[0].status', equals: 'open' } },
    ],
  }), false);
});
