import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { setImmediate as turnOfLoop } from 'node:timers/promises';
import type { Adapter, InstanceContext, Member, Message, TurnInput } from '../src/core/types.ts';
import type { Ctx, Events, Plugin } from '../src/runtime/runtime.ts';
import { Phase, type TurnFailureClaim } from '../src/sdk/hooks.ts';
import { onPhase, runSessionMcp, testDirectory, testHost, until, writePluginSettings } from './helpers.ts';

const owner = { kind: 'member', id: 'owner' } as const;
const from = (member: Member) => ({ kind: 'member' as const, id: member.id });

interface Attempt {
  member: string;
  input: TurnInput;
  finish(text?: string, outcome?: 'completed' | 'failed' | 'canceled'): void;
}

async function fixture(home = testDirectory('claim-'), extraPlugins: Plugin[] = []) {
  writePluginSettings(home, 'recovery', { endpoints: [] });
  const attempts: Attempt[] = [];
  let connectorId = '';
  let connectorSender!: { kind: 'member'; id: string };
  let pluginCtx!: Ctx;
  const connectorDeliveries: Message[] = [];
  const adapter: Adapter = {
    title: 'Claim fixture',
    append: true,
    applies: { prompt: 'restart', tools: 'restart', model: 'restart', options: 'restart' },
    open(ctx: InstanceContext) {
      return {
        async start({ sessionId }) { return sessionId ?? `claim-${ctx.member.id}`; },
        send(input) {
          attempts.push({
            member: ctx.member.id,
            input,
            finish(text, outcome = 'completed') {
              if (text) ctx.emit({ type: 'text', turn: input.turnId, delta: text });
              ctx.emit({
                type: 'turn_end',
                turn: input.turnId,
                outcome,
                ...(outcome === 'failed' ? { error: 'fixture failed' } : {}),
              });
            },
          });
        },
        async append() {},
        async interrupt() {},
        answer() {},
        async stop() {},
      };
    },
  };
  const plugin: Plugin = {
    name: 'claim-fixture',
    start(ctx) {
      pluginCtx = ctx;
      ctx.implement('adapter', { name: 'claim-fixture', adapter });
      const registered = ctx.get('members').register(ctx, {
        name: 'PluginCaller',
        handle: 'plugincaller',
        receive: ({ message }) => { connectorDeliveries.push(message); },
      });
      connectorId = registered.id;
      connectorSender = registered.sender;
    },
  };
  const lab = await testHost(home, [plugin, ...extraPlugins]);
  const { runtime } = lab.host;
  const topic = lab.topics.list().find(({ title }) => title === 'Claim floor') ?? lab.topics.create({ title: 'Claim floor' });
  const member = (handle: string) => lab.members.list().find((m) => m.handle === handle)
    ?? lab.members.save({ name: handle.toUpperCase(), handle, adapter: 'claim-fixture' });
  const a = member('ann'), b = member('ben');
  const send = (content: string, input: Partial<Parameters<typeof lab.a2a.send>[0]> = {}) => lab.a2a.send({
    topicId: topic.id, from: owner, targets: [], content, ...input,
  }).message;
  const call = async (m: Member, name: string, args: unknown) => {
    const server = (await runSessionMcp(runtime, { topicId: topic.id, member: m })).find(({ name }) => name === 'hostlet');
    assert.ok(server?.url);
    const response = await fetch(server.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...server.headers },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    });
    assert.equal(response.status, 200);
    const { result } = await response.json() as { result: { isError?: boolean; content: { text: string }[] } };
    return { error: result.isError, text: result.content.map(({ text }) => text).join('\n') };
  };
  const postGather = async (content: string, targets: string[], replyTo?: string, m = a) => {
    const result = await call(m, 'post_message', { content, targets, replyTo, gather: true });
    assert.equal(result.error, undefined, result.text);
    const receipt = result.text.match(/发出（(msg_[a-z0-9]+)）|，消息 (msg_[a-z0-9]+)/);
    const source = lab.messages.stored(receipt?.[1] ?? receipt?.[2] ?? '');
    assert.ok(source, result.text);
    return source;
  };
  const wakeups = (target = a) => attempts.filter(({ member }) => member === target.id);
  const next = async (target: Member, nth = 1) => {
    await until(() => wakeups(target).length >= nth, `${target.handle} attempt ${nth}`);
    return wakeups(target)[nth - 1]!;
  };
  const receipts = (floor: Message, viewer = a.id) => lab.messages.forMember(viewer)
    .page(topic.id)
    .filter((m) => m.from.kind === 'system' && m.from.id === 'a2a'
      && m.content === '本次交单的收件人均已处理完。'
      && m.thread === (floor.thread ?? floor.id));
  const addressed = (m: Member | string) => lab.a2a.pending({ topicId: topic.id, memberId: typeof m === 'string' ? m : m.id }).map(({ messageId }) => messageId);
  const turns = (m: Member) => lab.a2a.turns(topic.id, { memberId: m.id });
  const db = runtime.get('store').db;
  const channelLines = (id?: string) => {
    const raw = readFileSync(join(topic.dir, 'channel.jsonl'), 'utf8').trim();
    if (!raw) return [];
    const lines = raw.split('\n').map((line) => JSON.parse(line) as Message);
    return id ? lines.filter((line) => line.id === id) : lines;
  };
  const failureDeliveries = () => db.prepare('SELECT * FROM a2a_failure_deliveries').all() as { reply_id: string; turn_id: string; input_ids: string }[];
  const depthOf = (id: string) => (db.prepare('SELECT depth FROM a2a_sent WHERE message_id = ?').get(id) as { depth: number } | undefined)?.depth ?? 0;
  return {
    lab, runtime, ctx: pluginCtx, db, topic, a, b, connectorId, connectorSender, connectorDeliveries,
    send, postGather, wakeups, next, receipts, addressed, turns, channelLines, failureDeliveries, depthOf,
  };
}

test('default path and synchronous release preserve single-write channel snapshot, depth, and retry-fails-again semantics', async (t) => {
  const f = await fixture();
  t.after(() => f.lab.close());

  const appendedEvents: Message[] = [];
  const changedEvents: { message: Message; tell: string[] }[] = [];
  const pushedEnded: { message: Message; turn: { id: string } }[] = [];
  const unsubAppended = f.runtime._listen('message.appended', (e) => appendedEvents.push((e as Events['message.appended']).message));
  const unsubChanged = f.runtime._listen('message.changed', (e) => changedEvents.push(e as Events['message.changed']));
  const push = f.runtime.get('push');
  const origSend = push.send.bind(push);
  push.send = ((event: string, payload: unknown, ...rest: unknown[]) => {
    if (event === 'turn.ended') pushedEnded.push(payload as { message: Message; turn: { id: string } });
    return (origSend as (...args: unknown[]) => void)(event, payload, ...rest);
  }) as typeof push.send;
  t.after(() => {
    unsubAppended();
    unsubChanged();
    push.send = origSend;
  });

  // 1) Unclaimed first failure: single channel.jsonl line, single message.appended with full `to`, 0 message.changed.
  f.send('please work', { from: from(f.a), targets: [f.b.id] });
  const b1 = await f.next(f.b, 1);
  appendedEvents.length = 0;
  changedEvents.length = 0;
  pushedEnded.length = 0;
  b1.finish(undefined, 'failed');
  const failedTurn1 = f.turns(f.b)[0]!;
  const replyId = failedTurn1.replyId;

  assert.equal(f.channelLines(replyId).length, 1, 'default path writes exactly one channel.jsonl line');
  assert.deepEqual(f.channelLines(replyId)[0]!.to, [f.a.id]);
  assert.equal(appendedEvents.filter((m) => m.id === replyId).length, 1);
  assert.deepEqual(appendedEvents.find((m) => m.id === replyId)?.to, [f.a.id]);
  assert.equal(changedEvents.filter((e) => e.message.id === replyId).length, 0);
  assert.deepEqual(pushedEnded.find((e) => e.turn.id === failedTurn1.id)?.message.to, [f.a.id]);
  assert.equal(f.failureDeliveries().length, 0);
  assert.ok(f.depthOf(replyId) > 0, 'a2a_sent depth recorded');
  const a1 = await f.next(f.a, 1);
  a1.finish('NO_REPLY');
  assert.deepEqual(f.addressed(f.a), []);

  // 2) Retry fails again (`previous` exists) + synchronous release inside TURN_ENDED behaves identically to unclaimed.
  let secondClaimerResult: TurnFailureClaim | null | undefined;
  let capturedClaimFn: (() => TurnFailureClaim | null) | undefined;
  const unsubSyncRelease = onPhase(f.ctx, Phase.TURN_ENDED, (endCtx) => {
    if (endCtx.turn.memberId !== f.b.id) return;
    const claim = endCtx.claimFailure({ timeoutMs: 5_000 });
    assert.ok(claim);
    assert.equal(claim.active, true);
    secondClaimerResult = endCtx.claimFailure({ timeoutMs: 5_000 });
    claim.release();
    assert.equal(claim.active, false);
    capturedClaimFn = () => endCtx.claimFailure();
  });
  t.after(unsubSyncRelease);

  appendedEvents.length = 0;
  changedEvents.length = 0;
  pushedEnded.length = 0;
  f.lab.a2a.retry(f.topic.id, replyId, failedTurn1.id);
  const b2 = await f.next(f.b, 2);
  b2.finish(undefined, 'failed');
  const failedTurn2 = f.turns(f.b)[0]!;

  assert.equal(secondClaimerResult, null, 'only one listener can claim a failure');
  assert.equal(capturedClaimFn?.(), null, 'claimFailure returns null once TURN_ENDED finishes');
  assert.equal(f.channelLines(replyId).length, 2, 'retry-fails-again appends exactly one more channel.jsonl line');
  assert.equal(appendedEvents.filter((m) => m.id === replyId).length, 0);
  assert.equal(changedEvents.filter((e) => e.message.id === replyId).length, 1);
  assert.deepEqual(changedEvents.find((e) => e.message.id === replyId)?.tell, []);
  assert.deepEqual(pushedEnded.find((e) => e.turn.id === failedTurn2.id)?.message.to, [f.a.id]);
  assert.equal(f.failureDeliveries().length, 0);
  assert.ok(f.depthOf(replyId) > 0, 'a2a_sent depth survives retry-fails-again');
  const a2 = await f.next(f.a, 2);
  a2.finish('NO_REPLY');
});

test('active claim defers caller wakeup and gather abort until retry succeeds', async (t) => {
  const f = await fixture();
  t.after(() => f.lab.close());

  const holder: { claim?: TurnFailureClaim; turn?: { replyId: string; turnId: string } } = {};
  const unsub = onPhase(f.ctx, Phase.TURN_ENDED, (endCtx) => {
    if (endCtx.turn.memberId === f.b.id && endCtx.turn.status === 'failed' && !holder.claim) {
      holder.claim = endCtx.claimFailure({ timeoutMs: 10_000 }) ?? undefined;
      holder.turn = { replyId: endCtx.turn.replyId, turnId: endCtx.turn.id };
    }
  });
  t.after(unsub);

  const head = f.send('gather floor');
  const source = await f.postGather('check this', [f.b.id], head.id);
  const b1 = await f.next(f.b, 1);
  b1.finish(undefined, 'failed');
  await turnOfLoop();

  assert.ok(holder.claim?.active, 'claim stays active after TURN_ENDED');
  assert.equal(f.failureDeliveries().length, 1);
  assert.deepEqual(f.lab.messages.stored(holder.turn!.replyId)?.to, []);
  assert.deepEqual(f.addressed(f.a), []);
  assert.equal(f.wakeups(f.a).length, 0, 'caller is not woken during active claim');
  assert.equal(f.receipts(head).length, 0, 'gather does not abort during active claim');
  assert.ok(source.id);

  // Retrying transitions claim synchronously to retried and deletes a2a_failure_deliveries in the reopen tx.
  f.lab.a2a.retry(f.topic.id, holder.turn!.replyId, holder.turn!.turnId);
  assert.equal(holder.claim!.active, false, 'retry synchronously ends the claim');
  assert.equal(f.failureDeliveries().length, 0);
  const b2 = await f.next(f.b, 2);
  b2.finish('recovered answer');

  const a = await f.next(f.a, 1);
  assert.equal(f.receipts(head).length, 1);
  assert.match(a.input.text, /BEN：已回复/);
  assert.doesNotMatch(a.input.text, /异常中止/);
  a.finish('NO_REPLY');
});

test('release, timeout, and retry-fails-again flush atomically while preserving a2a_sent depth and settling gather', async (t) => {
  const f = await fixture();
  t.after(() => f.lab.close());

  let claims: TurnFailureClaim[] = [];
  let claimTimeout = 10_000;
  const unsub = onPhase(f.ctx, Phase.TURN_ENDED, (endCtx) => {
    if (endCtx.turn.memberId === f.b.id && endCtx.turn.status === 'failed') {
      const claim = endCtx.claimFailure({ timeoutMs: claimTimeout });
      if (claim) claims.push(claim);
    }
  });
  t.after(unsub);

  // 1) Explicit release preserves a2a_sent depth and delivers failure to ordinary caller.
  f.send('ordinary task', { from: from(f.a), targets: [f.b.id] });
  (await f.next(f.b, 1)).finish(undefined, 'failed');
  const turn1 = f.turns(f.b)[0]!;
  const depthBefore = f.depthOf(turn1.replyId);
  assert.ok(depthBefore > 0);
  assert.equal(f.wakeups(f.a).length, 0);

  claims[0]!.release();
  assert.equal(claims[0]!.active, false);
  assert.equal(f.depthOf(turn1.replyId), depthBefore, 'deferred flush preserves a2a_sent depth');
  assert.deepEqual(f.lab.messages.stored(turn1.replyId)?.to, [f.a.id]);
  assert.equal(f.failureDeliveries().length, 0);
  const a1 = await f.next(f.a, 1);
  a1.finish('NO_REPLY');
  assert.deepEqual(f.addressed(f.a), []);

  // 2) Retry fails again (`previous` exists, previous.to already contains Ann): claim suppresses redelivery until release.
  f.lab.a2a.retry(f.topic.id, turn1.replyId, turn1.id);
  (await f.next(f.b, 2)).finish(undefined, 'failed');
  await turnOfLoop();
  assert.equal(claims[1]?.active, true);
  assert.equal(f.wakeups(f.a).length, 1, 'Ann is not re-woken while second failure is claimed');
  assert.deepEqual(f.addressed(f.a), []);

  claims[1]!.release();
  const a2 = await f.next(f.a, 2);
  assert.equal(f.depthOf(turn1.replyId), depthBefore, 'depth remains intact after second deferred flush');
  a2.finish('NO_REPLY');

  // 3) Hard timeout flushes and settles gather as aborted automatically.
  claimTimeout = 80;
  const head = f.send('timeout gather');
  await f.postGather('will timeout', [f.b.id], head.id);
  (await f.next(f.b, 3)).finish(undefined, 'failed');
  assert.equal(claims[2]?.active, true);
  assert.equal(f.receipts(head).length, 0);

  const a3 = await f.next(f.a, 3);
  assert.equal(claims[2]!.active, false);
  assert.equal(f.receipts(head).length, 1);
  assert.match(a3.input.text, /BEN：异常中止/);
  assert.equal(f.failureDeliveries().length, 0);
  a3.finish('NO_REPLY');
});

test('queued retry keeps failure deferred until evicted by roster/disable change, then flushes and settles gather', async (t) => {
  const f = await fixture();
  t.after(() => f.lab.close());

  const holder: { claim?: TurnFailureClaim } = {};
  const unsub = onPhase(f.ctx, Phase.TURN_ENDED, (endCtx) => {
    if (endCtx.turn.memberId === f.b.id && endCtx.turn.status === 'failed' && !holder.claim) {
      holder.claim = endCtx.claimFailure({ timeoutMs: 10_000 }) ?? undefined;
    }
  });
  t.after(unsub);

  const head = f.send('queue eviction floor');
  const source = await f.postGather('work that will queue', [f.b.id], head.id);
  const b1 = await f.next(f.b, 1);
  b1.finish(undefined, 'failed');
  const failedTurn = f.turns(f.b)[0]!;
  assert.equal(holder.claim?.active, true);

  // Start another turn on Ben so a2a.retry queues into a2a_retries instead of opening immediately.
  f.send('keep Ben busy', { targets: [f.b.id] });
  const bBusy = await f.next(f.b, 2);
  const queued = f.lab.a2a.retry(f.topic.id, failedTurn.replyId, failedTurn.id);
  assert.ok('queued' in queued, 'retry is queued while Ben is busy');
  assert.equal(holder.claim!.active, false, 'queueing transitions claim to queued');
  assert.equal(f.failureDeliveries().length, 1, 'a2a_failure_deliveries stays until retry actually opens');
  assert.equal(f.receipts(head).length, 0, 'gather keeps waiting while retry is queued');

  // Simulate a turn-opening SQLite rollback when Ben becomes idle: the accepted retry and its deferred
  // failure must both remain queued (not prematurely evicted or flushed) until either a retry opens or
  // explicit invalidation occurs.
  const db = f.lab.host.runtime.get('store').db;
  db.exec(`
    CREATE TEMP TRIGGER abort_deferred_retry_open BEFORE INSERT ON a2a_turns
    BEGIN SELECT RAISE(ABORT, 'simulated rollback while reopening queued retry'); END;
  `);
  bBusy.finish('NO_REPLY');
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(f.lab.a2a.queuedRetries(f.topic.id, 'owner').length, 1, 'queued retry survives aborted turn-opening tx');
  assert.equal(f.failureDeliveries().length, 1, 'deferred failure stays paired with surviving queued retry');
  assert.equal(f.receipts(head).length, 0, 'gather does not abort while queued retry survives rollback');
  db.exec('DROP TRIGGER IF EXISTS temp.abort_deferred_retry_open');

  // Remove Ben from the topic roster while queued: retry is explicitly invalidated, failure flushes, and gather settles.
  f.lab.topics.update(f.topic.id, { members: [f.a.id] });

  const a = await f.next(f.a, 1);
  assert.equal(f.failureDeliveries().length, 0);
  assert.equal(f.lab.a2a.queuedRetries(f.topic.id, 'owner').length, 0);
  assert.equal(f.receipts(head).length, 1);
  assert.match(a.input.text, /BEN：不可用|BEN：异常中止/);
  assert.ok(f.lab.messages.stored(failedTurn.replyId)!.to.includes(f.a.id));
  assert.ok(source.id);
  a.finish('NO_REPLY');
});

test('restart recovers Step-1 crash before channel.jsonl and delivers once to plugin caller after host.started', async (t) => {
  const home = testDirectory('claim-restart-');
  const first = await fixture(home);
  t.after(() => first.lab.close());

  const claims: TurnFailureClaim[] = [];
  const unsub = onPhase(first.ctx, Phase.TURN_ENDED, (endCtx) => {
    if (endCtx.turn.memberId === first.b.id && endCtx.turn.status === 'failed') {
      const c = endCtx.claimFailure({ timeoutMs: 20_000 });
      if (c) claims.push(c);
    }
  });

  // 1) Gather + agent failure whose channel.jsonl line we strip to simulate a crash right after Step-1 SQLite commit.
  const head = first.send('step-1 crash floor');
  await first.postGather('crash before channel.jsonl', [first.b.id], head.id);
  (await first.next(first.b, 1)).finish(undefined, 'failed');
  const crashTurn = first.turns(first.b)[0]!;
  assert.equal(first.failureDeliveries().length, 1);
  assert.equal(first.receipts(head).length, 0);

  // Strip the failed reply's channel.jsonl record to match the exact post-Step-1 / pre-channel.jsonl crash state.
  const channelPath = join(first.topic.dir, 'channel.jsonl');
  const stripped = readFileSync(channelPath, 'utf8')
    .split('\n')
    .filter((line) => !line.includes(crashTurn.replyId))
    .join('\n');
  writeFileSync(channelPath, stripped);
  assert.equal(first.channelLines(crashTurn.replyId).length, 0, 'simulated crash left no channel.jsonl line');

  // 2) Plugin member sends a task to Ben; Ben fails and is held by claim when the host stops.
  first.lab.a2a.send({
    topicId: first.topic.id,
    from: first.connectorSender,
    content: 'plugin task',
    targets: [first.b.id],
  });
  (await first.next(first.b, 2)).finish(undefined, 'failed');
  const pluginFailTurn = first.turns(first.b)[0]!;
  assert.equal(first.connectorDeliveries.length, 0, 'plugin caller not notified during active claim');
  assert.equal(first.failureDeliveries().length, 2);

  unsub();
  await first.lab.close(true);

  // Reboot on the same home: host.started runs AFTER plugin members register receive callbacks.
  const second = await fixture(home);
  t.after(() => second.lab.close());

  // Verify Step-1 crash reply got its channel.jsonl record, to_members, and gather abort restored.
  await until(() => second.failureDeliveries().length === 0, 'host.started flushes all unbound failure deliveries');
  const restoredLines = second.channelLines(crashTurn.replyId);
  assert.equal(restoredLines.length, 1, 'channel.jsonl record restored on restart');
  assert.deepEqual(restoredLines[0]!.to, [second.a.id]);
  assert.deepEqual(second.lab.messages.stored(crashTurn.replyId)?.to, [second.a.id]);
  const aWake = await second.next(second.a, 1);
  assert.equal(second.receipts(head).length, 1);
  assert.match(aWake.input.text, /BEN：异常中止/);
  aWake.finish('NO_REPLY');

  // Verify plugin caller received the failed reply exactly once after plugins loaded.
  await until(() => second.connectorDeliveries.length >= 1, 'plugin caller receives flushed failure after host.started');
  await turnOfLoop();
  assert.deepEqual(second.connectorDeliveries.map((m) => m.id), [pluginFailTurn.replyId]);
  assert.deepEqual(second.lab.messages.stored(pluginFailTurn.replyId)?.to, [second.connectorId]);
});

test('plugin unload releases active claim immediately and flushes deferred failure to caller', async (t) => {
  const heldClaims: TurnFailureClaim[] = [];
  const claimer: Plugin = {
    name: 'temp-claimer',
    start(ctx) {
      ctx.effect(() => {
        for (const c of heldClaims.splice(0)) c.release();
      });
      ctx.use({
        phase: Phase.TURN_ENDED,
        handle({ turn, claimFailure }) {
          if (turn.status !== 'failed') return;
          const claim = claimFailure({ timeoutMs: 25_000 });
          if (claim) heldClaims.push(claim);
        },
        get: () => ({ title: 'temp claimer', when: 'turn end' }),
      });
    },
  };
  const f = await fixture(testDirectory('claim-unload-'), [claimer]);
  t.after(() => f.lab.close());

  f.send('unload test', { from: from(f.a), targets: [f.b.id] });
  (await f.next(f.b, 1)).finish(undefined, 'failed');
  await turnOfLoop();
  assert.equal(heldClaims.length, 1);
  assert.equal(heldClaims[0]!.active, true);
  assert.equal(f.wakeups(f.a).length, 0);

  await f.runtime.unload('temp-claimer');
  assert.equal(f.failureDeliveries().length, 0);
  const a = await f.next(f.a, 1);
  a.finish('NO_REPLY');
});

test('persisted queued retry survives restart without premature flush and runs after catch-up', async (t) => {
  const home = testDirectory('claim-queued-restart-');
  const first = await fixture(home);
  t.after(() => first.lab.close());

  const holder: { claim?: TurnFailureClaim } = {};
  const unsub = onPhase(first.ctx, Phase.TURN_ENDED, (endCtx) => {
    if (endCtx.turn.memberId === first.b.id && endCtx.turn.status === 'failed' && !holder.claim) {
      holder.claim = endCtx.claimFailure({ timeoutMs: 20_000 }) ?? undefined;
    }
  });

  const head = first.send('queued restart floor');
  await first.postGather('persisted retry task', [first.b.id], head.id);
  (await first.next(first.b, 1)).finish(undefined, 'failed');
  const failedTurn = first.turns(first.b)[0]!;
  assert.equal(holder.claim?.active, true);

  // Hold delivery so a2a.retry persists into a2a_retries without opening immediately.
  first.lab.a2a.hold(true);
  const queued = first.lab.a2a.retry(first.topic.id, failedTurn.replyId, failedTurn.id);
  assert.ok('queued' in queued);
  assert.equal(holder.claim!.active, false);
  assert.equal(first.failureDeliveries().length, 1);
  unsub();
  await first.lab.close(true);

  const second = await fixture(home);
  t.after(() => second.lab.close());
  // Right after host.started, the bound a2a_failure_deliveries row must stay protected by the valid queued retry.
  assert.equal(second.failureDeliveries().length, 1, 'bound failure delivery is not prematurely flushed on host.started');
  assert.equal(second.receipts(head).length, 0);

  // Catch-up runs the queued retry; once it completes, gather settles as replied (never aborted).
  const resumed = await second.next(second.b, 1);
  assert.equal(second.failureDeliveries().length, 0, 'opening the queued retry deletes a2a_failure_deliveries');
  resumed.finish('completed after restart');
  const a = await second.next(second.a, 1);
  assert.equal(second.receipts(head).length, 1);
  assert.match(a.input.text, /BEN：已回复/);
  assert.doesNotMatch(a.input.text, /异常中止/);
  a.finish('NO_REPLY');
});

