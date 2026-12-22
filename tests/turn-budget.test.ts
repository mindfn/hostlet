import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate as nextTick } from 'node:timers/promises';
import type { Adapter, InstanceContext, TurnInput } from '../src/core/types.ts';
import type { Plugin } from '../src/runtime/runtime.ts';
import type { TurnDispatchedContext } from '../src/core/a2a-types.ts';
import { Phase } from '../src/sdk/hooks.ts';
import { mention, onPhase, pauseTurnInput, runSessionMcp, testDirectory, testHost, writePluginSettings } from './helpers.ts';

const cap = 'plugin:turn-budget';
const isPosix = { skip: process.platform === 'win32' };

interface Attempt {
  input: TurnInput;
  emit: InstanceContext['emit'];
  stop(outcome?: 'completed' | 'canceled'): void;
}

async function observe(check: () => boolean, fact: string) {
  const deadline = performance.now() + 5000;
  while (!check()) {
    if (performance.now() > deadline) throw new Error('timed out waiting for ' + fact);
    await nextTick();
  }
}

async function fixture(options: {
  append?: boolean;
  settings?: Record<string, unknown>;
  interruptEnds?: boolean;
  enabled?: boolean;
} = {}) {
  const home = testDirectory('turn-budget-');
  writePluginSettings(home, 'turn-budget', { elapsedMinutes: 0, outputTokens: 0, toolSteps: 1, ...options.settings });
  const attempts: Attempt[] = [];
  const appended: TurnInput[] = [];
  const interrupts: string[] = [];
  const forced: string[] = [];
  const adapter: Adapter = {
    title: 'Budget fixture',
    append: options.append,
    applies: { prompt: 'restart', tools: 'restart', model: 'restart', options: 'restart' },
    open(ctx) {
      let running: Attempt | undefined;
      return {
        async start(input) { return input.sessionId ?? 'budget-fixture'; },
        send(input) {
          const attempt: Attempt = {
            input,
            emit: ctx.emit,
            stop(outcome = 'completed') {
              if (running !== attempt) return;
              running = undefined;
              if (outcome === 'completed') ctx.emit({ type: 'text', turn: input.turnId, delta: 'Done' });
              ctx.emit({ type: 'turn_end', turn: input.turnId, outcome });
            },
          };
          running = attempt;
          attempts.push(attempt);
        },
        ...(options.append ? { async append(input: TurnInput) { appended.push(input); } } : {}),
        async interrupt() {
          if (!running) return;
          interrupts.push(running.input.turnId);
          if (options.interruptEnds !== false) running.stop('canceled');
        },
        answer() {},
        async stop({ force }) {
          if (running && force) forced.push(running.input.turnId);
          running?.stop('canceled');
        },
      };
    },
  };
  const fixturePlugin: Plugin = {
    name: 'budget-fixture',
    start(ctx) {
      ctx.implement('adapter', { name: 'budget-fixture', adapter: adapter });
      ctx.when('tools', (tools) => tools.register('hostlet', {
        name: 'budget_fixture',
        description: 'Return a result whose text is checked alongside MCP notes.',
        input: { type: 'object', properties: {}, additionalProperties: false },
        run: () => ({ value: 1 }),
      }));
    },
  };
  const lab = await testHost(home, [fixturePlugin]);
  const { runtime } = lab.host;
  const member = lab.members.save({ name: 'Ann', handle: 'ann', adapter: 'budget-fixture' });
  const topic = lab.topics.create({ title: 'Budget scope' });
  if (options.enabled !== false) await runtime.get('entry').invoke('topics.cap_set', { topic: topic.id, id: cap, on: true }, {});
  const [server] = (await runSessionMcp(runtime, { topicId: topic.id, member })).filter((item) => item.name === 'hostlet');
  assert.ok(server?.url);
  const call = async (id = 1, name = 'budget_fixture') => {
    const res = await fetch(server.url!, {
      method: 'POST', headers: { 'content-type': 'application/json', ...server.headers },
      body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: {} } }),
    });
    assert.equal(res.status, 200);
    return await res.json() as { id: number; result: { isError?: boolean; content: { type: string; text: string }[] } };
  };
  const say = (text: string, replyTo?: string) => lab.a2a.send({
    topicId: topic.id, from: { kind: 'member', id: 'owner' }, content: mention('ann') + ' ' + text, replyTo,
  }).message;
  const next = async (count: number) => {
    await observe(() => attempts.length >= count && lab.a2a.live(topic.id).some((live) => live.turnId === attempts[count - 1]!.input.turnId && live.dispatchedAt !== undefined),
      'attempt ' + count + ' to be dispatched');
    return attempts[count - 1]!;
  };
  const phases = (attempt: Attempt) => ({
    start(id: string) { attempt.emit({ type: 'tool', turn: attempt.input.turnId, phase: 'start', id, name: 'fixture' }); },
    end(id: string) { attempt.emit({ type: 'tool', turn: attempt.input.turnId, phase: 'end', id, output: 'done' }); },
  });
  const hasNote = (result: Awaited<ReturnType<typeof call>>) => result.result.content.some((part) => part.text.includes('已达到软预算'));
  return { lab, fixturePlugin, runtime, topic, member, attempts, appended, interrupts, forced, say, next, phases, call, hasNote };
}

test('elapsed budget starts once at dispatch even when preparation overruns and the client stays silent', isPosix, async (t) => {
  const f = await fixture({ append: true, settings: { toolSteps: 0, elapsedMinutes: 1 } });
  const release = pauseTurnInput(f.lab);
  const dispatched: TurnDispatchedContext[] = [];
  const offDispatched = onPhase(f.lab.pluginContext, Phase.TURN_DISPATCHED, (event) => { dispatched.push(event); });
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  try {
    f.say('prepare first');
    await observe(() => f.lab.a2a.live(f.topic.id).length === 1, 'preparation to start');
    t.mock.timers.tick(120_000);
    await nextTick();
    assert.equal(f.attempts.length, 0);
    assert.equal(dispatched.length, 0);
    release();
    const turn = await f.next(1);
    assert.equal(dispatched.length, 1);
    assert.equal(dispatched[0]!.turnId, turn.input.turnId);
    t.mock.timers.tick(59_999);
    assert.equal(f.appended.length, 0);
    t.mock.timers.tick(1);
    await observe(() => f.appended.length === 1, 'elapsed reminder');
    await observe(() => f.lab.a2a.turns(f.topic.id)[0]?.inputText.includes('已达到软预算') === true, 'accepted append in turn input');
    assert.equal(f.lab.messages.page(f.topic.id).length, 1);
    assert.equal(dispatched.length, 1);
  } finally {
    release();
    t.mock.timers.reset();
    await f.lab.close();
  }
});

test('known in-flight tools protect long waits, with repeated starts counted once', isPosix, async (t) => {
  const f = await fixture({ append: true, settings: { toolSteps: 2, elapsedMinutes: 1, hardStop: true } });
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  try {
    f.say('wait for a long operation');
    const active = await f.next(1);
    const group = f.phases(active);
    group.start('long');
    group.start('long');
    t.mock.timers.tick(240_000);
    await nextTick();
    assert.deepEqual(f.appended, []);
    assert.deepEqual(f.interrupts, []);
    group.end('long');
    await observe(() => f.appended.length === 1, 'reminder after the long tool returns');
    t.mock.timers.tick(240_000);
    assert.equal(f.appended.length, 1);
    assert.deepEqual(f.interrupts, []);
  } finally {
    t.mock.timers.reset();
    await f.lab.close();
  }
});

test('only certified cumulative output counts toward the token threshold', isPosix, async () => {
  const f = await fixture({ append: true, settings: { toolSteps: 0, outputTokens: 10 } });
  try {
    f.say('report usage');
    const turn = await f.next(1);
    turn.emit({ type: 'usage', turn: turn.input.turnId, usage: { outputTokens: 20, totalTokens: 90 } });
    for (let i = 0; i < 2; i++) turn.emit({ type: 'usage', turn: turn.input.turnId, usage: {}, turnOutputTokens: 8 });
    await nextTick();
    assert.deepEqual(f.appended, []);
    turn.emit({ type: 'usage', turn: turn.input.turnId, usage: {}, turnOutputTokens: 10 });
    await observe(() => f.appended.length === 1, 'the exact turn token threshold');
  } finally {
    await f.lab.close();
  }
});

test('duplicate calls count once and a pending permission holds the note until it is answered', isPosix, async () => {
  const f = await fixture({ append: true, settings: { toolSteps: 2 } });
  try {
    f.say('permission and two distinct tools');
    const turn = await f.next(1);
    const group = f.phases(turn);
    group.start('first');
    group.start('first');
    group.end('first');
    assert.deepEqual(f.appended, []);
    turn.emit({ type: 'ask', turn: turn.input.turnId, askId: 'confirm', title: 'Continue?', options: [{ id: 'continue', label: 'Continue' }] });
    group.start('second');
    group.end('second');
    assert.deepEqual(f.appended, []);
    const live = f.lab.a2a.live(f.topic.id)[0]!;
    const card = live.parts.find((part) => part.type === 'card' && part.ask === 'confirm');
    assert.ok(card?.type === 'card');
    await f.runtime.get('entry').invoke('cards.answer', {
      id: live.messageId, rev: card.rev, ask: card.ask, picked: ['continue'],
    }, {});
    await observe(() => f.appended.some(({ text }) => text.includes('已达到软预算')), 'the note after the permission is answered');
  } finally {
    await f.lab.close();
  }
});

test('the bundled plugin observes only topics opting into the budget', isPosix, async () => {
  const f = await fixture({ enabled: false });
  try {
    f.say('use the default topic settings');
    const turn = await f.next(1);
    f.phases(turn).start('one');
    assert.equal(f.hasNote(await f.call()), false);
  } finally {
    await f.lab.close();
  }
});

test('MCP holds the original result, and an asynchronous tail from an old turn cannot touch its replacement', isPosix, async () => {
  const f = await fixture();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  try {
    await f.runtime.load({
      name: 'budget-delay-note',
      start(ctx) {
        ctx.use({
          phase: Phase.TOOLS_RESULT,
          async handle(resCtx) {
            entered.resolve();
            await release.promise;
            resCtx.appendNote({ text: 'stale fixture note' });
          },
          get: () => ({ title: 'budget delay note' }),
        });
      },
    });
    f.say('first');
    const first = await f.next(1);
    const phase = f.phases(first);
    phase.start('late');
    const response = f.call(7);
    await entered.promise;
    first.stop();
    f.say('second');
    const second = await f.next(2);
    release.resolve();
    const one = await response;
    assert.equal(one.id, 7);
    assert.deepEqual(one.result, { content: [{ type: 'text', text: '{\n  "value": 1\n}' }] });
    await f.runtime.unload('budget-delay-note');
    const secondPhase = f.phases(second);
    secondPhase.start('current');
    const noted = await f.call(8);
    assert.equal(noted.id, 8);
    assert.deepEqual(noted.result.content[0], one.result.content[0]);
    assert.equal(f.hasNote(noted), true);
    await f.runtime.disable('turn-budget');
    assert.deepEqual((await f.call(9)).result, one.result);
    assert.deepEqual(f.appended, []);
  } finally {
    release.resolve();
    await f.lab.close();
  }
});

test('a budget interruption reserves one cleanup before an already queued ordinary message', isPosix, async (t) => {
  const f = await fixture({ settings: { hardStop: true, missedReminders: 2 }, interruptEnds: false });
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  try {
    const anchor = f.say('first task');
    const active = await f.next(1);
    const run = f.phases(active);
    run.start('first');
    assert.equal(f.hasNote(await f.call()), true);
    run.end('first');

    const queued = f.say('ordinary next task', anchor.id);
    t.mock.timers.tick(45_000);
    run.start('wrap1');
    run.end('wrap1');
    run.start('ignore1');
    assert.equal(f.hasNote(await f.call()), true);
    run.end('ignore1');

    t.mock.timers.tick(45_000);
    run.start('wrap2');
    run.end('wrap2');
    run.start('ignore2');
    t.mock.timers.tick(120_000);
    assert.deepEqual(f.interrupts, []);
    assert.equal(f.hasNote(await f.call()), false);
    f.lab.a2a.hold(true);
    run.end('ignore2');
    assert.deepEqual(f.interrupts, []);
    f.lab.a2a.hold(false);
    assert.deepEqual(f.interrupts, [active.input.turnId]);
    t.mock.timers.tick(9_999);
    assert.equal(f.attempts.length, 1);
    assert.deepEqual(f.forced, []);
    t.mock.timers.tick(1);

    const cleanup = await f.next(2);
    assert.deepEqual(f.interrupts, [active.input.turnId]);
    assert.match(cleanup.input.text, /清场收尾/);
    assert.doesNotMatch(cleanup.input.text, /ordinary next task/);
    const turns = f.lab.a2a.turns(f.topic.id);
    assert.equal(turns.find((turn) => turn.id === cleanup.input.turnId)?.followUpOf, active.input.turnId);
    assert.equal(turns.find((turn) => turn.id === active.input.turnId)?.status, 'canceled');
    assert.equal(f.lab.a2a.markRead(f.topic.id, f.member.id, queued.id), 0);
    assert.ok(f.lab.a2a.unread(f.topic.id).some((item) => item.messageId === queued.id));
    assert.equal(f.attempts.length, 2);
    cleanup.stop();
    const ordinary = await f.next(3);
    assert.match(ordinary.input.text, /ordinary next task/);
    assert.equal(f.lab.a2a.unread(f.topic.id).some((item) => item.messageId === queued.id), false);
    assert.deepEqual(f.forced, [active.input.turnId]);
  } finally {
    t.mock.timers.reset();
    await f.lab.close();
  }
});

test('a graceful stop that races a natural finish cannot force the next turn', isPosix, async (t) => {
  const f = await fixture({ settings: { hardStop: true, missedReminders: 2 }, interruptEnds: false });
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  try {
    f.say('finish before the grace expires');
    const active = await f.next(1);
    const group = f.phases(active);
    group.start('ready');
    assert.equal(f.hasNote(await f.call()), true);
    group.end('ready');
    t.mock.timers.tick(45_000);
    group.start('wrap1');
    group.end('wrap1');
    group.start('next1');
    assert.equal(f.hasNote(await f.call()), true);
    group.end('next1');
    t.mock.timers.tick(45_000);
    group.start('wrap2');
    group.end('wrap2');
    group.start('next2');
    group.end('next2');
    assert.deepEqual(f.interrupts, [active.input.turnId]);
    active.stop();
    f.say('ordinary second turn');
    const replacement = await f.next(2);
    await f.lab.a2a.stop(f.topic.id, f.member.id, { force: true, expectedTurnId: active.input.turnId });
    t.mock.timers.tick(10_000);
    assert.equal(f.lab.a2a.live(f.topic.id)[0]?.turnId, replacement.input.turnId);
    assert.equal(f.lab.a2a.turns(f.topic.id, { turnId: active.input.turnId })[0]?.status, 'completed');
    assert.deepEqual(f.forced, []);
    assert.equal(f.attempts.length, 2);
  } finally {
    t.mock.timers.reset();
    await f.lab.close();
  }
});

test('restart keeps an interrupted follow-up record and delivers the queued ordinary input', isPosix, async () => {
  const f = await fixture({ enabled: false });
  let restarted: Awaited<ReturnType<typeof testHost>> | undefined;
  try {
    const seed = f.say('original');
    const active = await f.next(1);
    const queued = f.say('ordinary after restart', seed.id);
    let savedFollowUp: ((text: string) => boolean) | undefined;
    const offEnd = onPhase(f.lab.pluginContext, Phase.TURN_ENDED, (endCtx) => {
      if (endCtx.turn.id !== active.input.turnId) return;
      savedFollowUp = endCtx.followUp;
      assert.equal(endCtx.followUp('follow-up that may be interrupted'), true);
      assert.equal(endCtx.followUp('duplicate follow-up'), false);
    });
    active.stop('canceled');
    const next = await f.next(2);
    assert.equal(next.input.text, 'follow-up that may be interrupted');
    assert.equal(savedFollowUp?.('late follow-up'), false);
    offEnd();
    await f.lab.close(true);

    restarted = await testHost(f.lab.home, [f.fixturePlugin]);
    await observe(() => f.attempts.length === 3, 'ordinary queued input after restart');
    assert.match(f.attempts[2]!.input.text, /ordinary after restart/);
    const followUp = restarted.a2a.turns(f.topic.id, { turnId: next.input.turnId })[0];
    assert.equal(followUp?.followUpOf, active.input.turnId);
    assert.equal(followUp?.status, 'failed');
    const attempt = restarted.a2a.turns(f.topic.id)[0]!.trace!;
    assert.ok(attempt.delivered.includes(queued.id));
    assert.deepEqual(attempt.read, []);
  } finally {
    if (restarted) await restarted.close();
    else await f.lab.close();
  }
});
