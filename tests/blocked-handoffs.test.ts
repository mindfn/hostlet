import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Phase, type Plugin } from 'hostlet/sdk';
import { mention, registerTestNotifier, testHost, until } from './helpers.ts';

const workflow: Plugin = {
  name: 'test-handoff-workflow',
  start(ctx) {
    ctx.use({ phase: Phase.HANDOFF_BLOCKED, handle: (event) => event.hold(), get: () => ({ title: 'test hold' }) });
  },
};
const actor = (id: string) => ({ kind: 'member' as const, id });

test('a blocked floor reply records each audience and commits one workflow delivery across restarts', async (ctx) => {
  let t = await testHost(undefined, [workflow]);
  ctx.after(() => t.close());
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const bob = t.members.save({ name: 'Bob', handle: 'bob', adapter: 'echo' });
  const pat = t.members.save({ name: 'Pat', handle: 'pat', adapter: 'echo' });
  const topic = t.topics.create({ title: 'Handoff review' });
  t.config.set('settings', 'a2a.maxDepth', 1);
  // Set up the first real addressed handoff, then let Bob's echo reply attempt the next one.
  t.a2a.hold(true);
  const root = t.say(topic.id, mention('ann') + ' prepare the review').message;
  t.a2a.send({ topicId: topic.id, from: actor(ann.id), replyTo: root.id, targets: [bob.id],
    content: 'review the change\n!say (at)me (at)pat review candidate 11c272f' });
  t.a2a.hold(false);
  const facts = () => t.a2a.blockedHandoffs(topic.id, 'owner');
  await until(() => facts().length === 1, 'blocked default reply');
  const h = facts()[0]!;
  assert.deepEqual([h.kind, h.delivered, h.blocked, h.remaining, h.sourceThread, h.thread],
    ['reply', ['owner'], [pat.id], [pat.id], root.id, root.id]);
  assert.ok(h.authority);
  assert.equal(t.messages.get(h.sourceMessageId!)?.to.includes(pat.id), false);
  assert.deepEqual(t.a2a.blockedHandoffs(topic.id, ann.id), [], 'unrelated readers cannot inspect withheld arguments');
  const home = t.home;
  await t.close(true);
  t = await testHost(home, [workflow]);
  assert.equal(facts()[0]?.state, 'pending');
  const plugin = await registerTestNotifier(t, 'test-review-dispatch');
  const request = { memberId: pat.id, from: plugin.sender, viewerId: 'owner' };
  assert.equal(t.a2a.claimBlockedHandoff(h.id, { ...request, memberId: 'owner' }), undefined);
  assert.equal(t.a2a.claimBlockedHandoff(h.id, { ...request, from: actor(plugin.id) }), undefined);
  const receipt = t.a2a.claimBlockedHandoff(h.id, request);
  assert.ok(receipt);
  assert.deepEqual(t.a2a.claimBlockedHandoff(h.id, request), receipt);
  const sent = t.messages.get(receipt.messageId)!;
  assert.deepEqual([sent.thread, sent.replyTo, sent.to, sent.content], [root.id, h.sourceMessageId, [pat.id], h.content]);
  await until(() => t.a2a.turns(topic.id).some((turn) => turn.memberId === pat.id && turn.status === 'completed'), 'the intended member to receive the original');
  await t.close(true);
  t = await testHost(home, [workflow]);
  const again = await registerTestNotifier(t, 'test-review-dispatch');
  assert.deepEqual(t.a2a.claimBlockedHandoff(h.id, { ...request, from: again.sender }), receipt);
  assert.equal(t.messages.page(topic.id).filter((m) => m.from.id === again.id && m.to.includes(pat.id)).length, 1);
  assert.deepEqual(facts()[0]?.remaining, []);
});

test('blocked relays distinguish two destination replies without treating either as a source', async (ctx) => {
  const t = await testHost(undefined, [workflow]);
  ctx.after(() => t.close());
  t.a2a.hold(true);
  t.config.set('settings', 'a2a.maxDepth', 1);
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const bob = t.members.save({ name: 'Bob', handle: 'bob', adapter: 'echo' });
  const source = t.topics.create({ title: 'Source' });
  const topicId = t.topics.create({ title: 'Destination' }).id;
  const head = t.messages.publish({ topicId, from: actor('owner'), content: 'requests' });
  const requests = ['first', 'second'].map((content) => t.a2a.send({
    topicId, from: actor(ann.id), replyTo: head.id, targets: [bob.id], content,
  }).message.id);
  for (const replyTo of [...requests, requests[0]!]) {
    assert.throws(() => t.a2a.send({ fromTopic: source.id, topicId, replyTo, from: actor(bob.id),
      targets: [ann.id], content: 'done' }), /接力深度/);
  }
  const facts = t.a2a.blockedHandoffs(source.id, bob.id);
  assert.deepEqual(facts.map((h) => h.replyTo).sort(), requests.sort());
  assert.ok(facts.every((h) => h.thread === head.id && !h.sourceMessageId && !h.authority));
  assert.deepEqual([t.messages.lastSeq(source.id), t.messages.lastSeq(topicId)], [0, 3]);
});

test('explicit sends preserve the originating authority, restricted audience and actual handling', async (ctx) => {
  const t = await testHost(undefined, [workflow]);
  ctx.after(() => t.close());
  t.a2a.hold(true);
  t.config.set('settings', 'a2a.maxDepth', 1);
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const bob = t.members.save({ name: 'Bob', handle: 'bob', adapter: 'echo' });
  const pat = t.members.save({ name: 'Pat', handle: 'pat', adapter: 'echo' });
  const topic = t.topics.create({ title: 'Private handoff' });
  const visibility = [ann.id, bob.id, pat.id];
  const root = t.a2a.send({ topicId: topic.id, from: actor('owner'), targets: [ann.id], content: 'private input', visibility }).message;
  const hop = t.a2a.send({ topicId: topic.id, from: actor(ann.id), replyTo: root.id, targets: [bob.id], content: 'first hop' }).message;
  const input = { topicId: topic.id, from: actor(bob.id), replyTo: hop.id, targets: [pat.id], content: 'review' };
  assert.throws(() => t.a2a.send(input), /接力深度/);
  assert.throws(() => t.a2a.send(input), /接力深度/);
  const [h] = t.a2a.blockedHandoffs(topic.id, bob.id);
  assert.ok(h?.authority);
  assert.deepEqual([h.kind, h.blocked, h.delivered, h.visibility], ['post', [pat.id], [], visibility]);
  assert.equal(t.a2a.blockedHandoffs(topic.id, bob.id).length, 1);
  assert.deepEqual(t.a2a.blockedHandoffs(topic.id, 'owner'), []);
  const plugin = await registerTestNotifier(t, 'test-private-workflow');
  const request = { from: plugin.sender, viewerId: bob.id, memberId: pat.id };
  assert.equal(t.a2a.claimBlockedHandoff(h.id, { ...request, viewerId: 'owner' }), undefined);
  t.topics.update(topic.id, { members: [ann.id, bob.id] });
  assert.equal(t.a2a.claimBlockedHandoff(h.id, request), undefined, 'a target can lose admission');
  t.topics.update(topic.id, { members: [] });
  t.config.set('settings', 'a2a.maxDepth', 2);
  const handled = t.a2a.send(input).message;
  assert.deepEqual(handled.to, [pat.id]);
  assert.equal(t.a2a.blockedHandoffs(topic.id, bob.id)[0]?.state, 'handled');
  assert.equal(t.a2a.claimBlockedHandoff(h.id, request), undefined);
  t.a2a.send({ ...input, targets: [], content: 'FYI' });
  assert.equal(t.a2a.blockedHandoffs(topic.id, bob.id).length, 1);
  assert.deepEqual(t.inbox('owner'), []);
});

test('unplanned refusals return to the sender first and surface one owner inbox item on a real second failure', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  t.a2a.hold(true);
  t.config.set('settings', 'a2a.maxDepth', 1);
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const bob = t.members.save({ name: 'Bob', handle: 'bob', adapter: 'echo' });
  const topic = t.topics.create({ title: 'Return or escalate' });
  const root = t.say(topic.id, mention('ann') + ' prepare').message;
  const next = (content: string) => {
    const hop = t.a2a.send({ topicId: topic.id, from: actor(ann.id), replyTo: root.id, targets: [bob.id], content }).message;
    assert.throws(() => t.a2a.send({ topicId: topic.id, from: actor(bob.id), replyTo: hop.id,
      targets: [ann.id], content: 'further review' }), /未送达交办已记录/);
    return hop;
  };
  const facts = () => t.a2a.blockedHandoffs(topic.id, 'owner');
  next('first');
  await until(() => facts()[0]?.state === 'returned', 'the tool error to return the work to the sender');
  assert.deepEqual(t.inbox('owner'), []);
  const returned = facts()[0]!.receipt!;
  assert.deepEqual(t.messages.get(returned.messageId)?.to, [ann.id], 'the original assignee gets the work back');
  next('concurrent handoff before the original assignee reads the return');
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(t.inbox('owner').length, 0);
  t.a2a.markRead(topic.id, ann.id, returned.messageId);
  const second = next('next attempt');
  await until(() => t.inbox('owner').length === 1, 'one owner decision');
  const entry = t.inbox('owner')[0]!;
  const escalated = t.messages.get(entry.messageId)!;
  assert.equal(escalated.thread, null);
  assert.ok(escalated.parts.some((part) => part.type === 'reference' && part.dir === 'in' && part.address === `chat-${topic.id}/${root.id}`));
  assert.ok(entry.content.includes(second.id));
  next('third attempt');
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(t.inbox('owner').length, 1);
  const h = facts().find((item) => item.sourceMessageId === second.id)!;
  t.a2a.resolveBlockedHandoff(h.id, 'owner');
  assert.equal(t.inbox('owner').length, 0);
});

test('a partial recovery keeps the other missed target, and an unproven or private handoff never creates a public continuation', async (ctx) => {
  const t = await testHost(undefined, [workflow]);
  ctx.after(() => t.close());
  t.a2a.hold(true);
  t.config.set('settings', 'a2a.maxDepth', 1);
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const bob = t.members.save({ name: 'Bob', handle: 'bob', adapter: 'echo' });
  const pat = t.members.save({ name: 'Pat', handle: 'pat', adapter: 'echo' });
  const topic = t.topics.create({ title: 'Recipients' });
  const root = t.say(topic.id, mention('bob') + ' check both').message;
  const hop = t.a2a.send({ topicId: topic.id, from: actor(bob.id), replyTo: root.id, targets: [ann.id], content: 'pass to ann' }).message;
  assert.throws(() => t.a2a.send({ topicId: topic.id, from: actor(ann.id), replyTo: hop.id, targets: [bob.id, pat.id], content: 'review' }), /未送达/);
  const [h] = t.a2a.blockedHandoffs(topic.id, ann.id);
  assert.ok(h?.canResume);
  const broker = await registerTestNotifier(t, 'test-multiple-targets');
  const request = { from: broker.sender, viewerId: ann.id, memberId: bob.id };
  assert.ok(t.a2a.claimBlockedHandoff(h.id, request));
  assert.deepEqual(t.a2a.blockedHandoffs(topic.id, ann.id)[0]?.remaining, [pat.id]);
  assert.equal(t.a2a.claimBlockedHandoff(h.id, { ...request, memberId: pat.id }), undefined);
  const unanchoredSource = t.a2a.send({ topicId: topic.id, from: actor(bob.id), targets: [ann.id], content: 'unanchored source' }).message;
  assert.throws(() => t.a2a.send({ topicId: topic.id, from: actor(ann.id), replyTo: unanchoredSource.id, targets: [bob.id], content: 'unanchored' }), /未送达/);
  const unknown = t.a2a.blockedHandoffs(topic.id, ann.id).find((f) => f.content === 'unanchored')!;
  assert.equal(unknown.authority, null);
  assert.equal(t.a2a.claimBlockedHandoff(unknown.id, request), undefined);
  const hidden = { topicId: topic.id, from: actor(ann.id), replyTo: hop.id, targets: [bob.id], content: 'private body', visibility: [ann.id, bob.id] };
  assert.throws(() => t.a2a.send(hidden), /未送达/);
  assert.ok(!t.a2a.blockedHandoffs(topic.id, 'owner').some((f) => f.content === hidden.content));
  assert.deepEqual(t.inbox('owner'), []);
});

for (const via of ['current floor', 'floor head', 'main line', 'reworded on the main line'] as const) {
  test('a person who manually takes over the contact prevents a second delivery via ' + via, async (ctx) => {
    const t = await testHost(undefined, [workflow]);
    ctx.after(() => t.close());
    t.a2a.hold(true);
    t.config.set('settings', 'a2a.maxDepth', 1);
    const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
    const bob = t.members.save({ name: 'Bob', handle: 'bob', adapter: 'echo' });
    const pat = t.members.save({ name: 'Pat', handle: 'pat', adapter: 'echo' });
    const topic = t.topics.create({ title: 'Manual review' });
    const root = t.say(topic.id, mention('ann') + ' prepare').message;
    const hop = t.a2a.send({ topicId: topic.id, from: actor(ann.id), replyTo: root.id, targets: [bob.id], content: 'first hop' }).message;
    assert.throws(() => t.a2a.send({ topicId: topic.id, from: actor(bob.id), replyTo: hop.id, targets: [pat.id], content: 'review 11c272f' }), /未送达/);
    const fact = () => t.a2a.blockedHandoffs(topic.id, 'owner')[0]!;
    const id = fact().id;
    const tellPat = { topicId: topic.id, from: actor('owner'), targets: [pat.id] };
    t.a2a.send({ ...tellPat, replyTo: root.id, visibility: ['owner', pat.id], content: 'a private aside' });
    assert.ok(fact().canResume && !fact().contacts?.[pat.id], 'a private aside does not suppress public work');
    const place = via === 'current floor' ? { replyTo: hop.id } : via === 'floor head' ? { replyTo: root.id } : {};
    const text = via === 'reworded on the main line' ? '@pat 麻烦看一下 11c272f 这版' : '@pat please review 11c272f';
    const manual = t.a2a.send({ ...tellPat, ...place, content: text }).message;
    if (via === 'current floor' || via === 'floor head') {
      assert.deepEqual([fact().state, fact().remaining, fact().receipt?.messageId], ['handled', [], manual.id]);
    } else {
      assert.deepEqual([fact().canResume, fact().remaining, fact().contacts?.[pat.id]?.messageId], [false, [pat.id], manual.id]);
      assert.equal(fact().receipts?.[pat.id], undefined, 'a main-line contact by itself does not prove delivery of this particular job');
    }
    const plugin = await registerTestNotifier(t, 'test-manual-review');
    assert.equal(t.a2a.claimBlockedHandoff(id, { from: plugin.sender, viewerId: 'owner', memberId: pat.id }), undefined);
    assert.equal(t.messages.page(topic.id).filter((m) => m.to.includes(pat.id) && m.content.includes('11c272f')).length, 1);
  });
}

test('the author can act on a human push anchored at the blocked floor reply, without a second automatic copy', async (ctx) => {
  const t = await testHost(undefined, [workflow]);
  ctx.after(() => t.close());
  const lead = t.members.save({ name: 'Lead', handle: 'lead', adapter: 'echo' });
  const author = t.members.save({ name: 'Author', handle: 'author', adapter: 'echo' });
  const reviewer = t.members.save({ name: 'Reviewer', handle: 'reviewer', adapter: 'echo' });
  const topic = t.topics.create({ title: 'Human pushes original author' });
  t.config.set('settings', 'a2a.maxDepth', 1);
  t.a2a.hold(true);
  const root = t.say(topic.id, mention('lead') + ' start').message;
  t.a2a.send({ topicId: topic.id, from: actor(lead.id), replyTo: root.id, targets: [author.id], content: 'prepare\n!say (at)reviewer please review the candidate' });
  t.a2a.hold(false);
  const facts = () => t.a2a.blockedHandoffs(topic.id, 'owner');
  await until(() => facts().length === 1, 'the ordinary reply to be intercepted');
  const blocked = facts()[0]!;
  t.a2a.hold(true);
  const push = t.a2a.send({ topicId: topic.id, from: actor('owner'), replyTo: blocked.sourceMessageId, targets: [author.id], content: '请继续交单' }).message;
  assert.deepEqual(facts()[0]!.remaining, [reviewer.id], 'the human only reached the author');
  const sent = t.a2a.send({ topicId: topic.id, from: actor(author.id), replyTo: push.id, targets: [reviewer.id], content: 'the updated package is ready' }).message;
  assert.deepEqual([facts()[0]!.state, facts()[0]!.receipt?.messageId], ['handled', sent.id]);
});

test('two outstanding handoffs to the same member in one floor settle only on an identifiable delivery', async (ctx) => {
  const t = await testHost(undefined, [workflow]);
  ctx.after(() => t.close());
  t.a2a.hold(true);
  t.config.set('settings', 'a2a.maxDepth', 1);
  const lead = t.members.save({ name: 'Lead', handle: 'lead', adapter: 'echo' });
  const author = t.members.save({ name: 'Author', handle: 'author', adapter: 'echo' });
  const pat = t.members.save({ name: 'Pat', handle: 'pat', adapter: 'echo' });
  const topic = t.topics.create({ title: 'Two reviews' });
  const first = t.say(topic.id, mention('lead') + ' prepare first').message;
  const second = t.a2a.send({ topicId: topic.id, from: actor('owner'), replyTo: first.id,
    targets: [lead.id], content: 'prepare second' }).message;
  const firstHop = t.a2a.send({ topicId: topic.id, from: actor(lead.id), replyTo: first.id, targets: [author.id], content: 'assign first' }).message;
  const secondHop = t.a2a.send({ topicId: topic.id, from: actor(lead.id), replyTo: second.id, targets: [author.id], content: 'assign second' }).message;
  for (const [source, work] of [[firstHop, 'review first'], [secondHop, 'review second']] as const) {
    assert.throws(() => t.a2a.send({ topicId: topic.id, from: actor(author.id), replyTo: source.id, targets: [pat.id], content: work }), /未送达/);
  }
  const toPat = { topicId: topic.id, from: actor('owner'), thread: first.id, targets: [pat.id] };
  const contact = t.a2a.send({ ...toPat, content: '请接一下' }).message;
  const facts = () => t.a2a.blockedHandoffs(topic.id, 'owner');
  assert.equal(facts().filter((h) => !h.canResume && h.remaining.includes(pat.id) && h.contacts?.[pat.id]?.messageId === contact.id).length, 2);
  const manual = t.a2a.send({ ...toPat, replyTo: secondHop.id, content: '这一项也请查验' }).message;
  assert.deepEqual(facts().find((h) => h.content === 'review first')?.remaining, [pat.id]);
  assert.equal(facts().find((h) => h.content === 'review second')?.receipt?.messageId, manual.id);
});

test('a human contact about other work returns the outstanding task to its assignee without re-pinging the recipient', async (ctx) => {
  const t = await testHost(undefined, [workflow]);
  ctx.after(() => t.close());
  t.a2a.hold(true);
  t.config.set('settings', 'a2a.maxDepth', 1);
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const bob = t.members.save({ name: 'Bob', handle: 'bob', adapter: 'echo' });
  const pat = t.members.save({ name: 'Pat', handle: 'pat', adapter: 'echo' });
  const topic = t.topics.create({ title: 'Separate work' });
  const root = t.say(topic.id, mention('ann') + ' prepare').message;
  const first = t.a2a.send({ topicId: topic.id, from: actor(ann.id), replyTo: root.id, targets: [bob.id], content: 'first hop' }).message;
  assert.throws(() => t.a2a.send({ topicId: topic.id, from: actor(bob.id), replyTo: first.id, targets: [pat.id], content: 'review the first job' }), /未送达/);
  const other = t.say(topic.id, 'unrelated floor').message;
  const contact = t.a2a.send({ topicId: topic.id, from: actor('owner'), replyTo: other.id, targets: [pat.id], content: 'a different job entirely' }).message;
  const fact = () => t.a2a.blockedHandoffs(topic.id, 'owner')[0]!;
  assert.deepEqual([fact().remaining, fact().receipts?.[pat.id], fact().contacts?.[pat.id]?.messageId], [[pat.id], undefined, contact.id]);
  const plugin = await registerTestNotifier(t, 'test-human-contact');
  assert.equal(t.a2a.claimBlockedHandoff(fact().id, { from: plugin.sender, viewerId: bob.id, memberId: pat.id }), undefined);
  const back = t.a2a.returnBlockedHandoff(fact().id, bob.id)!;
  const notice = t.messages.get(back.messageId)!;
  assert.deepEqual([notice.to, notice.thread], [[ann.id], null]);
  assert.ok(notice.parts.some((part) => part.type === 'reference' && part.dir === 'in' && part.address === `chat-${topic.id}/${root.id}`));
  assert.match(notice.content, /核对/);
  assert.deepEqual(t.inbox('owner'), []);
  assert.equal(t.messages.page(topic.id).filter((m) => m.to.includes(pat.id)).length, 1);
});

test('a workflow can narrow a reminder, return a held handoff, and settle a single recipient', async (ctx) => {
  const t = await testHost(undefined, [workflow]);
  ctx.after(() => t.close());
  t.a2a.hold(true);
  t.config.set('settings', 'a2a.maxDepth', 1);
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const bob = t.members.save({ name: 'Bob', handle: 'bob', adapter: 'echo' });
  const pat = t.members.save({ name: 'Pat', handle: 'pat', adapter: 'echo' });
  const kim = t.members.save({ name: 'Kim', handle: 'kim', adapter: 'echo' });
  const topic = t.topics.create({ title: 'Workflow scope' });
  const root = t.say(topic.id, mention('ann') + ' prepare').message;
  const hop = t.a2a.send({ topicId: topic.id, from: actor(ann.id), replyTo: root.id, targets: [bob.id], content: 'first hop' }).message;
  const source = { topicId: topic.id, from: actor(bob.id), replyTo: hop.id, targets: [pat.id, kim.id] };
  assert.throws(() => t.a2a.send({ ...source, content: 'private review details', visibility: [bob.id, pat.id, kim.id] }), /未送达/);
  const facts = () => t.a2a.blockedHandoffs(topic.id, bob.id);
  const held = facts()[0]!;
  const plugin = await registerTestNotifier(t, 'test-held-recovery');
  const request = { from: plugin.sender, viewerId: bob.id, memberId: pat.id, content: 'please handle the waiting plan' };
  assert.equal(t.a2a.claimBlockedHandoff(held.id, { ...request, visibility: [bob.id] }), undefined);
  const actual = t.a2a.claimBlockedHandoff(held.id, { ...request, visibility: [bob.id, pat.id, 'owner'] })!;
  assert.ok(actual);
  const m = t.messages.forMember(pat.id).get(actual.messageId)!;
  assert.deepEqual(m.visibility, [bob.id, pat.id]);
  assert.equal(m.thread, root.id);
  assert.ok(m.content.includes(request.content) && m.content.includes(held.content));
  assert.equal(t.messages.forMember('owner').get(actual.messageId), undefined);
  assert.deepEqual(facts()[0]!.receipts?.[pat.id], actual);
  assert.deepEqual(facts()[0]!.remaining, [kim.id]);
  assert.equal(t.a2a.blockedHandoffs(topic.id, kim.id)[0]!.receipts?.[pat.id], undefined);

  assert.throws(() => t.a2a.send({ ...source, content: 'another handoff' }), /未送达/);
  const pending = facts().find((h) => h.content === 'another handoff')!;
  t.a2a.resolveBlockedHandoff(pending.id, bob.id);
  assert.deepEqual(facts().find((h) => h.id === pending.id)?.remaining, [pat.id, kim.id]);
  t.a2a.resolveBlockedHandoff(pending.id, bob.id, kim.id);
  assert.deepEqual(facts().find((h) => h.id === pending.id)?.remaining, [pat.id]);
  const back = t.a2a.returnBlockedHandoff(pending.id, bob.id);
  assert.ok(back);
  assert.deepEqual(t.messages.get(back.messageId)?.to, [ann.id]);
  assert.deepEqual(t.a2a.returnBlockedHandoff(pending.id, bob.id), back);
  assert.equal(t.inbox('owner').length, 0);
});
