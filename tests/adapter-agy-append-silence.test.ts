import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Adapter, Home, Instance, InstanceContext, InstanceEvent, TurnInput } from 'hostlet/sdk';
import { withAgyAppendSilence } from '../src/plugins/adapter-agy/append-silence.ts';
import { agyAdapterPlugin } from '../src/plugins/adapter-agy/index.ts';
import { mention, testDirectory, testHost, until } from './helpers.ts';

function fakeAdapter(onOpen: (ctx: InstanceContext) => {
  send: (input: TurnInput) => void;
  append?: (input: TurnInput) => Promise<void>;
}): Adapter {
  return {
    title: 'Gemini',
    append: true,
    applies: { tools: 'restart', prompt: 'new-session', model: 'restart', options: 'restart' },
    open(ctx): Instance {
      const hooks = onOpen(ctx);
      return {
        async start() { return 'sess_1'; },
        send: hooks.send,
        ...(hooks.append ? { append: hooks.append } : {}),
        async interrupt() {},
        answer() {},
        async stop() {},
      };
    },
  };
}

function harness() {
  const emitted: InstanceEvent[] = [];
  let innerCtx!: InstanceContext;
  let pendingAppend: PromiseWithResolvers<void> | undefined;
  const wrapped = withAgyAppendSilence(fakeAdapter((ctx) => {
    innerCtx = ctx;
    return {
      send() {},
      append() {
        pendingAppend = Promise.withResolvers<void>();
        return pendingAppend.promise;
      },
    };
  }));
  const instance = wrapped.open({
    topicId: 'top_1',
    member: { id: 'mem_1', kind: 'agent', name: 'Gemini', handle: 'agy', adapter: 'agy', enabled: true, options: {} },
    emit: (event) => emitted.push(event),
    log: () => {},
  });
  return {
    instance,
    emitted,
    emit: (event: InstanceEvent) => innerCtx.emit(event),
    resolveAppend: () => { const p = pendingAppend!; pendingAppend = undefined; p.resolve(); },
    rejectAppend: (err: Error) => { const p = pendingAppend!; pendingAppend = undefined; p.reject(err); },
    texts: () => emitted.filter((e): e is Extract<InstanceEvent, { type: 'text' }> => e.type === 'text').map((e) => e.delta),
  };
}

test('agyAdapterPlugin preserves acpClientPlugin metadata including icon', () => {
  const plugin = agyAdapterPlugin({ storage: { temporary: () => { throw new Error('unused'); } } } as unknown as Home);
  assert.equal(plugin.name, 'adapter-agy');
  assert.equal(plugin.title, 'Gemini');
  assert.equal(plugin.icon, '/clients/agy.svg');
  assert.equal(plugin.group, '客户端');
  assert.ok(plugin.caution);
  assert.equal(typeof plugin.start, 'function');
});

test('drops newline-less NO_REPLY across append boundaries while keeping inline prose continuations', async () => {
  // P1: append confirmed first, late NO_REPLY without newline arrives, followed directly by public text.
  const p1 = harness();
  p1.instance.send({ turnId: 't1', text: 'a' });
  const a1 = p1.instance.append!({ turnId: 't1', text: 'b' });
  p1.resolveAppend();
  await a1;
  p1.emit({ type: 'text', turn: 't1', delta: 'NO_REPLY' });
  p1.emit({ type: 'text', turn: 't1', delta: 'Public.' });
  p1.emit({ type: 'turn_end', turn: 't1', outcome: 'completed' });
  assert.deepEqual(p1.texts(), ['Public.']);

  // P2: NO_REPLY without newline followed same-tick by public text before append settles.
  const p2 = harness();
  p2.instance.send({ turnId: 't2', text: 'a' });
  p2.emit({ type: 'text', turn: 't2', delta: 'NO_REPLY' });
  const a2 = p2.instance.append!({ turnId: 't2', text: 'b' });
  p2.emit({ type: 'text', turn: 't2', delta: 'Public.' });
  p2.resolveAppend();
  await a2;
  p2.emit({ type: 'turn_end', turn: 't2', outcome: 'completed' });
  assert.deepEqual(p2.texts(), ['Public.']);

  // Inline prose continuation ("NO_REPLY is a control word.") still stays intact even if append was in flight.
  const p3 = harness();
  p3.instance.send({ turnId: 't3', text: 'explain' });
  p3.emit({ type: 'text', turn: 't3', delta: 'NO_REPLY' });
  const a3 = p3.instance.append!({ turnId: 't3', text: 'extra' });
  p3.emit({ type: 'text', turn: 't3', delta: ' is a control word.' });
  p3.resolveAppend();
  await a3;
  p3.emit({ type: 'turn_end', turn: 't3', outcome: 'completed' });
  assert.deepEqual(p3.texts(), ['NO_REPLY is a control word.']);
});

test('drops leading NO_REPLY from superseded prompts before final public reply', async () => {
  const h = harness();
  h.instance.send({ turnId: 't1', text: 'msg1' });
  h.emit({ type: 'thinking', turn: 't1', delta: 'waiting' });
  h.emit({ type: 'text', turn: 't1', delta: 'NO_REPLY\n' });
  assert.deepEqual(h.texts(), []);

  const a1 = h.instance.append!({ turnId: 't1', text: 'msg2' });
  h.resolveAppend();
  await a1;
  h.emit({ type: 'text', turn: 't1', delta: 'NO_REPLY\n' });
  assert.deepEqual(h.texts(), []);

  const a2 = h.instance.append!({ turnId: 't1', text: 'msg3' });
  h.resolveAppend();
  await a2;
  h.emit({ type: 'thinking', turn: 't1', delta: 'ready now' });
  h.emit({ type: 'tool', turn: 't1', id: 'c1', phase: 'start', name: 'read_file' });
  h.emit({ type: 'tool', turn: 't1', id: 'c1', phase: 'end', name: 'read_file' });
  h.emit({ type: 'text', turn: 't1', delta: '@lang 全员已交齐。' });
  h.emit({ type: 'turn_end', turn: 't1', outcome: 'completed' });

  assert.deepEqual(h.texts(), ['@lang 全员已交齐。']);
});

test('collapses repeated NO_REPLY across appends into one final NO_REPLY for silent settlement', async () => {
  const h = harness();
  h.instance.send({ turnId: 't1', text: 'msg1' });
  h.emit({ type: 'thinking', turn: 't1', delta: 't1' });
  h.emit({ type: 'text', turn: 't1', delta: 'NO_REPLY\n\n' });

  const a1 = h.instance.append!({ turnId: 't1', text: 'msg2' });
  h.resolveAppend();
  await a1;
  h.emit({ type: 'thinking', turn: 't1', delta: 't2' });
  h.emit({ type: 'text', turn: 't1', delta: 'NO_REPLY\n' });
  assert.deepEqual(h.texts(), []);

  h.emit({ type: 'turn_end', turn: 't1', outcome: 'completed' });
  assert.deepEqual(h.texts(), ['NO_REPLY\n']);
});

test('handles same-tick output arriving before append promise microtask resolves', async () => {
  const h = harness();
  h.instance.send({ turnId: 't1', text: 'msg1' });
  h.emit({ type: 'text', turn: 't1', delta: 'NO_REPLY\n' });

  const a1 = h.instance.append!({ turnId: 't1', text: 'msg2' });
  // Next prompt streams synchronously before a1 resolves.
  h.emit({ type: 'text', turn: 't1', delta: 'Public reply right away.' });
  h.resolveAppend();
  await a1;
  h.emit({ type: 'text', turn: 't1', delta: ' More.' });
  h.emit({ type: 'turn_end', turn: 't1', outcome: 'completed' });

  assert.deepEqual(h.texts(), ['Public reply right away.', ' More.']);
});

test('handles chunk-split NO_REPLY across an in-flight append', async () => {
  const h = harness();
  h.instance.send({ turnId: 't1', text: 'msg1' });
  h.emit({ type: 'text', turn: 't1', delta: 'NO_' });
  const a1 = h.instance.append!({ turnId: 't1', text: 'msg2' });
  h.emit({ type: 'text', turn: 't1', delta: 'REPLY\n' });
  h.resolveAppend();
  await a1;
  h.emit({ type: 'text', turn: 't1', delta: 'Answer.' });
  h.emit({ type: 'turn_end', turn: 't1', outcome: 'completed' });

  assert.deepEqual(h.texts(), ['Answer.']);
});

test('keeps literal leading NO_REPLY in a single prompt without append and streams ordinary text live', async () => {
  const h = harness();
  h.instance.send({ turnId: 't1', text: 'explain NO_REPLY' });
  h.emit({ type: 'text', turn: 't1', delta: 'NO_REPLY\n' });
  h.emit({ type: 'text', turn: 't1', delta: 'is a control word.' });
  assert.deepEqual(h.texts(), ['NO_REPLY\nis a control word.']);
  h.emit({ type: 'turn_end', turn: 't1', outcome: 'completed' });

  const h2 = harness();
  h2.instance.send({ turnId: 't2', text: 'hi' });
  h2.emit({ type: 'text', turn: 't2', delta: 'Part 1. ' });
  assert.deepEqual(h2.texts(), ['Part 1. ']);
  const a1 = h2.instance.append!({ turnId: 't2', text: 'more' });
  h2.resolveAppend();
  await a1;
  h2.emit({ type: 'text', turn: 't2', delta: 'Part 2.' });
  assert.deepEqual(h2.texts(), ['Part 1. ', 'Part 2.']);
  h2.emit({ type: 'turn_end', turn: 't2', outcome: 'completed' });
});

test('preserves NO_REPLY when append is rejected and falls back if later segment emits only thinking', async () => {
  const h = harness();
  h.instance.send({ turnId: 't1', text: 'msg1' });
  h.emit({ type: 'text', turn: 't1', delta: 'NO_REPLY' });
  const a1 = h.instance.append!({ turnId: 't1', text: 'msg2' });
  h.rejectAppend(new Error('refused'));
  await assert.rejects(a1, /refused/);
  h.emit({ type: 'turn_end', turn: 't1', outcome: 'completed' });
  assert.deepEqual(h.texts(), ['NO_REPLY']);

  const h2 = harness();
  h2.instance.send({ turnId: 't2', text: 'msg1' });
  h2.emit({ type: 'text', turn: 't2', delta: 'NO_REPLY' });
  const a2 = h2.instance.append!({ turnId: 't2', text: 'msg2' });
  h2.resolveAppend();
  await a2;
  h2.emit({ type: 'thinking', turn: 't2', delta: 'nothing to add' });
  h2.emit({ type: 'turn_end', turn: 't2', outcome: 'completed' });
  assert.deepEqual(h2.texts(), ['NO_REPLY']);

  const h3 = harness();
  h3.instance.send({ turnId: 't3', text: 'msg1' });
  h3.emit({ type: 'text', turn: 't3', delta: 'NO_REPLY' });
  const a3 = h3.instance.append!({ turnId: 't3', text: 'msg2' });
  h3.resolveAppend();
  await a3;
  h3.emit({ type: 'turn_end', turn: 't3', outcome: 'canceled' });
  assert.deepEqual(h3.texts(), []);
});

test('adapter-agy end-to-end drops leading NO_REPLY across supersedes and settles double NO_REPLY silently', async (t) => {
  const dir = testDirectory('hostlet-agy-append-silence-');
  const scriptPath = join(dir, 'fake-agy-silence.mjs');
  const script = `
import { createInterface } from 'node:readline';
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\\n');
const update = (sessionId, sessionUpdate, text) =>
  send({ method: 'session/update', params: { sessionId, update: { sessionUpdate, content: { type: 'text', text } } } });
const pending = new Map();
let seq = 0;
createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  if (method === 'initialize') return send({ id, result: { protocolVersion: 1, agentCapabilities: {} } });
  if (method === 'session/new') return send({ id, result: { sessionId: 'sess-' + (++seq) } });
  if (method !== 'session/prompt') return send({ id, result: {} });
  const sid = params.sessionId;
  const text = params.prompt?.[0]?.text ?? '';
  const prev = pending.get(sid);
  if (prev) {
    pending.delete(sid);
    send({ id: prev.id, result: { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 } } });
    if (text.includes('!final-public')) {
      setTimeout(() => {
        update(sid, 'agent_thought_chunk', 'Ready to answer.');
        update(sid, 'agent_message_chunk', 'Final public answer.');
        send({ id, result: { stopReason: 'end_turn', usage: { inputTokens: 20, outputTokens: 5, totalTokens: 25 } } });
      }, 20);
    } else if (text.includes('!second-silent')) {
      setTimeout(() => {
        update(sid, 'agent_thought_chunk', 'Still waiting.');
        update(sid, 'agent_message_chunk', 'NO_REPLY\\n');
        pending.set(sid, { id });
      }, 20);
    } else if (text.includes('!final-silent')) {
      setTimeout(() => {
        update(sid, 'agent_thought_chunk', 'Nothing to say.');
        update(sid, 'agent_message_chunk', 'NO_REPLY\\n');
        send({ id, result: { stopReason: 'end_turn', usage: { inputTokens: 20, outputTokens: 2, totalTokens: 22 } } });
      }, 20);
    }
    return;
  }
  update(sid, 'agent_thought_chunk', 'Initial silent thought.');
  update(sid, 'agent_message_chunk', 'NO_REPLY\\n');
  pending.set(sid, { id });
});
`;
  writeFileSync(scriptPath, script, { mode: 0o755 });
  const cmd = `"${process.execPath}" "${scriptPath}"`;

  const host = await testHost();
  t.after(() => host.close());
  const member = host.members.save({ name: 'Gemini', handle: 'gemini', adapter: 'agy', options: { command: cmd } });

  // Case 1: NO_REPLY -> append(NO_REPLY) -> append(Final public answer.)
  const topic1 = host.topics.create({ title: 'Leading NO_REPLY before public reply' }).id;
  const m1 = host.say(topic1, `${mention(member.handle)} first`).message;
  await until(() => !!host.a2a.turns(topic1)[0]?.trace?.parts.some((p) => p.type === 'thinking' && p.text.includes('Initial silent thought')), 'prompt 1 thought');
  const m2 = host.a2a.send({ topicId: topic1, from: { kind: 'member', id: 'owner' }, replyTo: m1.id, content: `${mention(member.handle)} !second-silent` }).message;
  await until(() => !!host.a2a.turns(topic1)[0]?.trace?.delivered.includes(m2.id)
    && !!host.a2a.turns(topic1)[0]?.trace?.parts.some((p) => p.type === 'thinking' && p.text.includes('Still waiting')), 'prompt 2 accepted and thought');
  const m3 = host.a2a.send({ topicId: topic1, from: { kind: 'member', id: 'owner' }, replyTo: m1.id, content: `${mention(member.handle)} !final-public` }).message;
  await until(() => !!host.a2a.turns(topic1)[0]?.endedAt, 'topic1 turn to finish');
  const [turn1] = host.a2a.turns(topic1);
  assert.equal(turn1!.status, 'completed');
  const reply1 = host.messages.get(turn1!.replyId)!;
  assert.equal(reply1.content, 'Final public answer.');
  assert.deepEqual(reply1.read, [m1.id, m2.id, m3.id]);

  // Case 2: NO_REPLY -> append(NO_REPLY) -> one empty reply for both inputs
  const topic2 = host.topics.create({ title: 'Double NO_REPLY stays silent' }).id;
  const s1 = host.say(topic2, `${mention(member.handle)} first silent`).message;
  await until(() => !!host.a2a.turns(topic2)[0]?.trace?.parts.some((p) => p.type === 'thinking' && p.text.includes('Initial silent thought')), 'topic2 prompt 1 thought');
  const s2 = host.a2a.send({ topicId: topic2, from: { kind: 'member', id: 'owner' }, replyTo: s1.id, content: `${mention(member.handle)} !final-silent` }).message;
  await until(() => !!host.a2a.turns(topic2)[0]?.endedAt, 'topic2 turn to finish');
  const [turn2] = host.a2a.turns(topic2);
  assert.equal(turn2!.status, 'completed');
  assert.equal(host.messages.get(turn2!.replyId)?.content, '');
  assert.deepEqual(turn2!.trace?.read, [s1.id, s2.id]);
});
