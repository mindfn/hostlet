import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TurnInit } from '../src/core/a2a.ts';
import type { Message } from '../src/core/types.ts';
import type { Events, Plugin } from '../src/runtime/runtime.ts';
import { testHost, until } from './helpers.ts';

type WireMessage = Message & { receipts?: Message[] };
const owner = { kind: 'member', id: 'owner' } as const;

async function getJson<T>(url: string): Promise<T> {
  const response = await fetch(url);
  assert.equal(response.status, 200);
  return await response.json() as T;
}

function testPlugins() {
  let notifierMember!: ReturnType<import('../src/core/members.ts').Members['register']>;
  let bridgeMember!: ReturnType<import('../src/core/members.ts').Members['register']>;
  const plugin: Plugin = {
    name: 'silent-notice-fixtures',
    needs: ['members'],
    start(ctx) {
      const members = ctx.get('members');
      notifierMember = members.register(ctx, {
        namespace: 'notifier',
        name: '巡检插件',
        handle: 'notifier',
        needsHandling: true,
      });
      bridgeMember = members.register(ctx, {
        namespace: 'bridge',
        name: '外部连接器',
        handle: 'bridge',
        needsHandling: true,
        async receive() {},
      });
    },
  };
  return { plugin, notifier: () => notifierMember, bridge: () => bridgeMember };
}

test('notifications keep their body and get one empty reply per reading turn, with no additional unread or inbox items', async (ctx) => {
  const fixtures = testPlugins();
  const t = await testHost(undefined, [fixtures.plugin]);
  ctx.after(() => t.close());
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const bob = t.members.save({ name: 'Bob', handle: 'bob', adapter: 'echo' });
  const topicId = t.topics.create({ title: 'PR updates' }).id;
  const url = `${t.host.url}/api/topics/${topicId}`;
  const ended: Events['turn.ended'][] = [];
  t.watchPush('turn.ended', (e) => ended.push(e as Events['turn.ended']));
  t.a2a.hold(true);
  const content = '!tool\n!say NO_REPLY\nGitHub PR #330 更新\n第二行详情';
  const { message: source } = t.a2a.send({ topicId, from: fixtures.notifier().sender, targets: [ann.id, bob.id, owner.id], content });
  const counts = () => [owner.id, 'bystander'].map((id) => [
    t.a2a.unreadCount(topicId, id), t.a2a.unreadCounts(id).get(topicId) ?? 0,
    t.a2a.pending({ topicId, memberId: id }).map((u) => u.messageId),
  ]);
  const inbox = () => t.inbox(owner.id).map((m) => m.messageId);
  const before = counts();
  assert.deepEqual(inbox(), [source.id]);
  assert.deepEqual(before[0], [1, 1, [source.id]]);
  t.a2a.hold(false);
  await until(() => ended.length === 2, 'two acknowledgements');
  assert.deepEqual(counts(), before);
  assert.deepEqual(inbox(), [source.id]);
  assert.deepEqual(t.a2a.unread(topicId).map((u) => u.messageId), [source.id]);
  for (const { turn, message, discardedReplyId } of ended) {
    assert.equal(turn.status, 'completed');
    assert.equal(message?.id, turn.replyId);
    assert.equal(message?.turnId, turn.id);
    assert.equal(discardedReplyId, undefined);
    assert.equal(message?.thread, null, 'ordinary plugin notices keep their main-line destination');
    assert.equal(message?.content, '');
    assert.deepEqual(message?.read, [source.id]);
    assert.deepEqual(message?.to, []);
    assert.equal(message?.steps?.tools, 1);
  }
  for (const rows of [
    await getJson<WireMessage[]>(url + '/messages?summary=true'),
    (await getJson<{ messages: WireMessage[] }>(url + '/state?from=1&summary=true')).messages,
  ]) {
    assert.equal(rows.length, 3);
    assert.equal(rows[0]?.content, content);
    assert.equal(rows[0]?.receipts, undefined);
    assert.equal('silentHandled' in rows[0]!, false);
    assert.deepEqual(rows.slice(1).map((m) => m.content), ['', '']);
  }
  assert.ok(!t.messages.after(topicId, source.seq!, 'bystander').length);
  assert.equal(t.a2a.markRead(topicId, owner.id), 1);
  assert.deepEqual(counts()[0], [0, 0, []]);
  assert.deepEqual(inbox(), []);
  assert.equal(t.messages.page(topicId).length, 3, 'markRead alone never creates a reply');
  t.messages.remove(ended[0]!.turn.replyId, owner.id);
  const page = await getJson<WireMessage[]>(url + '/messages?limit=1&from=1');
  assert.equal(page[0]?.receipts, undefined, 'neither a tombstone nor an off-page reply generates a second receipt');
});

test('unpositioned reads use the visible source page and the original trace without writing to history', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  const topicId = t.topics.create({ title: 'historical reads' }).id;
  const input = t.messages.publish({ topicId, from: owner, content: 'FYI' });
  const privateInput = t.messages.publish({ topicId, from: owner, content: 'scoped', visibility: ['private'] });
  const db = t.host.runtime.get('store').db;
  const insert = db.prepare(`INSERT INTO a2a_turns (id, topic_id, member_id, status, origin, reply_id, started_at, ended_at, trace)
    VALUES (?, ?, 'helper', 'completed', 'host', ?, 10, 20, ?)`);
  for (const read of [[input.id], [input.id, privateInput.id]]) {
    insert.run('turn_' + read.length, topicId, 'msg_' + read.length, JSON.stringify({
      read, delivered: read, deferred: [], preview: { content: '', steps: { count: 115, tools: 85, failed: 0 } },
    }));
  }
  const url = `${t.host.url}/api/topics/${topicId}`;
  for (const rows of [
    await getJson<WireMessage[]>(url + '/messages?view=floors&limit=1&summary=true'),
    (await getJson<{ messages: WireMessage[] }>(url + '/state?from=1&summary=true')).messages,
  ]) {
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.receipts?.length, 1);
    const receipt = rows[0]!.receipts![0]!;
    assert.equal(receipt.content, '');
    assert.equal(receipt.turnId, 'turn_1');
    assert.equal(receipt.id, 'msg_1');
    assert.equal(receipt.steps?.count, 115);
    assert.equal(receipt.thread, input.id);
    assert.deepEqual(receipt.read, [input.id]);
    assert.equal(receipt.seq, null);
  }
  const turns = await getJson<{ reply?: Message }[]>(url + '/turns?summary=true');
  assert.equal(turns.length, 1);
  assert.equal(turns[0]?.reply?.read[0], input.id);
  assert.equal(turns[0]?.reply?.id, 'msg_1');
  assert.equal(t.messages.lastSeq(topicId), 2);
  assert.equal(t.messages.stored('msg_1'), undefined);
  insert.run('turn_unlinked', topicId, 'msg_unlinked', '{}');
  const unlinked = t.a2a.turns(topicId, { turnId: 'turn_unlinked', summary: true })[0]!;
  assert.equal(unlinked.reply, undefined, 'no receipt without a recorded input');
  assert.deepEqual(unlinked.trace?.read, []);
});

test('a new session keeps the single background position and separates failed notices from silent receipts', async () => {
  const fixtures = testPlugins();
  const seenInits: TurnInit[] = [];
  const spyPlugin: Plugin = {
    name: 'opening-context-spy',
    start(ctx) {
      ctx.hook('turn.init', (init) => {
        seenInits.push(init);
        return '';
      });
    },
  };
  const t = await testHost(undefined, [fixtures.plugin, spyPlugin]);
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const topic = t.topics.create({ title: 'opening-context-clean' });

  // An earlier public post accompanies the first connector input once.
  const earlyOwner = t.messages.publish({
    topicId: topic.id,
    from: owner,
    to: [],
    content: '早期背景：关键锚点 ALPHA',
  });

  // 2. External human connector message answered with NO_REPLY.
  const { message: bridgeMsg } = t.a2a.send({
    topicId: topic.id,
    from: fixtures.bridge().sender,
    targets: [ann.id],
    content: '!say NO_REPLY\n外部真人消息 BETA',
  });
  await until(() => t.a2a.turns(topic.id).some((turn) => turn.endedAt != null && turn.trace?.read.includes(bridgeMsg.id)), 'bridge silent turn');

  // 3. Four old operational notices to ann handled silently (must all be skipped in openingContext).
  const silentNoticeIds: string[] = [];
  for (let i = 1; i <= 4; i++) {
    const { message } = t.a2a.send({
      topicId: topic.id,
      from: fixtures.notifier().sender,
      targets: [ann.id],
      content: `!say NO_REPLY\n例行巡检 #${i}`,
    });
    silentNoticeIds.push(message.id);
    await until(() => t.a2a.turns(topic.id).some((turn) => turn.endedAt != null && turn.trace?.read.includes(message.id)), `silent notice #${i}`);
  }

  // 4. Multi-recipient notice [ann, owner]: ann read silently, owner still unread -> skipped in ann's openingContext, NOT collapsed in owner's console.
  const { message: multiWithOwner } = t.a2a.send({
    topicId: topic.id,
    from: fixtures.notifier().sender,
    targets: [ann.id, owner.id],
    content: '!say NO_REPLY\n同时抄送机主的巡检通知',
  });
  await until(() => t.a2a.turns(topic.id).some((turn) => turn.endedAt != null && turn.trace?.read.includes(multiWithOwner.id)), 'multi notice silent turn');
  const ownerView = await getJson<WireMessage[]>(`${t.host.url}/api/topics/${topic.id}/messages`);
  assert.equal(ownerView.find((m) => m.id === multiWithOwner.id)?.content, multiWithOwner.content);

  // A failed operational input stays unsettled without becoming background.
  const { message: failedNotice } = t.a2a.send({
    topicId: topic.id,
    from: fixtures.notifier().sender,
    targets: [ann.id],
    content: '!fail\n异常巡检 GAMMA',
  });
  await until(() => t.messages.page(topic.id).some((m) => m.status === 'failed' && !m.read.length && t.a2a.turns(topic.id).some((turn) => turn.replyId === m.id && turn.trace?.delivered.includes(failedNotice.id))), 'failed notice turn');

  assert.ok(seenInits.some((init) => init.addressed.includes(bridgeMsg.id) && init.messages.some(({ id }) => id === earlyOwner.id)));
  assert.ok(t.a2a.pending({ topicId: topic.id, memberId: ann.id }).some(({ messageId }) => messageId === failedNotice.id));
  const newPublic = t.messages.publish({ topicId: topic.id, from: owner, to: [], content: 'current public background' });
  // Seal/reset ann's session so the next message starts a brand-new opening session.
  await t.instances.seal(topic.id, ann.id);
  seenInits.length = 0;

  const { message: wakeMsg } = t.a2a.send({
    topicId: topic.id,
    from: owner,
    targets: [ann.id],
    content: '!say 已收到开场\n请汇报当前状态',
  });
  await until(() => t.messages.page(topic.id).some((m) => m.replyTo === wakeMsg.id && m.status === 'completed'), 'opening reply after reset');

  const openingInit = seenInits.find((init) => init.opening);
  assert.ok(openingInit, 'expected an opening turn.init');
  const recentIds = openingInit.messages.map((m) => m.id).filter((id) => !openingInit.addressed.includes(id));
  for (const id of [...silentNoticeIds, multiWithOwner.id]) {
    assert.equal(recentIds.includes(id), false, `silent notice ${id} should be skipped from openingContext`);
  }
  assert.deepEqual(recentIds, [newPublic.id], 'old background and attempted deliveries stay out of the current public window');
  assert.equal(openingInit.skipped, undefined);
  await t.close();
});
