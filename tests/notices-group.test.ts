import assert from 'node:assert/strict';
import test from 'node:test';
import type { Notice } from '../src/sdk/index.ts';
import { testHost } from './helpers.ts';

const annSender = { kind: 'member' as const, id: 'ann' };
const bobSender = { kind: 'member' as const, id: 'bob' };
const sysSender = { kind: 'system' as const, id: 'system' };

test('Notice.group persists across restart, supports atomic per-group clear with notice.dismissed, and composes cleanly with removeKey and mute', async (ctx) => {
  let t = await testHost();
  ctx.after(() => t.close());

  const notices = t.host.runtime.get('notices');
  const a1 = notices.add({
    key: 'alerts:reply_1',
    group: 'alerts:ann',
    from: annSender,
    text: '主题 A 失败：额度不足',
    open: 'chat-topA/reply_1',
    actions: [{ label: '重试', method: 'POST', path: '/api/topics/topA/turns/reply_1/retry' }],
  });
  const a2 = notices.add({
    key: 'alerts:reply_2',
    group: 'alerts:ann',
    from: annSender,
    text: '主题 B 失败：额度不足',
    open: 'chat-topB/reply_2',
    actions: [{ label: '重试', method: 'POST', path: '/api/topics/topB/turns/reply_2/retry' }],
  });
  const b1 = notices.add({
    key: 'alerts:reply_3',
    group: 'alerts:bob',
    from: bobSender,
    text: '主题 C 失败：连接超时',
  });
  const plain = notices.add({
    key: 'system.banner',
    from: sysSender,
    text: '系统维护提示',
  });

  // GET /api/notices preserves group key alongside muteCategory.
  const listed = await (await fetch(t.host.url + '/api/notices')).json() as (Notice & { muteCategory?: string })[];
  const listedA1 = listed.find((n) => n.id === a1.id);
  assert.equal(listedA1?.group, 'alerts:ann');
  assert.equal(listedA1?.muteCategory, 'alerts:');

  // Group key survives a full host restart.
  const home = t.home;
  await t.close(true);
  t = await testHost(home);
  const dismissedAfterRestart: string[][] = [];
  t.host.runtime._listen('notice.dismissed', (event) => {
    dismissedAfterRestart.push((event as { notices: readonly Notice[] }).notices.map((one) => one.id));
  });
  const afterRestart = await (await fetch(t.host.url + '/api/notices')).json() as Notice[];
  assert.equal(afterRestart.find((n) => n.id === a1.id)?.group, 'alerts:ann');
  assert.equal(afterRestart.find((n) => n.id === a2.id)?.group, 'alerts:ann');

  // Producer removeKey withdraws only one notice from the group without touching siblings or emitting notice.dismissed.
  t.host.runtime.get('notices').removeKey('alerts:reply_1');
  assert.deepEqual(dismissedAfterRestart, []);
  assert.deepEqual(t.host.runtime.get('notices').list().map((n) => n.id), [a2.id, b1.id, plain.id]);

  // Add another notice to Ann's group, then clear only Ann's group via DELETE /api/notices?group=...
  const a3 = t.host.runtime.get('notices').add({
    key: 'alerts:reply_4',
    group: 'alerts:ann',
    from: annSender,
    text: '主题 D 失败：额度不足',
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
  const g1 = t.host.runtime.get('notices').add({ key: 'github:pr:r#1', group: 'github:r', from: sysSender, text: 'PR #1' });
  const g2 = t.host.runtime.get('notices').add({ key: 'github:pr:r#2', group: 'github:r', from: sysSender, text: 'PR #2' });
  const muteItem = await fetch(t.host.url + `/api/notices/${g1.id}/mute`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ scope: 'item' }),
  });
  assert.equal(muteItem.status, 200);
  assert.deepEqual(t.host.runtime.get('notices').list().map((n) => n.id), [g2.id]);
  t.host.runtime.get('notices').add({ key: 'github:pr:r#1', group: 'github:r', from: sysSender, text: 'PR #1 again' });
  const g3 = t.host.runtime.get('notices').add({ key: 'github:pr:r#3', group: 'github:r', from: sysSender, text: 'PR #3' });
  assert.deepEqual(t.host.runtime.get('notices').list().map((n) => n.id), [g2.id, g3.id]);
});

test('refreshing only an actionable notice\'s actions keeps its time and place; any other change is a new version', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  const notices = t.host.runtime.get('notices');
  const base = { from: sysSender, text: 'Check progress', open: 'members' };
  const keys = () => notices.list().map(({ key }) => key).filter((key) => key?.startsWith('sample:'));

  const a = notices.add({ ...base, key: 'sample:A', actions: [{ label: 'open A', open: 'system' }] });
  notices.add({ ...base, key: 'sample:B', text: 'Newer B' });
  const refreshed = notices.add({ ...base, key: 'sample:A', actions: [{ label: 'open A again', open: 'system' }] });
  assert.equal(refreshed.at, a.at);
  assert.deepEqual(keys(), ['sample:A', 'sample:B'], 'the refreshed notice stays where it was');

  // An informational notice that gains actions is a new version: removing the version that was shown leaves it.
  const shown = notices.add({ ...base, key: 'sample:info' });
  const current = notices.add({ ...base, key: 'sample:info', actions: [{ label: 'Open settings', open: 'system' }] });
  assert.ok(current.at > shown.at);
  assert.equal((await fetch(`${t.host.url}/api/notices/${shown.id}?at=${shown.at}`, { method: 'DELETE' })).status, 200);
  assert.equal(notices.list().find(({ id }) => id === current.id)?.actions?.length, 1);

  // Group actions alone do not make a notice a task (the inbox still clears it once opened): gaining its own
  // actions is a new version too.
  const grouped = notices.add({ ...base, key: 'sample:grouped', group: 'sample', groupActions: [{ label: 'Open all', open: 'system' }] });
  const task = notices.add({ ...base, key: 'sample:grouped', group: 'sample', groupActions: [{ label: 'Open all', open: 'system' }],
    actions: [{ label: 'Open one', open: 'system' }] });
  assert.ok(task.at > grouped.at);
  notices.remove(grouped.id, grouped.at);
  assert.ok(notices.list().some(({ id }) => id === task.id));
});
