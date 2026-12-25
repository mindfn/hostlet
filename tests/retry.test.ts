import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { get, type IncomingMessage } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { json } from 'node:stream/consumers';
import { test } from 'node:test';
import type { LiveTurn, QueuedRetry, TurnRecord, Unread } from '../src/core/a2a.ts';
import type { InstanceContext, Message, Part, TurnInput } from '../src/core/types.ts';
import { echoAdapter } from './fixtures/echo-adapter.ts';
import type { Plugin } from '../src/runtime/runtime.ts';
import { Phase } from '../src/sdk/hooks.ts';
import { checkUsageSummary, mention, onPhase, testHost, until } from './helpers.ts';

type Host = Awaited<ReturnType<typeof testHost>>;
const owner = { kind: 'member', id: 'owner' } as const;
const postRetry = (t: Host, topicId: string, replyId: string, turnId = t.messages.stored(replyId)?.turnId ?? 'missing') =>
  fetch(`${t.host.url}/api/topics/${topicId}/turns/${replyId}/retry`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ turnId }),
  });

type ControlledCall = { input: TurnInput; emit: InstanceContext['emit'] };
function controlledTurns(calls: ControlledCall[], appended: TurnInput[] = []): Plugin {
  return {
    name: 'controlled-retry-adapter',
    start(ctx) {
      ctx.implement('adapter', { name: 'controlled', adapter: {
        ...echoAdapter,
        open(ctx) {
          return {
            ...echoAdapter.open(ctx),
            send(input) { calls.push({ input, emit: ctx.emit }); },
            async append(input) { appended.push(input); },
          };
        },
      } });
    },
  };
}
function endTurn({ input, emit }: ControlledCall, outcome: 'completed' | 'canceled' | 'failed', text: string) {
  emit({ type: 'text', turn: input.turnId, delta: text });
  emit({ type: 'turn_end', turn: input.turnId, outcome, ...(outcome === 'completed' ? {} : { error: 'test interruption' }) });
}

test('a failed mixed batch retains both items and a partial replay never repeats the exact claim', async (t) => {
  const calls: ControlledCall[] = [];
  const lab = await testHost(undefined, [controlledTurns(calls)]);
  t.after(() => lab.close());
  const member = lab.members.save({ name: 'Ann', handle: 'ann', adapter: 'controlled' });
  const topicId = lab.topics.create({ title: 'one timeline' }).id;
  const { a2a, messages } = lab;
  const pending = () => a2a.pending({ topicId, memberId: member.id }).map(({ messageId }) => messageId);
  const ended: string[][] = [];
  onPhase(lab.pluginContext, Phase.TURN_ENDED, () => { ended.push(pending()); });
  const send = (content: string, replyTo?: string) => a2a.send({ topicId, from: owner, content, replyTo, targets: replyTo ? [member.id] : [] }).message;
  a2a.hold(true);
  const a = send('floor A'), b = send('floor B');
  const one = send('first instruction', a.id), two = send('second instruction', b.id);
  a2a.hold(false);
  await until(() => calls.length === 1, 'first delivery');
  assert.deepEqual(pending(), [one.id, two.id]);
  endTurn(calls[0]!, 'failed', 'failed before any claim');
  const failed = a2a.turns(topicId)[0]!;
  assert.deepEqual(messages.get(failed.replyId)!.read, []);
  assert.deepEqual(ended, [[one.id, two.id]]);
  assert.deepEqual(a2a.unread(topicId), []);
  await lab.instances.seal(topicId, member.id);
  a2a.retry(topicId, failed.replyId, failed.id);
  await until(() => calls.length === 2, 'both inputs retried');
  assert.match(calls[1]!.input.text, /first instruction[\s\S]*second instruction/);
  const claim = a2a.send({ topicId, from: { kind: 'member', id: member.id }, replyTo: two.id, content: 'completed B', targets: [] }).message;
  assert.deepEqual(claim.read, [two.id]);
  assert.deepEqual(pending(), [one.id]);
  const live = a2a.live(topicId)[0]!;
  assert.deepEqual(live.delivered, [one.id, two.id]);
  assert.deepEqual(live.unclaimed, [one.id]);
  endTurn(calls[1]!, 'failed', 'failed on A');
  assert.deepEqual(ended[1], [one.id]);
  assert.deepEqual(a2a.turns(topicId)[0]!.trace?.read, [two.id]);
  assert.deepEqual(messages.get(failed.replyId)!.read, []);
  await lab.instances.seal(topicId, member.id);
  a2a.retry(topicId, failed.replyId, live.turnId);
  await until(() => calls.length === 3, 'only A retried');
  assert.match(calls[2]!.input.text, /first instruction/);
  assert.doesNotMatch(calls[2]!.input.text, /second instruction|defer_message/);
  endTurn(calls[2]!, 'completed', 'finished');
  assert.deepEqual(ended[2], []);
  assert.deepEqual(messages.get(failed.replyId)!.read, [one.id]);
  assert.equal(messages.readBy(two.id)?.id, claim.id);
});

for (const mode of ['ordinary', 'restart', 'retry', 'read now'] as const) {
  test(`explicit deferral survives another input failing and returns only to ordinary delivery (${mode})`, async (t) => {
    const calls: ControlledCall[] = [];
    let lab = await testHost(undefined, [controlledTurns(calls)]);
    t.after(() => lab.close());
    const member = lab.members.save({ name: 'Ann', handle: 'ann', adapter: 'controlled' });
    const topicId = lab.topics.create({ title: 'defer then fail' }).id;
    const send = (content: string, thread?: string) => lab.a2a.send({
      topicId, from: owner, content, replyTo: thread, targets: thread ? [member.id] : [],
    }).message;
    lab.a2a.hold(true);
    const a = send('work A', send('head A').id);
    const b = send('work B', send('head B').id);
    lab.a2a.hold(false);
    await until(() => calls.length === 1, 'mixed batch');
    lab.a2a.defer(topicId, member.id, [b.id]);
    assert.deepEqual(lab.a2a.turns(topicId)[0]!.trace?.deferred, [b.id]);
    if (mode !== 'ordinary') lab.a2a.hold(true);
    endTurn(calls[0]!, mode === 'read now' ? 'canceled' : 'failed', 'did not finish A');
    const first = lab.a2a.turns(topicId).find(({ id }) => id === calls[0]!.input.turnId)!;
    assert.deepEqual(first.trace?.delivered, [a.id, b.id]);
    assert.deepEqual(first.trace?.deferred, [b.id]);
    assert.deepEqual(first.trace?.read, []);
    if (mode === 'restart') {
      const home = lab.home;
      await lab.close(true);
      lab = await testHost(home, [controlledTurns(calls)]);
    }
    if (mode === 'retry' || mode === 'read now') {
      if (mode === 'retry') lab.a2a.retry(topicId, first.replyId, first.id);
      else await lab.a2a.readNow(topicId, member.id);
      lab.a2a.hold(false);
      await until(() => calls.length === 2, 'recover A alone');
      assert.deepEqual(lab.a2a.live(topicId)[0]!.delivered, [a.id]);
      assert.ok(!calls[1]!.input.text.includes('work B'));
      endTurn(calls[1]!, 'completed', 'A done');
    }
    const count = mode === 'retry' || mode === 'read now' ? 3 : 2;
    await until(() => calls.length === count, 'ordinary turn for B');
    const next = lab.a2a.live(topicId)[0]!;
    assert.deepEqual(next.delivered, [b.id]);
    assert.equal(next.replyTo, b.id);
    assert.notEqual(next.messageId, first.replyId);
    endTurn(calls.at(-1)!, 'completed', 'B done');
    assert.deepEqual(lab.a2a.pending({ topicId, memberId: member.id }).map(({ messageId }) => messageId), count === 2 ? [a.id] : []);
  });
}

test('Echo emits retry text in order when the event loop is delayed', async () => {
  const chunks: string[] = [];
  const finished = Promise.withResolvers<void>();
  const instance = echoAdapter.open({
    topicId: 'echo-retry',
    member: { id: 'ann', kind: 'agent', name: 'Ann', handle: 'ann', adapter: 'echo', options: {}, enabled: true },
    log() {},
    emit(event) {
      if (event.type === 'text') chunks.push(event.delta);
      if (event.type === 'turn_end') finished.resolve();
    },
  });
  await instance.start({ cwd: process.cwd(), opening: true, mcpServers: [], options: {} });
  const retry = '[系统] 上一轮未能完成（原因：按要求失败），请接着刚才中断的地方继续完成，不要重复已经完成的部分。';
  const delay = new Int32Array(new SharedArrayBuffer(4));
  // An older timer for the second chunk's interval can drain that timer list first.
  setTimeout(() => {}, 30);
  Atomics.wait(delay, 0, 0, 22);
  instance.send({ turnId: 'echo-retry', text: retry });
  Atomics.wait(delay, 0, 0, 76);
  await finished.promise;
  assert.equal(chunks.join(''), `Ann 收到：${retry}`);
});

test('a dispatched failure continues the same session and leaves its retry in the same floor', async () => {
  const relayCalls: ControlledCall[] = [];
  const t = await testHost(undefined, [controlledTurns(relayCalls)]);
  const topic = t.topics.create({ title: 'continue in place' });
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const relay = t.members.save({ name: 'Relay', handle: 'relay', adapter: 'controlled' });
  const head = t.a2a.send({ topicId: topic.id, from: owner, content: 'floor head', targets: [] }).message;
  const under = t.a2a.send({ topicId: topic.id, from: owner, content: 'one floor', targets: [], replyTo: head.id }).message;
  const sent = t.a2a.send({
    topicId: topic.id, from: { kind: 'member', id: relay.id }, content: 'ORIGINAL REQUEST\n!say partial work\n!tool\n!fail',
    targets: [ann.id], replyTo: under.id,
  }).message;
  const annTurns = () => t.a2a.turns(topic.id).filter((turn) => turn.memberId === ann.id);
  await until(() => annTurns()[0]?.status === 'failed', 'the original turn to fail after dispatch');
  const [failed] = annTurns();
  assert.ok(failed!.dispatchedAt);
  assert.ok(failed!.sessionId);
  assert.equal(failed!.depth, 1);
  const initial = t.messages.get(failed!.replyId)!;
  assert.deepEqual(initial.terminal, { status: 'failed', reason: failed!.error });
  const intervening = t.a2a.send({ topicId: topic.id, from: owner, content: 'after the failed reply', replyTo: sent.id, targets: [] }).message;
  const response = await postRetry(t, topic.id, failed!.replyId, failed!.id);
  assert.equal(response.status, 200);
  const { mode, turn } = await response.json() as { mode: string; turn: LiveTurn };
  assert.equal(mode, 'continue');
  assert.equal(turn.messageId, failed!.replyId);
  assert.notEqual(turn.turnId, failed!.id);
  assert.deepEqual(turn.parts, initial.parts);
  assert.equal(turn.replyTo, sent.id);
  assert.equal(turn.thread, head.id);
  assert.deepEqual(turn.read, [sent.id]);
  assert.equal(turn.depth, 1);
  await until(() => annTurns()[0]?.status === 'completed', 'the retry to finish');
  const [retried] = annTurns();
  assert.equal(retried!.sessionId, failed!.sessionId);
  const retryInput = `[系统] 上一轮未能完成（原因：${failed!.error}），请接着刚才中断的地方继续完成，不要重复已经完成的部分。`;
  assert.equal(t.turnInput(retried), retryInput);
  assert.equal(retried!.depth, failed!.depth);
  const retryText = `Ann 收到：${retryInput}`;
  const retryParts = [{ type: 'text', text: retryText }];
  assert.deepEqual(failed!.trace?.parts.filter((part) => part.type !== 'tool'), initial.parts);
  assert.deepEqual(initial.steps, { count: 1, tools: 1, failed: 0 });
  assert.equal(failed!.trace?.parts.some((part) => part.type === 'tool'), true);
  assert.deepEqual(retried!.trace?.parts, retryParts, 'the retry trace records only this attempt, in order');
  const history = t.messages.page(topic.id);
  assert.deepEqual(history.filter((m) => m.from.id === owner.id).map((m) => m.id), [head.id, under.id, intervening.id]);
  assert.ok(!history.some((m) => m.from.kind === 'system'));
  assert.equal(retried!.replyId, failed!.replyId);
  const reply = t.messages.get(retried!.replyId)!;
  assert.equal(reply.seq, initial.seq);
  assert.equal(reply.createdAt, initial.createdAt);
  assert.equal(reply.terminal, undefined);
  assert.equal(reply.replyTo, sent.id);
  assert.equal(reply.thread, head.id);
  assert.deepEqual(reply.read, [sent.id]);
  assert.equal(reply.content, `partial work\n\n${retryText}`, 'the original reply appends the retry text in order');
  assert.deepEqual(reply.parts, [...initial.parts, ...retryParts]);
  assert.deepEqual(history.filter((m) => m.from.id === ann.id).map((m) => m.id), [reply.id]);
  const detail = await fetch(`${t.host.url}/api/topics/${topic.id}/turns?memberId=${ann.id}&detail=true`);
  const attempts = await detail.json() as { id: string; replyId: string; trace: { parts: unknown[] }; live?: LiveTurn }[];
  assert.deepEqual(attempts.map((a) => [a.id, a.replyId, a.trace.parts.length]), [[retried!.id, reply.id, 1], [failed!.id, reply.id, failed!.trace!.parts.length]]);
  await checkUsageSummary(t.host.url, topic.id, [failed!, retried!]);
  // The reconnect snapshot reads the channel directly. Skip indexing the synthetic history.
  await t.host.runtime.unload('memory');
  const published = Array.from({ length: 210 }, (_, index) =>
    t.messages.publish({ topicId: topic.id, from: owner, content: 'While disconnected ' + index }));
  const deleted = t.messages.publish({ topicId: topic.id, from: owner, content: 'Deleted while disconnected' });
  t.messages.remove(deleted.id, owner.id);
  const hidden = t.messages.publish({ topicId: topic.id, from: owner, visibility: [], content: 'Private' });
  // Reconnect on a fresh socket. The synchronous history fixture can outlive an idle fetch connection.
  const responseState = await new Promise<IncomingMessage>((resolve, reject) => {
    get(`${t.host.url}/api/topics/${topic.id}/state?from=${initial.seq}`, { agent: false }, resolve).once('error', reject);
  });
  assert.equal(responseState.statusCode, 200);
  const snapshot = await json(responseState) as { messages: Message[]; live: LiveTurn[]; through: number };
  assert.equal(snapshot.through, hidden.seq);
  assert.deepEqual(snapshot.messages.map((m) => m.id), [reply.id, intervening.id, ...published.map((m) => m.id)]);
  assert.equal(snapshot.messages[0]?.turnId, retried!.id);
  assert.equal(snapshot.messages[0]?.terminal, undefined);
  assert.ok(!snapshot.live.some((item) => item.messageId === reply.id));
  const log = readFileSync(join(t.home, 'logs', 'host.log'), 'utf8');
  assert.ok(log.includes(`turn failed: topic=${topic.id} member=Ann reply=${failed!.replyId} dispatched=true reason=${failed!.error}`));
  await t.close();
});

test('before dispatch, retry replays all the original read messages in order', async () => {
  let fail = true;
  const t = await testHost(undefined, [{
    name: 'fail-once-before-dispatch',
    start(ctx) {
      ctx.use({
        phase: Phase.TURN_INIT,
        handle() {
          if (!fail) return;
          fail = false;
          throw new Error('failed before the instance was called');
        },
        get: () => ({ title: 'test fail once before dispatch' }),
      });
    },
  }]);
  const topic = t.topics.create({ title: 'replay a batch' });
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  t.a2a.hold(true);
  t.a2a.send({ topicId: topic.id, from: owner, content: 'EARLIER CONTEXT', targets: [] });
  const one = t.say(topic.id, `${mention('ann')} FIRST REQUEST`).message;
  const two = t.say(topic.id, `${mention('ann')} SECOND REQUEST`).message;
  t.a2a.hold(false);
  await until(() => t.a2a.turns(topic.id)[0]?.status === 'failed', 'the hook to stop the original turn before dispatch');
  const [failed] = t.a2a.turns(topic.id);
  assert.equal(failed!.dispatchedAt, null);
  assert.equal(failed!.sessionId, null);
  assert.equal(t.instances.session(topic.id, ann.id), undefined);
  assert.deepEqual(t.messages.get(failed!.replyId)!.read, []);
  assert.deepEqual(failed!.trace?.delivered, [one.id, two.id]);
  assert.deepEqual(failed!.trace?.read, []);
  assert.deepEqual(t.a2a.pending({ topicId: topic.id, memberId: ann.id }).map(({ messageId }) => messageId), [one.id, two.id]);
  assert.deepEqual(t.a2a.unread(topic.id), []);
  assert.equal(t.a2a.retry(topic.id, failed!.replyId, failed!.id).mode, 'replay');
  await until(() => t.a2a.turns(topic.id)[0]?.status === 'completed', 'the replay to finish');
  const [replayed] = t.a2a.turns(topic.id);
  const replayedInput = t.turnInput(replayed);
  assert.match(replayedInput, /\n---\n\n\[系统\] 上一轮未能完成（原因：failed before the instance was called）[\s\S]*FIRST REQUEST[\s\S]*SECOND REQUEST/);
  assert.doesNotMatch(replayedInput, /EARLIER CONTEXT/, 'a replay does not project an ordinary background window');
  assert.equal(replayedInput.match(/FIRST REQUEST/g)?.length, 1);
  assert.equal(replayedInput.match(/SECOND REQUEST/g)?.length, 1);
  assert.equal(replayed!.replyId, failed!.replyId);
  assert.equal(t.messages.page(topic.id).length, 4, 'one reply to the three original posts');
  await t.close();
});

test('after sealing a session, retry replays the original request into a new one', async () => {
  const t = await testHost();
  const topic = t.topics.create({ title: 'replay after seal' });
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const { message } = t.say(topic.id, `${mention('ann')} REPEAT THIS REQUEST\n!tool\n!fail`);
  await until(() => t.a2a.turns(topic.id)[0]?.status === 'failed', 'the original turn to fail');
  const [failed] = t.a2a.turns(topic.id);
  assert.ok(failed!.dispatchedAt);
  await t.instances.seal(topic.id, ann.id);
  assert.equal(t.a2a.retry(topic.id, failed!.replyId, failed!.id).mode, 'replay');
  await until(() => t.a2a.turns(topic.id).length === 2 && t.a2a.turns(topic.id)[0]?.status === 'failed', 'the replay to reach the same failure');
  const [retried] = t.a2a.turns(topic.id);
  assert.ok(retried!.dispatchedAt);
  assert.notEqual(retried!.sessionId, failed!.sessionId);
  assert.match(t.turnInput(retried), /\[你所在的主题\][\s\S]*\n---\n\n\[系统\] 上一轮未能完成[\s\S]*REPEAT THIS REQUEST/);
  assert.deepEqual(t.messages.get(retried!.replyId)!.read, []);
  assert.deepEqual(retried!.trace?.delivered, [message.id]);
  assert.equal(retried!.replyId, failed!.replyId);
  assert.deepEqual(t.messages.page(topic.id).map((m) => m.id), [message.id, failed!.replyId]);
  const reply = t.messages.get(retried!.replyId)!;
  assert.deepEqual(reply.steps, { count: 2, tools: 2, failed: 0 });
  const detailed = await (await fetch(`${t.host.url}/api/topics/${topic.id}/messages/${reply.id}`)).json() as Message;
  assert.equal(detailed.parts.filter((p) => p.type === 'tool' && p.id === 't1').length, 2, 'adapter tool IDs can repeat on the next attempt');
  const staleRetry = await postRetry(t, topic.id, failed!.replyId, failed!.id);
  assert.equal(staleRetry.status, 409);
  assert.equal(t.a2a.turns(topic.id).length, 2, 'a duplicate request cannot retry the new failure');
  await t.close();
});

test('a pending control message stays hidden in stream and processing snapshots across a card and tools', async () => {
  const calls: ControlledCall[] = [];
  const t = await testHost(undefined, [controlledTurns(calls)]);
  t.config.set('settings', 'a2a.autoAllow', false);
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'controlled' });
  const topic = t.topics.create({ title: 'Numbered message snapshots' });
  const pushes: string[] = [];
  const stopWatching = ['turn.stream', 'message.changed'].map((name) =>
    t.watchPush(name, (frame) => pushes.push(JSON.stringify(frame))));
  const input = t.say(topic.id, `${mention('ann')} check`).message;
  await until(() => calls.length === 1, 'first call');
  const { input: { turnId: turn }, emit } = calls[0]!;
  const id = t.a2a.live(topic.id)[0]!.messageId;
  const path = `${t.host.url}/api/topics/${topic.id}`;
  const replyTexts = (parts: Part[]) => parts.flatMap((part) => part.type === 'text' ? [part.text] : []);
  emit({ type: 'text', turn, message: 'partial', delta: 'Earlier answer.' });
  emit({ type: 'text', turn, message: 'final', delta: '  NO_' });
  emit({ type: 'tool', turn, id: 'check', phase: 'start', name: 'Check' });
  emit({ type: 'ask', turn, askId: 'approval', title: 'Allow check?', options: [{ id: 'yes', label: 'Yes' }] });
  const cards = t.host.runtime.get('cards');
  const answered = cards.answer(id, owner.id, { ask: 'approval', rev: 0, picked: ['yes'] });
  assert.deepEqual(replyTexts(answered.parts), ['Earlier answer.', '']);
  emit({ type: 'thinking', turn, delta: 'Native thinking' });
  emit({ type: 'text', turn, message: 'final', delta: 'REPLY\n' });
  emit({ type: 'tool', turn, id: 'check', phase: 'end', output: 'done' });

  const state = await (await fetch(path + '/state?from=1')).json() as { live: LiveTurn[]; messages: Message[] };
  const [detail] = await (await fetch(path + '/turns?detail=true')).json() as (TurnRecord & { reply: Message; live: LiveTurn })[];
  assert.deepEqual(state.messages.map((message) => message.id), [input.id]);
  for (const parts of [state.live[0]!.parts, detail!.live.parts, detail!.trace!.parts, detail!.reply.parts]) {
    assert.deepEqual(replyTexts(parts), ['Earlier answer.', '', '']);
  }
  assert.deepEqual(state.live[0]!.read, [input.id]);
  emit({ type: 'turn_end', turn, outcome: 'completed' });

  const reply = t.messages.get(id)!;
  assert.equal(reply.content, 'Earlier answer.');
  assert.deepEqual(reply.read, [input.id]);
  assert.deepEqual(reply.parts.map((part) => part.type), ['text', 'card']);
  assert.deepEqual(reply.steps, { count: 2, tools: 1, failed: 0 });
  assert.ok(reply.parts.some((part) => part.type === 'card' && part.state === 'answered' && part.answer?.by === owner.id));
  const traceParts = t.a2a.turns(topic.id)[0]?.trace?.parts ?? [];
  assert.deepEqual(traceParts.map((part) => part.type), ['text', 'tool', 'card', 'thinking']);
  assert.ok(traceParts.some((part) => part.type === 'tool' && part.status === 'done' && part.output === 'done'));
  assert.deepEqual((await (await fetch(`${path}/messages/${id}`)).json() as Message).parts, traceParts);
  assert.doesNotMatch(pushes.join('\n'), /NO_|REPLY/);
  assert.doesNotMatch(readFileSync(join(topic.dir, 'channel.jsonl'), 'utf8'), /NO_|REPLY/);
  stopWatching.forEach((stop) => stop());
  await t.close();
});

test('the last native message, the turn outcome and legacy text presentation decide silence', async () => {
  const calls: ControlledCall[] = [];
  const t = await testHost(undefined, [controlledTurns(calls)]);
  t.members.save({ name: 'Ann', handle: 'ann', adapter: 'controlled' });
  const scenarios: {
    title: string; before?: string; next: string; firstId?: string; lastId?: string;
    split?: boolean; outcome?: 'failed' | 'canceled'; expected: string;
  }[] = [
    { title: 'earlier standalone marker', before: 'NO_REPLY', next: 'The final answer.', firstId: 'first', lastId: 'last', expected: 'NO_REPLY\n\nThe final answer.' },
    { title: 'later empty message', before: 'NO_REPLY', next: '', firstId: 'first', lastId: 'last', split: true, expected: 'NO_REPLY' },
    { title: 'same message across thinking', before: 'Earlier answer.', next: 'NO_REPLY', firstId: 'same', lastId: 'same', split: true, expected: 'Earlier answer.\n\nNO_REPLY' },
    { title: 'completed prefix', next: 'NO_RE', lastId: 'last', expected: 'NO_RE' },
    { title: 'failed marker', before: 'Earlier answer.', next: 'NO_REPLY', firstId: 'first', lastId: 'last', outcome: 'failed', expected: 'Earlier answer.\n\nNO_REPLY' },
    { title: 'canceled marker', before: 'Earlier answer.', next: 'NO_REPLY', firstId: 'first', lastId: 'last', outcome: 'canceled', expected: 'Earlier answer.\n\nNO_REPLY' },
    { title: 'legacy whole turn', before: 'Earlier answer.', next: 'NO_REPLY', split: true, expected: 'Earlier answer.' },
    { title: 'trailing standalone line', next: 'One answer.\r\n  NO_REPLY  \r\n', lastId: 'last', expected: 'One answer.' },
    { title: 'leading marker is literal', next: 'NO_REPLY\n\nAppend output.', expected: 'NO_REPLY\n\nAppend output.' },
    { title: 'interior marker is literal', next: 'A sample.\nNO_REPLY\nContinue.', expected: 'A sample.\nNO_REPLY\nContinue.' },
    { title: 'failed trailing line is literal', next: 'Some output.\nNO_REPLY', outcome: 'failed', expected: 'Some output.\nNO_REPLY' },
    { title: 'legacy keeps paragraph breaks', before: 'NO_', next: 'REPLY', split: true, expected: 'NO_\n\nREPLY' },
  ];
  for (const { title, before, next, firstId, lastId, split, outcome = 'completed', expected } of scenarios) {
    const topic = t.topics.create({ title });
    const last = calls.length;
    const input = t.say(topic.id, `${mention('ann')} check`).message;
    await until(() => calls.length > last, title);
    const { input: { turnId: turn }, emit } = calls[last]!;
    if (before) emit({ type: 'text', turn, message: firstId, delta: before });
    if (split) emit({ type: 'thinking', turn, delta: 'Thinking' });
    if (lastId) emit({ type: 'text', turn, message: lastId, delta: '' });
    emit({ type: 'text', turn, message: lastId, delta: next });
    emit({ type: 'turn_end', turn, outcome });
    const saved = t.messages.page(topic.id).at(-1)!;
    assert.equal(saved.status, outcome, title);
    assert.equal(saved.content, expected, title);
    assert.deepEqual(saved.read, outcome === 'completed' ? [input.id] : [], title);
    const traceParts = t.a2a.turns(topic.id)[0]?.trace?.parts ?? [];
    assert.deepEqual(traceParts.filter((part) => part.type !== 'thinking' && part.type !== 'tool'), saved.parts, title);
    if (split) assert.deepEqual(saved.steps, { count: 1, tools: 0, failed: 0 }, title);
  }
  await t.close();
});

test('a trailing control line omits the default reply after all inputs were claimed', async (test) => {
  const calls: ControlledCall[] = [];
  const t = await testHost(undefined, [controlledTurns(calls)]);
  test.after(() => t.close());
  const topic = t.topics.create({ title: 'Inputs answered separately' });
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'controlled' });
  const input = t.say(topic.id, mention('ann') + ' A question').message;
  await until(() => calls.length === 1, 'Ann to receive the question');
  const { input: { turnId: turn }, emit } = calls[0]!;
  const placeholder = t.a2a.live(topic.id)[0]!.messageId;
  const answer = t.a2a.send({
    topicId: topic.id, from: { kind: 'member', id: ann.id }, replyTo: input.id, targets: [], content: 'Independent answer',
  }).message;

  emit({ type: 'text', turn, delta: 'The independent reply is done.' });
  emit({ type: 'thinking', turn, delta: 'Closing' });
  emit({ type: 'text', turn, delta: 'NO_REPLY' });
  emit({ type: 'turn_end', turn, outcome: 'completed' });

  assert.equal(t.messages.get(placeholder), undefined);
  assert.deepEqual(t.messages.page(topic.id).map((msg) => msg.id), [input.id, answer.id]);
  assert.equal(t.messages.readBy(input.id)?.id, answer.id);
  const record = t.a2a.turns(topic.id)[0]!;
  assert.equal(record.replyId, answer.id);
  assert.equal(record.status, 'completed');
  assert.ok(record.trace!.parts.some((part) => part.type === 'thinking' && part.text === 'Closing'));
});

test('quiet retries keep the original body and tools, and late adapter events cannot affect them', async () => {
  const calls: ControlledCall[] = [];
  const t = await testHost(undefined, [controlledTurns(calls)]);
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'controlled' });
  const destination = t.topics.create({ title: 'Destination' });
  const destHead = t.messages.publish({ topicId: destination.id, from: owner, content: 'Destination discussion' });
  for (const [quiet, message] of [['', undefined], ['NO_REPLY', undefined], ['NO_REPLY', 'repeated-message']] as const) {
    const topic = t.topics.create({ title: `quiet retry: ${message ?? (quiet || 'empty')}` });
    const start = calls.length;
    const visibility = [owner.id, ann.id];
    const sent = t.a2a.send({ topicId: topic.id, from: owner, content: 'finish this', targets: [ann.id], visibility }).message;
    await until(() => calls.length > start, 'first call');
    const { input: { turnId: first }, emit } = calls[start]!;
    emit({ type: 'text', turn: first, message, delta: 'body from the first attempt' });
    const relayed = t.a2a.send({
      topicId: destination.id, replyTo: destHead.id, fromTopic: topic.id, from: { kind: 'member', id: ann.id },
      content: 'Details for the other topic', summary: 'inline handoff', targets: [owner.id],
    }).message;
    emit({ type: 'tool', turn: first, id: 'tool', phase: 'start', name: 'first-tool' });
    emit({ type: 'tool', turn: first, id: 'tool', phase: 'end', output: 'first-result' });
    emit({ type: 'turn_end', turn: first, outcome: 'canceled', error: 'interrupted midway' });
    const [initial] = t.a2a.turns(topic.id);
    const prior = t.messages.forMember(owner.id).get(initial!.replyId)!;
    assert.deepEqual(prior.terminal, { status: 'canceled', reason: 'interrupted midway' });
    assert.deepEqual(prior.parts.map((part) => part.type), ['text', 'reference']);
    assert.deepEqual(prior.steps, { count: 1, tools: 1, failed: 0 });
    assert.deepEqual(initial!.trace?.parts.map((part) => part.type), ['text', 'reference', 'tool']);
    assert.equal(prior.content, 'body from the first attempt');
    assert.ok(prior.parts.some((p) => p.type === 'reference' && p.dir === 'out' && p.address === `chat-${destination.id}/${relayed.id}` && p.summary === 'inline handoff'));

    const result = t.a2a.retry(topic.id, prior.id, first);
    assert.ok('turn' in result);
    const { turn } = result;
    await until(() => calls.length > start + 1, 'second call');
    assert.equal(calls[start + 1]!.emit, emit, 'both attempts use the same instance');
    emit({ type: 'text', turn: first, delta: 'stale text' });
    emit({ type: 'usage', turn: first, usage: { inputTokens: 999, contextUsed: 999, contextSize: 1000 } });
    emit({ type: 'turn_end', turn: first, outcome: 'failed', error: 'stale failure' });
    if (quiet) {
      emit({ type: 'text', turn: turn.turnId, message, delta: quiet });
      assert.deepEqual(t.a2a.live(topic.id)[0]?.parts, [...prior.parts, { type: 'text', text: '' }]);
    }
    assert.equal(t.a2a.live(topic.id)[0]?.turnId, turn.turnId);
    assert.equal(t.a2a.live(topic.id)[0]?.usage, undefined);
    emit({ type: 'turn_end', turn: turn.turnId, outcome: 'completed' });

    const reply = t.messages.forMember(owner.id).get(prior.id)!;
    assert.equal(reply.status, 'completed');
    assert.equal(reply.terminal, undefined);
    assert.equal(reply.content, prior.content);
    assert.deepEqual(reply.parts, prior.parts);
    assert.deepEqual(reply.read, [sent.id]);
    assert.deepEqual(reply.visibility, visibility);
    assert.deepEqual(t.messages.forMember(owner.id).page(topic.id).map((m) => m.id), [sent.id, prior.id]);
    assert.deepEqual(t.messages.page(topic.id).map((m) => m.id), [], 'the reply keeps its restricted visibility');
    const attempts = t.a2a.turns(topic.id);
    assert.deepEqual(attempts.map((attempt) => [attempt.id, attempt.replyId, attempt.status]), [
      [turn.turnId, prior.id, 'completed'], [first, prior.id, 'canceled'],
    ]);
    assert.deepEqual(attempts.map((attempt) => attempt.trace?.parts), [[], initial!.trace?.parts]);
  }
  await t.close();
});

test('retry of an earlier floor replays its original input in the same session and message', async () => {
  const calls: ControlledCall[] = [];
  const t = await testHost(undefined, [controlledTurns(calls)]);
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'controlled' });
  const relay = t.members.save({ name: 'Relay', handle: 'relay', adapter: 'echo' });
  const topic = t.topics.create({ title: 'Retry earlier floor' });
  const annTurns = () => t.a2a.turns(topic.id, { memberId: ann.id });
  const floor = (content: string) => t.a2a.send({ topicId: topic.id, from: owner, content, targets: [] }).message;
  const a = floor('Floor A'), b = floor('Floor B');
  const visibility = [owner.id, ann.id, relay.id];
  const originalInput = t.a2a.send({
    topicId: topic.id, from: { kind: 'member', id: relay.id }, replyTo: a.id, content: 'ORIGINAL IN FLOOR A',
    targets: [ann.id], visibility,
  }).message;
  await until(() => calls.length === 1, 'the first floor to be delivered');
  endTurn(calls[0]!, 'failed', 'partial work');
  const first = annTurns()[0]!;
  const history = t.messages.forMember(owner.id);
  const reply = history.get(first.replyId)!;
  t.a2a.send({ topicId: topic.id, from: owner, replyTo: b.id, content: 'LATER IN FLOOR B', targets: [ann.id] });
  await until(() => calls.length === 2, 'the second floor to be delivered');
  endTurn(calls[1]!, 'completed', 'other work');

  const response = await postRetry(t, topic.id, reply.id, first.id);
  assert.equal(response.status, 200);
  const { mode, turn } = await response.json() as { mode: string; turn: LiveTurn };
  assert.equal(mode, 'replay');
  assert.deepEqual([turn.messageId, turn.thread, turn.replyTo, turn.seq, turn.depth], [reply.id, a.id, originalInput.id, reply.seq, first.depth]);
  await until(() => calls.length === 3, 'the archived input to be replayed');
  assert.match(calls[2]!.input.text, /下面的消息请重新处理：[\s\S]*ORIGINAL IN FLOOR A/);
  assert.doesNotMatch(calls[2]!.input.text, /LATER IN FLOOR B/);
  endTurn(calls[2]!, 'completed', 'finished work');
  const saved = history.get(reply.id)!;
  assert.deepEqual([saved.seq, saved.createdAt, saved.visibility, saved.read, saved.content],
    [reply.seq, reply.createdAt, visibility, [originalInput.id], 'partial work\n\nfinished work']);
  assert.equal(annTurns()[0]!.sessionId, first.sessionId);
  await t.close();
});

test('busy retries are idempotent and run in FIFO order before unread messages', async () => {
  const calls: ControlledCall[] = [], appended: TurnInput[] = [];
  const t = await testHost(undefined, [controlledTurns(calls, appended)]);
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'controlled' });
  const observer = t.members.save({ name: 'Observer', handle: 'observer', adapter: 'echo' });
  const topic = t.topics.create({ title: 'Queued replies' });
  const visibility = [owner.id, ann.id];
  const floor = (content: string) => t.a2a.send({ topicId: topic.id, from: owner, content, targets: [] }).message;
  const floors = [floor('First floor'), floor('Second floor'), floor('Active floor')];
  const inputs = ['REPLAY FIRST', 'REPLAY SECOND', 'ACTIVE INPUT'];
  const replies: LiveTurn[] = [];
  for (const [index, content] of inputs.entries()) {
    t.a2a.send({
      topicId: topic.id, from: owner, replyTo: floors[index]!.id, content, targets: [ann.id],
      ...(index > 0 ? { visibility } : {}),
    });
    await until(() => calls.length === index + 1, content);
    replies.push(t.a2a.live(topic.id)[0]!);
    if (index < 2) endTurn(calls[index]!, index === 0 ? 'failed' : 'canceled', 'prior output');
  }
  const [first, second, active] = replies as [LiveTurn, LiveTurn, LiveTurn];
  const enqueue = async (turn: LiveTurn) => {
    const res = await postRetry(t, topic.id, turn.messageId, turn.turnId);
    assert.equal(res.status, 200);
    const body = await res.json() as { queued: QueuedRetry; mode: string };
    assert.equal(body.mode, 'replay');
    assert.equal(body.queued.waitingOnTurnId, active.turnId);
    return body.queued;
  };
  const state = async () => (await fetch(`${t.host.url}/api/topics/${topic.id}/state`)).json() as Promise<{
    live: LiveTurn[]; unread: Unread[]; queuedRetries: QueuedRetry[];
  }>;

  const a = await enqueue(first);
  assert.deepEqual((await state()).queuedRetries, [a]);
  assert.deepEqual(await enqueue(first), a);
  const b = await enqueue(second);
  assert.deepEqual((await state()).queuedRetries, [a, b]);
  const limited = await t.host.runtime.get('entry').invoke('channel.state', { id: topic.id }, { member: observer, topicId: topic.id }) as { queuedRetries: QueuedRetry[] };
  assert.deepEqual(limited.queuedRetries, [{ ...a, waitingOnTurnId: null }], 'the caller sees only the public queued reply, with the private blocker redacted');

  const ordinary = t.a2a.send({ topicId: topic.id, from: owner, replyTo: floors[2]!.id, content: 'ORDINARY INPUT', targets: [ann.id], visibility }).message;
  assert.ok((await state()).unread.some((item) => item.messageId === ordinary.id && item.memberId === ann.id));
  assert.deepEqual(appended, [], 'new input waits behind queued retries even for an appendable client');
  t.a2a.hold(true);
  endTurn(calls[2]!, 'completed', 'active done');
  assert.deepEqual((await state()).queuedRetries, [a, b].map((item) => ({ ...item, waitingOnTurnId: null })));
  assert.equal(calls.length, 3);
  t.a2a.hold(false);

  await until(() => calls.length === 4, 'first queued retry');
  const runningFirst = t.a2a.live(topic.id)[0]!;
  assert.equal(runningFirst.messageId, first.messageId);
  assert.match(calls[3]!.input.text, /REPLAY FIRST/);
  assert.deepEqual((await state()).queuedRetries, [{ ...b, waitingOnTurnId: runningFirst.turnId }]);
  assert.equal((await postRetry(t, topic.id, first.messageId, first.turnId)).status, 409, 'a request for the replaced attempt is stale');
  endTurn(calls[3]!, 'failed', 'second failure in the same message');
  await until(() => calls.length === 5, 'second queued retry after the first fails');
  assert.equal(t.a2a.live(topic.id)[0]!.messageId, second.messageId);
  assert.match(calls[4]!.input.text, /REPLAY SECOND/);
  assert.deepEqual((await state()).queuedRetries, []);
  endTurn(calls[4]!, 'completed', 'second done');

  await until(() => calls.length === 6, 'ordinary input after both queued retries');
  assert.match(calls[5]!.input.text, /ORDINARY INPUT/);
  endTurn(calls[5]!, 'completed', 'ordinary done');
  assert.equal((await state()).live.length, 0);
  assert.equal(t.messages.get(first.messageId)!.content, 'prior output\n\nsecond failure in the same message');
  assert.equal(t.messages.forMember(owner.id).get(second.messageId)!.content, 'prior output\n\nsecond done');
  assert.deepEqual(t.a2a.turns(topic.id).map((turn) => turn.replyId).slice(1), [second.messageId, first.messageId, active.messageId, second.messageId, first.messageId]);
  await t.close();
});

test('queued retries are removed when their reply, topic or member becomes ineligible', async (test) => {
  for (const reason of ['deleted reply', 'disabled member', 'removed member', 'changed roster', 'archived topic', 'deleted topic']) {
    await test.test(reason, async () => {
      const calls: ControlledCall[] = [];
      const t = await testHost(undefined, [controlledTurns(calls)]);
      const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'controlled' });
      const other = t.members.save({ name: 'Other', handle: 'other', adapter: 'echo' });
      const topic = t.topics.create({ title: reason });
      t.say(topic.id, `${mention('ann')} fail this`);
      await until(() => calls.length === 1, 'first delivery');
      endTurn(calls[0]!, 'failed', 'partial');
      const failed = t.a2a.turns(topic.id)[0]!;
      t.say(topic.id, `${mention('ann')} stay busy`);
      await until(() => calls.length === 2, 'blocking turn');
      assert.ok('queued' in t.a2a.retry(topic.id, failed.replyId, failed.id));
      const refreshes: unknown[] = [];
      const unwatch = t.host.runtime._listen('channel.updated', (payload) => { refreshes.push(payload); });
      if (reason === 'deleted reply') t.messages.remove(failed.replyId, owner.id);
      if (reason === 'disabled member') t.members.save({ ...ann, enabled: false });
      if (reason === 'removed member') t.members.remove(ann.id);
      if (reason === 'changed roster') t.topics.update(topic.id, { members: [other.id] });
      if (reason === 'archived topic') t.topics.archive(topic.id);
      if (reason === 'deleted topic') t.topics.remove(topic.id);
      assert.deepEqual(t.a2a.queuedRetries(topic.id, owner.id), []);
      assert.ok(refreshes.some((payload) => (payload as { topicId: string }).topicId === topic.id), 'the channel is refreshed when the queue is cleared');
      unwatch();
      if (t.a2a.live(topic.id).length) endTurn(calls[1]!, 'completed', 'busy done');
      if (reason === 'disabled member') t.members.save({ ...ann, enabled: true });
      if (reason === 'changed roster') t.topics.update(topic.id, { members: [ann.id] });
      if (reason === 'archived topic') t.topics.unarchive(topic.id);
      t.a2a.hold(false);
      assert.equal(t.a2a.turns(topic.id).length, 2);
      assert.equal(calls.length, 2);
      await t.close();
    });
  }
});

test('replay omits inputs settled by an independent reply before a failure', async () => {
  const t = await testHost();
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const topic = t.topics.create({ title: 'replay a claimed input' });
  t.a2a.hold(true);
  const first = t.say(topic.id, `${mention('ann')} ORIGINAL FIRST`).message;
  const second = t.say(topic.id, `${mention('ann')} ORIGINAL SECOND\n!ask\n!say output\n!fail`).message;
  t.config.set('settings', 'a2a.autoAllow', false);
  t.a2a.hold(false);
  const cards = t.host.runtime.get('cards');
  await until(() => cards.pending({ topicId: topic.id }).length === 1, 'first permission');
  const live = t.a2a.live(topic.id)[0]!;
  const independent = t.a2a.send({ topicId: topic.id, from: { kind: 'member', id: ann.id }, content: 'independent reply', replyTo: first.id }).message;
  cards.answer(live.messageId, owner.id, { ask: 'a1', rev: 0, picked: ['yes'] });
  await until(() => t.a2a.turns(topic.id)[0]?.status === 'failed', 'first attempt fails');
  assert.deepEqual(t.messages.get(live.messageId)!.read, []);
  assert.deepEqual(t.messages.get(independent.id)!.read, [first.id]);
  assert.deepEqual(t.a2a.turns(topic.id)[0]!.trace?.read, [first.id]);
  assert.deepEqual(t.a2a.turns(topic.id)[0]!.trace?.delivered, [first.id, second.id]);
  assert.deepEqual(t.a2a.pending({ topicId: topic.id, memberId: ann.id }).map(({ messageId }) => messageId), [second.id]);

  await t.instances.seal(topic.id, ann.id);
  assert.equal(t.a2a.retry(topic.id, live.messageId, live.turnId).mode, 'replay');
  await until(() => cards.pending({ topicId: topic.id }).length === 1, 'permission for the replay');
  const [replay] = t.a2a.turns(topic.id);
  assert.match(t.turnInput(replay), /ORIGINAL SECOND/);
  assert.deepEqual(replay!.trace?.delivered, [second.id]);
  const permission = t.messages.get(live.messageId)!.parts.findLast((part) => part.type === 'card');
  assert.ok(permission?.type === 'card' && permission.rev > 0);
  assert.throws(() => cards.answer(live.messageId, owner.id, { ask: 'a1', rev: 0, picked: ['yes'] }));
  cards.answer(live.messageId, owner.id, { ask: 'a1', rev: permission.rev, picked: ['yes'] });
  await until(() => t.a2a.turns(topic.id)[0]?.status === 'failed', 'replay fails too');
  assert.deepEqual(t.messages.get(live.messageId)!.read, []);
  assert.deepEqual(t.a2a.turns(topic.id).map((turn) => turn.trace?.read), [[], [first.id]]);
  assert.deepEqual(t.a2a.turns(topic.id).map((turn) => turn.trace?.replies),
    [[], [{ kind: 'post', messageId: independent.id, replyTo: first.id }]], 'only the successful post belongs to the failed attempt');
  assert.deepEqual(t.messages.page(topic.id).filter((m) => m.from.id === ann.id).map((m) => m.id), [independent.id, live.messageId]);
  await t.close();
});

test('retry is refused for an ineligible reply or when the host cannot start it', async () => {
  const t = await testHost();
  const topic = t.topics.create({ title: 'retry validation' });
  const other = t.topics.create({ title: 'other topic' });
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const { message } = t.say(topic.id, `${mention('ann')} first\n!fail`);
  await until(() => t.a2a.turns(topic.id)[0]?.status === 'failed', 'first failure');
  const first = t.a2a.turns(topic.id)[0]!.replyId;
  const refused = async (topicId: string, replyId: string, status: number, reason: RegExp) => {
    const response = await postRetry(t, topicId, replyId);
    assert.equal(response.status, status);
    assert.match((await response.json() as { error: string }).error, reason);
  };
  await refused(other.id, first, 404, /没有这条成员回合的回复/);
  await refused(topic.id, message.id, 404, /没有这条成员回合的回复/);
  t.a2a.hold(true);
  const held = await postRetry(t, topic.id, first);
  assert.equal(held.status, 200);
  assert.equal(((await held.json()) as { queued?: unknown }).queued !== undefined, true);
  assert.equal(t.a2a.queuedRetries(topic.id, owner.id).length, 1);
  t.members.save({ ...ann, enabled: false });
  assert.equal(t.a2a.queuedRetries(topic.id, owner.id).length, 0);
  t.a2a.hold(false);
  await refused(topic.id, first, 409, /停用/);
  t.members.save({ ...ann, enabled: true });
  t.config.set('settings', 'a2a.autoAllow', false);
  t.say(topic.id, `${mention('ann')} second\n!ask\n!say done`);
  const cards = t.host.runtime.get('cards');
  await until(() => cards.pending({ topicId: topic.id }).length === 1, 'the new turn to wait for permission');
  const running = t.a2a.live(topic.id)[0]!;
  await refused(topic.id, running.messageId, 400, /只有失败或已取消/);
  cards.answer(running.messageId, 'owner', { ask: 'a1', rev: 0, picked: ['yes'] });
  await until(() => t.a2a.turns(topic.id)[0]?.status === 'completed', 'the second turn to finish');
  await refused(topic.id, running.messageId, 400, /只有失败或已取消/);
  t.say(topic.id, `${mention('ann')} third\n!fail`);
  await until(() => t.a2a.turns(topic.id)[0]?.status === 'failed', 'the newest failure');
  const last = t.a2a.turns(topic.id)[0]!.replyId;
  t.messages.remove(last, owner.id);
  await refused(topic.id, last, 404, /没有这条成员回合的回复/);
  assert.equal((await postRetry(t, topic.id, first, running.turnId)).status, 409);
  await t.close();
});


test('a retry requested during a host hold queues once and starts when the hold lifts', async () => {
  const calls: ControlledCall[] = [];
  const t = await testHost(undefined, [controlledTurns(calls)]);
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'controlled' });
  const topic = t.topics.create({ title: 'held retry' });
  t.say(topic.id, `${mention('ann')} RETRY AFTER HOLD`);
  await until(() => calls.length === 1, 'original delivery');
  endTurn(calls[0]!, 'failed', 'partial');
  const failed = t.a2a.turns(topic.id)[0]!;

  t.a2a.hold(true);
  const response = await postRetry(t, topic.id, failed.replyId, failed.id);
  assert.equal(response.status, 200);
  const body = await response.json() as { queued: QueuedRetry; mode: string };
  assert.equal(body.mode, 'replay');
  assert.equal(body.queued.replyId, failed.replyId);
  assert.equal(body.queued.turnId, failed.id);
  assert.deepEqual(t.a2a.queuedRetries(topic.id, owner.id).map(({ replyId, turnId }) => ({ replyId, turnId })), [{ replyId: failed.replyId, turnId: failed.id }]);
  assert.equal(calls.length, 1, 'no turn starts while the host is held');

  const repeated = await postRetry(t, topic.id, failed.replyId, failed.id);
  assert.equal(repeated.status, 200);
  assert.deepEqual(await repeated.json(), body, 'the same attempt returns the same queued item');
  assert.equal(calls.length, 1);

  t.a2a.hold(false);
  await until(() => calls.length === 2, 'the queued retry to start after the hold');
  const running = t.a2a.live(topic.id)[0]!;
  assert.equal(running.messageId, failed.replyId);
  assert.notEqual(running.turnId, failed.id);
  assert.match(calls[1]!.input.text, /上一轮未能完成/);
  endTurn(calls[1]!, 'completed', 'finished after hold');
  await until(() => t.a2a.turns(topic.id)[0]?.status === 'completed', 'the queued retry to finish');
  assert.equal(t.a2a.turns(topic.id).length, 2, 'the queued retry starts exactly once');
  assert.deepEqual(t.a2a.queuedRetries(topic.id, owner.id), []);
  await t.close();
});

test('a retry queued during a host hold survives restart and runs once on the original reply', async () => {
  const calls: ControlledCall[] = [];
  const adapter = controlledTurns(calls);
  let t = await testHost(undefined, [adapter]);
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'controlled' });
  const topic = t.topics.create({ title: 'held retry restart' });
  t.say(topic.id, `${mention('ann')} SURVIVE RESTART`);
  await until(() => calls.length === 1, 'original delivery');
  endTurn(calls[0]!, 'failed', 'partial');
  const failed = t.a2a.turns(topic.id)[0]!;
  t.a2a.hold(true);
  assert.ok('queued' in t.a2a.retry(topic.id, failed.replyId, failed.id));
  const home = t.home;
  await t.close(true);

  t = await testHost(home, [adapter]);
  await until(() => calls.length === 2, 'the persisted retry to start after startup', 8000);
  const running = t.a2a.live(topic.id)[0]!;
  assert.equal(running.messageId, failed.replyId);
  assert.notEqual(running.turnId, failed.id);
  endTurn(calls[1]!, 'completed', 'finished after restart');
  await until(() => t.a2a.turns(topic.id)[0]?.status === 'completed', 'the persisted retry to finish');
  assert.equal(t.a2a.turns(topic.id).length, 2, 'the persisted retry starts exactly once');
  assert.equal((t.host.runtime.get('store').db.prepare('SELECT COUNT(*) AS count FROM a2a_retries').get() as { count: number }).count, 0);
  assert.deepEqual(t.a2a.queuedRetries(topic.id, owner.id), []);
  await t.close();
});

test('a retry queued while a member is busy survives restart and runs once', async () => {
  const calls: ControlledCall[] = [];
  const adapter = controlledTurns(calls);
  let t = await testHost(undefined, [adapter]);
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'controlled' });
  const topic = t.topics.create({ title: 'busy retry restart' });
  t.say(topic.id, `${mention('ann')} BUSY QUEUED RETRY`);
  await until(() => calls.length === 1, 'original delivery');
  endTurn(calls[0]!, 'failed', 'partial');
  const failed = t.a2a.turns(topic.id)[0]!;
  t.say(topic.id, `${mention('ann')} KEEP MEMBER BUSY`);
  await until(() => calls.length === 2, 'the blocking turn');
  assert.ok('queued' in t.a2a.retry(topic.id, failed.replyId, failed.id));

  t.a2a.hold(true);
  endTurn(calls[1]!, 'completed', 'busy work done');
  await until(() => t.a2a.live(topic.id).length === 0, 'the blocking turn to finish while held');
  assert.equal(calls.length, 2, 'the queued retry does not start during the hold');
  const home = t.home;
  await t.close(true);

  t = await testHost(home, [adapter]);
  await until(() => calls.length === 3, 'the busy-time queued retry to start after startup', 8000);
  assert.equal(t.a2a.live(topic.id)[0]?.messageId, failed.replyId);
  assert.match(calls[2]!.input.text, /BUSY QUEUED RETRY/);
  endTurn(calls[2]!, 'completed', 'queued retry done');
  await until(() => t.a2a.turns(topic.id)[0]?.status === 'completed', 'the busy-time queued retry to finish');
  assert.equal(t.a2a.turns(topic.id).filter(({ replyId }) => replyId === failed.replyId).length, 2, 'the busy-time retry starts exactly once');
  assert.equal((t.host.runtime.get('store').db.prepare('SELECT COUNT(*) AS count FROM a2a_retries').get() as { count: number }).count, 0);
  await t.close();
});


test('an accepted retry survives an aborted turn-opening transaction and restart', async () => {
  const calls: ControlledCall[] = [];
  const adapter = controlledTurns(calls);
  let t = await testHost(undefined, [adapter]);
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'controlled' });
  const topic = t.topics.create({ title: 'aborted retry open' });
  t.say(topic.id, `${mention('ann')} RETRY AFTER ABORTED OPEN`);
  await until(() => calls.length === 1, 'original delivery');
  endTurn(calls[0]!, 'failed', 'partial');
  const failed = t.a2a.turns(topic.id)[0]!;
  t.a2a.hold(true);
  assert.ok('queued' in t.a2a.retry(topic.id, failed.replyId, failed.id));
  const rows = () => (t.host.runtime.get('store').db.prepare('SELECT COUNT(*) AS count FROM a2a_retries').get() as { count: number }).count;
  assert.equal(rows(), 1);

  t.host.runtime.get('store').db.exec(`
    CREATE TEMP TRIGGER review_abort_turn BEFORE INSERT ON a2a_turns
    BEGIN SELECT RAISE(ABORT, 'review: failed to persist replacement turn'); END;
  `);
  t.a2a.hold(false);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(t.messages.stored(failed.replyId)?.turnId, failed.id, 'turn-opening transaction rolled back');
  assert.equal(t.a2a.turns(topic.id).length, 1, 'no replacement turn was written');
  assert.equal(t.a2a.queuedRetries(topic.id, owner.id).length, 1, 'the request remains queued in memory');
  assert.equal(rows(), 1, 'the request remains persisted');
  const home = t.home;
  await t.close(true);

  t = await testHost(home, [adapter]);
  await until(() => calls.length === 2, 'retry delivered after restart', 5000);
  assert.equal(t.a2a.live(topic.id)[0]?.messageId, failed.replyId);
  endTurn(calls[1]!, 'completed', 'recovered after rollback');
  await until(() => t.a2a.turns(topic.id)[0]?.status === 'completed', 'the retried turn to finish');
  assert.equal(t.a2a.turns(topic.id).length, 2);
  assert.equal(rows(), 0);
  await t.close();
});

test('a backwards clock correction does not reverse persisted FIFO retries', async (ctx) => {
  const calls: ControlledCall[] = [];
  const adapter = controlledTurns(calls);
  let t = await testHost(undefined, [adapter]);
  t.members.save({ name: 'Ann', handle: 'ann', adapter: 'controlled' });
  const topic = t.topics.create({ title: 'FIFO despite clock correction' });
  const failOnce = async (text: string) => {
    const count = calls.length;
    t.say(topic.id, `${mention('ann')} ${text}`);
    await until(() => calls.length === count + 1, text);
    endTurn(calls.at(-1)!, 'failed', text);
    return t.a2a.turns(topic.id)[0]!;
  };
  const first = await failOnce('FIRST REQUESTED');
  const second = await failOnce('SECOND REQUESTED');
  t.a2a.hold(true);
  const timestamp = Date.now();
  const at = ctx.mock.method(Date, 'now', () => timestamp);
  assert.ok('queued' in t.a2a.retry(topic.id, first.replyId, first.id));
  at.mock.mockImplementation(() => timestamp - 5000);
  assert.ok('queued' in t.a2a.retry(topic.id, second.replyId, second.id));
  at.mock.restore();
  const replyIds = () => t.a2a.queuedRetries(topic.id, owner.id).map(({ replyId }) => replyId);
  assert.deepEqual(replyIds(), [first.replyId, second.replyId]);
  const home = t.home;
  await t.close(true);

  t = await testHost(home, [adapter]);
  assert.deepEqual(replyIds(), [first.replyId, second.replyId]);
  await until(() => calls.length === 3, 'first retry after restart', 5000);
  assert.equal(t.a2a.live(topic.id)[0]?.messageId, first.replyId);
  endTurn(calls[2]!, 'completed', 'first done');
  await until(() => calls.length === 4, 'second retry after the first');
  assert.equal(t.a2a.live(topic.id)[0]?.messageId, second.replyId);
  endTurn(calls[3]!, 'completed', 'second done');
  await t.close();
});

test('a persisted retry whose reply was replaced while the host was down is discarded at startup', async () => {
  const calls: ControlledCall[] = [];
  const adapter = controlledTurns(calls);
  let t = await testHost(undefined, [adapter]);
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'controlled' });
  const topic = t.topics.create({ title: 'stale persisted retry' });
  t.say(topic.id, `${mention('ann')} STALE RETRY`);
  await until(() => calls.length === 1, 'original delivery');
  endTurn(calls[0]!, 'failed', 'partial');
  const failed = t.a2a.turns(topic.id)[0]!;
  t.a2a.hold(true);
  assert.ok('queued' in t.a2a.retry(topic.id, failed.replyId, failed.id));
  const home = t.home;
  await t.close(true);

  const db = new DatabaseSync(join(home, 'hostlet.db'));
  db.prepare('UPDATE messages SET turn_id = ? WHERE id = ?').run('replacement-turn', failed.replyId);
  db.close();

  t = await testHost(home, [adapter]);
  assert.equal((t.host.runtime.get('store').db.prepare('SELECT COUNT(*) AS count FROM a2a_retries').get() as { count: number }).count, 0);
  assert.deepEqual(t.a2a.queuedRetries(topic.id, owner.id), []);
  await new Promise((resolve) => setTimeout(resolve, 1700));
  assert.equal(calls.length, 1, 'the stale queued retry never starts');
  assert.equal(t.a2a.turns(topic.id).length, 1);
  await t.close();
});

test('a client that reports a manual cancellation without a reason gets the host reason', async () => {
  const t = await testHost();
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const topic = t.topics.create({ title: 'manual stop' });
  t.say(topic.id, `${mention('ann')} wait\n!slow 5000`);
  await until(() => t.a2a.live(topic.id)[0]?.dispatchedAt !== undefined, 'the echo adapter to have accepted the turn');
  const live = t.a2a.live(topic.id)[0]!;
  await t.a2a.stop(topic.id, ann.id);
  assert.deepEqual(t.messages.get(live.messageId)?.terminal, { status: 'canceled', reason: '被手动停止' });
  await t.close();
});

test('startup recovery leaves an interrupted turn claimable through the last host.ready hook', async () => {
  const calls: ControlledCall[] = [];
  const adapter = controlledTurns(calls);
  const before = await testHost(undefined, [adapter]);
  const ann = before.members.save({ name: 'Ann', handle: 'ann', adapter: 'controlled' });
  const { id: topicId } = before.topics.create({ title: 'Late restart receipt' });
  before.say(topicId, `${mention('ann')} INTERRUPTED INPUT`);
  await until(() => calls.length === 1, 'first delivery');
  const { turnId, messageId } = before.a2a.live(topicId)[0]!;
  await before.close(true);

  let claimed: string[] = [];
  const slowRestore: Plugin = {
    name: 'test-slow-restore',
    start(ctx) {
      ctx.onReady(async () => {
        // Model an asynchronous restore lasting longer than the catch-up delay.
        await new Promise((resolve) => setTimeout(resolve, 2100));
        const turns = ctx.get('a2a').claimInterrupted([{ topicId, memberId: ann.id, turnId }], () => ({
          from: { kind: 'system', id: 'fixture' }, content: 'LATE RESTART RECEIPT',
        }));
        claimed = turns.map((turn) => turn.id);
      });
    },
  };
  const back = await testHost(before.home, [adapter, slowRestore]);
  try {
    assert.deepEqual(claimed, [turnId], 'recovery must not preempt a startup receipt');
    await until(() => calls.length === 2, 'resume with the restart receipt');
    assert.equal(back.a2a.live(topicId)[0]!.messageId, messageId);
    assert.match(calls[1]!.input.text, /LATE RESTART RECEIPT/);
    endTurn(calls[1]!, 'completed', 'done');
    await until(() => back.a2a.live(topicId).length === 0, 'completion');
    assert.equal(calls.length, 2);
  } finally {
    await back.close();
  }
});

test('retrying an older reply during startup preserves the other interrupted turn', async () => {
  const calls: ControlledCall[] = [];
  const adapter = controlledTurns(calls);
  const t = await testHost(undefined, [adapter]);
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'controlled' });
  const topic = t.topics.create({ title: 'Two unfinished replies' });
  t.say(topic.id, `${mention('ann')} EARLIER INPUT`);
  await until(() => calls.length === 1, 'older input');
  endTurn(calls[0]!, 'failed', 'earlier partial');
  const earlier = t.a2a.turns(topic.id)[0]!;
  t.say(topic.id, `${mention('ann')} INTERRUPTED INPUT`);
  await until(() => calls.length === 2, 'newer input');
  const cut = t.a2a.live(topic.id)[0]!;
  await t.close(true);

  const back = await testHost(t.home, [adapter]);
  const claimed = back.a2a.claimInterrupted([{ topicId: topic.id, memberId: ann.id, turnId: cut.turnId }], () => ({
    from: { kind: 'system', id: 'fixture' }, content: 'RESTART RECEIPT',
  }));
  assert.deepEqual(claimed.map(({ id }) => id), [cut.turnId]);
  const olderRetry = back.a2a.retry(topic.id, earlier.replyId, earlier.id);
  assert.ok('turn' in olderRetry);
  await until(() => calls.length === 3, 'the manual retry');
  assert.match(calls[2]!.input.text, /EARLIER INPUT/);
  assert.doesNotMatch(calls[2]!.input.text, /RESTART RECEIPT/);
  // The startup recovery pass happens while the manual retry still holds the member.
  await new Promise((resolve) => setTimeout(resolve, 1600));
  assert.deepEqual(back.a2a.live(topic.id).map((turn) => turn.messageId), [earlier.replyId]);
  endTurn(calls[2]!, 'completed', 'earlier done');
  await until(() => calls.length === 4, 'interrupted turn to recover when the member becomes idle');
  assert.deepEqual(back.a2a.live(topic.id).map((turn) => turn.messageId), [cut.messageId]);
  assert.match(calls[3]!.input.text, /下面的消息请重新处理：[\s\S]*RESTART RECEIPT[\s\S]*INTERRUPTED INPUT/);
  endTurn(calls[3]!, 'completed', 'recovered');
  await back.close();
});

test('an unexpected host exit resumes turns in place with their saved output and read lists', { timeout: 20_000 }, async (testing) => {
  const home = mkdtempSync(join(tmpdir(), 'hostlet-crash-'));
  const child = spawn(process.execPath, ['--conditions=source', '--input-type=module', '--eval', `
    import { startHost } from ${JSON.stringify(new URL('../src/main.ts', import.meta.url).href)};
    import { echoAdapterPlugin } from ${JSON.stringify(new URL('./fixtures/echo-adapter.ts', import.meta.url).href)};
    import assert from 'node:assert/strict';
    const annMention = ${JSON.stringify(mention('ann'))};
    const host = await startHost(['--home', process.argv[1]], [echoAdapterPlugin, {
      name: 'pause-before-dispatch',
      start(ctx) {
        ctx.use({
          phase: 'turn.init',
          handle({ messages }) {
            return messages.some((m) => m.content === '@ann UNSENT REQUEST') ? new Promise(() => {}) : undefined;
          },
          get: () => ({ title: 'test pause before dispatch' }),
        });
      },
    }]);
    if (host.problems.length) throw new Error(host.problems.join('\\n'));
    const topics = host.runtime.get('topics'), a2a = host.runtime.get('a2a'), messages = host.runtime.get('messages');
    const ann = host.runtime.get('members').save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
    const { configOwnership } = await import('./src/core/config.ts');
    configOwnership(host.runtime.get('config')).set('settings', 'a2a.autoAllow', false);
    const say = (topicId, content, place = {}) => a2a.send({ topicId, from: { kind: 'member', id: 'owner' }, content, ...place }).message;
    const wait = async (check) => {
      while (!check()) await new Promise((resolve) => setTimeout(resolve, 10));
    };
    const before = topics.create({ title: 'before dispatch' }).id, after = topics.create({ title: 'after dispatch' }).id;
    const canceled = topics.create({ title: 'canceled' }).id;
    const root = say(before, 'unsent floor head', { targets: [] });
    const unsent = say(before, annMention + ' UNSENT REQUEST', { replyTo: root.id });
    const sent = say(after, annMention + ' SENT REQUEST\\n!ask\\n!slow 10000');
    await wait(() => a2a.live(after)[0]?.dispatchedAt);
    const appended = say(after, annMention + ' APPENDED REQUEST', { replyTo: sent.id });
    const live = a2a.live(after)[0];
    const cards = host.runtime.get('cards');
    await wait(() => cards.pending({ topicId: after }).length === 1);
    cards.answer(live.messageId, 'owner', { ask: 'a1', rev: 0, picked: ['yes'] });
    await wait(() => a2a.live(after)[0]?.delivered.includes(appended.id));
    const { readTurnTrace } = await import('./src/core/turn-traces.ts');
    const checkpoint = () => readTurnTrace(topics.get(after).dir, live.turnId) ?? [];
    const delta = (text) => host.runtime.emit('instance.event', {
      topicId: after, memberId: ann.id, event: { type: 'text', turn: live.turnId, delta: text },
    });
    const beforeText = checkpoint();
    delta('Complete');
    delta(' paragraph\\n');
    assert.deepEqual(checkpoint(), beforeText);
    delta('\\nLost');
    const afterParagraph = checkpoint();
    delta(' tail');
    assert.deepEqual(checkpoint(), afterParagraph);
    assert.equal(afterParagraph.at(-1).text, 'Complete paragraph\\n\\n');
    assert.equal(a2a.live(after)[0].parts.at(-1).text, 'Complete paragraph\\n\\nLost tail');
    host.runtime.emit('instance.event', {
      topicId: after, memberId: ann.id, event: { type: 'usage', turn: live.turnId,
        usage: { inputTokens: 17, outputTokens: 2, cachedReadTokens: 8, cachedWriteTokens: 0 } },
    });
    const canceledHead = say(canceled, annMention + ' CANCEL ME\\n!slow 10000');
    await wait(() => a2a.live(canceled)[0]?.dispatchedAt);
    await a2a.stop(canceled, ann.id, { force: true });

    const retrying = topics.create({ title: 'interrupted retry' }).id;
    const permission = () => cards.pending({ topicId: retrying })[0];
    say(retrying, annMention + ' RETRY REQUEST\\n!ask\\n!say First attempt\\n!fail');
    await wait(permission);
    cards.answer(permission().id, 'owner', { ask: 'a1', rev: 0, picked: ['yes'] });
    await wait(() => a2a.turns(retrying)[0]?.status === 'failed');
    const first = a2a.turns(retrying)[0];
    await host.runtime.get('instances').seal(retrying, ann.id);
    const { turn: retry } = a2a.retry(retrying, first.replyId, first.id);
    await wait(permission);
    const emit = (event) => host.runtime.emit('instance.event', {
      topicId: retrying, memberId: ann.id, event: { turn: retry.turnId, ...event },
    });
    const textParts = (parts) => parts.filter((part) => part.type === 'text').map((part) => part.text);
    const savedText = () => textParts(readTurnTrace(topics.get(retrying).dir, retry.turnId) ?? []);
    emit({ type: 'text', message: 'tentative-answer', delta: 'NO_' });
    emit({ type: 'tool', phase: 'start', id: 'checkpoint-tool', name: 'Checkpoint tool' });
    assert.deepEqual(savedText(), ['NO_']);
    emit({ type: 'text', message: 'tentative-answer', delta: 'R' });
    a2a.send({ topicId: canceled, replyTo: canceledHead.id, fromTopic: retrying, from: { kind: 'member', id: ann.id },
      content: 'Checkpoint receipt', targets: ['owner'] });
    assert.deepEqual(savedText(), ['NO_', 'R']);

    const url = host.url + '/api/topics/' + retrying;
    const [{ live: [snapshot], messages: history }, [detail]] = await Promise.all(
      ['/state?from=1', '/turns?detail=true'].map(async (suffix) => {
        const response = await fetch(url + suffix);
        assert.ok(response.ok);
        return response.json();
      })
    );
    assert.deepEqual(textParts(snapshot.parts), ['First attempt', '', '']);
    assert.deepEqual(textParts(history.find(({ id }) => id === retry.messageId).parts), ['First attempt', '', '']);
    assert.deepEqual(textParts(detail.trace.parts), ['', '']);
    assert.equal(detail.reply.content, 'First attempt');
    process.send({ before, after, canceled, retrying, floor: root.id,
      lost: [a2a.turns(before)[0].replyId, a2a.turns(after)[0].replyId],
      reads: [[unsent.id], [sent.id, appended.id]] });
  `, home], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  const exited = once(child, 'exit');
  let back: Host | undefined;
  testing.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
      await exited;
    }
    if (back) await back.close();
    else rmSync(home, { recursive: true, force: true });
  });
  const [ready] = await Promise.race([
    once(child, 'message'),
    exited.then(([code, signal]) => { throw new Error(`host stopped before the simulated crash: ${code ?? signal}`); }),
  ]);
  const { before, after, canceled, retrying, floor, lost, reads } = ready as {
    before: string; after: string; canceled: string; retrying: string; floor: string; lost: string[]; reads: string[][];
  };
  child.kill('SIGKILL');
  assert.equal((await exited)[1], 'SIGKILL');
  back = await testHost(home);
  const t = back;
  for (const [index, topicId] of [before, after].entries()) {
    const reply = t.messages.get(lost[index]!)!;
    assert.equal(reply.status, 'failed');
    assert.deepEqual(reply.terminal, { status: 'failed', reason: '宿主停止时这一轮还在进行' });
    assert.equal(reply.content, index === 1 ? 'Complete paragraph' : '');
    if (index === 1) {
      assert.equal(reply.parts.filter((part) => part.type === 'card' && part.state === 'answered').length, 1);
      assert.deepEqual(t.a2a.turns(topicId)[0]!.trace?.parts, reply.parts);
    }
    assert.deepEqual(reply.read, []);
    assert.deepEqual(t.a2a.turns(topicId)[0]!.trace?.delivered, reads[index]);
    assert.equal(t.a2a.turns(topicId)[0]!.dispatchedAt !== null, index === 1);
  }
  const [interruptedRetry, firstAttempt] = t.a2a.turns(retrying);
  const reply = t.messages.get(interruptedRetry!.replyId)!;
  const priorParts = firstAttempt!.trace!.parts;
  const interruptedParts = interruptedRetry!.trace!.parts;
  assert.equal(interruptedRetry!.status, 'failed');
  assert.equal(reply.content, 'First attempt\n\nNO_\n\nR');
  const replyDetail = t.a2a.withReplyDetail(reply);
  assert.deepEqual(replyDetail.parts.slice(0, priorParts.length), priorParts);
  // The permission prompt from the interrupted attempt closes on startup.
  assert.deepEqual(replyDetail.parts.slice(priorParts.length).filter((part) => part.type !== 'card'),
    interruptedParts.filter((part) => part.type !== 'card'));
  assert.deepEqual(reply.steps, { count: 1, tools: 1, failed: 1 });
  assert.deepEqual(interruptedParts.find((part) => part.type === 'tool'),
    { type: 'tool', status: 'failed', id: 'checkpoint-tool', name: 'Checkpoint tool' });
  assert.ok(interruptedParts.some((part) => part.type === 'reference' && part.summary === 'Checkpoint receipt'));
  assert.deepEqual(reply.read, firstAttempt!.trace!.read);
  await until(() => [before, after, retrying].every((topicId) => t.a2a.turns(topicId)[0]?.status === 'completed'),
    'interrupted turns to resume', 8000);
  const [resumedRetry] = t.a2a.turns(retrying);
  assert.equal(resumedRetry!.replyId, reply.id);
  assert.match(t.messages.get(reply.id)!.content, /^First attempt\n\nNO_\n\nR\n\n/);
  for (const [index, topicId] of [before, after].entries()) {
    const [resumed, interrupted] = t.a2a.turns(topicId);
    assert.equal(t.a2a.turns(topicId).length, 2);
    assert.equal(interrupted!.replyId, lost[index]);
    assert.equal(resumed!.replyId, lost[index]);
    if (index === 1) assert.deepEqual(interrupted!.usage, { inputTokens: 17, outputTokens: 2, cachedReadTokens: 8, cachedWriteTokens: 0 });
    await checkUsageSummary(t.host.url, topicId, [resumed!, interrupted!]);
    const reply = t.messages.get(resumed!.replyId)!;
    assert.equal(reply.terminal, undefined);
    assert.equal(t.messages.page(topicId).filter((m) => m.from.id === reply.from.id).length, 1);
    if (index === 1) assert.match(reply.content, /^Complete paragraph\n\n/);
    assert.deepEqual(reply.read, reads[index]);
    assert.equal(reply.thread, index === 0 ? floor : reads[index]![0]);
    assert.ok(!t.messages.page(topicId).some((m) => m.from.kind === 'system' && m.from.id === 'a2a'));
  }
  assert.match(t.turnInput(t.a2a.turns(before)[0]), /上一轮未能完成[\s\S]*UNSENT REQUEST/);
  assert.match(t.turnInput(t.a2a.turns(after)[0]), /\[系统\] .*请接着刚才中断的地方继续完成/);
  assert.doesNotMatch(t.turnInput(t.a2a.turns(after)[0]), /SENT REQUEST|APPENDED REQUEST/);
  assert.deepEqual(t.a2a.turns(canceled).map((turn) => turn.status), ['canceled']);
});
