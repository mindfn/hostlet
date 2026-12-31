import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { PluginMemberSend } from '../src/core/members.ts';
import { FileChanges } from '../src/core/migrations.ts';
import { steps as v3Steps } from '../src/core/migrations/v3.ts';
import { visibleInTurn, visibleTo } from '../src/core/messages.ts';
import { resolveDeliveryPlace } from '../src/plugins/plans/progress.ts';
import type { Ctx } from '../src/runtime/runtime.ts';
import type { Member, Message, TurnInput } from '../src/core/types.ts';
import { echoAdapter } from './fixtures/echo-adapter.ts';
import { mention, runSessionMcp, testHost, until } from './helpers.ts';

const owner = { kind: 'member', id: 'owner' } as const;

/** A plugin that speaks for one friend outside this host, registered for one topic. */
function outside() {
  let ctx!: Ctx;
  const got: Message[] = [];
  const register = (topics: string[]) => {
    const friend = { kind: 'external' as const, id: 'outside:friend', handle: 'friend', name: 'Friend', canReceive: true };
    const channel = ctx.get('members').registerChannel(ctx, {
      members: (id) => topics.includes(id) ? [friend] : [],
      resolve: (id) => id === friend.id ? friend : undefined,
      async invoke({ message }) { got.push(message); },
    });
    return { ...friend, send: (input: PluginMemberSend) => channel.send(friend.id, input) };
  };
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

test('the channel supplies participants only in its own topic, never in the global directory', async (suite) => {
  const { register, plugin } = outside();
  const t = await testHost(undefined, [plugin]);
  suite.after(() => t.close());
  const topic = t.topics.create({ title: 'Shared' });
  const friend = register([topic.id]);
  assert.throws(() => register([topic.id]), /已经登记/);
  assert.equal(t.members.get(friend.id), undefined);
  const listed = await (await fetch(`${t.host.url}/api/members`)).json() as Member[];
  assert.equal(listed.some((one) => one.id === friend.id), false);
  assert.equal(t.members.participants(topic.id).find((m) => m.id === friend.id)?.kind, 'external');
  assert.equal(visibleTo('local', 'mem_unknown'), false);
  assert.equal(visibleTo('local', 'unknown:stale', t.members.isLocal), false);
  assert.equal(visibleTo('local', friend.id, t.members.isLocal), false);
  assert.equal(visibleTo('local', 'owner', t.members.isLocal), true);
  assert.equal(visibleTo('local', null, t.members.isLocal), false, 'local is not public');
  assert.equal(visibleTo(undefined, friend.id, t.members.isLocal), true);
  assert.equal(visibleInTurn('local', 'owner', 'local', t.members.isLocal), true);
  assert.equal(visibleInTurn('local', 'owner', 'all', t.members.isLocal), false, 'a public turn does not see a local message');
  assert.equal(visibleInTurn(['owner'], 'owner', 'local', t.members.isLocal), false, 'a local turn is read by every local member');
});

test('two hosts in the same process keep external visibility isolated after one closes', async (suite) => {
  const first = outside();
  const second = outside();
  const hostA = await testHost(undefined, [first.plugin]);
  suite.after(() => hostA.close());
  const hostB = await testHost(undefined, [second.plugin]);
  const annA = hostA.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const topicA = hostA.topics.create({ title: 'Host A shared', visibility: 'local' });
  const friendA = first.register([topicA.id]);
  hostA.topics.update(topicA.id, { routing: { mode: 'fix', target: friendA.id } });
  const aside = hostA.say(topicA.id, `${mention('ann')} secret on host A`);
  assert.equal(aside.message.visibility, 'local');

  // Closing host B must not clear or disturb host A's external-member check.
  await hostB.close();
  assert.equal(hostA.members.isLocal(friendA.id), false);
  assert.equal(hostA.messages.forMember(friendA.id).get(aside.message.id), undefined);
  assert.deepEqual(hostA.messages.forMember(friendA.id).page(topicA.id), []);
  assert.ok(hostA.messages.forMember(annA.id).get(aside.message.id));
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

  // An unaddressed agent reply in a fix(friend) + local topic stays public for the friend.
  const incoming = friend.send({ topicId: topic.id, content: 'any news?', targets: [ann.id] });
  assert.equal(incoming.message.visibility, undefined);
  await until(idle, 'ann to answer the friend');
  const openPost = t.a2a.send({ topicId: topic.id, from: { kind: 'member', id: ann.id }, replyTo: incoming.message.id, content: 'Wednesday works' });
  assert.equal(openPost.message.visibility, undefined, 'replying without local targets stays public');
  assert.ok(t.messages.forMember(friend.id).get(openPost.message.id));

  // A local floor rejects explicit array visibility containing an external member too.
  assert.throws(() => t.a2a.send({ topicId: topic.id, from: owner, replyTo: answer.id, content: 'leak', visibility: ['owner', friend.id] }), /仅本机可见/);
  // Cross-topic relay without explicit visibility into a local floor keeps it local (never leaks to friend).
  const other = t.topics.create({ title: 'Side' });
  const relayed = t.a2a.send({
    topicId: topic.id, fromTopic: other.id, from: { kind: 'member', id: ann.id },
    replyTo: answer.id, content: 'internal update', targets: [ann.id],
  });
  assert.equal(relayed.message.visibility, 'local');
  assert.equal(t.messages.forMember(friend.id).get(relayed.message.id), undefined);
  await until(idle, 'ann to finish');
  await t.close();
});

test('completed default turn replies narrow to local only when explicitly addressing local members', async (suite) => {
  const { got, register, plugin } = outside();
  let nextReply = '';
  const scripted: typeof echoAdapter = {
    ...echoAdapter,
    open(i) {
      return {
        ...echoAdapter.open(i),
        send(input: TurnInput) {
          i.emit({ type: 'text', turn: input.turnId, delta: nextReply });
          i.emit({ type: 'turn_end', turn: input.turnId, outcome: 'completed' });
        },
      };
    },
  };
  const t = await testHost(undefined, [plugin, { name: 'scripted-test', start(c) {
    c.implement('adapter', { name: 'scripted', adapter: scripted });
  } }]);
  suite.after(() => t.close());
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'scripted' });
  const topic = t.topics.create({ title: 'Friend room', visibility: 'local' });
  const friend = register([topic.id]);
  t.topics.update(topic.id, { routing: { mode: 'fix', target: friend.id } });
  const idle = () => t.a2a.live(topic.id).length === 0 && t.a2a.unread(topic.id).every((u) => u.memberId === 'owner' || u.memberId === friend.id);

  // 1) Friend asks Ann; Ann ends her turn addressing @owner -> reply narrows to 'local', hidden from friend.
  nextReply = `${mention(t.members.owner().handle)} private check before answering`;
  friend.send({ topicId: topic.id, content: 'can you share the budget?', targets: [ann.id] });
  await until(idle, 'ann to ask owner privately');
  const privateCheck = t.messages.forMember('owner').page(topic.id).filter((m) => m.from.id === ann.id).at(-1)!;
  assert.equal(privateCheck.visibility, 'local');
  assert.deepEqual(privateCheck.to, ['owner']);
  assert.equal(t.messages.forMember(friend.id).get(privateCheck.id), undefined);
  assert.equal(got.some((m) => m.id === privateCheck.id), false);

  // 2) Owner asks @ann and @friend publicly; Ann replies without explicit @ -> answersOwner marks owner unread,
  //    but visibility stays public so friend still sees the answer.
  nextReply = 'Wednesday at 2pm works for everyone';
  const groupAsk = t.say(topic.id, `${mention('ann')} ${mention('friend')} Wednesday at 2pm?`);
  assert.equal(groupAsk.message.visibility, undefined);
  await until(idle, 'ann to answer the group publicly');
  const publicAnswer = t.messages.forMember('owner').page(topic.id).filter((m) => m.from.id === ann.id).at(-1)!;
  assert.equal(publicAnswer.visibility, undefined);
  assert.deepEqual(publicAnswer.to, ['owner']);
  assert.ok(t.messages.forMember(friend.id).get(publicAnswer.id));
});

test('local turns receive prior local background while excluding narrow private list messages', async (suite) => {
  const { register, plugin } = outside();
  const seenPrompts = new Map<string, string[]>();
  const spy: typeof echoAdapter = {
    ...echoAdapter,
    open(i) {
      return {
        ...echoAdapter.open(i),
        send(input: TurnInput) {
          const list = seenPrompts.get(i.member.id) ?? [];
          list.push(input.text);
          seenPrompts.set(i.member.id, list);
          i.emit({ type: 'text', turn: input.turnId, delta: 'ack' });
          i.emit({ type: 'turn_end', turn: input.turnId, outcome: 'completed' });
        },
      };
    },
  };
  const t = await testHost(undefined, [plugin, { name: 'spy-test', start(c) {
    c.implement('adapter', { name: 'spy', adapter: spy });
  } }]);
  suite.after(() => t.close());
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'spy' });
  const bob = t.members.save({ name: 'Bob', handle: 'bob', adapter: 'spy' });
  const topic = t.topics.create({ title: 'Local bg', visibility: 'local' });
  const friend = register([topic.id]);
  t.topics.update(topic.id, { routing: { mode: 'fix', target: friend.id } });
  const idle = () => t.a2a.live(topic.id).length === 0 && t.a2a.unread(topic.id).every((u) => u.memberId === 'owner' || u.memberId === friend.id);

  // Local aside with Ann, plus a narrow [owner, bob] list message.
  t.say(topic.id, `${mention('ann')} local-only decision alpha`);
  await until(idle, 'ann to answer local aside');
  t.messages.publish({ topicId: topic.id, from: owner, content: 'narrow-list-secret beta', visibility: ['owner', bob.id] });

  // Now Bob gets a local turn: he should see the local aside in background, but NOT the narrow list message.
  t.say(topic.id, `${mention('bob')} please continue`);
  await until(idle, 'bob to run local turn');
  const bobInput = seenPrompts.get(bob.id)?.at(-1) ?? '';
  assert.match(bobInput, /local-only decision alpha/);
  assert.doesNotMatch(bobInput, /narrow-list-secret beta/);
});

test('plan_start by a member into a fix(external | topic) topic rejects before sending, and local plan places stay visible', async (suite) => {
  const { t, ann, topic, friend, got } = await room();
  suite.after(() => t.close());
  const origin = t.topics.create({ title: 'Plan home' });
  const src = t.messages.publish({ topicId: origin.id, from: owner, content: 'please track this' });
  const entry = t.host.runtime.get('entry');
  const plan = await entry.invoke('plans.note', { title: 'Need agent', message: src.id }, { member: ann, topicId: origin.id }) as { id: string };

  // Member starting a plan in a fix(friend) topic without specifying member must fail before publishing anything.
  await assert.rejects(
    () => entry.invoke('plans.start', { id: plan.id, topic: topic.id }, { member: ann, topicId: origin.id }),
    /投递策略固定交给/,
  );
  assert.deepEqual(t.messages.forMember('owner').page(topic.id), [], 'no message leaked into friend topic');
  assert.deepEqual(got, [], 'friend received nothing');

  // Member creating and starting a plan via plan_note(state: doing, at: fix(friend)) obeys the same pre-send guard.
  await assert.rejects(
    () => entry.invoke('plans.note', { title: 'Direct doing', message: src.id, state: 'doing', at: topic.id }, { member: ann, topicId: origin.id }),
    /投递策略固定交给/,
  );
  assert.deepEqual(t.messages.forMember('owner').page(topic.id), [], 'plan_note(doing) leaked nothing to friend topic');
  assert.deepEqual(got, [], 'friend still received nothing');

  // Same for fix('topic').
  t.topics.update(topic.id, { routing: { mode: 'fix', target: 'topic' } });
  await assert.rejects(
    () => entry.invoke('plans.start', { id: plan.id, topic: topic.id }, { member: ann, topicId: origin.id }),
    /投递策略固定交给/,
  );
  assert.deepEqual(t.messages.forMember('owner').page(topic.id), []);

  // Recent room: global default is an external member, or plan description starts a line with @friend —
  // plan_start must deliver explicitly to the resolved local agent and never leak to friend.
  const ext2 = outside();
  const t2 = await testHost(undefined, [ext2.plugin]);
  suite.after(() => t2.close());
  const ann2 = t2.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const origin2 = t2.topics.create({ title: 'Origin2' });
  const target2 = t2.topics.create({ title: 'Target2', routing: { mode: 'recent' }, visibility: 'local' });
  const friend2 = ext2.register([target2.id]);
  const src2 = t2.messages.publish({ topicId: origin2.id, from: owner, content: 'track2' });
  const entry2 = t2.host.runtime.get('entry');
  const caller2 = { member: ann2, topicId: origin2.id };
  t2.config.set('settings', 'a2a.defaultMember', friend2.id);
  const pGlobal = await entry2.invoke('plans.note', { title: 'Global ext default', message: src2.id }, caller2) as { id: string };
  await entry2.invoke('plans.start', { id: pGlobal.id, topic: target2.id }, caller2);
  assert.equal(t2.messages.forMember(friend2.id).page(target2.id).some((m) => m.to.includes(friend2.id)), false);
  assert.deepEqual(ext2.got, []);

  t2.config.set('settings', 'a2a.defaultMember', ann2.id);
  const pMention = await entry2.invoke('plans.note', {
    title: 'Desc mentions friend', description: 'Details\n@friend appears on a new line', message: src2.id,
  }, caller2) as { id: string };
  await entry2.invoke('plans.start', { id: pMention.id, topic: target2.id }, caller2);
  assert.equal(t2.messages.forMember(friend2.id).page(target2.id).some((m) => m.to.includes(friend2.id)), false);
  assert.deepEqual(ext2.got, []);

  // A local waiting origin resolves to a local delivery place with includeRequestLink=true (not redacted).
  const localMsg = t.a2a.send({ topicId: topic.id, from: owner, content: `${mention('ann')} wait here`, targets: [ann.id] }).message;
  assert.equal(localMsg.visibility, 'local');
  const localPlan = {
    id: 'plan_local_check', title: 'Local wait', state: 'doing' as const, at: topic.id, assignee: ann.id,
    from: {}, createdAt: Date.now(), updatedAt: Date.now(), trail: [],
    waiting: { on: ann.id, why: 'check local', where: `chat-${topic.id}/${localMsg.id}`, since: Date.now(), seq: 1 },
  };
  const resolved = resolveDeliveryPlace(t.host.runtime, localPlan, ann.id, 'wait', topic.id);
  assert.equal(resolved.place?.visibility, 'local');
  assert.equal(resolved.includeRequestLink, true);
  assert.equal(resolved.redactWaitWhy, false);

  // Blocked handoff from a local source stays local even if the destination attempt itself had public visibility.
  let releaseBob!: () => void;
  const ext = outside();
  const held = await testHost(undefined, [ext.plugin, { name: 'hold-bob', start(c) {
    c.implement('adapter', { name: 'hold-bob', adapter: { ...echoAdapter, open(i) {
      return { ...echoAdapter.open(i), send(input: TurnInput) {
        releaseBob = () => i.emit({ type: 'turn_end', turn: input.turnId, outcome: 'completed' });
      } };
    } } });
  } }]);
  suite.after(() => held.close());
  held.config.set('settings', 'a2a.maxDepth', 1);
  const hAnn = held.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const hBob = held.members.save({ name: 'Bob', handle: 'bob', adapter: 'hold-bob' });
  const hCat = held.members.save({ name: 'Cat', handle: 'cat', adapter: 'echo' });
  const hRoom = held.topics.create({ title: 'Local origin', visibility: 'local' });
  const hDest = held.topics.create({ title: 'Plain dest' });
  const hFriend = ext.register([hRoom.id]);
  held.topics.update(hRoom.id, { routing: { mode: 'fix', target: hFriend.id } });
  const localOrigin = held.say(hRoom.id, `${mention('ann')} start local chain`).message;
  assert.equal(localOrigin.visibility, 'local');
  const hop1 = held.a2a.send({ topicId: hRoom.id, from: { kind: 'member', id: hAnn.id }, replyTo: localOrigin.id, content: 'pass to bob', targets: [hBob.id] }).message;
  assert.equal(hop1.visibility, 'local');
  await until(() => typeof releaseBob === 'function', 'bob turn running at depth 1');
  assert.throws(
    () => held.a2a.send({ topicId: hDest.id, fromTopic: hRoom.id, from: { kind: 'member', id: hBob.id }, fromThread: localOrigin.id, content: 'hop2 to cat', targets: [hCat.id], visibility: 'all' }),
    /接力深度/,
  );
  const blocked = held.a2a.blockedHandoffs(hDest.id, 'owner');
  assert.equal(blocked.length, 1);
  assert.equal(blocked[0]!.visibility, 'local');
  assert.deepEqual(held.a2a.blockedHandoffs(hDest.id, hFriend.id), []);
  releaseBob();
});

test('local defaults work offline, while the shared channel itself remains public', async (suite) => {
  const { t, ann, topic, friend } = await room();
  suite.after(() => t.close());
  const plain = t.topics.create({ title: 'Inside only', visibility: 'local' });
  assert.equal(t.say(plain.id, `${mention('ann')} here`).message.visibility, 'local', 'local settings do not depend on external presence');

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

test('only what the owner said moves the recent conversation, including external members', async (suite) => {
  const { t, ann, topic, friend, idle } = await room();
  suite.after(() => t.close());
  const bob = t.members.save({ name: 'Bob', handle: 'bob', adapter: 'echo' });
  t.config.set('settings', 'a2a.defaultMember', ann.id);
  t.topics.update(topic.id, { routing: { mode: 'recent' } });
  t.say(topic.id, `${mention('ann')} first`);
  await until(idle, 'ann to answer');
  friend.send({ topicId: topic.id, content: 'hi bob', targets: [bob.id] });
  t.a2a.send({ topicId: topic.id, from: { kind: 'system', id: 'fixture' }, content: 'reminder', targets: [bob.id] });
  await until(idle, 'bob to answer the friend and the reminder');
  assert.deepEqual(t.say(topic.id, 'and then?').targets, [ann.id]);
  await until(idle, 'ann to answer again');

  // Owner addresses an external member -> follow-up routes to that external member, not the global default agent.
  const toFriend = t.say(topic.id, `${mention('friend')} hello friend`);
  assert.deepEqual(toFriend.targets, [friend.id]);
  await until(() => !t.a2a.unread(topic.id).some(({ memberId }) => memberId === friend.id), 'friend acknowledges delivery');
  assert.deepEqual(t.say(topic.id, 'following up with friend').targets, [friend.id]);
  // A silent NO_REPLY from a local agent must not steal recent away from friend.
  t.say(topic.id, `${mention('bob')} fyi\n!say NO_REPLY`);
  await until(idle, 'bob to finish silent read');
  assert.deepEqual(t.say(topic.id, 'still talking to friend').targets, [friend.id]);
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
  const emptyTargets = await call({ content: 'please take this', targets: [] });
  assert.equal(emptyTargets.isError, true, 'explicit empty targets must not bypass new-floor requirement');
  assert.match(emptyTargets.text, /跟机主最近交谈的成员（recent）/);
  const leadingAtOnly = await call({ content: '@bob please take this' });
  assert.equal(leadingAtOnly.isError, true, 'leading @ alone must not replace explicit targets on a new floor');
  assert.match(leadingAtOnly.text, /显式指定收件人/);
  assert.deepEqual(t.messages.page(there.id), []);

  const asked = t.a2a.send({ topicId: there.id, from: { kind: 'member', id: bob.id }, content: 'what do you think?', targets: [] }).message;
  const back = await call({ content: 'here is what I think', replyTo: asked.id });
  assert.equal(back.isError, false, back.text);
  const reply = t.messages.page(there.id).at(-1)!;
  assert.deepEqual([reply.replyTo, reply.to], [asked.id, [bob.id]]);

  const explicit = await call({ content: 'for you', targets: ['@bob'] });
  assert.equal(explicit.isError, false, explicit.text);
  assert.deepEqual(t.messages.page(there.id).at(-1)!.to, [bob.id]);
});

test('cross-topic receipts do not copy the destination default into an ordinary source floor', async (suite) => {
  const { t, topic, ann, friend } = await room();
  suite.after(() => t.close());
  t.a2a.hold(true);
  const here = t.topics.create({ title: 'Ordinary' });
  const origin = t.messages.publish({ topicId: here.id, from: owner, content: 'work' });
  const relay = (extra: { fromThread?: string; messageIds?: string[] } = {}) => t.host.runtime.get('entry').invoke('channel.relay', {
    topicId: topic.id, targets: [owner.id], content: 'new work', ...extra,
  }, { member: ann, topicId: here.id });
  await relay();
  const task = t.messages.forMember(owner.id).page(topic.id).at(-1)!;
  const receipt = t.messages.forMember(owner.id).page(here.id).at(-1)!;
  assert.equal(task.visibility, 'local');
  assert.equal(t.messages.forMember(friend.id).get(task.id), undefined);
  assert.equal(receipt.visibility, undefined);
  assert.equal(receipt.thread, null);
  assert.ok(task.parts.some((p) => p.type === 'reference' && p.address === `chat-${here.id}/${receipt.id}`));
  assert.equal(t.a2a.send({ topicId: here.id, from: owner, replyTo: receipt.id, content: 'follow up', targets: [] }).message.visibility, undefined);

  await relay({ fromThread: origin.id, messageIds: [origin.id] });
  const placed = t.messages.forMember(owner.id).page(here.id).at(-1)!;
  assert.equal(placed.thread, origin.id);
  assert.equal(placed.visibility, undefined);
  assert.equal(t.messages.forMember(owner.id).page(topic.id).at(-1)!.visibility, 'local');
});

test('cross-topic receipts respect the source floor, offline local setting and read-only external participants', async (suite) => {
  const { t, topic, ann } = await room();
  suite.after(() => t.close());
  t.a2a.hold(true);
  const here = t.topics.create({ title: 'Here' });
  const plain = t.topics.create({ title: 'Plain' });
  const post = async (topicId: string, fromThread?: string) => {
    await t.a2a.post({ topicId, fromTopic: here.id, from: ann.id, targets: [owner.id], content: 'work', fromThread });
    return t.messages.forMember(owner.id).page(here.id).at(-1)!;
  };
  const restricted = [owner.id, ann.id];
  const hiddenFloor = t.messages.publish({ topicId: here.id, from: owner, content: 'owner only', visibility: [owner.id] });
  const before = [here.id, plain.id].map((id) => t.messages.lastSeq(id));
  await assert.rejects(post(plain.id, hiddenFloor.id), /来源主题里没有这栋楼/);
  assert.deepEqual([here.id, plain.id].map((id) => t.messages.lastSeq(id)), before);
  for (const visibility of ['local', restricted] as const) {
    const head = t.messages.publish({ topicId: here.id, from: owner, content: 'floor', visibility });
    const receipt = await post(plain.id, head.id);
    assert.equal(receipt.thread, head.id);
    assert.deepEqual(receipt.visibility, visibility);
  }
  t.topics.update(here.id, { visibility: 'local' });
  assert.equal((await post(topic.id)).visibility, 'local');
  assert.equal((await post(plain.id)).visibility, 'local', 'local-only handoffs follow the source default here');
  assert.equal(t.messages.forMember(owner.id).page(plain.id).at(-1)!.visibility, undefined);
  t.topics.update(here.id, { visibility: 'all' });
  const visitor = { kind: 'external' as const, name: 'Guest', id: 'adapter-plain:guest', canReceive: false };
  let available = true;
  t.members.registerChannel(t.pluginContext, {
    members(id) {
      if (id !== here.id) return [];
      if (!available) throw new Error('roster unavailable');
      return [visitor];
    },
    async invoke() {},
  });
  const hidden = await post(topic.id);
  assert.equal(hidden.visibility, 'local');
  assert.equal(t.messages.forMember(visitor.id).get(hidden.id), undefined);
  assert.equal((await post(plain.id)).visibility, undefined);
  available = false;
  assert.equal((await post(topic.id)).visibility, 'local', 'a partial roster cannot prove the room is private');
});

test('cross-topic receipts keep actual restrictions on forwarded originals, explicit audiences and destination replies', async (suite) => {
  const { t, topic, ann } = await room();
  suite.after(() => t.close());
  t.a2a.hold(true);
  const here = t.topics.create({ title: 'Here' });
  const send = { fromTopic: here.id, topicId: topic.id, from: { kind: 'member' as const, id: ann.id }, targets: [owner.id], content: 'result' };
  const receipt = () => t.messages.forMember(owner.id).page(here.id).at(-1)!;
  const open = t.messages.publish({ topicId: here.id, from: owner, content: 'open' });
  const restricted = [owner.id, ann.id];
  for (const visibility of ['local', restricted] as const) {
    const original = t.messages.publish({ topicId: here.id, from: owner, content: 'private', visibility });
    const quoted = t.a2a.send({ ...send, sourceIds: [open.id, original.id] });
    assert.deepEqual(quoted.message.visibility, visibility);
    assert.deepEqual(receipt().visibility, visibility);
    t.a2a.send({ ...send, visibility });
    assert.deepEqual(receipt().visibility, visibility);
    const answer = t.a2a.send({ ...send, replyTo: quoted.message.id });
    assert.deepEqual(answer.message.visibility, visibility);
    assert.deepEqual(receipt().visibility, visibility);
  }
});

test('cross-topic live receipts use the matching reply slot and a private turn never exports its context', async (suite) => {
  const { t, topic, ann, friend, got } = await room();
  suite.after(() => t.close());
  t.config.set('settings', 'a2a.autoAllow', false);
  const plain = t.topics.create({ title: 'Office' });
  const question = t.messages.publish({ topicId: topic.id, from: owner, content: 'open question' });
  const start = async (topicId: string) => {
    t.a2a.send({ topicId, from: owner, targets: [ann.id], content: 'work\n!ask' });
    await until(() => !!t.a2a.live(topicId)[0]?.dispatchedAt, 'Ann to start');
    return t.a2a.live(topicId)[0]!.messageId;
  };
  const slot = await start(plain.id);
  const answer = await t.a2a.post({ topicId: topic.id, fromTopic: plain.id, from: ann.id, replyTo: question.id, content: 'answer' });
  assert.equal(answer.message!.visibility, 'local');
  assert.ok(answer.message!.parts.some((p) => p.type === 'reference' && p.address === `chat-${plain.id}/${slot}`));
  assert.ok(t.messages.stored(slot)!.parts.some((p) => p.type === 'reference' && p.dir === 'out'));
  assert.equal(t.messages.stored(slot)!.visibility, undefined);
  await start(topic.id);
  const reverse = { from: ann.id, fromTopic: topic.id, topicId: plain.id, content: 'from a private turn' };
  const task = await t.a2a.post({ ...reverse, targets: [owner.id] });
  assert.equal(task.message!.visibility, 'local');
  const receipt = t.messages.forMember(owner.id).page(topic.id).at(-1)!;
  assert.equal(receipt.visibility, 'local');
  assert.equal(t.messages.forMember(friend.id).get(receipt.id), undefined);
  const list = [owner.id, ann.id];
  const head = t.messages.publish({ topicId: plain.id, from: owner, content: 'open' });
  const child = t.messages.publish({ topicId: plain.id, from: owner, replyTo: head.id, content: 'narrower', visibility: list });
  const limited = await t.a2a.post({ ...reverse, replyTo: child.id });
  assert.deepEqual(limited.message!.visibility, list);
  assert.deepEqual(t.messages.forMember(owner.id).page(topic.id).at(-1)!.visibility, list);
  const shared = t.topics.create({ title: 'Shared', visibility: 'all' });
  const visitor = { kind: 'external' as const, name: 'Guest', id: 'adapter-plain:guest', canReceive: true };
  t.members.registerChannel(t.pluginContext, {
    members: (id) => id === shared.id ? [visitor] : [],
    async invoke({ message }) { got.push(message); },
  });
  const kept = await t.a2a.post({ ...reverse, topicId: shared.id, targets: [owner.id] });
  assert.equal(t.messages.forMember(visitor.id).get(kept.message!.id), undefined);
  const before = [topic.id, shared.id].map((id) => t.messages.lastSeq(id));
  await assert.rejects(t.a2a.post({ ...reverse, topicId: shared.id, targets: [visitor.id] }), /不能发给外部成员/);
  assert.deepEqual([topic.id, shared.id].map((id) => t.messages.lastSeq(id)), before);
  assert.deepEqual(got, []);
});

test('cross-topic replyTo never falls back to handoffRecipient (fix external group) when original sender is unavailable', async (suite) => {
  const { t, ann, topic: groupTopic, friend, got } = await room();
  suite.after(() => t.close());
  const bob = t.members.save({ name: 'Bob', handle: 'bob', adapter: 'echo' });
  const side = t.topics.create({ title: 'Side work' });
  const call = async (args: Record<string, unknown>) => {
    const srv = (await runSessionMcp(t.host.runtime, { topicId: side.id, member: ann })).find((s) => s.name === 'hostlet')!;
    const res = await fetch(srv.url!, {
      method: 'POST', headers: { 'content-type': 'application/json', ...srv.headers },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'post_to_topic', arguments: { topicId: groupTopic.id, ...args } } }),
    });
    const { result } = await res.json() as { result: { isError?: boolean; content: { text: string }[] } };
    return { isError: !!result.isError, text: result.content.map((i) => i.text).join('\n') };
  };

  // Public floor in a fix(friend) group topic opened by Bob, plus a system message with unique answerTo=bob,
  // a system message with no answerTo, and a message sent by Ann herself.
  const bobAsk = t.messages.publish({ topicId: groupTopic.id, from: { kind: 'member', id: bob.id }, content: 'please check' });
  const withAnswerTo = t.messages.publish({
    topicId: groupTopic.id, from: { kind: 'system', id: 'plans' }, content: 'card for bob',
    parts: [{ type: 'text', text: '', answerTo: bob.id }],
  });
  const ambiguousAnswerTo = t.messages.publish({
    topicId: groupTopic.id, from: { kind: 'system', id: 'plans' }, content: 'ambiguous',
    parts: [{ type: 'text', text: '', answerTo: bob.id }, { type: 'text', text: '', answerTo: 'owner' }],
  });
  const sysNoTarget = t.messages.publish({ topicId: groupTopic.id, from: { kind: 'system', id: 'a2a' }, content: 'notice' });
  const selfMsg = t.messages.publish({ topicId: groupTopic.id, from: { kind: 'member', id: ann.id }, content: 'my own note' });

  // While Bob is enabled, omitting targets on answerTo=bob routes back to Bob (never friend).
  const okAnswerTo = await call({ replyTo: withAnswerTo.id, content: 'reply via answerTo' });
  assert.equal(okAnswerTo.isError, false, okAnswerTo.text);
  assert.deepEqual(t.messages.forMember('owner').page(groupTopic.id).at(-1)!.to, [bob.id]);
  assert.deepEqual(got, [], 'friend never received reply to answerTo=bob');

  // Now disable Bob: replying to bobAsk or withAnswerTo without targets MUST reject before publishing (NEVER fall back to friend!).
  t.members.save({ ...bob, enabled: false });
  const beforeCount = t.messages.forMember('owner').page(groupTopic.id).length;
  for (const replyTo of [bobAsk.id, withAnswerTo.id, ambiguousAnswerTo.id, sysNoTarget.id, selfMsg.id]) {
    const res = await call({ replyTo, content: 'internal reply must not leak to group' });
    assert.equal(res.isError, true, `replyTo=${replyTo} must fail instead of falling back to fix(friend)`);
    assert.match(res.text, /不会回退到主题默认投递对象/);
  }
  assert.equal(t.messages.forMember('owner').page(groupTopic.id).length, beforeCount, 'no message written on rejected replies');
  assert.deepEqual(got, [], 'external group received zero leaked replies');

  // Human forward (no replyTo) into fix(friend) still uses handoffRecipient -> friend as intended.
  const forwardSrc = t.messages.publish({ topicId: side.id, from: owner, content: 'share this with friend' });
  const forwarded = await fetch(`${t.host.url}/api/topics/${groupTopic.id}/relay`, {
    method: 'POST', headers: { 'content-type': 'application/json', origin: t.host.url },
    body: JSON.stringify({ fromTopic: side.id, content: 'fyi', messageIds: [forwardSrc.id] }),
  });
  assert.equal(forwarded.status, 200, await forwarded.clone().text());
  assert.deepEqual(t.messages.forMember('owner').page(groupTopic.id).at(-1)!.to, [friend.id]);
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
