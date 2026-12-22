import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { Part } from '../src/core/types.ts';
import { mention, testHost, until } from './helpers.ts';

type Host = Awaited<ReturnType<typeof testHost>>;
const fixture = fileURLToPath(new URL('./fixtures/codex-message-phase.ts', import.meta.url));

async function run(host: Host, scenario: string, { destination = '-', status = 'completed' } = {}) {
  const topicId = host.topics.create({ title: scenario }).id;
  const command = `"${process.execPath}" "${fixture}" ${scenario} ${destination}`;
  const member = host.members.save({ name: 'Codex ' + scenario, adapter: 'codex', options: { command } });
  const textDeltas: string[] = [], thinkingDeltas: string[] = [], liveText: string[] = [];
  let firstText: string | undefined;
  const partTypes = new Map<number, Part['type']>();
  const off = host.watchPush('turn.stream', (value) => {
    const event = value as { topicId: string; index: number; part?: Part; delta?: string };
    if (event.topicId !== topicId) return;
    if (event.part) partTypes.set(event.index, event.part.type);
    const chunk = event.delta ?? (event.part && 'text' in event.part ? event.part.text : '');
    if (partTypes.get(event.index) === 'text') {
      firstText ??= chunk;
      if (chunk) textDeltas.push(chunk);
    }
    if (chunk && partTypes.get(event.index) === 'thinking') thinkingDeltas.push(chunk);
    for (const part of host.a2a.live(topicId)[0]?.parts ?? []) {
      if (part.type === 'text' && part.text) liveText.push(part.text);
    }
  });
  try {
    const input = host.say(topicId, `${mention(member.handle)}\nFixture input`).message;
    const latestTurn = () => host.a2a.turns(topicId)[0];
    await until(() => latestTurn() !== undefined && latestTurn()?.status !== 'running', scenario);
    const turn = latestTurn()!;
    assert.equal(turn.status, status, turn.error ?? scenario);
    return { input, turn, channel: host.messages.page(topicId), firstText, textDeltas, thinkingDeltas, liveText };
  } finally {
    off();
  }
}

test('Codex commentary and a standalone final NO_REPLY stay out of the live and saved reply', async (t) => {
  const host = await testHost();
  t.after(() => host.close());
  for (const [scenario, narration, tools] of [
    ['silent-tools', '正在核对。', ['shell']],
    ['silent-snapshot', '查阅完毕。', []],
  ] as const) {
    const { input, turn, channel, firstText, textDeltas, thinkingDeltas, liveText } = await run(host, scenario);
    assert.equal(firstText, '', scenario);
    assert.deepEqual(textDeltas, [], scenario);
    assert.deepEqual(liveText, [], scenario);
    assert.equal(thinkingDeltas.join(''), narration, scenario);
    assert.deepEqual(channel.map((message) => message.id), [input.id, turn.replyId], scenario);
    assert.equal(host.messages.get(turn.replyId)?.content, '');
    assert.deepEqual(turn.trace?.read, [input.id]);
    assert.deepEqual(turn.trace?.parts.map((part) => part.type === 'tool' ? part.name : part.type), ['thinking', ...tools]);
    assert.deepEqual(turn.trace?.parts[0], { type: 'thinking', text: narration });
    /* A command execution says what it does (ACP's ToolKind), so the console need not guess from the name. */
    for (const part of turn.trace?.parts ?? []) if (part.type === 'tool') assert.equal(part.kind, 'execute', scenario);
  }
});

test('Codex preserves the process of a quiet turn with an independent message or cross-topic receipt', async (t) => {
  const host = await testHost();
  t.after(() => host.close());
  const scratch = mkdtempSync(join(tmpdir(), 'codex-independent-'));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const idFile = join(scratch, 'input-id');
  const destination = host.topics.create({ title: 'Relay destination' });
  const destHead = host.messages.publish({ topicId: destination.id, from: { kind: 'member', id: 'owner' }, content: 'Relay floor' });
  for (const [scenario, narration, tool] of [
    ['independent-message', '正在准备回复。', 'post_message'],
    ['independent-receipt', '正在投递。', 'post_to_topic'],
  ] as const) {
    let result: Awaited<ReturnType<typeof run>>;
    if (tool === 'post_message') {
      host.a2a.hold(true);
      const topicId = host.topics.create({ title: scenario }).id;
      const command = `"${process.execPath}" "${fixture}" ${scenario} "${idFile}"`;
      const member = host.members.save({ name: 'Codex ' + scenario, adapter: 'codex', options: { command } });
      const textDeltas: string[] = [], thinkingDeltas: string[] = [], liveText: string[] = [];
      const partTypes = new Map<number, Part['type']>();
      const off = host.watchPush('turn.stream', (value) => {
        const event = value as { topicId: string; index: number; part?: Part; delta?: string };
        if (event.topicId !== topicId) return;
        if (event.part) partTypes.set(event.index, event.part.type);
        const chunk = event.delta ?? (event.part && 'text' in event.part ? event.part.text : '');
        if (partTypes.get(event.index) === 'text' && chunk) textDeltas.push(chunk);
        if (chunk && partTypes.get(event.index) === 'thinking') thinkingDeltas.push(chunk);
        for (const part of host.a2a.live(topicId)[0]?.parts ?? []) {
          if (part.type === 'text' && part.text) liveText.push(part.text);
        }
      });
      try {
        const input = host.say(topicId, `${mention(member.handle)}\nFixture input`).message;
        writeFileSync(idFile, input.id);
        host.a2a.hold(false);
        const latestTurn = () => host.a2a.turns(topicId)[0];
        await until(() => latestTurn() !== undefined && latestTurn()?.status !== 'running', scenario);
        const turn = latestTurn()!;
        assert.equal(turn.status, 'completed', turn.error ?? scenario);
        result = { input, turn, channel: host.messages.page(topicId), firstText: undefined, textDeltas, thinkingDeltas, liveText };
      } finally {
        off();
      }
    } else {
      result = await run(host, scenario, { destination: `${destination.id}:${destHead.id}` });
    }
    const { input, turn, channel, textDeltas, thinkingDeltas, liveText } = result;
    assert.deepEqual(textDeltas, [], scenario);
    assert.deepEqual(liveText, [], scenario);
    assert.equal(thinkingDeltas.join(''), narration, scenario);
    const [source, posted] = channel;
    assert.equal(channel.length, 2, scenario);
    assert.equal(source?.id, input.id);
    assert.equal(turn.replyId, posted?.id);
    assert.equal(posted?.turnId, turn.id);
    assert.deepEqual(posted?.read, [input.id]);
    const parts = turn.trace?.parts.map((part) => part.type === 'tool' ? part.name : part.type);
    if (tool === 'post_message') {
      assert.equal(posted?.content, '夹具独立答复');
      assert.deepEqual(parts?.slice(-2), ['thinking', 'hostlet.post_message']);
      assert.deepEqual(posted?.steps, { count: 2, tools: 1, failed: 0 });
    } else {
      assert.equal(posted?.content, '');
      assert.deepEqual(parts, ['thinking', 'hostlet.post_to_topic', 'reference']);
      assert.deepEqual(posted?.steps, { count: 2, tools: 1, failed: 0 });
      const relayed = host.messages.page(destination.id).at(-1)!;
      assert.match(relayed.content, /夹具跨题交付/);
      const ref = posted?.parts.at(-1);
      assert.equal(ref?.type, 'reference');
      assert.equal(ref?.address, `chat-${destination.id}/${relayed.id}`);
      assert.equal(ref?.summary, '夹具跨题回执');
    }
  }
});

test('Codex keeps partial, final and unphased answers including literal NO_REPLY', async (t) => {
  const host = await testHost();
  t.after(() => host.close());
  const finished = await run(host, 'answer-tools');
  const partial = '先给出一项结果。';
  const final = '参考示例\n\n```text\nNO_REPLY\n```\n\n说明中的 `NO_REPLY` 原样保留。';
  assert.equal(finished.channel.at(-1)?.content, partial + '\n\n' + final);
  assert.deepEqual(finished.channel.at(-1)?.parts.map((part) => part.type), ['text', 'text']);
  assert.deepEqual(finished.channel.at(-1)?.steps, { count: 2, tools: 1, failed: 0 });
  assert.deepEqual(finished.turn.trace?.parts.map((part) => part.type), ['thinking', 'text', 'tool', 'text']);
  assert.equal(finished.thinkingDeltas.join(''), '下面核对输出。');
  assert.ok(finished.liveText.includes(partial), 'the partial answer streams as text before the last answer');
  assert.ok(finished.liveText.includes(final), 'the final answer streams with its code block intact');

  const plain = await run(host, 'answer-plain');
  assert.equal(plain.channel.at(-1)?.content, 'NO_REPLY 是这里讨论的标记。');
  assert.deepEqual(plain.textDeltas, ['NO_REPLY 是这里讨论的标记。']);

  const legacy = await run(host, 'legacy');
  assert.equal(legacy.channel.at(-1)?.content, '旧协议普通正文。\n\n没有阶段事件的正文。');
  assert.deepEqual(legacy.channel.at(-1)?.parts.map((part) => part.type), ['text', 'text']);
  const snapshot = await run(host, 'snapshot-tail');
  assert.deepEqual(snapshot.textDeltas, ['Late ', 'phase', ' and complete snapshot.', 'Next message.']);
  assert.deepEqual(snapshot.channel.at(-1)?.parts, [
    { type: 'text', text: 'Late phase and complete snapshot.' },
    { type: 'text', text: 'Next message.' },
  ]);
  const emptyFinal = await run(host, 'empty-final');
  assert.deepEqual(emptyFinal.textDeltas, ['NO_REPLY']);
  assert.equal(emptyFinal.channel.at(-1)?.content, 'NO_REPLY');
});

test('Codex keeps a public partial answer when the turn claimed its input and ended quietly', async (t) => {
  const host = await testHost();
  t.after(() => host.close());
  const scratch = mkdtempSync(join(tmpdir(), 'codex-claim-'));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const idFile = join(scratch, 'input-id');
  const partial = '首项已有结果。';
  const topic = host.topics.create({ title: 'partial claimed' });
  const command = `"${process.execPath}" "${fixture}" partial-claimed-silent-tools "${idFile}"`;
  const member = host.members.save({ name: 'Codex partial claimed', adapter: 'codex', options: { command } });
  host.a2a.hold(true);
  const input = host.a2a.send({ topicId: topic.id, from: { kind: 'member', id: 'owner' }, content: 'Fixture input', targets: [member.id] }).message;
  writeFileSync(idFile, input.id);
  host.a2a.hold(false);
  await until(() => host.a2a.turns(topic.id).some((turn) => turn.endedAt != null), 'the claimed turn to end');

  const [turn] = host.a2a.turns(topic.id);
  assert.equal(turn!.status, 'completed', turn!.error ?? undefined);
  const channel = host.messages.page(topic.id).filter((message) => message.from.id === member.id);
  const reply = channel.find((message) => message.content === partial);
  assert.ok(reply, 'the explicitly public partial answer still reaches the channel');
  assert.deepEqual(reply!.parts.map((part) => part.type), ['text']);
  assert.ok(channel.some((message) => message.content === '夹具独立答复' && message.read.includes(input.id)),
    'the claim still answers its message');
  assert.deepEqual(turn!.trace?.parts.map((part) => part.type), ['tool', 'text', 'tool'],
    'the trace keeps the claim, the partial answer and the tool, without the NO_REPLY item');
});

test('Codex keeps a partial answer and hides the final control item on successful turns', async (t) => {
  const host = await testHost();
  t.after(() => host.close());
  const partial = '首项已有结果。';
  for (const [scenario, traceParts, dialogue] of [
    ['partial-silent-tools', ['text', 'tool'], ['text']],
    ['partial-silent-snapshot', ['text'], ['text']],
  ] as const) {
    const result = await run(host, scenario);
    assert.equal(result.textDeltas.join(''), partial, scenario);
    assert.deepEqual([...new Set(result.liveText)], ['首项', partial], scenario);
    const reply = result.channel.at(-1)!;
    assert.equal(reply.content, partial);
    assert.deepEqual(reply.parts.map((part) => part.type), dialogue);
    assert.deepEqual(result.turn.trace?.parts.map((part) => part.type), traceParts);
  }

  for (const [scenario, status] of [['partial-silent-failed', 'failed'], ['partial-silent-interrupted', 'canceled']] as const) {
    const result = await run(host, scenario, { status });
    const reply = result.channel.at(-1)!;
    assert.equal(reply.content, partial + '\n\nNO_REPLY', scenario);
    assert.equal(reply.terminal?.status, status);
    assert.deepEqual(result.turn.trace?.parts, reply.parts);
  }
});
