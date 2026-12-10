import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { acpClientPlugin } from '@hostlet/adapter-kit';
import type { TopicParticipant } from '../src/plugins/sessions/participants.ts';
import type { TurnRecord } from '../src/core/a2a.ts';
import type { Usage } from '../src/core/types.ts';
import type { Events } from '../src/runtime/runtime.ts';
import * as sdk from '../src/sdk/index.ts';
import { mention, testHost, until } from './helpers.ts';
import { acpHooksAdapterPlugin } from './fixtures/acp-hooks-adapter.ts';

type TestHost = Awaited<ReturnType<typeof testHost>>;
const script = fileURLToPath(new URL('./fake-usage.ts', import.meta.url));
const command = (client: string) => `"${process.execPath}" "${script}" ${client}`;

async function checkUsage(t: TestHost, topicId: string, memberId: string, expected: Usage) {
  const url = `${t.host.url}/api/topics/${topicId}`;
  const [turns, participants] = await Promise.all([fetch(`${url}/turns`), fetch(`${url}/participants`)]);
  assert.equal(turns.status, 200);
  assert.equal(participants.status, 200);
  const turn = (await turns.json() as TurnRecord[]).find((one) => one.memberId === memberId)!;
  const participant = (await participants.json() as TopicParticipant[]).find((one) => one.memberId === memberId)!;
  assert.equal(turn.status, 'completed', turn.error ?? undefined);
  assert.deepEqual(turn.usage, expected);
  assert.deepEqual(participant.usage, expected);
  return turn;
}

test('ACP merges raw usage within a turn and converts input according to each client', async () => {
  const t = await testHost(undefined, [acpHooksAdapterPlugin()]);
  try {
    const saveClients = async (clients: unknown[]) => {
      const res = await fetch(`${t.host.url}/api/config`, {
        method: 'PUT', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ scope: 'plugin:adapter-acp', updates: { clients: JSON.stringify(clients) } }),
      });
      assert.equal(res.status, 200);
    };
    await saveClients([
      { id: 'custom', title: 'Custom', command: process.execPath, args: [script, 'custom'], inputExcludesCache: true },
      { id: 'existing', title: 'Existing', command: process.execPath, args: [script, 'existing'] },
    ]);

    const topic = t.topics.create({ title: 'Usage snapshots' });
    const events: { memberId: string; turn?: string; usage: Usage }[] = [];
    t.host.runtime._listen('instance.event', (payload) => {
      const { topicId, memberId, event } = payload as Events['instance.event'];
      if (topicId === topic.id && event.type === 'usage') events.push({ memberId, turn: event.turn, usage: event.usage });
    });
    const reports = (memberId: string) => events.filter((event) => event.memberId === memberId);
    const expectTurn = async (memberId: string, report: Usage, count = 1) => {
      await until(() => t.a2a.turns(topic.id, { memberId }).filter((turn) => turn.status !== 'running').length === count, 'the usage fixture to finish');
      return checkUsage(t, topic.id, memberId, report);
    };
    const send = (adapter: string) => {
      const member = t.members.save({ name: adapter, adapter, options: { command: command(adapter) } });
      t.say(topic.id, `${mention(member.handle)} first`);
      return member.id;
    };

    const agy = send('agy');
    const gemini = await expectTurn(agy, {
      inputTokens: 6970899, cachedReadTokens: 6612742, cachedWriteTokens: 0, outputTokens: 20,
      totalTokens: 6970919, contextUsed: 1200, contextSize: 2000,
    });
    assert.deepEqual(reports(agy).map(({ usage }) => usage.inputTokens), [undefined, 6970899, 6970899, 6970899, 6970899]);
    assert.equal(reports(agy)[3]!.usage.contextUsed, 1200, 'context fields supplied separately make one snapshot');

    await t.instances.stop({ topicId: topic.id, memberId: agy }, { force: false });
    t.say(topic.id, `${mention('agy')} follow-up`);
    const next = await expectTurn(agy, { contextUsed: 0, contextSize: 2000 }, 2);
    assert.equal(next.sessionId, gemini.sessionId);
    assert.deepEqual(reports(agy).filter((report) => !report.turn).map(({ usage }) => usage), [
      { inputTokens: 15, cachedReadTokens: 7, cachedWriteTokens: 5, contextUsed: 42, contextSize: 2000 },
    ]);

    await expectTurn(send('opencode'), { inputTokens: 23093, cachedReadTokens: 1792, outputTokens: 170, totalTokens: 23263 });
    await expectTurn(send('kimi'), { contextUsed: 0, contextSize: 2000 });
    const devinMember = t.members.save({ name: 'devin', adapter: 'devin', options: { command: command('devin') } });
    const devin = devinMember.id;
    const devinFirst = t.say(topic.id, `${mention(devinMember.handle)} first`).message;
    await until(() => reports(devin).length > 0, 'Devin to report its initial usage');
    t.a2a.send({ topicId: topic.id, from: { kind: 'member', id: 'owner' }, content: `${mention(devinMember.handle)} appended input`, replyTo: devinFirst.id });
    await expectTurn(devin, { inputTokens: 100, cachedReadTokens: 80, cachedWriteTokens: 5, outputTokens: 20, totalTokens: 120 });
    const custom = send('custom');
    await expectTurn(custom, { inputTokens: 3, cachedReadTokens: 0, cachedWriteTokens: 3, outputTokens: 0 });
    assert.deepEqual(reports(custom).map(({ usage }) => usage.inputTokens), [7, 2, 3]);
    const existing = send('existing');
    await expectTurn(existing, { cachedReadTokens: 300, cachedWriteTokens: 0, outputTokens: 20 });
    assert.deepEqual(reports(existing).map(({ usage }) => usage.inputTokens), [100, undefined, 200, undefined, 200, undefined]);
  } finally {
    await t.close();
  }
});

test('only adapters declaring tokenFromMeta read metadata for missing token counts, and standard zeros take precedence', async () => {
  const t = await testHost(undefined, [acpHooksAdapterPlugin()]);
  try {
    const res = await fetch(`${t.host.url}/api/config`, {
      method: 'PUT', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ scope: 'plugin:adapter-acp', updates: { clients: JSON.stringify([{ id: 'generic', title: 'Generic ACP', command: process.execPath, args: [script, 'metadata'] }]) } }),
    });
    assert.equal(res.status, 200);
    const topic = t.topics.create({ title: 'The same ACP usage reports' });
    const context = { contextUsed: 42, contextSize: 2000 };
    for (const [adapter, counters] of [
      ['devin', { inputTokens: 100, cachedReadTokens: 80, cachedWriteTokens: 5, outputTokens: 20 }],
      ['generic', {}],
    ] as const) {
      const member = t.members.save({ name: adapter, adapter, options: { command: command('metadata') } });
      const turns = () => t.a2a.turns(topic.id, { memberId: member.id });
      t.say(topic.id, `${mention(member.handle)} private counters only`);
      await until(() => !!turns()[0]?.endedAt, 'the metadata report to settle');
      await checkUsage(t, topic.id, member.id, { ...context, totalTokens: 120, ...counters });
      t.say(topic.id, `${mention(member.handle)} !standard-zero`);
      await until(() => turns().length === 2 && !!turns()[0]?.endedAt, 'the standard counters to settle');
      await checkUsage(t, topic.id, member.id, { ...context, totalTokens: 0, inputTokens: 0, cachedReadTokens: 0, cachedWriteTokens: 0, outputTokens: 0 });
    }
  } finally {
    await t.close();
  }
});

test('Codex bills every model request of a turn once, including the first turn of a resumed thread', async () => {
  const t = await testHost();
  try {
    const topic = t.topics.create({ title: 'Saved usage' });
    const member = t.members.save({ name: 'Codex', adapter: 'codex', options: { command: command('codex') } });
    const liveOutput: number[] = [];
    t.host.runtime._listen('instance.event', (payload) => {
      const { memberId, event } = payload as Events['instance.event'];
      if (memberId === member.id && event.type === 'usage' && event.turnOutputTokens !== undefined) liveOutput.push(event.turnOutputTokens);
    });
    // Two requests: 100 + 300 input, 80 + 250 cached, 20 + 7 output. The repeated snapshot, the other turn and
    // the sub-agent's thread add nothing. The context is the latest request.
    const spent = { inputTokens: 400, outputTokens: 27, cachedReadTokens: 330, contextUsed: 307, contextSize: 2000 };
    const done = (count: number) => until(() => t.a2a.turns(topic.id).filter((turn) => turn.status === 'completed').length === count, 'the fake Codex to finish');
    t.say(topic.id, `${mention('codex')} first`);
    await done(1);
    // The thread total: another turn's 9,900 and this turn's 427.
    await checkUsage(t, topic.id, member.id, { ...spent, totalTokens: 10_327 });
    t.say(topic.id, mention('codex') + ' second');
    await done(2);
    await checkUsage(t, topic.id, member.id, { ...spent, totalTokens: 20_654 });
    // A new process resumes the thread: its first report is the first request of the turn.
    await t.instances.stop({ topicId: topic.id, memberId: member.id }, { force: false });
    t.say(topic.id, mention('codex') + ' third');
    await done(3);
    await checkUsage(t, topic.id, member.id, { ...spent, totalTokens: 50_927 });
    // Each turn: the first request, its repeated snapshot, the second request.
    assert.deepEqual(liveOutput, [20, 20, 27, 20, 20, 27, 20, 20, 27]);
  } finally {
    await t.close();
  }
});

test('ACP normalizes thoughtTokens into outputTokens only when outputExcludesThought is enabled', async () => {
  const thoughtMeta = acpClientPlugin(sdk, {
    id: 'thought-meta',
    title: 'Thought Meta',
    command: process.execPath,
    args: [script, 'thought'],
    outputExcludesThought: true,
    tokenFromMeta: (meta, field) => meta[`cognition.ai/${field}`],
  }, 'fixture ACP client reading thoughtTokens from metadata');
  const thoughtSupersede = acpClientPlugin(sdk, {
    id: 'thought-supersede',
    title: 'Thought Supersede',
    command: process.execPath,
    args: [script, 'thought-supersede'],
    append: 'supersede',
    outputExcludesThought: true,
  }, 'fixture superseding ACP client with separate thoughtTokens');

  const t = await testHost(undefined, [thoughtMeta, thoughtSupersede]);
  try {
    const res = await fetch(`${t.host.url}/api/config`, {
      method: 'PUT', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        scope: 'plugin:adapter-acp',
        updates: {
          clients: JSON.stringify([
            { id: 'split-thought', title: 'Split Thought', command: process.execPath, args: [script, 'thought'], outputExcludesThought: true },
            { id: 'inclusive-thought', title: 'Inclusive Thought', command: process.execPath, args: [script, 'thought'] },
          ]),
        },
      }),
    });
    assert.equal(res.status, 200);

    const topic = t.topics.create({ title: 'Thought token normalization' });
    const events: { memberId: string; usage: Usage }[] = [];
    t.host.runtime._listen('instance.event', (payload) => {
      const { topicId, memberId, event } = payload as Events['instance.event'];
      if (topicId === topic.id && event.type === 'usage') events.push({ memberId, usage: event.usage });
    });
    const reports = (memberId: string) => events.filter((event) => event.memberId === memberId).map((event) => event.usage);
    const runTurn = async (member: { id: string; handle: string }, text: string, count: number, expected: Usage) => {
      t.say(topic.id, `${mention(member.handle)} ${text}`);
      await until(() => t.a2a.turns(topic.id, { memberId: member.id }).filter((turn) => turn.status !== 'running').length === count, `${member.handle} turn ${count}`);
      const turn = await checkUsage(t, topic.id, member.id, expected);
      assert.equal('thoughtTokens' in (turn.usage ?? {}), false, 'thoughtTokens is normalized into outputTokens and not leaked onto Usage');
    };

    const split = t.members.save({ name: 'Split', handle: 'split', adapter: 'split-thought' });
    await runTurn(split, 'normal', 1, { inputTokens: 100, outputTokens: 105, totalTokens: 205 });
    assert.deepEqual(reports(split.id), [
      { outputTokens: 40 },
      { inputTokens: 100, outputTokens: 105, totalTokens: 205 },
    ], 'live thoughtTokens snapshot merges without double-counting when the final reply arrives');
    await runTurn(split, '!thought-only', 2, { inputTokens: 10, outputTokens: 60 });
    await runTurn(split, '!thought-zero', 3, { inputTokens: 10, outputTokens: 0 });
    await runTurn(split, '!thought-absent', 4, { inputTokens: 10, outputTokens: 30 });

    const inclusive = t.members.save({ name: 'Inclusive', handle: 'inclusive', adapter: 'inclusive-thought' });
    await runTurn(inclusive, 'normal', 1, { inputTokens: 100, outputTokens: 25, totalTokens: 205 });
    assert.deepEqual(reports(inclusive.id), [
      { inputTokens: 100, outputTokens: 25, totalTokens: 205 },
    ], 'thought-only intermediate report on an inclusive client does not emit an empty usage event');

    const meta = t.members.save({ name: 'Meta', handle: 'meta', adapter: 'thought-meta' });
    await runTurn(meta, '!thought-meta', 1, { inputTokens: 10, outputTokens: 40 });
    await runTurn(meta, '!thought-meta-zero', 2, { inputTokens: 10, outputTokens: 5 });

    const superMember = t.members.save({ name: 'Sup', handle: 'sup', adapter: 'thought-supersede' });
    const first = t.say(topic.id, `${mention(superMember.handle)} first`).message;
    await until(() => reports(superMember.id).length > 0, 'first supersede segment live usage');
    assert.deepEqual(reports(superMember.id)[0], { inputTokens: 100, outputTokens: 40 });
    t.a2a.send({ topicId: topic.id, from: { kind: 'member', id: 'owner' }, content: `${mention(superMember.handle)} second`, replyTo: first.id });
    await until(() => t.a2a.turns(topic.id, { memberId: superMember.id }).filter((turn) => turn.status !== 'running').length === 1, 'supersede turn to finish');
    await checkUsage(t, topic.id, superMember.id, { inputTokens: 300, outputTokens: 110, totalTokens: 410 });
  } finally {
    await t.close();
  }
});
