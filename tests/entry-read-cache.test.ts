import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { object } from '../src/core/ops.ts';
import type { Op } from '../src/core/entry.ts';
import { createReadCache } from '../src/core/read-cache.ts';
import { testHost } from './helpers.ts';

function clock(t: TestContext, start = 1_800_000_000_000) {
  let now = start;
  t.mock.method(Date, 'now', () => now);
  return {
    get now() { return now; },
    set(value: number) { now = value; },
    advance(ms: number) { now += ms; },
  };
}

interface Probe {
  calls: number;
  values: Map<string, number>;
  gates: Map<string, PromiseWithResolvers<unknown>[]>;
  failures: Map<string, unknown>;
  before?: (id: string, serial: number) => void;
}

function probeOp(probe: Probe, cache: NonNullable<Op['cache']> | false = false): Op {
  return {
    name: 'cachetest.read',
    about: 'read cache fixture',
    input: object({ id: { type: 'string' } }, ['id']),
    http: ['GET', '/api/cachetest/:id'],
    agent: true,
    ...(cache ? { cache } : {}),
    async run({ id }: { id: string }) {
      probe.calls++;
      const serial = probe.calls;
      probe.before?.(id, serial);
      const failure = probe.failures.get(id);
      if (failure) throw failure;
      const gate = probe.gates.get(id)?.shift();
      if (gate) await gate.promise;
      const value = probe.values.get(id) ?? 1;
      return { id, value, serial, nested: { value } };
    },
  } as Op;
}

function createProbe(): Probe {
  return { calls: 0, values: new Map(), gates: new Map(), failures: new Map() };
}

function gate(probe: Probe, id: string) {
  const made = Promise.withResolvers<unknown>();
  const list = probe.gates.get(id) ?? [];
  list.push(made);
  probe.gates.set(id, list);
  return made;
}

async function settle() {
  await new Promise((resolve) => setImmediate(resolve));
}

test('cached operations validate declarations before registration and expose a reserved fresh input', async () => {
  const h = await testHost();
  try {
    const entry = h.host.runtime.get('entry');
    const base = probeOp(createProbe(), { ttlMs: 1000, key: ({ id }: any) => id });
    assert.throws(() => entry.op({ ...base, http: ['POST', '/api/cachetest-post'] }), /must use GET/);
    assert.equal(entry.ops().ops.some((op) => op.name === 'cachetest.read'), false);
    assert.throws(() => entry.op({
      ...base,
      input: object({ fresh: { type: 'boolean' } }),
    }), /cannot declare fresh/);
    assert.throws(() => entry.op({ ...base, cache: { ttlMs: 0, key: () => 'x' } }), /ttlMs/);
    assert.throws(() => entry.op({ ...base, cache: { ttlMs: 1, staleWhileRevalidate: -1, key: () => 'x' } }), /staleWhileRevalidate/);
    assert.equal(entry.ops().ops.some((op) => op.name === 'cachetest.read'), false, 'failed validation must not mutate the registry');

    const input = object({ id: { type: 'string' } }, ['id']);
    const undo = entry.op({ ...base, input });
    const declared = entry.ops().ops.find((op) => op.name === 'cachetest.read')!;
    assert.equal(declared.input.properties!.fresh.type, 'boolean');
    assert.equal(Object.hasOwn(input.properties, 'fresh'), false, 'the original schema object is not mutated');
    assert.deepEqual(declared.input.required, ['id']);
    assert.equal(declared.input.additionalProperties, false);
    undo();
  } finally {
    await h.close();
  }
});

test('hits live for the TTL from successful completion, cold callers join, and keys stay isolated', async (t) => {
  const time = clock(t);
  const h = await testHost();
  try {
    const entry = h.host.runtime.get('entry');
    const probe = createProbe();
    const undo = entry.op(probeOp(probe, { ttlMs: 1000, key: ({ id }: any) => id }));
    t.after(undo);

    const firstGate = gate(probe, 'a');
    const first = entry.invoke('cachetest.read', { id: 'a' });
    time.advance(1500);
    firstGate.resolve(undefined);
    const initial = await first as any;
    assert.equal(initial.value, 1);
    assert.equal(probe.calls, 1);

    time.advance(999);
    assert.deepEqual(await entry.invoke('cachetest.read', { id: 'a' }), initial);
    assert.equal(probe.calls, 1, 'TTL runs from completion, not from the first request');

    time.set(1_800_000_000_000 + 2500);
    const cold = gate(probe, 'b');
    const one = entry.invoke('cachetest.read', { id: 'b' });
    const two = entry.invoke('cachetest.read', { id: 'b' });
    const other = entry.invoke('cachetest.read', { id: 'c' });
    assert.equal(probe.calls, 3, 'a cold key starts once and a different key is isolated');
    cold.resolve(undefined);
    const [a, b] = await Promise.all([one, two]) as any[];
    assert.deepEqual(a, b);
    assert.notStrictEqual(a, b);
    probe.gates.get('c')?.shift()?.resolve(undefined);
    await other;
  } finally {
    await h.close();
  }
});

test('operations without a cache declaration do not share reads', async (t) => {
  clock(t);
  const h = await testHost();
  try {
    const entry = h.host.runtime.get('entry');
    const probe = createProbe();
    const undo = entry.op(probeOp(probe, false));
    t.after(undo);
    assert.notEqual(await entry.invoke('cachetest.read', { id: 'a' }), await entry.invoke('cachetest.read', { id: 'a' }));
    assert.equal(probe.calls, 2);
  } finally {
    await h.close();
  }
});

test('forced refresh coalesces, waits and backfills through invoke and HTTP', async (t) => {
  const time = clock(t);
  const h = await testHost();
  try {
    const entry = h.host.runtime.get('entry');
    const probe = createProbe();
    const undo = entry.op(probeOp(probe, { ttlMs: 1000, key: ({ id }: any) => id }));
    t.after(undo);
    assert.equal((await entry.invoke('cachetest.read', { id: 'a' }) as any).value, 1);
    probe.values.set('a', 2);
    const refreshing = gate(probe, 'a');
    const direct = entry.invoke('cachetest.read', { id: 'a', fresh: true } as any);
    const joined = entry.invoke('cachetest.read', { id: 'a', fresh: true } as any);
    await settle();
    assert.equal(probe.calls, 2, 'a second forced read joins the refresh instead of starting another');
    refreshing.resolve(undefined);
    const [directResult, joinedResult] = await Promise.all([direct, joined]) as any[];
    assert.equal(directResult.value, 2);
    assert.equal(joinedResult.value, 2);
    time.advance(10);
    assert.equal((await entry.invoke('cachetest.read', { id: 'a' }) as any).value, 2);
    assert.equal(probe.calls, 2, 'the forced result backfills the ordinary cache');

    probe.values.set('a', 3);
    const response = await fetch(`${h.host.url}/api/cachetest/a?fresh=true`);
    assert.equal(response.status, 200);
    assert.equal((await response.json() as any).value, 3);
    assert.equal((await entry.invoke('cachetest.read', { id: 'a' }) as any).value, 3);
    assert.equal(probe.calls, 3, 'an HTTP forced refresh also backfills the cache');
  } finally {
    await h.close();
  }
});

test('stale content is bounded by SWR, refreshes once in the background, and beyond the window a read waits', async (t) => {
  const time = clock(t);
  const h = await testHost();
  try {
    const entry = h.host.runtime.get('entry');
    const probe = createProbe();
    const undo = entry.op(probeOp(probe, { ttlMs: 1000, staleWhileRevalidate: 1000, key: ({ id }: any) => id }));
    t.after(undo);

    assert.equal((await entry.invoke('cachetest.read', { id: 'a' }) as any).value, 1);
    time.advance(1001);
    probe.values.set('a', 2);
    const refreshing = gate(probe, 'a');
    assert.equal((await entry.invoke('cachetest.read', { id: 'a' }) as any).value, 1, 'stale within SWR returns immediately');
    assert.equal(probe.calls, 2);
    assert.equal((await entry.invoke('cachetest.read', { id: 'a' }) as any).value, 1);
    assert.equal(probe.calls, 2, 'only one background refresh runs');
    refreshing.resolve(undefined);
    await settle();
    assert.equal((await entry.invoke('cachetest.read', { id: 'a' }) as any).value, 2);

    time.advance(2001);
    probe.values.set('a', 3);
    const slow = gate(probe, 'a');
    let finished = false;
    const waiting = entry.invoke('cachetest.read', { id: 'a' }).then((value) => { finished = true; return value; });
    await settle();
    assert.equal(finished, false, 'a snapshot beyond TTL+SWR cannot be served');
    slow.resolve(undefined);
    assert.equal((await waiting as any).value, 3);
  } finally {
    await h.close();
  }
});

test('failed reads cache nothing and are retried', async (t) => {
  clock(t);
  const h = await testHost();
  try {
    const entry = h.host.runtime.get('entry');
    const probe = createProbe();
    const undo = entry.op(probeOp(probe, { ttlMs: 1000, key: ({ id }: any) => id }));
    t.after(undo);
    probe.failures.set('a', new Error('temporary'));
    await assert.rejects(entry.invoke('cachetest.read', { id: 'a' }), /temporary/);
    probe.failures.delete('a');
    assert.equal((await entry.invoke('cachetest.read', { id: 'a' }) as any).value, 1);
    assert.equal(probe.calls, 2, 'the rejection itself was not cached');
  } finally {
    await h.close();
  }
});

test('invalidation during flight prevents resurrection and cannot delete a replacement flight', async (t) => {
  clock(t);
  const h = await testHost();
  try {
    const entry = h.host.runtime.get('entry');
    const probe = createProbe();
    const undo = entry.op(probeOp(probe, {
      ttlMs: 1000,
      invalidateOn: ['key.changed'],
      key: ({ id }: any) => id,
    }));
    t.after(undo);

    const oldGate = gate(probe, 'a');
    probe.values.set('a', 1);
    const old = entry.invoke('cachetest.read', { id: 'a' });
    await settle();
    h.host.runtime.emit('key.changed', { id: 'anything' });
    probe.values.set('a', 2);
    const replacementGate = gate(probe, 'a');
    const replacement = entry.invoke('cachetest.read', { id: 'a' });
    const joined = entry.invoke('cachetest.read', { id: 'a' });
    await settle();
    assert.equal(probe.calls, 2, 'a post-invalidation read starts a new run rather than joining the detached one');

    oldGate.resolve(undefined);
    assert.equal((await old as any).serial, 1);
    await settle();
    assert.equal(probe.calls, 2, 'obsolete completion did not delete the replacement flight');
    replacementGate.resolve(undefined);
    const [replacementResult, joinedResult] = await Promise.all([replacement, joined]) as any[];
    assert.equal(replacementResult.serial, 2);
    assert.equal(joinedResult.serial, 2, 'a read arriving during the replacement joins that replacement');
    assert.equal((await entry.invoke('cachetest.read', { id: 'a' }) as any).serial, 2, 'obsolete completion did not resurrect its older value');
  } finally {
    await h.close();
  }
});

test('invalidation emitted synchronously by the first run detaches it before completion', async (t) => {
  clock(t);
  const h = await testHost();
  try {
    const entry = h.host.runtime.get('entry');
    const probe = createProbe();
    const undo = entry.op(probeOp(probe, {
      ttlMs: 1000,
      invalidateOn: ['key.changed'],
      key: ({ id }: any) => id,
    }));
    t.after(undo);

    const firstGate = gate(probe, 'a');
    const secondGate = gate(probe, 'a');
    probe.before = (_id, serial) => {
      if (serial === 1) h.host.runtime.emit('key.changed', { id: 'anything' });
    };
    const first = entry.invoke('cachetest.read', { id: 'a' });
    const second = entry.invoke('cachetest.read', { id: 'a' });
    const joined = entry.invoke('cachetest.read', { id: 'a' });
    await settle();
    assert.equal(probe.calls, 2, 'the synchronous invalidation detached the first flight before a second read');

    secondGate.resolve(undefined);
    const [secondResult, joinedResult] = await Promise.all([second, joined]) as any[];
    assert.equal(secondResult.serial, 2);
    assert.equal(joinedResult.serial, 2);
    firstGate.resolve(undefined);
    assert.equal((await first as any).serial, 1);
    await settle();
    assert.equal((await entry.invoke('cachetest.read', { id: 'a' }) as any).serial, 2, 'the older last completion did not replace the second');
    assert.equal(probe.calls, 2);
  } finally {
    await h.close();
  }
});

test('operation normalization preserves an explicit forced refresh', async (t) => {
  clock(t);
  const h = await testHost();
  try {
    const entry = h.host.runtime.get('entry');
    const probe = createProbe();
    const undo = entry.op({
      ...probeOp(probe, { ttlMs: 60_000, key: ({ id }: any) => id }),
      normalize: ({ id }: any) => ({ id }),
    });
    t.after(undo);
    assert.equal((await entry.invoke('cachetest.read', { id: 'a' }) as any).serial, 1);
    assert.equal((await entry.invoke('cachetest.read', { id: 'a', fresh: true } as any) as any).serial, 2);
    assert.equal((await entry.invoke('cachetest.read', { id: 'a' }) as any).serial, 2, 'the forced result warms the normalized cache key');
    assert.equal(probe.calls, 2);
  } finally {
    await h.close();
  }
});

test('unregistering an operation discards its cache before re-registration', async (t) => {
  clock(t);
  const h = await testHost();
  try {
    const entry = h.host.runtime.get('entry');
    const probe = createProbe();
    const declaration = probeOp(probe, { ttlMs: 60_000, key: ({ id }: any) => id });
    let undo = entry.op(declaration);
    assert.equal((await entry.invoke('cachetest.read', { id: 'a' }) as any).serial, 1);
    undo();
    probe.values.set('a', 2);
    undo = entry.op(declaration);
    t.after(undo);
    assert.equal((await entry.invoke('cachetest.read', { id: 'a' }) as any).serial, 2, 'the replacement registration starts empty');
  } finally {
    await h.close();
  }
});

test('access and argument validation still run when a cache key is warm', async (t) => {
  clock(t);
  const h = await testHost();
  try {
    const entry = h.host.runtime.get('entry');
    const probe = createProbe();
    const undo = entry.op({
      ...probeOp(probe, { ttlMs: 60_000, key: ({ id }: any) => id }),
      agent: undefined,
    });
    t.after(undo);
    assert.equal((await entry.invoke('cachetest.read', { id: 'a' }) as any).value, 1);
    const member = h.members.save({ name: 'Cache member', adapter: 'echo' });
    const topic = h.topics.create({ title: 'Cache access' });
    await assert.rejects(
      entry.invoke('cachetest.read', { id: 'a' }, { member, topicId: topic.id }),
      /不给成员/,
    );
    await assert.rejects(entry.invoke('cachetest.read', {}), /缺少 id/);
    assert.equal(probe.calls, 1, 'neither access nor validation reached the producer');
  } finally {
    await h.close();
  }
});

test('every caller receives an isolated structured snapshot', async (t) => {
  clock(t);
  const h = await testHost();
  try {
    const entry = h.host.runtime.get('entry');
    const probe = createProbe();
    const undo = entry.op(probeOp(probe, { ttlMs: 60_000, key: ({ id }: any) => id }));
    t.after(undo);
    const first = await entry.invoke('cachetest.read', { id: 'a' }) as any;
    first.nested.value = 99;
    const second = await entry.invoke('cachetest.read', { id: 'a' }) as any;
    assert.equal(second.nested.value, 1, 'mutating one result does not mutate the cached snapshot');
    second.nested.value = 98;
    const third = await entry.invoke('cachetest.read', { id: 'a' }) as any;
    assert.equal(third.nested.value, 1);
    assert.equal(probe.calls, 1);
  } finally {
    await h.close();
  }
});

test('undefined and false are cached values rather than cache misses', async (t) => {
  clock(t);
  const h = await testHost();
  try {
    const entry = h.host.runtime.get('entry');
    let calls = 0;
    const undo = entry.op({
      name: 'cachetest.empty', about: 'empty values fixture', input: object({ kind: { type: 'string' } }, ['kind']),
      http: ['GET', '/api/cachetest-empty/:kind'], agent: true,
      cache: { ttlMs: 60_000, key: ({ kind }: any) => kind },
      run: ({ kind }: any) => { calls++; return kind === 'false' ? false : undefined; },
    } as Op);
    t.after(undo);
    assert.equal(await entry.invoke('cachetest.empty', { kind: 'undefined' }), undefined);
    assert.equal(await entry.invoke('cachetest.empty', { kind: 'undefined' }), undefined);
    assert.equal(await entry.invoke('cachetest.empty', { kind: 'false' }), false);
    assert.equal(await entry.invoke('cachetest.empty', { kind: 'false' }), false);
    assert.equal(calls, 2);
  } finally {
    await h.close();
  }
});

test('ReadCache.refresh supersedes an in-flight read while keeping the previous snapshot and ignoring stale completions', async (t) => {
  clock(t);
  const settled: string[] = [];
  const cache = createReadCache({ ttlMs: 60_000, staleWhileRevalidate: Infinity, onSettled: (key) => settled.push(key) });

  assert.deepEqual(await cache.read('k', false, async () => ({ v: 1 })), { v: 1 });
  assert.deepEqual(cache.peek('k').value, { v: 1 });
  settled.length = 0;

  // Start an in-flight refresh (old) then supersede it with a newer refresh (fresh).
  const oldGate = Promise.withResolvers<{ v: number }>();
  const freshGate = Promise.withResolvers<{ v: number }>();
  const oldRead = cache.refresh('k', () => oldGate.promise);
  const freshRead = cache.refresh('k', () => freshGate.promise);
  assert.deepEqual(cache.peek('k').value, { v: 1 }, 'previous snapshot stays intact while refresh is in flight');
  assert.equal(cache.peek('k').refreshing, true);

  // Case A: superseded old flight resolves BEFORE the newer flight finishes.
  oldGate.resolve({ v: 0 });
  assert.deepEqual(await oldRead, { v: 0 });
  await settle();
  assert.deepEqual(cache.peek('k').value, { v: 1 }, 'superseded completion must not overwrite snapshot');
  assert.equal(cache.peek('k').refreshing, true, 'superseded completion must not clear newer flight');
  assert.deepEqual(settled, [], 'superseded completion must not trigger onSettled');

  freshGate.resolve({ v: 2 });
  assert.deepEqual(await freshRead, { v: 2 });
  assert.deepEqual(cache.peek('k').value, { v: 2 });
  assert.equal(cache.peek('k').refreshing, false);
  assert.deepEqual(settled, ['k']);

  // Case B: superseded old flight resolves AFTER the newer flight has already settled.
  const slowOld = Promise.withResolvers<{ v: number }>();
  const fastNew = Promise.withResolvers<{ v: number }>();
  const slowPromise = cache.refresh('k', () => slowOld.promise);
  const fastPromise = cache.refresh('k', () => fastNew.promise);
  fastNew.resolve({ v: 3 });
  assert.deepEqual(await fastPromise, { v: 3 });
  slowOld.resolve({ v: -1 });
  assert.deepEqual(await slowPromise, { v: -1 });
  await settle();
  assert.deepEqual(cache.peek('k').value, { v: 3 }, 'late superseded completion must not overwrite newer snapshot');

  // Case C: a failing refresh leaves the previous snapshot untouched.
  await assert.rejects(cache.refresh('k', async () => { throw new Error('boom'); }), /boom/);
  assert.deepEqual(cache.peek('k').value, { v: 3 });
  assert.equal(cache.peek('k').refreshing, false);
});
