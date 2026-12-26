import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { migrateNoticeGroups } from '../scripts/migrate-notice-groups.ts';
import type { Notice, NoticeMute } from '../src/core/notices.ts';
import { testDirectory, testHost } from './helpers.ts';

const annSender = { kind: 'member' as const, id: 'ann' };
const bobSender = { kind: 'member' as const, id: 'bob' };
const sysSender = { kind: 'system' as const, id: 'system' };

test('host startup normalizes legacy string groups and writes the structured notices file back', async (ctx) => {
  const home = testDirectory('legacy-notice-groups-');
  mkdirSync(join(home, 'plugins', 'notices'), { recursive: true });
  const noticesFile = join(home, 'plugins', 'notices', 'notices.json');
  const groupActions = [{ label: '打开更新页', open: 'plugins/kimi' }];
  writeFileSync(noticesFile, JSON.stringify([
    {
      id: 'ntc_legacy', key: 'client-update:kimi', group: 'client-update', groupActions,
      from: sysSender, text: 'Kimi 有新版本', at: 1,
    },
    { id: 'ntc_custom', key: 'custom:one', group: 'custom-batch', from: sysSender, text: '自定义', at: 2 },
  ], null, 2));

  let t = await testHost(home);
  ctx.after(() => t.close());
  const notices = t.host.runtime.get('notices').list();
  assert.deepEqual(notices[0]!.group, {
    key: 'client-update', title: '客户端更新', titleI18n: { key: 'host.notice.groups.clientUpdate' }, actions: groupActions,
  });
  assert.equal(Object.hasOwn(notices[0]!, 'groupActions'), false);
  assert.deepEqual(notices[1]!.group, { key: 'custom-batch', title: 'custom-batch' });

  const persisted = JSON.parse(readFileSync(noticesFile, 'utf8')) as Record<string, unknown>[];
  assert.deepEqual(persisted[0]!.group, notices[0]!.group);
  assert.equal(Object.hasOwn(persisted[0]!, 'groupActions'), false);

  await t.close(true);
  t = await testHost(home);
  assert.deepEqual(t.host.runtime.get('notices').list(), notices);
});

test('Notice.group persists across restart, supports atomic per-group clear with notice.dismissed, and composes cleanly with removeKey and mute', async (ctx) => {
  let t = await testHost();
  ctx.after(() => t.close());

  const notices = t.host.runtime.get('notices');
  const annGroup = { key: 'alerts:ann', title: 'Ann · 告警' };
  const bobGroup = { key: 'alerts:bob', title: 'Bob · 告警' };
  const a1 = notices.add({
    key: 'alerts:reply_1',
    group: annGroup,
    from: annSender,
    text: '主题 A 失败：额度不足',
    open: 'chat-topA/reply_1',
    actions: [{ label: '重试', method: 'POST', path: '/api/topics/topA/turns/reply_1/retry' }],
  });
  const a2 = notices.add({
    key: 'alerts:reply_2',
    group: annGroup,
    from: annSender,
    text: '主题 B 失败：额度不足',
    open: 'chat-topB/reply_2',
    actions: [{ label: '重试', method: 'POST', path: '/api/topics/topB/turns/reply_2/retry' }],
  });
  const b1 = notices.add({
    key: 'alerts:reply_3',
    group: bobGroup,
    from: bobSender,
    text: '主题 C 失败：连接超时',
  });
  const plain = notices.add({
    key: 'system.banner',
    from: sysSender,
    text: '系统维护提示',
  });

  // GET /api/notices preserves structured group alongside muteCategory.
  const listed = await (await fetch(t.host.url + '/api/notices')).json() as (Notice & { muteCategory?: string })[];
  const listedA1 = listed.find((n) => n.id === a1.id);
  assert.deepEqual(listedA1?.group, annGroup);
  assert.equal(listedA1?.muteCategory, 'alerts:');

  // Structured group survives a full host restart.
  const home = t.home;
  await t.close(true);
  t = await testHost(home);
  const dismissedAfterRestart: string[][] = [];
  t.host.runtime._listen('notice.dismissed', (event) => {
    dismissedAfterRestart.push((event as { notices: readonly Notice[] }).notices.map((one) => one.id));
  });
  const afterRestart = await (await fetch(t.host.url + '/api/notices')).json() as Notice[];
  assert.deepEqual(afterRestart.find((n) => n.id === a1.id)?.group, annGroup);
  assert.deepEqual(afterRestart.find((n) => n.id === a2.id)?.group, annGroup);

  // Producer removeKey withdraws only one notice from the group without touching siblings or emitting notice.dismissed.
  t.host.runtime.get('notices').removeKey('alerts:reply_1');
  assert.deepEqual(dismissedAfterRestart, []);
  assert.deepEqual(t.host.runtime.get('notices').list().map((n) => n.id), [a2.id, b1.id, plain.id]);

  // Add another notice to Ann's group, then clear only Ann's group via DELETE /api/notices?group=...
  const a3 = t.host.runtime.get('notices').add({
    key: 'alerts:reply_4',
    group: annGroup,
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
  const repoGroup = { key: 'github:r', title: '仓库动态' };
  const g1 = t.host.runtime.get('notices').add({ key: 'github:pr:r#1', group: repoGroup, from: sysSender, text: 'PR #1' });
  const g2 = t.host.runtime.get('notices').add({ key: 'github:pr:r#2', group: repoGroup, from: sysSender, text: 'PR #2' });
  const muteItem = await fetch(t.host.url + `/api/notices/${g1.id}/mute`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ scope: 'item' }),
  });
  assert.equal(muteItem.status, 200);
  assert.deepEqual(t.host.runtime.get('notices').list().map((n) => n.id), [g2.id]);
  t.host.runtime.get('notices').add({ key: 'github:pr:r#1', group: repoGroup, from: sysSender, text: 'PR #1 again' });
  const g3 = t.host.runtime.get('notices').add({ key: 'github:pr:r#3', group: repoGroup, from: sysSender, text: 'PR #3' });
  assert.deepEqual(t.host.runtime.get('notices').list().map((n) => n.id), [g2.id, g3.id]);

  // Category mute matching group.key uses group.title/titleI18n as rule label; item mute keeps notice text.
  const cu1 = t.host.runtime.get('notices').add({
    key: 'client-update:kimi',
    group: { key: 'client-update', title: '客户端更新', titleI18n: { key: 'host.notice.groups.clientUpdate' } },
    from: { kind: 'system', id: 'adapter-kimi' },
    text: 'Kimi 有新版本：2.10.2 → 2.11.0',
  });
  const muteCat = await fetch(t.host.url + `/api/notices/${cu1.id}/mute`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ scope: 'category' }),
  });
  assert.equal(muteCat.status, 200);
  const catRule = await muteCat.json() as NoticeMute;
  assert.equal(catRule.key, 'client-update:');
  assert.equal(catRule.label, '客户端更新');
  assert.deepEqual(catRule.i18n, { key: 'host.notice.groups.clientUpdate' });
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
  const grouped = notices.add({ ...base, key: 'sample:grouped', group: { key: 'sample', title: 'Sample', actions: [{ label: 'Open all', open: 'system' }] } });
  const task = notices.add({ ...base, key: 'sample:grouped', group: { key: 'sample', title: 'Sample', actions: [{ label: 'Open all', open: 'system' }] },
    actions: [{ label: 'Open one', open: 'system' }] });
  assert.ok(task.at > grouped.at);
  notices.remove(grouped.id, grouped.at);
  assert.ok(notices.list().some(({ id }) => id === task.id));
});

test('offline migrate-notice-groups script previews, backs up, converts legacy string groups and groupActions, and stays idempotent', () => {
  const home = testDirectory('migrate-notice-groups-');
  mkdirSync(join(home, 'plugins', 'notices'), { recursive: true });
  writeFileSync(join(home, 'members.json'), JSON.stringify([{ id: 'mem_ann', name: 'Ann', handle: 'ann' }]));
  const noticesFile = join(home, 'plugins', 'notices', 'notices.json');
  const legacy = [
    { id: 'ntc_1', key: 'client-update:kimi', group: 'client-update', from: { kind: 'system', id: 'adapter-kimi' }, text: 'Kimi 有新版本', at: 1 },
    { id: 'ntc_2', key: 'plugin-update:foo', group: 'plugin-update', from: { kind: 'system', id: 'plugins' }, text: '插件更新', at: 2 },
    {
      id: 'ntc_3', key: 'member-health:msg_1', group: 'member-health:mem_ann',
      groupActions: [{ label: '全部再试一次', method: 'POST', path: '/api/member-health/mem_ann/retry', body: { attempts: [] } }],
      from: { kind: 'member', id: 'mem_ann' }, text: '失败', at: 3,
    },
    { id: 'ntc_4', key: 'custom:1', group: 'custom-batch', from: sysSender, text: '自定义', at: 4 },
    { id: 'ntc_5', key: 'signals:top_1', from: sysSender, text: '信号', at: 5 },
  ];
  const before = JSON.stringify(legacy, null, 2);
  writeFileSync(noticesFile, before);

  // Preview is strictly read-only.
  const preview = migrateNoticeGroups(home, false);
  assert.deepEqual(preview, { file: noticesFile, total: 5, converted: 4, droppedGroupActions: 1, applied: false });
  assert.equal(readFileSync(noticesFile, 'utf8'), before);

  // Apply creates backup, converts groups, folds groupActions, preserves keys.
  const applied = migrateNoticeGroups(home, true);
  assert.equal(applied.applied, true);
  assert.equal(applied.converted, 4);
  assert.equal(applied.droppedGroupActions, 1);
  assert.ok(applied.backup);
  assert.equal(readFileSync(join(applied.backup!, 'notices.json'), 'utf8'), before);

  const migrated = JSON.parse(readFileSync(noticesFile, 'utf8')) as Record<string, unknown>[];
  assert.deepEqual(migrated[0]!.group, { key: 'client-update', title: '客户端更新', titleI18n: { key: 'host.notice.groups.clientUpdate' } });
  assert.deepEqual(migrated[1]!.group, { key: 'plugin-update', title: '插件更新', titleI18n: { key: 'host.notice.groups.pluginUpdate' } });
  assert.deepEqual(migrated[2]!.group, {
    key: 'member-health:mem_ann',
    title: 'Ann · 回复失败',
    titleI18n: { key: 'member-health.groupTitle', args: { member: 'Ann' } },
    actions: [{ label: '全部再试一次', method: 'POST', path: '/api/member-health/mem_ann/retry', body: { attempts: [] } }],
  });
  assert.equal(Object.hasOwn(migrated[2]!, 'groupActions'), false);
  assert.deepEqual(migrated[3]!.group, { key: 'custom-batch', title: 'custom-batch' });
  assert.equal(migrated[4]!.group, undefined);

  // Idempotent on second run.
  const rerun = migrateNoticeGroups(home, true);
  assert.deepEqual(rerun, { file: noticesFile, total: 5, converted: 0, droppedGroupActions: 0, applied: false });
});
