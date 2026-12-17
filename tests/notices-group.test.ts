import assert from 'node:assert/strict';
import test from 'node:test';
import { ltext, type Notice, type NoticeAction } from '../src/sdk/index.ts';
import { testHost } from './helpers.ts';

const annSender = { kind: 'member' as const, id: 'ann' };
const bobSender = { kind: 'member' as const, id: 'bob' };
const sysSender = { kind: 'system' as const, id: 'system' };

test('Notice.group persists across restart, supports atomic per-group clear with notice.dismissed, and composes cleanly with removeKey and mute', async (ctx) => {
  let t = await testHost();
  ctx.after(() => t.close());

  const notices = t.host.runtime.get('notices');
  const dismissed: string[][] = [];
  t.host.runtime._listen('notice.dismissed', (event) => {
    dismissed.push((event as { notices: readonly Notice[] }).notices.map((one) => one.id));
  });

  const groupActions: NoticeAction[] = [
    { label: '暂停成员', method: 'POST', path: '/api/plugins/member-health/ann/pause', danger: true },
  ];
  const a1 = notices.add({
    key: 'alerts:reply_1',
    from: annSender,
    text: '主题 A 失败：额度不足',
    open: 'chat-topA/reply_1',
    actions: [{ label: '重试', method: 'POST', path: '/api/topics/topA/turns/reply_1/retry' }],
    group: {
      key: 'alerts:ann',
      title: 'Ann 遇到异常',
      titleI18n: ltext('host.system'),
      actions: groupActions,
    },
  });
  const a2 = notices.add({
    key: 'alerts:reply_2',
    from: annSender,
    text: '主题 B 失败：额度不足',
    open: 'chat-topB/reply_2',
    actions: [{ label: '重试', method: 'POST', path: '/api/topics/topB/turns/reply_2/retry' }],
    group: {
      key: 'alerts:ann',
      title: 'Ann 遇到异常',
      titleI18n: ltext('host.system'),
      actions: groupActions,
    },
  });
  const b1 = notices.add({
    key: 'alerts:reply_3',
    from: bobSender,
    text: '主题 C 失败：连接超时',
    group: { key: 'alerts:bob', title: 'Bob 遇到异常' },
  });
  const plain = notices.add({
    key: 'system.banner',
    from: sysSender,
    text: '系统维护提示',
  });

  // GET /api/notices preserves structured group metadata alongside muteCategory.
  const listed = await (await fetch(t.host.url + '/api/notices')).json() as (Notice & { muteCategory?: string })[];
  const listedA1 = listed.find((n) => n.id === a1.id);
  assert.equal(listedA1?.group?.key, 'alerts:ann');
  assert.equal(listedA1?.group?.title, 'Ann 遇到异常');
  assert.deepEqual(listedA1?.group?.actions, groupActions);
  assert.equal(listedA1?.muteCategory, 'alerts:');

  // Group metadata survives a full host restart.
  const home = t.home;
  await t.close(true);
  t = await testHost(home);
  const dismissedAfterRestart: string[][] = [];
  t.host.runtime._listen('notice.dismissed', (event) => {
    dismissedAfterRestart.push((event as { notices: readonly Notice[] }).notices.map((one) => one.id));
  });
  const afterRestart = await (await fetch(t.host.url + '/api/notices')).json() as Notice[];
  assert.equal(afterRestart.find((n) => n.id === a1.id)?.group?.key, 'alerts:ann');
  assert.deepEqual(afterRestart.find((n) => n.id === a2.id)?.group?.actions, groupActions);

  // Producer removeKey withdraws only one notice from the group without touching siblings or emitting notice.dismissed.
  t.host.runtime.get('notices').removeKey('alerts:reply_1');
  assert.deepEqual(dismissedAfterRestart, []);
  assert.deepEqual(t.host.runtime.get('notices').list().map((n) => n.id), [a2.id, b1.id, plain.id]);

  // Add another notice to Ann's group, then clear only Ann's group via DELETE /api/notices?group=...
  const a3 = t.host.runtime.get('notices').add({
    key: 'alerts:reply_4',
    from: annSender,
    text: '主题 D 失败：额度不足',
    group: { key: 'alerts:ann', title: 'Ann 遇到异常' },
  });
  const noop = await fetch(t.host.url + '/api/notices?group=missing%3Agroup', { method: 'DELETE' });
  assert.equal(noop.status, 200);
  assert.deepEqual(dismissedAfterRestart, []);

  const clearAnn = await fetch(t.host.url + '/api/notices?group=' + encodeURIComponent('alerts:ann'), { method: 'DELETE' });
  assert.equal(clearAnn.status, 200);
  assert.deepEqual(dismissedAfterRestart, [[a2.id, a3.id]]);
  assert.deepEqual(t.host.runtime.get('notices').list().map((n) => n.id), [b1.id, plain.id]);

  // DELETE /api/notices without group still clears all remaining notices.
  const clearAll = await fetch(t.host.url + '/api/notices', { method: 'DELETE' });
  assert.equal(clearAll.status, 200);
  assert.deepEqual(dismissedAfterRestart, [[a2.id, a3.id], [b1.id, plain.id]]);
  assert.deepEqual(t.host.runtime.get('notices').list(), []);

  // Item mute blocks only one key in a group; siblings in the same group still arrive.
  const g1 = t.host.runtime.get('notices').add({ key: 'github:pr:r#1', from: sysSender, text: 'PR #1', group: { key: 'github:r' } });
  const g2 = t.host.runtime.get('notices').add({ key: 'github:pr:r#2', from: sysSender, text: 'PR #2', group: { key: 'github:r' } });
  const muteItem = await fetch(t.host.url + `/api/notices/${g1.id}/mute`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ scope: 'item' }),
  });
  assert.equal(muteItem.status, 200);
  assert.deepEqual(t.host.runtime.get('notices').list().map((n) => n.id), [g2.id]);
  t.host.runtime.get('notices').add({ key: 'github:pr:r#1', from: sysSender, text: 'PR #1 again', group: { key: 'github:r' } });
  const g3 = t.host.runtime.get('notices').add({ key: 'github:pr:r#3', from: sysSender, text: 'PR #3', group: { key: 'github:r' } });
  assert.deepEqual(t.host.runtime.get('notices').list().map((n) => n.id), [g2.id, g3.id]);
});
