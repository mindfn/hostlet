import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { PluginMember } from '../src/core/members.ts';
import { FileChanges } from '../src/core/migrations.ts';
import { steps as v3Steps } from '../src/core/migrations/v3.ts';
import { visibleInTurn, visibleTo } from '../src/core/messages.ts';
import type { Ctx } from '../src/runtime/runtime.ts';
import type { Member, Message } from '../src/core/types.ts';
import { mention, runSessionMcp, testHost, until } from './helpers.ts';

const owner = { kind: 'member', id: 'owner' } as const;

/** A plugin that speaks for one friend outside this host, registered for one topic. */
function outside() {
  let ctx!: Ctx;
  const got: Message[] = [];
  const register = (topics: string[], extra: { external?: boolean; ownerAlias?: true } = { external: true }) => ctx.get('members').register(ctx, {
    namespace: 'friend', name: 'Friend', handle: 'friend', topics, receive: ({ message }) => { got.push(message); }, ...extra,
  });
  return { got, register, plugin: { name: 'outside', start(started: Ctx) { ctx = started; } } };
}

async function room() {
  const { got, register, plugin } = outside();
  const t = await testHost(undefined, [plugin]);
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const topic = t.topics.create({ title: 'With a friend', visibility: 'local' });
  const friend = register([topic.id]);
  t.topics.update(topic.id, { routing: { mode: 'fix', target: friend.id } });
  const idle = () => t.a2a.live(topic.id).length === 0 && t.a2a.unread(topic.id).every((u) => u.memberId === 'owner' || u.memberId === friend.id);
  return { t, ann, topic, friend, got, idle, register };
}

test('an external member is declared on registration, never together with ownerAlias, and kept while stopped', async (suite) => {
  const { register, plugin } = outside();
  const t = await testHost(undefined, [plugin]);
  suite.after(() => t.close());
  const topic = t.topics.create({ title: 'Shared' });
  assert.throws(() => register([topic.id], { external: true, ownerAlias: true }), /ownerAlias.*external/);
  const friend = register([topic.id]);
  assert.equal(t.members.get(friend.id)?.external, true);
  const listed = await (await fetch(`${t.host.url}/api/members`)).json() as (Member & { external?: true })[];
  assert.equal(listed.find((one) => one.id === friend.id)?.external, true);
  assert.equal(visibleTo('local', friend.id), false);
  assert.equal(visibleTo('local', 'owner'), true);
  assert.equal(visibleTo('local', null), false, 'local is not public');
  assert.equal(visibleTo(undefined, friend.id), true);
  assert.equal(visibleInTurn('local', 'owner', 'local'), true);
  assert.equal(visibleInTurn('local', 'owner', 'all'), false, 'a public turn does not see a local message');
  assert.equal(visibleInTurn(['owner'], 'owner', 'local'), false, 'a local turn is read by every local member');
});

test('what a message starts as follows who it is for, and the topic keeps local talk local', async (suite) => {
  const { t, ann, topic, friend, got, idle } = await room();
  suite.after(() => t.close());

  // Unaddressed: the topic is fixed to the friend, so it goes out and is public.
  const out = t.say(topic.id, 'hello there');
  assert.deepEqual(out.targets, [friend.id]);
  assert.equal(out.message.visibility, undefined);
  await until(() => got.some((m) => m.id === out.message.id), 'the friend to receive it');

  // Addressed to a local member: local, and the friend neither receives nor reads it.
  const aside = t.say(topic.id, `${mention('ann')} how should I answer?`);
  assert.deepEqual(aside.targets, [ann.id]);
  assert.equal(aside.message.visibility, 'local');
  await until(idle, 'ann to answer the aside');
  const answer = t.messages.forMember('owner').page(topic.id).filter((m) => m.from.id === ann.id).at(-1)!;
  assert.ok(answer, JSON.stringify(t.messages.forMember('owner').page(topic.id).map((m) => [m.from.id, m.content, m.visibility])));
  assert.equal(answer.visibility, 'local', 'the reply keeps what it answers');
  assert.equal(t.messages.forMember(friend.id).get(aside.message.id), undefined);
  assert.equal(got.some((m) => m.id === aside.message.id || m.id === answer.id), false);

  // A reply on a local floor stays local, cannot be made public and cannot take the friend in.
  const follow = t.a2a.send({ topicId: topic.id, from: owner, replyTo: answer.id, content: 'thanks' });
  assert.equal(follow.message.visibility, 'local');
  assert.throws(() => t.a2a.send({ topicId: topic.id, from: owner, replyTo: answer.id, content: 'to everyone', visibility: 'all' }), /仅本机可见/);
  assert.throws(() => t.a2a.send({ topicId: topic.id, from: owner, replyTo: answer.id, content: 'to them', targets: [friend.id] }), /不能发给外部成员/);
  await until(idle, 'ann to read the follow-up');

  // What the friend says is public, whoever the plugin hands it to.
  const incoming = (friend as PluginMember).send({ topicId: topic.id, content: 'any news?', targets: [ann.id] });
  assert.equal(incoming.message.visibility, undefined);
  await until(idle, 'ann to answer the friend');
  await t.close();
});

test('a topic without external members, or one that keeps talk public, starts messages public', async (suite) => {
  const { t, ann, topic, friend } = await room();
  suite.after(() => t.close());
  const plain = t.topics.create({ title: 'Inside only', visibility: 'local' });
  assert.equal(t.say(plain.id, `${mention('ann')} here`).message.visibility, undefined, 'nobody outside: public');

  t.topics.update(topic.id, { visibility: 'all', routing: { mode: 'fix', target: 'topic' } });
  const channel = t.say(topic.id, 'for the room');
  assert.deepEqual(channel.targets, []);
  assert.equal(channel.message.visibility, undefined);
  assert.equal(channel.message.note, null, 'a topic fixed to its channel says nothing about recipients');
  assert.equal(t.say(topic.id, `${mention('ann')} in the open`).message.visibility, undefined);

  // The owner may narrow one message from the console.
  const res = await fetch(`${t.host.url}/api/topics/${topic.id}/messages`, {
    method: 'POST', headers: { 'content-type': 'application/json', origin: t.host.url },
    body: JSON.stringify({ content: `${mention('ann')} between us`, visibility: 'local' }),
  });
  assert.equal(res.status, 200, await res.clone().text());
  const sent = (await res.json() as { message: Message }).message;
  assert.equal(sent.visibility, 'local');
  assert.equal(t.messages.forMember(friend.id).get(sent.id), undefined);
  assert.equal(t.topics.get(topic.id)!.visibility, 'all');
  void ann;
});

test('only what the owner said moves the recent conversation', async (suite) => {
  const { t, ann, topic, friend, idle } = await room();
  suite.after(() => t.close());
  const bob = t.members.save({ name: 'Bob', handle: 'bob', adapter: 'echo' });
  t.topics.update(topic.id, { routing: { mode: 'recent' } });
  t.say(topic.id, `${mention('ann')} first`);
  await until(idle, 'ann to answer');
  (friend as PluginMember).send({ topicId: topic.id, content: 'hi bob', targets: [bob.id] });
  t.a2a.send({ topicId: topic.id, from: { kind: 'system', id: 'fixture' }, content: 'reminder', targets: [bob.id] });
  await until(idle, 'bob to answer the friend and the reminder');
  assert.deepEqual(t.say(topic.id, 'and then?').targets, [ann.id]);
  await until(idle, 'ann to answer again');
});

test('post_to_topic: a new floor names its recipients, a reply goes back to who it answers', async (suite) => {
  const t = await testHost();
  suite.after(() => t.close());
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const bob = t.members.save({ name: 'Bob', handle: 'bob', adapter: 'echo' });
  const here = t.topics.create({ title: 'here' });
  const there = t.topics.create({ title: 'there' });
  const call = async (args: Record<string, unknown>) => {
    const srv = (await runSessionMcp(t.host.runtime, { topicId: here.id, member: ann })).find((s) => s.name === 'hostlet')!;
    const res = await fetch(srv.url!, {
      method: 'POST', headers: { 'content-type': 'application/json', ...srv.headers },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'post_to_topic', arguments: { topicId: there.id, ...args } } }),
    });
    const { result } = await res.json() as { result: { isError?: boolean; content: { text: string }[] } };
    return { isError: !!result.isError, text: result.content.map((i) => i.text).join('\n') };
  };
  const unnamed = await call({ content: 'please take this' });
  assert.equal(unnamed.isError, true);
  assert.match(unnamed.text, /跟机主最近交谈的成员（recent）/);
  assert.match(unnamed.text, /@ann、@bob/);
  assert.equal((await call({ content: '@bob please take this' })).isError, false, 'a leading @ names the recipient too');
  assert.deepEqual(t.messages.page(there.id).at(-1)!.to, [bob.id]);

  const asked = t.a2a.send({ topicId: there.id, from: { kind: 'member', id: bob.id }, content: 'what do you think?', targets: [] }).message;
  const back = await call({ content: 'here is what I think', replyTo: asked.id });
  assert.equal(back.isError, false, back.text);
  const reply = t.messages.page(there.id).at(-1)!;
  assert.deepEqual([reply.replyTo, reply.to], [asked.id, [bob.id]]);

  const explicit = await call({ content: 'for you', targets: ['@bob'] });
  assert.equal(explicit.isError, false, explicit.text);
  assert.deepEqual(t.messages.page(there.id).at(-1)!.to, [bob.id]);
});

test('topic_about says how a topic routes when it is not the default', async (suite) => {
  const t = await testHost();
  suite.after(() => t.close());
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const topic = t.topics.create({ title: 'Routed' });
  const about = async () => (await t.host.runtime.get('entry').invoke('topics.about', { id: topic.id }, { member: ann, topicId: topic.id }) as { topic: { routing?: unknown } });
  assert.equal((await about()).topic.routing, undefined);
  t.topics.update(topic.id, { routing: { mode: 'fix', target: 'topic' }, visibility: 'local' });
  assert.deepEqual((await about()).topic.routing, { mode: 'fix', target: 'topic' });
});

test('migration v3 drops every topic default member', () => {
  const home = mkdtempSync(join(tmpdir(), 'hostlet-v3-'));
  const topicsDir = join(home, 'topics');
  for (const [id, topic] of [['top_a', { id: 'top_a', title: 'A', defaultMember: 'mem_x' }], ['top_b', { id: 'top_b', title: 'B' }]] as const) {
    mkdirSync(join(topicsDir, id), { recursive: true });
    writeFileSync(join(topicsDir, id, 'topic.json'), JSON.stringify(topic));
  }
  const work = v3Steps[0]!({ root: home, topicsDir });
  assert.ok(work);
  assert.match(work.what, /1 个主题/);
  work.files!(new FileChanges({ root: home, topicsDir }, 'v3-test'));
  assert.deepEqual(JSON.parse(readFileSync(join(topicsDir, 'top_a', 'topic.json'), 'utf8')), { id: 'top_a', title: 'A' });
  assert.equal(v3Steps[0]!({ root: home, topicsDir }), undefined, 'nothing is left to do');
});
