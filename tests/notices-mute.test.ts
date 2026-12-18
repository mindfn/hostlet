import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { noticeKeyMatchesMute, noticeMuteCategory, type Notice, type NoticeMute } from '../src/core/notices.ts';
import { testHost } from './helpers.ts';

const githubSender = { kind: 'system' as const, id: 'github' };
const systemSender = { kind: 'system' as const, id: 'system' };

test('noticeMuteCategory and noticeKeyMatchesMute respect exact and colon-delimited category boundaries', () => {
  assert.equal(noticeMuteCategory('github:pr:owner/repo#2134'), 'github:pr:');
  assert.equal(noticeMuteCategory('github:paused:pr:owner/repo#2134'), 'github:paused:pr:');
  assert.equal(noticeMuteCategory('schedule:task_1'), 'schedule:');
  assert.equal(noticeMuteCategory('schedule:event:ev_1'), 'schedule:event:');
  assert.equal(noticeMuteCategory('recovery.outage'), undefined);
  assert.equal(noticeMuteCategory(':leading'), undefined);
  assert.equal(noticeMuteCategory('trailing:'), undefined);

  // Category rule matches same namespace only, never nested/sibling namespaces.
  assert.equal(noticeKeyMatchesMute('github:pr:owner/repo#2134', 'github:pr:'), true);
  assert.equal(noticeKeyMatchesMute('github:pr:owner/repo#2267', 'github:pr:'), true);
  assert.equal(noticeKeyMatchesMute('github:paused:pr:owner/repo#2134', 'github:pr:'), false);
  assert.equal(noticeKeyMatchesMute('github:issue:owner/repo#9', 'github:pr:'), false);
  assert.equal(noticeKeyMatchesMute('schedule:task_1', 'schedule:'), true);
  assert.equal(noticeKeyMatchesMute('schedule:event:ev_1', 'schedule:'), false);

  // Exact rule matches only that single key.
  assert.equal(noticeKeyMatchesMute('github:pr:owner/repo#2134', 'github:pr:owner/repo#2134'), true);
  assert.equal(noticeKeyMatchesMute('github:pr:owner/repo#2267', 'github:pr:owner/repo#2134'), false);
  assert.equal(noticeKeyMatchesMute('recovery.outage', 'recovery.outage'), true);
});

test('muting notices clears open matches, emits notice.dismissed, blocks future matching adds, persists across restart, and unmutes cleanly', async (ctx) => {
  let t = await testHost();
  ctx.after(() => t.close());

  const notices = t.host.runtime.get('notices');
  const dismissed: string[][] = [];
  t.host.runtime._listen('notice.dismissed', (event) => {
    dismissed.push((event as { notices: readonly Notice[] }).notices.map((one) => one.id));
  });

  const pr1 = notices.add({ key: 'github:pr:owner/repo#1', from: githubSender, text: 'PR #1 updated' });
  const pr2 = notices.add({ key: 'github:pr:owner/repo#2', from: githubSender, text: 'PR #2 updated' });
  const paused = notices.add({ key: 'github:paused:pr:owner/repo#1', from: githubSender, text: 'PR #1 tracking paused' });
  const outage = notices.add({ key: 'recovery.outage', from: systemSender, text: 'Network outage' });
  const unkeyed = notices.add({ from: systemSender, text: 'Restart finished' });

  // GET /api/notices projects muteCategory from the core helper without mutating stored Notice records.
  const listed = await (await fetch(t.host.url + '/api/notices')).json() as (Notice & { muteCategory?: string })[];
  assert.equal(listed.find((n) => n.id === pr1.id)?.muteCategory, 'github:pr:');
  assert.equal(listed.find((n) => n.id === paused.id)?.muteCategory, 'github:paused:pr:');
  assert.equal(listed.find((n) => n.id === outage.id)?.muteCategory, undefined);
  assert.equal(listed.find((n) => n.id === unkeyed.id)?.muteCategory, undefined);

  // Unkeyed notices cannot be muted; missing notice returns 404.
  const badUnkeyed = await fetch(t.host.url + `/api/notices/${unkeyed.id}/mute`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  assert.equal(badUnkeyed.status, 400);
  const missing = await fetch(t.host.url + '/api/notices/ntc_missing/mute', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  assert.equal(missing.status, 404);

  // Category mute on github:pr:* clears both PR notices, emits notice.dismissed, keeps paused/outage/unkeyed.
  const muteCategoryRes = await fetch(t.host.url + `/api/notices/${pr1.id}/mute`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ scope: 'category' }),
  });
  assert.equal(muteCategoryRes.status, 200);
  const prRule = await muteCategoryRes.json() as NoticeMute;
  assert.equal(prRule.key, 'github:pr:');
  assert.equal(prRule.scope, 'category');
  assert.equal(prRule.label, 'PR #1 updated');
  assert.deepEqual(dismissed, [[pr1.id, pr2.id]]);
  assert.deepEqual(notices.list().map((n) => n.id), [paused.id, outage.id, unkeyed.id]);

  // Future github:pr:* notices are silently dropped, while github:paused:pr:* still arrives.
  notices.add({ key: 'github:pr:owner/repo#3', from: githubSender, text: 'PR #3 updated' });
  assert.equal(notices.list().some((n) => n.key === 'github:pr:owner/repo#3'), false);
  const paused2 = notices.add({ key: 'github:paused:pr:owner/repo#2', from: githubSender, text: 'PR #2 tracking paused' });
  assert.equal(notices.list().some((n) => n.id === paused2.id), true);

  // Item mute on a colon-delimited key blocks only that exact item.
  const issue1 = notices.add({ key: 'github:issue:owner/repo#10', from: githubSender, text: 'Issue #10 opened' });
  const issue2 = notices.add({ key: 'github:issue:owner/repo#11', from: githubSender, text: 'Issue #11 opened' });
  const muteItemRes = await fetch(t.host.url + `/api/notices/${issue1.id}/mute`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ scope: 'item' }),
  });
  assert.equal(muteItemRes.status, 200);
  const issueRule = await muteItemRes.json() as NoticeMute;
  assert.equal(issueRule.key, 'github:issue:owner/repo#10');
  assert.equal(issueRule.scope, 'item');
  assert.equal(notices.list().some((n) => n.id === issue1.id), false);
  assert.equal(notices.list().some((n) => n.id === issue2.id), true);
  notices.add({ key: 'github:issue:owner/repo#10', from: githubSender, text: 'Issue #10 comment' });
  assert.equal(notices.list().some((n) => n.key === 'github:issue:owner/repo#10'), false);

  // Single-segment key without colon mutes exact key even with default category scope.
  const muteOutageRes = await fetch(t.host.url + `/api/notices/${outage.id}/mute`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
  });
  assert.equal(muteOutageRes.status, 200);
  const outageRule = await muteOutageRes.json() as NoticeMute;
  assert.equal(outageRule.key, 'recovery.outage');
  assert.equal(outageRule.scope, 'item');
  notices.add({ key: 'recovery.outage', from: systemSender, text: 'Network outage again' });
  assert.equal(notices.list().some((n) => n.key === 'recovery.outage'), false);

  // Rules are persisted to plugins/notices/muted.json and survive a full host restart.
  assert.equal(existsSync(join(t.home, 'plugins', 'notices', 'muted.json')), true);
  const home = t.home;
  await t.close(true);
  t = await testHost(home);

  const mutedAfterRestart = await (await fetch(t.host.url + '/api/notices/muted')).json() as NoticeMute[];
  assert.deepEqual(mutedAfterRestart.map((rule) => rule.key).sort(), ['github:issue:owner/repo#10', 'github:pr:', 'recovery.outage']);
  t.host.runtime.get('notices').add({ key: 'github:pr:owner/repo#99', from: githubSender, text: 'Still muted after restart' });
  assert.equal(t.host.runtime.get('notices').list().some((n) => n.key === 'github:pr:owner/repo#99'), false);

  // Unmuting restores delivery of future matching notices.
  const unmuteRes = await fetch(t.host.url + `/api/notices/muted/${prRule.id}`, { method: 'DELETE' });
  assert.equal(unmuteRes.status, 200);
  const restored = t.host.runtime.get('notices').add({ key: 'github:pr:owner/repo#100', from: githubSender, text: 'PR #100 restored' });
  assert.equal(t.host.runtime.get('notices').list().some((n) => n.id === restored.id), true);

  // Muting notices never suppresses @owner mentions or pending cards in the inbox.
  const member = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'fake', options: {} });
  const topic = t.topics.create({ title: 'Mentions unaffected' });
  const mention = t.messages.publish({
    topicId: topic.id,
    from: { kind: 'member', id: member.id },
    content: `@${t.members.owner().handle} need your decision`,
    to: ['owner'],
  });
  const inbox = await (await fetch(t.host.url + '/api/inbox')).json() as { messageId: string }[];
  assert.equal(inbox.some((item) => item.messageId === mention.id), true);
});

test('notices push the changed notices in the query shape instead of a bare changed signal', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  const notices = t.host.runtime.get('notices');
  const pushed: unknown[] = [], muted: unknown[] = [];
  t.watchPush('notices', (change) => pushed.push(change));
  t.watchPush('notices.muted', (change) => muted.push(change));
  let signals = 0;
  t.watchPush('notices.changed', () => void signals++);

  const added = notices.add({ from: githubSender, key: 'github:pr:o/r#1', text: 'PR #1' });
  const listed = await (await fetch(`${t.host.url}/api/notices`)).json() as (Notice & { muteCategory?: string })[];
  const row = listed.find((n) => n.id === added.id)!;
  assert.equal(row.muteCategory, 'github:pr:');
  assert.deepEqual(pushed, [{ op: 'upsert', items: [row] }], 'the pushed notice is exactly the row the query returns');

  notices.add({ from: githubSender, key: 'github:pr:o/r#1', text: 'PR #1 again' });
  const again = pushed.at(-1) as { op: string; items: Notice[] };
  assert.equal(again.op, 'upsert');
  assert.equal(again.items.length, 1, 'replacing a keyed notice pushes only that notice');
  assert.equal(again.items[0]!.id, added.id);

  notices.remove(added.id);
  assert.deepEqual(pushed.at(-1), { op: 'remove', ids: [added.id] });

  const other = notices.add({ from: systemSender, key: 'github:pr:o/r#2', text: 'PR #2' });
  const rule = notices.mute(other.id);
  assert.deepEqual(pushed.at(-1), { op: 'remove', ids: [other.id] });
  assert.deepEqual(muted.at(-1), { op: 'replace', items: [rule] });
  notices.unmute(rule.id);
  assert.deepEqual(muted.at(-1), { op: 'replace', items: [] });
  assert.equal(signals, 0, 'no notices.changed signal is sent any more');
});
