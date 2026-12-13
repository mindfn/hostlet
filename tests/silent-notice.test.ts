import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TurnInit } from '../src/core/a2a.ts';
import type { Message } from '../src/core/types.ts';
import type { Events, Plugin } from '../src/runtime/runtime.ts';
import { testHost, until } from './helpers.ts';

type WireMessage = Message & { silentHandled?: true };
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

test('main-line operational notices become silentHandled only after all recipients finish without a visible reply, across pages and live events', async () => {
  const fixtures = testPlugins();
  const t = await testHost(undefined, [fixtures.plugin]);
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const bob = t.members.save({ name: 'Bob', handle: 'bob', adapter: 'echo' });
  const topic = t.topics.create({ title: 'silent-notice' });

  const endedEvents: Events['turn.ended'][] = [];
  const updatedEvents: Events['channel.updated'][] = [];
  const unwatchEnded = t.watchPush('turn.ended', (payload) => endedEvents.push(payload as Events['turn.ended']));
  const unwatchUpdated = t.watchPush('channel.updated', (payload) => updatedEvents.push(payload as Events['channel.updated']));

  const fetchList = (query = '') => getJson<WireMessage[]>(`${t.host.url}/api/topics/${topic.id}/messages${query}`);
  const fetchDetail = (id: string) => getJson<WireMessage>(`${t.host.url}/api/topics/${topic.id}/messages/${id}`);
  const fetchState = (from: number) => getJson<{ messages: WireMessage[] }>(`${t.host.url}/api/topics/${topic.id}/state?from=${from}`);

  // 1. Unread -> running -> NO_REPLY lifecycle + turn.ended SSE signal.
  t.a2a.hold(true);
  const { message: n1 } = t.a2a.send({
    topicId: topic.id,
    from: fixtures.notifier().sender,
    targets: [ann.id],
    content: '!slow 50\n!say NO_REPLY\n巡检 1：一切正常',
  });
  assert.equal((await fetchList()).find((m) => m.id === n1.id)?.silentHandled, undefined, 'unread notice is not silentHandled');
  assert.equal((await fetchDetail(n1.id)).silentHandled, undefined);
  assert.equal((await fetchState(1)).messages.find((m) => m.id === n1.id)?.silentHandled, undefined);

  t.a2a.hold(false);
  await until(() => t.a2a.live(topic.id).some((live) => live.memberId === ann.id && live.read.includes(n1.id)), 'ann turn to start reading n1');
  assert.equal((await fetchList()).find((m) => m.id === n1.id)?.silentHandled, undefined, 'notice being processed in a running turn is not silentHandled');

  await until(() => endedEvents.some((e) => e.turn.memberId === ann.id && e.discardedReplyId != null), 'ann silent turn to end');
  const firstEnd = endedEvents.find((e) => e.turn.memberId === ann.id && e.discardedReplyId != null)!;
  assert.deepEqual(firstEnd.silentHandled, [n1.id], 'silent turn.ended carries newly silentHandled notice id');
  assert.equal((await fetchList()).find((m) => m.id === n1.id)?.silentHandled, true, 'page marks silent notice');
  assert.equal((await fetchDetail(n1.id)).silentHandled, true, 'detail marks silent notice');
  assert.equal((await fetchState(1)).messages.find((m) => m.id === n1.id)?.silentHandled, true, 'state range marks silent notice');

  // 2. System notice with recipient collapses after NO_REPLY; system broadcast with to=[] never collapses.
  const { message: sysTargeted } = t.a2a.send({
    topicId: topic.id,
    from: { kind: 'system', id: 'ops' },
    targets: [ann.id],
    content: '!say NO_REPLY\n系统例行提示',
  });
  const { message: sysBroadcast } = t.a2a.send({
    topicId: topic.id,
    from: { kind: 'system', id: 'ops' },
    targets: [],
    content: '频道广播公告',
  });
  await until(() => endedEvents.some((e) => e.silentHandled?.includes(sysTargeted.id)), 'system targeted notice silent end');
  const afterSys = await fetchList();
  assert.equal(afterSys.find((m) => m.id === sysTargeted.id)?.silentHandled, true);
  assert.equal(afterSys.find((m) => m.id === sysBroadcast.id)?.silentHandled, undefined);

  // 3. Visible reply (even on a different page!) and failed reply never collapse the notice.
  const { message: nReplied } = t.a2a.send({
    topicId: topic.id,
    from: fixtures.notifier().sender,
    targets: [ann.id],
    content: '!say 已处理完成\n需要汇报的巡检',
  });
  await until(() => t.messages.page(topic.id).some((m) => m.read.includes(nReplied.id)), 'visible reply to nReplied');
  const replyMsg = t.messages.page(topic.id).find((m) => m.read.includes(nReplied.id))!;
  const singleNoticePage = await fetchList(`?view=timeline&before=${replyMsg.seq!}&limit=1`);
  assert.equal(singleNoticePage.length, 1);
  assert.equal(singleNoticePage[0]!.id, nReplied.id);
  assert.equal(singleNoticePage[0]!.silentHandled, undefined, 'cross-page visible reply prevents false silentHandled');

  const { message: nFailed } = t.a2a.send({
    topicId: topic.id,
    from: fixtures.notifier().sender,
    targets: [ann.id],
    content: '!fail\n失败巡检',
  });
  await until(() => t.messages.page(topic.id).some((m) => m.status === 'failed' && !m.read.length && t.a2a.turns(topic.id).some((turn) => turn.replyId === m.id && turn.trace?.delivered.includes(nFailed.id))), 'failed reply to nFailed');
  assert.equal((await fetchDetail(nFailed.id)).silentHandled, undefined, 'failed reply never collapses notice');

  // 4. Cards, conversational senders (owner, external IM connector) and in-floor notices never collapse.
  // Queue all four before Ann wakes. Otherwise the first send opens a turn at once, and the rest are appended to it
  // whenever it is dispatched before their append input is ready; the echo client then answers the append aloud.
  t.a2a.hold(true);
  const { message: nCard } = t.a2a.send({
    topicId: topic.id,
    from: fixtures.notifier().sender,
    targets: [ann.id],
    content: '!say NO_REPLY\n一张卡片',
    parts: [{ type: 'card', kind: 'demo', ask: 'card-1', title: '确认卡', rev: 1, state: 'pending' }],
  });
  const { message: mOwner } = t.a2a.send({
    topicId: topic.id,
    from: owner,
    targets: [ann.id],
    content: '!say NO_REPLY\n机主发的主线消息',
  });
  const { message: mBridge } = t.a2a.send({
    topicId: topic.id,
    from: fixtures.bridge().sender,
    targets: [ann.id],
    content: '!say NO_REPLY\n外部真人经连接器发来的消息',
  });
  // Historical in-floor operational notice (thread !== null).
  const nInFloor = t.messages.publish({
    topicId: topic.id,
    from: fixtures.notifier().sender,
    to: [ann.id],
    replyTo: mOwner.id,
    content: '!say NO_REPLY\n历史楼内通知',
  });
  const specialIds = [nCard.id, mOwner.id, mBridge.id, nInFloor.id];
  t.a2a.hold(false);
  await until(() => t.a2a.unread(topic.id).length === 0 && t.a2a.live(topic.id).length === 0
    && specialIds.every((id) => endedEvents.some((e) => e.discardedReplyId != null && e.turn.silent?.read.includes(id))),
    'all four non-collapsible messages read silently');
  const afterSpecial = await fetchList();
  assert.equal(afterSpecial.find((m) => m.id === nCard.id)?.silentHandled, undefined, 'cards never collapse');
  assert.equal(afterSpecial.find((m) => m.id === mOwner.id)?.silentHandled, undefined, 'owner messages never collapse');
  assert.equal(afterSpecial.find((m) => m.id === mBridge.id)?.silentHandled, undefined, 'external IM connector messages never collapse');
  assert.equal(afterSpecial.find((m) => m.id === nInFloor.id)?.silentHandled, undefined, 'in-floor notices never collapse');

  // 5. Multi-recipient notice collapses only once every recipient has read it without replying.
  t.a2a.hold(true);
  const { message: nMulti } = t.a2a.send({
    topicId: topic.id,
    from: fixtures.notifier().sender,
    targets: [ann.id, bob.id],
    content: '双收件人通知',
  });
  t.a2a.markRead(topic.id, ann.id, nMulti.id);
  assert.equal((await fetchDetail(nMulti.id)).silentHandled, undefined, 'still unread by bob');
  t.a2a.markRead(topic.id, bob.id, nMulti.id);
  assert.equal((await fetchDetail(nMulti.id)).silentHandled, true, 'all recipients read without reply');
  assert.ok(updatedEvents.some((e) => e.silentHandled?.includes(nMulti.id)), 'markRead pushes silentHandled on channel.updated');

  // 6. A later reply referencing a previously silentHandled notice clears its silentHandled flag.
  t.messages.publish({
    topicId: topic.id,
    from: owner,
    replyTo: nMulti.id,
    content: '补充跟进这条通知',
  });
  assert.equal((await fetchDetail(nMulti.id)).silentHandled, undefined, 'replying to a silent notice clears silentHandled');

  unwatchEnded();
  unwatchUpdated();
  await t.close();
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
  await until(() => t.a2a.turns(topic.id).some((turn) => turn.endedAt != null && turn.silent?.read.includes(bridgeMsg.id)), 'bridge silent turn');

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
    await until(() => t.a2a.turns(topic.id).some((turn) => turn.endedAt != null && turn.silent?.read.includes(message.id)), `silent notice #${i}`);
  }

  // 4. Multi-recipient notice [ann, owner]: ann read silently, owner still unread -> skipped in ann's openingContext, NOT collapsed in owner's console.
  const { message: multiWithOwner } = t.a2a.send({
    topicId: topic.id,
    from: fixtures.notifier().sender,
    targets: [ann.id, owner.id],
    content: '!say NO_REPLY\n同时抄送机主的巡检通知',
  });
  await until(() => t.a2a.turns(topic.id).some((turn) => turn.endedAt != null && turn.silent?.read.includes(multiWithOwner.id)), 'multi notice silent turn');
  const ownerView = await getJson<WireMessage[]>(`${t.host.url}/api/topics/${topic.id}/messages`);
  assert.equal(ownerView.find((m) => m.id === multiWithOwner.id)?.silentHandled, undefined, 'owner has not marked multiWithOwner read yet');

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
