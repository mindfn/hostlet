import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { defaultI18n } from '../src/core/i18n.ts';
import type { Notice, NoticeMute } from '../src/core/notices.ts';
import { testDirectory, testHost } from './helpers.ts';

const annSender = { kind: 'member' as const, id: 'ann' };
const bobSender = { kind: 'member' as const, id: 'bob' };
const sysSender = { kind: 'system' as const, id: 'system' };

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

test('notices.add auto-populates namespaced source:<id> default groups from ServiceCaller, projects manifest.name for external plugins, and isolates explicit groups', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());

  // External plugin with valid PLUGIN_ID `constructor` (which collides with Object.prototype.constructor)
  // declaring only manifest `name` without setting `title` on the plugin object.
  const ctorDir = testDirectory('notice-ext-constructor-');
  mkdirSync(ctorDir, { recursive: true });
  writeFileSync(join(ctorDir, 'plugin.yaml'), 'pluginId: constructor\nname: 外部演示\n');
  writeFileSync(join(ctorDir, 'index.mjs'), `
export default function () {
  return {
    name: 'constructor',
    start(ctx) {
      ctx.get('notices').add({ key: 'constructor:item_1', from: { kind: 'system', id: 'constructor' }, text: '原型链 ID 提醒' });
    },
  };
}
`);
  const ctorInstallRes = await fetch(`${t.host.url}/api/plugins/install`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ source: { kind: 'local-directory', path: ctorDir } }),
  });
  assert.equal(ctorInstallRes.status, 200);
  assert.equal(defaultI18n.t('host.notice.sources.constructor', undefined, 'zh'), 'host.notice.sources.constructor', 'lookupLeaf ignores inherited Object.prototype properties');
  assert.equal(defaultI18n.t('host.notice.sources.toString', undefined, 'zh'), 'host.notice.sources.toString');

  const storedNotices = JSON.parse(readFileSync(join(t.home, 'data', 'notices', 'notices.json'), 'utf8')) as Notice[];
  const storedCtor = storedNotices.find((n) => n.key === 'constructor:item_1')!;
  assert.deepEqual(storedCtor.group, { key: 'source:constructor', title: '外部演示' }, 'constructor plugin persists manifest.name with no fake titleI18n');
  assert.equal('titleI18n' in storedCtor.group!, false);

  // External plugin whose pluginId intentionally collides with the explicit built-in `approval` group,
  // and declares only manifest `name` without setting `title` on the plugin object.
  const extDir = testDirectory('notice-ext-approval-');
  mkdirSync(extDir, { recursive: true });
  writeFileSync(join(extDir, 'plugin.yaml'), 'pluginId: approval\nname: 外部审批演示\n');
  writeFileSync(join(extDir, 'index.mjs'), `
export default function () {
  return {
    name: 'approval',
    start(ctx) {
      const notices = ctx.get('notices');
      notices.add({ key: 'approval:item_1', from: { kind: 'system', id: 'approval' }, text: '外部提醒 1' });
      notices.add({ key: 'approval:pr:42', from: { kind: 'system', id: 'approval' }, text: '外部 PR #42 更新' });
      notices.add({
        key: 'approval:explicit',
        group: { key: 'custom-shared', title: '跨插件显式组' },
        from: { kind: 'system', id: 'approval' },
        text: '显式覆盖不被默认组改写',
      });
    },
  };
}
`);

  const installRes = await fetch(`${t.host.url}/api/plugins/install`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ source: { kind: 'local-directory', path: extDir } }),
  });
  assert.equal(installRes.status, 200);

  // Built-in approval explicit group notice (simulating host-api explicit group) vs external plugin default source:approval group.
  const runtimeNotices = t.host.runtime.get('notices');
  const bare = runtimeNotices.add({ key: 'bare:one', from: sysSender, text: '无 caller 裸调用' });
  assert.equal(bare.group, undefined, 'direct runtime.get(notices).add does not fabricate a source group');
  const builtinApproval = runtimeNotices.add({
    key: 'host-api.rules',
    group: { key: 'approval', title: '审批', titleI18n: { key: 'host.notice.groups.approval' } },
    from: { kind: 'member', id: 'approval' },
    text: '审批例外里有 1 条不生效',
  });

  const listed = await (await fetch(`${t.host.url}/api/notices`)).json() as (Notice & { muteCategory?: string })[];
  const extItem = listed.find((n) => n.key === 'approval:item_1')!;
  const extPr = listed.find((n) => n.key === 'approval:pr:42')!;
  const extExplicit = listed.find((n) => n.key === 'approval:explicit')!;
  assert.deepEqual(extItem.group, { key: 'source:approval', title: '外部审批演示' }, 'manifest.name is projected onto caller.title without fake titleI18n');
  assert.deepEqual(extPr.group, { key: 'source:approval', title: '外部审批演示' });
  assert.deepEqual(extExplicit.group, { key: 'custom-shared', title: '跨插件显式组' }, 'explicit group wins over default source group');

  // Shared category mute matching source:<id> uses group.title; finer sub-prefix keeps notice text.
  const mutePrRes = await fetch(`${t.host.url}/api/notices/${extPr.id}/mute`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ scope: 'category' }),
  });
  assert.equal(mutePrRes.status, 200);
  const prRule = await mutePrRes.json() as NoticeMute;
  assert.equal(prRule.key, 'approval:pr:');
  assert.equal(prRule.label, '外部 PR #42 更新', 'finer sub-prefix mute does not mislabel with the whole plugin name');

  const muteSharedRes = await fetch(`${t.host.url}/api/notices/${extItem.id}/mute`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ scope: 'category' }),
  });
  assert.equal(muteSharedRes.status, 200);
  const sharedRule = await muteSharedRes.json() as NoticeMute;
  assert.equal(sharedRule.key, 'approval:');
  assert.equal(sharedRule.label, '外部审批演示', 'category mute matching source:<id> adopts default group title');

  // Re-unmute and verify per-group clear isolates `source:approval` from explicit `approval`.
  await fetch(`${t.host.url}/api/notices/muted/${sharedRule.id}`, { method: 'DELETE' });
  await fetch(`${t.host.url}/api/plugins/approval/reload`, { method: 'POST' });
  assert.ok(runtimeNotices.list().some((n) => n.group?.key === 'source:approval'));
  assert.ok(runtimeNotices.list().some((n) => n.id === builtinApproval.id));

  const clearExt = await fetch(`${t.host.url}/api/notices?group=${encodeURIComponent('source:approval')}`, { method: 'DELETE' });
  assert.equal(clearExt.status, 200);
  assert.equal(runtimeNotices.list().some((n) => n.group?.key === 'source:approval'), false);
  assert.equal(runtimeNotices.list().some((n) => n.id === builtinApproval.id), true, 'clearing source:approval leaves explicit approval group untouched');
  assert.equal(runtimeNotices.list().some((n) => n.key === 'approval:explicit'), true);

  // Built-in core/plugin sources get bilingual default source groups and explicit tree group.
  const member = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  t.config.set('settings', 'a2a.defaultMember', member.id);
  t.members.save({ id: member.id, enabled: false });
  const a2aNotice = runtimeNotices.list().find((n) => n.key === 'a2a:default-member');
  assert.deepEqual(a2aNotice?.group, {
    key: 'source:a2a',
    title: '对话投递',
    titleI18n: { key: 'host.notice.sources.a2a' },
  });

  // Category mute on a built-in source:<id> group preserves localized titleI18n on the mute rule.
  const a2aMuteRes = await fetch(`${t.host.url}/api/notices/${a2aNotice!.id}/mute`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ scope: 'category' }),
  });
  assert.equal(a2aMuteRes.status, 200);
  const a2aRule = await a2aMuteRes.json() as NoticeMute;
  assert.equal(a2aRule.key, 'a2a:');
  assert.equal(a2aRule.label, '对话投递');
  assert.deepEqual(a2aRule.i18n, { key: 'host.notice.sources.a2a' });

  // Built-in inbox tree tidying uses explicit `tree` group.
  const topic = t.topics.create({ title: '待归档主题' });
  const entry = t.host.runtime.get('entry');
  const tidyActor = t.members.save({ name: 'Tidy', handle: 'tidy', adapter: 'echo' });
  await entry.invoke('topics.archive', { id: topic.id }, { member: tidyActor, topicId: topic.id, approved: 'owner', approvedTargets: [topic.id] });
  const treeNotice = runtimeNotices.list().find((n) => n.key === `tree:${topic.id}`);
  assert.deepEqual(treeNotice?.group, {
    key: 'tree',
    title: '主题树整理',
    titleI18n: { key: 'host.notice.groups.tree' },
  });
});
