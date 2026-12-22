import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import type { TurnContext, TurnRecord } from '../src/core/a2a.ts';
import type { Message } from '../src/core/types.ts';
import type { Plugin } from '../src/runtime/runtime.ts';
import { Phase } from '../src/sdk/hooks.ts';
import { testHost, until } from './helpers.ts';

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
  const ended: { turn: TurnRecord; message?: Message; discardedReplyId?: string }[] = [];
  t.watchPush('turn.ended', (e) => ended.push(e as { turn: TurnRecord; message?: Message; discardedReplyId?: string }));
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
    await getJson<Message[]>(url + '/messages?summary=true'),
    (await getJson<{ messages: Message[] }>(url + '/state?from=1&summary=true')).messages,
  ]) {
    assert.equal(rows.length, 3);
    assert.equal(rows[0]?.content, content);
    assert.equal('receipts' in rows[0]!, false);
    assert.equal('silentHandled' in rows[0]!, false);
    assert.deepEqual(rows.slice(1).map((m) => m.content), ['', '']);
  }
  assert.ok(!t.messages.after(topicId, source.seq!, 'bystander').length);
  assert.equal(t.a2a.markRead(topicId, owner.id), 1);
  assert.deepEqual(counts()[0], [0, 0, []]);
  assert.deepEqual(inbox(), []);
  assert.equal(t.messages.page(topicId).length, 3, 'markRead alone never creates a reply');
  t.messages.remove(ended[0]!.turn.replyId, owner.id);
  const page = await getJson<Message[]>(url + '/messages?limit=1&from=1');
  assert.deepEqual(page.map((row) => row.id), [source.id]);
  assert.deepEqual(t.messages.page(topicId).map((m) => m.id), [source.id, ended[1]!.turn.replyId]);
});

test('a turn that ended without a stored reply stays listed and opens at the message it read', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const topicId = t.topics.create({ title: 'Older history' }).id;
  const url = `${t.host.url}/api/topics/${topicId}`;
  const { message: source } = t.a2a.send({ topicId, from: owner, targets: [ann.id], content: '!tool\n!say NO_REPLY\nplease look' });
  await until(() => !t.a2a.live(topicId).length && t.messages.page(topicId).length === 2, 'ann to read without replying');
  const reply = t.messages.page(topicId)[1]!;
  // Before replies were always stored, a quiet turn left no message row behind.
  const db = new DatabaseSync(join(t.home, 'hostlet.db'));
  db.prepare('DELETE FROM messages WHERE id = ?').run(reply.id);
  db.close();
  type Listed = { id: string; replyId: string; anchor: string | null };
  for (const path of ['/turns?summary=true', `/turns?summary=true&memberId=${ann.id}&withoutSession=true`, `/turns?summary=true&memberId=${ann.id}`]) {
    const listed = await getJson<Listed[]>(url + path);
    const turn = listed.find((item) => item.replyId === reply.id);
    if (path.includes('withoutSession') && !turn) continue;   // the echo client may report a session
    assert.ok(turn, path + ' keeps the turn');
    assert.equal(turn.anchor, source.id, path + ' opens at the message the turn read');
  }
  const detail = await getJson<Listed[]>(url + '/turns?detail=true&summary=true');
  assert.equal(detail.find((item) => item.replyId === reply.id)?.anchor, source.id);
  const state = await getJson<{ turns: Listed[] }>(url + '/state?from=1&summary=true');
  assert.equal(state.turns.find((item) => item.replyId === reply.id)?.anchor, source.id);
  // With its only source deleted the turn is still listed, but nothing is left to open.
  t.messages.remove(source.id, owner.id);
  const sessionId = (await getJson<(Listed & { sessionId: string | null })[]>(url + '/turns?summary=true'))
    .find((item) => item.replyId === reply.id)!.sessionId;
  const session = sessionId ? `&sessionId=${encodeURIComponent(sessionId)}` : '&withoutSession=true';
  for (const path of [`/turns?summary=true&memberId=${ann.id}${session}`, `/turns?detail=true&summary=true&memberId=${ann.id}${session}`]) {
    const turn = (await getJson<Listed[]>(url + path)).find((item) => item.replyId === reply.id);
    assert.ok(turn, path + ' keeps the turn');
    assert.equal(turn.anchor, null, path + ' gives no address once the source is deleted');
  }
});

test('a new session keeps the single background position and separates failed notices from silent receipts', async () => {
  const fixtures = testPlugins();
  const seenInits: TurnContext[] = [];
  const spyPlugin: Plugin = {
    name: 'opening-context-spy',
    start(ctx) {
      ctx.use({
        phase: Phase.TURN_INIT,
        handle(init) { seenInits.push(init); },
        get: () => ({ title: 'test opening context spy' }),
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
  const ownerView = await getJson<Message[]>(`${t.host.url}/api/topics/${topic.id}/messages`);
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
