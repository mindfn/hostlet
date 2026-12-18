import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { Member } from '../src/core/types.ts';
import { mention, testDirectory, testHost, until } from './helpers.ts';

type Host = Awaited<ReturnType<typeof testHost>>;
const script = fileURLToPath(new URL('./fake-codex-options.ts', import.meta.url));
const ROUTING_FAILED = 'workspace routing discovery failed';

function fixture(t: TestContext, turnError: object) {
  const directory = testDirectory('codex-failure-');
  const state = join(directory, 'state.json');
  writeFileSync(state, JSON.stringify({ turnError }));
  const args = [process.execPath, script, state, join(directory, 'trace.jsonl')];
  return { command: args.map((arg) => `"${arg}"`).join(' ') };
}

async function sendTurn(host: Host, topicId: string, member: Member) {
  const turns = () => host.a2a.turns(topicId, { memberId: member.id });
  const previous = turns().length;
  host.say(topicId, `${mention(member.handle)}\nFixture prompt`);
  await until(() => turns().length === previous + 1 && turns()[0]!.status !== 'running', 'Codex fixture turn to end');
  return turns()[0]!;
}

test('a failed Codex turn keeps the route discovery message as its reason', async (t) => {
  const client = fixture(t, { message: `Error running remote compact task: ${ROUTING_FAILED}`, codexErrorInfo: 'other' });
  const host = await testHost();
  t.after(() => host.close());
  const topic = host.topics.create({ title: 'Codex route discovery' });
  const member = host.members.save({ name: 'Codex', handle: 'codex', adapter: 'codex', options: { command: client.command } });
  const turn = await sendTurn(host, topic.id, member);
  assert.equal(turn.status, 'failed');
  assert.equal(turn.failure, undefined);
  assert.match(turn.error ?? '', /workspace routing discovery failed/);
});

test('a Codex failure carries no class beyond its error', async (t) => {
  const client = fixture(t, { message: 'the model returned an unexpected response', codexErrorInfo: 'other' });
  const host = await testHost();
  t.after(() => host.close());
  const topic = host.topics.create({ title: 'Codex generic failure' });
  const member = host.members.save({ name: 'Codex Other', handle: 'codex', adapter: 'codex', options: { command: client.command } });
  const turn = await sendTurn(host, topic.id, member);
  assert.equal(turn.status, 'failed');
  assert.equal(turn.failure, undefined);
});

test('a Codex usage limit is a plain failure with its message, no class or retry time', async (t) => {
  const client = fixture(t, { message: 'You have hit your usage limit', codexErrorInfo: 'usageLimitExceeded' });
  const host = await testHost();
  t.after(() => host.close());
  const topic = host.topics.create({ title: 'Codex usage limit' });
  const member = host.members.save({ name: 'Codex Limit', handle: 'codex', adapter: 'codex', options: { command: client.command } });
  const turn = await sendTurn(host, topic.id, member);
  assert.equal(turn.status, 'failed');
  assert.equal(turn.failure, undefined);
  assert.equal('retryAt' in turn, false);
  assert.match(turn.error ?? '', /usage limit/);
});
