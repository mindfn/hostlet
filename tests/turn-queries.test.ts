import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { mention, testHost, until } from './helpers.ts';

type Host = Awaited<ReturnType<typeof testHost>>;
const owner = { kind: 'member', id: 'owner' } as const;
const databaseOf = (t: Host) => t.host.runtime.get('store').db;

/** Statements on a2a_turns that may read past an index or sort, each with why that is acceptable. */
const allowed = [
  { sql: /^UPDATE a2a_turns SET status = 'failed'.* WHERE status = 'running'$/, why: 'once per start' },
  { sql: /WHERE status = 'interrupted' ORDER BY started_at DESC, rowid DESC$/, why: 'once per start' },
  { sql: /GROUP BY member_id ORDER BY MAX\(started_at\) DESC$/, why: 'sorts one row per member of a topic' },
];

test('every statement on the turns table finds its rows through an index and sorts nothing', async (test) => {
  const prepared = new Set<string>(), prepare = DatabaseSync.prototype.prepare;
  DatabaseSync.prototype.prepare = function (sql, ...rest) {
    prepared.add(sql.replace(/\s+/g, ' ').trim());
    return prepare.call(this, sql, ...rest);
  };
  test.after(() => { DatabaseSync.prototype.prepare = prepare; });
  const t = await testHost();
  test.after(() => t.close());
  t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const topic = t.topics.create({ title: 'Plans' });
  t.say(topic.id, `${mention('ann')} hello`);
  await until(() => t.a2a.live(topic.id).length === 0 && t.a2a.turns(topic.id).length > 0, 'the turn to end');
  // These prepare their statements when they are called.
  const [turn] = t.a2a.turns(topic.id);
  assert.equal([...t.a2a.recentContacts(topic.id)].length > 0, true);
  assert.throws(() => t.a2a.retry(topic.id, turn!.replyId, turn!.id));
  assert.deepEqual([[...t.a2a.turnSummaries(topic.id)].length, [...t.a2a.settledUsage(0, Date.now() + 1)].length], [1, 1]);
  for await (const _batch of t.a2a.usageBatches(0, Date.now() + 1));

  const onTurns = [...prepared].filter((sql) => /\ba2a_turns\b/.test(sql) && !/^(INSERT|CREATE|DROP)/.test(sql));
  for (const known of [/ORDER BY started_at, id$/, /WHERE id = \? AND reply_id = \?$/, /usage FROM a2a_turns WHERE topic_id = \? ORDER BY started_at DESC, rowid DESC$/, /AS trace_model_mismatch FROM a2a_turns t LEFT JOIN/, /WHERE topic_id = \? AND origin = 'host' AND rowid > \? ORDER BY started_at DESC, rowid DESC$/, /^SELECT t\.id.* c\.client FROM a2a_turns t LEFT JOIN/, ...allowed.map(({ sql }) => sql)]) {
    assert.ok(onTurns.some((sql) => known.test(sql)), `not prepared by this test: ${known}`);
  }
  const db = databaseOf(t);
  const slow = onTurns.filter((sql) => !allowed.some((entry) => entry.sql.test(sql))).flatMap((sql) => {
    const plan = (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[]).map(({ detail }) => detail);
    // json_each over the given ids is the only thing read whole.
    return plan.some((step) => /TEMP B-TREE/.test(step) || (/^SCAN /.test(step) && !/VIRTUAL TABLE/.test(step))) ? [{ sql, plan }] : [];
  });
  assert.deepEqual(slow, []);
});

test('turns can be read side by side, each reading left and taken up again', async (test) => {
  const t = await testHost();
  test.after(() => t.close());
  t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const topics = ['One', 'Two'].map((title) => t.topics.create({ title }));
  for (const topic of topics) {
    for (let i = 0; i < 3; i++) {
      t.say(topic.id, `${mention('ann')} hello ${i}`);
      await until(() => t.a2a.live(topic.id).length === 0 && t.a2a.turns(topic.id).length === i + 1, 'the turn to end');
    }
  }
  const sideBySide = (open: (() => Iterable<string>)[]) => {
    const readings = open.map((read) => read()[Symbol.iterator]()), read: string[][] = open.map(() => []);
    for (let left = open.length; left;) {
      left = 0;
      readings.forEach((reading, n) => { const { value, done } = reading.next(); if (!done) { read[n]!.push(value); left++; } });
    }
    return read;
  };
  const inTopic = (n: number) => function* () { for (const { turn } of t.a2a.turnSummaries(topics[n]!.id)) yield turn.id; };
  const settled = (from: number) => function* () { for (const { id } of t.a2a.settledUsage(from, Date.now() + 1)) yield id; };
  const middle = [...t.a2a.settledUsage(0, Date.now() + 1)][3]!.endedAt;
  for (const [readings, lengths] of [[[inTopic(0), inTopic(1), inTopic(0)], [3, 3, 3]], [[settled(0), settled(middle), settled(0)], [6, 3, 6]]] as const) {
    const whole = readings.map((read) => [...read()]);
    assert.deepEqual(whole.map((ids) => ids.length), lengths);
    assert.deepEqual(sideBySide([...readings]), whole);
  }
});

test('indexes of an older database are brought to their declared shape in place, once', async (test) => {
  const first = await testHost();
  test.after(() => first.close());
  first.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const topic = first.topics.create({ title: 'Upgrade' });
  first.say(topic.id, `${mention('ann')} hello`);
  await until(() => first.a2a.live(topic.id).length === 0 && first.a2a.turns(topic.id).length > 0, 'the turn to end');
  const turns = first.a2a.turns(topic.id);
  await first.close(true);

  const file = join(first.home, 'hostlet.db');
  const read = <T>(use: (db: DatabaseSync) => T): T => { const db = new DatabaseSync(file); try { return use(db); } finally { db.close(); } };
  read((db) => db.exec(`
    DROP INDEX a2a_turns_member_latest;
    DROP INDEX a2a_turns_topic_replies;
    CREATE INDEX a2a_turns_topic_replies ON a2a_turns (topic_id, reply_id, id);
    CREATE INDEX a2a_turns_ended ON a2a_turns (ended_at) WHERE ended_at IS NOT NULL;
  `));
  const second = await testHost(first.home);
  test.after(() => second.close());
  assert.deepEqual(second.a2a.turns(topic.id), turns);
  await second.close(true);

  const indexes = read((db) => new Map((db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'a2a_turns' AND sql IS NOT NULL")
    .all() as { name: string; sql: string }[]).map(({ name, sql }) => [name, sql])));
  assert.match(indexes.get('a2a_turns_topic_replies')!, /\(topic_id, reply_id, started_at, id\)/);
  assert.match(indexes.get('a2a_turns_member_latest')!, /\(member_id, started_at\)/);
  assert.equal(indexes.has('a2a_turns_ended'), false);

  const version = () => read((db) => (db.prepare('PRAGMA schema_version').get() as { schema_version: number }).schema_version);
  const upgraded = version();
  const third = await testHost(first.home);
  test.after(() => third.close());
  await third.close(true);
  assert.equal(version(), upgraded, 'nothing is rebuilt on the next start');
});

test('a failed attempt is the last one handed the input, and the search ends where the input did not exist yet', async (test) => {
  const t = await testHost();
  test.after(() => t.close());
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const db = databaseOf(t);
  const insert = db.prepare(`INSERT INTO a2a_turns (id, topic_id, member_id, status, origin, reply_id, started_at, ended_at, trace)
    VALUES (?, ?, ?, ?, 'host', ?, ?, ?, ?)`);
  let count = 0;
  /** A topic with one message and these attempts, oldest first; times are relative to when the message was published. */
  const history = (attempts: (id: string) => { status: string; from: number; to: number | null; delivered?: string[]; deferred?: string[]; trace?: string }[]) => {
    const topic = t.topics.create({ title: `History ${++count}` });
    const message = t.messages.publish({ topicId: topic.id, from: owner, content: 'work' });
    const ids = attempts(message.id).map(({ status, from, to, delivered = [], deferred = [], trace }, index) => {
      const id = `turn_${count}_${index}`;
      insert.run(id, topic.id, ann.id, status, `reply_${id}`, message.createdAt + from, to === null ? null : message.createdAt + to,
        trace ?? JSON.stringify({ read: delivered, delivered, deferred, replies: [] }));
      return id;
    });
    return { message, ids, failed: () => t.a2a.failedAttempt(topic.id, ann.id, message.id) };
  };

  const failed = history((id) => [
    { status: 'failed', from: 1, to: 2, delivered: [id] },
    { status: 'completed', from: 3, to: 4 },
    { status: 'completed', from: 5, to: 6, trace: '{}' },
  ]);
  assert.equal(failed.failed()?.id, failed.ids[0], 'later attempts without it change nothing');
  t.messages.remove(failed.message.id, 'owner');
  assert.equal(failed.failed()?.id, failed.ids[0], 'also once the message is deleted');

  const appended = history((id) => [{ status: 'canceled', from: -50, to: 5, delivered: [id] }]);
  assert.equal(appended.failed()?.id, appended.ids[0], 'an input can join an attempt that started before it');

  const interrupted = history((id) => [{ status: 'interrupted', from: 1, to: 2, delivered: [id] }]);
  assert.equal(interrupted.failed()?.status, 'failed');

  const again = history((id) => [{ status: 'failed', from: 1, to: 2, delivered: [id] }, { status: 'running', from: 3, to: null, delivered: [id] }]);
  assert.equal(again.failed(), undefined, 'a running attempt has taken it again');
  const done = history((id) => [{ status: 'failed', from: 1, to: 2, delivered: [id] }, { status: 'completed', from: 3, to: 4, delivered: [id] }]);
  assert.equal(done.failed(), undefined);

  const postponed = history((id) => [{ status: 'failed', from: 1, to: 2, delivered: [id], deferred: [id] }]);
  assert.equal(postponed.failed(), undefined, 'an input put off is not a failure');
  const resumed = history((id) => [
    { status: 'completed', from: 1, to: 2, delivered: [id], deferred: [id] }, { status: 'failed', from: 3, to: 4, delivered: [id] },
  ]);
  assert.equal(resumed.failed()?.id, resumed.ids[1]);

  // No attempt is handed what is not published yet; claiming so shows how far back the search goes.
  const running = history((id) => [
    { status: 'failed', from: -90, to: -80, delivered: [id, 'msg_unknown'] }, { status: 'running', from: -50, to: null },
  ]);
  assert.equal(running.failed(), undefined, 'never handed over: the search ends at the first attempt that was over before it');
  assert.equal(t.a2a.failedAttempt(running.message.topicId, ann.id, 'msg_unknown')?.id, running.ids[0], 'an unknown input gives no place to stop');
});
