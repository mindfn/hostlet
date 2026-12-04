import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { mention, pauseTurnInput, testHost, until } from './helpers.ts';

async function fixture(adapter = 'echo') {
  const t = await testHost();
  const member = t.members.save({ name: 'Ann', handle: 'ann', adapter });
  const topic = t.topics.create({ title: '交接' });
  const file = join(topic.dir, 'handoff', 'ann.md');
  const request = async () => {
    const response = await fetch(`${t.host.url}/api/topics/${topic.id}/seal`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ memberId: member.id }),
    });
    assert.equal(response.status, 200, await response.text());
    return t.messages.page(topic.id).findLast(message => message.from.kind === 'system' && message.to.includes(member.id))!;
  };
  return { t, member, topic, file, request };
}

test('a queued handoff belongs to the new request even when an ordinary turn sees the old request in its history', async (test) => {
  const { t, member, topic, file, request } = await fixture('plain');
  test.after(() => t.close());
  const previous = await request();
  await until(() => existsSync(file), 'the first handoff');

  const resume = pauseTurnInput(t);
  test.after(resume);
  const ordinary = t.say(topic.id, `${mention('ann')} 继续原工作\n!say 普通回合的答复`).message;
  const next = await request();
  assert.notEqual(next.id, previous.id);
  assert.equal((await request()).id, next.id, 'there is only one outstanding request');
  resume();

  await until(() => !!t.messages.readBy(next.id), 'a reply to the new request');
  const earlierReply = t.messages.readBy(ordinary.id)!;
  const earlierTurn = t.a2a.turns(topic.id).find(turn => turn.replyId === earlierReply.id)!;
  assert.ok(earlierTurn.inputText.includes(previous.content));
  assert.deepEqual(earlierReply.read, [ordinary.id]);
  assert.equal(earlierReply.content, '普通回合的答复');
  assert.equal(readFileSync(file, 'utf8').trim(), t.messages.readBy(next.id)!.content);
  assert.equal(t.instances.session(topic.id, member.id), undefined);
});

test('the latest independent answer to a handoff supplies the notes even when a different answer carries the turn', async (test) => {
  const { t, member, topic, file, request } = await fixture();
  test.after(() => t.close());
  const resume = pauseTurnInput(t);
  test.after(resume);
  const ordinary = t.say(topic.id, `${mention('ann')} 处理两件事\n!say NO_REPLY`).message;
  const asked = await request();
  t.a2a.markRead(topic.id, member.id, asked.id);
  const post = (replyTo: string, content: string) => t.a2a.send({
    topicId: topic.id, from: { kind: 'member', id: member.id }, replyTo, content,
  }).message;
  post(asked.id, '草稿');
  const notes = post(asked.id, '完成第一步，下次从第二步继续。');
  const other = post(ordinary.id, '另一件事已办妥。');
  assert.equal(existsSync(file), false, 'wait for a successful turn end');
  resume();

  await until(() => !t.a2a.live(topic.id).length, 'both answers to settle');
  assert.equal(t.a2a.turns(topic.id)[0]!.replyId, other.id);
  assert.deepEqual(t.messages.get(other.id)!.read, [ordinary.id]);
  assert.equal(t.messages.readBy(asked.id)?.id, notes.id);
  assert.equal(readFileSync(file, 'utf8').trim(), notes.content);
  assert.equal(t.instances.session(topic.id, member.id), undefined);
});

for (const outcome of ['silent', 'failed', 'canceled'] as const) {
  test(`a ${outcome} handoff keeps the session and allows a fresh request`, async (test) => {
    const { t, member, topic, file, request } = await fixture();
    test.after(() => t.close());
    t.a2a.hold(true);
    const command = { silent: '!say NO_REPLY', failed: '!say 未完成\n!fail', canceled: '!slow 500' }[outcome];
    t.say(topic.id, `${mention('ann')} 本轮工作\n${command}`);
    const asked = await request();
    t.a2a.hold(false);
    if (outcome === 'canceled') {
      await until(() => !!t.a2a.live(topic.id)[0]?.dispatchedAt, 'request to reach the member');
      await t.a2a.stop(topic.id, member.id);
    }
    await until(() => !t.a2a.live(topic.id).length, 'handoff turn to settle');
    const turn = t.a2a.turns(topic.id)[0]!;
    assert.equal(turn.status, outcome === 'silent' ? 'completed' : outcome);
    assert.ok((turn.silent?.read ?? t.messages.get(turn.replyId)!.read).includes(asked.id));
    assert.equal(existsSync(file), false);
    assert.ok(t.instances.session(topic.id, member.id));

    const retry = await request();
    assert.notEqual(retry.id, asked.id);
    await until(() => existsSync(file), 'the new request to seal the session');
    assert.equal(readFileSync(file, 'utf8').trim(), t.messages.readBy(retry.id)?.content);
    assert.equal(t.instances.session(topic.id, member.id), undefined);
  });
}
