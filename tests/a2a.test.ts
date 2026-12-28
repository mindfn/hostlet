import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { findMentions, MENTION_MARK } from '../src/core/mentions.ts';
import { leadingMentionEnd } from '../console/sdk-browser/mentions.mjs';
import { mentions } from 'hostlet/sdk';
import type { Message, TurnInput } from '../src/core/types.ts';
import type { Card } from '../src/sdk/contracts.ts';
import type { Events, Plugin } from '../src/runtime/runtime.ts';
import { echoAdapter } from './fixtures/echo-adapter.ts';
import { Phase } from '../src/sdk/hooks.ts';
import { mention, onPhase, runSessionMcp, testHost, until } from './helpers.ts';

type T = Awaited<ReturnType<typeof testHost>>;

function setup(t: T) {
  const a = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const b = t.members.save({ name: 'Bob', handle: 'bob', adapter: 'echo' });
  const p = t.members.save({ name: 'Pat', handle: 'pat', adapter: 'plain' });
  const topic = t.topics.create({ title: 't' });
  // Nothing runs and no agent has anything left to read (what waits for the owner is the owner's to read).
  const idle = () => t.a2a.live(topic.id).length === 0 && t.a2a.unread(topic.id).every((u) => u.memberId === 'owner');
  return { a, b, p, topic, idle };
}

test('mentions: only line starts count, longest handle wins, code blocks are skipped', () => {
  const handles = [{ memberId: 'o', handle: 'opus' }, { memberId: 'o45', handle: 'opus-45' }, { memberId: 'b', handle: 'bob' }];
  assert.deepEqual(findMentions('@opus-45 hi', handles), ['o45']);
  assert.deepEqual(findMentions('please ask @bob', handles), []);
  assert.deepEqual(findMentions('> @bob @opus look\ntext', handles), ['b', 'o']);
  assert.deepEqual(findMentions('```\n@bob\n```\n- @opus go', handles), ['o']);
  assert.deepEqual(findMentions('@bobby hi', handles), []);
});

test('leading mention parsing keeps Markdown and unrecognized text intact', () => {
  const handles = [{ memberId: 'a', handle: 'ann', aliases: ['@安'] }, { memberId: 'b', handle: 'bob' }, { memberId: 'ops', handle: 'all-ops' }];
  const prose = '  > 1. @BOB，@ann [查看](#chat-top_note)\r\n- @ann @unknown @bob 保持原样\r\n句中 @ann';
  const code = '\r\n````text\r\n@all\r\n```\r\n@all-ops\r\n````\r\n```\r\n@all-ops';
  assert.deepEqual(mentions.parse(prose + code, handles), {
    targets: ['b', 'a'], rest: '  > 1. [查看](#chat-top_note)\r\n- @unknown @bob 保持原样\r\n句中 @ann' + code,
  });
  assert.deepEqual(mentions.parse('@all-ops @安 @all 查看', handles), {
    targets: ['ops', 'a', 'b'], rest: '查看',
  });
  assert.deepEqual(mentions.parse('@ann，检查一下', handles), { targets: ['a'], rest: '，检查一下' });
  assert.deepEqual(mentions.parse('@İ 内容', [{ memberId: 'i', handle: 'i\u0307' }]), { targets: ['i'], rest: '内容' });
  assert.deepEqual(mentions.parse('@all 查看', []), { targets: [], rest: '@all 查看' });
});

test('leading mention emphasis ends on the first line and does not expand @all', () => {
  const handles = [{ memberId: 'a', handle: 'ann' }, { memberId: 'b', handle: 'bob' }];
  assert.equal(leadingMentionEnd('@all @bob go', handles), 0);
  const prefix = '> @bob，@ann';
  assert.equal(leadingMentionEnd(prefix + ' ask @bob\r\n@ann @bob again', handles), prefix.length);
  assert.equal(leadingMentionEnd('Text @bob\n@ann', handles), 0);
});

test('marked mentions recognize known handles in prose in order and skip code', () => {
  const handles = [{ memberId: 'o', handle: 'opus' }, { memberId: 'o45', handle: 'opus-45' }, { memberId: 'b', handle: 'bob' }];
  const marked = { markedOnly: true };
  assert.deepEqual(findMentions('请问 @bob', handles, marked), []);
  assert.deepEqual(findMentions(`问问${mention('bob')}，再问（${mention('opus-45')}）。`, handles, marked), ['b', 'o45']);
  assert.deepEqual(findMentions(`${mention('opus')} ${mention('bob')} ${mention('opus')}`, handles, marked), ['o', 'b']);
  assert.deepEqual(findMentions(`foo${mention('bob')} a_b${mention('opus')} ${mention('bobby')}`, handles, marked), []);
  const code = '```text\n' + mention('bob') + '\n```\n`' + mention('opus') + '`\n``' + mention('opus-45') + '``\n```\n' + mention('bob');
  assert.deepEqual(findMentions(code, handles, marked), []);
});

test('people select recipients with marked mentions and bare handles follow the conversation', async () => {
  const t = await testHost();
  const { a, b, p, topic, idle } = setup(t);
  const owner = { kind: 'member' as const, id: 'owner' };
  assert.deepEqual(t.say(topic.id, `${mention('ann')} 先看一下`).targets, [a.id]);
  await until(idle, 'ann to reply');
  assert.deepEqual(t.say(topic.id, '@bob pasted as plain text').targets, [a.id]);
  await until(idle, 'ann to reply');
  assert.deepEqual(t.say(topic.id, '```\n' + mention('bob') + '\n```\n`' + mention('bob') + '`').targets, [a.id], 'marked code also follows the conversation');
  await until(idle, 'ann to reply to code');
  assert.deepEqual(t.say(topic.id, `还有一个问题，${mention('bob')} 你觉得呢`).targets, [b.id]);
  await until(idle, 'bob to reply');
  assert.deepEqual(t.say(topic.id, `${mention('ann')} 你去问问 ${mention('bob')} ${mention('pat')}`).targets, [a.id, b.id, p.id]);
  await until(idle, 'all three to reply');
  const fromAnn = t.messages.page(topic.id, { limit: 50 }).find((m) => m.from.id === a.id)!;
  assert.deepEqual(t.a2a.send({ topicId: topic.id, from: owner, content: `这个让 ${mention('bob')} 来看`, replyTo: fromAnn.id }).targets, [b.id]);
  await until(idle, 'bob to reply');

  const bobTurns = () => t.a2a.turns(topic.id).filter((turn) => turn.memberId === b.id).length;
  const before = bobTurns();
  t.say(topic.id, `${mention('ann')} go\n!say 我看完了，可以问问 (at)bob`);
  await until(idle, 'ann to reply');
  assert.deepEqual(t.messages.page(topic.id, { limit: 50 }).at(-1)!.to, ['owner'], 'a member that mentions another in the middle of a sentence hands nothing over to that peer and answers the owner');
  assert.deepEqual(t.a2a.send({ topicId: topic.id, from: { kind: 'member', id: a.id }, content: '顺便说一句，这是 @bob 提过的' }).targets, [], 'nor with a message of its own');
  assert.deepEqual(t.a2a.send({ topicId: topic.id, from: { kind: 'system', id: 'fixture' }, content: '提醒：@bob 提过的那件事' }).targets, [], 'nor does a plugin');
  await until(idle, 'nothing to start');
  assert.equal(bobTurns(), before, 'bob was not woken');
  await t.close();
});

test('a message with a mention wakes that member; its reply enters the history', async () => {
  const t = await testHost();
  const { topic, idle } = setup(t);
  const sent = t.say(topic.id, `${mention('ann')} hello`);
  assert.deepEqual(sent.message?.to, [t.members.list()[0]!.id], 'said is said: it is in the channel at once, addressed to ann');
  assert.equal(sent.message.content, '@ann hello');
  assert.equal(t.messages.get(sent.message.id)?.content, '@ann hello');
  const saved = JSON.parse(readFileSync(join(topic.dir, 'channel.jsonl'), 'utf8').trim().split('\n')[0]!) as Message;
  assert.deepEqual([saved.id, saved.content], [sent.message.id, '@ann hello']);
  await until(idle, 'turn to end');
  assert.ok(!t.turnInput(t.a2a.turns(topic.id)[0]).includes(MENTION_MARK));
  assert.deepEqual(t.history(topic.id), ['user: @ann hello', 'ann: Ann 收到：@ann hello  未展开 0 条。']);
  await t.close();
});

test('no mention follows the latest conversation or the configured default in a new topic', async () => {
  const t = await testHost();
  const { b, topic, idle } = setup(t);
  t.config.set('settings', 'a2a.defaultMember', b.id);
  t.say(topic.id, 'now?');
  await until(idle, 'default member to reply');
  assert.equal(t.history(topic.id).at(-1), 'bob: Bob 收到：now?  未展开 0 条。');
  t.say(topic.id, `${mention('ann')} you`);
  await until(idle, 'ann to reply');
  const again = t.say(topic.id, 'and again').message;
  await until(idle, 'last addressed to reply');
  assert.equal(t.history(topic.id).at(-1), `ann: Ann 收到：用户 在主线找你。（replyTo=${again.id}）  and again  未展开 0 条。`);
  await t.close();
});

test('an operational notice does not become the next conversation recipient', async () => {
  const t = await testHost();
  const { a, b, topic, idle } = setup(t);
  t.say(topic.id, `${mention('ann')} first`);
  await until(idle, 'ann to reply');
  const notice = t.a2a.send({ topicId: topic.id, from: { kind: 'system', id: 'fixture' }, content: '后台提醒', targets: [b.id] });
  assert.deepEqual(notice.targets, [b.id]);
  await until(idle, 'the notice to finish');
  assert.deepEqual(t.say(topic.id, '继续').targets, [a.id], 'the latest conversation member remains the recipient');
  await until(idle, 'ann to reply again');
  await t.close();
});

test('a fixed routing takes effect on the next unmentioned send and a mention does not move it', async () => {
  const t = await testHost();
  const { a, b, topic, idle } = setup(t);
  t.say(topic.id, `${mention('ann')} first`);
  await until(idle, 'ann to reply');
  t.topics.update(topic.id, { routing: { mode: 'fix', target: b.id } });
  assert.deepEqual(t.say(topic.id, 'use the fixed member').targets, [b.id]);
  await until(idle, 'bob to reply');
  t.say(topic.id, `${mention('ann')} explicit`);
  await until(idle, 'ann to reply explicitly');
  assert.deepEqual(t.say(topic.id, 'still for the fixed member').targets, [b.id], 'a mention is for that message only');
  await until(idle, 'bob to reply again');
  t.topics.update(topic.id, { routing: { mode: 'recent' } });
  assert.deepEqual(t.say(topic.id, 'back to the conversation').targets, [b.id], 'recent: the member the owner talked to last');
  await until(idle, 'bob to reply once more');
  await t.close();
});

test('a topic fixed to its channel delivers to nobody without a note, and replies still reach who they answer', async () => {
  const t = await testHost();
  const { a, topic, idle } = setup(t);
  t.topics.update(topic.id, { routing: { mode: 'fix', target: 'topic' } });
  const plain = t.say(topic.id, 'just for the channel');
  assert.deepEqual(plain.targets, []);
  assert.equal(plain.message.note, null);
  const own = t.a2a.send({ topicId: topic.id, from: { kind: 'member', id: 'owner' }, replyTo: plain.message.id, content: 'still nobody' });
  assert.deepEqual(own.targets, [], 'a reply to my own unaddressed message falls back to the channel');
  t.say(topic.id, `${mention('ann')} you this time`);
  await until(idle, 'ann to reply');
  const fromAnn = t.messages.page(topic.id).at(-1)!;
  assert.equal(fromAnn.from.id, a.id);
  assert.deepEqual(t.a2a.send({ topicId: topic.id, from: { kind: 'member', id: 'owner' }, replyTo: fromAnn.id, content: 'thanks' }).targets, [a.id]);
  await until(idle, 'ann to reply again');
  await t.close();
});

test('a member relay does not replace the member the owner was talking to', async () => {
  const t = await testHost();
  const { a, b, topic, idle } = setup(t);
  t.say(topic.id, `${mention('ann')} start\n!say (at)bob please take this`);
  await until(idle, 'the relay to finish');
  assert.deepEqual(t.say(topic.id, 'continue with Ann').targets, [a.id]);
  await until(idle, 'Ann to answer again');
  assert.equal(t.a2a.turns(topic.id).some((turn) => turn.memberId === b.id), true);
  await t.close();
});

test('a failed empty reply remains the conversation recipient', async () => {
  const t = await testHost();
  const { b, topic, idle } = setup(t);
  t.say(topic.id, `${mention('bob')} fail\n!fail`);
  await until(idle, 'Bob to fail');
  const reply = t.messages.page(topic.id).at(-1)!;
  assert.equal(reply.status, 'failed');
  assert.deepEqual(t.say(topic.id, 'retry with Bob').targets, [b.id]);
  await until(idle, 'Bob to retry');
  await t.close();
});

test('going back to recent keeps the current conversation', async () => {
  const t = await testHost();
  const { a, b, topic, idle } = setup(t);
  t.say(topic.id, `${mention('ann')} first`);
  await until(idle, 'Ann to answer');
  t.topics.update(topic.id, { routing: { mode: 'fix', target: b.id } });
  t.topics.update(topic.id, { routing: { mode: 'recent' } });
  assert.deepEqual(t.say(topic.id, 'continue with Ann').targets, [a.id]);
  await until(idle, 'Ann to answer again');
  await t.close();
});

test('a changed topic routing survives a host restart', async () => {
  const first = await testHost();
  const { b, topic, idle } = setup(first);
  first.say(topic.id, `${mention('ann')} first`);
  await until(idle, 'Ann to answer');
  first.topics.update(topic.id, { routing: { mode: 'fix', target: b.id } });
  const topicId = topic.id;
  await first.close(true);

  const second = await testHost(first.home);
  assert.deepEqual(second.say(topicId, 'use Bob after restart').targets, [b.id]);
  await until(() => second.a2a.live(topicId).length === 0 && second.a2a.unread(topicId).every((u) => u.memberId === 'owner'), 'Bob to answer');
  await second.close();
});

test('a new topic with no default falls to its sole available member', async () => {
  const t = await testHost();
  const { a, b, topic, idle } = setup(t);
  t.config.set('settings', 'a2a.defaultMember', b.id);
  t.config.set('settings', 'a2a.defaultMember', '');
  t.members.save({ ...b, enabled: false });
  t.topics.update(topic.id, { members: [a.id] });
  assert.deepEqual(t.say(topic.id, 'anyone?').targets, [a.id]);
  await until(idle, 'the only available member to reply');
  assert.equal(t.config.get('settings', 'a2a.defaultMember'), '');
  assert.deepEqual(t.host.runtime.get('notices').list(), []);
  await t.close();
});

test('a new topic with no default explains why a message has no recipient', async () => {
  const t = await testHost();
  const { topic } = setup(t);
  const many = t.say(topic.id, 'anyone?');
  assert.deepEqual(many.targets, []);
  assert.match(t.messages.get(many.message.id)?.note ?? '', /没有设置默认成员/);

  for (const m of t.members.list().filter((m) => m.adapter)) t.members.save({ ...m, enabled: false });
  const none = t.say(topic.id, 'nobody home');
  assert.deepEqual(none.targets, []);
  assert.match(none.message.note ?? '', /没有可投递的成员/);
  await t.close();
});

test('no mention can go back to an earlier available member in the conversation', async () => {
  const t = await testHost();
  const { a, b, topic, idle } = setup(t);
  t.say(topic.id, `${mention('ann')} first`);
  await until(idle, 'ann to reply');
  t.say(topic.id, `${mention('bob')} second`);
  await until(idle, 'bob to reply');
  assert.deepEqual(t.messages.repliers(topic.id), [b.id, a.id]);

  t.members.save({ ...b, enabled: false });
  assert.deepEqual(t.say(topic.id, 'go on').targets, [a.id]);
  await until(idle, 'ann to reply again');
  await t.close();
});

test('an empty reply does not make its member the next default recipient', async () => {
  const t = await testHost();
  const { a, b, topic, idle } = setup(t);
  t.say(topic.id, `${mention('ann')} first`);
  await until(idle, 'ann to answer');
  t.say(topic.id, `${mention('bob')} just read this\n!say NO_REPLY`);
  await until(idle, 'bob to read without replying');
  const quiet = t.messages.page(topic.id).at(-1)!;
  assert.equal(quiet.from.id, b.id);
  assert.equal(quiet.content, '');
  assert.deepEqual(t.messages.repliers(topic.id), [a.id]);
  assert.deepEqual(t.say(topic.id, 'follow up').targets, [a.id]);
  await until(idle, 'ann to answer the follow-up');
  await t.close();
});

test('historical reply recipients are ordered by their newest visible completed replies', async () => {
  const t = await testHost();
  const { a, b, topic, idle } = setup(t);
  for (const content of [`${mention('ann')} first`, `${mention('bob')} second`, `${mention('ann')} third`]) {
    t.say(topic.id, content);
    await until(idle, 'the member to answer');
  }
  assert.deepEqual(t.messages.repliers(topic.id), [a.id, b.id]);
  t.messages.remove(t.messages.page(topic.id).at(-1)!.id, 'owner');
  assert.deepEqual(t.messages.repliers(topic.id), [b.id, a.id]);
  assert.deepEqual(t.say(topic.id, 'follow up').targets, [b.id]);
  await until(idle, 'the last visible replier to answer');
  await t.close();
});

test('a failed turn remains conversation history and disabled history falls back to the global default', async () => {
  const t = await testHost();
  const { b, p, topic, idle } = setup(t);
  t.config.set('settings', 'a2a.defaultMember', b.id);
  t.say(topic.id, `${mention('bob')} work\n!fail`);
  await until(idle, 'the failed turn to end');
  assert.equal(t.messages.page(topic.id).at(-1)!.status, 'failed');
  assert.deepEqual(t.say(topic.id, 'try again').targets, [b.id]);
  await until(idle, 'bob to try again');

  t.members.save({ ...b, enabled: false });
  assert.equal(t.config.get('settings', 'a2a.defaultMember'), p.id);
  assert.deepEqual(t.say(topic.id, 'go on').targets, [p.id]);
  await until(idle, 'the new global default to answer');

  t.topics.update(topic.id, { routing: { mode: 'fix', target: p.id } });
  assert.deepEqual(t.say(topic.id, 'resume here').targets, [p.id]);
  await until(idle, 'the fixed member to answer');
  await t.close();
});

test('a fixed member that is disabled or outside the roster keeps its reason and does not fall back', async () => {
  const t = await testHost();
  const { a, b, p, topic } = setup(t);
  t.members.save({ ...b, enabled: false });
  const disabledFixed = t.topics.create({ title: 'Disabled fixed member' });
  t.topics.update(disabledFixed.id, { routing: { mode: 'fix', target: b.id } });
  t.config.set('settings', 'a2a.defaultMember', a.id);
  const disabled = t.say(disabledFixed.id, 'for my fixed member');
  assert.deepEqual(disabled.targets, []);
  assert.match(disabled.message.note ?? '', /固定交给的 Bob 已停用/);

  t.topics.update(topic.id, { members: [a.id], routing: { mode: 'fix', target: p.id } });
  const outsideLocal = t.say(topic.id, 'for the fixed member outside the roster');
  assert.deepEqual(outsideLocal.targets, []);
  assert.match(outsideLocal.message.note ?? '', /固定交给的 Pat 不在这个主题的成员名单里/);

  t.topics.update(topic.id, { members: [p.id], routing: { mode: 'recent' } });
  const global = t.say(topic.id, 'for my global default');
  assert.deepEqual(global.targets, []);
  assert.match(global.message.note ?? '', /默认回复成员 Ann 不在这个主题的成员名单里/);
  assert.equal(t.config.get('settings', 'a2a.defaultMember'), a.id);
  assert.deepEqual(t.host.runtime.get('notices').list(), []);
  await t.close();
});

test('disabling or removing the global default persists its replacement and updates one notice', async () => {
  const t = await testHost();
  const { a, b, p } = setup(t);
  const notices = t.host.runtime.get('notices');
  const setting = 'a2a.defaultMember';
  t.config.set('settings', setting, b.id);
  const changes: string[] = [];
  t.host.runtime._listen('config.changed', (event) => {
    const { scope, key } = event as Events['config.changed'];
    if (scope === 'settings' && key === setting) changes.push(t.config.get<string>(scope, key));
  });
  t.members.save({ ...p, enabled: false });
  assert.equal(t.config.get('settings', setting), b.id);
  assert.deepEqual(notices.list(), []);

  t.members.save({ ...b, enabled: false });
  assert.equal(t.config.get('settings', setting), a.id, 'skip Pat and wrap to Ann');
  const [initial] = notices.list();
  assert.ok(initial);
  assert.deepEqual([initial.key, initial.from, initial.open], ['a2a:default-member', { kind: 'system', id: 'a2a' }, 'members']);
  assert.match(initial.text, /Bob.*已停用.*切换为.*Ann/);

  t.members.save({ ...p, enabled: true });
  t.members.remove(a.id);
  assert.equal(t.config.get('settings', setting), p.id, 'choose the first enabled member when the former default is gone');
  assert.equal(notices.list().length, 1);
  assert.equal(notices.list()[0]!.id, initial.id);
  assert.match(notices.list()[0]!.text, /已移除.*切换为.*Pat/);

  t.members.save({ ...p, enabled: false });
  assert.equal(t.config.get('settings', setting), '');
  assert.equal(JSON.parse(readFileSync(join(t.home, 'settings.json'), 'utf8'))[setting], '');
  assert.equal(notices.list().length, 1);
  assert.equal(notices.list()[0]!.id, initial.id);
  assert.match(notices.list()[0]!.text, /Pat.*已停用.*已清空全局默认/);
  assert.deepEqual(changes, [a.id, p.id, '']);
  await t.close();
});

test('the first post in a new topic repairs a disabled default loaded from a hand edit', async () => {
  const t = await testHost();
  const { a, b, p, topic, idle } = setup(t);
  const setting = 'a2a.defaultMember';
  t.members.save({ ...b, enabled: false });
  t.config.set('settings', setting, a.id);
  const file = join(t.home, 'settings.json');
  const values = JSON.parse(readFileSync(file, 'utf8'));
  writeFileSync(file, JSON.stringify({ ...values, [setting]: b.id }));
  await until(() => t.config.get('settings', setting) === b.id, 'the host to read the hand-edited settings');

  const sent = t.say(topic.id, 'first in this topic');
  assert.deepEqual(sent.targets, [p.id]);
  assert.equal(t.config.get('settings', setting), p.id);
  assert.match(t.host.runtime.get('notices').list()[0]!.text, /Bob.*已停用.*切换为.*Pat/);
  await until(idle, 'Pat to respond');
  assert.equal(t.messages.page(topic.id).at(-1)?.from.id, p.id);
  await t.close();
});

test('startup repairs a saved disabled default before receiving any messages', async () => {
  const first = await testHost();
  const { b, p } = setup(first);
  first.members.save({ ...b, enabled: false });
  await first.close(true);
  const file = join(first.home, 'settings.json');
  const setting = 'a2a.defaultMember';
  writeFileSync(file, JSON.stringify({ [setting]: b.id }));

  const t = await testHost(first.home);
  assert.equal(t.config.get('settings', setting), p.id);
  assert.equal(JSON.parse(readFileSync(file, 'utf8'))[setting], p.id);
  assert.match(t.host.runtime.get('notices').list()[0]!.text, /Bob.*已停用.*切换为.*Pat/);
  await t.close();
});

test('explicit mentions keep their recipients and explain each unavailable member', async () => {
  const t = await testHost();
  const { a, b, topic, idle } = setup(t);
  t.config.set('settings', 'a2a.defaultMember', b.id);
  t.members.save({ ...b, enabled: false });
  t.topics.update(topic.id, { members: [a.id, b.id], routing: { mode: 'fix', target: a.id } });
  const disabled = t.say(topic.id, `could ${mention('bob')} help?`);
  assert.deepEqual(disabled.targets, []);
  assert.match(disabled.message.note ?? '', /Bob 已停用/);
  const outside = t.say(topic.id, `${mention('pat')} could you help?`);
  assert.deepEqual(outside.targets, []);
  assert.match(outside.message.note ?? '', /Pat 不在这个主题的成员名单里/);

  const mixed = t.say(topic.id, `${mention('bob')} ${mention('pat')} ${mention('ann')} please check`);
  assert.deepEqual(mixed.targets, [a.id], 'unavailable mentions do not displace an available member later in the text');
  assert.match(mixed.message.note ?? '', /Bob 已停用.*Pat 不在这个主题/);
  const partial = t.say(topic.id, `${mention('ann')} ${mention('bob')} please check`);
  assert.deepEqual(partial.targets, [a.id]);
  assert.match(partial.message.note ?? '', /Bob 已停用，没有投递给它/);
  await until(idle, 'ann to answer the message');
  await t.close();
});

test('a reply keeps its intended recipients when they cannot be reached', async () => {
  const t = await testHost();
  const { a, b, topic, idle } = setup(t);
  const original = t.say(topic.id, `${mention('bob')} here is the request`).message;
  await until(idle, 'bob to answer');
  const reply = t.messages.page(topic.id).at(-1)!;
  const both = t.say(topic.id, `${mention('ann')} ${mention('bob')} second question`).message;
  await until(idle, 'both to answer');
  t.config.set('settings', 'a2a.defaultMember', b.id);
  t.members.save({ ...b, enabled: false });
  const from = { kind: 'member' as const, id: 'owner' };
  const answer = (replyTo: string) => t.a2a.send({ topicId: topic.id, from, replyTo, content: 'follow up' });

  const blocked = answer(reply.id);
  assert.deepEqual(blocked.targets, []);
  assert.equal(blocked.message.thread, original.id);
  assert.match(blocked.message.note ?? '', /Bob 已停用/);
  const correction = answer(original.id);
  assert.deepEqual(correction.targets, []);
  assert.match(correction.message.note ?? '', /Bob 已停用/);
  assert.deepEqual(answer(both.id).targets, [a.id]);
  await until(idle, 'the available original recipient to answer');

  t.members.save({ ...b, enabled: true });
  t.topics.update(topic.id, { members: [a.id] });
  const outside = answer(reply.id);
  assert.deepEqual(outside.targets, []);
  assert.match(outside.message.note ?? '', /Bob 不在这个主题的成员名单里/);
  const unstated = t.a2a.send({ topicId: topic.id, from, targets: [], content: 'an earlier note' }).message;
  assert.deepEqual(answer(unstated.id).targets, [a.id], 'a reply to a message with no recipients follows the usual conversation');
  await until(idle, 'ann to answer again');
  await t.close();
});

test('no mention while a member works on the first turn: the follow-up is for that member', async () => {
  const t = await testHost();
  const { topic, idle } = setup(t);
  t.say(topic.id, `${mention('pat')} first\n!slow 40`);
  await until(() => t.a2a.live(topic.id).length === 1, 'turn to start');
  assert.deepEqual(t.say(topic.id, 'one more thing').targets, [t.members.list()[2]!.id]);
  await until(idle, 'both turns');
  assert.equal(t.history(topic.id).filter((line) => line.startsWith('pat:')).length, 2);
  await t.close();
});

test('relay: a reply that opens a line with @name wakes that member, who reads the reply from the history', async () => {
  const t = await testHost();
  const { topic, idle } = setup(t);
  t.say(topic.id, `${mention('ann')} go\n!say (at)bob 我看完了，你接着做`);
  await until(idle, 'relay to finish');
  const history = t.history(topic.id);
  assert.equal(history[1], 'ann: @bob 我看完了，你接着做');
  assert.match(history[2]!, /^bob: /);
  assert.equal(history.length, 3);
  const bobTurn = t.a2a.turns(topic.id).find((turn) => turn.memberId === t.members.list()[1]!.id)!;
  assert.match(t.turnInput(bobTurn), /我看完了/, 'the woken member is given the reply it was woken for');
  assert.match(t.turnInput(bobTurn), /@ann go/, 'and everything else it had not seen');
  await t.close();
});

test('relay is unlimited by default and stops when a positive depth limit is configured', async () => {
  const t = await testHost();
  const { a, b, p, topic, idle } = setup(t);
  assert.equal(t.config.get('settings', 'a2a.maxDepth'), 0, 'default depth limit is 0 (unlimited)');

  // Default 0 allows long multi-member chains beyond the old default (10).
  t.a2a.hold(true);
  let prev = t.say(topic.id, `${mention('ann')} start chain`).message;
  for (let hop = 1; hop <= 12; hop++) {
    const sender = hop % 2 === 1 ? a : b;
    const recipient = hop % 2 === 1 ? b : a;
    prev = t.a2a.send({ topicId: topic.id, from: { kind: 'member', id: sender.id }, replyTo: prev.id, targets: [recipient.id], content: `hop ${hop}` }).message;
  }
  assert.equal(prev.content, 'hop 12');
  t.a2a.hold(false);

  const liveUnlimited = t.topics.create({ title: 'unlimited relay' });
  t.a2a.send({ topicId: liveUnlimited.id, from: { kind: 'member', id: a.id }, targets: [b.id], content: 'hop 1\n!say (at)pat hop 2' });
  await until(() => t.a2a.live(liveUnlimited.id).length === 0 && t.a2a.unread(liveUnlimited.id).every((u) => u.memberId === 'owner'), 'two hops under unlimited');
  assert.ok(t.a2a.turns(liveUnlimited.id).some((turn) => turn.memberId === p.id), 'depth 0 allows chained hops');
  assert.ok(!t.history(liveUnlimited.id).some((line) => line.startsWith('system: 接力深度已达上限')));

  t.config.set('settings', 'a2a.maxDepth', 1);
  const capped = t.topics.create({ title: 'capped relay' });
  t.a2a.send({ topicId: capped.id, from: { kind: 'member', id: a.id }, targets: [b.id], content: 'hop 1\n!say (at)pat hop 2' });
  await until(() => t.a2a.live(capped.id).length === 0 && t.a2a.unread(capped.id).every((u) => u.memberId === 'owner'), 'capped second hop');
  assert.ok(t.a2a.turns(capped.id).some((turn) => turn.memberId === b.id), 'depth 1 allows one hop');
  assert.ok(!t.a2a.turns(capped.id).some((turn) => turn.memberId === p.id), 'depth 1 stops the second hop');
  assert.ok(t.history(capped.id).some((line) => line.startsWith('system: 接力深度已达上限')));
  await until(idle, 'all turns settle');
  await t.close();
});

test('a turn reply uses the depth of the message it answers when the turn has read a deeper message', async () => {
  const t = await testHost();
  const { a, b, p, topic, idle } = setup(t);
  t.config.set('settings', 'a2a.maxDepth', 1);
  t.a2a.hold(true);
  const { message: shallow } = t.say(topic.id, `${mention('bob')} one more thing\n!say (at)pat your turn`);
  const { message: deep } = t.a2a.send({ topicId: topic.id, from: { kind: 'member', id: a.id }, content: '@bob continue' });
  t.a2a.hold(false);
  await until(idle, 'the hand-over to finish');

  const history = t.messages.page(topic.id);
  const reply = history.find((m) => m.from.id === b.id)!;
  assert.deepEqual(reply.read, [shallow.id, deep.id]);
  assert.equal(reply.replyTo, shallow.id);
  assert.deepEqual(reply.to, [p.id], 'one hand-over from the person’s message is within the limit');
  assert.ok(history.some((m) => m.from.id === p.id && m.replyTo === reply.id), 'pat was woken by the reply');
  await t.close();
});

test('three selected mentions reach their recipients in order and the message enters history once', async () => {
  const t = await testHost();
  const { a, b, p, topic, idle } = setup(t);
  const bare = t.topics.create({ title: 'Plain text' });
  assert.deepEqual(t.say(bare.id, '@all does not expand on the host').targets, []);
  const sent = t.say(topic.id, `${mention('pat')} ${mention('ann')} ${mention('bob')} ${mention('ann')} question for you`);
  assert.deepEqual(sent.targets, [p.id, a.id, b.id]);
  await until(idle, 'all three to reply');
  const history = t.history(topic.id);
  assert.equal(history.filter((line) => line.startsWith('user:')).length, 1);
  assert.equal(history.filter((line) => /^(ann|bob|pat): /.test(line)).length, 3);
  await t.close();
});

test('a member can name three recipients in both a separate post and a completed reply', async () => {
  const t = await testHost();
  const { a, b, p, topic, idle } = setup(t);
  const sender = t.members.save({ name: 'Sender', handle: 'sender', adapter: 'echo' });
  const post = t.a2a.send({ topicId: topic.id, from: { kind: 'member', id: sender.id }, content: '@pat @bob @ann @pat please check' });
  assert.deepEqual(post.targets, [p.id, b.id, a.id]);
  await until(idle, 'the members to answer the post');
  const request = t.say(topic.id, `${mention('sender')} delegate\n!say (at)ann (at)pat (at)bob (at)ann check the reply`);
  await until(idle, 'the members to answer the reply');
  const reply = t.messages.page(topic.id).find((m) => m.replyTo === request.message.id);
  assert.deepEqual(reply?.to, [a.id, p.id, b.id]);
  await t.close();
});

test('busy member that can append: the new input joins the running turn', async () => {
  const t = await testHost();
  const { topic, idle } = setup(t);
  const first = t.say(topic.id, `${mention('ann')} first\n!slow 60`).message;
  await until(() => (t.a2a.live(topic.id)[0]?.parts.length ?? 0) > 0, 'first output');
  t.a2a.send({ topicId: topic.id, from: { kind: 'member', id: 'owner' }, content: '@ann second', replyTo: first.id });
  await until(() => t.a2a.unread(topic.id).length === 0, 'second input to be read within the running turn');
  assert.equal(t.a2a.live(topic.id).length, 1, 'still the same turn');
  await until(idle, 'turn to end');
  const history = t.history(topic.id);
  assert.equal(history.length, 3);
  assert.match(history[2]!, /追加/);
  assert.match(t.turnInput(t.a2a.turns(topic.id)[0]), /second/);
  await t.close();
});

test('busy member that cannot append: the message is in the channel at once and stays unread until its turn', async () => {
  const t = await testHost();
  const { topic, idle } = setup(t);
  t.say(topic.id, `${mention('pat')} first\n!slow 40`);
  await until(() => t.a2a.live(topic.id).length === 1, 'turn to start');
  t.say(topic.id, `${mention('pat')} second`);
  assert.equal(t.a2a.unread(topic.id).length, 1);
  assert.deepEqual(t.history(topic.id), ['user: @pat first\n!slow 40', 'user: @pat second'], 'both are in the channel while pat still works on the first');
  await until(idle, 'both turns to end');
  assert.deepEqual(t.history(topic.id).map((line) => line.split(':')[0]), ['user', 'user', 'pat', 'pat']);
  await t.close();
});

test('waiting messages are delivered only while the member is on the topic list', async () => {
  const t = await testHost();
  const { a, b, topic, idle } = setup(t);
  const { id } = topic;
  let completedByAnn = 0;
  for (const allowed of [[a.id, b.id], []]) {
    t.a2a.hold(true);
    t.topics.update(id, { members: [a.id, b.id] });
    const waiting = t.say(id, `${mention('ann')} this waits`).message;
    t.topics.update(id, { members: [b.id] });
    t.a2a.hold(false);
    const ping = t.say(id, `${mention('bob')} check the queue`).message;
    await until(() => t.messages.page(id).some((m) => m.replyTo === ping.id), 'Bob to reply while Ann is out of scope');
    assert.equal(t.a2a.turns(id, { memberId: a.id }).length, completedByAnn);
    assert.deepEqual(t.a2a.unread(id).filter((u) => u.memberId !== 'owner'), [{ messageId: waiting.id, memberId: a.id, from: waiting.from }]);
    assert.deepEqual(t.messages.get(waiting.id)?.to, [a.id]);

    t.topics.update(id, { members: allowed });
    await until(idle, 'Ann to read the waiting message without a new post');
    const turns = t.a2a.turns(id, { memberId: a.id });
    assert.equal(turns.length, ++completedByAnn);
    assert.deepEqual(t.messages.get(turns[0]!.replyId)?.read, [waiting.id]);
  }
  await t.close();
});

test('resuming dispatch wakes topics with pending work and leaves idle topics alone', async (test) => {
  const t = await testHost();
  test.after(() => t.close());
  const { a, topic, idle } = setup(t);
  const quiet = t.topics.create({ title: 'Quiet' });
  t.a2a.hold(true);
  const { message } = t.say(topic.id, `${mention('ann')} deliver on resume`);
  const updated = new Set<string>();
  t.host.runtime._listen('channel.updated', (payload) => { updated.add((payload as { topicId: string }).topicId); });
  t.a2a.hold(false);
  await until(idle, 'Ann to answer the waiting message');
  assert.ok(t.messages.page(topic.id).some((m) => m.from.id === a.id && m.replyTo === message.id));
  assert.ok(updated.has(topic.id));
  assert.ok(!updated.has(quiet.id));
});

test('a message prepared for append waits if its recipient leaves the topic list', async (test) => {
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  test.after(() => release.resolve());
  const t = await testHost(undefined, [{
    name: 'test-prepare-append',
    start(ctx) {
      ctx.use({
        phase: Phase.TURN_INIT,
        async handle({ append }) {
          if (append) {
            started.resolve();
            await release.promise;
          }
        },
        get: () => ({ title: 'test prepare append' }),
      });
    },
  }]);
  const { a, b, topic, idle } = setup(t);
  t.config.set('settings', 'a2a.autoAllow', false);
  const first = t.say(topic.id, `${mention('ann')} first\n!ask`).message;
  const cards = t.host.runtime.get('cards');
  await until(() => cards.pending({ topicId: topic.id }).length === 1, 'a running turn waiting for an answer');
  const live = t.a2a.live(topic.id)[0]!;
  const waiting = t.a2a.send({ topicId: topic.id, from: { kind: 'member', id: 'owner' }, content: '@ann next', replyTo: first.id }).message;
  await started.promise;
  t.topics.update(topic.id, { members: [b.id] });
  release.resolve();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(t.a2a.unread(topic.id), [{ messageId: waiting.id, memberId: a.id, from: waiting.from }]);
  assert.ok(!live.read.includes(waiting.id));

  t.topics.update(topic.id, { members: [a.id, b.id] });
  await until(() => live.read.includes(waiting.id), 'append to resume after Ann rejoins');
  cards.answer(live.messageId, 'owner', { ask: 'a1', rev: 0, picked: ['yes'] });
  await until(idle, 'Ann to finish');
  assert.equal(t.a2a.turns(topic.id, { memberId: a.id }).length, 1);
  await t.close();
});

test('two targets, one busy and unable to append: the message is published for the free one and an invoke stays for the other', async () => {
  const t = await testHost();
  const { p, topic, idle } = setup(t);
  t.say(topic.id, `${mention('pat')} first\n!slow 50`);
  await until(() => t.a2a.live(topic.id).length === 1, 'pat to start');
  t.say(topic.id, `${mention('ann')} ${mention('pat')} for both`);
  await until(() => t.history(topic.id).some((line) => line === 'user: @ann @pat for both'), 'message to be published for ann');
  await until(() => t.a2a.unread(topic.id).length === 1, 'ann to have read it');
  assert.deepEqual(t.a2a.unread(topic.id).map((u) => u.memberId), [p.id], 'ann has read it, pat has not yet');
  await until(idle, 'everyone to finish');
  assert.equal(t.history(topic.id).filter((line) => line.startsWith('pat:')).length, 2);
  assert.equal(t.history(topic.id).filter((line) => line.startsWith('user:')).length, 2, 'the message was not published twice');
  await t.close();
});

test('several invokes for one member are covered by a single turn', async () => {
  const t = await testHost();
  const { a, b, p, topic, idle } = setup(t);
  t.say(topic.id, `${mention('pat')} busy\n!slow 60`);
  await until(() => t.a2a.live(topic.id).length === 1, 'pat to start');
  t.a2a.send({ topicId: topic.id, from: { kind: 'member', id: a.id }, content: '@pat one' });
  t.a2a.send({ topicId: topic.id, from: { kind: 'member', id: b.id }, content: '@pat two' });
  assert.equal(t.a2a.unread(topic.id).filter((u) => u.memberId === p.id).length, 2);
  await until(idle, 'pat to catch up');
  assert.equal(t.a2a.turns(topic.id).filter((turn) => turn.memberId === p.id).length, 2, 'one turn for the first input, one for both invokes');
  await t.close();
});

test('waiting A1, B1, A2 arrive in sequence and unanswered floors get their own default turns', async () => {
  const t = await testHost();
  const { p, topic, idle } = setup(t);
  const topicId = topic.id;
  const from = { kind: 'member', id: 'owner' } as const;
  const note = (content: string) => t.messages.publish({ topicId, from, content });
  const firstFloor = note('第一楼楼主');
  const secondFloor = note('第二楼楼主');
  const ask = (content: string, replyTo?: string) => t.a2a.send({ topicId, from, content, targets: [p.id], replyTo }).message;
  t.a2a.hold(true);
  const first = ask('第一楼的问题', firstFloor.id);
  const next = ask('第一楼的连发', firstFloor.id);
  note('主线未读之前的旁观消息');
  const main = ask('主线的问题');
  note('主线待处理期间的旁观消息');
  const more = ask('主线的连发');
  const other = ask('第二楼的问题', secondFloor.id);
  const last = ask('回到第一楼的问题', firstFloor.id);
  t.a2a.hold(false);
  const live = t.a2a.live(topicId)[0]!;
  const ordered = [first, next, main, more, other, last];
  assert.deepEqual(live.delivered, ordered.map((m) => m.id));
  assert.deepEqual(live.unclaimed, live.delivered);
  assert.deepEqual(live.read, [first.id, next.id, last.id]);
  await until(idle, 'the remaining floors to complete');
  const turns = t.a2a.turns(topicId).reverse();
  const replies = turns.map((turn) => t.messages.get(turn.replyId)!);
  assert.deepEqual(replies.map(({ thread, replyTo, read }) => [thread, replyTo, read]), [
    [firstFloor.id, first.id, [first.id, next.id, last.id]], [main.id, main.id, [main.id, more.id]],
    [secondFloor.id, other.id, [other.id]],
  ]);
  const text = t.turnInput(turns[0]);
  // Tree order follows latest activity while the trigger and settlement stay in channel order.
  const offsets = ordered.toReversed().map((m) => text.indexOf('\n' + m.content));
  assert.ok(offsets.every((value, index) => value >= 0 && (!index || value > offsets[index - 1]!)), text);
  assert.match(text, /主线待处理期间的旁观消息[\s\S]*主线未读之前的旁观消息/);
  assert.equal(text.match(/defer_message/g)?.length, 1);
  assert.equal(text.match(/NO_REPLY/g)?.length, 1);
  for (const message of ordered) assert.ok(text.includes(`post_message(replyTo=${message.id})`));
  assert.deepEqual(turns[1]!.trace?.delivered, [main.id, more.id, other.id]);
  assert.doesNotMatch(t.turnInput(turns[1]), /回到第一楼的问题|主线待处理期间的旁观消息/);
  assert.deepEqual(turns[2]!.trace?.delivered, [other.id]);
  assert.doesNotMatch(t.turnInput(turns[2]), /回到第一楼的问题|defer_message/);
  await t.close();
});

test('an append keeps the original reply position and delivers other floors in order', async () => {
  const t = await testHost();
  const { a, topic, idle } = setup(t);
  const topicId = topic.id;
  const from = { kind: 'member', id: 'owner' } as const;
  const cards = t.host.runtime.get('cards');
  t.config.set('settings', 'a2a.autoAllow', false);
  const head = t.messages.publish({ topicId, from, content: '楼主' });
  const ask = (content: string) => t.a2a.send({ topicId, from, content, targets: [a.id], replyTo: head.id }).message;
  const first = ask('楼里先问\n!ask');
  await until(() => cards.pending({ topicId }).length === 1, 'the first turn to wait for permission');
  const live = t.a2a.live(topicId)[0]!;
  const main = t.say(topicId, `${mention('ann')} 独立的主线问题`).message;
  t.messages.publish({ topicId, from, content: '主线问题之后的旁观消息' });
  const same = ask('楼里再补一句');
  await until(() => live.delivered.includes(same.id), 'A2 confirmed after B1');
  assert.deepEqual(live.delivered, [first.id, main.id, same.id]);
  assert.deepEqual(live.read, [first.id, same.id]);
  assert.deepEqual(t.a2a.unread(topicId), []);
  assert.deepEqual(t.a2a.pending({ topicId, memberId: a.id }).map(({ messageId }) => messageId), live.delivered);

  const [card] = cards.pending({ topicId })[0]!.parts;
  assert.ok(card?.type === 'card');
  cards.answer(live.messageId, 'owner', { ask: card.ask, rev: card.rev, picked: ['yes'] });
  await until(idle, 'the floor, main-line and queued floor turns to finish');
  const turns = t.a2a.turns(topicId).slice().reverse();
  assert.equal(turns.length, 2);
  const [firstTurn, mainTurn] = turns;
  const firstReply = t.messages.get(firstTurn!.replyId)!;
  const mainReply = t.messages.get(mainTurn!.replyId)!;
  assert.deepEqual([firstReply.thread, firstReply.replyTo, firstReply.read], [head.id, first.id, [first.id, same.id]]);
  assert.deepEqual([mainReply.thread, mainReply.replyTo, mainReply.read], [main.id, main.id, [main.id]]);
  assert.match(t.turnInput(firstTurn), /独立的主线问题[\s\S]*楼里再补一句/);
  assert.match(t.turnInput(firstTurn), /defer_message/);
  assert.doesNotMatch(t.turnInput(firstTurn), /主线问题之后的旁观消息/);
  assert.match(t.turnInput(mainTurn), /主线问题之后的旁观消息/);
  assert.doesNotMatch(t.turnInput(mainTurn), /楼里再补一句|defer_message/);
  await t.close();
});

test('stop cancels the turn in place and keeps what was produced', async () => {
  const t = await testHost();
  const { a, topic, idle } = setup(t);
  t.say(topic.id, `${mention('ann')} long\n!slow 40\n!say 0123456789012345678901234567890123456789`);
  await until(() => (t.a2a.live(topic.id)[0]?.parts.length ?? 0) > 0, 'some output');
  await t.a2a.stop(topic.id, a.id);
  await until(idle, 'turn to end');
  const reply = t.messages.page(topic.id).at(-1)!;
  assert.equal(reply.status, 'canceled');
  assert.ok(reply.content.length > 0 && reply.content.length < 40);
  assert.equal(t.instances.list().length, 1, 'the instance stays');
  await t.a2a.stop(topic.id, a.id, { force: true });
  assert.equal(t.instances.list().length, 0, 'a forced stop ends the instance');
  await t.close();
});

test('stopping a turn or disabling its member cancels it while it is still preparing', async (test) => {
  const release = Promise.withResolvers<void>();
  test.after(() => release.resolve());
  let preparing = 0;
  const t = await testHost(undefined, [{
    name: 'test-prepare-turn',
    start(ctx) {
      ctx.use({
        phase: Phase.TURN_INIT,
        async handle() {
          preparing++;
          await release.promise;
        },
        get: () => ({ title: 'test prepare turn' }),
      });
    },
  }]);
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const one = t.topics.create({ title: 'Stop this turn' });
  const two = t.topics.create({ title: 'Disable its member' });
  t.say(one.id, `${mention('ann')} first`);
  t.say(two.id, `${mention('ann')} second`);
  await until(() => preparing === 2, 'both turns preparing');
  assert.deepEqual(t.instances.list(), []);

  const stopped = await fetch(`${t.host.url}/api/topics/${one.id}/stop`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ memberId: ann.id }),
  });
  assert.equal(stopped.status, 200);
  assert.equal(t.a2a.live(one.id).length, 0);
  assert.equal(t.messages.page(one.id).at(-1)?.terminal?.reason, '被手动停止');
  assert.equal(t.a2a.live(two.id).length, 1);

  t.members.save({ ...ann, enabled: false });
  assert.equal(t.a2a.live(two.id).length, 0);
  assert.equal(t.messages.page(two.id).at(-1)?.terminal?.reason, '成员被移除或停用');
  release.resolve();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(t.instances.list(), []);
  assert.deepEqual([one, two].map((topic) => t.a2a.turns(topic.id)[0]?.status), ['canceled', 'canceled']);
  await t.close();
});

test('stopping a topic without a member stops every running turn in it', async (test) => {
  const release = Promise.withResolvers<void>();
  test.after(() => release.resolve());
  let preparing = 0;
  const t = await testHost(undefined, [{
    name: 'test-prepare-topic-stop',
    start(ctx) {
      ctx.use({
        phase: Phase.TURN_INIT,
        async handle() {
          preparing++;
          await release.promise;
        },
        get: () => ({ title: 'test prepare topic stop' }),
      });
    },
  }]);
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const bob = t.members.save({ name: 'Bob', handle: 'bob', adapter: 'echo' });
  const topic = t.topics.create({ title: 'Stop every turn' });
  t.say(topic.id, `${mention('ann')} and ${mention('bob')} together`);
  await until(() => preparing === 2, 'both turns preparing');
  assert.deepEqual(t.instances.list(), []);

  const stopped = await fetch(`${t.host.url}/api/topics/${topic.id}/stop`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  });
  assert.equal(stopped.status, 200);
  assert.equal(t.a2a.live(topic.id).length, 0);
  assert.deepEqual(t.a2a.turns(topic.id).map((turn) => turn.status).sort(), ['canceled', 'canceled']);
  assert.deepEqual(t.messages.page(topic.id).filter((m) => m.terminal).map((m) => [m.from.id, m.terminal?.reason]).sort(),
    [[ann.id, '被手动停止'], [bob.id, '被手动停止']].sort());
  release.resolve();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(t.instances.list(), []);
  await t.close();
});

test('stopping a turn during preparation keeps the instance from the previous turn', async (test) => {
  const preparing = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  test.after(() => release.resolve());
  const t = await testHost(undefined, [{
    name: 'test-prepare-second-turn',
    start(ctx) {
      ctx.use({
        phase: Phase.TURN_INIT,
        async handle({ trigger }) {
          if (trigger?.content === '@ann second') {
            preparing.resolve();
            await release.promise;
          }
        },
        get: () => ({ title: 'test prepare second turn' }),
      });
    },
  }]);
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const topic = t.topics.create({ title: 'Stop after a completed turn' });
  t.say(topic.id, `${mention('ann')} first`);
  await until(() => t.a2a.turns(topic.id)[0]?.status === 'completed', 'the first turn to finish');
  const [idle] = t.instances.list();
  assert.ok(idle);
  t.say(topic.id, `${mention('ann')} second`);
  await preparing.promise;

  await t.a2a.stop(topic.id, ann.id);
  release.resolve();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(t.a2a.turns(topic.id)[0]?.status, 'canceled');
  assert.deepEqual(t.instances.list(), [idle]);
  await t.close();
});

test('read now: the running turn is interrupted and the member reads everything that waits for it', async () => {
  const t = await testHost();
  const { p, topic, idle } = setup(t);
  const start = t.say(topic.id, `${mention('pat')} first\n!slow 80`).message;
  await until(() => t.a2a.live(topic.id).length === 1, 'turn to start');
  t.say(topic.id, `${mention('pat')} second`);
  t.say(topic.id, `${mention('pat')} third`);
  await t.a2a.readNow(topic.id, p.id);
  await until(idle, 'all turns to end');
  const lines = t.history(topic.id);
  assert.equal(lines.length, 5, 'the canceled input and two waiting inputs are handed over together');
  assert.deepEqual(t.a2a.turns(topic.id)[0]!.trace?.delivered[0], start.id);
  assert.equal(t.a2a.pending({ topicId: topic.id, memberId: p.id }).length, 0);
  assert.match(lines[3]!, /^pat\(canceled\)/);
  assert.match(lines[4]!, /^pat: /);
  await t.close();
});

test('a failed turn ends in place as failed and does not stop later messages', async () => {
  const t = await testHost();
  const { topic, idle } = setup(t);
  t.say(topic.id, `${mention('pat')} boom\n!fail`);
  await until(idle, 'the failing turn');
  t.say(topic.id, `${mention('pat')} after`);
  await until(idle, 'the next turn');
  const lines = t.history(topic.id);
  assert.match(lines[1]!, /^pat\(failed\)/);
  assert.match(lines[3]!, /^pat: /);
  await t.close();
});

test('a delivery whose attempt failed is stalled, not unread, through a restart until it is handed again', async () => {
  const first = await testHost();
  const ann = first.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const topicId = first.topics.create({ title: 'stalled' }).id;
  const owner = { kind: 'member' as const, id: 'owner' };
  const asked = first.a2a.send({ topicId, from: owner, content: '@ann try\n!fail', targets: [ann.id] }).message;
  await until(() => first.a2a.turns(topicId)[0]?.status === 'failed', 'the turn to fail');
  const replyId = first.a2a.turns(topicId)[0]!.replyId;
  const state = async (url: string) => await (await fetch(`${url}/api/topics/${topicId}/state`)).json() as {
    unread: { messageId: string }[]; stalled: { messageId: string; memberId: string; state: string; replyId?: string }[];
  };
  const expected = [{ messageId: asked.id, memberId: ann.id, state: 'failed', replyId }];
  const before = await state(first.host.url);
  assert.deepEqual(before.stalled, expected, 'the console is told the attempt failed, and which reply to retry');
  assert.equal(before.unread.some((u) => u.messageId === asked.id), false, 'it waits for a retry, not for delivery');
  await first.close(true);

  const second = await testHost(first.home);
  assert.deepEqual((await state(second.host.url)).stalled, expected, 'rebuilt from the turn records after a restart');
  // Handed to the member again, as an answered card goes back to its asker: no longer stalled.
  second.messages.revise(asked.id, { content: '@ann try again', parts: [], tell: [ann.id] });
  assert.equal(second.a2a.pending({ topicId }).some((one) => one.failed), false);
  await until(() => second.a2a.turns(topicId)[0]?.status === 'completed', 'the member to read it again');
  assert.deepEqual((await state(second.host.url)).stalled, []);
  // Settled another way (the owner skips the failed item): not stalled either.
  const skipped = second.a2a.send({ topicId, from: owner, content: '@ann once more\n!fail', targets: [ann.id] }).message;
  await until(() => second.a2a.turns(topicId)[0]?.status === 'failed', 'the next turn to fail');
  assert.equal(second.a2a.pending({ topicId }).find((one) => one.failed)?.messageId, skipped.id);
  second.a2a.settleFailed(topicId, ann.id, second.a2a.turns(topicId)[0]!.id, [skipped.id]);
  assert.equal(second.a2a.pending({ topicId }).some((one) => one.failed), false);
  await second.close();
});

test('stalled deliveries are reported as each viewer may see them, and read now clears them before any turn starts', async () => {
  const t = await testHost();
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const bob = t.members.save({ name: 'Bob', handle: 'bob', adapter: 'echo' });
  const topicId = t.topics.create({ title: 'stalled views' }).id;
  const owner = { kind: 'member' as const, id: 'owner' };
  const pushed: unknown[][] = [];
  const off = t.watchPush('channel.stalled', (data) => {
    const { scope, items } = data as { scope: string; items: unknown[] };
    if (scope === topicId) pushed.push(items);
  });
  const seenBy = async (member: typeof bob) => (await t.host.runtime.get('entry').invoke('channel.state', { id: topicId },
    { member, topicId }) as { stalled: unknown[] }).stalled;
  const ownerView = async () => await (await fetch(`${t.host.url}/api/topics/${topicId}/state`)).json() as { stalled: unknown[] };

  // A canceled attempt waits for a retry just as a failed one does.
  const slow = t.a2a.send({ topicId, from: owner, content: '@ann slow\n!slow 5000', targets: [ann.id] }).message;
  await until(() => t.a2a.live(topicId).length === 1, 'the turn to start');
  await t.a2a.stop(topicId, ann.id);
  await until(() => t.a2a.turns(topicId)[0]?.status === 'canceled', 'the turn to be canceled');
  const canceled = { messageId: slow.id, memberId: ann.id, state: 'canceled', replyId: t.a2a.turns(topicId)[0]!.replyId };
  assert.deepEqual((await ownerView()).stalled, [canceled]);

  // A message the viewer may not see is not reported at all; a reply it may not see is left out of the item.
  const secret = t.a2a.send({ topicId, from: owner, content: '@ann private\n!fail', targets: [ann.id], visibility: [ann.id, 'owner'] }).message;
  await until(() => t.a2a.turns(topicId)[0]?.status === 'failed', 'the private turn to fail');
  const failedReply = t.a2a.turns(topicId)[0]!.replyId;
  const failed = { messageId: secret.id, memberId: ann.id, state: 'failed', replyId: failedReply };
  assert.deepEqual(await seenBy(bob), [canceled], 'Bob is not told about the private message');
  assert.deepEqual((await ownerView()).stalled, [canceled, failed]);
  t.messages.remove(failedReply, 'owner');
  assert.deepEqual((await ownerView()).stalled, [canceled, { messageId: secret.id, memberId: ann.id, state: 'failed' }],
    'with its reply deleted, the item stays but has nowhere to open');

  // Read now settles the stalled items into the next turn; the console hears it even while no turn can start.
  await until(() => pushed.at(-1)?.length === 2, 'both stalled items to be pushed');
  t.a2a.hold(true);
  await t.a2a.readNow(topicId, ann.id);
  assert.equal(t.a2a.pending({ topicId }).some((one) => one.failed), false);
  await until(() => pushed.at(-1)?.length === 0, 'the cleared list to be pushed');
  assert.equal(t.a2a.live(topicId).length, 0, 'no turn has started yet');
  off();
  await t.close();
});

test('read now and retry refuse members no longer on the topic list', async () => {
  const t = await testHost();
  const { a, b, topic, idle } = setup(t);
  t.say(topic.id, `${mention('ann')} fail this turn\n!fail`);
  await until(idle, 'Ann to fail');
  const reply = t.messages.page(topic.id).at(-1)!;
  assert.equal(reply.status, 'failed');
  t.topics.update(topic.id, { members: [b.id] });
  const outside = { status: 409, message: '这个成员不在这个主题的成员名单里' };
  await assert.rejects(t.a2a.readNow(topic.id, a.id), outside);
  assert.throws(() => t.a2a.retry(topic.id, reply.id, reply.turnId!), outside);
  assert.equal(t.a2a.turns(topic.id, { memberId: a.id }).length, 1);
  await t.close();
});

test('a reply that failed is for the agent whose message its turn had read; a person is not woken, and a failure is not answered with a failure', async () => {
  const t = await testHost();
  const { a, p, topic, idle } = setup(t);
  const turnsOf = (memberId: string) => t.a2a.turns(topic.id).filter((turn) => turn.memberId === memberId);
  t.say(topic.id, `${mention('pat')} boom\n!fail`);
  await until(idle, 'the failing turn');
  assert.deepEqual(t.messages.page(topic.id).at(-1)!.to, [], 'asked by a person, who sees it in the channel: nobody is woken');

  const called = t.a2a.send({ topicId: topic.id, from: { kind: 'member', id: a.id }, content: '@pat 你看一下\n!say !fail\n!fail' }).message;
  await until(() => turnsOf(a.id).length === 1 && idle(), 'pat to fail and ann to be told');
  const failed = t.messages.page(topic.id, { limit: 50 }).find((m) => m.replyTo === called.id)!;
  assert.deepEqual([failed.status, failed.to], ['failed', [a.id]], 'the failed reply itself is what ann is woken to read');
  assert.match(t.turnInput(turnsOf(a.id)[0]), /Pat 读了你发给它的消息，那一轮失败了[\s\S]*（失败：按要求失败）/, 'and she is told that it failed, and why');
  // Ann's own turn fails as well: the failed reply's visible content is itself the `!fail` command.
  const hers = t.messages.page(topic.id, { limit: 50 }).find((m) => m.replyTo === failed.id)!;
  assert.deepEqual([hers.status, hers.to], ['failed', []], 'a turn that fails on reading a failed reply tells nobody');
  assert.equal(turnsOf(p.id).length, 2, 'pat is not woken again');
  await t.close();
});

test('a reply that fails does not address a member who left the topic list', async () => {
  const t = await testHost();
  const { a, p, topic, idle } = setup(t);
  t.config.set('settings', 'a2a.autoAllow', false);
  const { message } = t.a2a.send({
    topicId: topic.id, from: { kind: 'member', id: a.id }, content: '@pat please try\n!ask',
  });
  const cards = t.host.runtime.get('cards');
  await until(() => cards.pending({ topicId: topic.id }).length === 1, 'Pat to read Ann’s message and reach the prompt');
  t.topics.update(topic.id, { members: [p.id] });
  const [pending] = cards.pending({ topicId: topic.id });
  cards.answer(pending!.id, 'owner', { ask: 'a1', rev: 0, picked: ['no'] });
  assert.throws(() => cards.answer(pending!.id, 'owner', { ask: 'a1', rev: 1, picked: ['yes'] }), { status: 409 });
  await until(idle, 'Pat to fail');
  const reply = t.messages.page(topic.id).find((m) => m.replyTo === message.id)!;
  assert.deepEqual([reply.status, reply.to, reply.read], ['failed', [], []]);
  assert.equal(t.a2a.turns(topic.id, { memberId: a.id }).length, 0);
  await t.close();
});

test('a live permission card waits for a current answer through cards.answer and is saved with its reply', async () => {
  const t = await testHost();
  const { a, topic, idle } = setup(t);
  const cards = t.host.runtime.get('cards');
  t.config.set('settings', 'a2a.autoAllow', false);
  const { message: sent } = t.say(topic.id, `${mention('ann')} do it\n!ask`);
  await until(() => cards.pending({ topicId: topic.id }).length === 1, 'the permission card');
  const list = await fetch(`${t.host.url}/api/cards?topicId=${topic.id}`);
  assert.equal(list.status, 200);
  const [pending] = await list.json() as Message[];
  const live = t.a2a.live(topic.id)[0]!;
  assert.deepEqual([pending!.id, pending!.seq, pending!.from.id, pending!.to, pending!.status, pending!.replyTo], [live.messageId, null, a.id, ['owner'], 'processing', sent.id]);
  const [card] = pending!.parts;
  assert.ok(card?.type === 'card');
  assert.deepEqual(card, {
    type: 'card', kind: 'choice.ask', ask: 'a1', title: 'echo.tool', by: a.id, other: false, rev: 0, state: 'pending',
    to: ['owner'], options: [{ id: 'yes', label: '允许' }, { id: 'no', label: '拒绝' }], data: { kinds: { yes: 'allow_once', no: 'reject_once' } },
    items: [{ id: 'a1', fields: [{ label: '目标', value: 'build' }], code: { label: '命令', text: 'rm -rf build' } }],
  });
  const source = () => readFileSync(join(topic.dir, 'channel.jsonl'), 'utf8').trim().split('\n')
    .map((line) => JSON.parse(line) as Message).filter((message) => message.id === live.messageId);
  assert.deepEqual(source().map((message) => [message.id, message.turnId, message.seq, message.parts]), [[live.messageId, live.turnId, null, [card]]]);
  assert.deepEqual(t.messages.get(live.messageId)?.parts, [card]);
  const answeredEvents: unknown[] = [];
  t.host.runtime._listen('card.answered', (raw) => {
    const event = raw as Events['card.answered'];
    answeredEvents.push([event.message.id, event.card.ask, event.card.rev, source().at(-1)?.parts[0]]);
  });
  const picked = { ask: card.ask, picked: ['yes'] };
  assert.throws(() => cards.answer(live.messageId, a.id, { ...picked, rev: 0 }), { status: 403 });
  const answer = (rev: number) => fetch(`${t.host.url}/api/cards/${live.messageId}/answer`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...picked, rev }),
  });
  assert.equal((await answer(1)).status, 409, 'the version must be the one the person saw');
  assert.deepEqual(cards.pending({ topicId: topic.id })[0]!.parts, [card], 'a refused answer leaves the card pending');
  const response = await answer(0);
  assert.equal(response.status, 200);
  const answered = await response.json() as Message;
  assert.equal(answered.id, live.messageId);

  await until(idle, 'turn to end');
  const history = t.messages.page(topic.id);
  assert.deepEqual(history.map((m) => m.id), [sent.id, live.messageId]);
  assert.equal(history[1]!.status, 'completed');
  const saved = history[1]!.parts.find((p) => p.type === 'card');
  assert.ok(saved?.type === 'card');
  assert.deepEqual([saved.state, saved.rev, saved.answer?.by, saved.answer?.picked], ['answered', 1, 'owner', ['yes']]);
  assert.deepEqual(answered.parts, [saved]);
  assert.deepEqual(answeredEvents, [[answered.id, card.ask, 1, saved]], 'the event sees the persisted answer');
  assert.deepEqual(source().map((m) => [m.seq, (m.parts[0] as Card).state]), [[null, 'pending'], [null, 'answered'], [history[1]!.seq, 'answered']]);
  assert.equal((await answer(1)).status, 409);
  assert.deepEqual(cards.pending({ topicId: topic.id }), []);
  await t.close();
});

test('several permissions keep separate revisions at the same reply and answer their original turn', async () => {
  const delivered: string[][] = [];
  const t = await testHost(undefined, [{
    name: 'two-permissions',
    start(ctx) {
      ctx.implement('adapter', { name: 'two-permissions', adapter: {
        title: 'Two permissions',
        applies: { tools: 'live', prompt: 'live', model: 'live', options: 'live' },
        detect: async () => ({ installed: true }),
        open(ctx) {
          let turn: string;
          return {
            start: async () => 'two-permissions',
            send(input) {
              turn = input.turnId;
              ctx.emit({ type: 'text', turn, delta: '开始' });
              ctx.emit({ type: 'ask', turn, askId: 'first', title: '第一问', options: [{ id: 'yes', label: '允许' }] });
              ctx.emit({ type: 'text', turn, delta: '之间' });
              ctx.emit({ type: 'ask', turn, askId: 'second', title: '第二问', options: [{ id: 'no', label: '拒绝' }] });
            },
            answer(ask, option) {
              delivered.push([ctx.topicId, ctx.member.id, turn, ask, option]);
              if (delivered.length === 2) ctx.emit({ type: 'turn_end', turn, outcome: 'completed' });
            },
            async interrupt() {},
            async stop() {},
          };
        },
      } });
    },
  }]);
  const topic = t.topics.create({ title: 'Two requests' });
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'two-permissions' });
  const cards = t.host.runtime.get('cards');
  t.config.set('settings', 'a2a.autoAllow', false);
  t.say(topic.id, `${mention('ann')} go`);
  await until(() => cards.pending({ topicId: topic.id }).length === 2, 'both requests from the same reply');
  const { turnId, messageId } = t.a2a.live(topic.id)[0]!;
  const pending = () => cards.pending({ topicId: topic.id }).map((m) => [m.id, (m.parts[0] as Card).ask]);
  assert.deepEqual(pending(), [[messageId, 'first'], [messageId, 'second']]);
  cards.answer(messageId, 'owner', { ask: 'second', rev: 0, picked: ['no'] });
  assert.deepEqual(pending(), [[messageId, 'first']]);
  assert.throws(() => cards.answer(messageId, 'owner', { ask: 'second', rev: 1, picked: ['no'] }), { status: 409 });
  cards.answer(messageId, 'owner', { ask: 'first', rev: 0, picked: ['yes'] });
  assert.deepEqual(delivered, [[topic.id, ann.id, turnId, 'second', 'no'], [topic.id, ann.id, turnId, 'first', 'yes']]);
  assert.deepEqual(pending(), []);
  const reply = t.messages.get(messageId)!;
  assert.deepEqual(reply.parts.map((part) => part.type === 'card' ? [part.ask, part.rev, part.state] : part.type),
    ['text', ['first', 1, 'answered'], 'text', ['second', 1, 'answered']]);
  await t.close();
});

test('auto-allow answers directly and keeps only ordinary output with or without cards enabled', async () => {
  const t = await testHost();
  const { idle } = setup(t);
  for (const disabled of [false, true]) {
    if (disabled) await t.host.runtime.disable('cards');
    const topic = t.topics.create({ title: 'Direct permission' });
    t.say(topic.id, `${mention('ann')} do it\n!ask\n!tool\n!say finished`);
    await until(() => idle() && t.a2a.turns(topic.id)[0]?.status === 'completed', 'auto-allowed turn to end');
    const channel = readFileSync(join(topic.dir, 'channel.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line) as Message);
    assert.deepEqual(channel, t.messages.page(topic.id).map(({ thread: _floor, ...record }) => record), 'there are no processing snapshots for auto-allow');
    assert.deepEqual(channel.at(-1)?.parts.map((part) => part.type), ['text']);
    assert.deepEqual(channel.at(-1)?.steps, { count: 1, tools: 1, failed: 0 });
    assert.deepEqual(t.a2a.turns(topic.id)[0]?.trace?.parts.map((part) => part.type), ['tool', 'text']);
    assert.equal(channel.at(-1)?.content, 'finished');
    assert.deepEqual(t.messages.withPart({ type: 'card', topicId: topic.id }), []);
  }
  const silent = t.topics.create({ title: 'Silent auto-allow' });
  const input = t.say(silent.id, `${mention('ann')} do it quietly\n!ask\n!say NO_REPLY`).message;
  await until(() => t.a2a.turns(silent.id)[0]?.status === 'completed', 'silent turn to end');
  const turn = t.a2a.turns(silent.id)[0]!;
  const page = t.messages.page(silent.id);
  assert.deepEqual(page.map((message) => message.id), [input.id, turn.replyId]);
  const receipt = page[1]!;
  assert.deepEqual([receipt.status, receipt.content, receipt.parts, receipt.to, receipt.read], ['completed', '', [], [], [input.id]]);
  await t.close();
});

test('a permission card closes with its reply if the turn ends while waiting', async () => {
  const t = await testHost();
  const { a, topic, idle } = setup(t);
  const cards = t.host.runtime.get('cards');
  t.config.set('settings', 'a2a.autoAllow', false);
  t.say(topic.id, `${mention('ann')} do it\n!ask`);
  await until(() => cards.pending({ topicId: topic.id }).length === 1, 'the permission card');
  const [pending] = cards.pending({ topicId: topic.id });
  await t.a2a.stop(topic.id, a.id);
  await until(idle, 'the canceled turn');
  const reply = t.messages.get(pending!.id)!;
  const card = reply.parts.find((p) => p.type === 'card');
  assert.ok(card?.type === 'card');
  assert.deepEqual([reply.status, card.state, card.rev, card.note, card.answer], ['canceled', 'closed', 1, '这一轮结束了', undefined]);
  assert.deepEqual(cards.pending({ topicId: topic.id }), []);
  await t.close();
});

test('restart: history, members, draft and the session survive; a turn that was running is closed as failed', async () => {
  const first = await testHost();
  const { a, topic } = setup(first);
  first.say(topic.id, `${mention('ann')} hi`);
  await until(() => first.history(topic.id).length === 2, 'reply');
  const session = first.instances.session(topic.id, a.id);
  first.topics.saveDraft(topic.id, 0, 'unsent');
  first.say(topic.id, `${mention('ann')} slow\n!slow 500`);
  await until(() => first.a2a.live(topic.id)[0]?.dispatchedAt !== undefined, 'second turn to reach the session');
  await first.close(true);

  const second = await testHost(first.home);
  assert.equal(second.members.list().filter((m) => m.adapter).length, 3);
  assert.equal(second.topics.draft(topic.id).text, 'unsent');
  assert.equal(second.instances.session(topic.id, a.id), session);
  const last = second.messages.page(topic.id).at(-1)!;
  assert.equal(last.terminal?.status, 'failed');
  await until(() => second.messages.get(last.id)?.status === 'completed', 'the interrupted reply to resume', 6000);
  second.say(topic.id, `${mention('ann')} again`);
  await until(() => second.a2a.live(topic.id).length === 0 && second.history(topic.id).at(-1)!.startsWith('ann: '), 'reply after restart');
  await second.close();
});

test('the owner reads the channel and addresses inbox messages independently', async () => {
  const t = await testHost();
  const { topic, idle } = setup(t);
  assert.deepEqual(t.members.owner(), { name: '用户', handle: 'me' });
  const me = t.members.get('owner');
  assert.deepEqual([me?.kind, me?.name, me?.handle], ['person', '用户', 'me'], 'the owner is a member too: a person');
  t.say(topic.id, `${mention('ann')}\n!say @me 这件事要你定\n第二行`);
  await until(idle, 'ann to reply');
  const inbox = t.inbox('owner')[0]!;
  assert.equal(inbox?.topicId, topic.id);
  assert.deepEqual(inbox?.from, { kind: 'member', id: t.members.list()[0]!.id });
  assert.match(inbox?.excerpt ?? '', /这件事要你定/);
  assert.equal(inbox.mentioned, true);
  assert.deepEqual(t.messages.get(inbox!.messageId)?.to, ['owner'], 'the reply is addressed to the owner like to any member');
  assert.equal(t.a2a.live(topic.id).length, 0, 'addressing the owner wakes no agent');
  assert.deepEqual(t.a2a.unread(topic.id), [{ messageId: inbox!.messageId, memberId: 'owner', from: inbox!.from }], 'it waits for the owner like any message waits for whoever it is for');

  const read = (topicId: string, messageId: string | null = null) => fetch(t.host.url + '/api/topics/' + topicId + '/read', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ messageId }),
  });
  const pending = () => t.inbox('owner').map((item) => item.messageId);
  assert.ok((await read(topic.id)).ok);
  assert.equal(t.a2a.unreadCount(topic.id, 'owner'), 0);
  assert.deepEqual(pending(), [inbox.messageId], 'opening the channel leaves the addressed receipt waiting');

  t.say(topic.id, `${mention('ann')} 知道了`);
  await until(idle, 'ann to reply again');
  const reply2 = t.messages.page(topic.id).at(-1)!;
  assert.deepEqual(reply2.to, ['owner'], 'a direct reply to the owner marks itself unread for the owner');
  assert.deepEqual(pending(), [inbox.messageId, reply2.id], 'a new conversation message consumes no addressed receipt and the direct reply also waits');
  assert.equal(t.inbox('owner').find((item) => item.messageId === reply2.id)?.mentioned, false, 'a direct reply without @me is not counted as an explicit mention');
  assert.ok((await read(topic.id, reply2.id)).ok);
  assert.deepEqual(pending(), [inbox.messageId]);

  t.config.set('settings', 'owner.handle', 'boss');
  t.say(topic.id, `${mention('ann')}\n!say @boss 再问一次`);
  await until(idle, 'ann to reply a third time');
  const second = t.inbox('owner').find((item) => item.messageId !== inbox.messageId)!;
  assert.equal(second.mentioned, true, 'the current @ name is recognized');
  assert.equal((await read(t.topics.create({ title: 'Other' }).id, second.messageId)).status, 404);
  assert.deepEqual(pending(), [inbox.messageId, second.messageId]);
  const count = t.a2a.unreadCount(topic.id, 'owner');
  assert.ok((await read(topic.id, inbox.messageId)).ok);
  assert.deepEqual(pending(), [second.messageId], 'visiting one message consumes only its receipt');
  assert.equal(t.a2a.unreadCount(topic.id, 'owner'), count);

  const member = inbox.from;
  const send = (from: typeof member, content: string) => t.a2a.send({ topicId: topic.id, from, content, targets: ['owner'] }).message;
  const quoted = send(member, '> @boss 引用');
  const code = send(member, '```\n@boss 代码示例\n```');
  const system = send({ kind: 'system', id: 'updates' }, '@boss Codex 有新版本');
  const multi = send(member, '@pat @boss 请确认');
  assert.deepEqual(t.inbox('owner').map((item) => [item.messageId, item.mentioned]), [
    [second.messageId, true], [quoted.id, false], [code.id, false], [system.id, false], [multi.id, true],
  ]);
  t.a2a.send({ topicId: topic.id, from: { kind: 'member', id: 'owner' }, content: '就这条回复', replyTo: second.messageId, targets: [] });
  assert.deepEqual(pending(), [quoted.id, code.id, system.id, multi.id], 'replying to one inbox message consumes only that message');
  for (const id of pending()) assert.ok((await read(topic.id, id)).ok);
  t.a2a.send({ topicId: topic.id, from: { kind: 'system', id: 'fixture' }, content: '旁边看着的一句提醒' });
  assert.equal(t.a2a.live(topic.id).length + t.a2a.unread(topic.id).length, 0, 'what a plugin says to nobody in particular wakes nobody');
  assert.throws(() => t.members.save({ name: 'Boss', handle: 'boss', adapter: 'echo' }), /你自己的 @ 名/);
  await t.close();
});

test('the owner clears the whole inbox at once without reading the channel or what arrives next', async () => {
  const t = await testHost();
  const first = t.topics.create({ title: 'first' });
  const second = t.topics.create({ title: 'second' });
  const from = { kind: 'system', id: 'fixture' } as const;
  const one = t.a2a.send({ topicId: first.id, from, content: '第一条', targets: ['owner'] }).message;
  const two = t.a2a.send({ topicId: second.id, from, content: '第二条', targets: ['owner'] }).message;
  assert.deepEqual(t.inbox('owner').map((item) => item.messageId).sort(), [one.id, two.id].sort());
  const counts = () => [first.id, second.id].map((id) => t.a2a.unreadCount(id, 'owner'));
  const before = counts();
  const readAll = () => fetch(t.host.url + '/api/inbox/read', { method: 'POST' }).then((res) => res.json());
  assert.deepEqual(await readAll(), { read: 2 });
  assert.deepEqual(t.inbox('owner'), []);
  assert.deepEqual(counts(), before, 'the channel cursor stays where it was');

  const later = t.a2a.send({ topicId: first.id, from, content: '之后到的一条', targets: ['owner'] }).message;
  assert.deepEqual(t.inbox('owner').map((item) => item.messageId), [later.id], 'what arrives next still waits');
  assert.deepEqual(await readAll(), { read: 1 });
  assert.deepEqual(t.inbox('owner'), []);
  await t.close();
});

test('a pending card keeps waiting when the rest of the inbox is read', async () => {
  const t = await testHost();
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const topic = t.topics.create({ title: 'cards' });
  const cards = t.host.runtime.get('cards');
  const card = cards.send({
    topicId: topic.id, from: { kind: 'system', id: 'tester' },
    card: { kind: 'approval', title: '批准一项', by: ann.id, items: [{ title: '一项' }] },
  });
  const message = t.a2a.send({ topicId: topic.id, from: { kind: 'system', id: 'fixture' }, content: '一条要读的', targets: ['owner'] }).message;
  const readAll = () => fetch(t.host.url + '/api/inbox/read', { method: 'POST' }).then((res) => res.json());
  assert.deepEqual(t.inbox('owner').map((item) => item.messageId), [card.id, message.id]);
  assert.deepEqual(await readAll(), { read: 1 }, 'the waiting card is not counted as read');
  assert.deepEqual(t.inbox('owner').map((item) => item.messageId), [card.id], 'the card receipt stays unread');
  assert.deepEqual(cards.pending().map((item) => item.id), [card.id], 'the card still waits');
  assert.deepEqual(await readAll(), { read: 0 });
  await t.close();
});

test('what is said stays said; putting it right is answering your own message, which goes to whoever the first one was for', async () => {
  const t = await testHost();
  const { p, topic, idle } = setup(t);
  const first = t.say(topic.id, `${mention('pat')} 周四发布`);
  await until(idle, 'pat to answer');
  const fix = t.a2a.send({ topicId: topic.id, from: { kind: 'member', id: 'owner' }, content: '说错了，是周五', replyTo: first.message.id });
  assert.deepEqual(fix.targets, [p.id], 'no @ needed: the correction is for the same member');
  await until(idle, 'pat to read the correction');
  assert.equal(t.history(topic.id).filter((line) => line.startsWith('pat:')).length, 2);
  assert.equal(t.history(topic.id)[0], 'user: @pat 周四发布', 'the first message is still there');
  await t.close();
});

test('corrections from members and plugins use their own mentions', async () => {
  const t = await testHost();
  const { a, p, topic } = setup(t);
  t.a2a.hold(true);
  for (const from of [{ kind: 'member', id: a.id }, { kind: 'system', id: 'fixture' }] as const) {
    const first = t.a2a.send({ topicId: topic.id, from, content: '@pat 周四发布' });
    const next = t.a2a.send({ topicId: topic.id, from, content: '改为周五', replyTo: first.message.id });
    assert.deepEqual(first.targets, [p.id]);
    assert.deepEqual([next.message.replyTo, next.targets], [first.message.id, []]);
  }
  await t.close();
});

test('a member that reads one message through the host has read that one; marking the topic read clears the rest', async () => {
  const t = await testHost();
  const { a, p, topic, idle } = setup(t);
  t.say(topic.id, `${mention('pat')} busy\n!slow 80`);
  await until(() => t.a2a.live(topic.id).length === 1, 'pat to start');
  const one = t.a2a.send({ topicId: topic.id, from: { kind: 'member', id: a.id }, content: '@pat one' });
  const two = t.a2a.send({ topicId: topic.id, from: { kind: 'member', id: a.id }, content: '@pat two' });
  t.a2a.markRead(topic.id, p.id, two.message.id);
  assert.deepEqual(t.a2a.unread(topic.id), [{ messageId: one.message.id, memberId: p.id, from: one.message.from }], 'only the one it has not read still waits');
  t.a2a.markRead(topic.id, p.id);
  assert.deepEqual(t.a2a.unread(topic.id), []);
  await until(idle, 'pat to finish');
  assert.equal(t.a2a.turns(topic.id).filter((turn) => turn.memberId === p.id).length, 1, 'nothing was left to start another turn for');
  await t.close();
});

test('a topic started from a sentence is called by that sentence, without the names it was addressed to', async () => {
  const t = await testHost();
  setup(t);
  const top = t.topics.create({});
  t.say(top.id, `${mention('ann')} ${mention('bob')} 帮我整理一下发票\n第二行不算`);
  assert.equal(t.topics.get(top.id)?.title, '帮我整理一下发票');
  assert.equal(t.topics.get(top.id)?.parentId, null);
  const inProse = t.topics.create({});
  t.say(inProse.id, `想请 ${mention('ann')} 帮忙`);
  assert.equal(t.topics.get(inProse.id)?.title, '想请 @ann 帮忙');
  const bare = t.topics.create({});
  assert.deepEqual(t.say(bare.id, '@ann 是一个例子').targets, []);
  assert.equal(t.topics.get(bare.id)?.title, '@ann 是一个例子');
  await until(() => t.a2a.live(top.id).length === 0, 'the replies');
  await until(() => t.a2a.live(inProse.id).length === 0, 'the reply to the inline mention');
  await t.close();
});

test('a member new to a topic, or back after a handoff, is given what was said lately once; later turns only what is new', async () => {
  const t = await testHost();
  // Messages cost what they say (an anchor its 60-point preview): this budget holds the request and the recent history only.
  t.config.set('settings', 'a2a.inputBudget', 250);
  const { a, b, topic, idle } = setup(t);
  for (const text of ['第一件事', '第二件事', '第三件事', '第四件事']) {
    t.say(topic.id, `${mention('ann')} ${text}`);
    await until(idle, 'ann to answer');
  }
  const input = (memberId: string) => t.a2a.turns(topic.id).filter((turn) => turn.memberId === memberId).sort((x, y) => x.startedAt - y.startedAt).map((turn) => t.turnInput(turn));
  t.say(topic.id, `${mention('bob')} 你怎么看`);
  await until(idle, 'bob to answer');
  const first = input(b.id)[0]!;
  assert.match(first, /^\[本批 1 条给你\][\s\S]*你所在的主题[\s\S]*① [^\n]*找你[\s\S]*你怎么看[\s\S]*旁观背景[\s\S]*第四件事/, 'the batch header comes first, and the new message before the most recent same-location history');
  assert.doesNotMatch(first, /第一件事/, 'not the whole history');
  assert.match(first, /共 \d+ 条未读没有展开/, 'and how many were left out');
  t.say(topic.id, `${mention('bob')} 再补一句`);
  await until(idle, 'bob again');
  assert.match(input(b.id)[1]!, /@bob 再补一句/);
  assert.doesNotMatch(input(b.id)[1]!, /第四件事/);

  await t.instances.seal(topic.id, a.id);
  t.say(topic.id, `${mention('ann')} 交接之后接着来`);
  await until(idle, 'ann in her new session');
  assert.match(input(a.id).at(-1)!, /交接之后接着来[\s\S]*\[旁观背景：只需知道，不用回\]/, 'a new session after a handoff is given recent messages as background');
  assert.doesNotMatch(input(a.id).at(-1)!, /最近聊了什么/);
  await t.close();
});

test('read or unread is kept per message and per member; the position only says where the next window starts', async () => {
  const t = await testHost();
  // About ten code points per passing message: the window takes the requests and the last dozen or so of them.
  t.config.set('settings', 'a2a.inputBudget', 200);
  const { a, b, topic, idle } = setup(t);
  t.say(topic.id, `${mention('ann')} 开个头`);
  await until(idle, 'ann to answer');
  // bob has never been here. Forty messages go by that are not for him, one early on that is.
  const forBob = t.a2a.send({ topicId: topic.id, from: { kind: 'member', id: a.id }, content: '@bob 早先留给你的一句' });
  await until(idle, 'bob to read it');
  assert.deepEqual(t.a2a.unread(topic.id).filter((u) => u.memberId !== 'owner'), [], 'read once handed over');
  const sys = { kind: 'system' as const, id: 'test' };
  for (let i = 1; i <= 40; i++) t.messages.publish({ topicId: topic.id, from: sys, content: `路过的第 ${i} 条` });
  t.messages.publish({ topicId: topic.id, from: { kind: 'member', id: a.id }, content: '给 bob 的，夹在中间', to: [b.id] });
  for (let i = 41; i <= 50; i++) t.messages.publish({ topicId: topic.id, from: sys, content: `路过的第 ${i} 条` });
  assert.deepEqual(t.a2a.unread(topic.id).filter((u) => u.memberId !== 'owner').map((u) => u.memberId), [b.id], 'what is addressed to him is unread whatever else went by');
  t.say(topic.id, `${mention('bob')} 现在看一下`);
  await until(idle, 'bob to answer');
  const input = t.turnInput(t.a2a.turns(topic.id).filter((turn) => turn.memberId === b.id).sort((x, y) => y.startedAt - x.startedAt)[0]);
  assert.match(input, /给 bob 的，夹在中间/, 'everything addressed to him is handed over, however far back');
  assert.match(input, /路过的第 50 条/, 'with the last few of the rest');
  assert.doesNotMatch(input, /路过的第 7 条/, 'not all fifty');
  assert.match(input, /共 \d+ 条未读没有展开[\s\S]*topic_read/, 'and he is told how many were left out and how to read them');
  assert.deepEqual(t.a2a.unread(topic.id).filter((u) => u.memberId !== 'owner'), [], 'what was handed over is read');
  assert.ok(forBob.message.seq);

  // The next turn starts from the newest: what was left out is not handed over later either.
  t.say(topic.id, `${mention('bob')} 再来一句`);
  await until(idle, 'bob again');
  const next = t.turnInput(t.a2a.turns(topic.id).filter((turn) => turn.memberId === b.id).sort((x, y) => y.startedAt - x.startedAt)[0]);
  assert.doesNotMatch(next, /路过的/, 'the position moved to the newest in one step');
  await t.close();
});

test('replies start or join a floor and a citation stays on the main line', async () => {
  const t = await testHost();
  const { a, b, topic, idle } = setup(t);
  const owner = { kind: 'member' as const, id: 'owner' };
  const reply = (to: string) => t.messages.page(topic.id, { limit: 200 }).find((m) => m.replyTo === to && m.from.id !== 'owner')!;

  const asked = t.say(topic.id, `${mention('ann')} go`).message;
  await until(idle, 'ann to answer');
  const first = reply(asked.id);
  assert.deepEqual([first.thread, first.from.id], [asked.id, a.id], 'the default reply opens a floor under the question');

  const under = t.a2a.send({ topicId: topic.id, from: owner, content: '楼里问一句\n!say (at)bob 你接着看', replyTo: first.id });
  assert.deepEqual([under.message.thread, under.message.replyTo, under.targets], [asked.id, first.id, [a.id]]);
  await until(idle, 'ann, then bob, to answer in the floor');
  const inFloor = reply(under.message.id);
  assert.deepEqual([inFloor.thread, inFloor.to], [asked.id, [b.id]], 'woken in the floor, ann answers in the floor');
  assert.equal(reply(inFloor.id).thread, asked.id, 'and so does bob, whom her answer there woke');
  const told = t.turnInput(t.a2a.turns(topic.id).find((turn) => turn.replyId === inFloor.id));
  assert.match(told, new RegExp(`\\[给你的消息\\]\\ntopic_read\\(thread=${under.message.id}\\)\\n↳ [^\\n]*@ann go\\n  ↳ →用户 Ann [^\\n]*\\n    ① [^\\n]*回复了你的消息（${under.message.id}，在 .* 的 ${asked.id} 那一楼里，回复 Ann 的 ${first.id}`));

  // A floor is flat: under a message that is in one is in the same one.
  assert.equal(t.a2a.send({ topicId: topic.id, from: owner, content: `${mention('ann')} 再问`, replyTo: inFloor.id }).message.thread, asked.id);
  await until(idle, 'ann to answer again');
  // Quoting is not the same thing: the person says it on the main line, whatever it quotes.
  const quoted = t.a2a.send({ topicId: topic.id, from: owner, content: `${mention('ann')} 单说这句`, replyTo: inFloor.id, quote: true }).message;
  assert.deepEqual([quoted.thread, quoted.replyTo], [null, null]);
  assert.ok(quoted.parts.some((p) => p.type === 'reference' && p.dir === 'in' && p.address.endsWith('/' + inFloor.id)));
  await until(idle, 'ann to answer the quote');
  assert.equal(reply(quoted.id).thread, quoted.id, 'the citation can start its own floor');

  // What a member says by itself (the tool) is where the message it answers is; answering nothing, on the main line.
  const say = (content: string, replyTo?: string) => t.a2a.send({ topicId: topic.id, from: { kind: 'member', id: b.id }, content, ...(replyTo ? { replyTo } : {}) });
  const back = say('楼里答你', under.message.id);
  assert.deepEqual([back.message.thread, back.message.replyTo, back.targets], [asked.id, under.message.id, ['owner']]);
  assert.equal(say('继续答这一条', asked.id).message.thread, asked.id);
  assert.equal(say('另一件事').message.thread, null);
  const elsewhere = t.topics.create({ title: 'elsewhere' });
  assert.throws(() => t.a2a.send({ topicId: elsewhere.id, from: owner, content: 'x', replyTo: asked.id }), /没有这条消息/);

  // The console's two ways in: `replyTo` is the box under a message, `quote` the box at the bottom.
  const base = t.host.runtime.get('entry').url;
  const post = async (body: unknown) => {
    const res = await fetch(`${base}/api/topics/${topic.id}/messages`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: res.status, message: ((await res.json()) as { message?: { thread: string | null; replyTo: string | null } }).message };
  };
  t.members.save({ ...a, enabled: false });
  const below = (await post({ content: '在它下面', replyTo: asked.id })).message!;
  assert.deepEqual([below.thread, below.replyTo], [asked.id, asked.id]);
  const cited = (await post({ content: '只是引用', quote: under.message.id })).message!;
  assert.deepEqual([cited.thread, cited.replyTo], [null, null]);
  assert.equal((await post({ content: '没有的', replyTo: 'msg_nope' })).status, 400);
  await t.close();
});

test('a turn says which messages it read, while it runs and on its reply once it has ended', async () => {
  const t = await testHost();
  const { a, p, topic, idle } = setup(t);
  const first = t.say(topic.id, `${mention('ann')} first\n!slow 60`).message;
  await until(() => (t.a2a.live(topic.id)[0]?.parts.length ?? 0) > 0, 'first output');
  assert.deepEqual([t.a2a.live(topic.id)[0]!.thread, t.a2a.live(topic.id)[0]!.read], [first.id, [first.id]]);
  const second = t.a2a.send({ topicId: topic.id, from: { kind: 'member', id: 'owner' }, content: '@ann second', replyTo: first.id }).message;
  await until(() => t.a2a.unread(topic.id).length === 0, 'second input to be read within the running turn');
  assert.deepEqual(t.a2a.live(topic.id)[0]!.read, [first.id, second.id], 'what joins the turn is read by it');
  const active = t.a2a.turns(topic.id)[0]!;
  assert.deepEqual(active.trace?.delivered, [first.id, second.id]);
  assert.deepEqual(active.trace?.read, []);
  assert.deepEqual(t.messages.get(active.replyId)!.read, []);
  assert.deepEqual(t.a2a.pending({ topicId: topic.id, memberId: a.id }).map(({ messageId }) => messageId), [first.id, second.id]);
  const appendedInput = t.turnInput(active);
  assert.ok(appendedInput.includes(second.id), 'and is handed over with its id, to be answered by itself');
  assert.match(appendedInput, /@ann second/);
  await until(idle, 'turn to end');
  const reply = t.messages.page(topic.id).at(-1)!;
  assert.deepEqual([reply.replyTo, reply.read], [first.id, [first.id, second.id]], 'one reply, under the message that started the turn; the other is found through what the reply read');
  const line = JSON.parse(readFileSync(join(topic.dir, 'channel.jsonl'), 'utf8').trim().split('\n').at(-1)!);
  assert.deepEqual([line.id, line.read, line.replyTo, line.thread], [reply.id, [first.id, second.id], first.id, undefined], 'the record says so');

  // A direct cross-floor read marks the delivery receipt, but does not merge that input into the running floor turn.
  const patStart = t.say(topic.id, `${mention('pat')} busy\n!slow 60`).message;
  await until(() => t.a2a.live(topic.id).length === 1, 'pat to start');
  const later = t.a2a.send({ topicId: topic.id, from: { kind: 'member', id: a.id }, content: '@pat later' }).message;
  t.a2a.markRead(topic.id, p.id, later.id);
  t.a2a.markRead(topic.id, p.id, later.id);
  assert.equal(t.a2a.live(topic.id)[0]!.read.filter((id) => id === later.id).length, 0);
  assert.deepEqual(t.a2a.unread(topic.id).filter((u) => u.memberId !== 'owner'), [], 'the receipt itself is still settled');
  const sameFloor = t.a2a.send({ topicId: topic.id, from: { kind: 'member', id: a.id }, content: '@pat same floor', replyTo: patStart.id }).message;
  t.a2a.markRead(topic.id, p.id, sameFloor.id);
  assert.deepEqual(t.a2a.live(topic.id)[0]!.delivered, [patStart.id], 'a receipt alone cannot manufacture an accepted append');
  await until(idle, 'pat to finish');
  const patReply = t.messages.page(topic.id).filter((m) => m.from.id === p.id).at(-1)!;
  assert.ok(!patReply.read.includes(sameFloor.id));
  assert.ok(!patReply.read.includes(later.id));
  await t.close();
});

test('an instance started for a turn is not reclaimed for being over the limit before the turn is its own', async (test) => {
  const t = await testHost();
  test.after(() => t.close());
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const bob = t.members.save({ name: 'Bob', handle: 'bob', adapter: 'echo' });
  const one = t.topics.create({ title: 'one' });
  const two = t.topics.create({ title: 'two' });
  t.config.set('settings', 'instances.max', 1);
  // Hold both echoes at a permission request so even a slow second start must exceed the limit.
  t.config.set('settings', 'a2a.autoAllow', false);
  const dispatch = async (topicId: string, member: typeof ann, text: string) => {
    t.say(topicId, `${mention(member.handle)} ${text}\n!ask\n!say ${text}`);
    await until(() => t.a2a.live(topicId)[0]?.dispatchedAt !== undefined, `${member.handle} to receive the turn`);
    const live = t.a2a.live(topicId);
    assert.deepEqual(live.map((turn) => turn.memberId), [member.id]);
    assert.ok(t.instances.list().some((i) => i.topicId === topicId && i.memberId === member.id && i.busy),
      `${member.handle} still owns the busy instance in this topic`);
    return live[0]!.messageId;
  };
  const first = await dispatch(one.id, ann, 'first');
  const second = await dispatch(two.id, bob, 'hello');
  const cards = t.host.runtime.get('cards');
  for (const id of [second, first]) cards.answer(id, 'owner', { ask: 'a1', rev: 0, picked: ['yes'] });
  await until(() => t.history(two.id).includes('bob: hello'), 'bob says it', 6000);
  await until(() => t.history(one.id).includes('ann: first'), 'ann says it', 6000);
});

test('another turn getting an instance does not reclaim an instance that is still starting', async (test) => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  test.after(() => release.resolve());
  const t = await testHost(undefined, [{
    name: 'test-slow-instance',
    start(ctx) {
      ctx.use({
        phase: Phase.SESSION_INIT,
        async handle({ member }) {
          if (member.handle === 'ann') {
            entered.resolve();
            await release.promise;
          }
        },
        get: () => ({ title: 'test slow instance' }),
      });
    },
  }]);
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const bob = t.members.save({ name: 'Bob', handle: 'bob', adapter: 'echo' });
  const one = t.topics.create({ title: 'one' });
  const two = t.topics.create({ title: 'two' });
  t.config.set('settings', 'instances.max', 1);
  t.say(one.id, `${mention('ann')} first`);
  await entered.promise;
  t.say(two.id, `${mention('bob')} second`);
  await until(() => t.a2a.turns(two.id)[0]?.status === 'completed', 'bob to finish');
  assert.ok(t.instances.list().some((instance) => instance.memberId === ann.id), 'ann is still starting');
  release.resolve();
  await until(() => t.a2a.turns(one.id)[0]?.status === 'completed', 'ann to finish');
  await t.close();
});

test('two instances that finish starting together each receive their own turn before reclamation', async (test) => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  test.after(() => release.resolve());
  let starting = 0;
  const t = await testHost(undefined, [{
    name: 'test-concurrent-instance-start',
    start(ctx) {
      ctx.use({
        phase: Phase.SESSION_INIT,
        async handle() {
          if (++starting === 2) entered.resolve();
          await release.promise;
        },
        get: () => ({ title: 'test concurrent instance start' }),
      });
    },
  }]);
  t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  t.members.save({ name: 'Bob', handle: 'bob', adapter: 'echo' });
  const one = t.topics.create({ title: 'one' });
  const two = t.topics.create({ title: 'two' });
  t.config.set('settings', 'instances.max', 1);
  t.say(one.id, `${mention('ann')} first`);
  t.say(two.id, `${mention('bob')} second`);
  await entered.promise;
  release.resolve();
  await until(() => [one, two].every((topic) => t.a2a.live(topic.id).length === 0), 'both turns to end');
  assert.deepEqual([one, two].map((topic) => t.a2a.turns(topic.id)[0]?.status), ['completed', 'completed']);
  await t.close();
});

test('the turn fails when its instance stops between starting and receiving input', async () => {
  const t = await testHost();
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const topic = t.topics.create({ title: 'instance stopped before delivery' });
  const unsubscribe = t.watchPush('instances', () => {
    const ready = t.instances.list().find((instance) => instance.topicId === topic.id && instance.sessionId && !instance.busy);
    if (!ready) return;
    unsubscribe();
    void t.instances.stop({ topicId: topic.id, memberId: ann.id }, { force: false });
  });
  t.say(topic.id, `${mention('ann')} first`);
  await until(() => t.a2a.live(topic.id).length === 0, 'the turn to end');
  const reply = t.messages.page(topic.id).at(-1)!;
  assert.equal(reply.status, 'failed');
  assert.equal(reply.terminal?.reason, '实例在收到这一轮之前已停止');
  await t.close();
});

test('a successful client completion with no text or actions stores an ordinary empty reply', async () => {
  const t = await testHost();
  t.registerAdapter('empty-completion', {
    title: 'Empty completion',
    applies: { tools: 'live', prompt: 'live', model: 'live', options: 'live' },
    detect: async () => ({ installed: true }),
    open: (ctx) => ({
      start: async () => 'sess_empty',
      send(input) {
        ctx.emit({ type: 'turn_end', turn: input.turnId, outcome: 'completed' });
      },
      answer() {},
      interrupt: async () => {},
      stop: async () => {},
    }),
  });
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'empty-completion' });
  const topic = t.topics.create({ title: 'empty completion' });
  t.say(topic.id, `${mention('ann')} hello`);
  await until(() => t.a2a.live(topic.id).length === 0, 'the empty turn to finish');
  const turn = t.a2a.turns(topic.id, { memberId: ann.id })[0]!;
  const reply = t.messages.page(topic.id).at(-1)!;
  assert.equal(turn.status, 'completed');
  assert.equal(reply.status, 'completed');
  assert.equal(reply.content, '');
  assert.equal(reply.terminal, undefined);
  assert.equal(reply.turnId, turn.id);
  assert.deepEqual(reply.to, []);
  assert.deepEqual(reply.read, [t.messages.page(topic.id)[0]!.id]);
  assert.equal(t.a2a.unreadCount(topic.id, 'owner'), 0);
  assert.deepEqual(t.inbox('owner'), []);
  await t.close();
});

test('external human connectors with receive open floors while non-receiving mechanical plugins stay on the main line', async () => {
  let connector!: ReturnType<import('../src/core/members.ts').Members['register']>;
  let notifier!: ReturnType<import('../src/core/members.ts').Members['register']>;
  const plugin: import('../src/runtime/runtime.ts').Plugin = {
    name: 'connector-vs-notifier',
    start(ctx) {
      connector = ctx.get('members').register(ctx, {
        namespace: 'bridge', name: '飞书桥', handle: 'feishu-bridge', needsHandling: true,
        receive: () => {},
      });
      notifier = ctx.get('members').register(ctx, {
        namespace: 'notify', name: '机械通知', handle: 'mech-notify', needsHandling: true,
      });
    },
  };
  const t = await testHost(undefined, [plugin]);
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const topic = t.topics.create({ title: 'Connector boundary', routing: { mode: 'fix', target: ann.id } });

  const fromHumanBridge = connector.send({ topicId: topic.id, content: '外部真人提问' }).message;
  assert.equal(fromHumanBridge.thread, null);
  assert.notEqual(fromHumanBridge.threadable, false);
  const ownerReplyToBridge = t.a2a.send({
    topicId: topic.id, from: { kind: 'member', id: 'owner' }, content: '我来跟进这条外部消息', replyTo: fromHumanBridge.id, targets: [],
  }).message;
  assert.equal(ownerReplyToBridge.thread, fromHumanBridge.id);

  const fromMech = notifier.send({ topicId: topic.id, content: '定时巡检通知', targets: [ann.id] }).message;
  assert.equal(fromMech.thread, null);
  assert.equal(fromMech.threadable, false);
  const replyToMech = t.a2a.send({
    topicId: topic.id, from: { kind: 'member', id: ann.id }, content: '主线汇报', replyTo: fromMech.id, targets: [],
  }).message;
  assert.deepEqual([replyToMech.replyTo, replyToMech.thread], [fromMech.id, fromMech.id]);
  await t.close();
});

test('channel.send resolves before deferred turn.started listeners and turn.init hooks run, preserving turn.started before turn.init', async () => {
  const events: string[] = [];
  const plugin: import('../src/runtime/runtime.ts').Plugin = {
    name: 'send-deferral-probe',
    start(ctx) {
      ctx.on('turn.started', ({ turn }) => {
        events.push(`turn.started:${turn.turnId}`);
      });
      ctx.use({
        phase: Phase.TURN_INIT,
        handle({ turnId, append }) {
          events.push(`turn.init:${append ? 'append' : 'open'}:${turnId}`);
        },
        get: () => ({ title: 'test send deferral probe' }),
      });
    },
  };
  const t = await testHost(undefined, [plugin]);
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const topic = t.topics.create({ title: 'Async dispatch boundary' });
  const entry = t.host.runtime.get('entry');
  const cards = t.host.runtime.get('cards');
  t.config.set('settings', 'a2a.autoAllow', false);

  // 1. Opening turn path: channel.send resolves before turn.started or turn.init executes.
  await entry.invoke('channel.send', { id: topic.id, content: `${mention('ann')} first\n!ask` }, {});
  assert.equal(events.length, 0, 'channel.send must resolve before deferred turn.started/turn.init run');
  const live = t.a2a.live(topic.id)[0]!;
  assert.ok(live, 'the opened turn is already tracked in live state');
  await until(() => cards.pending({ topicId: topic.id }).length === 1, 'turn to reach permission card');
  assert.deepEqual(events.slice(0, 2), [`turn.started:${live.turnId}`, `turn.init:open:${live.turnId}`],
    'turn.started must still fire strictly before turn.init');

  // 2. Append path: channel.send resolves before appendTo runs turn.init.
  const beforeAppend = events.length;
  const appended = await entry.invoke('channel.send', { id: topic.id, content: `${mention('ann')} follow-up` }, {}) as { message: Message };
  assert.equal(events.length, beforeAppend, 'append channel.send must resolve before turn.init runs');
  const appendedId = appended.message.id;
  await until(() => live.delivered.includes(appendedId), 'follow-up appended to running turn');
  assert.ok(events.slice(beforeAppend).includes(`turn.init:append:${live.turnId}`));

  const [card] = cards.pending({ topicId: topic.id })[0]!.parts;
  assert.ok(card?.type === 'card');
  cards.answer(live.messageId, 'owner', { ask: card.ask, rev: card.rev, picked: ['yes'] });
  await until(() => t.a2a.live(topic.id).length === 0, 'turn to finish');
  await t.close();
});

test('canceling a turn before deferred turn.started runs never emits turn.started after turn.ended', async () => {
  const events: string[] = [];
  const plugin: import('../src/runtime/runtime.ts').Plugin = {
    name: 'cancel-before-emit-probe',
    start(ctx) {
      ctx.on('turn.started', ({ turn }) => events.push(`started:${turn.turnId}`));
      ctx.use({
        phase: Phase.TURN_ENDED,
        handle({ turn }) { events.push(`ended:${turn.id}`); },
        get: () => ({ title: 'test cancel before emit probe' }),
      });
    },
  };
  const t = await testHost(undefined, [plugin]);
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const topic = t.topics.create({ title: 'Immediate cancel' });

  t.say(topic.id, `${mention('ann')} cancel me`);
  const live = t.a2a.live(topic.id)[0]!;
  assert.ok(live);
  await t.a2a.stop(topic.id, ann.id);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(events, [`ended:${live.turnId}`], 'deferred turn.started must be dropped once the turn settles');
  await t.close();
});

// The startup scan can independently wake deferred work or service a queued retry.
// Run it on the empty host so the tests observe only what cancellation itself schedules.
async function hostAfterStartupScan(test: TestContext, plugin: Plugin) {
  test.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const lab = await testHost(undefined, [plugin]);
    test.after(() => lab.close());
    test.mock.timers.tick(1500);
    return lab;
  } finally {
    test.mock.timers.reset();
  }
}

test('directed message lifecycle covers m1~m4, budget split, cross-floor, D3, failure, and canceled stop-skipping auto-wake', async (test) => {
  type RecordedCall = { input: TurnInput; finish: (text: string, outcome?: 'completed' | 'failed' | 'canceled') => void };
  let calls: RecordedCall[] = [];
  let appends: TurnInput[] = [];
  const lab = await hostAfterStartupScan(test, {
    name: 'lifecycle-recording-adapter',
    start(ctx) {
      ctx.implement('adapter', {
        name: 'recording',
        adapter: {
          ...echoAdapter,
          open(ic) {
            return {
              ...echoAdapter.open(ic),
              send(input) {
                calls.push({
                  input,
                  finish(text, outcome = 'completed') {
                    ic.emit({ type: 'text', turn: input.turnId, delta: text });
                    ic.emit({ type: 'turn_end', turn: input.turnId, outcome, ...(outcome === 'completed' ? {} : { error: 'probe' }) });
                  },
                });
              },
              async append(input) { appends.push(input); },
            };
          },
        },
      });
    },
  });
  const { a2a, members, messages } = lab;
  const member = members.save({ name: 'Recorder', handle: 'recorder', adapter: 'recording' });
  const memberId = member.id;
  const from = { kind: 'member', id: 'owner' } as const;
  lab.config.set('settings', 'a2a.inputBudget', 6000);

  const callTool = async (topicId: string, name: string, args: Record<string, unknown>) => {
    const srv = (await runSessionMcp(lab.host.runtime, { topicId, member })).find((s) => s.name === 'hostlet')!;
    const res = await fetch(srv.url!, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...srv.headers },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    });
    const { result } = await res.json() as { result: { isError?: boolean; content: { text: string }[] } };
    assert.ok(result && !result.isError, JSON.stringify(result));
    return result.content.map((i) => i.text).join('\n');
  };

  async function runScenario(
    name: string,
    { large = false, other = false, outcome = 'completed' as 'completed' | 'failed' | 'canceled', claim = '', returns = ['m2', 'm4'] } = {},
  ) {
    calls = [];
    appends = [];
    const topicId = lab.topics.create({ title: name }).id;
    const ids: Record<string, string> = {};
    const label = (id?: string | null) => Object.keys(ids).find((k) => ids[k] === id) ?? (id ?? '');
    const labels = (items: readonly string[]) => items.map(label);
    const pending = () => a2a.pending({ topicId, memberId }).map((x) => label(x.messageId));
    const queue = () => a2a.unread(topicId).filter((x) => x.memberId === memberId).map((x) => label(x.messageId));
    const live = () => a2a.live(topicId).find((x) => x.memberId === memberId);
    const events: { status: string; read: string[]; queue: string[] }[] = [];
    const off = onPhase(lab.pluginContext, Phase.TURN_ENDED, ({ turn }) => {
      if (turn.topicId !== topicId) return;
      events.push({ status: turn.status, read: labels(turn.trace?.read ?? []), queue: queue() });
    });
    const send = (key: string, replyTo?: string) => {
      ids[key] = a2a.send({
        topicId, from, content: `request-${key}${large && ['m2', 'm4'].includes(key) ? '字'.repeat(3500) : ''}`,
        targets: [memberId], replyTo,
      }).message.id;
    };
    const root = (key: string) => (ids[key] = messages.publish({ topicId, from, content: key }).id);
    const threads: Record<string, string | undefined> = other ? { m2: root('floor-2'), m4: root('floor-4') } : {};
    const deferReplies: string[] = [];
    for (const key of ['m1', 'm2', 'm3', 'm4']) {
      send(key, threads[key]);
      await until(() => calls.length === 1 && live()?.delivered.includes(ids[key]!) === true, `${name} ${key} confirmed`);
      if (returns.includes(key)) deferReplies.push(await callTool(topicId, 'defer_message', { ids: [ids[key]!] }));
    }
    assert.equal(appends.length, 3);
    if (!other) {
      assert.match(appends[0]!.text, /默认一并结清/);
      assert.match(appends[0]!.text, /defer_message/);
    } else {
      assert.match(appends[0]!.text, /默认范围外（不回留到下轮）/);
      assert.doesNotMatch(appends[0]!.text, /defer_message/);
    }
    if (claim) await callTool(topicId, 'post_message', { replyTo: ids[claim], content: `Handled ${claim}`, targets: [] });
    calls[0]!.finish('Response for m1 and m3', outcome);
    await until(() => events.length === 1, `${name} first end`);

    if (outcome === 'canceled') {
      // Canceled reply skips the post-turn auto-wake once; deferred items stay queued until an external trigger arrives.
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(events[0]!.status, 'canceled');
      assert.equal(live(), undefined, 'cancellation must leave the delivery slot empty');
      assert.equal(calls.length, 1, 'canceled reply must not auto-start a follow-up turn');
      assert.deepEqual(queue(), ['m2', 'm4']);
      send('m5');
      await until(() => calls.length === 2, 'external message wakes member with deferred items');
      assert.deepEqual(labels(live()!.delivered), ['m2', 'm4', 'm5']);
      assert.match(calls[1]!.input.text, new RegExp(`post_message\\(replyTo=${ids.m2}\\) · 触发本轮（默认结清，不可延后）`));
      calls[1]!.finish('Response for m2, m4, m5');
      await until(() => events.length === 2, 'follow-up turn after external wake ended');
    } else {
      for (let index = 1; events.at(-1)!.queue.length > 0; index++) {
        assert.ok(index <= 3, 'no progress');
        await until(() => calls.length === index + 1, `${name} automatic delivery ${index}`);
        const input = calls[index]!.input.text;
        if (live()!.delivered.length > 1) {
          assert.match(input, new RegExp(`post_message\\(replyTo=${live()!.replyTo}\\) · 触发本轮（默认结清，不可延后）`));
        }
        calls[index]!.finish(`Response for ${labels(live()!.read).join(', ')}`);
        await until(() => events.length === index + 1, `${name} turn ${index} ended`);
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
    off();
    return { events, finalPending: pending(), deferReplies };
  }

  const matrix: [string, Parameters<typeof runScenario>[1], string[][], string[]][] = [
    ['main-line short', {}, [['m1', 'm3'], ['m2', 'm4']], []],
    ['main-line large budget split', { large: true }, [['m1', 'm3'], ['m2'], ['m4']], []],
    ['distinct floors m2 m4', { other: true }, [['m1', 'm3'], ['m2'], ['m4']], []],
    ['m1 failed with m2 deferred', { other: true, outcome: 'failed', returns: ['m2'] }, [[], ['m2']], ['m1', 'm3', 'm4']],
    ['m1 canceled skips auto-wake until m5', { outcome: 'canceled' }, [[], ['m2', 'm4', 'm5']], ['m1', 'm3']],
    ['m2 deferred then claimed before m1 fails', { claim: 'm2', outcome: 'failed' }, [['m2'], ['m4']], ['m1', 'm3']],
  ];
  for (const [name, opts, wantReads, wantPending] of matrix) {
    const res = await runScenario(name, opts);
    assert.deepEqual(res.events.map((e) => e.read), wantReads, name);
    assert.deepEqual(res.finalPending, wantPending, name);
  }

  // D3 scenario: same-floor follow-up "等这轮结束后再验收" deferred and handled in the next turn.
  calls = [];
  appends = [];
  const d3Topic = lab.topics.create({ title: 'D3 same-floor defer' }).id;
  const d3Head = a2a.send({ topicId: d3Topic, from, content: '请先提交改动', targets: [memberId] }).message;
  await until(() => calls.length === 1, 'D3 turn 1');
  const d3Follow = a2a.send({ topicId: d3Topic, from, content: '等这轮结束后再验收', replyTo: d3Head.id, targets: [memberId] }).message;
  await until(() => a2a.live(d3Topic)[0]?.read.includes(d3Follow.id) === true, 'D3 follow-up appended');
  assert.match(appends[0]!.text, /默认一并结清/);
  assert.match(appends[0]!.text, /defer_message/);
  const d3Defer = await callTool(d3Topic, 'defer_message', { ids: [d3Follow.id] });
  assert.match(d3Defer, /移出本轮默认结清范围.*默认回复会一并结清 1 条/);
  calls[0]!.finish('改动已提交');
  await until(() => calls.length === 2, 'D3 turn 2 for deferred follow-up');
  assert.deepEqual(a2a.live(d3Topic)[0]!.read, [d3Follow.id]);
  calls[1]!.finish('已完成验收');
  await until(() => a2a.live(d3Topic).length === 0, 'D3 turn 2 settled');
  assert.deepEqual(a2a.pending({ topicId: d3Topic, memberId }), []);
});

test('claiming default scope strips narration even when other-floor work remains, and tools document defer/gather/wake_later', async (test) => {
  type NarratedCall = { input: TurnInput; finish: (text?: string) => void };
  const calls: NarratedCall[] = [];
  const lab = await testHost(undefined, [{
    name: 'default-scope-claim-adapter',
    start(ctx) {
      ctx.implement('adapter', {
        name: 'narrate-claim',
        adapter: {
          ...echoAdapter,
          open(ic) {
            return {
              ...echoAdapter.open(ic),
              async append() {},
              send(input) {
                ic.emit({ type: 'text', turn: input.turnId, delta: '先查一下再答复。' });
                ic.emit({ type: 'tool', turn: input.turnId, id: 't1', phase: 'start', name: 'post_message', input: '{}' });
                ic.emit({ type: 'tool', turn: input.turnId, id: 't1', phase: 'end', output: 'ok' });
                calls.push({
                  input,
                  finish(text = 'NO_REPLY') {
                    ic.emit({ type: 'text', turn: input.turnId, delta: text });
                    ic.emit({ type: 'turn_end', turn: input.turnId, outcome: 'completed' });
                  },
                });
              },
            };
          },
        },
      });
    },
  }]);
  test.after(() => lab.close());
  const pat = lab.members.save({ name: 'Pat', handle: 'pat', adapter: 'narrate-claim' });
  const bob = lab.members.save({ name: 'Bob', handle: 'bob', adapter: 'echo' });
  const topic = lab.topics.create({ title: 'default-scope settlement' });
  const from = { kind: 'member', id: 'owner' } as const;

  const mcpCall = async (method: string, params: Record<string, unknown>) => {
    const srv = (await runSessionMcp(lab.host.runtime, { topicId: topic.id, member: pat })).find((s) => s.name === 'hostlet')!;
    const res = await fetch(srv.url!, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...srv.headers },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
    return (await res.json() as { result: any }).result;
  };

  // Verify tool descriptions before invocation (items #3, #6, #7).
  const tools = (await mcpCall('tools/list', {})).tools as { name: string; description: string }[];
  const descOf = (name: string) => tools.find((t) => t.name === name)?.description ?? '';
  assert.match(descOf('defer_message'), /移出本轮默认回复的结清范围.*退回普通待读投递.*取消时跳过本次自动检查/);
  assert.match(descOf('post_message'), /gather: true.*普通行首 @ 与 post_to_topic 不会登记汇聚.*已答、已延后或允许静默后再输出 NO_REPLY/);
  assert.match(descOf('wake_later'), /周期性职责.*不要填 replyTo/);
  assert.doesNotMatch(descOf('topic_read'), /否则它会在之后的回合交给你/);
  assert.doesNotMatch(descOf('message_get'), /否则它会在之后的回合交给你/);

  // Hold and send trigger on floor A + unrelated message on floor B.
  lab.a2a.hold(true);
  const headA = lab.messages.publish({ topicId: topic.id, from, content: '楼 A' });
  const headB = lab.messages.publish({ topicId: topic.id, from, content: '楼 B' });
  const msgA = lab.a2a.send({ topicId: topic.id, from, content: '处理 A', replyTo: headA.id, targets: [pat.id] }).message;
  const msgB = lab.a2a.send({ topicId: topic.id, from, content: '处理 B', replyTo: headB.id, targets: [pat.id] }).message;
  lab.a2a.hold(false);

  await until(() => calls.length === 1, 'turn 1 with A + B');
  const postRes = await mcpCall('tools/call', {
    name: 'post_message',
    arguments: { replyTo: msgA.id, targets: [bob.id], gather: true, content: '已交给 Bob 一起核对 A。' },
  });
  assert.ok(!postRes.isError, JSON.stringify(postRes));
  const postText = postRes.content.map((i: { text: string }) => i.text).join('\n');
  assert.match(postText, /已登记汇聚，全部处理完后自动唤醒你。/);
  assert.match(postText, /默认回复范围已清空（0 条）；另有 1 条不回复，会留到下一轮。如无补充请直接输出 NO_REPLY。/);

  // End turn 1 silently: pre-tool narration must be stripped (allClaimed uses default scope) and msgB starts turn 2.
  calls[0]!.finish('NO_REPLY');
  await until(() => calls.length === 2, 'turn 2 automatically opens for untouched floor B');
  const floorAPosts = lab.messages.page(topic.id).filter((m) => m.thread === headA.id && m.from.id === pat.id);
  assert.deepEqual(floorAPosts.map((m) => m.content), ['已交给 Bob 一起核对 A。'], 'narration must not leak as a second channel reply');
  assert.deepEqual(lab.a2a.live(topic.id).find((l) => l.memberId === pat.id)?.read, [msgB.id]);
  calls[1]!.finish('B 已处理');
  await until(() => calls.length === 3, 'turn 3 opens for Bob gather completion receipt');
  assert.match(calls[2]!.input.text, /收件人均已处理完/);
  calls[2]!.finish('NO_REPLY');
  await until(() => lab.a2a.live(topic.id).length === 0, 'all turns settled');
});

test('post_to_topic without replyTo opens a main-line floor with origin link for single dispatch and multi-topic broadcast, while replyTo keeps receipt on current reply', async (test) => {
  const lab = await testHost();
  test.after(() => lab.close());
  const pat = lab.members.save({ name: 'Pat', handle: 'pat', adapter: 'echo' });
  const bob = lab.members.save({ name: 'Bob', handle: 'bob', adapter: 'echo' });
  const cards = lab.host.runtime.get('cards');
  lab.config.set('settings', 'a2a.autoAllow', false);
  const from = { kind: 'member', id: 'owner' } as const;

  const hub = lab.topics.create({ title: '总控' });
  const subA = lab.topics.create({ title: '子题 A' });
  const subB = lab.topics.create({ title: '子题 B' });
  const originHead = lab.messages.publish({ topicId: hub.id, from, content: '209 时段说明' });
  const trigger = lab.a2a.send({ topicId: hub.id, from, content: '@pat 巡检并派单\n!ask\n!say 巡检完毕', replyTo: originHead.id, targets: [pat.id] }).message;
  await until(() => cards.pending({ topicId: hub.id }).length === 1, 'pat running in origin floor');

  const callTool = async (topicId: string, member: typeof pat, name: string, args: Record<string, unknown>) => {
    const srv = (await runSessionMcp(lab.host.runtime, { topicId, member })).find((s) => s.name === 'hostlet')!;
    const res = await fetch(srv.url!, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...srv.headers },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    });
    const { result } = await res.json() as { result: { isError?: boolean; content: { text: string }[] } };
    assert.ok(result && !result.isError, JSON.stringify(result));
    return result.content.map((i) => i.text).join('\n');
  };

  // 1. Broadcast two independent tasks (omit replyTo) to subA and subB from inside originHead floor.
  await callTool(hub.id, pat, 'post_to_topic', { topicId: subA.id, targets: ['@bob'], content: '@bob 处理子题 A 新任务\n!ask' });
  await callTool(hub.id, pat, 'post_to_topic', { topicId: subB.id, targets: ['@bob'], content: '@bob 处理子题 B 新任务\n!ask' });

  const hubReceipts = lab.messages.page(hub.id).filter((m) => m.parts.some((p) => p.type === 'reference' && p.dir === 'out'));
  assert.equal(hubReceipts.length, 2, 'broadcast opens one main-line receipt floor per target topic');
  for (const receipt of hubReceipts) {
    assert.equal(receipt.replyTo, null, 'receipt opens a new main-line floor');
    assert.equal(receipt.thread, null, 'receipt is a floor root');
    const originRef = receipt.parts.find((p) => p.type === 'reference' && p.dir === 'in');
    assert.ok(originRef && originRef.type === 'reference', 'receipt links back to the originating floor');
    assert.equal(originRef.address, `chat-${hub.id}/${originHead.id}`);
  }
  const [receiptA, receiptB] = hubReceipts;
  const subAMsg = lab.messages.page(subA.id).find((m) => m.content.includes('处理子题 A 新任务'))!;
  const subBMsg = lab.messages.page(subB.id).find((m) => m.content.includes('处理子题 B 新任务'))!;
  const subAInRef = subAMsg.parts.find((p): p is Extract<typeof p, { type: 'reference' }> => p.type === 'reference' && p.dir === 'in');
  const subBInRef = subBMsg.parts.find((p): p is Extract<typeof p, { type: 'reference' }> => p.type === 'reference' && p.dir === 'in');
  assert.equal(subAInRef?.address, `chat-${hub.id}/${receiptA!.id}`);
  assert.equal(subBInRef?.address, `chat-${hub.id}/${receiptB!.id}`);

  // 2. Target subA reports back with replyTo=receiptA.id: lands inside receiptA's new floor (NOT originHead),
  //    and subA's own outgoing receipt rides on Bob's running reply in subA.
  await until(() => cards.pending({ topicId: subA.id }).length === 1, 'bob running in subA');
  await callTool(subA.id, bob, 'post_to_topic', { topicId: hub.id, replyTo: receiptA!.id, content: '@pat 子题 A 结果已回交' });

  const reportInHub = lab.messages.page(hub.id).find((m) => m.content.includes('子题 A 结果已回交'))!;
  assert.equal(reportInHub.replyTo, receiptA!.id);
  assert.equal(reportInHub.thread, receiptA!.id, 'target report lands in the new main-line floor, not originHead');
  assert.notEqual(reportInHub.thread, originHead.id);
  // In subA, because replyTo was provided, Bob's outgoing receipt stays on Bob's running reply rather than opening a separate main-line message.
  assert.equal(lab.messages.page(subA.id).filter((m) => m.replyTo === null && m.parts.some((p) => p.type === 'reference' && p.dir === 'out')).length, 0);

  // 3. Member calling post_to_topic with messageIds and omitting replyTo/fromThread still opens a new main-line receipt
  //    floor (auto-inferred fromThread applies only to human forwards), while explicit fromThread keeps the receipt in originHead.
  const hubTask = lab.a2a.send({ topicId: hub.id, from, replyTo: originHead.id, targets: [], content: '待转发的原楼消息' }).message;
  await callTool(hub.id, pat, 'post_to_topic', { topicId: subB.id, targets: ['@bob'], messageIds: [hubTask.id], content: '@bob 附原消息的新任务' });
  const forwardedReceipt = lab.messages.page(hub.id).at(-1)!;
  assert.equal(forwardedReceipt.thread, null, 'member messageIds without replyTo/fromThread opens a new main-line floor');
  assert.equal(forwardedReceipt.replyTo, null);
  assert.ok(forwardedReceipt.parts.some((p) => p.type === 'reference' && p.dir === 'out'));
  assert.ok(forwardedReceipt.parts.some((p) => p.type === 'reference' && p.dir === 'in' && p.address === `chat-${hub.id}/${originHead.id}`));

  await callTool(hub.id, pat, 'post_to_topic', {
    topicId: subB.id, targets: ['@bob'], messageIds: [hubTask.id], fromThread: originHead.id, content: '@bob 显式指定来源楼',
  });
  const liveHub = lab.a2a.live(hub.id).find((t) => t.memberId === pat.id)!;
  const liveHubReply = lab.messages.stored(liveHub.messageId)!;
  assert.ok(liveHubReply.parts.some((p) => p.type === 'reference' && p.dir === 'out'), 'explicit fromThread matching current floor stays on running reply');

  // Clean up paused turns.
  for (const [topicId, memberId] of [[hub.id, pat.id], [subA.id, bob.id], [subB.id, bob.id]] as const) {
    await lab.a2a.stop(topicId, memberId, { force: true });
  }
});

test('independent relay receipt never hijacks quiet default settlement or gather outcome', async (test) => {
  type Call = { member: string; input: TurnInput; finish: (text?: string) => void };
  const calls: Call[] = [];
  const lab = await testHost(undefined, [{
    name: 'relay-gather-adapter',
    start(ctx) {
      ctx.implement('adapter', {
        name: 'relay-gather',
        adapter: {
          ...echoAdapter,
          open(ic) {
            return {
              ...echoAdapter.open(ic),
              async append() {},
              send(input) {
                calls.push({
                  member: ic.member.id,
                  input,
                  finish(text = 'NO_REPLY') {
                    if (text) ic.emit({ type: 'text', turn: input.turnId, delta: text });
                    ic.emit({ type: 'turn_end', turn: input.turnId, outcome: 'completed' });
                  },
                });
              },
            };
          },
        },
      });
    },
  }]);
  test.after(() => lab.close());
  const ann = lab.members.save({ name: 'Ann', handle: 'ann', adapter: 'relay-gather' });
  const bob = lab.members.save({ name: 'Bob', handle: 'bob', adapter: 'relay-gather' });
  const cy = lab.members.save({ name: 'Cy', handle: 'cy', adapter: 'echo' });
  const here = lab.topics.create({ title: 'gather-relay-here' });
  const there = lab.topics.create({ title: 'gather-relay-there', routing: { mode: 'fix', target: cy.id } });
  const from = { kind: 'member', id: 'owner' } as const;

  const callTool = async (member: typeof ann, name: string, args: Record<string, unknown>) => {
    const srv = (await runSessionMcp(lab.host.runtime, { topicId: here.id, member })).find((s) => s.name === 'hostlet')!;
    const res = await fetch(srv.url!, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...srv.headers },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    });
    const { result } = await res.json() as { result: { isError?: boolean; content: { text: string }[] } };
    assert.ok(result && !result.isError, JSON.stringify(result));
    return result.content.map((i) => i.text).join('\n');
  };

  // Case A: Ann sends gather task S to Bob; Bob dispatches independent job J (receipt R) then ends with NO_REPLY.
  const headA = lab.messages.publish({ topicId: here.id, from, content: 'gather floor A' });
  await callTool(ann, 'post_message', { replyTo: headA.id, targets: [bob.id], gather: true, content: '请评估 S' });
  await until(() => calls.filter((c) => c.member === bob.id).length === 1, 'bob turn for S');
  await callTool(bob, 'post_to_topic', { topicId: there.id, targets: ['@cy'], content: '@cy 独立任务 J' });
  const receiptA = lab.messages.page(here.id).find((m) => m.parts.some((p) => p.type === 'reference' && p.dir === 'out'))!;
  assert.equal(receiptA.thread, null);
  calls.find((c) => c.member === bob.id)!.finish('NO_REPLY');

  await until(() => calls.filter((c) => c.member === ann.id).length === 1, 'ann woken by gather completion');
  const finalReceiptA = lab.messages.stored(receiptA.id)!;
  assert.deepEqual(finalReceiptA.read, [], 'relay receipt must not absorb default-scope read of S');
  assert.equal(finalReceiptA.turnId, null, 'relay receipt must not become turn reply');
  const bobTurnA = lab.a2a.turns(here.id, { memberId: bob.id })[0]!;
  assert.ok(bobTurnA.trace?.replies?.some((r) => r.kind === 'relay' && r.messageId === receiptA.id), 'relay receipt stays in turn trace');
  assert.equal(calls.filter((c) => c.member === ann.id).length, 1, 'ann is woken only once for gather A');
  const annGatherA = calls.find((c) => c.member === ann.id)!.input.text;
  const annGatherABody = annGatherA.split('[旁观背景')[0]!;
  assert.match(annGatherABody, /- Bob：静默/);
  assert.doesNotMatch(annGatherABody, new RegExp(receiptA.id), 'gather summary must not cite independent relay receipt R');
  calls.find((c) => c.member === ann.id)!.finish('NO_REPLY');

  // Case B: Bob explicitly claims S2 with post_message(replyTo=S2), then dispatches independent job J2 (receipt R2), then NO_REPLY.
  const headB = lab.messages.publish({ topicId: here.id, from, content: 'gather floor B' });
  const sentB = await callTool(ann, 'post_message', { replyTo: headB.id, targets: [bob.id], gather: true, content: '请评估 S2' });
  const s2Id = sentB.match(/消息 (msg_[a-z0-9]+)/)![1]!;
  await until(() => calls.filter((c) => c.member === bob.id).length === 2, 'bob turn for S2');
  const explicitRes = await callTool(bob, 'post_message', { replyTo: s2Id, targets: [], content: 'S2 明确答复' });
  const explicitId = explicitRes.match(/消息 (msg_[a-z0-9]+)/)![1]!;
  await callTool(bob, 'post_to_topic', { topicId: there.id, targets: ['@cy'], content: '@cy 独立任务 J2' });
  const receiptB = lab.messages.page(here.id).filter((m) => m.parts.some((p) => p.type === 'reference' && p.dir === 'out')).at(-1)!;
  calls.filter((c) => c.member === bob.id)[1]!.finish('NO_REPLY');

  await until(() => calls.filter((c) => c.member === ann.id).length === 2, 'ann woken by gather B completion');
  const finalReceiptB = lab.messages.stored(receiptB.id)!;
  assert.deepEqual(finalReceiptB.read, []);
  assert.equal(finalReceiptB.turnId, null);
  assert.equal(lab.a2a.turns(here.id, { memberId: bob.id })[0]!.replyId, explicitId);
  const annGatherB = calls.filter((c) => c.member === ann.id)[1]!.input.text;
  assert.match(annGatherB, new RegExp(`- Bob：已回复 · ${explicitId}`));
  calls.filter((c) => c.member === ann.id)[1]!.finish('NO_REPLY');
  await until(() => lab.a2a.live(here.id).length === 0 && lab.a2a.live(there.id).length === 0, 'all turns settled');

  // Case C (early cross-topic return): destination returns X onto new receipt floor R before Bob finishes S;
  // Bob only answers X with post_message(replyTo=X) -> P and ends with NO_REPLY. P must keep read=[X] only,
  // S must settle silently at its default position, and gather must report Bob: 静默 (not 已回复 · P).
  const headC = lab.messages.publish({ topicId: here.id, from, content: 'gather floor C' });
  const sentC = await callTool(ann, 'post_message', { replyTo: headC.id, targets: [bob.id], gather: true, content: '请评估 S3' });
  const s3Id = sentC.match(/消息 (msg_[a-z0-9]+)/)![1]!;
  await until(() => calls.filter((c) => c.member === bob.id).length === 3, 'bob turn for S3');
  await callTool(bob, 'post_to_topic', { topicId: there.id, targets: ['@cy'], content: '@cy 独立任务 J3' });
  const receiptC = lab.messages.page(here.id).filter((m) => m.parts.some((p) => p.type === 'reference' && p.dir === 'out')).at(-1)!;
  await until(() => lab.a2a.live(there.id).length === 0, 'cy finished J3');
  // Cy returns result X onto receiptC while Bob's turn for S3 is still running (appended outside default scope).
  const returnedX = lab.a2a.send({
    topicId: here.id, from: { kind: 'member', id: cy.id }, fromTopic: there.id, replyTo: receiptC.id,
    targets: [bob.id], content: '@bob J3 结果 X',
  }).message;
  await until(() => lab.a2a.live(here.id).find((t) => t.memberId === bob.id)?.delivered.includes(returnedX.id) === true, 'X appended to bob');
  const answerXRes = await callTool(bob, 'post_message', { replyTo: returnedX.id, targets: [], content: '收到 J3 结果 X' });
  const answerXId = answerXRes.match(/消息 (msg_[a-z0-9]+)/)![1]!;
  calls.filter((c) => c.member === bob.id)[2]!.finish('NO_REPLY');

  await until(() => calls.filter((c) => c.member === ann.id).length === 3, 'ann woken by gather C completion');
  const finalAnswerX = lab.messages.stored(answerXId)!;
  assert.deepEqual(finalAnswerX.read, [returnedX.id], 'off-floor post P must not absorb default-scope read of S3');
  assert.equal(finalAnswerX.turnId, null);
  const bobTurnC = lab.a2a.turns(here.id, { memberId: bob.id })[0]!;
  assert.ok(bobTurnC.trace?.read.includes(s3Id), 'S3 settled silently');
  const annGatherCBody = calls.filter((c) => c.member === ann.id)[2]!.input.text.split('[旁观背景')[0]!;
  assert.match(annGatherCBody, /- Bob：静默/);
  assert.doesNotMatch(annGatherCBody, new RegExp(answerXId));
  calls.filter((c) => c.member === ann.id)[2]!.finish('NO_REPLY');
  // Case D (same-floor dual gather): A sends gather S and C sends gather X in the SAME floor O.
  // Bob answers ONLY X via post_message(replyTo=X) -> P then ends with NO_REPLY.
  // P must keep read=[X] only, S must settle silently (A sees Bob: 静默), and C sees Bob: 已回复 · P.
  const cyRec = lab.members.save({ name: 'CyRec', handle: 'cyrec', adapter: 'relay-gather' });
  const headD = lab.messages.publish({ topicId: here.id, from, content: 'gather floor D' });
  const sentDS = await callTool(ann, 'post_message', { replyTo: headD.id, targets: [bob.id], gather: true, content: '同楼汇聚 S' });
  const dsId = sentDS.match(/消息 (msg_[a-z0-9]+)/)![1]!;
  await until(() => calls.filter((c) => c.member === bob.id).length === 4, 'bob turn for same-floor dual gather');
  const sentDX = await callTool(cyRec, 'post_message', { replyTo: headD.id, targets: [bob.id], gather: true, content: '同楼汇聚 X' });
  const dxId = sentDX.match(/消息 (msg_[a-z0-9]+)/)![1]!;
  await until(() => lab.a2a.live(here.id).find((t) => t.memberId === bob.id)?.delivered.includes(dxId) === true, 'dx appended to bob');
  const answerDXRes = await callTool(bob, 'post_message', { replyTo: dxId, targets: [], content: '仅答同楼 X' });
  const answerDXId = answerDXRes.match(/消息 (msg_[a-z0-9]+)/)![1]!;
  calls.filter((c) => c.member === bob.id)[3]!.finish('NO_REPLY');

  await until(() => calls.filter((c) => c.member === ann.id).length === 4 && calls.filter((c) => c.member === cyRec.id).length === 1, 'both gather authors woken');
  const finalAnswerDX = lab.messages.stored(answerDXId)!;
  assert.deepEqual(finalAnswerDX.read, [dxId], 'same-floor targeted post P for X must not absorb S into P.read');
  const bobTurnD = lab.a2a.turns(here.id, { memberId: bob.id })[0]!;
  assert.ok(bobTurnD.trace?.read.includes(dsId) && bobTurnD.trace?.read.includes(dxId));
  const annGatherDBody = calls.filter((c) => c.member === ann.id)[3]!.input.text.split('[旁观背景')[0]!;
  const cyGatherDBody = calls.filter((c) => c.member === cyRec.id)[0]!.input.text.split('[旁观背景')[0]!;
  assert.match(annGatherDBody, /- Bob：静默/);
  assert.doesNotMatch(annGatherDBody, new RegExp(answerDXId));
  assert.match(cyGatherDBody, new RegExp(`- Bob：已回复 · ${answerDXId}`));
  calls.filter((c) => c.member === ann.id)[3]!.finish('NO_REPLY');
  calls.filter((c) => c.member === cyRec.id)[0]!.finish('NO_REPLY');
  await until(() => lab.a2a.live(here.id).length === 0 && lab.a2a.live(there.id).length === 0, 'all turns settled after D');

  // Case E (deleted last independent post): Bob replies twice to S (P1, P2), owner deletes P2, Bob ends with NO_REPLY.
  // Settlement must stay at the original turn reply instead of falling back to older P1.
  const headE = lab.messages.publish({ topicId: here.id, from, content: 'delete-last floor E' });
  const msgES = lab.a2a.send({ topicId: here.id, from, replyTo: headE.id, targets: [bob.id], content: '两次回复后删末条' }).message;
  await until(() => calls.filter((c) => c.member === bob.id).length === 5, 'bob turn for E');
  const origReplyE = lab.a2a.live(here.id).find((t) => t.memberId === bob.id)!.messageId;
  const p1Id = (await callTool(bob, 'post_message', { replyTo: msgES.id, targets: [], content: '第一条独立回复 P1' })).match(/消息 (msg_[a-z0-9]+)/)![1]!;
  const p2Id = (await callTool(bob, 'post_message', { replyTo: msgES.id, targets: [], content: '第二条独立回复 P2' })).match(/消息 (msg_[a-z0-9]+)/)![1]!;
  lab.messages.remove(p2Id, 'owner');
  calls.filter((c) => c.member === bob.id)[4]!.finish('NO_REPLY');
  await until(() => lab.a2a.live(here.id).length === 0, 'E settled');
  const bobTurnE = lab.a2a.turns(here.id, { memberId: bob.id })[0]!;
  assert.equal(bobTurnE.replyId, origReplyE, 'deleted last post settles in place rather than falling back to P1');
  assert.equal(lab.messages.stored(p1Id)!.turnId, null);
});

test('canceled turn drains accepted manual retry without falling back to ordinary unread', async (test) => {
  type Call = { input: TurnInput; finish: (outcome?: 'completed' | 'failed' | 'canceled', text?: string) => void };
  const calls: Call[] = [];
  const lab = await hostAfterStartupScan(test, {
    name: 'cancel-retry-adapter',
    start(ctx) {
      ctx.implement('adapter', {
        name: 'cancel-retry',
        adapter: {
          ...echoAdapter,
          append: false,
          open(ic) {
            return {
              ...echoAdapter.open(ic),
              send(input) {
                calls.push({
                  input,
                  finish(outcome = 'completed', text = 'ok') {
                    if (outcome === 'completed' && text) ic.emit({ type: 'text', turn: input.turnId, delta: text });
                    ic.emit({ type: 'turn_end', turn: input.turnId, outcome, ...(outcome !== 'completed' ? { error: outcome } : {}) });
                  },
                });
              },
            };
          },
        },
      });
    },
  });
  const pat = lab.members.save({ name: 'Pat', handle: 'pat', adapter: 'cancel-retry' });
  const topic = lab.topics.create({ title: 'cancel-retry' });
  const from = { kind: 'member', id: 'owner' } as const;

  // 1. Valid queued manual retry runs immediately when the active turn ends as canceled.
  lab.a2a.send({ topicId: topic.id, from, targets: [pat.id], content: 'failed job A' });
  await until(() => calls.length === 1, 'turn 1 for A');
  calls[0]!.finish('failed');
  await until(() => lab.a2a.live(topic.id).length === 0, 'A failed');
  const failedTurn = lab.a2a.turns(topic.id)[0]!;

  lab.a2a.send({ topicId: topic.id, from, targets: [pat.id], content: 'active job B' });
  await until(() => calls.length === 2, 'turn 2 for B');
  const queued = lab.a2a.retry(topic.id, failedTurn.replyId, failedTurn.id);
  assert.ok('queued' in queued, 'retry queued while B is busy');
  calls[1]!.finish('canceled');

  assert.equal(lab.a2a.live(topic.id)[0]?.messageId, failedTurn.replyId, 'canceling B reserves the queued retry in place');
  await until(() => calls.length === 3, 'queued manual retry reaches the adapter');
  calls[2]!.finish('completed', 'A retried ok');
  await until(() => lab.a2a.live(topic.id).length === 0, 'A retry settled');

  // 2. If a queued retry became invalid before B cancels, discarding it must NOT fall back to waking ordinary unread.
  lab.a2a.send({ topicId: topic.id, from, targets: [pat.id], content: 'failed job A2' });
  await until(() => calls.length === 4, 'turn 4 for A2');
  calls[3]!.finish('failed');
  await until(() => lab.a2a.live(topic.id).length === 0, 'A2 failed');
  const failedTurn2 = lab.a2a.turns(topic.id)[0]!;

  lab.a2a.send({ topicId: topic.id, from, targets: [pat.id], content: 'active job B2' });
  await until(() => calls.length === 5, 'turn 5 for B2');
  const staleQueued = lab.a2a.retry(topic.id, failedTurn2.replyId, failedTurn2.id);
  assert.ok('queued' in staleQueued);
  const unreadU = lab.a2a.send({ topicId: topic.id, from, targets: [pat.id], content: 'ordinary unread U' }).message;
  // Make the queued retry invalid by deleting its reply before B2 cancels.
  lab.messages.remove(failedTurn2.replyId, 'owner');
  calls[4]!.finish('canceled');

  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(lab.a2a.live(topic.id).length, 0, 'B2 canceled without opening a turn for U');
  assert.equal(calls.length, 5, 'invalid queued retry must not fall back to waking ordinary unread U');
  assert.ok(lab.a2a.pending({ topicId: topic.id, memberId: pat.id }).some((p) => p.messageId === unreadU.id));

  // Subsequent external message wakes normally and delivers U too.
  const wake = lab.a2a.send({ topicId: topic.id, from, targets: [pat.id], content: 'external wake' }).message;
  await until(() => calls.length === 6, 'external message wakes normally');
  assert.deepEqual(lab.a2a.live(topic.id)[0]!.delivered, [unreadU.id, wake.id]);
  calls[5]!.finish('completed', 'handled');
  await until(() => lab.a2a.live(topic.id).length === 0, 'settled');
});

test('gather completion notice on canceled recipient wakes only the requester without re-waking deferred work', async (test) => {
  type Call = { member: string; input: TurnInput; finish: (outcome?: 'completed' | 'canceled', text?: string) => void };
  const calls: Call[] = [];
  const lab = await hostAfterStartupScan(test, {
    name: 'gather-cancel-adapter',
    start(ctx) {
      ctx.implement('adapter', {
        name: 'gather-cancel',
        adapter: {
          ...echoAdapter,
          open(ic) {
            return {
              ...echoAdapter.open(ic),
              async append() {},
              send(input) {
                calls.push({
                  member: ic.member.id,
                  input,
                  finish(outcome = 'completed', text = 'NO_REPLY') {
                    if (text) ic.emit({ type: 'text', turn: input.turnId, delta: text });
                    ic.emit({ type: 'turn_end', turn: input.turnId, outcome, ...(outcome === 'canceled' ? { error: 'stopped' } : {}) });
                  },
                });
              },
            };
          },
        },
      });
    },
  });
  const ann = lab.members.save({ name: 'Ann', handle: 'ann', adapter: 'gather-cancel' });
  const bob = lab.members.save({ name: 'Bob', handle: 'bob', adapter: 'gather-cancel' });
  const topic = lab.topics.create({ title: 'gather-cancel' });
  const from = { kind: 'member', id: 'owner' } as const;
  const callTool = async (member: typeof ann, name: string, args: Record<string, unknown>) => {
    const srv = (await runSessionMcp(lab.host.runtime, { topicId: topic.id, member })).find((s) => s.name === 'hostlet')!;
    const res = await fetch(srv.url!, {
      method: 'POST', headers: { 'content-type': 'application/json', ...srv.headers },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    });
    const { result } = await res.json() as { result: { isError?: boolean; content: { text: string }[] } };
    assert.ok(result && !result.isError, JSON.stringify(result));
    return result.content.map((i) => i.text).join('\n');
  };

  const head = lab.messages.publish({ topicId: topic.id, from, content: 'gather cancel floor' });
  await callTool(ann, 'post_message', { replyTo: head.id, targets: [bob.id], gather: true, content: 'task S' });
  await until(() => calls.filter((c) => c.member === bob.id).length === 1, 'bob receives S');
  const xMsg = lab.a2a.send({ topicId: topic.id, from, replyTo: head.id, targets: [bob.id], content: 'deferred X' }).message;
  await until(() => lab.a2a.live(topic.id).find((t) => t.memberId === bob.id)?.delivered.includes(xMsg.id) === true, 'X appended');
  await callTool(bob, 'defer_message', { ids: [xMsg.id] });

  calls.find((c) => c.member === bob.id)!.finish('canceled', 'stopped');
  await until(() => calls.filter((c) => c.member === ann.id).length === 1, 'ann woken by gather notice');
  assert.ok(!lab.a2a.live(topic.id).some((turn) => turn.memberId === bob.id), 'only Ann has a new turn');
  assert.equal(calls.filter((c) => c.member === bob.id).length, 1, 'gather notice to ann must not wake canceled bob for deferred X');
  assert.ok(lab.a2a.pending({ topicId: topic.id, memberId: bob.id }).some((p) => p.messageId === xMsg.id));

  // External message to bob still wakes bob normally and delivers X.
  lab.a2a.send({ topicId: topic.id, from, replyTo: head.id, targets: [bob.id], content: 'external wake bob' });
  await until(() => calls.filter((c) => c.member === bob.id).length === 2, 'external message wakes bob');
  calls.filter((c) => c.member === bob.id)[1]!.finish('completed', 'handled X');
  calls.find((c) => c.member === ann.id)!.finish('completed', 'NO_REPLY');
  await until(() => lab.a2a.live(topic.id).length === 0, 'all settled');
});

test('targeted gather wakes serialize with ordinary wakes so busy author receives each notice exactly once', async (test) => {
  type Call = { member: string; input: TurnInput; finish: (text?: string) => void };
  const calls: Call[] = [];
  const annAppends: string[] = [];
  let annActiveAppends = 0;
  let annMaxActive = 0;
  const lab = await testHost(undefined, [{
    name: 'gather-overlap-adapter',
    start(ctx) {
      ctx.implement('adapter', {
        name: 'gather-overlap',
        adapter: {
          ...echoAdapter,
          open(ic) {
            return {
              ...echoAdapter.open(ic),
              async append(input) {
                if (ic.member.handle === 'ann') {
                  annAppends.push(input.text);
                  annActiveAppends++;
                  annMaxActive = Math.max(annMaxActive, annActiveAppends);
                  await new Promise((r) => setTimeout(r, 60));
                  annActiveAppends--;
                }
              },
              send(input) {
                calls.push({
                  member: ic.member.id,
                  input,
                  finish(text = 'NO_REPLY') {
                    if (text) ic.emit({ type: 'text', turn: input.turnId, delta: text });
                    ic.emit({ type: 'turn_end', turn: input.turnId, outcome: 'completed' });
                  },
                });
              },
            };
          },
        },
      });
    },
  }]);
  test.after(() => lab.close());
  const ann = lab.members.save({ name: 'Ann', handle: 'ann', adapter: 'gather-overlap' });
  const bob = lab.members.save({ name: 'Bob', handle: 'bob', adapter: 'gather-overlap' });
  const topic = lab.topics.create({ title: 'gather-overlap' });
  const from = { kind: 'member', id: 'owner' } as const;
  const callTool = async (member: typeof ann, name: string, args: Record<string, unknown>) => {
    const srv = (await runSessionMcp(lab.host.runtime, { topicId: topic.id, member })).find((s) => s.name === 'hostlet')!;
    const res = await fetch(srv.url!, {
      method: 'POST', headers: { 'content-type': 'application/json', ...srv.headers },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    });
    const { result } = await res.json() as { result: { isError?: boolean; content: { text: string }[] } };
    assert.ok(result && !result.isError, JSON.stringify(result));
    return result.content.map((i) => i.text).join('\n');
  };

  const head = lab.messages.publish({ topicId: topic.id, from, content: 'overlap floor' });
  lab.a2a.send({ topicId: topic.id, from, replyTo: head.id, targets: [ann.id], content: 'start ann' });
  await until(() => calls.some((c) => c.member === ann.id), 'ann active');

  await callTool(ann, 'post_message', { replyTo: head.id, targets: [bob.id], gather: true, content: 'gather 1' });
  await until(() => calls.some((c) => c.member === bob.id), 'bob active');
  const g2Res = await callTool(ann, 'post_message', { replyTo: head.id, targets: [bob.id], gather: true, content: 'gather 2' });
  const g2Id = g2Res.match(/消息 (msg_[a-z0-9]+)/)![1]!;
  await until(() => lab.a2a.live(topic.id).find((t) => t.memberId === bob.id)?.delivered.includes(g2Id) === true, 'g2 appended to bob');

  // Overlap an ordinary follow-up U to Ann with two gather notices finishing together.
  const uMsg = lab.a2a.send({ topicId: topic.id, from, replyTo: head.id, targets: [ann.id], content: 'ordinary U' }).message;
  await until(() => annActiveAppends === 1, 'ordinary append in flight');
  calls.find((c) => c.member === bob.id)!.finish('NO_REPLY');

  await until(() => lab.messages.page(topic.id).filter((m) => m.from.id === 'a2a').length === 2, 'two gather notices published');
  const noticeIds = lab.messages.page(topic.id).filter((m) => m.from.id === 'a2a').map((m) => m.id);
  const expected = [uMsg.id, ...noticeIds];
  await until(() => expected.every((id) => lab.a2a.live(topic.id).find((t) => t.memberId === ann.id)?.delivered.includes(id)), 'all delivered to ann');
  await new Promise((r) => setTimeout(r, 120));

  assert.equal(annMaxActive, 1, 'appends to busy author must stay serialized');
  for (const id of expected) {
    assert.equal(annAppends.filter((text) => text.includes(`replyTo=${id}`)).length, 1, `${id} must be appended exactly once`);
  }
  calls.find((c) => c.member === ann.id)!.finish('NO_REPLY');
  await until(() => lab.a2a.live(topic.id).length === 0, 'all settled');
});

test('main-line partial replay keeps original floor anchor and defer hint when only non-trigger default item remains', async (test) => {
  type Call = { input: TurnInput; finish: (outcome?: 'completed' | 'failed', text?: string) => void };
  const calls: Call[] = [];
  const lab = await testHost(undefined, [{
    name: 'main-replay-adapter',
    start(ctx) {
      ctx.implement('adapter', {
        name: 'main-replay',
        adapter: {
          ...echoAdapter,
          open(ic) {
            return {
              ...echoAdapter.open(ic),
              async append() {},
              send(input) {
                calls.push({
                  input,
                  finish(outcome = 'completed', text = 'NO_REPLY') {
                    if (text) ic.emit({ type: 'text', turn: input.turnId, delta: text });
                    ic.emit({ type: 'turn_end', turn: input.turnId, outcome, ...(outcome === 'failed' ? { error: 'probe' } : {}) });
                  },
                });
              },
            };
          },
        },
      });
    },
  }]);
  test.after(() => lab.close());
  const pat = lab.members.save({ name: 'Pat', handle: 'pat', adapter: 'main-replay' });
  const topic = lab.topics.create({ title: 'main-replay' });
  const from = { kind: 'member', id: 'owner' } as const;
  const callTool = async (name: string, args: Record<string, unknown>) => {
    const srv = (await runSessionMcp(lab.host.runtime, { topicId: topic.id, member: pat })).find((s) => s.name === 'hostlet')!;
    const res = await fetch(srv.url!, {
      method: 'POST', headers: { 'content-type': 'application/json', ...srv.headers },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    });
    const { result } = await res.json() as { result: { isError?: boolean; content: { text: string }[] } };
    assert.ok(result && !result.isError, JSON.stringify(result));
    return result.content.map((i) => i.text).join('\n');
  };

  const m1 = lab.a2a.send({ topicId: topic.id, from, targets: [pat.id], content: 'm1 original trigger' }).message;
  await until(() => calls.length === 1, 'turn 1');
  const m2 = lab.a2a.send({ topicId: topic.id, from, targets: [pat.id], content: 'm2 unrelated main-line' }).message;
  await until(() => lab.a2a.live(topic.id)[0]?.delivered.includes(m2.id) === true, 'm2 appended');
  await callTool('post_message', { replyTo: m1.id, targets: [], content: 'm1 answered' });
  calls[0]!.finish('failed', 'failed');
  await until(() => lab.a2a.live(topic.id).length === 0, 'failed settled');
  const failed = lab.a2a.turns(topic.id)[0]!;

  // Run an intervening turn so retry switches to mode=replay.
  lab.a2a.send({ topicId: topic.id, from, targets: [pat.id], content: 'intervening' });
  await until(() => calls.length === 2, 'intervening turn');
  calls[1]!.finish('completed', 'done');
  await until(() => lab.a2a.live(topic.id).length === 0, 'intervening settled');

  const retried = lab.a2a.retry(topic.id, failed.replyId, failed.id);
  assert.equal(retried.mode, 'replay');
  await until(() => calls.length === 3, 'replay turn started');
  const live = lab.a2a.live(topic.id)[0]!;
  assert.equal(live.replyTo, m1.id);
  assert.deepEqual(live.delivered, [m2.id]);
  assert.deepEqual(live.read, [m2.id]);
  const replayInput = calls[2]!.input.text;
  assert.ok(replayInput.includes(m1.id), 'replay input keeps original default floor anchor m1');
  assert.match(replayInput, /默认一并结清/);
  assert.match(replayInput, /defer_message/);
  const deferOut = await callTool('defer_message', { ids: [m2.id] });
  assert.ok(deferOut.includes(m2.id));
  calls[2]!.finish('completed', 'NO_REPLY');
  await until(() => calls.length === 4, 'deferred m2 wakes on its own turn');
  calls[3]!.finish('completed', 'm2 handled');
  await until(() => lab.a2a.live(topic.id).length === 0, 'all settled');
});

test('agent replies answering the owner auto-address the owner while preserving explicit mentions, delegation, targets:[], and card isolation', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  const { a, b, topic, idle } = setup(t);
  const owner = { kind: 'member' as const, id: 'owner' };
  const mentionsBadge = () => Number(t.topics.status.snapshot().operations
    .find((op) => op.path.at(-1) === topic.id)?.values.mentions ?? 0);

  // 1. Direct reply to owner without @me: auto-addressed to owner with mentioned=false (no @me badge).
  const asked = t.say(topic.id, `${mention('ann')} 帮我查一下\n!say 查完了，没有问题`).message;
  await until(idle, 'ann to answer owner');
  const reply = t.messages.page(topic.id).find((m) => m.replyTo === asked.id)!;
  assert.deepEqual(reply.to, ['owner']);
  const [entry] = t.inbox('owner');
  assert.equal(entry?.messageId, reply.id);
  assert.equal(entry?.mentioned, false);
  assert.equal(mentionsBadge(), 0, 'plain reply to owner does not light up the @me mention badge');

  // 2. Explicit @me lights up mentions badge; delegation to another peer does not auto-add owner.
  const delegated = t.say(topic.id, `${mention('ann')} 转交给 Bob\n!say (at)bob 请接手`).message;
  await until(idle, 'ann to delegate and bob to reply');
  const delegateMsg = t.messages.page(topic.id).find((m) => m.replyTo === delegated.id)!;
  assert.deepEqual(delegateMsg.to, [b.id], 'handing over to another member does not auto-add owner');
  const bobReply = t.messages.page(topic.id).find((m) => m.from.id === b.id && m.replyTo === delegateMsg.id)!;
  assert.deepEqual(bobReply.to, [], 'a peer not addressed on the owner floor head does not auto-add owner');

  // 3. Separate post_message(replyTo) answering owner: omitted targets auto-adds owner, explicit targets:[] stays empty,
  // and a pending card without explicit targets never becomes an owner pending card automatically.
  const directPost = t.a2a.send({ topicId: topic.id, from: { kind: 'member', id: a.id }, replyTo: asked.id, content: '单独补充一句' });
  assert.deepEqual(directPost.targets, ['owner']);
  const fyiPost = t.a2a.send({ topicId: topic.id, from: { kind: 'member', id: a.id }, replyTo: asked.id, content: '仅留档', targets: [] });
  assert.deepEqual(fyiPost.targets, []);
  const nonOwnerCard = t.a2a.send({
    topicId: topic.id,
    from: { kind: 'member', id: a.id },
    replyTo: asked.id,
    content: '一张不给机主的待答卡',
    parts: [{ type: 'card', kind: 'choice', title: '不给机主', state: 'pending', rev: 0, options: [{ id: '1', label: 'A' }] }],
  });
  assert.deepEqual(nonOwnerCard.targets, [], 'a pending card without explicit targets is never auto-addressed to owner');
  assert.equal(t.host.runtime.get('cards').pending({ topicId: topic.id }).some((m) => m.id === nonOwnerCard.message.id && m.to.includes('owner')), false);

  // 4. Explicit @me still sets mentioned=true and increments mentions badge.
  t.say(topic.id, `${mention('ann')}\n!say @me 请你拍板`);
  await until(idle, 'ann to mention owner');
  assert.equal(mentionsBadge(), 1);
  assert.ok(t.inbox('owner').some((item) => item.mentioned === true));
  assert.equal(t.a2a.send({ topicId: topic.id, from: owner, content: '看完了', replyTo: reply.id, targets: [] }).message.replyTo, reply.id);
});

test('channel.read marks single or batched messageIds atomically and rejects invalid batches with 404', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  const { a, topic } = setup(t);
  const other = t.topics.create({ title: 'Other' });
  const m1 = t.a2a.send({ topicId: topic.id, from: { kind: 'member', id: a.id }, content: '第一条', targets: ['owner'] }).message;
  const m2 = t.a2a.send({ topicId: topic.id, from: { kind: 'member', id: a.id }, content: '第二条', targets: ['owner'] }).message;
  const hidden = t.messages.publish({ topicId: topic.id, from: { kind: 'member', id: a.id }, content: '私密', to: [a.id], visibility: [a.id] });
  const foreign = t.a2a.send({ topicId: other.id, from: { kind: 'member', id: a.id }, content: '外题', targets: ['owner'] }).message;
  const read = (body: unknown) => fetch(`${t.host.url}/api/topics/${topic.id}/read`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const pending = () => t.inbox('owner').filter((item) => item.topicId === topic.id).map((item) => item.messageId);

  const beforeCursor = t.a2a.unreadCount(topic.id, 'owner');
  assert.equal((await read({ messageId: [] })).status, 200);
  assert.deepEqual(pending(), [m1.id, m2.id]);
  assert.equal(t.a2a.unreadCount(topic.id, 'owner'), beforeCursor, 'empty batch leaves cursor untouched');

  assert.equal((await read({ messageId: [m1.id, foreign.id] })).status, 404);
  assert.equal((await read({ messageId: [m1.id, hidden.id] })).status, 404);
  assert.equal((await read({ messageId: [m1.id, 'msg_missing'] })).status, 404);
  assert.deepEqual(pending(), [m1.id, m2.id], 'invalid batch marks nothing read');

  assert.equal((await read({ messageId: [m1.id, m2.id, m1.id] })).status, 200);
  assert.deepEqual(pending(), [], 'valid batch marks all listed messages read at once');
  assert.equal(t.a2a.unreadCount(topic.id, 'owner'), beforeCursor, 'batch read leaves channel cursor untouched');
});

test('every view of who is at work shows the viewer only the turns they can see', async (ctx) => {
  const calls: { input: TurnInput; emit: (event: any) => void }[] = [];
  const t = await testHost(undefined, [{ name: 'held-agents', start(c) {
    c.implement('adapter', { name: 'held', adapter: { ...echoAdapter, open(i) {
      return { ...echoAdapter.open(i), send(input: TurnInput) { calls.push({ input, emit: i.emit }); } };
    } } });
  } }]);
  ctx.after(() => t.close());
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'held' });
  const bob = t.members.save({ name: 'Bob', handle: 'bob', adapter: 'held' });
  const topic = t.topics.create({ title: 'Scoped work' });
  const running = () => (t.topics.status.snapshot().operations.find((op) => op.path.at(-1) === topic.id)?.values.running ?? []) as string[];
  const state = async (viewer?: string) => (await (await fetch(`${t.host.url}/api/topics/${topic.id}/state`)).json()).live as unknown[];
  t.a2a.send({ topicId: topic.id, from: { kind: 'member', id: 'owner' }, targets: [ann.id], visibility: [ann.id, bob.id], content: 'scoped work' });
  await until(() => calls.length === 1, 'ann starts the scoped turn');
  assert.equal(t.a2a.live(topic.id).length, 1);
  assert.deepEqual(t.a2a.live(topic.id, { viewer: 'owner' }), []);
  assert.equal(t.a2a.live(topic.id, { viewer: bob.id }).length, 1);
  assert.deepEqual(await state(), [], 'the console chat and composer');
  const [forOwner] = t.participants(topic.id).filter((p) => p.memberId === ann.id);
  assert.deepEqual([forOwner?.state, forOwner?.turnCount, forOwner?.lastTurn, forOwner?.unreadCount], ['idle', 0, null, 0],
    'the execution panel shows the owner no running turn, count or last turn of hers');
  const [forBob] = t.participants(topic.id, bob.id).filter((p) => p.memberId === ann.id);
  assert.deepEqual([forBob?.state, forBob?.turnCount, forBob?.lastTurn?.status], ['running', 1, 'running']);
  assert.deepEqual(running(), [], 'the side column');
  calls[0]!.emit({ type: 'text', turn: calls[0]!.input.turnId, delta: 'done' });
  calls[0]!.emit({ type: 'turn_end', turn: calls[0]!.input.turnId, outcome: 'completed' });
  await until(() => !t.a2a.live(topic.id).length, 'the scoped turn ends');
  t.say(topic.id, `${mention('ann')} public work`);
  await until(() => calls.length === 2, 'ann starts a public turn');
  assert.equal((await state()).length, 1);
  const [now] = t.participants(topic.id).filter((p) => p.memberId === ann.id);
  assert.deepEqual([now?.state, now?.turnCount], ['running', 1], 'only the turn the owner can see is counted');
  assert.deepEqual(running(), [ann.id]);
  calls[1]!.emit({ type: 'turn_end', turn: calls[1]!.input.turnId, outcome: 'completed' });
});

test('answersOwner floor-head inheritance excludes non-conversational operational notices and peer quorum cards while keeping peer replies, owner-answered cards, mixed batches, and direct replyTo', async (ctx) => {
  let notify!: (input: { topicId: string; replyTo?: string; targets: string[]; content: string; parts?: Message['parts'] }) => { message: Message };
  const opsPlugin: Plugin = {
    name: 'ops-probe',
    start(c) {
      const reg = c.get('members').register(c, { name: 'OpsProbe', handle: 'opsprobe' });
      notify = (input) => reg.send(input);
    },
  };
  const t = await testHost(undefined, [opsPlugin]);
  ctx.after(() => t.close());
  const { a, b, topic, idle } = setup(t);
  const ownerInboxIds = () => t.inbox('owner').filter((item) => item.topicId === topic.id).map((item) => item.messageId);
  const clearOwnerInbox = () => { for (const id of ownerInboxIds()) t.a2a.markRead(topic.id, 'owner', id); };

  // Owner opens the floor addressing Ann.
  const head = t.say(topic.id, `${mention('ann')} 帮我盯一下任务\n!say 收到，开始跟进`).message;
  await until(idle, 'ann initial reply');
  assert.equal(ownerInboxIds().length, 1, 'initial direct reply answers owner');
  clearOwnerInbox();

  // 1. Operational plugin notice (non-conversational, cannot be @-mentioned) wakes Ann in owner's floor -> NO auto to: ['owner'].
  const bgNotice = notify({ topicId: topic.id, replyTo: head.id, targets: [a.id], content: '后台作业切片 1 完成\n!say 切片 1 已入库，继续跑切片 2' }).message;
  await until(idle, 'ann handles operational notice');
  const bgReply = t.messages.page(topic.id).find((m) => m.from.id === a.id && m.replyTo === bgNotice.id)!;
  assert.equal(bgReply.thread, head.id);
  assert.deepEqual(bgReply.to, [], 'reply to operational plugin notice in owner floor must not auto-address owner');
  assert.deepEqual(ownerInboxIds(), []);

  // 2. Peer-signed quorum card (non-conversational sender, answer.by is peer, not owner) -> NO auto to: ['owner'].
  const quorumCard = notify({
    topicId: topic.id, replyTo: head.id, targets: [a.id], content: '同伴复核卡已签核\n!say 收到同伴签名，准备排队门禁',
    parts: [{
      type: 'card', kind: 'approval', title: '复核提交', state: 'answered', rev: 1, by: a.id,
      answer: { by: b.id, at: Date.now(), approved: true, via: 'quorum' },
    }],
  }).message;
  await until(idle, 'ann handles quorum card');
  const quorumReply = t.messages.page(topic.id).find((m) => m.from.id === a.id && m.replyTo === quorumCard.id)!;
  assert.deepEqual(quorumReply.to, [], 'quorum card settled by peer does not auto-address owner');
  assert.deepEqual(ownerInboxIds(), []);

  // 3. Separate post_message(replyTo) targeting operational notice stays quiet; targeting owner's head hits branch 1.
  const postToBg = t.a2a.send({ topicId: topic.id, from: { kind: 'member', id: a.id }, replyTo: bgNotice.id, content: '补充一条后台说明' });
  assert.deepEqual(postToBg.targets, [], 'post_message replying to operational notice does not auto-address owner');
  const postToOwner = t.a2a.send({ topicId: topic.id, from: { kind: 'member', id: a.id }, replyTo: head.id, content: '全部跑完，汇报结论' });
  assert.deepEqual(postToOwner.targets, ['owner'], 'post_message directly replying to owner message still auto-addresses owner');
  clearOwnerInbox();

  // 4. Owner-answered approval card (non-conversational sender, card.state === answered && answer.by === owner) -> auto to: ['owner'].
  const ownerCard = notify({
    topicId: topic.id, replyTo: head.id, targets: [a.id], content: '审批卡已批准\n!say 已按你的批准执行完毕',
    parts: [{
      type: 'card', kind: 'approval', title: '执行操作', state: 'answered', rev: 1, by: a.id,
      answer: { by: 'owner', at: Date.now(), approved: true },
    }],
  }).message;
  await until(idle, 'ann handles owner-answered approval card');
  const ownerCardReply = t.messages.page(topic.id).find((m) => m.from.id === a.id && m.replyTo === ownerCard.id)!;
  assert.deepEqual(ownerCardReply.to, ['owner'], 'card answered by owner inside owner floor keeps auto-addressing owner');
  clearOwnerInbox();

  // 5. Conversational peer reply in owner's floor -> Ann summarizing without @bob auto-addresses owner.
  const peerMsg = t.a2a.send({
    topicId: topic.id, from: { kind: 'member', id: b.id }, replyTo: head.id, targets: [a.id],
    content: '子任务核查通过\n!say 汇总结论：子任务全部通过',
  }).message;
  await until(idle, 'ann summarizes peer reply');
  const summaryReply = t.messages.page(topic.id).find((m) => m.from.id === a.id && m.replyTo === peerMsg.id)!;
  assert.deepEqual(summaryReply.to, ['owner'], 'omitting peer mention on a conversational reply inside owner floor reports back to owner');
  clearOwnerInbox();

  // 6. Mixed batch (operational notice + conversational peer reply delivered together) -> still auto-addresses owner.
  t.a2a.hold(true);
  const mixedBg = notify({ topicId: topic.id, replyTo: head.id, targets: [a.id], content: '后台顺带完成' }).message;
  t.a2a.send({ topicId: topic.id, from: { kind: 'member', id: b.id }, replyTo: head.id, targets: [a.id], content: '同伴补充完毕\n!say 合并汇报完成' });
  t.a2a.hold(false);
  await until(idle, 'ann handles mixed batch');
  const mixedReply = t.messages.page(topic.id).find((m) => m.from.id === a.id && m.replyTo === mixedBg.id)!;
  assert.deepEqual(mixedReply.to, ['owner'], 'mixed batch containing a conversational trigger still auto-addresses owner');
  clearOwnerInbox();

  // 7. Member's own expired/unanswered card waking itself (not answered by owner) -> NO auto to: ['owner'].
  const selfCard = t.messages.publish({
    topicId: topic.id, from: { kind: 'member', id: a.id }, replyTo: head.id,
    content: '一张选项卡',
    parts: [{ type: 'card', kind: 'choice', title: '选一个', state: 'pending', rev: 0, by: a.id, options: [{ id: '1', label: 'A' }] }],
  });
  t.messages.revise(selfCard.id, {
    content: '已过期的选项卡\n!say 卡片已过期，先静默收口',
    parts: [{ type: 'card', kind: 'choice', title: '选一个', state: 'closed', closeReason: 'expired', rev: 1, by: a.id, options: [{ id: '1', label: 'A' }] }],
    tell: [a.id],
  });
  await until(idle, 'ann settles self-expired card');
  const expiredReply = t.messages.page(topic.id).find((m) => m.from.id === a.id && m.read.includes(selfCard.id))!;
  assert.deepEqual(expiredReply.to, [], 'self-authored closed/expired card without owner answer must not auto-address owner');
});

test('a2a.handoffRecipient unifies unnamed handoff routing with sole-member fallback only when no global default is configured', async (ctx) => {
  let scopedId = '';
  let setScopedTopics!: (topics: string[] | null) => void;
  const scopedPlugin: Plugin = {
    name: 'scoped-probe',
    start(c) {
      const reg = c.get('members').register(c, { name: 'Scoped', handle: 'scoped', topics: [], receive: async () => {} });
      scopedId = reg.sender.id;
      setScopedTopics = (topics) => reg.update({ topics });
    },
  };
  const t = await testHost(undefined, [scopedPlugin]);
  ctx.after(() => t.close());
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const topic = t.topics.create({ title: 'Single Agent' });

  // Zero-config single agent: falls back to the sole eligible agent (topic-scoped plugin with topics:[] is excluded).
  assert.equal(t.a2a.handoffRecipient(topic.id, { kind: 'agent' }), ann.id);
  assert.equal(t.a2a.handoffRecipient({}, { kind: 'agent' }), ann.id);

  // Adding a second agent with no defaults configured -> ambiguous, returns undefined unless fallback supplied.
  const bob = t.members.save({ name: 'Bob', handle: 'bob', adapter: 'echo' });
  assert.equal(t.a2a.handoffRecipient(topic.id, { kind: 'agent' }), undefined);
  assert.equal(t.a2a.handoffRecipient(topic.id, { fallback: bob.id }), bob.id);

  // Configured global default wins; if global default is excluded by topic roster, do NOT reroute to sole remaining member.
  t.config.set('settings', 'a2a.defaultMember', bob.id);
  assert.equal(t.a2a.handoffRecipient(topic.id, { kind: 'agent' }), bob.id);
  t.topics.update(topic.id, { members: [ann.id] });
  assert.equal(t.a2a.handoffRecipient(topic.id, { kind: 'agent' }), undefined, 'configured default excluded from topic roster must not silently fall back to sole remaining member');

  // A topic fixed to a member hands to that member, or to nobody: it never falls through to the global default.
  t.topics.update(topic.id, { members: [], routing: { mode: 'fix', target: ann.id } });
  assert.equal(t.a2a.handoffRecipient(topic.id, { kind: 'agent' }), ann.id);
  t.members.save({ ...ann, enabled: false });
  assert.equal(t.a2a.handoffRecipient(topic.id, { kind: 'agent' }), undefined, 'a disabled fixed member takes nothing and nobody else is chosen');
  t.topics.update(topic.id, { routing: { mode: 'fix', target: 'topic' } });
  assert.equal(t.a2a.handoffRecipient(topic.id), undefined, 'a topic fixed to its channel names nobody');
  assert.equal(t.a2a.handoffRecipient(topic.id, { fallback: bob.id }), bob.id, 'only the caller\'s own fallback, never the global default');

  // New-topic descriptor skips members restricted to specific topics while existing topic accepts them.
  setScopedTopics([topic.id]);
  t.topics.update(topic.id, { routing: { mode: 'fix', target: scopedId } });
  assert.equal(t.a2a.handoffRecipient(topic.id), scopedId);
  assert.equal(t.a2a.handoffRecipient({ routing: { mode: 'fix', target: scopedId } }), undefined, 'a topic-scoped member cannot take a new topic');
  assert.equal(t.a2a.handoffRecipient(topic.id, { kind: 'agent' }), undefined, 'kind: agent rejects a fixed plugin member');
  t.topics.update(topic.id, { routing: { mode: 'recent' } });
  assert.equal(t.a2a.handoffRecipient(topic.id, { kind: 'agent' }), bob.id, 'recent hands to the global default');
});

test('pure outgoing receipts whitelist step parts and blank text, and non-conversational card sends rely on explicit threadable', async (ctx) => {
  let seenInput = '';
  let sendPlugin!: (input: { topicId: string; content: string; targets?: string[]; parts?: Message['parts']; threadable?: boolean }) => { message: Message };
  const probePlugin: Plugin = {
    name: 'receipt-probe',
    start(c) {
      const reg = c.get('members').register(c, { name: 'ReceiptProbe', handle: 'receiptprobe' });
      sendPlugin = (input) => reg.send(input);
      c.use({
        phase: Phase.TURN_INIT,
        handle(turnCtx) {
          seenInput = turnCtx.messages.map((m) => m.id).join(',');
        },
        get: () => ({ title: 'record delivered messages' }),
      });
    },
  };
  const t = await testHost(undefined, [probePlugin]);
  ctx.after(() => t.close());
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const topic = t.topics.create({ title: 'Receipt whitelist' });
  const outRef: Message['parts'][number] = { type: 'reference', dir: 'out', address: 'chat-top_other/msg_1', title: 'Other' };

  // 1. Outgoing reference + step parts (tool / thinking) + blank text stays a pure outgoing receipt (omitted from background).
  const pureReceipt = t.messages.publish({
    topicId: topic.id, from: { kind: 'member', id: 'owner' }, content: '',
    parts: [
      { type: 'thinking', text: 'relaying' },
      { type: 'tool', id: 't1', name: 'post_to_topic', status: 'done' },
      outRef,
      { type: 'text', text: '   ' },
    ],
  });
  // 2. Outgoing reference combined with a card (or any other non-step payload) is NOT a pure outgoing receipt.
  const cardWithOutRef = t.messages.publish({
    topicId: topic.id, from: { kind: 'member', id: 'owner' }, content: '',
    parts: [
      outRef,
      { type: 'card', kind: 'choice', title: '确认项', rev: 0, state: 'pending', options: [{ id: '1', label: '好' }] },
    ],
  });
  // 3. Non-conversational plugin sending a card part without explicit threadable gets threadable: false (no core hasCard magic).
  const rawPluginCard = sendPlugin({
    topicId: topic.id, content: 'raw', targets: [],
    parts: [{ type: 'card', kind: 'choice', title: '未声明 threadable', rev: 0, state: 'pending', options: [{ id: '1', label: '好' }] }],
  }).message;
  assert.equal(rawPluginCard.threadable, false);

  t.say(topic.id, `${mention('ann')} 查一下背景\n!say 好的`);
  await until(() => !t.a2a.live(topic.id).length && seenInput !== '', 'ann to process trigger with background');
  const ids = seenInput.split(',');
  assert.equal(ids.includes(pureReceipt.id), false, 'outgoing receipt with tool/thinking/blank text stays excluded from background');
  assert.equal(ids.includes(cardWithOutRef.id), true, 'outgoing reference alongside a card stays visible in background');
});
