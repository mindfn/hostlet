import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { TurnFailureTakeOver } from '../src/core/a2a.ts';
import type { Instance, InstanceContext, Member, Message } from '../src/core/types.ts';
import type { Plugin } from '../src/runtime/runtime.ts';
import { Phase, type TurnEndContext } from '../src/sdk/hooks.ts';
import { onPhase, testHost, until } from './helpers.ts';

interface PendingCall {
  member: string;
  input: { turnId: string; text: string };
  finish(reply?: string, outcome?: 'completed' | 'failed' | 'canceled', error?: string): void;
}

const owner = { kind: 'member', id: 'owner' } as const;
const mention = (handle: string) => `@${handle}\u2063`;

function scripted(calls: PendingCall[]): Plugin {
  return {
    name: 'scripted-cont-adapter',
    start(ctx) {
      ctx.implement('adapter', {
        name: 'scripted-cont',
        adapter: {
          title: 'Scripted continuation fixture',
          protocols: [],
          applies: { tools: 'restart', prompt: 'restart', model: 'restart', options: 'restart' },
          append: true,
          open(instCtx: InstanceContext): Instance {
            let n = 0;
            return {
              async start() { return `sess-${instCtx.member.handle}-${++n}`; },
              send(input) {
                calls.push({
                  member: instCtx.member.id,
                  input,
                  finish(reply, outcome = 'completed', error) {
                    if (reply !== undefined) instCtx.emit({ type: 'text', turn: input.turnId, delta: reply });
                    instCtx.emit({
                      type: 'turn_end', turn: input.turnId, outcome,
                      ...(outcome !== 'completed' ? { error: error ?? 'fixture failed' } : {}),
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
        },
      });
    },
  };
}

async function fixture(home?: string) {
  const calls: PendingCall[] = [];
  const lab = await testHost(home, [scripted(calls)]);
  const a = lab.members.list().find((m) => m.handle === 'alpha')
    ?? lab.members.save({ name: 'ALPHA', handle: 'alpha', adapter: 'scripted-cont' });
  const b = lab.members.list().find((m) => m.handle === 'beta')
    ?? lab.members.save({ name: 'BETA', handle: 'beta', adapter: 'scripted-cont' });
  const c = lab.members.list().find((m) => m.handle === 'gamma')
    ?? lab.members.save({ name: 'GAMMA', handle: 'gamma', adapter: 'scripted-cont' });
  const topic = lab.topics.all()[0] ?? lab.topics.create({ title: 'turn continuation' });
  const next = async (member: Member, index: number) => {
    await until(() => calls.filter((call) => call.member === member.id).length >= index, `${member.name} turn #${index}`);
    return calls.filter((call) => call.member === member.id)[index - 1]!;
  };
  const turns = (member: Member) => lab.a2a.turns(topic.id, { memberId: member.id });
  const channelLines = () => readFileSync(join(lab.home, 'topics', topic.id, 'channel.jsonl'), 'utf8')
    .trim().split('\n').filter(Boolean).map((line) => JSON.parse(line) as Message);
  const receipts = (head: Message) => lab.messages.page(topic.id, { thread: head.id, after: 0 })
    .filter((m) => m.from.kind === 'system' && m.from.id === 'a2a');
  const send = (content: string, opts: { from?: { kind: 'member'; id: string }; targets?: string[]; replyTo?: string; gather?: boolean; visibility?: Message['visibility'] } = {}) =>
    lab.a2a.send({ topicId: topic.id, from: opts.from ?? owner, content, ...opts }).message;
  return { lab, calls, a, b, c, topic, next, turns, channelLines, receipts, send };
}

test('default path and throwing takeOverFailure preserve single-write channel snapshot, depth, and clean TurnEndContext', async (t) => {
  const f = await fixture();
  t.after(() => f.lab.close());

  const ended: TurnEndContext[] = [];
  t.after(onPhase(f.lab.pluginContext, Phase.TURN_ENDED, (ctx) => { ended.push(ctx); }));

  // Throwing takeOverFailure must be isolated and fall back to core's default failure back-delivery.
  const offThrow = f.lab.a2a.registerTurnContinuation({
    takeOverFailure() { throw new Error('disk full'); },
    isContinuing() { return false; },
  });
  t.after(offThrow);

  const head = f.send('default path floor');
  f.send(`${mention('beta')} fail once`, { from: { kind: 'member', id: f.a.id }, replyTo: head.id, targets: [f.b.id] });
  const b1 = await f.next(f.b, 1);
  b1.finish(undefined, 'failed');

  const failed1 = f.turns(f.b)[0]!;
  const stored1 = f.lab.messages.stored(failed1.replyId)!;
  assert.deepEqual(stored1.to, [f.a.id], 'default failure back-delivery wakes original caller');
  assert.equal(f.channelLines().filter((m) => m.id === failed1.replyId).length, 1, 'single channel.jsonl record on default path');
  assert.equal('claimFailure' in ended.at(-1)!, false, 'TurnEndContext stays free of claimFailure');

  const a1 = await f.next(f.a, 1);
  a1.finish('NO_REPLY');

  // Retry fails again with no handler taking over: keeps original depth and back-delivers cleanly.
  offThrow();
  f.lab.a2a.retry(f.topic.id, failed1.replyId, failed1.id);
  const b2 = await f.next(f.b, 2);
  b2.finish(undefined, 'failed');

  const a2 = await f.next(f.a, 2);
  a2.finish('NO_REPLY');
});

test('takeOverFailure excludes appended gather authors from defaultRecipients, keeps t.result priority, and settles on notifyTurnContinuation', async (t) => {
  const f = await fixture();
  t.after(() => f.lab.close());

  const taken: TurnFailureTakeOver[] = [];
  const active = new Map<string, string>();
  const off = f.lab.a2a.registerTurnContinuation({
    takeOverFailure(info) {
      taken.push(info);
      active.set(info.replyId, info.turnId);
      return true;
    },
    isContinuing(turn) {
      return active.get(turn.replyId) === turn.id;
    },
  });
  t.after(off);

  // 1) Beta receives a non-gather call from Gamma, and while running receives an appended gather from Alpha
  //    on a DIFFERENT floor (so live.replyTo points to Gamma's message, NOT Alpha's gathered source).
  const floor1 = f.send('gamma floor');
  const floor2 = f.send('alpha gather floor');
  f.send(`${mention('beta')} non-gather work`, { from: { kind: 'member', id: f.c.id }, replyTo: floor1.id, targets: [f.b.id] });
  const b1 = await f.next(f.b, 1);
  f.send(`${mention('beta')} appended gather work`, {
    from: { kind: 'member', id: f.a.id }, replyTo: floor2.id, targets: [f.b.id], gather: true,
  });
  await until(() => (f.lab.a2a.live(f.topic.id).find((l) => l.memberId === f.b.id)?.delivered.length ?? 0) === 2, 'appended gather delivered to running turn');
  b1.finish(undefined, 'failed');

  assert.equal(taken.length, 1);
  assert.deepEqual(taken[0]!.defaultRecipients, [f.c.id], 'appended gather author Alpha excluded from defaultRecipients while non-gather Gamma stays');
  assert.deepEqual(f.lab.messages.stored(taken[0]!.replyId)!.to, [], 'core suppressed default failure back-delivery');
  assert.equal(f.receipts(floor2).length, 0, 'gather waits while continuation isContinuing() is true');
  assert.equal(f.calls.filter((c) => c.member === f.c.id).length, 0, 'Gamma not woken while failure is taken over');

  // Releasing continuation + notifyTurnContinuation immediately settles the gather as aborted.
  active.clear();
  f.lab.a2a.notifyTurnContinuation(f.topic.id);
  const a1 = await f.next(f.a, 1);
  assert.equal(f.receipts(floor2).length, 1);
  assert.match(a1.input.text, /BETA：异常中止/);
  a1.finish('NO_REPLY');

  // 2) Independent concrete answer (t.result) still takes priority even while isContinuing() returns true.
  const floor3 = f.send('exact answer floor');
  const gather3 = f.send(`${mention('beta')} answer me then fail`, {
    from: { kind: 'member', id: f.a.id }, replyTo: floor3.id, targets: [f.b.id], gather: true,
  });
  const b2 = await f.next(f.b, 2);
  // Beta answers gather3 directly via an independent exact reply, then fails the turn.
  f.send('concrete answer', { from: { kind: 'member', id: f.b.id }, replyTo: gather3.id, targets: [f.a.id] });
  b2.finish(undefined, 'failed');

  const a2 = await f.next(f.a, 2);
  assert.equal(f.receipts(floor3).length, 1, 'independent answer settles gather even though isContinuing(turn) is true');
  assert.match(a2.input.text, /BETA：已回复/);
  a2.finish('NO_REPLY');
});

test('queued retry survives aborted turn-opening tx, keeps gather waiting, and settles on explicit eviction', async (t) => {
  const f = await fixture();
  t.after(() => f.lab.close());

  const active = new Map<string, string>();
  t.after(f.lab.a2a.registerTurnContinuation({
    takeOverFailure(info) { active.set(info.replyId, info.turnId); return true; },
    isContinuing(turn) { return active.get(turn.replyId) === turn.id; },
  }));

  const head = f.send('queued continuation floor');
  f.send(`${mention('beta')} queued retry work`, {
    from: { kind: 'member', id: f.a.id }, replyTo: head.id, targets: [f.b.id], gather: true,
  });
  const b1 = await f.next(f.b, 1);
  b1.finish(undefined, 'failed');
  const failed = f.turns(f.b)[0]!;

  // Make Beta busy so a2a.retry enters a2a_retries, then clear plugin continuation (core's retrying takes over).
  f.send('keep beta busy', { targets: [f.b.id] });
  const bBusy = await f.next(f.b, 2);
  const queued = f.lab.a2a.retry(f.topic.id, failed.replyId, failed.id);
  assert.ok('queued' in queued);
  active.clear();
  f.lab.a2a.notifyTurnContinuation(f.topic.id);
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(f.receipts(head).length, 0, 'core queued retry keeps gather waiting after plugin continuation clears');

  // Abort turn-opening transaction: queued retry and gather wait both survive intact.
  const db = f.lab.host.runtime.get('store').db;
  db.exec(`
    CREATE TEMP TRIGGER abort_cont_retry_open BEFORE INSERT ON a2a_turns
    BEGIN SELECT RAISE(ABORT, 'simulated tx rollback'); END;
  `);
  bBusy.finish('NO_REPLY');
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(f.lab.a2a.queuedRetries(f.topic.id, 'owner').length, 1);
  assert.equal(f.receipts(head).length, 0);
  db.exec('DROP TRIGGER IF EXISTS temp.abort_cont_retry_open');

  // Explicit invalidation (remove Beta from roster) evicts queued retry and settles gather.
  f.lab.topics.update(f.topic.id, { members: [f.a.id] });
  const a1 = await f.next(f.a, 1);
  assert.equal(f.lab.a2a.queuedRetries(f.topic.id, 'owner').length, 0);
  assert.equal(f.receipts(head).length, 1);
  assert.match(a1.input.text, /BETA：不可用|BETA：异常中止/);
  a1.finish('NO_REPLY');
});

test('system a2a.send reply narrows visibility to intersection of request, parent, and floor head, and rejects deleted or wrong-topic parent', async (t) => {
  const f = await fixture();
  t.after(() => f.lab.close());

  const otherTopic = f.lab.topics.create({ title: 'other topic' });
  // Floor head visible to [owner, a, b]; child parent inside that floor visible to [owner, b, c].
  // Intersection is strictly [owner, b].
  const floorHead = f.send('limited floor head', { visibility: ['owner', f.a.id, f.b.id], targets: [] });
  const childParent = f.send('child with different list', {
    replyTo: floorHead.id, visibility: ['owner', f.b.id, f.c.id], targets: [],
  });

  // System sends a reply requesting wider visibility ('all') targeting all three [a, b, c].
  const sent = f.lab.a2a.send({
    topicId: f.topic.id,
    from: { kind: 'system', id: 'recovery' },
    replyTo: childParent.id,
    targets: [f.a.id, f.b.id, f.c.id],
    visibility: 'all',
    content: 'system fallback notice',
  });

  assert.deepEqual([...(sent.message.visibility as string[])].sort(), ['owner', f.b.id].sort(), 'visibility narrowed to intersection of floor head and parent');
  assert.deepEqual(sent.targets, [f.b.id], 'only intersection member receives delivery');
  assert.equal(f.lab.messages.forMember(f.a.id).get(sent.message.id), undefined, 'Alpha cannot read narrowed system reply');
  assert.equal(f.lab.messages.forMember(f.c.id).get(sent.message.id), undefined, 'Gamma cannot read narrowed system reply');
  assert.ok(f.lab.messages.forMember(f.b.id).get(sent.message.id), 'Beta can read narrowed system reply');
  const b1 = await f.next(f.b, 1);
  b1.finish('NO_REPLY');
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(f.calls.filter((c) => c.member === f.a.id || c.member === f.c.id).length, 0, 'Alpha and Gamma receive no delivery');

  // Wrong topic rejected.
  assert.throws(() => f.lab.a2a.send({
    topicId: otherTopic.id,
    from: { kind: 'system', id: 'recovery' },
    replyTo: childParent.id,
    targets: [f.b.id],
    content: 'wrong topic',
  }), /没有这条消息/);

  // Deleted parent rejected.
  f.lab.messages.remove(childParent.id, 'owner');
  assert.throws(() => f.lab.a2a.send({
    topicId: f.topic.id,
    from: { kind: 'system', id: 'recovery' },
    replyTo: childParent.id,
    targets: [f.b.id],
    content: 'deleted parent',
  }), /没有这条消息/);
});

test('continuation registered before host.started holds gather across restart and unregistering settles waits', async (t) => {
  const first = await fixture();
  const home = first.lab.home;
  const active = new Map<string, string>();
  const off1 = first.lab.a2a.registerTurnContinuation({
    takeOverFailure(info) { active.set(info.replyId, info.turnId); return true; },
    isContinuing(turn) { return active.get(turn.replyId) === turn.id; },
  });

  const head = first.send('restart continuation floor');
  first.send(`${mention('beta')} survive restart`, {
    from: { kind: 'member', id: first.a.id }, replyTo: head.id, targets: [first.b.id], gather: true,
  });
  const b1 = await first.next(first.b, 1);
  b1.finish(undefined, 'failed');
  const failed = first.turns(first.b)[0]!;
  assert.equal(first.receipts(head).length, 0);
  off1();
  await first.lab.close(true);

  // Restart with a plugin that registers the persisted continuation during start() (before host.started).
  const calls2: PendingCall[] = [];
  let dispose2: (() => void) | undefined;
  const persistedPlugin: Plugin = {
    name: 'persisted-cont-fixture',
    start(ctx) {
      const a2a = ctx.get('a2a');
      dispose2 = a2a.registerTurnContinuation({
        isContinuing(turn) { return turn.replyId === failed.replyId && turn.id === failed.id; },
      });
      ctx.effect(() => dispose2?.());
    },
  };
  const second = await testHost(home, [scripted(calls2), persistedPlugin]);
  t.after(() => second.close());

  await new Promise((r) => setTimeout(r, 80));
  const receipts2 = () => second.messages.page(first.topic.id, { thread: head.id, after: 0 })
    .filter((m) => m.from.kind === 'system' && m.from.id === 'a2a');
  assert.equal(receipts2().length, 0, 'gather stays pending after host.started while restarted plugin reports isContinuing');

  // Unregistering the continuation immediately settles open waits as aborted.
  dispose2?.();
  await until(() => calls2.filter((c) => c.member === first.a.id).length === 1, 'Alpha receives gather abort after continuation unregisters');
  assert.equal(receipts2().length, 1);
  assert.match(calls2.find((c) => c.member === first.a.id)!.input.text, /BETA：异常中止/);
  calls2.find((c) => c.member === first.a.id)!.finish('NO_REPLY');
});
