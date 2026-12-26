import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ArgsError, HttpError } from '../src/core/entry.ts';
import { object } from '../src/core/ops.ts';
import type { Op } from 'hostlet/sdk';
import type { Card } from '../src/sdk/contracts.ts';
import type { Ctx, Plugin } from '../src/runtime/runtime.ts';
import { runSessionMcp, testDirectory, testHost, until } from './helpers.ts';

async function mcpCaller(t: Awaited<ReturnType<typeof testHost>>, topicId: string, member: ReturnType<Awaited<ReturnType<typeof testHost>>['members']['save']>) {
  const { url, headers } = (await runSessionMcp(t.host.runtime, { topicId, member })).find((one) => one.name === 'hostlet')!;
  return async (name: string, args: object) => {
    const res = await fetch(url!, {
      method: 'POST', headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    });
    const body = (await res.json()) as { result: { content: { text: string }[]; isError?: boolean } };
    return { text: body.result.content[0]!.text, isError: !!body.result.isError };
  };
}

test('Op.resolve runs once on fresh request, preserves original asked, and is skipped on co-sign, replay, fill submission and sync prepare', async (ctx) => {
  let reviewResolveCalls = 0;
  let reviewRunArgs: unknown;
  let fillResolveCalls = 0;
  let fillResolveInputs: string[] = [];
  let fillRunArgs: unknown;
  let directResolveCalls = 0;
  let directRunArgs: unknown;

  const demo: Plugin = {
    name: 'demo-resolve',
    start(pctx) {
      const entry = pctx.get('entry');
      pctx.effect(entry.group('demo', 'demo'));
      pctx.effect(entry.op({
        name: 'demo.review',
        about: 'resolve a short ref before co-signed approval',
        http: ['POST', '/api/demo/review'],
        agent: 'approve',
        input: object({
          ref: { type: 'string' },
          reviewer: { type: 'string', member: true },
        }, ['ref', 'reviewer']),
        async resolve(args) {
          reviewResolveCalls++;
          await Promise.resolve();
          // Deliberately mutate in-place to prove original `asked` is isolated.
          (args as { ref: string }).ref = args.ref === 'HEAD' ? 'a'.repeat(40) : args.ref;
          return args;
        },
        normalize(args) {
          if (!/^[0-9a-f]{40}$/.test(args.ref)) throw new ArgsError('须为完整提交号');
          return args;
        },
        subjects: () => [],
        signers: ({ reviewer }) => [reviewer],
        sign: { members: 1, onReject: 'reject', ownerInbox: false },
        grant: ({ ref }) => ({ key: `ref:${ref}`, label: ref, once: true }),
        approval: ({ ref }, asked) => ({
          title: '复核提交',
          target: `canonical=${ref} asked=${(asked as { ref: string }).ref}`,
        }),
        run(args) {
          reviewRunArgs = args;
          return { ok: true, ref: args.ref };
        },
      }));
      pctx.effect(entry.op({
        name: 'demo.secret',
        about: 'resolve target with owner-filled secret',
        http: ['POST', '/api/demo/secret'],
        agent: 'approve',
        input: object({
          target: { type: 'string' },
          token: { type: 'string', secret: true },
        }, ['target', 'token']),
        async resolve(args, _caller, inputs) {
          fillResolveCalls++;
          fillResolveInputs = (inputs ?? []).map((one) => one.path);
          await Promise.resolve();
          return { ...args, target: `resolved:${args.target}` };
        },
        run(args) {
          fillRunArgs = args;
          return { ok: true };
        },
      }));
      pctx.effect(entry.op({
        name: 'demo.direct',
        about: 'direct owner or member op with resolve',
        http: ['POST', '/api/demo/direct'],
        agent: true,
        input: object({ name: { type: 'string' } }, ['name']),
        async resolve(args) {
          directResolveCalls++;
          await Promise.resolve();
          return { name: args.name.toUpperCase() };
        },
        run(args) {
          directRunArgs = args;
          return args;
        },
      }));
    },
  };

  const t = await testHost(testDirectory('hostlet-resolve-'), [demo]);
  ctx.after(() => t.close());
  t.a2a.hold(true);
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const cat = t.members.save({ name: 'Cat', handle: 'cat', adapter: 'echo' });
  const topic = t.topics.create({ title: 'Resolve' });
  const cards = t.host.runtime.get('cards');
  const entry = t.host.runtime.get('entry');
  const call = await mcpCaller(t, topic.id, ann);

  // 1. Fresh co-signed approval call runs resolve once and keeps original `asked` on the card.
  const asked = await call('host_invoke', {
    name: 'demo.review',
    args: { ref: 'HEAD', reviewer: '@cat' },
    why: '请复核',
  });
  assert.equal(asked.isError, false, asked.text);
  assert.equal(reviewResolveCalls, 1);

  const reviewMsg = cards.pending({ topicId: topic.id }).at(-1)!;
  const reviewCard = reviewMsg.parts[0] as Card;
  assert.match(reviewCard.items![0]!.fields!.find((f) => f.label === '目标')!.value, new RegExp(`canonical=${'a'.repeat(40)} asked=HEAD`));
  const shownArgs = JSON.parse(reviewCard.items![0]!.code!.text) as { ref: string; reviewer: string };
  assert.deepEqual(shownArgs, { ref: 'HEAD', reviewer: '@cat' }, 'card JSON retains original asked (including @handle and short ref)');

  // 2. Co-signer signs -> runs liveScope (sync prepare) + approval replay (caller.approved): resolve is NOT called again.
  cards.answer(reviewMsg.id, cat.id, { rev: reviewCard.rev, approved: true, text: '通过' });
  await until(() => !!(cards.get(reviewMsg.id)!.parts[0] as Card).outcome, 'co-signed step to run');
  assert.equal((cards.get(reviewMsg.id)!.parts[0] as Card).outcome?.ok, true);
  assert.equal(reviewResolveCalls, 1, 'neither liveScope nor approval replay calls resolve');
  assert.deepEqual(reviewRunArgs, { ref: 'a'.repeat(40), reviewer: cat.id });

  // 3. Approval with owner fill: resolve runs once on initial request, never on acceptInputs or replay.
  const secretAsked = await call('host_invoke', {
    name: 'demo.secret',
    args: { target: 'svc' },
    fill: [{ path: '/token', required: true }],
    why: '配置密钥',
  });
  assert.equal(secretAsked.isError, false, secretAsked.text);
  assert.equal(fillResolveCalls, 1);
  assert.deepEqual(fillResolveInputs, ['/token']);

  const secretMsg = cards.pending({ topicId: topic.id }).at(-1)!;
  const secretCard = secretMsg.parts[0] as Card;
  cards.answer(secretMsg.id, 'owner', {
    rev: secretCard.rev,
    approved: true,
    inputs: { [secretCard.items![0]!.id]: { '/token': 's3cr3t' } },
  });
  await until(() => !!(cards.get(secretMsg.id)!.parts[0] as Card).outcome, 'filled approval to run');
  assert.equal((cards.get(secretMsg.id)!.parts[0] as Card).outcome?.ok, true);
  assert.equal(fillResolveCalls, 1, 'neither acceptInputs nor replay calls resolve');
  assert.deepEqual(fillRunArgs, { target: 'resolved:svc', token: 's3cr3t' });

  // 4. Owner HTTP fresh call also runs resolve once; direct sync entry.prepare never invokes resolve.
  const httpRes = await fetch(`${t.host.url}/api/demo/direct`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: t.host.url },
    body: JSON.stringify({ name: 'alpha' }),
  });
  assert.equal(httpRes.status, 200);
  assert.deepEqual(await httpRes.json(), { name: 'ALPHA' });
  assert.equal(directResolveCalls, 1);
  assert.deepEqual(directRunArgs, { name: 'ALPHA' });

  const synced = entry.prepare('demo.direct', { name: 'beta' }, {});
  assert.deepEqual(synced.args, { name: 'beta' });
  assert.equal(directResolveCalls, 1, 'synchronous entry.prepare does not call resolve');
});

test('Op.resolve re-verifies op identity, topic plugin, member, topic existence, schema, fill and topic boundaries after await', async (ctx) => {
  let pluginCtx!: Ctx;
  let gate = Promise.withResolvers<void>();
  let nextResult: unknown = undefined;
  let normalizeCalls = 0;
  let unregisterHold: (() => void) | undefined;

  const makeHoldOp = (): Op => ({
    name: 'demo.hold',
    about: 'waits on a gate in resolve',
    http: ['POST', '/api/demo/hold'],
    agent: 'approve',
    topic: 'topicId',
    input: object({
      topicId: { type: 'string' },
      note: { type: 'string' },
      secret: { type: 'string', secret: true },
      peer: { type: 'string', member: true },
    }, ['topicId']),
    async resolve(args) {
      await gate.promise;
      return nextResult !== undefined ? nextResult : args;
    },
    normalize(args) {
      normalizeCalls++;
      return args;
    },
    run: (args) => args,
  });

  const makeReachOp = (): Op => ({
    name: 'demo.reach',
    about: 'reach own op with resolve',
    http: ['POST', '/api/demo/reach'],
    agent: true,
    topic: 'topicId',
    reach: 'own',
    input: object({ topicId: { type: 'string' }, alias: { type: 'string' } }, ['topicId']),
    async resolve(args) {
      await Promise.resolve();
      return args.alias ? { topicId: args.alias, alias: args.alias } : args;
    },
    run: (args) => args,
  });

  const demo: Plugin = {
    name: 'demo-guards',
    topicSwitch: true,
    start(pctx) {
      pluginCtx = pctx;
      const entry = pctx.get('entry');
      pctx.effect(entry.group('demo', 'demo'));
      unregisterHold = entry.op(makeHoldOp());
      pctx.effect(() => unregisterHold?.());
      pctx.effect(entry.op(makeReachOp()));
    },
  };

  const t = await testHost(testDirectory('hostlet-resolve-guards-'), [demo]);
  ctx.after(() => t.close());
  t.a2a.hold(true);
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const bob = t.members.save({ name: 'Bob', handle: 'bob', adapter: 'echo' });
  const topicA = t.topics.create({ title: 'A' });
  const topicB = t.topics.create({ title: 'B' });
  const entry = t.host.runtime.get('entry');
  const cards = t.host.runtime.get('cards');
  const call = await mcpCaller(t, topicA.id, ann);

  // 1. `!reach` op: resolve keeps topicId (no duplicate-fill error), or omits topicId (re-filled cleanly).
  gate.resolve();
  nextResult = { topicId: topicA.id, note: 'same-topic' };
  const okKeep = await call('host_invoke', { name: 'demo.hold', args: { note: 'x' }, why: '保留主题' });
  assert.equal(okKeep.isError, false, okKeep.text);

  nextResult = { note: 'omitted-topic' };
  const okOmit = await call('host_invoke', { name: 'demo.hold', args: { note: 'x' }, why: '省略主题' });
  assert.equal(okOmit.isError, false, okOmit.text);

  // 2. `!reach` op: resolve attempting to switch topicId to another topic is rejected.
  nextResult = { topicId: topicB.id, note: 'hijack' };
  await assert.rejects(
    entry.invoke('demo.hold', { note: 'x' }, { member: ann, topicId: topicA.id, why: '跨题篡改' }),
    (error: unknown) => error instanceof ArgsError && /不能改为其他主题/.test(error.message),
  );

  // 3. `reach: 'own'` op: resolve switching topicId outside own topic enforces cross-topic approval.
  await assert.rejects(
    entry.invoke('demo.reach', { alias: topicB.id }, { member: ann, topicId: topicA.id }),
    (error: unknown) => error instanceof HttpError && error.status === 403 && /超出你的直接操作范围/.test(error.message),
  );
  const reachAsked = await call('host_invoke', { name: 'demo.reach', args: { alias: topicB.id }, why: '跨题操作' });
  assert.equal(reachAsked.isError, false, reachAsked.text);
  assert.match(reachAsked.text, /已提请审批/);

  // 4. Schema, secret, fill-overwrite, and deleted member reference rejections.
  nextResult = { topicId: topicA.id, extra: 123 };
  await assert.rejects(
    entry.invoke('demo.hold', {}, { member: ann, topicId: topicA.id, why: '多余字段' }),
    (error: unknown) => error instanceof ArgsError && /没有 extra/.test(error.message),
  );
  nextResult = null;
  await assert.rejects(
    entry.invoke('demo.hold', {}, { member: ann, topicId: topicA.id, why: '非对象' }),
    (error: unknown) => error instanceof ArgsError && /参数 要是对象/.test(error.message),
  );
  nextResult = { topicId: topicA.id, secret: 'leaked' };
  await assert.rejects(
    entry.invoke('demo.hold', {}, { member: ann, topicId: topicA.id, why: '注入密钥' }),
    (error: unknown) => error instanceof ArgsError && /secret 是密钥/.test(error.message),
  );
  nextResult = { topicId: topicA.id, note: 'injected-into-fill' };
  await assert.rejects(
    entry.invoke('demo.hold', {}, { member: ann, topicId: topicA.id, why: '覆盖补填' }, { fill: [{ path: '/note', required: true }] }),
    (error: unknown) => error instanceof ArgsError && /\/note 已经预填/.test(error.message),
  );
  const gone = t.members.save({ name: 'Gone', handle: 'gone', adapter: 'echo' });
  t.members.remove(gone.id);
  nextResult = { topicId: topicA.id, peer: gone.id };
  await assert.rejects(
    entry.invoke('demo.hold', {}, { member: ann, topicId: topicA.id, why: '已删成员' }),
    (error: unknown) => error instanceof ArgsError && /成员已经不在了/.test(error.message),
  );
  nextResult = { topicId: topicA.id, peer: '@no_such_member' };
  await assert.rejects(
    entry.invoke('demo.hold', {}, { member: ann, topicId: topicA.id, why: '未知句柄' }),
    (error: unknown) => error instanceof ArgsError && /没有 @no_such_member 这个 @ 名/.test(error.message),
  );

  // 5. While awaiting resolve: op replaced -> 409, no card created.
  const cardsBefore = cards.pending({ topicId: topicA.id }).length;
  const normalizeBefore = normalizeCalls;
  gate = Promise.withResolvers<void>();
  nextResult = { topicId: topicA.id, note: 'after-replace' };
  const replacedPending = entry.invoke('demo.hold', { note: 'old' }, { member: ann, topicId: topicA.id, why: '替换中' });
  await new Promise((resolve) => setTimeout(resolve, 10));
  unregisterHold!();
  unregisterHold = pluginCtx.get('entry').op(makeHoldOp());
  gate.resolve();
  await assert.rejects(
    replacedPending,
    (error: unknown) => error instanceof HttpError && error.status === 409 && /在准备期间已变更或不可用/.test(error.message),
  );
  assert.equal(normalizeCalls, normalizeBefore);
  assert.equal(cards.pending({ topicId: topicA.id }).length, cardsBefore);

  // 6. While awaiting resolve: op globally removed -> host_invoke keeps 409 error instead of masking as 404.
  gate = Promise.withResolvers<void>();
  nextResult = { topicId: topicA.id, note: 'after-remove' };
  const removedPending = call('host_invoke', { name: 'demo.hold', args: { note: 'old' }, why: '卸载中' });
  await new Promise((resolve) => setTimeout(resolve, 10));
  unregisterHold!();
  unregisterHold = undefined;
  gate.resolve();
  const removedRes = await removedPending;
  assert.equal(removedRes.isError, true);
  assert.match(removedRes.text, /在准备期间已变更或不可用/);

  // Re-register for remaining live-state checks.
  unregisterHold = pluginCtx.get('entry').op(makeHoldOp());

  // 7. While awaiting resolve: plugin disabled in topic -> 403, no card created.
  //    (Attach as external plugin owner check by setting `plugin:demo-guards` off on topicA.)
  //    Note: `extra` plugins passed to testHost have `core: false`, so `op.plugin === 'demo-guards'`.
  gate = Promise.withResolvers<void>();
  nextResult = { topicId: topicA.id, note: 'after-topic-disable' };
  const disabledPluginPending = entry.invoke('demo.hold', { note: 'old' }, { member: ann, topicId: topicA.id, why: '停用插件' });
  await new Promise((resolve) => setTimeout(resolve, 10));
  t.topics.update(topicA.id, { caps: { 'plugin:demo-guards': false } });
  gate.resolve();
  await assert.rejects(
    disabledPluginPending,
    (error: unknown) => error instanceof HttpError && error.status === 403 && /本主题未启用/.test(error.message),
  );
  t.topics.update(topicA.id, { caps: { 'plugin:demo-guards': true } });

  // 8. While awaiting resolve: calling member disabled -> 403, no card created.
  gate = Promise.withResolvers<void>();
  nextResult = { topicId: topicA.id, note: 'after-member-disable' };
  const disabledMemberPending = entry.invoke('demo.hold', { note: 'old' }, { member: bob, topicId: topicA.id, why: '停用成员' });
  await new Promise((resolve) => setTimeout(resolve, 10));
  t.members.save({ ...bob, enabled: false });
  gate.resolve();
  await assert.rejects(
    disabledMemberPending,
    (error: unknown) => error instanceof HttpError && error.status === 403 && /提请的成员已停用或移除/.test(error.message),
  );

  // 9. While awaiting resolve: calling topic deleted -> 404, no card created.
  const tempTopic = t.topics.create({ title: 'Temp' });
  gate = Promise.withResolvers<void>();
  nextResult = { topicId: tempTopic.id, note: 'after-topic-delete' };
  const deletedTopicPending = entry.invoke('demo.hold', { note: 'old' }, { member: ann, topicId: tempTopic.id, why: '删主题' });
  await new Promise((resolve) => setTimeout(resolve, 10));
  t.topics.remove(tempTopic.id);
  gate.resolve();
  await assert.rejects(
    deletedTopicPending,
    (error: unknown) => error instanceof HttpError && error.status === 404 && /这个主题已经不在了/.test(error.message),
  );

  // 10. While awaiting resolve: plugin disabled globally -> 409, no card created.
  gate = Promise.withResolvers<void>();
  nextResult = { topicId: topicA.id, note: 'after-global-disable' };
  const disabledGlobalPending = entry.invoke('demo.hold', { note: 'old' }, { member: ann, topicId: topicA.id, why: '全局停用' });
  await new Promise((resolve) => setTimeout(resolve, 10));
  await t.host.runtime.disable('demo-guards');
  gate.resolve();
  await assert.rejects(
    disabledGlobalPending,
    (error: unknown) => error instanceof HttpError && error.status === 409 && /在准备期间已变更或不可用/.test(error.message),
  );
  assert.equal(cards.pending({ topicId: topicA.id }).length, cardsBefore);
});

test('concurrent identical requests with async Op.resolve emit only one card, keep post-resolve path synchronous, and do not block lightweight HTTP', async (ctx) => {
  const gates: PromiseWithResolvers<void>[] = [];
  const ledger: { card: string; commit: string }[] = [];
  const timeline: string[] = [];

  const demo: Plugin = {
    name: 'demo-concurrent',
    start(pctx) {
      const entry = pctx.get('entry');
      pctx.effect(entry.group('demo', 'demo'));
      pctx.on('approval.requested', (event) => {
        if (event.op !== 'demo.submit') return;
        timeline.push('approval.requested');
        ledger.push({ card: event.card, commit: (event.args as { commit: string }).commit });
      });
      pctx.effect(entry.op({
        name: 'demo.submit',
        about: 'dedup concurrent proposals after resolve',
        http: ['POST', '/api/demo/submit'],
        agent: 'approve',
        input: object({
          commit: { type: 'string' },
          reviewer: { type: 'string', member: true },
        }, ['commit', 'reviewer']),
        async resolve(args) {
          const gate = Promise.withResolvers<void>();
          gates.push(gate);
          await gate.promise;
          return { ...args, commit: args.commit === 'HEAD' ? 'b'.repeat(40) : args.commit };
        },
        normalize(args) {
          timeline.push('normalize');
          return args;
        },
        subjects: () => [],
        signers: ({ reviewer }) => [reviewer],
        sign: { members: 1, onReject: 'reject', ownerInbox: false },
        grant: ({ commit }) => ({ key: `commit:${commit}`, label: commit, once: true }),
        run: () => ({ ok: true }),
      }));
    },
  };

  const t = await testHost(testDirectory('hostlet-resolve-concurrent-'), [demo]);
  ctx.after(() => t.close());
  t.a2a.hold(true);
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const cat = t.members.save({ name: 'Cat', handle: 'cat', adapter: 'echo' });
  const topic = t.topics.create({ title: 'Concurrent' });
  const cards = t.host.runtime.get('cards');
  const entry = t.host.runtime.get('entry');

  const first = entry.say('demo.submit', { commit: 'HEAD', reviewer: '@cat' }, { member: ann, topicId: topic.id, why: '并发一' });
  const second = entry.say('demo.submit', { commit: 'HEAD', reviewer: '@cat' }, { member: ann, topicId: topic.id, why: '并发二' });
  await until(() => gates.length === 2, 'both calls to enter async resolve');

  // Lightweight HTTP finishes while both resolve calls are still pending (no event-loop freeze).
  const light = await fetch(`${t.host.url}/api/topics`, { headers: { origin: t.host.url } });
  assert.equal(light.status, 200);

  // Release both gates together: first creates the card + ledger synchronously before second's normalize runs.
  gates[0]!.resolve();
  gates[1]!.resolve();
  const [receipt1, receipt2] = await Promise.all([first, second]);
  assert.match(String(receipt1), /已提请审批/);
  assert.match(String(receipt2), /同一件事已经有一张待签卡/);
  assert.equal(cards.pending({ topicId: topic.id }).length, 1, 'only one approval card created');
  assert.equal(ledger.length, 1, 'only one ledger entry recorded');
  assert.deepEqual(timeline, ['normalize', 'approval.requested', 'normalize'],
    'first request completed normalize -> cards.send -> approval.requested synchronously before second request resumed');
});

test('multi-option host_invoke({ options }) resolves each step before synchronous prepare/send, rejects signers before resolve, and forbids cache + resolve', async (ctx) => {
  let pluginCtx!: Ctx;
  let step1ResolveCalls = 0;
  let step2ResolveCalls = 0;
  let signerResolveCalls = 0;
  let step1Ran: unknown;
  let step2Gate = Promise.withResolvers<void>();
  let unregisterStep1: (() => void) | undefined;

  const makeStep1 = (): Op => ({
    name: 'demo.step_one',
    about: 'first async-resolved step',
    http: ['POST', '/api/demo/step-one'],
    agent: 'approve',
    input: object({ target: { type: 'string' }, secret: { type: 'string', secret: true } }, ['target']),
    async resolve(args) {
      step1ResolveCalls++;
      await Promise.resolve();
      return { ...args, target: `canon:${args.target}` };
    },
    approval: ({ target }, asked) => ({ title: `步骤一 ${target}`, target: `asked=${(asked as { target: string }).target}` }),
    run(args) {
      step1Ran = args;
      return args;
    },
  });

  const demo: Plugin = {
    name: 'demo-options',
    start(pctx) {
      pluginCtx = pctx;
      const entry = pctx.get('entry');
      pctx.effect(entry.group('demo', 'demo'));
      unregisterStep1 = entry.op(makeStep1());
      pctx.effect(() => unregisterStep1?.());
      pctx.effect(entry.op({
        name: 'demo.step_two',
        about: 'second async-resolved step',
        http: ['POST', '/api/demo/step-two'],
        agent: 'approve',
        input: object({ label: { type: 'string' } }, ['label']),
        async resolve(args) {
          step2ResolveCalls++;
          await step2Gate.promise;
          return { label: `canon:${args.label}` };
        },
        run: (args) => args,
      }));
      pctx.effect(entry.op({
        name: 'demo.signed_opt',
        about: 'op with signers and resolve',
        http: ['POST', '/api/demo/signed-opt'],
        agent: 'approve',
        input: object({ reviewer: { type: 'string', member: true } }, ['reviewer']),
        subjects: () => [],
        signers: ({ reviewer }) => [reviewer],
        sign: { members: 1 },
        async resolve(args) {
          signerResolveCalls++;
          return args;
        },
        run: (args) => args,
      }));
    },
  };

  const t = await testHost(testDirectory('hostlet-resolve-options-'), [demo]);
  ctx.after(() => t.close());
  t.a2a.hold(true);
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const cat = t.members.save({ name: 'Cat', handle: 'cat', adapter: 'echo' });
  const topic = t.topics.create({ title: 'Options' });
  const cards = t.host.runtime.get('cards');
  const entry = t.host.runtime.get('entry');
  const call = await mcpCaller(t, topic.id, ann);

  // 1. cache + resolve and non-function resolve are rejected at registration time.
  assert.throws(() => entry.op({
    name: 'demo.bad_cache',
    about: 'cached with resolve',
    http: ['GET', '/api/demo/bad-cache'],
    cache: { ttlMs: 1000, key: () => 'k' },
    resolve: (args) => args,
    run: () => ({}),
  }), /a cached operation cannot declare resolve: demo\.bad_cache/);
  assert.throws(() => entry.op({
    name: 'demo.bad_resolve',
    about: 'non-function resolve',
    http: ['POST', '/api/demo/bad-resolve'],
    resolve: 'nope' as unknown as Op['resolve'],
    run: () => ({}),
  }), /resolve must be a function: demo\.bad_resolve/);

  // 2. Multi-option proposal with a signers op fails before running any step's resolve.
  const badSigned = await call('host_invoke', {
    title: '含签名人',
    why: '测试拦下',
    options: [
      { label: '前置', steps: [{ name: 'demo.step_one', args: { target: 'skip' } }] },
      { label: '甲', steps: [{ name: 'demo.signed_opt', args: { reviewer: '@cat' } }] },
    ],
  });
  assert.equal(badSigned.isError, true);
  assert.match(badSigned.text, /指定了签名人，请单独提请/);
  assert.equal(step1ResolveCalls, 0);
  assert.equal(signerResolveCalls, 0);

  // 3. Multi-option proposal resolves every step, preserves original asked, and skips resolve on approval replay.
  step2Gate.resolve();
  const offered = await call('host_invoke', {
    title: '选择执行方案',
    why: '两套方案',
    options: [
      { label: '方案一', steps: [{ name: 'demo.step_one', args: { target: 'alpha' }, fill: [{ path: '/secret', required: true }] }] },
      { label: '方案二', steps: [{ name: 'demo.step_two', args: { label: 'beta' } }] },
      { label: '暂不处理', steps: [] },
    ],
  });
  assert.equal(offered.isError, false, offered.text);
  assert.equal(step1ResolveCalls, 1);
  assert.equal(step2ResolveCalls, 1);

  const msg = cards.pending({ topicId: topic.id }).at(-1)!;
  const card = msg.parts[0] as Card;
  const item1 = card.items!.find((one) => one.option === '1')!;
  assert.equal(item1.title, '步骤一 canon:alpha');
  assert.deepEqual(JSON.parse(item1.code!.text), { target: 'alpha' });

  cards.answer(msg.id, 'owner', {
    rev: card.rev,
    approved: true,
    picked: ['1'],
    inputs: { [item1.id]: { '/secret': 'top-secret' } },
  });
  await until(() => !!(cards.get(msg.id)!.parts[0] as Card).outcome, 'picked option to execute');
  assert.equal((cards.get(msg.id)!.parts[0] as Card).outcome?.ok, true);
  assert.equal(step1ResolveCalls, 1, 'replay of multi-option step skips resolve');
  assert.deepEqual(step1Ran, { target: 'canon:alpha', secret: 'top-secret' });

  // 4. If step 1's op is replaced while step 2 is awaiting resolve, the final sync finish() rejects and sends no card.
  const pendingBefore = cards.pending({ topicId: topic.id }).length;
  step2Gate = Promise.withResolvers<void>();
  const raceOffer = call('host_invoke', {
    title: '中途替换',
    why: '测试跨步热重载',
    options: [
      { label: '方案一', steps: [{ name: 'demo.step_one', args: { target: 'gamma' } }] },
      { label: '方案二', steps: [{ name: 'demo.step_two', args: { label: 'delta' } }] },
    ],
  });
  await until(() => step2ResolveCalls === 2, 'second step to enter resolve');
  unregisterStep1!();
  unregisterStep1 = pluginCtx.get('entry').op(makeStep1());
  step2Gate.resolve();
  const raceRes = await raceOffer;
  assert.equal(raceRes.isError, true);
  assert.match(raceRes.text, /在准备期间已变更或不可用/);
  assert.equal(cards.pending({ topicId: topic.id }).length, pendingBefore, 'no card sent when step 1 changed during step 2 resolve');
  assert.ok(cat.id);
});
