import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { mentions } from '../console/sdk-browser/mentions.mjs';
import { findMentions } from '../src/core/mentions.ts';
import type { ExternalChannel, ExternalParticipant, Plugin } from '../src/sdk/index.ts';
import { mention, testDirectory, testHost, until } from './helpers.ts';

const owner = { kind: 'member', id: 'owner' } as const;
const peer = (id: string, handle: string, canReceive = true): ExternalParticipant =>
  ({ kind: 'external', id, name: handle, handle, canReceive });

test('an obsolete qualified name never aliases its local short name or consumes the next mention', () => {
  const names = [{ memberId: 'local', handle: 'ann' }, { memberId: 'other', handle: 'bob' }];
  const text = '@ann(old) @bob hello';
  assert.deepEqual(mentions.parse(text, names).targets, ['other']);
  assert.deepEqual(findMentions(text, names), ['other']);
  assert.deepEqual(findMentions('hey ' + text, names, { anywhere: true }), ['other']);
  assert.deepEqual(findMentions(mention('ann(old)') + ' ' + mention('bob'), names, { markedOnly: true }), ['other']);
});

test('the destination roster controls fix, mentions, relay and authenticated incoming messages even across channel shutdown', async (suite) => {
  let channel!: ExternalChannel, dest = '';
  const friend = peer('desk:1', 'friend'), child = { ...peer('desk:2', 'ann(friend)'), parentId: friend.id };
  const visitor = peer('desk:v', 'visitor', false);
  const calls: string[][] = [];
  const t = await testHost(undefined, [{ name: 'desk', start(ctx) {
    const invalid = { namespace: 'legacy', name: 'Legacy', handle: 'legacy', external: true };
    assert.throws(() => ctx.get('members').register(ctx, invalid), /未知的本机成员字段/);
    channel = ctx.get('members').registerChannel(ctx, {
      members: id => id === dest ? [friend, child, visitor] : [],
      resolve: id => id === child.id ? child : undefined,
      async invoke({ targets }) { calls.push(targets); },
    });
  } }]);
  suite.after(() => t.close());
  const local = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const here = t.topics.create({ title: 'Here' }).id;
  dest = t.topics.create({ title: 'There', visibility: 'local' }).id;
  const entry = t.host.runtime.get('entry');
  const fix = (id: string, target: string) => entry.invoke('topics.update', { id, routing: { mode: 'fix', target } }, {});
  await fix(dest, '@ann(friend)');
  await assert.rejects(fix(here, '@ann(friend)'));
  await assert.rejects(fix(dest, visitor.id));
  assert.equal(t.members.isLocal('desk:legacy'), false);
  assert.equal(t.members.resolveExternal(child.id)?.parentId, friend.id);
  assert.equal(t.members.participants(here).some(p => p.kind === 'external'), false);
  assert.ok(!readFileSync(join(t.home, 'plugin-members.json'), 'utf8').includes(child.id));
  assert.throws(() => channel.send('other:1', { topicId: dest, content: 'no' }), /不在这个主题/);
  assert.throws(() => channel.send(friend.id, { topicId: here, content: 'no' }), /不在这个主题/);
  assert.throws(() => t.a2a.send({ topicId: dest, from: { kind: 'member', id: friend.id }, content: 'no' }), /未登记/);
  assert.equal(channel.send(visitor.id, { topicId: dest, content: 'hello' }).message.from.id, visitor.id);
  assert.throws(() => t.say(dest, mention('ann(old)')), /当前主题没有/);
  assert.throws(() => t.a2a.send({ topicId: dest, from: { kind: 'member', id: local.id }, content: '@ann(old) reply' }), /当前主题没有/);
  assert.deepEqual(t.say(dest, 'default').targets, [child.id]);
  assert.deepEqual(t.say(dest, mention('friend')).targets, [friend.id]);
  const relay = { topicId: dest, targets: ['@ann(friend)'], content: 'take it' };
  await entry.invoke('channel.relay', relay, { member: local, topicId: here });
  await until(() => calls.length === 3, 'external fixed route, mention and relay');
  assert.deepEqual(calls, [[child.id], [friend.id], [child.id]]);
  const source = t.a2a.send({ topicId: here, from: owner, visibility: 'local', targets: [], content: 'secret' }).message;
  await assert.rejects(entry.invoke('channel.relay', { ...relay, fromTopic: here, messageIds: [source.id] }, {}), /不可见/);
  const restricted = t.a2a.send({ topicId: here, from: owner, visibility: ['owner'], targets: [], content: 'private' }).message;
  await assert.rejects(entry.invoke('channel.relay', { ...relay, messageIds: [restricted.id] }, { member: local, topicId: here }), /找不到/);
  await t.host.runtime.disable('desk');
  assert.throws(() => channel.send(friend.id, { topicId: dest, content: 'no' }), /停用/);
  assert.equal(t.members.resolveExternal(child.id), undefined);
  assert.deepEqual(t.say(dest, 'no fallback').targets, []);
  const aside = t.say(dest, mention('ann') + ' local');
  assert.equal(aside.message.visibility, 'local');
  assert.equal(t.messages.forMember(child.id).get(aside.message.id), undefined);
  assert.equal(t.messages.forMember('unknown').get(aside.message.id), undefined);
  assert.equal(calls.length, 3);
});

test('one invoke per plugin and message, pending is handed off, failures survive restart and only failures retry', async (suite) => {
  const calls: [string, string[]][] = [];
  const plugins: Plugin[] = ['first', 'second'].map(name => ({ name, start(ctx) {
    ctx.get('members').registerChannel(ctx, {
      members: () => ['a', 'b', 'c'].map(k => peer(name + ':' + k, name + k)),
      async invoke({ targets, message }) {
        calls.push([message.id, targets]);
        if (calls.length > 2) return;
        if (name === 'second') throw new Error('offline');
        return { delivered: ['first:a'], pending: ['first:b'], failed: [{ id: 'first:c', error: 'try later' }] };
      },
    });
  } }));
  const t = await testHost(undefined, plugins);
  suite.after(() => t.close());
  const topicId = t.topics.create({ title: 'Test' }).id;
  const targets = ['first:a', 'second:a', 'first:b', 'first:c', 'second:b'];
  const { message } = t.a2a.send({ topicId, from: owner, content: 'invoke', targets });
  const id = message.id;
  await until(() => t.a2a.pending({ topicId }).filter(p => p.failed).length === 3, 'failed receipts');
  assert.deepEqual(calls, [[id, ['first:a', 'first:b', 'first:c']], [id, ['second:a', 'second:b']]]);
  assert.deepEqual(t.a2a.unread(topicId), []);
  await t.close(true);
  const next = await testHost(t.home, plugins);
  suite.after(() => next.close());
  const url = next.host.url + '/api/topics/' + topicId;
  const state = await (await fetch(url + '/state')).json();
  assert.deepEqual(state.stalled.map((s: { error: string }) => s.error).sort(), ['offline', 'offline', 'try later']);
  assert.equal(calls.length, 2);
  const retry = () => fetch(url + '/messages/' + id + '/retry', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  assert.deepEqual((await Promise.all([retry(), retry()])).map(r => r.status).sort(), [200, 409]);
  await until(() => next.a2a.pending({ topicId }).length === 0, 'only failed targets retried');
  assert.deepEqual(calls.slice(2).sort(), [[id, ['first:c']], [id, ['second:a', 'second:b']]]);
  assert.deepEqual(next.messages.page(topicId).map(m => m.id), [id]);
});

test('cutover locks the home, backs up the exact member file, preserves history and can be rerun', () => {
  const home = testDirectory('cutover-');
  const file = join(home, 'plugin-members.json');
  const local = { id: 'im', identity: { name: 'local' } };
  const original = JSON.stringify([local, { id: 'desk:1', identity: { external: true } }]);
  writeFileSync(file, original);
  writeFileSync(join(home, 'channel.jsonl'), 'untouched\n');
  const db = new DatabaseSync(join(home, 'hostlet.db'));
  db.exec("CREATE TABLE a2a_addressed(message_id TEXT); INSERT INTO a2a_addressed VALUES ('old')");
  db.close();
  const run = (...args: string[]) => spawnSync(process.execPath, ['scripts/clean-external-members.mjs', '--home', home, ...args], { encoding: 'utf8' });
  assert.equal(run().status, 0);
  const lock = new DatabaseSync(join(home, '.hostlet.lock'));
  lock.exec('PRAGMA journal_mode = MEMORY; BEGIN EXCLUSIVE;');
  try { assert.notEqual(run('--apply').status, 0); } finally { lock.close(); }
  assert.equal(readFileSync(file, 'utf8'), original);
  for (let i = 0; i < 2; i++) {
    const result = run('--apply');
    assert.equal(result.status, 0, result.stderr);
  }
  const backups = readdirSync(home).filter(s => s.startsWith('backup-'));
  assert.equal(backups.length, 1);
  assert.equal(readFileSync(join(home, backups[0]!, 'plugin-members.json'), 'utf8'), original);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), [local]);
  assert.equal(readFileSync(join(home, 'channel.jsonl'), 'utf8'), 'untouched\n');
  const updated = new DatabaseSync(join(home, 'hostlet.db'));
  assert.equal(updated.prepare("SELECT delivery_error FROM a2a_addressed WHERE message_id='old'").get()?.delivery_error, null);
  updated.close();
});

test('active read-only authors route replies through the topic, but a missing author never falls back', async (suite) => {
  const visitor = peer('desk:visitor', 'visitor', false), friend = peer('desk:friend', 'friend');
  const calls: string[][] = [];
  let channel!: ExternalChannel;
  const t = await testHost(undefined, [{ name: 'desk', start(ctx) {
    channel = ctx.get('members').registerChannel(ctx, {
      members: () => [visitor, friend], async invoke({ targets }) { calls.push(targets); },
    });
  } }]);
  suite.after(() => t.close());
  const local = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const topicId = t.topics.create({ title: 'Shared', routing: { mode: 'fix', target: 'topic' } }).id;
  const incoming = (id: string) => channel.send(id, { topicId, content: 'hello' }).message.id;
  const visit = incoming(visitor.id), chat = incoming(friend.id);
  const reply = (replyTo: string) => t.a2a.send({ topicId, from: owner, content: 'answer', replyTo });
  const room = reply(visit);
  assert.deepEqual(room.targets, []);
  assert.ok(!room.message.note);
  assert.equal(room.message.thread, visit);
  assert.deepEqual(reply(chat).targets, [friend.id]);
  await until(() => calls.length === 1, 'direct friend reply');
  const restricted = t.a2a.send({ topicId, from: owner, targets: [], content: 'local', visibility: 'local' }).message;
  assert.throws(() => t.a2a.send({ topicId, from: owner, replyTo: restricted.id, content: 'x', targets: [friend.id] }),
    /不能发给外部成员 friend。/);
  await t.host.runtime.disable('desk');
  t.topics.update(topicId, { routing: { mode: 'fix', target: local.id } });
  for (const id of [chat, visit]) {
    const gone = reply(id);
    assert.deepEqual(gone.targets, []);
    assert.match(gone.message.note ?? '', /没有投递/);
  }
});

for (const action of ['hold', 'archive']) {
  test('a queued wake rechecks ' + action + ' before invoking an external channel', async (suite) => {
    const calls: string[] = [];
    const t = await testHost(undefined, [{ name: 'desk', start(ctx) {
      ctx.get('members').registerChannel(ctx, {
        members: () => [peer('desk:a', 'a')], async invoke({ message }) { calls.push(message.id); },
      });
    } }]);
    suite.after(() => t.close());
    const topicId = t.topics.create({ title: 'Wake' }).id;
    await new Promise<void>(resolve => setImmediate(resolve));
    // Both sends are synchronous. The second wake is queued while the first yields.
    t.a2a.send({ topicId, from: owner, targets: [], content: 'first' });
    const queued = t.a2a.send({ topicId, from: owner, targets: ['desk:a'], content: 'second' }).message;
    if (action === 'hold') t.a2a.hold(true);
    else t.topics.archive(topicId);
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.deepEqual(calls, []);
    if (action === 'hold') t.a2a.hold(false);
    else t.topics.unarchive(topicId);
    await until(() => calls.length > 0, 'resume delivery');
    assert.deepEqual(calls, [queued.id]);
  });
}
