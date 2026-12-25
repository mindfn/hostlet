import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { migrateRecoveryFailNotices } from '../scripts/migrate-recovery-fail-notices.ts';
import { testDirectory, testHost, until } from './helpers.ts';

const client = fileURLToPath(new URL('./fixtures/member-health-client.mjs', import.meta.url));
const owner = { kind: 'member', id: 'owner' } as const;

test('the offline migration moves old recovery failure notices into member-health and keeps the ones it cannot move', async (ctx) => {
  let t = await testHost();
  ctx.after(() => t.close());
  await fetch(t.host.url + '/api/config', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ scope: 'plugin:recovery', updates: { endpoints: '[]' } }) });
  const ann = t.members.save({ name: 'Ann', adapter: 'codex', options: { command: `"${process.execPath}" "${client}" codex unknown` } });
  const topic = t.topics.create({ title: 'Legacy floor' });
  t.a2a.send({ topicId: topic.id, from: owner, content: 'Original task', targets: [ann.id] });
  await until(() => t.a2a.turns(topic.id, { memberId: ann.id })[0]?.status === 'failed', 'the failure');
  const failed = t.a2a.turns(topic.id, { memberId: ann.id })[0]!;
  const home = t.home;
  await t.close(true);

  // What an older host left behind: no member-health record, one recovery card per failure.
  const pendingFile = join(home, 'plugins', 'member-health', 'pending.json');
  const noticesFile = join(home, 'plugins', 'notices', 'notices.json');
  writeFileSync(pendingFile, '[]');
  const legacy = (replyId: string, turnId: string, topicId = topic.id) => ({
    id: 'ntc_' + replyId, key: 'recovery.fail:' + replyId, from: { kind: 'member', id: ann.id }, text: 'old ' + replyId,
    open: `chat-${topicId}/${replyId}`, at: 1,
    actions: [{ label: '重试', method: 'POST', path: `/api/topics/${topicId}/turns/${replyId}/retry`, body: { turnId } }],
  });
  const unreadable = { ...legacy('msg_odd', 'turn_odd'), open: undefined, actions: [] };
  const other = { id: 'ntc_other', key: 'github:pr:1', from: owner, text: 'unrelated', at: 2 };
  const before = JSON.stringify([legacy(failed.replyId, failed.id), unreadable, legacy('msg_gone', 'turn_gone'), legacy('msg_x', 'turn_x', 'top_gone'), other]);
  writeFileSync(noticesFile, before);
  const recoveryFile = join(home, 'plugins', 'recovery', 'pending.json');
  const waiting = { outage: false, lastProbeAt: 5, items: [], retryCounts: { msg_x: 1 } };
  writeFileSync(recoveryFile, JSON.stringify({ ...waiting, cooldowns: [{ replyId: 'msg_q', retryAt: 1 }] }));

  const preview = migrateRecoveryFailNotices(home);
  assert.deepEqual(preview.moved, [{ topicId: topic.id, memberId: ann.id, replyId: failed.replyId, turnId: failed.id }]);
  assert.deepEqual(preview.kept, [
    { key: 'recovery.fail:msg_odd', reason: 'no attempt on the retry action' },
    { key: 'recovery.fail:msg_gone', reason: 'reply not found' },
    { key: 'recovery.fail:msg_x', reason: 'topic not found' },
  ]);
  assert.equal(preview.cooldowns, 1);
  assert.equal(readFileSync(noticesFile, 'utf8'), before, 'a preview changes nothing');

  const applied = migrateRecoveryFailNotices(home, true);
  assert.equal(readFileSync(join(applied.backup!, 'notices.json'), 'utf8'), before);
  assert.deepEqual(JSON.parse(readFileSync(noticesFile, 'utf8')).map(({ key }: { key: string }) => key), ['recovery.fail:msg_odd', 'recovery.fail:msg_gone', 'recovery.fail:msg_x', 'github:pr:1']);
  assert.deepEqual(JSON.parse(readFileSync(recoveryFile, 'utf8')), waiting, 'only the saved cooldowns are dropped');
  assert.deepEqual(migrateRecoveryFailNotices(home), { moved: [], kept: preview.kept, cooldowns: 0 }, 'running it again changes nothing');
  assert.equal(migrateRecoveryFailNotices(home, true).backup, undefined);

  t = await testHost(home);
  const card = t.host.runtime.get('notices').list().find(({ key }) => key === 'member-health:' + failed.replyId);
  assert.ok(card, 'the moved failure shows as a member-health notice');
  assert.equal(card.group?.key, 'member-health:' + ann.id);
  for (const kept of ['msg_odd', 'msg_gone', 'msg_x']) {
    assert.ok(t.host.runtime.get('notices').list().some(({ key }) => key === 'recovery.fail:' + kept), kept + ' stays after restart');
  }
});

test('the offline migration leaves old notices alone while member-health notices are muted', () => {
  const home = testDirectory('recovery-fail-muted-');
  mkdirSync(join(home, 'plugins', 'notices'), { recursive: true });
  const noticesFile = join(home, 'plugins', 'notices', 'notices.json');
  const notice = { id: 'ntc_1', key: 'recovery.fail:msg_1', from: { kind: 'member', id: 'mem_1' }, text: 'old', open: 'chat-top_1/msg_1', at: 1,
    actions: [{ label: '重试', method: 'POST', path: '/api/topics/top_1/turns/msg_1/retry', body: { turnId: 'turn_1' } }] };
  writeFileSync(noticesFile, JSON.stringify([notice]));
  writeFileSync(join(home, 'plugins', 'notices', 'muted.json'), JSON.stringify([{ id: 'nmt_1', key: 'member-health:', scope: 'category' }]));
  const result = migrateRecoveryFailNotices(home, true);
  assert.deepEqual(result, { moved: [], kept: [{ key: 'recovery.fail:msg_1', reason: 'member-health notices are muted' }], cooldowns: 0 });
  assert.deepEqual(JSON.parse(readFileSync(noticesFile, 'utf8')), [notice]);
});
