import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { registerMessageSearchText } from '../src/core/message-search.ts';
import { testHost } from './helpers.ts';
// @ts-ignore — runtime ESM migration script
import { migrateCardsTriad } from '../scripts/migrate-cards-triad.mjs';

test('migrate-cards-triad backs up, backfills missing by/to deterministically, cleans legacy plans artifacts, and is idempotent', async (ctx) => {
  let t = await testHost();
  ctx.after(() => t.close());
  t.a2a.hold(true);
  const home = t.home;
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const bob = t.members.save({ name: 'Bob', handle: 'bob', adapter: 'echo' });
  const topic = t.topics.create({ title: 'Migration Test' });
  const cards = t.host.runtime.get('cards');

  // Create real messages/cards first so SQLite schema & channel.jsonl match real host state.
  const directCard = cards.send({
    topicId: topic.id,
    from: { kind: 'member', id: ann.id },
    card: { kind: 'choice', title: '历史直发卡', options: [{ label: '甲' }] },
  });
  const { sender: testSender } = t.pluginContext.get('members').register(t.pluginContext, { name: '测试插件', handle: 'mig-plugin' });
  const pluginApproval = cards.send({
    topicId: topic.id,
    from: testSender,
    card: { kind: 'approval', title: '历史插件卡', by: ann.id, items: [{ id: 's1', title: '确认' }] },
  });
  t.pluginContext.on('card.answering', ({ message, accept }) => {
    if (message.id === pluginApproval.id) accept(() => ({ ok: true, text: '已执行' }));
  });
  cards.answer(pluginApproval.id, 'owner', { rev: 0, approved: true });
  cards.report(pluginApproval.id, { outcome: { ok: true, text: '已执行' }, tell: [ann.id, bob.id] });

  await t.close(true);

  // Rewrite channel.jsonl + hostlet.db to simulate pre-triad legacy state:
  // - directCard missing `by` and `to` (with `row.to = ['owner', bob.id]` simulating tell-appended agent)
  // - pluginApproval missing `to` (while `row.to` contains ['owner', ann.id, bob.id])
  // - plus an embedded `choice.ask` permission card with `row.to = []`
  const channelFile = join(home, 'topics', topic.id, 'channel.jsonl');
  const lines = readFileSync(channelFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  const legacyLines = lines.map((row) => {
    if (!Array.isArray(row.parts)) return row;
    if (row.id === directCard.id) {
      const { by: _by, to: _to, ...rest } = row.parts[0];
      return { ...row, to: ['owner', bob.id], parts: [rest] };
    }
    if (row.id === pluginApproval.id) {
      const { to: _to, ...rest } = row.parts[0];
      return { ...row, to: ['owner', ann.id, bob.id], parts: [rest] };
    }
    return row;
  });
  const askRow = {
    id: 'msg_legacy_ask_1',
    topicId: topic.id,
    seq: 99,
    from: { kind: 'member', id: ann.id },
    to: [],
    replyTo: null,
    thread: null,
    content: 'permission prompt',
    parts: [{ type: 'card', kind: 'choice.ask', ask: 'a1', title: '授权', rev: 0, state: 'answered', options: [{ id: '1', label: '允许' }] }],
    createdAt: Date.now(),
  };
  legacyLines.push(askRow);
  writeFileSync(channelFile, legacyLines.map((row) => JSON.stringify(row)).join('\n') + '\n', 'utf8');

  // Mirror legacy rows in hostlet.db too.
  const db = new DatabaseSync(join(home, 'hostlet.db'));
  try {
    registerMessageSearchText(db);
    const directRow = legacyLines.findLast((r) => r.id === directCard.id)!;
    const approvalRow = legacyLines.findLast((r) => r.id === pluginApproval.id)!;
    db.prepare('UPDATE messages SET to_members = ?, parts = ? WHERE id = ?')
      .run(JSON.stringify(directRow.to), JSON.stringify(directRow.parts), directCard.id);
    db.prepare('UPDATE messages SET to_members = ?, parts = ? WHERE id = ?')
      .run(JSON.stringify(approvalRow.to), JSON.stringify(approvalRow.parts), pluginApproval.id);
    db.prepare(`INSERT INTO messages (id, topic_id, seq, from_kind, from_id, to_members, reply_to, root, threadable, attachments, content, parts, created_at)
      VALUES (?, ?, ?, 'member', ?, '[]', NULL, ?, 1, '[]', 'permission prompt', ?, ?)`)
      .run(askRow.id, topic.id, askRow.seq, ann.id, askRow.id, JSON.stringify(askRow.parts), askRow.createdAt);
  } finally {
    db.close();
  }

  // Plant retired plans artifacts: patrol.json, plans.item:* notice, and plans.json with legacy reminder/reminderSeq.
  const patrolFile = join(home, 'plugins', 'plans', 'patrol.json');
  mkdirSync(join(home, 'plugins', 'plans'), { recursive: true });
  writeFileSync(patrolFile, JSON.stringify({ version: 1, entries: { plan_legacy: { roundKey: 'work:1:0', level: 2, lastAt: 100 } } }), 'utf8');

  const noticesFile = join(home, 'plugins', 'notices', 'notices.json');
  mkdirSync(join(home, 'plugins', 'notices'), { recursive: true });
  writeFileSync(noticesFile, JSON.stringify([
    { id: 'n1', key: 'plans.item:plan_legacy', text: '旧提醒', createdAt: 100 },
    { id: 'n2', key: 'plans.attention', text: '更旧提醒', createdAt: 100 },
    { id: 'n3', key: 'other.keep', text: '保留的通知', createdAt: 100 },
  ]), 'utf8');

  const plansFile = join(home, 'topics', topic.id, 'plans.json');
  writeFileSync(plansFile, JSON.stringify({
    items: [
      { id: 'plan_legacy', title: '旧规划', from: {}, state: 'doing', at: topic.id, assignee: ann.id, reminder: 'chat-x/msg_1', reminderSeq: 1, trail: [{ at: 100, by: ann.id, what: 'noted' }] },
    ],
  }), 'utf8');

  // 1. Dry-run makes zero changes and creates no backup.
  const preview = await migrateCardsTriad({ homeDir: home, dryRun: true });
  assert.equal(preview.changed, true);
  assert.equal(preview.backupDir, null);
  assert.equal(preview.before.channelTotalCards, 3);
  assert.equal(preview.before.channelPendingCards, 1);
  assert.equal(preview.before.dbTotalCards, 3);
  assert.equal(preview.before.dbPendingCards, 1);
  assert.equal(existsSync(patrolFile), true);

  // 2. Real run backs up, migrates deterministically, cleans legacy artifacts, and verifies counts.
  const result = await migrateCardsTriad({ homeDir: home, dryRun: false });
  assert.equal(result.changed, true);
  assert.ok(result.backupDir && existsSync(join(result.backupDir, 'hostlet.db')));
  assert.ok(existsSync(join(result.backupDir!, 'topics', topic.id, 'channel.jsonl')));
  assert.ok(existsSync(join(result.backupDir!, 'plugins', 'plans', 'patrol.json')));
  assert.equal(result.after.verified, true);
  assert.equal(result.after.channelTotalCards, 3);
  assert.equal(result.after.channelPendingCards, 1);
  assert.equal(result.after.dbTotalCards, 3);
  assert.equal(result.after.dbPendingCards, 1);
  assert.equal(existsSync(patrolFile), false);

  // Verify Clay Red Line #3: `card.to` strictly filtered via `isPerson` (excluding tell-appended agents ann/bob!).
  const migratedLines = readFileSync(channelFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const migratedDirect = migratedLines.findLast((r) => r.id === directCard.id)!.parts[0];
  assert.equal(migratedDirect.by, ann.id, 'direct agent card gets missing by = from.id');
  assert.deepEqual(migratedDirect.to, ['owner'], 'tell-appended bob excluded from card.to');

  const migratedApproval = migratedLines.findLast((r) => r.id === pluginApproval.id)!.parts[0];
  assert.equal(migratedApproval.by, ann.id, 'existing card.by preserved untouched');
  assert.deepEqual(migratedApproval.to, ['owner'], 'tell-appended ann/bob excluded from card.to');

  const migratedAsk = migratedLines.findLast((r) => r.id === askRow.id)!.parts[0];
  assert.equal(migratedAsk.by, ann.id);
  assert.deepEqual(migratedAsk.to, ['owner'], 'choice.ask embedded in reply backfilled to owner');

  // Verify notices and plans.json cleanup.
  const keptNotices = JSON.parse(readFileSync(noticesFile, 'utf8'));
  assert.deepEqual(keptNotices.map((n: { key: string }) => n.key), ['other.keep']);
  const migratedPlans = JSON.parse(readFileSync(plansFile, 'utf8')).items;
  assert.equal('reminder' in migratedPlans[0], false);
  assert.equal('reminderSeq' in migratedPlans[0], false);

  // 3. Re-running is strictly idempotent (changed: false, no second backup).
  const second = await migrateCardsTriad({ homeDir: home, dryRun: false });
  assert.equal(second.changed, false);
  assert.equal(second.backupDir, null);
  assert.equal(second.after.verified, true);

  // 4. Booting a real host on the migrated home reads the pending card cleanly in owner inbox.
  t = await testHost(home);
  assert.deepEqual(t.host.runtime.get('cards').pending().map((m) => m.id), [directCard.id]);
});

test('host startup automatically and idempotently backfills missing card.by/card.to and cleans legacy plans artifacts without manual script', async (ctx) => {
  let t = await testHost();
  ctx.after(() => t.close());
  t.a2a.hold(true);
  const home = t.home;
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const bob = t.members.save({ name: 'Bob', handle: 'bob', adapter: 'echo' });
  const topic = t.topics.create({ title: 'Auto Startup Backfill' });
  const cards = t.host.runtime.get('cards');

  const directCard = cards.send({
    topicId: topic.id,
    from: { kind: 'member', id: ann.id },
    card: { kind: 'choice', title: '升级前未答卡片', options: [{ label: '选项甲' }] },
  });
  await t.close(true);

  // Strip `by` and `to` from channel.jsonl & hostlet.db (with tell-appended Bob in message.to) + plant patrol.json & plans.item:* notice.
  const channelFile = join(home, 'topics', topic.id, 'channel.jsonl');
  const lines = readFileSync(channelFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const legacyLines = lines.map((row) => {
    if (row.id !== directCard.id) return row;
    const { by: _by, to: _to, ...rest } = row.parts[0];
    return { ...row, to: ['owner', bob.id], parts: [rest] };
  });
  writeFileSync(channelFile, legacyLines.map((row) => JSON.stringify(row)).join('\n') + '\n', 'utf8');
  const db = new DatabaseSync(join(home, 'hostlet.db'));
  try {
    registerMessageSearchText(db);
    const directRow = legacyLines.findLast((r) => r.id === directCard.id)!;
    db.prepare('UPDATE messages SET to_members = ?, parts = ? WHERE id = ?')
      .run(JSON.stringify(directRow.to), JSON.stringify(directRow.parts), directCard.id);
  } finally {
    db.close();
  }
  const patrolFile = join(home, 'plugins', 'plans', 'patrol.json');
  mkdirSync(join(home, 'plugins', 'plans'), { recursive: true });
  writeFileSync(patrolFile, JSON.stringify({ version: 1, entries: {} }), 'utf8');
  const noticesFile = join(home, 'plugins', 'notices', 'notices.json');
  mkdirSync(join(home, 'plugins', 'notices'), { recursive: true });
  writeFileSync(noticesFile, JSON.stringify([
    { id: 'n1', key: 'plans.item:plan_old', text: '旧提醒', createdAt: 100 },
    { id: 'n2', key: 'keep.me', text: '保留', createdAt: 100 },
  ]), 'utf8');
  const plansFile = join(home, 'topics', topic.id, 'plans.json');
  writeFileSync(plansFile, JSON.stringify({
    items: [
      { id: 'plan_auto_legacy', title: '自动清理旧字段', from: {}, state: 'doing', at: topic.id, assignee: ann.id, reminder: 'chat-x/msg_1', reminderSeq: 2, trail: [{ at: 100, by: ann.id, what: 'noted' }] },
    ],
  }), 'utf8');

  // Boot host WITHOUT running scripts/migrate-cards-triad.mjs!
  t = await testHost(home);
  const loaded = t.messages.get(directCard.id)!;
  const part = loaded.parts[0]!;
  assert.ok(part.type === 'card');
  assert.equal(part.by, ann.id, 'startup backfill populates missing direct-agent card.by');
  assert.deepEqual(part.to, ['owner'], 'startup backfill populates card.to strictly via isPerson (excluding Bob)');
  assert.equal(existsSync(patrolFile), false, 'plans startup removes legacy patrol.json');
  assert.equal(t.host.runtime.get('notices').list().some((n) => n.key === 'plans.item:plan_old'), false, 'plans startup removes legacy plans.item:* notice');
  const cleanedPlan = JSON.parse(readFileSync(plansFile, 'utf8')).items[0];
  assert.equal('reminder' in cleanedPlan, false, 'plans startup strips legacy reminder');
  assert.equal('reminderSeq' in cleanedPlan, false, 'plans startup strips legacy reminderSeq');

  // Owner inbox shows the legacy card and answering it via HTTP succeeds immediately (200 OK).
  const pendingRes = await fetch(`${t.host.url}/api/cards`);
  const pendingList = await pendingRes.json() as { id: string }[];
  assert.deepEqual(pendingList.map((m) => m.id), [directCard.id]);

  // Second restart before answering is strictly idempotent (zero extra channel lines appended).
  const lineCountAfterFirstBoot = readFileSync(channelFile, 'utf8').trim().split('\n').length;
  await t.close(true);
  t = await testHost(home);
  const lineCountAfterSecondBoot = readFileSync(channelFile, 'utf8').trim().split('\n').length;
  assert.equal(lineCountAfterSecondBoot, lineCountAfterFirstBoot, 'second startup does not rewrite already-backfilled card');

  const answerRes = await fetch(`${t.host.url}/api/cards/${directCard.id}/answer`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: t.host.url },
    body: JSON.stringify({ rev: 0, picked: ['1'] }),
  });
  assert.equal(answerRes.status, 200, 'upgraded host answers backfilled legacy pending card cleanly');
});
