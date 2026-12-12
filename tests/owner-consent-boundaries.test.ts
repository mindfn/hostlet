import assert from 'node:assert/strict';
import { test } from 'node:test';
import { object } from '../src/core/ops.ts';
import { mention, testHost } from './helpers.ts';

test('a main-line quote of an approval card keeps its usual recipient; a direct reply goes to the requester; a mention wins', async (suite) => {
  const h = await testHost();
  suite.after(() => h.close());
  const ann = h.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const bob = h.members.save({ name: 'Bob', handle: 'bob', adapter: 'echo' });
  const entry = h.host.runtime.get('entry');
  const cards = h.host.runtime.get('cards');
  const result: Record<string, string[]> = {};
  for (const mode of ['quote', 'reply', 'mention'] as const) {
    const topicId = h.topics.create({ title: 'recipient check ' + mode, defaultMember: bob.id }).id;
    await entry.say('members.save', { id: '@bob', options: { effort: 'high' } }, { member: ann, topicId, why: 'test' });
    const card = cards.pending({ topicId })[0]!;
    const content = mode === 'mention' ? mention('bob') + ' 请看一下' : '讨论这件事';
    const res = await fetch(`${h.host.url}/api/topics/${topicId}/messages`, {
      method: 'POST', headers: { origin: h.host.url, 'Content-Type': 'application/json' },
      body: JSON.stringify({ content, ...(mode === 'quote' ? { quote: card.id } : { replyTo: card.id }) }),
    });
    assert.equal(res.status, 200);
    const { message } = await res.json() as { message: { to: string[]; thread: string | null } };
    result[mode] = message.to.map((id) => h.members.get(id)!.name);
    assert.equal(message.thread === null, mode === 'quote');
    assert.equal((cards.get(card.id)!.parts[0] as { state: string }).state, 'pending');
  }
  assert.deepEqual(result, { quote: ['Bob'], reply: ['Ann'], mention: ['Bob'] });
});

test('words stay usable for a configured window longer than the default retention', async (suite) => {
  const h = await testHost(undefined, [{
    name: 'consent-calendar', needs: ['entry'],
    start(ctx) {
      const entry = ctx.get('entry');
      ctx.effect(entry.group('calendar', 'consent window fixture'));
      ctx.effect(entry.op({
        name: 'calendar.label', about: 'Sample label', agent: 'approve',
        http: ['POST', '/api/calendar/label'], input: object({ name: { type: 'string' } }, ['name']),
        bind: ({ name }) => name, run: () => 'ok',
      }));
    },
  }]);
  suite.after(() => h.close());
  const member = h.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const topicId = h.topics.create({ title: 'Calendar fixture' }).id;
  const cards = h.host.runtime.get('cards'), entry = h.host.runtime.get('entry');
  h.config.set('settings', 'approval.consentWindow', 8 * 1440);
  const caller = { topicId, member, why: 'test' };
  await entry.say('calendar.label', { name: 'calendar' }, caller);
  const card = cards.pending({ topicId })[0]!;
  const send = async (body: object) => {
    const r = await fetch(`${h.host.url}/api/topics/${topicId}/messages`, {
      method: 'POST', headers: { origin: h.host.url, 'Content-Type': 'application/json' }, body: JSON.stringify({ ...body, targets: [] }),
    });
    assert.equal(r.status, 200);
    return (await r.json() as { message: { id: string; createdAt: number } }).message;
  };
  const reply = await send({ content: '可以', replyTo: card.id });
  const clock = suite.mock.method(Date, 'now', () => reply.createdAt + 7.5 * 86_400_000);
  try {
    await send({ content: '今天的安排' });
    await entry.invoke('host.approval_consent', { consent: reply.id }, caller);
    assert.equal((cards.get(card.id)!.parts[0] as { state: string }).state, 'answered');
  } finally {
    clock.mock.restore();
  }
});
