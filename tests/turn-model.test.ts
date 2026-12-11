import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { LiveTurn, TurnRecord } from '../src/core/a2a.ts';
import type { Notice } from '../src/core/notices.ts';
import type { Member, Message } from '../src/core/types.ts';
import { ResponsesModels } from '../src/plugins/adapter-codex/responses-model.ts';
import { mention, testHost, until } from './helpers.ts';

type Host = Awaited<ReturnType<typeof testHost>>;
const script = fileURLToPath(new URL('./fake-turn-model.ts', import.meta.url));
const command = (protocol: string, scenario = 'default') => `"${process.execPath}" "${script}" ${protocol} ${scenario}`;

function member(t: Host, name: string, adapter: string, command: string, model?: string) {
  return t.members.save({ name, adapter, options: { command, ...(model ? { model } : {}) } });
}

async function turns(t: Host, topic: string, memberId: string): Promise<TurnRecord[]> {
  const res = await fetch(`${t.host.url}/api/topics/${topic}/turns?memberId=${memberId}`);
  assert.equal(res.status, 200);
  return await res.json() as TurnRecord[];
}

async function say(t: Host, topic: string, agent: Member, text = 'hello', count = 1) {
  const existing = t.a2a.turns(topic, { memberId: agent.id }).length;
  t.say(topic, `${mention(agent.handle)}\n${text}`);
  await until(() => t.a2a.turns(topic, { memberId: agent.id }).filter((row) => row.status !== 'running').length === existing + count,
    `${agent.handle} to finish`);
  return (await turns(t, topic, agent.id))[0]!;
}

test('ACP records the selected model for each prompt, keeping execution and session changes distinct', async () => {
  const t = await testHost();
  try {
    const topic = t.topics.create({ title: 'ACP models' }).id;
    const agy = member(t, 'Gemini', 'agy', command('acp'));
    const first = await say(t, topic, agy, 'switch');
    assert.deepEqual([first.status, first.model, first.usage], ['completed', 'acp-default', null]);
    const second = await say(t, topic, agy, 'fail');
    assert.deepEqual([second.status, second.model, second.sessionId], ['failed', 'acp-next', first.sessionId]);

    t.say(topic, `${mention('gemini')}\nhold`);
    await until(() => t.a2a.live(topic)[0]?.model === 'acp-next', 'the running model to be recorded');
    const running = (await turns(t, topic, agy.id))[0]!;
    assert.deepEqual([running.status, running.model, running.usage], ['running', 'acp-next', null]);
    const state = await (await fetch(`${t.host.url}/api/topics/${topic}/state`)).json() as { live: LiveTurn[] };
    assert.equal(state.live[0]!.model, 'acp-next');
    await t.a2a.stop(topic, agy.id);
    await until(() => t.a2a.turns(topic, { memberId: agy.id })[0]?.status === 'canceled', 'the canceled turn to close');
    assert.equal((await turns(t, topic, agy.id))[0]!.model, 'acp-next');

    await t.instances.stop({ topicId: topic, memberId: agy.id }, { force: false });
    const resumed = await say(t, topic, agy);
    assert.deepEqual([resumed.model, resumed.sessionId], ['acp-resumed', first.sessionId]);
    t.members.save({ ...agy, options: { ...agy.options, model: 'changed-after-turn' } });
    assert.deepEqual((await turns(t, topic, agy.id)).map((row) => row.model), ['acp-resumed', 'acp-next', 'acp-next', 'acp-default']);

    for (const [name, scenario, configured, expected] of [
      ['Accepted', 'default', 'chosen', 'acp-confirmed'],
      ['Acknowledged', 'default', 'acknowledged', 'acknowledged'],
      ['Same notice', 'default', 'same-notice', 'acp-default'],
      ['Rejected', 'default', 'reject', 'acp-default'],
      ['Legacy', 'legacy', undefined, 'acp-legacy'],
      ['Empty option', 'empty-option', undefined, null],
      ['Unknown', 'unknown', 'no-model-option', null],
    ] as const) {
      const agent = member(t, name, 'agy', command('acp', scenario), configured);
      assert.equal((await say(t, topic, agent)).model, expected, name);
    }
  } finally {
    await t.close();
  }
});

test('Codex records scoped reroutes and attributed Responses models while session defaults are unknown', async () => {
  const t = await testHost();
  try {
    const topic = t.topics.create({ title: 'Codex models' }).id;
    const codex = member(t, 'Codex', 'codex', command('codex'), 'explicit-loses-to-report');
    assert.equal((await say(t, topic, codex)).model, null);
    assert.equal((await say(t, topic, codex, 'body')).model, 'fixture-model-b');
    assert.equal((await say(t, topic, codex, 'late-body')).model, 'fixture-model-b');
    assert.equal((await say(t, topic, codex, 'reroute')).model, 'codex-rerouted');
    const own = await say(t, topic, codex, 'self', 2);
    assert.deepEqual([own.origin, own.model, own.usage], ['self', null, null]);
    assert.equal([...t.a2a.settledUsage(0, Number.MAX_SAFE_INTEGER)].find(turn => turn.id === own.id)?.client, 'codex');
    assert.deepEqual((await turns(t, topic, codex.id)).slice(0, 2).map((row) => row.model), [null, null]);
    await t.instances.stop({ topicId: topic, memberId: codex.id }, { force: false });
    assert.equal((await say(t, topic, codex, 'body')).model, 'fixture-model-b');
    const explicit = member(t, 'Explicit', 'codex', command('codex', 'unknown'), 'sent-to-thread');
    assert.equal((await say(t, topic, explicit)).model, null);
  } finally {
    await t.close();
  }
});

test('Claude records the main model and uses only a configuration actually passed as fallback', async () => {
  const t = await testHost();
  try {
    const topic = t.topics.create({ title: 'Claude models' }).id;
    const claude = member(t, 'Claude', 'claude', command('claude'), 'explicit-loses-to-report');
    assert.equal((await say(t, topic, claude)).model, 'claude-main');
    const explicit = member(t, 'Explicit', 'claude', command('claude', 'explicit'), 'sent-to-claude');
    assert.equal((await say(t, topic, explicit)).model, 'sent-to-claude');
  } finally {
    await t.close();
  }
});

test('Claude settles on the real result after a resumed session\'s empty notification frame', async () => {
  const t = await testHost();
  try {
    const topic = t.topics.create({ title: 'Claude notification prelude' }).id;
    const clay = member(t, 'Clay', 'claude', command('claude', 'notification-prelude'));
    const turn = await say(t, topic, clay);
    assert.equal(turn.status, 'completed', turn.error ?? undefined);
    assert.equal(turn.usage?.inputTokens, 12, 'the empty frame does not leave zero usage behind');
    assert.equal(t.messages.page(topic).filter((message) => message.from.id === clay.id).at(-1)?.content, 'Fixture reply');

    const quietTopic = t.topics.create({ title: 'Claude notification only' }).id;
    const quiet = member(t, 'Quiet', 'claude', command('claude', 'notification-only'));
    const empty = await say(t, quietTopic, quiet);
    assert.equal(empty.status, 'failed');
    assert.match(empty.error ?? '', /没有产出任何内容/, 'an empty turn is still reported as one that produced nothing');

    // A message boundary alone (id with no text) is not an answer, so the replayed frame is still held.
    const namedTopic = t.topics.create({ title: 'Claude empty message' }).id;
    const named = member(t, 'Named', 'claude', command('claude', 'notification-empty-message'));
    const namedTurn = await say(t, namedTopic, named);
    assert.equal(namedTurn.status, 'completed', namedTurn.error ?? undefined);
    assert.equal(t.messages.page(namedTopic).filter((message) => message.from.id === named.id).at(-1)?.content, 'Fixture reply');

    // The answer is cut off after the replayed frame: partial text and the exit stay, it is not an empty turn.
    const cutTopic = t.topics.create({ title: 'Claude partial exit' }).id;
    const cut = member(t, 'Cut', 'claude', command('claude', 'notification-partial-exit'));
    const cutTurn = await say(t, cutTopic, cut);
    assert.equal(cutTurn.status, 'failed');
    assert.match(cutTurn.error ?? '', /code 17/);
    assert.match(cutTurn.error ?? '', /Fixture interrupted transport/);
    assert.doesNotMatch(cutTurn.error ?? '', /没有产出任何内容/);
    assert.equal(t.messages.page(cutTopic).filter((message) => message.from.id === cut.id).at(-1)?.content, 'Fixture partial');

    // A real turn that answered nothing keeps its own usage; the replayed notification's zero does not win.
    const silentTopic = t.topics.create({ title: 'Claude silent answer' }).id;
    const silent = member(t, 'Silent', 'claude', command('claude', 'notification-empty-answer'));
    const silentTurn = await say(t, silentTopic, silent);
    assert.equal(silentTurn.status, 'failed');
    assert.match(silentTurn.error ?? '', /没有产出任何内容/);
    assert.deepEqual(silentTurn.usage && { inputTokens: silentTurn.usage.inputTokens, outputTokens: silentTurn.usage.outputTokens },
      { inputTokens: 24, outputTokens: 6 });
  } finally {
    await t.close();
  }
});

test('multiline response diagnostics are consumed and same-thread item evidence is preferred', () => {
  const observed = new ResponsesModels();
  const now = Date.now();
  const log = new Date(now).toISOString() + ' TRACE ';
  const frame = (id: string, model: string, output: { id: string }[], thread?: string) =>
    ({ type: 'response.completed', response: { id, model, output, prompt_cache_key: thread, text: 'private trace text' } });
  const sse = log + 'codex_api::sse::responses: SSE event: '
    + JSON.stringify(frame('resp_1', 'from-item', [{ id: 'reply' }]), null, 2);
  for (const line of sse.split('\n')) assert.equal(observed.read(line), true);
  const ws = log + 'tungstenite::protocol: Received message ' + JSON.stringify(frame('resp_2', 'from-thread', [], 'thread'));
  assert.equal(observed.read(ws), true);
  assert.equal(observed.read(new Date(now).toISOString() + ' ERROR client: ordinary error'), false);
  assert.equal(observed.modelFor('thread', now, new Set(['reply'])), 'from-item');
  assert.equal(observed.modelFor('thread', now, new Set()), 'from-thread');
  assert.equal(observed.modelFor('other-thread', now, new Set()), undefined);
  assert.equal(observed.modelFor('thread', now + 1, new Set(['reply'])), 'from-item');
  assert.equal(observed.modelFor('thread', now + 1, new Set()), undefined);
});

test('Codex excludes responses seen before dispatch even when they finish during the next turn', () => {
  const observed = new ResponsesModels();
  const now = Date.now();
  const header = (at: number) => new Date(at).toISOString() + ' TRACE codex_api::sse::responses: SSE event: ';
  const record = (at: number, event: object) => observed.read(header(at) + JSON.stringify(event));
  const reply = new Set(['reply']);
  const old = { id: 'old', model: 'previous', prompt_cache_key: 'thread', output: [{ id: 'reply' }] };
  record(now, { type: 'response.created', response: old });
  observed.read(header(now + 1) + '{"type":"response.completed",');
  observed.beginDispatch();
  observed.read('"response":' + JSON.stringify({ ...old, id: 'multiline' }) + '}');
  record(now + 1, { type: 'response.completed', response: old });
  assert.equal(observed.modelFor('thread', now, reply), undefined);

  const current = { id: 'current', model: 'served', output: [{ id: 'reply' }] };
  record(now - 1, { type: 'response.completed', response: current });
  record(now + 1, { type: 'response.completed', response: { ...current, id: 'other', model: 'foreign', prompt_cache_key: 'other-thread' } });
  assert.equal(observed.modelFor('thread', now, reply), 'served');
  assert.equal(observed.modelFor('thread', now, new Set()), undefined);
  observed.beginDispatch();
  assert.equal(observed.modelFor('thread', now, reply), undefined);
});

test('historical reply projection keeps two attributable Codex mismatches without a member notice', async () => {
  let t = await testHost();
  try {
    const topic = t.topics.create({ title: 'Model history' }).id;
    const codex = member(t, 'Codex', 'codex', command('codex'), 'fixture-model-a');
    const cards = async () => {
      const items = await (await fetch(t.host.url + '/api/notices')).json() as Notice[];
      return items.filter(({ key }) => key === 'member-health:' + codex.id);
    };
    const first = await say(t, topic, codex, 'body');
    const second = await say(t, topic, codex, 'body');
    assert.deepEqual([first.model, first.modelMismatch, second.model, second.modelMismatch],
      ['fixture-model-b', 'fixture-model-a', 'fixture-model-b', 'fixture-model-a']);
    // A mismatch is shown on the reply; it is not something the owner has to handle.
    assert.equal((await cards()).length, 0);

    const aliased = member(t, 'Alias', 'codex', command('codex'), 'fixture-alias');
    const declared = await say(t, topic, aliased, 'body');
    assert.deepEqual([declared.model, declared.modelMismatch], ['fixture-model-b', undefined]);
    const defaulted = member(t, 'Default', 'codex', command('codex'));
    const followDefault = await say(t, topic, defaulted, 'body');
    assert.deepEqual([followDefault.model, followDefault.modelMismatch], ['fixture-model-b', undefined]);

    assert.equal(Object.hasOwn(t.messages.get(first.replyId)!, 'model'), false);
    await t.close(true);
    t = await testHost(t.home);
    const url = t.host.url + '/api/topics/' + topic;
    const saved = await (await fetch(url + '/messages?summary=true&before=' + t.messages.get(second.replyId)!.seq)).json();
    const detail = await (await fetch(url + '/messages/' + first.replyId)).json();
    const state = await (await fetch(url + '/state?from=1&summary=true')).json();
    const expected = ['fixture-model-b', 'fixture-model-a'];
    const facts = (row: { model?: string; modelMismatch?: string }) => [row.model, row.modelMismatch];
    assert.deepEqual(facts(detail), expected);
    assert.deepEqual(facts(saved.find((row: Message) => row.id === first.replyId)), expected);
    assert.deepEqual(facts(state.messages.find((row: Message) => row.id === first.replyId)), expected);
    assert.deepEqual(facts(state.turns.find((row: TurnRecord) => row.id === first.id)), expected);
    assert.equal((await cards()).length, 0);
  } finally {
    await t.close();
  }
});

test('a retry projects its own model even when the earlier reply and model are still in history', async () => {
  let sends = 0;
  let finish: (() => void) | undefined;
  const t = await testHost(undefined, [{
    name: 'model-attempts',
    needs: ['instances'],
    start(ctx) {
      ctx.effect(ctx.get('instances').registerAdapter('model-attempts', {
        title: 'Model attempts',
        applies: { tools: 'live', prompt: 'live', model: 'live', options: 'live' },
        detect: async () => ({ installed: true }),
        open(ctx) {
          return {
            start: async () => 'attempt-session',
            send({ turnId: turn }) {
              if (++sends === 1) {
                ctx.emit({ type: 'model', turn, model: 'first-model' });
                ctx.emit({ type: 'text', turn, delta: 'first output' });
                ctx.emit({ type: 'turn_end', turn, outcome: 'failed', error: 'fixture failure' });
              } else {
                finish = () => {
                  ctx.emit({ type: 'model', turn, model: 'retry-model' });
                  ctx.emit({ type: 'text', turn, delta: 'retry output' });
                  ctx.emit({ type: 'turn_end', turn, outcome: 'completed' });
                };
              }
            },
            answer() {},
            async interrupt() {},
            async stop() {},
          };
        },
      }));
    },
  }]);
  try {
    const topic = t.topics.create({ title: 'In-place retry model' }).id;
    const fixture = member(t, 'Retry fixture', 'model-attempts', '', 'first-model');
    const original = await say(t, topic, fixture);
    assert.equal(original.model, 'first-model');
    t.members.save({ ...fixture, options: { model: 'retry-model' } });
    t.a2a.retry(topic, original.replyId, original.id);
    await until(() => finish !== undefined, 'the second execution to start');
    const url = t.host.url + '/api/topics/' + topic + '/messages/' + original.replyId;
    assert.equal((await (await fetch(url)).json()).model, undefined);
    // Save different settings while the execution is running. Its comparison still uses the opening snapshot.
    t.members.save({ ...fixture, options: { model: 'mid-turn-edit' } });
    finish!();
    await until(() => t.a2a.turns(topic)[0]?.status === 'completed', 'the retry to complete');
    const message = await (await fetch(url)).json();
    const rows = await turns(t, topic, fixture.id);
    assert.deepEqual([message.id, message.turnId, message.model, message.modelMismatch], [original.replyId, rows[0]!.id, 'retry-model', undefined]);
    assert.deepEqual(rows.map((row) => row.model), ['retry-model', 'first-model']);
  } finally {
    await t.close();
  }
});
